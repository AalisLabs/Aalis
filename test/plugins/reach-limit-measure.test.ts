import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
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
import { deepTree } from '../helpers/deep-tree.js';
import { atEveryStep } from '../helpers/fs-steps.js';
import { plainPath } from '../helpers/plain-path.js';

// ════════════════════════════════════════════════════════════
// 执行命令之前量上限里的文件夹（聊天窗口的文件夹、本会话临时区）：不跟符号链接，文件夹本身被换成链接的也不跟；合计的大小或
// 项数一超过上限就停；同时在量的有界；判定交回之后不再有量的操作在后台跑。量经 node:fs/promises 的 lstat 与 opendir，用例记下
// 每次调用的路径、同时在途的个数与从目录里读出的名字的个数。
// ════════════════════════════════════════════════════════════

const { after, calls, flight, names, types } = vi.hoisted(() => ({
  /** 读完一个目录的名字之后另做的一步，与不再读它（读完的、半路停下的）时另做的一步，收目录的路径 */
  after: {
    read: undefined as ((dir: string) => void) | undefined,
    left: undefined as ((dir: string) => void) | undefined,
  },
  calls: [] as Array<{ op: 'lstat' | 'opendir'; path: string }>,
  flight: { now: 0, max: 0 },
  names: { read: 0 },
  /** 读目录时给不给各项的类型：有的文件系统不给，Node 这时照交给 opendir 的路径逐项 lstat，之前另做 asking */
  types: { given: true, asking: undefined as ((path: string) => void | Promise<void>) | undefined },
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const counted =
    <A extends unknown[], R>(op: 'lstat' | 'opendir', fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      calls.push({ op, path: plainPath(args[0]) });
      flight.max = Math.max(flight.max, ++flight.now);
      try {
        return await fn(...args);
      } finally {
        flight.now--;
      }
    };
  const lstat = counted('lstat', actual.lstat as (...args: unknown[]) => Promise<unknown>);
  // 目录按句柄逐项读：交出的目录只能逐项遍历，记下读出了几个名字
  const opendir = counted('opendir', async (...args: Parameters<typeof actual.opendir>) => {
    const path = plainPath(args[0]);
    const dir = await actual.opendir(...args);
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const entry of dir) {
            names.read++;
            if (!types.given) {
              await types.asking?.(join(path, String(entry.name)));
              lstatSync(join(String(args[0]), String(entry.name)));
            }
            yield entry;
          }
          after.read?.(path);
        } finally {
          after.left?.(path);
        }
      },
    };
  });
  const { stepped } = await import('../helpers/fs-steps.js');
  return stepped({ ...actual, lstat, opendir });
});

const EXEC: ReachRequest = { effect: 'exec', host: false };
const asRoot = process.getuid?.() === 0;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-measure-')));
  after.read = undefined;
  after.left = undefined;
  calls.length = 0;
  flight.max = 0;
  names.read = 0;
  types.given = true;
  types.asking = undefined;
});
afterEach(() => {
  // 路径长过上限的树，按整条路径递归删不掉：系统的 rm 逐层进去删
  execFileSync('/bin/rm', ['-rf', '--', dir]);
});

/** 隔离档的凭据，上限 bytes 字节与 entries 项，量 folders */
const limited = (bytes: number, folders: readonly string[], entries = LIMITS.entries) =>
  issueCredential(() => reachOf({ ...PROJECT, tier: 'isolated', limits: { ...LIMITS, bytes, entries, folders } }), {
    npmrc: '/u/.npmrc',
    instancePrefix: 'AALIS_',
    owner: false,
    baseEnv: async () => ({}),
    canonical: async (path: string) => path,
    noSandbox: () => undefined,
    expectWrite: () => () => {},
    touched: () => undefined,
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

  it.each([
    ['有同名的', 'moved'],
    ['没有同名的', 'empty'],
  ])('上级被换成了链接，那边%s：回量不出，叫删的是这个文件夹，不是装着别的窗口的上级', async (_name, to) => {
    const folder = join(dir, 'group', 'window');
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(dir, 'empty'));
    renameSync(join(dir, 'group'), join(dir, 'moved'));
    symlinkSync(join(dir, to), join(dir, 'group'));
    const verdict = await limited(2048, [folder]).require([EXEC]);
    expect(verdict).toMatchObject({
      allowed: false,
      message: expect.stringContaining(`用文件工具删掉 ${folder} 之后`),
    });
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

describe('量的途中里面的东西变了', () => {
  let folder: string;
  let elsewhere: string;
  const lay = () => {
    for (const path of [folder, elsewhere]) rmSync(path, { recursive: true, force: true });
    for (const [path, size] of [
      [folder, 1],
      [elsewhere, 5000],
    ] as const) {
      mkdirSync(join(path, 'd', 'e'), { recursive: true });
      writeFileSync(join(path, 'd', 'f'), Buffer.alloc(size));
      writeFileSync(join(path, 'd', 'e', 'g'), Buffer.alloc(size));
    }
  };
  beforeEach(() => {
    folder = join(dir, 'window');
    elsewhere = join(dir, 'elsewhere');
    lay();
  });
  /** 上限 100 KB、20 项：folder 里的几个小文件不到 */
  const measure = () => limited(100_000, [folder], 20).require([EXEC]);

  it.each([
    ['文件夹本身', ''],
    ['里面的一级', 'd'],
    ['再里面的一级', join('d', 'e')],
  ])('不论哪一步%s换成了指到别处的链接：不量那边的', async (_name, level) => {
    await atEveryStep({
      lay() {
        lay();
        // 那边的各级大小与项数都超过上限
        for (const file of [join('d', 'f'), join('d', 'e', 'g')])
          writeFileSync(join(elsewhere, file), Buffer.alloc(200_000));
        for (const at of ['', 'd', join('d', 'e')])
          for (let i = 0; i < 30; i++) writeFileSync(join(elsewhere, at, `more${i}`), '');
      },
      step() {
        rmSync(join(folder, level), { recursive: true });
        symlinkSync(join(elsewhere, level), join(folder, level));
      },
      act: measure,
      check(when, verdict) {
        if (!verdict?.allowed) expect(verdict?.message, when).toContain('量不出');
      },
    });
  });

  it('读完名字之后那一级换成了链接：回量不出，不当成空的放过', async () => {
    after.read = path => {
      if (path !== join(folder, 'd')) return;
      rmSync(path, { recursive: true });
      symlinkSync(join(elsewhere, 'd'), path);
    };
    expect(await measure()).toMatchObject({ allowed: false, message: expect.stringContaining('ELOOP') });
  });

  it('读完名字之后里面的删掉了：不计，照常执行', async () => {
    after.read = path => {
      if (path === join(folder, 'd')) for (const name of ['f', 'e']) rmSync(join(path, name), { recursive: true });
    };
    expect(await measure()).toEqual({ allowed: true });
  });
});

describe.runIf(process.platform === 'linux')('名字不是 UTF-8 的（macOS 的卷不收这样的名字）', () => {
  const odd = (at: string) => Buffer.concat([Buffer.from(`${at}/`), Buffer.from([0xce, 0xc4])]);
  it('文件的大小、目录里各项的大小与个数照样计', async () => {
    writeFileSync(odd(dir), Buffer.alloc(3000, 1));
    expect(await limited(2048, [dir]).require([EXEC])).toMatchObject({ allowed: false });
    rmSync(odd(dir));

    mkdirSync(odd(dir));
    for (let i = 0; i < 10; i++) writeFileSync(Buffer.concat([odd(dir), Buffer.from(`/f${i}`)]), Buffer.alloc(3000, 1));
    expect(await limited(20_000, [dir]).require([EXEC])).toMatchObject({ allowed: false });
    expect(await limited(1_000_000, [dir], 10).require([EXEC])).toMatchObject({ allowed: false });
    expect(await limited(1_000_000, [dir], 11).require([EXEC])).toEqual({ allowed: true });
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

describe('读目录', () => {
  it('不给类型、补查时那一项刚被删掉：同一个目录里别的照样算，大小与项数都是；目录自己没了的不计', async () => {
    types.given = false;
    const lay = () => {
      for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(dir, name), Buffer.alloc(1000));
    };
    let asked = 0;
    // 问到第二项时删掉它
    types.asking = path => {
      if (++asked === 2) rmSync(path);
    };
    for (const [bytes, entries, allowed] of [
      [2048, 100, false],
      [1 << 30, 2, false],
      [1 << 30, 3, true],
    ] as const) {
      lay();
      asked = 0;
      expect(await limited(bytes, [dir], entries).require([EXEC]), `${bytes} ${entries}`).toMatchObject({ allowed });
    }
    lay();
    types.asking = () => rmSync(dir, { recursive: true, force: true });
    expect(await limited(2048, [dir]).require([EXEC])).toEqual({ allowed: true });
  });

  it('不给类型、一个文件夹的项数已经超过上限，同时在读的另一个里正在删：照样回超过', async () => {
    types.given = false;
    const [big, busy] = [join(dir, 'big'), join(dir, 'busy')];
    for (const [at, count] of [
      [big, 500],
      [busy, 6],
    ] as const) {
      mkdirSync(at);
      for (let i = 0; i < count; i++) writeFileSync(join(at, `f${i}`), '');
    }
    const stopped = new Promise<void>(resolve => {
      after.left = at => {
        if (at === big) resolve();
      };
    });
    let asked = 0;
    types.asking = async path => {
      if (!path.startsWith(busy) || ++asked !== 5) return;
      await stopped;
      for (const name of readdirSync(busy)) rmSync(join(busy, name));
    };
    expect(await limited(1 << 30, [big, busy], 100).require([EXEC])).toMatchObject({
      allowed: false,
      message: expect.stringContaining('合计超过个数上限 100 项'),
    });
  });

  it('命令按相对路径建出整条路径长过系统上限的目录：到那里为止回量不出，叫删第一层', async () => {
    deepTree(dir, 'd'.repeat(40), () => {});
    expect(await limited(1 << 30, [dir]).require([EXEC])).toEqual({
      allowed: false,
      message: expect.stringMatching(
        new RegExp(`^执行命令：量不出 .* 的大小（ENAMETOOLONG）：用文件工具删掉 ${join(dir, 'd'.repeat(40))} 之后`),
      ),
    });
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
          message: `执行命令：上限量的文件夹（${full}、${deep}）合计超过大小上限 2.0 KB；先删掉里面用不着的文件再执行`,
        });
        expect(calls.some(call => call.path.startsWith(locked))).toBe(false);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});

describe('合计的项数超过上限就停', () => {
  it('文件夹下正好 300 项、上限 300：照常执行；其中一项换成装着一个文件的目录，合计 301 项，照样量下去、回超过个数上限', async () => {
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, `f${i}`), '');
    expect(await limited(1 << 30, [dir], 300).require([EXEC])).toEqual({ allowed: true });
    rmSync(join(dir, 'f0'));
    mkdirSync(join(dir, 'f0'));
    writeFileSync(join(dir, 'f0', 'x'), '');
    expect(await limited(1 << 30, [dir], 300).require([EXEC])).toMatchObject({
      allowed: false,
      message: expect.stringContaining('合计超过个数上限 300 项'),
    });
  });

  it('一个目录里有 2000 项、上限 300：按句柄读到第 301 个名字就停，里面的项一个都不量，回超过个数上限', async () => {
    for (let i = 0; i < 2000; i++) writeFileSync(join(dir, `f${i}`), '');
    expect(await limited(1 << 30, [dir], 300).require([EXEC])).toEqual({
      allowed: false,
      message: `执行命令：上限量的文件夹（${dir}）合计超过个数上限 300 项；先删掉里面用不着的文件与目录再执行`,
    });
    expect(names.read).toBe(301);
    expect(calls.filter(call => call.op === 'lstat')).toEqual([{ op: 'lstat', path: dir }]);
  });

  it('200 个子目录各放一个文件、上限 300：超过之后不再打开别的子目录', async () => {
    spread(dir, 200, 1);
    expect(await limited(1 << 30, [dir], 300).require([EXEC])).toMatchObject({ allowed: false });
    // 顶层读出 200 个，再从至多 101 个子目录各读出一个就超过；同一批里另外至多 7 个
    expect(calls.filter(call => call.op === 'opendir').length).toBeLessThanOrEqual(1 + 101 + 7);
  });
});

describe('量的操作有界、不留在后台', () => {
  it('同时在途的操作至多 8 个：一个目录下有 200 个子目录也是', async () => {
    spread(dir, 200, 1);
    expect(await limited(1 << 30, [dir]).require([EXEC])).toEqual({ allowed: true });
    expect(flight.max).toBeLessThanOrEqual(8);
    expect(calls.filter(call => call.op === 'opendir')).toHaveLength(201);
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
