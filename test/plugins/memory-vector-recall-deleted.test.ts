import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 召回的命中以会话历史为准：它的位置在历史里已经没有、而历史里还有比它更早的，就是回滚或单条删掉的，不收，名额让给下一个。
// 历史里没有更早的（只清过消息历史、换过记忆后端）、历史读不出来、记忆服务不在时照旧收。开轮自动带进来的与 memory_recall 同一处
// 判断，每条用例两处都看。向量库是平面库，各条向量由用例直接写进去：删除的通知没听到时库里就是这个样子
// ════════════════════════════════════════════════════════════

const A = 'webui:a';
const B = 'webui:b';
const line = (sessionId: string, timestamp: number) => `${sessionId} 第 ${timestamp} 句`;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * topK 缺省是 3，候选取 12 条。vectors 是库里的各条，从最像检索词的到最不像的，缺省是对方说的、没记模型；history 是历史里还有的；
 * modelId 是此刻的嵌入模型
 */
async function setup({
  vectors,
  history,
  recallRoles = 'all',
  modelId,
  window = 0,
  ...search
}: {
  vectors: readonly (readonly [sessionId: string, timestamp: number, more?: { role?: string; modelId?: string }])[];
  /** null 时没有记忆服务 */
  history: readonly (readonly [sessionId: string, timestamp: number])[] | null;
  topK?: number;
  timeWeight?: number;
  recallRoles?: string;
  modelId?: string;
  window?: number;
}) {
  const warns: string[] = [];
  const logger = {
    ...silentLogger(),
    warn: (message: string) => void warns.push(message),
    child: () => logger,
  } as Logger;
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, contributions, events, services });
  const store = new FlatVectorStore(memoryStorage(new Map()), 'data:/vectors.json');
  for (const [i, [sessionId, timestamp, more]] of vectors.entries()) {
    const score = 0.9 * (1 - i / vectors.length);
    const metadata = { sessionId, role: 'user', timestamp, content: line(sessionId, timestamp), ...more };
    await store.add([score, Math.sqrt(1 - score * score)], metadata);
  }
  const { service, handlers } = recordToolCalls();
  host.provide.use(tools, service);
  const provideEmbedding = () => host.provide.use(embedding, { modelId, embed: async () => [1, 0] });
  const withdrawEmbedding = provideEmbedding();
  host.provide.use(vectorstore, store);
  host.provide.use(sessionManager, sessionTableManager([{ id: A }, { id: B }]));
  let mem: MemoryService | undefined;
  if (history) {
    await app.plugins.register(memoryInMemory);
    mem = host.services.use.get(memory)!;
    for (const [sessionId, timestamp] of history)
      await mem.saveMessage(sessionId, { role: 'user', content: '历史里的', timestamp });
  }
  const readEntries = mem && vi.spyOn(mem, 'readEntries');
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryVector, {
    search: { topK: 3, timeWeight: 0, minScore: 0, ...search },
    contextExpand: { window },
    crossSessionRecall: true,
    recallRoles,
  });
  // 启动时依次补收两个会话，各读一次；读到后一个之后清零，之后数的都是召回读的
  if (readEntries) await vi.waitFor(() => expect(readEntries).toHaveBeenCalledWith(B, expect.anything()));
  readEntries?.mockClear();
  const searching = vi.spyOn(store, 'search');
  /** 开轮自动带进来的与 memory_recall 各召回一次，交回两处各召回到哪几句 */
  async function recalled(signal?: AbortSignal) {
    const spec = host.contributions.use.collect('agent:prompt').find(v => v.spec.id === 'memory-vector')!.spec;
    const archived = { role: 'user' as const, content: '检索词' };
    const block = await spec.build({
      sessionId: A,
      inputs: [turnInput({ sessionId: A, platform: 'webui', content: archived.content }, archived)],
      messages: [],
      platform: 'webui',
      dryRun: false,
      tools: new Set(),
      signal,
    });
    const passiveReads = readEntries?.mock.calls.length;
    const passiveLimits = searching.mock.calls.map(([, limit]) => limit);
    const tool = JSON.parse(
      await handlers.get('memory_recall')!({ query: '检索词' }, { sessionId: A, platform: 'webui', signal }),
    );
    const found = (text: unknown) => (String(text ?? '').match(/webui:\w 第 \d+ 句/g) ?? []).sort();
    return {
      passive: found(block),
      tool: tool.error ?? found(tool.results.map((r: { text: string }) => r.text).join('\n')),
      passiveReads,
      passiveLimits,
    };
  }
  return { app, warns, bus: host.events.use, provideEmbedding, withdrawEmbedding, store, mem, recalled };
}

/** 会话 A 的历史读不出来，读之前先叫 before */
function failReads(mem: MemoryService, before: () => void) {
  const { readEntries, getFullHistory } = Object.getPrototypeOf(mem) as MemoryService;
  const check = (sessionId: string) => {
    if (sessionId !== A) return;
    before();
    throw new Error('SQLITE_BUSY: database is locked');
  };
  vi.spyOn(mem, 'readEntries').mockImplementation(async (sessionId, page) => {
    check(sessionId);
    return readEntries.call(mem, sessionId, page);
  });
  vi.spyOn(mem, 'getFullHistory').mockImplementation(async (sessionId, limit) => {
    check(sessionId);
    return getFullHistory.call(mem, sessionId, limit);
  });
}

describe('召回以会话历史为准', () => {
  it('历史里已经没有、而还有更早的：不收，名额让给下一个；向量不在召回里删', async () => {
    const { store, recalled } = await setup({
      vectors: [
        [A, 30],
        [A, 40],
        [A, 20],
        [B, 30],
        [A, 10],
      ],
      history: [
        [A, 10],
        [A, 20],
        [B, 10],
        [B, 30],
      ],
    });
    const expected = [line(A, 10), line(A, 20), line(B, 30)];
    expect(await recalled()).toMatchObject({ passive: expected, tool: expected });
    expect(await store.size()).toBe(5);
  });

  it('嵌入服务不在、向量记忆等着它的那段时间回滚：它听不到，嵌入回来之后也召回不到', async () => {
    const sentences = [
      [A, 20],
      [A, 10],
    ] as const;
    const w = await setup({ vectors: sentences, history: sentences });
    w.withdrawEmbedding();
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin(memoryVector.name)?.state).toBe('pending');
    await w.mem!.deleteMessagesByTimestamps(A, [20]);
    await w.bus.emit('memory:messages-deleted', { sessionId: A, timestamps: [20] });
    w.provideEmbedding();
    await pluginsSettled(w.app);
    expect(await w.store.size()).toBe(2);
    expect(await w.recalled()).toMatchObject({ passive: [line(A, 10)], tool: [line(A, 10)] });
  });

  it('历史里没有更早的照旧收：会话的历史清空了，清空之后又说了话，或从头换过一份', async () => {
    const { recalled } = await setup({
      vectors: [
        [A, 10],
        [A, 20],
        [B, 10],
      ],
      history: [[B, 50]],
    });
    const expected = [line(A, 10), line(A, 20), line(B, 10)];
    expect(await recalled()).toMatchObject({ passive: expected, tool: expected });
  });

  it('历史读不出来的会话照旧收、只试一次，别的会话照判', async () => {
    const { recalled, mem, warns } = await setup({
      vectors: [
        [A, 20],
        [A, 30],
        [B, 20],
        [B, 10],
      ],
      history: [
        [A, 10],
        [B, 10],
      ],
    });
    failReads(mem!, () => {});
    const expected = [line(A, 20), line(A, 30), line(B, 10)];
    expect(await recalled()).toMatchObject({ passive: expected, tool: expected });
    const failure = `读会话历史失败，分不出删掉的，这个会话的命中照旧收 (session=${A}):`;
    // 两处各召回一次
    expect(warns).toEqual([failure, failure]);
  });

  it('要扩窗而历史读不出来：memory_recall 照旧给命中本身', async () => {
    const { recalled, mem } = await setup({ window: 1, vectors: [[A, 20]], history: [[A, 10]] });
    failReads(mem!, () => {});
    expect(await recalled()).toMatchObject({ tool: [line(A, 20)] });
  });

  it('读历史的途中这一轮被停下、读随之失败：不告警', async () => {
    const { recalled, mem, warns } = await setup({ vectors: [[A, 20]], history: [[A, 10]] });
    const turn = new AbortController();
    failReads(mem!, () => turn.abort());
    expect(await recalled(turn.signal)).toMatchObject({ passive: [], tool: '调用已中止' });
    expect(warns).toEqual([]);
  });

  it.each([
    ['读成了', async () => []],
    ['读失败了', () => Promise.reject(new Error('SQLITE_BUSY: database is locked'))],
  ])('取回合截断点的途中这一轮被停下、%s：回已中止，不告警', async (_, read) => {
    const { recalled, mem, warns } = await setup({ window: 1, vectors: [[A, 10]], history: [[A, 10]] });
    await mem!.saveMessage(A, { role: 'user', content: '还排着的', timestamp: 20, metadata: { arrived: true } });
    const turn = new AbortController();
    vi.spyOn(mem!, 'getFullHistory').mockImplementation(() => {
      turn.abort();
      return read();
    });
    expect(await recalled(turn.signal)).toMatchObject({ tool: '调用已中止' });
    expect(warns).toEqual([]);
  });

  it('没记时间戳的向量认不出位置：不去读历史，memory_recall 照旧收', async () => {
    const { store, recalled } = await setup({ vectors: [], history: [[A, 10]] });
    await store.add([1, 0], { sessionId: A, role: 'user', content: line(A, 0) });
    expect(await recalled()).toMatchObject({ passive: [], tool: [line(A, 0)], passiveReads: 0 });
  });

  it('记忆服务不在时照旧收', async () => {
    const { recalled } = await setup({ vectors: [[A, 20]], history: null });
    expect(await recalled()).toMatchObject({ passive: [line(A, 20)], tool: [line(A, 20)] });
  });

  it('都还在历史里时，每个命中只读一次；有删掉的时候，每个会话的第一条也只读一次', async () => {
    const sentences = [
      [A, 20],
      [A, 30],
      [A, 40],
    ] as const;
    const intact = await setup({ vectors: sentences, history: [[A, 10], ...sentences] });
    expect((await intact.recalled()).passiveReads).toBe(3);
    const rolledBack = await setup({ vectors: sentences, history: [[A, 10]] });
    expect(await rolledBack.recalled()).toMatchObject({ passive: [], tool: [], passiveReads: 2 });
  });

  /** 会话 A 里从 from 起的 count 句 */
  const run = (from: number, count: number) => Array.from({ length: count }, (_, i) => [A, from + i] as const);

  it.each([
    { deleted: 12, limits: [12, 15] },
    { deleted: 40, limits: [12, 43] },
    { deleted: 1000, limits: [12, 48, 192, 768, 1003] },
  ])('连着删掉的 $deleted 句占满了候选：接着往下取到历史里还有的，检索只有几次，历史也只问几次，不论哪一头更像', async ({
    deleted,
    limits,
  }) => {
    const left = run(1, 3);
    const passive = left.map(([id, timestamp]) => line(id, timestamp));
    const oldestFirst = await setup({ vectors: [...run(100, deleted), ...left], history: left });
    // 删掉的一段问一次、会话的第一条一次、收下的后两句各一次
    expect(await oldestFirst.recalled()).toEqual({ passive, tool: passive, passiveReads: 4, passiveLimits: limits });
    const newestFirst = await setup({ vectors: [...run(100, deleted).reverse(), ...left], history: left });
    const { passiveReads, ...rest } = await newestFirst.recalled();
    expect(rest).toEqual({ passive, tool: passive, passiveLimits: limits });
    expect(passiveReads).toBeLessThan(50);
  });

  it('删掉的夹在还有的之间：只去掉删掉的，每段问一次', async () => {
    const vectors = [20, 40, 30, 60, 50, 10].map(timestamp => [A, timestamp] as const);
    const history = [5, 30, 60].map(timestamp => [A, timestamp] as const);
    const { recalled } = await setup({ vectors, history });
    const passive = [line(A, 30), line(A, 60)];
    // 20 往后到 30、往前查一次，会话的第一条一次；40 往后到 60、往前查两次；30、60、50、10 都已经知道
    expect(await recalled()).toMatchObject({ passive, tool: passive, passiveReads: 6 });
  });

  it('候选里还有的不够、接着往下取：先取到的那几条不重复', async () => {
    const left = run(1, 4);
    const [first, ...others] = left;
    const { recalled } = await setup({ vectors: [first, ...run(100, 11), ...others], history: left });
    expect(await recalled()).toMatchObject({ passive: [line(A, 1), line(A, 2), line(A, 3)], passiveLimits: [12, 15] });
  });

  it('取得到的会话的向量都取回了，还不够也不再取', async () => {
    const others = Array.from({ length: 50 }, (_, i) => ['webui:没有了', i + 1] as const);
    const { recalled } = await setup({ vectors: [...others, ...run(100, 5)], history: [[A, 1]] });
    expect(await recalled()).toMatchObject({ passive: [], passiveLimits: [12] });
  });

  it('去掉删掉的之后够 topK 条、候选不到 12 条：往下补足', async () => {
    const left = run(1, 20);
    const { recalled } = await setup({ vectors: [...run(100, 9), ...left], history: left });
    expect(await recalled()).toMatchObject({ passive: [line(A, 1), line(A, 2), line(A, 3)], passiveLimits: [12, 29] });
  });

  it('全是删掉的：取到库里没有了为止', async () => {
    const { recalled } = await setup({ vectors: run(100, 60), history: [[A, 1]] });
    expect(await recalled()).toMatchObject({ passive: [], tool: [], passiveLimits: [12, 48, 60] });
  });

  it('候选条数带小数时照样往下取', async () => {
    const left = run(1, 3);
    const { recalled } = await setup({ vectors: [...run(100, 30), ...left], history: left, topK: 2.6 });
    expect(await recalled()).toMatchObject({ passive: left.map(([id, timestamp]) => line(id, timestamp)) });
  });

  it.each([
    ['只召回对方说的，删掉的是她说的', { recallRoles: 'others-only' }, { role: 'assistant' }],
    ['换过嵌入模型，删掉的是旧模型算的', { modelId: 'new' }, { modelId: 'old' }],
  ])('召回本来就不收的，删掉之后同样不占候选：%s', async (_, scope, more) => {
    const left = run(1, 3);
    const deleted = run(100, 40).map(([id, timestamp]) => [id, timestamp, more] as const);
    const { recalled } = await setup({ vectors: [...deleted, ...left], history: left, ...scope });
    const passive = left.map(([id, timestamp]) => line(id, timestamp));
    expect(await recalled()).toMatchObject({ passive, tool: passive });
  });

  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  it.each([
    [1, '排在最前的', now],
    [9, '排在最前的', now],
    [12, '排在最前的', now],
    [40, '排在最前的', now],
    [1, '排不进名额的', now - 20 * day + 1],
  ])('删掉 %i 条%s都不改变别的句子的名次：候选总是去掉它们之后最像的 12 条', async (deleted, _, from) => {
    // 只按时间排名，越不像的越近：候选多取一条，它就排到最前
    const left = Array.from({ length: 13 }, (_, i) => [A, now - (20 - i) * day] as const);
    const plain = await setup({ vectors: left, history: left, timeWeight: 1 });
    const { passive } = await plain.recalled();
    expect(passive).toEqual(left.slice(9, 12).map(([id, timestamp]) => line(id, timestamp)));
    const vectors = [...run(from, deleted), ...left];
    const rolledBack = await setup({ vectors, history: left, timeWeight: 1 });
    expect((await rolledBack.recalled()).passive).toEqual(passive);
  });
});
