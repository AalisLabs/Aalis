// ════════════════════════════════════════════════════════════
// 后台任务：可转后台的工具调用（RegisteredTool.background）在前台等满让出时限还没结束，就登记成后台任务、先回给模型。
// 做在执行器一层，所有声明了的工具一样。登记表即 backgroundTasks 服务：可查、可取输出、可停；变化发 background:changed，
// 状态变了写进插件数据。正常结束（含失败）时向发起它的会话注入一条宿主通知，身份取发起它的那次调用。
// ════════════════════════════════════════════════════════════

import type { Judgment, Verdict } from '@aalis/api-authority';
import type { Events } from '@aalis/api-events';
import type { GatewayService } from '@aalis/api-gateway';
import { largestFitting } from '@aalis/api-llm';
import type { MemoryService } from '@aalis/api-memory';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import {
  BACKGROUND_TASK_NOTICE,
  type BackgroundTask,
  type BackgroundTaskNoticeFacts,
  type BackgroundTaskOutput,
  type BackgroundTaskService,
  type BackgroundTaskStatus,
  exitCodeOf,
  type ToolCallContext,
  type ToolCallRequest,
  type ToolDisplay,
  type ToolExecutionResult,
  toolFailed,
} from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { asText, type TextRef, toSource, truncateParams } from '@aalis/schema-i18n';
import { type FromTurn, formatTimeLabel, type IncomingMessage } from '@aalis/schema-message';
import { tailChars, truncateChars } from '@aalis/util-text-normalize';
import { createWriteChain, type WriteChain } from '@aalis/util-write-chain';
import { FullTexts, type Head, KeptText } from './full-text.js';
import { t } from './texts.js';

/** 让出时限的缺省（秒），工具可以声明自己的 */
export const DEFAULT_YIELD_SECONDS = 30;

interface BackgroundLimits {
  /** 前台最多等多少秒：模型给的 waitSeconds 与工具的让出时限都不超过它 */
  maxWaitSeconds: number;
  /** 同一会话里对话回合中同时在跑的可转后台调用数，前台与后台一起数 */
  maxPerSession: number;
}

/** 两项上限的缺省，插件配置的默认值取这里 */
export const DEFAULT_LIMITS: BackgroundLimits = { maxWaitSeconds: 600, maxPerSession: 4 };

/** 不替停下的回合执行时回给模型的话：等着轮到时、守卫放行之后与 {@link BackgroundTasks.run} 开始之前共用 */
export const TURN_STOPPED = '回合已中止，未执行';
/** 工具服务开始停用之后不再执行的调用回给模型的话 */
export const STOPPING = '工具注册表正在停用，未执行';

/** 每次调用的输出缓冲只留末尾这么多字；一次调用推给界面的总量也不超过它 */
const OUTPUT_LIMIT = 64 * 1024;
/** 后台任务有新输出时，隔这么久存一次全文 */
const SAVE_INTERVAL_MS = 1000;
/** 转后台时回给模型的已有输出的末尾 */
const YIELD_TAIL = 2000;
/** 找最后一行时只看输出的末尾这么多字 */
const LINE_SCAN = 1024;
/** 每个会话留最近多少条结束的 */
const MAX_ENDED_PER_SESSION = 20;
/** 停止后等落定的宽限：进程服务的中止契约在宽限后整组强制结束（2 秒），再留 1 秒收尾 */
const STOP_GRACE_MS = 3000;
/** 原因最多多少字：失败的（结果里的 error）整句截到它，宿主写的文字对象把参数截到它 */
const REASON_MAX = 200;
const NOTICE_SOURCE_PREFIX = 'bg:';
/** 私有目录下的后台任务登记 */
const STORE = 'background-tasks.json';
const STATUSES: ReadonlySet<unknown> = new Set<BackgroundTaskStatus>([
  'running',
  'completed',
  'failed',
  'stopped',
  'interrupted',
]);

/**
 * 对话回合里的调用：在入站回合里（inbound 在）、有 turnId 与 callId，转到后台后有可以通知的对话。结束通知带着发起它的那一轮，
 * 只有入站回合里的调用给得出它
 */
export function inTurn<C extends ToolCallRequest>(ctx: C): ctx is C & { turnId: string; callId: string } {
  return ctx.inbound !== undefined && ctx.turnId !== undefined && ctx.callId !== undefined;
}

/** 用时：不到 1 秒、N 秒、M 分 S 秒、H 小时 M 分 */
function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 1) return '不到 1 秒';
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

/** 给模型看的任务：时刻写成带日期的本地时间，不带参数与结果；最后一行与原因各最多 chars 字 */
export function viewOf(task: BackgroundTask, chars = Number.POSITIVE_INFINITY): Record<string, unknown> {
  const now = Date.now();
  return {
    taskId: task.id,
    tool: task.label,
    status: task.status,
    startedAt: formatTimeLabel(task.startedAt, now),
    ...(task.endedAt !== undefined ? { endedAt: formatTimeLabel(task.endedAt, now) } : {}),
    ...(task.lastLine !== undefined ? { lastLine: truncateChars(task.lastLine, chars, '…') } : {}),
    ...(task.lastOutputAt !== undefined ? { lastOutputAt: formatTimeLabel(task.lastOutputAt, now) } : {}),
    ...(task.reason !== undefined ? { reason: truncateChars(toSource(task.reason), chars, '…') } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
  };
}

/** 整份放不进单条结果的上限（resultMaxTokens）时，各段长文字各自最多给同样多的字（至少 least 个），取放得下的最多 */
export function fitting<T>(least: number, upTo: (chars: number) => T, ctx: ToolCallRequest): T {
  // 每一段都不长过整份，照整份的长度给就是全给
  const longest = JSON.stringify(upTo(Number.POSITIVE_INFINITY)).length;
  return largestFitting(least, longest, upTo, ctx.resultMaxTokens);
}

/** 一次调用的输出：内存里只留末尾 OUTPUT_LIMIT 字，记至今的总字数、最后一行与最后输出的时刻；要存的全文攒在 full 里 */
class OutputTail {
  /** 输出的末尾：超出两倍上限才整段收回，免得每次写都复制整块缓冲 */
  private kept = '';
  /** 还没收尾的那一行（末尾 LINE_SCAN 字） */
  private partial = '';
  /** 至今的输出总字数 */
  end = 0;
  full = new KeptText();
  lastLine?: string;
  lastAt?: number;

  get text(): string {
    return tailChars(this.kept, OUTPUT_LIMIT);
  }

  append(chunk: string, at: number): void {
    this.kept += chunk;
    if (this.kept.length > 2 * OUTPUT_LIMIT) this.kept = tailChars(this.kept, OUTPUT_LIMIT);
    this.end += chunk.length;
    this.full.append(chunk);
    this.lastAt = at;
    // 进度条用回车改写同一行：回车与换行都算行尾
    const lines = (this.partial + chunk).split(/[\r\n]/);
    this.partial = tailChars(lines.pop() ?? '', LINE_SCAN);
    const line = [...lines, this.partial]
      .map(segment => tailChars(segment, LINE_SCAN).trim())
      .filter(Boolean)
      .at(-1);
    if (line) this.lastLine = line;
  }

  /** 清空过历史：至今的去掉，全文另起一份从头数 */
  clear(): void {
    this.kept = '';
    this.full = new KeptText();
  }

  since(after: number): BackgroundTaskOutput {
    const text = this.text;
    const start = this.end - text.length;
    const from = Math.min(after, this.end);
    return { text: text.slice(Math.max(from - start, 0)), end: this.end, truncated: from < start };
  }
}

/** 可转后台的调用怎么等：前台最多等多少秒（已按上限收住），是否立即转后台 */
export interface Plan {
  waitSeconds: number;
  immediate: boolean;
}

/** 一次可转后台的调用：从占到位置到落定。转后台之后带上登记的任务 */
interface Call {
  readonly sessionId: string;
  /** 对话回合里的调用（{@link inTurn}）的 callId：只有它们占名额、能手动转后台，不在回合里的不会转后台 */
  readonly callId?: string;
  /** 工具的登记项：撤回登记时按它找到在跑的调用 */
  readonly owner: object;
  readonly plan: Plan;
  readonly controller: AbortController;
  readonly output: OutputTail;
  record?: TaskRecord;
  /** 被停止（stop、叫停会话名下的事）：落定时记为 stopped，不通知 */
  stopRequested?: boolean;
  /** 让出位置（落定，或占了位置却没执行）时兑现 */
  readonly released: Promise<void>;
  readonly markReleased: () => void;
  /** 手动要求转后台（moveToBackground）时兑现：在前台等着的不再等满让出时限 */
  readonly yieldRequested: Promise<void>;
  readonly requestYield: () => void;
}

/**
 * 结束通知带着的发起它的那一轮（结束通知开的那一轮与它同一类别、这一轮的人是它的名单，到那时现查，平台同它）与回复时引用
 * 哪条消息：发起它那次调用上下文的快照，会话取任务的。只在本次运行里有，不落盘：读回的任务不通知
 */
interface NoticeTarget {
  fromTurn: FromTurn;
  replyTo?: string;
}

interface TaskRecord {
  task: BackgroundTask;
  /** 本次运行里发起的才有；读回的只有存着的全文 */
  output?: OutputTail;
  /** 定好了过一会儿存一次全文 */
  saving?: boolean;
  /** 没有的不通知：由结束通知开的回合里转后台的，链只延续一层 */
  notice?: NoticeTarget;
  /** 在跑的才有 */
  call?: Call;
  /** 落定（结束或删除）时兑现 */
  ended: Promise<void>;
  markEnded: () => void;
}

/** 执行器执行一次可转后台的调用要的东西 */
interface RunSpec {
  /** 工具名，即任务的显示名 */
  tool: string;
  /** 模型给的参数（含执行器取出的两项），记进任务的 call */
  args: Record<string, unknown>;
  ctx: ToolCallRequest;
  /** 结局按它取退出码 */
  display?: ToolDisplay;
  /** 工具声明了 touches：处理函数交判定之前不转后台 */
  awaitsJudgment: boolean;
  /** 取用判定（ToolCallContext.approveFor），按交来的上下文经守卫判 */
  approve(ctx: ToolCallRequest, judgments: readonly Judgment[], reason?: string): Promise<Verdict>;
  /** 带上这次调用的中止信号、输出口与取用判定跑工具；不拒绝 */
  invoke(ctx: ToolCallContext): Promise<ToolExecutionResult>;
}

interface BackgroundTasksDeps {
  logger: Logger;
  /** 发 tool:output、background:changed 与结束通知 */
  events: Pick<Events, 'emit'>;
  /** 两项上限，每次用时现取：改了当场生效 */
  limits: () => BackgroundLimits;
  /** 本次激活的中止信号：本插件开始关时断开，此后不再接可转后台的调用 */
  signal: AbortSignal;
  /** 结束通知只有网关收：它不在时不发 */
  gateway: Pick<ServiceSelection<GatewayService>, 'present'>;
  /** 工具调用的全文存在这里：它不在时只有内存里的 */
  memory: Pick<ServiceSelection<MemoryService>, 'present' | 'use'>;
}

/** 一次调用的全文：输出在前，工具的结果接在后面 */
export interface CallText extends Head {
  /** 后台任务才有 */
  task?: BackgroundTask;
  /** 第 from 个字起至多 chars 个字 */
  read(from: number, chars: number): Promise<string>;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const optionalOf = <T>(value: unknown, type: 'string' | 'number'): T | undefined =>
  typeof value === type ? (value as T) : undefined;

/** 读回的一条：形状不对的没有 */
function parseStored(value: unknown): BackgroundTask | undefined {
  if (!isRecord(value)) return undefined;
  const { id, sessionId, kind, label, call, status, startedAt } = value;
  if (typeof id !== 'string' || typeof sessionId !== 'string' || kind !== 'tool-call' || typeof label !== 'string') {
    return undefined;
  }
  if (!STATUSES.has(status) || typeof startedAt !== 'number') return undefined;
  if (
    !isRecord(call) ||
    typeof call.tool !== 'string' ||
    !isRecord(call.args) ||
    typeof call.turnId !== 'string' ||
    typeof call.callId !== 'string'
  ) {
    return undefined;
  }
  const endedAt = optionalOf<number>(value.endedAt, 'number');
  const lastLine = optionalOf<string>(value.lastLine, 'string');
  const lastOutputAt = optionalOf<number>(value.lastOutputAt, 'number');
  const reason = asText(value.reason);
  const exitCode = Number.isInteger(value.exitCode) ? (value.exitCode as number) : undefined;
  return {
    id,
    sessionId,
    kind,
    label,
    call: { tool: call.tool, args: call.args, turnId: call.turnId, callId: call.callId },
    status: status as BackgroundTaskStatus,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(lastLine !== undefined ? { lastLine } : {}),
    ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

/** 结果里的 error 原文（不是字符串的写成 JSON）；结果不是 JSON 对象或没有 error 时没有 */
export function errorIn(content: string): string | undefined {
  try {
    const error: unknown = Reflect.get(JSON.parse(content) as object, 'error');
    if (error === undefined) return undefined;
    return typeof error === 'string' ? error : JSON.stringify(error);
  } catch {
    return undefined;
  }
}

/** 等 promise 落定，最多等 ms（不给时不限），中止信号到达即返回 */
export function within(promise: Promise<unknown>, ms: number | undefined, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = ms === undefined ? undefined : setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
    void promise.then(done);
  });
}

/**
 * 等调用落定，最多等 ms，wake 兑现时不再等；中止信号到达后不再计时、不认 wake、只等落定：被中止的调用不转后台
 */
function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal,
  wake: Promise<void>,
): Promise<{ value: T } | undefined> {
  return new Promise(resolve => {
    const stopTimer = () => clearTimeout(timer);
    const settle = (result: { value: T } | undefined) => {
      stopTimer();
      signal.removeEventListener('abort', stopTimer);
      resolve(result);
    };
    const timer = setTimeout(() => settle(undefined), ms);
    signal.addEventListener('abort', stopTimer, { once: true });
    if (signal.aborted) stopTimer();
    void promise.then(value => settle({ value }));
    void wake.then(() => {
      if (!signal.aborted) settle(undefined);
    });
  });
}

/**
 * 后台任务登记与可转后台调用的运行。执行器（ToolRegistry）经它占位置、跑调用、撤回；四个后台任务工具经它查、取输出、
 * 等待与停止；插件把会话名下的事、会话删除、停机、停用与存储接到它上面
 */
export class BackgroundTasks implements BackgroundTaskService {
  readonly limits: () => BackgroundLimits;
  private readonly logger: Logger;
  private readonly events: Pick<Events, 'emit'>;
  /** 本次激活的中止信号，同 {@link BackgroundTasksDeps.signal} */
  readonly signal: AbortSignal;
  private readonly gateway: Pick<ServiceSelection<GatewayService>, 'present'>;
  private readonly texts: FullTexts;
  private readonly records = new Map<string, TaskRecord>();
  /** 占着位置的可转后台调用：从过守卫之前到落定 */
  private readonly calls = new Set<Call>();
  /** 本次运行的标识：任务 id 带上它，与读回的旧 id 不撞号 */
  private readonly runTag = crypto.randomUUID().slice(0, 6);
  private counter = 0;
  /**
   * 登记的写盘：整份写入，只记字段，不记发起它的身份、输出与结果。读回成功之后才有；读不出来时本次运行只记在内存里，
   * 不覆盖原文件
   */
  private writes?: WriteChain;
  private restored = false;
  constructor(deps: BackgroundTasksDeps) {
    this.logger = deps.logger;
    this.events = deps.events;
    this.limits = deps.limits;
    this.signal = deps.signal;
    this.gateway = deps.gateway;
    this.texts = new FullTexts(deps.memory, deps.logger);
  }

  // ---- 服务 ----

  list(filter?: { sessionId?: string }): BackgroundTask[] {
    return [...this.records.values()]
      .filter(record => filter?.sessionId === undefined || record.task.sessionId === filter.sessionId)
      .map(record => ({ ...record.task }));
  }

  async output(id: string, after = 0): Promise<BackgroundTaskOutput | undefined> {
    const record = this.records.get(id);
    if (!record || record.output) return record?.output?.since(after);
    const { sessionId, call } = record.task;
    const head = await this.texts.head(sessionId, call.callId);
    if (!head) return { text: '', end: 0, truncated: true };
    const end = head.resultAt ?? head.total;
    const start = Math.max(head.start, end - OUTPUT_LIMIT);
    const from = Math.max(after, start);
    return { text: await this.texts.read(sessionId, call.callId, from, end - from), end, truncated: after < start };
  }

  async stop(id: string): Promise<BackgroundTask | undefined> {
    const record = this.records.get(id);
    if (!record) return undefined;
    const call = record.call;
    if (call) {
      call.stopRequested = true;
      call.controller.abort();
      await within(record.ended, STOP_GRACE_MS);
    }
    return { ...record.task };
  }

  moveToBackground(sessionId: string, callId?: string): number {
    const moving = [...this.calls].filter(
      call =>
        call.sessionId === sessionId &&
        call.callId !== undefined &&
        (callId === undefined || call.callId === callId) &&
        !call.record &&
        !call.controller.signal.aborted,
    );
    for (const call of moving) call.requestYield();
    return moving.length;
  }

  // ---- 后台任务工具 ----

  /** 工具调用的全文此刻留得下：没有后台任务时 background_output 也有东西可取 */
  get keepsTexts(): boolean {
    return this.texts.available;
  }

  /** 本会话里一次调用的全文，id 是后台任务的 id 或那次调用的 callId；没有留下的没有 */
  async fullText(sessionId: string, id: string): Promise<CallText | undefined> {
    const record = [...this.records.values()].find(
      ({ task }) => task.sessionId === sessionId && (task.id === id || task.call.callId === id),
    );
    const callId = record?.task.call.callId ?? id;
    const task = record && { ...record.task };
    try {
      if (!record || (await this.persist(record)) !== false) {
        const head = await this.texts.head(sessionId, callId);
        if (head) return { ...head, task, read: (from, chars) => this.texts.read(sessionId, callId, from, chars) };
      }
    } catch (err) {
      this.logger.warn(`会话 ${sessionId} 里一次工具调用存着的全文读不出来:`, err);
    }
    if (!task) return undefined;
    // 存不了、读不出来时给内存里还有的：输出的末尾与结果
    const { total, resultAt } = record?.output?.full ?? { total: 0 };
    const text = `${record?.output?.text ?? ''}${task.result?.content ?? ''}`;
    const start = total - text.length;
    return { task, start, total, resultAt, read: async (from, chars) => text.slice(from - start).slice(0, chars) };
  }

  /** 任务的结果在全文里从第几个字起 */
  resultAt(id: string): number {
    return this.records.get(id)?.output?.full.resultAt ?? 0;
  }

  /** 等这些任务都落定，最多等 ms，中止信号到达即返回 */
  wait(ids: string[], ms: number, signal?: AbortSignal): Promise<void> {
    return within(Promise.all(ids.flatMap(id => this.records.get(id)?.ended ?? [])), ms, signal);
  }

  // ---- 执行器 ----

  /** 见 ToolService.keepResult */
  async keepResult(ctx: ToolCallRequest, result: string): Promise<string | undefined> {
    if (!inTurn(ctx)) return undefined;
    const text = new KeptText();
    text.resultAt = 0;
    text.append(result);
    return this.keep(ctx.sessionId, ctx.callId, text);
  }

  /** 不可转后台的调用的输出口：对话回合里的转成 tool:output */
  outputFor(ctx: ToolCallRequest): (text: string) => void {
    let sent = 0;
    return text => {
      this.stream(ctx, text, sent);
      sent += text.length;
    };
  }

  /**
   * 占一个位置。同一会话里对话回合中在跑的可转后台调用（前台与后台一起数，等审批的也算）满了时，回拒绝的结果（JSON），
   * 列出这个会话在跑的后台任务，不执行、不过守卫。不在回合里的调用不会转后台，不占名额、不受上限挡。
   * 本插件开始关（信号断开）之后一律回拒绝：服务已撤回，之前直接取到执行器对象的调用方仍调得进来，这时执行的调用会在半路被
   * 清理中止，或在清理之后跑起来、没人再管
   */
  admit(ctx: ToolCallRequest, owner: object, plan: Plan): Call | string {
    if (this.signal.aborted) return JSON.stringify({ error: STOPPING });
    const { maxPerSession } = this.limits();
    const counted = inTurn(ctx);
    const inSession = [...this.calls].filter(call => call.callId !== undefined && call.sessionId === ctx.sessionId);
    if (counted && inSession.length >= maxPerSession) {
      const error =
        `这个会话里已有 ${inSession.length} 个可转后台的工具调用在跑（上限 ${maxPerSession}，前台与后台一起数），` +
        '这次没有执行。先等它们返回、下一步再叫，或停掉一个后台任务';
      const running = this.list({ sessionId: ctx.sessionId }).filter(task => task.status === 'running');
      return JSON.stringify(fitting(0, chars => ({ error, running: running.map(task => viewOf(task, chars)) }), ctx));
    }
    let markReleased = () => {};
    const released = new Promise<void>(resolve => {
      markReleased = resolve;
    });
    let requestYield = () => {};
    const yieldRequested = new Promise<void>(resolve => {
      requestYield = resolve;
    });
    const call: Call = {
      sessionId: ctx.sessionId,
      ...(counted ? { callId: ctx.callId } : {}),
      owner,
      plan,
      controller: new AbortController(),
      output: new OutputTail(),
      released,
      markReleased,
      yieldRequested,
      requestYield,
    };
    this.calls.add(call);
    return call;
  }

  /** 让出位置：调用落定，或占了位置却没执行（守卫拒绝、回合已中止） */
  release(call: Call): void {
    this.calls.delete(call);
    call.markReleased();
  }

  /**
   * 执行一次占到位置、过了守卫（声明了 touches 的在处理函数交判定时过）的可转后台调用。让出时限从这里算起，前台时回合中止一并
   * 中止它。到时没结束、要求立即转后台或手动要求转（moveToBackground，在这之前要求的到这里当场转）：对话回合里的调用登记成后台
   * 任务、摘掉与回合的联动，先回给模型任务 id 与已有输出的末尾；不在对话回合里的（没有可通知的对话）中止并回报已有输出。声明了
   * touches 的，处理函数交判定、守卫回来之前（守卫可能在等人批，等待随这次调用中止撤销）不转后台，要求立即转的与手动要求转的
   * 也一样，让出时限从判定过了算起；没交判定就结束的与判定没过的，在前台等处理函数回。这一轮
   * 在这之前已经停下的不调处理函数，回的话同守卫的：声明了 touches 的这时还没过守卫
   */
  async run(call: Call, spec: RunSpec): Promise<ToolExecutionResult> {
    const { ctx } = spec;
    if (ctx.signal?.aborted) {
      this.release(call);
      return this.yielded(call, ctx, { error: TURN_STOPPED });
    }
    const { signal } = call.controller;
    const onTurnAbort = () => call.controller.abort(ctx.signal?.reason);
    ctx.signal?.addEventListener('abort', onTurnAbort, { once: true });
    const unlink = () => ctx.signal?.removeEventListener('abort', onTurnAbort);
    const startedAt = Date.now();
    const { waitSeconds, immediate } = call.plan;
    const own = { ...ctx, signal };
    /** 处理函数交的判定过没过（守卫抛错算没过） */
    let judged: (passed: Promise<boolean>) => void = () => {};
    const judgment = new Promise<boolean>(resolve => {
      judged = resolve;
    });
    const { callId } = call;
    const settled = spec.invoke({
      ...own,
      output: text => this.write(call, ctx, text),
      ...(callId !== undefined && { keep: () => this.keep(ctx.sessionId, callId, call.output.full) }),
      approveFor: (judgments, reason) => {
        const verdict = spec.approve(own, judgments, reason);
        judged(
          verdict.then(
            ({ ok }) => ok,
            () => false,
          ),
        );
        return verdict;
      },
    });
    void settled.then(() => this.release(call));
    if (spec.awaitsJudgment && !(await Promise.race([judgment, settled.then(() => false)]))) {
      unlink();
      return settled;
    }
    if (!immediate) {
      const finished = await settleWithin(settled, waitSeconds * 1000, signal, call.yieldRequested);
      if (finished) {
        unlink();
        return finished.value;
      }
    }
    unlink();
    if (!inTurn(ctx)) {
      call.controller.abort();
      await within(settled, STOP_GRACE_MS);
      return this.yielded(call, ctx, {
        error: `${waitSeconds} 秒内没有结束，已中止；要多等就给 waitSeconds`,
      });
    }
    const record = this.register(call, spec, { turnId: ctx.turnId, callId: ctx.callId, startedAt });
    void settled.then(result => this.finish(record, result, spec.display));
    return this.yielded(call, ctx, {
      taskId: record.task.id,
      status: 'running',
      message: record.notice
        ? '已转到后台，结束时会通知你；不必等它，可以先回复。'
        : '已转到后台。这一轮由后台任务的结束通知开启，它结束时不再通知；用 background_wait 等它或用 background_output 查看。',
    });
  }

  /** 工具撤回登记（所属插件停用）：这个登记在跑的调用一并中止，后台的落成 interrupted */
  withdraw(owner: object, name: string): void {
    this.abortWhere(call => call.owner === owner, t('withdrawn', { name }));
  }

  // ---- 插件接线 ----

  /**
   * 读回插件数据里的登记：还在跑的落成 interrupted（重启时还在跑），每个会话留最近的结束的，与读回之前发起的任务并存，之后状态
   * 变了就写。文件不存在按没有记录起步；内容读不懂告警后同样起步，下次写盘时覆盖；读不出来（权限、存储不可用）告警，
   * 本次运行只记在内存里，不覆盖它。只读回一次；存储走开又回来时整份补写
   */
  async restore(storage: Pick<PluginDirStorage, 'readFile' | 'writeFile' | 'uri'>): Promise<void> {
    if (this.restored) return this.writes?.request();
    this.restored = true;
    const where = storage.uri(STORE);
    let text: string | undefined;
    try {
      text = String(await storage.readFile(STORE, 'utf8'));
    } catch (err) {
      if (!isStorageNotFound(err)) {
        this.logger.warn(`后台任务登记 ${where} 读不出来，本次运行只记在内存里，不覆盖它:`, err);
        return;
      }
    }
    this.writes = createWriteChain({
      write: () => {
        const tasks = [...this.records.values()].map(({ task: { result: _result, ...fields } }) => fields);
        return storage.writeFile(STORE, JSON.stringify({ tasks }));
      },
      onError: err => this.logger.warn(`后台任务登记写入 ${where} 失败，下次状态变了再写:`, err),
    });
    if (text !== undefined) this.adopt(text, where);
    this.writes.request();
  }

  /** 这些会话里在跑的后台任务个数 */
  runningIn(sessionIds: readonly string[]): number {
    const ids = new Set(sessionIds);
    return [...this.records.values()].filter(({ task }) => task.status === 'running' && ids.has(task.sessionId)).length;
  }

  /**
   * 叫停这些会话名下的事（删会话时）：中止它们占着的调用（前台与后台，等审批的也算），后台的落成 stopped、不通知，等这些调用
   * 全部让出位置才兑现。不设宽限：不响应中止的工具会让它一直等到工具返回
   */
  async stopSessions(sessionIds: readonly string[]): Promise<void> {
    const ids = new Set(sessionIds);
    const stopping = [...this.calls].filter(call => ids.has(call.sessionId));
    for (const call of stopping) {
      call.stopRequested = true;
      call.controller.abort();
    }
    await Promise.all(stopping.map(call => call.released));
  }

  /** 会话删除：删掉它的登记，不通知（在跑的在这之前已叫停，见 stopSessions） */
  deleteSession(sessionId: string): void {
    const records = [...this.records.values()].filter(record => record.task.sessionId === sessionId);
    if (records.length === 0) return;
    for (const record of records) this.remove(record);
    this.logger.info(`会话 ${sessionId} 已删除，删掉它的 ${records.length} 个后台任务`);
    this.writes?.request();
  }

  /** 去掉留下的全文（清空消息历史时），给 sessionId 时只去掉这个会话的：登记留着，在跑的从此刻起另记一份 */
  forget(sessionId?: string): Promise<void> {
    for (const { task, output } of this.records.values()) {
      if (sessionId !== undefined && task.sessionId !== sessionId) continue;
      output?.clear();
      task.result = undefined;
    }
    return this.texts.remove(sessionId);
  }

  /** 本插件关闭（清理）：在跑的调用一并中止，后台的落成 interrupted，没存的全文存下，等写盘落定 */
  async close(): Promise<void> {
    this.abortWhere(() => true, t('closed'));
    for (const record of this.records.values()) void this.persist(record);
    await Promise.all([this.texts.close(), this.writes?.flushed()]);
  }

  // ---- 内部 ----

  /** 存下一个后台任务还没存的，交回存下没有；读回的没有要存的 */
  private async persist({ task, output }: TaskRecord): Promise<boolean | undefined> {
    return output && this.texts.save(task.sessionId, task.call.callId, output.full);
  }

  /** 有新输出时过一会儿存一次 */
  private saveSoon(record: TaskRecord): void {
    if (record.saving) return;
    record.saving = true;
    setTimeout(() => {
      record.saving = false;
      if (this.records.get(record.task.id) === record) void this.persist(record);
    }, SAVE_INTERVAL_MS);
  }

  /** ToolCallContext.keep 与 keepResult：存下至今的，交回写给模型的一句怎么取；没存下的没有 */
  private async keep(sessionId: string, callId: string, text: KeptText): Promise<string | undefined> {
    if (!(await this.texts.save(sessionId, callId, text))) return undefined;
    return (
      `全文 ${text.saved} 字，用 background_output 取：taskId 填 ${callId}，` +
      'after 填从第几个字之后取（负数从末尾往回数）；找字写 find'
    );
  }

  /**
   * 推给界面：对话回合里的调用转成 tool:output。sent 是这次调用此前写过的字数，推出的总量不超过 OUTPUT_LIMIT：
   * 界面按条目累加输出，前台最多要等 maxWaitSeconds，持续大量输出的命令不能把它撑满
   */
  private stream(ctx: ToolCallRequest, text: string, sent: number): void {
    const room = OUTPUT_LIMIT - sent;
    if (room <= 0 || !inTurn(ctx)) return;
    const chunk = truncateChars(text, room);
    const { sessionId, turnId, callId } = ctx;
    if (chunk) void this.events.emit('tool:output', { sessionId, turnId, callId, text: chunk });
  }

  /**
   * 可转后台的调用写输出：进缓冲；在前台时转成 tool:output，转后台之后更新任务的最后一行（被打断的收尾时写的也算）。处理函数返回
   * （让出位置）之后写的不收：命令自己放到后台的子进程还占着管道时写得进来，结束的任务的输出不再变，位置才靠得住
   */
  private write(call: Call, ctx: ToolCallRequest, text: string): void {
    if (!text || !this.calls.has(call)) return;
    const sent = call.output.end;
    call.output.append(text, Date.now());
    const record = call.record;
    if (!record) {
      this.stream(ctx, text, sent);
      return;
    }
    if (this.records.get(record.task.id) !== record) return;
    record.task.lastLine = call.output.lastLine;
    record.task.lastOutputAt = call.output.lastAt;
    this.saveSoon(record);
    this.changed(record);
  }

  /** 让出或中止时回的话，带上已有输出的末尾：最多 YIELD_TAIL 字，放不进单条结果的上限时更少 */
  private yielded(call: Call, ctx: ToolCallRequest, fields: Record<string, unknown>): ToolExecutionResult {
    const { text } = call.output;
    const upTo = (chars: number) => {
      const output = tailChars(text, chars);
      return JSON.stringify({ ...fields, ...(output ? { output } : {}) });
    };
    return { content: largestFitting(0, YIELD_TAIL, upTo, ctx.resultMaxTokens) };
  }

  private register(call: Call, spec: RunSpec, at: { turnId: string; callId: string; startedAt: number }): TaskRecord {
    const { ctx } = spec;
    let markEnded = () => {};
    const ended = new Promise<void>(resolve => {
      markEnded = resolve;
    });
    const chained = ctx.inbound?.source?.startsWith(NOTICE_SOURCE_PREFIX) === true;
    const { lastLine, lastAt } = call.output;
    const record: TaskRecord = {
      task: {
        id: `bg_${this.runTag}_${++this.counter}`,
        sessionId: ctx.sessionId,
        kind: 'tool-call',
        label: spec.tool,
        call: { tool: spec.tool, args: spec.args, turnId: at.turnId, callId: at.callId },
        status: 'running',
        startedAt: at.startedAt,
        ...(lastLine !== undefined ? { lastLine } : {}),
        ...(lastAt !== undefined ? { lastOutputAt: lastAt } : {}),
      },
      output: call.output,
      // 发起它的那一轮就是这次调用所在那一轮：平台、发言者、这一轮的人、来源，以及那一轮自己的 fromTurn
      ...(chained
        ? {}
        : {
            notice: {
              fromTurn: {
                platform: ctx.platform ?? 'unknown',
                userId: ctx.userId,
                people: ctx.people,
                source: ctx.inbound?.source,
                fromTurn: ctx.inbound?.fromTurn,
              },
              ...(ctx.inbound?.messageId !== undefined ? { replyTo: ctx.inbound.messageId } : {}),
            },
          }),
      call,
      ended,
      markEnded,
    };
    call.record = record;
    this.records.set(record.task.id, record);
    void this.persist(record);
    this.logger.debug(`工具 ${spec.tool} 的调用转到后台: ${record.task.id}`);
    this.changed(record);
    this.writes?.request();
    return record;
  }

  /**
   * 后台任务的调用落定：按结局落成 completed、failed 或 stopped，记下结果与命令的退出码；失败的原因只取结果里的 error。
   * 正常结束（含失败）的通知发起它的会话
   */
  private finish(record: TaskRecord, result: ToolExecutionResult, display: ToolDisplay | undefined): void {
    const call = record.call;
    // 已经落成 interrupted（撤回、停用）或随会话删掉的不再改
    if (!call || this.records.get(record.task.id) !== record) return;
    const { full } = call.output;
    full.resultAt = full.total;
    full.append(result.content);
    void this.persist(record);
    const exitCode = exitCodeOf(display, result.content);
    const ending = { result, ...(exitCode !== undefined ? { exitCode } : {}) };
    if (call.stopRequested) {
      this.land(record, 'stopped', ending);
      return;
    }
    const status = toolFailed(result.content, exitCode) ? 'failed' : 'completed';
    const error = status === 'failed' ? errorIn(result.content) : undefined;
    const reason = error === undefined ? undefined : truncateChars(error, REASON_MAX, '…');
    this.land(record, status, { ...ending, ...(reason !== undefined ? { reason } : {}) });
    if (record.notice) this.notify(record, status, record.notice);
  }

  private land(
    record: TaskRecord,
    status: BackgroundTaskStatus,
    fields: Pick<BackgroundTask, 'reason' | 'result' | 'exitCode'>,
  ): void {
    Object.assign(record.task, { status, endedAt: Date.now(), ...fields });
    record.call = undefined;
    record.markEnded();
    this.changed(record);
    this.prune(record.task.sessionId);
    this.writes?.request();
  }

  /** 中止匹配的调用，后台的落成 interrupted；原因随登记落盘，参数截短 */
  private abortWhere(match: (call: Call) => boolean, why: TextRef): void {
    const reason = truncateParams(why, REASON_MAX);
    for (const call of this.calls) {
      if (!match(call)) continue;
      call.controller.abort();
      if (call.record?.call === call) this.land(call.record, 'interrupted', { reason });
    }
  }

  private remove(record: TaskRecord): void {
    this.records.delete(record.task.id);
    record.markEnded();
    void this.events.emit('background:changed', { removed: record.task.id, sessionId: record.task.sessionId });
  }

  /** 每个会话留在跑的与最近 MAX_ENDED_PER_SESSION 条结束的；挤掉的没有 id 取得到了，全文一并删 */
  private prune(sessionId: string): void {
    const ended = [...this.records.values()].filter(
      record => record.task.sessionId === sessionId && record.task.status !== 'running',
    );
    if (ended.length <= MAX_ENDED_PER_SESSION) return;
    ended.sort((a, b) => (a.task.endedAt ?? a.task.startedAt) - (b.task.endedAt ?? b.task.startedAt));
    for (const record of ended.slice(0, ended.length - MAX_ENDED_PER_SESSION)) {
      this.remove(record);
      this.texts.remove(sessionId, record.task.call.callId).catch(err => {
        this.logger.warn(`后台任务 ${record.task.id} 的全文没删掉，清空会话历史时再删:`, err);
      });
    }
  }

  private changed(record: TaskRecord): void {
    void this.events.emit('background:changed', { task: { ...record.task } });
  }

  /**
   * 结束通知只放宿主取得的事实：任务 id、工具名、结局与退出码、用时，正文写给模型，同样的事实另给界面，给人看的那句另写
   * （不带给模型的用法提示）。参数由模型写出（可能受过注入），输出与结果受外部内容左右，都不进通知（通知以 system 呈现且
   * 会归档）；它们由模型用 background_output 取，以 tool 角色进上下文。只有正常结束（completed、failed）的通知。网关不在时
   * 通知没人收：不发，日志写明没送到
   */
  private notify({ task }: TaskRecord, status: BackgroundTaskNoticeFacts['status'], target: NoticeTarget): void {
    if (!this.gateway.present) {
      this.logger.warn(`后台任务 ${task.id} 已结束，网关不在，结束通知没送到会话 ${task.sessionId}`);
      return;
    }
    const durationMs = (task.endedAt ?? task.startedAt) - task.startedAt;
    const { exitCode } = task;
    const failedExit = status === 'failed' && exitCode !== undefined && exitCode !== 0;
    const ending = status === 'completed' ? '已完成' : failedExit ? `失败：退出码 ${exitCode}` : '失败';
    const said = { id: task.id, tool: task.label, ms: durationMs };
    const text =
      status === 'completed'
        ? t('noticeCompleted', said)
        : failedExit
          ? t('noticeFailedExit', { ...said, code: exitCode })
          : t('noticeFailed', said);
    const facts: BackgroundTaskNoticeFacts = {
      tool: task.label,
      status,
      durationMs,
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
    const message: IncomingMessage = {
      content: `后台任务 ${task.id}（${task.label}）${ending}，用时 ${formatDuration(durationMs)}。结果与输出用 background_output 查看。`,
      sessionId: task.sessionId,
      platform: target.fromTurn.platform,
      source: `${NOTICE_SOURCE_PREFIX}${task.id}`,
      fromTurn: target.fromTurn,
      hostNotice: {
        kind: BACKGROUND_TASK_NOTICE,
        id: task.id,
        ...(target.replyTo !== undefined ? { replyTo: target.replyTo } : {}),
        facts,
        text,
      },
    };
    this.logger.info(`后台任务 ${task.id} 已结束，结束通知注入会话 ${task.sessionId}`);
    this.events.emit('inbound:message', message).catch(err => {
      this.logger.warn(
        `后台任务 ${task.id} 的结束通知注入失败，不重试: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /** 并进读回的登记：读回之前发起的任务照留，id 相同的以内存为准 */
  private adopt(text: string, where: string): void {
    let entries: unknown[];
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) throw new Error('顶层不是 { tasks: [...] }');
      entries = parsed.tasks;
    } catch (err) {
      this.logger.warn(`后台任务登记 ${where} 读不懂，按没有记录起步，下次写盘时覆盖:`, err);
      return;
    }
    let dropped = 0;
    const sessions = new Set<string>();
    for (const entry of entries) {
      const task = parseStored(entry);
      if (!task || this.records.has(task.id)) {
        dropped++;
        continue;
      }
      if (task.status === 'running') {
        Object.assign(task, {
          status: 'interrupted',
          reason: t('restarted'),
          endedAt: Date.now(),
        });
      }
      const record: TaskRecord = { task, ended: Promise.resolve(), markEnded: () => {} };
      this.records.set(task.id, record);
      sessions.add(task.sessionId);
      this.changed(record);
    }
    if (dropped > 0) this.logger.warn(`后台任务登记 ${where} 里有 ${dropped} 条读不懂，已丢掉`);
    for (const sessionId of sessions) this.prune(sessionId);
  }
}
