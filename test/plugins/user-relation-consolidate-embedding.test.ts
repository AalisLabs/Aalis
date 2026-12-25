import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import { provide, services } from '../../packages/core/src/index.js';
import { HIERARCHY_BATCH } from '../../packages/plugin-user-relation/src/consolidate-llm.js';
import { RelationService } from '../../packages/plugin-user-relation/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import { makeStore } from '../fixtures/user-relation.js';
import { busyClock, turnsDuring } from '../helpers/event-loop.js';
import { stream } from '../helpers/interleave.js';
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
    for (const name of ['红茶', '围棋', '登山']) await service.createEntity({ name, entityKind: 'thing', evidence });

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
  for (const name of ['红茶会', '红茶会场']) await service.createEntity({ name, entityKind: 'topic', evidence: [] });
  await service.createEntity({ name: '红茶会场地', entityKind: 'place', evidence: [] });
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
    await store.upsertEntity({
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

// 事件与实体各自两两比：图大又配了向量模型时要算几百万次余弦，连着占住进程满 50 毫秒就让出一次事件循环
describe('两两比的循环按时让出事件循环', () => {
  afterEach(() => vi.restoreAllMocks());

  const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };
  type Vectors = (text: string) => number[] | undefined;
  /** 图存在内存里：读写只等微任务，不让出事件循环 */
  async function setup(vectors?: Vectors, signal?: AbortSignal) {
    const { store } = await makeStore();
    const embedding =
      vectors &&
      ref<EmbeddingService>([
        { contextId: 'vector', instance: { modelId: 'm', embed: async text => vectors(text.split('\n')[0]) ?? [] } },
      ]);
    return { store, service: new RelationService(store, silentLogger(), embedding, signal) };
  }
  const agreeing = () => {
    const chat = vi.fn(async () => ({ content: '{"isSame":true,"verdict":"same"}' }));
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    return { chat, llm: { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} } };
  };

  it.each([
    ['没有向量', undefined],
    ['有向量', () => [1, 0]],
  ])('事件（%s）：每满 50 毫秒让出一圈，没满时不让出', async (_, vectors) => {
    const { store, service } = await setup(vectors);
    for (let i = 0; i < 12; i++) await store.upsertEvent({ ...at, id: `v${i}`, title: `第${i}场`, sessionScope: 's' });
    const run = () => turnsDuring(() => service.findEventDuplicates());
    busyClock(0);
    expect((await run()).turns).toBe(0);
    busyClock(50);
    const { turns } = await run();
    expect(turns).toBeGreaterThanOrEqual(11);
    // 从上次让出算起：看两次忙了 98 毫秒，隔一次让出一圈
    busyClock(49);
    expect((await run()).turns).toBeLessThanOrEqual(Math.ceil(turns / 2));
  });

  // 圈数从别的让出处也凑得够，看的是每次比较各落在第几圈。实体每比一对让出一次，看头一个：它在同一行里与每一个都比；事件每比
  // 完一行让出一次，看末一件：每行都与它比一次
  it.each([
    ['实体', 'entity', 0],
    ['事件', 'event', 5],
  ] as const)('%s两两比向量，每次比较都落在不同的圈里', async (_, kind, watched) => {
    const names = [...'甲乙丙丁戊己'];
    let turn = 0;
    const compared: number[] = [];
    const { store, service } = await setup(name => {
      const at = names.indexOf(name);
      const vector = names.map((_name, i) => Number(i === at));
      const [first] = vector;
      const read = () => {
        compared.push(turn);
        return first;
      };
      return at === watched ? Object.defineProperty(vector, 0, { get: read, enumerable: true }) : vector;
    });
    for (const [i, name] of names.entries())
      if (kind === 'event') await store.upsertEvent({ ...at, id: `n${i}`, title: name, sessionScope: 's' });
      else await store.upsertEntity({ ...at, id: `n${i}`, name, entityKind: 'topic' });
    busyClock(50);
    await turnsDuring<unknown>(
      () =>
        kind === 'event'
          ? service.findEventDuplicates()
          : service.consolidate({ autoLink: true, llm: DISAGREEING_LLM }),
      now => (turn = now),
    );
    expect(new Set(compared).size).toBeGreaterThanOrEqual(5);
  });

  it('事件：读向量期间也让出（从存储同步读几千条向量同样占住进程）', async () => {
    const { store, service } = await setup(() => [1, 0]);
    // 各在各的会话作用域里，没有要比的对
    for (let i = 0; i < 17; i++)
      await store.upsertEvent({ ...at, id: `v${i}`, title: `第${i}场`, sessionScope: `s${i}` });
    busyClock(50);
    expect((await turnsDuring(() => service.findEventDuplicates())).turns).toBeGreaterThanOrEqual(3);
  });

  it('实体：每满 50 毫秒让出一圈，没满时不让出', async () => {
    const { store, service } = await setup(() => [1, 0]);
    for (let i = 0; i < 6; i++)
      await store.upsertEntity({ ...at, id: `e${i}`, name: '甲乙丙丁戊己'[i], entityKind: 'topic' });
    const run = () => turnsDuring(() => service.consolidate({ autoLink: true, llm: DISAGREEING_LLM }));
    busyClock(0);
    expect((await run()).turns).toBe(0);
    busyClock(50);
    // 同类里 15 对，每对之前让出一圈
    expect((await run()).turns).toBeGreaterThanOrEqual(15);
  });

  it.each([
    // 同类、跨类各比一遍，再加层级推断的一遍
    ['按名字两两比', { autoLink: true, llm: DISAGREEING_LLM }, 120],
    ['层级推断找候选', {}, 40],
  ])('没有向量模型时，实体%s也让出', async (_, opts, least) => {
    const { store, service } = await setup();
    for (let i = 0; i < 40; i++)
      await store.upsertEntity({ ...at, id: `e${i}`, name: `茶馆${100 + i}号`, entityKind: 'topic' });
    // 名字短、谁都包含不了：不让它给不出候选就跳过
    await store.upsertEntity({ ...at, id: 'long', name: '很长很长的名字', entityKind: 'topic' });
    busyClock(50);
    expect((await turnsDuring(() => service.consolidate(opts))).turns).toBeGreaterThanOrEqual(least);
  });

  const named = (names: string[]) => (store: Awaited<ReturnType<typeof setup>>['store']) =>
    Promise.all(names.map((name, i) => store.upsertEntity({ ...at, id: `e${i}`, name, entityKind: 'topic' })));
  const held = (scopes: string[]) => (store: Awaited<ReturnType<typeof setup>>['store']) =>
    Promise.all(
      scopes.map((sessionScope, i) => store.upsertEvent({ ...at, id: `v${i}`, title: '周末爬山', sessionScope })),
    );
  const nested = named(['茶馆东', '茶馆东街', '茶馆东街口', '茶馆东街口上', '茶馆东街口上面']);
  it.each([
    ['名字相同的实体', named(Array(5).fill('茶馆')), 10, undefined],
    ['名字包含的实体', nested, 10, undefined],
    ['名字包含的实体（层级推断）', nested, 10, true],
    ['同一会话里标题相同的事件', held(Array(5).fill('s')), 10, undefined],
    ['与全局事件同名的各会话事件', held(['global', 's0', 's1', 's2', 's3']), 4, undefined],
  ])('都判过否的%s：逐对查否决缓存时让出，查完到下一次读图之间也让出', async (_, seed, pairs, hierarchy) => {
    const { store, service } = await setup();
    await seed(store);
    const content = JSON.stringify({
      verdict: 'different',
      reason: '两回事',
      pairs: Array.from({ length: pairs }, (_pair, index) => ({ index, isPartOf: false })),
    });
    const instance = { id: 'stub', capabilities: ['chat'], chat: async () => ({ content }) } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    const run = () => service.consolidate({ autoLink: true, llm, lowScoreThreshold: 0 });
    await run();
    let turn = 0;
    const looked: number[] = [];
    const get = store.getMergeReject.bind(store);
    vi.spyOn(store, 'getMergeReject').mockImplementation((a, b, partOf) => {
      if (partOf === hierarchy) looked.push(turn);
      return get(a, b, partOf);
    });
    const read: number[] = [];
    const loadAll = store.loadAll.bind(store);
    vi.spyOn(store, 'loadAll').mockImplementation(() => {
      read.push(turn);
      return loadAll();
    });
    busyClock(50);
    await turnsDuring(run, now => (turn = now));
    expect(looked).toHaveLength(pairs);
    expect(new Set(looked).size).toBe(pairs);
    expect(looked.filter(at => read.includes(at))).toEqual([]);
  });

  it.each([
    ['没有共享前缀的', []],
    ['三簇共享前缀的', ['三角洲东', '三角洲西', '方舟行一', '方舟行二', '星海图上', '星海图下']],
  ])('整理各步读图之前、共同父实体各簇之间都让出（%s）', async (_, siblings) => {
    const { store, service } = await setup();
    // 一个待重写摘要的、一对名字包含的、一场活动：每一步都走到，都不合并、不建边
    for (const [i, name] of ['甲', '山海经', '图山海经', ...siblings].entries())
      await store.upsertEntity({ ...at, id: `e${i}`, name, entityKind: 'topic', summaryStale: i === 0 || undefined });
    await store.upsertEvent({ ...at, id: 'v', title: '周末爬山', sessionScope: 's' });
    let turn = 0;
    const count = () => {
      turn++;
      timer = setImmediate(count);
    };
    let timer = setImmediate(count);
    onTestFinished(() => clearImmediate(timer));
    /** 各次读图、各次问共同父实体时事件循环转到第几圈 */
    const reads: number[] = [];
    const asked: number[] = [];
    const loadAll = store.loadAll.bind(store);
    vi.spyOn(store, 'loadAll').mockImplementation(() => {
      reads.push(turn);
      return loadAll();
    });
    const chat = async ({ messages }: ChatModelRequest) => {
      if (String(messages[1].content).startsWith('候选父实体名')) asked.push(turn);
      return { content: '[]' };
    };
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    busyClock(50);
    await service.consolidate({ autoLink: true, llm, lowScoreThreshold: 2 });
    // 找没并完的别名边、开头、折叠、重写摘要前后、层级推断之后、事件查重
    expect(reads).toHaveLength(7);
    expect(new Set(reads).size).toBe(7);
    expect(asked).toHaveLength(siblings.length / 2);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('层级推断：查各对判没判过否时让出，两批之间也让出', async () => {
    const { store, service } = await setup();
    const count = HIERARCHY_BATCH * 2;
    for (let i = 0; i <= count; i++)
      await store.upsertEntity({ ...at, id: `e${i}`, name: i ? `山海经${100 + i}` : '山海经', entityKind: 'topic' });
    let asked = 0;
    /** 问了几批之后事件循环转过 */
    const turned = new Set<number>();
    const chat = async () => {
      asked++;
      setImmediate(() => turned.add(asked));
      return {
        content: JSON.stringify({ pairs: Array.from({ length: count }, (_, index) => ({ index, isPartOf: false })) }),
      };
    };
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    busyClock(50);
    await service.consolidate({ llm });
    expect(asked).toBe(2);
    expect(turned).toContain(1);
    // 都判过否：只逐对查，每对之前让出一圈
    expect((await turnsDuring(() => service.consolidate({ llm }))).turns).toBeGreaterThanOrEqual(count);
    expect(asked).toBe(2);
  });

  it('停用（中止信号断开）后停在让出处，抛中止原因，不再问模型、不改图', async () => {
    for (const kind of ['event', 'entity'] as const) {
      const stop = new AbortController();
      const reason = new Error('停用');
      const { store, service } = await setup(kind === 'entity' ? () => [1, 0] : undefined, stop.signal);
      for (const i of [0, 1, 2])
        if (kind === 'event') await store.upsertEvent({ ...at, id: `v${i}`, title: '周末爬山', sessionScope: 's' });
        else await store.upsertEntity({ ...at, id: `e${i}`, name: '甲乙丙'[i], entityKind: 'topic' });
      const { chat, llm } = agreeing();
      busyClock(50);
      const work = turnsDuring<unknown>(
        () => (kind === 'event' ? service.findEventDuplicates({ llm }) : service.consolidate({ autoLink: true, llm })),
        () => stop.abort(reason),
      );
      await expect(work).rejects.toBe(reason);
      expect(chat).not.toHaveBeenCalled();
      const graph = await store.loadAll();
      expect(graph.events.length + graph.entities.length).toBe(3);
    }
  });

  it.each([
    'event',
    'entity',
  ] as const)('合并（%s）：两次合并之间让出；停用后停在让出处，之前并好的留着', async kind => {
    for (const stopping of [false, true]) {
      const stop = new AbortController();
      const reason = new Error('停用');
      const { store, service } = await setup(kind === 'entity' ? () => [1, 0] : undefined, stop.signal);
      for (const i of [0, 1, 2, 3])
        if (kind === 'event') await store.upsertEvent({ ...at, id: `n${i}`, title: '周末爬山', sessionScope: 's' });
        else await store.upsertEntity({ ...at, id: `n${i}`, name: '甲乙丙丁'[i], entityKind: 'topic' });
      const { llm } = agreeing();
      const merge = service.mergeAlias.bind(service);
      /** 并了几个之后事件循环转过 */
      const turned = new Set<number>();
      let merged = 0;
      vi.spyOn(service, 'mergeAlias').mockImplementation(async opts => {
        const done = await merge(opts);
        merged++;
        if (stopping && merged === 2) stop.abort(reason);
        setImmediate(() => turned.add(merged));
        return done;
      });
      busyClock(50);
      const work = service.consolidate({ autoLink: true, llm, lowScoreThreshold: 0 });
      if (stopping) await expect(work).rejects.toBe(reason);
      else await work;
      expect([...turned].slice(0, 2)).toEqual([1, 2]);
      const graph = await store.loadAll();
      expect(graph.events.length + graph.entities.length).toBe(stopping ? 2 : 1);
    }
  });

  it('让出的一段够别的会话走完一串读写：合并期间三十次来回，并完两个之内走完', async () => {
    const { store, service } = await setup();
    for (let i = 0; i < 8; i++) await store.upsertEvent({ ...at, id: `v${i}`, title: '周末爬山', sessionScope: 's' });
    const merge = service.mergeAlias.bind(service);
    let merged = 0;
    let others: Promise<number> | undefined;
    vi.spyOn(service, 'mergeAlias').mockImplementation(opts => {
      others ??= (async () => {
        for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
        return merged;
      })();
      merged++;
      return merge(opts);
    });
    // 让出的一毫秒当一圈，别的会话每圈走一次来回：不看机器多忙
    busyClock(50, ms => ms);
    await service.consolidate({ autoLink: true, llm: agreeing().llm });
    expect(merged).toBe(7);
    expect(await others).toBeLessThanOrEqual(2);
  });

  it('等向量服务回来的时间不算占住进程，不为它让出', async () => {
    // 每算一条向量过去 60 毫秒，事件循环都闲着
    let elapsed = 0;
    const embed = vi.fn(async () => {
      elapsed += 60;
      return [1, 0];
    });
    const { store } = await makeStore();
    const embedding = ref<EmbeddingService>([{ contextId: 'vector', instance: { modelId: 'm', embed } }]);
    const service = new RelationService(store, silentLogger(), embedding);
    for (let i = 0; i < 4; i++)
      await store.upsertEntity({ ...at, id: `e${i}`, name: '甲乙丙丁'[i], entityKind: 'topic' });
    const start = Date.now();
    vi.spyOn(performance, 'eventLoopUtilization').mockImplementation(from => ({
      active: 0,
      idle: elapsed - (from?.idle ?? 0),
      utilization: 0,
    }));
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    vi.spyOn(Date, 'now').mockImplementation(() => start + elapsed);
    const waits = vi.spyOn(globalThis, 'setTimeout');
    await service.consolidate({ autoLink: true, llm: DISAGREEING_LLM });
    expect(embed).toHaveBeenCalledTimes(4);
    expect(waits).not.toHaveBeenCalled();
  });

  it.each([
    ['event', '让出'],
    ['entity', '让出'],
    ['entity', '读图'],
  ] as const)('合并途中清空了图（%s，正在%s）：不再写入，整理照常结束', async (kind, during) => {
    const { store, service } = await setup(kind === 'entity' ? () => [1, 0] : undefined);
    for (const i of [0, 1, 2, 3])
      if (kind === 'event') await store.upsertEvent({ ...at, id: `n${i}`, title: '周末爬山', sessionScope: 's' });
      else await store.upsertEntity({ ...at, id: `n${i}`, name: '甲乙丙丁'[i], entityKind: 'topic' });
    const merge = service.mergeAlias.bind(service);
    const loadAll = store.loadAll.bind(store);
    let clearing: Promise<unknown> | undefined;
    vi.spyOn(service, 'mergeAlias').mockImplementation(async opts => {
      const done = await merge(opts);
      const clear = () => store.clearAll(silentLogger());
      if (during === '让出') clearing ??= new Promise(resolve => setImmediate(resolve)).then(clear);
      else
        vi.spyOn(store, 'loadAll').mockImplementationOnce(async () => {
          const graph = await loadAll();
          clearing = clear();
          await clearing;
          return graph;
        });
      return done;
    });
    busyClock(50);
    await service.consolidate({ autoLink: true, llm: agreeing().llm, lowScoreThreshold: 0 });
    await clearing;
    expect(await store.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
  });

  it('让出期间改了名的事件、实体：照开头的图比，落笔时核对当前的图，不合并', async () => {
    for (const kind of ['event', 'entity'] as const) {
      const { store, service } = await setup(kind === 'entity' ? () => [1, 0] : undefined);
      const names = kind === 'event' ? ['周末爬山', '周末爬山去'] : ['甲', '乙'];
      for (const [i, name] of names.entries())
        if (kind === 'event') await store.upsertEvent({ ...at, id: `n${i}`, title: name, sessionScope: 's' });
        else await store.upsertEntity({ ...at, id: `n${i}`, name, entityKind: 'topic' });
      const { chat, llm } = agreeing();
      busyClock(50);
      // 实体两两比用找过没并完的别名边之后读到的图，事件用再往后、折叠之后它自己读的那份
      const reads = vi.spyOn(store, 'loadAll');
      let renamed: Promise<unknown> | undefined;
      const { result } = await turnsDuring(
        () => service.consolidate({ autoLink: true, llm, lowScoreThreshold: 0 }),
        () => {
          if (reads.mock.calls.length < (kind === 'event' ? 4 : 2)) return;
          renamed ??= service.renameNode({ kind, id: 'n1', newName: '围棋比赛' });
        },
      );
      await renamed;
      expect(chat).toHaveBeenCalled();
      expect(result).toMatchObject({ llmVerified: 0, eventDuplicatesMerged: 0, aliasEdgesCreated: 0 });
      const graph = await store.loadAll();
      expect([...graph.events.map(e => e.title), ...graph.entities.map(e => e.name)].sort()).toEqual(
        [names[0], '围棋比赛'].sort(),
      );
    }
  });

  it('随机的图上，让出与不让出的结果逐位相同', async () => {
    for (let seed = 0; seed < 12; seed++) {
      const { int, chance } = stream(seed);
      const word = (n: number) => Array.from({ length: n }, () => '山水风月花鸟'[int(6)]).join('');
      const events = Array.from({ length: 10 }, (_, i) => ({ id: `v${i}`, title: word(3), scope: `s${int(2)}` }));
      const entities = Array.from({ length: 8 }, (_, i) => ({
        id: `e${i}`,
        name: word(3),
        kind: ['topic', 'work'][int(2)],
      }));
      const links = Array.from({ length: 24 }, () => [int(4), int(10)]);
      const vectors = new Map(
        [...events.map(e => e.title), ...entities.map(e => e.name)].map(name => [name, [1 + int(9), int(9), int(9)]]),
      );
      const silent = new Set([...vectors.keys()].filter(() => chance(0.1)));
      const run = async (step: number) => {
        const { store, service } = await setup(name => (silent.has(name) ? [] : vectors.get(name)));
        for (const { id, title, scope } of events) await store.upsertEvent({ ...at, id, title, sessionScope: scope });
        for (const { id, name, kind } of entities)
          await store.upsertEntity({ ...at, id, name, entityKind: kind as 'topic' });
        for (const p of [0, 1, 2, 3]) await service.observePerson('p', String(p));
        for (const [n, [p, v]] of links.entries())
          await store.upsertEdge({
            ...at,
            id: `d${n}`,
            kind: 'person-event',
            fromPersonId: `p:${p}`,
            toEventId: `v${v}`,
            role: 'participant',
          });
        busyClock(step);
        const found = await turnsDuring(() => service.findEventDuplicates());
        const tidied = await turnsDuring(() => service.consolidate({ autoLink: true, llm: DISAGREEING_LLM }));
        vi.restoreAllMocks();
        return { turns: [found.turns, tidied.turns], results: [found.result, tidied.result] };
      };
      const [straight, sliced] = [await run(0), await run(50)];
      expect(straight.turns).toEqual([0, 0]);
      expect(Math.min(...sliced.turns)).toBeGreaterThan(0);
      expect(sliced.results).toEqual(straight.results);
    }
  });
});
