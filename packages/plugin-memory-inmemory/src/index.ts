import {
  type ArchiveVerifier,
  type HistoryEntry,
  type MemoryService,
  type MetadataEntry,
  type MetadataOp,
  memory,
  type RecentMessageRecord,
  type RecentMessagesAcrossSessionsQuery,
  replaceLiteral,
  storedMessage,
  storedValue,
} from '@aalis/api-memory';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { CONTROL_KINDS, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { t } from './texts.js';

// ===== InMemoryFallbackService 实现 =====

/** 最近 limit 条：limit 为 0 时为空（slice(-0) 是全部），为 Infinity 时为全部 */
function recent<T>(items: T[], limit: number): T[] {
  return items.slice(Math.max(0, items.length - limit));
}

/** 历史按时间升序，找满足下界的第一条。 */
function lowerBound(history: HistoryEntry[], timestamp: number, exclusive = false) {
  let lo = 0,
    hi = history.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const ts = history[mid].message.timestamp!;
    if (exclusive ? ts <= timestamp : ts < timestamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

class InMemoryFallbackService implements MemoryService {
  /**
   * 每个会话一个按时间排（同毫秒按写入序）的数组：留下的原文早于之后归档的消息，活跃与归档分两个数组就只能表达「归档的都在
   * 前面」，完整历史的次序会错。写入按时间戳插到位置上，getHistory、getFullHistory 与 archiveSpan 数位置都按这个次序
   */
  private sessions = new Map<string, HistoryEntry[]>();
  /** namespace → key → { data, updatedAt }。 */
  private metadata = new Map<string, Map<string, { data: Record<string, unknown>; updatedAt: number }>>();
  private readonly rangeQueryLimit: number;
  private readonly crossSessionMaxLimit: number;

  constructor(opts: { rangeQueryLimit: number; crossSessionMaxLimit: number }) {
    this.rangeQueryLimit = Math.max(1, Math.floor(opts.rangeQueryLimit));
    this.crossSessionMaxLimit = Math.max(1, opts.crossSessionMaxLimit);
  }

  /** 这个会话的条目，没有时建一个空的 */
  private history(sessionId: string): HistoryEntry[] {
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
    const entry = { archived: false, message: stored };
    if (history.length && history[history.length - 1].message.timestamp! > stored.timestamp)
      history.splice(lowerBound(history, stored.timestamp, true), 0, entry);
    else history.push(entry);
  }

  async appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // 先把整批存成要存的样子：不可序列化的让整批不生效
    const stored = entries.map(({ message, archived }) => ({ message: storedMessage(message), archived }));
    const history = this.history(sessionId);
    for (const entry of stored) history.push(entry);
  }

  async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }): Promise<HistoryEntry[]> {
    const history = this.sessions.get(sessionId) ?? [];
    const from = after === undefined ? 0 : lowerBound(history, after, true);
    // 取够 limit 条之后取完最后一条所在的那一毫秒
    let to = Math.min(from + limit, history.length);
    while (to < history.length && history[to].message.timestamp === history[to - 1].message.timestamp) to++;
    return structuredClone(history.slice(from, to));
  }

  async listSessions(): Promise<string[]> {
    // 消息删光的会话已从表里删掉（见 deleteMessagesByTimestamps）
    return [...this.sessions.keys()];
  }

  /** 这个会话的活跃（未归档）条目，按时间（同毫秒按写入序） */
  private active(sessionId: string): HistoryEntry[] {
    return (this.sessions.get(sessionId) ?? []).filter(e => !e.archived);
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 只数对话消息：第 limit+1 新的那条之后的全部，夹在其间的事件标记一并带回；没有这一条（不超过 limit 条）时是全部。
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    const active = this.active(sessionId);
    const said = active.flatMap((e, i) => (CONTROL_KINDS.includes(e.message.kind ?? '') ? [] : [i]));
    const before = said[said.length - limit - 1];
    return structuredClone(active.slice(before === undefined ? 0 : before + 1).map(e => e.message));
  }

  async countHistory(sessionId: string): Promise<number> {
    return this.active(sessionId).filter(e => !CONTROL_KINDS.includes(e.message.kind ?? '')).length;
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
    const selected = this.active(sessionId).slice(0, count);
    verify?.(structuredClone(selected.map(e => e.message)));
    const span = selected.filter((_, i) => !kept.has(i));
    // 中间没有 await：与 commitMetadata 同理，整段一次标完
    for (const entry of span) entry.archived = true;
    return span.length;
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    return structuredClone(recent(this.sessions.get(sessionId) ?? [], limit).map(e => e.message));
  }

  async getMessagesBySessionRange(
    sessionId: string,
    fromTs: number,
    toTs: number,
    roles?: Array<Message['role']>,
    excludeKinds?: string[],
  ): Promise<Message[]> {
    const excludeKindSet = excludeKinds && excludeKinds.length > 0 ? new Set(excludeKinds) : null;
    const history = this.sessions.get(sessionId) ?? [];
    const result: Message[] = [];
    for (let i = lowerBound(history, fromTs); i < history.length && result.length < this.rangeQueryLimit; i++) {
      const m = history[i].message;
      if (m.timestamp! > toTs) break;
      if (roles?.length && !roles.includes(m.role)) continue;
      if (m.kind && excludeKindSet?.has(m.kind)) continue;
      result.push(m);
    }
    return structuredClone(result);
  }

  async getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]> {
    const limit = Math.max(0, Math.min(query.limit, this.crossSessionMaxLimit));
    const roles = query.roles && query.roles.length > 0 ? query.roles : (['user', 'assistant'] as Message['role'][]);
    const roleSet = new Set(roles);
    const excludeSet =
      query.excludeSessionIds && query.excludeSessionIds.length > 0 ? new Set(query.excludeSessionIds) : null;
    const kindSet = query.kinds && query.kinds.length > 0 ? new Set(query.kinds) : null;
    const excludeKindSet = query.excludeKinds && query.excludeKinds.length > 0 ? new Set(query.excludeKinds) : null;

    const all: RecentMessageRecord[] = [];
    for (const sessionId of this.sessions.keys()) {
      if (excludeSet?.has(sessionId)) continue;
      for (const { message: m } of this.active(sessionId)) {
        if (!roleSet.has(m.role)) continue;
        if (kindSet && (!m.kind || !kindSet.has(m.kind))) continue;
        if (excludeKindSet && m.kind && excludeKindSet.has(m.kind)) continue;
        const ts = m.timestamp ?? 0;
        if (typeof query.sinceTs === 'number' && ts < query.sinceTs) continue;
        if (typeof query.platform === 'string') {
          const p = m.metadata?.[WellKnownMetadataKeys.Platform];
          if (p !== query.platform) continue;
        }
        all.push({ sessionId, message: m });
      }
    }
    all.sort((a, b) => (b.message.timestamp ?? 0) - (a.message.timestamp ?? 0));
    return structuredClone(all.slice(0, limit).reverse());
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
    const d = this.metadata.get(namespace)?.get(key)?.data;
    // 调用方修改读回的对象不影响存储。
    return d === undefined ? undefined : (JSON.parse(JSON.stringify(d)) as Record<string, unknown>);
  }

  async listMetadata(namespace: string): Promise<MetadataEntry[]> {
    const ns = this.metadata.get(namespace);
    if (!ns) return [];
    // 按 key 升序，读取次序不受写入顺序影响。
    return [...ns.entries()]
      .map(([key, e]) => ({
        key,
        data: JSON.parse(JSON.stringify(e.data)) as Record<string, unknown>,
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
    let count = 0;
    for (const entry of this.sessions.get(sessionId) ?? []) {
      if (entry.message.timestamp !== timestamp) continue;
      entry.message = { ...entry.message, ...stored };
      count++;
    }
    return count;
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const history = this.sessions.get(sessionId);
    if (!history || timestamps.length === 0) return 0;
    const tsSet = new Set(timestamps);
    const kept = history.filter(e => e.message.timestamp === undefined || !tsSet.has(e.message.timestamp));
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
    description: t('rangeQueryLimitDescription'),
  },
  crossSessionMaxLimit: {
    type: 'number',
    label: t('crossSessionMaxLimitLabel'),
    default: 1000,
    description: t('crossSessionMaxLimitDescription'),
  },
});

export default definePlugin({
  name: '@aalis/plugin-memory-inmemory',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses: { config, logger, provide },
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    const service = new InMemoryFallbackService(cfg);
    // 负优先级：本后端是兜底，任何持久化后端在场都该压过它
    caps.provide.use(memory, service, { priority: -100 });
    caps.logger.use.info('内存记忆服务已启用 (数据不会持久化)');
  },
});
