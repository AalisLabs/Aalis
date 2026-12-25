import { App, lifecycle, logger, provide, services } from '@aalis/core';
import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { EXTRACTOR_CONFIG_DEFAULTS, RelationExtractor } from '../../packages/plugin-user-relation/src/extractor.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import {
  computeEdgeStats,
  edgeDedupKey,
  edgeReferences,
  getEdgeOtherEnd,
  isEdgeSelfLoop,
  takenGraph,
} from '../../packages/plugin-user-relation/src/utils.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
async function setup(reply: unknown = {}, profile?: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, memory, persona, llm, logger, lifecycle, services });
  const calls: ChatModelRequest[] = [];
  host.provide.use(
    llm,
    {
      id: 'model',
      capabilities: ['chat'],
      async chat(request: ChatModelRequest) {
        calls.push(request);
        return { content: JSON.stringify(typeof reply === 'function' ? await reply() : reply) };
      },
    } as never,
    { entryId: 'test/model', label: 'model' },
  );
  await app.plugins.register(memoryInMemory, {});
  if (profile) await app.plugins.register(userProfile, { extractEveryNMessages: 0, ...profile });
  const mem = host.memory.use;
  const store = new RelationStore(host.memory, silentLogger());
  const service = new RelationService(store, silentLogger());
  const extractor = new RelationExtractor(
    host,
    service,
    { ...EXTRACTOR_CONFIG_DEFAULTS, triggerEveryNMessages: 2, evictionEnabled: false },
    () => true,
  );
  const line = (timestamp: number) => ({
    role: 'user' as const,
    content: `第${timestamp}句`,
    timestamp,
    metadata: { platform: 'p', userId: 'u', messageId: `m${timestamp}` },
  });
  const incoming = { sessionId: 's', platform: 'p', userId: 'u', content: '第一句' };
  const emit = (i: number, sessionId = 's') =>
    host.events.use.emit('inbound:message:archived', {
      sessionId,
      incoming: { ...incoming, sessionId, content: line(i).content },
      archivedMessage: line(i),
    });
  async function extract(order = [1, 2]) {
    extractor.start();
    for (const i of [...order].sort((a, b) => a - b)) await mem.saveMessage('s', line(i));
    for (const i of order) await emit(i);
    await extractor.settled();
    expect(calls.length).toBeGreaterThan(0);
  }
  const profileOf = () => mem.getMetadata('user:profile', 'p:u');
  return { host, mem, incoming, emit, service, store, extract, calls, profileOf, extractor, line };
}
function messageWindow(request: ChatModelRequest) {
  const text = String(request.messages.find(m => m.role === 'user')?.content);
  return text.slice(text.indexOf('== 消息窗口'));
}
it('首批乱序归档时早到晚识别的消息也是可提取的正文', async () => {
  const { extract, calls } = await setup();
  await extract([2, 1]);
  expect(messageWindow(calls[0])).toContain('第1句');
});
it('已纳入提取窗口的消息迟到时，下一批不重复提取它', async () => {
  const { mem, emit, extractor, line, calls } = await setup();
  extractor.start();
  for (const i of [1, 2, 3, 4]) await mem.saveMessage('s', line(i));
  for (const i of [1, 3, 2, 4]) {
    await emit(i);
    await extractor.settled();
  }
  const body = messageWindow(calls.at(-1)!);
  expect(body).toContain('第4句');
  expect(body).not.toContain('第2句');
});
it('同一实体在两个会话同时首次出现只能建一个节点', async () => {
  const { service } = await setup();
  const create = (sessionId: string) =>
    service.createEntity({
      entityKind: 'thing',
      name: '样本',
      evidence: [{ sessionId, messageIds: ['m'], extractedAt: 1 }],
    });
  await Promise.all([create('s'), create('t')]);
  expect((await service.loadAll()).entities).toHaveLength(1);
});
it('并发记录同一个人的两次提及不能互相覆盖', async () => {
  const { service } = await setup();
  const u = await service.observePerson('p', 'u');
  await Promise.all([service.countMentions([u]), service.countMentions([u])]);
  expect((await service.loadAll()).persons[0].mentionCount).toBe(2);
});
it('衰减与单节点删除并发不能复活节点', async () => {
  const { store, service } = await setup();
  for (let i = 0; i < 8; i++) {
    const e = await service.createEvent({ title: `事件${i}`, sessionScope: 's', evidence: [] });
    await store.upsertEvent({ ...e, lastReinforcedAt: 1 });
  }
  const last = (await service.loadAll()).events.at(-1);
  if (!last) throw new Error('未创建事件');
  await Promise.all([service.rewriteWeights({ halfLifeDays: 30, floor: 0.3 }), service.removeNode('event', last.id)]);
  expect(await service.getEvent(last.id)).toBeUndefined();
  const { events } = await service.loadAll();
  expect(events).toHaveLength(7);
  for (const e of events) expect(e).toMatchObject({ weight: 0.15, lastReinforcedAt: 1 });
});
it('合并时主节点先被删：报错，不能连别名节点一起丢掉', async () => {
  const { service } = await setup();
  const create = (name: string) => service.createEntity({ entityKind: 'thing', name, evidence: [] });
  const a = await create('主节点'),
    b = await create('别名');
  const merging = service.mergeNodes({ kind: 'entity', canonicalId: a.id, aliasIds: [b.id], reason: '同一物品' });
  const [error] = await Promise.all([merging.catch(String), service.removeNode('entity', a.id)]);
  expect(error).toContain(`${a.id} 不存在，没合并完：已并入的 []，还没并的 [${b.id}]`);
  expect((await service.getEntity(b.id))?.name).toBe('别名');
});
const proof = (i: number) => ({ messageIds: [`m${i}`], quote: `第${i}句` });
const person = { platform: 'p', userId: 'u' };
const edge = { personPlatform: 'p', personUserId: 'u', eventRefKey: 'e', role: 'participant' };
const event = { refKey: 'e', title: '测试事件' };
it('提取期间同一账号重新建档，迟到的人际边不能写入新档', async () => {
  const { service, store, extract } = await setup(async () => {
    await service.removeNode('person', 'p:v');
    expect(await store.getPerson('p', 'v')).toBeUndefined();
    const fresh = await service.observePerson('p', 'v', '新档');
    expect(fresh.firstSeenAt).toBeGreaterThan(1);
    return {
      personPersonEdges: [
        {
          fromPlatform: 'p',
          fromUserId: 'u',
          toPlatform: 'p',
          toUserId: 'v',
          relationType: 'friend',
          evidence: proof(2),
        },
      ],
    };
  });
  const target = await service.observePerson('p', 'v');
  await store.upsertPerson({ ...target, firstSeenAt: 1 });
  await extract();
  expect(await service.loadAll()).toMatchObject({ persons: [{ displayName: '新档', mentionCount: 0 }], edges: [] });
});

it('别处的事件编号只在本会话另建，仍可强化全局事件与跨会话实体', async () => {
  const evidence = proof(2);
  const { service, extract } = await setup(() => ({
    events: [
      { ...event, existingEventId: other.id, summary: '周三', evidence },
      { refKey: 'g', title: global.title, existingEventId: global.id },
    ],
    entities: [{ refKey: 'x', name: place.name, entityKind: 'place', existingEntityId: place.id, evidence }],
  }));
  const other = await service.createEvent({ title: event.title, summary: '周一', sessionScope: 'other', evidence: [] });
  const global = await service.createEvent({ title: '全局事件', sessionScope: 'global', evidence: [] });
  const place = await service.createEntity({
    name: '会场',
    entityKind: 'place',
    evidence: [{ sessionId: 'other', messageIds: ['x'], extractedAt: 1 }],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events.find(e => e.id === other.id)).toEqual(other);
  expect(graph.events.find(e => e.sessionScope === 's')).toMatchObject({
    title: event.title,
    summary: '周三',
    mentionCount: 1,
    evidence: [{ sessionId: 's' }],
  });
  expect(graph.events.find(e => e.id === global.id)?.mentionCount).toBe(2);
  expect(graph.entities).toMatchObject([{ id: place.id, mentionCount: 2 }]);
  expect(graph.edges).toEqual([]);
});

it('提取忽略空白标题与实体名，既不按编号强化，也不为连边新建', async () => {
  const { service, extract } = await setup(() => ({
    events: [
      { ...event, title: '   ', existingEventId: before.id, summary: '改期' },
      { refKey: 'f', title: '  ' },
    ],
    entities: [
      { refKey: 'x', name: '  ', entityKind: 'place', existingEntityId: place.id, summary: '搬迁' },
      { refKey: 'y', name: '  ', entityKind: 'place' },
    ],
    eventEntityEdges: [{ eventRefKey: 'f', entityRefKey: 'y', relationType: 'about' }],
  }));
  const before = await service.createEvent({ title: event.title, sessionScope: 's', summary: '周一', evidence: [] });
  const place = await service.createEntity({ name: '会场', entityKind: 'place', evidence: [] });
  await extract();
  expect(await service.loadAll()).toEqual({ persons: [], events: [before], entities: [place], edges: [] });
});

it('同名引用之间的自环不能单独留下事件或实体', async () => {
  const { service, host, extract } = await setup({
    events: [event, { refKey: 'f', title: '《测试事件》' }],
    entities: ['x', 'y'].map(refKey => ({ refKey, name: '会场', entityKind: 'place' })),
    eventEventEdges: [{ fromEventRefKey: 'e', toEventRefKey: 'f', relationType: 'related' }],
    entityEntityEdges: [{ fromEntityRefKey: 'x', toEntityRefKey: 'y', relationType: 'related' }],
  });
  const scans = vi.spyOn(host.services.use.get(memory)!, 'listMetadata');
  await extract();
  // 只有按名引用，判断自环无需在提取快照之外再读全图。
  expect(scans.mock.calls.filter(([ns]) => ns === 'user-relation')).toHaveLength(1);
  expect(await service.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
});

it('同名的多个引用共享一次提及，保留各自的证据和有效连边，名称去掉首尾空白', async () => {
  const { service, extract } = await setup({
    events: [
      { refKey: 'e', title: ' 周会 ', evidence: proof(1), summary: '周一', category: 'discussion' },
      { refKey: 'f', title: ' 周会 ', evidence: proof(2), summary: '周二' },
    ],
    entities: ['x', 'y'].map((refKey, i) => ({
      refKey,
      name: ' 会场 ',
      entityKind: 'place',
      evidence: proof(i + 1),
      aliases: [`别名${i}`],
    })),
    personEventEdges: [edge],
    personEntityEdges: [{ personPlatform: 'p', personUserId: 'u', role: 'visitor', entityRefKey: 'y' }],
    eventEntityEdges: [{ eventRefKey: 'f', entityRefKey: 'x', relationType: 'about' }],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events).toMatchObject([
    { title: '周会', summary: '周二', category: 'discussion', mentionCount: 1, weight: 0.5 },
  ]);
  expect(graph.entities).toMatchObject([{ name: '会场', aliases: ['别名0', '别名1'], mentionCount: 1, weight: 0.5 }]);
  for (const node of [...graph.events, ...graph.entities]) expect(node.evidence).toHaveLength(2);
  expect(graph.edges.map(e => e.kind).sort()).toEqual(['event-entity', 'person-entity', 'person-event']);
});

it.each([
  ['别名', '别称', '大厅', event.title, '会场'],
  ['主名的另一种写法', '《测试事件》', '《会场》', '《测试事件》', '《会场》'],
])('按名称与按编号混用时只强化一次，按编号核对%s并保留异类同名实体', async (_, title, name, shownTitle, shownName) => {
  const { service, store, extract } = await setup(() => ({
    events: [event, { refKey: 'f', existingEventId: original.id, title }],
    entities: [
      { refKey: 'x', name: '会场', entityKind: 'place' },
      { refKey: 'y', name, entityKind: 'place', existingEntityId: place.id },
      { refKey: 'z', name: '会场', entityKind: 'work' },
    ],
    eventEventEdges: [{ fromEventRefKey: 'e', toEventRefKey: 'f', relationType: 'related' }],
    eventEntityEdges: [{ eventRefKey: 'e', entityRefKey: 'x', relationType: 'about' }],
    entityEntityEdges: [{ fromEntityRefKey: 'y', toEntityRefKey: 'z', relationType: 'related' }],
  }));
  const original = await service.createEvent({ title: event.title, sessionScope: 's', evidence: [] });
  await store.upsertEvent({ ...original, aliases: ['别称'] });
  const place = await service.createEntity({ name: '会场', aliases: ['大厅'], entityKind: 'place', evidence: [] });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events).toMatchObject([{ id: original.id, title: shownTitle, mentionCount: 2, weight: 0.8 }]);
  expect(graph.entities.find(e => e.id === place.id)).toMatchObject({ name: shownName, mentionCount: 2, weight: 0.8 });
  expect(graph.entities.find(e => e.entityKind === 'work')?.mentionCount).toBe(1);
  expect(graph.edges.map(e => e.kind).sort()).toEqual(['entity-entity', 'event-entity']);
});

it('规整后没有可匹配字符的标题不能拿引用键当名称去重', async () => {
  const { service, extract } = await setup({
    events: [
      { refKey: '甲', title: '-' },
      { refKey: '乙', title: '甲' },
    ],
    eventEventEdges: [{ fromEventRefKey: '甲', toEventRefKey: '乙', relationType: 'related' }],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events.map(e => e.title).sort()).toEqual(['-', '甲']);
  expect(graph.edges).toHaveLength(1);
});

it('直接点名不同编号的同名节点时，按实际编号保留连边', async () => {
  const { service, store, extract } = await setup(() => ({
    events: [
      { ...event, existingEventId: first.id },
      { ...event, refKey: 'f', existingEventId: second.id },
    ],
    eventEventEdges: [{ fromEventRefKey: 'e', toEventRefKey: 'f', relationType: 'follows', directed: true }],
  }));
  const first = await service.createEvent({ title: event.title, sessionScope: 's', evidence: [] });
  const second = { ...first, id: 'second' };
  await store.upsertEvent(second);
  await extract();
  const graph = await service.loadAll();
  expect(graph.edges).toMatchObject([{ fromEventId: first.id, toEventId: second.id }]);
  expect(graph.events.map(e => e.mentionCount)).toEqual([2, 2]);
});

it('模型漏列 persons 时不能写入悬空边', async () => {
  const { service, extract } = await setup({ events: [event], personEventEdges: [edge] });
  await extract();
  const graph = await service.loadAll();
  expect(graph.edges).toHaveLength(1);
  expect(
    graph.edges.filter(e => e.kind === 'person-event' && !graph.persons.some(p => p.id === e.fromPersonId)),
  ).toHaveLength(0);
});
it('已列出的人物按一次提及写入，不再从关系端点补写', async () => {
  const { service, extract } = await setup({ persons: [person], events: [event], personEventEdges: [edge] });
  await extract();
  expect((await service.loadAll()).persons).toMatchObject([{ mentionCount: 1 }]);
});
it('模型给错证据类型导致一批失败时不得残留半张图', async () => {
  const { service, extract } = await setup({
    persons: [person],
    events: [event],
    personEventEdges: [{ ...edge, evidence: { messageIds: 'm1' } }],
  });
  await extract();
  const graph = await service.loadAll();
  expect([graph.persons.length, graph.events.length, graph.edges.length]).toEqual([0, 0, 0]);
});
it.each([
  { directed: 1 },
  { hierarchy: 'invalid' },
  { aliases: [1] },
  { existingEntityId: 1 },
  { evidence: [] },
  { evidence: { quote: 1 } },
  { evidence: { messageIds: [1] } },
  { name: 2 },
])('实体字段不合法时不落入同批的有效人物 %o', async fields => {
  const { service, extract } = await setup({
    persons: [person],
    events: [event],
    personEventEdges: [edge],
    entities: [{ refKey: 't', name: '物品', entityKind: 'thing', ...fields }],
  });
  await extract();
  expect((await service.loadAll()).persons).toEqual([]);
});
it('同一用户两地同时归档两条消息应记两次', async () => {
  const { emit, profileOf } = await setup({}, { relationIncrementWitness: 1 });
  await Promise.all([emit(1), emit(2, 't')]);
  await new Promise(resolve => setImmediate(resolve));
  expect(await profileOf()).toMatchObject({ interactionCount: 2, relationScore: 2 });
});
it('第一笔写入完成时，同一个人排队的第二笔仍须挡住第三笔', async () => {
  const { emit, host, profileOf } = await setup({}, { relationIncrementWitness: 1 });
  const mem = host.memory.list()[0].use;
  const hold = deferred<void>();
  const writes = vi.fn<typeof mem.saveMetadata>(async (ns, key, data) => {
    if (data.interactionCount === 2) await hold.promise;
    return mem.saveMetadata(ns, key, data);
  });
  host.provide.use(memory, { getMetadata: mem.getMetadata, saveMetadata: writes } as never, { priority: 100 });
  try {
    await Promise.all([emit(1), emit(2, 't')]);
    await new Promise(resolve => setImmediate(resolve));
    await emit(3, 'v');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes).toHaveBeenCalledTimes(2);
  } finally {
    hold.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(await profileOf()).toMatchObject({ interactionCount: 3, relationScore: 3 });
});
it('旁观增量精度独立于其他增量', async () => {
  const { emit, profileOf } = await setup({}, { relationIncrementWitness: 0.01 });
  await emit(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(await profileOf()).toMatchObject({ interactionCount: 1, relationScore: 0.01 });
});
it('处理输入后才归档同一句，昨天以来的衰减只能扣一次', async () => {
  const { emit, host, mem, incoming, profileOf } = await setup(
    {},
    { relationScoreDecayPerDay: 1, relationIncrementWitness: 0, relationIncrementDirect: 1 },
  );
  await mem.saveMetadata('user:profile', 'p:u', {
    facts: [],
    relationScore: 10,
    interactionCount: 1,
    lastInteractionAt: Date.now() - 86400000,
    updatedAt: 1,
  });
  await host.hooks.use.run(
    'agent:input:before',
    { message: { ...incoming, triggerType: 'direct' }, signal: new AbortController().signal },
    async () => {},
  );
  await emit(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(await profileOf()).toMatchObject({ interactionCount: 2, relationScore: 10 });
});
it('超长事实截断后也不能超过字符数上限', async () => {
  const { mem, emit, profileOf, line } = await setup(
    { add: [{ text: '长'.repeat(24), category: 'preference', sourceQuote: '第1句' }] },
    { extractEveryNMessages: 1, maxFactCharsPerItem: 20 },
  );
  await mem.saveMessage('s', line(1));
  await emit(1);
  await new Promise(resolve => setImmediate(resolve));
  const profile = (await profileOf()) as { facts: { text: string }[] };
  expect(profile.facts).toHaveLength(1);
  expect(profile.facts[0].text.length).toBeLessThanOrEqual(20);
});
it('同一批次先合并别名，后面引用它的边应连到主节点', async () => {
  const { service, extract } = await setup({
    entities: ['甲地', '乙地', '地区'].map(name => ({ refKey: name, name, entityKind: 'place' })),
    entityEntityEdges: [
      { fromEntityRefKey: '甲地', toEntityRefKey: '乙地', relationType: 'is-alias-of', directed: true },
      { fromEntityRefKey: '甲地', toEntityRefKey: '地区', relationType: 'part-of', directed: true },
    ],
  });
  await extract();
  const graph = await service.loadAll();
  const primary = graph.entities.find(n => n.name === '乙地');
  expect(primary?.aliases).toContain('甲地');
  expect(graph.edges.find(e => e.kind === 'entity-entity' && e.relationType === 'part-of')).toMatchObject({
    fromEntityId: primary?.id,
  });
});
it('证据混有窗口外消息 id 时整条证据作废', async () => {
  const { service, extract } = await setup({
    persons: [person],
    events: [{ ...event, evidence: { messageIds: ['m1', '不存在'], quote: '第1句' } }],
    personEventEdges: [edge],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events[0].evidence).toEqual([]);
});
it('模型交回对象摘要时不能把对象当文字落库', async () => {
  const { service, extract } = await setup({
    persons: [person],
    events: [{ ...event, summary: { text: '测试' } }],
    personEventEdges: [edge],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events.filter(e => e.summary !== undefined && typeof e.summary !== 'string')).toHaveLength(0);
});
it('清空之前的在途提取不能在清空后把原图写回来', async () => {
  const result = { persons: [person], events: [event], personEventEdges: [edge] };
  const { store, service, extract } = await setup(async () => {
    expect(await store.clearAll(silentLogger())).toBeGreaterThan(0);
    return result;
  });
  await service.createEvent({ title: event.title, sessionScope: 's', evidence: [] });
  const reads = vi.spyOn(store, 'getPerson');
  await extract();
  expect(reads).not.toHaveBeenCalled();
  const graph = await service.loadAll();
  expect([graph.persons.length, graph.events.length, graph.edges.length]).toEqual([0, 0, 0]);
});
it.each([true, false])('被清空打断的批次不再随下一批重放，结果可解析为 %s', async valid => {
  const { store, service, extractor, mem, emit, line, calls } = await setup(async () => {
    if (calls.length === 1) {
      await store.clearAll(silentLogger());
      if (!valid) return '无效';
      return { persons: [person], events: [event], personEventEdges: [edge] };
    }
    if (!valid && calls.length === 2) {
      return '无效';
    }
    return {};
  });
  await service.createEvent({ title: '样本', sessionScope: 's', evidence: [] });
  extractor.start();
  for (const i of [1, 2, 3, 4]) {
    await mem.saveMessage('s', line(i));
    await emit(i);
    await extractor.settled();
  }
  const body = messageWindow(calls.at(-1)!);
  expect(body).toContain('第4句');
  expect(body).not.toContain('第1句');
});
it('清空后同一提取任务的后续写入继承启动时的代数', async () => {
  const { service, store } = await setup();
  await service.withGraph(async () => {
    await store.clearAll(silentLogger());
    await expect(service.observePerson('p', 'u')).rejects.toThrow(/清空/);
  });
  expect((await service.loadAll()).persons).toEqual([]);
});
it('扩大提取窗口时切换记忆库，补读与事件写入都留在原库', async () => {
  const a = await setup(() => {
    const title = messageWindow(a.calls[0]).includes('乙库郊游') ? '乙库郊游' : '甲库读书';
    return {
      events: [{ refKey: 'e', title, evidence: { messageIds: ['m1'], quote: title } }],
      personEventEdges: [{ personPlatform: 'p', personUserId: 'u', role: 'initiator', eventRefKey: 'e' }],
    };
  });
  const b = await setup();
  const mem = a.host.services.use.get(memory)!;
  const original = new RelationStore(fixedRef(mem), silentLogger());
  const history = mem.getFullHistory.bind(mem);
  const read = vi.spyOn(mem, 'getFullHistory').mockImplementationOnce(async (...args) => {
    const result = await history(...args);
    a.host.provide.use(memory, b.host.services.use.get(memory)!, { priority: 100 });
    return result;
  });
  for (let i = 1; i <= 6; i++) {
    await a.mem.saveMessage('s', { ...a.line(i), content: '甲库读书' });
    await b.mem.saveMessage('s', { ...b.line(i), content: '乙库郊游' });
  }
  a.extractor.start();
  await a.emit(1);
  await a.emit(6);
  await a.extractor.settled();
  expect(messageWindow(a.calls[0])).toContain('甲库读书');
  expect(read.mock.calls.length).toBeGreaterThan(1);
  expect((await original.loadAll()).events.map(e => e.title)).toEqual(['甲库读书']);
  expect((await b.store.loadAll()).events).toEqual([]);
});
it('关系图读改写中途换记忆提供者不能把原库的名字写入新库', async () => {
  const a = await setup(),
    b = await setup();
  const u = await a.service.observePerson('p', 'u', '原库称呼');
  await b.service.observePerson('p', 'u', '新库称呼');
  const original = new RelationStore(fixedRef(a.host.memory.list()[0].use), silentLogger());
  const updating = a.service.countMentions([u]);
  a.host.provide.use(memory, b.host.memory.list()[0].use, { priority: 100 });
  await updating;
  expect((await original.loadAll()).persons[0]).toMatchObject({ displayName: '原库称呼', mentionCount: 1 });
  expect((await b.service.loadAll()).persons[0].displayName).toBe('新库称呼');
});
it('达到证据条数上限后新证据仍应触发重新核验', async () => {
  const verdict = { isSame: false, reason: '两件事' };
  const { service, host, calls, mem, store } = await setup(verdict);
  const proof = (i: number) => ({ sessionId: 's', messageIds: [`m${i}`], extractedAt: i });
  const a = await service.createEvent({
    title: '夏天炎热',
    sessionScope: 's',
    evidence: Array.from({ length: 10 }, (_, i) => proof(i)),
  });
  const b = await service.createEvent({ title: '夏季炎热', sessionScope: 's', evidence: [proof(1)] });
  const check = () =>
    service.findEventDuplicates({ llm: { models: host.llm, modelRef: { provider: 'test', model: 'model' } } });
  expect((await check()).llmRejected).toBe(1);
  const [aId, bId] = [a.id, b.id].sort();
  expect(await mem.getMetadata('user-relation', `merge-reject:${aId}|${bId}`)).toBeDefined();
  expect(await store.getMergeReject(bId, aId)).toMatchObject({
    aId,
    bId,
    kind: 'event',
    reason: '两件事',
    decidedAt: expect.any(Number),
  });
  await service.reinforceEvent(a.id, { summary: '指同一天', evidence: [proof(11)] });
  expect((await service.getEvent(a.id))?.evidence[0].messageIds).toEqual(['m11']);
  const second = await check();
  expect({ calls: calls.length, hits: second.llmRejectCacheHits }).toEqual({ calls: 2, hits: 0 });
  await service.reinforceEvent(b.id, { evidence: [proof(12)] });
  expect((await check()).llmRejected).toBe(1);
  expect(calls).toHaveLength(3);
  await service.reinforceEvent(b.id, { evidence: [proof(13)] });
  verdict.isSame = true;
  expect((await check()).llmVerified).toBe(1);
  expect(await store.getMergeReject(a.id, b.id)).toBeUndefined();
  expect(calls).toHaveLength(4);
});
it('合并后只读得到别名证据的会话仍能读到自己的关系', async () => {
  const { service } = await setup();
  const proof = (sessionId: string) => [{ sessionId, messageIds: ['m'], extractedAt: 1 }];
  const alias = await service.createEntity({
    name: '甲地',
    aliases: ['乙地', '别称'],
    entityKind: 'place',
    evidence: proof('s'),
  });
  const canonical = await service.createEntity({
    name: '乙地',
    aliases: ['别称'],
    entityKind: 'place',
    evidence: proof('t'),
  });
  const p = await service.observePerson('p', 'u');
  await service.addPersonEntityEdge({
    fromPersonId: p.id,
    toEntityId: alias.id,
    role: 'visitor',
    evidence: proof('s'),
  });
  const visible = async () => takenGraph(await service.loadAll(), id => id === 's');
  expect((await visible()).edges.length).toBe(1);
  await service.mergeAlias({ aliasId: alias.id, canonicalId: canonical.id, kind: 'entity' });
  expect((await service.getEntity(canonical.id))?.aliases).toEqual(['别称', '甲地']);
  expect((await service.loadAll()).edges).toHaveLength(1);
  expect((await visible()).edges).toHaveLength(1);
});
it('同一证据里更强的实体角色带来态度时保留态度', async () => {
  const { service } = await setup();
  const p = await service.observePerson('p', 'u');
  const e = await service.createEntity({ name: '物品', entityKind: 'thing', evidence: [] });
  const link = {
    fromPersonId: p.id,
    toEntityId: e.id,
    evidence: [{ sessionId: 's', messageIds: ['m'], extractedAt: 1 }],
  };
  const initial = await service.addPersonEntityEdge({ ...link, role: 'mentioned' });
  await service.addPersonEntityEdge({ ...link, role: 'owner', sentiment: 'positive' });
  expect((await service.loadAll()).edges).toMatchObject([{ id: initial.id, role: 'owner', sentiment: 'positive' }]);
});
it('按编号提及已有事件和实体也应累计提及次数', async () => {
  const { service } = await setup();
  const first = { sessionId: 's', messageIds: ['m1'], extractedAt: 1 };
  const next = { sessionId: 's', messageIds: ['m2'], extractedAt: 2 };
  const ev = await service.createEvent({ title: '开会', sessionScope: 's', evidence: [first] });
  const ent = await service.createEntity({ name: '会场', entityKind: 'place', evidence: [first] });
  await service.reinforceEvent(ev.id, { title: ev.title, evidence: [next] });
  await service.reinforceEntity(ent.id, { name: ent.name, evidence: [next] });
  const graph = await service.loadAll();
  expect([...graph.events, ...graph.entities].map(n => [n.evidence.length, n.mentionCount])).toEqual([
    [2, 2],
    [2, 2],
  ]);
});

it('事件别名合并后，同一批次的事件实体边指向主事件', async () => {
  const { extract, service } = await setup({
    events: [event, { refKey: 'main', title: '主事件' }],
    entities: [{ refKey: 't', name: '物品', entityKind: 'thing' }],
    eventEventEdges: [{ fromEventRefKey: 'e', toEventRefKey: 'main', relationType: 'is-alias-of', directed: true }],
    eventEntityEdges: [{ eventRefKey: 'e', entityRefKey: 't', relationType: 'related' }],
  });
  await extract();
  const graph = await service.loadAll();
  expect(graph.events).toMatchObject([{ title: '主事件', aliases: [event.title] }]);
  expect(graph.edges).toMatchObject([{ kind: 'event-entity', fromEventId: graph.events[0].id }]);
});
it('跨类型端点按类别区分，角色相同的两端分别计入度数', () => {
  const e = {
    id: 'e',
    kind: 'event-entity' as const,
    fromEventId: 'b',
    toEntityId: 'a',
    relationType: 'related',
    directed: true,
    firstSeenAt: 1,
    lastReinforcedAt: 1,
    weight: 0.5,
    evidence: [],
  };
  expect(edgeReferences(e, 'a', 'event')).toBe(false);
  expect(edgeReferences(e, 'a', 'entity')).toBe(true);
  expect(getEdgeOtherEnd(e, 'a')).toEqual({ otherId: 'b', otherKind: 'event', isIncoming: true });
  expect(getEdgeOtherEnd(e, 'b')).toEqual({ otherId: 'a', otherKind: 'entity', isIncoming: false });
  expect(getEdgeOtherEnd(e, 'c')).toBeNull();
  expect(edgeDedupKey(e)).not.toBe(edgeDedupKey({ ...e, fromEventId: 'a', toEntityId: 'b' }));
  expect(isEdgeSelfLoop({ ...e, toEntityId: 'b' })).toBe(false);
  const loop = { ...e, kind: 'event-event' as const, toEventId: 'b' };
  expect(getEdgeOtherEnd(loop, 'b')?.isIncoming).toBe(false);
  expect(isEdgeSelfLoop(loop)).toBe(true);
  expect(computeEdgeStats('event', [e, loop]).get('b')).toEqual({ edgeCount: 3, weightSum: 1.5 });
  expect(computeEdgeStats('entity', [e, loop])).toEqual(new Map([['a', { edgeCount: 1, weightSum: 0.5 }]]));
  const ab = { ...loop, fromEventId: 'a', toEventId: 'b' };
  const ba = { ...loop, toEventId: 'a' };
  expect(edgeDedupKey({ ...ab, directed: false })).toBe(edgeDedupKey({ ...ba, directed: false }));
  expect(edgeDedupKey(ab)).not.toBe(edgeDedupKey(ba));
  expect(edgeDedupKey(ba)).not.toBe(edgeDedupKey(e));
});

it('同社群伙伴先按排名降序排列，再取指定人数', async () => {
  const { service, store } = await setup();
  const me = await service.observePerson('p', 'me');
  await store.upsertPerson({ ...me, communityId: 'c' });
  for (const rank of [0.2, 0.7]) {
    const p = await service.observePerson('p', String(rank));
    await store.upsertPerson({ ...p, communityId: 'c', lastPageRank: rank });
  }
  expect(service.getCommunityPeers(me.id, await service.loadAll(), 1).peers).toMatchObject([{ pagerank: 0.7 }]);
});
it('未满一项的滞回量向上取整，到第二个人才触发淘汰', async () => {
  const { service } = await setup();
  const quota = { maxPersons: 1, hysteresisPct: 0.2 };
  await service.observePerson('p', 'u1');
  expect(await service.isOverQuota(quota)).toBe(false);
  await service.observePerson('p', 'u2');
  expect(await service.isOverQuota(quota)).toBe(true);
});
it('削弱关系保留最小非零权重和对应记录', async () => {
  const { service } = await setup();
  const person = await service.observePerson('p', 'u');
  const event = await service.createEvent({ sessionScope: 's', title: '样本', evidence: [] });
  const edge = await service.addPersonEventEdge({
    fromPersonId: person.id,
    toEventId: event.id,
    role: 'participant',
    evidence: [],
  });
  const updated = await service.correctEdge({
    edgeId: edge.id,
    action: 'weaken',
    multiplier: 0.0001,
    reason: '证据不足',
  });
  expect(updated.to).toBe(0.001);
  expect((await service.loadAll()).edges[0]).toMatchObject({
    weight: 0.001,
    weightHistory: [{ to: 0.001, action: 'weaken' }],
  });
});
it('提取项为 null 时按整批格式错误处理，重取有效内容后再写入', async () => {
  const { service, calls, extract } = await setup(() =>
    calls.length === 1 ? { events: [null] } : { persons: [person], events: [event], personEventEdges: [edge] },
  );
  await extract();
  expect((await service.loadAll()).events).toMatchObject([{ title: event.title }]);
});

it('提取等待模型时删除了目标，迟到的引用不能重建人物、事件和实体', async () => {
  const { service, extract } = await setup(async () => {
    await service.removeNode('person', 'p:u');
    await service.removeNode('event', ev.id);
    await service.removeNode('entity', obj.id);
    return {
      persons: [person],
      events: [{ ...event, existingEventId: ev.id }],
      personEventEdges: [edge],
      entities: [{ refKey: 'obj', name: '物品', entityKind: 'thing', existingEntityId: obj.id }],
    };
  });
  await service.observePerson('p', 'u');
  const ev = await service.createEvent({ title: event.title, sessionScope: 's', evidence: [] });
  const obj = await service.createEntity({ name: '物品', entityKind: 'thing', evidence: [] });
  await extract();
  expect(await service.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
});

it('已删除的人物是唯一端点时，迟到的提取不留下孤立的新事件', async () => {
  const { service, extract } = await setup(async () => {
    await service.removeNode('person', 'p:u');
    return { persons: [person], events: [event], personEventEdges: [edge] };
  });
  await service.observePerson('p', 'u');
  await extract();
  expect(await service.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
});

it.each(['查询事件', '读取人物'])('%s 时删除会话，建图任务停止后续写入', async stage => {
  const { service, store, extract, host } = await setup({
    persons: [person],
    events: [event],
    personEventEdges: [edge],
  });
  const cancel = () => host.events.use.emit('session:deleted', 's');
  if (stage === '查询事件') {
    vi.spyOn(service, 'findEventByTitle').mockImplementationOnce(async () => {
      await cancel();
      return undefined;
    });
  } else {
    vi.spyOn(store, 'getPerson').mockImplementationOnce(async () => {
      await cancel();
      return undefined;
    });
  }
  await extract();
  expect(await service.loadAll()).toMatchObject({
    persons: [],
    events: stage === '查询事件' ? [] : [{ title: event.title }],
    entities: [],
    edges: [],
  });
});

it('事件与人物写入之间清空全图，下一批不重放失效的窗口', async () => {
  const { service, store, extract, mem, line, emit, extractor, calls } = await setup(() =>
    calls.length === 1 ? { persons: [person], events: [event], personEventEdges: [edge] } : {},
  );
  const save = store.upsertEvent.bind(store);
  vi.spyOn(store, 'upsertEvent').mockImplementationOnce(async p => {
    await save(p);
    await store.clearAll(silentLogger());
  });
  await extract();
  for (const i of [3, 4]) {
    await mem.saveMessage('s', line(i));
    await emit(i);
  }
  await extractor.settled();
  expect((await service.loadAll()).persons).toEqual([]);
  expect(messageWindow(calls[1])).not.toContain('第1句');
});
