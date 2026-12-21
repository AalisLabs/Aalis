import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ChatModelRequest, type ChatResponse, estimateMsgTokens } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { type OutgoingMessage, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin, type MockLLMOptions } from '../fixtures/mock-llm.js';
import { callTool } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// token:usage 在每次模型调用之后发一次（首次调用、工具循环里的每次、格式重试），调用抛错的那次不发。
// used 与 usageRatio 取接口返回的输入 token，没有返回（或为 0）时取按发出的消息与工具定义的估算；
// trimmed 标出本回合到这次调用为止经过了硬裁剪，untrimmedHistory 是按没经过硬裁剪的列表估算的历史与工具结果。
// token:request 的快照不带 turnId，照样带 trimmed、untrimmedHistory 与会话历史的条数。
// 回复上记的模型信息（外发与落库同一份）：输入 token 与缓存命中取这一轮最后一次调用报的。服务端回退（用量列出各次尝试）时，
// 模型记交回回复的那一次实际跑的，输出算上各次尝试。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_usage_probe';
const usage = (promptTokens: number) => ({ promptTokens, completionTokens: 1, totalTokens: promptTokens + 1 });
const callProbe = (promptTokens?: number): ChatResponse => ({
  ...callTool(PROBE, {}, 'call-1'),
  ...(promptTokens ? { usage: usage(promptTokens) } : {}),
});

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(llm: MockLLMOptions = {}) {
  const logs: string[] = [];
  const logHub = new LogHub();
  logHub.onEntry(entry => void logs.push(entry.message));
  const app = new App({ logger: new DefaultLogger('app', 'info', logHub) });
  apps.push(app);
  await registerHubs(app);
  const recorder: ChatModelRequest[] = [];
  await app.plugins.register(createMockLLMPlugin({ ...llm, recorder }));
  await registerAgentStack(app);
  const host = app.bind({ agent: agentService, tools, events, hooks, memory, sessions: sessionManager });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => 'ok',
  });
  /** 每条用量，与它发出时模型已被调用的次数 */
  const usages: Array<{ event: TokenUsageEvent; calls: number }> = [];
  host.events.use.on('token:usage', event => void usages.push({ event, calls: recorder.length }));
  const ask = (sessionId: string) =>
    host.agent.use.handleMessage({
      content: '帮我查一下',
      sessionId,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
  return { host, usages, ask, logs };
}

/** 估算的输入：各桶之和（为回复预留的不算） */
const estimated = ({ breakdown }: TokenUsageEvent) =>
  breakdown.system + breakdown.history + breakdown.toolResults + breakdown.toolDefs;
/** 发出的列表里历史与工具结果的估算 */
const sentHistory = ({ breakdown }: TokenUsageEvent) => breakdown.history + breakdown.toolResults;

describe('token:usage 在每次模型调用之后发', () => {
  it('工具循环 3 轮共调用 4 次、发 4 次，used 与 usageRatio 取接口返回的输入 token', async () => {
    const { usages, ask } = await boot({
      responses: [callProbe(1000), callProbe(2000), callProbe(3000), { content: '查好了', usage: usage(4000) }],
    });
    await ask('zz-ctx-loop');

    expect(usages.map(u => u.calls)).toEqual([1, 2, 3, 4]);
    expect(usages.map(u => u.event.used)).toEqual([1000, 2000, 3000, 4000]);
    for (const { event } of usages) {
      expect(event.usageRatio).toBe(event.used / event.contextWindow);
      expect(event.turnId).toEqual(expect.any(String));
    }
  });

  it('接口没返回输入 token 时 used 为估算', async () => {
    const { usages, ask } = await boot({ responses: [callProbe(), { content: '查好了' }] });
    await ask('zz-ctx-estimate');

    expect(usages).toHaveLength(2);
    for (const { event } of usages) {
      expect(event.used).toBeGreaterThan(0);
      expect(event.used).toBe(estimated(event));
    }
    expect(usages[1].event.breakdown.toolResults, '第二次调用带着工具结果').toBeGreaterThan(0);
  });

  it('接口没报输入 token 或报的是 0 时 used 为估算', async () => {
    const { usages, ask } = await boot({
      responses: [{ ...callProbe(), usage: usage(0) }, { content: '查好了' }],
    });
    await ask('zz-ctx-bad-count');

    expect(usages).toHaveLength(2);
    for (const { event } of usages) {
      expect(event.used).toBeGreaterThan(0);
      expect(event.used).toBe(estimated(event));
      expect(event.usageRatio).toBe(event.used / event.contextWindow);
    }
  });

  it('停下标记是会话历史：之后一轮的用量把它记在历史里，不记在人设里', async () => {
    const sessionId = 'zz-ctx-stopped';
    const recorder: ChatModelRequest[] = [];
    const { host, usages, ask } = await boot({
      responses: request => {
        recorder.push(request);
        if (recorder.length === 1) host.agent.use.abort(sessionId);
        return { content: '收到' };
      },
    });
    await ask(sessionId);
    await ask(sessionId);
    const { messages } = recorder[1];
    expect(messages.map(m => m.kind)).toContain('turn-stopped');
    const { breakdown, untrimmedHistory } = usages.at(-1)!.event;
    const history = messages.slice(1).reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    expect({ persona: breakdown.persona, history: breakdown.history, untrimmedHistory }).toEqual({
      persona: estimateMsgTokens(messages[0]),
      history,
      untrimmedHistory: history,
    });
  });

  it('调用抛错的那次不发：首次调用抛错一条不发，工具循环里抛错只有之前那次的', async () => {
    const first = await boot({ throwOnce: new Error('模型挂了') });
    await first.ask('zz-ctx-throw-first');
    expect(first.usages).toEqual([]);

    let calls = 0;
    const later = await boot({
      responses: () => {
        if (++calls === 2) throw new Error('模型挂了');
        return callProbe(1000);
      },
    });
    await later.ask('zz-ctx-throw-later');
    expect(later.usages.map(u => [u.calls, u.event.used])).toEqual([[1, 1000]]);
  });

  it('格式重试的那次调用同样在调用之后发', async () => {
    const { host, usages, ask } = await boot({
      responses: [
        { content: '第一版', usage: usage(1000) },
        { content: '第二版', usage: usage(1500) },
      ],
    });
    host.hooks.use.middleware('agent:reply:before', async (data, next) => {
      if (data.attempt === 0) {
        data.rejection = '测试判不合格';
        data.maxRetries = 1;
      }
      await next();
    });
    await ask('zz-ctx-retry');

    expect(usages.map(u => [u.calls, u.event.used])).toEqual([
      [1, 1000],
      [2, 1500],
    ]);
    const [{ event: first }, { event: retry }] = usages;
    expect(first.breakdown.toolDefs).toBeGreaterThan(0);
    // 格式重试带着上一次发出的同一份工具定义（这一次不许调用），工具定义的占用与上一次相同
    expect(retry.breakdown.toolDefs).toBe(first.breakdown.toolDefs);
    expect(retry.tokenBudget).toBe(first.tokenBudget);
  });

  it('回合结束之前，这一轮每条用量的监听者都已处理完', async () => {
    const { host, ask } = await boot({ responses: [callProbe(1000), { content: '查好了', usage: usage(2000) }] });
    // 前一个监听者要等一拍：发射方不等监听者处理完时，后一个监听者要到回合结束之后才收到最后一条
    host.events.use.on('token:usage', () => new Promise<void>(r => setTimeout(r, 0)));
    const seen: number[] = [];
    host.events.use.on('token:usage', event => void seen.push(event.used));
    let atTurnEnd: number[] = [];
    host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      atTurnEnd = [...seen];
      await next();
    });
    await ask('zz-ctx-order');

    expect(atTurnEnd).toEqual([1000, 2000]);
  });
});

describe('trimmed 与 untrimmedHistory：硬裁剪', () => {
  // 窗口 4096、最大输出 1024，消息和工具共用 2560。十条两千字的历史估算约 5800。
  const LONG = 'a'.repeat(2000);
  async function seedLong(host: Awaited<ReturnType<typeof boot>>['host'], sessionId: string) {
    const store = host.memory.use;
    for (let i = 0; i < 10; i++) {
      await store.saveMessage(sessionId, { role: i % 2 ? 'assistant' : 'user', content: LONG, timestamp: 1000 + i });
    }
  }

  it('入口估算超过裁剪预算时为 true，没超过时为 false', async () => {
    const { host, usages, ask } = await boot({ contextLength: 4096 });
    await seedLong(host, 'zz-ctx-long');
    await ask('zz-ctx-long');
    await ask('zz-ctx-short');

    expect(usages.map(u => [u.event.sessionId, u.event.trimmed])).toEqual([
      ['zz-ctx-long', true],
      ['zz-ctx-short', false],
    ]);
  });

  it('首次调用被硬裁剪：之后的调用在裁过的底稿上追加，照样带 trimmed，untrimmedHistory 补回首次裁掉的部分', async () => {
    const { host, usages, ask } = await boot({ contextLength: 4096, responses: [callProbe(), { content: '查好了' }] });
    await seedLong(host, 'zz-ctx-loop-long');
    await ask('zz-ctx-loop-long');

    expect(usages).toHaveLength(2);
    const [first, second] = usages.map(u => u.event);
    expect([first.trimmed, second.trimmed]).toEqual([true, true]);
    expect(first.untrimmedHistory, '首次调用裁掉了历史').toBeGreaterThan(sentHistory(first));
    // 第二次调用自己没超预算：发出的就是底稿，比首次多出的只有追加的工具调用与结果
    expect(second.used).toBeLessThan(second.tokenBudget);
    expect(second.untrimmedHistory - first.untrimmedHistory).toBe(sentHistory(second) - sentHistory(first));
  });

  it('快照跳过空会话标识，不带 turnId，照样带 trimmed、untrimmedHistory 与会话历史的条数', async () => {
    const { host, usages } = await boot({ contextLength: 4096 });
    await seedLong(host, 'zz-ctx-long');
    await host.memory.use.saveMessage('zz-ctx-short', { role: 'user', content: '在吗' });
    for (const sessionId of ['zz-ctx-long', '', 'zz-ctx-short'])
      await host.events.use.emit('token:request', { sessionId });

    expect(usages.map(({ event }) => [event.turnId, event.trimmed, event.historyMessages])).toEqual([
      [undefined, true, 10],
      [undefined, false, 1],
    ]);
    const [long, short] = usages.map(u => u.event);
    expect(long.untrimmedHistory).toBeGreaterThan(sentHistory(long));
    expect(short.untrimmedHistory).toBe(sentHistory(short));
  });

  it.each([
    ['清理一开始', true],
    ['一家清完、别家还没清完时', false],
  ])('%s要的快照：等整次清理放开再组，报的是清完之后的', async (_label, first) => {
    const { host, usages } = await boot();
    const id = (await host.sessions.use.createSession()).id;
    await host.memory.use.saveMessage(id, { role: 'user', content: '大'.repeat(2000), timestamp: 1 });
    const request = () => host.events.use.emit('token:request', { sessionId: id, platform: 'webui' });
    await request();
    const before = usages[0].event.used;
    let asked: Promise<unknown> | undefined;
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (first) asked = request();
      await next();
      if (!first) asked = request();
      await new Promise(resolve => setTimeout(resolve, 20));
      await host.memory.use.clearSession(id);
      data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
    await host.agent.use.clearing([id], () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: id, results: [] }),
    );
    await asked;

    await request();
    const [, during, after] = usages.map(u => u.event.used);
    expect(usages).toHaveLength(3);
    expect(during).toBe(after);
    expect(during).toBeLessThan(before - 1000);
  });

  it('组快照期间会话被删：不报', async () => {
    const { host, usages } = await boot();
    const id = (await host.sessions.use.createSession()).id;
    const asked = host.events.use.emit('token:request', { sessionId: id, platform: 'webui' });
    await host.sessions.use.deleteSession(id);
    await asked;
    expect(usages).toEqual([]);
  });

  it('删了消息的硬裁剪一轮记一行日志，带会话 id，只在真实回合的调用；快照同样裁剪，不记', async () => {
    const { host, usages, ask, logs } = await boot({
      contextLength: 4096,
      responses: [{ content: '在' }, callProbe(), { content: '查好了' }],
    });
    await seedLong(host, 'zz-ctx-long');
    const trimLogs = () => logs.filter(message => message.includes('条消息'));

    await host.events.use.emit('token:request', { sessionId: 'zz-ctx-long' });
    expect(usages.at(-1)?.event.trimmed).toBe(true);
    await ask('zz-ctx-short');
    expect(trimLogs()).toEqual([]);

    await ask('zz-ctx-long');
    expect(trimLogs()).toHaveLength(1);
    expect(trimLogs()[0]).toContain('zz-ctx-long');
  });
});

describe('回复的模型信息：缓存命中与输入 token 取同一次调用', () => {
  /** 外发的与落库的这一轮回复上记的模型信息 */
  async function replied(responses: ChatResponse[], sessionId: string) {
    const { host, ask } = await boot({ responses });
    const sent: OutgoingMessage[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message));
    await ask(sessionId);
    const stored = (await host.memory.use.getHistory(sessionId)).findLast(m => m.role === 'assistant');
    return { sent: sent.map(m => m.modelInfo), stored: stored?.metadata?.[WellKnownMetadataKeys.ModelInfo] };
  }
  const cached = (promptTokens: number, cachedPromptTokens: number) => ({ ...usage(promptTokens), cachedPromptTokens });
  const MODEL = { provider: '@aalis/test-fixture-mock-llm', model: 'mock-model' };

  it('取这一轮最后一次调用报的缓存命中，外发与落库同一份；报 0 的照记', async () => {
    const info = { ...MODEL, promptTokens: 2000, completionTokens: 2, cachedPromptTokens: 1500 };
    expect(
      await replied(
        [
          { ...callProbe(), usage: cached(1000, 900) },
          { content: '查好了', usage: cached(2000, 1500) },
        ],
        'zz-cache-last',
      ),
    ).toStrictEqual({ sent: [info], stored: info });
    const zero = await replied([{ content: '好', usage: cached(300, 0) }], 'zz-cache-zero');
    expect(zero.sent).toStrictEqual([{ ...MODEL, promptTokens: 300, completionTokens: 1, cachedPromptTokens: 0 }]);
  });

  /** 服务端回退的一次调用的用量：被拒的那次在请求的模型上，接着答的在备用模型上；顶层各数是交回回复的那一次 */
  const fellBack = (promptTokens: number, refused: number, answered: number): ChatResponse['usage'] => ({
    promptTokens,
    completionTokens: answered,
    totalTokens: promptTokens + answered,
    attempts: [
      { model: MODEL.model, promptTokens, completionTokens: refused, totalTokens: promptTokens + refused },
      { model: 'zz-fallback', promptTokens, completionTokens: answered, totalTokens: promptTokens + answered },
    ],
  });

  it('定稿那次调用服务端回退：模型记备用模型，输出算上被拒的那次，输入取交回回复的那一次', async () => {
    const info = { ...MODEL, model: 'zz-fallback', promptTokens: 2000, completionTokens: 1 + 3 + 5 };
    expect(
      await replied(
        [
          { ...callProbe(), usage: usage(1000) },
          { content: '查好了', usage: fellBack(2000, 3, 5) },
        ],
        'zz-fallback-last',
      ),
    ).toStrictEqual({ sent: [info], stored: info });
  });

  it('之前的调用回退过、定稿那次没回退：模型记请求的模型，输出照样算上各次尝试', async () => {
    const info = { ...MODEL, promptTokens: 2000, completionTokens: 2 + 4 + 1 };
    expect(
      await replied(
        [
          { ...callProbe(), usage: fellBack(1000, 2, 4) },
          { content: '查好了', usage: usage(2000) },
        ],
        'zz-fallback-earlier',
      ),
    ).toStrictEqual({ sent: [info], stored: info });
  });

  it('报 0 的输入与输出照记 0，外发与落库同一份', async () => {
    const info = { ...MODEL, promptTokens: 0, completionTokens: 0 };
    expect(
      await replied([{ content: '好', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }], 'zz-zero'),
    ).toStrictEqual({ sent: [info], stored: info });
  });

  it('这一轮的调用都没报用量：没有输入与输出这两项', async () => {
    expect(await replied([{ ...callProbe() }, { content: '查好了' }], 'zz-unreported')).toStrictEqual({
      sent: [MODEL],
      stored: MODEL,
    });
  });

  it('最后一次调用没报缓存命中时没有这一项，不沿用前面几次报的', async () => {
    const info = { ...MODEL, promptTokens: 2000, completionTokens: 2 };
    expect(
      await replied(
        [
          { ...callProbe(), usage: cached(1000, 900) },
          { content: '查好了', usage: usage(2000) },
        ],
        'zz-cache-unreported',
      ),
    ).toStrictEqual({ sent: [info], stored: info });
  });
});
