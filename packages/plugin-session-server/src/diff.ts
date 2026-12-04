// ════════════════════════════════════════════════════════════
// 差异：删、加两侧的文本按行求差异，交出会话协议的 DiffHunk。工具卡的展示与审批卡上的事实用同一份。
// 行按 \n 切开，切开的行再用 \n 接回就是原文，所以差异无损：上下文行与删的行依次接起来是删的一侧，上下文行与加的行接起来是
// 加的一侧。
// ════════════════════════════════════════════════════════════

import type { DiffHunk } from '@aalis/api-session-protocol';
import { diffArrays } from 'diff';

/**
 * 增删的行数超过这么多就不再求差异，整段删、整段加：求差异在事件循环上同步地算，耗时随增删的行数急剧增长
 * （两侧各 5000 行全不相同时约 3 秒），有了这个上限，最坏几十毫秒
 */
const MAX_EDIT_LENGTH = 1000;

/** 一侧的行：没有这一侧或是空串时没有行 */
const linesOf = (text: string | undefined) => (text ? text.split('\n') : []);

/** 两侧共有的行作上下文，整段一块；两侧都没有行时没有块。start 是两侧的起始行号，知道才给 */
export function diffHunks(removed: string | undefined, added: string | undefined, start?: number): DiffHunk[] {
  const before = linesOf(removed);
  const after = linesOf(added);
  const changes = diffArrays(before, after, { maxEditLength: MAX_EDIT_LENGTH }) ?? [
    { value: before, added: false, removed: true },
    { value: after, added: true, removed: false },
  ];
  const lines = changes.flatMap(change => {
    const op = change.added ? 'added' : change.removed ? 'removed' : 'context';
    return change.value.map(text => ({ op, text }) as const);
  });
  if (lines.length === 0) return [];
  return [{ ...(start === undefined ? {} : { oldStart: start, newStart: start }), lines }];
}
