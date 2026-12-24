import { afterEach, describe, expect, it, vi } from 'vitest';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import type {} from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type VectorStoreService, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import { type Message, WellKnownKinds, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 向量记忆停下时放掉排着的、中止在途的；下一次启动（停用之后再启用，或崩溃之后重启）从记下的进度起补收。
// 进度按会话各记一个（记忆元数据的 memory-vector-progress，键是会话 id）：这个会话里时间戳不超过它、该收录的都已落定。
// 记忆、向量库与向量化都是内存里的替身，存档由用例直接发它会发的事件；按时间读一页最多 2 条，翻页也走到。
// ════════════════════════════════════════════════════════════

const S = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';
/** 用例里的消息都在首次启用的时刻之后 */
const BASE = Date.now() + 3_600_000;
const PROGRESS = 'memory-vector-progress';
const FLOOR = 'memory-vector\nprogress-floor';

type Rec = Message & { timestamp: number };

const said = (timestamp: number, content: string, metadata: Record<string, unknown> = {}): Rec => ({
  role: 'user',
  content,
  timestamp,
  metadata: { [WellKnownMetadataKeys.UserId]: '30001', [WellKnownMetadataKeys.Platform]: 'onebot', ...metadata },
});
const replied = (timestamp: number, content: string, extra: Partial<Message> = {}): Rec => ({
  role: 'assistant',
  content,
  timestamp,
  ...extra,
});

/** 记忆：会话历史与元数据。读页可闸住；进度的写可闸住，并记下同时在写的笔数 */
function fakeMemory() {
  const history = new Map<string, Rec[]>();
  const meta = new Map<string, Record<string, unknown>>();
  const id = (namespace: string, key: string) => `${namespace}\n${key}`;
  let rangeGate: Promise<void> | undefined;
  let progressGate: Promise<void> | undefined;
  const writing = { now: 0, most: 0 };
  const put = (sessionId: string, message: Rec) => {
    const list = (history.get(sessionId) ?? []).filter(m => m.timestamp !== message.timestamp);
    history.set(sessionId, [...list, message]);
  };
  const service = {
    async saveMessage(sessionId: string, message: Rec) {
      put(sessionId, message);
    },
    async getMetadata(namespace: string, key: string) {
      return meta.get(id(namespace, key));
    },
    async saveMetadata(namespace: string, key: string, data: Record<string, unknown>) {
      if (namespace !== PROGRESS) {
        meta.set(id(namespace, key), data);
        return;
      }
      writing.now++;
      writing.most = Math.max(writing.most, writing.now);
      await progressGate;
      meta.set(id(namespace, key), data);
      writing.now--;
    },
    async listMetadata(namespace: string) {
      return [...meta]
        .filter(([key]) => key.startsWith(`${namespace}\n`))
        .map(([key, data]) => ({ key: key.slice(namespace.length + 1), data, updatedAt: 0 }));
    },
    async deleteMetadata(namespace: string, key: string) {
      meta.delete(id(namespace, key));
    },
    async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }) {
      await rangeGate;
      const read = readEntriesOf(history.get(sessionId) ?? []);
      return read(sessionId, { after, limit: Math.min(limit, 2) });
    },
  } as unknown as MemoryService;
  return {
    service,
    put,
    meta,
    writing,
    progress: (sessionId: string) => meta.get(id(PROGRESS, sessionId))?.upTo as number | undefined,
    setProgress: (sessionId: string, upTo: number) => void meta.set(id(PROGRESS, sessionId), { upTo }),
    setFloor: (at: number) => void meta.set(FLOOR, { at }),
    /** 闸住读页，交回放行 */
    holdRange() {
      const gate = deferred();
      rangeGate = gate.promise;
      return () => {
        rangeGate = undefined;
        gate.resolve();
      };
    },
    /** 闸住进度的写，交回放行 */
    holdProgress() {
      const gate = deferred();
      progressGate = gate.promise;
      return () => {
        progressGate = undefined;
        gate.resolve();
      };
    },
  };
}

/** 向量库：条目只记元数据 */
function fakeStore({ deleteByFilter = true }: { deleteByFilter?: boolean }) {
  const entries: Array<Record<string, unknown>> = [];
  const service = {
    async add(_vector: number[], metadata: Record<string, unknown>) {
      entries.push(metadata);
    },
    async search() {
      return [];
    },
    async list(filter: Record<string, unknown>) {
      return entries.filter(e => Object.entries(filter).every(([k, v]) => e[k] === v));
    },
    async size() {
      return entries.length;
    },
    async clear() {
      entries.length = 0;
    },
    async save() {},
    ...(deleteByFilter
      ? {
          async deleteByFilter(filter: Record<string, unknown>) {
            const before = entries.length;
            const kept = entries.filter(e => !Object.entries(filter).every(([k, v]) => e[k] === v));
            entries.splice(0, entries.length, ...kept);
            return before - kept.length;
          },
        }
      : {}),
  } as VectorStoreService;
  /** 一个会话里各条的正文，按时间戳排 */
  const contents = (sessionId = S) =>
    entries
      .filter(e => e.sessionId === sessionId)
      .sort((a, b) => (a.timestamp as number) - (b.timestamp as number))
      .map(e => e.content);
  return { service, entries, contents };
}

/** 向量化：记下每次调用与它带的中止信号；hold 住的正文等放行，中止时以中止的原因拒绝 */
function fakeEmbedder() {
  const calls: Array<{ text: string; signal?: AbortSignal }> = [];
  const held = new Map<string, ReturnType<typeof deferred<void>>>();
  const service: EmbeddingService = {
    async embed(text, options) {
      calls.push({ text, signal: options?.signal });
      const gate = [...held].find(([part]) => text.includes(part))?.[1];
      if (gate) {
        await new Promise<void>((resolve, reject) => {
          void gate.promise.then(() => resolve());
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
        });
      }
      return [0.1, 0.2, 0.3];
    },
  };
  return {
    service,
    calls,
    texts: () => calls.map(c => c.text),
    hold(part: string) {
      const gate = deferred();
      held.set(part, gate);
      releases.push(() => gate.resolve());
      return () => gate.resolve();
    },
    releaseAll() {
      for (const gate of held.values()) gate.resolve();
      held.clear();
    },
  };
}

type Fakes = {
  memory: ReturnType<typeof fakeMemory>;
  store: ReturnType<typeof fakeStore>;
  embedder: ReturnType<typeof fakeEmbedder>;
};
const fakes = (opts: { deleteByFilter?: boolean } = {}): Fakes => ({
  memory: fakeMemory(),
  store: fakeStore(opts),
  embedder: fakeEmbedder(),
});

const apps: App[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const app of apps.splice(0)) await app.stop();
});

const until = (check: () => void) => vi.waitFor(check, { timeout: 1000 });
/** 让排着的微任务与回调跑完 */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
};

/**
 * sessions 给出时由会话管理列出这些会话。write 写入历史并发写入通知，inbound 另发入站定稿通知。
 */
async function start(f: Fakes, opts: { sessions?: string[]; indexing?: Record<string, number> } = {}) {
  const logs = { info: [] as string[], warn: [] as string[] };
  const into =
    (lines: string[]) =>
    (...args: unknown[]) =>
      void lines.push(args.map(String).join(' '));
  const logger: Logger = { debug() {}, info: into(logs.info), warn: into(logs.warn), error() {}, child: () => logger };
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events });
  host.provide.use(embedding, f.embedder.service);
  host.provide.use(vectorstore, f.store.service);
  host.provide.use(memory, f.memory.service);
  const { sessions } = opts;
  if (sessions) host.provide.use(sessionManager, { listSessions: () => sessions.map(id => ({ id })) } as never);
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryVector, { indexing: opts.indexing ?? { concurrency: 1, maxQueueSize: 10 } });
  if (app.plugins.getPlugin(memoryVector.name)?.state !== 'active') throw new Error('向量记忆未激活');
  const bus = host.events.use;
  const archive = {
    announceWrite: (message: Rec, sessionId = S) => bus.emit('message-archive:written', { sessionId, message }),
    async write(message: Rec, sessionId = S) {
      f.memory.put(sessionId, message);
      await archive.announceWrite(message, sessionId);
    },
    async inbound(message: Rec, sessionId = S) {
      await archive.write(message, sessionId);
      await bus.emit('inbound:message:archived', {
        sessionId,
        incoming: { content: message.content ?? '', sessionId, platform: 'onebot' },
        archivedMessage: message,
      });
    },
  };
  return { app, archive, logs };
}

/** 停用向量记忆，等它关完（最多 1 秒：清理要不等整队就返回） */
async function disable(app: App) {
  let closed = false;
  void accepted(app.plugins.disable(memoryVector.name)).then(() => {
    closed = true;
  });
  await until(() => expect(closed, '停用没在 1 秒内关完').toBe(true));
}

/** 停下前一条在途（向量化等着）、两条排着 */
async function threeQueued(f: Fakes, w: Awaited<ReturnType<typeof start>>) {
  f.embedder.hold('第一条');
  await w.archive.inbound(said(BASE + 1, '第一条'));
  await w.archive.inbound(said(BASE + 2, '第二条'));
  await w.archive.inbound(said(BASE + 3, '第三条'));
  await until(() => expect(f.embedder.texts()).toEqual(['第一条']));
}

describe('memory-vector 停下时放掉排着的，下一次启动补收', () => {
  it('停下时放掉排着的、中止在途的：向量化收到中止信号，清理不等整队就返回，这几条的位置不往前写；开始关之后到的不收', async () => {
    const f = fakes();
    const w = await start(f);
    // 在途的是另一个会话的：排着的那个会话里没有在途的卡住位置
    f.embedder.hold('在途');
    await w.archive.inbound(said(BASE + 1, '在途'), OTHER);
    await w.archive.inbound(said(BASE + 2, '排着一'));
    await w.archive.inbound(said(BASE + 3, '排着二'));
    await until(() => expect(f.embedder.texts()).toEqual(['在途']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 1));
    await disable(w.app);
    expect(f.embedder.calls[0]?.signal?.aborted, '在途的向量化没收到中止信号').toBe(true);
    expect(f.embedder.texts()).toEqual(['在途']);
    expect(f.store.entries).toEqual([]);
    expect(f.memory.progress(OTHER) ?? Number.NEGATIVE_INFINITY).toBeLessThan(BASE + 1);
    expect(f.memory.progress(S), '放掉的当成了落定').toBe(BASE + 1);
    await w.archive.inbound(said(BASE + 4, '第四条'));
    await flush();
    expect(f.embedder.texts()).toEqual(['在途']);
  });

  it('重启后补收：停下前在途与排着的几条，下一次激活时进了向量库，各一条', async () => {
    const f = fakes();
    const w = await start(f);
    await threeQueued(f, w);
    await disable(w.app);
    f.embedder.releaseAll();
    await w.app.plugins.enable(memoryVector.name);
    await until(() => expect(f.store.contents()).toEqual(['第一条', '第二条', '第三条']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 3));
  });

  it('崩溃后追上：不经清理，用同一份记忆与向量库直接起新的实例，在途与排着的几条照样补进向量库', async () => {
    const f = fakes();
    const first = await start(f);
    await threeQueued(f, first);
    await until(() => expect(f.memory.progress(S)).toBe(BASE));
    // 进程崩溃：第一个实例不清理，第二个实例换一个向量化起来
    await start({ ...f, embedder: fakeEmbedder() });
    await until(() => expect(f.store.contents()).toEqual(['第一条', '第二条', '第三条']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 3));
  });

  it('读取首批存量时有新消息写入，进度不越过未读的存量，恢复读取后收齐新旧消息', async () => {
    const f = fakes();
    f.memory.setFloor(BASE - 100);
    f.memory.setProgress(S, BASE);
    f.memory.put(S, said(BASE + 1, '存量一'));
    f.memory.put(S, said(BASE + 2, '存量二'));
    f.memory.put(S, said(BASE + 3, '存量三'));
    const release = f.memory.holdRange();
    const w = await start(f);
    await w.archive.inbound(said(BASE + 4, '新消息'));
    await flush();
    expect(f.store.contents()).toEqual([]);
    expect(f.memory.progress(S), '进度越过了未读的消息').toBe(BASE);
    release();
    await until(() => expect(f.store.contents()).toEqual(['存量一', '存量二', '存量三', '新消息']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 4));
  });

  it('「一到就记下」的那条在向量记忆停着时补完：重启后收录到的是补完后的内容，只有一条', async () => {
    const f = fakes();
    const w = await start(f);
    await w.archive.write(said(BASE + 1, '[图片]', { [WellKnownMetadataKeys.Arrived]: true }));
    await w.archive.inbound(said(BASE + 2, '后一句'));
    await until(() => expect(f.store.contents()).toEqual(['后一句']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE));
    await disable(w.app);
    // 存档按原来的时间戳把它补成最终的样子；向量记忆停着，收不到收录事件
    f.memory.put(S, said(BASE + 1, '[图片：一只猫]'));
    await w.app.plugins.enable(memoryVector.name);
    await until(() => expect(f.store.contents()).toEqual(['[图片：一只猫]', '后一句']));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 2));
  });

  it('重读不留下重复向量，迟到的写入通知不触发再次收录', async () => {
    const f = fakes();
    f.memory.setFloor(BASE - 100);
    f.memory.setProgress(S, BASE);
    // 上一次运行收录过、位置还没写到它就崩溃了
    f.memory.put(S, said(BASE + 1, '收过的'));
    f.store.entries.push({ sessionId: S, role: 'user', content: '收过的', timestamp: BASE + 1 });
    // 存档已补完，写入通知还没送达
    const late = said(BASE + 2, '补完才发事件的');
    f.memory.put(S, late);
    const w = await start(f);
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 2));
    expect(f.store.contents()).toEqual(['收过的', '补完才发事件的']);
    await w.archive.announceWrite(late);
    await flush();
    expect(f.store.contents()).toEqual(['收过的', '补完才发事件的']);
    expect(f.embedder.texts().filter(text => text === '补完才发事件的')).toHaveLength(1);
  });

  it('首次启用不重收历史：没有进度键的会话从首次启用的时刻起', async () => {
    const f = fakes();
    const past = Date.now() - 60_000;
    f.memory.put(S, said(past, '启用之前的话'));
    const w = await start(f, { sessions: [S] });
    await w.archive.inbound(said(BASE + 1, '启用之后的话'));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 1));
    expect(f.memory.meta.get(FLOOR)?.at).toBeGreaterThan(past);
    expect(f.store.contents()).toEqual(['启用之后的话']);
    expect(f.embedder.texts()).toEqual(['启用之后的话']);
  });

  it('没有会话管理：只补收记过进度的会话，记一条 info；有会话管理时没记过进度的会话从首次启用的时刻起补收', async () => {
    const seed = (f: Fakes) => {
      f.memory.setFloor(BASE - 100);
      f.memory.setProgress(S, BASE);
      f.memory.put(S, said(BASE + 1, '记过进度的会话'));
      f.memory.put(OTHER, said(BASE + 1, '没记过进度的会话'));
    };
    const without = fakes();
    seed(without);
    const w = await start(without);
    await until(() => expect(without.memory.progress(S)).toBe(BASE + 1));
    await flush();
    expect(without.store.contents(S)).toEqual(['记过进度的会话']);
    expect(without.store.contents(OTHER)).toEqual([]);
    expect(w.logs.info.filter(line => line.includes('会话管理不在'))).toHaveLength(1);

    const withSessions = fakes();
    seed(withSessions);
    await start(withSessions, { sessions: [S, OTHER] });
    await until(() => expect(withSessions.store.contents(OTHER)).toEqual(['没记过进度的会话']));
    await until(() => expect(withSessions.memory.progress(OTHER)).toBe(BASE + 1));
  });

  it('向量存储不支持按条件删除：不补收，warn 一次，实时收录照常、位置照记', async () => {
    const f = fakes({ deleteByFilter: false });
    f.memory.setFloor(BASE - 100);
    f.memory.setProgress(S, BASE);
    f.memory.put(S, said(BASE + 1, '存量'));
    const w = await start(f);
    await w.archive.inbound(said(BASE + 2, '新消息'));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 2));
    expect(f.store.contents()).toEqual(['新消息']);
    f.memory.put(OTHER, said(BASE + 1, '没有进度的存量'));
    await w.archive.write(replied(BASE + 2, '首次写入'), OTHER);
    f.memory.put(OTHER, said(BASE + 3, '通知尚未送达'));
    await w.archive.write(replied(BASE + 4, '再次写入'), OTHER);
    await until(() => expect(f.memory.progress(OTHER)).toBe(BASE + 4));
    expect(f.store.contents(OTHER)).toEqual(['首次写入', '通知尚未送达', '再次写入']);
    expect(
      w.logs.warn.filter(line => line.includes('向量存储不支持按条件删除') && line.includes('不补收')),
    ).toHaveLength(1);
  });

  it('不支持按条件删除时，失败的一条告警后越过，不留重做记录', async () => {
    const f = fakes({ deleteByFilter: false });
    f.memory.setProgress(S, BASE);
    const w = await start(f);
    vi.spyOn(f.embedder.service, 'embed').mockRejectedValueOnce(new Error('嵌入失败'));
    await w.archive.inbound(said(BASE + 1, '失败的'));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 1));
    expect(w.logs.warn.filter(line => line.includes('嵌入失败'))).toHaveLength(1);
    expect(await f.memory.service.listMetadata('memory-vector-rewrites')).toEqual([]);
    await w.archive.inbound(said(BASE + 2, '新消息'));
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 2));
    expect(f.store.contents()).toEqual(['新消息']);
  });

  it.each([
    '读得出进度',
    '读不出进度',
  ])('不支持按条件删除时，只报了插入的会话不从插入处读：它之后收过的不重收（%s）', async progress => {
    const f = fakes({ deleteByFilter: false });
    if (progress === '读不出进度')
      vi.spyOn(f.memory.service, 'listMetadata').mockRejectedValueOnce(new Error('读失败'));
    f.memory.setProgress(S, BASE + 3);
    f.memory.put(S, said(BASE + 3, '收过的'));
    const { app, archive } = await start(f);
    f.memory.put(S, said(BASE + 1, '插入的'));
    await app.bind({ events }).events.use.emit('memory:messages-inserted', { sessionId: S, timestamps: [BASE + 1] });
    await archive.write(said(BASE + 5, '新消息'));
    await until(() => expect(f.store.contents()).toEqual(['新消息']));
  });

  it('不支持按条件删除时回滚：告警说向量留着，不留重做记录；之后照旧从首次写入开始读', async () => {
    const f = fakes({ deleteByFilter: false });
    f.memory.setFloor(BASE - 100);
    f.memory.put(S, said(BASE + 1, '存量'));
    const { app, archive, logs } = await start(f);
    logs.warn.length = 0;
    await app.bind({ events }).events.use.emit('memory:messages-deleted', { sessionId: S, timestamps: [BASE] });
    expect(logs.warn).toEqual(['当前向量存储不支持按条件删除，回滚掉的消息的向量留着']);
    expect(await f.memory.service.listMetadata('memory-vector-rewrites')).toEqual([]);
    await archive.write(said(BASE + 5, '新消息'));
    await until(() => expect(f.store.contents()).toEqual(['新消息']));

    logs.warn.length = 0;
    await app.bind({ events }).events.use.emit('memory:messages-deleted', { sessionId: S, timestamps: [BASE + 5] });
    expect(logs.warn).toEqual(['当前向量存储不支持按条件删除，回滚掉的消息的向量留着']);
  });

  it('不支持按条件删除时删会话：不留待删的记录', async () => {
    const f = fakes({ deleteByFilter: false });
    const { app, archive } = await start(f);
    await archive.write(said(BASE + 5, '新消息'));
    await until(() => expect(f.store.contents()).toEqual(['新消息']));
    await app.bind({ events }).events.use.emit('session:deleted', S);
    expect(await f.memory.service.listMetadata('memory-vector-rewrites')).toEqual([]);
  });

  it('没见过的会话只报了插入：第一次写入时从首次启用的时刻读起，插入的一并收录', async () => {
    const f = fakes();
    const { app, archive } = await start(f);
    f.memory.put(S, said(BASE + 1, '插入的'));
    await app.bind({ events }).events.use.emit('memory:messages-inserted', { sessionId: S, timestamps: [BASE + 1] });
    await archive.write(said(BASE + 5, '新消息'));
    await until(() => expect(f.store.contents()).toEqual(['插入的', '新消息']));
  });

  it('不支持按条件删除时从首次写入开始读，进度不能倒退', async () => {
    const f = fakes({ deleteByFilter: false });
    f.memory.setFloor(BASE - 100);
    f.memory.setProgress(S, BASE + 5);
    const w = await start(f);
    await w.archive.write(replied(BASE + 2, '位置靠前'));
    await flush();
    expect(f.store.contents()).toEqual(['位置靠前']);
    expect(f.memory.progress(S)).toBe(BASE + 5);
  });

  it('实时与补收对该不该收录的判断一致：存档写出的每一种记录，两条路的结论相同', async () => {
    const at = (i: number) => BASE + i;
    const { Source, Arrived, TurnRecord } = WellKnownMetadataKeys;
    // 每条都有写入通知，已定稿的入站另发定稿通知。
    const records: Array<[string, Rec, 'inbound' | 'none']> = [
      ['真人发言', said(at(1), '真人发言'), 'inbound'],
      ['平台事件转成的入站', { ...said(at(2), '戳了戳你'), kind: 'poke' }, 'inbound'],
      ['空正文的入站', said(at(3), ''), 'inbound'],
      ['带来源的内部注入', said(at(4), '内部注入', { [Source]: 'scheduler' }), 'inbound'],
      [
        '宿主通知',
        {
          role: 'notice',
          kind: WellKnownKinds.HostNotice,
          content: '宿主通知',
          timestamp: at(5),
          metadata: { [Source]: 'host' },
        },
        'inbound',
      ],
      [
        '代发任务',
        {
          role: 'notice',
          kind: WellKnownKinds.CrossSessionDelegation,
          content: '代发任务',
          timestamp: at(6),
          metadata: { [Source]: 'workflow:wf:a' },
        },
        'inbound',
      ],
      ['她的回复', replied(at(7), '她的回复'), 'none'],
      [
        '她发出的附件',
        replied(at(8), '[图片 | ref:x]', { kind: WellKnownKinds.OutboundImage, metadata: { [Source]: 'agent' } }),
        'none',
      ],
      [
        '她带工具调用的回复',
        replied(at(9), '我查一下', {
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
        }),
        'none',
      ],
      ['正文为空的回复', replied(at(10), ''), 'none'],
      ['工具结果', { role: 'tool', content: '{}', toolCallId: 'c1', timestamp: at(11) }, 'none'],
      [
        '回合记录',
        {
          role: 'system',
          kind: WellKnownKinds.EventMarker,
          content: '',
          timestamp: at(12),
          metadata: { [TurnRecord]: {} },
        },
        'none',
      ],
      [
        '停下标记',
        { role: 'system', kind: WellKnownKinds.TurnStopped, content: '[已停下]', timestamp: at(13) },
        'none',
      ],
      [
        '投递失败',
        {
          role: 'system',
          kind: WellKnownKinds.OutboundDeliveryFailed,
          content: '没发出去',
          timestamp: at(14),
          metadata: { [Source]: 'adapter-onebot' },
        },
        'none',
      ],
      [
        '插件发出的附件',
        {
          role: 'notice',
          kind: WellKnownKinds.OutboundImage,
          content: '[图片 | ref:y]',
          timestamp: at(15),
          metadata: { [Source]: 'command' },
        },
        'none',
      ],
      [
        '出站文字的事件标记',
        {
          role: 'system',
          kind: WellKnownKinds.EventMarker,
          content: '指令回复',
          timestamp: at(16),
          metadata: { [Source]: 'command' },
        },
        'none',
      ],
      ['平台通知', { role: 'notice', kind: 'group_recall', content: '撤回了一条消息', timestamp: at(17) }, 'none'],
      [
        '压缩分隔线',
        { role: 'system', kind: WellKnownKinds.EventMarker, content: '已压缩', timestamp: at(18) },
        'none',
      ],
      ['一到就记下、还没补完的', said(at(19), '还在判定', { [Arrived]: true }), 'none'],
    ];
    const indexed = (f: Fakes) =>
      records
        .filter(([, record]) => f.store.entries.some(e => e.timestamp === record.timestamp))
        .map(([label]) => label);

    // 实时：存档逐条写下、发它会发的事件。还没补完的那条排在最后，位置停在它前面
    const live = fakes();
    const w = await start(live);
    for (const [, record, announced] of records) {
      if (announced === 'inbound') await w.archive.inbound(record);
      else await w.archive.write(record);
    }
    await until(() => expect(live.memory.progress(S)).toBe(at(19) - 1));

    // 补收：同样的记录都在记忆里，进度停在它们之前
    const replay = fakes();
    replay.memory.setFloor(BASE - 100);
    replay.memory.setProgress(S, BASE);
    for (const [, record] of records) replay.memory.put(S, record);
    await start(replay);
    await until(() => expect(replay.memory.progress(S)).toBe(at(19) - 1));

    expect(indexed(replay)).toEqual(indexed(live));
    expect(indexed(live)).toEqual(['真人发言', '平台事件转成的入站', '她的回复', '她发出的附件']);
  });

  it('并发收录完成的先后不影响位置：后完成的较早一条卡住位置', async () => {
    const f = fakes();
    const w = await start(f, { indexing: { concurrency: 2, maxQueueSize: 10 } });
    const early = f.embedder.hold('早的');
    const later = f.embedder.hold('晚的');
    await w.archive.inbound(said(BASE + 1, '早的'));
    await w.archive.inbound(said(BASE + 2, '晚的'));
    await until(() => expect(f.embedder.texts()).toEqual(['早的', '晚的']));
    later();
    await until(() => expect(f.store.contents()).toEqual(['晚的']));
    await flush();
    expect(f.memory.progress(S) ?? Number.NEGATIVE_INFINITY).toBeLessThan(BASE + 1);
    early();
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 2));
  });

  it('同一会话同时至多一笔进度在写：写着时又往前了，写完再写最新的', async () => {
    const f = fakes();
    const release = f.memory.holdProgress();
    releases.push(release);
    const w = await start(f);
    await w.archive.inbound(said(BASE + 1, '一'));
    await until(() => expect(f.memory.writing.now).toBe(1));
    await w.archive.inbound(said(BASE + 2, '二'));
    await w.archive.inbound(said(BASE + 3, '三'));
    await until(() => expect(f.store.contents()).toEqual(['一', '二', '三']));
    await flush();
    expect(f.memory.writing.most).toBe(1);
    release();
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 3));
    expect(f.memory.writing.most).toBe(1);
  });

  it('队满先暂停，空位出现后收完三条，重启不再补收', async () => {
    const f = fakes();
    const w = await start(f, { indexing: { concurrency: 1, maxQueueSize: 1 } });
    const first = f.embedder.hold('第一条');
    await w.archive.inbound(said(BASE + 1, '第一条'));
    await w.archive.inbound(said(BASE + 2, '第二条'));
    await w.archive.inbound(said(BASE + 3, '第三条'));
    await flush();
    expect(f.embedder.texts()).toEqual(['第一条']);
    expect(f.memory.progress(S)).toBe(BASE);
    first();
    await until(() => expect(f.memory.progress(S)).toBe(BASE + 3));
    expect(f.store.contents()).toEqual(['第一条', '第二条', '第三条']);
    await disable(w.app);
    await w.app.plugins.enable(memoryVector.name);
    await flush();
    expect(f.store.contents()).toEqual(['第一条', '第二条', '第三条']);
  });
});
