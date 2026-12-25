import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { clearMetadataNamespaces, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { services } from '../../packages/core/src/index.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import {
  RELATION_NAMESPACE,
  RELATION_VECTOR_NAMESPACE,
  RelationStore,
} from '../../packages/plugin-user-relation/src/store.js';
import type { EvidenceRef, PersonEntityEdge, RelationEdge } from '../../packages/plugin-user-relation/src/types.js';
import {
  effectiveWeight,
  foldRoleEdges,
  mergeEvidence,
  mergeTwoEdges,
  trimEvidence,
} from '../../packages/plugin-user-relation/src/utils.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { stoppable } from '../fixtures/stoppable-memory.js';
import { ev, makeService } from '../fixtures/user-relation.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { stream } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 加大种子数：AALIS_FUZZ_SEEDS=2000；复现单个种子：AALIS_FUZZ_SEED=38
const ONE = Number(process.env.AALIS_FUZZ_SEED);
const SEEDS = Number(process.env.AALIS_FUZZ_SEEDS) || 120;
const FROM = Number(process.env.AALIS_FUZZ_FROM) || 1;
const seeds = ONE ? [ONE] : Array.from({ length: SEEDS }, (_, i) => FROM + i);

const NAMESPACES = [RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE];
const NOW = 1_000_000;
const ALIAS_OF = { relationType: 'is-alias-of', evidence: [ev()] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

/**
 * 甲、乙（kind 说的那类节点）各有一批边的一张图：证据、权重常常相同，证据有的多过留得下的条数；同一对端点之间的几条是没折叠过的
 * 旧数据，乙上还有合并途中要改指、并掉、删掉的各种
 */
function randomGraph(seed: number, kind: 'entity' | 'event'): MetadataOp[] {
  const { int, chance, pick } = stream(seed);
  const evidence = (): EvidenceRef[] =>
    Array.from({ length: chance(0.2) ? 8 + int(6) : int(4) }, () => {
      const first = int(5);
      return {
        sessionId: pick(['s1', 's2']),
        messageIds: Array.from({ length: 1 + int(3) }, (_, i) => `m${first + i}`),
        extractedAt: int(30),
        quote: pick([undefined, '<原话甲>', '<原话乙>']),
      };
    });
  const node = (id: string) => ({
    id,
    weight: 0.5,
    evidence: evidence(),
    firstSeenAt: 1,
    lastReinforcedAt: int(5),
    lastMentionedAt: 1,
    mentionCount: 1,
    embeddingHash: 'h',
  });
  const ops: MetadataOp[] = [];
  const put = (namespace: string, key: string, data: Record<string, unknown>) =>
    ops.push({ op: 'put', namespace, key, data });
  const entities = kind === 'entity' ? ['甲', '乙', '丙'] : ['丙', '丁'];
  const events = kind === 'event' ? ['甲', '乙', '丙'] : ['丙', '丁'];
  const ids = { entity: entities.map(id => `en-${id}`), event: events.map(id => `ev-${id}`) };
  for (const id of ids.entity) put(RELATION_NAMESPACE, `entity:${id}`, { ...node(id), name: id, entityKind: 'thing' });
  for (const id of ids.event)
    put(RELATION_NAMESPACE, `event:${id}`, { ...node(id), title: id, sessionScope: 'global' });
  for (const kindOf of ['entity', 'event'] as const)
    for (const id of ids[kindOf]) put(RELATION_VECTOR_NAMESPACE, `${kindOf}:${id}`, { v: [1], h: 'h' });
  for (let i = 0; i < 2; i++) {
    const [aId, bId] = [pick(ids[kind]), pick(ids[kind])].sort();
    put(RELATION_NAMESPACE, `merge-reject:${aId}|${bId}`, { aId, bId, reason: '不同' });
  }
  const shapes = [
    () => ({
      kind: 'person-event',
      fromPersonId: `p:${int(2)}`,
      toEventId: pick(ids.event),
      role: pick(['participant', 'initiator', 'witness', 'target']),
    }),
    () => ({
      kind: 'person-entity',
      fromPersonId: `p:${int(2)}`,
      toEntityId: pick(ids.entity),
      role: pick(['mentioned', 'enthusiast', 'owner']),
    }),
    () => ({
      kind: 'event-entity',
      fromEventId: pick(ids.event),
      toEntityId: pick(ids.entity),
      relationType: pick(['about', 'related', 'part-of', 'uses', 'at']),
      directed: true,
    }),
    () => ({
      kind: 'event-event',
      fromEventId: pick(ids.event),
      toEventId: pick(ids.event),
      relationType: pick(['related', 'follows', 'is-alias-of']),
      directed: chance(0.5),
    }),
    () => ({
      kind: 'entity-entity',
      fromEntityId: pick(ids.entity),
      toEntityId: pick(ids.entity),
      relationType: pick(['related', 'part-of', 'is-alias-of']),
      directed: chance(0.5),
    }),
  ];
  for (let i = 4 + int(14); i > 0; i--) {
    const id = `e${String(int(1000)).padStart(3, '0')}`;
    put(RELATION_NAMESPACE, `edge:${id}`, {
      ...pick(shapes)(),
      id,
      weight: pick([0.3, 0.5, 0.5, 0.8]),
      ...(chance(0.3) ? { decayBase: 0.9 } : {}),
      ...(chance(0.3) ? { description: `<说明${int(3)}>` } : {}),
      firstSeenAt: int(5),
      lastReinforcedAt: int(5),
      evidence: evidence(),
    });
  }
  return ops;
}

it.each(MEMORY_BACKENDS)(
  '合并（直接合并，或写下别名边时合并）与整理停在任何一步之后再做一遍，图、向量与否决记录都和一次做完的相同（%s）',
  async (name, open) => {
    // inmemory 与 sqlite 一次提交全成或全不成，另两家逐条落库；文件记忆写盘慢，种子少跑一些
    const atomic = name === 'inmemory' || name === 'sqlite';
    const picked = name === 'files' ? seeds.slice(0, Math.ceil(seeds.length / 20)) : seeds;
    const { mem, stop } = await open();
    onTestFinished(stop);
    /** 库里的全部内容；同一时刻的几条证据、一条证据里的几条消息、一条记录里的几个字段不计先后 */
    const contents = async () => {
      const listed = [];
      for (const namespace of NAMESPACES)
        for (const { key, data } of await mem.listMetadata(namespace)) {
          const { evidence = [], ...rest } = data as { evidence?: EvidenceRef[] };
          const sorted = evidence.map(e =>
            JSON.stringify([e.sessionId, e.messageIds.toSorted(), e.extractedAt, e.quote]),
          );
          listed.push(JSON.stringify([namespace, key, Object.entries(rest).sort(), sorted.sort()]));
        }
      return listed.sort();
    };
    const bad: string[] = [];
    let stops = 0;
    for (const seed of picked) {
      const kind = seed % 2 ? 'entity' : 'event';
      const prefix = kind === 'entity' ? 'en' : 'ev';
      const start = randomGraph(seed, kind);
      const run = async (left: number) => {
        await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
        await mem.commitMetadata(start);
        const { budget, handle } = stoppable(mem, atomic);
        budget.left = left;
        const service = new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
        const [aliasId, canonicalId] = [`${prefix}-乙`, `${prefix}-甲`];
        // 写别名边的也有乙已经删掉、只剩别名边的：下次整理照留着的别名边再并一遍，这里直接并
        const merge = async () => {
          const alias = kind === 'entity' ? await service.getEntity(aliasId) : await service.getEvent(aliasId);
          if (seed % 8 < 4 || !alias) await service.mergeAlias({ aliasId, canonicalId, kind });
          else if (kind === 'entity')
            await service.addEntityEntityEdge({ ...ALIAS_OF, fromEntityId: aliasId, toEntityId: canonicalId });
          else await service.addEventEventEdge({ ...ALIAS_OF, fromEventId: aliasId, toEventId: canonicalId });
        };
        // 一半种子只合并：接着整理的话，合并没折完的会被它折掉
        const work = async () => {
          await merge();
          if (seed % 4 > 1) await service.consolidate();
        };
        if (left < Number.POSITIVE_INFINITY) {
          // 整理接着并留着的别名边时存储报错，只告警、不往外抛
          await work().catch(err => expect(String(err)).toContain('存储出错'));
          expect(budget.stopped).toBe(true);
          budget.left = Number.POSITIVE_INFINITY;
          stops++;
        }
        await work();
        return { written: budget.written, after: await contents() };
      };
      const { written, after } = await run(Number.POSITIVE_INFINITY);
      for (let left = 0; left < written; left++) {
        const again = await run(left);
        if (JSON.stringify(again.after) !== JSON.stringify(after)) bad.push(`种子 ${seed}：停在第 ${left} 条之后`);
      }
    }
    expect(bad).toEqual([]);
    expect(stops).toBeGreaterThan(picked.length);
  },
  3_600_000,
);

it('合并前、合并停在半路时写回过衰减，合并与整理的结果都和从没写回过的相同', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const decay = { halfLifeDays: 0.005, floor: 0.1 };
  /** 库里的节点与边，权重换成首次衰减之前的。事件与实体的边不看：折叠它们取此刻的权重、重新计时 */
  const contents = async () => {
    const listed = [];
    for (const { key, data } of await mem.listMetadata(RELATION_NAMESPACE)) {
      const {
        evidence = [],
        weight,
        decayBase,
        ...rest
      } = data as { evidence?: EvidenceRef[] } & Record<string, unknown>;
      if (rest.kind === 'event-entity') continue;
      const sorted = evidence.map(e => JSON.stringify([e.sessionId, e.messageIds.toSorted(), e.extractedAt, e.quote]));
      listed.push(JSON.stringify([key, decayBase ?? weight, rest, sorted.sort()]));
    }
    return listed.sort();
  };
  const bad: number[] = [];
  let decayed = 0;
  for (const seed of seeds) {
    const kind = seed % 2 ? 'entity' : 'event';
    const prefix = kind === 'entity' ? 'en' : 'ev';
    const start = randomGraph(seed, kind);
    const run = async (stopAt?: number) => {
      await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
      await mem.commitMetadata(start);
      const { budget, handle } = stoppable(mem, false);
      const service = new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
      const work = async () => {
        await service.mergeAlias({ aliasId: `${prefix}-乙`, canonicalId: `${prefix}-甲`, kind });
        if (seed % 4 > 1) await service.consolidate();
      };
      if (stopAt !== undefined) {
        decayed += (await service.rewriteWeights(decay)).edges;
        budget.left = stopAt;
        await work().catch(() => {});
        budget.left = Number.POSITIVE_INFINITY;
        decayed += (await service.rewriteWeights(decay)).edges;
      }
      await work();
      return JSON.stringify(await contents());
    };
    if ((await run()) !== (await run(stream(seed + 1).int(12)))) bad.push(seed);
  }
  expect(bad).toEqual([]);
  expect(decayed).toBeGreaterThan(seeds.length);
}, 3_600_000);

/** 随机的一条角色边：batch 时照提取写下的样子，同一批同一刻、原话取自它引的一条消息；否则原话、消息与时刻随便配 */
function randomRoleEdge(
  { int, chance, pick }: ReturnType<typeof stream>,
  id: string,
  batch: boolean,
): PersonEntityEdge {
  const evidence = Array.from({ length: chance(0.2) ? 6 + int(6) : int(4) }, () => {
    const at = int(6);
    const ids = batch
      ? Array.from({ length: 1 + int(3) }, (_, i) => at * 3 + i + int(2))
      : [int(6), int(6)].slice(int(2));
    return {
      sessionId: pick(['s1', 's1', 's2', 's3']),
      messageIds: ids.map(n => `m${n}`),
      extractedAt: batch ? at * 100 : int(20),
      quote: chance(0.3) ? undefined : `<原话${batch ? pick(ids) : int(3)}>`,
    };
  });
  const base = pick([0.3, 0.5, 0.8]);
  return {
    id,
    kind: 'person-entity',
    fromPersonId: 'p:1',
    toEntityId: 'en-甲',
    role: pick(['mentioned', 'visitor', 'enthusiast']),
    weight: base,
    ...(chance(0.5) ? { weight: base * pick([0.2, 0.7]), decayBase: base } : {}),
    firstSeenAt: int(5),
    lastReinforcedAt: int(5),
    evidence: trimEvidence(evidence),
  };
}

it.each([
  ['照提取写下的样子', true],
  ['随便配的', false],
])('并过、还没删掉的再并一遍什么都不变：两条并的与三条折的，几条证据引的消息交叠也一样（证据%s）', (_, batch) => {
  const bad = new Set<string>();
  for (const seed of seeds.flatMap(n => Array.from({ length: 50 }, (_, i) => n * 50 + i))) {
    const rng = stream(seed);
    const [a, b, c] = ['a', 'b', 'c'].map(id => randomRoleEdge(rng, id, batch));
    const two = mergeTwoEdges(a, b);
    if (!isDeepStrictEqual(mergeTwoEdges(two, b), two)) bad.add(`种子 ${seed}：两条并的`);
    const { kept, absorbed } = foldRoleEdges([a, b, c]);
    expect(kept).toHaveLength(1);
    for (const left of [absorbed, [absorbed[0]], [absorbed[1]]])
      if (!isDeepStrictEqual(foldRoleEdges([...kept, ...left]).kept, kept)) bad.add(`种子 ${seed}：三条折的`);
  }
  expect([...bad]).toEqual([]);
});

it('被并的证据算不算没有多出，与逐条看的规矩判得一样：引的消息都已在同一会话不比它旧的一条里，或加进来也会被裁掉', () => {
  const bad: string[] = [];
  let [same, more] = [0, 0];
  const text = (list: readonly EvidenceRef[]) =>
    JSON.stringify(
      list.map(e => JSON.stringify([e.sessionId, e.messageIds.toSorted(), e.quote, e.extractedAt])).sort(),
    );
  for (const seed of seeds.flatMap(n => Array.from({ length: 50 }, (_, i) => n * 50 + i))) {
    const { int, chance, pick } = stream(seed);
    // 照提取写下的样子：一批八条连着的消息、同一刻，引其中一到三条，原话取自其中一条
    const some = (count: number) =>
      trimEvidence(
        Array.from({ length: count }, () => {
          const batch = int(6);
          const first = int(6);
          const ids = Array.from({ length: 1 + int(3) }, (_, i) => `m${batch * 8 + first + i}`);
          const quote = chance(0.15) ? undefined : `<${pick(ids)}>`;
          return { sessionId: pick(['s1', 's1', 's1', 's2']), messageIds: ids, quote, extractedAt: batch };
        }),
      );
    const [kept, incoming] = [some(1 + int(16)), some(1 + int(3))];
    const present = incoming.every(
      e =>
        kept.some(
          k =>
            k.sessionId === e.sessionId &&
            k.extractedAt >= e.extractedAt &&
            e.messageIds.every(id => k.messageIds.includes(id)),
        ) || text(trimEvidence([...kept, e])) === text(kept),
    );
    if (present) same++;
    else more++;
    if (present !== (mergeEvidence(kept, incoming) === kept)) bad.push(`种子 ${seed}`);
  }
  expect(bad).toEqual([]);
  expect(Math.min(same, more)).toBeGreaterThan(seeds.length);
});

it('留满十条证据的，并进来的与最旧那条引文相同、消息只有一部分重合：并成一条、取全部消息，算多出', () => {
  const said = (quote: string, extractedAt: number, ...messageIds: string[]) => ev({ quote, extractedAt, messageIds });
  const newer = Array.from({ length: 9 }, (_, i) => said(`<${i}>`, 100 - i, `n${i}`));
  const edge = { ...randomRoleEdge(stream(1), 'a', true), weight: 0.5, decayBase: undefined };
  const kept = { ...edge, evidence: [...newer, said('<乙>', 1, 'm1', 'm2')] };
  const merged = mergeTwoEdges(kept, { ...edge, id: 'b', evidence: [said('<乙>', 1, 'm2', 'm3')] });
  expect(merged.weight).toBe(0.75);
  expect(merged.evidence.at(-1)?.messageIds.toSorted()).toEqual(['m1', 'm2', 'm3']);
});

/** 秒级的半衰期，随机图上的边由此有衰减过一点的、衰减到下限的 */
const DECAY = { halfLifeDays: 0.005, floor: 0.1 };

it('两条边并成一条：写没写回过衰减、何时写回的，有效权重都一样；写回过的，并完的权重就是有效权重', () => {
  for (const seed of seeds.flatMap(n => Array.from({ length: 50 }, (_, i) => n * 50 + i))) {
    const rng = stream(seed);
    const shown = (e: PersonEntityEdge, now: number) =>
      effectiveWeight(e.weight, e.lastReinforcedAt, now, DECAY, e.decayBase);
    const writtenBack = (e: PersonEntityEdge, now: number) => ({
      ...e,
      weight: shown(e, now),
      decayBase: e.decayBase ?? e.weight,
    });
    const edges = ['a', 'b'].map(id => {
      const { decayBase, ...edge } = randomRoleEdge(rng, id, true);
      return { ...edge, weight: decayBase ?? edge.weight, lastReinforcedAt: rng.int(NOW) };
    });
    const [a, b] = edges.map(e =>
      rng.chance(0.5) ? writtenBack(e, e.lastReinforcedAt + rng.int(NOW - e.lastReinforcedAt)) : e,
    );
    const [freshA, freshB] = edges.map(e => writtenBack(e, NOW));
    const whole = mergeTwoEdges(freshA, freshB);
    expect(whole.weight, `种子 ${seed}`).toBeCloseTo(shown(whole, NOW), 9);
    for (const merged of [mergeTwoEdges(a, b), mergeTwoEdges(freshA, b), mergeTwoEdges(a, freshB)])
      for (const now of [NOW, NOW * 1.3]) expect(shown(merged, now), `种子 ${seed}`).toBeCloseTo(shown(whole, now), 9);
  }
});

it('写回过衰减之后，强化、合并与整理随机排开：每一步做完、合并停在半路时再写回一遍，此刻与之后的权重都不变', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
  const bad: number[] = [];
  let moved = 0;
  for (const seed of seeds) {
    const kind = seed % 2 ? 'entity' : 'event';
    const prefix = kind === 'entity' ? 'en' : 'ev';
    const rng = stream(seed + 1);
    const start = randomGraph(seed, kind).map(op =>
      op.op === 'put' && op.key.startsWith('edge:')
        ? { ...op, data: { ...op.data, decayBase: undefined, lastReinforcedAt: rng.int(5) * 200_000 } }
        : op,
    );
    const run = async (again: boolean) => {
      const { int, chance, pick } = stream(seed + 2);
      // 编号照第几步排：断过的那几步多写过别名边，之后新建的编号不随之挪动
      let turn = 0;
      let created = 0;
      uuid.mockImplementation(() => `new-${turn}-${++created}` as ReturnType<Crypto['randomUUID']>);
      vi.setSystemTime(NOW);
      await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
      await mem.commitMetadata(start);
      const { budget, handle } = stoppable(mem, false);
      const service = new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
      const writeBack = async () => {
        if (again) await service.rewriteWeights(DECAY);
      };
      const merge = async (aliasId: string, stopAt: number) => {
        const work = () => service.mergeAlias({ aliasId, canonicalId: `${prefix}-甲`, kind });
        if (again) {
          budget.left = stopAt;
          await work().catch(() => {});
          budget.left = Number.POSITIVE_INFINITY;
          moved += (await service.rewriteWeights(DECAY)).edges;
        }
        await work();
      };
      const mention = async () => {
        const seen = { weight: pick([0.1, 0.3]), evidence: [ev({ messageIds: [`n${int(4)}`], extractedAt: int(30) })] };
        const [toEntityId, toEventId] = kind === 'entity' ? ['en-甲', 'ev-丙'] : ['en-丙', 'ev-甲'];
        if (chance(0.5))
          await service.addEventEntityEdge({
            fromEventId: toEventId,
            toEntityId,
            relationType: pick(['about', 'part-of']),
            ...seen,
          });
        else await service.addPersonEntityEdge({ fromPersonId: 'p:1', toEntityId, role: 'mentioned', ...seen });
      };
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(NOW + i * 300_000);
        await service.rewriteWeights(DECAY);
        for (let n = 1 + int(4); n > 0; n--) {
          turn++;
          created = 0;
          const step = int(4);
          if (step === 0) await merge(`${prefix}-${pick(['乙', '丙'])}`, int(12));
          else if (step === 1) await service.consolidate();
          else await mention();
          await writeBack();
        }
      }
      const records = [];
      for (const { key, data } of await mem.listMetadata(RELATION_NAMESPACE)) {
        const { evidence = [], weight = 0, decayBase = weight, ...rest } = data as unknown as PersonEntityEdge;
        const sorted = evidence.map(e =>
          JSON.stringify([e.sessionId, e.messageIds.toSorted(), e.extractedAt, e.quote]),
        );
        records.push({ text: JSON.stringify([key, rest, sorted.sort()]), weights: [weight, decayBase] });
      }
      return records.sort((a, b) => (a.text < b.text ? -1 : 1));
    };
    const [once, twice] = [await run(false), await run(true)];
    // 差不到百万分之一的不写回
    const same = (a: number[], b: number[]) => a.every((weight, i) => Math.abs(weight - b[i]) < 1e-5);
    if (
      once.length !== twice.length ||
      !once.every((r, i) => r.text === twice[i].text && same(r.weights, twice[i].weights))
    )
      bad.push(seed);
  }
  expect(bad).toEqual([]);
  expect(moved).toBe(0);
}, 3_600_000);

it('模型核验过的合并停在任何一步之后再整理一次，留下的实体的摘要都重写过', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  // 核验与写摘要都回这一句：核验认得出是同一个，摘要照原样收下
  const answer = '{"verdict":"same","isSame":true,"reason":"同一个"}';
  const model = { id: 'stub', capabilities: ['chat'], chat: async () => ({ content: answer }) };
  const llm = {
    models: ref<LLMModel>([{ instance: model as unknown as LLMModel, contextId: 'stub/consolidate' }]),
    modelRef: {},
  };
  for (let left = 0, stopped = true; stopped; left++) {
    await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
    const { budget, handle } = stoppable(mem, false);
    const store = new RelationStore(fixedRef(handle), silentLogger());
    const service = new RelationService(store, silentLogger());
    const node = { entityKind: 'work', weight: 0.5, evidence: [ev()], firstSeenAt: 1, lastReinforcedAt: 1 } as const;
    for (const [id, name] of [
      ['en-甲', '星图'],
      ['en-乙', '星 图'],
    ])
      await store.upsertEntity({ ...node, id, name, summary: `<${id}>`, lastMentionedAt: 1, mentionCount: 1 });
    budget.left = left;
    const consolidate = () => service.consolidate({ autoLink: true, llm });
    await consolidate().catch(() => {});
    stopped = budget.stopped;
    budget.left = Number.POSITIVE_INFINITY;
    if (stopped) await consolidate();
    const { entities } = await service.loadAll();
    expect(
      entities.map(e => [e.summary, e.summaryStale]),
      `停在第 ${left} 条之后`,
    ).toEqual([[answer, undefined]]);
  }
});

it.each([
  'entity',
  'event',
] as const)('%s：整理先把留着的别名边接着并完，没配模型、没开自动合并也一样；一条没并成的只告警，别的与后面几步照做', async kind => {
  const { mem } = await makeService();
  const [warned, told]: string[][] = [[], []];
  const logger = {
    ...silentLogger(),
    warn: (message: string) => void warned.push(message),
    info: (message: string) => void told.push(message),
  };
  let broken = '';
  const handle = wrapMemory(mem, {
    saveMetadata: async (namespace: string, key: string, data: Record<string, unknown>) => {
      if (broken && key.endsWith(broken)) throw new Error('存储出错');
      await mem.saveMetadata(namespace, key, data);
    },
  });
  const fresh = () => new RelationService(new RelationStore(fixedRef(handle), silentLogger()), logger);
  const at = { weight: 0.5, evidence: [], firstSeenAt: 1, lastReinforcedAt: 1 };
  const End = kind === 'entity' ? 'Entity' : 'Event';
  const node = (id: string) => [
    `${kind}:${id}`,
    { ...at, id, name: id, title: id, entityKind: 'thing', sessionScope: 's', lastMentionedAt: 1, mentionCount: 1 },
  ];
  const alias = (id: string, from: string, to: string) => {
    const ends = { [`from${End}Id`]: from, [`to${End}Id`]: to };
    return [`edge:${id}`, { ...at, id, kind: `${kind}-${kind}`, relationType: 'is-alias-of', directed: true, ...ends }];
  };
  const role = (id: string, name: string) => [
    `edge:${id}`,
    { ...at, id, kind: `person-${kind}`, fromPersonId: 'p:1', role: name, [`to${End}Id`]: '己' },
  ];
  // 名字都不相近，只有别名边说得出谁是谁：甲乙丙连成一串，丁戊另一对；己上是两条没折叠过的角色边，与一条并完了、没收掉的别名边
  const start = [
    ...[...'甲乙丙丁戊己'].map(node),
    alias('e1', '甲', '乙'),
    alias('e2', '乙', '丙'),
    alias('e3', '丁', '戊'),
    alias('e6', '庚', '己'),
    role('e4', 'participant'),
    role('e5', kind === 'entity' ? 'owner' : 'initiator'),
  ];
  await mem.commitMetadata(
    start.map(([key, data]) => ({ op: 'put', namespace: RELATION_NAMESPACE, key, data }) as MetadataOp),
  );
  const left = async () => {
    const { entities, events, edges } = await fresh().loadAll();
    return [...entities, ...events, ...edges].map(item => item.id).sort();
  };
  broken = `${kind}:戊`;
  expect(await fresh().consolidate()).toMatchObject({ aliasEdgesCreated: 0, eventEdgesNormalized: 1 });
  expect(warned).toEqual([expect.stringContaining('存储出错')]);
  expect(told.filter(message => message.includes('已合并'))).toHaveLength(2);
  expect(await left()).toEqual(['e3', 'e5', '丁', '丙', '己', '戊'].sort());
  broken = '';
  await fresh().consolidate();
  expect(await left()).toEqual(['e5', '丙', '己', '戊'].sort());
});

it('照她给的合并停在任何一步、之后换一份服务整理一次，要并的那个都并完了；主节点上有一条并完了、没收掉的别名边也一样', async () => {
  const { mem } = await makeService();
  const ends = { kind: 'event-event', fromEventId: 'ev-没了', toEventId: 'ev-甲', directed: true };
  const stale = { ...ALIAS_OF, ...ends, id: 'stale', weight: 0.5, firstSeenAt: 1, lastReinforcedAt: 1 };
  for (let left = 0, stopped = true; stopped; left++) {
    await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
    await mem.commitMetadata(
      randomGraph(2, 'event').filter(op => !JSON.stringify(op.op === 'put' && op.data).includes('is-alias-of')),
    );
    await mem.saveMetadata(RELATION_NAMESPACE, 'edge:stale', stale);
    const { budget, handle } = stoppable(mem, false);
    const fresh = () => new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
    budget.left = left;
    await fresh()
      .mergeNodes({ kind: 'event', canonicalId: 'ev-甲', aliasIds: ['ev-乙'], reason: '同一件' })
      .catch(() => {});
    stopped = budget.stopped;
    budget.left = Number.POSITIVE_INFINITY;
    await fresh().consolidate();
    const { events, edges } = await fresh().loadAll();
    const marked = edges.filter(e => 'relationType' in e && e.relationType === 'is-alias-of');
    // 头一条就没写下的，等于没合并过
    expect([events.map(e => e.id), marked], `停在第 ${left} 条之后`).toEqual([
      left ? ['ev-丙', 'ev-甲'] : ['ev-丙', 'ev-乙', 'ev-甲'],
      [],
    ]);
  }
});

it('清孤儿停在任何一步之后再清一次，删掉的节点的否决记录也不留', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  for (let left = 0, stopped = true; stopped; left++) {
    await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
    await mem.commitMetadata(randomGraph(1, 'entity').filter(op => !op.key.startsWith('edge:')));
    const { budget, handle } = stoppable(mem, false);
    const service = new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
    budget.left = left;
    stopped = await service.pruneOrphans().then(
      () => false,
      () => true,
    );
    budget.left = Number.POSITIVE_INFINITY;
    await service.pruneOrphans();
    expect(await mem.listMetadataKeys(RELATION_NAMESPACE), `停在第 ${left} 条之后`).toEqual([]);
  }
});

it.each([
  'entity',
  'event',
] as const)('%s：留着的别名边不分方向、存的正好相反时，接着并的照这次给的方向', async kind => {
  const { service, store } = await makeService();
  const at = { weight: 0.5, evidence: [], firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1 };
  for (const id of ['甲', '乙'])
    if (kind === 'entity') await store.upsertEntity({ ...at, id, name: id, entityKind: 'thing' });
    else await store.upsertEvent({ ...at, id, title: id, sessionScope: 's' });
  const stored = { ...ALIAS_OF, id: 'e1', directed: false, weight: 0.5, firstSeenAt: 1, lastReinforcedAt: 1 };
  if (kind === 'entity') {
    await store.upsertEdge({ ...stored, kind: 'entity-entity', fromEntityId: '甲', toEntityId: '乙' });
    await service.addEntityEntityEdge({ ...ALIAS_OF, directed: false, fromEntityId: '乙', toEntityId: '甲' });
  } else {
    await store.upsertEdge({ ...stored, kind: 'event-event', fromEventId: '甲', toEventId: '乙' });
    await service.addEventEventEdge({ ...ALIAS_OF, directed: false, fromEventId: '乙', toEventId: '甲' });
  }
  const { entities, events, edges } = await service.loadAll();
  expect([...entities, ...events, ...edges].map(item => item.id)).toEqual(['甲']);
});

it('几条证据引的消息交叠时，合并停在任何一步之后再做一遍，节点与折好的边上的证据都和一次做完的相同', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const said = (quote: string, extractedAt: number, ...messageIds: string[]) => ev({ quote, extractedAt, messageIds });
  const [whole, head, tail] = [
    said('<甲>', 2, 'm1', 'm2', 'm3'),
    said('<乙>', 1, 'm1', 'm2'),
    said('<乙>', 1, 'm2', 'm3'),
  ];
  const at = { weight: 0.5, firstSeenAt: 1, lastReinforcedAt: 1 };
  const node = { ...at, entityKind: 'thing', lastMentionedAt: 1, mentionCount: 1 } as const;
  const link = { ...at, kind: 'event-entity', fromEventId: 'ev-丙', directed: true } as const;
  for (let left = 0, stopped = true; stopped; left++) {
    await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
    const { budget, handle } = stoppable(mem, false);
    const store = new RelationStore(fixedRef(handle), silentLogger());
    const service = new RelationService(store, silentLogger());
    await store.upsertEntity({ ...node, id: 'en-甲', name: '甲', evidence: [whole, head] });
    await store.upsertEntity({ ...node, id: 'en-乙', name: '乙', evidence: [tail] });
    await store.upsertEdge({ ...link, id: 'e1', toEntityId: 'en-甲', relationType: 'part-of', evidence: [whole] });
    await store.upsertEdge({ ...link, id: 'e2', toEntityId: 'en-甲', relationType: 'related', evidence: [head] });
    await store.upsertEdge({ ...link, id: 'e3', toEntityId: 'en-乙', relationType: 'about', evidence: [tail] });
    const merge = () => service.mergeAlias({ aliasId: 'en-乙', canonicalId: 'en-甲', kind: 'entity' });
    budget.left = left;
    stopped = await merge().then(
      () => false,
      () => true,
    );
    budget.left = Number.POSITIVE_INFINITY;
    await merge();
    const { entities, edges } = await service.loadAll();
    const quotes = [...entities, ...edges].map(e => [e.id, e.evidence.map(v => v.quote)]);
    expect(quotes, `停在第 ${left} 条之后`).toEqual([
      ['en-甲', ['<甲>', '<乙>']],
      ['e1', ['<甲>']],
    ]);
  }
});

it('建边时顺带折叠同一人的旧边，停在任何一步之后再建一次，与一次做完的相同：新证据连通了留下的两条也一样', async () => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const said = (id: string, extractedAt: number, quote = id) => ev({ messageIds: [id], extractedAt, quote });
  // 折好的留满十条，e2 的那条旧的被裁掉；新来的一条把「同一句」的两条连成一条，留下的就空出一条
  const newer = Array.from({ length: 8 }, (_, i) => said(`m${i}`, 9 + i));
  const old = [
    { id: 'e1', evidence: [...newer, said('m8', 8, '同一句'), said('m9', 7, '同一句')] },
    { id: 'e2', evidence: [said('m10', 1)] },
  ].map(e => ({
    ...e,
    kind: 'person-entity',
    fromPersonId: 'p:1',
    toEntityId: 'en-甲',
    role: 'owner',
    weight: 0.5,
    firstSeenAt: 1,
    lastReinforcedAt: 1,
  }));
  const seen = ev({ messageIds: ['m8', 'm9'], extractedAt: 20, quote: '同一句' });
  let whole: unknown;
  for (const left of [Number.POSITIVE_INFINITY, 0, 1, 2]) {
    await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
    const { budget, handle } = stoppable(mem, false);
    const store = new RelationStore(fixedRef(handle), silentLogger());
    const service = new RelationService(store, silentLogger());
    for (const e of old) await store.upsertEdge(e as PersonEntityEdge);
    const add = () =>
      service.addPersonEntityEdge({ fromPersonId: 'p:1', toEntityId: 'en-甲', role: 'owner', evidence: [seen] });
    budget.left = left;
    await add().catch(() => {});
    budget.left = Number.POSITIVE_INFINITY;
    if (whole) await add();
    const { edges } = await service.loadAll();
    const seenIds = (e: RelationEdge) => e.evidence.map(v => v.messageIds.toSorted().join('、'));
    const result = edges.map(e => [e.id, e.weight, seenIds(e)]);
    whole ??= result;
    expect(result, `停在第 ${left} 条之后`).toEqual(whole);
  }
});

it.each([
  ['逐条落库', false],
  ['一次提交全成或全不成', true],
])('写下具体关系，停在任何一步都不会既删了「只是眼熟」的边、又没写下具体的，再写一次只剩具体的（%s）', async (_, atomic) => {
  const { app } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const relations = async () =>
    (await mem.listMetadata(RELATION_NAMESPACE)).flatMap(({ data }) => (data.relationType as string) ?? []).sort();
  for (const known of [false, true])
    for (let left = 0, stopped = true; stopped; left++) {
      await clearMetadataNamespaces(mem, NAMESPACES, silentLogger());
      const { budget, handle } = stoppable(mem, atomic);
      const service = new RelationService(new RelationStore(fixedRef(handle), silentLogger()), silentLogger());
      const add = (relationType: string, from = 'p:1', to = 'p:2') =>
        service.addPersonPersonEdge({ fromPersonId: from, toPersonId: to, relationType });
      for (const userId of ['1', '2']) await service.observePerson('p', userId);
      if (known) await add('friend');
      await add('familiar');
      await add('familiar', 'p:2', 'p:1');
      const before = await relations();
      expect(before.filter(type => type === 'familiar')).toHaveLength(2);
      budget.left = left;
      stopped = await add('friend').then(
        () => false,
        () => true,
      );
      const after = await relations();
      if (stopped && (atomic || left === 0)) expect(after).toEqual(before);
      else expect(after).toContain('friend');
      budget.left = Number.POSITIVE_INFINITY;
      await add('friend');
      expect(await relations()).toEqual(['friend']);
    }
});
