import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import { mulberry32 } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
const sessionId = 'webui:a';
/** 与检索词 [1, 0] 的余弦是 score 的单位向量 */
const at = (score: number) => [score, Math.sqrt(1 - score * score)];
async function setup(topK?: number, { timeWeight = 0, crossSessionRecall = false } = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory);
  const host = app.bind({ provide, contributions });
  const store = new FlatVectorStore(memoryStorage(new Map()), 'data:/vectors.json');
  const search = vi.spyOn(store, 'search');
  const { service, handlers } = recordToolCalls();
  const register = vi.spyOn(service, 'register');
  host.provide.use(tools, service);
  host.provide.use(embedding, {
    modelId: 'sample',
    async embed() {
      return [1, 0];
    },
  });
  host.provide.use(vectorstore, store);
  host.provide.use(sessionManager, sessionTableManager([]));
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(vector, {
    search: { timeWeight, topK },
    contextExpand: { window: 0 },
    crossSessionRecall,
  });
  const recall = handlers.get('memory_recall')!;
  let timestamp = 1;
  return {
    search,
    add: (values: number[], userId: string, content: string, at = timestamp++) =>
      store.add(values, {
        sessionId,
        modelId: 'sample',
        role: 'user',
        timestamp: at,
        content,
        platform: 'webui',
        userId,
      }),
    /** memory_recall 的 topK 参数说明 */
    topKParameter() {
      const [recallTool] = register.mock.calls.find(([tool]) => tool.definition.function.name === 'memory_recall')!;
      return (recallTool.definition.function.parameters.properties as Record<string, { description: string }>).topK
        .description;
    },
    async recall(userId: string, limit?: number) {
      return JSON.parse(
        await recall({ query: '历史', sessions: ['current'], topK: limit }, { sessionId, platform: 'webui', userId }),
      );
    },
    /** 被动召回；context 是这一次请求里上文各条的时间戳，userId 是这一轮的发言者 */
    async passive(context = [1000], userId?: string) {
      const spec = host.contributions.use.collect('agent:prompt').find(v => v.spec.id === 'memory-vector')!.spec;
      const archived = { role: 'user' as const, content: '历史' };
      const inputs = [turnInput({ sessionId, platform: 'webui', userId, content: archived.content }, archived)];
      const messages = context.map(at => ({ role: 'user' as const, content: '上文', timestamp: at }));
      return spec.build({ sessionId, inputs, messages, platform: 'webui', dryRun: false, tools: new Set() });
    },
  };
}

it('对自己的负相似度命中加权不应让原本排第一的消息反而落后', async () => {
  const w = await setup();
  await w.add(at(-0.1), 'a', '自己的消息');
  await w.add(at(-0.15), 'b', '别人的消息');
  const winner = async (id: string) => (await w.recall(id, 1)).results[0];
  expect((await winner('c')).text).toContain('自己的消息');
  expect(await winner('a')).toMatchObject({ text: expect.stringContaining('自己的消息'), score: -0.05 });
  expect(await winner('b')).toMatchObject({ text: expect.stringContaining('别人的消息'), score: -0.075 });
});

it('时间权重：很久以前更像的，排在刚说的不太像的后面', async () => {
  const w = await setup(undefined, { timeWeight: 0.3 });
  const now = Date.now();
  await w.add(at(0.9), 'b', '很久以前的', now - 60 * 86_400_000);
  await w.add(at(0.7), 'b', '刚说的', now);
  const { results } = await w.recall('a');
  expect(results.map(({ text }: { text: string }) => text)).toEqual([
    expect.stringContaining('刚说的'),
    expect.stringContaining('很久以前的'),
  ]);
});

it('零阈值仍要剔除维度不符的向量', async () => {
  const w = await setup();
  await w.add([1, 0, 0], 'b', '不可比较');
  const tool = await w.recall('a');
  expect({ results: tool.results, prompt: await w.passive() }).toEqual({ results: [], prompt: null });
});

it('search.topK 大于 15 时主动召回按 15 条：没写条数与写了更多都给 15 条，参数说明写的默认也是 15', async () => {
  const w = await setup(20);
  for (let i = 0; i < 30; i++) await w.add([1, 0], 'b', `历史第${i}条`);
  expect((await w.recall('a')).results).toHaveLength(15);
  expect((await w.recall('a', 20)).results).toHaveLength(15);
  expect(w.topKParameter()).toBe('返回条数。默认 15，最多 15。');
});

it.each([-1, 0])('最大返回数为 %i 时被动召回与默认工具调用都不检索，工具可单独指定条数', async topK => {
  const w = await setup(topK);
  for (let i = 0; i < 30; i++) await w.add([1, 0], 'b', `历史第${i}条`);
  expect(await w.passive()).toBeNull();
  expect((await w.recall('a')).results).toEqual([]);
  expect(w.search).not.toHaveBeenCalled();
  expect((await w.recall('a', 2)).results).toHaveLength(2);
});

it.each([
  true,
  false,
])('上文里有多少条库里的消息、像不像这句话，召回的都与库里没有它们时一样（跨会话召回 %s）', async crossSessionRecall => {
  const now = Date.now();
  const random = mulberry32(20261222);
  // 越像这句话的越早、越多是别人说的：发言者自己近来的话不太像，靠时间与发言者两项加权才排得上
  const library = Array.from({ length: 400 }, (_, i) => {
    const age = random();
    return {
      values: at(0.2 + 0.4 * age + 0.3 * random()),
      userId: random() < age ? 'other' : 'asker',
      content: `第 ${i} 条`,
      timestamp: now - Math.round(age * 60 * 86_400_000) - i,
      order: random(),
    };
  });
  for (const count of [5, 60, 300]) {
    const present = [...library].sort((a, b) => a.order - b.order).slice(0, count);
    const recalled = async (rows: typeof library) => {
      const w = await setup(undefined, { timeWeight: 0.3, crossSessionRecall });
      for (const { values, userId, content, timestamp } of rows) await w.add(values, userId, content, timestamp);
      return w.passive(
        present.map(row => row.timestamp),
        'asker',
      );
    };
    const without = await recalled(library.filter(row => !present.includes(row)));
    expect(without).toContain('第 ');
    expect(await recalled(library), `上文 ${count} 条`).toBe(without);
  }
});
