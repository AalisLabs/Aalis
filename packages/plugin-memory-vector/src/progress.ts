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
import { type Message, settledBefore, WellKnownMetadataKeys } from '@aalis/schema-message';

const PROGRESS_NAMESPACE = 'memory-vector-progress';
const FLOOR_NAMESPACE = 'memory-vector';
const FLOOR_KEY = 'progress-floor';

/** 带时间戳的一条记录 */
type Stamped = Message & { timestamp: number };

export function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

interface ProgressDeps {
  /** 本次补收固定使用的后端，切换时重建收录进度。 */
  memory: MemoryService | undefined;
  /** 向量存储支持按条件删除：补收的条目先删再写，不支持时不补收 */
  canReplace(): boolean;
  /** 会话管理在时列出全部会话的 id，不在时为 undefined */
  listSessions(): string[] | undefined;
  /** 该收录的记录，与实时收录同一个判断 */
  indexable(message: Message): boolean;
  /** 补收读到的一条交给收录队列：队列空着时才放，停下之后不放 */
  backfill(sessionId: string, current: () => Message | undefined): Promise<void>;
  logger: Logger;
  /** 本次激活的中止信号：开始关之后不再补收、不写进度 */
  signal: AbortSignal;
}

interface SessionProgress {
  /** 该收录、还没落定的记录的时间戳 */
  pending: Set<number>;
  /** 上次计算进度时最早的未完成位置。 */
  earliest?: number;
  /** 扫描与实时写入见过的最晚回合截断点。 */
  cut: number;
  /** 见过的最后一条记录的时间戳 */
  last: number;
  /** 本次运行第一次见到的写入的时间戳：存量读到它之前为止 */
  firstWritten?: number;
  /** 存量读完了：之后 W 才往前写 */
  ready: boolean;
  /** 读存量的那一次 */
  scan?: Promise<void>;
  /** 有一笔进度在写 */
  writing?: Promise<void>;
  /** 按时间顺序扫描，已扫描区间内只有尚未补完的消息还需要实时事件。 */
  scanned?: number;
  arrived: Set<number>;
  /** 清空后按原时间戳重新写入，虽在已读区间内仍要收录。 */
  reinserted?: Set<number>;
  /** 仅在读取存量期间保留已删除或已由实时事件接手的位置。 */
  skipped?: Set<number>;
  /** 扫描读页或等待队列时到达的改写，入队时取最后一份。 */
  rewritten?: Map<number, Message>;
}

export function createProgress(deps: ProgressDeps) {
  const { memory: mem, logger, signal } = deps;
  const sessions = new Map<string, SessionProgress>();
  const waiting = new Set<string>();
  /** 落库的进度：启动时读到的与之后写成的 */
  const persisted = new Map<string, number>();
  let loading: Promise<boolean | undefined> | undefined;
  let floor = Number.POSITIVE_INFINITY;

  const covered = (id: string, state: SessionProgress | undefined, timestamp: number) =>
    timestamp <= Math.max(persisted.get(id) ?? -Infinity, state?.scanned ?? -Infinity);

  function stateOf(sessionId: string): SessionProgress {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { pending: new Set(), last: Number.NEGATIVE_INFINITY, ready: false, arrived: new Set(), cut: -Infinity };
      sessions.set(sessionId, state);
    }
    return state;
  }

  /** 读首次启用的时刻（没有就记下此刻）与各会话落库的进度；读一次，读不成的这次不补收、不记进度 */
  function load(mem: MemoryService): Promise<boolean | undefined> {
    loading ??= (async () => {
      const stored = (await mem.getMetadata(FLOOR_NAMESPACE, FLOOR_KEY))?.at;
      if (signal.aborted) return;
      if (isTimestamp(stored)) floor = stored;
      else {
        floor = Date.now();
        await mem.saveMetadata(FLOOR_NAMESPACE, FLOOR_KEY, { at: floor });
      }
      for (const { key, data } of await mem.listMetadata(PROGRESS_NAMESPACE)) {
        if (isTimestamp(data.upTo)) persisted.set(key, data.upTo);
      }
      const replay = deps.canReplace();
      if (!replay) logger.warn('向量存储不支持按条件删除，不补收：停下或崩溃时排着的消息不进向量库，实时收录照常');
      return replay;
    })().catch(err => {
      logger.warn('读向量收录的进度失败，这次不补收、不记进度:', err);
      return undefined;
    });
    return loading;
  }

  /** 每个会话的存量只读一次。没有记忆后端时跳过，后端上线时由新实例补收。 */
  function ensureScan(sessionId: string, state: SessionProgress): Promise<void> | undefined {
    if (state.ready || state.scan || !mem) return state.scan;
    const skipped = new Set<number>();
    state.skipped = skipped;
    state.rewritten = new Map();
    state.scan = (async () => {
      try {
        const loaded = await load(mem);
        if (!signal.aborted && sessions.get(sessionId) === state && loaded !== undefined)
          await scan(mem, sessionId, state, loaded, skipped);
      } catch (err) {
        logger.warn(`读向量收录的存量失败，这个会话这次不往前记进度 (session=${sessionId}):`, err);
      } finally {
        state.skipped = undefined;
        state.rewritten = undefined;
      }
    })();
    return state.scan;
  }

  /** 扫描与实时写入可交错。截断点只放行尚未定稿的入站，已经交给收录队列的仍由队列落定。 */
  function track(state: SessionProgress, message: Message, timestamp: number) {
    state.last = Math.max(state.last, timestamp);
    const cut = settledBefore([message]);
    if (cut > state.cut) {
      state.cut = cut;
      for (const ts of state.arrived) {
        if (ts >= cut) continue;
        state.arrived.delete(ts);
        state.pending.delete(ts);
      }
    }
    if (!deps.indexable(message)) return false;
    const arrived = message.metadata?.[WellKnownMetadataKeys.Arrived] === true;
    if (arrived) {
      if (!(timestamp >= state.cut)) return false;
      state.arrived.add(timestamp);
    }
    state.pending.add(timestamp);
    if (state.earliest !== undefined && timestamp < state.earliest) state.earliest = timestamp;
    return !arrived;
  }

  async function scan(
    mem: MemoryService,
    sessionId: string,
    state: SessionProgress,
    replay: boolean,
    skipped: ReadonlySet<number>,
  ): Promise<void> {
    if (replay) {
      // 按范围读一页的条数由后端定，翻到读空为止
      for (let from = (persisted.get(sessionId) ?? floor - 1) + 1; ; ) {
        const to = (state.firstWritten ?? Number.MAX_SAFE_INTEGER) - 1;
        if (from > to) break;
        const page = await mem.getMessagesBySessionRange(sessionId, from, to);
        if (signal.aborted || state.ready) return;
        const rows = page.filter(
          (m): m is Stamped =>
            isTimestamp(m.timestamp) &&
            m.timestamp >= from &&
            m.timestamp < (state.firstWritten ?? Number.POSITIVE_INFINITY),
        );
        if (rows.length === 0) break;
        for (const message of rows) {
          if (skipped.has(message.timestamp)) continue;
          state.scanned = message.timestamp;
          if (!track(state, message, message.timestamp)) continue;
          await deps.backfill(sessionId, () =>
            state.pending.has(message.timestamp) ? (state.rewritten!.get(message.timestamp) ?? message) : undefined,
          );
          if (signal.aborted || state.ready) return;
        }
        from = rows[rows.length - 1].timestamp + 1;
      }
    }
    state.ready = true;
    record(sessionId, state);
  }

  function target(state: SessionProgress) {
    if (!state.pending.size) return state.last;
    if (state.earliest !== undefined && state.pending.has(state.earliest)) return state.earliest - 1;
    let earliest = Infinity;
    for (const timestamp of state.pending) earliest = Math.min(earliest, timestamp);
    state.earliest = earliest;
    return earliest - 1;
  }

  /**
   * W 涨了就写；在写的那一笔写完再看有没有更新的。开始关之后不写：被放掉的、被中止的随后也报成做完，记忆可能已在关，W 停在它们
   * 之前，下次启动补收
   */
  function advance(sessionId: string, state: SessionProgress) {
    if (!state.ready || !mem) return;
    if (state.writing) return state.writing;
    state.writing = (async () => {
      // 在写入任务登记之后再取目标，任务退出前同步撤下，避免落定与撤下之间漏记进度。
      await Promise.resolve();
      try {
        for (
          let upTo = target(state);
          !signal.aborted && sessions.get(sessionId) === state && upTo > (persisted.get(sessionId) ?? floor - 1);
          upTo = target(state)
        ) {
          await mem.saveMetadata(PROGRESS_NAMESPACE, sessionId, { upTo });
          if (sessions.get(sessionId) === state) persisted.set(sessionId, upTo);
        }
      } finally {
        state.writing = undefined;
      }
    })();
    return state.writing;
  }
  function record(sessionId: string, state: SessionProgress) {
    advance(sessionId, state)?.catch(err => logger.warn(`记下向量收录的进度失败 (session=${sessionId}):`, err));
  }

  function release(id: string) {
    waiting.delete(id);
    const state = sessions.get(id);
    if (!state) return;
    sessions.delete(id);
    state.pending.clear();
    state.ready = true;
    return state.writing;
  }

  return {
    /** 选中后端后才启动，逐个读取记过进度的会话与会话管理列出的全部会话。 */
    async start(): Promise<void> {
      if (!(await load(mem!))) return;
      for (const id of persisted.keys()) waiting.add(id);
      const listed = deps.listSessions();
      if (listed) for (const id of listed) waiting.add(id);
      else logger.info('会话管理不在：只补收记过收录进度的会话，向量记忆停着时才出现的新会话不补收');
      for (const id of waiting) {
        if (signal.aborted) return;
        waiting.delete(id);
        await ensureScan(id, stateOf(id));
      }
    },
    /** 定稿事件到达就从未定稿集合取出，等进度期间也不能被后来的截断点放行。 */
    takeArrival(sessionId: string, timestamp: number | undefined) {
      return timestamp !== undefined && sessions.get(sessionId)?.arrived.delete(timestamp);
    },
    /** 实时事件只等进度读回，不等全部存量补收。 */
    get loaded() {
      return loading;
    },
    /** 已补收的区间不再逐条记键。扫描还在读这一页时，实时消息先接手就由扫描跳过。 */
    live(sessionId: string, timestamp: number | undefined) {
      const state = sessions.get(sessionId);
      if (timestamp === undefined || state?.reinserted?.delete(timestamp) || state?.arrived.delete(timestamp))
        return true;
      if (covered(sessionId, state, timestamp)) return false;
      if (state?.skipped && timestamp < (state.firstWritten ?? Infinity)) {
        state.skipped.add(timestamp);
        state.pending.add(timestamp);
        state.last = Math.max(state.last, timestamp);
      }
      return true;
    },
    deleted(sessionId: string, timestamps: number[]) {
      const state = sessions.get(sessionId);
      if (!state) return;
      for (const ts of timestamps) {
        state.skipped?.add(ts);
        state.reinserted?.delete(ts);
        state.arrived.delete(ts);
        state.pending.delete(ts);
      }
      record(sessionId, state);
    },
    rewritten(sessionId: string, timestamp: number, message: Message) {
      sessions.get(sessionId)?.rewritten?.set(timestamp, message);
    },
    /** 删会话还要删持久化进度，普通清历史保留已存进度。 */
    async forget(sessionId: string) {
      if (!mem) return;
      await load(mem);
      await release(sessionId);
      if (signal.aborted) return;
      persisted.delete(sessionId);
      await mem.deleteMetadata(PROGRESS_NAMESPACE, sessionId);
    },
    async historyCleared(sessionId?: string) {
      if (sessionId !== undefined) return release(sessionId);
      waiting.clear();
      await Promise.all([...sessions.keys()].map(release));
    },
    /** 清空连同已写入历史、还在排队或补完中的消息一起生效。交回前等进度落库。 */
    async clear(sessionId?: string, withHistory = false) {
      if (!mem) return;
      if ((await load(mem)) === undefined) throw new Error('无法读取向量收录进度');
      const ids =
        sessionId === undefined
          ? new Set([...sessions.keys(), ...persisted.keys(), ...(await mem.listSessions())])
          : [sessionId];
      for (const id of ids) {
        // 删会话先撤销进度，随后的历史与向量清理不能为它重新建档。
        if (withHistory && !sessions.has(id) && !persisted.has(id)) continue;
        const state = stateOf(id);
        const last = (await mem.getFullHistory(id, 1))[0]?.timestamp;
        state.last = Math.max(last ?? -Infinity, state.last);
        state.scanned = state.last;
        state.arrived.clear();
        state.reinserted?.clear();
        state.pending.clear();
        state.ready = true;
        await advance(id, state);
      }
    },
    /** 存档写下一条（写入事件）：该收录的记进未完成集合 */
    written(sessionId: string, message: Message): void {
      const { timestamp } = message;
      if (typeof timestamp !== 'number') return;
      const state = stateOf(sessionId);
      state.firstWritten ??= timestamp;
      if (track(state, message, timestamp) && covered(sessionId, state, timestamp)) {
        state.reinserted ??= new Set();
        state.reinserted.add(timestamp);
      }
      void ensureScan(sessionId, state);
      record(sessionId, state);
    },
    /** 一条落定：收录成功、按规则跳过，或失败并记了 warn */
    settled(sessionId: string, timestamp: number): void {
      const state = sessions.get(sessionId);
      if (!state) return;
      state.pending.delete(timestamp);
      record(sessionId, state);
    },
  };
}
