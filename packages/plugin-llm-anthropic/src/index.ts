import { events } from '@aalis/api-events';
import {
  acceptToolId,
  ChatFailureWithUsage,
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  DeniedError,
  fetchImageAsDataUrl,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  imageCount,
  incompleteStream,
  isCount,
  isNonBlank,
  isResponseIndex,
  isResponseObject,
  keepTrying,
  LLMCapabilities,
  type LLMCapability,
  type LLMModel,
  llm,
  metered,
  parseModelCapabilities,
  parseModels,
  requestedThinking,
  requestSignal,
  responseErrors,
  retrying,
  statusFailure,
  statusHint,
  type ThinkingLevels,
  TransientError,
  thinkingLevelsOf,
  tokenUsage,
  toolArgumentsObject,
} from '@aalis/api-llm';
import { type Network, network } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, textClauses } from '@aalis/schema-i18n';
import {
  type Message,
  originalFunctionNames,
  prepareLLMMessages,
  type ToolCall,
  WellKnownMetadataKeys,
  wireFunctionName,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import Anthropic, { APIConnectionError, APIError } from '@anthropic-ai/sdk';
import type {
  BetaBase64ImageSource,
  BetaContentBlockParam,
  BetaFallbackBlockParam,
  BetaImageBlockParam,
  BetaIterationsUsage,
  BetaMessageParam,
  BetaOutputConfig,
  BetaRawMessageStreamEvent,
  BetaRedactedThinkingBlockParam,
  BetaRefusalStopDetails,
  BetaStopReason,
  BetaTextBlockParam,
  BetaThinkingBlockParam,
  BetaTool,
  BetaToolUseBlockParam,
  MessageCreateParamsStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { t } from './texts.js';

// ===== 线上的约定 =====

/** 本插件写进 replay 的 format：data 是这次回复按顺序的内容块，Messages API 的写法 */
const REPLAY_FORMAT = 'anthropic-messages';

/** 收缓存断点的块：本插件发的块里，思考、隐去的思考与回退块不收；空的正文也不收，本插件不发 */
const isCacheable = (block: BetaContentBlockParam) =>
  block.type === 'text' || block.type === 'image' || block.type === 'tool_use' || block.type === 'tool_result';

/** 工具名的上限：Anthropic 定义工具的文档写明工具名匹配 `^[a-zA-Z0-9_-]{1,128}$` */
const NAME_LIMIT = 128;

/**
 * Messages API 报的计数换成用量：promptTokens 是未缓存的输入、读缓存与写缓存三项之和，cachedPromptTokens 是读缓存的部分，
 * cacheWritePromptTokens 是写缓存的部分。不是非负有限数的计数当没报
 */
function usageOf(input: unknown, output: unknown, read: unknown, write: unknown, thinking?: unknown) {
  const count = (n: unknown) => (isCount(n) ? n : 0);
  const usage = tokenUsage(isCount(input) ? input + count(read) + count(write) : undefined, output, read, thinking);
  if (usage && isCount(write)) usage.cacheWritePromptTokens = write;
  return usage;
}

/** 存进 replay、原样带回的块 */
type ReplayBlock =
  | BetaTextBlockParam
  | BetaThinkingBlockParam
  | BetaRedactedThinkingBlockParam
  | BetaToolUseBlockParam
  | BetaFallbackBlockParam;

/**
 * 能思考的模型的思考设置：模型自己定想多少，思考给摘要（时间线上思考那一步有字可看）；带回的思考块与产生它时之前的内容
 * （system、tools、之前的消息）对不上时由服务端丢掉、不报错，agent 改写历史（裁剪、压缩）时对不上避不开。要带 THINKING_BETA
 */
const ADAPTIVE_THINKING = {
  type: 'adaptive',
  display: 'summarized',
  block_binding: { prefix_mismatch_behavior: 'drop_block' },
} as const;
const THINKING_BETA = 'thinking-binding-controls-2026-08-01';
/** fallbacks 写 'default'（服务端回退用模型的缺省备用模型）要带的 beta；带着它问，Models API 才报各模型许用的备用模型 */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** 第一条不是 user 时补在最前面的一条：Messages API 要求第一条是 user，历史按条数截断时可能从 assistant 开始 */
const EARLIER_CONTEXT = '[系统提示]\n更早的对话不在上下文里';

/** 流里报这几种错误时可以原样重发：过载、服务端内部错误、处理超时、限速 */
const TRANSIENT_STREAM_ERRORS = new Set(['overloaded_error', 'api_error', 'timeout_error', 'rate_limit_error']);
/** 流里报这几种错误时是明说不给用：密钥不对、欠费、没有权限、没有这个模型（对应 401 至 404 的错误类型） */
const DENIED_STREAM_ERRORS = new Set(['authentication_error', 'billing_error', 'permission_error', 'not_found_error']);
/** 每月花费到顶时 details.error_code 写的：状态码与错误类型同限速（429、rate_limit_error），到下个月才恢复，重发没用 */
const SPEND_LIMIT = 'enforced_spend_limit_reached';

/**
 * 严格工具写不成规定的格式时的结束原因，SDK 的类型里还没有。文档要求丢弃整次应答、不执行里面的工具调用，请求本身没有错、可以原样再发，
 * 所以不翻成契约的结束原因，按失败抛
 */
const SCHEMA_FAILED: string = 'schema_enforcement_failed';

/** 线上的结束原因翻成契约的；没列的（如 pause_turn）记 other */
const FINISH_REASONS: Partial<Record<BetaStopReason, ChatResponse['finishReason']>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

/** 过一会儿可能就好的 API 错误：限速、服务端出错、流里的过载与处理超时；每月花费到顶的不是 */
const isPassing = (err: APIError) =>
  err.errorCode !== SPEND_LIMIT &&
  (err.status === undefined
    ? err.type !== null && TRANSIENT_STREAM_ERRORS.has(err.type)
    : err.status === 429 || err.status >= 500);

const { bodyExcerpt } = responseErrors(truncateChars);

// ===== 配置 =====

const configSchema = defineConfig({
  apiKey: {
    type: 'string',
    label: 'API Key',
    required: true,
    secret: true,
    onInvalid: 'error',
    description: t('apiKeyDescription'),
  },
  baseUrl: {
    type: 'string',
    label: t('baseUrlLabel'),
    default: 'https://api.anthropic.com',
    format: 'base-url',
    onInvalid: 'error',
    description: t('baseUrlDescription'),
  },
  models: {
    type: 'textarea',
    label: t('modelsLabel'),
    default: 'claude-opus-5-5',
    description: t('modelsDescription'),
  },
  modelCapabilities: {
    type: 'textarea',
    label: t('modelCapabilitiesLabel'),
    default: '',
    description: t('modelCapabilitiesDescription'),
  },
  timeout: { type: 'number', label: t('timeoutLabel'), default: 120, description: t('timeoutDescription') },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    default: 32000,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 200000,
    description: t('contextLengthDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'low, medium, high, xhigh, max',
    description: t('thinkingLevelsDescription'),
  },
  thinkingDefault: {
    type: 'string',
    label: t('thinkingDefaultLabel'),
    default: 'medium',
    description: t('thinkingDefaultDescription'),
  },
  thinkingBackground: {
    type: 'string',
    label: t('thinkingBackgroundLabel'),
    default: 'low',
    description: t('thinkingBackgroundDescription'),
  },
  fallbacks: { type: 'boolean', label: t('fallbacksLabel'), default: true, description: t('fallbacksDescription') },
  eagerToolInput: {
    type: 'boolean',
    label: t('eagerToolInputLabel'),
    default: true,
    description: t('eagerToolInputDescription'),
  },
});

type AnthropicConfig = ConfigOf<typeof configSchema>;

// ===== 消息 =====

/** 一段文字写成的文本块；空白的不写（请求里空白的文本块会被拒） */
const textBlocks = (text: string | null | undefined, prefix = ''): BetaTextBlockParam[] =>
  text?.trim() ? [{ type: 'text', text: prefix + text }] : [];

const toolUseOf = (call: ToolCall): BetaToolUseBlockParam => ({
  type: 'tool_use',
  id: call.id,
  name: wireFunctionName(call.function.name, NAME_LIMIT),
  input: toolArgumentsObject(call.function.arguments),
});

/**
 * 工具调用与工具结果的 id 换成 Messages API 收的写法（只含英文字母、数字、下划线与连字符）：别家留下的 id 可能带别的字符
 * （如 functions.get_weather:0），原样发出时整次请求被拒。合法的照旧；不合的按第一次出现的先后换成 call_<序号>，跳过消息里
 * 工具调用与结果已有的 id，同一个原 id 换成同一个。本插件 replay 里的 id 是服务端给的，本就合法。交回的是副本，调用方的消息不改
 */
function renameToolIds(messages: Message[]): Message[] {
  const taken = new Set<string>();
  for (const m of messages) {
    for (const call of m.toolCalls ?? []) taken.add(call.id);
    if (m.toolCallId !== undefined) taken.add(m.toolCallId);
  }
  const renamed = new Map<string, string>();
  let n = 0;
  const idOf = (id: string): string => {
    if (/^[a-zA-Z0-9_-]+$/.test(id)) return id;
    let next = renamed.get(id);
    if (next === undefined) {
      do {
        next = `call_${++n}`;
      } while (taken.has(next));
      renamed.set(id, next);
    }
    return next;
  };
  return messages.map(m => ({
    ...m,
    ...(m.toolCalls && { toolCalls: m.toolCalls.map(call => ({ ...call, id: idOf(call.id) })) }),
    ...(m.toolCallId !== undefined && { toolCallId: idOf(m.toolCallId) }),
  }));
}

/**
 * 设缓存断点的几处，各写成「前几条消息」，断点设在它们最后一个收断点的块上。服务端只在断点处写缓存，之后的请求从它的每处断点往回看 20 块
 * （连它自己）找先前写下的，所以断点设在之后的请求照样有的那一段的末尾。一次请求至多 4 处，这里依次是：
 * - 开头那几条 system（人设、知识）。agent 拼的都带 metadata.injector，历史里的不带：历史开头的平台通知不算在内
 * - 她最近一轮的第一条之前。一轮的第一次请求里它在上一轮的输入那里，上一轮写在自己历史末尾的缓存在它往回几块：上一轮调了很多次
 *   工具，或之后别人又说了很多句时，从历史末尾往回看不到那里。没写明回合的（不是 agent 拼的请求）没有这一处，同第一处
 * - 历史末尾：开头之后第一条带 metadata.injector 的之前。每轮的材料都变，从它起下一轮都对不上；工具循环里这一处不动。没有材料的
 *   没有这一处，同第一处
 * - 最后一条：随对话往后挪，工具循环里下一次请求读得到上一次的全部
 */
function cacheEnds(messages: readonly Message[]): number[] {
  const injected = (m: Message) => m.metadata?.injector !== undefined;
  const turnId = (m?: Message) => m?.metadata?.[WellKnownMetadataKeys.TurnId];
  let head = 0;
  while (messages[head]?.role === 'system' && injected(messages[head]) === injected(messages[0])) head++;
  const latest = turnId(messages.findLast(m => m.role === 'assistant'));
  const asked = latest === undefined ? head : messages.findIndex(m => m.role === 'assistant' && turnId(m) === latest);
  const material = messages.findIndex((m, i) => i >= head && injected(m));
  return [head, asked, Math.max(head, material), messages.length];
}

// ===== 模型能力 =====

const { Chat, ToolCalling, Streaming, Vision, Thinking } = LLMCapabilities;

/** Models API 取不到、单模型能力覆盖里也没写的模型的能力：不按模型名猜 */
const DEFAULT_CAPABILITIES: LLMCapability[] = [Chat, ToolCalling, Streaming, Thinking];

/** Models API 报的一个模型 */
interface ModelReport {
  contextLength?: number;
  maxOutputTokens?: number;
  capabilities?: LLMCapability[];
  /** 有许用的备用模型，请求收 fallbacks */
  fallbacks: boolean;
}

/**
 * Models API 的应答没人核：上下文与输出上限不是正整数的当没报，能力不是对象的当没报，许用的备用模型不是列表的当没有。Messages API 对所有模型都收工具，
 * Models API 的能力表里也没有这一项，照加 tool_calling；能看图（image_input）加 vision，收 adaptive 思考加 thinking
 */
function reportOf(info: unknown): ModelReport {
  const data = (typeof info === 'object' && info !== null ? info : {}) as {
    max_input_tokens?: unknown;
    max_tokens?: unknown;
    capabilities?: unknown;
    allowed_fallback_models?: unknown;
  };
  const count = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
  const caps = data.capabilities as
    | { image_input?: { supported?: unknown }; thinking?: { types?: { adaptive?: { supported?: unknown } } } }
    | null
    | undefined;
  const allowed = data.allowed_fallback_models;
  return {
    contextLength: count(data.max_input_tokens),
    maxOutputTokens: count(data.max_tokens),
    capabilities: isResponseObject(caps)
      ? [
          Chat,
          ToolCalling,
          Streaming,
          ...(caps.image_input?.supported === true ? [Vision] : []),
          ...(caps.thinking?.types?.adaptive?.supported === true ? [Thinking] : []),
        ]
      : undefined,
    fallbacks: Array.isArray(allowed) && allowed.length > 0,
  };
}

// ===== 客户端（同一个实例的各模型共用） =====

class AnthropicClient {
  private readonly client: Anthropic;
  private readonly timeout: number;
  private readonly fallbacks: boolean;
  private readonly eagerToolInput: boolean;

  /**
   * SDK 的 fetch 是网络服务按本插件实例出口的 fetchFixed（它的连接器不设等响应头与读响应体的时限），取消息里网址形式的图片
   * 用 fetchUntrusted。重试只在登记时套的 retrying 一层，SDK 不重试；SDK 的时限只管到响应头为止，设成定时器上限等于不用，
   * 时限只有按停顿计的 timeout 一个
   */
  constructor(
    cfg: AnthropicConfig,
    private readonly logger: Logger,
    private readonly network: Network,
    private readonly activation: AbortSignal,
  ) {
    this.client = new Anthropic({
      apiKey: cfg.apiKey,
      baseURL: cfg.baseUrl,
      // SDK 没有中间件时只以网址调用 fetch，不传 Request
      fetch: (url, init) => network.fetchFixed(url as string | URL, init),
      maxRetries: 0,
      timeout: IDLE_TIMEOUT_MAX_MS,
      logger,
    });
    // schema 中 timeout 单位为「秒」，存储为毫秒；0 或负数不限，超过定时器上限按上限计，报错里的秒数是生效的值（见 idleTimeout）
    this.timeout = Math.min(cfg.timeout * 1000, IDLE_TIMEOUT_MAX_MS);
    this.fallbacks = cfg.fallbacks;
    this.eagerToolInput = cfg.eagerToolInput;
  }

  /**
   * 查 Models API 报的这个模型的上下文、输出上限、能力与收不收 fallbacks，10 秒为限。没查到时没有 report，err 是原因，again 说过会儿
   * 再查可能就好（连不上、没应答、限速、5xx）；这次激活停下时也算没查到
   */
  async report(id: string): Promise<{ report?: ModelReport; err?: unknown; again: boolean }> {
    const limit = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([limit, this.activation]);
    const ask = async (betas?: string[]) => reportOf(await this.client.beta.models.retrieve(id, { betas }, { signal }));
    try {
      if (!this.fallbacks) return { report: await ask(), again: false };
      const report = await ask([FALLBACK_BETA]).catch(async err => {
        if (!(err instanceof APIError && err.status === 400)) throw err;
        // 平台不收这个 beta：不带它再问，上下文与能力照用；带回退的请求它同样不收
        return { ...(await ask()), fallbacks: false };
      });
      return { report, again: false };
    } catch (err) {
      const again =
        limit.aborted ||
        err instanceof APIConnectionError ||
        (err instanceof APIError && failureIn(err) === TransientError);
      return { err, again };
    }
  }

  /**
   * 请求没拿到完整回复时抛出的错误。调用方中止的抛它的中止原因、本插件停用或重载的报中途停下，都不记日志；其余原始错误记 warn：
   * 停顿超时、连不上、读流途中连接断开报成可以重发的 TransientError，API 错误报成哪种见 failureIn（写状态码、提示与上游说明；400 且
   * 这次写了思考档位时末尾接一句有条件的：模型、档位与怎么改），再别的原样抛出。SDK 在信号中止时报的是它自己的中止错误，这里按信号判
   * 是谁中止的
   */
  private failure(
    err: unknown,
    request: ChatModelRequest,
    timer: AbortSignal,
    model: string,
    level: string | undefined,
  ): unknown {
    if (request.signal?.aborted) return request.signal.reason;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    this.logger.warn('Anthropic 请求失败:', err);
    if (timer.aborted && !(err instanceof APIError && err.status !== undefined))
      return new TransientError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    if (err instanceof APIConnectionError) {
      // SDK 把读应答体途中的断开（底层报 terminated）也包成 APIConnectionError，原始错误在 cause
      const lost = err.cause instanceof Error && err.cause.message === 'terminated';
      return new TransientError(t(lost ? 'connectionLost' : 'unreachable'));
    }
    if (err instanceof SyntaxError) return incompleteStream();
    if (!(err instanceof APIError)) return err;
    const upstream = err.apiMessage ? t('upstreamMessage', { message: bodyExcerpt(err.apiMessage) }) : t('seeLogs');
    const Failure = failureIn(err);
    if (err.status === undefined)
      return new Failure(textClauses([t('streamError', { type: err.type ?? '?' }), upstream]));
    const key = statusHint(err.status);
    const hint = key && t(key);
    return new Failure(
      textClauses([
        hint ? t('apiErrorHint', { status: err.status, hint }) : t('apiError', { status: err.status }),
        upstream,
        ...(err.status === 400 && level !== undefined ? [t('thinkingRejected', { model, level })] : []),
      ]),
    );
  }

  async *chatStream(
    model: AnthropicModelHandle,
    request: ChatModelRequest,
    whole = false,
  ): AsyncIterable<ChatStreamChunk> {
    const level = requestedThinking(model, request);
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
    const final: Pick<ChatStreamChunk, 'usage'> | undefined = whole ? {} : undefined;
    const original = originalFunctionNames(
      request,
      NAME_LIMIT,
      clash => new TextError(t('toolNameClash', { limit: NAME_LIMIT, ...clash })),
    );
    const params = await this.params(model, request, level);
    this.logger.debug(
      `流式请求 Anthropic${level ? ` (思考 ${level})` : ''}: ${model.id}, ${params.messages.length} 条消息`,
    );
    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, requestSignal(request, this.activation));
    try {
      const stream = await this.client.beta.messages.create(params, { signal: timer.signal });
      for await (const chunk of this.read(stream, timer, model.id, original, final)) {
        timer.pause();
        yield chunk;
        timer.resume();
      }
    } catch (err) {
      const error = this.failure(err, request, timer.signal, model.id, level);
      if (final?.usage) throw new ChatFailureWithUsage(error, final.usage);
      throw error;
    }
  }

  /**
   * 一次回复的流式事件交成契约的增量：正文、思考、工具调用的名字与参数逐段交出并重新计时，done 那一段带工具调用、结束原因、
   * 用量与 replay。流式调用的累计用量收到就交给重试层，首段之前的过载仍可重发。读流途中中止时 SDK 不抛、
   * 静默结束迭代，读完先按信号抛出中止原因。requested 是请求的模型：用量里没写模型的那次尝试记在它名下。original 把工具调用的
   * 名字换回原名，replay 里留发出的写法
   */
  private async *read(
    stream: AsyncIterable<BetaRawMessageStreamEvent>,
    timer: ReturnType<typeof idleTimeout>,
    requested: string,
    original: (wire: string) => string,
    final?: Pick<ChatStreamChunk, 'usage'>,
  ): AsyncIterable<ChatStreamChunk> {
    /** 这次回复留下的块，按顺序；open 按事件里的序号找正在写的块，tools 记录工具调用的位次与参数原文 */
    let blocks: ReplayBlock[] = [];
    const seen = new Set<number>();
    const open = new Map<number, ReplayBlock>();
    const tools = new Map<BetaToolUseBlockParam, { index: number; json: string; complete: boolean }>();
    const ids = new Set<string>();
    let snapshot: ChatResponse['usage'];
    let attempts: NonNullable<ChatResponse['usage']>['attempts'];
    const usage: { input?: number; output?: number; read?: number; write?: number; thinking?: number } = {};
    let stopReason: BetaStopReason | null = null;
    let stopDetails: BetaRefusalStopDetails | null = null;

    const addUsage = (u: {
      input_tokens?: number | null;
      output_tokens?: number | null;
      cache_read_input_tokens?: number | null;
      cache_creation_input_tokens?: number | null;
      output_tokens_details?: { thinking_tokens?: number } | null;
      iterations?: BetaIterationsUsage | null;
    }) => {
      // message_delta 里的是累计值，没报的字段为 null，照 message_start 的
      if (isCount(u.input_tokens)) usage.input = u.input_tokens;
      if (isCount(u.output_tokens)) usage.output = u.output_tokens;
      if (isCount(u.cache_read_input_tokens)) usage.read = u.cache_read_input_tokens;
      if (isCount(u.cache_creation_input_tokens)) usage.write = u.cache_creation_input_tokens;
      const thinking = u.output_tokens_details?.thinking_tokens;
      if (isCount(thinking)) usage.thinking = thinking;
      // 服务端回退时 iterations 逐次列出各次尝试，各自计费：拒答的那次（出字之前就拒的也列着）与接着答的备用模型那次，顶层
      // 只是交回的那一次；之后一段时间里服务端直接交给备用模型的一轮只列着备用模型那一次。列着备用模型那一次
      // （fallback_message）才是回退，没有回退时照顶层记一条
      if (u.iterations?.some(i => i.type === 'fallback_message')) {
        attempts = u.iterations.flatMap(i => {
          const each = usageOf(
            i.input_tokens,
            i.output_tokens,
            i.cache_read_input_tokens,
            i.cache_creation_input_tokens,
          );
          return each ? [{ model: ('model' in i && i.model) || requested, ...each }] : [];
        });
      }
      snapshot = usageOf(usage.input, usage.output, usage.read, usage.write, usage.thinking);
      if (snapshot && attempts) snapshot.attempts = attempts;
    };
    /** 工具调用的生成进度：序号是它在留下的工具调用里的位置 */
    const progress = (block: BetaToolUseBlockParam): ChatStreamChunk => {
      const { index, json } = tools.get(block)!;
      return { toolCallProgress: { index, name: original(block.name), charsAccumulated: json.length } };
    };
    /** 正文或思考的一段写进它的块，不是空的就重新计时并交出 */
    function* append(block: BetaTextBlockParam | BetaThinkingBlockParam, text: string): Generator<ChatStreamChunk> {
      if (typeof text !== 'string') throw incompleteStream();
      if (!text) return;
      timer.touch();
      if (block.type === 'text') {
        block.text += text;
        yield { contentDelta: text };
      } else {
        block.thinking += text;
        yield { reasoningDelta: text };
      }
    }

    let started = false;
    let stopped = false;
    for await (const event of stream) {
      timer.signal.throwIfAborted();
      if (event.type === 'message_stop') {
        stopped = true;
        break;
      }
      switch (event.type) {
        case 'message_start':
          if (started) throw incompleteStream();
          started = true;
          addUsage(event.message.usage);
          if (!final && snapshot) yield { usage: snapshot };
          break;
        case 'message_delta':
          addUsage(event.usage);
          // 整段调用只记消息增量报告的用量。
          if (final) final.usage = snapshot;
          else if (snapshot) yield { usage: snapshot };
          stopReason = event.delta.stop_reason ?? stopReason;
          if (stopReason !== null && typeof stopReason !== 'string') throw incompleteStream();
          stopDetails = event.delta.stop_details ?? stopDetails;
          break;
        case 'content_block_start': {
          const start = event.content_block;
          if (!isResponseIndex(event.index) || seen.has(event.index) || !isResponseObject(start))
            throw incompleteStream();
          seen.add(event.index);
          if (start.type === 'fallback') {
            // 服务端回退：回退之前的思考与工具调用不带回、不执行（只有文本作为接着写的上文交给备用模型），回退块留在原处，
            // 服务端靠它核对两边的思考
            tools.clear();
            ids.clear();
            open.clear();
            blocks = blocks.filter(b => b.type === 'text' || b.type === 'fallback');
            blocks.push({ type: 'fallback', from: start.from, to: start.to, trigger: start.trigger });
            this.logger.info(
              `Anthropic 服务端回退：${start.from.model} 拒答（${start.trigger.category ?? '未分类'}），改由 ${start.to.model} 接着写`,
            );
            break;
          }
          // 别的块（服务端工具等）本插件不发起，不留
          const keep = <B extends ReplayBlock>(block: B): B => {
            blocks.push(block);
            open.set(event.index, block);
            return block;
          };
          if (start.type === 'text') yield* append(keep({ type: 'text', text: '' }), start.text);
          else if (start.type === 'thinking') {
            if (typeof start.signature !== 'string') throw incompleteStream();
            yield* append(keep({ type: 'thinking', thinking: '', signature: start.signature }), start.thinking);
          } else if (start.type === 'redacted_thinking') {
            if (typeof start.data !== 'string') throw incompleteStream();
            keep({ type: 'redacted_thinking', data: start.data });
            yield { hiddenReasoning: 'start' };
          } else if (start.type === 'tool_use') {
            if (!isNonBlank(start.name) || !isResponseObject(start.input)) throw incompleteStream();
            acceptToolId(ids, start.id);
            const block = keep({ type: 'tool_use', id: start.id, name: start.name, input: start.input });

            const json = Object.keys(start.input).length ? JSON.stringify(start.input) : '';
            tools.set(block, { index: tools.size, json, complete: !!json });
            timer.touch();
            yield progress(block);
          }
          break;
        }
        case 'content_block_delta': {
          const block = open.get(event.index);
          const { delta } = event;
          if (delta.type === 'text_delta') {
            if (block?.type !== 'text') throw incompleteStream();
            yield* append(block, delta.text);
          } else if (delta.type === 'thinking_delta') {
            if (block?.type !== 'thinking') throw incompleteStream();
            yield* append(block, delta.thinking);
          } else if (delta.type === 'signature_delta') {
            if (block?.type !== 'thinking' || typeof delta.signature !== 'string') throw incompleteStream();
            block.signature += delta.signature;
          } else if (delta.type === 'input_json_delta') {
            if (block?.type !== 'tool_use' || typeof delta.partial_json !== 'string') throw incompleteStream();
            if (!delta.partial_json) break;
            const tool = tools.get(block)!;
            if (tool.complete) throw incompleteStream();
            tool.json += delta.partial_json;
            timer.touch();
            yield progress(block);
          }
          break;
        }
        case 'content_block_stop':
          if (open.get(event.index)?.type === 'redacted_thinking') yield { hiddenReasoning: 'end' };
          open.delete(event.index);
          break;
      }
    }
    timer.signal.throwIfAborted();
    if (!stopped) throw incompleteStream();
    if (stopReason === SCHEMA_FAILED) throw new TransientError(t('schemaFailed'));

    // 拒答：拒答可能把工具调用截在半途，这一轮的工具不执行，也不带回
    const refused = stopReason === 'refusal';
    if (refused) {
      this.logger.warn(
        `Anthropic 拒答（${stopDetails?.category ?? '未分类'}）${stopDetails?.explanation ? `：${stopDetails.explanation}` : ''}`,
      );
    }
    const finishReason =
      stopReason === null
        ? undefined
        : Object.hasOwn(FINISH_REASONS, stopReason)
          ? FINISH_REASONS[stopReason]
          : 'other';
    const calls: ToolCall[] = [];
    if (!refused) {
      // 严格工具（strict）的参数断在输出上限时，服务端不给这一块收尾：照交已有的参数，由调用方按 length 认没写完
      for (const { type } of open.values())
        if (type !== 'tool_use' || finishReason !== 'length') throw incompleteStream();
      for (const [block, { json, complete }] of tools) {
        // 停在上下文窗口上限时，断在半路的严格工具调用凑得成规定的格式就照样收尾，里面的值可能不全。与写完了的分不开：最后一块
        // 一律当没写完，去掉收尾的括号与它后面的空白交出
        const cut = stopReason === 'model_context_window_exceeded' && block === blocks.at(-1);
        const args = cut ? json.replace(/\}\s*$/, '') : json;
        if (args && !complete) block.input = toolArgumentsObject(args);
        calls.push({ id: block.id, type: 'function', function: { name: original(block.name), arguments: args } });
      }
    }
    yield {
      done: true,
      toolCalls: calls.length ? calls : undefined,
      finishReason,
      usage: snapshot,
      replay: refused
        ? undefined
        : { format: REPLAY_FORMAT, data: blocks.filter(b => b.type !== 'text' || b.text.trim()) },
    };
  }

  /** 这次请求的参数：思考与档位只给能思考的模型，不发采样参数（现行模型不收），不做 assistant 预填 */
  private async params(
    model: AnthropicModelHandle,
    request: ChatModelRequest,
    level: string | undefined,
  ): Promise<MessageCreateParamsStreaming> {
    // 在等取图之前读：等的时候模型的这几项可能就地换了，与 level 对不上
    const { maxOutputTokens, fallbacks } = model;
    const thinking = model.capabilities.includes(Thinking);
    const { system, messages } = await this.conversation(request);
    // 历史里有回退块的请求都要带回退的 beta，不带会被拒：这一轮先回退过，插件重载之后不再带 fallbacks 的也要
    const hasFallback = messages.some(
      ({ content }) => Array.isArray(content) && content.some(({ type }) => type === 'fallback'),
    );
    const betas = [...(thinking ? [THINKING_BETA] : []), ...(fallbacks || hasFallback ? [FALLBACK_BETA] : [])];
    return {
      model: model.id,
      max_tokens: request.maxTokens ?? maxOutputTokens,
      messages,
      stream: true,
      ...(system.length > 0 ? { system } : {}),
      ...(request.tools?.length
        ? {
            tools: request.tools.map(tool => this.toolOf(tool)),
            ...(request.toolChoice && { tool_choice: { type: request.toolChoice } }),
          }
        : {}),
      ...(thinking ? { thinking: ADAPTIVE_THINKING } : {}),
      ...(level !== undefined ? { output_config: { effort: level as BetaOutputConfig['effort'] } } : {}),
      ...(fallbacks ? { fallbacks: 'default' as const } : {}),
      ...(betas.length > 0 ? { betas } : {}),
    };
  }

  private toolOf(tool: ToolDefinition): BetaTool {
    return {
      name: wireFunctionName(tool.function.name, NAME_LIMIT),
      description: tool.function.description,
      input_schema: tool.function.parameters,
      strict: tool.function.strict,
      // 参数边生成边发：不开时服务端把每个参数整个生成完才发出，长参数会静默很久，按停顿计的时限会当它超时
      ...(this.eagerToolInput ? { eager_input_streaming: true } : {}),
    };
  }

  /**
   * 消息写成 Messages API 的 system 与 messages。开头连续的 system 进顶层 system；之后的各条见 turnOf；相邻同角色的并成一条（并行的
   * 工具结果因此在同一条 user 里、排在载体文字与图之前）；第一条不是 user 时前面补一条。缓存断点设在哪几处见 cacheEnds，都写在块上：
   * 顶层的 cache_control（自动缓存）Amazon Bedrock 不收，回 400
   */
  private async conversation(
    request: ChatModelRequest,
  ): Promise<{ system: BetaTextBlockParam[]; messages: BetaMessageParam[] }> {
    // 先换 id 再拼：工具结果的图挪到 user 消息时，说明里写的是换过的 id
    const prepared = prepareLLMMessages(renameToolIds(request.messages));
    let head = 0;
    while (head < prepared.length && prepared[head].role === 'system') head++;
    const system = prepared.slice(0, head).map(m => textBlocks(m.content));
    const turns = await Promise.all(prepared.slice(head).map(m => this.turnOf(m, request)));
    if (request.requireImages && !turns.some(([, blocks]) => blocks.some(b => b.type === 'image')))
      throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    const written: BetaContentBlockParam[][] = [...system, ...turns.map(([, blocks]) => blocks)];
    for (const end of cacheEnds(prepared)) {
      const blocks = written.slice(0, end).findLast(each => each.some(isCacheable));
      const block = blocks?.findLast(isCacheable);
      // 带回的块是调用方的 replay，换成拷贝再写
      if (blocks && block) blocks[blocks.lastIndexOf(block)] = { ...block, cache_control: { type: 'ephemeral' } };
    }
    const messages: Array<{ role: 'user' | 'assistant'; content: BetaContentBlockParam[] }> = [];
    for (const [role, content] of turns) {
      if (content.length === 0) continue;
      const last = messages.at(-1);
      if (last?.role === role) {
        for (const block of content) last.content.push(block);
      } else messages.push({ role, content });
    }
    if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: textBlocks(EARLIER_CONTEXT) });
    return { system: system.flat(), messages };
  }

  /**
   * 一条消息（prepareLLMMessages 之后只有四种角色）写成的角色与内容块，每次给新的数组：assistant 带本插件的 replay 时原样发它的块，否则
   * 写正文与工具调用（不带思考）；tool 写成 tool_result；user 写正文与图；system（历史之后的易变块、本轮材料、指令块）写成 user 的
   * 系统提示：Messages API 对话中间的 system 只有一部分模型收，还只能紧跟在 user 之后、assistant 之前
   */
  private async turnOf(
    m: Message,
    request: ChatModelRequest,
  ): Promise<['user' | 'assistant', BetaContentBlockParam[]]> {
    switch (m.role) {
      case 'assistant':
        return [
          'assistant',
          m.replay?.format === REPLAY_FORMAT
            ? [...(m.replay.data as ReplayBlock[])]
            : [...textBlocks(m.content), ...(m.toolCalls ?? []).map(toolUseOf)],
        ];
      case 'tool':
        return [
          'user',
          [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', ...(m.content ? { content: m.content } : {}) }],
        ];
      case 'user':
        return [
          'user',
          [...textBlocks(m.content), ...(m.images?.length ? await this.imageBlocks(m.images, request) : [])],
        ];
      default:
        return ['user', textBlocks(m.content, '[系统提示]\n')];
    }
  }

  /**
   * 交给模型服务的图写成 base64 块：网址形式的经网络服务取回、内联成 data URL（见 fetchImageAsDataUrl），取不到的、模型服务不收
   * 的类型（只收 jpeg、png、gif、webp）丢掉并告警。取图随请求中止。组装完整请求后再按 requireImages 检查图片总数。
   */
  private async imageBlocks(images: string[], request: ChatModelRequest): Promise<BetaImageBlockParam[]> {
    const blocks = await Promise.all(
      images.map(async (image): Promise<BetaImageBlockParam | undefined> => {
        let url = image;
        if (/^https?:\/\//i.test(image)) {
          try {
            url = await fetchImageAsDataUrl(
              this.network.fetchUntrusted,
              image,
              requestSignal(request, this.activation),
            );
          } catch (err) {
            request.signal?.throwIfAborted();
            if (this.activation.aborted) throw new TextError(t('pluginStopped'));
            this.logger.warn(`取不到图片，这张不交给模型: ${URL.parse(image)?.hostname ?? ''}`, err);
            return undefined;
          }
        }
        const match = /^data:image\/(jpe?g|png|gif|webp);base64,(.*)$/is.exec(url);
        if (!match?.[2].trim()) {
          this.logger.warn(`模型服务不收这种图片，这张不交给模型: ${url.slice(0, 40)}`);
          return undefined;
        }
        const [, format, data] = match;
        const type = format.toLowerCase();
        const media_type = `image/${type === 'jpg' ? 'jpeg' : type}` as BetaBase64ImageSource['media_type'];
        return { type: 'image', source: { type: 'base64', media_type, data } };
      }),
    );
    return blocks.filter(block => block !== undefined);
  }
}

// ===== 每个模型一个条目 =====

/** 几项设置不是只读：登记时没查到模型信息、后来查到了的就地换，不撤下重登 */
class AnthropicModelHandle implements LLMModel {
  contextLength!: number;
  maxOutputTokens!: number;
  capabilities!: readonly LLMCapability[];
  /** 请求带 fallbacks：回退开着、模型服务报了它有备用模型 */
  fallbacks!: boolean;
  /** 能思考的模型才有：档位取实例配置 */
  thinking?: ThinkingLevels;

  constructor(
    private readonly client: AnthropicClient,
    readonly id: string,
    readonly providerId: string,
    settings: ModelSettings,
  ) {
    Object.assign(this, settings);
  }

  chatStream(request: ChatModelRequest) {
    return this.client.chatStream(this, request);
  }

  /** 经同一条流式请求、收齐了交回：SDK 拒发输出上限大的非流式请求，两条路径也不分叉 */
  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    let content = '';
    let done: ChatStreamChunk = {};
    for await (const chunk of this.client.chatStream(this, request, true)) {
      content += chunk.contentDelta ?? '';
      if (chunk.done) done = chunk;
    }
    return {
      content: content || null,
      reasoningContent:
        (done.replay?.data as ReplayBlock[] | undefined)
          ?.filter(b => b.type === 'thinking')
          .map(b => b.thinking)
          .join('') || undefined,
      toolCalls: done.toolCalls,
      usage: done.usage,
      finishReason: done.finishReason,
      replay: done.replay,
    };
  }
}

/** 一个模型登记的几项设置：Models API 报了的照报告，没报的照配置 */
type ModelSettings = Pick<
  AnthropicModelHandle,
  'contextLength' | 'maxOutputTokens' | 'capabilities' | 'fallbacks' | 'thinking'
>;

// ===== 插件定义 =====

const uses = { config, logger, lifecycle, provide, events, network };
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-anthropic',
  displayName: 'Anthropic',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: registerModels,
});

async function registerModels({ config, logger, lifecycle, provide, events, network }: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const models = parseModels(cfg.models);
  if (models.length === 0) throw missingConfigError('models', t('modelsRequired'));
  const modelCapabilities = parseModelCapabilities(cfg.modelCapabilities);
  const thinking = thinkingLevelsOf({
    levels: cfg.thinkingLevels,
    default: cfg.thinkingDefault,
    background: cfg.thinkingBackground,
  });

  const { signal } = lifecycle.use;
  const client = new AnthropicClient(cfg, logger.use, network.use, signal);
  const lookups = await Promise.all(models.map(id => client.report(id)));
  signal.throwIfAborted();

  const baseLabel = `Anthropic (${cfg.baseUrl.replace(/^https?:\/\//, '')})`;
  for (const [i, id] of models.entries()) {
    let configured = modelCapabilities.get(id);
    if (configured?.includes(LLMCapabilities.Audio)) {
      logger.use.warn(`模型 ${id} 的请求接口不支持音频输入，忽略 audio 能力`);
      configured = configured.filter(cap => cap !== LLMCapabilities.Audio);
    }
    const settingsOf = (report?: ModelReport): ModelSettings => {
      const capabilities = configured ?? report?.capabilities ?? DEFAULT_CAPABILITIES;
      return {
        contextLength: report?.contextLength ?? cfg.contextLength,
        maxOutputTokens: report?.maxOutputTokens ?? cfg.maxTokens,
        capabilities,
        fallbacks: cfg.fallbacks && report?.fallbacks === true,
        thinking: capabilities.includes(Thinking) ? thinking : undefined,
      };
    };
    const { report, err, again } = lookups[i];
    const handle = new AnthropicModelHandle(client, id, lifecycle.use.id, settingsOf(report));
    provide.use(llm, metered(retrying(handle, events.use, signal), events.use), {
      label: `${baseLabel} / ${id}`,
      entryId: `${lifecycle.use.id}/${id}`,
    });
    if (!report) logger.use.warn(`取不到模型 ${id} 的信息，按配置登记${again ? '，在后台再查' : ''}:`, err);
    if (!again) continue;
    void keepTrying(async () => {
      const later = await client.report(id);
      if (signal.aborted) return false;
      if (later.report) Object.assign(handle, settingsOf(later.report));
      else if (!later.again) logger.use.warn(`取不到模型 ${id} 的信息，不再查:`, later.err);
      return later.again;
    }, signal);
  }
  logger.use.info(`${cfg.baseUrl}：注册 ${models.length} 个 model entry`);
}
