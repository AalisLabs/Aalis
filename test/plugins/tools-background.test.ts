import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionGuardContext, Judgment } from '../../packages/api-authority/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import {
  BACKGROUND_TASK_NOTICE,
  type BackgroundTaskChange,
  type RegisteredTool,
  type ToolCallContext,
  type ToolCallRequest,
  type ToolExecutionResult,
  type ToolOutputMessage,
  wrapUntrustedContent,
} from '../../packages/api-tools/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { BackgroundTasks } from '../../packages/plugin-tools/src/background.js';
import { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { type FromTurn, formatTimeLabel, type IncomingMessage } from '../../packages/schema-message/src/index.js';
import { toWellFormedText, truncateChars } from '../../packages/util-text-normalize/src/index.js';
import { ownView } from '../fixtures/own-storage.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { NO_MEMORY } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 工具执行器一层的转后台（plugin-tools）：声明了 background 的工具多两项参数（runInBackground、waitSeconds），
// 过了守卫之后先等让出时限，到时没结束就登记成后台任务、先回给模型；登记表（backgroundTasks）可查、可取输出、可停，
// 停用与撤回时落成 interrupted，删会话时先叫停（落成 stopped）、删除时删掉，状态变了写进插件数据。正常结束（含失败）时向
// 发起它的会话注入结束通知，身份取发起它的那次调用。四个后台任务工具只在有可转后台的工具时下发；停任务声明只限 owner、
// 要确认，由执行守卫按声明判
//（这里的守卫是替身，真权限插件下的裁决见 self-acting-confirm.test.ts）。全程假计时器与替身工具，不启动真实进程。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-6b-session';
const OTHER = 'zz-6b-other';
const GROUP = 'onebot:10000:group:20001';

interface Run {
  args: Record<string, unknown>;
  ctx: ToolCallContext;
  finish(result?: string): void;
}

type Spec = Partial<Omit<RegisteredTool, 'pluginName' | 'handler'>> & { hang?: boolean };

/** 替身工具：每次调用记一条，由用例手动落定；中止时按 { aborted: true } 落定（hang 的不理会中止） */
function slowTool(runs: Run[], name: string, spec: Spec = {}): Omit<RegisteredTool, 'pluginName'> {
  const { hang, ...rest } = spec;
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description: name,
        parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
      },
    },
    policy: { level: 0, confirm: false },
    background: {},
    ...rest,
    handler: (args, ctx) =>
      new Promise(resolve => {
        runs.push({ args, ctx, finish: (result = 'zz-done') => resolve(result) });
        if (!hang)
          ctx.signal?.addEventListener('abort', () => resolve(JSON.stringify({ aborted: true })), { once: true });
      }),
  };
}

interface WorldOptions {
  maxWaitSeconds?: number;
  maxPerSession?: number;
  /** 守卫：回原因即拒绝，回 null 放行 */
  guard?: (ctx: ExecutionGuardContext) => Promise<string | null>;
  /** 网关不在：结束通知没人收 */
  withoutGateway?: boolean;
}

function world(opts: WorldOptions = {}) {
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger = {
    child: () => logger,
    debug() {},
    info: (...args: unknown[]) => infos.push(args.map(String).join(' ')),
    warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    error() {},
  } as unknown as Logger;
  const events = {
    emit: async (event: string, payload: unknown) => {
      emitted.push({ event, payload });
    },
  };
  const lifecycle = new AbortController();
  const tasks = new BackgroundTasks({
    logger,
    events: events as never,
    limits: () => ({ maxWaitSeconds: opts.maxWaitSeconds ?? 600, maxPerSession: opts.maxPerSession ?? 4 }),
    signal: lifecycle.signal,
    gateway: { present: !opts.withoutGateway },
    memory: NO_MEMORY,
  });
  const registry = new ToolRegistry(
    logger,
    tasks,
    () => ({ groups: ['other'], switches: {} }),
    () => ({ clear() {} }),
    () => undefined,
    () => {},
    () => (_capability, declared) => declared,
  );
  const guarded: ExecutionGuardContext[] = [];
  registry.setExecutionGuard(async ctx => {
    guarded.push(ctx);
    const reason = await opts.guard?.(ctx);
    return reason ? { ok: false, reason } : { ok: true };
  });
  const runs: Run[] = [];
  const of = <T>(event: string) => emitted.filter(e => e.event === event).map(e => e.payload as T);
  return {
    tasks,
    registry,
    runs,
    guarded,
    warnings,
    infos,
    /** 插件关闭：与 core 同序，先断开本次激活的信号，再跑清理 */
    close: () => {
      lifecycle.abort();
      return tasks.close();
    },
    slow: (name = 'zz_slow', spec: Spec = {}) => registry.register(slowTool(runs, name, spec), 'zz-test', 'zz-test'),
    plain: (name: string, handler: RegisteredTool['handler'], extra: Partial<RegisteredTool> = {}) =>
      registry.register(
        {
          ...extra,
          definition: {
            type: 'function',
            function: { name, description: name, parameters: { type: 'object', properties: {} } },
          },
          handler,
        },
        'zz-test',
        'zz-test',
      ),
    outputs: () => of<ToolOutputMessage>('tool:output'),
    changes: () => of<BackgroundTaskChange>('background:changed'),
    notices: () => of<IncomingMessage>('inbound:message'),
  };
}

let seq = 0;
/** agent 回合里的调用：owner 的 WebUI 会话，带回合的中止信号 */
function turn(over: Partial<ToolCallRequest> = {}) {
  const controller = new AbortController();
  seq++;
  const ctx = toolRequest({
    sessionId: SESSION,
    platform: 'webui',
    userId: 'console',
    selection: { groups: ['other'], switches: {} },
    acceptsImages: true,
    signal: controller.signal,
    inbound: {},
    turnId: `zz-turn-${seq}`,
    callId: `zz-call-${seq}`,
    ...over,
  });
  return { ctx, abort: () => controller.abort() };
}

const parse = (result: ToolExecutionResult) => JSON.parse(result.content) as Record<string, unknown>;
const flush = () => vi.advanceTimersByTimeAsync(0);

/** 处理函数里交的取用判定：一个在范围内的目标 */
const IN_RANGE: readonly Judgment[] = [{ ok: true, inRange: true }];
/** 守卫在取用判定上（带判定的）按 pending 等，处理函数之前的（不带的）放行 */
const onTake = (pending: Promise<string | null>) => (ctx: ExecutionGuardContext) =>
  ctx.judgments ? pending : Promise.resolve(null);

/** 记下一个 promise 是否已落定 */
function track<T>(promise: Promise<T>) {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  return { value: promise, done: () => done };
}

/** 插件数据的替身：只有 readFile 与 writeFile，文件不存在时抛 ENOENT */
function memoryStore(seed?: unknown, opts: { broken?: boolean } = {}) {
  const files = new Map<string, string>();
  if (seed !== undefined) files.set('pluginData:/tools/background-tasks.json', JSON.stringify(seed));
  let writes = 0;
  const service = {
    async readFile(uri: string) {
      if (opts.broken) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const text = files.get(uri);
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return text;
    },
    async writeFile(uri: string, data: string) {
      writes++;
      files.set(uri, data);
    },
  } as unknown as StorageService;
  return {
    service,
    writes: () => writes,
    saved: () => {
      const text = files.get('pluginData:/tools/background-tasks.json');
      return text === undefined ? undefined : (JSON.parse(text) as { tasks: Array<Record<string, unknown>> });
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('声明与参数', () => {
  it('声明了的工具多两项参数，没声明的不变', () => {
    const w = world();
    w.slow('zz_slow', { background: { yieldSeconds: 12 } });
    w.slow('zz_plain', { background: undefined });
    const defs = Object.fromEntries(w.registry.getDefinitions().map(d => [d.function.name, d.function.parameters]));
    expect(Object.keys(defs.zz_slow.properties)).toEqual(['text', 'runInBackground', 'waitSeconds']);
    expect(defs.zz_slow.properties.runInBackground).toMatchObject({ type: 'boolean' });
    expect(defs.zz_slow.properties.waitSeconds).toMatchObject({ type: 'number' });
    expect(String((defs.zz_slow.properties.waitSeconds as { description: string }).description)).toContain('12');
    expect(defs.zz_slow.additionalProperties).toBe(false);
    expect(defs.zz_plain).toEqual({
      type: 'object',
      properties: { text: { type: 'string' } },
      additionalProperties: false,
    });
  });

  it('参数表里已有同名项的工具当作没声明：参数原样、记一条告警、照常登记，执行时不取出也不转后台', async () => {
    const w = world();
    w.slow('zz_bridged', {
      definition: {
        type: 'function',
        function: {
          name: 'zz_bridged',
          description: 'zz_bridged',
          parameters: { type: 'object', properties: { waitSeconds: { type: 'number' } } },
        },
      },
    });
    const [def] = w.registry.getDefinitions();
    expect(Object.keys(def.function.parameters.properties)).toEqual(['waitSeconds']);
    expect(w.warnings.some(m => m.includes('zz_bridged') && m.includes('waitSeconds'))).toBe(true);
    const call = track(w.registry.execute('zz_bridged', { waitSeconds: 1 }, turn().ctx));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.done()).toBe(false);
    expect(w.runs[0].args).toEqual({ waitSeconds: 1 });
    w.runs[0].finish('zz-bridged-result');
    expect((await call.value).content).toBe('zz-bridged-result');
    expect(w.tasks.list()).toEqual([]);
  });

  it('两项在校验、守卫与工具之前取出：审批事实与工具拿到的参数里都没有它们', async () => {
    const w = world();
    w.slow();
    const result = parse(await w.registry.execute('zz_slow', { text: 'a', runInBackground: true }, turn().ctx));
    expect(result.error).toBeUndefined();
    expect(w.guarded[0].args).toEqual({ text: 'a' });
    expect(w.runs[0].args).toEqual({ text: 'a' });
  });

  it('getAll 标出执行器当作可转后台的登记：没声明的、参数表里已有同名项的与四个后台任务工具不标', () => {
    const w = world();
    w.slow('zz_slow');
    w.slow('zz_plain', { background: undefined });
    w.slow('zz_bridged', {
      definition: {
        type: 'function',
        function: {
          name: 'zz_bridged',
          description: 'zz_bridged',
          parameters: { type: 'object', properties: { runInBackground: { type: 'boolean' } } },
        },
      },
    });
    expect(Object.fromEntries(w.registry.getAll().map(t => [t.name, t.background]))).toEqual({
      zz_slow: true,
      zz_plain: undefined,
      zz_bridged: undefined,
      background_list: undefined,
      background_output: undefined,
      background_wait: undefined,
      background_stop: undefined,
    });
  });

  it('两项的类型不对时回错，不执行', async () => {
    const w = world();
    w.slow();
    for (const args of [{ runInBackground: 'yes' }, { waitSeconds: '5' }, { waitSeconds: -1 }]) {
      const result = parse(await w.registry.execute('zz_slow', args, turn().ctx));
      expect(String(result.error)).toMatch(/runInBackground|waitSeconds/);
    }
    expect(w.runs).toEqual([]);
    expect(w.guarded).toEqual([]);
  });
});

describe('让出', () => {
  it('让出时限从过了守卫之后算起；到时没结束就转后台，回给模型任务 id、已有输出的末尾与可以先回复', async () => {
    const w = world({ guard: () => new Promise(resolve => setTimeout(() => resolve(null), 100_000)) });
    w.slow();
    const t0 = Date.now();
    const call = track(w.registry.execute('zz_slow', {}, turn().ctx));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(w.runs).toHaveLength(1);
    w.runs[0].ctx.output?.('zz-early-line\n');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(call.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(call.done()).toBe(true);
    const result = parse(await call.value);
    expect(result.taskId).toMatch(/^bg_/);
    expect(result.status).toBe('running');
    expect(result.output).toContain('zz-early-line');
    expect(result.message).toContain('结束时会通知你');
    expect(result.message).toContain('可以先回复');
    const [task] = w.tasks.list();
    expect(task).toMatchObject({
      id: result.taskId,
      sessionId: SESSION,
      kind: 'tool-call',
      label: 'zz_slow',
      status: 'running',
      startedAt: t0 + 100_000,
      lastLine: 'zz-early-line',
    });
    expect(task.call).toMatchObject({ tool: 'zz_slow', args: {} });
  });

  it('工具声明的让出时限；waitSeconds 改它，超过配置上限按上限', async () => {
    const w = world({ maxWaitSeconds: 60 });
    w.slow('zz_slow', { background: { yieldSeconds: 5 } });
    const byTool = track(w.registry.execute('zz_slow', {}, turn().ctx));
    const byArg = track(w.registry.execute('zz_slow', { waitSeconds: 8 }, turn().ctx));
    const capped = track(w.registry.execute('zz_slow', { waitSeconds: 1000 }, turn().ctx));
    await vi.advanceTimersByTimeAsync(5_000);
    expect([byTool.done(), byArg.done(), capped.done()]).toEqual([true, false, false]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect([byArg.done(), capped.done()]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(51_999);
    expect(capped.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(capped.done()).toBe(true);
    expect(w.tasks.list()).toHaveLength(3);
  });

  it('runInBackground 立即转；让出之前结束的照常在前台回结果，不进登记表', async () => {
    const w = world();
    w.slow();
    const result = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    expect(result.taskId).toMatch(/^bg_/);
    expect(w.tasks.list().map(t => t.status)).toEqual(['running']);
    const quick = w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    w.runs[1].finish('zz-quick');
    expect((await quick).content).toBe('zz-quick');
    expect(w.tasks.list()).toHaveLength(1);
  });

  it('前台时回合中止一并中止它；转后台之后回合中止不动它', async () => {
    const w = world();
    w.slow();
    const foreground = turn();
    const pending = w.registry.execute('zz_slow', {}, foreground.ctx);
    await flush();
    expect(w.runs[0].ctx.signal?.aborted).toBe(false);
    foreground.abort();
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    expect(parse(await pending)).toEqual({ aborted: true });

    const byTimer = turn();
    const yielded = w.registry.execute('zz_slow', {}, byTimer.ctx);
    await vi.advanceTimersByTimeAsync(30_000);
    await yielded;
    byTimer.abort();
    const immediate = turn();
    await w.registry.execute('zz_slow', { runInBackground: true }, immediate.ctx);
    immediate.abort();
    expect(w.runs.slice(1).map(r => r.ctx.signal?.aborted)).toEqual([false, false]);
    expect(w.tasks.list().map(t => t.status)).toEqual(['running', 'running']);
  });
});

describe('手动转后台（moveToBackground）', () => {
  /** 这次调用交给处理函数的那一次 */
  const runOf = (w: ReturnType<typeof world>, ctx: ToolCallRequest) => w.runs.find(r => r.ctx.callId === ctx.callId);
  const pick = ({ turnId, callId }: ToolCallRequest) => ({ turnId, callId });

  it('在前台等着的调用当场转，与等满让出时限转后台同一条路：回给模型的那段、登记、摘掉与回合的联动、结束时通知都相同', async () => {
    const w = world();
    w.slow();
    const timed = turn();
    const byTimer = w.registry.execute('zz_slow', { waitSeconds: 5 }, timed.ctx);
    await flush();
    runOf(w, timed.ctx)?.ctx.output?.('zz-line\n');
    await vi.advanceTimersByTimeAsync(5_000);
    const manual = turn();
    const byHand = track(w.registry.execute('zz_slow', {}, manual.ctx));
    await flush();
    runOf(w, manual.ctx)?.ctx.output?.('zz-line\n');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(byHand.done()).toBe(false);

    expect(w.tasks.moveToBackground(SESSION, manual.ctx.callId)).toBe(1);
    await flush();
    expect(byHand.done()).toBe(true);
    const timer = parse(await byTimer);
    const hand = parse(await byHand.value);
    expect(hand).toEqual({ ...timer, taskId: expect.stringMatching(/^bg_/) });
    expect(hand.taskId).not.toBe(timer.taskId);
    expect(w.tasks.list().map(t => [t.id, t.status, t.lastLine, t.call])).toEqual([
      [timer.taskId, 'running', 'zz-line', { tool: 'zz_slow', args: { waitSeconds: 5 }, ...pick(timed.ctx) }],
      [hand.taskId, 'running', 'zz-line', { tool: 'zz_slow', args: {}, ...pick(manual.ctx) }],
    ]);
    manual.abort();
    expect(runOf(w, manual.ctx)?.ctx.signal?.aborted, '转后台之后回合中止不动它').toBe(false);
    runOf(w, timed.ctx)?.finish();
    runOf(w, manual.ctx)?.finish();
    await flush();
    expect(w.notices().map(n => [n.hostNotice?.id, n.hostNotice?.facts?.status])).toEqual([
      [timer.taskId, 'completed'],
      [hand.taskId, 'completed'],
    ]);
  });

  it('转不成的回 0、什么都不动：不认识的调用、别的会话里的、已经在后台的、已经结束的、不可转后台的、不在对话回合里的、正在中止的', async () => {
    const w = world();
    w.slow();
    w.slow('zz_hang', { hang: true });
    w.plain('zz_plain', () => new Promise(() => {}));
    const foreground = turn();
    const pending = track(w.registry.execute('zz_slow', {}, foreground.ctx));
    const yielded = turn();
    await w.registry.execute('zz_slow', { runInBackground: true }, yielded.ctx);
    const finished = turn();
    const done = w.registry.execute('zz_slow', {}, finished.ctx);
    const plain = turn();
    void w.registry.execute('zz_plain', {}, plain.ctx);
    const outside = turn({ inbound: undefined });
    const outsideCall = track(w.registry.execute('zz_slow', {}, outside.ctx));
    const stopping = turn();
    void w.registry.execute('zz_hang', {}, stopping.ctx);
    await flush();
    runOf(w, finished.ctx)?.finish();
    await done;
    stopping.abort();
    const before = w.tasks.list();

    for (const [sessionId, callId] of [
      [SESSION, 'zz-call-none'],
      [OTHER, foreground.ctx.callId],
      [SESSION, yielded.ctx.callId],
      [SESSION, finished.ctx.callId],
      [SESSION, plain.ctx.callId],
      [SESSION, outside.ctx.callId],
      [SESSION, stopping.ctx.callId],
    ] as const) {
      expect(w.tasks.moveToBackground(sessionId, callId), `${sessionId} ${callId}`).toBe(0);
    }
    await flush();
    expect(w.tasks.list()).toEqual(before);
    expect([pending.done(), outsideCall.done()]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(parse(await pending.value), '没转成的照常等满让出时限').toHaveProperty('taskId');
  });

  it('不给 callId 时转这个会话里全部在前台的可转后台调用，回转了几个；别的会话里的、不在对话回合里的与已在后台的不算', async () => {
    const w = world();
    w.slow();
    const a = track(w.registry.execute('zz_slow', {}, turn().ctx));
    const b = track(w.registry.execute('zz_slow', {}, turn().ctx));
    const other = track(w.registry.execute('zz_slow', {}, turn({ sessionId: OTHER }).ctx));
    const outside = track(w.registry.execute('zz_slow', {}, turn({ inbound: undefined }).ctx));
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await flush();
    expect(w.tasks.moveToBackground(SESSION)).toBe(2);
    await flush();
    expect([a.done(), b.done(), other.done(), outside.done()]).toEqual([true, true, false, false]);
    expect(w.tasks.list({ sessionId: SESSION }).map(t => t.status)).toEqual(['running', 'running', 'running']);
    expect(w.tasks.moveToBackground(SESSION)).toBe(0);
  });

  it('收下之后、转到后台之前回合中止的不转后台，在前台回处理函数的结果', async () => {
    const w = world();
    w.slow();
    const foreground = turn();
    const result = track(w.registry.execute('zz_slow', {}, foreground.ctx));
    await flush();
    expect(w.tasks.moveToBackground(SESSION, foreground.ctx.callId)).toBe(1);
    foreground.abort();
    await flush();
    expect(w.tasks.list()).toEqual([]);
    expect(parse(await result.value)).toEqual({ aborted: true });
  });

  it('转到后台之后不留着让出时限的计时器', async () => {
    const w = world();
    w.slow();
    const { ctx } = turn();
    const idle = vi.getTimerCount();
    void w.registry.execute('zz_slow', {}, ctx);
    await flush();
    expect(vi.getTimerCount(), '在前台等着时有让出时限的计时器').toBe(idle + 1);
    w.tasks.moveToBackground(SESSION, ctx.callId);
    await flush();
    expect(w.tasks.list()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(idle);
  });

  it('处理函数之前的守卫还没回来时同 runInBackground：记下，过了守卫当场转，不等让出时限', async () => {
    let pass = () => {};
    const w = world({
      guard: () =>
        new Promise(resolve => {
          pass = () => resolve(null);
        }),
    });
    w.slow();
    const { ctx } = turn();
    const result = track(w.registry.execute('zz_slow', {}, ctx));
    await flush();
    expect(w.runs).toEqual([]);
    expect(w.tasks.moveToBackground(SESSION, ctx.callId)).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.tasks.list(), '守卫回来之前不转').toEqual([]);
    pass();
    await flush();
    expect(w.runs).toHaveLength(1);
    expect(result.done()).toBe(true);
    expect(parse(await result.value)).toHaveProperty('taskId');
  });
});

describe('上限', () => {
  it('第 5 个可转后台调用在执行前被拒、列出本会话在跑的任务（不论谁发起的），前台在跑的也算数；别的会话不受影响，结束一个就能再发起', async () => {
    const w = world();
    w.slow();
    const a = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const b = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    void w.registry.execute('zz_slow', {}, turn().ctx);
    void w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    expect(w.runs).toHaveLength(4);
    w.runs[0].ctx.output?.('编译到第 37 个文件\n');
    const guardedBefore = w.guarded.length;
    const fifth = track(w.registry.execute('zz_slow', {}, turn({ userId: 'zz-someone-else' }).ctx));
    await flush();
    expect(fifth.done()).toBe(true);
    const refused = parse(await fifth.value);
    expect(refused.error).toBe(
      '这个会话里已有 4 个可转后台的工具调用在跑（上限 4，前台与后台一起数），这次没有执行。先等它们返回、下一步再叫，或停掉一个后台任务',
    );
    expect(refused.running).toEqual([
      expect.objectContaining({ taskId: a.taskId, tool: 'zz_slow', lastLine: '编译到第 37 个文件' }),
      expect.objectContaining({ taskId: b.taskId, tool: 'zz_slow' }),
    ]);
    expect(w.runs).toHaveLength(4);
    expect(w.guarded).toHaveLength(guardedBefore);

    void w.registry.execute('zz_slow', {}, turn({ sessionId: OTHER }).ctx);
    await flush();
    expect(w.runs).toHaveLength(5);

    w.runs[0].finish();
    await flush();
    void w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    expect(w.runs).toHaveLength(6);
  });

  it('被拒时列出的在跑任务合起来放不进单条结果的上限时，最后一行各给一段，任务一个不少', async () => {
    const w = world();
    w.slow();
    for (let i = 0; i < 4; i++) {
      await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
      w.runs[i].ctx.output?.('正在处理'.repeat(300));
    }
    const { content } = await w.registry.execute('zz_slow', {}, turn({ resultMaxTokens: 2000 }).ctx);
    expect(estimateTextTokens(content)).toBeLessThanOrEqual(2000);
    const { running } = JSON.parse(content) as { running: Array<{ taskId: string; lastLine: string }> };
    expect(running.map(task => task.taskId)).toEqual(w.tasks.list().map(task => task.id));
    for (const { lastLine } of running) expect(lastLine).toMatch(/^正在处理.*…$/);
  });

  it('转后台时带回已有输出的末尾 2000 字；放不进单条结果的上限时少给较早的，最新的都在', async () => {
    const w = world();
    w.slow();
    const written = `${'较早的'.repeat(900)}zz-latest`;
    const yielded = async (resultMaxTokens?: number) => {
      const call = w.registry.execute('zz_slow', {}, turn({ resultMaxTokens }).ctx);
      await flush();
      w.runs.at(-1)!.ctx.output?.(written);
      await vi.advanceTimersByTimeAsync(30_000);
      return (await call).content;
    };
    expect(JSON.parse(await yielded()).output).toBe(written.slice(-2000));
    const content = await yielded(1000);
    expect(estimateTextTokens(content)).toBeLessThanOrEqual(1000);
    expect(JSON.parse(content).output).toMatch(/较早的zz-latest$/);
  });

  it('守卫拒绝后让出占的位置', async () => {
    const w = world({ maxPerSession: 1, guard: async ctx => (ctx.args?.text === 'deny' ? 'zz-denied' : null) });
    w.slow();
    expect(parse(await w.registry.execute('zz_slow', { text: 'deny' }, turn().ctx)).error).toBe('zz-denied');
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    expect(w.runs).toHaveLength(1);
  });

  it('守卫抛错后同样让出占的位置', async () => {
    const w = world({
      maxPerSession: 1,
      guard: async ctx => {
        if (ctx.args?.text === 'throw') throw new Error('zz-guard-broke');
        return null;
      },
    });
    w.slow();
    await expect(w.registry.execute('zz_slow', { text: 'throw' }, turn().ctx)).rejects.toThrow('zz-guard-broke');
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    expect(w.runs).toHaveLength(1);
  });
  it('不在对话回合里的调用不占名额，也不受上限挡：它们不会转后台', async () => {
    const w = world({ maxPerSession: 1 });
    w.slow();
    const outside = toolRequest({ sessionId: SESSION, platform: 'mcp', userId: 'zz-client' });
    void w.registry.execute('zz_slow', {}, outside);
    void w.registry.execute('zz_slow', {}, outside);
    await flush();
    expect(w.runs).toHaveLength(2);
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    expect(w.runs).toHaveLength(3);
    expect(String(parse(await w.registry.execute('zz_slow', {}, turn().ctx)).error)).toContain('上限 1');
    void w.registry.execute('zz_slow', {}, outside);
    await flush();
    expect(w.runs, '名额满了，不在回合里的照常执行').toHaveLength(4);
  });
});

describe('不在对话回合里的调用（不在入站回合里，或没有 turnId、callId）', () => {
  const outside = toolRequest({ sessionId: 'zz-mcp', platform: 'mcp', userId: 'zz-client' });

  it('runInBackground 直接回错，不执行', async () => {
    const w = world();
    w.slow();
    const result = parse(await w.registry.execute('zz_slow', { runInBackground: true }, outside));
    expect(String(result.error)).toContain('不在对话回合里');
    const noTurn = parse(
      await w.registry.execute('zz_slow', { runInBackground: true }, turn({ turnId: undefined }).ctx),
    );
    expect(String(noTurn.error), '只有 callId、没有 turnId 的同样').toContain('不在对话回合里');
    const noInbound = parse(
      await w.registry.execute('zz_slow', { runInBackground: true }, turn({ inbound: undefined }).ctx),
    );
    expect(String(noInbound.error), '有 turnId 与 callId、不在入站回合里的同样').toContain('不在对话回合里');
    expect(w.runs).toEqual([]);
  });

  it('到让出时限还没结束就中止并回报已有输出，不登记', async () => {
    const w = world();
    w.slow();
    const call = track(w.registry.execute('zz_slow', {}, outside));
    await flush();
    w.runs[0].ctx.output?.('zz-partial');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    const result = parse(await call.value);
    expect(String(result.error)).toContain('已中止');
    expect(String(result.error)).toContain('waitSeconds');
    expect(result.output).toBe('zz-partial');
    expect(w.tasks.list()).toEqual([]);
    expect(w.outputs()).toEqual([]);
  });

  it('查询结果照登记带上碰的范围，没声明的没有', () => {
    const w = world();
    w.plain('zz_touching', async () => 'ok', { touches: ['session:read', 'local:write'] });
    w.plain('zz_plain', async () => 'ok');
    expect(w.registry.getAll().map(t => [t.name, t.touches])).toEqual([
      ['zz_touching', ['session:read', 'local:write']],
      ['zz_plain', undefined],
    ]);
  });

  it('声明了 touches 的工具处理函数之前不过守卫，处理函数里的取用判定照样经守卫判，守卫拒了照它拒', async () => {
    const w = world({ guard: async ctx => (ctx.people[0]?.userId === 'zz-stranger' ? 'zz-stranger 取不到' : null) });
    w.plain('zz_plain', async (_args, ctx) => JSON.stringify(await ctx.approveFor(IN_RANGE)), {
      touches: ['session:read'],
    });
    const stranger = toolRequest({ sessionId: 'zz-mcp', platform: 'mcp', userId: 'zz-stranger' });
    expect(parse(await w.registry.execute('zz_plain', {}, outside))).toEqual({ ok: true });
    expect(parse(await w.registry.execute('zz_plain', {}, stranger))).toEqual({
      ok: false,
      reason: 'zz-stranger 取不到',
    });
    expect(w.guarded.map(ctx => [ctx.people[0]?.userId, ctx.judgments])).toEqual([
      ['zz-client', IN_RANGE],
      ['zz-stranger', IN_RANGE],
    ]);
  });
});

describe('输出口', () => {
  it('有 turnId 与 callId 时转成 tool:output（可转后台与否都一样）；不在回合里的不发', async () => {
    const w = world();
    w.plain('zz_plain', async (_args, ctx) => {
      ctx.output?.('zz-plain-out');
      return 'ok';
    });
    w.slow();
    const t = turn();
    await w.registry.execute('zz_plain', {}, t.ctx);
    const slow = turn();
    const pending = w.registry.execute('zz_slow', {}, slow.ctx);
    await flush();
    w.runs[0].ctx.output?.('zz-slow-out');
    w.runs[0].finish();
    await pending;
    await w.registry.execute('zz_plain', {}, toolRequest({ sessionId: 'zz-mcp', platform: 'mcp' }));
    expect(w.outputs()).toEqual([
      { sessionId: SESSION, turnId: t.ctx.turnId, callId: t.ctx.callId, text: 'zz-plain-out' },
      { sessionId: SESSION, turnId: slow.ctx.turnId, callId: slow.ctx.callId, text: 'zz-slow-out' },
    ]);
  });

  it('一次调用推给界面的总量不超过 64 KiB（可转后台与否都一样），不从代理对中间切开', async () => {
    const w = world();
    w.plain('zz_plain', async (_args, ctx) => {
      ctx.output?.('a'.repeat(60_000));
      ctx.output?.(`${'b'.repeat(64 * 1024 - 60_000 - 1)}😀zz-cut`);
      ctx.output?.('zz-after');
      return 'ok';
    });
    w.slow();
    const plain = turn();
    await w.registry.execute('zz_plain', {}, plain.ctx);
    const slow = turn();
    const pending = w.registry.execute('zz_slow', {}, slow.ctx);
    await flush();
    const write = w.runs[0].ctx.output as (text: string) => void;
    write('c'.repeat(64 * 1024));
    write('zz-over');
    w.runs[0].finish();
    await pending;
    const sent = (callId?: string) =>
      w
        .outputs()
        .filter(o => o.callId === callId)
        .map(o => o.text)
        .join('');
    expect(sent(plain.ctx.callId)).toBe(`${'a'.repeat(60_000)}${'b'.repeat(64 * 1024 - 60_000 - 1)}`);
    expect(sent(slow.ctx.callId)).toBe('c'.repeat(64 * 1024));
  });

  it('缓冲只留末尾 64 KiB；output(id, after) 只给新增，after 早于缓冲时 truncated；转后台之后不再发 tool:output', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const id = String(taskId);
    const write = w.runs[0].ctx.output as (text: string) => void;
    write('a'.repeat(40_000));
    write(`${'b'.repeat(29_991)}\nzz-last\n`);
    const all = await w.tasks.output(id);
    expect(all?.end).toBe(70_000);
    expect(all?.text).toHaveLength(64 * 1024);
    expect(all?.text.endsWith('zz-last\n')).toBe(true);
    expect(all?.truncated).toBe(true);
    write('zz-more');
    expect(await w.tasks.output(id, 70_000)).toEqual({ text: 'zz-more', end: 70_007, truncated: false });
    expect((await w.tasks.output(id, 1_000))?.truncated).toBe(true);
    expect(await w.tasks.output('bg_none')).toBeUndefined();
    const [task] = w.tasks.list();
    expect(task.lastLine).toBe('zz-more');
    expect(task.lastOutputAt).toBe(Date.now());
    // 空的一笔不算输出
    const changed = w.changes().length;
    write('');
    expect(w.changes()).toHaveLength(changed);
    expect(w.outputs()).toEqual([]);
  });

  // 命令自己放到后台的子进程占着输出的管道，命令返回之后还写得进来
  it('处理函数返回之后再写的不收：任务的输出、最后一行与最后输出时间停在那一刻，在前台结束的也不再发 tool:output', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    w.runs[0].ctx.output?.('zz-early\n');
    w.runs[0].finish();
    await flush();
    const look = async () => [
      await w.tasks.output(String(taskId)),
      w.tasks.list(),
      await w.registry.execute('background_list', {}, turn().ctx),
      await w.registry.execute('background_output', { taskId }, turn().ctx),
    ];
    const ended = await look();
    expect(ended[0]).toEqual({ text: 'zz-early\n', end: 9, truncated: false });
    await vi.advanceTimersByTimeAsync(60_000);
    w.runs[0].ctx.output?.('zz-late\n');
    expect(await look()).toEqual(ended);

    const foreground = w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    w.runs[1].ctx.output?.('zz-early\n');
    w.runs[1].finish();
    await foreground;
    w.runs[1].ctx.output?.('zz-late\n');
    expect(w.outputs().map(chunk => chunk.text)).toEqual(['zz-early\n']);
  });

  it('被打断的任务在它的处理函数返回之前，收尾时写的照样收，最后一行与最后输出时间跟着变', async () => {
    const w = world();
    const off = w.slow('zz_slow', { hang: true });
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    off();
    expect(w.tasks.list()[0].status).toBe('interrupted');
    w.runs[0].ctx.output?.('zz-closing\n');
    const closed = { lastLine: 'zz-closing', lastOutputAt: Date.now() };
    expect((await w.tasks.output(String(taskId)))?.text).toBe('zz-closing\n');
    expect(w.tasks.list()[0]).toMatchObject(closed);
    w.runs[0].finish();
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    w.runs[0].ctx.output?.('zz-late\n');
    expect((await w.tasks.output(String(taskId)))?.text).toBe('zz-closing\n');
    expect(w.tasks.list()[0]).toMatchObject(closed);
  });

  it('最后一行与最后输出时间变了发 background:changed，但不写盘', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await flush();
    const writes = store.writes();
    const before = w.changes().length;
    w.runs[0].ctx.output?.('zz-progress 10%\r');
    await flush();
    expect(w.changes().length).toBe(before + 1);
    expect(w.tasks.list()[0].lastLine).toBe('zz-progress 10%');
    expect(store.writes()).toBe(writes);
  });
});

describe('结局', () => {
  it('结果带 error、或命令的退出码不为 0 为失败；命令的退出码记在任务上，原因只取结果里的 error；结束的留着工具的结果', async () => {
    const w = world();
    w.slow('zz_cmd', { display: { kind: 'command', fields: { command: 'text' }, result: { exitCode: 'exitCode' } } });
    for (let i = 0; i < 3; i++) await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx);
    w.runs[0].finish(JSON.stringify({ exitCode: 3 }));
    w.runs[1].finish(JSON.stringify({ error: 'zz-broke' }));
    w.runs[2].finish(JSON.stringify({ exitCode: 0 }));
    await flush();
    expect(w.tasks.list().map(t => [t.status, t.reason, t.exitCode])).toEqual([
      ['failed', undefined, 3],
      ['failed', 'zz-broke', undefined],
      ['completed', undefined, 0],
    ]);
    expect(w.tasks.list()[2].result).toEqual({ content: JSON.stringify({ exitCode: 0 }) });
    const views = parse(await w.registry.execute('background_list', {}, turn().ctx)).tasks as Array<{
      exitCode?: number;
    }>;
    expect(
      views.map(view => view.exitCode),
      '给模型的视图带退出码',
    ).toEqual([3, undefined, 0]);
    expect(w.tasks.list()[0].endedAt).toBe(Date.now());
  });
});

describe('停止、撤回、停用与会话删除', () => {
  it('stop 中止后等落定，落成 stopped，不通知；宽限 3 秒内没停下的如实还在跑', async () => {
    const w = world();
    w.slow();
    w.slow('zz_hang', { hang: true });
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const stopped = await w.tasks.stop(String(taskId));
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    expect(stopped?.status).toBe('stopped');
    const hung = parse(await w.registry.execute('zz_hang', { runInBackground: true }, turn().ctx));
    const stopping = track(w.tasks.stop(String(hung.taskId)));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(stopping.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await stopping.value)?.status).toBe('running');
    w.runs[1].finish();
    await flush();
    expect(w.tasks.list().map(t => t.status)).toEqual(['stopped', 'stopped']);
    expect(w.notices()).toEqual([]);
    expect(await w.tasks.stop('bg_none')).toBeUndefined();
  });

  it('被停止的也记下命令的退出码', async () => {
    const w = world();
    w.slow('zz_cmd', {
      hang: true,
      display: { kind: 'command', fields: { command: 'text' }, result: { exitCode: 'exitCode' } },
    });
    const { taskId } = parse(await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx));
    const stopping = w.tasks.stop(String(taskId));
    w.runs[0].finish(JSON.stringify({ exitCode: -1 }));
    expect(await stopping).toMatchObject({ status: 'stopped', exitCode: -1 });
  });

  it('工具撤回登记时在跑的（前台与后台）一并中止，后台的落成 interrupted，不通知', async () => {
    const w = world();
    const off = w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    const foreground = w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    off();
    expect(w.runs.map(r => r.ctx.signal?.aborted)).toEqual([true, true]);
    expect(parse(await foreground)).toEqual({ aborted: true });
    await flush();
    expect(w.tasks.list()).toEqual([
      expect.objectContaining({
        status: 'interrupted',
        reason: expect.objectContaining({ source: '工具 zz_slow 已撤回登记' }),
      }),
    ]);
    expect(w.notices()).toEqual([]);
  });

  it.each([
    ['守卫不理会信号、批了下来', null],
    ['守卫因信号断开而拒绝', '发起它的回合已结束'],
  ])('普通工具在处理函数里等取用判定的审批时撤回登记：交给守卫的信号随之断开，回撤回登记、未执行。%s', async (_name, outcome) => {
    let approve = () => {};
    const approval = new Promise<string | null>(resolve => {
      approve = () => resolve(outcome);
    });
    const w = world({ guard: onTake(approval) });
    const off = w.plain('zz_plain', async (_args, ctx) => JSON.stringify(await ctx.approveFor(IN_RANGE)), {
      touches: ['session:read'],
    });
    const result = w.registry.execute('zz_plain', {}, turn().ctx);
    await flush();
    expect(w.guarded.map(ctx => ctx.judgments)).toEqual([IN_RANGE]);
    off();
    expect(w.guarded[0].signal?.aborted).toBe(true);
    approve();
    expect(parse(await result)).toEqual({
      ok: false,
      reason: '工具 zz_plain 已撤回登记（所属插件停用或重载），未执行',
    });
  });

  // 守卫可能等一道审批，这时登记工具的插件被停用或重启：批下来时旧登记的处理函数是旧实例的闭包，状态已作废；
  // 重启后同名登记的新实例也不替这次调用执行，审批是按旧登记的声明判的
  it('等审批时工具撤回登记，批下来也不执行，重启后的同名新登记也不执行（可转后台与否都一样）', async () => {
    let approve = () => {};
    const approval = new Promise<null>(resolve => {
      approve = () => resolve(null);
    });
    const w = world({ guard: () => approval });
    const ran: string[] = [];
    const offPlain = w.plain('zz_plain', async () => {
      ran.push('zz-old');
      return JSON.stringify({ ran: 'zz-old' });
    });
    const offSlow = w.slow();
    const results = [w.registry.execute('zz_plain', {}, turn().ctx), w.registry.execute('zz_slow', {}, turn().ctx)];
    await flush();
    expect(w.guarded).toHaveLength(2);
    offPlain();
    offSlow();
    expect(
      w.guarded.map(ctx => ctx.signal?.aborted),
      '撤回登记时守卫收到的信号要断开，未决的审批随之撤销',
    ).toEqual([true, true]);
    w.plain('zz_plain', async () => {
      ran.push('zz-new');
      return JSON.stringify({ ran: 'zz-new' });
    });
    w.slow();
    approve();
    expect((await Promise.all(results)).map(parse)).toEqual(
      ['zz_plain', 'zz_slow'].map(name => ({ error: `工具 ${name} 已撤回登记（所属插件停用或重载），未执行` })),
    );
    expect(ran).toEqual([]);
    expect(w.runs).toEqual([]);
  });

  // 守卫照信号撤掉审批、回拒绝时，结局仍按撤回认：拒绝是撤回引出的，不是这次调用被拒
  it('等审批时工具撤回登记，守卫因信号断开而拒绝的，照样回撤回登记、未执行', async () => {
    let approve = () => {};
    const approval = new Promise<null>(resolve => {
      approve = () => resolve(null);
    });
    const w = world({
      guard: ctx =>
        Promise.race([
          approval,
          new Promise<string>(resolve => ctx.signal?.addEventListener('abort', () => resolve('审批已撤销'))),
        ]),
    });
    const off = w.plain('zz_plain', async () => JSON.stringify({ ran: true }));
    const result = w.registry.execute('zz_plain', {}, turn().ctx);
    await flush();
    off();
    approve();
    expect(parse(await result)).toEqual({ error: '工具 zz_plain 已撤回登记（所属插件停用或重载），未执行' });
  });

  it('可转后台的调用等审批时会话名下的事被叫停：交给守卫的信号随之断开，未决的审批撤销，批下来也不执行；叫停等守卫回来', async () => {
    let approve = () => {};
    const approval = new Promise<null>(resolve => {
      approve = () => resolve(null);
    });
    const w = world({ guard: () => approval });
    w.slow();
    const result = w.registry.execute('zz_slow', {}, turn().ctx);
    await flush();
    const stopping = track(w.tasks.stopSessions([SESSION]));
    expect(w.guarded[0].signal?.aborted).toBe(true);
    await flush();
    expect(stopping.done()).toBe(false);
    approve();
    expect(parse(await result)).toEqual({ error: '调用已中止，未执行' });
    await flush();
    expect(stopping.done()).toBe(true);
    expect(w.runs).toEqual([]);
  });

  it('plugin-tools 关闭时在跑的落成 interrupted 并写盘，之后落定的不改结局、不通知', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow('zz_slow', { hang: true });
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await w.close();
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    expect(w.tasks.list()[0]).toMatchObject({
      status: 'interrupted',
      reason: { source: '应用停止或工具注册表停用时还在跑' },
    });
    expect(store.saved()?.tasks[0]).toMatchObject({ status: 'interrupted' });
    w.runs[0].finish();
    await flush();
    expect(w.tasks.list()[0].status).toBe('interrupted');
    expect(w.notices()).toEqual([]);
  });

  // 开始关之后服务已撤回，之前直接取到执行器对象的调用方仍调得进来。这时照常执行的话，命令在半路被清理中止，或在清理之后
  // 跑起来、没人再管
  it('plugin-tools 开始关之后才到的可转后台调用不执行、不过守卫、不登记', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow();
    await w.close();
    const writes = store.writes();
    const results = [
      w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx),
      w.registry.execute('zz_slow', {}, turn().ctx),
    ];
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await Promise.all(results)).map(parse)).toEqual([
      { error: expect.stringContaining('停用') },
      { error: expect.stringContaining('停用') },
    ]);
    expect(w.runs, '不执行').toEqual([]);
    expect(w.guarded, '不过守卫').toEqual([]);
    expect(w.tasks.list(), '不登记').toEqual([]);
    expect(store.writes(), '不再写盘').toBe(writes);
  });

  it('叫停会话名下的事：给的会话里在跑的调用（前台与后台）一并中止，全部落定才兑现、不设宽限；后台的落成 stopped，不通知；别的会话照常', async () => {
    const w = world();
    w.slow('zz_hang', { hang: true });
    const mine = parse(await w.registry.execute('zz_hang', { runInBackground: true }, turn().ctx));
    const foreground = w.registry.execute('zz_hang', {}, turn().ctx);
    await flush();
    await w.registry.execute('zz_hang', { runInBackground: true }, turn({ sessionId: OTHER }).ctx);
    const stopping = track(w.tasks.stopSessions([SESSION]));
    expect(w.runs.map(r => r.ctx.signal?.aborted)).toEqual([true, true, false]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopping.done(), '晚落定的还没落定').toBe(false);
    w.runs[0].finish();
    await flush();
    expect(stopping.done(), '前台的还没落定').toBe(false);
    w.runs[1].finish();
    await foreground;
    await flush();
    expect(stopping.done()).toBe(true);
    expect(w.tasks.list().map(t => [t.id === mine.taskId ? 'mine' : t.sessionId, t.status])).toEqual([
      ['mine', 'stopped'],
      [OTHER, 'running'],
    ]);
    expect(w.notices()).toEqual([]);
    w.runs[2].finish();
    await flush();
    expect(w.notices().map(n => n.sessionId)).toEqual([OTHER]);
    await expect(w.tasks.stopSessions([SESSION]), '没有在跑的：立即兑现').resolves.toBeUndefined();
  });

  it('会话名下在跑的后台任务个数：只数给的会话里状态是 running 的，前台的调用与结束的任务不算', async () => {
    const w = world();
    w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    void w.registry.execute('zz_slow', {}, turn().ctx);
    await w.registry.execute('zz_slow', { runInBackground: true }, turn({ sessionId: OTHER }).ctx);
    w.runs[1].finish();
    await flush();
    expect(w.tasks.runningIn([SESSION])).toBe(1);
    expect(w.tasks.runningIn([SESSION, OTHER])).toBe(2);
    expect(w.tasks.runningIn(['zz-none'])).toBe(0);
  });

  it('会话删除只删掉它的登记，不中止、不通知；别的会话照常', async () => {
    const w = world();
    w.slow();
    const mine = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    await w.registry.execute('zz_slow', { runInBackground: true }, turn({ sessionId: OTHER }).ctx);
    w.tasks.deleteSession(SESSION);
    expect(w.runs.map(r => r.ctx.signal?.aborted)).toEqual([false, false]);
    await flush();
    expect(w.tasks.list().map(t => t.sessionId)).toEqual([OTHER]);
    expect(w.changes()).toContainEqual({ removed: mine.taskId, sessionId: SESSION });
    // 删掉之后它再写什么都不报：收到的一方会把它又列出来
    const told = w.changes().length;
    w.runs[0].ctx.output?.('zz-after-delete\n');
    expect(w.changes()).toHaveLength(told);
    w.runs[0].finish();
    w.runs[1].finish();
    await flush();
    expect(w.tasks.list().map(t => t.sessionId)).toEqual([OTHER]);
    expect(w.notices().map(n => n.sessionId)).toEqual([OTHER]);
  });
});

describe('可转后台的、声明了 touches 的调用：取用判定交完、守卫回来之前不转后台', () => {
  /** 可转后台、声明了 touches 的 zz_bg_take，处理函数是 handler */
  const takeTool = (w: ReturnType<typeof world>, handler: RegisteredTool['handler']) =>
    w.registry.register(
      {
        background: {},
        touches: ['session:read'],
        definition: {
          type: 'function',
          function: {
            name: 'zz_bg_take',
            description: 'zz',
            parameters: { type: 'object', properties: { text: { type: 'string' } } },
          },
        },
        handler,
      },
      'zz-test',
      'zz-test',
    );
  /** 用例手动打开的闸 */
  const gate = () => {
    let open = () => {};
    const opened = new Promise<void>(resolve => {
      open = resolve;
    });
    return { opened, open };
  };

  it('还没交判定与在等守卫时让出时限到了也不转后台；判定结了之后重新计让出时限，到时照常转后台', async () => {
    const judging = gate();
    const approval = gate();
    const finish = gate();
    const w = world({ guard: onTake(approval.opened.then(() => null)) });
    takeTool(w, async (_args, ctx) => {
      await judging.opened;
      const verdict = await ctx.approveFor(IN_RANGE);
      await finish.opened;
      return JSON.stringify(verdict);
    });
    const result = track(w.registry.execute('zz_bg_take', { waitSeconds: 5 }, turn().ctx));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.tasks.list(), '还没交判定').toEqual([]);
    judging.open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.tasks.list(), '在等守卫').toEqual([]);
    approval.open();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(result.done()).toBe(false);
    expect(w.tasks.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(parse(await result.value)).toHaveProperty('taskId');
    finish.open();
  });

  it('调用到执行器之前这一轮已经停下的：不调处理函数、不转后台，回的与没声明 touches 与 background 的工具一样，占的位置让出', async () => {
    const w = world({ maxPerSession: 1 });
    let ran = 0;
    const handler = async () => {
      ran++;
      return 'zz-ran';
    };
    takeTool(w, handler);
    w.plain('zz_plain', handler);
    for (const args of [{}, { runInBackground: true }]) {
      const { ctx, abort } = turn();
      abort();
      const result = await w.registry.execute('zz_bg_take', args, ctx);
      expect(parse(result)).toEqual({ error: '回合已中止，未执行' });
      expect(result).toEqual(await w.registry.execute('zz_plain', {}, ctx));
    }
    expect(ran).toBe(0);
    expect(w.tasks.list()).toEqual([]);
    expect((await w.registry.execute('zz_bg_take', {}, turn().ctx)).content).toBe('zz-ran');
  });

  it('要求立即转后台的也等判定：守卫批了之后才转后台', async () => {
    const approval = gate();
    const w = world({ guard: onTake(approval.opened.then(() => null)) });
    const verdicts: unknown[] = [];
    takeTool(w, async (_args, ctx) => {
      verdicts.push(await ctx.approveFor(IN_RANGE));
      return new Promise(() => {});
    });
    const result = track(w.registry.execute('zz_bg_take', { runInBackground: true }, turn().ctx));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.done()).toBe(false);
    expect(w.tasks.list()).toEqual([]);
    approval.open();
    expect(parse(await result.value)).toHaveProperty('taskId');
    expect(verdicts).toEqual([{ ok: true }]);
    expect(w.guarded.map(ctx => ctx.judgments)).toEqual([IN_RANGE]);
  });

  it('判定交完之前手动转后台同 runInBackground：记下，判定过了当场转、不等让出时限；判定没过的在前台回处理函数的结果', async () => {
    const approval = gate();
    const w = world({ guard: onTake(approval.opened.then(() => null)) });
    takeTool(w, async (_args, ctx) => {
      await ctx.approveFor(IN_RANGE);
      return new Promise(() => {});
    });
    const { ctx } = turn();
    const result = track(w.registry.execute('zz_bg_take', { waitSeconds: 600 }, ctx));
    await flush();
    expect(w.tasks.moveToBackground(SESSION, ctx.callId)).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.done()).toBe(false);
    expect(w.tasks.list()).toEqual([]);
    approval.open();
    await flush();
    expect(result.done()).toBe(true);
    expect(parse(await result.value)).toHaveProperty('taskId');

    const denial = gate();
    const d = world({ guard: onTake(denial.opened.then(() => 'zz-不够门槛')) });
    takeTool(d, async (_args, ctx) => JSON.stringify(await ctx.approveFor(IN_RANGE)));
    const denied = turn();
    const answer = d.registry.execute('zz_bg_take', {}, denied.ctx);
    await flush();
    expect(d.tasks.moveToBackground(SESSION, denied.ctx.callId)).toBe(1);
    denial.open();
    expect(parse(await answer)).toEqual({ ok: false, reason: 'zz-不够门槛' });
    expect(d.tasks.list()).toEqual([]);
  });

  it('没交判定就结束的（取之前出错）、判定没过的与守卫出错的：在前台回处理函数的结果，要求立即转后台的也不登记', async () => {
    const w = world({ guard: async () => 'zz-不够门槛' });
    takeTool(w, async (args, ctx) => {
      if (args.text === 'zz-missing') return JSON.stringify({ error: 'zz-没找到' });
      const verdict = await ctx.approveFor(IN_RANGE);
      await flush();
      return JSON.stringify(verdict);
    });
    const missing = w.registry.execute('zz_bg_take', { runInBackground: true, text: 'zz-missing' }, turn().ctx);
    expect(parse(await missing)).toEqual({ error: 'zz-没找到' });
    expect(w.guarded).toEqual([]);
    const refused = w.registry.execute('zz_bg_take', { runInBackground: true, text: 'zz-take' }, turn().ctx);
    expect(parse(await refused)).toEqual({ ok: false, reason: 'zz-不够门槛' });
    expect(w.tasks.list()).toEqual([]);
    const broken = world({
      guard: async () => {
        throw new Error('zz-守卫出错');
      },
    });
    takeTool(broken, async (_args, ctx) => JSON.stringify(await ctx.approveFor(IN_RANGE)));
    const thrown = broken.registry.execute('zz_bg_take', { runInBackground: true }, turn().ctx);
    expect(parse(await thrown).error).toContain('zz-守卫出错');
    expect(broken.tasks.list()).toEqual([]);
  });

  it('等着时工具撤回登记：交给守卫的信号断开，中止了的调用不登记成后台任务', async () => {
    const w = world({ guard: onTake(new Promise<null>(() => {})) });
    const off = takeTool(w, async (_args, ctx) => {
      void ctx.approveFor(IN_RANGE);
      await new Promise(resolve => ctx.signal?.addEventListener('abort', resolve, { once: true }));
      return JSON.stringify({ aborted: true });
    });
    const result = w.registry.execute('zz_bg_take', { waitSeconds: 0 }, turn().ctx);
    await flush();
    off();
    expect(w.guarded.at(-1)?.signal?.aborted).toBe(true);
    expect(parse(await result)).toEqual({ aborted: true });
    expect(w.tasks.list(), '中止了的调用不登记成后台任务').toEqual([]);
  });
});

describe('落盘', () => {
  const stored = (over: Record<string, unknown>) => ({
    id: 'bg_old_1',
    sessionId: SESSION,
    kind: 'tool-call',
    label: 'zz_slow',
    call: { tool: 'zz_slow', args: {}, turnId: 'zz-old-turn', callId: 'zz-old-call' },
    status: 'running',
    startedAt: 1_000,
    lastLine: 'zz-old-line',
    lastOutputAt: 2_000,
    ...over,
  });

  it('读回时还在跑的落成 interrupted（原因写应用重启时还在跑、最后的输出可能没留下），结束的保持原来的结局；坏条目丢掉并告警', async () => {
    const w = world();
    const ended = stored({
      id: 'bg_old_2',
      call: { tool: 'zz_slow', args: { text: 'zz' }, turnId: 'zz-old-turn', callId: 'zz-old-call-2' },
      status: 'failed',
      endedAt: 3_000,
      reason: '<原因>',
    });
    const store = memoryStore({ tasks: [stored({}), ended, { id: 'bg_bad', status: 'weird' }] });
    await w.tasks.restore(ownView(store.service, 'tools'));
    expect(w.tasks.list().map(t => [t.id, t.status, toSource(t.reason)])).toEqual([
      ['bg_old_1', 'interrupted', '应用重启时还在跑，最后的输出可能没有留下来'],
      ['bg_old_2', 'failed', '<原因>'],
    ]);
    expect(w.tasks.list()[1]).toEqual(ended);
    expect(w.changes()).toMatchObject([{ task: { id: 'bg_old_1' } }, { task: { id: 'bg_old_2' } }]);
    expect(w.warnings.some(m => m.includes('1 条'))).toBe(true);
    expect(store.saved()?.tasks.map(t => t.status)).toEqual(['interrupted', 'failed']);
    // 没留下的写明没给全
    expect(await w.tasks.output('bg_old_1')).toEqual({ text: '', end: 0, truncated: true });
  });

  it.each([
    {
      how: '一条读不懂',
      seed: { tasks: [stored({ status: 'completed', endedAt: 3_000 }), { id: 'bg_bad', status: 'weird' }] },
      left: ['bg_old_1'],
    },
    {
      how: '两条 id 相同',
      seed: { tasks: [1, 2].map(() => stored({ status: 'completed', endedAt: 3_000 })) },
      left: ['bg_old_1'],
    },
    { how: '整份读不懂', seed: [], left: [] },
  ])('读回时登记里$how：告警，丢掉、重写，下次重启不再告警', async ({ seed, left }) => {
    const store = memoryStore(seed);
    for (const warnings of [1, 0]) {
      const w = world();
      await w.tasks.restore(ownView(store.service, 'tools'));
      await flush();
      expect(w.warnings).toHaveLength(warnings);
      expect(store.saved()?.tasks.map(t => t.id)).toEqual(left);
    }
  });

  it('进程没了时起得早、很久没有输出，一直在跑的：重启之后不当成最旧的，挤掉的是更早结束的', async () => {
    const w = world();
    const ended = Array.from({ length: 20 }, (_, i) =>
      stored({ id: `bg_done_${i}`, status: 'completed', endedAt: 3_000 + i }),
    );
    await w.tasks.restore(ownView(memoryStore({ tasks: [stored({}), ...ended] }).service, 'tools'));
    const list = w.tasks.list();
    expect(list).toHaveLength(20);
    expect(list[0]).toMatchObject({ id: 'bg_old_1', status: 'interrupted', endedAt: Date.now() });
    expect(list[1].id).toBe('bg_done_1');
  });

  it('宿主写的被打断的原因是文字对象：落盘，重启读回仍在；交给模型的是原文', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    const off = w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    off();
    await flush();
    const reason = w.tasks.list()[0].reason;
    expect(reason).toMatchObject({ i18n: '@aalis/plugin-tools', params: { name: 'zz_slow' } });
    const restarted = world();
    await restarted.tasks.restore(ownView(memoryStore(store.saved()).service, 'tools'));
    expect(restarted.tasks.list()[0].reason).toEqual(reason);
    restarted.slow('zz_other');
    expect(parse(await restarted.registry.execute('background_list', {}, turn().ctx)).tasks).toEqual([
      expect.objectContaining({ reason: '工具 zz_slow 已撤回登记' }),
    ]);
  });

  it('被打断的原因是文字对象时参数截到 200 字再落盘', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    const name = `zz_${'x'.repeat(300)}`;
    const off = w.slow(name);
    await w.registry.execute(name, { runInBackground: true }, turn().ctx);
    off();
    await flush();
    expect(store.saved()?.tasks[0].reason).toMatchObject({ params: { name: name.slice(0, 200) } });
  });

  it('只记字段，不记发起它的身份、输出与结果；状态变了才写', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await flush();
    expect(store.saved()?.tasks).toEqual([expect.objectContaining({ status: 'running' })]);
    expect(store.saved()?.tasks[0]).not.toHaveProperty('starter');
    w.runs[0].ctx.output?.('zz-secret-output\n');
    w.runs[0].finish('zz-secret-result');
    await flush();
    const text = JSON.stringify(store.saved());
    expect(text).toContain('completed');
    expect(text).not.toContain('zz-secret-result');
    expect(store.saved()?.tasks[0].lastLine).toBe('zz-secret-output');
    expect(text.split('zz-secret-output')).toHaveLength(2);
  });

  it('每个会话只留在跑的与最近 20 条结束的，删掉的发 removed', async () => {
    const w = world({ maxPerSession: 30 });
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow();
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      ids.push(String(parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx)).taskId));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    for (const run of w.runs.slice(0, 22)) {
      run.finish();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const list = w.tasks.list({ sessionId: SESSION });
    expect(list.filter(t => t.status === 'running').map(t => t.id)).toEqual([ids[22]]);
    expect(list.filter(t => t.status !== 'running').map(t => t.id)).toEqual(ids.slice(2, 22));
    expect(w.changes()).toContainEqual({ removed: ids[0], sessionId: SESSION });
    expect(store.saved()?.tasks).toHaveLength(21);
  });

  it('存储读不出来时告警、只记在内存里，照常工作，不覆盖原文件', async () => {
    const w = world();
    const store = memoryStore(undefined, { broken: true });
    await w.tasks.restore(ownView(store.service, 'tools'));
    expect(w.warnings.some(m => m.includes('background-tasks.json'))).toBe(true);
    w.slow();
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    w.runs[0].finish();
    await flush();
    expect(w.tasks.list()[0].status).toBe('completed');
    expect(store.writes()).toBe(0);
  });

  it('读回之前发起的任务与读回的并存，读回之后一并写盘', async () => {
    const w = world();
    w.slow();
    const early = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const store = memoryStore({ tasks: [stored({ status: 'completed', endedAt: 3_000 })] });
    await w.tasks.restore(ownView(store.service, 'tools'));
    expect(
      w.tasks
        .list()
        .map(t => t.id)
        .sort(),
    ).toEqual(['bg_old_1', String(early.taskId)].sort());
    expect(store.saved()?.tasks).toHaveLength(2);
  });

  it('存储走开又回来：登记不再读一次', async () => {
    const w = world();
    const store = memoryStore({ tasks: [stored({ status: 'completed', endedAt: 3_000 })] });
    await w.tasks.restore(ownView(store.service, 'tools'));
    await w.tasks.restore(ownView(store.service, 'tools'));
    expect(w.tasks.list()).toHaveLength(1);
    expect(w.warnings).toEqual([]);
  });

  it('存储走开时删掉的会话：存储回来就写进登记，不等下一次状态变化', async () => {
    const w = world();
    w.slow();
    const store = memoryStore({ tasks: [stored({ sessionId: OTHER, status: 'completed', endedAt: 3_000 })] });
    let away = false;
    const writeFile = async (uri: string, data: string) => {
      if (away) throw new Error('zz 存储不在');
      return store.service.writeFile(uri, data);
    };
    const own = ownView({ ...store.service, writeFile } as StorageService, 'tools');
    await w.tasks.restore(own);
    await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx);
    await flush();
    const saved = () => store.saved()?.tasks.map(({ sessionId, status }) => [sessionId, status]);
    const before = [
      [OTHER, 'completed'],
      [SESSION, 'running'],
    ];
    expect(saved()?.sort()).toEqual(before);
    away = true;
    w.tasks.deleteSession(OTHER);
    await flush();
    expect(saved()?.sort()).toEqual(before);
    away = false;
    await w.tasks.restore(own);
    await flush();
    expect(saved()).toEqual([[SESSION, 'running']]);
  });

  it('读回的途中写不进、随后存储回来：那一次没写成的补写上', async () => {
    const w = world();
    const store = memoryStore({ tasks: [stored({})] });
    let refuse: ((err: Error) => void) | undefined;
    const own = ownView(
      {
        ...store.service,
        writeFile: (uri, data) =>
          refuse ? store.service.writeFile(uri, data) : new Promise((_, reject) => (refuse = reject)),
      } as StorageService,
      'tools',
    );
    await w.tasks.restore(own);
    void w.tasks.restore(own);
    refuse?.(new Error('<断了>'));
    await flush();
    expect(store.saved()?.tasks.map(task => task.status)).toEqual(['interrupted']);
  });

  it('命令的退出码随登记落盘，读回后照样在', async () => {
    const w = world();
    const store = memoryStore();
    await w.tasks.restore(ownView(store.service, 'tools'));
    w.slow('zz_cmd', { display: { kind: 'command', fields: { command: 'text' }, result: { exitCode: 'exitCode' } } });
    await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx);
    w.runs[0].finish(JSON.stringify({ exitCode: 3 }));
    await flush();
    expect(store.saved()?.tasks[0].exitCode).toBe(3);
    const after = world();
    await after.tasks.restore(ownView(store.service, 'tools'));
    expect(after.tasks.list().map(t => [t.status, t.exitCode])).toEqual([['failed', 3]]);
  });

  it('读回时退出码不是整数的丢掉这一项，任务照留', async () => {
    const w = world();
    await w.tasks.restore(
      ownView(memoryStore({ tasks: [stored({ status: 'failed', endedAt: 3_000, exitCode: '2' })] }).service, 'tools'),
    );
    expect(w.tasks.list().map(t => [t.status, t.exitCode])).toEqual([['failed', undefined]]);
  });
});

describe('结束通知', () => {
  const owner = { platform: 'webui', userId: 'console' };
  const ownerHand = { platform: 'webui', userId: 'console', people: [owner] };
  const cases: Array<{ name: string; ctx: Partial<ToolCallRequest>; fromTurn: FromTurn }> = [
    { name: 'owner 的 WebUI 回合（这一轮的人是发言者）', ctx: {}, fromTurn: ownerHand },
    {
      name: '子代理回合（这一轮的人是派它的那一轮的，userId 为 parent:<id>）',
      ctx: { userId: `parent:${OTHER}`, people: [owner], inbound: { source: 'subtask' } },
      fromTurn: { platform: 'webui', userId: `parent:${OTHER}`, people: [owner], source: 'subtask' },
    },
    {
      name: '定时任务回合（这一轮的人是创建者，没有 userId）',
      ctx: { userId: undefined, people: [owner], inbound: { source: 'scheduler' } },
      fromTurn: { platform: 'webui', people: [owner], source: 'scheduler' },
    },
    {
      name: '群里被频率触发挑中的插话（这一轮的人是发言者）',
      ctx: { sessionId: GROUP, platform: 'onebot', userId: '30001' },
      fromTurn: { platform: 'onebot', userId: '30001', people: [{ platform: 'onebot', userId: '30001' }] },
    },
    {
      name: '续做那一轮的调用带着它自己的 fromTurn',
      ctx: { sessionId: GROUP, platform: 'onebot', userId: '30002', inbound: { fromTurn: ownerHand } },
      fromTurn: {
        platform: 'onebot',
        userId: '30002',
        people: [{ platform: 'onebot', userId: '30002' }],
        fromTurn: ownerHand,
      },
    },
  ];

  for (const c of cases) {
    it(`带着发起它的那一轮：${c.name}`, async () => {
      const w = world();
      w.slow();
      const { ctx } = turn(c.ctx);
      const { taskId } = parse(await w.registry.execute('zz_slow', { text: 'zz-arg', runInBackground: true }, ctx));
      await vi.advanceTimersByTimeAsync(65_000);
      w.runs[0].ctx.output?.('zz-output');
      w.runs[0].finish('zz-result');
      await flush();
      expect(w.notices()).toHaveLength(1);
      const [notice] = w.notices();
      expect(notice.sessionId).toBe(ctx.sessionId);
      expect(notice.platform).toBe(c.fromTurn.platform);
      expect(notice.source).toBe(`bg:${taskId}`);
      expect(notice.fromTurn).toEqual(c.fromTurn);
      expect(notice).not.toHaveProperty('people');
      expect(notice.hostNotice).toEqual({
        kind: BACKGROUND_TASK_NOTICE,
        id: taskId,
        facts: { tool: 'zz_slow', status: 'completed', durationMs: 65_000 },
        text: expect.objectContaining({ key: 'noticeCompleted' }),
      });
      expect(notice.userId).toBeUndefined();
      expect(notice.content).toContain(String(taskId));
      expect(notice.content).toContain('zz_slow');
      expect(notice.content).toContain('已完成');
      expect(notice.content).toContain('1 分 5 秒');
      expect(notice.content).toContain('background_output');
      for (const leaked of ['zz-arg', 'zz-output', 'zz-result']) expect(JSON.stringify(notice)).not.toContain(leaked);
    });
  }

  it('回复引用：hostNotice.replyTo 取发起它那次调用的入站消息 id', async () => {
    const w = world();
    w.slow();
    const ctx = turn({ sessionId: GROUP, platform: 'onebot', userId: '30002', inbound: { messageId: 'zz-msg-1' } }).ctx;
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, ctx));
    w.runs[0].finish();
    await flush();
    expect(w.notices().map(n => n.hostNotice)).toEqual([
      {
        kind: BACKGROUND_TASK_NOTICE,
        id: taskId,
        replyTo: 'zz-msg-1',
        facts: { tool: 'zz_slow', status: 'completed', durationMs: 0 },
        text: expect.objectContaining({ key: 'noticeCompleted' }),
      },
    ]);
  });

  it('失败的写失败与退出码，给界面的事实同样；工具的错误文字不进通知', async () => {
    const w = world();
    w.slow('zz_cmd', { display: { kind: 'command', fields: { command: 'text' }, result: { exitCode: 'exitCode' } } });
    await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx);
    await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx);
    await vi.advanceTimersByTimeAsync(1_500);
    w.runs[0].finish(JSON.stringify({ exitCode: 3 }));
    w.runs[1].finish(JSON.stringify({ error: 'zz-tool-error' }));
    await flush();
    const [byCode, byError] = w.notices();
    expect(byCode.content).toContain('失败：退出码 3');
    expect(byCode.hostNotice?.facts).toEqual({ tool: 'zz_cmd', status: 'failed', exitCode: 3, durationMs: 1_500 });
    expect(byError.content).toContain('失败');
    expect(byError.hostNotice?.facts).toEqual({ tool: 'zz_cmd', status: 'failed', durationMs: 1_500 });
    expect(JSON.stringify(byError)).not.toContain('zz-tool-error');
  });

  it('给人看的那句另进 hostNotice.text（按读者语言），写给模型的正文一字不改', async () => {
    const w = world();
    w.slow('zz_cmd', { display: { kind: 'command', fields: { command: 'text' }, result: { exitCode: 'exitCode' } } });
    const ids: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(parse(await w.registry.execute('zz_cmd', { text: 'x', runInBackground: true }, turn().ctx)).taskId);
    }
    await vi.advanceTimersByTimeAsync(65_000);
    w.runs[0].finish();
    w.runs[1].finish(JSON.stringify({ exitCode: 3 }));
    w.runs[2].finish(JSON.stringify({ error: 'zz-tool-error' }));
    await flush();
    const notices = w.notices();
    const tail = '，用时 1 分 5 秒。结果与输出用 background_output 查看。';
    expect(notices.map(n => n.content)).toEqual([
      `后台任务 ${ids[0]}（zz_cmd）已完成${tail}`,
      `后台任务 ${ids[1]}（zz_cmd）失败：退出码 3${tail}`,
      `后台任务 ${ids[2]}（zz_cmd）失败${tail}`,
    ]);
    const text = notices.map(n => n.hostNotice?.text);
    expect(text.map(x => x && resolveText(x, ['en']))).toEqual([
      `Background task ${ids[0]} (zz_cmd) completed in 1 min, 5 sec`,
      `Background task ${ids[1]} (zz_cmd) failed with exit code 3 after 1 min, 5 sec`,
      `Background task ${ids[2]} (zz_cmd) failed after 1 min, 5 sec`,
    ]);
    expect(toSource(text)).toEqual([
      `后台任务 ${ids[0]}（zz_cmd）已完成，用时 1分钟5秒`,
      `后台任务 ${ids[1]}（zz_cmd）失败：退出码 3，用时 1分钟5秒`,
      `后台任务 ${ids[2]}（zz_cmd）失败，用时 1分钟5秒`,
    ]);
  });

  it('由结束通知开的回合里转后台的不再通知，工具结果写明', async () => {
    const w = world();
    w.slow();
    const result = parse(
      await w.registry.execute('zz_slow', { runInBackground: true }, turn({ inbound: { source: 'bg:bg_x_1' } }).ctx),
    );
    expect(result.message).toContain('不再通知');
    w.runs[0].finish();
    await flush();
    expect(w.notices()).toEqual([]);
  });

  it('网关不在：结束通知没人收，不发；日志写明没送到，不说已注入', async () => {
    const w = world({ withoutGateway: true });
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    w.runs[0].finish();
    await flush();
    expect(w.notices()).toEqual([]);
    expect(w.infos.filter(line => line.includes('注入'))).toEqual([]);
    expect(w.warnings.filter(line => line.includes(String(taskId)) && line.includes('没送到'))).toHaveLength(1);
  });
});

describe('四个后台任务工具', () => {
  const NAMES = ['background_list', 'background_output', 'background_wait', 'background_stop'];

  it('只在下发的工具里有可转后台的时才下发，执行面同一判据', async () => {
    const w = world();
    w.plain('zz_plain', async () => 'ok');
    const names = (groups?: string[]) =>
      w.registry.getDefinitions(groups ? { selection: { groups, switches: {} } } : undefined).map(d => d.function.name);
    expect(names()).toEqual(['zz_plain']);
    expect(w.registry.getAll().map(t => t.name)).toEqual(['zz_plain']);
    expect(parse(await w.registry.execute('background_list', {}, turn().ctx)).error).toContain('未找到');

    w.slow('zz_grouped', { groups: ['zz-g'] });
    expect(names()).toEqual(['zz_plain']);
    expect(names(['zz-g'])).toEqual(['zz_grouped', ...NAMES]);
    expect(w.registry.getSummaries({ selection: { groups: ['*'], switches: {} } }).map(s => s.name)).toEqual([
      'zz_plain',
      'zz_grouped',
      ...NAMES,
    ]);
    expect(w.registry.getAll().map(t => t.name)).toEqual(['zz_plain', 'zz_grouped', ...NAMES]);
    expect(
      parse(await w.registry.execute('background_list', {}, turn({ selection: { groups: [], switches: {} } }).ctx))
        .error,
    ).toContain('未找到');
    expect(
      parse(
        await w.registry.execute('background_list', {}, turn({ selection: { groups: ['zz-g'], switches: {} } }).ctx),
      ).tasks,
    ).toEqual([]);
    // 四个都是 0 级起可用、不确认
    for (const name of NAMES) {
      const tool = w.registry.getAll().find(t => t.name === name);
      expect(tool?.pluginName).toBe('@aalis/plugin-tools');
      expect(tool?.policy, name).toEqual({ level: 0, confirm: false });
    }
  });

  it('别的插件登记同名工具时拒绝并告警', () => {
    const w = world();
    w.slow();
    w.plain('background_list', async () => 'zz-shadow');
    expect(w.registry.getAll().filter(t => t.name === 'background_list')).toEqual([
      expect.objectContaining({ pluginName: '@aalis/plugin-tools' }),
    ]);
    expect(w.warnings.some(m => m.includes('background_list'))).toBe(true);
  });

  describe('本会话里谁发起的都看得到、停得了，别的会话里的回「不存在」', () => {
    const starter = { sessionId: GROUP, platform: 'onebot', userId: '30001' };
    const callers: Array<{ name: string; ctx: Partial<ToolCallRequest>; sees: boolean }> = [
      { name: '同一房间的另一个人', ctx: { ...starter, userId: '30002' }, sees: true },
      { name: '同一个人在别的会话', ctx: { ...starter, sessionId: OTHER }, sees: false },
    ];
    for (const caller of callers) {
      it(`${caller.name}：${caller.sees ? '看得到，停得了' : '不存在'}`, async () => {
        const w = world();
        w.slow();
        const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn(starter).ctx));
        const ctx = turn(caller.ctx).ctx;
        const list = parse(await w.registry.execute('background_list', {}, ctx));
        expect((list.tasks as Array<{ taskId: string }>).map(t => t.taskId)).toEqual(caller.sees ? [taskId] : []);
        for (const [tool, args] of [
          ['background_output', { taskId }],
          ['background_wait', { taskIds: [taskId], waitSeconds: 0 }],
          ['background_stop', { taskId }],
        ] as const) {
          const pending = w.registry.execute(tool, args as Record<string, unknown>, ctx);
          await flush();
          const result = parse(await pending);
          if (!caller.sees) expect(String(result.error), tool).toContain('不存在');
          else expect(result.error, tool).toBeUndefined();
        }
        expect(w.runs[0].ctx.signal?.aborted).toBe(caller.sees);
      });
    }
  });

  it('background_output 取输出与最后输出时间，带 after 只取新增；结束的带工具的结果与图', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    w.runs[0].ctx.output?.('zz-line-1\n');
    const first = parse(await w.registry.execute('background_output', { taskId }, turn().ctx));
    expect(first).toMatchObject({ taskId, status: 'running', output: 'zz-line-1\n', end: 10, truncated: false });
    const at = formatTimeLabel(Date.now(), Date.now());
    expect([first.startedAt, first.lastOutputAt]).toEqual([at, at]);
    w.runs[0].ctx.output?.('zz-line-2\n');
    const next = parse(await w.registry.execute('background_output', { taskId, after: 10 }, turn().ctx));
    expect(next.output).toBe('zz-line-2\n');
    expect(next.result).toBeUndefined();
    w.runs[0].finish('zz-final');
    await flush();
    const done = parse(await w.registry.execute('background_output', { taskId }, turn().ctx));
    expect(done).toMatchObject({ status: 'completed', result: 'zz-final', endedAt: at });
  });

  /** 结果从中间单取的一页开头带的边界 */
  const MARK = wrapUntrustedContent('', '工具结果的中间一段');

  /**
   * 从 after 起照 hint 一路取到底，交回各页与拼起来的输出、结果。输出给完才给结果，两样都不从代理对中间断开；字放得进上限时
   * 每一页都不超过它
   */
  async function takeAll(w: ReturnType<typeof world>, taskId: unknown, resultMaxTokens?: number, after = 0) {
    const pages: Array<Record<string, unknown> & { images?: string[] }> = [];
    const got = { output: '', result: '' };
    for (;;) {
      const given = await w.registry.execute('background_output', { taskId, after }, turn({ resultMaxTokens }).ctx);
      const page = parse(given);
      const [output, result] = [String(page.output), String(page.result ?? '').replace(MARK, '')];
      expect([toWellFormedText(output), toWellFormedText(result)]).toEqual([output, result]);
      if (output) expect(got.result).toBe('');
      got.output += output;
      got.result += result;
      if ((resultMaxTokens ?? 0) > 1) expect(estimateTextTokens(given.content)).toBeLessThanOrEqual(resultMaxTokens!);
      // 位置写在正文前面，正文再长也看得到
      expect(given.content.indexOf('"end"')).toBeLessThan(given.content.indexOf('"output"'));
      pages.push({ ...page, images: given.images });
      if (page.hint === undefined) return { ...got, pages };
      expect(page.hint).toContain('把 end 带作 after 接着取');
      expect(page.end).toBeGreaterThan(after);
      after = Number(page.end);
    }
  }

  // 𠮷 在辅助平面，占两个码元，一段在它中间断开就成了两个孤代理
  it.each([
    ['只有输出', `${'占位输出'.repeat(20)}𠮷\n`.repeat(20), ''],
    ['只有结果', '', '结果𠮷'.repeat(300)],
    ['输出长、结果短', `${'占位输出'.repeat(20)}𠮷\n`.repeat(20), 'zz-final'],
    ['两样都长', `${'占位输出'.repeat(20)}𠮷\n`.repeat(10), '结果𠮷'.repeat(300)],
    ['最后一行很长', '𠮷长'.repeat(500), '结果𠮷'.repeat(50)],
  ])('background_output 放不进单条结果的上限时，输出与接在它后面的结果照 end 接着取，一个字不漏：%s', async (_, text, content) => {
    const w = world();
    const images = ['data:image/png;base64,AA=='];
    w.plain(
      'zz_long',
      async (_args, ctx) => {
        if (text) ctx.output?.(text);
        return { content, images };
      },
      { background: {} },
    );
    const { taskId } = parse(await w.registry.execute('zz_long', { runInBackground: true }, turn().ctx));
    await flush();
    const take = async (after: number, resultMaxTokens?: number) =>
      w.registry.execute('background_output', { taskId, after }, turn({ resultMaxTokens }).ctx);

    const all = text + content;
    const whole = await take(0);
    expect(parse(whole)).toMatchObject({ output: text, result: content, end: all.length, truncated: false });
    expect(parse(whole).hint).toBeUndefined();
    expect(whole.images).toEqual(images);
    const tokens = estimateTextTokens(whole.content);
    // 正好放得下就一次给完
    expect(await take(0, tokens)).toEqual(whole);

    const least = estimateTextTokens((await take(0, 1)).content) + estimateTextTokens(MARK) + 20;
    for (const bound of [tokens - 1, Math.ceil(tokens / 2), least, 1]) {
      const { output, result, pages } = await takeAll(w, taskId, bound);
      expect({ output, result }).toEqual({ output: text, result: content });
      expect(pages.at(-1)).toMatchObject({ end: all.length, result: expect.any(String) });
      // 图跟结果的开头给，只给一次
      expect(pages.flatMap(page => page.images ?? [])).toEqual(images);
      expect(pages.findIndex(page => page.images)).toBe(pages.findIndex(page => page.result !== undefined));
      for (const { images: _images, ...page } of pages) {
        if (bound === 1) expect(`${page.output}${page.result ?? ''}`.replace(MARK, '').length).toBeLessThanOrEqual(2);
        // 放得下的都给：再多一个字就放不下
        const at = Number(page.end);
        const [next = ''] = all.slice(at);
        if (at + next.length >= all.length || String(page.lastLine).endsWith('…')) continue;
        const wider = at < text.length ? { output: page.output + next } : { result: `${page.result ?? ''}${next}` };
        expect(estimateTextTokens(JSON.stringify({ ...page, end: at + next.length, ...wider }))).toBeGreaterThan(bound);
      }
    }
    // 取过的不再给；负数从末尾往回数，比全文还长时从头给
    expect(parse(await take(all.length))).toMatchObject({ output: '', result: '', end: all.length });
    expect(await take(-all.length - 1)).toEqual(whole);
    const tail = [...all].slice(-3).join('');
    const ended = parse(await take(-tail.length));
    expect(`${ended.output}${ended.result}`.replace(MARK, '')).toBe(tail);
  });

  it('background_output 取到一半任务结束：取过的位置照旧有效，剩下的输出与结果接着给，一个字不漏', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const [before, later, final] = ['先写的'.repeat(200), '后写的'.repeat(200), '结果'.repeat(400)];
    w.runs[0].ctx.output?.(before);
    const page = parse(await w.registry.execute('background_output', { taskId }, turn({ resultMaxTokens: 500 }).ctx));
    expect(page).toMatchObject({ status: 'running', hint: expect.any(String), end: String(page.output).length });
    // 在跑的取到头：end 只到输出末尾，没有结果
    const { pages } = await takeAll(w, taskId, 500);
    expect(pages.at(-1)).toMatchObject({ end: before.length });
    expect(pages.map(({ result }) => result)).toEqual(pages.map(() => undefined));

    w.runs[0].ctx.output?.(later);
    w.runs[0].finish(final);
    await flush();
    // 命令放到后台的子进程在这之后写的不收，结果的位置不跟着挪
    w.runs[0].ctx.output?.('zz-late');
    for (const after of [Number(page.end), before.length]) {
      const rest = await takeAll(w, taskId, 500, after);
      expect(rest).toMatchObject({ output: (before + later).slice(after), result: final });
    }
  });

  it('background_output 从保留范围的开头给起时，end 从那里算，truncated 照写', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const kept = `${'留'.repeat(64 * 1024 - 3)}\n末行`;
    w.runs[0].ctx.output?.(`${'丢'.repeat(1000)}${kept}`);
    const given = await w.registry.execute('background_output', { taskId }, turn({ resultMaxTokens: 500 }).ctx);
    expect(estimateTextTokens(given.content)).toBeLessThanOrEqual(500);
    const page = parse(given);
    const { length } = String(page.output);
    expect(length).toBeGreaterThan(100);
    expect(page).toMatchObject({ output: kept.slice(0, length), end: 1000 + length, truncated: true });
    w.runs[0].finish('结果'.repeat(20_000));
    await flush();
    expect(await takeAll(w, taskId, 30_000)).toMatchObject({ output: kept, result: '结果'.repeat(20_000) });
  });

  it('结束的任务带图的结果：能看图的调用方拿到图，不能的只拿文字', async () => {
    const w = world();
    w.registry.register(
      {
        definition: {
          type: 'function',
          function: { name: 'zz_draw', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        background: {},
        handler: async () => ({ content: 'zz-drawn', images: ['data:image/png;base64,AA=='] }),
      },
      'zz-test',
      'zz-test',
    );
    const { taskId } = parse(await w.registry.execute('zz_draw', { runInBackground: true }, turn().ctx));
    await flush();
    const seen = await w.registry.execute('background_output', { taskId }, turn().ctx);
    expect(seen.images).toEqual(['data:image/png;base64,AA==']);
    const blind = await w.registry.execute('background_output', { taskId }, turn({ acceptsImages: false }).ctx);
    expect(blind.images).toBeUndefined();
  });

  it('background_wait 等到都结束即返回；等满 waitSeconds 返回在跑的；回合中止即返回；上限同配置', async () => {
    const w = world({ maxWaitSeconds: 60 });
    w.slow();
    const a = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx)).taskId;
    const b = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx)).taskId;

    const waiting = track(w.registry.execute('background_wait', { taskIds: [a, b], waitSeconds: 100 }, turn().ctx));
    await vi.advanceTimersByTimeAsync(10_000);
    w.runs[0].finish('zz-a');
    await flush();
    expect(waiting.done()).toBe(false);
    w.runs[1].ctx.output?.('zz-b-progress');
    w.runs[1].finish('zz-b');
    await flush();
    expect(waiting.done()).toBe(true);
    const both = parse(await waiting.value);
    expect(both.tasks).toEqual([
      expect.objectContaining({ taskId: a, status: 'completed', result: 'zz-a' }),
      expect.objectContaining({ taskId: b, status: 'completed', result: 'zz-b', lastOutputAt: expect.any(String) }),
    ]);

    const c = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx)).taskId;
    const capped = track(w.registry.execute('background_wait', { taskIds: [c], waitSeconds: 1000 }, turn().ctx));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(capped.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(parse(await capped.value).tasks).toEqual([expect.objectContaining({ taskId: c, status: 'running' })]);

    const t = turn();
    const aborted = track(w.registry.execute('background_wait', { taskIds: [c], waitSeconds: 30 }, t.ctx));
    await flush();
    t.abort();
    await flush();
    expect(aborted.done()).toBe(true);
  });

  /** 各起一个立即以给定结果结束的任务，回等它们的调用 */
  async function endedWith(results: string[]) {
    const w = world({ maxPerSession: 10 });
    const taskIds: string[] = [];
    for (const [i, content] of results.entries()) {
      w.plain(
        `zz_long_${i}`,
        async (_args, ctx) => {
          ctx.output?.(`第 ${i} 个的输出\n`);
          return { content, images: [`data:image/png;base64,${i}`] };
        },
        { background: {} },
      );
      const { taskId } = parse(await w.registry.execute(`zz_long_${i}`, { runInBackground: true }, turn().ctx));
      taskIds.push(String(taskId));
    }
    await flush();
    const wait = async (resultMaxTokens?: number) => {
      const args = { taskIds, waitSeconds: 0 };
      const given = await w.registry.execute('background_wait', args, turn({ resultMaxTokens }).ctx);
      return { ...given, rows: parse(given).tasks as Array<Record<string, unknown>> };
    };
    return { w, taskIds, wait };
  }

  it('background_wait 几个任务的结果合起来放不进单条结果的上限时，各任务的状态都在，结果各给一段、写明从哪里取', async () => {
    // 最长的排在前面：从尾部截的话，后面的任务一个都看不到。𠮷 占两个码元，不在它中间断开
    const results = [`${'乙'.repeat(600)}尾`, `${'甲𠮷'.repeat(100)}尾`, 'zz-short', `${'丙'.repeat(200)}尾`];
    const { w, taskIds, wait } = await endedWith(results);
    const whole = await wait();
    expect(whole.rows.map(row => [row.taskId, row.result, row.hint])).toEqual(
      results.map((result, i) => [taskIds[i], result, undefined]),
    );
    const tokens = estimateTextTokens(whole.content);
    // 从最短的给得全之后量起：它给全时少一个 hint，整份反而短一截
    const least = estimateTextTokens((await wait(1)).content) + estimateTextTokens(MARK) + 80;
    expect(least).toBeLessThan(tokens / 2);
    for (let bound = least; bound < tokens; bound++) {
      const { content, images, rows } = await wait(bound);
      expect(estimateTextTokens(content)).toBeLessThanOrEqual(bound);
      expect(images).toEqual(whole.images);
      expect(rows.map(row => [row.taskId, row.status])).toEqual(taskIds.map(id => [id, 'completed']));
      // 各给同样多的字，短的给全、不带 hint
      const chars = String(rows[0].result).length;
      expect(rows.map(row => row.result)).toEqual(
        results.map(text => (text.length <= chars ? text : truncateChars(text, chars))),
      );
      expect(rows.map(row => row.hint !== undefined)).toEqual(results.map(text => text.length > chars));
      // 放得下的都给：再多一个字就放不下
      const wider = rows.map((row, i) => {
        if (!row.hint) return row;
        const result = truncateChars(results[i], chars + 1);
        const longer = result.length - String(row.result).length;
        return { ...row, hint: String(row.hint).replace(/\d+$/, at => String(Number(at) + longer)), result };
      });
      if (chars + 1 < results[0].length)
        expect(estimateTextTokens(JSON.stringify({ tasks: wider })), `上限 ${bound}`).toBeGreaterThan(bound);
    }

    // 照写明的去取，从没给过的地方接着给，同样大小的上限下拿得到整份结果；图已经给过，不再给。上限小到放不下任何结果的一样
    for (const bound of [least, 1])
      for (const [i, { taskId, status, result, hint }] of (await wait(bound)).rows.entries()) {
        expect([taskId, status]).toEqual([taskIds[i], 'completed']);
        if (bound === 1) expect(result).toBe('');
        if (hint === undefined) continue;
        const after = Number(/background_output 接着取，after 填 (\d+)$/.exec(String(hint))?.[1]);
        const rest = await takeAll(w, taskId, bound, after);
        expect([rest.output, result + rest.result]).toEqual(['', results[i]]);
        if (result) expect(rest.pages.flatMap(page => page.images ?? [])).toEqual([]);
      }
  });

  it('background_wait 整份正好放得下的一次给完，不论多长', async () => {
    for (let length = 400; length < 700; length += 10) {
      const { wait } = await endedWith(['长'.repeat(length)]);
      const whole = await wait();
      expect(await wait(estimateTextTokens(whole.content)), `${length} 字`).toEqual(whole);
    }
  });

  it('background_list 几个任务的最后一行与原因合起来放不进单条结果的上限时，各给一段，任务一个不少', async () => {
    const w = world({ maxPerSession: 10 });
    for (let i = 0; i < 5; i++) {
      w.plain(
        `zz_noisy_${i}`,
        async (_args, ctx) => {
          ctx.output?.('行'.repeat(900));
          throw new Error('因'.repeat(200));
        },
        { background: {} },
      );
      await w.registry.execute(`zz_noisy_${i}`, { runInBackground: true }, turn().ctx);
    }
    await flush();
    const list = async (resultMaxTokens?: number) => {
      const given = await w.registry.execute('background_list', {}, turn({ resultMaxTokens }).ctx);
      return { ...given, rows: parse(given).tasks as Array<Record<string, unknown>> };
    };
    const whole = await list();
    expect(String(whole.rows[4].lastLine)).toHaveLength(900);
    expect(String(whole.rows[4].reason)).toHaveLength(200);
    const tokens = estimateTextTokens(whole.content);
    expect((await list(tokens)).content).toBe(whole.content);
    const given = await list(1500);
    expect(estimateTextTokens(given.content)).toBeLessThanOrEqual(1500);
    expect(given.rows.map(row => [row.taskId, row.status])).toEqual(whole.rows.map(row => [row.taskId, 'failed']));
    for (const row of given.rows) {
      expect(row.lastLine).toMatch(/^行{20,}…$/);
      expect(row.reason).toMatch(/^因{20,}…$/);
    }
  });

  it('background_stop 等落定再如实回报，停后不通知', async () => {
    const w = world();
    w.slow();
    const { taskId } = parse(await w.registry.execute('zz_slow', { runInBackground: true }, turn().ctx));
    const stopped = parse(await w.registry.execute('background_stop', { taskId }, turn().ctx));
    expect(stopped).toMatchObject({ taskId, status: 'stopped' });
    const again = parse(await w.registry.execute('background_stop', { taskId }, turn().ctx));
    expect(again).toMatchObject({ taskId, status: 'stopped' });
    await flush();
    expect(w.notices()).toEqual([]);
  });
});
