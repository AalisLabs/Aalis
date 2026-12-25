import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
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
  writeFileSync,
} from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atEntry, entriesOf, inDir, removeTree } from '../../packages/util-node-nofollow/src/index.js';
import { deepTree } from '../helpers/deep-tree.js';
import { atEveryStep, fsSteps } from '../helpers/fs-steps.js';
import { onPlatform } from '../helpers/on-platform.js';
import { openFiles } from '../helpers/open-files.js';

/** 打开目录的系统调用做完之后、交回之前另做的一步，收打开的路径 */
const opened = vi.hoisted(() => ({ after: undefined as ((path: string) => void) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const open = (path: string, flags: number, done: (err: Error | null, fd?: number) => void) =>
    fs.open(path, flags, (err, fd) => {
      opened.after?.(path);
      done(err, fd);
    });
  return { ...fs, open };
});
const removing = vi.hoisted(() => ({
  /** 删一个文件换成它做 */
  instead: undefined as ((path: string, unlink: (path: string) => Promise<void>) => Promise<void>) | undefined,
  /** 删有东西的目录报 EPERM */
  vague: false,
  /** 这一处不许删 */
  denied: '',
  /** 改过几次名 */
  renamed: 0,
}));
const refuse = vi.hoisted(() => (code: string) => {
  throw Object.assign(new Error(`${code}: permission denied`), { code });
});
/** 给了的，下一次列目录时文件系统不给各项的类型：先做这一步，再像 Node 那样逐项补查 */
const types = vi.hoisted(() => ({
  asking: undefined as (() => void) | undefined,
  /** 列出来的都报成链接 */
  linked: false,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const { stepped } = await import('../helpers/fs-steps.js');
  const fs = stepped(await importOriginal<typeof import('node:fs/promises')>());
  return {
    ...fs,
    readdir: (async (at: string, options: { withFileTypes?: boolean } | undefined) => {
      const found = await fs.readdir(at, options as { withFileTypes: true });
      const { asking } = types;
      if (options?.withFileTypes && asking) {
        types.asking = undefined;
        asking();
        for (const { name } of found) await fs.lstat(join(at, String(name)));
      }
      if (types.linked && options?.withFileTypes)
        for (const entry of found) Object.assign(entry, { isDirectory: () => false, isSymbolicLink: () => true });
      return found;
    }) as typeof fs.readdir,
    unlink: (path: string) => (removing.instead ? removing.instead(path, fs.unlink) : fs.unlink(path)),
    rmdir: (path: string) =>
      removing.denied && path.endsWith(removing.denied)
        ? refuse('EACCES')
        : fs.rmdir(path).catch(err => (removing.vague ? refuse('EPERM') : Promise.reject(err))),
    rename: (from: string, to: string) => {
      removing.renamed++;
      return fs.rename(from, to);
    },
  };
});

// 按判过的真实路径碰磁盘：路径上哪一级被换成指到别处的链接都不跟过去。base 是真实路径，里面有 in（判过的）与 out（别处）

let base: string;
let dir: string;
let out: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-nofollow-')));
  dir = join(base, 'in', 'sub');
  out = join(base, 'out');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(out, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'x'), 'IN');
  for (const at of [out, join(out, 'sub')]) writeFileSync(join(at, 'x'), 'OUT');
});
afterEach(() => {
  Object.assign(removing, { vague: false, denied: '', instead: undefined });
  opened.after = undefined;
  types.linked = false;
  fsSteps.before = undefined;
  execFileSync('/bin/chmod', ['-R', 'u+rwx', base]);
  // 按整条路径递归删不掉太深的树，系统的 rm 逐层进去删
  execFileSync('/bin/rm', ['-rf', '--', base]);
});

/** 不是 UTF-8 的名字：在别的系统上打的压缩包解出来的常见，这里是「文」的 GBK 编码。macOS 的卷不收这样的名字 */
const GBK = Buffer.from([0xce, 0xc4]);
const under = (at: string | Buffer, name: string | Buffer) =>
  Buffer.concat([Buffer.from(`${at.toString('latin1')}/`, 'latin1'), Buffer.from(name)]);

/** 把 at 挪走，原处换成指向 to 的链接 */
const swap = (at: string, to: string) => {
  renameSync(at, `${at}-moved`);
  symlinkSync(to, at);
};

describe('没有链接时', () => {
  it('目录里列得出、建得了，一项本身读得到、改得了名、删得掉；根目录与根目录下的一项也行', async () => {
    expect(await inDir(dir, at => readdir(at))).toEqual(['x']);
    expect(await atEntry(join(dir, 'x'), at => readFile(at, 'utf8'))).toBe('IN');
    await atEntry(join(dir, 'd'), at => mkdir(at));
    await atEntry(join(dir, 'x'), from => atEntry(join(dir, 'd', 'y'), to => rename(from, to)));
    expect(readFileSync(join(dir, 'd', 'y'), 'utf8')).toBe('IN');
    await atEntry(join(dir, 'd', 'y'), at => unlink(at));
    expect(readdirSync(join(dir, 'd'))).toEqual([]);
    expect(await inDir('/', at => readdir(at))).toEqual(readdirSync('/'));
    expect((await atEntry('/', at => lstat(at))).isDirectory()).toBe(true);
    expect((await atEntry('/usr', at => lstat(at))).isDirectory()).toBe(true);
  });

  it('写法与磁盘上的不同、又没有经过链接的，照样进得去', async () => {
    expect(await inDir(`${base}//in/./sub`, at => readdir(at))).toEqual(['x']);
  });

  it('一项本身是链接：取到的是链接本身', async () => {
    symlinkSync(out, join(dir, 'l'));
    expect(await atEntry(join(dir, 'l'), at => readlink(at))).toBe(out);
  });

  it('没有读权限、进得去的目录里照样做得成', async () => {
    chmodSync(dir, 0o300);
    try {
      expect(await atEntry(join(dir, 'x'), at => readFile(at, 'utf8'))).toBe('IN');
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('报错照系统的，写的是原来的路径', async () => {
    await expect(atEntry(join(dir, 'none'), at => lstat(at))).rejects.toMatchObject({
      code: 'ENOENT',
      message: expect.stringContaining(`'${join(dir, 'none')}'`),
      path: join(dir, 'none'),
    });
    await expect(atEntry(join(dir, 'none'), at => rename(at, join(out, 'y')))).rejects.toMatchObject({
      path: join(dir, 'none'),
      dest: join(out, 'y'),
    });
    await expect(inDir(join(dir, 'x'), at => readdir(at))).rejects.toMatchObject({
      code: 'ENOTDIR',
      message: expect.stringContaining(`'${join(dir, 'x')}'`),
      path: join(dir, 'x'),
    });
    await expect(inDir(join(dir, 'none'), at => readdir(at))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('做的那件事抛的错里没有路径的照抛，写不得的也一样（中止信号缺省的原因，文字只读）', async () => {
    const reason = AbortSignal.abort().reason;
    expect(await inDir(dir, () => Promise.reject(reason)).catch(err => err)).toBe(reason);
  });

  it.each(['a$$b', 'c$&d', "q$'r", 'p$`s'])('目录名叫 %s：报错照样写原来的路径', async name => {
    const odd = join(dir, name);
    mkdirSync(odd);
    await expect(atEntry(join(odd, 'none'), at => lstat(at))).rejects.toMatchObject({
      message: `ENOENT: no such file or directory, lstat '${join(odd, 'none')}'`,
    });
    writeFileSync(join(odd, 'file'), '');
    await expect(inDir(join(odd, 'file'), at => readdir(at))).rejects.toMatchObject({
      message: expect.stringContaining(`'${join(odd, 'file')}'`),
    });
  });

  it.skipIf(process.platform === 'win32')('根目录下的一项：报错写的路径只有一条斜杠', async () => {
    await expect(atEntry('/zz-none', at => lstat(at))).rejects.toMatchObject({
      message: "ENOENT: no such file or directory, lstat '/zz-none'",
    });
    await expect(inDir('/', at => lstat(join(at, 'zz-none')))).rejects.toMatchObject({
      message: "ENOENT: no such file or directory, lstat '/zz-none'",
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '目录进得去、读不得：报错写的是原来的路径',
    async () => {
      chmodSync(dir, 0o300);
      try {
        await expect(inDir(dir, at => readdir(at))).rejects.toMatchObject({
          code: 'EACCES',
          message: expect.stringContaining(`'${dir}'`),
        });
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );
});

describe.skipIf(process.platform === 'win32')('路径上有链接', () => {
  it.each([
    ['目录本身', () => dir, () => join(out, 'sub')],
    ['它的上级', () => join(base, 'in'), () => out],
  ])('%s换成了指到别处的链接：报 ELOOP，那里的读不到、改不了', async (_name, at, to) => {
    swap(at(), to());
    await expect(inDir(dir, where => readdir(where))).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(atEntry(join(dir, 'x'), where => readFile(where, 'utf8'))).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(atEntry(join(dir, 'new'), where => writeFile(where, 'PWNED'))).rejects.toMatchObject({
      code: 'ELOOP',
    });
    expect(existsSync(join(to(), 'new'))).toBe(false);
  });

  it('做到一半换的：不落到链接指向的目录里', async () => {
    await inDir(dir, async at => {
      swap(dir, join(out, 'sub'));
      await writeFile(join(at, 'new'), 'x');
    }).catch(() => {});
    expect(existsSync(join(out, 'sub', 'new'))).toBe(false);
  });
});

describe('列一个目录，文件系统不给各项的类型', () => {
  it('Node 逐项补查时有一项报了不存在以外的错：自己逐项查，查得到的都列出', async () => {
    writeFileSync(join(dir, 'y'), 'IN');
    types.asking = () => {
      throw Object.assign(new Error('ENOTCONN'), { code: 'ENOTCONN' });
    };
    expect((await entriesOf(dir)).map(({ name }) => name).sort()).toEqual(['x', 'y']);
  });

  it('读完名字、还没逐项查时别人删掉一个：跳过它，不交给 missed', async () => {
    writeFileSync(join(dir, 'y'), 'IN');
    types.asking = () => {
      let calls = 0;
      // 只读名字的那一次之后，逐项查的头一次之前
      fsSteps.before = () => {
        if (++calls === 2) rmSync(join(dir, 'y'));
      };
      throw Object.assign(new Error('ENOTCONN'), { code: 'ENOTCONN' });
    };
    const missed = vi.fn(async () => undefined);
    expect((await entriesOf(dir, missed)).map(({ name }) => name)).toEqual(['x']);
    expect(missed).not.toHaveBeenCalled();
  });

  // macOS 的 /dev/fd 就不给类型，里面总有查不到的（EBADF）
  it.runIf(process.platform === 'darwin')('查不到的一项交给 missed，它不抛的跳过，没给的照抛', async () => {
    const codes = new Set<string>();
    const entries = await entriesOf('/dev/fd', async err => void codes.add((err as { code: string }).code));
    expect([...codes]).toEqual(['EBADF']);
    expect(entries.length).toBeGreaterThan(0);
    await expect(entriesOf('/dev/fd')).rejects.toMatchObject({ code: 'EBADF' });
  });

  it('Windows 上带重分析点的（同步盘的根文件夹）报成了链接：自己逐项查，是什么报什么', async () => {
    mkdirSync(join(dir, 'd'));
    symlinkSync('x', join(dir, 'l'));
    const kinds = async () =>
      (await entriesOf(dir))
        .map(entry => `${entry.name} ${entry.isDirectory() ? '目录' : entry.isSymbolicLink() ? '链接' : '别的'}`)
        .sort();
    for (const linked of [true, false]) {
      types.linked = linked;
      expect(await onPlatform('win32', kinds)).toEqual(['d 目录', 'l 链接', 'x 别的']);
    }
  });

  it('目录自己不在的照报', async () => {
    await expect(entriesOf(join(dir, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('删一棵树', () => {
  /** base 下一条合起来正好 bytes 字节的目录 */
  const longDir = (bytes: number) => {
    let at = base;
    while (bytes - Buffer.byteLength(at) > 202) at = join(at, 'p'.repeat(150));
    at = join(at, 'q'.repeat(bytes - Buffer.byteLength(at) - 1));
    mkdirSync(at, { recursive: true });
    return at;
  };

  it.runIf(process.platform === 'darwin').each([
    [985, 'd', 'f'],
    [760, 'd', 'n'.repeat(230)],
    [760, 'd'.repeat(250), 'n'.repeat(230)],
  ])('要删的目录自己的路径就有 %i 字节：里面装着文件的子目录照样删得掉', async (bytes, sub, name) => {
    const top = longDir(bytes);
    mkdirSync(join(top, 'd'));
    writeFileSync(join(top, 'd', name), 'x');
    renameSync(join(top, 'd'), join(top, sub));
    await removeTree(top);
    expect(existsSync(top)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '读不得的目录，它自己或里面的：空的照样删掉，有东西的报读不得',
    async () => {
      mkdirSync(join(base, 'shut'), { mode: 0 });
      await removeTree(join(base, 'shut'));
      expect(existsSync(join(base, 'shut'))).toBe(false);

      const locked = join(dir, 'locked');
      mkdirSync(locked);
      chmodSync(locked, 0);
      await removeTree(dir);
      expect(existsSync(dir)).toBe(false);

      mkdirSync(join(locked, 'x'), { recursive: true });
      chmodSync(locked, 0o300);
      await expect(removeTree(dir)).rejects.toMatchObject({ code: 'EACCES' });
      expect(statSync(join(locked, 'x')).isDirectory()).toBe(true);
      chmodSync(locked, 0o700);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['它自己', []],
    ['里面的一级', ['ro', 'top']],
  ])('%s删不掉（上级不可写）：报没有权限，那个目录里的一项都不少', async (_name, below) => {
    const top = join(base, 'ro', 'top');
    const stuck = join(top, ...below);
    mkdirSync(join(stuck, 'src'), { recursive: true });
    for (const file of ['a', join('src', 'c')]) writeFileSync(join(stuck, file), 'x');
    chmodSync(join(stuck, '..'), 0o555);
    await expect(removeTree(top)).rejects.toMatchObject({ code: 'EACCES', path: stuck });
    expect(readdirSync(stuck, { recursive: true }).sort()).toEqual(['a', 'src', 'src/c']);
  });

  /** 要删的目录里有一个删不掉的 stuck，另有一项 */
  const stuckIn = (beside: string) => () => {
    mkdirSync(join(dir, 'stuck', 'x'), { recursive: true });
    if (beside.endsWith('/')) mkdirSync(join(dir, beside));
    else if (beside) writeFileSync(join(dir, beside), 'x');
  };
  it.each([
    ['一项都没动', stuckIn(''), false],
    ['先删掉了一个文件', stuckIn('f'), true],
    ['先删掉了一个空目录', stuckIn('empty/'), true],
    [
      '先把太深的一截挪到了浅处',
      () =>
        deepTree(join(dir, 'deep'), 'd'.repeat(30), deepest => {
          mkdirSync(join(deepest, 'stuck', 'x'), { recursive: true });
        }),
      true,
    ],
  ])('删不成，%s：动过里面的才在错上写明', async (_name, lay, partial) => {
    rmSync(join(dir, 'x'));
    lay();
    removing.denied = '/stuck';
    const err = await removeTree(dir).catch(each => each);
    expect([err.code, 'partial' in err]).toEqual(['EACCES', partial]);
  });

  it('里面的文件是别人先删的、空了的目录是这里删的，之后上级删不成：同样写明动过', async () => {
    rmSync(join(dir, 'x'));
    mkdirSync(join(dir, 'a'));
    writeFileSync(join(dir, 'a', 'f'), 'x');
    removing.instead = (path, unlink) => {
      rmSync(join(dir, 'a', 'f'));
      return unlink(path);
    };
    fsSteps.before = () => {
      if (!existsSync(join(dir, 'a'))) writeFileSync(join(dir, 'new'), 'x');
    };
    await expect(removeTree(dir)).rejects.toMatchObject({ code: 'ENOTEMPTY', partial: true });
  });

  it('有东西的目录报 EPERM 的文件系统（sshfs）：照样删得掉', async () => {
    mkdirSync(join(dir, 'd'));
    for (const file of ['a', join('d', 'b')]) writeFileSync(join(dir, file), 'x');
    removing.vague = true;
    await removeTree(join(base, 'in'));
    expect(readdirSync(base)).toEqual(['out']);
  });

  it('文件系统不给各项的类型、逐项补查时别人刚删掉一个：剩下的照样删完', async () => {
    for (const name of ['a', 'b']) writeFileSync(join(dir, name), 'x');
    mkdirSync(join(dir, 'd'));
    types.asking = () => rmSync(join(dir, 'b'));
    await removeTree(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it('一个文件删不掉：同时在删的 7 个都落定了才报，别的不再删', async () => {
    for (let i = 1; i < 20; i++) writeFileSync(join(dir, `f${i}`), 'x');
    let first: string | undefined;
    removing.instead = async (path, unlink) => {
      first ??= path;
      if (path === first) throw Object.assign(new Error('删不掉'), { code: 'EPERM' });
      await new Promise(resolve => setTimeout(resolve, 20));
      await unlink(path);
    };
    await expect(removeTree(dir)).rejects.toMatchObject({ code: 'EPERM' });
    expect(readdirSync(dir)).toHaveLength(20 - 7);
  });

  it.runIf(process.platform === 'darwin').each([
    ['文件', 755, 90],
    ['文件', 300, 250],
    ['目录', 700, 150],
  ])(
    '装着的%s名字一个字三个字节（目录整条路径 %i 字节、名字 %i 个字，合起来超过上限）：照样删得掉',
    async (kind, bytes, chars) => {
      const deep = longDir(bytes);
      // 在浅处建好再挪进去，等于命令进了目录之后按相对路径建
      const shallow = join(base, 's');
      mkdirSync(shallow);
      const name = join(shallow, '目'.repeat(chars));
      if (kind === '文件') writeFileSync(name, 'x');
      else mkdirSync(name);
      rmSync(deep, { recursive: true });
      renameSync(shallow, deep);
      const top = join(base, 'p'.repeat(150));
      await removeTree(top);
      expect(existsSync(top)).toBe(false);
    },
  );

  it
    .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
    .each<[string, () => string | Buffer]>([
      ['深处的', () => join(dir, ...['p', 'p', 'p'].map(name => name.repeat(200)), 'q'.repeat(100))],
      ...(process.platform === 'linux' ? [['名字不是 UTF-8 的', () => under(dir, GBK)] as [string, () => Buffer]] : []),
    ])('%s空目录没有写权限：照样删得掉', async (_name, at) => {
    mkdirSync(at(), { recursive: true });
    chmodSync(at(), 0o555);
    await removeTree(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it('途中上级被改名：报它不在原处了，不报删成；之前就删掉的不算', async () => {
    const said: string[] = [];
    await atEveryStep({
      lay() {
        for (const name of readdirSync(base)) rmSync(join(base, name), { recursive: true });
        mkdirSync(join(base, 'up', 'top', 'd'), { recursive: true });
        for (const file of ['a', join('d', 'b')]) writeFileSync(join(base, 'up', 'top', file), 'x');
      },
      step: () => renameSync(join(base, 'up'), join(base, 'away')),
      act: () =>
        removeTree(join(base, 'up', 'top')).then(
          () => 'removed',
          err => err.code as string,
        ),
      check(when, got) {
        const left = existsSync(join(base, 'away', 'top'));
        if (got !== (left ? 'ENOENT' : 'removed')) said.push(`${when}：${got}，还在：${left}`);
      },
    });
    expect(said).toEqual([]);
  });

  it('深处的目录正要挪到浅处时别人先删掉了它：旁边的照样删完', async () => {
    const top = join(base, 'top');
    const deep = join(top, ...['a', 'b', 'c', 'd'].map(name => name.repeat(200)));
    // 建得出、删的时候又要挪：macOS 上另有 /.nofollow 那一截
    const gone = join(deep, 'g'.repeat((process.platform === 'darwin' ? 1020 : 1030) - deep.length - 1));
    removing.renamed = 0;
    await atEveryStep({
      lay() {
        rmSync(top, { recursive: true, force: true });
        mkdirSync(gone, { recursive: true });
        writeFileSync(join(deep, 'file'), 'x');
      },
      step: () => rmSync(gone, { recursive: true, force: true }),
      act: () => removeTree(top),
      check: when => expect(existsSync(top), when).toBe(false),
    });
    expect(removing.renamed).toBeGreaterThan(0);
  });

  it.runIf(process.platform === 'linux')('里面有名字不是 UTF-8 的文件与目录：照样删得掉', async () => {
    mkdirSync(under(dir, GBK));
    writeFileSync(under(under(dir, GBK), GBK), 'x');
    writeFileSync(under(dir, Buffer.concat([GBK, GBK])), 'x');
    await removeTree(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe.runIf(process.platform === 'linux')('Linux：先打开目录再进去', () => {
  it('目录的名字不是 UTF-8：交字节的写法进得去；上级换成了链接的照样报 ELOOP', async () => {
    const odd = under(dir, GBK);
    mkdirSync(odd);
    writeFileSync(under(odd, 'y'), 'x');
    expect(await inDir(odd, at => readdir(at))).toEqual(['y']);
    // 写法与磁盘上的不同，从根起逐级打开的
    expect(await inDir(under(`${base}//in/./sub`, GBK), at => readdir(at))).toEqual(['y']);
    swap(join(base, 'in'), out);
    mkdirSync(under(join(out, 'sub'), GBK));
    await expect(inDir(odd, at => readdir(at))).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('整条路径超过 4096 字节的目录：照系统报名字太长，不从根起逐级打开', async () => {
    const segment = 'n'.repeat(40);
    deepTree(dir, segment, () => {});
    const steps = vi.fn();
    opened.after = steps;
    const deep = join(dir, ...new Array<string>(Math.ceil(4096 / segment.length)).fill(segment));
    await expect(inDir(deep, at => readdir(at))).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    expect(steps.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('打开之后、核对之前上级改了名：报错写的是原来的路径', async () => {
    opened.after = path => {
      if (path !== dir) return;
      opened.after = undefined;
      renameSync(join(base, 'in'), join(base, 'moved'));
    };
    await expect(inDir(dir, at => readdir(at))).rejects.toMatchObject({
      code: 'ENOENT',
      message: expect.stringMatching(new RegExp(`'${dir}'$`)),
    });
  });
});

describe.runIf(process.platform === 'linux')('Linux：不留打开的目录', () => {
  it('做成的、报错的、路径上有链接的，都关掉', async () => {
    await inDir(dir, at => readdir(at));
    const before = openFiles();
    for (let i = 0; i < 20; i++) {
      await inDir(dir, at => readdir(at));
      await atEntry(join(dir, 'none'), at => lstat(at)).catch(() => {});
    }
    swap(dir, join(out, 'sub'));
    for (let i = 0; i < 20; i++) await inDir(dir, at => readdir(at)).catch(() => {});
    expect(openFiles()).toBe(before);
  });

  it('换成的链接指到的目录整条路径超过 4096 字节、读不出打开的是哪里：报 ELOOP，同样关掉', async () => {
    // 写成相对的正好 4095 字节，接上 base 就超过 4096
    const segment = 'n'.repeat(145);
    const levels = new Array<string>(28).fill(segment);
    deepTree(join(base, 'deep'), segment, () => {});
    swap(dir, join('..', 'deep', ...levels));
    expect(readlinkSync(dir)).toHaveLength(4095);
    expect(join(base, 'deep', ...levels).length).toBeGreaterThan(4096);
    const before = openFiles();
    for (let i = 0; i < 20; i++) await expect(inDir(dir, at => readdir(at))).rejects.toMatchObject({ code: 'ELOOP' });
    expect(openFiles()).toBe(before);
  });
});
