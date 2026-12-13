import { useEffect, useLayoutEffect, useState } from 'react';
import { isRecord } from '../rest';
import { readStored, writeStored } from '../storage';

// 输入框的草稿：按会话存在本浏览器（经存储模块），切会话、刷新后还在，发出去就清掉。存不了时只是下次打开不在，输入照常。
// 只记最近改过的 DRAFT_LIMIT 个会话，多了丢最早改的。首页的新会话记在空的 id 下

const KEY = 'drafts';
const DRAFT_LIMIT = 50;

/** 首页新会话的草稿 */
export const NEW_SESSION = '';

type Drafts = Record<string, { text: string; at: number }>;

function readDrafts(): Drafts {
  const stored = readStored(KEY);
  if (!isRecord(stored)) return {};
  return Object.fromEntries(
    Object.entries(stored).filter(
      ([, draft]) => isRecord(draft) && typeof draft.text === 'string' && typeof draft.at === 'number',
    ),
  ) as Drafts;
}

/** 记下一个会话的草稿；空的删掉，没变的不动（打开不算改过） */
function writeDraft(sessionId: string, text: string): void {
  const drafts = readDrafts();
  if (text === '') {
    if (!Object.hasOwn(drafts, sessionId)) return;
    delete drafts[sessionId];
  } else if (drafts[sessionId]?.text === text) return;
  else drafts[sessionId] = { text, at: Date.now() };
  const kept = Object.entries(drafts)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, DRAFT_LIMIT);
  writeStored(KEY, Object.fromEntries(kept));
}

// 发送可以跨过输入框的挂载期。回执只通知此刻打开的输入框，切走时照样清理存储。
const pending = new Set<string>();
const mounted = new Map<string, (sent?: string) => void>();

export function useDraft(sessionId: string) {
  const [text, setText] = useState(() => readDrafts()[sessionId]?.text ?? '');
  const [busy, setBusy] = useState(() => pending.has(sessionId));
  useEffect(() => writeDraft(sessionId, text), [sessionId, text]);
  useLayoutEffect(() => {
    mounted.set(sessionId, sent => {
      setBusy(false);
      if (sent !== undefined) setText(current => (current === sent ? '' : current));
    });
    return () => {
      mounted.delete(sessionId);
    };
  }, [sessionId]);

  const sendDraft = async (send: () => Promise<void>) => {
    pending.add(sessionId);
    setBusy(true);
    let sent: string | undefined;
    try {
      await send();
      sent = text;
      if (readDrafts()[sessionId]?.text === text) writeDraft(sessionId, '');
    } finally {
      pending.delete(sessionId);
      mounted.get(sessionId)?.(sent);
    }
  };
  return { text, setText, busy, sendDraft };
}
