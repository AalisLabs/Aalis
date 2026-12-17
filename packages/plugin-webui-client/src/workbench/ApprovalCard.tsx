import { paramsForCard, sanitizeForCard } from '@aalis/api-approval';
import type { DiffHunk } from '@aalis/api-session-protocol';
import { textClauses } from '@aalis/schema-i18n';
import { useState } from 'react';
import { Button } from '../components/Button';
import { DiffView } from '../components/DiffView';
import { firstClick } from '../components/gesture';
import { type Approval, useSessionClient } from '../connection';
import { composing } from '../keys';
import { text, tr } from '../language';
import { RequestError } from '../protocol/session-client';
import './ApprovalCard.css';

/** 审批事实里的统一差异按行首（空格、-、+）拆回一块；审批在执行之前，没有行号 */
const OPS = { ' ': 'context', '-': 'removed', '+': 'added' } as const;
const hunksOf = (patch: string): DiffHunk[] =>
  patch === ''
    ? []
    : [{ lines: patch.split('\n').map(row => ({ op: OPS[row[0] as keyof typeof OPS], text: row.slice(1) })) }];

/** 卡上「要什么人批」：几级以上或只有 owner */
function whoCanApprove({ approver }: Approval): string {
  return approver === 'owner' ? tr('approverOwner') : tr('approverLevel', { level: approver });
}

export function ApprovalCard({ approval }: { approval: Approval }) {
  const client = useSessionClient();
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { facts } = approval;
  const tool = sanitizeForCard(approval.tool);
  const title =
    facts.command !== undefined
      ? tr('approvalCommand', { tool })
      : facts.diff
        ? tr('approvalFileChange', { tool })
        : tr('approvalCall', { tool });
  const command = facts.command === undefined ? undefined : sanitizeForCard(facts.command);
  const params = Object.keys(facts.params).length > 0 ? sanitizeForCard(paramsForCard(facts.params)) : undefined;
  const closeNote = () => {
    setNoting(false);
    setNote('');
  };

  const respond = (decision: Approval['options'][number]) => {
    setBusy(true);
    setError(undefined);
    const reason = decision === 'deny' && note.trim();
    client
      .request('approval/respond', {
        approvalId: approval.id,
        decision,
        contentHash: approval.contentHash,
        ...(reason ? { note: reason } : {}),
      })
      .catch((err: Error) => {
        // 已经结算（别处先答了、超时了）：结算的推送随后就到
        if (!(err instanceof RequestError && err.reason === 'approval-settled')) setError(err.message);
      })
      .finally(() => setBusy(false));
  };

  return (
    <section className="approval" aria-label={tr('approval')}>
      <p className="approval-title">{title}</p>
      <p className="approval-meta">{whoCanApprove(approval)}</p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: 审批内容独立滚动，键盘用户需要能把焦点移进来。 */}
      <section className="approval-content" aria-label={tr('approvalContent')} tabIndex={0}>
        <p>{tr('approvalReason', { reason: sanitizeForCard(approval.reason) })}</p>
        {approval.asks && <p>{tr('approvalAsks', { asks: sanitizeForCard(text(textClauses(approval.asks))) })}</p>}
        {command !== undefined && <pre className="approval-command">{command}</pre>}
        {facts.cwd !== undefined && (
          <p className="approval-meta">
            {tr('directory')} <span>{sanitizeForCard(facts.cwd)}</span>
          </p>
        )}
        {facts.diff && (
          <>
            <p className="approval-path">{sanitizeForCard(facts.diff.path)}</p>
            <DiffView hunks={hunksOf(facts.diff.patch)} />
          </>
        )}
        {params !== undefined && (
          <>
            {(command !== undefined || facts.diff) && <p className="approval-meta">{tr('otherParams')}</p>}
            <pre className="approval-params">{params}</pre>
          </>
        )}
      </section>
      {noting ? (
        // Esc 放弃附理由，不再交给外面（外面的 Esc 是停止这一轮）
        <div
          className="approval-note"
          role="none"
          onKeyDown={event => {
            if (event.key !== 'Escape' || composing(event.nativeEvent)) return;
            event.preventDefault();
            closeNote();
          }}
        >
          <textarea
            // biome-ignore lint/a11y/noAutofocus: 点了「拒绝并附理由」，接着就写理由。
            autoFocus
            aria-label={tr('denyReason')}
            rows={2}
            value={note}
            disabled={busy}
            onChange={event => setNote(event.target.value)}
          />
          <div className="approval-actions">
            <Button busy={busy} onClick={firstClick(() => respond('deny'))}>
              {tr('deny')}
            </Button>
            <Button variant="text" disabled={busy} onClick={closeNote}>
              {tr('cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="approval-actions">
          <Button variant="primary" busy={busy} onClick={firstClick(() => respond('approve'))}>
            {tr('approve')}
          </Button>
          {approval.options.includes('approve-turn') && (
            <Button variant="text" disabled={busy} onClick={firstClick(() => respond('approve-turn'))}>
              {tr('approveTurn')}
            </Button>
          )}
          <Button variant="text" disabled={busy} onClick={firstClick(() => respond('deny'))}>
            {tr('deny')}
          </Button>
          <Button variant="text" disabled={busy} onClick={() => setNoting(true)}>
            {tr('denyWithReason')}
          </Button>
        </div>
      )}
      {error && (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
