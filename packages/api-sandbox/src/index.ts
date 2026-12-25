// ============================================================
// @aalis/api-sandbox — 沙箱契约
//
// 按触及凭据在操作系统的隔离里起命令。隔离到哪一步（读写哪些路径、联不联网、联网时连的公网代理、连得到哪些 socket）只由触及生成
// （凭据的 sandboxPolicy()），沙箱照它翻成本系统的规则；命令的环境同样取自凭据（processEnv('sandbox')），调用方只能另加或不设变量。
// 调用方不自己拼策略。起命令的工具经 prepareCommand 先交判定、再按档位与申请在沙箱里或在本机起，经 commandResult 收结果。
// ============================================================

import { estimateTextTokens, largestFitting } from '@aalis/api-llm';
import type { ProcessService, SpawnHandle } from '@aalis/api-process';
import type { HostPlatform, ReachCredential, ReachRequest } from '@aalis/api-reach';
import type { SandboxEscape, ToolCallContext } from '@aalis/api-tools';
import { defineService, type ServiceSelection } from '@aalis/core';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { tailChars, truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

/** 这台机器上的沙箱：能用，或不能用的原因（给人看，写明怎么办） */
export type SandboxStatus = { readonly available: true } | { readonly available: false; readonly reason: TextRef };

/** 在沙箱里起的一条命令 */
export interface SandboxCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  /** 参数原样接成命令行，语义同 api-process 的 spawn */
  readonly verbatim?: boolean;
  /** 工作目录（本机绝对路径） */
  readonly cwd: string;
  /**
   * 这条命令另加的环境变量，叠在凭据给的环境上：同名的以这里的为准（Windows 上变量名不分大小写，只差大小写的也算同名），值为
   * undefined 的是这条命令里不设的变量
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 这次工具调用的触及凭据：策略与环境按它此刻的状态取，含这次调用批过的目标 */
  readonly credential: ReachCredential;
  /** 中止：停掉整个进程组，语义同 api-process 的 spawn */
  readonly signal?: AbortSignal;
  /**
   * 有的沙箱当场拦不住新建受保护的文件（如 Linux 上的），命令结束后才查得出：交来新出现、换掉或删掉了的各路径，准了就留着，不准的由
   * 沙箱改名挪开、链接建回来，结果的错误输出写明。没给的按不准
   */
  approveCreated?(paths: readonly string[]): Promise<boolean>;
  /** 命令只看不写：可写的只有本会话临时区。不管在沙箱外执行的 */
  readonly readOnly?: true;
  /** 命令结束时调：之后沙箱还要查新建的文件、等人批。没有这一段的沙箱不调 */
  ended?(): void;
}

export interface SandboxService {
  readonly status: SandboxStatus;
  /**
   * 在沙箱里起命令，回进程句柄（输出、等待与中止同 api-process 的 spawn）。沙箱不能用、凭据不是触及插件签发的、此刻这次调用的
   * 命令不在沙箱里执行（档位改了，或没有本地效果）时抛错
   */
  spawn(command: SandboxCommand): Promise<SpawnHandle>;
  /**
   * 文件工具准了写这个路径（本机的真实路径），正要写；写完（成没成都算）调交回的函数，移成了的先调移到的那一端的，给它原来在哪。命令结束后才查
   * 新建的受保护文件的沙箱凭它认出：这不是这时在跑的、写完之前起的命令建的，不用问；从那条命令写不到的地方移进来的目录，里面原有的也是
   */
  expectWrite?(path: string): (from?: string) => void;
}

/** `sandbox` 是普通调用型服务：业务层就是提供者的形状，每次调用打到选中的那一家 */
export const sandbox = defineService<SandboxService>('sandbox');

/** 经 prepareCommand 起的命令：凭据与事后的审批由它填 */
type LaunchCommand = Omit<SandboxCommand, 'credential' | 'approveCreated' | 'ended'>;

/** cmd 一行至多 8191 个字符，减去包在命令外面的 */
const CMD_MAX = 8170;

/**
 * 把一条要在 cwd 里执行的命令交给系统的 shell。Windows 上外面一层 cmd 把代码页换成 UTF-8，里面一层才执行命令：cmd 起来时定下它的提示用
 * 哪种编码，系统缺省的（如 GBK）读出来是乱码。命令经环境变量交进去：延迟展开（!…!）出来的内容不再当作语法，命令里的引号、& 与 % 只由里面
 * 一层解释，与直接交给它一样。Python 的输出不看代码页，另用环境变量定成 UTF-8。cmd 只执行第一行，太长的什么都不跑，cwd 在网络位置（两条
 * 反斜杠开头）时改到系统目录里执行，退出码都照给：这几种抛错。platform 是命令跑在哪种系统上，取凭据的
 */
export function shellCommand(
  command: string,
  cwd: string,
  platform: HostPlatform,
): Pick<LaunchCommand, 'cmd' | 'args' | 'cwd' | 'env' | 'verbatim'> {
  if (platform !== 'win32') return { cmd: '/bin/sh', args: ['-c', command], cwd };
  const line = command.trim();
  if (/[\r\n]/.test(line) || line.length > CMD_MAX)
    throw new Error(
      `没有执行：cmd 一次只执行一行，至多 ${CMD_MAX} 个字符。几条命令用 && 接成一行，或写成脚本文件再执行它`,
    );
  if (cwd.startsWith('\\\\'))
    throw new Error(
      `没有执行：工作目录 ${cwd} 在网络位置，cmd 进不去。把工作目录换到本机的盘上，要用网络位置里的文件，命令里写完整路径`,
    );
  return {
    cmd: 'cmd.exe',
    args: ['/d', '/v:on', '/s', '/c', '"chcp 65001>nul&!EXEC_COMMAND!"'],
    cwd,
    env: {
      EXEC_COMMAND: `cmd.exe /d /s /c "${line}"`,
      PYTHONIOENCODING: 'utf-8',
      // 程序名不从当前目录里找：沙箱里的命令写得进那里，放一个 git.bat，之后在本机执行的 git 就是它
      NoDefaultCurrentDirectoryInExePath: '1',
    },
    verbatim: true,
  };
}

/**
 * 起命令的一次调用：先交判定，准了回 start 再起。交什么判定按凭据此刻在哪执行、沙箱在不在且能用、申请了 host 没有：
 * - 在沙箱里：交「在沙箱里执行」、申请的读写（路径经凭据的 at 取绝对路径）与联网，批过的由凭据并进这条命令的沙箱策略；
 * - 在本机（命令在本机执行的档位即全机，沙箱不在、不能用，或申请了 host）：交「在沙箱外执行」（沙箱档里要问），申请的读写与
 *   联网不交（本机执行不受沙箱限制）。
 * requests 是工具自己要碰的目标（如要读的输入、要写的输出目录），与上面的一起交一次（approve 是这次工具调用的 approveFor）；
 * 不准时抛出它回的话，什么都不起。准了之后工具可以先经存储做别的（存储认这次批过的目标），再调 start 起命令。
 * start 起每条命令时按凭据那一刻在哪执行定在哪起，判定之后改了档的不再判：此刻在沙箱里执行、这次调用没在沙箱档里批过在本机
 * 执行的，经沙箱起，该联网却没有公网代理可连（凭据的 networkUnavailable）时照起、按断网跑，结果的错误输出末尾写明原因；别的
 * 在本机起，环境取凭据此刻的宿主环境，命令另加的环境变量叠在它上面，此刻没有本地效果的取环境抛错、什么都不起。
 * 凭据此刻带命令的上限（api-reach 的 CommandLimits）时，命令起来之后到了时长上限按中止停下，错误输出末尾写明，沙箱起它之前找路径、
 * 命令结束后查新建的文件与等审批的时间不算；Windows 之外经 sh 先设 ulimit 再换成命令：每个进程的 CPU 秒数，单个文件的大小（按本系统的 sh 一块多大往下取整）
 */
export async function prepareCommand(
  services: {
    readonly sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>;
    readonly proc: Pick<ProcessService, 'spawn'>;
  },
  {
    credential,
    approve,
    escape: asked = {},
    requests = [],
  }: {
    readonly credential: ReachCredential;
    readonly approve?: Parameters<ReachCredential['require']>[1];
    readonly escape?: SandboxEscape;
    readonly requests?: readonly ReachRequest[];
  },
): Promise<(command: LaunchCommand) => Promise<SpawnHandle>> {
  const { exec } = credential;
  const sandboxed =
    !asked.host && exec === 'sandbox' && services.sandbox.present && services.sandbox.use.status.available;
  const outside: ReachRequest[] = sandboxed
    ? [
        ...(asked.read ?? []).map(path => ({ effect: 'read' as const, path: credential.at(path) })),
        ...(asked.write ?? []).map(path => ({ effect: 'write' as const, path: credential.at(path) })),
        ...(asked.network ? [{ effect: 'network' as const }] : []),
      ]
    : [];
  const verdict = await credential.require([{ effect: 'exec', host: !sandboxed }, ...outside, ...requests], approve);
  if (!verdict.allowed) throw new Error(verdict.message);
  // 在沙箱档里批过在本机执行的（申请了 host，或沙箱不在、不能用）：之后仍是沙箱档时照批过的在本机起
  const hostApproved = !sandboxed && exec === 'sandbox';
  /**
   * 事后问留不留，与事先申请写这些路径是同一种判定，卡上另写明已经在了（只写一遍：聊天窗口的卡限字数）。问的是这个路径本身：新出现的是链接时，按它指到的地方问，
   * .envrc 指到项目里随便一个文件就不用问了
   */
  const keeps = async (paths: readonly string[]) => {
    const requests = paths.map(path => ({ effect: 'write' as const, path, whole: true as const }));
    const verdict = await credential.require(
      requests,
      approve &&
        (judgments => {
          const first = judgments.find(each => each.ok && each.ask !== undefined);
          return approve(
            judgments.map(each =>
              each === first && each.ok && each.ask !== undefined
                ? { ...each, ask: t('created', { ask: each.ask }) }
                : each,
            ),
            toSource(t('createdReason')),
          );
        }),
    );
    return verdict.allowed;
  };
  const spawn = async (command: LaunchCommand, ended = () => {}) => {
    // 在断开的网络盘上的目录里起进程，主线程停在那里：凭据判路径之前先看盘回不回话，没回话时抛错。判的结果不用
    await credential.permitted('read', command.cwd);
    if (credential.exec !== 'sandbox' || hostApproved)
      return services.proc.spawn(command.cmd, command.args, {
        cwd: command.cwd,
        env: overlayEnv(credential.platform, await credential.processEnv('host'), command.env),
        signal: command.signal,
        verbatim: command.verbatim,
      });
    const handle = await services.sandbox.use.spawn({ ...command, credential, approveCreated: keeps, ended });
    const offline = credential.networkUnavailable;
    return offline === undefined ? handle : noted(handle, () => `[这条命令没联网：${offline}]`);
  };
  return async command => {
    const { limits, platform } = credential;
    if (!limits) return spawn(command);
    const late = new AbortController();
    const signal = command.signal ? AbortSignal.any([command.signal, late.signal]) : late.signal;
    // 一次只设一项：dash 不收一条里写两项。文件大小按块算，macOS 的 sh 一块 1024 字节，别的系统照 POSIX 是 512 字节
    const blocks = Math.floor(limits.bytes / (platform === 'darwin' ? 1024 : 512));
    const rlimits = `ulimit -t ${limits.cpuSeconds} && ulimit -f ${blocks} && exec "$0" "$@"`;
    let ended = false;
    const handle = await spawn(
      platform === 'win32'
        ? { ...command, signal }
        : { ...command, cmd: '/bin/sh', args: ['-c', rlimits, command.cmd, ...command.args], signal },
      () => {
        ended = true;
      },
    );
    // 起来了才开始算：沙箱起它之前要在盘上找路径，隔一阵的头一条可以要几秒到几十秒
    AbortSignal.timeout(limits.seconds * 1000).addEventListener('abort', () => {
      if (!ended) late.abort();
    });
    // 到了时长上限、调用方自己没先中止的：命令自己接住停止信号照常退出的也写明
    return noted(handle, () =>
      late.signal.aborted && !command.signal?.aborted
        ? `[超过单条命令的时长上限 ${limits.seconds} 秒，已停下]`
        : undefined,
    );
  };
}

/**
 * base 叠上命令另加的 extra，同名的以 extra 为准。Windows 上变量名不分大小写：base 里与 extra 只差大小写的也去掉，两个都留下
 * 时起进程只取其中一个，不一定是 extra 的。extra 里值为 undefined 的照样留着，进程服务起进程时不设它
 */
export function overlayEnv(
  platform: HostPlatform,
  base: Readonly<Record<string, string>>,
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const fold = (name: string) => (platform === 'win32' ? name.toUpperCase() : name);
  const names = new Set(Object.keys(extra).map(fold));
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !names.has(fold(name)))), ...extra };
}

/** 句柄的 wait() 在错误输出末尾另起一行接上 note 在命令结束时给的话；给的是 undefined 时原样交回 */
function noted(handle: SpawnHandle, note: () => string | undefined): SpawnHandle {
  return Object.assign(Object.create(handle) as SpawnHandle, {
    async wait() {
      const result = await handle.wait();
      const line = note();
      return line === undefined ? result : { ...result, stderr: `${result.stderr}\n${line}` };
    },
  });
}

/** 给 chars 个字：放得下的给全，放不下的给开头一半与末尾一半，中间写明省了多少字 */
function ends(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const half = Math.floor(chars / 2);
  const [first, last] = [truncateChars(text, half), tailChars(text, chars - half)];
  return `${first}\n…[中间略去 ${text.length - first.length - last.length} 字]…\n${last}`;
}

/** 把命令的 stdout 与 stderr 按到达顺序写进输出口。两路各自流式解码，多字节字符被拆在两次读取之间也不出乱码 */
function writeOutput(child: SpawnHandle, output: (text: string) => void): void {
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new TextDecoder();
    stream?.on('data', (chunk: Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true });
      if (text) output(text);
    });
  }
}

/**
 * 跑一条命令、收它的结果，交回给模型的 JSON 文本。launch 起命令（含它之前的取目录、交判定）；它抛出的（判定不准、起进程失败、
 * 已中止时起进程）是没有执行，回 `{ error }`、没有退出码：error 是它抛出的话（等判定时中止的，判定写明是回合停下了还是工具撤回了
 * 登记、没有执行），起进程时才发现已中止的写「命令已中止，未执行」。起了的输出
 * 边跑边写进 output（给了的话），结束后回 `{ exitCode, stdout, stderr }`（用的是进程服务 wait() 有上限的累积，不另累加）。有一路超过
 * maxOutputSize 个字，或整份放不进 resultMaxTokens（缺省不限）时，两路各给同样多的字，尽量多给：短的给全，长的给开头与末尾；
 * 全文先经 keep（给了的话）留下，它交回的那句「全文怎么取」写进 hint。signal 断开时：被信号结束的另带 `aborted: true` 与
 * 「命令已中止」，中止前已正常退出（含孙进程占着管道的收尾窗口）或 Windows 下强制结束（signal 可能为 null）的按实际退出回报、另带
 * 「调用已中止」：这条结果随工具调用落库，下一轮看到「已中止」可能把已经生效的命令再跑一遍。没中止而被信号结束（被外部结束，或进程
 * 提供者停用时收掉）的另带是哪个信号
 */
export async function commandResult(
  launch: () => Promise<SpawnHandle>,
  {
    signal,
    output,
    resultMaxTokens = Number.POSITIVE_INFINITY,
    keep,
    maxOutputSize,
  }: Pick<ToolCallContext, 'signal' | 'output' | 'resultMaxTokens' | 'keep'> & { readonly maxOutputSize: number },
): Promise<string> {
  try {
    const child = await launch();
    // wait() 与输出转写在同一拍挂上监听，开头的输出两边都收得到
    const exited = child.wait();
    if (output) writeOutput(child, output);
    const { code, signal: killed, stdout, stderr, truncated } = await exited;
    const reply = (chars: number, hint?: string) => {
      const collected = {
        exitCode: code ?? -1,
        ...(hint !== undefined && { hint }),
        // 进程服务只收开头这么多，这里的末尾不是真的末尾
        ...(truncated && { truncated: '输出太长，没有收全，末尾不在这里' }),
        stdout: ends(stdout, chars),
        stderr: ends(stderr, chars),
      };
      if (signal?.aborted) {
        if (killed !== null) return JSON.stringify({ aborted: true, message: '命令已中止', ...collected });
        return JSON.stringify({ ...collected, note: '调用已中止' });
      }
      if (killed !== null) return JSON.stringify({ ...collected, note: `被信号 ${killed} 结束` });
      return JSON.stringify(collected);
    };
    const whole = reply(maxOutputSize);
    const longest = Math.max(stdout.length, stderr.length);
    if (longest <= maxOutputSize && !truncated && estimateTextTokens(whole) <= resultMaxTokens) {
      return whole;
    }
    const hint = await keep?.();
    return largestFitting(0, maxOutputSize, chars => reply(chars, hint), resultMaxTokens);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ error: signal?.aborted && err === signal.reason ? '命令已中止，未执行' : message });
  }
}
