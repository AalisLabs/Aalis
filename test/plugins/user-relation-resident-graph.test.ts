import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { copyMemory, type MemoryService, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { merge } from '../../packages/plugin-user-relation/src/graph.js';
import userRelationPlugin, { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { edgesByNode } from '../../packages/plugin-user-relation/src/utils.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import {
  addPersonEntityEdge,
  addPersonEventEdge,
  addPersonPersonEdge,
  createEntity,
  createEvent,
  ev,
  getReject,
  observePerson,
  putEntity,
  putPerson,
  putReject,
  putVector,
} from '../fixtures/user-relation.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 整张关系图常驻内存：第一次用到时从选中的那家记忆读一次，之后读和改都在这一份上，改过的几条一次提交。没写成、清空、换了记忆服务
// 之后从库里重读。
// ════════════════════════════════════════════════════════════

const GRAPH = 'user-relation';

/** 一家内存记忆（提供者本身，不是业务句柄） */
async function inMemory(): Promise<MemoryService> {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await app.plugins.register(memoryInMemory);
  return app.bind({ services }).services.use.get(memory)!;
}

/** 库里此刻的图：另起一份存储从头读 */
const stored = (mem: MemoryService) => new RelationStore(fixedRef(mem), silentLogger()).loadAll();

/** 关系图服务与它用的记忆：overrides 里的方法换掉；reads 数从库里整张读了几次图 */
async function setup(overrides: (mem: MemoryService) => Partial<Record<keyof MemoryService, unknown>> = () => ({})) {
  const mem = await inMemory();
  const over = overrides(mem);
  let reads = 0;
  const list = (over.listMetadata ?? mem.listMetadata.bind(mem)) as MemoryService['listMetadata'];
  const wrapped = wrapMemory(mem, {
    ...over,
    listMetadata: (ns: string) => {
      if (ns === GRAPH) reads++;
      return list(ns);
    },
  });
  const store = new RelationStore(fixedRef(wrapped), silentLogger());
  return { mem, store, service: new RelationService(store, silentLogger()), reads: () => reads };
}

const person = (userId: string) => ({
  id: `onebot:${userId}`,
  platform: 'onebot',
  userId,
  firstSeenAt: 1,
  lastSeenAt: 1,
  lastMentionedAt: 1,
  mentionCount: 1,
});
const entity = (id: string) => ({
  id,
  name: id,
  entityKind: 'thing' as const,
  firstSeenAt: 1,
  lastReinforcedAt: 1,
  lastMentionedAt: 1,
  mentionCount: 1,
  weight: 0.5,
  evidence: [ev({ extractedAt: 1 })],
});

describe('user-relation：整张图常驻内存', () => {
  it('从库里只读第一次：之后读图、写入、删除、合并、整理与淘汰都不再读，图与库里的相同', async () => {
    const { mem, service, reads } = await setup();
    for (const id of ['10000', '20001']) await observePerson(service, 'onebot', id);
    await service.loadAll();
    const a = await createEntity(service, { name: '甲', entityKind: 'thing', evidence: [ev()] });
    const b = await createEntity(service, { name: '乙', entityKind: 'thing', evidence: [ev()] });
    const event = await createEvent(service, { title: '春游', sessionScope: 's', evidence: [ev()] });
    for (const toEntityId of [a.id, b.id])
      await addPersonEntityEdge(service, { fromPersonId: 'onebot:10000', toEntityId, role: 'mentioned' });
    await addPersonEventEdge(service, { fromPersonId: 'onebot:20001', toEventId: event.id, role: 'participant' });
    expect(await service.loadAll()).toEqual(await stored(mem));
    await service.mergeNodes({ kind: 'entity', canonicalId: a.id, aliasIds: [b.id], reason: '同一个' });
    await service.consolidate({ autoLink: true });
    await service.removeNode('person', 'onebot:20001');
    await service.evictByQuota({ maxEvents: 10, maxEntities: 10, maxEdges: 10 });
    const graph = await service.loadAll();
    expect(graph).toEqual(await stored(mem));
    expect([graph.persons.length, graph.events.length, graph.entities.length, graph.edges.length]).toEqual([
      1, 0, 1, 1,
    ]);
    expect(reads()).toBe(1);
  });

  it('同时来的几个头一次读共用一次', async () => {
    const { store, reads } = await setup();
    await putPerson(store, person('10000'));
    const graphs = await Promise.all([store.loadAll(), store.loadAll(), store.loadAll()]);
    expect(reads()).toBe(1);
    expect(graphs.map(graph => graph.persons.length)).toEqual([1, 1, 1]);
  });

  it('已经交出去的图不随之后的写入变', async () => {
    const { store } = await setup();
    await putPerson(store, person('10000'));
    await putEntity(store, entity('甲'));
    const before = await store.loadAll();
    const copy = structuredClone(before);
    await putPerson(store, { ...person('10000'), displayName: '新名字' });
    await putPerson(store, person('20001'));
    await store.update(graph => graph.delete('entity', ['甲']));
    await putEntity(store, entity('乙'));
    expect(before).toEqual(copy);
    expect(await store.loadAll()).toMatchObject({ persons: [{ displayName: '新名字' }, {}], entities: [{ id: '乙' }] });
  });

  it('读不成记录的跳过并告警，别的照读；旧格式里带着的向量不留在图里', async () => {
    const mem = await inMemory();
    const good = { ...entity('甲'), embeddingVector: [1, 2] };
    const edge = {
      ...entity('边'),
      kind: 'person-entity',
      fromPersonId: 'onebot:10000',
      toEntityId: '甲',
      role: 'owner',
    };
    for (const [key, data] of Object.entries({
      'entity:甲': good,
      'edge:边': edge,
      'entity:编号不符': entity('乙'),
      'entity:没有证据': { ...entity('没有证据'), evidence: undefined },
      'edge:没有另一端': { ...edge, id: '没有另一端', toEntityId: undefined },
      'edge:种类不明': { ...edge, id: '种类不明', kind: '别的' },
    }))
      await mem.saveMetadata(GRAPH, key, data);
    const warn = vi.fn();
    const store = new RelationStore(fixedRef(mem), { ...silentLogger(), warn });
    const { entities, edges } = await store.loadAll();
    expect([entities, edges].map(list => list.map(item => item.id))).toEqual([['甲'], ['边']]);
    expect(entities[0]).not.toHaveProperty('embeddingVector');
    expect(warn.mock.calls.flat().sort()).toEqual(
      ['edge:没有另一端', 'edge:种类不明', 'entity:没有证据', 'entity:编号不符'].map(
        key => `[user-relation] 跳过损坏的关系图记录 ${key}`,
      ),
    );
  });

  it('没改什么的不提交，改了的一次提交', async () => {
    const { mem, store } = await setup();
    const commit = vi.spyOn(mem, 'commitMetadata');
    await store.update(() => {});
    expect(commit).not.toHaveBeenCalled();
    await store.update(graph => {
      for (const id of ['甲', '乙']) graph.put('entity', entity(id));
      graph.put('person', person('10000'));
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('提交的次序是先写后删、先节点后边、删节点放最后：停在哪里，证据都至少在一处', async () => {
    const { mem, service, store } = await setup();
    await observePerson(service, 'onebot', '10000');
    const [a, b] = await Promise.all(
      ['甲', '乙'].map(name => createEntity(service, { name, entityKind: 'thing', evidence: [ev()] })),
    );
    for (const toEntityId of [a.id, b.id])
      await addPersonEntityEdge(service, { fromPersonId: 'onebot:10000', toEntityId, role: 'mentioned' });
    const commit = vi.spyOn(mem, 'commitMetadata');
    await store.update(graph => merge(graph, 'entity', b.id, a.id));
    const steps = commit.mock.calls.flatMap(([ops]) => ops.map(({ op, key }) => `${op} ${key.split(':')[0]}`));
    expect(steps).toEqual(['put entity', 'put edge', 'del edge', 'del entity', 'del entity']);
    const last = commit.mock.calls[0][0].at(-1);
    expect(last).toMatchObject({ namespace: GRAPH, key: `entity:${b.id}` });
  });

  it.each([
    ['一条都没落库', 0],
    ['只写成前几条', 2],
    ['都落了库才报错', 3],
  ])('提交失败（%s）：之后读到的是库里的，再写照常', async (_, landed) => {
    let failing = false;
    const { mem, store } = await setup(inner => ({
      async commitMetadata(ops: readonly MetadataOp[]) {
        await inner.commitMetadata(failing ? ops.slice(0, landed) : ops);
        if (failing) throw new Error('写入失败');
      },
    }));
    const batch = (...ids: string[]) =>
      store.update(graph => {
        for (const id of ids) graph.put('entity', entity(id));
      });
    await batch('甲');
    failing = true;
    await expect(batch('乙', '丙', '丁')).rejects.toThrow('写入失败');
    failing = false;
    expect((await store.loadAll()).entities).toHaveLength(1 + landed);
    expect(await store.loadAll()).toEqual(await stored(mem));
    await batch('戊');
    expect((await store.loadAll()).entities).toHaveLength(2 + landed);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('改到一半抛错：改过的不算，之后读到的是库里的', async () => {
    const { mem, store } = await setup();
    await putPerson(store, person('10000'));
    const failed = store.update(graph => {
      graph.delete('person', ['onebot:10000']);
      throw new Error('改到一半');
    });
    await expect(failed).rejects.toThrow('改到一半');
    expect((await store.loadAll()).persons).toHaveLength(1);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('读失败的不留下，下一次用到时重读', async () => {
    let failing = true;
    const { mem, store } = await setup(inner => ({
      async listMetadata(ns: string) {
        if (failing) throw new Error('读取失败');
        return inner.listMetadata(ns);
      },
    }));
    await mem.saveMetadata(GRAPH, 'person:onebot:10000', person('10000'));
    await expect(store.loadAll()).rejects.toThrow('读取失败');
    failing = false;
    expect((await store.loadAll()).persons).toHaveLength(1);
  });

  it('第一次读的途中清空：读回来的旧图不留下，等着它的读到的是空图', async () => {
    const read = deferred();
    const release = deferred();
    let first = true;
    const { mem, store } = await setup(inner => ({
      async listMetadata(ns: string) {
        const entries = await inner.listMetadata(ns);
        if (ns === GRAPH && first) {
          first = false;
          read.resolve();
          await release.promise;
        }
        return entries;
      },
    }));
    await mem.saveMetadata(GRAPH, 'person:onebot:10000', person('10000'));
    const loading = store.loadAll();
    await read.promise;
    await store.clear(silentLogger());
    release.resolve();
    expect((await loading).persons).toEqual([]);
    expect((await store.loadAll()).persons).toEqual([]);
  });

  it('写入还没落库时清空：清空等它落定再删，之后写的留着', async () => {
    const release = deferred();
    let held = true;
    const { mem, store } = await setup(inner => ({
      async commitMetadata(ops: readonly MetadataOp[]) {
        if (held) {
          held = false;
          await release.promise;
        }
        await inner.commitMetadata(ops);
      },
    }));
    const writing = putPerson(store, person('10000'));
    await macrotask();
    const clearing = store.clear(silentLogger());
    const after = putPerson(store, person('20001'));
    release.resolve();
    await writing;
    expect(await clearing).toBe(1);
    await after;
    expect((await stored(mem)).persons.map(p => p.userId)).toEqual(['20001']);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('清空之后是空的，再写入的看得到', async () => {
    const { mem, store } = await setup();
    await putPerson(store, person('10000'));
    await store.loadAll();
    expect(await store.clear(silentLogger())).toBe(1);
    expect(await store.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
    await putPerson(store, person('20001'));
    expect((await store.loadAll()).persons.map(p => p.userId)).toEqual(['20001']);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('图空着时不留：看过空图之后，把别家的记忆拷进来的，随即看得到', async () => {
    const from = await setup();
    await putPerson(from.store, person('10000'));
    const { mem, store } = await setup();
    expect((await store.loadAll()).persons).toEqual([]);
    expect(await copyMemory(from.mem, mem, { logger: silentLogger() })).toMatchObject({ copied: true });
    expect((await store.loadAll()).persons).toHaveLength(1);
  });

  it('没写到的那几类接着用原来的列表：只改了人物时，边表还是那一份，按节点排好的边不用重排', async () => {
    const { store, service } = await setup();
    for (const id of ['10000', '20001']) await observePerson(service, 'onebot', id);
    const friends = { fromPersonId: 'onebot:10000', toPersonId: 'onebot:20001' };
    await addPersonPersonEdge(service, { ...friends, relationType: 'friend' });
    const before = await store.loadAll();
    const incident = edgesByNode(before.edges);
    await observePerson(service, 'onebot', '30001');
    const after = await store.loadAll();
    expect([before.persons.length, after.persons.length]).toEqual([2, 3]);
    expect(edgesByNode(after.edges)).toBe(incident);
  });

  it('向量另存一个命名空间，键与节点的相同：写向量不动图里的节点', async () => {
    const { mem, store } = await setup();
    await putEntity(store, entity('甲'));
    await store.loadAll();
    await putVector(store, 'entity', '甲', [1, 2], '哈希');
    expect((await store.loadAll()).entities).toHaveLength(1);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('删掉节点时，涉及它的否决记录一并删掉：读图之前记下的、之后记下的都算；别的键不动', async () => {
    const { mem, store, service } = await setup();
    await mem.saveMetadata(GRAPH, 'other:甲', { aId: '甲', bId: '乙' });
    for (const id of ['甲', '乙', '丙']) await putEntity(store, entity(id));
    const reject = (aId: string, bId: string) =>
      putReject(store, {
        aId,
        bId,
        aEvidenceHash: 'a',
        bEvidenceHash: 'b',
        reason: '不同',
        decidedAt: 1,
        decidedBy: 'wide-recall',
        kind: 'entity',
      });
    await reject('甲', '乙');
    await store.loadAll();
    await reject('丙', '甲');
    await reject('丙', '乙');
    await service.removeNode('entity', '甲');
    const keys = (await mem.listMetadataKeys(GRAPH)).filter(key => !key.startsWith('entity:'));
    expect(keys).toEqual([expect.stringMatching(/^merge-reject:/), 'other:甲']);
    expect(await getReject(store, '乙', '丙')).toBeDefined();
  });
});

describe('user-relation：换了记忆服务，图跟着换', () => {
  async function boot() {
    const app = new App({ logger: silentLogger() });
    onTestFinished(() => app.stop());
    const provider = async (name: string, priority: number) => {
      const mem = await inMemory();
      const plugin = definePlugin({
        name,
        uses: { provide },
        apply: caps => {
          caps.provide.use(memory, mem, { priority });
        },
      });
      return { mem, plugin };
    };
    const low = await provider('mem-low', 0);
    const high = await provider('mem-high', 10);
    const store = new RelationStore(app.bind({ memory }).memory, silentLogger());
    const users = async () => (await store.loadAll()).persons.map(p => p.userId);
    const seed = (mem: MemoryService, userId: string) =>
      mem.saveMetadata(GRAPH, `person:onebot:${userId}`, person(userId));
    const prefer = (name: string) => app.bind({ services }).services.use.prefer(memory, name);
    return { app, low, high, store, users, seed, prefer };
  }

  /** 两家都在，先选中 low；两边各有一个人 */
  async function bootBoth() {
    const booted = await boot();
    const { app, low, high, seed, prefer } = booted;
    await seed(low.mem, '10000');
    await seed(high.mem, '20001');
    await app.plugins.register(low.plugin);
    await app.plugins.register(high.plugin);
    prefer('mem-low');
    return booted;
  }

  it('换成另一家读另一家的，换回来读原来的', async () => {
    const { users, prefer } = await bootBoth();
    expect(await users()).toEqual(['10000']);
    prefer('mem-high');
    expect(await users()).toEqual(['20001']);
    prefer('mem-low');
    expect(await users()).toEqual(['10000']);
  });

  it('同一家重载：重读', async () => {
    const { app, low, users, seed } = await boot();
    await seed(low.mem, '10000');
    await app.plugins.register(low.plugin);
    expect(await users()).toEqual(['10000']);
    await seed(low.mem, '20001');
    await accepted(app.plugins.reload('mem-low'));
    expect(await users()).toEqual(['10000', '20001']);
  });
});

describe('user-relation：插件重载', () => {
  /** 真插件，库里有两个人；头一次提交停住，release 之后才落库 */
  async function boot() {
    const inner = await inMemory();
    for (const id of ['10000', '20001']) await inner.saveMetadata(GRAPH, `person:onebot:${id}`, person(id));
    const reached = deferred();
    const release = deferred();
    let first = true;
    const mem = wrapMemory(inner, {
      async commitMetadata(ops: readonly MetadataOp[]) {
        if (first) {
          first = false;
          reached.resolve();
          await release.promise;
        }
        await inner.commitMetadata(ops);
      },
    });
    const app = new App({ logger: silentLogger() });
    onTestFinished(() => app.stop());
    await registerHubs(app);
    const registry = new CommandRegistry(silentLogger(), ref(), ref());
    registry.setExecutionGuard(async () => ({ ok: true }));
    const root = app.bind({ provide });
    root.provide.use(commands, registry);
    root.provide.use(memory, mem);
    // 都算 owner：查看指令看的是全图
    root.provide.use(authority, { meetsLevel: () => true, isOwner: () => true } as never);
    await app.plugins.register(userRelationPlugin, { extractionEnabled: false });
    const state = () => app.plugins.getPlugin(userRelationPlugin.name)?.state;
    expect(state()).toBe('active');
    const run = async (name: string, ...args: string[]) =>
      toSource(
        await registry.run(name, {
          args,
          raw: `/${name} ${args.join(' ')}`,
          sessionId: 'zz-session',
          platform: 'test',
          userId: 'zz-user',
          people: [{ platform: 'test', userId: 'zz-user' }],
          sessionType: 'private',
        }),
      );
    return { app, inner, state, run, reached, release };
  }

  it.each([
    ['删一个人', ['relation.cleanup.person', 'onebot:10000'], ['20001']],
    ['清空', ['relation.cleanup.all'], []],
  ] as const)('%s还没落库时重载：重载后的图与库里的相同', async (_, [name, ...args], left) => {
    const { app, inner, state, run, reached, release } = await boot();
    const work = run(name, ...args);
    await reached.promise;
    const reloaded = accepted(app.plugins.reload(userRelationPlugin.name));
    for (let i = 0; i < 20; i++) await macrotask();
    if (state() === 'active') await run('relation.orphans');
    release.resolve();
    await work;
    await reloaded;
    const listed = String(await run('relation.orphans')).match(/(?<=onebot:)\d+/g) ?? [];
    expect(listed).toEqual(left);
    expect((await stored(inner)).persons.map(p => p.userId)).toEqual(left);
  });

  it('停用时等排着的写入都落库，之后来的写入与清空被拒，读照常', async () => {
    const mem = await inMemory();
    const stop = new AbortController();
    const store = new RelationStore(fixedRef(mem), silentLogger(), stop.signal);
    const writes = ['10000', '20001'].map(id => putPerson(store, person(id)));
    await macrotask();
    stop.abort(new Error('正在停用'));
    await store.settled();
    expect((await stored(mem)).persons).toHaveLength(2);
    await Promise.all(writes);
    await expect(putPerson(store, person('30001'))).rejects.toThrow('正在停用');
    await expect(store.clear(silentLogger())).rejects.toThrow('正在停用');
    expect((await stored(mem)).persons).toHaveLength(2);
  });
});
