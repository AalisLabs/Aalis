import { events } from '@aalis/api-events';
import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  fetchImageAsDataUrl,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  LLMCapabilities,
  type LLMCapability,
  type LLMModel,
  llm,
  metered,
  requestedThinking,
  retrying,
  type ThinkingLevels,
  TransientError,
  thinkingLevelsOf,
} from '@aalis/api-llm';
import { type Network, network } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses } from '@aalis/schema-i18n';
import { type Message, prepareLLMMessages, type ToolCall } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import Anthropic, { APIConnectionError, APIError } from '@anthropic-ai/sdk';
import type {
  BetaBase64ImageSource,
  BetaContentBlockParam,
  BetaFallbackBlockParam,
  BetaImageBlockParam,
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
/** fallbacks 写 'default'（服务端回退用模型的缺省备用模型）要带的 beta */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** 第一条不是 user 时补在最前面的一条：Messages API 要求第一条是 user，历史按条数截断时可能从 assistant 开始 */
const EARLIER_CONTEXT = '[系统提示]\n更早的对话不在上下文里';

/** 流里报这两种错误时可以原样重发：过载、服务端内部错误 */
const TRANSIENT_STREAM_ERRORS = new Set(['overloaded_error', 'api_error']);

/** 线上的结束原因翻成契约的；没列的（如 pause_turn）记 other */
const FINISH_REASONS: Partial<Record<BetaStopReason, ChatResponse['finishReason']>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

// ===== 错误 =====

/** 错误信息与日志里附带的摘录：空白折叠成一个空格，截到 500 字符（按代理对安全） */
const excerpt = (text: string) => truncateChars(text.replace(/\s+/g, ' ').trim(), 500, '…');

/** 常见状态码的一句提示 */
function statusHint(status: number): TextRef | undefined {
  if (status === 401 || status === 403) return t('hintAuth');
  if (status === 402) return t('hintPayment');
  if (status === 404) return t('hintNotFound');
  if (status === 429) return t('hintRateLimit');
  if (status >= 500) return t('hintUpstream');
  return undefined;
}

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
const textBlocks = (text: string | null | undefined): BetaTextBlockParam[] =>
  text?.trim() ? [{ type: 'text', text }] : [];

/** 工具参数解析成对象：解析不了或不是对象时 {}，与调用方把坏参数换成 {} 的做法一致 */
function inputOf(args: string): Record<string, unknown> {
  try {
    const input: unknown = JSON.parse(args);
    if (typeof input === 'object' && input !== null && !Array.isArray(input)) return input as Record<string, unknown>;
  } catch {}
  return {};
}

const toolUseOf = (call: ToolCall): BetaToolUseBlockParam => ({
  type: 'tool_use',
  id: call.id,
  name: call.function.name,
  input: inputOf(call.function.arguments),
});

// ===== 模型能力 =====

const { Chat, ToolCalling, Streaming, Vision, Thinking } = LLMCapabilities;

/** Models API 取不到、单模型能力覆盖里也没写的模型的能力：不按模型名猜 */
const DEFAULT_CAPABILITIES: LLMCapability[] = [Chat, ToolCalling, Streaming, Thinking];

/** Models API 报的一个模型 */
interface ModelReport {
  contextLength?: number;
  maxOutputTokens?: number;
  capabilities?: LLMCapability[];
}

/**
 * Models API 的应答没人核：上下文与输出上限不是正整数的当没报，能力不是对象的当没报。Messages API 对所有模型都收工具，
 * Models API 的能力表里也没有这一项，照加 tool_calling；能看图（image_input）加 vision，收 adaptive 思考加 thinking
 */
function reportOf(info: unknown): ModelReport {
  const data = (typeof info === 'object' && info !== null ? info : {}) as {
    max_input_tokens?: unknown;
    max_tokens?: unknown;
    capabilities?: unknown;
  };
  const count = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
  const caps = data.capabilities as
    | { image_input?: { supported?: unknown }; thinking?: { types?: { adaptive?: { supported?: unknown } } } }
    | null
    | undefined;
  return {
    contextLength: count(data.max_input_tokens),
    maxOutputTokens: count(data.max_tokens),
    capabilities:
      typeof caps === 'object' && caps !== null
        ? [
            Chat,
            ToolCalling,
            Streaming,
            ...(caps.image_input?.supported === true ? [Vision] : []),
            ...(caps.thinking?.types?.adaptive?.supported === true ? [Thinking] : []),
          ]
        : undefined,
  };
}

/** 解析模型列表：逗号或换行分隔，重复的只留第一次出现的那个 */
function parseModels(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\n]/)
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** 解析单模型能力覆盖：每行 `<modelId>: cap1,cap2,...`，按最后一个冒号切（模型 id 可能自带冒号），# 开头的行不算 */
function parseModelCapabilities(raw: string): Map<string, LLMCapability[]> {
  const out = new Map<string, LLMCapability[]>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.lastIndexOf(':');
    if (colon < 0) continue;
    const modelId = trimmed.slice(0, colon).trim();
    const caps = trimmed
      .slice(colon + 1)
      .split(',')
      .map(s => s.trim())
      .filter(Boolean) as LLMCapability[];
    if (modelId && caps.length > 0) out.set(modelId, caps);
  }
  return out;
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

  /** 本插件已停用或重载（停用之后还拿着旧句柄发来的请求）：不发，报插件已停用或重载、这次请求没有发出 */
  private refuseIfClosed(): void {
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
  }

  /** 这次请求的中止信号：调用方的与本插件这次激活的合起来，调用方没中止、本插件停用或重载时请求同样停下 */
  private signalOf(request: ChatModelRequest): AbortSignal {
    return request.signal ? AbortSignal.any([request.signal, this.activation]) : this.activation;
  }

  /** 这次请求已中止时抛出：调用方中止的抛它的中止原因，本插件停用或重载的报中途停下 */
  private throwIfAborted(request: ChatModelRequest): void {
    request.signal?.throwIfAborted();
    if (this.activation.aborted) throw new TextError(t('pluginStopped'));
  }

  /**
   * Models API 报的这个模型的上下文、输出上限与能力，登记时用。10 秒内没应答、应答不是 2xx 时记 warn、交回空的报告（按配置登记）；
   * signal（这次激活的）中止时抛它的中止原因
   */
  async report(id: string, signal: AbortSignal): Promise<ModelReport> {
    try {
      const info = await this.client.models.retrieve(id, undefined, {
        signal: AbortSignal.any([AbortSignal.timeout(10_000), signal]),
      });
      return reportOf(info);
    } catch (err) {
      signal.throwIfAborted();
      this.logger.warn(`取不到模型 ${id} 的信息，按配置登记:`, err);
      return {};
    }
  }

  /**
   * 请求没拿到完整回复时抛出的错误。调用方中止的抛它的中止原因、本插件停用或重载的报中途停下，都不记日志；其余原始错误记 warn：
   * 停顿超时、连不上、读流途中连接断开、5xx 与流里的过载报成可以重发的 TransientError，别的 API 错误报给人看的错误（状态码、
   * 提示与上游说明；400 且这次写了思考档位时末尾写明模型、档位与怎么改），再别的原样抛出。SDK 在信号中止时报的是它自己的
   * 中止错误，这里按信号判是谁中止的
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
    if (timer.aborted) return new TransientError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    if (err instanceof APIConnectionError) {
      // SDK 把读应答体途中的断开（底层报 terminated）也包成 APIConnectionError，原始错误在 cause
      const lost = err.cause instanceof Error && err.cause.message === 'terminated';
      return new TransientError(t(lost ? 'connectionLost' : 'unreachable'));
    }
    if (!(err instanceof APIError)) return err;
    const upstream = err.apiMessage ? t('upstreamMessage', { message: excerpt(err.apiMessage) }) : t('seeLogs');
    if (err.status === undefined) {
      const Failure = err.type !== null && TRANSIENT_STREAM_ERRORS.has(err.type) ? TransientError : TextError;
      return new Failure(textClauses([t('streamError', { type: err.type ?? '?' }), upstream]));
    }
    const hint = statusHint(err.status);
    const Failure = err.status >= 500 ? TransientError : TextError;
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
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    const params = await this.params(model, request, level);
    this.logger.debug(
      `流式请求 Anthropic${level ? ` (思考 ${level})` : ''}: ${model.id}, ${params.messages.length} 条消息`,
    );
    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, this.signalOf(request));
    try {
      const stream = await this.client.beta.messages.create(params, { signal: timer.signal });
      for await (const chunk of this.read(stream, timer)) {
        timer.pause();
        yield chunk;
        timer.resume();
      }
    } catch (err) {
      throw this.failure(err, request, timer.signal, model.id, level);
    }
  }

  /**
   * 一次回复的流式事件交成契约的增量：正文、思考、工具调用的名字与参数逐段交出并重新计时，done 那一段带工具调用、结束原因、
   * 用量与 replay（用量只在这里交一次：交过一段的流不再重发，开头就交的话紧跟着的过载就重试不了）。读流途中中止时 SDK 不抛、
   * 静默结束迭代，读完先按信号抛出中止原因
   */
  private async *read(
    stream: AsyncIterable<BetaRawMessageStreamEvent>,
    timer: ReturnType<typeof idleTimeout>,
  ): AsyncIterable<ChatStreamChunk> {
    /** 这次回复留下的块，按顺序；open 按事件里的序号找正在写的块，args 是工具调用的参数原文 */
    let blocks: ReplayBlock[] = [];
    const open = new Map<number, ReplayBlock>();
    const args = new Map<BetaToolUseBlockParam, string>();
    const usage: { input?: number; output?: number; read?: number; write?: number } = {};
    let stopReason: BetaStopReason | null = null;
    let stopDetails: BetaRefusalStopDetails | null = null;

    const addUsage = (u: {
      input_tokens?: number | null;
      output_tokens?: number | null;
      cache_read_input_tokens?: number | null;
      cache_creation_input_tokens?: number | null;
    }) => {
      // message_delta 里的是累计值，没报的字段为 null，照 message_start 的
      usage.input = u.input_tokens ?? usage.input;
      usage.output = u.output_tokens ?? usage.output;
      usage.read = u.cache_read_input_tokens ?? usage.read;
      usage.write = u.cache_creation_input_tokens ?? usage.write;
    };
    /** 工具调用的生成进度：序号是它在留下的工具调用里的位置 */
    const progress = (block: BetaToolUseBlockParam): ChatStreamChunk => ({
      toolCallProgress: {
        index: blocks.filter(b => b.type === 'tool_use').indexOf(block),
        name: block.name,
        charsAccumulated: args.get(block)?.length ?? 0,
      },
    });
    /** 正文或思考的一段写进它的块，不是空的就重新计时并交出 */
    function* append(block: BetaTextBlockParam | BetaThinkingBlockParam, text: string): Generator<ChatStreamChunk> {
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

    for await (const event of stream) {
      switch (event.type) {
        case 'message_start':
          addUsage(event.message.usage);
          break;
        case 'message_delta':
          addUsage(event.usage);
          stopReason = event.delta.stop_reason ?? stopReason;
          stopDetails = event.delta.stop_details ?? stopDetails;
          break;
        case 'content_block_start': {
          const start = event.content_block;
          if (start.type === 'fallback') {
            // 服务端回退：回退之前的思考与工具调用不带回、不执行（只有文本作为接着写的上文交给备用模型），回退块留在原处，
            // 服务端靠它核对两边的思考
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
            yield* append(keep({ type: 'thinking', thinking: '', signature: start.signature }), start.thinking);
          } else if (start.type === 'redacted_thinking') keep({ type: 'redacted_thinking', data: start.data });
          else if (start.type === 'tool_use') {
            const block = keep({ type: 'tool_use', id: start.id, name: start.name, input: {} });
            args.set(block, '');
            timer.touch();
            yield progress(block);
          }
          break;
        }
        case 'content_block_delta': {
          const block = open.get(event.index);
          const { delta } = event;
          if (delta.type === 'text_delta' && block?.type === 'text') yield* append(block, delta.text);
          else if (delta.type === 'thinking_delta' && block?.type === 'thinking') yield* append(block, delta.thinking);
          else if (delta.type === 'signature_delta' && block?.type === 'thinking') block.signature += delta.signature;
          else if (delta.type === 'input_json_delta' && block?.type === 'tool_use' && delta.partial_json) {
            args.set(block, (args.get(block) ?? '') + delta.partial_json);
            timer.touch();
            yield progress(block);
          }
          break;
        }
        case 'content_block_stop':
          open.delete(event.index);
          break;
      }
    }
    timer.signal.throwIfAborted();

    // 拒答：拒答可能把工具调用截在半途，这一轮的工具不执行，也不带回
    const refused = stopReason === 'refusal';
    if (refused) {
      this.logger.warn(
        `Anthropic 拒答（${stopDetails?.category ?? '未分类'}）${stopDetails?.explanation ? `：${stopDetails.explanation}` : ''}`,
      );
    }
    const toolUses = blocks.filter(b => b.type === 'tool_use');
    for (const block of toolUses) block.input = inputOf(args.get(block) ?? '');
    const promptTokens = usage.input === undefined ? undefined : usage.input + (usage.read ?? 0) + (usage.write ?? 0);
    yield {
      done: true,
      toolCalls:
        refused || toolUses.length === 0
          ? undefined
          : toolUses.map(block => ({
              id: block.id,
              type: 'function',
              function: { name: block.name, arguments: args.get(block) ?? '' },
            })),
      finishReason: stopReason === null ? undefined : (FINISH_REASONS[stopReason] ?? 'other'),
      usage:
        promptTokens === undefined || usage.output === undefined
          ? undefined
          : {
              promptTokens,
              completionTokens: usage.output,
              totalTokens: promptTokens + usage.output,
              cachedPromptTokens: usage.read,
              cacheWritePromptTokens: usage.write,
            },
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
    const { system, messages } = await this.conversation(request);
    const thinking = model.capabilities.includes(Thinking);
    const betas = [...(thinking ? [THINKING_BETA] : []), ...(this.fallbacks ? [FALLBACK_BETA] : [])];
    return {
      model: model.id,
      max_tokens: request.maxTokens ?? model.maxOutputTokens,
      messages,
      stream: true,
      // 自动缓存：断点随对话往后挪，工具循环里下一次请求读得到上一次的
      cache_control: { type: 'ephemeral' },
      ...(system.length > 0 ? { system } : {}),
      ...(request.tools?.length
        ? {
            tools: request.tools.map(tool => this.toolOf(tool)),
            ...(request.toolChoice && { tool_choice: { type: request.toolChoice } }),
          }
        : {}),
      ...(thinking ? { thinking: ADAPTIVE_THINKING } : {}),
      ...(level !== undefined ? { output_config: { effort: level as BetaOutputConfig['effort'] } } : {}),
      ...(this.fallbacks ? { fallbacks: 'default' as const } : {}),
      ...(betas.length > 0 ? { betas } : {}),
    };
  }

  private toolOf(tool: ToolDefinition): BetaTool {
    return {
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
      strict: tool.function.strict,
      // 参数边生成边发：不开时服务端把每个参数整个生成完才发出，长参数会静默很久，按停顿计的时限会当它超时
      ...(this.eagerToolInput ? { eager_input_streaming: true } : {}),
    };
  }

  /**
   * 消息写成 Messages API 的 system 与 messages。开头连续的 system 进顶层 system，最后一块设缓存断点：每轮插在历史之后的内容
   * 会变，跨轮能命中的只有这一段（与顶层的自动缓存一起用）。之后的各条见 turnOf；相邻同角色的并成一条（并行的工具结果因此在
   * 同一条 user 里、排在载体文字与图之前）；第一条不是 user 时前面补一条
   */
  private async conversation(
    request: ChatModelRequest,
  ): Promise<{ system: BetaTextBlockParam[]; messages: BetaMessageParam[] }> {
    const prepared = prepareLLMMessages(request.messages);
    let head = 0;
    while (head < prepared.length && prepared[head].role === 'system') head++;
    const system = prepared.slice(0, head).flatMap(m => textBlocks(m.content));
    if (system.length > 0) system[system.length - 1].cache_control = { type: 'ephemeral' };
    const turns = await Promise.all(prepared.slice(head).map(m => this.turnOf(m, request)));
    const messages: Array<{ role: 'user' | 'assistant'; content: BetaContentBlockParam[] }> = [];
    for (const [role, content] of turns) {
      if (content.length === 0) continue;
      const last = messages.at(-1);
      // 并成新数组，不改原数组：内容可能就是调用方消息上的 replay
      if (last?.role === role) last.content = [...last.content, ...content];
      else messages.push({ role, content });
    }
    if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: textBlocks(EARLIER_CONTEXT) });
    return { system, messages };
  }

  /**
   * 一条消息（prepareLLMMessages 之后只有四种角色）写成的角色与内容块：assistant 带本插件的 replay 时原样发它的块，否则写正文
   * 与工具调用（不带思考）；tool 写成 tool_result；user 写正文与图；system（历史之后的易变块、本轮材料、指令块）写成 user 的
   * 系统提示，Messages API 的 system 只在顶层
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
            ? (m.replay.data as ReplayBlock[])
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
        return ['user', m.content?.trim() ? textBlocks(`[系统提示]\n${m.content}`) : []];
    }
  }

  /**
   * 交给模型服务的图写成 base64 块：网址形式的经网络服务取回、内联成 data URL（见 fetchImageAsDataUrl），取不到的、模型服务不收
   * 的类型（只收 jpeg、png、gif、webp）丢掉并告警。requireImages 时一张都没留下就抛：图片就是全部内容，省掉它模型只能照着文字
   * 编。取图随这次请求的中止信号停下，中止时按 throwIfAborted 抛出
   */
  private async imageBlocks(images: string[], request: ChatModelRequest): Promise<BetaImageBlockParam[]> {
    const blocks = await Promise.all(
      images.map(async (image): Promise<BetaImageBlockParam | undefined> => {
        let url = image;
        if (/^https?:\/\//i.test(image)) {
          try {
            url = await fetchImageAsDataUrl(this.network.fetchUntrusted, image, this.signalOf(request));
          } catch (err) {
            this.throwIfAborted(request);
            this.logger.warn(`取不到图片，这张不交给模型: ${image}`, err);
            return undefined;
          }
        }
        const head = /^data:image\/(jpe?g|png|gif|webp);base64,/i.exec(url);
        if (!head) {
          this.logger.warn(`模型服务不收这种图片，这张不交给模型: ${url.slice(0, 40)}`);
          return undefined;
        }
        const type = head[1].toLowerCase();
        const media_type = `image/${type === 'jpg' ? 'jpeg' : type}` as BetaBase64ImageSource['media_type'];
        return { type: 'image', source: { type: 'base64', media_type, data: url.slice(head[0].length) } };
      }),
    );
    const kept = blocks.filter(block => block !== undefined);
    if (kept.length === 0 && request.requireImages === true) {
      throw new TextError(t('imagesUnavailable', { count: images.length }));
    }
    return kept;
  }
}

// ===== 每个模型一个条目 =====

class AnthropicModelHandle implements LLMModel {
  constructor(
    private readonly client: AnthropicClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly maxOutputTokens: number,
    readonly capabilities: readonly LLMCapability[],
    /** 能思考的模型才有：档位取实例配置 */
    readonly thinking?: ThinkingLevels,
  ) {}

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this, request, requestedThinking(this, request));
  }

  /** 经同一条流式请求、收齐了交回：SDK 拒发输出上限大的非流式请求，两条路径也不分叉 */
  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    let content = '';
    let reasoning = '';
    let done: ChatStreamChunk = {};
    for await (const chunk of this.chatStream(request)) {
      content += chunk.contentDelta ?? '';
      reasoning += chunk.reasoningDelta ?? '';
      if (chunk.done) done = chunk;
    }
    return {
      content: content || null,
      reasoningContent: reasoning || undefined,
      toolCalls: done.toolCalls,
      usage: done.usage,
      finishReason: done.finishReason,
      replay: done.replay,
    };
  }
}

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

  const client = new AnthropicClient(cfg, logger.use, network.use, lifecycle.use.signal);
  // 停用或停机时中止查询（中止即抛出）；取不到的按配置登记
  const reports = await Promise.all(models.map(id => client.report(id, lifecycle.use.signal)));

  const baseLabel = `Anthropic (${cfg.baseUrl.replace(/^https?:\/\//, '')})`;
  for (const [i, id] of models.entries()) {
    const report = reports[i];
    const capabilities = modelCapabilities.get(id) ?? report.capabilities ?? DEFAULT_CAPABILITIES;
    const handle = new AnthropicModelHandle(
      client,
      id,
      lifecycle.use.id,
      report.contextLength ?? cfg.contextLength,
      report.maxOutputTokens ?? cfg.maxTokens,
      capabilities,
      capabilities.includes(Thinking) ? thinking : undefined,
    );
    provide.use(llm, metered(retrying(handle, events.use), events.use), {
      label: `${baseLabel} / ${id}`,
      entryId: `${lifecycle.use.id}/${id}`,
    });
  }
  logger.use.info(`${cfg.baseUrl}：注册 ${models.length} 个 model entry`);
}
