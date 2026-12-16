import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import * as progress from '../../packages/plugin-memory-vector/src/progress.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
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
async function setup() {
  const base = new App({ logger: silentLogger() });
  apps.push(base);
  await base.plugins.register(memoryInMemory);
  const mem = base.bind({ services }).services.use.get(memory)!;
  await mem.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  const entries: Record<string, unknown>[] = [];
  function hold() {
    const gate = deferred(),
      entered = deferred();
    releases.push(gate.resolve);
    return {
      wait: async () => {
        entered.resolve();
        await gate.promise;
      },
      entered: entered.promise,
      release: gate.resolve,
    };
  }
  async function start(
    opts: {
      block?: string;
      withoutMemory?: boolean;
      embedded?: string[];
      writing?: ReturnType<typeof hold>;
      warn?: (...args: unknown[]) => void;
      fail?: boolean;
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
    const host = app.bind({ provide, events, hooks });
    const gate = hold();
    if (!opts.withoutMemory) host.provide.use(memory, mem);
    host.provide.use(sessionManager, { getSession: () => undefined, listSessions: () => [{ id: sessionId }] } as never);
    host.provide.use(embedding, {
      modelId: 'test:A',
      async embed(text, options) {
        opts.embedded?.push(text);
        if (opts.block && text.includes(opts.block)) {
          const signal = options?.signal;
          if (signal) signal.addEventListener('abort', () => gate.release(), { once: true });
          await gate.wait();
          signal?.throwIfAborted();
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
      async size() {
        return entries.length;
      },
      async save() {},
      async clear() {
        entries.length = 0;
      },
      async deleteByFilter(filter) {
        const size = entries.length;
        const kept = entries.filter(e => !Object.entries(filter).every(([k, v]) => e[k] === v));
        entries.splice(0, size, ...kept);
        return size - kept.length;
      },
    });
    const registered: Omit<RegisteredTool, 'pluginName'>[] = [];
    host.provide.use(tools, stubBoundTools({ onRegister: tool => registered.push(tool) }));
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(vector, {
      search: { perItemMaxChars: opts.chars ?? 0, minScore: 0 },
      indexing: { concurrency: opts.concurrency ?? 1, maxQueueSize: opts.max ?? 10 },
      contextExpand: { window: opts.window ?? 0, crossSession: true },
    });
    if (app.plugins.getPlugin(vector.name)?.state !== 'active') throw new Error('向量记忆未激活');
    await flush();
    const bus = host.events.use;
    const recall = registered.find(tool => tool.definition.function.name === 'memory_recall')!;
    return {
      bus,
      parameters: recall.definition.function.parameters,
      host,
      app,
      gate,
      stop: async () => {
        await app.stop();
        apps.splice(apps.indexOf(app), 1);
      },
      async live(timestamp: number, content: string, store = mem) {
        const message = reply(timestamp, content);
        await store.saveMessage(sessionId, message);
        await bus.emit('message-archive:written', { sessionId, message });
        await bus.emit('assistant:message:archived', { sessionId, message });
        await flush();
      },
      inbound(archivedMessage: Message & { content: string; timestamp: number }) {
        return bus.emit('inbound:message:archived', {
          sessionId,
          incoming: { sessionId, platform: 'webui', content: archivedMessage.content },
          archivedMessage,
        });
      },
      async clearHistory(types?: string[]) {
        const results: HookContextMap['memory:clear']['results'] = [];
        await host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types, results }, async () => {
          await mem.clearSession(sessionId);
          results.push({ source: 'memory', type: types ? 'context' : undefined, success: true, message: '已清理' });
        });
      },
      async clear(scope: 'all' | 'session' = 'session') {
        const results: HookContextMap['memory:clear']['results'] = [];
        await host.hooks.use.run('memory:clear', {
          scope,
          sessionId,
          types: ['vector'],
          results,
        });
        expect(results.map(r => r.success)).toContain(true);
      },
      async recall(signal?: AbortSignal, contextWindow?: number, query = '检索') {
        const args = { query, scope: 'session', contextWindow };
        return JSON.parse((await recall.handler(args, toolContext({ sessionId, signal }))) as string);
      },
    };
  }
  function holdProgressRead() {
    const gate = hold();
    const list = mem.listMetadata.bind(mem);
    vi.spyOn(mem, 'listMetadata').mockImplementation(async ns => {
      if (ns === 'memory-vector-progress') await gate.wait();
      return list(ns);
    });
    return gate;
  }
  function holdFirstPage() {
    const page = hold();
    const read = mem.getMessagesBySessionRange.bind(mem);
    vi.spyOn(mem, 'getMessagesBySessionRange').mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      await page.wait();
      return result;
    });
    return page;
  }
  return { mem, entries, start, hold, holdFirstPage, holdProgressRead, contents: () => entries.map(e => e.content) };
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
    const { start, mem, contents } = await setup();
    const w = await start({ block: '旧消息' });
    await w.live(2, '旧消息');
    await w.gate.entered;
    if (action === '清空') await w.clear();
    else {
      await mem.deleteMessagesByTimestamps(sessionId, [2]);
      await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
    }
    w.gate.release();
    await flush();
    expect(contents()).toEqual([]);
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
  const { start, mem, contents } = await setup();
  const w = await start();
  const message = arrived(2, '未判定');
  await mem.saveMessage(sessionId, message);
  await w.bus.emit('message-archive:written', { sessionId, message });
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
it('实时队列已满时，补收等实时任务出队后再写入', async () => {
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
  expect(contents()).toEqual(['在途', '排队', '存量']);
});
it('停止时实时任务占着队列，等待空位的补收也应退出', async () => {
  const { start, mem, contents } = await setup();
  const create = progress.createProgress;
  let scan: Promise<void>;
  vi.spyOn(progress, 'createProgress').mockImplementationOnce(deps => {
    const tracker = create(deps);
    return { ...tracker, start: () => (scan = tracker.start()) };
  });
  await mem.saveMessage(sessionId, reply(2, '在途'));
  await mem.saveMessage(sessionId, reply(3, '等待'));
  const w = await start({ block: '在途' });
  await w.gate.entered;
  await w.live(4, '排队');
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
it('命中点在范围查询第二页，仍应带上紧邻的上下文', async () => {
  const { start, mem } = await setup();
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
  const message = arrived(2, '尚未判定');
  await mem.saveMessage(sessionId, message);
  await w.bus.emit('message-archive:written', { sessionId, message });
  await mem.deleteMessagesByTimestamps(sessionId, [2]);
  await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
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
  await w.gate.entered;
  page.release();
  await flush();
  await w.stop();
  await start();
  expect(contents()).toContain('定稿');
});

it('清空时已有写入进入向量库，等写入结束再删除', async () => {
  const { start, hold, contents } = await setup();
  const writing = hold();
  const w = await start({ writing });
  await w.live(2, '在途');
  await writing.entered;
  const clear = w.clear();
  await flush();
  writing.release();
  await clear;
  await flush();
  expect(contents()).toEqual([]);
});
it('召回工具声明整数扩窗，拒绝负数并允许零窗口', async () => {
  const { start, mem } = await setup();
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
it('收录写入失败的告警区分补收与实时回复', async () => {
  const warn = vi.fn();
  const { start, mem, contents } = await setup();
  await mem.saveMessage(sessionId, reply(2, '补收'));
  const w = await start({ warn, fail: true });
  expect(warn).toHaveBeenCalledWith('向量补收失败:', expect.any(Error));
  warn.mockClear();
  await w.live(3, '实时');
  expect(contents()).toEqual([]);
  expect(warn).toHaveBeenCalledWith('assistant 向量索引失败:', expect.any(Error));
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
  const rewrite = (content: string) =>
    w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, content)] });
  const recorded = vi.fn();
  const a = rewrite('第一次').then(recorded);
  await first.entered;
  const b = rewrite('第二次');
  await flush();
  expect(recorded).not.toHaveBeenCalled();
  first.release();
  await Promise.all([a, b]);
  await flush();
  expect(contents()).toEqual(['第二次']);
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('实时事件先接手已落库的消息，扫描读回同一页时不再写第二次', async () => {
  const { start, mem, holdFirstPage, contents, entries } = await setup();
  const message = reply(2, '刚落库');
  await mem.saveMessage(sessionId, message);
  const page = holdFirstPage();
  const w = await start();
  await page.entered;
  await w.bus.emit('assistant:message:archived', { sessionId, message });
  await flush();
  const first = entries[0];
  page.release();
  await flush();
  expect(contents()).toEqual(['刚落库']);
  expect(entries[0]).toBe(first);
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
  const { start, mem, holdFirstPage } = await setup();
  await mem.saveMetadata('memory-vector-progress', 'first', { upTo: 1 });
  const page = holdFirstPage();
  const w = await start();
  await page.entered;
  await w.bus.emit('session:deleted', sessionId);
  page.release();
  await flush();
  expect(vi.mocked(mem.getMessagesBySessionRange).mock.calls.map(([sid]) => sid)).toEqual(['first']);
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
  w.host.provide.use(memory, b, { entryId: 'other', priority: 10 });
  await pluginsSettled(w.app);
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
  const message = { role: 'user' as const, timestamp: 2, content: '等待识别' };
  await mem.saveMessage(sessionId, message);
  await w.bus.emit('message-archive:written', { sessionId, message });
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
  const starts: number[] = [];
  const range = mem.getMessagesBySessionRange.bind(mem);
  mem.getMessagesBySessionRange = async (...args) => {
    starts.push(args[1]);
    // 发现分页停在原地时中止，避免挂住用例。
    if (new Set(starts).size < starts.length) controller.abort();
    return range(...args);
  };
  const output = await w.recall(controller.signal);
  expect(output.results[0].text).toContain('命中');
  expect(JSON.stringify(output)).not.toContain('坏时间');
  expect(starts.length).toBeGreaterThan(0);
  expect(starts).toEqual([...new Set(starts)]);
});

it('切换记忆后端后，前一家已读到的页和在途向量化不能写进后一家的进度', async () => {
  const { mem, start, contents } = await setup();
  const { mem: other } = await setup();
  await mem.saveMessage(sessionId, reply(2, '在途'));
  await mem.saveMessage(sessionId, reply(3, '排队'));
  await other.saveMessage(sessionId, reply(2, '乙'));
  const w = await start({ block: '在途' });
  await w.gate.entered;
  w.host.provide.use(memory, other, { priority: 10, entryId: 'b' });
  await pluginsSettled(w.app);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['乙']);
  expect((await other.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(2);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toBeUndefined();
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
it('同一时刻有多条历史时，召回以用户消息为中心取邻居', async () => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await w.live(2, '命中');
  await mem.saveMessage(sessionId, { role: 'user', timestamp: 2, content: '同刻发言' });
  await mem.saveMessage(sessionId, reply(3, '下一条'));
  const result = await w.recall();
  expect(result.results[0].context).toMatchObject([
    { role: 'assistant' },
    { role: 'assistant', text: expect.stringContaining('下一条') },
  ]);
});

it.each([2 ** 53, 2.5])('邻居时间戳 %s 非法时，召回只保留命中并停止翻页', async timestamp => {
  const { mem, start } = await setup();
  const w = await start({ window: 1 });
  await w.live(2, '命中');
  const read = vi
    .spyOn(mem, 'getMessagesBySessionRange')
    .mockResolvedValueOnce([reply(2, '命中'), reply(timestamp, '坏时间')]);
  const result = await w.recall();
  expect(result.results[0].text).toContain('命中');
  expect(result.results[0].context).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
});

it('切换记忆后端后应按新后端记录的模型筛选存量向量', async () => {
  const { mem, start, entries } = await setup();
  const { mem: other } = await setup();
  await mem.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:A' });
  await other.saveMetadata('memory-vector', 'legacy-model', { modelId: 'test:B' });
  entries.push({ sessionId, timestamp: 2, content: '存量' });
  const w = await start();
  expect((await w.recall()).results).toHaveLength(1);
  w.host.provide.use(memory, other, { priority: 10, entryId: 'b' });
  await pluginsSettled(w.app);
  await flush();
  expect((await w.recall()).results).toHaveLength(0);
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
  if (state === '排队') await w.bus.emit('assistant:message:archived', { sessionId, message: reply(3, '占位') });
  await mem.replaceMessageAt(sessionId, 2, '新', {});
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新')] });
  await w.gate.entered;
  expect(await mem.listMetadata('memory-vector-rewrites')).toHaveLength(1);
  w.host.provide.use(memory, other, { priority: 10, entryId: 'b' });
  await pluginsSettled(w.app);
  w.gate.release();
  await flush();
  await w.stop();
  await start();
  expect({ pending: await mem.listMetadata('memory-vector-rewrites'), contents: contents() }).toEqual({
    pending: [],
    contents: ['新'],
  });
});

it('空库也应返回实际检索范围', async () => {
  const { start } = await setup();
  const w = await start();
  expect(await w.recall()).toMatchObject({ ok: true, results: [], scope: 'session' });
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
      await spec.build({ sessionId, inputs, messages: [], platform: 'webui', dryRun: false });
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
  expect(await w.recall()).toMatchObject({ ok: true, results: [], scope: 'session', message: '无命中' });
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
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新')] });
  await w.gate.entered;
  if (action === '清空') await w.clear();
  else await w.bus.emit('session:deleted', sessionId);
  w.gate.release();
  await flush();
  expect(await mem.listMetadata('memory-vector-rewrites')).toEqual([]);
});

it('读取落库进度期间收到上一轮已收录的归档事件，不重复入库', async () => {
  const { start, mem, entries, contents, holdProgressRead } = await setup();
  const message = reply(2, '原文');
  entries.push({ sessionId, ...message });
  await mem.saveMetadata('memory-vector-progress', sessionId, { upTo: 2 });
  const gate = holdProgressRead();
  const w = await start();
  await gate.entered;
  const event = w.bus.emit('assistant:message:archived', { sessionId, message });
  await flush();
  gate.release();
  await event;
  await flush();
  expect(contents()).toEqual(['原文']);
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
  const page = holdFirstPage();
  const embedded: string[] = [];
  const w = await start({ block: '占位', embedded });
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

it('读正文时空位被实时消息占用，重新等到空位后按此时的存档恢复', async () => {
  const { w, page, mem, contents } = await recoveringRewrite();
  await w.live(3, '占位');
  await w.gate.entered;
  page.release();
  await flush();
  await mem.replaceMessageAt(sessionId, 2, '定稿', {});
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['占位', '定稿']);
});

it('切换记忆后端后重新报告存量标记读写失败和模型不匹配', async () => {
  const { mem, start, entries } = await setup();
  const { mem: other } = await setup();
  entries.push({ sessionId, timestamp: 2, modelId: 'test:B', content: '另一模型' });
  const warn = vi.fn();
  const w = await start({ warn });
  vi.spyOn(mem, 'getMetadata').mockRejectedValueOnce(new Error('读失败'));
  await w.recall();
  w.host.provide.use(memory, other, { priority: 10, entryId: 'b' });
  await pluginsSettled(w.app);
  await flush();
  vi.spyOn(other, 'getMetadata').mockRejectedValueOnce(new Error('读失败'));
  await w.recall();
  for (const text of ['存量向量的模型标记失败', '检索时已排除']) {
    expect(warn.mock.calls.filter(([message]) => String(message).includes(text))).toHaveLength(2);
  }
});

it('扫描到的消息正在向量化，进度尚未落库时，迟到的归档事件也不重复收录', async () => {
  const { mem, start, contents } = await setup();
  const message = reply(2, '存量');
  await mem.saveMessage(sessionId, message);
  const w = await start({ block: '存量' });
  await w.gate.entered;
  await w.bus.emit('assistant:message:archived', { sessionId, message });
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['存量']);
});

it('前一后端结束恢复时，后一后端正在恢复的改写仍由实时事件接手', async () => {
  const a = await setup();
  const b = await setup();
  for (const { mem } of [a, b]) await seedRewrite(mem);
  const first = a.holdFirstPage();
  const second = b.holdFirstPage();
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
  const { start, mem, contents, holdProgressRead } = await setup();
  const gate = holdProgressRead();
  const w = await start({ concurrency: 2 });
  await gate.entered;
  const live = w.live(2, '原文');
  await flush();
  expect(await mem.countHistory(sessionId)).toBe(1);
  let clearing: Promise<void> | undefined;
  if (action === '回滚') {
    await mem.deleteMessagesByTimestamps(sessionId, [2]);
    await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  } else if (action === '改写') {
    await mem.replaceMessageAt(sessionId, 2, '新正文', {});
    await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新正文')] });
  } else clearing = w.clear();
  await flush();
  expect(contents()).toEqual([]);
  gate.release();
  await Promise.all([live, clearing]);
  await flush();
  expect(contents()).toEqual(action === '改写' ? ['新正文'] : []);
});

it('没有记忆后端时改写仍替换向量，不依赖改写位置落库', async () => {
  const { start, contents } = await setup();
  const w = await start({ withoutMemory: true });
  await w.bus.emit('assistant:message:archived', { sessionId, message: reply(2, '原文') });
  await w.bus.emit('memory:messages-rewritten', { sessionId, messages: [reply(2, '新正文')] });
  await flush();
  expect(contents()).toEqual(['新正文']);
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
  for (const message of [arrived(2), arrived(3), turn(4, 3)])
    await w.bus.emit('message-archive:written', { sessionId, message });
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  await w.bus.emit('message-archive:written', { sessionId, message: turn(5, 4) });
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 5 });
  await w.inbound({ role: 'user', content: '迟到', timestamp: 2 });
  await flush();
  expect(contents()).toEqual([]);
});

it('补收读回未定稿入站与定稿事件同时到达，收录一次并更新进度', async () => {
  const { start, mem, contents } = await setup();
  const page = deferred<ReturnType<typeof arrived>[]>();
  vi.spyOn(mem, 'getMessagesBySessionRange').mockReturnValueOnce(page.promise);
  const w = await start();
  page.resolve([arrived(2)]);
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
  await w.bus.emit('message-archive:written', { sessionId, message: turn(4, 3) });
  gate.release();
  await flush();
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: timestamp === 2 ? 4 : 2 });
  expect(contents()).toEqual([]);
});

it('截断点不能越过正在收录的定稿，排队的回复照常写入', async () => {
  const { start, mem, contents, holdProgressRead } = await setup();
  const gate = holdProgressRead();
  const w = await start({ block: '定稿' });
  await gate.entered;
  await w.bus.emit('message-archive:written', { sessionId, message: arrived(2) });
  const final = w.inbound({ role: 'user', content: '定稿', timestamp: 2 });
  await w.bus.emit('message-archive:written', { sessionId, message: turn(3, 3) });
  gate.release();
  await final;
  await w.gate.entered;
  await w.live(4, '排队');
  await w.bus.emit('message-archive:written', { sessionId, message: turn(5, 4) });
  await flush();
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(1);
  w.gate.release();
  await flush();
  expect(contents()).toEqual(['定稿', '排队']);
  expect((await mem.getMetadata('memory-vector-progress', sessionId))?.upTo).toBe(5);
});

it.each(['回滚', '队满'])('进度尚未读回，%s移除的收录项不能在读回后再挡住进度', async action => {
  const { start, mem, holdProgressRead, contents } = await setup();
  const gate = holdProgressRead();
  const w = await start({ max: 1 });
  await gate.entered;
  const first = w.live(3, '在途');
  await flush();
  const late = w.bus.emit('assistant:message:archived', { sessionId, message: reply(2, '迟到') });
  if (action === '回滚') await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  const last = w.live(4, '排队');
  await flush();
  gate.release();
  await Promise.all([first, late, last]);
  expect(contents()).toEqual(['在途', '排队']);
  expect(await mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 4 });
});

it('队满丢弃的消息等到进度时后端已切换，不能放行新后端同一位置的入站', async () => {
  const a = await setup();
  const b = await setup();
  const gate = a.holdProgressRead();
  const w = await a.start({ max: 1 });
  await gate.entered;
  const events = [w.live(2, '在途'), w.live(3, '队满时丢弃'), w.live(4, '排队')];
  await flush();
  await b.mem.saveMessage(sessionId, arrived(3));
  w.host.provide.use(memory, b.mem, { priority: 10, entryId: 'b' });
  await pluginsSettled(w.app);
  await flush();
  expect(await b.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
  gate.release();
  await Promise.all(events);
  await flush();
  expect(await b.mem.getMetadata('memory-vector-progress', sessionId)).toEqual({ upTo: 2 });
});

it.each(['回滚', '清空'])('清历史后按原位置重写的消息被%s，迟到的归档事件不再收录', async action => {
  const { start, mem, contents } = await setup();
  const w = await start();
  await w.live(4, '已收录');
  await w.clearHistory(['context']);
  const message = { role: 'user' as const, timestamp: 2, content: '定稿' };
  await mem.saveMessage(sessionId, message);
  await w.bus.emit('message-archive:written', { sessionId, message });
  if (action === '回滚') {
    await mem.deleteMessagesByTimestamps(sessionId, [2]);
    await w.bus.emit('memory:messages-deleted', { sessionId, timestamps: [2] });
  } else await w.clear();
  await w.inbound(message);
  await flush();
  expect(contents()).not.toContain('定稿');
});

it('未补完入站增加四倍，进度维护耗时不应超过八倍', async () => {
  const { mem } = await setup();
  async function measure(n: number) {
    const tracker = progress.createProgress({
      memory: mem,
      canReplace: () => true,
      listSessions: () => [sessionId],
      indexable: () => true,
      backfill: async () => {},
      logger: silentLogger(),
      signal: new AbortController().signal,
    });
    await tracker.start();
    const start = performance.now();
    for (let i = 1; i <= n; i++) {
      tracker.written(sessionId, arrived(i));
      await Promise.resolve();
    }
    return performance.now() - start;
  }
  await measure(2000);
  const median = async (n: number) => [await measure(n), await measure(n), await measure(n)].sort((a, b) => a - b)[1];
  const small = await median(4000);
  const large = await median(16000);
  expect(large, `4000 条 ${small} ms，16000 条 ${large} ms`).toBeLessThanOrEqual(8 * small);
}, 20000);
