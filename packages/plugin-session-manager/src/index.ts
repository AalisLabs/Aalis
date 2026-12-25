import { basename, isAbsolute } from 'node:path';
import { agent } from '@aalis/api-agent';
import { originTurnOf } from '@aalis/api-authority';
import type {} from '@aalis/api-checkpoint'; // 加载 checkpoint:state 贡献点的键
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { parseWindowKey, windowKey } from '@aalis/api-gateway';
import { type HookContextMap, hooks } from '@aalis/api-hooks';
import { i18n, outputLanguageFor } from '@aalis/api-i18n';
import { type LLMUsageEvent, llm, resolveLLMModel } from '@aalis/api-llm';
import { sessionAttachments } from '@aalis/api-media';
import { historyCleared, type MemoryService, type MetadataOp, memory, visibleText } from '@aalis/api-memory';
import {
  getPlatformAdapters,
  type PlatformAdapter,
  platform,
  resolvePlatformBySession,
  resolveSessionType,
  sessionTypesOf,
} from '@aalis/api-platform';
import {
  ACCESS_UNKNOWN,
  type AccessAction,
  type AccessTarget,
  type AccessVerdict,
  type NewSessionFields,
  type OriginChat,
  type PlaceInfo,
  type RoomAddress,
  roomAddressOf,
  roomKey,
  rootSessionOf,
  type SessionCreation,
  type SessionInfo,
  type SessionManagerService,
  type SessionPlace,
  type SessionUpdates,
  SURFACE_TYPE,
  sessionKind,
  sessionLabel,
  sessionManager,
  sessionTypeOf,
  type WorkspaceInfo,
} from '@aalis/api-session-manager';
import { type SessionFieldReader, sessionFields } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import type { OptionItem } from '@aalis/api-webui';
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  logger,
  optional,
  ownHostConfig,
  pluginsService,
  provide,
  services,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { asText, TextError, type TextRef, textOf, toSource, truncateParams, withText } from '@aalis/schema-i18n';
import type { FromTurn, IncomingMessage, Message } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { ATTACHMENT_KINDS, createSessionAttachments } from './attachments.js';
import { t } from './texts.js';

// ===== 配置 =====

/** 读范围与自动带进来的会话里代表全部「平台:类型」的那一项（含以后才接上的平台与类型） */
const ALL_SCOPES = '*';
/** 两项的可选项来源：读范围只列多方的类型（一对一窗口与 owner 的面只有同一个场所的在范围内，勾不勾不改结果），自动带进来的列全部类型 */
const MULTI_PARTY_TYPES_SOURCE = 'session-types-multi-party';
const SESSION_TYPES_SOURCE = 'session-types';

// 读别的会话（canAccess）的范围与自动带进来的会话：按会话字段，按读的一方所在的会话生效。各是一组「平台:类型」，`*` 是全部；
// 坏值原样交来，按一项不勾
const configSchema = defineConfig({
  readScope: {
    type: 'multiselect',
    label: t('readScopeLabel'),
    default: [ALL_SCOPES],
    dynamicOptions: MULTI_PARTY_TYPES_SOURCE,
    onInvalid: 'error',
    session: { prominence: 'common' },
  },
  passiveScope: {
    type: 'multiselect',
    label: t('passiveScopeLabel'),
    default: [ALL_SCOPES],
    dynamicOptions: SESSION_TYPES_SOURCE,
    onInvalid: 'error',
    session: { prominence: 'common' },
  },
  attachments: {
    label: t('attachmentsLabel'),
    fields: {
      retentionDays: {
        type: 'number',
        label: t('retentionDaysLabel'),
        description: t('retentionDaysDescription'),
        default: 90,
        min: 0,
        onInvalid: 'error',
      },
      maxTotalMB: {
        type: 'number',
        label: t('maxTotalMBLabel'),
        description: t('maxTotalMBDescription'),
        default: 0,
        min: 0,
        onInvalid: 'error',
      },
      intervalHours: {
        type: 'number',
        label: t('intervalHoursLabel'),
        description: t('intervalHoursDescription'),
        default: 1,
        min: 1,
        // 按它定时：定时器最长 2^31−1 毫秒（约 596 小时），更长的会被当成 1 毫秒、反复触发；一周够用
        max: 168,
        onInvalid: 'error',
      },
    },
  },
});

/** 会话附件的种类在 /clear 里的显示名与结果行里的称呼（字典键） */
const ATTACHMENT_TEXTS = {
  image: ['clearTypeImage', 'kindImage'],
  audio: ['clearTypeAudio', 'kindAudio'],
  video: ['clearTypeVideo', 'kindVideo'],
  file: ['clearTypeFile', 'kindFile'],
} as const;

// ===== 常量 =====

/** 会话表、场所记录与删过的会话 id 在记忆后端元数据里的命名空间 */
const SESSIONS = 'sessions';
const PLACES = 'places';
/** 删过、不会再回来的会话 id（isRetired）：键是会话 id，内容为空 */
const RETIRED = 'sessions-retired';
/** 各会话开始删除的次数（generationOf）：键是会话 id，内容为 `{ times }`，times 是正整数 */
const DELETIONS = 'sessions-deletions';
/** 必填字段不对、没有载入的记录移到 `<命名空间>-rejected`：留在原处会被之后同键的建档整条覆盖 */
const REJECTED_SUFFIX = '-rejected';
/** 工作区的场所键前缀；默认工作区的 id 为 default */
const WORKSPACE_PREFIX = 'workspace:';
const DEFAULT_WORKSPACE = 'default';
const DEFAULT_PLACE: SessionPlace = Object.freeze({
  kind: 'workspace',
  key: `${WORKSPACE_PREFIX}${DEFAULT_WORKSPACE}`,
});
/** 读会话表失败后的重试间隔（毫秒）；用尽之后按最后一档的间隔接着读，直到读出来 */
const LOAD_RETRY_DELAYS = [1000, 3000, 10_000];
/** 重试用尽之后接着读的间隔（毫秒）：重试间隔的最后一档 */
const REREAD_DELAY = LOAD_RETRY_DELAYS[LOAD_RETRY_DELAYS.length - 1];
/** 最近一轮出错原因最多留多少字 */
const ERROR_MAX = 200;

// ===== 辅助函数 =====

/** 等待 ms 毫秒，signal 中止时提前返回。不用 node:timers/promises：全局定时器测试里能用假时钟推进 */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

// ===== SessionManager 实现 =====

/**
 * SessionManager 用到的能力：落盘的 memory、会话事件、memory:clear 钩子、标题生成的 LLM 与输出语言、中止读表重试的 lifecycle，
 * 房间建档时取类型声明、解析接管房间的适配器实例的 platform，取别的会话时看在不在的会话设置（sessionFields），与删除时叫停会话名下
 * 的事的贡献点（contributions）
 */
type ManagerCaps = Pick<
  Caps,
  | 'memory'
  | 'events'
  | 'hooks'
  | 'logger'
  | 'llm'
  | 'i18n'
  | 'agent'
  | 'lifecycle'
  | 'platform'
  | 'sessionFields'
  | 'contributions'
>;

/** 回合的结局（api-agent 的 agent:turn:after） */
type TurnOutcome = HookContextMap['agent:turn:after']['outcome'];

/** 场所记录：显示名、插件的扩展元数据、附加目录与项目工作区的目录 */
interface PlaceRecord extends PlaceInfo {
  /** 目录的真实路径：只有项目工作区带 */
  root?: string;
  createdAt: number;
  updatedAt: number;
}

/** 存在记忆后端元数据里的两张表 */
type Table = typeof SESSIONS | typeof PLACES;

/** 从一个后端读出来的会话表、场所记录、删过的会话 id 与各会话删过的次数 */
interface Loaded {
  sessions: Map<string, SessionInfo>;
  places: Map<string, PlaceRecord>;
  retired: Set<string>;
  deletions: Map<string, number>;
}

/** 一次删除沿开始时的会话表下行。换表快照没有包含的后续删除单独写回这一家。 */
interface Removal {
  sessions: Map<string, SessionInfo>;
  generations: Map<string, number>;
  removing: Map<string, { parentId?: string; done: Promise<void> }>;
  memory: MemoryService;
  pending: MetadataOp[];
  parents: Set<SessionInfo>;
  failures: unknown[];
}

/** 在做的一件事：管到哪个会话（没有时管全部），做完时兑现（成败都算） */
interface Ongoing {
  sessionId?: string;
  done: Promise<unknown>;
}

/** 把 work 记进 ongoing，做完去掉 */
function track<T>(ongoing: Set<Ongoing>, sessionId: string | undefined, work: Promise<T>): Promise<T> {
  const entry: Ongoing = { sessionId, done: Promise.allSettled([work]).then(() => ongoing.delete(entry)) };
  ongoing.add(entry);
  return work;
}

class SessionManager implements SessionManagerService {
  private sessions = new Map<string, SessionInfo>();
  /** 场所记录：键 → 记录。与会话表一同加载与落盘 */
  private places = new Map<string, PlaceRecord>();
  private caps: ManagerCaps;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  /** 在途的那一批落盘，落定（成败都算）时兑现；没有在途的时为 undefined（见 {@link persist}） */
  private flushing: Promise<void> | undefined;
  /**
   * shutdown 开始刷盘时置真：之后的改动不再排落盘定时器（本激活已关掉，不另起新的落盘）。等着在途那一批的收尾不受它管：
   * 停机等到上限不再等时它仍在等，那一批落定后照样写一次
   */
  private closed = false;
  /**
   * 本进程显式删除、尚未落盘的记录（墓碑），按表分开。persist 写全量快照，但只删这些键，不按「后端有、内存无」清扫：
   * 后端里还可能有本进程没读到的记录，按差集清扫会把它们当孤儿删掉。每条墓碑带令牌，提交成功后只清掉
   * 提交时那一版，提交期间再删的保留到下一次。换后端时墓碑随旧表一起作废。
   */
  private deleted: Record<Table, Map<string, symbol>> = { [SESSIONS]: new Map(), [PLACES]: new Map() };
  /**
   * 会话表所在的 memory 实例：跟随 memory 胜者。换人时先把旧表的未落盘变更写回旧实例，再从新实例读表整体替换
   * （换后端即换库，不跨后端合并）。新表加载完成前仍指向旧实例，落盘不会把旧表写进新后端；加载窗口里的改动
   * 在换表时写回旧实例，旧的那一条登记已撤回的（卸载、停用、重载）写回失败、这些改动丢掉。读表重试用尽、还没读出来时为 undefined：
   * 空表不能当作权威，否则落盘会用新建的空白记录覆盖后端原记录。
   */
  private store: { memory: MemoryService; writeBack?: Promise<void> } | undefined;
  /** 最近一次挂接的加载（读出来，或重试用尽、换成空表）；apply 等它完成再对外提供服务 */
  loading: Promise<void> = Promise.resolve();
  /** 重试用尽之后接着读的那一轮（见 {@link reread}），读出来或被中止时落定；挂接的清理等它 */
  private rereading: Promise<void> = Promise.resolve();
  /** 已告警过的问题（坏数据、声明里没有的类型名）：同一处只告警一次 */
  private readonly warned = new Set<string>();
  /**
   * openRoom 建的档还没落定的会话（记录写进后端、session:created、窗口的场所记录与所属实例），兑现为能不能往这个会话里写
   * （见 roomSettled）：这期间这个会话的入站等它落定
   */
  private readonly opening = new Map<string, Promise<boolean>>();
  /**
   * openRoom 登记了、还在落定的房间记录 → 它登记之后取快照的第一批落盘（提交的 Promise；还没有时为 undefined），记录还在会话表里时
   * 这一批就写着它。落定只等这一批（见 {@link written}）：每个房间落定时各发一批的话，上一个房间落定时建场所记录又置了 dirty，
   * 陆续到的 N 个新房间排成 N 批全表快照，后到的等前面的每一批。
   * 这些记录在会话表里（落盘写它，同一地址再来找或建交回它，删除与换表照常摘掉它），但不对外：getSession、listSessions、findRoom
   * 都没有它，场所改名、改附加目录也不给它发 session:updated。落定在写盘落定之后、发建档通知之前去掉它，没写进的同时从会话表里
   * 撤回：别人看到的会话与收到的事件都在建档通知之后，撤回时没有别人已经看到的要收回
   */
  private readonly unwritten = new Map<SessionInfo, Promise<void> | undefined>();
  /**
   * 正在取消登记的工作区（场所键），从 removeWorkspace 开始到它落定：这期间在它里面建根会话、再取消一次、再登记它的目录都被拒；
   * 记录要等删完会话树才删，读取照样看得到它
   */
  private unregistering = new Set<string>();
  /** 会话从摘掉到清完数据期间，记录直属父会话和清理完成信号。删父会话、同 ID 补建与入站等 done，永久删除的入站直接放掉。 */
  private removing: Removal['removing'] = new Map();
  /** 关停等整批删除落定，包含后续根会话、工作区记录和换表后的写回。 */
  private readonly removals = new Set<Promise<number>>();
  /**
   * 删过、不会再回来的会话 id（isRetired），从开始删除那一步起记下、一直留着：找或建与新建会话不再交出这些 id，按 id 建档
   * （ensureSession）抛错，带着它们的入站都是删除之前的一代，删除期间与删完之后都在 recordInbound 里放掉，不往删掉的 id 下记东西。
   * 与会话表一同读表、换表与落盘，重新激活、重启之后照样认得。记的是 id 由会话管理给的会话（只看记录上的 idGenerated，没有它的
   * 不记）；按固定 id 建档的会话不记，删掉之后照常按同一个 id 补建，它的入站是新的一代。每删一个占一项，随删除次数一直增加
   * （子会话交回结果后闲置到期就删），落盘只写新增的（见 {@link unsavedRetired}）
   */
  private retired = new Set<string>();
  /**
   * 删过的 id 里还没写进会话表所在后端的：落盘只写这些，写成了的去掉，写失败的留着随下一批写；读表时清空（换成那一家记下的，加载
   * 窗口里新删的随换表时的写回写回旧的那一家）。{@link retired} 只增不删，后端里写成了的不必再写
   */
  private readonly unsavedRetired = new Set<string>();
  /**
   * 各会话开始删除的次数（generationOf），在 remove 里加一，没删过的不在里面。只记删过的 id，一直留着（之后同一 id 再建档也不换回去，
   * 半路上删除之前的一代与记着往后要做的事的一方才认得出来），每个删过的 id 占一项。与会话表一同读表、换表与落盘，重新激活、重启
   * 之后照样；落盘只写变了的（见 {@link unsavedDeletions}）。新会话的 id 避开这里的（见 {@link newId}）
   */
  private generations = new Map<string, number>();
  /**
   * 删过的次数里还没写进会话表所在后端的 id：落盘写这些 id 此刻的次数，写成了、写的期间没再删的去掉，写失败的留着随下一批写；读表时
   * 清空（换成那一家记下的，加载窗口里新删的随换表时的写回写回旧的那一家）
   */
  private readonly unsavedDeletions = new Set<string>();
  /**
   * 在飞的回合：turnId → 所在会话与这一轮的结局（出错、被打断时带原因，被打断时另带这一轮的事实）。agent:turn:before 进出登记
   * 与注销，结局由 agent:turn:after 记下（被拦下的一轮不发它，没有结局）。第一方 agent 同一会话一轮接一轮，契约不限别的实现在同一会话并行几轮，
   * 所以按回合 id 记、会话在最后一轮结束时才收口；回合之外建档的会话按这里有没有回合定初始状态（见 ensureSession）
   */
  private turns = new Map<
    string,
    { sessionId: string; session?: SessionInfo; outcome?: TurnOutcome; error?: string | TextRef; origin?: FromTurn }
  >();
  /** 正在清的消息历史与在做的 betweenClears 的各步：互相等 */
  private readonly clears = new Set<Ongoing>();
  private readonly steps = new Set<Ongoing>();
  /** 正在解析所属实例的会话记录：同一条记录不并发解析，后到的调用不等它、直接返回 */
  private resolving = new WeakSet<SessionInfo>();
  /**
   * 房间地址的键（api-session-manager 的 roomKey）→ 这个地址的房间（同一地址几条记录时取建档最早的那条）：findRoom 用到时按会话表建。
   * 会话表里多了或少了房间（建档、撤回、开始删除）与整个换掉（读表）时作废，下次用到时重建
   */
  private roomIndex: Map<string, SessionInfo> | undefined;
  private readonly lookup = (id: string) => this.sessions.get(id);

  /** scopes 读一方所在会话此刻的读范围与自动带进来的会话（生效值，坏值原样） */
  constructor(
    caps: ManagerCaps,
    private readonly scopes: SessionFieldReader<typeof configSchema>,
  ) {
    this.caps = caps;
  }

  /**
   * memory 胜者的 follow 挂接：从这个实例读会话表与场所记录，整体替换内存里的这份。
   * 返回的清理在换人或关闭时执行：中止读表重试与接着读的等待，等本次加载与接着读落定，再把未落盘的变更写回这个实例。
   */
  attach(instance: MemoryService): () => Promise<void> {
    const detached = new AbortController();
    // 挂上的句柄只活到这次挂载的清理落定；之后的落盘（换人后的加载窗口、停机时的收尾）经钉在这一条登记上的句柄打到这一家，
    // 它撤回之后（含同一个 id 换了新实例）落盘抛错，不写进别的实例。list() 排在最前的就是此刻挂上的这一条
    const target = this.caps.memory.list()[0].use;
    this.loading = this.load(instance, target, AbortSignal.any([detached.signal, this.caps.lifecycle.use.signal]));
    return async () => {
      detached.abort();
      await this.loading;
      await this.rereading;
      this.cancelPersistTimer();
      // 这一家可能已经撤回：清理期间经挂上的句柄落盘
      await this.persist(instance).catch(err => this.caps.logger.use.warn('换后端前落盘会话失败:', err));
    };
  }

  /**
   * 从 memory 元数据加载会话表、场所记录与删过的会话 id，加载完成后以它们为准、以 target 为落盘目标。读表失败按
   * {@link LOAD_RETRY_DELAYS} 重试，其间仍用原来的表与落盘目标；被中止（换人、停机）时这几样都为空且不落盘，也不建 IM 房间（见
   * openRoom）。重试用尽时同样换成空表，再按最后一档的间隔接着读（见 {@link reread}），记一条 error。
   */
  private async load(instance: MemoryService, target: MemoryService, signal: AbortSignal): Promise<void> {
    let loaded: Loaded | undefined;
    let exhausted = false;
    for (let attempt = 0; ; attempt++) {
      try {
        loaded = await this.read(instance);
        break;
      } catch (err) {
        const delay = LOAD_RETRY_DELAYS[attempt];
        if (delay !== undefined && !signal.aborted) {
          this.caps.logger.use.warn(`加载会话数据失败，${delay}ms 后重试:`, err);
          await wait(delay, signal);
          if (!signal.aborted) continue;
        }
        if (signal.aborted) this.caps.logger.use.info('已中止加载会话数据（停用、停机或换后端）');
        else {
          exhausted = true;
          this.caps.logger.use.error(
            `加载会话数据失败，之后每 ${REREAD_DELAY}ms 再读一次。读出来之前会话改动不落盘` +
              '（以免覆盖原有记录），也不建 IM 房间（建了的会话 id 重启之后找不回），聊天平台新来的消息与通知放掉；' +
              '读出来时换上读出来的表，这期间的会话改动不留:',
            err,
          );
        }
        break;
      }
    }
    await this.swap(loaded, target);
    // 换成空表之后才开始：接着读读出来的表不会被这次的空表盖掉
    if (exhausted) this.rereading = this.reread(instance, target, signal);
  }

  /**
   * 重试用尽之后接着读：按最后一档的间隔读，读出来就照 {@link swap} 换上这张表、以 target 为落盘目标；每次失败记 debug（转入时的
   * error 已写明之后怎样）。被中止（换人、停用、停机）时不再读，在途的那一次读完照常换（同 load）。读不出来的这段时间与读表失败时
   * 一样：空表、不落盘、不建 IM 房间；这期间在空表上的改动没有落盘，换表时不留，与重启之后读回后端里的表相同
   */
  private async reread(instance: MemoryService, target: MemoryService, signal: AbortSignal): Promise<void> {
    // 先看中止再等：已中止的信号不再发 abort，等待要等满间隔
    while (!signal.aborted) {
      await wait(REREAD_DELAY, signal);
      if (signal.aborted) return;
      let loaded: Loaded;
      try {
        loaded = await this.read(instance);
      } catch (err) {
        this.caps.logger.use.debug(`再读会话数据失败，${REREAD_DELAY}ms 后再读:`, err);
        continue;
      }
      await this.swap(loaded, target);
      return;
    }
  }

  /** 从这个实例读会话表、场所记录与删过的会话 id；读失败时抛错。会话表的父子关系在这里理顺（见 {@link untangle}） */
  private async read(instance: MemoryService): Promise<Loaded> {
    const sessions = await this.readTable(instance, SESSIONS, '会话记录', storedSession);
    const untangled = untangle(sessions);
    if (untangled.length > 0)
      this.caps.logger.use.warn(
        '会话记录的父子关系成环或对不上，理顺后照常载入（成环的父会话链上各条去掉父会话，按父会话重建子会话列表）：' +
          untangled.join('、'),
      );
    return {
      sessions,
      places: await this.readTable(instance, PLACES, '场所记录', storedPlace),
      retired: new Set((await instance.listMetadata(RETIRED)).map(entry => entry.key)),
      deletions: await this.readDeletions(instance),
    };
  }

  /** 读各会话删过的次数：次数不是正整数的不载入、告警，这个会话按没删过算，下次删它时整条改写 */
  private async readDeletions(instance: MemoryService): Promise<Map<string, number>> {
    const deletions = new Map<string, number>();
    const wrong: string[] = [];
    for (const { key, data } of await instance.listMetadata(DELETIONS)) {
      if (Number.isSafeInteger(data.times) && (data.times as number) > 0) deletions.set(key, data.times as number);
      else wrong.push(key);
    }
    if (wrong.length > 0)
      this.caps.logger.use.warn(`删过的次数不是正整数，没有载入，这些会话按没删过算：${wrong.join('、')}`);
    return deletions;
  }

  /**
   * 换上读出来的表（没读出来的换成空表，不落盘），以 target 为落盘目标。默认工作区的记录不在时补上（随下一次落盘写进后端）
   */
  private async swap(loaded: Loaded | undefined, target: MemoryService): Promise<void> {
    // 加载窗口里旧表的改动：落盘目标此前仍是旧的那一家，换表前取快照，换表后写回。先等在途的那一批落定：它失败时复位的
    // dirty 落在它取快照的这张旧表上，写回才带得上；等完到写回发出之间不再等待，写回时没有别的批在往旧的那一家写
    while (this.flushing) await this.flushing;
    const previous = this.store;
    const pending = previous && this.dirty ? this.snapshot().ops : undefined;
    // 回合登记只属于开始时的会话表，换表后不再参与同名会话的建档和收口。
    this.turns.clear();
    this.removing = new Map();
    this.unregistering = new Set();
    this.sessions = loaded?.sessions ?? new Map();
    this.roomIndex = undefined;
    this.places = loaded?.places ?? new Map();
    this.retired = loaded?.retired ?? new Set();
    this.unsavedRetired.clear();
    this.generations = loaded?.deletions ?? new Map();
    this.unsavedDeletions.clear();
    if (!this.places.has(DEFAULT_PLACE.key)) this.places.set(DEFAULT_PLACE.key, newPlace(DEFAULT_PLACE));
    this.deleted = { [SESSIONS]: new Map(), [PLACES]: new Map() };
    this.dirty = false;
    this.store = loaded ? { memory: target } : undefined;
    if (loaded) this.caps.logger.use.info(`已加载 ${loaded.sessions.size} 个会话、${loaded.places.size} 个场所`);
    if (previous && pending) {
      try {
        previous.writeBack = previous.memory.commitMetadata(pending);
        await previous.writeBack;
      } catch (err) {
        this.caps.logger.use.warn('换后端时写回旧后端失败:', err);
      }
    }
  }

  /**
   * 读会话表和场所表时，先去掉存储用 null 表示的空字段。必填字段不对的记录移到 `<命名空间>-rejected`，先写副本再删原处，
   * 后端不保证整批原子时也不丢记录。可选字段类型不对的去掉这些字段照常载入。两种都告警
   */
  private async readTable<T>(
    instance: MemoryService,
    namespace: Table,
    label: string,
    parse: (key: string, data: Record<string, unknown>) => { record: T; dropped: string[] } | { wrong: string },
  ): Promise<Map<string, T>> {
    const rows = new Map<string, T>();
    const dropped: string[] = [];
    const rejected: Array<{ key: string; data: Record<string, unknown>; field: string }> = [];
    for (const { key, data } of await instance.listMetadata(namespace)) {
      const read = parse(key, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== null)));
      if ('wrong' in read) {
        rejected.push({ key, data, field: read.wrong });
        continue;
      }
      if (read.dropped.length > 0) dropped.push(`${key}（${read.dropped.join('、')}）`);
      rows.set(key, read.record);
    }
    const aside = `${namespace}${REJECTED_SUFFIX}`;
    if (rejected.length > 0) {
      await instance.commitMetadata(
        rejected.flatMap(({ key, data }): MetadataOp[] => [
          { op: 'put', namespace: aside, key, data },
          { op: 'del', namespace, key },
        ]),
      );
      this.caps.logger.use.warn(
        `${label}的必填字段不对，没有载入，原记录已移到 metadata 命名空间 ${aside}：` +
          rejected.map(({ key, field }) => `${key}（${field}）`).join('、'),
      );
    }
    if (dropped.length > 0)
      this.caps.logger.use.warn(`${label}有字段类型不对，去掉这些字段后照常载入：${dropped.join('、')}`);
    return rows;
  }

  private cancelPersistTimer(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  private markDirty(): void {
    this.dirty = true;
    this.schedule();
  }

  /**
   * 首次改动排 1 秒后落盘，期间的改动并入同一批，不重置计时。关停后不排。有一批在途时等它落定，有改动再排（见 {@link persist}），
   * 避免后端提交慢于 1 秒时待提交的批次越积越多。
   */
  private schedule(): void {
    if (this.persistTimer || this.flushing || this.closed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist().catch(err => this.caps.logger.use.warn('持久化会话失败:', err));
    }, 1000);
  }

  /**
   * 持久化到 memory metadata：一次批量提交；有一批在途时等它落定再取快照、发出。
   *
   * 整批提交的原子性按后端分档（见 api-memory 契约）：sqlite/inmemory 真事务，mongodb 只保证按序执行、遇错即停，可能停在
   * 半途；几批之间谁先生效，契约不承诺。所以：
   * - 串行：同一时间只有一批在途，到点的、停机的、换后端前的落盘都等它落定再取快照、发出（换表时写回旧后端的那一次见
   *   load）。两批同时在途时，先发出、后落地的一批会把它快照里已删的记录写回去，后一批成功时墓碑已清，之后不会再删。
   *   在途的那一批一直不落定时，后面的都等着它。
   * - 一批里先删后写：墓碑的 del 都在记录的 put 之前（del 只发给表里已经没有的键，不会与 put 是同一个键）。停在半途、进程
   *   又停了时，少的是还没写到的新记录，不会旧的没删、新的已写（取消登记后马上再登记同一个目录，重启后同一个目录两条登记）。
   * - 幂等、可重试：两张表每次写的是全量快照（不是增量），删除只针对墓碑；失败时 dirty 复位、墓碑保留，下一次落盘把完整状态
   *   重写一遍，前一次的半成品被整体覆盖。删过的 id 与删过的次数只增不删，只写还没写成的，失败时留着随下一批再写。
   * 写入目标缺省取等完之后会话表所在的实例：等的期间可能已经换表，换人窗口里当前胜者可能已是新后端，旧表不能写过去。
   * 落定时在途期间有改动的随后排 1 秒后落盘（在途时不排，见 {@link schedule}）；这一批失败而在途期间没有改动的不另排，等下
   * 一次改动或停机再写。
   */
  async persist(target?: MemoryService): Promise<void> {
    // 几个等着的同时醒来时只有头一个接着发，其余的看到新的在途接着等
    while (this.flushing) await this.flushing;
    if (!this.dirty || !this.store) return;
    this.dirty = false;
    const { ops, tombstones, retired, deletions } = this.snapshot();
    let release!: () => void;
    this.flushing = new Promise<void>(resolve => {
      release = resolve;
    });
    let committed = false;
    try {
      const commit = (target ?? this.store.memory).commitMetadata(ops);
      // 登记之后头一回取快照的、还在落定的房间记录：落定等的就是这一批
      for (const [session, batch] of this.unwritten) if (!batch) this.unwritten.set(session, commit);
      await commit;
      committed = true;
      for (const [table, key, token] of tombstones) {
        if (this.deleted[table].get(key) === token) this.deleted[table].delete(key);
      }
      for (const key of retired) this.unsavedRetired.delete(key);
      // 写的期间又删了一次的，次数变了：留着随下一批写
      for (const [key, times] of deletions) if (this.generations.get(key) === times) this.unsavedDeletions.delete(key);
    } finally {
      // 在途期间有没有改动：在失败复位 dirty 之前取，复位不算
      const changed = this.dirty;
      if (!committed) this.dirty = true; // 失败要能重试，否则这批变更永远落不了盘
      this.flushing = undefined;
      release();
      if (changed) this.schedule();
    }
  }

  /**
   * 全量快照：两张表的墓碑各一条 del 在前，每条记录一条 put 在后（见 {@link persist}），还没写成的删过的 id 与删过的次数各一条 put
   * 在最后，只写不删。它们排在墓碑之后：一批停在半途时，不会已记为删过、记录却还在会话表里（那样按地址找到的是它，之后的入站全被
   * 放掉）
   */
  private snapshot(): {
    ops: MetadataOp[];
    tombstones: Array<[Table, string, symbol]>;
    retired: string[];
    deletions: Array<[string, number]>;
  } {
    const dels: MetadataOp[] = [];
    const puts: MetadataOp[] = [];
    const tombstones: Array<[Table, string, symbol]> = [];
    for (const [namespace, rows] of [
      [SESSIONS, this.sessions],
      [PLACES, this.places],
    ] as const) {
      for (const [key, token] of this.deleted[namespace]) {
        tombstones.push([namespace, key, token]);
        if (!rows.has(key)) dels.push({ op: 'del', namespace, key });
      }
      for (const [key, data] of rows) {
        puts.push({ op: 'put', namespace, key, data: data as unknown as Record<string, unknown> });
      }
    }
    const retired = [...this.unsavedRetired];
    for (const key of retired) puts.push({ op: 'put', namespace: RETIRED, key, data: {} });
    const deletions = [...this.unsavedDeletions].map((key): [string, number] => [key, this.generations.get(key)!]);
    for (const [key, times] of deletions) puts.push({ op: 'put', namespace: DELETIONS, key, data: { times } });
    return { ops: [...dels, ...puts], tombstones, retired, deletions };
  }

  /**
   * 按精确 id 幂等 upsert：命中走 updateSession（emit `session:updated`），未命中以传入 id 建档，建出的记录没有出生平台与创建来源。
   * 固定 id 等同一 id 的删除清完再建档，避免清掉新写的附件。删过的 id（{@link retired}，删除进行中的也是）抛错、不建档：建回来的
   * 记录收不到入站（收录放掉），却在列表里、能挂子会话与写设置
   */
  async ensureSession(id: string, patch: SessionUpdates = {}): Promise<SessionInfo> {
    if (this.retired.has(id)) throw new Error(`会话 ${id} 已删除，不会再回来：不按这个 id 建档`);
    const removing = this.removing.get(id);
    if (removing) return removing.done.then(() => this.ensureSession(id, patch));
    if (!this.sessions.has(id)) {
      const created = this.register(id, patch, {});
      await this.announce(created);
      return created;
    }
    return this.updateSession(id, patch);
  }

  /**
   * 房间建档与原生入站之后的窗口场所记录：会话的场所是窗口时（有出生平台的都是，owner 的 IM 私聊也一样），没有记录就建（显示名取出生平台
   * 给的名字，没有时为场所键），有记录而名字变了就跟着改。建了或改了名，给场所是这个窗口的根会话各发一次
   * session:updated：会话的摘要在生成时取场所的显示名，不说话的群改了名也要刷新
   */
  async noteWindow(sessionId: string, nativeName: string | undefined): Promise<void> {
    const place = this.placeOf(sessionId);
    if (place.kind !== 'window') return;
    const record = this.places.get(place.key);
    if (!record) {
      this.places.set(place.key, newPlace(place, nativeName || place.key));
    } else if (nativeName && record.name !== nativeName) {
      record.name = nativeName;
      record.updatedAt = Date.now();
    } else return;
    this.markDirty();
    await this.announcePlace(place.key);
  }

  /**
   * 场所记录上的显示名或附加目录变了：给场所是它的根会话各发一次 session:updated（会话摘要取场所的显示名，附加目录的
   * 读者据此重取场所）。还没发建档通知的房间不发（见 {@link unwritten}）
   */
  private async announcePlace(key: string): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      if (!session.parentId && !this.unwritten.has(session) && this.placeOf(session.id).key === key) {
        await this.caps.events.use.emit('session:updated', session);
      }
    }
  }

  /**
   * 以传入 id 登记一条新记录（返回时已在会话表里，建档通知见 {@link announce}），fields 是只在建档时写的字段。状态缺省按有没有
   * 回合在跑：有为 active（回合结束时收口），没有为 waiting（指令回复等回合之外的出站不改状态，建成 active 就会一直停在进行中）
   */
  private register(
    id: string,
    patch: SessionUpdates,
    fields: Pick<SessionInfo, 'originPlatform' | 'originChat' | 'idGenerated'>,
  ): SessionInfo {
    const now = Date.now();
    const session: SessionInfo = {
      id,
      name: patch.name || undefined,
      parentId: undefined,
      children: [],
      status: patch.status || 'waiting',
      createdAt: now,
      updatedAt: now,
      metadata: patch.metadata,
      ...fields,
      kind: sessionKind(fields),
    };
    // 注入的回合可能在执行中才首次建档。已经有记录的回合仍归那条记录，不接到同 id 的新会话上。
    for (const turn of this.turns.values()) {
      if (turn.sessionId !== id || turn.session) continue;
      turn.session = session;
      if (!patch.status) session.status = 'active';
    }
    this.sessions.set(id, session);
    if (fields.originChat) this.roomIndex = undefined;
    this.markDirty();
    return session;
  }

  /** 登记好的新记录建档：emit `session:created` */
  private async announce(session: SessionInfo): Promise<void> {
    await this.caps.events.use.emit('session:created', session);
    this.caps.logger.use.info(`会话建档: ${toSource(sessionLabel(session))} (${session.id})`);
  }

  /**
   * 入站的收录，交回要不要往下交：IM 房间由平台适配器经 openRoom 建档，这里不按消息带的 id 建档，按 id 建出的空记录也不补成
   * 房间。带着删过的 id（{@link retired}）的交回 false（删除期间与删完之后一样，重新激活、重启之后也一样，带 source 的也一样）：
   * 找或建与新建会话不再交出这个 id，它们都是删除之前的一代，往下交的话这一轮与存档记在会话表里没有的 id 下，之后没有删除会清
   * 它。别的会话正在删除时先等删除做完，不被这次删除停下、清掉：按固定 id 建档的会话删掉之后照常补建，之后到的是新的一代。
   * openRoom 建的档还没落定的先等它落定（带 source 的一样），没能落盘、落定之前开始删除的交回 false，落定了的按落定之后的记录再走一遍。
   * 之后真人入站（不带 source）落在会话表里有的会话上的：出生平台自己的入站给还没取名的房间补名、更新窗口的显示名（多方取群名、
   * 一对一取对方昵称，缺省不取名：群的首条入站可能是不带群名的戳一戳，不回退到昵称；起过的名字不动），还没记下所属实例的房间再
   * 解析一次。这些都不等，不会拒绝
   */
  recordInbound(msg: IncomingMessage): Promise<boolean> {
    const { sessionId } = msg;
    if (this.retired.has(sessionId)) return Promise.resolve(false);
    const removing = this.removing.get(sessionId);
    if (removing) return removing.done.then(() => this.recordInbound(msg));
    const opening = this.opening.get(sessionId);
    if (opening) return opening.then(settled => settled && this.recordInbound(msg));
    const session = msg.source ? undefined : this.sessions.get(sessionId);
    if (session) this.noteRecorded(session, msg);
    return Promise.resolve(true);
  }

  generationOf(sessionId: string): number | undefined {
    return this.store && (this.generations.get(sessionId) ?? 0);
  }

  isRetired(sessionId: string): boolean {
    return this.retired.has(sessionId);
  }

  /** 按地址找房间：还没发建档通知的不算（见 {@link unwritten}） */
  findRoom(address: RoomAddress): SessionInfo | undefined {
    return this.published(this.roomAt(address));
  }

  /**
   * 按地址找会话表里的房间，还没发建档通知的也算：房间索引作废了先按会话表重建，同一地址几条记录时取 createdAt 小的，相同时取
   * id 按字典序小的
   */
  private roomAt(address: RoomAddress): SessionInfo | undefined {
    if (!this.roomIndex) {
      const index = new Map<string, SessionInfo>();
      for (const session of this.sessions.values()) {
        const recorded = roomAddressOf(session);
        if (!recorded) continue;
        const key = roomKey(recorded);
        const known = index.get(key);
        const first =
          !known ||
          (session.createdAt !== known.createdAt ? session.createdAt < known.createdAt : session.id < known.id);
        if (first) index.set(key, session);
      }
      this.roomIndex = index;
    }
    return this.roomIndex.get(roomKey(address));
  }

  /**
   * 按地址找或建 IM 房间。建档同步登记（返回时记录已在会话表里，房间索引随之作废、下次用到时重建，同一地址再来交回它）；落定在
   * 返回之后（见 {@link settle}），这期间记在 opening 里，这个会话的 recordInbound 与 roomSettled 等它，对外取不到它（见
   * {@link unwritten}）。会话表没读出来时（读出来之前的改动落不了盘）、这个平台的适配器不在时（不知道它的类型声明）抛错、不建
   */
  openRoom(address: RoomAddress): SessionInfo {
    const found = this.roomAt(address);
    if (found) return found;
    if (!this.store) throw new Error('会话表没读出来：不建 IM 房间（建了的会话 id 重启之后找不回）');
    const { platform, selfId, type, targetId } = address;
    const adapter = getPlatformAdapters(this.caps.platform).find(a => a.platform === platform);
    // 适配器不在（停用、重载期间）时不知道这个平台的类型声明：多方标记建档时记下、之后不改，猜错了这个窗口一直按猜的算
    if (!adapter) throw new Error(`平台「${platform}」的适配器不在，不知道它的类型声明：不建 IM 房间`);
    const { multiParty, undeclared } = resolveSessionType(sessionTypesOf(adapter), type);
    const id = this.newId();
    if (undeclared) {
      this.warnOnce(
        `平台「${platform}」没有声明类型「${type}」（${id}）：这个聊天窗口按多方记下。` +
          '适配器要在 sessionTypes 里声明它发出的类型名',
        `type:${platform}:${type}`,
      );
    }
    const originChat: OriginChat = { type, multiParty, ...(selfId === undefined ? {} : { selfId }), targetId };
    const session = this.register(id, {}, { originPlatform: platform, originChat, idGenerated: true });
    this.opening.set(
      id,
      this.settle(session).finally(() => this.opening.delete(id)),
    );
    return session;
  }

  roomSettled(sessionId: string): Promise<boolean> {
    return this.opening.get(sessionId) ?? Promise.resolve(true);
  }

  /**
   * openRoom 建的房间的落定，交回能不能往这个会话里写。先等写着这条记录的那一批落盘写完（见 {@link written}），不等 1 秒合并窗口（换
   * 后端的读表在途时先等它读完：读完换了表的，这条记录随旧表写回旧后端，不在这张表里）；写进了才发 session:created、建窗口的场所
   * 记录（显示名先用场所键，之后随出生平台的入站更新）、解析所属实例，交回 true，从发建档通知起对外取得到它。没写进的撤回这个
   * 房间：从会话表里摘掉，后端里可能写下的一半随下一次落盘删掉，告警，交回 false。写盘期间开始删除的不再发建档通知，交回 false；
   * 落定途中开始删除的同样交回 false。不会拒绝
   */
  private async settle(session: SessionInfo): Promise<boolean> {
    const { id } = session;
    let failure: unknown;
    this.unwritten.set(session, undefined);
    try {
      await this.loading;
      await this.written(session);
    } catch (err) {
      failure = err;
    } finally {
      this.unwritten.delete(session);
    }
    // 写盘期间开始删除的（删除换了它的代号；新房间的 id 不取删过的，代号表里有它即建档之后开始了删除）：不是没写进
    if (this.generations.has(id)) return false;
    if (failure !== undefined || this.sessions.get(id) !== session) {
      if (this.sessions.get(id) === session) this.unlist(id);
      this.caps.logger.use.warn(
        `IM 房间的记录没能写进后端，撤回这个房间 (${id})，等它落定的消息与通知放掉:`,
        failure ?? '换后端时新读的会话表里没有它',
      );
      return false;
    }
    try {
      await this.announce(session);
      await this.noteWindow(id, undefined);
      await this.recordOriginInstance(session);
    } catch (err) {
      this.caps.logger.use.warn(`IM 房间建档之后的通知出错 (${id}):`, err);
    }
    return this.sessions.get(id) === session;
  }

  /**
   * 等这条房间记录登记之后取快照的第一批落盘落定，写失败时以原因拒绝：在途的一批是登记之前取的快照时先等它落定（其间别人发的下一批
   * 可能已取了快照），还没有时发一批（登记时置的 dirty 在取快照或读表换表之前一直在；读表换了表的，这条记录已不在表里，由落定按
   * 会话表判）
   */
  private async written(session: SessionInfo): Promise<void> {
    while (!this.unwritten.get(session) && this.flushing) await this.flushing;
    if (!this.unwritten.get(session)) await this.persist();
    await this.unwritten.get(session);
  }

  /**
   * 新会话的 id：`session-` 加 8 位随机十六进制，撞上会话表里有的、记下删过次数的、记下的删过的 id 就重抽。删过的不再交出：
   * 删除做完之前收录、session:deleted 与清数据按 id 进行，会把同一 id 的新会话的入站放掉、数据清掉；落定也按代号表判建档之后开始的
   * 删除；记下的删过的 id 的入站一律放掉
   */
  private newId(): string {
    let id: string;
    do id = `session-${crypto.randomUUID().slice(0, 8)}`;
    while (this.sessions.has(id) || this.generations.has(id) || this.retired.has(id));
    return id;
  }

  /** 把这条记录从会话表里摘掉：房间索引作废，记墓碑（下一次落盘删掉后端里的这一条），排落盘 */
  private unlist(id: string): void {
    this.sessions.delete(id);
    this.roomIndex = undefined;
    this.deleted[SESSIONS].set(id, Symbol(id));
    this.markDirty();
  }

  /** 会话表里有的会话收到真人入站：出生平台的入站补名、更新窗口的显示名，还没记下所属实例的再解析一次（都不等） */
  private noteRecorded(session: SessionInfo, msg: IncomingMessage): void {
    const chat = session.originChat;
    if (chat && session.originPlatform === msg.platform) {
      const nativeName = chat.multiParty ? msg.groupName : msg.nickname;
      if (nativeName && session.name === undefined)
        this.updateSession(session.id, { name: nativeName }).catch(() => {});
      void this.noteWindow(session.id, nativeName);
    }
    void this.recordOriginInstance(session);
  }

  /**
   * 有出生平台的房间还没记下接管它的适配器实例时，解析并记下，会话列表按它分组；已记下的不改，子会话与 owner 面
   * 会话不记。openRoom 建档落定时解析一次；当时没有适配器认领（适配器没装好、连接还没上来、账号暂时不属于任何实例）的
   * 房间与读表读进来的旧房间，由之后的真人入站调它补记。解析期间会话被删除或换表的不再写回，同一条记录的解析不并发。不会拒绝。
   */
  async recordOriginInstance(session: SessionInfo): Promise<void> {
    if (session.kind !== 'room' || session.originInstance || this.resolving.has(session)) return;
    this.resolving.add(session);
    try {
      const entry = await resolvePlatformBySession(this.caps.platform, session.id, this.caps.logger.use);
      if (!entry || this.sessions.get(session.id) !== session) return;
      session.originInstance = entry.id;
      this.markDirty();
      await this.caps.events.use.emit('session:updated', session);
    } finally {
      this.resolving.delete(session);
    }
  }

  // ---- 对别的会话做事 ----

  canAccess(currentId: string, target: AccessTarget, action: AccessAction): AccessVerdict {
    // 同一会话、同一棵会话树、当前会话所在窗口的地址：在范围内，被动的取法读时能取
    const here: AccessVerdict = { ok: true, inRange: true, passive: action === 'read' };
    const current = rootSessionOf(this.sessions.get(currentId), this.lookup);
    const from = platformOf(current);
    if (typeof target !== 'string') {
      // 当前会话判不出：不知道它在哪个场所，按范围外
      if (!current || from === undefined) return { ok: true, inRange: false, passive: false };
      if (this.placeOf(current.id).key === windowKey(target)) return here;
      return this.judge(currentId, from, `${target.platform}:${target.type}`, action, {
        samePlace: false,
        multiParty: target.multiParty,
      });
    }
    if (currentId === target) return here;
    const root = rootSessionOf(this.sessions.get(target), this.lookup);
    // 同一棵会话树，根会话判不判得出平台都算：两个找不到的根会话（都是 undefined）不算相同
    if (current && current === root) return here;
    const type = sessionTypeOf(root, this.lookup);
    if (!current || !root || from === undefined || type === undefined) return { ok: false, reason: ACCESS_UNKNOWN };
    return this.judge(currentId, from, type, action, {
      samePlace: this.placeOf(current.id).key === this.placeOf(root.id).key,
      multiParty: root.originChat?.multiParty === true,
    });
  }

  /**
   * 写给模型的一段：她能读到哪些会话、别处的哪几类在范围外。别处的会话在不在范围内只看它的「平台:类型」，每类取一个判；别处没有判得出
   * 来历的会话时没有这一段
   */
  readScopeNote(currentId: string): string | undefined {
    const current = rootSessionOf(this.sessions.get(currentId), this.lookup);
    if (!current) return undefined;
    const here = this.placeOf(current.id).key;
    const kinds = new Map<string, boolean>();
    for (const session of this.listSessions({ parentId: null })) {
      const type = sessionTypeOf(session, this.lookup);
      if (type === undefined || kinds.has(type) || this.placeOf(session.id).key === here) continue;
      const verdict = this.canAccess(currentId, session.id, 'read');
      if (verdict.ok) kinds.set(type, verdict.inRange);
    }
    if (kinds.size === 0) return undefined;
    const listed = (inRange: boolean) =>
      [...kinds.keys()]
        .filter(type => kinds.get(type) === inRange)
        .sort()
        .join('、');
    const [open, closed] = [listed(true), listed(false)];
    return (
      `能读到的会话：本会话、同一处（同一个聊天窗口或工作区）的会话${open && `，与别处的这几类：${open}`}。` +
      (closed && `别处的 ${closed} 在范围外，读要人批；一次搜很多会话的工具要在 sessions 里点名才搜它们。`)
    );
  }

  /**
   * 别的会话树或别的窗口的目标：同一个场所的在范围内；别的场所的，读时多方的会话按当前会话的读范围判「平台:类型」key，一对一窗口
   * 与 owner 的面在范围外，操作在范围外。被动的取法按自动带进来的会话判。两项经会话设置按会话读；会话设置不在时不读（读得到的
   * 只有全局层，会放宽某个会话收窄过的范围），按一项不勾
   */
  private judge(
    currentId: string,
    from: string,
    key: string,
    action: AccessAction,
    { samePlace, multiParty }: { samePlace: boolean; multiParty: boolean },
  ): AccessVerdict {
    const values =
      action === 'read' && this.caps.sessionFields.present ? this.scopes.get(currentId, { platform: from }) : undefined;
    return {
      ok: true,
      inRange: samePlace || (multiParty && ticked(values?.readScope, key)),
      passive: ticked(values?.passiveScope, key),
    };
  }

  // ---- CRUD ----

  async createSession(opts?: NewSessionFields, creation?: SessionCreation): Promise<SessionInfo> {
    if (creation && opts?.parentId) throw new Error('建档专用参数只给根会话：子会话按根会话取创建来源与所属工作区');
    const created = creation ? this.creationFields(creation) : {};
    // 子会话的 id 同样由这里给，不带父会话的 id：子会话没有窗口
    const id = this.newId();
    let parent: SessionInfo | undefined;
    if (opts?.parentId !== undefined) {
      parent = this.sessions.get(opts.parentId);
      if (!parent) throw new Error(`父会话不存在：${opts.parentId}`);
    }

    const now = Date.now();
    const session: SessionInfo = {
      id,
      name: opts?.name || undefined,
      title: opts?.title,
      parentId: opts?.parentId,
      children: [],
      status: opts?.status || 'active',
      createdAt: now,
      updatedAt: now,
      inputContext: opts?.inputContext,
      metadata: opts?.metadata,
      idGenerated: true,
      ...created,
      // 子会话的当前目录取父会话此刻的值，之后各改各的
      ...(parent?.currentDir === undefined ? {} : { currentDir: parent.currentDir }),
      kind: sessionKind({ parentId: opts?.parentId }),
    };

    this.sessions.set(id, session);

    // 挂到父会话的 children 下：父会话的子会话列表变了，建档之后再给它发一次 session:updated
    if (parent) {
      parent.children.push(id);
      parent.updatedAt = now;
    }

    this.markDirty();
    await this.caps.events.use.emit('session:created', session);
    if (parent && this.sessions.get(parent.id) === parent) await this.caps.events.use.emit('session:updated', parent);
    this.caps.logger.use.info(`会话创建: ${toSource(sessionLabel(session))} (${id})`);
    return session;
  }

  /**
   * 建档专用参数落成会话字段：工作区要有记录、不在取消登记；默认工作区不记（缺省即默认工作区）。建档不写当前目录：没有值即
   * 场所的主目录
   */
  private creationFields({
    createdFrom,
    workspace = DEFAULT_WORKSPACE,
  }: SessionCreation): Pick<SessionInfo, 'createdFrom' | 'workspace'> {
    const key = `${WORKSPACE_PREFIX}${workspace}`;
    if (!this.places.has(key) || this.unregistering.has(key)) throw new Error(`工作区不存在：${workspace}`);
    return { createdFrom, ...(workspace === DEFAULT_WORKSPACE ? {} : { workspace }) };
  }

  getSession(id: string): SessionInfo | undefined {
    return this.published(this.sessions.get(id));
  }

  /** 对外交出的记录：还没发建档通知的房间不交出（见 {@link unwritten}） */
  private published(session: SessionInfo | undefined): SessionInfo | undefined {
    return session && !this.unwritten.has(session) ? session : undefined;
  }

  listSessions(filter?: { parentId?: string | null }): SessionInfo[] {
    let result = [...this.sessions.values()].filter(s => !this.unwritten.has(s));
    if (filter?.parentId !== undefined) {
      if (filter.parentId === null) {
        result = result.filter(s => !s.parentId);
      } else {
        result = result.filter(s => s.parentId === filter.parentId);
      }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private requireSession(id: string): SessionInfo {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`会话不存在：${id}`);
    return session;
  }

  private async updated(session: SessionInfo): Promise<void> {
    session.updatedAt = Date.now();
    this.markDirty();
    await this.caps.events.use.emit('session:updated', session);
  }

  async updateSession(id: string, updates: SessionUpdates): Promise<SessionInfo> {
    const session = this.requireSession(id);
    if (updates.name !== undefined) session.name = updates.name;
    if (updates.status !== undefined) session.status = updates.status;
    if (updates.metadata !== undefined) session.metadata = { ...session.metadata, ...updates.metadata };
    await this.updated(session);
    return session;
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) await this.removeAll([session]);
  }

  /**
   * 逐个删掉这些会话（各连同下面各级子会话），返回删掉的会话数。删的是开始时认出的这几条记录，不按 id 现取：删一个要等（停回合、
   * 叫停会话名下的事、清数据），轮到某一条时表里这个 id 已经不是它（途中被单独删掉，或删掉之后又按同一个 id 建回来）的跳过。哪一处
   * 抛错都不拦住其余的，全部做完再交出：一处原样交出，几处合成一个挂着给人看的文字的 AggregateError（各级的摊平成一层）。贡献点
   * 服务不在时无法叫停会话名下的事，有要删的会话就抛错，一个都不删
   */
  private async removeAll(sessions: readonly SessionInfo[], workspace?: string): Promise<number> {
    const removal = this.removeTrees(sessions, workspace);
    this.removals.add(removal);
    try {
      return await removal;
    } finally {
      this.removals.delete(removal);
    }
  }

  private async removeTrees(sessions: readonly SessionInfo[], workspace?: string): Promise<number> {
    if (sessions.length > 0 && !this.caps.contributions.present) throw new TextError(t('noHoldings'));
    const { places, store, unregistering } = this;
    const run: Removal = {
      sessions: this.sessions,
      generations: this.generations,
      removing: this.removing,
      memory: store?.memory ?? this.caps.memory.list()[0].use,
      pending: [],
      parents: new Set(),
      failures: [],
    };
    const { pending, failures } = run;
    if (workspace !== undefined) unregistering.add(workspace);
    let removed = 0;
    for (const session of sessions) removed += await this.remove(session, run);
    if (workspace !== undefined) {
      places.delete(workspace);
      unregistering.delete(workspace);
      if (places === this.places) {
        this.deleted[PLACES].set(workspace, Symbol(workspace));
        this.markDirty();
      } else pending.push({ op: 'del', namespace: PLACES, key: workspace });
    }
    // 换表前的删除随快照落盘，换表之后摘掉的记录等快照写完再删，避免快照把它们写回来。
    if (store && pending.length) {
      await store.writeBack?.catch(() => {}); // swap 已报告写回失败
      // 单独清子会话时父会话留在表里，它的子会话列表也随这批写回。
      for (const parent of run.parents) {
        if (run.sessions.has(parent.id))
          pending.push({
            op: 'put',
            namespace: SESSIONS,
            key: parent.id,
            data: parent as unknown as Record<string, unknown>,
          });
      }
      try {
        await store.memory.commitMetadata(pending);
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const text = t('deleteFailed', { count: failures.length });
      throw withText(new AggregateError(failures, text.source), text);
    }
    return removed;
  }

  /**
   * 删掉这一条会话记录连同下面各级子会话，返回删掉的会话数（表里这个 id 已经不是它的算 0）；抛错带会话 id 告警、收进 failures，
   * 自己不抛
   */
  private async remove(session: SessionInfo, run: Removal): Promise<number> {
    const { sessions, generations, removing, failures } = run;
    const { id } = session;
    if (sessions.get(id) !== session) return 0;
    // 摘掉之前取齐仍在表里的子会话。之后不能再挂新子会话，已被别处摘掉的由 removing 记着
    const children = session.children.flatMap(childId => sessions.get(childId) ?? []);

    // 开始删除，同一步：从表里摘掉（父会话的子会话列表变了，删除之后再给它发一次 session:updated）、记为删过、换代号。这之后到的
    // 同一会话的入站，删过的放掉（删完之后也一样：找或建与新建会话不再交出这个 id，带着它的都是旧的一代），按固定 id 建档的等删除
    // 做完，是新的一代（见 recordInbound）；这之前已收录、还在半路上的是旧的一代，网关每个前置相位之前与交给 agent 之前、agent
    // 交给通道之前比代号放掉、不归档
    const parent = session.parentId ? sessions.get(session.parentId) : undefined;
    if (parent) {
      parent.children = parent.children.filter(c => c !== id);
      parent.updatedAt = Date.now();
    }
    const times = (generations.get(id) ?? 0) + 1;
    generations.set(id, times);
    if (sessions === this.sessions) {
      this.unlist(id);
      if (session.idGenerated) {
        this.retired.add(id);
        this.unsavedRetired.add(id);
      }
      this.unsavedDeletions.add(id);
    } else {
      sessions.delete(id);
      if (parent) run.parents.add(parent);
      run.pending.push({ op: 'del', namespace: SESSIONS, key: id });
      if (session.idGenerated) run.pending.push({ op: 'put', namespace: RETIRED, key: id, data: {} });
      run.pending.push({ op: 'put', namespace: DELETIONS, key: id, data: { times } });
    }
    let done!: () => void;
    removing.set(id, { parentId: session.parentId, done: new Promise<void>(resolve => (done = resolve)) });

    // 整个删除交给 agent 的 clearing：它先按住这个会话、停下在跑的一轮并等它收尾，按住到清完，删子会话期间这个会话也不开轮。先删
    // 各级子会话（含活跃子会话），再叫停这个会话名下的事、等它们全部停完，才发事件、清数据：任何一方删文件、清数据之前，这个会话
    // 名下在跑的都已停下，清数据时就不会有中途写回来的。子会话与停不好的抛错收进 failures，不拦住余下的子会话与这个会话自己的
    // 叫停、发事件、清数据、给上一级发 session:updated：这个会话已摘掉，停在半路的话它的数据不清，余下子会话的 parentId 悬空，也
    // 无法再删一次
    let removed = 1;
    const finish = async () => {
      for (const child of children) removed += await this.remove(child, run);
      // 其他删除可能在本次摘掉父会话之前或遍历期间摘掉子会话。只等直属子会话自己清完，不等对方整批，也不接手它的失败。
      for (const child of removing.values()) if (child.parentId === id) await child.done;
      await this.stopHoldings(id, failures);
      await this.caps.events.use.emit('session:deleted', id);
      await this.clearDeletedSessionData(id, run);
    };
    try {
      await (this.caps.agent.present ? this.caps.agent.use.clearing([id], finish, '会话删除') : finish());
    } catch (err) {
      this.caps.logger.use.warn(`会话删除出错 [${id}]:`, err);
      failures.push(err);
    } finally {
      removing.delete(id);
      done();
    }
    if (parent && this.sessions.get(parent.id) === parent) await this.caps.events.use.emit('session:updated', parent);
    this.caps.logger.use.info(`会话删除: ${toSource(sessionLabel(session))} (${id})`);
    return removed;
  }

  /**
   * 叫停这个会话名下的事：`session:holdings` 登记的各份的 stop 一起发，全部落定才返回，没有上限。一份抛错、删除开始之后贡献点服务
   * 才停用（这时叫不到各份）都记一条告警、收进 failures，不拦住删除的其余各步
   */
  private async stopHoldings(id: string, failures: unknown[]): Promise<void> {
    if (!this.caps.contributions.present) {
      this.caps.logger.use.warn(`删除会话时没有贡献点服务，会话名下在跑的事没能停下 [${id}]`);
      failures.push(new TextError(t('holdingsUnstopped')));
      return;
    }
    const holdings = this.caps.contributions.use.collect('session:holdings');
    const settled = await Promise.allSettled(holdings.map(async ({ spec }) => spec.stop([id])));
    settled.forEach((result, at) => {
      if (result.status === 'fulfilled') return;
      this.caps.logger.use.warn(`删除会话时${toSource(holdings[at].spec.label)}没停好 [${id}]:`, result.reason);
      failures.push(result.reason);
    });
  }

  private async clearDeletedSessionData(id: string, { memory, failures }: Removal): Promise<void> {
    const clearData: HookContextMap['memory:clear'] = {
      scope: 'session',
      sessionId: id,
      results: [],
    };
    // 删除途中换了记忆后端的，清掉的是原来那一家的历史，这一行不标 context：按它判的各方（摘要、子会话）管的是新后端里的同名会话
    const type = () => (memory === this.caps.memory.list()[0]?.use ? 'context' : undefined);

    try {
      await this.clearing(id, () =>
        this.caps.hooks.use.run('memory:clear', clearData, async () => {
          try {
            await memory.clearSession(id);
            clearData.results.push({ source: 'memory', type: type(), success: true, message: '会话消息历史已清空' });
          } catch (err) {
            const message = t('historyClearFailed', { error: textOf(err) });
            clearData.results.push({ source: 'memory', type: type(), success: false, message });
          }
        }),
      );
    } finally {
      for (const { source, success, message } of clearData.results) {
        if (success) continue;
        this.caps.logger.use.warn(`会话数据清理失败 [${id}] ${source}: ${toSource(message)}`);
        failures.push(typeof message === 'string' ? new Error(message) : new TextError(message));
      }
    }
  }

  /**
   * 删掉一个会话的全部子会话（连同下面各级），不给 parentId 即删掉全部子会话；会话不在表里时什么都不删。返回这次删掉的会话数
   * （途中别处建的、删的会话不算）
   */
  async deleteChildren(parentId: string | undefined): Promise<number> {
    if (parentId !== undefined && !this.sessions.has(parentId)) return 0;
    const targets = [...this.sessions.values()].filter(s =>
      parentId === undefined ? s.parentId !== undefined : s.parentId === parentId,
    );
    return this.removeAll(targets);
  }

  /** 正在清这个会话的一次；没有在清时没有 */
  private clearOf(sessionId: string): Ongoing | undefined {
    return [...this.clears].find(({ sessionId: id }) => id === undefined || id === sessionId);
  }

  isClearing(sessionId: string): boolean {
    return this.clearOf(sessionId) !== undefined;
  }

  async betweenClears<T>(sessionId: string, step: Promise<T> | (() => Promise<T>)): Promise<T> {
    // 早就在做的当场登记，这次调用不等清空：正在做的那次清空不等它，之后的才等得到它
    if (typeof step !== 'function') return track(this.steps, sessionId, step);
    for (let clear = this.clearOf(sessionId); clear; clear = this.clearOf(sessionId)) await clear.done;
    return track(this.steps, sessionId, step());
  }

  /**
   * 等到管到的会话没有在做的步才登记这次清空，等着的时候新来的步照做，每个会话只这样等一回，步一件接一件的也轮得到。登记之后
   * 还没开始做的步等这次清空；早就在做的照样登记进来，这次清空也等它们：不会互相等，它们不等清空
   */
  async clearing<T>(sessionId: string | undefined, clear: () => Promise<T>): Promise<T> {
    const steps = () => [...this.steps].filter(step => sessionId === undefined || step.sessionId === sessionId);
    const waited = new Set<string | undefined>();
    for (let fresh = steps(); fresh.length > 0; fresh = steps().filter(step => !waited.has(step.sessionId))) {
      for (const step of fresh) waited.add(step.sessionId);
      await Promise.all(fresh.map(({ done }) => done));
    }
    // 没有在做的步与开始清在同一拍：隔一拍的话，agent 恰在这一拍里停下，清理看不到它，不等它的收尾写完
    const idle = async () => {
      for (let rest = steps(); rest.length > 0; rest = steps()) await Promise.all(rest.map(({ done }) => done));
      return clear();
    };
    return track(this.clears, sessionId, idle());
  }

  /**
   * memory:clear 清成了消息历史的，给清到的会话记下此刻。取清完时的不取开始时的：清空期间收到的等清完才进历史，据它补旧消息的
   * 一方不会把它们当成漏收的再补一份
   */
  markCleared(data: HookContextMap['memory:clear']): void {
    if (!historyCleared(data)) return;
    for (const session of this.sessions.values())
      if (data.scope === 'all' || session.id === data.sessionId) session.historyClearedAt = Date.now();
    this.markDirty();
  }

  // ---- 树形操作 ----

  async createChildSession(parentId: string, opts?: Omit<NewSessionFields, 'parentId'>): Promise<SessionInfo> {
    // 带 source 的注入回合（定时任务、工作流）可能落在还没建档的会话上：先按 id 兜底建档再挂子会话，否则派子代理
    // 在这些会话里必败。兜底建档的会话没有来源字段、创建来源与名字；父会话的 id 删过的，兜底建档抛错，子会话不建
    if (!this.sessions.has(parentId)) {
      const parent = await this.ensureSession(parentId);
      if (this.sessions.get(parentId) !== parent) throw new Error(`父会话不存在：${parentId}`);
    }
    return this.createSession({ ...opts, parentId });
  }

  getChildren(parentId: string): SessionInfo[] {
    return this.listSessions({ parentId });
  }

  // ---- 当前目录与附加目录 ----

  /** dir 为 undefined 时回到场所的主目录（回滚对话时用） */
  async setCurrentDir(sessionId: string, dir: string | undefined): Promise<void> {
    const session = this.requireSession(sessionId);
    if (dir === undefined) delete session.currentDir;
    else {
      requireDir(dir);
      session.currentDir = dir;
    }
    this.markDirty();
    await this.caps.events.use.emit('session:updated', session);
  }

  async setExtraRoots(place: SessionPlace, extraRoots: readonly string[]): Promise<void> {
    for (const dir of extraRoots) requireDir(dir);
    const { key } = place;
    const existing = this.places.get(key);
    // 种类要与已有的记录对得上；没有记录的只有窗口能建：它的键不以工作区的前缀开头（读表时同一条规则，对不上的记录读不
    // 回来），还要拆得成窗口键（写的时候另加的：拆不成的给不出主目录）
    const known = existing
      ? existing.kind === place.kind
      : place.kind === 'window' && !key.startsWith(WORKSPACE_PREFIX) && parseWindowKey(key) !== undefined;
    if (!known) throw new Error(`场所不存在：${key}`);
    // 窗口的记录在 IM 房间建档落定时建；还没有记录的窗口（还没有房间的、读表读进来缺记录的）要记的先建上（显示名同建档时的缺省）；
    // 登记着的工作区都有记录
    const record = existing ?? newPlace({ kind: 'window', key }, key);
    this.places.set(key, record);
    if (extraRoots.length > 0) record.extraRoots = [...extraRoots];
    else delete record.extraRoots;
    record.updatedAt = Date.now();
    this.markDirty();
    await this.announcePlace(key);
  }

  // ---- 场所与工作区 ----

  placeOf(sessionId: string): SessionPlace {
    const root = rootSessionOf(this.sessions.get(sessionId), this.lookup);
    if (root?.originPlatform !== undefined) {
      const chat = root.originChat;
      const targetId = chat?.targetId ?? '';
      const key = windowKey({ platform: root.originPlatform, type: chat?.type ?? '', targetId });
      // 聊天窗口缺失或没有目标的坏数据同样是窗口：落进默认工作区会把 owner 给工作区设的值套到房间上
      if (targetId === '') this.warnOnce(`会话 ${root.id} 有出生平台却没有聊天窗口或目标，按窗口 ${key} 算`);
      return { kind: 'window', key };
    }
    if (root?.workspace === undefined) return DEFAULT_PLACE;
    const key = `${WORKSPACE_PREFIX}${root.workspace}`;
    if (this.places.has(key)) return { kind: 'workspace', key };
    this.warnOnce(`会话 ${root.id} 记下的工作区 ${root.workspace} 没有记录，按默认工作区`);
    return DEFAULT_PLACE;
  }

  getPlace(key: string): PlaceInfo | undefined {
    const record = this.places.get(key);
    return record && placeInfo(record);
  }

  listPlaces(): PlaceInfo[] {
    return [...this.places.keys()]
      .sort()
      .sort(defaultFirst)
      .map(key => placeInfo(this.places.get(key)!));
  }

  async updatePlace(key: string, updates: Pick<PlaceInfo, 'metadata'>): Promise<PlaceInfo> {
    const record = this.places.get(key);
    if (!record) throw new Error(`场所不存在：${key}`);
    if (updates.metadata !== undefined) record.metadata = { ...record.metadata, ...updates.metadata };
    record.updatedAt = Date.now();
    this.markDirty();
    return placeInfo(record);
  }

  addWorkspace(root: string): { workspace: WorkspaceInfo; existed: boolean } {
    requireDir(root);
    const existing = [...this.places.values()].find(record => record.root === root);
    // 取消登记做完之前不让同一个目录再登记：两条并存的话，这时落盘、进程又停了，重启后同一个目录就有两个工作区
    if (existing && this.unregistering.has(existing.key)) throw new Error(`这个目录的工作区正在取消登记：${root}`);
    if (existing) return { workspace: workspaceInfo(existing), existed: true };
    const record = newPlace(
      { kind: 'workspace', key: `${WORKSPACE_PREFIX}${crypto.randomUUID()}` },
      basename(root),
      root,
    );
    this.places.set(record.key, record);
    this.markDirty();
    this.caps.logger.use.info(`登记工作区: ${record.name} (${record.key}) ${root}`);
    return { workspace: workspaceInfo(record), existed: false };
  }

  listWorkspaces(): WorkspaceInfo[] {
    return [...this.places.values()]
      .filter(record => record.kind === 'workspace')
      .sort((a, b) => defaultFirst(a.key, b.key) || a.createdAt - b.createdAt)
      .map(record => ({
        ...workspaceInfo(record),
        ...(this.unregistering.has(record.key) ? { unregistering: true as const } : {}),
      }));
  }

  async removeWorkspace(id: string): Promise<void> {
    if (id === DEFAULT_WORKSPACE) throw new Error('默认工作区不能取消登记');
    const key = `${WORKSPACE_PREFIX}${id}`;
    const record = this.places.get(key);
    if (!record || this.unregistering.has(key)) throw new Error(`工作区不存在：${id}`);
    // 先删会话树（场所是这个工作区的根会话，不看状态），再删记录：删的途中记录还在，还没删到的根会话场所不变、不会落到坏数据
    // 上（已摘掉的根会话下还没删到的子会话与单独删一个会话时一样，父会话链断开）；途中在它里面建根会话被拒，要删的根会话不会
    // 多出来。删会话抛错时会话树也已全部从表里摘掉（见 removeAll），记录照样删，错照样交出
    const roots = [...this.sessions.values()].filter(s => !s.parentId && this.placeOf(s.id).key === key);
    const removed = await this.removeAll(roots, key);
    this.caps.logger.use.info(`取消登记工作区: ${record.name} (${key})，删掉 ${removed} 个会话`);
  }

  // ---- 生命周期 ----

  async completeSession(id: string, result?: string): Promise<void> {
    const session = this.requireSession(id);
    if (session.status !== 'archived') session.status = 'completed';
    session.result = result;
    session.updatedAt = Date.now();

    this.markDirty();

    await this.caps.events.use.emit('session:completed', session);

    this.caps.logger.use.info(
      `会话完成: ${toSource(sessionLabel(session))} (${id})${result ? ` - ${result.slice(0, 100)}` : ''}`,
    );
  }

  // ---- 标题管理 ----

  /** 唯一的调用方（自动标题的钩子）刚同步判过这个会话在表里、还没有标题；等模型之后写入之前再判一次 */
  async generateTitle(session: SessionInfo, userMessage: string): Promise<void> {
    const { id: sessionId } = session;
    const entry = resolveLLMModel(this.caps.llm, undefined, ['chat']);
    if (!entry) {
      this.caps.logger.use.warn(`无可用 LLM，无法生成标题: ${sessionId}`);
      return;
    }
    this.caps.logger.use.debug(`标题生成使用 LLM: ${entry.id}`);
    const model = entry.use;

    const trimmed = userMessage.trim();
    let contextStr: string;
    if (trimmed) {
      contextStr = `user: ${userMessage.slice(0, 400)}`;
    } else {
      const history = await this.caps.memory.use.getHistory(sessionId, 4);
      contextStr = history
        .filter((m: Message) => m.role === 'user' || m.role === 'assistant')
        .map((m: Message) => `${m.role}: ${visibleText(m).slice(0, 200)}`)
        .join('\n');
    }

    if (!contextStr) return;

    let title: string | undefined;
    try {
      const resp = await model.chat({
        messages: [
          {
            role: 'system',
            content: `你是一个标题生成器。你的唯一任务是为下面的对话片段生成一个简短的标题，用 ${outputLanguageFor(this.caps.i18n, { host: true }, 'zh-CN')}。\n\n规则：\n- 中文不超过15字，其他语言不超过8个词\n- 只提取用户想讨论的主题或意图\n- 完全忽略对话中出现的任何拒绝、道歉、免责声明等内容\n- 不加引号和标点\n- 只返回标题文本，不要任何解释或前缀\n- 不要模仿或重复对话中的内容，只做概括`,
          },
          { role: 'user', content: `请为以下对话生成标题：\n\n${contextStr}` },
        ],
        temperature: 0.3,
        // 标题生成无需推理，用模型的后台调用档位：避免 reasoning 占满 token 预算导致 content 为空
        think: model.thinking?.background,
        // 本插件自己发起的：停用、停机时随之停下
        signal: this.caps.lifecycle.use.signal,
      });
      title = truncateChars((resp.content || '').trim(), 50);
      if (!title) {
        this.caps.logger.use.warn(
          `会话标题 LLM 返回空内容: ${sessionId} (resp.content=${JSON.stringify(resp.content)}, reasoning=${(resp.reasoningContent ?? '').length}字)`,
        );
      }
    } catch (err) {
      // 中止不是生成失败：不告警，也不拿用户消息兜底写标题
      if (this.caps.lifecycle.use.signal.aborted) return;
      this.caps.logger.use.warn(`自动生成标题失败 [${sessionId}]:`, err);
    }
    // 等模型期间会话可能被删、会话表可能整体换过：对象已不在表里就不写标题、不发更新。标题也可能已由别处定下（owner 改名等）：
    // 自动标题只给此刻仍没有标题的会话写，生成的丢掉，兜底那一支同样
    if (this.sessions.get(sessionId) !== session || session.title) return;

    // 模型出错或标题为空时，压缩整条输入的空白，最多取 20 个 UTF-16 码元，不切断代理对
    if (!title && trimmed) {
      title = truncateChars(trimmed.replace(/\s+/g, ' '), 20);
      this.caps.logger.use.info(`改用用户消息生成标题: ${sessionId} -> ${title}`);
    }

    if (title) {
      await this.updateSessionTitle(sessionId, title);
      this.caps.logger.use.info(`会话标题已生成: [${sessionId}] ${title}`);
    }
  }

  async updateSessionTitle(sessionId: string, title: string): Promise<void> {
    const session = this.requireSession(sessionId);
    session.title = title;
    await this.updated(session);
  }

  /** 同一处只告警一次：key 缺省为这句话本身 */
  private warnOnce(message: string, key = message): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.caps.logger.use.warn(message);
  }

  private hasTurnInFlight(session: SessionInfo): boolean {
    for (const turn of this.turns.values()) if (turn.session === session) return true;
    return false;
  }

  /**
   * 回合开始：登记这一轮，去掉上一轮的结果（这一轮没人交结果时，它不能顶上）；已有记录且不是 active 的翻 active。归档的不翻：
   * 归档是 owner 不想在列表里看到它，她在那里跑一轮不该让它回到列表，只有手动恢复才回来
   */
  beginTurn(id: string, turnId: string): void {
    const session = this.sessions.get(id);
    this.turns.set(turnId, { sessionId: id, session });
    if (!session) return;
    delete session.result;
    if (session.status !== 'active' && session.status !== 'archived') {
      this.updateSession(id, { status: 'active' }).catch(() => {});
    }
  }

  /**
   * 记下这一轮的结局与原因（只有结局为 error、interrupted 时留原因），被打断时另记下由这一轮的输入拼出的这一轮的事实（续做的
   * 一轮据此按这一轮算；发起它的那一轮不进归档，只有这时拿得到），回合结束时用
   */
  recordOutcome({ turnId, outcome, error, inputs }: HookContextMap['agent:turn:after']): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.outcome = outcome;
    // 一句原因：agent 给的可能带上游的整段响应（字符串本身，或文字对象的参数），会随会话落盘、交回派它的会话，截短；空串当作没给
    if ((outcome !== 'error' && outcome !== 'interrupted') || !error) turn.error = undefined;
    else
      turn.error = typeof error === 'string' ? truncateChars(error, ERROR_MAX, '…') : truncateParams(error, ERROR_MAX);
    if (outcome !== 'interrupted') return;
    // 发了 agent:turn:after 的一轮至少有一条输入（这一批都被丢掉时同被拦下，不发它）
    const { platform, userId, people, inbound } = originTurnOf(
      inputs.map(input => input.message) as [IncomingMessage, ...IncomingMessage[]],
    );
    turn.origin = storedFacts({ platform, userId, people, source: inbound?.source, fromTurn: inbound?.fromTurn });
  }

  /**
   * 回合结束：注销这一轮，记下 lastTurn（原因与这一轮的事实有才写），结局为 replied 的另记下她开口的时间。被拦下、没有结局的一轮记为
   * silent，上一轮被停下、被打断的不改：没做完的活不因为后来一句没开成轮就算完了。会话里的最后一轮结束时，仍为 active 的会话
   * （根会话与子会话一样）按这一轮的结局收口：出错为 error，其余为 completed
   */
  endTurn(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (!turn) return;
    this.turns.delete(turnId);
    const { session, outcome, error, origin } = turn;
    if (!session || this.sessions.get(turn.sessionId) !== session) return;
    const endedAt = Date.now();
    const last = session.lastTurn?.outcome;
    if (outcome || (last !== 'aborted' && last !== 'interrupted'))
      session.lastTurn = {
        outcome: outcome ?? 'silent',
        endedAt,
        ...(error !== undefined && { error }),
        ...(origin && { origin }),
      };
    if (outcome === 'replied') session.lastReplyAt = endedAt;
    const settle = session.status === 'active' && !this.hasTurnInFlight(session);
    const status = outcome === 'error' ? 'error' : 'completed';
    this.updateSession(session.id, settle ? { status } : {}).catch(() => {});
  }

  /** 按会话累加一次模型调用的 token：只记已有的会话，不改 updatedAt；记了就发 session:updated */
  recordUsage({ sessionId, inputTokens, outputTokens }: LLMUsageEvent): void {
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (!session) return;
    const { input, output } = session.tokens ?? { input: 0, output: 0 };
    session.tokens = { input: input + inputTokens, output: output + outputTokens };
    this.markDirty();
    void this.caps.events.use.emit('session:updated', session);
  }

  /**
   * 关闭：仍 `active` 的会话收口为 `completed`，清定时器，整批落盘；之后的改动不再排落盘定时器。
   *
   * 会话状态不为关闭另造值：回合结束（含被停下、被打断）既有收口就是 `completed`，被打断的从 lastTurn 看出，
   * 关闭时收口的与那条路径同义，沿用同一状态。
   * waiting / completed / error / archived 不是进行中，原样保留。
   *
   * 回合结束时的收口（{@link endTurn}）在这之前：agent 必需本插件，停机或单独停下本插件时 agent 先关完，停下的那一轮先经钩子
   * 记下结局。这里收的是回合钩子没收口的 active：没装 agent、或回合不经 agent 收尾时的；装了 agent 也有：建会话不给状态时
   * 一建就是 active（createChildSession 建的子会话即是），首轮还没开始就停机的由这里收成 completed。
   *
   * 先等在跑的清空清完：它记下的时刻与它接着删的子会话随这一次落盘。
   */
  async shutdown(): Promise<void> {
    // 还在等各步的清空没登记，它先于这里认出各步做完
    while (this.steps.size + this.clears.size)
      await Promise.all([...this.steps, ...this.clears].map(({ done }) => done));
    while (this.removals.size) await Promise.allSettled(this.removals);
    this.closed = true;
    for (const session of this.sessions.values()) {
      if (session.status !== 'active') continue;
      session.status = 'completed';
      session.updatedAt = Date.now();
    }
    this.cancelPersistTimer();
    this.dirty = true;
    await this.persist();
  }
}

// ===== 工具函数 =====

/** 写成 `YYYY-MM-DD` 的那一天按本机时区的起止：那天 0 点与第二天 0 点的时间戳；写法不对、没有这一天（如 2 月 30 日）的没有 */
function dayOf(text: unknown): { start: number; end: number } | undefined {
  const match = typeof text === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(text) : null;
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])];
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return undefined;
  return { start: date.getTime(), end: new Date(year, month, day + 1).getTime() };
}

/** 一组「平台:类型」里有没有 key：`*` 是全部；不是列表的（坏值、读不到）一项不算 */
function ticked(scopes: unknown, key: string): boolean {
  return Array.isArray(scopes) && (scopes.includes(ALL_SCOPES) || scopes.includes(key));
}

/**
 * 两项范围的可选项：「全部」在最前；平台按名字排，适配器声明了类型的按声明的先后列各类型、归在适配器名下，没声明的与会话表里带
 * 创建来源而没有适配器的（别的接入面建的 owner 的会话）整个平台一项，类型按 SURFACE_TYPE。同一平台有几个适配器时按先登记的。
 * multiPartyOnly 只列多方的类型
 */
function scopeOptions(
  adapters: readonly PlatformAdapter[],
  surfaces: readonly string[],
  multiPartyOnly: boolean,
): OptionItem[] {
  const adapterOf = new Map<string, PlatformAdapter>();
  for (const adapter of adapters) if (!adapterOf.has(adapter.platform)) adapterOf.set(adapter.platform, adapter);
  const platforms = [...new Set([...adapterOf.keys(), ...surfaces])].sort();
  return [
    { value: ALL_SCOPES, label: t('allScopesLabel'), all: true },
    ...platforms.flatMap((platform): OptionItem[] => {
      const adapter = adapterOf.get(platform);
      const label = adapter?.adapterName ?? platform;
      if (!adapter?.sessionTypes?.length)
        return multiPartyOnly ? [] : [{ value: `${platform}:${SURFACE_TYPE}`, label }];
      const group = { id: platform, label };
      return adapter.sessionTypes
        .filter(type => type.multiParty || !multiPartyOnly)
        .map(type => ({ value: `${platform}:${type.name}`, label: type.label ?? type.name, group }));
    }),
  ];
}

/**
 * 判得出的根会话的平台：IM 房间（出生平台加聊天窗口）取出生平台，owner 的面（有创建来源）取创建来源。不在会话表里的、按 id
 * 兜底建档的空记录与只记了出生平台、没有聊天窗口的旧房间记录判不出
 */
function platformOf(root: SessionInfo | undefined): string | undefined {
  if (root?.originPlatform !== undefined) return root.originChat ? root.originPlatform : undefined;
  return root?.createdFrom;
}

/** 新建的场所记录：默认工作区没有名字 */
function newPlace(place: SessionPlace, name?: string, root?: string): PlaceRecord {
  const now = Date.now();
  return { ...place, name, ...(root === undefined ? {} : { root }), createdAt: now, updatedAt: now };
}

function placeInfo({ kind, key, name, metadata, extraRoots }: PlaceRecord): PlaceInfo {
  return {
    kind,
    key,
    name,
    ...(metadata === undefined ? {} : { metadata }),
    ...(extraRoots === undefined ? {} : { extraRoots }),
  };
}

function workspaceInfo({ key, name, root }: PlaceRecord): WorkspaceInfo {
  return { id: key.slice(WORKSPACE_PREFIX.length), name, ...(root === undefined ? {} : { root }) };
}

/** 排序时默认工作区在前，其余不动 */
function defaultFirst(a: string, b: string): number {
  return Number(b === DEFAULT_PLACE.key) - Number(a === DEFAULT_PLACE.key);
}

const SESSION_STATUSES: ReadonlySet<unknown> = new Set<SessionInfo['status']>([
  'active',
  'waiting',
  'completed',
  'error',
  'archived',
]);
const TURN_OUTCOMES: ReadonlySet<unknown> = new Set<NonNullable<SessionInfo['lastTurn']>['outcome']>([
  'replied',
  'silent',
  'aborted',
  'interrupted',
  'error',
]);

const isText = (value: unknown) => typeof value === 'string';
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);
/** 记下的目录都是绝对路径：空串与相对路径会被当成根目录或按进程的当前目录解析。读回与写入同一条规则 */
const isDir = (value: unknown) => typeof value === 'string' && isAbsolute(value);
const isDirList = (value: unknown) => Array.isArray(value) && value.every(isDir);
function requireDir(dir: string): void {
  if (!isDir(dir)) throw new Error(`目录不是绝对路径：${dir}`);
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isName = (value: unknown) => typeof value === 'string' && value !== '';
/** 一轮的事实（lastTurn.origin）：平台是串，名单各项的平台与账号是非空串，发言者与来源可选，发起它的那一轮同形 */
const isFacts = (value: unknown): boolean =>
  isRecord(value) &&
  isText(value.platform) &&
  Array.isArray(value.people) &&
  value.people.every(who => isRecord(who) && isName(who.platform) && isName(who.userId)) &&
  (value.userId === undefined || isText(value.userId)) &&
  (value.source === undefined || isText(value.source)) &&
  (value.fromTurn === undefined || isFacts(value.fromTurn));

/** 一轮的事实存下的样子：没有的项不写键（存储可能把值为 undefined 的键存成 null，读回时对不上形状），发起它的那一轮同样 */
function storedFacts({ platform, userId, people, source, fromTurn }: FromTurn): FromTurn {
  return {
    platform,
    ...(userId !== undefined && { userId }),
    people,
    ...(source !== undefined && { source }),
    ...(fromTurn && { fromTurn: storedFacts(fromTurn) }),
  };
}

/**
 * 会话记录里可选字段的类型。种类载入时重算，不在这里
 */
const OPTIONAL_FIELDS: Record<string, (value: unknown) => boolean> = {
  name: isText,
  title: isText,
  metadata: isRecord,
  inputContext: isText,
  result: isText,
  parentId: isText,
  createdFrom: isText,
  idGenerated: value => typeof value === 'boolean',
  originPlatform: isText,
  originChat: value =>
    isRecord(value) &&
    isText(value.type) &&
    typeof value.multiParty === 'boolean' &&
    isText(value.targetId) &&
    (value.selfId === undefined || isText(value.selfId)),
  workspace: isText,
  currentDir: isDir,
  originInstance: isText,
  lastReplyAt: Number.isFinite,
  lastTurn: value =>
    isRecord(value) &&
    TURN_OUTCOMES.has(value.outcome) &&
    Number.isFinite(value.endedAt) &&
    (value.error === undefined || asText(value.error) !== undefined) &&
    (value.origin === undefined || isFacts(value.origin)),
  tokens: value => isRecord(value) && Number.isFinite(value.input) && Number.isFinite(value.output),
  historyClearedAt: Number.isFinite,
};

function firstWrong(record: Record<string, unknown>, required: Record<string, boolean>) {
  required.createdAt = Number.isFinite(record.createdAt);
  required.updatedAt = Number.isFinite(record.updatedAt);
  return Object.keys(required).find(field => !required[field]);
}

/** 校验会话记录。必填字段不对时返回字段名，整条不载入。可选字段不对时去掉该字段，记在 dropped 里 */
function storedSession(
  key: string,
  record: Record<string, unknown>,
): { record: SessionInfo; dropped: string[] } | { wrong: string } {
  const wrong = firstWrong(record, {
    id: record.id === key,
    children: isTextList(record.children),
    status: SESSION_STATUSES.has(record.status),
  });
  if (wrong) return { wrong };
  const dropped = Object.entries(OPTIONAL_FIELDS)
    .filter(([field, valid]) => record[field] !== undefined && !valid(record[field]))
    .map(([field]) => field);
  for (const field of dropped) delete record[field];
  return { record: record as unknown as SessionInfo, dropped };
}

/** 先断开成环的父链，再按 parentId 重建反向列表。交回父子关系有变动的会话 id */
function untangle(sessions: Map<string, SessionInfo>): string[] {
  const changed = new Set<string>();
  // 每条只走一次：从一条往上走到根会话、不在表里的父会话或走过的会话为止；停在这一趟走过的会话上时，从它起到末尾是一个环
  const walked = new Set<string>();
  for (const start of sessions.values()) {
    const path: SessionInfo[] = [];
    let at: SessionInfo | undefined = start;
    while (at && !walked.has(at.id)) {
      walked.add(at.id);
      path.push(at);
      at = at.parentId === undefined ? undefined : sessions.get(at.parentId);
    }
    const loop = at ? path.indexOf(at) : -1;
    if (loop < 0) continue;
    for (const session of path.slice(loop)) {
      delete session.parentId;
      changed.add(session.id);
    }
  }
  const byParent = new Map<string, Set<string>>();
  for (const session of sessions.values()) {
    session.kind = sessionKind(session);
    const { parentId, id } = session;
    if (parentId === undefined) continue;
    const children = byParent.get(parentId);
    if (children) children.add(id);
    else byParent.set(parentId, new Set([id]));
  }
  for (const session of sessions.values()) {
    // 匹配一项就从集合摘掉，重复项不会再匹配。剩下的按读表次序补在末尾。
    const missing = byParent.get(session.id);
    const kept = session.children.filter(id => missing?.delete(id));
    if (kept.length === session.children.length && !missing?.size) continue;
    session.children = [...kept, ...(missing ?? [])];
    changed.add(session.id);
  }
  return [...changed];
}

/**
 * 读回的场所记录：必填字段不对（含类别与键对不上：工作区的键以 `workspace:` 开头，窗口的不是；项目工作区没有目录或目录不是
 * 绝对路径）时回这个字段名，整条不载入；可选的名字（默认工作区没有）、metadata 类型不对时去掉它，附加目录类型不对或里面有不是绝对路径的同样去掉。目录只有项目工作区带：
 * 窗口与默认工作区的记录带着目录的去掉它
 */
function storedPlace(
  key: string,
  record: Record<string, unknown>,
): { record: PlaceRecord; dropped: string[] } | { wrong: string } {
  const workspace = key.startsWith(WORKSPACE_PREFIX);
  const project = workspace && key !== DEFAULT_PLACE.key;
  const wrong = firstWrong(record, {
    key: record.key === key,
    kind: record.kind === (workspace ? 'workspace' : 'window'),
    // 项目工作区的目录就是它的主目录：没有目录、目录不是绝对路径的项目工作区记录不载入，它下面的会话按所属工作区没有记录算
    root: !project || isDir(record.root),
  });
  if (wrong) return { wrong };
  const dropped = [
    ...(record.name !== undefined && !isText(record.name) ? ['name'] : []),
    ...(!project && record.root !== undefined ? ['root'] : []),
    ...(record.metadata !== undefined && !isRecord(record.metadata) ? ['metadata'] : []),
    ...(record.extraRoots !== undefined && !isDirList(record.extraRoots) ? ['extraRoots'] : []),
  ];
  for (const field of dropped) delete record[field];
  return { record: record as unknown as PlaceRecord, dropped };
}

// ===== 插件入口 =====

const uses = {
  /** 会话档案与消息历史的唯一落点：没有 memory 就没有会话管理 */
  memory,
  /**
   * 删除会话清数据时经它的 clearing 按住这个会话；另为 agent:* 钩子的键类型。agent 必需会话管理：关闭时 agent 先关完、停下的
   * 那一轮先记下结局，本插件才开始关（见 SessionManager.shutdown）
   */
  agent: optional(agent),
  /** 自动标题的模型来源。没有可用的对话模型时不生成标题 */
  llm: optional(llm),
  /**
   * 自动标题的输出语言：取全局语言（读者是 owner），缺席时按中文。plugin-i18n 也以 optional 用会话管理，
   * 两边成可选环
   */
  i18n: optional(i18n),
  /** 房间建档时取平台的类型声明记下聊天窗口（适配器不在时不建档）；解析接管房间的适配器实例（originInstance） */
  platform: optional(platform),
  /**
   * 按会话取读范围与自动带进来的会话；缺席时两项按一项不勾（读不到某个会话收窄过的范围）：同一个场所的仍在范围内、别的场所的在
   * 范围外，被动的只取同一会话、同一棵会话树与当前窗口的地址。
   * plugin-session-settings 以 required 用会话管理：这边可选，读取器的登记随它上线补上
   */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 这个会话选没选读别的会话的工具：选了才把能读到哪些会话写进提示词，缺席时不写 */
  tools: optional(tools),
  /** 会话附件存在它的 attachments 根里；缺席时写附件抛错，清理、保留期与说明什么都不做 */
  storage: optional(storage),
  services,
  /**
   * 当前目录作为会话状态交给检查点；删会话时叫停 session:holdings 登记的各份，缺席时有要删的会话就拒绝删除。登记会话附件的四种清理类型，
   * /clear -t 才选得中，缺席时登记排队
   */
  contributions: optional(contributions),
  /** 登记 /attachments clean（按收到时间段清会话附件），缺席时登记排队 */
  commands: optional(commands),
  config,
  events,
  hooks,
  lifecycle,
  logger,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-session-manager',
  displayName: t('displayName'),
  subsystem: 'session',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { memory, events, hooks, lifecycle, logger, provide } = caps;

  const manager = new SessionManager(caps, caps.sessionFields.use.fields(configSchema, caps));

  // 会话表跟随 memory 胜者：首次挂接即加载；运行中胜者换人时先写回旧后端再读新后端
  memory.follow(instance => manager.attach(instance));
  await manager.loading;
  // 读表（含重试等待）期间停用或停机的，不再发布服务与登记
  lifecycle.use.signal.throwIfAborted();

  // 注册服务
  provide.use(sessionManager, manager, { label: t('displayName') });
  // 当前目录进下一轮的上下文：作为会话状态交给检查点，回滚对话时跟着回去
  caps.contributions.use.contribute('checkpoint:state', {
    id: 'current-dir',
    read: sessionId => manager.getSession(sessionId)?.currentDir,
    write: (sessionId, value) => manager.setCurrentDir(sessionId, value as string | undefined),
  });
  // 读别的会话的范围随「能读到的会话」变，操作别的会话的固定：说明交给权限的实现列出
  caps.contributions.use.contribute('authority:scope', {
    id: 'session:read',
    label: t('scopeReadLabel'),
    rule: t('scopeReadRule'),
    field: 'readScope' satisfies keyof typeof configSchema,
    where: t('scopeWhere'),
  });
  caps.contributions.use.contribute('authority:scope', {
    id: 'session:operate',
    label: t('scopeOperateLabel'),
    rule: t('scopeOperateRule'),
  });
  // 能读到哪些会话写进提示词，这个会话选了读别的会话的工具时才写：工具的说明各会话相同，写不进这个会话的范围。会话级、偶尔才变，
  // 放在历史之前。看会话选的工具，不看这一次给模型的：工具多时只先给一部分，别的搜到了才给
  caps.contributions.use.contribute('agent:prompt', {
    id: 'read-scope',
    anchor: 'context',
    build({ sessionId, platform, tools: offered }) {
      if (!sessionId || offered.size === 0 || !caps.tools.present) return null;
      const service = caps.tools.use;
      const selection = service.selectionOf(sessionId, platform);
      const selected = new Set(service.getSummaries({ selection, sessionId }).map(tool => tool.name));
      const reads = service.getAll().some(tool => tool.touches?.includes('session:read') && selected.has(tool.exposed));
      return (reads && manager.readScopeNote(sessionId)) || null;
    },
  });
  // 两项范围的可选项（见 scopeOptions）：读范围只列多方的类型，自动带进来的列全部类型
  for (const [id, multiPartyOnly] of [
    [SESSION_TYPES_SOURCE, false],
    [MULTI_PARTY_TYPES_SOURCE, true],
  ] as const) {
    caps.contributions.use.contribute('webui:options', {
      id,
      list: () =>
        scopeOptions(
          getPlatformAdapters(caps.platform),
          manager.listSessions().flatMap(session => session.createdFrom ?? []),
          multiPartyOnly,
        ),
    });
  }

  // ===== 会话附件 =====
  // 会话收发与产生的附件存在 attachments:/<会话目录>/ 下，写入方经这个服务写；清理、保留期与说明都在这里（见 attachments.ts）
  const { attachments: retention } = parseConfig(configSchema, caps.config.use, logger.use);
  const attachments = createSessionAttachments({
    storage: caps.storage,
    sessions: manager,
    i18n: caps.i18n,
    logger: logger.use,
    retention: { days: retention.retentionDays, maxBytes: retention.maxTotalMB * 1024 * 1024 },
    // 业务句柄每次激活各一个，认不出同一个宿主。根在加载插件之前就登记了插件管理服务
    host: caps.services.use.get(pluginsService)!,
  });
  provide.use(sessionAttachments, attachments.service, { label: t('attachmentsLabel') });
  // 删了会话：删除之前那一代还在路上的附件随接着的清理删（删会话的事件在清它的数据之前发）
  events.use.on('session:deleted', id => attachments.forget(id));
  // 建档、改名（标题、名字、场所）都发这两个事件：它与它的各级子会话的说明按此刻的样子改写（场所随根会话），不等
  const refresh = (session: SessionInfo) => {
    const ids: string[] = [];
    for (const pending = [session.id]; pending.length > 0; ) {
      const id = pending.pop() as string;
      ids.push(id);
      pending.push(...(manager.getSession(id)?.children ?? []));
    }
    attachments.refresh(ids).catch(err => logger.use.warn('会话附件的说明没能改写:', err));
  };
  events.use.on('session:created', refresh);
  events.use.on('session:updated', refresh);
  // 参与 memory:clear（/clear 与删会话）：所选类型含哪几种附件就按元信息清哪几种，会话级清这个会话的、全局清各会话的，每种一行
  // 结果、标 type；存储不在时不清、不出结果行
  for (const kind of ATTACHMENT_KINDS)
    caps.contributions.use.contribute('memory:clear-type', { id: kind, label: t(ATTACHMENT_TEXTS[kind][0]) });
  hooks.use.middleware('memory:clear', async (data, next) => {
    const sessionId = data.scope === 'all' ? undefined : data.sessionId;
    const kinds = ATTACHMENT_KINDS.filter(kind => !data.types || data.types.includes(kind));
    if (caps.storage.present && kinds.length > 0 && (data.scope === 'all' || sessionId)) {
      const source = 'session-attachments';
      try {
        const removed = await attachments.clear(sessionId, kinds);
        for (const type of kinds) {
          const message = t('attachmentsCleared', { kind: t(ATTACHMENT_TEXTS[type][1]), count: removed[type] });
          data.results.push({ source, type, success: true, message });
        }
      } catch (err) {
        for (const type of kinds) {
          const message = t('attachmentsFailed', { kind: t(ATTACHMENT_TEXTS[type][1]), error: textOf(err) });
          data.results.push({ source, type, success: false, message });
        }
      }
    }
    await next();
  });
  // 保留期：激活时清一次，之后每隔 intervalHours 小时一次。它与 /attachments clean 一个接一个清；清的时候停用的，停在当前这一步，
  // 关闭等它
  let cleaning = Promise.resolve();
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const run = cleaning.then(job);
    cleaning = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  const expire = () => {
    inTurn(() => attachments.expire(lifecycle.use.signal)).catch(err =>
      logger.use.warn('会话附件按保留期清理失败:', err),
    );
  };
  expire();
  const expiryTimer = setInterval(expire, retention.intervalHours * 3_600_000);
  lifecycle.use.onDispose(() => {
    clearInterval(expiryTimer);
    return cleaning;
  }, '停掉会话附件的清理');
  // /attachments clean <起始日期> <结束日期>：清全部会话里收到时间在这几天里的附件，别人的会话也在内：只有 owner，要确认（同
  // /clear all）。停用时停在当前这一步，回执是中止
  caps.commands.use.command('attachments', t('attachmentsCommandDescription'));
  caps.commands.use
    .command('attachments.clean [from:string] [to:string]', t('cleanDescription'), {
      policy: { level: 'owner', confirm: true },
    })
    .argument('from', t('cleanFrom'))
    .argument('to', t('cleanTo'))
    .example('/attachments clean 2026-11-01 2026-11-30')
    .action(async (_argv, from, to) => {
      const first = dayOf(from);
      const last = dayOf(to);
      if (!first || !last || first.start > last.start) return t('cleanUsage', { prefix: caps.commands.use.prefix });
      const { signal } = lifecycle.use;
      const { count, bytes } = await inTurn(() => attachments.cleanBetween(first.start, last.end, signal));
      signal.throwIfAborted();
      return t('cleaned', { from: String(from), to: String(to), count, bytes });
    });

  // ===== 清空连带删除子会话 =====
  // 会话的消息历史清成功（结果里 type 为 context 的行都成功了）之后，它的子会话一并删除：范围为 session 删这个会话的，为 all
  // 删全部子会话，删了的在结果里加一行。只清别的类型、消息历史没清成时不删；会话不在表里（删除会话自己触发的那次清理，会话已
  // 先从表里摘掉）时什么都不做
  hooks.use.middleware('memory:clear', async (data, next) => {
    try {
      await next();
    } finally {
      // 清掉之后链上别处才出错的照样记
      manager.markCleared(data);
    }
    if (!historyCleared(data)) return;
    const deleted = await manager.deleteChildren(data.scope === 'all' ? undefined : data.sessionId);
    if (deleted > 0) {
      data.results.push({
        source: 'session-manager',
        success: true,
        message: t('childrenDeleted', { count: deleted }),
      });
    }
  });

  // ===== 会话状态 =====
  // 回合真正开始时（agent:turn:before）才翻 active，归档的不翻：群里只有消息、她没开口的房间不显示「进行中」
  //（触发判定在入站相位，挡下的消息到不了这里）。同一个中间件在 finally 里记下这一轮并收口，根会话与子会话一样，这是
  // 唯一的收口：next() 返回时整轮已执行完毕、agent:turn:after 也已执行（agent 只在这个钩子的默认动作里发它），结局已经记下；
  // 后面的中间件不调 next() 或抛错时 agent 不发回合收尾，同样由这里兜住。按回合 id 登记在飞的回合，会话里没有别的在飞回合
  // 时才收口；回合中途的出站（send_attachment 在工具执行中直接发）不收口。
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    manager.beginTurn(data.sessionId, data.turnId);
    try {
      await next();
    } finally {
      manager.endTurn(data.turnId);
    }
  });
  hooks.use.middleware('agent:turn:after', async (data, next) => {
    manager.recordOutcome(data);
    await next();
  });
  // 模型调用的 token 按会话累加：对话、摘要、识图、转写的调用都带会话 id
  events.use.on('llm:usage', usage => manager.recordUsage(usage));

  // 自动标题：只给带创建来源的根会话（WebUI 新建的、终端建的）生成，在第一轮开始时按这一轮的第一条输入生成、不等回复：指令在
  // 网关的指令相位就处理掉了、不开轮，不拿来起标题，等第一条交给她的话。IM 房间不生成，owner 从 WebUI 往房间插话也不拿来给
  // 房间起名。异步生成，不阻塞这一轮；这条输入只有空白时从历史取上下文。钩子的输入可以为空，没有输入的一轮不起标题
  /** 在途的标题生成，按会话 id：同一会话同时只生成一份；清理时先等它们落定再落盘 */
  const titling = new Map<string, Promise<unknown>>();
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    const { sessionId } = data;
    const first = data.inputs[0];
    const session = manager.getSession(sessionId);
    if (first && session?.createdFrom && !session.title && !titling.has(sessionId)) {
      logger.use.info(`开始生成会话标题: ${sessionId}`);
      const work = manager
        .generateTitle(session, first.message.content)
        .catch(err => logger.use.warn('标题生成失败:', err))
        .finally(() => titling.delete(sessionId));
      titling.set(sessionId, work);
    }
    await next();
  });
  // 停用、重载、卸载与停机都走这里：先等在途的标题生成落定（信号在开始关时已断，模型调用停在当前这一步），再收口仍为
  // active 的会话、整批落盘，生成好的标题随这次落盘写下。memory 是 required，它的提供者等本插件关完才开始关
  lifecycle.use.onDispose(async () => {
    while (titling.size > 0) await Promise.all(titling.values());
    await manager.shutdown();
  }, '等在途的标题生成，收口进行中的会话并落盘');

  logger.use.info('会话管理服务已启用');
}
