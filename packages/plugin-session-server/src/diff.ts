// ════════════════════════════════════════════════════════════
// 差异：两侧的文本按行求差异，交出会话协议的 DiffHunk。工具卡的展示与审批卡上的事实用同一份，「改动」里一个文件改动前后的差异
// 另按文件编号、分块。
// 行按 \n 切开，切开的行再用 \n 接回就是原文，所以差异无损：上下文行与删的行依次接起来是删的一侧，上下文行与加的行接起来是
// 加的一侧。
// ════════════════════════════════════════════════════════════

import type { DiffHunk } from '@aalis/api-session-protocol';
import { diffArrays } from 'diff';

/**
 * 增删的行数超过这么多就不再求差异（工具卡整段删、整段加，「改动」里写明差异太大）：求差异在事件循环上同步地算，耗时随增删的
 * 行数急剧增长（两侧各 5000 行全不相同时实测约 2 秒）。有了这个上限，耗时大致随两侧的行数线性增长，超上限的也要先算到上限才
 * 放弃：散着改了几百行时，实测 30 万行的文件约 0.05 到 0.35 秒，10 MB 里是 500 万个重复短行的文件约 1.5 到 2.5 秒
 */
const MAX_EDIT_LENGTH = 1000;

/** 「改动」里每块在改动前后各带的上下文行数 */
const CONTEXT = 3;

/** 一侧的行：没有这一侧或是空串时没有行 */
const linesOf = (text: string | undefined) => (text ? text.split('\n') : []);

/** 两侧按行求差异，增删的行数超过上限时没有 */
const diffOf = (before: string[], after: string[]) => diffArrays(before, after, { maxEditLength: MAX_EDIT_LENGTH });

/** 差异逐行展开：共有的行是上下文 */
const linesIn = (changes: Array<{ value: string[]; added: boolean; removed: boolean }>) =>
  changes.flatMap(change => {
    const op = change.added ? 'added' : change.removed ? 'removed' : 'context';
    return change.value.map(text => ({ op, text }) as const);
  });

/** 两侧共有的行作上下文，整段一块；两侧都没有行时没有块。start 是两侧的起始行号，知道才给 */
export function diffHunks(removed: string | undefined, added: string | undefined, start?: number): DiffHunk[] {
  const before = linesOf(removed);
  const after = linesOf(added);
  const lines = linesIn(
    diffOf(before, after) ?? [
      { value: before, added: false, removed: true },
      { value: after, added: true, removed: false },
    ],
  );
  if (lines.length === 0) return [];
  return [{ ...(start === undefined ? {} : { oldStart: start, newStart: start }), lines }];
}

/**
 * 一个文件改动前后两侧的差异（没有的一侧是 undefined）：两侧从第 1 行编号，每块带前后各 CONTEXT 行上下文，相隔不超过
 * 2×CONTEXT 行的改动并成一块；两侧相同时没有块，增删的行数超过上限时没有
 */
export function fileHunks(before: string | undefined, after: string | undefined): DiffHunk[] | undefined {
  const changes = diffOf(linesOf(before), linesOf(after));
  if (!changes) return undefined;
  const lines = linesIn(changes);
  const hunks: DiffHunk[] = [];
  let open: DiffHunk | undefined;
  let [oldLine, newLine] = [1, 1];
  lines.forEach((line, index) => {
    const near = lines.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some(each => each.op !== 'context');
    if (!near) open = undefined;
    else if (open) open.lines.push(line);
    else {
      open = { oldStart: oldLine, newStart: newLine, lines: [line] };
      hunks.push(open);
    }
    if (line.op !== 'added') oldLine++;
    if (line.op !== 'removed') newLine++;
  });
  return hunks;
}
