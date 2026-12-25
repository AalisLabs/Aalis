import { useLayoutEffect, useState } from 'react';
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

/** 改一个会话的草稿；改成空的删掉，没变的不动（打开不算改过） */
function updateDraft(sessionId: string, update: (text: string) => string) {
  const drafts = readDrafts();
  const old = drafts[sessionId]?.text ?? '';
  const text = update(old);
  if (text === old) return;
  if (text === '') delete drafts[sessionId];
  else drafts[sessionId] = { text, at: Date.now() };
  const kept = Object.entries(drafts)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, DRAFT_LIMIT);
  writeStored(KEY, Object.fromEntries(kept));
}

/** 一条在途的消息：发出去的原话，框里此刻的字，与它的开头是不是还是原样的那段原话（改过的不算，重打成一样的也不算） */
interface Sending {
  readonly sent: string;
  box: string;
  intact: boolean;
}

/** 正在发的会话，与切走之后没发出去的原因：再回来时，在途的不能再发一遍，没发出去的看得到原因 */
const sending = new Map<string, Sending>();
const failures = new Map<string, string>();

/** 挂着的输入框，按会话 */
interface Editor {
  setText(update: (text: string) => string): void;
  setBusy(busy: boolean): void;
  setError(error: string): void;
}
const editors = new Map<string, Editor>();

/** 改草稿与挂着的输入框里的字 */
function change(sessionId: string, update: (text: string) => string) {
  editors.get(sessionId)?.setText(update);
  updateDraft(sessionId, update);
}

/** 接在已有的草稿前面 */
const before = (first: string) => (text: string) => (text.trim() ? `${first}\n\n${text}` : first);

/** 发成了之后框里留下的字：途中接着打的，开头改过的整份留 */
const restOf = ({ sent, box, intact }: Sending) => (intact ? box.slice(sent.length) : box);

/** 回滚的提问放回发起回滚的会话的输入框，它已经卸载的放进草稿 */
export function restoreDraft(sessionId: string, prompt: string) {
  const message = sending.get(sessionId);
  if (message) message.intact = false;
  change(sessionId, before(prompt));
}

/** 首发成了：框里留下的字挪进建好的会话，两边另有草稿的都不动 */
export function forwardDraft(sessionId: string) {
  const message = sending.get(NEW_SESSION) as Sending;
  const rest = restOf(message);
  updateDraft(NEW_SESSION, text => (text === message.box ? '' : text));
  if (rest.trim()) updateDraft(sessionId, before(rest));
}

export function useDraft(sessionId: string) {
  const [text, setText] = useState(() => readDrafts()[sessionId]?.text ?? '');
  const [busy, setBusy] = useState(() => sending.has(sessionId));
  const [error, setError] = useState(() => failures.get(sessionId));
  useLayoutEffect(() => {
    failures.delete(sessionId);
    editors.set(sessionId, { setText, setBusy, setError });
    return () => void editors.delete(sessionId);
  }, [sessionId]);

  const edit = (next: string) => {
    const message = sending.get(sessionId);
    if (message) {
      message.intact &&= text === message.box && next.startsWith(message.sent);
      message.box = next;
    }
    setText(next);
    updateDraft(sessionId, () => next);
  };
  const sendDraft = async (send: () => Promise<void>) => {
    const message: Sending = { sent: text, box: text, intact: true };
    sending.set(sessionId, message);
    setBusy(true);
    setError(undefined);
    try {
      await send();
      // 不是框里这份的（别的标签页另写的）不动
      change(sessionId, current => (current === message.box ? restOf(message) : current));
    } catch (err) {
      const reason = (err as Error).message;
      const editor = editors.get(sessionId);
      if (editor) editor.setError(reason);
      else failures.set(sessionId, reason);
    } finally {
      sending.delete(sessionId);
      editors.get(sessionId)?.setBusy(false);
    }
  };
  return { text, setText: edit, busy, error, setError, sendDraft };
}
