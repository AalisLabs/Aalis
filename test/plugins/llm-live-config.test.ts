import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, hostConfig, type PluginDefinition, provide, services } from '../../packages/core/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import openai from '../../packages/plugin-llm-openai/src/index.js';
import account from '../../packages/plugin-llm-openai-account/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { replyEvents, sseResponse } from '../fixtures/anthropic-stream.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';
import { skipRetryWaits } from '../helpers/retries.js';

// ════════════════════════════════════════════════════════════
// 几家模型服务的停顿超时与温度改了当场生效：插件不重载，在途的请求照常收完，下一次发出的用新值。瞬时失败之后重发的那一次也按新值，
// 同一次发送里计时与报错写的秒数是同一份。
// ════════════════════════════════════════════════════════════

interface Sent {
  body: Record<string, unknown>;
  answer: ReturnType<typeof deferred<Response>>;
}
type Case = {
  name: string;
  plugin: PluginDefinition;
  config: Record<string, unknown>;
  run: (model: LLMModel) => Promise<unknown>;
  reply: () => Response;
  /** 请求体里的温度；不收温度的服务没有 */
  temperature?: (body: Record<string, unknown>) => unknown;
};

const ask = (message: Partial<Message> = {}) => ({
  messages: [{ role: 'user' as const, content: '在吗', ...message }],
  sessionId: 's1',
});
const chat = (model: LLMModel) => model.chat(ask());
const stream = async (model: LLMModel) => {
  for await (const _ of model.chatStream!(ask()));
};
const whole = () => Response.json({ choices: [{ message: { content: '在' }, finish_reason: 'stop' }] });
const sse = (frame: unknown) => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
const chunks = () => sse({ choices: [{ delta: { content: '在' }, finish_reason: 'stop' }] });
const native = () => Response.json({ message: { role: 'assistant', content: '在' }, done: true });

const COMPAT = { apiKey: 'k', baseUrl: 'https://gw.invalid/v1', thinkingLevels: '' };
const OLLAMA = { baseUrl: 'http://ollama.invalid' };
const top = (body: Record<string, unknown>) => body.temperature;
const option = (body: Record<string, unknown>) => (body.options as Record<string, unknown>).temperature;

const CASES: Case[] = [
  { name: 'openai / chat', plugin: openai, config: COMPAT, run: chat, reply: whole, temperature: top },
  { name: 'openai / chatStream', plugin: openai, config: COMPAT, run: stream, reply: chunks, temperature: top },
  { name: 'deepseek / chat', plugin: deepseek, config: COMPAT, run: chat, reply: whole, temperature: top },
  { name: 'deepseek / chatStream', plugin: deepseek, config: COMPAT, run: stream, reply: chunks, temperature: top },
  { name: 'ollama / chat', plugin: ollama, config: OLLAMA, run: chat, reply: native, temperature: option },
  { name: 'ollama / chatStream', plugin: ollama, config: OLLAMA, run: stream, reply: native, temperature: option },
  {
    name: 'ollama / 音频',
    plugin: ollama,
    config: OLLAMA,
    run: model => model.chat(ask({ audios: ['data:audio/wav;base64,AAAA'] })),
    reply: whole,
    temperature: top,
  },
  {
    name: 'anthropic',
    plugin: anthropic,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid', models: 'm' },
    run: stream,
    reply: () => sseResponse(replyEvents([{ type: 'text', text: ['在'] }])),
  },
  {
    name: 'openai-account',
    plugin: account,
    config: {},
    run: stream,
    reply: () => sse({ type: 'response.completed', response: { status: 'completed', output: [] } }),
  },
];

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

/** 对话请求记进 sent，收了不回，等用例给 answer 或随中止信号拒绝 */
function stubFetch(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://api.openai.com/v1/models')
      return Response.json({ models: [{ slug: 'm', visibility: 'list', context_window: 200_000 }] });
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'm' }] });
    if (url.includes('/models/')) return Response.json({}, { status: 404 });
    if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'm' }] });
    if (url.endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
    const answer = deferred<Response>();
    const { signal } = init!;
    signal!.addEventListener('abort', () => answer.reject(signal!.reason));
    sent.push({ body: JSON.parse(String(init!.body)), answer });
    return answer.promise;
  });
  return sent;
}

/** 按配置文档起插件，配置段照宿主同步之后的样子写全默认值；set 等于在界面上保存这几项 */
async function start({ plugin, config, temperature }: Case, initial: { timeout: number; temperature: number }) {
  const base = { ...defaultsFrom(plugin.configSchema), ...config };
  const section = (live: typeof initial) => ({ ...base, ...(temperature ? live : { timeout: live.timeout }) });
  const sent = stubFetch();
  const { app, store } = hostedApp({ plugins: { [plugin.name]: section(initial) } });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app);
  const host = app.bind({ provide, services, events, hostConfig });
  if (plugin === account) {
    const session = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000 };
    const saved = { hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001', clientId: 'c', session };
    const path = 'pluginData:/llm-openai-account/credentials.json';
    host.provide.use(storage, memoryStorage(new Map([[path, JSON.stringify(saved)]])));
  }
  await registerFromDoc(app, store, plugin);
  const models = () => host.services.use.all(llm).map(entry => entry.instance);
  expect(models()).toHaveLength(1);
  cleanups.push(skipRetryWaits(app));
  const set = (live: typeof initial) => host.hostConfig.use.applyPluginConfig(plugin.name, section(live));
  return { app, sent, model: models()[0], models, set, onRetry: onRetry(app) };
}

/** 等着重发时做一件事 */
const onRetry = (app: App) => (act: () => unknown) =>
  app.bind({ events }).events.use.on('session:step', step => {
    if (step.status === 'start') void act();
  });

const failure = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (err: Error) => err.message,
  );

describe.each(CASES)('$name', c => {
  const temperatures = (sent: Sent[]) => sent.map(({ body }) => c.temperature?.(body));
  const expected = (...values: number[]) => values.map(value => (c.temperature ? value : undefined));

  it('改了不重载：在途的请求照常收完，下一次发出的用新值', async () => {
    const w = await start(c, { timeout: 30, temperature: 0.1 });
    const inFlight = c.run(w.model);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));

    expect(await w.set({ timeout: 0.05, temperature: 0.9 })).toMatchObject({ reloaded: false, changed: true });
    w.sent[0].answer.resolve(c.reply());
    await inFlight;
    expect(w.models()).toEqual([w.model]);

    // 下一次的都不回：连同重发共四次，都按新的超时停下
    expect(await failure(c.run(w.model))).toContain('0.05 秒内没有收到');
    expect(temperatures(w.sent)).toEqual(expected(0.1, 0.9, 0.9, 0.9, 0.9));
  });

  it('超时之后等着重发时改的：重发的那一次按新值，超过定时器上限的按上限计', async () => {
    const w = await start(c, { timeout: 0.05, temperature: 0.1 });
    // 换成毫秒超过定时器上限：照原数交给定时器的话 1 毫秒就到时
    w.onRetry(() => w.set({ timeout: 3_000_000, temperature: 0.9 }));
    const run = c.run(w.model);
    await vi.waitFor(() => expect(w.sent).toHaveLength(2));
    // 比旧的超时多等一会儿再回
    await new Promise(resolve => setTimeout(resolve, 200));
    w.sent[1].answer.resolve(c.reply());
    await run;
    expect(temperatures(w.sent)).toEqual(expected(0.1, 0.9));
  });

  it('发出之后才改的：这一次照旧的超时停下，报错写的也是旧的秒数', async () => {
    const w = await start(c, { timeout: 0.2, temperature: 0.1 });
    // 停用插件，重试层当场交出这一次的错误，不再重发
    w.onRetry(() => w.app.plugins.disable(c.plugin.name));
    const run = failure(c.run(w.model));
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    await w.set({ timeout: 30, temperature: 0.9 });
    expect(await run).toContain('0.2 秒内没有收到');
    expect(w.sent).toHaveLength(1);
  });
});
