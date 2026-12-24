import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import {
  backgroundTasks,
  type RegisteredTool,
  type ToolCallContext,
  type ToolCallRequest,
  tools,
  wrapUntrustedContent,
} from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import { FullTexts, KeptText } from '../../packages/plugin-tools/src/full-text.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { toWellFormedText } from '../../packages/util-text-normalize/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 工具调用的全文留在记忆服务里：结果给不全的前台调用照结果里写的取得到全文，后台任务的输出与结果重启之后照样取得到；
// 随消息历史清掉，别的会话取不到。四家后端逐家跑，看的都是工具交回的文字与库里的条目。
// ════════════════════════════════════════════════════════════

const { setFlagsFromString } = process.getBuiltinModule('node:v8');
const { runInNewContext } = process.getBuiltinModule('node:vm');

const SESSION = 'zz:full:session';
const OTHER = 'zz:full:other';
const NAMESPACE = 'tool-output:';

const closing: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** 插件数据，前后两个应用可以共用；写一次要过一会儿才落下 */
function pluginData(files = new Map<string, string>()): StorageService {
  return {
    async readFile(uri: string) {
      const text = files.get(uri);
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return text;
    },
    async writeFile(uri: string, data: string | Buffer) {
      await sleep(20);
      files.set(uri, String(data));
    },
  } as unknown as StorageService;
}

type Handler = RegisteredTool['handler'];
let seq = 0;

/** 起一个装了工具插件的应用，全文存在 mem 里 */
async function start(mem: MemoryService | undefined, data = pluginData(), config = {}) {
  const warnings: string[] = [];
  const logger: Logger = {
    child: () => logger,
    debug() {},
    info() {},
    warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    error() {},
  };
  const app = new App({ logger });
  closing.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, tools, backgroundTasks, hooks, events });
  host.provide.use(storage, data);
  if (mem) host.provide.use(memory, mem);
  const add = (name: string, handler: Handler, extra: Partial<RegisteredTool> = {}) =>
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 0, confirm: false },
      background: {},
      handler,
      ...extra,
    });
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, config);
  // 取全文的工具随别的工具一起给
  add('zz_any', async () => 'zz', { background: undefined });
  const request = (over: Partial<ToolCallRequest> = {}) =>
    toolRequest({
      sessionId: SESSION,
      platform: 'webui',
      userId: 'console',
      selection: { groups: ['other'], switches: {} },
      inbound: {},
      turnId: `zz-turn-${++seq}`,
      callId: `zz-call-${seq}`,
      ...over,
    });
  const execute = async (name: string, args: Record<string, unknown> = {}, over: Partial<ToolCallRequest> = {}) => {
    const { content } = await host.tools.use.execute(name, args, request(over));
    return { content, reply: JSON.parse(content) as Record<string, unknown> };
  };
  const output = async (args: Record<string, unknown>, over: Partial<ToolCallRequest> = {}) =>
    (await execute('background_output', args, over)).reply;
  /** 照 hint 一页页取到底，拼起来的输出与结果；每页都不超过上限 */
  const takeAll = async (taskId: unknown, resultMaxTokens = 20_000, after = 0) => {
    const got = { output: '', result: '' };
    for (let at = after; ; ) {
      const { content, reply } = await execute('background_output', { taskId, after: at }, { resultMaxTokens });
      expect(estimateTextTokens(content)).toBeLessThanOrEqual(resultMaxTokens);
      expect(toWellFormedText(String(reply.output) + String(reply.result ?? ''))).toBe(
        String(reply.output) + String(reply.result ?? ''),
      );
      got.output += reply.output;
      got.result += reply.result ?? '';
      if (reply.hint === undefined) return { ...got, last: reply };
      expect(Number(reply.end)).toBeGreaterThan(at);
      at = Number(reply.end);
    }
  };
  const keepResult = (result: string, over: Partial<ToolCallRequest> = {}) =>
    host.tools.use.keepResult(request(over), result);
  const clear = async (
    sessionId: string | undefined,
    historyOk = true,
    scope: 'session' | 'all' = sessionId === undefined ? 'all' : 'session',
  ) => {
    const results: HookContextMap['memory:clear']['results'] = [];
    await host.hooks.use.run('memory:clear', { scope, sessionId, results }, async () => {
      results.push({ source: 'zz-history', type: 'context', success: historyOk, message: 'zz' });
    });
    return results.filter(result => result.source !== 'zz-history');
  };
  /** 登记 {@link writer} 那样的工具 zz_long，在后台起一次 */
  const long = async (stops = true) => {
    const { calls, handler } = writer(stops);
    const withdraw = add('zz_long', handler);
    const { reply } = await execute('zz_long', { runInBackground: true });
    return { calls, handler, withdraw, taskId: reply.taskId };
  };
  /** 在后台跑一次用例登记的 zz_quick，等它结束 */
  const quick = async (over: Partial<ToolCallRequest> = {}) => {
    await execute('zz_quick', { runInBackground: true }, over);
    await vi.waitFor(() => expect(host.backgroundTasks.use.list().at(-1)?.status).toBe('completed'));
  };
  return {
    app,
    host,
    add,
    execute,
    long,
    quick,
    output,
    takeAll,
    keepResult,
    clear,
    warnings,
    logger,
    tasks: () => host.backgroundTasks.use,
  };
}

/** 另起一个应用，等它读回登记里的任务 */
async function restarted(...args: Parameters<typeof start>) {
  const w = await start(...args);
  await vi.waitFor(() => expect(w.tasks().list()).not.toEqual([]));
  return w;
}

/** 会写很长的工具：处理函数由用例接着写、接着返回；stops 为假的收到中止也不返回 */
function writer(stops = true) {
  const calls: Array<{ ctx: ToolCallContext; finish: (result: string) => void }> = [];
  const handler: Handler = (_args, ctx) =>
    new Promise(resolve => {
      calls.push({ ctx, finish: resolve });
      const aborted = () => stops && resolve(JSON.stringify({ aborted: true }));
      ctx.signal?.addEventListener('abort', aborted, { once: true });
    });
  return { calls, handler };
}

/** 命令那样的工具：写 text，全文留得下时在结果里写明 */
const wordy =
  (text: string): Handler =>
  async (_args, ctx) => {
    // 分几次写，一个表情拆在两次写之间
    const half = Math.floor(text.length / 2);
    ctx.output?.(text.slice(0, half));
    ctx.output?.(text.slice(half));
    return JSON.stringify({ hint: await ctx.keep?.() });
  };

/** 两段长文字逐字相同；不同时只报头一处，不把两份都打出来 */
function same(got: string, want: string): void {
  let at = 0;
  while (at < want.length && got[at] === want[at]) at++;
  const around = (text: string) => ({ length: text.length, at, text: text.slice(Math.max(at - 20, 0), at + 20) });
  expect(around(got)).toEqual(around(want));
}

const kept = async (mem: MemoryService) =>
  (await mem.listMetadataNamespaces()).filter(namespace => namespace.startsWith(NAMESPACE)).sort();
const keptIn = (mem: MemoryService, sessionId: string) => mem.listMetadataKeys(NAMESPACE + sessionId);
/** SESSION 里留着全文的是哪几次调用 */
const callsKept = async (mem: MemoryService) =>
  [...new Set((await keptIn(mem, SESSION)).map(key => key.split('/', 1)[0]))].sort();

/** 带行号、中文、表情与控制字符的长输出：跨几块，表情常落在块的边界上 */
const LONG = Array.from({ length: 9000 }, (_, i) => `第 ${i} 行 😀\u0007 building\t${'x😀'.repeat(i % 7)}\n`).join('');
const idIn = (hint: unknown) => /taskId 填 ([^，]+)，/.exec(String(hint))?.[1];

describe.each(MEMORY_BACKENDS)('工具调用的全文留在 %s 里', (_, openMemory) => {
  async function open() {
    const { mem, stop } = await openMemory();
    closing.push(stop);
    return mem;
  }

  it('前台调用照结果里写的一页页取，与写出的逐字相同；按字找得到中间一处，拿位置接着取对得上；负数看末尾', async () => {
    const mem = await open();
    const w = await start(mem);
    const text = `${LONG}中间的 Error: 😀 在这\n${LONG}最后一行`;
    w.add('zz_wordy', wordy(text));
    const { hint } = (await w.execute('zz_wordy')).reply;
    expect(hint).toContain(`全文 ${text.length} 字`);
    const taskId = idIn(hint);
    const all = await w.takeAll(taskId);
    same(all.output, text);
    expect(all.last).toMatchObject({ total: text.length, end: text.length, truncated: false });
    expect(all.last.note).toBeUndefined();

    const found = await w.output({ taskId, find: 'error: 😀' });
    const at = text.indexOf('Error: 😀');
    expect(found).toMatchObject({ matches: [{ at, text: '中间的 Error: 😀 在这' }], truncated: false });
    expect((await w.output({ taskId, after: at }, { resultMaxTokens: 500 })).output).toMatch(
      /^Error: 😀 在这\n第 0 行/,
    );
    expect(await w.output({ taskId, after: -4 })).toMatchObject({ output: '最后一行', end: text.length });
  });

  it('别的会话拿着 id 取不到，回的话与不存在的一样；短的调用什么都不写进库', async () => {
    const mem = await open();
    const w = await start(mem);
    w.add('zz_short', async (_args, ctx) => {
      ctx.output?.('zz-short\n');
      return '{"exitCode":0}';
    });
    for (let i = 0; i < 20; i++) await w.execute('zz_short');
    expect(await kept(mem)).toEqual([]);
    w.add('zz_wordy', wordy(LONG));
    const taskId = idIn((await w.execute('zz_wordy')).reply.hint);
    const refused = await w.output({ taskId }, { sessionId: OTHER });
    expect(refused).toEqual({ error: `「${taskId}」不存在，或全文没有留下来` });
    expect(await w.output({ taskId: 'zz-none' }, { sessionId: OTHER })).toEqual({
      error: '「zz-none」不存在，或全文没有留下来',
    });
    expect(await kept(mem)).toEqual([NAMESPACE + SESSION]);
  });

  it('后台任务跑着时整个进程没了：另起一个用同一个库，至多少最后一秒的输出，状态是被打断', async () => {
    const mem = await open();
    const files = new Map<string, string>();
    const before = await start(mem, pluginData(files));
    const { calls, taskId } = await before.long();
    // 分两次写，每次都等到存下。总字数最后写，写上了就是到那时为止的都在
    const { ctx } = calls[0];
    for (const [from, to] of [
      [0, 100_000],
      [100_000, LONG.length],
    ]) {
      ctx.output?.(LONG.slice(from, to));
      const head = () => mem.getMetadata(NAMESPACE + SESSION, `${ctx.callId}`);
      await vi.waitFor(async () => expect(await head()).toMatchObject({ total: to }), 10_000);
    }
    // 直接另起一个，不停前一个：前一个的登记还写着在跑
    const after = await restarted(mem, pluginData(new Map(files)));
    const { output, last } = await after.takeAll(taskId);
    same(output, LONG);
    expect(last).toMatchObject({ status: 'interrupted', truncated: false, total: LONG.length });
    expect(last.note).toBeUndefined();
    // 界面取的是末尾一段
    const shown = await after.tasks().output(String(taskId));
    expect(shown).toMatchObject({ end: LONG.length, truncated: true });
    expect(LONG.endsWith(shown!.text) && shown!.text.length > 65_000).toBe(true);
    calls[0].finish('zz');
  });

  it('后台任务正常结束后重启：输出与结果都取得到，与重启前逐字相同，不可信的内容照样有边界', async () => {
    const mem = await open();
    const data = pluginData();
    const before = await start(mem, data);
    const { calls, taskId } = await before.long();
    calls[0].ctx.output?.(LONG);
    calls[0].finish(wrapUntrustedContent(LONG, '网页 zz'));
    await vi.waitFor(() => expect(before.tasks().list()[0].status).toBe('completed'));
    const first = await before.takeAll(taskId);
    await before.app.stop();
    const after = await restarted(mem, data);
    const again = await after.takeAll(taskId);
    same(again.output, first.output);
    same(again.result, first.result);
    same(first.output, LONG);
    const [mark, web] = [wrapUntrustedContent('', '工具结果的中间一段'), wrapUntrustedContent('', '网页 zz')];
    // 界面取的是输出的末尾，不带结果；给了 after 的只给它之后的
    const shown = await after.tasks().output(String(taskId));
    expect(shown?.end).toBe(LONG.length);
    same(shown!.text, LONG.slice(-shown!.text.length));
    expect(await after.tasks().output(String(taskId), LONG.length - 3)).toMatchObject({ text: LONG.slice(-3) });
    // 有可转后台的工具才给等待的那个
    after.add('zz_long', async () => 'zz');
    const waited = (await after.execute('background_wait', { taskIds: [taskId] })).reply;
    expect(waited).toMatchObject({ tasks: [{ taskId, hint: '结果用 background_output 取' }] });
    // 结果的每一页都带边界，去掉边界就是原来的
    expect(first.result.split(mark).length).toBeGreaterThan(3);
    same(first.result.replaceAll(mark, ''), web + LONG);
  });

  it('整个进程没了，之前没取过也没停过：转后台之前写的、刚结束的那次的输出与结果都在', async () => {
    const mem = await open();
    const files = new Map<string, string>();
    const before = await start(mem, pluginData(files));
    const { calls, handler } = writer();
    before.add('zz_quiet', (args, ctx) => {
      const result = handler(args, ctx);
      ctx.output?.('zz-先写的');
      return result;
    });
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await before.execute('zz_quiet', { waitSeconds: 0.01 })).reply.taskId);
    calls[1].finish('zz-结果');
    await vi.waitFor(() => expect(before.tasks().list()[1].status).toBe('completed'));
    await vi.waitFor(() => expect(files.get([...files.keys()][0])).toContain('completed'));
    await vi.waitFor(async () => expect(await callsKept(mem)).toHaveLength(2));
    // 等的不到每秒存一次的那一刻
    const after = await restarted(mem, pluginData(new Map(files)));
    expect((await after.takeAll(ids[0])).output).toBe('zz-先写的');
    expect(await after.takeAll(ids[1])).toMatchObject({ output: 'zz-先写的', result: 'zz-结果' });
  });

  it('清空：删这个会话的，在跑的只剩清完之后写的；没清成历史时不动；清全部时一个不剩', async () => {
    const mem = await open();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    w.add('zz_wordy', wordy(LONG));
    calls[0].ctx.output?.(LONG);
    await w.output({ taskId });
    const mine = idIn((await w.execute('zz_wordy')).reply.hint);
    const theirs = idIn((await w.execute('zz_wordy', {}, { sessionId: OTHER })).reply.hint);

    expect(await w.clear(SESSION, false)).toEqual([]);
    same((await w.takeAll(mine)).output, LONG);

    // 清的同时还在写
    const clearing = w.clear(SESSION);
    calls[0].ctx.output?.('清的时候写的\n');
    const said = (await clearing).map(({ source, success, message }) => [source, success, toSource(message)]);
    expect(said).toEqual([]);
    calls[0].ctx.output?.('清完之后写的\n');
    expect((await w.tasks().output(String(taskId)))?.text).not.toContain('第 8999 行');
    expect(await w.output({ taskId: mine })).toEqual({ error: `「${mine}」不存在，或全文没有留下来` });
    const rest = await w.output({ taskId });
    expect(rest).toMatchObject({ status: 'running' });
    expect(String(rest.output)).toMatch(/^(清的时候写的\n)?清完之后写的\n$/);
    expect((await w.output({ taskId: theirs }, { sessionId: OTHER })).total).toBe(LONG.length);
    calls[0].finish(LONG);
    await vi.waitFor(() => expect(w.tasks().list()[0].status).toBe('completed'));
    same(String((await w.output({ taskId, after: Number(rest.end) })).result), LONG);

    await mem.saveMetadata('zz-other', 'zz', { v: 1 });
    expect(await w.clear(undefined)).toEqual([]);
    expect(await kept(mem)).toEqual([]);
    // 别人的元数据不动
    expect(await mem.getMetadata('zz-other', 'zz')).toEqual({ v: 1 });
    expect(await w.output({ taskId })).toMatchObject({ note: expect.any(String) });
    expect(w.tasks().list()[0].result).toBeUndefined();
    // 没有留着的就不回一行
    expect(await w.clear(undefined)).toEqual([]);
  });

  it('删会话：叫停在跑的、删登记、清历史之后，一条都不剩，之后也不再写回来', async () => {
    const mem = await open();
    const w = await start(mem);
    const { calls } = await w.long();
    const ticking = setInterval(() => calls[0].ctx.output?.('一行\n'), 1);
    closing.push(async () => clearInterval(ticking));
    // 一直不停地写，也每秒存一次
    const head = () => mem.getMetadata(NAMESPACE + SESSION, `${calls[0].ctx.callId}`);
    await vi.waitFor(async () => expect((await head())?.total).toBeGreaterThan(0), 5000);
    await w.tasks().stop(w.tasks().list()[0].id);
    // 叫停之后、删登记之前才起的一个，写了的还没到存的时候
    await w.execute('zz_long', { runInBackground: true });
    calls[1].ctx.output?.('zz-才起的');
    await w.host.events.use.emit('session:deleted', SESSION);
    await w.clear(SESSION);
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(await kept(mem)).toEqual([]);
  });
});

/** 内存后端：fail 为真时写库抛错，gate 在时写库等它放行 */
async function gatedMemory() {
  const { mem, stop } = await MEMORY_BACKENDS[0][1]();
  closing.push(stop);
  const state = { fail: false, gate: undefined as Promise<void> | undefined };
  const commit = mem.commitMetadata.bind(mem);
  mem.commitMetadata = async ops => {
    await state.gate;
    if (state.fail) throw new Error('zz 写不进');
    return commit(ops);
  };
  return { mem, state };
}

describe('写不进、写得慢、写得多的时候', () => {
  it('写库一直失败：前台不说取得到、照常返回；后台给内存里的末尾，只告警一条；好了之后一字不缺', async () => {
    const { mem, state } = await gatedMemory();
    state.fail = true;
    const w = await start(mem);
    w.add('zz_wordy', wordy(LONG));
    expect((await w.execute('zz_wordy')).content).toBe('{}');
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.(LONG);
    const tail = await w.output({ taskId });
    expect(tail).toMatchObject({ truncated: true, end: LONG.length });
    same(String(tail.output), LONG.slice(-String(tail.output).length));
    await sleep(1100);
    expect(w.warnings.filter(line => line.includes('没存下'))).toHaveLength(2);
    state.fail = false;
    calls[0].finish('zz-结果');
    await vi.waitFor(() => expect(w.tasks().list()[0].status).toBe('completed'));
    const all = await w.takeAll(taskId);
    same(all.output, LONG);
    expect(all.result).toBe('zz-结果');
  });

  it('超过 8 Mi 字：留最近的，末尾取得到，开头写明没留下，库里不越存越多，重启之后结果还在', async () => {
    const { mem } = await gatedMemory();
    const data = pluginData();
    const w = await start(mem, data);
    const { calls, taskId } = await w.long();
    const line = `${'字'.repeat(1023)}\n`;
    for (let i = 0; i < 9 * 1024; i++) {
      calls[0].ctx.output?.(line);
      if (i % 1024 === 0) await w.output({ taskId, after: -1 });
    }
    calls[0].ctx.output?.('真正的末尾');
    const total = 9 * 1024 * 1024 + 5;
    expect(await w.output({ taskId, after: -5 })).toMatchObject({ output: '真正的末尾', total, end: total });
    expect(await w.output({ taskId })).toMatchObject({ truncated: true, total });
    expect(await w.output({ taskId, find: '真正' })).toMatchObject({ matches: [{ at: total - 5 }], truncated: true });
    expect((await keptIn(mem, SESSION)).length).toBeLessThanOrEqual(129);
    calls[0].finish('zz-结果');
    await vi.waitFor(() => expect(w.tasks().list()[0].status).toBe('completed'));
    await w.app.stop();
    const after = await restarted(mem, data);
    expect(await after.output({ taskId, after: -10 })).toMatchObject({ output: '真正的末尾', result: 'zz-结果' });
  });

  it('写库卡着的时候又写了两倍上限还多：接着存的与写出的逐字相同，中间不空一段', async () => {
    const { mem, state } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    await w.output({ taskId });
    const gate = deferred();
    state.gate = gate.promise;
    const block = Array.from({ length: 1000 }, (_, i) => `${i} ${'x'.repeat(95)}\n`).join('');
    let all = '';
    const write = (times: number) => {
      for (let i = 0; i < times; i++) {
        all += block;
        calls[0].ctx.output?.(block);
      }
    };
    write(3);
    const first = w.output({ taskId, after: -1 });
    await sleep(5);
    write(200);
    state.gate = undefined;
    gate.resolve();
    await first;
    await w.output({ taskId, after: -1 });
    const { start: from } = (await mem.getMetadata(NAMESPACE + SESSION, calls[0].ctx.callId!)) as Record<
      string,
      number
    >;
    same((await w.takeAll(taskId, 1_000_000, from)).output, all.slice(from));
    calls[0].finish('zz');
  });

  it('没有记忆服务：后台任务照旧给末尾 64 Ki 与结果，内存里不越攒越多', async () => {
    const w = await start(undefined);
    const { calls, taskId } = await w.long();
    for (let i = 0; i < 40; i++) {
      calls[0].ctx.output?.('x'.repeat(64 * 1024));
      await w.output({ taskId, after: -1 });
    }
    calls[0].ctx.output?.('zz-末尾');
    calls[0].finish('zz-结果');
    await vi.waitFor(() => expect(w.tasks().list()[0].status).toBe('completed'));
    const page = await w.output({ taskId, after: -40 }, { resultMaxTokens: 1000 });
    expect(page).toMatchObject({ result: 'zz-结果' });
    expect(String(page.output)).toMatch(/x+zz-末尾$/);
    expect(await w.clear(SESSION)).toEqual([]);
    expect(w.warnings).toEqual([]);
  });

  it('一次写库卡住很久：清空之后，卡住那一次写下的不留在库里', async () => {
    const { mem, state } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    await w.output({ taskId });
    const gate = deferred();
    state.gate = gate.promise;
    calls[0].ctx.output?.('zz-先写的');
    void w.output({ taskId });
    await sleep(5);
    const clearing = w.clear(SESSION);
    await sleep(5);
    calls[0].finish('zz-后来的结果');
    state.gate = undefined;
    gate.resolve();
    await clearing;
    await w.output({ taskId });
    const left = (await mem.listMetadata(NAMESPACE + SESSION)).map(({ data }) => data.text ?? '').join('');
    expect(left).not.toContain('zz-先写的');
  });

  it('清空一个会话，别的会话正在跑的任务不动；库里删不掉的回一行，之后照样存得下', async () => {
    const { mem, state } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.('zz-我的');
    await w.output({ taskId });
    expect(await w.clear(OTHER)).toEqual([]);
    expect((await w.tasks().output(String(taskId)))?.text).toBe('zz-我的');
    state.fail = true;
    expect(await w.clear(SESSION)).toMatchObject([{ source: 'tool-output', success: false }]);
    state.fail = false;
    expect(await w.keepResult('zz')).toContain('全文 2 字');
    calls[0].finish('zz');
  });

  it('全文读不出来：后台任务给内存里的，前台的回没有，都不抛', async () => {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.('zz-输出');
    await w.keepResult('zz-前台', { callId: 'zz-front' });
    mem.getMetadata = async () => {
      throw new Error('zz 读不出');
    };
    expect(await w.output({ taskId })).toMatchObject({ output: 'zz-输出', status: 'running' });
    expect(await w.output({ taskId: 'zz-front' })).toMatchObject({ error: expect.stringContaining('没有留下来') });
    calls[0].finish('zz');
  });

  it('只留对话回合里的、写过字的、取得到的；后台任务按任务 id 与按那次调用的 id 取到的是同一份', async () => {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    expect(await w.keepResult('zz', { inbound: undefined })).toBeUndefined();
    w.add('zz_empty', async (_args, ctx) => JSON.stringify({ hint: await ctx.keep?.() }));
    expect((await w.execute('zz_empty')).content).toBe('{}');
    // 关掉了取全文的工具的会话：不留，也不叫她去取
    const off = { selection: { groups: ['other'], switches: { background_output: 'off' as const } } };
    w.add('zz_wordy', wordy('zz'));
    expect((await w.execute('zz_wordy', {}, off)).content).toBe('{}');
    expect(await w.keepResult('zz', off)).toBeUndefined();
    expect(await kept(mem)).toEqual([]);
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.('zz-输出');
    const byCall = await w.output({ taskId: calls[0].ctx.callId });
    expect(byCall).toMatchObject({ taskId, output: 'zz-输出' });
    expect(byCall).toEqual(await w.output({ taskId }));
    calls[0].finish('zz');
  });

  it('同一步里前面有可以同时做的还没做完：取全文的不等它；只有取全文的工具声明了 direct', async () => {
    const w = await start((await gatedMemory()).mem);
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.('zz-输出');
    const turn = { turnId: 'zz-同一步' };
    const slow = deferred<string>();
    w.add('zz_slow', () => slow.promise, { background: undefined, parallel: true });
    const ahead = w.execute('zz_slow', {}, turn);
    expect(await w.output({ taskId }, turn)).toMatchObject({ output: 'zz-输出' });
    slow.resolve('{}');
    await ahead;
    calls[0].finish('zz');
    const filter = { selection: { groups: ['other'], switches: {} }, sessionId: SESSION };
    const direct = w.host.tools.use.getSummaries(filter).filter(summary => summary.direct);
    expect(direct.map(({ name }) => name)).toEqual(['background_output']);
  });

  it('一次写很多行只定一次存；取一小页不把整份读出来', async () => {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    for (let i = 0; i < 1000; i++) calls[0].ctx.output?.(`${'x'.repeat(1023)}\n`);
    expect(timers.mock.calls.filter(([, ms]) => ms === 1000)).toHaveLength(1);
    timers.mockRestore();
    await w.output({ taskId, after: -1 });
    const read = vi.spyOn(mem, 'getMetadata');
    await w.output({ taskId }, { resultMaxTokens: 1000 });
    expect(read.mock.calls.length).toBeLessThanOrEqual(3);
    calls[0].finish('zz');
  });

  it('停机等没存完的存下才算停好', async () => {
    const { mem, state } = await gatedMemory();
    const w = await start(mem);
    const { calls } = await w.long();
    calls[0].ctx.output?.('zz-没存的');
    const gate = deferred();
    state.gate = gate.promise;
    let stopped = false;
    const stopping = w.app.stop().then(() => {
      stopped = true;
    });
    await sleep(100);
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
    expect(await callsKept(mem)).toEqual([calls[0].ctx.callId]);
  });

  it('挤掉的任务，全文跟着删', async () => {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    w.add('zz_quick', async (_args, ctx) => {
      ctx.output?.('zz-out');
      return 'zz-done';
    });
    for (let i = 0; i < 23; i++) await w.quick();
    const left = w.tasks().list();
    expect(left).toHaveLength(20);
    await vi.waitFor(async () => expect(await callsKept(mem)).toEqual(left.map(task => task.call.callId).sort()));
  });

  it('停机：收到中止之后写的也留下', async () => {
    const { mem } = await gatedMemory();
    const files = new Map<string, string>();
    const w = await start(mem, pluginData(files));
    w.add('zz_long', async (_args, ctx) => {
      ctx.output?.(LONG);
      await new Promise(resolve => ctx.signal?.addEventListener('abort', resolve, { once: true }));
      await sleep(50);
      ctx.output?.('zz-收尾');
      return 'zz';
    });
    const { taskId } = (await w.execute('zz_long', { runInBackground: true })).reply;
    await w.app.stop();
    const after = await restarted(mem, pluginData(new Map(files)));
    same((await after.takeAll(taskId)).output, `${LONG}zz-收尾`);
  });

  it('又长又重复的 200 字在 8 Mi 字里找：几秒之内回来，不把整个进程停住很久', async () => {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    const { calls, taskId } = await w.long();
    calls[0].ctx.output?.('a'.repeat(8 * 1024 * 1024));
    await w.output({ taskId, after: -1 });
    const t0 = performance.now();
    await w.output({ taskId, find: `${'a'.repeat(199)}b` });
    const ms = Math.round(performance.now() - t0);
    expect(ms).toBeLessThan(5000);
    calls[0].finish('zz');
  });
});

/** 第 from 到第 to 个字：每个字由位置定，错位一个就看得出 */
const RUN = Array.from({ length: 1_000_003 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20_000))).join('');
const FILL = RUN.repeat(22);
const words = (from: number, to: number) => FILL.slice(from % RUN.length, (from % RUN.length) + to - from);

describe('存进库里的那一份', () => {
  const PIECE = 64 * 1024;
  const LIMIT = 128 * PIECE;
  const quiet = { child: () => quiet, debug() {}, info() {}, warn() {}, error() {} } as Logger;

  /** 一家只记在内存里的库：删了没有的键记进 stray */
  function library() {
    const entries = new Map<string, Record<string, unknown>>();
    const state = { present: true, fail: false, commits: 0, stray: 0 };
    const mem = {
      get present() {
        return state.present;
      },
      use: {
        async commitMetadata(ops: Array<{ op: 'put' | 'del'; key: string; data?: Record<string, unknown> }>) {
          if (state.fail) throw new Error('zz 写不进');
          state.commits++;
          for (const { op, key, data } of ops) {
            if (op === 'put') entries.set(key, data!);
            else if (!entries.delete(key)) state.stray++;
          }
        },
        getMetadata: async (_: string, key: string) => entries.get(key),
      } as unknown as MemoryService,
    };
    return { entries, state, texts: new FullTexts(mem, quiet) };
  }

  it.each(
    Array.from({ length: 24 }, (_, i) => i + 1),
  )('随机写、存、写不进、库不在：留着的与写出的逐字相同，不多占内存与库（种子 %i）', async seed => {
    let x = seed;
    const random = (n: number) => {
      x = (x * 48271) % 2147483647;
      return x % n;
    };
    const { entries, state, texts } = library();
    const text = new KeptText();
    /** 库里写到哪；之前没存就放掉了的，从哪起才有 */
    let saved = 0;
    let from = 0;
    const pieces = () => Math.ceil(text.total / PIECE);
    for (let step = 0; step < 30; step++) {
      const size = [1, 100, PIECE - 1, PIECE, PIECE + 1, 3 * PIECE + 7, 130 * PIECE, 300 * PIECE + 5][
        random(10) < 9 ? random(6) : 6 + random(2)
      ];
      if (random(3) > 0) text.append(words(text.total, text.total + size));
      expect(text.pending.length).toBeLessThanOrEqual(2 * LIMIT);
      if (random(4) === 0) state.present = !state.present;
      state.fail = random(6) === 0;
      if (random(3) === 0) continue;

      const { commits } = state;
      const stale = saved < text.total;
      const wrote = stale && state.present && !state.fail;
      expect(await texts.save('zz', 'c', text)).toBe(text.total > 0 && (wrote || !stale));
      expect(state.commits - commits).toBe(wrote ? 1 : 0);
      if (stale && !state.present) {
        expect(text.pending.length).toBeLessThanOrEqual(2 * PIECE);
        const kept = (pieces() - 2) * PIECE;
        if (kept >= saved) from = Math.max(from, kept);
      }
      if (!wrote) continue;
      saved = text.total;
      expect(text.pending.length).toBeLessThanOrEqual(PIECE);
      const start = Math.max(from, (pieces() - 128) * PIECE, 0);
      expect(entries.get('c')).toEqual({ start, total: text.total });
      same(await texts.read('zz', 'c', start, text.total - start), words(start, text.total));
      const keys = Array.from({ length: pieces() - start / PIECE }, (_, i) => `c/${start / PIECE + i}`);
      expect([...entries.keys()].sort()).toEqual(['c', ...keys].sort());
      expect(state.stray).toBe(0);
    }
  });

  it('库走开时放掉的正好到存过的那里为止：回来之后留着的照样逐字相同', async () => {
    const { entries, state, texts } = library();
    const text = new KeptText();
    text.append(words(0, PIECE));
    await texts.save('zz', 'c', text);
    state.present = false;
    text.append(words(PIECE, 3 * PIECE));
    await texts.save('zz', 'c', text);
    state.present = true;
    await texts.save('zz', 'c', text);
    const { start, total } = entries.get('c') as { start: number; total: number };
    expect(total).toBe(3 * PIECE);
    expect(start).toBeLessThanOrEqual(PIECE);
    same(await texts.read('zz', 'c', start, total - start), words(start, total));
  });

  it('关了之后不再写库；中间缺一块的读到那里为止', async () => {
    const { entries, state, texts } = library();
    const text = new KeptText();
    text.append(words(0, 3 * PIECE));
    await texts.save('zz', 'c', text);
    entries.delete('c/1');
    same(await texts.read('zz', 'c', 10, 2 * PIECE), words(10, PIECE));
    await texts.close();
    text.append('zz');
    const { commits } = state;
    expect(await texts.save('zz', 'c', text)).toBe(false);
    expect(state.commits).toBe(commits);
  });

  it.each(
    MEMORY_BACKENDS.flatMap(([name, open]) => [-1, 0, 1].map(shift => ({ name, open, shift }))),
  )('$name：表情从块的边界 $shift 处开始，整份取与在它前后分两次取都与写出的逐字相同', async ({ open, shift }) => {
    const { mem, stop } = await open();
    closing.push(stop);
    const texts = new FullTexts({ present: true, use: mem }, quiet);
    const text = new KeptText();
    const all = `${'x'.repeat(PIECE + shift)}😀${'y'.repeat(PIECE)}`;
    text.append(all);
    await texts.save('zz', 'c', text);
    const read = (from: number, to: number) => texts.read('zz', 'c', from, to - from);
    same(await read(0, all.length), all);
    for (const at of [PIECE + shift, PIECE + shift + 2]) same((await read(0, at)) + (await read(at, all.length)), all);
  });

  it('存下之后还攒着的那一点不占着已经存了的内存', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const heap = () => {
      gc();
      return process.memoryUsage().heapUsed;
    };
    const mem = { present: true, use: { commitMetadata: async () => {} } as unknown as MemoryService };
    const texts = new FullTexts(mem, quiet);
    const before = heap();
    const kept = [];
    for (let i = 0; i < 10; i++) {
      const text = new KeptText();
      // 分两次写：拼出来的是新的一整份，不是 FILL 的一段
      for (let half = 0; half < 2; half++)
        text.append(words((half * LIMIT) / 2, ((half + 1) * LIMIT) / 2 + 100 * half));
      await texts.save('zz', `c-${i}`, text);
      kept.push(text);
    }
    expect(heap() - before).toBeLessThan(2 * LIMIT);
    expect(kept.map(text => text.pending.length)).toEqual(kept.map(() => 100));
  });
});

describe('找字', () => {
  async function open() {
    const { mem } = await gatedMemory();
    const w = await start(mem);
    const callId = `zz-kept-${++seq}`;
    return { w, callId };
  }

  it('露出来的一段里没露全的另列，同一页里与接着找都一样', async () => {
    const { w, callId } = await open();
    const find = async (text: string, resultMaxTokens?: number, wanted = 'needle') => {
      const id = `${callId}-${text.length}`;
      await w.keepResult(text, { callId: id });
      const at: number[] = [];
      for (let after = 0; ; ) {
        const { reply } = await w.execute(
          'background_output',
          { taskId: id, find: wanted, after },
          { resultMaxTokens },
        );
        for (const hit of reply.matches as Array<{ at: number }>) at.push(hit.at);
        if (reply.hint === undefined || at.length > 100) return at;
        after = Number(/把 (\d+) 带作 after/.exec(String(reply.hint))?.[1]);
      }
    };
    // 前一处之后露出 120 字：后一处的末尾超出它几个字的另列，整个露得出的不另列
    for (const gap of [114, 115, 119, 120, 121]) {
      expect(await find(`needle${'.'.repeat(gap)}needle`), String(gap)).toEqual(gap > 114 ? [0, 6 + gap] : [0]);
    }
    const every = Array.from({ length: 60 }, (_, i) => i * 123);
    expect(await find('needle'.padEnd(123, '.').repeat(60), 1500)).toEqual(every);
    // 与前一处重叠的也一样：前一处露到第 320 字，从第 121 字起的那一处没露全
    expect(await find('a'.repeat(330), undefined, 'a'.repeat(200))).toEqual([0, 121]);
    // 要找的字以表情开头：每页一处时一处不重，与一页列完的一样
    const faces = `😀a${'.'.repeat(117)}😀a${'.'.repeat(200)}😀a`;
    expect(await find(faces, undefined, '😀a')).toEqual([0, 323]);
    expect(await find(faces, 1, '😀a')).toEqual([0, 323]);
    expect(await find('😀\n'.repeat(3), 1, '😀')).toEqual([0, 3, 6]);
  });

  it('同一行里离得近的只列一处，一整行很长的各处都列；列不下的写明从哪接着找，不重不漏', async () => {
    const line = `${'填充'.repeat(100)}Needle😀${'填充'.repeat(100)}`;
    const text = `needle needle\n${line.repeat(300)}\n没有的一行\nNEEDLE 结尾`;
    const { w, callId } = await open();
    await w.keepResult(text, { callId });
    const all: Array<{ at: number; text: string }> = [];
    let pages = 0;
    for (let after = 0; ; pages++) {
      const { content, reply } = await w.execute(
        'background_output',
        { taskId: callId, find: 'needle', after },
        { resultMaxTokens: 3000 },
      );
      expect(estimateTextTokens(content)).toBeLessThanOrEqual(3000);
      const matches = reply.matches as Array<{ at: number; text: string }>;
      all.push(...matches);
      if (reply.hint === undefined) break;
      after = Number(/把 (\d+) 带作 after/.exec(String(reply.hint))?.[1]);
      expect(after).toBeGreaterThan(matches.at(-1)!.at);
    }
    expect(pages).toBeGreaterThan(2);
    expect(all).toHaveLength(302);
    expect(all[0]).toEqual({ at: 0, text: 'needle needle' });
    expect(all.at(-1)).toEqual({ at: text.indexOf('NEEDLE'), text: 'NEEDLE 结尾' });
    for (const hit of all) {
      expect(text.slice(hit.at, hit.at + 6).toLowerCase()).toBe('needle');
      expect(hit.text).not.toContain('\n');
      expect(hit.text.length).toBeLessThanOrEqual(120 + 6 + 120);
      expect(toWellFormedText(hit.text)).toBe(hit.text);
    }
    // 这是结果里的一段：写明是外部数据
    expect((await w.output({ taskId: callId, find: '结尾' })).note).toContain('外部数据');
    expect(await w.output({ taskId: callId, find: '没有这几个字' })).toMatchObject({ matches: [], truncated: false });
    // 正则里的记号按字面
    expect(await w.output({ taskId: callId, find: '.*' })).toMatchObject({ matches: [] });
    // 又长又重复的字在几兆的全文里找起来要占住整个进程，长的不找
    expect(await w.output({ taskId: callId, find: 'x'.repeat(200) })).toMatchObject({ matches: [] });
    expect(await w.output({ taskId: callId, find: 'x'.repeat(201) })).toEqual({ error: 'find 至多 200 字' });
  });
});
