// ============================================================
// 工作流：定义（内容目录 workflows/）、触发器、按 deps 分层执行、运行历史（私有目录）、工作流页与 workflow 分组的工具。碰会话的
// 节点经 Nodes 做：每个工作流一个锚会话（根会话），agent 节点没写 sessionId 时在它下面建节点子代理，tool 节点在它里面调工具；写了
// sessionId 的 agent 节点与 send-message 节点送进已有会话，运行身份要够 session_send 的门槛
// ============================================================

import type { TurnPeople } from '@aalis/api-authority';
import { exitCodeOf, type ToolCallContext, toolFailed } from '@aalis/api-tools';
import { type BoundWebui, markdownCode } from '@aalis/api-webui';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import { formatTimeLabel, identityKey, parseTime } from '@aalis/schema-message';
import { validateIntervalSeconds } from '@aalis/util-cron';
import { parse, stringify } from 'yaml';
import type { Caps } from '../index.js';
import { CANCELLED, type Nodes } from '../subagents.js';
import { t } from '../texts.js';
import { GENERAL, validName } from '../types.js';
import { INTERRUPTED, initialNodes, type NodeRunner, runDag, validateGraph } from './engine.js';
import { type LoadedDef, newFileOf, normalizeDef, WorkflowLoader } from './loader.js';
import { RunStore } from './persistence.js';
import { isObject, type TriggerSpec, type WorkflowRun } from './spec.js';
import { BLOCKED_EVENT_TRIGGERS, TriggerManager } from './triggers.js';

// ─── 工具函数（工作流页与工具共用） ───

function parseDefinition(yaml: string) {
  let raw: unknown;
  try {
    raw = parse(yaml);
  } catch (err) {
    return { error: textOf(err) };
  }
  return { def: normalizeDef(raw) };
}

// 定义文件的触发器字段未经类型收窄，错误说明与页面摘要都只展示标量。
const triggerValue = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? value : '?');

function triggerSummary(trigger: TriggerSpec): string | TextRef {
  const { type } = trigger;
  switch (type) {
    case 'cron':
      return `cron ${triggerValue(trigger.expr ?? '')}`.trim();
    case 'interval':
      return t('everySeconds', { seconds: triggerValue(trigger.seconds) });
    case 'once':
      return t('onceAt', { at: triggerValue(trigger.runAt) });
    case 'event':
      return `event:${triggerValue(trigger.event)}`;
    case 'manual':
      return t('manual');
    default:
      return type;
  }
}

/** 定义表里的定义者：每人写平台:用户 ID，空名单写「匿名」 */
const peopleText = (people: TurnPeople) =>
  people.length > 0
    ? t('people', { people: people.map(who => identityKey(who.platform, who.userId)) })
    : t('anonymous');

/** 用时的写法：字典的 {ms, duration}（到秒，按读者的语言）；没有用时写「—」 */
function fmtDuration(ms: number | undefined): string | TextRef {
  return ms === undefined || ms < 0 ? '—' : t('elapsed', { ms });
}

/** 运行的用时（ms）：在跑的算到现在；进程退出时被打断的不知道停在何时，没有用时 */
function elapsed(run: WorkflowRun): number | undefined {
  const end = run.status === 'running' ? Date.now() : run.finishedAt;
  return end === undefined ? undefined : end - run.startedAt;
}

/**
 * once 记录读不出时本次运行不安排 once：定义或启用一个 once 的回执据此如实说明（AI 工具与工作流页同一口径，工具取原文）。
 * manualRun 是各自那一面手动执行的说法；不持久化的定义重启后就没了，「重启恢复」只对写了文件的定义成立。
 */
function onceSkippedNote(
  def: LoadedDef,
  persist: boolean,
  onceLedgerReadable: boolean,
  manualRun: string | TextRef,
): TextRef | undefined {
  if (def.trigger.type !== 'once' || def.enabled === false || onceLedgerReadable) return undefined;
  return t(persist ? 'onceSkippedPersisted' : 'onceSkipped', { manualRun });
}

/** 工作流页的回执：once 记录读不出时接上附注 */
const withNote = (receipt: TextRef, note: TextRef | undefined) => (note ? textClauses([receipt, note]) : receipt);

const STATUS: Record<WorkflowRun['status'], { text: TextRef; state?: 'error' | 'running' | 'inactive' }> = {
  running: { text: t('statusRunning'), state: 'running' },
  success: { text: t('statusSuccess') },
  failed: { text: t('statusFailed'), state: 'error' },
  cancelled: { text: t('statusCancelled'), state: 'inactive' },
  interrupted: { text: t('statusInterrupted'), state: 'inactive' },
};

/** 本插件的两个入口（AI 工具、工作流页）经它操作工作流：它们认证得出调用者，定义时记下定义者 */
interface Workflows {
  list(): LoadedDef[];
  get(id: string): LoadedDef;
  /** 定义或覆盖，定义者换成 definer（覆盖即换成覆盖者，空名单即匿名） */
  define(def: LoadedDef, persist: boolean, definer: TurnPeople, callCtx?: ToolCallContext): Promise<void>;
  /**
   * 启用或停用，持久化方式沿用原来的；交回改后的定义与这次写没写文件。写了文件的只改文件里 enabled 一项，定义换成文件此刻的，
   * 文件用不了时抛错、什么都不改；定义者沿用原来的，文件在磁盘上改过的没有定义者
   */
  setEnabled(id: string, enabled: boolean): Promise<{ def: LoadedDef; persist: boolean }>;
  /** 现在的定义者，空名单即匿名 */
  definedBy(id: string): TurnPeople;
  /** 触发器写错的原因（启用的定义据此拒收，工作流页据此标出触发源不可用）；写对的为 null */
  triggerError(trigger: TriggerSpec): string | TextRef | null;
  /** 删掉已载入的定义连同它的锚会话；不存在回 false */
  remove(id: string, callCtx?: ToolCallContext): Promise<boolean>;
  /** 手动运行一次。定义的 once 还没触发过的，这次算它触发过，记录写进运行历史文件之后才运行，到点不再触发 */
  run(
    id: string,
    vars: Record<string, unknown>,
    source: string,
    caller: { people: TurnPeople; sessionId?: string },
  ): Promise<WorkflowRun>;
  /** 发出取消；运行已结束回 false */
  cancel(runId: string): boolean;
  runs(workflowId?: string): WorkflowRun[];
  onceLedgerReadable(): boolean;
}

/**
 * 读定义与运行历史、挂触发器、登记工作流页与工具。返回 cancelRuns（取消一个工作流在飞的各次运行）与 overBudget（一次运行的节点
 * 子代理用完预算时调，运行按取消收尾、原因写用完预算）
 */
export async function registerWorkflows(caps: Caps, maxRuns: number, nodes: Nodes) {
  const { events, lifecycle, webui } = caps;
  const storage = caps.storage.use;
  const logger = caps.logger.use.child('workflow');

  // 先读运行历史：载入定义时按里面的定义者记录认定义者
  const runStore = new RunStore(storage.own, maxRuns, logger, webui.use);
  await runStore.init();
  const loader = new WorkflowLoader(storage.content, logger, webui.use);
  const scanned = await loader.loadAll((id, sha256) => runStore.definerOf(id, sha256));

  /** 在飞 run 的取消开关，按 runId */
  const aborts = new Map<string, AbortController>();
  /** 取消一个工作流在飞的各次运行 */
  const cancelRuns = (workflowId: string) => {
    for (const run of runStore.list(workflowId)) aborts.get(run.runId)?.abort();
  };
  // 本插件开始关（含应用停止）的那一刻就打断在飞的运行：不再调度新节点，阻塞中的 wait、agent 节点立即结束、它们开的一轮停下。
  // 停机时工具在同一拍撤回登记，留到清理时才中止的话，tool 节点会先因工具撤回记成失败
  lifecycle.use.signal.addEventListener(
    'abort',
    () => {
      for (const abort of aborts.values()) abort.abort(INTERRUPTED);
    },
    { once: true },
  );
  /** 拆卸等在跑的工作流和定义文件的保存、删除全部落定 */
  const running = new Set<Promise<unknown>>();
  /** 节点子代理用完预算的运行 */
  const spent = new Set<string>();

  const triggers = new TriggerManager(
    { cronEngine: caps.cronEngine, events: events.use, logger, signal: lifecycle.use.signal, triggerError },
    (workflowId, source, payload, recorded) => {
      // 定时与事件触发以定义者作调用者；异步触发，不阻塞触发源；event 触发的 payload（{args}）作为 vars 注入
      track(execute(workflowId, payload ?? {}, source, { people: loader.definedBy(workflowId) }, [], recorded)).catch(
        err => {
          logger.error(`触发执行 workflow=${workflowId} source=${source} 失败: ${toSource(textOf(err))}`);
        },
      );
    },
    runStore, // once 的 firedAt 与运行历史同一份持久化
  );
  const loaded = loader.list();
  // 仅在扫描完整时清理已删除定义的记录与锚会话，避免误删 once 记录导致过期任务重放。
  if (scanned) {
    const known = new Set(loaded.map(d => d.id));
    runStore.prune(known);
    await nodes.dropAnchors(id => known.has(id));
  }
  for (const def of loaded) triggers.register(def);

  function track<T>(pending: Promise<T>): Promise<T> {
    running.add(pending);
    const settle = () => running.delete(pending);
    pending.then(settle, settle);
    return pending;
  }

  /**
   * 运行身份（一份名单）：调用者名单是 owner（每个人都是 owner 的账号）时取定义者（空名单即匿名），否则取调用者。两者都是
   * owner 才按 owner 跑，有一方不是 owner 就由那一方定：owner 调用别人定义或覆盖过的工作流按那些人此刻的等级执行，免确认也只对
   * owner 生效，借别人的工作流提不了权
   */
  function runIdentity(invoker: TurnPeople, definer: TurnPeople): TurnPeople {
    if (caps.authority.present) return caps.authority.use.meetsLevel(invoker, 'owner') ? definer : invoker;
    // 权限服务不在（停用或重载的窗口）时判不出谁是 owner：两份名单逐项相同才按它，否则匿名
    const same =
      invoker.length === definer.length &&
      invoker.every((who, i) => who.platform === definer[i].platform && who.userId === definer[i].userId);
    return same ? invoker : [];
  }

  /**
   * 节点的执行：发件方一律是工作流的锚会话，名单是运行身份，不在入站回合里。callerSession 是发起这次运行的会话（经 workflow_run 调用
   * 时有），它所在的一轮在等这次运行，指向它的 agent 节点立即失败
   */
  function runnerOf(
    def: LoadedDef,
    runId: string,
    people: TurnPeople,
    signal: AbortSignal,
    path: string[],
    callerSession?: string,
  ): NodeRunner {
    const from = async () => {
      const sessionId = await nodes.anchor(def.id, def.name);
      if (signal.aborted) throw new TextError(t('cancelled'));
      return { sessionId, people };
    };
    /**
     * 送进已有会话之前：运行身份要够 session_send 的门槛（owner 改过的按改过的）。不问确认：节点是自主的一轮，出不了卡，工作流的定义
     * 与这次启动已经过 owner 确认；运行不在任何会话里，别的会话按范围外算，门槛就是它的普通门槛
     */
    const mayDrive = (sessionId: string) => {
      if (!caps.authority.present) throw new TextError(t('driveNoAuthority', { session: sessionId }));
      const refused = caps.authority.use.authorize(people, {
        capability: 'tool:session_send',
        level: 'owner',
        toolGroups: ['subagent'],
      });
      if (refused) throw new TextError(t('driveRefused', { session: sessionId, reason: refused }));
    };
    return {
      async tool(node, args) {
        if (!caps.tools.present) throw new TextError(t('noTools'));
        const { sessionId } = await from();
        // 节点产出是文本：工具交给主模型看的图（images）没有消费者，只取 content
        const tools = caps.tools.use;
        const display = tools.getAll().find(entry => entry.exposed === node.tool || entry.alias === node.tool)?.display;
        const { content } = await nodes.toolScope.run({ sessionId, path }, () =>
          tools.execute(node.tool, args, { sessionId, people, signal }),
        );
        if (toolFailed(content, exitCodeOf(display, content))) throw new Error(content);
        return content;
      },
      async send(sessionId, content) {
        mayDrive(sessionId);
        const delivery = nodes.send(await from(), sessionId, content, false);
        if (typeof delivery === 'string') throw new Error(delivery);
        return `sent to ${sessionId} (${content.length} chars)`;
      },
      async agent(node, { instruction, sessionId, timeoutMs, delivered }) {
        if (sessionId !== undefined) {
          if (sessionId === callerSession) throw new TextError(t('agentCallerSession', { session: sessionId }));
          mayDrive(sessionId);
        }
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), timeoutMs);
        const deadline = AbortSignal.any([signal, timeout.signal]);
        try {
          // 建档和写设置也在节点的期限内。底层操作落定后由创建方收回未派发的子会话。
          const delivery = await Promise.race([
            from().then(caller => {
              if (deadline.aborted) return CANCELLED;
              return sessionId === undefined
                ? nodes.createSubagent(
                    caller,
                    {
                      task: instruction,
                      typeName: node.subagent ?? GENERAL,
                      prefix: node.id,
                      run: runId,
                      workflowPath: path,
                    },
                    deadline,
                  )
                : nodes.send(caller, sessionId, instruction, true);
            }),
            new Promise<string>(resolve => {
              deadline.addEventListener('abort', () => resolve(CANCELLED), { once: true });
            }),
          ]);
          if (typeof delivery === 'string') {
            if (signal.aborted) throw new TextError(t('cancelled'));
            if (timeout.signal.aborted)
              throw new TextError(t('queueTimeout', { id: node.id, seconds: timeoutMs / 1000 }));
            throw new Error(delivery);
          }
          delivered(delivery.to);
          const result = await nodes.settle(delivery, deadline);
          const session = delivery.to;
          if (!result) {
            throw new TextError(
              signal.aborted ? t('cancelled') : t('agentTimeout', { seconds: timeoutMs / 1000, session }),
            );
          }
          if (result.outcome === 'none') throw new TextError(t('agentNoTurn', { session }));
          // 做完了的只有回复了与没回复的两种：别的结局（出错、被停下、被打断）都是没做完
          if (result.outcome !== 'replied' && result.outcome !== 'silent') {
            throw new TextError(t('agentNotCompleted', { outcome: result.outcome, session }));
          }
          return result.reply ?? '';
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /**
   * recorded 是 once 这次触发的记录写没写进运行历史文件：等它写成才运行，写不成的不运行（否则下次激活按从未触发过再补触发一次）。
   * 等记录期间本插件开始关的，运行照常记下、当场收尾，与运行中被关停打断的一样
   */
  async function execute(
    workflowId: string,
    extraVars: Record<string, unknown>,
    triggerSource: string,
    caller: { people: TurnPeople; sessionId?: string },
    ancestors: string[] = [],
    recorded?: Promise<boolean>,
  ): Promise<WorkflowRun> {
    if (recorded && !(await recorded)) throw new TextError(t('onceNotRecorded', { id: workflowId }));
    const def = loader.get(workflowId);
    if (!def) throw new TextError(t('runMissing', { id: workflowId }));
    if (def.enabled === false) throw new TextError(t('runDisabled', { id: workflowId }));
    const people = runIdentity(caller.people, loader.definedBy(workflowId));

    const runId = `${workflowId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const vars = { ...def.vars, ...extraVars };
    const abort = new AbortController();
    if (lifecycle.use.signal.aborted) abort.abort(INTERRUPTED);
    aborts.set(runId, abort);

    const run: WorkflowRun = {
      runId,
      workflowId,
      status: 'running',
      triggerSource,
      startedAt: Date.now(),
      vars,
      nodes: initialNodes(def),
    };
    runStore.add(run);
    page.invalidate();
    logger.info(`run=${runId} 启动 (trigger=${triggerSource})`);

    try {
      // 执行完毕就摘掉中止句柄，再记终态：之后的取消回 false，不对已经落定的运行回「已取消」
      const result = await runDag({
        def,
        runId,
        vars,
        runner: runnerOf(def, runId, people, abort.signal, [...ancestors, workflowId], caller.sessionId),
        logger,
        signal: abort.signal,
        nodes: run.nodes,
        onProgress: () => runStore.persist(),
      }).finally(() => aborts.delete(runId));
      run.status = result.status;
      run.nodes = result.nodes;
      run.error = spent.delete(runId) ? t('runOverBudget') : result.error;
      run.finishedAt = Date.now();
      runStore.persist();
      if (result.status === 'success') logger.info(`run=${runId} 完成 (${run.finishedAt - run.startedAt}ms)`);
      else logger.warn(`run=${runId} ${result.status}: ${toSource(run.error) ?? ''}`);
    } finally {
      nodes.finishRun(runId);
      page.invalidate();
    }
    return run;
  }

  /**
   * 触发器写错的原因。启用的定义给得出原因的，定义时拒收，从定义目录载入的不注册触发器（见 TriggerManager.register）。cron 交
   * 定时引擎校验；interval 与定时任务的固定间隔同一条（大于 0、不超过定时器能排的上限，超过的溢出成每毫秒触发）；once 的 runAt
   * 照 parseTime 读得成（年月日写全、有那一天）；event 不能订阅不可作触发源的事件
   */
  function triggerError(trigger: TriggerSpec): string | TextRef | null {
    switch (trigger.type) {
      case 'cron': {
        const { expr = '' } = trigger;
        if (typeof expr !== 'string') return t('invalidTrigger');
        const checked = caps.cronEngine.use.validate(expr);
        return checked.ok ? null : checked.text;
      }
      case 'interval':
        return validateIntervalSeconds(triggerValue(trigger.seconds));
      case 'once':
        return typeof trigger.runAt === 'string' && parseTime(trigger.runAt) !== undefined
          ? null
          : t('badRunAt', { runAt: triggerValue(trigger.runAt) });
      case 'event':
        if (
          typeof trigger.event !== 'string' ||
          !trigger.event.trim() ||
          (trigger.filter !== undefined && !isObject(trigger.filter))
        )
          return t('invalidTrigger');
        return BLOCKED_EVENT_TRIGGERS.has(trigger.event) ? t('blockedEventTrigger', { event: trigger.event }) : null;
      case 'manual':
        return null;
      default:
        return t('invalidTrigger');
    }
  }

  // 文件名可以与工作流 id 不同，所有定义共用一条队列，轮到时才核对文件归属。要 owner 批的判定在进队之前做完，等卡时不挡别的
  // 工作流的改动；轮到时核对批过的仍是要写的文件
  let edits = Promise.resolve();
  function edit<T>(signal: AbortSignal | undefined, change: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const either = AbortSignal.any([lifecycle.use.signal, ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      // 删锚会话要等节点回合结束。节点排队期间被叫停须立即退出，否则两边互等。
      const cancel = () => reject(new TextError(t('cancelled')));
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      edits = edits.then(async () => {
        signal?.removeEventListener('abort', cancel);
        try {
          if (!signal?.aborted) resolve(await change(either));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  /**
   * 写或删这个工作流的定义文件之前交判定，交回判过的文件（相对内容目录）。前面还有没做完的时，它们可能删掉现在的文件，轮到时写的是
   * 按 id 起名的新文件：一并交
   */
  async function requireWrite(id: string, callCtx: ToolCallContext) {
    const files = [loader.pathOf(id)];
    const created = newFileOf(id);
    if (callCtx.queued && created !== files[0]) files.push(created);
    const targets = await Promise.all(
      files.map(async file => ({
        effect: 'write' as const,
        path: await storage.content.resolveLocalPath(file, 'write'),
      })),
    );
    const credential = await caps.reach.use.forCall(callCtx);
    const verdict = await credential.require(targets, callCtx.approveFor);
    if (!verdict.allowed) throw new Error(verdict.message);
    return files;
  }

  /** 轮到时这个工作流的定义文件不在批过的里面（等确认期间删了又建）时不写 */
  function assertApproved(id: string, approved: readonly string[] | undefined) {
    const file = loader.pathOf(id);
    if (approved && !approved.includes(file))
      throw new TextError(t('approvedFileChanged', { id, approved: approved[0], file }));
  }

  /** 触发器写错的抛出原因。停用不注册触发器，允许停用触发器写错的定义，启用时再校验 */
  function assertTrigger(def: LoadedDef) {
    const err = def.enabled === false ? null : triggerError(def.trigger);
    if (err) throw typeof err === 'string' ? new Error(err) : new TextError(err);
  }

  /** text 是要写进文件的文本，不给时按定义写出 */
  async function save(def: LoadedDef, persist: boolean, definer: TurnPeople, signal: AbortSignal, text?: string) {
    if (persist) {
      signal.throwIfAborted();
      // 写入一旦开始，拆卸等定义者入队后再等运行历史写完。
      await track(loader.saveDef(def, signal, text).then(digest => runStore.recordDefiner(def.id, definer, digest)));
      if (lifecycle.use.signal.aborted) return;
    }
    loader.putMemory(def, definer, persist);
    triggers.register(def, 'saved');
    page.invalidate();
    logger.info(`工作流已定义: ${def.id} (持久化=${persist})`);
  }

  const workflows: Workflows = {
    list: () => loader.list(),
    get(id) {
      const def = loader.get(id);
      if (!def) throw new TextError(t('workflowMissing', { id }));
      return def;
    },
    async define(def, persist, definer, callCtx) {
      // 写错的不为它出卡。现在定义不了的 id，前面还没做完的几次也不会让它变得能定义
      loader.assertDefinable(def.id);
      const err = validateGraph(def);
      if (err) throw new TextError(err);
      assertTrigger(def);
      const approved = callCtx && (await requireWrite(def.id, callCtx));
      return edit(callCtx?.signal, async signal => {
        assertApproved(def.id, approved);
        // 手写的定义文件里 id 不限写法：等的期间删掉了它的，这个 id 不一定作得了新文件的名字
        loader.assertDefinable(def.id);
        return save(def, persist, definer, signal);
      });
    },
    setEnabled: (id, enabled) =>
      edit(undefined, async signal => {
        const current = workflows.get(id);
        // 只在内存里的（含覆盖了已有文件的那一份）只改内存：不写文件，定义者也不记进运行历史文件
        if (!loader.persisted(id)) {
          const def = { ...current, enabled };
          assertTrigger(def);
          await save(def, false, loader.definedBy(id), signal);
          return { def, persist: false };
        }
        // 写了文件的按文件此刻的内容：载入之后在磁盘上改过的不盖掉，内存里随之换成它，定义者与载入时一样按文本认
        const { def, text, sha256 } = await loader.toggled(id, enabled);
        assertTrigger(def);
        await save(def, true, runStore.definerOf(id, sha256), signal, text);
        return { def, persist: true };
      }),
    definedBy: id => loader.definedBy(id),
    triggerError,
    async remove(id, callCtx) {
      let approved: readonly string[] | undefined;
      if (callCtx) {
        // 不存在的工作流不交判定；前面还有没做完的时可能正是它们要定义的，轮到时再看在不在
        if (!loader.get(id) && !(callCtx.queued && validName(id))) return false;
        approved = await requireWrite(id, callCtx);
      }
      return edit(callCtx?.signal, async signal => {
        // 只动已载入的定义，删的是它载入时的文件：别的 id（借 ../ 指到定义目录之外的、载入失败的）不碰存储
        if (!loader.get(id)) return false;
        assertApproved(id, approved);
        // 先删文件，删不掉就抛错、触发器与 once 记录原样保留：先清掉记录的话，重启后定义被重新载入，过期 once 会重放
        if (callCtx && nodes.workflowPath(callCtx.sessionId).at(-1) === id)
          throw new Error('不能在工作流自己的会话里删除该工作流');
        signal.throwIfAborted();
        await track(loader.removeDef(id, signal));
        lifecycle.use.signal.throwIfAborted();
        triggers.unregister(id);
        cancelRuns(id);
        runStore.forget(id); // 定义没了，once 记录与定义者不留孤儿：同 id 重建算新工作流
        await nodes.dropAnchors(workflowId => workflowId !== id);
        page.invalidate();
        return true;
      });
    },
    async run(id, vars, source, caller) {
      const ancestors = caller.sessionId === undefined ? [] : nodes.workflowPath(caller.sessionId);
      if (ancestors.includes(id)) throw new Error(`不能递归运行工作流 ${id}，当前调用链已包含该工作流`);
      const def = loader.get(id);
      return track(execute(id, vars, source, caller, ancestors, def && triggers.ranManually(def)));
    },
    cancel(runId) {
      const abort = aborts.get(runId);
      if (!abort) return false;
      abort.abort();
      return true;
    },
    runs: workflowId => runStore.list(workflowId),
    onceLedgerReadable: () => runStore.onceLedgerReadable(),
  };

  // 页面与工具经登记口登记：WebUI、工具服务晚上线也无妨，上线后补挂
  const page = defineWorkflowPage(webui.use, workflows);
  registerTools(caps, workflows);

  lifecycle.use.onDispose(async () => {
    triggers.dispose();
    // 在飞的运行开始关时已打断（见 aborts）。等它们收尾、排队中的运行历史与 once 记录写完才结束拆卸：否则停下之后仍有落盘在飞，
    // 重载时迟到的快照会盖掉新实例的记录。不响应中止信号的工具节点会让这里一直等；同 id 的新实例要等那次 run 落定、这里返回之后
    // 才启动
    await Promise.allSettled(running);
    await runStore.flushed();
  }, '等在飞的运行收尾、定义文件与运行历史写完');

  logger.info(`${loaded.length} 个工作流已加载`);

  return {
    cancelRuns,
    overBudget(runId: string): void {
      const abort = aborts.get(runId);
      if (!abort) return;
      spent.add(runId);
      abort.abort();
    },
  };
}

/** 工作流页：返回页面的句柄，定义增删与运行起止时让它重取 */
function defineWorkflowPage(webui: BoundWebui, workflows: Workflows) {
  /** 启用或停用：写进了文件的改文件里的这一项，只在内存里的只改内存 */
  const setEnabled = async (id: string, enabled: boolean): Promise<TextRef> => {
    const { def, persist } = await workflows.setEnabled(id, enabled);
    const note = onceSkippedNote(def, persist, workflows.onceLedgerReadable(), t('runNow'));
    return withNote(t(enabled ? 'enabled' : 'disabled', { id }), note);
  };

  return webui.definePage({
    key: 'workflows',
    title: t('workflowsTitle'),
    icon: 'workflow',
    actions: {
      runWorkflow: {
        label: t('runWorkflow'),
        effect: 'write',
        row: true,
        async handler({ rowKey, ctx }) {
          // 调用者是登录的 owner：按定义者执行（见运行身份）
          const run = await workflows.run(rowKey, {}, 'manual:webui', { people: [ctx.caller] });
          if (run.status !== 'success') {
            const status = STATUS[run.status].text;
            throw new TextError(
              run.error ? t('runNotSucceededBecause', { status, error: run.error }) : t('runNotSucceeded', { status }),
            );
          }
          return t('ran', { id: rowKey, duration: fmtDuration(elapsed(run)) });
        },
      },
      enableWorkflow: {
        label: t('enableAction'),
        effect: 'write',
        row: true,
        handler: ({ rowKey }) => setEnabled(rowKey, true),
      },
      disableWorkflow: {
        label: t('disableAction'),
        effect: 'write',
        row: true,
        handler: ({ rowKey }) => setEnabled(rowKey, false),
      },
      removeWorkflow: {
        label: t('delete'),
        effect: 'destructive',
        confirm: t('deleteConfirm'),
        row: true,
        async handler({ rowKey }) {
          if (!(await workflows.remove(rowKey))) throw new TextError(t('workflowMissing', { id: rowKey }));
          return t('deleted', { id: rowKey });
        },
      },
      cancelRun: {
        label: t('cancelRun'),
        effect: 'destructive',
        confirm: t('cancelRunConfirm'),
        row: true,
        // 只发出取消：运行照常收尾，记录留在运行历史里、状态为已取消，收尾时页面重取
        handler({ rowKey }) {
          if (!workflows.cancel(rowKey)) throw new TextError(t('runEnded'));
          return t('runCancelled', { id: rowKey });
        },
      },
      defineWorkflow: {
        label: t('defineWorkflow'),
        effect: 'write',
        input: {
          yaml: {
            type: 'textarea',
            label: t('yamlLabel'),
            required: true,
            description: t('yamlDescription'),
          },
          persist: {
            type: 'boolean',
            label: t('persistLabel'),
            default: true,
            description: t('persistDescription'),
          },
        },
        async handler({ input, ctx }) {
          const { def, error } = parseDefinition(input.yaml);
          if (error !== undefined) throw new TextError(t('yamlFailed', { error }));
          if (!def) throw new TextError(t('badDefinition'));
          await workflows.define(def, input.persist, [ctx.caller]);
          const note = onceSkippedNote(def, input.persist, workflows.onceLedgerReadable(), t('runNow'));
          return withNote(t('saved', { id: def.id }), note);
        },
      },
    },
    content: [
      {
        type: 'info',
        id: 'summary',
        data() {
          const defs = workflows.list();
          const recent = workflows.runs().filter(r => Date.now() - r.startedAt < 86_400_000);
          return [
            { label: t('definitions'), value: defs.length },
            { label: t('stateEnabled'), value: defs.filter(d => d.enabled !== false).length },
            { label: t('runs24h'), value: recent.length },
            {
              label: t('failures24h'),
              value: recent.filter(r => r.status === 'failed').length,
            },
          ];
        },
      },
      {
        type: 'table',
        id: 'workflows',
        label: t('definitions'),
        rowKey: 'id',
        empty: t('noWorkflows'),
        columns: [
          { key: 'id', label: 'ID', kind: 'code' },
          { key: 'name', label: t('name'), primary: true },
          { key: 'trigger', label: t('trigger') },
          { key: 'nodes', label: t('nodeCount') },
          { key: 'status', label: t('status'), kind: 'status', primary: true },
          { key: 'definedBy', label: t('definedBy') },
          { key: 'description', label: t('description'), kind: 'long-text' },
        ],
        rowActions: [
          { action: 'runWorkflow' },
          { action: 'enableWorkflow', visibleWhen: 'disabled' },
          { action: 'disableWorkflow', visibleWhen: 'enabled' },
          { action: 'removeWorkflow' },
        ],
        data: () =>
          workflows.list().map(d => {
            // 触发器写错的（含订阅不可作触发源的事件）不注册、不会触发，启用也被拒，停用了的同样。状态写原因，行上不出启用、停用
            const reason = workflows.triggerError(d.trigger);
            return {
              id: d.id,
              name: d.name,
              trigger: triggerSummary(d.trigger),
              nodes: d.nodes.length,
              status:
                reason !== null
                  ? { text: t('stateTriggerUnavailable', { reason }), state: 'attention' as const }
                  : d.enabled === false
                    ? { text: t('stateDisabled'), state: 'inactive' as const }
                    : { text: t('stateEnabled') },
              enabled: reason === null && d.enabled !== false,
              disabled: reason === null && d.enabled === false,
              description: d.description ?? '',
              definedBy: peopleText(workflows.definedBy(d.id)),
            };
          }),
        detail: [
          {
            type: 'markdown',
            id: 'yaml',
            label: 'YAML',
            data: ({ rowKey }) => markdownCode(stringify(workflows.get(rowKey)), 'yaml'),
          },
        ],
      },
      {
        type: 'table',
        id: 'runs',
        label: t('recentRuns'),
        rowKey: 'runId',
        empty: t('noRuns'),
        columns: [
          { key: 'workflowId', label: t('workflowColumn'), primary: true },
          { key: 'status', label: t('status'), kind: 'status', primary: true },
          { key: 'triggerSource', label: t('triggerSource') },
          { key: 'startedAt', label: t('startedAt'), kind: 'time' },
          { key: 'duration', label: t('duration') },
          { key: 'error', label: t('error'), kind: 'long-text' },
          { key: 'runId', label: t('runId'), kind: 'code' },
        ],
        rowActions: [{ action: 'cancelRun', visibleWhen: 'running' }],
        // 最近 50 次，更早而还在跑的接在后面（按开始时间倒序，它们本就排在后面）：取消的入口不随新的运行挤掉
        data: () =>
          workflows
            .runs()
            .filter((r, i) => i < 50 || r.status === 'running')
            .map(r => ({
              runId: r.runId,
              workflowId: r.workflowId,
              status: STATUS[r.status],
              triggerSource: r.triggerSource,
              startedAt: r.startedAt,
              duration: fmtDuration(elapsed(r)),
              error: r.error ?? '',
              running: r.status === 'running',
            })),
      },
      { type: 'actions', actions: ['defineWorkflow'] },
    ],
  });
}

// ─── AI 工具 ───

function registerTools(caps: Caps, workflows: Workflows): void {
  const tools = caps.tools.use;
  const summary = t('workflowGroupSummary');
  tools.registerGroup({ name: 'workflow', label: t('workflowGroupLabel'), summary, description: summary.source });

  tools.register({
    // 定义、跑、删工作流：工作流存下来以后按定义者的身份自己运行，节点能建子代理、往别的会话传话。与派子代理同一规则，
    // 只限 owner、要确认，审批卡上是原文。列与看运行记录只看不改：2 级、不确认。写与删另交判定
    policy: { level: 'owner', confirm: true },
    touches: ['local:write'],
    inOrder: true,
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_define',
        description:
          '定义或覆盖一个工作流。yaml 字段为完整的 WorkflowDef YAML 字符串，包含 id/trigger/nodes 等。' +
          ' 节点支持类型 tool / send-message / wait / agent；deps 形成 DAG；同一工作流内 out 不能重名；字符串值支持 {{vars.X}} 与 {{outputs.Y}} 插值。' +
          ' agent 节点（instruction 必填，可选 subagent/sessionId/timeoutSeconds）把指令交出去并等那一轮的回复：没写 sessionId 时' +
          '在这个工作流的锚会话下建一个子代理（类型取 subagent，不填为 general），写了时送进那个会话；' +
          '回复经 out 存入 outputs 供下游插值——用 deps + agent 节点即可表达「分解→依赖→串/并行→管道→聚合」的确定性多智能体编排。' +
          ' once 触发器的 runAt 写带时区的完整 ISO 8601 时间（如 2026-05-19T15:46:44+08:00），没写年份的不收，一生只触发一次：同 id 覆盖不会重新触发，要再执行一次请先 workflow_remove 再定义，或直接 workflow_run。',
        parameters: {
          type: 'object',
          properties: {
            yaml: { type: 'string', description: '完整的工作流 YAML 文本' },
            persist: { type: 'boolean', description: '是否写入磁盘（默认 true）' },
          },
          required: ['yaml'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { yaml, persist = true } = args as { yaml: string; persist?: boolean };
      const { def, error } = parseDefinition(yaml);
      if (error !== undefined) return JSON.stringify({ error: `YAML 解析失败：${toSource(error)}` });
      if (!def) return JSON.stringify({ error: toSource(t('badDefinition')) });
      await workflows.define(def, persist, callCtx.people, callCtx);
      const note = onceSkippedNote(def, persist, workflows.onceLedgerReadable(), ' workflow_run ');
      return JSON.stringify({
        ok: true,
        id: def.id,
        nodes: def.nodes.length,
        trigger: def.trigger.type,
        ...(note ? { note: toSource(note) } : {}),
      });
    },
  });

  tools.register({
    policy: { level: 2, confirm: false },
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_list',
        description: '列出全部工作流定义。',
        parameters: { type: 'object', properties: {} },
      },
    },
    handler: async () => {
      const list = workflows.list().map(d => ({
        id: d.id,
        name: d.name,
        description: d.description,
        trigger: d.trigger,
        nodeCount: d.nodes.length,
        enabled: d.enabled !== false,
      }));
      return JSON.stringify({ total: list.length, workflows: list });
    },
  });

  tools.register({
    policy: { level: 'owner', confirm: true },
    // 同一步里先定义再运行的，跑的是新定义的那份
    inOrder: true,
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_run',
        description: '手动触发一次工作流执行；vars 与定义中的 vars 浅合并后提供给节点插值。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'workflow id' },
            vars: { type: 'object', description: '本次运行的额外变量（可选）' },
          },
          required: ['id'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { id, vars = {} } = args as { id: string; vars?: Record<string, unknown> };
      const { signal } = callCtx;
      const aborted = JSON.stringify({ error: '调用已中止，不再等' });
      if (signal?.aborted) return aborted;
      // 透传这次调用那一轮的人；运行身份按它与定义者定。发起这次运行的会话也带上：这一轮在等这次运行，指向它的 agent 节点立即
      // 失败。调用被中止（这一轮被停止键、禁言、/clear 等停下，或本插件停用、重启）时不再等这次运行，这一轮才落定得了。回合停下
      // 时运行照常进行；本插件停用、重启时运行随之被打断
      const run = await new Promise<WorkflowRun | undefined>((resolve, reject) => {
        const stop = () => resolve(undefined);
        signal?.addEventListener('abort', stop, { once: true });
        workflows
          .run(id, vars, 'manual:tool', {
            people: callCtx.people,
            sessionId: callCtx.sessionId,
          })
          .then(resolve, reject)
          .finally(() => signal?.removeEventListener('abort', stop));
      });
      if (!run) return aborted;
      return JSON.stringify({
        ok: run.status === 'success',
        runId: run.runId,
        status: run.status,
        error: toSource(run.error) ?? (run.status === 'cancelled' ? CANCELLED : undefined),
        durationMs: elapsed(run),
        nodes: run.nodes.map(n => ({ id: n.id, status: n.status, error: toSource(n.error) })),
      });
    },
  });

  tools.register({
    // 只看不改：运行的出错原因带会话 id（agent 节点的几句都写目标会话，私聊会话的 id 带对方账号），与 scheduler_list_jobs 同档
    policy: { level: 2, confirm: false },
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_get_runs',
        description: '查询最近的工作流运行历史（按时间倒序）；total 是全部条数，不只这次列出的。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '只看这个 id 的工作流（可选）' },
            limit: { type: 'number', description: '返回条数（默认 20）' },
          },
        },
      },
    },
    handler: async args => {
      const { limit = 20, id } = args as { limit?: number; id?: string };
      if (!Number.isFinite(limit)) return JSON.stringify({ error: 'limit 须为有限数' });
      const runs = workflows.runs(id);
      const now = Date.now();
      return JSON.stringify({
        total: runs.length,
        runs: (limit > 0 ? runs.slice(0, limit) : runs).map(r => ({
          runId: r.runId,
          workflowId: r.workflowId,
          status: r.status,
          triggerSource: r.triggerSource,
          startedAt: formatTimeLabel(r.startedAt, now),
          durationMs: elapsed(r),
          error: toSource(r.error),
        })),
      });
    },
  });

  tools.register({
    policy: { level: 'owner', confirm: true },
    touches: ['local:write'],
    inOrder: true,
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_remove',
        description: '删除一个工作流定义（同时停止其触发器、删掉它的锚会话与节点子代理；持久化文件也会被删除）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'workflow id' },
          },
          required: ['id'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const id = args.id as string;
      const removed = await workflows.remove(id, callCtx);
      return JSON.stringify(removed ? { ok: true, message: '已删除' } : { error: '工作流不存在' });
    },
  });
}
