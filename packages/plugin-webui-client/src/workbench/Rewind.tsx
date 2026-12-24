import type { SessionMethodParams, SessionMethodResult } from '@aalis/api-session-protocol';
import { useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog, useDialogRequest } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { text, tr } from '../language';
import { CHECKPOINT, SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { t } from '../texts';
import type { TimelineItem } from './live-session';

// 回滚一轮：只回滚文件、只删这一轮的对话，或两样都做。先确认，焦点落在「取消」上。回滚文件的两种固定写明只撤回经存储的文件改动，
// 命令与外部工具的效果撤不回；回滚范围内有转到后台的调用时另写明它们在各自回合结束之后写的文件不会撤回（回合提交之后的写入不进该回合的
// 检查点）。只回对话的写明删掉的不能恢复。
// 结果如实回报：恢复与删除了几个文件、删掉几条消息；这一轮之后又被改过、没有动的文件另起一条不自动消失的提示，点名写出；没能回滚的
// 写原因。改了文件的成功提示上有「撤销文件回滚」，撤销的结果同样回报；要先撤另一轮的、没做完还能再撤的，提示上有接着撤的按钮。
// 结果带回删掉的输入里 owner 发的文字（prompt）时放回输入框，不自动发，附件不放回

export interface RewindTarget {
  turnId: string;
  scope: SessionMethodParams<'turn/rewind'>['scope'];
  range?: boolean;
}

type RewindResult = SessionMethodResult<'turn/rewind'>;

const TEXT = {
  code: { title: t('rewindCodeTitle'), body: t('rewindCodeBody') },
  chat: { title: t('rewindChatTitle'), body: t('rewindChatBody') },
  'code-and-chat': { title: t('rewindCodeAndChatTitle'), body: t('rewindCodeAndChatBody') },
};

/** 回滚或撤销做成了的：恢复与删除了几个文件、删掉几条消息 */
function changesOf(result: RewindResult) {
  return [
    result.restored.length > 0 && t('rewindRestored', { count: result.restored.length }),
    result.deleted.length > 0 && t('rewindDeletedFiles', { count: result.deleted.length }),
    result.deletedMessages > 0 && t('rewindDeletedMessages', { count: result.deletedMessages }),
  ].filter(part => part !== false);
}

/**
 * 回滚或撤销没做的：之后又被改过、没有动的另起一条不自动消失的提示（不是出错，不带日志入口）；没做成的各处连原因都列出来，带日志
 * 入口：它们记在提供检查点的实例（checkpoints）那里
 */
function reportLeftovers(
  toast: ReturnType<typeof useToast>,
  checkpoints: string | undefined,
  result: RewindResult,
  errors: 'rewindErrors' | 'rewindUndoErrors',
  action?: { label: string; run(): void },
) {
  if (result.conflicts.length > 0) {
    toast({ kind: 'danger', text: tr('rewindConflicts', { count: result.conflicts.length, paths: result.conflicts }) });
  }
  if (result.errors.length > 0) {
    // 不关哪个文件的（消息没删掉、撤销记录没存下）没有路径，只写原因
    const items = result.errors.map(({ path, reason }) => (path ? t('rewindLeftover', { path, reason }) : reason));
    toast({ kind: 'danger', text: tr(errors, { count: items.length, items }), source: checkpoints, action });
  }
}

/**
 * 撤销某一轮上一次回滚对文件做的改动，给了 rangeId 的撤销那次范围回滚，结果照回滚的回报：成功提示上的按钮与这一轮的菜单共用。
 * 要先撤另一轮的，提示上的按钮先撤那一轮，撤成了接着撤这一个（then）：那一轮的对话可能删掉了，时间线上没有它的菜单
 */
export function useRewindUndo(sessionId: string) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const checkpoints = useProvider(CHECKPOINT);
  const undo = async (turnId: string, rangeId?: string, then?: () => Promise<void>): Promise<void> => {
    const again = () => undo(turnId, rangeId, then);
    try {
      const result = await client.request('turn/rewind/undo', { sessionId, turnId, ...(rangeId && { rangeId }) });
      const { blockedBy, errors } = result;
      if (blockedBy) {
        const [{ reason }] = errors;
        const both = { label: tr('rewindUndoBoth'), run: () => void undo(blockedBy.turnId, undefined, again) };
        toast({
          kind: 'danger',
          text: typeof reason === 'string' ? reason : text(reason),
          ...(blockedBy.first === 'undo' && { action: both }),
        });
        return;
      }
      const changes = changesOf(result);
      if (rangeId && result.ok) toast({ kind: 'success', text: tr('rangeUndone') });
      else if (changes.length > 0) toast({ kind: 'success', text: tr('rewindUndone', { changes }) });
      const retry = result.rangeId === undefined ? undefined : { label: tr('rangeUndo'), run: () => void again() };
      reportLeftovers(toast, checkpoints, result, 'rewindUndoErrors', retry);
      if (errors.length === 0) await then?.();
    } catch (err) {
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: t('rewindUndo'), error: (err as Error).message }),
        source: sessions,
      });
    }
  };
  return (turnId: string, rangeId?: string) => undo(turnId, rangeId);
}

export function RewindDialog({
  sessionId,
  target,
  items,
  restore,
  onClose,
}: {
  sessionId: string;
  target?: RewindTarget;
  items: readonly TimelineItem[];
  restore(prompt: string): void;
  onClose(): void;
}) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const checkpoints = useProvider(CHECKPOINT);
  // 对话框一直挂着（没有目标时只是关着），成功提示上的撤销在对话框关上之后照样调得到
  const undo = useRewindUndo(sessionId);
  const { busy, begin } = useDialogRequest(target);

  const [previewState, setPreview] = useState<{
    target: RewindTarget;
    preview?: SessionMethodResult<'turn/rewind/preview'>;
    error?: string;
  }>();
  useEffect(() => {
    if (!target?.range) return;
    let active = true;
    client.request('turn/rewind/preview', { sessionId, turnId: target.turnId, scope: target.scope }).then(
      preview => {
        if (active) setPreview({ target, preview });
      },
      (err: Error) => {
        if (active) setPreview({ target, error: err.message });
      },
    );
    return () => {
      active = false;
    };
  }, [client, sessionId, target]);
  const current = previewState?.target === target ? previewState : undefined;
  const preview = current?.preview;
  const scopeLabels = { chat: 'rangeChat', code: 'rangeCode', 'code-and-chat': 'rangeBoth' } as const;
  const rewind = async ({ turnId, scope, range }: RewindTarget) => {
    const finish = begin();
    try {
      const result = await client.request('turn/rewind', {
        sessionId,
        turnId,
        scope,
        ...(range && preview && { expectedRevision: preview.revision }),
      });
      if (result.prompt !== undefined) restore(result.prompt);
      const changes = changesOf(result);
      // 单轮回滚只保存文件的撤销记录，范围回滚在更动之前保存恢复记录。
      const files = result.restored.length + result.deleted.length > 0;
      if (changes.length > 0 || result.rangeId) {
        toast({
          kind: result.ok ? 'success' : 'danger',
          text: changes.length ? tr('rewound', { changes }) : tr('rangeRecoveryAvailable'),
          ...(result.rangeId
            ? { action: { label: tr('rangeUndo'), run: () => void undo(turnId, result.rangeId) } }
            : files && !range
              ? { action: { label: tr('rewindUndo'), run: () => void undo(turnId) } }
              : {}),
        });
      } else if (result.conflicts.length === 0 && result.errors.length === 0) {
        toast({ kind: 'success', text: tr('rewindNothing') });
      }
      reportLeftovers(toast, checkpoints, result, 'rewindErrors');
    } catch (err) {
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: t('rewind'), error: (err as Error).message }),
        source: sessions,
      });
    } finally {
      if (finish()) onClose();
    }
  };

  const files = target !== undefined && target.scope !== 'chat';
  const turns = files && new Set<string | undefined>(preview?.turnIds ?? [target.turnId]);
  const backgrounded =
    turns && items.some(item => item.kind === 'tool-call' && item.taskId !== undefined && turns.has(item.turnId));
  return (
    <Dialog
      open={target !== undefined}
      title={target?.range ? tr(scopeLabels[target.scope]) : target ? text(TEXT[target.scope].title) : ''}
      onClose={onClose}
      footer={
        target && (
          <>
            <Button data-autofocus onClick={onClose}>
              {tr('cancel')}
            </Button>
            <Button
              variant="primary"
              danger
              busy={busy}
              disabled={target.range && !preview?.complete}
              onClick={() => void rewind(target)}
            >
              {tr('rewind')}
            </Button>
          </>
        )
      }
    >
      {target?.range ? (
        <div aria-live="polite">
          <p>{tr('rangeBoundary')}</p>
          {target.scope !== 'code' && <p>{tr('rangeContext')}</p>}
          {preview && (
            <p>
              {tr('rangeSize', {
                turns: preview.turnIds.length,
                messages: preview.messageCount,
                files: preview.fileCount,
              })}
            </p>
          )}
          {current?.error ? (
            <p role="alert">{current.error}</p>
          ) : !preview ? (
            <p>{tr('reading')}</p>
          ) : (
            !preview.complete && <p>{tr('rangeIncomplete')}</p>
          )}
        </div>
      ) : (
        target && <p>{text(TEXT[target.scope].body)}</p>
      )}
      {files && <p>{tr('rewindLimits')}</p>}
      {backgrounded && <p>{tr(target.range ? 'rangeBackgrounded' : 'rewindBackgrounded')}</p>}
    </Dialog>
  );
}
