// 每次选中一个记忆后端，按会话从进度 W 之后顺序读历史。事件只通知位置，排队也只记位置，
// 开始向量化前再读这一毫秒的全部消息。W 之前（含 W）该收录的都已落定，没记过的从首次启用时刻起读。
// 游标可以领先 W，未定稿、排队和在途的位置挡住 W。已读区间的插入与替换单独记在元数据里，收录失败的、一轮完了还没定稿的位置
// 也记在那里，记下了才算落定。停用或换后端时保留未完成的位置，下次启动继续。回滚与删会话要删的向量另记一条，一次删完。
import type { HistoryEntry, MemoryService } from '@aalis/api-memory';
import type { VectorStoreService } from '@aalis/api-vectorstore';
import type { Logger } from '@aalis/core';
import { type Message, settledBefore, WellKnownMetadataKeys } from '@aalis/schema-message';

const PROGRESS = 'memory-vector-progress';
const REWRITES = 'memory-vector-rewrites';
const FLOOR_NAMESPACE = 'memory-vector';
const FLOOR_KEY = 'progress-floor';
const DELETE_UNSUPPORTED = '当前向量存储不支持按条件删除';
const REWRITE_UNSUPPORTED = `${DELETE_UNSUPPORTED}，改写过的消息不重收录`;

export function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

export const PAGE_SIZE = 500;

// readEntries 会带齐页尾同一毫秒的消息。按组校验，坏记录之前的完整位置仍能收录。
export function* historyGroups(page: HistoryEntry[], after: number) {
  for (let i = 0; i < page.length; ) {
    const first = page[i++].message;
    const timestamp = first.timestamp;
    if (!isTimestamp(timestamp) || timestamp <= after) throw new Error('历史时间戳无效');
    const messages = [first];
    while (page[i]?.message.timestamp === timestamp) messages.push(page[i++].message);
    yield { timestamp, messages };
    after = timestamp;
  }
}

interface ProgressDeps {
  memory: MemoryService;
  store(): VectorStoreService;
  listSessions(): string[] | undefined;
  indexable(message: Message): boolean;
  embed(
    sessionId: string,
    message: Message,
    signal: AbortSignal,
  ): Promise<{ vec: number[]; metadata: Record<string, unknown> } | undefined>;
  concurrency: number;
  maxQueueSize: number;
  logger: Logger;
  signal: AbortSignal;
  backendSignal: AbortSignal;
}

class Session {
  cursor: number;
  start: number;
  pending = new Set<number>();
  order: number[] = [];
  head = 0;
  /** 读到了还没定稿的，各带着定稿时要收的那一笔 */
  arrived = new Map<number, Job>();
  finalized = new Set<number>();
  deleted = new Set<number>();
  /** 启动时照重做记录收的，顺读读到时略过 */
  redone = new Set<number>();
  writing?: Promise<void>;
  reading = false;
  again = false;
  version = 0;

  constructor(
    readonly id: string,
    public progress: number,
    cursor = progress,
  ) {
    this.cursor = this.start = cursor;
  }

  // 头下标只往前走。失效项占到一半就压缩，即使首条长期未定稿，也不积攒已落定的位置。
  target() {
    if (this.order.length && this.pending.size * 2 <= this.order.length) {
      this.order = [...this.pending];
      this.head = 0;
    } else {
      while (this.head < this.order.length && !this.pending.has(this.order[this.head])) this.head++;
    }
    return this.pending.size ? this.order[this.head] - 1 : this.cursor;
  }
}

/** 重做记录：存在记忆元数据里，没做完的下次启动照它做。saved 交回写进没有 */
interface Redo {
  key: string;
  data: Record<string, unknown>;
  saved: Promise<boolean>;
}

/** 收录或重收一个位置 */
interface Job {
  session: Session;
  timestamp: number;
  /** 随这一笔做完或撤销删掉。data 的 insert 为真时，库里没有这个位置的也写 */
  record?: Redo;
  /** 失败留着的，这次运行里已经再试过 */
  retried?: boolean;
  controller?: AbortController;
  work?: Promise<void>;
  writing?: boolean;
  changed?: boolean;
}

/** 删一个会话里 timestamps 这些位置的向量，没给时是整个会话的 */
interface Removal {
  id: string;
  timestamps?: Set<number>;
  record: Redo;
  /** 删之前先做完的事 */
  before(): Promise<unknown>;
  /** 正在删，交回删成没有 */
  work?: Promise<boolean>;
}

const position = (s: Session, ts: number) => `${s.id}\n${ts}`;
export const arrived = (m: Message) => m.metadata?.[WellKnownMetadataKeys.Arrived] === true;

export function createProgress(deps: ProgressDeps) {
  const { memory: mem, logger, concurrency, maxQueueSize } = deps;
  const signal = AbortSignal.any([deps.signal, deps.backendSignal]);
  const sessions = new Map<string, Session>();
  const waiting = new Set<string>();
  // jobs 供清理按范围撤销，含等空位、队列内和在途的所有位置。每个位置只有一笔能开始向量化。
  const jobs = new Set<Job>();
  const queue = new Set<Job>();
  // 失败留着、等这次运行里又有收录成功时各再试一次的。
  const failed = new Set<Job>();
  // 还没删成的。收录一个位置之前先把盖着它的删掉，所以再删时删不到之后写的
  const removals = new Set<Removal>();
  const beforeEmbed = new Map<string, Job>();
  const indexing = new Map<string, Promise<void>>();
  const pauses = new Set<{ id?: string; held?: (() => void)[] }>();
  function paused(id: string) {
    for (const scope of pauses) if (scope.id === undefined || scope.id === id) return scope;
  }
  let scheduled = false;
  let admission: Promise<void> | undefined;
  let room: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  // 在做的清空。停下时等它们做完：重做记录在清成之后才去掉，下一次激活先读到的话会照它把清掉的收回来
  let clearing: Promise<unknown> = Promise.resolve();
  let floor = Date.now() - 1;
  let replace = false;
  let loaded = false;

  // first 是从哪里读起，缺省从首次启用的时刻。没读全时不顺着读：不知道收到了哪里，各条通知到时照插入与改写重做，记着没做完的
  function session(id: string, first = loaded ? undefined : Infinity) {
    const cursor = first === undefined ? undefined : first - 1;
    let s = sessions.get(id);
    if (!s) {
      s = new Session(id, floor, cursor);
      sessions.set(id, s);
    } else if (cursor !== undefined && s.cursor === -Infinity) s.start = s.cursor = cursor;
    return s;
  }

  function advance(s: Session) {
    if (!loaded || signal.aborted || s.writing || s.target() <= s.progress) return s.writing;
    s.writing = (async () => {
      await Promise.resolve();
      try {
        while (!signal.aborted && sessions.get(s.id) === s) {
          const upTo = s.target();
          if (upTo <= s.progress) break;
          await mem.saveMetadata(PROGRESS, s.id, { upTo });
          s.progress = upTo;
        }
      } finally {
        s.writing = undefined;
      }
    })();
    s.writing.catch(err => logger.warn(`记下向量收录的进度失败 (session=${s.id}):`, err));
    return s.writing;
  }

  const full = () => maxQueueSize > 0 && queue.size >= maxQueueSize;
  function waitRoom() {
    room ??= new Promise<void>(resolve => {
      wake = () => {
        room = wake = undefined;
        resolve();
      };
    });
    return room;
  }
  signal.addEventListener('abort', () => wake?.(), { once: true });

  function saveRecord(data: Record<string, unknown>, key: string = crypto.randomUUID()): Redo {
    const saved = mem.saveMetadata(REWRITES, key, data).then(
      () => true,
      err => {
        logger.warn('记下向量重做位置失败:', err);
        return false;
      },
    );
    return { key, data, saved };
  }

  // 上次没写进的再写一次。当场接在上次后面，随后来删的等得到它
  function rerecord({ record }: { record?: Redo }) {
    if (!record) return;
    const { key, data, saved } = record;
    record.saved = saved.then(ok => ok || saveRecord(data, key).saved);
    return record.saved;
  }

  /** 交回删掉没有 */
  async function erase({ key, saved }: Redo) {
    await saved;
    try {
      await mem.deleteMetadata(REWRITES, key);
      return true;
    } catch (err) {
      logger.warn('删除向量重做记录失败:', err);
      return false;
    }
  }

  /** 去掉重做记录，交回去掉了没有。没去掉的下次启动会照它收：留在 jobs 里，清空时再去 */
  async function dropRecord(job: Job) {
    const { session, timestamp, record } = job;
    job.record = undefined;
    if (!record || (await erase(record))) return true;
    jobs.add({ session, timestamp, record });
    return false;
  }

  function detach(job: Job, key: string) {
    if (beforeEmbed.get(key) === job) beforeEmbed.delete(key);
  }

  // 平常收录的做完了，按插入重做的存下记录或做完了，这个位置才算落定。改写不算：同一位置平常收录的可能还没收成
  function settle({ session: s, timestamp, record }: Job) {
    if (record && !record.data.insert) return;
    s.pending.delete(timestamp);
    advance(s);
  }

  // 失败的与还没定稿的留下重做记录，下次启动照它补。另留一项在 jobs 里，清理时连记录一起撤掉。记录写不进时，平常收录的不算落定，
  // 照旧挡住进度；改写的挡不住，这时与停下时各再写一次。
  // 还没定稿的等定稿通知；失败的又有收录成功时再试，仍失败的是这一条自己的问题，这次运行里不再试。
  async function keep({ session: s, timestamp, record, retried }: Job) {
    const job: Job = { session: s, timestamp, record: record ?? saveRecord(redoAt(s, timestamp, true)) };
    jobs.add(job);
    const waits = s.arrived.has(timestamp);
    if (waits) s.arrived.set(timestamp, job);
    if (await (record ? rerecord(job) : job.record!.saved)) settle(job);
    if (!waits && !retried && jobs.has(job)) failed.add(job);
  }

  function owe(
    id: string,
    timestamps: Set<number> | undefined,
    before: Removal['before'],
    record = saveRecord({ sessionId: id, removed: timestamps ? [...timestamps] : 'all' }),
  ) {
    const removal: Removal = { id, timestamps, record, before };
    removals.add(removal);
    return removal;
  }

  // 记录去掉了才算删完：它还在的话下次启动照它再删，这之前不能往它盖着的位置写
  async function close(removal: Removal) {
    const erased = await erase(removal.record);
    if (erased) removals.delete(removal);
    return erased;
  }

  // 一次删除、一次存盘，交回删成没有。没删成的留着：这次运行里又有收录成功时、有要收录在它盖着的位置上的时、下次启动时再删
  async function remove(removal: Removal) {
    if (signal.aborted) return false;
    removal.work ??= (async () => {
      const { id: sessionId, timestamps, record } = removal;
      try {
        await Promise.all([record.saved, removal.before()]);
        const store = deps.store();
        if (!store.deleteByFilter) throw new Error(DELETE_UNSUPPORTED);
        await store.deleteByFilter(timestamps ? { sessionId, timestamp: [...timestamps] } : { sessionId });
        await store.save();
        return await close(removal);
      } catch (err) {
        const range = timestamps ? `${timestamps.size} 个位置` : '整个会话';
        logger.warn(`删除向量失败，留着再删 (session=${sessionId}，${range}):`, err);
        return false;
      } finally {
        removal.work = undefined;
      }
    })();
    return removal.work;
  }

  // 照上次留下的记录删之前：历史里又有了的（撤销回滚放回的，放回时没听到）不删，照插入重收。清空时不登记新的收录，它清完就漏了
  async function restore(s: Session, timestamps: Set<number>) {
    if (paused(s.id)) throw new Error('这个会话正在清空');
    const sorted = [...timestamps].sort((a, b) => a - b);
    let after = sorted[0] - 1;
    while (after < sorted[sorted.length - 1]) {
      const page = await mem.readEntries(s.id, { after, limit: PAGE_SIZE });
      if (!page.length) break;
      for (const { timestamp } of historyGroups(page, after)) {
        if (timestamps.delete(timestamp)) await insert(s, timestamp);
        after = timestamp;
      }
    }
  }

  async function index(job: Job, key: string, controller: AbortController) {
    const { session: s, timestamp, record } = job;
    const sessionId = s.id;
    let active = AbortSignal.any([signal, controller.signal]);
    let waits = false;
    let lost = false;
    let added = false;
    try {
      if (record) await record.saved;
      for (const removal of removals) {
        if (removal.id !== sessionId || removal.timestamps?.has(timestamp) === false) continue;
        if (!(await remove(removal))) throw new Error('这个位置上要删的向量还没删成');
      }
      // 重读这一组期间收到修改通知，手上的快照已失效。开始算向量之后的修改另排到这一笔后面。
      let stored: HistoryEntry[];
      do {
        if (active.aborted) return;
        job.changed = false;
        const page = await mem.readEntries(sessionId, { after: timestamp - 1, limit: 1 });
        stored = page.filter(({ message }) => message.timestamp === timestamp);
      } while (job.changed);
      waits = stored.some(({ message }) => arrived(message) && deps.indexable(message));
      const group = stored.filter(({ message }) => !arrived(message));
      if (!group.length) return;
      detach(job, key);
      const entries = [];
      for (const [groupIndex, { message }] of group.entries()) {
        if (active.aborted) return;
        if (!deps.indexable(message)) continue;
        const entry = await deps.embed(sessionId, message, active);
        if (!entry) continue;
        if (group.length > 1) entry.metadata.groupIndex = groupIndex;
        entries.push(entry);
      }
      if (active.aborted || (!entries.length && !record)) return;
      const store = deps.store();
      job.writing = true;
      if (store.deleteByFilter) {
        // 改写一旦开始删，停用就等它写完。换后端、清理和回滚仍撤销这一笔。
        if (record) active = AbortSignal.any([deps.backendSignal, controller.signal]);
        const deleted = await store.deleteByFilter({ sessionId, timestamp });
        if (record && !record.data.insert) {
          if (!deleted) {
            // 没收录过的不收。库没存进盘的（数据文件读不懂、没加载）说不准收没收录过，这里抛出，留着重做
            await store.save();
            return;
          }
          // 记录随回滚、删会话去掉了
          if (!job.record) return;
          // 删除确认了这个位置需要替换。即使切换后端、清空没清成，恢复时也必须写入，不再依赖下一次的删除条数。
          await Object.assign(record, saveRecord(redoAt(s, timestamp, true), record.key)).saved;
        }
        if (active.aborted) return;
      } else if (record) {
        logger.warn(REWRITE_UNSUPPORTED);
        return;
      }
      for (const entry of entries) {
        if (active.aborted) return;
        await store.add(entry.vec, entry.metadata);
      }
      await store.save();
      added = entries.length > 0;
    } catch (err) {
      if (!active.aborted) logger.warn(`更新向量失败 (session=${sessionId}, timestamp=${timestamp}):`, err);
      lost = true;
    } finally {
      detach(job, key);
      if (!active.aborted) {
        if (waits) s.arrived.set(timestamp, job);
        // 不支持按条件删除时不做单点重做，失败的照样越过。
        if (replace && (lost || waits)) await keep(job);
        else {
          settle(job);
          await dropRecord(job);
        }
      }
      // 又收得进了，或再试的一条做完了（没有可收的也算）。别的没有收进什么的不算：嵌入服务可能还停着
      if (added || (job.retried && !lost)) retry();
    }
  }

  function begin(job: Job, key: string) {
    const controller = new AbortController();
    job.controller = controller;
    const work = index(job, key, controller).finally(() => {
      if (indexing.get(key) === work) indexing.delete(key);
      jobs.delete(job);
      drain();
    });
    indexing.set(key, work);
    job.work = work;
  }

  function drain() {
    for (const job of queue) {
      if (signal.aborted || (concurrency > 0 && indexing.size >= concurrency)) break;
      const key = position(job.session, job.timestamp);
      if (indexing.has(key) || paused(job.session.id)) continue;
      queue.delete(job);
      begin(job, key);
    }
    if (!full()) wake?.();
  }

  // 定稿与单点重做也受队列容量约束。等空位时只保留位置，改写无需另排一项。
  async function enqueue(job: Job) {
    jobs.add(job);
    beforeEmbed.set(position(job.session, job.timestamp), job);
    if (full() || admission) {
      // 一次只让下一条等空位。批量定稿时，每腾出一个空位都叫醒整批会导致平方级开销。
      const previous = admission;
      const turn = (async () => {
        if (previous) await previous;
        while (full() && !signal.aborted && jobs.has(job)) await waitRoom();
      })();
      admission = turn;
      await turn;
      if (admission === turn) admission = undefined;
      if (signal.aborted || !jobs.has(job)) return;
    }
    queue.add(job);
    // 空闲时合并同一轮事件循环内的写入与定稿通知，避免对同一份入站正文算两次向量。
    if (indexing.size) drain();
    else if (!scheduled) {
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        drain();
      });
    }
  }

  // 没删成的都再删一次；收录失败留着的从最早一条起再试，做完接着试下一条
  function retry() {
    for (const removal of removals) void remove(removal);
    const [next] = failed;
    if (!next) return;
    failed.delete(next);
    next.retried = true;
    void enqueue(next);
  }

  const redoAt = (s: Session, timestamp: number, insert: boolean) => ({
    sessionId: s.id,
    timestamp,
    ...(insert && { insert }),
  });

  function redo(s: Session, timestamp: number, insert: boolean) {
    if (s.arrived.has(timestamp)) return;
    const pending = beforeEmbed.get(position(s, timestamp));
    if (pending) {
      pending.changed = true;
      return pending.record?.saved;
    }
    if (!replace) {
      logger.warn(REWRITE_UNSUPPORTED);
      return;
    }
    const record = saveRecord(redoAt(s, timestamp, insert));
    void enqueue({ session: s, timestamp, record });
    return record.saved;
  }

  // 顺读不会再收这个位置
  const passed = (s: Session, ts: number) => ts <= s.cursor || s.redone.has(ts);

  // 按原来的时间写进历史的，可能落在已读过的一段里
  function insert(s: Session, ts: number) {
    if (passed(s, ts)) {
      s.deleted.delete(ts);
      return redo(s, ts, true);
    }
    // 手上的页可能是插入之前读出来的
    s.version++;
    void read(s);
  }

  // 已经开始写向量的要等到保存结束。其余的立即让出并发位，即使向量化提供者尚未返回。带着重做记录的交给 onRecord，缺省当场删掉记录。
  async function discard(matches: (job: Job) => boolean, onRecord: (job: Job) => unknown = dropRecord) {
    const writes: unknown[] = [];
    let retrying = false;
    for (const job of jobs) {
      if (!matches(job)) continue;
      job.controller?.abort();
      queue.delete(job);
      failed.delete(job);
      const key = position(job.session, job.timestamp);
      detach(job, key);
      const work = job.work;
      if (job.writing) writes.push(work);
      else {
        jobs.delete(job);
        if (indexing.get(key) === work) indexing.delete(key);
      }
      if (job.record) writes.push(onRecord(job));
      if (job.retried) retrying = true;
    }
    if (retrying) retry();
    drain();
    await Promise.all(writes);
  }

  const stopped = (s: Session) => signal.aborted || sessions.get(s.id) !== s || paused(s.id);

  // 同一会话同时只读一页。读空这一页期间收到写入通知，再读一页。删除或清空会使手上的页失效。
  async function read(s: Session) {
    if (s.cursor === -Infinity || stopped(s)) return;
    if (s.reading) {
      s.again = true;
      return;
    }
    waiting.delete(s.id);
    s.reading = true;
    try {
      while (!stopped(s) && s.cursor < Number.MAX_SAFE_INTEGER) {
        if (full()) {
          await waitRoom();
          continue;
        }
        const { version, cursor: after } = s;
        const stale = () => stopped(s) || version !== s.version;
        s.again = false;
        const page = await mem.readEntries(s.id, { after, limit: PAGE_SIZE });
        if (!page.length && !s.again) break;
        positions: for (const { timestamp: ts, messages } of historyGroups(page, after)) {
          while (full() && !stale()) await waitRoom();
          if (stale()) break;
          const cut = settledBefore(messages);
          if (cut > -Infinity) {
            for (const [pending, job] of [...s.arrived]) {
              // 重读过一次、仍没定稿的已经落定（留着重做记录），只等定稿通知
              if (pending >= cut || !s.pending.has(pending) || !s.arrived.delete(pending)) continue;
              // 归档可能已去掉标记，定稿通知还在等附件描述。由收录任务重读后判定。
              await enqueue(job);
              if (stale()) break positions;
            }
          }
          s.cursor = ts;
          const final = s.finalized.delete(ts);
          const candidates = s.redone.has(ts) ? [] : messages.filter(deps.indexable);
          if (candidates.length) {
            s.pending.add(ts);
            s.order.push(ts);
            const job = { session: s, timestamp: ts };
            if (!final && candidates.some(arrived)) s.arrived.set(ts, job);
            else await enqueue(job);
          }
          advance(s);
        }
      }
    } catch (err) {
      if (!signal.aborted) logger.warn(`读取向量收录历史失败 (session=${s.id}):`, err);
    } finally {
      s.reading = false;
    }
  }

  async function load() {
    replace = typeof deps.store().deleteByFilter === 'function';
    const stored = (await mem.getMetadata(FLOOR_NAMESPACE, FLOOR_KEY))?.at;
    if (signal.aborted) return;
    if (isTimestamp(stored)) floor = stored - 1;
    else await mem.saveMetadata(FLOOR_NAMESPACE, FLOOR_KEY, { at: floor + 1 });
    // 少了哪一样都不算读全：记下的进度、报成的清空，会与没读到的那些对不上
    const [progress, redos] = await Promise.all([mem.listMetadata(PROGRESS), mem.listMetadata(REWRITES)]);
    if (signal.aborted) return;
    for (const { key, data } of progress) {
      // 不支持替换时仍按已存进度判断是否前进，游标等第一次写入通知才初始化。
      if (isTimestamp(data.upTo)) sessions.set(key, new Session(key, data.upTo, replace ? undefined : -Infinity));
    }
    loaded = true;
    if (!replace) {
      logger.warn('向量存储不支持按条件删除，不补收：停下或崩溃时排着的消息不进向量库，实时收录照常');
      return;
    }
    for (const id of sessions.keys()) waiting.add(id);
    const listed = deps.listSessions();
    if (listed) for (const id of listed) waiting.add(id);
    else logger.info('会话管理不在：只补收记过收录进度的会话，向量记忆停着时才出现的新会话不补收');
    for (const { key, data } of redos) {
      const { sessionId, timestamp, removed } = data;
      if (typeof sessionId !== 'string') continue;
      const record = { key, data, saved: Promise.resolve(true) };
      if (isTimestamp(timestamp)) {
        const s = session(sessionId);
        if (data.insert) s.redone.add(timestamp);
        void enqueue({ session: s, timestamp, record });
      } else if (removed === 'all') {
        // 删会话没做完的接着做：先去掉它的进度、再删向量，同一个 id 又建起来的从头收。进度只在这时去一次，之后记下的是重收的
        const s = sessions.get(sessionId);
        if (s) s.progress = s.cursor = s.start = floor;
        const dropped = mem.deleteMetadata(PROGRESS, sessionId);
        void remove(owe(sessionId, undefined, () => dropped, record));
      } else if (Array.isArray(removed)) {
        const timestamps = new Set<number>(removed);
        void remove(owe(sessionId, timestamps, () => restore(session(sessionId), timestamps), record));
      }
    }
  }
  const ready = load().catch(err => {
    logger.warn('读向量收录进度或改写位置失败:', err);
  });

  const onPosition =
    (handle: (s: Session, ts: number) => unknown, create = false) =>
    async (id: string, ts: number | undefined): Promise<void> => {
      await ready;
      if (signal.aborted || !isTimestamp(ts)) return;
      const s = create || (replace && !loaded) ? session(id, replace ? undefined : ts) : sessions.get(id);
      if (!s) return;
      // 游标之后恢复顺读即可。按原时间补记的位置可能在游标及以前，等清理结果确定再判。
      const held = paused(id)?.held;
      if (!held || ts > s.cursor) {
        await handle(s, ts);
        return;
      }
      held.push(() => {
        if (sessions.get(id) === s) void handle(s, ts);
      });
    };

  function reset(s: Session) {
    s.version++;
    s.arrived.clear();
    s.finalized.clear();
    s.pending.clear();
    s.order.length = s.head = 0;
  }

  /** 中止在途的收录、进度推到历史末尾之后叫 wipe 删向量。重做记录等它删完、存下才去掉；没清成的都留着再试 */
  async function clear<T>(id: string | undefined, withHistory: boolean, wipe: () => Promise<T>) {
    if (!loaded) await ready;
    if (!loaded) throw new Error('读不出收录进度或重做记录，重启之后再清');
    const undone: Job[] = [];
    const inScope = (job: Job) => id === undefined || job.session.id === id;
    // 正在删的可能还要登记放回的几条（见 restore）：等它做完，一并撤掉
    const removing = Promise.all(Array.from(removals, ({ work }) => work));
    const writes = removing.then(() => discard(inScope, job => undone.push(job)));
    const ends = new Map<Session, number | undefined>();
    async function takeEnd(key: string) {
      const s = session(key);
      ends.set(s, (await mem.getFullHistory(key, 1))[0]?.timestamp);
    }
    try {
      if (id === undefined) {
        // 已知会话立即取末尾，枚举只补其余会话，两边互不等待。
        const known = new Set([...sessions.keys(), ...waiting]);
        await Promise.all([
          ...Array.from(known, takeEnd),
          mem.listSessions().then(ids => Promise.all(ids.filter(key => !known.has(key)).map(takeEnd))),
        ]);
      } else if (!withHistory || sessions.has(id) || waiting.has(id)) {
        // 删会话先撤销进度，随后的历史与向量清理不能为它重新建档。
        await takeEnd(id);
      }
      await writes;
      for (const [s, last] of ends) {
        if (isTimestamp(last)) s.cursor = Math.max(last, s.cursor);
        reset(s);
        await advance(s);
        // 停用后进度停在清空之前，重启会把清掉的收回来，照没清成报
        if (s.progress < s.target()) signal.throwIfAborted();
      }
      const wiped = await wipe();
      const removed = [...removals].filter(removal => id === undefined || removal.id === id);
      const dropped = await Promise.all([...undone.splice(0).map(dropRecord), ...removed.map(close)]);
      if (dropped.includes(false)) throw new Error('重做记录去不掉，下次启动会照它把清掉的收回来');
      return wiped;
    } finally {
      await writes;
      await Promise.all(undone.map(keep));
    }
  }

  return {
    async start() {
      await ready;
      for (const id of waiting) {
        if (signal.aborted) return;
        await read(session(id));
      }
    },
    written: onPosition((s, ts) => {
      if (ts > s.cursor) void read(s);
      else if (ts <= s.start || s.deleted.delete(ts)) return redo(s, ts, true);
    }, true),
    finalized: onPosition((s, ts) => {
      const job = s.arrived.get(ts);
      if (job) {
        s.arrived.delete(ts);
        if (!paused(s.id)) void enqueue(job);
      } else if (passed(s, ts)) return redo(s, ts, false);
      else s.finalized.add(ts);
    }),
    rewritten: onPosition((s, ts) => {
      if (passed(s, ts)) return redo(s, ts, false);
    }),
    // 没见过的会话不必登记：第一次写入时从首次启用的时刻读起，读得到它
    inserted: onPosition(insert),
    /** 历史里删掉了这些位置：撤掉它们的收录，删掉向量。不排队等并发空位 */
    async deleted(id: string, timestamps: number[]) {
      await ready;
      if (signal.aborted) return;
      if (!replace) logger.warn(`${DELETE_UNSUPPORTED}，回滚掉的消息的向量留着`);
      const s = replace ? session(id) : sessions.get(id);
      if (!s) return;
      s.version++;
      const removed = new Set(timestamps);
      for (const ts of removed) {
        if (s.start < ts && ts <= s.cursor) s.deleted.add(ts);
        s.redone.delete(ts);
        s.finalized.delete(ts);
        s.arrived.delete(ts);
        s.pending.delete(ts);
      }
      advance(s);
      const cancelled = discard(job => job.session === s && removed.has(job.timestamp));
      if (replace) await remove(owe(id, removed, () => cancelled));
    },
    /** 这个位置上的向量要删、还没删成 */
    removing(id: unknown, timestamp: unknown) {
      return Array.from(removals).some(
        removal => removal.id === id && removal.timestamps?.has(timestamp as number) !== false,
      );
    },
    // 向量由随后的清空删，清成了去掉这里留的记录（见 clear）；没清成、没清就停下的照它再删
    async forget(id: string) {
      await ready;
      waiting.delete(id);
      const s = sessions.get(id);
      sessions.delete(id);
      const cancelled = discard(job => job.session === s);
      const removal = replace && !signal.aborted ? owe(id, undefined, () => cancelled) : undefined;
      await Promise.allSettled([s?.writing, cancelled, removal?.record.saved]);
      if (!signal.aborted) await mem.deleteMetadata(PROGRESS, id);
    },
    async historyCleared(id?: string) {
      await ready;
      for (const s of sessions.values()) {
        if (id !== undefined && s.id !== id) continue;
        // 只有清历史才改变哪些位置允许按插入重收。
        s.start = s.cursor;
        s.deleted.clear();
        reset(s);
      }
    },
    // 清向量与清历史可能在同一次调用里进行，直到两者都结束才重新读取。
    pause(id: string | undefined, withHistory: boolean) {
      const held: (() => void)[] | undefined = withHistory ? [] : undefined;
      const scope = { id, held };
      pauses.add(scope);
      return () => {
        pauses.delete(scope);
        if (signal.aborted) return;
        if (held) for (const run of held) run();
        drain();
        for (const s of sessions.values()) {
          if (id === undefined || s.id === id) void read(s);
        }
      };
    },
    clear<T>(id: string | undefined, withHistory: boolean, wipe: () => Promise<T>) {
      const work = clear(id, withHistory, wipe);
      clearing = Promise.allSettled([clearing, work]);
      return work;
    },
    async stop() {
      const undone = [...jobs];
      const writes = undone.map(job => (job.writing || deps.signal.aborted) && job.work);
      const removing = Array.from(removals, ({ work }) => work);
      // 进度写不进的已记过 warn，别的照样等完
      await Promise.allSettled([clearing, ...writes, ...removing, ...Array.from(sessions.values(), s => s.writing)]);
      await Promise.all([...undone, ...removals].map(rerecord));
    },
  };
}
