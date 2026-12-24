import { describe, expect, it, vi } from 'vitest';
import type { TurnManifest } from '../../packages/plugin-checkpoint/src/service.js';
import { defineTexts } from '../../packages/schema-i18n/src/index.js';
import {
  CREDENTIAL,
  makeCheckpointService as makeService,
  manifestOf,
  CHECKPOINT_ROOT as ROOT,
  soleTurnId,
  TMP_DIR,
} from '../fixtures/checkpoint-disk.js';
import { deferred } from '../helpers/deferred.js';
import { stream } from '../helpers/interleave.js';

// ════════════════════════════════════════════════════════════
// checkpoint 回滚：覆盖的写回原文、删掉的写回、本回合新建的删掉；删不掉、移不回时如实报错，不当成已回滚。
// ════════════════════════════════════════════════════════════

describe('checkpoint 回滚', () => {
  it('覆盖写：回滚恢复原文', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');

    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/a.txt', 'changed');
    });
    expect(disk.get('/w/a.txt')).toBe('changed');

    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.restored).toEqual(['/w/a.txt']);
    expect(disk.get('/w/a.txt')).toBe('orig');
  });

  it('删除：回滚把文件写回来', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/b.txt', 'orig-b');

    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.delete('/w/b.txt');
    });
    expect(disk.has('/w/b.txt')).toBe(false);

    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(disk.get('/w/b.txt')).toBe('orig-b');
  });

  it('分大小写的卷上只差大小写的是两个文件：各归各的', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/Makefile', 'a0');
    disk.set('/w/readme', 'b0');
    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/Makefile', 'a1');
      await files.writeFile('/w/makefile', '新建的');
      await files.move('/w/readme', '/w/README');
      await files.writeFile('/w/readme', '新建的');
    });
    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result).toMatchObject({ errors: [], conflicts: [] });
    expect([...disk].filter(([path]) => path.startsWith('/w/')).sort()).toEqual([
      ['/w/Makefile', 'a0'],
      ['/w/readme', 'b0'],
    ]);
  });

  it('write-new：回滚删除新建文件，且不误删 checkpoint 自己的 blob', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');

    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/a.txt', 'changed'); // 覆盖（有 blob）
      await files.writeFile('/w/new.txt', 'brand new'); // 新建
    });

    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.deleted).toEqual(['/w/new.txt']);
    expect(disk.has('/w/new.txt')).toBe(false);
    expect(disk.get('/w/a.txt')).toBe('orig');
  });

  it('write-new 回滚删不掉：错误带非 ENOENT 的 code 时如实入 errors，文案含 not found 也不当成「已不在」', async () => {
    const { svc, disk, files } = makeService();
    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/new.txt', 'brand new');
    });

    files.delete = async (path: string) => {
      throw Object.assign(new Error(`access denied: credentials not found for ${path}`), { code: 'EACCES' });
    };
    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result.ok).toBe(false);
    expect(result.errors.map(e => e.path)).toEqual(['/w/new.txt']);
    expect(disk.get('/w/new.txt')).toBe('brand new');
  });

  it('rename 移不回、回落删目标失败：错误带非 ENOENT 的 code 时如实入 errors，文案含 not found 也不当成「已不在」', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    // 回合内只做这一次移动：中间有写入的话 rename 条目不带 blob，走不到回落分支
    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.move('/w/a.txt', '/w/b.txt');
    });

    files.move = async () => {
      throw new Error('target occupied');
    };
    files.delete = async (path: string) => {
      throw Object.assign(new Error(`access denied: credentials not found for ${path}`), { code: 'EACCES' });
    };
    const result = await svc.rollback('sess-a', soleTurnId(disk, 'sess-a'), 'code', CREDENTIAL);
    expect(result.ok).toBe(false);
    expect(result.errors.map(e => e.path)).toEqual(['/w/b.txt']);
    expect(result.deleted).toEqual([]);
    expect(disk.get('/w/a.txt')).toBe('orig');
  });
});

// ════════════════════════════════════════════════════════════
// 回滚动作本身不是任何回合的改动：WebUI 发起的回滚在任何回合之外执行，它的写回/删除经本机文件视图的写前快照
// 回到 beforeMutate 时，不得记进此刻在跑的别的回合——那边一回滚就把这次回滚再撤掉，且那一轮的清单里多出这几条。
// ════════════════════════════════════════════════════════════
describe('checkpoint 回滚动作不记进此刻在跑的回合', () => {
  /** B 回合开着，等 duringB 在回合之外执行完毕，再执行 afterInB（在 B 的回合里）后结束 */
  async function whileBRuns(
    svc: ReturnType<typeof makeService>['svc'],
    duringB: () => Promise<void>,
    afterInB: () => Promise<void> = async () => {},
  ): Promise<void> {
    const entered = deferred();
    const proceed = deferred();
    const turnB = svc.runTurn('turn-sess-b', 'sess-b', async () => {
      entered.resolve();
      await proceed.promise;
      await afterInB();
    });
    await entered.promise;
    await duringB();
    proceed.resolve();
    await turnB;
  }

  it('B 回合在跑时回滚 A：磁盘回到 A 回合前，B 无改动、不落 manifest', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');

    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/a.txt', 'changed');
      await files.writeFile('/w/new.txt', 'n');
    });
    const turnId = soleTurnId(disk, 'sess-a');

    await whileBRuns(svc, async () => {
      const r = await svc.rollback('sess-a', turnId, 'code', CREDENTIAL);
      expect(r.ok).toBe(true);
      expect(disk.get('/w/a.txt')).toBe('orig');
      expect(disk.has('/w/new.txt')).toBe(false);
    });

    expect([...disk.keys()].filter(k => k.startsWith(`${ROOT}/sess-b/`))).toEqual([]);
  });

  it('回滚结束后 B 回合的真实改动照常受保护', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/a.txt', 'changed');
    });
    const turnId = soleTurnId(disk, 'sess-a');

    await whileBRuns(
      svc,
      async () => {
        await svc.rollback('sess-a', turnId, 'code', CREDENTIAL);
      },
      async () => {
        await files.writeFile('/w/a.txt', 'by-B');
      },
    );

    const manifestKey = [...disk.keys()].find(k => k.startsWith(`${ROOT}/sess-b/`) && k.endsWith('manifest.json'));
    expect(manifestKey, 'B 自己的改动应有 manifest').toBeTruthy();
    const m = JSON.parse(disk.get(manifestKey as string) as string) as TurnManifest;
    expect(m.files.map(f => [f.path, f.action])).toEqual([['/w/a.txt', 'write']]);
    // 快照的是 B 改写前的 orig：若回滚的写回被记进 B（再被 B 自己的写按路径去重吞掉），blob 会是 changed
    const blobKey = (manifestKey as string).replace(/manifest\.json$/, `blobs/${m.files[0].blob}`);
    expect(disk.get(blobKey)).toBe('orig');
  });

  it('rename 条目：回滚的原路移回（toPath 侧）也不记进 B', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.move('/w/a.txt', '/w/b.txt');
    });
    const turnId = soleTurnId(disk, 'sess-a');

    await whileBRuns(svc, async () => {
      const r = await svc.rollback('sess-a', turnId, 'code', CREDENTIAL);
      expect(r.ok).toBe(true);
      expect(disk.get('/w/a.txt')).toBe('orig');
      expect(disk.has('/w/b.txt')).toBe(false);
    });
    expect([...disk.keys()].filter(k => k.startsWith(`${ROOT}/sess-b/`))).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════
// 「读不出来」不等于「文件不存在」。
//
// storage-local 读原内容时曾用裸 catch 把两者压成同一个 null，beforeMutate 拿到
// null 后按 write 记成 write-new（本回合新建），而 rollback 的 write-new 分支是无条件
// 删除——于是一个回合开始前就存在、且没有任何备份的用户文件，在回滚时被直接
// 删掉，且 rollback 仍返回 ok:true。可达场景：只写权限(0200)、fd 打满(EMFILE)、
// 超过单次 readFile 上限。
// ════════════════════════════════════════════════════════════

describe('checkpoint：清单里没有备份的原因', () => {
  it('清单里存的原因是文字对象：回滚时原样报出', async () => {
    const reason = defineTexts({
      ns: '@zz/checkpoint-readback',
      language: 'zh-CN',
      source: { tooLarge: '文件过大' } as const,
    })('tooLarge');
    const manifest: TurnManifest = {
      turnId: 'turn-a',
      sessionId: 'sess-a',
      startedAt: 1,
      files: [{ at: 1, path: '/w/big.bin', action: 'write' }],
      items: [{ kind: 'file', home: '/w/big.bin', at: '/w/big.bin', skipped: reason }],
      after: {},
      settledAt: 2,
    };
    const { svc, disk } = makeService();
    disk.set(`${ROOT}/sess-a/turn-a/manifest.json`, JSON.stringify(manifest));
    expect((await svc.rollback('sess-a', 'turn-a', 'code', CREDENTIAL)).errors).toEqual([
      { path: '/w/big.bin', reason },
    ]);
  });
});

describe('checkpoint：没做成的改动撤回它的记录', () => {
  type Change = [op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir', path: string, toPath?: string];

  it.each<[string, Change]>([
    ['新建文件', ['write', '/w/new.txt']],
    ['改写有备份的文件', ['write', '/w/a.txt']],
    ['改写超过大小上限的文件', ['write', '/w/big.bin']],
    ['改写读不出的文件', ['write', '/w/locked.txt']],
    ['删文件', ['delete', '/w/a.txt']],
    ['删目录', ['delete', '/w/dir']],
    ['删空目录', ['rmdir', '/w/dir']],
    ['移走', ['rename', '/w/a.txt', '/w/b.txt']],
    ['新建目录', ['mkdir', '/w/made']],
  ])('%s：清单里没有它，之后在同一路径上的照第一次改动记', async (_label, [op, path, toPath]) => {
    const { svc, disk, files, unreadable } = makeService();
    disk.set('/w/a.txt', 'a');
    disk.set('/w/big.bin', 'x'.repeat(1024 * 1024 + 1));
    disk.set('/w/locked.txt', 'l');
    disk.set('/w/dir/x.txt', 'x');
    unreadable.add('/w/locked.txt');
    const change = () => svc.beforeMutate(path, op, { ...files }, toPath);
    await svc.runTurn('t1', 's1', async () => {
      const withdraw = await change();
      // 撤回之前这一轮里别的改动照留（有改动才落盘清单）
      await files.writeFile('/w/other.txt', 'o');
      withdraw?.('undone');
    });
    expect(manifestOf(disk, 's1', 't1')?.files.map(file => file.path)).toEqual(['/w/other.txt']);
    await svc.runTurn('t2', 's1', async () => {
      (await change())?.('undone');
      (await change())?.('done');
    });
    expect(manifestOf(disk, 's1', 't2')?.files.map(file => file.path)).toEqual([path]);
  });

  it.each<Change>([
    ['rename', '/w/d', '/w/e'],
    ['delete', '/w/d'],
    ['rename', '/w/d/x.txt', '/w/e.txt'],
    ['delete', '/w/d/x.txt'],
  ])('撤回没做成的 %s %s：它清掉的去重记录还原，之前记过的路径照旧只记最早的一次', async (op, path, toPath) => {
    const { svc, disk, files } = makeService();
    disk.set('/w/d/x.txt', 'x0');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/d/x.txt', 'x1');
      (await svc.beforeMutate(path, op, { ...files }, toPath))?.('undone');
      await files.writeFile('/w/d/x.txt', 'x2');
    });
    expect(manifestOf(disk, 's1', 't1')?.files.map(file => [file.action, file.path])).toEqual([
      ['write', '/w/d/x.txt'],
    ]);
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(disk.get('/w/d/x.txt')).toBe('x0');
  });

  it('改 d/x 与移走 d 都没做成、先后撤回：之后再改 d/x 的照第一次改动记，回滚得回去', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/d/x.txt', 'x0');
    await svc.runTurn('t1', 's1', async () => {
      const write = await svc.beforeMutate('/w/d/x.txt', 'write', { ...files });
      const move = await svc.beforeMutate('/w/d', 'rename', { ...files }, '/w/e');
      write?.('undone');
      move?.('undone');
      await files.writeFile('/w/d/x.txt', 'x1');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/d/x.txt'] });
    expect(disk.get('/w/d/x.txt')).toBe('x0');
  });

  it('移走一个没有备份的，两次都没做成、先后撤回：之后移走的照第一次改动记，回滚得回去', async () => {
    const { svc, disk, files } = makeService();
    const content = 'x'.repeat(1024 * 1024 + 1);
    disk.set('/w/big.bin', content);
    await svc.runTurn('t1', 's1', async () => {
      const first = await svc.beforeMutate('/w/big.bin', 'rename', { ...files }, '/w/b1');
      const second = await svc.beforeMutate('/w/big.bin', 'rename', { ...files }, '/w/b2');
      first?.('undone');
      second?.('undone');
      await files.move('/w/big.bin', '/w/b3');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/big.bin'] });
    expect([...disk.keys()].filter(path => path.startsWith('/w/'))).toEqual(['/w/big.bin']);
  });

  it('改过又移走的 d/x 之后，写 d/x 与移走 d 都没做成、先后撤回：再写 d/x 的照新建记，回滚得回去', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/d/x.txt', 'x0');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/d/x.txt', 'x1');
      await files.move('/w/d/x.txt', '/w/d/y.txt');
      const write = await svc.beforeMutate('/w/d/x.txt', 'write', { ...files });
      const move = await svc.beforeMutate('/w/d', 'rename', { ...files }, '/w/e');
      write?.('undone');
      move?.('undone');
      await files.writeFile('/w/d/x.txt', 'x2');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(['/w/d/x.txt', '/w/d/y.txt'].map(path => disk.get(path))).toEqual(['x0', undefined]);
  });

  it.each([
    ['先到的先撤回', 0],
    ['后到的先撤回', 1],
  ] as const)('同时要建同一级目录的两次都没做成，%s：不留记录', async (_order, first) => {
    const { svc, disk, files } = makeService();
    await svc.runTurn('t1', 's1', async () => {
      const both = await Promise.all([1, 2].map(() => svc.beforeMutate('/w/new', 'mkdir', { ...files })));
      await files.writeFile('/w/other.txt', 'o');
      both[first]?.('undone');
      both[1 - first]?.('undone');
    });
    expect(manifestOf(disk, 's1', 't1')?.files.map(file => file.path)).toEqual(['/w/other.txt']);
  });

  it('随机的写、删、移动里夹着没做成的，撤回得或早或晚：回滚都恢复原样', async () => {
    const random = stream(20261222);
    // 这份磁盘分大小写：只差大小写的是两处
    const paths = ['/w/a', '/w/A', '/w/b', '/w/d/x', '/w/d/y', '/w/D/x', '/w/e/x'];
    for (let round = 0; round < 300; round++) {
      const { svc, disk, files } = makeService();
      for (const path of paths) if (random.chance(0.5)) disk.set(path, `${path} 原文`);
      const before = [...disk].filter(([path]) => path.startsWith('/w/')).sort();
      const steps: string[] = [];
      const pending: Array<{ paths: string[]; withdraw: () => void }> = [];
      await svc.runTurn('t1', 's1', async () => {
        for (let i = 0; i < 12; i++) {
          const path = random.pick(paths);
          const toPath = random.pick(paths);
          const op = random.pick(['write', 'delete', 'rename'] as const);
          // 有先后关系的改动，前一件做完或撤回了才做下一件
          const related = (other: string) =>
            [path, toPath].some(each => other === each || other.startsWith(`${each}/`) || each.startsWith(`${other}/`));
          for (const each of pending.filter(({ paths }) => paths.some(related))) {
            each.withdraw();
            pending.splice(pending.indexOf(each), 1);
          }
          // 移动先占住空的目标才交记录：那里有东西的交不出来
          const taken = [...disk.keys()].some(key => key === toPath || key.startsWith(`${toPath}/`));
          if (random.chance(0.4) && !(op === 'rename' && taken)) {
            const at = random.chance(0.4) ? path.replace(/\/[xy]$/, '') : path;
            steps.push(`没做成 ${op} ${at} ${toPath}`);
            const withdraw = await svc.beforeMutate(at, op, { ...files }, op === 'rename' ? toPath : undefined);
            if (withdraw) pending.push({ paths: [at, toPath], withdraw: () => withdraw('undone') });
          } else if (op === 'write') {
            steps.push(`write ${path}`);
            await files.writeFile(path, `第 ${i} 步`);
          } else if (disk.has(path) && (op === 'delete' || !disk.has(toPath))) {
            steps.push(`${op} ${path} ${toPath}`);
            await (op === 'delete' ? files.delete(path) : files.move(path, toPath));
          }
          while (pending.length > 0 && random.chance(0.5)) pending.splice(random.int(pending.length), 1)[0].withdraw();
        }
        for (const { withdraw } of pending) withdraw();
      });
      if (!manifestOf(disk, 's1', 't1')) continue;
      const result = await svc.rollback('s1', 't1', 'code', CREDENTIAL);
      const after = [...disk].filter(([path]) => path.startsWith('/w/')).sort();
      expect({ errors: result.errors, after }, steps.join('\n')).toEqual({ errors: [], after: before });
    }
  });

  it('不记的没有可撤回的：不在任何一轮里、数据目录的 tmp 下', async () => {
    const { svc, files } = makeService();
    expect(await svc.beforeMutate('/w/a.txt', 'write', files)).toBeUndefined();
    await svc.runTurn('t1', 's1', async () => {
      expect(await svc.beforeMutate(`${TMP_DIR}/a.txt`, 'write', files)).toBeUndefined();
    });
  });
});

describe('checkpoint：同一路径上改几次', () => {
  it('上级移走之后在里面新建、再改写：新建记一次，改写不另备份', async () => {
    const { svc, disk, files } = makeService();
    const { lstat } = files;
    // 移走之后原处再有的目录是后来建的
    let birthtime = '2026-01-01';
    files.lstat = async path => ({ ...(await lstat(path)), birthtime });
    disk.set('/w/d/x.txt', 'x0');
    await svc.runTurn('t1', 's1', async () => {
      (await svc.beforeMutate('/w/d', 'rename', { ...files }, '/w/e'))?.('done');
      disk.delete('/w/d/x.txt');
      birthtime = '2026-01-02';
      await files.writeFile('/w/d/x.txt', 'x1');
      await files.writeFile('/w/d/x.txt', 'x2');
    });
    expect(manifestOf(disk, 's1', 't1')?.files.map(file => file.action)).toEqual(['rename', 'write-new']);
  });

  it('两次写入同时要建同一级目录：只记一条', async () => {
    const { svc, disk, files } = makeService();
    await svc.runTurn('t1', 's1', async () => {
      const both = await Promise.all([1, 2].map(() => svc.beforeMutate('/w/new', 'mkdir', { ...files })));
      for (const report of both) report?.('done');
    });
    expect(manifestOf(disk, 's1', 't1')?.files.map(file => file.action)).toEqual(['mkdir']);
  });

  it('改完的样子经最近一次改动时给的只读者读', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'a0');
    const refused = async () => {
      throw new Error('读许可收回了');
    };
    await svc.runTurn('t1', 's1', async () => {
      const first = { ...files };
      (await svc.beforeMutate('/w/a.txt', 'write', first))?.('done');
      Object.assign(first, { lstat: refused, createReadStream: refused });
      await files.writeFile('/w/a.txt', 'a1');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
  });
});

describe('checkpoint：移动的目标', () => {
  it('这一轮新建的 p 被命令删掉之后，q 移到 p 再改写：回滚后 q 是原文', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/q.txt', 'q0');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/p.txt', '新建的');
      disk.delete('/w/p.txt');
      await files.move('/w/q.txt', '/w/p.txt');
      await files.writeFile('/w/p.txt', '改写过');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(['/w/p.txt', '/w/q.txt'].map(path => disk.get(path))).toEqual([undefined, 'q0']);
  });
});

describe('checkpoint：备份写不进', () => {
  it('这次改动不做；同一轮里再改同一个文件时照样备份，回滚恢复原样', async () => {
    const { svc, storage, disk, files } = makeService();
    disk.set('/w/a.txt', '原文');
    await svc.runTurn('t1', 's1', async () => {
      vi.spyOn(storage, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC: no space left'));
      await expect(files.writeFile('/w/a.txt', '第一次')).rejects.toThrow('备份没存下');
      expect(disk.get('/w/a.txt')).toBe('原文');
      await files.writeFile('/w/a.txt', '第二次');
    });
    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(disk.get('/w/a.txt')).toBe('原文');
  });
});

describe('checkpoint：这一轮建的目录', () => {
  it('删不掉的：不在、不是目录、不空的不动也不报，别的原因如实报', async () => {
    const manifest: TurnManifest = {
      turnId: 'turn-a',
      sessionId: 'sess-a',
      startedAt: 1,
      files: [],
      items: ['/w/gone', '/w/file', '/w/full', '/w/locked'].map(at => ({ kind: 'directory', created: true, at })),
      after: {},
      settledAt: 2,
    };
    const { svc, disk, files } = makeService();
    disk.set(`${ROOT}/sess-a/turn-a/manifest.json`, JSON.stringify(manifest));
    disk.set('/w/file', 'f');
    for (const dir of ['full', 'locked']) disk.set(`/w/${dir}/x`, 'x');
    const rmdir = files.rmdir;
    files.rmdir = async (path: string) => {
      if (path === '/w/locked') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return rmdir(path);
    };

    const result = await svc.rollback('sess-a', 'turn-a', 'code', CREDENTIAL);
    expect(result.errors).toEqual([{ path: '/w/locked', reason: 'EACCES: permission denied' }]);
    expect(result.ok).toBe(false);
  });
});

describe('checkpoint：原文件读取失败不得当成「本回合新建」', () => {
  it('覆盖一个读不出来的既有文件 → 记 skipped，回滚不删它', async () => {
    const { svc, disk, files, unreadable } = makeService();
    disk.set('/w/secret.txt', '回合开始前就存在的用户数据');
    unreadable.add('/w/secret.txt');

    await svc.runTurn('turn-sess-a', 'sess-a', async () => {
      await files.writeFile('/w/secret.txt', 'agent 覆盖后的内容');
    });

    const turnId = soleTurnId(disk, 'sess-a');
    const manifest = await svc.getManifest('sess-a', turnId);
    const entry = manifest?.files.find(f => f.path === '/w/secret.txt');
    expect(entry, '这条改动必须被记下来').toBeDefined();
    expect(entry?.action, '读取失败被记成 write-new 的话，回滚会把它删掉').not.toBe('write-new');

    const result = await svc.rollback('sess-a', turnId, 'code', CREDENTIAL);
    expect(disk.has('/w/secret.txt'), '用户文件绝不能因回滚而消失').toBe(true);
    expect(
      result.errors.some(e => e.path === '/w/secret.txt'),
      '应如实报告这条无法回滚',
    ).toBe(true);
  });

  it('真的新建的文件仍记 write-new，回滚照常删除', async () => {
    const { svc, disk, files } = makeService();

    await svc.runTurn('turn-sess-b', 'sess-b', async () => {
      await files.writeFile('/w/brand-new.txt', '本回合新建');
    });

    const turnId = soleTurnId(disk, 'sess-b');
    const manifest = await svc.getManifest('sess-b', turnId);
    expect(manifest?.files.find(f => f.path === '/w/brand-new.txt')?.action).toBe('write-new');

    await svc.rollback('sess-b', turnId, 'code', CREDENTIAL);
    expect(disk.has('/w/brand-new.txt'), '新建文件回滚就该删掉').toBe(false);
  });
});
