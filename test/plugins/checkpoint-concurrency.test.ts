import { describe, expect, it, vi } from 'vitest';
import { blobOf, makeCheckpointService as makeService, manifestOf } from '../fixtures/checkpoint-disk.js';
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

  it.each([
    ['存完了清单', true],
    ['还在存清单', false],
  ])('停用时提交了的回合还在跑，%s时它接着写入：不记录，清单写明只记到停用时', async (_when, saved) => {
    const { svc, disk, files } = makeService();
    disk.set('/w/late.txt', 'orig'); // 覆盖已有文件：记录的话会多出一份备份
    const proceed = deferred();
    const running = svc.runTurn('t1', 's', async () => {
      await files.writeFile('/w/a.txt', 'a');
      await proceed.promise;
      await files.writeFile('/w/late.txt', 'late');
    });
    await vi.waitFor(() => expect(disk.get('/w/a.txt')).toBe('a'));
    const flushed = svc.flushAll();
    if (saved) await flushed;
    proceed.resolve();
    await Promise.all([running, flushed]);

    expect(manifestOf(disk, 's', 't1')).toMatchObject({ cut: true });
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
    expect((await svc.turns('s')).map(t => t.turnId)).toEqual(['turn-x']);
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
