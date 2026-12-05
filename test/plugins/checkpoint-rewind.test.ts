import { describe, expect, it, vi } from 'vitest';
import { CheckpointServiceImpl, type TurnManifest } from '../../packages/plugin-checkpoint/src/service.js';
import { t } from '../../packages/plugin-checkpoint/src/texts.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT, TMP_DIR } from '../fixtures/checkpoint-disk.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 回滚的三种范围与撤销：回滚文件时，这一轮之后又被改过的路径（不分是谁改的）不动、列进 conflicts，判法是回合结束时记下的样子；
// 只回对话不碰文件；回滚文件的改动记成一份撤销记录，可以撤销一次，撤销按同一规则；回滚过、没撤销的一轮不能再回滚文件；同一轮的
// 回滚与撤销同一时刻只跑一个。
// ════════════════════════════════════════════════════════════

/** 注入记忆替身：存着 stored 这几条，删的时间戳记进 deleted；两个事件记进 emitted */
function withMemory(svc: ReturnType<typeof makeCheckpointService>['svc'], stored: Message[] = []) {
  const deleted: number[][] = [];
  const emitted: string[] = [];
  svc.setDeps({
    memory: {
      use: {
        getMessagesBySessionRange: async (_s: string, from: number, to: number) =>
          stored.filter(m => (m.timestamp as number) >= from && (m.timestamp as number) <= to),
        deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => {
          deleted.push(timestamps);
          return timestamps.length;
        },
      },
    } as never,
    emitMessagesDeleted: sessionId => void emitted.push(`messages-deleted ${sessionId}`),
    emitHistoryChanged: sessionId => void emitted.push(`history ${sessionId}`),
    emitChanged: () => {},
  });
  return { deleted, emitted };
}

/** 跑一轮：body 在这一轮里经本机文件视图改文件 */
async function turn(
  svc: ReturnType<typeof makeCheckpointService>['svc'],
  sessionId: string,
  turnId: string,
  body: () => Promise<unknown>,
) {
  await svc.runTurn(turnId, sessionId, async () => {
    await body();
  });
}

describe('checkpoint 回滚：之后又被改过的不动', () => {
  it('回合之后又被改过的文件不覆盖、列进 conflicts，其余照常回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/b.txt', 'b1');
      await files.writeFile('/w/n.txt', 'n');
    });
    disk.set('/w/a.txt', 'user-edit');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({
      ok: true,
      restored: ['/w/b.txt'],
      deleted: ['/w/n.txt'],
      errors: [],
      conflicts: ['/w/a.txt'],
    });
    expect(disk.get('/w/a.txt')).toBe('user-edit');
    expect(disk.get('/w/b.txt')).toBe('b0');
    expect(disk.has('/w/n.txt')).toBe(false);
  });

  it('本轮新建、之后又被改过的不删；本轮删掉、之后原处又有了文件的不写回', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/d.txt', 'd0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/n.txt', 'n');
      await files.delete('/w/d.txt');
    });
    disk.set('/w/n.txt', 'n-edit');
    disk.set('/w/d.txt', 'd-new');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, restored: [], deleted: [] });
    expect([...result.conflicts].sort()).toEqual(['/w/d.txt', '/w/n.txt']);
    expect(disk.get('/w/n.txt')).toBe('n-edit');
    expect(disk.get('/w/d.txt')).toBe('d-new');
  });

  it('移动之后目标被改过：不移回，目标留着改过的内容；源端照这一轮之前的样子写回', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/f.txt', 'f0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/f.txt', 'f1');
      await files.move('/w/f.txt', '/w/g.txt');
    });
    disk.set('/w/g.txt', 'g-edit');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, conflicts: ['/w/g.txt'], restored: ['/w/f.txt'] });
    expect(disk.get('/w/g.txt')).toBe('g-edit');
    expect(disk.get('/w/f.txt')).toBe('f0');
  });

  it('别的会话在这一轮之后改同一个文件：同样跳过', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's1', 't1', () => files.writeFile('/w/a.txt', 'by-s1'));
    await turn(svc, 's2', 't2', () => files.writeFile('/w/a.txt', 'by-s2'));

    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: ['/w/a.txt'] });
    expect(disk.get('/w/a.txt')).toBe('by-s2');
  });

  it('清单里没记下这一轮结束时样子的路径一律不动；什么都没动的回滚不留撤销', async () => {
    const { svc, disk } = makeCheckpointService();
    const manifest: TurnManifest = {
      turnId: 't1',
      sessionId: 's',
      startedAt: 1,
      endedAt: 2,
      files: [
        { path: '/w/a.txt', action: 'write', blob: '0.bin', originalSize: 2 },
        { path: '/w/n.txt', action: 'write-new' },
      ],
    };
    disk.set(`${ROOT}/s/t1/manifest.json`, JSON.stringify(manifest));
    disk.set(`${ROOT}/s/t1/blobs/0.bin`, 'a0');
    disk.set('/w/a.txt', 'a1');
    disk.set('/w/n.txt', 'n');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, restored: [], deleted: [], conflicts: ['/w/a.txt', '/w/n.txt'] });
    expect(disk.get('/w/a.txt')).toBe('a1');
    expect(disk.get('/w/n.txt')).toBe('n');
    expect((await svc.undoRollback('s', 't1', CREDENTIAL)).errors).toEqual([{ path: '', reason: t('noUndo') }]);
  });

  it('先回滚后一轮、再回滚前一轮：两轮都照常回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await turn(svc, 's', 't2', () => files.writeFile('/w/a.txt', 'a2'));

    expect(await svc.rollback('s', 't2', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(disk.get('/w/a.txt')).toBe('a0');
  });

  it('比不了的（回滚方读不出现在的样子）不动，原因进 errors', async () => {
    const { svc, disk, files, unreadable } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    unreadable.add('/w/a.txt');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: false, restored: [], conflicts: [] });
    expect(result.errors.map(error => error.path)).toEqual(['/w/a.txt']);
    unreadable.delete('/w/a.txt');
    expect(disk.get('/w/a.txt')).toBe('a1');
  });
});

describe('checkpoint 只回对话', () => {
  it('删这一轮的消息、发两个事件，文件不动', async () => {
    const { svc, disk, files } = makeCheckpointService();
    const stored = [
      { role: 'user', content: '改一下', timestamp: 101, metadata: { turnId: 't1' } },
      { role: 'assistant', content: '改好了', timestamp: 102, metadata: { turnId: 't1' } },
    ] as Message[];
    const { deleted, emitted } = withMemory(svc, stored);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(100);
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    vi.useRealTimers();

    const result = await svc.rollback('s', 't1', 'chat', CREDENTIAL);
    expect(result).toEqual({
      ok: true,
      restored: [],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 2,
      removedMessages: stored,
    });
    expect(deleted).toEqual([[101, 102]]);
    expect(emitted).toEqual(['messages-deleted s', 'history s']);
    expect(disk.get('/w/a.txt')).toBe('a1');
  });

  it('没注入记忆服务的实例回滚别的实例记下的一轮：对话没有回滚，报没有记忆服务', async () => {
    const { svc, storage, files } = makeCheckpointService();
    withMemory(svc, [{ role: 'user', content: '改一下', timestamp: 101, metadata: { turnId: 't1' } }] as Message[]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(100);
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    vi.useRealTimers();

    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const cfg = { rootUri: ROOT, tmpDir: TMP_DIR, maxFileSize: 1024 * 1024, keepSessions: 0, keepTurns: 0 };
    const bare = new CheckpointServiceImpl(cfg, logger as never, storage as never);
    expect(await bare.rollback('s', 't1', 'chat', CREDENTIAL)).toMatchObject({
      errors: [{ path: '', reason: t('noMemory') }],
    });
  });
});

describe('checkpoint 撤销回滚', () => {
  it('文件回到回滚之前：改写的写回、回滚删掉的新建文件写回、删掉的又删掉；撤销之后能再回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/d.txt', 'd0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/n.txt', 'n1');
      await files.delete('/w/d.txt');
    });
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect([disk.get('/w/a.txt'), disk.get('/w/n.txt'), disk.get('/w/d.txt')]).toEqual(['a0', undefined, 'd0']);

    const undone = await svc.undoRollback('s', 't1', CREDENTIAL);
    expect(undone).toMatchObject({ ok: true, errors: [], conflicts: [], deletedMessages: 0 });
    expect([...undone.restored].sort()).toEqual(['/w/a.txt', '/w/n.txt']);
    expect(undone.deleted).toEqual(['/w/d.txt']);
    expect([disk.get('/w/a.txt'), disk.get('/w/n.txt'), disk.has('/w/d.txt')]).toEqual(['a1', 'n1', false]);
    expect(
      [...disk.keys()].filter(key => key.startsWith(`${ROOT}/s/t1/undo/`)),
      '撤销记录的备份删掉',
    ).toEqual([]);

    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(disk.get('/w/a.txt')).toBe('a0');
  });

  it('回滚之后又被改过的文件不动、列出，其余照常撤销', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/b.txt', 'b1');
    });
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    disk.set('/w/a.txt', 'user-edit');

    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject({
      ok: true,
      conflicts: ['/w/a.txt'],
      restored: ['/w/b.txt'],
    });
    expect(disk.get('/w/a.txt')).toBe('user-edit');
    expect(disk.get('/w/b.txt')).toBe('b1');
  });

  it('回滚过、没撤销的一轮再回滚文件：拒绝，磁盘与撤销记录不动；只回对话照常', async () => {
    const { svc, disk, files } = makeCheckpointService();
    withMemory(svc);
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await svc.rollback('s', 't1', 'code', CREDENTIAL);

    for (const scope of ['code', 'code-and-chat'] as const) {
      expect(await svc.rollback('s', 't1', scope, CREDENTIAL)).toMatchObject({
        ok: false,
        errors: [{ path: '', reason: t('alreadyRewound') }],
      });
    }
    expect(disk.get('/w/a.txt')).toBe('a0');
    expect(await svc.rollback('s', 't1', 'chat', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
  });

  it('没有可以撤销的回滚：没回滚过、撤销过的再撤销都报错', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    const nothing = { ok: false, errors: [{ path: '', reason: t('noUndo') }] };

    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(nothing);
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    await svc.undoRollback('s', 't1', CREDENTIAL);
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(nothing);
    expect(disk.get('/w/a.txt')).toBe('a1');
  });

  it('清单写不成：回滚的文件照样回滚完，写明不能撤销；撤销的文件照样撤销完，写明撤销记录没删掉、备份留着', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await turn(svc, 's', 't2', () => files.writeFile('/w/b.txt', 'b1'));
    const write = storage.writeFile;
    let failing = '';
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri === failing) throw new Error('disk full');
      await write(uri, data);
    };

    failing = `${ROOT}/s/t1/manifest.json`;
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({
      ok: false,
      restored: ['/w/a.txt'],
      errors: [{ path: '', reason: t('undoNotSaved', { error: 'disk full' }) }],
    });
    expect(disk.get('/w/a.txt')).toBe('a0');

    failing = '';
    await svc.rollback('s', 't2', 'code', CREDENTIAL);
    failing = `${ROOT}/s/t2/manifest.json`;
    expect(await svc.undoRollback('s', 't2', CREDENTIAL)).toMatchObject({
      ok: false,
      restored: ['/w/b.txt'],
      errors: [{ path: '', reason: t('undoNotCleared', { error: 'disk full' }) }],
    });
    expect(disk.get('/w/b.txt')).toBe('b1');
    expect(
      [...disk.keys()].some(key => key.startsWith(`${ROOT}/s/t2/undo/`)),
      '清单还指着它',
    ).toBe(true);
  });

  it('同一轮的回滚与撤销同一时刻只跑一个，后到的报错', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    const read = storage.readFile;
    const reading = deferred();
    const proceed = deferred();
    storage.readFile = async (uri: string) => {
      if (uri.endsWith('/blobs/0.bin')) {
        reading.resolve();
        await proceed.promise;
      }
      return read(uri);
    };

    const first = svc.rollback('s', 't1', 'code', CREDENTIAL);
    await reading.promise;
    const busy = { ok: false, errors: [{ path: '', reason: t('rewinding') }] };
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject(busy);
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(busy);
    proceed.resolve();
    expect(await first).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
  });
});
