import { expect, it, onTestFinished, vi } from 'vitest';
import type { PromptContributionView } from '../../packages/api-agent/src/index.js';
import type { Contributions } from '../../packages/api-contributions/src/index.js';
import {
  clearMetadataNamespaces,
  type MemoryService,
  type MetadataOp,
  memory,
  storedValue,
} from '../../packages/api-memory/src/index.js';
import { App, type ServiceSelection, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { registerRelationContribution } from '../../packages/plugin-user-relation/src/middleware.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import {
  RELATION_NAMESPACE,
  RELATION_VECTOR_NAMESPACE,
  RelationStore,
} from '../../packages/plugin-user-relation/src/store.js';
import type {
  EvidenceRef,
  RelationEdge,
  RelationGraphSnapshot,
} from '../../packages/plugin-user-relation/src/types.js';
import { takenGraph } from '../../packages/plugin-user-relation/src/utils.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { turnInput } from '../fixtures/turn-input.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { mulberry32, stream } from '../helpers/interleave.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 加大种子数：AALIS_FUZZ_SEEDS=2000；复现单个种子：AALIS_FUZZ_SEED=38
const ONE = Number(process.env.AALIS_FUZZ_SEED);
const SEEDS = Number(process.env.AALIS_FUZZ_SEEDS) || 40;
const FROM = Number(process.env.AALIS_FUZZ_FROM) || 1;
const seeds = ONE ? [ONE] : Array.from({ length: SEEDS }, (_, i) => FROM + i);

type Rng = ReturnType<typeof stream>;
const PLATFORM = 'onebot';
const SESSIONS = ['s1', 's2', 's3', 'global'];
const NAMES = ['星图', '星图计划', '方舟', '方舟行动', '山海经'];

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await macrotask();
};
const evidence = ({ int, pick }: Rng, most = 3): EvidenceRef[] =>
  Array.from({ length: int(most + 1) }, () => ({
    sessionId: pick(SESSIONS),
    messageIds: [`m${int(6)}`],
    extractedAt: int(50),
  }));

/** 存储留在内存里的否决记录，按键升序 */
async function rejectsOf(store: RelationStore) {
  const { rejects } = await (store as unknown as { content(): Promise<{ rejects: Map<string, unknown> }> }).content();
  return [...rejects].toSorted(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * 一家记忆，每次操作先过几圈事件循环再落库、再过几圈才交回；faulty 时会出错：可能已落库才报错，成批的可能只落了前几条。
 * 读整个命名空间时逐条读，读的途中写下的可能读到、也可能读不到。重载之后换一个句柄，旧句柄不能再用
 */
class Backend {
  faulty = true;
  handle: MemoryService | undefined;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    readonly mem: MemoryService,
    private readonly rng: Rng,
  ) {
    this.open();
  }

  private open() {
    const { mem, rng } = this;
    const fails = () => this.faulty && rng.chance(0.12);
    const slow = <A extends unknown[], T>(run: (...args: A) => Promise<T>) => {
      return (...args: A) => {
        if (this.handle !== handle) throw new Error('记忆服务已下线');
        const work = run(...args);
        this.pending.add(work);
        const settle = () => this.pending.delete(work);
        work.then(settle, settle);
        return work;
      };
    };
    const commit = async (ops: readonly MetadataOp[]) => {
      const copies = ops.map(op => (op.op === 'put' ? { ...op, data: storedValue(op.data) } : op));
      await turns(rng.int(3));
      if (rng.chance(0.5)) {
        if (fails()) throw new Error('存储出错');
        await mem.commitMetadata(copies);
      } else
        for (const op of copies) {
          if (fails()) throw new Error('存储出错');
          await mem.commitMetadata([op]);
          if (rng.chance(0.2)) await macrotask();
        }
      await turns(rng.int(3));
      if (fails()) throw new Error('存储出错');
    };
    const handle = wrapMemory(mem, {
      commitMetadata: slow(commit),
      saveMetadata: slow((namespace: string, key: string, data: Record<string, unknown>) =>
        commit([{ op: 'put', namespace, key, data }]),
      ),
      deleteMetadata: slow((namespace: string, key: string) => commit([{ op: 'del', namespace, key }])),
      getMetadata: slow(async (namespace: string, key: string) => {
        await turns(rng.int(2));
        return mem.getMetadata(namespace, key);
      }),
      listMetadata: slow(async (namespace: string) => {
        const entries = [];
        for (const key of await mem.listMetadataKeys(namespace)) {
          if (rng.chance(0.1)) await macrotask();
          const data = await mem.getMetadata(namespace, key);
          if (data) entries.push({ key, data, updatedAt: 0 });
        }
        await turns(rng.int(8));
        if (fails()) throw new Error('存储出错');
        return entries;
      }),
    });
    this.handle = handle;
  }

  /** 重载：当场下线，等在途的操作落定，再以新的句柄上线 */
  async reload() {
    if (!this.handle) return;
    this.handle = undefined;
    while (this.pending.size > 0) await Promise.allSettled(this.pending);
    await turns(this.rng.int(3));
    this.open();
  }
}

/** 两家记忆，先用第一家；换一家改 preferred。那家在重载时用另一家 */
function pair(memories: MemoryService[], rng: Rng) {
  const backends = memories.map(mem => new Backend(mem, rng));
  const choice = { preferred: 0 };
  const source = {
    list: () => {
      const live = [backends[choice.preferred], backends[1 - choice.preferred]].filter(backend => backend.handle);
      return live.map(({ handle }, i) => ({ id: String(i), selected: i === 0, use: handle }));
    },
  } as unknown as ServiceSelection<MemoryService>;
  const store = new RelationStore(source, silentLogger());
  /** 两家在内存里的都与另从库里读的逐条相同 */
  const same = async () => {
    const fresh = new RelationStore(source, silentLogger());
    let equal = true;
    for (let i = 0; i < 2; i++) {
      const [kept, stored] = [store, fresh].map(async from => [await from.loadAll(), await rejectsOf(from)]);
      equal &&= JSON.stringify(await kept) === JSON.stringify(await stored);
      choice.preferred = 1 - choice.preferred;
    }
    return equal;
  };
  return { backends, choice, store, service: new RelationService(store, silentLogger()), same };
}

/** 出错的几种都是预料之中的：存储报的、下线的、清空的、参数里的节点已不在 */
const expected = (reason: unknown) => reason instanceof Error && !(reason instanceof TypeError);

async function runSequence(seed: number, memories: MemoryService[]) {
  const rng = stream(seed);
  const { int, chance, pick } = rng;
  const ids = mulberry32(seed + 1);
  const uuid = vi
    .spyOn(globalThis.crypto, 'randomUUID')
    .mockImplementation(() => `id-${Math.floor(ids() * 1e9)}` as ReturnType<Crypto['randomUUID']>);
  const { backends, choice, store, service, same } = pair(memories, rng);
  /** 交出去过的图与交出时的样子 */
  const handed: Array<{ graph: RelationGraphSnapshot; copy: string }> = [];
  let known: RelationGraphSnapshot = { persons: [], events: [], entities: [], edges: [] };
  const read = async () => {
    known = await service.loadAll();
    handed.push({ graph: known, copy: JSON.stringify(known) });
  };
  const personId = () => `${PLATFORM}:${int(5)}`;
  const idIn = (list: ReadonlyArray<{ id: string }>) => (list.length ? pick(list).id : 'absent');
  const later = (run: () => Promise<unknown>) => store.operation(run, true);
  const actions: Array<() => Promise<unknown>> = [
    read,
    () => service.observePerson(PLATFORM, String(int(5)), chance(0.5) ? `<称呼${int(3)}>` : undefined, int(100)),
    () => service.createEvent({ title: pick(NAMES), sessionScope: pick(SESSIONS), evidence: evidence(rng) }),
    () => service.createEntity({ name: pick(NAMES), entityKind: pick(['work', 'thing']), evidence: evidence(rng) }),
    () =>
      service.addPersonEventEdge({
        fromPersonId: personId(),
        toEventId: idIn(known.events),
        role: pick(['participant', 'witness', 'initiator']),
        evidence: evidence(rng),
      }),
    () =>
      service.addPersonEntityEdge({
        fromPersonId: personId(),
        toEntityId: idIn(known.entities),
        role: pick(['mentioned', 'enthusiast']),
        evidence: evidence(rng),
      }),
    () =>
      service.addPersonPersonEdge({
        fromPersonId: personId(),
        toPersonId: personId(),
        relationType: 'friend',
        evidence: evidence(rng),
      }),
    () =>
      service.addEventEntityEdge({
        fromEventId: idIn(known.events),
        toEntityId: idIn(known.entities),
        relationType: 'about',
        evidence: evidence(rng),
      }),
    () => {
      const kind = pick(['event', 'entity'] as const);
      const nodes = kind === 'event' ? known.events : known.entities;
      return service.mergeNodes({
        kind,
        canonicalId: idIn(nodes),
        aliasIds: [idIn(nodes), idIn(nodes)],
        reason: '同一个',
      });
    },
    () => (chance(0.5) ? service.removeNode('person', personId()) : service.removeNode('entity', idIn(known.entities))),
    () => {
      const kind = pick(['event', 'entity'] as const);
      return service.renameNode({
        kind,
        id: idIn(kind === 'event' ? known.events : known.entities),
        newName: pick(NAMES),
      });
    },
    // 存库会规整、读不成记录与内嵌向量的几种，逐条写下，或规整好一批写下
    () => {
      const entities = known.entities.slice(0, 4).map(node => ({
        ...node,
        summary: pick(['半个\ud83d', undefined, '一句话']),
        weight: chance(0.1) ? Number.NaN : node.weight,
        ...(chance(0.3) ? { embeddingVector: [1, 2], seen: new Date(0) } : {}),
      }));
      return later(async () => {
        if (chance(0.5)) await store.upsertBatch({ persons: [], events: [], entities: storedValue(entities) });
        else for (const node of entities) await store.upsertEntity(node);
      });
    },
    () =>
      later(() =>
        store.saveMergeReject({
          aId: idIn(known.entities),
          bId: idIn(known.entities),
          aEvidenceHash: 'a',
          bEvidenceHash: 'b',
          reason: '不同',
          decidedAt: 1,
          decidedBy: pick(['wide-recall', 'hierarchy']),
          kind: 'entity',
        }),
      ),
    // 涉及一个节点的否决记录跟着它删
    () => later(() => store.deleteMergeRejects(new Set([idIn(known.entities)]))),
    () => service.pruneOrphans(),
    () => service.rewriteWeights({ halfLifeDays: 1, floor: 0.3 }),
    () => service.evictByQuota({ maxPersons: 3, maxEvents: 3, maxEntities: 3, maxEdges: 6, hysteresisPct: 0 }),
    () => service.consolidate({ autoLink: true }),
    () => service.clearAll(silentLogger()),
    async () => {
      choice.preferred = 1 - choice.preferred;
    },
    () => pick(backends).reload(),
  ];
  /** 清空、换家少做一些，图长得起来 */
  const rare = 3;
  const problems: string[] = [];
  try {
    for (let burst = 0; burst < 12; burst++) {
      // 时常从没有图留着的样子起头：头一次读与别的操作排在一起
      if (chance(0.3)) await backends[choice.preferred].reload();
      const works: Promise<unknown>[] = [];
      for (let i = int(7); i >= 0; i--) {
        const work = (async () => pick(chance(0.8) ? actions.slice(0, -rare) : actions)())();
        work.catch(() => {}); // 等这一阵都起了再一起看
        works.push(work);
        await turns(int(4));
      }
      for (const { status, ...rest } of await Promise.allSettled(works))
        if (status === 'rejected' && !expected((rest as PromiseRejectedResult).reason))
          problems.push(`第 ${burst} 阵有操作抛错：${(rest as PromiseRejectedResult).reason}`);
      for (const backend of backends) backend.faulty = false;
      if (!(await same())) problems.push(`第 ${burst} 阵之后内存里的与库里的不同`);
      for (const { graph: given, copy } of handed.splice(0))
        if (JSON.stringify(given) !== copy) problems.push(`第 ${burst} 阵改了已经交出去的图`);
      for (const backend of backends) backend.faulty = true;
      await read().catch(() => {});
    }
  } finally {
    uuid.mockRestore();
  }
  return problems;
}

/** 每个种子在两家空着的记忆上跑一遍 run，出的问题都列出来 */
async function onEverySeed(run: (seed: number, memories: MemoryService[]) => Promise<string[]>) {
  const memories: MemoryService[] = [];
  for (let i = 0; i < 2; i++) {
    const app = new App({ logger: silentLogger() });
    onTestFinished(() => app.stop());
    await app.plugins.register(memoryInMemory);
    memories.push(app.bind({ services }).services.use.get(memory)!);
  }
  const bad: string[] = [];
  for (const seed of seeds) {
    for (const mem of memories)
      await clearMetadataNamespaces(mem, [RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE], silentLogger());
    for (const problem of await run(seed, memories)) bad.push(`种子 ${seed}：${problem}`);
  }
  expect(bad).toEqual([]);
}

it('随机排开读、写、合并、清理、清空、换家与重载，写入会失败、成批的会只成一部分：每次静下来，两家在内存里的都与从库里重读的逐条相同，交出去的图没有变', async () => {
  await onEverySeed(runSequence);
}, 3_600_000);

const people = ['0', '1', '2', '3', '4', '5'];
/** 六个人都提过同一个实体，排名是同一批的 */
const world = (mem: MemoryService) => {
  const put = (key: string, data: Record<string, unknown>): MetadataOp => {
    return { op: 'put', namespace: RELATION_NAMESPACE, key, data: { ...data, firstSeenAt: 1 } };
  };
  const seen = { lastMentionedAt: 1, mentionCount: 1, lastPageRank: 0.1, lastPageRankAt: 1 };
  const weighed = { weight: 0.5, lastReinforcedAt: 1, evidence: [] };
  const linked = { ...weighed, kind: 'person-entity', role: 'mentioned', toEntityId: 'hub' };
  return mem.commitMetadata([
    put('entity:hub', { ...seen, ...weighed, id: 'hub', name: '茶馆', entityKind: 'place' }),
    ...people.flatMap(userId => {
      const id = `${PLATFORM}:${userId}`;
      return [
        put(`person:${id}`, { ...seen, id, platform: PLATFORM, userId, lastSeenAt: 1 }),
        put(`edge:e${userId}`, { ...linked, id: `e${userId}`, fromPersonId: id }),
      ];
    }),
  ]);
};

it('一家在写回排名或清空，途中来回换着用两家：读到的图只有一批排名，另一家里读写删照常、回报删掉的真的删了', async () => {
  let clock = 1000;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
  onTestFinished(() => now.mockRestore());
  await onEverySeed(async (seed, memories) => {
    const rng = stream(seed);
    const { int, chance, pick } = rng;
    for (const mem of memories) await world(mem);
    const { backends, choice, service, same } = pair(memories, rng);
    for (const backend of backends) backend.faulty = false;
    const problems: string[] = [];
    const read = async () => {
      const { persons, entities } = await service.loadAll();
      const batches = new Set([...persons, ...entities].flatMap(node => node.lastPageRankAt ?? []));
      if (batches.size > 1) problems.push('读到的图里混着两批排名');
    };
    for (let round = 0; round < 6; round++) {
      const [here, clearing] = [choice.preferred, chance(0.4)];
      if (chance(0.7)) await read();
      const work = clearing
        ? service.clearAll(silentLogger())
        : service.evictByQuota({ maxEvents: 0, maxEntities: 0, maxEdges: 0 });
      const [other, userId] = [backends[1 - here], pick(people)];
      const id = `${PLATFORM}:${userId}`;
      const stored = () => other.mem.getMetadata(RELATION_NAMESPACE, `person:${id}`);
      // 换到另一家，又换回来看写到一半的那家
      for (let i = int(12); i > 0; i--) {
        choice.preferred = 1 - choice.preferred;
        await read();
        await turns(int(2));
      }
      choice.preferred = 1 - here;
      if (!(await service.removeNode('person', id)) || (await stored())) problems.push('另一家里的人没删掉');
      await service.observePerson(PLATFORM, userId);
      await service.addPersonEntityEdge({ fromPersonId: id, toEntityId: 'hub', role: 'mentioned' });
      if (!(await stored())) problems.push('写进另一家的不在库里');
      await work;
      // 清空了的那家不经插件拷进一张图，随即读得到
      if (clearing) await world(backends[here].mem);
      if (!(await same())) problems.push('内存里的与库里的不同');
    }
    return problems;
  });
}, 3_600_000);

it('清空可能没清成、可能几次叠着，途中有人删：回报删掉的真的不在了，删的、清的、写的与关闭都收得完', async () => {
  await onEverySeed(async (seed, [mem, other]) => {
    const rng = stream(seed);
    const { int, chance, pick } = rng;
    await world(mem);
    const { backends, store, service, same } = pair([mem, other], rng);
    const reported: string[] = [];
    const remove = async () => {
      const userId = pick(people);
      const keys = [`edge:e${userId}`];
      if (chance(0.3)) await service.deleteEdgeWithGuard({ edgeId: `e${userId}`, reason: '记错了', by: 'owner' });
      else if (await service.removeNode('person', `${PLATFORM}:${userId}`)) keys.push(`person:${PLATFORM}:${userId}`);
      else return;
      reported.push(...keys);
    };
    const works: Promise<unknown>[] = [];
    for (let i = 4 + int(8); i > 0; i--) {
      const work = pick([
        remove,
        remove,
        () => service.clearAll(silentLogger()),
        () => service.observePerson(PLATFORM, 'new'),
      ])();
      work.catch(() => {}); // 都起了再一起等
      works.push(work);
      await turns(int(4));
    }
    works.push(store.close(new Error('正在停用')));
    let done = false;
    void Promise.allSettled(works).then(() => (done = true));
    for (let i = 0; i < 5000 && !done; i++) await macrotask();
    if (!done) return ['有操作一直收不完'];
    const left = new Set(await mem.listMetadataKeys(RELATION_NAMESPACE));
    const problems = reported.filter(key => left.has(key)).map(key => `回报删掉的 ${key} 还在`);
    for (const backend of backends) backend.faulty = false;
    if (!(await same())) problems.push('内存里的与库里的不同');
    return problems;
  });
}, 3_600_000);

/** 随机的一张图：六种边都有，端点可能不在、可能指向自己，边权与时间常常相同；各类按 id 升序 */
function randomGraph(rng: Rng): RelationGraphSnapshot {
  const { int, chance, pick } = rng;
  const count = (least: number, most: number) => least + int(most - least + 1);
  const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
  const times = () => ({ firstSeenAt: 1, lastReinforcedAt: int(4), lastMentionedAt: int(4), mentionCount: 1 });
  const rank = () => ({ communityId: pick(['c0', 'c1', undefined]), lastPageRank: int(3) / 10, lastPageRankAt: 1 });
  const weight = () => pick([0.2, 0.5, 0.5, 0.9]);
  const persons = many(count(3, 8), i => ({
    ...times(),
    ...rank(),
    id: `${PLATFORM}:${i}`,
    platform: PLATFORM,
    userId: String(i),
    displayName: chance(0.8) ? `<称呼${i}>` : undefined,
    lastSeenAt: int(4),
  }));
  const events = many(count(2, 8), i => ({
    ...times(),
    ...rank(),
    id: `ev${i}`,
    title: `<事件${i}>`,
    sessionScope: pick(SESSIONS),
    weight: weight(),
    evidence: evidence(rng),
  }));
  const entities = many(count(2, 6), i => ({
    ...times(),
    ...rank(),
    id: `en${i}`,
    name: `<实体${i}>`,
    entityKind: 'thing' as const,
    weight: weight(),
    evidence: evidence(rng),
  }));
  const person = () => `${PLATFORM}:${int(persons.length + 1)}`;
  const event = () => `ev${int(events.length + 1)}`;
  const entity = () => `en${int(entities.length + 1)}`;
  const edges = many(count(5, 40), i => {
    const base = { ...times(), id: `x${String(i).padStart(2, '0')}`, weight: weight(), evidence: evidence(rng) };
    const linked = { ...base, directed: chance(0.5) };
    const role = pick(['participant', 'witness', 'initiator'] as const);
    return pick<() => RelationEdge>([
      () => ({ ...base, kind: 'person-event', fromPersonId: person(), toEventId: event(), role }),
      () => ({ ...base, kind: 'person-entity', fromPersonId: person(), toEntityId: entity(), role: 'enthusiast' }),
      () => ({
        ...linked,
        kind: 'person-person',
        fromPersonId: person(),
        toPersonId: person(),
        relationType: 'friend',
      }),
      () => ({ ...linked, kind: 'event-event', fromEventId: event(), toEventId: event(), relationType: 'part-of' }),
      () => ({ ...linked, kind: 'event-entity', fromEventId: event(), toEntityId: entity(), relationType: 'about' }),
      () => ({
        ...linked,
        kind: 'entity-entity',
        fromEntityId: entity(),
        toEntityId: entity(),
        relationType: 'part-of',
      }),
    ])();
  });
  return { persons, events, entities, edges };
}

/** 在这张图上做一次注入，交回注入的文字；takes 判一个会话里记下的取不取得到 */
async function inject(
  graph: RelationGraphSnapshot,
  takes: (sessionId: string) => boolean,
  speakers: string[],
  cfg: Omit<Parameters<typeof registerRelationContribution>[2], 'groupOnly'>,
) {
  let build!: (view: PromptContributionView) => Promise<string | null>;
  const contributions = {
    contribute: (_: string, contribution: { build: typeof build }) => {
      build = contribution.build;
    },
  } as unknown as Contributions;
  const service = new RelationService({ loadAll: async () => graph } as RelationStore, silentLogger());
  registerRelationContribution(
    {
      contributions: fixedRef(contributions),
      injects: () => true,
      takesFrom: (_, from) => takes(from),
      multiParty: () => true,
    },
    service,
    { ...cfg, groupOnly: false },
  );
  const inputs = speakers.map(userId => turnInput({ userId, platform: PLATFORM, triggerType: 'direct' }));
  return build({ sessionId: 's1', platform: PLATFORM, inputs } as unknown as PromptContributionView);
}

it('随机的图、随机的取用范围：注入的文字与先把整张图筛成取得到的那部分再注入的逐字相同', async () => {
  const bad: number[] = [];
  let written = 0;
  for (const seed of seeds.flatMap(seed => Array.from({ length: 25 }, (_, i) => seed * 1000 + i))) {
    const rng = stream(seed);
    const { int, chance } = rng;
    const graph = randomGraph(rng);
    const allowed = SESSIONS.filter(() => chance(0.6));
    const takes = (sessionId: string) => allowed.includes(sessionId);
    const speakers = Array.from({ length: 1 + int(3) }, () => String(int(6)));
    const cfg = {
      maxDepth: int(4),
      maxBreadth: int(4),
      maxEvents: 1 + int(4),
      maxRelations: 1 + int(4),
      maxParticipantsPerEvent: 1 + int(3),
      maxCooccurrencePartners: int(4),
      maxGlobalHotEvents: int(3),
      maxGlobalHotEntities: int(3),
    };
    const text = await inject(graph, takes, speakers, cfg);
    if (text) written++;
    if (text !== (await inject(takenGraph(graph, takes), () => true, speakers, cfg))) bad.push(seed);
  }
  expect(bad).toEqual([]);
  expect(written).toBeGreaterThan(seeds.length);
});

it('注入只看发言者周围的边：连不到他的人、事、物记在哪个会话里，问都不问；要出全局热点时才看远处的事与物，只出最近的几条', async () => {
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5 };
  /** 两个互为好友的人。近处的都没有社群标签，远处的有一个没有 */
  const part = (n: number, sessionId: string, communities: Array<string | undefined>) => {
    const evidence = [{ sessionId, messageIds: ['m1'], extractedAt: 1 }];
    const persons = communities.map((communityId, i) => ({
      ...at,
      id: `${PLATFORM}:${n}${i}`,
      platform: PLATFORM,
      userId: `${n}${i}`,
      lastSeenAt: 1,
      communityId,
    }));
    const edge = {
      ...at,
      id: `x${n}`,
      kind: 'person-person' as const,
      fromPersonId: persons[0].id,
      toPersonId: persons[1].id,
      relationType: 'friend',
      directed: false,
      evidence,
    };
    return { persons, edge, evidence };
  };
  const [near, far] = [part(1, '近处', [undefined, undefined]), part(2, '远处', ['c2', undefined])];
  const seen = (extractedAt: number) => far.evidence.map(e => ({ ...e, extractedAt }));
  const graph = {
    persons: [...near.persons, ...far.persons],
    events: [1, 3, 2].map(n => ({ ...at, id: `ev${n}`, title: `<事${n}>`, sessionScope: 's', evidence: seen(n) })),
    entities: [1, 3, 2].map(n => ({
      ...at,
      id: `en${n}`,
      name: `<物${n}>`,
      entityKind: 'thing' as const,
      evidence: seen(n),
    })),
    edges: [near.edge, far.edge],
  };
  const asked: string[] = [];
  const takes = (sessionId: string) => {
    asked.push(sessionId);
    return true;
  };
  const limits = { maxEvents: 5, maxRelations: 5, maxParticipantsPerEvent: 5, maxCooccurrencePartners: 5 };
  const cfg = { ...limits, maxDepth: 3, maxBreadth: 5, maxGlobalHotEvents: 0, maxGlobalHotEntities: 0 };
  const text = await inject(graph, takes, ['10'], cfg);
  expect(text).toContain('friend → 11');
  expect(asked).toEqual(['近处']);
  const hot = await inject(graph, takes, ['10'], { ...cfg, maxGlobalHotEvents: 2, maxGlobalHotEntities: 1 });
  expect(hot).toContain('## 最近热点（全局）\n- 事件：<事3>\n- 事件：<事2>\n- 实体：<物3> [thing]');
  expect(hot).not.toMatch(/<事1>|<物[12]>/);
});
