import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ExecResult,
  type ProcessService,
  processService,
  type SpawnHandle,
  type SpawnOptions,
} from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type ReachCredential, type SandboxPolicy } from '../../packages/api-reach/src/index.js';
import type { SandboxService } from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { App, type LifecycleCap, type Logger, type Provide, provide } from '../../packages/core/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { findBwrap } from '../../packages/plugin-sandbox-os/src/linux.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { onPlatform } from '../helpers/on-platform.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { alive } from '../helpers/processes.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// sandbox-os：启动时探测本系统的沙箱（macOS 的 sandbox-exec，Linux 的 bubblewrap），探测接这次激活的中止信号，停用与停机不被
// 阻塞的启动器拖住，被中止时抛出、不落成「不能用」；别的系统、探测失败与该拒的没拒时沙箱不能用，原因写明怎么办，记一条告警。spawn
// 的几条在 macOS 那一路上测（Linux 的在 sandbox-os-bwrap 里起真的）：只认触及插件签发的凭据，策略与环境
// 按凭据此刻的状态取（读限在根里时另放按 PATH 推出的工具链目录），经进程服务起 sandbox-exec，中止信号是调用方与这次激活的合并。
// 进程服务多用替身（记下命令、参数与选项），另有一条在 macOS 上起真实进程：调用方中止后 3 秒内落定，沙箱里的脚本随即停下。
// ════════════════════════════════════════════════════════════

const EXITED: ExecResult = { code: 0, signal: null, stdout: '', stderr: '' };
/** 系统的 /tmp 当作在这里，没设时是用例的临时目录 */
const host = vi.hoisted(() => ({ tmp: '' }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  const realpath = async (path: string) => fs.realpath(path === '/tmp' ? host.tmp || tmpdir() : path);
  return { ...fs, realpath };
});
// 挂上的核对只在真的 bubblewrap 上做得了（sandbox-os-bwrap），这里当作都对得上
vi.mock('../../packages/plugin-sandbox-os/src/gate.js', async original => ({
  ...(await original<typeof import('../../packages/plugin-sandbox-os/src/gate.js')>()),
  launch: async (
    proc: ProcessService,
    bwrap: string,
    { flags, command }: { flags: string[]; command: string[] },
    _mounted: unknown,
    options: SpawnOptions,
  ) => proc.spawn(bwrap, [...flags, ...command], options),
}));

/** 各系统上探测用的命令：起一个最小的沙箱，在里面读一处该拒的；args 是开头的几个参数 */
const PROBES = {
  darwin: {
    cmd: '/usr/bin/sandbox-exec',
    args: ['-p', '(version 1) (allow default) (deny file-read-data (literal "/private/etc/hosts"))'],
    denied: 'cat /etc/hosts',
  },
  linux: { cmd: await findBwrap(), args: ['--ro-bind', '/', '/'], denied: 'ls /sys' },
} as const;

type Behaviour = {
  /** spawn 收到调用时执行，可同步抛错 */
  spawn?: (opts: SpawnOptions) => void;
  wait: (opts: SpawnOptions) => Promise<ExecResult>;
};

/** 替身 process 服务：记下每次 spawn 的命令、参数与选项 */
function fakeProcess(behaviour: Behaviour = { wait: async () => EXITED }) {
  const calls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
  const service = {
    spawn(cmd: string, args: readonly string[], opts: SpawnOptions = {}): SpawnHandle {
      calls.push({ cmd, args, opts });
      behaviour.spawn?.(opts);
      return {
        pid: undefined,
        stdout: null,
        stderr: null,
        pipes: [],
        wait: () => behaviour.wait(opts),
        kill: () => false,
        unref: () => {},
      };
    },
  } as unknown as ProcessService;
  return { service, calls };
}

/** wait 一直不落定，只在 opts.signal 中止时以 SIGTERM 落定 */
const hangUntilAbort = (opts: SpawnOptions): Promise<ExecResult> =>
  new Promise(resolve => {
    opts.signal?.addEventListener('abort', () => resolve({ ...EXITED, code: null, signal: 'SIGTERM' }), { once: true });
  });

function recorder() {
  const lines: Array<{ level: string; text: string }> = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, text: args.map(String).join(' ') });
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  return { logger, lines };
}

/** 直接调插件的 apply：lifecycle 的 signal 由用例给，返回还在跑的 apply、日志与提供的服务 */
function applyWith(proc: ProcessService, signal: AbortSignal) {
  const { logger, lines } = recorder();
  let provided: SandboxService | undefined;
  const provideStub = ((_descriptor: unknown, implementation: SandboxService) => {
    provided = implementation;
    return () => {};
  }) as unknown as Provide;
  const lifecycle: LifecycleCap = { id: sandboxOs.name, signal, onDispose: () => () => {} };
  const applying = Promise.resolve(
    sandboxOs.apply({
      processService: ref([{ instance: proc, contextId: 'zz-proc', priority: 0 }]),
      logger: fixedRef(logger),
      provide: fixedRef(provideStub),
      lifecycle: fixedRef(lifecycle),
    }),
  );
  return { applying, lines, provided: () => provided };
}

/** 在 macOS 上起一个探测成功的沙箱服务 */
async function readySandbox(proc: ProcessService, signal = new AbortController().signal) {
  return onPlatform('darwin', async () => {
    const run = applyWith(proc, signal);
    await run.applying;
    const sandbox = run.provided();
    if (!sandbox?.status.available) throw new Error('沙箱没有就绪');
    return sandbox;
  });
}

const POLICY: SandboxPolicy = {
  readDeny: [],
  write: ['/zz/w'],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: ['/zz/w'],
};

/** 带品牌的凭据替身：只有沙箱用到的两个方法 */
function credential(
  over: { policy?: () => SandboxPolicy; env?: (mode: 'sandbox' | 'host') => Promise<Record<string, string>> } = {},
): ReachCredential {
  const fake = {
    sandboxPolicy: over.policy ?? (() => POLICY),
    processEnv: over.env ?? (async () => ({ PATH: '/usr/bin:/bin' })),
  };
  return Object.defineProperty(fake, REACH_CREDENTIAL, { value: true }) as unknown as ReachCredential;
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

describe('sandbox-os 探测随这次激活中止', () => {
  it('安全：启动器阻塞时停用，探测随 abort 落定：条目转 disabled，停用在 1 秒内返回，不记告警', async () => {
    const { service, calls } = fakeProcess({ wait: hangUntilAbort });
    const { logger, lines } = recorder();
    await onPlatform('darwin', async () => {
      const app = new App({ logger });
      apps.push(app);
      app.bind({ provide }).provide.use(processService, service);
      const registering = app.plugins.register(sandboxOs);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const started = Date.now();
      expect(await app.plugins.disable(sandboxOs.name)).toBe(true);
      expect(Date.now() - started, '停用应在 1 秒内返回').toBeLessThan(1000);
      await registering;
      await pluginsSettled(app);
      expect(app.plugins.getPlugin(sandboxOs.name)?.state).toBe('disabled');
    });
    expect(lines).toEqual([]);
    expect(calls[0].opts.signal?.aborted, '探测进程收到的是这次激活的 signal').toBe(true);
  });

  it.each([
    [
      'wait 在中止时被拒',
      (ac: AbortController): Behaviour => ({
        wait: opts =>
          new Promise((_, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('zz 替身：进程随中止出错')), { once: true });
            queueMicrotask(() => ac.abort());
          }),
      }),
    ],
    [
      'spawn 时已中止、同步抛出',
      (ac: AbortController): Behaviour => {
        ac.abort();
        return { spawn: opts => opts.signal?.throwIfAborted(), wait: async () => EXITED };
      },
    ],
  ] as const)('安全：%s：探测抛出这次中止，不记告警、不提供服务', async (_case, behaviour) => {
    const ac = new AbortController();
    const { service, calls } = fakeProcess(behaviour(ac));
    const { applying, lines, provided } = await onPlatform('darwin', async () => applyWith(service, ac.signal));
    expect(
      await applying.then(
        () => '探测没有抛出',
        (err: unknown) => err,
      ),
    ).toBe(ac.signal.reason);
    expect(calls).toHaveLength(1);
    expect(lines).toEqual([]);
    expect(provided()).toBeUndefined();
  });
});

describe('sandbox-os 能不能用', () => {
  it.each([
    'darwin',
    'linux',
  ] as const)('%s 上探测退出码为 0：能用；命令起本系统的沙箱、读一处该拒的，带 5 秒超时与这次激活的 signal', async platform => {
    const { service, calls } = fakeProcess();
    const signal = new AbortController().signal;
    const { lines, provided } = await onPlatform(platform, async () => {
      const run = applyWith(service, signal);
      await run.applying;
      return run;
    });
    expect(provided()?.status).toEqual({ available: true });
    expect(lines).toEqual([]);
    const { cmd, args, denied } = PROBES[platform];
    const script = `if ${denied} > /dev/null 2>&1; then exit 3; fi`;
    expect(calls).toEqual([{ cmd, args: expect.anything(), opts: { timeout: 5000, signal } }]);
    expect(calls[0].args.slice(0, args.length)).toEqual(args);
    expect(calls[0].args.slice(-3)).toEqual(['/bin/sh', '-c', script]);
  });

  it('Linux 上探测时沙箱自己的 /dev 同样改成只读：这一步在这台机器上做不成的，也认得出', async () => {
    const { service, calls } = fakeProcess();
    await onPlatform('linux', () => applyWith(service, new AbortController().signal).applying);
    expect(calls[0].args.join(' ')).toContain('--dev /dev --tmpfs /dev/shm --proc /proc --remount-ro /dev ');
  });

  const failures: Array<[string, Behaviour, string]> = [
    ['退出码非 0', { wait: async () => ({ ...EXITED, code: 1 }) }, '退出码 1'],
    [
      '退出码非 0、报了错',
      { wait: async () => ({ ...EXITED, code: 1, stderr: 'zz 第一行\nzz 第二行\n' }) },
      '退出码 1：zz 第一行',
    ],
    [
      'spawn 同步抛错',
      {
        spawn: () => {
          throw new Error('zz 替身：spawn 失败');
        },
        wait: async () => EXITED,
      },
      'zz 替身：spawn 失败',
    ],
    [
      '被信号结束',
      { wait: async () => ({ ...EXITED, code: null, signal: 'SIGKILL' as const }) },
      '被信号 SIGKILL 结束',
    ],
  ];
  const advice = {
    darwin: (why: string) =>
      `sandbox-exec 5 秒内没有跑起来（${why}）：它是 macOS 自带的，确认 /usr/bin/sandbox-exec 能执行后重载本插件`,
    linux: (why: string) =>
      `bubblewrap 5 秒内没有跑起来（${why}）：没装或早于 0.5 的先装上新的（Debian 与 Ubuntu 上是 apt install bubblewrap），装了还不行的多半是系统不许普通用户建隔离环境，做法见本插件的文档；之后重载本插件`,
  };
  it.each(
    failures.flatMap(each => (['darwin', 'linux'] as const).map(platform => [platform, ...each] as const)),
  )('%s 上探测失败（%s）：不能用，原因写明怎么办，记一条告警', async (platform, _case, behaviour, why) => {
    const { service } = fakeProcess(behaviour);
    const { lines, provided } = await onPlatform(platform, async () => {
      const run = applyWith(service, new AbortController().signal);
      await run.applying;
      return run;
    });
    const reason = advice[platform](why);
    expect(toSource(provided()?.status)).toEqual({ available: false, reason });
    expect(lines).toEqual([{ level: 'warn', text: `沙箱不能用：${reason}` }]);
  });

  it('Linux 上每条命令都要在 /tmp 下放东西：写不进、没有它的算不能用，写得进的试过之后不留东西', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'zz-tmp-'));
    const status = async (at: string) => {
      host.tmp = at;
      return onPlatform('linux', async () => {
        const { applying, provided } = applyWith(fakeProcess().service, new AbortController().signal);
        await applying;
        return toSource(provided()?.status);
      });
    };
    try {
      expect(await status(tmp)).toEqual({ available: true });
      expect(readdirSync(tmp)).toEqual([]);
      const unusable = (code: string) => ({ available: false, reason: expect.stringContaining(code) });
      expect(await status(join(tmp, 'gone'))).toEqual(unusable('ENOENT'));
      chmodSync(tmp, 0o555);
      expect(await status(tmp)).toEqual(unusable('EACCES'));
    } finally {
      rmdirSync(tmp);
      host.tmp = '';
    }
  });

  it('安全：起得来、该拒的却读到了（退出码 3）：不能用，原因写明规则没生效', async () => {
    const { service } = fakeProcess({ wait: async () => ({ ...EXITED, code: 3 }) });
    const run = await onPlatform('darwin', async () => {
      const applied = applyWith(service, new AbortController().signal);
      await applied.applying;
      return applied;
    });
    const reason = '试跑时沙箱该拒的没有拒，这台机器上沙箱的规则没有生效';
    expect(toSource(run.provided()?.status)).toEqual({ available: false, reason });
    expect(run.lines).toEqual([{ level: 'warn', text: `沙箱不能用：${reason}` }]);
  });

  // 仓里不装微软的组件（pnpm-workspace.yaml）
  it('Windows 上组件没装上：不能用，原因写明怎么补装', async () => {
    const { service, calls } = fakeProcess();
    const { provided } = await onPlatform('win32', async () => {
      const run = applyWith(service, new AbortController().signal);
      await run.applying;
      return run;
    });
    expect(calls).toEqual([]);
    expect(toSource(provided()?.status)).toEqual({
      available: false,
      reason:
        '微软的 MXC 组件没装上：它随本插件一起装，包源里取不到时包管理器跳过它、不报错（国内的镜像源可能还没有它），安装时跳过了可选依赖的同样。包源换成官方的（https://registry.npmjs.org），在项目目录里把依赖重新安装一遍，之后重载本插件。从源码跑的实例没有这个组件',
    });
  });

  it('别的系统上不探测：不能用，原因写明这一版支持哪些', async () => {
    const { service, calls } = fakeProcess();
    const { lines, provided } = await onPlatform('freebsd', async () => {
      const run = applyWith(service, new AbortController().signal);
      await run.applying;
      return run;
    });
    const reason = '这个系统（freebsd）上还没有沙箱，这一版只支持 macOS、Linux 与 Windows';
    expect(calls).toEqual([]);
    expect(toSource(provided()?.status)).toEqual({ available: false, reason });
    expect(lines).toEqual([{ level: 'warn', text: `沙箱不能用：${reason}` }]);
  });
});

describe('sandbox-os 的 spawn', () => {
  it('经进程服务起 sandbox-exec：规则按凭据此刻的策略，环境取凭据的沙箱环境，工作目录照给', async () => {
    const { service, calls } = fakeProcess();
    const sandbox = await readySandbox(service);
    const modes: string[] = [];
    const cred = credential({
      env: async mode => {
        modes.push(mode);
        return { PATH: '/usr/bin:/bin', HOME: '/zz/home' };
      },
    });
    await sandbox.spawn({ cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/zz/w', credential: cred });
    const [, run] = calls;
    expect(modes).toEqual(['sandbox']);
    expect(run.cmd).toBe('/usr/bin/sandbox-exec');
    expect(run.args[0]).toBe('-p');
    expect(run.args[1]).toContain('(allow file-write* (subpath "/zz/w"))');
    expect(run.args.slice(2)).toEqual(['/bin/sh', '-c', 'true']);
    expect(run.opts).toMatchObject({ cwd: '/zz/w', env: { PATH: '/usr/bin:/bin', HOME: '/zz/home' } });
  });

  it('只看不写的命令：可写的只剩本会话临时区', async () => {
    const { service, calls } = fakeProcess();
    const sandbox = await readySandbox(service);
    const both = credential({ policy: () => ({ ...POLICY, write: ['/zz/w', '/zz/tmp'] }) });
    const cred = Object.create(both, { sessionTmp: { value: '/zz/tmp' } }) as ReachCredential;
    await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: '/zz/w', credential: cred, readOnly: true });
    expect(calls[1].args[1]).toContain('(allow file-write* (subpath "/zz/tmp"))');
  });

  it('命令另加的环境变量叠在凭据的沙箱环境上（同名的以命令的为准，值为 undefined 的不设）；工具链目录只按凭据的 PATH 算', async () => {
    const extra = realpathSync(mkdtempSync(join(tmpdir(), 'zz-extra-')));
    try {
      mkdirSync(join(extra, 'bin'));
      const { service, calls } = fakeProcess();
      const sandbox = await readySandbox(service);
      const PATH = join(extra, 'bin');
      await sandbox.spawn({
        cmd: '/bin/sh',
        args: [],
        cwd: '/zz/w',
        env: { ZZ_ARG: '甲', HOME: '/zz/other', PATH, ZZ_UNSET: undefined },
        credential: credential({
          policy: () => ({ ...POLICY, readWithin: ['/zz/w'] }),
          env: async () => ({ PATH: '/usr/bin:/bin', HOME: '/zz/home', ZZ_UNSET: '<旧值>' }),
        }),
      });
      const [, run] = calls;
      // 进程服务按 Node 的约定跳过值为 undefined 的变量
      expect(run.opts.env).toStrictEqual({ PATH, HOME: '/zz/other', ZZ_ARG: '甲', ZZ_UNSET: undefined });
      expect(String(run.args[1])).not.toContain(extra);
    } finally {
      rmSync(extra, { recursive: true, force: true });
    }
  });

  it('安全：凭据不是触及插件签发的（没有品牌）、此刻不在沙箱里执行（取策略抛错）、沙箱不能用：都拒，不起进程', async () => {
    const { service, calls } = fakeProcess();
    const sandbox = await readySandbox(service);
    const command = { cmd: '/bin/sh', args: [], cwd: '/zz/w' };
    const unbranded = { ...credential() } as ReachCredential;
    await expect(sandbox.spawn({ ...command, credential: unbranded })).rejects.toThrow(/凭据/);
    const hostNow = credential({
      policy: () => {
        throw new Error('这次调用的命令不在沙箱里执行（host），没有沙箱策略');
      },
    });
    await expect(sandbox.spawn({ ...command, credential: hostNow })).rejects.toThrow(/不在沙箱里执行/);
    expect(calls, '只有探测').toHaveLength(1);

    const { service: other, calls: otherCalls } = fakeProcess({ wait: async () => ({ ...EXITED, code: 1 }) });
    const broken = await onPlatform('darwin', async () => {
      const run = applyWith(other, new AbortController().signal);
      await run.applying;
      return run.provided();
    });
    await expect(broken?.spawn({ ...command, credential: credential() })).rejects.toThrow(/沙箱不能用/);
    expect(otherCalls).toHaveLength(1);
  });

  it('中止信号是调用方的与这次激活的合并：哪个断开，交给进程服务的都随之断开', async () => {
    const activation = new AbortController();
    const { service, calls } = fakeProcess();
    const sandbox = await readySandbox(service, activation.signal);
    const aborting = new AbortController();
    const live = new AbortController();
    await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: '/zz/w', credential: credential(), signal: aborting.signal });
    await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: '/zz/w', credential: credential(), signal: live.signal });
    await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: '/zz/w', credential: credential() });
    const [, byCaller, withLiveCaller, withoutCaller] = calls.map(call => call.opts.signal);
    aborting.abort();
    expect(byCaller?.aborted).toBe(true);
    expect(withLiveCaller?.aborted).toBe(false);
    expect(withoutCaller?.aborted).toBe(false);
    activation.abort();
    expect(withLiveCaller?.aborted, '调用方没中止，激活中止也随之断开').toBe(true);
    expect(withoutCaller?.aborted).toBe(true);
  });

  it('读限在根里时另放工具链目录：PATH 里的 bin、sbin 取上一级（真实路径），PATH 经过的链接也放；上一级是用户主目录或它的上级时只放这一项本身；相对路径与不存在的不算', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-toolchain-')));
    try {
      mkdirSync(join(root, 'opt', 'bin'), { recursive: true });
      mkdirSync(join(root, 'tools'));
      symlinkSync(join(root, 'opt', 'bin'), join(root, 'linked'));
      mkdirSync(join(root, 'versions', 'v22', 'bin'), { recursive: true });
      symlinkSync('v22', join(root, 'versions', 'current'));
      const home = homedir();
      const PATH = [
        join(root, 'linked'),
        join(root, 'versions', 'current', 'bin'),
        join(root, 'tools'),
        'rel/bin',
        join(root, 'missing', 'bin'),
        join(home, 'bin'),
        '/bin',
      ].join(':');
      const { service, calls } = fakeProcess();
      const sandbox = await readySandbox(service);
      await sandbox.spawn({
        cmd: '/bin/sh',
        args: [],
        cwd: '/zz/w',
        credential: credential({ policy: () => ({ ...POLICY, readWithin: ['/zz/w'] }), env: async () => ({ PATH }) }),
      });
      const readLine = String(calls[1].args[1])
        .split('\n')
        .find(line => line.startsWith('(allow file-read* '));
      const allowed = [...(readLine ?? '').matchAll(/\(subpath "([^"]+)"\)/g)].map(m => m[1]);
      const placed = ['opt', 'tools', 'linked', 'versions/v22', 'versions/current'].map(name => join(root, name));
      expect(allowed.filter(dir => dir.startsWith(root)).sort()).toEqual(placed.sort());
      expect(allowed).not.toContain(home);
      expect(allowed.some(dir => dir.includes('missing') || dir.startsWith('rel'))).toBe(false);
      if (existsSync(join(home, 'bin'))) expect(allowed).toContain(realpathSync(join(home, 'bin')));

      // 读不限在根里时不放（默认可读，不另写）
      await sandbox.spawn({
        cmd: '/bin/sh',
        args: [],
        cwd: '/zz/w',
        credential: credential({ env: async () => ({ PATH }) }),
      });
      expect(String(calls[2].args[1])).not.toContain(join(root, 'opt'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('用户主目录是链接时按写法与真实路径都比：PATH 里工具目录的上一级是主目录或它的上级时，只放这一项本身', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-toolchain-home-')));
    const savedHome = process.env.HOME;
    try {
      // 真实的主目录在 r 下面，链接在 r 外面：r 只是真实路径的上级
      const real = join(root, 'r', 'home');
      mkdirSync(join(real, 'bin'), { recursive: true });
      mkdirSync(join(root, 'r', 'bin'));
      const link = join(root, 'home-link');
      symlinkSync(real, link);
      process.env.HOME = link;
      const { service, calls } = fakeProcess();
      const sandbox = await readySandbox(service);
      await sandbox.spawn({
        cmd: '/bin/sh',
        args: [],
        cwd: '/zz/w',
        credential: credential({
          policy: () => ({ ...POLICY, readWithin: ['/zz/w'] }),
          env: async () => ({ PATH: `${join(link, 'bin')}:${join(root, 'r', 'bin')}` }),
        }),
      });
      const readLine = String(calls[1].args[1])
        .split('\n')
        .find(line => line.startsWith('(allow file-read* '));
      const allowed = [...(readLine ?? '').matchAll(/\(subpath "([^"]+)"\)/g)].map(m => m[1]);
      expect(allowed).toEqual(expect.arrayContaining([join(real, 'bin'), join(root, 'r', 'bin')]));
      for (const wide of [real, join(root, 'r'), root]) expect(allowed).not.toContain(wide);
    } finally {
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('PATH 里的一项经过命令写得到的地方：不放，命令能把那里的链接换成指到别处的', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-toolchain-own-')));
    try {
      const at = (path: string) => join(root, path);
      for (const dir of ['docs/bin', 'w', 'only', 'opt/bin']) mkdirSync(at(dir), { recursive: true });
      symlinkSync('../docs', at('w/bin'));
      symlinkSync('../docs/bin', at('only/bin'));
      symlinkSync('w', at('tools'));
      const PATH = ['w/bin', 'only/bin', 'tools/bin', 'opt/bin'].map(at).join(':');
      const { service, calls } = fakeProcess();
      const sandbox = await readySandbox(service);
      const policy = () => ({ ...POLICY, write: [at('w')], dirs: [at('only')], readWithin: [at('w'), at('only')] });
      const given = credential({ policy, env: async () => ({ PATH }) });
      await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: at('w'), credential: given });
      const profile = String(calls[1].args[1]);
      expect(profile).toContain(`(subpath "${at('opt')}")`);
      expect(profile).not.toContain(at('docs'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    '.local',
    '.local/share',
    '.local/state',
    '.config',
    '.cache',
    'Library',
  ])('~/%s 是各应用放数据的地方：PATH 里有它下面的 bin 时只放这一项本身，它自己在 PATH 里也不放', async name => {
    // 用户主目录是链接的也认得出
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'zz-toolchain-data-')));
    symlinkSync(home, `${home}-link`);
    vi.stubEnv('HOME', `${home}-link`);
    try {
      const data = join(home, name);
      mkdirSync(join(data, 'bin'), { recursive: true });
      const { service, calls } = fakeProcess();
      const sandbox = await readySandbox(service);
      const policy = () => ({ ...POLICY, readWithin: ['/zz/w'] });
      const given = credential({ policy, env: async () => ({ PATH: `${join(data, 'bin')}:${data}` }) });
      await sandbox.spawn({ cmd: '/bin/sh', args: [], cwd: '/zz/w', credential: given });
      const profile = String(calls[1].args[1]);
      expect(profile).toContain(`(subpath "${join(data, 'bin')}")`);
      expect(profile).not.toContain(`(subpath "${data}")`);
    } finally {
      vi.unstubAllEnvs();
      for (const each of [`${home}-link`, home]) rmSync(each, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== 'darwin')('sandbox-os 的 spawn 随调用方中止停下（真实进程）', () => {
  it('安全：脚本写心跳时调用方中止，3 秒内按被信号结束落定，心跳随即停止', { timeout: 30_000 }, async () => {
    // 取真实路径：macOS 的 tmpdir 在 /var 符号链接下，Seatbelt 按真实路径匹配可写目录
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-sandbox-abort-')));
    const pids: number[] = [];
    try {
      const proc = new (class extends LocalProcessService {
        override spawn(cmd: string, args: readonly string[], opts?: SpawnOptions): SpawnHandle {
          const handle = super.spawn(cmd, args, opts);
          // 只记真实子进程：收尾按负 pid 收组，0、1 会打到自己的进程组或全部进程
          if (handle.pid !== undefined && handle.pid > 1) pids.push(handle.pid);
          return handle;
        }
      })({} as StorageService);
      const sandbox = await readySandbox(proc);
      const script = join(dir, 'beat.mjs');
      const beats = join(dir, 'beats');
      writeFileSync(
        script,
        `import { appendFileSync } from 'node:fs';\nsetInterval(() => appendFileSync('beats', 'x\\n'), 100);\n`,
      );
      const count = () => (existsSync(beats) ? readFileSync(beats, 'utf-8').split('\n').length - 1 : 0);
      const caller = new AbortController();
      const child = await sandbox.spawn({
        cmd: process.execPath,
        args: [script],
        cwd: dir,
        credential: credential({ policy: () => ({ ...POLICY, write: [dir] }) }),
        signal: caller.signal,
      });
      const exited = child.wait();
      // 防空跑：脚本确实在沙箱里跑、心跳在增长
      await vi.waitFor(() => expect(count()).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
      caller.abort();
      expect((await within(exited, 3000)).signal).toEqual(expect.any(String));
      const settled = count();
      await new Promise(r => setTimeout(r, 1000));
      expect(count()).toBe(settled);
    } finally {
      for (const pid of pids) if (alive(-pid)) process.kill(-pid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
