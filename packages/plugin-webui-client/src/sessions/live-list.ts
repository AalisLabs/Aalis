import type { SessionNotificationParams } from '@aalis/api-session-protocol';
import type { Localized } from '@aalis/schema-i18n';
import { useEffect, useState } from 'react';
import { useSessionClient } from '../connection';
import {
  ConnectionLostError,
  type RoomGroup,
  type SessionSummary,
  type WorkspaceGroup,
} from '../protocol/session-client';
import { inGroup } from '../routes';
import { talkedAt } from './archive';
import { STATUS_ORDER, statusOf } from './status';

// 一份会话列表：翻页取全，之后按 sessions/changed 的增量即时更新，断线重连后重取。
// 增量里的会话按同一份筛选条件判断进不进这份列表，排序也照服务端的规则在本地重排

/**
 * 列表的范围，就是 sessions/list 的参数：「我的」区、一组房间、已归档的（可以只取最后一次对话落在 [from, to) 的）、某个会话的
 * 子会话、有后台工作的根会话
 */
type SessionListQuery =
  | { section: 'owner' }
  | { instance: string }
  | { platform: string }
  | { archived: true; from?: number; to?: number }
  | { parentId: string; archived: boolean }
  | { background: true };

type Change = Localized<SessionNotificationParams<'sessions/changed'>>;

const PAGE_LIMIT = 200;
/** 翻页途中来了推送时，排在后面的行可能挪进已经取过的页而漏掉：重取，最多这么多遍 */
const FETCH_ATTEMPTS = 3;

function belongs(query: SessionListQuery, s: SessionSummary): boolean {
  if ('parentId' in query) return s.parentId === query.parentId && s.archived === query.archived;
  if (s.parentId !== undefined) return false;
  if ('background' in query) return s.background > 0;
  if ('archived' in query) {
    const at = talkedAt(s);
    return s.archived && (query.from === undefined || at >= query.from) && (query.to === undefined || at < query.to);
  }
  if (s.archived) return false;
  if ('section' in query) return s.section === query.section;
  return inGroup(s, query);
}

/** 「我的」区按状态的先后靠前，没有状态的在后 */
const rank = (s: SessionSummary) => {
  const status = statusOf(s);
  return status === undefined ? STATUS_ORDER.length : STATUS_ORDER.indexOf(status);
};

/** 已归档的按最后一次对话从新到旧；「我的」区按状态的先后，其余按最后活动从新到旧 */
function compare(query: SessionListQuery, a: SessionSummary, b: SessionSummary): number {
  if ('archived' in query && !('parentId' in query)) return talkedAt(b) - talkedAt(a);
  return ('section' in query ? rank(a) - rank(b) : 0) || b.updatedAt - a.updatedAt;
}

interface ListState {
  key: string;
  /** 取到以前为 undefined */
  sessions?: SessionSummary[];
  /** 没归档的房间的分组与工作区的各组，随每次取数与推送更新 */
  groups: RoomGroup[];
  workspaces: WorkspaceGroup[];
  error?: Error;
}

export function useSessionList(query: SessionListQuery) {
  const client = useSessionClient();
  const scopeKey = JSON.stringify(query);
  const [attempt, setAttempt] = useState(0);
  // 换了范围或重试时，上一次的结果与错误都不再显示
  const key = `${scopeKey}#${attempt}`;
  const [state, setState] = useState<ListState>({ key, groups: [], workspaces: [] });

  useEffect(() => {
    const scope = JSON.parse(scopeKey) as SessionListQuery;
    let rows: Map<string, SessionSummary> | undefined;
    let groups: RoomGroup[] = [];
    let workspaces: WorkspaceGroup[] = [];
    /** 取数途中收到的增量，取完以后按先后补上 */
    let pending: Change[] | undefined;
    let generation = 0;
    let disposed = false;

    let error: Error | undefined;
    const publish = () =>
      setState({
        key,
        sessions: rows && [...rows.values()].sort((a, b) => compare(scope, a, b)),
        groups,
        workspaces,
        error,
      });

    const apply = (change: Change, into: Map<string, SessionSummary>) => {
      for (const s of change.upserts) {
        if (belongs(scope, s)) into.set(s.id, s);
        else into.delete(s.id);
      }
      for (const id of change.removes) into.delete(id);
      groups = change.groups;
      workspaces = change.workspaces;
    };

    const fetchPage = (cursor?: string) => client.request('sessions/list', { ...scope, limit: PAGE_LIMIT, cursor });
    async function load(): Promise<void> {
      const mine = ++generation;
      const stale = () => disposed || mine !== generation;
      for (let round = 1; ; round++) {
        pending = [];
        const fetched = new Map<string, SessionSummary>();
        const merge = (sessions: readonly SessionSummary[]) => {
          for (const s of sessions) fetched.set(s.id, s);
        };
        const cursors: Array<string | undefined> = [];
        let page: Awaited<ReturnType<typeof fetchPage>>;
        let processed = 0;
        let cursor: string | undefined;
        try {
          do {
            page = await fetchPage(cursor);
            if (stale()) return;
            // 最后一遍，已读行移出范围或向后挪时，后面的行可能跨页前移。按受影响的行数用已有游标
            // 补读页界，补读途中收到的增量也要处理。只改标题等不影响排序的更新不需要补读。
            while (round === FETCH_ATTEMPTS && pending.length > processed) {
              let shifted = 0;
              for (const change of pending.slice(processed)) {
                for (const id of change.removes) if (fetched.has(id)) shifted++;
                for (const s of change.upserts) {
                  const prior = fetched.get(s.id);
                  if (prior && (!belongs(scope, s) || compare(scope, prior, s) < 0)) shifted++;
                }
              }
              processed = pending.length;
              for (let i = cursors.length - 1; i >= 0 && shifted > 0; i--, shifted -= PAGE_LIMIT) {
                const overlap = await fetchPage(cursors[i]);
                if (stale()) return;
                merge(overlap.sessions);
              }
              // 补读时新增或换位的行可能把漏项挤回当前页，页界两侧都要覆盖。
              if (pending.length > processed) {
                merge(page.sessions);
                page = await fetchPage(cursor);
                if (stale()) return;
              }
            }
            merge(page.sessions);
            cursors.push(cursor);
            cursor = page.nextCursor;
          } while (cursor !== undefined);
        } catch (err) {
          if (stale()) return;
          pending = undefined;
          // 断线时等重连以后重取
          if (!(err instanceof ConnectionLostError)) {
            error = err as Error;
            publish();
          }
          return;
        }
        if (cursors.length > 1 && pending.length > 0 && round < FETCH_ATTEMPTS) continue;
        error = undefined;
        groups = page.groups;
        workspaces = page.workspaces;
        rows = fetched;
        for (const change of pending) apply(change, fetched);
        pending = undefined;
        publish();
        return;
      }
    }

    const offChanged = client.on('sessions/changed', change => {
      if (pending) pending.push(change);
      // 还没取到过（取数出错了，或还没开始取）：下一次取数会带上最新的，错误照旧留着
      if (!rows) return;
      apply(change, rows);
      publish();
    });
    const offReady = client.onReady(() => void load());
    return () => {
      disposed = true;
      offChanged();
      offReady();
    };
  }, [client, scopeKey, key]);

  const current = state.key === key ? state : { key, groups: [], workspaces: [] };
  return { ...current, retry: () => setAttempt(n => n + 1) };
}
