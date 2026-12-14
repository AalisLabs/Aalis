import { afterEach, expect, it } from 'vitest';
import { agent, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
import { type Message, prepareLLMMessages } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const sessionId = 'zz-session';
let app: App;
afterEach(async () => {
  await app?.stop();
});

const room = 'onebot:10000:group:20001';
async function setup(
  noChat = false,
  decide: ConstructorParameters<typeof StepModel>[0] = () => ({ content: '回答' }),
  settings: Record<string, unknown> = {},
) {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const model = new StepModel(decide, 4096);
  const host = app.bind({ agent, events, contributions, memory, hooks, provide, services });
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
