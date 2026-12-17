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
function writeDraft(sessionId: string, update: string | ((text: string, at?: number) => string)): number | undefined {
  const drafts = readDrafts();
  const text = typeof update === 'string' ? update : update(drafts[sessionId]?.text ?? '', drafts[sessionId]?.at);
  if (text === '') {
    if (!Object.hasOwn(drafts, sessionId)) return;
    delete drafts[sessionId];
  } else if (drafts[sessionId]?.text === text) return drafts[sessionId].at;
  else drafts[sessionId] = { text, at: Date.now() };
  const kept = Object.entries(drafts)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, DRAFT_LIMIT);
  writeStored(KEY, Object.fromEntries(kept));
  return drafts[sessionId]?.at;
}

// 发送可以跨过输入框的挂载期。回执只通知此刻打开的输入框，切走时照样清理存储。
const failures = new Map<string, string>();
// 发出后始终保留的开头，改过开头便不再从草稿中扣除。
const pending = new Map<string, { prefix: string; latest: string; at?: number }>();
const mounted = new Map<
  string,
  {
    text: string;
    setText: React.Dispatch<React.SetStateAction<string>>;
    setBusy(busy: boolean): void;
    setError(error: string): void;
  }
>();

/** 接在已有的草稿前面 */
const before = (first: string, text: string) => (text.trim() ? `${first}\n\n${text}` : first);

/** 回滚的提问归发起回滚的会话，即使这个输入框已经卸载。 */
export function restoreDraft(sessionId: string, prompt: string) {
  const sent = pending.get(sessionId);
  if (sent) sent.prefix = '';
  const prepend = (text: string) => before(prompt, text);
  mounted.get(sessionId)?.setText(prepend);
  writeDraft(sessionId, prepend);
}

export function useDraft(sessionId: string, initial?: string) {
  // 首发时接着打的字带进新会话；别的标签页已经在这个会话里存了草稿的，两份都留
  const [opening] = useState(() => {
    const stored = readDrafts()[sessionId]?.text ?? '';
    return initial === undefined ? stored : before(initial, stored);
  });
  const [text, setText] = useState(opening);
  const [busy, setBusy] = useState(() => pending.has(sessionId));
  const [error, setError] = useState(() => failures.get(sessionId));
  useEffect(() => {
    if (initial !== undefined) writeDraft(sessionId, opening);
  }, [sessionId, initial, opening]);
  useLayoutEffect(() => {
    failures.delete(sessionId);
    return () => void mounted.delete(sessionId);
  }, [sessionId]);
  useLayoutEffect(() => {
    mounted.set(sessionId, { text, setText, setBusy, setError });
  }, [sessionId, text]);

  const edit = (next: string) => {
    const sent = pending.get(sessionId);
    const at = writeDraft(sessionId, next);
    if (sent) {
      if (text !== sent.latest || !next.startsWith(sent.prefix)) sent.prefix = '';
      sent.latest = next;
      sent.at = at;
    }
    setText(next);
  };

  const remainder = (current: string, sent = pending.get(sessionId), clear = false) => {
    if (!sent || sent.latest !== current) return current;
    return clear ? '' : current.slice(sent.prefix.length);
  };

  // 自动打开会话时，接着输入的文字只留在新会话。回执到达时统一清理存储。
  let forwarded = false;
  const takeRemainder = () => {
    forwarded = true;
    return remainder(mounted.get(sessionId)?.text ?? text);
  };

  const sendDraft = async (send: () => Promise<void>) => {
    const sent = { prefix: text, latest: text, at: readDrafts()[sessionId]?.at };
    pending.set(sessionId, sent);
    setBusy(true);
    setError(undefined);
    try {
      await send();
      // 其他标签页可能重新保存同样的文字，时间和原文都相同才清理。
      writeDraft(sessionId, (current, at) => (at === sent.at ? remainder(current, sent, forwarded) : current));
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
  return { text, setText: edit, busy, error, setError, sendDraft, takeRemainder };
}
