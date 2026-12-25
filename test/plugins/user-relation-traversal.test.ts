import { describe, expect, it } from 'vitest';
import { SCORE_EXPANSION_LIMIT } from '../../packages/plugin-user-relation/src/service.js';
import type { RelationEdge, RelationGraphSnapshot } from '../../packages/plugin-user-relation/src/types.js';
import { edgeEndpoints } from '../../packages/plugin-user-relation/src/utils.js';
import { makeService } from '../fixtures/user-relation.js';

async function setup() {
  return (await makeService()).service;
}

describe('plugin-user-relation: 多层遍历', () => {
  describe('traverseSubgraph', () => {
    it('深度为零时只返回起点', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a', 'A');
      await svc.observePerson('onebot', 'b', 'B');
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
      });
      const sub = svc.traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 0,
        maxBreadth: 10,
        graph: await svc.loadAll(),
      });
      const ids = new Set(sub.persons.map(p => p.id));
      expect(ids.has('onebot:a')).toBe(true);
      expect(ids.has('onebot:b')).toBe(false);
      expect(sub.edges).toEqual([]);
    });

    it('depth=1 包含直接邻居人与事件', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a', 'A');
      await svc.observePerson('onebot', 'b', 'B');
      const ev = await svc.createEvent({ title: 'E', sessionScope: 'global', evidence: [] });
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
      });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev.id, role: 'participant' });
      const sub = svc.traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 1,
        maxBreadth: 10,
        graph: await svc.loadAll(),
      });
      const ids = new Set(sub.persons.map(p => p.id));
      expect(ids.has('onebot:a')).toBe(true);
      expect(ids.has('onebot:b')).toBe(true);
      expect(sub.events.map(e => e.id)).toContain(ev.id);
    });

    it('depth=2 可触达同事件的其他参与者', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.observePerson('onebot', 'c');
      const ev = await svc.createEvent({ title: 'E', sessionScope: 'global', evidence: [] });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev.id, role: 'participant' });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev.id, role: 'participant' });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:c', toEventId: ev.id, role: 'participant' });
      const sub = svc.traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 2,
        maxBreadth: 10,
        graph: await svc.loadAll(),
      });
      const ids = new Set(sub.persons.map(p => p.id));
      expect(ids.has('onebot:b')).toBe(true);
      expect(ids.has('onebot:c')).toBe(true);
    });

    it('maxBreadth 按 weight 降序截断邻居', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      for (const u of ['b', 'c', 'd', 'e']) {
        await svc.observePerson('onebot', u);
      }
      // 故意造不同 weight
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.9,
      });
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:c',
        relationType: 'friend',
        weight: 0.1,
      });
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:d',
        relationType: 'friend',
        weight: 0.8,
      });
      const sub = svc.traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 1,
        maxBreadth: 2,
        graph: await svc.loadAll(),
      });
      const ids = new Set(sub.persons.map(p => p.id));
      // 最高 weight 的 b、d 应入选，c 不应
      expect(ids.has('onebot:b')).toBe(true);
      expect(ids.has('onebot:d')).toBe(true);
      expect(ids.has('onebot:c')).toBe(false);
    });

    it('对循环图不会无限展开（visited 去重）', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
      });
      const sub = svc.traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 10,
        maxBreadth: 10,
        graph: await svc.loadAll(),
      });
      expect(sub.persons.length).toBe(2);
    });

    const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };
    const nodes: Omit<RelationGraphSnapshot, 'edges'> = {
      persons: ['a', 'b', 'c'].map(userId => ({
        ...at,
        id: `onebot:${userId}`,
        platform: 'onebot',
        userId,
        lastSeenAt: 1,
      })),
      events: ['ev1', 'ev2'].map(id => ({ ...at, id, title: id, sessionScope: 's' })),
      entities: ['en1', 'en2'].map(id => ({ ...at, id, name: id, entityKind: 'thing' as const })),
    };
    /** 从 start 走一步，最多 maxBreadth 个邻居：到了哪些节点 */
    const step = async (edges: RelationEdge[], start: string, maxBreadth = 0) => {
      const graph = { ...nodes, edges };
      const sub = (await setup()).traverseSubgraph({ startNodeIds: [start], maxDepth: 1, maxBreadth, graph });
      return [...sub.persons, ...sub.events, ...sub.entities].map(({ id }) => id).filter(id => id !== start);
    };

    it.each<[string, RelationEdge, forward: string[], backward: string[]]>([
      [
        '人与人，有向',
        {
          ...at,
          id: 'x',
          kind: 'person-person',
          fromPersonId: 'onebot:a',
          toPersonId: 'onebot:b',
          relationType: 'admirer',
          directed: true,
        },
        ['onebot:b'],
        [],
      ],
      [
        '人与人，无向',
        {
          ...at,
          id: 'x',
          kind: 'person-person',
          fromPersonId: 'onebot:a',
          toPersonId: 'onebot:b',
          relationType: 'friend',
          directed: false,
        },
        ['onebot:b'],
        ['onebot:a'],
      ],
      [
        '事件与事件，有向',
        {
          ...at,
          id: 'x',
          kind: 'event-event',
          fromEventId: 'ev1',
          toEventId: 'ev2',
          relationType: 'follows',
          directed: true,
        },
        ['ev2'],
        [],
      ],
      [
        '实体与实体，有向',
        {
          ...at,
          id: 'x',
          kind: 'entity-entity',
          fromEntityId: 'en1',
          toEntityId: 'en2',
          relationType: 'part-of',
          directed: true,
        },
        ['en2'],
        [],
      ],
      [
        '事件与实体，记成有向的',
        {
          ...at,
          id: 'x',
          kind: 'event-entity',
          fromEventId: 'ev1',
          toEntityId: 'en1',
          relationType: 'about',
          directed: true,
        },
        ['en1'],
        ['ev1'],
      ],
      [
        '人与事件',
        { ...at, id: 'x', kind: 'person-event', fromPersonId: 'onebot:a', toEventId: 'ev1', role: 'participant' },
        ['ev1'],
        ['onebot:a'],
      ],
    ])('同类之间的有向边只从 from 走到 to，其余两头都走得：%s', async (_, edge, forward, backward) => {
      const [from, to] = edgeEndpoints(edge);
      expect(await step([edge], from)).toEqual(forward);
      expect(await step([edge], to)).toEqual(backward);
    });

    it('起点不在图里：事件与实体不收，人照收（他的边可能先入库）', async () => {
      const edges: RelationEdge[] = [
        { ...at, id: 'x1', kind: 'person-event', fromPersonId: 'onebot:z', toEventId: 'ev1', role: 'participant' },
        { ...at, id: 'x2', kind: 'person-event', fromPersonId: 'onebot:a', toEventId: 'gone', role: 'participant' },
      ];
      expect(await step(edges, 'onebot:z')).toEqual(['ev1']);
      expect(await step(edges, 'gone')).toEqual([]);
    });

    it('同样重的边先走到人、再事件、后实体；同一类的照图里的次序', async () => {
      const from = { fromPersonId: 'onebot:a' };
      const edges: RelationEdge[] = [
        { ...at, ...from, id: 'x1', kind: 'person-entity', toEntityId: 'en1', role: 'mentioned' },
        { ...at, ...from, id: 'x2', kind: 'person-event', toEventId: 'ev2', role: 'participant' },
        { ...at, ...from, id: 'x3', kind: 'person-event', toEventId: 'ev1', role: 'participant' },
        {
          ...at,
          ...from,
          id: 'x4',
          kind: 'person-person',
          toPersonId: 'onebot:b',
          relationType: 'friend',
          directed: false,
        },
      ];
      expect(await step(edges, 'onebot:a', 1)).toEqual(['onebot:b']);
      expect(await step(edges, 'onebot:a', 2)).toEqual(['onebot:b', 'ev2']);
      expect(await step(edges, 'onebot:a', 3)).toEqual(['onebot:b', 'ev1', 'ev2']);
    });

    it('交回的边照图里的次序，不照走到的次序', async () => {
      const friend = (id: string, from: string, to: string, weight: number): RelationEdge => ({
        ...at,
        id,
        weight,
        kind: 'person-person',
        fromPersonId: `onebot:${from}`,
        toPersonId: `onebot:${to}`,
        relationType: 'friend',
        directed: false,
      });
      const edges = [friend('x1', 'b', 'c', 0.5), friend('x2', 'a', 'c', 0.9), friend('x3', 'a', 'b', 0.2)];
      const sub = (await setup()).traverseSubgraph({
        startNodeIds: ['onebot:a'],
        maxDepth: 2,
        maxBreadth: 0,
        graph: { ...nodes, edges },
      });
      expect(sub.edges.map(({ id }) => id)).toEqual(['x1', 'x2', 'x3']);
    });
  });

  describe('findPath', () => {
    it('起点=终点 → 单节点路径', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      const r = svc.findPath('onebot:a', 'onebot:a', 3, await svc.loadAll());
      expect(r).not.toBeNull();
      expect(r?.edges).toEqual([]);
      expect(r?.nodes.length).toBe(1);
    });

    it('直接好友 → 1 边路径', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
      });
      const r = svc.findPath('onebot:a', 'onebot:b', 3, await svc.loadAll());
      expect(r?.edges.length).toBe(1);
    });

    async function eventPath(depth: number) {
      const svc = await setup();
      const ev = await svc.createEvent({ title: 'E', sessionScope: 'global', evidence: [] });
      for (const userId of ['a', 'b']) {
        const p = await svc.observePerson('onebot', userId);
        await svc.addPersonEventEdge({ fromPersonId: p.id, toEventId: ev.id, role: 'participant' });
      }
      return svc.findPath('onebot:a', 'onebot:b', depth, await svc.loadAll());
    }

    it('通过事件桥连接 → 2 边路径', async () => {
      const r = await eventPath(3);
      expect(r?.edges.length).toBe(2);
      expect(r?.nodes.length).toBe(3); // a, event, b
    });

    it('超出 maxDepth → null', async () => {
      const r = await eventPath(1);
      expect(r).toBeNull();
    });

    it('无连通 → null', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const r = svc.findPath('onebot:a', 'onebot:b', 5, await svc.loadAll());
      expect(r).toBeNull();
    });
  });

  describe('scoreBetween', () => {
    it('同节点 → score=1', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      const r = svc.scoreBetween('onebot:a', 'onebot:a', { graph: await svc.loadAll() });
      expect(r.score).toBe(1);
      expect(r.shortestLength).toBe(0);
    });

    it('实体与人物的连接可双向查找，任一端点缺失的边不参与评分', async () => {
      const svc = await setup();
      const a = await svc.observePerson('p', 'a');
      const b = await svc.createEntity({ name: '茶馆', entityKind: 'place', evidence: [] });
      await svc.addPersonEntityEdge({ fromPersonId: a.id, toEntityId: b.id, role: 'owner' });
      const snapshot = await svc.loadAll();
      for (const [from, to] of [
        [a.id, b.id],
        [b.id, a.id],
      ]) {
        expect(svc.findPath(from, to, 1, await svc.loadAll())?.nodes.map(n => n.id)).toEqual([from, to]);
        const score = svc.scoreBetween(from, to, { mode: 'directed', graph: await svc.loadAll() });
        expect(score.directlyConnected).toBe(true);
        expect(score.topPaths[0].nodes.map(n => n.id)).toEqual([from, to]);
        expect(svc.scoreBetween(from, to, { graph: { ...snapshot, entities: [] } })).toMatchObject({
          score: 0,
          pathsConsidered: 0,
        });
      }
    });

    it('共同邻居排除单边邻居、缺失的第三方和自环中的端点', async () => {
      const svc = await setup();
      const [a, b, c] = await Promise.all(['a', 'b', 'c'].map(id => svc.observePerson('p', id)));
      const direct = await svc.addPersonPersonEdge({ fromPersonId: a.id, toPersonId: b.id, relationType: 'friend' });
      await svc.addPersonPersonEdge({ fromPersonId: a.id, toPersonId: c.id, relationType: 'friend' });
      const stored = await svc.loadAll();
      const edges = [
        ...stored.edges,
        { ...direct, toPersonId: a.id },
        { ...direct, fromPersonId: b.id },
        { ...direct, toPersonId: 'p:missing' },
        { ...direct, fromPersonId: b.id, toPersonId: 'p:missing' },
      ];
      const snapshot = { ...stored, edges };
      expect(svc.pairNeighbors(snapshot, a.id, b.id).commonNeighbors).toEqual([]);
    });

    it.each(['onebot:x', 'onebot:y'])('起点不存在时，与 %s 的联系得分为零', async to => {
      const svc = await setup();
      const r = svc.scoreBetween('onebot:x', to, { graph: await svc.loadAll() });
      expect(r.score).toBe(0);
      expect(r.shortestLength).toBeNull();
      expect(r.topPaths).toEqual([]);
    });

    it('直接好友 → directlyConnected=true，score>0', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
      });
      const r = svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      expect(r.directlyConnected).toBe(true);
      expect(r.shortestLength).toBe(1);
      expect(r.score).toBeGreaterThan(0);
      expect(r.topPaths.length).toBeGreaterThan(0);
    });

    it('多条间接路径累加 > 单条路径', async () => {
      const buildPair = async (withSecondBridge: boolean) => {
        const svc = await setup();
        await svc.observePerson('onebot', 'a');
        await svc.observePerson('onebot', 'b');
        const ev1 = await svc.createEvent({ title: 'E1', sessionScope: 'global', evidence: [] });
        await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev1.id, role: 'participant' });
        await svc.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev1.id, role: 'participant' });
        if (withSecondBridge) {
          const ev2 = await svc.createEvent({ title: 'E2', sessionScope: 'global', evidence: [] });
          await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev2.id, role: 'participant' });
          await svc.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev2.id, role: 'participant' });
        }
        return svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      };
      const r1 = await buildPair(false);
      const r2 = await buildPair(true);
      expect(r2.pathsConsidered).toBeGreaterThan(r1.pathsConsidered);
      expect(r2.rawScore).toBeGreaterThan(r1.rawScore);
    });

    it('解释路径只给贡献最高的几条，从高到低，同分的先找到在前；条数照全部路径计', async () => {
      const svc = await setup();
      for (const id of ['a', 'b', '1', '2', '3', '4']) await svc.observePerson('onebot', id);
      for (const [via, weight] of [
        ['1', 0.4],
        ['2', 0.9],
        ['3', 0.6],
        ['4', 0.6],
      ] as const)
        for (const end of ['a', 'b'])
          await svc.addPersonPersonEdge({
            fromPersonId: `onebot:${end}`,
            toPersonId: `onebot:${via}`,
            relationType: 'friend',
            directed: false,
            weight,
          });
      const graph = await svc.loadAll();
      const top = (topPaths: number) => {
        const r = svc.scoreBetween('onebot:a', 'onebot:b', { maxDepth: 2, topPaths, mode: 'directed', graph });
        expect(r.pathsConsidered).toBe(4);
        return r.topPaths.map(p => p.nodes[1].id);
      };
      const order = graph.edges
        .map(e => edgeEndpoints(e))
        .filter(([from, to]) => from === 'onebot:a' && /[34]$/.test(to));
      const [first, second] = order.map(([, to]) => to);
      expect(top(2)).toEqual(['onebot:2', first]);
      expect(top(10)).toEqual(['onebot:2', first, second, 'onebot:1']);
    });

    it('同一张图上评多对节点共用一份图索引：评分时不再读图，各对的结果与逐对调 scoreBetween 相同，前面的评分不影响后面的', async () => {
      const svc = await setup();
      for (const id of ['a', 'b', 'c', 'd', 'e']) await svc.observePerson('onebot', id);
      for (const [title, members] of [
        ['E1', 'abc'],
        ['E2', 'bcd'],
        ['E3', 'ae'],
      ]) {
        const event = await svc.createEvent({ title, sessionScope: 'global', evidence: [] });
        for (const m of members)
          await svc.addPersonEventEdge({ fromPersonId: `onebot:${m}`, toEventId: event.id, role: 'participant' });
      }
      const tea = await svc.createEntity({ name: '茶馆', entityKind: 'place', evidence: [] });
      for (const m of 'de')
        await svc.addPersonEntityEdge({ fromPersonId: `onebot:${m}`, toEntityId: tea.id, role: 'owner' });
      await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:d', relationType: 'admirer' });
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:b',
        toPersonId: 'onebot:e',
        relationType: 'friend',
        directed: false,
      });
      const graph = await svc.loadAll();
      const ids = [...graph.persons, ...graph.events, ...graph.entities].map(n => n.id).concat('onebot:missing');
      const options = [
        {},
        { mode: 'directed', maxDepth: 3, topPaths: 5 },
        { maxDepth: 6, expansionLimit: 40 },
      ] as const;
      let reads = 0;
      const watched = new Proxy(graph, {
        get(target, key) {
          reads++;
          return Reflect.get(target, key);
        },
      });
      const score = svc.scorer(watched);
      const built = reads;
      for (const from of ids)
        for (const to of ids)
          for (const opts of options)
            expect(score(from, to, opts)).toEqual(svc.scoreBetween(from, to, { ...opts, graph }));
      expect(reads, '评分只用建好的索引').toBe(built);
    });

    it('路径扩展到上限就停：短的路径先算完，写明只看了部分路径，分数只算已找到的', async () => {
      const svc = await setup();
      const ring = ['1', '2', '3', '4', '5'];
      for (const id of ['a', 'b', ...ring]) await svc.observePerson('onebot', id);
      const link = (from: string, to: string) =>
        svc.addPersonPersonEdge({
          fromPersonId: `onebot:${from}`,
          toPersonId: `onebot:${to}`,
          relationType: 'friend',
          directed: false,
        });
      for (const [i, x] of ring.entries()) for (const y of ['a', ...ring.slice(i + 1), 'b']) await link(x, y);
      const direct = await link('a', 'b');
      const stored = await svc.loadAll();
      // a、b 直连的边排在最后：顺着邻接表一路深搜的话，上限在回到这条边之前就用完了
      const edges = stored.edges.toSorted((x, y) => Number(x.id === direct.id) - Number(y.id === direct.id));
      const graph = { ...stored, edges };
      const score = (expansionLimit?: number) =>
        svc.scoreBetween('onebot:a', 'onebot:b', { maxDepth: 6, mode: 'directed', graph, expansionLimit });
      const full = score();
      const cut = score(20);
      expect(full).toMatchObject({ partial: false, pathsConsidered: 326 });
      expect(cut).toMatchObject({ partial: true, directlyConnected: true });
      expect(cut.pathsConsidered).toBeLessThan(full.pathsConsidered);
      expect(cut.katzScore).toBeLessThan(full.katzScore);
    });

    it('扩展次数不超过上限：一条边、深度 2 要走两步，上限 1 时算没看全，上限 2 时看全', async () => {
      const svc = await setup();
      for (const id of ['a', 'b']) await svc.observePerson('onebot', id);
      await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:b', relationType: 'friend' });
      const graph = await svc.loadAll();
      const score = (expansionLimit: number) =>
        svc.scoreBetween('onebot:a', 'onebot:b', { maxDepth: 2, mode: 'directed', graph, expansionLimit });
      expect(score(1)).toMatchObject({ partial: true, pathsConsidered: 1 });
      expect(score(2)).toMatchObject({ partial: false, pathsConsidered: 1 });
    });

    it('不给上限时用默认的：两两相识的二十人里按最大深度评分，停在上限处并写明只看了部分路径', async () => {
      const svc = await setup();
      const now = Date.now();
      const ids = Array.from({ length: 20 }, (_, i) => String(i));
      const graph: RelationGraphSnapshot = {
        persons: ids.map(userId => ({
          id: `onebot:${userId}`,
          platform: 'onebot',
          userId,
          firstSeenAt: now,
          lastSeenAt: now,
          lastMentionedAt: now,
          mentionCount: 1,
        })),
        events: [],
        entities: [],
        edges: ids.flatMap((from, i) =>
          ids.slice(i + 1).map(to => ({
            id: `${from}-${to}`,
            kind: 'person-person' as const,
            fromPersonId: `onebot:${from}`,
            toPersonId: `onebot:${to}`,
            relationType: 'friend',
            directed: false,
            weight: 0.5,
            firstSeenAt: now,
            lastReinforcedAt: now,
            evidence: [],
          })),
        ),
      };
      const r = svc.scoreBetween('onebot:0', 'onebot:1', { maxDepth: 6, graph });
      expect(r).toMatchObject({ partial: true, directlyConnected: true });
      expect(r.pathsConsidered).toBeLessThanOrEqual(SCORE_EXPANSION_LIMIT);
    });

    it('无连通 → score=0', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const r = svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      expect(r.score).toBe(0);
      expect(r.pathsConsidered).toBe(0);
    });

    it('直接连接 boost > 仅间接 2 跳路径（同等其它条件）', async () => {
      const buildDirect = async () => {
        const svc = await setup();
        await svc.observePerson('onebot', 'a');
        await svc.observePerson('onebot', 'b');
        await svc.addPersonPersonEdge({
          fromPersonId: 'onebot:a',
          toPersonId: 'onebot:b',
          relationType: 'friend',
        });
        return svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      };
      const buildIndirect = async () => {
        const svc = await setup();
        await svc.observePerson('onebot', 'a');
        await svc.observePerson('onebot', 'b');
        await svc.observePerson('onebot', 'c');
        await svc.addPersonPersonEdge({
          fromPersonId: 'onebot:a',
          toPersonId: 'onebot:c',
          relationType: 'friend',
        });
        await svc.addPersonPersonEdge({
          fromPersonId: 'onebot:c',
          toPersonId: 'onebot:b',
          relationType: 'friend',
        });
        return svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      };
      const direct = await buildDirect();
      const indirect = await buildIndirect();
      expect(direct.directlyConnected).toBe(true);
      expect(indirect.directlyConnected).toBe(false);
      expect(direct.score).toBeGreaterThan(indirect.score);
    });

    it('Adamic-Adar：小度共同邻居 > 大度共同邻居（同等路径数）', async () => {
      // 场景1：a/b 通过 1 个 person-person 共同朋友 C 连接（C 只有 a/b 两个邻居 = 度 2）
      const smallDeg = async () => {
        const svc = await setup();
        await svc.observePerson('onebot', 'a');
        await svc.observePerson('onebot', 'b');
        await svc.observePerson('onebot', 'c');
        await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:c', relationType: 'friend' });
        await svc.addPersonPersonEdge({ fromPersonId: 'onebot:c', toPersonId: 'onebot:b', relationType: 'friend' });
        return svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      };
      // 场景2：a/b 通过 1 个共同事件 E 连接，E 还牵涉 5 个其它人 → E 度 = 7
      const bigDeg = async () => {
        const svc = await setup();
        await svc.observePerson('onebot', 'a');
        await svc.observePerson('onebot', 'b');
        const ev = await svc.createEvent({ title: 'big', sessionScope: 'global', evidence: [] });
        await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev.id, role: 'participant' });
        await svc.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev.id, role: 'participant' });
        for (let i = 0; i < 5; i++) {
          await svc.observePerson('onebot', `p${i}`);
          await svc.addPersonEventEdge({ fromPersonId: `onebot:p${i}`, toEventId: ev.id, role: 'participant' });
        }
        return svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      };
      const r1 = await smallDeg();
      const r2 = await bigDeg();
      expect(r1.commonNeighbors.length).toBe(1);
      expect(r2.commonNeighbors.length).toBe(1);
      // 小度共同邻居 AA 贡献更大
      expect(r1.commonNeighbors[0]!.aaContribution).toBeGreaterThan(r2.commonNeighbors[0]!.aaContribution);
    });

    it('mode 默认 symmetric，返回 mode 字段', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:b', relationType: 'friend' });
      const r = svc.scoreBetween('onebot:a', 'onebot:b', { graph: await svc.loadAll() });
      expect(r.mode).toBe('symmetric');
      expect(r.forwardKatzScore).toBeGreaterThan(0);
    });

    it('directed 模式：admirer A→B 单向声明，score(B,A)=0', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'fan');
      await svc.observePerson('onebot', 'idol');
      // 粉丝→偶像：admirer 必须主动方写
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:fan',
        toPersonId: 'onebot:idol',
        relationType: 'admirer',
      });
      const ab = svc.scoreBetween('onebot:fan', 'onebot:idol', { mode: 'directed', graph: await svc.loadAll() });
      const ba = svc.scoreBetween('onebot:idol', 'onebot:fan', { mode: 'directed', graph: await svc.loadAll() });
      expect(ab.katzScore).toBeGreaterThan(0);
      expect(ab.directlyConnected).toBe(true);
      expect(ba.katzScore).toBe(0);
      // 但 AA 共同邻居此场景为空，所以 score 也是 0
      expect(ba.score).toBe(0);
      expect(ba.backwardKatzScore).toBe(0);
    });

    it('symmetric 模式：admirer 单向，但 score(A,B)=score(B,A) 同值', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'fan');
      await svc.observePerson('onebot', 'idol');
      await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:fan',
        toPersonId: 'onebot:idol',
        relationType: 'admirer',
      });
      const ab = svc.scoreBetween('onebot:fan', 'onebot:idol', { mode: 'symmetric', graph: await svc.loadAll() });
      const ba = svc.scoreBetween('onebot:idol', 'onebot:fan', { mode: 'symmetric', graph: await svc.loadAll() });
      expect(ab.score).toBeGreaterThan(0);
      // symmetric 取 max(forward,backward)；fan→idol 那条弧两端互换后角色互换
      expect(ba.score).toBeCloseTo(ab.score, 6);
      expect(ab.topPaths[0].direction).toBe('forward');
      expect(ba.topPaths[0].direction).toBe('backward');
      expect(ba.backwardKatzScore).toBeCloseTo(ab.forwardKatzScore, 6);
      expect(ba.forwardKatzScore).toBeCloseTo(ab.backwardKatzScore, 6);
    });

    it('directed：仅单方面写 friend（仅 A→B），B 视角看 A 无 katz 路径', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:b', relationType: 'friend' });
      const ba = svc.scoreBetween('onebot:b', 'onebot:a', { mode: 'directed', graph: await svc.loadAll() });
      expect(ba.katzScore).toBe(0);
      expect(ba.shortestLength).toBeNull();
    });

    it('桥型 person-event：参与即对称，两 mode 下都互通', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const ev = await svc.createEvent({ title: 'meet', sessionScope: 'global', evidence: [] });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev.id, role: 'participant' });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev.id, role: 'participant' });
      const ab = svc.scoreBetween('onebot:a', 'onebot:b', { mode: 'directed', graph: await svc.loadAll() });
      const ba = svc.scoreBetween('onebot:b', 'onebot:a', { mode: 'directed', graph: await svc.loadAll() });
      expect(ab.katzScore).toBeGreaterThan(0);
      expect(ba.katzScore).toBeGreaterThan(0);
      // 桥型对称：两方向 katz 相等
      expect(ab.katzScore).toBeCloseTo(ba.katzScore, 6);
    });

    it('topPaths 携带 direction 字段', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      await svc.addPersonPersonEdge({ fromPersonId: 'onebot:a', toPersonId: 'onebot:b', relationType: 'friend' });
      const r = svc.scoreBetween('onebot:a', 'onebot:b', { mode: 'symmetric', graph: await svc.loadAll() });
      expect(r.topPaths.length).toBeGreaterThan(0);
      for (const p of r.topPaths) {
        expect(['forward', 'backward']).toContain(p.direction);
      }
    });
  });

  describe('searchEvents', () => {
    it('substring 匹配标题', async () => {
      const svc = await setup();
      await svc.createEvent({ title: '直播讨论', sessionScope: 'global', evidence: [] });
      await svc.createEvent({ title: '其他事件', sessionScope: 'global', evidence: [] });
      const r = svc.searchEvents({ keyword: '直播', graph: await svc.loadAll() });
      expect(r.length).toBe(1);
      expect(r[0]?.title).toBe('直播讨论');
    });

    it('匹配 summary', async () => {
      const svc = await setup();
      await svc.createEvent({ title: 'X', summary: '包含 keyword 的描述', sessionScope: 'global', evidence: [] });
      const r = svc.searchEvents({ keyword: 'KEYWORD', graph: await svc.loadAll() });
      expect(r.length).toBe(1);
    });

    it('按 lastReinforcedAt 倒序', async () => {
      const svc = await setup();
      const e1 = await svc.createEvent({ title: '老', sessionScope: 'global', evidence: [] });
      await new Promise(r => setTimeout(r, 2));
      const e2 = await svc.createEvent({ title: '新', sessionScope: 'global', evidence: [] });
      const r = svc.searchEvents({ keyword: '', graph: await svc.loadAll() });
      expect(r[0]?.id).toBe(e2.id);
      expect(r[1]?.id).toBe(e1.id);
    });

    it('limit 限制结果数', async () => {
      const svc = await setup();
      for (let i = 0; i < 5; i++) {
        await svc.createEvent({ title: `E${i}`, sessionScope: 'global', evidence: [] });
      }
      expect(svc.searchEvents({ limit: 2, graph: await svc.loadAll() })).toHaveLength(2);
      for (const limit of [0, -1]) expect(svc.searchEvents({ limit, graph: await svc.loadAll() })).toHaveLength(5);
    });

    it('sessionScope 在截断之前过滤：更新的别处事件再多也不挤掉本会话的', async () => {
      const svc = await setup();
      const mine = await svc.createEvent({ title: '本群', sessionScope: 'S', evidence: [] });
      await new Promise(r => setTimeout(r, 2));
      for (let i = 0; i < 3; i++) await svc.createEvent({ title: `别处${i}`, sessionScope: 'T', evidence: [] });
      const r = svc.searchEvents({ sessionScope: 'S', limit: 1, graph: await svc.loadAll() });
      expect(r.map(e => e.id)).toEqual([mine.id]);
    });

    it('空关键词 + 无事件 → []', async () => {
      const svc = await setup();
      const r = svc.searchEvents({ graph: await svc.loadAll() });
      expect(r).toEqual([]);
    });
  });

  describe('getTimeline', () => {
    it('从原事件和后续事件都能查到对方，时间线保留关系的实际方向', async () => {
      const svc = await setup();
      const first = await svc.createEvent({ title: '吵架', sessionScope: 's', evidence: [] });
      const next = await svc.createEvent({ title: '和好', sessionScope: 's', evidence: [] });
      const edge = await svc.addEventEventEdge({
        fromEventId: next.id,
        toEventId: first.id,
        relationType: 'follows',
        directed: true,
      });
      expect(svc.getTimeline({ nodeId: first.id, graph: await svc.loadAll() })).toEqual([
        { event: next, viaEdge: edge },
      ]);
      expect(svc.getTimeline({ nodeId: next.id, graph: await svc.loadAll() })).toEqual([
        { event: first, viaEdge: edge },
      ]);
    });

    it('sessionScope 在截断之前过滤：更新的别处事件再多也不挤掉本会话的', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a', 'A');
      const mine = await svc.createEvent({ title: '本群', sessionScope: 'S', evidence: [] });
      await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: mine.id, role: 'participant' });
      await new Promise(r => setTimeout(r, 2));
      for (let i = 0; i < 3; i++) {
        const ev = await svc.createEvent({ title: `别处${i}`, sessionScope: 'T', evidence: [] });
        await svc.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev.id, role: 'participant' });
      }
      const r = svc.getTimeline({ nodeId: 'onebot:a', sessionScope: 'S', limit: 1, graph: await svc.loadAll() });
      expect(r.map(it => it.event.id)).toEqual([mine.id]);
    });

    it('sessionScope 下以别处的事件为起点：连着它的边一并去掉，本会话的事件也不经它带出', async () => {
      const svc = await setup();
      const mine = await svc.createEvent({ title: '本群', sessionScope: 'S', evidence: [] });
      const elsewhere = await svc.createEvent({ title: '别处', sessionScope: 'T', evidence: [] });
      await svc.addEventEventEdge({ fromEventId: elsewhere.id, toEventId: mine.id, relationType: 'related' });
      expect(svc.getTimeline({ nodeId: elsewhere.id, sessionScope: 'S', graph: await svc.loadAll() })).toEqual([]);
      const all = svc.getTimeline({ nodeId: elsewhere.id, graph: await svc.loadAll() });
      expect(all.map(it => it.event.id)).toEqual([mine.id]);
    });
  });

  describe('correctEdge', () => {
    it('weaken 成功降低 weight 并写入 weightHistory', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const e = await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.3,
      });
      const r = await svc.correctEdge({ edgeId: e.id, action: 'weaken', reason: '关系淡化' });
      expect(r.action).toBe('weakened');
      expect(r.to).toBeLessThan(r.from);
      expect(r.edge?.weight).toBeLessThan(0.3);
      expect((r.edge?.weightHistory ?? []).length).toBe(1);
      expect(r.edge?.weightHistory?.[0]?.action).toBe('weaken');
      expect(r.edge?.weightHistory?.[0]?.reason).toBe('关系淡化');
    });

    it('strengthen 成功提高 weight 但封顶 1', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const e = await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.8,
      });
      const r = await svc.correctEdge({ edgeId: e.id, action: 'strengthen', multiplier: 2, reason: '关键关系' });
      expect(r.action).toBe('strengthened');
      expect(r.edge?.weight).toBe(1);
    });

    it('weight ≥ 0.5 时禁止直接 remove（阶梯保护）', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const e = await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.7,
      });
      await expect(svc.correctEdge({ edgeId: e.id, action: 'remove', reason: '错误' })).rejects.toThrow(/≥ 0\.5/);
    });

    it('remove 后 store 中边被物理删除（无脏数据）', async () => {
      const { service: svc, store } = await makeService();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const e = await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.2,
      });
      const r = await svc.correctEdge({ edgeId: e.id, action: 'remove', reason: '幻觉' });
      expect(r.action).toBe('removed');
      expect(await store.getEdge(e.id)).toBeUndefined();
    });

    it('实体之间的别名边禁操作：修边与删边都拒绝', async () => {
      const { service: svc, store } = await makeService();
      const a = await svc.createEntity({ name: '绝巴', entityKind: 'work', evidence: [] });
      const b = await svc.createEntity({ name: '绝密公司上巴谷', entityKind: 'work', evidence: [] });
      // 直接绕过 addEntityEntityEdge（会触发 mergeAlias 把 alias 边一并 cascade 删掉），
      // 用 store.upsertEdge 直接落一条 alias 边来测拒绝路径。
      const now = Date.now();
      const e = {
        id: globalThis.crypto.randomUUID(),
        kind: 'entity-entity' as const,
        fromEntityId: a.id,
        toEntityId: b.id,
        relationType: 'is-alias-of',
        directed: true,
        weight: 0.2,
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: [],
      };
      await store.upsertEdge(e);
      // 两处拒绝说的是同一个办法，照着做得到：是同一个的并完，边随之没了
      const refusals = await Promise.all([
        svc.correctEdge({ edgeId: e.id, action: 'weaken', reason: 'x' }).catch(String),
        svc.deleteEdgeWithGuard({ edgeId: e.id, reason: 'x' }).catch(String),
      ]);
      for (const refusal of refusals) {
        expect(refusal).toContain('别名边（is-alias-of）不能');
        expect(refusal).toContain('还没并完，下次整理会接着并。要现在并完，用 user_relation_merge_nodes');
      }
      await svc.mergeNodes({ kind: 'entity', canonicalId: b.id, aliasIds: [a.id], reason: '同一个' });
      expect(await store.getEdge(e.id)).toBeUndefined();
    });

    it('图里留着的人物之间的别名边当普通关系：修边与删边照常', async () => {
      const { service: svc, store } = await makeService();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const now = Date.now();
      const [alias, alt] = ['is-alias-of', 'alt-account-of'].map(relationType => ({
        id: globalThis.crypto.randomUUID(),
        kind: 'person-person' as const,
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType,
        directed: true,
        weight: 0.2,
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: [],
      }));
      await store.upsertEdge(alias);
      await store.upsertEdge(alt);
      expect((await svc.correctEdge({ edgeId: alias.id, action: 'weaken', reason: 'x' })).action).toBe('weakened');
      await svc.deleteEdgeWithGuard({ edgeId: alt.id, reason: 'x' });
      expect(await store.getEdge(alt.id)).toBeUndefined();
    });

    it('reason 缺失 / 不存在的 edge → 报错', async () => {
      const svc = await setup();
      await expect(svc.correctEdge({ edgeId: 'x', action: 'weaken', reason: '' })).rejects.toThrow(/reason 必填/);
      await expect(svc.correctEdge({ edgeId: 'nope', action: 'weaken', reason: 'r' })).rejects.toThrow(/不存在/);
    });

    it('weaken multiplier 越界 → 报错', async () => {
      const svc = await setup();
      await svc.observePerson('onebot', 'a');
      await svc.observePerson('onebot', 'b');
      const e = await svc.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:b',
        relationType: 'friend',
        weight: 0.3,
      });
      await expect(svc.correctEdge({ edgeId: e.id, action: 'weaken', multiplier: 2, reason: 'r' })).rejects.toThrow(
        /\(0, 1\)/,
      );
    });
  });
});
