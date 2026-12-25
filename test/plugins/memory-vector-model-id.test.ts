import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import {
  type VectorSearchResult,
  type VectorStoreService,
  vectorstore,
} from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionsOf, sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { inputFromLastUser } from '../fixtures/turn-input.js';
import { writeArchive } from '../fixtures/vector-archive.js';
import { holdStep } from '../helpers/hold-step.js';

// 向量只能与同一 embedding 模型算出的向量比较。换成同维度的另一模型后，新旧向量混在一起检索，召回悄悄变差。memory-vector 写入时
// 记下提供者的 modelId，检索时排除别的模型算的；没记模型的旧向量按第一次检索时记下的那个模型认

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const FIXED_VEC = [0.1, 0.2, 0.3];

function makeEmbedder(modelId: string | undefined): EmbeddingService {
  return {
    ...(modelId ? { modelId } : {}),
    async embed(): Promise<number[]> {
      return FIXED_VEC;
    },
  };
}

function hit(content: string, modelId?: string, offset = 0): VectorSearchResult {
  return {
    score: 0.9,
    metadata: { sessionId: 's-old', timestamp: BASE_TS + offset, content, ...(modelId ? { modelId } : {}) },
  };
}

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: { modelId?: string; embedder?: EmbeddingService; hits?: VectorSearchResult[] }) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(e => {
    if (e.level === 'warn') warns.push(e.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, contributions, hooks, logger, memory, services });
  await app.plugins.register(memoryInMemory);
  await host.memory.use.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  const offEmbedding = host.provide.use(embedding, opts.embedder ?? makeEmbedder(opts.modelId));
  // 召回的命中出自别的会话：会话管理在场，取用规则一律在范围内
  const hits = opts.hits ?? [];
  host.provide.use(sessionManager, sessionTableManager(sessionsOf(hits)));

  const added: Array<Record<string, unknown>> = [];
  const store: VectorStoreService = {
    async add(_vector: number[], metadata: Record<string, unknown>): Promise<void> {
      added.push(metadata);
    },
    async search(_q: number[], topK: number): Promise<VectorSearchResult[]> {
      return hits.slice(0, topK);
    },
    async size(): Promise<number> {
      return hits.length;
    },
    async clear(): Promise<void> {},
    list: async () => [],
    async save(): Promise<void> {},
    async deleteByFilter(): Promise<number> {
      return 0;
    },
  };
  host.provide.use(vectorstore, store);

  const { handlers: toolHandlers, service } = recordTools();
  host.provide.use(tools, service);
  // 会话设置是 memory-vector 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}));

  await app.plugins.register(memoryVector, {
    search: { topK: 5, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0 },
    contextExpand: { window: 0, crossSession: true },
    recallRoles: 'all',
  });
  if (app.plugins.getPlugin('@aalis/plugin-memory-vector')?.state !== 'active')
    throw new Error('plugin-memory-vector 未激活');

  /** 被动注入的检索块正文 */
  async function injected(): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '还记得我上次说的吗' },
    ];
    await assemblePromptContributions(host, { messages, sessionId: 's-cur' }, inputFromLastUser(messages));
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
    return String(block?.content ?? '');
  }

  /** memory_recall 返回的命中文本 */
  async function recalled(): Promise<string> {
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!({ query: '记忆' }, toolContext({ sessionId: 's-cur' })),
    );
    return (out.results ?? []).map((r: { text: string }) => r.text).join('\n');
  }

  /** 只清向量：这个会话的，或全部 */
  const clear = (scope: 'session' | 'all') =>
    host.hooks.use.run('memory:clear', { scope, sessionId: 's-old', types: ['vector'], results: [] }, async () => {});

  return { app, host, offEmbedding, added, warns, injected, recalled, clear };
}

describe('plugin-memory-vector: embedding 模型标识', () => {
  it('索引：新写入的 user 与 assistant 向量都带提供者的 modelId；提供者未声明时不带该键', async () => {
    for (const modelId of ['test:A', undefined]) {
      const { host, added } = await setup({ modelId });
      await writeArchive(host, {
        sessionId: 's1',
        incoming: { content: '对方的话', sessionId: 's1', platform: 'onebot', userId: 'u1' },
        archivedMessage: { role: 'user', content: '对方的话', timestamp: BASE_TS },
      });
      await writeArchive(host, {
        sessionId: 's1',
        message: { role: 'assistant', content: '我自己的回复', timestamp: BASE_TS + 1 },
      });
      for (let i = 0; i < 50 && added.length < 2; i++) await new Promise(r => setTimeout(r, 20));
      expect(added.map(m => m.role)).toEqual(['user', 'assistant']);
      if (modelId) {
        expect(added.map(m => m.modelId)).toEqual([modelId, modelId]);
      } else {
        expect(added.some(m => 'modelId' in m)).toBe(false);
      }
    }
  });

  it('算向量途中同一个 id 换了新实例：记下的 modelId 出自算这条向量的那一家', async () => {
    const { entered, wait, release } = holdStep();
    const slow: EmbeddingService = {
      modelId: 'test:A',
      async embed() {
        await wait();
        return FIXED_VEC;
      },
    };
    const { host, offEmbedding, added } = await setup({ embedder: slow });
    await writeArchive(host, {
      sessionId: 's1',
      incoming: { content: '对方的话', sessionId: 's1', platform: 'onebot', userId: 'u1' },
      archivedMessage: { role: 'user', content: '对方的话', timestamp: BASE_TS },
    });
    await entered;
    offEmbedding();
    host.provide.use(embedding, makeEmbedder('test:B'));
    release();
    for (let i = 0; i < 50 && added.length < 1; i++) await new Promise(r => setTimeout(r, 20));
    expect(added.map(m => m.modelId)).toEqual(['test:A']);
  });

  it('换模型：别的模型算的不再召回，同模型的照常召回；告警恰好一次，写明怎样重建', async () => {
    const { injected, recalled, warns } = await setup({
      modelId: 'test:B',
      hits: [hit('旧模型记忆', 'test:A', 1), hit('第三模型记忆', 'test:C', 2), hit('新模型记忆', 'test:B', 3)],
    });

    for (const text of [await injected(), await recalled(), await injected()]) {
      expect(text).toContain('新模型记忆');
      expect(text).not.toContain('旧模型记忆');
      expect(text).not.toContain('第三模型记忆');
    }

    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('test:B');
    expect(warns[0]).toContain('test:A');
    expect(warns[0]).toContain('test:C');
    expect(warns[0]).toContain('清空向量库');
  });

  it('没记模型的旧向量：第一次检索时记下当时的模型，换了模型就排除，换回来又召回得到；全部清空向量之后重新记', async () => {
    const { host, injected, recalled, clear } = await setup({
      modelId: 'test:A',
      hits: [hit('没记模型的记忆'), hit('新模型记忆', 'test:B', 1)],
    });
    for (const text of [await injected(), await recalled()]) expect(text).toContain('没记模型的记忆');
    const off = host.provide.use(embedding, makeEmbedder('test:B'), { priority: 10, entryId: 'root/zz-embed-b' });
    for (const text of [await injected(), await recalled()]) {
      expect(text).toContain('新模型记忆');
      expect(text).not.toContain('没记模型的记忆');
    }
    off();
    expect(await injected()).toContain('没记模型的记忆');

    await clear('session');
    expect(await host.memory.use.getMetadata('memory-vector', 'legacy-model')).toEqual({ modelId: 'test:A' });
    await clear('all');
    expect(await host.memory.use.getMetadata('memory-vector', 'legacy-model')).toBeUndefined();
  });

  it('记那个模型的标记读写不成：照常召回，记一条日志', async () => {
    const { host, injected, recalled, warns } = await setup({ modelId: 'test:A', hits: [hit('没记模型的记忆')] });
    vi.spyOn(host.services.use.get(memory)!, 'saveMetadata').mockRejectedValue(new Error('ENOSPC'));
    for (const text of [await injected(), await recalled()]) expect(text).toContain('没记模型的记忆');
    expect(warns).toHaveLength(2);
  });

  it('运行中途换提供者：两条检索路径都按新提供者的 modelId 过滤；换到的模型再告警一次', async () => {
    const { host, injected, recalled, warns } = await setup({
      modelId: 'test:B',
      hits: [hit('乙模型记忆', 'test:B', 1), hit('丙模型记忆', 'test:C', 2)],
    });

    for (const text of [await injected(), await recalled()]) {
      expect(text).toContain('乙模型记忆');
      expect(text).not.toContain('丙模型记忆');
    }
    expect(warns).toHaveLength(1);

    // 更高优先级的提供者接手，之后算查询向量的是 test:C。
    // 同一上下文有意再登记一个提供者，显式 entryId 让它与前一条各有各的条目 id
    host.provide.use(embedding, makeEmbedder('test:C'), { priority: 10, entryId: 'root/zz-embed-c' });
    for (const text of [await injected(), await recalled(), await injected()]) {
      expect(text).toContain('丙模型记忆');
      expect(text).not.toContain('乙模型记忆');
    }
    expect(warns, '告警按当前模型去重：换到 test:C 再告警一次，之后不重复').toHaveLength(2);
    expect(warns[1]).toContain('test:C');
    expect(warns[1]).toContain('test:B');
  });

  it('提供者未声明 modelId：不按模型过滤', async () => {
    const { injected, warns } = await setup({
      hits: [hit('没记模型的记忆'), hit('甲模型记忆', 'test:A', 1), hit('乙模型记忆', 'test:B', 2)],
    });

    const block = await injected();
    expect(block).toContain('没记模型的记忆');
    expect(block).toContain('甲模型记忆');
    expect(block).toContain('乙模型记忆');
    expect(warns).toEqual([]);
  });
});
