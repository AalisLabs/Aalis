import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type SandboxPolicy } from '../../packages/api-reach/src/index.js';
import type { SandboxCommand, SandboxService } from '../../packages/api-sandbox/src/index.js';
import type { LifecycleCap, Provide } from '../../packages/core/src/index.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { Bubblewrap, findBwrap } from '../../packages/plugin-sandbox-os/src/linux.js';
import { namedIn } from '../../packages/plugin-sandbox-os/src/scan.js';
import { cut, disk, mend } from '../fixtures/disks.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { onPlatform } from '../helpers/on-platform.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱碰到断开的网络盘：系统调用一直不返回。命令照起、照收尾，合起来只占一个读写线程，主线程上不碰它（碰了整个进程停住）。盘与
// 起进程的一步是替身
// ════════════════════════════════════════════════════════════

const host = vi.hoisted(() => ({
  home: '',
  /** 另挂着的盘 */
  nas: '',
  /** 有人在听的 socket */
  sockets: [] as string[],
  /** 盘断开之后，在主线程上碰它的各次 */
  frozen: [] as string[],
  /** 找主目录找到一半时做一步 */
  midway: undefined as undefined | (() => Promise<void>),
}));
vi.mock('node:os', async original => {
  const os = await original<typeof import('node:os')>();
  return { ...os, homedir: () => host.home || os.homedir() };
});
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  const { disk } = await import('../fixtures/disks.js');
  const seen = (name: 'lstatSync' | 'readlinkSync' | 'renameSync') =>
    ((path: unknown, ...rest: unknown[]) => {
      if (disk.silent && String(path).startsWith(`${disk.dir}/`)) host.frozen.push(`${name} ${path}`);
      return (fs[name] as (...args: unknown[]) => unknown)(path, ...rest);
    }) as never;
  return { ...fs, lstatSync: seen('lstatSync'), readlinkSync: seen('readlinkSync'), renameSync: seen('renameSync') };
});
vi.mock('node:fs/promises', async original => {
  const { withDisk } = await import('../fixtures/disks.js');
  const fs = withDisk(await original<typeof import('node:fs/promises')>());
  const readdir = async (path: unknown, ...rest: unknown[]) => {
    const act = String(path).endsWith(host.home) ? host.midway : undefined;
    if (act) {
      host.midway = undefined;
      await act();
    }
    return (fs.readdir as (...args: unknown[]) => unknown)(path, ...rest);
  };
  return {
    ...fs,
    readdir: readdir as never,
    readFile: (async (...args: Parameters<typeof fs.readFile>) =>
      args[0] === '/proc/net/unix'
        ? host.sockets.map(path => `0: 2 0 10000 1 1 9 ${path}\n`).join('')
        : args[0] === '/proc/self/mountinfo'
          ? `29 1 8:1 / / rw - ext4 /dev/sda rw\n30 29 0:25 / ${host.nas} rw - nfs srv:/x rw\n`
          : fs.readFile(...args)) as typeof fs.readFile,
  };
});
vi.mock('../../packages/plugin-sandbox-os/src/gate.js', async original => ({
  ...(await original<typeof import('../../packages/plugin-sandbox-os/src/gate.js')>()),
  launch: async (
    proc: ProcessService,
    bwrap: string,
    { flags, command }: { readonly flags: readonly string[]; readonly command: readonly string[] },
    _mounted: unknown,
    options: SpawnOptions,
    current: () => boolean,
  ) => (current() ? proc.spawn(bwrap, [...flags, ...command], options) : undefined),
}));

let base = '';
/** 本机的项目 */
let W = '';
/** 另挂着的盘，与放在它里面的项目 */
let nas = '';
let proj = '';
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-nas-')));
  [W, nas] = ['w', 'nas'].map(name => join(base, name));
  proj = join(nas, 'proj');
  Object.assign(host, { home: join(base, 'home'), nas, sockets: [], frozen: [], midway: undefined });
  for (const dir of [W, proj, host.home]) mkdirSync(dir, { recursive: true });
  disk.dir = nas;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await mend();
  rmSync(base, { recursive: true, force: true });
});
const put = (path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'old');
  return path;
};
const ENV = { pattern: '/\\.env[^/]*(/|$)', byName: true } as const;
const policy = (dirs: readonly string[], over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [ENV],
  write: dirs,
  approvedWrite: [],
  dirs,
  writeDeny: [ENV, { pattern: '/(AGENTS\\.md$)', byName: true }],
  alwaysDeny: [],
  network: 'off',
  unixSockets: dirs,
  ...over,
});
/** 一个沙箱：起一条命令，stop 让它结束、交回错误输出 */
function sandbox() {
  const { signal } = new AbortController();
  let done = Promise.resolve();
  const spawn = vi.fn((_cmd: string, _args: readonly string[]) => {
    const mine = done;
    const wait = () => mine.then(() => ({ code: 0, signal: null, stdout: '', stderr: '' }));
    return { wait, kill: () => true } as unknown as SpawnHandle;
  });
  const proc = { spawn } as unknown as ProcessService;
  const box = new Bubblewrap(proc, silentLogger(), signal, '/usr/bin/bwrap', join(base, 'relay'));
  return async (p: SandboxPolicy, { PATH = '/usr/bin', cwd = W, approveCreated }: Partial<Given> = {}) => {
    let end = () => {};
    done = new Promise<void>(resolve => {
      end = resolve;
    });
    const credential = {
      sandboxPolicy: () => p,
      sessionTmp: join(base, 'tmp'),
    } as unknown as SandboxCommand['credential'];
    const command = { cmd: 'true', args: [], cwd, credential, approveCreated };
    const handle = await box.spawn({ command, env: {}, PATH, toolchain: [], signal });
    const ended = handle.wait();
    const stop = async () => {
      end();
      return (await ended).stderr;
    };
    return { args: spawn.mock.lastCall![1], stop };
  };
}
type Given = Pick<SandboxCommand, 'cwd' | 'approveCreated'> & { readonly PATH: string };
/** 停着的次数最多同时一次，主线程上没有碰过 */
const quiet = () => expect([disk.most, host.frozen]).toEqual([1, []]);

it('别的会话的目录在断开的盘上：这条命令结束时不去看那里', async () => {
  put(join(proj, '.env'));
  const start = sandbox();
  const first = await start(policy([W]));
  const server = await start(policy([W, proj]));
  await cut();
  expect(await first.stop()).toBe('');
  expect([disk.most, host.frozen]).toEqual([0, []]);
  await mend();
  await server.stop();
});

it.each([
  ['挂载点自己', () => nas],
  ['挂载点下面的一个目录', () => proj],
])(
  '命令跑着时附加目录（%s）的盘断开：几条都收得了尾，写明那里没查成；里面受保护的链接不当成没了',
  async (_, at) => {
    put(join(at(), 'CLAUDE.md'));
    symlinkSync('CLAUDE.md', join(at(), 'AGENTS.md'));
    const start = sandbox();
    const all = [await start(policy([W, at()])), await start(policy([W, at()])), await start(policy([W, at()]))];
    await cut();
    const said = await Promise.all(all.map(({ stop }) => stop()));
    expect(said).toEqual(all.map(() => expect.stringContaining(`${at()} 所在的盘没有回话`)));
    quiet();
  },
  20_000,
);

it('可写的目录里另挂着的盘断开：那里没查成，别处新建的照问', async () => {
  rmSync(nas, { recursive: true });
  nas = join(W, 'mnt');
  Object.assign(host, { nas });
  disk.dir = nas;
  put(join(nas, 'CLAUDE.md'));
  symlinkSync('CLAUDE.md', join(nas, 'AGENTS.md'));
  const { stop } = await sandbox()(policy([W]));
  await cut();
  put(join(W, 'sub', 'AGENTS.md'));
  const said = await stop();
  expect(said).toContain(`${nas} 所在的盘没有回话`);
  expect(said).toContain(join(W, 'sub', 'AGENTS.md.blocked'));
  quiet();
}, 20_000);

it('先起的在断开的盘上新建过的，后起的看到过：先起的结束时不去看', async () => {
  const start = sandbox();
  const first = await start(policy([W, proj]));
  put(join(proj, 'AGENTS.md'));
  const later = await start(policy([W, proj]));
  await cut();
  await first.stop();
  quiet();
  await mend();
  await later.stop();
}, 20_000);

it('正在问留不留的时候盘断开：没批的写明没能恢复，不停在那里；盘接回来，后起的结束时再问、再挪', async () => {
  const start = sandbox();
  const approveCreated = async () => {
    await cut();
    return false;
  };
  const first = await start(policy([W, proj]), { approveCreated });
  const made = put(join(proj, 'AGENTS.md'));
  put(join(proj, '.env'));
  const later = await start(policy([W, proj]));
  expect(await first.stop()).toContain(`${made} 没能恢复`);
  quiet();
  await mend();
  expect(await later.stop()).toContain(`${made}.blocked`);
  expect(readdirSync(proj).sort()).toEqual(['.env', 'AGENTS.md.blocked']);
}, 20_000);

it('等新建的一处是不是用完就删的那两秒里盘断开：不在主线程上看它，写明没能恢复', async () => {
  const start = sandbox();
  const all = [await start(policy([W, proj])), await start(policy([W, proj]))];
  const made = put(join(proj, 'AGENTS.md'));
  const ending = all[0].stop();
  await sleep(500);
  await cut();
  expect(await ending).toContain(`${made} 没能恢复`);
  quiet();
  await mend();
  await all[1].stop();
}, 25_000);

it('可写的目录里另挂着的盘起的时候没回话、命令跑着时回来了：写明那里没查成，原来就有的不问、不改名', async () => {
  rmSync(nas, { recursive: true });
  nas = join(W, 'mnt');
  Object.assign(host, { nas });
  disk.dir = nas;
  const mine = put(join(nas, 'proj', 'AGENTS.md'));
  await cut();
  const approveCreated = vi.fn(async () => false);
  const { stop } = await sandbox()(policy([W]), { approveCreated });
  await mend();
  put(join(W, 'sub', 'AGENTS.md'));
  const said = await stop();
  expect(said).toContain(`${nas} 所在的盘没有回话`);
  expect(approveCreated.mock.calls).toEqual([[[join(W, 'sub', 'AGENTS.md')]]]);
  expect(readdirSync(dirname(mine))).toEqual(['AGENTS.md']);
}, 20_000);

it('只读的会话目录里另挂着的盘没回话：命令照起，那里写不进，结束后不提它', async () => {
  rmSync(nas, { recursive: true });
  nas = join(W, 'mnt');
  Object.assign(host, { nas });
  disk.dir = nas;
  mkdirSync(nas);
  await cut();
  const { stop } = await sandbox()(policy([W], { write: [] }));
  expect(await stop()).toBe('');
  quiet();
}, 20_000);

it('按名字找的那一处，盘在问过之后才断开：不当作里面没有，从头再来', async () => {
  await cut();
  await expect(namedIn(proj, () => true)).rejects.toThrow('在变');
}, 20_000);

it('附加目录的盘在找主目录的期间断开、随后回来：里面受保护的照样盖住，或不给写那里', async () => {
  const env = put(join(proj, '.env'));
  put(join(proj, 'AGENTS.md'));
  host.midway = async () => {
    await cut();
    void sleep(7000).then(mend);
  };
  const { args, stop } = await sandbox()(policy([W, proj]));
  expect(args.includes(env)).toBe(args.includes(proj));
  await mend();
  expect(await stop()).toBe('');
  expect(readdirSync(proj).sort()).toEqual(['.env', 'AGENTS.md']);
}, 30_000);

it('主目录在断开的盘上，项目在本机的盘上：命令照起', async () => {
  host.home = join(nas, 'home');
  mkdirSync(host.home);
  const env = put(join(W, '.env'));
  await cut();
  const start = sandbox();
  const all = await Promise.all([1, 2, 3, 4].map(() => start(policy([W]))));
  for (const { args } of all) expect(args).toContain(env);
  quiet();
  await Promise.all(all.map(({ stop }) => stop()));
}, 20_000);

it('主目录在断开的盘上，经插件起的（先认工具链在不在主目录里）：命令照起', async () => {
  host.home = join(nas, 'home');
  mkdirSync(host.home);
  let service: SandboxService | undefined;
  const provide = (_: unknown, given: SandboxService) => {
    service = given;
    return () => {};
  };
  const wait = async () => ({ code: 0, signal: null, stdout: '', stderr: '' });
  const instance = { spawn: () => ({ wait, kill: () => true, pipes: [] }) } as unknown as ProcessService;
  const { signal } = new AbortController();
  const credential = {
    [REACH_CREDENTIAL]: true,
    sandboxPolicy: () => policy([W]),
    processEnv: async () => ({ PATH: '/usr/bin' }),
  } as unknown as SandboxCommand['credential'];
  await onPlatform('darwin', async () => {
    await sandboxOs.apply({
      processService: ref([{ instance, contextId: 'zz', priority: 0 }]),
      logger: fixedRef(silentLogger()),
      provide: fixedRef(provide as unknown as Provide),
      lifecycle: fixedRef<LifecycleCap>({ id: sandboxOs.name, signal, onDispose: () => () => {} }),
    });
    await cut();
    const all = [1, 2, 3, 4].map(() => service!.spawn({ cmd: 'true', args: [], cwd: W, credential }));
    await Promise.all(all);
  });
  quiet();
}, 20_000);

it('PATH 里有一项、有人在听的 socket 在断开的盘上：命令照起', async () => {
  const env = put(join(W, '.env'));
  mkdirSync(join(nas, 'tools', 'bin'), { recursive: true });
  host.sockets = [join(nas, 'gpg', 'S.agent')];
  await cut();
  const start = sandbox();
  const PATH = `/usr/bin:${join(nas, 'tools', 'bin')}`;
  const all = await Promise.all([1, 2, 3].map(() => start(policy([W]), { PATH })));
  for (const { args } of all) expect(args).toContain(env);
  quiet();
  await Promise.all(all.map(({ stop }) => stop()));
}, 20_000);

it('批过读的一处在断开的盘上：命令照起；盘接回来，里面的照样盖住', async () => {
  const inner = put(join(proj, '.env'));
  const p = policy([W], { readDeny: [ENV, { path: nas, except: [{ path: proj }] }] });
  const start = sandbox();
  await cut();
  await (await start(p)).stop();
  quiet();
  await mend();
  const { args, stop } = await start(p);
  expect(args).toContain(inner);
  await stop();
}, 20_000);

it('工作目录在断开的盘上：不执行，写明是哪一处没有回话', async () => {
  const start = sandbox();
  await cut();
  await expect(start(policy([W, proj]), { cwd: proj })).rejects.toThrow(`${nas} 没有回话`);
  quiet();
}, 20_000);

it('工作目录的盘头几秒没回话、找主目录的期间回来了：里面受保护的照样盖住', async () => {
  const env = put(join(proj, '.env'));
  const start = sandbox();
  await cut();
  host.midway = async () => {
    await mend();
    await sleep(200);
  };
  const started = start(policy([proj]), { cwd: proj }).then(
    ({ args, stop }) => stop().then(() => args.includes(env)),
    (err: Error) => err.message.includes('没有回话'),
  );
  expect(await started).toBe(true);
}, 20_000);

it('守护进程的 PATH 里有一项在断开的盘上：照样找得到后面的 bwrap', async () => {
  const tools = join(nas, 'bin');
  mkdirSync(tools);
  const here = join(W, 'bin');
  chmodSync(put(join(here, 'bwrap')), 0o755);
  vi.stubEnv('PATH', `${tools}:${here}`);
  await cut();
  expect(await findBwrap()).toBe(join(here, 'bwrap'));
  quiet();
}, 20_000);
