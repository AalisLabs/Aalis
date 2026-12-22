import { describe, expect, it } from 'vitest';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { CREDENTIAL, makeCheckpointService, manifestOf, soleTurnId, TMP_DIR } from '../fixtures/checkpoint-disk.js';

// ════════════════════════════════════════════════════════════
// 检查点按真实路径记：改动由存储的本机文件视图交来；数据目录的 tmp 下的不记，其余记。回滚经回滚方交来的凭据开的本机文件视图
// 写回，没给凭据或开不出本机文件视图（存储不支持）时每条如实报错、文件不动，不抛。
// ════════════════════════════════════════════════════════════

describe('检查点按真实路径', () => {
  it('按真实路径记，回滚经这张凭据开的本机文件视图写回', async () => {
    const { svc, disk, files, opened } = makeCheckpointService();
    disk.set('/w/a.txt', 'old');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'new');
      await files.writeFile('/w/b.txt', 'b');
      await files.move('/w/b.txt', '/w/c.txt');
    });
    const turnId = soleTurnId(disk, 's1');
    expect(manifestOf(disk, 's1', turnId)?.files.map(({ path, action, toPath }) => [path, action, toPath])).toEqual([
      ['/w/a.txt', 'write', undefined],
      ['/w/b.txt', 'write-new', undefined],
      ['/w/b.txt', 'rename', '/w/c.txt'],
    ]);
    expect(await svc.rollback('s1', turnId, 'code', CREDENTIAL)).toMatchObject({
      ok: true,
      restored: ['/w/a.txt'],
      deleted: ['/w/c.txt'],
      errors: [],
    });
    expect(opened).toEqual([CREDENTIAL]);
    expect([...disk].filter(([key]) => key.startsWith('/w/'))).toEqual([['/w/a.txt', 'old']]);
  });

  it('数据目录的 tmp 下的不记；只是名字以 tmp 开头的别的目录照记', async () => {
    const { svc, disk, files } = makeCheckpointService();
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile(`${TMP_DIR}/sessions/x/a.txt`, 'a');
      await files.writeFile(`${TMP_DIR}foo/a.txt`, 'a');
    });
    expect(manifestOf(disk, 's1', soleTurnId(disk, 's1'))?.files.map(file => file.path)).toEqual([
      `${TMP_DIR}foo/a.txt`,
    ]);
  });

  it('移动只有两端都在 tmp 下才不记：从 tmp 移进项目、从项目移进 tmp 的照记，回滚原路移回', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set(`${TMP_DIR}/sessions/x/out.png`, 'png');
    disk.set('/w/keep.txt', 'k');
    await svc.runTurn('t1', 's1', async () => {
      await files.move(`${TMP_DIR}/sessions/x/out.png`, '/w/out.png');
      await files.move('/w/keep.txt', `${TMP_DIR}/sessions/x/keep.txt`);
      await files.writeFile(`${TMP_DIR}/sessions/x/a.txt`, 'a');
      await files.move(`${TMP_DIR}/sessions/x/a.txt`, `${TMP_DIR}/sessions/x/b.txt`);
    });
    const turnId = soleTurnId(disk, 's1');
    expect(manifestOf(disk, 's1', turnId)?.files.map(({ path, toPath }) => [path, toPath])).toEqual([
      [`${TMP_DIR}/sessions/x/out.png`, '/w/out.png'],
      ['/w/keep.txt', `${TMP_DIR}/sessions/x/keep.txt`],
    ]);
    expect(await svc.rollback('s1', turnId, 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(disk.has('/w/out.png')).toBe(false);
    expect(disk.get('/w/keep.txt')).toBe('k');
  });

  it('没给凭据、或开不出本机文件视图（存储不支持）：回滚与撤销每条报错进 errors、不抛，文件不动', async () => {
    const { svc, disk, files, storage } = makeCheckpointService();
    disk.set('/w/a.txt', 'old');
    await svc.runTurn('t1', 's1', async () => {
      await files.writeFile('/w/a.txt', 'new');
      await files.move('/w/a.txt', '/w/c.txt');
      await files.writeFile('/w/b.txt', 'b');
    });
    const turnId = soleTurnId(disk, 's1');
    const reasons = (result: { errors: Array<{ path: string; reason: unknown }> }) =>
      result.errors.map(({ path, reason }) => [path, toSource(reason as string)]);
    const unopened = await svc.rollback('s1', turnId, 'code');
    expect(unopened).toMatchObject({ ok: false, restored: [], deleted: [] });
    const noCredential = '没有写回：没有回滚方的触及凭据';
    expect(reasons(unopened)).toEqual([
      ['/w/a.txt', noCredential],
      ['/w/b.txt', noCredential],
    ]);
    // 存储的业务层对不支持本机文件视图的提供者：开视图的调用本身抛错
    const local = storage.local;
    const unsupported = () => {
      throw new Error('存储提供者不支持 local');
    };
    storage.local = unsupported;
    const notOpened = await svc.rollback('s1', turnId, 'code', CREDENTIAL);
    expect(notOpened).toMatchObject({ ok: false, restored: [], deleted: [] });
    expect(reasons(notOpened)).toEqual([
      ['/w/a.txt', '存储提供者不支持 local'],
      ['/w/b.txt', '存储提供者不支持 local'],
    ]);
    expect(['/w/a.txt', '/w/b.txt', '/w/c.txt'].map(path => disk.get(path))).toEqual([undefined, 'b', 'new']);

    storage.local = local;
    expect(await svc.rollback('s1', turnId, 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    storage.local = unsupported;
    const undone = await svc.undoRollback('s1', turnId, CREDENTIAL);
    expect(undone).toMatchObject({ ok: false, restored: [], deleted: [] });
    expect(reasons(undone)).toEqual([
      ['/w/b.txt', '存储提供者不支持 local'],
      ['/w/c.txt', '存储提供者不支持 local'],
    ]);
    expect(disk.get('/w/a.txt')).toBe('old');
    expect(disk.has('/w/b.txt')).toBe(false);
  });
});
