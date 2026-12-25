import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { estimateTextTokens, type LLMModel } from '../../packages/api-llm/src/index.js';
import type { BoundTools, RegisteredTool } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { inferEntityHierarchy } from '../../packages/plugin-user-relation/src/consolidate-llm.js';
import {
  type EntityEntityEdge,
  type EventEntityEdge,
  type EvidenceRef,
  type PersonEntityEdge,
  type PersonEventEdge,
  type PersonPersonEdge,
  RelationService,
  RelationStore,
} from '../../packages/plugin-user-relation/src/index.js';
import { startRenameWatcher } from '../../packages/plugin-user-relation/src/rename-watcher.js';
import { SCORE_EXPANSION_LIMIT } from '../../packages/plugin-user-relation/src/service.js';
import { edgeKey, eventKey, personKey, RELATION_NAMESPACE } from '../../packages/plugin-user-relation/src/store.js';
import { t } from '../../packages/plugin-user-relation/src/texts.js';
import { registerRelationTools } from '../../packages/plugin-user-relation/src/tools.js';
import type { RelationGraphSnapshot } from '../../packages/plugin-user-relation/src/types.js';
import {
  clamp01,
  clusterEntitiesByPairs,
  computeAdaptiveResolution,
  computeEdgeStats,
  computeEntityEmbeddingHash,
  computeEventEmbeddingHash,
  computePageRank,
  cosineSimilarity,
  edgeEndpoints,
  eventJaccard,
  foldRoleEdges,
  indexNodes,
  isEvidenceFullyCovered,
  mergeTwoEdges,
  normalizeName,
  normalizeRelationType,
  pickCanonicalByMergeScore,
  reinforceWeight,
  takenGraph,
  trimEvidence,
} from '../../packages/plugin-user-relation/src/utils.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { ev, makeService, makeStore } from '../fixtures/user-relation.js';
import { mulberry32, stream } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

type StubChat = (request: { messages: Array<{ content: unknown }> }) => Promise<{ content: string }>;
/** 整理用的模型替身：给文字时每次都回它，给函数时由它回 */
const stubLLM = (answer: string | StubChat) =>
  ref<LLMModel>([
    {
      instance: {
        id: 'stub',
        capabilities: ['chat'],
        chat: typeof answer === 'string' ? async () => ({ content: answer }) : answer,
      } as unknown as LLMModel,
      contextId: 'stub/consolidate',
    },
  ]);
const SAME_VERDICT = '{"verdict": "same", "reason": "同一对象"}';

describe('关系方向和层级', () => {
  async function people() {
    const { service, store } = await makeService();
    const a = await service.observePerson('p', 'a');
    const b = await service.observePerson('p', 'b');
    return { service, store, base: { fromPersonId: a.id, toPersonId: b.id, relationType: 'mentor', evidence: [ev()] } };
  }

  it('相同证据补全层级时不重复强化，未知层级不覆盖具体值', async () => {
    const { service, store, base } = await people();
    const first = await service.addPersonPersonEdge({ ...base, hierarchy: 'unknown' });
    await service.addPersonPersonEdge({ ...base, hierarchy: 'superior' });
    expect(await store.getEdge(first.id)).toEqual({ ...first, hierarchy: 'superior' });
    await service.addPersonPersonEdge({ ...base, hierarchy: 'unknown', evidence: [ev({ messageIds: ['m2'] })] });
    expect(await store.getEdge(first.id)).toMatchObject({ hierarchy: 'superior' });
  });

  async function endpoints(service: RelationService) {
    const [a, b] = await Promise.all(
      ['甲', '乙'].map(title => service.createEvent({ title, sessionScope: 'sess1', evidence: [ev()] })),
    );
    const [x, y] = await Promise.all(
      ['甲', '乙'].map(name => service.createEntity({ name, entityKind: 'thing', evidence: [ev()] })),
    );
    return { a, b, x, y };
  }

  it('同句仍是一组时节点与边也保存消息并集和提取时间，重见其中一条不加权', async () => {
    const { service, store } = await makeService();
    const person = await service.observePerson('p', 'a');
    const entity = await service.createEntity({ name: '春游', entityKind: 'topic', evidence: [] });
    const record = async (messageIds: string[], extractedAt: number) => {
      const evidence = [ev({ messageIds, extractedAt })];
      await service.reinforceEntity(entity.id, { evidence });
      return service.addPersonEntityEdge({
        fromPersonId: person.id,
        toEntityId: entity.id,
        role: 'mentioned',
        evidence,
      });
    };
    const first = await record(['m1'], 1);
    const seen = await store.getEntity(entity.id);
    await record(['m1', 'm2'], 2);
    expect((await store.getEdge(first.id))?.evidence).toEqual([ev({ messageIds: ['m1', 'm2'], extractedAt: 2 })]);
    await record(['m2'], 3);
    expect(await store.getEdge(first.id)).toMatchObject({
      evidence: [{ extractedAt: 3 }],
      weight: first.weight,
      lastReinforcedAt: first.lastReinforcedAt,
    });
    const evidence = [ev({ messageIds: ['m1', 'm2'], extractedAt: 3 })];
    expect(await store.getEntity(entity.id)).toEqual({ ...seen, evidence });
    const write = vi.spyOn(store, 'upsertEdge');
    await record(['m2'], 3);
    expect(write).not.toHaveBeenCalled();
  });

  it('分次写入的同句证据连通多组时，六类边都合并证据且不重复加权', async () => {
    const { service, store, base } = await people();
    const { a, b, x, y } = await endpoints(service);
    const observe = (messageIds: string[]) => {
      const evidence = [ev({ messageIds })];
      return Promise.all([
        service.addPersonPersonEdge({ ...base, evidence }),
        service.addPersonEventEdge({
          fromPersonId: base.fromPersonId,
          toEventId: a.id,
          role: 'participant',
          evidence,
        }),
        service.addPersonEntityEdge({ fromPersonId: base.fromPersonId, toEntityId: x.id, role: 'mentioned', evidence }),
        service.addEventEntityEdge({ fromEventId: a.id, toEntityId: x.id, relationType: 'about', evidence }),
        service.addEventEventEdge({ fromEventId: a.id, toEventId: b.id, relationType: 'related', evidence }),
        service.addEntityEntityEdge({ fromEntityId: x.id, toEntityId: y.id, relationType: 'related', evidence }),
      ]);
    };
    await observe(['m1']);
    const previous = await observe(['m2']);
    await observe(['m1', 'm2']);
    expect((await store.loadAll()).edges).toHaveLength(6);
    for (const edge of previous) {
      const stored = await store.getEdge(edge.id);
      expect(stored?.evidence).toHaveLength(1);
      expect(stored?.evidence[0].messageIds.toSorted()).toEqual(['m1', 'm2']);
      expect(stored?.weight).toBe(edge.weight);
      expect(stored?.lastReinforcedAt).toBe(edge.lastReinforcedAt);
    }
  });

  it('并入更强的角色时只补那条缺的说明与态度，已有的不换；证据收录过的不加权，各自保留的角色各记各的', async () => {
    const { service, store, base } = await people();
    const event = await service.createEvent({ title: '开黑', sessionScope: 's', evidence: [ev()] });
    const { fromPersonId, evidence } = base;
    const observe = (
      role: 'initiator' | 'participant' | 'target',
      more: { description?: string; sentiment?: 'positive' | 'negative'; evidence?: EvidenceRef[] },
    ) => service.addPersonEventEdge({ fromPersonId, toEventId: event.id, role, evidence, ...more });
    const first = await observe('initiator', {});
    await observe('participant', { sentiment: 'positive' });
    await observe('participant', { description: '<说明>' });
    await observe('participant', { description: '<别的>', sentiment: 'negative' });
    expect(await store.getEdge(first.id)).toEqual({ ...first, description: '<说明>', sentiment: 'positive' });
    // 各自保留的角色各记各的：同一句话在另一条上收录过，照样算这一条的新证据
    const seen = [ev({ messageIds: ['m2'], quote: '<另一句>' })];
    await observe('target', { evidence: seen });
    const again = await observe('initiator', { evidence: seen });
    expect([again.id, again.evidence.length, again.weight > first.weight]).toEqual([first.id, 2, true]);
  });

  it('收录过的证据又来一遍：事件、实体与边都不加权、不计提及、不重新计时，说明与态度照新的换；没有证据的照常算又提到一次', async () => {
    const { service, base } = await people();
    const evidence = [ev()];
    const event = { title: '开黑', sessionScope: 's', evidence };
    const entity = { name: '三角洲', entityKind: 'work', evidence } as const;
    const [a, x] = [await service.createEvent(event), await service.createEntity(entity)];
    const link = { fromPersonId: base.fromPersonId, evidence };
    const toEvent = { ...link, toEventId: a.id, role: 'initiator' } as const;
    const toEntity = { fromEventId: a.id, toEntityId: x.id, relationType: 'about', evidence };
    await service.addPersonEventEdge({ ...toEvent, description: '旧说明', sentiment: 'negative' });
    await service.addEventEntityEdge({ ...toEntity, description: '旧说明' });
    const before = await service.loadAll();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 });
    onTestFinished(() => void vi.useRealTimers());

    await service.createEvent({ ...event, summary: '新说明' });
    await service.reinforceEvent(a.id, { category: 'discussion', evidence });
    await service.createEntity({ ...entity, summary: '新说明' });
    await service.reinforceEntity(x.id, { aliases: ['新别名'], evidence });
    await service.addPersonEventEdge({ ...toEvent, description: '新说明', sentiment: 'positive' });
    // 并入发起人的参与者：发起人自己的说明与态度不换
    await service.addPersonEventEdge({ ...toEvent, role: 'participant', description: '参与', sentiment: 'neutral' });
    await service.addEventEntityEdge({ ...toEntity, description: '新说明' });
    const told = { summary: '新说明' };
    const patched = {
      events: [{ ...before.events[0], ...told, category: 'discussion' }],
      entities: [{ ...before.entities[0], ...told, aliases: ['新别名'] }],
      edges: before.edges.map(e => ({
        ...e,
        description: '新说明',
        ...(e.kind === 'person-event' ? { sentiment: 'positive' } : {}),
      })),
    };
    expect(await service.loadAll()).toEqual({ ...before, ...patched });

    await service.createEvent({ ...event, evidence: [] });
    await service.reinforceEntity(x.id, {});
    await service.addEventEntityEdge({ ...toEntity, evidence: [] });
    const after = await service.loadAll();
    const now = Date.now();
    expect(after.events).toMatchObject([{ weight: 0.8, mentionCount: 2, lastMentionedAt: now, lastReinforcedAt: now }]);
    expect(after.entities).toMatchObject([{ weight: 0.8, mentionCount: 2, lastMentionedAt: now }]);
    const [strong, was] = [after, before].map(g => g.edges.find(e => e.kind === 'event-entity')!.weight);
    expect(strong).toBeGreaterThan(was);
  });

  it('未填过层级时记录显式的 unknown，未填也不会抹掉已有层级', async () => {
    const { service, base } = await people();
    await service.addPersonPersonEdge(base);
    const next = await service.addPersonPersonEdge({
      ...base,
      hierarchy: 'unknown',
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(next.hierarchy).toBe('unknown');
    expect((await service.addPersonPersonEdge(base)).hierarchy).toBe('unknown');
  });

  it.each([
    ['subordinate', 'superior'],
    ['superior', 'subordinate'],
    ['peer', 'peer'],
  ] as const)('反向描述对称关系的 %s 按存储方向写作 %s', async (hierarchy, expected) => {
    const { service, store, base } = await people();
    const first = await service.addPersonPersonEdge({ ...base, directed: false, hierarchy: 'superior' });
    const next = await service.addPersonPersonEdge({
      ...base,
      directed: false,
      fromPersonId: base.toPersonId,
      toPersonId: base.fromPersonId,
      hierarchy,
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(next.id).toBe(first.id);
    expect(await store.getEdge(first.id)).toMatchObject({
      fromPersonId: base.fromPersonId,
      toPersonId: base.toPersonId,
      hierarchy: expected,
    });
  });

  it('账号含竖线时，端点不同的人际关系仍分开保存', async () => {
    const { service, store, base } = await people();
    const a = await service.observePerson('p', 'a|p:c');
    const b = await service.observePerson('p', 'c|p:b');
    await service.addPersonPersonEdge({ ...base, fromPersonId: a.id });
    await service.addPersonPersonEdge({ ...base, toPersonId: b.id });
    expect((await store.loadAll()).edges).toHaveLength(2);
  });

  it.each([true, false])('人物、事件和实体各自区分有向和对称关系，首条有向为 %s', async first => {
    const { service, store, base } = await people();
    const { a, b, x, y } = await endpoints(service);
    for (const directed of [first, !first]) {
      await service.addPersonPersonEdge({ ...base, directed });
      await service.addEventEventEdge({ fromEventId: a.id, toEventId: b.id, relationType: 'related', directed });
      await service.addEntityEntityEdge({ fromEntityId: x.id, toEntityId: y.id, relationType: 'related', directed });
    }
    expect((await store.loadAll()).edges).toHaveLength(6);
    const degree = service.computeDirectionalDegree(x.id, { graph: await service.loadAll() });
    expect(degree?.outByType.related.top).toMatchObject([{ kind: 'entity', otherId: y.id, otherName: y.name }]);
    for (const directed of [true, false]) {
      const found = await Promise.all([
        service.findPersonPersonEdge(base.toPersonId, base.fromPersonId, 'mentor', directed),
        service.findEventEventEdge(b.id, a.id, 'related', directed),
        service.findEntityEntityEdge(y.id, x.id, 'related', directed),
      ]);
      expect(found.map(Boolean)).toEqual([!directed, !directed, !directed]);
    }
  });

  it('描述保留第四十个码点，只有超长时才加省略号', async () => {
    const { service, store, base } = await people();
    const text = `${'甲'.repeat(39)}𠮷`;
    for (const tail of ['', '尾']) {
      const edge = await service.addPersonPersonEdge({ ...base, description: text + tail });
      expect((await store.getEdge(edge.id))?.description).toBe(tail ? `${text}…` : text);
    }
  });
});

it('实体已有二十个别名时合并保留被并名称，强化后仍可按它检索', async () => {
  const { service } = await makeService();
  const expected = Array.from({ length: 20 }, (_, i) => `称呼${i}`);
  const aliases = ['本-名', ' _ ', ' 称呼0 ', ...expected];
  const entity = await service.createEntity({ name: '本名', aliases, entityKind: 'thing', evidence: [ev()] });
  expect(entity.aliases).toEqual(expected);
  const other = await service.createEntity({ name: '旧名', entityKind: 'thing', evidence: [ev()] });
  await service.mergeAlias({ aliasId: other.id, canonicalId: entity.id, kind: 'entity' });
  const search = async () => service.searchEntities({ keyword: '旧名', graph: await service.loadAll() });
  const [merged] = await search();
  expect(merged.aliases).toEqual([...entity.aliases!.slice(0, 19), other.name]);
  await service.reinforceEntity(entity.id, { evidence: [ev({ messageIds: ['m2'] })] });
  expect(await search()).toMatchObject([{ id: entity.id, aliases: merged.aliases }]);
});

it('实体改名只去掉空格、标点时，原名仍搜得到，强化之后也一样；只给标点不算命中', async () => {
  const { service } = await makeService();
  const { id } = await service.createEntity({ name: 'New York', entityKind: 'place', evidence: [ev()] });
  const search = async (keyword: string) =>
    service.searchEntities({ keyword, graph: await service.loadAll() }).map(e => e.id);
  await service.renameNode({ kind: 'entity', id, newName: 'NewYork' });
  expect(await search('New York')).toEqual([id]);
  await service.reinforceEntity(id, { evidence: [ev({ messageIds: ['m2'] })] });
  expect(await search('new-york')).toEqual([id]);
  expect(await search('--')).toEqual([]);
  await service.renameNode({ kind: 'entity', id, newName: '纽约' });
  await service.renameNode({ kind: 'entity', id, newName: '大苹果' });
  expect(await search('「纽 约」')).toEqual([id]);
});

describe('plugin-user-relation: key encoding', () => {
  it('encodes person/event/edge keys with type prefixes', () => {
    expect(personKey('onebot', '123')).toBe('person:onebot:123');
    expect(eventKey('uuid-1')).toBe('event:uuid-1');
    expect(edgeKey('uuid-2')).toBe('edge:uuid-2');
    expect(RELATION_NAMESPACE).toBe('user-relation');
  });
});

describe('plugin-user-relation: person CRUD', () => {
  it('observePerson creates then updates lastSeenAt', async () => {
    const { service } = await makeService();
    const a = await service.observePerson('onebot', 'u1', 'Alice');
    expect(a.id).toBe('onebot:u1');
    expect(a.displayName).toBe('Alice');
    expect(a.firstSeenAt).toBeGreaterThan(0);

    await new Promise(r => setTimeout(r, 2));
    const b = await service.observePerson('onebot', 'u1');
    expect(b.id).toBe('onebot:u1');
    expect(b.firstSeenAt).toBe(a.firstSeenAt);
    expect(b.lastSeenAt).toBeGreaterThanOrEqual(a.lastSeenAt);
    expect(b.displayName).toBe('Alice'); // 不传 displayName 时保留旧值
  });
});

describe('plugin-user-relation: syncDisplayName (platform rename)', () => {
  /** 给这个服务接上改名同步（各自一条新总线，像插件一次新的激活），交回发一条 onebot:u1 的归档事件、等同步落定的函数 */
  function watchRenames(service: RelationService) {
    const app = new App({ logger: silentLogger() });
    onTestFinished(() => app.stop());
    provideEvents(app);
    const bus = app.bind({ events }).events.use;
    startRenameWatcher({ events: bus, logger: silentLogger() }, service);
    return async (timestamp: number, nickname: string) => {
      const metadata = { userId: 'u1', platform: 'onebot', nickname };
      await bus.emit('inbound:message:archived', {
        sessionId: 's',
        incoming: metadata,
        archivedMessage: { timestamp, role: 'user', content: '发言', metadata },
      } as never);
      await service.settled();
    };
  }
  const nameOf = async (service: RelationService) => (await service.loadAll()).persons[0].displayName;

  it('昵称变了改名，记下这句的归档时间，刷新 lastSeenAt，不动提及计数；归档时间相同的照常改名', async () => {
    const { service, store } = await makeService();
    const a = await service.observePerson('onebot', 'u1', 'Alice');
    expect(a.mentionCount).toBe(0);

    await new Promise(r => setTimeout(r, 2));
    await service.syncDisplayName('onebot', 'u1', 'Alicia', 5);

    const after = await store.getPerson('onebot', 'u1');
    expect(after?.displayName).toBe('Alicia');
    expect(after?.nicknameSeenAt).toBe(5);
    expect(after?.mentionCount).toBe(0); // 未递增
    expect(after?.firstSeenAt).toBe(a.firstSeenAt); // 保留
    expect(after?.lastSeenAt).toBeGreaterThanOrEqual(a.lastSeenAt);
    await service.syncDisplayName('onebot', 'u1', 'Alicia2', 5);
    expect((await store.getPerson('onebot', 'u1'))?.displayName).toBe('Alicia2');
  });

  it('昵称没变：不算改名，只记下更新的归档时间，lastSeenAt 不动；相同与更早的时间不写', async () => {
    const { service, store } = await makeService();
    // 时钟在两次调用之间走 1 秒：lastSeenAt 若被刷新就看得出来
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const a = await service.observePerson('onebot', 'u1', 'Alice');
    vi.setSystemTime(t0 + 1000);
    await service.syncDisplayName('onebot', 'u1', 'Alice', 5);
    expect(await store.getPerson('onebot', 'u1')).toEqual({ ...a, nicknameSeenAt: 5 });
    const upsert = vi.spyOn(store, 'upsertPerson');
    for (const at of [5, 4]) await service.syncDisplayName('onebot', 'u1', 'Alice', at);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('附件识别让旧消息晚于新消息归档：旧消息里的昵称不盖掉新昵称', async () => {
    const { service } = await makeService();
    const archive = watchRenames(service);
    await service.observePerson('onebot', 'u1', '原名');
    await archive(2, '新昵称');
    await archive(1, '原名');
    expect(await nameOf(service)).toBe('新昵称');
    await archive(3, '又改了');
    expect(await nameOf(service)).toBe('又改了');
  });

  it('提取在一句话到达与它晚归档之间跑过（刷新了 lastSeenAt）：这句带的新昵称照样同步', async () => {
    const { service } = await makeService();
    const archive = watchRenames(service);
    await service.observePerson('onebot', 'u1', '原名');
    const arrivedAt = Date.now() - 1000;
    await service.observePerson('onebot', 'u1');
    await archive(arrivedAt, '新名');
    expect(await nameOf(service)).toBe('新名');
  });

  it('较新的一句昵称没变，之后晚归档的更早一句带别的昵称：不改', async () => {
    const { service } = await makeService();
    const archive = watchRenames(service);
    await service.observePerson('onebot', 'u1', 'A');
    const now = Date.now();
    await archive(now + 2000, 'A');
    await archive(now + 1000, 'B');
    expect(await nameOf(service)).toBe('A');
  });

  it('看过的最新一句记在人物节点上：本插件重新激活之后，晚归档的更早一句照样不盖新昵称', async () => {
    const { service, store } = await makeService();
    await service.observePerson('onebot', 'u1', '原名');
    await watchRenames(service)(2, '新昵称');
    const again = new RelationService(store, silentLogger());
    await watchRenames(again)(1, '原名');
    expect(await nameOf(again)).toBe('新昵称');
  });

  it('does not create a new person if missing (avoid lurker ghosts)', async () => {
    const { service, store } = await makeService();
    await service.syncDisplayName('onebot', 'u-never-seen', 'Ghost', 5);
    const got = await store.getPerson('onebot', 'u-never-seen');
    expect(got).toBeUndefined();
  });
});

describe('plugin-user-relation: event lifecycle', () => {
  it('createEvent + reinforceEvent merges evidence and updates fields', async () => {
    const { service } = await makeService();
    const e1 = await service.createEvent({
      title: '讨论 BWS 直播',
      summary: '群友讨论某次直播表现',
      category: 'discussion',
      sessionScope: 'sess1',
      evidence: [ev({ messageIds: ['m1'] })],
    });
    expect(e1.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(e1.evidence).toHaveLength(1);

    const e2 = await service.reinforceEvent(e1.id, {
      summary: '更新后的摘要',
      evidence: [ev({ messageIds: ['m2'], extractedAt: e1.firstSeenAt + 100 })],
    });
    expect(e2).toBeDefined();
    expect(e2!.summary).toBe('更新后的摘要');
    expect(e2!.title).toBe('讨论 BWS 直播'); // 未传 title 时保留
    expect(e2!.evidence).toHaveLength(2);
    expect(e2!.lastReinforcedAt).toBeGreaterThanOrEqual(e1.lastReinforcedAt);
  });

  it('reinforceEvent returns undefined for unknown event', async () => {
    const { service } = await makeService();
    const result = await service.reinforceEvent('nonexistent', {});
    expect(result).toBeUndefined();
  });
});

describe('plugin-user-relation: person-event edges', () => {
  it('idempotently adds and reinforces same (person, event, role)', async () => {
    const { service } = await makeService();
    const event = await service.createEvent({ title: 'foo', sessionScope: 'sess1', evidence: [ev()] });
    const e1 = await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'participant',
      weight: 0.5,
      evidence: [ev({ messageIds: ['m1'] })],
    });
    const e2 = await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'participant',
      weight: 0.2,
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(e2.id).toBe(e1.id); // 同一条边被强化
    expect(e2.weight).toBeGreaterThan(e1.weight); // weight 应被强化
    expect(e2.evidence).toHaveLength(2);

    // 同人同事件但更强 role (target rank=3 < participant rank=4) → 合并到原边，role 保持 participant
    const eWeakerRole = await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'witness', // 比 participant 弱
    });
    expect(eWeakerRole.id).toBe(e1.id);
    expect(eWeakerRole.role).toBe('participant'); // 保留最强 role

    // 更强 role (initiator rank=5 > participant rank=4) → 升级
    const eStrongerRole = await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'initiator',
    });
    expect(eStrongerRole.id).toBe(e1.id);
    expect(eStrongerRole.role).toBe('initiator'); // 升级到 initiator
  });
});

describe('plugin-user-relation: 人与事件、人与实体的角色边在建边、整理与合并之后守住建边规则', () => {
  const P = 'onebot:u1';
  const Q = 'onebot:u2';
  /** 每条消息一条证据 */
  const evs = (...messageIds: string[]) => messageIds.map(m => ev({ messageIds: [m], quote: `q-${m}` }));
  /** 库里 personId 对 nodeId 的角色边，写成「角色:证据里的消息」，按字典序排 */
  async function links(store: RelationStore, personId: string, nodeId: string): Promise<string[]> {
    return (await store.loadAll()).edges
      .filter((e): e is PersonEventEdge | PersonEntityEdge => e.kind === 'person-event' || e.kind === 'person-entity')
      .filter(e => edgeEndpoints(e).join('|') === `${personId}|${nodeId}`)
      .map(
        e =>
          `${e.role}:${e.evidence
            .flatMap(x => x.messageIds)
            .sort()
            .join(',')}`,
      )
      .sort();
  }
  /** 绕过建边直接落库的一条人与事件的角色边：旧版本留下的、不守规则的数据 */
  const legacyEventEdge = (personId: string, eventId: string, role: PersonEventEdge['role'], ...ids: string[]) =>
    ({
      id: globalThis.crypto.randomUUID(),
      kind: 'person-event',
      fromPersonId: personId,
      toEventId: eventId,
      role,
      weight: 0.4,
      firstSeenAt: 1,
      lastReinforcedAt: 1,
      evidence: evs(...ids),
    }) satisfies PersonEventEdge;

  it('建边：升到更强的角色、证据已记过时，那条边改了角色仍留在库里', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const first = await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: event.id,
      role: 'participant',
      evidence: evs('m1'),
    });
    const folds = vi.spyOn(store, 'foldEdges');
    const upgraded = await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: event.id,
      role: 'initiator',
      evidence: evs('m1'),
    });
    expect(upgraded).toMatchObject({ id: first.id, role: 'initiator' });
    expect(await links(store, P, event.id)).toEqual(['initiator:m1']);
    expect(folds.mock.calls).toEqual([[[upgraded], []]]);
  });

  it('建边：同一人对同一实体写入更弱的角色，并进已有的最强那条', async () => {
    const { service, store } = await makeService();
    const entity = await service.createEntity({ name: '<占位实体>', entityKind: 'work', evidence: [] });
    const strong = await service.addPersonEntityEdge({
      fromPersonId: P,
      toEntityId: entity.id,
      role: 'enthusiast',
      evidence: evs('m1'),
    });
    const weak = await service.addPersonEntityEdge({
      fromPersonId: P,
      toEntityId: entity.id,
      role: 'mentioned',
      evidence: evs('m2'),
    });
    expect(weak).toMatchObject({ id: strong.id, role: 'enthusiast' });
    expect(await links(store, P, entity.id)).toEqual(['enthusiast:m1,m2']);
  });

  it('建边时证据相同仍能更新说明或态度，未提供的字段保留原值', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const entity = await service.createEntity({ name: '<占位实体>', entityKind: 'work', evidence: [] });
    const base = { fromPersonId: P, toEventId: event.id, role: 'participant' as const, evidence: evs('m1') };
    await service.addPersonEventEdge(base);
    await service.addPersonEventEdge({ ...base, description: '<占位说明>' });
    const felt = await service.addPersonEventEdge({ ...base, sentiment: 'negative' });
    const entityBase = { fromPersonId: P, toEntityId: entity.id, role: 'mentioned' as const, evidence: evs('m2') };
    await service.addPersonEntityEdge({ ...entityBase, sentiment: 'positive' });
    const described = await service.addPersonEntityEdge({ ...entityBase, description: '<占位说明>' });
    expect(await store.getEdge(felt.id)).toMatchObject({ description: '<占位说明>', sentiment: 'negative' });
    expect(await store.getEdge(described.id)).toMatchObject({ description: '<占位说明>', sentiment: 'positive' });
  });

  it('建边：证据已记过的重复写入不动库', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const entity = await service.createEntity({ name: '<占位实体>', entityKind: 'work', evidence: [] });
    const eventEdge = { fromPersonId: P, toEventId: event.id, role: 'participant' as const, evidence: evs('m1') };
    const entityEdge = { fromPersonId: P, toEntityId: entity.id, role: 'mentioned' as const, evidence: evs('m2') };
    await service.addPersonEventEdge(eventEdge);
    await service.addPersonEntityEdge(entityEdge);
    const upserts = vi.spyOn(store, 'upsertEdge');
    const deletes = vi.spyOn(store, 'deleteEdge');
    await service.addPersonEventEdge(eventEdge);
    await service.addPersonEntityEdge(entityEdge);
    expect([upserts.mock.calls.length, deletes.mock.calls.length]).toEqual([0, 0]);
    expect(await links(store, P, event.id)).toEqual(['participant:m1']);
    expect(await links(store, P, entity.id)).toEqual(['mentioned:m2']);
  });

  it('建边：库里已有不守规则的几条时，写入别的角色顺带按规则并好，被并的证据不丢', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    await store.upsertEdge(legacyEventEdge(P, event.id, 'initiator', 'm1'));
    await store.upsertEdge(legacyEventEdge(P, event.id, 'participant', 'm2'));
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: event.id, role: 'reporter', evidence: evs('m3') });
    expect(await links(store, P, event.id)).toEqual(['initiator:m1,m2', 'reporter:m3']);
  });

  it('整理：可以并存的 participant 与 reporter 两条都留着、证据各在各的，不计入整理数', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const other = await service.createEvent({ title: '<占位事件乙>', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: other.id,
      role: 'participant',
      evidence: evs('m3'),
    });
    await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: event.id,
      role: 'participant',
      evidence: evs('m1'),
    });
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: event.id, role: 'reporter', evidence: evs('m2') });
    const r = await service.consolidate({});
    expect(await links(store, P, event.id)).toEqual(['participant:m1', 'reporter:m2']);
    expect(await links(store, P, other.id)).toEqual(['participant:m3']);
    expect(r.eventEdgesNormalized).toBe(0);
  });

  it('整理：不守规则的旧数据按建边规则并好，被并的证据转给并入它的那条，每组计一次', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const entity = await service.createEntity({ name: '<占位实体>', entityKind: 'work', evidence: [] });
    const R = 'onebot:u3';
    const S = 'onebot:u4';
    await store.upsertEdge(legacyEventEdge(P, event.id, 'initiator', 'm1'));
    await store.upsertEdge(legacyEventEdge(P, event.id, 'participant', 'm2', 'm3'));
    await store.upsertEdge(legacyEventEdge(Q, event.id, 'witness', 'm4'));
    await store.upsertEdge(legacyEventEdge(Q, event.id, 'target', 'm5'));
    await store.upsertEdge(legacyEventEdge(R, event.id, 'participant', 'm6'));
    await store.upsertEdge(legacyEventEdge(R, event.id, 'participant', 'm7'));
    for (const [role, id] of [
      ['mentioned', 'm8'],
      ['enthusiast', 'm9'],
    ] as const) {
      await store.upsertEdge({
        id: globalThis.crypto.randomUUID(),
        kind: 'person-entity',
        fromPersonId: S,
        toEntityId: entity.id,
        role,
        weight: 0.4,
        firstSeenAt: 1,
        lastReinforcedAt: 1,
        evidence: evs(id),
      });
    }
    const r = await service.consolidate({});
    expect(await links(store, P, event.id)).toEqual(['initiator:m1,m2,m3']);
    expect(await links(store, Q, event.id)).toEqual(['target:m4,m5']);
    expect(await links(store, R, event.id)).toEqual(['participant:m6,m7']);
    expect(await links(store, S, entity.id)).toEqual(['enthusiast:m8,m9']);
    expect(r.eventEdgesNormalized).toBe(4);
  });

  it('合并事件：同一人的 initiator 与 participant 并成 initiator，participant 的证据在 initiator 上；可以并存的 target 留着', async () => {
    const { service, store } = await makeService();
    const kept = await service.createEvent({ title: '<占位事件甲>', sessionScope: 'sess1', evidence: [ev()] });
    const gone = await service.createEvent({ title: '<占位事件乙>', sessionScope: 'sess1', evidence: [ev()] });
    const other = await service.createEvent({ title: '<占位事件丙>', sessionScope: 'sess1', evidence: [ev()] });
    const R = 'onebot:u3';
    // P：留下的一方上是 initiator，并进来的是 participant 与 target，别的事件上的边不动；Q 反过来，并进来的是 initiator；
    // R 两边都是 participant
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: kept.id, role: 'initiator', evidence: evs('m1') });
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: gone.id, role: 'participant', evidence: evs('m2') });
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: gone.id, role: 'target', evidence: evs('m3') });
    await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: other.id,
      role: 'participant',
      evidence: evs('m6'),
    });
    await service.addPersonEventEdge({ fromPersonId: Q, toEventId: kept.id, role: 'participant', evidence: evs('m4') });
    const qInitiator = await service.addPersonEventEdge({
      fromPersonId: Q,
      toEventId: gone.id,
      role: 'initiator',
      evidence: evs('m5'),
    });
    const rKept = await service.addPersonEventEdge({
      fromPersonId: R,
      toEventId: kept.id,
      role: 'participant',
      evidence: evs('m7'),
    });
    await service.addPersonEventEdge({ fromPersonId: R, toEventId: gone.id, role: 'participant', evidence: evs('m8') });
    const r = await service.mergeAlias({ aliasId: gone.id, canonicalId: kept.id, kind: 'event' });
    expect(await links(store, P, kept.id)).toEqual(['initiator:m1,m2', 'target:m3']);
    expect(await links(store, P, other.id)).toEqual(['participant:m6']);
    expect(await links(store, Q, kept.id)).toEqual(['initiator:m4,m5']);
    expect(await links(store, R, kept.id)).toEqual(['participant:m7,m8']);
    // 留下的是本来就是并到的角色的那条：Q 的是并进来的 initiator；同角色的两条留留下的一方上那条
    expect((await store.loadAll()).edges.map(e => e.id)).toEqual(expect.arrayContaining([qInitiator.id, rKept.id]));
    // 改指后留着的：P 的 target、Q 的 initiator；并掉的：P、R 并进来的 participant，Q 原有的 participant
    expect(r).toMatchObject({ edgesRewritten: 2, edgesMerged: 3 });
  });

  it.each([
    'event',
    'entity',
  ] as const)('合并（%s）：同一事件对同一实体的几条关系折成最强的一条，证据都并进来，权重取最大', async kind => {
    const { service, store } = await makeService();
    const event = (title: string) => service.createEvent({ title, sessionScope: 'sess1', evidence: [ev()] });
    const entity = (name: string) => service.createEntity({ name, entityKind: 'thing', evidence: [ev()] });
    const create = kind === 'event' ? event : entity;
    const [kept, gone] = [await create('<占位甲>'), await create('<占位乙>')];
    const relate = (id: string, other: string, relationType: string, weight: number, messageId: string) =>
      service.addEventEntityEdge({
        ...(kind === 'event' ? { fromEventId: id, toEntityId: other } : { fromEventId: other, toEntityId: id }),
        relationType,
        weight,
        evidence: evs(messageId),
      });
    const others = [];
    for (const name of ['<占位丙>', '<占位丁>', '<占位戊>', '<占位己>'])
      others.push((await (kind === 'event' ? entity : event)(name)).id);
    // 丙：留下的一方上是 about，并进来的是 part-of；丁反过来，并进来的是 about；戊只有并进来的一条；己两边都是 about
    await relate(kept.id, others[0], 'about', 0.7, 'm1');
    const partOf = await relate(gone.id, others[0], 'part-of', 0.4, 'm2');
    const stays = await relate(kept.id, others[1], 'part-of', 0.8, 'm3');
    await relate(gone.id, others[1], 'about', 0.2, 'm3');
    const only = await relate(gone.id, others[2], 'uses', 0.3, 'm5');
    const same = await relate(kept.id, others[3], 'about', 0.5, 'm6');
    await relate(gone.id, others[3], 'about', 0.5, 'm7');
    // 与合并的两方无关的，留给整理
    const apart = (await create('<占位庚>')).id;
    for (const relationType of ['about', 'uses']) await relate(apart, others[0], relationType, 0.3, 'm8');
    const r = await service.mergeAlias({ aliasId: gone.id, canonicalId: kept.id, kind });
    const { edges } = await store.loadAll();
    expect(edges.filter(e => edgeEndpoints(e).includes(apart))).toHaveLength(2);
    const left = edges
      .filter(e => !edgeEndpoints(e).includes(apart))
      .map(e => ({
        id: e.id,
        relationType: 'relationType' in e && e.relationType,
        weight: e.weight,
        messages: e.evidence.flatMap(item => item.messageIds).sort(),
      }));
    expect(left).toHaveLength(4);
    expect(left).toEqual(
      expect.arrayContaining([
        { id: partOf.id, relationType: 'part-of', weight: 0.7, messages: ['m1', 'm2'] },
        { id: stays.id, relationType: 'part-of', weight: 0.8, messages: ['m3'] },
        { id: only.id, relationType: 'uses', weight: 0.3, messages: ['m5'] },
        { id: same.id, relationType: 'about', weight: 0.75, messages: ['m6', 'm7'] },
      ]),
    );
    // 改指后留着的：丙的 part-of、戊的 uses；并掉的：丙原有的 about，丁、己并进来的 about
    expect(r).toMatchObject({ edgesRewritten: 2, edgesMerged: 3 });
  });

  it('整理：同一事件对同一实体一样强的几条关系留权重大的，与存的先后无关；按组计数，折过的重新起算衰减', async () => {
    const { service, store } = await makeService();
    const entity = await service.createEntity({ name: '莫干山', entityKind: 'place', evidence: [ev()] });
    const at = { firstSeenAt: 1, lastReinforcedAt: 1, evidence: [], directed: true, kind: 'event-entity' } as const;
    // 每件事上按存的先后列出几条关系的权重；最后一件只有一条，不用折
    for (const [i, weights] of [[0.3, 0.8], [0.8, 0.3], [0.2, 0.8, 0.4], [0.8]].entries()) {
      const { id } = await service.createEvent({ title: `<占位事件${i}>`, sessionScope: 'sess1', evidence: [ev()] });
      const ends = { fromEventId: id, toEntityId: entity.id };
      for (const [n, weight] of weights.entries())
        await store.upsertEdge({
          ...at,
          ...ends,
          id: `g${i}${n}`,
          relationType: `<占位关系${n}>`,
          weight,
          decayBase: 0.9,
          evidence: evs(`m${n}`),
        });
    }
    const start = Date.now();
    expect(await service.consolidate()).toMatchObject({ eventEdgesNormalized: 3 });
    const edges = (await store.loadAll()).edges.toSorted((a, b) => a.id.localeCompare(b.id));
    expect(edges.map(({ id, weight }) => [id, weight])).toEqual([
      ['g01', 0.8],
      ['g10', 0.8],
      ['g21', 0.8],
      ['g30', 0.8],
    ]);
    for (const e of edges.slice(0, 3)) {
      expect(e.decayBase).toBeUndefined();
      expect(e.lastReinforcedAt).toBeGreaterThanOrEqual(start);
    }
    expect(edges[3]).toMatchObject({ decayBase: 0.9, lastReinforcedAt: 1 });
  });

  it('合并：同一事件对同一实体一样强、一样重的几条关系留 id 靠前的，与哪条是改指过来的无关', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    for (const [n, [onKept, onGone]] of [
      ['a1', 'a2'],
      ['b2', 'b1'],
    ].entries()) {
      const [kept, gone] = [`kept${n}`, `gone${n}`];
      for (const [nodeId, edgeId, relationType] of [
        [kept, onKept, 'uses'],
        [gone, onGone, 'at'],
      ]) {
        const at = { firstSeenAt: 1, lastReinforcedAt: 1, weight: 0.5, evidence: [] };
        const node = { ...at, lastMentionedAt: 1, mentionCount: 1, name: nodeId, entityKind: 'thing' as const };
        await store.upsertEntity({ ...node, id: nodeId });
        const ends = { fromEventId: event.id, toEntityId: nodeId, directed: true };
        await store.upsertEdge({ ...at, ...ends, id: edgeId, kind: 'event-entity', relationType });
      }
      await service.mergeAlias({ aliasId: gone, canonicalId: kept, kind: 'entity' });
    }
    expect((await store.loadAll()).edges.map(e => e.id)).toEqual(['a1', 'b1']);
  });

  it('合并：两个实体对同一事件都有两条同一关系的旧边，一起折成一条，证据都在', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const at = { firstSeenAt: 1, lastReinforcedAt: 1, weight: 0.5 };
    for (const id of ['kept', 'gone'])
      await store.upsertEntity({
        ...at,
        id,
        name: id,
        entityKind: 'thing',
        evidence: [],
        lastMentionedAt: 1,
        mentionCount: 1,
      });
    for (const [id, toEntityId, relationType] of [
      ['e1', 'kept', 'at'],
      ['e2', 'kept', 'at'],
      ['e3', 'gone', 'related'],
      ['e4', 'gone', 'at'],
      ['e5', 'gone', 'at'],
    ]) {
      const ends = { kind: 'event-entity', fromEventId: event.id, toEntityId, relationType, directed: true } as const;
      await store.upsertEdge({ ...at, ...ends, id, evidence: evs(id) });
    }
    await service.mergeAlias({ aliasId: 'gone', canonicalId: 'kept', kind: 'entity' });
    const { edges } = await store.loadAll();
    expect(edges.map(e => [e.id, e.evidence.flatMap(x => x.messageIds).sort()])).toEqual([
      ['e3', ['e1', 'e2', 'e3', 'e4', 'e5']],
    ]);
  });

  it('折叠时只写变了的：没并进新东西的那条原样留着，不重新起算衰减', async () => {
    const { service, store } = await makeService();
    const event = await service.createEvent({ title: '<占位事件>', sessionScope: 'sess1', evidence: [ev()] });
    const entity = await service.createEntity({ name: '莫干山', entityKind: 'place', evidence: [ev()] });
    const folds = vi.spyOn(store, 'foldEdges');
    const written = () => folds.mock.calls.flatMap(([kept]) => kept);
    const seen = { fromPersonId: P, toEventId: event.id, role: 'participant' as const, evidence: evs('m1') };
    const first = await service.addPersonEventEdge(seen);
    await service.addPersonEventEdge(seen);
    expect(written()).toEqual([first]);

    folds.mockClear();
    const target = legacyEventEdge(Q, event.id, 'target', 'm2');
    await store.upsertEdge(target);
    for (const role of ['initiator', 'participant'] as const)
      await store.upsertEdge(legacyEventEdge(Q, event.id, role, 'm3'));
    const at = { firstSeenAt: 1, lastReinforcedAt: 1, decayBase: 0.9, evidence: evs('m4') };
    const ends = { kind: 'event-entity', fromEventId: event.id, toEntityId: entity.id, directed: true } as const;
    const strong: EventEntityEdge = { ...at, ...ends, id: 'strong', relationType: 'part-of', weight: 0.8 };
    await store.upsertEdge(strong);
    await store.upsertEdge({ ...strong, id: 'weak', relationType: 'about', weight: 0.3 });
    expect(await service.consolidate()).toMatchObject({ eventEdgesNormalized: 2 });
    expect(written()).toMatchObject([{ role: 'initiator' }]);
    expect((await store.loadAll()).edges).toEqual(expect.arrayContaining([target, strong]));
  });

  it('整理：合并重复事件之后，同一事件对同一实体只留一条关系，不用等下一次整理', async () => {
    const { service, store } = await makeService();
    const entity = await service.createEntity({ name: '莫干山', entityKind: 'place', evidence: [ev()] });
    for (const [title, relationType] of [
      ['周末爬山', 'about'],
      ['周末去爬山', 'part-of'],
    ]) {
      const { id } = await service.createEvent({ title, sessionScope: 'sess1', evidence: [ev()] });
      await service.addEventEntityEdge({ fromEventId: id, toEntityId: entity.id, relationType });
    }
    const chat = async () => ({ content: '{"isSame":true}' });
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    expect(await service.consolidate({ autoLink: true, llm })).toMatchObject({ eventDuplicatesMerged: 1 });
    expect((await store.loadAll()).edges).toMatchObject([{ relationType: 'part-of' }]);
  });

  it('合并事件：witness 并入同一人在合并后的事件上别的角色；留下的那条的态度照旧，没有时带上被并的那条的', async () => {
    const { service, store } = await makeService();
    const kept = await service.createEvent({ title: '<占位事件甲>', sessionScope: 'sess1', evidence: [ev()] });
    const gone = await service.createEvent({ title: '<占位事件乙>', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: kept.id,
      role: 'witness',
      sentiment: 'negative',
      evidence: evs('m1'),
    });
    const p = await service.addPersonEventEdge({
      fromPersonId: P,
      toEventId: gone.id,
      role: 'reporter',
      sentiment: 'positive',
      evidence: evs('m2'),
    });
    const q = await service.addPersonEventEdge({
      fromPersonId: Q,
      toEventId: kept.id,
      role: 'participant',
      evidence: evs('m3'),
    });
    await service.addPersonEventEdge({
      fromPersonId: Q,
      toEventId: gone.id,
      role: 'witness',
      sentiment: 'negative',
      evidence: evs('m4'),
    });
    await service.mergeAlias({ aliasId: gone.id, canonicalId: kept.id, kind: 'event' });
    expect(await links(store, P, kept.id)).toEqual(['reporter:m1,m2']);
    expect(await links(store, Q, kept.id)).toEqual(['participant:m3,m4']);
    expect(await store.getEdge(p.id)).toMatchObject({ sentiment: 'positive' });
    expect(await store.getEdge(q.id)).toMatchObject({ sentiment: 'negative' });
  });

  it('合并实体：同一人对合并后的实体只留最强的角色，证据不丢', async () => {
    const { service, store } = await makeService();
    const kept = await service.createEntity({ name: '<占位实体甲>', entityKind: 'work', evidence: [] });
    const gone = await service.createEntity({ name: '<占位实体乙>', entityKind: 'work', evidence: [] });
    await service.addPersonEntityEdge({ fromPersonId: P, toEntityId: kept.id, role: 'mentioned', evidence: evs('m1') });
    await service.addPersonEntityEdge({
      fromPersonId: P,
      toEntityId: gone.id,
      role: 'enthusiast',
      evidence: evs('m2'),
    });
    await service.mergeAlias({ aliasId: gone.id, canonicalId: kept.id, kind: 'entity' });
    expect(await links(store, P, kept.id)).toEqual(['enthusiast:m1,m2']);
  });

  it('整理里合并的重复事件：同一次整理之后角色边就守规则', async () => {
    const { service, store } = await makeService();
    const a = await service.createEvent({ title: '讨论夏天炎热', sessionScope: 'global', evidence: [ev()] });
    const b = await service.createEvent({ title: '讨论夏天很热', sessionScope: 'global', evidence: [ev()] });
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: a.id, role: 'initiator', evidence: evs('m1') });
    await service.addPersonEventEdge({ fromPersonId: P, toEventId: b.id, role: 'participant', evidence: evs('m2') });
    const same = stubLLM(async request =>
      String(request.messages[0]?.content ?? '').includes('事件消歧')
        ? { content: '{"isSame": true, "reason": "同一件事"}' }
        : { content: '' },
    );
    const r = await service.consolidate({
      autoLink: true,
      skipLowScorePairs: false,
      llm: { models: same, modelRef: {} },
    });
    expect(r.eventDuplicatesMerged).toBe(1);
    const [left] = (await store.loadAll()).events;
    expect(await links(store, P, left.id)).toEqual(['initiator:m1,m2']);
  });
});

describe('plugin-user-relation: person-person edges', () => {
  it('directed=false (explicit) merges both directions into one edge', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const e1 = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
      directed: false,
    });
    expect((e1 as PersonPersonEdge).directed).toBe(false);

    const e2 = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:b',
      toPersonId: 'onebot:a',
      relationType: 'friend',
      directed: false,
    });
    expect(e2.id).toBe(e1.id); // 对称：方向反过来命中同一条
  });

  it('person-person edges default to directed=true (single-direction declaration)', async () => {
    // 默认语义变为单向：A 说「和 B 是朋友」不代表 B 也认同。
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const a2b = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
    });
    expect(a2b.directed).toBe(true);

    const b2a = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:b',
      toPersonId: 'onebot:a',
      relationType: 'friend',
    });
    expect(b2a.id).not.toBe(a2b.id); // 默认有向 → 反方向是独立边
  });

  it('directed relation keeps direction distinct', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const a2b = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'mentor',
    });
    expect(a2b.directed).toBe(true);

    const b2a = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:b',
      toPersonId: 'onebot:a',
      relationType: 'mentor',
    });
    expect(b2a.id).not.toBe(a2b.id); // 有向：反方向是新边
  });

  it('关系词照模型写的原词落库，只规整格式：student 不改成 admirer', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const edge = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: ' Student ',
    });
    expect((edge as PersonPersonEdge).relationType).toBe('student');
  });

  it('rejects edge when toPersonId does not exist as PersonNode (anti-orphan)', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await expect(
      service.addPersonPersonEdge({
        fromPersonId: 'onebot:a',
        toPersonId: 'onebot:ghost',
        relationType: 'friend',
      }),
    ).rejects.toThrow(/不存在/);
  });

  it('familiar placeholder is auto-superseded by any identity relation (same dyad)', async () => {
    // familiar 是行为观察占位标签；当同一对人之间出现 friend/cp/mentor 等身份关系时，
    // 旧 familiar 边应被自动删除，避免视觉冗余。
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const fam = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'familiar',
    });
    // 反方向也建一条 familiar，验证两个方向都会被废除
    const famRev = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:b',
      toPersonId: 'onebot:a',
      relationType: 'familiar',
    });
    const friend = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
    });
    const snap = await service.loadAll();
    const ids = snap.edges.map(e => e.id);
    expect(ids).not.toContain(fam.id);
    expect(ids).not.toContain(famRev.id);
    expect(ids).toContain(friend.id);
  });

  it('does NOT remove familiar between OTHER dyads (only same pair is affected)', async () => {
    // 防回归：familiar 占位废除应仅对**同一对人**生效，不能误伤其他对人的 familiar。
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    await service.observePerson('onebot', 'c');
    const famAC = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:c',
      relationType: 'familiar',
    });
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
    });
    const snap = await service.loadAll();
    expect(snap.edges.some(e => e.id === famAC.id)).toBe(true);
  });
});

describe('plugin-user-relation: cascade delete', () => {
  it('deletePerson removes all related edges', async () => {
    const { service, store } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const event = await service.createEvent({ title: 't', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:a',
      toEventId: event.id,
      role: 'participant',
    });
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
    });
    // 不涉及 a 的边
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:b',
      toEventId: event.id,
      role: 'witness',
    });

    const result = await service.removeNode('person', 'onebot:a');
    expect(result?.deletedEdges).toBe(2);

    const snapshot = await store.loadAll();
    expect(snapshot.persons.find(p => p.id === 'onebot:a')).toBeUndefined();
    expect(snapshot.persons.find(p => p.id === 'onebot:b')).toBeDefined();
    // 仅剩 b 参与的那条 person-event 边
    expect(snapshot.edges).toHaveLength(1);
    expect((snapshot.edges[0] as PersonEventEdge).fromPersonId).toBe('onebot:b');
  });

  it('deleteEvent removes person-event edges pointing to it', async () => {
    const { service, store } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const event = await service.createEvent({ title: 't', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:a',
      toEventId: event.id,
      role: 'participant',
    });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:b',
      toEventId: event.id,
      role: 'witness',
    });
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'friend',
    });

    const result = await service.removeNode('event', event.id);
    expect(result?.deletedEdges).toBe(2);

    const snapshot = await store.loadAll();
    expect(snapshot.events).toHaveLength(0);
    expect(snapshot.edges).toHaveLength(1); // 仅剩人-人边
  });
});

describe('plugin-user-relation: snapshot + neighborhood', () => {
  it('loadAll returns persons/events/edges separated by key prefix', async () => {
    const { service, store } = await makeService();
    await service.observePerson('onebot', 'a');
    const ev1 = await service.createEvent({ title: 'e1', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev1.id, role: 'initiator' });
    const snap = await store.loadAll();
    expect(snap.persons).toHaveLength(1);
    expect(snap.events).toHaveLength(1);
    expect(snap.edges).toHaveLength(1);
  });

  it('getNeighborhood returns events the person participates in', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    const ev1 = await service.createEvent({ title: 'e1', sessionScope: 'sess1', evidence: [ev()] });
    const ev2 = await service.createEvent({ title: 'e2', sessionScope: 'sess1', evidence: [ev()] });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:a', toEventId: ev1.id, role: 'participant' });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:b', toEventId: ev2.id, role: 'participant' });

    const nb = service.getNeighborhood('onebot:a', await service.loadAll());
    expect(nb.person?.id).toBe('onebot:a');
    expect(nb.events.map(e => e.id)).toEqual([ev1.id]);
    expect(nb.edges).toHaveLength(1);
  });
});

it('核验用的邻居只列权重最高的五个，总数照实；人物带账号，名字截到 24 字、里面的括号写成全角', async () => {
  const { service } = await makeService();
  const long = '长'.repeat(30);
  const { id } = await service.createEvent({ title: long, sessionScope: 'global', evidence: [] });
  const place = await service.createEntity({ name: long, entityKind: 'topic', evidence: [] });
  await service.addEventEntityEdge({ fromEventId: id, toEntityId: place.id, relationType: 'about' });
  for (let i = 0; i < 6; i++) {
    const name = i === 5 ? `主人(40001)${'长'.repeat(20)}` : `人${i}`;
    const person = await service.observePerson('onebot', `u${i}`, name);
    const weight = (i + 1) / 10;
    await service.addPersonEventEdge({ fromPersonId: person.id, toEventId: id, role: 'participant', weight });
  }
  const graph = await service.loadAll();
  const { peopleCount, topPeople, topEntities } = service._computeNeighborProfile(id, graph, indexNodes(graph));
  const { topEvents } = service._computeNeighborProfile(place.id, graph, indexNodes(graph));
  expect(peopleCount).toBe(6);
  expect(topPeople.map(p => p.name)).toEqual([
    `主人（40001）${'长'.repeat(14)}…(u5)`,
    '人4(u4)',
    '人3(u3)',
    '人2(u2)',
    '人1(u1)',
  ]);
  for (const [{ name }] of [topEvents, topEntities]) expect(name).toBe(`${'长'.repeat(23)}…`);
});

describe('plugin-user-relation: helpers', () => {
  it('reinforceWeight converges toward 1 without overshooting', () => {
    expect(reinforceWeight(0, 0.5)).toBeCloseTo(0.5);
    expect(reinforceWeight(0.5, 0.5)).toBeCloseTo(0.75);
    expect(reinforceWeight(0.99, 0.5)).toBeLessThan(1);
  });

  it('clamp01 clamps invalid / out-of-range values', () => {
    expect(clamp01(-0.1)).toBe(0);
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(clamp01(0.3)).toBe(0.3);
  });

  it('同句证据连通多组消息时全部合并，保留最新时间与无交集的组', () => {
    const list = [
      ev({ messageIds: ['1'], extractedAt: 1 }),
      ev({ messageIds: ['2', '3'], extractedAt: 5 }),
      ev({ messageIds: ['4'], extractedAt: 2, quote: ' HEL lo\n' }),
      ev({ messageIds: ['5'], extractedAt: 3 }),
      ev({ messageIds: ['1', '2', '4'], extractedAt: 4 }),
    ];
    const result = trimEvidence(list);
    expect(result).toHaveLength(2);
    expect(result[0].messageIds.toSorted()).toEqual(['1', '2', '3', '4']);
    expect(result[0].extractedAt).toBe(5);
    expect(result[1]).toEqual(list[3]);
    expect(list[0].messageIds).toEqual(['1']);
  });

  it('trimEvidence keeps most recent N entries by extractedAt', () => {
    const list: EvidenceRef[] = Array.from({ length: 15 }, (_, i) =>
      ev({ extractedAt: i * 10, messageIds: [`m${i}`] }),
    );
    const trimmed = trimEvidence(list);
    expect(trimmed).toHaveLength(10);
    // 最大的 extractedAt 应被保留
    expect(trimmed[0].extractedAt).toBe(140);
  });

  it('截断证据时留最新的 10 条，另留每个来源会话最新的一条，从新到旧排', () => {
    const at = (sessionId: string, extractedAt: number) =>
      ev({ sessionId, extractedAt, messageIds: [`m${extractedAt}`], quote: `${extractedAt}` });
    const list = [at('a', 1), at('a', 2), at('b', 3), ...Array.from({ length: 12 }, (_, i) => at('c', 10 + i))];
    expect(trimEvidence(list).map(e => [e.sessionId, e.extractedAt])).toEqual([
      ...[21, 20, 19, 18, 17, 16, 15, 14, 13, 12].map(time => ['c', time]),
      ['b', 3],
      ['a', 2],
    ]);
    const many = Array.from({ length: 12 }, (_, i) => [at(`s${i}`, i), at(`s${i}`, 100 + i)]).flat();
    expect(trimEvidence(many).map(e => e.extractedAt)).toEqual(Array.from({ length: 12 }, (_, i) => 111 - i));
    // 没有引文、同一批消息的算一条，留较新的
    const repeated = [1, 2].map(time => ev({ quote: undefined, extractedAt: time }));
    expect(trimEvidence(repeated).map(e => e.extractedAt)).toEqual([2]);
  });

  it('随机的证据：只留最新 10 条时看得到的一条不少，每个来源会话都在；再截一次不变，分批并进来与一次给全相同', () => {
    for (let seed = 0; seed < 200; seed++) {
      const { int } = stream(seed);
      const sessions = 1 + int(14);
      const list = Array.from({ length: 1 + int(40) }, (_, i) =>
        ev({ sessionId: `s${int(sessions)}`, extractedAt: i, messageIds: [`m${i}`], quote: `${i}` }),
      );
      const newest = list.toReversed();
      const kept = trimEvidence(list);
      expect(kept).toEqual(
        newest.filter((e, i) => i < 10 || newest.findIndex(other => other.sessionId === e.sessionId) === i),
      );
      expect(trimEvidence(kept)).toEqual(kept);
      const cut = int(list.length);
      expect(trimEvidence([...list.slice(cut), ...trimEvidence(list.slice(0, cut))])).toEqual(kept);
    }
  });

  it('同一时刻的几条证据照给的先后留，有没有引文、引文是不是出现过都一样；裁掉的再并进来，留下的还是那几条', () => {
    const at = (messageId: string, extractedAt: number, quote?: string) =>
      ev({ messageIds: [messageId], extractedAt, quote });
    const kept = [...Array.from({ length: 9 }, (_, i) => at(`m${i}`, 20 - i, `第${i}句`)), at('m9', 1, '别的')];
    for (const cut of [at('m10', 1), at('m10', 1, '第0句')]) {
      expect(trimEvidence([...kept, cut])).toEqual(kept);
    }
  });

  const roleEdge = (id: string, weight: number, evidence: EvidenceRef[]): PersonEntityEdge => ({
    id,
    kind: 'person-entity',
    fromPersonId: 'onebot:10000',
    toEntityId: 'en1',
    role: 'owner',
    weight,
    firstSeenAt: 1,
    lastReinforcedAt: 1,
    evidence,
  });

  it('两条边并成一条：证据多出新的，权重按强化累加；没有多出的，取大的', () => {
    const [first, second] = [ev({ messageIds: ['m1'] }), ev({ messageIds: ['m2'] })];
    const weight = (kept: EvidenceRef[], incoming: EvidenceRef[]) =>
      mergeTwoEdges(roleEdge('e1', 0.4, kept), roleEdge('e2', 0.5, incoming)).weight;
    expect(weight([first], [second])).toBeCloseTo(0.7);
    expect(weight([], [second])).toBeCloseTo(0.7);
    expect(weight([first, second], [second])).toBe(0.5);
    expect(weight([first], [])).toBe(0.5);
    expect(weight([], [])).toBe(0.5);
  });

  it('两条边并成一条：消息都已在留下的某一条里的不算多出新的、也不另存；只有一部分在的、留下的还没满十条的，都算', () => {
    const at = (extractedAt: number, ...messageIds: string[]) =>
      ev({ messageIds, extractedAt, quote: `<${messageIds.join('、')}>` });
    const merge = (kept: EvidenceRef[], incoming: EvidenceRef[]) => {
      const { weight, evidence } = mergeTwoEdges(roleEdge('e1', 0.4, kept), roleEdge('e2', 0.5, incoming));
      return { weight: Number(weight.toFixed(9)), evidence };
    };
    const whole = at(3, 'm1', 'm2');
    expect(merge([whole], [at(3, 'm2')])).toEqual({ weight: 0.5, evidence: [whole] });
    expect(merge([whole], [at(1, 'm2', 'm3')])).toEqual({ weight: 0.7, evidence: [whole, at(1, 'm2', 'm3')] });
    const ten = Array.from({ length: 10 }, (_, i) => at(20 - i, `n${i}`));
    expect(merge(ten.slice(0, 9), [at(1, 'm2')])).toEqual({ weight: 0.7, evidence: [...ten.slice(0, 9), at(1, 'm2')] });
    expect(merge(ten, [at(1, 'm2')])).toEqual({ weight: 0.5, evidence: ten });
  });

  it('两条边并成一条：时间取较新的，基准照各自首次衰减之前的权重算，此刻的权重照较新那条衰减到的比例算', () => {
    const [first, second] = [ev({ messageIds: ['m1'] }), ev({ messageIds: ['m2'] })];
    const decayed = (edge: PersonEntityEdge) => ({ ...edge, weight: edge.weight / 4, decayBase: edge.weight });
    for (const [evidence, base] of [
      [[first], 0.8],
      [[second], 0.88],
    ] as const) {
      const [kept, gone] = [
        roleEdge('e1', 0.4, [first]),
        { ...roleEdge('e2', 0.8, [...evidence]), lastReinforcedAt: 5 },
      ];
      for (const older of [kept, decayed(kept)]) {
        const fresh = mergeTwoEdges(older, gone);
        expect(fresh).toMatchObject({ weight: base, lastReinforcedAt: 5 });
        expect(fresh.decayBase).toBeUndefined();
        expect(mergeTwoEdges(older, decayed(gone))).toEqual({
          ...fresh,
          weight: expect.closeTo(base / 4, 9),
          decayBase: base,
        });
      }
    }
  });

  it('同一角色的三条边并成一条，写下它之后没删成那两条的，再并一遍还是它', () => {
    const at = (messageIds: string[], extractedAt: number, quote = '同一句') => ev({ messageIds, extractedAt, quote });
    const newer = Array.from({ length: 9 }, (_, i) => at([`n${i}`], 20 - i, `第${i}句`));
    const stored = [
      roleEdge('e1', 0.5, [...newer, at(['m3'], 11)]),
      roleEdge('e2', 0.5, [at(['m0', 'm1'], 1)]),
      roleEdge('e3', 0.5, [at(['m1', 'm3'], 2)]),
    ];
    const { kept, absorbed } = foldRoleEdges(stored);
    expect(absorbed.map(e => e.id)).toEqual(['e2', 'e3']);
    for (const left of [absorbed, absorbed.slice(1)]) expect(foldRoleEdges([...kept, ...left]).kept).toEqual(kept);
  });

  it('normalizeRelationType 只做大小写与空白规整，不改词义', () => {
    expect(normalizeRelationType('Best Friend')).toBe('best_friend');
    expect(normalizeRelationType('student')).toBe('student');
    expect(normalizeRelationType('partner')).toBe('partner');
    expect(normalizeRelationType(' TEACHER ')).toBe('teacher');
  });

  it('trimEvidence dedup by sessionId + messageIds key (no quote / different quotes)', () => {
    // 使用不同 quote 让 quote-key 失效，回退到 messageIds-key 兜底
    const list: EvidenceRef[] = [
      ev({ sessionId: 's1', messageIds: ['m1'], quote: 'a', extractedAt: 100 }),
      ev({ sessionId: 's1', messageIds: ['m1'], quote: 'a', extractedAt: 200 }), // quote+msg 双重重复
      ev({ sessionId: 's1', messageIds: ['m2', 'm3'], quote: 'b', extractedAt: 300 }),
      ev({ sessionId: 's1', messageIds: ['m3', 'm2'], quote: 'b', extractedAt: 400 }), // sorted msg 相同 → 重复
      ev({ sessionId: 's2', messageIds: ['m1'], quote: 'a', extractedAt: 500 }), // 不同 session
    ];
    const trimmed = trimEvidence(list);
    expect(trimmed).toHaveLength(3);
    expect(trimmed.map(e => e.extractedAt)).toEqual([500, 400, 200]);
  });

  it('trimEvidence merges entries with same sessionId + quote even when messageIds differ', () => {
    // 关键回归：滑动窗口导致同一句被抽到不同 messageIds 集合，旧逻辑下会保留两条。
    // 新逻辑按 sessionId|quote 合并：messageIds 取并集，extractedAt 取较新者。
    const list: EvidenceRef[] = [
      ev({ sessionId: 's1', messageIds: ['m1'], quote: '同一句原话', extractedAt: 100 }),
      ev({ sessionId: 's1', messageIds: ['m1', 'm2'], quote: '同一句原话', extractedAt: 200 }),
    ];
    const trimmed = trimEvidence(list);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0].extractedAt).toBe(200);
    expect([...trimmed[0].messageIds].sort()).toEqual(['m1', 'm2']);
  });

  it('isEvidenceFullyCovered detects fully-covered batch', () => {
    const existing: EvidenceRef[] = [
      ev({ sessionId: 's1', messageIds: ['m1'], quote: 'a' }),
      ev({ sessionId: 's1', messageIds: ['m2'], quote: 'b' }),
    ];
    expect(isEvidenceFullyCovered([ev({ sessionId: 's1', messageIds: ['m1'], quote: 'a' })], existing)).toBe(true);
    expect(isEvidenceFullyCovered([ev({ sessionId: 's1', messageIds: ['m3'], quote: 'c' })], existing)).toBe(false);
    expect(isEvidenceFullyCovered([], existing)).toBe(false); // 空 incoming 不算覆盖
    // quote-key 覆盖：同 sessionId+quote 且 messageIds 有交集 → 视为已覆盖
    expect(isEvidenceFullyCovered([ev({ sessionId: 's1', messageIds: ['m1', 'm9'], quote: 'a' })], existing)).toBe(
      true,
    );
    // 同 quote 但 messageIds 完全不相交 → 不算覆盖（可能是不同时段的独立陈述）
    expect(isEvidenceFullyCovered([ev({ sessionId: 's1', messageIds: ['m9'], quote: 'a' })], existing)).toBe(false);
  });
});

describe('plugin-user-relation: clusterEntitiesByPairs', () => {
  it('合并传递闭包：A↔B, B↔C → 一簇 {A,B,C}', () => {
    const clusters = clusterEntitiesByPairs([
      { aId: 'A', bId: 'B' },
      { aId: 'B', bId: 'C' },
    ]);
    expect(clusters.size).toBe(1);
    const members = [...clusters.values()][0];
    expect(members).toEqual(new Set(['A', 'B', 'C']));
  });

  it('独立 pair 不合并：A↔B, C↔D → 两簇', () => {
    const clusters = clusterEntitiesByPairs([
      { aId: 'A', bId: 'B' },
      { aId: 'C', bId: 'D' },
    ]);
    expect(clusters.size).toBe(2);
    const setsBySize = [...clusters.values()].map(s => [...s].sort().join(','));
    expect(setsBySize.sort()).toEqual(['A,B', 'C,D']);
  });

  it('空输入 → 空 Map', () => {
    expect(clusterEntitiesByPairs([]).size).toBe(0);
  });

  it('幂等：重复 pair 不影响簇结构', () => {
    const clusters = clusterEntitiesByPairs([
      { aId: 'A', bId: 'B' },
      { aId: 'A', bId: 'B' },
      { aId: 'B', bId: 'A' },
    ]);
    expect(clusters.size).toBe(1);
    expect([...clusters.values()][0]).toEqual(new Set(['A', 'B']));
  });
});

describe('plugin-user-relation: pickCanonicalByMergeScore', () => {
  const mkNode = (id: string, evidenceCount = 0) => ({
    id,
    entityKind: 'topic' as const,
    name: id,
    firstSeenAt: 0,
    lastReinforcedAt: 0,
    lastMentionedAt: 0,
    mentionCount: 1,
    weight: 0.5,
    evidence: Array.from({ length: evidenceCount }, () => ev({})),
  });

  it('挑边/权信息更丰富者：weight 更高的胜出', () => {
    const members = new Set(['A', 'B']);
    const nodes = new Map([
      ['A', mkNode('A')],
      ['B', mkNode('B')],
    ]);
    const stats = new Map([
      ['A', { weightSum: 0.2, edgeCount: 1 }],
      ['B', { weightSum: 0.9, edgeCount: 1 }],
    ]);
    expect(pickCanonicalByMergeScore(members, nodes, stats)).toBe('B');
  });

  it('edge 数更多者胜（权相同）', () => {
    const members = new Set(['A', 'B']);
    const nodes = new Map([
      ['A', mkNode('A')],
      ['B', mkNode('B')],
    ]);
    const stats = new Map([
      ['A', { weightSum: 0.5, edgeCount: 1 }],
      ['B', { weightSum: 0.5, edgeCount: 5 }],
    ]);
    expect(pickCanonicalByMergeScore(members, nodes, stats)).toBe('B');
  });

  it('evidence 多者胜（权/边均相同）', () => {
    const members = new Set(['A', 'B']);
    const nodes = new Map([
      ['A', mkNode('A', 1)],
      ['B', mkNode('B', 10)],
    ]);
    const stats = new Map([
      ['A', { weightSum: 0.5, edgeCount: 2 }],
      ['B', { weightSum: 0.5, edgeCount: 2 }],
    ]);
    expect(pickCanonicalByMergeScore(members, nodes, stats)).toBe('B');
  });

  it('证据条数最多按 10 条算：来源会话多、留下 12 条的不比 10 条的占先', () => {
    const nodes = new Map([
      ['A', mkNode('A', 10)],
      ['B', mkNode('B', 12)],
    ]);
    expect(pickCanonicalByMergeScore(new Set(['A', 'B']), nodes, new Map())).toBe('A');
    // 归一用的最大值也是 10：12 条的证据项得满 0.2，抵得过权重少的 0.095；按 12 归一就抵不过
    nodes.set('A', mkNode('A', 5));
    const stats = new Map([
      ['A', { weightSum: 1, edgeCount: 1 }],
      ['B', { weightSum: 0.81, edgeCount: 1 }],
    ]);
    expect(pickCanonicalByMergeScore(new Set(['A', 'B']), nodes, stats)).toBe('B');
  });

  it('完全平局：取 id 字典序最小者', () => {
    const members = new Set(['zeta', 'alpha', 'mid']);
    const nodes = new Map([
      ['zeta', mkNode('zeta')],
      ['alpha', mkNode('alpha')],
      ['mid', mkNode('mid')],
    ]);
    const stats = new Map<string, { weightSum: number; edgeCount: number }>();
    expect(pickCanonicalByMergeScore(members, nodes, stats)).toBe('alpha');
  });

  it('空簇 → 返回空串（safety）', () => {
    expect(pickCanonicalByMergeScore(new Set(), new Map(), new Map())).toBe('');
  });
});

describe('plugin-user-relation: 实体端点统计', () => {
  it('entity-entity 边两端均计入；person-entity / event-entity 只 entity 端计入', () => {
    const now = Date.now();
    const stats = computeEdgeStats('entity', [
      {
        id: 'e1',
        kind: 'entity-entity',
        fromEntityId: 'A',
        toEntityId: 'B',
        relationType: 'related',
        directed: false,
        weight: 0.4,
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: [],
      },
      {
        id: 'e2',
        kind: 'person-entity',
        fromPersonId: 'p1',
        toEntityId: 'A',
        role: 'mentioned',
        weight: 0.3,
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: [],
      },
      {
        id: 'e3',
        kind: 'event-entity',
        fromEventId: 'ev1',
        toEntityId: 'B',
        relationType: 'related',
        directed: true,
        weight: 0.5,
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: [],
      },
    ]);
    expect(stats.get('A')).toEqual({ weightSum: 0.7, edgeCount: 2 }); // entity-entity 0.4 + person-entity 0.3
    expect(stats.get('B')).toEqual({ weightSum: 0.9, edgeCount: 2 }); // entity-entity 0.4 + event-entity 0.5
    // person/event 节点不计入
    expect(stats.has('p1')).toBe(false);
    expect(stats.has('ev1')).toBe(false);
  });
});

describe('plugin-user-relation: edge dedup vs double-write', () => {
  it('addPersonEntityEdge with identical evidence batch does NOT double-reinforce weight', async () => {
    const { service } = await makeService();
    const entity = await service.createEntity({ name: 'd', entityKind: 'work', evidence: [] });
    const evRef = ev({ sessionId: 's1', messageIds: ['m1'], extractedAt: 1000 });
    const e1 = await service.addPersonEntityEdge({
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      weight: 0.5,
      evidence: [evRef],
    });
    // 模拟"agent 与 extractor 看到同一条消息后各写一次"——同 messageId
    const e2 = await service.addPersonEntityEdge({
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      weight: 0.5,
      evidence: [evRef],
    });
    expect(e2.id).toBe(e1.id);
    expect(e2.weight).toBe(e1.weight); // 未重复强化
    expect(e2.evidence).toHaveLength(1); // 未重复堆积
  });

  it('addPersonEntityEdge still reinforces when evidence is different (new message)', async () => {
    const { service } = await makeService();
    const entity = await service.createEntity({ name: 'd', entityKind: 'work', evidence: [] });
    const e1 = await service.addPersonEntityEdge({
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      weight: 0.5,
      evidence: [ev({ messageIds: ['m1'] })],
    });
    const e2 = await service.addPersonEntityEdge({
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      weight: 0.5,
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(e2.id).toBe(e1.id);
    expect(e2.weight).toBeGreaterThan(e1.weight); // 新证据 → 仍强化
    expect(e2.evidence).toHaveLength(2);
  });
});

describe('plugin-user-relation: node dedup on create', () => {
  it('createEvent with same normalized title merges into existing event', async () => {
    const { service } = await makeService();
    const e1 = await service.createEvent({
      title: ' 讨论 BWS 直播 ',
      sessionScope: 'sess1',
      evidence: [ev({ messageIds: ['m1'] })],
    });
    await new Promise(r => setTimeout(r, 2));
    const e2 = await service.createEvent({
      title: '讨论  BWS  直播', // 大小写/空白差异
      sessionScope: 'sess1',
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(e2.id).toBe(e1.id); // 同 id
    expect(e2.evidence.length).toBe(2);
    expect(e2.weight).toBeGreaterThan(0.5); // 权重已 +0.3
    expect(e2.lastReinforcedAt).toBeGreaterThanOrEqual(e1.lastReinforcedAt);
  });

  it('createEntity with same (kind, name) merges into existing entity', async () => {
    const { service } = await makeService();
    const ent1 = await service.createEntity({
      name: '三角洲',
      entityKind: 'work',
      aliases: ['Delta Force'],
      evidence: [ev({ messageIds: ['m1'] })],
    });
    const ent2 = await service.createEntity({
      name: '三角洲',
      entityKind: 'work',
      aliases: ['DF', '三角洲'],
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(ent2.id).toBe(ent1.id);
    expect(ent2.aliases).toEqual(expect.arrayContaining(['Delta Force', 'DF']));
    expect(ent2.evidence.length).toBe(2);
    expect(ent2.weight).toBeGreaterThan(0.5);
  });

  it('createEntity with same name but different kind does NOT merge', async () => {
    const { service } = await makeService();
    const a = await service.createEntity({ name: '北京', entityKind: 'place', evidence: [] });
    const b = await service.createEntity({ name: '北京', entityKind: 'work', evidence: [] });
    expect(b.id).not.toBe(a.id);
  });

  it('findEventByTitle / findEntityByKindAndName helpers', async () => {
    const { service } = await makeService();
    const e = await service.createEvent({ title: '里程碑事件', sessionScope: 'global', evidence: [] });
    // 无 sessionScope、无 evidence 的事件落 'global'
    expect((await service.findEventByTitle('里程碑事件', 'global'))?.id).toBe(e.id);
    expect(await service.findEventByTitle('不存在', 'global')).toBeUndefined();

    const ent = await service.createEntity({ name: 'X', entityKind: 'topic', evidence: [] });
    expect((await service.findEntityByKindAndName('topic', 'X'))?.id).toBe(ent.id);
    expect(await service.findEntityByKindAndName('place', 'X')).toBeUndefined();
  });

  it('normalizeName: 书名号/全角/大小写 装饰符号都视为同名', async () => {
    const { service } = await makeService();
    // 「《绝航》」与「绝航」与「 绝航 」与「绝航  」（多空格）应归一为同一实体
    const a = await service.createEntity({
      name: '《绝航》',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m1'] })],
    });
    const b = await service.createEntity({ name: '绝航', entityKind: 'work', evidence: [ev({ messageIds: ['m2'] })] });
    const c = await service.createEntity({
      name: ' 绝航 ',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m3'] })],
    });
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);

    // 全角英文 vs 半角英文 视为同名
    const d = await service.createEntity({ name: 'ＰＳ５', entityKind: 'thing', evidence: [] });
    const e2 = await service.createEntity({ name: 'PS5', entityKind: 'thing', evidence: [] });
    expect(e2.id).toBe(d.id);

    // findEntityByKindAndName 同样按归一查找
    expect((await service.findEntityByKindAndName('work', '《绝航》'))?.id).toBe(a.id);
    expect((await service.findEntityByKindAndName('work', '绝航'))?.id).toBe(a.id);
  });

  it('normalizeName: 中文场景下内部空格也被剥离（"吐槽 API 调用限流" ≡ "吐槽API调用限流"）', async () => {
    const { service } = await makeService();
    const a = await service.createEvent({
      title: '吐槽 API 调用限流',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const b = await service.createEvent({
      title: '吐槽API调用限流',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    // 第二次 createEvent 应命中已有事件而非新建
    expect(b.id).toBe(a.id);
    // findEventByTitle 也按归一查找，全角空格/多空格都能命中
    expect((await service.findEventByTitle('吐槽　API　调用限流', 'S1'))?.id).toBe(a.id);
  });
});

describe('plugin-user-relation: evictByQuota', () => {
  it('removes orphan event/entity unconditionally', async () => {
    const { service } = await makeService();
    const orphan = await service.createEvent({ title: 'orphan-evt', sessionScope: 'global', evidence: [] });
    const orphanEnt = await service.createEntity({ name: 'orphan-ent', entityKind: 'topic', evidence: [] });
    // 给 orphan2 挂一条边，使其不再是孤儿
    const linked = await service.createEvent({ title: 'linked-evt', sessionScope: 'global', evidence: [] });
    await service.observePerson('onebot', 'u1');
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: linked.id,
      role: 'participant',
      evidence: [ev()],
    });

    const quota = { maxEvents: 0, maxEntities: 0, maxEdges: 0 };
    const result = await service.evictByQuota(quota);
    expect(result.deletedEvents).toBe(1);
    expect(result.deletedEntities).toBe(1);
    const snap = await service.loadAll();
    expect(snap.events.find(e => e.id === orphan.id)).toBeUndefined();
    expect(snap.events.find(e => e.id === linked.id)).toBeDefined();
    expect(snap.entities.find(e => e.id === orphanEnt.id)).toBeUndefined();
  });

  it('写回的 PageRank 按配额缺省的阻尼 0.85、20 轮、误差 1e-4 算', async () => {
    const { service } = await makeService();
    const [p1, p2] = await Promise.all(['u1', 'u2'].map(id => service.observePerson('onebot', id)));
    const event = await service.createEvent({ title: '聚餐', sessionScope: 'sess1', evidence: [ev()] });
    const entity = await service.createEntity({ name: '火锅', entityKind: 'thing', evidence: [ev()] });
    for (const p of [p1, p2])
      await service.addPersonEventEdge({ fromPersonId: p.id, toEventId: event.id, role: 'participant' });
    await service.addPersonEntityEdge({ fromPersonId: p1.id, toEntityId: entity.id, role: 'enthusiast' });
    const expected = computePageRank(await service.loadAll(), { damping: 0.85, maxIter: 20, epsilon: 1e-4 });
    await service.evictByQuota({ maxPersons: 10, maxEvents: 10, maxEntities: 10, maxEdges: 10 });
    const graph = await service.loadAll();
    for (const node of [...graph.persons, ...graph.events, ...graph.entities])
      expect(node.lastPageRank, node.id).toBeCloseTo(expected.get(node.id)!, 12);
  });

  it('orphan cleanup is unconditional by default; protection only applies to quota-stage', async () => {
    const { service } = await makeService();
    // evidence=3 的"孤儿"——按 v0 旧契约会被保护，但 v1 默认无保护：孤儿就删
    const richOrphan = await service.createEvent({
      title: 'important-but-orphan',
      sessionScope: 'sess1',
      evidence: [ev({ messageIds: ['m1'] }), ev({ messageIds: ['m2'] }), ev({ messageIds: ['m3'] })],
    });
    const result = await service.evictByQuota({ maxEvents: 0, maxEntities: 0, maxEdges: 0 });
    expect(result.deletedEvents).toBe(1);
    const snap = await service.loadAll();
    expect(snap.events.find(e => e.id === richOrphan.id)).toBeUndefined();
  });

  it('pruneOrphans 无条件删孤儿，无论 evidence 多少（不再有 opts 保护参数）', async () => {
    const { service } = await makeService();
    // evidence=3 的孤儿——v3 零参数设计中无保护，应被直接删除
    const orphan = await service.createEvent({
      title: 'rich',
      sessionScope: 'sess1',
      evidence: [ev({ messageIds: ['a'] }), ev({ messageIds: ['b'] }), ev({ messageIds: ['c'] })],
    });
    const r = await service.pruneOrphans();
    expect(r.deletedEvents).toBe(1);
    expect(r.deletedPersons).toBe(0); // 无孤儿 person
    const snap = await service.loadAll();
    expect(snap.events.find(e => e.id === orphan.id)).toBeUndefined();
  });

  it('enforces quota by removing oldest+lowest-weight nodes first', async () => {
    const { service } = await makeService();
    // 创建 5 个有边的事件（不是孤儿）
    await service.observePerson('onebot', 'u1');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const e = await service.createEvent({ title: `evt-${i}`, sessionScope: 'global', evidence: [] });
      ids.push(e.id);
      await service.addPersonEventEdge({
        fromPersonId: 'onebot:u1',
        toEventId: e.id,
        role: 'participant',
        evidence: [ev()],
      });
      // 等到毫秒钟真的走动：setTimeout(1) 在时钟粒度合并下可能同毫秒返回，
      // 两事件时间戳相等 → 淘汰分打平 → id 兜底随机选中「较新」的那个（偶发红）。
      // 「最老的先删」这个断言前提要求时间戳严格递增。
      const t = Date.now();
      while (Date.now() === t) await new Promise(r => setTimeout(r, 0));
    }
    const result = await service.evictByQuota({
      maxEvents: 3,
      maxEntities: 0,
      maxEdges: 0,
      hysteresisPct: 0,
      targetPct: 1,
    });
    expect(result.deletedEvents).toBe(2);
    const snap = await service.loadAll();
    expect(snap.events.length).toBe(3);
    // 老的两个先删
    expect(snap.events.find(e => e.id === ids[0])).toBeUndefined();
    expect(snap.events.find(e => e.id === ids[1])).toBeUndefined();
  });

  it('优先淘汰裸 event（无 part-of 锚、且参与者间无 person-person 边）', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'u1');
    await service.observePerson('onebot', 'u2');

    // 锚定 event：有 part-of 实体
    const anchorEnt = await service.createEntity({ name: '某游戏', entityKind: 'work', evidence: [] });
    const anchored = await service.createEvent({ title: '打某游戏', sessionScope: 'global', evidence: [] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: anchored.id,
      role: 'participant',
      evidence: [ev()],
    });
    await service.addEventEntityEdge({
      fromEventId: anchored.id,
      toEntityId: anchorEnt.id,
      relationType: 'part-of',
      evidence: [ev()],
    });

    // 裸 event：仅有 person-event 边，无 part-of、无 person-person
    const naked = await service.createEvent({ title: '裸事件', sessionScope: 'global', evidence: [] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: naked.id,
      role: 'participant',
      evidence: [ev()],
    });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u2',
      toEventId: naked.id,
      role: 'participant',
      evidence: [ev()],
    });

    // 配额限定为 1，应优先淘汰裸 event
    const result = await service.evictByQuota({
      maxEvents: 1,
      maxEntities: 0,
      maxEdges: 0,
      hysteresisPct: 0,
      targetPct: 1,
    });
    expect(result.deletedEvents).toBe(1);
    const snap = await service.loadAll();
    // 锚定 event 应保留，裸 event 应被删
    expect(snap.events.find(e => e.id === anchored.id)).toBeDefined();
    expect(snap.events.find(e => e.id === naked.id)).toBeUndefined();
  });

  it('有 person-person 边连接参与者时，event 不视为裸（不优先淘汰）', async () => {
    const { service, store } = await makeService();
    await service.observePerson('onebot', 'u1');
    await service.observePerson('onebot', 'u2');

    // event A：无 part-of，但参与者 u1↔u2 有 person-person 边 → 不裸
    const evA = await service.createEvent({ title: 'A', sessionScope: 'global', evidence: [] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: evA.id,
      role: 'participant',
      evidence: [ev()],
    });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u2',
      toEventId: evA.id,
      role: 'participant',
      evidence: [ev()],
    });
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:u1',
      toPersonId: 'onebot:u2',
      relationType: 'friend',
      directed: false,
      evidence: [ev()],
    });

    // A 的年龄更大，只有正确识别两人的直连关系才能保住它。
    await store.upsertEvent({ ...evA, lastReinforcedAt: Date.now() - 86400000 });

    // event B：完全裸 (单一参与者，无任何锚)
    const evB = await service.createEvent({ title: 'B', sessionScope: 'global', evidence: [] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: evB.id,
      role: 'participant',
      evidence: [ev()],
    });

    const result = await service.evictByQuota({
      maxEvents: 1,
      maxEntities: 0,
      maxEdges: 0,
      hysteresisPct: 0,
      targetPct: 1,
    });
    expect(result.deletedEvents).toBe(1);
    const snap = await service.loadAll();
    expect(snap.events.find(e => e.id === evA.id)).toBeDefined();
    expect(snap.events.find(e => e.id === evB.id)).toBeUndefined();
  });
});

describe('plugin-user-relation: consolidate event-entity 去重', () => {
  it('同一 (event,entity) 同时 about + part-of → 合并保留 part-of，evidence 合并', async () => {
    const { service } = await makeService();
    const event = await service.createEvent({ title: '跨会话逻辑答疑', sessionScope: 'global', evidence: [] });
    const entity = await service.createEntity({ name: '跨会话逻辑', entityKind: 'topic', evidence: [] });

    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'about',
      evidence: [ev({ messageIds: ['a1'] })],
    });
    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'part-of',
      evidence: [ev({ messageIds: ['a2'] })],
    });

    const before = await service.loadAll();
    const eeBefore = before.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === event.id && e.toEntityId === entity.id,
    );
    expect(eeBefore.length).toBe(2);

    const r = await service.consolidate({});
    expect(r.eventEdgesNormalized).toBeGreaterThanOrEqual(1);

    const after = await service.loadAll();
    const eeAfter = after.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === event.id && e.toEntityId === entity.id,
    ) as EventEntityEdge[];
    expect(eeAfter.length).toBe(1);
    expect(eeAfter[0].relationType).toBe('part-of');
    // evidence 合并去重：含两条 messageIds
    const flat = (eeAfter[0].evidence ?? []).flatMap(e => e.messageIds ?? []);
    expect(flat).toContain('a1');
    expect(flat).toContain('a2');
  });

  it('(3c) about + related → 驱逐 about，保留 related，evidence 合并', async () => {
    const { service } = await makeService();
    const event = await service.createEvent({ title: 'test-ev-3c2', sessionScope: 'global', evidence: [] });
    const entity = await service.createEntity({ name: 'test-ent-3c2', entityKind: 'topic', evidence: [] });
    const ref = (msgId: string) => [ev({ messageIds: [msgId] })];

    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'about',
      evidence: ref('a1'),
    });
    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'related',
      evidence: ref('a2'),
    });

    const r = await service.consolidate({});
    expect(r.eventEdgesNormalized).toBeGreaterThanOrEqual(1);

    const snap = await service.loadAll();
    const edges = snap.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === event.id && e.toEntityId === entity.id,
    ) as EventEntityEdge[];
    expect(edges).toHaveLength(1);
    expect(edges[0].relationType).toBe('related');
    const msgIds = edges[0].evidence.flatMap(e => e.messageIds ?? []);
    expect(msgIds).toContain('a1');
    expect(msgIds).toContain('a2');
  });

  it('(3c) part-of + related 同一 (event,entity) → 折叠保留 part-of（属于包含关于）', async () => {
    const { service } = await makeService();
    const event = await service.createEvent({ title: 'test-ev-3c3', sessionScope: 'global', evidence: [] });
    const entity = await service.createEntity({ name: 'test-ent-3c3', entityKind: 'topic', evidence: [] });
    const ref = (msgId: string) => [ev({ messageIds: [msgId] })];

    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'part-of',
      evidence: ref('b1'),
    });
    await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'related',
      evidence: ref('b2'),
    });

    await service.consolidate({});

    const snap = await service.loadAll();
    const edges = snap.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === event.id && e.toEntityId === entity.id,
    ) as EventEntityEdge[];
    expect(edges).toHaveLength(1);
    expect(edges[0].relationType).toBe('part-of');
    const msgIds = edges[0].evidence.flatMap(e => e.messageIds ?? []);
    expect(msgIds).toContain('b1');
    expect(msgIds).toContain('b2');
  });

  it('事件查重只向模型发送最近三条证据的引文', async () => {
    const { service } = await makeService();
    const evidence = [1, 4, 2, 3].map(i => ev({ extractedAt: i, messageIds: [`m${i}`], quote: `发言${i}` }));
    const event = await service.createEvent({ title: '夏天炎热', sessionScope: 'sess1', evidence });
    const place = await service.createEntity({ name: '海边营地', entityKind: 'place', evidence: [] });
    await service.addEventEntityEdge({ fromEventId: event.id, toEntityId: place.id, relationType: 'at' });
    await service.createEvent({ title: '夏季炎热', sessionScope: 'sess1', evidence: [] });
    let prompt = '';
    const models = stubLLM(async request => {
      prompt = JSON.stringify(request.messages);
      return { content: '{"isSame":false,"reason":"不同"}' };
    });
    await service.findEventDuplicates({ llm: { models, modelRef: {} } });
    expect(prompt).toContain(place.name);
    expect(prompt.match(/发言\d/g)).toEqual(['发言4', '发言3', '发言2']);
  });

  it('(3d) 无模型时实体名称包含关系只统计候选，不按名字前缀建 part-of 边', async () => {
    const { service } = await makeService();
    const parent = await service.createEntity({ name: '三角洲行动', entityKind: 'work', evidence: [] });
    const child = await service.createEntity({ name: '三角洲行动刀皮', entityKind: 'thing', evidence: [] });

    const r = await service.consolidate({ autoLink: true });
    expect(r.entityHierarchyCandidates).toBeGreaterThanOrEqual(1);
    expect(r.entityHierarchyEdgesCreated).toBe(0);

    const snap = await service.loadAll();
    const between = snap.edges.filter(
      e =>
        e.kind === 'entity-entity' &&
        e.relationType === 'part-of' &&
        [e.fromEntityId, e.toEntityId].sort().join() === [child.id, parent.id].sort().join(),
    );
    expect(between).toEqual([]);
  });

  it('无模型时名字归一后相同的实体（类别不同）只记别名候选，不合并', async () => {
    const { service } = await makeService();
    const work = await service.createEntity({ name: '绝航', entityKind: 'work', evidence: [] });
    const topic = await service.createEntity({ name: '《绝航》', entityKind: 'topic', evidence: [] });

    const r = await service.consolidate({ autoLink: true });
    expect(r.aliasCandidates).toHaveLength(1);
    expect(r.aliasEdgesCreated).toBe(0);

    const snap = await service.loadAll();
    expect(snap.entities.map(e => e.id).sort()).toEqual([work.id, topic.id].sort());
    expect(snap.edges.filter(e => e.kind === 'entity-entity' && e.relationType === 'is-alias-of')).toEqual([]);
  });

  it.each([
    ['同名实体的别名核验', '绝航', '绝航'],
    ['宽召回的别名核验', '三角洲', '三角洲行动'],
  ])('%s判成层级：建的 part-of 边计进回执的层级边数，不合并', async (_label, parentName, childName) => {
    const { service } = await makeService();
    const parent = await service.createEntity({ name: parentName, entityKind: 'work', evidence: [ev()] });
    const child = await service.createEntity({ name: childName, entityKind: 'topic', evidence: [ev()] });
    const models = stubLLM(async request => {
      const system = String(request.messages[0]?.content ?? '');
      if (!system.includes('实体消歧')) return { content: '' };
      const user = String(request.messages[1]?.content ?? '');
      // 题面里 A、B 的先后由整理定：父是类型为 work 的那一个
      const parentIsA = user.indexOf('类型：work') < user.indexOf('类型：topic');
      return { content: `{"verdict": "hierarchy", "parent": "${parentIsA ? 'A' : 'B'}", "reason": "子部分"}` };
    });

    const r = await service.consolidate({ autoLink: true, skipLowScorePairs: false, llm: { models, modelRef: {} } });
    const partOf = (await service.loadAll()).edges.filter(
      e => e.kind === 'entity-entity' && e.relationType === 'part-of',
    ) as EntityEntityEdge[];
    expect(partOf.map(e => [e.fromEntityId, e.toEntityId])).toEqual([[child.id, parent.id]]);
    expect(r.entityHierarchyEdgesCreated).toBe(1);
    expect((await service.loadAll()).entities).toHaveLength(2);
  });

  it.each(['thing', 'work'] as const)('别名相交只核验一次，子串宽召回保留零分提示（另一方为 %s）', async entityKind => {
    const { service } = await makeService();
    await service.createEntity({ name: '甲项目', aliases: ['共名', '乙项目'], entityKind: 'thing', evidence: [ev()] });
    await service.createEntity({ name: '乙项目', aliases: ['共名'], entityKind, evidence: [ev()] });
    await service.createEntity({ name: '甲项目分册', entityKind, evidence: [ev()] });
    const prompts: string[] = [];
    const models = stubLLM(async request => {
      if (!String(request.messages[0].content).includes('实体消歧')) return { content: '[]' };
      prompts.push(String(request.messages[1].content));
      return { content: '{"verdict":"different"}' };
    });
    const r = await service.consolidate({ autoLink: true, skipLowScorePairs: false, llm: { models, modelRef: {} } });
    expect(r.aliasCandidates.map(c => c.reason)).toEqual([
      expect.stringContaining('完全等价'),
      expect.stringContaining('子串包含'),
    ]);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('相似度信号');
    expect(prompts[1]).toContain('甲项目分册');
    expect(prompts[1]).toContain('邻居：人物 0');
    expect(prompts[1]).toContain('相似度信号：jaccard 0.00');
  });

  it.each([
    'thing',
    'work',
  ] as const)('向量相似的实体只为未严格核验的配对登记宽召回候选（另一方为 %s）', async entityKind => {
    const { store } = await makeStore();
    const service = new RelationService(
      store,
      silentLogger(),
      ref([{ contextId: 'vector', instance: { embed: async () => [1, 0] } }]),
    );
    const left = await service.createEntity({ name: '讲义', aliases: ['共名'], entityKind: 'thing', evidence: [ev()] });
    const right = await service.createEntity({ name: '提纲', aliases: ['共名'], entityKind, evidence: [ev()] });
    const other = await service.createEntity({ name: '笔记', entityKind: 'thing', evidence: [ev()] });
    const result = await service.consolidate({
      autoLink: true,
      skipLowScorePairs: false,
      llm: { models: stubLLM('{"verdict":"different"}'), modelRef: {} },
    });
    const wide = result.aliasCandidates.filter(c => c.reason.includes('embedding'));
    expect(result.aliasCandidates).toHaveLength(3);
    expect(wide).toHaveLength(2);
    expect(wide.flatMap(c => [c.aId, c.bId]).sort()).toEqual([left.id, right.id, other.id, other.id].sort());
  });

  it('层级推断只返回模型写明是或否的各对，按候选顺序排列', async () => {
    const { service } = await makeService();
    const create = (name: string) => service.createEntity({ name, entityKind: 'work', evidence: [] });
    const parent = await create('项目');
    const pairs = await Promise.all(
      ['甲', '乙', '丙', '丁', '戊'].map(async name => ({ parent, child: await create(`项目${name}`) })),
    );
    const infer = (reply: string | StubChat) => inferEntityHierarchy(silentLogger(), stubLLM(reply).use, pairs);
    expect(
      await infer(
        '{"pairs":[{"index":3,"isPartOf":true,"reason":7},{"index":1,"isPartOf":false,"reason":"只是同名"},{"index":0,"isPartOf":true},{"index":2,"isPartOf":"true"}]}',
      ),
    ).toEqual([
      { ...pairs[0], isPartOf: true, reason: '' },
      { ...pairs[1], isPartOf: false, reason: '只是同名' },
      { ...pairs[3], isPartOf: true, reason: '' },
    ]);
    expect(await infer('{}')).toEqual([]);
    expect(
      await infer(async () => {
        throw new Error('调用失败');
      }),
    ).toEqual([]);
  });

  it.each([
    '{}',
    '{"isSame":true}',
    '{"verdict":"hierarchy","parent":"C"}',
    '无法解析',
  ])('实体核验缺少合法判定 %s，候选留下且下次仍可合并', async content => {
    const { service, store } = await makeService();
    const work = await service.createEntity({ name: '甲项目', entityKind: 'work', evidence: [] });
    const topic = await service.createEntity({
      name: '乙项目',
      aliases: ['甲项目'],
      entityKind: 'topic',
      evidence: [],
    });
    const check = (reply: string) =>
      service.consolidate({ autoLink: true, llm: { models: stubLLM(reply), modelRef: {} } });
    const r = await check(content);
    expect(r.aliasCandidates).toHaveLength(1);
    expect([r.llmVerified, r.llmRejected]).toEqual([0, 0]);
    expect(await store.getMergeReject(work.id, topic.id)).toBeUndefined();
    expect((await service.loadAll()).entities).toHaveLength(2);
    await check(SAME_VERDICT);
    expect((await service.loadAll()).entities).toHaveLength(1);
  });

  it('事件核验不接受字符串形式的布尔值，也不缓存否决', async () => {
    const { service, store } = await makeService();
    const a = await service.createEvent({ title: '夏天炎热', sessionScope: 'sess1', evidence: [ev()] });
    const b = await service.createEvent({ title: '夏季炎热', sessionScope: 'sess1', evidence: [ev()] });
    const check = (content: string) => service.findEventDuplicates({ llm: { models: stubLLM(content), modelRef: {} } });
    const first = await check('{"isSame":"false"}');
    expect(first.candidates).toHaveLength(1);
    expect(first.candidates[0].llmVerdict).toBeUndefined();
    expect(first.llmRejected).toBe(0);
    expect(await store.getMergeReject(a.id, b.id)).toBeUndefined();
    const verified = await check('{"isSame":true,"reason":"同一话题"}');
    expect(verified.llmVerified).toBe(1);
    expect(verified.candidates[0].llmVerdict).toEqual({ isSame: true, reason: '同一话题' });
  });

  it.each([
    ['同名实体的别名核验', ['绝航', '绝航'], []],
    ['宽召回的别名核验', ['三角洲', '三角洲行动'], []],
    ['事件核验', [], ['讨论夏天炎热', '讨论夏天很热']],
  ])('%s的模型调用失败：这一对不合并、不记否决，下次整理照常再判', async (_label, names, titles) => {
    const { service } = await makeService();
    for (const [i, name] of names.entries()) {
      await service.createEntity({ name, entityKind: i === 0 ? 'work' : 'topic', evidence: [ev()] });
    }
    for (const title of titles) await service.createEvent({ title, sessionScope: 'global', evidence: [ev()] });
    const failing = stubLLM(async () => {
      throw new Error('zz 模型服务暂时不可用');
    });
    const same = stubLLM(async request => {
      const system = String(request.messages[0]?.content ?? '');
      if (system.includes('实体消歧')) return { content: SAME_VERDICT };
      if (system.includes('事件消歧')) return { content: '{"isSame": true, "reason": "同一件事"}' };
      return { content: '' };
    });
    const size = async () => {
      const snap = await service.loadAll();
      return snap.entities.length + snap.events.length;
    };
    const opts = { autoLink: true, skipLowScorePairs: false };

    const failed = await service.consolidate({ ...opts, llm: { models: failing, modelRef: {} } });
    expect(failed.llmRejected).toBe(0);
    expect(await size()).toBe(2);
    await service.consolidate({ ...opts, llm: { models: same, modelRef: {} } });
    expect(await size()).toBe(1);
  });

  it.each([
    ['同名', '系列作品'],
    ['宽召回', '系列作品外传'],
  ])('%s候选已有带证据的层级边时不向模型请求合并', async (_, name) => {
    const { service } = await makeService();
    const parent = await service.createEntity({ name: '系列作品', entityKind: 'work', evidence: [ev()] });
    const child = await service.createEntity({ name, entityKind: 'topic', evidence: [ev()] });
    await service.addEntityEntityEdge({
      fromEntityId: child.id,
      toEntityId: parent.id,
      relationType: 'part-of',
      evidence: [ev()],
    });
    let calls = 0;
    const models = stubLLM(async () => {
      calls++;
      return { content: SAME_VERDICT };
    });
    const result = await service.consolidate({
      autoLink: true,
      skipLowScorePairs: false,
      llm: { models, modelRef: {} },
    });
    expect(result.aliasCandidates).toHaveLength(1);
    expect(calls).toBe(0);
    expect((await service.loadAll()).entities).toHaveLength(2);
  });

  it('(3d-guard) 已存在 part-of 边的两实体 → 即便 name/alias 严格等价、模型判同一也不会被 alias-merge', async () => {
    const { service, store } = await makeService();
    // 母概念
    const parent = await service.createEntity({
      name: '三角洲行动',
      entityKind: 'work',
      evidence: [],
    });
    // 子概念：通过 aliases 让两者在 normalizeName 下进入同一桶（触发严格等价候选）
    const child = await service.createEntity({
      name: '三角洲行动·绝密航天',
      entityKind: 'work',
      aliases: ['三角洲行动'], // 注：与 parent.name 等价
      evidence: [],
    });
    // 预置 part-of 边：child part-of parent（带 evidence，模拟真实层级关系；
    // evidence=0 的 part-of 多为 LLM 抽取幻觉，不再用于守门）
    await service.addEntityEntityEdge({
      fromEntityId: child.id,
      toEntityId: parent.id,
      relationType: 'part-of',
      evidence: [ev({ messageIds: ['m-hier-1'], quote: '绝密航天 是 三角洲行动 的玩法' })],
    });

    await service.consolidate({ autoLink: true, llm: { models: stubLLM(SAME_VERDICT), modelRef: {} } });

    // 守门生效：两节点都还在，没有被 alias-merge
    expect(await store.getEntity(parent.id)).toBeDefined();
    expect(await store.getEntity(child.id)).toBeDefined();
    // 没有生成 is-alias-of 边
    const snap = await service.loadAll();
    const aliasEdge = snap.edges.find(
      e =>
        e.kind === 'entity-entity' &&
        e.relationType === 'is-alias-of' &&
        ((e.fromEntityId === parent.id && e.toEntityId === child.id) ||
          (e.fromEntityId === child.id && e.toEntityId === parent.id)),
    );
    expect(aliasEdge).toBeUndefined();
  });

  it('(3e) 兄弟实体无 LLM → 仅计数候选，不创建父实体', async () => {
    const { service } = await makeService();
    await service.createEntity({ name: '三角洲行动刀皮', entityKind: 'thing', evidence: [] });
    await service.createEntity({ name: '三角洲行动绝密航天', entityKind: 'thing', evidence: [] });

    const r = await service.consolidate({ autoLink: true });
    expect(r.lateralParentCandidates).toBeGreaterThanOrEqual(1);
    expect(r.lateralParentsCreated).toBe(0);
    expect(r.lateralEdgesCreated).toBe(0);

    const snap = await service.loadAll();
    expect(snap.entities.find(e => e.name === '三角洲行动')).toBeUndefined();
  });

  it('事件标题含长短两个实体名时不自动建立从属边', async () => {
    const { service } = await makeService();
    await service.createEntity({ name: '绝航', entityKind: 'work', evidence: [] });
    await service.createEntity({ name: '绝航刀皮', entityKind: 'thing', evidence: [] });
    const evNode = await service.createEvent({ title: '讨论绝航刀皮的属性', sessionScope: 'global', evidence: [] });

    await service.consolidate({ autoLink: true });

    const snap = await service.loadAll();
    const peoEdges = snap.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === evNode.id && e.relationType === 'part-of',
    );
    expect(peoEdges).toHaveLength(0);
  });

  it('事件标题含主题名称时不自动关联主题', async () => {
    const { service } = await makeService();
    const topic = await service.createEntity({ name: '健康', entityKind: 'topic', evidence: [] });
    const evNode = await service.createEvent({ title: '聊聊健康话题', sessionScope: 'global', evidence: [] });

    await service.consolidate({ autoLink: true });
    const snap = await service.loadAll();
    const edge = snap.edges.find(
      e => e.kind === 'event-entity' && e.fromEventId === evNode.id && e.toEntityId === topic.id,
    );
    expect(edge).toBeUndefined();
  });

  it('事件标题含整条层级链的名称时不自动关联末级实体', async () => {
    const { service } = await makeService();
    const grand = await service.createEntity({ name: '绝航', entityKind: 'work', evidence: [] });
    const mid = await service.createEntity({ name: '绝航刀皮', entityKind: 'thing', evidence: [] });
    const leaf = await service.createEntity({ name: '刀皮纹理', entityKind: 'thing', evidence: [] });
    await service.addEntityEntityEdge({
      fromEntityId: mid.id,
      toEntityId: grand.id,
      relationType: 'part-of',
      evidence: [],
    });
    await service.addEntityEntityEdge({
      fromEntityId: leaf.id,
      toEntityId: mid.id,
      relationType: 'part-of',
      evidence: [],
    });
    const evNode = await service.createEvent({
      title: '绝航绝航刀皮刀皮纹理调研',
      sessionScope: 'global',
      evidence: [],
    });

    await service.consolidate({ autoLink: true });
    const snap = await service.loadAll();
    const peoEdges = snap.edges.filter(
      e => e.kind === 'event-entity' && e.fromEventId === evNode.id && e.relationType === 'part-of',
    );
    expect(peoEdges).toHaveLength(0);
  });

  it('事件标题含短名时不自动建立从属边', async () => {
    const { service } = await makeService();
    const ps5 = await service.createEntity({ name: 'PS5', entityKind: 'thing', evidence: [] });
    const evNode = await service.createEvent({ title: '聊 PS5 的体验', sessionScope: 'global', evidence: [] });

    await service.consolidate({ autoLink: true });
    const snap = await service.loadAll();
    const edge = snap.edges.find(
      e =>
        e.kind === 'event-entity' &&
        e.fromEventId === evNode.id &&
        e.toEntityId === ps5.id &&
        e.relationType === 'part-of',
    );
    expect(edge).toBeUndefined();
  });

  it('normalizeName: 连接符/下划线/中点 视为装饰，「三角洲-行动」≡「三角洲行动」', async () => {
    const { service } = await makeService();
    const a = await service.createEntity({
      name: '三角洲-行动',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m1'] })],
    });
    const b = await service.createEntity({
      name: '三角洲_行动',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m2'] })],
    });
    const c = await service.createEntity({
      name: '三角洲·行动',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m3'] })],
    });
    const d = await service.createEntity({
      name: '三角洲行动',
      entityKind: 'work',
      evidence: [ev({ messageIds: ['m4'] })],
    });
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);
    expect(d.id).toBe(a.id);
  });

  it('consolidate triggerSource 透传到 getLastConsolidateInfo；没整理过时没有记录', async () => {
    const { service } = await makeService();
    expect(service.getLastConsolidateInfo()).toBeUndefined();
    await service.consolidate({ triggerSource: 'manual' });
    expect(service.getLastConsolidateInfo()?.trigger).toBe('manual');
    await service.consolidate({ triggerSource: 'eviction' });
    expect(service.getLastConsolidateInfo()?.trigger).toBe('eviction');
    await service.consolidate({});
    expect(service.getLastConsolidateInfo()?.trigger).toBe('api');
  });
});

describe('plugin-user-relation: person-person hierarchy', () => {
  it('hierarchy 与 directed 正交存储', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const edge = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'mentor',
      hierarchy: 'superior',
    });
    expect(edge.hierarchy).toBe('superior');
    expect(edge.directed).toBe(true);
  });

  it('后来者覆盖 unknown：具体值不会被 unknown 抹平', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    const e1 = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'colleague',
      hierarchy: 'peer',
    });
    const e2 = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'colleague',
      hierarchy: 'unknown',
    });
    expect(e2.id).toBe(e1.id);
    expect(e2.hierarchy).toBe('peer'); // 不被 unknown 覆盖
  });

  it('后来者用具体值覆盖原 unknown', async () => {
    const { service } = await makeService();
    await service.observePerson('onebot', 'a');
    await service.observePerson('onebot', 'b');
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'mentor',
      hierarchy: 'unknown',
    });
    const e2 = await service.addPersonPersonEdge({
      fromPersonId: 'onebot:a',
      toPersonId: 'onebot:b',
      relationType: 'mentor',
      hierarchy: 'subordinate',
    });
    expect(e2.hierarchy).toBe('subordinate');
  });
});

describe('plugin-user-relation: renameNode', () => {
  it('event 改名：原 title 进 aliases，nameHistory 追加 audit', async () => {
    const { service } = await makeService();
    const e = await service.createEvent({ title: '旧标题', sessionScope: 'sess1', evidence: [ev()] });
    const res = await service.renameNode({
      kind: 'event',
      id: e.id,
      newName: '新标题',
      by: 'llm',
      reason: 'unit-test',
    });
    expect(res).toEqual({ from: '旧标题', to: '新标题', aliasesAdded: true });
    const after = await service.getEvent(e.id);
    expect(after?.title).toBe('新标题');
    expect(after?.aliases).toContain('旧标题');
    expect(after?.nameHistory).toHaveLength(1);
    expect(after?.nameHistory?.[0]).toMatchObject({ from: '旧标题', to: '新标题', by: 'llm', reason: 'unit-test' });
  });

  it('entity 改名：name 进 aliases，nameHistory 累加', async () => {
    const { service } = await makeService();
    const en = await service.createEntity({ entityKind: 'topic', name: 'Old Co', evidence: [] });
    await service.renameNode({ kind: 'entity', id: en.id, newName: 'Mid Co', reason: 'r1' });
    const a = await service.getEntity(en.id);
    expect(a?.name).toBe('Mid Co');
    expect(a?.aliases).toContain('Old Co');
    await service.renameNode({ kind: 'entity', id: en.id, newName: 'New Co', reason: 'r2' });
    const b = await service.getEntity(en.id);
    expect(b?.name).toBe('New Co');
    expect(b?.aliases).toEqual(expect.arrayContaining(['Old Co', 'Mid Co']));
    expect(b?.nameHistory).toHaveLength(2);
  });

  it('同名重命名是 no-op', async () => {
    const { service } = await makeService();
    const e = await service.createEvent({ title: '相同', sessionScope: 'sess1', evidence: [ev()] });
    const res = await service.renameNode({ kind: 'event', id: e.id, newName: '相同', reason: 'noop' });
    expect(res.aliasesAdded).toBe(false);
    const a = await service.getEvent(e.id);
    expect(a?.aliases ?? []).not.toContain('相同');
    expect(a?.nameHistory ?? []).toHaveLength(0);
  });

  it('空 newName / 不存在 id 抛错', async () => {
    const { service } = await makeService();
    await expect(service.renameNode({ kind: 'event', id: 'x', newName: '   ', reason: 'r' })).rejects.toThrow(
      /不能为空/,
    );
    await expect(service.renameNode({ kind: 'event', id: 'missing', newName: 'x', reason: 'r' })).rejects.toThrow(
      /不存在/,
    );
    await expect(service.renameNode({ kind: 'entity', id: 'missing', newName: 'x', reason: 'r' })).rejects.toThrow(
      /不存在/,
    );
  });
});

// 几张小图的 PageRank 可以手算：迭代到收敛（误差 1e-13），与解出的稳态比
describe('plugin-user-relation: computePageRank 的种子权、反向边与分量缩放', () => {
  const d = 0.85;
  const converged = { damping: d, maxIter: 1000, epsilon: 1e-13 };
  const nodes = (...ids: string[]) => ids.map(id => ({ id }));
  const graph = (parts: Partial<Record<keyof RelationGraphSnapshot, unknown[]>>) =>
    ({ persons: [], events: [], entities: [], edges: [], ...parts }) as unknown as RelationGraphSnapshot;

  it('互不相连的人物、实体、事件各得种子权所占的份额：2、1.5、1 归一成 4/9、1/3、2/9', () => {
    const pr = computePageRank(graph({ persons: nodes('p'), entities: nodes('n'), events: nodes('e') }), converged);
    expect(pr.get('p')).toBeCloseTo(4 / 9, 9);
    expect(pr.get('n')).toBeCloseTo(1 / 3, 9);
    expect(pr.get('e')).toBeCloseTo(2 / 9, 9);
  });

  // 人物 p 参与事件 e，e 与实体 n 无向相连：e 的出边是 n（权 1）与指回 p 的半权反向边，p 分到 e 的三分之一。稳态 e 的值
  // 由 e = (1 - d) × se + d × (p + n)、p + n = (1 - d) × (sp + sn) + d × e 解出
  it('人物指向事件的边另加半权的反向边：三个点的值与手算的稳态相同', () => {
    const pr = computePageRank(
      graph({
        persons: nodes('p'),
        events: nodes('e'),
        entities: nodes('n'),
        edges: [
          { kind: 'person-event', fromPersonId: 'p', toEventId: 'e', weight: 1 },
          { kind: 'event-entity', fromEventId: 'e', toEntityId: 'n', directed: false, weight: 1 },
        ],
      }),
      converged,
    );
    const [sp, se, sn] = [2 / 4.5, 1 / 4.5, 1.5 / 4.5];
    const e = (se + d * (sp + sn)) / (1 + d);
    expect(pr.get('e')).toBeCloseTo(e, 9);
    expect(pr.get('p')).toBeCloseTo((1 - d) * sp + d * (0.5 / 1.5) * e, 9);
    expect(pr.get('n')).toBeCloseTo((1 - d) * sn + d * (1 / 1.5) * e, 9);
  });

  // 互连的 p1、p2 各得 1 / (3 - d)，孤立的 p3 得 (1 - d) / (3 - d)，之比 1 - d；分量缩放各乘 √(分量大小 / 3)，孤立的小分量
  // 再降一截，之比变成 (1 - d) / √2，归一后合计仍是 1
  it('按连通分量的大小缩放：孤立的人与一对互连的人之比从 1 - d 降到 (1 - d) / √2', () => {
    const pr = computePageRank(
      graph({
        persons: nodes('p1', 'p2', 'p3'),
        edges: [{ kind: 'person-person', fromPersonId: 'p1', toPersonId: 'p2', directed: false, weight: 1 }],
      }),
      converged,
    );
    expect(pr.get('p3')! / pr.get('p1')!).toBeCloseTo((1 - d) / Math.SQRT2, 9);
    expect(pr.get('p1')! + pr.get('p2')! + pr.get('p3')!).toBeCloseTo(1, 12);
  });
});

describe('plugin-user-relation: getCommunityOverview per-community 自适应 topN', () => {
  it('图中没有人物时自适应分辨率为 1', () => {
    expect(computeAdaptiveResolution({ persons: [], entities: [], events: [], edges: [] })).toBe(1);
  });

  it('不传 top_n 时大社群展示更多核心成员、小社群展示更少；传 top_n>0 一刀切', async () => {
    const { service } = await makeService();
    // 大社群：12 个 person + 共同 event "bigE"
    const bigPersonIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const p = await service.observePerson('onebot', `big-${i}`, `Big${i}`);
      bigPersonIds.push(p.id);
    }
    const bigE = await service.createEvent({ title: 'BigEvent', sessionScope: 'sess1', evidence: [ev()] });
    for (const pid of bigPersonIds) {
      await service.addPersonEventEdge({
        fromPersonId: pid,
        toEventId: bigE.id,
        role: 'participant',
        evidence: [ev()],
      });
    }
    // 小社群：3 个 person + 共同 event
    const smallPersonIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = await service.observePerson('onebot', `small-${i}`, `Small${i}`);
      smallPersonIds.push(p.id);
    }
    const smallE = await service.createEvent({ title: 'SmallEvent', sessionScope: 'sess1', evidence: [ev()] });
    for (const pid of smallPersonIds) {
      await service.addPersonEventEdge({
        fromPersonId: pid,
        toEventId: smallE.id,
        role: 'participant',
        evidence: [ev()],
      });
    }

    const adaptive = service.getCommunityOverview({ graph: await service.loadAll() });
    expect(adaptive.communities.length).toBeGreaterThanOrEqual(2);
    const big = adaptive.communities.find(c => c.size >= 10);
    const small = adaptive.communities.find(c => c.size === 3);
    expect(big).toBeTruthy();
    expect(small).toBeTruthy();
    // 大社群核心展示数 ≥ 小社群（自适应 log2(comTotal+1)）
    expect(big!.topMembers.length).toBeGreaterThanOrEqual(small!.topMembers.length);
    // 小社群也保底 ≥ 3 条（但不会超过其实际成员数）
    expect(small!.topMembers.length).toBeGreaterThanOrEqual(Math.min(3, small!.size));
    // 大社群 comTotal ≥ 13 → ceil(log2(14))=4，至少 4 个成员
    expect(big!.topMembers.length).toBeGreaterThanOrEqual(4);

    // 一刀切：传 top_n=2 → 所有社群最多 2 条
    const fixed = service.getCommunityOverview({ topN: 2, graph: await service.loadAll() });
    for (const c of fixed.communities) {
      expect(c.topMembers.length).toBeLessThanOrEqual(2);
    }

    // top_n=0 → 不限
    const unlimited = service.getCommunityOverview({ topN: 0, graph: await service.loadAll() });
    const bigUnlim = unlimited.communities.find(c => c.size >= 10);
    expect(bigUnlim!.topMembers.length).toBe(bigUnlim!.size);
  });
});

describe('plugin-user-relation: getCommunityOverview resolution (γ) 调节社群粒度', () => {
  it('γ 越大社群数单调不降；γ 越小社群数单调不增；默认 γ=1.0 行为不变', async () => {
    const { service } = await makeService();
    // 构造 3 个 5 人子团：每团内部共享一个团内 event，再加一个"全员共享 event"作为弱跨团桥。
    // 这样 γ 小 → 倾向把所有人合并成一两个大社群；γ 大 → 强行切出每个子团。
    const numGroups = 3;
    const perGroup = 5;
    const allIds: string[] = [];
    for (let g = 0; g < numGroups; g++) {
      const ids: string[] = [];
      for (let i = 0; i < perGroup; i++) {
        const p = await service.observePerson('onebot', `g${g}-p${i}`, `G${g}P${i}`);
        ids.push(p.id);
        allIds.push(p.id);
      }
      // 团内事件：高权重把团内人紧密绑定
      const inner = await service.createEvent({ title: `G${g}Ev`, sessionScope: 'sess1', evidence: [ev()] });
      for (const pid of ids) {
        await service.addPersonEventEdge({
          fromPersonId: pid,
          toEventId: inner.id,
          role: 'participant',
          evidence: [ev()],
        });
      }
    }
    // 跨团桥事件：所有人都参与（构成弱跨团连接，让 γ 有发挥空间）
    const bridge = await service.createEvent({ title: 'BridgeEv', sessionScope: 'sess1', evidence: [ev()] });
    for (const pid of allIds) {
      await service.addPersonEventEdge({
        fromPersonId: pid,
        toEventId: bridge.id,
        role: 'participant',
        evidence: [ev()],
      });
    }

    const baseline = service.getCommunityOverview({ graph: await service.loadAll() });
    const baselineDefault = service.getCommunityOverview({ resolution: 1.0, graph: await service.loadAll() });
    // 默认与显式 1.0 完全一致
    expect(baselineDefault.numCommunities).toBe(baseline.numCommunities);
    expect(baselineDefault.modularity).toBeCloseTo(baseline.modularity, 8);

    const coarse = service.getCommunityOverview({ resolution: 0.2, graph: await service.loadAll() });
    const fine = service.getCommunityOverview({ resolution: 5.0, graph: await service.loadAll() });

    // 单调性：γ↓ 社群数不增；γ↑ 社群数不减
    expect(coarse.numCommunities).toBeLessThanOrEqual(baseline.numCommunities);
    expect(fine.numCommunities).toBeGreaterThanOrEqual(baseline.numCommunities);
    // γ 必须真正能区分粗细：fine > coarse
    expect(fine.numCommunities).toBeGreaterThan(coarse.numCommunities);
  });
});

describe('plugin-user-relation: getCommunityOverview SLPA 原生重叠社区', () => {
  it('Louvain 永远单元素 memberships，bridges 输出 communityMemberships 长度为 1', async () => {
    const { service } = await makeService();
    // 两团 + 跨团弱桥
    for (let g = 0; g < 2; g++) {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const p = await service.observePerson('onebot', `lv-g${g}-${i}`, `LvG${g}P${i}`);
        ids.push(p.id);
      }
      const inner = await service.createEvent({ title: `LvG${g}Ev`, sessionScope: 'sess1', evidence: [ev()] });
      for (const pid of ids) {
        await service.addPersonEventEdge({
          fromPersonId: pid,
          toEventId: inner.id,
          role: 'participant',
          evidence: [ev()],
        });
      }
    }

    const r = service.getCommunityOverview({ algorithm: 'louvain', graph: await service.loadAll() });
    expect(r.algorithm).toBe('louvain');
    for (const b of r.bridges) {
      expect(b.communityMemberships.length).toBe(1);
      expect(b.communityMemberships[0].weight).toBe(1);
      expect(b.communityMemberships[0].id).toBe(b.communityId);
    }
  });

  it('SLPA 确定性：同一快照连续两次调用结果一致（按节点插入顺序导出种子）', async () => {
    const { service } = await makeService();
    for (let i = 0; i < 6; i++) {
      const p = await service.observePerson('onebot', `det-${i}`, `Det${i}`);
      const e = await service.createEvent({ title: `DEv${i}`, sessionScope: 'sess1', evidence: [ev()] });
      await service.addPersonEventEdge({
        fromPersonId: p.id,
        toEventId: e.id,
        role: 'participant',
        evidence: [ev()],
      });
    }
    const r1 = service.getCommunityOverview({ algorithm: 'slpa', graph: await service.loadAll() });
    const r2 = service.getCommunityOverview({ algorithm: 'slpa', graph: await service.loadAll() });
    expect(r2.numCommunities).toBe(r1.numCommunities);
    expect(r2.modularity).toBeCloseTo(r1.modularity, 8);
    expect(r2.bridges.length).toBe(r1.bridges.length);
  });
});

// ============================================================
//  event duplicate consolidation （三段式：embedding + jaccard + LLM）
// ============================================================
describe('plugin-user-relation: 关系图工具的参数与结果', () => {
  /** 捕获 user_relation_* 工具的 handler，按工具名直接调用 */
  function captureTools() {
    const handlers = new Map<string, RegisteredTool['handler']>();
    const tools = {
      registerGroup: () => () => {},
      register(tool: Omit<RegisteredTool, 'pluginName'>) {
        handlers.set(tool.definition.function.name, tool.handler);
        return () => {};
      },
    } as unknown as BoundTools;
    return {
      tools,
      async call(name: string, args: Record<string, unknown> = {}, resultMaxTokens?: number) {
        const handler = handlers.get(`user_relation_${name}`);
        if (!handler) throw new Error(`工具未注册：${name}`);
        return JSON.parse(String(await handler(args, toolContext({ sessionId: 's', resultMaxTokens }))));
      },
    };
  }

  /** graph 给了时工具在它上面算（不读存储），否则在存储里的全图上算 */
  async function graphTools(graph?: RelationGraphSnapshot) {
    const { app, service, store } = await makeService();
    const cap = captureTools();
    // 社群算法的取法与取用规则无关：取全图
    registerRelationTools(
      { tools: cap.tools, logger: app.logger, sessionManager: ref(), takenFor: loaded => graph ?? loaded },
      service,
      {
        defaultMaxDepth: 2,
        defaultMaxBreadth: 8,
        hardMaxDepth: 4,
        hardMaxBreadth: 20,
        searchEventsDefaultLimit: 10,
        searchEventsHardMaxLimit: 50,
        findPathDefaultMaxDepth: 4,
        findPathHardMaxDepth: 6,
        communityAlgorithm: 'slpa',
        debug: false,
      },
    );

    return { service, store, call: cap.call };
  }

  /** persons 个人都参加了 events 件事：人与人之间只经事件相连，路径数随深度飞涨 */
  function crowd(persons: number, events: number): RelationGraphSnapshot {
    const now = Date.now();
    const node = { firstSeenAt: now, lastReinforcedAt: now, lastMentionedAt: now, mentionCount: 1 };
    return {
      persons: Array.from({ length: persons }, (_, i) => ({
        ...node,
        id: `onebot:${i}`,
        platform: 'onebot',
        userId: String(i),
        lastSeenAt: now,
      })),
      events: Array.from({ length: events }, (_, j) => ({
        ...node,
        id: `ev${j}`,
        title: `事件${j}`,
        sessionScope: 's',
        weight: 0.5,
        evidence: [],
      })),
      entities: [],
      edges: Array.from({ length: persons }, (_, i) =>
        Array.from({ length: events }, (_, j) => ({
          id: `${i}-${j}`,
          kind: 'person-event' as const,
          fromPersonId: `onebot:${i}`,
          toEventId: `ev${j}`,
          role: 'participant' as const,
          weight: 0.5,
          firstSeenAt: now,
          lastReinforcedAt: now,
          evidence: [],
        })),
      ).flat(),
    };
  }

  it('人物、实体、事件与边交回的时刻是本地时间：同年写月日与时分，跨年带年份', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 13, 0) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const at = new Date(2026, 11, 22, 12, 30).getTime();
    const lastMentionedAt = new Date(2025, 11, 31, 23, 5).getTime();
    const { persons, events, edges } = crowd(1, 1);
    const { call } = await graphTools({
      persons: [{ ...persons[0], lastSeenAt: at, lastMentionedAt }],
      events: [{ ...events[0], lastReinforcedAt: at }],
      entities: [{ ...events[0], id: 'en0', entityKind: 'work', name: '游戏', aliases: [], lastReinforcedAt: at }],
      edges: [{ ...edges[0], lastReinforcedAt: at }],
    });
    const time = '12/22 12:30';
    const { persons: people } = await call('search_persons');
    expect(people).toMatchObject([{ lastSeenAt: time, lastMentionedAt: '2025/12/31 23:05' }]);
    expect((await call('search_entities')).entities).toMatchObject([{ lastReinforcedAt: time }]);
    expect((await call('search_events')).events).toMatchObject([{ lastReinforcedAt: time }]);
    expect((await call('list_edges')).edges).toMatchObject([{ lastReinforcedAt: time }]);
  });

  it('联系评分路径太多、扩展到上限时写明只看了部分路径，看全了不写', async () => {
    const pair = { from_node_id: 'onebot:0', to_node_id: 'onebot:1', max_depth: 6 };
    expect((await (await graphTools(crowd(3, 1))).call('score', pair)).note).toBeUndefined();
    const crowded = await (await graphTools(crowd(20, 10))).call('score', pair);
    expect(crowded.note).toBe(toSource(t('scorePartial')));
    expect(crowded.score).toBeGreaterThan(0);
  });

  it('推荐只建一份图索引，各个候选共用；全部候选合计用一份扩展上限，均分给各个候选；有候选没看全时写明', async () => {
    const { service, call } = await graphTools(crowd(30, 20));
    const scorer = service.scorer.bind(service);
    const limits: number[] = [];
    const built = vi.spyOn(service, 'scorer').mockImplementation(graph => {
      const score = scorer(graph);
      return (from, to, opts) => {
        limits.push(opts.expansionLimit ?? Number.NaN);
        return score(from, to, opts);
      };
    });
    const out = await call('recommend_persons', { node_id: 'onebot:0', max_depth: 5 });
    expect(built).toHaveBeenCalledTimes(1);
    expect(limits).toHaveLength(out.candidates_considered);
    expect(new Set(limits)).toEqual(new Set([Math.floor(SCORE_EXPANSION_LIMIT / out.candidates_considered)]));
    expect(out.note).toBe(toSource(t('recommendPartial')));
    expect(out.recommendations.length).toBeGreaterThan(0);
  });

  it('推荐给了会话作用域时，分数与共同邻居只经这个作用域里的事件', async () => {
    const graph = crowd(2, 2);
    const events = graph.events.with(1, { ...graph.events[1], sessionScope: 'other' });
    const { call } = await graphTools({ ...graph, events });
    const recommend = async (args: Record<string, unknown>) =>
      (await call('recommend_persons', { node_id: 'onebot:0', ...args })).recommendations[0];
    const scoped = await recommend({ session_scope: 's' });
    const all = await recommend({});
    expect(scoped.common_neighbors.map((c: { node: { id: string } }) => c.node.id)).toEqual(['ev0']);
    expect(all.common_neighbors).toHaveLength(2);
    expect(scoped.score).toBeLessThan(all.score);
  });

  it('推荐里只要有一个候选没看全就写明，看全了的候选在它之后也一样', async () => {
    const { service, call } = await graphTools(crowd(4, 1));
    const scorer = service.scorer.bind(service);
    let calls = 0;
    vi.spyOn(service, 'scorer').mockImplementation(graph => {
      const score = scorer(graph);
      return (...args) => ({ ...score(...args), partial: calls++ === 0 });
    });
    const out = await call('recommend_persons', { node_id: 'onebot:0' });
    expect(out.candidates_considered).toBe(3);
    expect(out.note).toBe(toSource(t('recommendPartial')));
  });

  it('人物搜索按去掉首尾空白的平台名筛选，空白表示不限平台', async () => {
    const { service, call } = await graphTools();
    await service.observePerson('p', '1');
    await service.observePerson('q', '1');
    expect((await call('search_persons', { platform: ' p ' })).persons).toMatchObject([{ id: 'p:1' }]);
    expect((await call('search_persons', { platform: ' ' })).persons).toHaveLength(2);
  });

  it('事件热度默认看七天，零天不限，非有限的页长用默认值', async () => {
    const { service, store, call } = await graphTools();
    const event = await service.createEvent({ title: '聚餐', sessionScope: 'sess1', evidence: [ev()] });
    await store.upsertEvent({ ...event, lastReinforcedAt: 1 });
    expect(await call('gossip')).toMatchObject({ days: 7, events: [] });
    expect(await call('gossip', { days: 0, limit: Infinity })).toMatchObject({
      events: [{ title: '聚餐' }],
      pagination: { limit: 8 },
    });
  });

  it('来源会话多、留下的证据超过 10 条时，条数、热度与删除保护都按 10 条算', async () => {
    const { service, call } = await graphTools();
    const from = (sessions: number) =>
      Array.from({ length: sessions }, (_, i) => ev({ sessionId: `s${i}`, messageIds: [`m${i}`] }));
    const event = await service.createEvent({ title: '聚餐', sessionScope: 's0', evidence: from(12) });
    const same = await service.createEvent({ title: '爬山', sessionScope: 's0', evidence: from(10) });
    expect(event.evidence).toHaveLength(12);
    expect((await call('search_events')).events.map((e: { evidenceCount: number }) => e.evidenceCount)).toEqual([
      10, 10,
    ]);
    const heats = (await call('gossip')).events.map((e: { heat: number }) => e.heat);
    expect(heats[0]).toBe(heats[1]);
    for (const { id } of [event, same]) expect((await call('node_score', { node_id: id })).evidenceCount).toBe(10);
    await expect(service.deleteNode({ kind: 'event', id: event.id, reason: '更正' })).rejects.toThrow(
      'evidence 10 ≥ 5',
    );
    const entity = await service.createEntity({ name: '餐馆', entityKind: 'place', evidence: from(12) });
    await expect(service.deleteNode({ kind: 'entity', id: entity.id, reason: '更正' })).rejects.toThrow(
      'evidence 10 ≥ 5',
    );
    const edge = await service.addEventEntityEdge({
      fromEventId: event.id,
      toEntityId: entity.id,
      relationType: 'about',
      evidence: from(12),
    });
    await expect(service.deleteEdgeWithGuard({ edgeId: edge.id, reason: '更正' })).rejects.toThrow('evidence 10 ≥ 5');
  });

  it('纠错理由和合并编号去空白后不能为空，非有限的弱化倍数取默认值', async () => {
    const { service, call } = await graphTools();
    const p = await service.observePerson('p', '1');
    const e = await service.createEvent({ title: '聚餐', sessionScope: 'sess1', evidence: [ev()] });
    const edge = await service.addPersonEventEdge({
      fromPersonId: p.id,
      toEventId: e.id,
      role: 'participant',
      weight: 0.6,
    });
    const change = { edge_id: edge.id, action: 'weaken', multiplier: Infinity };
    expect((await call('correct_edge', { ...change, reason: ' ' })).error).toBe('reason 必填，请说明修正理由');
    expect((await call('correct_edge', { ...change, reason: '未到场' })).weight_to).toBe(0.3);
    const merge = { kind: 'event', canonical_id: e.id, alias_ids: ['  '], reason: '同一件事' };
    expect((await call('merge_nodes', merge)).error).toBe('alias_ids 至少 1 个');
  });

  it('二十一位同社群成员可以分两页读完，总数不含自己', async () => {
    const { service, store, call } = await graphTools();
    for (let i = 0; i < 22; i++) {
      const p = await service.observePerson('p', String(i));
      await store.upsertPerson({ ...p, communityId: 'c', lastPageRank: 1 / (i + 1) });
    }
    const page = (offset: number) => call('community_peers', { person_id: 'p:0', offset, limit: 20 });
    const first = await page(0);
    expect(first.communitySize).toBe(22);
    expect(first.peers).toHaveLength(20);
    expect(first.pagination).toMatchObject({ total: 21, hasMore: true, hint: expect.stringContaining('或加大 limit') });
    const last = await page(20);
    expect(last.peers).toMatchObject([{ id: 'p:21' }]);
    expect(last.pagination).toMatchObject({ total: 21, hasMore: false });
    expect((await page(21)).pagination).toMatchObject({
      returned: 0,
      hint: expect.stringContaining('最大可用 offset=20'),
    });
  });

  it.each([
    ['search_persons', 'persons', {}],
    ['search_entities', 'entities', {}],
    ['search_events', 'events', {}],
    ['list_edges', 'edges', {}],
    ['timeline', 'items', { node_id: 'onebot:0' }],
    ['recommend_persons', 'recommendations', { node_id: 'onebot:0' }],
    ['gossip', 'events', {}],
    ['shared', 'shared', { a_id: 'onebot:0', b_id: 'onebot:1' }],
    ['community_peers', 'peers', { person_id: 'onebot:0' }],
  ])('%s 一页放不进单条结果的上限时少给几条，照写明的位置接着取，拼起来与放得下时一条不差', async (name, list, args) => {
    const graph = crowd(16, 16);
    const persons = graph.persons.map(p => ({ ...p, communityId: 'c', displayName: `<占位称呼${p.id}>` }));
    const entities = graph.events.map(({ title, sessionScope, ...node }, i) => ({
      ...node,
      id: `en${i}`,
      name: `<占位实体${i}>`,
      summary: '一段占位的摘要。'.repeat(i),
      entityKind: 'thing' as const,
    }));
    const { call } = await graphTools({ ...graph, persons, entities });
    const page = { ...args, limit: 100 };
    const tokens = (out: unknown) => estimateTextTokens(JSON.stringify(out, null, 2));
    const whole = await call(name, page);
    expect(whole[list].length).toBeGreaterThan(9);
    expect(whole.pagination.hasMore).toBe(false);
    // 正好放得下就不少给
    expect(await call(name, page, tokens(whole))).toEqual(whole);
    for (const bound of [Math.ceil(tokens(whole) / 3), 1]) {
      const got: unknown[] = [];
      let more: { offset?: number } | undefined = {};
      while (more) {
        const out = await call(name, { ...page, ...more }, bound);
        const { pagination } = out;
        // 一条也放不下时照给一条，接着取总能往前走
        if (bound > 1) expect(tokens(out)).toBeLessThanOrEqual(bound);
        else expect(out[list]).toHaveLength(1);
        expect(pagination).toMatchObject({ limit: whole.pagination.limit, returned: out[list].length });
        got.push(...out[list]);
        more = pagination.hasMore ? { offset: pagination.nextOffset } : undefined;
        if (more) {
          expect(pagination.nextOffset).toBe(got.length);
          expect(pagination.hint).toContain(`传 offset=${got.length} 翻页`);
          expect(pagination.hint).toContain('加大 limit 也不会多给');
        }
      }
      expect(got).toEqual(whole[list]);
    }
  });

  it('上限一点一点放宽时，一页给的条数一条一条加上去，放得下的都给', async () => {
    const graph = crowd(7, 1);
    // 一条比翻页说明长，多给一条总比少给一条占得多
    const long = graph.persons.map(person => ({ ...person, displayName: '占位称呼'.repeat(20) }));
    const { call } = await graphTools({ ...graph, persons: long });
    const whole = estimateTextTokens(JSON.stringify(await call('search_persons'), null, 2));
    const counts: number[] = [];
    for (let bound = 1; bound <= whole; bound++) {
      const { persons } = await call('search_persons', {}, bound);
      if (persons.length !== counts.at(-1)) counts.push(persons.length);
    }
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('社群算法可覆盖配置，只有有限正数才指定分辨率', async () => {
    const { call, service } = await graphTools();
    const p1 = await service.observePerson('onebot', 'c1', 'C1');
    const p2 = await service.observePerson('onebot', 'c2', 'C2');
    const e = await service.createEvent({ title: '社群事件', sessionScope: 'sess1', evidence: [ev()] });
    for (const pid of [p1.id, p2.id]) {
      await service.addPersonEventEdge({ fromPersonId: pid, toEventId: e.id, role: 'participant', evidence: [ev()] });
    }
    const byConfig = await call('community_overview');
    expect(byConfig.algorithm, '不传 algorithm 应走插件配置').toBe('slpa');
    for (const resolution of [0, Infinity]) {
      expect((await call('community_overview', { resolution })).resolutionMode).toBe('auto');
    }
    const explicit = await call('community_overview', { algorithm: 'leiden', resolution: 2 });
    expect(explicit.effectiveResolution).toBe(2);
    expect(explicit.algorithm).toBe('leiden');
  });
});

describe('plugin-user-relation: event duplicate utils (pure)', () => {
  it('cosineSimilarity: 相等向量=1，正交=0，长度不一致=0', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });

  it('eventJaccard: 按规整后的字符集合算标题，完全相同=1，不相交=0，规整后为空=0', () => {
    const score = (a: string, b: string) => eventJaccard([{ title: a }, { title: b }])(0)(1);
    expect(score('abc', '《A B-C》')).toBe(1);
    expect(score('abc', 'xyz')).toBe(0);
    // {夏,天,炎,热} vs {夏,季,炎,热}：∩=3, ∪=5；重复的字只算一个
    expect(score('夏天炎热热', '夏季炎热')).toBe(3 / 5);
    expect(score('夏季炎热', '夏天炎热热')).toBe(3 / 5);
    expect(score('《》', '「」')).toBe(0);
  });

  it('eventJaccard: 双方都有摘要时标题占 0.6、摘要占 0.4，否则只看标题', () => {
    const against = eventJaccard([
      { title: '爬山', summary: '周末去' },
      { title: '爬山', summary: '周末回' },
      { title: '爬山', summary: ' ' },
      { title: '爬山', summary: '《》' },
      { title: '游泳', summary: '周末去' },
      { title: '爬山' },
    ]);
    const scores = [1, 2, 3, 4, 5].map(against(0));
    expect(scores).toEqual([0.6 + 0.4 * (2 / 4), 1, 0.6, 0.4, 1]);
    expect(against(5)(0)).toBe(1);
  });

  it('computeEventEmbeddingHash: 相同输入相同 hash，不同输入不同 hash，含 summary 差异', () => {
    const h1 = computeEventEmbeddingHash('夏天炎热');
    const h2 = computeEventEmbeddingHash('夏天炎热');
    const h3 = computeEventEmbeddingHash('夏天凉爽');
    const h4 = computeEventEmbeddingHash('夏天炎热', 'extra');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
    expect(typeof h1).toBe('string');
    expect(h1.length).toBeGreaterThan(0);
  });

  it('computeEntityEmbeddingHash: name/summary/entityKind 任一变化 hash 改变；同输入稳定', () => {
    const h1 = computeEntityEmbeddingHash('认知偏差', '一种心理学概念', 'topic');
    const h2 = computeEntityEmbeddingHash('认知偏差', '一种心理学概念', 'topic');
    const h3 = computeEntityEmbeddingHash('认知偏差', '一种心理学概念', 'thing');
    const h4 = computeEntityEmbeddingHash('认知偏差', '修改了摘要', 'topic');
    const h5 = computeEntityEmbeddingHash('不同名字', '一种心理学概念', 'topic');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3); // entityKind 不同 → hash 不同（同名跨 kind 独立 embed）
    expect(h1).not.toBe(h4);
    expect(h1).not.toBe(h5);
    expect(h1.length).toBeGreaterThan(0);
  });

  it('三种事件边的权重和边数按事件端点累加', () => {
    const stats = computeEdgeStats('event', [
      {
        id: 'e1',
        kind: 'event-event',
        fromEventId: 'A',
        toEventId: 'B',
        relationType: 'related',
        directed: false,
        weight: 0.4,
        firstSeenAt: 0,
        lastReinforcedAt: 0,
        evidence: [],
      },
      {
        id: 'e2',
        kind: 'person-event',
        fromPersonId: 'p1',
        toEventId: 'A',
        role: 'participant',
        weight: 0.6,
        firstSeenAt: 0,
        lastReinforcedAt: 0,
        evidence: [],
      },
      {
        id: 'e3',
        kind: 'event-entity',
        fromEventId: 'A',
        toEntityId: 'x1',
        relationType: 'related',
        directed: false,
        weight: 0.2,
        firstSeenAt: 0,
        lastReinforcedAt: 0,
        evidence: [],
      },
    ]);
    expect(stats.get('A')).toEqual({ weightSum: 0.4 + 0.6 + 0.2, edgeCount: 3 });
    expect(stats.get('B')).toEqual({ weightSum: 0.4, edgeCount: 1 });
  });

  it('pickCanonicalByMergeScore（事件簇）: 选 mergeScore 最高，平局取 id 字典序最小', () => {
    const eventById = new Map([
      ['ev-a', { id: 'ev-a', title: 'a', evidence: [{}, {}, {}] }],
      ['ev-b', { id: 'ev-b', title: 'b', evidence: [{}] }],
      ['ev-c', { id: 'ev-c', title: 'c', evidence: [] }],
    ] as unknown as [string, import('../../packages/plugin-user-relation/src/types.js').EventNode][]);
    const stats = new Map([
      ['ev-a', { weightSum: 1, edgeCount: 2 }],
      ['ev-b', { weightSum: 1, edgeCount: 2 }],
      ['ev-c', { weightSum: 0, edgeCount: 0 }],
    ]);
    // ev-a 多 evidence → 0.5*1 + 0.3*1 + 0.2*(3/3) = 1.0；ev-b = 0.5+0.3+0.2*1/3 ≈ 0.867
    expect(pickCanonicalByMergeScore(new Set(['ev-a', 'ev-b', 'ev-c']), eventById, stats)).toBe('ev-a');
    // 完全平局时取字典序最小
    const equalStats = new Map([
      ['z', { weightSum: 1, edgeCount: 1 }],
      ['a', { weightSum: 1, edgeCount: 1 }],
    ]);
    const equalEventById = new Map([
      ['z', { id: 'z', title: 'z', evidence: [{}] }],
      ['a', { id: 'a', title: 'a', evidence: [{}] }],
    ] as unknown as [string, import('../../packages/plugin-user-relation/src/types.js').EventNode][]);
    expect(pickCanonicalByMergeScore(new Set(['z', 'a']), equalEventById, equalStats)).toBe('a');
  });
});

describe('plugin-user-relation: event duplicate consolidation', () => {
  type LLMVerdict = { isSame: boolean; reason: string };
  function mockLLM(verdict: LLMVerdict) {
    const calls: string[] = [];
    const model = {
      id: 'mock',
      providerId: 'mock',
      contextLength: 4096,
      async chat(req: { messages: Array<{ role: string; content: string }> }) {
        calls.push(req.messages.find(m => m.role === 'user')?.content ?? '');
        return { content: JSON.stringify(verdict), done: true };
      },
    };
    return { model, calls };
  }

  it('降级路径：无 embedding + jaccard 高 → LLM 同意 → 真合并', async () => {
    const { service, store } = await makeService();
    const a = await service.createEvent({
      title: '夏天炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1', quote: '今天太热了' })],
    });
    const b = await service.createEvent({
      title: '夏季炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1', quote: '夏天热到不行' })],
    });
    expect(a.id).not.toBe(b.id);
    const { model, calls } = mockLLM({ isSame: true, reason: '同一话题' });
    // biome-ignore lint/suspicious/noExplicitAny: 访问 private _consolidateEventDuplicates 用于单测
    const r = await (service as any)._consolidateEventDuplicates({
      llmModel: model,
      embedding: undefined,
      dryRun: false,
    });
    expect(calls.length).toBe(1);
    expect(r).toMatchObject({ llmVerified: 1, merged: 1, candidateCount: 1, candidates: [] });
    // canonical 留下一个 event
    const remaining = await store.loadAll();
    expect(remaining.events.length).toBe(1);
  });

  it('LLM 否决 → 写 mergeReject 缓存 → 再次运行命中缓存不再调 LLM', async () => {
    const { service } = await makeService();
    await service.createEvent({
      title: '夏天炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    await service.createEvent({
      title: '夏季炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const { model: m1, calls: c1 } = mockLLM({ isSame: false, reason: '不同次发生' });
    // biome-ignore lint/suspicious/noExplicitAny: private 调用
    const r1 = await (service as any)._consolidateEventDuplicates({
      llmModel: m1,
      embedding: undefined,
      dryRun: false,
    });
    expect(c1.length).toBe(1);
    expect(r1.llmRejected).toBe(1);
    expect(r1.merged).toBe(0);

    const { model: m2, calls: c2 } = mockLLM({ isSame: true, reason: 'never called' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r2 = await (service as any)._consolidateEventDuplicates({
      llmModel: m2,
      embedding: undefined,
      dryRun: false,
    });
    expect(c2.length).toBe(0); // 缓存命中，未调 LLM
    expect(r2.llmRejectCacheHits).toBe(1);
    expect(r2.merged).toBe(0);
    const report = await service.findEventDuplicates({ llm: { models: stubLLM('{"isSame":true}'), modelRef: {} } });
    expect(report.candidates).toMatchObject([{ cacheHit: true, llmVerdict: { isSame: false } }]);
  });

  /** 同一会话里的两件事，三个人都参与了两件：结构分约 0.64，过了门槛 0.5 */
  async function sharedEvents(titles: [string, string]) {
    const { service } = await makeService();
    const events = [];
    for (const title of titles)
      events.push(await service.createEvent({ title, sessionScope: 's', evidence: [ev({ sessionId: 's' })] }));
    for (const id of ['p1', 'p2', 'p3']) {
      await service.observePerson('onebot', id);
      for (const e of events)
        await service.addPersonEventEdge({ fromPersonId: `onebot:${id}`, toEventId: e.id, role: 'participant' });
    }
    return service;
  }

  it('同会话内文本无交集且无向量时，结构分按零算，共同参与的人再多也不列为重复事件', async () => {
    const service = await sharedEvents(['春季远足', '夏日游泳']);
    expect((await service.findEventDuplicates()).candidates).toEqual([]);
  });

  it('文本有些相近（字符 Jaccard 不到 0.4）、没有向量时，结构分过了门槛的列为重复事件', async () => {
    const service = await sharedEvents(['周末爬山', '周末聚餐']);
    const { candidates, partial } = await service.findEventDuplicates();
    expect(partial).toBe(false);
    expect(candidates).toEqual([expect.objectContaining({ jaccardScore: 1 / 3, structuralScore: expect.any(Number) })]);
    expect(candidates[0].structuralScore).toBeGreaterThanOrEqual(0.5);
  });

  it('查重给多对事件算结构分时只建一份图索引，各对共用', async () => {
    const { service } = await makeService();
    for (const title of ['夏天炎热', '夏季炎热', '夏日炎热'])
      await service.createEvent({ title, sessionScope: 's', evidence: [ev({ sessionId: 's' })] });
    const built = vi.spyOn(service, 'scorer');
    expect((await service.findEventDuplicates()).candidates).toHaveLength(3);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it('事件两两比的是各自的标题：排在前面的与谁都不像时，后面相近的两件照样列出', async () => {
    const { service, store } = await makeService();
    const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };
    for (const [id, title] of Object.entries({ a: '春季远足', b: '周末爬山', c: '周末爬山去' }))
      await store.upsertEvent({ ...at, id, title, sessionScope: 's' });
    const { candidates } = await service.findEventDuplicates();
    expect(candidates).toEqual([expect.objectContaining({ aId: 'b', bId: 'c', jaccardScore: 4 / 5 })]);
  });

  /** 记下 info 日志的服务 */
  async function loggedService() {
    const info = vi.fn();
    return { ...(await makeService({ ...silentLogger(), info })), logged: () => info.mock.calls.flat().join('\n') };
  }
  const USED_UP = '结构分的扩展次数用完了';

  it('查重时每个事件的标题与摘要各只规整一次，不随事件对数增长', async () => {
    const { service, logged } = await loggedService();
    for (let i = 0; i < 12; i++)
      await service.createEvent({ title: `第${i}场`, summary: `摘要${i}`, sessionScope: 's', evidence: [] });
    const normalize = vi.spyOn(String.prototype, 'normalize');
    onTestFinished(() => normalize.mockRestore());
    await service.findEventDuplicates();
    expect(normalize).toHaveBeenCalledTimes(24);
    expect(logged()).not.toContain(USED_UP);
  });

  it('整次查重的结构分合计用一份扩展上限，用完之后的对只按共同邻居算，日志写明', async () => {
    const { service, store, logged } = await loggedService();
    const now = Date.now();
    const at = { firstSeenAt: now, lastReinforcedAt: now, weight: 0.5, evidence: [] };
    const events = Array.from({ length: 28 }, (_, i) => String.fromCodePoint(0x4e00 + i));
    for (const [i, id] of events.entries())
      await store.upsertEvent({
        ...at,
        id,
        title: `聚餐${id}乙丙`,
        sessionScope: `s${i % 2}`,
        lastMentionedAt: now,
        mentionCount: 1,
      });
    for (let p = 0; p < 40; p++) {
      await service.observePerson('p', String(p));
      for (const id of events)
        await store.upsertEdge({
          ...at,
          id: `${p}-${id}`,
          kind: 'person-event',
          fromPersonId: `p:${p}`,
          toEventId: id,
          role: 'participant',
        });
    }
    const scorer = service.scorer.bind(service);
    const pairs: Array<{ limit?: number; expansions: number; partial: boolean }> = [];
    vi.spyOn(service, 'scorer').mockImplementation(graph => {
      const score = scorer(graph);
      return (from, to, opts) => {
        const result = score(from, to, opts);
        pairs.push({ limit: opts.expansionLimit, expansions: result.expansions, partial: result.partial });
        return result;
      };
    });
    const { candidates, partial } = await service.findEventDuplicates();
    expect(partial).toBe(true);
    // 两个会话作用域各 14 件、91 对，合用一份
    expect(pairs).toHaveLength(182);
    let left = SCORE_EXPANSION_LIMIT;
    for (const { limit, expansions } of pairs) {
      expect(limit).toBe(left);
      left -= expansions;
    }
    expect(left).toBe(0);
    expect(pairs[0].partial).toBe(false);
    expect(pairs.at(-1)).toMatchObject({ limit: 0, expansions: 0, partial: true });
    // 四十个共同参与的人：只按共同邻居算也远过结构分的门槛
    expect(candidates).toHaveLength(182);
    expect(Math.min(...candidates.map(c => c.structuralScore))).toBeGreaterThan(0.9);
    expect(logged()).toContain(USED_UP);
    // 整理找重复事件也带出这一项，记进最近一次整理；没配模型时整理不找
    const answer = async () => ({ content: '{"isSame":false}' });
    const instance = { id: 'stub', capabilities: ['chat'], chat: answer } as unknown as LLMModel;
    const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
    for (const [opts, eventDuplicatesPartial] of [
      [{ autoLink: true, llm }, true],
      [{ autoLink: true }, false],
    ] as const) {
      expect(await service.consolidate(opts)).toMatchObject({ eventDuplicatesPartial });
      expect(service.getLastConsolidateInfo()?.counts).toMatchObject({ eventDuplicatesPartial });
    }
  });

  it('sessionScope 隔离：相同 title 跨 scope 不进同一池 → 无候选', async () => {
    const { service } = await makeService();
    await service.createEvent({
      title: '炎热天气',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    await service.createEvent({
      title: '炎热天气',
      sessionScope: 'S2',
      evidence: [ev({ sessionId: 'S2' })],
    });
    const { model, calls } = mockLLM({ isSame: true, reason: 'should not be called' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r = await (service as any)._consolidateEventDuplicates({
      llmModel: model,
      embedding: undefined,
      dryRun: false,
    });
    expect(calls.length).toBe(0);
    expect(r.candidateCount).toBe(0);
    expect(r.merged).toBe(0);
  });

  it('会话事件与 global 事件标题规整后相同：模型判不是同一件事时不合并、记进否决缓存，下次命中缓存不再问', async () => {
    const { service, store } = await makeService();
    const hub = await service.createEvent({ title: '炎热天气', sessionScope: 'global', evidence: [ev({})] });
    const local = await service.createEvent({
      title: '炎热 天气',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const { model, calls } = mockLLM({ isSame: false, reason: '不是同一次' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r1 = await (service as any)._consolidateEventDuplicates({ llmModel: model, dryRun: false });
    expect(calls).toHaveLength(1);
    expect([r1.llmRejected, r1.merged]).toEqual([1, 0]);
    expect((await store.loadAll()).events.map(e => e.id).sort()).toEqual([hub.id, local.id].sort());

    const { model: again, calls: againCalls } = mockLLM({ isSame: true, reason: '不该问到' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r2 = await (service as any)._consolidateEventDuplicates({ llmModel: again, dryRun: false });
    expect(againCalls).toEqual([]);
    expect([r2.llmRejectCacheHits, r2.merged]).toEqual([1, 0]);
  });

  it('会话事件与 global 事件标题规整后相同：模型判是同一件事时会话事件并进 global 事件', async () => {
    const { service, store } = await makeService();
    const hub = await service.createEvent({ title: '炎热天气', sessionScope: 'global', evidence: [ev({})] });
    await service.createEvent({
      title: '炎热 天气',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' }), ev({ sessionId: 'S1' }), ev({ sessionId: 'S1' })],
    });
    const { model, calls } = mockLLM({ isSame: true, reason: '同一件事' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r = await (service as any)._consolidateEventDuplicates({ llmModel: model, dryRun: false });
    expect(calls).toHaveLength(1);
    expect([r.llmVerified, r.merged]).toEqual([1, 1]);
    const remaining = (await store.loadAll()).events;
    expect(remaining.map(e => [e.id, e.sessionScope])).toEqual([[hub.id, 'global']]);
    expect(remaining[0].aliases).toContain('炎热 天气');
  });

  it('dryRun=true：候选可见但不真合并', async () => {
    const { service, store } = await makeService();
    await service.createEvent({
      title: '夏天炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    await service.createEvent({
      title: '夏季炎热',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const { model } = mockLLM({ isSame: true, reason: 'yes' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r = await (service as any)._consolidateEventDuplicates({
      llmModel: model,
      embedding: undefined,
      dryRun: true,
    });
    expect(r.candidates).toMatchObject([{ cosineScore: null, fusedScore: null }]);
    expect(r.llmVerified).toBe(1);
    expect(r.merged).toBe(0);
    const remaining = await store.loadAll();
    expect(remaining.events.length).toBe(2);
  });

  it('embedding 路径：cos+struct 融合达阈值 → 合并', async () => {
    const { service } = await makeService();
    await service.createEvent({
      title: '夏日游泳',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    await service.createEvent({
      title: '秋天散步',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const embedding = {
      // 所有文本映射到同一向量 → cos=1
      async embed(_t: string) {
        return [1, 0, 0];
      },
    };
    const { model, calls } = mockLLM({ isSame: true, reason: '同事件' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r = await (service as any)._consolidateEventDuplicates({
      llmModel: model,
      embedding,
      dryRun: false,
    });
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain('cos 1.00');
    expect(calls[0]).toContain('fused 0.70');
    expect(r.llmVerified).toBe(1);
    expect(r.merged).toBe(1);
  });

  it('embedding 路径：fused 不达阈但 jaccard 兜底仍进 LLM 评审（修「缸中之脑」类孤立漏并）', async () => {
    const { service } = await makeService();
    // 模拟「缸中之脑技术的讨论」vs「缸中之脑的讨论」：标题字符高度重叠（jaccard ≥ 0.4），
    // 两事件孤立无共邻 → struct=0；即使 cos≈0.9，新公式 fused=0.7·0.9+0.3·0=0.63 仍 < 默认 0.7。
    // 旧实现 embedding 可用时完全忽略 jaccard → 漏并；新实现 jaccard 兜底应让它进 LLM。
    await service.createEvent({
      title: '缸中之脑技术的讨论',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    await service.createEvent({
      title: '缸中之脑的讨论',
      sessionScope: 'S1',
      evidence: [ev({ sessionId: 'S1' })],
    });
    const embedding = {
      async embed(t: string) {
        // 两文本映射到几乎同向但非全等的向量
        return t.includes('技术') ? [1, 0.2, 0] : [1, 0, 0];
      },
    };
    const { model, calls } = mockLLM({ isSame: true, reason: '同事件' });
    // biome-ignore lint/suspicious/noExplicitAny: private
    const r = await (service as any)._consolidateEventDuplicates({
      llmModel: model,
      embedding,
      dryRun: false,
    });
    expect(calls.length).toBe(1);
    expect(r.llmVerified).toBe(1);
    expect(r.merged).toBe(1);
  });
});

it('未知种类的实体不进入节点表，按范围读图时同编号事件不能保留悬空边和孤立人物', async () => {
  const { service, mem } = await makeService();
  const p = await service.observePerson('p', 'u');
  const en = await service.createEntity({ name: '春游', entityKind: 'topic', evidence: [ev()] });
  await service.addPersonEntityEdge({ fromPersonId: p.id, toEntityId: en.id, role: 'mentioned', evidence: [ev()] });
  await mem.saveMetadata(RELATION_NAMESPACE, `entity:${en.id}`, { ...en, entityKind: 'invalid' });
  const snap = await new RelationStore(fixedRef(mem), silentLogger()).loadAll();
  expect(snap.entities).toEqual([]);
  const other = await service.createEvent({ title: '同编号事件', sessionScope: 'sess1', evidence: [ev()] });
  const graph = takenGraph({ ...snap, events: [{ ...other, id: en.id }] }, () => true);
  expect(graph).toMatchObject({ persons: [], edges: [], events: [{ id: en.id }] });
});

it.each(['leiden', 'louvain'] as const)('%s 按实际分辨率划分社群并报告上下限', async algorithm => {
  const { service } = await makeService();
  const a = await service.observePerson('p', 'a');
  const b = await service.observePerson('p', 'b');
  await service.addPersonPersonEdge({ fromPersonId: a.id, toPersonId: b.id, relationType: 'friend' });
  for (const [resolution, effectiveResolution, numCommunities] of [
    [120, 100, 2],
    [0.001, 0.01, 1],
    [3, 3, 2],
  ]) {
    const report = service.getCommunityOverview({ algorithm, resolution, graph: await service.loadAll() });
    expect(report).toMatchObject({ effectiveResolution, numCommunities });
  }
});

it('按范围读图时人际边缺发起人也不保留另一端', async () => {
  const { service } = await makeService();
  const to = await service.observePerson('p', 'b');
  await service.addPersonPersonEdge({
    fromPersonId: 'p:a',
    toPersonId: to.id,
    relationType: 'friend',
    evidence: [ev()],
  });
  expect(takenGraph(await service.loadAll(), () => true)).toMatchObject({ persons: [], edges: [] });
});

it('随机实体的层级候选与逐对匹配的结果和顺序一致，跳过双向已有关系', async () => {
  const { service, store } = await makeService();
  const random = mulberry32(612);
  const base = await service.createEntity({ name: '周刊', entityKind: 'work', evidence: [] });
  const names = ['Ａ周刊', 'A周刊东版', 'a_周刊西版', '《a周刊》', 'A周刊东版增刊', '短', '南分社'];
  for (let i = 0; i < 60; i++) {
    const name = names[Math.floor(random() * names.length)] + ['', '附册', `第${i}期`][i % 3];
    await store.upsertEntity({ ...base, id: `work-${i}`, name });
  }
  for (let i = 0; i < 45; i++) {
    const a = Math.floor(random() * 60),
      b = Math.floor(random() * 60);
    if (a !== b)
      await service.addEntityEntityEdge({
        fromEntityId: `work-${a}`,
        toEntityId: `work-${b}`,
        relationType: 'related',
      });
  }
  const { entities, edges } = await service.loadAll();
  const expected: string[][] = [];
  for (const parent of entities) {
    const name = normalizeName(parent.name);
    if (name.length < 3) continue;
    for (const child of entities) {
      const other = normalizeName(child.name);
      if (other.length <= name.length || !other.includes(name)) continue;
      if (
        edges.some(
          e =>
            e.kind === 'entity-entity' &&
            ((e.fromEntityId === parent.id && e.toEntityId === child.id) ||
              (e.fromEntityId === child.id && e.toEntityId === parent.id)),
        )
      )
        continue;
      expected.push([parent.name, child.name]);
    }
  }
  const actual: string[][] = [];
  const models = stubLLM(async request => {
    for (const match of String(request.messages[1].content).matchAll(
      /父实体：(.*?)（work） ← 子实体候选：(.*?)（work）/g,
    ))
      actual.push([match[1], match[2]]);
    return { content: '[]' };
  });
  const report = await service.consolidate({ llm: { models, modelRef: {} } });
  expect(expected.length).toBeGreaterThan(0);
  expect(report.entityHierarchyCandidates).toBe(expected.length);
  expect(actual).toEqual(expected);
});

it('等长且无包含关系的实体从 300 增至 1200，整理中位耗时不应超过八倍', async () => {
  const sample = async (n: number) => {
    const { service, store } = await makeService();
    const name = (i: number) => `《示例周刊》第${String(i).padStart(4, '0')}期`;
    const seed = await service.createEntity({ name: name(0), entityKind: 'work', evidence: [] });
    for (let i = 1; i < n; i++) await store.upsertEntity({ ...seed, id: crypto.randomUUID(), name: name(i) });
    expect((await service.loadAll()).entities).toHaveLength(n);
    return async () => {
      const start = performance.now();
      const report = await service.consolidate({});
      const time = performance.now() - start;
      expect(report.entityHierarchyCandidates).toBe(0);
      return time;
    };
  };
  const small = await sample(300),
    large = await sample(1200);
  await small();
  await large();
  const a: number[] = [],
    b: number[] = [];
  for (let i = 0; i < 3; i++) {
    a.push(await small());
    b.push(await large());
  }
  const median = (samples: number[]) => samples.sort((x, y) => x - y)[1];
  const ratio = median(b) / median(a);
  expect(ratio, JSON.stringify({ small: a, large: b })).toBeLessThanOrEqual(8);
}, 30000);
