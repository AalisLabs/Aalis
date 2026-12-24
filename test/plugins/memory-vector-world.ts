import { embedding } from '../../packages/api-embedding/src/index.js';
import { type EventArgs, type EventMap, events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type VectorStoreService, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 向量记忆的一个世界：历史、元数据与盘上的向量库跨运行留着，向量记忆可以停下、崩溃、再启动。记忆后端有两家（one、two），各有各的
// 历史与元数据，共用一个向量库，运行着随时换。它对外的每一步操作都能单独失败（fails）、卡住（hook）、随机让出几拍（latency、stall）；
// 崩溃之后，那次运行的操作什么都不再落下、也不再返回。

/** 哪一家记忆后端，缺省用 one */
export type Home = 'one' | 'two';

/** 向量记忆对外的操作。page 是一页历史读出来之后、交回之前；wipe 是删整个会话的，或清空全部 */
export type Op =
  | 'floor'
  | 'listProgress'
  | 'saveProgress'
  | 'deleteProgress'
  | 'read'
  | 'page'
  | 'tail'
  | 'sessions'
  | 'embed'
  | 'list'
  | 'add'
  | 'delete'
  | 'wipe'
  | 'save';

export interface WorldOptions {
  /** 决定每一步让出几拍，缺省不让 */
  random?: () => number;
  latency?: number;
  embedLatency?: number;
  /** 每一步有这么大的机会卡上几十拍 */
  stall?: number;
  /** flat 整份存盘（平面向量库）；immediate 每次操作当场落盘 */
  store?: 'flat' | 'immediate';
  /** 首次启用的时刻，两家一样 */
  floor?: number;
  /** 从没用过 two：它没有首次启用的时刻 */
  fresh?: boolean;
  concurrency?: number;
  max?: number;
  /** 每一步操作真做之前叫一次：抛错就是这一步失败，交回 Promise 就先等它。detail 是会话与位置、正文，或条件；home 是哪家记忆后端的 */
  hook?: (op: Op, detail: string, home?: Home) => unknown;
}

export interface VectorRow {
  sessionId: string;
  timestamp: number;
  content: string;
}

export async function ticks(n: number) {
  for (let i = 0; i < n; i++) await macrotask();
}

/** 检索词：它的向量化不算在内 */
const QUERY = '检索';

export async function createWorld(options: WorldOptions = {}) {
  const { random = () => 0, latency = 0, embedLatency = 0, stall = 0, floor = 1, hook } = options;
  const bases: App[] = [];
  async function backend(at?: number) {
    const base = new App({ logger: silentLogger() });
    bases.push(base);
    await base.plugins.register(memoryInMemory, {});
    const mem = base.bind({ services }).services.use.get(memory)!;
    if (at !== undefined) await mem.saveMetadata('memory-vector', 'progress-floor', { at });
    return mem;
  }
  const mems = { one: await backend(floor), two: await backend(options.fresh ? undefined : floor) };
  let selected: Home = 'one';
  const fails: Partial<Record<Op, boolean>> = {};
  /** 含有这些字的正文一直算不出向量 */
  const poison = new Set<string>();
  /** 会话管理列出的会话 */
  const sessions = new Set<string>();
  /** 做过几步操作 */
  const counts = new Map<Op, number>();
  /** 盘上的向量库 */
  const disk: { rows: { vector: number[]; metadata: Record<string, unknown> }[] } = { rows: [] };

  async function begin() {
    let dead = false;
    const never = new Promise<never>(() => {});
    const pause = async (most = latency) => {
      await ticks(Math.floor(random() * (most + 1)));
      if (random() < stall) await ticks(20 + Math.floor(random() * 40));
    };
    async function step<T>(op: Op, detail: string, work: () => T | Promise<T>, home?: Home): Promise<T> {
      counts.set(op, (counts.get(op) ?? 0) + 1);
      await pause();
      if (dead) return never;
      if (fails[op]) throw new Error(`${op} 失败`);
      await hook?.(op, detail, home);
      if (dead) return never;
      const result = await work();
      await pause();
      return dead ? never : result;
    }

    const docs = (home: Home) => {
      const mem = mems[home];
      const at = <T>(op: Op, detail: string, work: () => T | Promise<T>) => step(op, detail, work, home);
      return wrapMemory(mem, {
        getMetadata: (ns: string, key: string) =>
          key === 'progress-floor' ? at('floor', '', () => mem.getMetadata(ns, key)) : mem.getMetadata(ns, key),
        listMetadata: (ns: string) => at('listProgress', '', () => mem.listMetadata(ns)),
        saveMetadata(ns: string, key: string, data: Record<string, unknown>) {
          const copy = structuredClone(data);
          return at('saveProgress', `${key} ${JSON.stringify(copy)}`, () => mem.saveMetadata(ns, key, copy));
        },
        deleteMetadata: (ns: string, key: string) => at('deleteProgress', key, () => mem.deleteMetadata(ns, key)),
        readEntries(id: string, page: { after: number; limit: number }) {
          const detail = `${id} ${page.after} ${page.limit}`;
          return at('read', detail, async () => {
            const read = await mem.readEntries(id, page);
            await hook?.('page', detail, home);
            return read;
          });
        },
        getFullHistory: (id: string, limit?: number) => at('tail', id, () => mem.getFullHistory(id, limit)),
        listSessions: () => at('sessions', '', () => mem.listSessions()),
      });
    };

    const files = {
      readFile: async () => JSON.stringify(disk.rows),
      async writeFile(_uri: string, data: string) {
        await pause();
        if (dead) return never;
        disk.rows = JSON.parse(data);
        await pause();
        if (dead) return never;
      },
    };
    const flat = options.store !== 'immediate' && new FlatVectorStore(files as never, 'data:/vectors.json');
    if (flat) await flat.init();
    const matches =
      (filter: Record<string, unknown>) =>
      ({ metadata }: { metadata: Record<string, unknown> }) =>
        Object.entries(filter).every(([key, value]) => [value].flat().includes(metadata[key]));
    const inner: VectorStoreService = flat || {
      add: async (vec, metadata) => void disk.rows.push({ vector: vec, metadata }),
      search: async (_query, topK, filter = {}) =>
        disk.rows
          .filter(matches(filter))
          .slice(0, topK)
          .map(({ metadata }) => ({ metadata, score: 1 })),
      size: async () => disk.rows.length,
      list: async filter => disk.rows.filter(matches(filter)).map(({ metadata }) => metadata),
      async clear() {
        disk.rows = [];
      },
      async deleteByFilter(filter) {
        const kept = disk.rows.filter(row => !matches(filter)(row));
        const deleted = disk.rows.length - kept.length;
        disk.rows = kept;
        return deleted;
      },
      save: async () => {},
    };
    const store: VectorStoreService = {
      search: (query, topK, filter) => inner.search(query, topK, filter),
      size: () => inner.size(),
      list: filter => step('list', JSON.stringify(filter), async () => structuredClone(await inner.list(filter))),
      add: (vec, metadata) =>
        step('add', `${metadata.sessionId}@${metadata.timestamp}`, () => inner.add(vec, structuredClone(metadata))),
      deleteByFilter: filter =>
        step('timestamp' in filter ? 'delete' : 'wipe', JSON.stringify(filter), () => inner.deleteByFilter(filter)),
      clear: () => step('wipe', '{}', () => inner.clear()),
      save: () => step('save', '', () => inner.save()),
    };

    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, events, hooks, services });
    const pluginOf = (home: Home) => `memory-${home}`;
    for (const home of ['one', 'two'] as const)
      await app.plugins.register(
        definePlugin({
          name: pluginOf(home),
          uses: { provide },
          apply: caps => void caps.provide.use(memory, docs(home), { entryId: home }),
        }),
      );
    host.services.use.prefer(memory, selected);
    host.provide.use(sessionManager, {
      isRetired: () => false,
      getSession: () => undefined,
      listSessions: () => [...sessions].map(id => ({ id })),
      canAccess: () => ({ ok: true, inRange: true, passive: true }),
    } as never);
    host.provide.use(embedding, {
      modelId: 'sample',
      async embed(text, opts) {
        if (text === QUERY) return [1, 0];
        counts.set('embed', (counts.get('embed') ?? 0) + 1);
        await pause(embedLatency);
        // 卡着的向量化照旧听中止信号
        const held = Promise.resolve(hook?.('embed', text));
        const aborted = new Promise<never>((_, reject) =>
          opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true }),
        );
        await Promise.race([held, aborted]);
        if (dead) return never;
        opts?.signal?.throwIfAborted();
        if (fails.embed || [...poison].some(part => text.includes(part))) throw new Error('embed 失败');
        return [1, 0];
      },
    });
    host.provide.use(vectorstore, store);
    const registered: Omit<RegisteredTool, 'pluginName'>[] = [];
    host.provide.use(tools, stubBoundTools({ onRegister: tool => registered.push(tool) }));
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(vector, {
      search: { perItemMaxChars: 0, minScore: 0, topK: 200 },
      indexing: { concurrency: options.concurrency ?? 3, maxQueueSize: options.max ?? 10 },
      contextExpand: { window: 0, crossSession: true },
    });
    const recall = registered.find(tool => tool.definition.function.name === 'memory_recall')!;
    return {
      host,
      /** 停用、启用、重载提供一家记忆后端的插件 */
      detach: (home: Home) => app.plugins.disable(pluginOf(home)),
      attach: (home: Home) => app.plugins.enable(pluginOf(home)),
      reload: (home: Home) => app.plugins.reload(pluginOf(home)),
      /** 只停用、启用向量记忆 */
      disable: () => app.plugins.disable(vector.name),
      enable: () => app.plugins.enable(vector.name),
      list: () => inner.list({}),
      /** 主动召回交回的正文 */
      async recall(sessionId: string): Promise<string[]> {
        const args = { query: QUERY, topK: 15, sessions: ['current'], contextWindow: 0 };
        const { error, results } = JSON.parse((await recall.handler(args, toolContext({ sessionId }))) as string);
        if (error) throw new Error(error);
        return (results as { text: string }[]).map(({ text }) => text);
      },
      async stop() {
        await app.stop();
        if (flat && !fails.save) await flat.save();
        dead = true;
      },
      crash() {
        dead = true;
      },
    };
  }

  let run: Awaited<ReturnType<typeof begin>> | undefined;
  const receipts: string[] = [];
  return {
    /** 缺省那一家 */
    mem: mems.one,
    mems,
    get selected() {
      return selected;
    },
    /** 换记忆后端，没在运行时是下次启动用哪一家 */
    select(home: Home) {
      selected = home;
      run?.host.services.use.prefer(memory, home);
    },
    detach: (home: Home) => run!.detach(home),
    attach: (home: Home) => run!.attach(home),
    reload: (home: Home) => run!.reload(home),
    disable: () => run!.disable(),
    enable: () => run!.enable(),
    /** 各次清空向量的回执 */
    receipts,
    fails,
    poison,
    sessions,
    counts,
    disk,
    get running() {
      return !!run;
    },
    async start() {
      run = await begin();
    },
    async stop() {
      const stopping = run;
      run = undefined;
      await stopping?.stop();
    },
    crash() {
      run?.crash();
      run = undefined;
    },
    recall: (sessionId: string) => run!.recall(sessionId),
    /** 向量库里此刻有哪些，没在运行时是盘上的 */
    async rows(): Promise<VectorRow[]> {
      return (run ? await run.list() : disk.rows.map(({ metadata }) => metadata)) as never;
    },
    /** 没在运行时谁也听不到 */
    async emit<E extends keyof EventMap>(event: E, ...args: EventArgs<E>) {
      await run?.host.events.use.emit(event, ...args);
    },
    /** 一次清空，交回向量清成了没有；历史由 clearHistory 清 */
    async clear(
      scope: 'all' | 'session',
      sessionId: string | undefined,
      types: string[] | undefined,
      clearHistory?: () => Promise<unknown>,
    ) {
      const results: HookContextMap['memory:clear']['results'] = [];
      const next = async () => {
        if (!clearHistory) return;
        await clearHistory();
        results.push({ source: 'memory', type: 'context', success: true, message: '已清理' });
      };
      if (run) await run.host.hooks.use.run('memory:clear', { scope, sessionId, types, results } as never, next);
      else await next();
      const vectors = results.find(({ type }) => type === 'vector');
      if (vectors) receipts.push(toSource(vectors.message));
      return vectors?.success;
    },
    async close() {
      await run?.stop();
      for (const base of bases) await base.stop();
    },
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;

export const reply = (timestamp: number, content: string): Message => ({ role: 'assistant', content, timestamp });
/** 还没定稿的入站 */
export const arrived = (timestamp: number, content: string): Message => ({
  role: 'user',
  content,
  timestamp,
  metadata: { arrived: true },
});
