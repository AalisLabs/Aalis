// ════════════════════════════════════════════════════════════
// 工具卡的展示：按工具定义上声明的展示种类（api-tools 的 display），从参数里逐字取出各项（改文件的两侧求成差异），调用结束后
// 再从结果里取退出码与改动的起始行。
// 实时的工具卡、历史里的工具卡、后台任务与审批卡上的事实共用这一份解析。
// ════════════════════════════════════════════════════════════

import type { SessionItem } from '@aalis/api-session-protocol';
import { integerIn, type ToolDisplay } from '@aalis/api-tools';
import { diffHunks } from './diff.js';

/** 工具卡上解析好的展示 */
export type ResolvedDisplay = NonNullable<Extract<SessionItem, { kind: 'tool-call' }>['display']>;

/** 按工具名、参数与结果（调用结束后才有）解析展示 */
export type DisplayOf = (tool: string, args: Record<string, unknown>, result?: string) => ResolvedDisplay | undefined;

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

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
): ResolvedDisplay | undefined {
  const pick = (key: string | undefined) => (key === undefined ? undefined : text(args[key]));
  if (spec?.kind === 'command') {
    const fields: { command?: string; cwd?: string } = 'fields' in spec ? spec.fields : {};
    const command = 'fields' in spec ? pick(spec.fields.command) : spec.command;
    const cwd = pick(fields.cwd);
    const exitCode = spec.result && result !== undefined ? integerIn(result, spec.result.exitCode) : undefined;
    if (command === undefined) return undefined;
    const params = otherArgs(fields, args);
    return {
      kind: 'command',
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(Object.keys(params).length > 0 ? { params } : {}),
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
