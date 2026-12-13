import { clipForCard, paramsForCard, sanitizeForCard } from '@aalis/api-approval';
import type { DiffHunk } from '@aalis/api-session-protocol';
import type { TextRef } from '@aalis/schema-i18n';
import { FilePen, LoaderCircle, SquareTerminal, Wrench } from 'lucide-react';
import { useState } from 'react';
import { TaskFoot, taskTone, useTaskStatusText } from '../background/Background';
import { useBackground } from '../background/tasks';
import { Button } from '../components/Button';
import { DiffView } from '../components/DiffView';
import { StatusText } from '../components/StatusText';
import { useToast } from '../components/Toast';
import { type Approval, useSessionClient } from '../connection';
import { clockTime, duration, partsText, speakerName } from '../format';
import { composing } from '../keys';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { type BackgroundTask, RequestError, type SessionItem } from '../protocol/session-client';
import { t } from '../texts';
import { awaitingApproval, displayOf, kindOf } from './fold';
import './ToolCall.css';

// 工具卡：一行写动作与对象、右侧写状态，点开看细节；模型还在生成参数时只有工具名与「正在生成」，没有细节可看。
// 失败用危险色，命令有退出码的写退出码；回合停止时还没结束的写「已停止」，与回合的结局同一个说法，不用危险色。
// 按会话服务解析好的展示种类（display）渲染，没声明的与认不出的种类走通用卡、逐字列出参数（与审批卡同一种写法：一项一行，
// 字符串按原文换行）；命令卡的细节写工具名、命令、目录与其他参数（同一种写法），几个工具都按命令画时据此分得清。前端不认识
// 任何工具名。
// 要人批准的调用，审批卡挂在这一行下面：要什么人批、原因，事实完整列出、不限高（服务端已截断并写明省略多少）；结算后
// 收成行上的一句。
// 转到后台的调用（带 taskId）保持活的：状态与耗时取后台任务，行下面是最后一行与「输出」「停止」；登记表里找不到的
// （超出保留被清掉的）只画这次调用本身。在前台跑、可以转后台的调用（带 canBackground）行下面同一处是「转到后台」。
// 卡上来自参数的文字一律经审批契约的清洗（控制符、双向控制符、零宽字符都显示出来），免得看到的和要执行的不一样

type ToolCallItem = Extract<SessionItem, { kind: 'tool-call' }>;
type Settlement = NonNullable<ToolCallItem['settlement']>;

/** 一行里命令最多显示这么多个字，完整的在细节里 */
const SUMMARY_LIMIT = 60;

const SETTLED_BY: Record<Exclude<Settlement['source'], 'answer'>, TextRef> = {
  unqualified: t('settledByUnqualified'),
  absent: t('settledByAbsent'),
  subtask: t('settledInSubtask'),
  timeout: t('settledByTimeout'),
  'next-message': t('settledByNextMessage'),
  'settings-changed': t('settledBySettingsChanged'),
  'turn-ended': t('settledByTurnEnded'),
  shutdown: t('settledByShutdown'),
};

/** 结算写成一句：结果、原因与时间；按「这一轮都批」批准的写明；不是 owner 批的、拒的写出是谁 */
function settlementText({ state, source, at, by, forTurn }: Settlement): string {
  const time = clockTime(at);
  if (source === 'answer') {
    const approved = state === 'approved';
    const turn = forTurn ? 'yes' : 'no';
    if (!by || by.owner) return tr(approved ? 'settledApproved' : 'settledDenied', { time, turn });
    return tr(approved ? 'settledApprovedBy' : 'settledDeniedBy', { who: speakerName(by), time, turn });
  }
  const reason = SETTLED_BY[source];
  return state === 'cancelled' ? tr('settledCancelled', { reason, time }) : tr('settledAsDenied', { reason, time });
}

function summaryOf(item: ToolCallItem): string {
  const display = displayOf(item);
  if (display?.kind === 'command') {
    const { head, omitted, tail } = clipForCard(display.command.split('\n')[0], SUMMARY_LIMIT);
    return omitted === 0 ? tr('toolRun', { command: head }) : tr('toolRunClipped', { head, count: omitted, tail });
  }
  if (display?.kind === 'file-change') {
    const path = sanitizeForCard(display.path);
    // 改前那一侧有内容（差异里有删的行或上下文行）是修改，全是加的行是写入
    const edits = display.hunks.some(hunk => hunk.lines.some(line => line.op !== 'added'));
    return edits ? tr('toolEdit', { path }) : tr('toolWrite', { path });
  }
  return tr('toolCall', { tool: sanitizeForCard(item.name) });
}

/** 失败写成一句：命令的退出码不为 0 时写退出码，其余写「失败」 */
function failureOf(item: ToolCallItem): string {
  const display = displayOf(item);
  const code = display?.kind === 'command' ? display.exitCode : undefined;
  return code ? tr('exitCode', { code }) : tr('failed');
}

/** 按展示种类选的图标，没声明的是通用调用 */
export const TOOL_ICONS = { command: SquareTerminal, 'file-change': FilePen, generic: Wrench } as const;

interface ToolCallProps {
  item: ToolCallItem;
  sessionId: string;
  open: boolean;
  onToggle(): void;
  /** 这次调用未结的审批：推给这条连接的，或订阅快照里带来的 */
  approval?: Approval;
  /** 打开后台任务的日志 */
  openLog(taskId: string): void;
}

export function ToolCall({ item, sessionId, open, onToggle, approval, openLog }: ToolCallProps) {
  const { tasks } = useBackground();
  const task = item.taskId === undefined ? undefined : tasks?.get(item.taskId);
  const generating = item.status === 'generating';
  const waiting = awaitingApproval(item);
  const Icon = TOOL_ICONS[kindOf(item)];
  const parts = [
    item.settlement && settlementText(item.settlement),
    item.status === 'failed' && failureOf(item),
    item.status === 'aborted' && tr('stopped'),
    item.sentToRoom && tr('sentToRoom'),
    !task && item.status === 'completed' && item.durationMs !== undefined && duration(item.durationMs),
  ];
  const tone = waiting ? 'attention' : item.status === 'failed' ? 'danger' : undefined;
  const busy = !waiting && (generating || item.status === 'running');
  const status = waiting ? tr('waitingApproval') : busy ? tr(generating ? 'generating' : 'running') : partsText(parts);
  return (
    <div className="tool-call">
      <button
        type="button"
        className="tool-line"
        aria-expanded={generating ? undefined : open}
        disabled={generating}
        onClick={onToggle}
      >
        <Icon aria-hidden />
        <span className="tool-line-text">{summaryOf(item)}</span>
        <LineStatus tone={tone} busy={busy} status={status} task={waiting || busy ? undefined : task} />
      </button>
      {task && <TaskFoot task={task} onOutput={() => openLog(task.id)} />}
      {item.canBackground && <MoveToBackground sessionId={sessionId} callId={item.itemId} />}
      {open && !generating && <ToolDetails item={item} />}
      {waiting && approval && <ApprovalCard key={approval.id} approval={approval} />}
    </div>
  );
}

/**
 * 「转到后台」：请会话服务把这次在前台跑的调用当场转到后台（background/move）。请求在途时不能再点，没成时提示原因；转了之后
 * 卡片照推来的样子画
 */
function MoveToBackground({ sessionId, callId }: { sessionId: string; callId: string }) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const [busy, setBusy] = useState(false);
  return (
    <div className="task-foot">
      <Button
        variant="text"
        busy={busy}
        onClick={() => {
          setBusy(true);
          client
            .request('background/move', { sessionId, itemId: callId })
            .catch((err: Error) =>
              toast({
                kind: 'danger',
                text: tr('actionFailed', { action: t('moveToBackground'), error: err.message }),
                source: sessions,
              }),
            )
            .finally(() => setBusy(false));
        }}
      >
        {tr('moveToBackground')}
      </Button>
    </div>
  );
}

interface LineStatusProps {
  tone?: 'attention' | 'danger';
  busy: boolean;
  status: string;
  /** 转到后台的任务：它的状态接在 status 后面 */
  task?: BackgroundTask;
}

/** 行右侧的状态：放不下时句末省略，悬停提示是此刻的全文（在跑的任务耗时一直在走） */
function LineStatus({ tone, busy, status, task }: LineStatusProps) {
  const taskStatus = useTaskStatusText(task);
  const full = partsText([status, taskStatus]);
  return (
    <span className="tool-line-status" data-tone={tone} title={full || undefined}>
      {busy && <LoaderCircle aria-hidden className="spin" />}
      <span>
        {status}
        {task && (
          <>
            {status && tr('partsSeparator')}
            <StatusText state={taskTone(task)}>{taskStatus}</StatusText>
          </>
        )}
      </span>
    </span>
  );
}

function ToolDetails({ item }: { item: ToolCallItem }) {
  const display = displayOf(item);
  const output = item.output ?? item.result ?? (item.notExecuted ? tr('notExecuted') : undefined);
  return (
    <div className="tool-details">
      {display?.kind === 'command' && (
        <dl className="tool-facts">
          <dt>{tr('toolName')}</dt>
          <dd>{sanitizeForCard(item.name)}</dd>
          <dt>{tr('command')}</dt>
          <dd>
            <code>{sanitizeForCard(display.command)}</code>
          </dd>
          {display.cwd !== undefined && (
            <>
              <dt>{tr('directory')}</dt>
              <dd>{sanitizeForCard(display.cwd)}</dd>
            </>
          )}
          {display.params !== undefined && (
            <>
              <dt>{tr('otherParams')}</dt>
              <dd>{sanitizeForCard(paramsForCard(display.params))}</dd>
            </>
          )}
        </dl>
      )}
      {display?.kind === 'file-change' && (
        <>
          <p className="tool-path">{sanitizeForCard(display.path)}</p>
          <DiffView hunks={display.hunks} />
        </>
      )}
      {!display && Object.keys(item.args).length > 0 && (
        <pre className="tool-output">{sanitizeForCard(paramsForCard(item.args))}</pre>
      )}
      {output !== undefined && (display?.kind !== 'file-change' || item.status === 'failed') && (
        <pre className="tool-output">{output}</pre>
      )}
    </div>
  );
}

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

function ApprovalCard({ approval }: { approval: Approval }) {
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
    const reason = decision === 'deny' && note.trim() ? { note: note.trim() } : {};
    client
      .request('approval/respond', {
        approvalId: approval.id,
        decision,
        contentHash: approval.contentHash,
        ...reason,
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
      <p>{tr('approvalReason', { reason: sanitizeForCard(approval.reason) })}</p>
      {approval.asks && <p>{tr('approvalAsks', { asks: sanitizeForCard(approval.asks.join('；')) })}</p>}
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
      {noting ? (
        <div className="approval-note">
          <textarea
            aria-label={tr('denyReason')}
            rows={2}
            value={note}
            disabled={busy}
            onChange={event => setNote(event.target.value)}
            onKeyDown={event => {
              // Esc 放弃附理由，不再交给外面（外面的 Esc 是停止这一轮）
              if (event.key !== 'Escape' || composing(event.nativeEvent)) return;
              event.preventDefault();
              closeNote();
            }}
          />
          <div className="approval-actions">
            <Button busy={busy} onClick={() => respond('deny')}>
              {tr('deny')}
            </Button>
            <Button variant="text" disabled={busy} onClick={closeNote}>
              {tr('cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="approval-actions">
          <Button variant="primary" busy={busy} onClick={() => respond('approve')}>
            {tr('approve')}
          </Button>
          {approval.options.includes('approve-turn') && (
            <Button variant="text" disabled={busy} onClick={() => respond('approve-turn')}>
              {tr('approveTurn')}
            </Button>
          )}
          <Button variant="text" disabled={busy} onClick={() => respond('deny')}>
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
