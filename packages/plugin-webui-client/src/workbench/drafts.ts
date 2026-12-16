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
function writeDraft(sessionId: string, update: string | ((text: string) => string)): void {
  const drafts = readDrafts();
  const text = typeof update === 'string' ? update : update(drafts[sessionId]?.text ?? '');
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
const failures = new Map<string, string>();
// 发出后始终保留的开头，改过开头便不再从草稿中扣除。
const pending = new Map<string, string>();
const mounted = new Map<
  string,
  {
    text: string;
    setText: React.Dispatch<React.SetStateAction<string>>;
    setBusy(busy: boolean): void;
    setError(error: string): void;
  }
>();

/** 回滚的提问归发起回滚的会话，即使这个输入框已经卸载。 */
export function restoreDraft(sessionId: string, prompt: string) {
  if (pending.has(sessionId)) pending.set(sessionId, '');
  const prepend = (text: string) => (text.trim() ? `${prompt}\n\n${text}` : prompt);
  const editor = mounted.get(sessionId);
  if (editor) editor.setText(prepend);
  else writeDraft(sessionId, prepend);
}

export function useDraft(sessionId: string, initial?: string) {
  const [text, setText] = useState(() => initial ?? readDrafts()[sessionId]?.text ?? '');
  const [busy, setBusy] = useState(() => pending.has(sessionId));
  const [error, setError] = useState(() => failures.get(sessionId));
  useEffect(() => writeDraft(sessionId, text), [sessionId, text]);
  useLayoutEffect(() => {
    failures.delete(sessionId);
    return () => void mounted.delete(sessionId);
  }, [sessionId]);
  useLayoutEffect(() => {
    const prefix = pending.get(sessionId);
    if (prefix && !text.startsWith(prefix)) pending.set(sessionId, '');
    mounted.set(sessionId, { text, setText, setBusy, setError });
  }, [sessionId, text]);

  const remainder = (current: string) =>
    pending.get(sessionId) && current.startsWith(text) ? current.slice(text.length) : current;

  // 首发成功并自动打开会话时，接着输入的文字归新会话，首页不再留一份。
  const takeRemainder = () => {
    const current = mounted.get(sessionId)?.text ?? text;
    writeDraft(sessionId, '');
    return remainder(current);
  };

  const sendDraft = async (send: () => Promise<void>) => {
    pending.set(sessionId, text);
    setBusy(true);
    setError(undefined);
    try {
      await send();
      writeDraft(sessionId, remainder);
      const editor = mounted.get(sessionId);
      if (editor) editor.setText(remainder(editor.text));
    } catch (err) {
      const message = (err as Error).message;
      const editor = mounted.get(sessionId);
      if (editor) editor.setError(message);
      else failures.set(sessionId, message);
    } finally {
      pending.delete(sessionId);
      mounted.get(sessionId)?.setBusy(false);
    }
  };
  return { text, setText, busy, error, setError, sendDraft, takeRemainder };
}
