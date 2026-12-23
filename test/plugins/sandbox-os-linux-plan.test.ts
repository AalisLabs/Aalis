import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import { type SandboxPolicy, sandboxPolicyOf } from '../../packages/api-reach/src/index.js';
import type { SandboxCommand } from '../../packages/api-sandbox/src/index.js';
import { Bubblewrap, findBwrap } from '../../packages/plugin-sandbox-os/src/linux.js';
import type { Viewer } from '../../packages/plugin-sandbox-os/src/mounts.js';
import type { Guarded, Named } from '../../packages/plugin-sandbox-os/src/scan.js';
import { REFUSED } from '../../packages/plugin-sandbox-os/src/syscalls.js';
import { LISTS, reachOf } from '../fixtures/reach.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱按策略去哪里找、绑哪些路径，用替身代替找盘的几个函数：/run 下的目录、各处的 socket 与别的机器上才有的路径，真的
// 沙箱里（sandbox-os-bwrap）摆不出来
// ════════════════════════════════════════════════════════════

/** 盘上有的目录，与此刻有人在听的 socket */
const disk = vi.hoisted(() => ({ dirs: [] as string[], sockets: [] as string[] }));
const namedIn = vi.hoisted(() =>
  vi.fn<
    (
      area: string,
      hit: (path: string) => boolean,
      options?: { readonly signal?: AbortSignal; readonly skipped?: readonly string[] },
    ) => Promise<Named[]>
  >(),
);
/** 可写的地方里受保护的各项：命令起之前与结束后各找一次 */
const guardedIn = vi.hoisted(() => vi.fn<(roots: readonly string[]) => Promise<Guarded[]>>());
vi.mock('../../packages/plugin-sandbox-os/src/scan.js', async original => ({
  ...(await original<typeof import('../../packages/plugin-sandbox-os/src/scan.js')>()),
  namedIn,
  guardedIn,
  boundSockets: async () => disk.sockets,
  existing: async (paths: Iterable<string>, look: Viewer) =>
    [...new Set(paths)].flatMap(path => {
      const dir = disk.dirs.includes(path);
      return dir || disk.sockets.includes(path)
        ? [
            {
              path,
              dir,
              id: path,
              holder: dirname(path),
              born: 0n,
              ...(!dir && { standIn: '0_0_0' }),
              ...look(path, dir),
            },
          ]
        : [];
    }),
}));

// 挂上的核对只在真的 bubblewrap 上做得了（sandbox-os-bwrap），这里当作都对得上
vi.mock('../../packages/plugin-sandbox-os/src/gate.js', async original => ({
  ...(await original<typeof import('../../packages/plugin-sandbox-os/src/gate.js')>()),
  launch: async (
    proc: Pick<ProcessService, 'spawn'>,
    bwrap: string,
    { flags, command }: { readonly flags: readonly string[]; readonly command: readonly string[] },
    _mounted: unknown,
    options: SpawnOptions,
    current: () => boolean,
  ) => (current() ? proc.spawn(bwrap, [...flags, ...command], options) : undefined),
}));

/** 转到公网代理的 socket 放的目录 */
let workDir = '';
afterEach(() => rmSync(workDir, { recursive: true, force: true }));
beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-work-')));
  disk.dirs = [];
  disk.sockets = [];
  namedIn.mockReset().mockResolvedValue([]);
  guardedIn.mockReset().mockResolvedValue([]);
});

const POLICY: SandboxPolicy = {
  readDeny: [],
  write: [],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: [],
};

function sandbox() {
  const spawn = vi.fn(
    (_cmd: string, _args: readonly string[]) => ({ wait: async () => ({}), kill: () => true }) as SpawnHandle,
  );
  const bubblewrap = new Bubblewrap(
    { spawn } as Pick<ProcessService, 'spawn'>,
    silentLogger(),
    new AbortController().signal,
    '/opt/bin/bwrap',
    workDir,
  );
  /** 起一条命令等它结束，交回给 bubblewrap 的挂载：每段一条 */
  const run = async (
    over: Partial<SandboxPolicy>,
    PATH = '/usr/bin',
    approveCreated?: SandboxCommand['approveCreated'],
    env: Record<string, string> = {},
  ) => {
    const credential = { sandboxPolicy: () => ({ ...POLICY, ...over }) } as unknown as SandboxCommand['credential'];
    const command = { cmd: 'true', args: [], cwd: '/', credential, approveCreated };
    const { signal } = new AbortController();
    await (await bubblewrap.spawn({ command, env, PATH, toolchain: [], signal })).wait();
    const args = spawn.mock.lastCall![1].join(' ');
    return args.slice(0, args.indexOf(' --dev ')).split(/ (?=--)/);
  };
  return Object.assign(run, { close: () => bubblewrap.close(), spawn });
}

describe('不许用的系统调用', () => {
  /** 照过滤走一遍：交回它对这个架构上编号 call 的系统调用的处置 */
  const verdict = (arch: number, call: number): number => {
    let loaded = 0;
    for (let at = 0; ; at++) {
      const code = REFUSED.readUInt16LE(at * 8);
      const [yes, no] = REFUSED.subarray(at * 8 + 2);
      const k = REFUSED.readUInt32LE(at * 8 + 4);
      if (code === 0x06) return k;
      if (code === 0x20) loaded = k === 4 ? arch : call;
      if (code === 0x54) loaded = (loaded & k) >>> 0;
      if (code === 0x15) at += loaded === k ? yes : no;
      if (code === 0x35) at += loaded >= k ? yes : no;
    }
  };
  it.each([
    ['x86-64', 0xc000003e, 248, 165, 0],
    ['x86-64 的 x32', 0xc000003e, 248, 165, 0x40000000],
    ['x86', 0x40000003, 286, 21, 0],
    ['arm64', 0xc00000b7, 217, 40, 0],
    ['arm', 0x40000028, 309, 21, 0],
    ['riscv64', 0xc00000f3, 217, 40, 0],
    ['riscv32', 0x400000f3, 217, 40, 0],
    ['loong64', 0xc0000102, 217, 40, 0],
    ['ppc64le', 0xc0000015, 269, 21, 0],
    ['s390x', 0x80000016, 278, 21, 0],
    ['s390', 0x16, 278, 21, 0],
  ])('%s 上密钥环的三个与挂载的几个报没有权限，前后的照常', (_name, arch, addKey, mount, base) => {
    const refused = Array.from({ length: 600 }, (_, call) => call).filter(call => {
      const said = verdict(arch, base + call);
      expect([0x7fff0000, 0x00050001]).toContain(said);
      return said === 0x00050001;
    });
    const keyring = [addKey, addKey + 1, addKey + 2];
    // open_tree、move_mount、fsopen、fsconfig、fsmount、fspick 与 open_tree_attr，各架构上编号相同
    expect(refused).toEqual([mount, ...keyring, 428, 429, 430, 431, 432, 433, 467]);
  });
});

describe('Linux 沙箱排哪些路径', () => {
  it('/run 整个盖住，移动磁盘与 PATH 指到的看得到；别处的 socket 逐个盖住，放行的目录里的不盖', async () => {
    disk.dirs = ['/run', '/run/media', '/run/user/1000/tools/bin'];
    disk.sockets = ['/var/x.sock', '/tmp/mine/a.sock'];
    expect(await sandbox()({ unixSockets: ['/tmp/mine'] }, '/run/user/1000/tools/bin:/usr/bin')).toEqual([
      '--ro-bind / /',
      '--perms 0111',
      '--tmpfs /run',
      '--ro-bind-try /run/media /run/media',
      '--ro-bind-try /run/user/1000/tools/bin /run/user/1000/tools/bin',
      `--ro-bind ${join(workDir, '0_0_0')} /var/x.sock`,
      '--remount-ro /run',
    ]);
  });

  it('要盖的管道、socket 与进不去的目录：可写的根里的不盖（找过的旧结果里还有的），别处的盖', async () => {
    const found = ['/w/was-shut', '/w/pipe', '/home/x/shut', '/home/x/pipe'];
    disk.dirs = ['/w', ...found];
    namedIn.mockResolvedValueOnce(found.map(path => ({ path, cover: true, mountable: true })));
    expect((await sandbox()({ write: ['/w'] })).filter(mount => mount.startsWith('--tmpfs'))).toEqual([
      '--tmpfs /home/x/pipe',
      '--tmpfs /home/x/shut',
    ]);
  });

  it('名字写不出、绑不上的：在这个会话看不到的地方（别的窗口的文件夹）不碍事，在看得到的地方不起，写明哪一处', async () => {
    const run = sandbox();
    const readDeny = [{ path: '/places' }];
    namedIn.mockResolvedValue([{ path: '/places/other/.env\uFFFD', cover: false, mountable: false }]);
    await run({ readDeny });
    await expect(run({})).rejects.toThrow('沙箱盖不住 /places/other/.env\uFFFD');
  });

  it('要单独保护的位置太多：不起，写明可写的目录里几处、别处几处', { timeout: 120_000 }, async () => {
    const many = Array.from({ length: 3100 }, (_, i) => `/home/x/${i}`);
    disk.dirs = ['/w', ...many];
    namedIn.mockResolvedValueOnce(many.map(path => ({ path, cover: true, mountable: true })));
    await expect(sandbox()({ write: ['/w'] })).rejects.toThrow('可写的目录里 1 处，别处 3100 处');
  });

  it('bwrap 从守护进程的 PATH 里找绝对路径：相对的几项与不能执行的跳过，都没有时交回名字', async () => {
    const at = (name: string, mode: number) => {
      mkdirSync(join(workDir, name));
      writeFileSync(join(workDir, name, 'bwrap'), '', { mode });
      return join(workDir, name);
    };
    vi.stubEnv(
      'PATH',
      `${relative(process.cwd(), at('here', 0o755))}:${at('plain', 0o644)}:${at('first', 0o755)}:${at('second', 0o755)}`,
    );
    try {
      expect(await findBwrap()).toBe(join(workDir, 'first', 'bwrap'));
      vi.stubEnv('PATH', join(workDir, 'plain'));
      expect(await findBwrap()).toBe('bwrap');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bwrap 按绝对路径起；动态加载器认的变量不给它自己，进了沙箱再设，别的照给', async () => {
    const run = sandbox();
    await run({}, undefined, undefined, { PATH: '/w/bin', LD_PRELOAD: '/w/x.so', A: '1' });
    const [cmd, args, opts] = run.spawn.mock.lastCall as unknown as [string, string[], { env: Record<string, string> }];
    expect(cmd).toBe('/opt/bin/bwrap');
    expect(opts.env).toEqual({ PATH: '/w/bin', LD_PRELOAD: undefined, A: '1' });
    const at = args.indexOf('--setenv');
    expect(args.slice(at, at + 3)).toEqual(['--setenv', 'LD_PRELOAD', '/w/x.so']);
  });

  it('按名字读不得的：用户主目录、/etc 与规则锚着的目录里找，/proc 不找；没找成的命令不起，下一条只重找没找成的', async () => {
    const run = sandbox();
    const readDeny = [
      { under: '/srv/tools', rest: '^/key$' },
      { under: '/proc', rest: '^/x$' },
    ];
    const areas = () => namedIn.mock.calls.splice(0).map(([area]) => area);
    namedIn.mockRejectedValueOnce(new Error('EMFILE'));
    await expect(run({ readDeny })).rejects.toThrow('EMFILE');
    const home = realpathSync(homedir());
    expect(areas()).toEqual([home, '/etc', '/srv/tools']);
    await run({ readDeny });
    expect(areas()).toEqual([home]);
    await run({ readDeny });
    expect(areas()).toEqual([]);
  });

  it('套在别的里面的地方只找一遍：外面那一遍走到它不进去；里面套着的换了，外面的重找', async () => {
    const run = sandbox();
    const at = (under: string) => ({ under, rest: '^/key$' });
    const skipped = () => namedIn.mock.calls.splice(0).map(([area, , { skipped } = {}]) => [area, skipped]);
    await run({ readDeny: [at('/srv/tools'), at('/srv/tools/lib'), at('/srv/other')] });
    const home = realpathSync(homedir());
    expect(skipped()).toEqual([
      [home, []],
      ['/etc', []],
      ['/srv/tools', ['/srv/tools/lib']],
      ['/srv/tools/lib', []],
      ['/srv/other', []],
    ]);
    // 规则里又放行的一处也各自找；不再放行了，规则别的没变
    await run({ readDeny: [{ ...at('/srv/tools'), except: [{ path: '/srv/tools/share' }] }] });
    expect(skipped()).toContainEqual(['/srv/tools', ['/srv/tools/share']]);
    await run({ readDeny: [at('/srv/tools')] });
    expect(skipped()).toEqual([['/srv/tools', []]]);
  });

  it('会话的目录里、别处按具体位置写的规则：与主目录里怎么找无关，添了、换了不重找；主目录里的照找', async () => {
    const run = sandbox();
    const home = realpathSync(homedir());
    const areas = () => namedIn.mock.calls.splice(0).map(([area]) => area);
    const env = { pattern: '/\\.env(/|$)', byName: true as const };
    const project = join(home, 'proj');
    await run({ readDeny: [env], write: [project], dirs: [project] });
    expect(areas()).toContain(home);
    await run({
      readDeny: [env, { path: join(project, 'conf') }, { path: '/srv/x' }],
      write: [project],
      dirs: [project],
    });
    expect(areas()).not.toContain(home);
    // 批过读的一处，换了同样不重找
    for (const path of [join(project, 'conf'), join(project, 'other')]) {
      await run({ readDeny: [env, { path, except: [{ path }] }], write: [project], dirs: [project] });
      expect(areas()).toEqual([]);
    }
    await run({ readDeny: [env, { path: join(home, 'conf') }], write: [project], dirs: [project] });
    expect(areas()).toContain(home);
    // 会话的目录就是主目录的：每次在会话的目录里现找，不另找一遍
    disk.dirs = [home];
    for (const write of [[home], []]) {
      guardedIn.mockClear();
      await run({ readDeny: [env, { path: '/srv/y' }], write, dirs: [home] });
      const [before, after] = guardedIn.mock.calls.map(([roots]) => roots);
      expect([areas(), before, after], '结束后只看可写的').toEqual([[], [home], write]);
    }
  });

  it('会话的目录里按具体位置整个受保护的目录：找主目录时在它里面找到的不另盖，它照旧进不去；又放行的一处由另一遍找，不重复算', async () => {
    const home = realpathSync(homedir());
    const project = join(home, 'proj');
    const [conf, shown] = [join(project, 'conf'), join(project, 'conf', 'shown')];
    const inside = [join(conf, '.env'), join(shown, '.env')];
    disk.dirs = [project, conf, shown, ...inside];
    const at = (area: string) => inside.filter(path => path.startsWith(`${area}/`));
    namedIn.mockImplementation(async area => at(area).map(path => ({ path, cover: true, mountable: true })));
    const env = { pattern: '/\\.env(/|$)', byName: true as const };
    const mounts = async (...except: string[]) => {
      const readDeny = [env, { path: conf, except: except.map(path => ({ path })) }];
      const all = await sandbox()({ readDeny, writeDeny: readDeny, write: [project], dirs: [project] });
      return all.filter(mount => mount.includes(conf) || mount.startsWith('--perms'));
    };
    expect(await mounts()).toEqual(['--perms 0000', `--tmpfs ${conf}`, `--remount-ro ${conf}`]);
    expect(guardedIn.mock.calls[0][0], '进不去的不从它找起').toEqual([project]);
    expect(await mounts(shown)).toEqual([
      '--perms 0111',
      `--tmpfs ${conf}`,
      `--bind-try ${shown} ${shown}`,
      `--remount-ro ${conf}`,
    ]);
  });

  it('批过读的一处换了、会话的目录一时只读一时可写：外面那一遍本来就走不到，或照旧不进去，不重找', async () => {
    const run = sandbox();
    const home = realpathSync(homedir());
    const areas = () => namedIn.mock.calls.splice(0).map(([area]) => area);
    const env = (...read: string[]) => ({
      pattern: '/\\.env(/|$)',
      byName: true as const,
      except: read.map(path => ({ path })),
    });
    const ws = join(home, 'data', 'ws');
    const data = { path: join(home, 'data'), except: [{ path: ws }] };
    await run({ readDeny: [env(), data], write: [ws] });
    expect(areas()).toEqual([home, '/etc']);
    await run({ readDeny: [env(), data] });
    expect(areas()).toEqual([ws]);
    for (const path of [join(home, 'a', '.env'), join(home, 'b', '.env', 'local')]) {
      await run({ readDeny: [env(path), data], write: [ws] });
      expect(areas()).toEqual([path]);
    }
    // 写成具体位置的同样：批过读的凭据，数据目录里各个会话自己的临时区
    const npmrc = join(home, '.npmrc');
    const others = [npmrc, join(home, 'data', 'tmp', '1'), join(home, 'data', 'tmp', '2')].map(path => ({ path }));
    await run({ readDeny: [env(), { path: npmrc }, data], write: [ws] });
    areas();
    for (const other of others) {
      const dirs = { ...data, except: [...data.except, other] };
      await run({ readDeny: [env(), { path: npmrc, except: [other] }, dirs], write: [ws] });
      expect(areas()).toEqual([other.path]);
    }
  });

  it('批过写的设备还没插上：/dev 不当成装着它的目录，命令跑着时插上的别的设备不算它建的', async () => {
    disk.dirs = ['/dev', '/usr'];
    const write = ['/dev/zz-none', '/usr/zz-none'];
    await sandbox()({ write, approvedWrite: write });
    expect(guardedIn.mock.calls.map(([roots]) => roots)).toEqual([['/usr'], ['/usr']]);
  });

  it('只批了写、读也要批的目录，里面另有规则管的同样不起，写明连读一起申请；读也批了的起', async () => {
    disk.dirs = ['/data', '/data/state'];
    const guardReadWrite = [{ path: '/data' }, { path: '/data/state' }];
    const reach = reachOf({ lists: { ...LISTS, guardReadWrite, platform: 'linux' } });
    const write = { effect: 'write', path: '/data' } as const;
    const run = sandbox();
    await expect(run(sandboxPolicyOf(reach, [write]))).rejects.toThrow('/data只批了写');
    const mounts = await run(sandboxPolicyOf(reach, [write, { effect: 'read', path: '/data' }]));
    expect(mounts.filter(mount => mount.includes(' /data '))).toEqual(['--bind-try /data /data']);
  });

  it('按名字的规则换了：找过的地方重找', async () => {
    const run = sandbox();
    const named = (name: string) => ({ readDeny: [{ pattern: `/${name}$`, byName: true as const }] });
    await run(named('a'));
    namedIn.mockClear();
    await run(named('b'));
    expect(namedIn.mock.calls.map(([area]) => area)).toEqual([realpathSync(homedir()), '/etc']);
  });

  it('读限在根里：系统目录照放，openSUSE 放证书的那一处也在内', async () => {
    disk.dirs = ['/w', '/usr', '/etc', '/var/lib', '/var/lib/ca-certificates'];
    const mounts = await sandbox()({ write: ['/w'], readWithin: ['/w'] });
    const read = mounts.flatMap(mount => /^--ro-bind-try (\S+) /.exec(mount)?.[1] ?? []);
    expect(read).toEqual(['/etc', '/usr', '/var/lib/ca-certificates']);
  });

  it('受保护的目录里又放行的各处也找；这个会话自己看不到的（别的窗口的文件夹）不找', async () => {
    const named = { pattern: '/\\.env$', byName: true } as const;
    const data = { path: '/data', except: [{ path: '/data/ws' }, { path: '/data/places' }] };
    await sandbox()({ readDeny: [named, data, { path: '/data/places' }] });
    expect(namedIn.mock.calls.map(([area]) => area)).toEqual([realpathSync(homedir()), '/etc', '/data/ws']);
  });

  it('转到公网代理的 socket 没建成：这条命令不起，下一条重建', async () => {
    const run = sandbox();
    const online = { network: { proxyPort: 1 } } as const;
    // 占住 socket 的名字，听不上
    const taken = join(workDir, '1.sock');
    writeFileSync(taken, '');
    await expect(run(online)).rejects.toThrow('EADDRINUSE');
    rmSync(taken);
    await run(online);
    expect(existsSync(taken)).toBe(true);
    await run.close();
    expect(existsSync(workDir), '停用时收掉').toBe(false);
  });

  it('停用：在找路径的那条不等找完、不起，转发用的目录收掉；停用之后来的不再建', async () => {
    const activation = new AbortController();
    const spawn = vi.fn((_cmd: string, _args: readonly string[], opts: { signal: AbortSignal }) => {
      opts.signal.throwIfAborted();
      return { wait: async () => ({}), kill: () => true } as SpawnHandle;
    });
    const proc = { spawn } as unknown as ProcessService;
    const bubblewrap = new Bubblewrap(proc, silentLogger(), activation.signal, 'bwrap', workDir);
    const policy = { ...POLICY, dirs: ['/srv/project'], network: { proxyPort: 1 } };
    const credential = { sandboxPolicy: () => policy } as unknown;
    const command = { cmd: 'true', args: [], cwd: '/', credential: credential as SandboxCommand['credential'] };
    const { signal } = activation;
    const start = () => bubblewrap.spawn({ command, env: {}, PATH: '/usr/bin', toolchain: [], signal });
    namedIn.mockImplementationOnce(() => new Promise(() => {}));
    const early = expect(start()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(namedIn).toHaveBeenCalled());
    activation.abort();
    await Promise.all([early, bubblewrap.close()]);
    const heard = namedIn.mock.calls.map(([area, , { signal } = {}]) => [area, signal === activation.signal]);
    expect(heard, '停用之后不再往下找').toEqual(heard.map(([area]) => [area, true]));
    expect(heard).toContainEqual([realpathSync(homedir()), true]);
    expect(existsSync(workDir)).toBe(false);
    await expect(start()).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(workDir)).toBe(false);
  });
});
