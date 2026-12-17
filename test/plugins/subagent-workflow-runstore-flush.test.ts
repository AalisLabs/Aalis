import { describe, expect, it } from 'vitest';
import type { PluginDirStorage } from '../../packages/api-storage/src/index.js';
import { RunStore } from '../../packages/plugin-subagent/src/workflow/persistence.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// RunStore 的写入是链式排队的：dispose 必须等链尾落盘，
// 否则 app.stop() 返回后仍有一次写入在飞（全量测试并行时 rmSync 撞 ENOTEMPTY 就是它）。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

describe('RunStore.flushed', () => {
  it('定义者按原样保存与读回名字为 __proto__ 的编排', async () => {
    let text = '{}';
    const storage = {
      writeFile: async (_path: string, data: string) => {
        text = data;
      },
      readFile: async () => text,
    } as unknown as PluginDirStorage;
    const store = new RunStore(storage, 10, logger);
    const people = [{ platform: 'webui', userId: 'owner' }];
    store.recordDefiner('__proto__', people, 'hash');
    await store.flushed();
    const restored = new RunStore(storage, 10, logger);
    await restored.init();
    expect(restored.definerOf('__proto__', 'hash')).toEqual(people);
  });

  it('等到排队中的写入全部完成', async () => {
    let writes = 0;
    let inFlight = 0;
    const storage = {
      readFile: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      writeFile: async () => {
        inFlight++;
        await new Promise(r => setTimeout(r, 30));
        inFlight--;
        writes++;
      },
    } as unknown as PluginDirStorage;
    const store = new RunStore(storage, 100, logger);
    await store.init();
    expect(store.markOnceFired('a')).toBe(true);
    expect(store.markOnceFired('a')).toBe(false);
    expect(store.markOnceFired('b')).toBe(true);
    expect(writes).toBe(0); // 还在飞
    await store.flushed();
    expect(inFlight).toBe(0);
    expect(writes).toBe(2);
  });
});
