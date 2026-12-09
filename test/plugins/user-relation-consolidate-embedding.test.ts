import { describe, expect, it } from 'vitest';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 一轮整理里的向量出自同一家 embedding 提供者：开头选中的那一家，中途偏好切到另一家也不跟过去。
// 两家的向量空间不同，混在一轮里算出的相似度没有意义。

/** 整理的模型替身：一律判不是同一个，这一轮不合并任何节点 */
const DISAGREEING_LLM = {
  models: ref<LLMModel>([
    {
      instance: {
        id: 'stub',
        capabilities: ['chat'],
        chat: async () => ({ content: '{"verdict": "different", "reason": "不是同一个"}' }),
      } as unknown as LLMModel,
      contextId: 'stub/consolidate',
    },
  ]),
  modelRef: {},
};

describe('user-relation 整理中途换了 embedding 提供者', () => {
  it('这一轮的向量都由开头选中的那一家算，记下的模型标识也是它的', async () => {
    const app = new App({ logger: silentLogger() });
    const host = app.bind({ memory, embedding, provide, services });
    await app.plugins.register(memoryInMemory, {});
    const calls: string[] = [];
    const provider = (id: string, vector: number[], onEmbed?: () => void): EmbeddingService => ({
      modelId: id,
      async embed() {
        calls.push(id);
        onEmbed?.();
        return vector;
      },
    });
    // 开头选中的是 first；它算第一条时，全局偏好切到 second
    const first = provider('first', [1, 0], () => host.services.use.prefer(embedding, 'second'));
    host.provide.use(embedding, first, { entryId: 'first', priority: 10 });
    host.provide.use(embedding, provider('second', [0, 1]), { entryId: 'second' });
    const service = new RelationService(new RelationStore(host.memory.use), undefined, host.embedding);
    const evidence = [{ sessionId: 'sess1', messageIds: ['m1'], quote: 'hello', extractedAt: Date.now() }];
    for (const name of ['红茶', '围棋', '登山']) await service.createEntity({ name, entityKind: 'thing', evidence });

    await service.consolidate({ autoLink: true, llm: DISAGREEING_LLM });

    const marks = (await service.loadAll()).entities.map(entity => entity.embeddingHash?.split('@')[1]);
    await app.stop();
    expect(calls).toEqual(['first', 'first', 'first']);
    expect(marks).toEqual(['first', 'first', 'first']);
  });
});
