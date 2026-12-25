import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { sessionInfoOf, storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 多方房间里每条输入写明对谁说的：看得见的才算（@、引用、戳一戳，触发插件按名字认出的点名），触发没触发回复是另一回事。多方与否
// 取会话管理里这个会话记下的聊天窗口（建档时按出生平台的适配器声明算出），每轮开轮时取一次，不按每条消息现算；一对一的与没有窗口的
// 子会话不写。
// 会话管理是按 id 现造记录的替身（onebot 的房间，private 为一对一，其余类型为多方）。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

async function boot() {
  const recorder: ChatModelRequest[] = [];
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  app.bind({ provide }).provide.use(sessionManager, {
    getSession: (id: string) => sessionInfoOf(id),
    generationOf: () => 0,
  } as unknown as SessionManagerService);
  let replies = 0;
  await app.plugins.register(createMockLLMPlugin({ recorder, responses: () => ({ content: `好 ${++replies}` }) }));
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('active');
  const agent = app.bind({ agent: agentService }).agent.use;
  /** 说一句，回这一轮发给模型的请求里写的「对谁说的」；没写的为 undefined */
  return async (type: string, message: Partial<IncomingMessage> = {}) => {
    await agent.handleMessage({
      content: '你怎么看',
      sessionId: `onebot:10000:${type}:20001`,
      platform: 'onebot',
      selfId: '10000',
      userId: '30001',
      ...message,
    });
    const note = recorder.at(-1)!.messages.find(m => m.metadata?.injector === 'aim-guidance');
    return note && String(note.content);
  };
}

/** 说明里 30001 那一条写的是对谁说 */
const aimOf = (note: string | undefined) => note?.match(/^- \(.+\) \S+：(.+)$/m)?.[1];

describe('对谁说的', () => {
  it('按会话记下的多方标记写：频道与群里写，私聊不写', async () => {
    const said = await boot();
    expect(aimOf(await said('channel', { triggerType: 'immediate' })), '频道').toBe('提到你');
    expect(aimOf(await said('group', { triggerType: 'interval' })), '群').toBe('没写对谁说');
    expect(await said('private', { triggerType: 'direct' }), '私聊').toBeUndefined();
  });

  const self = '<at self id="10000">她</at> ';
  const other = '<at id="30002">乙</at> ';
  it.each<[string, Partial<IncomingMessage>, string]>([
    ['@ 她', { content: `${self}在吗`, triggerType: 'immediate' }, '对你说'],
    ['@ 她又 @ 别人', { content: `${other}${self}你们看`, triggerType: 'immediate' }, '对你说'],
    ['引用她的话', { replyTo: { messageId: '1', userId: '10000' }, triggerType: 'interval' }, '对你说'],
    ['戳她', { noticeType: 'poke', noticeTargetIsSelf: true, triggerType: 'immediate' }, '对你说'],
    ['戳别人', { noticeType: 'poke', noticeTargetIsSelf: false, triggerType: 'interval' }, '对别人说'],
    ['叫了名字', { content: '小艾在吗', triggerType: 'immediate' }, '提到你'],
    ['引用别人的话，叫了名字', { replyTo: { messageId: '1', userId: '30002' }, triggerType: 'immediate' }, '提到你'],
    ['@ 别人', { content: `${other}在吗`, triggerType: 'interval' }, '对别人说'],
    ['引用别人的话', { replyTo: { messageId: '1', userId: '30002' }, triggerType: 'interval' }, '对别人说'],
    ['引用自己的话', { replyTo: { messageId: '1', userId: '30001' }, triggerType: 'interval' }, '没写对谁说'],
    ['引用的是谁的话取不到', { replyTo: { messageId: '1' }, triggerType: 'interval' }, '没写对谁说'],
    ['自己的账号与引用的是谁都取不到', { selfId: undefined, triggerType: 'interval' }, '没写对谁说'],
    ['@全体', { content: '<at>all</at> 开会', triggerType: 'interval' }, '没写对谁说'],
    ['没经触发判定的', {}, '没写对谁说'],
  ])('%s', async (_name, message, aim) => {
    const said = await boot();
    expect(aimOf(await said('group', message))).toBe(aim);
  });

  it('没有账号的只写时间', async () => {
    const said = await boot();
    expect(await said('group', { userId: undefined })).toMatch(/^- \([^)]+\)：没写对谁说$/m);
  });

  it('owner 从 WebUI 往群里发的话，群里的人看不到：是对她说的', async () => {
    const said = await boot();
    expect(aimOf(await said('group', { platform: 'webui', userId: 'console' }))).toBe('对你说');
  });

  it('怎么回只写用得上的：对她说的先看前面在说什么，不从头再讲；没写对谁说的可以不说', async () => {
    const said = await boot();
    const you = await said('group', { content: self, triggerType: 'immediate' });
    expect(you).toContain('先看前面几条在说什么');
    expect(you).not.toContain('可以不说');
    const unsaid = await said('group', { triggerType: 'interval' });
    expect(unsaid).toContain('可以接一句，也可以不说');
    expect(unsaid).not.toContain('先看前面几条在说什么');
    expect(await said('group', { content: other, triggerType: 'interval' })).toContain('可以接一句，也可以不说');
    const named = await said('group', { content: '小艾在吗', triggerType: 'immediate' });
    expect(named).toContain('在叫你、要你做事的，顺着前面在说的回');
    for (const note of [you, unsaid, named]) {
      expect(note).toContain('上面最后这几条各是对谁说的（按时间与发送者标注认）：');
      expect(note).toContain('不要改用第三人称讲对方');
      expect(note).toContain('不要把说这话的人当成评价的对象');
    }
  });

  it('叫到她的才写怎么应对一直叫她、逗她的人：像真人那样，可以不理，过分的用群管理的工具', async () => {
    const said = await boot();
    for (const message of [{ content: self }, { content: '小艾在吗' }]) {
      const note = await said('group', { ...message, triggerType: 'immediate' });
      expect(note).toMatch(/反复叫你、逗你或刷屏的，像真人那样应对.*不理.*群管理的工具/);
    }
    expect(await said('group', { triggerType: 'interval' })).not.toContain('像真人那样应对');
  });
});

const GROUP = 'onebot:10000:group:20001';
/** 群里派出的子会话 */
const CHILD = 'session-0000abcd';
const OWNER = { platform: 'onebot', userId: '40001' };

/** 真的存档与权限：正文的发送者前缀由存档按它们写 */
async function bootArchived(contextLength = 32768) {
  const { app } = hostedApp({ owners: [OWNER] });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, messageArchive, agent: agentService, contributions, services });
  host.provide.use(
    sessionManager,
    sessionTableManager([
      storedRoom(GROUP, '群'),
      { id: CHILD, parentId: GROUP, children: [], status: 'active', createdAt: 0, updatedAt: 0 },
    ]) as never,
  );
  host.provide.use(storage, memoryStorage().service as never);
  const model = new StepModel((_request, n) => ({ content: `好 ${n}` }), contextLength);
  for (const [plugin, config] of [
    [memoryInMemoryPlugin, {}],
    [authorityPlugin, {}],
    [messageArchivePlugin, { debugLogs: false }],
    [stepModelPlugin(model), {}],
    [agentPlugin, { systemPrompt: 'test' }],
  ] as const) {
    await app.plugins.register(plugin, config);
    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
  }
  const inGroup = (message: Partial<IncomingMessage> = {}): IncomingMessage => ({
    content: '你好',
    sessionId: GROUP,
    platform: 'onebot',
    selfId: '10000',
    userId: '30001',
    nickname: '甲',
    ...message,
  });
  /** 模型在写第一句时又来了这几条，一起开下一轮 */
  const together = async (messages: Array<Partial<IncomingMessage>>) => {
    const held = model.hold(1);
    const first = host.agent.use.handleMessage(inGroup());
    await held.entered;
    const queued = messages.map(message => host.agent.use.handleMessage(inGroup(message)));
    await new Promise(resolve => setImmediate(resolve));
    held.release();
    await Promise.all([first, ...queued]);
    return model.requests.at(-1)!.messages;
  };
  return { host, model, inGroup, together };
}

const aimsIn = (messages: Message[]) =>
  messages.filter(m => m.metadata?.injector === 'aim-guidance').map(m => String(m.content));
const shapeOf = (messages: Message[]) => messages.map(m => String(m.metadata?.injector ?? m.role));

describe('对谁说的与这一轮别的各块', () => {
  it('列出的时间与账号就是那一条正文前面标的：owner 从 WebUI 说的写他在这个平台的账号，存档补写失败的写到的时刻', async () => {
    const s = await bootArchived();
    const inner = s.host.services.use.get(memory) as MemoryService;
    const replaceMessageAt = async () => {
      throw new Error('<写失败>');
    };
    s.host.provide.use(memory, wrapMemory(inner, { replaceMessageAt }), { priority: 1000 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 24, 10, 0) });
    await s.host.agent.use.handleMessage({ content: '看看', sessionId: GROUP, platform: 'webui', userId: 'console' });
    const late = s.inGroup();
    await s.host.messageArchive.use.recordArrival(late);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await s.host.agent.use.handleMessage(late);
    for (const { messages } of s.model.requests) {
      const [, time, account] = String(messages.findLast(m => m.role === 'user')!.content).match(
        /^\((.+?)\) \[(?:甲\()?(\d+)\)?\]: /,
      )!;
      expect(aimsIn(messages)[0]).toContain(`- (${time}) ${account}：`);
    }
  });

  it('群里派出的子会话不是群，owner 在里面说话不写', async () => {
    const s = await bootArchived();
    await s.host.agent.use.handleMessage({ content: '先停', sessionId: CHILD, platform: 'webui', userId: 'console' });
    expect(aimsIn(s.model.requests[0].messages)).toEqual([]);
  });

  it('没装人设、几条一起开轮：按当前轮取材的材料排在这一轮的话之后、说明它们的各块之前', async () => {
    const s = await bootArchived();
    s.host.contributions.use.contribute('agent:prompt', { id: 'tc', anchor: 'turn-context', build: () => '<材料>' });
    const messages = await s.together([{ content: '<一>' }, { content: '<二>' }]);
    const from = messages.findIndex(m => m.content === '<材料>');
    expect(shapeOf(messages.slice(from - 3, from))).toEqual(['assistant', 'user', 'user']);
    expect(shapeOf(messages.slice(from + 1))).toEqual(['system-other', 'aim-guidance']);
  });

  it('注入的块要按比例缩时，它不截成半块', async () => {
    const s = await bootArchived(4096);
    s.host.contributions.use.contribute('agent:prompt', { id: 'c', anchor: 'context', build: () => '摘'.repeat(1800) });
    const inputs = Array.from({ length: 12 }, (_, i) => ({ content: '话'.repeat(20), userId: `3010${i}` }));
    const messages = await s.together(inputs);
    expect(
      messages.some(m => String(m.content).includes('[内容已缩减]')),
      '缩了别的块',
    ).toBe(true);
    expect(aimsIn(messages)[0].match(/^- /gm)).toHaveLength(12);
    expect(aimsIn(messages)[0]).toContain('不要把说这话的人当成评价的对象');
  });
});
