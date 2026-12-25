import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import {
  type ChatModelRequest,
  type ChatStreamChunk,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  type LLMModel,
  type LLMUsageEvent,
  llm,
  responseLines,
} from '../../packages/api-llm/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { type ProcessService, processService } from '../../packages/api-process/src/index.js';
import { App, type PluginDefinition, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import openai from '../../packages/plugin-llm-openai/src/index.js';
import sessionManager from '../../packages/plugin-session-manager/src/index.js';
import { provideEvents, use } from '../fixtures/hubs.js';
import { setupSummary } from '../fixtures/memory-summary.js';
import { fakeAbortTimeouts } from '../helpers/abort-timeouts.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { skipRetryWaits } from '../helpers/retries.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});
/** 按停顿计的时限也由假时钟推 */
const fakeClock = () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  fakeAbortTimeouts();
};
const ask: ChatModelRequest = { messages: [{ role: 'user', content: '请回答' }] };
const lookupTools = (): ChatModelRequest['tools'] => [
  {
    type: 'function',
    function: { name: 'lookup', description: '查', parameters: { type: 'object', properties: {} } },
  },
];
async function setup(
  plugin: PluginDefinition,
  reply: (signal: AbortSignal) => Response,
  show?: (id: string) => Promise<Response>,
  modelInfo: object = { id: 'm' },
  timeout?: number,
) {
  const logger = silentLogger();
  logger.child = () => logger;
  const warn = vi.spyOn(logger, 'warn');
  const app = new App({ logger });
  apps.push(app);
  provideEvents(app);
  const host = app.bind({ provide, services, events });
  const readExternalFile = vi.fn<ProcessService['readExternalFile']>();
  if (plugin === ollama) host.provide.use(processService, { readExternalFile } as unknown as ProcessService);
  const usages: LLMUsageEvent[] = [];
  host.events.use.on('llm:usage', u => void usages.push(u));
  const tags = ['m'];
  const sent: Record<string, unknown>[] = [];
  host.provide.use(network, {
    async fetchUntrusted(_caller: string, url: string) {
      return url.endsWith('/empty') ? new Response(null, { status: 204 }) : new Response('gone', { status: 404 });
    },
    async fetchFixed(_caller: string, url: string | URL, init?: RequestInit) {
      const path = new URL(url).pathname;
      if (path === '/models') return Response.json({ data: tags.map(id => ({ id })) });
      if (path === '/api/tags') return Response.json({ models: tags.map(name => ({ name })) });
      if (path === '/v1/models/m') return Response.json(modelInfo);
      const body = JSON.parse(String(init?.body));
      if (path === '/api/show')
        return show ? show(body.model) : Response.json({ capabilities: ['completion', 'tools', 'audio'] });
      sent.push(body);
      return reply(init!.signal!);
    },
  } as unknown as NetworkProvider);
  await app.plugins.register(plugin, { baseUrl: 'https://example.invalid', apiKey: 'test', models: 'm', timeout });
  const list = () => host.services.use.all(llm).map(e => e.instance);
  const model = list()[0];
  if (!model) throw new Error('未登记模型');
  return { app, model, sent, tags, list, usages, readExternalFile, warn };
}
async function chunks(model: LLMModel, request = ask) {
  const result: ChatStreamChunk[] = [];
  for await (const chunk of model.chatStream!(request)) result.push(chunk);
  return result;
}
const frame = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const end = 'data: [DONE]\n\n';
const nd = (value: unknown) => `${JSON.stringify(value)}\n`;
const event = (type: string, data: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const begin = event('message_start', { message: { role: 'assistant', usage: { input_tokens: 2, output_tokens: 1 } } });
const block = (index: number, content_block: object) =>
  event('content_block_start', { index, content_block }) + event('content_block_stop', { index });
const stop = (stop_reason = 'end_turn') =>
  event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 4 } }) + event('message_stop');
const sse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } });
const call = (id: string, index: number | undefined, name: string, args: string) => ({
  id,
  index,
  type: 'function' as const,
  function: { name, arguments: args },
});
const prefix = frame({ tool_calls: [call('a', 0, 'lookup', '{"key":')] });
const providers = [openai, deepseek, ollama, anthropic];
for (const plugin of providers) {
  it(`${plugin.name} 未结束就断流，不能报成功`, async () => {
    const wire =
      plugin === ollama
        ? nd({ message: { content: '半段' }, done: false })
        : plugin === anthropic
          ? begin + event('content_block_start', { index: 0, content_block: { type: 'text', text: '半段' } })
          : prefix;
    const { model } = await setup(plugin, () => sse(wire));
    await expect(chunks(model)).rejects.toThrow();
  });
  it(`${plugin.name} 两条消息里仍有一张图时应发出请求`, async () => {
    const { model, sent } = await setup(plugin, () =>
      plugin === ollama
        ? Response.json({ message: { content: '好' }, done: true })
        : plugin === anthropic
          ? sse(begin + block(0, { type: 'text', text: '好' }) + stop())
          : Response.json({ choices: [{ message: { content: '好' } }] }),
    );
    const result = await model.chat({
      requireImages: true,
      messages: [
        { role: 'user', content: '旧图', images: ['https://example.invalid/old'] },
        { role: 'user', content: '新图', images: ['data:image/png;base64,YQ=='] },
      ],
    });
    expect(result.content).toBe('好');
    expect(JSON.stringify(sent)).toContain('YQ==');
  });
}
for (const plugin of [openai, ollama]) {
  it(`${plugin.name} 流式连接成功或失败后都撤销慢连接提示`, async () => {
    const reply = vi.fn(() => sse(plugin === ollama ? nd({ done: true }) : end));
    const { model, warn } = await setup(plugin, reply);
    vi.useFakeTimers();
    await chunks(model);
    reply.mockImplementationOnce(() => {
      throw new Error('连接拒绝');
    });
    await expect(chunks(model)).rejects.toThrow('连接拒绝');
    await vi.advanceTimersByTimeAsync(15000);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('连接慢'));
  });
  it(`${plugin.name} 损坏的中间帧不能静默跳过`, async () => {
    const wire =
      plugin === ollama
        ? `${nd({ message: { content: '甲' } })}{"message":\n${nd({ done: true })}`
        : `${frame({ content: '甲' })}data: {"choices":\n\n${frame({ content: '乙' })}${end}`;
    const { model } = await setup(plugin, () => sse(wire));
    await expect(chunks(model)).rejects.toThrow();
  });
  for (const sameFrame of [false, true]) {
    it(`${plugin.name} 处理第一块时中止，不再交出${sameFrame ? '同一帧' : '同一缓冲'}里的内容`, async () => {
      const wire =
        plugin === ollama
          ? sameFrame
            ? nd({ message: { content: '甲' }, done: true })
            : nd({ message: { content: '甲' } }) + nd({ message: { content: '乙' } }) + nd({ done: true })
          : sameFrame
            ? frame({ content: '甲', tool_calls: [call('a', 0, 'lookup', '{}')] }) + end
            : frame({ content: '甲' }) + frame({ content: '乙' }) + end;
      const { model } = await setup(plugin, () => sse(wire));
      const c = new AbortController();
      const iter = model.chatStream!({ ...ask, signal: c.signal })[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value.contentDelta).toBe('甲');
        c.abort(new Error('停止'));
        await expect(iter.next()).rejects.toThrow('停止');
      } finally {
        await iter.return?.();
      }
    });
  }
  it(`${plugin.name} 刷新遇到空模型名，保留原来的条目`, async () => {
    const { model, tags, list } = await setup(plugin, () => sse(end));
    for (const name of ['', '  ']) {
      tags[0] = name;
      await expect(model.refresh!()).rejects.toThrow();
      expect(list().map(m => m.id)).toEqual(['m']);
    }
  });
}
it('SSE 的 data 冒号后可以没有空格，事件内多行要拼接', async () => {
  const wire =
    'data:{"choices":[{"delta":{"content":"甲"}}]}\r\n\r\ndata: {"choices":\ndata: [{"delta":{"content":"乙"}}]}\n\n' +
    end;
  const { model } = await setup(openai, () => sse(wire));
  expect((await chunks(model)).map(c => c.contentDelta).join('')).toBe('甲乙');
});
it.each([false, 'true'])('Ollama 非终帧缺少消息时拒绝整次响应，done 为 %j', async done => {
  const { model } = await setup(ollama, () => sse(nd({ done }) + nd({ done: true })));
  await expect(chunks(model)).rejects.toThrow();
});
it('Ollama 终帧上的思考与正文都要交出', async () => {
  const { model } = await setup(
    ollama,
    () => new Response(nd({ message: { thinking: '想', content: '答' }, done: true })),
  );
  const parts = await chunks(model);
  expect([parts.map(c => c.reasoningDelta).join(''), parts.map(c => c.contentDelta).join('')]).toEqual(['想', '答']);
});
it('同一位次变更调用 id 时不能把新参数拼给第一项', async () => {
  const { model } = await setup(openai, () => sse(prefix + frame({ tool_calls: [call('b', 0, 'other', '1}')] }) + end));
  await expect(chunks(model)).rejects.toThrow();
});
it('不同位次不能交出重复的调用 id', async () => {
  const { model } = await setup(deepseek, () =>
    sse(frame({ tool_calls: [call('a', 0, 'one', '{}'), call('a', 1, 'two', '{}')] }) + end),
  );
  await expect(chunks(model)).rejects.toThrow();
});
it('缓存命中数不超过输入，思考数不超过输出', async () => {
  const { model } = await setup(openai, () =>
    Response.json({
      choices: [{ message: { content: '好' } }],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 7 },
        completion_tokens_details: { reasoning_tokens: 9 },
      },
    }),
  );
  const { usage } = await model.chat(ask);
  expect(usage).toMatchObject({ cachedPromptTokens: 3, reasoningTokens: 2 });
});
it('音频请求要求图片时，必须有成功加入请求的图片块', async () => {
  const { model, sent } = await setup(ollama, () => Response.json({ choices: [{ message: { content: '好' } }] }));
  const askWithImage = (image: string) =>
    model.chat({
      requireImages: true,
      messages: [{ role: 'user', content: '听', audios: ['data:audio/wav;base64,AAAA'], images: [image] }],
    });
  await expect(askWithImage('https://example.invalid/gone')).rejects.toThrow();
  expect(sent).toHaveLength(0);
  expect((await askWithImage('data:image/png;base64,YQ==')).content).toBe('好');
  expect(JSON.stringify(sent)).toContain('YQ==');
});
it('音频路径保留工具定义、调用、结果配对与响应中的工具调用', async () => {
  const { model, sent } = await setup(ollama, () =>
    Response.json({
      choices: [
        { message: { content: null, tool_calls: [call('b', 0, 'lookup', '{}')] }, finish_reason: 'tool_calls' },
      ],
    }),
  );
  const result = await chunks(model, {
    messages: [
      { role: 'user', content: '听', audios: ['data:audio/wav;base64,AAAA'] },
      { role: 'assistant', content: null, toolCalls: [call('a', 0, 'lookup', '{}')] },
      { role: 'tool', content: '结果', toolCallId: 'a' },
    ],
    tools: lookupTools(),
  });
  expect.soft(sent[0]).toMatchObject({
    tools: [{ function: { name: 'lookup' } }],
    messages: [{ role: 'user' }, { tool_calls: [{ id: 'a' }] }, { tool_call_id: 'a' }],
  });
  expect(result.at(-1)?.toolCalls?.[0].id).toBe('b');
});
it('Ollama 一次刷新里有一份能力报告含非字符串，不能留下部分登记', async () => {
  const { model, tags, list } = await setup(
    ollama,
    () => sse(end),
    async id => Response.json({ capabilities: id === 'bad' ? [null] : ['completion'] }),
  );
  tags.push('new', 'bad');
  await model.refresh!();
  expect(list().map(m => m.id)).toEqual(tags);
  expect(list().at(-1)?.capabilities).toContain('chat');
});
it('Ollama 不读取的失败应答应取消', async () => {
  let closed = false;
  const { model } = await setup(
    ollama,
    () => sse(end),
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            closed = true;
          },
        }),
        { status: 404 },
      ),
  );
  expect(model.id).toBe('m');
  expect(closed).toBe(true);
});
it.each(['暂停中', '暂停前'])('%s重置时限，恢复后仍有完整时限', when => {
  fakeClock();
  const timer = idleTimeout(1000);
  vi.advanceTimersByTime(800);
  if (when === '暂停前') timer.touch();
  timer.pause();
  if (when === '暂停中') timer.touch();
  vi.advanceTimersByTime(2000);
  timer.resume();
  vi.advanceTimersByTime(999);
  expect(timer.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(timer.signal.aborted).toBe(true);
});
it('不限时时重置计时也不会中止请求', () => {
  fakeClock();
  const timer = idleTimeout(0);
  timer.touch();
  timer.pause();
  timer.resume();
  vi.advanceTimersByTime(1);
  expect(timer.signal.aborted).toBe(false);
});
it('时限已过、还没来得及中止就暂停：暂停期间不中止，恢复后马上中止', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fakeAbortTimeouts();
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const timer = idleTimeout(1000);
  now.mockReturnValue(1500.5);
  timer.pause();
  vi.advanceTimersByTime(1000);
  expect(timer.signal.aborted).toBe(false);
  timer.resume();
  vi.advanceTimersByTime(1);
  expect(timer.signal.aborted).toBe(true);
});
it('没暂停时调 resume 不算重新计时', () => {
  fakeClock();
  const timer = idleTimeout(1000);
  vi.advanceTimersByTime(800);
  timer.resume();
  vi.advanceTimersByTime(200);
  expect(timer.signal.aborted).toBe(true);
});
it('还剩不满一毫秒也不提前中止', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fakeAbortTimeouts();
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const timer = idleTimeout(1000);
  now.mockReturnValue(999.5);
  vi.advanceTimersByTime(1000);
  expect(timer.signal.aborted).toBe(false);
  now.mockReturnValue(1000.5);
  vi.advanceTimersByTime(1);
  expect(timer.signal.aborted).toBe(true);
});
it('时限取上限时，加减的舍入不把计时推过定时器能计的上限', () => {
  const armed = vi.spyOn(AbortSignal, 'timeout');
  // 1000.3 加上上限再减掉它，比上限多出一点
  vi.spyOn(performance, 'now').mockReturnValue(1000.3);
  idleTimeout(IDLE_TIMEOUT_MAX_MS);
  expect(armed.mock.calls).toEqual([[IDLE_TIMEOUT_MAX_MS]]);
});
it.each([
  IDLE_TIMEOUT_MAX_MS + 1,
  3 * IDLE_TIMEOUT_MAX_MS + 7,
])('时限 %i 毫秒，超过定时器能计的上限：满了才中止', ms => {
  fakeClock();
  const { signal } = idleTimeout(ms);
  for (let left = ms - 1; left > 0; left -= IDLE_TIMEOUT_MAX_MS) {
    vi.advanceTimersByTime(Math.min(left, IDLE_TIMEOUT_MAX_MS));
  }
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
});
it('暂停恢复后 touch 必须重置为完整时限', () => {
  fakeClock();
  const timer = idleTimeout(1000);
  vi.advanceTimersByTime(800);
  timer.pause();
  timer.resume();
  vi.advanceTimersByTime(50);
  timer.touch();
  vi.advanceTimersByTime(300);
  expect(timer.signal.aborted).toBe(false);
});
it('重新计时多少次都只挂着一个计时，它不拖住进程退出', () => {
  const armed = vi.spyOn(AbortSignal, 'timeout');
  const holding = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
  const before = holding();
  const timer = idleTimeout(60_000);
  for (let i = 0; i < 1000; i++) {
    timer.touch();
    timer.pause();
    timer.resume();
  }
  expect(armed).toHaveBeenCalledTimes(1);
  expect(holding()).toBe(before);
});
it('Anthropic 收到 message_stop 后不再拼下一条消息', async () => {
  const { model } = await setup(anthropic, () =>
    sse(
      begin +
        block(0, { type: 'text', text: '首条' }) +
        stop() +
        begin +
        block(0, { type: 'text', text: '下一条' }) +
        stop(),
    ),
  );
  expect((await model.chat(ask)).content).toBe('首条');
});
it('Anthropic 回退后丢弃先前的思考', async () => {
  const wire =
    begin +
    block(0, { type: 'thinking', thinking: '已作废', signature: 's' }) +
    block(1, { type: 'fallback', from: { model: 'a' }, to: { model: 'b' }, trigger: { type: 'refusal' } }) +
    block(2, { type: 'thinking', thinking: '保留', signature: 't' }) +
    block(3, { type: 'text', text: '答' }) +
    stop();
  const { model } = await setup(anthropic, () => sse(wire));
  expect((await model.chat(ask)).reasoningContent).toBe('保留');
});
it('流式请求收到纯文本错误页时保留 HTTP 状态', async () => {
  const { model } = await setup(openai, () => new Response('无权限', { status: 403 }));
  await expect(chunks(model)).rejects.toThrow('403');
});

it.each([
  [0, '模型已下线'],
  [2, '额度不足'],
] as const)('流式请求收到 HTTP 200、缩进 %i 格的 JSON 错误体时报告上游原因', async (spaces, message) => {
  const body = JSON.stringify({ error: { message } }, null, spaces);
  const { model } = await setup(openai, () => new Response(body, { headers: { 'Content-Type': 'application/json' } }));
  await expect(chunks(model)).rejects.toThrow(message);
});

it.each([0, 2])('流式请求收到缩进 %i 格的整份 JSON 应答时按整段解析并记账', async spaces => {
  const tool = call('a', 0, 'lookup', '{}');
  const body = JSON.stringify(
    {
      choices: [{ message: { content: '<think>想</think>答', tool_calls: [tool] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    },
    null,
    spaces,
  );
  const { model, usages, sent } = await setup(
    openai,
    () => new Response(body, { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } }),
  );
  expect(await chunks(model)).toMatchObject([
    {
      done: true,
      contentDelta: '答',
      reasoningDelta: '想',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'a', function: tool.function }],
      usage: { totalTokens: 5 },
    },
  ]);
  expect(sent).toMatchObject([{ stream: true }]);
  expect(usages).toMatchObject([{ inputTokens: 2, outputTokens: 3 }]);
});

it('兼容端点先给名字和前半参数、后给 id，仍按 index 拼全', async () => {
  const wire =
    frame({ tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{"n":' } }] }) +
    frame({ tool_calls: [{ index: 0, id: 'x', function: { arguments: '2}' } }] }) +
    end;
  const { model } = await setup(openai, () => sse(wire));
  expect((await chunks(model)).at(-1)?.toolCalls?.[0].function).toEqual({ name: 'lookup', arguments: '{"n":2}' });
});
const original = { role: 'user', content: '不能漏掉的原文', timestamp: 1 } as const;
const toolFinish = `data: {"choices":[{"delta":{"content":"我先查一下"},"finish_reason":"tool_calls"}]}\n\n${end}`;
async function compressionWithAgent(model: LLMModel, compressWithSessionModel: boolean) {
  const env = await setupSummary({ compressWithSessionModel }, model);
  apps.push(env.app);
  await use(env.app, sessionManager);
  await use(env.app, agentPlugin);
  env.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
    data.tools.push(...lookupTools()!);
    await next();
  });
  await env.memory.saveMessage('s', original);
  return env;
}

it.each([false, true])('退避时清空历史，压缩作废且不重发原文（续问 %s）', async follow => {
  const { app, model, sent } = await setup(openai, () =>
    sent.length === 1 ? new Response('暂不可用', { status: 503 }) : sse(frame({ content: '摘要' }) + end),
  );
  const env = await compressionWithAgent(model, follow);
  const waiting = deferred();
  app.bind({ events }).events.use.on('session:step', step => {
    if (step.kind === 'llm-retry' && step.status === 'start') waiting.resolve();
  });
  const work = expect(env.compression.compress('s', { reason: 'manual' })).rejects.toThrow(
    /^压缩期间会话被清空或回滚$/,
  );
  await waiting.promise;
  await env.host.hooks.use.run(
    'memory:clear',
    { sessionId: 's', scope: 'session', types: ['context'], results: [] },
    () => env.memory.clearSession('s'),
  );
  await work;
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent[0].messages)).toContain(original.content);
  expect(sent[0].tool_choice === 'none').toBe(follow);
  expect(await env.memory.getHistory('s')).toEqual([]);
  expect(await env.memory.getMetadata('summary', 's')).toBeUndefined();
});

it.each([
  [
    ollama,
    nd({
      message: { content: '我先查一下', tool_calls: [{ function: { name: 'lookup', arguments: {} } }] },
      done: true,
      done_reason: 'stop',
    }),
  ],
  [openai, toolFinish],
] as const)('续问收到工具调用或相应结束原因时拒绝前言，不带工具再压一次；照样不成的保留原文 %#', async (plugin, wire) => {
  const { model, sent } = await setup(plugin, () => sse(wire));
  const env = await compressionWithAgent(model, true);
  await expect(env.compression.compress('s', { reason: 'manual' })).rejects.toThrow('摘要模型');
  expect(sent).toMatchObject([{ tools: [{}] }, {}]);
  expect(sent[1]).not.toHaveProperty('tools');
  expect(await env.memory.getMetadata('summary', 's')).toBeUndefined();
  expect((await env.memory.getHistory('s')).map(m => m.content)).toEqual([original.content]);
});

const truncatedOllama = nd({ message: { content: '半截摘要' }, done: false, done_reason: 'length' });
it.each([
  [openai, frame({ content: '半截摘要' })],
  [ollama, truncatedOllama + nd({ done: true, done_reason: null })],
  [openai, frame({ content: '我先查一下', tool_calls: [call('a', 0, 'lookup', '{}')] }) + end],
  [openai, toolFinish],
] as const)('断流、截断或要求调用工具时，摘要不落库且活跃历史保留原文 %#', async (plugin, wire) => {
  const { model } = await setup(plugin, () => sse(wire));
  const { app, memory, compression } = await setupSummary({}, model);
  apps.push(app);
  await memory.saveMessage('s', original);
  await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow();
  expect((await memory.getMetadata('summary', 's'))?.summary).toBeUndefined();
  expect((await memory.getHistory('s')).map(m => m.content)).toEqual([original.content]);
});
// Ollama 的计数为 0 时原生应答不写这一项
it('Ollama 没写输入计数时按 0 记，照样记这次的用量', async () => {
  const { model, usages } = await setup(ollama, () =>
    Response.json({ message: { content: '答' }, done: true, eval_count: 2 }),
  );
  expect((await model.chat(ask)).usage).toEqual({ promptTokens: 0, completionTokens: 2, totalTokens: 2 });
  expect(usages).toMatchObject([{ inputTokens: 0, outputTokens: 2 }]);
});
it.each([-1, '3'])('Ollama 输入计数写成 %s 时与别的服务商一样不记这次的用量', async promptEvalCount => {
  const { model, usages } = await setup(ollama, () =>
    Response.json({ message: { content: '答' }, done: true, prompt_eval_count: promptEvalCount, eval_count: 2 }),
  );
  expect((await model.chat(ask)).usage).toBeUndefined();
  expect(usages).toEqual([]);
});
it('Ollama 流式终帧没写输出计数时按 0 记，照样记这次的用量', async () => {
  const { model, usages } = await setup(
    ollama,
    () => new Response(nd({ message: { content: '答' } }) + nd({ done: true, prompt_eval_count: 3 })),
  );
  expect((await chunks(model)).at(-1)?.usage).toEqual({ promptTokens: 3, completionTokens: 0, totalTokens: 3 });
  expect(usages).toMatchObject([{ inputTokens: 3, outputTokens: 0 }]);
});
it('Ollama 末行不带换行时结束原因和用量也要保留', async () => {
  const { model } = await setup(
    ollama,
    () =>
      new Response(
        nd({ message: { content: '答' } }) +
          JSON.stringify({ done: true, done_reason: 'length', prompt_eval_count: 2, eval_count: 3 }),
      ),
  );
  const last = (await chunks(model)).at(-1);
  expect([last?.finishReason, last?.usage?.totalTokens]).toEqual(['length', 5]);
});
it('Ollama 原生端点 HTTP 200 带错误字段应报告上游说明', async () => {
  const { model } = await setup(ollama, () => Response.json({ error: '模型已下线' }));
  await expect(model.chat(ask)).rejects.toThrow(/模型已下线/);
});
it('Anthropic 未知结束原因应翻译成 other', async () => {
  const { model } = await setup(anthropic, () =>
    sse(begin + block(0, { type: 'text', text: '答' }) + stop('constructor')),
  );
  expect((await model.chat(ask)).finishReason).toBe('other');
});
it.each([
  ['<｜DSML｜tool_calls><｜DSML｜invoke name="lookup"><｜DSML｜parameter name="key">内部参数', '答'],
  ['<|| DSML||tool_calls><||DSML||invoke>内部</||DSML||invoke>仍在块内', '答'],
  ['<|DSML|tool_calls>内部</|DSML|tool_calls>续<|DSML|invoke>参数', '答续'],
  ['<|DSML|tool_calls>内部</|DSML|tool_calls>续', '答续'],
  ['</｜DSML｜tool_calls>', '答'],
  [' \n', '答 \n'],
])('DeepSeek 整段应答保留完整工具块之外的文字，未闭合块一直剥到末尾 %#', async (suffix, expected) => {
  const { model, warn } = await setup(deepseek, () =>
    Response.json({ choices: [{ message: { content: `答${suffix}` }, finish_reason: 'length' }] }),
  );
  expect((await model.chat(ask)).content).toBe(expected);
  expect(warn.mock.calls.some(([message]) => message.includes('DSML'))).toBe(suffix.includes('DSML'));
});

it('两帧间分隔符前有长空白，DeepSeek 不应漏出工具标记', async () => {
  const wire = frame({ content: `答<｜${' '.repeat(24)}` }) + frame({ content: 'DSML｜tool_calls>内容' }) + end;
  const { model } = await setup(deepseek, () => sse(wire));
  expect((await chunks(model)).map(c => c.contentDelta).join('')).toBe('答');
});
async function expectUnauthorized({ app, model, sent }: Awaited<ReturnType<typeof setup>>) {
  const restore = skipRetryWaits(app);
  try {
    await expect(model.chat({ ...ask, sessionId: 's' })).rejects.toThrow('401');
    expect(sent).toHaveLength(1);
  } finally {
    restore();
  }
}

for (const plugin of [openai, ollama]) {
  it(`${plugin.name} 上游已经返回 401，错误正文中断也不应自动重发`, async () => {
    const provider = await setup(
      plugin,
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new TypeError('terminated'));
            },
          }),
          { status: 401 },
        ),
    );
    await expectUnauthorized(provider);
  });
}
it('原生 Ollama 请求应能区分两份顺序不变但归属交换的工具结果', async () => {
  const { model, sent } = await setup(ollama, () => Response.json({ message: { content: '好' }, done: true }));
  for (const reversed of [false, true]) {
    const calls = [call('a', 0, 'one', '{}'), call('b', 1, 'two', '{}')];
    await model.chat({
      messages: [
        ...ask.messages,
        { role: 'assistant', content: null, toolCalls: calls },
        ...[0, 1].map(i => {
          const item = calls[reversed ? 1 - i : i];
          return { role: 'tool' as const, toolCallId: item.id, name: item.function.name, content: String(i) };
        }),
      ],
    });
  }
  expect(sent[0].messages).toMatchObject([{ role: 'user' }, { role: 'assistant' }, { role: 'tool' }, { role: 'tool' }]);
  expect(sent[0].messages).not.toEqual(sent[1].messages);
});
it('原生 Ollama 请求里历史工具调用的参数解析不了或不是 JSON 对象时给空对象，是对象的照原样', async () => {
  const { model, sent } = await setup(ollama, () => Response.json({ message: { content: '好' }, done: true }));
  const calls = ['{"q":"天气"}', 'not json', 'null', '[1]', '"x"', '3'].map((raw, i) =>
    call(`c${i}`, i, 'lookup', raw),
  );
  await model.chat({
    messages: [
      ...ask.messages,
      { role: 'assistant', content: null, toolCalls: calls },
      ...calls.map(item => ({ role: 'tool' as const, toolCallId: item.id, name: item.function.name, content: '好' })),
    ],
  });
  const [, assistant] = sent[0].messages as Array<{ tool_calls?: Array<{ function: { arguments: unknown } }> }>;
  expect(assistant.tool_calls?.map(item => item.function.arguments)).toEqual([{ q: '天气' }, {}, {}, {}, {}, {}]);
});
it('Anthropic 收到畸形能力数组时应按未报告处理', async () => {
  const { model } = await setup(anthropic, () => sse(end), undefined, { id: 'm', capabilities: [] });
  expect(model.capabilities).toContain('thinking');
});
it('Anthropic 的工具开始块已带完整参数，不能为空调用', async () => {
  const { model } = await setup(anthropic, () =>
    sse(begin + block(0, { type: 'tool_use', id: 'id1', name: 'lookup', input: { key: '甲' } }) + stop('tool_use')),
  );
  const result = await model.chat(ask);
  expect([result.toolCalls?.[0].function.arguments, result.replay?.data]).toEqual([
    '{"key":"甲"}',
    [expect.objectContaining({ input: { key: '甲' } })],
  ]);
});
it('在 UTF-8 字节中间切块并交错参数，正常两项应各自完整，冲突 id 应拒绝', async () => {
  const piece = (index: number, args: string) => ({ index, function: { arguments: args } });
  const head = frame({ tool_calls: [call('a', 0, 'left', '{"甲":'), call('b', 1, 'right', '{"乙":')] });
  const tail = frame({ tool_calls: [piece(1, '2}'), piece(0, '1}')] });
  let body = head + tail + end;
  const { model } = await setup(
    openai,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of new TextEncoder().encode(body)) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      ),
  );
  expect((await chunks(model)).at(-1)?.toolCalls?.map(c => c.function.arguments)).toEqual(['{"甲":1}', '{"乙":2}']);
  body = head + frame({ tool_calls: [call('a', 1, 'right', '2}'), piece(0, '1}')] }) + end;
  await expect(chunks(model)).rejects.toThrow();
});

it('Ollama 前一次刷新撤下的模型，后一次重新发现时按端点报告登记能力', async () => {
  const gate = holdStep();
  let vision = false;
  const { model, tags, list } = await setup(
    ollama,
    () => sse(end),
    async id => {
      if (id === 'first') await gate.wait();
      return Response.json({ capabilities: vision ? ['completion', 'vision'] : ['completion'] });
    },
  );
  tags.push('keep');
  await model.refresh!();
  tags.splice(1, 1, 'first');
  const first = model.refresh!();
  await gate.entered;
  tags.splice(1, 1, 'second', 'keep');
  vision = true;
  const second = model.refresh!();
  await new Promise(resolve => setImmediate(resolve));
  gate.release();
  expect((await first).removed).toEqual(['keep']);
  expect((await second).added).toEqual(['second', 'keep']);
  expect(
    list()
      .map(m => m.id)
      .sort(),
  ).toEqual(tags.sort());
  expect(list().find(m => m.id === 'keep')?.capabilities).toContain('vision');
});

it('Ollama 音频请求保留工具定义，不发送不支持的调用选项，保留服务商的总用量', async () => {
  const { model, sent } = await setup(ollama, () =>
    Response.json({
      choices: [{ message: { content: '答' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 7 },
    }),
  );
  const response = await model.chat({
    messages: [
      { role: 'system', content: '说明' },
      { role: 'user', content: '听', audios: ['data:audio/wav;base64,AAAA'] },
    ],
    tools: lookupTools(),
    toolChoice: 'none',
  });
  expect(sent[0].messages).toMatchObject([{ role: 'system' }, { role: 'user' }]);
  expect(sent[0]).not.toHaveProperty('tool_choice');
  expect(sent[0].tools).toHaveLength(1);
  expect(response.usage).toEqual({ promptTokens: 2, completionTokens: 3, totalTokens: 7 });
});
it.each([
  ['<thi', '<thi', ''],
  ['<think></thi', '', '</thi'],
])('Ollama 末帧交出未成标签的正文或思考，不交空的增量 %s', async (content, text, thinking) => {
  const { model } = await setup(ollama, () => Response.json({ message: { content }, done: true }));
  const result = await chunks(model);
  expect(result.at(-1)?.toolCalls).toBeUndefined();
  expect(result.map(c => [c.contentDelta, c.reasoningDelta])).toEqual([
    [text, thinking],
    [undefined, undefined],
  ]);
});

it('逐行读取跨块的回车换行，首块通知只交一次，结束后释放锁', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const text of ['甲\r', '\n乙\r丙', '\n丁']) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  const first = vi.fn();
  const lines = [];
  for await (const line of responseLines(body, first)) {
    expect(first).toHaveBeenCalledTimes(1);
    lines.push(line);
  }
  expect(lines).toEqual(['甲', '乙', '丙', '丁']);
  expect(first).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
});
it('兼容整段调用在时限到达时中止传给网络服务的请求', async () => {
  fakeClock();
  const { model } = await setup(
    openai,
    signal => {
      vi.advanceTimersByTime(999);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.reason).toMatchObject({ name: 'TimeoutError' });
      return Response.json({ choices: [{ message: { content: '答' } }] });
    },
    undefined,
    undefined,
    1,
  );
  await model.chat(ask);
});
it.each([
  ['兼容思考', openai, frame({ reasoning: '想' }), end],
  ['兼容正文', openai, frame({ content: '答' }), end],
  ['兼容工具', openai, frame({ tool_calls: [call('a', 0, 'lookup', '{}')] }), end],
  ['原生正文', ollama, nd({ message: { content: '答' }, done: false }), nd({ done: true })],
] as const)('%s到达时重置停顿时限', async (_, plugin, first, last) => {
  const rest = [first, last];
  const { model } = await setup(
    plugin,
    () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              // 两段各等待 70 秒，合计超过默认的 120 秒。
              vi.advanceTimersByTime(70000);
              controller.enqueue(new TextEncoder().encode(rest.shift()));
              if (!rest.length) controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  );
  fakeClock();
  expect((await chunks(model)).at(-1)?.done).toBe(true);
});
it('兼容端点结束时把未成标签的正文交给调用方', async () => {
  const { model } = await setup(openai, () => sse(frame({ content: '<thi' }) + end));
  expect((await chunks(model)).map(c => c.contentDelta)).toEqual(['<thi', undefined]);
});
const withAudio = { messages: [{ role: 'user', content: '问题', audios: ['data:audio/wav;base64,YQ=='] }] };
it('Anthropic 破损事件的原文不能作为错误信息返回', async () => {
  const { model } = await setup(anthropic, () => sse(`${begin}event: content_block_start\ndata: RAW-BODY\n\n`));
  const error = await chunks(model).then(
    () => null,
    err => err,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain('RAW-BODY');
});
it.each([
  [openai, { content: [] }],
  [deepseek, { content: [] }],
  [ollama, { content: [] }],
  [openai, { content: '' }],
  [openai, { tool_calls: [{ function: { arguments: '' } }] }],
] as const)('没有新增内容的帧不能延长停顿时限 %#', async (plugin, empty) => {
  const piece = plugin === ollama ? (message: unknown) => nd({ message, done: false }) : frame;
  fakeClock();
  const encoder = new TextEncoder();
  const { model } = await setup(
    plugin,
    signal =>
      new Response(
        new ReadableStream({
          start(c) {
            signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
            c.enqueue(encoder.encode(piece({ content: '首段' })));
            for (const ms of [60, 120, 180])
              setTimeout(() => {
                if (!signal.aborted) c.enqueue(encoder.encode(piece(empty)));
              }, ms);
            setTimeout(() => {
              if (!signal.aborted) {
                c.enqueue(encoder.encode(plugin === ollama ? nd({ done: true }) : end));
                c.close();
              }
            }, 240);
          },
        }),
      ),
    undefined,
    undefined,
    0.1,
  );
  const result = chunks(model).then(
    () => '成功',
    e => e.message,
  );
  await vi.advanceTimersByTimeAsync(250);
  expect(await result).toContain('超时');
});
it('Ollama 带音频又带 JPEG 不能把 JPEG 改标成 PNG', async () => {
  const { model, sent } = await setup(ollama, () => Response.json({ choices: [{ message: { content: '答' } }] }));
  const image = 'data:image/jpeg;base64,/9j/4AAQ';
  await model.chat({ messages: [{ ...withAudio.messages[0], images: [image] }] });
  expect(JSON.stringify(sent[0])).toContain(image);
});
it('Ollama 不读本机文件：图片写成本机路径的丢掉、告警，别的照发', async () => {
  const { model, sent, readExternalFile, warn } = await setup(ollama, () =>
    Response.json({ message: { content: '答' }, done: true }),
  );
  await model.chat({
    messages: [{ role: 'user', content: '图', images: ['file:///a.png', '/a.png', 'data:image/png;base64,AQ=='] }],
  });
  expect(readExternalFile).not.toHaveBeenCalled();
  expect(sent[0].messages).toMatchObject([{ images: ['AQ=='] }]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('图片获取失败 2/3'));
});
it('Ollama 内联图片换行时只发送去掉空白的 base64', async () => {
  const { model, sent } = await setup(ollama, () => Response.json({ message: { content: '答' }, done: true }));
  await model.chat({ messages: [{ role: 'user', content: '图', images: ['data:image/png;base64,iVBO\nRw0KGgo='] }] });
  expect(sent[0].messages).toMatchObject([{ images: ['iVBORw0KGgo='] }]);
});
for (const plugin of providers) {
  it(`${plugin.name} 拒绝同一回复中重复的工具调用 id`, async () => {
    const body = {
      choices: [{ message: { content: null, tool_calls: [call('a', 0, 'foo', '{}'), call('a', 0, 'bar', '{}')] } }],
    };
    const tool = { type: 'tool_use', id: 'a', name: 'foo', input: {} };
    const { model } = await setup(plugin, () =>
      plugin === anthropic
        ? sse(begin + block(0, tool) + block(1, { ...tool, name: 'bar' }) + stop('tool_use'))
        : Response.json(body),
    );
    await expect(model.chat(plugin === ollama ? withAudio : ask)).rejects.toThrow();
  });
  it.each([
    ['唯一图片返回 204', 'https://example.invalid/empty'],
    ['内联图片数据为空', 'data:image/png;base64,  '],
  ])(`${plugin.name} %s 时不能发送要求图片的请求`, async (_, image) => {
    const { model, sent } = await setup(plugin, () => Response.json({}, { status: 400 }));
    await expect(
      model.chat({
        messages: [{ role: 'user', content: '看图', images: [image] }],
        requireImages: true,
      }),
    ).rejects.toThrow();
    expect(sent).toHaveLength(0);
  });
}
it('同一位次同一 id 的工具名冲突时不能把前一个工具的参数交给后一个', async () => {
  const wire =
    frame({ tool_calls: [call('a', 0, 'foo', '{"x":')] }) + frame({ tool_calls: [call('a', 0, 'bar', '1}')] }) + end;
  const { model } = await setup(openai, () => sse(wire));
  await expect(chunks(model)).rejects.toThrow();
});
it('对象类型的参数增量不能被隐式转成字符串', async () => {
  const { model } = await setup(deepseek, () =>
    sse(frame({ tool_calls: [{ function: { name: 'foo', arguments: { x: 1 } } }] }) + end),
  );
  await expect(chunks(model)).rejects.toThrow();
});
it('原生 Ollama 不交付缺名字的工具', async () => {
  const { model } = await setup(ollama, () =>
    Response.json({ message: { content: '', tool_calls: [{ function: { arguments: {} } }] }, done: true }),
  );
  await expect(chunks(model)).rejects.toThrow();
});
it('兼容流不能把非对象的 delta 当空帧跳过再报成功', async () => {
  const { model } = await setup(openai, () =>
    sse(frame({ content: '前' }) + frame('中') + frame({ content: '后' }) + end),
  );
  await expect(chunks(model)).rejects.toThrow();
});
it('Ollama 不接受非对象的中间 message', async () => {
  const { model } = await setup(ollama, () => new Response('{"message":"中","done":false}\n{"done":true}\n'));
  await expect(chunks(model)).rejects.toThrow();
});
it('Anthropic 工具参数落到不存在的块时不应交出空参数调用', async () => {
  const wire =
    begin +
    event('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: 'a', name: 'lookup', input: {} },
    }) +
    event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"key":1}' } }) +
    event('content_block_stop', { index: 0 }) +
    stop('tool_use');
  const { model } = await setup(anthropic, () => sse(wire));
  await expect(chunks(model)).rejects.toThrow('不完整');
});
it('Anthropic 非法负缓存不能抵扣输入或产生负用量', async () => {
  const wire =
    event('message_start', {
      message: {
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: -4, cache_creation_input_tokens: -2 },
      },
    }) +
    block(0, { type: 'text', text: '答' }) +
    event('message_delta', {
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4, cache_read_input_tokens: -4, cache_creation_input_tokens: -2 },
    }) +
    event('message_stop');
  const { model, usages } = await setup(anthropic, () => sse(wire));
  const { usage } = await model.chat(ask);
  expect([usage, usages.map(u => u.inputTokens)]).toEqual([
    { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    [10],
  ]);
});
it('Anthropic 流式调用在首段前中止，按开始帧的输入、缓存和输出记一次账', async () => {
  const wire = event('message_start', {
    message: { role: 'assistant', usage: { input_tokens: 8, output_tokens: 1, cache_read_input_tokens: 2 } },
  });
  const ctrl = new AbortController();
  const reason = new DOMException('停止', 'AbortError');
  const { model, usages } = await setup(anthropic, signal =>
    sse(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(wire));
          signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
          setImmediate(() => ctrl.abort(reason));
        },
      }),
    ),
  );
  await expect(chunks(model, { ...ask, signal: ctrl.signal })).rejects.toBe(reason);
  expect(usages).toMatchObject([{ inputTokens: 10, cachedTokens: 2, outputTokens: 1 }]);
});

function abortOnRetry(app: App, reason: Error) {
  const ctrl = new AbortController();
  app.bind({ events }).events.use.on('session:step', step => {
    if (step.kind === 'llm-retry' && step.status === 'start') ctrl.abort(reason);
  });
  return { ...ask, sessionId: 's', signal: ctrl.signal };
}

it('兼容流只报用量后断线，等待重发时中止仍按这次用量记一次账', async () => {
  const { app, model, sent, usages } = await setup(openai, () =>
    sse(
      new ReadableStream({
        start(c) {
          c.enqueue(
            new TextEncoder().encode('data: {"choices":[],"usage":{"prompt_tokens":14,"completion_tokens":0}}\n\n'),
          );
          setImmediate(() => c.error(new TypeError('terminated')));
        },
      }),
    ),
  );
  const stopped = new DOMException('停止', 'AbortError');
  await expect(chunks(model, abortOnRetry(app, stopped))).rejects.toBe(stopped);
  expect(sent).toHaveLength(1);
  expect(usages).toMatchObject([{ inputTokens: 14, outputTokens: 0 }]);
});

it('Anthropic 消费者在首段后退出也按已报告的用量记账', async () => {
  const { model, usages } = await setup(anthropic, () => sse(begin + block(0, { type: 'text', text: '答' }) + stop()));
  for await (const c of model.chatStream!(ask)) if (c.contentDelta) break;
  expect(usages).toMatchObject([{ inputTokens: 2, outputTokens: 1 }]);
});
it('Anthropic 已收到 401 后读错误正文超时仍按 401 报错且不重试', async () => {
  const provider = await setup(
    anthropic,
    signal =>
      new Response(
        new ReadableStream({
          start(c) {
            signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
          },
        }),
        { status: 401 },
      ),
    undefined,
    undefined,
    0.05,
  );
  await expectUnauthorized(provider);
});
it('非流式 Ollama 明说 done 为 false 不能交出成功的回复', async () => {
  const { model } = await setup(ollama, () => Response.json({ message: { content: '半截' }, done: false }));
  await expect(model.chat(ask)).rejects.toThrow();
});
it('非流式应答的两个计数相加溢出时不交出无穷大的总用量', async () => {
  const { model } = await setup(openai, () =>
    Response.json({
      choices: [{ message: { content: '答' } }],
      usage: { prompt_tokens: 1e308, completion_tokens: 1e308 },
    }),
  );
  const { usage } = await model.chat(ask);
  expect(usage?.totalTokens).not.toBe(Infinity);
});
it('Ollama 音频路径拆完思考后保留缩进和换行', async () => {
  const { model } = await setup(ollama, () =>
    Response.json({
      choices: [{ message: { content: '  <think>想</think>  code\n' } }],
    }),
  );
  const result = await model.chat(withAudio);
  expect([result.reasoningContent, result.content]).toEqual(['想', '    code\n']);
});
it('Anthropic 合并连续同角色消息时，四倍输入耗时不应超过八倍', async () => {
  const { model, sent } = await setup(anthropic, () => sse(begin + block(0, { type: 'text', text: '答' }) + stop()));
  async function run(size: number) {
    const messages = Array.from({ length: size }, () => ({ role: 'user' as const, content: '句' }));
    const start = performance.now();
    await model.chat({ messages });
    const time = performance.now() - start;
    const outgoing = sent.pop()?.messages as { role: string; content: unknown[] }[];
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0].content).toHaveLength(size);
    return time;
  }
  async function fastest(size: number) {
    // 每种规模先预热，再取五次中的最短耗时，减少垃圾回收停顿的影响。
    await run(size);
    let best = Infinity;
    for (let i = 0; i < 5; i++) best = Math.min(best, await run(size));
    return best;
  }
  const small = await fastest(6000);
  expect((await fastest(24000)) / small).toBeLessThanOrEqual(8);
});

it.each([
  { id: ' ', function: { name: 'a', arguments: '{}' } },
  { id: 'a', function: { name: ' ', arguments: '{}' } },
  { id: 'a', function: { name: 'a', arguments: {} } },
  { id: 'a', type: 'other', function: { name: 'a', arguments: '{}' } },
])('兼容应答拒绝畸形工具调用 %j', async tool => {
  const { model } = await setup(openai, () => Response.json({ choices: [{ message: { tool_calls: [tool] } }] }));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});
it.each([
  null,
  [],
  call('b', -1, 'foo', '{}'),
  call('b', 1.5, 'foo', '{}'),
  call('b', 2 ** 53, 'foo', '{}'),
  { index: null },
  { id: 'b' },
  { id: 4 },
  { id: false },
  { function: false },
  { function: { name: 3 } },
  { function: { name: false } },
  { function: { arguments: 1 } },
  { type: 'other' },
])('工具增量不能借前一帧的身份拼入坏字段 %j', async tool => {
  const { model } = await setup(openai, () => sse(prefix + frame({ tool_calls: [tool] }) + end));
  await expect(chunks(model)).rejects.toThrow('不完整');
});
it('兼容端点的整段应答与流式帧把 tool_calls 写成 null 时按没给处理，照常交出正文', async () => {
  const whole = await setup(openai, () =>
    Response.json({ choices: [{ message: { content: '你好', tool_calls: null } }] }),
  );
  expect((await whole.model.chat(ask)).content).toBe('你好');
  const stream = await setup(openai, () => sse(frame({ content: '你好', tool_calls: null }) + end));
  expect((await chunks(stream.model)).map(c => c.contentDelta ?? '').join('')).toBe('你好');
});
it.each([
  { id: '', function: { arguments: '1}' } },
  { id: null, function: { name: null, arguments: '1}' } },
  { id: '', function: { name: '', arguments: '1}' } },
])('兼容流续帧的工具调用把 id 或名字写成空值 %j 时按没给处理，参数照常拼全', async tool => {
  const { model } = await setup(openai, () =>
    sse(prefix + frame({ tool_calls: [{ index: 0, type: 'function', ...tool }] }) + end),
  );
  expect((await chunks(model)).at(-1)?.toolCalls).toEqual([
    { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{"key":1}' } },
  ]);
});
it.each([
  block(0, { type: 'tool_use', id: 'a', name: '', input: {} }),
  block(0, { type: 'tool_use', id: 'a', name: 'a', input: [] }),
  block(0, []),
  block(0, { type: 'text', text: 1 }),
  block(0.5, { type: 'text', text: 'a' }),
  block(-1, { type: 'tool_use', id: 'a', name: 'a', input: {} }),
  block(0, { type: 'tool_use', id: 'a', name: 'a', input: {} }) +
    block(0, { type: 'tool_use', id: 'b', name: 'b', input: {} }),
  event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'a', name: 'a', input: {} } }),
  event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'a', name: 'a', input: {} } }) +
    event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: {} } }) +
    event('content_block_stop', { index: 0 }),
])('Anthropic 拒绝损坏或未闭合的工具块 %#', async wire => {
  const { model } = await setup(anthropic, () => sse(begin + wire + stop('tool_use')));
  await expect(chunks(model)).rejects.toThrow('不完整');
});

it('兼容端点刷新时撤下不在新列表里的模型', async () => {
  const { model, tags, list } = await setup(openai, () => sse(end));
  tags[0] = 'new-model';
  await model.refresh!();
  expect(list().map(m => m.id)).toEqual(tags);
});
for (const plugin of [openai, ollama]) {
  it.each([
    [new TypeError('terminated'), '连接中途断开', 4],
    [new Error('terminated'), 'terminated', 1],
  ] as const)(`${plugin.name} 按传输错误类型决定是否重试 %#`, async (error, text, attempts) => {
    const { app, model, sent } = await setup(plugin, () => {
      throw error;
    });
    const restore = skipRetryWaits(app);
    try {
      await expect(model.chat({ ...ask, sessionId: 's' })).rejects.toThrow(text);
      expect(sent).toHaveLength(attempts);
    } finally {
      restore();
    }
  });
}
it('非流式兼容应答保留完整的工具调用', async () => {
  const tool = { type: 'function', id: 'a', function: { name: 'foo', arguments: '{}' } };
  const { model } = await setup(openai, () => Response.json({ choices: [{ message: { tool_calls: [tool] } }] }));
  expect((await model.chat(ask)).toolCalls).toEqual([tool]);
});
it.each([
  [openai, ask],
  [ollama, ask],
  [ollama, withAudio],
] as const)('消息与工具列表的容器类型必须正确 %#', async (plugin, request) => {
  for (const message of [[], { tool_calls: {} }, { tool_calls: false }]) {
    const { model } = await setup(plugin, () =>
      Response.json(plugin === ollama && request === ask ? { message, done: true } : { choices: [{ message }] }),
    );
    await expect(model.chat(request)).rejects.toThrow('不完整');
  }
});
it('原生工具参数必须是对象', async () => {
  const { model } = await setup(ollama, () =>
    Response.json({ message: { tool_calls: [{ function: { name: 'foo', arguments: '{}' } }] }, done: true }),
  );
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});
it.each([
  { tool_calls: {} },
  { tool_calls: false },
  { tool_calls: [call('a', 0, '   ', '{}')] },
])('兼容流拒绝错误的工具列表或空白工具名 %j', async delta => {
  const { model } = await setup(openai, () => sse(frame(delta) + end));
  await expect(chunks(model)).rejects.toThrow('不完整');
});
const moreInput = (partial_json: string) =>
  event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } }) +
  event('content_block_stop', { index: 0 }) +
  stop('tool_use');
it('空的工具参数增量不产生新的生成进度', async () => {
  const wire =
    begin +
    event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'a', name: 'foo', input: {} } }) +
    moreInput('');
  const { model } = await setup(anthropic, () => sse(wire));
  const result = await chunks(model);
  expect(result.filter(c => c.toolCallProgress)).toEqual([
    expect.objectContaining({ toolCallProgress: { index: 0, name: 'foo', charsAccumulated: 0 } }),
  ]);
  expect(result.at(-1)?.toolCalls?.[0].function.arguments).toBe('');
});

it.each([
  { function: { arguments: '{}' } },
  { id: 'c', function: { name: 'third', arguments: '{}' } },
])('并行调用后省略位次，增量 %j 无法确定归属时拒绝整条流', async delta => {
  const head = frame({ tool_calls: [call('a', 0, 'left', ''), call('b', 1, 'right', '')] });
  const { model } = await setup(openai, () => sse(head + frame({ tool_calls: [delta] }) + end));
  await expect(chunks(model)).rejects.toThrow('不完整');
});

it.each([undefined, 7])('首个增量只给编号，位次为 %j，省略位次时按唯一调用或已知编号续接', async index => {
  const wire =
    frame({ tool_calls: [{ id: 'a', index }, call('a', index, 'left', '{')] }) +
    frame({ tool_calls: [{ function: { name: 'left', arguments: '}' } }, call('b', 2, 'right', '{')] }) +
    frame({ tool_calls: [{ id: 'b', function: { arguments: '}' } }] }) +
    end;
  const { model } = await setup(deepseek, () => sse(wire));
  const out = await chunks(model);
  expect(out.flatMap(c => (c.toolCallProgress ? [c.toolCallProgress.index] : []))).toEqual([0, 0, 1, 1]);
  expect(out.at(-1)?.toolCalls?.map(c => [c.id, c.function.arguments])).toEqual([
    ['a', '{}'],
    ['b', '{}'],
  ]);
});

it('兼容流位次倒序且不连续时，最终调用与进度逐项对应', async () => {
  const { model } = await setup(openai, () =>
    sse(frame({ tool_calls: [call('a', 8, 'first', '{}'), call('b', 3, 'second', '{}')] }) + end),
  );
  const out = await chunks(model);
  expect(out.at(-1)?.toolCalls?.map(c => c.function.name)).toEqual(['first', 'second']);
  expect(out.slice(0, 2)).toMatchObject([
    { toolCallProgress: { index: 0, name: 'first' } },
    { toolCallProgress: { index: 1, name: 'second' } },
  ]);
});

const textBlock = { type: 'text', text: '甲' };
const textStart = begin + block(0, textBlock);
const thinkingBlock = { type: 'thinking', thinking: '想', signature: '' };
it.each([
  [textBlock, 1, { type: 'text_delta', text: '乙' }],
  [textBlock, 0, { type: 'thinking_delta', thinking: '想' }],
  [textBlock, 0, { type: 'signature_delta', signature: '签名' }],
  [textBlock, 0, { type: 'text_delta', text: 1 }],
  [thinkingBlock, 0, { type: 'signature_delta', signature: {} }],
  [thinkingBlock, 0, { type: 'thinking_delta', thinking: 1 }],
  [thinkingBlock, 0, { type: 'text_delta', text: '正文' }],
])('块 %j 拒绝错位或字段损坏的增量 %i %j', async (content_block, index, delta) => {
  const wire =
    begin +
    event('content_block_start', { index: 0, content_block }) +
    event('content_block_delta', { index, delta }) +
    event('content_block_stop', { index: 0 }) +
    stop();
  const { model } = await setup(anthropic, () => sse(wire));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});

it.each([{}, { stop_reason: null }])('结束原因缺失或为空时沿用已报告的值，没有报告过则保留未定状态 %j', async delta => {
  const last = event('message_delta', { delta, usage: { output_tokens: 5 } }) + event('message_stop');
  let wire = begin + last;
  const { model } = await setup(anthropic, () => sse(wire));
  expect((await chunks(model)).at(-1)?.finishReason).toBeUndefined();
  wire = begin + event('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 4 } }) + last;
  expect((await chunks(model)).at(-1)?.finishReason).toBe('length');
});

it('结束原因给出数组时拒绝整份回复及其中的工具调用', async () => {
  const wire =
    begin +
    block(0, { type: 'tool_use', id: 'x', name: 'lookup', input: {} }) +
    event('message_delta', { delta: { stop_reason: ['refusal'] }, usage: { output_tokens: 5 } }) +
    event('message_stop');
  const { model } = await setup(anthropic, () => sse(wire));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});

it.each([
  { content: '好' },
  { content: '<thi' },
  { tool_calls: [{ function: { name: 'lookup', arguments: {} } }] },
])('收到末帧的第一段就停止也按该帧用量记账 %j', async message => {
  const { model, usages } = await setup(ollama, () =>
    Response.json({ done: true, message, prompt_eval_count: 3, eval_count: 5 }),
  );
  for await (const chunk of model.chatStream!(ask)) {
    expect(chunk.contentDelta ?? chunk.toolCallProgress).toBeDefined();
    expect(chunk.usage).toMatchObject({ promptTokens: 3, completionTokens: 5 });
    break;
  }
  expect(usages).toMatchObject([{ inputTokens: 3, outputTokens: 5 }]);
});

it('只报输出用量时不记账，也不向消费方交出空增量', async () => {
  const wire = event('message_start', { message: { role: 'assistant', usage: { output_tokens: 1 } } }) + stop();
  const { model, usages } = await setup(anthropic, () => sse(wire));
  expect(await chunks(model)).toEqual([expect.objectContaining({ done: true })]);
  expect(usages).toEqual([]);
});

it.each(['整段', '流式'])('Anthropic %s收到最终用量后缺少结束帧，调用失败；流式的按最后报告的用量记账', async mode => {
  const wire =
    textStart +
    event('message_delta', { delta: {}, usage: { output_tokens: 3 } }) +
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
  const { model, usages, sent } = await setup(anthropic, () => sse(wire));
  await expect(mode === '整段' ? model.chat(ask) : chunks(model)).rejects.toThrow('不完整');
  expect(sent).toHaveLength(1);
  expect(usages).toMatchObject(mode === '整段' ? [] : [{ inputTokens: 2, outputTokens: 5 }]);
});

it('兼容请求先清理图片地址空白，取不到的网址与空图片都不发出', async () => {
  const { model, sent } = await setup(openai, () => Response.json({ choices: [{ message: { content: '答' } }] }));
  await model.chat({
    messages: [
      { role: 'user', content: '问', images: [' https://example.invalid/p.png ', ' data:image/png;base64,YQ== '] },
    ],
  });
  const body = JSON.stringify(sent[0]);
  expect(body).not.toContain('https://example.invalid/p.png');
  expect(body).toContain('"data:image/png;base64,YQ=="');
  await expect(
    model.chat({
      messages: [{ role: 'user', content: '问', images: [' data:image/png;base64, ', '  '] }],
      requireImages: true,
    }),
  ).rejects.toThrow();
});

it('带用量的兼容帧仍须校验给出的 choices，单独的用量帧保留服务商总数', async () => {
  const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 7 };
  let wire =
    `data: ${JSON.stringify({ choices: { 0: { delta: { tool_calls: [call('a', 0, 'lookup', '{}')] } } }, usage })}\n\n` +
    end;
  const { model } = await setup(openai, () => sse(wire));
  await expect(chunks(model)).rejects.toThrow('不完整');
  for (const choices of [undefined, []]) {
    wire = `data: ${JSON.stringify({ usage, choices })}\n\n${end}`;
    expect((await chunks(model))[0].usage?.totalTokens).toBe(7);
  }
});

it.each([
  [7, 7],
  [4, 5],
  [undefined, 5],
  ['7', 5],
])('兼容应答的总用量为 %s 时交回 %i', async (total_tokens, expected) => {
  const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens };
  const { model } = await setup(openai, () => Response.json({ choices: [{ message: { content: '答' } }], usage }));
  expect((await model.chat(ask)).usage).toEqual({ promptTokens: 2, completionTokens: 3, totalTokens: expected });
});

it('原生工具参数序列化后的长度与最终交出的参数一致', async () => {
  const fn = { name: 'lookup', arguments: { query: '天气' } };
  const { model } = await setup(ollama, () =>
    Response.json({ message: { tool_calls: [{ function: fn }] }, done: true }),
  );
  const result = await chunks(model);
  const args = JSON.stringify(fn.arguments);
  expect(result[0].toolCallProgress).toEqual({ index: 0, name: fn.name, charsAccumulated: args.length });
  expect(result.at(-1)?.toolCalls?.[0].function).toEqual({ name: fn.name, arguments: args });
});

it('并行调用时，空编号不能匹配还没收到编号的调用', async () => {
  const wire =
    frame({ tool_calls: [{ index: 0, function: { name: 'left', arguments: '{' } }, call('b', 1, 'right', '{}')] }) +
    frame({ tool_calls: [{ id: '', function: { arguments: '}' } }] }) +
    frame({ tool_calls: [{ index: 0, id: 'a' }] }) +
    end;
  const { model } = await setup(openai, () => sse(wire));
  await expect(chunks(model)).rejects.toThrow('不完整');
});

it('兼容帧既没有候选也没有用量时拒绝整条流', async () => {
  const { model } = await setup(openai, () => sse(`data: {}\n\n${end}`));
  await expect(chunks(model)).rejects.toThrow('不完整');
});

it.each([[null], [7], ['bad'], [[]]])('兼容应答的首个候选为 %j 时拒绝整段回复和跨帧拼接的工具调用', async bad => {
  const choices = [bad];
  const { model } = await setup(openai, () => Response.json({ choices }));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  const wire = `${prefix}data: ${JSON.stringify({ choices })}\n\n${frame({ tool_calls: [call('a', 0, 'lookup', '1}')] })}${end}`;
  const stream = await setup(deepseek, () => sse(wire));
  await expect(chunks(stream.model)).rejects.toThrow('不完整');
});

it.each([
  [openai, ask],
  [ollama, withAudio],
  [ollama, ask],
] as const)('整段与流式调用都拒绝非字符串结束原因 %#', async (plugin, request) => {
  const message = { content: '半截' };
  const { model } = await setup(plugin, () =>
    Response.json(
      plugin === ollama && request === ask
        ? { message, done: true, done_reason: ['length'] }
        : { choices: [{ message, finish_reason: ['length'] }] },
    ),
  );
  await expect(model.chat(request)).rejects.toThrow('不完整');
  const stream = await setup(plugin, () => {
    if (plugin === openai) return sse(`data: {"choices":[{"finish_reason":0}]}\n\n${end}`);
    if (request === withAudio) return Response.json({ choices: [{ message, finish_reason: { toString: 1 } }] });
    return new Response(nd({ message, done_reason: 0 }) + nd({ done: true }));
  });
  await expect(chunks(stream.model, request)).rejects.toThrow('不完整');
});

it.each([
  [null, 'length'],
  [undefined, 'length'],
  ['stop', 'stop'],
])('Ollama 终帧原因是 %j 时取最后报告的原因 %s', async (done_reason, reason) => {
  const { model } = await setup(ollama, () => new Response(truncatedOllama + nd({ done: true, done_reason })));
  expect((await chunks(model)).at(-1)?.finishReason).toBe(reason);
});

it.each(['true', null, 0])('Ollama 拒绝非布尔的 done 值 %j，不跨过损坏的帧拼接正文', async done => {
  const broken = { message: { content: '甲' }, done };
  const { model } = await setup(ollama, () => Response.json(broken));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  const stream = await setup(ollama, () => new Response(nd(broken) + nd({ message: { content: '乙' }, done: true })));
  await expect(chunks(stream.model)).rejects.toThrow('不完整');
});

const nativeTool = { function: { name: 'lookup', arguments: { q: '天气' } } };
it.each([' ', null, 7, 'a'])('Ollama 拒绝空白、无效或重复的原生工具编号 %j', async id => {
  const first = { message: { tool_calls: [{ ...nativeTool, id: 'a' }] } };
  const last = { message: { tool_calls: [{ ...nativeTool, id }] }, done: true };
  const { model } = await setup(ollama, () =>
    Response.json({ message: { tool_calls: [...first.message.tool_calls, ...last.message.tool_calls] } }),
  );
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  const stream = await setup(ollama, () => new Response(nd(first) + nd(last)));
  await expect(chunks(stream.model)).rejects.toThrow('不完整');
});

it('Ollama 原生调用保留显式编号，只为没给编号的调用分配编号', async () => {
  const message = { tool_calls: [nativeTool, nativeTool, { ...nativeTool, id: 'a' }] };
  const { model } = await setup(ollama, () => Response.json({ message, done: true }));
  for (const result of [await model.chat(ask), (await chunks(model)).at(-1)]) {
    const ids = result?.toolCalls?.map(c => c.id);
    expect(ids).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/), 'a']);
    expect(new Set(ids).size).toBe(3);
  }
});

it('Ollama 的音频回复保留缓存命中与思考用量，并按命中数记账', async () => {
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 8 },
    completion_tokens_details: { reasoning_tokens: 2 },
  };
  const { model, usages } = await setup(ollama, () =>
    Response.json({ choices: [{ message: { content: '答' } }], usage }),
  );
  const expected = {
    promptTokens: 10,
    completionTokens: 4,
    totalTokens: 14,
    cachedPromptTokens: 8,
    reasoningTokens: 2,
  };
  expect((await model.chat(withAudio)).usage).toEqual(expected);
  expect((await chunks(model, withAudio)).at(-1)?.usage).toEqual(expected);
  expect(usages.map(u => u.cachedTokens)).toEqual([8, 8]);
});

for (const [plugin, request] of [
  [openai, ask],
  [deepseek, ask],
  [ollama, ask],
  [ollama, withAudio],
] as const) {
  const label = request === withAudio ? 'Ollama 音频' : plugin.name;
  it.each(['', 0, false, null])(`${label} 应答的 error 为 %j 时按字段值判错，整段应答里的不说成应答流`, async error => {
    const message = { content: '答' };
    const response =
      plugin === ollama && request === ask
        ? { message, done: true, error }
        : { choices: [{ message, delta: message }], error };
    const full = await setup(plugin, () => Response.json(response));
    const stream =
      plugin === ollama ? full : await setup(plugin, () => sse(`data: ${JSON.stringify(response)}\n\n${end}`));
    if (error === false || error === null) {
      expect((await full.model.chat(request)).content).toBe('答');
      expect((await chunks(stream.model, request))[0].contentDelta).toBe('答');
    } else {
      await expect(full.model.chat(request)).rejects.toThrow('在应答里报错');
      // Ollama 带音频的请求走不流式的兼容接口；兼容端点对流式请求回整段 JSON 时同样不是流
      await expect(chunks(stream.model, request)).rejects.toThrow(
        request === withAudio ? '在应答里报错' : '在应答流里报错',
      );
      if (plugin !== ollama) await expect(chunks(full.model, request)).rejects.toThrow('在应答里报错');
    }
  });
}

it.each([
  { ...thinkingBlock, signature: 42 },
  { type: 'redacted_thinking', data: {} },
])('Anthropic 拒绝签名或密文类型损坏的开始块 %j', async bad => {
  const { model } = await setup(anthropic, () => sse(begin + block(0, bad) + stop()));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});

it('Anthropic 拒绝在同一条流中再次开始消息', async () => {
  const wire = textStart + begin + block(1, { type: 'text', text: '乙' }) + stop();
  const { model } = await setup(anthropic, () => sse(wire));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});

const fullInput = event('content_block_start', {
  index: 0,
  content_block: { type: 'tool_use', id: 'a', name: 'lookup', input: { q: '甲' } },
});
it('Anthropic 工具开始块给全参数后拒绝覆盖实参的增量', async () => {
  const { model } = await setup(anthropic, () => sse(begin + fullInput + moreInput('{"q":"乙"}')));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
});
it('Anthropic 工具开始块内的非空参数计入首次进度，空增量不影响参数', async () => {
  const { model } = await setup(anthropic, () => sse(begin + fullInput + moreInput('')));
  const out = await chunks(model);
  const args = out.at(-1)?.toolCalls?.[0].function.arguments;
  expect(args).toBe('{"q":"甲"}');
  expect(out.filter(c => c.toolCallProgress).map(c => c.toolCallProgress?.charsAccumulated)).toEqual([args!.length]);
});

const busy = event('error', { error: { type: 'overloaded_error', message: 'busy' } });
const overloaded = (output: number) =>
  begin + event('message_delta', { delta: {}, usage: { output_tokens: output } }) + busy;
it.each(['整段', '流式'])('等待重发时中止%s调用，保留中止原因；流式的那一次按累计用量记账', async mode => {
  const { app, model, usages, sent } = await setup(anthropic, () => sse(overloaded(9)));
  const reason = new Error('停止');
  const request = abortOnRetry(app, reason);
  await expect(mode === '整段' ? model.chat(request) : chunks(model, request)).rejects.toBe(reason);
  expect(sent).toHaveLength(1);
  expect(usages).toMatchObject(mode === '整段' ? [] : [{ sessionId: 's', inputTokens: 2, outputTokens: 9 }]);
});

it.each(['中止', '退出', '读完'])('拿到用量后%s，按已读到的最新用量记一次账', async action => {
  const { model, usages } = await setup(openai, () =>
    sse(
      'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n' +
        'data: {"choices":[{"delta":{"content":"甲"}}],"usage":{"prompt_tokens":2,"completion_tokens":8}}\n\n' +
        end,
    ),
  );
  const ctrl = new AbortController();
  const stream = model.chatStream!({ ...ask, signal: ctrl.signal })[Symbol.asyncIterator]();
  try {
    expect((await stream.next()).value).toMatchObject({ usage: { completionTokens: 1 } });
    if (action === '中止') {
      ctrl.abort(new Error('停止'));
      await expect(stream.next()).rejects.toBe(ctrl.signal.reason);
    } else if (action === '读完') {
      expect((await stream.next()).value).toMatchObject({ contentDelta: '甲', usage: { completionTokens: 8 } });
      expect((await stream.next()).value.done).toBe(true);
      expect((await stream.next()).done).toBe(true);
    }
  } finally {
    await stream.return?.();
  }
  expect(usages).toMatchObject([{ inputTokens: 2, outputTokens: action === '读完' ? 8 : 1 }]);
});

it('加密思考单独报告起止，文字思考只交出文字', async () => {
  const wire =
    begin +
    block(0, { type: 'redacted_thinking', data: 'opaque' }) +
    block(1, { type: 'thinking', thinking: '思路', signature: 'sig' }) +
    block(2, { type: 'text', text: '回答' }) +
    stop();
  const { model } = await setup(anthropic, () => sse(wire));
  expect((await chunks(model)).slice(0, -1)).toEqual([
    { usage: expect.objectContaining({ completionTokens: 1 }) },
    { hiddenReasoning: 'start' },
    { hiddenReasoning: 'end' },
    { reasoningDelta: '思路' },
    { contentDelta: '回答' },
    { usage: expect.objectContaining({ completionTokens: 4 }) },
  ]);
});

it('收到加密思考开始就退出，仍记录开始帧的用量', async () => {
  const { model, usages } = await setup(anthropic, () =>
    sse(begin + block(0, { type: 'redacted_thinking', data: 'opaque' }) + stop()),
  );
  const stream = model.chatStream!(ask)[Symbol.asyncIterator]();
  expect((await stream.next()).value).toMatchObject({ usage: { completionTokens: 1 } });
  expect((await stream.next()).value).toEqual({ hiddenReasoning: 'start' });
  await stream.return?.();
  expect(usages).toMatchObject([{ inputTokens: 2, outputTokens: 1 }]);
});

it('Anthropic 流只报用量就过载时重试，两次的用量各记一笔', async () => {
  const replies = [overloaded(9), textStart + stop()];
  const { app, model, usages, sent } = await setup(anthropic, () => sse(replies.shift()!));
  const restore = skipRetryWaits(app);
  try {
    const out = await chunks(model, { ...ask, sessionId: 's' });
    expect(out.map(c => c.contentDelta).join('')).toBe('甲');
    expect(out.flatMap(c => (c.usage ? [c.usage.completionTokens] : []))).toEqual([1, 9, 1, 4, 4]);
    expect(sent).toHaveLength(2);
    expect(usages).toMatchObject([
      { inputTokens: 2, outputTokens: 9 },
      { inputTokens: 2, outputTokens: 4 },
    ]);
  } finally {
    restore();
  }
});

it('Anthropic 整段调用重试成功时只按最终回复记一次账', async () => {
  const replies = [textStart + busy, textStart + stop()];
  const { app, model, usages, sent } = await setup(anthropic, () => sse(replies.shift()!));
  const restore = skipRetryWaits(app);
  try {
    expect((await model.chat({ ...ask, sessionId: 's' })).content).toBe('甲');
    expect(sent).toHaveLength(2);
    expect(usages).toMatchObject([{ sessionId: 's', inputTokens: 2, outputTokens: 4 }]);
  } finally {
    restore();
  }
});

it.each(['整段', '流式'])('Anthropic %s调用重试耗尽时交出最后一次的错误；流式的每次各记自己的用量', async mode => {
  let attempt = 0;
  const { app, model, usages } = await setup(anthropic, () => sse(overloaded(++attempt + 5)));
  const restore = skipRetryWaits(app);
  try {
    const request = { ...ask, sessionId: 's' };
    await expect(mode === '整段' ? model.chat(request) : chunks(model, request)).rejects.toThrow('busy');
    expect(attempt).toBe(4);
    expect(usages.map(usage => usage.outputTokens)).toEqual(mode === '整段' ? [] : [6, 7, 8, 9]);
  } finally {
    restore();
  }
});

it('Anthropic 整段调用只收到开始帧的临时用量时，断流不记账', async () => {
  const { model, usages } = await setup(anthropic, () => sse(textStart));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  expect(usages).toEqual([]);
});

it('兼容整段应答拒绝带下标和长度的非数组候选列表', async () => {
  const choices = { 0: { message: { content: '答' } }, length: 1 };
  const { model } = await setup(openai, () => Response.json({ choices }));
  await expect(model.chat(ask)).rejects.toThrow('空的 choices');
});

it('Ollama 整段回复必须有消息，流式终帧给了消息就必须是对象', async () => {
  const { model } = await setup(ollama, () => Response.json({ done: true }));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  const stream = await setup(ollama, () => Response.json({ done: true, message: null }));
  await expect(chunks(stream.model)).rejects.toThrow('不完整');
});

it('Ollama 将空值应答按损坏的数据拒绝', async () => {
  const { model } = await setup(ollama, () => Response.json(null));
  await expect(model.chat(ask)).rejects.toThrow('不完整');
  await expect(chunks(model)).rejects.toThrow('不完整');
});

it('Anthropic 回传工具开始块里的原始参数，保留负零', async () => {
  const start =
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"a","name":"lookup","input":{"n":-0}}}\n\n';
  const { model } = await setup(anthropic, () =>
    sse(begin + start + event('content_block_stop', { index: 0 }) + stop('tool_use')),
  );
  expect((await model.chat(ask)).replay?.data).toMatchObject([{ input: { n: -0 } }]);
});
