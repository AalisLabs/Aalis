import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import {
  ChatFailureWithUsage,
  type ChatModelRequest,
  type ChatResponse,
  type LLMModel,
  type LLMUsageEvent,
  llm,
  metered,
  resolveLLMModel,
  retrying,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import {
  App,
  definePlugin,
  type PluginDefinition,
  provide,
  type ServiceSelection,
} from '../../packages/core/src/index.js';
import deepseekPlugin from '../../packages/plugin-llm-deepseek/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 模型调用的记账：服务商登记模型时套上 metered，调用拿到用量就发 llm:usage；调用方插件实例由 llm 的绑定接口按
// 调用方这次激活填上，调用方自己填的不算；用途与会话由调用方在请求里带
// ════════════════════════════════════════════════════════════

const USAGE = { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: 40 };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** usage 为 null 时服务商不报用量 */
async function setup(reported: ChatResponse['usage'] | null = USAGE) {
  const usage = reported ?? undefined;
  const seen: ChatModelRequest[] = [];
  const model: LLMModel = {
    id: 'm',
    providerId: 'fake-llm',
    contextLength: 1000,
    capabilities: ['chat', 'streaming'],
    async chat(request) {
      seen.push(request);
      return { content: 'ok', usage };
    },
    async *chatStream(request) {
      seen.push(request);
      yield { contentDelta: 'o' };
      yield { usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
      yield { contentDelta: 'k', done: true, usage };
    },
    async refresh() {
      return { added: [], removed: [], total: 1 };
    },
    async balance() {
      return [{ currency: 'CNY', amount: 12.5 }];
    },
  };
  const provider = definePlugin({
    name: 'fake-llm',
    uses: { provide, events },
    apply({ provide, events }) {
      provide.use(llm, metered(model, events.use), { entryId: 'fake-llm/m' });
    },
  });
  return { ...(await observe(provider)), seen };
}

async function observe(provider: PluginDefinition, config?: Record<string, unknown>) {
  let bound: ServiceSelection<LLMModel> | undefined;
  const consumer = definePlugin({
    name: 'consumer',
    uses: { llm },
    apply(caps) {
      bound = caps.llm;
    },
  });
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  if (config) await registerNetwork(app);
  apps.push(app);
  const usages: LLMUsageEvent[] = [];
  app.bind({ events }).events.use.on('llm:usage', usage => void usages.push(usage));
  await app.plugins.register(provider, config);
  await app.plugins.register(consumer, {});
  if (!bound) throw new Error('consumer 没有激活');
  return { bound, usages };
}

describe('模型调用的记账', () => {
  it('chat 拿到用量发一次 llm:usage：服务商与模型取登记的模型，调用方取调用方的实例，用途与会话取请求', async () => {
    const { bound, seen, usages } = await setup();
    await bound.use.chat({ messages: [], purpose: '摘要', sessionId: 's1', caller: '伪造的调用方' });
    expect(seen[0]?.caller).toBe('consumer');
    expect(usages).toEqual([
      {
        provider: 'fake-llm',
        model: 'm',
        caller: 'consumer',
        sessionId: 's1',
        purpose: '摘要',
        startedAt: expect.any(Number),
        inputTokens: 100,
        cachedTokens: 40,
        outputTokens: 20,
      },
    ]);
  });

  it('chatStream 在流结束时按最后一次报的用量发一次；没报用量的调用不记', async () => {
    const { bound, usages } = await setup();
    const model = resolveLLMModel(bound)?.use;
    const chunks: unknown[] = [];
    for await (const chunk of model?.chatStream?.({ messages: [], purpose: '对话' }) ?? []) chunks.push(chunk);
    expect(chunks).toHaveLength(3);
    expect(usages).toEqual([expect.objectContaining({ caller: 'consumer', purpose: '对话', inputTokens: 100 })]);

    const silent = await setup(null);
    await silent.bound.use.chat({ messages: [] });
    expect(silent.usages).toEqual([]);
  });

  it('用量列出了各次尝试时逐次各记一条，记在那次的模型下，不另记外层的；chat 与 chatStream 一样', async () => {
    const attempts = [
      { model: 'm', promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      { model: 'm-backup', promptTokens: 120, completionTokens: 30, totalTokens: 150, cachedPromptTokens: 60 },
    ];
    const { bound, usages } = await setup({ ...USAGE, attempts });
    await bound.use.chat({ messages: [], purpose: '对话' });
    for await (const _ of bound.use.chatStream?.({ messages: [], purpose: '对话' }) ?? []);
    const recorded = [
      {
        provider: 'fake-llm',
        model: 'm',
        caller: 'consumer',
        purpose: '对话',
        startedAt: expect.any(Number),
        inputTokens: 100,
        outputTokens: 50,
      },
      {
        provider: 'fake-llm',
        model: 'm-backup',
        caller: 'consumer',
        purpose: '对话',
        startedAt: expect.any(Number),
        inputTokens: 120,
        cachedTokens: 60,
        outputTokens: 30,
      },
    ];
    expect(usages).toEqual([...recorded, ...recorded]);
  });

  it('startedAt 是调用发出的那一刻：失败重发、等着重发与逐段交出的时间都在它之后，列出的几次尝试写同一个', async () => {
    vi.useFakeTimers();
    const attempts = [
      { model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      { model: 'm-backup', promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    ];
    const usage = { promptTokens: 2, completionTokens: 2, totalTokens: 4, attempts };
    let calls = 0;
    let failing = false;
    const takes = async (ms: number) => void (await vi.advanceTimersByTimeAsync(ms));
    const model: LLMModel = {
      id: 'm',
      providerId: 'fake-llm',
      contextLength: 1000,
      capabilities: ['chat', 'streaming'],
      async chat() {
        await takes(500);
        if (failing) throw new ChatFailureWithUsage(new Error('应答不合形状'), usage);
        if (++calls === 1) throw new TransientError({ i18n: 'test', key: 'k', source: '连不上' });
        return { content: 'ok', usage };
      },
      async *chatStream() {
        await takes(500);
        yield { contentDelta: 'o' };
        await takes(500);
        yield { contentDelta: 'k', done: true, usage };
      },
    };
    const reported: Array<[name: unknown, startedAt: number, endedAt: number]> = [];
    const bus = {
      emit: (async (name: string, event: LLMUsageEvent) => {
        if (name === 'llm:usage') reported.push([event.model, event.startedAt, Date.now()]);
      }) as never,
    };
    const calling = metered(retrying(model, bus), bus);

    const first = Date.now();
    const answered = calling.chat({ messages: [] });
    await takes(2_000);
    await answered;
    // 第一次 500 毫秒后失败，等 2 秒，第二次又用 500 毫秒
    expect(reported).toEqual([
      ['m', first, first + 3_000],
      ['m-backup', first, first + 3_000],
    ]);

    reported.length = 0;
    const second = Date.now();
    for await (const _ of calling.chatStream?.({ messages: [] }) ?? []) await takes(100);
    expect(reported.map(([, startedAt, endedAt]) => [startedAt, endedAt > second + 1_000])).toEqual([
      [second, true],
      [second, true],
    ]);

    reported.length = 0;
    failing = true;
    const third = Date.now();
    await expect(calling.chat({ messages: [] })).rejects.toThrow('应答不合形状');
    expect(reported).toEqual([
      ['m', third, third + 500],
      ['m-backup', third, third + 500],
    ]);
  });

  it('经绑定接口拿到的模型字段与其余方法照原样；句柄每次取到的是同一个', async () => {
    const { bound, usages } = await setup();
    const model = bound.use;
    expect(bound.use).toBe(model);
    const [entry] = bound.list();
    expect(bound.list()[0]?.use).toBe(entry?.use);
    expect([model.id, model.providerId, model.contextLength, model.capabilities]).toEqual([
      'm',
      'fake-llm',
      1000,
      ['chat', 'streaming'],
    ]);
    expect(await model.refresh?.()).toEqual({ added: [], removed: [], total: 1 });
    expect(await model.balance?.()).toEqual([{ currency: 'CNY', amount: 12.5 }]);
    const followed: string[] = [];
    bound.follow(provider => void followed.push(provider.id));
    expect(followed).toEqual(['m']);
    expect(usages).toEqual([]);
  });
});

describe('第一方服务商登记的模型都记账', () => {
  /** 桩 fetch：模型列表回一个模型，对话回给定的回应（两种协议的字段都带上） */
  function stubFetch(modelId: string) {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const json = String(input).endsWith('/models')
        ? { data: [{ id: modelId }] }
        : {
            choices: [{ message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
            message: { role: 'assistant', content: '好的' },
            done: true,
            prompt_eval_count: 30,
            eval_count: 5,
          };
      return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  }

  it.each([
    ['DeepSeek', deepseekPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid' }],
    ['OpenAI', openaiPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid/v1' }],
    ['Ollama', ollamaPlugin, { baseUrl: 'http://127.0.0.1:1', discoverModels: false, customModels: 'm1' }],
  ] as Array<[string, PluginDefinition, Record<string, unknown>]>)('%s', async (_name, plugin, config) => {
    stubFetch('m1');
    const { bound, usages } = await observe(plugin, config);
    await bound.use.chat({ messages: [{ role: 'user', content: '在吗' }], purpose: '对话', sessionId: 's1' });
    expect(usages).toEqual([
      expect.objectContaining({
        provider: plugin.name,
        model: 'm1',
        caller: 'consumer',
        sessionId: 's1',
        purpose: '对话',
        inputTokens: 30,
        outputTokens: 5,
      }),
    ]);
  });
});
