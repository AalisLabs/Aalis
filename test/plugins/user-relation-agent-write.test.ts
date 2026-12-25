import { describe, expect, it, vi } from 'vitest';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type App, services } from '../../packages/core/src/index.js';
import type { EvidenceRef } from '../../packages/plugin-user-relation/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import {
  addEntityEntityEdge,
  addEventEntityEdge,
  addEventEventEdge,
  addPersonEntityEdge,
  addPersonEventEdge,
  addPersonPersonEdge,
  createEntity,
  createEvent,
  getEntity,
  getEvent,
  makeService,
  mergeAlias,
  observePerson,
  putEvent,
} from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

const ev = (overrides: Partial<EvidenceRef> = {}): EvidenceRef => ({
  sessionId: 'sessA',
  messageIds: ['m1'],
  quote: 'hello',
  extractedAt: Date.now(),
  ...overrides,
});

describe('user-relation: event sessionScope 隔离', () => {
  it('同 title 不同 session 视为不同事件', async () => {
    const { service } = await makeService();
    const a = await createEvent(service, {
      title: '约定下周聚餐',
      sessionScope: 'group:1',
      evidence: [ev({ sessionId: 'group:1' })],
    });
    const b = await createEvent(service, {
      title: '约定下周聚餐',
      sessionScope: 'group:2',
      evidence: [ev({ sessionId: 'group:2' })],
    });
    expect(a.id).not.toBe(b.id);
    expect(a.sessionScope).toBe('group:1');
    expect(b.sessionScope).toBe('group:2');
  });

  it('同 title 同 session 合并', async () => {
    const { service } = await makeService();
    const a = await createEvent(service, {
      title: '约定下周聚餐',
      sessionScope: 'group:1',
      evidence: [ev({ sessionId: 'group:1' })],
    });
    const b = await createEvent(service, {
      title: '约定下周聚餐',
      sessionScope: 'group:1',
      evidence: [ev({ sessionId: 'group:1', messageIds: ['m2'] })],
    });
    expect(a.id).toBe(b.id);
  });

  it("显式 sessionScope='global' 跨 session 合并", async () => {
    const { service } = await makeService();
    const a = await createEvent(service, {
      title: '双十一',
      sessionScope: 'global',
      evidence: [ev({ sessionId: 'group:1' })],
    });
    const b = await createEvent(service, {
      title: '双十一',
      sessionScope: 'global',
      evidence: [ev({ sessionId: 'group:2' })],
    });
    expect(b.id).toBe(a.id);
    expect(a.sessionScope).toBe('global');
  });

  it("'global' 与具体 sessionId 不合并", async () => {
    const { service } = await makeService();
    const a = await createEvent(service, {
      title: '热点',
      sessionScope: 'global',
      evidence: [ev({ sessionId: 'group:1' })],
    });
    const b = await createEvent(service, {
      title: '热点',
      sessionScope: 'group:1',
      evidence: [ev({ sessionId: 'group:1' })],
    });
    expect(a.id).not.toBe(b.id);
    expect(a.sessionScope).toBe('global');
    expect(b.sessionScope).toBe('group:1');
  });
});

describe('user-relation: mergeAlias 照调用方给的方向', () => {
  it('被合并的一方名字更长、别名更多，也并进调用方指定留下的那一方', async () => {
    const { store, service } = await makeService();
    const alias = await createEntity(service, {
      name: '绝密航天模式（三角洲行动）',
      entityKind: 'work',
      aliases: ['绝密航天', '航天'],
      evidence: [ev()],
    });
    const canonical = await createEntity(service, { name: '航天模式', entityKind: 'work', evidence: [ev()] });

    await mergeAlias(service, { aliasId: alias.id, canonicalId: canonical.id, kind: 'entity' });

    expect(await getEntity(store, alias.id)).toBeUndefined();
    const kept = await getEntity(store, canonical.id);
    expect(kept?.name).toBe('航天模式');
    expect(kept?.aliases).toEqual(expect.arrayContaining(['绝密航天模式（三角洲行动）', '绝密航天', '航天']));
  });
});

describe('user-relation: event-event is-alias-of 跨 sessionScope 防护', () => {
  it('两个属于不同 session 的同名事件被 LLM 标 is-alias-of → 降级为 related，不合并', async () => {
    const logger = silentLogger();
    const { service, store } = await makeService(logger);
    const a = await createEvent(service, {
      title: '聊三角洲',
      sessionScope: 'group:A',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    const b = await createEvent(service, {
      title: '聊三角洲',
      sessionScope: 'group:B',
      evidence: [ev({ sessionId: 'group:B' })],
    });
    expect(a.id).not.toBe(b.id);
    const warnSpy = vi.spyOn(logger, 'warn');
    const edge = await addEventEventEdge(service, {
      fromEventId: a.id,
      toEventId: b.id,
      relationType: 'is-alias-of',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    // 边被降级
    expect(edge.relationType).toBe('related');
    expect(warnSpy).toHaveBeenCalled();
    // 两个 event 仍独立存在（未被 mergeAlias 吞掉）
    expect(await getEvent(store, a.id)).toBeDefined();
    expect(await getEvent(store, b.id)).toBeDefined();
  });

  it('同 session 的两事件 is-alias-of 仍可正常合并', async () => {
    const { service, store } = await makeService();
    const a = await createEvent(service, {
      title: '约定聚餐',
      sessionScope: 'group:A',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    const b = await createEvent(service, {
      title: '约定吃饭',
      sessionScope: 'group:A',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    expect(a.id).not.toBe(b.id);
    await addEventEventEdge(service, {
      fromEventId: a.id,
      toEventId: b.id,
      relationType: 'is-alias-of',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    expect((await store.loadAll()).events).toMatchObject([{ id: b.id, aliases: ['约定聚餐'] }]);
  });

  it('global hub 与 specific scope event 的 is-alias-of 允许（global 表示已显式跨会话）', async () => {
    const { service } = await makeService();
    const hub = await createEvent(service, {
      title: '三角洲赛季',
      sessionScope: 'global',
      evidence: [ev({ sessionId: 'group:A' })],
    });
    const child = await createEvent(service, {
      title: '三角洲赛季',
      sessionScope: 'group:B',
      evidence: [ev({ sessionId: 'group:B' })],
    });
    await addEventEventEdge(service, {
      fromEventId: child.id,
      toEventId: hub.id,
      relationType: 'is-alias-of',
      evidence: [ev({ sessionId: 'group:B' })],
    });
    expect((await service.loadAll()).events).toMatchObject([{ id: hub.id, sessionScope: 'global' }]);
  });
});

describe('user-relation: deleteNode 守门', () => {
  it('person 节点禁止删除（id 含冒号）', async () => {
    const { service } = await makeService();
    await observePerson(service, 'pf', 'u1');
    await expect(service.deleteNode({ kind: 'event', id: 'pf:u1', reason: 'test', by: 'agent' })).rejects.toThrow();
  });

  it('weight ≥ 0.8 的节点禁止删除', async () => {
    const { service, store } = await makeService();
    const e = await createEvent(service, { title: '重要事件', sessionScope: 'sessA', evidence: [ev()] });
    await putEvent(store, { ...e, weight: 0.85 });
    await expect(service.deleteNode({ kind: 'event', id: e.id, reason: 'test', by: 'agent' })).rejects.toThrow();
  });

  it('evidence ≥ 5 的节点禁止删除', async () => {
    const { service, store } = await makeService();
    const e = await createEvent(service, { title: '富证据事件', sessionScope: 'sessA', evidence: [ev()] });
    const evidence = Array.from({ length: 6 }, (_, i) => ev({ messageIds: [`m${i}`] }));
    await putEvent(store, { ...e, evidence });
    await expect(service.deleteNode({ kind: 'event', id: e.id, reason: 'test', by: 'agent' })).rejects.toThrow();
  });

  it('普通节点可删 + 级联清理边', async () => {
    const { service, store } = await makeService();
    const p = await observePerson(service, 'pf', 'u1');
    const e = await createEvent(service, { title: '可清理事件', sessionScope: 'sessA', evidence: [ev()] });
    await addPersonEventEdge(service, {
      fromPersonId: p.id,
      toEventId: e.id,
      role: 'participant',
      evidence: [ev()],
    });
    // 先钉住「边确实建立了」——本用例曾传错字段名（personId/eventId），两个端点都成了
    // undefined，下面的级联断言又去查不存在的 `to`/`toId`，于是**两端同时空转**：
    // 把 deleteNode 改成完全不级联，全量测试照样全绿。tsconfig.test.json 现在会拦住这类错。
    const before = await store.loadAll();
    expect(before.edges.filter(x => x.kind === 'person-event')).toHaveLength(1);

    const res = await service.deleteNode({ kind: 'event', id: e.id, reason: 'test', by: 'agent' });
    expect(await getEvent(store, e.id)).toBeUndefined();
    // 级联：指向该事件的边被清
    const snap = await store.loadAll();
    expect(snap.edges.find(x => x.kind === 'person-event' && x.toEventId === e.id)).toBeUndefined();
    expect(res.deletedEdges).toBe(1);
  });
});

describe('user-relation: changeEntityKind', () => {
  it('切换 entityKind 字段', async () => {
    const { service, store } = await makeService();
    const ent = await createEntity(service, { name: '玩具', entityKind: 'thing', evidence: [ev()] });
    await service.changeEntityKind({ entityId: ent.id, newKind: 'work', reason: 'reclassify', by: 'agent' });
    const after = await getEntity(store, ent.id);
    expect(after?.entityKind).toBe('work');
  });
});

describe('user-relation: splitAlias', () => {
  it('从 aliases[] 中剥离指定别名', async () => {
    const { service, store } = await makeService();
    const ent = await createEntity(service, {
      name: '三角洲行动·绝密航天',
      entityKind: 'work',
      aliases: ['绝航', '三角洲行动', '绝密航天'],
      evidence: [ev()],
    });
    const res = await service.splitAlias({
      entityId: ent.id,
      aliasName: '三角洲行动',
      reason: '母游戏被错并入子模式，剥离',
      by: 'agent',
    });
    expect(res.removed).toBe('三角洲行动');
    expect(res.remainingAliases).toEqual(['绝航', '绝密航天']);
    const after = await getEntity(store, ent.id);
    expect(after?.aliases).toEqual(['绝航', '绝密航天']);
    expect(after?.name).toBe('三角洲行动·绝密航天'); // name 不变
  });

  it('aliasName 不在 aliases 中 → 抛错', async () => {
    const { service } = await makeService();
    const ent = await createEntity(service, {
      name: 'X',
      entityKind: 'thing',
      aliases: ['a', 'b'],
      evidence: [ev()],
    });
    await expect(service.splitAlias({ entityId: ent.id, aliasName: 'c', reason: 'r', by: 'agent' })).rejects.toThrow(
      /不在.*aliases/,
    );
  });

  it('aliasName == entity.name → 抛错（提示走 renameNode）', async () => {
    const { service } = await makeService();
    const ent = await createEntity(service, {
      name: 'X',
      entityKind: 'thing',
      aliases: ['a'],
      evidence: [ev()],
    });
    await expect(service.splitAlias({ entityId: ent.id, aliasName: 'X', reason: 'r', by: 'agent' })).rejects.toThrow(
      /renameNode/,
    );
  });

  it('reason 必填', async () => {
    const { service } = await makeService();
    const ent = await createEntity(service, {
      name: 'X',
      entityKind: 'thing',
      aliases: ['a'],
      evidence: [ev()],
    });
    await expect(service.splitAlias({ entityId: ent.id, aliasName: 'a', reason: '', by: 'agent' })).rejects.toThrow(
      /reason/,
    );
  });
});

describe('user-relation: computeNodeScore', () => {
  it('不存在节点返回 null', async () => {
    const { service } = await makeService();
    expect(service.computeNodeScore('nope:nope', await service.loadAll())).toBeNull();
  });

  it('event 节点返回完整结构', async () => {
    const { service } = await makeService();
    const e = await createEvent(service, { title: '打分事件', sessionScope: 'sessA', evidence: [ev()] });
    const s = service.computeNodeScore(e.id, await service.loadAll());
    expect(s).not.toBeNull();
    expect(s?.kind).toBe('event');
    expect(typeof s?.compositeScore).toBe('number');
    expect(s?.evidenceCount).toBeGreaterThanOrEqual(1);
  });

  it('返回 rank / percentile / tier / pagerankFresh', async () => {
    const { service } = await makeService();
    const e1 = await createEvent(service, { title: '事件A', sessionScope: 'sessA', evidence: [ev()] });
    await createEvent(service, { title: '事件B', sessionScope: 'sessA', evidence: [ev()] });
    await createEvent(service, { title: '事件C', sessionScope: 'sessA', evidence: [ev()] });
    const s = service.computeNodeScore(e1.id, await service.loadAll());
    expect(s).not.toBeNull();
    // rank 字符串形如 "k/N"，同 kind 共 3 个 event
    expect(s?.rankInKind).toMatch(/^[1-3]\/3$/);
    expect(s?.rankInGlobal).toMatch(/^[1-3]\/3$/);
    expect(s?.percentileInKind).toBeGreaterThanOrEqual(0);
    expect(s?.percentileInKind).toBeLessThanOrEqual(1);
    expect(['core', 'active', 'normal', 'edge']).toContain(s?.tier);
    // 从未跑过 PR job → pagerankFresh=false
    expect(s?.pagerankFresh).toBe(false);
  });

  it('相关的人、事件、实体按节点数计，入边权只取指向它的边，自环不算', async () => {
    const { service } = await makeService();
    const a = await observePerson(service, 'p', 'a');
    const b = await observePerson(service, 'p', 'b');
    const shared = { sessionScope: 'sessA', evidence: [ev()] };
    const event = await createEvent(service, { title: '聚餐', ...shared });
    const cause = await createEvent(service, { title: '生日', ...shared });
    const place = await createEntity(service, { name: '餐馆', entityKind: 'place', evidence: [ev()] });
    const toEventId = event.id;
    // 甲对这件事有两种角色：两条边，算一个人
    await addPersonEventEdge(service, { fromPersonId: a.id, toEventId, role: 'initiator', weight: 0.5 });
    await addPersonEventEdge(service, { fromPersonId: a.id, toEventId, role: 'target', weight: 0.3 });
    await addPersonEventEdge(service, { fromPersonId: b.id, toEventId, role: 'participant', weight: 0.4 });
    await addEventEntityEdge(service, {
      fromEventId: toEventId,
      toEntityId: place.id,
      relationType: 'about',
      weight: 0.9,
    });
    const why = await addEventEventEdge(service, {
      fromEventId: cause.id,
      toEventId,
      relationType: 'caused-by',
      weight: 0.2,
    });
    const stored = await service.loadAll();
    const loop = { ...why, id: 'loop', fromEventId: toEventId, weight: 1 } as (typeof stored.edges)[number];
    const graph = { ...stored, edges: [...stored.edges, loop] };
    const score = (id: string) => service.computeNodeScore(id, graph);
    expect(score(toEventId)).toMatchObject({
      relatedPeople: 2,
      relatedEvents: 1,
      relatedEntities: 1,
      maxIncomingEdgeWeight: 0.5,
      avgIncomingEdgeWeight: 0.35,
    });
    expect(score(place.id)).toMatchObject({ relatedPeople: 0, relatedEvents: 1, maxIncomingEdgeWeight: 0.9 });
    expect(score(a.id)).toMatchObject({ relatedPeople: 0, relatedEvents: 1, maxIncomingEdgeWeight: 0 });
  });

  it('算排名时读图的次数不随节点数增长', async () => {
    const { service } = await makeService();
    const readsWith = async (people: number) => {
      for (let i = 0; i < people; i++) await observePerson(service, 'p', String(i));
      let reads = 0;
      const graph = new Proxy(await service.loadAll(), {
        get(target, key) {
          reads++;
          return Reflect.get(target, key);
        },
      });
      expect(service.computeNodeScore('p:0', graph)?.rankInGlobal).toMatch(new RegExp(`/${people}$`));
      return reads;
    };
    expect(await readsWith(20)).toBe(await readsWith(40));
  });
});

describe('user-relation: computeDirectionalDegree', () => {
  it('不存在节点返回 null', async () => {
    const { service } = await makeService();
    expect(service.computeDirectionalDegree('nope:nope', { graph: await service.loadAll() })).toBeNull();
  });

  it('admirer 入度多 → fan-idol verdict = idol-leaning, dominance=incoming', async () => {
    const { service } = await makeService();
    const idol = await observePerson(service, 'pf', 'star');
    const fan1 = await observePerson(service, 'pf', 'f1');
    const fan2 = await observePerson(service, 'pf', 'f2');
    const fan3 = await observePerson(service, 'pf', 'f3');
    for (const f of [fan1, fan2, fan3]) {
      await addPersonPersonEdge(service, {
        fromPersonId: f.id,
        toPersonId: idol.id,
        relationType: 'admirer',
        evidence: [ev()],
      });
    }
    const r = service.computeDirectionalDegree(idol.id, { graph: await service.loadAll() });
    expect(r).not.toBeNull();
    expect(r?.kind).toBe('person');
    expect(r?.inTotal).toBe(3);
    expect(r?.outTotal).toBe(0);
    expect(r?.inByType.admirer?.count).toBe(3);
    expect(r?.dominance).toBe('incoming');
    expect(r?.fanIdolHint.fansCount).toBe(3);
    expect(r?.fanIdolHint.idolsCount).toBe(0);
    expect(r?.fanIdolHint.verdict).toBe('idol-leaning');
  });

  it('admirer 出度多 → verdict = fan-leaning, dominance=outgoing', async () => {
    const { service } = await makeService();
    const fan = await observePerson(service, 'pf', 'fan');
    const idolA = await observePerson(service, 'pf', 'idolA');
    const idolB = await observePerson(service, 'pf', 'idolB');
    const idolC = await observePerson(service, 'pf', 'idolC');
    for (const i of [idolA, idolB, idolC]) {
      await addPersonPersonEdge(service, {
        fromPersonId: fan.id,
        toPersonId: i.id,
        relationType: 'admirer',
        evidence: [ev()],
      });
    }
    const r = service.computeDirectionalDegree(fan.id, { graph: await service.loadAll() });
    expect(r?.outTotal).toBe(3);
    expect(r?.inTotal).toBe(0);
    expect(r?.dominance).toBe('outgoing');
    expect(r?.fanIdolHint.idolsCount).toBe(3);
    expect(r?.fanIdolHint.verdict).toBe('fan-leaning');
  });

  it('对称无向边（friend directed=false）不计入 in/out 剖面', async () => {
    const { service } = await makeService();
    const a = await observePerson(service, 'pf', 'a');
    const b = await observePerson(service, 'pf', 'b');
    await addPersonPersonEdge(service, {
      fromPersonId: a.id,
      toPersonId: b.id,
      relationType: 'friend',
      directed: false,
      evidence: [ev()],
    });
    const r = service.computeDirectionalDegree(a.id, { graph: await service.loadAll() });
    expect(r?.outTotal).toBe(0);
    expect(r?.inTotal).toBe(0);
    expect(r?.dominance).toBe('balanced');
    expect(r?.fanIdolHint.verdict).toBe('none');
  });

  it('桥型边（person-event）不计入有向剖面', async () => {
    const { service } = await makeService();
    const p = await observePerson(service, 'pf', 'p');
    const e1 = await createEvent(service, { title: '事件1', sessionScope: 'sessA', evidence: [ev()] });
    await addPersonEventEdge(service, {
      fromPersonId: p.id,
      toEventId: e1.id,
      role: 'initiator',
      evidence: [ev()],
    });
    const r = service.computeDirectionalDegree(p.id, { graph: await service.loadAll() });
    expect(r?.outTotal).toBe(0);
    expect(r?.inTotal).toBe(0);
  });

  it('event 节点：caused-by 入度反映 sink 性质', async () => {
    const { service } = await makeService();
    const cause = await createEvent(service, { title: '起因事件', sessionScope: 'sessA', evidence: [ev()] });
    const sink = await createEvent(service, { title: '结果事件', sessionScope: 'sessA', evidence: [ev()] });
    await addEventEventEdge(service, {
      fromEventId: cause.id,
      toEventId: sink.id,
      relationType: 'caused-by',
      evidence: [ev()],
    });
    const r = service.computeDirectionalDegree(sink.id, { graph: await service.loadAll() });
    expect(r?.kind).toBe('event');
    expect(r?.inByType['caused-by']?.count).toBe(1);
    expect(r?.inByType['caused-by']?.top[0]?.otherId).toBe(cause.id);
  });

  it('top_per_type 控制返回 top-K', async () => {
    const { service } = await makeService();
    const idol = await observePerson(service, 'pf', 'i');
    for (let i = 0; i < 5; i++) {
      const f = await observePerson(service, 'pf', `fan${i}`);
      await addPersonPersonEdge(service, {
        fromPersonId: f.id,
        toPersonId: idol.id,
        relationType: 'admirer',
        evidence: [ev()],
      });
    }
    const r = service.computeDirectionalDegree(idol.id, { topPerType: 2, graph: await service.loadAll() });
    expect(r?.inByType.admirer?.count).toBe(5);
    expect(r?.inByType.admirer?.top.length).toBe(2);
  });
});

describe('user-relation: 首次建边默认权按 role/relationType 区分', () => {
  it('person-entity: enthusiast 起始 0.55，mentioned 起始 0.1', async () => {
    const { service } = await makeService();
    const ent = await createEntity(service, { name: '原神', entityKind: 'work', evidence: [ev()] });
    const ent2 = await createEntity(service, { name: '某游戏', entityKind: 'work', evidence: [ev()] });
    const e1 = await addPersonEntityEdge(service, {
      fromPersonId: 'onebot:p1',
      toEntityId: ent.id,
      role: 'enthusiast',
      evidence: [ev()],
    });
    const e2 = await addPersonEntityEdge(service, {
      fromPersonId: 'onebot:p1',
      toEntityId: ent2.id,
      role: 'mentioned',
      evidence: [ev()],
    });
    expect(e1.weight).toBeCloseTo(0.55, 5);
    expect(e2.weight).toBeCloseTo(0.1, 5);
  });

  it('person-event: initiator 起始 0.5，witness 起始 0.15', async () => {
    const { service } = await makeService();
    const ev1 = await createEvent(service, { title: '开会', sessionScope: 'sessA', evidence: [ev()] });
    const ev2 = await createEvent(service, { title: '路过', sessionScope: 'sessA', evidence: [ev()] });
    const e1 = await addPersonEventEdge(service, {
      fromPersonId: 'onebot:p2',
      toEventId: ev1.id,
      role: 'initiator',
      evidence: [ev()],
    });
    const e2 = await addPersonEventEdge(service, {
      fromPersonId: 'onebot:p2',
      toEventId: ev2.id,
      role: 'witness',
      evidence: [ev()],
    });
    expect(e1.weight).toBeCloseTo(0.5, 5);
    expect(e2.weight).toBeCloseTo(0.15, 5);
  });

  it('entity-entity: 未知关系起始 0.3', async () => {
    const { service } = await makeService();
    const a = await createEntity(service, { name: 'A', entityKind: 'work', evidence: [ev()] });
    const c = await createEntity(service, { name: 'C', entityKind: 'work', evidence: [ev()] });
    const edge = await addEntityEntityEdge(service, {
      fromEntityId: a.id,
      toEntityId: c.id,
      relationType: 'inspired-by',
      directed: true,
      evidence: [ev()],
    });
    expect(edge.weight).toBeCloseTo(0.3, 5);
  });

  it('显式传 weight 仍然覆盖默认值', async () => {
    const { service } = await makeService();
    const ent = await createEntity(service, { name: '某物', entityKind: 'work', evidence: [ev()] });
    const e1 = await addPersonEntityEdge(service, {
      fromPersonId: 'onebot:p3',
      toEntityId: ent.id,
      role: 'mentioned',
      weight: 0.9,
      evidence: [ev()],
    });
    expect(e1.weight).toBeCloseTo(0.9, 5);
  });
});

describe('user-relation: removeNode（清理指令与原始数据页删节点）', () => {
  /** 人物、事件、实体各一个，两两连着边 */
  async function trio() {
    const { service } = await makeService();
    const person = await observePerson(service, 'onebot', '10000', '阿巴');
    const event = await createEvent(service, { title: '会议', sessionScope: 'sessA', evidence: [ev()] });
    const entity = await createEntity(service, { name: '咖啡', entityKind: 'thing', evidence: [ev()] });
    await addPersonEventEdge(service, { fromPersonId: person.id, toEventId: event.id, role: 'participant' });
    await addPersonEntityEdge(service, { fromPersonId: person.id, toEntityId: entity.id, role: 'mentioned' });
    await addEventEntityEdge(service, { fromEventId: event.id, toEntityId: entity.id, relationType: 'about' });
    return { service, ids: { person: person.id, event: event.id, entity: entity.id } };
  }

  it.each([
    ['person', '阿巴'],
    ['event', '会议'],
    ['entity', '咖啡'],
  ] as const)('%s：连同它的边删掉，交回名字与边数，再删交回 undefined', async (kind, name) => {
    const { service, ids } = await trio();
    expect(await service.removeNode(kind, ids[kind])).toEqual({ name, deletedEdges: 2 });
    const left = await service.loadAll();
    expect([...left.persons, ...left.events, ...left.entities].map(node => node.id)).toEqual(
      Object.values(ids).filter(id => id !== ids[kind]),
    );
    expect(left.edges).toHaveLength(1);
    expect(await service.removeNode(kind, ids[kind])).toBeUndefined();
  });

  it('种类不对、图里没有、没写平台、空串都不删', async () => {
    const { service, ids } = await trio();
    const before = await service.loadAll();
    for (const [kind, id] of [
      ['person', ids.event],
      ['event', ids.entity],
      ['entity', ids.event],
      ['event', ids.person],
      ['entity', ids.person],
      ['person', 'onebot:20001'],
      ['person', '10000'],
      ['event', '00000000-0000-0000-0000-000000000000'],
      ['person', ''],
      ['event', ''],
      ['entity', ''],
    ] as const)
      expect(await service.removeNode(kind, id), `${kind} ${id}`).toBeUndefined();
    expect(await service.loadAll()).toEqual(before);
  });
});

describe('user-relation: 图在内存里，写入与整理都不再整张读库', () => {
  function countGraphReads(app: App) {
    const mem = app.bind({ services }).services.use.get(memory)!;
    const reads = vi.spyOn(mem, 'listMetadata');
    return () => reads.mock.calls.filter(([ns]) => ns === 'user-relation').length;
  }

  /** 甲与两个要并进它的 */
  async function toMerge() {
    const { app, service } = await makeService();
    const make = (name: string) => createEntity(service, { name, entityKind: 'thing', evidence: [ev()] });
    const [keep, second, third] = [await make('甲'), await make('乙'), await make('丙')];
    const mem = app.bind({ services }).services.use.get(memory)!;
    const merge = (...aliasIds: string[]) =>
      service.mergeNodes({ kind: 'entity', canonicalId: keep.id, aliasIds, reason: '同一个' });
    const names = async () => (await service.loadAll()).entities.map(e => e.name).sort();
    return { mem, service, second, third, merge, names };
  }

  it('mergeNodes：图里没有这一类的这个节点的跳过、写进结果；一个都没有的报错，写明要的是哪一类', async () => {
    const { service, second, third, merge, names } = await toMerge();
    const event = await createEvent(service, { title: '丁', sessionScope: 's', evidence: [] });
    await expect(merge('没有的一个', event.id)).rejects.toThrow(`图里没有这样的实体：[没有的一个,${event.id}]`);
    await expect(
      service.mergeNodes({ kind: 'event', canonicalId: event.id, aliasIds: [third.id], reason: '同一件' }),
    ).rejects.toThrow(`图里没有这样的事件：[${third.id}]`);
    expect(await merge(event.id, second.id)).toMatchObject({
      mergedAliasIds: [second.id],
      skippedAliasIds: [event.id],
    });
    expect(await names()).toEqual(['丙', '甲']);
    expect(await getEvent(service, event.id)).toEqual(event);
  });

  /** 每个前缀下建 size 个同类实体；模型对共同父实体的回话由 answer 给，别的问法都判否 */
  async function families(prefixes: string[], size: number, answer: (parentName: string) => object | Promise<object>) {
    const ctx = await makeService();
    for (const prefix of prefixes)
      for (let i = 0; i < size; i++)
        await createEntity(ctx.service, { name: `${prefix}${'甲乙丙丁戊'[i]}`, entityKind: 'work', evidence: [ev()] });
    const asked: string[] = [];
    const chat = async ({ messages }: ChatModelRequest) => {
      const parent = /^候选父实体名：(.+)$/m.exec(String(messages.at(-1)?.content))?.[1];
      if (!parent) return { content: '[]' };
      asked.push(parent);
      return { content: JSON.stringify({ reason: '占位', ...(await answer(parent)) }) };
    };
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const consolidate = () =>
      ctx.service.consolidate({
        autoLink: true,
        llm: { models: ref([{ contextId: 'stub/c', instance }]), modelRef: {} },
        lowScoreThreshold: 2,
      });
    return { ...ctx, asked, consolidate };
  }

  it('整理没有模型时一次也不读库', async () => {
    const { app, service } = await families(['三角洲', '方舟行'], 2, () => ({}));
    const reads = countGraphReads(app);
    const result = await service.consolidate({ autoLink: true });
    expect(result.lateralParentCandidates).toBe(2);
    expect(reads()).toBe(0);
  });

  it.each([
    [2, false],
    [2, true],
    [5, true],
  ])('推断共同父实体（每簇 %i 个，模型答是否成立：%s）：各簇各问一次，不读库', async (size, accept) => {
    const prefixes = ['三角洲', '方舟行', '星海图'];
    const { app, asked, consolidate } = await families(prefixes, size, () => ({ accept }));
    const reads = countGraphReads(app);
    const result = await consolidate();
    expect(asked.toSorted()).toEqual(prefixes.toSorted());
    expect(result.lateralEdgesCreated).toBe(accept ? prefixes.length * size : 0);
    expect(reads()).toBe(0);
  });

  it('推断共同父实体：前一簇建出的父实体正是后一簇的前缀时，后一簇不再问', async () => {
    const other: Record<string, string> = { 三角洲: '方舟行', 方舟行: '三角洲' };
    const { service, asked, consolidate } = await families(['三角洲', '方舟行'], 2, parent => ({
      accept: true,
      suggestedName: other[parent],
    }));
    const result = await consolidate();
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ lateralParentCandidates: 2, lateralParentsCreated: 1, lateralEdgesCreated: 2 });
    const created = (await service.loadAll()).entities.filter(entity => entity.name === other[asked[0]]);
    expect(created).toHaveLength(1);
  });

  it('推断共同父实体：等模型期间别处建了同名的父实体、挂上了一个，只把另一个挂到它下面', async () => {
    const { service, consolidate } = await families(['三角洲'], 2, async () => {
      const [child] = (await service.loadAll()).entities;
      const parent = await createEntity(service, { name: '三角洲', entityKind: 'work', evidence: [ev()] });
      const link = { fromEntityId: child.id, toEntityId: parent.id, relationType: 'part-of' };
      await addEntityEntityEdge(service, { ...link, evidence: [ev()] });
      return { accept: true };
    });
    expect(await consolidate()).toMatchObject({ lateralParentsCreated: 0, lateralEdgesCreated: 1 });
    const { entities, edges } = await service.loadAll();
    const [parents, children] = [true, false].map(isParent =>
      entities.filter(e => (e.name === '三角洲') === isParent).map(e => e.id),
    );
    expect(parents).toHaveLength(1);
    expect(
      edges.map(e => e.kind === 'entity-entity' && `${e.relationType} ${e.fromEntityId} ${e.toEntityId}`).sort(),
    ).toEqual(children.map(id => `part-of ${id} ${parents[0]}`).sort());
  });
});
