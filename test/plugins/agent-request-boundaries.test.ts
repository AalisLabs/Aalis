import { afterEach, expect, it, vi } from 'vitest';
import { agent, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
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

it('格式重试不再注入已经撤下的动态贡献', async () => {
  const { host, ask, model, usage } = await setup();
  const withdraw = host.contributions.use.contribute('agent:prompt', {
    id: 'skills-discovery',
    anchor: 'knowledge',
    rebuildEachCall: true,
    build: () => '旧清单',
  });
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    if (!data.attempt) {
      withdraw();
      data.maxRetries = 1;
      data.rejection = '格式错';
    }
    await next();
  });
  await ask('问');
  expect(usage[0].breakdown.skills).toBeGreaterThan(0);
  expect(usage[1].breakdown.skills).toBe(0);
  expect(model.requests.map(r => r.messages.some(m => m.content === '旧清单'))).toEqual([true, false]);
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
  host.provide.use(tools, makeToolRegistry(silentLogger()));
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'picture', description: '图', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => ({ content: '图', images: Array<string>(count).fill('data:image/png;base64,iVBORw0KGgo=') }),
    policy: { level: 0, confirm: false },
  });
  const sent: string[] = [];
  host.events.use.on('outbound:message', m => void sent.push(m.content));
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
  host.hooks.use.middleware('agent:reply:before', async (data, next) => {
    if (!data.attempt) {
      stopped = host.agent.use.abort(sessionId);
      data.maxRetries = 1;
      data.rejection = '格式错';
    }
    await next();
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
    (_request, n) => (n <= 2 ? { ...callTool('query'), content: `我去查第${n}项` } : { content: '查完了' }),
    { maxToolIterations: 1 },
  );
  const sent: string[] = [];
  let validations = 0;
  host.hooks.use.middleware('agent:reply:before', async (_, next) => {
    validations++;
    await next();
  });
  host.events.use.on('outbound:message', m => void sent.push(m.content));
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

it('工具执行异常的文本也受上限约束，放不下截断说明时保留正文前缀', async () => {
  const { host, ask, model } = await setup(false, (_r, n) => (n === 1 ? callTool('query') : { content: '收到' }), {
    toolResultMaxRatio: 0.002,
  });
  host.hooks.use.middleware('agent:tool:before', async () => {
    throw new Error('异常'.repeat(500));
  });
  await ask('查询');
  const result = model.requests[1].messages.find(m => m.role === 'tool')?.content;
  expect(result).toMatch(/^\{"error/);
  expect(estimateTextTokens(result!)).toBeLessThanOrEqual(8);
});
