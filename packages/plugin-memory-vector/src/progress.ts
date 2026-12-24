// 收录以历史为准：让向量库里一个位置（会话加时间戳）与历史里这一处现在的样子一样，做几次都一样。每个会话在记忆元数据里只有一份文档，
// 写着读到了哪里与还没对过的位置（待办），一次写下。没做完就停下、崩溃、失败的都还在文档里，下次照它再对，不另记做到了哪一步。
import type { HistoryEntry, MemoryService } from '@aalis/api-memory';
import type { VectorStoreService } from '@aalis/api-vectorstore';
import type { Logger } from '@aalis/core';
import { type Message, WellKnownMetadataKeys } from '@aalis/schema-message';

const DOCS = 'memory-vector-progress';
const FLOOR_NAMESPACE = 'memory-vector';
const FLOOR_KEY = 'progress-floor';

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

/** 一条消息该有的那一条向量：它的元数据，与怎样算出向量 */
interface Entry {
  metadata: Record<string, unknown>;
  embed(signal: AbortSignal): Promise<number[]>;
}

interface ProgressDeps {
  memory: MemoryService;
  store(): VectorStoreService;
  listSessions(): string[] | undefined;
  indexable(message: Message): boolean;
  /** 没有可收的正文时没有 */
  entry(sessionId: string, message: Message): Entry | undefined;
  concurrency: number;
  maxQueueSize: number;
  logger: Logger;
  /** 插件停用 */
  signal: AbortSignal;
  /** 换了记忆后端 */
  backendSignal: AbortSignal;
  /** 正在改向量库的，各家后端的都在里面：向量库是同一个 */
  changing: Set<Promise<unknown>>;
  /** 同一家后端先前那一份，换走又换回来时有：读进度之前等它停完，免得两份各写各的；首次启用的时刻还没记下的，照它的起算 */
  previous?: { stopped: Promise<unknown>; floor: number };
}

/**
 * 一个还没对过的位置要做什么。add：历史里有就要有一份；swap：改写了，库里原有的才换（清空过的、本来就不收的不收）；drop：通知说从历史里删掉了，
 * 历史里没有就删掉库里的。历史里没有、又不是 drop 的，库里的留着：只清消息历史时向量是有意留着的
 */
type Kind = 'add' | 'swap' | 'drop';

interface Job {
  s: Session;
  ts: number;
  kind: Kind;
  /** 顺读排进来、还没做过一次的：文档里的 upTo 停在它前面，不另列 */
  tail?: boolean;
  /** 等定稿通知，这次运行里不做 */
  waits?: boolean;
  /** 失败之后又试过一次，这次运行里不再试 */
  retried?: boolean;
  /** 做着的时候这一处又变了 */
  changed?: boolean;
  /** 在做的这一次：放得掉的有 controller，已经在改向量库的没有 */
  work?: Promise<void>;
  controller?: AbortController;
}

interface Session {
  id: string;
  /** 顺读到了哪里 */
  cursor: number;
  /** 还没对过的位置 */
  open: Map<number, Job>;
  /** 会话删了、它的向量还没删：先全删掉，再从首次启用的时刻读起 */
  wipe?: boolean;
  purging?: Promise<void>;
  reading?: boolean;
  again?: boolean;
  /** 历史没读出来，又有收录成功时再读一次；再读过的是 false */
  unread?: boolean;
  /** 盘上的那一份；写报错之后说不准，是空串，与哪一份都不同 */
  saved?: string;
  next?: Promise<boolean>;
  last?: Promise<boolean>;
}

/** 在做的一次清空：管哪个会话，undefined 是全部；历史是不是一起清 */
interface Hold {
  id?: string;
  withHistory: boolean;
  /** 叫清之后听到写进了历史的各处，按会话：这一次不清它们 */
  later: Map<string, Set<number>>;
}

export const arrived = (m: Message) => m.metadata?.[WellKnownMetadataKeys.Arrived] === true;
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
/** 比两组向量的元数据是不是一样用的，不论次序 */
const fingerprint = (metadata: Record<string, unknown>[]) =>
  JSON.stringify(metadata.map(m => JSON.stringify(m)).sort());

export function createProgress(deps: ProgressDeps) {
  const { memory: mem, logger, concurrency, maxQueueSize, changing } = deps;
  const signal = AbortSignal.any([deps.signal, deps.backendSignal]);
  const sessions = new Map<string, Session>();
  const queue = new Set<Job>();
  const running = new Set<Promise<void>>();
  /** 失败过一次的，这次运行里又有收录成功时一条条再试 */
  const failed = new Set<Job>();
  /** 在做的清空，与换后端时等前一家的那一段。管到的会话，放开之前收录不动向量库 */
  const holds = new Set<Hold>();
  /** 听到了删除的会话：历史也正要清，同样不收、不删。随后那一次清空开始时接过去，由它放开 */
  const doomed = new Set<string>();
  const startedAt = Date.now();
  /** 没有文档的会话从这里往后读：首次启用的时刻之前 */
  let floor = deps.previous?.floor ?? startedAt - 1;

  function session(id: string) {
    let s = sessions.get(id);
    if (!s) {
      s = { id, cursor: floor, open: new Map() };
      sessions.set(id, s);
    }
    return s;
  }
  const covers = (hold: Hold, id: string) => hold.id === undefined || hold.id === id;
  const held = ({ id }: Session) => doomed.has(id) || Array.from(holds).some(hold => covers(hold, id));

  /** 改向量库都经这里：清空、停下与换过去的下一家等它们落定。开始之前由调用处看过还该不该改 */
  function change<T>(work: () => Promise<T>): Promise<T> {
    const done = work();
    changing.add(done);
    const settle = () => changing.delete(done);
    done.then(settle, settle);
    return done;
  }

  /** 等 work 做完。until 中止（缺省是停下或换走）时不再等：这家后端可能一直不应答 */
  function whileOn<T>(work: T | Promise<T>, until = signal) {
    return new Promise<T | undefined>((resolve, reject) => {
      const end = () => resolve(undefined);
      until.addEventListener('abort', end, { once: true });
      if (until.aborted) end();
      Promise.resolve(work)
        .then(resolve, reject)
        .finally(() => until.removeEventListener('abort', end));
    });
  }

  // ===== 文档 =====

  /** 这个会话此刻要记下的，与没记过一样时没有 */
  function snapshot(s: Session): Record<string, unknown> | undefined {
    if (s.wipe) return { wipe: true };
    let upTo = s.cursor;
    const left: Record<Kind, number[]> = { add: [], swap: [], drop: [] };
    for (const { ts, kind, tail } of s.open.values()) {
      if (tail) upTo = Math.min(upTo, ts - 1);
      else left[kind].push(ts);
    }
    const lists = Object.entries(left).filter(([, list]) => list.length);
    if (upTo > floor || lists.length) return { upTo, ...Object.fromEntries(lists) };
  }

  /** 把这个会话此刻的样子存下，交回存下了没有。同一拍里的几处变化合成一笔，同时至多一笔在写，等着时又变了的一起写 */
  function save(s: Session): Promise<boolean> {
    s.next ??= (async () => {
      const { last } = s;
      await turn();
      await last;
      s.last = s.next;
      s.next = undefined;
      const data = snapshot(s);
      const json = JSON.stringify(data);
      try {
        if (json === s.saved) return true;
        if (data) await mem.saveMetadata(DOCS, s.id, data);
        else await mem.deleteMetadata(DOCS, s.id);
        s.saved = json;
        return true;
      } catch (err) {
        s.saved = '';
        logger.warn(`记下向量收录的进度失败 (session=${s.id}):`, err);
        return false;
      } finally {
        discard(s);
      }
    })();
    return s.next;
  }
  /** 与新建的一样的会话（删完的）不再记着，再有它的通知时另建一份。还有在做的事的留着：两份各写各的，旧的会盖住新的 */
  function discard(s: Session) {
    const fresh = s.cursor === floor && !s.open.size && s.saved === undefined && s.unread === undefined;
    if (fresh && !s.reading && !s.next && !held(s)) sessions.delete(s.id);
  }

  let loading: Promise<boolean> | undefined;
  let ready = false;
  /** 没读出文档时听到的，读出来之后照听到的先后做 */
  const missed: (() => unknown)[] = [];
  /** 读出各会话的文档，接着做没做完的。读不出时交回 false，下次有通知时再读 */
  function load(): Promise<boolean> {
    loading ??= (async () => {
      try {
        await deps.previous?.stopped;
        const stored = (await mem.getMetadata(FLOOR_NAMESPACE, FLOOR_KEY))?.at;
        if (isTimestamp(stored)) floor = stored - 1;
        else await mem.saveMetadata(FLOOR_NAMESPACE, FLOOR_KEY, { at: floor + 1 });
        const docs = await mem.listMetadata(DOCS);
        for (const { key, data } of docs) {
          const s = session(key);
          s.saved = JSON.stringify(data);
          s.wipe = data.wipe === true;
          if (isTimestamp(data.upTo)) s.cursor = data.upTo;
          for (const kind of ['add', 'swap', 'drop'] as const)
            if (Array.isArray(data[kind])) for (const ts of data[kind].filter(isTimestamp)) touch(s, ts, kind);
        }
      } catch (err) {
        if (!signal.aborted) logger.warn('读向量收录进度失败，下次有通知时再读:', err);
        loading = undefined;
        return false;
      }
      if (signal.aborted) return false;
      const listed = deps.listSessions();
      if (listed) for (const id of listed) session(id);
      else logger.info('会话管理不在：只补收记过收录进度的会话，向量记忆停着时才出现的新会话不补收');
      void begin([...sessions.values()]);
      ready = true;
      for (const handle of missed.splice(0)) void handle();
      return true;
    })();
    return loading;
  }
  /** 先做各会话文档里留着的，再一个个会话往后读 */
  async function begin(all: Session[]) {
    for (const s of all) {
      void sweep(s);
      for (const job of s.open.values()) if (job.kind !== 'drop') enqueue(job);
    }
    // 等着轮到时可能已不再记着，或又建了同名的一份
    for (const { id } of all) await read(session(id));
  }

  // ===== 排队 =====

  const full = () => maxQueueSize > 0 && queue.size >= maxQueueSize;
  let room: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  function waitRoom() {
    room ??= new Promise<void>(resolve => {
      wake = () => {
        room = wake = undefined;
        resolve();
      };
    });
    return room;
  }

  /** 这一处要对：没有的建一项，有的改成这样、重新算次数，正做着的做完不划掉。排不排队由调用处定 */
  function touch(s: Session, ts: number, kind: Kind) {
    let job = s.open.get(ts);
    if (!job) {
      job = { s, ts, kind };
      s.open.set(ts, job);
    }
    job.kind = kind;
    job.tail = job.waits = job.retried = false;
    if (job.work) job.changed = true;
    queue.delete(job);
    failed.delete(job);
    return job;
  }

  function enqueue(job: Job) {
    failed.delete(job);
    if (job.work) job.changed = true;
    else {
      queue.add(job);
      pump();
    }
  }

  function pump() {
    for (const job of queue) {
      if (signal.aborted || (concurrency > 0 && running.size >= concurrency)) break;
      if (held(job.s)) continue;
      queue.delete(job);
      const controller = new AbortController();
      job.controller = controller;
      const work: Promise<void> = reconcile(job, controller.signal).finally(() => {
        running.delete(work);
        finished(job, work);
        pump();
      });
      job.work = work;
      running.add(work);
    }
    if (!full()) wake?.();
  }

  /** 还在名单上、要收的。写着时可能已被划掉，或改成待删 */
  const wanted = (job: Job) => job.kind !== 'drop' && job.s.open.get(job.ts) === job;

  function finished(job: Job, work: Promise<void>) {
    if (job.work !== work) return;
    job.work = job.controller = undefined;
    if (job.changed && wanted(job)) enqueue(job);
    job.changed = false;
  }

  /** 对过了，或不用再对 */
  function close(job: Job) {
    job.s.open.delete(job.ts);
    queue.delete(job);
    failed.delete(job);
  }

  /** 放掉在做的这一次。还没动向量库的当场放掉、让出并发位；已经在动的交回它，等它做完 */
  function cancel(job: Job) {
    if (!job.controller) return job.work;
    job.controller.abort();
    running.delete(job.work!);
    job.work = job.controller = undefined;
    job.changed = false;
    if (job.retried) recovered();
    pump();
  }

  /** 又收得进了：没删成的都再删，没读出的历史再读一次，失败过的从最早一条起再试，成了接着试下一条 */
  function recovered() {
    if (signal.aborted) return;
    for (const s of sessions.values()) {
      if (s.wipe) void purge(s);
      else void sweep(s);
      if (s.unread) {
        s.unread = false;
        void read(s);
      }
    }
    const [next] = failed;
    if (!next) return;
    next.retried = true;
    enqueue(next);
  }

  // ===== 对账 =====

  async function reconcile(job: Job, cancelled: AbortSignal) {
    const { s, ts } = job;
    const sessionId = s.id;
    const active = AbortSignal.any([signal, cancelled]);
    try {
      const store = deps.store();
      let rows: Record<string, unknown>[] = [];
      let entries: { vec: number[]; metadata: Record<string, unknown> }[] = [];
      let settled = false;
      do {
        job.changed = false;
        const page = await mem.readEntries(sessionId, { after: ts - 1, limit: 1 });
        if (active.aborted) return;
        // 读着时又变了：手上的是旧页，等不等定稿也不照它定
        if (job.changed) continue;
        const stored = page.map(({ message }) => message).filter(m => m.timestamp === ts);
        // 启动之前就记下、仍没定稿的多半不会再有定稿通知，按记下的样子收；真来了再换
        const waiting = (m: Message) => arrived(m) && (job.waits || ts > startedAt);
        const final = stored.filter(m => !waiting(m));
        job.waits ||= stored.some(m => waiting(m) && deps.indexable(m));
        if (!final.length) return leave(job);
        rows = await store.list({ sessionId, timestamp: ts });
        if (active.aborted) return;
        if (job.changed) continue;
        const due: Entry[] = [];
        for (const [groupIndex, message] of final.entries()) {
          const entry = deps.indexable(message) && deps.entry(sessionId, message);
          if (!entry) continue;
          if (final.length > 1) entry.metadata.groupIndex = groupIndex;
          due.push(entry);
        }
        settled = (job.kind === 'swap' && !rows.length) || fingerprint(rows) === fingerprint(due.map(d => d.metadata));
        if (settled) break;
        entries = [];
        for (const { metadata, embed } of due) {
          entries.push({ metadata, vec: await embed(active) });
          if (active.aborted) return;
        }
      } while (job.changed);
      // 旧向量删掉之前先记下这一处要有一份：删掉之后、写进之前停在哪里，下次都补得上
      if (!settled && rows.length) {
        job.kind = 'add';
        if (!(await save(s))) throw new Error('记不下这一处，原有的向量先不动');
        if (active.aborted) return;
      }
      job.controller = undefined;
      await change(async () => {
        if (!settled) {
          if (rows.length) await store.deleteByFilter({ sessionId, timestamp: ts });
          for (const { vec, metadata } of entries) {
            deps.backendSignal.throwIfAborted();
            await store.add(vec, metadata);
          }
        }
        // 库里此刻的都存下了才算
        await store.save();
      });
      leave(job, entries.length > 0);
    } catch (err) {
      if (active.aborted) return;
      logger.warn(`更新向量失败 (session=${sessionId}, timestamp=${ts}):`, err);
      job.tail = false;
      if (!job.retried && wanted(job)) failed.add(job);
      void save(s);
    }
  }

  /** 这一次对完了：等定稿的留着，别的从文档里去掉。写进了向量（added）就是又收得进了 */
  function leave(job: Job, added = false) {
    const { retried } = job;
    job.tail = false;
    if (!job.waits && !job.changed) close(job);
    void save(job.s);
    if (added || retried) recovered();
  }

  /**
   * 通知说删掉了的几处一次删掉、存一次盘。照历史分：又有了的（撤销回滚放回的）照插入收。没删成的留着，又有收录成功时、下次启动时再删
   */
  async function sweep(s: Session) {
    const gone = new Map<number, Job>();
    for (const job of s.open.values()) if (job.kind === 'drop' && !job.work) gone.set(job.ts, job);
    if (!gone.size || signal.aborted || held(s)) return;
    const taken = [...gone.values()];
    const work = (async () => {
      try {
        const store = deps.store();
        const sorted = [...gone.keys()].sort((a, b) => a - b);
        for (let i = 0; i < sorted.length; ) {
          const page = await mem.readEntries(s.id, { after: sorted[i] - 1, limit: PAGE_SIZE });
          const there = new Set(page.map(({ message }) => message.timestamp));
          const last = page.at(-1)?.message.timestamp ?? Number.POSITIVE_INFINITY;
          for (; i < sorted.length && sorted[i] <= last; i++) {
            const job = gone.get(sorted[i])!;
            if (!there.has(job.ts)) continue;
            gone.delete(job.ts);
            // 读着时又有通知的照通知的做：手上的可能是旧页
            if (!job.changed) job.kind = 'add';
            job.changed = true;
          }
        }
        if (signal.aborted) return;
        // 看着历史时清空、删会话已把它们划掉的不再删：那几个位置上可能又有了新的
        for (const [ts, job] of gone) if (s.open.get(ts) !== job) gone.delete(ts);
        if (gone.size) {
          await change(async () => {
            await store.deleteByFilter({ sessionId: s.id, timestamp: [...gone.keys()] });
            await store.save();
          });
        }
        for (const job of gone.values()) if (!job.changed) close(job);
        await save(s);
      } catch (err) {
        if (!signal.aborted) logger.warn(`删除向量失败，留着再删 (session=${s.id}，${gone.size} 个位置):`, err);
      }
    })().finally(() => {
      for (const job of taken) finished(job, work);
    });
    for (const job of taken) job.work = work;
    return work;
  }

  /** 会话删了：它的向量全删掉，再从首次启用的时刻读起（同一个 id 又建起来的） */
  function purge(s: Session) {
    if (held(s)) return;
    s.purging ??= (async () => {
      try {
        await Promise.allSettled([...changing]);
        // 没记下就不删：历史里的还在时，下次不知道要重收。存着时来了清空的，由它删
        if (!(await save(s)) || signal.aborted || held(s)) return;
        const store = deps.store();
        await change(async () => {
          await store.deleteByFilter({ sessionId: s.id });
          await store.save();
        });
        s.wipe = false;
        s.cursor = floor;
        void save(s);
        void read(s);
      } catch (err) {
        if (!signal.aborted) logger.warn(`删除向量失败，留着再删 (session=${s.id}，整个会话):`, err);
      } finally {
        s.purging = undefined;
      }
    })();
    return s.purging;
  }

  // ===== 顺读 =====

  const stopped = (s: Session) => signal.aborted || !!s.wipe;

  /** 从 cursor 往后读到空，读到的排进队里。同一会话同时只读一页，读着时又有写入的再读一遍 */
  async function read(s: Session) {
    if (s.wipe) return purge(s);
    if (s.reading) {
      s.again = true;
      return;
    }
    s.reading = true;
    let retry = false;
    try {
      while (!stopped(s) && s.cursor < Number.MAX_SAFE_INTEGER) {
        if (full()) {
          await waitRoom();
          continue;
        }
        const after = s.cursor;
        s.again = false;
        const page = await mem.readEntries(s.id, { after, limit: PAGE_SIZE });
        if (!page.length && !s.again) break;
        let at = after;
        for (const { timestamp: ts, messages } of historyGroups(page, after)) {
          while (full() && !stopped(s)) await waitRoom();
          // 清空向量把 cursor 推到了末尾：手上的页作废
          if (stopped(s) || s.cursor !== at) break;
          s.cursor = at = ts;
          if (messages.some(deps.indexable) && !s.open.has(ts)) {
            const job = touch(s, ts, 'add');
            job.tail = true;
            enqueue(job);
          }
        }
        void save(s);
      }
      s.unread = undefined;
    } catch (err) {
      s.unread ??= true;
      retry = !!s.again;
      if (!signal.aborted) logger.warn(`读取向量收录历史失败 (session=${s.id}):`, err);
    }
    s.reading = false;
    // 读着时又要求读的，这一次没读成也要再读
    if (retry) return read(s);
    discard(s);
  }

  // ===== 通知 =====

  /**
   * durable：记下了才算处理完。别的在读出文档之前只留着就交回：等它的存档接着往下写，不等整份进度。
   * adds：说的是写进了历史的一处，在做的清空当场记下
   */
  const on =
    <A extends unknown[]>({ durable = false, adds = false }, handle: (s: Session, ...args: A) => unknown) =>
    async (id: string, ...args: A): Promise<void> => {
      const [ts] = args;
      if (adds && isTimestamp(ts))
        for (const { later } of holds) later.set(id, (later.get(id) ?? new Set<number>()).add(ts));
      const run = () => {
        const s = session(id);
        // 旧向量删掉之后从头读历史，这时的通知说的都读得到
        return s.wipe ? void purge(s) : handle(s, ...args);
      };
      if (ready) {
        if (!signal.aborted) await whileOn(run());
        return;
      }
      const done = new Promise<unknown>(resolve => missed.push(() => resolve(run())));
      const loaded = load();
      if (durable) await whileOn(loaded.then(ok => ok && done));
    };

  /**
   * 历史里这一处变了。已经在名单上的再对一遍；刚写在末尾、还没读到的顺读会读到；读过又对完了的，刚写进来的（add）要有一份，改写了的
   * （swap）库里原有才换：清空过的不因为改写收回来
   */
  function changed(s: Session, ts: unknown, kind: 'add' | 'swap') {
    if (!isTimestamp(ts)) return;
    const job = s.open.get(ts);
    if (job?.kind === 'drop') return sweep(s);
    if (job?.kind === 'add') {
      job.retried = false;
      return enqueue(job);
    }
    if (ts > s.cursor) {
      if (kind === 'add') return void read(s);
      // 本来就该收。不等顺读：它手上那一页可能是这一条补进来之前读的，用完就越过去了
      kind = 'add';
    }
    enqueue(touch(s, ts, kind));
    return save(s);
  }

  /**
   * 清到叫清的那一刻为止，按听到的先后分，不看时间戳：名单上的除了之后听到的全部划掉，顺读从历史此刻的末尾往后。末尾里有之后说的也不要紧，
   * 它们单独列着；写进了历史、这时还没听到的，通知来时照刚写进来的列上
   */
  async function clear<T>(hold: Hold, wipe: () => Promise<T>) {
    // 在算的放掉、排回队里，没清成时接着做
    const inScope = Array.from(sessions.values()).filter(s => covers(hold, s.id));
    for (const job of inScope.flatMap(s => [...s.open.values()])) {
      if (!job.controller) continue;
      queue.add(job);
      cancel(job);
    }
    const ends = new Map<string, number | undefined>();
    const locate = async () => {
      if (!(await load())) throw new Error('读不出收录进度，向量没动');
      const ids = hold.id === undefined ? [...(await mem.listSessions()), ...sessions.keys()] : [hold.id];
      const tail = async (id: string) => ends.set(id, (await mem.getFullHistory(id, 1))[0]?.timestamp);
      await Promise.all(Array.from(new Set(ids), tail));
      await Promise.allSettled([...changing]);
    };
    await whileOn(locate());
    signal.throwIfAborted();
    const wiped = await change(wipe);
    for (const [id, end = floor] of ends) {
      const s = session(id);
      const later = hold.later.get(id) ?? new Set<number>();
      for (const job of [...s.open.values()]) {
        if (later.has(job.ts)) job.tail = false;
        else close(job);
      }
      // 叠着的另一次清空可能已推得更后
      s.cursor = Math.max(s.cursor, end);
      // 删会话的清空：历史随后也清掉，它的文档不留
      if (s.wipe && hold.withHistory) s.cursor = floor;
      s.wipe = false;
      for (const ts of later) if (!s.open.has(ts)) enqueue(touch(s, ts, 'add'));
      // 叠着的、先叫的那几次听到过这些，这一次清掉了：它们清成时不再补回来
      for (const other of holds)
        for (const ts of other.later.get(id) ?? []) if (!later.has(ts)) other.later.get(id)!.delete(ts);
    }
    const saves = Array.from(ends.keys(), id => save(session(id)));
    const saved = await whileOn(Promise.all(saves), deps.backendSignal);
    deps.backendSignal.throwIfAborted();
    if (saved?.includes(false)) throw new Error('记不下清到了哪里，下次启动可能把清掉的收回来');
    return wiped;
  }

  /** 叫停一个会话或全部会话的收录；clear 清空它们的向量，release 之后接着收 */
  function hold(id: string | undefined, withHistory: boolean) {
    const held: Hold = { id, withHistory, later: new Map() };
    holds.add(held);
    if (withHistory && id !== undefined) doomed.delete(id);
    return {
      /** wipe 删向量并存盘。记下清到了哪里才算成，没成时抛出原因 */
      clear: <T>(wipe: () => Promise<T>) => clear(held, wipe),
      release() {
        holds.delete(held);
        pump();
        for (const s of sessions.values()) {
          if (!covers(held, s.id)) continue;
          void sweep(s);
          void read(s);
        }
      },
    };
  }
  // 换过来时前一家手上还有几笔没落定：等它们落定再动向量库，别的都不等
  if (changing.size) void Promise.allSettled([...changing]).then(hold(undefined, false).release);

  return {
    load,
    get floor() {
      return floor;
    },
    hold,
    /** 存档写下了一条；final 为假的还要等定稿通知 */
    written: on({ adds: true }, (s, ts: unknown, final: boolean) => {
      if (final || !isTimestamp(ts)) return changed(s, ts, 'add');
      const job = touch(s, ts, 'add');
      job.waits = true;
      return ts > s.cursor ? void read(s) : save(s);
    }),
    finalized: on({}, (s, ts: unknown) => {
      const job = s.open.get(ts as number);
      if (job) job.waits = false;
      return changed(s, ts, 'swap');
    }),
    // 已在名单上的也等存下：那一笔可能还没写完
    rewritten: on({}, (s, ts: unknown) => Promise.all([changed(s, ts, 'swap'), save(s)])),
    /** 消息按它原来的时间写进了历史 */
    inserted: on({ durable: true, adds: true }, (s, ts: unknown) => {
      if (!isTimestamp(ts)) return;
      enqueue(touch(s, ts, 'add'));
      return save(s);
    }),
    /** 历史里删掉了这些位置：不排队，向量一次删掉 */
    deleted: on({ durable: true }, async (s, timestamps: number[]) => {
      const writing = timestamps.filter(isTimestamp).map(ts => {
        const old = s.open.get(ts);
        const work = old && cancel(old);
        touch(s, ts, 'drop');
        return work;
      });
      // 先记下：等在写的那几条、读历史都可能卡住或失败
      await save(s);
      await Promise.all(writing);
      await sweep(s);
    }),
    /** 会话删了：向量由随后的清空删；没清成、没清就停下的，下次有它的通知或启动时删 */
    forget(id: string) {
      // 听到的当场就挡住，不等进度读出来
      doomed.add(id);
      return on({ durable: true }, s => {
        const jobs = [...s.open.values()];
        // 先划掉再放掉：放掉再试的那条会接着试下一条失败的，不能是这个会话的
        for (const job of jobs) close(job);
        for (const job of jobs) cancel(job);
        s.wipe = true;
        // 进度读出来才照做的，它的清空可能已经过去：没挡着就当场删
        void purge(s);
        return save(s);
      })(id);
    },
    /** 这个位置上的向量要删、还没删成 */
    removing(id: unknown, timestamp: unknown) {
      const s = sessions.get(id as string);
      return !!s?.wipe || s?.open.get(timestamp as number)?.kind === 'drop';
    },
    /** 等已经在改向量库的做完，再把各会话的文档存下。插件停用时在算向量的也等它们退出。先前那一份没停完的，也等它 */
    async stop() {
      await Promise.allSettled([deps.previous?.stopped, ...changing, ...(deps.signal.aborted ? running : [])]);
      await Promise.all(Array.from(sessions.values(), save));
    },
  };
}
