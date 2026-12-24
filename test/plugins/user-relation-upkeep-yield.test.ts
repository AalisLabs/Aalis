import { afterEach, describe, expect, it, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { services } from '../../packages/core/src/index.js';
import { RelationService } from '../../packages/plugin-user-relation/src/index.js';
import type { RelationEdge } from '../../packages/plugin-user-relation/src/types.js';
import * as graphUtils from '../../packages/plugin-user-relation/src/utils.js';
import { makeStore } from '../fixtures/user-relation.js';
import { busyClock, turnsDuring } from '../helpers/event-loop.js';
import { stream } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 整张图的维护（按配额淘汰、衰减回写、清理孤儿）逐条读写整张图。存储同步读写时（sqlite）每条都不让出事件循环，满图上一口气
// 占住进程一两秒：每连着占住约 50 毫秒让出一段。这里图存在内存里，读写同样只等微任务。让出期间别的读写插得进来：读图的看不到
// 只写了一半的排名，清空与停用停在哪里都不留下半截

afterEach(() => vi.restoreAllMocks());

const DECAY = { halfLifeDays: 1, floor: 0.3 };
/** 人物留三个，其余只按孤儿清 */
const QUOTA = {
  maxPersons: 3,
  maxEvents: 0,
  maxEntities: 0,
  maxEdges: 0,
  hysteresisPct: 0,
  targetPct: 1,
  decay: DECAY,
};
const old = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.8, evidence: [] };

/** 六个人各参与自己的一件事、提到同一个实体；另有两件没人参与的事、两个没人提的实体 */
async function world(signal?: AbortSignal) {
  const { app, store } = await makeStore();
  const service = new RelationService(store, silentLogger(), undefined, signal);
  await store.upsertEntity({ ...old, id: 'e', name: '茶馆', entityKind: 'place' });
  for (let i = 0; i < 6; i++) {
    const [person, event] = [`p:${i}`, `v${i}`];
    const { weight: _w, evidence: _e, lastReinforcedAt: _r, ...seen } = old;
    await store.upsertPerson({ ...seen, id: person, platform: 'p', userId: String(i), lastSeenAt: 1, mentionCount: i });
    await store.upsertEvent({ ...old, id: event, title: `第${i}场`, sessionScope: 's' });
    await store.upsertEdge({
      ...old,
      id: `a${i}`,
      kind: 'person-event',
      fromPersonId: person,
      toEventId: event,
      role: 'participant',
    });
    await store.upsertEdge({
      ...old,
      id: `b${i}`,
      kind: 'person-entity',
      fromPersonId: person,
      toEntityId: 'e',
      role: 'mentioned',
    });
  }
  for (const i of [0, 1]) {
    await store.upsertEvent({ ...old, id: `x${i}`, title: `没人去${i}`, sessionScope: 's' });
    await store.upsertEntity({ ...old, id: `y${i}`, name: `没人提${i}`, entityKind: 'thing' });
  }
  return { store, service, mem: app.bind({ services }).services.use.get(memory)! };
}

const maintenance: Record<string, (service: RelationService) => Promise<Record<string, number>>> = {
  淘汰: service => service.evictByQuota(QUOTA),
  衰减回写: service => service.rewriteWeights(DECAY),
  清理孤儿: service => service.pruneOrphans(),
};

describe.each(Object.entries(maintenance))('%s', (_, run) => {
  it('读写一条就满 50 毫秒的，每条之间都让出；没满时不让出', async () => {
    const { store, service } = await world();
    let turn = 0;
    const touched: number[] = [];
    for (const kind of ['Person', 'Event', 'Entity', 'Edge'] as const)
      for (const method of [`get${kind}`, `delete${kind}`] as const) {
        const own = store[method].bind(store) as (...args: string[]) => Promise<never>;
        vi.spyOn(store, method).mockImplementation((...args: string[]) => {
          touched.push(turn);
          return own(...args);
        });
      }
    busyClock(50);
    await turnsDuring(
      () => run(service),
      now => (turn = now),
    );
    expect(touched.length).toBeGreaterThan(3);
    expect(new Set(touched).size).toBe(touched.length);
    busyClock(0);
    expect((await turnsDuring(async () => run((await world()).service))).turns).toBe(0);
  });

  it('让出期间清空了图：停在哪里都不再写入，回执只计真删了的', async () => {
    let clearedDuring = 0;
    for (let at = 1, over = false; !over; at++) {
      const { store, service, mem } = await world();
      const deletes = vi.spyOn(mem, 'deleteMetadata');
      busyClock(50);
      let clearing: Promise<number> | undefined;
      const { result, turns } = await turnsDuring(
        () => run(service),
        turn => {
          if (turn === at) clearing = store.clearAll(silentLogger());
        },
      );
      const deleted = Object.entries(result).reduce((sum, [key, n]) => sum + (key.startsWith('deleted') ? n : 0), 0);
      expect(deleted).toBe(deletes.mock.calls.filter(([namespace]) => namespace === 'user-relation').length);
      over = turns < at;
      if (!clearing) break;
      await clearing;
      clearedDuring++;
      expect(await store.loadAll(), `第 ${at} 圈`).toEqual({ persons: [], events: [], entities: [], edges: [] });
    }
    expect(clearedDuring).toBeGreaterThan(1);
  });
});

it('按配额挑要删的：每件事、每条边只算一次分，占满 50 毫秒的每条之间都让出', async () => {
  const { service } = await world();
  let turn = 0;
  const scored: number[] = [];
  const weigh = graphUtils.effectiveWeight;
  vi.spyOn(graphUtils, 'effectiveWeight').mockImplementation((...args) => {
    scored.push(turn);
    return weigh(...args);
  });
  busyClock(50);
  const cap = { hysteresisPct: 0, targetPct: 0.5 };
  await turnsDuring(
    () => service.evictByQuota({ maxEvents: 6, maxEntities: 0, maxEdges: 6, ...cap }),
    now => (turn = now),
  );
  // 没人参与的事先按孤儿删；六件事删三件，连着的三条边跟着删，剩下九条边
  expect(scored).toHaveLength(6 + 9);
  expect(new Set(scored).size).toBe(scored.length);
});

it('找参与人直接相连的事件：每对直接相连的人之间都让得出；不按事件配额删时不找', async () => {
  const turnsWith = async (friends: number, maxEvents: number) => {
    const { store, service } = await world();
    for (let i = 1; i <= friends; i++)
      await store.upsertEdge({
        ...old,
        id: `f${i}`,
        kind: 'person-person',
        fromPersonId: 'p:0',
        toPersonId: `p:${i}`,
        relationType: 'friend',
        directed: true,
      });
    busyClock(50);
    const { turns } = await turnsDuring(() =>
      service.evictByQuota({ maxEvents, maxEntities: 0, maxEdges: 0, hysteresisPct: 0, targetPct: 0.5 }),
    );
    vi.restoreAllMocks();
    return turns;
  };
  expect(await turnsWith(5, 0)).toBe(await turnsWith(1, 0));
  expect(await turnsWith(5, 3)).toBeGreaterThan(await turnsWith(1, 3));
});

it('淘汰写回排名与社群时，读图的看到的要么都是上一次的、要么都是这一次的', async () => {
  const { store, service } = await world();
  busyClock(50);
  const seen: Array<Promise<Set<number | undefined>>> = [];
  await turnsDuring(
    () => service.evictByQuota(QUOTA),
    () => {
      seen.push(
        store.loadAll().then(g => new Set([...g.persons, ...g.events, ...g.entities].map(node => node.lastPageRankAt))),
      );
    },
  );
  const views = await Promise.all(seen);
  expect(views.length).toBeGreaterThan(20);
  expect(Math.max(...views.map(view => view.size))).toBe(1);
  const { persons, events, entities } = await store.loadAll();
  for (const node of [...persons, ...events, ...entities]) expect(node.lastPageRankAt).toBeGreaterThan(0);
});

it('淘汰途中停用：停在让出处、抛中止原因，要删的要么一个没删、要么连同关联的边都删完，排名一个不写', async () => {
  const idsOf = async ({ store }: Awaited<ReturnType<typeof world>>) => {
    const { persons, events, entities, edges } = await store.loadAll();
    return [...persons, ...events, ...entities, ...edges].map(item => item.id).sort();
  };
  const before = await idsOf(await world());
  const done = await world();
  await done.service.evictByQuota(QUOTA);
  const after = await idsOf(done);
  expect(after.length).toBeLessThan(before.length);
  busyClock(50);
  const { turns } = await turnsDuring(async () => (await world()).service.evictByQuota(QUOTA));
  const left = new Set<string>();
  for (let at = 1; at <= turns; at++) {
    const stop = new AbortController();
    const reason = new Error('停用');
    const w = await world(stop.signal);
    const work = turnsDuring(
      () => w.service.evictByQuota(QUOTA),
      turn => turn === at && stop.abort(reason),
    );
    await expect(work, `第 ${at} 圈`).rejects.toBe(reason);
    left.add(String(await idsOf(w)));
    const { persons, events, entities } = await w.store.loadAll();
    for (const node of [...persons, ...events, ...entities]) expect(node.lastPageRankAt).toBeUndefined();
  }
  expect(left).toEqual(new Set([String(before), String(after)]));
});

it('衰减回写途中停用：停在让出处、抛中止原因', async () => {
  const stop = new AbortController();
  const reason = new Error('停用');
  const { store, service } = await world(stop.signal);
  busyClock(50);
  const work = turnsDuring(
    () => service.rewriteWeights(DECAY),
    turn => turn === 3 && stop.abort(reason),
  );
  await expect(work).rejects.toBe(reason);
  const { events } = await store.loadAll();
  expect(events.filter(event => event.decayBase !== undefined)).toHaveLength(2);
});

it('衰减回写让出期间别处强化了的事件：强化留着，不被算好的旧权重盖掉', async () => {
  for (let at = 1; ; at++) {
    const { store, service } = await world();
    busyClock(50);
    let reinforced: Promise<unknown> | undefined;
    const { turns } = await turnsDuring(
      () => service.rewriteWeights(DECAY),
      turn => {
        if (turn === at) reinforced = service.reinforceEvent('v3', {});
      },
    );
    if (turns < at) break;
    await reinforced;
    const event = (await store.getEvent('v3'))!;
    expect(event, `第 ${at} 圈`).toMatchObject({ mentionCount: 2 });
    expect(event.decayBase).toBeUndefined();
  }
});

/** 把四件事并进第零场 */
const MERGE: Parameters<RelationService['mergeNodes']>[0] = {
  kind: 'event',
  canonicalId: 'v0',
  aliasIds: ['v1', 'v2', 'v3', 'v4'],
  reason: '同一场',
};
/** 合并服务的 mergeAlias 时在旁看着：before 在每次合并之前调，after 在并完第几个之后调 */
function watchMerges(service: RelationService, { before = () => {}, after = (_merged: number) => {} }) {
  const merge = service.mergeAlias.bind(service);
  let merged = 0;
  vi.spyOn(service, 'mergeAlias').mockImplementation(async opts => {
    before();
    const done = await merge(opts);
    after(++merged);
    return done;
  });
}

it('叫工具一次合并几个：每并完一个让出一次，没满 50 毫秒时不让出', async () => {
  const { service } = await world();
  let turn = 0;
  const started: number[] = [];
  watchMerges(service, { before: () => started.push(turn) });
  busyClock(50);
  const { result } = await turnsDuring(
    () => service.mergeNodes(MERGE),
    now => (turn = now),
  );
  expect(result.mergedAliasIds).toEqual(MERGE.aliasIds);
  expect(new Set(started).size).toBe(4);
  busyClock(0);
  const straight = async () => (await world()).service.mergeNodes(MERGE);
  expect((await turnsDuring(straight)).turns).toBe(0);
});

it.each([0, 1, 3, 4])('一次合并几个，并完 %i 个时停用：停在两个之间，并完的照实报，没并的原样留着', async count => {
  const stop = new AbortController();
  const { store, service } = await world(stop.signal);
  const disable = () => stop.abort(new Error('停用'));
  if (count === 0) disable();
  watchMerges(service, { after: merged => merged === count && disable() });
  busyClock(50);
  const work = service.mergeNodes(MERGE);
  const [done, left] = [MERGE.aliasIds.slice(0, count), MERGE.aliasIds.slice(count)];
  if (left.length === 0) expect((await work).mergedAliasIds).toEqual(done);
  else await expect(work).rejects.toThrow(`已并入的 [${done.join(',')}]，还没并的 [${left.join(',')}]`);
  const { events, edges } = await store.loadAll();
  const ids = events.map(event => event.id);
  expect(ids).toEqual(expect.arrayContaining(['v0', ...left]));
  expect(done.filter(id => ids.includes(id))).toEqual([]);
  for (const id of left) expect(edges.filter(edge => 'toEventId' in edge && edge.toEventId === id)).toHaveLength(1);
});

it('随机的图上，让出与不让出的维护结果逐位相同', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  for (let seed = 0; seed < 12; seed++) {
    const { int } = stream(seed);
    const now = Date.now();
    const base = () => ({
      ...old,
      lastReinforcedAt: now - int(9) * 86_400_000,
      lastMentionedAt: now - int(9),
      weight: (1 + int(9)) / 10,
    });
    const people = Array.from({ length: 12 }, (_, i) => ({ i, at: now - int(1000), mentionCount: 1 + int(5) }));
    const events = Array.from({ length: 12 }, (_, i) => ({
      ...base(),
      id: `v${i}`,
      title: `第${i}场`,
      sessionScope: 's',
    }));
    const entities = Array.from({ length: 8 }, (_, i) => ({
      ...base(),
      id: `e${i}`,
      name: `处${i}`,
      entityKind: 'place' as const,
    }));
    const edges = Array.from({ length: 40 }, (_, i): RelationEdge => {
      const common = { ...base(), id: `d${i}` };
      return i % 2
        ? {
            ...common,
            kind: 'person-event',
            fromPersonId: `p:${int(14)}`,
            toEventId: `v${int(12)}`,
            role: 'participant',
          }
        : {
            ...common,
            kind: 'person-entity',
            fromPersonId: `p:${int(12)}`,
            toEntityId: `e${int(8)}`,
            role: 'mentioned',
          };
    });
    const run = async (step: number) => {
      const { store } = await makeStore();
      const service = new RelationService(store, silentLogger());
      for (const { i, at, mentionCount } of people)
        await store.upsertPerson({
          id: `p:${i}`,
          platform: 'p',
          userId: String(i),
          firstSeenAt: 1,
          lastSeenAt: at,
          lastMentionedAt: at,
          mentionCount,
        });
      for (const event of events) await store.upsertEvent(event);
      for (const entity of entities) await store.upsertEntity(entity);
      for (const edge of edges) await store.upsertEdge(edge);
      busyClock(step);
      const evicted = await turnsDuring(() =>
        service.evictByQuota({ maxPersons: 6, maxEvents: 6, maxEntities: 5, maxEdges: 12, decay: DECAY }),
      );
      const rewritten = await turnsDuring(() => service.rewriteWeights({ halfLifeDays: 2, floor: 0.1 }));
      return {
        turns: [evicted.turns, rewritten.turns],
        results: [evicted.result, rewritten.result, await store.loadAll()],
      };
    };
    const [straight, sliced] = [await run(0), await run(50)];
    expect(straight.turns).toEqual([0, 0]);
    expect(Math.min(...sliced.turns)).toBeGreaterThan(0);
    expect(sliced.results).toEqual(straight.results);
  }
});
