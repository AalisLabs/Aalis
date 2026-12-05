import type { SessionMethodParams, SessionMethodResult } from '@aalis/api-session-protocol';
import { useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { text, tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { t } from '../texts';

// 回滚一轮：只回滚文件、只删这一轮的对话，或两样都做。先确认，焦点落在「取消」上。回滚文件的两种固定写明只撤回经存储的文件改动，
// 命令与外部工具的效果撤不回；这一轮有转到后台的调用的另写明它们在这一轮结束之后写的文件不会撤回（回合提交之后的写入不进这一轮的
// 检查点）。只回对话的写明删掉的不能恢复。
// 结果如实回报：恢复与删除了几个文件、删掉几条消息；这一轮之后又被改过、没有动的文件另起一条不自动消失的提示，点名写出；没能回滚的
// 写原因。改了文件的成功提示上有「撤销文件回滚」，撤销的结果同样回报。
// 结果带回删掉的输入里 owner 发的文字（prompt）时放回输入框，不自动发，附件不放回

export interface RewindTarget {
  turnId: string;
  scope: SessionMethodParams<'turn/rewind'>['scope'];
  /** 这一轮有转到后台的调用（工具卡带 taskId） */
  backgrounded: boolean;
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
 * 回滚或撤销没做的：之后又被改过、没有动的另起一条不自动消失的提示（不是出错，不带日志入口）；没做成的写第一条原因，带日志入口
 */
function reportLeftovers(
  toast: ReturnType<typeof useToast>,
  sessions: string | undefined,
  result: RewindResult,
  errors: 'rewindErrors' | 'rewindUndoErrors',
) {
  if (result.conflicts.length > 0) {
    toast({ kind: 'danger', text: tr('rewindConflicts', { count: result.conflicts.length, paths: result.conflicts }) });
  }
  const [first] = result.errors;
  if (first) {
    toast({
      kind: 'danger',
      text: tr(errors, { count: result.errors.length, path: first.path, reason: first.reason }),
      source: sessions,
    });
  }
}

/** 撤销某一轮上一次回滚对文件做的改动，结果照回滚的回报：成功提示上的按钮与这一轮的菜单共用 */
export function useRewindUndo(sessionId: string) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  return async (turnId: string) => {
    try {
      const result = await client.request('turn/rewind/undo', { sessionId, turnId });
      const changes = changesOf(result);
      if (changes.length > 0) toast({ kind: 'success', text: tr('rewindUndone', { changes }) });
      reportLeftovers(toast, sessions, result, 'rewindUndoErrors');
    } catch (err) {
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: t('rewindUndo'), error: (err as Error).message }),
        source: sessions,
      });
    }
  };
}

export function RewindDialog({
  sessionId,
  target,
  restore,
  onClose,
}: {
  sessionId: string;
  target?: RewindTarget;
  restore(prompt: string): void;
  onClose(): void;
}) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  // 对话框一直挂着（没有目标时只是关着），成功提示上的撤销在对话框关上之后照样调得到
  const undo = useRewindUndo(sessionId);
  const [busy, setBusy] = useState(false);

  const rewind = async ({ turnId, scope }: RewindTarget) => {
    setBusy(true);
    try {
      const result = await client.request('turn/rewind', { sessionId, turnId, scope });
      if (result.prompt !== undefined) restore(result.prompt);
      const changes = changesOf(result);
      // 改了文件的才有撤销记录
      const files = result.restored.length + result.deleted.length > 0;
      if (changes.length > 0) {
        toast({
          kind: 'success',
          text: tr('rewound', { changes }),
          ...(files ? { action: { label: tr('rewindUndo'), run: () => void undo(turnId) } } : {}),
        });
      } else if (result.conflicts.length === 0 && result.errors.length === 0) {
        toast({ kind: 'success', text: tr('rewindNothing') });
      }
      reportLeftovers(toast, sessions, result, 'rewindErrors');
    } catch (err) {
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: t('rewind'), error: (err as Error).message }),
        source: sessions,
      });
    } finally {
      setBusy(false);
      onClose();
    }
  };

  const files = target !== undefined && target.scope !== 'chat';
  return (
    <Dialog
      open={target !== undefined}
      title={target ? text(TEXT[target.scope].title) : ''}
      onClose={onClose}
      footer={
        target && (
          <>
            <Button data-autofocus onClick={onClose}>
              {tr('cancel')}
            </Button>
            <Button variant="primary" danger busy={busy} onClick={() => void rewind(target)}>
              {tr('rewind')}
            </Button>
          </>
        )
      }
    >
      {target && <p>{text(TEXT[target.scope].body)}</p>}
      {files && <p>{tr('rewindLimits')}</p>}
      {files && target.backgrounded && <p>{tr('rewindBackgrounded')}</p>}
    </Dialog>
  );
}
