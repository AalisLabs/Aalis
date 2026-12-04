import { describe, expect, it } from 'vitest';
import { blobOf, CREDENTIAL, makeCheckpointService as makeService } from '../fixtures/checkpoint-disk.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// checkpoint 的活跃回合按 turnId 记：几轮可以同时在跑（不同会话的回合并发；agent 让同一会话一轮接一轮，这里让同一会话的
// 两轮重叠，只为把写入交错到最密），一次写入只记进它所在的那一轮（按写入时的异步上下文认），回合外的写入不记进任何一轮。
// 回滚某一轮时，另有回合也改过同一个文件就如实列出：回滚把文件恢复成这一轮第一次改动前的内容，
// 那些回合在这之后的改动会一并被撤掉。
// ════════════════════════════════════════════════════════════

describe('checkpoint 并发回合按写入时所在的回合归属', () => {
  it('同一会话并发两轮改同一个文件：各记各的，备份是各自写入前的内容', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    const t1Wrote = deferred();
    const t2Wrote = deferred();

    await Promise.all([
      svc.runTurn('t1', 's', async () => {
        await files.writeFile('/w/a.txt', 'by-t1');
        t1Wrote.resolve();
        await t2Wrote.promise;
        await files.writeFile('/w/c.txt', 'c');
      }),
      svc.runTurn('t2', 's', async () => {
        await t1Wrote.promise;
        await files.writeFile('/w/a.txt', 'by-t2');
        await files.writeFile('/w/b.txt', 'b');
        t2Wrote.resolve();
      }),
    ]);

    const m1 = await svc.getManifest('s', 't1');
    const m2 = await svc.getManifest('s', 't2');
    expect(m1?.files.map(f => [f.path, f.action])).toEqual([
      ['/w/a.txt', 'write'],
      ['/w/c.txt', 'write-new'],
    ]);
    expect(m2?.files.map(f => [f.path, f.action])).toEqual([
      ['/w/a.txt', 'write'],
      ['/w/b.txt', 'write-new'],
    ]);
    expect(blobOf(disk, 's', 't1', '/w/a.txt')).toBe('orig');
    expect(blobOf(disk, 's', 't2', '/w/a.txt')).toBe('by-t1');
  });

  it('回合外的写入不记进此刻在跑的回合', async () => {
    const { svc, files } = makeService();
    const entered = deferred();
    const proceed = deferred();
    const turn = svc.runTurn('t1', 's', async () => {
      entered.resolve();
      await proceed.promise;
      await files.writeFile('/w/mine.txt', 'x');
    });
    await entered.promise;
    await files.writeFile('/w/outside.txt', 'y');
    proceed.resolve();
    await turn;

    expect((await svc.getManifest('s', 't1'))?.files.map(f => f.path)).toEqual(['/w/mine.txt']);
  });

  it('回合已结束、仍带着它的上下文晚到的写入不记录', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/late.txt', 'orig'); // 覆盖已有文件：记录的话会多出一份备份
    const late = deferred();
    let lateWrite: Promise<string> | undefined;
    await svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'a');
      lateWrite = late.promise.then(() => files.writeFile('/w/late.txt', 'late'));
    });
    const committed = disk.get('ws:/checkpoints/s/t1/manifest.json');
    late.resolve();
    await lateWrite;

    expect(disk.get('ws:/checkpoints/s/t1/manifest.json')).toBe(committed);
    expect((await svc.getManifest('s', 't1'))?.files.map(f => f.path)).toEqual(['/w/a.txt']);
    expect([...disk.keys()].filter(k => k.startsWith('ws:/checkpoints/s/t1/blobs/'))).toEqual([]);
  });

  it('回合以调用方给的 turnId 落盘；回合抛错也照样结束并提交', async () => {
    const { svc, files } = makeService();
    await expect(
      svc.runTurn('turn-x', 's', async () => {
        await files.writeFile('/w/x.txt', 'x');
        throw new Error('回合出错');
      }),
    ).rejects.toThrow('回合出错');
    expect((await svc.listTurns('s')).map(t => t.turnId)).toEqual(['turn-x']);
  });

  it('提交失败只告警：回合本身的结果照常交回', async () => {
    const { svc, storage, files, warns } = makeService();
    const write = storage.writeFile;
    storage.writeFile = async (uri, data) => {
      if (uri.endsWith('/manifest.json')) throw new Error('磁盘已满');
      await write(uri, data);
    };
    const reply = svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'a');
      return 'reply';
    });
    await expect(reply).resolves.toBe('reply');
    expect(warns.some(w => w.includes('磁盘已满'))).toBe(true);
  });
});

describe('回滚时如实提示别的回合也改过的文件', () => {
  it('并发的两轮改过同一个文件：回滚任一轮都列出另一轮；只有自己改过的文件不列', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    const t1Wrote = deferred();
    const t2Wrote = deferred();
    await Promise.all([
      svc.runTurn('t1', 's', async () => {
        await files.writeFile('/w/a.txt', 'by-t1');
        await files.writeFile('/w/only-t1.txt', '1');
        t1Wrote.resolve();
        await t2Wrote.promise;
      }),
      svc.runTurn('t2', 's', async () => {
        await t1Wrote.promise;
        await files.writeFile('/w/a.txt', 'by-t2');
        t2Wrote.resolve();
      }),
    ]);

    const r1 = await svc.rollback('s', 't1', CREDENTIAL);
    expect(r1.ok).toBe(true);
    expect(r1.alsoChangedBy).toEqual([{ path: '/w/a.txt', turnIds: ['t2'] }]);
    expect(disk.get('/w/a.txt'), '回滚照常执行').toBe('orig');

    const r2 = await svc.rollback('s', 't2', CREDENTIAL);
    expect(r2.alsoChangedBy).toEqual([{ path: '/w/a.txt', turnIds: ['t1'] }]);
  });

  it('本轮开始前就结束的回合不算；之后的回合、还在跑的回合都算；移动的目标端也算', async () => {
    const { svc, disk, files } = makeService();
    disk.set('/w/a.txt', 'orig');
    disk.set('/w/m.txt', 'm');
    await svc.runTurn('t0', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t0');
    });
    await new Promise(r => setTimeout(r, 5)); // t0 的结束时刻严格早于 t1 的开始
    await svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t1');
      await files.writeFile('/w/d.txt', 'd');
      await files.move('/w/m.txt', '/w/moved.txt');
    });
    await svc.runTurn('t2', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t2');
      await files.writeFile('/w/moved.txt', 'changed-after-move');
    });
    const entered = deferred();
    const proceed = deferred();
    const t3 = svc.runTurn('t3', 's', async () => {
      await files.writeFile('/w/d.txt', 'by-t3');
      entered.resolve();
      await proceed.promise;
    });
    await entered.promise;
    // 别的会话改同一个文件不在提示范围内
    await svc.runTurn('other', 's-other', async () => {
      await files.writeFile('/w/a.txt', 'by-other');
    });

    const r = await svc.rollback('s', 't1', CREDENTIAL);
    expect(r.alsoChangedBy).toEqual([
      { path: '/w/a.txt', turnIds: ['t2'] },
      { path: '/w/d.txt', turnIds: ['t3'] },
      { path: '/w/moved.txt', turnIds: ['t2'] },
    ]);
    proceed.resolve();
    await t3;
  });

  it('没有别的回合碰过：提示为空', async () => {
    const { svc, files } = makeService();
    await svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'a');
    });
    expect((await svc.rollback('s', 't1', CREDENTIAL)).alsoChangedBy).toEqual([]);
  });

  it('提交途中的回合也算：清单还在落盘的、清单已写下而提交还没返回的，各列一次', async () => {
    const { svc, disk, files, storage } = makeService();
    disk.set('/w/a.txt', 'orig');
    await svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t1');
    });
    const write = storage.writeFile;
    const held = deferred();
    const reached = { t2: deferred(), t3: deferred() };
    // t2 停在写清单之前，t3 停在清单写下之后
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      const turn = /\/(t2|t3)\/manifest\.json$/.exec(uri)?.[1] as 't2' | 't3' | undefined;
      if (turn === undefined) return write(uri, data);
      if (turn === 't3') await write(uri, data);
      reached[turn].resolve();
      await held.promise;
      if (turn === 't2') await write(uri, data);
    };
    const t2 = svc.runTurn('t2', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t2');
    });
    await reached.t2.promise;
    await new Promise(r => setTimeout(r, 5)); // t3 晚于 t2 开始，提示按开始的先后列
    const t3 = svc.runTurn('t3', 's', async () => {
      await files.writeFile('/w/a.txt', 'by-t3');
    });
    await reached.t3.promise;
    expect((await svc.rollback('s', 't1', CREDENTIAL)).alsoChangedBy).toEqual([
      { path: '/w/a.txt', turnIds: ['t2', 't3'] },
    ]);
    held.resolve();
    await Promise.all([t2, t3]);
  });
});
