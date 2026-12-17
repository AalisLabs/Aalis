import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReachRequest } from '../../packages/api-reach/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import { LIMITS, PROJECT, reachOf } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 执行命令之前量上限里的文件夹（聊天窗口的文件夹、本会话临时区）：不跟符号链接，文件夹本身被换成链接的也不跟；合计一超过上限
// 就停；同时在量的有界；判定交回之后不再有量的操作在后台跑。量经 node:fs/promises 的 lstat 与 readdir，用例记下每次调用的路径
// 与同时在途的个数。
// ════════════════════════════════════════════════════════════

const { calls, flight } = vi.hoisted(() => ({
  calls: [] as Array<{ op: 'lstat' | 'readdir'; path: string }>,
  flight: { now: 0, max: 0 },
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const counted =
    <A extends unknown[], R>(op: 'lstat' | 'readdir', fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      calls.push({ op, path: String(args[0]).replace(/^\/\.nofollow/, '') });
      flight.max = Math.max(flight.max, ++flight.now);
      try {
        return await fn(...args);
      } finally {
        flight.now--;
      }
    };
  const lstat = counted('lstat', actual.lstat as (...args: unknown[]) => Promise<unknown>);
  const readdir = counted('readdir', actual.readdir as (...args: unknown[]) => Promise<unknown>);
  return { ...actual, default: { ...actual, lstat, readdir }, lstat, readdir };
});

const EXEC: ReachRequest = { effect: 'exec', host: false };
const asRoot = process.getuid?.() === 0;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-measure-')));
  calls.length = 0;
  flight.max = 0;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 隔离档的凭据，上限 bytes，量 folders */
const limited = (bytes: number, folders: readonly string[]) =>
  issueCredential(() => reachOf({ ...PROJECT, tier: 'isolated', limits: { ...LIMITS, bytes, folders } }), {
    userHome: '/u',
    instancePrefix: 'AALIS_',
    owner: false,
    baseEnv: async () => ({}),
    canonical: async (path: string) => path,
    noSandbox: () => undefined,
  });

/** path 下建 count 个子目录，各放一个 size 字节的文件 */
function spread(path: string, count: number, size: number): void {
  for (let i = 0; i < count; i++) {
    mkdirSync(join(path, `d${i}`), { recursive: true });
    writeFileSync(join(path, `d${i}`, 'f'), Buffer.alloc(size));
  }
}

describe('文件夹本身被换成符号链接', () => {
  it('不跟进去量链接指向的树：指向处有 3000 字节、上限 2048，放行', async () => {
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(join(elsewhere, 'sub'), { recursive: true });
    writeFileSync(join(elsewhere, 'a'), Buffer.alloc(1000));
    writeFileSync(join(elsewhere, 'sub', 'b'), Buffer.alloc(2000));
    const folder = join(dir, 'window');
    symlinkSync(elsewhere, folder);
    expect(await limited(2048, [folder]).require([EXEC])).toEqual({ allowed: true });
  });

  it('只看链接本身一眼：不读它指向的目录，也不碰它下面的任何一项', async () => {
    const big = join(dir, 'big');
    spread(big, 20, 10);
    const folder = join(dir, 'window');
    symlinkSync(big, folder);
    expect(await limited(1 << 30, [folder]).require([EXEC])).toEqual({ allowed: true });
    expect(calls).toEqual([{ op: 'lstat', path: folder }]);
  });
});

describe('文件按实际占用的空间算', () => {
  it.skipIf(process.platform !== 'darwin')(
    'macOS 上资源派生里的字节也算：空文件的资源派生写了 1.5 MB，上限 1 MB，不执行',
    async () => {
      writeFileSync(join(dir, 'f'), '');
      writeFileSync(join(dir, 'f', '..namedfork', 'rsrc'), Buffer.alloc(1_500_000, 1));
      expect(await limited(1024 * 1024, [dir]).require([EXEC])).toMatchObject({ allowed: false });
    },
  );

  it('稀疏文件按大小算：3000 字节没有一个块，上限 2048，不执行', async () => {
    writeFileSync(join(dir, 'sparse'), '');
    truncateSync(join(dir, 'sparse'), 3000);
    expect(await limited(2048, [dir]).require([EXEC])).toMatchObject({ allowed: false });
  });
});

describe('合计超过上限就停', () => {
  it.skipIf(asRoot)(
    '一个文件夹已经超了：另一个文件夹深处读不了的目录不再去读，回的是超过上限，不报量的数',
    async () => {
      const full = join(dir, 'full');
      mkdirSync(full);
      writeFileSync(join(full, 'big'), Buffer.alloc(4000));
      const deep = join(dir, 'deep');
      const locked = join(deep, 'x', 'y', 'locked');
      mkdirSync(locked, { recursive: true });
      chmodSync(locked, 0);
      try {
        expect(await limited(2048, [full, deep]).require([EXEC])).toEqual({
          allowed: false,
          message: `执行命令：上限量的文件夹（${full}、${deep}）合计超过上限 2.0 KB；先删掉里面用不着的文件再执行`,
        });
        expect(calls.some(call => call.path.startsWith(locked))).toBe(false);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});

describe('量的操作有界、不留在后台', () => {
  it('同时在途的操作至多 8 个：一个目录下有 200 个子目录也是', async () => {
    spread(dir, 200, 1);
    expect(await limited(1 << 30, [dir]).require([EXEC])).toEqual({ allowed: true });
    expect(flight.max).toBeLessThanOrEqual(8);
    expect(calls.filter(call => call.op === 'readdir')).toHaveLength(201);
  });

  it.skipIf(asRoot)('碰到读不了的目录：回量不出、写明是哪一个，交回时别的分支已经停下，之后没有量的操作', async () => {
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    spread(join(dir, 'wide'), 200, 1);
    chmodSync(locked, 0);
    try {
      expect(await limited(1 << 30, [dir]).require([EXEC])).toEqual({
        allowed: false,
        message: `执行命令：量不出 ${locked} 的大小（EACCES）：用文件工具删掉 ${locked} 之后再执行，删不掉的请 owner 处理`,
      });
      const atReturn = calls.length;
      expect(flight.now).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(calls.length).toBe(atReturn);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
