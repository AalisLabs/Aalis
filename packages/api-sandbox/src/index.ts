// ============================================================
// @aalis/api-sandbox — 沙箱契约
//
// 按触及凭据在操作系统的隔离里起命令。隔离到哪一步（读写哪些路径、联不联网、连得到哪些本机端口与 socket）只由触及生成
// （凭据的 sandboxPolicy()），沙箱照它翻成本系统的规则；命令的环境同样取自凭据（processEnv('sandbox')）。调用方不自己拼策略。
// 起命令的工具经 prepareCommand 先交判定、再按档位与申请在沙箱里或在本机起。
// ============================================================

import type { ProcessService, SpawnHandle } from '@aalis/api-process';
import type { ReachCredential, ReachRequest } from '@aalis/api-reach';
import type { SandboxEscape } from '@aalis/api-tools';
import { defineService, type ServiceSelection } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

/** 这台机器上的沙箱：能用，或不能用的原因（给人看，写明怎么办） */
export type SandboxStatus = { readonly available: true } | { readonly available: false; readonly reason: TextRef };

/** 在沙箱里起的一条命令 */
export interface SandboxCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  /** 工作目录（本机绝对路径） */
  readonly cwd: string;
  /** 这次工具调用的触及凭据：策略与环境按它此刻的状态取，含这次调用批过的目标 */
  readonly credential: ReachCredential;
  /** 中止：停掉整个进程组，语义同 api-process 的 spawn */
  readonly signal?: AbortSignal;
}

export interface SandboxService {
  readonly status: SandboxStatus;
  /**
   * 在沙箱里起命令，回进程句柄（输出、等待与中止同 api-process 的 spawn）。沙箱不能用、凭据不是触及插件签发的、此刻这次调用的
   * 命令不在沙箱里执行（档位改了，或没有本地效果）时抛错
   */
  spawn(command: SandboxCommand): Promise<SpawnHandle>;
}

/** `sandbox` 是普通调用型服务：业务层就是提供者的形状，每次调用打到选中的那一家 */
export const sandbox = defineService<SandboxService>('sandbox');

/**
 * 起命令的一次调用：先交判定，准了回 start 再起。在哪起按凭据此刻在哪执行、沙箱在不在且能用、申请了 host 没有：
 * - 在沙箱里：交「在沙箱里执行」、申请的读写（路径经凭据的 at 取绝对路径）与联网，批过的由凭据并进这条命令的沙箱策略；
 * - 在本机（命令在本机执行的档位即全权，沙箱不在、不能用，或申请了 host）：交「在沙箱外执行」（沙箱档里要问），申请的读写与
 *   联网不交（本机执行不受沙箱限制）；环境取凭据的宿主环境，在判定之前取：取的期间档位变了的，判定按变了之后的。
 * requests 是工具自己要碰的目标（如要读的输入、要写的输出目录），与上面的一起交一次（approve 是这次工具调用的 approveFor）；
 * 不准时抛出它回的话，什么都不起。准了之后工具可以先经存储做别的（存储认这次批过的目标），再调 start 起命令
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
): Promise<(command: Omit<SandboxCommand, 'credential'>) => Promise<SpawnHandle>> {
  const sandboxed =
    !asked.host && credential.exec === 'sandbox' && services.sandbox.present && services.sandbox.use.status.available;
  const env = sandboxed ? undefined : await credential.processEnv('host');
  const outside: ReachRequest[] = sandboxed
    ? [
        ...(asked.read ?? []).map(path => ({ effect: 'read' as const, path: credential.at(path) })),
        ...(asked.write ?? []).map(path => ({ effect: 'write' as const, path: credential.at(path) })),
        ...(asked.network ? [{ effect: 'network' as const }] : []),
      ]
    : [];
  const verdict = await credential.require([{ effect: 'exec', host: !sandboxed }, ...outside, ...requests], approve);
  if (!verdict.allowed) throw new Error(verdict.message);
  return async command =>
    sandboxed
      ? services.sandbox.use.spawn({ ...command, credential })
      : services.proc.spawn(command.cmd, command.args, { cwd: command.cwd, env, signal: command.signal });
}
