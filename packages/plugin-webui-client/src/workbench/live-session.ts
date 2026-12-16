import { useCallback, useEffect, useState } from 'react';
import { type Approval, useSessionClient } from '../connection';
import { tr } from '../language';
import { isNotFound, type SessionItem, type SessionSummary } from '../protocol/session-client';

// 打开会话时先取快照，随后按推送更新。相同 itemId 的条目原地替换，新增条目按 insertBefore 插入。
// 标记 replace 的补写在时间线里已有对应条目时当场替换，还没翻到时先暂存，翻到那一页时放回原位。
// 会话里的一步做完就拿掉，增量接在正文或输出后面。
// 摘要随 sessions/changed 更新。计划、用量、排着的输入与能回滚的回合每个会话一条、整份替换，不进时间线。重新订阅（重连、epoch
// 变了、resync）时快照整份取代，之前翻出的更早历史一并丢掉。更早的历史按游标翻页，接在前面

export type Item<K extends SessionItem['kind']> = Extract<SessionItem, { kind: K }>;
/** 每个会话一条、整份替换、不进时间线的几种 */
const ASIDE = ['plan', 'usage', 'queue', 'rewind'] as const;
export type TimelineItem = Exclude<SessionItem, { kind: (typeof ASIDE)[number] }>;
const inTimeline = (item: SessionItem): item is TimelineItem => !(ASIDE as readonly string[]).includes(item.kind);
export type UsageItem = Item<'usage'>;
export type PlanItem = Item<'plan'>;
export type QueueItem = Item<'queue'>;
export type RewindItem = Item<'rewind'>;

interface LiveSession {
  snapshotId: number;
  current: boolean;
  summary?: SessionSummary;
  items: TimelineItem[];
  /** 已收到补写、但正文还在更早历史里的条目 */
  replacements: ReadonlyMap<string, TimelineItem>;
  /** started 之后还没 completed 的条目：正在输出的正文与思考 */
  streaming: ReadonlySet<string>;
  usage?: UsageItem;
  plan?: PlanItem;
  /** 排着的输入（补完或记进聊天记录才移走） */
  queue?: QueueItem;
  /** 这个会话能回滚的回合 */
  rewind?: RewindItem;
  /** 快照里这个会话已推给审批面、还没结算的审批 */
  approvals: ReadonlyMap<string, Approval>;
  /** 更早一页历史的游标；没有更早的了就没有 */
  before?: string;
  error?: Error;
  /** 会话被删掉了 */
  removed: boolean;
}

const EMPTY: LiveSession = {
  snapshotId: 0,
  current: false,
  items: [],
  replacements: new Map(),
  streaming: new Set(),
  approvals: new Map(),
  removed: false,
};

/**
 * 条目归位：计划、用量、排着的输入与能回滚的回合另放；会话里做完的一步拿掉（它不进聊天记录，刷新之后同样没有；结果在聊天记录
 * 里的另有一条，如压缩的分隔线）；其余同一 itemId 原地覆盖，新的排在 insertBefore 那一条之前，没有那一条时接在后面，replace 为
 * 真时先记下补写，等更早的历史到达再放回原位
 */
function place(state: LiveSession, item: SessionItem, insertBefore?: string, replace?: boolean): LiveSession {
  if (item.kind === 'usage') return { ...state, usage: item };
  if (item.kind === 'plan') return { ...state, plan: item };
  if (item.kind === 'queue') return { ...state, queue: item };
  if (item.kind === 'rewind') return { ...state, rewind: item };
  if (item.kind === 'notice' && item.step === 'ended') {
    return { ...state, items: state.items.filter(existing => existing.itemId !== item.itemId) };
  }
  const index = state.items.findIndex(existing => existing.itemId === item.itemId);
  if (index >= 0) return { ...state, items: state.items.with(index, item) };
  if (replace) return { ...state, replacements: new Map(state.replacements).set(item.itemId, item) };
  const ahead = insertBefore === undefined ? -1 : state.items.findIndex(item => item.itemId === insertBefore);
  return { ...state, items: ahead < 0 ? [...state.items, item] : state.items.toSpliced(ahead, 0, item) };
}

function appendDelta(state: LiveSession, itemId: string, text: string): LiveSession {
  const index = state.items.findIndex(item => item.itemId === itemId);
  const item = state.items[index];
  if (!item) return state;
  const next =
    item.kind === 'tool-call'
      ? { ...item, output: (item.output ?? '') + text }
      : item.kind === 'agent-message' || item.kind === 'reasoning'
        ? { ...item, text: item.text + text }
        : item;
  return { ...state, items: state.items.with(index, next) };
}

export function useLiveSession(sessionId: string) {
  const client = useSessionClient();
  const [state, setState] = useState<LiveSession>(EMPTY);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (attempt > 0) setState(current => ({ ...current, error: undefined }));
    const unsubscribe = client.subscribe(sessionId, {
      invalidate: () => setState(state => (state.current ? { ...state, current: false } : state)),
      snapshot: snapshot =>
        setState(current =>
          snapshot.items.reduce<LiveSession>((state, item) => place(state, item), {
            ...EMPTY,
            snapshotId: current.snapshotId + 1,
            current: true,
            summary: snapshot.session,
            approvals: new Map(snapshot.approvals.map(approval => [approval.id, approval])),
            streaming: new Set(snapshot.streaming),
            before: snapshot.before,
            removed: current.removed,
          }),
        ),
      item: (item, phase, insertBefore, replace) =>
        setState(current => {
          const next = place(current, item, insertBefore, replace);
          const streaming = new Set(current.streaming);
          if (phase === 'started') streaming.add(item.itemId);
          else streaming.delete(item.itemId);
          return { ...next, streaming };
        }),
      delta: (itemId, text) => setState(current => appendDelta(current, itemId, text)),
      failed: error => setState(current => (isNotFound(error) ? { ...EMPTY, error } : { ...current, error })),
    });
    const offSettled = client.on('approval/settled', ({ approvalId }) => {
      setState(current => {
        if (!current.approvals.has(approvalId)) return current;
        const approvals = new Map(current.approvals);
        approvals.delete(approvalId);
        return { ...current, approvals };
      });
    });
    const offChanged = client.on('sessions/changed', change => {
      const summary = change.upserts.find(s => s.id === sessionId);
      const removed = change.removes.includes(sessionId);
      if (summary || removed) setState(current => ({ ...current, summary: summary ?? current.summary, removed }));
    });
    return () => {
      unsubscribe();
      offChanged();
      offSettled();
    };
  }, [client, sessionId, attempt]);

  /** 取更早的一页接在前面；快照或游标换过了就丢掉这一页 */
  const loadEarlier = useCallback(async () => {
    const { before } = state;
    if (before === undefined) return;
    const page = await client.request('session/history', { sessionId, before });
    if (page.before === before) throw new Error(tr('historyStalled'));
    setState(current => {
      if (current.snapshotId !== state.snapshotId || current.before !== before) return current;
      const known = new Set(current.items.map(item => item.itemId));
      const replacements = new Map(current.replacements);
      const earlier = page.items
        .filter(inTimeline)
        .filter(item => !known.has(item.itemId))
        .map(item => {
          const updated = replacements.get(item.itemId);
          replacements.delete(item.itemId);
          return updated ?? item;
        });
      return { ...current, replacements, items: [...earlier, ...current.items], before: page.before };
    });
  }, [client, sessionId, state]);

  return { ...state, loadEarlier, retry: () => setAttempt(n => n + 1) };
}
