import { afterEach, expect, it, vi } from 'vitest';
import { agent, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import { estimateTokens, estimateToolTokens } from '../../packages/plugin-agent/src/helpers.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { formatTimeLabel } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const sessionId = 'onebot:10000:group:20001';
const msg = (content: string) => ({ sessionId, platform: 'onebot', userId: '10001', content });
let app: App;
afterEach(async () => {
  vi.useRealTimers();
  await app.stop();
});
const calls = (ids: string[], args = '{}'): ChatResponse => ({
  content: null,
  toolCalls: ids.map(id => ({ id, type: 'function', function: { name: 'sample', arguments: args } })),
});
async function boot(first?: ChatResponse, values?: Record<string, unknown>) {
  const model = new StepModel((_req, n) => (n === 1 && first ? first : { content: '已回复' }), 4096);
  return { ...(await setup(stepModelPlugin(model), values)), model };
}

async function setup(plugin: PluginDefinition, values: Record<string, unknown> = {}) {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, tools, agent, memory, hooks, events, contributions });
  const manager = sessionTableManager([
    storedRoom(sessionId),
    { id: 'local-test', createdFrom: 'webui', children: [], kind: 'owner' },
  ]);
  host.provide.use(sessionManager, manager);
  await app.plugins.register(plugin);
  await app.plugins.register(sessionValuesPlugin({ [sessionId]: values }));
  await app.plugins.register(toolsPlugin);
  await app.plugins.register(memoryPlugin);
  await app.plugins.register(archive, { debugLogs: false });
  await app.plugins.register(agentPlugin);
  const usage: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', data => {
    usage.push(data);
  });
  let executed = 0;
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'sample', description: '返回固定长度的文本', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    handler: async () => String(++executed) + '汉'.repeat(400),
  });
  const a = host.agent.use;
  return {
    events: host.events,
    contributions: host.contributions,
    hooks: host.hooks,
    memory: host.memory,
    manager,
    a,
    usage,
    executed: () => executed,
    say: (s: string) => a.handleMessage(msg(s)),
    history: () => host.memory.use.getHistory(sessionId, Infinity),
  };
}

it('同批重号的工具调用在下一轮也必须与结果一一配对', async () => {
  const s = await boot(calls(['same', 'same']));
  await s.say('先做');
  await s.say('再问');
  const replay = s.model.requests.at(-1)!.messages;
  const ids = replay.flatMap(m => m.toolCalls?.map(call => call.id) ?? []);
  expect(new Set(ids).size).toBe(2);
  expect(replay.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(ids);
});

it('流结束时停止返回 false，回复仍会写入并发出', async () => {
  const s = await boot();
  let stopped = false;
  const sent: string[] = [];
  s.events.use.on('outbound:stream', data => {
    if (data.done) stopped = s.a.abort(sessionId, { turnId: data.turnId });
  });
  s.events.use.on('outbound:message', data => {
    sent.push(data.content);
  });
  await s.say('开轮');
  const stored = (await s.history()).filter(m => m.role === 'assistant').length;
  expect({ stopped, stored, sent }).toEqual({ stopped: false, stored: 1, sent: ['已回复'] });
});

it('并行工具结果仍超窗时完整归档并告知原因，不再调用模型', async () => {
  const s = await boot(calls(Array.from({ length: 8 }, (_, i) => String(i))));
  const sent: string[] = [];
  s.events.use.on('outbound:message', data => void sent.push(data.content));
  await s.say('查八项');
  expect(sent[0]).toContain('超出模型窗口');
  expect(s.model.requests).toHaveLength(1);
  expect(s.model.requests[0].maxTokens).toBe(s.model.maxOutputTokens);
  expect((await s.history()).filter(m => m.role === 'tool')).toHaveLength(8);
  expect(s.executed()).toBe(8);
  expect(estimateTokens(s.model.requests[0].messages)).toBeLessThanOrEqual(s.model.contextLength);
});

it('本轮输入只给回复留出部分空间时按余量申请输出', async () => {
  const s = await boot();
  await s.say('长'.repeat(2200));
  const req = s.model.requests[0];
  const remaining = s.model.contextLength - estimateTokens(req.messages) - estimateToolTokens(req.tools ?? []);
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThan(s.model.maxOutputTokens);
  expect(req.maxTokens).toBe(remaining);
});

it('群消息在条数线外也已计入历史，插入时不能重复计数', async () => {
  const s = await boot(undefined, { historyLimit: 1 });
  const inputs = ['首条', '第二条', '第三条'].map(msg);
  for (const input of inputs) await s.a.arrive(input);
  await Promise.all(inputs.map(input => s.a.handleMessage(input)));
  expect(s.model.requests[0].messages.filter(m => m.role === 'user')).toHaveLength(3);
  expect(s.usage[0].historyMessages).toBe(3);
});

it('在途请求完成不能让已经清掉的记忆在 followUp 里重新出现', async () => {
  const s = await boot();
  let recalled: string | null = '之前召回的材料';
  s.contributions.use.contribute('agent:prompt', {
    id: 'memory-vector',
    anchor: 'turn-context',
    build: () => recalled,
  });
  const gate = s.model.hold(1);
  const turn = s.say('问');
  await gate.entered;
  await s.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['vector'], results: [] }, async () => {
    recalled = null;
  });
  gate.release();
  await turn;
  await s.a.followUp(sessionId, { purpose: '摘要', compose: () => ({ prompt: '追问', maxTokens: 32 }) });
  expect(s.model.requests[1].messages.map(m => m.content)).not.toContain('之前召回的材料');
});

it('连续清理时等待中的输入只能在最后一次放开之后开轮', async () => {
  const s = await boot();
  const gate = deferred();
  const entered = deferred();
  const first = s.a.clearing([sessionId], async () => {});
  const waiting = s.say('期间的消息');
  const second = first.then(() =>
    s.a.clearing([sessionId], async () => {
      entered.resolve();
      await gate.promise;
      await s.memory.use.clearSession(sessionId);
    }),
  );
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  const count = s.model.requests.length;
  gate.resolve();
  await Promise.all([waiting, second]);
  expect({ count, retained: (await s.history()).map(m => m.role) }).toEqual({
    count: 0,
    retained: ['user', 'assistant'],
  });
});

it('仅由空白构成的非法 JSON 不应按无参执行', async () => {
  const s = await boot(calls(['c'], ' \n '));
  await s.say('调用');
  expect(s.executed()).toBe(0);
});

it.each<[string, number | undefined, number | undefined, number]>([
  ['代号不变：记下', 0, 0, 1],
  ['代号变大（会话删过）：舍弃', 0, 1, 0],
  ['会话表读不出、之后读出来了：不算删过，记下', undefined, 1, 1],
])('连续清理期间到达的群消息等最后一次放开，%s', async (_name, before, after, recorded) => {
  const s = await boot();
  const generation = vi.spyOn(s.manager, 'generationOf').mockReturnValue(before);
  const first = s.a.clearing([sessionId], async () => {});
  const arrival = s.a.arrive(msg('待归档'));
  const second = first.then(() =>
    s.a.clearing([sessionId], async () => {
      generation.mockReturnValue(after);
      await new Promise(resolve => setImmediate(resolve));
      expect(await s.history()).toHaveLength(0);
    }),
  );
  await Promise.all([arrival, second]);
  expect(await s.history()).toHaveLength(recorded);
});

it('清理按住期间交来的话，那时会话表读不出、放开时读出来了：不算删过，照样开轮', async () => {
  const s = await boot();
  const generation = vi.spyOn(s.manager, 'generationOf').mockReturnValue(undefined);
  let turn: Promise<unknown> | undefined;
  await s.a.clearing([sessionId], async () => {
    turn = s.say('期间的消息');
    generation.mockReturnValue(1);
  });
  await turn;
  expect(s.model.requests).toHaveLength(1);
});

it('整段读入十五万条历史后应保留最近的消息参与模型请求', async () => {
  const s = await boot();
  await s.memory.use.appendEntries(
    sessionId,
    Array.from({ length: 150000 }, (_, i) => ({
      archived: false,
      message: { role: 'assistant' as const, content: `历史${i}`, timestamp: i + 1 },
    })),
  );
  await s.say('追问');
  expect(s.usage[0].historyMessages).toBe(150001);
  expect(s.model.requests[0].messages.map(m => m.content)).toContain('历史149999');
});

it('用户正文以当前时间标签开头时历史重发仍与首次相同', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = await boot();
  const label = `(${formatTimeLabel(Date.now(), Date.now())})`;
  const say = (content: string) =>
    s.a.handleMessage({ sessionId: 'local-test', platform: 'webui', userId: 'console', content });
  await say(`${label} 用户自己的时间`);
  await say('下一条');
  const first = s.model.requests.map(req => req.messages.find(m => m.role === 'user')!.content);
  expect(first[1]).toBe(first[0]);
});

it.each(['system-other', 'aim-guidance'])('空历史时知识块排在本轮易变说明 %s 之前', async injector => {
  const s = await boot();
  s.contributions.use.contribute('agent:prompt', { id: 'knowledge', anchor: 'knowledge', build: () => '知识块' });
  await s.a.handleMessage(
    injector === 'system-other'
      ? { ...msg('看附件'), _attachmentDescriptions: ['附件描述'] }
      : { ...msg('提问'), triggerType: 'direct' },
  );
  const request = s.model.requests[0].messages;
  const notice = request.findIndex(m => m.metadata?.injector === injector);
  expect(notice).toBeGreaterThan(0);
  const knowledge = request.findIndex(m => m.content === '知识块');
  expect(knowledge).toBeGreaterThanOrEqual(0);
  expect(knowledge).toBeLessThan(notice);
});

it('定稿那次没报 usage 时不应显示工具调用那次的命中量', async () => {
  const responses = [
    { ...calls(['x']), usage: { promptTokens: 900, cachedPromptTokens: 780, completionTokens: 30, totalTokens: 930 } },
    { content: '定稿' },
  ];
  const s = await setup(createMockLLMPlugin({ responses }));
  await s.say('查一下');
  const reply = (await s.history()).find(m => m.content === '定稿');
  expect(reply).toBeDefined();
  expect(reply!.metadata?.modelInfo).not.toHaveProperty('cachedPromptTokens');
  expect(reply!.metadata?.modelInfo).not.toHaveProperty('promptTokens');
  expect(reply!.metadata?.modelInfo).toMatchObject({ completionTokens: 30 });
});
