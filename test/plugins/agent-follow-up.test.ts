import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent, type FollowUpAsk, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatResponse,
  estimateMsgTokens,
  estimateTextTokens,
  type LLMModel,
  llm,
  type ThinkingLevels,
} from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { CONTROL_KINDS, type IncomingMessage, type Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { adapterPlugin, openRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { callTool } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// followUp：接着会话最近一次请求问一句。一轮里不带工具调用的那次请求（模型、发出的消息、工具定义）连同落库的回复记在内存里，
// followUp 原样发出它、接上回复与 compose 写的用户消息，带着工具定义、这一次不许调用；清空、history:changed、压缩做完、会话
// 删除与换了模型之后改为按下一轮的组法现组（token:request 的快照，干跑）。
// 真实回合的请求里由钩子加一块「ZZ-LIVE」（干跑时不加），据此认出发出的是记下的还是现组的。
// ════════════════════════════════════════════════════════════

const PROVIDER = 'zz-follow-llm';
const SESSION = 'zz-follow';
const PROBE = 'zz_follow_probe';
const LIVE = 'ZZ-LIVE';
const ASK = 'ZZ-ASK';
/** b 能调思考：后台调用档位故意不是默认档 */
const LEVELS: ThinkingLevels = {
  levels: [
    { id: 'off', label: '关' },
    { id: 'low', label: '低' },
    { id: 'high', label: '高' },
  ],
  default: 'high',
  background: 'low',
};

/** 一次请求：哪个模型、请求本身，与发出那一刻消息列表的拷贝（agent 之后会往同一个数组里追加） */
type Sent = { model: string; request: ChatModelRequest; messages: Message[] };

/** 末尾一条用户消息之后有没有工具结果：有即这一轮的工具已经调过 */
const toolsDone = (messages: readonly Message[]) =>
  messages.slice(messages.findLastIndex(m => m.role === 'user')).some(m => m.role === 'tool');

/**
 * 两个对话模型 a 与 b（b 有思考档位），都只走流式。followUp 的那条（末尾是 ASK）回 ZZ-SUMMARY、在输出上限处停下；正文含
 * ZZ-TOOL 或 ZZ-STOP 的一轮先调一次探针，其余回「回复 n」。hold 交回 Promise 的请求记下之后等它落定再回
 */
function models(sent: Sent[], hold?: (request: ChatModelRequest) => Promise<void> | undefined) {
  return definePlugin({
    name: PROVIDER,
    uses: { provide, lifecycle },
    apply(caps) {
      for (const [id, thinking] of [
        ['a', undefined],
        ['b', LEVELS],
      ] as const) {
        const reply = (request: ChatModelRequest): ChatResponse => {
          const { messages } = request;
          if (messages.at(-1)?.content === ASK) return { content: 'ZZ-SUMMARY', finishReason: 'length' };
          const input = String(messages.findLast(m => m.role === 'user')?.content ?? '');
          if (/ZZ-(TOOL|STOP)/.test(input) && !toolsDone(messages)) {
            return callTool(PROBE, {}, 'c1');
          }
          return { content: `回复 ${sent.length}` };
        };
        const handle: LLMModel = {
          id,
          providerId: caps.lifecycle.use.id,
          contextLength: 100_000,
          maxOutputTokens: 1024,
          capabilities: ['chat', 'streaming', 'tool_calling'],
          ...(thinking ? { thinking } : {}),
          async chat() {
            throw new Error('agent 只走流式');
          },
          async *chatStream(request) {
            sent.push({ model: id, request, messages: structuredClone(request.messages) });
            await hold?.(request);
            const { content, toolCalls, finishReason } = reply(request);
            if (content) yield { contentDelta: content };
            yield { done: true, ...(toolCalls ? { toolCalls } : {}), ...(finishReason ? { finishReason } : {}) };
          },
        };
        caps.provide.use(llm, handle, { entryId: `${caps.lifecycle.use.id}/${id}` });
      }
    },
  });
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(hold?: Parameters<typeof models>[1]) {
  const sent: Sent[] = [];
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  for (const definition of [
    models(sent, hold),
    memoryInMemoryPlugin,
    messageArchivePlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    toolsPlugin,
    agentPlugin,
  ]) {
    await app.plugins.register(definition);
    expect(app.plugins.getPlugin(definition.name)?.state, `${definition.name} 未激活`).toBe('active');
  }
  const host = app.bind({ agent, contributions, events, hooks, memory, sessionManager, tools });
  const streams: unknown[] = [];
  host.events.use.on('outbound:stream', event => void streams.push(event));
  host.tools.use.register({
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    // 正文含 ZZ-STOP 的一轮在工具执行时被停下：这一轮最后一次请求带工具调用
    handler: async () => {
      const input = sent.at(-1)?.messages.findLast(m => m.role === 'user')?.content;
      if (String(input).includes('ZZ-STOP')) host.agent.use.abort(SESSION);
      return 'ok';
    },
  });
  host.hooks.use.middleware('agent:llm:before', async (data, next) => {
    if (!data.dryRun && !data.messages.some(m => m.content === LIVE))
      data.messages.push({ role: 'system', content: LIVE });
    await next();
  });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', usage => void usages.push(usage));
  const outcomes: string[] = [];
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    outcomes.push(data.outcome);
    await next();
  });
  await host.sessionManager.use.ensureSession(SESSION);

  const say = (content: string) =>
    host.agent.use.handleMessage({ content, sessionId: SESSION, platform: 'webui', userId: 'u1' });
  /** 回合里发出的各次请求（不含 followUp 的） */
  const turnCalls = () => sent.filter(s => s.request.messages.at(-1)?.content !== ASK);
  /** 会话的活跃历史里的对话消息 */
  const stored = async () =>
    (await host.memory.use.getHistory(SESSION, Infinity)).filter(m => !CONTROL_KINDS.includes(m.kind ?? ''));
  const follow = (ask: Partial<FollowUpAsk> = {}, sessionId = SESSION) =>
    host.agent.use.followUp(sessionId, { purpose: '摘要', compose: () => ({ prompt: ASK, maxTokens: 100 }), ...ask });
  const clearMemory = (action?: () => Promise<void>) =>
    host.hooks.use.run('memory:clear', { scope: 'session', sessionId: SESSION, results: [] }, action);
  return { app, host, sent, usages, streams, outcomes, say, turnCalls, stored, follow, clearMemory };
}

/** 发出的是真实回合里记下的那一份 */
const live = (s: Sent) => s.messages.some(m => m.content === LIVE);

describe('followUp：接着最近一次请求', () => {
  it('回合结束后：开头与那一轮最后一次请求逐条相同，接着是落库的回复与 compose 写的用户消息；工具定义相同、这一次不许调用', async () => {
    const s = await boot();
    await s.say('你好');
    const last = s.turnCalls().at(-1)!;
    const { signal } = new AbortController();

    const reply = await s.follow({ signal });

    const followed = s.sent.at(-1)!;
    expect(followed.model).toBe('a');
    expect(followed.messages.slice(0, last.messages.length)).toEqual(last.messages);
    const answer = (await s.stored()).at(-1)!;
    expect(answer.role).toBe('assistant');
    expect(followed.messages.slice(last.messages.length)).toEqual([
      expect.objectContaining({ role: 'assistant', content: answer.content, timestamp: answer.timestamp }),
      { role: 'user', content: ASK },
    ]);
    expect(followed.request.tools).toEqual(last.request.tools);
    expect(followed.request.tools?.map(tool => tool.function.name)).toContain(PROBE);
    expect(followed.request).toMatchObject({ toolChoice: 'none', maxTokens: 100, purpose: '摘要', sessionId: SESSION });
    expect(followed.request.signal).toBe(signal);
    expect(reply).toEqual({ content: 'ZZ-SUMMARY', finishReason: 'length' });
  });

  it.each(['复用', '现组'])('%s请求时 compose 收到存档消息、当前模型和扣除消息与工具后的余量', async mode => {
    const s = await boot();
    await s.say('ZZ-TOOL 查一下');
    if (mode === '现组') await s.host.events.use.emit('history:changed', { sessionId: SESSION });
    let context!: Parameters<FollowUpAsk['compose']>[0];
    await s.follow({
      compose: data => {
        context = data;
        return { prompt: ASK, maxTokens: 100 };
      },
    });

    const history = await s.stored();
    expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(context.history.map(m => [m.role, m.timestamp])).toEqual(history.map(m => [m.role, m.timestamp]));
    expect(context.model.id).toBe('a');
    const sentBefore = s.sent.at(-1)!.messages.slice(0, -1);
    const tools = s.sent.at(-1)!.request.tools ?? [];
    const estimate = sentBefore.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    expect(context.room).toBe(100_000 - estimate - estimateTextTokens(JSON.stringify(tools)));
  });

  /** 记忆服务的提供者本身（存档写进的那一份）：替换它的方法模拟存储写入出错 */
  const backendOf = (app: App) => app.bind({ services }).services.use.get(memory) as MemoryService;
  /** 追问一句，交回 compose 收到的 history */
  const historyOf = async (s: Awaited<ReturnType<typeof boot>>, sessionId = SESSION) => {
    let history: readonly Message[] = [];
    await s.follow(
      {
        compose: data => {
          history = data.history;
          return { prompt: ASK, maxTokens: 100 };
        },
      },
      sessionId,
    );
    return history;
  };

  it('开轮时归档出错、没有一到就记下的输入：这一轮照样交给模型，history 里没有它', async () => {
    const s = await boot();
    vi.spyOn(backendOf(s.app), 'saveMessage').mockRejectedValueOnce(new Error('ZZ-写入出错'));
    await s.say('ZZ-LOST 你好');
    expect(s.turnCalls()[0].messages.some(m => String(m.content).includes('ZZ-LOST'))).toBe(true);

    const history = await historyOf(s);
    const stored = await s.stored();
    expect(stored.map(m => m.role)).toEqual(['assistant']);
    expect(history.map(m => [m.role, m.timestamp])).toEqual(stored.map(m => [m.role, m.timestamp]));
  });

  it('群里一到就记下、开轮时归档出错的输入：history 里有它，时间戳是一到就记下的那一条的', async () => {
    const s = await boot();
    await s.app.plugins.register(adapterPlugin('zz-onebot', { platform: 'onebot', sessionTypes: ONEBOT_TYPES }));
    const room = await openRoom(s.host.sessionManager.use, 'onebot:10000:group:20001');
    const replace = vi.spyOn(backendOf(s.app), 'replaceMessageAt').mockRejectedValueOnce(new Error('ZZ-写入出错'));
    const message: IncomingMessage = {
      content: 'ZZ-ARRIVED 你好',
      sessionId: room,
      platform: 'onebot',
      userId: 'u1',
      sessionType: 'group',
      groupId: '20001',
    };
    await s.host.agent.use.arrive(message);
    // 开轮晚于一到就记下的时刻：交给模型的这一条若取开轮时刻，与记下的时间戳对不上
    await new Promise(resolve => setTimeout(resolve, 10));
    await s.host.agent.use.handleMessage(message);
    expect(message.recordedAt).toEqual(expect.any(Number));
    expect(replace).toHaveBeenCalledOnce();

    const history = await historyOf(s, room);
    const stored = (await s.host.memory.use.getHistory(room, Infinity)).filter(m => m.role === 'user');
    expect(stored.map(m => m.timestamp)).toEqual([message.recordedAt]);
    expect(history.filter(m => m.role === 'user').map(m => m.timestamp)).toEqual([message.recordedAt]);
  });

  it.each([
    false,
    true,
  ])('追问宿主通知时 compose 收到归档正文与回复，不带临时附加段或转述要求（只转述 %s）', async reportOnly => {
    const s = await boot();
    await s.host.agent.use.handleMessage({
      sessionId: SESSION,
      platform: 'webui',
      source: 'report',
      content: '已经完成',
      hostNotice: { kind: 'report', id: 'n-1', untrusted: '临时附加段', reportOnly },
    });
    const stored = await s.stored();
    expect(stored).toMatchObject([{ role: 'notice', content: '已经完成' }, { role: 'assistant' }]);
    expect(s.sent[0].messages.some(m => m.content?.includes('临时附加段'))).toBe(true);
    await s.follow({
      compose: ({ history }) => {
        expect(history).toEqual(stored);
        return { prompt: ASK, maxTokens: 100 };
      },
    });
    expect(s.sent[1].messages.slice(0, -2)).toEqual(s.sent[0].messages);
  });

  it.each(['清空会话', '开始清理记忆', '停用代理'])('追问组装期间%s，丢弃失效的请求，不再交给模型', async action => {
    const s = await boot();
    await s.host.memory.use.saveMessage(SESSION, { role: 'user', content: '已清内容', timestamp: Date.now() });
    const entered = deferred();
    const release = deferred();
    s.host.contributions.use.contribute('agent:prompt', {
      id: 'slow',
      anchor: 'knowledge',
      build: async () => {
        entered.resolve();
        await release.promise;
        return null;
      },
    });
    const pending = s.follow();
    await entered.promise;
    const finish = async () => {
      release.resolve();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(s.sent).toEqual([]);
    };
    if (action === '开始清理记忆') {
      await s.clearMemory(finish);
      return;
    }
    if (action === '停用代理') await s.app.plugins.disable(agentPlugin.name);
    else {
      await s.host.agent.use.clearing([SESSION], () => s.clearMemory(() => s.host.memory.use.clearSession(SESSION)));
      expect(await s.stored()).toEqual([]);
    }
    await finish();
  });

  it('清空期间拒绝本会话的追问，其他会话照常，清完立即能用空历史追问', async () => {
    const s = await boot();
    await s.host.memory.use.saveMessage(SESSION, { role: 'user', content: '已清内容', timestamp: Date.now() });
    const clearing = s.host.agent.use.clearing([SESSION], () =>
      s.clearMemory(async () => {
        await expect(s.follow()).rejects.toMatchObject({ name: 'AbortError' });
        await s.follow({}, 'other');
        await s.host.memory.use.clearSession(SESSION);
      }),
    );
    await expect(s.follow()).rejects.toMatchObject({ name: 'AbortError' });
    await clearing;
    await s.follow();
    expect(s.sent.map(m => m.request.sessionId)).toEqual(['other', SESSION]);
    expect(s.sent[1].messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([ASK]);
  });

  it('单独清理记忆也拒绝追问，全局清理结束后仍受未完成的会话清理约束', async () => {
    const s = await boot();
    await s.clearMemory(async () => {
      await s.host.agent.use.clearing(undefined, async () => {
        await expect(s.follow({}, 'other')).rejects.toMatchObject({ name: 'AbortError' });
      });
      await expect(s.follow()).rejects.toMatchObject({ name: 'AbortError' });
    });
    expect(s.sent).toEqual([]);
    await s.follow();
    expect(s.sent).toHaveLength(1);
  });

  it('不发 token:usage，不推流式片段', async () => {
    const s = await boot();
    await s.say('你好');
    const usages = s.usages.length;
    const streams = s.streams.length;
    await s.follow();
    expect(s.usages).toHaveLength(usages);
    expect(s.streams).toHaveLength(streams);
  });

  it('compose 抛错：不调模型，followUp 以它拒绝', async () => {
    const s = await boot();
    await s.say('你好');
    const before = s.sent.length;
    await expect(
      s.follow({
        compose: () => {
          throw new Error('ZZ-BAD');
        },
      }),
    ).rejects.toThrow('ZZ-BAD');
    expect(s.sent).toHaveLength(before);
  });

  it('compose 给的输出上限超过模型的输出上限（且不超过窗口的四分之一）：不调模型，followUp 拒绝', async () => {
    const s = await boot();
    await s.say('你好');
    const before = s.sent.length;
    await expect(s.follow({ compose: () => ({ prompt: ASK, maxTokens: 1025 }) })).rejects.toThrow();
    expect(s.sent).toHaveLength(before);
    await s.follow({ compose: () => ({ prompt: ASK, maxTokens: 1024 }) });
    expect(s.sent).toHaveLength(before + 1);
  });

  it('思考档：缺省用模型的后台调用档位，ask 给了按给的', async () => {
    const s = await boot();
    await s.host.agent.use.assignModel(SESSION, { provider: PROVIDER, model: 'b' });
    await s.say('你好');
    await s.follow();
    expect(s.sent.at(-1)!.request.think).toBe('low');
    await s.follow({ think: 'off' });
    expect(s.sent.at(-1)!.request.think).toBe('off');
  });

  it('格式重试：重试在途时用重试之前那次发出的原样；重试那次（带着同一份工具定义）回来之后记下它', async () => {
    const entered = deferred();
    const release = deferred();
    const s = await boot(request => {
      if (!request.messages.some(m => m.content === 'ZZ-FEEDBACK') || request.messages.at(-1)?.content === ASK) return;
      entered.resolve();
      return release.promise;
    });
    s.host.hooks.use.middleware('agent:reply:before', async (data, next) => {
      if (data.attempt === 0) {
        data.rejection = '判不合格';
        data.retryFeedback = 'ZZ-FEEDBACK';
        data.maxRetries = 1;
      }
      await next();
    });
    const turn = s.say('你好');
    await entered.promise;
    const [rejected] = s.turnCalls();

    await s.follow();
    expect(s.sent.at(-1)!.messages).toEqual([...rejected.messages, { role: 'user', content: ASK }]);

    release.resolve();
    await turn;
    const retry = s.turnCalls().at(-1)!;
    expect(retry.request.tools).toEqual(rejected.request.tools);
    await s.follow();
    const followed = s.sent.at(-1)!;
    expect(followed.messages.slice(0, retry.messages.length)).toEqual(retry.messages);
    expect(followed.messages.at(-2)).toMatchObject({ role: 'assistant', content: (await s.stored()).at(-1)!.content });
    expect(followed.request.tools).toEqual(retry.request.tools);
  });
});

describe('followUp：记下的用不上时现组', () => {
  const triggers: Array<[string, (s: Awaited<ReturnType<typeof boot>>) => Promise<unknown>]> = [
    ['清空消息历史', s => s.clearMemory()],
    ['清空全部会话', s => s.host.hooks.use.run('memory:clear', { scope: 'all', results: [] })],
    // 记下的系统提示里有各家贡献（摘要、召回的记忆等）：只清其中一类也要丢，否则清掉的内容会随记下的请求再发出去
    [
      '只清摘要',
      s =>
        s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: SESSION, types: ['summary'], results: [] }),
    ],
    ['清理期间又说了一轮', s => s.clearMemory(async () => void (await s.say('清理期间')))],
    ['history:changed', s => s.host.events.use.emit('history:changed', { sessionId: SESSION })],
    [
      '压缩做完',
      s =>
        s.host.events.use.emit('session:step', {
          sessionId: SESSION,
          stepId: 'zz',
          kind: 'compress',
          status: 'done',
          text: '对话已压缩',
        }),
    ],
    ['会话删除', s => s.host.events.use.emit('session:deleted', SESSION)],
    ['换了模型', s => s.host.agent.use.assignModel(SESSION, { provider: PROVIDER, model: 'b' })],
  ];

  it.each(triggers)('%s之后：按下一轮的组法现组（干跑），不用记下的', async (_name, trigger) => {
    const s = await boot();
    await s.say('你好');
    expect(live(s.turnCalls().at(-1)!)).toBe(true);
    await trigger(s);

    await s.follow();

    const followed = s.sent.at(-1)!;
    expect(live(followed)).toBe(false);
    expect(followed.messages.at(-1)).toEqual({ role: 'user', content: ASK });
    expect(followed.request.toolChoice).toBe('none');
  });

  it('换了模型：发给会话现在的模型', async () => {
    const s = await boot();
    await s.say('你好');
    await s.host.agent.use.assignModel(SESSION, { provider: PROVIDER, model: 'b' });
    await s.follow();
    expect(s.sent.at(-1)!.model).toBe('b');
  });

  const harmless: Array<[string, (s: Awaited<ReturnType<typeof boot>>) => Promise<unknown>]> = [
    [
      '压缩开始',
      s =>
        s.host.events.use.emit('session:step', {
          sessionId: SESSION,
          stepId: 'zz',
          kind: 'compress',
          status: 'start',
          text: '正在压缩',
        }),
    ],
    [
      '别的步做完',
      s =>
        s.host.events.use.emit('session:step', {
          sessionId: SESSION,
          stepId: 'zz',
          kind: 'llm-retry',
          status: 'done',
          text: '重发成功',
        }),
    ],
    ['别的会话 history:changed', s => s.host.events.use.emit('history:changed', { sessionId: 'zz-other' })],
    [
      '清空别的会话',
      s => s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 'zz-other', results: [] }),
    ],
  ];

  it.each(harmless)('%s：照用记下的', async (_name, trigger) => {
    const s = await boot();
    await s.say('你好');
    await trigger(s);
    await s.follow();
    expect(live(s.sent.at(-1)!)).toBe(true);
  });

  it('一轮的最后一次请求带工具调用（被停下）：不记，用之前记下的', async () => {
    const s = await boot();
    await s.say('你好');
    const first = s.turnCalls().at(-1)!;
    const answer = (await s.stored()).at(-1)!;
    await s.say('ZZ-STOP 查一下');
    expect(s.outcomes).toEqual(['replied', 'aborted']);

    await s.follow();

    const followed = s.sent.at(-1)!;
    expect(followed.messages).toEqual([
      ...first.messages,
      expect.objectContaining({ role: 'assistant', content: answer.content, timestamp: answer.timestamp }),
      { role: 'user', content: ASK },
    ]);
  });

  it('一轮的最后一次请求带工具调用、之前没记下过：现组', async () => {
    const s = await boot();
    await s.say('ZZ-STOP 查一下');
    expect(s.outcomes).toEqual(['aborted']);
    await s.follow();
    expect(live(s.sent.at(-1)!)).toBe(false);
  });
});

describe('每轮材料的落点：正常一轮与现组', () => {
  /** 给的每个锚位各挂一块材料（正文是「ZZ-<锚位>」），说两轮 */
  const twoTurns = async (...anchors: Array<'turn-context' | 'turn-hint'>) => {
    const s = await boot();
    for (const anchor of anchors) {
      s.host.contributions.use.contribute('agent:prompt', { id: anchor, anchor, build: () => `ZZ-${anchor}` });
    }
    await s.say('<一>');
    await s.say('<二>');
    return s;
  };
  /** 每条消息的样子：材料、LIVE 与 ASK 取正文，其余取角色 */
  const layout = (messages: readonly Message[]) =>
    messages.map(m => (typeof m.content === 'string' && m.content.startsWith('ZZ-') ? m.content : m.role));
  /** 记下的请求作废之后续问：交回现组发出的消息 */
  const rebuilt = async (s: Awaited<ReturnType<typeof boot>>) => {
    await s.host.events.use.emit('history:changed', { sessionId: SESSION });
    await s.follow();
    return s.sent.at(-1)!.messages;
  };

  it('正常一轮：turn-context 与 turn-hint 的块落在这一轮的输入之前、全部历史之后', async () => {
    const s = await twoTurns('turn-context', 'turn-hint');
    expect(layout(s.turnCalls().at(-1)!.messages)).toEqual([
      'system',
      'user',
      'assistant',
      'ZZ-turn-context',
      'ZZ-turn-hint',
      'user',
      LIVE,
    ]);
  });

  it('现组：turn-context 的块落在全部历史之后，不插进历史中间', async () => {
    const s = await twoTurns('turn-context');
    expect(layout(await rebuilt(s))).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'ZZ-turn-context',
      ASK,
    ]);
  });

  it('现组：没有这一轮的输入，turn-hint 的块弃置，不插进历史中间', async () => {
    const s = await twoTurns('turn-hint');
    expect(layout(await rebuilt(s))).toEqual(['system', 'user', 'assistant', 'user', 'assistant', ASK]);
  });
});
