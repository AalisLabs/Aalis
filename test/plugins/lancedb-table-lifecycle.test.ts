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

// ════════════════════════════════════════════════════════════
// 表生命周期回归（2026-08-11 /clear all 事故）：
// 清空与在途建表交错，一次「already exists」失败后 rejected 的 single-flight
// promise 永不重置——此后 1.5 天每次索引 await 到同一僵尸 promise 原样重抛、
// 检索恒 0。根修三纪律：open-first（消掉「表不存在」前提）、失败即重置
// （竞态从永久僵死降为单条瞬态）、clear 先等在途建表落定。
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
    // 修复点：僵尸 promise 已重置，下一条重试走通（旧实现此处永远重抛同一错误）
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
    optimize: (...a: unknown[]) => Promise<unknown>;
    delete: (...a: unknown[]) => Promise<unknown>;
    isOpen(): boolean;
  };
}

const NO_STATS = { compaction: { fragmentsRemoved: 0 }, prune: { bytesRemoved: 0, oldVersionsRemoved: 0 } };

/** 每写一条就压实的库，首条已建表（建表那条不计数） */
async function compactingStore(): Promise<{ store: LanceDBVectorStore; internals: Internals }> {
  const store = new LanceDBVectorStore(newDir(), 'vectors', 1, 60);
  await store.init();
  await store.add(VEC, { sessionId: 's', timestamp: 0 });
  return { store, internals: store as unknown as Internals };
}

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
    await store.add(VEC, { sessionId: 's', timestamp: 1 }); // 计数到了，压实排在删除后面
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
    const app = new App({ logLevel: 'error' });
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
    const app = new App({ logLevel: 'error' });
    app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as never);
    await app.plugins.register(lancedbPlugin, {});
    await pluginsSettled(app);

    expect(app.plugins.getPlugin(lancedbPlugin.name)?.state).toBe('error');
    await app.stop();
    expect((stores[0] as unknown as Internals).db.isOpen()).toBe(false);
  });
});
