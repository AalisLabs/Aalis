import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { compression, type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummaryPlugin from '../../packages/plugin-memory-summary/src/index.js';
import memoryVectorPlugin from '../../packages/plugin-memory-vector/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 群里（有聊天窗口的会话）人说的话过了指令相位就记进聊天记录，再判要不要回：判定卡住一条时，聊天记录照样按到的先后。
// 本机会话与带来源的注入照旧，进了一轮或被放掉时才记

const ROOM = 'onebot:10000:group:20001';
const LOCAL = 'webui:local-1';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/** 正文里 char 出现了几次 */
const occurrences = (text: string, char: string) => text.split(char).length - 1;

/** 第 n 次请求里标记出现的总次数 */
const mentions = (s: Awaited<ReturnType<typeof boot>>, n: number, token: string) =>
  s.model.requests[n].messages.reduce((sum, m) => sum + occurrences(String(m.content), token), 0);

/**
 * recognize 给了时登记媒体服务的替身：识别附件交回各附件的描述。summary 为真时装上会话摘要（压缩服务）：摘要请求由同一个模型答，
 * 回的摘要是交给它的那一块对话的原文
 */
async function boot({
  recognize,
  summary = false,
  whileBusy,
  vector,
  historyLimit,
  decide,
  warn,
}: {
  recognize?: (message: IncomingMessage) => string[];
  summary?: boolean;
  /** agent 的「新消息进来的方式」：不给即默认（处理时追加） */
  whileBusy?: 'queue' | 'interrupt';
  /**
   * 装上向量记忆：向量是正文里「猫」「狗」各几个字再加一维常数，向量存储按点积从高到低交回；window 是扩窗前后各几条，topK 是取几条
   * 命中。不给即不装
   */
  vector?: { window: number; topK: number };
  /** agent 的历史条数线：不给即默认（读全部活跃历史） */
  historyLimit?: number;
  /** 对话请求（摘要请求之外）怎么答：不给即第 n 次答「回n」 */
  decide?: (request: ChatModelRequest, n: number) => ChatResponse;
  /** 收下告警的文字：不给即不收 */
  warn?: (text: string) => void;
} = {}) {
  const logger = silentLogger();
  if (warn) {
    logger.child = () => logger;
    logger.warn = (...args) => warn(args.map(String).join(' '));
  }
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({
    provide,
    services,
    events,
    hooks,
    memory,
    agent,
    compression,
    messageArchive,
    gateway,
    tools,
  });
  if (recognize) {
    const described = new WeakSet<IncomingMessage>();
    host.provide.use(media, {
      processMessage: async (message: IncomingMessage) => {
        message._attachmentDescriptions = recognize(message);
        described.add(message);
        return { total: message._attachmentDescriptions.length, successCount: message._attachmentDescriptions.length };
      },
      // 主模型不能看图时，描述还没写回的图要等
      turnImages: (message: IncomingMessage, acceptsImages: boolean) => ({
        wait: !acceptsImages && !described.has(message),
      }),
    } as never);
  }
  const local = { id: LOCAL, children: [], status: 'waiting', config: {}, createdAt: 0, updatedAt: 0 };
  /** 删掉之后表里没有，再有话来时按同一个 id 建回来 */
  let deleted = false;
  const table = sessionTableManager([storedRoom(ROOM), local]);
  host.provide.use(sessionManager, {
    ...table,
    getSession: id => (deleted && id === ROOM ? undefined : table.getSession(id)),
    recordInbound: async () => {
      deleted = false;
      return true;
    },
    isRetired: () => deleted,
  });
  const model = new StepModel((request, n) =>
    request.purpose === '摘要'
      ? { content: String(request.messages.at(-1)?.content) }
      : (decide?.(request, n) ?? { content: `回${n}` }),
  );
  await app.plugins.register(stepModelPlugin(model));
  /** 群这个会话本会话层的设置 */
  const settings: Record<string, unknown> = {};
  await app.plugins.register(sessionValuesPlugin({ [ROOM]: settings }));
  await app.plugins.register(toolsPlugin, { enabledToolGroups: ['other'] });
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, {
    systemPrompt: 'test',
    ...(whileBusy && { whileBusy }),
    ...(historyLimit !== undefined && { historyLimit }),
  });
  await app.plugins.register(gatewayPlugin);
  if (summary) await app.plugins.register(memorySummaryPlugin);
  /** 向量存储里的各条 */
  const vectors: Array<{ vector: number[]; metadata: Record<string, unknown> }> = [];
  if (vector) {
    host.provide.use(embedding, {
      embed: async (text: string) => [occurrences(text, '猫'), occurrences(text, '狗'), 1],
    });
    const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
    host.provide.use(vectorstore, {
      add: async (vec: number[], metadata: Record<string, unknown>) => void vectors.push({ vector: vec, metadata }),
      search: async (query: number[], topK: number) =>
        vectors
          .map(entry => ({ score: dot(query, entry.vector), metadata: entry.metadata }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK),
      size: async () => vectors.length,
      clear: async () => void vectors.splice(0),
      deleteByFilter: async () => 0,
      save: async () => {},
    });
    await app.plugins.register(memoryVectorPlugin, {
      search: { topK: vector.topK, timeWeight: 0 },
      contextExpand: { window: vector.window },
    });
  }
  await pluginsSettled(app);

  /** 判定相位卡住正文是 content 的那条，release 放它往下走；swallow 为真时放开之后吞掉它（判定不回） */
  const holdAtTrigger = (content: string, { swallow = false } = {}) => {
    const reached = deferred();
    const gate = deferred();
    host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === content) {
        reached.resolve();
        await gate.promise;
        if (swallow) return;
      }
      await next();
    });
    return { reached: reached.promise, release: () => gate.resolve() };
  };
  const users = async (sessionId: string) =>
    (await host.memory.use.getHistory(sessionId, Infinity))
      .filter(m => m.role === 'user')
      .map(m => m.metadata?.SpokenContent ?? m.content);
  const say = (sessionId: string, content: string, extra: Partial<IncomingMessage> = {}) =>
    host.events.use.emit('inbound:message', {
      sessionId,
      platform: sessionId.split(':')[0],
      userId: '1',
      nickname: '甲',
      content,
      ...extra,
    });
  /** 记忆服务的提供者本身（不经活句柄） */
  const backend = () => host.services.use.get(memory) as MemoryService;
  /**
   * 像会话管理那样删掉 sessionId：从表里去掉，发 session:deleted，再清它的数据。用到它的用例里删的时候
   * 没有在跑的一轮，不叫停会话名下的事
   */
  const deleteSession = async (sessionId: string) => {
    deleted = true;
    await host.events.use.emit('session:deleted', sessionId);
    await host.hooks.use.run(
      'memory:clear',
      { scope: 'session', sessionId, results: [{ source: 'memory', type: 'context', success: true, message: '' }] },
      () => host.memory.use.clearSession(sessionId),
    );
  };
  /** 群里一条话，经网关交进来（交回的 promise 在这条处理完时兑现） */
  const ingress = (content: string) =>
    host.gateway.use.ingressMessage({ sessionId: ROOM, platform: 'onebot', userId: '1', nickname: '甲', content });
  /** 改群这个会话的「新消息进来的方式」：之后到的照它 */
  const setWhileBusy = (value: 'join' | 'queue' | 'interrupt') => {
    settings.whileBusy = value;
  };
  return { app, host, model, holdAtTrigger, users, say, backend, deleteSession, ingress, vectors, setWhileBusy };
}

/** 卡住开的第一轮（agent:turn:before 里，开轮之前）：entered 在它停住时落定，release 放它往下走 */
function holdFirstTurn(s: Awaited<ReturnType<typeof boot>>) {
  const entered = deferred();
  const gate = deferred();
  let first = true;
  s.host.hooks.use.middleware('agent:turn:before', async (_data, next) => {
    if (first) {
      first = false;
      entered.resolve();
      await gate.promise;
    }
    await next();
  });
  return { entered: entered.promise, release: () => gate.resolve() };
}

/** 群里她的回复几条 */
const replies = async (s: Awaited<ReturnType<typeof boot>>) =>
  (await s.host.memory.use.getFullHistory(ROOM, Infinity)).filter(m => m.role === 'assistant').length;

/** 像 /clear 那样清群里的消息历史：经 agent 按住、停下，再跑清理链 */
const clearHistory = (s: Awaited<ReturnType<typeof boot>>) =>
  s.host.agent.use.clearing([ROOM], async () => {
    const results: Array<{ source: string; type: string; success: boolean; message: string }> = [];
    await s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: ROOM, results }, async () => {
      await s.host.memory.use.clearSession(ROOM);
      results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
  });

describe('群里的话一到就记', () => {
  it('判定卡住先到的一条：聊天记录里它仍在后到的那条之前；放行之后它进一轮，只有一条记录', async () => {
    const s = await boot();
    const held = s.holdAtTrigger('<甲>');
    await s.say(ROOM, '<甲>');
    await held.reached;
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect((await s.users(ROOM)).length).toBe(2));
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>'), expect.stringContaining('<乙>')]);
    held.release();
    await vi.waitFor(() =>
      expect(
        s.model.requests.flatMap(request =>
          request.messages.filter(m => m.role === 'user').map(m => String(m.content)),
        ),
      ).toContainEqual(expect.stringContaining('<乙>')),
    );
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>'), expect.stringContaining('<乙>')]);
  });

  it('本机会话的话与群里带来源的注入：判定期间不记', async () => {
    const s = await boot();
    const local = s.holdAtTrigger('<本机>');
    const injected = s.holdAtTrigger('<注入>');
    await s.say(LOCAL, '<本机>');
    await s.say(ROOM, '<注入>', { source: 'scheduler' });
    await local.reached;
    await injected.reached;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await s.users(LOCAL)).toEqual([]);
    expect((await s.host.memory.use.getHistory(ROOM, Infinity)).length).toBe(0);
    local.release();
    injected.release();
  });

  it('被指令相位吞掉的不记', async () => {
    const s = await boot();
    s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.content !== '/指令') await next();
    });
    await s.say(ROOM, '/指令');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await s.users(ROOM)).toEqual([]);
  });

  it('清消息历史按住期间到的：等清完再记，清完之后它在历史里', async () => {
    const s = await boot();
    const inner = s.backend();
    const clearGate = deferred();
    const clearing = s.host.agent.use.clearing([ROOM], async () => {
      await clearGate.promise;
      await inner.clearSession(ROOM);
    });
    const held = s.holdAtTrigger('<甲>');
    await s.say(ROOM, '<甲>');
    await new Promise(resolve => setTimeout(resolve, 20));
    clearGate.resolve();
    await clearing;
    await vi.waitFor(async () => expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>')]));
    held.release();
  });

  it('清消息历史开始之前正在写的那一条（还在判定里）：等它写完再清，清完那一刻没有它；放行之后照常处理，在它到的位置另记、只一份', async () => {
    const s = await boot();
    const inner = s.backend();
    const entered = deferred();
    const gate = deferred();
    const saveMessage = async (sessionId: string, message: Message) => {
      if (message.role === 'user') {
        entered.resolve();
        await gate.promise;
      }
      return inner.saveMessage(sessionId, message);
    };
    s.host.provide.use(memory, wrapMemory(inner, { saveMessage }), { priority: 1000 });
    const held = s.holdAtTrigger('<甲>');
    await s.say(ROOM, '<甲>');
    await entered.promise;
    const clearing = s.host.agent.use.clearing([ROOM], () => inner.clearSession(ROOM));
    await new Promise(resolve => setTimeout(resolve, 20));
    gate.resolve();
    await clearing;
    expect(await s.users(ROOM), '清完那一刻').toEqual([]);
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toEqual([expect.stringContaining('<乙>')]));
    held.release();
    await vi.waitFor(() =>
      expect(
        s.model.requests.flatMap(request =>
          request.messages.filter(m => m.role === 'user').map(m => String(m.content)),
        ),
      ).toContainEqual(expect.stringContaining('<甲>')),
    );
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>'), expect.stringContaining('<乙>')]);
  });

  it('统计超线历史后、读取前到达的插话计入总数，历史起点仍按半条线移动', async () => {
    const s = await boot({ historyLimit: 4 });
    const inner = s.backend();
    for (let i = 1; i <= 4; i++)
      await inner.saveMessage(ROOM, { role: 'user', content: `旧${i}`, timestamp: Date.now() - 1000 + i });
    const counts: number[] = [];
    s.host.events.use.on('token:usage', ({ historyMessages }) => void counts.push(historyMessages));
    const counted = deferred();
    const release = deferred();
    s.host.provide.use(
      memory,
      wrapMemory(inner, {
        countHistory: async (id: string) => {
          const count = await inner.countHistory(id);
          counted.resolve();
          await release.promise;
          return count;
        },
      }),
      { priority: 1000 },
    );

    const first = s.ingress('首条');
    await counted.promise;
    const joined = s.ingress('插话');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toHaveLength(6));
    release.resolve();
    await Promise.all([first, joined]);
    expect(counts).toEqual([6]);
    const users = s.model.requests[0].messages.filter(m => m.role === 'user');
    expect(users.map(m => m.content?.match(/旧\d|首条|插话/)?.[0])).toEqual(['旧3', '旧4', '首条', '插话']);
  });

  it('读上文之前就记下、随后插进这一轮的话：交给模型时只出现一次（新收下的那一份），用量的历史条数不重复计', async () => {
    const s = await boot();
    const first = holdFirstTurn(s);
    const counts: number[] = [];
    s.host.events.use.on('token:usage', ({ historyMessages }) => void counts.push(historyMessages));
    await s.say(ROOM, '<甲>');
    await first.entered;
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect((await s.users(ROOM)).length).toBe(2));
    first.release();
    await vi.waitFor(() => expect(s.model.requests.length).toBeGreaterThan(0));
    const users = s.model.requests[0].messages.filter(m => m.role === 'user').map(m => String(m.content));
    expect(users.filter(text => text.includes('<乙>'))).toHaveLength(1);
    expect(users.at(-1)).toContain('<乙>');
    await vi.waitFor(() => expect(counts.length).toBeGreaterThan(0));
    expect(counts[0], '读上文时已记下的两句').toBe(2);
  });
  it.each([
    ['结束后追加，这一轮由真人的话开', 'queue', false],
    ['打断，这一轮由带来源的注入开、不被打断', 'interrupt', true],
  ] as const)('排着等下一轮的话不进这一轮交给模型的上文，下一轮它作为输入只出现一次（%s）', async (_name, whileBusy, injected) => {
    const s = await boot({ whileBusy });
    const first = holdFirstTurn(s);
    await s.say(ROOM, '<甲>', injected ? { source: 'scheduler' } : {});
    await first.entered;
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<乙>')));
    first.release();
    await vi.waitFor(() => expect(s.model.requests.length).toBe(2));
    expect(mentions(s, 0, '<乙>'), '这一轮').toBe(0);
    expect(mentions(s, 1, '<乙>'), '下一轮').toBe(1);
    expect(String(s.model.requests[1].messages.findLast(m => m.role === 'user')?.content)).toContain('<乙>');
  });
  it('向量召回：排着等下一轮的一句还没收录，不经召回先进这一轮；它进了下一轮、补成最终的样子之后才收录，照常可被召回', async () => {
    // 上文只读最近两条：第三轮时它已不在上文里，召回带得出它
    const s = await boot({ whileBusy: 'queue', vector: { window: 0, topK: 5 }, historyLimit: 2 });
    const first = holdFirstTurn(s);
    await s.say(ROOM, '<猫>');
    await first.entered;
    await s.say(ROOM, '<猫咪>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<猫咪>')));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(
      s.vectors.filter(entry => String(entry.metadata.content).includes('<猫咪>')),
      '排着的还没收录',
    ).toEqual([]);
    first.release();
    await vi.waitFor(() => expect(s.model.requests.length).toBe(2));
    expect(mentions(s, 0, '<猫咪>'), '这一轮').toBe(0);
    expect(mentions(s, 1, '<猫咪>'), '下一轮').toBe(1);
    await s.say(ROOM, '<猫猫>');
    await vi.waitFor(() => expect(s.model.requests.length).toBe(3));
    const recalled = s.model.requests[2].messages.find(m => String(m.content).includes('长期记忆'));
    expect(String(recalled?.content)).toContain('<猫咪>');
  });
  it('向量召回：排着等下一轮的一句在这一轮命中点后面的邻居里时，扩窗不把它带进这一轮', async () => {
    const s = await boot({ whileBusy: 'queue', vector: { window: 5, topK: 1 } });
    await s.say(ROOM, '<猫>');
    await vi.waitFor(async () => expect(await replies(s)).toBe(1));
    await vi.waitFor(() => expect(s.vectors.some(entry => String(entry.metadata.content).includes('<猫>'))).toBe(true));
    const second = holdFirstTurn(s);
    await s.say(ROOM, '<猫猫>');
    await second.entered;
    await s.say(ROOM, '<狗>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<狗>')));
    second.release();
    await vi.waitFor(() => expect(s.model.requests.length).toBe(3));
    expect(mentions(s, 1, '<狗>'), '这一轮').toBe(0);
    expect(mentions(s, 2, '<狗>'), '下一轮').toBe(1);
  });
  it('排着等下一轮的一句写进历史之后、它的 message-archive:written 还在派发时开始读上文的一轮：它不进这一轮的上文', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const first = holdFirstTurn(s);
    const reached = deferred();
    const written = deferred();
    s.host.events.use.on('message-archive:written', async ({ message }) => {
      if (!String(message.content).includes('<乙>')) return;
      reached.resolve();
      await written.promise;
    });
    await s.say(ROOM, '<甲>');
    await first.entered;
    await s.say(ROOM, '<乙>');
    await reached.promise;
    first.release();
    await vi.waitFor(() => expect(s.model.requests.length).toBe(1));
    written.resolve();
    await vi.waitFor(() => expect(s.model.requests.length).toBe(2));
    expect(mentions(s, 0, '<乙>'), '这一轮').toBe(0);
    expect(mentions(s, 1, '<乙>'), '下一轮').toBe(1);
  });
  it('逐条处理的中间件换成了另一个对象：聊天记录里仍只有这一条，交给模型时只出现一次', async () => {
    const s = await boot();
    s.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      data.message = { ...data.message };
      await next();
    });
    await s.say(ROOM, '<甲>');
    await vi.waitFor(async () =>
      expect((await s.host.memory.use.getHistory(ROOM, Infinity)).filter(m => m.role === 'assistant')).toHaveLength(1),
    );
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>')]);
    const users = s.model.requests[0].messages.filter(m => m.role === 'user').map(m => String(m.content));
    expect(users.filter(text => text.includes('<甲>'))).toHaveLength(1);
  });

  it('补成最终的样子时存储写失败（这一轮的输入没有归档的那一条）：交给模型时它按一到就记下的时间戳认出，只出现一次', async () => {
    const s = await boot();
    const replaceMessageAt = async () => {
      throw new Error('存储写失败');
    };
    s.host.provide.use(memory, wrapMemory(s.backend(), { replaceMessageAt }), { priority: 1000 });
    await s.say(ROOM, '<甲>');
    await vi.waitFor(() => expect(s.model.requests.length).toBe(1));
    const users = s.model.requests[0].messages.filter(m => m.role === 'user').map(m => String(m.content));
    expect(users.filter(text => text.includes('<甲>'))).toHaveLength(1);
  });
  it('排在一轮后面的一句，连排着的一起停下时放掉：补成最终的样子，发一次入站已归档', async () => {
    const s = await boot();
    const archived: string[] = [];
    s.host.events.use.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
    const held = s.model.hold(1);
    await s.say(ROOM, '<甲>');
    await held.entered;
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toHaveLength(2));
    expect(s.host.agent.use.abort(ROOM, { queued: true })).toBe(true);
    await vi.waitFor(() => expect(archived).toEqual(['<甲>', '<乙>']));
    const rows = await s.host.memory.use.getHistory(ROOM, Infinity);
    expect(rows.filter(({ metadata }) => metadata?.[WellKnownMetadataKeys.Arrived])).toEqual([]);
  });

  it('纯文字群话开轮时不请求图片识别', async () => {
    const recognize = vi.fn(() => []);
    const s = await boot({ recognize });
    await s.ingress('只有文字');
    expect(mentions(s, 0, '只有文字')).toBe(1);
    expect(recognize).not.toHaveBeenCalled();
  });

  it('带图的群话：向量记忆按补完的样子收录一次，到的时候的样子不向量化', async () => {
    const s = await boot({ recognize: () => ['一只猫'], vector: { window: 0, topK: 5 } });
    // 记下每次向量化的文本：改提供者交出的实例本身，经句柄的调用打到它
    const provider = s.host.services.use.get(embedding);
    if (!provider) throw new Error('向量化应已提供');
    const embedded: string[] = [];
    const embed = provider.embed.bind(provider);
    provider.embed = async text => {
      embedded.push(text);
      return embed(text);
    };
    await s.say(ROOM, '<看图>', { attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }] });
    await vi.waitFor(async () => expect(await replies(s)).toBe(1));
    await vi.waitFor(() =>
      expect(s.vectors.filter(entry => String(entry.metadata.content).includes('<看图>'))).toHaveLength(1),
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    const [entry] = s.vectors.filter(each => String(each.metadata.content).includes('<看图>'));
    expect(String(entry.metadata.content)).toContain('一只猫');
    expect(
      embedded.filter(text => text.includes('<看图>') && !text.includes('一只猫')),
      '到的时候的样子',
    ).toEqual([]);
  });
  it('清消息历史时还在判定里的一句：清完之后它在到的位置，排在清理之后才到的话前面', async () => {
    const s = await boot();
    const held = s.holdAtTrigger('<甲>');
    await s.say(ROOM, '<甲>');
    await held.reached;
    await clearHistory(s);
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toEqual([expect.stringContaining('<乙>')]));
    held.release();
    await vi.waitFor(() =>
      expect(
        s.model.requests.flatMap(request =>
          request.messages.filter(m => m.role === 'user').map(m => String(m.content)),
        ),
      ).toContainEqual(expect.stringContaining('<乙>')),
    );
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<甲>'), expect.stringContaining('<乙>')]);
  });
  it('注入开着的一轮里群友的话排着，这时手动压缩：压进摘要的只到它之前，下一轮它作为输入只出现一次', async () => {
    const s = await boot({ summary: true });
    for (const [n, content] of ['<更早>', '<早先>'].entries()) {
      await s.say(ROOM, content);
      await vi.waitFor(async () => expect(await replies(s)).toBe(n + 1));
    }
    const injected = s.model.hold(3);
    await s.say(ROOM, '<注入>', { source: 'scheduler' });
    await injected.entered;
    await s.say(ROOM, '<排着>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<排着>')));
    await s.host.compression.use.compress(ROOM, { reason: 'manual' });
    const summarized = s.model.requests.find(request => request.purpose === '摘要');
    expect(String(summarized?.messages.at(-1)?.content)).toContain('<更早>');
    expect(String(summarized?.messages.at(-1)?.content)).not.toContain('<排着>');
    injected.release();
    await vi.waitFor(async () => expect(await replies(s)).toBe(4));
    expect(mentions(s, s.model.requests.length - 1, '<排着>')).toBe(1);
  });
  it('一到就记下、之后没归档的（逐条处理时被丢掉、所在的一轮被拦下）：留在聊天记录里，之后一轮的上文里各有一次，压缩照常压过它们', async () => {
    const s = await boot({ summary: true });
    s.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      if (data.message.content !== '<丢掉>') await next();
    });
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (!data.inputs.some(input => input.message.content === '<拦下>')) await next();
    });
    for (const content of ['<丢掉>', '<拦下>']) {
      await s.ingress(content);
      expect(await s.users(ROOM)).toContainEqual(expect.stringContaining(content));
    }
    expect(s.model.requests).toEqual([]);
    for (const [n, content] of ['<乙>', '<丙>'].entries()) {
      await s.say(ROOM, content);
      await vi.waitFor(async () => expect(await replies(s)).toBe(n + 1));
    }
    expect(mentions(s, 0, '<丢掉>')).toBe(1);
    expect(mentions(s, 0, '<拦下>')).toBe(1);
    await s.host.compression.use.compress(ROOM, { reason: 'manual' });
    const summarized = s.model.requests.find(request => request.purpose === '摘要');
    expect(String(summarized?.messages.at(-1)?.content)).toContain('<丢掉>');
    expect(String(summarized?.messages.at(-1)?.content)).toContain('<拦下>');
  });
  it('交接完（handedOver）：按住期间等在入口的不标，放开、进了 agent 的通道才标', async () => {
    const s = await boot();
    const message = (content: string): IncomingMessage => ({
      sessionId: LOCAL,
      platform: 'webui',
      userId: '1',
      content,
    });
    const gate = deferred();
    const clearing = s.host.agent.use.clearing([LOCAL], () => gate.promise);
    const waiting = message('<等着>');
    await s.host.events.use.emit('inbound:message', waiting);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(waiting.handedOver).toBeUndefined();
    gate.resolve();
    await clearing;
    await vi.waitFor(() => expect(waiting.handedOver).toBeTypeOf('number'));
  });
});

describe('一到就记下的话在途中出了岔子：之后的一轮上文里只出现一次，压缩照常压过它', () => {
  /** 压一次，交回这次的摘要请求里交给模型的那一块对话（没压时为空串） */
  const summarized = async (s: Awaited<ReturnType<typeof boot>>) => {
    const before = s.model.requests.length;
    await s.host.compression.use.compress(ROOM, { reason: 'manual' });
    const request = s.model.requests.slice(before).find(each => each.purpose === '摘要');
    return String(request?.messages.at(-1)?.content ?? '');
  };
  /** 群里说一句，等她回到第 n 条 */
  const turn = async (s: Awaited<ReturnType<typeof boot>>, content: string, n: number) => {
    await s.say(ROOM, content);
    await vi.waitFor(async () => expect(await replies(s)).toBe(n));
  };
  /** 最近一次对话请求（摘要请求之外）里 token 出现了几次 */
  const inLastTurn = (s: Awaited<ReturnType<typeof boot>>, token: string) => {
    const n = s.model.requests.findLastIndex(request => request.purpose !== '摘要');
    return mentions(s, n, token);
  };

  it('判定期间停用了 agent：派发时交不进去，交进来的调用照常兑现；之后的话不被它挡住，压缩照常', async () => {
    const s = await boot({ summary: true });
    const held = s.holdAtTrigger('<甲>');
    const handled = s.ingress('<甲>');
    await held.reached;
    await s.app.plugins.disable(agentPlugin.name);
    held.release();
    await expect(handled).resolves.toBeUndefined();
    await s.app.plugins.enable(agentPlugin.name);
    await pluginsSettled(s.app);
    await turn(s, '<乙>', 1);
    expect(inLastTurn(s, '<甲>')).toBe(1);
    expect(await summarized(s)).toContain('<甲>');
  });

  it('判定相位的中间件抛错、派发相位的中间件不往下走：之后的话不被它们挡住，压缩照常', async () => {
    const s = await boot({ summary: true });
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<抛错>') throw new Error('判定出错');
      await next();
    });
    s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
      if (message.content !== '<吞掉>') await next();
    });
    await expect(s.ingress('<抛错>')).resolves.toBeUndefined();
    await expect(s.ingress('<吞掉>')).resolves.toBeUndefined();
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<抛错>'), expect.stringContaining('<吞掉>')]);
    await turn(s, '<乙>', 1);
    expect(inLastTurn(s, '<抛错>')).toBe(1);
    expect(inLastTurn(s, '<吞掉>')).toBe(1);
    const summary = await summarized(s);
    expect(summary).toContain('<抛错>');
    expect(summary).toContain('<吞掉>');
  });

  it('判定期间删了这个会话：派发时放掉，不交给她；之后的话照常，上文里没有它', async () => {
    const s = await boot();
    const held = s.holdAtTrigger('<甲>');
    const handled = s.ingress('<甲>');
    await held.reached;
    await s.deleteSession(ROOM);
    held.release();
    await expect(handled).resolves.toBeUndefined();
    expect(s.model.requests).toEqual([]);
    await turn(s, '<乙>', 1);
    expect(inLastTurn(s, '<甲>')).toBe(0);
  });

  it('存档重载时还在判定里的一句：不被压进摘要，到它那一轮作为输入只出现一次；之后压缩照常往后压', async () => {
    const s = await boot({ summary: true });
    await turn(s, '<更早>', 1);
    await turn(s, '<早先>', 2);
    const held = s.holdAtTrigger('<甲>');
    const handled = s.ingress('<甲>');
    await held.reached;
    await s.app.plugins.reload(messageArchivePlugin.name);
    await pluginsSettled(s.app);
    const first = await summarized(s);
    expect(first).toContain('<更早>');
    expect(first).not.toContain('<甲>');
    held.release();
    await handled;
    expect(inLastTurn(s, '<甲>')).toBe(1);
    await turn(s, '<乙>', 4);
    expect(await summarized(s)).toContain('<甲>');
  });

  it.each([
    ['存档停用期间网关处理完了它（agent 必需存档，随之关，派发时交不进去）', messageArchivePlugin],
    ['网关在处理它的途中被停用', gatewayPlugin],
  ])('一到就记下、还在判定里的一句，%s：之后一轮的上文里有它且只一次，压缩压过它', async (_name, plugin) => {
    const s = await boot({ summary: true, vector: { window: 0, topK: 5 } });
    const held = s.holdAtTrigger('<猫>');
    const handled = s.ingress('<猫>').catch(() => {});
    await held.reached;
    await s.app.plugins.disable(plugin.name);
    held.release();
    await handled;
    await new Promise(resolve => setTimeout(resolve, 20));
    await s.app.plugins.enable(plugin.name);
    await pluginsSettled(s.app);
    await turn(s, '<狗>', 1);
    expect(inLastTurn(s, '<猫>')).toBe(1);
    expect(await summarized(s)).toContain('<猫>');
    // 没定稿的后面有了别的话就不再等，照记下的样子收一次
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.vectors.filter(entry => String(entry.metadata.content).includes('<猫>'))).toHaveLength(1);
  });

  it('存档与 agent 都关了之后才交给之前拿到的 agent 实例：没记成也不抛错', async () => {
    const s = await boot();
    const instance = s.host.services.use.get(agent);
    if (!instance) throw new Error('agent 应已提供');
    // agent 必需存档：停用存档时 agent 先关
    await s.app.plugins.disable(messageArchivePlugin.name);
    expect(s.host.agent.present).toBe(false);
    await expect(
      instance.handleMessage({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '<甲>' }),
    ).resolves.toBe('returned');
  });
});

describe('交给她的先后照到的先后', () => {
  /** 第 n 次请求里最后一条用户消息（这一轮的输入） */
  const lastInput = (s: Awaited<ReturnType<typeof boot>>, n: number) =>
    String(s.model.requests[n].messages.findLast(m => m.role === 'user')?.content);
  /** 判定相位吞掉正文是 content 的那条（判定不回） */
  const swallowAtTrigger = (s: Awaited<ReturnType<typeof boot>>, content: string) =>
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content !== content) await next();
    });

  it.each([
    ['处理时追加', undefined],
    ['结束后追加', 'queue'],
    ['打断', 'interrupt'],
  ] as const)('先到的一句还在判定里：后到的话照样一到就记，但等它判完才交给她；判定要回，它先交给她，后到的话在这一轮开出之前就到了，插进这一轮、排在它后面（%s）', async (_mode, whileBusy) => {
    const s = await boot(whileBusy ? { whileBusy } : {});
    const waiting: number[] = [];
    s.host.events.use.on('agent:queue', state => void waiting.push(state.waiting.length));
    const held = s.holdAtTrigger('<图>');
    const first = holdFirstTurn(s);
    await s.say(ROOM, '<图>');
    await held.reached;
    await s.say(ROOM, '<乙>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.model.requests, '先到的还在判定里').toEqual([]);
    held.release();
    await first.entered;
    await vi.waitFor(() => expect(waiting.at(-1), '后到的等着插进先到的那一轮').toBe(1));
    first.release();
    await vi.waitFor(async () => expect(await replies(s)).toBe(1));
    expect(s.model.requests, '同一轮：不打断、不另排').toHaveLength(1);
    expect(s.model.requests[0].messages.filter(m => m.role === 'user').map(m => String(m.content))).toEqual([
      expect.stringContaining('<图>'),
      expect.stringContaining('<乙>'),
    ]);
  });

  it('先到的一句判定不回：后到的话在它判完时交给她', async () => {
    const s = await boot();
    const held = s.holdAtTrigger('<图>', { swallow: true });
    await s.say(ROOM, '<图>');
    await held.reached;
    await s.say(ROOM, '<乙>');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.model.requests).toEqual([]);
    held.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(1));
    expect(lastInput(s, 0)).toContain('<乙>');
  });

  it('别的会话不等', async () => {
    const s = await boot();
    const held = s.holdAtTrigger('<图>');
    await s.say(ROOM, '<图>');
    await held.reached;
    await s.say(LOCAL, '<本机>');
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(1));
    expect(lastInput(s, 0)).toContain('<本机>');
    held.release();
  });

  /**
   * 判定相位像触发判定那样判正文是 content 的那条不回：留在历史里再吞掉（api-gateway 的 keep）。hold 为真时
   * 到了先停住，release 之后才判；judged 在它判完时落定
   */
  const judgeSilent = (s: Awaited<ReturnType<typeof boot>>, content: string, { hold = false } = {}) => {
    const reached = deferred();
    const gate = deferred();
    const judged = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message, keep }, next) => {
      if (message.content !== content) return next();
      reached.resolve();
      if (hold) await gate.promise;
      keep();
      judged.resolve();
    });
    return { reached: reached.promise, release: () => gate.resolve(), judged: judged.promise };
  };
  /** 卡住输入里有正文是 content 的那一轮（agent:turn:before 里，读上文之前）：entered 在它停住时落定，release 放它往下走 */
  const holdTurnOf = (s: Awaited<ReturnType<typeof boot>>, content: string) => {
    const entered = deferred();
    const gate = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === content)) {
        entered.resolve();
        await gate.promise;
      }
      await next();
    });
    return { entered: entered.promise, release: () => gate.resolve() };
  };
  /** 等到群里她的回复有 n 条 */
  const repliedTo = (s: Awaited<ReturnType<typeof boot>>, n: number) =>
    vi.waitFor(async () => expect(await replies(s)).toBe(n));

  it.each([
    ['处理时追加', undefined, 2],
    ['结束后追加', 'queue', 2],
    ['打断', 'interrupt', 1],
  ] as const)('她在回一句时到的 A 等着开下一轮，A 之后到的 B 在那一轮读上文之前判完不回、记成了最终的样子：B 在那一轮的上文里、排在 A 之前，只出现一次；之后一轮也只一次（%s）', async (_mode, whileBusy, repliedAfterA) => {
    const s = await boot(whileBusy ? { whileBusy } : {});
    const silent = judgeSilent(s, '<B>');
    const busy = s.model.hold(1);
    const turnA = holdTurnOf(s, '<A>');
    await s.say(ROOM, '<C>');
    await busy.entered;
    await s.say(ROOM, '<A>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<A>')));
    await s.say(ROOM, '<B>');
    await silent.judged;
    busy.release();
    await turnA.entered;
    turnA.release();
    await repliedTo(s, repliedAfterA);
    expect(s.model.requests).toHaveLength(2);
    const sent = s.model.requests[1].messages.filter(m => m.role === 'user').map(m => String(m.content));
    expect(mentions(s, 1, '<B>')).toBe(1);
    expect(mentions(s, 1, '<A>')).toBe(1);
    expect(sent.at(-1), '这一轮的输入').toContain('<A>');
    expect(sent.findIndex(text => text.includes('<B>'))).toBeLessThan(sent.length - 1);
    await s.say(ROOM, '<D>');
    await repliedTo(s, repliedAfterA + 1);
    expect(mentions(s, 2, '<B>')).toBe(1);
  });

  it('B 在一轮读上文之前到了、读完上文之后才判完不回：这一轮的上文里没有它，下一轮有、只一次', async () => {
    const s = await boot();
    const silent = judgeSilent(s, '<B>', { hold: true });
    const first = holdFirstTurn(s);
    const reading = s.model.hold(1);
    await s.say(ROOM, '<A>');
    await first.entered;
    await s.say(ROOM, '<B>');
    await silent.reached;
    first.release();
    await reading.entered;
    silent.release();
    await silent.judged;
    reading.release();
    await repliedTo(s, 1);
    await s.say(ROOM, '<D>');
    await repliedTo(s, 2);
    expect(mentions(s, 0, '<B>'), '这一轮').toBe(0);
    expect(mentions(s, 1, '<B>'), '下一轮').toBe(1);
  });

  it.each([
    ['处理时追加：插进这一轮', undefined, 1],
    ['结束后追加：排到下一轮', 'queue', 2],
    ['打断：停下这一轮、由它开下一轮', 'interrupt', 1],
  ] as const)('B 在一轮读上文之前到了、判定要回：只作为一轮的输入出现一次，之前读上文的一轮里没有它，之后一轮里也只一次（%s）', async (_mode, whileBusy, repliedAfterB) => {
    const s = await boot(whileBusy ? { whileBusy } : {});
    const waiting: number[] = [];
    s.host.events.use.on('agent:queue', state => void waiting.push(state.waiting.length));
    const first = holdFirstTurn(s);
    await s.say(ROOM, '<A>');
    await first.entered;
    await s.say(ROOM, '<B>');
    await vi.waitFor(() => expect(waiting.at(-1), 'B 交给了她，等着').toBe(1));
    first.release();
    await repliedTo(s, repliedAfterB);
    const at = s.model.requests.findIndex((_request, n) => mentions(s, n, '<B>') > 0);
    expect(at, '之前的请求里没有它').toBe(s.model.requests.length - 1);
    expect(mentions(s, at, '<B>')).toBe(1);
    expect(lastInput(s, at), '作为输入').toContain('<B>');
    await s.say(ROOM, '<D>');
    await repliedTo(s, repliedAfterB + 1);
    expect(mentions(s, at + 1, '<B>'), '之后一轮').toBe(1);
  });

  it('B 判完不回、记成最终样子的那一笔写失败：开轮读上文时它不在这一轮的上文里，截断点越过它的一轮里有它、只一次', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const inner = s.backend();
    const replaceMessageAt = async (
      sessionId: string,
      timestamp: number,
      content: string,
      metadata: Record<string, unknown>,
    ) => {
      if (content.includes('<B>')) throw new Error('存储写失败');
      return inner.replaceMessageAt(sessionId, timestamp, content, metadata);
    };
    s.host.provide.use(memory, wrapMemory(inner, { replaceMessageAt }), { priority: 1000 });
    const silent = judgeSilent(s, '<B>');
    const busy = s.model.hold(1);
    await s.say(ROOM, '<C>');
    await busy.entered;
    await s.say(ROOM, '<A>');
    await vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining('<A>')));
    await s.say(ROOM, '<B>');
    await silent.judged;
    busy.release();
    await repliedTo(s, 2);
    await s.say(ROOM, '<D>');
    await repliedTo(s, 3);
    expect(mentions(s, 1, '<B>'), 'A 那一轮').toBe(0);
    expect(mentions(s, 2, '<B>'), '之后一轮').toBe(1);
  });

  it('B 判完不回时存档不在（没能记成最终的样子）：存档回来之后的一轮里有它、只一次', async () => {
    const s = await boot();
    const silent = judgeSilent(s, '<B>', { hold: true });
    const handled = s.ingress('<B>');
    await silent.reached;
    await s.app.plugins.disable(messageArchivePlugin.name);
    silent.release();
    await silent.judged;
    await handled;
    await s.app.plugins.enable(messageArchivePlugin.name);
    await pluginsSettled(s.app);
    await s.say(ROOM, '<D>');
    await repliedTo(s, 1);
    expect(mentions(s, 0, '<B>')).toBe(1);
  });

  it('一批真人的话开的一轮越过了排在它们中间的注入：之后注入开的那一轮里，那一批每句在上文里各一次', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const waiting: number[] = [];
    s.host.events.use.on('agent:queue', state => void waiting.push(state.waiting.length));
    const busy = s.model.hold(1);
    await s.say(ROOM, '<C>');
    await busy.entered;
    const said: Array<[string, Partial<IncomingMessage>]> = [
      ['<甲>', {}],
      ['<注入>', { source: 'scheduler' }],
      ['<乙>', {}],
    ];
    for (const [n, [content, extra]] of said.entries()) {
      await s.say(ROOM, content, extra);
      await vi.waitFor(() => expect(waiting.at(-1)).toBe(n + 1));
    }
    busy.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(3));
    expect(lastInput(s, 1), '一批真人的话先开').toContain('<乙>');
    expect(lastInput(s, 2), '注入那一轮').toContain('<注入>');
    expect(mentions(s, 2, '<甲>')).toBe(1);
    expect(mentions(s, 2, '<乙>')).toBe(1);
  });

  it('手动压缩：已交给她的与判完不回、记成了最终样子的话不等下一轮的回合记录，照常压进摘要；还在判定里的不压', async () => {
    const s = await boot({ summary: true });
    const silent = judgeSilent(s, '<闲话>');
    await s.say(ROOM, '<甲>');
    await repliedTo(s, 1);
    await s.say(ROOM, '<闲话>');
    await silent.judged;
    const held = s.holdAtTrigger('<乙>');
    const handled = s.ingress('<乙>');
    await held.reached;
    await s.host.compression.use.compress(ROOM, { reason: 'manual' });
    const summarized = String(s.model.requests.find(request => request.purpose === '摘要')?.messages.at(-1)?.content);
    expect(summarized).toContain('<甲>');
    expect(summarized).toContain('<闲话>');
    expect(summarized).not.toContain('<乙>');
    held.release();
    await handled;
  });

  const PROBE = 'zz_arrival_probe';
  /** 登记探针工具：entered 在它停住时落定，release 放它往下走。times 是停几次，每次各自放行 */
  const holdTool = (s: Awaited<ReturnType<typeof boot>>, times = 1) => {
    const calls = Array.from({ length: times }, () => ({ entered: deferred(), gate: deferred() }));
    let n = 0;
    s.host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => {
        const call = calls[n++];
        call?.entered.resolve();
        await call?.gate.promise;
        return '<结果>';
      },
      policy: { level: 0, confirm: false },
    });
    return calls.map(({ entered, gate }) => ({ entered: entered.promise, release: () => gate.resolve() }));
  };
  /** 等正文含 content 的那条记进聊天记录 */
  const noted = (s: Awaited<ReturnType<typeof boot>>, content: string) =>
    vi.waitFor(async () => expect(await s.users(ROOM)).toContainEqual(expect.stringContaining(content)));
  /** 等会话里排着、待插入的有 count 条 */
  const waitingOf = (s: Awaited<ReturnType<typeof boot>>) => {
    let waiting = 0;
    s.host.events.use.on('agent:queue', state => {
      waiting = state.waiting.length;
    });
    return (count: number) => vi.waitFor(() => expect(waiting).toBe(count));
  };
  /** 第 n 次请求比上一次多出来的各条：工具组写 call、result，对谁说的写「对谁说」，别的系统消息写正文，其余取尖括号记号 */
  const appended = (s: Awaited<ReturnType<typeof boot>>, n: number) => {
    const before = s.model.requests[n - 1].messages;
    const after = s.model.requests[n].messages;
    expect(after.slice(0, before.length), '之前发过的不变').toEqual(before);
    return after.slice(before.length).map(m => {
      if (m.toolCalls?.length) return 'call';
      if (m.role === 'tool') return 'result';
      if (m.metadata?.injector === 'aim-guidance') return '对谁说';
      return m.role === 'system' ? m.content : String(m.content).match(/<[^<>]+>/)?.[0];
    });
  };
  const DURING = '上面最后几条是你这一轮进行期间到的。';

  it('一轮进行中到、判定不回的话，之后没有人再找她：这一轮之后几次请求里也不在上文里（上文在开轮时读一次）', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const [tool] = holdTool(s);
    swallowAtTrigger(s, '<闲话>');
    await s.say(ROOM, '<甲>');
    await tool.entered;
    await s.say(ROOM, '<闲话>');
    await noted(s, '<闲话>');
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    expect(mentions(s, 1, '<闲话>')).toBe(0);
  });

  it('一轮进行中到、判定不回的话与群里的通知，之后又有人找她、插进这一轮：按到的先后一起交给她，后面写明是这一轮进行期间到的；用量的历史条数算上它们，下一轮不重复', async () => {
    const s = await boot({ decide: (_r, n) => (n <= 2 ? callTool(PROBE) : { content: `回${n}` }) });
    const counts: number[] = [];
    s.host.events.use.on('token:usage', ({ historyMessages }) => void counts.push(historyMessages));
    const [tool, again] = holdTool(s, 2);
    const waiting = waitingOf(s);
    for (const content of ['<闲话一>', '<闲话二>', '<闲话三>', '<之后的>']) judgeSilent(s, content);
    await s.say(ROOM, '<甲>');
    await tool.entered;
    await s.say(ROOM, '<闲话一>');
    await noted(s, '<闲话一>');
    await s.host.messageArchive.use.archiveNotice?.({ sessionId: ROOM, noticeType: 'recall', content: '<撤回>' });
    await s.say(ROOM, '<乙>');
    await s.say(ROOM, '<闲话二>');
    await s.say(ROOM, '<丙>');
    await s.say(ROOM, '<之后的>');
    await waiting(2);
    await noted(s, '<之后的>');
    tool.release();
    await again.entered;
    expect(appended(s, 1)).toEqual([
      'call',
      'result',
      '<闲话一>',
      '<撤回>',
      '<乙>',
      '<闲话二>',
      '<丙>',
      DURING,
      '对谁说',
    ]);
    const heard = s.model.requests[1].messages.find(m => String(m.content).includes('<闲话一>'));
    expect(heard?.content, '时间标注同上文里的').toMatch(/^\(\d+\/\d+ \d\d:\d\d\) /);
    // 甲，工具调用与结果，插进来的五条
    expect(counts).toEqual([1, 8]);

    await s.say(ROOM, '<闲话三>');
    await s.say(ROOM, '<丁>');
    await waiting(1);
    again.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(3));
    expect(appended(s, 2), '之前带过的不再带').toEqual([
      'call',
      'result',
      '<之后的>',
      '<闲话三>',
      '<丁>',
      DURING,
      '对谁说',
    ]);
    await vi.waitFor(async () => expect(await replies(s)).toBe(3));

    await s.say(ROOM, '<戊>');
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(4));
    for (const content of ['<闲话一>', '<乙>', '<闲话二>', '<丙>', '<之后的>', '<闲话三>', '<丁>'])
      expect(mentions(s, 3, content), content).toBe(1);
  });

  it('读上文之前已经判完的不重复带；读上文时还在判定、之后判定不回的，随之后插进来的一起带上，用量的历史条数不重复计', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const counts: number[] = [];
    s.host.events.use.on('token:usage', ({ historyMessages }) => void counts.push(historyMessages));
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    const first = holdFirstTurn(s);
    const early = judgeSilent(s, '<早判完的>');
    const late = judgeSilent(s, '<判得慢的>', { hold: true });
    await s.say(ROOM, '<甲>');
    await first.entered;
    await s.say(ROOM, '<早判完的>');
    await early.judged;
    await s.say(ROOM, '<判得慢的>');
    await late.reached;
    await s.say(ROOM, '<乙>');
    await noted(s, '<乙>');
    first.release();
    await tool.entered;
    expect(mentions(s, 0, '<早判完的>')).toBe(1);
    expect(mentions(s, 0, '<判得慢的>')).toBe(0);
    expect(mentions(s, 0, '<乙>')).toBe(0);
    late.release();
    await waiting(1);
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    expect(appended(s, 1)).toEqual(['call', 'result', '<判得慢的>', '<乙>', DURING, '对谁说']);
    await vi.waitFor(() => expect(counts).toHaveLength(2));
    // 甲与读上文时已记下的三句；加工具调用与结果
    expect(counts).toEqual([4, 6]);
  });

  it('插进来的归档出错：照样交给她，用量的历史条数照算一条', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const counts: number[] = [];
    s.host.events.use.on('token:usage', ({ historyMessages }) => void counts.push(historyMessages));
    const inner = s.backend();
    const saveMessage = async (id: string, message: Message) => {
      if (String(message.content).includes('<乙>')) throw new Error('写坏了');
      return inner.saveMessage(id, message);
    };
    s.host.provide.use(memory, wrapMemory(inner, { saveMessage }), { priority: 1000 });
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    await s.say(LOCAL, '<甲>');
    await tool.entered;
    await s.say(LOCAL, '<乙>');
    await waiting(1);
    tool.release();
    await vi.waitFor(() => expect(counts).toHaveLength(2));
    expect(mentions(s, 1, '<乙>')).toBe(1);
    // 甲；加工具调用、结果与乙
    expect(counts).toEqual([1, 4]);
  });

  it('夹在中间的话太长、超出上下文：随历史丢，插进来的留着', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    // 模型窗口 32768、输出上限 1024：约 31400 个 token 的一条，自己就超过预算 31232
    const long = `<长篇>${'x'.repeat(110_000)}`;
    judgeSilent(s, long);
    await s.say(ROOM, '<甲>');
    await tool.entered;
    await s.say(ROOM, long);
    await s.say(ROOM, '<乙>');
    await waiting(1);
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    expect(mentions(s, 1, '<长篇>')).toBe(0);
    expect(mentions(s, 1, '<甲>')).toBe(1);
    expect(mentions(s, 1, '<乙>')).toBe(1);
  });

  /** 正文带「闲」的都判定不回 */
  const judgeIdle = (s: Awaited<ReturnType<typeof boot>>) =>
    s.host.hooks.use.middleware('inbound:trigger', async ({ message, keep }, next) => {
      if (!message.content.includes('闲')) return next();
      keep();
    });

  it('设了历史条数上限：开轮时因上限没带的旧话，有人插进来时不补回来', async () => {
    const s = await boot({
      whileBusy: 'queue',
      historyLimit: 4,
      decide: (_r, n) => (n === 1 || n === 3 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const [one, two] = holdTool(s, 2);
    const waiting = waitingOf(s);
    judgeIdle(s);
    await s.say(ROOM, '<甲>');
    await one.entered;
    await s.say(ROOM, '<乙>');
    await waiting(1);
    for (let i = 1; i <= 8; i++) await s.say(ROOM, `<闲${i}>`);
    await noted(s, '<闲8>');
    one.release();
    // 第二轮由乙开出：上文按条数线只带最后几句闲话
    await two.entered;
    expect(mentions(s, 2, '<闲1>')).toBe(0);
    expect(mentions(s, 2, '<闲8>')).toBe(1);
    s.setWhileBusy('join');
    await s.say(ROOM, '<闲9>');
    await s.say(ROOM, '<丙>');
    await waiting(1);
    two.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(4));
    expect(appended(s, 3)).toEqual(['call', 'result', '<闲9>', '<丙>', DURING, '对谁说']);
  });

  it('一轮里群里说了很多话：夹在中间的从最早的起带上，连同这一轮自己写下的至多读 200 条', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    judgeIdle(s);
    await s.say(ROOM, '<甲>');
    await tool.entered;
    const talk = Array.from({ length: 250 }, (_, i) => `<闲${i}>`);
    for (const content of talk) await s.say(ROOM, content);
    await noted(s, talk.at(-1)!);
    await s.say(ROOM, '<乙>');
    await waiting(1);
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    const given = appended(s, 1).filter(text => text?.startsWith('<闲'));
    expect(given.length).toBeGreaterThan(190);
    expect(given.length).toBeLessThanOrEqual(200);
    expect(appended(s, 1)).toEqual(['call', 'result', ...talk.slice(0, given.length), '<乙>', DURING, '对谁说']);
  });

  it('夹在中间、排着等下一轮的话不带：它是下一轮的输入', async () => {
    const s = await boot({
      whileBusy: 'queue',
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    await s.say(ROOM, '<甲>');
    await tool.entered;
    await s.say(ROOM, '<乙>');
    await waiting(1);
    s.setWhileBusy('join');
    await s.say(ROOM, '<丙>');
    await waiting(2);
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(3));
    expect(appended(s, 1)).toEqual(['call', 'result', '<丙>', DURING, '对谁说']);
    expect(lastInput(s, 2)).toContain('<乙>');
  });

  it('读不出中间的话：记一条告警，插进来的照样交给她', async () => {
    const warnings: string[] = [];
    const s = await boot({
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
      warn: text => void warnings.push(text),
    });
    const inner = s.backend();
    s.host.provide.use(
      memory,
      wrapMemory(inner, {
        readEntries: async () => {
          throw new Error('读坏了');
        },
      }),
      { priority: 10 },
    );
    const [tool] = holdTool(s);
    const waiting = waitingOf(s);
    judgeSilent(s, '<闲话>');
    await s.say(ROOM, '<甲>');
    await tool.entered;
    await s.say(ROOM, '<闲话>');
    await s.say(ROOM, '<乙>');
    await waiting(1);
    tool.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    expect(appended(s, 1)).toEqual(['call', 'result', '<乙>', DURING, '对谁说']);
    expect(warnings).toContainEqual(expect.stringContaining('读坏了'));
  });

  it('带来源的注入开的一轮：它交给 agent 之后才记下、还在判定里的群话不进这一轮的上文，进下一轮时只出现一次', async () => {
    const s = await boot();
    const injected = s.holdAtTrigger('<注入>');
    const later = s.holdAtTrigger('<乙>');
    const first = holdFirstTurn(s);
    await s.say(ROOM, '<注入>', { source: 'scheduler' });
    await injected.reached;
    await s.say(ROOM, '<乙>');
    // 注入交给 agent 的时刻晚于乙收到的时刻
    await new Promise(resolve => setTimeout(resolve, 5));
    injected.release();
    await first.entered;
    await later.reached;
    first.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(1));
    expect(mentions(s, 0, '<乙>'), '注入那一轮').toBe(0);
    later.release();
    await vi.waitFor(() => expect(s.model.requests).toHaveLength(2));
    expect(mentions(s, 1, '<乙>'), '下一轮').toBe(1);
  });

  it('存档不在时手动压缩：还在判定里的一句不压进摘要', async () => {
    const s = await boot({ summary: true });
    for (const [n, content] of [
      [1, '<更早>'],
      [2, '<早先>'],
    ] as const) {
      await s.say(ROOM, content);
      await vi.waitFor(async () => expect(await replies(s)).toBe(n));
    }
    const held = s.holdAtTrigger('<甲>');
    const handled = s.ingress('<甲>').catch(() => {});
    await held.reached;
    await s.app.plugins.disable(messageArchivePlugin.name);
    await s.host.compression.use.compress(ROOM, { reason: 'manual' });
    const summarized = String(s.model.requests.find(request => request.purpose === '摘要')?.messages.at(-1)?.content);
    expect(summarized).toContain('<更早>');
    expect(summarized).not.toContain('<甲>');
    held.release();
    await handled;
  });

  it('存档不在期间删了会话：存档回来不给已删会话的话发入站已归档', async () => {
    const s = await boot();
    const archived: string[] = [];
    s.host.events.use.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
    const held = s.holdAtTrigger('<甲>');
    const handled = s.ingress('<甲>').catch(() => {});
    await held.reached;
    await s.app.plugins.disable(messageArchivePlugin.name);
    await s.deleteSession(ROOM);
    held.release();
    await handled;
    await s.app.plugins.enable(messageArchivePlugin.name);
    await pluginsSettled(s.app);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(archived).toEqual([]);
  });

  it('没经 archiveIncoming 的（派发相位里挡下）：聊天记录里留着到的时候那一条，不发入站已归档', async () => {
    const s = await boot();
    const archived: string[] = [];
    s.host.events.use.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
    s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
      if (message.content !== '<挡下>') await next();
    });
    await s.ingress('<挡下>');
    expect(await s.users(ROOM)).toEqual([expect.stringContaining('<挡下>')]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(archived).toEqual([]);
  });
});
