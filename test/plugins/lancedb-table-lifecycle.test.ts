import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import lancedbPlugin, { LanceDBVectorStore } from '../../packages/plugin-vectorstore-lancedb/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { settledFlag } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 表生命周期：建表失败一次不让之后的写入跟着失败；表已由别的实例建好时打开它而不是再建；清空之后再写入重新建表。
// 表的维度在建表时定下：向量的维度与它不同时写入与检索都报错，清空之后才按新的维度建表。
// ════════════════════════════════════════════════════════════

const VEC = [0.1, 0.2, 0.3, 0.4];
const dirs: string[] = [];

function makeStore(dir: string): LanceDBVectorStore {
  return new LanceDBVectorStore(dir, 'vectors', 0, 60);
}

function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'lancedb-lifecycle-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('LanceDBVectorStore 表生命周期', () => {
  it('建表失败不留僵尸：失败一次后，下一条 add 重试成功', async () => {
    const store = makeStore(newDir());
    await store.init();
    // 让第一次 createTable 失败（复刻 already exists 类瞬态错误）
    const db = (store as unknown as { db: { createTable: (...a: unknown[]) => Promise<unknown> } }).db;
    const realCreate = db.createTable.bind(db);
    let failures = 0;
    db.createTable = async () => {
      failures++;
      db.createTable = realCreate;
      throw new Error("Table 'vectors' already exists");
    };
    await expect(store.add(VEC, { sessionId: 's', timestamp: 1 })).rejects.toThrow('already exists');
    expect(failures).toBe(1);
    // 建表失败时表句柄仍为空，下一条重新建表
    await store.add(VEC, { sessionId: 's', timestamp: 2 });
    expect(await store.size()).toBe(1);
  });

  it('open-first：表被外部创建后（本实例句柄为空），add 打开而非硬建', async () => {
    const dir = newDir();
    const a = makeStore(dir);
    await a.init(); // 空目录：a 的 table 句柄为 null
    const b = makeStore(dir);
    await b.init();
    await b.add(VEC, { sessionId: 's', timestamp: 1 }); // b 创建了表
    // a 对表存在一无所知；旧实现会 createTable 撞 already exists，open-first 直接打开补写
    await a.add(VEC, { sessionId: 's', timestamp: 2 });
    expect(await a.size()).toBe(2);
  });

  it('clear 后重建：清空 → add 重新建表，功能完整', async () => {
    const store = makeStore(newDir());
    await store.init();
    await store.add(VEC, { sessionId: 's', timestamp: 1 });
    await store.clear();
    expect(await store.size()).toBe(0);
    await store.add(VEC, { sessionId: 's', timestamp: 2 });
    expect(await store.size()).toBe(1);
    const hits = await store.search(VEC, 1);
    expect(hits.length).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════
// 关闭：压实没有中止参数，压实途中关表会让进程在原生层段错误退出。关闭先等在途的结构操作做完，排着还没开始的压实
// 不再起，再关表、关库。
// ════════════════════════════════════════════════════════════

interface Internals {
  db: { isOpen(): boolean };
  table: {
    add: (...a: unknown[]) => Promise<unknown>;
    optimize: (...a: unknown[]) => Promise<unknown>;
    delete: (...a: unknown[]) => Promise<unknown>;
    isOpen(): boolean;
  };
  runOptimize(): void;
}

const NO_STATS = { compaction: { fragmentsRemoved: 0 }, prune: { bytesRemoved: 0, oldVersionsRemoved: 0 } };

/** 每写一条就压实的库，首条已建表（建表那条不计数） */
async function compactingStore(): Promise<{ store: LanceDBVectorStore; internals: Internals }> {
  const store = new LanceDBVectorStore(newDir(), 'vectors', 1, 60);
  await store.init();
  await store.add(VEC, { sessionId: 's', timestamp: 0 });
  return { store, internals: store as unknown as Internals };
}

// ════════════════════════════════════════════════════════════
// 写入与压实回收不重叠：回收带 deleteUnverified，没被任何版本引用的文件不论新旧都会删，与写入重叠就会删掉在途写入的数据
// 文件。写入与压实排在同一条串行链上，一个做完下一个才开始。表的写入与压实换成由用例放行的替身。
// ════════════════════════════════════════════════════════════

describe('写入与压实回收不重叠', () => {
  it('写入还没返回时触发的压实等它返回才开始；压实进行中发起的写入等压实做完才开始', async () => {
    const store = new LanceDBVectorStore(newDir(), 'vectors', 1_000_000, 60);
    await store.init();
    await store.add(VEC, { sessionId: 's', timestamp: 0 });
    const internals = store as unknown as Internals;
    const log: string[] = [];
    const writes: Array<ReturnType<typeof deferred<unknown>>> = [];
    internals.table.add = async () => {
      const gate = deferred<unknown>();
      const n = writes.push(gate);
      log.push(`add${n}`);
      await gate.promise;
      log.push(`add${n} done`);
      return {};
    };
    const compacting = deferred<unknown>();
    internals.table.optimize = async () => {
      log.push('optimize');
      await compacting.promise;
      log.push('optimize done');
      return NO_STATS;
    };

    const first = store.add(VEC, { sessionId: 's', timestamp: 1 });
    await vi.waitFor(() => expect(log).toEqual(['add1']));
    internals.runOptimize();
    for (let i = 0; i < 5; i++) await macrotask();
    expect(log, '写入还没返回，压实不开始').toEqual(['add1']);
    writes[0].resolve({});
    await first;
    await vi.waitFor(() => expect(log).toEqual(['add1', 'add1 done', 'optimize']));

    const second = store.add(VEC, { sessionId: 's', timestamp: 2 });
    for (let i = 0; i < 5; i++) await macrotask();
    expect(log, '压实进行中，写入不开始').toEqual(['add1', 'add1 done', 'optimize']);
    compacting.resolve(NO_STATS);
    await vi.waitFor(() => expect(log).toEqual(['add1', 'add1 done', 'optimize', 'optimize done', 'add2']));
    writes[1].resolve({});
    await second;
    await store.close();
  });
});

describe('向量的维度与表不同（换了 embedding 模型）', () => {
  const LONGER = [...VEC, 0.5];
  const SHORTER = VEC.slice(1);
  const reasonOf = (work: Promise<unknown>) =>
    work.then(
      () => undefined,
      (err: Error) => err.message,
    );

  it.each([
    ['更长', LONGER],
    ['更短', SHORTER],
  ])('%s的向量：写入与检索都报错，同一句，写明两边各几维与要清空向量库；表里原有的不变，同维度的照常写', async (_, vector) => {
    const store = makeStore(newDir());
    await store.init();
    await store.add(VEC, { sessionId: 's', timestamp: 1 });

    const reason = await reasonOf(store.add(vector, { sessionId: 's', timestamp: 2 }));
    expect(reason).toContain('vectors 是 4 维');
    expect(reason).toContain(`交来的向量是 ${vector.length} 维`);
    expect(reason).toContain('清空向量库');
    expect(await reasonOf(store.search(vector, 5))).toBe(reason);

    await store.add(VEC, { sessionId: 's', timestamp: 3 });
    expect((await store.search(VEC, 5)).map(hit => hit.metadata.timestamp).sort()).toEqual([1, 3]);
  });

  it('表由别的实例建好、这个实例第一次写时也核', async () => {
    const dir = newDir();
    const store = makeStore(dir);
    await store.init();
    const other = makeStore(dir);
    await other.init();
    await other.add(VEC, { sessionId: 's', timestamp: 1 });
    await expect(store.add(LONGER, { sessionId: 's', timestamp: 2 })).rejects.toThrow('清空向量库');
    expect(await other.size()).toBe(1);
  });

  it('清空之后按新的维度重新建表，写入与检索照常', async () => {
    const store = makeStore(newDir());
    await store.init();
    await store.add(VEC, { sessionId: 's', timestamp: 1 });
    await store.clear();
    await store.add(LONGER, { sessionId: 's', timestamp: 2 });
    expect((await store.search(LONGER, 5)).map(hit => hit.metadata.timestamp)).toEqual([2]);
  });
});

describe('LanceDBVectorStore 关闭', () => {
  it('真的压实途中关闭：等它做完，进程不崩，写入的都在', async () => {
    const dir = newDir();
    const store = new LanceDBVectorStore(dir, 'vectors', 50, 60);
    await store.init();
    // 建表那条不计数，再写 50 条正好触发一轮压实，紧接着关闭
    for (let i = 0; i <= 50; i++) await store.add(VEC, { sessionId: 's', timestamp: i });
    await store.close();

    const reopened = makeStore(dir);
    await reopened.init();
    expect(await reopened.size()).toBe(51);
    await reopened.close();
  });

  it('等在途的压实做完再关表、关库', async () => {
    const { store, internals } = await compactingStore();
    const table = internals.table;
    const optimizing = deferred<unknown>();
    table.optimize = () => optimizing.promise;
    await store.add(VEC, { sessionId: 's', timestamp: 1 });

    const closed = settledFlag(store.close());
    for (let i = 0; i < 5; i++) await macrotask();
    expect(closed()).toBe(false);
    expect(table.isOpen()).toBe(true);

    optimizing.resolve(NO_STATS);
    await expect.poll(closed).toBe(true);
    expect(table.isOpen()).toBe(false);
    expect(internals.db.isOpen()).toBe(false);
  });

  it('排在在途操作后面、还没开始的压实，关闭后不再起', async () => {
    const { store, internals } = await compactingStore();
    const table = internals.table;
    let optimizeCalls = 0;
    table.optimize = async () => {
      optimizeCalls++;
      return NO_STATS;
    };
    const deleting = deferred<unknown>();
    const realDelete = table.delete.bind(table);
    table.delete = async (...a) => {
      await deleting.promise;
      return realDelete(...a);
    };

    const deleted = store.deleteByFilter({ timestamp: 0 });
    await macrotask();
    internals.runOptimize(); // 压实排在删除后面
    const closing = store.close();

    deleting.resolve(undefined);
    await deleted;
    await closing;
    expect(optimizeCalls).toBe(0);
    expect(internals.db.isOpen()).toBe(false);
  });
});

describe('插件激活失败', () => {
  it('打开库之后取条数失败：激活失败，启动时起的压实做完，表与库都关掉', async () => {
    const dir = newDir();
    const seeded = makeStore(dir);
    await seeded.init();
    await seeded.add(VEC, { sessionId: 's', timestamp: 0 });
    await seeded.close();
    // 已有表：激活时重开它，并在后台起一轮压实
    const opened: Internals[] = [];
    vi.spyOn(LanceDBVectorStore.prototype, 'size').mockImplementationOnce(async function (this: LanceDBVectorStore) {
      const { db, table } = this as unknown as Internals;
      opened.push({ db, table } as Internals);
      throw new Error('zz-取条数失败');
    });
    const app = new App({ logger: silentLogger() });
    app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as never);
    await app.plugins.register(lancedbPlugin, {});
    await pluginsSettled(app);

    expect(app.plugins.getPlugin(lancedbPlugin.name)?.state).toBe('error');
    expect(opened[0].table.isOpen()).toBe(false);
    expect(opened[0].db.isOpen()).toBe(false);
    await app.stop();
  });

  it('连上库之后打开表失败（表目录在、却不是有效的数据集，如建表或压实途中崩溃留下的）：激活失败，库关掉', async () => {
    const dir = newDir();
    mkdirSync(join(dir, 'vectors.lance'));
    const stores: LanceDBVectorStore[] = [];
    const init = LanceDBVectorStore.prototype.init;
    vi.spyOn(LanceDBVectorStore.prototype, 'init').mockImplementationOnce(function (this: LanceDBVectorStore) {
      stores.push(this);
      return init.call(this);
    });
    const app = new App({ logger: silentLogger() });
    app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as never);
    await app.plugins.register(lancedbPlugin, {});
    await pluginsSettled(app);

    expect(app.plugins.getPlugin(lancedbPlugin.name)?.state).toBe('error');
    await app.stop();
    expect((stores[0] as unknown as Internals).db.isOpen()).toBe(false);
  });
});
