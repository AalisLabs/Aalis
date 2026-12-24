// ════════════════════════════════════════════════════════════
// 工具卡的展示：按工具定义上声明的展示种类（api-tools 的 display），从参数里逐字取出各项（改文件的两侧求成差异），调用结束后
// 再从结果里取退出码与改动的起始行；返回时的状态也在这里定。
// 实时的工具卡、历史里的工具卡、后台任务与审批卡上的事实共用这一份解析。
// ════════════════════════════════════════════════════════════

import type { SessionItem } from '@aalis/api-session-protocol';
import { exitCodeOf, integerIn, type ToolDisplay, toolFailed } from '@aalis/api-tools';
import { diffHunks } from './diff.js';

type ToolCallItem = Extract<SessionItem, { kind: 'tool-call' }>;
/** 工具卡上解析好的展示 */
type ResolvedDisplay = NonNullable<ToolCallItem['display']>;

/**
 * 工具返回时工具卡的状态。没批准、没有做的是 denied：它的结果带 error，没有退出码。别的照结果算，没批准的也一样：命令跑完之后才问的
 *（沙箱里它新建的受保护文件留不留），命令已经跑了
 */
export function endedStatus(
  result: string,
  exitCode: number | undefined,
  settlement: Pick<NonNullable<ToolCallItem['settlement']>, 'state'> | undefined,
): ToolCallItem['status'] {
  if (!toolFailed(result, exitCode)) return 'completed';
  return settlement && settlement.state !== 'approved' && exitCode === undefined ? 'denied' : 'failed';
}

/** 参数里没用在展示上的各项：声明取自参数的项是字符串的才算用上 */
export function otherArgs(
  fields: Readonly<Record<string, string | undefined>>,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...args };
  for (const key of Object.values(fields)) if (key !== undefined && typeof args[key] === 'string') delete rest[key];
  return rest;
}

/**
 * 没声明、种类不认识、必填的项（命令、路径）不是字符串时没有展示；可选的项（工作目录、删与加的两侧）不是字符串的不给，
 * 差异里当作没有这一侧。命令写在定义里的取定义里的原文，参数全算其他参数；其他参数没有时不给。命令的退出码、差异的起始行只在
 * 声明了取自结果的哪个键、给了结果且取得到整数时给
 */
export function resolveDisplay(
  spec: ToolDisplay | undefined,
  args: Record<string, unknown>,
  result?: string,
  includeParams = true,
): ResolvedDisplay | undefined {
  const pick = (key: string | undefined) => {
    const value = key === undefined ? undefined : args[key];
    return typeof value === 'string' ? value : undefined;
  };
  if (spec?.kind === 'command') {
    const fields: { command?: string; cwd?: string } = 'fields' in spec ? spec.fields : {};
    const command = 'fields' in spec ? pick(spec.fields.command) : spec.command;
    const cwd = pick(fields.cwd);
    const exitCode = result === undefined ? undefined : exitCodeOf(spec, result);
    if (command === undefined) return undefined;
    const params = includeParams ? otherArgs(fields, args) : undefined;
    return {
      kind: 'command',
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    };
  }
  if (spec?.kind === 'file-change') {
    const path = pick(spec.fields.path);
    const line = spec.result && result !== undefined ? integerIn(result, spec.result.line) : undefined;
    if (path === undefined) return undefined;
    return { kind: 'file-change', path, hunks: diffHunks(pick(spec.fields.removed), pick(spec.fields.added), line) };
  }
  return undefined;
}
