import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type VectorStoreService, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import * as progress from '../../packages/plugin-memory-vector/src/progress.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  for (const app of apps.splice(0).reverse()) await app.stop();
});
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r));
};
const sessionId = 'webui:s';
const reply = (timestamp: number, content: string) => ({ role: 'assistant' as const, content, timestamp });
const entry = (message: Message) => ({ message, archived: false });
async function setup(rangeQueryLimit = 500) {
  const base = new App({ logger: silentLogger() });
  apps.push(base);
  await base.plugins.register(memoryInMemory, { rangeQueryLimit });
  const mem = base.bind({ services }).services.use.get(memory)!;
  await mem.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  const entries: Record<string, unknown>[] = [];
  const deletions: unknown[] = [];
  function hold() {
    const step = holdStep();
    releases.push(step.release);
    return step;
  }
  async function start(
    opts: {
      block?: string;
      ignoreAbort?: boolean;
      signals?: AbortSignal[];
      beforeDelete?: ReturnType<typeof hold>;
      afterDelete?: ReturnType<typeof hold>;
      withoutMemory?: boolean;
      archive?: boolean;
      beforeStart?: (save: (content: string) => Promise<unknown>) => Promise<void>;
      embedded?: string[];
      writing?: ReturnType<typeof hold>;
      warn?: (...args: unknown[]) => void;
      fail?: boolean;
      /** 向量库删不掉整个会话的 */
      brokenDelete?: boolean;
      /** 嵌入服务对这段文字报错：服务停着时一律报错，或只拒收某一段 */
      reject?: (text: string) => boolean;
      concurrency?: number;
      search?: ReturnType<typeof hold>;
      max?: number;
      window?: number;
      chars?: number;
      score?: number;
    } = {},
  ) {
    const logger = silentLogger();
    if (opts.warn) {
      logger.warn = opts.warn;
      logger.child = () => logger;
    }
    const app = new App({ logger });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, hooks, services });
    const gate = hold();
    if (!opts.withoutMemory) host.provide.use(memory, mem);
    host.provide.use(sessionManager, {
      isRetired: () => false,
      getSession: () => undefined,
      listSessions: () => [{ id: sessionId }],
      canAccess: () => ({ ok: true, inRange: true, passive: true }),
    } as never);
    host.provide.use(embedding, {
      modelId: 'test:A',
      async embed(text, options) {
        opts.embedded?.push(text);
        if (opts.reject?.(text)) throw new Error('嵌入失败');
        if (options?.signal) opts.signals?.push(options.signal);
        if (opts.block && text.includes(opts.block)) {
          const signal = options?.signal;
          if (signal && !opts.ignoreAbort) signal.addEventListener('abort', () => gate.release(), { once: true });
          await gate.wait();
          if (!opts.ignoreAbort) signal?.throwIfAborted();
        }
        return [1];
      },
    });
    host.provide.use(vectorstore, {
      async add(_, meta) {
        if (opts.fail) throw new Error('写入失败');
        await opts.writing?.wait();
        entries.push(meta);
      },
      async search(_, n) {
        await opts.search?.wait();
        return entries.slice(0, n).map(metadata => ({ metadata, score: opts.score ?? 1 }));
      },
      async list(filter) {
        return entries.filter(e => Object.entries(filter).every(([k, v]) => [v].flat().includes(e[k])));
      },
      async size() {
        return entries.length;
      },
      async save() {},
      async clear() {
        entries.length = 0;
      },
      async deleteByFilter(filter) {
        deletions.push(filter);
        if (opts.brokenDelete && !('timestamp' in filter)) throw new Error('删不掉');
        await opts.beforeDelete?.wait();
        const size = entries.length;
        const kept = entries.filter(e => !Object.entries(filter).every(([k, v]) => [v].flat().includes(e[k])));
        entries.splice(0, size, ...kept);
        if (size !== kept.length) await opts.afterDelete?.wait();
        return size - kept.length;
      },
    });
    const registered: Omit<RegisteredTool, 'pluginName'>[] = [];
    host.provide.use(tools, stubBoundTools({ onRegister: tool => registered.push(tool) }));
    await app.plugins.register(sessionValuesPlugin({}));
    if (opts.archive) await app.plugins.register(archive, { debugLogs: false });
    const save = (content: string) =>
      app.bind({ messageArchive }).messageArchive.use.saveMessage(sessionId, reply(3, content));
    await opts.beforeStart?.(save);
    await app.plugins.register(vector, {
      search: { perItemMaxChars: opts.chars ?? 0, minScore: 0 },
      indexing: { concurrency: opts.concurrency ?? 1, maxQueueSize: opts.max ?? 10 },
      contextExpand: { window: opts.window ?? 0, crossSession: true },
    });
    if (app.plugins.getPlugin(vector.name)?.state !== 'active') throw new Error('向量记忆未激活');
    await flush();
    const bus = host.events.use;
    async function write(message: Message, store = mem, id = sessionId) {
      await store.saveMessage(id, message);
      await bus.emit('message-archive:written', { sessionId: id, message });
    }
    const recall = registered.find(tool => tool.definition.function.name === 'memory_recall')!;
    return {
      bus,
      save,
      parameters: recall.definition.function.parameters,
      host,
      app,
      gate,
      stop: async () => {
        await app.stop();
        apps.splice(apps.indexOf(app), 1);
      },
      write,
      async live(timestamp: number, content: string, store = mem) {
        await write(reply(timestamp, content), store);
        await flush();
      },
      inbound(archivedMessage: Message & { content: string; timestamp: number }) {
        return bus.emit('inbound:message:archived', {
          sessionId,
          incoming: { sessionId, platform: 'webui', content: archivedMessage.content },
          archivedMessage,
        });
      },
      provideMemory(other: MemoryService, entryId = 'b', priority = 10) {
        host.provide.use(memory, other, { entryId, priority });
        return pluginsSettled(app);
      },
      async rollback(timestamp: number) {
        await mem.deleteMessagesByTimestamps(sessionId, [timestamp]);
        await bus.emit('memory:messages-deleted', { sessionId, timestamps: [timestamp] });
      },
      /** 与会话管理删会话一样：先报删了，再清它的历史与向量 */
      async deleteSession() {
        await bus.emit('session:deleted', sessionId);
        await this.clearHistory();
      },
      async clearHistory(
        types?: string[],
        target: Pick<HookContextMap['memory:clear'], 'scope' | 'sessionId'> = { scope: 'session', sessionId },
        after?: () => Promise<unknown>,
      ) {
        const results: HookContextMap['memory:clear']['results'] = [];
        await host.hooks.use.run('memory:clear', { ...target, types, results }, async () => {
          if (target.scope === 'all') await mem.clearAll();
          else await mem.clearSession(target.sessionId!);
          results.push({ source: 'memory', type: 'context', success: true, message: '已清理' });
          if (after) await after();
        });
      },
      /** 清空向量，交回结果 */
      async tryClear(scope: 'all' | 'session' = 'session', id = sessionId) {
        const results: HookContextMap['memory:clear']['results'] = [];
        await host.hooks.use.run('memory:clear', { scope, sessionId: id, types: ['vector'], results });
        return results;
      },
      async clear(scope: 'all' | 'session' = 'session', id = sessionId) {
        expect((await this.tryClear(scope, id)).map(r => r.success)).toContain(true);
      },
      async recall(signal?: AbortSignal, contextWindow?: number, query = '检索') {
        const args = { query, sessions: ['current'], contextWindow };
        return JSON.parse((await recall.handler(args, toolContext({ sessionId, signal }))) as string);
      },
    };
  }
  function holdMetadataRead(namespace = 'memory-vector-progress') {
    const gate = hold();
    const list = mem.listMetadata.bind(mem);
    vi.spyOn(mem, 'listMetadata').mockImplementation(async ns => {
      if (ns === namespace) await gate.wait();
      return list(ns);
    });
    return gate;
  }
  function holdFirstPage(single = false) {
    const page = hold();
    const read = mem.readEntries.bind(mem);
    let held = false;
    vi.spyOn(mem, 'readEntries').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (!held && (args[1].limit === 1) === single) {
        held = true;
        await page.wait();
      }
      return result;
    });
    return page;
  }
  return {
    mem,
    entries,
    deletions,
    start,
    hold,
    holdFirstPage,
    async waitForTurn() {
      await mem.saveMetadata('memory-vector-progress', 'first', { upTo: 1 });
      return holdFirstPage();
    },
    holdMetadataRead,
    async holdRewrite(content: string) {
      const afterDelete = hold();
      const w = await start({ afterDelete });
      await w.live(2, '原文');
      await mem.replaceMessageAt(sessionId, 2, content, {});
      await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, content)] });
      await afterDelete.entered;
      return { w, afterDelete };
    },
    contents: () => entries.map(e => e.content),
  };
}

it('存量收录落定后释放在途任务表中的全部记录', async () => {
  const { start, mem, contents } = await setup();
  for (let i = 2; i < 12; i++) await mem.saveMessage(sessionId, reply(i, `记录${i}`));
  const spy = vi.spyOn(Map.prototype, 'set');
  await start();
  const first = spy.mock.calls.findIndex(([key, work]) => key === `${sessionId}\n2` && work instanceof Promise);
  const indexing = spy.mock.contexts[first];
  spy.mockRestore();
  expect(contents()).toHaveLength(10);
  expect(indexing).toBeInstanceOf(Map);
  expect(indexing).toHaveProperty('size', 0);
});

for (const action of ['清空', '回滚']) {
  it(`${action}返回后，已删的消息不能由在途索引重新写回`, async () => {
    const { start, contents } = await setup();
    const signals: AbortSignal[] = [];
    const w = await start({ block: '旧消息', signals, ignoreAbort: true });
    await w.live(2, '旧消息');
    await w.gate.entered;
    if (action === '清空') await w.clear();
    else await w.rollback(2);
    expect(signals[0].aborted).toBe(true);
    await w.live(3, '新消息');
    expect(contents()).toEqual(['新消息']);
    if (action === '回滚') await w.live(2, '原位置补记');
    w.gate.release();
    await flush();
    expect(contents()).toEqual(action === '回滚' ? ['新消息', '原位置补记'] : ['新消息']);
  });
}
it('启动读到未补完的入站，补完后收录中止，下次应补收', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, arrived(2, '初稿'));
  const w = await start({ block: '定稿' });
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  await w.gate.entered;
  await w.stop();
  await start();
  expect(contents()).toEqual(['定稿']);
});
it('进度之前仍有未落定输入时，只清向量也应在重启后保持清空', async () => {
  const { start, contents } = await setup();
  const w = await start();
  await w.write(arrived(2, '未判定'));
  await w.live(3, '已清内容');
  expect(contents()).toEqual(['已清内容']);
  await w.clear();
  expect(contents()).toEqual([]);
  await w.stop();
  await start();
  expect(contents()).toEqual([]);
});
it('实时消息到达不应从队列中挤掉正在补收的存量', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '存量甲'));
  await mem.saveMessage(sessionId, reply(3, '存量乙'));
  const w = await start({ block: '存量甲', max: 1 });
  await w.gate.entered;
  await w.live(4, '新消息');
  w.gate.release();
  await flush();
  expect(contents()).toContain('存量乙');
});
it('启动读页期间写入的消息按历史顺序收录，队满不丢消息', async () => {
  const { start, mem, contents, holdFirstPage } = await setup();
  await mem.saveMessage(sessionId, reply(2, '存量'));
  const page = holdFirstPage();
  const w = await start({ block: '在途', max: 1 });
  await page.entered;
  await w.live(3, '在途');
  await w.live(4, '排队');
  page.release();
  await flush();
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['存量', '在途', '排队']);
});
it('停用时队列已满，等待空位的顺序读也应退出', async () => {
  const { start, mem, contents } = await setup();
  const create = progress.createProgress;
  let scan: Promise<void>;
  vi.spyOn(progress, 'createProgress').mockImplementationOnce(deps => {
    const tracker = create(deps);
    return { ...tracker, start: () => (scan = tracker.start()) };
  });
  await mem.saveMessage(sessionId, reply(2, '在途'));
  await mem.saveMessage(sessionId, reply(3, '排队'));
  const w = await start({ block: '在途', max: 1 });
  await w.gate.entered;
  await w.live(4, '等待读取');
  await w.stop();
  await expect(scan!).resolves.toBeUndefined();
  expect(contents()).toEqual([]);
});
it('改写被中止后下一次应恢复收录新正文', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '新正文' });
  await w.live(2, '旧正文');
  await mem.replaceMessageAt(sessionId, 2, '新正文', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新正文')] });
  await w.gate.entered;
  await w.stop();
  await start();
  expect(contents()).toEqual(['新正文']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});
it('检索途中停止不能返回成功', async () => {
  const { start, hold } = await setup();
  const search = hold();
  const w = await start({ search });
  await w.live(2, '旧消息');
  const controller = new AbortController();
  const result = w.recall(controller.signal);
  await search.entered;
  controller.abort();
  search.release();
  expect(await result).toEqual({ error: '调用已中止' });
});
it('命中点在历史第二页，仍应带上紧邻的上下文', async () => {
  const { start, mem } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 502 });
  const w = await start({ window: 1 });
  for (let t = 2; t <= 502; t++) await mem.saveMessage(sessionId, reply(t, t === 502 ? '相邻记录' : '较早记录'));
  await w.live(503, '命中');
  const result = await w.recall();
  expect(result.results[0].text).toContain('命中');
  expect(result.results[0].context?.[0]?.text ?? '').toContain('相邻记录');
});
it('召回正文截断不能产生落单的代理项', async () => {
  const { start } = await setup();
  const w = await start({ chars: 2 });
  await w.live(2, '甲𠀀乙');
  const text = (await w.recall()).results[0].text;
  expect(text).not.toMatch(/[\ud800-\udfff]/u);
});
it('最低相似度为零表示不过滤，负余弦的唯一候选也应返回', async () => {
  const { start } = await setup();
  const w = await start({ score: -0.1 });
  await w.live(2, '唯一候选');
  expect((await w.recall()).results).toHaveLength(1);
});
it('回滚删除未补完记录后，后续新消息的进度应能前进', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await w.write(arrived(2, '尚未判定'));
  await w.rollback(2);
  await w.live(3, '新消息');
  expect(contents()).toEqual(['新消息']);
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(3);
});

it('全局清空同时撤掉等待中的向量任务，重启不补收已清消息', async () => {
  const { start, contents, mem } = await setup();
  await mem.saveMetadata('memory-vector-progress', 'other', { upTo: 1 });
  const w = await start({ block: '首条' });
  await mem.saveMessage('other', reply(2, '另一会话'));
  await mem.saveMessage('unlisted', reply(4, '未登记'));
  await w.live(2, '首条');
  await w.gate.entered;
  await w.live(3, '排队');
  await w.clear('all');
  expect((await mem.getMetadata('memory-vector-progress', 'unlisted'))?.upTo).toBe(4);
  w.gate.release();
  await flush();
  await w.stop();
  await start();
  expect(contents()).toEqual([]);
});

it('扫描取回前由实时事件补完的入站，在收录完成前挡住后续进度', async () => {
  const { start, mem, holdFirstPage, contents } = await setup();
  await mem.saveMessage(sessionId, arrived(2, '初稿'));
  await mem.saveMessage(sessionId, reply(3, '后续'));
  const page = holdFirstPage();
  const w = await start({ block: '定稿', concurrency: 2 });
  await page.entered;
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  page.release();
  await w.gate.entered;
  await flush();
  await w.stop();
  await start();
  expect(contents()).toContain('定稿');
});

it('清空时等已开始的向量写入完成再删除，等待期间的新消息照常收录', async () => {
  const { start, hold, contents, mem } = await setup();
  const writing = hold();
  const w = await start({ writing });
  await w.live(2, '在途');
  await writing.entered;
  const clear = w.clear();
  await flush();
  await w.live(3, '新消息');
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  writing.release();
  await clear;
  await flush();
  expect(contents()).toEqual(['新消息']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});
it('召回工具声明整数扩窗，拒绝负数并允许零窗口', async () => {
  const { start, mem } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  const w = await start({ window: 1 });
  await mem.saveMessage(sessionId, reply(1, '较早'));
  await mem.saveMessage(sessionId, reply(2, '相邻'));
  await w.live(3, '命中');
  expect(w.parameters).toMatchObject({ properties: { contextWindow: { type: 'integer' } } });
  expect(await w.recall(undefined, -1)).toMatchObject({ error: expect.stringContaining('非负整数') });
  const result = await w.recall(undefined, 0);
  expect(result).toMatchObject({ ok: true, results: [{ text: expect.stringContaining('命中') }] });
  expect(result.results[0].context).toBeUndefined();
  expect((await w.recall(undefined, 5)).results[0].context).toMatchObject([{ text: expect.stringContaining('相邻') }]);
});
it('召回工具拒绝仅有空白字符的查询', async () => {
  const { start } = await setup();
  const w = await start();
  expect(await w.recall(undefined, undefined, '  ')).toEqual({ error: 'query 不能为空' });
});
it('写入失败时告警标出会话与位置，进度越过失败项', async () => {
  const warn = vi.fn();
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '补收'));
  const w = await start({ warn, fail: true });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(`session=${sessionId}, timestamp=2`), expect.any(Error));
  warn.mockClear();
  await w.live(3, '实时');
  expect(contents()).toEqual([]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(`session=${sessionId}, timestamp=3`), expect.any(Error));
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

const REWRITES = 'memory-vector-rewrites';

it('嵌入服务停着时说的话：进度照样越过，下次启动补进向量库，补完不留重做记录', async () => {
  const { start, mem, contents } = await setup();
  const down = await start({ reject: () => true });
  await down.live(2, '停着时甲');
  await down.live(3, '停着时乙');
  expect(contents()).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
  await down.stop();

  await start();
  await flush();
  expect(contents().sort()).toEqual(['停着时乙', '停着时甲']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('改写时旧向量删掉之后新的写不进：下次启动写进改写后的正文', async () => {
  const { start, mem, contents } = await setup();
  const opts = { fail: false };
  const w = await start(opts);
  await w.live(2, '原文');
  opts.fail = true;
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  expect(contents()).toEqual([]);
  await w.stop();

  await start();
  await flush();
  expect(contents()).toEqual(['改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('嵌入服务恢复之后不用重启：下一条收录成功时，失败留着的几条接着各补一次', async () => {
  const { start, mem, contents } = await setup();
  let down = true;
  const w = await start({ reject: () => down });
  for (const [ts, content] of [
    [2, '甲'],
    [3, '乙'],
    [4, '丙'],
  ] as const)
    await w.live(ts, content);
  expect(await mem.listMetadata(REWRITES)).toHaveLength(3);
  down = false;
  await w.live(5, '恢复后');
  await flush();
  expect(contents()).toEqual(['恢复后', '甲', '乙', '丙']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('旧向量删掉之后新的写不进，这次运行里又写得进了：补进改写后的正文', async () => {
  const { start, mem, contents } = await setup();
  const opts = { fail: false };
  const w = await start(opts);
  await w.live(2, '原文');
  opts.fail = true;
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  opts.fail = false;
  await w.live(3, '新消息');
  await flush();
  expect(contents()).toEqual(['新消息', '改写后']);
});

it('嵌入服务一直拒收的一条：每次运行至多试两次，不挡别的消息，重做记录只有一份', async () => {
  const { start, mem, contents } = await setup();
  for (const run of [0, 1, 2]) {
    const embedded: string[] = [];
    const w = await start({ embedded, reject: text => text === '拒收' });
    if (run === 0) await w.live(2, '拒收');
    for (const i of [1, 2, 3]) await w.live(10 * (run + 1) + i, `第${run}次运行${i}`);
    await flush();
    expect(embedded.filter(text => text === '拒收')).toHaveLength(2);
    expect(await mem.listMetadata(REWRITES)).toHaveLength(1);
    expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 10 * (run + 1) + 3 });
    await w.stop();
  }
  expect(contents()).toHaveLength(9);
});

for (const tried of [1, 2]) {
  // 只清历史时记录留着：再做时历史里已没有这一条，收不到什么，记录随之去掉
  it.each([
    ['清空向量', 0],
    ['清历史', 1],
    ['回滚', 0],
    ['删会话', 0],
  ])(`失败过 ${tried} 次的一条，%s之后当场留 %i 条重做记录，恢复之后与重启之后都不再收录、不留记录`, async (action, left) => {
    const { start, mem, contents } = await setup();
    let down = true;
    const w = await start({ reject: text => down && text === '失败的' });
    await w.live(2, '失败的');
    if (tried === 2) await w.live(3, '成功的');
    expect(await mem.listMetadata(REWRITES)).toHaveLength(1);
    if (action === '清空向量') await w.clear();
    else if (action === '清历史') await w.clearHistory(['context']);
    else if (action === '回滚') await w.rollback(2);
    else await w.deleteSession();
    await flush();
    expect(await mem.listMetadata(REWRITES)).toHaveLength(left);

    down = false;
    await w.live(5, '之后');
    await w.stop();
    await start();
    await flush();
    expect(contents()).not.toContain('失败的');
    expect(contents()).toContain('之后');
    expect(await mem.listMetadata(REWRITES)).toEqual([]);
  });
}

it('改写时嵌入失败：旧向量留着，又收得进之后换成改写后的正文', async () => {
  const { start, mem, contents } = await setup();
  let down = false;
  const w = await start({ reject: () => down });
  await w.live(2, '原文');
  down = true;
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  expect(contents()).toEqual(['原文']);
  down = false;
  await w.live(3, '新消息');
  await flush();
  expect(contents()).toEqual(['新消息', '改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('失败的重做记录还在写时清空向量：写完随即删掉，恢复之后不再收录', async () => {
  const { start, mem, hold, contents } = await setup();
  let down = true;
  const w = await start({ reject: () => down });
  const writing = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns === REWRITES) await writing.wait();
    return save(ns, ...rest);
  });
  await w.live(2, '清掉的');
  await writing.entered;
  const cleared = w.clear();
  await flush();
  writing.release();
  await cleared;
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
  down = false;
  await w.live(3, '之后');
  await flush();
  expect(contents()).toEqual(['之后']);
});

it('失败时重做记录也写不进：进度停在这一条之前，下次启动从它读起', async () => {
  const { start, mem, contents } = await setup();
  const opts = { fail: true };
  const w = await start(opts);
  const save = mem.saveMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns === REWRITES) throw new Error('磁盘已满');
    return save(ns, ...rest);
  });
  await w.live(2, '写不进');
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  spy.mockRestore();
  await w.stop();
  await start();
  expect(contents()).toEqual(['写不进']);
});

it('失败时重做记录也写不进，这次运行里又写得进了：补收之后进度接着走', async () => {
  const { start, mem, contents } = await setup();
  const opts = { fail: true };
  const w = await start(opts);
  const save = mem.saveMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns === REWRITES) throw new Error('磁盘已满');
    return save(ns, ...rest);
  });
  await w.live(2, '写不进');
  spy.mockRestore();
  opts.fail = false;
  await w.live(3, '恢复后');
  await flush();
  expect(contents()).toEqual(['恢复后', '写不进']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

/** 重做记录写不进（记忆后端的盘满了），交回恢复 */
function rejectRewrites(mem: MemoryService) {
  const save = mem.saveMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns === REWRITES) throw new Error('磁盘已满');
    return save(ns, ...rest);
  });
  return () => spy.mockRestore();
}

it.each([
  { fails: '嵌入失败', opts: { reject: (text: string) => text === '改写后' }, left: ['原文'] },
  { fails: '旧向量删掉之后新的写不进', opts: { fail: true }, left: [] },
])('改写时$fails、重做记录也写不进：恢复之后停下，下次启动照样补上', async ({ opts: broken, left }) => {
  const { start, mem, contents } = await setup();
  const opts = {};
  const w = await start(opts);
  await w.live(2, '原文');
  Object.assign(opts, broken);
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  expect(contents()).toEqual(left);
  recover();
  await w.stop();
  expect(contents()).toEqual(left);

  await start();
  await flush();
  expect(contents()).toEqual(['改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('清空途中停下、没清成，重做记录这时才写得进：停下等它写完，下次启动照样补上', async () => {
  const { start, mem, hold, contents } = await setup();
  const w = await start({ reject: text => text === '改写后' });
  await w.live(2, '原文');
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  recover();
  const reading = hold();
  vi.spyOn(mem, 'getFullHistory').mockImplementationOnce(async () => {
    await reading.wait();
    throw new Error('读取失败');
  });
  const results: HookContextMap['memory:clear']['results'] = [];
  const clearing = w.host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['vector'], results });
  await reading.entered;
  const stopped = vi.fn();
  const stopping = w.stop().then(stopped);
  const saving = hold();
  const save = mem.saveMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'saveMetadata').mockImplementation(async (...args) => {
    await saving.wait();
    return save(...args);
  });
  reading.release();
  await saving.entered;
  await flush();
  expect(stopped).not.toHaveBeenCalled();
  saving.release();
  await Promise.all([clearing, stopping]);
  spy.mockRestore();
  expect(results).toMatchObject([{ source: 'vector', success: false }]);

  await start();
  await flush();
  expect(contents()).toEqual(['改写后']);
});

it('两个会话的清空同时在做时停下：后开始的先做完，也等先开始的做完', async () => {
  const { start, hold } = await setup();
  const w = await start();
  const store = w.host.services.use.get(vectorstore)!;
  const saving = hold();
  vi.spyOn(store, 'save').mockImplementationOnce(() => saving.wait());
  const first = w.clear();
  await saving.entered;
  await w.clear('session', 'webui:other');
  const stopped = vi.fn();
  const stopping = w.stop().then(stopped);
  await flush();
  expect(stopped).not.toHaveBeenCalled();
  saving.release();
  await Promise.all([first, stopping]);
});

it('改写通知到时重做记录写不进，嵌入失败时已经写得进：当场记下，不等停下；之后补上时一并删掉', async () => {
  const { start, mem, hold, contents } = await setup();
  const w = await start();
  await w.live(2, '原文');
  const request = hold();
  vi.spyOn(w.host.services.use.get(embedding)!, 'embed').mockImplementationOnce(async () => {
    await request.wait();
    throw new Error('嵌入失败');
  });
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  recover();
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
  request.release();
  await flush();
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, timestamp: 2 }]);
  await w.live(3, '又收得进了');
  await flush();
  expect(contents()).toEqual(['又收得进了', '改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('重做记录写进了的改写，嵌入一直失败：停下、重启与再停下都不重写那份记录', async () => {
  const { start, mem } = await setup();
  let down = false;
  const w = await start({ reject: () => down });
  await w.live(2, '原文');
  down = true;
  const save = vi.spyOn(mem, 'saveMetadata');
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  await w.stop();
  const again = await start({ reject: () => true });
  await again.stop();
  expect(save.mock.calls.filter(([ns]) => ns === REWRITES)).toHaveLength(1);
});

it.each(['在途', '排着'])('%s的改写重做记录没写进：停下时再写一次，下次启动照样补上', async state => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: state === '在途' ? '改写后' : '占着' });
  await w.live(2, '原文');
  if (state === '排着') await w.live(3, '占着');
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  recover();
  await w.stop();
  expect(contents()).toEqual(['原文']);

  await start();
  await flush();
  expect(contents()).toContain('改写后');
  expect(contents()).not.toContain('原文');
});

it('重做记录没写进的改写在停下期间写完：不再留重做记录', async () => {
  const { start, mem, hold, contents } = await setup();
  const writing = hold();
  const w = await start();
  await w.live(2, '原文');
  await w.stop();
  const slow = await start({ writing });
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await slow.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await writing.entered;
  recover();
  const stopped = slow.stop();
  await flush();
  writing.release();
  await stopped;
  expect(contents()).toEqual(['改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('重做记录没写进的改写失败后被回滚：停下时不再记', async () => {
  const { start, mem } = await setup();
  let down = false;
  const w = await start({ reject: () => down });
  await w.live(2, '原文');
  down = true;
  const recover = rejectRewrites(mem);
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  recover();
  await w.rollback(2);
  await w.stop();
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('先到的改写写进度较慢，后到的正文仍最后落定', async () => {
  const { start, mem, hold, contents } = await setup();
  const w = await start();
  await w.live(2, '初始');
  const first = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await first.wait();
    return save(...args);
  });
  const rewrite = async (content: string) => {
    await mem.replaceMessageAt(sessionId, 2, content, {});
    await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, content)] });
  };
  const recorded = vi.fn();
  const a = rewrite('第一次').then(recorded);
  await first.entered;
  const b = rewrite('第二次');
  await flush();
  expect(recorded).not.toHaveBeenCalled();
  expect(contents()).toEqual(['初始']);
  first.release();
  await Promise.all([a, b]);
  await flush();
  expect(contents()).toEqual(['第二次']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('读页期间收到同一条写入事件，读回后只收录一次', async () => {
  const { start, mem, holdFirstPage, contents, entries } = await setup();
  const message = reply(2, '刚落库');
  await mem.saveMessage(sessionId, message);
  const page = holdFirstPage();
  const w = await start();
  await page.entered;
  await w.bus.emit('message-archive:written', { sessionId, message });
  await flush();
  expect(entries).toEqual([]);
  page.release();
  await flush();
  expect(contents()).toEqual(['刚落库']);
});

it('补收等待空位时清空向量，空位出现后不再写入这一页', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '首条'));
  await mem.saveMessage(sessionId, reply(3, '等待空位'));
  const w = await start({ block: '首条' });
  await w.gate.entered;
  await w.clear();
  w.gate.release();
  await flush();
  expect(contents()).toEqual([]);
});

it('只清向量时，尚未启动读取的会话也把进度记到历史末尾', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMessage('other', reply(2, '存量'));
  const w = await start();
  await w.clear('session', 'other');
  expect(await mem.getMetadata('memory-vector-progress', 'other')).toEqual({ upTo: 2 });
  await w.write(reply(3, '新消息'), mem, 'other');
  await flush();
  expect(contents()).toEqual(['新消息']);
});

it('删除会话并清空历史与向量后不留下此会话的补收进度', async () => {
  const { mem, start, contents } = await setup();
  const w = await start();
  await w.live(2, '已删');
  await w.bus.emit('session:deleted', sessionId);
  await w.clearHistory();
  expect(await mem.listSessions()).toEqual([]);
  expect(contents()).toEqual([]);
  expect(await mem.listMetadataKeys('memory-vector-progress')).toEqual([]);
});

it('会话在等待启动补收时被删除，轮到时跳过', async () => {
  const { start, mem, waitForTurn } = await setup();
  const page = await waitForTurn();
  const w = await start();
  await page.entered;
  await w.bus.emit('session:deleted', sessionId);
  page.release();
  await flush();
  expect(vi.mocked(mem.readEntries).mock.calls.map(([sid]) => sid)).toEqual(['first']);
});

it('删除一个会话不清其他会话的补收进度', async () => {
  const { mem, start } = await setup();
  await mem.saveMetadata('memory-vector-progress', 'other', { upTo: 5 });
  const w = await start();
  await w.live(2, '移除');
  await w.bus.emit('session:deleted', sessionId);
  expect(await mem.listMetadataKeys('memory-vector-progress')).toEqual(['other']);
});

it('换记忆后端时不能用旧后端上已读完的状态越过新后端的存量', async () => {
  const { start, contents } = await setup();
  const { mem: b } = await setup();
  await b.saveMessage(sessionId, reply(2, '乙的存量'));
  const w = await start();
  await w.provideMemory(b, 'other');
  await w.live(3, '乙的新消息', b);
  expect([(await b.getMetadata('memory-vector-progress', sessionId))?.upTo, contents().sort()]).toEqual([
    3,
    ['乙的新消息', '乙的存量'].sort(),
  ]);
});

it('补收读过旧正文后等待队列，此时到来的改写不能被旧正文盖回去', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '占位'));
  await mem.saveMessage(sessionId, reply(3, '旧正文'));
  const w = await start({ block: '占位' });
  await w.gate.entered;
  await mem.replaceMessageAt(sessionId, 3, '新正文', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(3, '新正文')] });
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['占位', '新正文']);
});

it('只清历史时保留会话的已存进度', async () => {
  const { start, mem } = await setup();
  const w = await start();
  await w.live(2, '已收录');
  await w.clearHistory(['context']);
  expect(await mem.getHistory(sessionId)).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});
it('只清历史时被清掉的待补入站不应永久挡住后续收录进度', async () => {
  const { mem, start, contents } = await setup();
  const w = await start();
  await w.write(arrived(2, '等待识别'));
  await w.clearHistory(['context']);
  await w.live(3, '清空后');
  expect(contents()).toEqual(['清空后']);
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(3);
});

it('召回扩窗取前后相邻消息，不能跳过隔夜的直接邻居', async () => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await mem.saveMessage(sessionId, { role: 'notice', timestamp: 1, content: '前一条' });
  await mem.saveMessage(sessionId, { role: 'system', timestamp: 2, content: '内部投递回报' });
  await w.live(86400001, '命中');
  await mem.saveMessage(sessionId, { role: 'notice', timestamp: 2 * 86400000 + 1, content: '后一条' });
  const output = JSON.stringify(await w.recall());
  expect(output).toContain('命中');
  expect(output).toContain('前一条');
  expect(output).not.toContain('内部投递回报');
  expect(output).toContain('后一条');
});

it('入站已判定但识别未完成时启用向量记忆，最终正文仍需被收录', async () => {
  const { mem, start, contents } = await setup();
  const initial = { role: 'user' as const, content: '图片等待识别', timestamp: 2 };
  await mem.saveMessage(sessionId, initial);
  const w = await start();
  await mem.replaceMessageAt(sessionId, 2, '图片描述已补齐', {});
  await w.bus.emit('inbound:message:archived', {
    sessionId,
    incoming: { sessionId, platform: 'webui', content: initial.content },
    archivedMessage: { ...initial, content: '图片描述已补齐' },
  });
  await flush();
  expect(contents()).toEqual(['图片描述已补齐']);
});
it('相邻记录的时间戳大到加一不变时，扩窗应能结束', async () => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await w.live(2 ** 53 - 2, '命中');
  await mem.saveMessage(sessionId, { role: 'notice', timestamp: 2 ** 53, content: '坏时间' });
  const controller = new AbortController();
  const cursors: number[] = [];
  const range = mem.readEntries.bind(mem);
  mem.readEntries = async (...args) => {
    cursors.push(args[1].after!);
    // 发现分页停在原地时中止，避免挂住用例。
    if (new Set(cursors).size < cursors.length) controller.abort();
    return range(...args);
  };
  const output = await w.recall(controller.signal);
  expect(output.results[0].text).toContain('命中');
  expect(JSON.stringify(output)).not.toContain('坏时间');
  expect(cursors.length).toBeGreaterThan(0);
  expect(cursors).toEqual([...new Set(cursors)]);
});

it('切换记忆后端后，前一家已读到的页和在途向量化不能写进后一家的进度', async () => {
  const { mem, start, contents } = await setup();
  const { mem: other } = await setup();
  await mem.saveMessage(sessionId, reply(2, '在途'));
  await mem.saveMessage(sessionId, reply(3, '排队'));
  await other.saveMessage(sessionId, reply(2, '乙'));
  const w = await start({ block: '在途' });
  await w.gate.entered;
  await w.provideMemory(other);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['乙']);
  expect((await other.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(2);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
});
it('会话删除时撤销在途向量化，进度不能被迟到结果重建', async () => {
  const { mem, start, contents } = await setup();
  const w = await start({ block: '在途' });
  await w.live(2, '在途');
  await w.gate.entered;
  await w.bus.emit('session:deleted', sessionId);
  w.gate.release();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadataKeys('memory-vector-progress')).toEqual([]);
});
it('同毫秒发言只命中第三条时，主动召回从这条向两侧取邻居', async () => {
  const { mem, start, contents, entries } = await setup();
  const rows = ['首条', '前邻', '命中', '后邻'].map((content, i) =>
    entry({ role: 'user', content, timestamp: i < 3 ? 2 : 3 }),
  );
  await mem.appendEntries(sessionId, rows);
  const w = await start({ window: 1 });
  expect(contents()).toEqual(['首条', '前邻', '命中', '后邻']);
  entries.splice(0, entries.length, entries[2]);
  expect((await w.recall()).results).toMatchObject([
    {
      text: expect.stringContaining('命中'),
      context: [{ text: expect.stringContaining('前邻') }, { text: expect.stringContaining('后邻') }],
    },
  ]);
});

it('同毫秒两条回复的可见正文相同，只命中后一条时按写入位置取邻居', async () => {
  const { mem, start, entries } = await setup();
  const repeated = { ...reply(2, '原始内容'), metadata: { visibleContent: '  相同  ' } };
  await mem.appendEntries(sessionId, [repeated, reply(2, '中间'), repeated, reply(3, '结尾')].map(entry));
  const w = await start({ window: 1 });
  entries.splice(0, entries.length, entries[2]);
  expect((await w.recall()).results).toMatchObject([
    {
      text: expect.stringContaining('相同'),
      context: [{ text: expect.stringContaining('中间') }, { text: expect.stringContaining('结尾') }],
    },
  ]);
});

it('同毫秒同正文缺少写入位置时，按收录角色和发言人定位，跳过未定稿消息', async () => {
  const { mem, start, entries } = await setup();
  const hit = { role: 'user' as const, timestamp: 2, content: '同文', metadata: { userId: 'u1' } };
  const group = [
    { ...hit, metadata: { ...hit.metadata, arrived: true } },
    { ...hit, role: 'assistant' as const },
    { ...hit, metadata: { userId: 'u2' } },
    reply(2, '前邻'),
    hit,
    reply(3, '后邻'),
  ];
  await mem.appendEntries(sessionId, group.map(entry));
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 3 });
  const { metadata, ...message } = hit;
  entries.push({ sessionId, ...message, ...metadata });
  const w = await start({ window: 1 });
  expect((await w.recall()).results[0].context).toMatchObject([
    { text: expect.stringContaining('前邻') },
    { text: expect.stringContaining('后邻') },
  ]);
});

it('同毫秒找不到匹配时，主动扩窗以第一条用户消息定位邻居，命中正文仍取自向量', async () => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await w.live(2, '命中');
  await mem.replaceMessageAt(sessionId, 2, '修改后的正文', {});
  await mem.saveMessage(sessionId, { role: 'user', timestamp: 2, content: '同刻发言' });
  await mem.saveMessage(sessionId, { role: 'user', timestamp: 2, content: '下一条' });
  const result = await w.recall();
  expect(result.results[0].text).toContain('命中');
  expect(result.results[0].context).toMatchObject([
    { role: 'assistant' },
    { role: 'user', text: expect.stringContaining('下一条') },
  ]);
});

it.each([2 ** 53, 2.5])('邻居时间戳 %s 非法时，召回只保留命中并停止翻页', async timestamp => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await w.live(2, '命中');
  const read = vi
    .spyOn(mem, 'readEntries')
    // 先看命中还在不在历史里
    .mockResolvedValueOnce([entry(reply(2, '命中'))])
    .mockResolvedValueOnce([reply(2, '命中'), reply(timestamp, '坏时间')].map(entry));
  const result = await w.recall();
  expect(result.results[0].text).toContain('命中');
  expect(result.results[0].context).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(2);
});

it('召回读完第一页后切换后端，后续页和回合截断点仍取自开始时的后端', async () => {
  const { mem, start, holdFirstPage } = await setup();
  const { mem: other } = await setup();
  await other.saveMessage(sessionId, reply(3, '乙后文'));
  await other.saveMetadata('memory-vector-progress', sessionId, { upTo: 3 });
  const w = await start({ window: 1 });
  await mem.saveMessage(sessionId, arrived(1, '甲前文'));
  await mem.saveMessage(sessionId, turn(2, 2));
  await w.live(2, '命中');
  const page = holdFirstPage();
  const result = w.recall();
  await page.entered;
  await w.provideMemory(other);
  page.release();
  expect((await result).results).toMatchObject([
    {
      text: expect.stringContaining('命中'),
      context: [{ text: expect.stringContaining('甲前文') }],
    },
  ]);
});

it.each(['期间', '之后'])('检索%s切换后端，每次召回按开始时的模型标记筛选', async when => {
  const { mem, start, entries, hold } = await setup();
  const { mem: other } = await setup();
  await mem.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:A' });
  await other.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:B' });
  entries.push({ sessionId, timestamp: 2, content: '存量' });
  const search = when === '期间' ? hold() : undefined;
  const w = await start({ search });
  const result = w.recall();
  await (search?.entered ?? result);
  await w.provideMemory(other);
  search?.release();
  expect((await result).results).toHaveLength(1);
  expect((await w.recall()).results).toHaveLength(0);
});

it('全局清向量期间切换后端，模型标记与进度清理落在同一家', async () => {
  const { mem, start, hold } = await setup();
  const { mem: other } = await setup();
  await mem.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:A' });
  await other.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:B' });
  const w = await start();
  const gate = hold();
  vi.spyOn(w.host.services.use.get(vectorstore)!, 'clear').mockImplementationOnce(gate.wait);
  const clearing = w.clear('all');
  await gate.entered;
  await w.provideMemory(other);
  gate.release();
  await clearing;
  expect(await mem.getMetadata('memory-vector', 'legacy-model')).toBeUndefined();
  expect(await other.getMetadata('memory-vector', 'legacy-model')).toEqual({ modelId: 'test:B' });
});

for (const clear of [false, true]) {
  it(clear ? '只清向量并重载后，迟到的识图结果不应重建向量' : '跨重载补齐正文应替换初稿', async () => {
    const { mem, start, contents } = await setup();
    const initial = { role: 'user' as const, content: '初稿', timestamp: 2 };
    await mem.saveMessage(sessionId, initial);
    const w = await start();
    expect(contents()).toEqual(['初稿']);
    if (clear) await w.clear();
    await w.stop();
    expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(2);
    const next = await start();
    expect(contents()).toEqual(clear ? [] : ['初稿']);
    await mem.replaceMessageAt(sessionId, 2, '定稿', {});
    await next.bus.emit('inbound:message:archived', {
      sessionId,
      incoming: {
        sessionId,
        platform: 'webui',
        content: initial.content,
        attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
      },
      archivedMessage: { ...initial, content: '定稿' },
    });
    await flush();
    expect(contents()).toEqual(clear ? [] : ['定稿']);
  });
}

it.each([true, false])('恢复等空位时正文变化，只收录最新内容，是否同时通知改写 %s', async notify => {
  const { mem, start, contents, entries } = await setup();
  for (const [timestamp, content] of [
    [2, '占位'],
    [3, '旧'],
  ] as const) {
    await mem.saveMessage(sessionId, reply(timestamp, content));
    entries.push({ sessionId, timestamp, content });
    await mem.saveMetadata('memory-vector-rewrites', String(timestamp), { sessionId, timestamp });
  }
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 3 });
  const embedded: string[] = [];
  const w = await start({ block: '占位', embedded });
  await w.gate.entered;
  await mem.replaceMessageAt(sessionId, 3, '新', {});
  if (notify) await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(3, '新')] });
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['占位', '新']);
  expect(embedded).toEqual(['占位', '新']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it.each(['排队', '在途'])('换后端时取消%s改写，回到原后端应能恢复它', async state => {
  const { mem, start, contents } = await setup();
  const { mem: other } = await setup();
  const w = await start({ block: state === '排队' ? '占位' : '新' });
  await w.live(2, '旧');
  if (state === '排队') await w.live(3, '占位');
  await mem.replaceMessageAt(sessionId, 2, '新', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新')] });
  await w.gate.entered;
  expect(await mem.listMetadata('memory-vector-rewrites')).toHaveLength(1);
  await w.provideMemory(other);
  w.gate.release();
  await flush();
  await w.stop();
  await start();
  expect({ pending: await mem.listMetadata('memory-vector-rewrites'), contents: contents() }).toEqual({
    pending: [],
    contents: state === '排队' ? ['新', '占位'] : ['新'],
  });
});

it('空库也应返回实际检索范围', async () => {
  const { start } = await setup();
  const w = await start();
  expect(await w.recall()).toEqual({
    ok: true,
    query: '检索',
    sessions: ['current'],
    results: [],
    message: '向量库为空',
  });
});

it('四倍条数的输入裁到4000字符，拼接的字符总数应在八倍以内', async () => {
  const { start } = await setup();
  const w = await start();
  const all = w.app.bind({ contributions }).contributions.use.collect('agent:prompt');
  const spec = all.find(v => v.spec.id === 'memory-vector')!.spec;
  async function measure(n: number) {
    const archived = { role: 'user' as const, content: 'x'.repeat(40) };
    const inputs = Array.from({ length: n }, () => ({
      archived,
      message: { sessionId, platform: 'webui', content: archived.content },
    }));
    const join = vi.spyOn(Array.prototype, 'join');
    try {
      await spec.build({ sessionId, inputs, messages: [], platform: 'webui', dryRun: false, tools: new Set() });
      return join.mock.results.reduce(
        (sum, r) =>
          sum +
          (r.type === 'return' && typeof r.value === 'string' && r.value.startsWith(archived.content)
            ? r.value.length
            : 0),
        0,
      );
    } finally {
      join.mockRestore();
    }
  }
  const small = await measure(200);
  const large = await measure(800);
  expect(large, JSON.stringify({ small, large })).toBeLessThanOrEqual(8 * small);
});

it('异常的未来时间戳不能把召回分数变成 null', async () => {
  const { start, mem } = await setup();
  await mem.saveMessage(sessionId, reply(1000000000000000, '异常日期'));
  const w = await start();
  const result = await w.recall();
  expect(result.results).toMatchObject([{ score: 1 }]);
});

it('进度里非整数毫秒不能跳过下一条尚未收录的消息', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 1.5 });
  await mem.saveMessage(sessionId, reply(2, '第一条'));
  await mem.saveMessage(sessionId, reply(3, '第二条'));
  await start();
  expect({ contents: contents(), progress: await mem.getMetadata('memory-vector-progress', sessionId) }).toEqual({
    contents: ['第一条', '第二条'],
    progress: { upTo: 3 },
  });
});

it('存量条目被模型筛选排除时，空结果也包含实际范围', async () => {
  const { start, entries } = await setup();
  entries.push({ sessionId, timestamp: 2, content: '其他模型', modelId: 'test:B' });
  const w = await start();
  expect(await w.recall()).toMatchObject({ ok: true, results: [], sessions: ['current'], message: '无命中' });
});

it('首次启用时间不是安全整数时重新记下启用时刻，不补收之前的历史', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMetadata('memory-vector', 'progress-floor', { at: 1.5 });
  await mem.saveMessage(sessionId, reply(2, '早于启用'));
  const before = Date.now();
  await start();
  expect(contents()).toEqual([]);
  expect((await mem.getMetadata('memory-vector', 'progress-floor'))?.at).toBeGreaterThanOrEqual(before);
});

it.each(['清空', '删会话'])('%s 作废在途改写时移除恢复记录', async action => {
  const { mem, start } = await setup();
  const w = await start({ block: '新' });
  await w.live(2, '原文');
  await mem.replaceMessageAt(sessionId, 2, '新', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新')] });
  await w.gate.entered;
  if (action === '清空') await w.clear();
  else await w.deleteSession();
  w.gate.release();
  await flush();
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('读取落库进度期间收到上一轮已收录的写入事件，不重复入库', async () => {
  const { start, mem, entries, holdMetadataRead } = await setup();
  const message = reply(2, '原文');
  await mem.saveMessage(sessionId, message);
  entries.push({ sessionId, ...message });
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  const gate = holdMetadataRead();
  const w = await start();
  await gate.entered;
  const event = w.bus.emit('message-archive:written', { sessionId, message });
  await flush();
  gate.release();
  await event;
  await flush();
  expect(entries).toMatchObject([{ sessionId, ...message, modelId: 'test:A' }]);
});

async function seedRewrite(mem: MemoryService) {
  await mem.saveMessage(sessionId, reply(2, '初稿'));
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  await mem.saveMetadata('memory-vector-rewrites', '2', { sessionId, timestamp: 2 });
}

async function recoveringRewrite() {
  const { mem, start, entries, holdFirstPage, contents } = await setup();
  await seedRewrite(mem);
  entries.push({ sessionId, timestamp: 2, content: '初稿' });
  const page = holdFirstPage(true);
  const embedded: string[] = [];
  const w = await start({ embedded });
  await page.entered;
  return { w, page, mem, embedded, contents };
}

it('恢复读正文期间收到改写，只向量化新正文', async () => {
  const { w, page, mem, embedded, contents } = await recoveringRewrite();
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '定稿')] });
  page.release();
  await flush();
  expect(contents()).toEqual(['定稿']);
  expect(embedded).toEqual(['定稿']);
});

it('改写恢复占用并发位时，新写入的消息在空位出现后读取最新正文', async () => {
  const { w, page, mem, contents } = await recoveringRewrite();
  await w.live(3, '占位');
  await mem.replaceMessageAt(sessionId, 3, '定稿', {});
  page.release();
  await flush();
  expect(contents()).toEqual(['初稿', '定稿']);
});

it('切换记忆后端后重新报告存量标记读写失败和模型不匹配', async () => {
  const { mem, start, entries } = await setup();
  const { mem: other } = await setup();
  entries.push({ sessionId, timestamp: 2, modelId: 'test:B', content: '另一模型' });
  const warn = vi.fn();
  const w = await start({ warn });
  vi.spyOn(mem, 'getMetadata').mockRejectedValueOnce(new Error('读失败'));
  await w.recall();
  await w.provideMemory(other);
  await flush();
  vi.spyOn(other, 'getMetadata').mockRejectedValueOnce(new Error('读失败'));
  await w.recall();
  for (const text of ['存量向量的模型标记失败', '检索时已排除']) {
    expect(warn.mock.calls.filter(([message]) => String(message).includes(text))).toHaveLength(2);
  }
});

it('消息正在向量化且进度尚未落库时，迟到的写入通知不重复收录', async () => {
  const { mem, start, contents } = await setup();
  const message = reply(2, '存量');
  await mem.saveMessage(sessionId, message);
  const w = await start({ block: '存量' });
  await w.gate.entered;
  await w.bus.emit('message-archive:written', { sessionId, message });
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['存量']);
});

it('前一后端结束恢复时，后一后端正在恢复的改写仍由实时事件接手', async () => {
  const a = await setup();
  const b = await setup();
  for (const { mem } of [a, b]) await seedRewrite(mem);
  const first = a.holdFirstPage(true);
  const second = b.holdFirstPage(true);
  const embedded: string[] = [];
  const w = await a.start({ embedded });
  await first.entered;
  w.host.provide.use(memory, b.mem, { priority: 10, entryId: 'b' });
  await second.entered;
  first.release();
  await flush();
  await b.mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '定稿')] });
  second.release();
  await flush();
  expect(embedded).toEqual(['定稿']);
});

it.each(['回滚', '改写', '清空'])('进度尚未读回时收到的收录事件仍受后续%s约束', async action => {
  const { start, mem, contents, holdMetadataRead } = await setup();
  const gate = holdMetadataRead();
  const w = await start({ concurrency: 2 });
  await gate.entered;
  const live = w.live(2, '原文');
  await flush();
  expect(await mem.countHistory(sessionId)).toBe(1);
  let clearing: Promise<void> | undefined;
  if (action === '回滚') {
    await mem.deleteMessagesByTimestamps(sessionId, [2]);
    clearing = w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  } else if (action === '改写') {
    await mem.replaceMessageAt(sessionId, 2, '新正文', {});
    clearing = w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新正文')] });
  } else clearing = w.clear();
  await flush();
  expect(contents()).toEqual([]);
  gate.release();
  await Promise.all([live, clearing]);
  await flush();
  expect(contents()).toEqual(action === '改写' ? ['新正文'] : []);
});

it('没有记忆后端时写入与改写事件都不能提供收录正文', async () => {
  const { start, contents } = await setup();
  const w = await start({ withoutMemory: true });
  await w.live(2, '原文');
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新正文')] });
  await flush();
  expect(contents()).toEqual([]);
});

it('消息改写成空白时删除已有向量，召回不再返回原文', async () => {
  const { start, mem, contents } = await setup();
  const embedded: string[] = [];
  const warn = vi.fn();
  const w = await start({ embedded, warn });
  await w.live(2, '原文');
  expect(contents()).toEqual(['原文']);
  expect(await mem.replaceMessageAt(sessionId, 2, ' ', {})).toBe(1);
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, ' ')] });
  await flush();
  expect(embedded).toEqual(['原文']);
  expect(warn).not.toHaveBeenCalled();
  expect((await w.recall()).results).toEqual([]);
});

const arrived = (timestamp: number, content = '未定稿') => ({
  role: 'user' as const,
  content,
  timestamp,
  metadata: { arrived: true },
});
const turn = (timestamp: number, from: number) => ({
  role: 'system' as const,
  content: '',
  timestamp,
  metadata: { turnRecord: { from, outcome: 'silent' } },
});

it('补收跳过已判定不交付的入站，重启后不重复收录后续回复', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, arrived(2));
  await mem.saveMessage(sessionId, { ...reply(4, '答'), metadata: { turnRecord: { from: 3, outcome: 'replied' } } });
  const first = await start();
  expect(contents()).toEqual(['答']);
  await first.stop();
  const embedded: string[] = [];
  await start({ embedded });
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
  expect(embedded).toEqual([]);
});

it('实时截断点只放行更早的未定稿入站，等于截断点的仍挡住进度', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  for (const message of [arrived(2), arrived(3), arrived(4), arrived(5), turn(6, 3)]) await w.write(message);
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  await w.write(turn(7, 4));
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
  await w.write(turn(8, 6));
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 8 });
  await w.inbound({ role: 'user', content: '迟到', timestamp: 2 });
  await flush();
  expect(contents()).toEqual([]);
});

it('补收读回未定稿入站与定稿事件同时到达，收录一次并更新进度', async () => {
  const { start, mem, contents } = await setup();
  const page = deferred<ReturnType<typeof entry>[]>();
  vi.spyOn(mem, 'readEntries').mockReturnValueOnce(page.promise);
  const w = await start();
  await mem.saveMessage(sessionId, { role: 'user', timestamp: 2, content: '定稿' });
  page.resolve([entry(arrived(2))]);
  await w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  await flush();
  expect(contents()).toEqual(['定稿']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it.each([2, 3])('补收读页期间写下截断点 3，按入站时间戳 %i 推进进度', async timestamp => {
  const { start, mem, holdFirstPage, contents } = await setup();
  await mem.saveMessage(sessionId, arrived(timestamp));
  const gate = holdFirstPage();
  const w = await start();
  await gate.entered;
  await w.write(turn(4, 3));
  gate.release();
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: timestamp === 2 ? 4 : 2 });
  expect(contents()).toEqual([]);
});

it('截断点不能越过正在收录的定稿，排队的回复照常写入', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '定稿' });
  await w.write(arrived(2));
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  await w.write(turn(3, 3));
  await w.gate.entered;
  await w.live(4, '排队');
  await w.write(turn(5, 4));
  await flush();
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(1);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['定稿', '排队']);
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(5);
});

it('进度尚未读回，回滚与迟到通知不挡住队满后的进度', async () => {
  const { start, mem, holdMetadataRead, contents } = await setup();
  const gate = holdMetadataRead();
  const w = await start({ max: 1 });
  await gate.entered;
  const late = w.live(2, '迟到');
  await flush();
  await mem.deleteMessagesByTimestamps(sessionId, [2]);
  const deleted = w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  const events = [w.live(3, '在途'), w.live(4, '排队'), w.live(5, '队满')];
  await flush();
  gate.release();
  await Promise.all([late, deleted, ...events]);
  await flush();
  expect(contents()).toEqual(['在途', '排队', '队满']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it('等进度的消息遇到后端切换，不能放行新后端同一位置的入站', async () => {
  const a = await setup();
  const b = await setup();
  const gate = a.holdMetadataRead();
  const w = await a.start({ max: 1 });
  await gate.entered;
  const events = [w.live(2, '在途'), w.live(3, '同一位置'), w.live(4, '排队')];
  await flush();
  await b.mem.saveMessage(sessionId, arrived(3));
  await w.provideMemory(b.mem);
  await flush();
  expect(await b.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  gate.release();
  await Promise.all(events);
  await flush();
  expect(await b.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it.each(['回滚', '清空'])('清历史后按原位置重写的消息被%s，迟到的归档事件不再收录', async action => {
  const { start, contents } = await setup();
  const w = await start();
  await w.live(4, '已收录');
  await w.clearHistory(['context']);
  const message = { role: 'user' as const, timestamp: 2, content: '定稿' };
  await w.write(message);
  if (action === '回滚') await w.rollback(2);
  else await w.clear();
  await w.inbound(message);
  await flush();
  expect(contents()).not.toContain('定稿');
});

it.each(['读入', '按顺序定稿'])('未补完入站%s时条数增加四倍，进度维护耗时不超过八倍', async phase => {
  const { mem } = await setup();
  const store = {
    deleteByFilter: async () => 0,
    add: async () => {},
    save: async () => {},
    size: async () => 0,
    search: async () => [],
    list: async () => [],
    clear: async () => {},
  };
  async function measure(n: number) {
    await mem.deleteMetadata('memory-vector-progress', sessionId);
    const rows = Array.from({ length: n }, (_, i) => arrived(i + 2));
    const tracker = progress.createProgress({
      memory: wrapMemory(mem, {
        readEntries: async (_id: string, { after, limit }: { after: number; limit: number }) =>
          limit === 1 ? [entry(reply(after + 1, '定稿'))] : after === 0 ? rows.map(entry) : [],
      }),
      store: () => store,
      listSessions: () => [sessionId],
      indexable: () => true,
      embed: async () => undefined,
      concurrency: 1,
      maxQueueSize: 500,
      logger: silentLogger(),
      signal: new AbortController().signal,
      backendSignal: new AbortController().signal,
    });
    let start = performance.now();
    await tracker.start();
    if (phase === '按顺序定稿') {
      start = performance.now();
      for (const { timestamp } of rows) {
        await tracker.finalized(sessionId, timestamp);
      }
    }
    await flush();
    const elapsed = performance.now() - start;
    expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: phase === '读入' ? 1 : n + 1 });
    return elapsed;
  }
  await measure(4000);
  const median = async (n: number) => [await measure(n), await measure(n), await measure(n)].sort((a, b) => a - b)[1];
  const small = await median(4000);
  const large = await median(16000);
  expect(large, `4000 条 ${small} ms，16000 条 ${large} ms`).toBeLessThanOrEqual(8 * small);
});

it.each([0.5, 1, 1.5, 0, -1])('队列上限 %s 时按空位读页，放行后全部按顺序入库', async max => {
  const { start, mem, contents } = await setup();
  for (let i = 1; i <= 5; i++) await mem.saveMessage(sessionId, reply(i, String(i)));
  const read = mem.readEntries.bind(mem);
  const starts: number[] = [];
  vi.spyOn(mem, 'readEntries').mockImplementation(async (...args) => {
    if (args[1].limit !== 1) starts.push(args[1].after! + 1);
    return (await read(...args)).slice(0, 1);
  });
  const w = await start({ max, block: '1' });
  expect(starts).toEqual(max <= 0 ? [1, 2, 3, 4, 5, 6] : max <= 1 ? [1, 2] : [1, 2, 3]);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['1', '2', '3', '4', '5']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it('事件只提供位置，收录按历史正文，忽略没有历史的写入和归档', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await mem.saveMessage(sessionId, reply(2, '实际内容'));
  await w.bus.emit('message-archive:written', { sessionId, message: reply(2, '通知内容') });
  await w.bus.emit('message-archive:written', { sessionId, message: reply(3, '未写入') });
  await w.bus.emit('assistant:message:archived', { sessionId, message: reply(3, '未写入') });
  await flush();
  expect(contents()).toEqual(['实际内容']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it.each([2, 3])('游标在 %i 时回滚位置 2，重新写入相同位置按插入恢复', async cursor => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '再写' });
  await w.live(2, '删除');
  if (cursor > 2) await w.live(3, '后续');
  await w.rollback(2);
  await w.live(2, '再写');
  expect((await mem.listMetadata('memory-vector-rewrites')).map(m => m.data)).toEqual([
    { sessionId, timestamp: 2, insert: true },
  ]);
  await w.stop();
  await start();
  expect(contents()).toEqual(cursor > 2 ? ['后续', '再写'] : ['再写']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('回滚发生在一页读回之前，已删的未定稿消息不能挡住后续进度', async () => {
  const { start, mem, contents, holdFirstPage } = await setup();
  await mem.saveMessage(sessionId, arrived(2));
  const page = holdFirstPage();
  const w = await start();
  await w.rollback(2);
  await w.live(3, '后续');
  page.release();
  await flush();
  expect(contents()).toEqual(['后续']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

it('清空全部向量期间，已读过末尾的会话恢复后收齐新消息，重启不重收', async () => {
  const { start, mem, contents, hold } = await setup();
  const embedded: string[] = [];
  const w = await start({ embedded });
  await w.live(2, '先前');
  await mem.saveMessage('webui:b', reply(1, '另一会话'));
  const gate = hold();
  const read = mem.getFullHistory.bind(mem);
  vi.spyOn(mem, 'getFullHistory').mockImplementation(async (id, n) => {
    if (id === 'webui:b') await gate.wait();
    return read(id, n);
  });
  const clear = w.clear('all');
  await gate.entered;
  await w.live(3, '清理中');
  expect(embedded).toEqual(['先前']);
  gate.release();
  await clear;
  await w.live(4, '清完');
  expect(contents()).toEqual(['清理中', '清完']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
  await w.stop();
  embedded.length = 0;
  await start({ embedded });
  expect(contents()).toEqual(['清理中', '清完']);
  expect(embedded).toEqual([]);
});

it.each(['回滚', '删会话'])('%s后才发出回复归档通知，已删的回复不再收录', async action => {
  const { start, mem, contents, hold } = await setup();
  const w = await start({ archive: true });
  if (action === '回滚') await w.write(arrived(2));
  const gate = hold();
  w.bus.on('message-archive:written', () => gate.wait());
  const writing = w.save('已删回复');
  await gate.entered;
  if (action === '回滚') {
    const timestamp = (await mem.getFullHistory(sessionId, 1))[0].timestamp!;
    await w.rollback(timestamp);
  } else {
    await w.bus.emit('session:deleted', sessionId);
    await w.clearHistory();
  }
  expect(contents()).toEqual([]);
  gate.release();
  await writing;
  await flush();
  expect((await mem.getFullHistory(sessionId)).map(m => m.content)).toEqual(action === '回滚' ? ['未定稿'] : []);
  expect(contents()).toEqual([]);
  if (action === '删会话') expect(await mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
});

function holdWrite(mem: MemoryService, gate: { wait(): Promise<void> }) {
  const save = mem.saveMessage.bind(mem);
  vi.spyOn(mem, 'saveMessage').mockImplementationOnce(async (...args) => {
    await save(...args);
    await gate.wait();
  });
}

it('补收后才收到同一位置的写入与归档通知，只算一次向量', async () => {
  const { start, mem, contents, hold } = await setup();
  const gate = hold();
  holdWrite(mem, gate);
  let writing: Promise<unknown> | undefined;
  const embedded: string[] = [];
  await start({
    archive: true,
    embedded,
    beforeStart: async save => {
      writing = save('同一条');
      await gate.entered;
    },
  });
  expect(contents()).toEqual(['同一条']);
  gate.release();
  await writing;
  await flush();
  expect(contents()).toEqual(['同一条']);
  expect(embedded).toEqual(['同一条']);
});

it('清空后在原位置补记入站，向量化中途停用，重启后按插入补收', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '定稿' });
  await w.write(arrived(2));
  await w.clearHistory(['context', 'vector']);
  const message = { role: 'user' as const, timestamp: 2, content: '定稿' };
  await w.write(message);
  await w.inbound(message);
  await w.gate.entered;
  await w.stop();
  expect((await mem.listMetadata('memory-vector-rewrites')).map(m => m.data)).toEqual([
    { sessionId, timestamp: 2, insert: true },
  ]);
  await start();
  expect(contents()).toEqual(['定稿']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  expect((await mem.getHistory(sessionId)).map(m => m.content)).toEqual(['定稿']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('换后端后才发出前一家的写入通知，不在新后端写进度', async () => {
  const a = await setup();
  const b = await setup();
  const w = await a.start({ archive: true });
  const gate = a.hold();
  holdWrite(a.mem, gate);
  const writing = w.save('只在原库');
  await gate.entered;
  await w.provideMemory(b.mem);
  gate.release();
  await writing;
  await flush();
  expect((await a.mem.getHistory(sessionId)).map(m => m.content)).toEqual(['只在原库']);
  expect(await b.mem.getHistory(sessionId)).toEqual([]);
  expect(await b.mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
  expect(a.contents()).toEqual([]);
});

it.each([0.5, 1.5, 0, -1])('并发上限 %s 时正小数向上取整，非正数不限制', async concurrency => {
  const { start, contents } = await setup();
  const embedded: string[] = [];
  const w = await start({ concurrency, block: '在途', embedded });
  for (let n = 1; n <= 20; n++) await w.live(n, `在途${n}`);
  expect(embedded).toHaveLength(concurrency <= 0 ? 20 : Math.ceil(concurrency));
  w.gate.release();
  await flush();
  expect(contents()).toHaveLength(20);
});

it('读空页期间收到新的写入通知，仍由原会话的顺序读接着收录', async () => {
  const { mem, start, holdFirstPage, contents } = await setup();
  const page = holdFirstPage();
  const w = await start();
  await w.live(2, '新消息');
  expect(contents()).toEqual([]);
  page.release();
  await flush();
  expect(contents()).toEqual(['新消息']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it('清向量读取历史末尾时才定稿的入站，不能越过清空写回', async () => {
  const { mem, start, hold, contents } = await setup();
  const gate = hold();
  const embedded: string[] = [];
  const w = await start({ embedded });
  await w.write(arrived(2));
  await flush();
  const read = mem.getFullHistory.bind(mem);
  vi.spyOn(mem, 'getFullHistory').mockImplementationOnce(async (...args) => {
    const page = await read(...args);
    await gate.wait();
    return page;
  });
  const clear = w.clear();
  await gate.entered;
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  await flush();
  gate.release();
  await clear;
  await flush();
  expect({ embedded, vectors: contents() }).toEqual({ embedded: [], vectors: [] });
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it.each(['session', 'all'] as const)('只清历史时保留 %s 清空后、钩子返回前存档的消息', async scope => {
  const { mem, start, contents } = await setup();
  const w = await start({ archive: true });
  const archive = w.host.services.use.get(messageArchive)!;
  await archive.saveMessage(sessionId, reply(2, '原文'));
  await flush();
  await w.clearHistory(['context'], { scope, sessionId }, () => archive.saveMessage(sessionId, reply(3, '清空后')));
  await flush();
  await archive.saveMessage(sessionId, reply(4, '随后写入'));
  await flush();
  expect((await mem.getHistory(sessionId)).map(m => m.content)).toEqual(['清空后', '随后写入']);
  expect(contents()).toEqual(['原文', '清空后', '随后写入']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
});

it('只清历史后首次收到未列出会话的写入，起点前的补记在重启后仍能收录', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMetadata('memory-vector', 'progress-floor', { at: 10 });
  const w = await start({ block: '补记' });
  await w.clearHistory(['context'], { scope: 'all' }, () => w.write(reply(3, '补记'), mem, 'other'));
  await w.gate.entered;
  await w.stop();
  await start();
  expect(contents()).toEqual(['补记']);
});

it.each([
  '保留',
  '删除会话',
  '切换后端',
])('只清历史后在同一位置补记入站，钩子结束前%s，只收仍有效的通知', async action => {
  const { mem, start, contents } = await setup();
  const w = await start();
  await w.write(arrived(2));
  await flush();
  await w.clearHistory(['context'], { scope: 'session', sessionId }, async () => {
    const message = { role: 'user' as const, timestamp: 2, content: '补记' };
    await w.write(message);
    await w.inbound(message);
    if (action === '删除会话') await w.bus.emit('session:deleted', sessionId);
    if (action === '切换后端') {
      await w.provideMemory((await setup()).mem);
      await flush();
    }
  });
  if (action === '删除会话') await w.clearHistory();
  await flush();
  expect(contents()).toEqual(action === '保留' ? ['补记'] : []);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('合并清空时，历史清理结束后新写入的消息保留并推进进度', async () => {
  const { mem, start, contents } = await setup();
  const w = await start();
  await w.live(2, '清空前');
  const results: HookContextMap['memory:clear']['results'] = [];
  await w.host.hooks.use.run('memory:clear', { scope: 'session', sessionId, results }, async () => {
    await mem.clearSession(sessionId);
    results.push({ type: 'context', source: 'memory', success: true, message: '已清理' });
    await w.write(reply(3, '清空后'));
    await Promise.resolve();
  });
  await flush();
  expect(contents()).toEqual(['清空后']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

it('向量按位置删除期间换后端，前一个后端不能再向向量库添加条目', async () => {
  const { start, hold, contents } = await setup();
  const other = await setup();
  const beforeDelete = hold();
  const w = await start({ beforeDelete });
  await w.live(2, '原后端');
  await beforeDelete.entered;
  await w.provideMemory(other.mem);
  beforeDelete.release();
  await flush();
  expect(contents()).toEqual([]);
  expect(await other.mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
});

it('按位置重读时仍带 arrived 或位置不符，不能取用它的正文', async () => {
  const { mem, start, contents } = await setup();
  const w = await start();
  const read = mem.readEntries.bind(mem);
  vi.spyOn(mem, 'readEntries').mockImplementation(async (...args) => {
    if (args[1].limit === 1) return [entry(args[1].after === 1 ? arrived(2) : reply(4, '错位'))];
    return read(...args);
  });
  await w.live(2, '已通知');
  await w.live(3, '后续');
  expect(contents()).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

it('只清历史时释放排队中的任务，保留已落库向量与进度', async () => {
  const { mem, start, contents } = await setup();
  const w = await start({ block: '在途' });
  await w.live(1, '保留');
  await w.live(2, '在途');
  await w.live(3, '排队');
  await w.clearHistory(['context']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  w.gate.release();
  await w.live(4, '新消息');
  expect(contents()).toEqual(['保留', '在途', '新消息']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
});

it('同一位置既有中断的改写又在进度之后，清空同时作废这两项', async () => {
  const { mem, start, contents, entries } = await setup();
  await mem.saveMessage(sessionId, reply(2, '正文'));
  entries.push({ sessionId, timestamp: 2, content: '初稿' });
  await mem.saveMetadata('memory-vector-rewrites', 'a', { sessionId, timestamp: 2 });
  const w = await start({ block: '正文' });
  await w.gate.entered;
  await w.clear();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('批量恢复同一位置的改写时，清空也撤销尚在等队列空位的记录', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 5 });
  for (let i = 0; i < 5; i++) {
    const timestamp = i < 2 ? i + 1 : 3;
    await mem.saveMetadata('memory-vector-rewrites', String(i), { sessionId, timestamp, insert: true });
  }
  for (let ts = 1; ts <= 3; ts++) await mem.saveMessage(sessionId, reply(ts, ts === 1 ? '在途' : '排队'));
  const w = await start({ block: '在途', max: 1 });
  await w.gate.entered;
  await w.clear();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('顺序读遇到不能前进的时间戳就停止，不把进度写过损坏的消息', async () => {
  const { mem, start, contents } = await setup();
  const warn = vi.fn();
  vi.spyOn(mem, 'readEntries').mockResolvedValueOnce([reply(2.5, '无效时间'), reply(3, '下一条')].map(entry));
  await start({ warn });
  expect(contents()).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('读取向量收录历史失败'), expect.any(Error));
});

it('重做记录忽略无效位置，历史已不存在的位置不召回事件正文', async () => {
  const { mem, start, entries, contents } = await setup();
  for (const [key, data] of [
    ['bad', { sessionId, timestamp: 2.5 }],
    ['missing', { sessionId, timestamp: 2 }],
  ] as const)
    await mem.saveMetadata('memory-vector-rewrites', key, data);
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  entries.push({ sessionId, timestamp: 2, content: '已有向量' });
  const w = await start();
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '通知正文')] });
  await flush();
  expect(contents()).toEqual(['已有向量']);
  expect(await mem.listMetadataKeys('memory-vector-rewrites')).toEqual(['bad']);
});

it('在起点写入的消息按插入处理，时间戳无效的通知不记重做位置', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  const w = await start();
  await w.write(reply(2, '起点补记'));
  await w.bus.emit('message-archive:written', { sessionId, message: reply(1.5, '无效') });
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(1.5, '无效')] });
  await w.inbound({ role: 'user', content: '无效', timestamp: 1.5 });
  expect((await mem.listMetadata('memory-vector-rewrites')).map(r => r.data)).toEqual([
    { sessionId, timestamp: 2, insert: true },
  ]);
  await flush();
  expect(contents()).toEqual(['起点补记']);
});

it('改写通知不接手未读、未定稿或仍在排队的位置', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '占位' });
  await w.live(1, '占位');
  await w.write(arrived(2));
  await w.live(3, '排队');
  await mem.replaceMessageAt(sessionId, 3, '最终正文', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [2, 3, 4].map(ts => reply(ts, '通知')) });
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['占位', '最终正文']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
});

it('读取进度出错时清空失败，已有向量不丢，下一次写入还能收录', async () => {
  const { start, entries, mem, contents } = await setup();
  entries.push({ sessionId, content: '已有向量', timestamp: 1 });
  vi.spyOn(mem, 'listMetadata').mockRejectedValueOnce(new Error('读取失败'));
  const warn = vi.fn();
  const w = await start({ warn });
  const results: HookContextMap['memory:clear']['results'] = [];
  await w.host.hooks.use.run('memory:clear', { scope: 'all', types: ['vector'], results });
  expect(results).toMatchObject([{ source: 'vector', success: false }]);
  await w.live(2, '新消息');
  expect(contents()).toEqual(['已有向量', '新消息']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('读向量收录进度'), expect.any(Error));
});

it('取历史末尾期间停用插件，进度没推进的清空报失败，已有向量不丢', async () => {
  const { start, mem, contents, hold } = await setup();
  const w = await start();
  await w.live(2, '先前');
  await mem.saveMessage(sessionId, reply(3, '还没收录'));
  const gate = hold();
  const read = mem.getFullHistory.bind(mem);
  vi.spyOn(mem, 'getFullHistory').mockImplementationOnce(async (...args) => {
    await gate.wait();
    return read(...args);
  });
  const results: HookContextMap['memory:clear']['results'] = [];
  const clearing = w.host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['vector'], results });
  await gate.entered;
  const disabling = w.app.plugins.disable(vector.name);
  gate.release();
  await Promise.all([clearing, disabling]);
  expect(results).toMatchObject([{ source: 'vector', success: false }]);
  expect(contents()).toEqual(['先前']);
});

it('写进度期间停用插件，进度写完的清空照常清掉已有向量', async () => {
  const { start, mem, contents, hold } = await setup();
  const w = await start();
  await w.live(2, '先前');
  await mem.saveMessage(sessionId, reply(3, '还没收录'));
  const gate = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await gate.wait();
    return save(...args);
  });
  const clearing = w.clear();
  await gate.entered;
  const disabling = w.app.plugins.disable(vector.name);
  gate.release();
  await Promise.all([clearing, disabling]);
  expect(contents()).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

it('进度之前的位置通知到时消息已不在，之后再写进同一位置照常收录', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 9 });
  const w = await start();
  await w.bus.emit('message-archive:written', { sessionId, message: reply(2, '已删') });
  await flush();
  await w.live(2, '补记');
  expect(contents()).toEqual(['补记']);
});

it('时间早于收录进度的入站先记下、后定稿，定稿后收录一次', async () => {
  const { start, mem, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 9 });
  const embedded: string[] = [];
  const w = await start({ embedded });
  await w.write(arrived(2));
  await flush();
  expect(contents()).toEqual([]);
  const final = { role: 'user' as const, content: '定稿', timestamp: 2 };
  await mem.replaceMessageAt(sessionId, 2, final.content, {});
  await w.inbound(final);
  await flush();
  expect(contents()).toEqual([final.content]);
  expect(embedded).toEqual([final.content]);
});

it('会话还有一页没读完时，另一个会话的写入不必等它', async () => {
  const { mem, start, waitForTurn, contents } = await setup();
  const page = await waitForTurn();
  const w = await start();
  await page.entered;
  await w.live(2, '直接收录');
  expect(contents()).toEqual(['直接收录']);
  const reads = vi.mocked(mem.readEntries);
  reads.mockClear();
  page.release();
  await flush();
  expect(reads).not.toHaveBeenCalled();
  expect(contents()).toEqual(['直接收录']);
});

it('插入重做等位置写入时被回滚，清掉恢复记录且不取正文', async () => {
  const { mem, start, hold, contents } = await setup();
  const w = await start();
  await w.live(4, '保留');
  await w.clearHistory(['context']);
  const gate = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await gate.wait();
    return save(...args);
  });
  const writing = w.write(reply(2, '补记'));
  await gate.entered;
  await mem.deleteMessagesByTimestamps(sessionId, [2]);
  const deletion = w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  await flush();
  gate.release();
  await Promise.all([writing, deletion]);
  await flush();
  expect(contents()).toEqual(['保留']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('入站排队后变成内部注入或空白，取回正文时跳过并推进进度', async () => {
  const { start, mem, contents, deletions } = await setup();
  const embedded: string[] = [];
  const w = await start({ block: '占位', embedded });
  await w.live(1, '占位');
  for (const timestamp of [2, 3]) await w.write({ role: 'user', timestamp, content: '消息' });
  await flush();
  await mem.replaceMessageAt(sessionId, 2, '内部', { source: 'internal' });
  await mem.replaceMessageAt(sessionId, 3, '  ', {});
  w.gate.release();
  await flush();
  expect(embedded).toEqual(['占位']);
  expect(deletions).toEqual([{ sessionId, timestamp: 1 }]);
  expect(contents()).toEqual(['占位']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
});

it('同一位置已有向量化在途，并发位充足时改写也要排在它后面', async () => {
  const { start, mem, contents } = await setup();
  const embedded: string[] = [];
  const w = await start({ block: '首版', concurrency: 2, embedded });
  await w.live(2, '首版');
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '定稿')] });
  await flush();
  expect(embedded).toEqual(['首版']);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['定稿']);
});

it('一页中途队满，等空位时的补记先于截断点放行的同组消息入库', async () => {
  const { start, mem, contents } = await setup();
  await mem.appendEntries(sessionId, [arrived(2), reply(2, '2'), reply(3, '3'), reply(4, '4'), turn(5, 3)].map(entry));
  const w = await start({ block: '3', max: 1 });
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  await w.live(0, '补记');
  w.gate.release();
  await expect.poll(contents).toEqual(['3', '4', '补记', '2']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it('批量定稿也遵守排队位置上限，依次腾出空位后全部收录', async () => {
  const { start, mem, contents, holdFirstPage } = await setup();
  await mem.saveMessage(sessionId, reply(1, '占位'));
  for (const ts of [2, 3, 4, 5, 6]) await mem.saveMessage(sessionId, arrived(ts));
  const w = await start({ block: '占位', max: 1 });
  const page = holdFirstPage(true);
  const reads = vi.mocked(mem.readEntries);
  async function finalize(ts: number) {
    await mem.replaceMessageAt(sessionId, ts, String(ts), {});
    await w.inbound({ role: 'user', timestamp: ts, content: String(ts) });
  }
  await finalize(2);
  await w.write(arrived(7));
  await flush();
  // 位置 1 还在向量化，位置 2 占满队列，顺序读不能取位置 7。
  expect(reads).not.toHaveBeenCalled();
  for (const ts of [3, 4, 5]) await finalize(ts);
  w.gate.release();
  await page.entered;
  await finalize(6);
  await finalize(7);
  await flush();
  const points = reads.mock.calls.filter(([, page]) => page.limit === 1);
  expect(points.map(([, page]) => page.after! + 1)).toEqual([2]);
  page.release();
  await flush();
  expect(contents()).toEqual(['占位', '2', '3', '4', '5', '6', '7']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 7 });
});

it('全局清空读取一个会话的末尾很慢时，不把其他会话的新写入划进清空范围', async () => {
  const { start, mem, contents, hold } = await setup();
  const w = await start();
  await w.live(1, '清空前');
  const other = 'webui:b';
  await mem.saveMessage(other, reply(1, '历史'));
  const gate = hold();
  const read = mem.getFullHistory.bind(mem);
  vi.spyOn(mem, 'getFullHistory').mockImplementation(async (id, n) => {
    const page = await read(id, n);
    if (id === sessionId) await gate.wait();
    return page;
  });
  const clearing = w.clear('all');
  await gate.entered;
  await w.write(reply(2, '新消息'), mem, other);
  gate.release();
  await clearing;
  await flush();
  expect(contents()).toEqual(['新消息']);
  expect(await mem.getMetadata('memory-vector-progress', other)).toEqual({ upTo: 2 });
});

it('只清向量时已写入历史的回复，迟到的写入通知不能把它重新收录', async () => {
  const { start, hold, contents, mem } = await setup();
  const gate = hold();
  holdWrite(mem, gate);
  const w = await start({ archive: true });
  const writing = w.save('原文');
  await gate.entered;
  await w.clear();
  gate.release();
  await writing;
  await flush();
  expect((await mem.getFullHistory(sessionId)).map(m => m.content)).toEqual(['原文']);
  expect(contents()).toEqual([]);
});

it('只清向量后，已回滚的位置仍按插入处理，同一写入的重复通知不重收', async () => {
  const { start, contents } = await setup();
  const embedded: string[] = [];
  const w = await start({ embedded });
  await w.live(2, '回滚前');
  await w.rollback(2);
  await w.clear();
  await w.live(2, '重写');
  await w.bus.emit('message-archive:written', { sessionId, message: reply(2, '重写') });
  await flush();
  expect(contents()).toEqual(['重写']);
  expect(embedded).toEqual(['回滚前', '重写']);
});

it('回滚掉的消息放回历史并报了插入：按插入收录，迟到的写入通知不重收', async () => {
  const { start, mem, contents } = await setup();
  const embedded: string[] = [];
  const w = await start({ embedded });
  for (const [i, text] of ['甲', '乙'].entries()) await w.live(i + 2, text);
  await mem.deleteMessagesByTimestamps(sessionId, [2, 3]);
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2, 3] });
  expect(contents()).toEqual([]);
  for (const [i, text] of ['甲', '乙'].entries()) await mem.saveMessage(sessionId, reply(i + 2, text));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [2, 3] });
  await flush();
  expect(contents()).toEqual(['甲', '乙']);
  await w.bus.emit('message-archive:written', { sessionId, message: reply(2, '甲') });
  await flush();
  expect(embedded).toEqual(['甲', '乙', '甲', '乙']);
});

it('插进已读区间中间的消息没读过也没删过，照样收录；向量化中途停用，重启后补收', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '插入的' });
  await w.live(2, '较早');
  await w.live(9, '较晚');
  await mem.saveMessage(sessionId, reply(5, '插入的'));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [5] });
  await w.gate.entered;
  await w.stop();
  expect(contents()).toEqual(['较早', '较晚']);
  await start();
  expect(contents()).toEqual(['较早', '较晚', '插入的']);
});

it('插入的位置在游标之后、手上的页是插入之前读的：作废重读，按历史顺序收齐', async () => {
  const { start, mem, contents, holdFirstPage } = await setup();
  await mem.saveMessage(sessionId, reply(2, '甲'));
  await mem.saveMessage(sessionId, reply(4, '丙'));
  const page = holdFirstPage();
  const w = await start();
  await page.entered;
  await mem.saveMessage(sessionId, reply(3, '乙'));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [3] });
  page.release();
  await flush();
  expect(contents()).toEqual(['甲', '乙', '丙']);
});

it('插入的位置在游标之后、会话没在读：不等下一次写入，当场接着读', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await w.live(2, '已读');
  await mem.saveMessage(sessionId, reply(5, '插入的'));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [5] });
  await flush();
  expect(contents()).toEqual(['已读', '插入的']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it('一次回滚几条：记一条重做记录，删一次、存一次', async () => {
  const { start, mem, contents, deletions } = await setup();
  const w = await start();
  for (const [i, text] of ['甲', '乙', '丙'].entries()) await w.live(i + 2, text);
  const store = w.host.services.use.get(vectorstore)!;
  const save = vi.spyOn(store, 'save');
  const recorded = vi.spyOn(mem, 'saveMetadata');
  deletions.length = 0;
  const timestamps = [2, 3, 4, 9];
  await mem.deleteMessagesByTimestamps(sessionId, timestamps);
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps });
  expect(contents()).toEqual([]);
  expect(deletions).toEqual([{ sessionId, timestamp: timestamps }]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(recorded.mock.calls.filter(([ns]) => ns === REWRITES).map(([, , data]) => data)).toEqual([
    { sessionId, removed: timestamps },
  ]);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('一次回滚几条没删成：只记一条告警', async () => {
  const { start, mem } = await setup();
  const warn = vi.fn();
  const w = await start({ warn });
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2, 3, 4] });
  expect(warn.mock.calls).toEqual([
    [expect.stringContaining(`session=${sessionId}，3 个位置`), expect.objectContaining({ message: '删不掉' })],
  ]);
  expect(await mem.listMetadata(REWRITES)).toHaveLength(1);
});

it('并发位都占着时回滚：不排队，向量当场删掉', async () => {
  const { start, contents } = await setup();
  const w = await start({ block: '在途', concurrency: 1 });
  await w.live(2, '回滚的');
  await w.live(3, '在途');
  await w.rollback(2);
  expect(contents()).toEqual([]);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['在途']);
});

it('嵌入服务停着时回滚：删成了不算又收得进，失败留着的一条等到恢复之后再补', async () => {
  const { start, mem, contents } = await setup();
  let down = false;
  const w = await start({ reject: () => down });
  await w.live(2, '回滚的');
  down = true;
  await w.live(3, '失败的');
  await w.rollback(2);
  await flush();
  expect(contents()).toEqual([]);
  down = false;
  await w.live(4, '恢复之后');
  await flush();
  expect(contents().sort()).toEqual(['失败的', '恢复之后'].sort());
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('嵌入服务停着时改写成空白：只删了向量不算又收得进，失败留着的一条等到恢复之后再补', async () => {
  const { start, mem, contents } = await setup();
  let down = false;
  const w = await start({ reject: () => down });
  await w.live(2, '原文');
  down = true;
  await w.live(3, '失败的');
  await mem.replaceMessageAt(sessionId, 2, '', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '')] });
  await flush();
  expect(contents()).toEqual([]);
  down = false;
  await w.live(4, '恢复之后');
  await flush();
  expect(contents().sort()).toEqual(['失败的', '恢复之后'].sort());
});

it('接连几次回滚都没删成：又有一条收录成功时全部删掉', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  for (const [i, text] of ['甲', '乙', '丙'].entries()) await w.live(i + 2, text);
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const broken = vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  for (const timestamp of [2, 3, 4]) await w.rollback(timestamp);
  broken.mockRestore();
  await w.live(5, '之后');
  await flush();
  expect(contents()).toEqual(['之后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('回滚的向量还没存下时停下：等它存完，不留重做记录', async () => {
  const { start, mem, hold } = await setup();
  const w = await start();
  await w.live(2, '回滚的');
  const saving = hold();
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  vi.spyOn(store, 'save').mockImplementation(() => saving.wait());
  void w.rollback(2);
  await saving.entered;
  const stopping = w.stop();
  await flush();
  saving.release();
  await stopping;
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('进度还没读完时回滚、删会话，随即停下：停下之后不再处理，监听器不抛错', async () => {
  const { start, holdMetadataRead } = await setup();
  const reading = holdMetadataRead();
  const warn = vi.fn();
  const w = await start({ warn });
  await reading.entered;
  void w.rollback(2);
  void w.bus.emit('session:deleted', sessionId);
  await w.stop();
  reading.release();
  await flush();
  for (const event of ['memory:messages-deleted', 'session:deleted'])
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(event), expect.anything());
});

it('记忆后端交接期间回滚：新后端挂上之后照样删掉向量', async () => {
  const a = await setup();
  const b = await setup();
  const { w, afterDelete } = await a.holdRewrite('改写后');
  a.entries.push({ sessionId, timestamp: 3, content: '回滚的' });
  const switched = w.provideMemory(b.mem);
  await flush();
  const rolledBack = w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [3] });
  await flush();
  expect(a.contents()).toContain('回滚的');
  afterDelete.release();
  await Promise.all([switched, rolledBack]);
  expect(a.contents()).not.toContain('回滚的');
});

it('读不出收录进度的这次运行里回滚：向量照样删掉', async () => {
  const { start, mem, entries, contents } = await setup();
  entries.push({ sessionId, timestamp: 2, content: '回滚的' });
  vi.spyOn(mem, 'getMetadata').mockRejectedValue(new Error('读不出'));
  const w = await start();
  await w.rollback(2);
  expect(contents()).toEqual([]);
});

type Started = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['start']>>;

/** 收录两条，回滚第一条时向量库删不掉它；交回恢复 */
async function undeletable({ start, mem }: Awaited<ReturnType<typeof setup>>) {
  const w = await start();
  await w.live(2, '回滚的');
  await w.live(3, '留着的');
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const broken = vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await w.rollback(2);
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, removed: [2] }]);
  return { w, recover: () => broken.mockRestore() };
}

it('回滚时向量删不掉：这次运行里又有一条收录成功时再删', async () => {
  const s = await setup();
  const { w, recover } = await undeletable(s);
  recover();
  await w.live(4, '之后');
  await flush();
  expect(s.contents()).toEqual(['留着的', '之后']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('回滚时向量删不掉：没等到再试就停下的，下次启动时删', async () => {
  const s = await setup();
  const { w, recover } = await undeletable(s);
  recover();
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['留着的']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('这次运行里没读过的会话回滚时向量删不掉：同样留着，下次启动时删', async () => {
  const { start, mem, entries, contents } = await setup();
  const other = 'webui:other';
  entries.push({ sessionId: other, timestamp: 2, content: '回滚的' });
  const w = await start();
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const broken = vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await w.bus.emit('memory:messages-deleted', { sessionId: other, timestamps: [2] });
  broken.mockRestore();
  await w.stop();
  await start();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('回滚时向量删不掉、之后撤销回滚：放回的留着，只有一份', async () => {
  const s = await setup();
  const { w, recover } = await undeletable(s);
  recover();
  await s.mem.saveMessage(sessionId, reply(2, '回滚的'));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [2] });
  await flush();
  await w.live(4, '之后');
  await flush();
  expect(s.contents().sort()).toEqual(['之后', '回滚的', '留着的'].sort());
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('没删成的回滚停着时撤销了其中几条：再启动，放回的不删、嵌入服务停着也还在，别的一次删掉', async () => {
  const { start, mem, contents, deletions } = await setup();
  const w = await start();
  await mem.appendEntries(
    sessionId,
    Array.from({ length: progress.PAGE_SIZE + 2 }, (_, i) => turn(i + 4, 0)).map(entry),
  );
  const last = progress.PAGE_SIZE + 6;
  for (const [timestamp, text] of [
    [2, '甲'],
    [3, '乙'],
    [last, '丙'],
    [last + 1, '丁'],
  ] as const)
    await w.live(timestamp, text);
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const broken = vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  const timestamps = [last + 1, 3, last, 2];
  await mem.deleteMessagesByTimestamps(sessionId, timestamps);
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps });
  broken.mockRestore();
  await w.stop();
  await mem.saveMessage(sessionId, reply(2, '甲'));
  await mem.saveMessage(sessionId, reply(last, '丙'));
  deletions.length = 0;

  const down = await start({ reject: () => true });
  await flush();
  expect(contents()).toEqual(['甲', '丙']);
  expect(deletions).toEqual([{ sessionId, timestamp: [last + 1, 3] }]);
  const left = (await mem.listMetadata(REWRITES)).map(({ data }) => data.timestamp as number);
  expect(left.sort((a, b) => a - b)).toEqual([2, last]);
  await down.stop();
  await start();
  await flush();
  expect(contents().sort()).toEqual(['丙', '甲']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('没删成的回滚停着时撤销了：再启动，放回的记下按插入收录之后才去掉原来的记录', async () => {
  const s = await setup();
  const { w, recover } = await undeletable(s);
  recover();
  await w.stop();
  await s.mem.saveMessage(sessionId, reply(2, '回滚的'));
  const saving = s.hold();
  const save = s.mem.saveMetadata.bind(s.mem);
  vi.spyOn(s.mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns === REWRITES) await saving.wait();
    return save(ns, ...rest);
  });
  await s.start();
  await saving.entered;
  await flush();
  expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, removed: [2] }]);
  saving.release();
  await flush();
  expect(s.contents().sort()).toEqual(['回滚的', '留着的']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('回滚的重做记录写下之后才删向量', async () => {
  const { start, mem, hold, contents } = await setup();
  const w = await start();
  await w.live(2, '回滚的');
  const saving = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await saving.wait();
    return save(...args);
  });
  const rolledBack = w.rollback(2);
  await saving.entered;
  await flush();
  expect(contents()).toEqual(['回滚的']);
  saving.release();
  await rolledBack;
  expect(contents()).toEqual([]);
});

it('正在删回滚的向量时别处又收录成功：不另起一次删除', async () => {
  const { start, hold, deletions } = await setup();
  const w = await start({ concurrency: 2 });
  await w.live(2, '回滚的');
  const store = w.host.services.use.get(vectorstore)!;
  const saving = hold();
  vi.spyOn(store, 'save').mockImplementationOnce(() => saving.wait());
  const rolledBack = w.rollback(2);
  await saving.entered;
  await w.live(3, '之后');
  saving.release();
  await rolledBack;
  expect(deletions.filter(filter => Array.isArray((filter as { timestamp: unknown }).timestamp))).toHaveLength(1);
});

it('停下时才写完的一笔改写不再带起没删成的回滚：留给下次启动', async () => {
  const { start, mem, hold, contents, deletions } = await setup();
  const afterDelete = hold();
  const first = await start();
  await first.live(2, '回滚的');
  await first.live(3, '原文');
  await first.stop();
  const w = await start({ afterDelete });
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  vi.spyOn(store, 'deleteByFilter').mockRejectedValueOnce(new Error('删不掉'));
  await w.rollback(2);
  await mem.replaceMessageAt(sessionId, 3, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(3, '改写后')] });
  await afterDelete.entered;
  deletions.length = 0;
  const stopping = w.stop();
  await flush();
  afterDelete.release();
  await stopping;
  await flush();
  expect(contents()).toEqual(['回滚的', '改写后']);
  expect(deletions).toEqual([]);
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, removed: [2] }]);
});

it('回滚时向量存储换成了不支持按条件删除的：告警，记录留着', async () => {
  const { start, mem } = await setup();
  const warn = vi.fn();
  const w = await start({ warn });
  delete w.host.services.use.get(vectorstore)!.deleteByFilter;
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  expect(warn.mock.calls).toEqual([
    [expect.any(String), expect.objectContaining({ message: '当前向量存储不支持按条件删除' })],
  ]);
  expect(await mem.listMetadata(REWRITES)).toHaveLength(1);
});

it('回滚的重做记录没写进、向量又没删成：停下时再写一次，下次启动照样删掉', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await w.live(2, '回滚的');
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const broken = vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  const recover = rejectRewrites(mem);
  await w.rollback(2);
  recover();
  broken.mockRestore();
  await w.stop();
  expect(contents()).toEqual(['回滚的']);
  await start();
  await flush();
  expect(contents()).toEqual([]);
});

/** 收录两条后删会话，向量库删不掉整个会话的；交回恢复 */
async function undeletableSession({ start, mem }: Awaited<ReturnType<typeof setup>>) {
  const w = await start();
  await w.live(2, '删掉的甲');
  await w.live(3, '删掉的乙');
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const { deleteByFilter } = store;
  const broken = vi.spyOn(store, 'deleteByFilter').mockImplementation(async filter => {
    if (!('timestamp' in filter)) throw new Error('删不掉');
    return deleteByFilter.call(store, filter);
  });
  await w.deleteSession();
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, removed: 'all' }]);
  return { w, recover: () => broken.mockRestore() };
}

it('删会话时向量没清成、同名会话又建起来说了话：先清掉旧的再收录，新说的不会跟着删掉', async () => {
  const s = await setup();
  const { w, recover } = await undeletableSession(s);
  await w.live(5, '新的甲');
  expect(s.contents()).toEqual(['删掉的甲', '删掉的乙']);
  recover();
  await w.live(6, '新的乙');
  await flush();
  expect(s.contents().sort()).toEqual(['新的乙', '新的甲'].sort());
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents().sort()).toEqual(['新的乙', '新的甲'].sort());
});

it('删了会话、还没清它的向量就停下：下次启动清掉', async () => {
  const { start, mem, hold, contents } = await setup();
  const w = await start();
  await w.live(2, '删掉的');
  const saving = hold();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    await saving.wait();
    return save(...args);
  });
  const reported = vi.fn();
  const deleting = w.bus.emit('session:deleted', sessionId).then(reported);
  await saving.entered;
  await flush();
  // 记下之后才算报完：清向量在这之后
  expect(reported).not.toHaveBeenCalled();
  saving.release();
  await deleting;
  await w.stop();
  await mem.clearSession(sessionId);
  expect(contents()).toEqual(['删掉的']);
  await start();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('删会话时向量没清成：别的会话照常收录', async () => {
  const s = await setup();
  const { w } = await undeletableSession(s);
  await w.write(reply(5, '别的会话说的'), s.mem, 'webui:other');
  await flush();
  expect(s.contents()).toContain('别的会话说的');
});

it('删会话时向量没清成、随后清空别的会话的向量：待删的留着，下次启动清掉', async () => {
  const s = await setup();
  const { w, recover } = await undeletableSession(s);
  recover();
  await w.clear('session', 'webui:other');
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('删会话时撤掉的重做记录还没去掉：等去掉了才算报完', async () => {
  const { start, mem, hold } = await setup();
  const w = await start({ reject: () => true });
  await w.live(2, '收录失败的');
  const dropping = hold();
  const drop = mem.deleteMetadata.bind(mem);
  vi.spyOn(mem, 'deleteMetadata').mockImplementationOnce(async (...args) => {
    await dropping.wait();
    return drop(...args);
  });
  const reported = vi.fn();
  const deleting = w.bus.emit('session:deleted', sessionId).then(reported);
  await dropping.entered;
  await flush();
  expect(reported).not.toHaveBeenCalled();
  dropping.release();
  await deleting;
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, removed: 'all' }]);
});

it('删会话时有一条正在写向量：等它写完再清，写完的那一条也清掉', async () => {
  const { start, mem, hold, contents } = await setup();
  const writing = hold();
  const w = await start({ writing, concurrency: 2 });
  await w.live(2, '正在写的');
  await writing.entered;
  const deleting = w.bus.emit('session:deleted', sessionId);
  await mem.clearSession(sessionId);
  await w.live(5, '同名会话说的');
  writing.release();
  await deleting;
  await flush();
  expect(contents()).toEqual(['同名会话说的']);
});

it('删完了、重做记录去不掉：同名会话再说话时先去掉它，再启动不会把新说的清掉', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await w.live(2, '删掉的');
  const drop = mem.deleteMetadata.bind(mem);
  let broken = true;
  vi.spyOn(mem, 'deleteMetadata').mockImplementation(async (ns, key) => {
    if (broken && ns === REWRITES) throw new Error('磁盘已满');
    return drop(ns, key);
  });
  await w.deleteSession();
  expect(contents()).toEqual([]);
  await w.live(5, '还去不掉时说的');
  expect(contents()).toEqual([]);
  broken = false;
  await w.live(6, '去得掉了');
  await flush();
  await w.stop();
  await start();
  await flush();
  expect(contents().sort()).toEqual(['去得掉了', '还去不掉时说的'].sort());
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('回滚时向量删不掉、之后清空向量：重做记录一起去掉', async () => {
  const s = await setup();
  const { w, recover } = await undeletable(s);
  recover();
  await w.clear();
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it.each([
  '在途',
  '刚删掉旧向量',
])('%s的改写被清空作废、向量又没清成：记录留着，下次启动补进改写后的正文', async state => {
  const { start, mem, hold, contents } = await setup();
  const deleted = hold();
  const w = await start(state === '在途' ? { block: '改写后' } : { afterDelete: deleted });
  await w.live(2, '原文');
  await mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await (state === '在途' ? w.gate : deleted).entered;
  // 取不到历史末尾，向量没有动
  vi.spyOn(mem, 'getFullHistory').mockRejectedValueOnce(new Error('读取失败'));
  const results: HookContextMap['memory:clear']['results'] = [];
  const clearing = w.host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['vector'], results });
  await flush();
  deleted.release();
  await clearing;
  expect(results).toMatchObject([{ source: 'vector', success: false }]);
  // 旧向量已经删掉的记成插入：那个位置空着也要写进新正文
  expect((await mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([
    { sessionId, timestamp: 2, ...(state !== '在途' && { insert: true }) },
  ]);
  expect(contents()).toEqual(state === '在途' ? ['原文'] : []);
  await w.stop();
  await start();
  await flush();
  expect(contents()).toEqual(['改写后']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('清空一个会话没清成：它在途的平常收录照样作废、不留重做记录，别的会话的收录照常', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '在途', concurrency: 2 });
  void w.write(reply(2, '在途的'));
  void w.write(reply(2, '别的会话在途的'), mem, 'webui:other');
  await w.gate.entered;
  await flush();
  vi.spyOn(mem, 'getFullHistory').mockRejectedValueOnce(new Error('读取失败'));
  const results: HookContextMap['memory:clear']['results'] = [];
  await w.host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['vector'], results });
  expect(results).toMatchObject([{ source: 'vector', success: false }]);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['别的会话在途的']);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it.each(['all', 'session'] as const)('没有记忆后端时清空向量（%s）：照样清掉，清完存盘', async scope => {
  const { start, entries, contents } = await setup();
  entries.push({ sessionId, content: '已有的' }, { sessionId: 'webui:other', content: '别的会话的' });
  const w = await start({ withoutMemory: true });
  const saved: unknown[][] = [];
  const store = w.host.services.use.get(vectorstore)!;
  vi.spyOn(store, 'save').mockImplementation(async () => void saved.push(contents()));
  await w.clear(scope);
  expect(saved).toEqual([scope === 'all' ? [] : ['别的会话的']]);
});

it('回滚的向量还在一条条删时撤销回滚：放回的收录排在删除后面，不被删掉', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ concurrency: 10 });
  const texts = ['甲', '乙', '丙'];
  for (const [i, text] of texts.entries()) await w.live(i + 2, text);
  // 写入与按条件删除一个做完下一个才开始，每个各花一轮事件循环
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  let chain: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>) => {
    const run = chain.then(() => new Promise(resolve => setImmediate(resolve))).then(task);
    chain = run;
    return run;
  };
  const { add, deleteByFilter } = store;
  vi.spyOn(store, 'add').mockImplementation((...args) => inTurn(() => add.apply(store, args)));
  vi.spyOn(store, 'deleteByFilter').mockImplementation(filter => inTurn(() => deleteByFilter.call(store, filter)));

  const timestamps = [2, 3, 4];
  await mem.deleteMessagesByTimestamps(sessionId, timestamps);
  const rolledBack = w.bus.emit('memory:messages-deleted', { sessionId, timestamps });
  for (const [i, text] of texts.entries()) await mem.saveMessage(sessionId, reply(i + 2, text));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps });
  await rolledBack;
  await vi.waitFor(async () => expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]));
  expect(contents().sort()).toEqual([...texts].sort());
});

it.each([
  ['不撤销：那一条也删掉', []],
  ['写完之前撤销：放回的都不被删掉', ['丙', '乙', '甲']],
])('回滚的几条里有一条正在写向量，等它写完再一起删；%s', async (_label, back) => {
  const { start, mem, contents } = await setup();
  const w = await start({ concurrency: 10 });
  await w.live(2, '甲');
  await w.live(3, '乙');
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  const { add } = store;
  const writing = deferred();
  const written = deferred();
  vi.spyOn(store, 'add').mockImplementationOnce(async (...args) => {
    writing.resolve();
    await written.promise;
    return add.apply(store, args);
  });
  await mem.saveMessage(sessionId, reply(4, '丙'));
  void w.bus.emit('message-archive:written', { sessionId, message: reply(4, '丙') });
  await writing.promise;

  const timestamps = [2, 3, 4];
  await mem.deleteMessagesByTimestamps(sessionId, timestamps);
  const rolledBack = w.bus.emit('memory:messages-deleted', { sessionId, timestamps });
  if (back.length) {
    for (const [i, text] of ['甲', '乙', '丙'].entries()) await mem.saveMessage(sessionId, reply(i + 2, text));
    await w.bus.emit('memory:messages-inserted', { sessionId, timestamps });
  }
  await flush();
  written.resolve();
  await rolledBack;
  await vi.waitFor(async () => expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]));
  expect(contents().sort()).toEqual(back);
});

it.each([
  ['新正文', '停用'],
  ['新正文', '清空'],
  ['新正文', '回滚'],
  ['新正文', '换后端'],
  [' ', '回滚'],
  [' ', '换后端'],
])('改写为「%s」时删除原向量期间%s，只有停用等待写完，其余撤销写入', async (content, action) => {
  const { start, mem, holdRewrite, contents } = await setup();
  const { w, afterDelete } = await holdRewrite(content);
  const write = vi.spyOn(w.host.services.use.get(vectorstore)!, content.trim() ? 'add' : 'save');
  let pending: Promise<unknown>;
  if (action === '停用') pending = w.stop();
  else if (action === '清空') pending = w.clear();
  else if (action === '回滚') pending = w.rollback(2);
  else pending = w.provideMemory((await setup()).mem);
  await flush();
  afterDelete.release();
  await pending;
  await flush();
  if (action === '停用') {
    expect(contents()).toEqual([content]);
    expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
    await start();
    expect(contents()).toEqual([content]);
  } else {
    // 改写自己的一次都没有；回滚删完自己存一次
    expect(write).toHaveBeenCalledTimes(!content.trim() && action === '回滚' ? 1 : 0);
    expect(contents()).toEqual([]);
    if (action !== '换后端') expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
  }
});

it.each([false, true])('切换后端等待删除落定时，改写只交给发出通知的后端，期间再次切换 %s', async switchAgain => {
  const { holdRewrite, entries, contents } = await setup();
  const { mem: other } = await setup();
  const { w, afterDelete } = await holdRewrite('甲新正文');
  await other.saveMessage(sessionId, reply(3, '乙原文'));
  await other.saveMetadata('memory-vector-progress', sessionId, { upTo: 3 });
  entries.push({ sessionId, ...reply(3, '乙原文') });
  await w.provideMemory(other);
  await other.replaceMessageAt(sessionId, 3, '乙新正文', {});
  const rewriting = w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(3, '乙新正文')] });
  await flush();
  const { mem: third } = await setup();
  await third.saveMessage(sessionId, reply(3, '丙正文'));
  await third.saveMetadata('memory-vector-progress', sessionId, { upTo: 3 });
  await w.provideMemory(third, 'c', switchAgain ? 20 : 5);
  afterDelete.release();
  await rewriting;
  await flush();
  expect(contents()).toEqual([switchAgain ? '乙原文' : '乙新正文']);
});

it.each([true, false])('改写删掉原向量后切换后端，切回时恢复新正文一次，删除已返回 %s', async returned => {
  const { mem, holdRewrite, contents } = await setup();
  const { mem: other } = await setup();
  const { w, afterDelete } = await holdRewrite('新正文');
  await w.provideMemory(other);
  if (returned) afterDelete.release();
  await flush();
  expect(contents()).toEqual([]);
  expect(await mem.listMetadata('memory-vector-rewrites')).toHaveLength(1);
  await w.provideMemory(mem, 'a', 20);
  await flush();
  if (!returned) afterDelete.release();
  await flush();
  expect((await mem.getHistory(sessionId))[0].content).toBe('新正文');
  expect(contents()).toEqual(['新正文']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('同毫秒首条写入期间清空，排在后面的条目不再写入', async () => {
  const { start, mem, hold, entries } = await setup();
  const writing = hold();
  await mem.saveMessage(sessionId, reply(2, '首条'));
  await mem.saveMessage(sessionId, reply(2, '同组'));
  const w = await start({ writing });
  await writing.entered;
  const added = vi.spyOn(w.host.services.use.get(vectorstore)!, 'add');
  const clearing = w.clear();
  await flush();
  writing.release();
  await clearing;
  expect(added).not.toHaveBeenCalled();
  expect(entries).toEqual([]);
});

it('范围查询上限为 1 时，同毫秒消息整组收录和改写，后续位置继续推进', async () => {
  const { start, mem, contents, deletions } = await setup(1);
  await mem.saveMessage(sessionId, reply(2, '原文'));
  await mem.saveMessage(sessionId, { role: 'user', content: '同刻发言', timestamp: 2 });
  await mem.saveMessage(sessionId, reply(3, '之后的消息'));
  const w = await start();
  expect(contents()).toEqual(['原文', '同刻发言', '之后的消息']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
  await mem.replaceMessageAt(sessionId, 2, '两条都改', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '忽略通知正文')] });
  await flush();
  expect(contents()).toEqual(['之后的消息', '两条都改', '两条都改']);
  expect(deletions).toEqual([2, 3, 2].map(timestamp => ({ sessionId, timestamp })));
});

it('扩窗从同毫秒消息中选取紧邻记录，前后各取一条，忽略事件标记与系统记录', async () => {
  const { start, mem } = await setup(1);
  const w = await start({ window: 1 });
  await w.live(3, '命中');
  await mem.saveMessage(sessionId, reply(2, '更早'));
  await mem.saveMessage(sessionId, { role: 'user', content: '紧邻', timestamp: 2 });
  await mem.saveMessage(sessionId, { role: 'user', kind: 'event-marker', content: '分隔', timestamp: 2 });
  await mem.saveMessage(sessionId, turn(4, 3));
  await mem.saveMessage(sessionId, reply(4, '紧随'));
  await mem.saveMessage(sessionId, reply(4, '更晚'));
  expect((await w.recall()).results[0].context).toMatchObject([
    { role: 'user', text: expect.stringContaining('紧邻') },
    { role: 'assistant', text: expect.stringContaining('紧随') },
  ]);
});

it.each([false, true])('全部清向量在枚举前取已知会话的末尾，等待补收 %s，枚举期间的新消息保留', async waiting => {
  const { start, hold, contents, mem, waitForTurn } = await setup();
  const page = waiting ? await waitForTurn() : undefined;
  await mem.saveMessage(sessionId, reply(2, '原文'));
  const w = await start();
  await mem.saveMessage('其他', reply(1, '存量'));
  const gate = hold();
  const list = mem.listSessions.bind(mem);
  vi.spyOn(mem, 'listSessions').mockImplementationOnce(async () => {
    const ids = await list();
    await gate.wait();
    return ids;
  });
  const clearing = w.clear('all');
  await w.write(reply(3, '调用后立即写入'));
  await gate.entered;
  await w.live(4, '清理期间新增');
  page?.release();
  gate.release();
  await clearing;
  await flush();
  expect((await mem.getFullHistory(sessionId)).map(m => m.content)).toEqual(['原文', '调用后立即写入', '清理期间新增']);
  expect(contents()).toEqual(['调用后立即写入', '清理期间新增']);
  expect(await mem.getMetadata('memory-vector-progress', '其他')).toEqual({ upTo: 1 });
});

it('页内时间戳倒退时，收完此前的完整位置就停止，后面的消息不越过坏记录', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '先收'));
  await mem.saveMessage(sessionId, reply(3, '不越过'));
  const warn = vi.fn();
  vi.spyOn(mem, 'readEntries').mockResolvedValueOnce(
    [reply(2, '先收'), reply(1, '倒退'), reply(3, '不越过')].map(entry),
  );
  await start({ warn });
  expect(contents()).toEqual(['先收']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('读取向量收录历史失败'), expect.any(Error));
});

it('页首重复上一页末尾时停止，不能把重复页当作新一组继续读', async () => {
  const { mem, start, contents } = await setup();
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  await mem.saveMessage(sessionId, reply(3, '后续'));
  vi.spyOn(mem, 'readEntries').mockResolvedValueOnce([entry(reply(2, '重复'))]);
  const warn = vi.fn();
  await start({ warn });
  expect(contents()).toEqual([]);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('读取向量收录历史失败'), expect.any(Error));
});

it('页尾同毫秒的首条为空白，后半组仍写入一次，各命中按写入顺序取邻居', async () => {
  const { mem, start, contents } = await setup();
  const rows = Array.from({ length: 500 }, (_, i) => turn(i + 1, 1));
  await mem.appendEntries(
    sessionId,
    [...rows, reply(500, ' '), reply(500, '同刻前文'), reply(500, '紧邻'), reply(501, '命中')].map(entry),
  );
  const w = await start({ window: 1 });
  expect(contents()).toEqual(['同刻前文', '紧邻', '命中']);
  const { results } = await w.recall();
  expect(results[0].text).toContain('同刻前文');
  expect(results[0].context).toMatchObject([{ text: expect.stringContaining('紧邻') }]);
  expect(results[1].context).toMatchObject([
    { text: expect.stringContaining('同刻前文') },
    { text: expect.stringContaining('命中') },
  ]);
  expect(results[2].context).toMatchObject([{ text: expect.stringContaining('紧邻') }]);
});

it.each([false, true])('合并清空保留历史末尾的进度，等待补收 %s', async waiting => {
  const { start, mem, waitForTurn } = await setup();
  const page = waiting ? await waitForTurn() : undefined;
  const w = await start();
  await mem.saveMessage(sessionId, reply(2, '原文'));
  await w.clearHistory(['context', 'vector']);
  page?.release();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it('停用时等待在途向量化退出，即使提供者忽略中止也不写回', async () => {
  const { start, contents } = await setup();
  const w = await start({ block: '在途', ignoreAbort: true });
  await w.live(2, '在途');
  await w.gate.entered;
  const stopped = vi.fn();
  const closing = w.stop().then(stopped);
  await flush();
  expect(stopped).not.toHaveBeenCalled();
  w.gate.release();
  await closing;
  expect(contents()).toEqual([]);
});

it('顺序补收在按位置删除期间停用，未写入的位置留到下次补收', async () => {
  const { start, hold, contents } = await setup();
  const beforeDelete = hold();
  const w = await start({ beforeDelete });
  await w.live(2, '待收');
  await beforeDelete.entered;
  const stopping = w.stop();
  await flush();
  beforeDelete.release();
  await stopping;
  expect(contents()).toEqual([]);
  await start();
  expect(contents()).toEqual(['待收']);
});

it('同毫秒里有等待定稿的发言时整组等待，连续截断只向量化一次，内部注入不挡进度', async () => {
  const { start, mem, contents } = await setup();
  const embedded: string[] = [];
  await mem.saveMessage(sessionId, reply(2, '同组'));
  await mem.saveMessage(sessionId, arrived(2));
  const w = await start({ embedded });
  expect(contents()).toEqual([]);
  await w.write(turn(3, 3));
  await flush();
  await w.write(turn(4, 4));
  await w.write({ ...arrived(5), metadata: { arrived: true, source: 'internal' } });
  await flush();
  expect(embedded).toEqual(['同组']);
  expect(contents()).toEqual(['同组']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it('留着十条没定稿的入站、别的会话正在算向量时写下回合记录，各条只重读一次，之后各轮不再重读，定稿晚到照样收录', async () => {
  const { start, mem, contents } = await setup();
  const w = await start({ block: '占位', concurrency: 20 });
  const read = mem.readEntries.bind(mem);
  const reread: number[] = [];
  let total = 0;
  vi.spyOn(mem, 'readEntries').mockImplementation((id, query) => {
    // 这份记忆的读只走微任务，没完没了地重读时定时器轮不到、用例的时限不起作用：读满 1000 次就报错
    if (++total > 1000) throw new Error('一直在重读');
    if (id === sessionId && query.limit === 1) reread.push(query.after! + 1);
    return read(id, query);
  });
  await w.write(reply(1, '占位'), mem, 'other');
  await w.gate.entered;
  const waiting = Array.from({ length: 10 }, (_, i) => i + 2);
  for (const ts of waiting) await w.write(arrived(ts));
  await w.write({ ...reply(12, '第一答'), metadata: turn(12, 12).metadata });
  await flush();
  expect(reread).toEqual([...waiting, 12]);
  expect(contents()).toEqual(['第一答']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 12 });

  await w.write(arrived(13));
  await w.write({ ...reply(15, '第二答'), metadata: turn(15, 14).metadata });
  await flush();
  expect(reread.slice(11)).toEqual([13, 15]);

  await mem.replaceMessageAt(sessionId, 3, '晚到的定稿', {});
  await w.inbound({ role: 'user', content: '晚到的定稿', timestamp: 3 });
  await flush();
  expect(contents()).toEqual(['第一答', '第二答', '晚到的定稿']);
  const left = (await mem.listMetadata(REWRITES)).map(({ data }) => data.timestamp as number);
  expect(left.sort((a, b) => a - b)).toEqual([2, 4, 5, 6, 7, 8, 9, 10, 11, 13]);
});

it.each(['清空', '回滚'])('截断点放行多条入站，等待队列空位时%s，作废的页不再排入回复或推进进度', async action => {
  const { start, mem, contents, hold } = await setup();
  const w = await start({ block: '占位', max: 1 });
  await w.live(1, '占位');
  for (const ts of [2, 3]) await w.write(arrived(ts));
  await w.write({ ...reply(4, '作废的回复'), metadata: turn(4, 4).metadata });
  await flush();
  if (action === '清空') {
    const gate = hold();
    const read = mem.getFullHistory.bind(mem);
    vi.spyOn(mem, 'getFullHistory').mockImplementationOnce(async (...args) => {
      await gate.wait();
      return read(...args);
    });
    const clearing = w.clear();
    await gate.entered;
    await flush();
    gate.release();
    await clearing;
  } else await w.rollback(4);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(action === '清空' ? [] : ['占位']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: action === '清空' ? 4 : 3 });
});

it('向前分段扩窗时，两个时间段边界上的紧邻记录各取一次', async () => {
  const { start, mem } = await setup();
  const w = await start({ window: 2 });
  await w.live(7200000, '命中');
  for (const ts of [3599999, 3600000, 7200001]) await mem.saveMessage(sessionId, reply(ts, String(ts)));
  expect((await w.recall()).results[0].context).toMatchObject(
    [3599999, 3600000, 7200001].map(ts => ({ text: expect.stringContaining(String(ts)) })),
  );
});

it('命中点在页尾时继续取后文，凑够扩窗条数不再翻页', async () => {
  const { start, mem } = await setup();
  const w = await start({ window: 1 });
  await w.live(2, '命中');
  const read = vi.spyOn(mem, 'readEntries');
  // 先看命中还在不在历史里
  read.mockResolvedValueOnce([entry(reply(2, '命中'))]);
  read.mockResolvedValueOnce([reply(1, '前文'), reply(2, '命中')].map(entry));
  read.mockResolvedValueOnce([entry(reply(3, '紧随'))]);
  expect((await w.recall()).results[0].context).toMatchObject([
    { text: expect.stringContaining('前文') },
    { text: expect.stringContaining('紧随') },
  ]);
  expect(read).toHaveBeenCalledTimes(3);
});

it('清空前读出的页在恢复后才返回，不误判为时间倒退，也不漏掉等待中的新消息', async () => {
  const { start, mem, holdFirstPage, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '清空前'));
  const page = holdFirstPage();
  const warn = vi.fn();
  const w = await start({ warn });
  await page.entered;
  await w.clear('all');
  await w.write(reply(3, '新消息'));
  page.release();
  await flush();
  expect(contents()).toEqual(['新消息']);
  expect(warn).not.toHaveBeenCalled();
});

it('启动等待重做记录时，全部清向量等它读出来再清，记录一并去掉', async () => {
  const { start, mem, holdMetadataRead, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '清空前'));
  await mem.saveMetadata('memory-vector-rewrites', 'pending', { sessionId, timestamp: 2, insert: true });
  const gate = holdMetadataRead('memory-vector-rewrites');
  const w = await start();
  await gate.entered;
  const clearing = w.clear('all');
  gate.release();
  await clearing;
  await w.live(3, '新消息');
  expect(contents()).toEqual(['新消息']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('回滚到会话的第一条、删会话时向量没删成：删成之前也召回不到', async () => {
  const rolledBack = await setup();
  const { w } = await undeletable(rolledBack);
  expect(rolledBack.contents()).toContain('回滚的');
  expect(JSON.stringify(await w.recall())).toContain('留着的');
  expect(JSON.stringify(await w.recall())).not.toContain('回滚的');

  const deleted = await setup();
  const again = await undeletableSession(deleted);
  await again.w.write(reply(5, '同名会话说的'));
  expect(deleted.contents()).toEqual(['删掉的甲', '删掉的乙']);
  expect((await again.w.recall()).results).toEqual([]);
});

it('别的会话里等着删的，不挡这个会话里同一时刻的', async () => {
  const { start, mem, contents } = await setup();
  const w = await start();
  const other = 'webui:other';
  await w.live(2, '这边的');
  await w.write(reply(2, '那边的'), mem, other);
  await flush();
  const store = w.host.services.use.get(vectorstore) as Required<VectorStoreService>;
  vi.spyOn(store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await mem.deleteMessagesByTimestamps(other, [2]);
  await w.bus.emit('memory:messages-deleted', { sessionId: other, timestamps: [2] });
  expect(contents()).toEqual(['这边的', '那边的']);
  expect(JSON.stringify(await w.recall())).toContain('这边的');
});

it('收录失败留着的几条里，再试的那一条仍失败：后面的不跟着试，等下一次收录成功', async () => {
  const { start } = await setup();
  const tried: string[] = [];
  const w = await start({
    reject: text => {
      tried.push(text);
      return !text.startsWith('收得进的');
    },
  });
  for (const [timestamp, content] of [
    [2, '一'],
    [3, '二'],
    [4, '收得进的甲'],
  ] as const)
    await w.live(timestamp, content);
  await flush();
  expect(tried).toEqual(['一', '二', '收得进的甲', '一']);
  await w.rollback(3);
  await flush();
  expect(tried).toHaveLength(4);
  await w.live(5, '三');
  await w.rollback(2);
  await flush();
  await w.live(6, '收得进的乙');
  await flush();
  expect(tried).toEqual(['一', '二', '收得进的甲', '一', '三', '收得进的乙', '三']);
});

it.each([
  ['历史清掉了的', (w: Started) => w.clearHistory(['context'])],
  [
    '改写成了空白的',
    async ({ bus }: Started, mem: MemoryService) => {
      await mem.replaceMessageAt(sessionId, 2, ' ', {});
      await bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, ' ')] });
    },
  ],
])('收录失败留着的几条里，最早的一条已没有可收的（%s）：又收得进之后，后面的照样接着补', async (_, empty) => {
  const { start, mem, contents } = await setup();
  let down = true;
  const w = await start({ reject: () => down });
  await w.live(2, '没有了的');
  const other = 'webui:other';
  for (const timestamp of [3, 4]) await w.write(reply(timestamp, `另一处第 ${timestamp} 句`), mem, other);
  await flush();
  await empty(w, mem);
  await flush();
  down = false;
  await w.write(reply(5, '恢复之后的'), mem, other);
  await vi.waitFor(() => expect(contents()).toEqual(['恢复之后的', '另一处第 3 句', '另一处第 4 句']));
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

/** 这个会话的收录进度写不进：写到一半停着，放行之后失败 */
function failProgress(mem: MemoryService, step: ReturnType<typeof holdStep>, id: string) {
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementation(async (namespace, key, data) => {
    if (namespace !== 'memory-vector-progress' || key !== id) return save(namespace, key, data);
    await step.wait();
    throw new Error('磁盘已满');
  });
}

it('停下的那一刻有一笔收录进度写不进：照样等正在清空的向量清完', async () => {
  const { start, mem, hold } = await setup();
  const beforeDelete = hold();
  const w = await start({ beforeDelete, reject: text => text === '收录失败的' });
  await w.live(2, '收录失败的');
  const clearing = w.clear();
  await beforeDelete.entered;
  const progress = hold();
  failProgress(mem, progress, 'webui:other');
  // 工具结果不收录，只推进度
  await w.write({ role: 'tool', content: '工具结果', timestamp: 3, toolCallId: 'c1' }, mem, 'webui:other');
  await progress.entered;
  const stopped = vi.fn();
  const stopping = w.stop().then(stopped);
  progress.release();
  await flush();
  expect(stopped).not.toHaveBeenCalled();
  beforeDelete.release();
  await Promise.all([clearing, stopping]);
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('删会话时它的收录进度正写着、又写不进：已存的进度照样删掉', async () => {
  const { start, mem, hold } = await setup();
  const w = await start();
  await w.live(2, '一');
  await vi.waitFor(async () => expect(await mem.listMetadata('memory-vector-progress')).toHaveLength(1));
  const progress = hold();
  failProgress(mem, progress, sessionId);
  await w.live(3, '二');
  await progress.entered;
  const deleting = w.bus.emit('session:deleted', sessionId);
  progress.release();
  await deleting;
  expect(await mem.listMetadata('memory-vector-progress')).toEqual([]);
});

/** 启动时读不出这一类元数据，启动之后又读得出 */
async function startUnreadable(
  { start, mem }: Awaited<ReturnType<typeof setup>>,
  unreadable: string,
  opts?: Parameters<typeof start>[0],
) {
  const list = mem.listMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'listMetadata').mockImplementation(async namespace => {
    if (namespace !== unreadable) return list(namespace);
    throw new Error('连接断开');
  });
  const w = await start(opts);
  spy.mockRestore();
  return w;
}

/** 删会话时向量没删成；再启动时读不出重做记录，同名会话里说了一句、收好了，停下 */
async function rebuiltUnread(s: Awaited<ReturnType<typeof setup>>) {
  const { w, recover } = await undeletableSession(s);
  recover();
  await w.stop();
  const again = await startUnreadable(s, REWRITES);
  await again.live(5, '同名会话说的');
  expect(s.contents()).toContain('同名会话说的');
  await again.stop();
}

it.each([
  ['停下', (w: Started) => w.stop()],
  // 崩溃：什么都来不及写，在等的那一步一直不返回
  ['崩溃', async () => {}],
])('启动时读不出重做记录：同名会话说的，下次启动旧的删完、它还没重收就%s，再启动照样收', async (_, interrupt) => {
  const s = await setup();
  await rebuiltUnread(s);
  const reading = s.hold();
  const spy = vi.spyOn(s.mem, 'readEntries').mockImplementation(async () => {
    await reading.wait();
    return [];
  });
  const interrupted = await s.start();
  await reading.entered;
  expect(s.contents()).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  spy.mockRestore();
  await interrupt(interrupted);
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['同名会话说的']);
});

it('启动时读不出重做记录：同名会话说的，下次启动旧的删完、它的历史读不出来，再启动照样收', async () => {
  const s = await setup();
  await rebuiltUnread(s);
  const spy = vi.spyOn(s.mem, 'readEntries').mockRejectedValue(new Error('读失败'));
  const w = await s.start();
  expect(s.contents()).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  spy.mockRestore();
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['同名会话说的']);
});

it.each([
  ['撤销回滚放回的', 5],
  ['补记的', 4],
])('启动时读不出重做记录：同名会话里%s，位置在已存的进度之前，下次启动旧的删完照样在', async (_, timestamp) => {
  const s = await setup();
  const { w, recover } = await undeletableSession(s);
  for (const ts of [5, 6]) await w.live(ts, `同名会话第 ${ts} 句`);
  recover();
  await w.rollback(5);
  await w.stop();
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 6 });
  const again = await startUnreadable(s, REWRITES);
  await s.mem.saveMessage(sessionId, reply(timestamp, '写回去的'));
  await again.bus.emit('memory:messages-inserted', { sessionId, timestamps: [timestamp] });
  await flush();
  expect(s.contents()).toContain('写回去的');
  await again.stop();
  await s.start();
  await flush();
  expect(s.contents().sort()).toEqual(['写回去的', '同名会话第 6 句'].sort());
});

it.each([
  ['停下', (w: Started) => w.stop()],
  ['崩溃', async () => {}],
])('删会话没做完的，下次启动去掉了进度、向量又没删成就%s：同名会话说的，再启动都收得到', async (_, interrupt) => {
  const s = await setup();
  const { w } = await undeletableSession(s);
  await w.live(5, '那次说的');
  await w.stop();
  const again = await s.start({ brokenDelete: true });
  await again.live(6, '这次说的');
  expect(s.contents()).toEqual(['删掉的甲', '删掉的乙']);
  await interrupt(again);
  await s.start();
  await flush();
  expect(s.contents().sort()).toEqual(['这次说的', '那次说的'].sort());
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

/** 删会话没做完、同名会话里说了一句；再启动时去不掉已存的进度 */
async function undeletableProgress(s: Awaited<ReturnType<typeof setup>>) {
  const { w } = await undeletableSession(s);
  await w.live(5, '那次说的');
  await w.stop();
  const drop = s.mem.deleteMetadata.bind(s.mem);
  const spy = vi.spyOn(s.mem, 'deleteMetadata').mockImplementation(async (ns, key) => {
    if (ns === 'memory-vector-progress') throw new Error('磁盘已满');
    return drop(ns, key);
  });
  const again = await s.start();
  await again.live(6, '这次说的');
  spy.mockRestore();
  return again;
}

it('删会话没做完的，下次启动时去不掉进度：不删向量、旧的召回不到、新说的先不收，再启动都做完', async () => {
  const s = await setup();
  const w = await undeletableProgress(s);
  expect(s.contents()).toEqual(['删掉的甲', '删掉的乙']);
  expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data.removed ?? data.timestamp).sort()).toEqual([
    5,
    6,
    'all',
  ]);
  expect((await w.recall()).results).toEqual([]);
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents().sort()).toEqual(['这次说的', '那次说的'].sort());
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it.each([
  ['去不掉进度', undeletableProgress],
  [
    '重收好了、没有再说话',
    async (s: Awaited<ReturnType<typeof setup>>) => {
      const { w } = await undeletableSession(s);
      await w.live(5, '那次说的');
      await w.stop();
      const again = await s.start();
      await flush();
      expect(s.contents()).toEqual(['那次说的']);
      return again;
    },
  ],
  [
    '向量没删成、后来才删成',
    async (s: Awaited<ReturnType<typeof setup>>) => {
      const { w } = await undeletableSession(s);
      await w.live(5, '那次说的');
      await w.stop();
      const opts = { brokenDelete: true };
      const again = await s.start(opts);
      await again.live(6, '这次说的');
      opts.brokenDelete = false;
      // 别的会话里收成了一句，带出再删与再试
      await again.write(reply(7, '别处说的'), s.mem, 'webui:other');
      await vi.waitFor(() => expect(s.contents().sort()).toEqual(['别处说的', '这次说的', '那次说的'].sort()));
      return again;
    },
  ],
])('删会话没做完的，下次启动时%s，这时清空向量：清掉了，再启动也不收回来', async (_, prepare) => {
  const s = await setup();
  const w = await prepare(s);
  await w.clear();
  expect(s.contents().filter(text => text !== '别处说的')).toEqual([]);
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents().filter(text => text !== '别处说的')).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('删会话没做完的，下次启动从头收同名会话：只从首次启用的时刻起', async () => {
  const s = await setup();
  await s.mem.saveMetadata('memory-vector', 'progress-floor', { at: 2 });
  const { w } = await undeletableSession(s);
  await w.live(5, '启用之后的');
  await w.stop();
  await s.mem.saveMessage(sessionId, reply(1, '启用之前的'));
  const embedded: string[] = [];
  const again = await s.start({ embedded });
  // 迟到的写入通知不多算一次
  await again.bus.emit('message-archive:written', { sessionId, message: reply(5, '启用之后的') });
  await flush();
  expect(embedded).toEqual(['启用之后的']);
  expect(s.contents()).toEqual(['启用之后的']);
});

it('删会话没做完的，读重做记录的途中停下、有清空在等它读出来：清空报失败，停下之后不再动进度', async () => {
  const s = await setup();
  const { w } = await undeletableSession(s);
  await w.live(5, '那次说的');
  await w.stop();
  const gate = s.holdMetadataRead(REWRITES);
  const again = await s.start();
  await gate.entered;
  const clearing = again.tryClear();
  const stopping = again.stop();
  gate.release();
  expect(await clearing).toMatchObject([{ success: false }]);
  await stopping;
  expect(s.contents()).toEqual(['删掉的甲', '删掉的乙']);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
});

it.each([
  ['收录进度', 'memory-vector-progress'],
  ['重做记录', REWRITES],
])('启动时读不出%s：这次运行里说的当场收录、不记进度，清空向量报失败；再启动补上停着时说的，清得掉', async (_, unreadable) => {
  const s = await setup();
  const first = await s.start();
  await first.live(2, '收录过的');
  await first.stop();
  await s.mem.saveMessage(sessionId, reply(3, '停着时说的'));
  const w = await startUnreadable(s, unreadable);
  await w.live(4, '新说的');
  for (const scope of ['session', 'all'] as const)
    expect(await w.tryClear(scope)).toMatchObject([
      { success: false, message: { source: '向量清空失败：读不出收录进度或重做记录，重启之后再清' } },
    ]);
  expect(s.contents()).toEqual(['收录过的', '新说的']);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  await w.stop();
  const again = await s.start();
  await flush();
  expect(s.contents()).toEqual(['收录过的', '停着时说的', '新说的']);
  await again.clear();
  await again.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual([]);
});

it('启动时读不出重做记录的这次运行里删会话：下次启动清掉它的向量', async () => {
  const s = await setup();
  const first = await s.start();
  await first.live(2, '收录过的');
  await first.stop();
  const w = await startUnreadable(s, REWRITES);
  await w.deleteSession();
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it.each([
  [
    '撤销以前的回滚，放回的',
    async ({ bus }: Started, mem: MemoryService) => {
      await mem.saveMessage(sessionId, reply(3, '放回的'));
      await bus.emit('memory:messages-inserted', { sessionId, timestamps: [3] });
    },
    ['收录过的', '放回的', '新说的'],
  ],
  [
    '以前收录过的，改写后的',
    async ({ bus }: Started, mem: MemoryService) => {
      await mem.replaceMessageAt(sessionId, 2, '改写后', {});
      await bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
    },
    ['改写后', '新说的'],
  ],
])('启动时读不出收录进度的这次运行里：%s当场收录，不从头再读，再启动也在', async (_, change, expected) => {
  const s = await setup();
  const first = await s.start();
  await first.live(2, '收录过的');
  await first.live(3, '放回的');
  await first.rollback(3);
  await first.stop();
  const read = vi.spyOn(s.mem, 'readEntries');
  const w = await startUnreadable(s, 'memory-vector-progress');
  await change(w, s.mem);
  await w.live(4, '新说的');
  expect(s.contents().sort()).toEqual([...expected].sort());
  expect(read.mock.calls.filter(([, page]) => page.limit !== 1)).toEqual([]);
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents().sort()).toEqual([...expected].sort());
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it.each([
  ['回滚了', (w: Started) => w.rollback(2)],
  ['随会话删了', (w: Started) => w.deleteSession()],
])('收录失败留着的几条里，再试的那一条正算着向量时%s：后面的照样接着补', async (_, remove) => {
  const { start, mem, contents } = await setup();
  const opts = { block: '', reject: () => true };
  const w = await start(opts);
  await w.live(2, '去掉的');
  const other = 'webui:other';
  for (const timestamp of [3, 4]) await w.write(reply(timestamp, `另一处第 ${timestamp} 句`), mem, other);
  await flush();
  Object.assign(opts, { block: '去掉的', reject: () => false });
  await w.write(reply(5, '恢复之后的'), mem, other);
  await w.gate.entered;
  await remove(w);
  await vi.waitFor(() => expect(contents()).toEqual(['恢复之后的', '另一处第 3 句', '另一处第 4 句']));
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('照重做记录收的位置，顺读读到时不再另收一遍', async () => {
  const { start, mem, contents } = await setup();
  for (const ts of [2, 3]) await mem.saveMessage(sessionId, reply(ts, `第 ${ts} 句`));
  await mem.saveMetadata(REWRITES, 'left', { sessionId, timestamp: 2, insert: true });
  const embedded: string[] = [];
  await start({ embedded });
  await flush();
  expect(embedded.sort()).toEqual(['第 2 句', '第 3 句']);
  expect(contents().sort()).toEqual(['第 2 句', '第 3 句']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 3 });
  expect(await mem.listMetadata(REWRITES)).toEqual([]);
});

it('删会话时向量一直删不成：每次启动，同名会话说过的各只留一份重做记录，恢复之后各算一次向量', async () => {
  const s = await setup();
  const { w } = await undeletableSession(s);
  for (const ts of [5, 6]) await w.live(ts, `同名会话第 ${ts} 句`);
  await w.stop();
  const left = async () => (await s.mem.listMetadata(REWRITES)).map(({ data }) => data.timestamp ?? data.removed);
  expect((await left()).sort()).toEqual([5, 6, 'all']);
  for (let run = 0; run < 2; run++) {
    const again = await s.start({ brokenDelete: true });
    await flush();
    await again.stop();
    expect((await left()).sort()).toEqual([5, 6, 'all']);
  }
  const embedded: string[] = [];
  await s.start({ embedded });
  await flush();
  expect(embedded.sort()).toEqual(['同名会话第 5 句', '同名会话第 6 句']);
  expect(s.contents().sort()).toEqual(['同名会话第 5 句', '同名会话第 6 句']);
  expect(await left()).toEqual([]);
});

it('启动时读不出收录进度的这次运行里被拒收的一条：再启动，重做记录还是一份', async () => {
  const s = await setup();
  const w = await startUnreadable(s, 'memory-vector-progress', { reject: () => true });
  await w.live(2, '拒收');
  await w.stop();
  await s.start({ reject: () => true });
  await flush();
  expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([
    { sessionId, timestamp: 2, insert: true },
  ]);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it('收录失败、重做记录写不进的一条，随后改写、改写的记录写得进：崩溃之后再启动照样收录', async () => {
  const s = await setup();
  const w = await s.start({ reject: () => true });
  const recover = rejectRewrites(s.mem);
  await w.live(2, '没收成的');
  recover();
  await s.mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([{ sessionId, timestamp: 2 }]);
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['改写后']);
});

/** 照重做记录收位置 2，这时顺读还停在它前面：排在前面的会话的历史还没读完 */
async function redoneUnread(s: Awaited<ReturnType<typeof setup>>, opts?: Parameters<typeof s.start>[0]) {
  await s.mem.saveMetadata(REWRITES, 'left', { sessionId, timestamp: 2, insert: true });
  const page = await s.waitForTurn();
  const w = await s.start(opts);
  await page.entered;
  return { w, page };
}

it.each([
  ['正算着向量', { block: '原文' }],
  ['收好了', {}],
])('照重做记录收的位置%s、顺读还没到它，这时改写：换成改写后的正文', async (_, opts) => {
  const s = await setup();
  await s.mem.saveMessage(sessionId, reply(2, '原文'));
  const { w, page } = await redoneUnread(s, opts);
  await s.mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  w.gate.release();
  page.release();
  await flush();
  expect(s.contents()).toEqual(['改写后']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it.each([
  ['按插入放回', ({ bus }: Started) => bus.emit('memory:messages-inserted', { sessionId, timestamps: [2] })],
  ['重新写入', ({ bus }: Started) => bus.emit('message-archive:written', { sessionId, message: reply(2, '放回的') })],
])('照重做记录收的位置收好了、顺读还没到它，这时回滚又%s：照样收录', async (_, notify) => {
  const s = await setup();
  await s.mem.saveMessage(sessionId, reply(2, '原文'));
  const { w, page } = await redoneUnread(s);
  expect(s.contents()).toEqual(['原文']);
  await w.rollback(2);
  expect(s.contents()).toEqual([]);
  await s.mem.saveMessage(sessionId, reply(2, '放回的'));
  await notify(w);
  page.release();
  await flush();
  expect(s.contents()).toEqual(['放回的']);
});

it('照重做记录收时历史里已没有、顺读还没到那里，这时按插入放回：照样收录', async () => {
  const s = await setup();
  const { w, page } = await redoneUnread(s);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  await s.mem.saveMessage(sessionId, reply(2, '放回的'));
  await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [2] });
  page.release();
  await flush();
  expect(s.contents()).toEqual(['放回的']);
});

it('照重做记录收的位置正读着历史、顺读还没到它，这时定稿：按定稿的收', async () => {
  const s = await setup();
  await s.mem.saveMessage(sessionId, arrived(2));
  const reading = s.holdFirstPage(true);
  const { w } = await redoneUnread(s);
  await reading.entered;
  await finalize(s, w);
  reading.release();
  await flush();
  expect(s.contents()).toEqual(['定稿']);
});

/** 位置 2 的入站到了还没定稿，一轮完了，进度越过它 */
async function passedArrival(s: Awaited<ReturnType<typeof setup>>, opts?: Parameters<typeof s.start>[0]) {
  const w = await s.start(opts);
  await w.write(arrived(2));
  await w.write(turn(4, 3));
  await flush();
  return w;
}
const waiting = { sessionId, timestamp: 2, insert: true };
/** 位置 2 的识图完了：先改历史，再报定稿 */
async function finalize(s: Awaited<ReturnType<typeof setup>>, w?: Started) {
  const final = { role: 'user' as const, content: '定稿', timestamp: 2 };
  await s.mem.replaceMessageAt(sessionId, 2, final.content, {});
  await w?.inbound(final);
  await flush();
}

it('进度越过还没定稿的入站时留下重做记录：每次启动接着等、不算向量，定稿收成了才去掉', async () => {
  const s = await setup();
  const embedded: string[] = [];
  let w = await passedArrival(s, { embedded });
  for (let run = 0; run < 2; run++) {
    expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
    expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([waiting]);
    await w.stop();
    w = await s.start({ embedded });
    await flush();
  }
  expect(embedded).toEqual([]);
  await finalize(s, w);
  expect(embedded).toEqual(['定稿']);
  expect(s.contents()).toEqual(['定稿']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  // 定稿之后的改写照常替换
  await s.mem.replaceMessageAt(sessionId, 2, '改写后', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '改写后')] });
  await flush();
  expect(s.contents()).toEqual(['改写后']);
});

it('进度越过还没定稿的入站，定稿晚到、正算着向量时停下：再启动补上', async () => {
  const s = await setup();
  const w = await passedArrival(s, { block: '定稿' });
  await finalize(s, w);
  await w.gate.entered;
  await w.stop();
  expect(s.contents()).toEqual([]);
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['定稿']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('进度越过还没定稿的入站，定稿时向量记忆不在：再启动补上', async () => {
  const s = await setup();
  const w = await passedArrival(s);
  await w.stop();
  await finalize(s);
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['定稿']);
});

it('进度越过还没定稿的入站，定稿晚到时收录失败、重做记录也写不进：再启动补上', async () => {
  const s = await setup();
  const w = await passedArrival(s, { reject: () => true });
  const recover = rejectRewrites(s.mem);
  await finalize(s, w);
  await w.stop();
  recover();
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['定稿']);
});

it('进度要越过还没定稿的入站、重做记录写不进：停在它前面，定稿收成了接着走', async () => {
  const s = await setup();
  const recover = rejectRewrites(s.mem);
  const w = await passedArrival(s);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 1 });
  recover();
  await finalize(s, w);
  expect(s.contents()).toEqual(['定稿']);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('进度要越过还没定稿的入站、重做记录写不进：又一轮完了时写得进，进度越过它，停下之后记录一份', async () => {
  const s = await setup();
  const recover = rejectRewrites(s.mem);
  const w = await passedArrival(s);
  recover();
  await w.write(turn(6, 5));
  await flush();
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 6 });
  await w.stop();
  expect((await s.mem.listMetadata(REWRITES)).map(({ data }) => data)).toEqual([waiting]);
});

it('一轮完了、放行的几条正等队列空位时其中一条定稿：只算一次向量', async () => {
  const s = await setup();
  const embedded: string[] = [];
  const w = await s.start({ block: '占位', max: 1, embedded });
  for (const ts of [2, 3, 4]) await w.write(arrived(ts));
  await w.write(reply(1, '占位'), s.mem, 'other');
  await w.gate.entered;
  // 位置 2 占着队列，3 在等空位，4 还没轮到
  await w.write(turn(6, 5));
  await flush();
  await s.mem.replaceMessageAt(sessionId, 4, '定稿', {});
  await w.inbound({ role: 'user', content: '定稿', timestamp: 4 });
  w.gate.release();
  await flush();
  expect(embedded).toEqual(['占位', '定稿']);
});

it('内部注入的入站按插入收时还带着未定稿的标记：不收录，不留重做记录', async () => {
  const s = await setup();
  await s.mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 9 });
  const w = await s.start();
  await w.write({ ...arrived(2), metadata: { arrived: true, source: 'internal' } });
  await flush();
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('进度要越过还没定稿的入站，重做记录还在写就定稿、随后没写进：收成了进度接着走', async () => {
  const s = await setup();
  const w = await s.start();
  const saving = s.hold();
  const save = s.mem.saveMetadata.bind(s.mem);
  vi.spyOn(s.mem, 'saveMetadata').mockImplementation(async (ns, ...rest) => {
    if (ns !== REWRITES) return save(ns, ...rest);
    await saving.wait();
    throw new Error('磁盘已满');
  });
  await w.write(arrived(2));
  await w.write(turn(4, 3));
  await saving.entered;
  await finalize(s, w);
  saving.release();
  await flush();
  expect(s.contents()).toEqual(['定稿']);
  expect(await s.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
});

it.each([
  ['回滚', (w: Started) => w.rollback(2)],
  ['清空向量', (w: Started) => w.clear()],
  ['删会话', (w: Started) => w.deleteSession()],
])('进度越过还没定稿的入站，%s时去掉它的重做记录', async (_, remove) => {
  const s = await setup();
  const w = await passedArrival(s);
  await remove(w);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('同一毫秒里定稿了的先收，进度越过还没定稿的一条：定稿时向量记忆不在，再启动补上', async () => {
  const s = await setup();
  for (const message of [reply(2, '同组的回复'), arrived(2)]) await s.mem.saveMessage(sessionId, message);
  const w = await s.start();
  await w.write(turn(4, 3));
  await flush();
  expect(s.contents()).toEqual(['同组的回复']);
  await w.stop();
  await s.mem.clearSession(sessionId);
  await s.mem.saveMessage(sessionId, reply(2, '同组的回复'));
  await s.mem.saveMessage(sessionId, { role: 'user', content: '定稿', timestamp: 2 });
  await s.start();
  await flush();
  expect(s.contents()).toEqual(['同组的回复', '定稿']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

/** 回滚的向量没删成就停下，停着时撤销了回滚：再启动照记录删之前，放回的会照插入重收 */
async function restoredOffline(s: Awaited<ReturnType<typeof setup>>) {
  const { w, recover } = await undeletable(s);
  recover();
  await w.stop();
  await s.mem.clearSession(sessionId);
  for (const message of [reply(2, '放回的'), reply(3, '留着的')]) await s.mem.saveMessage(sessionId, message);
}

it('照上次的记录删回滚的向量，正看着历史里放回了哪几条，这时清空向量：清掉了，放回的不再收', async () => {
  const s = await setup();
  await restoredOffline(s);
  const page = s.holdFirstPage();
  const w = await s.start();
  await page.entered;
  const clearing = w.clear();
  await flush();
  page.release();
  await clearing;
  await flush();
  expect(s.contents()).toEqual([]);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

it('清空向量的途中，别的会话收成了一句、带出再删回滚的向量：清掉了，放回的不再收', async () => {
  const s = await setup();
  await restoredOffline(s);
  // 启动时那一次历史读不出来，留着再删
  vi.spyOn(s.mem, 'readEntries').mockRejectedValueOnce(new Error('读失败'));
  const w = await s.start();
  const reading = s.hold();
  const tail = s.mem.getFullHistory.bind(s.mem);
  vi.spyOn(s.mem, 'getFullHistory').mockImplementationOnce(async (...args) => {
    await reading.wait();
    return tail(...args);
  });
  const clearing = w.clear();
  await reading.entered;
  await w.write(reply(7, '别处说的'), s.mem, 'other');
  await flush();
  reading.release();
  await clearing;
  await flush();
  expect(s.contents()).toEqual(['别处说的']);
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
});

/** 重做记录去不掉（记忆后端的盘满了），交回恢复 */
function keepRewrites(mem: MemoryService) {
  const drop = mem.deleteMetadata.bind(mem);
  const spy = vi.spyOn(mem, 'deleteMetadata').mockImplementation(async (ns, key) => {
    if (ns === REWRITES) throw new Error('磁盘已满');
    return drop(ns, key);
  });
  return () => spy.mockRestore();
}

it.each([
  [
    '收录失败留着的',
    async ({ start, mem }: Awaited<ReturnType<typeof setup>>) => {
      const w = await start({ reject: () => true });
      await w.live(2, '清掉的');
      return { w, recover: keepRewrites(mem) };
    },
  ],
  [
    '收成时没去掉的',
    async ({ start, mem }: Awaited<ReturnType<typeof setup>>) => {
      const w = await start();
      await w.live(2, '清掉的');
      const recover = keepRewrites(mem);
      await w.bus.emit('memory:messages-inserted', { sessionId, timestamps: [2] });
      await flush();
      return { w, recover };
    },
  ],
  [
    '回滚删完了没去掉、消息又放回的',
    async ({ start, mem }: Awaited<ReturnType<typeof setup>>) => {
      const w = await start();
      await w.live(2, '清掉的');
      const recover = keepRewrites(mem);
      await w.rollback(2);
      await mem.saveMessage(sessionId, reply(2, '清掉的'));
      return { w, recover };
    },
  ],
])('清空向量时%s重做记录去不掉：报没清成，去得掉了再清，重启之后也不收回来', async (_, leave) => {
  const s = await setup();
  const { w, recover } = await leave(s);
  for (const scope of ['session', 'all'] as const)
    expect(await w.tryClear(scope)).toMatchObject([
      { success: false, message: { source: '向量清空失败：重做记录去不掉，下次启动会照它把清掉的收回来' } },
    ]);
  recover();
  await w.clear();
  expect(await s.mem.listMetadata(REWRITES)).toEqual([]);
  await w.stop();
  await s.start();
  await flush();
  expect(s.contents()).toEqual([]);
});
