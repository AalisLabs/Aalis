import { afterEach, expect, it, vi } from 'vitest';
import { agent, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens, LLMCapabilities } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type IncomingMessage,
  type Message,
  placeOf,
  prepareLLMMessages,
  settledBefore,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callTool, StepModel, stepModelPlugin, VisionModel } from '../fixtures/step-llm.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { silentLogger } from '../helpers/silent-logger.js';

const sessionId = 'zz-session';
let app: App;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.stop();
});

const room = 'onebot:10000:group:20001';
const report = (sessionId: string, platform: string, content: string): IncomingMessage => ({
  sessionId,
  platform,
  source: 'report',
  people: [],
  hostNotice: { kind: 'report' },
  content,
});

async function setup(
  noChat = false,
  decide: ConstructorParameters<typeof StepModel>[0] = () => ({ content: '回答' }),
  settings: Record<string, unknown> = {},
  Model = StepModel,
) {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const model = new Model(decide, 4096);
  const host = app.bind({ agent, events, contributions, memory, hooks, provide, services, tools });
  host.provide.use(
    sessionManager,
    sessionTableManager([storedRoom(room), { id: sessionId, createdFrom: 'webui', children: [], kind: 'owner' }]),
  );
  await app.plugins.register(noChat ? createMockLLMPlugin({ chat: false }) : stepModelPlugin(model));
  await app.plugins.register(memoryPlugin);
  await app.plugins.register(archive, { debugLogs: false });
  await app.plugins.register(agentPlugin, settings);
  const usage: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', u => void usage.push(u));
  const ask = (content: string) =>
    host.agent.use.handleMessage({ sessionId, platform: 'webui', userId: 'console', content });
  return { host, model, usage, ask };
}

const queryWithPreface = (content = '我去查一下') => ({ ...callTool('query'), content });

function collectSent(host: Awaited<ReturnType<typeof setup>>['host']) {
  const sent: string[] = [];
  host.events.use.on('outbound:message', m => void sent.push(m.content));
  return sent;
}

function rejectFirstReply(host: Awaited<ReturnType<typeof setup>>['host'], beforeReject?: () => void) {
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    if (!data.attempt) {
      beforeReject?.();
      data.maxRetries = 1;
      data.rejection = '格式错';
    }
    await next();
  });
}

it('无对话模型的错误轮也应结束流', async () => {
  const { host, ask } = await setup(true);
  const sequence: string[] = [];
  host.events.use.on('outbound:stream', e => {
    if (e.done) sequence.push('done');
  });
  host.events.use.on('outbound:message', e => void sequence.push(e.content.slice(0, 4)));
  await ask('你好');
  expect(sequence).toEqual(['done', '[系统]']);
});

it('压缩可用回复空间后，报告的预留与实际请求一致', async () => {
  const { host, ask, usage, model } = await setup();
  const sessions: string[] = [];
  host.events.use.on('outbound:stream', e => void sessions.push(e.sessionId));
  await ask('长'.repeat(2200));
  expect([...new Set(sessions)]).toEqual([sessionId]);
  const max = model.requests[0].maxTokens;
  expect(max).toBeLessThan(1024);
  expect([usage[0].maxTokens, usage[0].breakdown.reservedForReply]).toEqual([max, max]);
});

it('并行构建结束时只采用仍登记在原键上的贡献', async () => {
  const { host, ask, model } = await setup();
  const gate = holdStep();
  const list = { id: 'list', anchor: 'knowledge', rebuildEachCall: true, build: () => '清单' } as const;
  const withdraw = host.contributions.use.contribute('agent:prompt', list);
  const keep = { ...list, id: 'keep', build: () => '保留' };
  const renew = host.contributions.use.contribute('agent:prompt', keep);
  host.contributions.use.contribute('agent:prompt', { ...list, id: 'replace', build: () => '被替换' });
  host.contributions.use.contribute('agent:prompt', {
    id: 'retrieval',
    anchor: 'context',
    async build() {
      await gate.wait();
      return '检索结果';
    },
  });
  const turn = ask('问');
  await gate.entered;
  withdraw();
  renew();
  host.contributions.use.contribute('agent:prompt', keep);
  host.contributions.use.contribute('agent:prompt', { ...list, id: 'replace', build: () => '新内容' });
  gate.release();
  await turn;
  const texts = model.requests[0].messages.map(m => m.content);
  expect(texts).toContain('保留');
  expect(texts).toContain('检索结果');
  expect(texts).not.toContain('清单');
  expect(texts).not.toContain('被替换');
});

it('超时贡献在插话和工具返回后都缺席，估算和下一轮仍可构建', async () => {
  const { host, ask, model } = await setup(false, (_, n) => (n === 1 ? callTool('query') : { content: '回答' }), {
    promptBuildTimeoutMs: 20,
  });
  const gate = holdStep();
  const builds: boolean[] = [];
  host.contributions.use.contribute('agent:prompt', {
    id: 'joined',
    anchor: 'context',
    build: ({ inputs }) => (inputs.length > 1 ? '插话上下文' : null),
  });
  host.contributions.use.contribute('agent:prompt', {
    id: 'slow',
    anchor: 'context',
    async build({ signal, dryRun }) {
      builds.push(dryRun);
      if (builds.length > 1) return '检索结果';
      signal!.addEventListener('abort', () => gate.release(), { once: true });
      await gate.wait();
      return null;
    },
  });
  const held = model.hold(1);
  const first = ask('甲');
  await gate.entered;
  const joined = ask('乙');
  await held.entered;
  await host.events.use.emit('token:request', { sessionId });
  held.release();
  await Promise.all([first, joined]);
  expect(model.requests[0].messages.filter(m => m.role === 'user')).toHaveLength(2);
  expect(model.requests[0].messages.some(m => m.content === '插话上下文')).toBe(true);
  expect(model.requests[1].messages.some(m => m.role === 'tool')).toBe(true);
  await ask('下一轮');
  expect(builds).toEqual([false, true, false]);
  expect(model.requests.map(r => r.messages.some(m => m.content === '检索结果'))).toEqual([false, false, true]);
});

it('格式重试不再注入已经撤下的动态贡献', async () => {
  const { host, ask, model, usage } = await setup();
  const withdraw = host.contributions.use.contribute('agent:prompt', {
    id: 'skills-discovery',
    anchor: 'knowledge',
    rebuildEachCall: true,
    build: () => '旧清单',
  });
  rejectFirstReply(host, withdraw);
  await ask('问');
  expect(usage[0].breakdown.skills).toBeGreaterThan(0);
  expect(usage[1].breakdown.skills).toBe(0);
  expect(model.requests.map(r => r.messages.some(m => m.content === '旧清单'))).toEqual([true, false]);
});

it('格式重试追加的反馈在用量里算进其他系统消息，不算进人设', async () => {
  const { host, ask, usage } = await setup();
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    if (!data.attempt) {
      data.maxRetries = 1;
      data.rejection = '格式错';
      data.retryFeedback = '请严格按照规定的格式重新输出。'.repeat(10);
    }
    await next();
  });
  await ask('问');
  const [first, retry] = usage.map(u => u.breakdown);
  expect(retry.persona).toBe(first.persona);
  expect(retry.injectors).toEqual({ ...first.injectors, 'reply-feedback': expect.any(Number) });
  expect(retry.systemOther).toBeGreaterThan(first.systemOther);
});

it('格式重试重新组装并裁剪动态知识块，两次请求各带一份延续提示', async () => {
  const { host, ask, model } = await setup();
  for (let n = 0; n < 14; n++) {
    host.contributions.use.contribute('agent:prompt', {
      id: `skills-activation-${n}`,
      anchor: 'knowledge',
      rebuildEachCall: true,
      build: () => `技能${n}${'知'.repeat(74)}`,
    });
  }
  rejectFirstReply(host);
  await ask('文'.repeat(1050));
  const prefix = '[系统提示] 由于上下文长度限制';
  expect(model.requests.map(r => r.messages.filter(m => m.content?.startsWith(prefix)).length)).toEqual([1, 1]);
});

it.each([1, 2])('格式重试夹带工具调用时拒绝前言，只发出和归档合格回复（重试上限 %i）', async maxRetries => {
  const { host, ask, model } = await setup(false, (_, n) =>
    n === 2 ? queryWithPreface() : { content: n === 1 ? '格式错' : '合格' },
  );
  const sent = collectSent(host);
  const checked: string[] = [];
  const rejected: string[] = [];
  host.events.use.on('outbound:stream', chunk => {
    if (chunk.rejected) rejected.push(toSource(chunk.rejected));
  });
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    checked.push(data.content);
    if (!data.attempt) {
      data.rejection = '格式错';
      data.maxRetries = maxRetries;
    } else if (maxRetries === 2 && !data.content) {
      data.rejection = '缺少正文';
      data.retryFeedback = '请补上正文';
    }
    await next();
  });
  await ask('查询');
  expect(model.requests).toHaveLength(1 + maxRetries);
  const history = await host.memory.use.getFullHistory(sessionId, Infinity);
  const final = history.filter(m => m.role === 'assistant').map(m => m.content);
  const accepted = maxRetries === 1 ? [] : ['合格'];
  expect({ sent, final }).toEqual({ sent: accepted, final: accepted });
  expect(checked).toEqual(['格式错', '', ...accepted]);
  expect(rejected).toEqual(['格式错', maxRetries === 1 ? '格式重试的回复带有工具调用' : '缺少正文']);
  if (maxRetries === 2) expect(model.requests[2].messages.at(-1)?.content).toBe('请补上正文');
});

/** 整段回复（不流式）的模型：结束原因原样交给 agent */
class Whole extends StepModel {
  override readonly capabilities = [LLMCapabilities.Chat, LLMCapabilities.ToolCalling];
}

it('第一次回复以 tool_calls 结束却没带调用：这一版不发出，记的原因说没带调用、不说成格式重试', async () => {
  const { host, ask, model } = await setup(
    false,
    () => ({ content: '我先查一下', finishReason: 'tool_calls' }),
    {},
    Whole,
  );
  const sent = collectSent(host);
  const rejected: string[] = [];
  host.events.use.on('outbound:stream', chunk => {
    if (chunk.rejected) rejected.push(toSource(chunk.rejected));
  });
  await ask('查询');
  expect(model.requests).toHaveLength(1);
  expect(sent).toEqual([]);
  expect(rejected).toEqual(['回复以工具调用结束，却没带调用']);
});

it('格式重试只以工具调用结束时，前言不发出、不归档，追问也不复用这次请求', async () => {
  const { host, ask, model } = await setup(
    false,
    (_, n) => (n === 1 ? { content: '格式错' } : { content: '我先查一下', finishReason: 'tool_calls' }),
    {},
    Whole,
  );
  const sent = collectSent(host);
  rejectFirstReply(host);
  await ask('查询');
  expect(model.requests).toHaveLength(2);
  expect(sent).toEqual([]);
  expect((await host.memory.use.getHistory(sessionId)).filter(m => m.role === 'assistant')).toEqual([]);
  const follow = host.agent.use.followUp(sessionId, {
    purpose: '摘要',
    compose: () => ({ prompt: '总结', maxTokens: 100 }),
  });
  await expect(follow).rejects.toThrow('续问禁止工具调用');
  expect(model.requests[2].messages.slice(0, -1)).toEqual(model.requests[0].messages);
});

it('格式重试带着上一次请求的工具定义、这一次不许调用，这一轮的工具调用与结果照在消息里', async () => {
  const { host, ask, model } = await setup(false, (_, n) =>
    n === 1 ? callTool('lookup') : { content: n === 2 ? '格式错' : '好' },
  );
  host.provide.use(
    tools,
    makeToolRegistry(silentLogger(), () => ({ groups: ['other'], switches: {} })),
  );
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'lookup', description: '查', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => ({ content: '查到了' }),
    policy: { level: 0, confirm: false },
  });
  const sent = collectSent(host);
  rejectFirstReply(host);
  await ask('查');
  expect(sent).toEqual(['好']);
  expect(model.requests).toHaveLength(3);
  const [, last, retry] = model.requests;
  expect(last.tools?.map(tool => tool.function.name)).toEqual(['lookup']);
  expect(last.toolChoice).toBeUndefined();
  expect(retry.tools).toEqual(last.tools);
  expect(retry.toolChoice).toBe('none');
  expect(retry.messages.some(m => m.toolCalls?.length)).toBe(true);
  expect(retry.messages.some(m => m.role === 'tool' && m.content === '查到了')).toBe(true);
});

it('只转述通知时，模型误发工具调用后仍可纠正一次', async () => {
  const { host, model } = await setup(false, (_, n) => (n === 1 ? queryWithPreface() : { content: '已完成' }));
  const sent = collectSent(host);
  await host.agent.use.handleMessage({
    ...report(sessionId, 'webui', '已完成'),
    hostNotice: { kind: 'report', reportOnly: true },
  });
  expect(model.requests).toHaveLength(2);
  expect(sent).toEqual(['已完成']);
});

it.each([
  ['通知', '人话'],
  ['人话', '通知'],
] as const)('叠加未能插进本轮时按到达顺序开轮，%s 排在 %s 之前', async (first, second) => {
  const { host, ask, model } = await setup();
  const held = model.hold(1);
  const start = ask('第一句');
  await held.entered;
  const send = {
    人话: () => ask('人话'),
    通知: () => host.agent.use.handleMessage(report(sessionId, 'webui', '通知')),
  };
  const pending = [send[first](), send[second]()];
  held.release();
  await Promise.all([start, ...pending]);
  const records = await host.memory.use.getHistory(sessionId);
  const inputs = records.filter(m => m.role === 'notice' || m.role === 'user');
  expect(inputs.map(m => m.content)).toEqual(['第一句', first, second].map(s => expect.stringContaining(s)));
});

it('放开清理后新到的消息不能越过清理期间先交来的消息', async () => {
  const { host, ask, model } = await setup();
  const clear = host.agent.use.clearing([sessionId], async () => {});
  const early = ask('先到');
  await clear;
  await Promise.all([early, ask('后到')]);
  expect(model.requests[0].messages.find(m => m.role === 'user')?.content?.slice(-2)).toBe('先到');
});

it('清理向量记忆期间开轮，清完才返回的回复不能让追问带上已清内容', async () => {
  const { host, model, ask } = await setup();
  const withdraw = host.contributions.use.contribute('agent:prompt', {
    id: 'recall',
    anchor: 'turn-context',
    build: () => '待清的记忆',
  });
  const held = model.hold(1);
  let turn!: Promise<unknown>;
  await host.hooks.use.run(
    'memory:clear',
    { scope: 'session', sessionId, types: ['vector'], results: [] },
    async () => {
      turn = ask('你好');
      await held.entered;
      withdraw();
    },
  );
  held.release();
  await turn;
  await host.agent.use.followUp(sessionId, { purpose: '摘要', compose: () => ({ prompt: '总结', maxTokens: 50 }) });
  expect(model.requests.map(r => r.messages.some(m => m.content === '待清的记忆'))).toEqual([true, false]);
});

it('会话删除后不再用迟到的旧快照发布用量', async () => {
  const { host, ask, usage } = await setup();
  await ask('旧内容');
  const seen = deferred(),
    go = deferred();
  host.contributions.use.contribute('agent:prompt', {
    id: 'slow',
    anchor: 'knowledge',
    build: async () => {
      seen.resolve();
      await go.promise;
      return null;
    },
  });
  const pending = host.events.use.emit('token:request', { sessionId });
  await seen.promise;
  await host.agent.use.clearing([sessionId], async () => {
    await host.events.use.emit('session:deleted', sessionId);
    await host.memory.use.clearSession(sessionId);
  });
  go.resolve();
  await pending;
  expect(usage.filter(u => !u.turnId)).toEqual([]);
});

it('用量订阅者等待时删除会话，快照完成后不重建日志节流记录', async () => {
  const { host } = await setup();
  const impl = host.services.use.get(agent) as unknown as { tokenLogState: Map<string, unknown> };
  const snapshot = () => host.events.use.emit('token:request', { sessionId });
  await snapshot();
  expect(impl.tokenLogState.get(sessionId)).toMatchObject({ count: 1 });
  const gate = holdStep();
  host.events.use.on('token:usage', gate.wait);
  const pending = snapshot();
  await gate.entered;
  await host.events.use.emit('session:deleted', sessionId);
  gate.release();
  await pending;
  expect(impl.tokenLogState.has(sessionId)).toBe(false);
});

it.each([1, 4])('工具交出的 %i 张图只发一次，格式纠正能在窗口内完成', async count => {
  const { host, ask, model } = await setup(
    false,
    (request, n) => {
      if (n === 1) return callTool('picture');
      return { content: n === 2 ? '错'.repeat(Math.floor((request.maxTokens! - 5) / 1.5)) : '好' };
    },
    {},
    VisionModel,
  );
  host.provide.use(
    tools,
    makeToolRegistry(silentLogger(), () => ({ groups: ['other'], switches: {} })),
  );
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'picture', description: '图', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => ({ content: '图', images: Array<string>(count).fill('data:image/png;base64,iVBORw0KGgo=') }),
    policy: { level: 0, confirm: false },
  });
  const sent = collectSent(host);
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    if (!data.attempt) {
      data.maxRetries = 1;
      data.rejection = '格式错';
      data.retryFeedback = '请按要求填写全部字段。'.repeat(6);
    }
    await next();
  });
  await ask('看图');
  expect(sent).toEqual(['好']);
  expect(model.requests.map(r => r.messages.find(m => m.role === 'tool')?.images?.length ?? 0)).toEqual([0, count, 0]);
  expect(model.requests[2].messages.find(m => m.role === 'tool')?.content).toBe('图');
});

it('终态提交前已成功停下，不再请求格式重试', async () => {
  const { host, ask, model } = await setup();
  let stopped = false;
  rejectFirstReply(host, () => {
    stopped = host.agent.use.abort(sessionId);
  });
  await ask('问');
  expect(stopped).toBe(true);
  expect(model.requests.length).toBe(1);
});

it('未知角色和种类与对象内置属性重名时仍落到合法角色并保留原文', () => {
  const input: Message[] = [
    { role: 'constructor', content: '原文' },
    { role: 'user', kind: 'toString', content: '正文' },
  ];
  expect(prepareLLMMessages([{ role: 'notice', kind: '', content: '通知' }])[0].content).toBe('[系统通知] 通知');
  expect(prepareLLMMessages(input)).toEqual([{ role: 'system', content: '原文' }, input[1]]);
});

it('达到工具轮数上限时，房间不应收到带未执行调用的前言', async () => {
  const { host, model } = await setup(
    false,
    (_request, n) => (n <= 2 ? queryWithPreface(`我去查第${n}项`) : { content: '查完了' }),
    { maxToolIterations: 1 },
  );
  let validations = 0;
  host.hooks.use.middleware('agent:reply:before', async (_, next) => {
    validations++;
    await next();
  });
  const sent = collectSent(host);
  await host.agent.use.handleMessage({ sessionId: room, platform: 'onebot', content: '查询', userId: '1' });
  expect(model.requests.length).toBe(2);
  expect(sent).not.toContain('我去查第2项');
  expect(validations).toBe(0);
});

it('打断者先开轮后，排队通知沿用已到达的截断点，判完的群话仍在上文里', async () => {
  const { host, model } = await setup(false, undefined, { whileBusy: 'interrupt' });
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const gate = holdStep();
  host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
    if (message.content !== '已判完') await next();
  });
  host.hooks.use.middleware('agent:reply:before', async (_, next) => {
    await gate.wait();
    await next();
  });
  const human = (content: string): IncomingMessage => ({ sessionId: room, platform: 'onebot', userId: '1', content });
  const agent = host.agent.use;
  const opening = human('开头');
  await agent.arrive(opening);
  const first = agent.handleMessage(opening);
  await gate.entered;
  now += 100;
  const queuedAt = now;
  const queued = report(room, 'onebot', '先来的通知');
  const notice = agent.handleMessage(queued);
  now += 100;
  const dropped = human('已判完');
  await agent.arrive(dropped);
  await agent.handleMessage(dropped);
  now += 100;
  const next = human('打断');
  await agent.arrive(next);
  const interrupt = agent.handleMessage(next);
  gate.release();
  await Promise.all([first, notice, interrupt]);
  expect(model.requests[2].messages.at(-1)?.content).toContain('先来的通知');
  expect(model.requests.map(r => r.messages.some(m => m.content?.includes('已判完')))).toEqual([false, true, true]);
  const records = await host.memory.use.getHistory(room);
  const cuts = records.map(m => settledBefore([m])).filter(Number.isFinite);
  expect(cuts).toEqual([opening.recordedAt, next.recordedAt, next.recordedAt]);
  expect(placeOf(queued)).toBe(queuedAt);
});

it.each(['空闲', '重载代理'])('同毫秒连续归档，%s后通知轮沿用已到达的位置，删除会话后重新起算', async state => {
  const { host } = await setup();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const read = vi.spyOn(host.services.use.get(memory)!, 'getFullHistory');
  const say = async (content: string) => {
    const message: IncomingMessage = { sessionId: room, platform: 'onebot', userId: '1', content };
    await host.agent.use.arrive(message);
    await host.agent.use.handleMessage(message);
    return message.recordedAt!;
  };
  await say('第一句');
  read.mockClear();
  const previous = await say('第二句');
  expect(previous).toBeGreaterThan(Date.now());
  expect(read).not.toHaveBeenCalled();
  if (state === '重载代理') {
    const pending: IncomingMessage = { sessionId: room, platform: 'onebot', userId: '1', content: '待判定' };
    await host.agent.use.arrive(pending);
    await app.plugins.reload(agentPlugin.name);
  }
  const notice = report(room, 'onebot', '通知');
  await host.agent.use.handleMessage(notice);
  expect(settledBefore(await host.memory.use.getHistory(room))).toBe(previous);
  await host.agent.use.clearing([room], async () => {
    await host.events.use.emit('session:deleted', room);
    await host.memory.use.clearSession(room);
  });
  await host.agent.use.handleMessage(notice);
  expect(settledBefore(await host.memory.use.getHistory(room))).toBe(Date.now());
});

it('重载后第一轮读不出之前的截断点时照常归档、回复，截断点取这条输入的位置', async () => {
  const { host, model, ask } = await setup();
  await ask('之前的话');
  await app.plugins.reload(agentPlugin.name);
  vi.spyOn(host.services.use.get(memory)!, 'getFullHistory').mockRejectedValueOnce(new Error('存储断开'));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
  await ask('重载后的话');
  expect(model.requests.at(-1)?.messages.at(-1)?.content).toContain('重载后的话');
  const history = await host.memory.use.getHistory(sessionId);
  expect(history.slice(-2).map(m => m.role)).toEqual(['user', 'assistant']);
  expect(settledBefore(history)).toBeLessThanOrEqual(history.at(-2)!.timestamp!);
  expect(settledBefore(history)).toBeGreaterThan(settledBefore(history.slice(0, -2)));
});

it('历史条数统计和读取之间到的插话，归档和模型都收到时应计入用量一次', async () => {
  const { host, model, usage } = await setup(false, undefined, { historyLimit: 20 });
  const inner = host.services.use.get(memory) as MemoryService;
  const counted = deferred(),
    go = deferred();
  host.provide.use(
    memory,
    wrapMemory(inner, {
      countHistory: async (id: string) => {
        const count = await inner.countHistory(id);
        counted.resolve();
        await go.promise;
        return count;
      },
    }),
    { priority: 1000 },
  );
  const say = async (content: string) => {
    const m = { sessionId: room, platform: 'onebot', content, userId: '1' };
    await host.agent.use.arrive(m);
    return host.agent.use.handleMessage(m);
  };
  const first = say('首条');
  await counted.promise;
  const joined = say('插话');
  await new Promise(resolve => setImmediate(resolve));
  go.resolve();
  await Promise.all([first, joined]);
  expect(model.requests[0].messages.filter(m => m.role === 'user').length).toBe(2);
  expect((await inner.getHistory(room)).filter(m => m.role === 'user').length).toBe(2);
  expect(usage[0].historyMessages).toBe(2);
});

it('空调用 id 随结果归档后，下一轮不能丢掉整组', async () => {
  const { host, ask, model } = await setup(false, (_request, n) =>
    n === 1 ? callTool('query', {}, '') : { content: '回答' },
  );
  await ask('查询');
  expect((await host.memory.use.getHistory(sessionId)).filter(m => m.role === 'tool')).toHaveLength(1);
  await ask('追问');
  expect(model.requests[2].messages.filter(m => m.role === 'tool')).toHaveLength(1);
});

it('工具结果上限应包含截断说明和参数报错', async () => {
  const { host, ask, model } = await setup(
    false,
    (_request, n) =>
      n === 1
        ? {
            content: null,
            toolCalls: [
              { id: 'valid', type: 'function', function: { name: 'query', arguments: '{}' } },
              { id: 'invalid', type: 'function', function: { name: 'query', arguments: '错'.repeat(300) } },
            ],
          }
        : { content: '已收到' },
    { toolResultMaxRatio: 0.01 },
  );
  host.hooks.use.middleware('agent:tool:after', async (data, next) => {
    data.result = '文'.repeat(800);
    await next();
  });
  await ask('查询');
  const sizes = model.requests[1].messages.filter(m => m.role === 'tool').map(m => estimateTextTokens(m.content ?? ''));
  expect(
    sizes.map(n => n <= Math.floor(model.contextLength * 0.01)),
    JSON.stringify(sizes),
  ).toEqual([true, true]);
});

it('工具从上下文知道结果至多多少：不超过它的一字不动地交给模型', async () => {
  const { host, ask, model } = await setup(false, (_r, n) => (n <= 2 ? callTool('query') : { content: '收到' }), {
    toolResultMaxRatio: 0.03,
  });
  host.provide.use(
    tools,
    makeToolRegistry(silentLogger(), () => ({ groups: ['other'], switches: {} })),
  );
  const given: string[] = [];
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'query', description: '查询', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    handler: async (_args, { resultMaxTokens = 0 }) => {
      let result = '';
      while (estimateTextTokens(`${result}文`) <= resultMaxTokens) result += '文';
      given.push(given.length ? `${result}文` : result);
      return given.at(-1)!;
    },
  });
  await ask('查询');
  expect(given[0].length).toBeGreaterThan(50);
  const results = model.requests[2].messages.filter(m => m.role === 'tool').map(m => m.content);
  expect(results[0]).toBe(given[0]);
  expect(results[1]).toContain('工具输出已截断');
});

it('一轮里模型的上下文长度与推理档位换了（如换了账号）：之后的各次调用按现在的裁剪、限工具结果、带档位', async () => {
  const { host, ask, model, usage } = await setup(
    false,
    (_r, n) => (n <= 2 ? callTool('query') : { content: '收到' }),
    {
      toolResultMaxRatio: 0.03,
      think: 'deep',
    },
  );
  const deep = { levels: [{ id: 'deep', label: '深' }], default: 'deep', background: 'deep' };
  Object.assign(model, { thinking: deep });
  host.provide.use(
    tools,
    makeToolRegistry(silentLogger(), () => ({ groups: ['other'], switches: {} })),
  );
  const limits: Array<number | undefined> = [];
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'query', description: '查询', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    handler: async (_args, { resultMaxTokens }) => {
      limits.push(resultMaxTokens);
      Object.assign(model, { contextLength: 3000, thinking: { ...deep, levels: [{ id: 'shallow', label: '浅' }] } });
      return '结果';
    },
  });
  await ask('查询');
  expect(model.requests.map(r => r.think)).toEqual(['deep', undefined, undefined]);
  expect(limits).toEqual([122, 90]);
  expect(usage.map(u => u.contextWindow)).toEqual([4096, 3000, 3000]);
  // 给输出留的位置至多为窗口的四分之一，跟着现在的窗口算
  expect(usage[0].tokenBudget - usage[1].tokenBudget).toBe(4096 - 1024 - (3000 - 750));
});

it('接着委派轮追问，compose 应认出已经存下且出现在请求里的任务', async () => {
  const { host, model } = await setup();
  await host.agent.use.handleMessage({
    sessionId,
    platform: 'webui',
    source: 'subagent:message',
    triggerType: 'proactive',
    content: '交给你查询',
  });
  const stored = await host.memory.use.getHistory(sessionId);
  expect(stored.map(m => m.role)).toEqual(['notice', 'assistant']);
  expect(model.requests[0].messages.some(m => m.content?.includes('交给你查询'))).toBe(true);
  let stamps: Array<number | undefined> = [];
  await host.agent.use.followUp(sessionId, {
    purpose: '摘要',
    compose: ({ history }) => {
      stamps = history.map(m => m.timestamp);
      return { prompt: '概括', maxTokens: 100 };
    },
  });
  expect(stamps).toEqual(stored.map(m => m.timestamp));
});

it('请求钩子中停下回合，模型不再接到请求', async () => {
  const { host, ask, model } = await setup();
  host.hooks.use.middleware('agent:llm:before', async (_, next) => {
    expect(host.agent.use.abort(sessionId)).toBe(true);
    await next();
  });
  await ask('查询');
  expect(model.requests).toHaveLength(0);
});

it('工具结果额度恰好只够截断说明时保留完整说明', async () => {
  const note = '\n... [工具输出已截断，原始长度 800 字符]';
  const { host, ask, model } = await setup(false, (_r, n) => (n === 1 ? callTool('query') : { content: '收到' }), {
    toolResultMaxRatio: estimateTextTokens(note) / 4096,
  });
  host.hooks.use.middleware('agent:tool:after', async (data, next) => {
    data.result = '文'.repeat(800);
    await next();
  });
  await ask('查询');
  expect(model.requests[1].messages.find(m => m.role === 'tool')?.content).toBe(note);
});

it.each([
  'agent:tool:before',
  'agent:tool:after',
] as const)('%s 抛错时保留工具起止时间，错误文本按上限截短', async hook => {
  const { host, ask, model } = await setup(false, (_r, n) => (n === 1 ? callTool('query') : { content: '收到' }), {
    toolResultMaxRatio: 0.002,
  });
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  host.hooks.use.middleware(hook, async () => {
    now = 1050;
    throw new Error('异常'.repeat(500));
  });
  await ask('查询');
  const history = await host.memory.use.getHistory(sessionId);
  const call = history.at(-1)?.segments?.find(s => s.type === 'tool_call');
  expect(call).toMatchObject({ startTime: hook === 'agent:tool:before' ? 1050 : 1000, endTime: 1050 });
  const result = model.requests[1].messages.find(m => m.role === 'tool')?.content;
  expect(result).toMatch(/^\{"error/);
  expect(estimateTextTokens(result!)).toBeLessThanOrEqual(8);
});
