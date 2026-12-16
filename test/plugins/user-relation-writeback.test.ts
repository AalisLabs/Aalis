import { expect, it, vi } from 'vitest';
import type { ChatResponse, LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import * as graphUtils from '../../packages/plugin-user-relation/src/utils.js';
import { ref } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

async function setup() {
  const app = new App({ logger: silentLogger() });
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ services }).services.use.get(memory)!;
  const warn = vi.fn();
  const store = new RelationStore(mem, { warn });
  const service = new RelationService(store, silentLogger());
  return { warn, mem, store, service, app };
}
const evidence = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    messageIds: [`m${i}`],
    extractedAt: i,
    sessionId: 's',
  }));
function consolidationOptions(chat: LLMModel['chat']) {
  const model: LLMModel = { id: 'sample', providerId: 'sample', contextLength: 8192, capabilities: ['chat'], chat };
  return { autoLink: true, llm: { models: ref([{ contextId: 'test/sample', instance: model }]), modelRef: {} } };
}
async function pair() {
  const ctx = await setup();
  const a = await ctx.service.createEntity({
    name: '甲',
    aliases: ['共名'],
    entityKind: 'thing',
    evidence: evidence(1),
  });
  const b = await ctx.service.createEntity({
    name: '乙',
    aliases: ['共名'],
    entityKind: 'work',
    evidence: evidence(1),
  });
  const entered = deferred();
  const reply = deferred<ChatResponse>();
  const done = ctx.service.consolidate(
    consolidationOptions(async request => {
      if (String(request.messages[0]?.content).includes('知识库整理')) return { content: '合并摘要' };
      entered.resolve();
      return reply.promise;
    }),
  );
  await Promise.race([
    entered.promise,
    done.then(() => {
      throw new Error('未核验便结束整理');
    }),
  ]);
  return { ...ctx, a, b, reply, done };
}
it.each(['same', 'different', 'hierarchy'])('核验期间删除节点，迟到的 %s 不能留下悬空边或否决缓存', async verdict => {
  const { app, service, mem, a, reply, done } = await pair();
  await service.deleteEntity(a.id);
  reply.resolve({ content: JSON.stringify({ verdict, parent: 'B' }) });
  await done;
  const keys = await mem.listMetadataKeys('user-relation');
  await app.stop();
  expect(keys.filter(k => k.startsWith('edge:') || k.startsWith('merge-reject:'))).toEqual([]);
});

it.each([
  ['different', '异名'],
  ['hierarchy', 'hierarchy: 异名'],
])('实体核验判为 %s 时，否决缓存区分层级和普通原因', async (verdict, reason) => {
  const { app, store, a, b, reply, done } = await pair();
  reply.resolve({ content: JSON.stringify({ verdict, parent: 'B', reason: '异名' }) });
  await done;
  const cached = await store.getMergeReject(a.id, b.id);
  await app.stop();
  expect(cached).toMatchObject({ kind: 'entity', reason, decidedAt: expect.any(Number) });
});
it.each(['{"verdict":"same"}', '{"verdict":'])('核验输出被截断 %s 不能真合并或永久否决', async content => {
  const { app, service, store, a, b, reply, done } = await pair();
  reply.resolve({ content, finishReason: 'length' });
  await done;
  const result = { count: (await service.loadAll()).entities.length, reject: await store.getMergeReject(a.id, b.id) };
  await app.stop();
  expect(result).toEqual({ count: 2, reject: undefined });
});

it('缺少证据字段的一条记忆不能使同范围的有效事件无法读取', async () => {
  const { app, mem, service, warn } = await setup();
  const good = await service.createEvent({ title: '可读', evidence: evidence(1) });
  await mem.saveMetadata('user-relation', 'event:bad', { ...good, id: 'bad', evidence: null });
  const snap = await service.loadAll();
  await app.stop();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('event:bad'));
  expect(graphUtils.takenGraph(snap, s => s === 's').graph.events.map(e => e.id)).toEqual([good.id]);
});

it('证据够五条的弱边也不能从纠错入口直接删除', async () => {
  const { app, service } = await setup();
  const p = await service.observePerson('test', 'u');
  const event = await service.createEvent({ title: '事件', evidence: evidence(1) });
  const e = await service.addPersonEventEdge({
    fromPersonId: p.id,
    toEventId: event.id,
    role: 'witness',
    evidence: evidence(5),
  });
  await expect(service.correctEdge({ edgeId: e.id, action: 'remove', reason: '更正' })).rejects.toThrow(/evidence/);
  const snap = await service.loadAll();
  await app.stop();
  expect(snap.edges.map(edge => edge.id)).toEqual([e.id]);
});

it('淘汰一条边产生的孤儿也算入删除统计', async () => {
  const { app, service } = await setup();
  const p = await service.observePerson('test', 'u');
  const event = await service.createEvent({ title: '事件', evidence: evidence(1) });
  await service.addPersonEventEdge({ fromPersonId: p.id, toEventId: event.id, role: 'witness', evidence: evidence(1) });
  const report = await service.evictByQuota({
    maxEdges: 1,
    maxEvents: 0,
    maxEntities: 0,
    hysteresisPct: 0,
    targetPct: 0.8,
  });
  const snap = await service.loadAll();
  await app.stop();
  expect([snap.persons.length, snap.events.length, snap.edges.length]).toEqual([0, 0, 0]);
  expect(report).toMatchObject({ deletedPersons: 1, deletedEvents: 1, deletedEdges: 1 });
});

it('清理全是孤儿的人物图只遍历一遍记录', async () => {
  const { app, service, mem } = await setup();
  for (const n of [100, 200, 400]) {
    for (let i = 0; i < n; i++) await service.observePerson('test', String(i));
    const scans = vi.spyOn(mem, 'listMetadata');
    const { deletedPersons } = await service.pruneOrphans();
    const rows = (await Promise.all(scans.mock.results.map(r => r.value))).reduce((s, arr) => s + arr.length, 0);
    expect(rows).toBe(n);
    scans.mockRestore();
    expect(deletedPersons).toBe(n);
  }
  await app.stop();
});

it('明确给出已有编号强化与按名称复用，权重相同', async () => {
  const { app, service } = await setup();
  const a = await service.createEvent({ title: '甲', evidence: evidence(1) });
  await service.createEvent({ title: '乙', evidence: evidence(1) });
  const updated = await service.reinforceEvent(a.id, { title: '甲', evidence: evidence(2).slice(1) });
  const named = await service.createEvent({ title: '乙', evidence: evidence(2).slice(1) });
  await app.stop();
  expect(updated?.weight).toBe(named.weight);
});

it('多次回写不能让同一未强化事件的权重低于原值的 30%', async () => {
  const { app, service } = await setup();
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(86400000);
    const initial = await service.createEvent({ title: '事件', evidence: evidence(1) });
    for (const day of [2, 3, 5]) {
      now.mockReturnValue(day * 86400000);
      await service.rewriteWeights({ halfLifeDays: 1, floor: 0.3 });
    }
    const snap = await service.loadAll();
    expect(snap.events[0].weight).toBeCloseTo(initial.weight * 0.3);
    const next = await service.reinforceEvent(initial.id, { evidence: evidence(2).slice(1) });
    now.mockReturnValue(8 * 86400000);
    await service.rewriteWeights({ halfLifeDays: 1, floor: 0.3 });
    expect((await service.getEvent(initial.id))?.weight).toBeCloseTo(next!.weight * 0.3);
  } finally {
    now.mockRestore();
    await app.stop();
  }
});
it('没有可用模型时整理边不扫描待重写摘要', async () => {
  const { app, service, store } = await setup();
  await service.createEntity({ name: '地点', entityKind: 'place', evidence: [] });
  const load = store.loadAll.bind(store);
  const read = vi.fn(() => true);
  vi.spyOn(store, 'loadAll').mockImplementation(async () => {
    const graph = await load();
    for (const entity of graph.entities) Object.defineProperty(entity, 'summaryStale', { get: read });
    return graph;
  });
  await service.consolidate({ autoLink: false });
  await app.stop();
  expect(read).not.toHaveBeenCalled();
});
it('整理同端点边期间删除事件，整理不能把边写回', async () => {
  const { app, service, store } = await setup();
  const e = await service.createEvent({ title: '事件', evidence: evidence(1) });
  const o = await service.createEntity({ name: '对象', entityKind: 'thing', evidence: evidence(1) });
  const ends = { fromEventId: e.id, toEntityId: o.id };
  await service.addEventEntityEdge({ ...ends, relationType: 'part-of', evidence: evidence(1) });
  await service.addEventEntityEdge({ ...ends, relationType: 'about', evidence: evidence(2).slice(1) });
  const entered = deferred(),
    resume = deferred();
  const del = store.deleteEdge.bind(store);
  vi.spyOn(store, 'deleteEdge').mockImplementationOnce(async id => {
    await del(id);
    entered.resolve();
    await resume.promise;
  });
  const work = service.consolidate({ autoLink: false });
  await Promise.race([
    entered.promise,
    work.then(() => {
      throw new Error('未清理重复边便结束整理');
    }),
  ]);
  const deleting = service.deleteEvent(e.id);
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  await Promise.all([work, deleting]);
  const snap = await service.loadAll();
  await app.stop();
  expect(snap.events).toHaveLength(0);
  expect(snap.edges).toHaveLength(0);
});
it('事件改名后仍能用原标题检索', async () => {
  const { app, service } = await setup();
  const e = await service.createEvent({ title: '原标题', evidence: evidence(1) });
  await service.renameNode({ kind: 'event', id: e.id, newName: '新标题' });
  const hits = await service.searchEvents({ keyword: '原标题' });
  await app.stop();
  expect(hits.map(h => h.id)).toEqual([e.id]);
});
it('全图清空提交期间开始的改名不能恢复被删的人', async () => {
  const { app, service, mem } = await setup();
  await service.observePerson('test', 'u', '原名');
  const commit = mem.commitMetadata.bind(mem),
    save = mem.saveMetadata.bind(mem);
  const entered = deferred(),
    finish = deferred(),
    release = deferred();
  vi.spyOn(mem, 'commitMetadata').mockImplementationOnce(async ops => {
    entered.resolve();
    await finish.promise;
    return commit(ops);
  });
  const clearing = service.clearAll(silentLogger());
  await entered.promise;
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await release.promise;
    return save(...args);
  });
  const edit = service.syncDisplayName('test', 'u', '新名');
  await new Promise(resolve => setImmediate(resolve));
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const [deleted, changed] = await Promise.all([clearing, edit]);
  expect(changed).toBe(false);
  const snap = await service.loadAll();
  await app.stop();
  expect(deleted).toBe(1);
  expect(snap.persons).toEqual([]);
});
it('自定义关系词 constructor 也应使用未命中时的默认权重', async () => {
  const { app, service } = await setup();
  const e = await service.createEvent({ title: '事件', evidence: evidence(1) });
  const o = await service.createEntity({ name: '对象', entityKind: 'thing', evidence: evidence(1) });
  const edge = await service.addEventEntityEdge({
    fromEventId: e.id,
    toEntityId: o.id,
    relationType: 'constructor',
    evidence: evidence(1),
  });
  expect(edge.weight).toBe(0.3);
  await service.addEventEntityEdge({ fromEventId: e.id, toEntityId: o.id, relationType: 'about', weight: 0.1 });
  await service.consolidate({ autoLink: false });
  expect((await service.loadAll()).edges).toMatchObject([{ relationType: 'about', weight: 0.3 }]);
  await app.stop();
});

it.each([
  ['甲', '乙', '乙'],
  ['part-of', 'about', 'part-of'],
])('同端点的 %s 和 %s 按关系强度再按权重保留 %s，证据相同也要写回最大权重', async (first, second, kept) => {
  const { app, service } = await setup();
  const event = await service.createEvent({ title: '参观', evidence: [] });
  const entity = await service.createEntity({ name: '展馆', entityKind: 'place', evidence: [] });
  const ends = { fromEventId: event.id, toEntityId: entity.id, evidence: evidence(1) };
  await service.addEventEntityEdge({ ...ends, relationType: first, weight: 0.3 });
  await service.addEventEntityEdge({ ...ends, relationType: second, weight: 0.8 });
  await service.consolidate({ autoLink: false });
  const { edges } = await service.loadAll();
  await app.stop();
  expect(edges).toMatchObject([{ relationType: kept, weight: 0.8 }]);
});

it('权重恰好 0.8 的边和证据恰好五条的实体都受删除保护', async () => {
  const { app, service } = await setup();
  const p = await service.observePerson('test', 'u');
  const entity = await service.createEntity({ name: '展馆', entityKind: 'place', evidence: evidence(5) });
  const edge = await service.addPersonEntityEdge({
    fromPersonId: p.id,
    toEntityId: entity.id,
    role: 'visitor',
    weight: 0.8,
  });
  const before = await service.loadAll();
  await expect(service.deleteEdgeWithGuard({ edgeId: edge.id, reason: '更正' })).rejects.toThrow(/强边保护/);
  await expect(service.deleteNode({ kind: 'entity', id: entity.id, reason: '更正' })).rejects.toThrow(/证据充足/);
  expect(await service.loadAll()).toEqual(before);
  await app.stop();
});

it('按实体编号强化也会增加权重', async () => {
  const { app, service } = await setup();
  const entity = await service.createEntity({ name: '甲', entityKind: 'work', evidence: evidence(1) });
  const next = await service.reinforceEntity(entity.id, {
    name: '甲',
    entityKind: 'work',
    evidence: evidence(2).slice(1),
  });
  await app.stop();
  expect(next?.weight).toBeCloseTo(entity.weight + 0.3);
});
it.each(['maxPersons', 'maxEvents', 'maxEntities'])('按 %s 淘汰时回执计入级联删边和孤儿', async limit => {
  const { app, service } = await setup();
  const person = await service.observePerson('test', 'a');
  const event = await service.createEvent({ title: '事件', evidence: [] });
  const entity = await service.createEntity({ name: '实体', entityKind: 'thing', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: person.id, toEventId: event.id, role: 'participant' });
  await service.addEventEntityEdge({ fromEventId: event.id, toEntityId: entity.id, relationType: 'about' });
  const report = await service.evictByQuota({
    maxEvents: 0,
    maxEntities: 0,
    maxEdges: 0,
    [limit]: 1,
    hysteresisPct: 0,
  });
  const graph = await service.loadAll();
  await app.stop();
  expect(report).toEqual({
    deletedPersons: 1 - graph.persons.length,
    deletedEvents: 1 - graph.events.length,
    deletedEntities: 1 - graph.entities.length,
    deletedEdges: 2 - graph.edges.length,
  });
});

it('清理孤儿时一并删除相关的否决缓存和向量，保留相连节点的缓存', async () => {
  const { app, service, store } = await setup();
  const [a, b, c] = await Promise.all(
    ['甲', '乙', '丙'].map(name => service.createEntity({ name, entityKind: 'thing', evidence: [] })),
  );
  await service.addEntityEntityEdge({ fromEntityId: a.id, toEntityId: b.id, relationType: 'related' });
  for (const other of [b, c])
    await store.saveMergeReject({
      aId: a.id,
      bId: other.id,
      kind: 'entity',
      reason: '不同',
      aEvidenceHash: 'x',
      bEvidenceHash: 'y',
      decidedBy: 'strict-equiv',
      decidedAt: 1,
    });
  await store.upsertVector('entity', c.id, [1], 'h');
  await service.pruneOrphans();
  expect(await store.getMergeReject(a.id, b.id)).toBeDefined();
  expect(await store.getMergeReject(a.id, c.id)).toBeUndefined();
  expect(await store.getVector('entity', c.id, 'h')).toBeUndefined();
  await app.stop();
});

it('单读和读全图都跳过键值不符、字段损坏的节点和边，每次按键告警', async () => {
  const { app, service, store, mem, warn } = await setup();
  const person = await service.observePerson('1', '2');
  const event = await service.createEvent({ title: '会议', evidence: evidence(1) });
  const entity = await service.createEntity({ name: '展厅', entityKind: 'place', evidence: evidence(1) });
  const edge = await service.addPersonEventEdge({ fromPersonId: person.id, toEventId: event.id, role: 'participant' });
  const other = await service.addEventEntityEdge({
    fromEventId: event.id,
    toEntityId: entity.id,
    relationType: 'about',
  });
  const cases: [string, object, object[], () => Promise<unknown>][] = [
    [
      `person:${person.id}`,
      person,
      [
        { id: '1:b', userId: 'b' },
        { userId: 'b' },
        { userId: 2 },
        { platform: 1 },
        { displayName: {} },
        { lastSeenAt: false },
        { mentionCount: '1' },
        { lastMentionedAt: null },
      ],
      () => store.getPerson('1', '2'),
    ],
    [
      `entity:${entity.id}`,
      entity,
      [
        { id: 'x' },
        { entityKind: null },
        { name: 1 },
        { summary: {} },
        { aliases: [0] },
        { nameHistory: {} },
        { decayBase: 'a' },
      ],
      () => store.getEntity(entity.id),
    ],
    [
      `event:${event.id}`,
      event,
      [
        { id: 'x' },
        { title: 1 },
        { firstSeenAt: null },
        { lastReinforcedAt: false },
        { sessionScope: 1 },
        { occurrences: {} },
        { occurrences: ['a'] },
        { weight: 'a' },
        { evidence: [null] },
        { evidence: [{ ...evidence(1)[0], messageIds: [0] }] },
        { evidence: [{ ...evidence(1)[0], sessionId: 3 }] },
        { evidence: [{ ...evidence(1)[0], quote: 3 }] },
        { evidence: [{ ...evidence(1)[0], extractedAt: '0' }] },
      ],
      () => store.getEvent(event.id),
    ],
    [
      `edge:${edge.id}`,
      edge,
      [
        { id: 'x' },
        { kind: 'constructor' },
        { fromPersonId: 1 },
        { role: 'unknown' },
        { description: {} },
        { weightHistory: {} },
      ],
      () => store.getEdge(edge.id),
    ],
    [
      `edge:${other.id}`,
      other,
      [{ directed: null }, { relationType: [] }, { toEntityId: false }],
      () => store.getEdge(other.id),
    ],
  ];
  try {
    await mem.saveMetadata('user-relation', 'merge-reject:a|b', { reason: '同名' });
    for (const id of ['', 7]) {
      const key = `event:${id}`;
      await mem.saveMetadata('user-relation', key, { ...event, id });
      expect(await store.getEvent(String(id))).toBeUndefined();
      await mem.deleteMetadata('user-relation', key);
    }
    for (const [key, base, patches, get] of cases) {
      for (const patch of patches) {
        warn.mockClear();
        await mem.saveMetadata('user-relation', key, { ...base, ...patch });
        expect(await get(), JSON.stringify(patch)).toBeUndefined();
        const graph = await service.loadAll();
        expect(Object.values(graph).flat()).toHaveLength(4);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(key));
      }
      await mem.saveMetadata('user-relation', key, { ...base });
    }
  } finally {
    await app.stop();
  }
});

it('四类关系词表都只接受自身声明的键', () => {
  for (const kind of ['person-person', 'event-event', 'entity-entity', 'event-entity'] as const) {
    for (const word of ['constructor', '__proto__', 'toString', 'default', 'custom']) {
      expect(graphUtils.roleDefaultWeight(kind, word)).toBe(kind === 'person-person' ? 0.4 : 0.3);
    }
  }
});

it('核验同一实体且两端仍在时完成合并并计入新标记边', async () => {
  const { app, service, reply, done } = await pair();
  const lookup = vi.spyOn(service, 'findEntityEntityEdge');
  reply.resolve({ content: JSON.stringify({ verdict: 'same' }) });
  expect(await done).toMatchObject({ aliasEdgesCreated: 1, summariesRewritten: 1 });
  expect((await service.loadAll()).entities).toMatchObject([{ summary: '合并摘要' }]);
  expect(lookup.mock.calls.filter(([, , type]) => type === 'is-alias-of')).toHaveLength(1);
  await app.stop();
});

it('核验期间已有别名标记时，只合并节点，回执不重复计入标记边', async () => {
  const { app, service, store, a, b, reply, done } = await pair();
  await store.upsertEdge({
    id: 'marker',
    kind: 'entity-entity',
    relationType: 'is-alias-of',
    fromEntityId: a.id,
    toEntityId: b.id,
    directed: true,
    firstSeenAt: 1,
    lastReinforcedAt: 1,
    weight: 0.8,
    evidence: [],
  });
  reply.resolve({ content: JSON.stringify({ verdict: 'same' }) });
  expect((await done).aliasEdgesCreated).toBe(0);
  const graph = await service.loadAll();
  await app.stop();
  expect(graph.entities).toHaveLength(1);
  expect(graph.edges).toEqual([]);
});

const unlimited = { maxEvents: 0, maxEdges: 0, maxEntities: 0 };

it('首次清理的悬空边和由此孤立的事件都计入淘汰回执', async () => {
  const { service, app } = await setup();
  const event = await service.createEvent({ title: '事件', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: 'test:missing', toEventId: event.id, role: 'participant' });
  expect(await service.evictByQuota(unlimited)).toMatchObject({ deletedEdges: 1, deletedEvents: 1 });
  expect((await service.loadAll()).edges).toEqual([]);
  await app.stop();
});

it('裸事件优先淘汰，即使有归属的事件更久未强化', async () => {
  const { service, app } = await setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const anchored = await service.createEvent({ title: '第一场', evidence: [] });
    const entity = await service.createEntity({ name: '展览', entityKind: 'thing', evidence: [] });
    await service.addEventEntityEdge({ fromEventId: anchored.id, toEntityId: entity.id, relationType: 'part-of' });
    now.mockReturnValue(86400000);
    const bare = await service.createEvent({ title: '第二场', evidence: [] });
    await service.addEventEntityEdge({ fromEventId: bare.id, toEntityId: entity.id, relationType: 'about' });
    await service.evictByQuota({ ...unlimited, maxEvents: 2, targetPct: 0.5, hysteresisPct: 0 });
    expect((await service.loadAll()).events.map(e => e.id)).toEqual([anchored.id]);
  } finally {
    now.mockRestore();
    await app.stop();
  }
});

it.each<'louvain' | 'leiden' | 'slpa'>([
  'louvain',
  'leiden',
  'slpa',
])('%s 为三类节点写回重要性和主社群，同类排名只计同类', async communityAlgorithm => {
  const { service, app } = await setup();
  const p = await service.observePerson('test', 'a');
  const ev = await service.createEvent({ title: '事件', evidence: [] });
  const en = await service.createEntity({ name: '地点', entityKind: 'place', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: p.id, toEventId: ev.id, role: 'participant' });
  await service.addEventEntityEdge({ fromEventId: ev.id, toEntityId: en.id, relationType: 'part-of' });
  await service.evictByQuota({ ...unlimited, communityAlgorithm });
  const snap = await service.loadAll();
  for (const node of [...snap.persons, ...snap.entities, ...snap.events]) {
    expect(node.lastPageRank).toBeGreaterThan(0);
    expect(node.communityId).toEqual(expect.any(String));
    if (communityAlgorithm === 'slpa') {
      expect(node.communityMemberships?.[0].id).toBe(node.communityId);
      expect(node.communityMemberships?.reduce((sum, m) => sum + m.weight, 0)).toBeCloseTo(1);
    } else expect(node.communityMemberships).toEqual([{ id: node.communityId, weight: 1 }]);
    expect((await service.computeNodeScore(node.id))?.rankInKind).toBe('1/1');
  }
  expect((await service.getCommunityOverview({ algorithm: 'slpa' })).effectiveResolution).toBeNull();
  await app.stop();
});

it('跨社群桥梁累计共同事件和实体的较小边权，按会话筛选人物', async () => {
  const { service, app, store } = await setup();
  const a = await service.observePerson('test', 'a');
  const b = await service.observePerson('test', 'b');
  const ev = await service.createEvent({ title: '事件', sessionScope: 's', evidence: [] });
  const en = await service.createEntity({ name: '地点', entityKind: 'place', evidence: [] });
  // 事件与实体分属不同键空间，即使编号相同也各贡献一次二跳联系。
  await store.upsertEntity({ ...en, id: ev.id });
  await service.addPersonPersonEdge({ fromPersonId: a.id, toPersonId: b.id, relationType: 'friend', weight: 0.4 });
  for (const p of [a, b]) {
    await service.addPersonEventEdge({
      fromPersonId: p.id,
      toEventId: ev.id,
      role: 'participant',
      weight: p === a ? 0.3 : 0.5,
    });
    await service.addPersonEntityEdge({
      fromPersonId: p.id,
      toEntityId: ev.id,
      role: 'visitor',
      weight: p === a ? 0.6 : 0.2,
    });
  }
  const snap = await service.loadAll();
  const partition = vi.spyOn(graphUtils, 'computeLeiden').mockReturnValue(
    new Map([
      [a.id, 'A'],
      [b.id, 'B'],
    ]),
  );
  try {
    const opts = { algorithm: 'leiden', resolution: 'auto' } as const;
    const report = await service.getCommunityOverview(opts);
    expect(report.effectiveResolution).toBe(graphUtils.computeAdaptiveResolution(snap));
    expect(report.bridges).toHaveLength(2);
    expect(report.bridges.find(v => v.id === a.id)?.communityWeights).toEqual([{ communityId: 'B', weight: 0.9 }]);
    expect((await service.getCommunityOverview({ ...opts, sessionScope: 'other' })).bridges).toEqual([]);
  } finally {
    partition.mockRestore();
    await app.stop();
  }
});

it('有向关系的图重要性只向目标传播', async () => {
  const { service, app } = await setup();
  const a = await service.observePerson('test', 'a');
  const b = await service.observePerson('test', 'b');
  await service.addPersonPersonEdge({ fromPersonId: a.id, toPersonId: b.id, relationType: 'follows', directed: true });
  const ranks = graphUtils.computePageRank(await service.loadAll(), {
    personSeed: 1,
    eventSeed: 1,
    entitySeed: 1,
    damping: 0.85,
    maxIter: 50,
    epsilon: 1e-6,
  });
  expect(ranks.get(b.id)).toBeGreaterThan(ranks.get(a.id)!);
  await app.stop();
});

it('反向的别名标记在合并时先按别名指向主节点写入，再随别名清除', async () => {
  const { app, store, service } = await setup();
  const [a, b] = await Promise.all(
    ['甲', '乙'].map(name => service.createEntity({ name, entityKind: 'thing', evidence: [] })),
  );
  const edge = await service.addEntityEntityEdge({
    fromEntityId: a.id,
    toEntityId: b.id,
    relationType: 'related',
    directed: true,
  });
  expect(edge.weight).toBe(0.3);
  await store.upsertEdge({ ...edge, relationType: 'is-alias-of' });
  const save = vi.spyOn(store, 'upsertEdge');
  await service.mergeAlias({ aliasId: b.id, canonicalId: a.id, kind: 'entity' });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: edge.id, fromEntityId: b.id, toEntityId: a.id }));
  expect(await store.getEdge(edge.id)).toBeUndefined();
  expect((await service.loadAll()).entities.map(e => e.id)).toEqual([a.id]);
  await app.stop();
});

it.each([true, false])('推断共同父实体时核对所有兄弟仍在，期间删除一个为 %s', async removed => {
  const { service, app } = await setup();
  const children = await Promise.all(
    ['植物园东门', '植物园西门'].map(name => service.createEntity({ name, entityKind: 'place', evidence: [] })),
  );
  const result = await service.consolidate(
    consolidationOptions(async () => {
      if (removed) await service.deleteEntity(children[0].id);
      return { content: JSON.stringify({ accept: true }) };
    }),
  );
  const graph = await service.loadAll();
  await app.stop();
  expect(result.lateralParentsCreated).toBe(removed ? 0 : 1);
  expect(graph.entities.map(e => e.name).includes('植物园')).toBe(!removed);
  expect(graph.edges).toHaveLength(removed ? 0 : 2);
  for (const edge of graph.edges) expect(edge).toMatchObject({ relationType: 'part-of', weight: 0.7 });
});
