import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { type Hooks, hooks as hooksCap } from '../../packages/api-hooks/src/index.js';
import type { ReachCredential } from '../../packages/api-reach/src/index.js';
import {
  type BoundStorage,
  type LocalFiles,
  type MutationReader,
  storage as storageService,
} from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import { configSchema } from '../../packages/plugin-checkpoint/src/config.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import { CheckpointServiceImpl, normalizeConfig } from '../../packages/plugin-checkpoint/src/service.js';
import { t } from '../../packages/plugin-checkpoint/src/texts.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';
import { allows, fullCredential, isolatedCredential } from '../fixtures/reach.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

const parseServiceConfig = (raw: unknown) => normalizeConfig(parseConfig(configSchema, raw), '/d/tmp');

// ════════════════════════════════════════════════════════════
// checkpoint × storage-local 真 fs 集成：回滚承诺必须与磁盘实况一致。用户文件经本机文件视图（全机档的凭据）按真实路径改，
// 回滚带同一张凭据。
// 回归两处「报回滚完成、磁盘却没回去」：
//   1) 目录递归删除完全不进 manifest（清单里没有改动，却照样渲染回滚按钮）
//   2) 移动的回滚只写回源端、从不删目标 → 回滚后文件变两份
// 另守：回滚逆序撤销（LIFO，「移走后又改写目标」才能一并回退）、回落删目标只豁免 ENOENT
// （权限失败则入 errors）、写目录在快照前就被拒（否则幽灵 write-new 让回滚删掉整棵目录）。
// ════════════════════════════════════════════════════════════

describe('checkpoint × storage (真 fs)', () => {
  let base: string;
  let ws: string;
  let app: App;
  let storage: BoundStorage;
  let hooks: Hooks;
  let svc: CheckpointServiceImpl;
  let credential: ReachCredential;
  let files: LocalFiles;

  beforeEach(async () => {
    // 本机文件视图交回真实路径：临时目录先取真实路径（macOS 上经 /var 的符号链接）
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-')));
    ws = join(base, 'ws');
    mkdirSync(ws, { recursive: true });
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(checkpointPlugin, {
      rootDir: 'data:/checkpoints',
      coverage: 'all',
      keepSessions: 0,
      maxFileSize: 1024,
    });
    const host = app.bind({ storage: storageService, checkpoint, hooks: hooksCap });
    storage = host.storage.use;
    hooks = host.hooks.use;
    // runTurn 是实现类上的驱动面，不在对外服务契约里
    svc = host.checkpoint.use as CheckpointServiceImpl;
    credential = fullCredential();
    files = storage.local(credential);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  /** 在一个回合里跑 body，返回该会话唯一的 turnId */
  async function runTurn(sessionId: string, body: () => Promise<void>): Promise<string> {
    await svc.runTurn(`turn-${sessionId}`, sessionId, body);
    const turns = await svc.turns(sessionId);
    expect(turns).toHaveLength(1);
    return (turns[0] as { turnId: string }).turnId;
  }

  it('目录名只用小写字母、数字、- 与 _ 起头的转义；会话 id 为 .. 时清单仍在 rootDir 之下', async () => {
    for (const [sessionId, name] of [
      ['Ab', 'upper.txt'],
      ['..', 'dots.txt'],
    ] as const) {
      await svc.runTurn('turn-x', sessionId, async () => {
        await files.writeFile(join(ws, name), 'x');
      });
    }

    const root = await storage.resolveLocalPath!('data:/checkpoints');
    const dirs = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isDirectory());
    expect(dirs.length).toBeGreaterThan(0);
    for (const dir of dirs) expect(dir.name).toMatch(/^[a-z0-9_-]+$/);
    expect(existsSync(join(root, '..', 'turn-x'))).toBe(false);
    expect(await svc.getManifest('Ab', 'turn-x')).toMatchObject({ sessionId: 'Ab' });
    expect(await svc.getManifest('..', 'turn-x')).toMatchObject({ sessionId: '..' });
  });

  it('目录递归删除：记一条不可回滚的改动，回滚如实报失败', async () => {
    mkdirSync(join(ws, 'dir', 'sub'), { recursive: true });
    writeFileSync(join(ws, 'dir', 'sub', 'f.txt'), 'deep');

    const turnId = await runTurn('s1', async () => {
      await files.delete(join(ws, 'dir'));
    });
    expect(existsSync(join(ws, 'dir'))).toBe(false);

    const manifest = await svc.getManifest('s1', turnId);
    expect(manifest?.files).toHaveLength(1);
    expect(manifest?.files[0]).toMatchObject({ path: join(ws, 'dir'), action: 'delete' });
    expect(manifest?.items[0]?.skipped).toEqual(t('notSnapshotDirectory')); // 目录没快照 → 必须显式标注

    expect(await svc.turns('s1')).toEqual([{ turnId, files: true, chat: false, undo: false }]); // 界面看得到本回合动了文件
    const result = await svc.rollback('s1', turnId, 'code', credential);
    expect(result.ok).toBe(false); // 不假装成功
    expect(result.errors.map(e => e.path)).toEqual([join(ws, 'dir')]);
  });

  it('删掉的符号链接：不备份它指到的内容，回滚不写回、在 errors 里写明是链接，原处不出现一份普通文件', async () => {
    writeFileSync(join(ws, 'target.txt'), 'T');
    symlinkSync('target.txt', join(ws, 'current'));

    const turnId = await runTurn('s26', async () => {
      await files.delete(join(ws, 'current'));
    });
    expect((await svc.getManifest('s26', turnId))?.files).toEqual([
      { at: expect.any(Number), path: join(ws, 'current'), action: 'delete' },
    ]);

    expect(await svc.rollback('s26', turnId, 'code', credential)).toMatchObject({
      ok: false,
      restored: [],
      errors: [{ path: join(ws, 'current'), reason: t('notSnapshotSymlink') }],
    });
    expect(readdirSync(ws)).toEqual(['target.txt']);
    expect(readFileSync(join(ws, 'target.txt'), 'utf-8')).toBe('T');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '移走的符号链接：回滚把链接本身原路移回；移不回的报原因，原处不写一份普通文件',
    async () => {
      const target = join(ws, 'target.txt');
      writeFileSync(target, 'T');
      symlinkSync(target, join(ws, 'a'));
      symlinkSync(target, join(ws, 'b'));
      mkdirSync(join(ws, 'locked'));

      const turnId = await runTurn('s27', async () => {
        await files.move(join(ws, 'a'), join(ws, 'a2'));
        await files.move(join(ws, 'b'), join(ws, 'locked', 'b'));
      });
      // 链接移不出这个目录：回滚移不回 b
      chmodSync(join(ws, 'locked'), 0o555);
      try {
        const result = await svc.rollback('s27', turnId, 'code', credential);
        expect(result).toMatchObject({ ok: false, restored: [join(ws, 'a')], deleted: [] });
        expect(result.errors.map(e => e.path)).toEqual([join(ws, 'b')]);
        expect(result.errors[0]?.reason).toContain('EACCES');
      } finally {
        chmodSync(join(ws, 'locked'), 0o755);
      }
      expect(readlinkSync(join(ws, 'a'))).toBe(target);
      expect(readdirSync(ws).sort()).toEqual(['a', 'locked', 'target.txt']);
      expect(readlinkSync(join(ws, 'locked', 'b'))).toBe(target);
    },
  );

  it('隔离档里批了写围栏外的路径：凭据读不得它们，写前快照照样记下原内容与回合结束时的样子，回滚恢复原样', async () => {
    const target = join(ws, 'notes.md');
    writeFileSync(target, 'ORIGINAL\n');
    const fence = join(base, 'fence');
    mkdirSync(fence);
    writeFileSync(join(fence, 'out.md'), 'OUT\n');
    const isolated = isolatedCredential(fence);
    const requests = [
      { effect: 'write' as const, path: target },
      { effect: 'write' as const, path: join(ws, 'out.md'), whole: true as const },
    ];
    expect(await isolated.require(requests, async () => ({ ok: true }))).toEqual({ allowed: true });
    expect(await allows(isolated, 'read', target)).toBe(false);
    expect(await allows(isolated, 'read', join(ws, 'out.md'))).toBe(false);

    const turnId = await runTurn('s-fence', async () => {
      const view = storage.local(isolated);
      await view.writeFile(target, 'NEW\n');
      await view.move(join(fence, 'out.md'), join(ws, 'out.md'));
      await view.writeFile(join(fence, 'later.md'), '之后另一处的改动');
    });
    expect(readFileSync(target, 'utf-8')).toBe('NEW\n');

    const result = await svc.rollback('s-fence', turnId, 'code', credential);
    expect(result).toMatchObject({ ok: true, errors: [], conflicts: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL\n');
    expect(readFileSync(join(fence, 'out.md'), 'utf-8')).toBe('OUT\n');
    expect(existsSync(join(ws, 'out.md'))).toBe(false);
  });

  it('批了写、没批读的文件按另一种大小写给出：照样备份得上、记得下回合结束时的样子，回滚恢复原样', async ctx => {
    writeFileSync(join(ws, 'README.md'), 'ORIGINAL');
    const typed = join(ws, 'readme.MD');
    if (!existsSync(typed)) return ctx.skip(); // 分大小写的卷上是两个文件
    const fence = join(base, 'fence');
    mkdirSync(fence);
    const isolated = isolatedCredential(fence);
    await isolated.require([{ effect: 'write', path: typed }], async () => ({ ok: true }));
    expect(await allows(isolated, 'read', join(ws, 'README.md'))).toBe(false);

    const turnId = await runTurn('s-case', async () => {
      await storage.local(isolated).writeFile(typed, 'NEW');
      // 命令换了它的大小写，之后又有别处的改动
      renameSync(typed, join(ws, 'Readme.md'));
      await storage.local(isolated).writeFile(join(fence, 'later.md'), 'x');
    });
    const result = await svc.rollback('s-case', turnId, 'code', credential);
    expect(result).toMatchObject({ ok: true, restored: [join(ws, 'README.md')], errors: [], conflicts: [] });
    expect(readFileSync(typed, 'utf-8')).toBe('ORIGINAL');
  });

  it('批了写、没批读的目录改过里面的文件再移走：记得下回合结束时的样子，回滚恢复原样', async () => {
    writeFileSync(join(ws, 'keep.txt'), 'ORIGINAL');
    const fence = join(base, 'fence');
    mkdirSync(fence);
    const isolated = isolatedCredential(fence);
    const to = `${ws}-moved`;
    await isolated.require(
      [
        { effect: 'write', path: ws, whole: true },
        { effect: 'write', path: to, whole: true },
      ],
      async () => ({ ok: true }),
    );
    expect(await allows(isolated, 'read', join(to, 'keep.txt'))).toBe(false);

    const turnId = await runTurn('s-moved', async () => {
      await storage.local(isolated).writeFile(join(ws, 'keep.txt'), 'NEW');
      await storage.local(isolated).move(ws, to);
    });
    const result = await svc.rollback('s-moved', turnId, 'code', credential);
    expect(result).toMatchObject({ ok: true, errors: [], conflicts: [] });
    expect(readFileSync(join(ws, 'keep.txt'), 'utf-8')).toBe('ORIGINAL');
  });

  it('move 回滚：源端复原且目标被清掉，不留重复文件', async () => {
    writeFileSync(join(ws, 'a.txt'), 'hello');

    const turnId = await runTurn('s2', async () => {
      await files.move(join(ws, 'a.txt'), join(ws, 'sub', 'b.txt'));
    });
    expect(existsSync(join(ws, 'sub', 'b.txt'))).toBe(true);
    expect(existsSync(join(ws, 'a.txt'))).toBe(false);

    const result = await svc.rollback('s2', turnId, 'code', credential);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('hello');
    expect(existsSync(join(ws, 'sub', 'b.txt'))).toBe(false); // 关键：目标不能留着
  });

  it('目录 move 回滚：整棵树移回原处', async () => {
    mkdirSync(join(ws, 'tree'), { recursive: true });
    writeFileSync(join(ws, 'tree', 'x.txt'), 'inside');

    const turnId = await runTurn('s4', async () => {
      await files.move(join(ws, 'tree'), join(ws, 'archive', 'tree'));
    });
    expect(existsSync(join(ws, 'archive', 'tree', 'x.txt'))).toBe(true);

    const result = await svc.rollback('s4', turnId, 'code', credential);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, 'tree', 'x.txt'), 'utf-8')).toBe('inside');
    expect(existsSync(join(ws, 'archive')), '移动时顺带建的目录移回之后已空，一并删掉').toBe(false);
  });

  it('回滚删掉这一轮新建的文件时一并删掉这一轮建的、已空的目录；回合前就有的、之后又放进东西的目录不动', async () => {
    mkdirSync(join(ws, 'keep'));
    const turnId = await runTurn('s14', async () => {
      await files.writeFile(join(ws, 'keep', 'new', 'deep', 'f.txt'), 'f');
      await files.writeFile(join(ws, 'made', 'x.txt'), 'x');
      await files.mkdir(join(ws, 'empty', 'sub'));
      await files.writeFile(join(ws, 'linked', 'x.txt'), 'x');
    });
    writeFileSync(join(ws, 'made', 'other.txt'), '回合之后放进来的');
    // 回滚方列不出来的东西（断掉的链接）：按「列出来是空的」删会连它一起删掉
    symlinkSync(join(ws, 'nowhere'), join(ws, 'linked', 'dangling'));

    const result = await svc.rollback('s14', turnId, 'code', credential);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect([...result.deleted].sort(), '目录不计').toEqual(
      [join(ws, 'keep', 'new', 'deep', 'f.txt'), join(ws, 'linked', 'x.txt'), join(ws, 'made', 'x.txt')].sort(),
    );
    expect(existsSync(join(ws, 'keep'))).toBe(true);
    expect(existsSync(join(ws, 'keep', 'new'))).toBe(false);
    expect(readdirSync(join(ws, 'made'))).toEqual(['other.txt']);
    expect(existsSync(join(ws, 'empty'))).toBe(false);
    expect(lstatSync(join(ws, 'linked', 'dangling')).isSymbolicLink()).toBe(true);
  });

  it('移动时顺带建的父目录，移回之后删掉', async () => {
    writeFileSync(join(ws, 'a.txt'), 'a');
    const turnId = await runTurn('s15', async () => {
      await files.move(join(ws, 'a.txt'), join(ws, 'arch', '2026', 'a.txt'));
    });

    expect(await svc.rollback('s15', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('a');
    expect(existsSync(join(ws, 'arch'))).toBe(false);
  });

  it('改动只列文件：这一轮建的目录不列', async () => {
    await runTurn('s16', async () => {
      await files.writeFile(join(ws, 'made', 'x.txt'), 'x');
    });
    expect((await svc.changes('s16')).map(change => [change.path, change.action])).toEqual([
      [join(ws, 'made', 'x.txt'), 'write-new'],
    ]);
  });

  it.skipIf(process.platform === 'win32')('恢复这一轮删掉的文件照原来的权限位', async () => {
    writeFileSync(join(ws, 'run.sh'), '#!/bin/sh\n');
    chmodSync(join(ws, 'run.sh'), 0o755);
    writeFileSync(join(ws, 'token.txt'), 'secret-value');
    chmodSync(join(ws, 'token.txt'), 0o600);
    const turnId = await runTurn('s17', async () => {
      await files.delete(join(ws, 'run.sh'));
      await files.delete(join(ws, 'token.txt'));
    });

    expect(await svc.rollback('s17', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(statSync(join(ws, 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(ws, 'token.txt')).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '超过 maxFileSize 的原文件不读内容，清单里记文件过大',
    async () => {
      writeFileSync(join(ws, 'big.bin'), Buffer.alloc(2048));
      chmodSync(join(ws, 'big.bin'), 0o200); // 只写：读的话抛错，记成读取失败
      const turnId = await runTurn('s18', async () => {
        await files.writeFile(join(ws, 'big.bin'), 'small');
      });

      const [item] = (await svc.getManifest('s18', turnId))?.items ?? [];
      expect(item?.skipped).toEqual(t('tooLarge', { size: 2048, max: 1024 }));
    },
  );

  it('move 后又改写目标：逆序回滚让源端复原且目标消失', async () => {
    writeFileSync(join(ws, 'a.txt'), 'orig');

    const turnId = await runTurn('s6', async () => {
      await files.move(join(ws, 'a.txt'), join(ws, 'b.txt'));
      await files.writeFile(join(ws, 'b.txt'), 'changed'); // 同回合内再改目标
    });
    expect(readFileSync(join(ws, 'b.txt'), 'utf-8')).toBe('changed');

    const result = await svc.rollback('s6', turnId, 'code', credential);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('orig');
    expect(existsSync(join(ws, 'b.txt'))).toBe(false); // 正序回滚会把 b.txt 的快照又写回来
  });

  it('本回合新建后又移走：回滚两端都不留文件', async () => {
    const turnId = await runTurn('s10', async () => {
      await files.writeFile(join(ws, 'n.txt'), 'new'); // write-new
      await files.move(join(ws, 'n.txt'), join(ws, 'dst', 'n.txt')); // 同回合内再移走同一路径
    });
    expect(existsSync(join(ws, 'dst', 'n.txt'))).toBe(true);

    const manifest = await svc.getManifest('s10', turnId);
    expect(manifest?.files.map(f => f.action)).toEqual(['write-new', 'mkdir', 'rename']); // 移动条目不得被按路径去重吞掉

    const result = await svc.rollback('s10', turnId, 'code', credential);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(existsSync(join(ws, 'dst', 'n.txt'))).toBe(false); // 目标端不能留
    expect(existsSync(join(ws, 'n.txt'))).toBe(false); // 源端也不能冒出来
  });

  it('本回合新建后又删掉：没有要回来的，回滚 ok:true', async () => {
    const turnId = await runTurn('s12', async () => {
      await files.writeFile(join(ws, 'gone.txt'), 'new'); // write-new
      await files.delete(join(ws, 'gone.txt'));
    });
    expect(existsSync(join(ws, 'gone.txt'))).toBe(false);

    const manifest = await svc.getManifest('s12', turnId);
    expect(manifest?.files.map(f => f.action)).toEqual(['write-new', 'delete']);

    const result = await svc.rollback('s12', turnId, 'code', credential);
    expect(result.errors).toEqual([]); // 目标已不在 = 期望状态已达成，不算失败
    expect(result.ok).toBe(true);
    expect(existsSync(join(ws, 'gone.txt'))).toBe(false);
  });

  it('本回合覆盖写后又移走：回滚源端复原原文、目标不留', async () => {
    writeFileSync(join(ws, 'o.txt'), 'orig');

    const turnId = await runTurn('s11', async () => {
      await files.writeFile(join(ws, 'o.txt'), 'changed');
      await files.move(join(ws, 'o.txt'), join(ws, 'dst', 'o.txt'));
    });
    expect(readFileSync(join(ws, 'dst', 'o.txt'), 'utf-8')).toBe('changed');

    const manifest = await svc.getManifest('s11', turnId);
    expect(manifest?.files.map(f => f.action)).toEqual(['write', 'mkdir', 'rename']);

    const result = await svc.rollback('s11', turnId, 'code', credential);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, 'o.txt'), 'utf-8')).toBe('orig'); // 先移回源端，再写回原文
    expect(existsSync(join(ws, 'dst', 'o.txt'))).toBe(false);
  });

  /** ws 下的样子：名字对内容，目录记作 dir */
  const tree = () =>
    Object.fromEntries(
      readdirSync(ws)
        .sort()
        .map(name => {
          const path = join(ws, name);
          return [name, statSync(path).isDirectory() ? 'dir' : readFileSync(path, 'utf-8')];
        }),
    );

  it('改写、移走之后在原路径新建同名文件：新建的照新的改动记，回滚删掉它、移回再写回原文', async () => {
    writeFileSync(join(ws, 'a.txt'), 'orig');
    const turnId = await runTurn('s20', async () => {
      await files.writeFile(join(ws, 'a.txt'), 'edited');
      await files.move(join(ws, 'a.txt'), join(ws, 'b.txt'));
      await files.writeFile(join(ws, 'a.txt'), 'fresh');
    });
    expect(await svc.rollback('s20', turnId, 'code', credential)).toMatchObject({
      ok: true,
      errors: [],
      conflicts: [],
    });
    expect(tree()).toEqual({ 'a.txt': 'orig' });
  });

  it('删掉之后在原路径新建同名文件：回滚删掉新建的、写回原文', async () => {
    writeFileSync(join(ws, 'a.txt'), 'orig');
    const turnId = await runTurn('s21', async () => {
      await files.delete(join(ws, 'a.txt'));
      await files.writeFile(join(ws, 'a.txt'), 'fresh');
    });
    expect(await svc.rollback('s21', turnId, 'code', credential)).toMatchObject({
      ok: true,
      errors: [],
      conflicts: [],
    });
    expect(tree()).toEqual({ 'a.txt': 'orig' });
  });

  it('改写目录下的文件、把目录移走，再在原处写同名文件：回滚后目录下是原文，移走的那份不留', async () => {
    mkdirSync(join(ws, 'd'));
    writeFileSync(join(ws, 'd', 'x'), 'orig');
    const turnId = await runTurn('s24', async () => {
      await files.writeFile(join(ws, 'd', 'x'), 'edited');
      await files.move(join(ws, 'd'), join(ws, 'e'));
      await files.writeFile(join(ws, 'd', 'x'), 'fresh');
    });
    expect(await svc.rollback('s24', turnId, 'code', credential)).toMatchObject({
      ok: true,
      errors: [],
      conflicts: [],
    });
    expect(tree()).toEqual({ d: 'dir' });
    expect(readFileSync(join(ws, 'd', 'x'), 'utf-8')).toBe('orig');
  });

  it('移走、删掉一个路径只让它与它下面的路径重新记：名字以它开头的兄弟路径照旧只记最早的一次', async () => {
    writeFileSync(join(ws, 'd'), 'D');
    writeFileSync(join(ws, 'dx'), 'orig');
    const turnId = await runTurn('s25', async () => {
      await files.writeFile(join(ws, 'dx'), 'e1');
      await files.delete(join(ws, 'd'));
      await files.writeFile(join(ws, 'dx'), 'e2');
    });
    expect((await svc.getManifest('s25', turnId))?.files.map(f => [f.path, f.action])).toEqual([
      [join(ws, 'dx'), 'write'],
      [join(ws, 'd'), 'delete'],
    ]);
    expect(await svc.rollback('s25', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(tree()).toEqual({ d: 'D', dx: 'orig' });
  });

  it('新建目录、删掉它、再在同一路径写文件：回滚后这个文件不在', async () => {
    const turnId = await runTurn('s22', async () => {
      await files.writeFile(join(ws, 'out', 'a.txt'), '1');
      await files.delete(join(ws, 'out'));
      await files.writeFile(join(ws, 'out'), 'file');
    });
    expect(await svc.rollback('s22', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(tree()).toEqual({});
  });

  it('改写、移走、再改写目标：目标另记一条带备份的写入，回滚先写回目标、移回，再写回原文', async () => {
    writeFileSync(join(ws, 'a.txt'), 'orig');
    const turnId = await runTurn('s23', async () => {
      await files.writeFile(join(ws, 'a.txt'), 'edited');
      await files.move(join(ws, 'a.txt'), join(ws, 'b.txt'));
      await files.writeFile(join(ws, 'b.txt'), 'changed');
    });
    expect(await svc.rollback('s23', turnId, 'code', credential)).toMatchObject({
      ok: true,
      errors: [],
      conflicts: [],
    });
    expect(tree()).toEqual({ 'a.txt': 'orig' });
  });

  it('回滚过的一轮再回滚文件被拒、文件不动；撤销之后再回滚照常', async () => {
    writeFileSync(join(ws, 'c.txt'), 'body-c');

    const turnId = await runTurn('s7', async () => {
      await files.move(join(ws, 'c.txt'), join(ws, 'moved', 'c.txt'));
    });

    expect(await svc.rollback('s7', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(await svc.rollback('s7', turnId, 'code', credential)).toMatchObject({
      ok: false,
      errors: [{ path: '', reason: t('alreadyRewound') }],
    });
    expect(readFileSync(join(ws, 'c.txt'), 'utf-8')).toBe('body-c');

    expect(await svc.undoRollback('s7', turnId, credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(join(ws, 'moved', 'c.txt'), 'utf-8')).toBe('body-c');
    expect(existsSync(join(ws, 'c.txt'))).toBe(false);
    expect(await svc.rollback('s7', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(join(ws, 'c.txt'), 'utf-8')).toBe('body-c');
    expect(existsSync(join(ws, 'moved'))).toBe(false);
  });

  it('回滚清掉的空目录，撤销时建回', async () => {
    const turnId = await runTurn('s19', async () => {
      await files.writeFile(join(ws, 'made', 'deep', 'x.txt'), 'x');
      await files.mkdir(join(ws, 'made', 'empty'));
    });
    expect(await svc.rollback('s19', turnId, 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(existsSync(join(ws, 'made'))).toBe(false);

    expect(await svc.undoRollback('s19', turnId, credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(join(ws, 'made', 'deep', 'x.txt'), 'utf-8')).toBe('x');
    expect(readdirSync(join(ws, 'made')).sort()).toEqual(['deep', 'empty']);
  });

  it('之后又被改过（大小不变、内容不同）的文件不覆盖；之后没动的照常回滚', async () => {
    writeFileSync(join(ws, 'a.txt'), 'a0');
    writeFileSync(join(ws, 'b.txt'), 'b0');
    const turnId = await runTurn('s20', async () => {
      await files.writeFile(join(ws, 'a.txt'), 'a1');
      await files.writeFile(join(ws, 'b.txt'), 'b1');
    });
    writeFileSync(join(ws, 'a.txt'), 'a2');

    expect(await svc.rollback('s20', turnId, 'code', credential)).toMatchObject({
      ok: true,
      restored: [join(ws, 'b.txt')],
      conflicts: [join(ws, 'a.txt')],
    });
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('a2');
    expect(readFileSync(join(ws, 'b.txt'), 'utf-8')).toBe('b0');
  });

  it('回落删目标因权限失败：如实入 errors 且 ok:false；写回的源端照原来的权限位', async () => {
    writeFileSync(join(ws, 'p.txt'), 'body-p');
    chmodSync(join(ws, 'p.txt'), 0o640);

    const turnId = await runTurn('s9', async () => {
      await files.move(join(ws, 'p.txt'), join(ws, 'moved', 'p.txt'));
    });

    // 故障的本机文件视图：move 抛错（强制走「写回源端 + 删目标」回落），删目标抛 EACCES——非 ENOENT，不该被豁免。
    // 另行创建一个读同一 checkpoint 目录的服务实例，经构造参数注入一个开出这份视图的存储
    // 业务句柄是转发句柄、视图的方法在原型上，展开都得不到：在它们之上覆盖，其余沿原型链转发
    const faultyFiles: LocalFiles = Object.assign(Object.create(files) as LocalFiles, {
      move: async () => {
        throw new Error('EEXIST: target already exists');
      },
      delete: async (path: string) => {
        const err = new Error(`EACCES: permission denied, unlink '${path}'`) as Error & { code?: string };
        err.code = 'EACCES';
        throw err;
      },
    });
    const faulty: BoundStorage = Object.assign(Object.create(storage) as BoundStorage, {
      local: () => faultyFiles,
    });
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const faultySvc = new CheckpointServiceImpl(
      parseServiceConfig({ rootDir: 'data:/checkpoints', keepSessions: 0 }),
      logger as never,
      faulty,
      () => [],
      new AbortController().signal,
    );

    const result = await faultySvc.rollback('s9', turnId, 'code', credential);
    expect(result.restored).toEqual([join(ws, 'p.txt')]); // 源端已复原
    expect(result.deleted).toEqual([]); // 没谎报删掉
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.path).toBe(join(ws, 'moved', 'p.txt'));
    expect(result.errors[0]?.reason).toContain('EACCES');
    expect(result.ok).toBe(false);
    expect(readFileSync(join(ws, 'p.txt'), 'utf-8')).toBe('body-p');
    if (process.platform !== 'win32') expect(statSync(join(ws, 'p.txt')).mode & 0o777).toBe(0o640);
  });

  // storage-local 的快照闭包只把「目录」与 ENOENT 当作「不存在」，其余读失败必须抛给 checkpoint：
  // 压成 null 会把回合前就有、却没备份的文件记成 write-new，回滚时直接删掉。
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '覆盖读不出的既有文件：记 write + skipped，回滚如实报失败且文件还在',
    async () => {
      writeFileSync(join(ws, 'secret.txt'), 'old');
      chmodSync(join(ws, 'secret.txt'), 0o000);

      const turnId = await runTurn('s13', async () => {
        await files.writeFile(join(ws, 'secret.txt'), 'new'); // 先写 tmp 再 rename，覆盖 0o000 文件能成功
      });

      const manifest = await svc.getManifest('s13', turnId);
      const entry = manifest?.files.find(f => f.path === join(ws, 'secret.txt'));
      expect(entry?.action, '读不出不等于不存在，不得记成本回合新建').toBe('write');

      const result = await svc.rollback('s13', turnId, 'code', credential);
      expect(result.ok).toBe(false);
      expect(result.errors.map(e => e.path)).toContain(join(ws, 'secret.txt'));
      expect(existsSync(join(ws, 'secret.txt')), '回滚不得删掉回合前就有的文件').toBe(true);
    },
  );

  it('写目录：直接报错且不记入，回滚不会删掉整棵目录', async () => {
    mkdirSync(join(ws, 'd'), { recursive: true });
    writeFileSync(join(ws, 'd', 'inside.txt'), 'keep');

    const turnId = await runTurn('s8', async () => {
      await expect(files.writeFile(join(ws, 'd'), 'x')).rejects.toThrow(/不能覆盖目录/);
      await files.writeFile(join(ws, 'other.txt'), 'new'); // 有改动才落盘 manifest
    });

    const manifest = await svc.getManifest('s8', turnId);
    expect(manifest?.files.map(f => f.path)).toEqual([join(ws, 'other.txt')]); // 目录不得留下幽灵 write-new

    const result = await svc.rollback('s8', turnId, 'code', credential);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, 'd', 'inside.txt'), 'utf-8')).toBe('keep');
  });

  /** 这一轮记下的各条改动：动作与路径 */
  const recordedIn = async (sessionId: string) =>
    (await svc.getManifest(sessionId, `turn-${sessionId}`))?.files.map(f => [f.action, f.path]);

  it('排他写没占住目标：这一轮没写成，不留记录，回滚不删别人写成的那个文件', async () => {
    const target = join(ws, 'same.txt');
    const { beforeMutate } = CheckpointServiceImpl.prototype;
    // 查过目标不在之后、占住之前，别人把它建了出来
    const spy = vi.spyOn(CheckpointServiceImpl.prototype, 'beforeMutate').mockImplementation(async function (
      this: CheckpointServiceImpl,
      ...args
    ) {
      const report = await beforeMutate.apply(this, args);
      writeFileSync(target, 'other');
      return report;
    });
    await runTurn('s-lost', async () => {
      await expect(files.writeFile(target, 'mine', { exclusive: true })).rejects.toThrow(/已存在/);
      spy.mockRestore();
      await files.writeFile(join(ws, 'mine.txt'), 'x');
    });
    expect(await recordedIn('s-lost')).toEqual([['write-new', join(ws, 'mine.txt')]]);
    expect(await svc.rollback('s-lost', 'turn-s-lost', 'code', credential)).toMatchObject({
      ok: true,
      deleted: [join(ws, 'mine.txt')],
    });
    expect(readFileSync(target, 'utf-8')).toBe('other');
  });

  it('目录移进它自己里面：移不成，不留移动的记录；顺带建的上级目录照记，之前记过的路径照旧只记最早的一次', async () => {
    const dir = join(ws, 'd');
    mkdirSync(dir);
    writeFileSync(join(dir, 'x.txt'), 'x0');
    await runTurn('s-self', async () => {
      await files.writeFile(join(dir, 'x.txt'), 'x1');
      await expect(files.move(dir, join(dir, 'in', 'd'))).rejects.toThrow('EINVAL');
      await files.writeFile(join(dir, 'x.txt'), 'x2');
    });
    expect(await recordedIn('s-self')).toEqual([
      ['write', join(dir, 'x.txt')],
      ['mkdir', join(dir, 'in')],
    ]);
    expect(await svc.rollback('s-self', 'turn-s-self', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readdirSync(ws, { recursive: true }).map(String).sort()).toEqual(['d', join('d', 'x.txt')]);
    expect(readFileSync(join(dir, 'x.txt'), 'utf-8')).toBe('x0');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '只读目录里写、删、移、删空目录、建目录都没做成：不留记录；之后做成的照第一次改动记',
    async () => {
      const dir = join(ws, 'ro');
      const [kept, gone, moved, empty] = ['kept.txt', 'gone.txt', 'moved.txt', 'empty'].map(name => join(dir, name));
      mkdirSync(dir);
      for (const path of [kept, gone, moved]) writeFileSync(path, 'old');
      const change = [
        () => files.writeFile(kept, 'new'),
        () => files.delete(gone),
        () => files.move(moved, join(ws, 'to.txt')),
        () => files.rmdir(empty),
        () => files.mkdir(join(dir, 'made', 'in')),
      ];
      await runTurn('s-ro', async () => {
        await files.mkdir(empty);
        chmodSync(dir, 0o555);
        try {
          for (const act of change) await expect(act()).rejects.toThrow('EACCES');
          expect((await svc.changes('s-ro')).map(({ path }) => path)).toEqual([]);
        } finally {
          chmodSync(dir, 0o755);
        }
        for (const act of change) await act();
      });
      expect(await recordedIn('s-ro')).toEqual([
        ['mkdir', empty],
        ['write', kept],
        ['delete', gone],
        ['rename', moved],
        ['rmdir', empty],
        ['mkdir', join(dir, 'made')],
        ['mkdir', join(dir, 'made', 'in')],
      ]);
      expect(await svc.rollback('s-ro', 'turn-s-ro', 'code', credential)).toMatchObject({ ok: true, errors: [] });
      expect(readdirSync(dir).sort()).toEqual(['gone.txt', 'kept.txt', 'moved.txt']);
      for (const path of [kept, gone, moved]) expect(readFileSync(path, 'utf-8')).toBe('old');
      expect(existsSync(join(ws, 'to.txt'))).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '目录删到一半失败：已经删掉一部分，记录照留，回滚如实报失败',
    async () => {
      const dir = join(ws, 'half');
      mkdirSync(join(dir, 'locked'), { recursive: true });
      writeFileSync(join(dir, 'a.txt'), 'a');
      writeFileSync(join(dir, 'locked', 'b.txt'), 'b');
      chmodSync(join(dir, 'locked'), 0o555);
      try {
        await runTurn('s-half', async () => {
          await expect(files.delete(dir)).rejects.toThrow();
        });
      } finally {
        chmodSync(join(dir, 'locked'), 0o755);
      }
      expect(await recordedIn('s-half')).toEqual([['delete', dir]]);
      expect((await svc.rollback('s-half', 'turn-s-half', 'code', credential)).errors.map(e => e.path)).toEqual([dir]);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['有东西的', ['a.txt']],
    ['空的', []],
  ])('%s目录删不掉、一项都没动（上级不可写）：不留记录，不说删掉了一部分，回滚不因它报失败', async (_name, inside) => {
    const note = join(ws, 'note.txt');
    const upper = join(ws, 'ro');
    const dir = join(upper, 'top');
    mkdirSync(dir, { recursive: true });
    for (const name of inside) writeFileSync(join(dir, name), 'a');
    chmodSync(upper, 0o555);
    try {
      await runTurn('s-kept', async () => {
        await files.writeFile(note, 'x');
        await expect(files.delete(dir)).rejects.toMatchObject({
          code: 'EACCES',
          message: expect.stringMatching(/^EACCES/),
        });
      });
    } finally {
      chmodSync(upper, 0o755);
    }
    expect(readdirSync(dir)).toEqual(inside);
    expect(await recordedIn('s-kept')).toEqual([['write-new', note]]);
    expect(await svc.rollback('s-kept', 'turn-s-kept', 'code', credential)).toMatchObject({ ok: true, errors: [] });
  });

  // 回合目录只读：里面的清单与备份删不掉
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '清检查点删不掉的如实报：memory:clear 的结果行报清空失败；全部清掉时先删完能删的，删不掉的一起报，列不出会话的也报；检查点目录还没建不算失败',
    async () => {
      const root = join(await storage.resolveLocalPath('data:/'), 'checkpoints');
      const locked: string[] = [];
      const turnIn = async (sessionId: string, lock: boolean) => {
        await svc.runTurn(`turn-${sessionId}`, sessionId, () => files.writeFile(join(ws, `${sessionId}.txt`), 'x'));
        if (!lock) return;
        locked.push(join(root, sessionId, `turn-${sessionId}`));
        chmodSync(locked.at(-1)!, 0o555);
      };
      const clear = async (scope: 'session' | 'all') => {
        const data = { scope, sessionId: 'a', types: ['checkpoint'], results: [] as Array<Record<string, unknown>> };
        await hooks.run('memory:clear', data as never, async () => {});
        return data.results;
      };
      try {
        // 检查点目录还没建：没有检查点，不算失败
        expect(await clear('all')).toMatchObject([{ success: true }]);
        await turnIn('a', true);
        await turnIn('b', false);
        expect(await clear('session')).toMatchObject([{ source: 'checkpoint', type: 'checkpoint', success: false }]);
        expect(await svc.turns('a')).toHaveLength(1);

        // 只有一个删不掉：报它自己的错
        expect(await clear('all')).toMatchObject([
          {
            success: false,
            message: { key: 'clearFailed', params: { error: expect.stringContaining('EACCES') } },
          },
        ]);
        expect(existsSync(join(root, 'b'))).toBe(false);

        await turnIn('c', true);
        expect(await clear('all')).toEqual([
          {
            source: 'checkpoint',
            type: 'checkpoint',
            success: false,
            message: t('clearFailed', { error: t('clearAllFailed', { count: 2 }) }),
          },
        ]);
        expect(await svc.turns('a')).toHaveLength(1);
        expect(await svc.turns('c')).toHaveLength(1);

        // 列不出有哪些会话：报失败
        locked.push(root);
        chmodSync(root, 0o333);
        expect(await clear('all')).toMatchObject([
          { success: false, message: { key: 'clearFailed', params: { error: expect.stringContaining('EACCES') } } },
        ]);
      } finally {
        for (const dir of locked) chmodSync(dir, 0o755);
      }
    },
  );

  /** 另起一个只留 keepSessions 个会话的服务，记忆替身另给 memory，存储缺省用真的；变了的会话按发出的先后记进 changed */
  async function keepingService(keepSessions: number, memory: Record<string, unknown> = {}, store = storage) {
    const keeping = new CheckpointServiceImpl(
      parseServiceConfig({ rootDir: 'data:/keep', keepSessions }),
      silentLogger(),
      store,
      () => [],
      new AbortController().signal,
    );
    const changed: Array<string | undefined> = [];
    keeping.setDeps({
      memory: { use: { readEntries: readEntriesOf([]), ...memory } } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: sessionId => void changed.push(sessionId),
    });
    const root = join(await storage.resolveLocalPath('data:/'), 'keep');
    const reader: MutationReader = {
      lstat: path => files.lstat(path),
      createReadStream: path => files.createReadStream(path),
    };
    /** 这个会话跑一轮只有对话的，等到提交之后的回收跑完 */
    const chat = async (sessionId: string) => {
      const seen = changed.filter(id => id === sessionId).length;
      await keeping.runTurn(
        `t-${sessionId}`,
        sessionId,
        async () => {},
        () => [1],
      );
      await vi.waitFor(() => expect(changed.filter(id => id === sessionId)).toHaveLength(seen + 1));
    };
    return { keeping, root, chat, changed, reader };
  }

  it('会话淘汰不删还有回合在跑的会话：跑了很久、排到最旧的那一轮结束之后照样回滚得回去', async () => {
    const { keeping, root, chat, changed, reader } = await keepingService(1);
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'ORIGINAL');
    await keeping.runTurn('t-long', 'long', async () => {
      (await keeping.beforeMutate(target, 'write', reader))?.('done');
      writeFileSync(target, 'CHANGED');
      utimesSync(join(root, 'long'), 1, 1);
      // 这一轮还在跑，期间别的会话陆续提交：没有可淘汰的不告知，淘汰了闲着的那个才告知
      await chat('a');
      expect(changed).toEqual(['a']);
      await chat('b');
      expect(readdirSync(root).sort()).toEqual(['b', 'long']);
      expect(changed).toEqual(['a', undefined, 'b']);
    });
    // 它自己提交之后的回收同样不删它
    await vi.waitFor(() => expect(changed.at(-1)).toBe('long'));
    expect(await keeping.rollback('long', 't-long', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL');
  });

  it.each<[string, (svc: CheckpointServiceImpl) => Promise<unknown>]>([
    ['回合在提交', keeping => keeping.runTurn('t-old', 'old', async () => {})],
    ['在回滚一轮', keeping => keeping.rollback('old', 't-old', 'chat')],
    ['在范围回滚', keeping => keeping.rollbackRange('old', 't-old', 'chat', 'r')],
  ])('会话淘汰不删%s的会话，闲着的照常淘汰；做完之后它也照常淘汰', async (_label, start) => {
    let open = () => {};
    const gate = new Promise<void>(resolve => {
      open = resolve;
    });
    /** 记忆替身：读 old 这个会话的都停在闸上 */
    const held = async (sessionId: string) => {
      if (sessionId === 'old' && holding) await gate;
      return [];
    };
    let holding = false;
    const { keeping, root, chat } = await keepingService(1, {
      readEntries: held,
      getMessagesBySessionRange: held,
      getFullHistory: held,
      deleteMessagesByTimestamps: async () => 0,
    });
    await chat('old');
    utimesSync(join(root, 'old'), 1, 1);
    holding = true;
    const working = start(keeping);
    await chat('idle');
    await chat('a');
    expect(readdirSync(root).sort()).toEqual(['a', 'old']);
    open();
    await working;
    await chat('b');
    expect(readdirSync(root).sort()).toEqual(['b']);
  });

  it('会话淘汰按最近一次提交：开得早、跑了很久才结束的一轮，不被别的会话的下一次提交挤掉', async () => {
    const { keeping, root, chat, changed, reader } = await keepingService(2);
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'ORIGINAL');
    await keeping.runTurn('t-long', 'long', async () => {
      (await keeping.beforeMutate(target, 'write', reader))?.('done');
      writeFileSync(target, 'CHANGED');
      await chat('a');
      await chat('b');
      utimesSync(join(root, 'long'), 1, 1);
      for (const dir of [join(root, 'a'), join(root, 'a', 't-a')]) utimesSync(dir, 2, 2);
      for (const dir of [join(root, 'b'), join(root, 'b', 't-b')]) utimesSync(dir, 3, 3);
    });
    await vi.waitFor(() => expect(changed.at(-1)).toBe('long'));
    await chat('c');
    expect(readdirSync(root).sort()).toEqual(['c', 'long']);
    expect(await keeping.rollback('long', 't-long', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL');
  });

  /** 只定先后的存储：arm 之后第 nth 次列 long 这个会话的目录，列完先做 step 再交回 */
  function listingLong(nth: number, step: () => Promise<void>) {
    let left = Number.POSITIVE_INFINITY;
    const store = new Proxy(storage, {
      get: (target, key) =>
        key !== 'list'
          ? Reflect.get(target, key)
          : async (uri: string) => {
              const result = await target.list(uri);
              if (uri.endsWith('/keep/long') && --left === 0) await step();
              return result;
            },
    });
    const arm = () => {
      left = nth;
    };
    return { store, arm };
  }

  it.each([
    ['排先后时', 1],
    ['轮到它时', 2],
  ])('会话淘汰%s列过它的目录、那一轮才提交完的：不按列到的旧时间删它，照样回滚得回去', async (_label, nth) => {
    const listed = deferred();
    const committed = deferred();
    const { store, arm } = listingLong(nth, async () => {
      listed.resolve();
      await committed.promise;
    });
    const { keeping, root, chat, changed, reader } = await keepingService(1, {}, store);
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'ORIGINAL');
    let other: Promise<void> | undefined;
    await keeping.runTurn('t-long', 'long', async () => {
      (await keeping.beforeMutate(target, 'write', reader))?.('done');
      writeFileSync(target, 'CHANGED');
      for (const dir of [join(root, 'long', 't-long'), join(root, 'long')]) utimesSync(dir, 1, 1);
      arm();
      other = chat('b');
      // 轮到它时看见它还在跑就不再列
      await Promise.race([listed.promise, other]);
    });
    committed.resolve();
    await other;
    await vi.waitFor(() => expect(changed).toContain('long'));
    expect(await keeping.rollback('long', 't-long', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL');
  });

  it('会话淘汰轮到一个闲着的会话、列它的目录时它开始了新的一轮：不删它，新的一轮照样回滚得回去', async () => {
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'ORIGINAL');
    const done = deferred();
    let turn: Promise<void> | undefined;
    const { store, arm } = listingLong(2, async () => {
      const changed = deferred();
      turn = keeping.runTurn('t-new', 'long', async () => {
        (await keeping.beforeMutate(target, 'write', reader))?.('done');
        writeFileSync(target, 'CHANGED');
        changed.resolve();
        await done.promise;
      });
      await changed.promise;
    });
    const { keeping, root, chat, reader } = await keepingService(1, {}, store);
    await chat('long');
    for (const dir of [join(root, 'long', 't-long'), join(root, 'long')]) utimesSync(dir, 1, 1);
    arm();
    await chat('b');
    done.resolve();
    await turn;
    expect(await keeping.rollback('long', 't-new', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL');
  });

  it('会话的目录正在淘汰时它开始了新的一轮：等删完再记，新的一轮写得成、回滚得回去', async () => {
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'ORIGINAL');
    let turn: Promise<void> | undefined;
    const store = new Proxy(storage, {
      get: (real, key) =>
        key !== 'delete' || turn
          ? Reflect.get(real, key)
          : async (uri: string) => {
              await Promise.resolve();
              const backedUp = deferred();
              turn = keeping.runTurn('t-new', 'long', async () => {
                (await keeping.beforeMutate(target, 'write', reader))?.('done');
                writeFileSync(target, 'CHANGED');
                backedUp.resolve();
              });
              // 不等的话，备份写在删之前
              await Promise.race([backedUp.promise, new Promise(resolve => setTimeout(resolve, 100))]);
              return real.delete(uri);
            },
    });
    const { keeping, root, chat, reader } = await keepingService(1, {}, store);
    await chat('long');
    for (const dir of [join(root, 'long', 't-long'), join(root, 'long')]) utimesSync(dir, 1, 1);
    await chat('b');
    await turn;
    expect(readdirSync(join(root, 'long'))).toEqual(['t-new']);
    expect(await keeping.rollback('long', 't-new', 'code', credential)).toMatchObject({ ok: true, errors: [] });
    expect(readFileSync(target, 'utf-8')).toBe('ORIGINAL');
  });

  it.each<
    [
      string,
      'a0' | 'a1',
      (keeping: CheckpointServiceImpl) => Promise<(keeping: CheckpointServiceImpl) => Promise<unknown>>,
    ]
  >([
    ['回滚一轮', 'a1', async () => keeping => keeping.rollback('long', 't-long', 'code', credential)],
    [
      '回滚到会话末尾',
      'a1',
      async keeping => {
        const { revision } = await keeping.previewRange('long', 't-long', 'code');
        return keeping => keeping.rollbackRange('long', 't-long', 'code', revision, credential);
      },
    ],
    [
      '撤销回滚到会话末尾',
      'a0',
      async keeping => {
        const { revision } = await keeping.previewRange('long', 't-long', 'code');
        const { rangeId } = await keeping.rollbackRange('long', 't-long', 'code', revision, credential);
        return keeping => keeping.undoRange('long', rangeId!, credential);
      },
    ],
  ])('会话的目录正在淘汰时来%s：等删完，检查点不在了就什么都不动', async (_name, left, ready) => {
    const target = join(ws, 'a.txt');
    writeFileSync(target, 'a0');
    let start: ((keeping: CheckpointServiceImpl) => Promise<unknown>) | undefined;
    let done: Promise<unknown> | undefined;
    const store = new Proxy(storage, {
      get: (real, key) =>
        key !== 'delete' || !start || done
          ? Reflect.get(real, key)
          : async (uri: string) => {
              await Promise.resolve();
              done = start!(keeping);
              // 不等的话，做在删之前
              await Promise.race([done, new Promise(resolve => setTimeout(resolve, 100))]);
              return real.delete(uri);
            },
    });
    const said = { role: 'user', content: '', timestamp: 1, metadata: { turnId: 't-long' } };
    const memory = { getFullHistory: async () => [said], readEntries: readEntriesOf([said] as never) };
    const { keeping, root, chat, reader } = await keepingService(1, memory, store);
    await keeping.runTurn(
      't-long',
      'long',
      async () => {
        (await keeping.beforeMutate(target, 'write', reader))?.('done');
        writeFileSync(target, 'a1');
      },
      () => [1],
    );
    const begin = await ready(keeping);
    for (const name of readdirSync(join(root, 'long'))) utimesSync(join(root, 'long', name), 1, 1);
    utimesSync(join(root, 'long'), 1, 1);
    start = begin;
    await chat('b');
    expect(await done).toMatchObject({ ok: false, restored: [], deleted: [] });
    expect(readFileSync(target, 'utf-8')).toBe(left);
    expect(readdirSync(root)).toEqual(['b']);
  });

  it('一个会话的目录正在淘汰时另一个会话也提交了：不再淘汰它一次', async () => {
    const gate = deferred();
    const deleted: string[] = [];
    const store = new Proxy(storage, {
      get: (real, key) =>
        key !== 'delete'
          ? Reflect.get(real, key)
          : async (uri: string) => {
              deleted.push(uri);
              if (uri.endsWith('/long')) await gate.promise;
              return real.delete(uri);
            },
    });
    const { root, chat } = await keepingService(2, {}, store);
    await chat('long');
    await chat('a');
    for (const dir of [join(root, 'long', 't-long'), join(root, 'long')]) utimesSync(dir, 1, 1);
    const first = chat('b');
    await vi.waitFor(() => expect(deleted).toHaveLength(1));
    await chat('a');
    gate.resolve();
    await first;
    const evicted = () => deleted.filter(uri => uri.endsWith('/long')).length;
    expect(evicted()).toBe(1);
    // 淘汰过的会话又用起来，之后照常淘汰
    await chat('long');
    for (const dir of [join(root, 'long', 't-long'), join(root, 'long')]) utimesSync(dir, 1, 1);
    await chat('b');
    expect(evicted()).toBe(2);
  });

  it('会话目录超出 keepSessions 时，淘汰最近一次提交最早的', async () => {
    const { keeping, root } = await keepingService(2);
    for (const [sessionId, seconds] of [
      ['s1', 5],
      ['s2', 1],
      ['s3', 6],
    ] as const) {
      await storage.writeFile(
        `data:/keep/${sessionId}/t/manifest.json`,
        JSON.stringify({ turnId: 't', sessionId, startedAt: 1, files: [], after: {} }),
      );
      for (const dir of [join(root, sessionId), join(root, sessionId, 't')]) utimesSync(dir, seconds, seconds);
    }
    // 只有对话的一轮也提交，提交之后回收
    await keeping.runTurn(
      't9',
      's9',
      async () => {},
      () => [1],
    );
    await vi.waitFor(() => expect(readdirSync(root).sort()).toEqual(['s3', 's9']));
  });

  it('这一轮被下游钩子拦下、到不了回合结束：这一轮照样结束并落盘', async () => {
    // 拦截者的插件 id 排在 checkpoint 之后，它在 checkpoint 的 next 里面
    await app.plugins.register(
      definePlugin({
        name: 'zz-block-input',
        uses: { hooks: hooksCap, storage: storageService },
        apply({ hooks, storage }) {
          const local = storage.use.local!(fullCredential());
          hooks.use.middleware('agent:turn:before', async () => {
            await local.writeFile(join(ws, 'blocked.txt'), 'x'); // 不调 next：拦下这一轮
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('zz-block-input')?.state).toBe('active');

    const message = { sessionId: 'h2', platform: 'webui', content: '' } as IncomingMessage;
    await hooks.run(
      'agent:turn:before',
      { turnId: 'turn-blocked', sessionId: message.sessionId, inputs: [{ message }] },
      async () => {
        throw new Error('拦截者不调 next，回合本体不该跑');
      },
    );
    expect((await svc.getManifest('h2', 'turn-blocked'))?.files).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════
// rootDir 只接受 storage URI：旧的相对路径写法（data/checkpoints）不再被归一，直接拒绝激活，
// 否则回合内每次写 blob 都抛「URI 不合法」，连带让那次存储写入失败。未设或留空仍用默认值。
// ════════════════════════════════════════════════════════════
describe('checkpoint rootDir 配置', () => {
  it('storage URI 原样采用；未设、null 或留空用默认值，显式错误类型拒绝', () => {
    expect(parseServiceConfig({ rootDir: 'ws:/cp' }).rootUri).toBe('ws:/cp');
    expect(parseServiceConfig({ rootDir: '  data:/cp  ' }).rootUri).toBe('data:/cp');
    expect(parseServiceConfig({}).rootUri).toBe('data:/checkpoints');
    expect(parseServiceConfig({ rootDir: null }).rootUri).toBe('data:/checkpoints');
    expect(parseServiceConfig({ rootDir: '   ' }).rootUri).toBe('data:/checkpoints');
    expect(() => parseServiceConfig({ rootDir: 42 })).toThrow(/rootDir 不是 storage URI/);
    expect(() => parseServiceConfig({ rootDir: { token: 'secret-value' } })).toThrow(/rootDir/);
  });

  it.each([
    'data/checkpoints',
    'checkpoints',
    './data/checkpoints',
  ])('非 URI 写法（%s）报错，文案给出正确写法', input => {
    expect(() => parseServiceConfig({ rootDir: input })).toThrow(/rootDir 不是 storage URI/);
  });

  it('数值哨兵夹紧', () => {
    expect(parseServiceConfig({ maxFileSize: 2, keepSessions: -1, keepTurns: -1 })).toMatchObject({
      maxFileSize: 1024,
      keepSessions: 0,
      keepTurns: 0,
    });
  });

  it('真实 App 激活在注册 checkpoint 服务前拒绝错误 rootDir', async () => {
    const app = new App({ logger: silentLogger() });
    try {
      await registerHubs(app);
      // 激活时先取数据目录 tmp 的真实路径：替身给出它，拒绝只能来自 rootDir
      app.bind({ provide }).provide.use(storageService, { resolveLocalPath: async () => '/d/tmp' } as never);
      await app.plugins.register(memoryInMemoryPlugin);
      await app.plugins.register(checkpointPlugin, { rootDir: 'relative/path' });
      await pluginsSettled(app);
      expect(app.plugins.getPlugin(checkpointPlugin.name)?.state).toBe('error');
      expect(summarizeError(app.plugins.getPlugin(checkpointPlugin.name)?.failure)).toMatch(/rootDir/);
      expect(app.bind({ services }).services.use.get(checkpoint)).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
