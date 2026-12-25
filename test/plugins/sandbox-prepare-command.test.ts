import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import {
  type CommandLimits,
  REACH_CREDENTIAL,
  type ReachCredential,
  type ReachRequest,
} from '../../packages/api-reach/src/index.js';
import {
  prepareCommand,
  type SandboxCommand,
  type SandboxService,
  type SandboxStatus,
} from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { SandboxEscape } from '../../packages/api-tools/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { textLines, toSource } from '../../packages/schema-i18n/src/index.js';
import { alive } from '../helpers/processes.js';

// ════════════════════════════════════════════════════════════
// 起命令的共用步骤 prepareCommand：先交判定，准了回 start 再起。交什么判定按凭据此刻在哪执行、沙箱在不在且能用、申请了 host
// 没有：在沙箱里的交「在沙箱里执行」、申请的读写（路径经凭据的 at 取）与联网、工具自己的目标；在本机的交「在沙箱外执行」与工具
// 自己的目标（申请的读写与联网不交）。全部一起交一次；不准时抛出它回的话，不取环境、什么都不起。start 起每条命令时按凭据那一刻
// 在哪执行定在哪起，在本机起的那一刻取宿主环境。凭据、沙箱与进程服务都是替身，记下调用的先后
// ════════════════════════════════════════════════════════════

const HANDLE = {
  pid: 4242,
  wait: async () => ({ code: 7, signal: null, stdout: '', stderr: 'zz-stderr' }),
} as unknown as SpawnHandle;

function fakes(opts: {
  exec: 'sandbox' | 'host';
  platform?: ReachCredential['platform'];
  sandbox?: SandboxStatus;
  allowed?: boolean;
  limits?: CommandLimits;
  env?: Record<string, string>;
  networkUnavailable?: string;
}) {
  const order: string[] = [];
  const judged: ReachRequest[][] = [];
  const approvers: Array<Parameters<ReachCredential['require']>[1]> = [];
  /** 凭据此刻在哪执行、准不准：用例改它们模拟中途换档与后一次判定 */
  const state: { exec: ReachCredential['exec']; allowed: boolean } = {
    exec: opts.exec,
    allowed: opts.allowed !== false,
  };
  const fake = {
    platform: opts.platform ?? process.platform,
    get exec() {
      return state.exec;
    },
    limits: opts.limits,
    networkUnavailable: opts.networkUnavailable,
    at: (input: string) => resolve('/zz/w', input),
    async require(requests: readonly ReachRequest[], approve?: Parameters<ReachCredential['require']>[1]) {
      order.push('require');
      judged.push([...requests]);
      approvers.push(approve);
      return state.allowed ? { allowed: true } : { allowed: false, message: '<不准的原因>' };
    },
    permitted: async () => undefined,
    async processEnv(mode: 'sandbox' | 'host') {
      order.push(`env:${mode}`);
      if (state.exec === 'none') throw new Error('<没有本地效果>');
      return opts.env ?? { ZZ_HOST_ENV: '1' };
    },
  };
  Object.defineProperty(fake, REACH_CREDENTIAL, { value: true });
  const credential = fake as unknown as ReachCredential;
  const sandboxCalls: SandboxCommand[] = [];
  const sandbox: SandboxService | undefined = opts.sandbox && {
    status: opts.sandbox,
    async spawn(command) {
      order.push('sandbox');
      sandboxCalls.push(command);
      return HANDLE;
    },
  };
  const procCalls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
  const proc = {
    spawn(cmd: string, args: readonly string[], spawnOpts: SpawnOptions) {
      order.push('host');
      procCalls.push({ cmd, args, opts: spawnOpts });
      return HANDLE;
    },
  } as unknown as ProcessService;
  const services = {
    sandbox: { present: sandbox !== undefined, use: sandbox as SandboxService },
    proc,
  };
  return { credential, state, services, order, judged, approvers, sandboxCalls, procCalls };
}

const approve = async () => ({ ok: true as const });
const signal = new AbortController().signal;
const COMMAND = { cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/zz/w', signal };
/** 经沙箱起时由 prepareCommand 填的 */
const FILLED = { approveCreated: expect.any(Function), ended: expect.any(Function) };
/** 工具自己要碰的目标 */
const OWN: ReachRequest[] = [{ effect: 'read', path: '/zz/in.docx' }];
/** 申请出沙箱的读写与联网，路径一条相对、一条绝对 */
const ESCAPE: SandboxEscape = { read: ['lib', '/zz/abs'], write: ['out'], network: true };

describe('prepareCommand：先交判定，准了再起', () => {
  it('沙箱档、沙箱能用：命令本身、申请的读写与联网、工具自己的目标一起交一次（带上 approve）；start 经沙箱起，命令带上凭据', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    const start = await prepareCommand(f.services, {
      credential: f.credential,
      approve,
      escape: ESCAPE,
      requests: OWN,
    });
    expect(f.judged).toEqual([
      [
        { effect: 'exec', host: false },
        { effect: 'read', path: '/zz/w/lib' },
        { effect: 'read', path: '/zz/abs' },
        { effect: 'write', path: '/zz/w/out' },
        { effect: 'network' },
        ...OWN,
      ],
    ]);
    expect(f.approvers).toEqual([approve]);
    expect(f.order).toEqual(['require']);
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['require', 'sandbox']);
    expect(f.sandboxCalls).toEqual([{ ...COMMAND, credential: f.credential, ...FILLED }]);
  });

  it.each([
    ['沙箱档、沙箱不在', { exec: 'sandbox' as const }, {}],
    [
      '沙箱档、沙箱不能用',
      { exec: 'sandbox' as const, sandbox: { available: false, reason: textLines(['zz']) } as SandboxStatus },
      {},
    ],
    ['全机档（沙箱能用也一样）', { exec: 'host' as const, sandbox: { available: true } as SandboxStatus }, {}],
    [
      '申请了 host（沙箱能用）',
      { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus },
      { host: true } as const,
    ],
  ])('%s：交在沙箱外执行与工具自己的目标（申请的读写与联网不交）；start 在本机起，起的时候取宿主环境', async (_label, opts, host) => {
    const f = fakes(opts);
    const start = await prepareCommand(f.services, {
      credential: f.credential,
      approve,
      escape: { ...ESCAPE, ...host },
      requests: OWN,
    });
    expect(f.judged).toEqual([[{ effect: 'exec', host: true }, ...OWN]]);
    expect(f.order).toEqual(['require']);
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['require', 'env:host', 'host']);
    expect(f.procCalls).toEqual([
      { cmd: '/bin/sh', args: ['-c', 'true'], opts: { cwd: '/zz/w', env: { ZZ_HOST_ENV: '1' }, signal } },
    ]);
  });

  it('命令另加的环境变量：本机一路叠在宿主环境上（同名的以命令的为准，值为 undefined 的不设），沙箱一路原样交给沙箱', async () => {
    const env = { ZZ_ARG: '甲', ZZ_HOST_ENV: '命令的', ZZ_UNSET: undefined };
    const host = fakes({ exec: 'host', env: { ZZ_HOST_ENV: '1', ZZ_KEEP: '2', ZZ_UNSET: '<旧值>' } });
    await (await prepareCommand(host.services, { credential: host.credential }))({ ...COMMAND, env });
    // 进程服务按 Node 的约定跳过值为 undefined 的变量
    expect(host.procCalls[0].opts.env).toStrictEqual({
      ZZ_HOST_ENV: '命令的',
      ZZ_KEEP: '2',
      ZZ_ARG: '甲',
      ZZ_UNSET: undefined,
    });
    const boxed = fakes({ exec: 'sandbox', sandbox: { available: true } });
    await (await prepareCommand(boxed.services, { credential: boxed.credential }))({ ...COMMAND, env });
    expect(boxed.sandboxCalls).toStrictEqual([{ ...COMMAND, env, credential: boxed.credential, ...FILLED }]);
  });

  it('本机一路按平台认同名：Windows 上不分大小写，宿主环境里只差大小写的变量让给命令另加的；别的系统上两个都留着', async () => {
    const base = { ARG_TEXT: '<旧值>', Arg_Note: '<旧值>', ZZ_KEEP: '2' };
    const env = { ARG_text: '新的', ARG_note: undefined };
    for (const [value, expected] of [
      ['win32', { ZZ_KEEP: '2', ...env }],
      ['linux', { ...base, ...env }],
    ] as const) {
      const host = fakes({ exec: 'host', env: base, platform: value });
      await (await prepareCommand(host.services, { credential: host.credential }))({ ...COMMAND, env });
      expect(host.procCalls[0].opts.env).toStrictEqual(expected);
    }
  });

  it('参数原样接成命令行的要求随命令交给沙箱，也交给进程服务', async () => {
    const boxed = fakes({ exec: 'sandbox', sandbox: { available: true } });
    const host = fakes({ exec: 'host' });
    for (const { services, credential } of [boxed, host])
      await (await prepareCommand(services, { credential }))({ ...COMMAND, verbatim: true });
    expect([boxed.sandboxCalls[0].verbatim, host.procCalls[0].opts.verbatim]).toEqual([true, true]);
  });

  it('沙箱里的命令该联网却没有公网代理：照起，结果的错误输出末尾写明没联网的原因；在本机起的不写', async () => {
    const boxed = fakes({ exec: 'sandbox', sandbox: { available: true }, networkUnavailable: '<没有代理的原因>' });
    const handle = await (await prepareCommand(boxed.services, { credential: boxed.credential }))(COMMAND);
    expect(boxed.sandboxCalls).toHaveLength(1);
    expect(handle.pid).toBe(HANDLE.pid);
    expect(await handle.wait()).toEqual({
      code: 7,
      signal: null,
      stdout: '',
      stderr: 'zz-stderr\n[这条命令没联网：<没有代理的原因>]',
    });
    const hosted = fakes({ exec: 'sandbox', networkUnavailable: '<没有代理的原因>' });
    expect(await (await prepareCommand(hosted.services, { credential: hosted.credential }))(COMMAND)).toBe(HANDLE);
  });

  it('沙箱事后问新建的受保护文件留不留：按申请写这些路径本身交判定（是链接的不按指到的地方），准不准照它回；卡上写明已经在了，说明只写一遍，附上写在卡上的原因；没有审批的照样交', async () => {
    const paths = ['/zz/w/.envrc', '/zz/w/.vscode'];
    const requests = paths.map(path => ({ effect: 'write', path, whole: true }));
    for (const allowed of [true, false]) {
      const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
      const given: unknown[] = [];
      const start = await prepareCommand(f.services, {
        credential: f.credential,
        approve: async (judgments, reason) => {
          given.push(toSource([...judgments]), reason);
          return { ok: true };
        },
      });
      await start(COMMAND);
      f.state.allowed = allowed;
      expect(await f.sandboxCalls[0].approveCreated?.(paths)).toBe(allowed);
      expect(f.judged[1]).toEqual(requests);
      await f.approvers[1]?.([
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: '写 /zz/w/.envrc：<原因>' },
        { ok: true, inRange: false, ask: '写 /zz/w/.vscode：<原因>' },
      ]);
      expect(given).toEqual([
        [
          { ok: true, inRange: true },
          {
            ok: true,
            inRange: false,
            ask: '命令跑着的时候它们新出现、换掉或删掉了（也可能是别的程序做的），准了就照现在的样子留着；不准的，新出现的改名挪开，换掉、删掉的链接建回来。写 /zz/w/.envrc：<原因>',
          },
          { ok: true, inRange: false, ask: '写 /zz/w/.vscode：<原因>' },
        ],
        '命令结束后才查得出：这个系统上的沙箱当场拦不住新建',
      ]);
    }
    const bare = fakes({ exec: 'sandbox', sandbox: { available: true } });
    await (await prepareCommand(bare.services, { credential: bare.credential }))(COMMAND);
    await bare.sandboxCalls[0].approveCreated?.(paths);
    expect(bare.approvers).toEqual([undefined, undefined]);
  });

  it('没有申请、没有工具自己的目标：只交命令本身', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    await prepareCommand(f.services, { credential: f.credential, approve });
    expect(f.judged).toEqual([[{ effect: 'exec', host: false }]]);
  });

  it.each([
    ['在沙箱里', { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus }],
    ['在本机', { exec: 'host' as const }],
  ])('判定不准（%s）：抛出它回的话，不取环境，什么都不起', async (_label, opts) => {
    const f = fakes({ ...opts, allowed: false });
    await expect(prepareCommand(f.services, { credential: f.credential, approve })).rejects.toThrow('<不准的原因>');
    expect(f.order).toEqual(['require']);
    expect(f.sandboxCalls).toEqual([]);
    expect(f.procCalls).toEqual([]);
  });
});

describe('prepareCommand：起每条命令时按凭据此刻在哪执行', () => {
  it('判定时在沙箱里、起之前改成全机档：这条在本机起，宿主环境此刻取', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    const start = await prepareCommand(f.services, { credential: f.credential, approve });
    await start(COMMAND);
    f.state.exec = 'host';
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['require', 'sandbox', 'env:host', 'host']);
  });

  it('判定时在本机（全机档）、起之前改回沙箱档：这条在沙箱里起', async () => {
    const f = fakes({ exec: 'host', sandbox: { available: true } });
    const start = await prepareCommand(f.services, { credential: f.credential, approve });
    await start(COMMAND);
    f.state.exec = 'sandbox';
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['require', 'env:host', 'host', 'sandbox']);
  });

  it.each([
    ['判定时在沙箱里', { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus }],
    ['判定时在本机', { exec: 'host' as const }],
  ])('%s、起之前关掉了本机读写：抛错，什么都不起', async (_label, opts) => {
    const f = fakes(opts);
    const start = await prepareCommand(f.services, { credential: f.credential, approve });
    f.state.exec = 'none';
    await expect(start(COMMAND)).rejects.toThrow('<没有本地效果>');
    expect(f.sandboxCalls).toEqual([]);
    expect(f.procCalls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')(
  '命令的上限：凭据带上限时，起命令加时长上限、每个进程的 CPU 秒数与单个文件的大小',
  () => {
    const LIMITS: CommandLimits = { seconds: 60, cpuSeconds: 7, bytes: 1024 * 9 + 100, entries: 50_000, folders: [] };
    /** sh 的 ulimit -f 一块多大：macOS 上 1024 字节，别的系统上 512 字节。LIMITS.bytes 取整后都是 9 KB */
    const BLOCKS = process.platform === 'darwin' ? 9 : 18;

    it.each([
      ['本机', { exec: 'host' as const }],
      ['沙箱里', { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus }],
    ])('%s：经 sh 先设 ulimit（CPU 秒数；文件大小按本系统的 sh 一块多大取整）再换成命令；中止信号换成带时长上限的', async (_label, opts) => {
      const f = fakes({ ...opts, limits: LIMITS });
      const start = await prepareCommand(f.services, { credential: f.credential });
      await start(COMMAND);
      const [command] = [...f.procCalls, ...f.sandboxCalls];
      expect([command.cmd, ...command.args]).toEqual([
        '/bin/sh',
        '-c',
        `ulimit -t 7 && ulimit -f ${BLOCKS} && exec "$0" "$@"`,
        '/bin/sh',
        '-c',
        'true',
      ]);
      const passed = 'opts' in command ? command.opts.signal : command.signal;
      expect(passed).toBeInstanceOf(AbortSignal);
      expect(passed).not.toBe(signal);
    });

    it.each([
      ['命令结束之后沙箱查新建的文件、等人回的时间不算进时长上限', true, ''],
      ['还没说命令结束的照算', false, expect.stringContaining('超过单条命令的时长上限 1 秒')],
    ])('%s', async (_name, ends, stderr) => {
      const f = fakes({ exec: 'sandbox', sandbox: { available: true }, limits: { ...LIMITS, seconds: 1 } });
      f.services.sandbox.use = {
        status: { available: true },
        spawn: async command =>
          ({
            wait: async () => {
              if (ends) command.ended?.();
              await new Promise(done => setTimeout(done, 1500));
              return { code: 0, signal: null, stdout: '', stderr: '' };
            },
          }) as unknown as SpawnHandle,
      };
      const handle = await (await prepareCommand(f.services, { credential: f.credential }))(COMMAND);
      expect((await handle.wait()).stderr).toEqual(stderr);
    });

    it('沙箱起命令之前找路径花的时间不算进时长上限', async () => {
      const f = fakes({ exec: 'sandbox', sandbox: { available: true }, limits: { ...LIMITS, seconds: 1 } });
      f.services.sandbox.use = {
        status: { available: true },
        spawn: async command => {
          await new Promise(done => setTimeout(done, 1200));
          command.signal?.throwIfAborted();
          return {
            wait: async () => ({ code: 0, signal: null, stdout: 'ran', stderr: '' }),
          } as unknown as SpawnHandle;
        },
      };
      const handle = await (await prepareCommand(f.services, { credential: f.credential }))(COMMAND);
      expect(await handle.wait()).toMatchObject({ stdout: 'ran', stderr: '' });
    });

    describe('真跑', () => {
      let dir: string;
      /** 命令留下的后台进程：afterEach 收掉 */
      const leftovers: number[] = [];
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'zz-limits-'));
      });
      afterEach(() => {
        for (const pid of leftovers.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      });

      const run = async (limits: CommandLimits | undefined, script: string, abort?: AbortSignal) => {
        const f = fakes({ exec: 'host', limits, env: { PATH: '/usr/bin:/bin' } });
        const proc = new LocalProcessService({} as unknown as StorageService);
        const start = await prepareCommand({ sandbox: f.services.sandbox, proc }, { credential: f.credential });
        return (await start({ cmd: '/bin/sh', args: ['-c', script], cwd: dir, signal: abort })).wait();
      };

      it('到了时长上限停下，错误输出末尾写明；中止之前就结束的照常', async () => {
        const began = Date.now();
        const slept = await run({ ...LIMITS, seconds: 1 }, 'echo started >&2; sleep 5');
        expect(slept.signal).not.toBeNull();
        expect(slept.stderr).toBe('started\n\n[超过单条命令的时长上限 1 秒，已停下]');
        expect(Date.now() - began).toBeLessThan(4500);
        expect(await run({ ...LIMITS, seconds: 1 }, 'echo ok')).toMatchObject({ code: 0, stdout: 'ok\n', stderr: '' });
      });

      it('命令自己接住停止信号、照常退出的：同样写明到了时长上限', async () => {
        const stopped = await run({ ...LIMITS, seconds: 1 }, "trap 'exit 0' TERM; sleep 5 & wait");
        expect(stopped).toMatchObject({ code: 0, stderr: '\n[超过单条命令的时长上限 1 秒，已停下]' });
      });

      it('调用方先中止、命令拖到时长上限之后才停下的：不写成超过时长上限', async () => {
        const caller = new AbortController();
        setTimeout(() => caller.abort(), 300);
        // 忽略 SIGTERM：进程服务宽限之后强制结束，那时时长上限已到
        const stopped = await run({ ...LIMITS, seconds: 1 }, "trap '' TERM; sleep 5", caller.signal);
        expect(stopped.signal).not.toBeNull();
        expect(stopped.stderr).toBe('');
      });

      /** 跑一条转到后台就退出的命令，交回后台进程的 pid */
      const leaveBackground = async (limits: CommandLimits | undefined, abort?: AbortSignal) => {
        const result = await run(limits, 'sleep 30 >/dev/null 2>&1 & echo $!', abort);
        const pid = Number(result.stdout.trim());
        leftovers.push(pid);
        return pid;
      };

      it('命令先退出、留下同组的后台进程：上限之前不停，到了时长上限整组停下', async () => {
        const began = Date.now();
        const background = await leaveBackground({ ...LIMITS, seconds: 2 });
        expect(alive(background), '命令刚退出').toBe(true);
        await new Promise(done => setTimeout(done, 1000 - (Date.now() - began)));
        expect(alive(background), '还没到时长上限').toBe(true);
        // 时长上限 2 秒，进程服务从中止到整组强制结束的宽限 2 秒
        await vi.waitFor(() => expect(alive(background)).toBe(false), { timeout: 5000 });
      });

      it('没设时长上限：命令留下的后台进程不随调用停下', async () => {
        const background = await leaveBackground(undefined, new AbortController().signal);
        await new Promise(done => setTimeout(done, 1500));
        expect(alive(background)).toBe(true);
      });

      it.runIf(existsSync('/bin/dash'))('sh 是 dash 的系统（Debian、Ubuntu）上也设得上', async () => {
        const f = fakes({ exec: 'host', limits: LIMITS });
        await (await prepareCommand(f.services, { credential: f.credential }))(COMMAND);
        const { cmd, args } = f.procCalls[0];
        expect(cmd).toBe('/bin/sh');
        const out = spawnSync('/bin/dash', [...args.slice(0, 2), '/bin/sh', '-c', 'echo ran'], { encoding: 'utf-8' });
        expect([out.stdout, out.stderr]).toEqual(['ran\n', '']);
      });

      it('ulimit 在命令里生效：CPU 秒数与文件块数照上限，写超过单个文件上限的文件写不成', async () => {
        expect((await run(LIMITS, 'ulimit -t; ulimit -f')).stdout).toBe(`7\n${BLOCKS}\n`);
        const file = join(dir, 'big');
        const wrote = await run(LIMITS, `head -c 20000 /dev/zero > ${file}`);
        expect(wrote.code !== 0 || wrote.signal !== null).toBe(true);
        expect(statSync(file).size).toBe(1024 * 9);
      });
    });
  },
);
