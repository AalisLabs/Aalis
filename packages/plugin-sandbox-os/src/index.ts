// ============================================================
// @aalis/plugin-sandbox-os — sandbox 的操作系统实现：macOS 经 sandbox-exec，Linux 经 bubblewrap，Windows 经微软的 MXC 组件
//
// 启动时经进程服务真跑一次最小的沙箱命令，跑得起来才算能用；别的系统不探测，按不能用。spawn 按凭据取策略与环境，翻成本系统的
// 规则（macOS 是 seatbelt.ts，Linux 是 linux.ts，Windows 是 windows.ts）后经进程服务起，命令的输出、等待与中止都是进程服务的那一套。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 工具链目录按 PATH 各项的真实路径推出，这些路径不在存储根里
import { realpath } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 推工具链目录时不把用户主目录整个放出来，要知道它在哪
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { type ProcessService, processService, type SpawnHandle, type SpawnOptions } from '@aalis/api-process';
import { isReachCredential } from '@aalis/api-reach';
import { overlayEnv, type SandboxCommand, type SandboxService, type SandboxStatus, sandbox } from '@aalis/api-sandbox';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { TextError, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { whyEnded } from './gate.js';
import { Bubblewrap, findBwrap, newWorkDir, trial } from './linux.js';
import type { LocatedSandbox } from './located.js';
import { policyOf } from './mounts.js';
import { stepsOf } from './scan.js';
import { seatbeltProfile } from './seatbelt.js';
import { t } from './texts.js';
import { Mxc, trial as trialOnWindows, whyFailed } from './windows.js';

/** 用绝对路径起，不经 PATH 找 */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** 探测的命令读到了沙箱该拒的，以这个退出码退出 */
const LEAKED = 3;

type TrialOptions = SpawnOptions & { readonly signal: AbortSignal };

/** POSIX 上试跑的命令：denied 该读不到，读到了以 {@link LEAKED} 退出 */
const unless = (denied: string) => ['/bin/sh', '-c', `if ${denied} > /dev/null 2>&1; then exit ${LEAKED}; fi`];

/**
 * 各系统上最小的沙箱命令，读一处规则里拒了的：找到启动器 launcher（Windows 上没装上时没有），用它起 start（挂上的核对不上时没有句柄），
 * 至多等 timeout；failed 是跑不起来时写给人看的原因
 */
const PROBES = {
  darwin: {
    launcher: () => SANDBOX_EXEC,
    timeout: 5000,
    start(proc: ProcessService, launcher: string, options: TrialOptions) {
      const profile = '(version 1) (allow default) (deny file-read-data (literal "/private/etc/hosts"))';
      return proc.spawn(launcher, ['-p', profile, ...unless('cat /etc/hosts')], options);
    },
    failed: (result: string | TextRef) => t('seatbeltFailed', { reason: result }),
  },
  linux: {
    launcher: findBwrap,
    timeout: 5000,
    // 每个系统上都是真实的目录，sh 用不到
    start: (proc: ProcessService, launcher: string, options: TrialOptions) =>
      trial(proc, launcher, '/sys', unless('ls /sys'), options),
    failed: (reason: string | TextRef) => t('bwrapFailed', { reason }),
  },
  win32: {
    // 只在 Windows 上装的包：它与它带的组件都可能没装上
    launcher: () =>
      import('@aalis/util-node-sandbox-windows').then(
        ({ launcherPath }) => launcherPath(),
        () => undefined,
      ),
    // 装好后第一次跑，组件的文件要先过一遍杀毒
    timeout: 20_000,
    start(proc: ProcessService, launcher: string, options: TrialOptions) {
      const hosts = join(process.env.SystemRoot!, 'System32', 'drivers', 'etc', 'hosts');
      const command = `type ${hosts} >nul 2>nul && exit ${LEAKED}`;
      return trialOnWindows(proc, launcher, hosts, command, options);
    },
    failed: (reason: string | TextRef) => t('windowsFailed', { reason }),
  },
};
const probeOf = (platform: NodeJS.Platform) =>
  platform in PROBES ? PROBES[platform as keyof typeof PROBES] : undefined;

/**
 * 跑一次最小的沙箱命令，起得来、该拒的读真的读不到才算能用，交回启动器；起不来的带上它报的第一行。停用、停机时随 signal 中止并
 * 抛出（不落成「不能用」），启动器阻塞时也不拖住停机
 */
async function probe(
  proc: ProcessService,
  signal: AbortSignal,
): Promise<{ readonly status: SandboxStatus; readonly launcher?: string }> {
  const tried = probeOf(process.platform);
  const unusable = (reason: TextRef) => ({ status: { available: false, reason } as const });
  if (!tried) return unusable(t('noPlatform', { platform: process.platform }));
  try {
    const launcher = await tried.launcher();
    if (!launcher) return unusable(t('windowsMissing'));
    const handle: SpawnHandle | undefined = await tried.start(proc, launcher, { timeout: tried.timeout, signal });
    const result = await handle?.wait();
    signal.throwIfAborted();
    if (result?.code === 0) return { status: { available: true }, launcher };
    const enforced = result && result.code !== LEAKED;
    return unusable(enforced ? tried.failed(whyFailed(result) ?? whyEnded(result)) : t('notEnforced'));
  } catch (err) {
    signal.throwIfAborted();
    return unusable(tried.failed(textOf(err)));
  }
}

/** 用户主目录下各应用放数据的地方（shell 历史、登录状态、缓存），不是工具链 */
const APP_DATA = [
  ...['.local', '.local/share', '.local/state', '.config', '.cache'],
  ...['Library', 'AppData/Local', 'AppData/Roaming'],
];

/**
 * 读限在根里时另放的工具链目录：PATH 里每一项取真实路径，是 bin、sbin 时取上一级（同一套工具的库与脚本在那里），Windows 上还有 cmd：
 * Git for Windows 只把它写进 PATH，真正的程序在旁边的 mingw64 里。走到它经过的链接（各版本旁边的 current）也放：看不到链接，照 PATH 的写法
 * 就找不到里面的命令；Windows 上不放也跟得过去。上一级是根目录、用户主目录、它的上级或 APP_DATA 里的时只放这一项本身，这一项本身也是的
 * 跳过。用户主目录按写法与真实路径都比：PATH 的各项取的是真实路径，主目录是链接时只比写法认不出它。相对路径、取不到真实路径的与经过
 * movable 的（见 {@link stepsOf}）跳过
 */
async function toolchainDirs(path: string | undefined, movable: readonly string[]): Promise<string[]> {
  const home = homedir();
  const real = diskAnswers(home).then(() => realpath(home));
  const homes = [home, await real.catch(() => home)];
  const data = homes.flatMap(each => APP_DATA.map(name => join(each, name)));
  const wide = (dir: string) =>
    dirname(dir) === dir || data.includes(dir) || homes.some(each => dir === each || each.startsWith(`${dir}${sep}`));
  const windows = process.platform === 'win32';
  const inner = ['bin', 'sbin', ...(windows ? ['cmd'] : [])];
  const dirs = new Set<string>();
  for (const entry of (path ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const real = await diskAnswers(entry)
      .then(() => realpath(entry))
      .catch(() => undefined);
    if (!real) continue;
    const steps = await stepsOf(entry, movable);
    if (steps.length === 0) continue;
    const dir = inner.includes(basename(real)) && !wide(dirname(real)) ? dirname(real) : real;
    if (wide(dir)) continue;
    for (const each of [dir, ...(windows ? [] : steps.slice(0, -1))]) dirs.add(each);
  }
  return [...dirs];
}

class OsSandbox implements SandboxService {
  /** activation 是本插件这次激活的中止信号：调用方没中止、本插件停用或重启时，沙箱里的命令同样停下。located 在按位置拦的系统上有 */
  constructor(
    private readonly proc: ProcessService,
    readonly status: SandboxStatus,
    private readonly activation: AbortSignal,
    private readonly located?: LocatedSandbox,
  ) {}

  async spawn(command: SandboxCommand) {
    const { cmd, args, cwd, env: extra, credential, signal: caller } = command;
    if (!this.status.available) throw new TextError(t('unavailable', { reason: this.status.reason }));
    if (!isReachCredential(credential)) throw new TextError(t('notCredential'));
    const given = await credential.processEnv('sandbox');
    // 工具链目录只按凭据给的 PATH 算：命令另加的环境变量不放宽读的范围
    const { write, dirs } = policyOf(command);
    const toolchain = await toolchainDirs(given.PATH, [...write, ...dirs]);
    const env = overlayEnv(credential.platform, given, extra);
    const signal = caller ? AbortSignal.any([caller, this.activation]) : this.activation;
    if (this.located) return this.located.spawn({ command, env, PATH: given.PATH, toolchain, signal });
    // 策略在起进程的同一拍取：等环境的期间改了档位，按改过的
    const profile = seatbeltProfile(policyOf(command), toolchain);
    return this.proc.spawn(SANDBOX_EXEC, ['-p', profile, cmd, ...args], { cwd, env, signal });
  }

  expectWrite(path: string): (from?: string) => void {
    return this.located?.expectWrite(path) ?? (() => {});
  }
}

export default definePlugin({
  name: '@aalis/plugin-sandbox-os',
  displayName: t('displayName'),
  subsystem: 'tools',
  uses: { processService, logger, lifecycle, provide },
  async apply(caps) {
    // 业务句柄每次调用转发给当前选中的提供者，process 提供者换人后无需重启本插件
    const proc = caps.processService.use;
    const { signal, onDispose } = caps.lifecycle.use;
    const { status, launcher } = await probe(proc, signal);
    if (!status.available) caps.logger.use.warn(toSource(t('unavailable', { reason: status.reason })));
    let located: LocatedSandbox | undefined;
    if (launcher && process.platform === 'linux')
      located = new Bubblewrap(proc, caps.logger.use, signal, launcher, await newWorkDir());
    else if (launcher && process.platform === 'win32') located = new Mxc(proc, caps.logger.use, signal, launcher);
    onDispose(() => located?.close());
    caps.provide.use(sandbox, new OsSandbox(proc, status, signal, located));
  },
});
