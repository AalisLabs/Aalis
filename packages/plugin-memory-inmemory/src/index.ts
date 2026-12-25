import {
  type ArchiveVerifier,
  type HistoryEntry,
  last,
  type MemoryService,
  type MessageSearchQuery,
  type MetadataEntry,
  type MetadataOp,
  memory,
  queryLimit,
  type RecentMessageRecord,
  type RecentMessagesAcrossSessionsQuery,
  replaceLiteral,
  searchMatcher,
  storedEntries,
  storedMessage,
  storedValue,
} from '@aalis/api-memory';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, liveConfig, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { defineConfig, type LiveConfigOf } from '@aalis/schema-config';
import { CONTROL_KINDS, type Message } from '@aalis/schema-message';
import { t } from './texts.js';

// ===== InMemoryFallbackService 实现 =====

type StoredEntry = ReturnType<typeof storedEntries>[number] & { order: number };

const conversational = (m: Message) => !CONTROL_KINDS.includes(m.kind ?? '');

/** 历史按时间升序，找满足下界的第一条。 */
function lowerBound(history: StoredEntry[], timestamp: number, exclusive = false) {
  let lo = 0,
    hi = history.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const ts = history[mid].message.timestamp;
    if (exclusive ? ts <= timestamp : ts < timestamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 几个会话的消息合起来最近的 limit 条，按时间升序，同毫秒按写入序 */
function newest(found: { sessionId: string; entry: StoredEntry }[], limit: number): RecentMessageRecord[] {
  found.sort(({ entry: a }, { entry: b }) => a.message.timestamp - b.message.timestamp || a.order - b.order);
  return structuredClone(last(found, limit).map(({ sessionId, entry }) => ({ sessionId, message: entry.message })));
}

/** 交回此刻的两个条数上限：每次查询开头读一次，配置改了，下一次查询就用新值 */
type Limits = () => LiveConfigOf<typeof configSchema>;

class InMemoryFallbackService implements MemoryService {
  /**
   * 每个会话一个按时间排（同毫秒按写入序）的数组：留下的原文早于之后归档的消息，活跃与归档分两个数组就只能表达「归档的都在
   * 前面」，完整历史的次序会错。写入按时间戳插到位置上，getHistory、getFullHistory 与 archiveSpan 数位置都按这个次序
   */
  private sessions = new Map<string, StoredEntry[]>();
  /** 跨会话查询用写入序区分同一毫秒交错写入的消息。 */
  private nextOrder = 0;
  /** namespace → key → { data, updatedAt }。 */
  private metadata = new Map<string, Map<string, { data: Record<string, unknown>; updatedAt: number }>>();
  private readonly limits: Limits;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  /** 这个会话的条目，没有时建一个空的 */
  private history(sessionId: string): StoredEntry[] {
    let history = this.sessions.get(sessionId);
    if (!history) {
      history = [];
      this.sessions.set(sessionId, history);
    }
    return history;
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    const stored = storedMessage(message);
    const history = this.history(sessionId);
    // 插在最后一条不晚于它的之后：同毫秒的按写入序
    const entry = { archived: false, message: stored, order: this.nextOrder++ };
    if (history.length && history[history.length - 1].message.timestamp > stored.timestamp)
      history.splice(lowerBound(history, stored.timestamp, true), 0, entry);
    else history.push(entry);
  }

  async appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // 先把整批存成要存的样子：不可序列化的让整批不生效
    const stored = storedEntries(entries);
    const history = this.history(sessionId);
    for (const entry of stored) history.push({ ...entry, order: this.nextOrder++ });
  }

  async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }): Promise<HistoryEntry[]> {
    const history = this.sessions.get(sessionId) ?? [];
    const from = after === undefined ? 0 : lowerBound(history, after, true);
    // 取够 limit 条之后取完最后一条所在的那一毫秒
    let to = Math.min(from + limit, history.length);
    while (to < history.length && history[to].message.timestamp === history[to - 1].message.timestamp) to++;
    return structuredClone(history.slice(from, to).map(({ archived, message }) => ({ archived, message })));
  }

  async listSessions(): Promise<string[]> {
    // 消息删光的会话已从表里删掉（见 deleteMessagesByTimestamps）
    return [...this.sessions.keys()];
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 只数对话消息：第 limit+1 新的那条之后的全部，夹在其间的事件标记一并带回；没有这一条（不超过 limit 条）时是全部。
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    const history = this.sessions.get(sessionId) ?? [];
    const result: Message[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const { message, archived } = history[i];
      if (archived) continue;
      if (conversational(message) && --limit < 0) break;
      result.push(message);
    }
    return structuredClone(result.reverse());
  }

  async countHistory(sessionId: string): Promise<number> {
    let count = 0;
    for (const { archived, message } of this.sessions.get(sessionId) ?? []) {
      if (!archived && conversational(message)) count++;
    }
    return count;
  }

  async clearSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /** 只清消息（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  async clearAll(): Promise<void> {
    this.sessions.clear();
  }

  async archiveSpan(
    sessionId: string,
    { count, keep }: { count: number; keep: readonly number[] },
    verify?: ArchiveVerifier,
  ): Promise<number> {
    const kept = new Set(keep);
    const selected: StoredEntry[] = [];
    for (const entry of this.sessions.get(sessionId) ?? []) {
      if (selected.length === count) break;
      if (!entry.archived) selected.push(entry);
    }
    verify?.(structuredClone(selected.map(e => e.message)));
    let archived = 0;
    for (const [i, entry] of selected.entries()) {
      if (kept.has(i)) continue;
      entry.archived = true;
      archived++;
    }
    return archived;
  }

  async restoreArchived(sessionId: string, { after, at }: { after: number; at: readonly number[] }): Promise<number> {
    const listed = new Set(at);
    let restored = 0;
    for (const entry of this.sessions.get(sessionId) ?? []) {
      const { timestamp } = entry.message;
      if (!entry.archived || !(timestamp > after || listed.has(timestamp))) continue;
      entry.archived = false;
      restored++;
    }
    return restored;
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    return structuredClone(last(this.sessions.get(sessionId) ?? [], limit).map(e => e.message));
  }

  async getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]> {
    const limit = queryLimit(this.limits().rangeQueryLimit);
    const history = this.sessions.get(sessionId) ?? [];
    const result: Message[] = [];
    for (let i = lowerBound(history, fromTs); i < history.length && result.length < limit; i++) {
      const m = history[i].message;
      if (m.timestamp > toTs) break;
      result.push(m);
    }
    return structuredClone(result);
  }

  async getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]> {
    const limit = Math.min(query.limit, queryLimit(this.limits().crossSessionMaxLimit));
    const roleSet = new Set(query.roles);
    const excludeSet =
      query.excludeSessionIds && query.excludeSessionIds.length > 0 ? new Set(query.excludeSessionIds) : null;
    const excludeKindSet = query.excludeKinds && query.excludeKinds.length > 0 ? new Set(query.excludeKinds) : null;

    const all: { sessionId: string; entry: StoredEntry }[] = [];
    for (const [sessionId, history] of this.sessions) {
      if (excludeSet?.has(sessionId)) continue;
      for (const entry of history) {
        const m = entry.message;
        if (entry.archived || !roleSet.has(m.role)) continue;
        if (excludeKindSet && m.kind !== undefined && excludeKindSet.has(m.kind)) continue;
        if (typeof query.sinceTs === 'number' && m.timestamp < query.sinceTs) continue;
        all.push({ sessionId, entry });
      }
    }
    return newest(all, limit);
  }

  async searchMessages(query: MessageSearchQuery): Promise<RecentMessageRecord[]> {
    const { sessionIds, sinceTs = -Infinity, untilTs = Infinity, limit } = query;
    const matches = searchMatcher(query);
    const found = [...new Set(sessionIds)].flatMap(sessionId => {
      const history = this.sessions.get(sessionId) ?? [];
      return history
        .slice(lowerBound(history, sinceTs), lowerBound(history, untilTs, true))
        .filter(({ message }) => matches(message))
        .map(entry => ({ sessionId, entry }));
    });
    return newest(found, limit);
  }

  // ----- 结构化元数据存储 -----

  /**
   * 同步写入的内部实现。`commitMetadata` 直接调它 —— 中间不能有 `await`，否则每条 op 后面
   * 都是一个微任务让出点，并发的 listMetadata 就能读到批的中间态（实测过：5 条 put 的批，
   * 并发读采到 1 条），而 sqlite（真事务）在同样的用例下不撕裂。
   */
  private putSync(namespace: string, key: string, data: Record<string, unknown>, updatedAt = Date.now()): void {
    let ns = this.metadata.get(namespace);
    if (!ns) {
      ns = new Map();
      this.metadata.set(namespace, ns);
    }
    ns.set(key, { data, updatedAt });
  }

  private deleteSync(namespace: string, key: string): void {
    const ns = this.metadata.get(namespace);
    if (!ns) return;
    ns.delete(key);
    if (ns.size === 0) this.metadata.delete(namespace);
  }

  async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    this.putSync(namespace, key, storedValue(data));
  }

  async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
    return structuredClone(this.metadata.get(namespace)?.get(key)?.data);
  }

  async listMetadata(namespace: string): Promise<MetadataEntry[]> {
    const ns = this.metadata.get(namespace);
    if (!ns) return [];
    // 按 key 升序，读取次序不受写入顺序影响。
    return [...ns.entries()]
      .map(([key, e]) => ({
        key,
        data: structuredClone(e.data),
        updatedAt: e.updatedAt,
      }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async listMetadataKeys(namespace: string): Promise<string[]> {
    return [...(this.metadata.get(namespace)?.keys() ?? [])].sort();
  }

  async listMetadataNamespaces(): Promise<string[]> {
    // 删光的命名空间已从表里删掉（见 deleteSync）
    return [...this.metadata.keys()];
  }

  async commitMetadata(ops: readonly MetadataOp[]): Promise<void> {
    // 先把全部 op 存成要存的样子再落，任一条不可序列化就整批不生效 —— 与 sqlite（事务内
    // 抛错则回滚）、mongodb（写之前先整批存成要存的样子）语义一致。
    const puts = ops.map(o => (o.op === 'put' ? storedValue(o.data) : undefined));
    // 循环体内无 await：这一段执行完毕之前没有别的代码能观察到中间态，故整批原子。
    ops.forEach((o, i) => {
      if (o.op === 'put') this.putSync(o.namespace, o.key, puts[i] as Record<string, unknown>, o.updatedAt);
      else this.deleteSync(o.namespace, o.key);
    });
  }

  async deleteMetadata(namespace: string, key: string): Promise<void> {
    this.deleteSync(namespace, key);
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    // 从最新的往前数含 oldText 的，归档的也算；两段文字照存的规则（见 saveMessage）
    const [from, to] = storedValue([oldText, newText]);
    if (from === to) return 0;
    const entries = this.sessions.get(sessionId) ?? [];
    let count = 0;
    for (let i = entries.length - 1; i >= 0 && count < recentLimit; i--) {
      const { content } = entries[i].message;
      if (content?.includes(from)) {
        entries[i].message = { ...entries[i].message, content: replaceLiteral(content, from, to) };
        count++;
      }
    }
    return count;
  }

  async replaceMessageAt(
    sessionId: string,
    timestamp: number,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<number> {
    const stored = storedValue({ content, metadata });
    const history = this.sessions.get(sessionId) ?? [];
    const from = lowerBound(history, timestamp);
    const to = lowerBound(history, timestamp, true);
    for (let i = from; i < to; i++) history[i].message = { ...history[i].message, ...stored };
    return to - from;
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const history = this.sessions.get(sessionId);
    if (!history || timestamps.length === 0) return 0;
    const tsSet = new Set(timestamps);
    const kept = history.filter(e => !tsSet.has(e.message.timestamp));
    if (kept.length > 0) this.sessions.set(sessionId, kept);
    else this.sessions.delete(sessionId);
    return history.length - kept.length;
  }
}

// ===== 插件入口 =====

const configSchema = defineConfig({
  rangeQueryLimit: {
    type: 'number',
    label: t('rangeQueryLimitLabel'),
    default: 500,
    live: true,
    description: t('rangeQueryLimitDescription'),
  },
  crossSessionMaxLimit: {
    type: 'number',
    label: t('crossSessionMaxLimitLabel'),
    default: 1000,
    live: true,
    description: t('crossSessionMaxLimitDescription'),
  },
});

export default definePlugin({
  name: '@aalis/plugin-memory-inmemory',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses: {
    config,
    logger,
    /** 写了 live 的配置（改了当场生效）从这里现读：宿主配置文档里本实例的那一段 */
    document: optional(ownHostConfig),
    provide,
  },
  apply(caps) {
    const service = new InMemoryFallbackService(liveConfig(configSchema, caps));
    // 负优先级：本后端是兜底，任何持久化后端在场都该压过它
    caps.provide.use(memory, service, { priority: -100 });
    caps.logger.use.info('内存记忆服务已启用 (数据不会持久化)');
  },
});
