import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { type ChatModelRequest, estimateTextTokens, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memorySqlite from '../../packages/plugin-memory-sqlite/src/index.js';
import { HIERARCHY_BATCH } from '../../packages/plugin-user-relation/src/consolidate-llm.js';
import userRelationPlugin, { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { ev, makeStore } from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 整理里的实体层级推断：名字互相包含的候选分批问模型，一批没判成不牵连别的批；判了不从属的记进否决缓存，两端的名称、类别与证据都没变时
// 不再问。
// ════════════════════════════════════════════════════════════

const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };
const PARENT = '三角洲行动';
const numbered = (i: number) => String(i).padStart(3, '0');
const childNames = (count: number) =>
  Array.from({ length: count }, (_, i) => `${PARENT}${i % 2 ? '周边' : '关卡'}${numbered(i)}`);
const childId = (i: number) => `c${numbered(i)}`;
/** 父实体 p 与名字包含它的 c000、c001……：彼此之间都没有边，子实体的名字互不包含 */
async function seed(store: RelationStore, names: string[]) {
  await store.upsertEntity({ ...at, id: 'p', name: PARENT, entityKind: 'work' });
  for (const [i, name] of names.entries())
    await store.upsertEntity({ ...at, id: childId(i), name, entityKind: 'work' });
}

/** 一次提问里各对的子实体候选，按编号的次序 */
const childrenIn = (request: ChatModelRequest) =>
  [...String(request.messages[1].content).matchAll(/^\[\d+\] 父实体：.*? ← 子实体候选：(.*?)（/gm)].map(
    ([, name]) => name,
  );

/** 叫「关卡」的从属于父实体，别的都不是 */
const isLevel = (name: string) => name.includes('关卡');
/** 提示要求 20 字以内，照两倍长写 */
const REASON = '占'.repeat(40);
const verdicts = (children: string[], isPartOf: (name: string) => unknown = isLevel) =>
  JSON.stringify({ pairs: children.map((name, index) => ({ index, isPartOf: isPartOf(name), reason: REASON })) });

/** 层级推断的替身，asked 记每次提问的各对；answer 换掉回话，缺省照 isLevel 判 */
function judging(answer: (children: string[], turn: number) => unknown = children => verdicts(children)) {
  const asked: string[][] = [];
  const chat = async (request: ChatModelRequest) => {
    const children = childrenIn(request);
    asked.push(children);
    return { content: (await answer(children, asked.length)) as string };
  };
  const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
  return { asked, options: { llm: { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} } } };
}

async function world(names: string[], signal?: AbortSignal) {
  const { mem, store } = await makeStore();
  await seed(store, names);
  const warn = vi.fn();
  const service = new RelationService(store, { ...silentLogger(), warn }, undefined, signal);
  /** 已挂到父实体下的子实体，按 id 的次序 */
  const linked = async () => {
    const { edges, entities } = await store.loadAll();
    const children = new Set(
      edges.flatMap(e =>
        e.kind === 'entity-entity' && e.relationType === 'part-of' && e.toEntityId === 'p' ? [e.fromEntityId] : [],
      ),
    );
    return entities.filter(e => children.has(e.id)).map(e => e.name);
  };
  const rejects = async () => (await mem.listMetadataKeys('user-relation')).filter(k => k.startsWith('merge-reject:'));
  return { store, service, warn, linked, rejects };
}

/** 真插件与真盘上的数据库装进 App，整理用的模型一次至多回 4096 token，写到上限就停 */
async function boot(dir: string) {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await registerHubs(app);
  const root = app.bind({ provide, memory });
  root.provide.use(storage, {
    resolveLocalPath: async () => join(dir, 'aalis.db'),
  } as unknown as StorageService);
  const asked: string[] = [];
  const chat = async (request: ChatModelRequest) => {
    const children = childrenIn(request);
    asked.push(...children);
    const content = verdicts(children);
    return estimateTextTokens(content) > 4096
      ? { content: content.slice(0, 4096), finishReason: 'length' }
      : { content, finishReason: 'stop' };
  };
  const model = { id: 'consolidate', capabilities: ['chat'], chat } as unknown as LLMModel;
  root.provide.use(llm, model, { entryId: 'zz/consolidate' });
  const registry = new CommandRegistry(silentLogger(), ref(), ref());
  registry.setExecutionGuard(async () => ({ ok: true }));
  root.provide.use(commands, registry);
  await app.plugins.register(memorySqlite, {});
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: false,
    consolidationModel: { provider: 'zz', model: 'consolidate' },
  });
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active') throw new Error('关系图插件没有激活');
  const maintain = () =>
    registry
      .run('relation.maintain', {
        args: [],
        raw: '/relation maintain',
        sessionId: 'zz-session',
        platform: 'test',
        userId: 'zz-user',
        people: [{ platform: 'test', userId: 'zz-user' }],
        sessionType: 'private',
      })
      .then(toSource);
  return { app, store: new RelationStore(root.memory, silentLogger()), asked, maintain };
}

it('/relation maintain：候选多到一次答不完时分批问，判是的都建边；判了否的下次不再问，重启之后也不问', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zz-relation-hierarchy-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const names = childNames(300);
  const first = await boot(dir);
  await seed(first.store, names);
  // 有人提到过的才不是孤儿，压缩那一步不删
  const { id: fromPersonId } = await new RelationService(first.store, silentLogger()).observePerson('test', '10000');
  const mentioned = { ...at, kind: 'person-entity', fromPersonId, role: 'mentioned' } as const;
  for (const id of ['p', ...names.map((_, i) => childId(i))])
    await first.store.upsertEdge({ ...mentioned, id: `m-${id}`, toEntityId: id });

  expect(await first.maintain()).toContain('层级 300 候选/150 边');
  expect(first.asked).toEqual(names);
  expect(await first.maintain()).toContain('层级 150 候选/0 边');
  expect(first.asked).toHaveLength(300);
  await first.app.stop();

  const second = await boot(dir);
  expect(await second.maintain()).toContain('层级 150 候选/0 边');
  expect(second.asked).toEqual([]);
});

describe('分批问', () => {
  it('正好两批的候选问两次，各对只问一次', async () => {
    const names = childNames(HIERARCHY_BATCH * 2);
    const { service, linked } = await world(names);
    const { asked, options } = judging();
    expect(await service.consolidate(options)).toMatchObject({ entityHierarchyEdgesCreated: names.length / 2 });
    expect(asked).toEqual([names.slice(0, HIERARCHY_BATCH), names.slice(HIERARCHY_BATCH)]);
    expect(await linked()).toEqual(names.filter(isLevel));
  });

  it.each([
    ['抛错', () => Promise.reject(new Error('模型服务暂时不可用'))],
    ['认不出答复', () => '说不好'],
  ])('一批%s：别的批照常落下，下次只再问这一批', async (_, fail) => {
    const names = childNames(HIERARCHY_BATCH * 2 + 1);
    const { service, warn, linked } = await world(names);
    const first = judging((children, turn) => (turn === 2 ? fail() : verdicts(children)));
    await service.consolidate(first.options);
    expect(first.asked).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await linked()).toEqual([...first.asked[0], ...first.asked[2]].filter(isLevel));
    const second = judging();
    await service.consolidate(second.options);
    expect(second.asked).toEqual([first.asked[1]]);
    expect(await linked()).toHaveLength(names.filter(isLevel).length);
  });

  it('一批问到一半停用：之前各批的结论留着，后面的不再问', async () => {
    const names = childNames(HIERARCHY_BATCH * 2 + 1);
    const stop = new AbortController();
    const reason = new Error('停用');
    const { store, service, linked, rejects } = await world(names, stop.signal);
    const { asked, options } = judging((children, turn) => {
      if (turn === 2) stop.abort(reason);
      stop.signal.throwIfAborted();
      return verdicts(children);
    });
    await expect(service.consolidate(options)).rejects.toBe(reason);
    expect(asked).toHaveLength(2);
    expect(await linked()).toEqual(asked[0].filter(isLevel));
    expect(await rejects()).toHaveLength(asked[0].filter(name => !isLevel(name)).length);

    const next = judging();
    await new RelationService(store, silentLogger()).consolidate(next.options);
    expect(next.asked.flat()).toEqual(names.slice(HIERARCHY_BATCH));
  });

  it('一批问到一半清空了关系图：照常收尾，不再写入，后面的不再问', async () => {
    const { store, service, warn, rejects } = await world(childNames(HIERARCHY_BATCH * 2 + 1));
    const { asked, options } = judging(async (children, turn) => {
      if (turn === 2) await store.clearAll(silentLogger());
      return verdicts(children);
    });
    await service.consolidate(options);
    expect(asked).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
    expect(await rejects()).toEqual([]);
    expect(await store.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
  });
});

it('没有整理模型时只统计候选：不建边、不记否决、不告警', async () => {
  const { service, warn, linked, rejects } = await world(childNames(3));
  expect(await service.consolidate()).toMatchObject({ entityHierarchyCandidates: 3, entityHierarchyEdgesCreated: 0 });
  expect([await linked(), await rejects(), warn.mock.calls]).toEqual([[], [], []]);
});

describe('判了不从属的记进否决缓存', () => {
  const deny = (children: string[]) => verdicts(children, () => false);

  it('没变的不再问，也不再为这一步重读图；改了名、有了新证据的再问', async () => {
    const { store, service } = await world(childNames(3));
    const { asked, options } = judging(deny);
    const reads = vi.spyOn(store, 'loadAll');
    const round = async () => {
      reads.mockClear();
      asked.length = 0;
      expect(await service.consolidate(options)).toMatchObject({
        entityHierarchyCandidates: 3,
        entityHierarchyEdgesCreated: 0,
      });
      return { asked: asked.flat(), reads: reads.mock.calls.length };
    };
    // 找没并完的别名边、开头、折叠角色边，问过的另有落笔时与之后各一次
    expect(await round()).toEqual({ asked: childNames(3), reads: 5 });
    expect(await round()).toEqual({ asked: [], reads: 3 });
    await service.renameNode({ kind: 'entity', id: childId(1), newName: `${PARENT}序章` });
    expect((await round()).asked).toEqual([`${PARENT}序章`]);
    await service.reinforceEntity(childId(2), { evidence: [ev()] });
    expect((await round()).asked).toEqual([childNames(3)[2]]);
    expect((await round()).asked).toEqual([]);
  });

  it('子实体并进别的实体、删掉之后，它的否决一并删掉', async () => {
    const { service, rejects } = await world(childNames(3));
    await service.consolidate(judging(deny).options);
    expect(await rejects()).toHaveLength(3);
    await service.mergeAlias({ aliasId: childId(0), canonicalId: childId(1), kind: 'entity' });
    expect(await rejects()).toHaveLength(2);
    await service.removeNode('entity', childId(2));
    expect(await rejects()).toHaveLength(1);
    await service.removeNode('entity', 'p');
    expect(await rejects()).toEqual([]);
  });

  it('没写明判定的一对不记，下次再问', async () => {
    const names = childNames(4);
    const { service, rejects } = await world(names);
    // 第二对没有答，第三对的判定是字符串
    const first = judging(
      () => '{"pairs":[{"index":0,"isPartOf":false},{"index":2,"isPartOf":"false"},{"index":3,"isPartOf":false}]}',
    );
    await service.consolidate(first.options);
    expect(await rejects()).toHaveLength(2);
    const second = judging(deny);
    await service.consolidate(second.options);
    expect(second.asked).toEqual([[names[1], names[2]]]);
  });

  it.each([
    [
      '改名',
      (service: RelationService) => service.renameNode({ kind: 'entity', id: childId(0), newName: `${PARENT}序章` }),
    ],
    ['删除', (service: RelationService) => service.removeNode('entity', childId(0))],
    [
      '连上别的边',
      (service: RelationService) =>
        service.addEntityEntityEdge({ fromEntityId: 'p', toEntityId: childId(0), relationType: 'related' }),
    ],
  ])('问的期间%s的一对，判否也不记', async (_, change) => {
    const { service, rejects } = await world(childNames(1));
    const { asked, options } = judging(async children => {
      await change(service);
      return deny(children);
    });
    await service.consolidate(options);
    expect(asked).toHaveLength(1);
    expect(await rejects()).toEqual([]);
  });

  it('问的期间改了类别的一对，这次的否决照旧类别记，下次再问', async () => {
    const { service, rejects } = await world(childNames(1));
    const first = judging(async children => {
      await service.changeEntityKind({ entityId: childId(0), newKind: 'thing', reason: '类别认错了' });
      return deny(children);
    });
    await service.consolidate(first.options);
    expect(await rejects()).toHaveLength(1);
    const second = judging(deny);
    await service.consolidate(second.options);
    await service.consolidate(second.options);
    expect(second.asked).toEqual([childNames(1)]);
  });

  it('不从属不等于不是同一个：与别名核验的否决各记各的，两问互不顶替', async () => {
    const { store, service } = await world([`${PARENT}手游`]);
    const alias: string[] = [];
    let same = 'different';
    const { asked, options } = judging(deny);
    const infer = options.llm.models.use.chat;
    options.llm.models.use.chat = async request => {
      const system = String(request.messages[0].content);
      if (system.includes('实体层级推断')) return infer(request);
      if (!system.includes('实体消歧')) return { content: '' };
      alias.push(same);
      return { content: JSON.stringify({ verdict: same }) };
    };
    const linking = { ...options, autoLink: true, skipLowScorePairs: false };
    await service.consolidate(options);
    expect([alias.length, asked.length]).toEqual([0, 1]);
    // 判过不从属的，照样核验是不是同一个
    await service.consolidate(linking);
    expect([alias.length, asked.length]).toEqual([1, 1]);
    // 两问都判过否：都不再问
    await service.consolidate(linking);
    expect([alias.length, asked.length]).toEqual([1, 1]);
    // 有了新证据，两问都重新问；判是同一个的照常合并
    await service.reinforceEntity(childId(0), { evidence: [ev()] });
    same = 'same';
    await service.consolidate(linking);
    expect([alias.length, asked.length]).toEqual([2, 1]);
    expect((await store.loadAll()).entities).toHaveLength(1);
  });
});
