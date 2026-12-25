import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { copyMemory, type MemoryService, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelationPlugin, { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { edgesByNode } from '../../packages/plugin-user-relation/src/utils.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { ev } from '../fixtures/user-relation.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 整张关系图常驻内存：第一次用到时从选中的那家记忆读一次，之后的写入照改内存里的那份。内存里的与此刻从库里重读一遍的
// 逐条相同；说不准的（写入没写成、第一次读途中清空）丢掉重读。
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
    for (const id of ['10000', '20001']) await service.observePerson('onebot', id);
    await service.loadAll();
    const a = await service.createEntity({ name: '甲', entityKind: 'thing', evidence: [ev()] });
    const b = await service.createEntity({ name: '乙', entityKind: 'thing', evidence: [ev()] });
    const event = await service.createEvent({ title: '春游', sessionScope: 's', evidence: [ev()] });
    for (const toEntityId of [a.id, b.id])
      await service.addPersonEntityEdge({ fromPersonId: 'onebot:10000', toEntityId, role: 'mentioned' });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:20001', toEventId: event.id, role: 'participant' });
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
    await store.upsertPerson(person('10000'));
    const graphs = await Promise.all([store.loadAll(), store.loadAll(), store.loadAll()]);
    expect(reads()).toBe(1);
    expect(graphs.map(graph => graph.persons.length)).toEqual([1, 1, 1]);
  });

  it('已经交出去的图不随之后的写入变', async () => {
    const { store } = await setup();
    await store.upsertPerson(person('10000'));
    await store.upsertEntity(entity('甲'));
    const before = await store.loadAll();
    const copy = structuredClone(before);
    await store.upsertPerson({ ...person('10000'), displayName: '新名字' });
    await store.upsertPerson(person('20001'));
    await store.deleteEntity('甲');
    await store.upsertBatch({ entities: [entity('乙')] });
    expect(before).toEqual(copy);
    expect(await store.loadAll()).toMatchObject({ persons: [{ displayName: '新名字' }, {}], entities: [{ id: '乙' }] });
  });

  it('记下的是存库规整之后的样子：值为 undefined 的键、日期、落单的代理项与库里的一样，读不成记录的与内嵌的向量不进图', async () => {
    const { mem, store } = await setup();
    await store.upsertPerson(person('10000'));
    await store.loadAll();
    const odd = {
      ...entity('甲'),
      summary: '半个\ud83d',
      aliases: undefined,
      extra: new Date(0),
      embeddingVector: [1, 2],
    };
    await store.upsertEntity(odd);
    await store.upsertEntity(entity('坏'));
    await store.upsertEntity({ ...entity('坏'), weight: Number.NaN });
    const graph = await store.loadAll();
    expect(graph).toStrictEqual(await stored(mem));
    expect(graph.entities).toMatchObject([{ id: '甲', summary: '半个\ufffd', extra: '1970-01-01T00:00:00.000Z' }]);
    expect(graph.entities[0]).not.toHaveProperty('embeddingVector');
  });

  it.each([
    ['没落库', false],
    ['落了库才报错', true],
  ])('写一条没写成（%s）：之后读到的是库里的', async (_, landed) => {
    let failing = false;
    const { mem, store } = await setup(inner => ({
      async saveMetadata(...args: Parameters<MemoryService['saveMetadata']>) {
        if (!failing || landed) await inner.saveMetadata(...args);
        if (failing) throw new Error('写入失败');
      },
    }));
    await store.upsertPerson(person('10000'));
    await store.loadAll();
    failing = true;
    await expect(store.upsertPerson(person('20001'))).rejects.toThrow('写入失败');
    const { persons } = await store.loadAll();
    expect(persons.map(p => p.userId)).toEqual(landed ? ['10000', '20001'] : ['10000']);
    expect(persons).toEqual((await stored(mem)).persons);
  });

  it('还没落库的写入看不到，落了库才看得到', async () => {
    const release = deferred();
    const { store } = await setup(inner => ({
      async saveMetadata(...args: Parameters<MemoryService['saveMetadata']>) {
        if (args[1] === 'person:onebot:20001') await release.promise;
        await inner.saveMetadata(...args);
      },
    }));
    await store.upsertPerson(person('10000'));
    await store.loadAll();
    const writing = store.upsertPerson(person('20001'));
    await macrotask();
    expect((await store.loadAll()).persons).toHaveLength(1);
    release.resolve();
    await writing;
    expect((await store.loadAll()).persons).toHaveLength(2);
  });

  it('一批里没有要写的：不提交', async () => {
    const { mem, store } = await setup();
    const commit = vi.spyOn(mem, 'commitMetadata');
    await store.upsertBatch({});
    expect(commit).not.toHaveBeenCalled();
    await store.upsertBatch({ entities: [entity('甲')] });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('一批只写成一部分：之后读到写成的那几条', async () => {
    let limit = Number.POSITIVE_INFINITY;
    const { store } = await setup(inner => ({
      async commitMetadata(ops: readonly MetadataOp[]) {
        await inner.commitMetadata(ops.slice(0, limit));
        if (ops.length > limit) throw new Error('写到一半');
      },
    }));
    const batch = (...ids: string[]) => store.upsertBatch({ entities: ids.map(entity) });
    await batch('甲');
    await store.loadAll();
    limit = 2;
    await expect(batch('乙', '丙', '丁')).rejects.toThrow('写到一半');
    expect((await store.loadAll()).entities.map(e => e.id).toSorted()).toEqual(['乙', '丙', '甲'].toSorted());
  });

  it('读失败的不留下，下一次用到时重读', async () => {
    let failing = true;
    const { store } = await setup(inner => ({
      async listMetadata(ns: string) {
        if (failing) throw new Error('读取失败');
        return inner.listMetadata(ns);
      },
    }));
    await store.upsertPerson(person('10000'));
    await expect(store.loadAll()).rejects.toThrow('读取失败');
    failing = false;
    expect((await store.loadAll()).persons).toHaveLength(1);
  });

  /** 第一次读在库里已经读出、还没交回时停住，做完 meanwhile 再交回 */
  async function duringFirstRead(meanwhile: (store: RelationStore) => Promise<unknown>) {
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
    for (const id of ['10000', '20001']) await store.upsertPerson(person(id));
    const loading = store.loadAll();
    await read.promise;
    await meanwhile(store);
    release.resolve();
    await loading;
    expect(await store.loadAll()).toEqual(await stored(mem));
    return (await store.loadAll()).persons.map(p => p.displayName ?? p.userId);
  }

  it('第一次读的途中写下、改掉、删掉的，之后都看得到', async () => {
    const persons = await duringFirstRead(async store => {
      await store.upsertPerson(person('30001'));
      await store.upsertPerson({ ...person('20001'), displayName: '新名字' });
      await store.deletePerson('onebot', '10000');
    });
    expect(persons).toEqual(['新名字', '30001']);
  });

  it('第一次读的途中清空：读回来的旧图不留下', async () => {
    expect(await duringFirstRead(store => store.clearAll(silentLogger()))).toEqual([]);
  });

  it('作废了的那次读交回得晚，读到的还是空的：不动之后另读的那份', async () => {
    const release = deferred();
    let late = true;
    const { store, reads } = await setup(inner => ({
      async listMetadata(ns: string) {
        const entries = await inner.listMetadata(ns);
        if (ns === GRAPH && late) {
          late = false;
          await release.promise;
        }
        return entries;
      },
    }));
    const empty = store.loadAll();
    await store.clearAll(silentLogger());
    await store.upsertPerson(person('10000'));
    expect((await store.loadAll()).persons).toHaveLength(1);
    const before = reads();
    release.resolve();
    expect((await empty).persons).toEqual([]);
    expect((await store.loadAll()).persons).toHaveLength(1);
    expect(reads()).toBe(before);
  });

  it('清空之后是空的，再写入的看得到', async () => {
    const { mem, store } = await setup();
    await store.upsertPerson(person('10000'));
    await store.loadAll();
    expect(await store.clearAll(silentLogger())).toBe(1);
    expect(await store.loadAll()).toEqual({ persons: [], events: [], entities: [], edges: [] });
    await store.upsertPerson(person('20001'));
    expect((await store.loadAll()).persons.map(p => p.userId)).toEqual(['20001']);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('图空着时不留：看过空图之后，把别家的记忆拷进来的，随即看得到', async () => {
    const from = await setup();
    await from.store.upsertPerson(person('10000'));
    const { mem, store } = await setup();
    expect((await store.loadAll()).persons).toEqual([]);
    expect(await copyMemory(from.mem, mem, { logger: silentLogger() })).toMatchObject({ copied: true });
    expect((await store.loadAll()).persons).toHaveLength(1);
  });

  it('没写到的那几类接着用原来的列表：只改了人物时，边表还是那一份，按节点排好的边不用重排', async () => {
    const { store, service } = await setup();
    for (const id of ['10000', '20001']) await service.observePerson('onebot', id);
    const friends = { fromPersonId: 'onebot:10000', toPersonId: 'onebot:20001' };
    await service.addPersonPersonEdge({ ...friends, relationType: 'friend' });
    const before = await store.loadAll();
    const incident = edgesByNode(before.edges);
    await service.observePerson('onebot', '30001');
    const after = await store.loadAll();
    expect([before.persons.length, after.persons.length]).toEqual([2, 3]);
    expect(edgesByNode(after.edges)).toBe(incident);
  });

  it('向量另存一个命名空间，键与节点的相同：写向量不动图里的节点', async () => {
    const { mem, store } = await setup();
    await store.upsertEntity(entity('甲'));
    await store.loadAll();
    await store.upsertVector('entity', '甲', [1, 2], '哈希');
    expect((await store.loadAll()).entities).toHaveLength(1);
    expect(await store.loadAll()).toEqual(await stored(mem));
  });

  it('删掉节点时，涉及它的否决记录一并删掉：读图之前记下的、之后记下的都算；别的键不动', async () => {
    const { mem, store, service } = await setup();
    await mem.saveMetadata(GRAPH, 'other:甲', { aId: '甲', bId: '乙' });
    for (const id of ['甲', '乙', '丙']) await store.upsertEntity(entity(id));
    const reject = (aId: string, bId: string) =>
      store.saveMergeReject({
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
    expect(await store.getMergeReject('乙', '丙')).toBeDefined();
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

  it('换成另一家：读另一家的；换回来：接着用原来那份，两家都不重读', async () => {
    const { low, high, users, prefer } = await bootBoth();
    const reads = [low, high].map(({ mem }) => vi.spyOn(mem, 'listMetadata'));
    for (const [name, userId] of [
      ['mem-low', '10000'],
      ['mem-high', '20001'],
      ['mem-low', '10000'],
      ['mem-high', '20001'],
    ]) {
      prefer(name);
      expect(await users()).toEqual([userId]);
    }
    expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1]);
  });

  it('一家的第一次读交回得晚，读到的还是空的：不动另一家留着的那份', async () => {
    const { low, high, users, prefer } = await bootBoth();
    const release = deferred();
    vi.spyOn(low.mem, 'listMetadata').mockImplementationOnce(async () => {
      await release.promise;
      return [];
    });
    const late = users();
    prefer('mem-high');
    const reads = vi.spyOn(high.mem, 'listMetadata');
    expect(await users()).toEqual(['20001']);
    release.resolve();
    expect(await late).toEqual([]);
    expect(await users()).toEqual(['20001']);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('一家正在清空时换到另一家：那家的读写删照常，回报删掉的真的删了，留着的那份也不丢', async () => {
    const { low, high, store, users, prefer } = await bootBoth();
    const service = new RelationService(store, silentLogger());
    const reached = deferred();
    const release = deferred();
    const commit = low.mem.commitMetadata.bind(low.mem);
    vi.spyOn(low.mem, 'commitMetadata').mockImplementationOnce(async ops => {
      reached.resolve();
      await release.promise;
      await commit(ops);
    });
    const clearing = service.clearAll(silentLogger());
    await reached.promise;
    prefer('mem-high');
    const reads = vi.spyOn(high.mem, 'listMetadata');
    await service.observePerson('onebot', '30001');
    expect(await service.removeNode('person', 'onebot:20001')).toEqual({ name: 'onebot:20001', deletedEdges: 0 });
    release.resolve();
    expect(await clearing).toBe(1);
    expect(await users()).toEqual(['30001']);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await high.mem.listMetadataKeys(GRAPH)).toEqual(['person:onebot:30001']);
    expect(await low.mem.listMetadataKeys(GRAPH)).toEqual([]);
  });

  it('一批写到一半换走又换回来：读到的是写之前的，写完一起换上', async () => {
    const { low, store, prefer } = await bootBoth();
    const names = async () => (await store.loadAll()).entities.map(({ name }) => name);
    const batch = (name: string) => store.upsertBatch({ entities: ['甲', '乙'].map(id => ({ ...entity(id), name })) });
    await batch('旧');
    expect(await names()).toEqual(['旧', '旧']);
    const half = deferred();
    const release = deferred();
    const commit = low.mem.commitMetadata.bind(low.mem);
    vi.spyOn(low.mem, 'commitMetadata').mockImplementationOnce(async ops => {
      await commit(ops.slice(0, 1));
      half.resolve();
      await release.promise;
      await commit(ops.slice(1));
    });
    const writing = batch('新');
    await half.promise;
    prefer('mem-high');
    expect(await names()).toEqual([]);
    prefer('mem-low');
    expect(await names()).toEqual(['旧', '旧']);
    release.resolve();
    await writing;
    expect(await names()).toEqual(['新', '新']);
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

  it('写到一半换了家：写进开头那一家，不算进新那家的图', async () => {
    const { app, low, high, store, users, seed } = await boot();
    await seed(low.mem, '10000');
    await seed(high.mem, '20001');
    await app.plugins.register(low.plugin);
    const switched = deferred();
    const writing = store.operation(async () => {
      await switched.promise;
      await store.upsertPerson(person('30001'));
    }, true);
    await app.plugins.register(high.plugin);
    expect(await users(), '新那家的已经读好留着').toEqual(['20001']);
    switched.resolve();
    await writing;
    expect(await users()).toEqual(['20001']);
    expect((await stored(low.mem)).persons).toHaveLength(2);
  });
});

describe('user-relation：插件重载', () => {
  /** 真插件，库里有两个人；gated 那个方法头一次调时停住，release 之后才落库 */
  async function boot(gated: 'deleteMetadata' | 'commitMetadata') {
    const inner = await inMemory();
    for (const id of ['10000', '20001']) await inner.saveMetadata(GRAPH, `person:onebot:${id}`, person(id));
    const reached = deferred();
    const release = deferred();
    let first = true;
    const mem = wrapMemory(inner, {
      async [gated](...args: never[]) {
        if (first) {
          first = false;
          reached.resolve();
          await release.promise;
        }
        return (inner[gated] as (...args: never[]) => Promise<void>)(...args);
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
    ['删一个人', 'deleteMetadata', ['relation.cleanup.person', 'onebot:10000'], ['20001']],
    ['清空', 'commitMetadata', ['relation.cleanup.all'], []],
  ] as const)('%s还没落库时重载：重载后的图与库里的相同', async (_, gated, [name, ...args], left) => {
    const { app, inner, state, run, reached, release } = await boot(gated);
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

  it('关闭之后来的写入与清空被拒，读照常', async () => {
    const { mem, store, service } = await setup();
    await store.upsertPerson(person('10000'));
    await store.close(new Error('正在停用'));
    await expect(service.observePerson('onebot', '20001')).rejects.toThrow('正在停用');
    await expect(service.clearAll(silentLogger())).rejects.toThrow('正在停用');
    expect((await store.operation(() => store.loadAll())).persons).toHaveLength(1);
    expect((await stored(mem)).persons).toHaveLength(1);
  });

  it('关闭时等排着的写入一条条做完，等的时候又来的也等', async () => {
    const { mem, store, service } = await setup();
    const writes = ['10000', '20001'].map(id => service.observePerson('onebot', id));
    const closed = store.close(new Error('正在停用'));
    writes[0].then(() => writes.push(service.observePerson('onebot', '30001')));
    await closed;
    expect((await stored(mem)).persons).toHaveLength(3);
    await Promise.all(writes);
  });
});
