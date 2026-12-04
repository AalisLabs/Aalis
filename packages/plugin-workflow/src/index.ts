// ============================================================
// @aalis/plugin-workflow — DAG 工作流引擎
//
// 订阅 'trigger:fired' 事件 + 内置 cron/interval/event 触发器，
// 按 DAG 执行节点，结果存 data:/workflow-runs.json，
// 定义存 workspace:/workflows/*.yaml。
// ============================================================

import { agent } from '@aalis/api-agent';
import { authority, type UserIdentity } from '@aalis/api-authority';
import { cronEngine } from '@aalis/api-cron-engine';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { reach } from '@aalis/api-reach';
import { isStorageUri, storage } from '@aalis/api-storage';
import { type BoundTools, type ToolCallContext, tools } from '@aalis/api-tools';
import { type BoundWebui, markdownCode, webuiServer } from '@aalis/api-webui';
import type { NodeRunInfo, TriggerSpec, WorkflowDef, WorkflowRun, WorkflowService } from '@aalis/api-workflow';
import { workflow } from '@aalis/api-workflow';
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, provide } from '@aalis/core';
import { configError, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import { validateIntervalSeconds } from '@aalis/util-cron';
import { parse, stringify } from 'yaml';

import { errorReason, runDag, validateGraph } from './engine.js';
import { normalizeDef, validateId, WorkflowLoader } from './loader.js';
import { RunStore } from './persistence.js';
import { t } from './texts.js';
import { BLOCKED_EVENT_TRIGGERS, TriggerManager } from './triggers.js';

// ─── 配置 ───

const configSchema = defineConfig({
  defsDir: {
    type: 'string',
    label: t('defsDirLabel'),
    default: 'workspace:/workflows',
    onInvalid: 'error',
    description: t('defsDirDescription'),
  },
  runsFile: {
    type: 'string',
    label: t('runsFileLabel'),
    default: 'data:/workflow-runs.json',
    onInvalid: 'error',
    description: t('runsFileDescription'),
  },
  maxRuns: {
    type: 'number',
    label: t('maxRunsLabel'),
    default: 200,
    description: t('maxRunsDescription'),
  },
  enableTools: {
    type: 'boolean',
    label: t('enableToolsLabel'),
    default: true,
    onInvalid: 'error',
    description: t('enableToolsDescription'),
  },
});

// ─── 工具函数（与工作流页共享） ───

function triggerSummary(trigger: {
  type: string;
  expr?: string;
  seconds?: number;
  runAt?: string;
  event?: string;
}): string | TextRef {
  switch (trigger.type) {
    case 'cron':
      return `cron ${trigger.expr ?? ''}`.trim();
    case 'interval':
      return t('everySeconds', { seconds: trigger.seconds ?? '?' });
    case 'once':
      return t('onceAt', { at: trigger.runAt ?? '?' });
    case 'event':
      return `event:${trigger.event ?? '?'}`;
    case 'manual':
      return t('manual');
    default:
      return trigger.type;
  }
}

/** 有平台与用户 ID 的才是一个身份，缺一个即匿名 */
function identityOf(who: { platform?: string; userId?: string } | undefined): UserIdentity | undefined {
  return who?.platform && who.userId ? { platform: who.platform, userId: who.userId } : undefined;
}

/** 定义表里的定义者：平台:用户 ID，没有的写「匿名」 */
const identityText = (who: UserIdentity | undefined) => (who ? `${who.platform}:${who.userId}` : t('anonymous'));

/** 用时的写法：字典的 {ms, duration}（到秒，按读者的语言）；没有用时写「—」 */
function fmtDuration(ms: number | undefined): string | TextRef {
  return ms === undefined || !Number.isFinite(ms) || ms < 0 ? '—' : t('elapsed', { ms });
}

/** 运行的用时（ms）：在跑的算到现在；进程退出时中断的不知道停在何时，没有用时 */
function elapsed(run: WorkflowRun): number | undefined {
  const end = run.status === 'running' ? Date.now() : run.finishedAt;
  return end === undefined ? undefined : end - run.startedAt;
}

/**
 * once 记录读不出时本次运行不安排 once：定义或启用一个 once 的回执据此如实说明（AI 工具与工作流页同一口径，工具取原文）。
 * manualRun 是各自那一面手动执行的说法；不持久化的定义重启后就没了，「重启恢复」只对写了文件的定义成立。
 */
function onceSkippedNote(
  def: WorkflowDef,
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
  pending: { text: t('statusPending'), state: 'inactive' },
  running: { text: t('statusRunning'), state: 'running' },
  success: { text: t('statusSuccess') },
  failed: { text: t('statusFailed'), state: 'error' },
  cancelled: { text: t('statusCancelled'), state: 'inactive' },
};

/**
 * 记定义者的定义口，只给本插件自己的入口（AI 工具、工作流页）：它们认证得出调用者，定义时记下定义者。经服务的
 * defineWorkflow 定义或覆盖的一律没有定义者
 */
interface Definitions {
  /** 定义或覆盖，定义者换成 definer（覆盖即换成覆盖者，undefined 即匿名） */
  define(def: WorkflowDef, persist: boolean, definer: UserIdentity | undefined): Promise<void>;
  /** 现在的定义者，没有即匿名 */
  definedBy(id: string): UserIdentity | undefined;
  /** 触发器写错的原因（启用的定义据此拒收，工作流页据此标出触发源不可用）；写对的为 null */
  triggerError(trigger: TriggerSpec): string | TextRef | null;
}

/**
 * 工作流页：处理函数是闭包，直接用本次激活构造的 WorkflowService，不按名回查容器（查到的可能是别人提供的同名服务）。
 * 返回页面的句柄：定义增删与运行起止时让它重取
 */
function defineWorkflowPage(
  webui: BoundWebui,
  service: WorkflowService,
  definitions: Definitions,
  onceLedgerReadable: () => boolean,
) {
  const definitionOf = (id: string): WorkflowDef => {
    const def = service.getWorkflow(id);
    if (!def) throw new TextError(t('workflowMissing', { id }));
    return def;
  };
  /** 启用或停用：改的是写在磁盘上的定义，定义者沿用原来的 */
  const setEnabled = async (id: string, enabled: boolean): Promise<TextRef> => {
    const next = { ...definitionOf(id), enabled };
    await definitions.define(next, true, definitions.definedBy(id));
    const note = onceSkippedNote(next, true, onceLedgerReadable(), t('runNow'));
    return withNote(t(enabled ? 'enabled' : 'disabled', { id }), note);
  };

  return webui.definePage({
    key: 'workflows',
    title: t('displayName'),
    icon: 'workflow',
    actions: {
      runWorkflow: {
        label: t('runWorkflow'),
        effect: 'write',
        row: true,
        async handler({ rowKey, ctx }) {
          // 调用者是登录的 owner：按定义者执行（见 execute 的运行身份）
          const run = await service.runWorkflow(rowKey, {}, 'manual:webui', ctx.caller);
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
          if (!(await service.removeWorkflow(rowKey))) throw new TextError(t('workflowMissing', { id: rowKey }));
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
          if (!service.cancelRun(rowKey)) throw new TextError(t('runEnded'));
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
          let raw: unknown;
          try {
            raw = parse(input.yaml);
          } catch (err) {
            throw new TextError(t('yamlFailed', { error: textOf(err) }));
          }
          const def = normalizeDef(raw, `wf-${Date.now()}`);
          if (!def) throw new TextError(t('badDefinition'));
          await definitions.define(def, input.persist, ctx.caller);
          const note = onceSkippedNote(def, input.persist, onceLedgerReadable(), t('runNow'));
          return withNote(t('saved', { id: def.id }), note);
        },
      },
    },
    content: [
      {
        type: 'info',
        id: 'summary',
        data() {
          const defs = service.listWorkflows();
          const recent = service.listRuns(200).filter(r => Date.now() - r.startedAt < 86_400_000);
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
          service.listWorkflows().map(d => {
            // 触发器写错的（含订阅不可作触发源的事件）不注册、不会触发，启用也被拒，停用了的同样。状态写原因，行上不出启用、停用
            const reason = definitions.triggerError(d.trigger);
            return {
              id: d.id,
              name: d.name ?? d.id,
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
              definedBy: identityText(definitions.definedBy(d.id)),
            };
          }),
        detail: [
          {
            type: 'markdown',
            id: 'yaml',
            label: 'YAML',
            data: ({ rowKey }) => markdownCode(stringify(definitionOf(rowKey)), 'yaml'),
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
          service
            .listRuns()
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

/** 路径配置只接受 storage URI；留空用默认值，其它写法（如相对路径 workspace/workflows）拒绝激活。 */
function resolveUri(key: 'defsDir' | 'runsFile', input: string, fallback: string): string {
  const s = input.trim();
  if (!s) return fallback;
  if (!isStorageUri(s)) {
    throw configError(t('badUri', { key, value: s, fallback }));
  }
  return s;
}

// ─── 插件入口 ───

const uses = {
  /** cron / interval 触发器共享的整分钟 tick 与表达式解析 */
  cronEngine,
  /**
   * 定义（*.yaml）与运行历史的持久化出口：激活时读回。required：读回要在它上线之后（optional 不在激活的条件里），
   * 它下线时随之停下、重新上线后重新读回
   */
  storage,
  /** tool 节点的执行入口，兼 AI 工具面的登记口 */
  tools: optional(tools),
  /** 工作流页的登记口；无 WebUI 时引擎照常运行 */
  webui: optional(webuiServer),
  /** 判调用者是不是 owner，定运行身份；缺席时判不出谁是 owner，调用者与定义者不是同一身份的按匿名 */
  authority: optional(authority),
  /** 写或删编排定义之前交判定；缺席时这两个工具不可用 */
  reach: optional(reach),
  events,
  /** agent 节点经 'agent:turn:after' 捕获本轮回复 */
  hooks,
  /** agent 节点经它送达指令，send-message 节点派发的消息也只有它收；缺席时这两种节点失败 */
  gateway: optional(gateway),
  /** send-message 节点派发的消息只为交给她；缺席时这种节点失败 */
  agent: optional(agent),
  lifecycle,
  logger,
  config,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-workflow',
  displayName: t('displayName'),
  subsystem: 'workflow',
  extends: {
    events: ['workflow:run:start', 'workflow:run:done', 'workflow:run:error', 'workflow:node:done', 'trigger:fired'],
  },
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { events, hooks, lifecycle, provide, tools, webui } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const config = {
    ...cfg,
    defsDir: resolveUri('defsDir', cfg.defsDir, configSchema.defsDir.default),
    runsFile: resolveUri('runsFile', cfg.runsFile, configSchema.runsFile.default),
    maxRuns: cfg.maxRuns > 0 ? cfg.maxRuns : configSchema.maxRuns.default,
  };
  const logger = caps.logger.use.child('workflow');

  // 先读运行历史：载入定义时按里面的定义者记录认定义者
  const runStore = new RunStore(caps.storage.use, config.runsFile, config.maxRuns, logger);
  await runStore.init();

  const loader = new WorkflowLoader(caps.storage.use, config.defsDir, logger);
  const scanned = await loader.loadAll((id, sha256) => runStore.definerOf(id, sha256));

  /** 在飞 run 的取消开关，按 runId */
  const aborts = new Map<string, AbortController>();
  /** 在飞的 run：拆卸先中止，再等它们收尾，被取消的 run 也要把终态写进运行历史 */
  const running = new Set<Promise<WorkflowRun>>();

  /** 定时与事件触发：以定义者作调用者 */
  const runAsDefiner = (workflowId: string, vars: Record<string, unknown>, source: string) =>
    runById(workflowId, vars, source, loader.definedBy(workflowId));

  // ── 触发管理器：内部 cron/interval/event 监听 ──
  const triggers = new TriggerManager(
    { cronEngine: caps.cronEngine, events: events.use, logger, signal: lifecycle.use.signal, triggerError },
    (workflowId, source, payload) => {
      // 异步触发，不阻塞触发源；event 触发的 payload（{args}）作为 vars 注入，{{vars.X}} 才读得到
      runAsDefiner(workflowId, payload ?? {}, source).catch(err => {
        logger.error(
          `触发执行 workflow=${workflowId} source=${source} 失败: ${err instanceof Error ? err.message : err}`,
        );
      });
    },
    runStore, // once 的 firedAt 与运行历史同一份持久化
  );
  // 定义已从磁盘删除的，once 记录与定义者不留孤儿（手删 yaml 不经 removeWorkflow）；注册前清。
  // 列目录失败那次启动看到的是空集，不能据此清掉记录——否则下次启动所有过期 once 全部重放
  if (scanned) runStore.prune(new Set(loader.list().map(d => d.id)));
  for (const def of loader.list()) triggers.register(def);

  // ── 订阅外部 trigger:fired（来自 scheduler / 其他触发源）──
  events.use.on('trigger:fired', info => {
    if (!info?.workflowId) return;
    runAsDefiner(info.workflowId, info.payload ?? {}, info.source ?? `trigger:${info.type}`).catch(err => {
      logger.error(`trigger:fired workflow=${info.workflowId} 执行失败: ${err instanceof Error ? err.message : err}`);
    });
  });

  // ── 核心：执行一次 workflow（登记进 running，拆卸据此等它收尾）──
  function runById(...args: Parameters<typeof execute>): Promise<WorkflowRun> {
    const pending = execute(...args);
    running.add(pending);
    const settle = () => running.delete(pending);
    pending.then(settle, settle);
    return pending;
  }

  /**
   * 运行身份：调用者是 owner 时取定义者（没有即匿名），否则取调用者。两者都是 owner 才按 owner 跑，有一方不是 owner 就由
   * 那一方定：owner 调用别人定义或覆盖过的编排按那个人的等级执行，免确认也只对 owner 生效，借别人的编排提不了权
   */
  function runIdentity(invoker: UserIdentity | undefined, definer: UserIdentity | undefined): UserIdentity | undefined {
    if (caps.authority.present) {
      return invoker && caps.authority.use.isOwner(invoker.platform, invoker.userId) ? definer : invoker;
    }
    // 权限服务不在（停用或重载的窗口）时判不出谁是 owner：两者是同一身份才按它，否则匿名
    return invoker?.platform === definer?.platform && invoker?.userId === definer?.userId ? invoker : undefined;
  }

  async function execute(
    workflowId: string,
    extraVars: Record<string, unknown>,
    triggerSource: string,
    caller?: { platform?: string; userId?: string; sessionId?: string },
  ): Promise<WorkflowRun> {
    const def = loader.get(workflowId);
    if (!def) throw new TextError(t('runMissing', { id: workflowId }));
    if (def.enabled === false) throw new TextError(t('runDisabled', { id: workflowId }));
    const actor = runIdentity(identityOf(caller), loader.definedBy(workflowId));

    const runId = `${workflowId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const vars = { ...(def.vars ?? {}), ...extraVars };
    const abort = new AbortController();
    aborts.set(runId, abort);

    const run: WorkflowRun = {
      runId,
      workflowId,
      status: 'running',
      triggerSource,
      startedAt: Date.now(),
      vars,
      nodes: def.nodes.map(n => ({ id: n.id, type: n.type, status: 'pending' })),
    };
    runStore.add(run);
    page.invalidate();
    await events.use.emit('workflow:run:start', run);
    logger.info(`run=${runId} 启动 (trigger=${triggerSource})`);

    try {
      // 执行完毕就摘掉中止句柄，再记终态、发收尾事件：之后的 cancelRun 回 false，不对已经落定的运行回「已取消」
      const result = await runDag({
        tools,
        events: events.use,
        hooks: hooks.use,
        gateway: caps.gateway,
        agent: caps.agent,
        logger,
        def,
        runId,
        vars,
        // 运行身份是工具调用上下文的 actor，交给工作流内部工具与 agent/send_message 节点，按它的等级过 authority 闸；
        // 匿名的是无主体，只能跑 0 级的工具。platform 保持 'workflow' 会话语义（不借调用者平台——那会污染定时任务归属/审批的
        // 发起类别等分流）。
        toolCallContext: {
          sessionId: `workflow::${workflowId}`,
          platform: 'workflow',
          actor: actor ?? { platform: 'workflow', userId: '' },
        },
        callerSessionId: caller?.sessionId,
        signal: abort.signal,
        onNodeDone: (info: NodeRunInfo) => {
          const idx = run.nodes.findIndex(n => n.id === info.id);
          if (idx >= 0) run.nodes[idx] = info;
          events.use.emit('workflow:node:done', { runId, node: info }).catch(() => {});
        },
      }).finally(() => aborts.delete(runId));
      run.status = result.status;
      run.nodes = result.nodes;
      run.error = result.error;
      run.finishedAt = Date.now();
      runStore.update(run);
      if (result.status === 'success') {
        await events.use.emit('workflow:run:done', run);
        logger.info(`run=${runId} 完成 (${run.finishedAt - run.startedAt}ms)`);
      } else {
        await events.use.emit('workflow:run:error', run);
        logger.warn(`run=${runId} ${result.status}: ${toSource(result.error) ?? ''}`);
      }
    } catch (err) {
      run.status = 'failed';
      run.error = errorReason(err);
      run.finishedAt = Date.now();
      runStore.update(run);
      await events.use.emit('workflow:run:error', run);
      logger.error(`run=${runId} 异常: ${toSource(run.error)}`);
    } finally {
      page.invalidate();
    }
    return run;
  }

  /**
   * 触发器写错的原因。启用的定义给得出原因的，定义时拒收，从定义目录载入的不注册触发器（见 TriggerManager.register）。cron 交
   * cron-engine 校验；interval 与定时任务的固定间隔同一条（大于 0、不超过定时器能排的上限，超过的溢出成每毫秒触发）；once 的
   * runAt 要能解析；event 不能订阅不可作触发源的事件
   */
  function triggerError(trigger: TriggerSpec): string | TextRef | null {
    switch (trigger.type) {
      case 'cron': {
        const checked = caps.cronEngine.use.validate(String(trigger.expr ?? ''));
        return checked.ok ? null : checked.text;
      }
      case 'interval':
        return validateIntervalSeconds(trigger.seconds);
      case 'once':
        return Number.isFinite(Date.parse(String(trigger.runAt)))
          ? null
          : t('badRunAt', { runAt: String(trigger.runAt) });
      case 'event':
        return BLOCKED_EVENT_TRIGGERS.has(trigger.event) ? t('blockedEventTrigger', { event: trigger.event }) : null;
      default:
        return null;
    }
  }

  /**
   * 定义或覆盖：定义者写进记录，连同写进文件的文本的哈希；只在内存里的定义，定义者也只在内存。新定义的 id 不合规（它是新定义
   * 文件的文件名；已载入的照原 id 改写它自己的文件）、图不合法、启用的定义触发器写错的，报错、不保存。停用的定义不注册触发器，
   * 不校验它（定义目录里载入的、触发器写错的要能停用），启用时再校验
   */
  async function define(def: WorkflowDef, persist: boolean, definer: UserIdentity | undefined) {
    const err =
      (loader.get(def.id) ? null : validateId(def.id)) ??
      validateGraph(def) ??
      (def.enabled === false ? null : triggerError(def.trigger));
    if (err) throw typeof err === 'string' ? new Error(err) : new TextError(err);
    if (persist) runStore.recordDefiner(def.id, definer, await loader.saveDef(def));
    loader.putMemory(def, definer);
    // 重新触发器
    triggers.register(def);
    page.invalidate();
    logger.info(`workflow 已定义: ${def.id} (持久化=${persist})`);
  }
  const definitions: Definitions = { define, definedBy: id => loader.definedBy(id), triggerError };

  // ── WorkflowService ──
  const service: WorkflowService = {
    listWorkflows() {
      return loader.list();
    },
    getWorkflow(id) {
      return loader.get(id);
    },
    defineWorkflow(def, opts) {
      // 认不出调用方是谁：没有定义者
      return define(def, opts?.persist !== false, undefined);
    },
    async removeWorkflow(id) {
      // 只动已载入的定义，删的是它载入时的文件：别的 id（借 ../ 指到定义目录之外的、载入失败的）不碰存储
      if (!loader.get(id)) return false;
      // 先删文件，删不掉就抛错、触发器与 once 记录原样保留：先清掉记录的话，重启后定义被重新载入，过期 once 会重放
      await loader.removeDef(id);
      triggers.unregister(id);
      runStore.forget(id); // 定义没了，once 记录与定义者不留孤儿：同 id 重建算新工作流
      page.invalidate();
      return true;
    },
    async runWorkflow(id, vars, source, caller) {
      return await runById(id, vars ?? {}, source ?? 'manual', caller);
    },
    cancelRun(runId) {
      const abort = aborts.get(runId);
      if (!abort) return false;
      abort.abort();
      return true;
    },
    getRun(runId) {
      return runStore.get(runId);
    },
    listRuns(limit, workflowId) {
      return runStore.list(limit, workflowId);
    },
  };

  provide.use(workflow, service);
  const page = defineWorkflowPage(webui.use, service, definitions, () => runStore.onceLedgerReadable());

  // ── AI 工具 ──
  // tools 晚上线也无妨：登记口在提供者缺席时先记下，上线后自动补挂
  if (config.enableTools) {
    registerTools(tools.use, caps.reach, service, definitions, () => runStore.onceLedgerReadable());
  }

  // ── 清理 ──
  lifecycle.use.onDispose(async () => {
    triggers.dispose();
    // 中止全部在飞 run：不再调度新节点，阻塞中的 wait / agent 节点立即结束。再等它们收尾、排队中的运行历史 /
    // once 记录写完才结束拆卸：否则 app.stop() 返回后仍有落盘在飞，重载时迟到的快照会盖掉新实例的记录。
    // 不响应中止信号的工具节点会让这里一直等；同 id 的新实例要等那次 run 落定、这里返回之后才启动
    for (const abort of aborts.values()) abort.abort();
    await Promise.allSettled(running);
    await runStore.flushed();
  });

  logger.info(`工作流插件已启动 (${loader.list().length} 个定义已加载)`);
}

// ─── AI 工具注册 ───

/** onceLedgerReadable：once 记录读不出时本次运行不安排 once，workflow_define 的回执据此如实说明 */
function registerTools(
  tools: BoundTools,
  judgment: Caps['reach'],
  service: WorkflowService,
  definitions: Definitions,
  onceLedgerReadable: () => boolean,
): void {
  tools.registerGroup({
    name: 'workflow',
    label: t('displayName'),
    summary: t('groupSummary'),
    description: '定义、运行、查询自主工作流（DAG）',
  });

  /** 写或删编排定义之前交判定（编排定义不在围栏里）：不许时交回回给模型的话 */
  async function refusedDefinitionWrite(callCtx: ToolCallContext, id: string): Promise<string | undefined> {
    const credential = await judgment.use.forCall(callCtx);
    const verdict = await credential.require([{ effect: 'write', workflow: id }], callCtx.approveFor);
    return verdict.allowed ? undefined : verdict.message;
  }

  tools.register({
    // 定义、跑、删编排：编排存下来以后按定义者的身份自己运行，节点能往任意会话发消息、开一轮。与子任务、定时任务、停后台任务
    // 同一规则，只限 owner、要确认，审批卡上是原文。列与看运行记录只看不改：2 级、不确认。写与删另交判定
    policy: { level: 'owner', confirm: true },
    scoped: true,
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_define',
        description:
          '定义或覆盖一个工作流。yaml 字段为完整的 WorkflowDef YAML 字符串，包含 id/trigger/nodes 等。' +
          ' 节点支持类型 tool / send-message / wait / agent；deps 形成 DAG；字符串值支持 {{vars.X}} 与 {{outputs.Y}} 插值。' +
          ' agent 节点（instruction 必填，可选 sessionId/platform/timeoutSeconds）会把指令派发给 agent 并等待其回复，' +
          '回复经 out 存入 outputs 供下游插值——用 deps + agent 节点即可表达"分解→依赖→串/并行→管道→聚合"的确定性多智能体编排。' +
          ' once 触发器一生只触发一次：同 id 覆盖不会重新触发，要再执行一次请先 workflow_remove 再定义，或直接 workflow_run。',
        parameters: {
          type: 'object',
          properties: {
            yaml: { type: 'string', description: '完整的 workflow YAML 文本' },
            persist: { type: 'boolean', description: '是否写入磁盘（默认 true）' },
          },
          required: ['yaml'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const yamlText = String(args.yaml ?? '');
      let raw: unknown;
      try {
        raw = parse(yamlText);
      } catch (e) {
        return JSON.stringify({ error: `YAML 解析失败: ${e instanceof Error ? e.message : e}` });
      }
      const def = normalizeDef(raw, `wf-${Date.now()}`);
      if (!def) return JSON.stringify({ error: '定义不合法：缺少 trigger 或 nodes' });
      const persist = args.persist !== false;
      const refused = await refusedDefinitionWrite(callCtx, def.id);
      if (refused) return JSON.stringify({ error: refused });
      try {
        // 定义者取调用者的授权身份，匿名的不记
        const definedBy = identityOf(callCtx.actor);
        await definitions.define(def, persist, definedBy);
      } catch (e) {
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
      const note = onceSkippedNote(def, persist, onceLedgerReadable(), ' workflow_run ');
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
      const list = service.listWorkflows().map(d => ({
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
      const { signal } = callCtx;
      const aborted = JSON.stringify({ error: '调用已中止，不再等' });
      if (signal?.aborted) return aborted;
      try {
        // 透传调用者的授权身份；运行身份按它与定义者定（见 execute）。
        // 发起这次运行的会话也带上：这一轮在等这次运行，指向它的 agent 节点立即失败。调用被中止（这一轮被停止键、禁言、/clear
        // 等停下，或本插件停用、重启）时不再等这次运行，这一轮才落定得了。回合停下时运行照常进行；本插件停用、重启时运行随拆卸
        // 取消
        const run = await new Promise<WorkflowRun | undefined>((resolve, reject) => {
          const stop = () => resolve(undefined);
          signal?.addEventListener('abort', stop, { once: true });
          service
            .runWorkflow(String(args.id), (args.vars as Record<string, unknown>) ?? {}, 'manual:tool', {
              ...callCtx.actor,
              sessionId: callCtx.sessionId,
            })
            .then(resolve, reject)
            .finally(() => signal?.removeEventListener('abort', stop));
        });
        if (!run) return aborted;
        return JSON.stringify({
          ok: true,
          runId: run.runId,
          status: run.status,
          durationMs: elapsed(run),
          nodes: run.nodes.map(n => ({ id: n.id, status: n.status, error: toSource(n.error) })),
          error: toSource(run.error),
        });
      } catch (e) {
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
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
        description: '查询最近的工作流运行历史（按时间倒序）。',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: '只看某个 workflow（可选）' },
            limit: { type: 'number', description: '返回条数（默认 20）' },
          },
        },
      },
    },
    handler: async args => {
      const runs = service.listRuns(
        typeof args.limit === 'number' ? args.limit : 20,
        typeof args.workflowId === 'string' ? args.workflowId : undefined,
      );
      return JSON.stringify({
        total: runs.length,
        runs: runs.map(r => ({
          runId: r.runId,
          workflowId: r.workflowId,
          status: r.status,
          triggerSource: r.triggerSource,
          startedAt: new Date(r.startedAt).toISOString(),
          durationMs: elapsed(r),
          error: toSource(r.error),
        })),
      });
    },
  });

  tools.register({
    policy: { level: 'owner', confirm: true },
    scoped: true,
    groups: ['workflow'],
    definition: {
      type: 'function',
      function: {
        name: 'workflow_remove',
        description: '删除一个工作流定义（同时停止其触发器；持久化文件也会被删除）。',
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
      const id = String(args.id);
      const refused = await refusedDefinitionWrite(callCtx, id);
      if (refused) return JSON.stringify({ error: refused });
      const ok = await service.removeWorkflow(id);
      return JSON.stringify({ ok, message: ok ? '已删除' : '不存在' });
    },
  });
}
