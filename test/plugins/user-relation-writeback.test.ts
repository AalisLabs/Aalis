import { expect, it, vi } from 'vitest';
import type { EmbeddingService } from '../../packages/api-embedding/src/index.js';
import type { ChatResponse, LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, type ServiceSelection, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { RelationEdge } from '../../packages/plugin-user-relation/src/types.js';
import * as graphUtils from '../../packages/plugin-user-relation/src/utils.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

async function setup(embedding?: ServiceSelection<EmbeddingService>) {
  const app = new App({ logger: silentLogger() });
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ services }).services.use.get(memory)!;
  const warn = vi.fn();
  const store = new RelationStore(fixedRef(mem), { warn });
  const service = new RelationService(store, silentLogger(), embedding);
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
    aliases: ['共_名'],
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
it.each([
  'same',
  'different',
  'hierarchy',
])('核验期间拆掉唯一共用别名，丢弃 %s 判定，不建边、不记否决和计数', async verdict => {
  const { app, service, store, a, b, reply, done } = await pair();
  const { entities } = await service.loadAll();
  // 拆别名先进入写入队列，核验在这笔编辑完成前返回。
  await service.withGraph(async () => {
    reply.resolve({ content: JSON.stringify({ verdict, parent: 'B' }) });
    await new Promise(resolve => setImmediate(resolve));
    const target = entities[verdict === 'hierarchy' ? 1 : 0];
    await service.splitAlias({
      entityId: target.id,
      aliasName: target.aliases![0],
      reason: '区分同名事物',
    });
  }, true);
  const report = await done;
  const graph = await service.loadAll();
  const reject = await store.getMergeReject(a.id, b.id);
  await app.stop();
  expect(graph.entities.map(e => e.name).sort()).toEqual(['乙', '甲']);
  expect(graph.edges).toEqual([]);
  expect(reject).toBeUndefined();
  expect(report).toMatchObject({
    llmVerified: 0,
    llmRejected: 0,
    aliasEdgesCreated: 0,
    entityHierarchyEdgesCreated: 0,
  });
});

it.each([0, 1])('共享别名的实体在核验期间改名，两端都保留（改名端索引 %i）', async index => {
  const { app, service, reply, done } = await pair();
  const { entities: before } = await service.loadAll();
  await service.renameNode({ kind: 'entity', id: before[index].id, newName: '丙' });
  reply.resolve({ content: '{"verdict":"same"}' });
  const report = await done;
  const { entities } = await service.loadAll();
  await app.stop();
  expect(report.aliasEdgesCreated).toBe(0);
  expect(entities.map(e => e.name)).toEqual(before.map((e, i) => (i === index ? '丙' : e.name)));
});

it.each([
  ['global', 0],
  ['global', 1],
  ['s', 0],
  ['s', 1],
] as const)('事件核验期间改名，保留两场独立活动（另一场范围 %s，改名端索引 %i）', async (sessionScope, index) => {
  const { app, service } = await setup();
  await service.createEvent({ title: sessionScope === 's' ? '周末读书会' : '读书会', sessionScope, evidence: [] });
  await service.createEvent({ title: '读书会', sessionScope: 's', evidence: [] });
  const { events: before } = await service.loadAll();
  const judge = vi.fn(async () => {
    await service.renameNode({ kind: 'event', id: before[index].id, newName: '游泳比赛' });
    return { content: '{"isSame":true}' };
  });
  const report = await service.consolidate(consolidationOptions(judge));
  const { events } = await service.loadAll();
  await app.stop();
  expect(judge).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ eventDuplicatesMerged: 0, llmVerified: 0 });
  expect(events.map(e => e.title)).toEqual(before.map((e, i) => (i === index ? '游泳比赛' : e.title)));
});

it('成簇前丢弃标题变化的配对，不能通过改名的中间事件合并另两场', async () => {
  const { app, service } = await setup();
  const events: { id: string }[] = [];
  for (const title of ['春季读书', '春季读书活动', '读书活动'])
    events.push(await service.createEvent({ title, sessionScope: 's', evidence: [] }));
  let calls = 0;
  const report = await service.consolidate(
    consolidationOptions(async () => {
      if (++calls === 2) await service.renameNode({ kind: 'event', id: events[1].id, newName: '游泳比赛' });
      return { content: '{"isSame":true}' };
    }),
  );
  const graph = await service.loadAll();
  await app.stop();
  expect(calls).toBe(2);
  expect(graph.events).toHaveLength(3);
  expect(report.llmVerified).toBe(0);
});

it.each(['改名', '同键重建', '清空后恢复'])('核验期间%s的事件不记否决', async action => {
  const { app, service, store } = await setup();
  const a = await service.createEvent({ title: '读书会', sessionScope: 'global', evidence: [] });
  const b = await service.createEvent({ title: '读书会', sessionScope: 's', evidence: [] });
  const entered = deferred(),
    reply = deferred<ChatResponse>();
  const done = service.consolidate(
    consolidationOptions(async () => {
      entered.resolve();
      return reply.promise;
    }),
  );
  await entered.promise;
  if (action === '改名') await service.renameNode({ kind: 'event', id: a.id, newName: '游泳比赛' });
  else if (action === '同键重建') {
    await service.removeNode('event', a.id);
    await store.upsertEvent({ ...a, firstSeenAt: a.firstSeenAt + 1 });
  } else {
    await service.clearAll(silentLogger());
    await store.upsertEvent(a);
    await store.upsertEvent(b);
  }
  reply.resolve({ content: '{"isSame":false}' });
  const report = await done;
  expect(await store.getEvent(b.id)).toEqual(b);
  expect(await store.getMergeReject(a.id, b.id)).toBeUndefined();
  await app.stop();
  expect(report.llmRejected).toBe(0);
});

it('查重期间标题变化时保留候选，丢弃失效的核验结论', async () => {
  const { app, service } = await setup();
  const a = await service.createEvent({ title: '读书会', sessionScope: 's', evidence: [] });
  await service.createEvent({ title: '周末读书会', sessionScope: 's', evidence: [] });
  const result = await service.findEventDuplicates(
    consolidationOptions(async () => {
      await service.renameNode({ kind: 'event', id: a.id, newName: '游泳比赛' });
      return { content: '{"isSame":true}' };
    }),
  );
  expect((await service.getEvent(a.id))?.title).toBe('游泳比赛');
  await app.stop();
  expect(result.candidates).toHaveLength(1);
  expect(result.llmVerified).toBe(0);
  expect(result.candidates[0].llmVerdict).toBeUndefined();
});

it('共同父实体核验期间一名成员改名，整簇不建父实体和从属边', async () => {
  const { app, service } = await setup();
  const child = await service.createEntity({ name: '向阳山南峰', entityKind: 'place', evidence: [] });
  await service.createEntity({ name: '向阳山北峰', entityKind: 'place', evidence: [] });
  const report = await service.consolidate(
    consolidationOptions(async request => {
      if (!String(request.messages[0].content).includes('兄弟实体')) return { content: '{"verdict":"different"}' };
      await service.renameNode({ kind: 'entity', id: child.id, newName: '月河镇' });
      return { content: '{"accept":true}' };
    }),
  );
  const { entities, edges } = await service.loadAll();
  await app.stop();
  expect(entities.map(e => e.name).sort()).toEqual(['向阳山北峰', '月河镇']);
  expect(edges).toEqual([]);
  expect(report).toMatchObject({ lateralParentsCreated: 0, lateralEdgesCreated: 0 });
});

it('别名核验期间清空后同编号的实体重新入图，丢弃清空前的判定', async () => {
  const { app, service, store, a, b, reply, done } = await pair();
  await service.clearAll(silentLogger());
  await store.upsertEntity(a);
  await store.upsertEntity(b);
  reply.resolve({ content: '{"verdict":"same"}' });
  const report = await done;
  const graph = await service.loadAll();
  await app.stop();
  expect(graph.entities).toHaveLength(2);
  expect(report.llmVerified).toBe(0);
});

it.each([
  '改名后仍包含',
  '已建层级',
  '向量输入变化',
  '删除端点',
])('宽召回核验后按当前图决定是否合并（%s）', async change => {
  const vector = change === '向量输入变化';
  const { app, service } = await setup(
    vector ? ref([{ contextId: 'vector', instance: { embed: async () => [1, 0] } }]) : undefined,
  );
  const a = await service.createEntity({ name: '茶园', entityKind: 'place', evidence: [] });
  const b = await service.createEntity({ name: vector ? '东区' : '茶园东区', entityKind: 'place', evidence: [] });
  const report = await service.consolidate({
    ...consolidationOptions(async request => {
      if (String(request.messages[0].content).includes('知识库整理')) return { content: '摘要' };
      if (change === '已建层级')
        await service.addEntityEntityEdge({
          fromEntityId: b.id,
          toEntityId: a.id,
          relationType: 'part-of',
          evidence: evidence(1),
        });
      else if (change === '删除端点') await service.removeNode('entity', b.id);
      else await service.renameNode({ kind: 'entity', id: b.id, newName: '茶园西区' });
      return { content: '{"verdict":"same"}' };
    }),
    skipLowScorePairs: false,
  });
  const graph = await service.loadAll();
  await app.stop();
  expect(report.aliasCandidates).toHaveLength(1);
  expect(report.llmVerified).toBe(0);
  expect(graph.entities).toHaveLength(change === '删除端点' ? 1 : 2);
  if (change === '删除端点') expect(graph.edges).toEqual([]);
});

it('传递合并保留有证据的层级边，已确认的配对清除失效的否决记录', async () => {
  const { app, service, store } = await setup();
  const [a, , c, d] = await Promise.all(
    ['北站', '北站南站', '南站', '南站码头'].map(name =>
      service.createEntity({ name, entityKind: 'place', evidence: [] }),
    ),
  );
  for (const child of [c, d]) {
    await service.addEntityEntityEdge({
      fromEntityId: a.id,
      toEntityId: child.id,
      relationType: 'part-of',
      evidence: evidence(1),
    });
  }
  const [aId, bId] = [c.id, d.id].sort();
  await store.saveMergeReject({
    aId,
    bId,
    aEvidenceHash: 'a',
    bEvidenceHash: 'b',
    reason: '证据不足',
    decidedAt: 1,
    decidedBy: 'wide-recall',
    kind: 'entity',
  });
  await service.consolidate({
    ...consolidationOptions(async () => ({ content: '{"verdict":"same"}' })),
    skipLowScorePairs: false,
  });
  const graph = await service.loadAll();
  const rejection = await store.getMergeReject(c.id, d.id);
  await app.stop();
  expect(rejection).toBeUndefined();
  expect(graph.entities.map(e => e.id).sort()).toEqual([a.id, c.id, d.id].sort());
  expect(graph.edges).toHaveLength(2);
  for (const child of [c, d]) {
    expect(graph.edges).toContainEqual(
      expect.objectContaining({ fromEntityId: a.id, toEntityId: child.id, relationType: 'part-of' }),
    );
  }
});

it('传递合并：与先并进来的那个有证据写明是上下位的不并，层级边改指后留着', async () => {
  const { app, service } = await setup();
  const [a, b, c] = await Promise.all(
    ['北站', '北站南站', '南站'].map(name => service.createEntity({ name, entityKind: 'place', evidence: [] })),
  );
  // 边最多的留下，另两个都直接与它成对，彼此之间有层级边
  for (const fromPersonId of ['p:1', 'p:2'])
    await service.addPersonEntityEdge({ fromPersonId, toEntityId: b.id, role: 'owner', evidence: evidence(1) });
  const link = { fromEntityId: a.id, toEntityId: c.id, relationType: 'part-of', evidence: evidence(1) };
  await service.addEntityEntityEdge(link);
  await service.consolidate({
    ...consolidationOptions(async () => ({ content: '{"verdict":"same"}' })),
    skipLowScorePairs: false,
  });
  const graph = await service.loadAll();
  await app.stop();
  const [left] = graph.entities.filter(e => e.id !== b.id);
  expect(graph.entities.map(e => e.id).sort()).toEqual([b.id, left?.id].sort());
  const ends = left?.id === a.id ? { fromEntityId: a.id, toEntityId: b.id } : { fromEntityId: b.id, toEntityId: c.id };
  expect(graph.edges.filter(e => e.kind === 'entity-entity')).toEqual([
    expect.objectContaining({ ...ends, relationType: 'part-of', evidence: link.evidence }),
  ]);
});

it.each(['same', 'hierarchy'])('宽召回期间改名失去包含关系，丢弃 %s 判定', async verdict => {
  const { app, service, store } = await setup();
  const a = await service.createEntity({ name: '茶园', entityKind: 'place', evidence: [] });
  const b = await service.createEntity({ name: '茶园东区', entityKind: 'place', evidence: [] });
  const report = await service.consolidate({
    ...consolidationOptions(async () => {
      await service.renameNode({ kind: 'entity', id: b.id, newName: '南山' });
      return { content: JSON.stringify({ verdict, parent: 'A' }) };
    }),
    skipLowScorePairs: false,
  });
  const graph = await service.loadAll();
  const reject = await store.getMergeReject(a.id, b.id);
  await app.stop();
  expect(report.aliasCandidates).toHaveLength(1);
  expect(graph.entities.map(e => e.name).sort()).toEqual(['南山', '茶园']);
  expect(graph.edges).toEqual([]);
  expect(reject).toBeUndefined();
  expect(report).toMatchObject({ llmVerified: 0, llmRejected: 0 });
});

it.each([
  '同向层级',
  '反向关联',
  '删除父实体',
  '删除子实体',
  '子实体改名',
  '父实体改名',
  '改名后仍包含',
  '名称不变',
])('层级核验期间%s，按当前名称与双向关系决定是否新建', async change => {
  const { app, service } = await setup();
  const parent = await service.createEntity({ name: '博物馆', entityKind: 'place', evidence: [] });
  const child = await service.createEntity({ name: '博物馆东馆', entityKind: 'place', evidence: [] });
  const options = consolidationOptions(async () => {
    if (change === '同向层级' || change === '反向关联') {
      const same = change === '同向层级';
      await service.addEntityEntityEdge({
        fromEntityId: same ? child.id : parent.id,
        toEntityId: same ? parent.id : child.id,
        relationType: same ? 'part-of' : 'related',
        directed: true,
        weight: 0.2,
      });
    } else if (change.startsWith('删除')) {
      await service.removeNode('entity', change === '删除父实体' ? parent.id : child.id);
    } else if (change !== '名称不变') {
      await service.renameNode({
        kind: 'entity',
        id: change === '父实体改名' ? parent.id : child.id,
        newName: change === '改名后仍包含' ? '博物馆北馆' : '植物园',
      });
    }
    return { content: '{"pairs":[{"index":0,"isPartOf":true}]}' };
  });
  const report = await service.consolidate({ ...options, autoLink: false });
  const { edges } = await service.loadAll();
  await app.stop();
  expect(report.entityHierarchyCandidates).toBe(1);
  expect(report.entityHierarchyEdgesCreated).toBe(change === '名称不变' ? 1 : 0);
  if (change === '名称不变')
    expect(edges).toMatchObject([
      { relationType: 'part-of', weight: 0.7, fromEntityId: child.id, toEntityId: parent.id },
    ]);
  else if (change.includes('改名') || change.startsWith('删除')) expect(edges).toEqual([]);
  else expect(edges).toMatchObject([{ relationType: change === '同向层级' ? 'part-of' : 'related', weight: 0.2 }]);
});

it.each(['same', 'different', 'hierarchy'])('核验期间删除节点，迟到的 %s 不能留下悬空边或否决缓存', async verdict => {
  const { app, service, mem, a, reply, done } = await pair();
  await service.removeNode('entity', a.id);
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
it.each(['entity', 'event'] as const)('判否的一对 %s 没变时不再问，改了名的重新核验', async kind => {
  const { app, service } = await setup();
  const create = (name: string) =>
    kind === 'entity'
      ? service.createEntity({ name, aliases: ['共名'], entityKind: 'thing', evidence: evidence(1) })
      : service.createEvent({ title: name, sessionScope: 'global', evidence: evidence(1) });
  await create('夏天炎热');
  const { id } = await create('夏季炎热');
  const chat = vi.fn(async () => ({ content: '{"verdict":"different","isSame":false}' }));
  const options = consolidationOptions(chat);
  const asked: number[] = [];
  for (const newName of [undefined, undefined, '夏日炎热', undefined]) {
    if (newName) await service.renameNode({ kind, id, newName });
    chat.mockClear();
    await service.consolidate(options);
    asked.push(chat.mock.calls.length);
  }
  await app.stop();
  expect(asked).toEqual([1, 0, 1, 0]);
});

it('判否之后改了类别的实体重新核验', async () => {
  const { app, service } = await setup();
  const create = (name: string, entityKind: 'work' | 'topic') =>
    service.createEntity({ name, aliases: ['共名'], entityKind, evidence: evidence(1) });
  await create('夏日祭', 'work');
  const { id: entityId } = await create('夏祭', 'topic');
  const chat = vi.fn(async () => ({ content: '{"verdict":"different"}' }));
  const asked: number[] = [];
  for (const change of [false, true, false]) {
    if (change) await service.changeEntityKind({ entityId, newKind: 'work', reason: '类别认错了' });
    chat.mockClear();
    await service.consolidate(consolidationOptions(chat));
    asked.push(chat.mock.calls.length);
  }
  await app.stop();
  expect(asked).toEqual([1, 1, 0]);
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
  const good = await service.createEvent({ title: '可读', sessionScope: 's', evidence: evidence(1) });
  await mem.saveMetadata('user-relation', 'event:bad', { ...good, id: 'bad', evidence: null });
  const snap = await service.loadAll();
  await app.stop();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('event:bad'));
  expect(graphUtils.takenGraph(snap, s => s === 's').events.map(e => e.id)).toEqual([good.id]);
});

it('证据够五条的弱边也不能从纠错入口直接删除', async () => {
  const { app, service } = await setup();
  const p = await service.observePerson('test', 'u');
  const event = await service.createEvent({ title: '事件', sessionScope: 's', evidence: evidence(1) });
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
  const event = await service.createEvent({ title: '事件', sessionScope: 's', evidence: evidence(1) });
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
  const a = await service.createEvent({ title: '甲', sessionScope: 's', evidence: evidence(1) });
  await service.createEvent({ title: '乙', sessionScope: 's', evidence: evidence(1) });
  const updated = await service.reinforceEvent(a.id, { title: '甲', evidence: evidence(2).slice(1) });
  const named = await service.createEvent({ title: '乙', sessionScope: 's', evidence: evidence(2).slice(1) });
  await app.stop();
  expect(updated?.weight).toBe(named.weight);
});

it('重复回写按强化时的基准和时间衰减，同一时刻不重复扣减', async () => {
  const { app, service } = await setup();
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(86400000);
    const initial = await service.createEvent({ title: '读书会', sessionScope: 'global', evidence: [] });
    for (const days of [1, 1, 2]) {
      now.mockReturnValue(initial.lastReinforcedAt + days * 86400000);
      await service.rewriteWeights({ halfLifeDays: 1, floor: 0.1 });
      expect(await service.getEvent(initial.id)).toMatchObject({
        weight: initial.weight * 0.5 ** days,
        lastReinforcedAt: initial.lastReinforcedAt,
        decayBase: initial.weight,
      });
    }
  } finally {
    now.mockRestore();
    await app.stop();
  }
});

it.each([
  '改名',
  '变更类别',
  '拆别名',
  '重写摘要',
])('衰减后%s，按调整时的权重计时，不恢复已经衰减的部分', async action => {
  const { app, service, store } = await setup();
  const node = await service.createEntity({
    name: '书屋',
    aliases: ['书房'],
    entityKind: 'thing',
    evidence: evidence(1),
  });
  await store.upsertEntity({ ...node, weight: 0.25, decayBase: 0.5, lastReinforcedAt: 1, summaryStale: true });
  const edit = { entityId: node.id, reason: '核实信息' };
  if (action === '改名') await service.renameNode({ kind: 'entity', id: node.id, newName: '书店' });
  if (action === '变更类别') await service.changeEntityKind({ ...edit, newKind: 'place' });
  if (action === '拆别名') await service.splitAlias({ ...edit, aliasName: '书房' });
  if (action === '重写摘要') await service.consolidate(consolidationOptions(async () => ({ content: '社区书屋' })));
  const adjusted = await store.getEntity(node.id);
  await service.rewriteWeights({ halfLifeDays: 180, floor: 0.3 });
  const current = await store.getEntity(node.id);
  await app.stop();
  expect(adjusted!.lastReinforcedAt).toBeGreaterThan(1);
  expect(current!.weight).toBeCloseTo(0.25);
});

it('多次回写不能让同一未强化事件的权重低于原值的 30%', async () => {
  const { app, service } = await setup();
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(86400000);
    const initial = await service.createEvent({ title: '事件', sessionScope: 's', evidence: evidence(1) });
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

it.each([{ weight: 0.8 }, { lastReinforcedAt: 2 }])('衰减计算前已有另一笔权重更新 %j，跳过这一条', async patch => {
  const { service, app, store } = await setup();
  const event = {
    ...(await service.createEvent({ title: '聚会', sessionScope: 'global', evidence: [] })),
    lastReinforcedAt: 1,
  };
  await store.upsertEvent(event);
  const load = store.loadAll.bind(store);
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async () => {
    const before = await load();
    await store.upsertEvent({ ...event, ...patch });
    return before;
  });
  expect((await service.rewriteWeights({ halfLifeDays: 1, floor: 0.3 })).events).toBe(0);
  expect(await store.getEvent(event.id)).toEqual({ ...event, ...patch });
  await app.stop();
});

it('权重已到下限时不推进强化时间或计作衰减写入', async () => {
  const { service, app, store } = await setup();
  const event = {
    ...(await service.createEvent({ title: '聚会', sessionScope: 'global', evidence: [] })),
    lastReinforcedAt: 1,
    weight: 0.3,
    decayBase: 1,
  };
  await store.upsertEvent(event);
  expect((await service.rewriteWeights({ halfLifeDays: 1, floor: 0.3 })).events).toBe(0);
  expect(await store.getEvent(event.id)).toEqual(event);
  await app.stop();
});
it('重写摘要期间拆掉别名：照旧别名写的摘要不写回，标记留给下次整理', async () => {
  const { app, service, store } = await setup();
  const { id } = await service.createEntity({
    name: '社区书屋',
    aliases: ['市图书馆'],
    entityKind: 'place',
    evidence: [],
  });
  await store.upsertEntity({ ...(await store.getEntity(id))!, summaryStale: true });
  await service.consolidate(
    consolidationOptions(async () => {
      await service.splitAlias({ entityId: id, aliasName: '市图书馆', reason: '另一处场所' });
      return { content: '社区书屋又称市图书馆。' };
    }),
  );
  const after = await store.getEntity(id);
  await app.stop();
  expect(after).toMatchObject({ aliases: [], summaryStale: true });
  expect(after?.summary).toBeUndefined();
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
  const e = await service.createEvent({ title: '事件', sessionScope: 's', evidence: evidence(1) });
  const o = await service.createEntity({ name: '对象', entityKind: 'thing', evidence: evidence(1) });
  const ends = { fromEventId: e.id, toEntityId: o.id };
  await service.addEventEntityEdge({ ...ends, relationType: 'part-of', evidence: evidence(1) });
  await service.addEventEntityEdge({ ...ends, relationType: 'about', evidence: evidence(2).slice(1) });
  const entered = deferred(),
    resume = deferred();
  const fold = store.foldEdges.bind(store);
  vi.spyOn(store, 'foldEdges').mockImplementationOnce(async (kept, absorbed) => {
    await fold(kept, absorbed);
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
  const deleting = service.removeNode('event', e.id);
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  await Promise.all([work, deleting]);
  const snap = await service.loadAll();
  await app.stop();
  expect(snap.events).toHaveLength(0);
  expect(snap.edges).toHaveLength(0);
});
it('实体已有二十个别名时，改名后一次普通强化仍应搜到旧名', async () => {
  const { app, service, store } = await setup();
  try {
    const node = await service.createEntity({
      name: '旧名',
      entityKind: 'topic',
      aliases: Array.from({ length: 20 }, (_, i) => `别名${i}`),
      evidence: evidence(1),
    });
    await service.renameNode({ kind: 'entity', id: node.id, newName: '新名', reason: '改名' });
    expect((await store.getEntity(node.id))?.aliases).toHaveLength(20);
    const search = async () =>
      service.searchEntities({ keyword: '旧名', graph: await service.loadAll() }).map(e => e.name);
    expect(await search()).toEqual(['新名']);
    await service.reinforceEntity(node.id, { name: '新名', evidence: evidence(1) });
    expect(await search()).toEqual(['新名']);
  } finally {
    await app.stop();
  }
});

it('相同拓扑、证据数与初始权重下，配额淘汰应留下刚强化的实体', async () => {
  const { app, store, service } = await setup();
  try {
    const now = Date.now();
    const p = await service.observePerson('p', 'u');
    for (const [name, age] of [
      ['半年前', 180 * 86400000],
      ['十秒前', 10000],
    ] as const) {
      const n = await service.createEntity({ name, entityKind: 'topic', evidence: evidence(1) });
      await store.upsertEntity({
        ...n,
        firstSeenAt: now - age,
        lastMentionedAt: now - age,
        lastReinforcedAt: now - age,
      });
      await service.addPersonEntityEdge({ fromPersonId: p.id, toEntityId: n.id, role: 'owner', evidence: evidence(1) });
    }
    await service.evictByQuota({
      maxEvents: 0,
      maxEntities: 1,
      maxEdges: 0,
      targetPct: 1,
      decay: { halfLifeDays: 180, floor: 0.3 },
    });
    expect((await store.loadAll()).entities.map(e => e.name)).toEqual(['十秒前']);
  } finally {
    await app.stop();
  }
});

it('事件改名后仍能用原标题检索', async () => {
  const { app, service } = await setup();
  const e = await service.createEvent({ title: '原标题', sessionScope: 's', evidence: evidence(1) });
  await service.renameNode({ kind: 'event', id: e.id, newName: '新标题' });
  const hits = service.searchEvents({ keyword: '原标题', graph: await service.loadAll() });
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
  const edit = service.syncDisplayName('test', 'u', '新名', 1);
  await new Promise(resolve => setImmediate(resolve));
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const [deleted] = await Promise.all([clearing, edit]);
  const snap = await service.loadAll();
  await app.stop();
  expect(deleted).toBe(1);
  expect(snap.persons).toEqual([]);
});
it('自定义关系词 constructor 也应使用未命中时的默认权重', async () => {
  const { app, service } = await setup();
  const e = await service.createEvent({ title: '事件', sessionScope: 's', evidence: evidence(1) });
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
  const event = await service.createEvent({ title: '参观', sessionScope: 'global', evidence: [] });
  const entity = await service.createEntity({ name: '展馆', entityKind: 'place', evidence: [] });
  const ends = { fromEventId: event.id, toEntityId: entity.id, evidence: evidence(1) };
  await service.addEventEntityEdge({ ...ends, relationType: first, weight: 0.3 });
  await service.addEventEntityEdge({ ...ends, relationType: second, weight: 0.8 });
  await service.consolidate({ autoLink: false });
  const { edges } = await service.loadAll();
  await app.stop();
  expect(edges).toMatchObject([{ relationType: kept, weight: 0.8 }]);
});

it('同消息的事件实体边折叠后保留强关系与最新的证据时间', async () => {
  const { app, service } = await setup();
  const event = await service.createEvent({ title: '参观', sessionScope: 'global', evidence: [] });
  const entity = await service.createEntity({ name: '博物馆', entityKind: 'place', evidence: [] });
  for (const [relationType, extractedAt] of [
    ['part-of', 1],
    ['about', 2],
  ] as const)
    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType,
      weight: 0.5,
      evidence: [{ sessionId: 's', messageIds: ['m'], quote: '参观博物馆', extractedAt }],
    });
  await service.consolidate();
  const { edges } = await service.loadAll();
  await app.stop();
  expect(edges).toMatchObject([{ relationType: 'part-of', evidence: [{ messageIds: ['m'], extractedAt: 2 }] }]);
});

it.each([
  ['enthusiast', 'positive', 'critic', 'positive'],
  ['enthusiast', undefined, 'critic', 'negative'],
  ['enthusiast', 'positive', 'enthusiast', 'negative'],
  ['critic', 'positive', 'enthusiast', 'negative'],
] as const)('人物实体边从 %s（%s）收到 %s 的负面态度，保留最强角色的态度 %s', async (role, sentiment, next, expected) => {
  const { app, service } = await setup();
  const entity = await service.createEntity({ name: '电影', entityKind: 'thing', evidence: [] });
  await service.observePerson('test', 'a', '甲');
  const ends = { fromPersonId: 'test:a', toEntityId: entity.id };
  const first = await service.addPersonEntityEdge({ ...ends, role, sentiment, evidence: evidence(1) });
  await service.addPersonEntityEdge({ ...ends, role: next, sentiment: 'negative', evidence: evidence(2).slice(1) });
  const { edges } = await service.loadAll();
  await app.stop();
  expect(edges).toMatchObject([{ id: first.id, role: 'enthusiast', sentiment: expected }]);
  expect(edges[0].evidence).toHaveLength(2);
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
it.each(['maxPersons', 'maxEvents', 'maxEntities'])('按 %s 淘汰后只对剩余边算配额，回执计入孤儿', async limit => {
  const { app, service } = await setup();
  const person = await service.observePerson('test', 'a');
  const event = await service.createEvent({ title: '事件', sessionScope: 'global', evidence: [] });
  const entity = await service.createEntity({ name: '实体', entityKind: 'thing', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: person.id, toEventId: event.id, role: 'participant' });
  await service.addEventEntityEdge({ fromEventId: event.id, toEntityId: entity.id, relationType: 'about' });
  const report = await service.evictByQuota({
    maxEvents: 0,
    maxEntities: 0,
    maxEdges: 2,
    targetPct: 0.4,
    [limit]: 1,
    hysteresisPct: 0,
  });
  const graph = await service.loadAll();
  await app.stop();
  expect(graph.edges).toHaveLength(limit === 'maxEvents' ? 0 : 1);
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
  const event = await service.createEvent({ title: '会议', sessionScope: 's', evidence: evidence(1) });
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
        { nicknameSeenAt: '1' },
        { lastPageRank: 'bad' },
        { lastPageRankAt: null },
        { communityId: 1 },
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
        { name: null },
        { summary: {} },
        { aliases: [0] },
        { nameHistory: {} },
        { nameHistory: [null] },
        { nameHistory: [{ from: '甲', to: '乙', at: '0' }] },
        { nameHistory: [{ from: 0, to: '乙', at: 0 }] },
        { nameHistory: [{ from: '甲', to: 0, at: 0 }] },
        { nameHistory: [{ from: '甲', to: '乙', at: 0, by: 1 }] },
        { nameHistory: [{ from: '甲', to: '乙', at: 0, reason: false }] },
        { embeddingHash: 7 },
        { summaryStale: 'true' },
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
        { category: '无效' },
        { lastPageRank: null },
        { firstSeenAt: null },
        { lastReinforcedAt: false },
        { sessionScope: 1 },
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
        { sentiment: '无效' },
        { kind: 'person-entity', toEntityId: entity.id, role: 'visitor', sentiment: '无效' },
        { kind: 'person-person', toPersonId: '1:3', directed: false, relationType: 'mentor', hierarchy: '无效' },
        { weightHistory: {} },
        { weightHistory: [null] },
        ...[{ from: '0' }, { to: '1' }, { action: '加' }, { at: false }, { by: 1 }, { reason: 3 }].map(patch => ({
          weightHistory: [{ from: 0, to: 1, at: 1, action: 'strengthen', ...patch }],
        })),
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
        const graph = await new RelationStore(fixedRef(mem), { warn }).loadAll();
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

it('旧的事件记录里多出的 occurrences 不看：什么值都照常读入，不告警', async () => {
  const { app, service, store, mem, warn } = await setup();
  const event = await service.createEvent({ title: '会议', sessionScope: 's', evidence: evidence(1) });
  try {
    for (const occurrences of [[1, 2], {}, ['a']]) {
      await mem.saveMetadata('user-relation', `event:${event.id}`, { ...event, occurrences });
      expect(await store.getEvent(event.id)).toMatchObject({ id: event.id, title: '会议' });
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await app.stop();
  }
});

it('异常取消息正文，其余抛出值按字符串展示', () => {
  expect([new Error('请求失败'), '已中止', 42].map(graphUtils.stringifyErr)).toEqual(['请求失败', '已中止', '42']);
});

it('四类关系词表都只接受自身声明的键', () => {
  for (const kind of ['person-person', 'event-event', 'entity-entity', 'event-entity'] as const) {
    for (const word of ['constructor', '__proto__', 'toString', 'default', 'custom']) {
      expect(graphUtils.roleDefaultWeight(kind, word)).toBe(kind === 'person-person' ? 0.4 : 0.3);
    }
  }
});

it.each([
  ['part-of', 'b', 'a', 2],
  ['contains', 'b', 'a', 2],
  ['part-of', 'a', 'b', 0],
] as const)('核验期间的 %s 边从 %s 到 %s，%i 条证据，有证据才阻止合并', async (relationType, from, to, count) => {
  const ctx = await pair();
  const { app, service, a, b, reply, done } = ctx;
  const edge = await service.addEntityEntityEdge({
    fromEntityId: ctx[from].id,
    toEntityId: ctx[to].id,
    relationType,
    evidence: evidence(count),
  });
  reply.resolve({ content: JSON.stringify({ verdict: 'same' }) });
  const result = await done;
  const graph = await service.loadAll();
  await app.stop();
  if (count) {
    expect(graph.entities.map(e => e.id).sort()).toEqual([a.id, b.id].sort());
    expect(graph.edges).toEqual([edge]);
    expect(result.aliasEdgesCreated).toBe(0);
  } else {
    expect(graph.entities).toHaveLength(1);
    expect(graph.edges).toEqual([]);
  }
});

it('核验同一实体且两端仍在时完成合并并计入新标记边', async () => {
  const { app, service, reply, done } = await pair();
  reply.resolve({ content: JSON.stringify({ verdict: 'same' }) });
  expect(await done).toMatchObject({ aliasEdgesCreated: 1, summariesRewritten: 1 });
  expect((await service.loadAll()).entities).toMatchObject([{ summary: '合并摘要' }]);
  await app.stop();
});

it('核验期间别处留下了没并完的别名边，合并后一条都不留', async () => {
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
  await done;
  const graph = await service.loadAll();
  await app.stop();
  expect(graph.entities).toHaveLength(1);
  expect(graph.edges).toEqual([]);
});

const unlimited = { maxEvents: 0, maxEdges: 0, maxEntities: 0 };

it('首次清理的悬空边和由此孤立的事件都计入淘汰回执', async () => {
  const { service, app } = await setup();
  const event = await service.createEvent({ title: '事件', sessionScope: 'global', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: 'test:missing', toEventId: event.id, role: 'participant' });
  expect(await service.evictByQuota(unlimited)).toMatchObject({ deletedEdges: 1, deletedEvents: 1 });
  expect((await service.loadAll()).edges).toEqual([]);
  await app.stop();
});

it('裸事件优先淘汰，即使有归属的事件更久未强化', async () => {
  const { service, app } = await setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const anchored = await service.createEvent({ title: '第一场', sessionScope: 'global', evidence: [] });
    const entity = await service.createEntity({ name: '展览', entityKind: 'thing', evidence: [] });
    await service.addEventEntityEdge({ fromEventId: anchored.id, toEntityId: entity.id, relationType: 'part-of' });
    now.mockReturnValue(86400000);
    const bare = await service.createEvent({ title: '第二场', sessionScope: 'global', evidence: [] });
    await service.addEventEntityEdge({ fromEventId: bare.id, toEntityId: entity.id, relationType: 'about' });
    await service.evictByQuota({ ...unlimited, maxEvents: 2, targetPct: 0.5, hysteresisPct: 0 });
    expect((await service.loadAll()).events.map(e => e.id)).toEqual([anchored.id]);
  } finally {
    now.mockRestore();
    await app.stop();
  }
});

it('参与的人里有两个直接相连的才不算裸事件：与没参与的人相连、自己连自己的都还是裸事件，先淘汰', async () => {
  const { service, store, app } = await setup();
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, weight: 0.5, evidence: [] };
  const join = async (event: string, userId: string) => {
    const { id } = await service.observePerson('p', userId);
    const edge = { ...at, id: `${event}-${userId}`, kind: 'person-event', role: 'participant' } as const;
    await store.upsertEdge({ ...edge, fromPersonId: id, toEventId: event });
  };
  const link = (id: string, from: string, to: string) => {
    const edge = { ...at, id, kind: 'person-person', relationType: 'friend', directed: true } as const;
    return store.upsertEdge({ ...edge, fromPersonId: from, toPersonId: to });
  };
  // a 最久没强化：不看裸不裸时先删它
  for (const id of ['a', 'b', 'c']) {
    const seen = { lastReinforcedAt: id === 'a' ? 1 : Date.now() - 1000, lastMentionedAt: 1, mentionCount: 1 };
    await store.upsertEvent({ ...at, ...seen, id, title: id, sessionScope: 'global' });
    for (const n of [0, 1]) await join(id, `${id}${n}`);
  }
  await join('a', 'a2');
  await link('l1', 'p:a0', 'p:a1');
  await link('l2', 'p:b0', 'p:a2');
  await link('l3', 'p:c0', 'p:c0');
  await service.evictByQuota({ ...unlimited, maxEvents: 3, targetPct: 0.34, hysteresisPct: 0 });
  const left = (await service.loadAll()).events.map(e => e.id);
  await app.stop();
  expect(left).toEqual(['a']);
});

it('淘汰分里的证据条数最多按 10 条算：别的都相同时，12 个来源会话的事件不比 10 个的留得久', async () => {
  const { service, store, app } = await setup();
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, weight: 0.5 };
  const p = await service.observePerson('p', 'a');
  // 淘汰分相同时先删 id 字典序靠前的
  for (const [id, sessions] of [
    ['a', 12],
    ['b', 10],
  ] as const) {
    const evidence = Array.from({ length: sessions }, (_, i) => ({
      sessionId: `s${i}`,
      messageIds: ['m'],
      extractedAt: 1,
    }));
    const event = { ...at, id, title: id, sessionScope: 'global', lastMentionedAt: 1, mentionCount: 1, evidence };
    await store.upsertEvent(event);
    await service.addPersonEventEdge({ fromPersonId: p.id, toEventId: id, role: 'participant' });
  }
  await service.evictByQuota({ ...unlimited, maxEvents: 2, targetPct: 0.5, hysteresisPct: 0 });
  const left = (await service.loadAll()).events.map(e => e.id);
  await app.stop();
  expect(left).toEqual(['b']);
});

it.each(['louvain', 'leiden', 'slpa'] as const)('%s 未删时只查一次孤儿并写回排名与社群', async communityAlgorithm => {
  const { service, app } = await setup();
  const p = await service.observePerson('test', 'a');
  const ev = await service.createEvent({ title: '事件', sessionScope: 'global', evidence: [] });
  const en = await service.createEntity({ name: '地点', entityKind: 'place', evidence: [] });
  await service.addPersonEventEdge({ fromPersonId: p.id, toEventId: ev.id, role: 'participant' });
  await service.addEventEntityEdge({ fromEventId: ev.id, toEntityId: en.id, relationType: 'part-of' });
  const checks = vi.spyOn(graphUtils, 'findOrphans');
  await service.evictByQuota({ ...unlimited, maxEvents: 1, targetPct: 1, hysteresisPct: 0, communityAlgorithm });
  expect(checks).toHaveBeenCalledTimes(1);
  checks.mockRestore();
  const snap = await service.loadAll();
  for (const node of [...snap.persons, ...snap.entities, ...snap.events]) {
    expect(node.lastPageRank).toBeGreaterThan(0);
    expect(node.communityId).toEqual(expect.any(String));
    expect(service.computeNodeScore(node.id, await service.loadAll())?.rankInKind).toBe('1/1');
  }
  expect(
    service.getCommunityOverview({ algorithm: 'slpa', graph: await service.loadAll() }).effectiveResolution,
  ).toBeNull();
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
    const report = service.getCommunityOverview({ ...opts, graph: await service.loadAll() });
    expect(report.effectiveResolution).toBe(graphUtils.computeAdaptiveResolution(snap));
    expect(report.bridges).toHaveLength(2);
    expect(report.bridges.find(v => v.id === a.id)?.communityWeights).toEqual([{ communityId: 'B', weight: 0.9 }]);
    expect(
      service.getCommunityOverview({ ...opts, sessionScope: 'other', graph: await service.loadAll() }).bridges,
    ).toEqual([]);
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
  const ranks = graphUtils.computePageRank(await service.loadAll(), { damping: 0.85, maxIter: 50, epsilon: 1e-6 });
  expect(ranks.get(b.id)).toBeGreaterThan(ranks.get(a.id)!);
  await app.stop();
});

it('留着的别名标记与这次的方向相反时，合并先换成这次的方向，并完一条都不留', async () => {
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
  const fold = vi.spyOn(store, 'foldEdges');
  await service.mergeAlias({ aliasId: b.id, canonicalId: a.id, kind: 'entity' });
  const forward = { relationType: 'is-alias-of', fromEntityId: b.id, toEntityId: a.id };
  expect(fold.mock.calls[0]).toMatchObject([[forward], [{ id: edge.id }]]);
  expect(await service.loadAll()).toMatchObject({ entities: [{ id: a.id }], edges: [] });
  await app.stop();
});

it.each([true, false])('推断共同父实体时核对所有兄弟仍在，期间删除一个为 %s', async removed => {
  const { service, app } = await setup();
  const children = await Promise.all(
    ['植物园东门', '植物园西门'].map(name => service.createEntity({ name, entityKind: 'place', evidence: [] })),
  );
  const result = await service.consolidate(
    consolidationOptions(async () => {
      if (removed) await service.removeNode('entity', children[0].id);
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

it('社群查询跳过排名损坏的成员并按键告警', async () => {
  const { app, service, store, mem, warn } = await setup();
  const a = await service.observePerson('p', 'a');
  const b = await service.observePerson('p', 'b');
  await store.upsertPerson({ ...a, communityId: 'c' });
  await mem.saveMetadata('user-relation', `person:${b.id}`, { ...b, communityId: 'c', lastPageRank: 'bad' });
  expect(service.getCommunityPeers(a.id, await service.loadAll())).toMatchObject({ communitySize: 1, peers: [] });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('person:p:b'));
  await app.stop();
});

it.each(['还没开馆', '尚未开馆'])('模型返回「%s」时摘要已更新，保留新摘要和待重写标记', async content => {
  const { app, service, store } = await setup();
  const ent = await service.createEntity({
    name: '图书馆',
    entityKind: 'place',
    summary: '尚未开馆',
    evidence: evidence(1),
  });
  await store.upsertEntity({ ...ent, summaryStale: true });
  const result = await service.consolidate(
    consolidationOptions(async () => {
      await service.reinforceEntity(ent.id, { summary: '今天已经开馆', evidence: evidence(2).slice(1) });
      return { content };
    }),
  );
  expect(await store.getEntity(ent.id)).toMatchObject({ summary: '今天已经开馆', summaryStale: true });
  expect(result.summariesRewritten).toBe(0);
  await app.stop();
});

it.each([
  ['length', '图书馆尚'],
  ['content_filter', '图书馆尚'],
  ['stop', null],
] as const)('摘要重写没写成（结束原因 %s、正文 %s）：原摘要与待重写标记都留着', async (finishReason, content) => {
  const { app, service, store } = await setup();
  const ent = await service.createEntity({
    name: '图书馆',
    entityKind: 'place',
    summary: '尚未开馆',
    evidence: evidence(1),
  });
  await store.upsertEntity({ ...ent, summaryStale: true });
  const result = await service.consolidate(consolidationOptions(async () => ({ content, finishReason })));
  expect(await store.getEntity(ent.id)).toMatchObject({ summary: '尚未开馆', summaryStale: true });
  expect(result.summariesRewritten).toBe(0);
  await app.stop();
});

it('摘要核验时实体被同编号的另一条记录取代，即使摘要相同也跳过写回', async () => {
  const { app, service, store } = await setup();
  const ent = await service.createEntity({
    name: '图书馆',
    entityKind: 'place',
    summary: '尚未开馆',
    evidence: evidence(1),
  });
  await store.upsertEntity({ ...ent, summaryStale: true });
  const replacement = { ...ent, firstSeenAt: ent.firstSeenAt + 1, name: '展馆' };
  const result = await service.consolidate(
    consolidationOptions(async () => {
      await store.deleteEntity(ent.id);
      await store.upsertEntity(replacement);
      return { content: '图书馆尚未开馆' };
    }),
  );
  expect(await store.getEntity(ent.id)).toEqual(replacement);
  expect(result.summariesRewritten).toBe(0);
  await app.stop();
});

async function sharedEvent(count: number) {
  const ctx = await setup();
  const { service, store } = ctx;
  const event = await service.createEvent({ title: '讨论', sessionScope: 's', evidence: evidence(1) });
  const person = await service.observePerson('p', '0');
  const edge = await service.addPersonEventEdge({
    fromPersonId: person.id,
    toEventId: event.id,
    role: 'participant',
    evidence: evidence(1),
  });
  for (let i = 1; i < count; i++) {
    const id = `p:${i}`;
    await store.upsertPerson({ ...person, id, userId: String(i) });
    await store.upsertEdge({ ...edge, id: `e${i}`, fromPersonId: id });
  }
  return ctx;
}
const personQuota = { ...unlimited, maxPersons: 2, hysteresisPct: 0, targetPct: 1 };

it('配额只够一条边时留下得分较高的边和它的端点', async () => {
  const { app, service, store } = await sharedEvent(2);
  const [strong, weak] = (await store.loadAll()).edges;
  await store.upsertEdge({ ...weak, weight: 0.05 });
  await store.upsertEdge({ ...strong, weight: 1 });
  await service.evictByQuota({ ...unlimited, maxEdges: 1, hysteresisPct: 0, targetPct: 1 });
  const graph = await store.loadAll();
  expect(graph.edges.map(e => e.id)).toEqual([strong.id]);
  expect(graph.persons.map(p => p.id)).toEqual([graphUtils.edgeEndpoints(strong)[0]]);
  await app.stop();
});

it.each(['人物', '事件', '实体', '边'])('待删的孤立%s在读图后变化时放弃这一批，不按过期结果写回排名', async kind => {
  const { app, service, store } = await sharedEvent(1);
  const {
    events: [kept],
  } = await store.loadAll();
  const person = await service.observePerson('p', 'a');
  const event = await service.createEvent({ title: '会议', sessionScope: 'global', evidence: [] });
  const entity = await service.createEntity({ name: '会场', entityKind: 'place', evidence: [] });
  const edge = await service.addPersonEventEdge({ fromPersonId: 'p:missing', toEventId: kept.id, role: 'participant' });
  const load = store.loadAll.bind(store);
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async (...args) => {
    const before = await load(...args);
    if (kind === '人物') await store.upsertPerson({ ...person, displayName: '甲' });
    if (kind === '事件') await store.upsertEvent({ ...event, summary: '已经散会' });
    if (kind === '实体') await store.upsertEntity({ ...entity, name: '大厅' });
    if (kind === '边') await store.upsertEdge({ ...edge, weight: 0.01 });
    return before;
  });
  expect(await service.evictByQuota(unlimited)).toEqual({
    deletedPersons: 0,
    deletedEvents: 0,
    deletedEntities: 0,
    deletedEdges: 0,
  });
  const graph = await store.loadAll();
  expect([graph.persons.length, graph.events.length, graph.entities.length, graph.edges.length]).toEqual([2, 2, 1, 2]);
  expect(await store.getEvent(kept.id)).toEqual(kept);
  await app.stop();
});

it('读图后清空时，衰减和排名都不再查询失效的记录', async () => {
  const { app, service, store, mem } = await sharedEvent(1);
  const [event] = (await store.loadAll()).events;
  await store.upsertEvent({ ...event, lastReinforcedAt: 1 });
  const load = store.loadAll.bind(store);
  const reads = vi.spyOn(mem, 'getMetadata');
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async (...args) => {
    const before = await load(...args);
    await service.clearAll(silentLogger());
    reads.mockClear();
    return before;
  });
  await service.evictByQuota({ ...unlimited, decay: { halfLifeDays: 1, floor: 0.3 } });
  expect(reads.mock.calls.filter(([ns]) => ns === 'user-relation')).toHaveLength(0);
  expect(await load()).toEqual({ persons: [], events: [], entities: [], edges: [] });
  await app.stop();
});

it('淘汰不把快照里的衰减、排名或社群写到同编号的替换记录上', async () => {
  const { app, service, store } = await sharedEvent(1);
  const {
    events: [event],
    persons: [person],
  } = await store.loadAll();
  await store.upsertEvent({ ...event, lastReinforcedAt: 1 });
  const nextEvent = { ...event, lastReinforcedAt: 1, firstSeenAt: event.firstSeenAt + 1 };
  const nextPerson = { ...person, firstSeenAt: person.firstSeenAt + 1 };
  vi.spyOn(store, 'loadAll').mockResolvedValue(await store.loadAll());
  await store.upsertEvent(nextEvent);
  await store.upsertPerson(nextPerson);
  await service.evictByQuota({ ...unlimited, decay: { halfLifeDays: 1, floor: 0.3 } });
  expect(await store.getEvent(event.id)).toEqual(nextEvent);
  expect(await store.getPerson(person.platform, person.userId)).toEqual(nextPerson);
  await app.stop();
});

it('并发淘汰的回执只计实际删除的人物和边', async () => {
  const { app, service } = await sharedEvent(3);
  const [a, b] = await Promise.all([service.evictByQuota(personQuota), service.evictByQuota(personQuota)]);
  const graph = await service.loadAll();
  expect([graph.persons.length, graph.edges.length]).toEqual([2, 2]);
  expect(graph.persons.map(p => p.id).sort()).toEqual(['p:1', 'p:2']);
  expect([a.deletedPersons + b.deletedPersons, a.deletedEdges + b.deletedEdges]).toEqual([1, 1]);
  await app.stop();
});

it.each([50, 100, 200])('%i 人的衰减、配额淘汰、孤儿清理与社群写回都在内存里的那份图上做，不整张读库', async n => {
  const { app, service, mem, store } = await sharedEvent(n);
  const orphan = await service.createEntity({ name: '孤立', entityKind: 'thing', evidence: [] });
  await store.upsertEntity({ ...orphan, lastReinforcedAt: 1 });
  const scans = vi.spyOn(mem, 'listMetadata');
  const result = await service.evictByQuota({
    ...personQuota,
    maxPersons: n / 2,
    decay: { halfLifeDays: 1, floor: 0.3 },
  });
  expect(scans).not.toHaveBeenCalled();
  scans.mockRestore();
  expect(result).toEqual({ deletedPersons: n / 2, deletedEdges: n / 2, deletedEntities: 1, deletedEvents: 0 });
  const graph = await service.loadAll();
  expect(graph.edges.map(e => graphUtils.edgeEndpoints(e)[0]).sort()).toEqual(graph.persons.map(p => p.id).sort());
  expect(graph.persons).toHaveLength(n / 2);
  expect(graph.persons.every(p => p.communityId && p.lastPageRank)).toBe(true);
  await app.stop();
});

it.each(['清空', '重建'] as const)('读图后%s人物时淘汰不能删除同账号的新记录及关联边', async action => {
  const { app, service, store, mem } = await setup();
  const a = await service.observePerson('p', 'a');
  const b = await service.observePerson('p', 'b');
  const c = await service.observePerson('p', 'c');
  const base = { fromPersonId: a.id, toPersonId: b.id, relationType: 'mentor' };
  await service.addPersonPersonEdge(base);
  await service.addPersonPersonEdge({ ...base, toPersonId: c.id });
  await store.upsertPerson({ ...a, lastMentionedAt: 1 });
  const load = store.loadAll.bind(store);
  const other = new RelationService(new RelationStore(fixedRef(mem), silentLogger()), silentLogger());
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async (...args) => {
    const snapshot = await load(...args);
    if (action === '清空') await service.clearAll(silentLogger());
    else await other.removeNode('person', 'p:a');
    await other.observePerson('p', 'a', '重建甲');
    await other.observePerson('p', 'b', '重建乙');
    await other.addPersonPersonEdge({ ...base, evidence: evidence(1) });
    return snapshot;
  });
  const result = await service.evictByQuota({ ...personQuota, hysteresisPct: 0.2 });
  expect(result.deletedPersons).toBe(0);
  const graph = await new RelationStore(fixedRef(mem), silentLogger()).loadAll();
  expect(graph.persons.map(p => p.displayName)).toEqual(expect.arrayContaining(['重建甲', '重建乙']));
  expect(graph.edges).toMatchObject([base]);
  await app.stop();
});

it('清空先等已发出的删除，清理与清空的回执不重复计数', async () => {
  const { app, service, mem } = await setup();
  await service.observePerson('p', 'a');
  const started = deferred(),
    release = deferred();
  const remove = mem.deleteMetadata.bind(mem);
  vi.spyOn(mem, 'deleteMetadata').mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    await remove(...args);
  });
  const pruning = service.pruneOrphans();
  await started.promise;
  const clearing = service.clearAll(silentLogger());
  release.resolve();
  expect((await pruning).deletedPersons).toBe(1);
  expect(await clearing).toBe(0);
  expect((await service.loadAll()).persons).toEqual([]);
  await app.stop();
});

it('清空前取得写入资格的操作不能再删同键新记录', async () => {
  const { app, store, service } = await setup();
  await service.observePerson('p', 'a');
  const release = deferred();
  const work = service.withGraph(async () => {
    await release.promise;
    await store.deletePerson('p', 'a');
  });
  await service.clearAll(silentLogger());
  const person = await service.observePerson('p', 'a');
  release.resolve();
  await work;
  expect(await store.getPerson('p', 'a')).toEqual(person);
  await app.stop();
});

it.each(['人物', '事件', '实体', '边'])('清空后按原样重建的%s不被在途清理删除或计数', async kind => {
  const { app, service, store } = await setup();
  if (kind === '人物') await service.observePerson('p', 'a');
  if (kind === '事件') await service.createEvent({ title: '聚会', sessionScope: 'global', evidence: [] });
  if (kind === '实体') await service.createEntity({ name: '会场', entityKind: 'place', evidence: [] });
  if (kind === '边')
    await service.addPersonEventEdge({ fromPersonId: 'p:a', toEventId: 'absent', role: 'participant' });
  const load = store.loadAll.bind(store);
  const ready = deferred(),
    release = deferred();
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async (...args) => {
    const snapshot = await load(...args);
    ready.resolve();
    await release.promise;
    return snapshot;
  });
  const first = await load();
  const work = service.pruneOrphans();
  await ready.promise;
  try {
    await service.clearAll(silentLogger());
    for (const p of first.persons) await store.upsertPerson(p);
    for (const e of first.events) await store.upsertEvent(e);
    for (const e of first.entities) await store.upsertEntity(e);
    for (const e of first.edges) await store.upsertEdge(e);
  } finally {
    release.resolve();
  }
  expect(await work).toEqual({
    deletedPersons: 0,
    deletedEvents: 0,
    deletedEntities: 0,
    deletedDanglingEdges: 0,
  });
  expect(await load()).toEqual(first);
  await app.stop();
});

it('随机重叠社群的桥梁权重与每组人物两两展开一致', async () => {
  const { service, app } = await setup();
  const persons = await Promise.all(Array.from({ length: 14 }, (_, i) => service.observePerson('p', String(i))));
  const event = await service.createEvent({ title: '春游', sessionScope: 's', evidence: [] });
  const entity = await service.createEntity({ name: '公园', entityKind: 'place', evidence: [] });
  const events = ['x', 'y'].map(id => ({ ...event, id }));
  const entities = ['x', 'z'].map(id => ({ ...entity, id }));
  let seed = 731;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = (n: number) => Math.floor(random() * n);
  const slpa = vi.spyOn(graphUtils, 'computeSlpa');
  try {
    for (let trial = 0; trial < 30; trial++) {
      const memberships = new Map(
        persons.map(({ id }, i) => [
          id,
          i % 3
            ? [{ id: `c${pick(4)}`, weight: 1 }]
            : [
                { id: `c${pick(4)}`, weight: 0.75 },
                { id: 'shared', weight: 0.25 },
              ],
        ]),
      );
      slpa.mockReturnValue(memberships);
      const edges: RelationEdge[] = [];
      const expected = new Map<string, Map<string, number>>();
      const add = (from: string, to: string, w: number) => {
        const own = memberships.get(from)!;
        for (const { id, weight } of memberships.get(to)!) {
          if (own.some(m => m.id === id)) continue;
          const scores = expected.get(from) ?? new Map<string, number>();
          scores.set(id, (scores.get(id) ?? 0) + w * weight);
          expected.set(from, scores);
        }
      };
      const pair = (a: string, b: string, w: number) => {
        add(a, b, w);
        add(b, a, w);
      };
      const fields = (fromPersonId: string) => ({
        id: String(edges.length),
        fromPersonId,
        firstSeenAt: 1,
        lastReinforcedAt: 1,
        evidence: [],
        weight: random() < 0.15 ? 0 : random(),
      });
      for (const { id } of persons) {
        const toPersonId = persons[pick(persons.length)].id;
        if (id === toPersonId) continue;
        const edge = {
          ...fields(id),
          kind: 'person-person' as const,
          toPersonId,
          directed: true,
          relationType: 'friend',
        };
        edges.push(edge);
        pair(id, toPersonId, Math.max(edge.weight, 0.05));
      }
      for (const node of [...events, ...entities]) {
        const group = [];
        for (const { id } of persons) {
          if (random() < 0.35) continue;
          for (const role of 'title' in node && random() < 0.3
            ? (['initiator', 'target'] as const)
            : (['participant'] as const)) {
            const edge = fields(id);
            if ('title' in node) edges.push({ ...edge, kind: 'person-event', toEventId: node.id, role });
            else edges.push({ ...edge, kind: 'person-entity', toEntityId: node.id, role: 'visitor' });
            for (const other of group)
              pair(id, other.fromPersonId, Math.min(Math.max(edge.weight, 0.05), Math.max(other.weight, 0.05)));
            group.push(edge);
          }
        }
      }
      const { bridges } = service.getCommunityOverview({
        algorithm: 'slpa',
        topN: 0,
        graph: { persons, events, entities, edges },
      });
      expect(
        new Map(bridges.map(b => [b.id, new Map(b.communityWeights.map(c => [c.communityId, c.weight]))])),
      ).toEqual(
        new Map(
          [...expected].map(([id, scores]) => [id, new Map([...scores].map(([c, w]) => [c, Number(w.toFixed(4))]))]),
        ),
      );
    }
  } finally {
    slpa.mockRestore();
    await app.stop();
  }
});

it('同一话题人数从 160 增至 640 时，社群概览中位耗时不超过八倍', async () => {
  const { service, app } = await setup();
  const p = await service.observePerson('p', 'a');
  const entity = await service.createEntity({ name: '话题', entityKind: 'topic', evidence: [] });
  const edge = await service.addPersonEntityEdge({ fromPersonId: p.id, toEntityId: entity.id, role: 'mentioned' });
  const sample = (n: number) => {
    const persons = Array.from({ length: n }, (_, i) => ({ ...p, id: `p:${i}`, userId: String(i) }));
    const edges = persons.map(({ id }) => ({ ...edge, id: `e:${id}`, fromPersonId: id }));
    return { persons, edges, events: [], entities: [entity] };
  };
  const measure = async (_snapshot: ReturnType<typeof sample>) => {
    const start = performance.now();
    const result = service.getCommunityOverview({ algorithm: 'louvain', topN: 3, graph: _snapshot });
    const ms = performance.now() - start;
    expect(result.totalPersonsInScope).toBe(_snapshot.persons.length);
    expect(result.bridges).toEqual([]);
    return ms;
  };
  const small = sample(160),
    large = sample(640);
  await measure(small);
  await measure(large);
  const a: number[] = [],
    b: number[] = [];
  for (let i = 0; i < 7; i++) {
    a.push(await measure(small));
    b.push(await measure(large));
  }
  await app.stop();
  const median = (xs: number[]) => xs.sort((x, y) => x - y)[3];
  expect(median(b) / median(a)).toBeLessThanOrEqual(8);
});
