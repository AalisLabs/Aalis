// ============================================================
// @aalis/api-sandbox — 沙箱契约
//
// 按触及凭据在操作系统的隔离里起命令。隔离到哪一步（读写哪些路径、联不联网、连得到哪些本机端口与 socket）只由触及生成
// （凭据的 sandboxPolicy()），沙箱照它翻成本系统的规则；命令的环境同样取自凭据（processEnv('sandbox')）。调用方不自己拼策略。
// ============================================================

import type { SpawnHandle } from '@aalis/api-process';
import type { ReachCredential } from '@aalis/api-reach';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

/** 这台机器上的沙箱：能用，或不能用的原因（给人看，写明怎么办） */
export type SandboxStatus = { readonly available: true } | { readonly available: false; readonly reason: TextRef };

/** 在沙箱里起的一条命令 */
export interface SandboxCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  /** 工作目录（本机绝对路径） */
  readonly cwd: string;
  /** 这次工具调用的触及凭据：策略与环境按它此刻的状态取，含这次调用批准过的提权 */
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
