import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxPolicy } from '../../packages/api-reach/src/index.js';
import { viewedBy, viewer } from '../../packages/plugin-sandbox-os/src/mounts.js';
import {
  boundSockets,
  existing,
  guardedIn,
  holdersOf,
  namedIn,
  stepsOf,
} from '../../packages/plugin-sandbox-os/src/scan.js';
import { makeStandIns, standInOf } from '../../packages/plugin-sandbox-os/src/stand-in.js';
import { atEveryStep, fsSteps } from '../helpers/fs-steps.js';
import { onPlatform } from '../helpers/on-platform.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱从盘上找要盖住、要绑的路径：漏找的一项会露在沙箱里。只测找，绑上之后的样子在 sandbox-os-bwrap 里
// ════════════════════════════════════════════════════════════

/** 列 dir 时报 code；typed 时只有连类型一起列的才报 */
const failing = vi.hoisted(() => ({ dir: undefined as string | undefined, code: '', typed: false }));
/** 列过几个目录 */
const listed = vi.hoisted(() => ({ count: 0 }));
/** 这个目录报成别人的：普通用户建不出别人的目录 */
const others = vi.hoisted(() => ({ dir: '', mode: 0n }));
/** 这个目录报成另一个时候建的：编号照旧 */
const reborn = vi.hoisted(() => ({ dir: '' }));
/** 读链接的指向之前做的一步 */
const swap = vi.hoisted(() => ({ link: undefined as undefined | (() => void) }));
vi.mock('node:timers/promises', async importOriginal => {
  const timers = await importOriginal<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const { stepped } = await import('../helpers/fs-steps.js');
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return stepped({
    ...fs,
    readdir: (async (...args: Parameters<typeof fs.readdir>) => {
      listed.count++;
      const typed = (args[1] as { withFileTypes?: boolean } | undefined)?.withFileTypes;
      if (args[0] === failing.dir && (typed || !failing.typed))
        throw Object.assign(new Error(failing.code), { code: failing.code });
      return fs.readdir(...args);
    }) as typeof fs.readdir,
    lstat: (async (path: string, options: { bigint: true }) => {
      const own = await fs.lstat(path, options);
      if (String(path) === others.dir) Object.assign(own, { uid: own.uid + 1n, mode: others.mode });
      if (String(path) === reborn.dir) Object.assign(own, { birthtimeNs: own.birthtimeNs + 1n });
      return own;
    }) as unknown as typeof fs.lstat,
    readlink: (async (...args: Parameters<typeof fs.readlink>) => {
      swap.link?.();
      return fs.readlink(...args);
    }) as typeof fs.readlink,
  });
});

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-scan-')));
  failing.dir = undefined;
  failing.typed = false;
  swap.link = undefined;
  others.dir = '';
  reborn.dir = '';
});
afterEach(() => {
  // 路径长过系统上限的，按整条路径删不掉：系统的 rm 逐层进去删
  execFileSync('/bin/rm', ['-rf', '--', base]);
});
const at = (...names: string[]) => join(base, ...names);
const file = (...names: string[]) => {
  mkdirSync(join(at(...names), '..'), { recursive: true });
  writeFileSync(at(...names), '');
};
const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: [base],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: [base],
  ...over,
});
const lookWith = (over: Partial<SandboxPolicy>) => viewer(policy(over));
/** 命令结束后再找一遍时，用例不看的几样 */
const REST = { viewIn: () => 'write' as const, apart: () => false, stuck: new Set<string>(), absent: [] };
/** 在 dir 里同步做一步：路径长过系统上限的只能按相对路径做 */
const inDirSync = (dir: string, act: () => void) => {
  const back = process.cwd();
  process.chdir(dir);
  try {
    act();
  } finally {
    process.chdir(back);
  }
};
const isEnv = (path: string) => path.endsWith('/.env');

describe.skipIf(process.platform === 'win32')('从盘上找', () => {
  it('新建不了、里面各项又可写的目录（packages 下各包）：往下接着找', async () => {
    file('packages', 'a', '.envrc');
    file('packages', 'a', 'src', 'index.ts');
    const look = lookWith({ writeDeny: [{ under: base, rest: '^/packages/[^/]+$' }, { pattern: '/\\.envrc$' }] });
    expect((await guardedIn([base], policy(), look)).map(({ path, view }) => [path, view]).sort()).toEqual([
      [at('packages'), 'read'],
      [at('packages', 'a'), 'write'],
      [at('packages', 'a', '.envrc'), 'read'],
    ]);
  });

  it('装着受保护的项的各级目录，到开始找的根为止：自己都不能被换掉，里面是什么样子照旧', async () => {
    file('a', 'b', '.envrc');
    file('a', 'c', '.envrc');
    file('plain', 'x');
    file('.envrc');
    const look = lookWith({ writeDeny: [{ pattern: '/\\.envrc$' }, { path: at('a', 'c') }] });
    const found = holdersOf(await guardedIn([base], policy(), look), look);
    expect(found.map(({ path, view, fixed }) => [path, view, fixed]).sort()).toEqual([
      [at('a'), 'write', true],
      [at('a', 'b'), 'write', true],
    ]);
    const { dev, ino } = lstatSync(at('a'));
    expect(found.find(({ path }) => path === at('a', 'b'))?.holder).toBe(`${dev}:${ino}`);
  });

  // macOS 上按路径取不到这么长的
  it.runIf(process.platform === 'linux')(
    '整条路径满 1024 字节的目录：起之前不往里找、整个盖住，按名字找的也是；结束后照样往里找，长过系统上限的跳过',
    async () => {
      const segment = 'd'.repeat(100);
      const deep = at(...new Array<string>(Math.ceil((1024 - Buffer.byteLength(base)) / 101)).fill(segment));
      const within = join(deep, '..');
      mkdirSync(within, { recursive: true });
      inDirSync(within, () => {
        writeFileSync('.envrc', '');
        // 一直建到按整条路径取不到为止
        for (let at = Buffer.byteLength(within); at < 4400; at += segment.length + 1) {
          mkdirSync(segment);
          process.chdir(segment);
          writeFileSync('.envrc', '');
        }
      });
      expect([Buffer.byteLength(deep) >= 1024, Buffer.byteLength(within) < 1024]).toEqual([true, true]);
      const look = lookWith({ writeDeny: [{ pattern: '/\\.envrc$' }] });
      const views = async (after?: Parameters<typeof guardedIn>[3]) =>
        (await guardedIn([base], policy(), look, after)).map(({ path, view }) => [path, view]).sort();
      expect(await views()).toEqual([
        [join(within, '.envrc'), 'read'],
        [deep, 'hidden'],
      ]);
      const after = await views({ after: { known: new Map(), look, ...REST } });
      expect(after.every(([path]) => path.endsWith('/.envrc'))).toBe(true);
      expect(after.length).toBe(1 + Math.floor((4095 - Buffer.byteLength(join(within, '.envrc'))) / 101));
      expect((await namedIn(base, () => false)).map(({ path, cover }) => [path, cover])).toEqual([[deep, true]]);
    },
  );

  it('满 100 段的目录同样不往里找', async () => {
    const edge = `d${'/d'.repeat(99 - base.split('/').length)}`;
    file(edge, '.envrc');
    file(edge, 'over', '.envrc');
    const found = await guardedIn([base], policy(), lookWith({ writeDeny: [{ pattern: '/\\.envrc$' }] }));
    expect(found.map(({ path, view }) => [path, view]).sort()).toEqual([
      [at(edge, '.envrc'), 'read'],
      [at(edge, 'over'), 'hidden'],
    ]);
    expect(
      (await namedIn(base, path => path.endsWith('/.envrc'))).map(({ path, cover }) => [path, cover]).sort(),
    ).toEqual([
      [at(edge, '.envrc'), false],
      [at(edge, 'over'), true],
    ]);
  });

  it('可写的根里的 socket：起之前没放行的盖住，结束后新出现的不管；命名管道照常读写', async () => {
    execFileSync('mkfifo', [at('pipe')]);
    const servers = ['mine', 'theirs'].map(name => {
      mkdirSync(at(name));
      return createServer().listen(at(name, 's'));
    });
    await Promise.all(servers.map(server => once(server, 'listening')));
    try {
      const p = policy({ unixSockets: [at('mine')] });
      const views = async (options = {}) =>
        (await guardedIn([base], p, lookWith({}), options)).map(({ path, view, fixed }) => [path, view, fixed]);
      expect(await views()).toEqual([[at('theirs', 's'), 'hidden', true]]);
      expect(await views({ after: { known: new Map(), look: lookWith({}), ...REST } })).toEqual([]);
    } finally {
      for (const server of servers) server.close();
    }
  });

  it('中止：不再往下找，抛出中止的原因', async () => {
    file('a', 'x');
    const reason = new Error('停');
    const signal = AbortSignal.abort(reason);
    await expect(guardedIn([base], policy(), lookWith({}), { signal })).rejects.toBe(reason);
    await expect(namedIn(base, isEnv, { signal })).rejects.toBe(reason);
  });

  it('一个目录里有很多项：判的中间让得出，别的事照常做', async () => {
    mkdirSync(at('many'));
    for (let i = 0; i < 1000; i++) writeFileSync(at('many', String(i)), '');
    let turns = 0;
    let going = true;
    const count = () => {
      turns++;
      if (going) setImmediate(count);
    };
    setImmediate(count);
    let judged = 0;
    let most = 0;
    let before = 0;
    await namedIn(at('many'), () => {
      judged = turns === before ? judged + 1 : 1;
      before = turns;
      most = Math.max(most, judged);
      return false;
    });
    going = false;
    expect(most).toBeLessThanOrEqual(256);
  });

  it('走到一个路径经过的链接：按真实的上级写，最后是走到的地方；绕成圈的停得下', async () => {
    mkdirSync(at('real', 'bin'), { recursive: true });
    symlinkSync(at('real'), at('one'));
    symlinkSync('../one/bin', at('real', 'two'));
    const steps = [at('one'), at('real', 'two'), at('one'), at('real', 'bin', 'x')];
    expect(await stepsOf(at('one', 'two', 'x'), [])).toEqual(steps);
    // 命令换得掉其中一处的，不算
    for (const movable of [at('real', 'two'), at('real', 'bin')])
      expect(await stepsOf(at('one', 'two', 'x'), [movable])).toEqual([]);
    // 不分大小写的盘上，换个写法也是那一处
    const other = await stepsOf(at('one', 'two', 'x'), [at('REAL', 'two')]);
    expect(other).toEqual(process.platform === 'linux' ? steps : []);
    symlinkSync(at('b'), at('a'));
    symlinkSync(at('a'), at('b'));
    expect((await stepsOf(at('a'), [])).slice(0, 3)).toEqual([at('a'), at('b'), at('a')]);
  });

  it('写成具体位置的：不在的跳过，是链接的带上指向', async () => {
    symlinkSync('elsewhere', at('l'));
    file('f');
    const found = await existing([at('l'), at('f'), at('none'), at('f')], lookWith({}));
    expect(found.map(({ path, dir, link }) => [path, dir, link])).toEqual([
      [at('l'), false, 'elsewhere'],
      [at('f'), false, undefined],
    ]);
  });

  it.skipIf(process.getuid?.() === 0)('写成具体位置的在别人的、进不去的目录里：当它不在，不去盖那个目录', async () => {
    const upper = process.platform === 'darwin' ? '/private/var/root' : '/root';
    expect(await existing([`${upper}/.env`], lookWith({}))).toEqual([]);
  });

  it('找到的链接在读指向之前换成了文件：照换上的算，不出错', async () => {
    symlinkSync('elsewhere', at('.env'));
    file('sub', '.env');
    swap.link = () => {
      rmSync(at('.env'));
      file('.env');
      swap.link = undefined;
    };
    const p = policy({ readDeny: [{ pattern: '/\\.env$' }] });
    const found = await guardedIn([base], p, viewer(p));
    expect(found.map(({ path, link }) => [path, link])).toEqual([
      [at('sub', '.env'), undefined],
      [at('.env'), undefined],
    ]);
  });

  it('找的途中一个目录变了：只重新列它与新出现的，没变的几十个不再进去', async () => {
    for (let i = 0; i < 50; i++) file(`d${i}`, 'x');
    symlinkSync('elsewhere', at('.env'));
    swap.link = () => {
      swap.link = undefined;
      file('late', '.env');
    };
    const p = policy({ readDeny: [{ pattern: '/\\.env$' }] });
    listed.count = 0;
    const found = await guardedIn([base], p, viewer(p));
    expect(found.map(({ path }) => path)).toContain(at('late', '.env'));
    expect(listed.count).toBe(51 + 2);
  });

  const back = () => renameSync(at('b'), at('a'));
  it.each([
    ['改了名', undefined, [['.env'], ['in', 'deep', '.env']]],
    ['改了名、随即改回来', back, [['.env'], ['in', 'deep', '.env']]],
    ['改了名、随即改回来，只有下面隔了两级的一处', back, [['in', 'deep', '.env']]],
  ])('找的途中一个目录%s：在哪一步，里面的都找到，各只有一份', async (_how, undo, envs) => {
    for (const env of envs) file('a', ...env);
    const p = policy({ readDeny: [{ pattern: '/\\.env$' }] });
    const wrong: unknown[] = [];
    await atEveryStep({
      lay: () => existsSync(at('b')) && renameSync(at('b'), at('a')),
      step: () => renameSync(at('a'), at('b')),
      undo,
      act: () => guardedIn([base], p, viewer(p)),
      inside: base,
      check: (when, got) => {
        const paths = got?.map(({ path }) => path).sort();
        const whole = (dir: string) => String(envs.map(env => at(dir, ...env)));
        // 最后一遍核对完它才挪走的，看不出
        if (String(paths) !== whole('a') && (undo || String(paths) !== whole('b'))) wrong.push([when, paths]);
      },
    });
    expect(wrong).toEqual([]);
  });

  it('别的程序不停地改同一个目录：核对几遍为止，照样交回找到的', async () => {
    file('.env');
    const p = policy({ readDeny: [{ pattern: '/\\.env$' }] });
    let made = 0;
    fsSteps.before = path => path === base && file(`made-${made++}`);
    try {
      expect((await guardedIn([base], p, viewer(p))).map(({ path }) => path)).toEqual([at('.env')]);
    } finally {
      fsSteps.before = undefined;
    }
  });

  it('刚改过的目录等时刻走过一格再列：同一格里再改一次，时刻看不出；早先改的不等', async () => {
    file('a', 'x');
    const { ctimeMs } = lstatSync(at('a'));
    const clock = vi.spyOn(Date, 'now');
    try {
      const waits = async (now: number) => {
        clock.mockReturnValue(now);
        vi.mocked(sleep).mockClear();
        await guardedIn([base], policy(), lookWith({}));
        return vi.mocked(sleep).mock.calls.map(([ms]) => ms);
      };
      expect(await waits(ctimeMs + 1)).toContain(12);
      expect(await waits(ctimeMs + 1000)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('命令把放着 .env 的目录改成读不了：加回权限之后找到一份', async () => {
    file('a', '.env');
    chmodSync(at('a'), 0o200);
    const p = policy({ readDeny: [{ pattern: '/\\.env$' }] });
    const look = viewer(p);
    const found = await guardedIn([base], p, look, { after: { ...REST, known: new Map(), look } });
    expect(found.map(({ path }) => path)).toEqual([at('a', '.env')]);
  });

  it('为建新文件打开的会话目录，结束后只看它自己那一层：下面的命令写不进', async () => {
    file('sub', '.env');
    const p = policy({ write: [], dirs: [base], readDeny: [{ pattern: '/\\.env$' }] });
    const look = viewer(p, { openings: [base] });
    const found = async (options = {}) => {
      listed.count = 0;
      return [(await guardedIn([base], p, look, options)).map(({ path }) => path), listed.count];
    };
    expect(await found()).toEqual([[at('sub'), at('sub', '.env')], 2]);
    const viewIn = ({ path }: { path: string }) => (path === base ? ('write' as const) : ('read' as const));
    expect(await found({ after: { ...REST, known: new Map(), look, viewIn } })).toEqual([[at('sub')], 1]);
  });

  it('按名字找：不进符号链接与说了不进去的；没权限读的跳过，磁盘出错、描述符用完的照抛', async () => {
    file('a', '.env');
    // 中了的是目录：不往里找
    file('b', '.env', '.env');
    symlinkSync(at('a'), at('c'));
    const found = async () => (await namedIn(base, isEnv)).map(({ path }) => path).sort();
    expect(await found()).toEqual([at('a', '.env'), at('b', '.env')]);
    const rest = async (skipped: string) =>
      (await namedIn(base, isEnv, { skipped: [skipped] })).map(({ path }) => path);
    expect(await rest(at('a'))).toEqual([at('b', '.env')]);
    expect(await onPlatform('win32', () => rest(at('A')))).toEqual([at('b', '.env')]);
    failing.dir = at('a');
    failing.code = 'EACCES';
    expect(await found()).toEqual([at('b', '.env')]);
    for (const code of ['EIO', 'EMFILE']) {
      failing.code = code;
      await expect(found()).rejects.toMatchObject({ code });
      await expect(guardedIn([base], policy(), lookWith({}))).rejects.toMatchObject({ code });
    }
  });

  it('找的途中出错：没找完的不再往下找', async () => {
    for (let i = 0; i < 400; i++) file(`d${i}`, 'sub', 'x');
    Object.assign(failing, { dir: at('d200'), code: 'EIO' });
    listed.count = 0;
    await expect(namedIn(base, isEnv)).rejects.toMatchObject({ code: 'EIO' });
    const { count } = listed;
    // 没停的话，剩下的几百个目录这期间早就列完了
    await new Promise(resolve => setTimeout(resolve, 300));
    // 出错时别的几路手上各有一个
    expect(listed.count - count).toBeLessThan(32);
  });

  it('文件系统不给各项的类型，列的时候刚好有一项被删掉：别的照样找到', async () => {
    file('a', '.env');
    file('a', 'sub', '.env');
    symlinkSync(at('a', 'sub'), at('a', 'link'));
    Object.assign(failing, { dir: at('a'), code: 'ENOENT', typed: true });
    expect((await namedIn(base, isEnv)).map(({ path }) => path).sort()).toEqual([
      at('a', '.env'),
      at('a', 'sub', '.env'),
    ]);
  });

  it('命令把 .env 造成离奇的大小与时间：替身照样做得出来，照不出来的那一样不照', async () => {
    const mtime = new Date(1_600_000_000_000);
    const names = [
      { mode: 0o100644n, size: 2n ** 60n, mtime },
      { mode: 0o100644n, size: 9n, mtime: new Date(Number.NaN) },
    ].map(standInOf);
    await makeStandIns(base, names);
    const [huge, far] = names.map(name => lstatSync(at(name)));
    expect([huge.mode & 0o777, huge.mtimeMs, far.mode & 0o777, far.size]).toEqual([0, mtime.getTime(), 0, 9]);
  });

  it('几条命令一起要同一个替身：都做得成；已经有的不重做', async () => {
    const name = standInOf({ mode: 0o100644n, size: 9n, mtime: new Date(0) });
    await Promise.all(Array.from({ length: 8 }, () => makeStandIns(base, [name])));
    const { ino } = lstatSync(at(name));
    await makeStandIns(base, [name]);
    expect([readdirSync(base), lstatSync(at(name)).ino]).toEqual([[name], ino]);
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['进得去、列不出', 0o40711n, 0o311, true],
    ['进不去', 0o40700n, 0, false],
  ])('别人的目录，%s：里面按名字打得开的才整个盖住；命令结束后不去改它的权限', async (_how, mode, real, covered) => {
    file('app', '.env');
    chmodSync(at('app'), real);
    Object.assign(others, { dir: at('app'), mode });
    try {
      const p = policy();
      const found = await guardedIn([base], p, viewer(p));
      expect(found.map(({ path, view }) => [path, view])).toEqual(covered ? [[at('app'), 'hidden']] : []);
      expect((await namedIn(base, () => false)).map(({ path }) => path)).toEqual(covered ? [at('app')] : []);
      await guardedIn([base], p, viewer(p), { after: { known: new Map(), look: viewer(p), ...REST } });
      expect(lstatSync(at('app')).mode & 0o777).toBe(real);
    } finally {
      chmodSync(at('app'), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    '起之前就进不去的目录：结束后不看它里面；它删掉了、新建的那个用上同一个编号的，照看',
    async () => {
      const rules = { writeDeny: [{ pattern: '/\\.envrc$' }] };
      const look = lookWith(rules);
      file('d', '.envrc');
      chmodSync(at('d'), 0);
      const before = await guardedIn([base], policy(rules), look);
      expect(before.map(({ path }) => path)).toEqual([at('d')]);
      chmodSync(at('d'), 0o755);
      const known = new Map(before.map(item => [item.key, item]));
      const viewIn = viewedBy('hidden', [...(await existing([base], look)), ...before]);
      const after = { ...REST, known, look, viewIn };
      const found = async () => (await guardedIn([base], policy(rules), look, { after })).map(({ path }) => path);
      expect(await found()).toEqual([]);
      reborn.dir = at('d');
      expect(await found()).toEqual([at('d', '.envrc')]);
    },
  );

  it('没中规则、照样要盖的：socket 与命名管道，列不出的目录', async () => {
    const server = createServer().listen(at('s'));
    await once(server, 'listening');
    execFileSync('mkfifo', [at('p')]);
    file('shut', 'x');
    file('.env');
    chmodSync(at('shut'), 0o311);
    try {
      const found = (await namedIn(base, isEnv)).map(({ path, cover }) => [path, cover]).sort();
      expect(found).toEqual([
        [at('.env'), false],
        [at('p'), true],
        [at('s'), true],
        [at('shut'), true],
      ]);
    } finally {
      chmodSync(at('shut'), 0o755);
      server.close();
    }
  });

  it.runIf(process.platform === 'linux')('名字不是 UTF-8 的、在这样的目录里的：绑不上，照实报', async () => {
    const odd = (name: string) => Buffer.concat([Buffer.from(`${base}/${name}`), Buffer.from([0xff])]);
    mkdirSync(odd('d'));
    writeFileSync(Buffer.concat([odd('d'), Buffer.from('/.env')]), '');
    mkdirSync(odd('shut'), { mode: 0o311 });
    writeFileSync(odd('.env'), '');
    file('.env');
    const found = await namedIn(base, path => path.includes('.env'));
    expect(found.map(({ path, mountable }) => [path.slice(base.length + 1), mountable]).sort()).toEqual([
      ['.env', true],
      ['.env\uFFFD', false],
      ['d\uFFFD/.env', false],
      ['shut\uFFFD', false],
    ]);
  });

  it.runIf(process.platform === 'linux')('命令新建了两个名字只差在坏字节上的链接：各算一处', async () => {
    for (const last of [0xfe, 0xff])
      symlinkSync('x', Buffer.concat([Buffer.from(`${base}/.env.`), Buffer.from([last])]));
    const p = policy({ readDeny: [{ pattern: '/\\.env' }] });
    const found = await guardedIn([base], p, viewer(p), { after: { known: new Map(), look: viewer(p), ...REST } });
    expect(new Set(found.map(({ key }) => key)).size).toBe(2);
  });

  it.runIf(process.platform === 'linux')('有人在听的 socket 在进不去的目录里：跳过它，别的照找', async () => {
    const servers = ['open', 'shut'].map(name => {
      mkdirSync(at(name));
      return createServer().listen(at(name, 's'));
    });
    await Promise.all(servers.map(server => once(server, 'listening')));
    chmodSync(at('shut'), 0);
    try {
      expect((await boundSockets()).filter(path => path.startsWith(base))).toEqual([at('open', 's')]);
    } finally {
      chmodSync(at('shut'), 0o755);
      for (const server of servers) server.close();
    }
  });

  it.runIf(existsSync('/dev/pts/ptmx'))(
    '按名字找的只在同一个文件系统里找，不进别的（/dev 下的 /dev/pts 是另一个）',
    async () => {
      const found = async (area: string) =>
        (await namedIn(area, path => path === '/dev/pts/ptmx')).filter(({ cover }) => !cover);
      expect(await found('/dev')).toEqual([]);
      expect(await found('/dev/pts')).toMatchObject([{ path: '/dev/pts/ptmx', mountable: true }]);
    },
  );
});
