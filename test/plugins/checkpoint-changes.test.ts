import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckpointChange } from '../../packages/api-checkpoint/src/index.js';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT } from '../fixtures/checkpoint-disk.js';

// ════════════════════════════════════════════════════════════
// checkpoint 的改动清单（changes）：这个会话保留着的、还在跑的与提交途中（清单还在落盘）的回合里改过的路径，按回合开始的先后、
// 回合里按改动的先后，每个路径取最早的一次（改名按目标路径算）；original 交出改动前的内容：备份、改动前不存在（null）、没留
// 备份（undefined），备份读不出时抛出。回滚不删清单，回滚过的照列；清掉会话的检查点之后不再列
// ════════════════════════════════════════════════════════════

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** 由用例放行的一道门 */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>(resolve => {
    open = resolve;
  });
  return { passed, open };
}

const bytes = (text: string) => new TextEncoder().encode(text);

const shape = (changes: CheckpointChange[]) =>
  changes.map(({ path, action, toPath }) => ({ path, action, ...(toPath === undefined ? {} : { toPath }) }));

describe('checkpoint 的改动清单', () => {
  it('跨回合每个路径取最早的一次：覆盖、新建、删除、改名；改名之后再改目标不另列；别的会话的不列', async () => {
    const { svc, disk, files } = makeCheckpointService();
    for (const [path, content] of [
      ['/w/a.txt', 'a0'],
      ['/w/b.txt', 'b0'],
      ['/w/c.txt', 'c0'],
    ]) {
      disk.set(path, content);
    }
    vi.setSystemTime(1000);
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/new.txt', 'n1');
    });
    vi.setSystemTime(2000);
    await svc.runTurn('t2', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a2');
      await files.delete('/w/b.txt');
      await files.move('/w/c.txt', '/w/d.txt');
    });
    vi.setSystemTime(3000);
    await svc.runTurn('t3', 's1', async () => {
      await files.writeFile('/w/d.txt', 'd3');
    });
    await svc.runTurn('t4', 's2', async () => {
      await files.writeFile('/w/other.txt', 'o');
    });

    const changes = await svc.changes('s1');
    expect(shape(changes)).toEqual([
      { path: '/w/a.txt', action: 'write' },
      { path: '/w/new.txt', action: 'write-new' },
      { path: '/w/b.txt', action: 'delete' },
      { path: '/w/c.txt', action: 'rename', toPath: '/w/d.txt' },
    ]);
    expect(await Promise.all(changes.map(change => change.original()))).toEqual([
      bytes('a0'),
      null,
      bytes('b0'),
      bytes('c0'),
    ]);
    expect(await svc.changes('s0')).toEqual([]);
  });

  it('回合按开始的时刻排，不按存储列出回合的先后', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    vi.setSystemTime(2000);
    await svc.runTurn('t-a', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a2');
    });
    vi.setSystemTime(1000);
    await svc.runTurn('t-b', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
    });
    const [change] = await svc.changes('s1');
    expect(await change.original()).toEqual(bytes('a2'));
  });

  it('没留备份的（改动前读不出）original 为 undefined；备份读不出时抛出', async () => {
    const { svc, disk, files, unreadable } = makeCheckpointService();
    disk.set('/w/locked.txt', 'x');
    disk.set('/w/a.txt', 'a0');
    unreadable.add('/w/locked.txt');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/locked.txt', 'y');
      await files.writeFile('/w/a.txt', 'a1');
    });
    const [locked, a] = await svc.changes('s1');
    expect(await locked.original()).toBeUndefined();
    for (const key of [...disk.keys()]) if (key.startsWith(`${ROOT}/s1/t1/blobs/`)) disk.delete(key);
    await expect(a.original()).rejects.toThrow(/ENOENT/);
  });

  it('还在跑的与提交途中（清单还在落盘）的回合里的改动也列，别的会话在跑的不列；提交完、清掉之后不再列', async () => {
    const { svc, disk, files, storage } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    const [otherWrote, otherEnds, writing, held] = [gate(), gate(), gate(), gate()];
    const other = svc.runTurn('t0', 's2', async () => {
      await files.writeFile('/w/b.txt', 'b1');
      otherWrote.open();
      await otherEnds.passed;
    });
    await otherWrote.passed;
    const write = storage.writeFile;
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri.endsWith('/manifest.json')) {
        writing.open();
        await held.passed;
      }
      return write(uri, data);
    };
    const turn = svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      const changes = await svc.changes('s1');
      expect(shape(changes)).toEqual([{ path: '/w/a.txt', action: 'write' }]);
      expect(await changes[0].original()).toEqual(bytes('a0'));
    });
    await writing.passed;
    expect(shape(await svc.changes('s1')), '清单还在落盘').toEqual([{ path: '/w/a.txt', action: 'write' }]);
    held.open();
    await turn;
    otherEnds.open();
    await other;
    await svc.clearSession('s1');
    expect(await svc.changes('s1'), '提交完、清掉之后').toEqual([]);
  });

  for (const read of ['changes', 'history'] as const)
    it(`${read} 读清单的途中正好提交完的一轮照列：读到它的目录时还没有清单，读完别的时它已经不在跑`, async () => {
      const { svc, files, storage } = makeCheckpointService();
      const [wrote, ends, reading, held] = [gate(), gate(), gate(), gate()];
      const turn = svc.runTurn('t1', 's1', async () => {
        await files.writeFile('/w/a.txt', 'a1');
        wrote.open();
        await ends.passed;
      });
      await wrote.passed;
      await svc.runTurn('t2', 's1', () => files.writeFile('/w/b.txt', 'b1'));
      const { readFile } = storage;
      storage.readFile = async (uri, encoding) => {
        if (uri.endsWith('/t2/manifest.json')) {
          reading.open();
          await held.passed;
        }
        return readFile(uri, encoding);
      };
      const listed = read === 'changes' ? svc.changes('s1') : svc.history();
      await reading.passed;
      ends.open();
      await turn;
      held.open();
      expect((await listed).map(({ path }) => path)).toEqual(['/w/a.txt', '/w/b.txt']);
    });

  it('列旧版本时还在跑、读到它的清单之前提交完又回滚了的一轮，回滚换掉的照列', async () => {
    const { svc, disk, files, storage } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    const { readFile } = storage;
    let listed!: ReturnType<typeof svc.history>;
    const [reading, held] = [gate(), gate()];
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      storage.readFile = async (uri, encoding) => {
        storage.readFile = readFile;
        reading.open();
        await held.passed;
        return readFile(uri, encoding);
      };
      listed = svc.history();
      await reading.passed;
    });
    await svc.rollback('s1', 't1', 'code', CREDENTIAL);
    held.open();
    expect((await listed).map(({ record }) => record.id)).toEqual(['t1', 't1/undo']);
  });

  it('回滚不删清单：回滚过的路径照列，original 仍是改动前的内容', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
    });
    await svc.rollback('s1', 't1', 'code', CREDENTIAL);
    expect(disk.get('/w/a.txt')).toBe('a0');
    const changes = await svc.changes('s1');
    expect(shape(changes)).toEqual([{ path: '/w/a.txt', action: 'write' }]);
    expect(await changes[0].original()).toEqual(bytes('a0'));
  });
});
