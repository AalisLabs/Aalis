import { describe, expect, it } from 'vitest';
import type { EmbeddingService } from '../../packages/api-embedding/src/index.js';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { RelationService, type RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { EntityNode, RelationGraphSnapshot } from '../../packages/plugin-user-relation/src/types.js';
import { ref } from '../fixtures/service-ref.js';
import {
  addEntityEntityEdge,
  addEventEntityEdge,
  addPersonEntityEdge,
  createEntity,
  createEvent,
  ev,
  getEntity,
  getEvent,
  makeStore,
  mergeAlias,
  observePerson,
  putEntity,
  putEvent,
  reinforceEntity,
  reinforceEvent,
} from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// consolidate「落笔核实况」不变量——僵尸节点复活 + 重复铸边回归。
//
// 事故（真机 2026-08，「表情包星形」）：consolidate 的批量范式让整个 pass 共用
// pass 开头快照；真合并物理删除节点后，同 pass 后续阶段（embedding hash / summary /
// PageRank 回写）拿快照旧拷贝 spread 整个节点写回 → 已删节点复活。僵尸节点使
// consolidate 每 7 分钟重判同一批对（4 天 2669 次 LLM 判定），反复铸 part-of 边
// （同一对最多 34 次）；铸边又查旧快照 + 直写绕过门面 → 同 pass 同边 ×9 份。
//
// 两条不变量（由本文件定格）：
//   1. 「删了就是删了」：等向量、等摘要回来再写时，以此刻图里的为基底；图里已经没有的不写。
//   2. 「铸边以此刻的图为准」：判成层级后看此刻的图，端点没了就不落边，两端之间任一方向已有层级边时不另建。
// ════════════════════════════════════════════════════════════

async function makeService(logger: Logger = silentLogger()) {
  const { store } = await makeStore();
  return { store, service: new RelationService(store, logger) };
}

function expectLiveRelations(after: RelationGraphSnapshot) {
  const alive = new Set(after.entities.map(n => n.id));
  for (const e of after.edges) {
    if (e.kind !== 'entity-entity') continue;
    expect(alive.has(e.fromEntityId)).toBe(true);
    expect(alive.has(e.toEntityId)).toBe(true);
  }
}

/** 整理的模型替身：别名核验一律判成 verdict */
const judging = (verdict: 'same' | 'different') => ({
  models: ref<LLMModel>([
    {
      instance: {
        id: 'stub',
        capabilities: ['chat'],
        chat: async () => ({ content: JSON.stringify({ verdict, reason: '理由' }) }),
      } as unknown as LLMModel,
      contextId: 'stub/consolidate',
    },
  ]),
  modelRef: {},
});
const AGREEING_LLM = judging('same');

describe('整理算向量的途中图变了：照此刻的图写回', () => {
  /** 整理给第一个实体算向量时做 meanwhile */
  async function duringEmbed(meanwhile: (ctx: { store: RelationStore; ids: string[] }) => Promise<unknown>) {
    const { store } = await makeStore();
    const nodes = await Promise.all(
      ['橘猫', '柯基', '海岛'].map(name => createEntity(store, { name, entityKind: 'thing', evidence: [ev()] })),
    );
    const ids = nodes.map(node => node.id);
    let done = false;
    const embed = async () => {
      if (!done) {
        done = true;
        await meanwhile({ store, ids });
      }
      return [1, 0];
    };
    const embedding = ref<EmbeddingService>([{ contextId: 'vector', instance: { modelId: 'm', embed } }]);
    await new RelationService(store, silentLogger(), embedding).consolidate({
      autoLink: true,
      llm: judging('different'),
    });
    return { store, ids };
  }

  it('并掉了的不活过来，也不留下它的向量', async () => {
    const { store, ids } = await duringEmbed(({ store, ids: [a, b] }) =>
      mergeAlias(store, { aliasId: a, canonicalId: b, kind: 'entity' }),
    );
    expect(await getEntity(store, ids[0])).toBeUndefined();
    expect((await getEntity(store, ids[1]))?.aliases).toEqual(['橘猫']);
    expect(await store.memory.listMetadataKeys('user-relation-vec')).not.toContain(`entity:${ids[0]}`);
  });

  it('改了名的留着新名，只添上向量的指纹', async () => {
    const { store, ids } = await duringEmbed(({ store, ids: [a] }) =>
      new RelationService(store, silentLogger()).renameNode({ kind: 'entity', id: a, newName: '大橘' }),
    );
    const live = await getEntity(store, ids[0]);
    expect(live).toMatchObject({ name: '大橘', aliases: ['橘猫'] });
    expect(live?.embeddingHash).toBeDefined();
  });
});

describe('整理判成层级与遗留数据整理（重复铸边回归）', () => {
  it('(3c) 遗留数据整理在真合并后按实况运行：不删活边、不把死端点写回', async () => {
    const { store, service } = await makeService();
    // 存量形态：两个同名实体（绕过 createEntity 的建时合并，直写 store 模拟历史遗留数据）
    const mkEntity = (aliases: string[]): EntityNode => ({
      id: globalThis.crypto.randomUUID(),
      entityKind: 'work',
      name: '三角洲行动',
      aliases,
      firstSeenAt: Date.now(),
      lastReinforcedAt: Date.now(),
      lastMentionedAt: Date.now(),
      mentionCount: 1,
      weight: 0.5,
      evidence: [ev()],
    });
    const x = mkEntity([]);
    const y = mkEntity(['DeltaForce', '三角洲']);
    await putEntity(store, x);
    await putEntity(store, y);
    // Y 挂的边多、权重高，整理按合并分挑它留下：X 被真合并删掉，事件对 X 的边改指 Y
    for (const userId of ['10001', '10002', '10003']) {
      const p = await observePerson(service, 'qq', userId);
      await addPersonEntityEdge(service, {
        fromPersonId: p.id,
        toEntityId: y.id,
        role: 'enthusiast',
        weight: 0.9,
        evidence: [ev({ messageIds: [`y-${userId}`] })],
      });
    }
    // 两条边各有一条不同的证据，折叠时必须写回，才能检查写回的端点是否仍在图中。
    const e1 = await createEvent(service, { title: '绝密航天翻车对局', sessionScope: 'global', evidence: [] });
    await addEventEntityEdge(service, {
      fromEventId: e1.id,
      toEntityId: x.id,
      relationType: 'part-of',
      evidence: [ev({ messageIds: ['p1'] })],
    });
    await addEventEntityEdge(service, {
      fromEventId: e1.id,
      toEntityId: x.id,
      relationType: 'about',
      evidence: [ev({ messageIds: ['a1'] })],
    });

    await service.consolidate({ autoLink: true, llm: AGREEING_LLM });

    const after = await service.loadAll();
    // 同名实体只剩一份 canonical
    const remaining = after.entities.filter(n => n.name === '三角洲行动');
    expect(remaining).toHaveLength(1);
    const canonicalId = remaining[0].id;
    expect(canonicalId, '名字相同没有方向依据时按合并分挑留下的一方').toBe(y.id);
    // 全图零悬空：所有边的实体端点都活着（事故形态：(3c) 把死端点 X 写回活边）
    const entityIds = new Set(after.entities.map(n => n.id));
    for (const edge of after.edges) {
      if (edge.kind === 'event-entity') expect(entityIds.has(edge.toEntityId)).toBe(true);
      if (edge.kind === 'entity-entity') {
        expect(entityIds.has(edge.fromEntityId)).toBe(true);
        expect(entityIds.has(edge.toEntityId)).toBe(true);
      }
    }
    // 事件与 canonical 的挂载存活，且被 (3c) 折叠为一条 part-of（不是净丢失）
    const ee = after.edges.filter(e => e.kind === 'event-entity' && e.fromEventId === e1.id);
    expect(ee).toHaveLength(1);
    expect(ee[0].kind === 'event-entity' && ee[0].toEntityId).toBe(canonicalId);
    expect(ee[0].kind === 'event-entity' && ee[0].relationType).toBe('part-of');
  });

  it.each([
    ['已有没带证据的 part-of 边', ['part-of']],
    ['已有没带证据的反向 contains 边', ['contains']],
    ['核验期间删掉了一端', []],
  ])('%s：模型判成层级时不另建边', async (state, expected) => {
    const { service } = await makeService();
    const c = await createEntity(service, { name: '猪猪表情包', entityKind: 'thing', evidence: [ev()] });
    const p = await createEntity(service, { name: '表情包', entityKind: 'thing', evidence: [ev()] });
    const [relationType] = expected;
    if (relationType) {
      const [from, to] = relationType === 'part-of' ? [c, p] : [p, c];
      await addEntityEntityEdge(service, { fromEntityId: from.id, toEntityId: to.id, relationType });
    }
    const chat = async () => {
      if (state === '核验期间删掉了一端') await service.removeNode('entity', c.id);
      return { content: '{"verdict": "hierarchy", "parent": "A", "reason": "子部分"}' };
    };
    const r = await service.consolidate({
      autoLink: true,
      skipLowScorePairs: false,
      llm: {
        models: ref([
          { instance: { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel, contextId: 'stub' },
        ]),
        modelRef: {},
      },
    });
    expect(r.aliasCandidates).toHaveLength(1);
    expect(r.entityHierarchyEdgesCreated).toBe(0);
    const { edges } = await service.loadAll();
    expect(edges.map(e => e.kind === 'entity-entity' && e.relationType)).toEqual(expected);
  });
});

describe('user-relation consolidate 严格等价段：本 pass 已被真合并删除的成员', () => {
  it('三个同名实体收敛为一个，挂载边全部改指存活者，且不为已被真合并删除的成员铸 is-alias-of 边', async () => {
    const { store, service } = await makeService();
    for (let i = 0; i < 3; i++) {
      // 直写 store 造同名实体，绕开 createEntity 的建时去重
      const node: EntityNode = {
        id: globalThis.crypto.randomUUID(),
        entityKind: 'work',
        name: '三角洲行动',
        aliases: [],
        firstSeenAt: Date.now(),
        lastReinforcedAt: Date.now(),
        lastMentionedAt: Date.now(),
        mentionCount: 1,
        weight: 0.5,
        evidence: [ev()],
      };
      await putEntity(store, node);
      const p = await observePerson(service, 'qq', `1000${i}`);
      await addPersonEntityEdge(service, {
        fromPersonId: p.id,
        toEntityId: node.id,
        role: 'enthusiast',
        evidence: [ev({ messageIds: [`m${i}`] })],
      });
    }

    await service.consolidate({ autoLink: true, llm: AGREEING_LLM });

    const after = await service.loadAll();
    expect(after.entities).toHaveLength(1);
    const survivorId = after.entities[0].id;
    const personEdges = after.edges.filter(e => e.kind === 'person-entity');
    expect(personEdges).toHaveLength(3);
    for (const e of personEdges) expect(e.kind === 'person-entity' && e.toEntityId).toBe(survivorId);
    // 全图零悬空：三成员组里必有「一端已在本 pass 被真合并删掉」的对，不得按快照旧拷贝给它铸 is-alias-of 边
    expectLiveRelations(after);
  });

  it('跨组吸收：成员已在另一同名组被并掉时，它在本组的那一对换成留下的那个，同一轮并完', async () => {
    const { store, service } = await makeService();
    const mk = (id: string, name: string, aliases: string[]): EntityNode => ({
      id,
      entityKind: 'work',
      name,
      aliases,
      firstSeenAt: Date.now(),
      lastReinforcedAt: Date.now(),
      lastMentionedAt: Date.now(),
      mentionCount: 1,
      weight: 0.5,
      evidence: [ev()],
    });
    // 写入顺序决定分组顺序：先处理「甲」组 (X, Y)，合并分相同时按 id 挑 X 留下，Y 并入 X 后被删；
    // 随后「乙」组 (Z, Y) 的 Y 已经并进 X，问的是 Z 与 X
    await putEntity(store, mk('e-1', '甲', ['x1', 'x2'])); // X
    await putEntity(store, mk('e-2', '乙', [])); // Z
    await putEntity(store, mk('e-3', '乙', ['甲'])); // Y

    await service.consolidate({ autoLink: true, llm: AGREEING_LLM });

    const after = await service.loadAll();
    expect(after.entities.map(n => n.id)).toEqual(['e-1']);
    expect(after.entities[0].aliases).toContain('乙');
    expectLiveRelations(after);
  });

  it('mergeAlias 遇到已删除的节点是空操作：死节点在 alias 或 canonical 位置都不改写活节点的边', async () => {
    const { store, service } = await makeService();
    const live = await createEntity(service, { name: '活实体', entityKind: 'thing', evidence: [ev()] });
    const dead = await createEntity(service, { name: '已删实体', entityKind: 'thing', evidence: [ev()] });
    const p = await observePerson(service, 'qq', '10000');
    await addPersonEntityEdge(service, {
      fromPersonId: p.id,
      toEntityId: live.id,
      role: 'enthusiast',
      evidence: [ev()],
    });
    await service.removeNode('entity', dead.id);
    const edgesBefore = (await store.loadAll()).edges;

    for (const [aliasId, canonicalId] of [
      [dead.id, live.id],
      [live.id, dead.id],
    ]) {
      const r = await mergeAlias(service, { aliasId, canonicalId, kind: 'entity' });
      expect(r).toBeUndefined();
    }
    expect((await store.loadAll()).edges).toEqual(edgesBefore);
    expect(await getEntity(store, live.id)).toBeDefined();
  });
});

function auditLogger() {
  const warns: string[] = [];
  const logger = silentLogger();
  logger.warn = (...a: unknown[]) => void warns.push(a.map(String).join(' '));
  return { warns, logger };
}

describe('user-relation reinforceEntity 身份锁', () => {
  it('patch.entityKind 不改已有实体的类别；强化本身照常生效', async () => {
    const { store, service } = await makeService();
    const e = await createEntity(service, { name: '北京', entityKind: 'work', evidence: [ev()] });

    await reinforceEntity(service, e.id, { name: '北京', entityKind: 'place', evidence: [ev({ messageIds: ['m2'] })] });
    const after = await getEntity(store, e.id);
    expect(after?.entityKind).toBe('work');
    expect(after?.evidence).toHaveLength(2);

    // normalizeName 后等价（去掉书名号）的写法允许替换展示名
    await reinforceEntity(service, e.id, { name: '《北京》' });
    expect((await getEntity(store, e.id))?.name).toBe('《北京》');
  });

  it('名字与已有实体的名字、别名都不等价：编号指的不是这个实体，不写入、交回 undefined、记审计', async () => {
    const { warns, logger } = auditLogger();
    const { store, service } = await makeService(logger);
    const e = await createEntity(service, {
      name: '莫干山',
      entityKind: 'place',
      summary: '浙北的山',
      evidence: [ev()],
    });
    const before = await getEntity(store, e.id);

    const r = await reinforceEntity(service, e.id, {
      name: '天目山',
      aliases: ['天目山竹林步道'],
      summary: '上周六实际徒步地点',
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(r).toBeUndefined();
    expect(await getEntity(store, e.id)).toEqual(before);
    expect(warns.filter(w => w.includes('不是这个实体'))).toHaveLength(1);
  });

  it('名字等于已有实体的一个别名：算同一个实体，照常强化，展示名不变', async () => {
    const { store, service } = await makeService();
    const e = await createEntity(service, {
      name: '三角洲行动',
      aliases: ['三角洲'],
      entityKind: 'work',
      evidence: [ev()],
    });

    const r = await reinforceEntity(service, e.id, { name: '三角洲', evidence: [ev({ messageIds: ['m2'] })] });
    expect(r?.id).toBe(e.id);
    const after = await getEntity(store, e.id);
    expect(after?.name).toBe('三角洲行动');
    expect(after?.evidence).toHaveLength(2);
  });
});

it('整理各步看得到前一步改的：重写摘要时同一件事只列一次，推断层级按新摘要，挂上父实体的不再推断共同父实体', async () => {
  const { store, service } = await makeService();
  const [parent] = await Promise.all(
    ['三角洲', '三角洲甲', '三角洲乙'].map(name =>
      createEntity(service, { name, entityKind: 'work', evidence: [ev()] }),
    ),
  );
  await putEntity(store, { ...parent, id: `${parent.id}-2` });
  const event = await createEvent(service, { title: '开服', sessionScope: 'global', evidence: [ev()] });
  for (const relationType of ['about', 'uses'])
    await addEventEntityEdge(service, { fromEventId: event.id, toEntityId: parent.id, relationType });
  // 同名的另一个并进来，摘要随之重写
  const asked: string[] = [];
  const chat = async ({ messages }: ChatModelRequest) => {
    const prompt = String(messages[1].content);
    asked.push(prompt);
    if (prompt.startsWith('实体名称')) return { content: '新摘要' };
    if (!prompt.startsWith('请判断以下')) return { content: '{"verdict": "same", "reason": "同名"}' };
    return { content: JSON.stringify({ pairs: [0, 1].map(index => ({ index, isPartOf: true })) }) };
  };
  const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
  const result = await service.consolidate({
    autoLink: true,
    llm: { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} },
    lowScoreThreshold: 2,
  });
  expect(asked).toHaveLength(3);
  expect(asked[1].match(/- 开服/g)).toHaveLength(1);
  expect(asked[2]).toContain('三角洲（work，新摘要）');
  expect(result).toMatchObject({ entityHierarchyEdgesCreated: 2, lateralParentCandidates: 0 });
});

it('整理各步看得到前一步改的：重写摘要按折叠后的边，推断层级按新摘要，挂上父实体的不再推断共同父实体', async () => {
  const { store, service } = await makeService();
  const [parent] = await Promise.all(
    ['三角洲', '三角洲甲', '三角洲乙'].map(name =>
      createEntity(service, { name, entityKind: 'work', evidence: [ev()] }),
    ),
  );
  await putEntity(store, { ...parent, summary: '旧摘要', summaryStale: true });
  const event = await createEvent(service, { title: '开服', sessionScope: 'global', evidence: [ev()] });
  for (const relationType of ['about', 'uses'])
    await addEventEntityEdge(service, { fromEventId: event.id, toEntityId: parent.id, relationType });
  const asked: string[] = [];
  const chat = async ({ messages }: ChatModelRequest) => {
    const prompt = String(messages[1].content);
    asked.push(prompt);
    if (prompt.startsWith('实体名称')) return { content: '新摘要' };
    return { content: JSON.stringify({ pairs: [0, 1].map(index => ({ index, isPartOf: true })) }) };
  };
  const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
  const result = await service.consolidate({
    autoLink: true,
    llm: { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} },
    lowScoreThreshold: 2,
  });
  expect(asked).toHaveLength(2);
  expect(asked[0].match(/- 开服/g)).toHaveLength(1);
  expect(asked[1]).toContain('三角洲（work，新摘要）');
  expect(result).toMatchObject({ entityHierarchyEdgesCreated: 2, lateralParentCandidates: 0 });
});

describe('user-relation reinforceEvent 认事件', () => {
  it('标题与这件事的标题、别名都对不上：编号指的不是这件事，不写入、交回 undefined、记审计', async () => {
    const { warns, logger } = auditLogger();
    const { store, service } = await makeService(logger);
    const e = await createEvent(service, {
      title: '大刘和阿凯吵翻',
      summary: '两人为借钱的事吵翻',
      category: 'conflict',
      sessionScope: 'sess1',
      evidence: [ev()],
    });
    const before = await getEvent(store, e.id);

    const r = await reinforceEvent(service, e.id, {
      title: '大刘赔钱和好',
      summary: '大刘把钱还了，两人和好',
      category: 'collaboration',
      evidence: [ev({ messageIds: ['m2'] })],
    });
    expect(r).toBeUndefined();
    expect(await getEvent(store, e.id)).toEqual(before);
    expect(warns.filter(w => w.includes('不是这件事'))).toHaveLength(1);
  });

  it('标题规整后相同：照常强化，展示写法换成给的', async () => {
    const { store, service } = await makeService();
    const e = await createEvent(service, { title: '星图 上线', sessionScope: 'sess1', evidence: [ev()] });

    const r = await reinforceEvent(service, e.id, { title: '星图上线', evidence: [ev({ messageIds: ['m2'] })] });
    expect(r?.id).toBe(e.id);
    const after = await getEvent(store, e.id);
    expect(after?.title).toBe('星图上线');
    expect(after?.evidence).toHaveLength(2);
  });

  it('标题等于这件事的一个别名：算同一件事，照常强化，标题不变', async () => {
    const { store, service } = await makeService();
    const created = await createEvent(service, { title: '莫干山徒步', sessionScope: 'sess1', evidence: [ev()] });
    const e = { ...created, aliases: ['周六徒步'] };
    await putEvent(store, e);

    const r = await reinforceEvent(service, e.id, { title: '周六徒步', evidence: [ev({ messageIds: ['m2'] })] });
    expect(r?.id).toBe(e.id);
    const after = await getEvent(store, e.id);
    expect(after?.title).toBe('莫干山徒步');
    expect(after?.evidence).toHaveLength(2);
  });
});
