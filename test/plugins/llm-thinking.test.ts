import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import deepseekPlugin from '../../packages/plugin-llm-deepseek/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { runTscProbe } from '../helpers/tsc-probe.js';

// ════════════════════════════════════════════════════════════
// 深度思考的档位：每个模型插件实例配一串档位（由浅到深）、一个默认档位、一个后台调用档位，能思考的模型都用这一套；
// 请求按档位 id 指定，没带时按默认档位，档位一律写进请求，各提供者把档位写成自己的线上字段。这里用桩 fetch 截下真实
// 适配器发出的请求体，逐值核对（对话与流式两条路径各发一遍）。
// ════════════════════════════════════════════════════════════

type Body = Record<string, unknown>;

const realFetch = globalThis.fetch;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

/**
 * 桩 fetch：models 是模型 id → Ollama 报告的能力（null 时能力探测回 500）。模型发现与能力探测按它回；对话请求记下路径与
 * 请求体，非流式回一段 JSON，流式回最小的一帧
 */
function stubFetch(models: Record<string, string[] | null>, sent: Array<{ path: string; body: Body }>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/models')) return Response.json({ data: Object.keys(models).map(id => ({ id })) });
    if (pathname === '/api/tags') return Response.json({ models: Object.keys(models).map(name => ({ name })) });
    const body = JSON.parse(String(init?.body)) as Body;
    if (pathname === '/api/show') {
      const capabilities = models[String(body.model)];
      return capabilities ? Response.json({ capabilities }) : new Response('探测失败', { status: 500 });
    }
    sent.push({ path: pathname, body });
    if (pathname === '/api/chat') {
      const done = { message: { role: 'assistant', content: '好的' }, done: true };
      return body.stream ? new Response(`${JSON.stringify(done)}\n`) : Response.json(done);
    }
    if (body.stream) {
      return new Response('data: {"choices":[{"delta":{"content":"好的"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
}

async function start(
  plugin: PluginDefinition,
  config: Record<string, unknown>,
  models: Record<string, string[] | null>,
) {
  const sent: Array<{ path: string; body: Body }> = [];
  stubFetch(models, sent);
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(plugin, config);
  await pluginsSettled(app);
  const entries = app.bind({ llm }).llm.list();
  const model = (id: string): LLMModel => {
    const entry = entries.find(e => e.use.id === id);
    if (!entry) throw new Error(`没有登记模型 ${id}`);
    return entry.use;
  };
  /** 对话与流式各发一遍，交出两次的路径与请求体 */
  const send = async (id: string, request: Partial<ChatModelRequest> = {}) => {
    const from = sent.length;
    const full: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], ...request };
    await model(id).chat(full);
    for await (const _ of model(id).chatStream?.(full) ?? []) {
      // 消费完整条流
    }
    return sent.slice(from);
  };
  return { app, model, send, sent };
}

/** 请求体里与思考有关的字段 */
const thinkingFields = (body: Body) => ({
  thinking: body.thinking,
  reasoning_effort: body.reasoning_effort,
  think: body.think,
  temperature: 'temperature' in body,
});

const OFF = { id: 'off', label: '关' };
const ON = { id: 'on', label: '开' };
const LOW = { id: 'low', label: '低' };
const MEDIUM = { id: 'medium', label: '中' };
const HIGH = { id: 'high', label: '高' };
const MAX = { id: 'max', label: '最高' };

/** DeepSeek 与 OpenAI 的两个模型：能力由单模型能力覆盖定，zz-think 会思考，zz-plain 不会 */
const MODELS = { 'zz-think': [], 'zz-plain': [] };
const CAPS = 'zz-think: chat,thinking\nzz-plain: chat';

describe('请求的思考字段只收档位 id（编译期）', () => {
  const GOOD = `import type { ChatModelRequest, ThinkingLevels } from '@aalis/api-llm';
const request: ChatModelRequest = { messages: [], think: 'high' };
const levels: ThinkingLevels = {
  levels: [{ id: 'off', label: '关' }, { id: 'on', label: '开' }],
  default: 'on',
  background: 'off',
};
export { levels, request };
`;
  const BAD = `${GOOD}export const flag: ChatModelRequest = { messages: [], think: true }; // BAD
`;

  it('档位 id 编得过', () => {
    const errs = runTscProbe(GOOD);
    expect(errs, errs.join('\n')).toEqual([]);
  });

  it('布尔值编不过', () => {
    const errs = runTscProbe(BAD);
    const line = BAD.split('\n').findIndex(l => l.includes('// BAD')) + 1;
    expect(errs, errs.join('\n')).toHaveLength(1);
    expect(errs[0]).toContain(`fixture.ts(${line},`);
  });
});

describe('DeepSeek', () => {
  const config = (extra: Record<string, unknown> = {}) => ({
    apiKey: 'test-key',
    baseUrl: 'https://gw.invalid',
    modelCapabilities: CAPS,
    ...extra,
  });

  it('出厂档位：关、低、高、最高，默认高，后台关；不能思考的模型不声明', async () => {
    const { model } = await start(deepseekPlugin, config(), MODELS);
    expect(toSource(model('zz-think').thinking)).toEqual({
      levels: [OFF, LOW, HIGH, MAX],
      default: 'high',
      background: 'off',
    });
    expect(model('zz-plain').thinking).toBeUndefined();
  });

  it('档位取实例配置，自己加的值照写', async () => {
    const custom = { thinkingLevels: 'off, on, turbo', thinkingDefault: 'turbo', thinkingBackground: 'on' };
    const { model } = await start(deepseekPlugin, config(custom), MODELS);
    expect(toSource(model('zz-think').thinking)).toEqual({
      levels: [OFF, ON, { id: 'turbo', label: 'turbo' }],
      default: 'turbo',
      background: 'on',
    });
  });

  const enabled = { thinking: { type: 'enabled' }, think: undefined, temperature: false };
  for (const [level, fields] of [
    ['off', { thinking: { type: 'disabled' }, reasoning_effort: undefined, think: undefined, temperature: true }],
    ['on', { ...enabled, reasoning_effort: undefined }],
    ['low', { ...enabled, reasoning_effort: 'low' }],
    ['high', { ...enabled, reasoning_effort: 'high' }],
    ['max', { ...enabled, reasoning_effort: 'max' }],
    ['turbo', { ...enabled, reasoning_effort: 'turbo' }],
  ] as const) {
    it(`档位 ${level} 的线上字段：off 关思考并带温度，on 开思考不带强度，其余值开思考并作为强度发`, async () => {
      const { send } = await start(
        deepseekPlugin,
        config({ thinkingLevels: 'off, on, low, high, max, turbo' }),
        MODELS,
      );
      const sent = await send('zz-think', { think: level });
      expect(sent.map(({ body }) => thinkingFields(body))).toEqual([fields, fields]);
    });
  }

  it('请求没带档位按默认档位写进请求，带了按请求', async () => {
    const { send } = await start(deepseekPlugin, config({ thinkingDefault: 'max' }), MODELS);
    const byDefault = await send('zz-think');
    expect(byDefault.map(({ body }) => thinkingFields(body).reasoning_effort)).toEqual(['max', 'max']);
    const [byRequest] = await send('zz-think', { think: 'off' });
    expect(thinkingFields(byRequest.body)).toMatchObject({ thinking: { type: 'disabled' }, temperature: true });
  });

  it('没有档位的模型不写思考字段、发温度；请求带档位被拒', async () => {
    const { send } = await start(deepseekPlugin, config(), MODELS);
    const sent = await send('zz-plain');
    const none = { thinking: undefined, reasoning_effort: undefined, think: undefined, temperature: true };
    expect(sent.map(({ body }) => thinkingFields(body))).toEqual([none, none]);
    await expect(send('zz-plain', { think: 'high' })).rejects.toThrow('没有思考档位「high」');
  });

  it('思考档位空着：能思考的模型也没有档位，不写思考字段', async () => {
    const { model, send } = await start(deepseekPlugin, config({ thinkingLevels: '' }), MODELS);
    expect(model('zz-think').thinking).toBeUndefined();
    const sent = await send('zz-think');
    expect(sent.every(({ body }) => !('thinking' in body) && !('reasoning_effort' in body))).toBe(true);
  });

  it('请求带了模型没有的档位被拒，不发请求', async () => {
    const { send, sent } = await start(deepseekPlugin, config(), MODELS);
    await expect(send('zz-think', { think: 'auto' })).rejects.toThrow('没有思考档位「auto」');
    expect(sent).toEqual([]);
  });

  it('默认档位或后台调用档位不在思考档位里：实例转为出错，原因写明是哪个值', async () => {
    const { app } = await start(deepseekPlugin, config({ thinkingDefault: 'auto' }), MODELS);
    const instance = app.plugins.getPlugin(deepseekPlugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toContain('默认档位「auto」不在思考档位（off, low, high, max）里');
  });
});

describe('OpenAI', () => {
  const config = (extra: Record<string, unknown> = {}) => ({
    apiKey: 'test-key',
    baseUrl: 'https://gw.invalid',
    modelCapabilities: CAPS,
    ...extra,
  });
  const effortFields = (body: Body) => [body.reasoning_effort, body.thinking];

  it('出厂写法 reasoning_effort：档位低、中、高，默认中，后台低；没带档位按默认档位写进请求', async () => {
    const { model, send } = await start(openaiPlugin, config(), MODELS);
    expect(toSource(model('zz-think').thinking)).toEqual({
      levels: [LOW, MEDIUM, HIGH],
      default: 'medium',
      background: 'low',
    });
    expect(model('zz-plain').thinking).toBeUndefined();
    const sent = await send('zz-think');
    expect(sent.map(({ body }) => effortFields(body))).toEqual([
      ['medium', undefined],
      ['medium', undefined],
    ]);
  });

  it('reasoning_effort 写法：档位原样发，含 off、none 与自己加的', async () => {
    const levels = { thinkingLevels: 'off, none, low, turbo', thinkingDefault: 'low', thinkingBackground: 'off' };
    const { send } = await start(openaiPlugin, config(levels), MODELS);
    for (const level of ['off', 'none', 'low', 'turbo']) {
      const sent = await send('zz-think', { think: level });
      expect(
        sent.map(({ body }) => effortFields(body)),
        level,
      ).toEqual([
        [level, undefined],
        [level, undefined],
      ]);
    }
  });

  it('thinking.type 写法：off 关，on 开且不带强度，其余值开思考并作为 reasoning_effort 发', async () => {
    const levels = { thinkingLevels: 'off, on, high', thinkingDefault: 'on', thinkingBackground: 'off' };
    const { send } = await start(openaiPlugin, config({ thinkingParam: 'thinking', ...levels }), MODELS);
    for (const [level, fields] of [
      ['off', [undefined, { type: 'disabled' }]],
      ['on', [undefined, { type: 'enabled' }]],
      ['high', ['high', { type: 'enabled' }]],
    ] as const) {
      const sent = await send('zz-think', { think: level });
      expect(
        sent.map(({ body }) => effortFields(body)),
        level,
      ).toEqual([fields, fields]);
    }
  });

  it('没有档位的模型不写思考字段；请求带档位被拒', async () => {
    const { send } = await start(openaiPlugin, config(), MODELS);
    const sent = await send('zz-plain');
    expect(sent.every(({ body }) => !('reasoning_effort' in body) && !('thinking' in body))).toBe(true);
    await expect(send('zz-plain', { think: 'low' })).rejects.toThrow('没有思考档位「low」');
  });
});

describe('请求的 debug 日志写明这次的思考档位', () => {
  it.each([
    ['DeepSeek', deepseekPlugin],
    ['LLM', openaiPlugin],
  ] as const)('%s', async (provider, plugin) => {
    stubFetch(MODELS, []);
    const hub = new LogHub();
    const debug: string[] = [];
    hub.onEntry(entry => {
      if (entry.level === 'debug') debug.push(entry.message);
    });
    const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
    provideEvents(app);
    await registerNetwork(app);
    apps.push(app);
    const levels = { thinkingLevels: 'low, high', thinkingDefault: 'high', thinkingBackground: 'low' };
    await app.plugins.register(plugin, {
      apiKey: 'test-key',
      baseUrl: 'https://gw.invalid',
      modelCapabilities: CAPS,
      ...levels,
    });
    const model = app
      .bind({ llm })
      .llm.list()
      .find(e => e.use.id === 'zz-think')?.use;
    if (!model?.chatStream) throw new Error('没有登记模型 zz-think');
    const request: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], think: 'low' };
    await model.chat(request);
    for await (const _ of model.chatStream(request)) {
      // 消费完整条流
    }
    expect(debug).toContain(`请求 ${provider} (思考 low): zz-think, 1 条消息, 0 个工具`);
    expect(debug).toContain(`流式请求 ${provider} (思考 low): zz-think, 1 条消息`);
  });
});

describe('Ollama', () => {
  const OLLAMA_MODELS = { 'qwen3:8b': ['completion', 'tools', 'thinking'], 'llama3.1:8b': ['completion', 'tools'] };
  const AUDIO: Partial<ChatModelRequest> = {
    messages: [{ role: 'user', content: '听听', audios: ['data:audio/wav;base64,UklGRg=='] }],
  };

  it('出厂档位关、开，默认开，后台关；只给报告了思考能力的模型', async () => {
    const { model } = await start(ollamaPlugin, {}, OLLAMA_MODELS);
    expect(toSource(model('qwen3:8b').thinking)).toEqual({ levels: [OFF, ON], default: 'on', background: 'off' });
    expect(model('llama3.1:8b').thinking).toBeUndefined();
  });

  it('原生接口：off、on 写成 think 开关，其余值原样写进 think；没带档位按默认档位', async () => {
    const levels = { thinkingLevels: 'off, on, high', thinkingDefault: 'off', thinkingBackground: 'off' };
    const { send } = await start(ollamaPlugin, levels, OLLAMA_MODELS);
    for (const [request, think] of [
      [{}, false],
      [{ think: 'on' }, true],
      [{ think: 'off' }, false],
      [{ think: 'high' }, 'high'],
    ] as const) {
      const sent = await send('qwen3:8b', request);
      expect(
        sent.map(({ path, body }) => [path, body.think]),
        JSON.stringify(request),
      ).toEqual([
        ['/api/chat', think],
        ['/api/chat', think],
      ]);
    }
  });

  it('不能调的模型不发 think；请求带档位被拒', async () => {
    const { send } = await start(ollamaPlugin, {}, OLLAMA_MODELS);
    const sent = await send('llama3.1:8b');
    expect(sent.every(({ body }) => !('think' in body))).toBe(true);
    await expect(send('llama3.1:8b', { think: 'on' })).rejects.toThrow('没有思考档位「on」');
  });

  it('音频走兼容接口：off 写 reasoning_effort none，on 不写，其余值写成 reasoning_effort', async () => {
    const levels = { thinkingLevels: 'off, on, high', thinkingDefault: 'on', thinkingBackground: 'off' };
    const { send } = await start(ollamaPlugin, levels, OLLAMA_MODELS);
    for (const [level, effort] of [
      ['off', 'none'],
      ['on', undefined],
      ['high', 'high'],
    ] as const) {
      const sent = await send('qwen3:8b', { ...AUDIO, think: level });
      expect(
        sent.map(({ path, body }) => [path, body.reasoning_effort, 'think' in body]),
        level,
      ).toEqual([
        ['/v1/chat/completions', effort, false],
        ['/v1/chat/completions', effort, false],
      ]);
    }
  });
});
