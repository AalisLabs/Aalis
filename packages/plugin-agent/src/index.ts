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
import type { ChatModelRequest, ChatResponse, LLMModel, ModelRef } from '@aalis/api-llm';
import {
  estimateMsgTokens,
  estimateTextTokens,
  isTransient,
  LLMCapabilities,
  listLLMModels,
  llm as llmService,
  MODEL_REF_TEXT,
  resolveLLMModel,
} from '@aalis/api-llm';
import { media as mediaService } from '@aalis/api-media';
import { memory as memoryService } from '@aalis/api-memory';
import { messageArchive as messageArchiveService, speakerOf } from '@aalis/api-message-archive';
import { type PersonaSessionOptions, persona as personaService } from '@aalis/api-persona';
import { getPlatformSelfIdentity, platform as platformService } from '@aalis/api-platform';
import {
  originChatOf,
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
  buildIncomingContent,
  CONTROL_KINDS,
  DIRECTIVE_KINDS,
  getMessageName,
  getSenderLabel,
  groupToolCalls,
  onePerson,
  placeOf,
  recordedStamps,
  WellKnownKinds,
  WellKnownMetadataKeys,
  wasAddressed,
} from '@aalis/schema-message';
import { stripLeakedSpecialTokens, truncateChars } from '@aalis/util-text-normalize';
import {
  buildFocusGuidance,
  describeLLMFailure,
  estimateHistoryTokens,
  estimateTokens,
  estimateToolTokens,
  formatTimeLabel,
  formatToolArgsForLog,
  hasAttachmentDescriptions,
  INPUT_CONVENTIONS,
  interruptedNote,
  parseToolArguments,
  queuedNote,
  readHistory,
  stoppedNote,
  tokenPrefixLength,
} from './helpers.js';
import { assemblePromptContributions, VOLATILE_INJECTOR } from './prompt-assembly.js';
import { SessionQueues, type StoppedBy, type Turn } from './session-queue.js';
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
   * 输入也经它写，在清理返回之前写完：它是必需依赖，它的提供者等 agent 关完才开始关。清理开始之后才交给通道的输入不在此列，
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
};
type Caps = BoundOf<typeof uses>;

/** 编排器自己要用的能力：装配面（发布服务、指令、生命周期）留在 apply，不进类里 */
type AgentCaps = Omit<Caps, 'provide' | 'commands' | 'lifecycle'>;

/**
 * 默认 Agent 实现 —— 对话编排器
 *
 * 负责:
 * 1. 组装系统提示 (persona + base)
 * 2. 加载历史消息 (memory)
 * 3. 收集可用工具 (tools registry)
 * 4. 调用 LLM 服务
 * 5. 执行工具调用循环
 * 6. 发出 outbound:message 事件
 *
 * 外部插件可以注册高优先级的 AgentService 来完全替换此默认实现。
 */

/** 统一读取 LLM 单次最大输出 token；缺省回退 4096（与各 adapter 默认一致）。 */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
// 宿主通知的公开链接须在最终正文保留；同时识别普通文本和 Markdown 链接的边界。
const NOTICE_URL = /https?:\/\/[^\s<>()[\]"'`*“”‘’，。！？；、]+/gu;
function getModelMaxOutput(llm: Pick<LLMModel, 'maxOutputTokens'>): number {
  return llm.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
}

/** 条目固定的那个模型写成模型引用 */
const refOf = (entry: ProviderEntry<LLMModel>): ModelRef => ({ provider: entry.use.providerId, model: entry.use.id });

/** 这条输入带图 */
const hasImage = (message: IncomingMessage): boolean => message.attachments?.some(a => a.kind === 'image') === true;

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

/** 一轮的结局 */
type TurnOutcome = HookContextMap['agent:turn:after']['outcome'];

/** 一轮里的一条输入：开轮这一批逐条处理完时，处理后的那一条写回 message */
interface LiveInput extends TurnInput {
  message: IncomingMessage;
}

/**
 * 硬裁剪的结果：trimmed 为进入了硬裁剪：入口估算超过了预算（不一定真裁掉了内容），或历史超过它的可用量、丢了一段；没改动的消息
 * 是原来的对象
 */
interface TrimmedMessages {
  messages: Message[];
  trimmed: boolean;
}

/** 一条 token:usage 的素材：事件里直传的字段，加发出的（快照是组好的）消息与工具定义 */
type UsageReport = Pick<
  TokenUsageEvent,
  | 'sessionId'
  | 'platform'
  | 'turnId'
  | 'contextWindow'
  | 'maxTokens'
  | 'tokenBudget'
  | 'trimmed'
  | 'untrimmedHistory'
  | 'historyMessages'
  | 'historyLimit'
> & {
  messages: Message[];
  tools: ToolDefinition[];
  /** 模型服务返回的这次调用的输入 token；没有返回时与快照缺省，按消息与工具定义估算 */
  promptTokens?: number;
};

/**
 * 一个会话最近一次调模型的请求，followUp 接着它问：一轮里回复不带工具调用的那次（最后那次）的模型（条目 id）、发出的消息与工具
 * 定义，与这次回复落库的那一条（带记下的时间戳；没落库时没有）
 */
interface LastRequest {
  model: string;
  messages: Message[];
  tools: ToolDefinition[];
  reply?: Message;
}

class DefaultAgent implements AgentService {
  private caps: AgentCaps;
  private logger: Logger;
  private systemPrompt: string;
  /** 注入的 system 块合计的额度占上下文窗口的比例（配置键 memoryTokenBudget），见 trimMessages 第 4 步 */
  private memoryTokenBudget: number;
  /** 单个 agent:prompt 贡献 build 的等待上限（毫秒；0=不设限）——见 prompt-assembly 的护栏说明 */
  private readonly promptBuildTimeoutMs: number;
  /** 单条工具结果（按 token 估）占上下文窗口的最大比例 (0~1)，超出则截断 */
  private toolResultMaxRatio: number;
  /** 裁剪触发比例 (0~1)：裁剪预算按上下文长度乘它再扣输出预留，见 computeTokenBudget */
  private trimThresholdRatio: number;

  /** 各会话的通道：在跑的一轮、待插入与排队的输入（见 session-queue.ts）。停机由 run() 直接经它停，清消息历史经 clearing */
  readonly queues: SessionQueues;
  /** 各会话正在写的「一到就记」（见 arrive）：清消息历史在清之前等它们写完 */
  private readonly arriving = new Map<string, Set<Promise<unknown>>>();
  /** 各会话按住期间交来、还在等放开的输入（见 handleMessage）：idle 等它们交进通道 */
  private readonly handing = new Map<string, Set<Promise<boolean>>>();

  /**
   * 节流日志状态：记录每个 session 上次 token:usage 日志的"轮次"与 ratio 桶。
   * - 跨过 0.5/0.7/0.85 三个阈值必输出
   * - 否则每 10 轮（计数器）输出一次
   * 与 token:usage 事件共用同一份 breakdown 数据，零额外计算。
   */
  private tokenLogState = new Map<string, { count: number; lastRatioBucket: number }>();

  /** 已告警过的（llm 服务的偏好，实际用的模型）组合 */
  private readonly preferenceFallbacks = new Set<string>();

  /** 各会话最近一次调模型的请求（见 followUp）：只放内存，历史的结构变了、会话删了就丢掉（见 forgetRequests） */
  private readonly lastRequests = new Map<string, LastRequest>();

  /** 本插件的按会话字段：每一轮按会话现读（新消息进来的方式在每条输入到时读）；模型没设时的 actual 是服务此刻为本插件挑的那一个 */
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
        const entry = this.resolveLLM(undefined);
        return entry && { value: refOf(entry) };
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
   * 全局偏好 > 提供者优先级 > 位次）。这时该生效的偏好（设了本插件偏好就是它，否则是全局偏好）指向的模型不在（模型删了、
   * 提供者在重载或激活失败），服务落到别的模型上：照常用它，每个（偏好，实际）组合告警一次。
   *
   * 返回 llm 的提供者条目（id 与这一家的业务句柄 use），条目固定那一个模型。
   */
  resolveLLM(ref: ModelRef | undefined): ProviderEntry<LLMModel> | undefined {
    // 解析为具体 LLMModel entry（要求至少 chat 能力；ref 为空时走 ServicePreference / 优先级）
    const entry = resolveLLMModel(this.caps.llm, ref, ['chat']);
    if (ref || !entry) return entry;
    const own = this.caps.services.use.preferred(llmService, { for: this.instanceId });
    const preferred = own ?? this.caps.services.use.preferred(llmService);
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
   * 停下这个会话在跑的一轮；queued 为真时连同排队与待插入的一起放掉，放掉的在那一轮收尾时归档（不带回合 id，归档完这一轮才落定）；by 是停下它的
   * 人，写进停下标记。禁言、全部停止、停止键与 /stop 经这里
   */
  abort(
    sessionId: string,
    options: { turnId?: string; queued?: boolean; reason?: string; by?: StoppedBy } = {},
  ): boolean {
    return this.queues.stop(sessionId, { ...options, archive: true });
  }

  /**
   * 清消息历史：先按住这些会话，再停下在跑的一轮、放掉排着与待插入的（不归档，不等它们与这一轮的输入的逐条处理），等它落定再跑
   * clear。被停的一轮落定之前还会写工具调用组，先停后清，清空的历史里才不留它的写入。按住期间要交给通道的输入放开再交
   */
  async clearing(
    sessionIds: readonly string[] | undefined,
    clear: () => Promise<unknown>,
    reason = '清消息历史',
  ): Promise<void> {
    const release = this.queues.hold(sessionIds);
    try {
      await this.queues.stopAll(sessionIds ?? this.queues.sessions(), { archive: false, reason });
      // 按住之前已在写的「一到就记」等它写完：写在清之后落下的会留在清空的历史里
      const ids = sessionIds ?? [...this.arriving.keys()];
      await Promise.all(ids.flatMap(id => [...(this.arriving.get(id) ?? [])]));
      await clear();
    } finally {
      release();
    }
  }

  /** 这个会话某一刻空闲时落定：先等按住期间交来的交进通道（交进去的可能开轮），再等通道空了 */
  async idle(sessionId: string): Promise<void> {
    for (let handing = this.handing.get(sessionId); handing; handing = this.handing.get(sessionId))
      await Promise.all(handing);
    await this.queues.idle(sessionId);
  }

  /**
   * 会话删除（session:deleted）：丢弃它的 token 日志节流状态与记下的最近一次请求。在跑的一轮在这之前已停下（clearing 与会话名下
   * 的事）
   */
  sessionDeleted(sessionId: string): void {
    this.tokenLogState.delete(sessionId);
    this.lastRequests.delete(sessionId);
  }

  /** 丢掉记下的最近一次请求（见 followUp）：给了会话只丢它的，没给丢全部 */
  forgetRequests(sessionId?: string): void {
    if (sessionId === undefined) this.lastRequests.clear();
    else this.lastRequests.delete(sessionId);
  }

  /**
   * 入口平台：调用方给了按给的；没给时 IM 房间按会话管理记下的出生平台（子会话取根会话的），其余按 'webui'。它还是提示词贡献方的
   * 「当前平台」（按平台取跨会话料），不能缺省成空
   */
  private entryPlatform(sessionId: string, platform?: string): string {
    const sm = this.caps.sessionManager.use;
    return platform ?? rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.originPlatform ?? 'webui';
  }

  /**
   * 接着这个会话最近一次请求问一句（见 AgentService.followUp）。模型按会话现读，记下的那次请求不是这个模型的、或没有记下的时
   * 现组（snapshot）。compose 抛错、交回的输出上限超过上限时不调模型
   */
  async followUp(sessionId: string, ask: FollowUpAsk): Promise<FollowUpReply> {
    const platform = this.entryPlatform(sessionId);
    const settings = this.fields.get(sessionId, { platform });
    const resolved = this.resolveLLM(settings.llm);
    if (!resolved) throw new TextError(this.explainLLMFailure(settings.llm));
    const llm = resolved.use;
    const last = this.lastRequests.get(sessionId);
    const { messages, tools } =
      last?.model === resolved.id
        ? { messages: last.reply ? [...last.messages, last.reply] : last.messages, tools: last.tools }
        : await this.snapshot(sessionId, platform, settings.historyLimit, llm);
    const outputCap = Math.min(getModelMaxOutput(llm), Math.floor(llm.contextLength / 4));
    const room = llm.contextLength - estimateTokens(messages) - estimateToolTokens(tools) - outputCap;
    const history = messages.filter(m => m.timestamp !== undefined);
    const { prompt, maxTokens } = ask.compose({ history, model: llm, room });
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
      sessionId,
      platform,
    );
    return { content: reply.content ?? '', finishReason: reply.finishReason };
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
   * 记下 callId 与工具名（provider 按序号组装 toolCalls，序号即调用在 toolCalls 里的位置）；没报过进度的调用没有。
   *
   * 增量只在给了 turnId 时推（带这一轮的 id）；记账的用途取请求带的，没带时按会话（purposeOf）。
   */
  private async consumeStream(
    llm: LLMModel,
    request: ChatModelRequest,
    sessionId: string,
    platform: string,
    turnId?: string,
  ): Promise<ChatResponse & { segments: ContentSegment[]; generating: Map<number, { callId: string; name: string }> }> {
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

    for await (const chunk of llm.chatStream!({
      ...request,
      sessionId,
      purpose: request.purpose ?? this.purposeOf(sessionId),
    })) {
      // 检查中止信号
      if (request.signal?.aborted) {
        throw new DOMException('Generation aborted', 'AbortError');
      }
      if (chunk.contentDelta) {
        content += chunk.contentDelta;
        appendDelta('text', chunk.contentDelta);
        if (turnId !== undefined)
          await this.caps.events.use.emit('outbound:stream', {
            sessionId,
            turnId,
            platform,
            contentDelta: chunk.contentDelta,
          });
      }
      if (chunk.reasoningDelta) {
        reasoningContent += chunk.reasoningDelta;
        appendDelta('reasoning_text', chunk.reasoningDelta);
        if (turnId !== undefined)
          await this.caps.events.use.emit('outbound:stream', {
            sessionId,
            turnId,
            platform,
            reasoningDelta: chunk.reasoningDelta,
          });
      }
      if (chunk.hiddenReasoning) {
        appendDelta('reasoning_text', '');
        if (turnId !== undefined)
          await this.caps.events.use.emit('outbound:stream', {
            sessionId,
            turnId,
            platform,
            hiddenReasoning: chunk.hiddenReasoning,
          });
      }
      if (turnId !== undefined && chunk.toolCallProgress) {
        const { index, name } = chunk.toolCallProgress;
        const callId = generating.get(index)?.callId ?? crypto.randomUUID();
        generating.set(index, { callId, name });
        await this.caps.events.use.emit('outbound:stream', {
          sessionId,
          turnId,
          platform,
          toolCallProgress: { ...chunk.toolCallProgress, callId },
        });
      }
      if (chunk.done) {
        toolCalls = chunk.toolCalls;
        replay = chunk.replay;
        finishReason = chunk.finishReason;
      }
      if (chunk.usage) {
        usage = chunk.usage;
      }
    }
    // 服务商回的数运行时没人核：不是非负有限数的当没报
    const reasoningTokens = usage?.reasoningTokens;
    const thoughts = segments.filter(segment => segment.type === 'reasoning_text');
    const thought = thoughts.length === 1 ? thoughts[0] : undefined;
    if (thought && reasoningTokens !== undefined && reasoningTokens >= 0 && Number.isFinite(reasoningTokens)) {
      thought.tokens = reasoningTokens;
      if (turnId !== undefined)
        await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, reasoningTokens });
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

  /** 记账的用途：子会话里的回合是子任务，其余是对话 */
  private purposeOf(sessionId: string): string {
    return this.caps.sessionManager.use.getSession(sessionId)?.kind === 'task' ? '子任务' : '对话';
  }

  /**
   * Debug 模式下格式化输出 LLM 响应详情
   */
  private debugLogResponse(response: ChatResponse, elapsedMs: number, iteration?: number): void {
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
      try {
        const compact = JSON.stringify(parsedFormat);
        if (compact.length <= 200) {
          lines.push(`    ${compact}`);
        } else {
          for (const pLine of JSON.stringify(parsedFormat, null, 2).split('\n')) {
            lines.push(`    ${pLine}`);
          }
        }
      } catch {
        /* ignore */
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
  }

  /**
   * 按住（清消息历史、删会话）期间到的这一条等放开，交回放开时会话是不是换了一代（等的期间会话管理开始删了它，这是删除之前的
   * 一代）。held 由调用方同步取：没被按住的不经这里、不让出事件循环，按住不会在取与往下走之间开始而漏过这一条
   */
  private async replacedAfter(held: Promise<void>, sessionId: string): Promise<boolean> {
    const sm = this.caps.sessionManager.use;
    const generation = sm.generationOf(sessionId);
    await held;
    return sm.generationOf(sessionId) !== generation;
  }

  async arrive(incoming: IncomingMessage): Promise<void> {
    this.queues.arrived(incoming);
    const { sessionId } = incoming;
    const session = this.caps.sessionManager.use.getSession(sessionId);
    if (incoming.source || !session || sessionKind(session) !== 'room') return;
    // 按住期间到的等放开再记；删除之前的一代不记
    const held = this.queues.held(sessionId);
    if (held && (await this.replacedAfter(held, sessionId))) return;
    const writing = this.caps.messageArchive.use
      .recordArrival(incoming)
      .catch((err: unknown) => this.logger.warn('入站消息没能一到就记进聊天记录:', err));
    const set = this.arriving.get(sessionId) ?? new Set();
    this.arriving.set(sessionId, set.add(writing));
    await writing;
    set.delete(writing);
    if (set.size === 0) this.arriving.delete(sessionId);
  }

  /** 交给通道，等这条落定（所在的一轮结束，或它被放掉、被丢掉）才返回 */
  async handleMessage(incoming: IncomingMessage): Promise<void> {
    const { sessionId } = incoming;
    // 清消息历史与删会话期间按住的会话等放开再交给通道；删除之前的一代放掉、不归档。等的期间记在 handing 里，放开之后与交进通道
    // 同一拍移出：idle 看得到它，不会在它交进通道之前当作空闲
    const held = this.queues.held(sessionId);
    if (held) {
      const waiting = this.replacedAfter(held, sessionId);
      const set = this.handing.get(sessionId) ?? new Set();
      this.handing.set(sessionId, set.add(waiting));
      const replaced = await waiting;
      set.delete(waiting);
      if (set.size === 0) this.handing.delete(sessionId);
      if (replaced) {
        this.logRoute(incoming, '放掉');
        return;
      }
    }
    // 一到就交给通道。新消息进来的方式在这条到的时候读，按它的入口平台（与开轮时读设置同一种读法）。逐条处理由通道开始：开轮的
    // 那一条在这一轮的第一步，别的当场开始
    let processing: Promise<IncomingMessage | undefined> | undefined;
    const prepare = () => (processing = this.prepareInput(incoming));
    const { whileBusy } = this.fields.get(sessionId, { platform: incoming.platform });
    // 交进通道（或停机之后被放掉）：标上交接完的时刻（没一到就记的以它为位置），之后的清理放掉它时它的附件随之删。在交之前标：
    // 逐条处理在交的当下就可能开始，处理后的那一条带着它
    incoming.handedOver = Date.now();
    const placement = this.queues.place(incoming, whileBusy, prepare);
    if (placement.route === 'drop') {
      this.logRoute(incoming, '放掉');
      // 停机之后到的：处理完、在这个会话在跑的一轮落定之后归档
      const message = await prepare();
      if (!message) return;
      await this.queues.settled(sessionId);
      await this.archiveIncomingMessage(message);
      return;
    }
    if (placement.route !== 'open') this.logRoute(incoming, placement.route === 'join' ? '待插入' : '排队');
    // 等这条落定（它所在的一轮结束，或它被放掉、撤出）；轮到它开轮时由它跑这一轮
    const turn = placement.route === 'open' ? placement.turn : await placement.ready;
    // 开始了的逐条处理等它做完（被作废的也等），抛的错交给调用方；这一轮出错时也先等它做完，交出这一轮的错，处理的错记进日志
    try {
      if (turn) await this.playTurn(turn);
    } catch (err) {
      await processing?.catch(error => this.logger.warn('这一轮出错，开轮那一条的逐条处理也出错:', error));
      throw err;
    }
    await processing;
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
  private awaiting(message: IncomingMessage, turn?: { id: string; acceptsImages?: boolean }): void {
    if (!message.attachments?.length || !this.caps.media.present) return;
    void this.caps.media.use.processMessage(message, turn && { turn }).catch(() => {});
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
    const inputs: LiveInput[] = turn.batch.map(message => ({ message }));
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
        for (const { message, prepared, settle } of dropped) {
          this.logRoute(message, '放掉');
          const processed = await prepared();
          if (processed) await this.archiveIncomingMessage(processed);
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
    const noticeLinks = reportOnly ? (first.content.match(NOTICE_URL) ?? []) : [];
    // 截断点：第一条输入的位置。会话历史里在它之后一到就记下、还没补成最终样子的话不进上文（还在判定的；排着的、插进来的作为输入
    // 交给模型），读上文时已判完、补成了最终样子的照常进；回合记录记下它，压缩据此认哪些到了的话已交给过她或定了不交
    const cut = placeOf(first) ?? Number.NEGATIVE_INFINITY;
    const recordOf = (outcome: TurnOutcome): TurnRecord => ({
      outcome,
      from: cut,
      ...(first.source && { source: first.source }),
    });
    // 回合记录一轮只写一次：回复了的随回复落库时写下，之后外发或 agent:turn:after 的中间件出错不再另记一条
    let recorded = false;
    /** 这一轮落过工具调用组 */
    let savedGroups = false;
    /**
     * 这一轮的时间线：各次模型调用与工具执行的输出按到达的先后拼接，保留「思考、回答、工具、思考、回答」的交错，没过定稿校验的
     * 那一版之后记一段 rejected
     */
    const turnSegments: ContentSegment[] = [];
    /** 落库时带的时间线：只转述宿主结果的一轮不带（它不推流式片段） */
    const shownSegments = () => (!reportOnly && turnSegments.length > 0 ? turnSegments : undefined);
    /**
     * 收尾：还没写回合记录的（静默、被停下、被打断、出错）落一条带回合 id、记录与这一轮时间线的事件标记，不进模型、不进摘要，会话
     * 服务据此在历史里还原这一轮的结局与她没发出的话；被停下、被打断的先落一条给下一轮的模型看的停下标记或被打断标记。再发
     * agent:turn:after。error 在出错与被打断时给
     */
    const end = async (
      outcome: TurnOutcome,
      { reply = '', error }: { reply?: string; error?: string | TextRef } = {},
    ): Promise<TurnOutcome> => {
      // agent 停下时被停下的一轮（见 SessionQueues.shutdown）是被打断：中止收尾的几条路径都传 aborted，在这里一处改
      if (outcome === 'aborted' && turn.interrupted) return end('interrupted', { error: t('agentStopped') });
      if (!recorded) {
        recorded = true;
        // 只在这一轮在历史里留下了输入或工具调用组时写：什么也没留下时（空闲开话题还没调工具就被停下），下一轮模型看到的上文是
        // 之前已经答完的一轮，写「上面这一轮被停下了」会被读成上一句回复没发出
        if (
          (outcome === 'aborted' || outcome === 'interrupted') &&
          (savedGroups || inputs.some(input => input.archived))
        ) {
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
          metadata: { [WellKnownMetadataKeys.TurnId]: turnId, [WellKnownMetadataKeys.TurnRecord]: recordOf(outcome) },
        });
      }
      await this.caps.hooks.use.run('agent:turn:after', {
        inputs,
        reply,
        outcome,
        ...(error === undefined ? {} : { error }),
        sessionId,
        turnId,
      });
      return outcome;
    };

    // 这一轮的设置在开轮时读一次（下一轮再读，改了不必重载）：插进来的输入不重读，同一轮里换模型或工具列表会改掉之后各次调用的
    // 前缀。同一会话的输入会话相同，入口平台只对没有出生平台的会话起作用，取开轮那条的。逐条处理期间被停下的不读设置、不解析模型
    const settings = signal.aborted ? undefined : this.fields.get(sessionId, { platform });
    const resolved = settings && this.resolveLLM(settings.llm);
    // 这一轮的主模型能不能亲眼看图：按模型服务登记的能力（端点报告或单模型能力覆盖），工具上下文与 agent:llm:before 同一个值
    const acceptsImages = resolved?.use.capabilities.includes(LLMCapabilities.Vision) === true;
    // 按这个会话的看图方式要识图模型描述的：输入带的图等描述写回、再归档（交给模型的正文取归档交回的），这一轮被停下时不再等。
    // 交原图的不等，描述落定后由存档补进聊天记录
    if (resolved)
      await this.describedImages(
        inputs.map(({ message }) => message),
        turn,
        acceptsImages,
      );
    // 被不归档的停止（清消息历史、删会话）作废了的：输入不归档，同逐条处理期间被它停下的
    if (!turn.discarded) {
      for (const input of inputs) {
        input.archived = await this.archiveIncomingMessage(input.message, { turnId, entry: 'opened' });
        this.queues.archived(input.message);
      }
    }
    // 逐条处理期间（没读设置）或等描述期间被停下的：归档完（作废的不归档）就收尾，不往会话里发东西
    if (!settings || signal.aborted) {
      await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, done: true });
      return end('aborted');
    }
    if (!resolved) {
      const why = this.explainLLMFailure(settings.llm);
      this.logger.warn(`LLM 解析失败，无法处理消息：${toSource(why)}`);
      if (!reportOnly) {
        const text = t('systemNotice', { why });
        await this.dispatchOutbound({ content: toSource(text), text, sessionId, platform, source: 'system', turnId });
      }
      return signal.aborted ? end('aborted') : end('error', { error: why });
    }
    const llm = resolved.use;

    const maxTokens = getModelMaxOutput(llm);
    const contextLength = llm.contextLength;
    const tokenBudget = this.computeTokenBudget(contextLength, maxTokens);

    try {
      const { maxToolIterations, historyLimit } = settings;
      // 人设服务按这个会话自己读它的设置（人设、额外提示、结构化输出的两个开关）
      const personaOpts: PersonaSessionOptions = { sessionId, platform };

      // 会话的深度思考档位：当前模型有这一档才带上；没设置、模型没有这一档或不能调时不带，由模型服务按它的默认档
      const level = settings.think;
      const thinking = llm.thinking?.levels.some(({ id }) => id === level) ? { think: level } : {};

      // 多方与否取根会话记下的聊天窗口，开轮时取一次：说明文字与焦点指引同一个出处
      const multiParty = originChatOf(sessionId, this.caps.sessionManager)?.multiParty === true;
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
      const messages = built.messages;
      /** 会话历史的条数：这一轮开头的活跃条数（含没发给模型的），加本回合追加的工具调用、结果与插进来的输入 */
      let historyMessages = built.historyMessages;
      // 这个会话选的工具：工具注册表按会话读它的设置，不在时没有工具
      const selection: ToolSelection = this.caps.tools.present
        ? this.caps.tools.use.selectionOf(sessionId, platform)
        : { groups: [], switches: {} };
      this.logger.debug(`选的工具: platform=${platform}, selection=${JSON.stringify(selection)}`);
      const tools =
        reportOnly || !this.caps.tools.present ? [] : this.caps.tools.use.getDefinitions({ selection, sessionId });
      /**
       * 一批工具调用的上下文，按这批开始那一刻已送进模型的输入构造：会话、发言者、这一轮的人与入站回合由 originTurnOf 拼（字段语义
       * 见它与 ToolCallContext）；入站回合只有这里填，工具据此正向区分真人消息与内部注入。叠进来的人从下一批起算，已执行的不追溯。
       * 续做取发起它的那一轮的发言者只用在这里，归档与提示词贡献仍按输入本身的 userId
       */
      const toolContext = (): ToolCallRequest => ({
        ...originTurnOf(inputs.map(input => input.message) as [IncomingMessage, ...IncomingMessage[]]),
        // 恒给：执行闸与列举面同一份选择，叫出没下发的名字也执行不了
        selection,
        // 为 true 时本循环把 ToolExecutionResult.images 挂到 tool 消息交给主模型（出口由 prepareLLMMessages 编码）
        acceptsImages,
        // 回合中止信号：等审批期间这一轮被停下时，还没执行的工具不再执行
        signal,
        turnId,
        contextWindow: contextLength,
      });

      // 保存原始完整工具列表，后续迭代均以此为基础（避免被 hooks 修改后丢失）
      const originalTools = [...tools];

      // Hook: agent:llm:before — 插件可以修改消息或工具列表
      const llmBeforeData = { messages, tools, acceptsImages, sessionId, platform, source: first.source, signal };
      /**
       * 组装这一次调用的提示词贡献：视图另带这一轮的模型窗口，不进 agent:llm:before 的数据。消息数组是同一个，物化的块落在
       * data.messages 里
       */
      const assemble = (data: typeof llmBeforeData) =>
        assemblePromptContributions(this.caps, { ...data, contextWindow: contextLength }, inputs, {
          buildTimeoutMs: this.promptBuildTimeoutMs,
          signal,
        });
      // 组装先于链：贡献块（档案/技能/记忆/即时提示）先物化，拦截者审完整成品
      await assemble(llmBeforeData);
      await this.caps.hooks.use.run('agent:llm:before', llmBeforeData, undefined, { warnOnStall: true });
      if (reportOnly) {
        llmBeforeData.tools = [];
        // 这是结果汇报，不续跑历史工具链。保留人设与对话，去掉会诱发继续查任务的工具协议。
        llmBeforeData.messages = llmBeforeData.messages.filter(
          message =>
            message.role !== 'tool' &&
            !message.toolCalls?.length &&
            message.metadata?.injector !== WellKnownKinds.HostNotice,
        );
        // 放在钩子之后、消息末尾，确保裁剪仍保留本次结果及转述要求。
        llmBeforeData.messages.push({
          role: 'system',
          content:
            `[宿主通知]\n${first.content}${first.hostNotice?.untrusted ? `\n\n${first.hostNotice.untrusted}` : ''}\n\n` +
            '本轮只转述以上已确认的结果。沿用当前人设和回复格式，向当前会话自然地说明结果，保留通知中的链接；' +
            '不要调用工具、重新查询状态或继续执行，不把编号、内部流程当成回复正文，也不要编造通知里没有的细节。请给出非空回复。',
          metadata: { injector: WellKnownKinds.HostNotice },
        });
      }

      /**
       * 插入点（调用模型之前，组装与 agent:llm:before 之后、硬裁剪之前）：取这一轮待插入的输入，逐条归档、追加到消息末尾、挂上
       * 各自的图，再增量组装、重跑 agent:llm:before（插进来的图要经它规范化），然后再取，取空为止。只取不用等描述的前缀（不带图、
       * 交原图、看不了或描述已写回的；交给它的正文要带描述），不在这里等：没写回的留在待插入里，之后的调用再取，这一轮收尾时转为
       * 排队、开下一轮（开轮时等它的识别）
       */
      const media = this.caps.media;
      const ready = (message: IncomingMessage) =>
        !hasImage(message) || !media.present || !media.use.turnImages(message, acceptsImages).wait;
      const insertJoined = async (data: typeof llmBeforeData) => {
        // 还没取走的这一轮在等：其中要等的识别算这一轮里的一步
        for (const message of this.queues.joining(turn)) this.awaiting(message, { id: turnId, acceptsImages });
        for (let taken = this.queues.take(turn, ready); taken.length > 0; taken = this.queues.take(turn, ready)) {
          const joined: TurnInput[] = [];
          for (const message of taken) {
            joined.push({ message, archived: await this.archiveIncomingMessage(message, { turnId, entry: 'joined' }) });
            this.queues.archived(message);
            this.logRoute(message, '插入', turnId);
          }
          inputs.push(...joined);
          // 读上文时已经记下的（群里的话一到就记）已算在这一轮开头的历史条数里，不再计。它们那时在截断点之后、还没补成最终的样子，
          // 没进上文
          const counted = [...recordedStamps(joined)].filter(at => built.read.has(at)).length;
          // 多方房间里插进被点名的：在它们之前另加一块列出至今被点名的各条，不改前面那块（之后各次请求仍以之前的为前缀）
          const focus = multiParty && joined.some(input => wasAddressed(input.message)) ? this.focusOf(inputs) : null;
          if (focus) data.messages.push(focus);
          for (const input of joined) data.messages.push(await this.inputMessage(input, acceptsImages));
          historyMessages += joined.length - counted;
          await assemble(data);
          await this.caps.hooks.use.run('agent:llm:before', data, undefined, { warnOnStall: true });
        }
      };
      await insertJoined(llmBeforeData);

      /** 本回合到目前为止经过了硬裁剪：首次调用的裁剪结果写回底稿，之后各次调用都在它上面追加 */
      let turnTrimmed = false;
      /** 首次调用的硬裁剪从底稿里去掉的历史与工具结果：之后各次调用按底稿估算没裁剪的量时补回 */
      let trimmedFromBase = 0;
      /**
       * 硬裁剪这次要发出的列表（按 buildMessages 交出的消息对象认出历史），删了消息时记一行日志；untrimmedHistory 按没经过
       * 硬裁剪的列表估算
       */
      const trimForCall = (list: Message[]) => {
        const sent = this.trimMessages(list, tokenBudget, contextLength, built.history);
        if (sent.messages.length < list.length) {
          this.logger.info(`上下文硬裁剪: session=${sessionId}, ${list.length} → ${sent.messages.length} 条消息`);
        }
        turnTrimmed ||= sent.trimmed;
        return { messages: sent.messages, untrimmedHistory: estimateHistoryTokens(list) + trimmedFromBase };
      };

      // 裁剪消息以确保不超过上下文窗口；裁剪结果写回，作为之后各次调用的底稿
      const firstSent = trimForCall(llmBeforeData.messages);
      trimmedFromBase = firstSent.untrimmedHistory - estimateHistoryTokens(firstSent.messages);
      llmBeforeData.messages = firstSent.messages;

      // 每次模型调用之后发一次用量：拆分按这次发出的消息与工具定义估算，used 取模型服务返回的输入 token
      const reportUsage = (sent: ReturnType<typeof trimForCall>, sentTools: ToolDefinition[], response: ChatResponse) =>
        this.emitTokenUsage({
          sessionId,
          platform,
          turnId,
          contextWindow: contextLength,
          maxTokens,
          tokenBudget,
          messages: sent.messages,
          tools: sentTools,
          trimmed: turnTrimmed,
          untrimmedHistory: sent.untrimmedHistory,
          historyMessages,
          historyLimit,
          promptTokens: response.usage?.promptTokens,
        });
      /**
       * 记下这次请求供 followUp 接着问，交回记下的那一份：回复不带工具调用的才记（一轮里最后那次），带的不记、之前记下的照留。
       * 发出的列表之后还会往里追加，记一份拷贝
       */
      const remember = (
        sent: Message[],
        sentTools: ToolDefinition[],
        result: ChatResponse,
      ): LastRequest | undefined => {
        if (result.toolCalls?.length) return undefined;
        const request = { model: resolved.id, messages: [...sent], tools: sentTools };
        this.lastRequests.set(sessionId, request);
        return request;
      };

      this.logger.debug(
        `LLM 请求: ${llmBeforeData.messages.length} 条消息, ` +
          `${llmBeforeData.tools.length} 个工具, ` +
          `maxTokens=${maxTokens}`,
      );

      const t0 = Date.now();
      // 本轮累加的用量，用于最终 assistant 消息的 modelInfo 元数据。
      const turnUsageAcc: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number } = {
        promptTokens: 0,
        completionTokens: 0,
      };
      const accUsage = (
        u: { promptTokens?: number; completionTokens?: number; cachedPromptTokens?: number } | undefined,
      ) => {
        if (!u) return;
        // promptTokens 语义 = "生成这条回复时的上下文大小"。工具迭代循环里每轮都把同一份
        // （不断增长的）上下文重新发给模型，若累加会把重复发送的上下文重复计入，导致单条
        // 回复虚高到几十万 token。故取最后一次调用的 prompt（覆盖而非累加）= 回复定稿时的真实上下文。
        // 缓存命中是这次 prompt 里命中的部分，取同一次调用报的：那次没报就没有，不沿用之前几次的
        if (u.promptTokens != null) {
          turnUsageAcc.promptTokens = u.promptTokens;
          turnUsageAcc.cachedPromptTokens = u.cachedPromptTokens;
        }
        // completionTokens 语义 = "本回合真正新生成的输出"（含中间 reasoning / tool-call 生成
        // 与最终回复文本），每次调用都是不重复的新输出，故逐次累加。
        turnUsageAcc.completionTokens += u.completionTokens ?? 0;
      };
      const firstResult = await this.consumeStream(
        llm,
        {
          messages: llmBeforeData.messages,
          tools: llmBeforeData.tools.length > 0 ? llmBeforeData.tools : undefined,
          maxTokens,
          signal,
          ...thinking,
        },
        sessionId,
        platform,
        reportOnly ? undefined : turnId,
      );
      await reportUsage(firstSent, llmBeforeData.tools, firstResult);
      let remembered = remember(firstSent.messages, llmBeforeData.tools, firstResult);
      accUsage(firstResult.usage);
      /** 这一次模型回复里各工具调用在生成进度里配好的 callId 与工具名，按调用的位置 */
      let generating = firstResult.generating;

      turnSegments.push(...firstResult.segments);

      let response: ChatResponse = firstResult;

      this.debugLogResponse(response, Date.now() - t0);

      // Hook: agent:llm:after — 插件可以处理 LLM 返回结果
      const llmAfterData = { response, messages: llmBeforeData.messages };
      await this.caps.hooks.use.run('agent:llm:after', llmAfterData);
      response = llmAfterData.response;

      const assistantMetadata = this.buildAssistantMetadata(first, turnId);

      // 工具调用循环：上限没设即不限
      let iterations = 0;
      const withinLimit = () => maxToolIterations === undefined || iterations < maxToolIterations;
      while (!reportOnly && response.toolCalls && response.toolCalls.length > 0 && withinLimit()) {
        if (signal.aborted) throw new DOMException('Generation aborted', 'AbortError');
        iterations++;
        this.logger.debug(`工具调用迭代 ${iterations}: ${response.toolCalls.map(tc => tc.function.name).join(', ')}`);

        // 先解析各次调用的参数：解析不了的，写进本回合消息与存档的那次调用的 arguments 换成 {}（见 parseToolArguments）
        const parsedCalls = response.toolCalls.map(parseToolArguments);
        const toolCalls = parsedCalls.map(parsed => parsed.toolCall);

        const assistantToolMessage: Message = {
          role: 'assistant',
          content: response.content,
          toolCalls,
          reasoningContent: response.reasoningContent,
          metadata: assistantMetadata,
        };
        const toolMessages: Message[] = [];
        // 发出调用时先写下带调用的这条回复：工具执行当中写进存档的条目（经工具发出的文件、别人这时说的话）排在它之后，
        // 会话里的工具卡留在调用处。各次的结果在这一批都返回之后写下
        const savedCall = await this.saveToMemory(sessionId, { ...assistantToolMessage, timestamp: Date.now() });
        // 将 assistant 消息 (含 toolCalls) 加入历史，带上存档记下的时间戳（followUp 据此认出请求里的存档消息）。服务商要带回的
        // replay 只交给这一轮的下一次请求、不随落库的那条存：每轮的易变块不落库，上一轮的思考块到下一轮总对不上，带回去只会让
        // 服务商把之后的思考块一并丢掉
        llmBeforeData.messages.push({
          ...assistantToolMessage,
          replay: response.replay,
          ...(savedCall && { timestamp: savedCall.timestamp }),
        });

        // 并行执行所有工具调用（互不依赖的工具无需串行等待）
        const toolResultMaxTokens = Math.floor(contextLength * this.toolResultMaxRatio);
        // 这一批的人按此刻已送进模型的输入算；等级与权限组由执行守卫在每次调用时现查
        const toolCtx = toolContext();

        const parallelResults = await Promise.all(
          parsedCalls.map(async (parsed, position) => {
            const { toolCall } = parsed;
            // 这次调用的 id：开始与结束事件、工具上下文都带它。同一位置生成参数时报过同一个工具的进度，用那时配的
            // （会话里已有它的工具卡）；没报过的、或钩子改过调用列表而对不上的现在生成，免得接管画着别的工具的卡。
            // 自己生成而不用模型给的 toolCall.id——模型给的 id 不保证唯一（有的 provider 用毫秒时间戳加序号拼，并发的
            // 两轮会撞上），而 callId 要在全局配对开始与结束。模型的 id 只留在发回模型的 tool 消息里配对调用与结果。
            const generated = generating.get(position);
            const callId = generated?.name === toolCall.function.name ? generated.callId : crypto.randomUUID();
            // 会话里的工具卡跟着这一对事件走：没执行就失败的调用（参数不合法、执行前的钩子出错）同样发一对，
            // 结束带回给模型的错误，否则那张卡一直停在生成中
            const announce = (
              phase: 'start' | 'end',
              toolName: string,
              toolArgs: Record<string, unknown>,
              result?: string,
            ) =>
              this.caps.events.use.emit('tool:execute', {
                sessionId,
                turnId,
                callId,
                platform,
                toolName,
                args: toolArgs,
                phase,
                result,
              });
            if ('error' in parsed) {
              // 参数不是合法 JSON 对象：跳过本次执行，把错误当工具结果回给模型重新生成 arguments。
              // 不能按空参数执行：「无必填参数」的工具会真的空参跑一遍（副作用已发生，模型却不知情）。
              this.logger.warn(`工具参数解析失败: ${toolCall.function.name}: ${parsed.error}`);
              const failedAt = Date.now();
              const result = JSON.stringify({ error: parsed.error });
              await announce('start', toolCall.function.name, {});
              await announce('end', toolCall.function.name, {}, result);
              return {
                toolCall,
                callId,
                result,
                resultImages: undefined,
                toolName: toolCall.function.name,
                toolArgs: {},
                startTime: failedAt,
                endTime: failedAt,
              };
            }

            const callCtx: ToolCallRequest = { ...toolCtx, callId };
            // Hook: agent:tool:before — 插件可以拦截或修改工具调用
            const toolBeforeData = { name: toolCall.function.name, args: parsed.args, toolCallContext: callCtx };
            // 单个工具的链路异常（钩子 / 守卫 / 结果处理抛错）只算该工具失败，转成它自己的错误结果：
            // 整批照常落定、结果都落库，兄弟工具已发生的副作用不会因连坐而从历史里消失。
            // executeDone 区分失败发生在执行前还是执行后——后者须明说「已执行」，免得模型重做有副作用的操作。
            let executeDone = false;
            let toolT0: number | undefined;
            try {
              await this.caps.hooks.use.run('agent:tool:before', toolBeforeData);

              // 通知平台：工具开始执行
              await announce('start', toolBeforeData.name, toolBeforeData.args);
              // 紧随 start 赋值：catch 据此判断 start 已发出
              toolT0 = Date.now();

              this.logger.debug(`工具执行: ${toolBeforeData.name} 参数=${formatToolArgsForLog(toolBeforeData.args)}`);
              const executed: ToolExecutionResult = await (this.caps.tools.present
                ? this.caps.tools.use.execute(toolBeforeData.name, toolBeforeData.args, callCtx)
                : Promise.resolve({ content: JSON.stringify({ error: 'tools 服务不可用' }) }));
              executeDone = true;
              let result = executed.content;
              // 工具交给主模型看的图：主模型能看图时才随本回合的 tool 消息走（出口由 prepareLLMMessages 编码），
              // 不能看时工具硬塞的也不交，模型只读文字结果；不进钩子/事件/时间线（那些面都是文本），
              // 也不落库（见下文写下结果处）。
              const resultImages = acceptsImages ? executed.images : undefined;

              // Hook: agent:tool:after — 插件可以处理工具执行结果，写进 metadata 的随结果落库
              const toolAfterData = {
                name: toolBeforeData.name,
                result,
                toolCallContext: callCtx,
                metadata: {} as Record<string, unknown>,
              };
              await this.caps.hooks.use.run('agent:tool:after', toolAfterData);
              result = toolAfterData.result;

              // 工具结果截断：按估算的 token，单条不超过上下文窗口的 toolResultMaxRatio
              const resultTokens = estimateTextTokens(result);
              if (resultTokens > toolResultMaxTokens) {
                const kept = tokenPrefixLength(result, toolResultMaxTokens);
                this.logger.info(
                  `工具结果过长 (约 ${resultTokens} token，${result.length} 字符)，截断至 ${kept} 字符: ${toolBeforeData.name}`,
                );
                result = truncateChars(result, kept, `\n... [工具输出已截断，原始长度 ${result.length} 字符]`);
              }
              const toolEndTime = Date.now();

              this.logger.debug(`工具完成: ${toolBeforeData.name} (${toolEndTime - toolT0}ms) 结果=${result}`);

              // 通知平台：工具执行完成
              await announce('end', toolBeforeData.name, toolBeforeData.args, result);

              return {
                toolCall,
                callId,
                result,
                resultImages,
                resultMetadata: toolAfterData.metadata,
                toolName: toolBeforeData.name,
                toolArgs: toolBeforeData.args,
                startTime: toolT0,
                endTime: toolEndTime,
              };
            } catch (err) {
              // 执行后的失败不回退到原始结果（fail-closed）：after 钩子可能是脱敏钩子，失败时原始输出不能漏给模型
              const reason = err instanceof Error ? err.message : String(err);
              this.logger.warn(
                `工具${executeDone ? '已执行，但结果处理' : '调用'}失败: ${toolBeforeData.name} (${reason})`,
              );
              const failedAt = Date.now();
              const result = JSON.stringify({
                error: executeDone ? `工具已执行，但结果处理失败：${reason}` : `工具调用失败：${reason}`,
              });
              // 执行前就失败的补发开始，再发配对的结束（emit 恒 resolve）
              if (toolT0 === undefined) await announce('start', toolBeforeData.name, toolBeforeData.args);
              await announce('end', toolBeforeData.name, toolBeforeData.args, result);
              return {
                toolCall,
                callId,
                result,
                resultImages: undefined,
                toolName: toolBeforeData.name,
                toolArgs: toolBeforeData.args,
                startTime: toolT0 ?? failedAt,
                endTime: failedAt,
              };
            }
          }),
        );

        // 工具交出的图只服务紧接着的这一次请求：上一轮工具结果里的图在这里剥掉，否则多轮
        // 工具迭代会让图片在上下文里累积（每张数百 token，且不受文本裁剪约束）。
        for (let i = 0; i < llmBeforeData.messages.length; i++) {
          const m = llmBeforeData.messages[i];
          if (m.role === 'tool' && m.images) {
            const { images: _spent, ...rest } = m;
            llmBeforeData.messages[i] = rest;
          }
        }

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
              // Provider 回放必须保留它实际调用的 dispatch_tool；归档另记守卫实际执行的真名。
              ...(toolName !== toolCall.function.name
                ? {
                    [WellKnownMetadataKeys.ActualToolName]: toolName,
                    [WellKnownMetadataKeys.ActualToolArguments]: toolArgs,
                  }
                : {}),
            },
          };
          llmBeforeData.messages.push(toolMessage);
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
          const { images: _transient, ...persisted } = toolMessage;
          const saved = await this.saveToMemory(sessionId, { ...persisted, timestamp: resultsAt });
          // 交给下一次请求的这一条带上记下的时间戳：存档把同一毫秒的几条往后错开
          if (saved) toolMessage.timestamp = saved.timestamp;
        }
        savedGroups = true;

        // 继续请求 LLM (再次经过 hooks)，使用原始完整工具列表而非被上一轮 hooks 修改过的列表
        const nextLlmData = {
          messages: llmBeforeData.messages,
          tools: [...originalTools],
          acceptsImages,
          sessionId,
          platform,
          source: first.source,
          signal,
        };
        // 已物化的贡献按全局键跳过；本轮工具调用新注册的贡献（如新激活技能）增量落位
        await assemble(nextLlmData);
        await this.caps.hooks.use.run('agent:llm:before', nextLlmData, undefined, { warnOnStall: true });
        await insertJoined(nextLlmData);

        // 裁剪消息以确保不超过上下文窗口
        const nextSent = trimForCall(nextLlmData.messages);
        nextLlmData.messages = nextSent.messages;

        const tN = Date.now();
        const nextResult = await this.consumeStream(
          llm,
          {
            messages: nextLlmData.messages,
            tools: nextLlmData.tools.length > 0 ? nextLlmData.tools : undefined,
            maxTokens,
            signal,
            ...thinking,
          },
          sessionId,
          platform,
          turnId,
        );
        await reportUsage(nextSent, nextLlmData.tools, nextResult);
        remembered = remember(nextSent.messages, nextLlmData.tools, nextResult);
        turnSegments.push(...nextResult.segments);
        response = nextResult;
        generating = nextResult.generating;
        accUsage(response.usage);

        this.debugLogResponse(response, Date.now() - tN, iterations);

        const nextLlmAfterData = { response, messages: nextLlmData.messages };
        await this.caps.hooks.use.run('agent:llm:after', nextLlmAfterData);
        response = nextLlmAfterData.response;
      }

      // 最后一次模型调用返回了最后的回复：这一轮不再收输入，还没插进去的转为排队
      this.queues.close(turn);

      // 检测是否因工具调用次数达到上限而退出循环
      const toolLimitReached = !withinLimit() && response.toolCalls != null && response.toolCalls.length > 0;
      if (toolLimitReached) {
        this.logger.warn(`工具调用达到上限 (${maxToolIterations})，session=${sessionId}`);
      }

      // 保留原始 LLM 输出：没有中间件改写落库内容时，落库的就是它
      let rawLlmContent = response.content ?? '';
      let replyContent = rawLlmContent;

      // Hook: agent:reply:before — 插件可以修改最终回复
      // JSON 解析/修复统一由 persona 的 agent:reply:before 钩子处理
      const responseData: HookContextMap['agent:reply:before'] = {
        content: replyContent,
        sessionId,
        platform,
        attempt: 0,
      };
      const validateReply = async (): Promise<void> => {
        const attemptedTools = reportOnly && !!response.toolCalls?.length;
        if (attemptedTools) responseData.content = '';
        await this.caps.hooks.use.run('agent:reply:before', responseData);
        // 误调用工具或静默先给模型一次纠正机会，复用格式重试预算，不能无限尝试或执行工具。
        const replyLinks: string[] = reportOnly ? (responseData.content.match(NOTICE_URL) ?? []) : [];
        const missingLink = noticeLinks.some(
          link => !replyLinks.some(candidate => candidate === link || candidate.replace(/[.!;:]+$/u, '') === link),
        );
        if (reportOnly && (attemptedTools || !responseData.content.trim() || missingLink)) {
          responseData.content = '';
          responseData.maxRetries = Math.max(1, responseData.maxRetries ?? 0);
          responseData.rejection ??= t('reportOnlyRejected');
          responseData.retryFeedback =
            `${responseData.retryFeedback ?? ''}\n本轮只需转述已给出的宿主结果，不要调用工具或查询状态。` +
            '请沿用当前人设和规定的回复格式，给出包含结果与已有链接的非空回复。';
        }
        const { rejection } = responseData;
        if (rejection === undefined) return;
        turnSegments.push({ type: 'rejected', reason: rejection });
        if (!reportOnly) {
          await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, rejected: rejection });
        }
      };
      await validateReply();

      // 重试循环：hook（如 persona 的 outputFormat 解析）判这一版不合格时，把失败的 assistant 输出与系统反馈追加到消息列表，
      // 重新请求 LLM，最多 maxRetries 次（由 hook 写入，plugin-persona 取 outputFormat.retries，缺省 1）。
      // 上游吐空流同样会被判不合格：此时没有可回放的失败输出，只追加系统反馈再请求一次。
      const maxRetries = Math.max(0, responseData.maxRetries ?? 0);
      let attempt = 0;
      while (responseData.rejection !== undefined && attempt < maxRetries) {
        attempt++;
        this.logger.debug(
          `agent:reply:before 请求重试 (attempt=${attempt}/${maxRetries}, session=${sessionId}): ${responseData.retryFeedback ?? '(无反馈)'}`,
        );
        if (rawLlmContent.length > 0) llmBeforeData.messages.push({ role: 'assistant', content: rawLlmContent });
        llmBeforeData.messages.push({
          role: 'system',
          content: responseData.retryFeedback ?? '上一次回复未能通过格式校验，请严格按照系统提示中规定的格式重新输出。',
        });
        const retrySent = trimForCall(llmBeforeData.messages);
        const retryResult = await this.consumeStream(
          llm,
          {
            messages: retrySent.messages,
            tools: undefined,
            maxTokens,
            signal,
            ...thinking,
          },
          sessionId,
          platform,
          reportOnly ? undefined : turnId,
        );
        await reportUsage(retrySent, [], retryResult);
        remembered = remember(retrySent.messages, [], retryResult);
        turnSegments.push(...retryResult.segments);
        response = retryResult;
        accUsage(response.usage);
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
        responseData.content = '';
      }

      replyContent = responseData.content;
      const archiveContent = responseData.archiveContent ?? rawLlmContent;
      const visibleContent = responseData.visibleContent ?? replyContent;

      // 提交点：此后的流结束标记、落库与外发成组执行。流结束后到这里之间（llm:after / 工具循环退出 /
      // reply:before / 重试）被停下的回合（停止键、禁言、停机等），走下方 AbortError 收尾，不落库、不外发。
      if (signal.aborted) throw new DOMException('Generation aborted', 'AbortError');

      // 发出流结束标记
      await this.caps.events.use.emit('outbound:stream', {
        sessionId,
        turnId,
        platform,
        done: true,
        toolLimitReached,
      });

      // 空回复（outputFormat 中 reply 字段为空字符串或仅空白）时静默，不发送消息
      if (replyContent.trim().length === 0) {
        this.logger.debug(`空回复，跳过发送 (session=${sessionId})`);
      } else {
        // 在 assistant 最终持久化时记录 modelInfo：前端从消息历史可还原 "这条回复
        // 由哪个 model 生成、用了多少 token"，方便用户验证模型切换是否生效。
        const turnModelInfo = {
          provider: llm.providerId,
          model: llm.id,
          promptTokens: turnUsageAcc.promptTokens || undefined,
          ...(turnUsageAcc.cachedPromptTokens === undefined
            ? {}
            : { cachedPromptTokens: turnUsageAcc.cachedPromptTokens }),
          completionTokens: turnUsageAcc.completionTokens || undefined,
        };
        const finalAssistantMetadata: Record<string, unknown> = {
          ...(assistantMetadata ?? {}),
          [WellKnownMetadataKeys.ModelInfo]: turnModelInfo,
          [WellKnownMetadataKeys.TurnRecord]: recordOf('replied'),
        };
        // 落库的是信封（如 outputFormat 的整串 JSON）时，另带解码后的可见正文，供检索、摘要等按语义读历史的一方用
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
          modelInfo: turnModelInfo,
        });
      }

      // Hook: agent:turn:after — 插件可以在完整消息周期结束后做后处理；在 try 里等它，它的中间件出错同样按出错收尾
      return await end(replyContent.trim().length === 0 ? 'silent' : 'replied', { reply: replyContent });
    } catch (err) {
      // 中止错误 — 静默退出，前端通过 outbound:stream done 清理 buffer。
      //
      // 被停下的一轮里已完成的工具调用组留在历史里，不回滚：调用在发出时写下，结果在并行工具全部落定后写下（单个工具的
      // 异常已在闭包内转成它自己的错误结果），停下时这一批照样等到都返回、写下结果才抛出，留下的只可能是「已落定、副作用已
      // 发生」的工具调用对；删掉它们等于让 agent 忘记自己刚做过的有副作用的事（戳一戳、发送消息、调度任务等），下一轮会重复
      // 调用。执行当中进程退出留下的不完整的组（assistant tool_calls 缺 tool result）由 sanitizeToolCallHistory 在装载历史时跳过。
      if (err instanceof DOMException && err.name === 'AbortError') {
        await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, done: true });

        // 中止同样是回合终态：发 agent:turn:after（outcome=aborted，agent 停下时是 interrupted）让生命周期订阅方收尾——
        // 编排的 agent 节点在等这一轮的结果，不发它就要等到超时才失败。
        return end('aborted');
      }

      // 模型请求瞬时失败（重试也没成，或流式交出一块之后断开）的是被打断，别的是出错
      const outcome = isTransient(err) ? 'interrupted' : 'error';
      const error = textOf(err);
      if (outcome === 'interrupted') this.logger.warn(`这一轮被打断: ${toSource(error)}`);
      else this.logger.error(`处理消息失败: ${toSource(error)}`);

      // 异常同样要结束流：不发 done，会话里流式输出的条目不结束。顺序与正常收尾一致——先 done 再发消息。
      await this.caps.events.use.emit('outbound:stream', { sessionId, turnId, platform, done: true });
      if (!reportOnly) {
        const text = t(outcome === 'interrupted' ? 'turnInterrupted' : 'turnError', { error });
        await this.dispatchOutbound({ content: toSource(text), text, sessionId, platform, source: 'system', turnId });
      }

      // 异常也是回合终态：同样发 turn:after，等这一轮结果的订阅方才收得了尾。
      return end(outcome, { error });
    }
  }

  /**
   * 构建发送给 LLM 的消息列表。历史按会话的条数线成段丢弃（见 readHistory）：historyLimit 为 0 或没设置时发全部活跃历史，
   * 跳过这一轮各条输入的归档与截断点 cut 之后一到就记下、还没判完的各条（见 modelHistory）。historyMessages 是会话活跃历史里对话
   * 消息的条数（事件标记不算；含已归档的这一轮的输入与没发给模型的部分），与之后的清洗、裁剪无关；history 是发出的历史那一段的消息
   * 对象，硬裁剪按它认出历史；read 是读出的那一段各条的时间戳（含跳过的）。历史之后依次是易变块、
   * 由排着的真人消息开的一轮的说明、多方房间里有被点名的输入时的焦点指引、各条输入。acceptsImages 是这一轮的主模型能不能看图，
   * media 缺席时由它定当轮的图交不交；model 是这一轮的主模型的 id，写进系统提示
   */
  private async buildMessages(
    turn: Turn,
    inputs: readonly TurnInput[],
    cut: number,
    historyLimit: number | undefined,
    acceptsImages: boolean,
    multiParty: boolean,
    personaOpts: PersonaSessionOptions,
    model: string,
  ): Promise<{
    messages: Message[];
    historyMessages: number;
    history: ReadonlySet<Message>;
    read: ReadonlySet<number>;
  }> {
    const messages: Message[] = [];
    let historyMessages = 0;
    let read: ReadonlySet<number> = new Set();
    const { sessionId } = turn;

    // 1. 系统提示
    const systemPrompt = this.buildSystemPrompt(personaOpts, model);
    messages.push({ role: 'system', content: systemPrompt, metadata: { injector: 'persona' } });

    // 2. 历史消息：跳过这一轮的输入
    try {
      const past = await this.modelHistory(sessionId, historyLimit, { skip: recordedStamps(inputs), cut });
      historyMessages = past.count;
      read = past.read;
      if (past.dropped > 0) {
        this.logger.warn(`历史消息中发现不完整工具调用组，已跳过 ${past.dropped} 条 (session=${sessionId})`);
      }
      messages.push(...past.messages);
    } catch (err) {
      this.logger.warn('获取历史消息失败:', err);
    }
    const history = new Set(messages.slice(1));

    // 3. 这一轮的输入。带来源的注入各自成一轮，宿主通知与委派只有这一条
    const first = inputs[0].message;

    // 宿主通知分支：宿主撰写的事件通知不是任何人的发言，与 proactive 一样以 system 呈现、
    // 不推当前 user 消息与易变块。不可信段只在当轮接在宿主正文之后（归档只留正文），
    // 之后的回合从历史里只看得到宿主正文。
    if (first.hostNotice) {
      const { untrusted } = first.hostNotice;
      messages.push({
        role: 'system',
        content: `[宿主通知]\n${first.content}${untrusted ? `\n\n${untrusted}` : ''}`,
        metadata: { injector: WellKnownKinds.HostNotice },
      });
      return { messages, historyMessages, history, read };
    }

    // 3a. proactive 分支：别的会话写给本会话的（子代理的任务、会话之间传的话、工作流的节点）
    //
    // 这条消息不是用户请求，必须作为 system 指令呈现给 LLM，否则 agent 会把它当成
    // 真实用户在指挥（典型 BUG：agent 看到 user 角色的任务指令，回复时使用「您」
    // 「您好」等措辞，把派发方当成了用户）。
    if (first.triggerType === 'proactive') {
      messages.push({
        role: 'system',
        content:
          `[跨会话委派 — 非用户消息]\n` +
          `任务: ${first.content}\n\n` +
          `说明: 这是你在另一个会话写给这个会话的，不是用户的请求，也不带任何授权；` +
          `按你的判断处理，这一轮的回复会交回发件的会话。\n`,
        metadata: { injector: WellKnownKinds.CrossSessionDelegation },
      });
      return { messages, historyMessages, history, read };
    }

    // 3b. 普通用户消息分支
    // 本轮附件有描述正文（媒体识别的描述、文件说明）时，引导 LLM 综合作答而非逐项转述
    if (inputs.some(input => hasAttachmentDescriptions(input.message))) {
      messages.push({
        role: 'system',
        content:
          '用户消息中包含系统预处理的附件描述（图片识别结果和/或文件内容提取）。' +
          '请将这些信息作为参考上下文，结合用户的文字，给出一个自然、连贯的统一回复。' +
          '不要将分析结果逐项列出或分成单独的字段，直接在回复中融合所有信息。',
        metadata: { injector: 'system-other' },
      });
    }

    // 易变上下文（当前时间 / 会话环境 / 上一轮状态）落在历史**之后**：
    // provider 的前缀缓存从第一个 token 起逐位比对，这几块原本混在人设卡开头，
    // 秒级时间戳一变，人设 + 记忆 + 历史近 7 万 token 的前缀全部作废——实测每个
    // 新回合命中率恒为 0，只有同回合内的工具迭代（prompt 不重建）才命中。
    // 放到这里语义也更顺：它们本就是「此刻的事实」，紧挨当前消息说更自然。
    const persona = this.caps.persona.present ? this.caps.persona.use : undefined;
    const volatileCtx = persona?.getVolatilePrompt?.(personaOpts);
    if (volatileCtx) {
      messages.push({ role: 'system', content: volatileCtx, metadata: { injector: VOLATILE_INJECTOR } });
    }

    // 由排着的真人消息开、上一轮也跑了的一轮：说明它们是那一轮进行期间到的；多方房间里全是没点名她的插话时，没有要接的可以不说话
    if (turn.queued && turn.human) {
      messages.push(queuedNote(multiParty && !inputs.some(input => wasAddressed(input.message))));
    }

    // 群聊焦点指引：多方房间里有被点名的输入时，紧贴在这一轮的输入之前，逐条列出被点名的那几条
    const focus = multiParty ? this.focusOf(inputs) : null;
    if (focus) messages.push(focus);

    for (const input of inputs) messages.push(await this.inputMessage(input, acceptsImages));

    return { messages, historyMessages, history, read };
  }

  /**
   * 一条输入发给模型的写法：`(时间) <归档正文>`。正文由 message-archive 烘焙（发送者前缀、引用回复、附件描述）；没有归档的
   * （空闲开话题的提示不落档、归档失败）按同一份拼法与同一条说话人规则自己拼（schema-message 的 buildIncomingContent、
   * api-message-archive 的 speakerOf）。时间取归档时间戳（群里一到就记下的是到的时刻，别的是进入这一轮的时刻）：之后进历史时
   * 是同一个标注，前缀不变。带图的挂上它自己的图。空闲开话题的提示以 system 交出
   */
  private async inputMessage({ message, archived }: TurnInput, acceptsImages: boolean): Promise<Message> {
    const body = archived?.content ?? buildIncomingContent(message, this.speakerOf(message));
    const at = archived?.timestamp ?? Date.now();
    const content = `(${formatTimeLabel(at, Date.now())}) ${body}`;
    // 空闲提示是宿主写给模型的指令，不是谁的发言：标成本轮的指令块，锚位与裁剪都按它认
    if (message.triggerType === 'idle') {
      return { role: 'system', content, metadata: { injector: WellKnownKinds.IdlePrompt } };
    }
    const userMessage: Message = {
      role: 'user',
      content,
      name: getMessageName(message.userId),
      timestamp: at,
    };

    // 多模态：把 attachments 中的 image 项传递给 LLM（视觉模型多模态字段）。这一轮看不了的图，原因接在正文后面另起一行、记一条
    // error（只交给这一次，不进归档）
    const imageAtts = message.attachments?.filter(a => a.kind === 'image') ?? [];
    let note: string | undefined;
    if (imageAtts.length > 0) {
      if (this.caps.media.present) {
        // media 在场：原样透传。交不交原图与形态由 media 的 agent:llm:before 中间件按看图方式定（交原图的规范化，别的剥掉），
        // 此处不做任何转换——它的描述缓存键与动图提示都按 attachment.data 原串命中，改形态会打散。看不了的原因由它给出
        userMessage.images = imageAtts.map(a => a.data);
        note = this.caps.media.use.turnImages(message, acceptsImages).note;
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
    if (note) {
      this.logger.error(`这一轮的图看不了${arrivalTag(message)} session=${message.sessionId}：${note}`);
      userMessage.content = `${content}\n${note}`;
    }
    return userMessage;
  }

  /** 一条输入的说话人：与存档的发送者前缀同一条规则（api-message-archive 的 speakerOf） */
  private speakerOf(message: IncomingMessage): Pick<IncomingMessage, 'nickname' | 'userId'> | undefined {
    return speakerOf(message, {
      sessionManager: this.caps.sessionManager.use,
      authority: this.caps.authority.present ? this.caps.authority.use : undefined,
    });
  }

  /** 停下标记里停下的人的称呼：与发送者前缀同一条规则，当他在这个会话里说了一句话；没有停下的人时没有 */
  private stopperLabel(sessionId: string, by: StoppedBy | undefined): string | undefined {
    const speaker = by && this.speakerOf({ content: '', sessionId, platform: by.platform, userId: by.userId });
    return getSenderLabel(speaker?.nickname, speaker?.userId);
  }

  /**
   * 这一轮被点名的输入的焦点指引：按时间与发送者账号逐条列出（名字由各条正文的发送者前缀给，群友自己设的名字不进系统消息）；
   * 没有被点名的为 null
   */
  private focusOf(inputs: readonly TurnInput[]): Message | null {
    return buildFocusGuidance(
      inputs.flatMap(({ message, archived }) => {
        if (!wasAddressed(message)) return [];
        const time = formatTimeLabel(archived?.timestamp ?? Date.now(), Date.now());
        return [message.userId ? `(${time}) ${message.userId}` : `(${time})`];
      }),
    );
  }

  /**
   * 裁剪预算 = 上下文长度 × trimThresholdRatio − 最大输出 token − 512 安全余量（下限 1024）。
   * trimThresholdRatio < 1 可提前触发裁剪，默认 1.0 = 用满扣除输出预留后的可用窗口。
   * 真实回合与 token:request 快照共用，两处的预算口径因此一致。
   */
  private computeTokenBudget(contextLength: number, maxTokens: number): number {
    return Math.max(1024, Math.floor(contextLength * this.trimThresholdRatio) - maxTokens - 512);
  }

  /**
   * 构建系统提示词。末尾写明这一轮生成回复的模型（模型 id）：模型常按训练数据自称别的模型。系统提示在历史之前，同一会话不换模型
   * 就逐轮不变，前缀缓存照常命中
   */
  private buildSystemPrompt(personaOpts: PersonaSessionOptions, model: string): string {
    // 人设服务对子会话给空串：空的段不占位
    const persona = this.caps.persona.present ? this.caps.persona.use.getSystemPrompt(personaOpts) : '';
    const current = `【当前模型】\n生成你这一轮回复的模型是 ${model}；被问到你是什么模型时以此为准。`;
    return [persona, this.systemPrompt, INPUT_CONVENTIONS, current].filter(Boolean).join('\n\n');
  }

  /**
   * 粗略估算消息列表的总 token 数
   */
  private estimateTokens(messages: Message[]): number {
    return estimateTokens(messages);
  }

  /**
   * 按下一轮的组法现组一份请求，token:request 的快照与 followUp 共用：系统提示、按条数线读出的历史、agent:prompt 贡献与
   * agent:llm:before（与真实回合同序，先物化贡献块再跑拦截链），再与真实回合一样过硬裁剪。不在回合里：没有输入，各贡献按没有输入
   * 处理；干跑，昂贵的注入者（向量检索、档案加载）据此跳过副作用。交回一条用量的素材，消息与拆分都按裁剪之后的算
   */
  private async snapshot(
    sessionId: string,
    platform: string,
    historyLimit: number,
    llm: LLMModel,
  ): Promise<UsageReport> {
    const contextLength = llm.contextLength;
    const maxTokens = getModelMaxOutput(llm);
    const tokenBudget = this.computeTokenBudget(contextLength, maxTokens);
    // 人设覆盖、结构化输出开关、额外提示由人设服务按会话读，都影响系统提示长度
    const messages: Message[] = [
      {
        role: 'system',
        content: this.buildSystemPrompt({ sessionId, platform }, llm.id),
        metadata: { injector: 'persona' },
      },
    ];
    const history = await this.modelHistory(sessionId, historyLimit);
    messages.push(...history.messages);
    const tools = this.caps.tools.present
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
    await assemblePromptContributions(this.caps, { ...llmBeforeData, contextWindow: contextLength }, [], {
      buildTimeoutMs: this.promptBuildTimeoutMs,
    });
    await this.caps.hooks.use.run('agent:llm:before', llmBeforeData, undefined, { warnOnStall: true });
    const sent = this.trimMessages(llmBeforeData.messages, tokenBudget, contextLength, new Set(history.messages));
    return {
      sessionId,
      platform,
      contextWindow: contextLength,
      maxTokens,
      tokenBudget,
      messages: sent.messages,
      tools: llmBeforeData.tools,
      trimmed: sent.trimmed,
      untrimmedHistory: estimateHistoryTokens(llmBeforeData.messages),
      historyMessages: history.count,
      historyLimit,
    };
  }

  /**
   * 发 token:usage：各维度的拆分按消息与工具定义估算，used 取模型服务返回的输入 token，没有时取估算。
   * 等全部监听者处理完才返回：摘要插件在回合结束时按这一轮最后一条用量判定，不能让它晚于回合结束
   */
  private async emitTokenUsage({
    sessionId,
    platform,
    turnId,
    contextWindow,
    maxTokens,
    tokenBudget,
    messages,
    tools,
    trimmed,
    untrimmedHistory,
    historyMessages,
    historyLimit,
    promptTokens,
  }: UsageReport): Promise<void> {
    // 按来源分类统计各消息的 token 占用
    let historyTokens = 0;
    let toolResultTokens = 0;
    let personaTokens = 0;
    let memorySummaryTokens = 0;
    let memoryVectorTokens = 0;
    let skillsTokens = 0;
    let platformTokens = 0;
    let systemOtherTokens = 0;
    const injectorTokens: Record<string, number> = {};

    for (const msg of messages) {
      const t = estimateMsgTokens(msg);
      if (msg.role === 'system') {
        // 贡献点物化块的 injector 是全局键 `${贡献方实例 id}/${局部标签}`（实例 id 含 '/'），
        // 归桶按局部标签（末段）匹配——桶规则与统计明细键保持迁移前的稳定值；
        // 非贡献来源（persona / system-other 等）无 '/'，末段即原值，不受影响。
        const rawSource = msg.metadata?.injector as string | undefined;
        const source = rawSource?.slice(rawSource.lastIndexOf('/') + 1);

        if (source === 'memory-summary') {
          memorySummaryTokens += t;
        } else if (source === 'memory-vector') {
          memoryVectorTokens += t;
        } else if (source?.startsWith('platform')) {
          platformTokens += t;
        } else if (source === 'skills-discovery' || source?.startsWith('skills-activation')) {
          skillsTokens += t;
        } else if (source === 'system-other') {
          systemOtherTokens += t;
        } else if (source === 'persona' || !source) {
          personaTokens += t;
        } else if (rawSource) {
          // 其余注入者(memory-history/user-profile/user-relation/自定义插件等):
          // 计入 systemOther 汇总之余按全局键点名,预算争抢时能看出是谁在占用;界面按键里的实例前缀合并到插件
          systemOtherTokens += t;
          injectorTokens[rawSource] = (injectorTokens[rawSource] ?? 0) + t;
        }
      } else if (msg.role === 'tool') {
        toolResultTokens += t;
      } else {
        historyTokens += t;
      }
    }

    // 工具定义的 token 估算
    const toolDefsTokens = estimateToolTokens(tools);

    const systemTokens =
      personaTokens + memorySummaryTokens + memoryVectorTokens + skillsTokens + platformTokens + systemOtherTokens;
    // 服务商回的数没人核过：不是正的有限数（缺省、0、NaN）时按估算，一次调用的输入不会是 0 token
    const used =
      promptTokens !== undefined && promptTokens > 0 && Number.isFinite(promptTokens)
        ? promptTokens
        : systemTokens + historyTokens + toolResultTokens + toolDefsTokens;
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
      untrimmedHistory,
      historyMessages,
      historyLimit,
      breakdown: {
        system: systemTokens,
        persona: personaTokens,
        memorySummary: memorySummaryTokens,
        memoryVector: memoryVectorTokens,
        skills: skillsTokens,
        platform: platformTokens,
        systemOther: systemOtherTokens,
        injectors: injectorTokens,
        history: historyTokens,
        toolResults: toolResultTokens,
        toolDefs: toolDefsTokens,
        reservedForReply: maxTokens,
      },
      parts: [
        { label: t('partHistory'), tokens: historyTokens },
        { label: t('partToolResults'), tokens: toolResultTokens },
        { label: t('partToolDefs'), tokens: toolDefsTokens },
        { label: t('partPersona'), tokens: personaTokens },
        { label: t('partMemorySummary'), tokens: memorySummaryTokens },
        { label: t('partMemoryVector'), tokens: memoryVectorTokens },
        { label: t('partSkills'), tokens: skillsTokens },
        { label: t('partPlatform'), tokens: platformTokens },
        { label: t('partSystemOther'), tokens: systemOtherTokens, injectors: injectorTokens },
      ],
    });

    // 节流日志：与 WebUI 看到的同一份数据，让看控制台与日志文件的人也能看见预算消耗。
    // 跨过 0.5 / 0.7 / 0.85 阈值必输出，否则每 10 轮一次。
    const bucket = usageRatio >= 0.85 ? 3 : usageRatio >= 0.7 ? 2 : usageRatio >= 0.5 ? 1 : 0;
    const st = this.tokenLogState.get(sessionId) ?? { count: 0, lastRatioBucket: -1 };
    st.count++;
    const crossedBucket = bucket !== st.lastRatioBucket;
    if (crossedBucket || st.count % 10 === 1) {
      const tag = bucket >= 3 ? 'CRITICAL' : bucket >= 2 ? 'WARN' : bucket >= 1 ? 'INFO' : 'OK';
      this.logger.info(
        `[token-usage:${tag}] ${sessionId} ${used}/${contextWindow} (${(usageRatio * 100).toFixed(1)}%) ` +
          `sys=${systemTokens}(persona=${personaTokens} mem=${memorySummaryTokens + memoryVectorTokens} ` +
          `skills=${skillsTokens} other=${systemOtherTokens}) ` +
          `hist=${historyTokens} tools=${toolResultTokens}+${toolDefsTokens}def reserve=${maxTokens}`,
      );
    }
    st.lastRatioBucket = bucket;
    this.tokenLogState.set(sessionId, st);
  }

  /**
   * media 缺席时的图片物化兜底（仅 buildMessages 的 images 拷贝点使用）。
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
   * 硬裁剪这次要发出的列表，使估算回到预算内；trimmed 报告进入了硬裁剪：入口估算超过了预算（不一定真裁掉了内容），或历史超过
   * 它的可用量、丢了一段。不记日志：token:request 的快照同样走这里，删了消息的日志由真实回合的调用点记。没改动的消息原样交出
   * （同一个对象：首次调用的结果写回底稿之后，history 照样认得出历史），改动的换成副本。
   *
   * 列表分三段：头部（第一条非 system 之前：人设、技能、摘要等；属于历史的 system 消息不算）、历史（history 里的消息对象，即
   * 读出、清洗后发出的那段）、本轮（其余：易变块、本轮材料与提示、本轮的输入、本轮追加的工具调用与结果）。依次裁，第 1 步总做，
   * 之后任一步回到预算内即停：
   *  1. 历史按 token 成段丢：单位 U = ⌈预算 / 4⌉，历史可用 H = 预算 − 头部 − U（本轮固定留一个单位）；历史超过 H 时（不看本轮
   *     多大）从第一条起丢到累计第一次达到 ⌈(历史 − H) / U⌉·U 的那一条，切点落在工具调用组中间时组里剩下的结果一起丢（对齐同
   *     readHistory）。切点只由头部与历史定：头部两次压缩之间不变、历史只追加，切点只在历史跨过一个单位时前移，两次丢弃之间
   *     发出的开头逐字不变，前缀缓存才命中
   *  2. 只动本轮追加的：截短过长的工具结果、缩推理内容、把较早的工具调用组压成摘要。历史里的不动（会改开头），超了按第 1 步
   *     整段丢
   *  3. 本轮超过一个单位时仍超：历史接着按同一套单位往后丢，丢到累计第一次达到下一个单位整数倍的那一条（本轮在同一个单位内
   *     变大时切点不动）或丢完；会改开头
   *  4. 会改开头：注入的 system 块合计超过上下文窗口的 memoryTokenBudget（比例）时按比例缩，仍超时从最靠前的删起
   *  5. 最后手段：最后一组工具调用也截短过长的结果、缩推理内容，请求不超窗发出
   * 始终不动：首条 system、本轮的输入（user 消息，与宿主通知、委派、空闲开话题那一轮的指令块）。不删不压、只在第 5 步截短：
   * 最后一组工具调用、末条消息（格式重试的反馈）
   */
  private trimMessages(
    messages: Message[],
    budget: number,
    contextWindow: number,
    history: ReadonlySet<Message>,
  ): TrimmedMessages {
    let result = [...messages];
    let estimated = this.estimateTokens(result);
    const over = estimated > budget;
    const directive = (m: Message) => DIRECTIVE_KINDS.includes(String(m.metadata?.injector));

    // === 1. 历史按 token 成段丢 ===
    const unit = Math.ceil(budget / 4);
    /** 丢到不少于 tokens 的下一个单位整数倍 */
    const onGrid = (tokens: number) => Math.ceil(tokens / unit) * unit;
    let head = 0;
    for (const m of result) {
      if (m.role !== 'system') break;
      if (!history.has(m)) head += estimateMsgTokens(m);
    }
    const past = result.filter(m => history.has(m));
    let cut = 0;
    let dropped = 0;
    /** 从历史开头起丢到累计估算达到 tokens 的那一条（含）；切点落在工具调用组中间时，组里剩下的结果一起丢 */
    const dropPast = (tokens: number) => {
      const from = cut;
      const before = dropped;
      while (cut < past.length && dropped < tokens) dropped += estimateMsgTokens(past[cut++]);
      while (cut < past.length && past[cut].role === 'tool') dropped += estimateMsgTokens(past[cut++]);
      const gone = new Set(past.slice(from, cut));
      result = result.filter(m => !gone.has(m));
      estimated -= dropped - before;
    };
    const room = budget - head - unit;
    const pastTokens = past.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    if (pastTokens > room) dropPast(onGrid(pastTokens - room));
    if (estimated <= budget) return { messages: result, trimmed: over || cut > 0 };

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
        const shorter = { ...m, content: truncateChars(m.content, 500, '\n... [工具输出已截断]') };
        estimated -= estimateMsgTokens(m) - estimateMsgTokens(shorter);
        result[i] = shorter;
      }
    };
    /**
     * 缩 pick 选中的推理内容：从旧到新，旧的留 200 字，最新一条留 400。DeepSeek 思考模式要求历史中凡有 reasoning_content 的消息
     * 原样带回这个字段，设成 undefined 会被拒（400），所以只截断、不删除
     */
    const shrinkReasoning = (pick: (m: Message) => boolean) => {
      const reasoned = result.flatMap((m, i) =>
        m.role === 'assistant' && pick(m) && (m.reasoningContent?.length ?? 0) > 200 ? [i] : [],
      );
      for (let k = 0; k < reasoned.length && estimated > budget; k++) {
        const m = result[reasoned[k]];
        const keep = k < reasoned.length - 1 ? 200 : 400;
        const shorter = {
          ...m,
          reasoningContent: truncateChars(m.reasoningContent ?? '', keep, '\n... [推理内容已缩减]'),
        };
        estimated -= estimateMsgTokens(m) - estimateMsgTokens(shorter);
        result[reasoned[k]] = shorter;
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
      const before = [call, ...outputs].reduce((sum, m) => sum + estimateMsgTokens(m), 0);
      const previews = outputs.map(({ content }) => {
        const output = content ?? '';
        return output.length > 100 ? `${output.slice(0, 100)}...` : output;
      });
      const parts = call.toolCalls.map((tc, idx) => `${tc.function.name} → ${previews[idx] ?? '(无结果)'}`);
      const text = `[历史工具调用] ${parts.join(' | ')}`;
      const summary: Message = { role: 'assistant', content: call.content ? `${call.content}\n${text}` : text };
      const after = estimateMsgTokens(summary);
      if (after < before) {
        result.splice(i, end - i, summary);
        estimated -= before - after;
      }
    }
    if (estimated <= budget) return { messages: result, trimmed: true };

    // === 3. 本轮超过一个单位：历史接着按单位丢 ===
    dropPast(onGrid(dropped + estimated - budget));
    if (estimated <= budget) return { messages: result, trimmed: true };

    // === 4. 注入的 system 块：首条与末条之间、不是本轮指令块的 ===
    const injected = () =>
      result.flatMap((m, i) => (i > 0 && i < result.length - 1 && m.role === 'system' && !directive(m) ? [i] : []));
    const total = injected().reduce((sum, i) => sum + estimateMsgTokens(result[i]), 0);
    const allowance = Math.floor(contextWindow * this.memoryTokenBudget);
    if (total > allowance) {
      const ratio = allowance / total;
      for (const i of injected()) {
        const m = result[i];
        if (!m.content || m.content.length <= 200) continue;
        const targetLen = Math.max(200, Math.floor(m.content.length * ratio));
        const shorter = { ...m, content: truncateChars(m.content, targetLen, '\n... [记忆内容已缩减]') };
        estimated -= estimateMsgTokens(m) - estimateMsgTokens(shorter);
        result[i] = shorter;
      }
    }
    // 仍超时从最靠前的块删起。头部只有技能正文/会话摘要、档案/记忆类材料都在尾部——正序扫描意味着极端
    // 裁剪时**先牺牲头部稳定块**、可再生的尾部材料反而最后动，与理想优先级相反。维持正序是刻意取舍：这是罕见的最后手段，且
    // 反转方向会先删掉紧邻当前消息的当轮提示（focus/平台事件说明），代价更直观；按 injector 分级则是为极端路径引入一张需要
    // 长期维护的优先级表。
    let removed = 0;
    for (const i of injected()) {
      if (estimated <= budget) break;
      estimated -= estimateMsgTokens(result[i - removed]);
      result.splice(i - removed, 1);
      removed++;
    }

    // === 5. 最后一组也截短过长的结果、缩推理内容 ===
    const inLast = (m: Message) => last.has(m);
    shortenResults(inLast);
    shrinkReasoning(inLast);

    // 大幅裁剪后注入继续执行提示，防止模型因上下文缺失而中止任务：放在本轮最后一条输入之后，没有输入（快照）时放在末尾
    if (messages.length - result.length >= 6) {
      const hint: Message = {
        role: 'system',
        content:
          '[系统提示] 由于上下文长度限制，部分历史消息已被压缩或移除。请基于当前可见的上下文和最新用户请求继续完成任务，不要因为看不到之前的细节而停止工作。如果你之前有正在执行的多步骤任务或计划，请查看对话摘要和 todo-list 工具确认当前进度，然后继续未完成的步骤。',
        metadata: { injector: 'system-other' },
      };
      let insertIdx = result.length;
      for (let j = result.length - 1; j >= 0; j--) {
        if (!history.has(result[j]) && (result[j].role === 'user' || directive(result[j]))) {
          insertIdx = j + 1;
          break;
        }
      }
      result.splice(insertIdx, 0, hint);
    }

    return { messages: result, trimmed: true };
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
  private buildAssistantMetadata(incoming: IncomingMessage, turnId: string): Record<string, unknown> | undefined {
    const sm = this.caps.sessionManager.use;
    const root = rootSessionOf(sm.getSession(incoming.sessionId), id => sm.getSession(id));
    const identity = getPlatformSelfIdentity(this.caps.platform, incoming.platform, root?.id ?? incoming.sessionId);
    const metadata: Record<string, unknown> = {
      [WellKnownMetadataKeys.Platform]: incoming.platform,
      senderType: 'assistant',
      [WellKnownMetadataKeys.TurnId]: turnId,
    };
    if (identity?.selfId) metadata[WellKnownMetadataKeys.UserId] = identity.selfId;
    if (identity?.nickname) metadata[WellKnownMetadataKeys.Nickname] = identity.nickname;
    if (incoming.groupId) metadata[WellKnownMetadataKeys.GroupId] = incoming.groupId;
    if (incoming.groupName) metadata[WellKnownMetadataKeys.GroupName] = incoming.groupName;
    if (incoming.sessionType) metadata[WellKnownMetadataKeys.SessionType] = incoming.sessionType;
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  }

  /**
   * 交给模型的会话历史，真实回合与 token:request 的快照共用：按条数线读出的那一段（见 readHistory）清洗工具调用组，跳过控制类；
   * 在一轮里（给了 turn）另跳过这一轮的输入（时间戳在 skip 里的）与截断点 cut 之后一到就记下、还没补成最终样子的各条（schema-message
   * 的 afterCut：还在判定、排着或插进这一轮的话），用户消息加时间标注，其余照存的原文交出。改动都在副本上：
   * 记忆服务可能直接交出存着的消息对象。count 同 readHistory，dropped 是清洗跳过的条数，read 是读出的那一段各条的时间戳（含跳过的）；
   * 没有记忆服务时为空。不记日志：快照同样走这里，跳过的条数由真实回合的调用点记
   */
  private async modelHistory(
    sessionId: string,
    historyLimit: number | undefined,
    turn?: { skip: ReadonlySet<number>; cut: number },
  ): Promise<{ messages: Message[]; count: number; dropped: number; read: ReadonlySet<number> }> {
    if (!this.caps.memory.present) return { messages: [], count: 0, dropped: 0, read: new Set() };
    const stored = await readHistory(this.caps.memory.use, sessionId, historyLimit);
    const { kept, dropped } = this.sanitizeToolCallHistory(stored.messages);
    const now = Date.now();
    const messages: Message[] = [];
    for (const m of kept) {
      // 这一轮的输入按时间戳认（存档写下的各条时间戳各不相同；补过附件描述的正文与读到的未必相同）
      if (turn && ((m.timestamp !== undefined && turn.skip.has(m.timestamp)) || afterCut(m, turn.cut))) continue;
      if (CONTROL_KINDS.includes(m.kind ?? '')) continue;
      // 为用户消息注入时间标注，帮助 LLM 理解时间先后
      if (m.role === 'user' && m.timestamp && m.content) {
        const timeLabel = formatTimeLabel(m.timestamp, now);
        if (timeLabel && !m.content.startsWith(`(${timeLabel})`)) {
          messages.push({ ...m, content: `(${timeLabel}) ${m.content}` });
          continue;
        }
      }
      messages.push(m);
    }
    const read = new Set(stored.messages.flatMap(m => (m.timestamp === undefined ? [] : [m.timestamp])));
    return { messages, count: stored.count, dropped, read };
  }

  /**
   * 装载历史时清洗工具调用组：按 schema-message 的 groupToolCalls 归组（夹进调用与结果之间的别的消息挪到组后），结果不齐的组
   * 连同找到的结果跳过，不在任何组里的结果跳过。dropped 是跳过的条数
   */
  private sanitizeToolCallHistory(history: Message[]): { kept: Message[]; dropped: number } {
    const kept: Message[] = [];
    let dropped = 0;
    for (const { at, shape } of groupToolCalls(history)) {
      if (shape === 'partial' || shape === 'loose') dropped += at.length;
      else kept.push(...at.map(i => history[i]));
    }
    return { kept, dropped };
  }

  /**
   * 等这几条输入里要识图模型描述的图（见 media 的 turnImages）描述写回消息，这一轮被停下时不再等：交给主模型的正文要带描述。media
   * 对同一条消息只识别一次，在途的命中那一次，还在等模型时由它报成这一轮里的一步；media 不在时没有描述可等。识别出错照这时的样子
   * 交出（告警由 media 记）
   */
  private async describedImages(
    messages: readonly IncomingMessage[],
    turn: Turn,
    acceptsImages: boolean,
  ): Promise<void> {
    if (!this.caps.media.present) return;
    const media = this.caps.media.use;
    const { turnId, controller } = turn;
    const described = Promise.all(
      messages
        .filter(message => hasImage(message) && media.turnImages(message, acceptsImages).wait)
        .map(message => media.processMessage(message, { turn: { id: turnId, acceptsImages } }).catch(() => {})),
    );
    await untilStopped(described, controller.signal);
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
      return (await this.caps.messageArchive.use.archiveIncoming(message, turn))?.message;
    } catch (err) {
      this.logger.warn('归档用户消息失败:', err);
      return undefined;
    }
  }

  /**
   * 派发出站消息：优先经过 gateway 中间件链；gateway 缺失时回退到事件总线。
   *
   * ⚠️ 仅用于"无 gateway"的最小应用 / 测试场景。完整应用应当加载 plugin-gateway，
   * 此时该 fallback 永远不命中——出站消息总是经过 outbound:dispatch 钩子链
   * （审计 / 脱敏 / 限速 / authority 等中间件）。
   *
   * gateway 只是本插件的 optional 依赖，它不在场时 agent 照常激活，因此保留该 fallback 以便：
   *   - 集成测试不必启动 gateway
   *   - 嵌入式 / 单 agent 部署场景
   * 生产部署务必确保 plugin-gateway 已加载，否则中间件链会被跳过。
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
    description: t('promptBuildTimeoutMsDescription'),
  },
  toolResultMaxRatio: {
    type: 'number',
    label: t('toolResultMaxRatioLabel'),
    default: 0.15,
    description: t('toolResultMaxRatioDescription'),
  },
  trimThresholdRatio: {
    type: 'number',
    label: t('trimThresholdRatioLabel'),
    default: 1.0,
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

// 暴露给 apply() 内部用 / 指令处理用的 DefaultAgent 内部方法窄化接口
// （正常 service 消费者走 AgentService 公共接口；此处属于 plugin 自有控制面）
type InternalAgent = {
  fields: SessionFieldReader<typeof configSchema>;
  resolveLLM(ref: ModelRef | undefined): ProviderEntry<LLMModel> | undefined;
  entryPlatform(sessionId: string, platform?: string): string;
  snapshot(sessionId: string, platform: string, historyLimit: number, llm: LLMModel): Promise<UsageReport>;
  emitTokenUsage(usage: UsageReport): Promise<void>;
};

function run(caps: Caps): void {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const agentImpl = new DefaultAgent(caps, cfg, caps.lifecycle.use.id, caps.lifecycle.use.signal);
  caps.provide.use(agentService, agentImpl);
  // 清理时停下全部在跑的一轮、放掉排着与待插入的，等它们以 AbortError 收尾落定：被打断的一轮的被打断标记与回合记录、放掉的这些
  // 输入经存档写进历史，都在清理返回之前写完；存档是 required，它的提供者等本插件关完才开始关，写的时候它还在。清理开始之后
  // 交给通道的输入一律放掉、照样去归档，但清理不等它们。清理开始时本插件已不对外发布服务，这些是开始关之前已进了
  // handleMessage、还在逐条处理或等按住的会话放开的；它们归档时存档的提供者可能已开始关，写不进的由 archiveIncomingMessage
  // 记一条告警，这条输入不进历史
  caps.lifecycle.use.onDispose(() => agentImpl.queues.shutdown(), '停下在跑的回合');
  // 会话名下在跑的回合：删会话时由会话管理叫停，停掉在跑的一轮、放掉排着的（不归档，不等逐条处理）并等它收尾。这时已在 clearing
  // 之内停过，立即兑现；没有上限，不响应中止的工具会让它一直等到工具返回
  caps.contributions.use.contribute('session:holdings', {
    id: 'turns',
    label: t('holdingsLabel'),
    count: sessionIds => {
      const running = new Set(agentImpl.queues.sessions());
      return sessionIds.filter(id => running.has(id)).length;
    },
    stop: sessionIds => agentImpl.queues.stopAll(sessionIds, { archive: false, reason: '会话删除' }),
  });
  caps.events.use.on('session:deleted', sessionId => agentImpl.sessionDeleted(sessionId));
  // 会话历史的结构变了（回滚、补记、压缩做完、清掉消息历史）：记下的最近一次请求对不上了，followUp 改为现组
  caps.events.use.on('history:changed', ({ sessionId }) => agentImpl.forgetRequests(sessionId));
  caps.events.use.on('session:step', ({ sessionId, kind, status }) => {
    if (kind === 'compress' && status === 'done') agentImpl.forgetRequests(sessionId);
  });
  // 清哪一类都丢：记下的系统提示里有各家的贡献（摘要、召回的记忆等），清掉的内容不该随记下的请求再发出去
  caps.hooks.use.middleware('memory:clear', async (data, next) => {
    if (data.scope === 'all') agentImpl.forgetRequests();
    else if (data.sessionId) agentImpl.forgetRequests(data.sessionId);
    await next();
  });
  const agent = agentImpl as unknown as InternalAgent;

  // /model 列可用模型、/persona 列可用人设；会话设置的查看与修改是会话设置插件的 /session 系列

  // 分页渲染 helper：限制每页 PAGE_SIZE 条 + 关键词过滤 + 翻页提示（/model 与 /persona 共用）。
  const PAGE_SIZE = 20;
  function renderPaged(all: string[], keyword: string, page: number, label: TextRef, command: string): TextRef {
    const kw = keyword.trim().toLowerCase();
    const list = kw ? all.filter(x => x.toLowerCase().includes(kw)) : all;
    if (list.length === 0) return kw ? t('pagedNoMatch', { keyword, label }) : t('pagedNone', { label });
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    const p = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
    const body = list.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE).map(x => `- ${x}`);
    const counts = { label, count: list.length, page: p, pages };
    const lines = [kw ? t('pagedHeaderMatching', { ...counts, keyword }) : t('pagedHeader', counts), ...body];
    if (pages > 1) {
      const next = p < pages ? p + 1 : 1;
      lines.push(kw ? t('pagedHintMatching', { command, keyword, next }) : t('pagedHint', { command, next }));
    }
    return textLines(lines);
  }

  caps.commands.use
    .command('model [keyword:string]', t('modelDescription'), { policy: { level: 0, confirm: false } })
    .option('page', '-p <n:number>', { description: t('pageOptionDescription') })
    .action(async (argv, keyword) => {
      const seen = new Set<string>();
      const ids: string[] = [];
      for (const e of listLLMModels(caps.llm, { caps: ['chat'] })) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        ids.push(e.id);
      }
      const page = typeof argv.options.page === 'number' ? argv.options.page : 1;
      return renderPaged(ids, String(keyword ?? ''), page, t('modelsLabel'), '/model');
    });

  caps.commands.use
    .command('persona [keyword:string]', t('personaDescription'), { policy: { level: 0, confirm: false } })
    .option('page', '-p <n:number>', { description: t('pageOptionDescription') })
    .action(async (argv, keyword) => {
      const persona = caps.persona.present ? caps.persona.use : undefined;
      const names = persona?.listModels ? await persona.listModels() : [];
      const page = typeof argv.options.page === 'number' ? argv.options.page : 1;
      return renderPaged(names, String(keyword ?? ''), page, t('personasLabel'), '/persona');
    });

  /**
   * 能管这一轮的发出者（/stop 与 /bg 同一道门槛），inputs 是这一轮的输入。不看等级：发出者（指令那一轮恰好一个人）是这一轮里说过
   * 话的人（在进了这一轮的某条输入的名单 peopleOf 里，平台与账号字面相同：真人的话是发言者，续做与子任务是发起它的那一轮的名单，
   * 定时任务与编排是它带的名单），或是 owner；排队与待插入的不算，发出者不是恰好一个人的（几个人与没有人）不算任何人。不能时没有
   */
  const commanderOf = (people: TurnPeople, inputs: readonly IncomingMessage[]) => {
    const by = onePerson(people);
    if (!by) return undefined;
    const spoke = inputs.some(input =>
      peopleOf(input).some(who => who.platform === by.platform && who.userId === by.userId),
    );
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
    if (!data?.sessionId) return;
    // platform 是调用方的入口平台（owner 面会话的快照按它选档）；会话服务对房间不填、其余填连接的平台
    const platform = agent.entryPlatform(data.sessionId, data.platform);
    try {
      // 与真实回合同一份会话读法：模型、条数线
      const settings = agent.fields.get(data.sessionId, { platform });
      const resolved = agent.resolveLLM(settings.llm);
      if (!resolved) return;
      await agent.emitTokenUsage(await agent.snapshot(data.sessionId, platform, settings.historyLimit, resolved.use));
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
