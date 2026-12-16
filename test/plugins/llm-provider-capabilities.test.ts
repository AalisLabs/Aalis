import { afterEach, describe, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import openai from '../../packages/plugin-llm-openai/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// OpenAI 兼容与 DeepSeek provider 的模型能力。
//
// - modelCapabilities 每行按最后一个冒号切分：兼容端点的模型 id 可能自带冒号
//   （Ollama /v1 的 qwen3:8b、OpenRouter 的 xxx:free）。按首个冒号切会把 id 截成
//   qwen3，这行覆盖对真正的 qwen3:8b 静默失效。ollama 插件早已按末位冒号切，
//   openai 与 deepseek 此前没跟上。
// - 没写覆盖的模型不按名字猜：一律 chat、tool_calling、streaming、thinking，另加适配器默认能力。
//   能看图的模型要在覆盖里写上 vision，不收思考字段的写成不含 thinking 的。
// ════════════════════════════════════════════════════════════

/** /models 返回列表，按模型查询时返回对应的 id。 */
function stubModels(ids: string[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const id = ids.find(id => String(url).endsWith(`/models/${id}`));
      if (id) return Response.json({ id });
      if (!String(url).endsWith('/models')) throw new Error(`意外请求 ${url}`);
      return Response.json({ data: ids.map(id => ({ id })) });
    }),
  );
}

/** 装载 provider，返回 modelId → capabilities */
async function capabilitiesOf(
  plugin: PluginDefinition,
  ids: string[],
  config: Record<string, unknown>,
  logger = silentLogger(),
): Promise<Record<string, string[]>> {
  stubModels(ids);
  const app = new App({ logger });
  provideEvents(app);
  await registerNetwork(app);
  const host = app.bind({ llm });
  await app.plugins.register(plugin, config);
  const state = app.plugins.getPlugin(plugin.name)?.state;
  if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
  const out = Object.fromEntries(host.llm.list().map(e => [e.use.id, [...e.use.capabilities]]));
  await app.stop();
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('modelCapabilities 按最后一个冒号切分', () => {
  const override = { modelCapabilities: 'qwen3:8b: chat,vision' };

  it('openai：带冒号的模型 id 覆盖行生效', async () => {
    const caps = await capabilitiesOf(openai, ['qwen3:8b'], {
      apiKey: 'k',
      baseUrl: 'http://127.0.0.1:11434/v1',
      ...override,
    });
    expect(caps['qwen3:8b']).toEqual(['chat', 'vision']);
  });

  it('deepseek：带冒号的模型 id 覆盖行生效', async () => {
    const caps = await capabilitiesOf(deepseek, ['qwen3:8b'], {
      apiKey: 'k',
      baseUrl: 'https://gw.invalid',
      ...override,
    });
    expect(caps['qwen3:8b']).toEqual(['chat', 'vision']);
  });
});

describe('没写覆盖的模型不按名字猜能力', () => {
  const cases = [
    ['openai', openai, 'https://gw.invalid/v1', ['gpt-4o', 'gpt-4.1', 'o3-mini', 'qwen-vl-max', 'zz-model']],
    [
      'deepseek',
      deepseek,
      'https://gw.invalid',
      ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'zz-model'],
    ],
  ] as const;
  for (const [name, plugin, baseUrl, ids] of cases) {
    it(`${name}：一律 chat、tool_calling、streaming、thinking，名字像看图或不思考的也一样；另加适配器默认能力`, async () => {
      const caps = await capabilitiesOf(plugin, [...ids], { apiKey: 'k', baseUrl });
      for (const id of ids) expect(caps[id], id).toEqual(['chat', 'tool_calling', 'streaming', 'thinking']);
      const withProvider = await capabilitiesOf(plugin, [...ids], {
        apiKey: 'k',
        baseUrl,
        providerCapabilities: 'vision',
      });
      for (const id of ids) {
        expect(withProvider[id], id).toEqual(['vision', 'chat', 'tool_calling', 'streaming', 'thinking']);
      }
    });
  }
});

const modelAudio = { modelCapabilities: 'voice-test: chat,vision,audio,audio' };
const providerAudio = { modelCapabilities: 'voice-test: chat,vision', providerCapabilities: 'audio' };
it.each([
  [openai, modelAudio],
  [deepseek, modelAudio],
  [anthropic, { models: 'voice-test', ...modelAudio }],
  [openai, providerAudio],
  [deepseek, providerAudio],
] as const)('模型配置忽略音频能力，告警写明模型名和原因 %#', async (plugin, config) => {
  const hub = new LogHub();
  const warnings: string[] = [];
  hub.onEntry(({ level, message }) => level === 'warn' && warnings.push(message));
  const caps = await capabilitiesOf(
    plugin,
    ['voice-test'],
    { baseUrl: 'https://example.invalid', apiKey: 'test', ...config },
    new DefaultLogger('app', 'warn', hub),
  );
  expect(caps['voice-test']).toEqual(['chat', 'vision']);
  expect(warnings).toEqual(['模型 voice-test 的请求接口不支持音频输入，忽略 audio 能力']);
});
