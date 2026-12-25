// ============================================================
// @aalis/plugin-sandbox-os — sandbox 的操作系统实现（这一版只有 macOS：sandbox-exec）
//
// 启动时经进程服务真跑一次最小的 sandbox-exec 命令，跑得起来才算能用；别的系统不探测，按不能用。spawn 按凭据取策略与环境，
// 翻成 Seatbelt 规则（seatbelt.ts）后经进程服务起 sandbox-exec，命令的输出、等待与中止都是进程服务的那一套。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 工具链目录按 PATH 各项的真实路径推出，这些路径不在存储根里
import { readlink, realpath } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 推工具链目录时不把用户主目录整个放出来，要知道它在哪
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { type ExecResult, type ProcessService, processService } from '@aalis/api-process';
import { isReachCredential, matchesRule } from '@aalis/api-reach';
import { type SandboxCommand, type SandboxService, type SandboxStatus, sandbox } from '@aalis/api-sandbox';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-content-dirs';
import { seatbeltProfile } from './seatbelt.js';
import { t } from './texts.js';

/** 用绝对路径起，不经 PATH 找 */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * 跑一次放开一切的 sandbox-exec，退出码为 0 才算能用。停用、停机时随 signal 中止并抛出（不落成「不能用」），启动器阻塞时也
 * 不拖住停机
 */
async function probe(proc: ProcessService, signal: AbortSignal): Promise<SandboxStatus> {
  if (process.platform !== 'darwin')
    return { available: false, reason: t('noPlatform', { platform: process.platform }) };
  let result: ExecResult | undefined;
  let error: unknown;
  try {
    result = await proc
      .spawn(SANDBOX_EXEC, ['-p', '(version 1) (allow default)', '/usr/bin/true'], {
        stdio: 'ignore',
        timeout: 5000,
        signal,
      })
      .wait();
  } catch (err) {
    error = err;
  }
  signal.throwIfAborted();
  if (result?.code === 0) return { available: true };
  const reason = result
    ? result.code === null
      ? t('killed', { signal: String(result.signal) })
      : t('exitCode', { code: result.code })
    : textOf(error);
  return { available: false, reason: t('probeFailed', { reason }) };
}

/** 走到 path 经过的每个链接（按它的真实上级写）与走到的地方；链接太多的（多半绕成圈）停在半路 */
async function stepsOf(path: string): Promise<string[]> {
  const links: string[] = [];
  let rest = path.split('/').filter(Boolean);
  let at = '/';
  for (let name = rest.shift(); name !== undefined && links.length < 40; name = rest.shift()) {
    const next = join(at, name);
    const target = await readlink(next).catch(() => undefined);
    if (target === undefined) {
      at = next;
      continue;
    }
    links.push(next);
    rest = [...resolve(at, target).split('/').filter(Boolean), ...rest];
    at = '/';
  }
  return [...links, at];
}

/** 用户主目录下各应用放数据的地方（shell 历史、登录状态、缓存），不是工具链 */
const APP_DATA = ['.local', '.local/share', '.local/state', '.config', '.cache', 'Library'];

/**
 * 读限在根里时另放的工具链目录：PATH 里每一项取真实路径，是 bin、sbin 时取上一级（同一套工具的库与脚本在那里）。上一级是根目录、
 * 用户主目录、它的上级或 APP_DATA 里的时只放这一项本身，这一项本身也是的跳过。用户主目录按写法与真实路径都比：PATH 的各项取的是
 * 真实路径，主目录是链接时只比写法认不出它。相对路径与取不到真实路径的跳过；走到它经过的有一处在 write（可写的根）里的也跳过：
 * 命令把那里的链接换掉，下一条命令照着放开的就是别处
 */
async function toolchainDirs(path: string | undefined, write: readonly string[]): Promise<string[]> {
  const home = homedir();
  const homes = [home, await realpath(home).catch(() => home)];
  const data = homes.flatMap(each => APP_DATA.map(name => join(each, name)));
  const wide = (dir: string) =>
    dir === '/' || data.includes(dir) || homes.some(each => dir === each || each.startsWith(`${dir}/`));
  const movable = (at: string) => write.some(root => matchesRule({ path: root }, at, process.platform));
  const dirs = new Set<string>();
  for (const entry of (path ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const real = await diskAnswers(entry)
      .then(() => realpath(entry))
      .catch(() => undefined);
    if (!real || (await stepsOf(entry)).some(movable)) continue;
    if (['bin', 'sbin'].includes(basename(real)) && !wide(dirname(real))) dirs.add(dirname(real));
    else if (!wide(real)) dirs.add(real);
  }
  return [...dirs];
}

class OsSandbox implements SandboxService {
  /** activation 是本插件这次激活的中止信号：调用方没中止、本插件停用或重启时，沙箱里的命令同样停下 */
  constructor(
    private readonly proc: ProcessService,
    readonly status: SandboxStatus,
    private readonly activation: AbortSignal,
  ) {}

  async spawn({ cmd, args, cwd, env: extra, credential, signal }: SandboxCommand) {
    if (!this.status.available) throw new TextError(t('unavailable', { reason: this.status.reason }));
    if (!isReachCredential(credential)) throw new TextError(t('notCredential'));
    const env = await credential.processEnv('sandbox');
    // 工具链目录只按凭据给的 PATH 算：命令另加的环境变量不放宽读的范围
    const toolchain = await toolchainDirs(env.PATH, credential.sandboxPolicy().write);
    // 策略在起进程的同一拍取：等环境的期间改了档位，按改过的
    const profile = seatbeltProfile(credential.sandboxPolicy(), toolchain);
    return this.proc.spawn(SANDBOX_EXEC, ['-p', profile, cmd, ...args], {
      cwd,
      env: { ...env, ...extra },
      signal: signal ? AbortSignal.any([signal, this.activation]) : this.activation,
    });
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
    const status = await probe(proc, caps.lifecycle.use.signal);
    if (!status.available) caps.logger.use.warn(toSource(t('unavailable', { reason: status.reason })));
    caps.provide.use(sandbox, new OsSandbox(proc, status, caps.lifecycle.use.signal));
  },
});
