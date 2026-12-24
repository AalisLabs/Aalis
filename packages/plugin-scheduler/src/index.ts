import { agent } from '@aalis/api-agent';
import { authority, type Judgment, type TurnPeople, type UserIdentity, withinScope } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { cronEngine } from '@aalis/api-cron-engine';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { accessOf, rootSessionOf, sessionManager } from '@aalis/api-session-manager';
import { isStorageNotFound, isStorageUri, storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import { type NoticeHandle, type PageContext, type StatusValue, webuiServer } from '@aalis/api-webui';
import { type BoundOf, config, definePlugin, defineService, lifecycle, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textLines, textOf, toSource } from '@aalis/schema-i18n';
import { formatTimeLabel, type IncomingMessage, identityKey, parseIdentityKey } from '@aalis/schema-message';
import {
  MAX_INTERVAL_SECONDS,
  normalizeCronExpr,
  parseCronField,
  parseEverySeconds,
  validateIntervalSeconds,
} from '@aalis/util-cron';
import { createWriteChain } from '@aalis/util-write-chain';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// plugin-scheduler — 让 AI 从"被动"变"主动"
//
// 支持三种调度方式：cron 表达式、固定间隔，以及 runAt 指定时刻执行一次。
// 每个任务向指定 session 发送 inbound:message 事件，
// source='scheduler' 使其跳过触发策略、不受回复后冷却（禁言与限速照样生效），在 agent 里单独成一轮、排在在跑的一轮之后。
// ════════════════════════════════════════════════════════════

// ──────────── 配置类型 ────────────

interface SchedulerJobConfig {
  name: string;
  /** cron 表达式 (5 段: 分 时 日 月 周)，支持快捷符 @hourly/@daily/@weekly/@monthly */
  cron?: string;
  /** 固定间隔秒数（与 cron / runAt 互斥），也可用 cron 的 "@every 30s" 形式表达 */
  interval?: number;
  /**
   * 一次性任务：在该 ISO 时间执行一次。执行后静态任务停用并保留，动态任务删除。
   * 与 cron / interval 互斥（入口还接受 delaySeconds，会换算成本字段）。
   */
  runAt?: string;
  /** 目标 sessionId（消息发往哪个会话） */
  sessionId: string;
  /** 目标平台标识 */
  platform: string;
  /**
   * 代谁执行：建任务那一轮的人，每项写 `平台:账号`（按第一个冒号拆，平台与账号都不为空），与 `platform` 解耦。触发时拆回
   * 身份交给消息的 `people`，那一轮的等级与权限组按名单里各人触发那一刻的现查。
   * - 定时任务页新建：取页面调用者；模型调用工具创建：取这次调用那一轮的人，没有人时是空列表
   * - 静态 yaml jobs：不写为 `['webui:console']`（owner，因为编辑配置文件本身就是 owner 行为），写 `[]` 即匿名；有一项写错
   *   是配置错误，这条任务不载入
   * - 持久化文件里没有或写坏的：按匿名载入（带启动 warning，便于审计）
   *
   * 经服务交来时不给或有一项拆不开即匿名。触发路径不为空名单发明身份——owner 只能来自显式来源。
   */
  people?: string[];
  /** 发送给 Agent 的消息内容 */
  content: string;
  /**
   * 内容是 people 亲手写下的：到点的消息声明 ownerApproved，里面的指令照常解析。配置文件里的任务与定时任务页交来的都算；模型
   * 写的不算，不给即不算，指令只当普通消息交给她
   */
  ownerApproved?: boolean;
  /** 是否启用 */
  enabled: boolean;
  /** 是否处于暂停状态（运行时态，但需要随动态任务持久化，避免重启后自动恢复） */
  paused?: boolean;
  /**
   * cron 求值所用的 IANA 时区（如 `Asia/Shanghai`、`Europe/London`）。
   * 空串或未设时用进程本地时区。仅对 cron 类任务生效；
   * interval/runAt 与时区无关（runAt 直接解析 ISO 字符串里自带的偏移）。
   */
  timeZone?: string;
}

/** 调度表里的任务：动态任务另记收下时目标会话删过的次数（见 targetDeleted），随任务落盘；配置文件里的任务没有这一项 */
interface JobConfig extends SchedulerJobConfig {
  targetGeneration?: number;
  /** 仅非 owner 经工具建立的周期任务记下上一次投递的那次触发的到点时刻（见 deliver），null 表示还没有投递过。 */
  lastTrigger?: number | null;
}

interface SchedulerConfig {
  jobs: SchedulerJobConfig[];
  /** 持久化文件路径：动态任务与配置里一次性任务的执行记录 */
  persistPath: string;
}

// ──────────── Cron 解析 ────────────
// 解析在 @aalis/util-cron（parseEverySeconds 等）；
// scheduler 声明 cronEngine 后调用 subscribe()/nextFireTime()。

/**
 * runAt 任务的计时器每段最长一分钟，段末按墙上时间复核。计时器按单调时钟走：挂起（Linux 上不计挂起的时间）或往前校时之后，
 * 墙上时间已过 runAt 而计时器还没到点；分段让这时最多晚一分钟左右，与 cron 每分钟按墙上时间对一次同一个粒度
 */
const RUN_AT_RECHECK_MS = 60_000;

/** 固定间隔的下限（秒）：挡住 interval:0.5 这类会占满调度、耗尽资源的高频任务 */
const MIN_INTERVAL_SECONDS = 5;

/**
 * 固定间隔（含 cron 的 `@every`）无效的原因，所有入口与配置、存量文件同一条：要是大于 0、不超过定时器能排的上限（超过的溢出成
 * 每毫秒触发）的数，且不小于 MIN_INTERVAL_SECONDS
 */
function intervalProblem(seconds: number): TextRef | null {
  return validateIntervalSeconds(seconds) ?? (seconds < MIN_INTERVAL_SECONDS ? t('intervalTooShort') : null);
}

// ──────────── 运行时状态 ────────────

interface JobRuntime {
  config: JobConfig;
  /** 固定间隔 / 一次性 定时器 */
  timer: ReturnType<typeof setInterval> | null;
  /** cron 订阅 dispose（来自 cron-engine.subscribe） */
  cronDispose: (() => void) | null;
  /** 上次执行时间 */
  lastRun: number;
  /** 下次执行（预估，用于展示） */
  nextRun: number;
  /** 写执行记录和发送开始事件时仍可取消，交出消息后不能再撤回投递。 */
  running: false | 'preparing' | 'delivering';
  /** 等待本轮结束的周期任务 到点次数 */
  pendingTicks: number;
  /** 累计执行次数 */
  runCount: number;
  /** 最近执行结果：还没执行过时为空串 */
  lastResult: string | TextRef;
}

// ──────────── 调度器服务接口 ────────────

/**
 * 经 addJob、setJob 交来的 people 要如实写建任务的人，那一轮按他们此刻的等级与权限组判。内容是他们亲手写下的才给 ownerApproved：
 * 里面的指令照他们亲手输入的执行；别人能左右的文字（聊天内容、模型的产出、抓回来的网页）不给
 */
export interface SchedulerService {
  getJobs(): Array<{
    name: string;
    cron?: string;
    timeZone?: string;
    interval?: number;
    runAt?: string;
    sessionId: string;
    platform: string;
    content: string;
    enabled: boolean;
    paused: boolean;
    running: boolean;
    lastRun: number;
    nextRun: number;
    runCount: number;
    /** 最近执行结果，给人看：可以是文字对象（@aalis/schema-i18n），还没执行过时为空串 */
    lastResult: string | TextRef;
  }>;
  pauseJob(name: string): boolean;
  resumeJob(name: string): boolean;
  /** 已在执行时返回 true，不重复投递。 */
  triggerJob(name: string): Promise<boolean>;
  /** 新增拒绝重名。定时方式无效、目标会话已永久删除或实例已关闭时抛出原因。 */
  addJob(job: SchedulerJobConfig): void;
  /** 新建或替换动态任务。校验与新增相同，静态任务和执行中的一次性任务不可替换，校验失败时原任务不变。 */
  setJob(job: SchedulerJobConfig): void;
  /** 一次性任务已经交出消息且仍在执行时拒绝删除，返回 false。 */
  removeJob(name: string): boolean;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const scheduler = defineService<SchedulerService>('scheduler');

// ──────────── 插件元数据 ────────────

export const configSchema = defineConfig({
  jobs: {
    type: 'array',
    onInvalid: 'error',
    label: t('jobsLabel'),
    description: t('jobsDescription'),
    items: {
      name: { type: 'string', label: t('jobNameLabel') },
      cron: {
        type: 'string',
        onInvalid: 'error',
        label: t('cronLabel'),
        description: t('cronDescription'),
      },
      interval: {
        type: 'number',
        onInvalid: 'error',
        label: t('intervalLabel'),
        description: t('intervalDescription'),
      },
      runAt: {
        type: 'string',
        onInvalid: 'error',
        label: t('runAtLabel'),
        description: t('runAtDescription'),
      },
      sessionId: {
        type: 'string',
        onInvalid: 'error',
        label: t('sessionIdLabel'),
        description: t('sessionIdDescription'),
      },
      platform: {
        type: 'string',
        onInvalid: 'error',
        label: t('platformLabel'),
        required: true,
        description: t('platformDescription'),
        default: 'internal',
      },
      people: {
        type: 'list',
        onInvalid: 'error',
        label: t('peopleLabel'),
        description: t('peopleDescription'),
      },
      content: {
        type: 'string',
        label: t('contentLabel'),
        default: '',
        description: t('contentDescription'),
      },
      enabled: { type: 'boolean', label: t('enabledLabel'), default: true, onInvalid: 'error' },
      timeZone: {
        type: 'string',
        onInvalid: 'error',
        label: t('timeZoneLabel'),
        description: t('timeZoneDescription'),
      },
    },
    default: [],
  },
  persistPath: {
    type: 'string',
    onInvalid: 'error',
    label: t('persistPathLabel'),
    default: 'data:/scheduler-jobs.json',
    description: t('persistPathDescription'),
  },
  limits: {
    label: t('limitsLabel'),
    fields: {
      minIntervalMinutes: { type: 'number', integer: true, min: 0, label: t('minIntervalMinutesLabel'), default: 10 },
      perPerson: { type: 'number', integer: true, min: 0, label: t('perPersonLabel'), default: 3 },
      total: { type: 'number', integer: true, min: 0, label: t('totalLabel'), default: 30 },
    },
  },
});

// ──────────── WebUI 页面 ────────────

/** 新建与编辑共用的输入：调度方式（四选一）、目标会话与内容。新建另收任务名，编辑的任务名取这一行 */
const JOB_FIELDS = defineConfig({
  timeZone: { ...configSchema.jobs.items.timeZone },
  cron: {
    type: 'string',
    label: t('cronLabel'),
    description: t('fieldCronDescription'),
  },
  interval: {
    type: 'number',
    label: t('intervalLabel'),
    description: t('fieldIntervalDescription', { max: MAX_INTERVAL_SECONDS }),
  },
  runAt: {
    type: 'string',
    label: t('runAtLabel'),
    description: t('fieldRunAtDescription'),
  },
  delaySeconds: {
    type: 'number',
    label: t('delaySecondsLabel'),
    description: t('delaySecondsDescription'),
  },
  sessionId: { type: 'string', label: t('sessionIdLabel'), required: true },
  platform: { type: 'string', label: t('platformLabel'), default: 'internal' },
  content: { type: 'textarea', label: t('contentLabel'), required: true, description: t('fieldContentDescription') },
  enabled: { type: 'boolean', label: t('enabledLabel'), default: true },
  paused: {
    type: 'boolean',
    label: t('paused'),
    default: false,
    description: t('pausedDescription'),
  },
});
type JobInput = ConfigOf<typeof JOB_FIELDS>;

/** Date.parse 还接受数字、非 ISO 日期，并会把不存在的月末日期推进到下个月。工具另要求绝对时间。 */
function validTime(value: unknown, absolute = false): boolean {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/.exec(value);
  if (!match || (absolute && !match[2]) || !Number.isFinite(Date.parse(value))) return false;
  return new Date(match[1]).toISOString().startsWith(match[1]);
}

function scheduleChoiceProblem(...values: unknown[]): TextRef | undefined {
  const count = values.filter(value => value !== undefined).length;
  if (!count) return t('scheduleMissing');
  if (count > 1) return t('scheduleConflict');
}

function createJobError(err: unknown): string {
  return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
}

function validJobName(name: string): boolean {
  return name.trim().length > 0;
}

function runningOneShot(rt: JobRuntime | undefined): TextRef | undefined {
  if (rt?.running && rt.config.runAt) return t('oneShotRunning', { name: rt.config.name });
}

function pauseFailure(rt: JobRuntime | undefined, action: 'pause' | 'resume'): TextRef {
  const reason = !rt ? 'taskAbsent' : !rt.config.enabled ? 'taskDisabled' : 'taskOneShot';
  return runningOneShot(rt) ?? t(reason, { action: t(action) });
}

function scheduleInput(input: Pick<JobInput, 'cron' | 'interval' | 'delaySeconds' | 'runAt'>) {
  const { cron, interval, delaySeconds, runAt } = input;
  const problem = scheduleChoiceProblem(cron, interval, delaySeconds, runAt);
  if (problem) throw new TextError(problem);
  if (delaySeconds !== undefined) {
    if (!(delaySeconds > 0)) throw new TextError(t('invalidTime'));
    // 2.007 * 1000 稍大于 2007，直接向上取整会多等一毫秒。换回秒比较，只进位真正不足一毫秒的部分。
    const ms = Math.round(delaySeconds * 1000);
    const delay = ms / 1000 < delaySeconds ? ms + 1 : ms;
    return { runAt: new Date(Date.now() + delay).toISOString() };
  }
  if (interval !== undefined) return { interval };
  if (cron !== undefined) return { cron: cron.trim() };
  return { runAt: runAt!.trim() };
}

/** 单个会话最多几个定时任务（防资源耗尽）；编辑已有任务不计入 */
const MAX_JOBS_PER_SESSION = 20;

// ──────────── 插件入口 ────────────

const uses = {
  // scheduler 工具组与它的工具的登记口：经 registrar 登记，tools 缺席时照收、上线后挂上
  tools,
  // 共享 cron tick 与表达式校验
  cronEngine,
  /**
   * 动态任务的持久化出口：激活时读回整表、增删改整表写回。required：读回要在它上线之后（optional 不在激活的条件里），
   * 它下线时随之停下、重新上线后重新读回
   */
  storage,
  /** 定时任务页的登记口；无 WebUI 时调度照常运行 */
  webui: optional(webuiServer),
  /**
   * 认调用所在的会话是不是子会话（在子会话里建任务要写明目标），问目标会话删过没有（见 targetDeleted）；没有会话管理就没有子会话，
   * 也没有删除
   */
  sessionManager: optional(sessionManager),
  /** 认这一轮的人是不是 owner：不是 owner 建的任务有上限（配置 limits）；不在时谁都不算 owner */
  authority: optional(authority),
  /** 会话名下的定时任务登记在这里，删会话时由会话管理叫停；不在时会话管理不删会话 */
  contributions: optional(contributions),
  /**
   * 到点的消息经 inbound:message 交给网关，由它经整条处理链（流控、指令等）交给 agent。必需：往 agent 交消息的只有网关，它不在
   * 时到点的消息没人收、直接丢掉，任务却照样记成执行过（一次性任务也记成执行过）；本插件随网关停下、网关回来再起
   */
  gateway,
  /**
   * 到点的消息只为交给她，经网关交给 agent，本插件不调它。必需：她不在时网关把它们都留着，停用得久越攒越多，回来时一起来；本插件随
   * agent 停下、她回来再起
   */
  agent,
  events,
  lifecycle,
  logger,
  config,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-scheduler',
  displayName: t('displayName'),
  subsystem: 'scheduler',
  extends: {
    events: ['scheduler:job:start', 'scheduler:job:done'],
  },
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const { cronEngine, storage, webui, sessionManager, events, lifecycle, logger, provide, tools } = caps;
  const config = resolveConfig(cfg);

  const runtimes = new Map<string, JobRuntime>();

  // 配置中定义的任务名称集合（不需要持久化）
  const configJobNames = new Set<string>();
  // 动态任务集合（需要持久化）
  const dynamicJobs = new Map<string, JobConfig>();

  // ── 持久化读写 （经 storage 抽象，默认 data:/scheduler-jobs.json） ──
  // 文件形状：{ jobs: [动态任务], onceFired: { <配置里一次性任务的名字>: <执行过的那次 runAt 原文> } }

  const persistUri = config.persistPath;
  // 一次性任务随本次快照提交。写入失败时，内存仍保留未执行的任务。
  const pendingFires: JobConfig[] = [];
  // 增删改排队后即返回。激活时读不懂存档则拒写，避免覆盖动态任务和一次性任务的执行记录。
  const writes = createWriteChain({
    write: async () => {
      const firing = pendingFires.splice(0);
      const applyFires = (jobs: Map<string, JobConfig>, fired: Map<string, string>) => {
        for (const job of firing) {
          if (configJobNames.has(job.name)) fired.set(job.name, job.runAt!);
          else if (jobs.get(job.name) === job) jobs.delete(job.name);
        }
      };
      const jobs = new Map(dynamicJobs);
      const fired = new Map(onceFired);
      applyFires(jobs, fired);
      await storage.use.writeFile(
        persistUri,
        JSON.stringify({ jobs: [...jobs.values()], onceFired: Object.fromEntries(fired) }, null, 2),
      );
      applyFires(dynamicJobs, onceFired);
      logger.use.debug(`已持久化 ${jobs.size} 个动态任务`);
    },
    onError: err => logger.use.warn(`持久化任务失败: ${err}`),
  });
  /**
   * 拒写期间新建或改动的任务只在内存、重启即失：回执末尾如实注明（AI 工具与定时任务页同一附注，工具取原文），
   * 文件正常时没有
   */
  const persistNote = (): TextRef | undefined => (writes.refused ? t('notPersisted', { uri: persistUri }) : undefined);

  function stopReceipt(name: string, receipt: string | TextRef) {
    return configJobNames.has(name) ? textLines([receipt, t('configRestored')]) : receipt;
  }

  // 先读完持久化任务再登记页面：登记之后到服务就绪之间不再有等待，页面一出现取数与动作就可用
  const persisted = await loadDynamicJobs();
  /**
   * 配置里一次性任务的执行记录：任务名 → 执行过的那次 runAt 原文。到点先记下再执行，记过的之后激活不再执行；
   * 配置里改了 runAt 与记录对不上，算新的一次
   */
  const onceFired = persisted.onceFired;

  // ── 定时任务页：动作是本次激活的闭包，直接操作本插件自己的调度表；登记随激活撤回 ──

  /**
   * 新建与编辑共用：调度方式恰好一个（四者是互不相容的定时语义，多填时取哪个都是猜），与 scheduler_create_job
   * 工具路径同一条判据与同一份 delaySeconds 换算。执行身份取闸门放行后的调用者，不从输入读，免得伪造他人身份
   */
  function saveJob(name: string, input: JobInput, caller: PageContext['caller'], creating: boolean): TextRef {
    const schedule = scheduleInput(input);
    const timeZone = input.timeZone?.trim() || undefined;
    const sessionId = input.sessionId.trim();
    if (!sessionId) throw new TextError(t('sessionIdEmpty'));
    const content = input.content.trim();
    if (!content) throw new TextError(t('contentEmpty'));
    if (creating && targeting([sessionId]).length >= MAX_JOBS_PER_SESSION) {
      throw new TextError(t('tooManyJobs', { max: MAX_JOBS_PER_SESSION }));
    }
    service[creating ? 'addJob' : 'setJob']({
      name,
      ...schedule,
      timeZone,
      sessionId,
      platform: input.platform,
      people: [identityKey(caller.platform, caller.userId)],
      content,
      ownerApproved: true,
      enabled: input.enabled,
      paused: input.paused,
    });
    const note = persistNote();
    return note ? textClauses([t('jobSaved', { name }), note]) : t('jobSaved', { name });
  }

  const jobsPage = webui.use.definePage({
    key: 'scheduler',
    title: t('pageTitle'),
    icon: 'clock',
    actions: {
      createJob: {
        label: t('create'),
        effect: 'write',
        input: {
          name: { type: 'string', label: t('name'), required: true, description: t('nameDescription') },
          ...JOB_FIELDS,
        },
        handler({ input, ctx }) {
          return saveJob(input.name.trim(), input, ctx.caller, true);
        },
      },
      editJob: {
        label: t('edit'),
        effect: 'write',
        row: true,
        input: JOB_FIELDS,
        handler({ rowKey, input, ctx }) {
          if (!runtimes.has(rowKey)) throw new TextError(t('jobMissing', { name: rowKey }));
          return saveJob(rowKey, input, ctx.caller, false);
        },
      },
      triggerJob: {
        label: t('triggerNow'),
        effect: 'write',
        row: true,
        async handler({ rowKey }) {
          // 这一轮还没执行完时 triggerJob 直接跳过；与它的判定在同一个同步段里判，没有竞态。目标会话删过的这里就跳过（动态任务
          // 随之删掉），回原因
          const rt = runtimes.get(rowKey);
          if (!rt) throw new TextError(t('jobMissing', { name: rowKey }));
          if (rt.running) throw new TextError(t('jobRunning', { name: rowKey }));
          if (skipDeletedTarget(rt)) {
            throw new TextError(
              t(configJobNames.has(rowKey) ? 'targetDeletedTrigger' : 'targetDeletedDropped', { name: rowKey }),
            );
          }
          if (!(await service.triggerJob(rowKey))) throw new TextError(t('triggerFailed', { name: rowKey }));
          return t('triggered', { name: rowKey });
        },
      },
      pauseJob: {
        label: t('pause'),
        effect: 'write',
        row: true,
        handler({ rowKey }) {
          if (!service.pauseJob(rowKey)) throw new TextError(pauseFailure(runtimes.get(rowKey), 'pause'));
          return stopReceipt(rowKey, t('pausedReceipt', { name: rowKey }));
        },
      },
      resumeJob: {
        label: t('resume'),
        effect: 'write',
        row: true,
        handler({ rowKey }) {
          if (!service.resumeJob(rowKey)) throw new TextError(pauseFailure(runtimes.get(rowKey), 'resume'));
          return t('resumed', { name: rowKey });
        },
      },
      removeJob: {
        label: t('delete'),
        effect: 'destructive',
        confirm: t('deleteConfirm'),
        row: true,
        handler({ rowKey }) {
          if (!service.removeJob(rowKey))
            throw new TextError(runningOneShot(runtimes.get(rowKey)) ?? t('jobMissing', { name: rowKey }));
          return stopReceipt(rowKey, t('deleted', { name: rowKey }));
        },
      },
    },
    content: [
      {
        type: 'table',
        id: 'jobs',
        rowKey: 'name',
        empty: t('noJobs'),
        columns: [
          { key: 'name', label: t('name'), primary: true },
          { key: 'schedule', label: t('schedule') },
          { key: 'sessionId', label: t('target') },
          { key: 'status', label: t('status'), kind: 'status', primary: true },
          { key: 'nextRun', label: t('nextRun'), kind: 'countdown' },
          { key: 'lastRun', label: t('lastRun'), kind: 'time' },
          { key: 'runCount', label: t('runCount') },
          { key: 'lastResult', label: t('lastResult'), kind: 'long-text' },
        ],
        rowActions: [
          { action: 'triggerJob' },
          { action: 'pauseJob', visibleWhen: 'pausable' },
          { action: 'resumeJob', visibleWhen: 'resumable' },
          { action: 'editJob', visibleWhen: 'editable' },
          { action: 'removeJob' },
        ],
        data: () =>
          service.getJobs().map(j => {
            const status: StatusValue | undefined = !j.enabled
              ? { text: t('statusDisabled'), state: 'inactive' }
              : unscheduled.has(j.name)
                ? { text: t('statusUnscheduled'), state: 'attention' }
                : retiredTargets.has(j.name)
                  ? { text: t('targetDeleted'), state: 'attention' }
                  : j.paused
                    ? { text: t('paused'), state: 'inactive' }
                    : j.running
                      ? { text: t('statusRunning'), state: 'running' }
                      : undefined;
            const ready = !status;
            return {
              name: j.name,
              cron: j.cron,
              timeZone: j.timeZone,
              interval: j.interval,
              runAt: j.runAt,
              sessionId: j.sessionId,
              platform: j.platform,
              content: j.content,
              enabled: j.enabled,
              paused: j.paused,
              schedule:
                j.cron ??
                (j.interval
                  ? t('everySeconds', { seconds: j.interval })
                  : j.runAt
                    ? t('oneShot', { at: j.runAt })
                    : t('unset')),
              status: status ?? { text: t('statusReady') },
              nextRun: ready && j.nextRun > 0 ? j.nextRun : undefined,
              lastRun: j.lastRun || undefined,
              runCount: j.runCount,
              lastResult: j.lastResult,
              resumable: j.enabled && j.paused,
              pausable: ready && !!(j.cron || j.interval),
              editable: !configJobNames.has(j.name) && !(j.running && j.runAt),
            };
          }),
      },
      { type: 'actions', actions: ['createJob'] },
    ],
  });

  async function loadDynamicJobs(): Promise<{ jobs: JobConfig[]; onceFired: Map<string, string> }> {
    /** 失败出在读文件这一步（persistPath 的根名写错、文件读不了），文件内容未必有错 */
    let reading = true;
    try {
      let raw: string;
      try {
        raw = (await storage.use.readFile(persistUri, 'utf-8')) as string;
      } catch (err) {
        // 只有「文件不存在」算全新；「未知存储根」等其它失败不能当成空表
        if (isStorageNotFound(err)) return { jobs: [], onceFired: new Map() };
        throw err;
      }
      reading = false;
      const data = JSON.parse(raw);
      // 执行记录有一条不是运行时间也算读不懂：当成没有记录就会把执行过的一次性任务再执行一次
      if (
        !isRecord(data) ||
        !Array.isArray(data.jobs) ||
        !isRecord(data.onceFired) ||
        !Object.values(data.onceFired).every(at => validTime(at))
      ) {
        throw new TextError(t('badShape'));
      }
      const onceFired = new Map(Object.entries(data.onceFired as Record<string, string>));
      const jobs = data.jobs.map((j: unknown): JobConfig => {
        if (
          !isRecord(j) ||
          typeof j.name !== 'string' ||
          !validJobName(j.name) ||
          typeof j.sessionId !== 'string' ||
          typeof j.platform !== 'string' ||
          typeof j.content !== 'string' ||
          (j.enabled !== undefined && typeof j.enabled !== 'boolean') ||
          (j.paused !== undefined && typeof j.paused !== 'boolean') ||
          (j.ownerApproved !== undefined && typeof j.ownerApproved !== 'boolean') ||
          (j.cron !== undefined && typeof j.cron !== 'string') ||
          (j.interval !== undefined &&
            (typeof j.interval !== 'number' || !Number.isFinite(j.interval) || j.interval <= 0)) ||
          (j.runAt !== undefined && typeof j.runAt !== 'string') ||
          (j.targetGeneration !== undefined && (!isSafeInteger(j.targetGeneration) || j.targetGeneration < 0)) ||
          (j.lastTrigger !== undefined && j.lastTrigger !== null && !isSafeInteger(j.lastTrigger)) ||
          (j.timeZone !== undefined && typeof j.timeZone !== 'string')
        )
          throw new TextError(t('badShape'));
        const hasPeople = parsePeople(j.people) !== undefined;
        if (!hasPeople) {
          // 没有名单或写坏的一律降为**匿名**（空名单），绝不补 owner：此处补 owner 即等于给它开一条提权通道。
          // 「创建者未知」不等于「创建者是 owner」。
          logger.use.warn(`持久化任务「${j.name}」没有执行身份（people）或写坏了，已按匿名（最低权限）运行`);
        }
        return {
          name: j.name,
          cron: j.cron,
          interval: j.interval,
          runAt: j.runAt,
          timeZone: j.timeZone,
          sessionId: j.sessionId,
          platform: j.platform,
          people: hasPeople ? (j.people as string[]) : [],
          content: j.content,
          ownerApproved: j.ownerApproved,
          enabled: j.enabled ?? true,
          paused: j.paused,
          targetGeneration: j.targetGeneration ?? 0,
          lastTrigger: j.runAt ? undefined : j.lastTrigger,
        };
      });
      return { jobs, onceFired };
    } catch (err) {
      writes.refuse();
      logger.use.warn(`加载持久化任务失败，本次运行不再写入该文件: ${err}`);
      // 里面的任务全没加载、新改动也不落盘：只记日志用户看不到
      webui.use.notify({
        id: 'jobs-load',
        level: 'error',
        title: t('loadFailedTitle', { uri: persistUri }),
        detail: t(reading ? 'loadFailedReading' : 'loadFailedContent', { error: textOf(err) }),
      });
      return { jobs: [], onceFired: new Map() };
    }
  }

  // ── 发送调度消息 ──

  function canDeliver(rt: JobRuntime, record?: { previous: string | undefined }): boolean {
    const { name, runAt } = rt.config;
    if (runtimes.get(name) === rt && !skipDeletedTarget(rt)) return true;
    // 只撤回这次写入，改期前已执行的那次仍要保留。
    if (record && onceFired.get(name) === runAt) {
      if (record.previous === undefined) onceFired.delete(name);
      else onceFired.set(name, record.previous);
      writes.request();
    }
    return false;
  }

  let disposed = false;
  const deliveries = new Set<Promise<boolean>>();
  /** due 是这次触发的到点时刻：计时器到点的那一轮由调度给出，手动执行与积压后补的就是此刻 */
  async function executeJob(rt: JobRuntime, due = Date.now()): Promise<boolean> {
    if (disposed) return false;
    const delivery = deliver(rt, due);
    if (!rt.config.runAt) return delivery;
    deliveries.add(delivery);
    try {
      return await delivery;
    } finally {
      deliveries.delete(delivery);
    }
  }

  async function deliver(rt: JobRuntime, due: number): Promise<boolean> {
    if (rt.running) return true;
    if (!canDeliver(rt)) return false;

    // 限频按到点时刻比：投递前写盘与开始事件花的时间、计时器晚到的毫秒数都不算进去，周期恰好等于最短间隔的任务每轮照常投递
    const at = Date.now();
    const { name: jobName, lastTrigger } = rt.config;
    if (lastTrigger != null && due - lastTrigger < cfg.limits.minIntervalMinutes * 60_000) {
      // 积压的触发也已到点，此刻都在限频期内，不能留到下一轮结束再投。
      rt.pendingTicks = 0;
      logger.use.warn(`任务「${jobName}」距上次投递不足 ${cfg.limits.minIntervalMinutes} 分钟，跳过本次投递`);
      return false;
    }

    rt.running = 'preparing';
    jobsPage.invalidate();

    const fromConfig = configJobNames.has(jobName);
    const previous = fromConfig && rt.config.runAt ? onceFired.get(jobName) : undefined;
    const once = !!rt.config.runAt && (!fromConfig || (validTime(rt.config.runAt) && previous !== rt.config.runAt));
    const record = once && fromConfig ? { previous } : undefined;
    try {
      if (once) {
        if (writes.refused) {
          if (fromConfig) return false;
          dynamicJobs.delete(jobName);
        } else {
          pendingFires.push(rt.config);
          writes.request();
          await writes.flushed();
          if (!canDeliver(rt, record)) return false;
          if (fromConfig ? onceFired.get(jobName) !== rt.config.runAt : dynamicJobs.has(jobName)) {
            rt.lastResult = t('recordFailed');
            markUnscheduled(jobName, rt.lastResult);
            return false;
          }
        }
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        clearNotice(unscheduled, jobName);
      }
      logger.use.info(`执行任务: ${jobName}`);
      await events.use.emit('scheduler:job:start', jobName);
      if (!canDeliver(rt, record)) return false;

      const message: IncomingMessage = {
        content: rt.config.content,
        sessionId: rt.config.sessionId,
        platform: rt.config.platform,
        source: 'scheduler',
        ownerApproved: rt.config.ownerApproved,
        // 代谁执行：执行守卫按消息的 people 认这一轮的人，从而让 scheduler 触发的 AI 走**建任务那一轮**的人此刻的权限。
        // **只透传，不发明身份**：没有名单或拆不开即空名单（匿名）。这里回填 `webui:console` 就是 owner 快速通道。
        people: parsePeople(rt.config.people) ?? [],
      };

      if (rt.config.lastTrigger !== undefined) {
        // 固定间隔的到点时刻是按上一轮到的时刻估的，计时器按整毫秒计时，偶尔比估的早到 1 毫秒：记两者中早的那个，下一轮才不差这 1 毫秒
        rt.config.lastTrigger = Math.min(due, at);
        writes.request();
      }
      rt.running = 'delivering';
      await events.use.emit('inbound:message', message);

      rt.lastRun = Date.now();
      rt.runCount++;
      rt.lastResult = t('jobHandedOver');
      await events.use.emit('scheduler:job:done', jobName);
      if (once) disableOneShot(rt);
      return true;
    } finally {
      rt.running = false;
      jobsPage.invalidate();
      if (rt.pendingTicks > 0) {
        rt.pendingTicks--;
        void executeJob(rt);
      }
    }
  }

  // ── 估算下次执行时间 ──

  function cronOptions(job: SchedulerJobConfig) {
    const timeZone = job.timeZone?.trim();
    return timeZone ? { timeZone } : undefined;
  }

  function estimateNextRun(job: SchedulerJobConfig): number {
    if (job.runAt) return Date.parse(job.runAt);
    if (job.interval) return Date.now() + job.interval * 1000;
    // checkSchedule 已确认调度方式唯一。时区无效时由订阅失败的提示报出原因。
    try {
      return cronEngine.use.nextFireTime(job.cron!, new Date(), undefined, cronOptions(job)) ?? 0;
    } catch {
      return 0;
    }
  }

  // ── 初始化所有任务 ──

  /** 不会运行的任务的提示与原因（定时任务页的状态与 scheduler_list_jobs 也看它） */
  type Unscheduled = { notice: NoticeHandle; reason: string | TextRef };
  /** cron 订阅不上、固定间隔无效，永远不会运行的任务各一条提示：任务重排或删掉时撤回 */
  const unscheduled = new Map<string, Unscheduled>();
  function clearNotice(notices: Map<string, Unscheduled>, name: string): void {
    notices.get(name)?.notice.clear();
    notices.delete(name);
  }

  /**
   * 这个会话是不是删过、不会再回来：问会话管理（isRetired 跟会话表一起存着，本插件重载、宿主重启之后照样答得出）。会话管理不在时
   * 问不了，按没删过：没有会话管理就没有删除，消息照样按会话 id 交出（第一方的 agent 必需会话管理，本插件又必需 agent，会话管理
   * 不在时本插件也不在）
   */
  function sessionRetired(sessionId: string): boolean {
    return sessionManager.present && sessionManager.use.isRetired(sessionId);
  }
  /** 配置文件里目标会话删过的任务各一条指向配置的提示（见 configTargetRetired）：任务删掉时撤回 */
  const retiredTargets = new Map<string, Unscheduled>();
  /**
   * 目标会话删过没有，删过的到点与立即执行都不执行。动态任务比收下时记下的删过次数与会话管理此刻记的（generationOf，跟会话表
   * 一起存着），不相等即收下之后删过：按调用方给的 id 建档的会话删掉之后按同一个 id 建回来的也认得出，删除那一刻本插件不在也一样。
   * 配置文件里的任务问删过、不会再回来（见 configTargetRetired）。会话管理不在时问不了，按没删过（见 sessionRetired）
   */
  function targetDeleted(rt: JobRuntime): boolean {
    if (configJobNames.has(rt.config.name)) return configTargetRetired(rt);
    return (
      sessionManager.present && sessionManager.use.generationOf(rt.config.sessionId) !== rt.config.targetGeneration
    );
  }
  /**
   * 配置文件里的任务的目标会话是不是删过、不会再回来（{@link sessionRetired}）。启用着的任务的提示跟着答案走：删过的发一条、记一条
   * 告警（已发的不重发），没删过的撤回（换后端之后答案会变）；提示变了，页面随之重取
   */
  function configTargetRetired(rt: JobRuntime): boolean {
    const { name, sessionId, enabled } = rt.config;
    const retired = sessionRetired(sessionId);
    const blocked = retired && enabled;
    if (blocked === retiredTargets.has(name)) return retired;
    if (!blocked) clearNotice(retiredTargets, name);
    else {
      logger.use.warn(`配置文件里的任务 ${name} 指着的会话 ${sessionId} 已删除，到点不执行`);
      retiredTargets.set(name, {
        reason: t('targetDeleted'),
        notice: webui.use.notify({
          id: `target-deleted:${name}`,
          level: 'error',
          title: t('targetDeletedTitle', { name }),
          detail: t('targetDeletedDetail', { sessionId }),
          open: 'config',
        }),
      });
    }
    jobsPage.invalidate();
    return retired;
  }
  /**
   * 到点与立即执行之前问目标会话删没删过（{@link targetDeleted}），删过的这次不执行：动态任务随之删掉（{@link dropDeleted}），
   * 一次性的也一样；配置文件里的任务原因在提示里，每次到点只记调试日志
   */
  function skipDeletedTarget(rt: JobRuntime): boolean {
    if (!targetDeleted(rt)) return false;
    if (configJobNames.has(rt.config.name)) {
      logger.use.debug(`任务 ${rt.config.name} 的目标会话 ${rt.config.sessionId} 已删除，这次不执行`);
    } else dropDeleted([rt]);
    return true;
  }
  /** 发「没有排上」的提示：配置文件里的任务写去配置里改，别的写去定时任务页编辑，带出原因 */
  function markUnscheduled(name: string, reason: string | TextRef): void {
    const fromConfig = configJobNames.has(name);
    unscheduled.set(name, {
      reason,
      notice: webui.use.notify({
        id: `unscheduled:${name}`,
        level: 'error',
        title: t('unscheduledTitle', { name }),
        detail: t(fromConfig ? 'unscheduledInConfig' : 'unscheduledOnPage', { error: reason }),
        open: fromConfig ? 'config' : { page: 'scheduler' },
      }),
    });
  }

  function checkSchedule(job: SchedulerJobConfig, source: 'load' | 'service') {
    const problem = scheduleChoiceProblem(job.cron, job.interval, job.runAt);
    if (problem) return { problem };
    if (job.runAt !== undefined && !validTime(job.runAt)) return { problem: t('invalidTime') };
    if (job.cron !== undefined && !job.cron.trim()) return { problem: t('scheduleMissing') };
    const every = job.cron ? parseEverySeconds(job.cron) : 0;
    // 载入普通 cron 时由订阅校验时区，@every 转为固定间隔后不再订阅。
    const options = job.cron && (source === 'service' || every) && cronOptions(job);
    if (options) {
      try {
        new Intl.DateTimeFormat('en-US', options);
      } catch {
        return { problem: t('invalidZone', options) };
      }
    }
    const interval = every || job.interval;
    return { every, intervalError: interval === undefined ? null : intervalProblem(interval) };
  }

  function initJob(jobCfg: JobConfig, schedule = checkSchedule(jobCfg, 'load')): void {
    const { problem, every, intervalError } = schedule;
    if (problem) markUnscheduled(jobCfg.name, problem);
    if (every) {
      jobCfg.interval = every;
      jobCfg.cron = undefined;
    }

    // 一次性任务不支持暂停。存档里带 paused 时告警并按未暂停处理。
    if (!problem && jobCfg.runAt && jobCfg.paused) {
      logger.use.warn(`任务「${jobCfg.name}」是一次性任务却带 paused，暂停对其无可用语义；已按未暂停处理`);
      jobCfg.paused = false;
    }

    const rt: JobRuntime = {
      config: jobCfg,
      timer: null,
      cronDispose: null,
      lastRun: 0,
      nextRun: problem || intervalError ? 0 : estimateNextRun(jobCfg),
      pendingTicks: 0,
      running: false,
      runCount: 0,
      lastResult: '',
    };

    /** due：这一轮的到点时刻 */
    const tick = (due: number) => {
      if (jobCfg.paused) return;
      if (rt.running) rt.pendingTicks++;
      else void executeJob(rt, due);
    };

    // 固定间隔调度。间隔无效（见 intervalProblem）的不排、发提示：服务入口已当场拒收，这里只剩配置文件与存量文件里的任务
    if (!problem && jobCfg.interval !== undefined && jobCfg.enabled) {
      if (intervalError) {
        logger.use.warn(`任务 ${jobCfg.name} 的固定间隔无效: ${toSource(intervalError)}`);
        markUnscheduled(jobCfg.name, intervalError);
      } else {
        const period = jobCfg.interval * 1000;
        rt.timer = setInterval(() => {
          // 到点时刻是上一轮估的这一轮
          const due = rt.nextRun;
          rt.nextRun = Date.now() + period;
          tick(due);
        }, period);
      }
    }

    // cron 任务：订阅到共享 cron-engine
    if (!problem && jobCfg.cron && jobCfg.enabled) {
      try {
        rt.cronDispose = cronEngine.use.subscribe(
          jobCfg.cron,
          () => {
            // 到点时刻是这一轮所在的整分钟：引擎在整分钟之后几十毫秒到；补跑错过的分钟时按此刻所在的分钟算
            const now = Date.now();
            rt.nextRun = estimateNextRun(rt.config);
            tick(now - (now % 60_000));
          },
          cronOptions(jobCfg),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.use.warn(`任务 ${jobCfg.name} cron 订阅失败: ${reason}`);
        markUnscheduled(jobCfg.name, textOf(err));
      }
    }

    if (!problem && jobCfg.runAt && jobCfg.enabled) {
      const targetMs = rt.nextRun;
      // 每段最多排 RUN_AT_RECHECK_MS，段末墙上时间没到就续排下一段，到了才执行。已过期的（含停机时错过的）排 0ms，下一轮
      // 定时器就执行：与未到点的同记在 rt.timer，清理段一并撤掉，激活后紧接着重载时不会在拆卸之后的旧实例上再执行一次
      const arm = (): void => {
        rt.timer = setTimeout(
          () => {
            if (targetMs > Date.now()) arm();
            else void executeJob(rt);
          },
          Math.max(0, Math.min(targetMs - Date.now(), RUN_AT_RECHECK_MS)),
        );
      };
      arm();
    }

    runtimes.set(jobCfg.name, rt);
    jobsPage.invalidate();
    const scheduleHint = jobCfg.cron
      ? `(cron: ${jobCfg.cron})`
      : jobCfg.interval
        ? `(interval: ${jobCfg.interval}s)`
        : jobCfg.runAt
          ? `(runAt: ${jobCfg.runAt})`
          : '(no schedule)';
    logger.use.info(`任务已注册: ${jobCfg.name} ${scheduleHint}`);
  }

  /**
   * 一次性任务执行完：动态任务执行前已删掉并落盘，这里只撤调度表里的这一条（执行途中同名重建的那条不动），不再写盘；
   * 静态 yaml 任务仅标记 enabled=false
   */
  function disableOneShot(rt: JobRuntime): void {
    const jobName = rt.config.name;
    if (!configJobNames.has(jobName)) {
      if (runtimes.get(jobName) === rt) runtimes.delete(jobName);
      logger.use.info(`一次性任务已执行完毕并删除: ${jobName}`);
      return;
    }
    // 静态配置任务：不删，仅标记 enabled=false（yaml 才是权威源）
    rt.config.enabled = false;
    logger.use.info(`一次性任务已执行完毕并停用（静态）: ${jobName}`);
  }

  // 静态 YAML 任务的「创建者」是编辑配置文件的人——那本身就是 owner 行为，故不写名单时补 owner。
  // **这是全插件唯一允许推断 owner 的地方**：来源是配置文件（只有能写盘的人才改得动），
  // 不是运行时输入。补在此处而非触发时，是为了让「代谁执行」在任务入表那一刻就定死，
  // 触发路径只透传、不再有第二次机会发明身份。YAML 显式写名单则用其值（可降权，写 [] 即匿名）。
  for (const [index, job] of config.jobs.entries()) {
    if (configJobNames.has(job.name)) {
      const title = t('duplicateStatic', { index, name: job.name });
      logger.use.error(toSource(title));
      webui.use.notify({ id: `duplicate-job:${index}`, level: 'error', title, open: 'config' });
      continue;
    }
    configJobNames.add(job.name);
    if (job.people !== undefined && parsePeople(job.people) === undefined) {
      // 写错了一项：写执行身份通常是为了降权，补成 owner 与作者意图相反，丢掉这一项又可能把名单变成别人，所以这条不载入
      logger.use.error(`任务「${job.name}」的 people 有一项不是「平台:账号」（平台与账号都不能空）；这条任务没有载入`);
      webui.use.notify({
        id: `unscheduled:${job.name}`,
        level: 'error',
        title: t('badPeopleTitle', { name: job.name }),
        detail: t('badPeopleDetail'),
        open: 'config',
      });
      continue;
    }
    const resolved = job.people !== undefined ? job : { ...job, people: ['webui:console'] };
    // 一次性任务按「任务名 + runAt」认：记录对得上的执行过了，与本次运行里执行完的一样停用；记录读不出时无从判断执行过没有，
    // 本次运行不安排。改了 runAt 的对不上记录，算新的一次
    const settled = !!job.runAt && job.enabled && (writes.refused || onceFired.get(job.name) === job.runAt);
    if (settled && writes.refused) {
      logger.use.warn(`一次性任务「${job.name}」执行过没有无从判断（持久化文件读不出），本次运行不安排`);
    } else if (settled) {
      logger.use.info(`一次性任务「${job.name}」（runAt: ${job.runAt}）已执行过，不再执行`);
    }
    initJob(settled ? { ...resolved, enabled: false } : resolved);
  }

  // 持久化的动态任务：配置文件里写了的名字归配置文件，那一条没载入也不让同名的动态任务顶上来；
  // 文件里重名的只认第一条
  for (const job of persisted.jobs) {
    if (configJobNames.has(job.name) || dynamicJobs.has(job.name)) {
      logger.use.warn(`持久化任务「${job.name}」重名，已跳过`);
      continue;
    }
    dynamicJobs.set(job.name, job);
    initJob(job);
  }
  if (persisted.jobs.length > 0) {
    logger.use.info(`已加载 ${dynamicJobs.size} 个持久化任务`);
  }

  // ── 注册 scheduler 服务 ──

  function setPaused(name: string, paused: boolean) {
    const rt = runtimes.get(name);
    if (!rt?.config.enabled || rt.config.runAt) return false;
    rt.config.paused = paused;
    if (paused) rt.pendingTicks = 0;
    else if (rt.cronDispose) rt.nextRun = estimateNextRun(rt.config);
    if (dynamicJobs.has(name)) writes.request();
    jobsPage.invalidate();
    logger.use.info(`任务已${paused ? '暂停' : '恢复'}: ${name}`);
    return true;
  }

  /** 名称与调度方式不能收下的抛出原因，不看目标会话；交回调度方式的校验结果 */
  function checkJob(job: JobConfig, replace: boolean) {
    if (disposed) throw new TextError(t('disposed', { name: job.name }));
    if (!validJobName(job.name)) throw new TextError(t('nameEmpty'));
    const existing = runtimes.get(job.name);
    const running = runningOneShot(existing);
    if (running) throw new TextError(running);
    // 配置文件中的任务即使未能载入，也保留名称。
    if (configJobNames.has(job.name)) throw new TextError(t('fromConfig', { name: job.name }));
    if (existing && !replace) throw new TextError(t('duplicateName', { name: job.name }));

    // 替换前先校验调度方式、cron 和固定间隔，校验失败时保留原任务及其定时器。
    const schedule = checkSchedule(job, 'service');
    if (schedule.problem) throw new TextError(schedule.problem);
    if (job.runAt && job.paused) throw new TextError(t('pauseOneShot'));
    if (job.cron) {
      const checked = cronEngine.use.validate(job.cron);
      if (!checked.ok) throw typeof checked.text === 'string' ? new Error(checked.text) : new TextError(checked.text);
    }
    if (schedule.intervalError) throw new TextError(schedule.intervalError);
    return schedule;
  }

  function accept(job: JobConfig, replace: boolean) {
    const schedule = checkJob(job, replace);
    if (sessionRetired(job.sessionId)) {
      throw new TextError(t('targetRetired', { sessionId: job.sessionId }));
    }

    const stored: JobConfig = {
      ...job,
      targetGeneration: sessionManager.present ? sessionManager.use.generationOf(job.sessionId) : 0,
    };
    const existing = runtimes.get(job.name);
    if (existing) dropJob(existing);
    initJob(stored, schedule);
    dynamicJobs.set(job.name, stored);
    writes.request();
  }

  const service: SchedulerService = {
    getJobs() {
      return [...runtimes.values()].map(rt => ({
        name: rt.config.name,
        cron: rt.config.cron,
        timeZone: rt.config.timeZone,
        interval: rt.config.interval,
        runAt: rt.config.runAt,
        sessionId: rt.config.sessionId,
        platform: rt.config.platform,
        content: rt.config.content,
        enabled: rt.config.enabled,
        paused: rt.config.paused === true,
        running: !!rt.running,
        lastRun: rt.lastRun,
        nextRun: rt.nextRun,
        runCount: rt.runCount,
        lastResult: rt.lastResult,
      }));
    },
    pauseJob: name => setPaused(name, true),
    resumeJob: name => setPaused(name, false),
    async triggerJob(name) {
      const rt = runtimes.get(name);
      return rt ? executeJob(rt) : false;
    },
    addJob: job => accept(job, false),
    setJob: job => accept(job, true),
    removeJob(jobName) {
      const rt = runtimes.get(jobName);
      if (disposed || !rt || (rt.config.runAt && rt.running === 'delivering')) return false;
      const persisted = dynamicJobs.has(jobName);
      dropJob(rt);
      if (persisted) writes.request();
      jobsPage.invalidate();
      logger.use.info(`任务已删除: ${jobName}`);
      return true;
    },
  };

  function stopSchedule(rt: JobRuntime) {
    if (rt.timer) clearInterval(rt.timer);
    rt.cronDispose?.();
  }

  /** 撤掉一条任务：停掉计时与 cron 订阅，从调度表与动态任务里摘掉，撤回它的提示。写盘、页面重取与日志由调用方做 */
  function dropJob(rt: JobRuntime): void {
    const { name } = rt.config;
    stopSchedule(rt);
    runtimes.delete(name);
    dynamicJobs.delete(name);
    clearNotice(unscheduled, name);
    clearNotice(retiredTargets, name);
  }

  provide.use(scheduler, service);

  // ── 会话删除：指着它的任务一并清掉 ──

  /**
   * 撤掉目标会话删掉了的动态任务，落盘、页面重取，记一条 info：删会话时叫停会话名下的事（deleted 是删掉的会话），与会话管理上线、
   * 到点、立即执行时问到目标删过的都经这里，发现了就删
   */
  function dropDeleted(rts: readonly JobRuntime[], deleted?: string): void {
    if (rts.length === 0) return;
    for (const rt of rts) dropJob(rt);
    writes.request();
    jobsPage.invalidate();
    logger.use.info(
      deleted === undefined
        ? `目标会话已删除，删掉 ${rts.length} 个定时任务：${rts.map(rt => rt.config.name).join('、')}`
        : `会话 ${deleted} 已删除，删掉它的 ${rts.length} 个定时任务`,
    );
  }
  /** 动态任务（不是配置文件里的） */
  const dynamicOnly = (rts: readonly JobRuntime[]) => rts.filter(rt => !configJobNames.has(rt.config.name));

  /** 指着这些会话的任务 */
  const targeting = (sessionIds: readonly string[]) => {
    const ids = new Set(sessionIds);
    return [...runtimes.values()].filter(rt => ids.has(rt.config.sessionId));
  };
  // 会话名下的定时任务：删会话时由会话管理叫停。数的是删除会撤掉或停下的：动态任务，加上目标会话由会话管理给 id（删掉之后不会
  // 再回来）的、启用着的配置文件里的任务。叫停时动态任务不论是哪种会话的都删掉、落盘（按调用方给的 id 建档的会话，如在会话表里
  // 没有的会话上写设置时建的，删掉之后还能按同一个 id 建回来，指着它的动态任务照样随这次删除删掉）；配置文件里的不改配置文件，
  // 目标删过、不会再回来的到点不执行并提示改目标会话（见 configTargetRetired）。子会话随父会话删掉时各叫一次
  caps.contributions.use.contribute('session:holdings', {
    id: 'jobs',
    label: t('holdingsLabel'),
    count: sessionIds =>
      targeting(sessionIds).filter(
        rt =>
          !configJobNames.has(rt.config.name) ||
          (rt.config.enabled && sessionManager.use.getSession(rt.config.sessionId)?.idGenerated === true),
      ).length,
    async stop(sessionIds) {
      for (const sessionId of sessionIds) {
        const jobs = targeting([sessionId]);
        for (const rt of jobs) if (configJobNames.has(rt.config.name)) configTargetRetired(rt);
        dropDeleted(dynamicOnly(jobs), sessionId);
      }
    },
  });
  // 叫停只在删的那一刻，那时本插件不在（停用、重载、依赖停下）就叫不到。会话管理上线（含本插件激活、它晚到或换了一家）时按它记下的
  // 理一遍（见 targetDeleted）：目标删过的动态任务删掉、落盘，配置文件里的发提示。之后答案变了的（换后端）到点与立即执行时认出来
  // （见 skipDeletedTarget）
  sessionManager.follow(() => {
    dropDeleted(dynamicOnly([...runtimes.values()].filter(targetDeleted)));
  });

  // ── 注册 AI 工具：让 Agent 可以自主创建/管理任务 ──

  const isOwner = (who: TurnPeople) => caps.authority.present && caps.authority.use.meetsLevel(who, 'owner');

  /**
   * 不是 owner 建的任务的上限（配置 limits），超了交回原因：重复的任务相邻两次触发不短于最短间隔（见 shortestGapSeconds），这一轮
   * 每个人名下的任务不超过每人的上限，不是 owner 建的合计不超过合计的上限。这一轮的人都是 owner 时不受限
   */
  function overLimit(job: SchedulerJobConfig, people: TurnPeople): TextRef | undefined {
    const { minIntervalMinutes, perPerson, total } = cfg.limits;
    const gap = shortestGapSeconds(job);
    if (gap !== undefined && gap < minIntervalMinutes * 60) return t('limitInterval', { minutes: minIntervalMinutes });
    const holders = [...runtimes.values()].map(rt => rt.config.people ?? []);
    for (const who of people) {
      const key = identityKey(who.platform, who.userId);
      const count = holders.filter(keys => keys.includes(key)).length;
      if (count >= perPerson) return t('limitPerPerson', { count, max: perPerson });
    }
    const byOthers = holders.filter(keys => !isOwner(parsePeople(keys) ?? [])).length;
    if (byOthers >= total) return t('limitTotal', { count: byOthers, max: total });
    return undefined;
  }

  // 删、停、恢复任务按任务的主人判：说明交给权限的实现列出
  caps.contributions.use.contribute('authority:scope', {
    id: 'job:operate',
    label: t('jobScopeLabel'),
    rule: t('jobScopeRule'),
  });

  tools.use.registerGroup({
    name: 'scheduler',
    label: t('displayName'),
    summary: t('groupSummary'),
    description: '创建、查看和取消定时/周期性自主行动计划',
  });

  tools.use.register({
    groups: ['scheduler'],
    definition: {
      type: 'function',
      function: {
        name: 'scheduler_create_job',
        description:
          '创建一个新的定时/周期/一次性自主行动计划。务必按「用户意图」选择参数：\n' +
          '  - interval=N → 每 N 秒重复执行（循环任务，不会自动停）；\n' +
          '  - delaySeconds=N → N 秒后执行一次后自动停止（「X 分钟后提醒我」用这个）；\n' +
          '  - runAt="2026-05-19T15:46:44+08:00" → 指定 ISO 时间执行一次后停止；\n' +
          `  - cron="0 9 * * *" → 按 cron 周期重复（每天 9 点之类），时刻按服务所在的时区（${Intl.DateTimeFormat().resolvedOptions().timeZone}）算。\n` +
          '四者互斥、必须恰好提供一个。不传 sessionId 和 platform 时，默认使用当前会话。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '任务名称（唯一标识）' },
            cron: {
              type: 'string',
              description: 'Cron 表达式 (分 时 日 月 周)，如 "0 9 * * *" 表示每天9点。循环任务。',
            },
            interval: {
              type: 'number',
              description: '固定间隔秒数，到点重复触发（循环任务，永不停）。要「X 秒后只提醒一次」请用 delaySeconds。',
            },
            delaySeconds: {
              type: 'number',
              description:
                '相对延迟秒数：从现在起 N 秒后执行一次，执行后自动停止。最适合「X 分钟/秒后提醒我」这类自然语言诉求。',
            },
            runAt: {
              type: 'string',
              description: 'ISO 8601 绝对时间，到点执行一次后自动停止。例："2026-05-19T15:46:44+08:00"。',
            },
            sessionId: {
              type: 'string',
              description: '任务消息发往的会话 ID。不传则默认使用当前会话（子会话里必须传）。',
            },
            platform: { type: 'string', description: '目标平台标识。不传则默认使用当前平台。' },
            content: { type: 'string', description: '届时发送给自己的指令/提示内容' },
          },
          required: ['name', 'content'],
        },
      },
    },
    // 建任务 = 让 AI 在未来自主行动，执行身份（这一轮的人）在此固化，到点按他们此刻的权限执行。往目标会话送消息按操作判：
    // 同一棵会话树、当前所在的窗口、同一个场所（如同一个工作区）的会话 0 级；别的会话只限 owner（范围外一律要确认）
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['session:operate'],
    inOrder: true,
    handler: async (args, callCtx) => {
      type CreateArgs = { name: string; content: string; platform?: string; sessionId?: string };
      const { name, content, platform, sessionId: targetId } = args as CreateArgs;
      let schedule: ReturnType<typeof scheduleInput>;
      try {
        schedule = scheduleInput(args);
      } catch (err) {
        return createJobError(err);
      }
      if (schedule.runAt !== undefined && !validTime(schedule.runAt, true))
        return JSON.stringify({ error: 'runAt 必须是 ISO 8601 绝对时间' });
      const target = targetId?.trim();
      const here = sessionManager.present ? sessionManager.use.getSession(callCtx.sessionId) : undefined;
      // 子会话没有窗口，删掉时指着它的任务随之删掉：在子会话里不按默认发回当前会话，要写明目标；根会话的 id 作候选
      if (!target && here?.parentId) {
        const root = rootSessionOf(here, id => sessionManager.use.getSession(id));
        const candidate = root ? `；要发回根会话，sessionId 写 "${root.id}"` : '';
        return JSON.stringify({
          error: `在子会话里建定时任务必须写明目标会话 sessionId：子会话删掉时，指着它的定时任务随之删掉${candidate}`,
        });
      }
      const sessionId = target || callCtx.sessionId;
      // 安全关键：执行身份强制取这次调用那一轮的人（工具调用上下文的 people），不从 args 读取：即使 LLM 在 prompt 中尝试
      // 伪造身份也会被忽略。代人执行的回合（如子代理链、工作流或定时任务驱动的）就是被代的人；没有人的一轮建的任务按
      // 匿名运行，实现权限的自然传递与不可提升
      const job: JobConfig = {
        name,
        ...schedule,
        sessionId,
        platform: platform || callCtx.platform || 'internal',
        people: keysOf(callCtx.people),
        content,
        enabled: true,
      };
      const taken = JSON.stringify({ error: `任务「${name}」已存在` });
      // 写错的、重名的不为它出卡。前面还有没做完的时重名放行之后才看：她改任务是先删掉再按同名建
      try {
        checkJob(job, true);
      } catch (err) {
        return createJobError(err);
      }
      if (!callCtx.queued && runtimes.has(name)) return taken;
      const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, sessionId, 'operate')]);
      if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
      if (runtimes.has(name)) return taken;
      if (!isOwner(callCtx.people)) {
        const over = overLimit(job, callCtx.people);
        if (over) return JSON.stringify({ error: toSource(over) });
        if (!job.runAt) job.lastTrigger = null;
      }
      try {
        service.addJob(job);
      } catch (err) {
        return createJobError(err);
      }
      const scheduleDesc = job.cron
        ? `cron="${job.cron}"`
        : job.interval
          ? `每 ${job.interval}s 重复`
          : `一次性 @ ${formatTimeLabel(Date.parse(job.runAt!), Date.now())}`;
      const note = persistNote();
      return JSON.stringify({
        ok: true,
        message: `任务「${job.name}」已创建 (${scheduleDesc})，目标会话：${job.sessionId} (${job.platform})${note ? `；${toSource(note)}` : ''}`,
      });
    },
  });

  tools.use.register({
    groups: ['scheduler'],
    definition: {
      type: 'function',
      function: {
        name: 'scheduler_list_jobs',
        description:
          '列出定时任务及其状态，支持按名称关键词、启用状态过滤与分页。任务多时务必使用 keyword 或翻页（offset+limit）避免返回过多数据。翻页：下次调用传 offset = 上次 offset + limit，直到返回的 has_more=false。没排上、不会运行的任务带 unscheduled，写明原因。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选：按任务名称子串模糊匹配（不区分大小写）' },
            status: {
              type: 'string',
              enum: ['enabled', 'disabled', 'paused', 'running', 'all'],
              description: '可选：按状态过滤，默认 all',
            },
            limit: { type: 'number', description: '本页最多返回条数，默认 30' },
            offset: { type: 'number', description: '跳过前 N 条用于翻页，默认 0' },
          },
        },
      },
    },
    // 列表包含会话 ID，不含任务正文。
    policy: { level: 2, confirm: false },
    handler: async args => {
      type ListArgs = { keyword?: string; status?: string; limit?: number; offset?: number };
      const { keyword: query, status = 'all', limit: size, offset: start } = args as ListArgs;
      const all = service.getJobs();
      const keyword = query?.trim().toLowerCase();
      const filtered = all.filter(j => {
        if (keyword && !j.name.toLowerCase().includes(keyword)) return false;
        if (status === 'enabled' && !j.enabled) return false;
        if (status === 'disabled' && j.enabled) return false;
        if (status === 'paused' && !j.paused) return false;
        if (status === 'running' && !j.running) return false;
        return true;
      });
      const limit = Math.max(1, Math.floor(size || 30));
      const offset = Math.max(0, Math.floor(start || 0));
      const matched = filtered.length;
      const now = Date.now();
      const jobs = filtered.slice(offset, offset + limit).map(j => {
        const runAt = j.runAt && validTime(j.runAt) ? formatTimeLabel(Date.parse(j.runAt), now) : j.runAt;
        const blocked = unscheduled.get(j.name) ?? retiredTargets.get(j.name);
        return {
          name: j.name,
          schedule: j.cron ?? (j.interval ? `每 ${j.interval}s` : runAt ? `一次性@${runAt}` : '未设置'),
          sessionId: j.sessionId,
          enabled: j.enabled,
          paused: j.paused,
          running: j.running,
          ...(blocked ? { unscheduled: toSource(blocked.reason) } : {}),
          lastRun: j.lastRun ? formatTimeLabel(j.lastRun, now) : null,
          runCount: j.runCount,
        };
      });
      return JSON.stringify({
        total: all.length,
        matched,
        limit,
        offset,
        returned: jobs.length,
        has_more: offset + jobs.length < matched,
        ...(keyword ? { keyword } : {}),
        ...(status !== 'all' ? { status } : {}),
        jobs,
      });
    },
  });

  function registerOperation(
    toolName: string,
    action: 'delete' | 'pause' | 'resume',
    description: string,
    operate: (name: string) => boolean,
  ) {
    const verb = toSource(t(action));
    tools.use.register({
      groups: ['scheduler'],
      definition: {
        type: 'function',
        function: {
          name: toolName,
          description,
          parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: `要${verb}的任务名称` } },
            required: ['name'],
          },
        },
      },
      policy: { level: 'owner', inScope: 0, confirm: false },
      touches: ['job:operate'],
      inOrder: true,
      handler: async (args, callCtx) => {
        const name = args.name as string;
        const before = runtimes.get(name);
        // 前面还有没做完的时，没有的可能正是它们要建的：按这一轮的人建的交判定，轮到时再看
        if (before || callCtx.queued) {
          const verdict = await callCtx.approveFor([
            jobJudgment(before ? before.config.people : keysOf(callCtx.people)),
          ]);
          if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
        }
        const rt = runtimes.get(name);
        // 判的是原来的那个，或这一轮的人建的；现在的这个不是的不动
        if (rt && rt !== before && (before || !withinScope(callCtx.people, jobJudgment(rt.config.people))))
          return JSON.stringify({ error: '任务已变化，请重新查看后操作' });
        const ok = operate(name);
        if (ok) {
          const receipt = `已${verb}`;
          return JSON.stringify({ ok, message: action === 'resume' ? receipt : toSource(stopReceipt(name, receipt)) });
        }
        const message = action === 'delete' ? runningOneShot(rt) : pauseFailure(rt, action);
        return JSON.stringify({ error: message ? toSource(message) : '任务不存在' });
      },
    });
  }

  registerOperation('scheduler_remove_job', 'delete', '删除一个定时任务。', service.removeJob);
  registerOperation(
    'scheduler_pause_job',
    'pause',
    '暂停一个正在运行的定时任务。暂停后任务不会被触发，但保留配置，可随时恢复。一次性任务（runAt / delaySeconds）不能用本工具暂停：要改时间就先用 scheduler_remove_job 删掉，再用 scheduler_create_job 按新时间建；不要了就删除。',
    service.pauseJob,
  );
  registerOperation('scheduler_resume_job', 'resume', '恢复一个已暂停的定时任务。', service.resumeJob);

  // ── 清理 ──

  lifecycle.use.onDispose(async () => {
    disposed = true;
    // 已开始的一次性投递可能已经记账，保留到投递结束，让 canDeliver 仍能辨认这一次。
    for (const [name, rt] of runtimes) {
      stopSchedule(rt);
      if (!rt.config.runAt || !rt.running) runtimes.delete(name);
    }
    await Promise.allSettled(deliveries);
    runtimes.clear();
    // 等排队中的写盘落定再结束拆卸：否则重启时新实例读到的文件还没有这次改动，app.stop() 返回后也仍有写在飞
    await writes.flushed();
  });

  logger.use.info(`定时任务调度器已启动 (${runtimes.size} 个任务)`);
}

// ──────────── 辅助函数 ────────────

const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 名单存成 `平台:账号` 列表，parsePeople 拆回 */
const keysOf = (people: TurnPeople) => people.map(who => identityKey(who.platform, who.userId));

/**
 * 对一个任务做的事（删、停、恢复）的判定：建它的那一轮的人都是主人，这一轮的人都在主人里才在范围内（api-authority 的
 * withinScope）；没有人建的没有主人，在范围外
 */
function jobJudgment(people: readonly string[] | undefined): Extract<Judgment, { ok: true }> {
  const [first, ...rest] = parsePeople(people) ?? [];
  return { ok: true, inRange: false, ...(first && { holders: [first, ...rest] }) };
}

/**
 * 重复的任务相邻两次触发最短隔多少秒，一次性的与写错的（由收下时拒）没有：固定间隔与 @every 就是间隔；cron 由分钟与小时两栏算，
 * 取同一小时里相邻两个分钟的差，与相邻两个小时（含 23 点到次日 0 点）之间跨整点的一段。日与星期只会让两次触发隔得更远，不看：
 * 这里按钟面时间估算，不计夏令时跳变或补发。实际投递前再按时间戳核对间隔。
 */
function shortestGapSeconds(job: Pick<SchedulerJobConfig, 'interval' | 'cron'>): number | undefined {
  if (job.interval) return job.interval;
  if (!job.cron) return undefined;
  const every = parseEverySeconds(job.cron);
  if (every > 0) return every;
  const [minuteField, hourField] = normalizeCronExpr(job.cron)?.split(/\s+/) ?? [];
  if (hourField === undefined) return undefined;
  const minutes = [...parseCronField(minuteField, 0, 59)].sort((a, b) => a - b);
  const hours = [...parseCronField(hourField, 0, 23)].sort((a, b) => a - b);
  if (minutes.length === 0 || hours.length === 0) return undefined;
  const within = minutes.slice(1).map((m, i) => m - minutes[i]);
  const span = minutes[minutes.length - 1] - minutes[0];
  const across = hours.map((h, i) => ((hours[(i + 1) % hours.length] - h + 23) % 24) * 60 + 60 - span);
  return Math.min(...within, ...across) * 60;
}

/**
 * 把存的名单（`平台:账号` 列表）拆回身份。不是字符串列表、或有一项拆不出不为空的平台与账号时给 undefined：丢掉拆不开的那一项
 * 会把名单变成别人（剩下的可能正好是 owner），所以整份不认
 */
function parsePeople(value: unknown): UserIdentity[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const people = value.map(key => (typeof key === 'string' ? parseIdentityKey(key) : undefined));
  return people.every((who): who is UserIdentity => who !== undefined && who.platform !== '' && who.userId !== '')
    ? people
    : undefined;
}

export function resolveConfig(cfg: ConfigOf<typeof configSchema>): SchedulerConfig {
  return {
    jobs: cfg.jobs.map(j => {
      const name = j.name ?? 'unnamed';
      if (!validJobName(name)) throw configError(t('nameEmpty'));
      return { ...j, name, sessionId: j.sessionId ?? `scheduler::${name}`, ownerApproved: true };
    }),
    persistPath: resolvePersistPath(cfg.persistPath),
  };
}

/** persistPath 只接受 storage URI；留空用 schema 默认值，其它写法拒绝激活。 */
function resolvePersistPath(input: string): string {
  const s = input.trim();
  if (!s) return configSchema.persistPath.default;
  if (!isStorageUri(s)) {
    throw configError(t('badPersistPath', { value: s }));
  }
  return s;
}

// ----- 事件类型（declaration merging）-----
declare module '@aalis/api-events' {
  interface EventMap {
    /** 任务开始执行 */
    'scheduler:job:start': [jobName: string];
    /** 任务的消息已交出（投递是发出即走，之后回复成没成看不到） */
    'scheduler:job:done': [jobName: string];
  }
}
