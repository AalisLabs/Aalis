import { sanitizeForCard } from '@aalis/api-approval';
import type { DiffHunk } from '@aalis/api-session-protocol';
import { Fragment } from 'react';
import './DiffView.css';

/** 增删标记：上下文、删、加 */
const MARK = { context: ' ', removed: '-', added: '+' } as const;

/**
 * 统一差异：一行一个增删标记，删的用危险色、加的用成功色；块带起始行号时左边是两侧的行号栏（上下文两侧都编，删的只编改前
 * 一侧，加的只编改后一侧），块与块之间有一条分隔线。行里的文字显示前经审批契约的清洗
 */
export function DiffView({ hunks }: { hunks: DiffHunk[] }) {
  const numbered = hunks.some(hunk => hunk.oldStart !== undefined || hunk.newStart !== undefined);
  return (
    <pre className="diff-view" data-numbered={numbered || undefined}>
      {hunks.map(({ oldStart, newStart, lines }, hunk) => {
        let [before, after] = [oldStart, newStart];
        return (
          // 块与行随条目整份替换，不会重排
          <Fragment key={hunk}>
            {hunk > 0 && <span className="diff-gap" />}
            {lines.map(({ op, text }, index) => (
              <span key={index} className="diff-line" data-op={op}>
                {numbered && (
                  <>
                    <span className="diff-number">{op === 'added' || before === undefined ? undefined : before++}</span>
                    <span className="diff-number">{op === 'removed' || after === undefined ? undefined : after++}</span>
                  </>
                )}
                <span>{MARK[op]}</span>
                <span>{sanitizeForCard(text)}</span>
              </span>
            ))}
          </Fragment>
        );
      })}
    </pre>
  );
}
