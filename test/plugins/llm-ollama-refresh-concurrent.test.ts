import { afterEach, describe, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 同一实例的刷新排队，后一次沿用已登记的模型，不重复探测或计入新增。
// 刷新时新模型的能力探测与初次注册一样并行，登记仍按发现顺序。
// fetch 用替身，不发真实请求。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
});

async function setup(tags: () => string[], show: (model: string) => Promise<void>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/tags')) return Response.json({ models: tags().map(name => ({ name })) });
      if (u.endsWith('/api/show')) {
        const { model } = JSON.parse(String(init?.body)) as { model: string };
        await show(model);
        return Response.json({ capabilities: ['completion'] });
      }
      throw new Error(`意外的请求 ${u}`);
    }),
  );

  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(llmOllama, { baseUrl: 'http://127.0.0.1:11434' });
  const [entry] = app.bind({ services }).services.use.all(llm);
  if (!entry?.instance.refresh) throw new Error('ollama 未登记可刷新的条目');

  return entry.instance.refresh;
}

describe('plugin-llm-ollama: 并发刷新不重复计入新增', () => {
  it('两次刷新发现同一个新模型，只探测一次且只有第一次计入新增', async () => {
    const tags = ['qwen3:8b'];
    const show = vi.fn(async () => {});
    const refresh = await setup(() => tags, show);
    tags.push('llama3:8b');
    const [first, second] = await Promise.all([refresh(), refresh()]);
    expect(show.mock.calls).toEqual([['qwen3:8b'], ['llama3:8b']]);
    expect(first).toMatchObject({ added: ['llama3:8b'], total: 2 });
    expect(second).toMatchObject({ added: [], total: 2 });
  });

  it('刷新出现多个新模型时能力探测并行，按发现顺序计入新增', async () => {
    const fresh = ['a:1', 'b:1', 'c:1'];
    let tags = ['qwen3:8b'];
    let inflight = 0;
    const releases = new Map<string, () => void>();
    const refresh = await setup(
      () => tags,
      async model => {
        if (fresh.includes(model)) {
          inflight++;
          await new Promise<void>(resolve => releases.set(model, resolve));
        }
      },
    );
    tags = ['qwen3:8b', ...fresh];
    const pending = refresh();
    // 串行探测时同一时刻只有一个在飞，到不了 3
    await vi.waitFor(() => expect(inflight).toBe(3));
    // 倒序放行：登记不能跟着探测的完成顺序走
    for (const id of [...fresh].reverse()) {
      releases.get(id)?.();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    const result = await pending;

    expect(result.added).toEqual(fresh);
    expect(result.total).toBe(4);
  });
});
