import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type HistoryEntry, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { hostConfig, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryMongo from '../../packages/plugin-memory-mongodb/src/index.js';
import memorySqlite from '../../packages/plugin-memory-sqlite/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { fakeCollection } from '../fixtures/fake-mongo.js';
import { registerNetwork } from '../fixtures/network.js';

// ════════════════════════════════════════════════════════════
// 四家记忆后端的两个条数上限（rangeQueryLimit、crossSessionMaxLimit）改了当场生效：后端不重载，下一次查询用新值；一次查询从头到尾
// 用开始时的那一个，按页读历史不受它们限制，读到一半改了一条不漏。mongodb 的驱动换成替身：不建连接，集合在内存里。
// ════════════════════════════════════════════════════════════

vi.mock('../../packages/plugin-memory-mongodb/node_modules/mongodb/lib/index.js', async importOriginal => {
  const actual = await importOriginal<{ MongoClient: new (uri: string, options?: object) => object }>();
  class FakeClient extends actual.MongoClient {
    async connect() {}
    async close() {}
    db() {
      return { collection: () => ({ ...fakeCollection(), createIndex: async () => {} }) };
    }
  }
  return { ...actual, MongoClient: FakeClient };
});

const BACKENDS: ReadonlyArray<readonly [string, PluginDefinition, Record<string, unknown>]> = [
  ['inmemory', memoryInMemory, {}],
  ['sqlite', memorySqlite, {}],
  ['mongodb', memoryMongo, { uri: 'mongodb://zz.invalid' }],
  ['files', memoryFiles, {}],
];
const ROOM = 'zz-room';
const SIZE = 9;
type Limits = { rangeQueryLimit: number; crossSessionMaxLimit: number };

describe.each(BACKENDS)('%s 的条数上限', (_name, definition, rest) => {
  /** 按文档登记这一家，会话里存好 SIZE 条，时间戳从 1 起 */
  async function open(limits: Limits) {
    const dir = mkdtempSync(join(tmpdir(), 'zz-memory-live-'));
    // 配置段与宿主同步过的一样，每一项都写着
    const section = (given: Limits) => ({ ...defaultsFrom(definition.configSchema), ...rest, ...given });
    const { app, store } = hostedApp({ plugins: { [definition.name]: section(limits) } });
    onTestFinished(async () => {
      await app.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    app.bind({ provide }).provide.use(storage, {
      resolveLocalPath: async (uri: string) => join(dir, uri.slice(uri.indexOf('/') + 1)),
    } as unknown as StorageService);
    await registerNetwork(app);
    await registerFromDoc(app, store, definition);
    const bound = app.bind({ memory, hostConfig });
    const mem = bound.memory.use;
    for (let i = 1; i <= SIZE; i++) await mem.saveMessage(ROOM, { role: 'user', content: `第 ${i} 句`, timestamp: i });
    const config = bound.hostConfig.use;
    return {
      mem,
      range: async () => (await mem.getMessagesBySessionRange(ROOM, 0, SIZE)).map(m => m.timestamp),
      cross: async () =>
        (await mem.getRecentMessagesAcrossSessions({ roles: ['user'], limit: SIZE })).map(r => r.message.timestamp),
      /** 经管理面改上限：落进配置并让它生效 */
      apply: (next: Limits) => config.applyPluginConfig(definition.name, section(next)),
      /** 只改配置文档：调用一返回就已改好 */
      write: (next: Limits) => config.setPluginConfig(definition.name, section(next)),
    };
  }

  it('改了不重载，下一次查询用新值，存着的还在；不到 1 的照旧按 1 条', async () => {
    const t = await open({ rangeQueryLimit: 2, crossSessionMaxLimit: 3 });
    expect([await t.range(), await t.cross()]).toEqual([
      [1, 2],
      [7, 8, 9],
    ]);

    const applied = await t.apply({ rangeQueryLimit: 5, crossSessionMaxLimit: 1 });
    expect(applied).toMatchObject({ status: 'applied', changed: true, reloaded: false });
    expect([await t.range(), await t.cross()]).toEqual([[1, 2, 3, 4, 5], [9]]);

    await t.apply({ rangeQueryLimit: 0, crossSessionMaxLimit: 0 });
    expect([await t.range(), await t.cross()]).toEqual([[1], [9]]);
  });

  it('一次查询途中改了：这一次照开始时的上限给', async () => {
    const t = await open({ rangeQueryLimit: 6, crossSessionMaxLimit: 6 });
    const during = [t.range(), t.cross()];
    t.write({ rangeQueryLimit: 1, crossSessionMaxLimit: 1 });
    expect(await Promise.all(during)).toEqual([
      [1, 2, 3, 4, 5, 6],
      [4, 5, 6, 7, 8, 9],
    ]);
    expect([await t.range(), await t.cross()]).toEqual([[1], [9]]);
  });

  it('按页读历史读到一半改小了上限：接着读得到头，一条不漏', async () => {
    const t = await open({ rangeQueryLimit: 100, crossSessionMaxLimit: 100 });
    const seen: HistoryEntry[] = [];
    for (let after: number | undefined; ; after = seen.at(-1)!.message.timestamp) {
      const page = await t.mem.readEntries(ROOM, { after, limit: 4 });
      if (page.length === 0) break;
      seen.push(...page);
      await t.apply({ rangeQueryLimit: 1, crossSessionMaxLimit: 1 });
    }
    expect(seen.map(({ message }) => message.content)).toEqual(
      Array.from({ length: SIZE }, (_, i) => `第 ${i + 1} 句`),
    );
  });
});
