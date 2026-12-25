import { describe, expect, it, vi } from 'vitest';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { provide, services } from '../../packages/core/src/index.js';
import { RelationService } from '../../packages/plugin-user-relation/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import { createEntity, makeStore, putEntity, putEvent } from '../fixtures/user-relation.js';
import { turnsDuring } from '../helpers/event-loop.js';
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
    const { app, store } = await makeStore();
    const host = app.bind({ embedding, provide, services });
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
    const service = new RelationService(store, silentLogger(), host.embedding);
    const evidence = [{ sessionId: 'sess1', messageIds: ['m1'], quote: 'hello', extractedAt: Date.now() }];
    for (const name of ['红茶', '围棋', '登山']) await createEntity(service, { name, entityKind: 'thing', evidence });

    await service.consolidate({ autoLink: true, llm: DISAGREEING_LLM });

    const marks = (await service.loadAll()).entities.map(entity => entity.embeddingHash?.split('@')[1]);
    expect(calls).toEqual(['first', 'first', 'first']);
    expect(marks).toEqual(['first', 'first', 'first']);
  });
});

it('同类和跨类的候选都命中子串时不请求向量', async () => {
  const { store } = await makeStore();
  const embed = vi.fn(async () => [1, 0]);
  const service = new RelationService(store, silentLogger(), ref([{ contextId: 'vector', instance: { embed } }]));
  for (const name of ['红茶会', '红茶会场']) await createEntity(service, { name, entityKind: 'topic', evidence: [] });
  await createEntity(service, { name: '红茶会场地', entityKind: 'place', evidence: [] });
  const { aliasCandidates } = await service.consolidate({ autoLink: true, llm: DISAGREEING_LLM });
  expect(aliasCandidates).toHaveLength(3);
  expect(embed).not.toHaveBeenCalled();
});

it('宽召回先按类别再跨类配对，两档余弦阈值均含边界，每个实体只取一次向量', async () => {
  const { store } = await makeStore();
  const calls: string[] = [];
  const vectors = new Map<string, number[]>();
  for (const [id, name, entityKind, cos] of [
    ['a', '红茶', 'topic', 1],
    ['aa', '-', 'topic', 0],
    ['ab', '雨天', 'topic', null],
    ['b', '红茶会', 'work', 0.9],
    ['c', '远足', 'topic', 0.86],
    ['d', '红茶会场', 'topic', 0],
    ['e', '夏日', 'work', 0.88],
  ] as const) {
    await putEntity(store, {
      id,
      name,
      entityKind,
      firstSeenAt: 1,
      lastReinforcedAt: Date.now(),
      lastMentionedAt: 1,
      mentionCount: 1,
      evidence: [],
      weight: 1,
    });
    vectors.set(name, cos === null ? [] : [cos, Math.sqrt(1 - cos * cos)]);
  }
  const embed = async (text: string) => {
    calls.push(text);
    return vectors.get(text)!;
  };
  const service = new RelationService(store, silentLogger(), ref([{ contextId: 'vector', instance: { embed } }]));
  const { aliasCandidates, llmRejected } = await service.consolidate({
    autoLink: true,
    llm: DISAGREEING_LLM,
    lowScoreThreshold: 0.1,
  });
  // 首次同时请求两端向量时，两端的先后顺序不限。
  expect(calls.slice(0, 2).sort()).toEqual(['红茶', '雨天']);
  expect(calls.slice(2, 4)).toEqual(['远足', '红茶会场']);
  expect(calls.slice(4).sort()).toEqual(['夏日', '红茶会']);
  expect(aliasCandidates.map(pair => pair.reason)).toEqual([
    'embedding 相似（cos=0.86）：红茶 ↔ 远足',
    '名称子串包含：红茶 ↔ 红茶会场',
    'embedding 相似（cos=1.00）：红茶会 ↔ 夏日',
    '跨 kind embedding 相似（topic↔work，cos=0.90）：红茶 ↔ 红茶会',
    '跨 kind embedding 相似（work↔topic，cos=1.00）：红茶会 ↔ 远足',
    '跨 kind 子串包含（work↔topic）：红茶会 ↔ 红茶会场',
    '跨 kind embedding 相似（topic↔work，cos=1.00）：远足 ↔ 夏日',
  ]);
  expect(llmRejected).toBe(aliasCandidates.length);
});

// 几千个事件、实体的向量两两比要连着算几秒
describe.each(['event', 'entity'] as const)('向量两两比（%s）', kind => {
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };

  /** 六个名字各不相干、向量都相同的节点；跑一遍查重（实体是整理），交回跑的结果与模型替身 */
  async function compare(
    signal?: AbortSignal,
    onTurn?: (turn: number) => unknown,
    embedders = [{ contextId: 'v', instance: { modelId: 'm', embed: async () => [1, 0] } }],
  ) {
    const { store } = await makeStore();
    const embedding = ref<EmbeddingService>(embedders);
    const service = new RelationService(store, silentLogger(), embedding, signal);
    for (const [i, name] of [...'甲乙丙丁戊己'].entries())
      if (kind === 'event') await putEvent(store, { ...at, id: `n${i}`, title: name, sessionScope: 's' });
      else await putEntity(store, { ...at, id: `n${i}`, name, entityKind: 'topic' });
    const chat = vi.fn(async () => ({ content: '{"isSame":true,"verdict":"same"}' }));
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    const work = turnsDuring<unknown>(
      () => (kind === 'event' ? service.findEventDuplicates({ llm }) : service.consolidate({ autoLink: true, llm })),
      onTurn,
    );
    return { work, chat, store };
  }

  it('每比一行让出一次事件循环', async () => {
    const { work } = await compare();
    expect((await work).turns).toBeGreaterThanOrEqual(5);
  });

  it.runIf(kind === 'entity')('没有向量服务、只比名称时同样每行让出一次', async () => {
    const { work } = await compare(undefined, undefined, []);
    expect((await work).turns).toBeGreaterThanOrEqual(5);
  });

  it('停用后停在这一行，抛中止原因，不问模型、不改图', async () => {
    const stop = new AbortController();
    const reason = new Error('停用');
    const { work, chat, store } = await compare(stop.signal, () => stop.abort(reason));
    await expect(work).rejects.toMatchObject({ cause: reason });
    expect(chat).not.toHaveBeenCalled();
    const graph = await store.loadAll();
    expect(graph.events.length + graph.entities.length).toBe(6);
  });
});
