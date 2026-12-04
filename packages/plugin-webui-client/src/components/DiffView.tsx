import { sanitizeForCard } from '@aalis/api-approval';
import type { DiffHunk } from '@aalis/api-session-protocol';
import './DiffView.css';

/** 增删标记：上下文、删、加 */
const MARK = { context: ' ', removed: '-', added: '+' } as const;

/**
 * 统一差异：一行一个增删标记，删的用危险色、加的用成功色；块带起始行号时左边是两侧的行号栏（上下文两侧都编，删的只编改前
 * 一侧，加的只编改后一侧）。行里的文字显示前经审批契约的清洗
 */
export function DiffView({ hunks }: { hunks: DiffHunk[] }) {
  const numbered = hunks.some(hunk => hunk.oldStart !== undefined || hunk.newStart !== undefined);
  const rows = hunks.flatMap(({ oldStart, newStart, lines }) => {
    let [before, after] = [oldStart, newStart];
    return lines.map(({ op, text }) => ({
      op,
      text,
      before: op === 'added' || before === undefined ? undefined : before++,
      after: op === 'removed' || after === undefined ? undefined : after++,
    }));
  });
  return (
    <pre className="diff-view" data-numbered={numbered || undefined}>
      {rows.map((row, index) => (
        // 行随条目整份替换，不会重排
        <span key={index} className="diff-line" data-op={row.op}>
          {numbered && (
            <>
              <span className="diff-number">{row.before}</span>
              <span className="diff-number">{row.after}</span>
            </>
          )}
          <span>{MARK[row.op]}</span>
          <span>{sanitizeForCard(row.text)}</span>
        </span>
      ))}
    </pre>
  );
}
