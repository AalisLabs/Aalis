import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, type PluginDefinition } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message, OutgoingMessage, StreamChunkMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs, use } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { registerNetwork } from '../fixtures/network.js';
import { callTool } from '../fixtures/step-llm.js';
import { recordingLogger, silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 错误路径与工具进度：
//   1. 普通异常（非 AbortError）同样要发 outbound:stream done——否则会话里流式输出的条目不结束、
//      WebUI 的工具进度不复位；且 done 必须排在 [错误] 消息之前，与正常收尾同序；
//   2. 工具参数不是合法 JSON 时跳过执行，把错误当 tool 结果回给模型，
//      并带对 tool_call_id（否则下一轮 tool_calls 与 tool 消息不配对，provider 直接 400）；
//   3. 并行工具批次里单个工具的链路异常（钩子 / 守卫抛错）只算该工具失败，不连坐整组：
//      兄弟工具已发生的副作用照常落库，回合继续；
//   4. 每次调用都有一对 tool:execute：没执行就失败的（参数不合法、执行前的钩子出错）同样发，结束带错误结果，
//      否则会话里这张工具卡一直停在生成中或执行中；生成参数时的进度带上执行时用的同一个 callId；
//   5. 结局为 error 的一轮，agent:turn:after 带一句原因（会话记下它，列表上出错的会话据此写原因）；
//   6. 结局在发 agent:turn:after 之前已定：它的中间件出错只记日志，不改结局、不往会话补「[错误]」、不再发一次。
// ════════════════════════════════════════════════════════════

const AGENT_CONFIG = {
  systemPrompt: 'test',
  toolResultMaxRatio: 0.15,
  trimThresholdRatio: 1.0,
};

/** 测试工具的权限声明：人人可调、不要确认 */
const OPEN = { level: 0, confirm: false } as const;

function observeCalls(app: App) {
  const host = app.bind({ tools });
  const ctxIds: string[] = [];
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async (args, ctx) => {
      ctxIds[args.n === undefined ? ctxIds.length : Number(args.n) - 1] = ctx.callId as string;
      return { content: '{"ok":true}' };
    },
    policy: OPEN,
  });
  return ctxIds;
}

/**
 * 本组用例共用的一栈：钩子与贡献点提供者 + mock LLM + 记忆 + 会话管理 + 归档 + agent；withTools 为真时另装工具注册表与它
 * 必需的会话设置
 */
async function bootAgentStack(app: App, llmPlugin: PluginDefinition, withTools: boolean): Promise<void> {
  await registerHubs(app);
  await use(app, llmPlugin);
  await use(app, memoryInMemoryPlugin);
  await use(app, sessionManagerPlugin);
  if (withTools) {
    await use(app, sessionSettingsPlugin);
    await use(app, toolsPlugin, {});
  }
  await use(app, messageArchivePlugin, { debugLogs: false });
  await use(app, agentPlugin, AGENT_CONFIG);
}

describe('模型写到输出上限、没有正文时的提示照着做有用', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it.each([
    ['DeepSeek', deepseek],
    ['Ollama', ollama],
  ] as const)('%s 用缺省配置：提示写明「最大 Token」至多用到「上下文长度」的四分之一；两项一起翻倍，这次请求的上限也翻倍', async (name, plugin) => {
    const { maxTokens, contextLength } = plugin.configSchema as unknown as Record<string, { default: number }>;
    const asked: number[] = [];
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
        const body = JSON.parse(String(init?.body));
        asked.push(body.max_tokens ?? body.options.num_predict);
        return new Response(
          name === 'Ollama'
            ? `${JSON.stringify({ message: { content: '' }, done: true, done_reason: 'length' })}\n`
            : `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
        );
      }),
    );
    for (const times of [1, 2]) {
      const app = new App({ logger: silentLogger() });
      await registerHubs(app);
      await registerNetwork(app);
      await use(app, plugin, {
        apiKey: 'k',
        baseUrl: 'https://gw.invalid',
        discoverModels: false,
        customModels: 'm',
        maxTokens: maxTokens.default * times,
        contextLength: contextLength.default * times,
      });
      await use(app, memoryInMemoryPlugin);
      await use(app, sessionManagerPlugin);
      await use(app, messageArchivePlugin, { debugLogs: false });
      await use(app, agentPlugin, AGENT_CONFIG);
      const host = app.bind({ agent, events });
      host.events.use.on('outbound:message', (msg: OutgoingMessage) => void sent.push(msg.content));
      await host.agent.use.handleMessage({
        content: '你好',
        sessionId: 'test:used-up',
        platform: 'test',
        userId: 'u1',
        sessionType: 'private',
      });
      await app.stop();
    }

    expect(asked).toEqual([maxTokens.default, maxTokens.default * 2]);
    expect(sent[0]).toMatch(/「最大 Token」（至多用到「上下文长度」的四分之一，不够时连它一起调大/);
  });
});

describe('agent 错误路径：流结束标记与坏工具参数', () => {
  it('普通异常分支先发 outbound:stream done 再发 [错误] 消息', async () => {
    const app = new App({ logger: silentLogger() });
    await bootAgentStack(
      app,
      createMockLLMPlugin({
        responses: () => {
          throw new Error('模型炸了');
        },
      }),
      false,
    );
    const host = app.bind({ events, agent });

    const timeline: string[] = [];
    host.events.use.on('outbound:stream', (chunk: StreamChunkMessage) => {
      if (chunk.done) timeline.push('done');
    });
    host.events.use.on('outbound:message', (msg: OutgoingMessage) => {
      timeline.push(`message:${msg.content}`);
    });

    await host.agent.use.handleMessage({
      content: '你好',
      sessionId: 'test:error-done',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(timeline).toEqual(['done', 'message:[错误] 模型炸了']);
  });

  it('坏 JSON 参数：跳过执行，tool 结果带原 tool_call_id 并把错误交给模型下一轮', async () => {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    const badCall: ChatResponse = {
      content: null,
      toolCalls: [{ id: 'call-bad', type: 'function', function: { name: 'probe', arguments: '{"a": ' } }],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [badCall, { content: '已收到' }], recorder }), true);
    const host = app.bind({ agent, memory });

    const calls = observeCalls(app);

    const sessionId = 'test:bad-tool-args';
    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    const history = await host.memory.use.getHistory(sessionId, 50);
    await app.stop();

    expect(calls.length, '参数不合法时工具不应真的执行').toBe(0);

    // 模型下一轮请求里：assistant 的 tool_calls 与 tool 结果必须配对，且结果讲清错在哪
    expect(recorder.length).toBeGreaterThanOrEqual(2);
    const nextRequest = recorder[1];
    const assistant = nextRequest.messages.find(m => m.role === 'assistant' && m.toolCalls);
    expect(assistant?.toolCalls?.[0].id).toBe('call-bad');
    const toolMsg = nextRequest.messages.find(m => m.role === 'tool');
    expect(toolMsg?.toolCallId).toBe('call-bad');
    expect(toolMsg?.content).toContain('工具参数不是合法 JSON');
    expect(toolMsg?.content).toContain('请重新生成 arguments');

    // 与「工具执行失败」走同一条落库路径
    const savedTool = history.find(m => m.role === 'tool');
    expect(savedTool?.toolCallId).toBe('call-bad');
    expect(savedTool?.content).toContain('工具参数不是合法 JSON');
  });

  it('坏参数不原样重放：存档与下一次请求里那次调用的 arguments 换成 {}，原文截断到 200 字放进回给模型的错误；同批好的调用不动', async () => {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    const raw = `{"a": "${'x'.repeat(300)}", "b": TailMarker}`;
    const calls: ChatResponse = {
      content: null,
      toolCalls: [
        { id: 'call-bad', type: 'function', function: { name: 'probe', arguments: raw } },
        { id: 'call-good', type: 'function', function: { name: 'probe', arguments: '{"n":1}' } },
      ],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [calls, { content: '已收到' }], recorder }), true);
    const host = app.bind({ agent, memory, tools });
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => ({ content: '{"ok":true}' }),
      policy: OPEN,
    });

    const sessionId = 'test:bad-tool-args-replay';
    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    const history = await host.memory.use.getHistory(sessionId, 50);
    await app.stop();

    const argumentsOf = (messages: Message[]) =>
      messages.flatMap(m => m.toolCalls?.map(tc => [tc.id, tc.function.arguments]) ?? []);
    const expected = [
      ['call-bad', '{}'],
      ['call-good', '{"n":1}'],
    ];
    expect(argumentsOf(recorder[1].messages), '下一次请求').toEqual(expected);
    expect(argumentsOf(history), '存档').toEqual(expected);
    const toolMsg = recorder[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'call-bad');
    const error = String(JSON.parse(String(toolMsg?.content)).error);
    expect(error).toContain(raw.slice(0, 200));
    expect(error).not.toContain(raw.slice(0, 201));
    expect(error).not.toContain('TailMarker');
  });

  it.each([
    ['写到一半停在输出上限', '{"content":"很长', 'length', '停在了输出上限', '分几次写'],
    ['一个字没写就停在输出上限', '', 'length', '停在了输出上限', '分几次写'],
    ['写到一半被内容审查截断', '{"content":"很长', 'content_filter', '被服务商的内容审查截断', '换个写法'],
    ['一个字没写就被内容审查截断', '', 'content_filter', '被服务商的内容审查截断', '换个写法'],
  ] as const)('参数%s：不执行，告诉模型是怎么断的、接着怎么办；调用前的那句话是完整的，不标', async (_, raw, finishReason, why, next) => {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    const cut: ChatResponse = {
      content: '我来写文件。',
      toolCalls: [{ id: 'call-cut', type: 'function', function: { name: 'probe', arguments: raw } }],
      finishReason,
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [cut, { content: '好了' }], recorder }), true);
    const calls = observeCalls(app);

    await app.bind({ agent }).agent.use.handleMessage({
      content: '写文件',
      sessionId: 'test:cut-args',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(calls.length).toBe(0);
    const { messages } = recorder[1];
    expect(messages.find(m => m.toolCalls)?.content).toBe('我来写文件。');
    const error = messages.find(m => m.role === 'tool')?.content;
    expect(error).toContain(`工具参数写到一半就${why}`);
    expect(error).toContain(next);
  });

  it.each([
    'length',
    'content_filter',
  ] as const)('一次回复里几次调用、停在 %s：只有最后一次可能断在半路，前面没写参数的本来就不要参数，照常执行', async finishReason => {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    const call = (id: string, args: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'probe', arguments: args },
    });
    const cut: ChatResponse = {
      content: '',
      toolCalls: [call('call-bare', ''), call('call-bad', '{"a": '), call('call-cut', '')],
      finishReason,
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [cut, { content: '好了' }], recorder }), true);
    const calls = observeCalls(app);

    await app.bind({ agent }).agent.use.handleMessage({
      content: '查一下再写文件',
      sessionId: 'test:cut-last',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(calls.length).toBe(1);
    const results = recorder[1].messages.filter(m => m.role === 'tool').map(m => String(m.content));
    expect(results).toEqual([
      '{"ok":true}',
      expect.stringContaining('不是合法 JSON 对象'),
      expect.stringContaining('工具参数写到一半就'),
    ]);
  });

  it.each([
    ['null', 'null'],
    ['[1,2]', '数组'],
    ['42', 'number'],
  ])('arguments 是合法 JSON 但不是对象（%s）：同坏 JSON 一样不执行，回给模型重新生成', async (raw, kind) => {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    const call: ChatResponse = {
      content: null,
      toolCalls: [{ id: 'call-shape', type: 'function', function: { name: 'probe', arguments: raw } }],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [call, { content: '已收到' }], recorder }), true);
    const host = app.bind({ agent, events });
    const calls = observeCalls(app);
    const announced: Array<[string, string | undefined]> = [];
    host.events.use.on('tool:execute', info => void announced.push([info.phase, info.result]));

    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId: 'test:non-object-args',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(calls.length).toBe(0);
    const toolMsg = recorder[1]?.messages.find(m => m.role === 'tool');
    expect(toolMsg?.toolCallId).toBe('call-shape');
    expect(toolMsg?.content).toContain('不是合法 JSON 对象');
    expect(toolMsg?.content).toContain(kind);
    // 生成它时会话里已有它的工具卡：没执行的调用同样发一对 tool:execute，结束带回给模型的错误
    expect(announced, '一对开始与结束，结束是错误结果').toEqual([
      ['start', undefined],
      ['end', toolMsg?.content],
    ]);
  });

  it('流式生成工具调用：进度带上这次调用的 callId，执行时用同一个；同一调用的几次进度 callId 不变', async () => {
    const app = new App({ logger: silentLogger() });
    const calls: ChatResponse = {
      content: null,
      toolCalls: [
        { id: 'm-1', type: 'function', function: { name: 'probe', arguments: '{"n":1}' } },
        { id: 'm-2', type: 'function', function: { name: 'probe', arguments: '{"n":2}' } },
      ],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [calls, { content: '好' }] }), true);
    const host = app.bind({ agent, events });
    const ctxIds = observeCalls(app);
    const progress: Array<[number, string, string]> = [];
    host.events.use.on('outbound:stream', (chunk: StreamChunkMessage) => {
      const p = chunk.toolCallProgress;
      if (p) progress.push([p.index, p.name, p.callId]);
    });

    await host.agent.use.handleMessage({
      content: '调两次',
      sessionId: 'test:tool-progress',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    const [first, second] = ctxIds;
    expect(first).not.toBe(second);
    expect(progress).toEqual([
      [0, 'probe', first],
      [0, 'probe', first],
      [1, 'probe', second],
      [1, 'probe', second],
    ]);
  });

  it('有调用没报过生成进度：报过的用那时的 callId，没报过的另行生成，不按位置串到别的调用上', async () => {
    const app = new App({ logger: silentLogger() });
    const calls: ChatResponse = {
      content: null,
      toolCalls: [
        { id: 'm-1', type: 'function', function: { name: 'probe', arguments: '{"n":1}' } },
        { id: 'm-2', type: 'function', function: { name: 'probe', arguments: '{"n":2}' } },
      ],
    };
    // 两个调用并在一帧里时只报了后一个的进度
    const llmPlugin = createMockLLMPlugin({ responses: [calls, { content: '好' }], progress: index => index === 1 });
    await bootAgentStack(app, llmPlugin, true);
    const host = app.bind({ agent, events });
    const ctxIds = observeCalls(app);
    const progressIds: string[] = [];
    host.events.use.on('outbound:stream', (chunk: StreamChunkMessage) => {
      if (chunk.toolCallProgress) progressIds.push(chunk.toolCallProgress.callId);
    });

    await host.agent.use.handleMessage({
      content: '调两次',
      sessionId: 'test:tool-progress-partial',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    const generated = progressIds[0];
    expect(ctxIds[1]).toBe(generated);
    expect(ctxIds[0]).toEqual(expect.any(String));
    expect(ctxIds[0]).not.toBe(generated);
  });

  it('首次请求和工具返回后，agent:llm:after 都能删掉调用，生成卡不借给别的工具', async () => {
    const app = new App({ logger: silentLogger() });
    const calls: ChatResponse = {
      content: null,
      toolCalls: [
        { id: 'm-1', type: 'function', function: { name: 'probe_a', arguments: '{}' } },
        { id: 'm-2', type: 'function', function: { name: 'probe_b', arguments: '{}' } },
      ],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [calls, calls, { content: '好' }] }), true);
    const host = app.bind({ agent, tools, events, hooks });
    host.hooks.use.middleware('agent:llm:after', async (data, next) => {
      data.response = {
        ...data.response,
        toolCalls: data.response.toolCalls?.filter(c => c.function.name !== 'probe_a'),
      };
      await next();
    });
    const executed: Array<[string, string]> = [];
    for (const name of ['probe_a', 'probe_b']) {
      host.tools.use.register({
        definition: {
          type: 'function',
          function: { name, description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler: async (_args, ctx) => {
          executed.push([name, ctx.callId as string]);
          return { content: '{"ok":true}' };
        },
        policy: OPEN,
      });
    }
    const cards = new Map<string, string>();
    host.events.use.on('outbound:stream', (chunk: StreamChunkMessage) => {
      const p = chunk.toolCallProgress;
      if (p) cards.set(p.callId, p.name);
    });

    await host.agent.use.handleMessage({
      content: '调两个',
      sessionId: 'test:tool-progress-hook',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(executed.map(([name]) => name)).toEqual(['probe_b', 'probe_b']);
    for (const [, callId] of executed) expect(cards.get(callId)).toBe('probe_b');
  });

  it('arguments 为空串的无参工具照常执行（空串不是坏 JSON）', async () => {
    const app = new App({ logger: silentLogger() });
    const emptyCall: ChatResponse = {
      content: null,
      toolCalls: [{ id: 'call-empty', type: 'function', function: { name: 'probe', arguments: '' } }],
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses: [emptyCall, { content: '已收到' }] }), true);
    const host = app.bind({ agent });

    const calls = observeCalls(app);

    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId: 'test:empty-tool-args',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(calls.length, '空串 arguments 是无参工具的合法产物，必须执行').toBe(1);
  });

  it('工具调用上下文带回合中止信号：agent.abort 后工具看到 signal.aborted', async () => {
    const app = new App({ logger: silentLogger() });
    const call = callTool('probe', {}, 'call-sig');
    await bootAgentStack(app, createMockLLMPlugin({ responses: [call, { content: '已收到' }] }), true);
    const host = app.bind({ agent, tools });

    let seen: AbortSignal | undefined;
    let abortedInsideTool = false;
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async (_args, callCtx) => {
        seen = callCtx.signal;
        await new Promise(r => setTimeout(r, 60));
        abortedInsideTool = callCtx.signal?.aborted === true;
        return { content: '{"ok":true}' };
      },
      policy: OPEN,
    });

    const sessionId = 'test:tool-signal';
    const agentService = host.agent.use;
    const turn = agentService.handleMessage({
      content: '调工具',
      sessionId,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await new Promise(r => setTimeout(r, 20));
    agentService.abort(sessionId);
    await turn;
    await app.stop();

    expect(seen).toBeInstanceOf(AbortSignal);
    expect(abortedInsideTool, '回合中止后工具持有的信号应已中止').toBe(true);
  });
});

describe('agent 错误路径：回合结束带出错原因', () => {
  type TurnEnd = Pick<HookContextMap['agent:turn:after'], 'outcome' | 'error'>;

  /** 记下每一轮的结局与原因，以及发到会话里的消息；另记各轮与各条消息的 turnId */
  function observe(app: App) {
    const host = app.bind({ agent, events, hooks });
    const ends: TurnEnd[] = [];
    const sent: string[] = [];
    const turns = { ended: [] as string[], sent: [] as (string | undefined)[] };
    host.hooks.use.middleware('agent:turn:after', async (data, next) => {
      ends.push(data.error === undefined ? { outcome: data.outcome } : { outcome: data.outcome, error: data.error });
      turns.ended.push(data.turnId);
      await next();
    });
    host.events.use.on('outbound:message', (msg: OutgoingMessage) => {
      sent.push(msg.content);
      turns.sent.push(msg.turnId);
    });
    const send = (sessionId: string) =>
      host.agent.use.handleMessage({ content: '你好', sessionId, platform: 'test', userId: 'u1' });
    return { ends, sent, turns, send };
  }

  it('合法的深层 JSON 超过日志美化的栈深时，回合照常回复并原样归档', async () => {
    const app = new App({ logger: silentLogger() });
    const content = `{"x":${'['.repeat(10000)}0${']'.repeat(10000)}}`;
    await bootAgentStack(app, createMockLLMPlugin({ responses: [{ content }], contextLength: 65536 }), false);
    const { ends, send, sent } = observe(app);
    await send('test:deep-json');
    const history = await app.bind({ memory }).memory.use.getHistory('test:deep-json');
    await app.stop();
    expect(ends).toEqual([{ outcome: 'replied' }]);
    expect(sent).toEqual([content]);
    expect(history.at(-1)?.content).toBe(content);
  });

  it('模型自己以 AbortError 中止时按停止结算，不外发错误', async () => {
    const app = new App({ logger: silentLogger() });
    await bootAgentStack(
      app,
      createMockLLMPlugin({
        responses: () => {
          throw new DOMException('请求已取消', 'AbortError');
        },
      }),
      false,
    );
    const { ends, sent, send } = observe(app);
    await send('test:aborted');
    await app.stop();
    expect(ends).toEqual([{ outcome: 'aborted' }]);
    expect(sent).toEqual([]);
  });

  it('模型调用抛错：结局 error，外发时给原因加 [错误] 前缀并带这一轮的 turnId；正常回复的一轮不带原因', async () => {
    const app = new App({ logger: silentLogger() });
    // 说不清原因的至多发四次
    let left = 4;
    const responses = () => {
      if (left-- > 0) throw new Error('<模型炸了>');
      return { content: '好了' };
    };
    await bootAgentStack(app, createMockLLMPlugin({ responses }), false);
    const { ends, sent, turns, send } = observe(app);

    await send('test:turn-error');
    await send('test:turn-error');
    await app.stop();

    expect(sent[0]).toBe('[错误] <模型炸了>');
    expect(turns.sent[0]).toBe(turns.ended[0]);
    expect(ends).toEqual([{ outcome: 'error', error: '<模型炸了>' }, { outcome: 'replied' }]);
  });

  it('回复发出之后 agent:turn:after 的中间件抛错：只记日志，这一轮照旧以回复了结束，通知只发一次，不补「[错误]」', async () => {
    const logger = recordingLogger();
    const app = new App({ logger });
    await bootAgentStack(app, createMockLLMPlugin({ responses: [{ content: '你好呀' }] }), false);
    const { ends, sent, send } = observe(app);
    const failure = new Error('<收尾出错>');
    app.bind({ hooks }).hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await next();
      throw failure;
    });
    const sm = app.bind({ sessionManager }).sessionManager.use;
    await sm.ensureSession('test:after-fails');
    await send('test:after-fails');
    const session = sm.getSession('test:after-fails');
    await app.stop();

    expect(ends).toEqual([{ outcome: 'replied' }]);
    expect(sent).toEqual(['你好呀']);
    expect(session?.lastTurn?.outcome).toBe('replied');
    expect(session?.status).toBe('completed');
    expect(logger.errors.filter(args => args.includes(failure))).toHaveLength(1);
  });

  it('解析不出模型：结局 error，原因是文字对象，外发时加 [系统] 前缀并带这一轮的 turnId', async () => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    // 模型服务在，模型却不带对话能力
    await use(app, createMockLLMPlugin({ chat: false }));
    await use(app, memoryInMemoryPlugin);
    await use(app, sessionManagerPlugin);
    await use(app, messageArchivePlugin, { debugLogs: false });
    await use(app, agentPlugin, AGENT_CONFIG);
    const { ends, sent, turns, send } = observe(app);

    await send('test:no-model');
    await app.stop();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^\[系统\] ./);
    expect(turns.sent).toEqual(turns.ended);
    expect(ends).toEqual([{ outcome: 'error', error: expect.objectContaining({ i18n: '@aalis/plugin-agent' }) }]);
    expect(toSource(ends[0].error)).toBe(sent[0].slice('[系统] '.length));
  });
});

describe('agent 错误路径：并行工具批次里单点异常不连坐', () => {
  // 同一批两个调用：side_effect 有副作用（计数），guarded 是出事的那一个
  const batch: ChatResponse = {
    content: null,
    toolCalls: [
      { id: 'call-side', type: 'function', function: { name: 'side_effect', arguments: '{}' } },
      { id: 'call-guarded', type: 'function', function: { name: 'guarded', arguments: '{}' } },
    ],
  };

  async function runBatch(sessionId: string, arrange: (host: ReturnType<typeof bindHost>) => void) {
    const app = new App({ logger: silentLogger() });
    const recorder: ChatModelRequest[] = [];
    await bootAgentStack(app, createMockLLMPlugin({ responses: [batch, { content: '好的' }], recorder }), true);
    const host = bindHost(app);

    let sideEffects = 0;
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'side_effect', description: '有副作用', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => {
        sideEffects++;
        return { content: '{"sent":true}' };
      },
      policy: OPEN,
    });
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'guarded', description: '出事的工具', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => ({ content: '{"raw":"RAW-OUTPUT"}' }),
      policy: OPEN,
    });
    arrange(host);

    const outbound: string[] = [];
    host.events.use.on('outbound:message', (msg: OutgoingMessage) => {
      outbound.push(msg.content);
    });
    const toolEvents: Array<{ phase: string; toolName: string; result?: string }> = [];
    host.events.use.on('tool:execute', e => {
      toolEvents.push({ phase: e.phase, toolName: e.toolName, result: e.result });
    });

    await host.agent.use.handleMessage({
      content: '做两件事',
      sessionId,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    const history = await host.memory.use.getHistory(sessionId, 50);
    await app.stop();

    const toolMsgs = history.filter(m => m.role === 'tool');
    const guardedResult = toolMsgs.find(m => m.toolCallId === 'call-guarded')?.content ?? '';
    const guardedEvents = toolEvents.filter(e => e.toolName === 'guarded');
    return { sideEffects, history, toolMsgs, guardedResult, guardedEvents, recorder, outbound };
  }

  function bindHost(app: App) {
    return app.bind({ agent, memory, tools, hooks, events });
  }

  /** 整组落库 + 下一轮请求带齐两条结果 + 回合正常收尾：三处都是连坐时会断的地方 */
  function expectWholeGroupKept(r: Awaited<ReturnType<typeof runBatch>>): void {
    expect(r.sideEffects, '兄弟工具照常执行').toBe(1);
    const assistantWithCalls = r.history.filter(m => m.role === 'assistant' && m.toolCalls?.length);
    expect(assistantWithCalls).toHaveLength(1);
    expect(assistantWithCalls[0].toolCalls).toHaveLength(2);
    expect(r.toolMsgs.map(m => m.toolCallId)).toEqual(['call-side', 'call-guarded']);
    expect(r.recorder, '回合应继续请求模型').toHaveLength(2);
    expect(r.recorder[1].messages.filter(m => m.role === 'tool')).toHaveLength(2);
    expect(r.outbound).toEqual(['好的']);
  }

  it('agent:tool:before 抛错：该工具得到「工具调用失败」结果，整组照常落库', async () => {
    const r = await runBatch('test:batch-before-throw', host => {
      host.hooks.use.middleware('agent:tool:before', async (data, next) => {
        if (data.name === 'guarded') throw new Error('钩子拦截');
        await next();
      });
    });
    expectWholeGroupKept(r);
    expect(r.guardedResult).toContain('工具调用失败');
    expect(r.guardedResult).toContain('钩子拦截');
    expect(
      r.guardedEvents.map(e => [e.phase, e.result]),
      'before 钩子在执行之前失败：同样发一对开始与结束，结束是错误结果',
    ).toEqual([
      ['start', undefined],
      ['end', r.guardedResult],
    ]);
  });

  it('agent:tool:after 抛错：结果写明「已执行」，且不回退到原始输出（fail-closed）', async () => {
    const r = await runBatch('test:batch-after-throw', host => {
      host.hooks.use.middleware('agent:tool:after', async (data, next) => {
        if (data.name === 'guarded') throw new Error('脱敏失败');
        await next();
      });
    });
    expectWholeGroupKept(r);
    expect(r.guardedResult).toContain('工具已执行，但结果处理失败');
    expect(r.guardedResult, 'after 钩子失败时原始输出不得漏给模型').not.toContain('RAW-OUTPUT');
    expect(
      r.guardedEvents.map(e => e.phase),
      '已发出 start 的失败工具要补发配对的 end',
    ).toEqual(['queued', 'start', 'end']);
    expect(r.guardedEvents[2]?.result).toBe(r.guardedResult);
  });

  it('守卫返回拒绝文案（不抛错）：本来就只影响该工具', async () => {
    const r = await runBatch('test:batch-guard-deny', host => {
      host.tools.use.setExecutionGuard(async req =>
        req.name === 'guarded' ? { ok: false, reason: '权限不足' } : { ok: true },
      );
    });
    expectWholeGroupKept(r);
    expect(r.guardedResult).toContain('权限不足');
  });
});

describe('agent 错误路径：调试日志序列化不了工具参数', () => {
  it('钩子往参数里放了 BigInt：调试日志回落为说明文字，工具照常执行', async () => {
    const logs: string[] = [];
    const push = (message: string) => {
      logs.push(message);
    };
    const logger = { debug: push, info: push, warn: push, error: push, child: () => logger } as unknown as Logger;
    const app = new App({ logger });
    const recorder: ChatModelRequest[] = [];
    const call = callTool('probe', { id: 1 }, 'call-big');
    await bootAgentStack(app, createMockLLMPlugin({ responses: [call, { content: '已收到' }], recorder }), true);
    const host = app.bind({ agent, tools, hooks });

    const big = BigInt('100000000000000000000');
    host.hooks.use.middleware('agent:tool:before', async (data, next) => {
      data.args.id = big;
      await next();
    });
    let seen: unknown;
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async args => {
        seen = args.id;
        return { content: '{"ok":true}' };
      },
      policy: OPEN,
    });

    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId: 'test:bigint-tool-args',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await app.stop();

    expect(seen, '工具应照常执行，拿到钩子改过的参数').toBe(big);
    expect(recorder[1]?.messages.find(m => m.role === 'tool')?.content).toBe('{"ok":true}');
    expect(logs.filter(l => /^工具执行: probe 参数=（无法序列化：.*BigInt.*）$/.test(l))).toHaveLength(1);
  });
});
