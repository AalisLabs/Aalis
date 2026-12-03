// ============================================================
// 按会话的收录进度与启动时的补收。
//
// 落库的进度 W（记忆元数据的 memory-vector-progress，键是会话 id，值 { upTo }）：这个会话里时间戳不超过 W、该收录的记录都已
// 落定（收录成功、按规则跳过，或失败并记了 warn）；被停下放掉的、被中止的不算落定。首次启用的时刻 F 记在 memory-vector 的
// progress-floor，没有进度键的会话从 F 起。
//
// 未完成集合靠存档的写入事件维护：该收录的记录一写下就记进去，落定才拿掉（「一到就记下」的那条补完时用的是旧时间戳，只看收录
// 事件会让 W 越过它）。W 取未完成里最早的减 1，没有未完成的取见过的最后一条；涨了才写，同一会话同时至多一笔在写。
//
// 每次运行里，一个会话的 W 往前写之前先读完它的存量：落库的 W 之后、本次运行第一次见到的写入之前的记录，该收录的交给收录队列
// 补收。启动后在后台逐个会话读，还没轮到的会话先来了写入就当场读它的。读完之前 W 不动：否则新消息收录完把 W 推过存量，这时崩溃
// 存量就丢了。同一会话的时间戳按写入的先后递增，本次运行见到的写入之后的记录由实时收录管。存量里还没补完的「一到就记下」不收，
// 补完时由实时收录收。
// ============================================================

import type { MemoryService } from '@aalis/api-memory';
import type { Logger } from '@aalis/core';
import { type Message, WellKnownMetadataKeys } from '@aalis/schema-message';

const PROGRESS_NAMESPACE = 'memory-vector-progress';
const FLOOR_NAMESPACE = 'memory-vector';
const FLOOR_KEY = 'progress-floor';

/** 带时间戳的一条记录 */
type Stamped = Message & { timestamp: number };

interface ProgressDeps {
  /** 现在选中的记忆；不在时为 undefined */
  memory(): MemoryService | undefined;
  /** 向量存储支持按条件删除：补收的条目先删再写，不支持时不补收 */
  canReplace(): boolean;
  /** 会话管理在时列出全部会话的 id，不在时为 undefined */
  listSessions(): string[] | undefined;
  /** 该收录的记录，与实时收录同一个判断 */
  indexable(message: Message): boolean;
  /** 补收读到的一条交给收录队列：队列空着时才放，停下之后不放 */
  backfill(sessionId: string, message: Stamped): Promise<void>;
  logger: Logger;
  /** 本次激活的中止信号：开始关之后不再补收、不写进度 */
  signal: AbortSignal;
}

interface SessionProgress {
  /** 该收录、还没落定的记录的时间戳 */
  pending: Set<number>;
  /** 见过的最后一条记录的时间戳 */
  last: number;
  /** 本次运行第一次见到的写入的时间戳：存量读到它之前为止 */
  firstWritten?: number;
  /** 存量读完了：之后 W 才往前写 */
  ready: boolean;
  /** 读存量的那一次 */
  scan?: Promise<void>;
  /** 有一笔进度在写 */
  writing: boolean;
}

/** 读到的起点：首次启用的时刻，与这次能不能补收 */
interface Loaded {
  floor: number;
  replay: boolean;
}

export function createProgress(deps: ProgressDeps) {
  const { logger, signal } = deps;
  const sessions = new Map<string, SessionProgress>();
  /** 落库的进度：启动时读到的与之后写成的 */
  const persisted = new Map<string, number>();
  let loading: Promise<Loaded | undefined> | undefined;
  let floor = Number.POSITIVE_INFINITY;

  function stateOf(sessionId: string): SessionProgress {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { pending: new Set(), last: Number.NEGATIVE_INFINITY, ready: false, writing: false };
      sessions.set(sessionId, state);
    }
    return state;
  }

  /** 读首次启用的时刻（没有就记下此刻）与各会话落库的进度；读一次，读不成的这次不补收、不记进度 */
  function load(mem: MemoryService): Promise<Loaded | undefined> {
    loading ??= (async () => {
      const stored = (await mem.getMetadata(FLOOR_NAMESPACE, FLOOR_KEY))?.at;
      if (typeof stored === 'number') floor = stored;
      else {
        floor = Date.now();
        await mem.saveMetadata(FLOOR_NAMESPACE, FLOOR_KEY, { at: floor });
      }
      for (const { key, data } of await mem.listMetadata(PROGRESS_NAMESPACE)) {
        if (typeof data.upTo === 'number') persisted.set(key, data.upTo);
      }
      const missing = [
        ...(typeof mem.getMessagesBySessionRange === 'function' ? [] : ['记忆后端不支持按范围读']),
        ...(deps.canReplace() ? [] : ['向量存储不支持按条件删除']),
      ];
      if (missing.length > 0) {
        logger.warn(`${missing.join('、')}，不补收：停下或崩溃时排着的消息不进向量库，实时收录照常`);
      }
      return { floor, replay: missing.length === 0 };
    })().catch(err => {
      logger.warn('读向量收录的进度失败，这次不补收、不记进度:', err);
      return undefined;
    });
    return loading;
  }

  /** 这个会话的存量读一次（已在读或读过的不再读）；记忆不在时不读，下次见到写入再试 */
  function ensureScan(sessionId: string, state: SessionProgress): Promise<void> | undefined {
    const mem = deps.memory();
    if (state.scan || !mem) return state.scan;
    state.scan = (async () => {
      try {
        const loaded = await load(mem);
        if (loaded) await scan(mem, sessionId, state, loaded);
      } catch (err) {
        logger.warn(`读向量收录的存量失败，这个会话这次不往前记进度 (session=${sessionId}):`, err);
      }
    })();
    return state.scan;
  }

  async function scan(mem: MemoryService, sessionId: string, state: SessionProgress, loaded: Loaded): Promise<void> {
    if (loaded.replay) {
      // 按范围读一页的条数由后端定，翻到读空为止
      for (let from = (persisted.get(sessionId) ?? loaded.floor - 1) + 1; ; ) {
        const to = (state.firstWritten ?? Number.MAX_SAFE_INTEGER) - 1;
        if (from > to) break;
        const page = (await mem.getMessagesBySessionRange?.(sessionId, from, to)) ?? [];
        if (signal.aborted) return;
        const rows = page.filter(
          (m): m is Stamped =>
            typeof m.timestamp === 'number' &&
            m.timestamp >= from &&
            m.timestamp < (state.firstWritten ?? Number.POSITIVE_INFINITY),
        );
        if (rows.length === 0) break;
        for (const message of rows) {
          state.last = Math.max(state.last, message.timestamp);
          if (message.metadata?.[WellKnownMetadataKeys.Arrived] === true || !deps.indexable(message)) continue;
          state.pending.add(message.timestamp);
          await deps.backfill(sessionId, message);
          if (signal.aborted) return;
        }
        from = rows[rows.length - 1].timestamp + 1;
      }
    }
    state.ready = true;
    advance(sessionId, state);
  }

  const target = (state: SessionProgress) => (state.pending.size > 0 ? Math.min(...state.pending) - 1 : state.last);

  /**
   * W 涨了就写；在写的那一笔写完再看有没有更新的。开始关之后不写：被放掉的、被中止的随后也报成做完，记忆可能已在关，W 停在它们
   * 之前，下次启动补收
   */
  async function advance(sessionId: string, state: SessionProgress): Promise<void> {
    const mem = deps.memory();
    if (!state.ready || state.writing || !mem) return;
    state.writing = true;
    try {
      for (
        let upTo = target(state);
        !signal.aborted && upTo > (persisted.get(sessionId) ?? floor - 1);
        upTo = target(state)
      ) {
        await mem.saveMetadata(PROGRESS_NAMESPACE, sessionId, { upTo });
        persisted.set(sessionId, upTo);
      }
    } catch (err) {
      logger.warn(`记下向量收录的进度失败 (session=${sessionId}):`, err);
    } finally {
      state.writing = false;
    }
  }

  return {
    /** 启动后的补收：读起点，再逐个会话读存量（记过进度的，与会话管理在时列出的全部会话） */
    async start(): Promise<void> {
      const mem = deps.memory();
      const loaded = mem && (await load(mem));
      if (!loaded?.replay) return;
      const ids = new Set(persisted.keys());
      const listed = deps.listSessions();
      if (listed) for (const id of listed) ids.add(id);
      else logger.info('会话管理不在：只补收记过收录进度的会话，向量记忆停着时才出现的新会话不补收');
      for (const id of ids) {
        if (signal.aborted) return;
        await ensureScan(id, stateOf(id));
      }
    },
    /** 存档写下一条（写入事件）：该收录的记进未完成集合 */
    written(sessionId: string, message: Message): void {
      const { timestamp } = message;
      if (typeof timestamp !== 'number') return;
      const state = stateOf(sessionId);
      state.firstWritten ??= timestamp;
      state.last = Math.max(state.last, timestamp);
      if (deps.indexable(message)) state.pending.add(timestamp);
      void ensureScan(sessionId, state);
      void advance(sessionId, state);
    },
    /** 一条落定：收录成功、按规则跳过，或失败并记了 warn */
    settled(sessionId: string, timestamp: number): void {
      const state = sessions.get(sessionId);
      if (!state) return;
      state.pending.delete(timestamp);
      void advance(sessionId, state);
    },
  };
}
