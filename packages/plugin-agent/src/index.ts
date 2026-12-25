import { Buffer } from 'node:buffer';
import {
  type AgentService,
  agent as agentService,
  type FollowUpAsk,
  type FollowUpReply,
  type TokenUsageEvent,
  type TurnInput,
} from '@aalis/api-agent';
import { authority as authorityService, originTurnOf, peopleOf, type TurnPeople } from '@aalis/api-authority';
import { commands as commandsService } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { gateway as gatewayService } from '@aalis/api-gateway';
import { type HookContextMap, hooks } from '@aalis/api-hooks';
import type { ChatModelRequest, ChatResponse, ChatStreamChunk, LLMModel, ModelRef } from '@aalis/api-llm';
import {
  deliversReply,
  estimateMsgTokens,
  estimateTextTokens,
  isDenied,
  isTransient,
  LLMCapabilities,
  listLLMModels,
  llm as llmService,
  MODEL_REF_TEXT,
  modelRefOf,
  resolveLLMModel,
} from '@aalis/api-llm';
import { media as mediaService } from '@aalis/api-media';
import { historyCleared, memory as memoryService, readRecent } from '@aalis/api-memory';
import {
  incomingContent,
  messageArchive as messageArchiveService,
  type SpeakerDeps,
  speakerOf,
} from '@aalis/api-message-archive';
import { type PersonaService, type PersonaSessionOptions, persona as personaService } from '@aalis/api-persona';
import { getPlatformSelfIdentity, platform as platformService } from '@aalis/api-platform';
import {
  deletedSince,
  fromElsewhere,
  rootSessionOf,
  sessionKind,
  sessionManager as sessionManagerService,
} from '@aalis/api-session-manager';
import { type SessionFieldReader, sessionFields as sessionFieldsService } from '@aalis/api-session-settings';
import { isStorageUri, storage as storageService } from '@aalis/api-storage';
import {
  backgroundTasks as backgroundTasksService,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolExecuteMessage,
  type ToolExecutionResult,
  type ToolSelection,
  tools as toolsService,
} from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config as configCap,
  definePlugin,
  type Logger,
  lifecycle,
  logger as loggerCap,
  optional,
  ownHostConfig,
  type ProviderEntry,
  pluginsService,
  provide,
  services,
} from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textLines, textOf, toSource } from '@aalis/schema-i18n';
import type {
  ContentSegment,
  IncomingMessage,
  Message,
  OutgoingMessage,
  ToolCall,
  TurnRecord,
} from '@aalis/schema-message';
import {
  afterCut,
  arrivalTag,
  CONTROL_KINDS,
  formatTimeLabel,
  getMessageName,
  getSenderLabel,
  groupToolCalls,
  isDirectiveBlock,
  modelContent,
  onePerson,
  placeOf,
  recordedStamps,
  sameIdentity,
  settledBefore,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { stripLeakedSpecialTokens, truncateChars } from '@aalis/util-text-normalize';
import {
  aimGuidance,
  aimOf,
  CUT_SHORT,
  DOING_CONVENTIONS,
  describeLLMFailure,
  estimateTokens,
  estimateToolTokens,
  formatToolArgsForLog,
  hasAttachmentDescriptions,
  INPUT_CONVENTIONS,
  interruptedNote,
  joinedNote,
  parseToolArguments,
  queuedNote,
  readHistory,
  stoppedNote,
  tokenPrefixLength,
  unseenImagesNote,
  withoutImageDescriptions,
} from './helpers.js';
import { AIM_INJECTOR, assemblePromptContributions, FEEDBACK_INJECTOR, VOLATILE_INJECTOR } from './prompt-assembly.js';
import { SessionQueues, type StopOptions, type Turn } from './session-queue.js';
import { t } from './texts.js';

// ===== 能力声明 =====
//
// 对话编排要碰的东西全在这里：没写进 uses 的，插件碰不到。枢纽（events、hooks、contributions）之外只有存档、会话管理与模型
// 是必需的（不在时会写错记录，或停机时在跑的一轮被掐断成出错），其余全部 optional——少一样能力只是少一段能力（没有 memory 就没有历史、没有 tools 就把「工具不可用」回给模型、没有
// gateway 就直接走事件总线），不该让整个 agent 停活。
const uses = {
  logger: loggerCap,
  config: configCap,
  events,
  hooks,
  contributions,
  lifecycle,
  provide,
  commands: optional(commandsService),
  tools: optional(toolsService),
  /** /bg 经它把这一轮在前台跑的可转后台调用转到后台；缺席时没有可转的 */
  backgroundTasks: optional(backgroundTasksService),
  /**
   * 对话模型。必需：停机或模型插件停下而没有别的模型时，它的提供者等 agent 关完才开始关，agent 手上等模型输出的那一轮记成被打断，
   * 不会被先关的模型插件掐断、记成出错
   */
  llm: llmService,
  memory: optional(memoryService),
  persona: optional(personaService),
  /**
   * 输入、回复、工具调用组、停下标记与回合记录都经它写进历史。清理时被打断的一轮的被打断标记与回合记录、当时排着与待插入而被放掉的
   * 输入也经它写，在清理返回之前写完：它是必需依赖，它的提供者等 agent 关完才开始关。停下之后才交给通道的输入不在此列，
   * 见 run() 里的清理
   */
  messageArchive: messageArchiveService,
  /**
   * 每一轮开始与结束时经它的钩子记下结局。必需依赖：它的提供者等 agent 关完才开始关，
   * 停机时停下的那一轮照常记成被打断
   */
  sessionManager: sessionManagerService,
  /** 判谁是 owner：没有归档的输入当轮正文的发送者前缀（与存档同一规则，speakerOf）、/stop 与 /bg 的发出者 */
  authority: optional(authorityService),
  /** 按会话读本插件的五项（模型、深度思考、最大工具迭代、历史条数上限、新消息进来的方式）；缺席时只取插件配置里的值 */
  sessionFields: optional(sessionFieldsService),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  platform: optional(platformService),
  media: optional(mediaService),
  storage: optional(storageService),
  gateway: optional(gatewayService),
  /** 会话没设模型时比对本插件该生效的 llm 偏好与实际用的模型 */
  services,
  /** 看该用的模型的提供者是不是在重载 */
  plugins: pluginsService,
};
type Caps = BoundOf<typeof uses>;

/** 编排器自己要用的能力：装配面（发布服务、指令、生命周期）留在 apply，不进类里 */
type AgentCaps = Omit<Caps, 'provide' | 'commands' | 'lifecycle'>;

/** 该用的模型的提供者在重载时，一轮至多等它这么久。重载多半几秒内做完，激活时要向模型服务逐个查模型的更久些 */
const PROVIDER_WAIT_MS = 30_000;
/** 模型未声明单次最大输出 token 数时使用的上限。 */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
/** 读夹在插进来的输入之间的话时一页几条 */
const HEARD_PAGE = 200;
/** 存档里有调用、没有结果时，代替结果交给模型的 */
const LOST_RESULT = JSON.stringify({
  error:
    '这次调用的结果没有留下来（执行当中程序退出了，或结果没存进去）：它可能已经执行，也可能没有。会重复发送、下单、改动的，先查清楚做没做成，再决定要不要重做',
});

// 链接只收成对的半角括号。遇到外层右括号后继续找下一条链接。
function noticeUrls(text: string): string[] {
  const urls: string[] = [];
  const scheme = /https?:\/\//gu;
  for (let match = scheme.exec(text); match; match = scheme.exec(text)) {
    const closers: string[] = [];
    let end = scheme.lastIndex;
    let i = end;
    for (; i < text.length; i++) {
      const c = text[i];
      if (/[\s<>"'`“”‘’，。！？；、（）]/u.test(c)) break;
      if (c === '*' && !/[\w.~:/?#@!$%&+,;=-]/u.test(text[i + 1] ?? '')) break;
      if (c === '(') closers.push(')');
      if (c === '[') closers.push(']');
      if ((c === ')' || c === ']') && closers.pop() !== c) break;
      if (closers.length === 0) end = i + 1;
    }
    while (/[.!;:]/u.test(text[end - 1])) end--;
    if (end > scheme.lastIndex) urls.push(text.slice(match.index, end));
    scheme.lastIndex = i;
  }
  return urls;
}

function withoutToolImages(message: Message): Message {
  if (message.role !== 'tool' || !message.images) return message;
  const { images: _spent, ...rest } = message;
  return rest;
}

/** 一次回复的输出上限，至多为模型窗口的四分之一：它要从窗口里预留，占多了历史就留不下 */
function getModelMaxOutput(llm: LLMModel): number {
  return Math.min(llm.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(llm.contextLength / 4));
}

/**
 * 一条模型登记连同它此刻的样子。它的插件重载、登记撤下之后，读 use 上的值会抛错，从 llm 照旧读得出；llm 的两个调用打到这一条登记
 */
const holdModel = ({ id, use }: ProviderEntry<LLMModel>) => {
  const { providerId, contextLength, maxOutputTokens, capabilities, thinking, chat, chatStream } = use;
  const llm: LLMModel = {
    id: use.id,
    providerId,
    contextLength,
    maxOutputTokens,
    capabilities,
    thinking,
    chat,
    chatStream,
  };
  return { id, use, llm };
};

const attemptedTools = (reply: ChatResponse) => !!reply.toolCalls?.length || reply.finishReason === 'tool_calls';
const staleFollowUp = () => new DOMException('追问的会话上下文已失效', 'AbortError');

/** 会话自己的消息。组装提示时加的 system 消息没有 kind，历史里的（停下标记等）都有 */
const ofSession = (m: Message) => m.role !== 'system' || m.kind !== undefined;

/**
 * 一次调用量出来的，记在内存里，也随回复存在消息的元数据里：之后的裁剪与用量都照它算，重启之后接着用。换了模型也先用它，一次
 * 调用之后就量准。各家的分词与估算（estimateMsgTokens）差得多：中文实报常不到估算的一半，日志、编号密的 JSON 又可能比估算多
 * 两三成
 */
interface Measure {
  /** 那次请求连同回复的估算；没量过时为 0 */
  estimate: number;
  /** 实占的 token：服务商实报的输入，加上照它折算的回复 */
  actual: number;
  /** 历史丢到了哪一条（时间戳）。没丢时没有 */
  dropped?: number;
}
/** 每个估算的 token 实占几个；没量过时照估算 */
const densityOf = ({ estimate, actual }: Measure) => (estimate > 0 ? actual / estimate : 1);
/** 没量过的至多算这么密：再密的多半不是文字，是服务端给每次请求加的固定开销 */
const MAX_DENSITY = 1.5;
/** 没量过的算多密：定裁多少时至少照估算算足 */
const spareDensity = (measure: Measure) => Math.min(Math.max(1, densityOf(measure)), MAX_DENSITY);
/** 估算为 estimate 的请求实占多少。比例只乘在量过的那么多上，再怎么偏高也不超过实报过的数 */
const tokensOf = (measure: Measure, estimate: number) =>
  estimate < measure.estimate
    ? estimate * densityOf(measure)
    : measure.actual + (estimate - measure.estimate) * spareDensity(measure);
/** 用量里报的实占：比例低的整份都照比例算，比例高的只乘在量过的那么多上 */
const usedOf = (measure: Measure, estimate: number) =>
  Math.ceil(Math.min(estimate * densityOf(measure), tokensOf(measure, estimate)));
/** 反过来：实占 tokens 装得下估算多大的一份 */
const estimateFor = (measure: Measure, tokens: number) =>
  tokens < measure.actual
    ? tokens / densityOf(measure)
    : measure.estimate + (tokens - measure.actual) / spareDensity(measure);
const MEASURE = 'promptMeasure';
/** 历史里最近的一份，一份都没有时按估算算 */
const storedMeasure = (history: Iterable<Message>): Measure => {
  let measure: Measure = { estimate: 0, actual: 0 };
  for (const { metadata } of history) measure = (metadata?.[MEASURE] as Measure | undefined) ?? measure;
  return measure;
};
/**
 * 原样再发一次还不收的，依次按这几成裁短了再发：输入裁到头一次发出的（至多算到窗口留给输入的）几成、又不超过刚才那份的四分之三，
 * 申请的输出裁到这次调用原先申请的几成
 */
const SHORTER = [3 / 4, 1 / 3];

/** 丢掉表里这些会话的，没给会话时丢全部 */
function dropFrom(table: Map<string, unknown>, ids?: readonly string[]): void {
  if (!ids) table.clear();
  else for (const id of ids) table.delete(id);
}

/** 整段回复按流式的片段交出：思考一段、正文一段，其余随 done 那一段 */
async function* wholeReply(reply: Promise<ChatResponse>): AsyncIterable<ChatStreamChunk> {
  const { content, reasoningContent, ...rest } = await reply;
  if (reasoningContent) yield { reasoningDelta: reasoningContent };
  if (content) yield { contentDelta: content };
  yield { ...rest, done: true };
}

/** 等 work 落定，signal 先中止时不再等（work 照样跑完，结果不用）；work 不拒绝 */
function untilStopped(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const stop = () => resolve();
    signal.addEventListener('abort', stop, { once: true });
    void work.then(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    });
  });
}

/** 清消息历史时作废的、人说的各条 */
type Dropped = Awaited<ReturnType<SessionQueues['discard']>>;

/** 一轮的结局 */
type TurnOutcome = HookContextMap['agent:turn:after']['outcome'];

function noticeBody({ content, hostNotice }: IncomingMessage): string {
  return `[宿主通知]\n${content}${hostNotice?.untrusted ? `\n\n${hostNotice.untrusted}` : ''}`;
}

/**
 * 一条 token:usage 的素材：事件里直传的字段，加发出的（快照是组好的）消息、工具定义与整份输入的估算量。untrimmedHistory 是估算，
 * 发出时与拆分一起按 used 折算；reply 已经折算过
 */
type UsageReport = Pick<
  TokenUsageEvent,
  | 'sessionId'
  | 'platform'
  | 'turnId'
  | 'contextWindow'
  | 'maxTokens'
  | 'tokenBudget'
  | 'used'
  | 'trimmed'
  | 'untrimmedHistory'
  | 'reply'
  | 'historyMessages'
  | 'historyLimit'
> & {
  messages: Message[];
  toolDefsTokens: number;
  estimate: number;
};

/**
 * 一个会话最近一次调模型的请求，followUp 接着它问：一轮里回复不带工具调用的那次（最后那次）的模型（条目 id）、发出的消息（去掉工具图）与工具
 * 定义，与这次回复落库的那一条（带记下的时间戳；没落库时没有）
 */
interface LastRequest {
  model: string;
  messages: Message[];
  tools: ToolDefinition[];
  /** 本轮宿主通知的存档原文，不含请求里临时附加的内容。 */
  notice?: Message;
  reply?: Message;
  /** 这次实报的输入，没报的为 0。带着工具图的也为 0：追问里没有这些图 */
  used: number;
}

interface RequestSlot {
  last?: LastRequest;
}

/** 一次调用要发的，还没裁 */
type ModelCall = Pick<LastRequest, 'messages' | 'tools'>;

class DefaultAgent implements AgentService {
  private caps: AgentCaps;
  private logger: Logger;
  private systemPrompt: string;
  /** 注入的 system 块合计的额度占上下文窗口的比例（配置键 memoryTokenBudget），见 trimMessages 第 4 步 */
  private memoryTokenBudget: number;
  /** 单个 agent:prompt 贡献 build 的等待上限（毫秒；0=不设限）——见 prompt-assembly 的 buildWithTimeout */
  private readonly promptBuildTimeoutMs: number;
  /** 单条工具结果（按 token 估）占上下文窗口的最大比例 (0~1)，超出则截断 */
  private toolResultMaxRatio: number;
  /** 裁剪触发比例 (0~1)，见 computeTokenBudget */
  private trimThresholdRatio: number;

  /** 各会话的通道：在跑的一轮、待插入与排队的输入（见 session-queue.ts）。停机由 run() 直接经它停，清消息历史经 clearing */
  readonly queues: SessionQueues;
  /** 各会话正在写的「一到就记」（见 arrive）：清消息历史在清之前等它们写完 */
  private readonly arriving = new Map<string, Set<Promise<unknown>>>();
  /** 各会话按住期间交来、还在等放开的输入，各带它等的那次放开（见 handleMessage）：idle 等它们交进通道，叫停把它们撤出 */
  private readonly handing = new Map<string, Map<IncomingMessage, Promise<void>>>();

  /** 同一会话已开轮的截断点。队列空了也保留，存档给同毫秒的到达记录分配的位置可能晚于时钟。 */
  private readonly turnCuts = new Map<string, number>();

  /** 日志节流按会话记录 token:usage 事件总数与上次的用量区间。 */
  private tokenLogState = new Map<string, { count: number; lastRatioBucket: number }>();

  /** 已告警过的（llm 服务的偏好，实际用的模型）组合 */
  private readonly preferenceFallbacks = new Set<string>();

  /** 各会话最近一次调模型的请求（见 followUp）：只放内存，历史有改动、清了哪一类记忆、会话删了就丢掉 */
  private readonly lastRequests = new Map<string, RequestSlot>();
  /**
   * 各会话最近一次调用量出来的：没出声的一轮没有回复可以随着存，压缩会把存着它的回复归档。历史里的消息少了（回滚、清空）、会话删了就
   * 丢掉，之后照剩下的回复上存的来
   */
  private readonly measures = new Map<string, Measure>();
  /** 清理可以重叠，每次只撤下自己的范围。 */
  private readonly clears = new Set<{ ids?: readonly string[] }>();

  /**
   * 本插件的按会话字段：每一轮按会话现读（新消息进来的方式在每条输入到时读）；模型没设时的 actual 是服务此刻为本插件挑的那一个，偏好
   * 指着的那一个在重载时是它
   */
  readonly fields: SessionFieldReader<typeof configSchema>;

  constructor(
    caps: AgentCaps,
    cfg: ConfigOf<typeof configSchema>,
    /** 本插件实例 id：读它的本插件偏好 */
    private readonly instanceId: string,
    /** 本插件这次激活的中止信号：交给输入阶段的中间件（见 prepareInput） */
    private readonly signal: AbortSignal,
  ) {
    this.caps = caps;
    this.queues = new SessionQueues((sessionId, waiting) => {
      void caps.events.use.emit('agent:queue', { sessionId, waiting });
    });
    this.fields = caps.sessionFields.use.fields(configSchema, caps, {
      llm: () => {
        // 服务这时落到别的模型，偏好指着的回来就不作数了；建子会话时照交出的这个值写下
        const preferred = this.preferredModel();
        if (this.isReloading(preferred)) return { value: preferred };
        const entry = this.resolveLLM(undefined);
        return entry && { value: { provider: entry.use.providerId, model: entry.use.id } };
      },
    });
    this.logger = caps.logger.use.child('agent');
    this.systemPrompt = cfg.systemPrompt;
    this.memoryTokenBudget = cfg.memoryTokenBudget;
    this.promptBuildTimeoutMs = cfg.promptBuildTimeoutMs;
    this.toolResultMaxRatio = cfg.toolResultMaxRatio;
    this.trimThresholdRatio = cfg.trimThresholdRatio;
    this.logger.info('默认对话代理已初始化');
  }

  /**
   * 解析会话该用哪个 LLMModel entry：ref 是这个会话的「模型」（按会话字段 llm 的生效值）。
   *
   * 「模型」的全局层是本插件的 llm 偏好，哪一层都没设时不给值，由 resolveLLMModel 落到本插件此刻选中的那一个（本插件偏好 >
   * 全局偏好 > 提供者优先级 > 位次）。这时该生效的偏好指向的模型不在（模型删了、提供者停用或激活失败），服务落到别的模型上：
   * 照常用它，每个（偏好，实际）组合告警一次。提供者在重载的先等它，见 {@link onceModelSettled}。
   *
   * 返回 llm 的提供者条目（id 与这一家的业务句柄 use），条目固定那一个模型。
   */
  resolveLLM(ref: ModelRef | undefined): ProviderEntry<LLMModel> | undefined {
    const entry = resolveLLMModel(this.caps.llm, ref, ['chat']);
    if (ref || !entry) return entry;
    const { own, preferred } = this.llmPreference();
    if (preferred !== undefined && entry.id !== preferred) {
      const combo = `${preferred}\n${entry.id}`;
      if (!this.preferenceFallbacks.has(combo)) {
        this.preferenceFallbacks.add(combo);
        this.logger.warn(
          `llm 服务的${own === undefined ? '' : '本插件'}偏好 ${preferred} 没有生效（指向的模型不在、提供者在重载或激活失败），实际用的是 ${entry.id}`,
        );
      }
    }
    return entry;
  }

  /** 该生效的 llm 偏好 preferred：设了本插件偏好 own 就是它，否则是全局偏好 */
  private llmPreference() {
    const own = this.caps.services.use.preferred(llmService, { for: this.instanceId });
    return { own, preferred: own ?? this.caps.services.use.preferred(llmService) };
  }

  /** 该生效的偏好指着的模型 */
  private preferredModel(): ModelRef | undefined {
    return modelRefOf(this.llmPreference().preferred ?? '');
  }

  /** 这个模型不在，而它的提供者正在关或在起（改了它的配置、换了代码） */
  private isReloading(model: ModelRef | undefined): boolean {
    if (!model?.provider || resolveLLMModel(this.caps.llm, model, ['chat'])) return false;
    const state = this.caps.plugins.use.getPlugin(model.provider)?.state;
    return state === 'activating' || state === 'deactivating';
  }

  /**
   * 该用的模型在重载时等到它落定，再取 pick 的（与最后那次判断同一拍）；等满 {@link PROVIDER_WAIT_MS} 或 signal 断了就不等。重载的那
   * 几秒里不等的话，来的话会得一句「模型不存在」，或由别的模型答。该用哪个由 wanted 现读：等的时候插件的状态、会话的设置或偏好变了就
   * 重看，换了模型的当场照新的来
   */
  private async onceModelSettled<T>(
    wanted: () => ModelRef | undefined,
    pick: () => T,
    signal: AbortSignal,
  ): Promise<T> {
    const { plugins, events, document } = this.caps;
    let limit: AbortSignal | undefined;
    for (;;) {
      // 看着不在重载的再过一拍才算数：关完与再起之间有一拍，那时排着的评估做完，条件成立的都已在起（见 PluginManagerService.watch）
      if (!this.isReloading(wanted())) await Promise.resolve();
      if (limit?.aborted || !this.isReloading(wanted())) return pick();
      limit ??= AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_WAIT_MS)]);
      let offs: Array<() => void> = [];
      const changed = new Promise<void>(resolve => {
        // 改偏好算服务变更，由插件管理面通知；平台档的设置在宿主配置文档里，会话与场所的由会话设置发事件
        offs = [
          plugins.use.watch(resolve),
          events.use.on('session-settings:changed', () => resolve()),
          document.follow(doc => doc.watch(resolve)),
        ];
      });
      await untilStopped(changed, limit);
      for (const off of offs) off();
    }
  }

  /** 解析失败时说清**为什么**（取数在此，措辞在 helpers 的 describeLLMFailure，纯函数便于单测）。 */
  private explainLLMFailure(wanted: ModelRef | undefined): TextRef {
    const available = listLLMModels(this.caps.llm, { caps: ['chat'] }).map(e => e.id);
    return describeLLMFailure(available, wanted);
  }

  /** 把这个会话本会话层的「模型」设成 model：经读取器写本插件的字段，会话设置不在时抛错 */
  async assignModel(sessionId: string, model: ModelRef): Promise<void> {
    await this.fields.set(sessionId, 'llm', model);
  }

  /**
   * 停下这个会话在跑的一轮；queued 为真时连同排队与待插入的一起放掉，放掉的在那一轮收尾时归档（不带回合 id，归档完这一轮才落定），等放开的
   * 撤出 handing、交回给网关；by 是停下它的人，写进停下标记。禁言、全部停止、停止键与 /stop 经这里
   */
  abort(sessionId: string, options: StopOptions = {}): boolean {
    const stopped = this.queues.stop(sessionId, options);
    if (options.queued && (stopped || options.turnId === undefined)) this.handing.delete(sessionId);
    return stopped;
  }

  /**
   * 清消息历史：先按住这些会话，再停下在跑的一轮、放掉排着与待插入的（见 {@link SessionQueues.discard}），等它落定再跑 clear。被停的
   * 一轮落定之前还会写工具调用组，先停后清，清空的历史里才不留它的写入。按住期间要交给通道的输入放开再交；放掉的里人说的，没清成的
   * 归档完才放开那个会话（见 {@link keepUncleared}）
   */
  async clearing(
    sessionIds: readonly string[] | undefined,
    clear: () => Promise<unknown>,
    reason = '清消息历史',
  ): Promise<void> {
    const release = this.queues.hold(sessionIds);
    const resume = this.pauseFollowUps(sessionIds);
    const stopping = sessionIds ?? this.queues.sessions();
    const sm = this.caps.sessionManager.use;
    const before = new Map(stopping.map(id => [id, sm.getSession(id)?.historyClearedAt]));
    const uncleared = (id: string) => {
      const session = sm.getSession(id);
      return session !== undefined && session.historyClearedAt === before.get(id);
    };
    let dropped: Dropped = [];
    try {
      dropped = await this.queues.discard(stopping, reason);
      // 按住之前已在写的「一到就记」等它写完：写在清之后落下的会留在清空的历史里
      const ids = sessionIds ?? [...this.arriving.keys()];
      await Promise.all(ids.flatMap(id => [...(this.arriving.get(id) ?? [])]));
      await clear();
    } finally {
      resume();
      // 有放掉的话的会话各自接着按到归档完，别的当场放开：换手在同一拍，后到的插不到前面
      for (const id of new Set(dropped.map(({ incoming }) => incoming.sessionId)))
        void this.keepUncleared(
          dropped.filter(({ incoming }) => incoming.sessionId === id),
          uncleared,
        ).finally(this.queues.hold([id]));
      release();
    }
  }

  /**
   * 清消息历史时放掉的、人说的话：没清成的照 {@link abort} 放掉的一样归档，清成了的（叠着的另一次清成的也算）与会话删了的不归档。
   * 归档要等整次清空放开（会话管理的 betweenClears），清空因此不等这里
   */
  private async keepUncleared(dropped: Dropped, uncleared: (sessionId: string) => boolean): Promise<void> {
    for (const { incoming, process } of dropped) {
      const { sessionId } = incoming;
      if (!uncleared(sessionId)) continue;
      const message = await process().catch(err => {
        this.logger.warn('历史没清成，放掉的一条逐条处理出错、没能归档:', err);
      });
      if (!message) continue;
      await this.caps.sessionManager.use.betweenClears(sessionId, async () => {
        if (uncleared(sessionId)) await this.archiveIncomingMessage(message);
      });
    }
  }

  /**
   * 停机（见 {@link SessionQueues.shutdown}），撤回本服务的同一拍调。撤回之后发起清空的一方不再经 {@link clearing} 停下在跑的一轮：各会话的收尾
   * （连同已在写的「一到就记」）早就在做，当场登记成会话管理的一步（betweenClears），之后的清空等它写完再清，清空的历史里才不留它的写入
   */
  async shutdown(): Promise<void> {
    const stopped = this.queues.shutdown();
    for (const id of new Set([...this.queues.sessions(), ...this.arriving.keys()]))
      void this.caps.sessionManager.use.betweenClears(
        id,
        Promise.all([this.queues.settled(id), ...(this.arriving.get(id) ?? [])]),
      );
    await stopped;
  }

  /** 每次交接或回合结束都同时复查入口和通道，等待期间的清理也可能按住新输入。 */
  async idle(sessionId: string): Promise<void> {
    for (;;) {
      const handing = this.handing.get(sessionId);
      const pending = handing ? Promise.all(handing.values()) : this.queues.settled(sessionId);
      if (!pending) return;
      await pending;
    }
  }

  /**
   * 会话删除（session:deleted）：丢弃截断点、token 日志节流状态、最近一次请求与量出来的比值。在跑的一轮在这之前已停下（clearing 与会话名下
   * 的事）
   */
  sessionDeleted(sessionId: string): void {
    this.turnCuts.delete(sessionId);
    this.tokenLogState.delete(sessionId);
    this.forgetRequests([sessionId]);
    this.forgetMeasures([sessionId]);
  }

  private requestSlot(sessionId: string) {
    let slot = this.lastRequests.get(sessionId);
    if (!slot) {
      slot = {};
      this.lastRequests.set(sessionId, slot);
    }
    return slot;
  }

  /** 这个会话最近一次量出来的：刚启动、内存里还没有时接着历史里回复上存的 */
  private measureOf(sessionId: string, history: Iterable<Message>): Measure {
    return this.measures.get(sessionId) ?? storedMeasure(history);
  }

  private requestInvalid(sessionId: string, slot: RequestSlot): boolean {
    return this.signal.aborted || this.lastRequests.get(sessionId) !== slot;
  }

  /** 回应 token:request。正在清这个会话的等清完再组：各家清自己那一份有先后，会话服务在半途就来要 */
  async reportSnapshot(sessionId: string, platform: string, limit: number, model: ProviderEntry<LLMModel>) {
    const slot = this.requestSlot(sessionId);
    const report = await this.snapshot(sessionId, platform, limit, model);
    if (this.requestInvalid(sessionId, slot)) return;
    await this.emitTokenUsage(report, slot);
  }

  /** 清理开始时让组装中的追问失效，恢复追问前也丢掉清理期间开轮记下的请求。 */
  pauseFollowUps(ids?: readonly string[]) {
    let release!: () => void;
    const done = new Promise<void>(resolve => {
      release = resolve;
    });
    const scope = { ids, done };
    this.clears.add(scope);
    this.forgetRequests(ids);
    return () => {
      this.forgetRequests(ids);
      this.clears.delete(scope);
      release();
    };
  }

  /** 丢掉这些会话记下的最近一次请求（见 followUp），没给会话时丢全部 */
  forgetRequests(ids?: readonly string[]): void {
    dropFrom(this.lastRequests, ids);
  }

  /** 丢掉这些会话量出来的，没给会话时丢全部。只在历史里的消息少了时用：量过的话可能已经不在了 */
  forgetMeasures(ids?: readonly string[]): void {
    dropFrom(this.measures, ids);
  }

  /**
   * 入口平台：调用方给了按给的；没给时 IM 房间按会话管理记下的出生平台（子会话取根会话的），其余按 'webui'。它还是提示词贡献方的
   * 「当前平台」（按平台取跨会话料），不能缺省成空
   */
  entryPlatform(sessionId: string, platform?: string): string {
    const sm = this.caps.sessionManager.use;
    return platform ?? rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.originPlatform ?? 'webui';
  }

  /**
   * 接着这个会话最近一次请求问一句（见 AgentService.followUp）。模型按会话现读，记下的那次请求不是这个模型的、或没有记下的时
   * 现组（snapshot）。compose 抛错、交回的输出上限超过上限时不调模型
   */
  async followUp(sessionId: string, ask: FollowUpAsk): Promise<FollowUpReply> {
    if (this.clearsOf(sessionId).length > 0) throw staleFollowUp();
    const platform = this.entryPlatform(sessionId);
    const settings = this.fields.get(sessionId, { platform });
    const resolved = this.resolveLLM(settings.llm);
    if (!resolved) throw new TextError(this.explainLLMFailure(settings.llm));
    const llm = resolved.use;
    const slot = this.requestSlot(sessionId);
    const last = slot.last?.model === resolved.id ? slot.last : undefined;
    const request = last ?? (await this.snapshot(sessionId, platform, settings.historyLimit, resolved));
    if (this.requestInvalid(sessionId, slot)) throw staleFollowUp();
    const messages = last?.reply ? [...last.messages, last.reply] : request.messages;
    const { tools } = request;
    const outputCap = getModelMaxOutput(llm);
    const measure = this.measureOf(sessionId, messages);
    // 比值不记图的用量（见 Measure），图贵的照那次实报的，接上照比值折算的回复
    const replied = last?.reply ? estimateMsgTokens(last.reply) * Math.min(densityOf(measure), MAX_DENSITY) : 0;
    const used = Math.max(
      usedOf(measure, estimateTokens(messages) + estimateToolTokens(tools)),
      Math.ceil((last?.used ?? 0) + replied),
    );
    const room = llm.contextLength - used;
    const history = messages.flatMap(m => {
      if (last?.notice && m.metadata?.injector === WellKnownKinds.HostNotice) return last.notice;
      return m.timestamp === undefined ? [] : m;
    });
    const { prompt, maxTokens } = ask.compose({ history, model: llm, room, density: spareDensity(measure) });
    if (maxTokens > outputCap) throw new RangeError(`followUp 的输出上限 ${maxTokens} 超过了 ${outputCap}`);
    const reply = await this.consumeStream(
      llm,
      {
        messages: [...messages, { role: 'user', content: prompt }],
        tools: tools.length > 0 ? tools : undefined,
        toolChoice: 'none',
        maxTokens,
        think: ask.think ?? llm.thinking?.background,
        sessionId,
        purpose: ask.purpose,
        signal: ask.signal,
      },
      platform,
    );
    if (attemptedTools(reply)) throw new Error('续问禁止工具调用');
    return { content: reply.content, finishReason: reply.finishReason };
  }

  /**
   * 调用模型，累积完整响应，同时向前端推送增量事件。能力里没有 streaming 的模型发整段请求，收齐的回复按一段增量推（wholeReply）。
   *
   * 同时构建本轮调用的 segments 时间线（按 chunk 到达顺序记录 text / reasoning_text，
   * 相邻同类合并）——用于上层将多轮调用 + 工具执行交错拼接成统一时间线。思考段记下它第一个与最后一个增量到的时刻；
   * 不给文字的思考按一段空串的增量记，开始与结束各记一次，时刻就是它的开始与结束。服务商报了这次调用里思考用的 token、
   * 这次调用只有一段思考的，记在这一段上，并在增量推完之后另推一次；不止一段时分不出各段用了多少，不记也不推。
   *
   * 工具调用的生成进度按调用的序号各配一个 callId 随进度推出，界面在参数生成期间就画出它的工具卡。generating 按序号
   * 记下 callId 与工具名（provider 按序号组装 toolCalls，序号即调用在 toolCalls 里的位置）；没报过进度的调用没有，由调用方补推。
   *
   * 增量只在给了 turnId 时推（带这一轮的 id）；记账的用途取请求带的，没带时按会话种类。
   */
  private async consumeStream(
    llm: LLMModel,
    request: ChatModelRequest & { sessionId: string },
    platform: string,
    turnId?: string,
    onChunk?: () => void,
  ): Promise<
    ChatResponse & {
      content: string;
      segments: ContentSegment[];
      generating: Map<number, { callId: string; name: string }>;
    }
  > {
    const { sessionId } = request;
    const target = turnId === undefined ? undefined : { sessionId, turnId, platform };
    const generating = new Map<number, { callId: string; name: string }>();
    let content = '';
    let reasoningContent = '';
    let toolCalls: ToolCall[] | undefined;
    let replay: ChatResponse['replay'];
    let finishReason: ChatResponse['finishReason'];
    let usage: ChatResponse['usage'] | undefined;
    const segments: ContentSegment[] = [];
    const appendDelta = (kind: 'text' | 'reasoning_text', delta: string) => {
      const last = segments[segments.length - 1];
      const merging = last?.type === kind;
      const segment: ContentSegment = merging
        ? { ...last, content: last.content + delta }
        : { type: kind, content: delta };
      if (segment.type === 'reasoning_text') {
        const at = Date.now();
        segment.startTime ??= at;
        segment.endTime = at;
      }
      if (merging) segments[segments.length - 1] = segment;
      else segments.push(segment);
    };

    const billed = {
      ...request,
      purpose:
        request.purpose ?? (this.caps.sessionManager.use.getSession(sessionId)?.kind === 'task' ? '子代理' : '对话'),
    };
    const stream = llm.capabilities.includes(LLMCapabilities.Streaming) ? llm.chatStream?.(billed) : undefined;
    for await (const chunk of stream ?? wholeReply(llm.chat(billed))) {
      // 报了一段看不见的思考的也已收下请求；只报用量的没有
      if (deliversReply(chunk) || chunk.hiddenReasoning) onChunk?.();
      // 检查中止信号
      if (request.signal?.aborted) {
        throw new DOMException('Generation aborted', 'AbortError');
      }
      if (chunk.contentDelta) content += chunk.contentDelta;
      if (chunk.reasoningDelta) reasoningContent += chunk.reasoningDelta;
      if (chunk.done) {
        toolCalls = chunk.toolCalls;
        replay = chunk.replay;
        finishReason = chunk.finishReason;
      }
      if (chunk.usage) usage = chunk.usage;

      if (!target) continue;
      if (chunk.contentDelta) {
        appendDelta('text', chunk.contentDelta);
        await this.caps.events.use.emit('outbound:stream', { ...target, contentDelta: chunk.contentDelta });
      }
      if (chunk.reasoningDelta) {
        appendDelta('reasoning_text', chunk.reasoningDelta);
        await this.caps.events.use.emit('outbound:stream', { ...target, reasoningDelta: chunk.reasoningDelta });
      }
      if (chunk.hiddenReasoning) {
        appendDelta('reasoning_text', '');
        await this.caps.events.use.emit('outbound:stream', { ...target, hiddenReasoning: chunk.hiddenReasoning });
      }
      if (chunk.toolCallProgress) {
        const { index, name } = chunk.toolCallProgress;
        const callId = generating.get(index)?.callId ?? crypto.randomUUID();
        generating.set(index, { callId, name });
        await this.caps.events.use.emit('outbound:stream', {
          ...target,
          toolCallProgress: { ...chunk.toolCallProgress, callId },
        });
      }
    }
    const reasoningTokens = usage?.reasoningTokens;
    if (target && reasoningTokens !== undefined) {
      const thoughts = segments.filter(segment => segment.type === 'reasoning_text');
      if (thoughts.length === 1) {
        thoughts[0].tokens = reasoningTokens;
        await this.caps.events.use.emit('outbound:stream', { ...target, reasoningTokens });
      }
    }

    // 经 OpenAI 兼容接口接入时，服务端漏进正文的工具调用标记只有这一层会剥：只剥不执行，落库的正文与时间线都过它。
    // 时间线的正文段是 content 的切片，剥空的段不留
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(content);
    if (hadLeak) {
      this.caps.logger.use.warn(
        `agent: 检测到 LLM 内容残留 DSML 标记，已剥离（session=${sessionId} platform=${platform} 原长=${content.length} 净化后=${sanitized.length}）`,
      );
    }
    return {
      content: sanitized,
      reasoningContent: reasoningContent || undefined,
      toolCalls,
      usage,
      replay,
      finishReason,
      segments: segments.flatMap((segment): ContentSegment[] => {
        if (segment.type !== 'text') return [segment];
        const text = stripLeakedSpecialTokens(segment.content).sanitized;
        return text ? [{ ...segment, content: text }] : [];
      }),
      generating,
    };
  }

  /**
   * Debug 模式下格式化输出 LLM 响应详情
   */
  private debugLogResponse(response: ChatResponse, elapsedMs: number, iteration?: number): void {
    try {
      const tag = iteration != null ? `LLM 响应 (工具迭代 #${iteration})` : 'LLM 响应';
      const sep = '━'.repeat(52);
      const lines: string[] = ['', sep, `  ${tag}  (${elapsedMs}ms)`, sep];

      // 尝试解析结构化输出（用于 debug 日志美化展示，不影响行为）
      let parsedFormat: Record<string, unknown> | null = null;
      if (response.content) {
        const raw = response.content.trim();
        const jsonStr = raw.startsWith('{') ? raw : raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
        try {
          const obj = JSON.parse(jsonStr);
          if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
            parsedFormat = obj;
          }
        } catch {
          /* 非 JSON，正常文本 */
        }
      }

      if (parsedFormat) {
        // 结构化输出：先展示原始 JSON，再逐字段展示
        lines.push('  原始 JSON:');
        const compact = JSON.stringify(parsedFormat);
        if (compact.length <= 200) {
          lines.push(`    ${compact}`);
        } else {
          for (const pLine of JSON.stringify(parsedFormat, null, 2).split('\n')) {
            lines.push(`    ${pLine}`);
          }
        }
        lines.push('');
        lines.push('  结构化输出:');
        for (const [key, value] of Object.entries(parsedFormat)) {
          const valStr = typeof value === 'string' ? value : JSON.stringify(value);
          if (valStr.includes('\n')) {
            lines.push(`    ${key}:`);
            for (const vLine of valStr.split('\n')) {
              lines.push(`      ${vLine}`);
            }
          } else {
            lines.push(`    ${key}: ${valStr}`);
          }
        }
      } else if (response.content) {
        // 普通文本
        lines.push('  内容:');
        for (const line of response.content.split('\n')) {
          lines.push(`    ${line}`);
        }
      } else {
        lines.push('  内容: (空)');
      }

      // 推理
      if (response.reasoningContent) {
        lines.push('');
        lines.push('  推理:');
        for (const line of response.reasoningContent.split('\n')) {
          lines.push(`    ${line}`);
        }
      }

      // 工具调用
      if (response.toolCalls?.length) {
        lines.push('');
        lines.push('  工具调用:');
        for (const tc of response.toolCalls) {
          lines.push(`    -> ${tc.function.name}`);
          // 格式化 JSON 参数
          try {
            const pretty = JSON.stringify(JSON.parse(tc.function.arguments), null, 2);
            for (const pLine of pretty.split('\n')) {
              lines.push(`       ${pLine}`);
            }
          } catch {
            lines.push(`       ${tc.function.arguments}`);
          }
        }
      }

      // Token 用量
      if (response.usage) {
        const u = response.usage;
        lines.push('');
        // 缓存命中单列：provider 未上报时不打（undefined = 不可知，与 0 命中不同）
        const cacheSeg =
          u.cachedPromptTokens != null
            ? ` / 缓存命中 ${u.cachedPromptTokens}（${u.promptTokens > 0 ? ((u.cachedPromptTokens / u.promptTokens) * 100).toFixed(1) : '0.0'}%）`
            : '';
        lines.push(`  Token: 输入 ${u.promptTokens} / 输出 ${u.completionTokens} / 总计 ${u.totalTokens}${cacheSeg}`);
      }

      lines.push(sep);
      this.logger.debug(lines.join('\n'));
    } catch {
      // 深层 JSON 等内容可能无法美化，调试日志失败不影响回复。
    }
  }

  /**
   * 一条等在入口（会话按着）时调：记下会话此刻的样子，交回一个判法：之后会话删过，或清成了消息历史。清空之前到的与已在通道里的一样，
   * 清成了就不再记、不再开轮；来时正在清的是清空期间到的，照常处理
   */
  private watchGone(sessionId: string): () => boolean {
    const sm = this.caps.sessionManager.use;
    const generation = sm.generationOf(sessionId);
    const during = sm.isClearing(sessionId);
    const clearedAt = sm.getSession(sessionId)?.historyClearedAt;
    return () =>
      deletedSince(sm, sessionId, generation) || (!during && sm.getSession(sessionId)?.historyClearedAt !== clearedAt);
  }

  async arrive(incoming: IncomingMessage): Promise<void> {
    this.queues.arrived(incoming);
    const { sessionId } = incoming;
    const sm = this.caps.sessionManager.use;
    const session = sm.getSession(sessionId);
    if (incoming.source || !session || sessionKind(session) !== 'room') return;
    // 按住期间到的等放开再记；等的期间会话删过、历史清成了的不记
    let gone: (() => boolean) | undefined;
    for (let held = this.queues.held(sessionId); held; held = this.queues.held(sessionId)) {
      gone ??= this.watchGone(sessionId);
      await held;
      if (gone()) return;
    }
    const writing = this.recordArrival(incoming);
    const set = this.arriving.get(sessionId) ?? new Set();
    this.arriving.set(sessionId, set.add(writing));
    await writing;
    set.delete(writing);
    if (set.size === 0) this.arriving.delete(sessionId);
  }

  /**
   * 交给通道，等这条落定（所在的一轮结束，或它被放掉、被丢掉）才返回。停机时还没进一轮的照到的样子记下、交回 returned，由网关等
   * agent 回来再交：在通道里的由在跑的一轮收尾时记（见 playTurn），停机之后才到这里的在它落定之后记。清消息历史时还没进一轮的宿主注入
   * （带 source）也交回、不记，没清成时网关再交。等放开时叫停了的同样交回、不记，由网关放掉
   */
  async handleMessage(incoming: IncomingMessage): Promise<'returned' | undefined> {
    const { sessionId } = incoming;
    // 清消息历史与删会话期间按住的会话等放开再交给通道；等的期间会话删过、历史清成了的放掉、不归档。等的期间记在 handing 里，放开之后
    // 与交进通道同一拍移出：idle 看得到它，不会在它交进通道之前当作空闲。放开时已不在里面的是叫停撤出的（见 abort），不进通道
    let gone: (() => boolean) | undefined;
    for (let waiting = this.queues.held(sessionId); waiting; waiting = this.queues.held(sessionId)) {
      gone ??= this.watchGone(sessionId);
      this.handing.set(sessionId, (this.handing.get(sessionId) ?? new Map()).set(incoming, waiting));
      await waiting;
      const handing = this.handing.get(sessionId);
      const stopped = !handing?.delete(incoming);
      if (handing?.size === 0) this.handing.delete(sessionId);
      if (gone()) {
        this.logRoute(incoming, '放掉');
        return;
      }
      if (stopped) {
        this.logRoute(incoming, '交回');
        return 'returned';
      }
    }
    // 一到就交给通道。新消息进来的方式在这条到的时候读，按它的入口平台（与开轮时读设置同一种读法）。逐条处理由通道开始：开轮的
    // 那一条在这一轮的第一步，别的当场开始
    let processing: Promise<IncomingMessage | undefined> | undefined;
    const prepare = () => (processing = this.prepareInput(incoming));
    const { whileBusy } = this.fields.get(sessionId, { platform: incoming.platform });
    // 交进通道（或停机之后被放掉）：标上交接完的时刻，之后的清理放掉它时它的附件随之删。在交之前标：逐条处理在交的当下就可能开始，
    // 处理后的那一条带着它
    incoming.handedOver = Date.now();
    const placement = this.queues.place(incoming, whileBusy, prepare);
    if (placement.route === 'drop') {
      // 停机之后到的：在这个会话在跑的一轮落定之后记下
      this.logRoute(incoming, '交回');
      await this.queues.settled(sessionId);
      await this.recordArrival(incoming);
      return 'returned';
    }
    if (placement.route !== 'open') this.logRoute(incoming, placement.route === 'join' ? '待插入' : '排队');
    // 等这条落定（它所在的一轮结束，或它被放掉、撤出）；轮到它开轮时由它跑这一轮
    const turn = placement.route === 'open' ? placement.turn : await placement.ready;
    // 开始了的逐条处理等它做完（被作废的、交回给网关的也等：再交时重新处理，不与这一次重叠），抛的错交给调用方；这一轮出错时也先等
    // 它做完，交出这一轮的错，处理的错记进日志
    try {
      if (turn && turn !== 'returned') await this.playTurn(turn);
    } catch (err) {
      await processing?.catch(error => this.logger.warn('这一轮出错，开轮那一条的逐条处理也出错:', error));
      throw err;
    }
    await processing;
    return turn === 'returned' || (turn?.discarded && incoming.source) ? 'returned' : undefined;
  }

  /**
   * 一条输入的逐条处理（agent:input:before，中间件可以改写这条）：默认动作只把这条记成处理完。交出处理后的那一条，中间件不往下走
   * （丢掉这条）时没有
   */
  private async prepareInput(message: IncomingMessage): Promise<IncomingMessage | undefined> {
    // 带附件的在中间件之前开始识别（一到就开始了的命中那一次）：识别记在交进通道的这一条上，中间件换成的展开拷贝带着它，等这一条
    // 的一轮拿它报识别那一步（见 awaiting）时认得出
    this.awaiting(message);
    const data: HookContextMap['agent:input:before'] = { message, signal: this.signal };
    let processed: IncomingMessage | undefined;
    await this.caps.hooks.use.run('agent:input:before', data, async () => {
      processed = data.message;
    });
    return processed;
  }

  /**
   * 带附件的输入交给媒体服务处理（同一条消息只处理一次，已开始的命中那一次）。给了 turn 的是这一轮在等它：这一轮要等的识别还在等
   * 模型时，由媒体服务在这里的异步上下文（这一轮的）报一步。处理出错由媒体服务记告警
   */
  private awaiting(message: IncomingMessage, turn?: { id: string; acceptsImages?: boolean }) {
    if (!message.attachments?.length || !this.caps.media.present) return;
    return this.caps.media.use.processMessage(message, turn && { turn }).catch(() => {});
  }

  /** 每条输入一行 debug：去向、到达序号、会话与回合，不记正文与昵称 */
  private logRoute(message: IncomingMessage, route: string, turnId?: string): void {
    this.logger.debug(
      `→ ${route}${arrivalTag(message)} session=${message.sessionId}${turnId ? ` turn=${turnId}` : ''}`,
    );
  }

  /**
   * 跑一轮：agent:turn:before 的默认动作是这一轮的全部，中间件不调 next() 即拦下这一轮（不归档、不调模型、不发
   * agent:turn:after；会话空闲时开的一轮，开轮那一条也不再逐条处理）。默认动作的第一步等开轮这一批逐条处理完：处理后的写回
   * 各自那一项，被丢掉的撤出，都被丢掉（或被不归档的停止作废）时同被拦下。之后按先后归档这期间放掉的输入（各自处理完再
   * 归档，作废的不归档），再交出下一批：agent 在一个会话里的写入因此不交错
   */
  private async playTurn(turn: Turn): Promise<void> {
    const { sessionId, turnId } = turn;
    const inputs = turn.batch.map(message => ({ message }));
    for (const message of turn.batch) this.logRoute(message, '开轮', turnId);
    const startedAt = Date.now();
    let outcome: TurnOutcome | undefined;
    try {
      await this.caps.hooks.use.run('agent:turn:before', { turnId, sessionId, inputs }, async () => {
        // 第一步等这一批逐条处理完：其中要等的识别（输入阶段等的语音、视频）算这一轮里的一步
        for (const message of turn.batch) this.awaiting(message, { id: turnId });
        const prepared = await this.queues.opened(turn);
        for (let i = inputs.length - 1; i >= 0; i--) {
          const message = prepared[i];
          if (message) inputs[i].message = message;
          else inputs.splice(i, 1);
        }
        if (inputs.length > 0) outcome = await this.runTurn(turn, inputs);
      });
    } finally {
      // 这一轮被拦下（如已删子会话的消息，或开轮的一批都被丢掉），通知前端结束 loading
      if (outcome === undefined) {
        await this.caps.events.use.emit('outbound:stream', {
          sessionId,
          turnId,
          platform: turn.batch[0].platform,
          done: true,
        });
      }
      for (let dropped = this.queues.drain(turn); dropped.length > 0; dropped = this.queues.drain(turn)) {
        for (const { message, returned, prepared, settle } of dropped) {
          if (returned) {
            // 再交时补这一条，不另记（上一次交回时记过、还在的也不另记）；没有再交的（停机）留着它。人说的等逐条处理做完，被丢掉的
            // 不记、不交回；宿主注入的不等，再交之前才等（见 handleMessage）
            this.logRoute(returned, '交回');
            if (returned.source || (await prepared())) await this.recordArrival(returned);
          } else {
            this.logRoute(message, '放掉');
            const processed = await prepared();
            if (processed) await this.archiveIncomingMessage(processed);
          }
          settle();
        }
      }
      const arrivals = inputs.map(({ message }) => arrivalTag(message)).join('');
      this.logger.info(
        `回合结束 turn=${turnId} session=${sessionId} 结局=${outcome ?? '拦下'}` +
          `${turn.reason ? ` 原因=${turn.reason}` : ''} 用时=${Date.now() - startedAt}ms${arrivals && ` 输入${arrivals}`}`,
      );
      this.queues.release(turn, outcome !== undefined);
    }
  }

  /**
   * agent:turn:before 的默认动作里开轮这一批处理完之后：先按先后归档它们，再跑这一轮，返回结局。逐条处理期间被停下的一轮归档完
   * 就以中止收尾。真人消息开的一轮在每次调用模型之前（第一次与每批工具之后；格式重试的那几次不算）取走待插入的输入，最后一次
   * 模型调用返回不带工具调用的回复之后不再收
   */
  private async runTurn(turn: Turn, inputs: TurnInput[]): Promise<TurnOutcome> {
    const { sessionId, turnId } = turn;
    const { signal } = turn.controller;
    // 同一轮的输入会话与来源相同；带来源的注入（宿主通知、委派）各自成一轮，只有这一条
    const first = inputs[0].message;
    const { platform } = first;
    const reportOnly = first.hostNotice?.reportOnly === true;
    const noticeLinks = reportOnly ? noticeUrls(first.content) : [];
    // 打断者可以先于早到的通知开轮。开轮时推进会话的截断点，读上文和写回合记录共用它。
    const position = placeOf(first) ?? -Infinity;
    let previous = this.turnCuts.get(sessionId) ?? -Infinity;
    if (previous === -Infinity && this.caps.memory.present) {
      // 重载后的首轮从存档接续。回合记录的时间戳不早于它记下的截断点，只需向前查到输入的位置。读不出时同读上文失败，照常跑这一轮
      try {
        for (let limit = 1; ; limit *= 2) {
          const { messages, exhausted } = await readRecent(this.caps.memory.use, sessionId, limit);
          previous = settledBefore(messages);
          if (previous !== -Infinity || exhausted || messages[0].timestamp! <= position) break;
        }
      } catch (err) {
        this.logger.warn('读不出之前的截断点，按这条输入的位置算:', err);
      }
    }
    const cut = Math.max(previous, position);
    this.turnCuts.set(sessionId, cut);
    /**
     * 这一轮的模型与用量，发出第一次请求起有，没报的项没有：模型、输入与缓存命中取最近做完的那次请求交回回复的那一次尝试，输出是
     * 各次的合计，包含工具调用、格式重试与各次尝试
     */
    let modelInfo: OutgoingMessage['modelInfo'];
    /** 有一次请求发出了、还没做完，它的用量不在 modelInfo 里 */
    let requesting = false;
    const recordOf = (outcome: TurnOutcome): TurnRecord => ({
      outcome,
      from: cut,
      ...(first.source && { source: first.source }),
      ...(requesting && { unfinishedRequest: true }),
    });
    // 回合记录一轮只写一次：回复了的随回复落库时写下，之后外发出错不再另记一条
    let recorded = false;
    /** 这一轮落过工具调用组 */
    let savedGroups = false;
    /**
     * 这一轮的时间线：各次模型调用与工具执行的输出按到达的先后拼接，保留「思考、回答、工具、思考、回答」的交错，没过定稿校验的
     * 那一版之后记一段 rejected
     */
    const turnSegments: ContentSegment[] = [];
    /** 落库时带的时间线：只转述宿主结果的一轮不带（它不推流式片段） */
    const shownSegments = () => (turnSegments.length > 0 ? turnSegments : undefined);
    /**
     * 收尾：还没写回合记录的（静默、被停下、被打断、出错）落一条带回合 id、记录与这一轮时间线的事件标记，不进模型、不进摘要，会话
     * 服务据此在历史里还原这一轮的结局与她没发出的话；被停下、被打断的先落一条给下一轮的模型看的停下标记或被打断标记。再发
     * agent:turn:after，它的中间件出错只记日志。error 在出错与被打断时给
     */
    const end = async (
      outcome: TurnOutcome,
      { reply = '', error }: { reply?: string; error?: string | TextRef } = {},
    ): Promise<TurnOutcome> => {
      // agent 停下时被停下的一轮（见 SessionQueues.shutdown）是被打断：中止收尾的几条路径都传 aborted，在这里一处改
      if (outcome === 'aborted' && turn.interrupted) return end('interrupted', { error: t('agentStopped') });
      if (!recorded) {
        recorded = true;
        // 只在这一轮在历史里留下了输入（归档了的，或一到就记下的）或工具调用组时写：什么也没留下时（空闲开话题还没调工具就被
        // 停下），下一轮模型看到的上文是之前已经答完的一轮，写「上面这一轮被停下了」会被读成上一句回复没发出
        if ((outcome === 'aborted' || outcome === 'interrupted') && (savedGroups || recordedStamps(inputs).size > 0)) {
          await this.saveToMemory(
            sessionId,
            outcome === 'aborted'
              ? stoppedNote(this.stopperLabel(sessionId, turn.stoppedBy), turnId)
              : interruptedNote(toSource(error!), turnId),
          );
        }
        const segments = shownSegments();
        await this.saveToMemory(sessionId, {
          role: 'system',
          kind: WellKnownKinds.EventMarker,
          content: '',
          timestamp: Date.now(),
          ...(segments && { segments }),
          metadata: {
            [WellKnownMetadataKeys.TurnId]: turnId,
            [WellKnownMetadataKeys.TurnRecord]: recordOf(outcome),
            ...(modelInfo && { [WellKnownMetadataKeys.ModelInfo]: modelInfo }),
          },
        });
      }
      // 结局到这里已定（回复已落库、已发出，或回合记录已落下）：中间件出错不改结局、不往会话补消息、不再发一次。照旧等中间件跑完
      // 才返回：这一轮在 agent:turn:before 的默认动作里结束，外层中间件（如会话管理的收口）在 next() 返回时要读到这里记下的
      // 结局，同一会话的下一轮也在这之后才开
      try {
        await this.caps.hooks.use.run('agent:turn:after', {
          inputs,
          reply,
          outcome,
          ...(error === undefined ? {} : { error }),
          sessionId,
          turnId,
        });
      } catch (err) {
        this.logger.error(`agent:turn:after 的中间件出错，这一轮的结局照旧是 ${outcome} (turn=${turnId}):`, err);
      }
      return outcome;
    };

    const endStream = () => this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, done: true });

    // 这一轮的设置在开轮时读一次（下一轮再读，改了不必重载）：插进来的输入不重读，同一轮里换模型或工具列表会改掉之后各次调用的
    // 前缀。同一会话的输入会话相同，入口平台只对没有出生平台的会话起作用，取开轮那条的。该用的模型在重载的，等它落定再读。逐条处理
    // 期间被停下的不读设置、不解析模型
    const readSettings = () => this.fields.get(sessionId, { platform });
    const opening = signal.aborted
      ? undefined
      : await this.onceModelSettled(
          () => readSettings().llm ?? this.preferredModel(),
          () => {
            const settings = readSettings();
            const entry = this.resolveLLM(settings.llm);
            return { settings, resolved: entry && holdModel(entry) };
          },
          signal,
        );
    const { settings, resolved } = opening ?? {};
    // 这一轮的主模型能不能亲眼看图：按模型服务登记的能力（端点报告或单模型能力覆盖），工具上下文与 agent:llm:before 同一个值
    const acceptsImages = resolved?.llm.capabilities.includes(LLMCapabilities.Vision) === true;
    // 开轮等图片描述写回再归档，被停下时不再等。插话只取不必等的前缀。交原图或媒体服务缺席时不等。
    const media = this.caps.media;
    const ready = (message: IncomingMessage) =>
      !message.attachments?.some(a => a.kind === 'image') ||
      !media.present ||
      !media.use.turnImages(message, acceptsImages).wait;
    if (resolved) {
      const described = inputs
        .filter(({ message }) => !ready(message))
        .map(({ message }) => this.awaiting(message, { id: turnId, acceptsImages }));
      await untilStopped(Promise.all(described), signal);
    }
    // 清消息历史、删会话时作废了的不在这里归档，同逐条处理期间作废的
    if (!turn.discarded) {
      turn.archiving = true;
      for (const input of inputs) {
        input.archived = await this.archiveIncomingMessage(input.message, { turnId, entry: 'opened' });
        this.queues.archived(input.message);
      }
    }
    // 逐条处理期间（没读设置）或等描述期间被停下的：归档完（作废的不归档）就收尾，不往会话里发东西
    if (!settings || signal.aborted) {
      await endStream();
      return end('aborted');
    }
    if (!resolved) {
      this.queues.finish(turn);
      await endStream();
      const why = this.explainLLMFailure(settings.llm);
      this.logger.warn(`LLM 解析失败，无法处理消息：${toSource(why)}`);
      if (!reportOnly) {
        const text = t('systemNotice', { why });
        await this.dispatchOutbound({ content: toSource(text), text, sessionId, platform, source: 'system', turnId });
      }
      return end('error', { error: why });
    }
    let { use: registered, llm } = resolved;
    let maxTokens = getModelMaxOutput(llm);
    const wanted: ModelRef = { provider: llm.providerId, model: llm.id };
    /**
     * 换成这个模型此刻的登记，不在时抛出模型不在的说明。它的插件重载过的是另一条登记，服务商重取模型列表（如换了账号）时是就地换的值：
     * 上下文长度、输出上限与推理档位都照新的。能不能看图、给哪些工具照开轮时定的，已经写进了这一轮的提示与上文
     */
    const renewModel = async () => {
      const now = await this.onceModelSettled(
        () => wanted,
        () => {
          const entry = listLLMModels(this.caps.llm, { caps: ['chat'] }).find(({ id }) => id === resolved.id);
          return entry && holdModel(entry);
        },
        signal,
      );
      if (!now) throw new TextError(this.explainLLMFailure(wanted));
      ({ use: registered, llm } = now);
      maxTokens = getModelMaxOutput(llm);
    };
    /** 请求发给的那条登记撤下了：出错是因为它的插件停下，不是太长 */
    const isWithdrawn = () => !this.caps.llm.list().some(({ use }) => use === registered);

    try {
      const { maxToolIterations, historyLimit } = settings;
      // 人设服务按这个会话自己读它的设置（人设、额外提示、结构化输出的两个开关）
      const personaOpts: PersonaSessionOptions = { sessionId, platform };

      // 会话的深度思考档位：当前模型有这一档才带上；没设置、模型没有这一档或不能调时不带，由模型服务按它的默认档
      const thinking = () =>
        llm.thinking?.levels.some(({ id }) => id === settings.think) ? { think: settings.think } : {};

      // 多方与否取这个会话记下的聊天窗口（子会话没有窗口），开轮时取一次：开轮时与插进来时写「对谁说的」同一个出处
      const multiParty = this.caps.sessionManager.use.getSession(sessionId)?.originChat?.multiParty === true;
      // 组装前取得这一代的存放位置。清理、压缩或删除撤下它后，在途回复只能写回已脱离的对象。
      const slot = this.requestSlot(sessionId);
      const built = await this.buildMessages(
        turn,
        inputs,
        cut,
        historyLimit,
        acceptsImages,
        multiParty,
        personaOpts,
        llm.id,
      );
      let base = built.messages;
      /** 这一轮开头 agent 自己写的：输入或指令块，与说明它们的各块。每轮的材料按它们定落点 */
      const opening = new Set(base.slice(1 + built.history.size));
      /** 会话历史的条数：这一轮开头的活跃条数（含没发给模型的），加本回合追加的工具调用、结果与插进来的输入 */
      let historyMessages = built.historyMessages;
      /** 会话里到这里为止，已经定稿的都交给过这一轮的模型 */
      let heardThrough = cut;
      // 这个会话选的工具：工具注册表按会话读它的设置，不在时没有工具
      const selection: ToolSelection = this.caps.tools.present
        ? this.caps.tools.use.selectionOf(sessionId, platform)
        : { groups: [], switches: {} };
      this.logger.debug(`选的工具: platform=${platform}, selection=${JSON.stringify(selection)}`);
      // 能力里没有 tool_calling 的模型不给工具
      const originalTools =
        !reportOnly && this.caps.tools.present && llm.capabilities.includes(LLMCapabilities.ToolCalling)
          ? this.caps.tools.use.getDefinitions({ selection, sessionId })
          : [];

      const buildOptions = { buildTimeoutMs: this.promptBuildTimeoutMs, signal, timedOut: new Set<string>() };
      const assemble = (messages: Message[], given: readonly TurnInput[], added?: ReadonlySet<Message>) =>
        assemblePromptContributions(
          this.caps,
          {
            messages,
            tools: originalTools,
            history: built.history,
            opening: added ?? opening,
            sessionId,
            platform,
            contextWindow: llm.contextLength,
            only: added && 'turn-hint',
          },
          given,
          buildOptions,
        );
      // 首次、插话和工具返回后都从底稿组装，钩子可为本次请求替换消息或筛选工具。
      const prepareCall = async () => {
        await assemble(base, inputs);
        const data = {
          messages: base,
          tools: [...originalTools],
          acceptsImages,
          sessionId,
          platform,
          source: first.source,
          signal,
        };
        await this.caps.hooks.use.run('agent:llm:before', data, undefined, { warnOnStall: true });
        return data;
      };
      const nextCall = async () => {
        let data = await prepareCall();
        if (reportOnly) {
          data.tools = [];
          const report: Message = {
            role: 'system',
            content:
              `${noticeBody(first)}\n\n` +
              '本轮只转述以上已确认的结果。沿用当前人设和回复格式，向当前会话自然地说明结果，保留通知中的链接；' +
              '不要调用工具、重新查询状态或继续执行，不把编号、内部流程当成回复正文，也不要编造通知里没有的细节。请给出非空回复。',
            metadata: { injector: WellKnownKinds.HostNotice },
          };
          // 这是结果汇报，不续跑历史工具链。保留人设与对话，去掉会诱发继续查任务的工具协议；通知换成连同转述要求的那一份
          data.messages = data.messages.flatMap(message => {
            if (message.role === 'tool' || message.toolCalls?.length) return [];
            return message.metadata?.injector === WellKnownKinds.HostNotice ? report : message;
          });
        }

        // 等待识别的输入算本轮的一步。只取不必再等的前缀，其余留给后续调用或下一轮。
        // 插话逐条归档、挂图并追加到底稿，再组装提示和运行钩子，让中间件处理新图。
        for (const message of this.queues.joining(turn)) this.awaiting(message, { id: turnId, acceptsImages });
        for (let taken = this.queues.take(turn, ready); taken.length > 0; taken = this.queues.take(turn, ready)) {
          const joined: TurnInput[] = [];
          for (const message of taken) {
            joined.push({ message, archived: await this.archiveIncomingMessage(message, { turnId, entry: 'joined' }) });
            this.queues.archived(message);
            this.logRoute(message, '插入', turnId);
          }
          inputs.push(...joined);
          const given = await this.inputMessages(joined, acceptsImages);
          const added: Message[] = [];
          // 读上文时已经记下的已计入这一轮开头的历史条数
          const count = (at: number | undefined) => {
            if (at === undefined || at > built.readThrough) historyMessages++;
          };
          // 读上文时已定稿的都交给过了，因条数上限没发的也算
          const known = recordedStamps(inputs);
          const unheard = (at: number) => !known.has(at) && (at > built.readThrough || built.unsettled.has(at));
          for (const [i, input] of joined.entries()) {
            const { recordedAt } = input.message;
            // 一到就记的会话里才有夹在中间的话。它们算上文：裁剪时随历史丢，不当作这一轮的输入
            if (recordedAt !== undefined) {
              for (const heard of await this.heardBetween(sessionId, heardThrough, recordedAt, unheard)) {
                added.push(heard);
                built.history.add(heard);
                count(heard.timestamp);
              }
              heardThrough = recordedAt;
            }
            added.push(given.messages[i]);
            count(recordedAt ?? input.archived?.timestamp);
          }
          added.push(joinedNote());
          if (given.unseen) added.push(given.unseen);
          const aims = multiParty ? this.aimsOf(joined) : null;
          if (aims) added.push(aims);
          // 贴着这一轮的提示按插进来的这几条另给一份，先前的不动
          await assemble(added, joined, new Set(added));
          base.push(...added);
          data = await prepareCall();
        }
        return data;
      };

      /** 记过日志的硬裁剪，删得最多的一次删了几条 */
      let removed = 0;
      /** 先接着上一次的，每次调用之后更新 */
      let measure = this.measureOf(sessionId, built.history);
      /** 这一轮发出的请求至多多大（估算）、至多申请多少输出：端点不收、裁短过的，之后各次都先照收下的那份来 */
      let fits = { size: Infinity, output: Infinity };
      const trimForCall = ({ messages, tools }: ModelCall) => {
        const budget = this.computeTokenBudget(llm.contextLength, maxTokens);
        const { history } = built;
        const sent = this.trimMessages(messages, budget, llm.contextLength, history, tools, measure, fits.size);
        if (messages.length - sent.messages.length > removed) {
          removed = messages.length - sent.messages.length;
          this.logger.info(`上下文硬裁剪: session=${sessionId}, ${messages.length} → ${sent.messages.length} 条消息`);
        }
        return sent;
      };

      let remembered: LastRequest | undefined;
      /** 上一次请求发出的工具定义：格式重试带着同一份（请求开头不变），这一次不许调用 */
      let sentTools: ToolDefinition[] = [];
      /**
       * 硬裁剪之后发出。一段都没交出就报错、服务商又没明说不给用的，说不清是不是太长：先原样再发一次，还不收才当成太长，照 SHORTER
       * 裁短了发。每次调用各自这样来，至多发四次
       */
      const requestModel = async (call: ModelCall, toolChoice?: 'none') => {
        // 组提示、等图片描述、跑工具的时候它的插件可能重载；刚换好又撤下的再换一次
        do await renewModel();
        while (isWithdrawn());
        const { tools } = call;
        const start = Date.now();
        sentTools = tools;
        let sent = trimForCall(call);
        let requested: number;
        let response: Awaited<ReturnType<typeof this.consumeStream>>;
        let repeated = false;
        /** 这次调用裁到了几成 */
        let share = 1;
        /** 这一轮先前的调用没裁短过：头一次发出的就是整份 */
        const intact = fits.size === Infinity;
        /** 头一次发出的多大（估算） */
        let firstSize = 0;
        while (true) {
          signal.throwIfAborted();
          if (!repeated) firstSize = sent.estimate;
          // 硬裁剪保留本轮输入和最后一组调用。连这部分也放不下时，停止请求并说明原因。新来的是什么说不准：照估算放得下的就发，收不收由
          // 模型服务说
          const room = llm.contextLength - Math.min(sent.used, sent.estimate);
          if (room < 1) throw new TextError(t('contextFull', { limit: llm.contextLength }));
          requested = Math.min(room, maxTokens, fits.output);
          const request = {
            messages: sent.messages,
            sessionId,
            tools: tools.length ? tools : undefined,
            toolChoice,
            maxTokens: requested,
            signal,
            ...thinking(),
          };
          let answering = false;
          const onChunk = () => {
            answering = true;
          };
          this.logger.debug(`LLM 请求: ${sent.messages.length} 条消息, ${tools.length} 个工具, maxTokens=${requested}`);
          modelInfo ??= { provider: llm.providerId, model: llm.id };
          requesting = true;
          try {
            response = await this.consumeStream(llm, request, platform, reportOnly ? undefined : turnId, onChunk);
            break;
          } catch (err) {
            if (answering || signal.aborted) throw err;
            if (isTransient(err)) {
              if (!isWithdrawn()) throw err;
              // 等着重试的时候它的插件重载了：换成重载之后的再发
              do await renewModel();
              while (isWithdrawn());
              sent = trimForCall(call);
              continue;
            }
            const limit = llm.contextLength - maxTokens;
            const next = SHORTER.find(each => each < share);
            if (isWithdrawn() || isDenied(err) || (repeated && !next)) throw err;
            this.logger.warn(`模型没有接受请求，${repeated ? '裁短后' : '原样'}重发: ${toSource(textOf(err))}`);
            if (repeated && next) {
              // 输出照这次申请的裁：余地小时它早就不到上限的几成，照上限裁等于没裁
              fits = {
                size: Math.min(sent.estimate * SHORTER[0], Math.min(firstSize, limit) * next),
                output: Math.ceil((requested * next) / share),
              };
              share = next;
              sent = trimForCall(call);
            }
            repeated = true;
          }
        }
        const { messages, estimate } = sent;
        const shortened = fits.size < Infinity;
        const u = response.usage;
        const reported = u?.promptTokens ?? 0;
        // 不到估算四分之一的没有照实报（有的端点一律报个小数、只报最后一句的，或不含缓存的部分）：再省的分词也到不了。与没报一样，仍照
        // 先前量的
        const actual = reported >= estimate / 4 ? reported : 0;
        const used = actual || sent.used;
        // 带图的至多照先前的算：一张图的用量各家差几十倍，不能算到之后只有文字的请求上
        const counted = messages.some(m => m.images?.length) ? Math.min(used, tokensOf(measure, estimate)) : used;
        // 回复接着就在下一份里，疏密与这一份相同
        const reply = estimateMsgTokens({ ...response, role: 'assistant' });
        const replied = reply * Math.min(counted / estimate, MAX_DENSITY);
        // 每次模型调用之后发一次用量：used 取模型服务返回的输入 token，拆分按这次发出的消息与工具定义估算
        await this.emitTokenUsage({
          sessionId,
          platform,
          turnId,
          contextWindow: llm.contextLength,
          maxTokens: requested,
          ...sent,
          trimmed: sent.trimmed || shortened,
          used,
          reply: Math.round(replied),
          historyMessages,
          historyLimit,
        });
        // 工具图只随紧接着的一次请求发出，之后的工具调用、格式重试和追问都复用文字。
        base = base.map(withoutToolImages);
        // 不收才多丢的不记：不一定是太长，下一轮照旧发整份
        const dropped = shortened ? measure.dropped : sent.dropped;
        // 小的一份多半是固定的开头，看不出疏密，不认
        if (actual >= sent.tokenBudget / 8) {
          const latest = { estimate: estimate + reply, actual: counted + replied };
          if (!shortened || !measure.estimate) measure = latest;
          else if (intact) {
            // 不收才裁短的只量到留下的那截，整份先前量过：裁掉的照先前的疏密补上，不低于照先前那份算的
            const cut = (firstSize - estimate) * densityOf(measure);
            const all = firstSize + reply;
            measure = { estimate: all, actual: Math.max(tokensOf(measure, all), latest.actual + cut) };
          }
        }
        measure = { ...measure, dropped };
        this.measures.set(sessionId, measure);
        // followUp 只接没有未完成工具调用的请求。底稿之后还会追加消息。
        if (!attemptedTools(response)) {
          remembered = {
            model: resolved.id,
            messages: messages.map(withoutToolImages),
            tools,
            used: messages.some(m => m.role === 'tool' && m.images?.length) ? 0 : actual,
          };
          if (first.hostNotice) remembered.notice = inputs[0].archived;
          slot.last = remembered;
        }
        let completionTokens = modelInfo?.completionTokens;
        for (const each of u?.attempts ?? (u ? [u] : []))
          completionTokens = (completionTokens ?? 0) + each.completionTokens;
        modelInfo = {
          provider: llm.providerId,
          model: u?.attempts?.at(-1)?.model ?? llm.id,
          ...(u?.promptTokens !== undefined && { promptTokens: u.promptTokens }),
          ...(u?.cachedPromptTokens !== undefined && { cachedPromptTokens: u.cachedPromptTokens }),
          ...(completionTokens !== undefined && { completionTokens }),
        };
        requesting = false;

        // 正文写到一半就停下（停在输出上限、被内容审查截断）：末尾标明，时间线与界面上的同一份。一个字都没写的在收尾处报。带工具调用的
        // 断在参数里；写成信封的（人设的结构化输出）断了就不合格，合格的是完整的
        const cutShort = CUT_SHORT.get(response.finishReason);
        if (cutShort && response.content.trim() && !response.toolCalls?.length && !built.readReply) {
          const note = toSource(t(cutShort.note));
          response.content += note;
          if (!reportOnly) {
            const last = response.segments.at(-1);
            if (last?.type === 'text') last.content += note;
            else response.segments.push({ type: 'text', content: note });
            await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, contentDelta: note });
          }
        }
        turnSegments.push(...response.segments);
        return { response, messages, start };
      };
      const askModel = async (iteration?: number) => {
        const { response: result, messages, start } = await requestModel(await nextCall());
        // 钩子可以替换回复，生成进度里的 callId 和工具名仍按这一版的调用位置取。
        const { generating } = result;
        this.debugLogResponse(result, Date.now() - start, iteration);
        const data: HookContextMap['agent:llm:after'] = { response: result, messages };
        await this.caps.hooks.use.run('agent:llm:after', data);
        return { generating, response: data.response };
      };
      // 裁剪消息以确保不超过上下文窗口
      let { generating, response } = await askModel();

      const assistantMetadata = this.buildAssistantMetadata(first, turnId);

      const toolResultMaxTokens = () => Math.floor(llm.contextLength * this.toolResultMaxRatio);
      const limitResult = (result: string, name: string) => {
        const tokens = estimateTextTokens(result);
        const limit = toolResultMaxTokens();
        if (tokens <= limit) return result;
        const note = `\n... [工具输出已截断，原始长度 ${result.length} 字符]`;
        const budget = limit - estimateTextTokens(note);
        const keepNote = budget >= 0;
        const kept = tokenPrefixLength(result, keepNote ? budget : limit);
        this.logger.info(`工具结果过长 (约 ${tokens} token，${result.length} 字符)，截断至 ${kept} 字符: ${name}`);
        return truncateChars(result, kept, keepNote ? note : '');
      };
      // 工具调用循环：上限没设即不限
      let iterations = 0;
      const withinLimit = () => maxToolIterations === undefined || iterations < maxToolIterations;
      while (!reportOnly && response.toolCalls && response.toolCalls.length > 0 && withinLimit()) {
        if (signal.aborted) throw new DOMException('Generation aborted', 'AbortError');
        iterations++;
        this.logger.debug(`工具调用迭代 ${iterations}: ${response.toolCalls.map(tc => tc.function.name).join(', ')}`);

        // 先解析各次调用的参数：解析不了的，写进本回合消息与存档的那次调用的 arguments 换成 {}（见 parseToolArguments）。各次按模型写的
        // 先后排：回复没写完就停下时，断在半路的只会是最后一次，前面的都写完了
        const ids = new Set<string>();
        const parsedCalls = response.toolCalls.map((call, position, { length }) => {
          // 同一批的调用与结果按 id 配对。保留首次出现的非空 id，空号和重号在归档和执行前统一换号。
          const id = !call.id || ids.has(call.id) ? crypto.randomUUID() : call.id;
          ids.add(id);
          return parseToolArguments(
            id === call.id ? call : { ...call, id },
            position === length - 1 ? response.finishReason : undefined,
          );
        });
        const toolCalls = parsedCalls.map(parsed => parsed.toolCall);

        const assistantToolMessage: Message = {
          role: 'assistant',
          content: response.content,
          toolCalls,
          reasoningContent: response.reasoningContent,
          metadata: assistantMetadata,
        };
        const toolMessages: Message[] = [];
        // 各次调用的 id：生成进度、开始与结束事件、工具上下文都带它。同一位置生成参数时报过同一个工具的进度，用那时配的
        // （会话里已有它的工具卡）；没报过的、或钩子改过调用列表而对不上的现在生成，免得接管画着别的工具的卡，并在写下调用
        // 之前推一次进度，它的卡才先于之后写进存档的条目。自己生成而不用模型给的 toolCall.id——模型给的 id 不保证唯一（有的
        // provider 用毫秒时间戳加序号拼，并发的两轮会撞上），而 callId 要在全局配对开始与结束。模型的 id 只留在发回模型的 tool
        // 消息里配对调用与结果
        const callIds: string[] = [];
        for (const [index, { function: fn }] of toolCalls.entries()) {
          const generated = generating.get(index);
          const reported = generated?.name === fn.name;
          const callId = reported ? generated.callId : crypto.randomUUID();
          callIds.push(callId);
          if (reported) continue;
          const toolCallProgress = { index, name: fn.name, charsAccumulated: fn.arguments.length, callId };
          await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, toolCallProgress });
        }
        // 发出调用时先写下带调用的这条回复：工具执行当中写进存档的条目（经工具发出的文件、别人这时说的话）排在它之后，
        // 会话里的工具卡留在调用处。各次的结果在这一批都返回之后写下
        const savedCall = await this.saveToMemory(sessionId, { ...assistantToolMessage, timestamp: Date.now() });
        // 将 assistant 消息 (含 toolCalls) 加入历史，带上存档记下的时间戳（followUp 据此认出请求里的存档消息）。服务商要带回的
        // replay（里面解析不了的参数由服务商换掉）只交给这一轮的下一次请求、不随落库的那条存：每轮的易变块不落库，上一轮的思考块到
        // 下一轮总对不上，带回去只会让服务商把之后的思考块一并丢掉
        base.push({
          ...assistantToolMessage,
          replay: response.replay,
          ...(savedCall && { timestamp: savedCall.timestamp }),
        });

        /**
         * 一批工具调用的上下文，按这批开始那一刻已送进模型的输入构造：会话、发言者、这一轮的人与入站回合由 originTurnOf 拼（字段语义
         * 见它与 ToolCallContext）；入站回合只有这里填，工具据此正向区分真人消息与内部注入。叠进来的人从下一批起算，已执行的不追溯。
         * 续做取发起它的那一轮的发言者只用在这里，归档与提示词贡献仍按输入本身的 userId
         */
        const toolCtx: ToolCallRequest = {
          ...originTurnOf(inputs.map(input => input.message) as [IncomingMessage, ...IncomingMessage[]]),
          // 恒给：执行闸与列举面同一份选择，叫出没下发的名字也执行不了
          selection,
          // 为 true 时本循环把 ToolExecutionResult.images 挂到 tool 消息交给主模型（出口由 prepareLLMMessages 编码）
          acceptsImages,
          // 回合中止信号：等审批期间这一轮被停下时，还没执行的工具不再执行
          signal,
          turnId,
          contextWindow: llm.contextLength,
          resultMaxTokens: toolResultMaxTokens(),
        };

        /** 前面几次都交给工具服务了（或没交成）的时刻 */
        let handedOver = Promise.resolve();
        // 按叫的先后交给工具服务，它照这个先后做，只有可以同时做的才同时做；执行前的钩子一起跑，各要多久不一定
        const parallelResults = await Promise.all(
          parsedCalls.map(async (parsed, position) => {
            const { toolCall } = parsed;
            const callId = callIds[position];
            let toolT0: number | undefined;
            const outcome = (
              { name: toolName, args: toolArgs }: Pick<HookContextMap['agent:tool:before'], 'name' | 'args'>,
              result: string,
              endTime: number,
              resultImages?: ToolExecutionResult['images'],
              resultMetadata?: Record<string, unknown>,
            ) => {
              const startTime = toolT0 ?? endTime;
              // 返回的这一刻就看：同一批里别的还没返回时 agent 才停下的，这一次是正常做完的
              const { interrupted } = turn;
              return {
                toolCall,
                callId,
                result,
                toolName,
                toolArgs,
                startTime,
                endTime,
                resultImages,
                resultMetadata,
                interrupted,
              };
            };
            /** 这次调用已经发的都送达了的时刻 */
            let announced = Promise.resolve();
            // 会话里的工具卡跟着开始与结束走：没执行就失败的调用（参数不合法、执行前的钩子出错）同样发一对，
            // 结束带回给模型的错误，否则那张卡一直停在生成中。前一条送达了才发后一条，监听的一方按先后收到
            const announce = (
              phase: ToolExecuteMessage['phase'],
              toolName: string,
              toolArgs: Record<string, unknown>,
              result?: string,
            ) => {
              announced = announced.then(() =>
                this.caps.events.use.emit('tool:execute', {
                  sessionId,
                  turnId,
                  callId,
                  platform,
                  toolName,
                  args: toolArgs,
                  phase,
                  result,
                }),
              );
              return announced;
            };
            if ('error' in parsed) {
              // 参数不是合法 JSON 对象：跳过本次执行，把错误当工具结果回给模型重新生成 arguments。
              // 不能按空参数执行：「无必填参数」的工具会真的空参跑一遍（副作用已发生，模型却不知情）。
              this.logger.warn(`工具参数解析失败: ${toolCall.function.name}: ${parsed.error}`);
              const failedAt = Date.now();
              const result = limitResult(JSON.stringify({ error: parsed.error }), toolCall.function.name);
              await announce('start', toolCall.function.name, {});
              await announce('end', toolCall.function.name, {}, result);
              return outcome({ name: toolCall.function.name, args: {} }, result, failedAt);
            }

            const callCtx: ToolCallRequest = { ...toolCtx, callId };
            // Hook: agent:tool:before — 插件可以拦截或修改工具调用
            const toolBeforeData = { name: toolCall.function.name, args: parsed.args, toolCallContext: callCtx };
            // 单个工具的链路异常（钩子 / 守卫 / 结果处理抛错）只算该工具失败，转成它自己的错误结果：
            // 整批照常落定、结果都落库，兄弟工具已发生的副作用不会因连坐而从历史里消失。
            // executeDone 区分失败发生在执行前还是执行后——后者须明说「已执行」，免得模型重做有副作用的操作。
            let executeDone = false;
            const earlier = handedOver;
            let handOver = () => {};
            handedOver = new Promise(resolve => {
              handOver = resolve;
            });
            try {
              await this.caps.hooks.use.run('agent:tool:before', toolBeforeData);

              /** 轮到了：通知平台工具开始执行。catch 据 toolT0 判断开始发过没有 */
              const onStart = () => {
                toolT0 = Date.now();
                this.logger.debug(`工具执行: ${toolBeforeData.name} 参数=${formatToolArgsForLog(toolBeforeData.args)}`);
                return announce('start', toolBeforeData.name, toolBeforeData.args);
              };
              await earlier;
              const running: Promise<ToolExecutionResult> = this.caps.tools.present
                ? this.caps.tools.use.execute(toolBeforeData.name, toolBeforeData.args, { ...callCtx, onStart })
                : onStart().then(() => ({
                    content: JSON.stringify({ error: '没有工具服务，请启用 @aalis/plugin-tools' }),
                  }));
              handOver();
              // 没当场开始的，排在同一步里前面几次的后面
              if (toolT0 === undefined) void announce('queued', toolBeforeData.name, toolBeforeData.args);
              const executed = await running;
              // 没轮到就收掉的（这一轮停下、工具服务停用）：补上开始，与结束配成一对
              if (toolT0 === undefined) await onStart();
              executeDone = true;
              // 工具交给主模型看的图：主模型能看图时才随本回合的 tool 消息走（出口由 prepareLLMMessages 编码），
              // 不能看时工具硬塞的也不交，模型只读文字结果；不进钩子/事件/时间线（那些面都是文本），
              // 也不落库（见下文写下结果处）。
              const resultImages = acceptsImages ? executed.images : undefined;

              // Hook: agent:tool:after — 插件可以处理工具执行结果，写进 metadata 的随结果落库
              const toolAfterData = {
                name: toolBeforeData.name,
                result: executed.content,
                toolCallContext: callCtx,
                metadata: {} as Record<string, unknown>,
              };
              await this.caps.hooks.use.run('agent:tool:after', toolAfterData);
              const result = limitResult(toolAfterData.result, toolBeforeData.name);
              const toolEndTime = Date.now();

              this.logger.debug(`工具完成: ${toolBeforeData.name} (${toolEndTime - toolT0!}ms) 结果=${result}`);

              // 通知平台：工具执行完成
              await announce('end', toolBeforeData.name, toolBeforeData.args, result);

              return outcome(toolBeforeData, result, toolEndTime, resultImages, toolAfterData.metadata);
            } catch (err) {
              // 执行后的失败不回退到原始结果（fail-closed）：after 钩子可能是脱敏钩子，失败时原始输出不能漏给模型
              const reason = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `工具${executeDone ? '已执行，但结果处理' : '调用'}失败: ${toolBeforeData.name} (${reason})`,
              );
              const failedAt = Date.now();
              const result = limitResult(
                JSON.stringify({
                  error: executeDone ? `工具已执行，但结果处理失败：${reason}` : `工具调用失败：${reason}`,
                }),
                toolBeforeData.name,
              );

              // 执行前就失败的补发开始，再发配对的结束（emit 恒 resolve）
              if (toolT0 === undefined) await announce('start', toolBeforeData.name, toolBeforeData.args);
              await announce('end', toolBeforeData.name, toolBeforeData.args, result);
              return outcome(toolBeforeData, result, failedAt);
            } finally {
              void earlier.then(handOver);
            }
          }),
        );

        // 按原始 toolCalls 顺序将结果推入消息列表 + 时间线
        for (const {
          toolCall,
          callId,
          result,
          resultImages,
          resultMetadata,
          toolName,
          toolArgs,
          startTime,
          endTime,
          interrupted,
        } of parallelResults) {
          // callId 随工具结果与时间线落库：没回复就收尾的一轮只落工具调用组，历史里的工具卡靠它对回这次调用
          const toolMessage: Message = {
            role: 'tool',
            content: result,
            toolCallId: toolCall.id,
            ...(resultImages && resultImages.length > 0 ? { images: resultImages } : {}),
            metadata: {
              ...resultMetadata,
              [WellKnownMetadataKeys.TurnId]: turnId,
              [WellKnownMetadataKeys.CallId]: callId,
              ...(interrupted && { [WellKnownMetadataKeys.AgentStopped]: true }),
              // Provider 回放必须保留它实际调用的 dispatch_tool；归档另记守卫实际执行的真名。
              ...(toolName !== toolCall.function.name
                ? {
                    [WellKnownMetadataKeys.ActualToolName]: toolName,
                    [WellKnownMetadataKeys.ActualToolArguments]: toolArgs,
                  }
                : {}),
            },
          };
          base.push(toolMessage);
          toolMessages.push(toolMessage);

          // 工具调用追加到本回合的统一时间线
          turnSegments.push({
            type: 'tool_call',
            name: toolName,
            args: toolArgs,
            result,
            startTime,
            endTime,
            callId,
          });
        }
        historyMessages += 1 + toolMessages.length;

        // 同一个时间戳交给存档：它的时钟把这几条按写入先后往后错开
        const resultsAt = Date.now();
        for (const toolMessage of toolMessages) {
          // 工具交出的图只服务本回合的主模型（data URI 体积大、历史回看也不再需要它），不落库
          const saved = await this.saveToMemory(sessionId, { ...withoutToolImages(toolMessage), timestamp: resultsAt });
          // 交给下一次请求的这一条带上记下的时间戳：存档把同一毫秒的几条往后错开
          if (saved) toolMessage.timestamp = saved.timestamp;
        }
        savedGroups = true;

        ({ generating, response } = await askModel(iterations));
      }

      // 最后一次模型调用返回了最后的回复：这一轮不再收输入，还没插进去的转为排队
      this.queues.close(turn);

      // 检测是否因工具调用次数达到上限而退出循环
      const toolLimitReached = !withinLimit() && response.toolCalls != null && response.toolCalls.length > 0;
      if (toolLimitReached) {
        this.logger.warn(`工具调用达到上限 (${maxToolIterations})，session=${sessionId}`);
      }

      // 保留原始 LLM 输出：没有中间件改写落库内容时，落库的就是它
      let rawLlmContent = toolLimitReached ? '' : (response.content ?? '');

      // Hook: agent:reply:before — 插件可以修改最终回复
      const responseData: HookContextMap['agent:reply:before'] = {
        content: rawLlmContent,
        sessionId,
        platform,
        attempt: 0,
      };
      let visibleContent = '';
      const validateReply = async (): Promise<void> => {
        // 只转述通知和格式重试都不执行工具，调用前言不能交给钩子当作回复。
        const called = attemptedTools(response);
        if (called) responseData.content = '';
        await this.caps.hooks.use.run('agent:reply:before', responseData, async () => {
          Object.assign(responseData, built.readReply?.(responseData.content));
        });
        visibleContent = responseData.visibleContent ?? responseData.content;
        // 误调用工具或静默先给模型一次纠正机会，复用格式重试预算，不能无限尝试或执行工具。
        const replyLinks = reportOnly ? noticeUrls(visibleContent) : [];
        const missingLink = noticeLinks.some(link => !replyLinks.includes(link));
        if (called || (reportOnly && (!visibleContent.trim() || missingLink))) {
          // 不只转述时，第一版带了调用的已进工具循环，到这里的只会是以 tool_calls 结束却没带调用；格式重试不许调用，带了就不合格
          const toolCallRejected = responseData.attempt ? 'retryToolCallRejected' : 'toolCallsWithoutCalls';
          responseData.rejection ??= t(reportOnly ? 'reportOnlyRejected' : toolCallRejected);
          if (reportOnly) {
            responseData.maxRetries = Math.max(1, responseData.maxRetries ?? 0);
            responseData.retryFeedback =
              `${responseData.retryFeedback ?? ''}\n本轮只需转述已给出的宿主结果，不要调用工具或查询状态。` +
              '请沿用当前人设和规定的回复格式，给出包含结果与已有链接的非空回复。';
          }
        }
        const { rejection } = responseData;
        if (rejection === undefined || reportOnly) return;
        turnSegments.push({ type: 'rejected', reason: rejection });
        await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, rejected: rejection });
      };
      if (!toolLimitReached) await validateReply();

      // 重试循环：这一版不合格（人设服务的解码函数或中间件判的）时，把失败的 assistant 输出与系统反馈追加到消息列表，重新请求
      // LLM，最多 maxRetries 次（由判的那一方给，plugin-persona 取 outputFormat.retries，缺省 1）。
      // 上游吐空流同样会被判不合格：此时没有可回放的失败输出，只追加系统反馈再请求一次。
      const maxRetries = responseData.maxRetries ?? 0;
      let attempt = 0;
      while (responseData.rejection !== undefined && attempt < maxRetries) {
        attempt++;
        this.logger.debug(
          `agent:reply:before 请求重试 (attempt=${attempt}/${maxRetries}, session=${sessionId}): ${responseData.retryFeedback ?? '(无反馈)'}`,
        );
        if (rawLlmContent.length > 0) base.push({ role: 'assistant', content: rawLlmContent });
        base.push({
          role: 'system',
          content: responseData.retryFeedback ?? '上一次回复未能通过格式校验，请严格按照系统提示中规定的格式重新输出。',
          metadata: { injector: FEEDBACK_INJECTOR },
        });
        await assemble(base, inputs);
        ({ response } = await requestModel({ messages: base, tools: sentTools }, 'none'));
        rawLlmContent = response.content ?? '';

        // 用新输出再次跑 hook
        responseData.content = rawLlmContent;
        responseData.archiveContent = undefined;
        responseData.visibleContent = undefined;
        responseData.rejection = undefined;
        responseData.retryFeedback = undefined;
        responseData.attempt = attempt;
        await validateReply();
      }

      // 名额用完仍不合格：丢掉正文，这一轮不回复
      if (responseData.rejection !== undefined) {
        this.logger.warn(
          `回复不合格、重试用尽 (${maxRetries} 次)，丢弃 (session=${sessionId})：${toSource(responseData.rejection)}; 原文=${rawLlmContent.slice(0, 300)}`,
        );
        visibleContent = '';
      }

      // 停在输出上限（会思考的模型把思考也算在内）或被内容审查拦下，一个字的正文都没有，或信封没写全：不是她不想说话
      const isUnwritten = responseData.rejection !== undefined || !rawLlmContent.trim();
      const cutShort = CUT_SHORT.get(response.finishReason);
      if (cutShort && isUnwritten && !toolLimitReached) throw new TextError(t(cutShort.failure));

      const replyContent = responseData.content;
      const archiveContent = responseData.archiveContent ?? rawLlmContent;

      // 提交点：此后的流结束标记、落库与外发成组执行。流结束后到这里之间（llm:after / 工具循环退出 /
      // reply:before / 重试）被停下的回合（停止键、禁言、停机等），走下方 AbortError 收尾，不落库、不外发。
      if (signal.aborted) throw new DOMException('Generation aborted', 'AbortError');

      this.queues.finish(turn);
      // 发出流结束标记
      await this.caps.events.use.emit('outbound:stream', {
        sessionId,
        turnId,
        platform,
        done: true,
        toolLimitReached,
      });

      // 空回复（outputFormat 中 reply 字段为空字符串或仅空白）时静默，不发送消息
      if (!visibleContent.trim()) {
        this.logger.debug(`空回复，跳过发送 (session=${sessionId})`);
        return await end('silent');
      }

      // 在 assistant 最终持久化时记录 modelInfo：前端从消息历史可还原 "这条回复
      // 由哪个 model 生成、用了多少 token"，方便用户验证模型切换是否生效。
      const finalAssistantMetadata: Record<string, unknown> = {
        ...assistantMetadata,
        [MEASURE]: measure,
        [WellKnownMetadataKeys.ModelInfo]: modelInfo,
        [WellKnownMetadataKeys.TurnRecord]: recordOf('replied'),
      };
      // 落库的是信封（如 outputFormat 的整串 JSON）时，另带解码后的可见正文，供检索和摘要目录用
      if (visibleContent !== archiveContent) {
        finalAssistantMetadata[WellKnownMetadataKeys.VisibleContent] = visibleContent;
      }

      // 保存最终 assistant 回复：落库存信封原文，之后的回合交给模型的也是这一份
      const saved = await this.saveToMemory(sessionId, {
        role: 'assistant',
        content: archiveContent,
        reasoningContent: reportOnly ? undefined : response.reasoningContent,
        timestamp: Date.now(),
        metadata: finalAssistantMetadata,
        segments: shownSegments(),
      });
      recorded = true;
      // followUp 接上的回复：落库的这一条（带记下的时间戳），补在这一轮最后那次请求记下的那份上（那份之后被丢掉了也无妨，不会再被读到）
      if (saved && remembered) remembered.reply = saved;

      // 外发给平台：只带正文与这条回复的模型和 token，思考与时间线只在上面落库的消息上；
      // 正文是她写的，其中的 @、媒体与引用标记交适配器解析
      await this.dispatchOutbound({
        content: replyContent,
        sessionId,
        platform,
        ...(first.hostNotice ? { hostNotice: { kind: first.hostNotice.kind, id: first.hostNotice.id } } : {}),
        ...(first.hostNotice?.replyTo ? { replyTo: first.hostNotice.replyTo } : {}),
        markup: true,
        source: 'agent',
        turnId,
        modelInfo,
      });
      // Hook: agent:turn:after — 插件可以在完整消息周期结束后做后处理
      return await end('replied', { reply: replyContent });
    } catch (err) {
      // 中止错误 — 静默退出，前端通过 outbound:stream done 清理 buffer。
      //
      // 被停下的一轮里已完成的工具调用组留在历史里，不回滚：调用在发出时写下，结果在并行工具全部落定后写下（单个工具的
      // 异常已在闭包内转成它自己的错误结果），停下时这一批照样等到都返回、写下结果才抛出，留下的只可能是「已落定、副作用已
      // 发生」的工具调用对；删掉它们等于让 agent 忘记自己刚做过的有副作用的事（戳一戳、发送消息、调度任务等），下一轮会重复
      // 调用。执行当中进程退出留下的不完整的组（assistant tool_calls 缺 tool result）由 modelHistory 在装载历史时补上说明。
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        await endStream();

        // 中止也发 agent:turn:after，订阅方按实际结局收尾。
        return end('aborted');
      }

      this.queues.finish(turn);
      // 模型请求瞬时失败（重试也没成，或流式交出一块之后断开）的是被打断，别的是出错
      const outcome = isTransient(err) ? 'interrupted' : 'error';
      const error = textOf(err);
      if (outcome === 'interrupted') this.logger.warn(`这一轮被打断: ${toSource(error)}`);
      else this.logger.error(`处理消息失败: ${toSource(error)}`);

      // 异常同样要结束流：不发 done，会话里流式输出的条目不结束。顺序与正常收尾一致——先 done 再发消息。
      await endStream();
      if (!reportOnly) {
        const text = t(outcome === 'interrupted' ? 'turnInterrupted' : 'turnError', { error });
        await this.dispatchOutbound({ content: toSource(text), text, sessionId, platform, source: 'system', turnId });
      }

      // 异常也是回合终态：同样发 turn:after，等这一轮结果的订阅方才收得了尾。
      return end(outcome, { error });
    }
  }

  /**
   * 构建发送给 LLM 的消息列表。历史按会话的条数线成段丢弃（见 readHistory）：historyLimit 为 0 时发全部活跃历史，
   * 跳过这一轮各条输入的归档与截断点 cut 之后一到就记下、还没判完的各条（见 modelHistory）。historyMessages 是会话活跃历史里对话
   * 消息的条数（事件标记不算；含已归档的这一轮的输入与没发给模型的部分），与之后的清洗、裁剪无关；history 是发出的历史那一段的消息
   * 对象，硬裁剪按它认出历史；readThrough 是已计数历史的末尾时间戳（含跳过的），unsettled 是其中还没判完、跳过了的。历史之后先是各条输入
   * （或指令块），再是附件描述怎么用、易变块、由排着的真人消息开的一轮的说明、看不了的图、多方房间里各条输入对谁说的：每轮都变的排在
   * 输入之后，到输入为止的那一段下一轮原样排在最前面，服务商存下的前缀接得上。acceptsImages 是这一轮的主模型能不能看图，
   * media 缺席时由它定当轮的图交不交；model 是这一轮的主模型的 id，写进系统提示
   */
  private async buildMessages(
    turn: Turn,
    inputs: readonly TurnInput[],
    cut: number,
    historyLimit: number,
    acceptsImages: boolean,
    multiParty: boolean,
    personaOpts: PersonaSessionOptions,
    model: string,
  ): Promise<{
    messages: Message[];
    historyMessages: number;
    history: Set<Message>;
    readThrough: number;
    unsettled: ReadonlySet<number>;
    readReply: ReturnType<NonNullable<PersonaService['getReplyReader']>>;
  }> {
    const messages = [this.buildSystemPrompt(personaOpts, model)];
    // 与系统提示同一刻取
    const readReply = this.caps.persona.present ? this.caps.persona.use.getReplyReader?.(personaOpts) : undefined;
    const history = new Set<Message>();
    let historyMessages = 0;
    let readThrough = -Infinity;
    let unsettled: ReadonlySet<number> = new Set();
    const { sessionId } = turn;

    // 历史消息：跳过这一轮的输入
    try {
      const past = await this.modelHistory(sessionId, historyLimit, { skip: recordedStamps(inputs), cut });
      historyMessages = past.count;
      readThrough = past.readThrough;
      unsettled = past.unsettled;
      if (past.dropped > 0) {
        this.logger.warn(`历史里有对不上调用的工具结果，已跳过 ${past.dropped} 条 (session=${sessionId})`);
      }
      for (const m of past.messages) {
        messages.push(m);
        history.add(m);
      }
    } catch (err) {
      this.logger.warn('获取历史消息失败:', err);
    }

    // 这一轮的输入。带来源的注入各自成一轮，宿主通知与委派只有这一条
    const first = inputs[0].message;

    // 宿主通知分支：宿主撰写的事件通知不是任何人的发言，与 proactive 一样以 system 呈现、
    // 不推当前 user 消息与易变块。不可信段只在当轮接在宿主正文之后（归档只留正文），
    // 之后的回合从历史里只看得到宿主正文。
    if (first.hostNotice) {
      messages.push({
        role: 'system',
        content: noticeBody(first),
        metadata: { injector: WellKnownKinds.HostNotice },
      });
      return { messages, historyMessages, history, readThrough, unsettled, readReply };
    }

    // proactive 分支：别的会话写给本会话的（子代理的任务、会话之间传的话、工作流的节点）
    //
    // 这条消息不是用户请求，必须作为 system 指令呈现给 LLM，否则 agent 会把它当成
    // 真实用户在指挥（典型 BUG：agent 看到 user 角色的任务指令，回复时使用「您」
    // 「您好」等措辞，把派发方当成了用户）。
    if (first.triggerType === 'proactive') {
      messages.push({
        role: 'system',
        content:
          `[跨会话委派 — 非用户消息]\n` +
          `任务：${first.content}\n\n` +
          `说明：这是你在另一个会话写给这个会话的，不是用户的请求，也不带任何授权；按你的判断处理，` +
          (first.oneWay ? '发件方不接收回复。\n' : '这一轮的回复会交回发件的会话。\n'),
        timestamp: inputs[0].archived?.timestamp,
        metadata: { injector: WellKnownKinds.CrossSessionDelegation },
      });
      return { messages, historyMessages, history, readThrough, unsettled, readReply };
    }

    // 普通用户消息分支
    const said = await this.inputMessages(inputs, acceptsImages);
    messages.push(...said.messages);

    // 正文里有附件的描述（媒体识别的描述、文件说明）时，引导 LLM 综合作答而非逐项转述
    if (said.described) {
      messages.push({
        role: 'system',
        content:
          '用户消息中包含系统预处理的附件描述（图片识别结果和/或文件内容提取）。' +
          '请将这些信息作为参考上下文，结合用户的文字，给出一个自然、连贯的统一回复。' +
          '不要将分析结果逐项列出或分成单独的字段，直接在回复中融合所有信息。',
        metadata: { injector: 'system-other' },
      });
    }

    // 当前时间、会话环境与上一轮状态
    const persona = this.caps.persona.present ? this.caps.persona.use : undefined;
    const volatileCtx = persona?.getVolatilePrompt?.(personaOpts);
    if (volatileCtx) {
      messages.push({ role: 'system', content: volatileCtx, metadata: { injector: VOLATILE_INJECTOR } });
    }

    // 由排着的真人消息开、上一轮也跑了的一轮：说明它们是那一轮进行期间到的
    if (turn.queued && turn.human) messages.push(queuedNote());

    if (said.unseen) messages.push(said.unseen);

    // 多方房间里逐条写明对谁说的
    const aims = multiParty ? this.aimsOf(inputs) : null;
    if (aims) messages.push(aims);

    return { messages, historyMessages, history, readThrough, unsettled, readReply };
  }

  /** 这几条输入发给模型的写法，正文里有没有附件的描述，与说明其中哪几张图没交给它的那一块 */
  private async inputMessages(inputs: readonly TurnInput[], acceptsImages: boolean) {
    const messages: Message[] = [];
    const unseen: Array<{ who: string; note: string }> = [];
    let described = false;
    for (const input of inputs) {
      const { message, described: hasText, note } = await this.inputMessage(input, acceptsImages);
      messages.push(message);
      described ||= hasText;
      if (note) unseen.push({ who: this.labelOf(input), note });
    }
    return { messages, described, unseen: unseenImagesNote(unseen) };
  }

  /**
   * 一条输入发给模型的写法：`(时间) <归档正文>`。正文由 message-archive 烘焙（发送者前缀、引用回复、附件描述）；没有归档的
   * （空闲开话题的提示不落档、归档失败）按同一份拼法自己拼（api-message-archive 的 incomingContent），原图交给主模型的也自己拼：
   * 图的描述不另给它，只留引用，不管写好没有；存进历史的带着，之后的几轮靠它。described 是正文里有没有附件的描述。时间戳取
   * 会话历史里记着这条的那一条的（收到它的时刻）：归档交回的那一条，归档出错时一到就记下的那一条；两样都没有的不带（followUp 的
   * history 只收出自存档的），时间标注取此刻。跨年后标注带上年份。带图的挂上它自己的图，没交给模型的图由 note 写明原因。空闲开话题
   * 的提示以 system 交出
   */
  private async inputMessage(
    { message, archived }: TurnInput,
    acceptsImages: boolean,
  ): Promise<{ message: Message; described: boolean; note?: string }> {
    const imageAtts = message.attachments?.filter(a => a.kind === 'image') ?? [];
    const { media } = this.caps;
    const view = imageAtts.length > 0 && media.present ? media.use.turnImages(message, acceptsImages) : undefined;
    const given = view?.originals ? withoutImageDescriptions(message) : message;
    const described = hasAttachmentDescriptions(given);
    const body = (given === message ? archived?.content : undefined) ?? incomingContent(given, this.speakerDeps());
    const at = archived?.timestamp ?? message.recordedAt;
    const content = modelContent(
      { role: 'user', content: body, timestamp: at ?? Date.now(), metadata: archived?.metadata },
      Date.now(),
    );
    // 空闲提示是宿主写给模型的指令，不是谁的发言：标成本轮的指令块，锚位与裁剪都按它认
    if (message.triggerType === 'idle') {
      return { message: { role: 'system', content, metadata: { injector: WellKnownKinds.IdlePrompt } }, described };
    }
    const userMessage: Message = {
      role: 'user',
      content,
      name: getMessageName(message.userId),
      timestamp: at,
    };

    // 多模态：把 attachments 中的 image 项传递给 LLM（视觉模型多模态字段）。这一轮看不了的图，原因只交给这一次、不进归档，记一条
    // error
    let note: string | undefined;
    if (imageAtts.length > 0) {
      if (view) {
        // media 在场：原样透传。交不交原图与形态由 media 的 agent:llm:before 中间件按看图方式定（交原图的规范化，别的剥掉），
        // 此处不做任何转换——它的描述缓存键与动图提示都按 attachment.data 原串命中，改形态会打散。看不了的原因由它给出
        userMessage.images = imageAtts.map(a => a.data);
        note = view.note;
      } else if (acceptsImages) {
        // media 缺席兜底：存储地址（适配器落盘的附件引用）provider 解不了（当 base64 校验，整轮请求被拒，见
        // test/plugins/media-model-images.test.ts 抬头的 400 事故），经 storage 读出转 data URI，保住「视觉主模型
        // 直通」的基础体验；读不出（storage 缺席/读失败）的不交、写明。其余形态（data URI、http(s)、file:// 等）原样
        // 交给 provider，各按自己的解析器处置。
        const images: string[] = [];
        for (const a of imageAtts) {
          const img = await this.materializeImageWithoutMedia(a.data, a.mimeType);
          if (img) images.push(img);
        }
        if (images.length > 0) userMessage.images = images;
        const unread = imageAtts.length - images.length;
        if (unread > 0) note = toSource(t('imagesUnreadable', { count: unread }));
      } else {
        // media 缺席、主模型看不了：同看图方式「主模型」的规则，写明原因
        note = toSource(t('imagesUnviewable', { count: imageAtts.length }));
      }
    }
    if (note) this.logger.error(`这一轮的图看不了${arrivalTag(message)} session=${message.sessionId}：${note}`);
    return { message: userMessage, described, note };
  }

  /** 一条输入的说话人：与存档的发送者前缀同一条规则（api-message-archive 的 speakerOf） */
  private speakerOf(message: IncomingMessage): Pick<IncomingMessage, 'nickname' | 'userId'> | undefined {
    return speakerOf(message, this.speakerDeps());
  }

  private speakerDeps(): SpeakerDeps {
    return {
      sessionManager: this.caps.sessionManager.use,
      authority: this.caps.authority.present ? this.caps.authority.use : undefined,
    };
  }

  /** 停下标记里停下的人的称呼：与发送者前缀同一条规则，当他在这个会话里说了一句话；没有停下的人时没有 */
  private stopperLabel(sessionId: string, by: Turn['stoppedBy']): string | undefined {
    const speaker = by && this.speakerOf({ content: '', sessionId, platform: by.platform, userId: by.userId });
    return getSenderLabel(speaker?.nickname, speaker?.userId);
  }

  /** 说明里指一条输入的写法：正文前面标的时间与发送者账号（见 inputMessage） */
  private labelOf({ message, archived }: TurnInput): string {
    const now = Date.now();
    const time = `(${formatTimeLabel(archived?.timestamp ?? message.recordedAt ?? now, now)})`;
    const account = this.speakerOf(message)?.userId;
    return account ? `${time} ${account}` : time;
  }

  /**
   * 几条输入各是对谁说的（见 aimOf）：按 labelOf 的写法逐条列出，群友自己设的名字不进系统消息。
   * 从别的平台发进房间的（owner 从 WebUI 往群里发）群里的人看不到，是对她说的；带来源的注入不是谁说的话，不列
   */
  private aimsOf(inputs: readonly TurnInput[]): Message | null {
    return aimGuidance(
      inputs.flatMap(input => {
        const { message } = input;
        if (message.source) return [];
        return {
          who: this.labelOf(input),
          aim: fromElsewhere(message, this.caps.sessionManager) ? 'you' : aimOf(message),
        };
      }),
    );
  }

  /**
   * 消息和工具定义共用的额度 = 上下文长度 × trimThresholdRatio − 一次回复的输出上限 − 512 安全余量。
   * trimThresholdRatio < 1 可提前触发裁剪，默认 1.0 = 用满扣除输出预留后的可用窗口。
   * 真实回合与 token:request 快照共用，两处的预算口径因此一致。
   */
  private computeTokenBudget(contextLength: number, maxTokens: number): number {
    return Math.floor(contextLength * this.trimThresholdRatio) - maxTokens - 512;
  }

  /** 系统提示末尾写明本轮模型。模型与人设等输入不变时，这条消息保持不变。 */
  private buildSystemPrompt(personaOpts: PersonaSessionOptions, model: string): Message {
    // 人设服务对子会话给空串：空的段不占位
    const persona = this.caps.persona.present ? this.caps.persona.use.getSystemPrompt(personaOpts) : '';
    const current = `【当前模型】\n生成你这一轮回复的模型是 ${model}；被问到你是什么模型时以此为准。`;
    const content = [persona, this.systemPrompt, INPUT_CONVENTIONS, DOING_CONVENTIONS, current]
      .filter(Boolean)
      .join('\n\n');
    return { role: 'system', content, metadata: { injector: 'persona' } };
  }

  /**
   * 按下一轮的组法现组一份请求，token:request 的快照与 followUp 共用：系统提示、按条数线读出的历史、agent:prompt 贡献与
   * agent:llm:before（与真实回合同序，先物化贡献块再跑拦截链），再与真实回合一样过硬裁剪。不在回合里：没有输入，各贡献按没有输入
   * 处理；干跑，昂贵的注入者（向量检索、档案加载）据此跳过副作用。交回一条用量的素材，消息与拆分都按裁剪之后的算
   */
  async snapshot(sessionId: string, platform: string, historyLimit: number, { use: llm }: ProviderEntry<LLMModel>) {
    const contextLength = llm.contextLength;
    const maxTokens = getModelMaxOutput(llm);
    const tokenBudget = this.computeTokenBudget(contextLength, maxTokens);
    // 人设覆盖、结构化输出开关、额外提示由人设服务按会话读，都影响系统提示长度
    const messages = [this.buildSystemPrompt({ sessionId, platform }, llm.id)];
    const history = await this.modelHistory(sessionId, historyLimit);
    for (const m of history.messages) messages.push(m);
    const tools =
      this.caps.tools.present && llm.capabilities.includes(LLMCapabilities.ToolCalling)
        ? this.caps.tools.use.getDefinitions({
            selection: this.caps.tools.use.selectionOf(sessionId, platform),
            sessionId,
          })
        : [];
    const llmBeforeData = {
      messages,
      tools,
      acceptsImages: llm.capabilities.includes(LLMCapabilities.Vision),
      sessionId,
      platform,
      dryRun: true,
    };
    const past = new Set(history.messages);
    await assemblePromptContributions(
      this.caps,
      { ...llmBeforeData, history: past, opening: new Set(), contextWindow: contextLength },
      [],
      {
        buildTimeoutMs: this.promptBuildTimeoutMs,
      },
    );
    await this.caps.hooks.use.run('agent:llm:before', llmBeforeData, undefined, { warnOnStall: true });
    const sent = this.trimMessages(
      llmBeforeData.messages,
      tokenBudget,
      contextLength,
      past,
      llmBeforeData.tools,
      this.measureOf(sessionId, past),
    );
    return {
      sessionId,
      platform,
      contextWindow: contextLength,
      maxTokens,
      ...sent,
      tools: llmBeforeData.tools,
      reply: 0,
      historyMessages: history.count,
      historyLimit,
    };
  }

  /**
   * 发 token:usage：各维度的拆分按消息与工具定义估算，按 used 折算成同一口径。
   * 等全部监听者处理完才返回：摘要插件在回合结束时按这一轮最后一条用量判定，不能让它晚于回合结束
   */
  async emitTokenUsage(
    {
      sessionId,
      platform,
      turnId,
      contextWindow,
      maxTokens,
      tokenBudget,
      used,
      messages,
      toolDefsTokens,
      estimate,
      trimmed,
      untrimmedHistory,
      reply,
      historyMessages,
      historyLimit,
    }: UsageReport,
    snapshotSlot?: RequestSlot,
  ): Promise<void> {
    // 各来源占多少估算，合计之后才折算：逐条取整，几千条短消息的零头加起来就对不上 used
    const sums = {
      history: 0,
      toolResults: 0,
      toolDefs: toolDefsTokens,
      persona: 0,
      memorySummary: 0,
      memoryVector: 0,
      skills: 0,
      platform: 0,
      systemOther: 0,
    };
    const injectors: Record<string, number> = {};
    for (const msg of messages) {
      const t = estimateMsgTokens(msg);
      if (ofSession(msg)) {
        sums[msg.role === 'tool' ? 'toolResults' : 'history'] += t;
        continue;
      }
      // 归桶按标签末段匹配，明细保留原始标签。贡献块用全局键，内置块可直接用 persona-volatile 等标签。
      const rawSource = (msg.metadata?.injector as string | undefined) ?? '';
      const source = rawSource.slice(rawSource.lastIndexOf('/') + 1);
      if (source === 'memory-summary') sums.memorySummary += t;
      else if (source === 'memory-vector') sums.memoryVector += t;
      else if (source.startsWith('platform')) sums.platform += t;
      else if (source === 'skills-discovery' || source.startsWith('skills-activation')) sums.skills += t;
      else if (source === 'persona' || !source) sums.persona += t;
      else {
        sums.systemOther += t;
        if (source !== 'system-other') injectors[rawSource] = (injectors[rawSource] ?? 0) + t;
      }
    }

    const scaled = (tokens: number) => Math.round((tokens * used) / estimate);
    const allScaled = <K extends string>(tokens: Record<K, number>) =>
      Object.fromEntries(Object.entries<number>(tokens).map(([key, value]) => [key, scaled(value)])) as Record<
        K,
        number
      >;
    const tokens = { ...allScaled(sums), injectors: allScaled(injectors) };
    const system =
      tokens.persona +
      tokens.memorySummary +
      tokens.memoryVector +
      tokens.skills +
      tokens.platform +
      tokens.systemOther;
    const usageRatio = contextWindow > 0 ? used / contextWindow : 0;

    await this.caps.events.use.emit('token:usage', {
      sessionId,
      turnId,
      platform,
      contextWindow,
      maxTokens,
      tokenBudget,
      used,
      usageRatio,
      trimmed,
      untrimmedHistory: scaled(untrimmedHistory),
      reply,
      historyMessages,
      historyLimit,
      breakdown: { system, ...tokens, reservedForReply: maxTokens },
      parts: [
        { label: t('partHistory'), tokens: tokens.history },
        { label: t('partToolResults'), tokens: tokens.toolResults },
        { label: t('partToolDefs'), tokens: tokens.toolDefs },
        { label: t('partPersona'), tokens: tokens.persona },
        { label: t('partMemorySummary'), tokens: tokens.memorySummary },
        { label: t('partMemoryVector'), tokens: tokens.memoryVector },
        { label: t('partSkills'), tokens: tokens.skills },
        { label: t('partPlatform'), tokens: tokens.platform },
        { label: t('partSystemOther'), tokens: tokens.systemOther, injectors: tokens.injectors },
      ],
    });

    // 等订阅者期间会话可能已删除，失效快照不能重建节流记录。
    if (snapshotSlot && this.requestInvalid(sessionId, snapshotSlot)) return;

    // 节流日志：与 WebUI 看到的同一份数据，让看控制台与日志文件的人也能看见预算消耗。
    // 跨过 0.5 / 0.7 / 0.85 阈值必输出，第 1、11、21 等次事件也输出。
    const bucket = usageRatio >= 0.85 ? 3 : usageRatio >= 0.7 ? 2 : usageRatio >= 0.5 ? 1 : 0;
    const st = this.tokenLogState.get(sessionId) ?? { count: 0, lastRatioBucket: -1 };
    st.count++;
    const crossedBucket = bucket !== st.lastRatioBucket;
    if (crossedBucket || st.count % 10 === 1) {
      const tag = bucket >= 3 ? 'CRITICAL' : bucket >= 2 ? 'WARN' : bucket >= 1 ? 'INFO' : 'OK';
      this.logger.info(
        `[token-usage:${tag}] ${sessionId} ${used}/${contextWindow} (${(usageRatio * 100).toFixed(1)}%) ` +
          `sys=${system}(persona=${tokens.persona} mem=${tokens.memorySummary + tokens.memoryVector} ` +
          `skills=${tokens.skills} other=${tokens.systemOther}) ` +
          `hist=${tokens.history} tools=${tokens.toolResults}+${tokens.toolDefs}def reserve=${maxTokens}`,
      );
    }
    st.lastRatioBucket = bucket;
    this.tokenLogState.set(sessionId, st);
  }

  /**
   * media 缺席时的图片物化兜底：inputMessage 挂图时用，开轮的输入与插进来的输入都经它。
   * 只翻译存储地址（适配器落盘的附件引用）：provider 当 base64 校验 → 400 整轮被拒，经 storage 读出转 data URI；
   * storage 缺席/读失败返回 null 由调用方丢弃该图。**其余形态原样交给 provider**（data URI、http(s)、file:// 等，各 provider
   * 自行解析）。
   */
  private async materializeImageWithoutMedia(data: string, mimeType?: string): Promise<string | null> {
    const t = data.trim();
    if (!isStorageUri(t)) return t;
    // storage 按 URI 的根名路由；根不认识（含 storage 整体缺席）时抛错，落到下面的 catch
    const storage = this.caps.storage.use;
    try {
      const raw = (await storage.readFile(t)) as Uint8Array;
      // mime 优先取附件自带的 mimeType；缺省按 basename 扩展名推断（适配器落盘的扩展名取文件头判定的格式）
      const base = t.slice(t.lastIndexOf('/') + 1);
      const dot = base.lastIndexOf('.');
      const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
      const mime =
        mimeType ??
        (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg');
      return `data:${mime};base64,${Buffer.from(raw).toString('base64')}`;
    } catch {
      return null;
    }
  }

  /**
   * 硬裁剪这次要发出的列表。真实回合在调用点记录删掉的消息条数，token:request 快照不记日志。
   * 只为改动的消息创建副本，交来的列表不动。
   *
   * 列表分三段：头部（历史之前的 system 消息，如人设、技能、摘要）、历史（history 里的消息对象，即
   * 读出、清洗后发出的那段）、本轮（其余：本轮的输入、材料与说明、本轮追加的工具调用与结果）。消息放得进可用空间
   * 就原样发出，放不下才依次裁，裁到放得下为止。available 与 contextWindow 按服务商实报的输入 token 算，先照 measure 换成装得下估算
   * 多大的一份，之后各步都只比估算；合计还不超过 limit（估算）。交回的 used 是实占，tokenBudget 不随 limit 变。
   *  1. 历史先丢到上次丢到的那一条，还放不下才从开头按单位成段丢到给本轮留出一个单位：两次移动之间切点不动。切点落在工具调用组
   *     中间时，组里剩下的结果一起丢（对齐同 readHistory）。有历史、头部大到剩下的不到一个单位时，先做第 4 步的缩、再丢
   *  2. 只动本轮追加的：截短过长的工具结果、缩推理内容、把较早的工具调用组压成摘要。历史里的不动（会改开头），超了按第 1 步
   *     整段丢
   *  3. 本轮超过一个单位时仍超：历史接着按同一套单位往后丢，丢到累计第一次达到下一个单位整数倍的那一条（本轮在同一个单位内
   *     变大时切点不动）或丢完；会改开头
   *  4. 会改开头：注入的 system 块合计超过上下文窗口的 memoryTokenBudget（比例）时按比例缩，仍超时从最靠前的删起
   *  5. 最后手段：最后一组工具调用也截短过长的结果、缩推理内容，请求不超窗发出
   * 始终不动：首条 system、本轮的输入（user 消息，与宿主通知、委派、空闲开话题那一轮的指令块）、格式重试的反馈。不删不压、只在
   * 第 5 步截短：最后一组工具调用
   */
  private trimMessages(
    messages: Message[],
    available: number,
    contextWindow: number,
    history: ReadonlySet<Message>,
    tools: ToolDefinition[],
    measure: Measure,
    limit = Infinity,
  ) {
    const { dropped: droppedBefore = -Infinity } = measure;
    const toolDefsTokens = estimateToolTokens(tools);
    // 工具定义占得再多，消息也留 1024；连同工具定义至少还要放得下一个输出 token
    const least = toolDefsTokens + 1024;
    const whole = Math.max(estimateFor(measure, available), least);
    const tokenBudget = Math.round(tokensOf(measure, whole));
    const budget = Math.min(whole, Math.max(limit, least), estimateFor(measure, contextWindow - 1)) - toolDefsTokens;
    let result = [...messages];

    const past: Message[] = [];
    /** 历史丢掉了前几条 */
    let cut = 0;
    let estimated = 0;
    let untrimmedHistory = 0;
    const finish = (trimmed = true) => {
      const estimate = estimateTokens(result) + toolDefsTokens;
      return {
        messages: result,
        trimmed,
        dropped: past.findLast((m, i) => i < cut && m.timestamp !== undefined)?.timestamp,
        untrimmedHistory,
        estimate,
        used: usedOf(measure, estimate),
        tokenBudget,
        toolDefsTokens,
      };
    };
    let pastTokens = 0;
    /** 上次已经丢掉的那一段 */
    let droppedTokens = 0;
    for (const m of result) {
      const tokens = estimateMsgTokens(m);
      estimated += tokens;
      if (ofSession(m)) untrimmedHistory += tokens;
      if (history.has(m)) {
        past.push(m);
        pastTokens += tokens;
        if (m.timestamp !== undefined && m.timestamp <= droppedBefore) droppedTokens = pastTokens;
      }
    }
    // 历史都不晚于丢到的那一条：回滚到了它之前，那条不作数
    if (droppedTokens === pastTokens) droppedTokens = 0;
    if (estimated <= budget) return finish(false);

    /** 从 at 起的 count 条换成 next */
    const swap = (at: number, count: number, next: Message) => {
      const gone = result.splice(at, count, next);
      estimated -= estimateTokens(gone) - estimateMsgTokens(next);
    };
    /** 注入的 system 块在哪几个位置：首条之后、不是本轮指令块也不是格式重试的反馈的 */
    const injectedAt = () =>
      result.flatMap((m, i) => {
        const isFeedback = m.metadata?.injector === FEEDBACK_INJECTOR;
        return i > 0 && m.role === 'system' && !isDirectiveBlock(m) && !isFeedback ? [i] : [];
      });
    /** 注入的 system 块合计超过额度时按比例缩 */
    const shrinkInjected = () => {
      const injected = injectedAt();
      const total = injected.reduce((sum, i) => sum + estimateMsgTokens(result[i]), 0);
      const allowance = Math.floor((contextWindow * this.memoryTokenBudget * whole) / tokenBudget);
      if (total <= allowance) return;
      const kept = allowance / total;
      for (const i of injected) {
        const m = result[i];
        // 「对谁说的」逐条对着前面的输入，截掉一半会让后几条没有着落：不截，仍放不下时整块去掉
        if (!m.content || m.content.length <= 200 || m.metadata?.injector === AIM_INJECTOR) continue;
        const targetLen = Math.max(200, Math.floor(m.content.length * kept));
        swap(i, 1, { ...m, content: truncateChars(m.content, targetLen, '\n... [内容已缩减]') });
      }
    };
    /** 头部此刻多大：到第一条历史或会话自己的消息为止。只用来定历史丢多少，两样都没有时用不到 */
    const headTokens = () => {
      const end = result.findIndex(m => ofSession(m) || history.has(m));
      return estimateTokens(result.slice(0, end));
    };

    // === 1. 历史按 token 成段丢 ===
    // 实占比估算多的，历史照估算只装得下更少，单位减半；单位不跟着量出来的数连续变，切点才不会每次都动
    const unit = Math.ceil(
      Math.max(1024, Math.min(available, limit) - toolDefsTokens) / (densityOf(measure) > 1 ? 8 : 4),
    );
    /** 丢到不少于 tokens 的下一个单位整数倍 */
    const onGrid = (tokens: number) => Math.ceil(tokens / unit) * unit;
    let dropped = 0;
    /** 从历史开头起丢到累计估算达到 tokens 的那一条（含）；切点落在工具调用组中间时，组里剩下的结果一起丢 */
    const dropPast = (tokens: number) => {
      if (cut === past.length) return;
      const from = cut;
      const before = dropped;
      while (cut < past.length && dropped < tokens) dropped += estimateMsgTokens(past[cut++]);
      while (cut < past.length && past[cut].role === 'tool') dropped += estimateMsgTokens(past[cut++]);
      const gone = new Set(past.slice(from, cut));
      result = result.filter(m => !gone.has(m));
      estimated -= dropped - before;
    };
    // 头部（如在窗口大得多的模型上写的摘要）自己就大到历史一个单位也留不下：先缩它，否则历史全丢光、窗口却空着
    const headHeavy = past.length > 0 && budget - headTokens() < unit;
    if (headHeavy) {
      shrinkInjected();
      if (estimated <= budget) return finish();
    }
    dropPast(droppedTokens);
    if (estimated <= budget) return finish();
    dropPast(onGrid(pastTokens - (budget - headTokens() - unit)));

    // === 2. 只动本轮追加的，最后一组工具调用（本轮最后一条带调用的 assistant 与紧跟的结果）不动 ===
    const last = new Set<Message>();
    for (let i = result.length - 1; i >= 0; i--) {
      if (history.has(result[i]) || !result[i].toolCalls?.length) continue;
      for (let j = i; j < result.length && (j === i || result[j].role === 'tool'); j++) last.add(result[j]);
      break;
    }
    const appended = (m: Message) => !history.has(m) && !last.has(m);
    /** 截短 pick 选中的过长工具结果（1500 字以上的留 500） */
    const shortenResults = (pick: (m: Message) => boolean) => {
      for (let i = 0; i < result.length && estimated > budget; i++) {
        const m = result[i];
        if (m.role !== 'tool' || !pick(m) || !m.content || m.content.length <= 1500) continue;
        swap(i, 1, { ...m, content: truncateChars(m.content, 500, '\n... [工具输出已截断]') });
      }
    };
    /**
     * 缩 pick 选中的推理内容：从旧到新，旧的留 200 字，最新一条留 400。DeepSeek 思考模式要求历史中凡有 reasoning_content 的消息
     * 原样带回这个字段，设成 undefined 会被拒（400），所以只截断、不删除
     */
    const shrinkReasoning = (pick: (m: Message) => boolean) => {
      if (estimated <= budget) return;
      const reasoned = result.flatMap((m, i) =>
        m.role === 'assistant' && pick(m) && (m.reasoningContent?.length ?? 0) > 200 ? [i] : [],
      );
      for (let k = 0; k < reasoned.length && estimated > budget; k++) {
        const m = result[reasoned[k]];
        const keep = k < reasoned.length - 1 ? 200 : 400;
        const reasoningContent = truncateChars(m.reasoningContent ?? '', keep, '\n... [推理内容已缩减]');
        swap(reasoned[k], 1, { ...m, reasoningContent });
      }
    };

    shortenResults(appended);
    shrinkReasoning(appended);
    // 较早的工具调用组从最旧的起压成一条摘要（确实省 token 时）
    for (let i = 0; i < result.length && estimated > budget; i++) {
      const call = result[i];
      if (call.role !== 'assistant' || !call.toolCalls?.length || !appended(call)) continue;
      let end = i + 1;
      while (end < result.length && result[end].role === 'tool') end++;
      const outputs = result.slice(i + 1, end);
      const previews = outputs.map(({ content }) => truncateChars(content ?? '', 100, '...'));
      const parts = call.toolCalls.map((tc, idx) => `${tc.function.name} → ${previews[idx] ?? '(无结果)'}`);
      const text = `[历史工具调用] ${parts.join(' | ')}`;
      const summary: Message = { role: 'assistant', content: call.content ? `${call.content}\n${text}` : text };
      if (estimateMsgTokens(summary) < estimateTokens([call, ...outputs])) swap(i, end - i, summary);
    }
    if (estimated <= budget) return finish();

    // === 3. 本轮超过一个单位：历史接着按单位丢 ===
    dropPast(onGrid(dropped + estimated - budget));
    if (estimated <= budget) return finish();

    // === 4. 注入的 system 块：按额度缩，仍放不下时从前往后删，历史之前的先删，贴着这一轮的提示最后删 ===
    if (!headHeavy) shrinkInjected();
    let removed = 0;
    for (const i of injectedAt()) {
      if (estimated <= budget) break;
      estimated -= estimateMsgTokens(result[i - removed]);
      result.splice(i - removed, 1);
      removed++;
    }

    // === 5. 最后一组也截短过长的结果、缩推理内容 ===
    const inLast = (m: Message) => last.has(m);
    shortenResults(inLast);
    shrinkReasoning(inLast);

    // 大幅裁剪后提示模型继续执行：放在本轮最后一条输入之后，没有输入（快照）时放在末尾
    if (messages.length - result.length >= 6) {
      const hint: Message = {
        role: 'system',
        content:
          '[系统提示] 由于上下文长度限制，部分历史消息已被压缩或移除。请基于当前可见的上下文和最新用户请求继续完成任务，不要因为看不到之前的细节而停止工作。如果你之前有正在执行的多步骤任务或计划，请查看对话摘要和 todo-list 工具确认当前进度，然后继续未完成的步骤。',
        metadata: { injector: 'system-other' },
      };
      const hintTokens = estimateMsgTokens(hint);
      if (tokensOf(measure, estimated + hintTokens + toolDefsTokens) >= contextWindow) return finish();
      let insertIdx = result.length;
      for (let j = result.length - 1; j >= 0; j--) {
        if (!history.has(result[j]) && (result[j].role === 'user' || isDirectiveBlock(result[j]))) {
          insertIdx = j + 1;
          break;
        }
      }
      result.splice(insertIdx, 0, hint);
      estimated += hintTokens;
    }

    return finish();
  }

  /** 保存消息到记忆服务，交回存档记下的那一条（带记下的时间戳）；没写成时为 undefined */
  private async saveToMemory(sessionId: string, message: Message): Promise<Message | undefined> {
    try {
      return await this.caps.messageArchive.use.saveMessage(sessionId, message);
    } catch (err) {
      this.logger.warn(`保存消息到记忆失败 (session=${sessionId}):`, err);
    }
  }

  /**
   * 这一轮落库的 assistant 消息的元数据；带 turnId，会话的客户端据此把存档归回它所在的回合。自身账号随窗口：子会话没有
   * 窗口，取根会话的
   */
  private buildAssistantMetadata(incoming: IncomingMessage, turnId: string): Record<string, unknown> {
    const sm = this.caps.sessionManager.use;
    const root = rootSessionOf(sm.getSession(incoming.sessionId), id => sm.getSession(id));
    const identity = getPlatformSelfIdentity(this.caps.platform, incoming.platform, root?.id ?? incoming.sessionId);
    const metadata: Record<string, unknown> = {
      [WellKnownMetadataKeys.Platform]: incoming.platform,
      [WellKnownMetadataKeys.TurnId]: turnId,
    };
    if (identity?.selfId) metadata[WellKnownMetadataKeys.UserId] = identity.selfId;
    if (identity?.nickname) metadata[WellKnownMetadataKeys.Nickname] = identity.nickname;
    if (incoming.groupId) metadata[WellKnownMetadataKeys.GroupId] = incoming.groupId;
    if (incoming.groupName) metadata[WellKnownMetadataKeys.GroupName] = incoming.groupName;
    if (incoming.sessionType) metadata[WellKnownMetadataKeys.SessionType] = incoming.sessionType;
    return metadata;
  }

  /**
   * 交给模型的会话历史，真实回合与 token:request 的快照共用：按条数线读出的那一段（见 readHistory）按工具调用归组，没有结果的调用补上
   * 一条说明，跳过对不上调用的结果与控制类；
   * 在一轮里（给了 turn）另跳过这一轮的输入（时间戳在 skip 里的）与截断点 cut 之后一到就记下、还没补成最终样子的各条（schema-message
   * 的 afterCut：还在判定、排着或插进这一轮的话），用户消息加时间标注，其余照存的原文交出。改动都在副本上：
   * 记忆服务可能直接交出存着的消息对象。count 同 readHistory，dropped 是跳过的结果的条数，readThrough 是已计数历史的末尾时间戳（含跳过的），
   * unsettled 是因没补成最终样子而跳过的各条的时间戳；
   * 没有记忆服务时为空。不记日志：快照同样走这里，跳过的条数由真实回合的调用点记
   */
  private async modelHistory(
    sessionId: string,
    historyLimit: number,
    turn?: { skip: ReadonlySet<number>; cut: number },
  ): Promise<{
    messages: Message[];
    count: number;
    dropped: number;
    readThrough: number;
    unsettled: ReadonlySet<number>;
  }> {
    const unsettled = new Set<number>();
    if (!this.caps.memory.present) return { messages: [], count: 0, dropped: 0, readThrough: -Infinity, unsettled };
    const stored = await readHistory(this.caps.memory.use, sessionId, historyLimit);
    const now = Date.now();
    const messages: Message[] = [];
    let dropped = 0;
    for (const { at, shape } of groupToolCalls(stored.messages)) {
      if (shape === 'loose') {
        dropped += at.length;
        continue;
      }
      for (const i of at) {
        const m = stored.messages[i];
        // 输入按存档时间戳认，附件描述补完后正文可能不同。
        if (turn && m.timestamp !== undefined) {
          if (turn.skip.has(m.timestamp)) continue;
          if (afterCut(m, turn.cut)) {
            unsettled.add(m.timestamp);
            continue;
          }
        }
        if (CONTROL_KINDS.includes(m.kind ?? '')) continue;
        const content = modelContent(m, now);
        messages.push(content === m.content ? m : { ...m, content });
      }
      if (shape !== 'partial') continue;
      // 不能连调用一起跳过：副作用可能已经发生，模型不知道自己叫过就会再做一遍
      const [head, ...results] = at.map(i => stored.messages[i]);
      const returned = new Set(results.map(m => m.toolCallId));
      for (const { id } of head.toolCalls ?? []) {
        if (!returned.has(id)) messages.push({ role: 'tool', toolCallId: id, content: LOST_RESULT });
      }
    }
    // 存档按会话递增分配时间戳。按条数读尾部时，起点之前的插话也在总条数里。
    const readThrough = stored.messages.at(-1)?.timestamp ?? -Infinity;
    return { messages, count: stored.count, dropped, readThrough, unsettled };
  }

  /**
   * 夹在插进来的输入之间、没交给过这一轮的模型的话与平台通知（判定不回的、被流控挡下的），写法同上文里的：from 到 to 之间记下的
   * 全读出来，留下 unheard 说没交给过的，跳过还没定稿的（排着的是下一轮的输入）。没有记忆服务时为空；读不出时记一条告警，插进来的
   * 照样交给模型
   */
  private async heardBetween(
    sessionId: string,
    from: number,
    to: number,
    unheard: (at: number) => boolean,
  ): Promise<Message[]> {
    if (!this.caps.memory.present) return [];
    try {
      const heard: Message[] = [];
      const now = Date.now();
      for (let after = from - 1; after < to; ) {
        const page = await this.caps.memory.use.readEntries(sessionId, { after, limit: HEARD_PAGE });
        for (const { message: m } of page) {
          const at = m.timestamp!;
          if (at > to || (m.role !== 'user' && m.role !== 'notice') || !unheard(at) || afterCut(m, from)) continue;
          heard.push({ ...m, content: modelContent(m, now) });
        }
        after = page.length < HEARD_PAGE ? to : page.at(-1)!.message.timestamp!;
      }
      return heard;
    } catch (err) {
      this.logger.warn(`读不出插话之间的话 (session=${sessionId}):`, err);
      return [];
    }
  }

  /**
   * 归档一条输入：进了一轮的带回合 id 与进入方式（开轮 opened，插进来 joined），放掉的不带；一到就记下过的，存档只补那一条、
   * 不记回合
   */
  private async archiveIncomingMessage(
    message: IncomingMessage,
    turn?: { turnId: string; entry: 'opened' | 'joined' },
  ): Promise<Message | undefined> {
    try {
      return await this.caps.messageArchive.use.archiveIncoming(message, turn);
    } catch (err) {
      this.logger.warn('归档用户消息失败:', err);
      return undefined;
    }
  }

  /** 照到的样子把一条记进聊天记录（记过、还在的不另记），之后补成最终的样子（见 archiveIncomingMessage）；记不进时告警 */
  private async recordArrival(message: IncomingMessage): Promise<void> {
    try {
      await this.caps.messageArchive.use.recordArrival(message);
    } catch (err) {
      this.logger.warn('入站消息没能一到就记进聊天记录:', err);
    }
  }

  /**
   * 派发出站消息：经 gateway 的出站中间件链（outbound:dispatch）。gateway 是可选依赖，缺席时直接发 outbound:message，
   * 中间件链被跳过。
   */
  private async dispatchOutbound(message: OutgoingMessage): Promise<void> {
    const gateway = this.caps.gateway.present ? this.caps.gateway.use : undefined;
    if (gateway) {
      await gateway.dispatchOutbound(message);
      return;
    }
    this.logger.warn('Gateway 服务不可用，回退至 outbound:message 事件（中间件链被跳过）');
    await this.caps.events.use.emit('outbound:message', message);
  }
}

// ----- 插件导出 -----

const configSchema = defineConfig({
  systemPrompt: {
    type: 'textarea',
    label: t('systemPromptLabel'),
    description: t('systemPromptDescription'),
    default: '',
  },
  memoryTokenBudget: {
    type: 'number',
    label: t('memoryTokenBudgetLabel'),
    // 常用的 128K 窗口下约 3900 token
    default: 0.03,
    min: 0,
    max: 1,
    secret: false,
    description: t('memoryTokenBudgetDescription'),
  },
  promptBuildTimeoutMs: {
    type: 'number',
    label: t('promptBuildTimeoutMsLabel'),
    default: 10000,
    min: 0,
    // 定时器最长 2^31−1 毫秒，更长的会被它当成 1 毫秒，每一块都超时
    max: 2147483647,
    description: t('promptBuildTimeoutMsDescription'),
  },
  toolResultMaxRatio: {
    type: 'number',
    label: t('toolResultMaxRatioLabel'),
    default: 0.15,
    min: 0,
    max: 1,
    description: t('toolResultMaxRatioDescription'),
  },
  trimThresholdRatio: {
    type: 'number',
    label: t('trimThresholdRatioLabel'),
    default: 1.0,
    min: 0,
    max: 1,
    description: t('trimThresholdRatioDescription'),
  },
  // ----- 按会话字段：各层可覆盖，每一轮按会话读 -----
  llm: {
    type: 'llm-ref',
    label: t('llmLabel'),
    description: t('llmDescription'),
    ...MODEL_REF_TEXT,
    // 全局层不在插件配置里：是本插件的 llm 偏好
    session: { prominence: 'composer', order: 10, preference: 'llm', unset: t('llmUnset'), minLevel: 1 },
  },
  think: {
    type: 'select',
    label: t('thinkLabel'),
    description: t('thinkDescription'),
    // 可选项是「模型」这一项生效的那个模型声明的档位
    dynamicOptions: 'llm-thinking',
    session: { prominence: 'composer', order: 20, dependsOn: 'llm', unset: t('thinkUnset'), minLevel: 1 },
  },
  whileBusy: {
    type: 'select',
    label: t('whileBusyLabel'),
    description: t('whileBusyDescription'),
    default: 'join',
    options: [
      { label: t('whileBusyJoin'), value: 'join' },
      { label: t('whileBusyQueue'), value: 'queue' },
      { label: t('whileBusyInterrupt'), value: 'interrupt' },
    ],
    session: { prominence: 'common', order: 30 },
  },
  maxToolIterations: {
    type: 'number',
    label: t('maxToolIterationsLabel'),
    description: t('maxToolIterationsDescription'),
    integer: true,
    min: 1,
    session: { prominence: 'advanced', unset: t('maxToolIterationsUnset') },
  },
  historyLimit: {
    type: 'number',
    label: t('historyLimitLabel'),
    description: t('historyLimitDescription'),
    integer: true,
    min: 0,
    default: 0,
    session: { prominence: 'advanced' },
  },
});

function run(caps: Caps): void {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const agentImpl = new DefaultAgent(caps, cfg, caps.lifecycle.use.id, caps.lifecycle.use.signal);
  caps.provide.use(agentService, agentImpl);
  // 开始关的那一拍就停下全部在跑的一轮、放掉排着与待插入的，不等到清理时：撤回服务到轮到清理之间还有一段，这中间来的清空看不到本服务，
  // 收尾先向会话管理登记了，它才等收尾写完再清（见 shutdown）。清理等它们以 AbortError 收尾落定：被打断的一轮的被打断标记与回合记录、
  // 放掉的这些输入经存档写进历史，都在清理返回之前写完；存档是 required，它的提供者等本插件关完才开始关，写的时候它还在。放掉的写完就
  // 交回给网关，它等 agent 回来再交。停下之后交给通道的输入照样去记、交回，但清理不等它们。停下时本插件的服务随即撤回，这些是停下之前
  // 已进了 handleMessage、在等按住的会话放开的；记它们时存档的提供者可能已开始关，写不进的由 recordArrival 记一条告警、不进历史
  let stopped: Promise<void> | undefined;
  caps.lifecycle.use.signal.addEventListener(
    'abort',
    () => {
      stopped = agentImpl.shutdown();
    },
    { once: true },
  );
  caps.lifecycle.use.onDispose(() => stopped, '停下在跑的回合');
  // 会话名下在跑的回合：删会话时由会话管理叫停，停掉在跑的一轮、放掉排着的（不归档，不等逐条处理）并等它收尾。这时已在 clearing
  // 之内停过，立即兑现；没有上限，不响应中止的工具会让它一直等到工具返回
  caps.contributions.use.contribute('session:holdings', {
    id: 'turns',
    label: t('holdingsLabel'),
    count: sessionIds => sessionIds.filter(id => agentImpl.queues.settled(id)).length,
    stop: async sessionIds => {
      await agentImpl.queues.discard(sessionIds, '会话删除');
    },
  });
  caps.events.use.on('session:deleted', sessionId => agentImpl.sessionDeleted(sessionId));
  // 会话历史的结构变了（回滚、补记、压缩做完、清掉消息历史）：记下的最近一次请求对不上了，followUp 改为现组
  caps.events.use.on('history:changed', ({ sessionId }) => agentImpl.forgetRequests([sessionId]));
  caps.events.use.on('session:step', ({ sessionId, kind, status }) => {
    if (kind === 'compress' && status === 'done') agentImpl.forgetRequests([sessionId]);
  });
  caps.events.use.on('memory:messages-deleted', ({ sessionId }) => agentImpl.forgetMeasures([sessionId]));
  // 清哪一类都丢：记下的系统提示里有各家的贡献（摘要、召回的记忆等），清掉的内容不该随记下的请求再发出去
  caps.hooks.use.middleware('memory:clear', async (data, next) => {
    const ids = data.scope === 'all' ? undefined : data.sessionId ? [data.sessionId] : [];
    const resume = agentImpl.pauseFollowUps(ids);
    try {
      await next();
    } finally {
      // 清掉之后链上别处才出错的照样算清成了
      if (historyCleared(data)) agentImpl.forgetMeasures(ids);
      resume();
    }
  });

  // /model 列可用模型、/persona 列可用人设；会话设置的查看与修改是会话设置插件的 /session 系列

  // 分页渲染 helper：限制每页 PAGE_SIZE 条 + 关键词过滤 + 翻页提示（/model 与 /persona 共用）。
  const PAGE_SIZE = 20;
  function renderPaged(all: string[], query: unknown, requested: unknown, label: TextRef, name: string): TextRef {
    const keyword = String(query ?? '');
    const kw = keyword.trim().toLowerCase();
    const list = kw ? all.filter(x => x.toLowerCase().includes(kw)) : all;
    if (list.length === 0) return kw ? t('pagedNoMatch', { keyword, label }) : t('pagedNone', { label });
    const pages = Math.ceil(list.length / PAGE_SIZE);
    const p = typeof requested === 'number' && requested >= 1 ? Math.min(Math.trunc(requested), pages) : 1;
    const body = list.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE).map(x => `- ${x}`);
    const counts = { label, count: list.length, page: p, pages };
    const lines = [kw ? t('pagedHeaderMatching', { ...counts, keyword }) : t('pagedHeader', counts), ...body];
    if (pages > 1) {
      const command = `${caps.commands.use.prefix}${name}`;
      const next = p < pages ? p + 1 : 1;
      lines.push(kw ? t('pagedHintMatching', { command, keyword, next }) : t('pagedHint', { command, next }));
    }
    return textLines(lines);
  }

  caps.commands.use
    .command('model [keyword:string]', t('modelDescription'), { policy: { level: 0, confirm: false } })
    .option('page', '-p <n:number>', { description: t('pageOptionDescription') })
    .example('/model grok')
    .action(async (argv, keyword) => {
      const ids = new Set<string>();
      for (const entry of listLLMModels(caps.llm, { caps: ['chat'] })) ids.add(entry.id);
      return renderPaged([...ids], keyword, argv.options.page, t('modelsLabel'), 'model');
    });

  caps.commands.use
    .command('persona [keyword:string]', t('personaDescription'), { policy: { level: 0, confirm: false } })
    .option('page', '-p <n:number>', { description: t('pageOptionDescription') })
    .action(async (argv, keyword) => {
      const persona = caps.persona.present ? caps.persona.use : undefined;
      const names = persona?.listModels ? await persona.listModels() : [];
      return renderPaged(names, keyword, argv.options.page, t('personasLabel'), 'persona');
    });

  /**
   * 能管这一轮的发出者（/stop 与 /bg 同一道门槛），inputs 是这一轮的输入。不看等级：发出者（指令那一轮恰好一个人）是这一轮里说过
   * 话的人（在进了这一轮的某条输入的名单 peopleOf 里，平台与账号字面相同：真人的话是发言者，续做与子代理是发起它的那一轮的名单，
   * 定时任务与工作流是它带的名单），或是 owner；排队与待插入的不算，发出者不是恰好一个人的（几个人与没有人）不算任何人。不能时没有
   */
  const commanderOf = (people: TurnPeople, inputs: readonly IncomingMessage[]) => {
    const by = onePerson(people);
    if (!by) return undefined;
    const spoke = inputs.some(input => peopleOf(input).some(who => sameIdentity(who, by)));
    return spoke || (caps.authority.present && caps.authority.use.isOwner(by.platform, by.userId)) ? by : undefined;
  };

  // /stop 同停止键：只停本会话在跑的一轮，排着的照常开下一轮。不排队：别的指令等前面的都处理完才执行，它要停的正是前面的
  caps.commands.use
    .command('stop', t('stopDescription'), { policy: { level: 0, confirm: false }, immediate: true })
    .action(({ session }) => {
      const { sessionId } = session;
      const inputs = agentImpl.queues.inputs(sessionId);
      if (!inputs) return t('stopIdle');
      const by = commanderOf(session.people, inputs);
      if (!by) return t('stopDenied');
      agentImpl.abort(sessionId, { reason: '/stop', by });
      return t('stopped');
    });

  // /bg 把本会话这一轮在前台跑的可转后台调用全部转到后台，这一轮接着走。门槛与不排队同 /stop：它要转的正是前面在跑的那一轮里的
  caps.commands.use
    .command('bg', t('bgDescription'), { policy: { level: 0, confirm: false }, immediate: true })
    .action(({ session }) => {
      const { sessionId } = session;
      const inputs = agentImpl.queues.inputs(sessionId);
      if (!inputs) return t('bgNone');
      if (!commanderOf(session.people, inputs)) return t('bgDenied');
      const moved = caps.backgroundTasks.present ? caps.backgroundTasks.use.moveToBackground(sessionId) : 0;
      return moved > 0 ? t('bgMoved', { count: moved }) : t('bgNone');
    });

  // 监听 token:request 事件 — 客户端刷新/重连时主动请求 token 用量
  caps.events.use.on('token:request', async data => {
    if (!data.sessionId) return;
    // platform 是调用方的入口平台（owner 面会话的快照按它选档）；会话服务对房间不填、其余填连接的平台
    const platform = agentImpl.entryPlatform(data.sessionId, data.platform);
    try {
      // 与真实回合同一份会话读法：模型、条数线
      const settings = agentImpl.fields.get(data.sessionId, { platform });
      const resolved = agentImpl.resolveLLM(settings.llm);
      if (!resolved) return;
      await agentImpl.reportSnapshot(data.sessionId, platform, settings.historyLimit, resolved);
    } catch (err) {
      caps.logger.use.debug('token:request 处理失败:', err);
    }
  });
}

export default definePlugin({
  name: '@aalis/plugin-agent',
  displayName: t('displayName'),
  subsystem: 'agent',
  configSchema,
  uses,
  apply: run,
});
