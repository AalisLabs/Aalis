import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createServer, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import { type SandboxPolicy, sandboxPolicyOf, stagedName } from '../../packages/api-reach/src/index.js';
import type { SandboxCommand } from '../../packages/api-sandbox/src/index.js';
import { Bubblewrap } from '../../packages/plugin-sandbox-os/src/linux.js';
import type { Surroundings } from '../../packages/plugin-sandbox-os/src/located.js';
import { listsOf, reachOf, reachPaths } from '../fixtures/reach.js';
import { atEveryStep, fsSteps } from '../helpers/fs-steps.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱从盘上找路径、命令结束后的处理。盘是真的，起进程的一步换成一段 JS，当作沙箱里的命令做的事：看交给 bubblewrap 的挂载，与
// 命令之后盘上的样子。不靠 bubblewrap，macOS 上也跑；沙箱里实际读写到什么在 sandbox-os-bwrap 里。替掉的还有挂上之后的核对、用户主
// 目录、此刻有人在听的 socket（macOS 上没有 /proc/net/unix）、断掉的挂载，与 /run、/dev/shm（换成临时目录下的一个）
// ════════════════════════════════════════════════════════════

const host = vi.hoisted(() => ({
  home: '',
  sockets: [] as string[],
  /** 对这个路径的 lstat 报这个错 */
  stale: undefined as undefined | { readonly path: string; readonly code: string },
  /** 系统的挂载表：挂载点，与挂的是哪一个文件系统 */
  mounts: [] as Array<readonly [path: string, device: string]>,
  /** 对名叫 name 的一项做 call 的那一刻（after 时是刚做完），目录 dir 被别的程序改成进不去；back 时随即改回来 */
  flips: [] as Array<{
    readonly call: string;
    readonly name: string;
    readonly dir: string;
    readonly back?: boolean;
    readonly after?: boolean;
  }>,
  /** 所在的文件系统不给各项类型的目录：连类型一起列时报 ENOENT（Node 逐项补查时刚好有一项被删掉） */
  untyped: '',
  /** 对名叫 name 的一项的 lstat，凑齐 count 次一起交回 */
  together: undefined as undefined | { readonly name: string; count: number; readonly waiting: Array<() => void> },
  /** 找主目录之前等它 */
  slow: undefined as undefined | (() => Promise<void>),
  /** 找主目录时另找到的、名字不是 UTF-8 的一处（macOS 上建不出这样的名字） */
  odd: '',
  /** 挂上的与排的对不对得上，每次起问一次 */
  matches: () => true as boolean,
  /** 起之前核对的各处 */
  checked: [] as string[],
  /** /run 与 /dev/shm 换到它下面 */
  root: '',
  /** /var/tmp 换成它 */
  temp: '',
  /** 别的命令不停地改成进不去的目录：每次看它里面之前又改了一次 */
  shutting: '',
  /** 看名叫 name 的一项之前做一步 */
  swap: undefined as undefined | { readonly name: string; readonly act: () => void },
  /** 改不了名的一项 */
  busy: '',
  /** 改名挪开的那一刻，别的程序在原处又放了一份 */
  refilled: '',
  /** WSL 里挂着的 Windows 盘 */
  windows: '',
  /** 守护进程是 root：除了它与它下面的是别的用户的，都是 root 的 */
  theirs: '',
  /** 新建的目录用上了删掉的目录的编号：现在的编号换成那时的 */
  reused: new Map<bigint, bigint>(),
  /** 在可写的地方里找的各遍 */
  scans: [] as Array<Promise<unknown>>,
  /** 最近一遍从哪里找起 */
  from: [] as readonly string[],
  /** 此刻起的一遍，等它落定了才开始找 */
  held: undefined as undefined | Promise<void>,
}));
vi.mock('node:os', async original => {
  const os = await original<typeof import('node:os')>();
  return { ...os, homedir: () => host.home || os.homedir() };
});
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (host.busy && String(from).endsWith(`/${host.busy}`))
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    fs.renameSync(from, to);
    if (host.refilled && String(from).endsWith(`/${host.refilled}`)) fs.writeFileSync(from, 'theirs');
  };
  return { ...fs, renameSync };
});
vi.mock('node:fs/promises', async original => {
  const { stepped } = await import('../helpers/fs-steps.js');
  const fs = await original<typeof import('node:fs/promises')>();
  const elsewhere = /^\/(run|dev\/shm)(\/|$)/;
  const into = (path: unknown) => (typeof path === 'string' && elsewhere.test(path) ? host.root + path : path);
  const moved = (name: 'lstat' | 'readdir' | 'readlink' | 'stat') =>
    (async (path: unknown, ...rest: unknown[]) => {
      if (name === 'lstat' && path === host.stale?.path)
        throw Object.assign(new Error(host.stale?.code), { code: host.stale?.code, path });
      if (name === 'readdir' && path === host.untyped && (rest[0] as { withFileTypes?: boolean }).withFileTypes)
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      if (host.shutting && String(path).includes(`${host.shutting}/`)) chmodSync(host.shutting, 0);
      if (name === 'lstat' && host.swap && String(path).endsWith(`/${host.swap.name}`)) {
        const { act } = host.swap;
        host.swap = undefined;
        act();
      }
      const call = () => (fs[name] as (...args: unknown[]) => Promise<unknown>)(into(path), ...rest);
      if (name === 'lstat' && host.theirs) {
        const own = (await call()) as { uid: bigint };
        return Object.assign(own, { uid: String(path).startsWith(host.theirs) ? 12345n : 0n });
      }
      const at = host.flips.findIndex(each => each.call === name && String(path).endsWith(`/${each.name}`));
      if (name === 'lstat' && host.together && basename(String(path)) === host.together.name) {
        const { waiting } = host.together;
        const all = new Promise<void>(resolve => waiting.push(resolve));
        if (waiting.length === host.together.count) {
          host.together = undefined;
          for (const go of waiting) go();
        }
        return call().finally(() => all);
      }
      if (at < 0) {
        const own = await call();
        const was = host.reused.get((own as { ino: bigint }).ino);
        return was === undefined ? own : Object.assign(own as object, { ino: was });
      }
      const [{ dir, back, after }] = host.flips.splice(at, 1);
      if (!after) chmodSync(dir, 0);
      return call().finally(() => (back || after) && chmodSync(dir, back ? 0o755 : 0));
    }) as never;
  return stepped({
    ...fs,
    lstat: moved('lstat'),
    readdir: moved('readdir'),
    readlink: moved('readlink'),
    stat: moved('stat'),
    statfs: (async (path: string) => ({
      ...(await fs.statfs(path)),
      type: host.windows && path.startsWith(host.windows) ? 0x01021997 : 0xef53,
    })) as unknown as typeof fs.statfs,
    realpath: (async (path: string) => {
      if (path === '/var/tmp' && host.temp) return host.temp;
      const real = await fs.realpath(into(path) as string);
      const given = real.slice(host.root.length);
      return real.startsWith(host.root) && elsewhere.test(given) ? given : real;
    }) as never,
    readFile: (async (...args: Parameters<typeof fs.readFile>) =>
      args[0] === '/proc/net/unix'
        ? host.sockets.map(path => `0: 2 0 10000 1 1 9 ${path}\n`).join('')
        : args[0] === '/proc/self/mountinfo'
          ? host.mounts
              .map(([path, device]) => `29 1 ${device} / ${path.replaceAll(' ', '\\040')} rw - nfs srv:/x rw\n`)
              .join('')
          : fs.readFile(...args)) as typeof fs.readFile,
  });
});
vi.mock('../../packages/plugin-sandbox-os/src/scan.js', async original => {
  const scan = await original<typeof import('../../packages/plugin-sandbox-os/src/scan.js')>();
  const namedIn: typeof scan.namedIn = async (...args) => {
    await host.slow?.();
    const odd = host.odd ? [{ path: host.odd, cover: false, mountable: false }] : [];
    return [...(await scan.namedIn(...args)), ...odd];
  };
  const guardedIn: typeof scan.guardedIn = (...args) => {
    host.from = args[0];
    const found = host.held ? host.held.then(() => scan.guardedIn(...args)) : scan.guardedIn(...args);
    // 只记落没落定，不留着找到的
    const settled = () => {};
    host.scans.push(found.then(settled, settled));
    return found;
  };
  return { ...scan, namedIn, guardedIn };
});

vi.mock('../../packages/plugin-sandbox-os/src/gate.js', async original => ({
  ...(await original<typeof import('../../packages/plugin-sandbox-os/src/gate.js')>()),
  launch: async (
    proc: ProcessService,
    bwrap: string,
    { flags, command }: { readonly flags: readonly string[]; readonly command: readonly string[] },
    mounted: ReadonlyArray<{ readonly path: string }>,
    options: SpawnOptions,
    current: () => boolean,
  ) => {
    host.checked = mounted.map(({ path }) => path);
    return host.matches() && current() ? proc.spawn(bwrap, [...flags, ...command], options) : undefined;
  },
}));

let base = '';
/** 可写的根 */
let W = '';
/** 根外 */
let O = '';
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-ld-')));
  W = join(base, 'w');
  O = join(base, 'out');
  Object.assign(host, {
    home: join(base, 'home'),
    sockets: [],
    stale: undefined,
    mounts: [],
    flips: [],
    untyped: '',
    together: undefined,
    slow: undefined,
    odd: '',
    root: base,
    temp: '',
    shutting: '',
    swap: undefined,
    busy: '',
    refilled: '',
    windows: '',
    theirs: '',
    scans: [],
    held: undefined,
  });
  host.matches = () => true;
  host.reused.clear();
  for (const dir of [W, O, host.home]) mkdirSync(dir);
});
afterEach(() => {
  vi.unstubAllGlobals();
  // 改成进不去的目录、路径长过上限的树，按整条路径删不掉：系统的 rm 逐层进去删
  execFileSync('/bin/chmod', ['-R', 'u+rwx', base]);
  execFileSync('/bin/rm', ['-rf', '--', base]);
});

const put = (path: string, text = 'old') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const text = (path: string) => readFileSync(path, 'utf-8');
/** 挪开之后的名字 */
const aside = (path: string) => `${path}.blocked`;

/** 与内置清单一样：.envrc 两份里都有，它会被自动执行 */
const ENV = { pattern: '/\\.env[^/]*(/|$)', byName: true } as const;
const GUARDS = [
  { pattern: '/(\\.envrc$)', byName: true },
  { pattern: '/(\\.vscode$)', byName: true },
  { pattern: '/(\\.vscode/tasks\\.json$)', byName: true },
  { pattern: '/(\\.husky(/|$))', byName: true },
  { pattern: '/(AGENTS\\.md$)', byName: true },
] as const;
const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [ENV],
  write: [W],
  // 可写的根以外的都算这条命令批过的
  approvedWrite: (over.write ?? []).filter(path => path !== W),
  dirs: [W],
  writeDeny: [ENV, ...GUARDS],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [W],
  ...over,
});

/** 命令自己的错误输出 */
const OWN = 'warning: own';
/** 起一条命令时另给的：凭据给的 PATH、完整环境，命令的参数，只看不写、结束时的回调、工作目录，中止信号 */
interface Given extends Pick<SandboxCommand, 'readOnly' | 'ended' | 'cwd'> {
  readonly PATH: string;
  readonly env: Record<string, string>;
  readonly args: readonly string[];
  readonly toolchain: readonly string[];
  readonly stop: AbortSignal;
}
/** 一个沙箱，命令换成一段 JS；start 起一条就交回（ended 等它结束、查完），直接调的起了等它结束 */
function sandbox() {
  const activation = new AbortController();
  const { signal } = activation;
  const logger = { ...silentLogger(), warn: vi.fn() };
  let act: () => unknown = () => {};
  const spawn = vi.fn((_cmd: string, _args: readonly string[], _options: SpawnOptions) => {
    const mine = act;
    const done = (async () => mine())();
    const wait = () => done.then(() => ({ code: 0, signal: null, stdout: '', stderr: OWN }));
    return { wait, kill: () => true } as SpawnHandle;
  });
  const proc = { spawn } as unknown as ProcessService;
  const box = new Bubblewrap(proc, logger, signal, '/usr/bin/bwrap', join(base, 'relay'));
  const start = async (
    p: SandboxPolicy | (() => SandboxPolicy),
    does: () => unknown = () => {},
    approveCreated?: SandboxCommand['approveCreated'],
    { PATH = '/usr/bin', env = {}, args = [], toolchain = [], stop = signal, ...rest }: Partial<Given> = {},
  ) => {
    act = does;
    const sandboxPolicy = typeof p === 'function' ? p : () => p;
    const credential = { sandboxPolicy, sessionTmp: join(base, 'tmp') } as unknown as SandboxCommand['credential'];
    const command = { cmd: 'true', args, cwd: W, credential, approveCreated, ...rest };
    const handle = await box.spawn({ command, env, PATH, toolchain, signal: stop });
    const [, given, options] = spawn.mock.lastCall!;
    return { args: given, options, ended: handle.wait() };
  };
  const run = async (...given: Parameters<typeof start>) => {
    const { args, ended } = await start(...given);
    return { args, stderr: (await ended).stderr };
  };
  return Object.assign(run, { start, box, logger, spawn, dispose: () => activation.abort() });
}
const run = (...args: Parameters<ReturnType<typeof sandbox>>) => sandbox()(...args);

/** 这个路径在挂载里绑上了什么：盖住的是它的替身或空目录，只读与可写的是它自己；没有单独绑的是 undefined */
const bound = (args: readonly string[], path: string): 'hidden' | 'read' | 'write' | undefined => {
  const at = args.indexOf(path);
  if (at < 0) return undefined;
  if (args[at - 1] === '--tmpfs' || args[at - 2] === '--ro-bind') return 'hidden';
  return ({ '--ro-bind-try': 'read', '--bind-try': 'write' } as const)[args[at - 1]];
};
const refuse = async () => false;
/** 会话在 ~/proj，数据目录在 ~/Aalis/data：触及算的策略，批过写 write */
const besideData = async (...write: string[]) => {
  const app = join(host.home, 'Aalis');
  const data = join(app, 'data');
  const project = join(host.home, 'proj');
  const sessionTmp = join(data, 'tmp', 's');
  for (const dir of [project, sessionTmp]) mkdirSync(dir, { recursive: true });
  const paths = reachPaths(data, app);
  const lists = await listsOf({ paths, userHome: host.home, platform: 'linux', form: 'npm', codeDirs: [] });
  const reach = reachOf({ home: project, sessionTmp, network: 'off', lists });
  const p = sandboxPolicyOf(
    reach,
    write.map(path => ({ effect: 'write', path: join(host.home, path) })),
  );
  return { app, data, project, p };
};
/** 源码形态的部署在 app：会话开在它的 packages 时，触及算的策略 */
const inPackages = async () => {
  const app = join(base, 'app');
  const packages = join(app, 'packages');
  const sessionTmp = join(app, 'data', 'tmp', 's');
  for (const dir of [packages, sessionTmp]) mkdirSync(dir, { recursive: true });
  const paths = reachPaths(join(app, 'data'), app);
  const lists = await listsOf({ paths, userHome: host.home, platform: 'linux', form: 'source', codeDirs: [] });
  return { packages, p: sandboxPolicyOf(reachOf({ home: packages, sessionTmp, network: 'off', lists })) };
};
/** 批过写（读写都要批的连读一起）这几处的策略 */
const approving = (...paths: string[]) => {
  const pass = <T extends object>(rule: T) => ({ ...rule, except: paths.map(path => ({ path })) });
  return policy({ write: [W, ...paths], readDeny: [pass(ENV)], writeDeny: [ENV, ...GUARDS].map(pass) });
};

describe.skipIf(process.platform === 'win32')('找要盖住的', () => {
  it.each([
    0o000, 0o311,
  ])('命令把装着 .env、.envrc 的目录改成了 %o（列不出，按名字照样打得开）：下一条命令里整个盖住', async mode => {
    put(join(W, 'cfg', '.env'));
    put(join(W, 'cfg', '.envrc'));
    chmodSync(join(W, 'cfg'), mode);
    put(join(host.home, 'cfg', '.env'));
    chmodSync(join(host.home, 'cfg'), mode);
    const { args } = await run(policy());
    expect(bound(args, join(W, 'cfg'))).toBe('hidden');
    expect(bound(args, join(host.home, 'cfg')), '可写的根以外的也一样').toBe('hidden');
  });

  it.each([
    ['外面的在前', (inner: string) => [W, inner]],
    ['里面的在前', (inner: string) => [inner, W]],
  ])('可写的根套着另一个可写的根（%s）：装着受保护的项的各级目录，两个根之间的同样绑住', async (_order, roots) => {
    const inner = join(W, 'sub', 'app');
    put(join(inner, 'docs', 'AGENTS.md'));
    const write = roots(inner);
    const { args } = await run(policy({ write, approvedWrite: [], dirs: write }));
    expect([join(W, 'sub'), join(inner, 'docs')].map(path => bound(args, path))).toEqual(['write', 'write']);
  });

  it('装着受保护的项的各级目录：绑住它自己，在沙箱里改不了名；别的目录不绑', async () => {
    put(join(W, 'a', 'b', '.envrc'));
    mkdirSync(join(W, 'plain'));
    const { args } = await run(policy());
    const kept = ['a', 'a/b', 'a/b/.envrc', 'plain'].map(path => bound(args, join(W, path)));
    expect(kept).toEqual(['write', 'write', 'hidden', undefined]);
  });

  it('挂上的与排的对不上：重新找一遍再起，期间新出现的同起来之后才出现的一样；一直对不上的不执行', async () => {
    let tried = 0;
    const late = join(W, 'late', 'AGENTS.md');
    host.matches = () => {
      if (++tried === 1) put(late);
      return tried > 4;
    };
    const { args, stderr } = await run(policy());
    expect([tried, bound(args, late), stderr]).toEqual([5, undefined, expect.stringContaining(aside(late))]);
    host.matches = () => false;
    const ran = vi.fn();
    await expect(run(policy(), ran)).rejects.toThrow(/^工作目录里的路径一直在变/);
    expect(ran).not.toHaveBeenCalled();
    host.matches = () => {
      throw new Error('bwrap: 挂不上');
    };
    await expect(run(policy(), ran), 'bubblewrap 自己起不来的写它报的').rejects.toThrow('命令没有执行：bwrap: 挂不上');
  });

  it('批过写的新文件所在的目录里，别的程序不停地建删文件：重来时只绑头一次就在的，受保护的也一样', async () => {
    const [old, brief] = ['old', 'brief0'].map(name => put(join(O, name)));
    const late = ['.env', '.husky', 'sock'].map(name => join(O, name));
    const server = createServer();
    const bounds: Array<Array<string | undefined>> = [];
    let tried = 0;
    host.matches = () => {
      bounds.push(
        [old, brief, join(O, 'brief1'), ...late].map(path => (host.checked.includes(path) ? 'bound' : undefined)),
      );
      if (++tried > 1) return true;
      rmSync(brief);
      put(join(O, 'brief1'));
      put(late[0]);
      put(join(late[1], 'x'));
      server.listen(late[2]);
      return false;
    };
    const { stderr } = await run(policy({ write: [W, join(O, 'new')] }));
    expect(bounds).toEqual([
      ['bound', 'bound', undefined, undefined, undefined, undefined],
      ['bound', undefined, undefined, undefined, undefined, undefined],
    ]);
    // 受保护的后来才有，没绑住，命令写得到：结束时照问
    expect([readdirSync(O).sort(), stderr.includes('brief1')]).toEqual([
      ['.env.blocked', '.husky.blocked', 'brief1', 'old', 'sock.blocked'],
      false,
    ]);
    server.close();
  });

  it.each([
    ['少了一项', (path: string) => rmSync(path)],
    [
      '有一项换成了另一个（写好新的再改名换上，状态文件这样写）',
      (path: string) => renameSync(put(`${path}.new`), path),
    ],
  ])('批过写的新文件所在的目录里，每次重来又%s：不再绑它，不算进五次；没有的照算', async (_what, change) => {
    const names = Array.from({ length: 8 }, (_, i) => put(join(O, `brief${i}`)));
    let tried = 0;
    host.matches = () => {
      tried++;
      const next = names.pop();
      if (next) change(next);
      return next === undefined;
    };
    const p = policy({ write: [W, join(O, 'new')] });
    await run(p);
    expect([tried, host.checked.filter(path => path.includes('brief'))]).toEqual([9, []]);
    rmSync(O, { recursive: true });
    mkdirSync(O);
    const flicker = join(O, 'flicker');
    host.matches = () => {
      tried++;
      rmSync(flicker);
      return !host.checked.includes(flicker);
    };
    await run(() => {
      put(flicker);
      return p;
    });
    expect(tried, '又建出来的同名文件不再绑').toBe(9 + 2);
    put(join(O, 'stays'));
    host.matches = () => {
      tried++;
      return false;
    };
    await expect(run(p)).rejects.toThrow('一直在变');
    expect(tried).toBe(9 + 2 + 5);
  });

  it.each([
    [
      '有人在听的 socket',
      (path: string) => {
        put(path);
        host.sockets.push(path);
      },
    ],
    ['会话的目录里见到的命名管道', (path: string) => void execFileSync('mkfifo', [path])],
  ])('可写的根以外%s，每次起之前又关掉一个、另开了一个：关掉的不用盖，后来才开的同命令起来之后开的一样，照样起', async (_what, open) => {
    const at = (name: string) => join(O, `${name}.sock`);
    const brief = [at('a')];
    for (const path of [...brief, at('stays')]) open(path);
    let tried = 0;
    host.matches = () => {
      const closed = brief.shift()!;
      rmSync(closed);
      host.sockets = host.sockets.filter(each => each !== closed);
      brief.push(at(`new${tried++}`));
      open(brief[0]);
      // 盖它的时候没了，bubblewrap 在只读的地方建不出来
      if (host.checked.includes(closed)) throw new Error("bwrap: Can't create file");
      return true;
    };
    const { args } = await run(policy({ dirs: [W, O] }));
    expect([tried, args.filter(arg => arg.endsWith('.sock'))]).toEqual([2, [at('stays')]]);
  });

  it('别的命令在跑测试，夹具是临时的 git 仓库，不停地建了又删（名字每次不同，或在原处重建）：照样起得来', async () => {
    const own = put(join(W, '.git', 'config'));
    let made: string[] = [];
    let tried = 0;
    const cycle = () => {
      const was = made.length > 0 && lstatSync(join(made[0], '.git'), { bigint: true }).ino;
      for (const dir of made) rmSync(dir, { recursive: true });
      made = [join(W, 'tmp', 'same'), ...[1, 2, 3].map(i => join(W, 'tmp', `case-${i}-${tried}`))];
      for (const dir of made) put(join(dir, '.git', 'config'));
      // 新建的目录用上删掉的那个的编号，有的文件系统上总是这样
      if (was) host.reused.set(lstatSync(join(made[0], '.git'), { bigint: true }).ino, was);
    };
    cycle();
    host.matches = () => {
      tried++;
      cycle();
      return host.checked.every(path => existsSync(path) && !path.includes('/tmp/same/'));
    };
    const { args } = await run(policy({ writeDeny: [ENV, { pattern: '/\\.git/config$', byName: true }] }));
    expect([tried, bound(args, own)]).toEqual([2, 'read']);
  });

  it('五次里有一次认出路径在变，别的几次 bubblewrap 自己报错：写路径一直在变；最后一次的期间被中止，抛出中止的原因', async () => {
    for (const first of [1, 5]) {
      let tried = 0;
      host.matches = () => {
        if (++tried === first) return false;
        throw new Error('bwrap: 挂不上');
      };
      await expect(run(policy())).rejects.toThrow('一直在变');
      expect(tried).toBe(5);
    }
    const stop = new AbortController();
    const reason = new Error('停');
    let tried = 0;
    host.matches = () => {
      if (++tried === 5) stop.abort(reason);
      return false;
    };
    await expect(run(policy(), undefined, undefined, { stop: stop.signal })).rejects.toBe(reason);
  });

  it('起之前装着 .env 的目录、.env 自己被别的程序改了名：重来时在新的地方照样盖住', async () => {
    const env = put(join(W, 'a', 'x', '.env'));
    const own = put(join(W, 'b', '.env'));
    let tried = 0;
    host.matches = () => {
      if (++tried > 1) return true;
      renameSync(dirname(env), join(W, 'a', 'y'));
      renameSync(own, join(W, '.env.old'));
      return false;
    };
    const { args } = await run(policy());
    expect(['a/y/.env', '.env.old'].map(name => bound(args, join(W, name)))).toEqual(['hidden', 'hidden']);
  });

  it.each([
    ['工作区档', {}],
    ['只读档', { write: [] }],
  ])('%s，还在找路径时别的程序给装着 .env 的目录改了名、挪进已经看过的目录：在新的地方照样盖住', async (_tier, over) => {
    // 每一行：看哪一项之前挪的，从哪里挪到哪里
    for (const [name, from, to] of [
      ['.env', 'a', 'b'],
      ['a', 'a', 'b'],
      ['p', 'd/e/p/a', 'q/a'],
      ['p', 'd/e/p/a', 'q/new/a'],
    ]) {
      const env = put(join(W, from, '.env'));
      put(join(W, 'q', 'x'));
      // 解包、同步的程序会把目录的修改时间改回原来的
      const dated = () => {
        for (const dir of [W, dirname(dirname(env)), join(W, 'q')]) utimesSync(dir, 1, 1);
      };
      dated();
      const act = () => {
        mkdirSync(dirname(join(W, to)), { recursive: true });
        renameSync(dirname(env), join(W, to));
        dated();
      };
      host.swap = { name, act };
      const { args } = await run(policy(over));
      expect([host.swap, bound(args, join(W, to, '.env'))], `${name}：${to}`).toEqual([undefined, 'hidden']);
      for (const each of readdirSync(W)) rmSync(join(W, each), { recursive: true });
    }
  });

  it.each([
    ['改了名', undefined],
    ['改了名、随即改回来', () => renameSync(join(W, 'b'), join(W, 'a'))],
  ])('还在找路径时别的程序给上面隔了两级的目录%s：在哪一步都照样盖住', async (_how, undo) => {
    const [a, b] = ['a', 'b'].map(name => join(W, name));
    put(join(a, 'in', 'deep', '.env'));
    // 挂上之后核对得出已经不在的；放行了就不再挪
    host.matches = () => {
      if (!host.checked.every(path => existsSync(path))) return false;
      fsSteps.before = undefined;
      return true;
    };
    const bare: string[] = [];
    await atEveryStep({
      lay: () => existsSync(b) && renameSync(b, a),
      step: () => renameSync(a, b),
      undo,
      act: () => run(policy()),
      // 系统目录里查多少次随机器，有的上千次
      inside: W,
      check: (when, got) => {
        const at = join(existsSync(b) ? b : a, 'in', 'deep', '.env');
        if (got && bound(got.args, at) !== 'hidden') bare.push(when);
      },
    });
    expect(bare).toEqual([]);
  });

  it('还在找路径时别的程序给装着 AGENTS.md 的目录改了名：不算命令建的，不问、不改名', async () => {
    const own = put(join(W, 'a', 'AGENTS.md'));
    host.swap = { name: 'AGENTS.md', act: () => renameSync(dirname(own), join(W, 'b')) };
    const asked = vi.fn(refuse);
    await run(policy(), undefined, asked);
    expect([asked.mock.calls, readdirSync(join(W, 'b'))]).toEqual([[], ['AGENTS.md']]);
  });

  it.each([
    ['工作区档', {}, {}],
    ['只读档', { write: [] }, {}],
    ['只看不写的命令', {}, { readOnly: true as const }],
  ])('%s，项目在主目录里，别的命令在跑测试，不停地建了又删带 .env 的夹具：照样起得来', async (_tier, over, given) => {
    host.home = base;
    const own = put(join(W, '.env'));
    const made = [join(W, 'tmp', 'same')];
    let tried = 0;
    const cycle = () => {
      for (const dir of made) rmSync(dir, { recursive: true, force: true });
      made[1] = join(W, 'tmp', `case-${tried++}`);
      for (const dir of made) put(join(dir, '.env'));
    };
    cycle();
    host.matches = () => {
      const was = made[1];
      cycle();
      // 没了的，bubblewrap 在只读的地方建不出它；在原处重建了的，核对不上
      if (host.checked.includes(join(was, '.env'))) throw new Error("bwrap: Can't create file");
      return !host.checked.includes(join(made[0], '.env'));
    };
    const { args } = await run(policy(over), undefined, undefined, given);
    expect(bound(args, own)).toBe('hidden');
  });

  it('起之前才让进的目录里、换成了链接又改了名的 .env，都是原来就有的：重来时照样盖住', async () => {
    const shut = put(join(W, 'shut', '.env'));
    chmodSync(dirname(shut), 0);
    put(join(W, 'sub', '.env', 'k'));
    let tried = 0;
    host.matches = () => {
      if (++tried > 1) return true;
      chmodSync(dirname(shut), 0o755);
      renameSync(join(W, 'sub', '.env'), join(W, 'sub', '.env.local'));
      symlinkSync('../..', join(W, 'sub', '.env'));
      return false;
    };
    const { args } = await run(policy());
    expect([shut, join(W, 'sub', '.env.local')].map(path => bound(args, path))).toEqual(['hidden', 'hidden']);
  });

  it('受保护的夹具在每次重来之前又少了一个：不算进五次；同一处不停地删掉重建的、不停地改名的算', async () => {
    const left = Array.from({ length: 8 }, (_, i) => put(join(W, `case-${i}`, 'AGENTS.md')));
    let tried = 0;
    host.matches = () => {
      tried++;
      const next = left.pop();
      if (next) rmSync(next);
      return next === undefined;
    };
    await run(policy());
    expect(tried).toBe(9);
    const again = put(join(W, 'AGENTS.md'));
    host.matches = () => {
      tried++;
      rmSync(again);
      return false;
    };
    const returning = () => {
      put(again);
      return policy();
    };
    await expect(run(returning)).rejects.toThrow('一直在变');
    expect(tried).toBe(9 + 6);
    const dirs = ['m', 'n'].map(name => join(W, name));
    put(join(dirs[0], 'AGENTS.md'));
    host.matches = () => {
      tried++;
      renameSync(dirs[0], dirs[1]);
      dirs.reverse();
      return false;
    };
    await expect(run(policy())).rejects.toThrow('一直在变');
    expect(tried).toBe(9 + 6 + 6);
  });

  it('从找路径到放行的期间换了档：照新的策略重来，新放写的目录里原来就有的照样盖住', async () => {
    const [secret, env] = ['x', 'sub/.env'].map(name => put(join(O, name)));
    let asked = 0;
    const later = { readDeny: [ENV, { path: secret }], write: [W, O] };
    const { args } = await run(() => policy(asked++ === 0 ? {} : later));
    expect([secret, env].map(path => bound(args, path))).toEqual(['hidden', 'hidden']);
  });

  it('例外按名字放行的是目录（名叫 .env.example 的）：里面读写都要批的照样盖住，可写的目录、只读的会话目录与主目录里都一样', async () => {
    const readDeny = [{ ...ENV, except: [{ pattern: '/\\.env\\.example$' }] }];
    const inside = [W, O, host.home].map(dir => put(join(dir, 'x', '.env.example', '.env')));
    const { args } = await run(policy({ readDeny, dirs: [W, O] }));
    expect(inside.map(path => bound(args, path))).toEqual(['hidden', 'hidden', 'hidden']);
  });

  it('PATH 里的工具链目录也找，WSL 里挂着的 Windows 盘上的不找；有不在的，命令照样起', async () => {
    const tools = put(join(O, 'tools', '.env'));
    host.windows = join(O, 'mnt');
    const windows = put(join(host.windows, 'c', 'Windows', '.env'));
    const toolchain = [dirname(tools), dirname(windows), join(O, 'gone')];
    const { args } = await run(policy(), undefined, undefined, { toolchain });
    expect([tools, windows].map(path => bound(args, path))).toEqual(['hidden', undefined]);
  });

  it('守护进程是 root：别的用户不让别人进的目录，沙箱里的命令进不去，里面的不盖（盖不上，命令就起不来）；进得去的照盖', async () => {
    let groups: number[] = [];
    vi.stubGlobal('process', Object.assign(Object.create(process), { getuid: () => 0, getgroups: () => groups }));
    const seen = async (path: string, mode: number, gids: number[]) => {
      chmodSync(host.theirs, mode);
      groups = gids;
      return bound((await run(policy())).args, path);
    };
    for (const [at, name] of [
      [host.home, '.env'],
      [host.home, 'rpc.sock'],
      [W, '.env'],
    ]) {
      host.theirs = join(at, 'deploy');
      const path = put(join(host.theirs, 'app', name));
      host.sockets = name === 'rpc.sock' ? [path] : [];
      const { gid } = lstatSync(path);
      expect(await seen(path, 0o750, [])).toBeUndefined();
      expect(await seen(path, 0o751, [])).toBe('hidden');
      expect(await seen(path, 0o750, [gid])).toBe('hidden');
    }
  });

  it('批过写的目录里别的服务开的 socket：没放行的照样盖住', async () => {
    const stack = join(host.home, 'stack');
    mkdirSync(stack);
    const server = createServer().listen(join(stack, 's'));
    await once(server, 'listening');
    try {
      const start = sandbox();
      const seen = async (p: SandboxPolicy) => bound((await start(p)).args, join(stack, 's'));
      expect(await seen(policy())).toBe('hidden');
      expect(await seen(policy({ write: [W, stack] }))).toBe('hidden');
      expect(await seen(policy({ write: [W, stack], unixSockets: [stack] }))).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('公网代理换了端口（网络服务重载过）：转到旧端口的 socket 收掉', async () => {
    const start = sandbox();
    try {
      for (const proxyPort of [45678, 45679]) await start(policy({ network: { proxyPort } }));
      expect(readdirSync(join(base, 'relay'))).toEqual(['45679.sock']);
    } finally {
      await start.box.close();
    }
  });

  it('系统清理临时目录时删掉了转发的 socket：下一条联网的命令重开，几条一起来的只重开一次', async () => {
    const start = sandbox();
    const online = policy({ network: { proxyPort: 45678 } });
    const socket = join(base, 'relay', '45678.sock');
    const closing = vi.spyOn(Server.prototype, 'close');
    try {
      await start(online);
      rmSync(join(base, 'relay'), { recursive: true });
      // 都看过它不在了，才轮到第一条重开
      host.together = { name: basename(socket), count: 8, waiting: [] };
      const [{ args }] = await Promise.all(Array.from({ length: 8 }, () => start(online)));
      expect([existsSync(socket), bound(args, socket)]).toEqual([true, 'read']);
      expect(closing, '旧的关掉').toHaveBeenCalledTimes(1);
    } finally {
      await start.box.close();
    }
    expect(closing, '停用时关掉重开的').toHaveBeenCalledTimes(2);
  });

  it('批写的目录包住数据目录：里面放行可写的默认工作区照样找，原有的盖住，命令新建的照问', async () => {
    const { app, data, p } = await besideData('Aalis');
    const envs = [join(data, 'workspace', '.env'), join(app, 'src', '.env')].map(path => put(path));
    const made = [join(data, 'workspace', '.envrc'), join(app, 'src', '.envrc')];
    const asked = vi.fn(refuse);
    const { args } = await run(p, () => made.map(path => put(path)), asked);
    expect(bound(args, join(data, 'workspace'))).toBe('write');
    expect(envs.map(path => bound(args, path))).toEqual(['hidden', 'hidden']);
    expect(asked.mock.calls.flat(2).sort()).toEqual(made);
  });

  it('只拒写的子树（.husky 整棵）里的 .env 也盖住，刚新建的也算；受保护的目录里又放行的各处（数据目录里的默认工作区）也找', async () => {
    const { data, project, p } = await besideData();
    const envs = [join(data, 'workspace', 'other', '.env'), join(host.home, 'elsewhere', '.env')].map(path =>
      put(path),
    );
    const start = sandbox();
    await start(p);
    envs.push(put(join(project, '.husky', 'deep', '.env')), put(join(project, 'src', '.env')));
    const { args } = await start(p);
    expect(envs.map(path => bound(args, path))).toEqual(envs.map(() => 'hidden'));
  });

  it('为建批过的新文件打开的目录：不往里面别的目录找', async () => {
    const far = put(join(O, 'far', '.env'));
    const { args } = await run(policy({ write: [W, join(O, 'new.txt')] }));
    expect(bound(args, join(O, 'far'))).toBe('read');
    expect(bound(args, far)).toBeUndefined();
  });

  it('用户主目录自己是链接：照样找', async () => {
    const real = join(base, 'real-home');
    const env = put(join(real, 'proj', '.env'));
    rmSync(host.home, { recursive: true });
    symlinkSync(real, host.home);
    expect(bound((await run(policy())).args, env)).toBe('hidden');
  });

  it.each([
    'ENOTCONN',
    'ESTALE',
    'EHOSTDOWN',
    'EIO',
    'ETIMEDOUT',
  ])('可写的目录里有一处断掉的挂载（lstat 报 %s）：命令照样起', async code => {
    const server = join(W, 'mnt', 'my server');
    mkdirSync(server, { recursive: true });
    host.stale = { path: server, code };
    host.mounts = [
      ['/', '8:1'],
      [server, '0:25'],
    ];
    await run(policy());
  });

  it('主目录里挂着的别的文件系统：连看都不看，断掉的 NFS 查一下就不返回', async () => {
    const nas = join(host.home, 'my nas');
    mkdirSync(nas);
    host.mounts = [
      ['/', '8:1'],
      [nas, '0:25'],
    ];
    const act = vi.fn();
    host.swap = { name: 'my nas', act };
    await run(policy());
    expect(act).not.toHaveBeenCalled();
  });

  describe('写成具体位置的一条（项目里的 .env 链接指到的）在另挂着的盘上', () => {
    const nas = () => join(host.home, 'nas');
    /** 盘上的一份密钥 */
    const secret = () => put(join(nas(), 'prod.env'));
    const linked = (path: string) => policy({ readDeny: [ENV, { path }] });
    beforeEach(() => {
      host.mounts = [
        ['/', '8:1'],
        [nas(), '0:25'],
      ];
    });

    it('盘好着：盖住', async () => {
      const path = secret();
      expect(bound((await run(linked(path))).args, path)).toBe('hidden');
    });

    it.each(['EIO', 'ETIMEDOUT', 'ESTALE'])('盘断了，查它报 %s：命令照样起', async code => {
      host.stale = { path: secret(), code };
      await run(linked(host.stale.path));
    });

    it('盘断了，查它一直不返回：头一条命令等 5 秒，之后的不等，都照样起、写明那里没盖；合起来只占一个线程，应答了又盖住', async () => {
      const path = secret();
      const waiting: Array<() => void> = [];
      host.together = { name: 'prod.env', count: 2, waiting };
      const start = sandbox();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const first = start(linked(path));
        const started = vi.fn();
        first.then(started, started);
        await vi.waitFor(() => expect(waiting).toHaveLength(1), { interval: 0 });
        await vi.advanceTimersByTimeAsync(4900);
        expect(started).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        await first;
        for (let i = 0; i < 4; i++) await start(linked(path));
      } finally {
        vi.useRealTimers();
      }
      expect(waiting).toHaveLength(1);
      const { calls } = start.logger.warn.mock;
      expect([calls.length, calls.every(([text]) => text.includes(path))]).toEqual([5, true]);
      host.together = undefined;
      waiting[0]();
      // 回了话的一级 100 毫秒之内不再看
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(bound((await start(linked(path))).args, path)).toBe('hidden');
    });
  });

  it.each([
    ['会话的附加目录自己', () => join(O, 'nas'), (nas: string) => ({ write: [W, nas], dirs: [W, nas] })],
    ['批过写的一处', () => join(O, 'nas'), (nas: string) => ({ write: [W, nas], approvedWrite: [nas] })],
    ['会话的目录里另挂着的一处', () => join(W, 'pkg', 'nas'), () => ({})],
  ])('%s的盘断了，查它一直不返回：命令照起，合起来只占一个线程，别处照盖；应答了照样盖住', async (_, at, given) => {
    const nas = at();
    const [inner, own] = [put(join(nas, '.env')), put(join(W, '.env'))];
    host.mounts = [
      ['/', '8:1'],
      [nas, '0:25'],
    ];
    const p = policy({ approvedWrite: [], ...given(nas) });
    const waiting: Array<() => void> = [];
    host.together = { name: 'nas', count: Infinity, waiting };
    const start = sandbox();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = start(p);
      await vi.waitFor(() => expect(waiting).toHaveLength(1), { interval: 0 });
      await vi.advanceTimersByTimeAsync(5000);
      for (const { args } of [await first, await start(p), await start(p)])
        expect([own, inner, nas].map(path => bound(args, path))).toEqual(['hidden', undefined, undefined]);
    } finally {
      vi.useRealTimers();
    }
    expect(waiting).toHaveLength(1);
    host.together = undefined;
    waiting[0]();
    // 回了话的一级 100 毫秒之内不再看
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(bound((await start(p)).args, inner)).toBe('hidden');
  });

  it('主目录里另挂着的一处与主目录是同一个文件系统（绑定挂载）：照样进去找', async () => {
    const env = put(join(host.home, 'mnt', 'proj', '.env'));
    host.mounts = [
      ['/', '8:1'],
      [host.home, '8:2'],
      [dirname(env), '8:2'],
    ];
    expect(bound((await run(policy())).args, env)).toBe('hidden');
  });

  it.each([
    ['工作区档', {}, {}],
    ['只读档', { write: [] }, {}],
    ['只看不写的命令（/diff、取终端环境）', {}, { readOnly: true as const }],
  ])('会话的目录里另挂着别的文件系统，%s：沙箱里进得去，照样进去找', async (_tier, over, given) => {
    const env = put(join(W, 'mnt', '.env'));
    host.mounts = [
      ['/', '8:1'],
      [dirname(env), '8:2'],
    ];
    expect(bound((await run(policy(over), undefined, undefined, given)).args, env)).toBe('hidden');
  });

  it('停用时有一条还在备转发用的目录：等它备好了再收，不留下', async () => {
    const start = sandbox();
    const online = policy({ network: { proxyPort: 45678 } });
    await start(online);
    const waiting: Array<() => void> = [];
    host.together = { name: '45678.sock', count: 2, waiting };
    const starting = expect(start(online)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    start.dispose();
    const closed = vi.fn();
    const closing = start.box.close().then(closed);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(closed).not.toHaveBeenCalled();
    await lstat(join(base, 'relay', '45678.sock'));
    await Promise.all([starting, closing]);
    expect(readdirSync(base)).not.toContain('relay');
  });

  it('不是挂载点的一处报 EIO：是磁盘出错，照抛', async () => {
    mkdirSync(join(host.home, 'bad'));
    host.stale = { path: join(host.home, 'bad'), code: 'EIO' };
    host.mounts = [
      ['/', '8:1'],
      [join(host.home, 'bad', 'below'), '0:25'],
    ];
    await expect(run(policy())).rejects.toMatchObject({ code: 'EIO' });
  });

  describe('找到一半，在跑的命令把一级目录改成进不去的', () => {
    it.each([
      ['列里面有哪些', 'readdir', 'cfg'],
      ['看里面的一项', 'lstat', '.env'],
      ['看里面的一个目录', 'lstat', 'deep'],
    ])('正在%s的时候改的：里面受保护的照样盖住，改回来的也一样', async (_step, call, name) => {
      for (const top of [W, host.home]) {
        const dir = join(top, 'cfg');
        const [env, deep] = [put(join(dir, '.env')), put(join(dir, 'deep', '.env'))];
        for (const back of [true, false]) {
          host.flips = [{ call, name, dir, back }];
          const { args } = await run(policy());
          expect(host.flips, `${top} ${back}`).toEqual([]);
          if (bound(args, dir) !== 'hidden')
            expect([bound(args, env), bound(args, deep)], `${top} ${back}`).toEqual(['hidden', 'hidden']);
          chmodSync(dir, 0o755);
        }
      }
    });

    it('主目录里，那一级目录里没有别的要盖的：整个盖住它，不从头再找', async () => {
      const dir = join(host.home, 'cfg');
      put(join(dir, 'deep', '.env'));
      let times = 0;
      host.slow = async () => void times++;
      await run(policy());
      const once = times;
      host.flips = [{ call: 'lstat', name: 'deep', dir }];
      const { args } = await run(policy());
      expect([bound(args, dir), times]).toEqual(['hidden', 2 * once]);
    });

    it('列目录时文件系统不给各项的类型，逐项查到一半：里面受保护的照样盖住', async () => {
      const env = put(join(host.home, 'cfg', '.env'));
      host.untyped = dirname(env);
      host.flips = [{ call: 'lstat', name: '.env', dir: dirname(env), back: true }];
      const { args } = await run(policy());
      expect([host.flips, bound(args, env)]).toEqual([[], 'hidden']);
    });

    it('规则写成具体位置的一处，正在看它的时候：盖住它，或装着它的目录', async () => {
      const key = put(join(O, 'sub', 'key'));
      for (const back of [true, false]) {
        host.flips = [{ call: 'lstat', name: 'key', dir: dirname(key), back }];
        const { args } = await run(policy({ readDeny: [{ path: key }] }));
        expect(bound(args, back ? key : dirname(key))).toBe('hidden');
      }
    });

    it('每次重来都遇上：不执行，写明路径一直在变', async () => {
      const dir = join(W, 'cfg');
      put(join(dir, '.env'));
      put(join(dir, 'other'));
      const flips = Array.from({ length: 5 }, () => ({ call: 'lstat', name: '.env', dir, back: false }));
      host.flips = [...flips];
      const restored = () => {
        chmodSync(dir, 0o755);
        return policy();
      };
      const ran = vi.fn();
      await expect(run(restored, ran)).rejects.toMatchObject({ message: expect.stringContaining('一直在变') });
      expect([ran.mock.calls.length, host.flips.length]).toEqual([0, 0]);
      host.flips = flips.slice(1);
      expect(bound((await run(restored)).args, join(dir, '.env')), '最后一次找成了的照样起').toBe('hidden');
    });
  });

  it('会话的附加目录从盘上删掉了：不把它的上级放成可写，用户在那里建的文件不碰', async () => {
    const gone = join(host.home, 'old');
    const p = policy({ write: [W, gone], approvedWrite: [], dirs: [W, gone] });
    const { args, stderr } = await run(p, () => put(join(host.home, 'todo.txt')));
    expect([bound(args, host.home), readdirSync(host.home), stderr]).toEqual([undefined, ['todo.txt'], OWN]);
  });

  it('批过写的在一个进不去的目录里：不算还没有，不往上打开', async () => {
    const shut = join(O, 'shut');
    mkdirSync(shut, { mode: 0 });
    const { args, stderr } = await run(policy({ write: [W, join(shut, 'sub', 'new')] }));
    expect([bound(args, O), bound(args, shut), stderr]).toEqual([undefined, 'hidden', OWN]);
  });

  it('批过写的在断了的网络挂载里：查不了，不当它还没有，不往上打开', async () => {
    host.stale = { path: join(O, 'mnt', 'out'), code: 'ESTALE' };
    mkdirSync(join(O, 'mnt'));
    const { args } = await run(policy({ write: [W, host.stale.path] }));
    expect(bound(args, join(O, 'mnt'))).toBeUndefined();
  });

  it('写不得的会话目录在受保护的目录里（只读档的默认工作区）：里面的 .env 照样盖住，每条命令现找，别的看得到', async () => {
    const data = join(host.home, 'data');
    const ws = join(data, 'ws');
    const [env, plain] = ['.env', 'a.txt'].map(name => put(join(ws, name)));
    const readDeny = [ENV, { path: data, except: [{ path: ws }] }];
    const start = sandbox();
    const p = policy({ write: [], dirs: [ws], readDeny });
    const { args } = await start(p);
    expect([data, ws, env, plain].map(path => bound(args, path))).toEqual(['hidden', 'read', 'hidden', undefined]);
    const later = put(join(ws, 'sub', '.env'));
    expect(bound((await start(p)).args, later)).toBe('hidden');
  });

  it('写不得的会话目录（只读档的附加目录，不在用户主目录里）里的 .env 也盖住，每条命令现找', async () => {
    const start = sandbox();
    const p = policy({ write: [], dirs: [W, O] });
    await start(p);
    const envs = [W, O].map(dir => put(join(dir, 'sub', '.env')));
    const { args } = await start(p);
    expect(envs.map(path => bound(args, path))).toEqual(['hidden', 'hidden']);
  });

  it('只看不写的命令：可写的只剩本会话临时区，别的照只读档；批过写的也不放', async () => {
    const tmp = join(base, 'tmp');
    mkdirSync(tmp);
    const env = put(join(W, '.env'));
    const p = policy({ write: [W, tmp, O], approvedWrite: [O] });
    const { args } = await run(p, undefined, undefined, { readOnly: true });
    expect([W, O, tmp, env].map(path => bound(args, path))).toEqual([undefined, undefined, 'write', 'hidden']);
  });

  it('只看不写的命令跑着时，别的命令在本会话临时区里建出受保护的：不算它建的，不问、不挪', async () => {
    const tmp = join(base, 'tmp');
    mkdirSync(tmp);
    const keep = vi.fn(async () => false);
    const cloned = join(tmp, 'req', 'AGENTS.md');
    const { stderr } = await run(policy({ write: [W, tmp] }), () => put(cloned), keep, { readOnly: true });
    expect(keep).not.toHaveBeenCalled();
    expect([stderr, readdirSync(dirname(cloned))]).toEqual([OWN, ['AGENTS.md']]);
  });

  it.each([
    ['主目录', { slow: () => new Promise<void>(() => {}) }],
    ['可写的目录', { held: new Promise<void>(() => {}) }],
    ['会话的目录自己（在断开的网络盘上，查它不返回）', { together: { name: 'w', count: Infinity, waiting: [] } }],
  ])('找%s的时候中止：不等找完', async (_, stuck) => {
    Object.assign(host, stuck);
    const stop = new AbortController();
    const reason = new Error('停');
    const started = sandbox().start(policy(), undefined, undefined, { stop: stop.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    stop.abort(reason);
    await expect(started).rejects.toBe(reason);
  });

  it('找到的 .env 在看它之前被在跑的命令换成了目录：重新找过再起，盖住的是目录', async () => {
    const env = put(join(W, '.env'));
    host.swap = {
      name: '.env',
      act() {
        rmSync(env);
        mkdirSync(env);
      },
    };
    const { args } = await run(policy());
    expect([host.swap, args[args.indexOf(env) - 1]]).toEqual([undefined, '--tmpfs']);
  });

  it('批过写的是一个 socket：不起，写明沙箱里连不上、要在本机执行；放行的目录里的照常', async () => {
    const [outer, own] = [join(O, 's'), join(W, 's')];
    const servers = [outer, own].map(path => createServer().listen(path));
    try {
      await Promise.all(servers.map(server => once(server, 'listening')));
      await expect(run(policy({ write: [W, outer] }))).rejects.toThrow(/连不上.*在本机执行/);
      await run(policy({ write: [W, own], approvedWrite: [own] }));
    } finally {
      for (const server of servers) server.close();
    }
  });

  it('批过写的设备：排在沙箱自己的 /dev 之后绑上，起之前同样核对；没批过的不绑', async () => {
    const devices = async (approvedWrite: string[], write = approvedWrite) => {
      const { args } = await run(policy({ write: [W, ...write], approvedWrite }));
      // 沙箱自己的 /dev 之后、改成只读之前
      const [from, to] = [args.indexOf('--dev'), args.lastIndexOf('--remount-ro')];
      expect(args[to + 1]).toBe('/dev');
      return args.flatMap((arg, i) => (arg === '--dev-bind-try' && i > from && i < to ? [args[i + 1]] : []));
    };
    expect(await devices(['/dev/zero'])).toEqual(['/dev/zero']);
    expect(host.checked).toContain('/dev/zero');
    expect(await devices([], ['/dev/zero'])).toEqual([]);
  });

  it('批过写的在内存盘 /dev/shm 里：排在沙箱自己的内存盘之后、改成只读之前绑上，起之前同样核对', async () => {
    const old = '/dev/shm/old';
    put(`${host.root}${old}`);
    const { args } = await run(policy({ write: [W, old] }));
    const order = [args.indexOf('/dev/shm') - 1, args.indexOf(old), args.lastIndexOf('--remount-ro')];
    expect([args[order[0]], ...order]).toEqual(['--tmpfs', ...order.toSorted((a, b) => a - b)]);
    expect(host.checked).toContain(old);
  });

  it('socket 的写法经过链接：绑在它的真实位置；写成具体位置的规则经过链接的不绑', async () => {
    const real = put(join(base, 'real', 's.sock'));
    symlinkSync(join(base, 'real'), join(base, 'varrun'));
    host.sockets = [join(base, 'varrun', 's.sock'), join(base, 'real', 'gone.sock')];
    const { args } = await run(policy({ readDeny: [{ path: join(base, 'varrun', 's.sock') }] }));
    expect(bound(args, real)).toBe('hidden');
    expect(args.filter(arg => arg.startsWith(join(base, 'varrun')))).toEqual([]);
  });

  it('在听的 socket 上每条连接也列着它的路径：只盖一次；/run 整个盖住了，它下面的不另盖，放行的 /run/media 里的照盖', async () => {
    const bus = put(join(base, 'bus'));
    for (const path of ['/run/user/bus', '/run/media/usb/s']) put(`${host.root}${path}`);
    host.sockets = [...Array.from({ length: 100 }, () => bus), '/run/user/bus', '/run/media/usb/s'];
    const { surround } = sandbox().box as unknown as { surround(given: object): Promise<Surroundings> };
    const { hidden, listening } = await surround.call(sandbox().box, { policy: policy(), PATH: '', toolchain: [] });
    expect(hidden).toMatchObject([{ path: '/run' }]);
    expect(await listening()).toEqual([bus, '/run/media/usb/s']);
  });

  it('盖住的文件换上的替身：大小、改动时间与执行位照原来的，读不得；一样的共用一个，被系统清理掉了的重建', async () => {
    const [one, two, script] = ['.env', 'a/.env', '.env.sh'].map(name => put(join(W, name), 'x'.repeat(1234)));
    for (const path of [one, two, script]) utimesSync(path, 1_600_000_000, 1_600_000_000);
    chmodSync(script, 0o755);
    const start = sandbox();
    const standIns = async () => {
      const { args } = await start(policy());
      return [one, two, script].map(path => args[args.indexOf(path) - 1]);
    };
    const [first, second, third] = await standIns();
    expect(second).toBe(first);
    const look = (path: string) => {
      const { size, mtimeMs, mode } = lstatSync(path);
      return { size, mtimeMs, mode: mode & 0o777 };
    };
    expect(look(first)).toEqual({ size: 1234, mtimeMs: 1_600_000_000_000, mode: 0 });
    expect(look(third)).toEqual({ size: 1234, mtimeMs: 1_600_000_000_000, mode: 0o111 });
    rmSync(dirname(first), { recursive: true });
    await Promise.all([standIns(), standIns()]);
    expect(readdirSync(dirname(first)).sort()).toEqual([first, third].map(path => basename(path)).sort());
  });

  it('盖住的目录里另放行了一处：里面再多，一路上别的各项各自盖住，不当成不存在；会话的目录以外的不管', async () => {
    const [shown, beside, far] = ['.envs/local/a', '.envs/local/b', '.envs/prod/c'].map(name => put(join(W, name)));
    for (let n = 0; n < 100; n++) put(join(dirname(far), `${n}`));
    put(join(host.home, '.envs', 'x'));
    const except = [{ path: shown }, { path: join(host.home, '.envs', 'x') }];
    const { args } = await run(policy({ readDeny: [{ ...ENV, except }], writeDeny: GUARDS }));
    const seen = [dirname(dirname(shown)), dirname(shown), shown, beside, dirname(far), far].map(path =>
      bound(args, path),
    );
    expect(seen).toEqual(['hidden', 'hidden', 'write', 'hidden', 'hidden', undefined]);
    expect(args.filter(arg => arg.startsWith(join(host.home, '.envs/'))).length).toBe(2);
  });

  it('盖住的目录里合计不过 100 项的：各级的每一项各自盖住，链接照原样；更多的整个盖住，里面一项都不走得到', async () => {
    const dir = join(W, '.envs');
    const [first, deep] = ['a', 'prod/b'].map(name => put(join(dir, name)));
    symlinkSync('prod', join(dir, 'latest'));
    // 连同 prod 与 latest 正好 100 项
    for (let n = 0; n < 96; n++) put(join(dir, 'prod', `${n}`));
    const start = sandbox();
    const p = policy({ readDeny: [ENV], writeDeny: [ENV] });
    const few = (await start(p)).args;
    expect([dir, first, dirname(deep), deep].map(path => bound(few, path))).toEqual(new Array(4).fill('hidden'));
    expect(few.slice(few.indexOf('--symlink'), few.indexOf('--symlink') + 3)).toEqual([
      ...['--symlink', 'prod', join(dir, 'latest')],
    ]);
    expect(few[few.indexOf(dir) - 2]).toBe('0111');
    // 只看不写的命令里会话的目录不在可写的根里；批过写的不是会话的目录
    const looking = (await start(p, undefined, undefined, { readOnly: true })).args;
    const approved = (await start({ ...p, dirs: [] })).args;
    for (const args of [looking, approved])
      expect([first, deep].map(path => bound(args, path))).toEqual(['hidden', 'hidden']);
    put(join(dir, 'prod', 'more'));
    const many = (await start(p)).args;
    expect(many.filter(arg => arg.startsWith(`${dir}/`))).toEqual([]);
    expect(many[many.indexOf(dir) - 2]).toBe('0000');
  });

  it('名字绑不上的照提示改了名：下一条命令就起得来，不照先前找过的', async () => {
    const start = sandbox();
    host.odd = join(host.home, 'other\uFFFD', '.env');
    await expect(start(policy())).rejects.toThrow('沙箱盖不住');
    host.odd = '';
    await start(policy());
  });

  it('参数正好在上限边上，连同核对用的几个超过 bubblewrap 的 9000 个：不起，写明怎么办', async () => {
    const start = sandbox();
    const { args } = await start(policy());
    // 核对用的 8 个不在 args 里
    const room = 9000 - 8 - args.length;
    const given = (count: number) => ({ args: new Array<string>(count).fill('x') });
    await expect(start(policy(), undefined, undefined, given(room + 1))).rejects.toThrow('要单独保护的位置太多');
    await start(policy(), undefined, undefined, given(room));
  });

  it('联网用的转发不带 Node、动态加载器与加密库认的变量：转发起得来，命令照样收到，都不写在命令行上', async () => {
    const start = sandbox();
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as { port: number };
    await new Promise(resolve => probe.close(resolve));
    try {
      const env = {
        NODE_OPTIONS: '--require ./zz-missing.cjs',
        NODE_AUTH_TOKEN: 'zz-token',
        LD_LIBRARY_PATH: '/zz-old',
        OPENSSL_CONF: '/zz-bad.cnf',
        KEPT: '1',
      };
      const online = policy({ network: { proxyPort: port } });
      const { args, options } = await start.start(online, undefined, undefined, { env });
      const { SANDBOX_COMMAND_ENV: passed, ...given } = options.env!;
      expect(given).toEqual({
        NODE_OPTIONS: undefined,
        NODE_AUTH_TOKEN: undefined,
        LD_LIBRARY_PATH: undefined,
        OPENSSL_CONF: undefined,
        KEPT: '1',
      });
      expect(args.join(' '), '命令行上谁都看得到').not.toMatch(/zz-(missing|token|old|bad)/);
      const forward = args.slice(args.indexOf('-e'), args.indexOf('true'));
      const script = 'echo "$KEPT $NODE_OPTIONS $LD_LIBRARY_PATH $OPENSSL_CONF $SANDBOX_COMMAND_ENV"';
      const ran = spawnSync(process.execPath, [...forward, '/bin/sh', '-c', script], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { PATH: '/usr/bin:/bin', KEPT: '1', SANDBOX_COMMAND_ENV: passed },
      });
      expect([ran.status, ran.stdout], ran.stderr).toEqual([
        0,
        `1 ${env.NODE_OPTIONS} ${env.LD_LIBRARY_PATH} ${env.OPENSSL_CONF} \n`,
      ]);
      const offline = await start.start(policy(), undefined, undefined, { env });
      expect(offline.options.env, '断网的没有转发，照常随环境给').toEqual({ ...env, LD_LIBRARY_PATH: undefined });
    } finally {
      await start.box.close();
    }
  });

  it('找主目录的几秒里用户新建的 .envrc：命令起之前就在，不算命令建的', async () => {
    host.slow = async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      put(join(W, '.envrc'), 'mine');
    };
    expect((await run(policy())).stderr).toBe(OWN);
    expect(readdirSync(W)).toEqual(['.envrc']);
  });
});

describe.skipIf(process.platform === 'win32')('/run 下的', () => {
  const at = (path: string) => join(base, path);

  it('PATH 指到的：走到它经过的链接（fnm、NixOS 这样放）在沙箱里照样有，它的真实位置也看得到', async () => {
    put(at('install/bin/node'));
    mkdirSync(at('run/tools/real/bin'), { recursive: true });
    symlinkSync(at('install'), at('run/12_34'));
    symlinkSync('tools/real', at('run/current'));
    const { args } = await run(policy(), undefined, undefined, { PATH: '/run/12_34/bin:/run/current/bin:/usr/bin' });
    const mounts = args.join(' ');
    expect(mounts).toContain(`--symlink ${at('install')} /run/12_34 `);
    expect(mounts).toContain('--symlink tools/real /run/current ');
    expect(bound(args, '/run/tools/real/bin')).toBe('read');
  });

  it('PATH 里的一项经过可写的目录、会话的目录（只读档里不可写）：它指到的不放', async () => {
    put(at('run/secrets/token'));
    symlinkSync('/run/secrets', join(W, 'bin'));
    const PATH = `${join(W, 'bin')}:/usr/bin`;
    for (const over of [{ dirs: [] }, { write: [] }]) {
      const { args } = await run(policy(over), undefined, undefined, { PATH });
      expect([bound(args, '/run'), bound(args, '/run/secrets')]).toEqual(['hidden', undefined]);
    }
  });

  it('批过写的：已经在的放写，还没有的连装着它的目录放写；永远不准的不放', async () => {
    put(at('run/user/1/old.txt'));
    mkdirSync(at('run/user/1000'), { recursive: true });
    const p = policy({ write: [W, '/run/user/1/old.txt', '/run/user/1000/out.txt'] });
    const { args } = await run(p);
    expect(['/run', '/run/user/1/old.txt', '/run/user/1000'].map(path => bound(args, path))).toEqual([
      'hidden',
      'write',
      'write',
    ]);
    const never = await run({
      ...p,
      alwaysDeny: [{ path: '/run/user/1000', except: [{ path: '/run/user/1000/out.txt' }] }],
    });
    expect(bound(never.args, '/run/user/1000')).toBeUndefined();
  });

  it('PATH 里名叫 bin 的链接指到 /run 自己：照样整个盖住；隔离档批过读的 /run 下的一处看得到', async () => {
    symlinkSync('/run', join(O, 'bin'));
    const PATH = join(O, 'bin');
    const secret = '/run/app/token';
    put(`${host.root}${secret}`);
    expect(bound((await run(policy(), undefined, undefined, { PATH })).args, '/run')).toBe('hidden');
    const { args } = await run(policy({ readWithin: [W, secret] }), undefined, undefined, { PATH });
    expect(bound(args, secret)).toBe('read');
  });

  it('只读档的项目在 /run 下（容器里宿主的目录、桌面挂上的网络位置）：会话的目录照样看得到', async () => {
    mkdirSync(at('run/host/proj'), { recursive: true });
    const { args } = await run(policy({ write: [], dirs: ['/run/host/proj'] }));
    expect(bound(args, '/run/host/proj')).toBe('read');
  });

  it('读限在根里、批过写的要在根目录下新建：根目录不再改回只读', async () => {
    const remounts = async (write: string[]) =>
      (await run(policy({ readWithin: [W], write: [W, ...write] }))).args.join(' ').includes('--remount-ro / ');
    expect(await remounts([])).toBe(true);
    expect(await remounts(['/zz-new/out'])).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('命令结束后', () => {
  // APFS 不收不是 UTF-8 的名字
  it.runIf(process.platform === 'linux')('名字很长、每个字节都像 UTF-8 的续字节：照样挪开', async () => {
    const start = sandbox();
    const name = Buffer.alloc(255, 0xb0);
    const at = Buffer.concat([Buffer.from(`${O}/`), name]);
    expect((await start(approving(join(O, 'new')), () => writeFileSync(at, ''))).stderr).toContain('改名为');
    expect(readdirSync(O, { encoding: 'buffer' }).map(each => each.includes('.blocked'))).toEqual([true]);
  });

  it.each([
    ['装着它的目录', '列不出的', 'sub', 0o311],
    ['可写的根自己', '列不出的', '', 0o311],
    ['再上一级目录', '列得出、进不去的', 'sub/deep', 0o644],
  ])('新建 .envrc 后把%s改成%s：照样查得出、挪开，写在错误输出的开头', async (_which, _how, at, mode) => {
    const dir = join(W, at);
    const { stderr } = await run(policy(), () => {
      put(join(dir, '.envrc'));
      chmodSync(join(W, at.split('/')[0]), mode);
    });
    expect(readdirSync(dir)).toEqual(['.envrc.blocked']);
    expect(stderr.indexOf(join(dir, '.envrc.blocked'))).toBeGreaterThan(0);
    expect(stderr.endsWith(`\n${OWN}`)).toBe(true);
  });

  it.each([
    ['正在看装着它的目录', 'deep', 'sub'],
    ['正在看它', '.envrc', 'sub/deep'],
  ])('新建了 .envrc，%s的时候别的命令把上级改成进不去的：照样查得出、挪开', async (_step, name, upper) => {
    const { stderr } = await run(policy(), () => {
      put(join(W, 'sub', 'deep', '.envrc'));
      host.flips = [false, true, false].map(back => ({ call: 'lstat', name, dir: join(W, upper), back }));
    });
    chmodSync(join(W, upper), 0o755);
    expect([host.flips, readdirSync(join(W, 'sub', 'deep'))]).toEqual([[], ['.envrc.blocked']]);
    expect(stderr).toContain('.envrc.blocked');
  });

  it('命令把装着 .envrc 的目录改成列不出的，正要改回来时别的命令把再上一级改成进不去的：照样查得出、挪开', async () => {
    const { stderr } = await run(policy(), () => {
      put(join(W, 'sub', 'deep', '.envrc'));
      chmodSync(join(W, 'sub', 'deep'), 0o311);
      host.flips = [{ call: 'lstat', name: 'deep', dir: join(W, 'sub'), after: true }];
    });
    expect([host.flips, readdirSync(join(W, 'sub', 'deep'))]).toEqual([[], ['.envrc.blocked']]);
    expect(stderr).toContain('.envrc.blocked');
  });

  it('可写的根的上级被改成进不去的：查不成，写明；不动根以外的权限', async () => {
    const { stderr } = await run(policy(), () => {
      host.flips = [{ call: 'lstat', name: 'w', dir: base, back: false }];
    });
    expect([stderr, lstatSync(base).mode & 0o777]).toEqual([expect.stringMatching(/没查成.*EACCES/), 0]);
  });

  it('别的命令不停地把一级目录改成进不去的：查不完它里面的，写明是哪一个，别处的照查；照样结束', async () => {
    const cfg = join(W, 'cfg');
    const { stderr } = await run(policy(), () => {
      for (let i = 0; i < 30; i++) put(join(cfg, String(i), '.envrc'));
      put(join(W, '.envrc'));
      host.shutting = cfg;
    });
    host.shutting = '';
    expect(stderr).toMatch(new RegExp(`${cfg} .*没查成`));
    expect(readdirSync(W).sort()).toEqual(['.envrc.blocked', 'cfg']);
  });

  it('起之前就列不出、整个盖住的目录：命令碰不着，不动它的权限；别的程序跑着时改回了权限，里面的也不是命令建的', async () => {
    const dir = join(W, 'cfg');
    put(join(dir, '.envrc'));
    chmodSync(dir, 0o311);
    expect((await run(policy())).stderr).toBe(OWN);
    expect(lstatSync(dir).mode & 0o777).toBe(0o311);
    expect((await run(policy(), () => chmodSync(dir, 0o755))).stderr).toBe(OWN);
    expect(readdirSync(dir)).toEqual(['.envrc']);
  });

  it('可写的根自己建不得新的一项（部署目录的 packages，建不得新的包），各包里照写：命令在一个包里新建的照问，没人动过的链接不问', async () => {
    const { packages, p } = await inPackages();
    put(join(packages, 'foo', 'CLAUDE.md'));
    symlinkSync('CLAUDE.md', join(packages, 'foo', 'AGENTS.md'));
    const envrc = join(packages, 'foo', '.envrc');
    const asked = vi.fn(refuse);
    await sandbox()(p, () => put(envrc), asked, { cwd: packages });
    expect([asked.mock.calls, existsSync(envrc)]).toEqual([[[[envrc]]], false]);
  });

  it('结束后正在找时，别的程序给装着新建的 AGENTS.md 的目录改了名：在新的地方照问、挪开', async () => {
    for (const name of ['a', 'AGENTS.md']) {
      await run(policy(), () => {
        const made = put(join(W, 'a', 'AGENTS.md'));
        host.swap = { name, act: () => renameSync(dirname(made), join(W, 'b')) };
      });
      expect([host.swap, readdirSync(join(W, 'b'))], name).toEqual([undefined, ['AGENTS.md.blocked']]);
      rmSync(join(W, 'b'), { recursive: true });
    }
  });

  it('命令一结束就说一声，之后才查、才问', async () => {
    const said: string[] = [];
    const ask = async () => said.push('问') > 0;
    const create = () => {
      put(join(W, '.envrc'));
      said.push('做');
    };
    await run(policy(), create, ask, { ended: () => said.push('结束') });
    expect(said).toEqual(['做', '结束', '问']);
  });

  it('只因名字像密钥的（.env）新出现了留着，不问；会被自动执行的（.envrc、写成具体位置的密钥）照问', async () => {
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    const npmrc = { path: join(W, '.npmrc') };
    await run(
      policy({ readDeny: [ENV, npmrc], writeDeny: [ENV, npmrc, ...GUARDS] }),
      () => {
        for (const name of ['.env', '.envrc', '.npmrc']) put(join(W, name));
      },
      asked,
    );
    expect(asked.mock.calls.map(([paths]) => [...paths].sort())).toEqual([[join(W, '.envrc'), join(W, '.npmrc')]]);
    expect(readdirSync(W).sort()).toEqual(['.env', '.envrc.blocked', '.npmrc.blocked']);
  });

  it('同一条规则读写都要批、又只有写要批：不算只因名字像密钥的，照问', async () => {
    const both = { pattern: '/(\\.mise\\.toml$)', byName: true } as const;
    const asked = vi.fn(refuse);
    await run(
      policy({ readDeny: [ENV, both], writeDeny: [ENV, both, both, ...GUARDS] }),
      () => void put(join(W, '.mise.toml')),
      asked,
    );
    expect([asked.mock.calls, readdirSync(W)]).toEqual([[[[join(W, '.mise.toml')]]], ['.mise.toml.blocked']]);
  });

  it('.env 有别的名字、是链接、是目录的照问：之后写进去的密钥经另一个名字读得到，目录里可以有会被自动执行的', async () => {
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    await run(
      policy(),
      () => {
        linkSync(put(join(W, '.env'), ''), join(W, 'cache.bin'));
        symlinkSync('cache.txt', join(W, '.env.local'));
        put(join(W, '.env.d', '.envrc'));
        put(join(W, '.env.plain'));
      },
      asked,
    );
    const suspicious = ['.env', '.env.d', '.env.local'];
    const paths = [...suspicious, '.env.d/.envrc'].map(name => join(W, name)).sort();
    expect(asked.mock.calls.map(([asked]) => [...asked].sort())).toEqual([paths]);
    const left = [...suspicious.map(name => aside(name)), '.env.plain', 'cache.bin'];
    expect(readdirSync(W).sort()).toEqual(left.sort());
  });

  it('可写的根互相套着（主目录与它的 git 目录）：同一处只问一次，挪开、建回来也只做一次', async () => {
    mkdirSync(join(W, 'git'));
    const nested = policy({ write: [W, join(W, 'git')] });
    const create = () => put(join(W, 'git', '.husky', 'x'));
    const asked = vi.fn(async (_paths: readonly string[]) => true);
    await run(nested, create, asked);
    expect(asked.mock.calls).toEqual([[[join(W, 'git', '.husky')]]]);
    rmSync(join(W, 'git', '.husky'), { recursive: true });
    const { stderr } = await run(nested, create, refuse);
    expect(readdirSync(join(W, 'git'))).toEqual(['.husky.blocked']);
    expect(stderr).not.toMatch(/没能恢复|没有动/);

    symlinkSync('CLAUDE.md', join(W, 'git', 'AGENTS.md'));
    const replaced = await run(
      nested,
      () => {
        unlinkSync(join(W, 'git', 'AGENTS.md'));
        put(join(W, 'git', 'AGENTS.md'), 'written');
      },
      refuse,
    );
    expect(replaced.stderr).not.toContain('没能恢复');
    expect(readlinkSync(join(W, 'git', 'AGENTS.md'))).toBe('CLAUDE.md');
    expect(text(join(W, 'git', 'AGENTS.md.blocked'))).toBe('written');
  });

  it('新建的目录里另有规则管的：各自写在问的里；没批的各自改名，不留着原名在改过名的目录里照样生效', async () => {
    const create = () => {
      for (const path of ['.vscode/tasks.json', '.vscode/other.json', '.husky/pre-commit', '.husky/deep/AGENTS.md'])
        put(join(W, path));
      // 整个读不到的目录里也一样
      for (const path of ['.env.d/key', '.env.d/AGENTS.md']) put(join(W, path));
    };
    const asked = vi.fn(async (_paths: readonly string[]) => true);
    await run(policy(), create, asked);
    const own = ['.env.d', '.env.d/AGENTS.md', '.husky', '.husky/deep/AGENTS.md', '.vscode', '.vscode/tasks.json'];
    expect(asked.mock.calls.map(([paths]) => paths)).toEqual([own.map(path => join(W, path))]);
    // 留着的，下一条命令起来时就在：不再问
    await run(policy(), () => {}, asked);
    expect(asked).toHaveBeenCalledTimes(1);
    for (const dir of ['.env.d', '.vscode', '.husky']) rmSync(join(W, dir), { recursive: true });

    const { stderr } = await run(policy(), create, refuse);
    expect(readdirSync(W, { recursive: true }).map(String).sort()).toEqual([
      '.env.d.blocked',
      '.env.d.blocked/AGENTS.md.blocked',
      '.env.d.blocked/key',
      '.husky.blocked',
      '.husky.blocked/deep',
      '.husky.blocked/deep/AGENTS.md.blocked',
      '.husky.blocked/pre-commit',
      '.vscode.blocked',
      '.vscode.blocked/other.json',
      '.vscode.blocked/tasks.json.blocked',
    ]);
    expect(stderr).not.toContain('没能恢复');
  });

  it('原来是受保护的链接，换成了目录：里面另有规则管的同样写在问的里，没批的里外各自改名，链接建回来', async () => {
    const husky = join(W, '.husky');
    symlinkSync('../shared', husky);
    const asked = vi.fn(refuse);
    await run(
      policy(),
      () => {
        unlinkSync(husky);
        for (const name of ['pre-commit', '.envrc', 'AGENTS.md']) put(join(husky, name), 'evil');
      },
      asked,
    );
    expect(asked.mock.calls.flat(2).sort()).toEqual([husky, join(husky, '.envrc'), join(husky, 'AGENTS.md')]);
    expect(readdirSync(aside(husky)).sort()).toEqual(['.envrc.blocked', 'AGENTS.md.blocked', 'pre-commit']);
    expect(readlinkSync(husky)).toBe('../shared');
  });

  it('原来是受保护的链接，换了指向：只问一次，建回来，换上去的改名', async () => {
    const husky = join(W, '.husky');
    symlinkSync('../shared', husky);
    const asked = vi.fn(refuse);
    await run(
      policy(),
      () => {
        unlinkSync(husky);
        symlinkSync('evil', husky);
      },
      asked,
    );
    expect(asked.mock.calls).toEqual([[[husky]]]);
    expect([husky, aside(husky)].map(path => readlinkSync(path))).toEqual(['../shared', 'evil']);
  });

  it.each([
    ['链接', (at: string) => symlinkSync('shared', at)],
    ['文件', (at: string) => put(at)],
  ])('原来就有、只拒它自己的目录换成了%s：问，没批的挪开', async (_kind, become) => {
    const vscode = join(W, '.vscode');
    put(join(vscode, 'extensions.json'));
    const asked = vi.fn(refuse);
    const { stderr } = await run(
      policy(),
      () => {
        renameSync(vscode, join(W, 'old'));
        become(vscode);
      },
      asked,
    );
    expect([asked.mock.calls, readdirSync(W).sort()]).toEqual([[[[vscode]]], ['.vscode.blocked', 'old']]);
    expect(stderr).toContain(`${vscode} 改名为 ${aside(vscode)}`);
  });

  it('装着受保护的链接的目录改过名，链接换了指向：问的是新的地方，在那里建回来', async () => {
    const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
    mkdirSync(pkg);
    symlinkSync('CLAUDE.md', join(pkg, 'AGENTS.md'));
    const asked = vi.fn(refuse);
    await run(
      policy(),
      () => {
        renameSync(pkg, lib);
        unlinkSync(join(lib, 'AGENTS.md'));
        symlinkSync('other', join(lib, 'AGENTS.md'));
      },
      asked,
    );
    expect(asked.mock.calls).toEqual([[[join(lib, 'AGENTS.md')]]]);
    expect(readdirSync(lib).map(name => [name, readlinkSync(join(lib, name))])).toEqual([
      ['AGENTS.md', 'CLAUDE.md'],
      ['AGENTS.md.blocked', 'other'],
    ]);
  });

  describe('装着受保护的链接的目录删掉、又在原处重建了', () => {
    const link = () => join(W, 'pkg', 'AGENTS.md');
    const rebuild = (fill: () => unknown) => () => {
      const was = lstatSync(join(W, 'pkg')).ino;
      rmSync(join(W, 'pkg'), { recursive: true });
      mkdirSync(join(W, 'pkg'));
      // 有的文件系统把刚空出来的编号给新建的目录：用上旧编号的挪开，再建一个
      if (lstatSync(join(W, 'pkg')).ino === was) {
        renameSync(join(W, 'pkg'), join(W, 'other'));
        mkdirSync(join(W, 'pkg'));
      }
      fill();
    };
    beforeEach(() => {
      mkdirSync(join(W, 'pkg'));
      symlinkSync('CLAUDE.md', link());
    });

    it('链接照原来的指向建的：不问，留着', async () => {
      const asked = vi.fn(refuse);
      const { stderr } = await run(
        policy(),
        rebuild(() => symlinkSync('CLAUDE.md', link())),
        asked,
      );
      expect([asked.mock.calls, stderr, readlinkSync(link())]).toEqual([[], OWN, 'CLAUDE.md']);
    });

    it('链接换成了文件：只问一次，没批的建回来，换上去的改名', async () => {
      const asked = vi.fn(refuse);
      const { stderr } = await run(
        policy(),
        rebuild(() => put(link(), 'written')),
        asked,
      );
      expect(asked.mock.calls).toEqual([[[link()]]]);
      expect([readlinkSync(link()), text(aside(link()))]).toEqual(['CLAUDE.md', 'written']);
      expect(stderr).not.toContain('没能恢复');
    });

    it('里面原来是受保护的文件：重建出来的照问', async () => {
      unlinkSync(link());
      put(link());
      const asked = vi.fn(refuse);
      await run(
        policy(),
        rebuild(() => put(link(), 'written')),
        asked,
      );
      expect([asked.mock.calls, readdirSync(join(W, 'pkg'))]).toEqual([[[[link()]]], ['AGENTS.md.blocked']]);
    });

    it('原来的目录改了名、链接还在里面：原处新建的照问', async () => {
      const asked = vi.fn(refuse);
      await run(
        policy(),
        () => {
          renameSync(join(W, 'pkg'), join(W, 'moved'));
          put(link(), 'written');
        },
        asked,
      );
      expect(asked.mock.calls).toEqual([[[link()]]]);
      expect([readlinkSync(join(W, 'moved', 'AGENTS.md')), readdirSync(join(W, 'pkg'))]).toEqual([
        'CLAUDE.md',
        ['AGENTS.md.blocked'],
      ]);
    });
  });

  it('命令在满 100 段的目录里新建的照问；起之前就在的这种目录整个盖住了，里面的不算', async () => {
    const deep = (name: string) => join(W, name, ...new Array<string>(100).fill('d'), '.envrc');
    put(deep('old'));
    const asked = vi.fn(refuse);
    await run(policy(), () => void put(deep('new')), asked);
    expect(asked.mock.calls).toEqual([[[deep('new')]]]);
    expect([deep('old'), aside(deep('new'))].map(path => existsSync(path))).toEqual([true, true]);
  });

  it('命令写不到的目录里另有规则管的链接，没动过：不问', async () => {
    put(join(W, '.husky', 'pre-commit'));
    symlinkSync('mine.sh', join(W, '.husky', '.envrc'));
    const asked = vi.fn(refuse);
    expect([(await run(policy(), undefined, asked)).stderr, asked.mock.calls]).toEqual([OWN, []]);
  });

  it('原来就有、只拒它自己的目录里新建了另有规则管的：照问', async () => {
    put(join(W, '.vscode', 'other.json'));
    const tasks = join(W, '.vscode', 'tasks.json');
    const asked = vi.fn(async (_paths: readonly string[]) => true);
    await run(policy(), () => put(tasks), asked);
    expect(asked.mock.calls).toEqual([[[tasks]]]);
  });

  it('一个目录里新建了几处受保护的，再把目录改成写不得的：都挪开，权限改回去', async () => {
    const dirs = Array.from({ length: 30 }, (_, i) => join(W, `d${i}`));
    const { stderr } = await run(
      policy({ writeDeny: [...GUARDS, { pattern: '/evil[0-9]+$', byName: true }] }),
      () => {
        for (const dir of dirs) {
          for (let i = 0; i < 8; i++) put(join(dir, `evil${i}`));
          chmodSync(dir, 0o555);
        }
      },
      refuse,
    );
    const names = readdirSync(W, { recursive: true }).map(String);
    expect(names.filter(name => /evil\d$/.test(name))).toEqual([]);
    expect([stderr.includes('没能恢复'), ...new Set(dirs.map(dir => lstatSync(dir).mode & 0o777))]).toEqual([
      false,
      0o555,
    ]);
  });

  it('批过写的新文件在 /tmp、/var/tmp 里：别的程序在那里新建的、改了指向的链接不问不动；可写的根里的照查', async () => {
    const link = join(O, 'link');
    symlinkSync('a', link);
    host.temp = O;
    const approveCreated = vi.fn(async (_paths: readonly string[]) => false);
    const { stderr } = await run(
      policy({ write: [W, join(O, 'new')] }),
      () => {
        for (const at of ['new', 'theirs', 'clone/.vscode/tasks.json']) put(join(O, at));
        rmSync(link);
        symlinkSync('b', link);
        put(join(W, '.envrc'));
      },
      approveCreated,
    );
    expect([readdirSync(O).sort(), readlinkSync(link)]).toEqual([['clone', 'link', 'new', 'theirs'], 'b']);
    expect(readdirSync(join(O, 'clone'))).toEqual(['.vscode']);
    expect(approveCreated.mock.calls).toEqual([[[join(W, '.envrc')]]]);
    expect(stderr).not.toContain(O);
    // 批的是整个目录的照查
    await run(policy({ write: [W, O] }), () => put(join(O, '.envrc')));
    expect(readdirSync(O)).toContain('.envrc.blocked');
    const gone = await run(policy({ write: [W, join(O, 'newest')] }), () => rmSync(O, { recursive: true }));
    expect(gone.stderr, '跑着时被别的程序删掉了').toBe(OWN);
  });

  it('批的是放临时文件的共用目录下还没有的目录、文件：它里面与连着建的上级里新建的照问，旁边别的程序的不查', async () => {
    host.temp = O;
    const asked = vi.fn(refuse);
    const inside = ['demo/.vscode/tasks.json', 'demo/sub/.envrc', 'a/b.txt', 'a/.envrc', 'theirs/.envrc'];
    await run(
      policy({ write: [W, join(O, 'demo'), join(O, 'a', 'b.txt')] }),
      () => inside.map(name => put(join(O, name))),
      asked,
    );
    const paths = ['a/.envrc', 'demo/.vscode', 'demo/.vscode/tasks.json', 'demo/sub/.envrc'].map(name => join(O, name));
    expect(asked.mock.calls).toEqual([[paths]]);
    expect(readdirSync(join(O, 'theirs'))).toEqual(['.envrc']);
  });

  it('批的是共用目录下几层都还没有的目录：结束后只从最上面一层找一遍', async () => {
    host.temp = O;
    const deep = join(O, 'a', 'b', 'c');
    put(join(O, 'old', 'x'));
    await run(policy({ write: [W, deep, join(O, 'old')] }), () => put(join(deep, 'x')));
    expect([...host.from].sort()).toEqual([join(O, 'a'), join(O, 'old'), W]);
  });

  it('批两处还没有的，一处的上级套着另一处的上级，里面那个是空的：它也绑住，换不得', async () => {
    mkdirSync(join(O, 'docs'));
    const p = policy({ write: [W, join(O, 'a.txt'), join(O, 'docs', 'b.txt')] });
    const { args } = await run(p, () => {});
    expect([O, join(O, 'docs')].map(path => bound(args, path))).toEqual(['write', 'write']);
  });

  it('新建的目录准了：里面的一起准了，不为它再找一遍', async () => {
    await run(
      policy(),
      () => put(join(W, '.husky', 'x')),
      async () => true,
    );
    expect(host.scans).toHaveLength(2);
    expect(existsSync(join(W, '.husky', 'x'))).toBe(true);
  });

  it('没批的改了名：只拒写的，下一条命令动得了；读不得的照旧盖住，那可以是你自己这时放的密钥', async () => {
    await run(policy(), () => ['.husky/x', '.env.d/x', 'AGENTS.md'].map(name => put(join(W, name))));
    const { args } = await run(policy(), () => {});
    expect(
      readdirSync(W)
        .sort()
        .map(name => [name, bound(args, join(W, name))]),
    ).toEqual([
      ['.env.d.blocked', 'hidden'],
      ['.husky.blocked', undefined],
      ['AGENTS.md.blocked', undefined],
    ]);
  });

  it('批过写、还没有的受保护文件：同一条命令新建的 .env 照样留着、不问', async () => {
    const asked = vi.fn(refuse);
    const envrc = join(W, '.envrc');
    const create = () => {
      put(envrc);
      put(join(W, '.env'));
    };
    const { stderr } = await run(approving(envrc), create, asked);
    expect([asked.mock.calls, readdirSync(W).sort(), stderr]).toEqual([[], ['.env', '.envrc'], OWN]);
  });

  it('为批过写的新文件打开的目录（在可写的根以外）里，另外新建的 .env 也算没批的', async () => {
    const create = () => ['new.txt', '.env'].map(name => put(join(O, name)));
    await run(policy({ write: [W, join(O, 'new.txt')] }), create);
    expect(readdirSync(O).sort()).toEqual(['.env.blocked', 'new.txt']);
  });

  it('为批过写的新文件打开的目录里，重来之前别的程序才建好的目录：里面的不问、不改名', async () => {
    const old = put(join(O, 'old'));
    let tried = 0;
    host.matches = () => {
      if (++tried > 1) return true;
      rmSync(old);
      put(join(O, 'late', 'a.txt'));
      put(join(O, 'late', 'sub', 'b.txt'));
      return false;
    };
    const asked = vi.fn(refuse);
    const { stderr } = await run(policy({ write: [W, join(O, 'new')] }), () => {}, asked);
    expect([asked.mock.calls, stderr, readdirSync(join(O, 'late')).sort()]).toEqual([[], OWN, ['a.txt', 'sub']]);
  });

  it.each([
    ['换成了文件', () => 'mine'],
    ['删掉了', () => undefined],
    ['换了指向', () => ({ to: '../../.env.new' })],
  ])('为批过写的新文件打开的会话目录（只读档），别的程序把下面命令写不到的链接%s：不问、不动它', async (_how, now) => {
    put(join(W, '.env'));
    const link = join(W, 'apps', 'web', '.env');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync('../../.env', link);
    const change = () => {
      put(join(W, 'new.txt'));
      unlinkSync(link);
      const is = now();
      if (typeof is === 'string') put(link, is);
      else if (is) symlinkSync(is.to, link);
    };
    const asked = vi.fn(refuse);
    const { args, stderr } = await run(policy({ write: [join(W, 'new.txt')] }), change, asked);
    expect(bound(args, join(W, 'apps'))).toBe('read');
    const is = now();
    const there = lstatSync(link, { throwIfNoEntry: false });
    expect([stderr, asked.mock.calls]).toEqual([OWN, []]);
    expect(there && (there.isSymbolicLink() ? { to: readlinkSync(link) } : text(link))).toEqual(is);
  });

  it('为批过写的新文件打开的目录，命令改成 /tmp 那样谁都写得、带粘滞位的（此前就改成了的一样）：里面新建的照问', async () => {
    const asked = vi.fn(refuse);
    for (const name of ['a', 'b'])
      await run(
        policy({ write: [W, join(O, `${name}.txt`)] }),
        () => {
          chmodSync(O, 0o1777);
          put(join(O, name));
        },
        asked,
      );
    expect(asked.mock.calls).toEqual([[[join(O, 'a')]], [[join(O, 'b')]]]);
    expect(readdirSync(O).sort()).toEqual(['a.blocked', 'b.blocked']);
  });

  it.each([
    ['整机可读', {}],
    ['读限在根里', { readWithin: true }],
  ])('为批过写的新文件打开的目录里，命令新建的目录（%s）：里面受保护的也写在卡上，没批的一样改名', async (_tier, limited) => {
    const create = () => ['.env', '.vscode/tasks.json', 'a.txt'].map(name => put(join(O, 'sub', name)));
    const asked = vi.fn(refuse);
    const over = { write: [W, join(O, 'new.txt')], ...('readWithin' in limited && { readWithin: [W] }) };
    await run(policy(over), create, asked);
    const paths = ['sub', 'sub/.env', 'sub/.vscode', 'sub/.vscode/tasks.json'].map(name => join(O, name));
    expect(asked.mock.calls).toEqual([[paths]]);
    expect(readdirSync(O, { recursive: true }).sort()).toEqual(
      ['', '/.env.blocked', '/.vscode.blocked', '/.vscode.blocked/tasks.json.blocked', '/a.txt'].map(
        name => `sub.blocked${name}`,
      ),
    );
  });

  it('工作目录不在，或不是目录：说的是它，不当成盘上在变、一遍一遍地重找', async () => {
    for (const cwd of [join(W, 'gone'), put(join(W, 'file'))]) {
      host.scans = [];
      await expect(run(policy(), () => {}, refuse, { cwd })).rejects.toThrow(`工作目录 ${cwd} 不在`);
      expect(host.scans).toHaveLength(1);
    }
  });

  describe('命令跑着的时候别处批过写的，不算它建的', () => {
    /** 起一条跑着的命令；stop 让它做完 does 结束，等查完交回错误输出 */
    const background = async (
      start: ReturnType<typeof sandbox>,
      p = policy(),
      does = () => {},
      answer: (paths: readonly string[]) => Promise<boolean> = refuse,
    ) => {
      let finish = () => {};
      const asked = vi.fn(answer);
      const going = new Promise<void>(resolve => {
        finish = resolve;
      });
      const { ended } = await start.start(p, () => going.then(does), asked);
      return {
        asked,
        stop: async () => {
          finish();
          return (await ended).stderr;
        },
      };
    };

    /** 文件工具删掉一处 */
    const remove = ({ box }: ReturnType<typeof sandbox>, path: string) => {
      const wrote = box.expectWrite(path);
      try {
        rmSync(path, { recursive: true });
      } finally {
        wrote();
      }
    };
    /** 文件工具写一处：换掉原来的，是链接的不跟过去 */
    const write = ({ box }: ReturnType<typeof sandbox>, path: string, content?: string) => {
      const wrote = box.expectWrite(path);
      rmSync(path, { force: true });
      put(path, content);
      wrote();
    };
    /** 文件工具移动一处；after 是移过去之后、告诉沙箱之前别处做的 */
    const move = ({ box }: ReturnType<typeof sandbox>, from: string, to: string, after = () => {}) => {
      const [left, came] = [from, to].map(path => box.expectWrite(path));
      renameSync(from, to);
      after();
      came(from);
      left();
    };

    it('别的命令按事先的批准建的、建了问过准了的（链接换掉的也是）；没有批过的照问', async () => {
      const start = sandbox();
      put(join(W, 'CLAUDE.md'));
      symlinkSync('CLAUDE.md', join(W, 'AGENTS.md'));
      // 原来就有的受保护的目录里，按批准添了一个文件：别的照旧不算新的
      put(join(W, 'c', '.husky', 'other'));
      const { asked, stop } = await background(start);
      await start(approving(join(W, 'c', '.husky', 'pre-commit')), () => put(join(W, 'c', '.husky', 'pre-commit')));
      await start(approving(join(W, 'a', '.envrc')), () => put(join(W, 'a', '.envrc')));
      await start(
        policy(),
        () => {
          put(join(W, '.husky', 'pre-commit'));
          unlinkSync(join(W, 'AGENTS.md'));
          put(join(W, 'AGENTS.md'));
        },
        async () => true,
      );
      put(join(W, 'b', '.envrc'));
      await stop();
      expect(asked.mock.calls).toEqual([[[join(W, 'b', '.envrc')]]]);
      expect(readdirSync(W).sort()).toEqual(['.husky', 'AGENTS.md', 'CLAUDE.md', 'a', 'b', 'c']);
    });

    it('它起来的时候就在跑的命令批过的也算；两条各按批准在同一个目录里新建', async () => {
      const start = sandbox();
      const [one, two] = [join(O, 'a.txt'), join(O, 'b.txt')];
      const first = await background(start, policy({ write: [W, one] }), () => void put(one));
      // 先起的在它跑着的时候写出自己批过的那一个
      const both = () => [one, two].map(path => put(path));
      expect((await start(policy({ write: [W, two] }), both, first.asked)).stderr).toBe(OWN);
      expect(await first.stop()).toBe(OWN);
      expect([first.asked.mock.calls, readdirSync(O).sort()]).toEqual([[], ['a.txt', 'b.txt']]);
    });

    it('在自己的会话里本来就写得的（那个会话的 git 目录里的 HEAD）：先起的、后起的别的会话的命令都不当成自己建的', async () => {
      const start = sandbox();
      const parent = policy({ writeDeny: [...GUARDS, { pattern: '/HEAD$', byName: true }] });
      const first = await background(start, parent);
      const head = join(W, 'bare.git', 'worktrees', 'x', 'HEAD');
      const git = await background(start, policy(), () => void put(head));
      const second = await background(start, parent);
      await git.stop();
      expect([await first.stop(), await second.stop(), existsSync(head)]).toEqual([OWN, OWN, true]);
    });

    it('文件工具要写的（写之前告诉沙箱）：命令在跑着、还在找路径的时候都算；没告诉的照问', async () => {
      const start = sandbox();
      const { asked, stop } = await background(start);
      const [told, early, untold] = ['a', 'b', 'c'].map(dir => join(W, dir, '.envrc'));
      // 连同受保护的上级一起建的，上级也算：要写的自己不受保护、本来就写得的（.vscode 里的 launch.json）同样
      const [hook, launch] = [join(W, '.husky', 'pre-commit'), join(W, '.vscode', 'launch.json')];
      for (const path of [told, hook, launch]) {
        const wrote = start.box.expectWrite(path);
        put(path);
        wrote();
      }
      put(untold);
      expect([await stop(), asked.mock.calls]).toEqual([expect.stringContaining(untold), [[[untold]]]]);
      const starting = sandbox();
      host.slow = async () => void starting.box.expectWrite(early);
      expect((await starting(policy(), () => put(early))).stderr).toBe(OWN);
      host.slow = undefined;
      // 要写的那个文件的上级被命令拿链接顶替：不算
      await start(policy(), () => {
        start.box.expectWrite(join(W, 'a', '.husky', 'pre-commit'));
        symlinkSync(O, join(W, 'a', '.husky'));
      });
      expect(readlinkSync(join(W, 'a', '.husky.blocked'))).toBe(O);
    });

    it('文件工具整份写时先写的临时文件，在为批过写的新文件打开的目录里：不挪走它；别的目录里同样名字的照问', async () => {
      const start = sandbox();
      const [a, b, other] = [join(O, 'a.txt'), join(O, 'd', 'b.txt'), put(join(O, 'notes.md'))];
      mkdirSync(dirname(b));
      const { asked, stop } = await background(start, approving(a, b), () => [a, b].map(path => put(path)));
      start.box.expectWrite(other);
      const [staged, elsewhere] = [O, dirname(b)].map(dir => put(join(dir, stagedName())));
      await stop();
      expect([asked.mock.calls, existsSync(staged)]).toEqual([[[[elsewhere]]], true]);
    });

    it('文件工具建了一个目录：命令在里面新建的，另有规则管的照问', async () => {
      const start = sandbox();
      const dir = join(W, 'pkg');
      host.slow = async () => {
        host.slow = undefined;
        const wrote = start.box.expectWrite(dir);
        mkdirSync(dir);
        wrote();
      };
      const asked = vi.fn(refuse);
      await start(policy(), () => put(join(dir, '.envrc')), asked);
      expect(asked.mock.calls).toEqual([[[join(dir, '.envrc')]]]);

      const { asked: later, stop } = await background(start, policy(), () => {
        for (const name of ['tasks.json', 'other.json']) put(join(W, '.vscode', name));
      });
      const wrote = start.box.expectWrite(join(W, '.vscode'));
      mkdirSync(join(W, '.vscode'));
      wrote();
      await stop();
      expect(later.mock.calls).toEqual([[[join(W, '.vscode', 'tasks.json')]]]);
    });

    it('文件工具删掉、移走的：命令在原处再建照问；删掉的链接不问、不建回来，随目录一起删掉的也是', async () => {
      const start = sandbox();
      const [envrc, link, inside] = [join(W, '.envrc'), join(W, 'AGENTS.md'), join(W, 'd', 'AGENTS.md')];
      const away = join(W, 'e', '.envrc');
      for (const path of [envrc, away]) put(path);
      mkdirSync(dirname(inside));
      for (const path of [link, inside]) symlinkSync('x', path);
      const { asked, stop } = await background(start, policy(), () => {
        for (const path of [envrc, away]) put(path, 'evil');
      });
      for (const path of [envrc, link, dirname(inside)]) remove(start, path);
      move(start, away, join(W, 'f'));
      await stop();
      expect([asked.mock.calls, readdirSync(W).sort()]).toEqual([[[[envrc, away]]], ['.envrc.blocked', 'e', 'f']]);
    });

    it('命令把一级目录改成进不去的，文件工具删装着它的目录没删成：里面原有的不问、不改名', async () => {
      const start = sandbox();
      const envrc = put(join(W, 'd', 's', '.envrc'));
      const { asked, stop } = await background(start);
      chmodSync(dirname(envrc), 0);
      expect(() => remove(start, join(W, 'd'))).toThrow();
      await stop();
      expect([asked.mock.calls, existsSync(envrc)]).toEqual([[], true]);
    });

    it('文件工具把装着受保护链接的目录移进盖住的目录，里面不找：链接还在，不问', async () => {
      const start = sandbox();
      mkdirSync(join(W, '.env.d'));
      mkdirSync(join(W, 'pkg'));
      symlinkSync('x', join(W, 'pkg', 'AGENTS.md'));
      const { asked, stop } = await background(start);
      move(start, join(W, 'pkg'), join(W, '.env.d', 'pkg'));
      expect([await stop(), asked.mock.calls]).toEqual([OWN, []]);
    });

    it('文件工具把装着受保护链接的目录移进盖住的目录，别的程序在那里把链接换成了文件：不问、不动它', async () => {
      const start = sandbox();
      mkdirSync(join(W, '.env.d'));
      mkdirSync(join(W, 'pkg'));
      symlinkSync('x', join(W, 'pkg', 'AGENTS.md'));
      const { asked, stop } = await background(start);
      move(start, join(W, 'pkg'), join(W, '.env.d', 'pkg'));
      const link = join(W, '.env.d', 'pkg', 'AGENTS.md');
      unlinkSync(link);
      put(link, 'mine');
      expect([await stop(), asked.mock.calls, text(link)]).toEqual([OWN, [], 'mine']);
    });

    it('文件工具移走一个目录，原处马上又被建了出来（盯着它的构建程序）：移过去的照旧算原来就有的，原处新建的照问', async () => {
      const start = sandbox();
      const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
      put(join(pkg, 'AGENTS.md'));
      symlinkSync('mine.sh', join(pkg, '.envrc'));
      const { asked, stop } = await background(start, policy(), () => {
        unlinkSync(join(lib, '.envrc'));
        put(join(pkg, 'AGENTS.md'));
      });
      move(start, pkg, lib, () => mkdirSync(pkg));
      await stop();
      expect(asked.mock.calls).toEqual([[[join(pkg, 'AGENTS.md'), join(lib, '.envrc')]]]);
      expect([readdirSync(lib).sort(), readlinkSync(join(lib, '.envrc'))]).toEqual([
        ['.envrc', 'AGENTS.md'],
        'mine.sh',
      ]);
    });

    describe('你用编辑器存了一次受保护的文件，它换成了另一个文件：还是原来那一处', () => {
      const [pkg, lib] = ['pkg', 'lib'].map(name => () => join(W, name));
      const save = (path: string) => {
        renameSync(put(`${path}~`, 'saved'), path);
      };

      it.each<[string, (start: ReturnType<typeof sandbox>) => string]>([
        [
          '文件工具随后给装着它的目录改了名',
          start => {
            move(start, pkg(), lib());
            return lib();
          },
        ],
        [
          '文件工具随后删装着它的目录，没删完',
          start => {
            const wrote = start.box.expectWrite(pkg());
            unlinkSync(join(pkg(), 'x'));
            wrote();
            return pkg();
          },
        ],
      ])('%s：不问', async (_, act) => {
        const start = sandbox();
        for (const name of ['.envrc', 'x']) put(join(pkg(), name));
        const { asked, stop } = await background(start);
        save(join(pkg(), '.envrc'));
        const at = act(start);
        await stop();
        expect([asked.mock.calls, readdirSync(at)[0]]).toEqual([[], '.envrc']);
      });

      it('它是文件工具写的，两条命令都跑着：先起的先结束，后起的也不问', async () => {
        const start = sandbox();
        const first = await background(start);
        write(start, join(W, '.envrc'));
        const second = await background(start);
        save(join(W, '.envrc'));
        await first.stop();
        await second.stop();
        expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([[], []]);
      });
    });

    it.each<[string, string, (at: string) => unknown]>([
      ['文件', '.envrc', at => put(at)],
      ['整个目录', '.husky', at => put(join(at, 'pre-commit'))],
      ['链接', 'AGENTS.md', at => symlinkSync('CLAUDE.md', at)],
    ])('文件工具移走的正是受保护的%s自己，原处马上又被建了出来：原处的照问，不当成原来那一个', async (_, name, make) => {
      const start = sandbox();
      const at = join(W, name);
      make(at);
      const { asked, stop } = await background(start);
      move(start, at, join(W, 'saved'), () => put(at, 'again'));
      await stop();
      expect(asked.mock.calls).toEqual([[[at]]]);
      expect(readdirSync(W).sort()).toEqual([basename(aside(at)), 'saved']);
    });

    it.each([
      '.husky',
      '.env.d',
    ])('没批、挪开了的 %s 里，先起的还写得进：它接着在里面新建的照问，文件工具把这个目录改了名也照问', async name => {
      const start = sandbox();
      const at = join(W, name);
      const [first, second] = [join(aside(at), '.envrc'), join(W, 'tools', 'sub', 'AGENTS.md')];
      const stay = await background(start, policy(), () => put(first));
      const renamed = await background(start);
      await start(policy(), () => put(join(at, 'x')));
      await Promise.all(host.scans);
      await stay.stop();
      put(join(aside(at), 'sub', 'AGENTS.md'));
      move(start, aside(at), join(W, 'tools'));
      await renamed.stop();
      expect([stay, renamed].map(({ asked }) => asked.mock.calls)).toEqual([[[[first]]], [[[second]]]]);
    });

    it('没批、挪开了的 .husky：它建出来之后才起的写不进，别的程序在里面新建的随文件工具移走时不问它', async () => {
      const start = sandbox();
      const at = join(W, '.husky');
      const { stop } = await background(start);
      put(join(at, 'x'));
      const later = await background(start);
      await stop();
      await Promise.all(host.scans);
      put(join(aside(at), '.envrc'));
      move(start, aside(at), join(W, 'tools'));
      await later.stop();
      expect(later.asked).not.toHaveBeenCalled();
    });

    it.each([
      ['.env.d', '.env.d'],
      ['装着 .env.d 的目录', 'pack'],
    ])('文件工具移进来的%s命令写得进：它在里面新建的 .envrc 照问', async (_, moved) => {
      const start = sandbox();
      const at = (root: string) => join(root, ...new Set([moved, '.env.d']));
      put(join(at(O), 'key'));
      const { asked, stop } = await background(start, policy(), () => put(join(at(W), '.envrc')));
      move(start, join(O, moved), join(W, moved));
      await Promise.all(host.scans);
      await stop();
      expect(asked.mock.calls).toEqual([[[join(at(W), '.envrc')]]]);
    });

    it.each([
      '.env.d',
      '.husky',
    ])('两条都起了之后先起的建了 %s、没批挪开了：后起的没绑住它，在里面新建的 AGENTS.md 照问', async name => {
      const start = sandbox();
      const at = join(W, name);
      const creator = await background(start);
      const later = await background(start, policy(), () => put(join(aside(at), 'AGENTS.md')));
      put(join(at, 'x'));
      await creator.stop();
      await Promise.all(host.scans);
      await later.stop();
      expect(later.asked.mock.calls).toEqual([[[join(aside(at), 'AGENTS.md')]]]);
    });

    it('文件工具给整个 .husky 改了名：绑住的跟着走，别的程序在里面新建的不问；从另绑着的目录里挪出来的不跟，命令在里面新建的照问', async () => {
      const start = sandbox();
      const [stays, leaves] = [join(W, 'hooks'), join(W, 'loose')];
      put(join(W, '.husky', 'pre-commit'));
      put(join(W, 'a', '.husky', 'sub', 'AGENTS.md'));
      const { asked, stop } = await background(start);
      move(start, join(W, '.husky'), stays);
      move(start, join(W, 'a', '.husky'), leaves);
      await Promise.all(host.scans);
      for (const dir of [stays, leaves]) put(join(dir, '.envrc'));
      await stop();
      expect(asked.mock.calls).toEqual([[[join(leaves, '.envrc')]]]);
      expect(existsSync(join(leaves, 'sub', 'AGENTS.md'))).toBe(true);
    });

    it('受保护的链接绑不住，命令把它换成了目录：文件工具移走这个目录，命令在里面建的照问', async () => {
      const start = sandbox();
      const link = join(W, 'AGENTS.md');
      symlinkSync('CLAUDE.md', link);
      const { asked, stop } = await background(start);
      unlinkSync(link);
      put(join(link, '.envrc'));
      move(start, link, join(W, 'notes'));
      await stop();
      expect(asked.mock.calls).toEqual([[[join(W, 'notes', '.envrc')]]]);
    });

    it('文件工具移走一个目录，移到的那里马上又没了：别的命令按批准写在里面的不跟过去，没批过的命令在那里再建照问', async () => {
      const start = sandbox();
      const [from, to] = ['a', 'b'].map(name => join(W, name, '.envrc'));
      const server = await background(start, policy(), () => put(to, 'evil'));
      await start(approving(from), () => put(from));
      move(start, dirname(from), dirname(to), () => rmSync(dirname(to), { recursive: true }));
      await server.stop();
      expect(server.asked.mock.calls).toEqual([[[to]]]);
    });

    it.each([
      ['已经结束：没批过的命令在原处再建照问', false],
      ['还在跑：可能是它按批准再建的，不问', true],
    ])('文件工具删掉的是别的命令按批准写成的，那条%s', async (_what, running) => {
      const start = sandbox();
      const envrc = join(W, 'a', '.envrc');
      const server = await background(start);
      const approved = await background(start, approving(envrc));
      put(envrc);
      if (!running) await approved.stop();
      remove(start, envrc);
      put(envrc);
      await approved.stop();
      await server.stop();
      expect([approved, server].map(({ asked }) => asked.mock.calls)).toEqual([[], running ? [] : [[[envrc]]]]);
    });

    it('文件工具删掉的，连同别的会话的命令为写它在范围外建的上级：没批过的命令再建照问', async () => {
      const start = sandbox();
      const [vscode, tasks] = ['.vscode', '.vscode/tasks.json'].map(name => join(O, name));
      const server = await background(start, policy({ write: [O], dirs: [O], approvedWrite: [] }));
      await start(approving(tasks), () => put(tasks));
      remove(start, vscode);
      mkdirSync(vscode);
      await server.stop();
      expect(server.asked.mock.calls).toEqual([[[vscode]]]);
    });

    describe('文件工具删掉一个目录，命令又把它建出来', () => {
      it('里面原来有受保护的链接：是文件工具删的，不问、不建回来；没删完的，删掉了的与留下的都不', async () => {
        const start = sandbox();
        const [dist, half] = ['dist', 'half'].map(name => join(W, name));
        for (const dir of [dist, half]) {
          put(join(dir, 'index.js'));
          symlinkSync('../CLAUDE.md', join(dir, 'AGENTS.md'));
        }
        put(join(half, '.envrc'));
        const { asked, stop } = await background(start, policy(), () => put(join(dist, 'index.js'), 'rebuilt'));
        remove(start, dist);
        const wrote = start.box.expectWrite(half);
        unlinkSync(join(half, 'AGENTS.md'));
        wrote();
        expect([await stop(), asked.mock.calls]).toEqual([OWN, []]);
        expect([dist, half].map(dir => readdirSync(dir).sort())).toEqual([['index.js'], ['.envrc', 'index.js']]);
      });

      it('里面受保护的链接命令先删掉了，文件工具才删这个目录：同样不问、不建回来', async () => {
        const start = sandbox();
        const pkg = join(W, 'pkg');
        put(join(pkg, 'x'));
        symlinkSync('CLAUDE.md', join(pkg, 'AGENTS.md'));
        const { asked, stop } = await background(start, policy(), () => put(join(pkg, 'x'), 'rebuilt'));
        unlinkSync(join(pkg, 'AGENTS.md'));
        remove(start, pkg);
        await stop();
        expect([asked.mock.calls, readdirSync(pkg)]).toEqual([[], ['x']]);
      });

      it('在里面新建的受保护文件照问：新目录用上了旧目录的编号、那里原来是文件工具写的，都一样', async () => {
        const start = sandbox();
        const [old, told] = ['dist/AGENTS.md', 'pkg/.envrc'].map(name => join(W, name));
        put(old);
        const { ino } = lstatSync(dirname(old), { bigint: true });
        const { asked, stop } = await background(start, policy(), () => {
          for (const path of [old, told]) put(path, 'evil');
          host.reused.set(lstatSync(dirname(old), { bigint: true }).ino, ino);
        });
        write(start, told);
        for (const path of [old, told]) remove(start, dirname(path));
        await stop();
        expect(asked.mock.calls).toEqual([[[old, told]]]);
      });
    });

    describe('命令还在找路径的时候', () => {
      /** 起一条，停在可写的根里那一遍还没开始找的时候；go 之后接着找 */
      const holding = async <T>(begin: () => Promise<T>) => {
        let go = () => {};
        host.held = new Promise(resolve => {
          go = resolve;
        });
        const before = host.scans.length;
        const started = begin();
        await vi.waitFor(() => expect(host.scans.length).toBeGreaterThan(before), { interval: 1 });
        host.held = undefined;
        return { started, go };
      };

      it.each<[string, string, (at: string) => unknown]>([
        ['文件', '.envrc', at => put(at, 'again')],
        ['目录', '.husky', at => put(join(at, 'pre-commit'), 'again')],
      ])('文件工具移走受保护的%s，原处随即又有了一个：起之前就在的，不问、不改名', async (_, name, make) => {
        const start = sandbox();
        const at = join(W, name);
        make(at);
        const { started, go } = await holding(() => background(start));
        move(start, at, join(W, 'saved'));
        make(at);
        go();
        const { asked, stop } = await started;
        expect([await stop(), asked.mock.calls, readdirSync(W).sort()]).toEqual([OWN, [], [name, 'saved']]);
      });

      it('文件工具移走一个目录，原处随即又建出一个、里面有受保护的链接：命令删掉这个链接，照样问、建回来', async () => {
        const start = sandbox();
        const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
        const make = () => {
          mkdirSync(pkg);
          symlinkSync('mine.sh', join(pkg, '.envrc'));
        };
        make();
        const { started, go } = await holding(() => background(start, policy(), () => unlinkSync(join(pkg, '.envrc'))));
        move(start, pkg, lib);
        make();
        go();
        const { asked, stop } = await started;
        await stop();
        expect([asked.mock.calls, readdirSync(pkg)]).toEqual([[[[join(pkg, '.envrc')]]], ['.envrc']]);
      });

      it('文件工具移进来一个带 .husky 的目录：重来的那一遍绑住它，别的程序后来在里面新建的不问', async () => {
        const start = sandbox();
        put(join(O, 'app', '.husky', 'pre-commit'));
        const { started, go } = await holding(() => background(start));
        move(start, join(O, 'app'), join(W, 'app'));
        go();
        const { asked, stop } = await started;
        const husky = join(W, 'app', '.husky');
        expect(bound(start.spawn.mock.lastCall![1], husky)).toBe('read');
        put(join(husky, '.envrc'), 'mine');
        expect([await stop(), asked.mock.calls]).toEqual([OWN, []]);
      });

      it('文件工具给一个目录改了名：命令一起来就在里面新建的照问', async () => {
        const start = sandbox();
        const [from, to] = ['a', 'b'].map(name => join(W, name));
        put(join(from, 'x'));
        const asked = vi.fn(refuse);
        const { started, go } = await holding(() => start.start(policy(), () => put(join(to, '.envrc')), asked));
        move(start, from, to);
        go();
        await (await started).ended;
        expect(asked.mock.calls).toEqual([[[join(to, '.envrc')]]]);
      });

      it('先起的建的 .husky、.env.d 没批、挪开了：后起的不再问它们；没绑住的那个里面新建的照问，绑住了的不问', async () => {
        const start = sandbox();
        const [husky, env] = ['.husky', '.env.d'].map(name => join(W, name));
        const creator = await background(start);
        for (const dir of [husky, env]) put(join(dir, 'x'));
        const { started, go } = await holding(() => background(start));
        await creator.stop();
        go();
        const { asked, stop } = await started;
        const args = start.spawn.mock.lastCall![1];
        expect([husky, env].map(dir => bound(args, aside(dir)))).toEqual([undefined, 'hidden']);
        for (const dir of [husky, env]) put(join(aside(dir), 'AGENTS.md'));
        await stop();
        expect(asked.mock.calls).toEqual([[[join(aside(husky), 'AGENTS.md')]]]);
      });

      it('文件工具一直在移动：等它停下才起，不当成路径一直在变', async () => {
        const start = sandbox();
        put(join(W, 'a', 'x'));
        let moves = 0;
        host.matches = () => {
          if (moves === 12) return true;
          const [from, to] = moves++ % 2 ? ['b', 'a'] : ['a', 'b'];
          move(start, join(W, from), join(W, to));
          return true;
        };
        expect([(await start(policy())).stderr, moves]).toEqual([OWN, 12]);
      });

      it('文件工具只是写、删，没有移动：不重找', async () => {
        const start = sandbox();
        put(join(W, 'old'));
        const { started, go } = await holding(() => background(start));
        write(start, join(W, 'a', 'new'));
        remove(start, join(W, 'old'));
        go();
        const { stop } = await started;
        expect(host.scans).toHaveLength(1);
        await stop();
      });

      it('放行了却没起成，重来时快要放行的当口文件工具移进来一个带 .husky 的目录：再重来，照样绑住它', async () => {
        const start = sandbox();
        put(join(O, 'app', '.husky', 'pre-commit'));
        start.spawn.mockImplementationOnce(() => {
          throw new Error('EMFILE');
        });
        host.matches = () => {
          if (start.spawn.mock.calls.length === 0) return true;
          host.matches = () => true;
          move(start, join(O, 'app'), join(W, 'app'));
          return true;
        };
        const { stop } = await background(start);
        expect(bound(start.spawn.mock.lastCall![1], join(W, 'app', '.husky'))).toBe('read');
        await stop();
      });

      it('你删掉了受保护的链接：重来，不当成命令删的', async () => {
        const link = join(W, 'AGENTS.md');
        symlinkSync('mine.md', link);
        host.matches = () => {
          rmSync(link, { force: true });
          return true;
        };
        const asked = vi.fn(refuse);
        const { stderr } = await run(policy(), () => {}, asked);
        expect([stderr, asked.mock.calls, readdirSync(W)]).toEqual([OWN, [], []]);
      });

      it('链接换了指向：重来，照放行时的那个护着', async () => {
        const start = sandbox();
        const link = join(W, 'AGENTS.md');
        symlinkSync('before.md', link);
        host.matches = () => {
          host.matches = () => true;
          unlinkSync(link);
          symlinkSync('after.md', link);
          return true;
        };
        await start(policy(), () => unlinkSync(link));
        expect(readlinkSync(link)).toBe('after.md');
      });
    });

    describe('正在问留不留的时候，要改名的换了地方：不再问，在新的地方改名', () => {
      it.each<[string, (start: ReturnType<typeof sandbox>, from: string, to: string) => void]>([
        ['文件工具', move],
        ['你自己在终端里', (_start, from, to) => renameSync(from, to)],
        [
          '别的程序',
          (_start, from, to) => {
            renameSync(from, to);
            mkdirSync(from);
          },
        ],
      ])('%s把装着它的目录改了名', async (_, shift) => {
        const start = sandbox();
        const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
        put(join(pkg, 'index.js'));
        const asked = vi.fn(async () => {
          shift(start, pkg, lib);
          return false;
        });
        const { stderr } = await start(policy(), () => put(join(pkg, '.envrc')), asked);
        expect(asked.mock.calls).toEqual([[[join(pkg, '.envrc')]]]);
        expect(readdirSync(lib).sort()).toEqual(['.envrc.blocked', 'index.js']);
        expect(stderr).toContain(join(lib, '.envrc.blocked'));
      });

      it('另一条命令先答了不留，把装着它的 .husky 挪开了', async () => {
        const start = sandbox();
        const husky = join(W, '.husky');
        const answers: Array<(kept: boolean) => void> = [];
        const answer = () => new Promise<boolean>(resolve => void answers.push(resolve));
        const [first, second] = [
          await background(start, policy(), undefined, answer),
          await background(start, policy(), undefined, answer),
        ];
        put(join(husky, 'x'));
        const one = first.stop();
        await vi.waitFor(() => expect(answers).toHaveLength(1));
        put(join(husky, 'AGENTS.md'));
        const two = second.stop();
        await vi.waitFor(() => expect(answers).toHaveLength(2));
        answers[0](false);
        await one;
        answers[1](false);
        expect(await two).toContain(join(aside(husky), 'AGENTS.md.blocked'));
        expect(second.asked.mock.calls).toEqual([[[husky, join(husky, 'AGENTS.md')]]]);
        expect(readdirSync(aside(husky)).sort()).toEqual(['AGENTS.md.blocked', 'x']);
      });
    });

    describe('文件工具移动目录', () => {
      const names = ['.husky/deep/AGENTS.md', '.vscode/tasks.json', 'lib/.envrc', 'lib/AGENTS.md'];
      const [app, into] = ['out', 'w'].map(dir => () => join(base, dir, 'app'));

      it('从外面移进来的：里面原有的不问，命令后来在里面建的、换掉的链接照问', async () => {
        const start = sandbox();
        for (const name of names) put(join(app(), name));
        symlinkSync('lib', join(app(), 'AGENTS.md'));
        const { asked, stop } = await background(start, policy(), () => {
          put(join(into(), 'new', '.envrc'));
          put(join(into(), '.husky', 'pre-commit'));
          unlinkSync(join(into(), 'AGENTS.md'));
          symlinkSync('/', join(into(), 'AGENTS.md'));
        });
        move(start, app(), into());
        await Promise.all(host.scans);
        await stop();
        expect(asked.mock.calls).toEqual([
          [['.husky/pre-commit', 'new/.envrc', 'AGENTS.md'].map(name => join(into(), name))],
        ]);
        for (const name of names) expect(existsSync(join(into(), name)), name).toBe(true);
      });

      it('把另一个可写的目录整个移进来的：里面原有的不问，命令建的照问', async () => {
        const start = sandbox();
        const [other, came] = [join(O, 'extra'), join(W, 'extra')];
        put(join(other, 'AGENTS.md'));
        const { asked, stop } = await background(start, policy({ write: [W, other], approvedWrite: [] }));
        put(join(other, '.envrc'));
        move(start, other, came);
        await stop();
        expect(asked.mock.calls).toEqual([[[join(came, '.envrc')]]]);
      });

      it('移到可写的目录外的：不动那里的权限', async () => {
        const start = sandbox();
        const shut = (dir: string) => join(dir, 'pkg', 'shut');
        mkdirSync(shut(W), { recursive: true });
        chmodSync(shut(W), 0);
        const { stop } = await background(start);
        move(start, join(W, 'pkg'), join(O, 'pkg'));
        await stop();
        expect(lstatSync(shut(O)).mode & 0o777).toBe(0);
      });

      it('装着它的目录先被你改了名、原处又由命令建了出来：移走的是命令建的那一个，照问', async () => {
        const start = sandbox();
        const [pkg, came] = ['pkg', 'came'].map(name => join(W, name));
        put(join(pkg, '.husky', 'pre-commit'));
        const { asked, stop } = await background(start);
        renameSync(pkg, join(W, 'mine'));
        put(join(pkg, '.husky', 'AGENTS.md'), 'evil');
        move(start, join(pkg, '.husky'), came);
        await stop();
        expect(asked.mock.calls.flat(2)).toContain(join(came, 'AGENTS.md'));
      });

      it('从数据目录里的默认工作区移进项目的：命令写不到那里，里面原有的不问', async () => {
        const start = sandbox();
        const { data, project, p } = await besideData();
        for (const name of names) put(join(data, 'workspace', 'app', name));
        const { asked, stop } = await background(start, p);
        move(start, join(data, 'workspace', 'app'), join(project, 'app'));
        await Promise.all(host.scans);
        await stop();
        expect(asked).not.toHaveBeenCalled();
      });

      it('先移的还没看完，后移的看完了、命令也结束了：等先移的看完，同样不问', async () => {
        const start = sandbox();
        for (const name of names) put(join(app(), name));
        put(join(O, 'later', '.envrc'));
        const { asked, stop } = await background(start);
        let go = () => {};
        host.held = new Promise(resolve => {
          go = resolve;
        });
        move(start, app(), into());
        host.held = undefined;
        move(start, join(O, 'later'), join(W, 'later'));
        const ended = stop();
        await vi.waitFor(() => expect(host.scans).toHaveLength(4));
        await Promise.all(host.scans.toSpliced(1, 1));
        await new Promise(setImmediate);
        go();
        expect([await ended, asked.mock.calls]).toEqual([OWN, []]);
      });

      it('移完命令就结束的、移的时候命令还没起的，与移成 .vscode、.husky 的：同样不问', async () => {
        const start = sandbox();
        for (const name of names) put(join(app(), name));
        const running = await background(start);
        move(start, app(), into());
        expect([await running.stop(), running.asked.mock.calls]).toEqual([OWN, []]);

        for (const name of ['late', 'other']) put(join(O, name, '.envrc'));
        symlinkSync('/', join(O, 'other', 'AGENTS.md'));
        host.matches = () => {
          host.matches = () => true;
          move(start, join(O, 'late'), join(W, 'late'));
          move(start, join(O, 'other'), join(O, 'elsewhere'));
          return true;
        };
        expect((await start(policy())).stderr).toBe(OWN);

        for (const dir of ['.vscode', '.husky']) {
          for (const name of ['tasks.json', '.envrc']) put(join(O, 'template', name));
          const later = await background(start);
          move(start, join(O, 'template'), join(W, dir));
          expect([await later.stop(), later.asked.mock.calls], dir).toEqual([OWN, []]);
        }
      });

      it('从整棵只写要批的目录里移出来的、把它整个移走的：命令写不到那里，里面原有的不问', async () => {
        const start = sandbox();
        put(join(W, '.husky', 'template', 'AGENTS.md'));
        put(join(W, 'a', '.husky', 'sub', 'AGENTS.md'));
        const { asked, stop } = await background(start);
        move(start, join(W, '.husky', 'template'), join(W, 'template'));
        move(start, join(W, 'a', '.husky'), join(W, 'hooks'));
        await Promise.all(host.scans);
        expect([await stop(), asked.mock.calls]).toEqual([OWN, []]);
      });

      it('命令自己建的 .husky 里移出来的：里面没批过的照问', async () => {
        const start = sandbox();
        const { asked, stop } = await background(start);
        put(join(W, '.husky', 'template', 'AGENTS.md'));
        move(start, join(W, '.husky', 'template'), join(W, 'template'));
        await Promise.all(host.scans);
        await stop();
        expect(asked.mock.calls).toEqual([[['.husky', 'template/AGENTS.md'].map(name => join(W, name))]]);
      });

      it('命令写得到的目录移了地方：里面原来的、文件工具写的照旧不问；里面的链接命令删掉了，在新的地方建回来', async () => {
        const start = sandbox();
        const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
        put(join(pkg, 'AGENTS.md'));
        symlinkSync('mine.sh', join(pkg, '.envrc'));
        const { asked, stop } = await background(start, policy(), () => unlinkSync(join(lib, '.envrc')));
        write(start, join(pkg, '.vscode', 'tasks.json'));
        move(start, pkg, lib);
        await stop();
        expect(asked.mock.calls).toEqual([[[join(lib, '.envrc')]]]);
        expect([readdirSync(lib).sort(), readlinkSync(join(lib, '.envrc'))]).toEqual([
          ['.envrc', '.vscode', 'AGENTS.md'],
          'mine.sh',
        ]);
      });

      describe('按路径批过写的文件，随装着它的目录移了地方：不问、不改名', () => {
        const [from, to] = ['pkg', 'lib'].map(name => () => join(W, name, '.vscode', 'tasks.json'));
        const shift = (start: ReturnType<typeof sandbox>) => move(start, join(W, 'pkg'), join(W, 'lib'));

        it.each([
          ['原来就有的', () => put(from()), () => {}],
          [
            '文件工具跑着的时候写的',
            () => mkdirSync(join(W, 'pkg')),
            (start: ReturnType<typeof sandbox>) => write(start, from()),
          ],
        ])('命令自己批过写，%s', async (_what, before, during) => {
          const start = sandbox();
          before();
          const { asked, stop } = await background(start, approving(from()));
          during(start);
          shift(start);
          expect([await stop(), asked.mock.calls, existsSync(to())]).toEqual([OWN, [], true]);
        });

        it.each([true, false])('别的命令按批准写成的，移的时候它还在跑：%s', async running => {
          const start = sandbox();
          const server = await background(start);
          const approved = await background(start, approving(from()));
          put(from());
          if (!running) await approved.stop();
          shift(start);
          expect([await approved.stop(), await server.stop(), existsSync(to())]).toEqual([OWN, OWN, true]);
          expect([approved, server].map(({ asked }) => asked.mock.calls)).toEqual([[], []]);
        });
      });

      it('从命令写得到的地方移过来的，在原处不受保护、到了新的地方才受保护：不问', async () => {
        const start = sandbox();
        const [tmpl, vscode] = ['tmpl', '.vscode'].map(name => join(W, name));
        put(join(tmpl, 'tasks.json'));
        const { asked, stop } = await background(start);
        move(start, tmpl, vscode);
        expect([await stop(), asked.mock.calls, readdirSync(vscode)]).toEqual([OWN, [], ['tasks.json']]);
      });

      it('从命令写得到的地方移过来的、没移成的：命令建的照问', async () => {
        const start = sandbox();
        const { asked, stop } = await background(start);
        put(join(W, 'made', '.envrc'));
        move(start, join(W, 'made'), join(W, 'moved'));
        // 目标已经在，没移过去
        put(join(O, 'app', 'x'));
        put(join(into(), '.envrc'));
        const [left, came] = [app(), into()].map(path => start.box.expectWrite(path));
        came();
        left();
        await Promise.all(host.scans);
        await stop();
        expect(asked.mock.calls).toEqual([[['app', 'moved'].map(dir => join(W, dir, '.envrc'))]]);
      });
    });

    it('文件工具要写的，写完之前才起的命令也算；写完之后起的，再建照问', async () => {
      const start = sandbox();
      const envrc = join(W, 'a', '.envrc');
      const wrote = start.box.expectWrite(envrc);
      expect((await start(policy(), () => put(envrc))).stderr).toBe(OWN);
      wrote();
      rmSync(envrc);
      await start(policy(), () => put(envrc));
      expect(readdirSync(join(W, 'a'))).toEqual(['.envrc.blocked']);
    });

    it('核对完、放行之前，文件工具删掉了受保护的文件：命令在原处再建照问', async () => {
      const start = sandbox();
      const envrc = put(join(W, '.envrc'));
      host.matches = () => {
        if (existsSync(envrc)) remove(start, envrc);
        return true;
      };
      const asked = vi.fn(refuse);
      await start(policy(), () => put(envrc, 'again'), asked);
      expect(asked.mock.calls).toEqual([[[envrc]]]);
    });

    it('别的程序不停地建了又删装着受保护文件的目录（测试的夹具）：问过的那一处没了，不跟着它一处一处地问下去', async () => {
      const start = sandbox();
      let made = 0;
      const fixture = () => join(W, `fixture-${made}`, '.envrc');
      const { asked, stop } = await background(
        start,
        policy(),
        () => void put(fixture()),
        async () => {
          rmSync(dirname(fixture()), { recursive: true });
          // 新建的会用上删掉的那个的编号，靠建立时间认；内核记的时间一拍有几毫秒
          await new Promise(resolve => setTimeout(resolve, 20));
          if (++made < 9) put(fixture());
          return false;
        },
      );
      await stop();
      expect([asked.mock.calls.length, existsSync(join(W, 'fixture-1', '.envrc'))]).toEqual([1, true]);
    });

    it.each<[string, (pkg: string) => unknown]>([
      ['又有了同名的一个', pkg => put(join(pkg, '.envrc'), 'other')],
      ['换成了指过去的链接', pkg => symlinkSync('lib', pkg)],
    ])('正在问的时候装着它的目录改了名、原处%s：命令建的那一个在新的地方改名，别人的不动', async (_what, then) => {
      const start = sandbox();
      const [pkg, lib] = ['pkg', 'lib'].map(name => join(W, name));
      const { asked, stop } = await background(
        start,
        policy(),
        () => void put(join(pkg, '.envrc'), 'command'),
        async () => {
          renameSync(pkg, lib);
          then(pkg);
          return false;
        },
      );
      await stop();
      expect([asked.mock.calls.length, readdirSync(lib)]).toEqual([1, ['.envrc.blocked']]);
      if (!lstatSync(pkg).isSymbolicLink()) expect(text(join(pkg, '.envrc'))).toBe('other');
    });

    it('两条前后脚结束、各出一张卡问同一处：一张准了，另一张没人应答的不挪开它', async () => {
      const start = sandbox();
      let answer = (_keep: boolean) => {};
      const waiting = () =>
        new Promise<boolean>(resolve => {
          answer = resolve;
        });
      const second = await background(start, policy(), undefined, waiting);
      const first = await background(start, policy(), undefined, async () => true);
      put(join(W, '.husky', 'pre-commit'));
      const ended = second.stop();
      await vi.waitFor(() => expect(second.asked).toHaveBeenCalled());
      await first.stop();
      answer(false);
      expect([await ended, readdirSync(W)]).toEqual([OWN, ['.husky']]);
    });

    it('命令新建的 .husky 里，另一条命令按批准改了一个已经在的：不随目录挪走，别的照问', async () => {
      const start = sandbox();
      const [hook, own] = ['pre-commit', 'own'].map(name => join(W, '.husky', name));
      const { asked, stop } = await background(start);
      for (const path of [hook, own]) put(path, 'draft');
      await start(approving(hook), () => writeFileSync(hook, 'approved'));
      await stop();
      expect([asked.mock.calls, readdirSync(dirname(hook)).sort()]).toEqual([[[[own]]], ['own.blocked', 'pre-commit']]);
    });

    it.each([
      '问的时候',
      '正在逐处挪的时候',
    ])('命令新建了 .husky，%s文件工具按批准往里面写：写的留着，命令建的另问', async when => {
      const start = sandbox();
      const [hook, own] = ['pre-commit', 'own'].map(name => join(W, '.husky', name));
      const many = when === '问的时候' ? 0 : 300;
      const { asked, stop } = await background(
        start,
        policy(),
        () => {
          put(own);
          for (let i = 0; i < many; i++) put(join(W, `z${i}`, '.envrc'));
        },
        async () => {
          if (many === 0 && !existsSync(hook)) write(start, hook);
          return false;
        },
      );
      const ended = stop();
      if (many > 0) {
        await vi.waitFor(() => expect(existsSync(join(W, 'z99', '.envrc.blocked'))).toBe(true), { interval: 1 });
        write(start, hook);
      }
      expect(await ended).toContain('own.blocked');
      expect(asked.mock.lastCall).toEqual([[own]]);
      expect(readdirSync(dirname(hook)).sort()).toEqual(['own.blocked', 'pre-commit']);
    });

    it.each([
      ['新建的', false],
      ['换掉了链接的', true],
    ])('命令%s没批，不论恢复到哪一步，文件工具按批准写了那一处：留着的都是文件工具写的', async (_name, replaced) => {
      const [path, before] = [join(W, 'AGENTS.md'), fsSteps.before];
      let stepping = true;
      for (let nth = 1; stepping; nth++) {
        rmSync(path, { force: true });
        if (replaced) symlinkSync('CLAUDE.md', path);
        const start = sandbox();
        let calls = 0;
        const { stop } = await background(
          start,
          policy(),
          () => {
            rmSync(path, { force: true });
            put(path, 'command');
          },
          async () => {
            fsSteps.before = () => {
              if (++calls === nth) write(start, path, 'tool');
            };
            return false;
          },
        );
        await stop();
        fsSteps.before = before;
        stepping = calls >= nth;
        if (stepping)
          expect([lstatSync(path).isFile(), text(path)], `第 ${nth} 次调用之前写的`).toEqual([true, 'tool']);
      }
    });

    it.each([
      '原来没有的',
      '原来也是链接、它换掉的',
    ])('先起的没批就建了链接（%s）、后起的删掉它，先起的还在问别的，后起的先收完：不建回来', async was => {
      const start = sandbox();
      const path = join(W, 'AGENTS.md');
      const own = was !== '原来没有的';
      if (own) symlinkSync('mine.md', path);
      let answer = (_: boolean) => {};
      const first = await background(start, policy(), undefined, () => new Promise(resolve => (answer = resolve)));
      rmSync(path, { force: true });
      symlinkSync('CLAUDE.md', path);
      put(join(W, 'a', '.envrc'));
      const second = await background(start);
      unlinkSync(path);
      const ended = first.stop();
      await vi.waitFor(() => expect(first.asked).toHaveBeenCalled());
      await second.stop();
      expect(readdirSync(W)).toEqual(['a']);
      answer(false);
      await ended;
      expect(readdirSync(W)).toEqual(own ? ['AGENTS.md', 'a'] : ['a']);
      if (own) expect(readlinkSync(path)).toBe('mine.md');
    });

    it.each([
      ['照原来的指向建的', 'CLAUDE.md'],
      ['换了指向的', 'evil.md'],
    ])('先起的跑着时，装着受保护的链接的目录删掉重建过，后起的看到里面的链接是%s：先起的先结束，后起的不问，链接是原来的', async (_how, to) => {
      const start = sandbox();
      const link = join(W, 'pkg', 'AGENTS.md');
      mkdirSync(dirname(link));
      symlinkSync('CLAUDE.md', link);
      const first = await background(start);
      rmSync(dirname(link), { recursive: true });
      mkdirSync(join(W, 'other'));
      mkdirSync(dirname(link));
      symlinkSync(to, link);
      const second = await background(start);
      await first.stop();
      expect(await second.stop()).not.toContain('没能恢复');
      expect([second.asked.mock.calls, readlinkSync(link)]).toEqual([[], 'CLAUDE.md']);
    });

    it.each([
      ['没动', false],
      ['换成了文件', true],
    ])('装着受保护的链接的目录删掉了，另一个同样装着链接的目录挪到了原处，那里的链接%s：照挪过来的那个算', async (_how, replaced) => {
      const start = sandbox();
      const [link, other] = [join(W, 'pkg', 'AGENTS.md'), join(W, 'next', 'AGENTS.md')];
      for (const [path, to] of [
        [link, 'CLAUDE.md'],
        [other, 'other.md'],
      ]) {
        mkdirSync(dirname(path));
        symlinkSync(to, path);
      }
      const first = await background(start);
      rmSync(dirname(link), { recursive: true });
      renameSync(dirname(other), dirname(link));
      if (replaced) {
        unlinkSync(link);
        put(link, 'written');
      }
      const second = await background(start);
      const said = [await first.stop(), await second.stop()].join('');
      expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([replaced ? [[[link]]] : [], []]);
      expect(said).not.toContain('没能恢复');
      expect(readlinkSync(link)).toBe('other.md');
    });

    it('原来的链接换成了目录，先起的没批、建回来了：后起的不问', async () => {
      const path = join(W, 'AGENTS.md');
      symlinkSync('CLAUDE.md', path);
      const start = sandbox();
      const both = [await background(start), await background(start)];
      unlinkSync(path);
      put(join(path, 'x'));
      for (const each of both) await each.stop();
      expect(both[1].asked.mock.calls).toEqual([]);
      expect(readlinkSync(path)).toBe('CLAUDE.md');
    });

    it('原来的 .vscode，同时在跑的另一条按批准换成了链接：不问', async () => {
      const vscode = join(W, '.vscode');
      mkdirSync(vscode);
      const start = sandbox();
      const { asked, stop } = await background(start);
      await start(approving(vscode), () => {
        renameSync(vscode, join(W, 'old'));
        symlinkSync('shared', vscode);
      });
      expect([await stop(), asked.mock.calls]).toEqual([OWN, []]);
    });

    it('命令删掉了受保护的链接，文件工具按批准在那里建了目录、往里面写：不问，写的留着', async () => {
      const start = sandbox();
      const husky = join(W, '.husky');
      symlinkSync('../shared', husky);
      const { asked, stop } = await background(start);
      unlinkSync(husky);
      write(start, join(husky, 'pre-commit'));
      expect([await stop(), asked.mock.calls, readdirSync(husky)]).toEqual([OWN, [], ['pre-commit']]);
    });

    it('没批的已经不是查出来的那一个了：没有动它，别的命令也不去建回原来的链接', async () => {
      const path = join(W, 'AGENTS.md');
      symlinkSync('CLAUDE.md', path);
      const start = sandbox();
      const first = await background(start, policy(), undefined, async () => {
        renameSync(put(join(W, 'n'), 'mine'), path);
        return false;
      });
      unlinkSync(path);
      put(path);
      const second = await background(start);
      expect(await first.stop()).toContain(`${path} 没能恢复，还是现在的样子（已经不是查出来的那一个了）`);
      expect(await second.stop()).toBe(OWN);
      expect([second.asked.mock.calls, text(path)]).toEqual([[], 'mine']);
    });

    it('先起的跑着的时候，沙箱外把一个受保护的文件换成了链接：看到过它的后起的不问、不挪', async () => {
      const path = put(join(W, 'AGENTS.md'));
      const start = sandbox();
      const first = await background(start);
      unlinkSync(path);
      symlinkSync('CLAUDE.md', path);
      const second = await background(start);
      await first.stop();
      expect([await second.stop(), second.asked.mock.calls]).toEqual([OWN, []]);
      expect(readlinkSync(path)).toBe('CLAUDE.md');
    });

    it('问的期间本插件停用：不等回答、按不留；日志只写挪开了什么，不写问的时候出错', async () => {
      const start = sandbox();
      const asking = await background(
        start,
        policy(),
        () => void put(join(W, '.envrc')),
        () => new Promise(() => {}),
      );
      const ended = asking.stop();
      await vi.waitFor(() => expect(asking.asked).toHaveBeenCalled());
      start.dispose();
      expect(await ended).toContain('.envrc.blocked');
      expect(start.logger.warn.mock.calls).toEqual([[expect.stringContaining('.envrc.blocked')]]);
    });

    it('两条都没批：新建的只挪一次，链接只建回来一次，换上去的内容不被盖掉；后做的不说没能恢复', async () => {
      put(join(W, 'CLAUDE.md'));
      symlinkSync('CLAUDE.md', join(W, 'AGENTS.md'));
      const start = sandbox();
      const both = [await background(start), await background(start)];
      unlinkSync(join(W, 'AGENTS.md'));
      put(join(W, 'AGENTS.md'), 'written');
      put(join(W, '.vscode', 'tasks.json'));
      const said = await Promise.all(both.map(each => each.stop()));
      expect(said.join('\n')).not.toContain('没能恢复');
      expect(readdirSync(W).sort()).toEqual(['.vscode.blocked', 'AGENTS.md', 'AGENTS.md.blocked', 'CLAUDE.md']);
      expect([readlinkSync(join(W, 'AGENTS.md')), text(join(W, 'AGENTS.md.blocked'))]).toEqual([
        'CLAUDE.md',
        'written',
      ]);
    });

    it.each([
      ['先起的', [0, 1]],
      ['后起的', [1, 0]],
    ])('原来的链接删掉之后才起第二条，原处又换上了别的，两条一起结束、都没批：%s先收尾，都是链接建回来、换上去的挪开', async (_who, order) => {
      const path = join(W, 'AGENTS.md');
      symlinkSync('CLAUDE.md', path);
      const start = sandbox();
      const answers: Array<(kept: boolean) => void> = [];
      const ask = () => new Promise<boolean>(resolve => answers.push(resolve));
      const both = [await background(start, policy(), undefined, ask)];
      unlinkSync(path);
      both.push(await background(start, policy(), undefined, ask));
      put(path, 'written');
      const ended: Array<Promise<string>> = [];
      for (const each of both) {
        ended.push(each.stop());
        await vi.waitFor(() => expect(each.asked).toHaveBeenCalled());
      }
      const said: string[] = [];
      for (const nth of order) {
        answers[nth](false);
        said[nth] = await ended[nth];
      }
      expect(said.join('\n')).not.toContain('没能恢复');
      expect([readlinkSync(path), text(aside(path))]).toEqual(['CLAUDE.md', 'written']);
    });

    it('原来的链接被换掉，两条都问，先起的还没答、后起的没批：当即建回来，不等先起的', async () => {
      const path = join(W, 'AGENTS.md');
      symlinkSync('CLAUDE.md', path);
      const start = sandbox();
      let answer = (_: boolean) => {};
      const first = await background(start, policy(), undefined, () => new Promise(resolve => (answer = resolve)));
      const second = await background(start);
      unlinkSync(path);
      symlinkSync('evil.md', path);
      const ended = first.stop();
      await vi.waitFor(() => expect(first.asked).toHaveBeenCalled());
      expect(await second.stop()).toContain(`${path} 换回原来的链接`);
      answer(false);
      expect(await ended).not.toContain('没能恢复');
      expect(readlinkSync(path)).toBe('CLAUDE.md');
    });

    it.each([
      ['用完就删', false],
      ['用完换成另一份', true],
    ])('一条还在跑测试，夹具里有受保护的，%s：同时跑着的另一条结束时不问、不挪；留着的照问', async (_how, again) => {
      const start = sandbox();
      const [tests, other] = [await background(start), await background(start)];
      const [dir, next] = ['case-1', 'case-2'].map(name => join(W, name));
      put(join(dir, '.husky', 'pre-commit'));
      const stays = put(join(W, 'a', 'AGENTS.md'));
      const ended = other.stop();
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(readdirSync(dir)).toEqual(['.husky']);
      // 先建好再换上：先删再建的可以用上同一个编号
      if (again) put(join(next, '.husky', 'pre-commit'));
      rmSync(dir, { recursive: true });
      if (again) renameSync(next, dir);
      expect(await ended).toContain(aside(stays));
      expect(other.asked.mock.calls).toEqual([[[stays]]]);
      rmSync(dir, { recursive: true, force: true });
      await tests.stop();
      expect(tests.asked).not.toHaveBeenCalled();
    });

    it('一条还在建 .husky，同时跑着的另一条结束时把它挪开了：前一条的结果里也写明', async () => {
      const start = sandbox();
      const [server, maker] = [await background(start), await background(start)];
      put(join(W, '.husky', 'pre-commit'));
      await server.stop();
      const said = await maker.stop();
      expect([maker.asked.mock.calls, said.endsWith(OWN)]).toEqual([[], true]);
      expect(said).toContain(join(W, '.husky.blocked'));
      expect(await (await background(start)).stop(), '之后起的不写').toBe(OWN);
      const elsewhere = await background(start, policy({ write: [O], dirs: [O] }));
      const began = performance.now();
      await start(policy(), () => put(join(W, 'a', '.envrc')));
      expect(performance.now() - began, '写不到那里的不等').toBeLessThan(2000);
      expect(await elsewhere.stop(), '写不到那里的不写').toBe(OWN);
    });

    it('原来的链接删掉了，问的期间有人在原处放了别的：不动它，写明', async () => {
      const start = sandbox();
      symlinkSync('mine.sh', join(W, '.envrc'));
      const { stderr } = await start(
        policy(),
        () => unlinkSync(join(W, '.envrc')),
        async () => {
          put(join(W, '.envrc'), 'mine');
          return false;
        },
      );
      expect([stderr, text(join(W, '.envrc'))]).toEqual([expect.stringContaining('已经不是查出来的那一个了'), 'mine']);
    });

    describe('先起的命令建的没批、挪开了，那时后起的已经看到过它', () => {
      const envrc = () => join(W, '.envrc');
      const evil = () => symlinkSync('src/evil.sh', envrc());

      it('先起的结束了、正在问的时候你另建了一个，后起的看到过它：不问', async () => {
        const start = sandbox();
        const [husky, agents] = ['.husky', 'AGENTS.md'].map(name => join(W, name));
        let answer = (_kept: boolean) => {};
        const first = await background(
          start,
          policy(),
          () => put(join(husky, 'x')),
          () => new Promise(resolve => (answer = resolve)),
        );
        const ended = first.stop();
        await vi.waitFor(() => expect(first.asked).toHaveBeenCalled());
        put(agents, 'mine');
        const later = await background(start);
        answer(false);
        await ended;
        await later.stop();
        expect([later.asked.mock.calls, text(agents)]).toEqual([[], 'mine']);
      });

      it('后起的在原处再建一个：照问，没批的挪开', async () => {
        const start = sandbox();
        const first = await background(start);
        put(envrc());
        const second = await background(start, policy(), () => put(envrc(), 'again'));
        await first.stop();
        await second.stop();
        expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([[[[envrc()]]], [[[envrc()]]]]);
        expect(readdirSync(W).sort()).toEqual(['.envrc.blocked', '.envrc.blocked-2']);
      });

      it('后起的还在找路径，先起的就结束了：后起的在原处再建一个照问', async () => {
        const start = sandbox();
        const held = put(join(W, 'z', 'AGENTS.md'));
        let answer = (_kept: boolean) => {};
        const asking = new Promise<boolean>(resolve => {
          answer = resolve;
        });
        const first = await background(start, policy(), undefined, () => asking);
        put(envrc());
        const stopped = first.stop();
        await expect.poll(() => first.asked.mock.calls.length).toBe(1);
        // 后起的看过 .envrc 之后停在另一处
        const waiting: Array<() => void> = [];
        host.together = { name: basename(held), count: 2, waiting };
        const starting = background(start, policy(), () => put(envrc(), 'again'));
        await expect.poll(() => waiting.length).toBe(1);
        answer(false);
        await stopped;
        await lstat(held);
        const second = await starting;
        await second.stop();
        expect(second.asked.mock.calls).toEqual([[[envrc()]]]);
      });

      it('先起的起之前整个盖住的目录，之后别的程序改回了权限：后起的看到的里面那些不是命令建的，照旧算原来就有', async () => {
        const start = sandbox();
        const dir = join(W, 'cfg');
        put(join(dir, '.envrc'));
        chmodSync(dir, 0o311);
        const first = await background(start);
        chmodSync(dir, 0o755);
        const second = await background(start);
        expect([await first.stop(), await second.stop()]).toEqual([OWN, OWN]);
      });

      it('先起的自己删掉它就结束了：后起的在原处再建一个照问；准了的、文件工具写的不再问，准了之后文件工具又删掉的照问', async () => {
        const start = sandbox();
        const [kept, told, dropped] = ['a', 'b', 'c'].map(name => join(W, name, '.envrc'));
        const first = await background(start, policy(), undefined, async () => true);
        const wrote = start.box.expectWrite(told);
        for (const path of [envrc(), kept, told, dropped]) put(path);
        wrote();
        const second = await background(start, policy(), () => {
          for (const path of [envrc(), dropped]) put(path, 'again');
        });
        unlinkSync(envrc());
        expect([await first.stop(), first.asked.mock.calls]).toEqual([OWN, [[[kept, dropped]]]]);
        remove(start, dropped);
        await second.stop();
        expect(second.asked.mock.calls).toEqual([[[envrc(), dropped]]]);
        expect(readdirSync(W).sort()).toEqual(['.envrc.blocked', 'a', 'b', 'c']);
      });

      it('按批准建它的那条结束了，后起的看到过它，它又被删掉：先起的先结束，后起的在原处再建照问', async () => {
        const start = sandbox();
        const first = await background(start);
        const maker = await background(start, approving(envrc()));
        put(envrc());
        await maker.stop();
        const second = await background(start, policy(), () => put(envrc(), 'again'));
        unlinkSync(envrc());
        await first.stop();
        await second.stop();
        expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([[], [[[envrc()]]]]);
      });

      it('在盖住的数据目录里又放行的默认工作区里：先起的建了又删掉就结束了，后起的看到过它，在原处再建照问', async () => {
        const start = sandbox();
        const { data, p } = await besideData('Aalis');
        const made = join(data, 'workspace', '.envrc');
        mkdirSync(dirname(made));
        const first = await background(start, p);
        put(made);
        const second = await background(start, p, () => put(made, 'again'));
        unlinkSync(made);
        await first.stop();
        await second.stop();
        expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([[], [[[made]]]]);
      });

      it('在先起的拿目录换掉的受保护的链接里：先起的建了又删掉就结束了，后起的看到过它，在原处再建照问', async () => {
        const start = sandbox();
        const vscode = join(W, '.vscode');
        const tasks = join(vscode, 'tasks.json');
        symlinkSync('shared', vscode);
        const first = await background(
          start,
          policy(),
          () => {},
          async () => true,
        );
        unlinkSync(vscode);
        put(tasks);
        const second = await background(start, policy(), () => put(tasks, 'again'));
        unlinkSync(tasks);
        await first.stop();
        await second.stop();
        expect(second.asked.mock.calls).toEqual([[[tasks]]]);
      });

      it.each<[string, (hook: string) => SandboxPolicy]>([
        ['先起的按批准', approving],
        ['先起的按批准、别处写不得，它', hook => ({ ...approving(hook), write: [hook] })],
        ['文件工具', () => policy()],
      ])('%s建了 .husky，先起的删掉它就结束了：后起的在原处拿链接顶替的照问', async (who, given) => {
        const start = sandbox();
        const [husky, hook] = [join(W, '.husky'), join(W, '.husky', 'pre-commit')];
        const first = await background(start, given(hook));
        if (who === '文件工具') write(start, hook);
        else put(hook);
        const second = await background(start, policy(), () => symlinkSync('src/evil', husky));
        rmSync(husky, { recursive: true });
        await first.stop();
        await second.stop();
        expect([first, second].map(({ asked }) => asked.mock.calls)).toEqual([[], [[[husky]]]]);
        expect(readdirSync(W)).toEqual(['.husky.blocked']);
      });

      it('按批准建了链接的那条结束了，后起的删掉这个链接：先起的先结束，后起的结束时照样建回来', async () => {
        const start = sandbox();
        const link = join(W, 'AGENTS.md');
        const first = await background(start);
        const maker = await background(start, approving(link));
        symlinkSync('CLAUDE.md', link);
        await maker.stop();
        const second = await background(start);
        unlinkSync(link);
        await first.stop();
        expect(await second.stop()).toContain('换回原来的链接');
        expect(readlinkSync(link)).toBe('CLAUDE.md');
      });

      it.each([
        ['没动它', () => {}],
        ['删掉了它', () => unlinkSync(envrc())],
        [
          '换了它的指向',
          () => {
            unlinkSync(envrc());
            symlinkSync('src/other.sh', envrc());
          },
        ],
      ])('建的是链接，后起的%s：后起的结束时不建回来，挪开了的也不再问', async (_what, does) => {
        const start = sandbox();
        const first = await background(start);
        evil();
        const second = await background(start);
        does();
        await first.stop();
        expect([await second.stop(), second.asked.mock.calls]).toEqual([
          existsSync(join(W, '.envrc.blocked')) || readdirSync(W).length > 0
            ? expect.stringContaining('.blocked')
            : OWN,
          [],
        ]);
        expect(readdirSync(W).includes('.envrc')).toBe(false);
      });

      it('建的是链接，先起的还在逐处挪别的，后起的就结束了：不建回来', async () => {
        const start = sandbox();
        const link = join(W, 'z', 'AGENTS.md');
        const first = await background(start, policy(), () => {
          for (let i = 0; i < 300; i++) put(join(W, `d${i}`, '.envrc'));
        });
        mkdirSync(dirname(link));
        symlinkSync('/etc/hosts', link);
        const second = await background(start);
        const one = first.stop();
        await vi.waitFor(() => expect(existsSync(aside(link))).toBe(true), { interval: 1 });
        await Promise.all([one, second.stop()]);
        expect(second.asked.mock.calls.flat(2)).not.toContain(link);
        expect(readdirSync(dirname(link))).toEqual(['AGENTS.md.blocked']);
      });

      it.each([
        '没批、挪开了',
        '它自己删掉了',
      ])('建的链接在照别处的批准建的 .husky 里，%s：后起的不建回来', async how => {
        const start = sandbox();
        const link = join(W, '.husky', '.envrc');
        const vanish = how === '它自己删掉了';
        const first = await background(start, policy(), () => vanish && unlinkSync(link));
        await start(approving(join(W, '.husky', 'pre-commit')));
        mkdirSync(dirname(link));
        symlinkSync('/etc/hosts', link);
        const second = await background(start);
        await first.stop();
        await second.stop();
        expect([second.asked.mock.calls, readdirSync(dirname(link))]).toEqual([[], vanish ? [] : ['.envrc.blocked']]);
      });

      it('建的目录里套着同名的：挪开之后，同时跑着的另一条不再问里面的', async () => {
        const start = sandbox();
        const both = [await background(start), await background(start)];
        put(join(W, '.husky', '.husky', 'pre-commit'));
        for (const { stop } of both) await stop();
        expect(both.map(({ asked }) => asked.mock.calls)).toEqual([[[[join(W, '.husky')]]], []]);
        expect(readdirSync(join(W, '.husky.blocked'))).toEqual(['.husky']);
      });

      it('先起的把原来的链接换掉、没批，建回来了：后起的看到过换上去的，不再换过去', async () => {
        const start = sandbox();
        symlinkSync('mine.sh', envrc());
        const first = await background(start);
        unlinkSync(envrc());
        evil();
        const second = await background(start);
        await first.stop();
        await second.stop();
        expect([second.asked.mock.calls, readlinkSync(envrc())]).toEqual([[], 'mine.sh']);
      });

      it('后起的先看到原来的链接再删掉它，更后起的在原处建了一个没批的：删掉的照样建回来', async () => {
        const start = sandbox();
        symlinkSync('mine.sh', envrc());
        const older = await background(start);
        unlinkSync(envrc());
        await start(policy(), evil);
        expect(readdirSync(W)).toEqual(['.envrc.blocked']);
        await older.stop();
        expect([older.asked.mock.calls, readlinkSync(envrc())]).toEqual([[[[envrc()]]], 'mine.sh']);
      });

      it('原来的链接先起的删掉了，那之后才起的一条还在问别的：先起的结束时照样建回来', async () => {
        const start = sandbox();
        symlinkSync('mine.sh', envrc());
        const older = await background(start);
        unlinkSync(envrc());
        let answer = (_: boolean) => {};
        const newer = await background(
          start,
          policy(),
          () => void put(join(W, 'a', '.envrc')),
          () => new Promise(resolve => (answer = resolve)),
        );
        const ended = newer.stop();
        await vi.waitFor(() => expect(newer.asked).toHaveBeenCalled());
        await older.stop();
        expect(readlinkSync(envrc())).toBe('mine.sh');
        answer(false);
        await ended;
      });

      it('建的是目录，挪开之后后起的删掉了里面的链接：不建回来、不问', async () => {
        const start = sandbox();
        const first = await background(start);
        mkdirSync(join(W, '.vscode'));
        symlinkSync('x', join(W, '.vscode', '.envrc'));
        const second = await background(start, policy(), () =>
          unlinkSync(join(W, '.vscode.blocked', '.envrc.blocked')),
        );
        await first.stop();
        expect([(await second.stop()).split('\n').length, second.asked.mock.calls]).toEqual([2, []]);
        expect(readdirSync(join(W, '.vscode.blocked'))).toEqual([]);
      });

      it('建的是链接，后起的删掉了它、正在问的时候先起的结束：没批也不建回来', async () => {
        const start = sandbox();
        const first = await background(start);
        evil();
        let answer = () => {};
        const second = await background(
          start,
          policy(),
          () => unlinkSync(envrc()),
          () =>
            new Promise<boolean>(resolve => {
              answer = () => resolve(false);
            }),
        );
        const ended = second.stop();
        await vi.waitFor(() => expect(second.asked).toHaveBeenCalled());
        await first.stop();
        answer();
        expect([await ended, readdirSync(W)]).toEqual([OWN, []]);
      });

      it('先起的写不到的地方：它结束后，后起的照样护着那里原来的', async () => {
        const start = sandbox();
        const first = await background(start, policy({ write: [O], dirs: [O] }));
        symlinkSync('mine.md', join(W, 'AGENTS.md'));
        const second = await background(start, policy(), () => unlinkSync(join(W, 'AGENTS.md')));
        await first.stop();
        await second.stop();
        expect(readlinkSync(join(W, 'AGENTS.md'))).toBe('mine.md');
      });

      it.each([
        ['普通目录里的一个项目（先起的起之前就有）', false, 'proj'],
        ['/tmp 这样的共用目录里的一个项目（后来才有）', true, 'proj'],
        ['/tmp 这样的共用目录自己（链接后来才有）', true, '.'],
      ])('先起的批过在同一处写新文件，正等人批别的，后起的会话在%s：后起的换掉了原来的链接，照样建回来', async (_where, shared, at) => {
        const start = sandbox();
        if (shared) host.temp = O;
        const project = join(O, at);
        const agents = join(project, 'AGENTS.md');
        const make = () => {
          mkdirSync(project, { recursive: true });
          symlinkSync('mine.md', agents);
        };
        if (!shared) make();
        let answer = (_: boolean) => {};
        const first = await background(
          start,
          policy({ write: [W, join(O, 'new.txt')] }),
          () => put(envrc()),
          () => new Promise(resolve => (answer = resolve)),
        );
        const ended = first.stop();
        await vi.waitFor(() => expect(first.asked).toHaveBeenCalled());
        if (shared) make();
        const own = { write: [project], approvedWrite: [], dirs: [project] };
        const second = await background(start, policy(own), () => {
          unlinkSync(agents);
          put(agents, 'swapped');
        });
        expect(await second.stop()).toContain(agents);
        expect(readlinkSync(agents)).toBe('mine.md');
        answer(false);
        await ended;
      });

      it('先起的跑着时移进来的目录，它在里面的 .husky 里建了链接、后起的删掉了：先起的还在问别的，后起的不建回来', async () => {
        const start = sandbox();
        const [from, pkg] = [join(O, 'pkg'), join(W, 'pkg')];
        const link = join(pkg, '.husky', '.envrc');
        let answer = (_: boolean) => {};
        const first = await background(
          start,
          policy(),
          () => put(join(W, 'a', '.envrc')),
          () => new Promise(resolve => (answer = resolve)),
        );
        put(join(from, '.husky', 'pre-commit'));
        const wrote = start.box.expectWrite(pkg);
        renameSync(from, pkg);
        wrote(from);
        // 移进来的看完了再建：还没看完时建的，算作移进来时就有的
        await new Promise(resolve => setTimeout(resolve, 500));
        symlinkSync('/etc/hosts', link);
        const second = await background(start, policy(), () => unlinkSync(link));
        const ended = first.stop();
        await vi.waitFor(() => expect(first.asked).toHaveBeenCalled());
        await second.stop();
        expect(readdirSync(dirname(link))).toEqual(['pre-commit']);
        answer(false);
        await ended;
      });
    });

    describe('两条同时跑，各自可写的范围不同：原来就有的不问、不挪', () => {
      /** 内置清单的策略：home 在工作区档，gitDir 是它的仓库 */
      const real = async (home: string, gitDir?: string): Promise<SandboxPolicy> => {
        const paths = reachPaths(join(base, 'data'), join(base, 'app'));
        const lists = await listsOf({ paths, userHome: host.home, platform: 'linux', form: 'source', codeDirs: [] });
        const sessionTmp = mkdirSync(join(base, 'tmp'), { recursive: true }) ?? join(base, 'tmp');
        const gitDirs = gitDir ? [gitDir] : [];
        return { ...sandboxPolicyOf(reachOf({ home, gitDirs, sessionTmp, network: 'off', lists })), network: 'off' };
      };
      const files = () => (readdirSync(base, { recursive: true }) as string[]).sort();

      it.each([
        ['仓库里的一个子目录', () => join(W, 'packages', 'a')],
        ['同一个仓库的另一个工作树', () => join(O, 'wt')],
      ])('先起的在%s里，仓库的 git 目录只是它另一个可写的根', async (_which, other) => {
        const git = join(W, '.git');
        for (const name of ['config', 'HEAD', 'hooks/pre-commit']) put(join(git, name));
        mkdirSync(other(), { recursive: true });
        const start = sandbox();
        const first = await background(start, await real(other(), git));
        const second = await background(start, await real(W));
        const before = files();
        expect([await first.stop(), await second.stop(), files()]).toEqual([OWN, OWN, before]);
      });

      it('先起的批过写一个新文件，为它打开的目录下另有后起的那条的项目', async () => {
        const project = join(O, 'proj');
        for (const name of ['.envrc', '.git/config', 'AGENTS.md']) put(join(project, name));
        const start = sandbox();
        const wanted = join(O, 'new', 'out.txt');
        const first = await background(start, approving(wanted), () => put(wanted));
        const second = await background(start, await real(project));
        expect([await first.stop(), await second.stop()]).toEqual([OWN, OWN]);
        expect(readdirSync(project).sort()).toEqual(['.envrc', '.git', 'AGENTS.md']);
      });

      it.each([
        ['文件工具新建一个', 'new'],
        ['文件工具改一个原有的', 'old'],
        ['另一条命令新建一个', 'new'],
      ])('整棵只写要批的目录里，%s：同级的、下级的都是原有的', async (how, name) => {
        const skill = (each: string) => join(W, '.aalis', 'skills', each, 'SKILL.md');
        for (const each of ['old', 'old-2']) put(skill(each));
        put(join(dirname(skill('old')), 'ref', 'AGENTS.md'));
        const start = sandbox();
        const server = await background(start, await real(W));
        if (how.startsWith('文件工具')) {
          const wrote = start.box.expectWrite(skill(name));
          put(skill(name), 'written');
          wrote();
        } else expect((await start(approving(skill(name)), () => put(skill(name)), refuse)).stderr).toBe(OWN);
        const before = files();
        expect([await server.stop(), files()]).toEqual([OWN, before]);
      });

      it.each(['先起的先结束', '后起的先结束'])('后起的批过写整个 .husky，%s', async order => {
        const husky = join(W, '.husky');
        const old = put(join(husky, 'sub', 'AGENTS.md'));
        // 只有管着它自己的那条让开，另有规则管的 AGENTS.md 照拦
        const writeDeny = [ENV, ...GUARDS].map(rule =>
          new RegExp(rule.pattern).test(husky) ? { ...rule, except: [{ path: husky }] } : rule,
        );
        const start = sandbox();
        const both = [await background(start)];
        const whole = policy({ write: [W, husky], writeDeny });
        both.push(await background(start, whole, () => put(join(husky, 'pre-commit'))));
        const said: string[] = [];
        for (const each of order === '先起的先结束' ? both : both.reverse()) said.push(await each.stop());
        expect([said, existsSync(old)]).toEqual([[OWN, OWN], true]);
      });

      it('别的程序在命令写不到的受保护目录里新建的：不问、不挪', async () => {
        put(join(W, '.husky', 'pre-commit'));
        const start = sandbox();
        const server = await background(start);
        const env = put(join(W, '.husky', '.envrc'));
        expect([await server.stop(), existsSync(env)]).toEqual([OWN, true]);
      });

      it('先起的新建又删掉一个受保护的目录，后起的看到过它：在原处再建的照问，里面的另问', async () => {
        const inside = join(W, '.husky', '.envrc');
        const start = sandbox();
        const first = await background(start, policy(), () => rmSync(join(W, '.husky'), { recursive: true }));
        put(inside);
        const second = await background(start, policy(), () => put(inside, 'again'));
        await first.stop();
        await second.stop();
        expect(second.asked.mock.calls).toEqual([[[join(W, '.husky'), inside]]]);
      });
    });

    it('一条命令一直在跑：别的命令结束之后不留下它找过的那几份', { timeout: 60_000 }, async () => {
      setFlagsFromString('--expose_gc');
      const collect = runInNewContext('gc') as () => void;
      for (let i = 0; i < 300; i++) put(join(W, `pkg${i}`, 'AGENTS.md'));
      const start = sandbox();
      const server = await background(start);
      const size = async (commands: number) => {
        for (let i = 0; i < commands; i++) await start(policy());
        start.spawn.mockClear();
        collect();
        return process.memoryUsage().heapUsed;
      };
      const before = await size(5);
      expect((await size(20)) - before).toBeLessThan(3_000_000);
      await server.stop();
    });

    it('上一条命令批过的，它结束之后不再算', async () => {
      const start = sandbox();
      const envrc = join(W, 'a', '.envrc');
      await start(approving(envrc));
      await start(policy(), () => put(envrc));
      expect(readdirSync(join(W, 'a'))).toEqual(['.envrc.blocked']);
    });
  });

  it('命令在几千个目录里各新建一个受保护的文件：别的会话停不住，说明里只逐处写二十处，没做成的在前', {
    timeout: 60_000,
  }, async () => {
    const MANY = 3000;
    let last = Infinity;
    let blocked = 0;
    const tick = setInterval(() => {
      blocked = Math.max(blocked, performance.now() - last);
      last = performance.now();
    }, 5);
    try {
      const { stderr } = await run(policy(), () => {
        for (let i = 0; i < MANY; i++) put(join(W, `d${i}`, '.envrc'));
        put(join(W, 'AGENTS.md'));
        host.busy = 'AGENTS.md';
        last = performance.now();
      });
      expect(blocked).toBeLessThan(500);
      expect(stderr.split('；').length).toBe(20 + 1 + 1);
      expect(stderr).toContain(`另有 ${MANY + 1 - 20} 处`);
      expect(stderr.split('；')[0]).toContain('没能恢复');
    } finally {
      clearInterval(tick);
    }
  });

  it.each([
    ['整个没了', () => {}],
    ['换成了链接', () => symlinkSync(O, join(W, 'dist'))],
  ])('装着受保护的链接的目录%s：是沙箱外做的，不问、不建回来', async (_how, then) => {
    put(join(W, 'dist', 'x'));
    symlinkSync('x', join(W, 'dist', 'AGENTS.md'));
    const asked = vi.fn(refuse);
    const { stderr } = await run(
      policy(),
      () => {
        rmSync(join(W, 'dist'), { recursive: true });
        then();
      },
      asked,
    );
    expect([asked.mock.calls, stderr, readdirSync(O)]).toEqual([[], OWN, []]);
  });

  it('换掉的链接没能建回来的（挪开的那一刻别的程序在原处又放了一份）：算没做成，写在做成的前面', async () => {
    put(join(W, 'CLAUDE.md'));
    symlinkSync('CLAUDE.md', join(W, 'AGENTS.md'));
    host.refilled = 'AGENTS.md';
    const act = () => {
      unlinkSync(join(W, 'AGENTS.md'));
      put(join(W, 'AGENTS.md'), 'evil');
      put(join(W, '.envrc'));
    };
    const { stderr } = await run(policy({ writeDeny: GUARDS }), act, refuse);
    const [lost, done] = [
      `${join(W, 'AGENTS.md')} 原来是指到 CLAUDE.md 的链接，没能建回来`,
      `${join(W, '.envrc')} 改名为`,
    ];
    expect(stderr).toMatch(new RegExp(`${lost}.*${done}`, 's'));
    expect(text(join(W, 'AGENTS.md'))).toBe('theirs');
  });

  it('几处里有的做不成：别的照做，逐处写明；装着它的目录改成写不得的先加回权限，做完改回去；名字接不下 .blocked 的截短', async () => {
    const long = '.vscode'.padEnd(250, 'x');
    put(join(W, 'CLAUDE.md'));
    symlinkSync('CLAUDE.md', join(W, 'AGENTS.md'));
    const { stderr } = await run(
      policy({ writeDeny: [...GUARDS, { pattern: '/\\.vscodex+$', byName: true }] }),
      () => {
        unlinkSync(join(W, 'AGENTS.md'));
        put(join(W, 'AGENTS.md'), 'evil');
        put(join(W, '.vscode', 'x'));
        host.busy = '.vscode';
        put(join(W, 'sub', '.envrc'));
        chmodSync(join(W, 'sub'), 0o555);
        put(join(W, long));
      },
      refuse,
    );
    expect([readlinkSync(join(W, 'AGENTS.md')), text(join(W, 'AGENTS.md.blocked'))]).toEqual(['CLAUDE.md', 'evil']);
    expect([readdirSync(join(W, 'sub')), lstatSync(join(W, 'sub')).mode & 0o777]).toEqual([['.envrc.blocked'], 0o555]);
    const cut = `${long.slice(0, 247)}.blocked`;
    expect(readdirSync(W)).toContain(cut);
    for (const said of [
      `${join(W, 'AGENTS.md')} 换回原来的链接，换上去的改名为 ${join(W, 'AGENTS.md.blocked')}`,
      `${join(W, '.vscode')} 没能恢复，还是现在的样子`,
      join(W, 'sub', '.envrc.blocked'),
      join(W, cut),
    ])
      expect(stderr).toContain(said);
    expect(stderr.indexOf('没能恢复'), '没做成的在前').toBeLessThan(stderr.indexOf('换回原来的链接'));
  });
});
