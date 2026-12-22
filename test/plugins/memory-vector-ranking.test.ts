import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
const sessionId = 'webui:a';
async function setup(topK?: number) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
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
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(vector, { search: { timeWeight: 0, topK }, contextExpand: { window: 0 } });
  const recall = handlers.get('memory_recall')!;
  let timestamp = 1;
  return {
    search,
    add: (values: number[], userId: string, content: string) =>
      store.add(values, {
        sessionId,
        modelId: 'sample',
        role: 'user',
        timestamp: timestamp++,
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
        await recall({ query: '历史', scope: 'session', topK: limit }, { sessionId, platform: 'webui', userId }),
      );
    },
    async passive() {
      const spec = host.contributions.use.collect('agent:prompt').find(v => v.spec.id === 'memory-vector')!.spec;
      const archived = { role: 'user' as const, content: '历史' };
      const inputs = [turnInput({ sessionId, platform: 'webui', content: archived.content }, archived)];
      const messages = [{ role: 'user' as const, content: '上文', timestamp: 1000 }];
      return spec.build({ sessionId, inputs, messages, platform: 'webui', dryRun: false, tools: new Set() });
    },
  };
}

it('对自己的负相似度命中加权不应让原本排第一的消息反而落后', async () => {
  const w = await setup();
  await w.add([-0.1, Math.sqrt(0.99)], 'a', '自己的消息');
  await w.add([-0.15, Math.sqrt(1 - 0.15 ** 2)], 'b', '别人的消息');
  const winner = async (id: string) => (await w.recall(id, 1)).results[0];
  expect((await winner('c')).text).toContain('自己的消息');
  expect(await winner('a')).toMatchObject({ text: expect.stringContaining('自己的消息'), score: -0.05 });
  expect(await winner('b')).toMatchObject({ text: expect.stringContaining('别人的消息'), score: -0.075 });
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
