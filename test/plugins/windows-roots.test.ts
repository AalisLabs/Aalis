import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxPolicy } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { onPlatform } from '../helpers/on-platform.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Windows 上的根：盘根 D:\ 与网络共享的根 \\server\share（dirname 是它自己，basename 却是 share）。路径照 Windows 的 node:path 算，盘上
// 这两处换成临时目录 disk
// ════════════════════════════════════════════════════════════

/** target 是链接指向的写法，没给时照它指到的写 */
const host = vi.hoisted(() => ({ disk: '', target: undefined as string | undefined }));
vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>();
  return { ...path.win32, default: path.win32 };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const ROOT = /^(D:|\/\/server\/share)(?=\/|$)/;
  /** 别的写法（如 \D:\）在 Windows 上不是一个存在的位置 */
  const onDisk = (path: string) => {
    const slashed = path.replaceAll('\\', '/');
    return ROOT.test(slashed) ? slashed.replace(ROOT, host.disk).replace(/\/+$/, '') : `${host.disk}/没有这个位置`;
  };
  /** 盘上的路径写成 Windows 的样子，根带着结尾的反斜杠 */
  const written = (real: string, root: string) => `${root}\\${posix.relative(host.disk, real).replaceAll('/', '\\')}`;
  const on =
    <T extends unknown[], R>(call: (path: string, ...rest: T) => R) =>
    (path: string, ...rest: T) =>
      call(onDisk(path), ...rest);
  return {
    ...fs,
    realpath: async (path: string) =>
      written(await fs.realpath(onDisk(path)), /^D:/.test(path) ? 'D:' : '\\\\server\\share'),
    readlink: async (path: string) => host.target ?? written(await fs.readlink(onDisk(path)), 'D:'),
    lstat: on(fs.lstat as never),
    stat: on(fs.stat as never),
    readdir: on(fs.readdir as never),
    open: on(fs.open as never),
    mkdir: on(fs.mkdir as never),
    rmdir: on(fs.rmdir as never),
    unlink: on(fs.unlink as never),
    rename: (from: string, to: string) => fs.rename(onDisk(from), onDisk(to)),
  };
});
// 载入时按系统定不跟随链接的写法
const [
  { atEntry, removeTree },
  { gitDirOf },
  { viewer },
  { existing, guardedIn },
  { default: storageLocal },
  { fullCredential },
] = await onPlatform('win32', () =>
  Promise.all([
    import('../../packages/util-node-nofollow/src/index.js'),
    import('../../packages/plugin-reach/src/host-dirs.js'),
    import('../../packages/plugin-sandbox-os/src/mounts.js'),
    import('../../packages/plugin-sandbox-os/src/scan.js'),
    import('../../packages/plugin-storage-local/src/index.js'),
    import('../fixtures/reach.js'),
  ]),
);

describe.skipIf(process.platform === 'win32')('Windows 上的根', () => {
  const lay = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(posix.dirname(`${host.disk}/${file}`), { recursive: true });
      writeFileSync(`${host.disk}/${file}`, content);
    }
  };
  beforeEach(() => {
    host.disk = realpathSync(mkdtempSync(posix.join(tmpdir(), 'aalis-windows-roots-')));
  });
  afterEach(() => {
    host.target = undefined;
    rmSync(host.disk, { recursive: true, force: true });
  });

  it.each([
    'D:\\',
    '\\\\server\\share',
    '\\\\server\\share\\',
  ])('根自己这一项 %s：碰的是它，不是里面与共享同名的', async root => {
    lay({ 'share/x': '' });
    const at = await atEntry(root, async entry => entry);
    expect(at.replace(/\\+$/, '')).toBe(root.replace(/\\+$/, ''));
  });

  it.each([
    'D:\\',
    '\\\\server\\share',
    '\\\\server\\share\\',
  ])('文件工具碰根 %s：看的、列的是它，建它、往它移不在里面另建', async root => {
    lay({ 'data/x': '' });
    const app = new App({ logger: silentLogger() });
    provideHostPaths(app, 'D:\\data');
    await app.plugins.register(storageLocal, {});
    const files = app.bind({ storage }).storage.use.local(fullCredential());
    expect(await files.lstat(root)).toMatchObject({ isDirectory: true });
    await files.mkdir(root);
    expect((await files.list(root)).map(({ name }) => name)).toEqual(['data']);
    // 目标已经在，不移进去成与共享同名的一项
    await expect(files.move(`${root.replace(/\\+$/, '')}\\data\\x`, root)).rejects.toThrow('已存在');
    expect(existsSync(`${host.disk}/data/x`)).toBe(true);
    await app.stop();
  });

  it.each([
    'D:\\',
    '\\\\server\\share',
    '\\\\server\\share\\',
  ])('删根 %s：删的是它，不是里面与共享同名的', async root => {
    lay({ 'share/x': '', 'photos/1.jpg': '' });
    await removeTree(root);
    expect(existsSync(host.disk)).toBe(false);
  });

  it.each(['D:/', '//server/share', '//server/share/'])('批准写的是根 %s：里面受保护的照样找得到', async root => {
    lay({ '.env': 'k=1', '.husky/pre-commit': '', 'photos/.env': 'k=1' });
    const env = { pattern: '/\\.env$', byName: true } as const;
    const policy: SandboxPolicy = {
      readDeny: [env],
      write: [root],
      approvedWrite: [root],
      writeDeny: [env, { pattern: '/\\.husky(/|$)', byName: true }],
      alwaysDeny: [],
      network: 'off',
      unixSockets: [],
      dirs: [],
    };
    const found = await onPlatform('win32', async () => {
      const look = viewer(policy);
      const [{ path }] = await existing([root], look);
      return guardedIn([path], policy, look);
    });
    expect(found.map(({ path, view }) => `${path.slice(root.replace(/\/$/, '').length)} ${view}`).sort()).toEqual([
      '/.env hidden',
      '/.husky read',
      '/photos/.env hidden',
    ]);
  });

  describe('会话的目录 D:\\proj 的 .git 不是目录', () => {
    const found = async () => (await gitDirOf('D:\\proj', 'D:\\', 'win32')).map(({ path }) => path);
    beforeEach(() => lay({ 'proj/store/HEAD': 'ref: refs/heads/main\n', 'proj/store/objects/x': '' }));

    it.each([
      'gitdir: ./store\n',
      'gitdir: D:/proj/store\n',
      'gitdir: D:\\proj\\x\\..\\store\n',
    ])('是写着 %j 的文件：找得到真正的那一处', async content => {
      lay({ 'proj/.git': content, 'proj/x/y': '' });
      expect(await found()).toEqual(['D:\\proj\\.git', 'D:\\proj\\store', 'D:\\proj\\store\\commondir']);
    });

    it.each([
      undefined,
      '\\proj\\store',
      'store',
      '.\\x\\..\\store',
    ])('是链接（目录联接），指向写成 %j：链接自己与它指到的都有', async target => {
      host.target = target;
      lay({ 'proj/x/y': '' });
      symlinkSync(`${host.disk}/proj/store`, `${host.disk}/proj/.git`);
      expect(await found()).toEqual(['D:\\proj\\.git', 'D:\\proj\\store']);
    });

    it('是文件，写的路径中间经过链接：那个链接也有', async () => {
      lay({ 'proj/.git': 'gitdir: D:\\proj\\via\\store\n' });
      symlinkSync(`${host.disk}/proj`, `${host.disk}/proj/via`);
      expect(await found()).toEqual([
        'D:\\proj\\.git',
        'D:\\proj\\via',
        'D:\\proj\\store',
        'D:\\proj\\store\\commondir',
      ]);
    });
  });
});
