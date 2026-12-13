import { afterEach, describe, expect, it } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { App } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 按平台消息 id 反查存档原文（findByMessageId）：在完整历史（含压缩归档掉的）里从新往旧找，看最近 scanLimit 条，缺省 100，
// 最多 2000。撤回通知按大窗找被撤回的那条，引用回填用缺省窗口。

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin);
  const host = app.bind({ memory, messageArchive });
  const store = host.memory.use;
  /** 依次存下 ids 各一条入站，时间戳从 1 起逐条加 1 */
  const save = async (ids: readonly string[]) => {
    for (const [i, id] of ids.entries()) {
      await store.saveMessage(ROOM, {
        role: 'user',
        content: `第 ${id} 条`,
        timestamp: i + 1,
        metadata: { [WellKnownMetadataKeys.MessageId]: id },
      });
    }
  };
  const find = (id: string, scanLimit?: number) => {
    const lookup = host.messageArchive.use.findByMessageId;
    if (!lookup) throw new Error('存档没有 findByMessageId');
    return lookup(ROOM, id, scanLimit);
  };
  return { store, save, find };
}

/** 从 m0 起的 n 个消息 id */
const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);

describe('按平台消息 id 反查存档原文', () => {
  it('压缩归档掉的那条照样找得到', async () => {
    const { store, save, find } = await setup();
    await save(ids(10));
    await store.archiveSpan(ROOM, { count: 8, keep: [] });
    expect((await store.getHistory(ROOM, Infinity)).map(m => m.content)).toEqual(['第 m8 条', '第 m9 条']);
    expect((await find('m3'))?.content).toBe('第 m3 条');
  });

  it('看最近 scanLimit 条：缺省 100，最多 2000，超过的按 2000', async () => {
    const { save, find } = await setup();
    await save(ids(2001));
    // m1 是倒数第 2000 条，m0 是倒数第 2001 条；m1901 是倒数第 100 条，m1900 是倒数第 101 条
    expect((await find('m1901'))?.timestamp).toBe(1902);
    expect(await find('m1900')).toBeNull();
    expect((await find('m1', 2000))?.timestamp).toBe(2);
    expect(await find('m0', 2000)).toBeNull();
    expect(await find('m0', 5000)).toBeNull();
  });
});
