import { afterEach, describe, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { App } from '../../packages/core/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /api/show 说了话就是权威：探测成功但映射不出对话能力（embedding 专用模型报
// ['embedding']）的模型不该注册成 llm entry。
//
// 空映射若被当「探测失败」，就会按兜底带上 chat，于是 bge-m3 这类嵌入模型进了 /model 与 WebUI
// 模型列表，无 ref 解析时还可能被列表首个选中。真的探测失败（/api/show 没给能力）时不按名字猜，
// 只给 chat 加适配器默认能力。
// ════════════════════════════════════════════════════════════

/** 按 /api/show 的 model 返回对应 capabilities */
function stubOllama(caps: Record<string, string[] | null>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes('/api/tags')) return Response.json({ models: Object.keys(caps).map(name => ({ name })) });
      const model = JSON.parse(init?.body ?? '{}').model as string;
      const c = caps[model];
      return Response.json(c === null ? {} : { capabilities: c });
    }),
  );
}

async function registeredEntries(caps: Record<string, string[] | null>, config: Record<string, unknown> = {}) {
  stubOllama(caps);
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  const host = app.bind({ llm });
  await app.plugins.register(ollama, { baseUrl: 'http://127.0.0.1:11434', ...config });
  // 插件没激活时 entry 表恒空，`toEqual([...])` 只会红在"少了谁"上；先点名真实原因。
  if (app.plugins.getPlugin('@aalis/plugin-llm-ollama')?.state !== 'active')
    throw new Error('plugin-llm-ollama 未激活');
  const entries = host.llm.list().map(e => ({ id: e.use.id, capabilities: [...e.use.capabilities] }));
  await app.stop();
  return entries;
}

async function registeredIds(caps: Record<string, string[] | null>, config: Record<string, unknown> = {}) {
  return (await registeredEntries(caps, config)).map(e => e.id);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Ollama model entry 注册', () => {
  it('embedding 专用模型不注册；对话模型照常', async () => {
    const ids = await registeredIds({ 'qwen3:8b': ['completion', 'tools'], 'bge-m3:latest': ['embedding'] });
    expect(ids).toEqual(['qwen3:8b']);
  });

  it('探测失败（/api/show 无 capabilities）仍注册，不误杀', async () => {
    const ids = await registeredIds({ 'qwen3:8b': null, 'some-unknown-model': null });
    expect(ids).toEqual(['qwen3:8b', 'some-unknown-model']);
  });

  it('用户 per-model 覆盖压过探测：显式声明能力即可把嵌入模型拉回列表（逃生舱）', async () => {
    // id 带 tag（Ollama 的常态）：覆盖行按最后一个冒号切分，id 段才是完整的 `bge-m3:latest`
    const ids = await registeredIds(
      { 'bge-m3:latest': ['embedding'] },
      {
        modelCapabilities: 'bge-m3:latest: chat,streaming',
      },
    );
    expect(ids).toEqual(['bge-m3:latest']);
  });

  it('探测失败：chat、tool_calling、streaming 加适配器默认能力，不按名字带 vision、thinking、audio', async () => {
    const probeFailed = { 'qwen3:8b': null, 'llava:7b': null, 'gemma4:e4b': null, 'llama3.2-vision:11b': null };
    const ids = Object.keys(probeFailed);
    expect(await registeredEntries(probeFailed)).toEqual(
      ids.map(id => ({ id, capabilities: ['chat', 'tool_calling', 'streaming'] })),
    );
    expect(await registeredEntries(probeFailed, { providerCapabilities: 'vision' })).toEqual(
      ids.map(id => ({ id, capabilities: ['chat', 'tool_calling', 'streaming', 'vision'] })),
    );
  });
});
