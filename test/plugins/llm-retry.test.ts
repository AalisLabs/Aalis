import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Events, events } from '../../packages/api-events/src/index.js';
import type {
  ChatModelRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMModel,
  LLMUsageEvent,
} from '../../packages/api-llm/src/index.js';
import {
  ChatFailureWithUsage,
  DeniedError,
  isDenied,
  isTransient,
  llm,
  metered,
  retrying,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition, services } from '../../packages/core/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import { resolveText, TextError, type TextRef } from '../../packages/schema-i18n/src/index.js';
import type { SessionStepMessage } from '../../packages/schema-message/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { holdStep } from '../helpers/hold-step.js';
import { skipRetryWaits } from '../helpers/retries.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 模型请求的退避重试（api-llm 的 retrying）：服务商把连接没建立或中途断开、按停顿计的时限到了、限速、服务端 5xx 报成
// TransientError（后两种写在 200 应答里的也算），retrying 只认它，失败后最多再发 3 次，前后等 2、4、8 秒；等的时候调用方的 signal
// 中止即以中止原因结束。流式请求只在还没交出带内容的块时重发（只报思考起止的不算），交出之后断了照抛。请求带会话 id 时每次重发报一步
// session:step（kind llm-retry），等的时候开始，这一次有了结果时结束。等待用假时钟推，不真等（服务商那几组经 skipRetryWaits）
// ════════════════════════════════════════════════════════════

const DELAYS = [2_000, 4_000, 8_000];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const text = (source: string): TextRef => ({ i18n: 'test', key: 'k', source });
const cut = (source = '连接断了') => new TransientError(text(source));

type Attempt = { fail?: Error; reply?: ChatResponse; chunks?: ChatStreamChunk[] };

/** 按次给结果的模型：第 n 次调用取第 n 项，用尽后重复最后一项 */
function scripted(attempts: Attempt[]): { model: LLMModel; calls: () => number } {
  let n = 0;
  const next = () => attempts[Math.min(n++, attempts.length - 1)];
  const model: LLMModel = {
    id: 'm',
    providerId: 'p',
    contextLength: 1_000,
    capabilities: [],
    async chat() {
      const attempt = next();
      if (attempt.fail) throw attempt.fail;
      return attempt.reply ?? { content: 'ok' };
    },
    async *chatStream() {
      const attempt = next();
      for (const chunk of attempt.chunks ?? []) yield chunk;
      if (attempt.fail) throw attempt.fail;
    },
  };
  return { model, calls: () => n };
}

function recorder() {
  const steps: SessionStepMessage[] = [];
  const emit = vi.fn(async (name: string, step: SessionStepMessage) => {
    if (name === 'session:step') steps.push(step);
  });
  return { events: { emit: emit as Events['emit'] }, steps };
}

async function outcome<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    value => ({ value }),
    error => ({ error }),
  );
}

function streamOf(model: LLMModel, request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
  if (!model.chatStream) throw new Error('没有 chatStream');
  return model.chatStream(request);
}

async function collect(stream: AsyncIterable<ChatStreamChunk>, into: ChatStreamChunk[]): Promise<void> {
  for await (const chunk of stream) into.push(chunk);
}

const REQUEST: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }] };

it.each(['整段应答', '整段失败', '正文', '流结束'])('调用方在交付%s前中止，只记已报告的用量，不再交付', async mode => {
  const usage = { promptTokens: 2, completionTokens: 3, totalTokens: 5 };
  const ctrl = new AbortController();
  const model: LLMModel = {
    ...scripted([{}]).model,
    async chat() {
      ctrl.abort();
      if (mode === '整段失败') throw new ChatFailureWithUsage(new Error('上游失败'), usage);
      return { content: '回复', usage };
    },
    async *chatStream() {
      yield { usage };
      ctrl.abort();
      if (mode === '正文') yield { contentDelta: '回复' };
    },
  };
  const { events: bus } = recorder();
  const wrapped = metered(retrying(model, bus), bus);
  const request = { ...REQUEST, signal: ctrl.signal };
  const chunks: ChatStreamChunk[] | undefined = mode.startsWith('整段') ? undefined : [];
  const result = await outcome<unknown>(chunks ? collect(streamOf(wrapped, request), chunks) : wrapped.chat(request));
  expect(result.error).toBe(ctrl.signal.reason);
  if (chunks) expect(chunks).toEqual([]);
  expect(vi.mocked(bus.emit).mock.calls).toMatchObject([['llm:usage', { inputTokens: 2, outputTokens: 3 }]]);
});

describe('chat 的重试', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it('瞬时失败一次：等 2 秒重发，交回重发的应答', async () => {
    const { model, calls } = scripted([{ fail: cut() }, { reply: { content: '好' } }]);
    const pending = outcome(retrying(model, recorder().events).chat(REQUEST));

    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ value: { content: '好' } });
    expect(calls()).toBe(2);
  });

  it('一直瞬时失败：再发 3 次，前后等 2、4、8 秒，抛出最后一次的错误', async () => {
    const errors = [cut('一'), cut('二'), cut('三'), cut('四')];
    const { model, calls } = scripted(errors.map(fail => ({ fail })));
    const pending = outcome(retrying(model, recorder().events).chat(REQUEST));

    for (const [i, delay] of DELAYS.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls(), `第 ${i + 1} 次重发之前`).toBe(i + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect((await pending).error).toBe(errors[3]);
    expect(calls()).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { kind: '给人看的错误', error: new TextError(text('密钥无效')) },
    { kind: '普通错误', error: new Error('别的') },
  ])('$kind 不重试', async ({ error }) => {
    const { model, calls } = scripted([{ fail: error }]);

    expect((await outcome(retrying(model, recorder().events).chat(REQUEST))).error).toBe(error);
    expect(calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('等的时候调用方中止：立刻以中止原因结束，不再重发', async () => {
    const { model, calls } = scripted([{ fail: cut() }]);
    const controller = new AbortController();
    const pending = outcome(retrying(model, recorder().events).chat({ ...REQUEST, signal: controller.signal }));

    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    expect((await pending).error).toBe(controller.signal.reason);
    expect(calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['整段', '流式'])('等待结束但%s请求尚未重发时中止，仍只记上次用量', async mode => {
    const usage = { promptTokens: 2, completionTokens: 3, totalTokens: 5 };
    const { model, calls } = scripted([
      { fail: mode === '整段' ? new ChatFailureWithUsage(cut(), usage) : cut(), chunks: [{ usage }] },
      {},
    ]);
    const { events: bus } = recorder();
    const wrapped = metered(retrying(model, bus), bus);
    const ctrl = new AbortController();
    const request = { ...REQUEST, signal: ctrl.signal };
    const pending = outcome<unknown>(mode === '整段' ? wrapped.chat(request) : drain(streamOf(wrapped, request)));
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(2_000);
    await Promise.resolve();
    ctrl.abort(new Error('停止'));
    expect((await pending).error).toBe(ctrl.signal.reason);
    expect(calls()).toBe(1);
    expect(vi.mocked(bus.emit).mock.calls).toMatchObject([['llm:usage', { inputTokens: 2, outputTokens: 3 }]]);
  });

  it.each([
    '整段',
    '流式',
  ])('%s：等的时候服务商停用：当场以上一次的错误结束，不再重发，上一次的用量照记', async mode => {
    const usage = { promptTokens: 2, completionTokens: 3, totalTokens: 5 };
    const failure = cut();
    const { model, calls } = scripted([
      { fail: mode === '整段' ? new ChatFailureWithUsage(failure, usage) : failure, chunks: [{ usage }] },
      {},
    ]);
    const { events: bus, steps } = recorder();
    const provider = new AbortController();
    const wrapped = metered(retrying(model, bus, provider.signal), bus);
    const request = { ...REQUEST, sessionId: 's1', signal: new AbortController().signal };
    const pending = outcome<unknown>(mode === '整段' ? wrapped.chat(request) : drain(streamOf(wrapped, request)));
    await vi.advanceTimersByTimeAsync(500);
    provider.abort();
    expect((await pending).error).toBe(failure);
    expect([calls(), vi.getTimerCount()]).toEqual([1, 0]);
    expect(steps.map(step => step.status)).toEqual(['start', 'error']);
    expect(vi.mocked(bus.emit).mock.calls.filter(([name]) => name === 'llm:usage')).toMatchObject([
      ['llm:usage', { inputTokens: 2, outputTokens: 3 }],
    ]);
  });

  it('失败交回之前调用方已中止：不等，以中止原因结束', async () => {
    const controller = new AbortController();
    let calls = 0;
    const model: LLMModel = {
      ...scripted([{}]).model,
      async chat() {
        calls++;
        controller.abort();
        throw cut();
      },
    };

    const { error } = await outcome(retrying(model, recorder().events).chat({ ...REQUEST, signal: controller.signal }));
    expect(error).toBe(controller.signal.reason);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('chatStream 的重试', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it('还没交出任何一块时瞬时失败：重发，调用方只拿到重发那一次的块', async () => {
    const { model, calls } = scripted([{ fail: cut() }, { chunks: [{ contentDelta: '好' }, { done: true }] }]);
    const chunks: ChatStreamChunk[] = [];
    const pending = outcome(collect(streamOf(retrying(model, recorder().events), REQUEST), chunks));

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toEqual({ value: undefined });
    expect(chunks).toEqual([{ contentDelta: '好' }, { done: true }]);
    expect(calls()).toBe(2);
  });

  it('重发成功但没有用量时，丢弃前一次的用量', async () => {
    const usage = { promptTokens: 2, completionTokens: 1, totalTokens: 3 };
    const { model } = scripted([
      { chunks: [{ usage }, { hiddenReasoning: 'start' }], fail: cut() },
      { chunks: [{ contentDelta: '好' }, { done: true }] },
    ]);
    const chunks: ChatStreamChunk[] = [];
    const { events: bus } = recorder();
    const pending = outcome(collect(streamOf(metered(retrying(model, bus), bus), REQUEST), chunks));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toEqual({ value: undefined });
    expect(chunks).toEqual([{ hiddenReasoning: 'start' }, { contentDelta: '好' }, { done: true }]);
    expect(bus.emit).not.toHaveBeenCalled();
  });

  it.each([undefined, new Error('上游失败')])('只交出用量后中止，中止原因优先于结束或失败 %#', async fail => {
    const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
    const { model } = scripted([{ chunks: [{ usage }], fail }]);
    const ctrl = new AbortController();
    const stream = streamOf(retrying(model, recorder().events), { ...REQUEST, signal: ctrl.signal })[
      Symbol.asyncIterator
    ]();
    expect((await stream.next()).value).toEqual({ usage });
    ctrl.abort(new Error('停止'));
    await expect(stream.next()).rejects.toBe(ctrl.signal.reason);
  });

  it('收到正文就中止，不再向上游请求下一块', async () => {
    const more = vi.fn();
    const { model } = scripted([{}]);
    model.chatStream = async function* () {
      yield { contentDelta: '答' };
      more();
    };
    const ctrl = new AbortController();
    const stream = streamOf(retrying(model, recorder().events), { ...REQUEST, signal: ctrl.signal })[
      Symbol.asyncIterator
    ]();
    await stream.next();
    ctrl.abort();
    await expect(stream.next()).rejects.toBe(ctrl.signal.reason);
    expect(more).not.toHaveBeenCalled();
  });

  it('已收到正文，等下一块时中止，调用方拿到自己的中止原因', async () => {
    const ctrl = new AbortController();
    const { model } = scripted([{}]);
    model.chatStream = async function* () {
      yield { contentDelta: '答' };
      ctrl.abort();
      throw new Error('上游断开');
    };
    const wrapped = retrying(model, recorder().events);
    const pending = drain(streamOf(wrapped, { ...REQUEST, signal: ctrl.signal }));
    await expect(pending).rejects.toSatisfy(error => error === ctrl.signal.reason);
  });

  it('已交出正文后，重试层直接转交后续块，不再读取结束标记', async () => {
    const readDone = vi.fn(() => true);
    const end = Object.defineProperty({}, 'done', { get: readDone });
    const { model } = scripted([{ chunks: [{ contentDelta: '答' }, end] }]);
    const chunks: ChatStreamChunk[] = [];
    await collect(streamOf(retrying(model, recorder().events), REQUEST), chunks);
    expect(chunks[1]).toBe(end);
    expect(readDone).not.toHaveBeenCalled();
  });

  it.each<ChatStreamChunk>([
    { contentDelta: '半' },
    { reasoningDelta: '想' },
    { toolCallProgress: { index: 0, name: 'lookup', charsAccumulated: 1 } },
    { toolCalls: [{ id: 'a', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
  ])('交出带内容的块 %j 之后瞬时失败，不重发并保留错误', async chunk => {
    const error = cut();
    const { model, calls } = scripted([{ chunks: [chunk], fail: error }, { chunks: [{ done: true }] }]);
    const chunks: ChatStreamChunk[] = [];
    const pending = outcome(collect(streamOf(retrying(model, recorder().events), REQUEST), chunks));
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).error).toBe(error);
    expect(chunks).toEqual([chunk]);
    expect(calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { tail: [] },
    { tail: [{ contentDelta: '答' }, { done: true }] },
  ])('开头连续报告用量时只交出一次最新累计值，后续块为 $tail', async ({ tail }) => {
    const first = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    const last = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
    const { model } = scripted([{ chunks: [{ usage: first }, { usage: last }, ...tail] }]);
    const chunks: ChatStreamChunk[] = [];
    await collect(streamOf(retrying(model, recorder().events), REQUEST), chunks);
    expect(chunks).toEqual([{ usage: last }, ...tail]);
  });

  it('只交出不给文字的思考的开始之后瞬时失败：照样重发，调用方先后拿到两次交出的块', async () => {
    const start: ChatStreamChunk = { hiddenReasoning: 'start' };
    const { model, calls } = scripted([
      { chunks: [start], fail: cut() },
      { chunks: [start, { hiddenReasoning: 'end' }, { contentDelta: '好' }, { done: true }] },
    ]);
    const chunks: ChatStreamChunk[] = [];
    const pending = outcome(collect(streamOf(retrying(model, recorder().events), REQUEST), chunks));

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toEqual({ value: undefined });
    expect(chunks).toEqual([start, start, { hiddenReasoning: 'end' }, { contentDelta: '好' }, { done: true }]);
    expect(calls()).toBe(2);
  });

  it('等的时候调用方中止：立刻以中止原因结束', async () => {
    const { model, calls } = scripted([{ fail: cut() }]);
    const controller = new AbortController();
    const wrapped = retrying(model, recorder().events);
    const chunks: ChatStreamChunk[] = [];
    const pending = outcome(collect(streamOf(wrapped, { ...REQUEST, signal: controller.signal }), chunks));

    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    expect((await pending).error).toBe(controller.signal.reason);
    expect(calls()).toBe(1);
    expect(chunks).toEqual([]);
  });

  it('模型没有 chatStream 时包上之后也没有', () => {
    const { model } = scripted([{}]);
    expect(retrying({ ...model, chatStream: undefined }, recorder().events).chatStream).toBeUndefined();
  });
});

describe('重发时的思考档位', () => {
  const levels = (...ids: string[]) => ({
    levels: ids.map(id => ({ id, label: id })),
    default: ids[0],
    background: ids[0],
  });

  it.each(['chat', 'chatStream'] as const)('%s：等的时候模型换了档位表，没有原来那一档的不带，有的照带', async way => {
    vi.useFakeTimers();
    for (const [now, expected] of [
      [levels('low'), ['high', undefined]],
      [levels('low', 'high'), ['high', 'high']],
      [undefined, ['high', undefined]],
    ] as const) {
      const asked: (string | undefined)[] = [];
      const answer = (request: ChatModelRequest) => {
        asked.push(request.think);
        if (asked.length > 1) return;
        model.thinking = now;
        throw cut();
      };
      const model: { -readonly [K in keyof LLMModel]: LLMModel[K] } = {
        ...scripted([]).model,
        thinking: levels('low', 'high'),
        chat: async request => {
          answer(request);
          return { content: '好' };
        },
        async *chatStream(request) {
          answer(request);
          yield { contentDelta: '好', done: true };
        },
      };
      const wrapped = retrying(model, { emit: async () => {} } as never);
      const request: ChatModelRequest = { messages: [], think: 'high' };
      const run =
        way === 'chat'
          ? wrapped.chat(request)
          : (async () => {
              for await (const _ of wrapped.chatStream!(request)) {
              }
            })();
      await vi.advanceTimersByTimeAsync(DELAYS[0]);
      await run;
      expect(asked).toEqual(expected);
    }
  });
});

describe('重试的进度：带会话 id 时每次重发报一步', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it.each(['中止', '流式成功'])('开始派发受阻时先交付%s结果，结束事件等开始派发完', async mode => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    provideEvents(app);
    const bus = app.bind({ events }).events.use;
    const gate = holdStep();
    const order: string[] = [];
    bus.on('session:step', step => (step.status === 'start' ? gate.wait() : undefined));
    bus.on('session:step', step => void order.push(step.status));
    const { model } = scripted([{ fail: cut() }, { chunks: [{ contentDelta: '答' }] }]);
    const wrapped = retrying(model, bus);
    const ctrl = new AbortController();
    const request = { ...REQUEST, sessionId: 's', signal: ctrl.signal };
    const chunks: ChatStreamChunk[] = [];
    const work = outcome<unknown>(
      mode === '中止' ? wrapped.chat(request) : collect(streamOf(wrapped, request), chunks),
    );
    await gate.entered;
    if (mode === '中止') ctrl.abort();
    await vi.advanceTimersByTimeAsync(2000);
    try {
      if (mode === '中止') expect((await work).error).toBe(ctrl.signal.reason);
      else expect(chunks).toEqual([{ contentDelta: '答' }]);
      expect(order).toEqual([]);
    } finally {
      gate.release();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['start', mode === '中止' ? 'error' : 'done']);
  });

  it('重发成功：一步开始、一步结束（done），同一个 stepId，kind 为 llm-retry', async () => {
    const { model } = scripted([{ fail: cut() }, { reply: { content: '好' } }]);
    const { events, steps } = recorder();
    const pending = retrying(model, events).chat({ ...REQUEST, sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(steps.map(({ sessionId, kind, status }) => ({ sessionId, kind, status }))).toEqual([
      { sessionId: 's1', kind: 'llm-retry', status: 'start' },
      { sessionId: 's1', kind: 'llm-retry', status: 'done' },
    ]);
    expect(steps[0].stepId).toBe(steps[1].stepId);
    expect(steps[0].text).toMatchObject({ i18n: '@aalis/api-llm', params: { seconds: 2, n: 1 } });
  });

  it('限速之后重发成功：两句都只说请求与重试，不说连接断过', async () => {
    const { model } = scripted([{ fail: cut('限速') }, { reply: { content: '好' } }]);
    const { events, steps } = recorder();
    const pending = retrying(model, events).chat({ ...REQUEST, sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    const said = (language: string) => steps.map(({ text }) => resolveText(text as TextRef, [language]));
    expect(said('zh-CN')).toEqual(['模型请求没成，2 秒后第 1 次重试', '重试成功']);
    expect(said('en')).toEqual(['The model request failed; retry 1 in 2 s', 'Retry succeeded']);
  });

  it('一直失败：三步，各自开始后以 error 结束，等的秒数与次数逐步写', async () => {
    const { model } = scripted([{ fail: cut() }]);
    const { events, steps } = recorder();
    const pending = outcome(retrying(model, events).chat({ ...REQUEST, sessionId: 's1' }));
    for (const delay of DELAYS) await vi.advanceTimersByTimeAsync(delay);
    await pending;

    expect(steps.map(step => step.status)).toEqual(['start', 'error', 'start', 'error', 'start', 'error']);
    expect(new Set(steps.map(step => step.stepId)).size).toBe(3);
    expect(steps.filter(step => step.status === 'start').map(step => step.text)).toMatchObject([
      { params: { seconds: 2, n: 1 } },
      { params: { seconds: 4, n: 2 } },
      { params: { seconds: 8, n: 3 } },
    ]);
  });

  it('流式重发交出第一块时这一步结束（done），之后的块不再报', async () => {
    const { model } = scripted([{ fail: cut() }, { chunks: [{ contentDelta: '好' }, { contentDelta: '的' }] }]);
    const { events, steps } = recorder();
    const iterator = streamOf(retrying(model, events), { ...REQUEST, sessionId: 's1' })[Symbol.asyncIterator]();
    const first = iterator.next();
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    expect(steps.map(step => step.status)).toEqual(['start', 'done']);

    while (!(await iterator.next()).done) {
      /* 读完 */
    }
    expect(steps.map(step => step.status)).toEqual(['start', 'done']);
  });

  it('流式一直失败：三步，各自开始后以 error 结束', async () => {
    const { model } = scripted([{ fail: cut() }]);
    const { events, steps } = recorder();
    const pending = outcome(collect(streamOf(retrying(model, events), { ...REQUEST, sessionId: 's1' }), []));
    for (const delay of DELAYS) await vi.advanceTimersByTimeAsync(delay);
    await pending;

    expect(steps.map(step => step.status)).toEqual(['start', 'error', 'start', 'error', 'start', 'error']);
  });

  it('流式重发一块也没交就正常结束：这一步同样以 done 结束', async () => {
    const { model } = scripted([{ fail: cut() }, { chunks: [] }]);
    const { events, steps } = recorder();
    const pending = collect(streamOf(retrying(model, events), { ...REQUEST, sessionId: 's1' }), []);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(steps.map(step => step.status)).toEqual(['start', 'done']);
  });

  it('等的时候中止：这一步以 error 结束', async () => {
    const { model } = scripted([{ fail: cut() }]);
    const { events, steps } = recorder();
    const controller = new AbortController();
    const pending = outcome(retrying(model, events).chat({ ...REQUEST, sessionId: 's1', signal: controller.signal }));
    controller.abort();
    await pending;

    expect(steps.map(step => step.status)).toEqual(['start', 'error']);
  });

  it('不带会话 id：不报', async () => {
    const { model } = scripted([{ fail: cut() }, { reply: { content: '好' } }]);
    const { events, steps } = recorder();
    const pending = retrying(model, events).chat(REQUEST);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(steps).toEqual([]);
  });
});

describe.each([
  { name: 'TransientError', Failure: TransientError, judge: isTransient, Other: DeniedError },
  { name: 'DeniedError', Failure: DeniedError, judge: isDenied, Other: TransientError },
])('$name 按名字认', ({ name, Failure, judge, Other }) => {
  it.each([
    { kind: '这个类', error: new Failure(text('x')), is: true },
    { kind: '另一份包里同名的类', error: Object.assign(new Error('x'), { name }), is: true },
    { kind: '并列的那一种', error: new Other(text('x')), is: false },
    { kind: 'TextError', error: new TextError(text('x')), is: false },
    { kind: '普通错误', error: new Error('x'), is: false },
    { kind: '不是错误', error: { name }, is: false },
  ])('$kind', ({ error, is }) => {
    expect(judge(error)).toBe(is);
  });

  it('是给人看的错误，消息是原文', () => {
    const error = new Failure(text('连接断了'));
    expect(error).toBeInstanceOf(TextError);
    expect(error.message).toBe('连接断了');
  });
});

// ---- 三个服务商：哪些失败报成 TransientError，登记的模型套上了 retrying ----

type Reply = () => Response | Promise<Response>;

function stubFetch(): { reply: Reply; calls: () => number } {
  let calls = 0;
  const state = {
    reply: (() => Response.json({})) as Reply,
    calls: () => calls,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
      if (u.endsWith('/api/tags')) return Response.json({ models: [{ name: 'm' }] });
      if (u.endsWith('/models')) return Response.json({ data: [{ id: 'm' }] });
      calls++;
      return state.reply();
    }),
  );
  return state;
}

const apps: App[] = [];
const restore: Array<() => void> = [];
afterEach(async () => {
  for (const undo of restore.splice(0)) undo();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

async function start(plugin: PluginDefinition, config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(plugin, config);
  const bound = app.bind({ services, events });
  const steps: SessionStepMessage[] = [];
  const usages: LLMUsageEvent[] = [];
  bound.events.use.on('session:step', step => void steps.push(step));
  bound.events.use.on('llm:usage', usage => void usages.push(usage));
  const handle = bound.services.use.all(llm)[0]?.instance;
  if (!handle) throw new Error(`${plugin.name} 未登记模型`);
  restore.push(skipRetryWaits(app));
  return { app, handle, steps, usages };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream) {
    /* 读完即可 */
  }
}

const SESSION_REQUEST: ChatModelRequest = { ...REQUEST, sessionId: 's1' };
const CALLS: Array<{ via: string; run: (h: LLMModel) => Promise<unknown> }> = [
  { via: 'chat', run: h => h.chat(SESSION_REQUEST) },
  { via: 'chatStream', run: h => drain(streamOf(h, SESSION_REQUEST)) },
];
/** Ollama 带音频的请求另走一条路径 */
const AUDIO = {
  via: '音频',
  run: (h: LLMModel) =>
    h.chat({
      ...SESSION_REQUEST,
      messages: [{ role: 'user', content: '听听', audios: ['data:audio/wav;base64,AAAA'] }],
    }),
};
const PROVIDERS = [
  { name: 'llm-ollama', plugin: llmOllama, config: { baseUrl: 'http://127.0.0.1:11434', timeout: 30 } },
  {
    name: 'llm-openai',
    plugin: llmOpenai,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1', timeout: 30, thinkingLevels: '' },
  },
  {
    name: 'llm-deepseek',
    plugin: deepseek,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid', timeout: 30, thinkingLevels: '' },
  },
].flatMap(provider => CALLS.map(call => ({ ...provider, call, via: call.via })));
/** 加上 Ollama 的音频路径 */
const ALL_PATHS = [...PROVIDERS, { ...PROVIDERS[0], call: AUDIO, via: AUDIO.via }];

/** OpenAI 兼容的两家，各走 chat 与 chatStream */
const COMPAT = PROVIDERS.filter(c => c.name !== 'llm-ollama');
/** 应答头已是 200、错误写在应答里：chat 的整段正文，或 chatStream 的一帧 */
const inBand = (via: string, error: unknown) =>
  via === 'chat' ? Response.json({ error }) : new Response(`data: ${JSON.stringify({ error, choices: [] })}\n\n`);

/** 应答头已是 200、照常收尾，第一个候选里是 text 与 choice 写的几项：chat 的整段正文，或 chatStream 的一帧 */
const inChoice = (via: string, text: string, choice: object) =>
  via === 'chat'
    ? Response.json({ choices: [{ message: { content: text }, ...choice }] })
    : new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text }, ...choice }] })}\n\ndata: [DONE]\n\n`,
      );

/** 读应答体时出错，出错之前一块也没给 */
const brokenBody = (err: unknown) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.error(err);
      },
    }),
  );

describe('服务商：瞬时的失败报成 TransientError，经登记的模型重试', () => {
  it.each(
    ALL_PATHS.flatMap(c =>
      [
        {
          kind: '连不上',
          reply: (): Response => {
            throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
          },
        },
        {
          kind: '超时',
          reply: (): Response => {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          },
        },
        { kind: '读应答体时连接断开', reply: () => brokenBody(new TypeError('terminated')) },
        { kind: '429', reply: () => Response.json({ error: { message: 'slow down' } }, { status: 429 }) },
        { kind: '500', reply: () => Response.json({ error: { message: 'down' } }, { status: 500 }) },
        { kind: '503', reply: () => Response.json({ error: { message: 'down' } }, { status: 503 }) },
        {
          kind: '503，中转站此刻没有可用的渠道（code 写作 model_not_found）',
          reply: () => Response.json({ error: { message: 'down', code: 'model_not_found' } }, { status: 503 }),
        },
      ].map(failure => ({ ...c, ...failure })),
    ),
  )('$name / $via / $kind：共发 4 次，抛出 TransientError', async ({ plugin, config, call, reply }) => {
    const state = stubFetch();
    state.reply = reply;
    const { handle, steps } = await start(plugin, config);

    const { error } = await outcome(call.run(handle));
    expect(isTransient(error), String(error)).toBe(true);
    expect(state.calls()).toBe(4);
    const waits = steps.filter(step => step.status === 'start').map(step => (step.text as TextRef).params?.seconds);
    expect(waits).toEqual([2, 4, 8]);
  });

  it.each([
    ...PROVIDERS.filter(c => c.via === 'chat'),
    {
      name: 'llm-anthropic',
      plugin: anthropic,
      config: { apiKey: 'k', baseUrl: 'https://gw.invalid', models: 'm', timeout: 30 },
      call: CALLS[0],
    },
  ])('$name：等着重发时插件停用，当场以上一次的 TransientError 结束，不再发', async ({ plugin, config, call }) => {
    const state = stubFetch();
    const { app, handle } = await start(plugin, config);
    state.reply = () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    };
    const before = state.calls();
    app.bind({ events }).events.use.on('session:step', ({ status }) => {
      if (status === 'start') void app.plugins.disable(plugin.name);
    });
    expect(isTransient((await outcome(call.run(handle))).error)).toBe(true);
    expect(state.calls() - before).toBe(1);
  });

  it.each(
    ALL_PATHS.flatMap(c =>
      [400, 401, 402, 403, 404, 405, 413].map(status => ({
        ...c,
        kind: String(status),
        denied: status > 400 && status < 405,
        reply: () => Response.json({ error: { message: 'no' } }, { status }),
      })),
    ),
  )('$name / $via / $kind：不重试，明说不给用的报 DeniedError', async ({ plugin, config, call, reply, denied }) => {
    const state = stubFetch();
    state.reply = reply;
    const { handle, steps } = await start(plugin, config);

    const { error } = await outcome(call.run(handle));
    expect(error).toBeInstanceOf(Error);
    expect(isTransient(error)).toBe(false);
    expect(isDenied(error)).toBe(denied);
    expect(state.calls()).toBe(1);
    expect(steps).toEqual([]);
  });

  it.each(COMPAT)('$name / $via / 应答头已是 200、错误写在应答里的限速：与 429 状态码一样，共发 4 次', async c => {
    const state = stubFetch();
    state.reply = () => inBand(c.via, { code: 429, message: 'Rate limit exceeded' });
    const { handle } = await start(c.plugin, c.config);

    const { error } = await outcome(c.call.run(handle));
    expect(isTransient(error), String(error)).toBe(true);
    expect(String(error)).toContain('上游说明：Rate limit exceeded');
    expect(state.calls()).toBe(4);
  });

  it.each(
    [
      { error: { code: 500 }, calls: 4 },
      { error: { code: 599 }, calls: 4 },
      { error: { code: '503' }, calls: 4 },
      { error: { code: 'rate_limit_exceeded', type: 'requests' }, calls: 4 },
      { error: { code: 'slow_down' }, calls: 4 },
      { error: { code: 'server_is_overloaded' }, calls: 4 },
      { error: { code: null, type: 'rate_limit_error' }, calls: 4 },
      { error: { code: null, type: 'server_error' }, calls: 4 },
      { error: { code: null, type: 'service_unavailable_error' }, calls: 4 },
      { error: { code: 402 }, calls: 1, denied: true },
      { error: { code: '404' }, calls: 1, denied: true },
      { error: { code: 400 }, calls: 1 },
      { error: { code: 499 }, calls: 1 },
      { error: { code: '1113' }, calls: 1 },
      { error: { code: 'model_not_found', type: 'invalid_request_error' }, calls: 1, denied: true },
      { error: { code: 'invalid_api_key', type: 'invalid_request_error' }, calls: 1, denied: true },
      { error: 'rate_limit_exceeded', calls: 1 },
    ].map(c => ({ ...c, wrote: JSON.stringify(c.error) })),
  )('应答流里的 $wrote：共发 $calls 次', async ({ error, calls, denied = false }) => {
    const [, { plugin, config, call }] = COMPAT;
    const state = stubFetch();
    state.reply = () => inBand(call.via, error);
    const { handle } = await start(plugin, config);

    const { error: thrown } = await outcome(call.run(handle));
    expect(isTransient(thrown)).toBe(calls > 1);
    expect(isDenied(thrown)).toBe(denied);
    expect(state.calls()).toBe(calls);
  });

  it.each(COMPAT)('$name / $via / 429 写明是额度用完：当场报状态码与上游说明，不等不重发', async c => {
    const state = stubFetch();
    const error = {
      message: 'You exceeded your current quota',
      type: 'insufficient_quota',
      code: 'insufficient_quota',
    };
    state.reply = () => Response.json({ error }, { status: 429 });
    const { handle, steps } = await start(c.plugin, c.config);

    const { error: thrown } = await outcome(c.call.run(handle));
    expect(isDenied(thrown)).toBe(true);
    expect(String(thrown)).toContain('(429)');
    expect(String(thrown)).toContain('上游说明：You exceeded your current quota');
    expect(state.calls()).toBe(1);
    expect(steps).toEqual([]);
  });

  it.each(
    [
      { type: 'insufficient_quota' },
      { code: 'credit_balance_exhausted' },
      { code: 'project_spend_limit_exceeded' },
      { code: 'api_key_spend_limit_exceeded' },
      { code: 'organization_spend_limit_exceeded' },
      { code: 'organization_usage_limit_exceeded' },
      { code: 'billing_not_active', type: 'billing_not_active' },
    ].map(error => ({ error, wrote: JSON.stringify(error) })),
  )('额度用完的 $wrote：按 429 报的、写在应答流里的都只发一次', async ({ error }) => {
    const [, { plugin, config, call }] = COMPAT;
    const state = stubFetch();
    const { handle } = await start(plugin, config);
    const replies = [
      () => Response.json({ error }, { status: 429 }),
      () => inBand(call.via, { ...error, type: error.type ?? 'rate_limit_error' }),
    ];
    for (const [i, reply] of replies.entries()) {
      state.reply = reply;
      expect(isDenied((await outcome(call.run(handle))).error)).toBe(true);
      expect(state.calls()).toBe(i + 1);
    }
  });

  it.each(
    COMPAT.flatMap(c =>
      [
        {
          kind: '限速',
          choice: { error: { code: 429, message: '太快了' }, finish_reason: 'error' },
          calls: 4,
          says: '上游说明：太快了',
        },
        {
          kind: '服务端出错',
          choice: { error: { code: 502, message: '上游断了' }, finish_reason: 'stop' },
          calls: 4,
          says: '上游说明：上游断了',
        },
        {
          kind: '额度用完',
          choice: { error: { code: 429, type: 'insufficient_quota', message: '没额度了' }, finish_reason: 'error' },
          calls: 1,
          says: '上游说明：没额度了',
        },
        {
          kind: '错误没有说明，结束原因写 error',
          choice: { error: { code: 500 }, finish_reason: 'error' },
          calls: 4,
          says: '详情见日志',
        },
        ...Object.entries({
          error: '服务商没说原因',
          network_error: '服务商没说原因',
          insufficient_system_resource: '服务商的推理资源不足',
          aborted: '生成被服务商打断',
          abort: '生成被服务商打断',
        }).map(([finish_reason, why]) => ({
          kind: `没有 error 对象，结束原因写 ${finish_reason}`,
          choice: { error: null, finish_reason },
          calls: 4,
          says: why,
        })),
      ].map(reply => ({ ...c, ...reply })),
    ),
  )('$name / $via / 应答头已是 200、错误写在第一个候选里 / $kind：报错，共发 $calls 次', async c => {
    const state = stubFetch();
    state.reply = () => inChoice(c.via, '', c.choice);
    const { handle } = await start(c.plugin, c.config);

    const { error } = await outcome(c.call.run(handle));
    expect(String(error)).toContain(c.says);
    expect(isTransient(error)).toBe(c.calls > 1);
    expect(state.calls()).toBe(c.calls);
  });

  it.each(COMPAT)('$name / $via / 第一个候选的 error 是 null 或 false：没有报错，照常交回', async c => {
    const state = stubFetch();
    const { handle } = await start(c.plugin, c.config);
    for (const error of [null, false]) {
      state.reply = () => inChoice(c.via, '好', { error, finish_reason: 'stop' });
      expect((await outcome(c.call.run(handle))).error).toBeUndefined();
    }
    expect(state.calls()).toBe(2);
  });

  it.each(
    COMPAT.filter(c => c.via === 'chatStream'),
  )('$name / 流式交出半句之后第一个候选才报错：半句照交，不重发，抛出带上游说明的 TransientError，不当说完了', async ({
    plugin,
    config,
  }) => {
    const state = stubFetch();
    const half = `data: ${JSON.stringify({ choices: [{ delta: { content: '半句' } }] })}\n\n`;
    const failed = inChoice('chatStream', '', {
      error: { code: 502, message: '上游断了' },
      finish_reason: 'error',
    });
    const body = half + (await failed.text());
    state.reply = () => new Response(body);
    const { handle } = await start(plugin, config);

    const chunks: ChatStreamChunk[] = [];
    const { error } = await outcome(collect(streamOf(handle, SESSION_REQUEST), chunks));
    expect(chunks).toEqual([{ contentDelta: '半句' }]);
    expect(isTransient(error), String(error)).toBe(true);
    expect(String(error)).toContain('上游说明：上游断了');
    expect(state.calls()).toBe(1);
  });

  describe('报错的应答带着用量：照常记账，重发掉的几次不记', () => {
    const BROKEN = [
      ['最外层的 error', { error: { code: 502 } }],
      ['第一个候选的 error', { choices: [{ error: { code: 502 }, finish_reason: 'error' }] }],
      ['结束原因写半路断开', { choices: [{ finish_reason: 'aborted' }] }],
    ] as const;
    /** 第 n 次应答的用量，输入 token 是 1000 + n */
    const usageOf = (n: number) => ({ prompt_tokens: 1000 + n, completion_tokens: 500, total_tokens: 1500 + n });
    const sse = (...frames: object[]) =>
      new Response(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`);
    const half = { choices: [{ delta: { content: '半句' } }] };

    it.each(
      COMPAT.flatMap(c => BROKEN.map(([kind, broken]) => ({ ...c, kind, broken }))),
    )('$name / $via / $kind：四次都带用量，只记最后一次的，抛出的仍是给人看的错误', async c => {
      const state = stubFetch();
      state.reply = () => {
        const reply = { ...c.broken, usage: usageOf(state.calls()) };
        return c.via === 'chat' ? Response.json(reply) : sse(reply);
      };
      const { handle, usages } = await start(c.plugin, c.config);

      const { error } = await outcome(c.call.run(handle));
      expect(error).toBeInstanceOf(TransientError);
      expect(state.calls()).toBe(4);
      expect(usages.map(u => [u.inputTokens, u.outputTokens])).toEqual([[1004, 500]]);
    });

    it.each(
      COMPAT.filter(c => c.via === 'chatStream').flatMap(c => [
        ...BROKEN.map(([kind, broken]) => ({ ...c, kind, frames: [half, { ...broken, usage: usageOf(1) }] })),
        {
          ...c,
          kind: '结束原因写半路断开，用量在后一帧',
          frames: [half, BROKEN[2][1], { choices: [], usage: usageOf(1) }],
        },
      ]),
    )('$name / 流式交出半句之后报错 / $kind：不重发，用量记账', async c => {
      const state = stubFetch();
      state.reply = () => sse(...c.frames);
      const { handle, usages } = await start(c.plugin, c.config);

      const { error } = await outcome(c.call.run(handle));
      expect(error).toBeInstanceOf(TransientError);
      expect(state.calls()).toBe(1);
      expect(usages.map(u => [u.inputTokens, u.outputTokens])).toEqual([[1001, 500]]);
    });

    it('流式请求收到整份 JSON 应答：同样记账，抛出的是给人看的错误；没带用量的不记', async () => {
      const [, { plugin, config, call }] = COMPAT;
      const state = stubFetch();
      const { handle, usages } = await start(plugin, config);
      for (const usage of [usageOf(1), undefined]) {
        state.reply = () => Response.json({ error: { code: 402, message: '没钱了' }, usage });
        const { error } = await outcome(call.run(handle));
        expect(error).toBeInstanceOf(TextError);
        expect(String(error)).toContain('上游说明：没钱了');
      }
      expect(state.calls()).toBe(2);
      expect(usages.map(u => [u.inputTokens, u.outputTokens])).toEqual([[1001, 500]]);
    });

    it.each(COMPAT.filter(c => c.via === 'chat'))('$name / 整段应答的 choices 为空：同样记账', async c => {
      const state = stubFetch();
      state.reply = () => Response.json({ choices: [], usage: usageOf(1) });
      const { handle, usages } = await start(c.plugin, c.config);

      const { error } = await outcome(c.call.run(handle));
      expect(error).toBeInstanceOf(TextError);
      expect(String(error)).toContain('空的 choices');
      expect(usages.map(u => [u.inputTokens, u.outputTokens])).toEqual([[1001, 500]]);
    });

    it.each([
      ['写明了 error', { error: { code: 502 } }],
      ['只写了半路断开、这一帧带着用量', { ...BROKEN[2][1], usage: usageOf(1) }],
    ])('流式%s：当场报错，不等连接关上', async (_, broken) => {
      const [, { plugin, config, call }] = COMPAT;
      const state = stubFetch();
      state.reply = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (const frame of [half, broken])
                c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
          }),
        );
      const { handle } = await start(plugin, config);

      expect((await outcome(call.run(handle))).error).toBeInstanceOf(TransientError);
    });

    /** 流式写了半路断开的一帧，下一次读时照 end 收场 */
    const thenEnd = (end: (c: ReadableStreamDefaultController<Uint8Array>) => void) => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent) return end(c);
            sent = true;
            c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(BROKEN[2][1])}\n\n`));
          },
        }),
      );
    };

    it.each<[string, Parameters<typeof thenEnd>[0]]>([
      ['流没有收尾标记就结束', c => c.close()],
      ['连接断开', c => c.error(new TypeError('terminated'))],
      ['停顿满了时限', c => c.error(new DOMException('No new content', 'TimeoutError'))],
    ])('流式只写了半路断开、随后%s：报的还是半路断开', async (_, end) => {
      const [, { plugin, config, call }] = COMPAT;
      const state = stubFetch();
      state.reply = () => thenEnd(end);
      const { handle } = await start(plugin, config);

      expect(String((await outcome(call.run(handle))).error)).toContain('生成被服务商打断');
      expect(state.calls()).toBe(4);
    });

    it('流式写了半路断开、等用量时调用方中止：按中止收尾，不重发', async () => {
      const [, { plugin, config }] = COMPAT;
      const state = stubFetch();
      const stop = new AbortController();
      state.reply = () =>
        thenEnd(c => {
          stop.abort();
          c.error(stop.signal.reason);
        });
      const { handle } = await start(plugin, config);

      const { error } = await outcome(collect(streamOf(handle, { ...SESSION_REQUEST, signal: stop.signal }), []));
      expect(error).toBe(stop.signal.reason);
      expect(state.calls()).toBe(1);
    });
  });

  it('流式交出一块之后才报限速：不重发，抛出 TransientError', async () => {
    const [, { plugin, config, call }] = COMPAT;
    const state = stubFetch();
    const frames = [{ choices: [{ delta: { content: '半' } }] }, { error: { code: 429 } }];
    state.reply = () => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    const { handle } = await start(plugin, config);

    expect(isTransient((await outcome(call.run(handle))).error)).toBe(true);
    expect(state.calls()).toBe(1);
  });

  it.each(
    PROVIDERS.filter(c => c.via === 'chatStream'),
  )('$name / 流式交出一块之后连接断开：不重试，抛出 TransientError', async ({ name, plugin, config, call }) => {
    const state = stubFetch();
    const line =
      name === 'llm-ollama'
        ? `${JSON.stringify({ message: { content: '半' }, done: false })}\n`
        : `data: ${JSON.stringify({ choices: [{ delta: { content: '半' } }] })}\n\n`;
    // 先交出一行，下一次读时断开（同一拍里先 enqueue 再 error 会清掉排着的那一行）
    state.reply = () => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent) return c.error(new TypeError('terminated'));
            sent = true;
            c.enqueue(new TextEncoder().encode(line));
          },
        }),
      );
    };
    const { handle, steps } = await start(plugin, config);

    const { error } = await outcome(call.run(handle));
    expect(isTransient(error)).toBe(true);
    expect(state.calls()).toBe(1);
    expect(steps).toEqual([]);
  });

  it.each(PROVIDERS)('$name / $via / 503 之后重发成功：调用成功，只记一次用量', async ({
    name,
    plugin,
    config,
    call,
  }) => {
    const state = stubFetch();
    let failed = false;
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    state.reply = () => {
      if (!failed) {
        failed = true;
        return Response.json({ error: { message: 'down' } }, { status: 503 });
      }
      if (call.via === 'chat') {
        return name === 'llm-ollama'
          ? Response.json({ message: { role: 'assistant', content: '好' }, prompt_eval_count: 3, eval_count: 2 })
          : Response.json({ choices: [{ message: { role: 'assistant', content: '好' } }], usage });
      }
      const lines =
        name === 'llm-ollama'
          ? [
              JSON.stringify({ message: { content: '好' }, done: false }),
              JSON.stringify({ message: { content: '' }, done: true, prompt_eval_count: 3, eval_count: 2 }),
            ]
          : [
              `data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}`,
              `data: ${JSON.stringify({ choices: [], usage })}`,
              'data: [DONE]',
            ];
      return new Response(`${lines.join(name === 'llm-ollama' ? '\n' : '\n\n')}\n`);
    };
    const { handle, steps, usages } = await start(plugin, config);

    expect((await outcome(call.run(handle))).error).toBeUndefined();
    expect(state.calls()).toBe(2);
    expect(usages).toHaveLength(1);
    expect(steps.map(step => step.status)).toEqual(['start', 'done']);
  });
});
