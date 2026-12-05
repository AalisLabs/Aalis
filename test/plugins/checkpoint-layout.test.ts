import { describe, expect, it, vi } from 'vitest';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT } from '../fixtures/checkpoint-disk.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 检查点的目录：会话 id、回合 id 一一对应成目录名；进程崩溃或被杀时在跑的回合只落下了备份、没有清单，这个会话下一次提交回合时
// 删掉，还在跑的与正在提交的回合不删。
// ════════════════════════════════════════════════════════════

/** 等这一轮提交触发的回收跑完：它删掉了崩溃留下的目录，剩下的都是微任务 */
async function collected(disk: Map<string, string>, crashedDir: string): Promise<void> {
  await vi.waitFor(() => expect([...disk.keys()].filter(key => key.startsWith(`${crashedDir}/`))).toEqual([]));
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('checkpoint 的目录名', () => {
  it('字面带 _3a 的会话 id、码元是 3ab 的字符与带冒号的不落到同一个目录', async () => {
    const { svc, files } = makeCheckpointService();
    const ids = ['a:b', 'a_3ab', 'a\u03ab'];
    for (const [index, sessionId] of ids.entries()) {
      await svc.runTurn('t1', sessionId, () => files.writeFile(`/w/${index}.txt`, 'x').then(() => {}));
    }

    for (const [index, sessionId] of ids.entries()) {
      expect((await svc.getManifest(sessionId, 't1'))?.files.map(file => file.path)).toEqual([`/w/${index}.txt`]);
    }
  });

  it('回合 id 带要转义的字符：照样列得出、回滚得了', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'orig');
    await svc.runTurn('T:1', 's', () => files.writeFile('/w/a.txt', 'changed').then(() => {}));

    expect((await svc.listTurns('s')).map(turn => turn.turnId)).toEqual(['T:1']);
    expect(await svc.rollback('s', 'T:1', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
    expect(disk.get('/w/a.txt')).toBe('orig');
  });
});

describe('checkpoint 崩溃留下的备份', () => {
  it.each([
    0, 3,
  ])('有备份、没有清单的回合目录在下一次提交时删掉（keepTurns %i）；清单损坏、读不出的不删', async keepTurns => {
    const { svc, disk, files, unreadable } = makeCheckpointService({ keepTurns });
    disk.set(`${ROOT}/s/crashed/blobs/0.bin`, 'orig');
    disk.set(`${ROOT}/s/broken/manifest.json`, '{"turnId":');
    disk.set(`${ROOT}/s/denied/manifest.json`, '{}');
    unreadable.add(`${ROOT}/s/denied/manifest.json`);
    await svc.runTurn('t1', 's', () => files.writeFile('/w/a.txt', 'a').then(() => {}));

    await collected(disk, `${ROOT}/s/crashed`);
    expect(disk.has(`${ROOT}/s/broken/manifest.json`), '损坏的清单留着排查').toBe(true);
    expect(disk.has(`${ROOT}/s/denied/manifest.json`), '读不出、也查不了在不在的留着').toBe(true);
    expect(disk.has(`${ROOT}/s/t1/manifest.json`)).toBe(true);
  });

  it('还在跑的、正在写清单的回合目录不被同会话的回收删掉', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/slow.txt', 'orig');
    const proceed = deferred();
    const slow = svc.runTurn('slow', 's', async () => {
      await files.writeFile('/w/slow.txt', 'changed');
      await proceed.promise;
    });
    await vi.waitFor(() => expect(disk.has(`${ROOT}/s/slow/blobs/0.bin`)).toBe(true));

    // 在跑：没有清单
    disk.set(`${ROOT}/s/crashed/blobs/0.bin`, 'x');
    await svc.runTurn('t1', 's', () => files.writeFile('/w/a.txt', 'a').then(() => {}));
    await collected(disk, `${ROOT}/s/crashed`);
    expect(disk.has(`${ROOT}/s/slow/blobs/0.bin`), '在跑的回合').toBe(true);

    // 正在写清单：卡在写 manifest.json
    const manifestWritten = deferred();
    const writing = deferred();
    const write = storage.writeFile;
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri === `${ROOT}/s/slow/manifest.json`) {
        writing.resolve();
        await manifestWritten.promise;
      }
      await write(uri, data);
    };
    proceed.resolve();
    await writing.promise;
    disk.set(`${ROOT}/s/crashed/blobs/0.bin`, 'x');
    await svc.runTurn('t2', 's', () => files.writeFile('/w/b.txt', 'b').then(() => {}));
    await collected(disk, `${ROOT}/s/crashed`);
    expect(disk.has(`${ROOT}/s/slow/blobs/0.bin`), '正在提交的回合').toBe(true);

    manifestWritten.resolve();
    await slow;
    expect(await svc.rollback('s', 'slow', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/slow.txt'] });
    expect(disk.get('/w/slow.txt')).toBe('orig');
  });

  it('停机时一起提交的几轮：提交其中一轮期间跑的回收不删还没轮到的', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    const proceed = deferred();
    const running = ['t1', 't2'].map(turnId =>
      svc.runTurn(turnId, 's', async () => {
        await files.writeFile(turnId === 't1' ? '/w/a.txt' : '/w/b.txt', 'changed');
        await proceed.promise;
      }),
    );
    await vi.waitFor(() => expect(disk.has(`${ROOT}/s/t2/blobs/0.bin`)).toBe(true));

    // 之前一轮提交触发的回收卡在列目录上，t1 的提交卡在写清单上
    const listing = deferred();
    const listed = deferred();
    const list = storage.list;
    storage.list = async (uri: string) => {
      if (uri === `${ROOT}/s`) {
        listing.resolve();
        await listed.promise;
      }
      return list(uri);
    };
    const manifestWritten = deferred();
    const write = storage.writeFile;
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri === `${ROOT}/s/t1/manifest.json`) await manifestWritten.promise;
      await write(uri, data);
    };
    disk.set(`${ROOT}/s/crashed/blobs/0.bin`, 'x');
    await svc.runTurn('t0', 's', () => files.writeFile('/w/c.txt', 'c').then(() => {}));
    await listing.promise;

    const flushed = svc.flushAll();
    storage.list = list;
    listed.resolve();
    await collected(disk, `${ROOT}/s/crashed`);
    manifestWritten.resolve();
    await flushed;
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
    expect(await svc.rollback('s', 't2', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/b.txt'] });
    proceed.resolve();
    await Promise.all(running);
  });
});
