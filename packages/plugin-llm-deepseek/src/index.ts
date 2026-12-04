import { events } from '@aalis/api-events';
import type {
  ChatModelRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMCapability,
  LLMModel,
  ThinkingLevels,
  ToolCallProgress,
} from '@aalis/api-llm';
import {
  fetchImageAsDataUrl,
  finishReasonOf,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  LLMCapabilities,
  llm,
  metered,
  reasoningSplitter,
  requestedThinking,
  splitReasoning,
  thinkingLevelsOf,
} from '@aalis/api-llm';
import { type Network, network } from '@aalis/api-network';
import { loopbackPort, reach } from '@aalis/api-reach';
import type { ToolDefinition } from '@aalis/api-tools';
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { DIRECTIVE_KINDS, prepareLLMMessages, toLLMRole } from '@aalis/schema-message';
import { stripLeakedSpecialTokens, truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

// ===== 错误解析 =====

/** 错误信息与日志里附带的摘录上限（字符）。网关的 HTML 错误页可达数十 KB；截断按代理对安全，不留孤代理 */
const ERROR_BODY_MAX_CHARS = 500;

/** 错误信息与日志里附带的摘录：空白（含 HTML 错误页的换行）折叠成一个空格后截断，不把换行带进错误信息与日志 */
function bodyExcerpt(body: string): string {
  return truncateChars(body.replace(/\s+/g, ' ').trim(), ERROR_BODY_MAX_CHARS, '…');
}

/**
 * 读配置时校验 baseUrl，解析不了的、带查询串或片段的与带用户名或密码的抛配置错误。插件在 baseUrl 后面拼路径，带查询串或
 * 片段时路径落进查询串或片段，请求地址是坏的；末尾只有一个 ? 时解析后查询串为空，拼出来照样是坏的，所以按原文判。带凭据
 * 的 URL fetch 拒发，凭据还会随报错与条目名称（WebUI 的模型下拉）显示出来；解析不了的无从判断有没有凭据，请求同样发不
 * 出去。消息不带 URL
 */
function checkBaseUrl(baseUrl: string): void {
  if (!URL.canParse(baseUrl)) {
    throw configError(t('baseUrlInvalid'));
  }
  if (/[?#]/.test(baseUrl)) {
    throw configError(t('baseUrlQuery'));
  }
  const { username, password } = new URL(baseUrl);
  if (username || password) {
    throw configError(t('baseUrlCredentials'));
  }
}

/**
 * 错误连同底层原因，写成一行（日志取 toSource）。fetch 网络失败的消息固定是「fetch failed」，真实原因（DNS、拒绝连接、TLS）
 * 在 cause 上；连 localhost 时两个地址族都失败，cause 是消息为空的 AggregateError，原因在它的子错误上
 */
function describeError(err: unknown): string | TextRef {
  const cause = err instanceof Error ? err.cause : undefined;
  const reasons: unknown[] = cause instanceof AggregateError ? cause.errors : cause instanceof Error ? [cause] : [];
  const detail = reasons.map(e => (e instanceof Error ? e.message : String(e))).join('; ');
  return detail ? t('withCause', { error: textOf(err), detail }) : textOf(err);
}

/** 常见状态码的一句提示 */
function statusHint(status: number): TextRef | undefined {
  if (status === 401 || status === 403) return t('hintAuth');
  if (status === 402) return t('hintPayment');
  if (status === 404) return t('hintNotFound');
  if (status === 429) return t('hintRateLimit');
  if (status >= 500) return t('hintUpstream');
  return undefined;
}

/**
 * 上游 JSON 错误体里的说明：OpenAI 风格的 error.message、Ollama 风格的 error 字符串，或顶层 message，折成一行并截断。
 * 不是 JSON、没有这些字段或说明是空白时返回空串
 */
function upstreamMessage(body: string): string {
  let data: { error?: string | { message?: unknown }; message?: unknown } | null;
  try {
    data = JSON.parse(body);
  } catch {
    return '';
  }
  const error = data?.error;
  const message =
    typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : data?.message;
  return typeof message === 'string' ? bodyExcerpt(message) : '';
}

/**
 * 非 2xx 应答的错误信息（会经 agent 发回会话）：状态码、常见状态码的一句提示与上游 JSON 里的说明；没有说明时
 * （不是 JSON 或没有说明字段）写「详情见日志」。这次请求写了思考字段（sent 是写进去的档位与模型）、端点回 400 或 422 时，
 * 末尾再写明模型、档位与怎么改；不按上游说明的字面去猜是不是思考字段的事。响应体本身只进日志，由调用方记
 */
function httpErrorMessage(
  provider: string,
  status: number,
  body: string,
  sent?: { model: string; level: string },
): TextRef {
  const hint = statusHint(status);
  const message = upstreamMessage(body);
  return textClauses([
    hint ? t('apiErrorHint', { provider, status, hint }) : t('apiError', { provider, status }),
    message ? t('upstreamMessage', { message }) : t('seeLogs'),
    ...(sent && (status === 400 || status === 422) ? [t('thinkingRejected', sent)] : []),
  ]);
}

// ===== 深度思考的档位 =====

/**
 * 一个思考档位写成的请求体字段：off 关思考，on 开思考、不指定强度，其余值开思考并作为强度（reasoning_effort）发。v4 系列
 * 不发 thinking 会保持开启，所以关也要明说
 */
function thinkingFields(level: string): Record<string, unknown> {
  if (level === 'off') return { thinking: { type: 'disabled' } };
  if (level === 'on') return { thinking: { type: 'enabled' } };
  return { thinking: { type: 'enabled' }, reasoning_effort: level };
}

// ===== 配置 schema =====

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
    default: 'https://api.deepseek.com',
    onInvalid: 'error',
    description: t('baseUrlDescription'),
  },
  customModels: {
    type: 'textarea',
    label: t('customModelsLabel'),
    default: '',
    description: t('customModelsDescription'),
  },
  discoverModels: {
    type: 'boolean',
    label: t('discoverModelsLabel'),
    default: true,
    description: t('discoverModelsDescription'),
  },
  modelCapabilities: {
    type: 'textarea',
    label: t('modelCapabilitiesLabel'),
    default: '',
    description: t('modelCapabilitiesDescription'),
  },
  providerCapabilities: {
    type: 'string',
    label: t('providerCapabilitiesLabel'),
    default: '',
    description: t('providerCapabilitiesDescription'),
  },
  timeout: {
    type: 'number',
    label: t('timeoutLabel'),
    default: 120,
    description: t('timeoutDescription'),
  },
  temperature: { type: 'number', label: t('temperatureLabel'), default: 0.7, description: t('temperatureDescription') },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    default: 8192,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 131072,
    description: t('contextLengthDescription'),
  },
  strictToolCalls: {
    type: 'boolean',
    label: t('strictToolCallsLabel'),
    default: false,
    description: t('strictToolCallsDescription'),
  },
  forceJsonOutput: {
    type: 'boolean',
    label: t('forceJsonOutputLabel'),
    default: false,
    description: t('forceJsonOutputDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'off, low, high, max',
    description: t('thinkingLevelsDescription'),
  },
  thinkingDefault: {
    type: 'string',
    label: t('thinkingDefaultLabel'),
    default: 'high',
    description: t('thinkingDefaultDescription'),
  },
  thinkingBackground: {
    type: 'string',
    label: t('thinkingBackgroundLabel'),
    default: 'off',
    description: t('thinkingBackgroundDescription'),
  },
});

// ===== 配置 =====

type DeepSeekConfig = ConfigOf<typeof configSchema>;

// ===== DeepSeek API 消息格式 =====

type APIMessageContent =
  | string
  | null
  | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;

interface APIMessage {
  role: string;
  content: APIMessageContent;
  reasoning_content?: string | null;
  tool_calls?: APIToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface APIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface APITool {
  type: 'function';
  function: {
    name: string;
    strict?: boolean;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface APIChatResponse {
  id: string;
  choices: Array<{
    message: {
      role: string;
      content: string | null;
      reasoning_content?: string | null;
      /** 有的中转站把思考放在这个字段 */
      reasoning?: string | null;
      tool_calls?: APIToolCall[];
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /**
     * 上下文缓存命中的输入 token 数（DeepSeek 自动硬盘缓存，无需请求侧声明）。
     * 命中部分按远低于常规输入的价格计费，故必须上报，否则无法评估缓存收益。
     * hit + miss = prompt_tokens。
     */
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
}

// ===== 消息角色归一化（前缀缓存关键） =====

/**
 * 把「首个非 system 消息之后」出现的所有 system 消息转为 user 角色，内容一律补一个 `[系统提示]` 标记，让模型知道这不是
 * 用户在说话。头部连续 system 区（人设/技能/摘要）原样保留。
 *
 * 原因：DeepSeek 渲染时把 messages 里**所有** system 消息提升合并到上下文最前部，与数组位置无关。于是刻意排在历史之后的
 * 每轮易变块（当前状态/焦点/检索材料等），渲染后实际落在 append-only 历史**之前**——内容每轮一变，历史整段前缀缓存作废，
 * 跨回合命中恒等于头部大小（实测 ~30%）；历史中段的通知（notice→system）同理，每来一条打断一次。转为 user 后按数组位置
 * 顺序渲染：头部稳定区+历史可跨回合命中，每轮材料真正落在决策点旁（实测同历史换尾块，system 形态命中 10112/62330，user
 * 形态命中 61184/61623）。
 */
export function normalizeSystemPlacement(messages: Message[]): Message[] {
  let leadingEnd = 0;
  while (leadingEnd < messages.length && messages[leadingEnd].role === 'system') leadingEnd++;
  return messages.map((m, i) => {
    if (i < leadingEnd || m.role !== 'system') return m;
    // 本轮指令块（proactive 代发任务、宿主通知、空闲开话题的提示）豁免：它必须以 system 呈现，转 user 模型会把它当成
    // 真实用户在指挥。代价是 DeepSeek 渲染时把它提到上下文最前部、离决策点远；这类回合低频，牺牲该轮缓存可接受。
    // injector 只存在于请求期构造的消息上，不会命中历史记录。
    const injector = m.metadata?.injector;
    if (typeof injector === 'string' && DIRECTIVE_KINDS.includes(injector)) return m;
    const content = m.content ?? '';
    // 空内容块保持原样，不产出「[系统提示] 」空壳 user 消息
    if (!content.trim()) return m;
    // 标记用换行拼接：块首若是 markdown 标题（# 开头），空格拼接会让 # 脱离行首失去语义
    return { ...m, role: 'user', content: `[系统提示]\n${content}` };
  });
}

// ===== DeepSeek 客户端（共享底层 fetch 封装，多个 ModelHandle 复用） =====

class DeepSeekClient {
  private apiKey: string;
  readonly baseUrl: string;
  private timeout: number;
  readonly temperature: number;
  readonly maxTokens: number;
  private strictToolCalls: boolean;
  private forceJsonOutput: boolean;
  private logger;

  /**
   * network 按本插件实例的出口连：连 baseUrl 的请求用 fetchFixed（连接器不设等响应头与读响应体的时限，timeout 是唯一的
   * 时限），取消息里网址形式的图片用 fetchUntrusted
   */
  constructor(
    config: DeepSeekConfig,
    logger: Logger,
    private readonly network: Network,
    private readonly activation: AbortSignal,
  ) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    // schema 中 timeout 单位为「秒」，存储为毫秒；0 或负数不限，超过定时器上限按上限计，报错里的秒数是生效的值（见 idleTimeout）
    this.timeout = Math.min(config.timeout * 1000, IDLE_TIMEOUT_MAX_MS);
    this.temperature = config.temperature;
    this.maxTokens = config.maxTokens;
    this.strictToolCalls = config.strictToolCalls;
    this.forceJsonOutput = config.forceJsonOutput;
    this.logger = logger;
  }

  /**
   * 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage。level 是这次写进请求的思考档位，
   * 不能调的模型没有、没写思考字段
   */
  private apiError(status: number, body: string, model: string, level: string | undefined): Error {
    this.logger.warn(`DeepSeek API 错误 (${status}): ${bodyExcerpt(body)}`);
    return new TextError(
      httpErrorMessage('DeepSeek', status, body, level === undefined ? undefined : { model, level }),
    );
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
   * 对话请求没拿到完整应答（fetch 或读响应体时抛出）：原始错误连同原因记 warn，超时、连不上与读应答途中连接断开（底层报
   * terminated）各换成一句说明，其它错误原样返回。调用方经 request.signal 中止时原样返回、不记日志，agent 按中止收尾；
   * 本插件停用或重载时中止的报中途停下，不记日志
   */
  private requestError(err: unknown, request: ChatModelRequest, startedAt: number): unknown {
    if (request.signal?.aborted) return err;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    this.logger.warn(`DeepSeek 请求失败 (耗时 ${Date.now() - startedAt}ms): ${toSource(describeError(err))}`);
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return new TextError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    }
    if (err instanceof TypeError && err.message === 'fetch failed') return new TextError(t('unreachable'));
    if (err instanceof TypeError && err.message === 'terminated') return new TextError(t('connectionLost'));
    return err;
  }

  /** 对话应答按 JSON 解析；不是 JSON 时截断后的应答体记 warn，抛出一行说明 */
  private parseJsonBody(status: number, text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      this.logger.warn(`DeepSeek 应答不是 JSON (${status}): ${bodyExcerpt(text)}`);
      throw new TextError(t('notJson', { status }));
    }
  }

  /**
   * 发现远端模型 id 列表。不可达、超时、非 2xx、响应不是 JSON 或不是模型列表时抛出，消息带 URL 与原因
   * （由调用方决定按空列表继续还是报错）；经 signal 中止时抛中止原因
   */
  async fetchRemoteModelIds(signal?: AbortSignal): Promise<string[]> {
    const url = `${this.baseUrl}/models`;
    try {
      // fetchFixed 的连接器不设等响应头的时限：不设这个超时，apply() 里的 await 会在「接连接不回包」的端点上一直停着，
      // 插件一直停在激活中
      const timeout = AbortSignal.timeout(10_000);
      const res = await this.network.fetchFixed(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText} - ${bodyExcerpt(body)}`);
      }
      // 先读成文本再解析：res.json() 的 SyntaxError 会把响应体开头连同换行带进消息
      const text = await res.text();
      let data: { data?: unknown } | null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new TextError(t('discoveryNotJson', { excerpt: bodyExcerpt(text) }));
      }
      const list = data?.data;
      if (!Array.isArray(list) || !list.every(m => typeof m?.id === 'string')) {
        throw new TextError(t('discoveryNotList', { excerpt: bodyExcerpt(JSON.stringify(data)) }));
      }
      return list.map(m => m.id);
    } catch (err) {
      signal?.throwIfAborted();
      throw new TextError(t('discoveryFailed', { url, error: describeError(err) }), { cause: err });
    }
  }

  /**
   * chat / chatStream 共用的请求体（两侧只差 stream 标志；分开写曾让两侧漂移）。level 是这次的思考档位，不能调的模型
   * 没有，不写思考字段
   */
  private async buildRequestBody(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
    stream: boolean,
  ): Promise<{ body: Record<string, unknown>; messages: APIMessage[]; tools?: APITool[] }> {
    const messages = await Promise.all(
      normalizeSystemPlacement(prepareLLMMessages(request.messages)).map(m => this.toAPIMessage(m, request)),
    );
    const tools = request.tools?.map(t => this.toAPITool(t));

    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: request.maxTokens ?? this.maxTokens,
    };
    if (stream) body.stream = true;

    // 档位已经 requestedThinking 核过；不能调的模型没有档位，不写思考字段
    if (level !== undefined) Object.assign(body, thinkingFields(level));
    // 思考模式下 temperature 不生效，只在不思考时带
    if (level === undefined || level === 'off') body.temperature = request.temperature ?? this.temperature;

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    // 强制 JSON 输出。带 tools 时必须不加 response_format：json_object 与 tool_calls 互斥会破坏工具循环，
    // 与配置说明一致：只对不带工具的请求生效。
    if (this.forceJsonOutput && !(tools && tools.length > 0)) {
      body.response_format = { type: 'json_object' };
    }
    return { body, messages, tools };
  }

  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    this.refuseIfClosed();
    const { body, messages, tools } = await this.buildRequestBody(model, request, level, false);

    this.logger.debug(
      `请求 DeepSeek${level ? ` (思考 ${level})` : ''}: ${body.model}, ${messages.length} 条消息, ${tools?.length ?? 0} 个工具`,
    );

    const startedAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await this.network.fetchFixed(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: idleTimeout(this.timeout, this.signalOf(request)).signal,
      });
      text = await response.text();
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }

    if (!response.ok) throw this.apiError(response.status, text, model, level);

    const data = this.parseJsonBody(response.status, text) as APIChatResponse;
    // 应答体是 null，choices 缺失、不是数组或为空，都报同一句，不去读不存在的属性
    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;

    if (!choice) {
      throw new TextError(t('emptyChoices'));
    }

    const parts = splitReasoning({
      content: choice.message.content,
      reasoning: choice.message.reasoning_content ?? choice.message.reasoning,
    });
    // 服务端没解析出工具调用时，模型的工具调用标记（DSML）会漏进正文：只剥离、不当调用执行（与流式分支对齐），
    // 工具调用只取服务端给的
    let cleanContent = parts.content;
    if (cleanContent) {
      const { sanitized, hadLeak } = stripLeakedSpecialTokens(cleanContent);
      if (hadLeak) {
        this.logger.warn(
          `DeepSeek 正文里漏出了 DSML 工具调用标记，已剥离（原长=${cleanContent.length} 净化后=${sanitized.length}）` +
            (choice.message.tool_calls?.length ? '' : '；服务端没给 tool_calls，这次的工具调用丢了'),
        );
      }
      cleanContent = sanitized;
    }

    const result: ChatResponse = {
      content: cleanContent || null,
      reasoningContent: parts.reasoning || undefined,
      finishReason: finishReasonOf(choice.finish_reason),
    };

    if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
      result.toolCalls = choice.message.tool_calls.map(tc => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.function.name,
          arguments: tc.function.arguments,
        },
      }));
    }

    if (data.usage) {
      result.usage = {
        promptTokens: data.usage.prompt_tokens,
        completionTokens: data.usage.completion_tokens,
        totalTokens: data.usage.prompt_tokens + data.usage.completion_tokens,
        cachedPromptTokens: data.usage.prompt_cache_hit_tokens,
      };
    }

    return result;
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    const { body, messages } = await this.buildRequestBody(model, request, level, true);

    this.logger.debug(`流式请求 DeepSeek${level ? ` (思考 ${level})` : ''}: ${body.model}, ${messages.length} 条消息`);

    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, this.signalOf(request));
    for await (const chunk of this.readStream(model, body, request, timer, level)) {
      timer.pause();
      yield chunk;
      timer.resume();
    }
  }

  /** 发出流式请求并逐段解析，timer 管这次请求的停顿超时，level 是这次写进请求的思考档位 */
  private async *readStream(
    model: string,
    body: Record<string, unknown>,
    request: ChatModelRequest,
    timer: ReturnType<typeof idleTimeout>,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    const reqStart = Date.now();
    // 守护：超过 15 秒还没拿到响应头，提示可能是网络/上游慢
    const slowConnectTimer = setTimeout(() => {
      this.logger.warn(`DeepSeek 连接慢：已等待 15s 仍未收到响应头 (url=${this.baseUrl}/chat/completions)`);
    }, 15_000);

    let response: Response;
    try {
      response = await this.network.fetchFixed(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: timer.signal,
      });
    } catch (err) {
      clearTimeout(slowConnectTimer);
      throw this.requestError(err, request, reqStart);
    }
    clearTimeout(slowConnectTimer);
    this.logger.debug(`DeepSeek 响应头到达: status=${response.status}, 耗时 ${Date.now() - reqStart}ms`);

    if (!response.ok) {
      const errorText = await response.text().catch((err: unknown) => {
        throw this.requestError(err, request, reqStart);
      });
      throw this.apiError(response.status, errorText, model, level);
    }

    const toolCallBuffers = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: ChatStreamChunk['finishReason'];
    let dsmlDetected = false;
    /**
     * 跨 chunk 尾缓冲：当当前 delta 末尾形如未闭合的 special token 起始片段
     * （`<` 或 `<｜...` 等），暂存到下一帧再判定，避免半截 DSML 起始已经
     * emit 给下游、等下一帧匹配上完整 DSML 时已经收不回来。
     */
    let pendingTail = '';
    const split = reasoningSplitter();

    /** 收尾交出拆分器与尾缓冲里留着的，[DONE] 与流意外结束两处共用：思考照交，正文在 DSML 泄漏之后不交 */
    function* leftover(): Generator<ChatStreamChunk> {
      const rest = split.end();
      const content = dsmlDetected ? '' : pendingTail + rest.content;
      pendingTail = '';
      if (content || rest.reasoning) yield { contentDelta: content, reasoningDelta: rest.reasoning };
    }

    /** 收尾组装 toolCalls，[DONE] 与流意外结束两处共用。只取服务端给的：漏进正文的工具调用标记只剥离、不当调用执行 */
    const finalizeToolCalls = (): ToolCall[] | undefined => {
      const toolCalls: ToolCall[] = [];
      for (const [, tc] of [...toolCallBuffers.entries()].sort((a, b) => a[0] - b[0])) {
        toolCalls.push({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } });
      }
      return toolCalls.length > 0 ? toolCalls : undefined;
    };

    if (!response.body) {
      throw new TextError(t('emptyBody'));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let firstChunkLogged = false;
    const streamStart = Date.now();
    // 守护：拿到响应头后 30 秒还没第一帧 SSE 数据，提示流停滞
    const streamStallTimer = setTimeout(() => {
      if (!firstChunkLogged) {
        this.logger.warn(`DeepSeek 流停滞：响应头已到但 30s 仍未收到首帧 SSE`);
      }
    }, 30_000);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstChunkLogged) {
          firstChunkLogged = true;
          clearTimeout(streamStallTimer);
          this.logger.debug(`DeepSeek 首帧到达: 耗时 ${Date.now() - streamStart}ms (从响应头算起)`);
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed?.startsWith('data: ')) continue;
          const payload = trimmed.slice(6);
          if (payload === '[DONE]') {
            // 流结束后尾缓冲已不可能是 DSML 起始（DSML 都没等到下一帧），按合法字符交出
            yield* leftover();
            yield { done: true, toolCalls: finalizeToolCalls(), finishReason };
            return;
          }

          try {
            const data = JSON.parse(payload);
            const chunk: ChatStreamChunk = {};

            // usage 与结束原因必须在 delta 守卫**之前**取：兼容端点可能把 usage 挂在 `choices: []` 的收尾帧上、把结束
            // 原因放在不带 delta 的末帧上，等到守卫之后再取整帧已被跳过。
            // （DeepSeek 自身把 usage 挂在带 delta 的帧上，本重排对它是无害冗余。）
            const reason = finishReasonOf(data.choices?.[0]?.finish_reason);
            if (reason) finishReason = reason;
            if (data.usage) {
              chunk.usage = {
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.prompt_tokens + data.usage.completion_tokens,
                cachedPromptTokens: data.usage.prompt_cache_hit_tokens,
              };
            }

            const delta = data.choices?.[0]?.delta;
            if (!delta) {
              if (chunk.usage) yield chunk; // 纯 usage 收尾帧照样上报
              continue;
            }

            const reasoningField = delta.reasoning_content ?? delta.reasoning;
            // 带生成内容的增量重新计时：留在尾缓冲里、DSML 泄漏后不交出的正文也算
            if (delta.content || reasoningField) timer.touch();
            const parts = split.push({ content: delta.content, reasoning: reasoningField });
            // 检测到 DSML 泄漏之后的正文不再交出
            if (parts.content && !dsmlDetected) {
              // 合并尾缓冲 + 本次拆出的正文作为本帧候选 emit 内容。可能是标记开头的尾巴都留在尾缓冲里，只在候选上找起始就够
              const candidate = pendingTail + parts.content;
              // 检测 DSML 起始标记。已知变体：
              //   - 单竖线（标准）：<｜DSML｜tool_calls>
              //   - 双竖线（畸形泄漏）：<｜｜DSML｜｜tool_calls>
              //   - 半角变体：<|DSML|...>
              // 使用 [｜|]+ 兼容任意数量的竖线
              const dsmlIdx = candidate.search(/<[｜|]+\s*DSML/);
              if (dsmlIdx !== -1) {
                dsmlDetected = true;
                this.logger.warn(
                  `DeepSeek 检测到 DSML 泄漏：模型 ${model} 把工具调用标记写进了正文，已剥离，之后的正文不交出`,
                );
                // 输出 DSML 之前的部分（如果有）
                const cleanDelta = candidate.slice(0, dsmlIdx);
                if (cleanDelta) chunk.contentDelta = cleanDelta;
                pendingTail = '';
              } else {
                // 未检测到完整 DSML：识别 candidate 尾部是否是"可能的 special token 起始"
                // - 形如 `<` 单独
                // - 形如 `<｜...` 或 `<|...`（即 special token 前缀，还未闭合 `>`）
                // 命中则把这段尾部留到下一帧再判，避免漏出半截 `<｜｜DS` 这种碎片
                const tailMatch = candidate.match(/<$|<[｜|]+[^<>]{0,20}$/);
                if (tailMatch) {
                  pendingTail = tailMatch[0];
                  const emitPart = candidate.slice(0, candidate.length - pendingTail.length);
                  if (emitPart) chunk.contentDelta = emitPart;
                } else {
                  pendingTail = '';
                  chunk.contentDelta = candidate;
                }
              }
            }
            if (parts.reasoning) chunk.reasoningDelta = parts.reasoning;

            // 累积工具调用；同一帧里有几个调用，进度就各报一次
            const progress: ToolCallProgress[] = [];
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                if (tc.function?.name || tc.function?.arguments) timer.touch();
                const idx = tc.index ?? 0;
                // 缓冲按位次建、只建一次：有的实现每帧都重发 id，重建会把已累积的 arguments 清空，
                // 拼出来只剩最后一帧，调用方必然解析失败
                if (tc.id && !toolCallBuffers.has(idx)) {
                  toolCallBuffers.set(idx, { id: tc.id, name: tc.function?.name ?? '', args: '' });
                }
                const entry = toolCallBuffers.get(idx);
                if (entry) {
                  if (tc.function?.name) entry.name = tc.function.name;
                  if (tc.function?.arguments) entry.args += tc.function.arguments;
                  progress.push({ index: idx, name: entry.name, charsAccumulated: entry.args.length });
                }
              }
            }

            if (chunk.contentDelta || chunk.reasoningDelta || chunk.usage) yield chunk;
            for (const toolCallProgress of progress) yield { toolCallProgress };
          } catch {
            /* skip malformed JSON */
          }
        }
      }
    } catch (err) {
      // 读流时超时或连接中断
      throw this.requestError(err, request, reqStart);
    } finally {
      clearTimeout(streamStallTimer);
      // cancel 而非仅 releaseLock：中止/提前退出时要主动关闭响应体。releaseLock 只是放锁，
      // 底层流仍开着——被打断的生成会让 undici 一直持有半读的响应与套接字，直到请求超时兜底
      // 才释放（本地慢生成时回合常被停下，这类残留一挂就是整个超时窗）。
      // cancel 自带放锁。三条退出路径的语义：读尽 EOF（done:true）→ 流已 closed，cancel 是
      // 真 no-op；收到终帧即 return（未读到 EOF）与消费方提前 break → cancel 中止残余响应体，
      // 这正是本修复要的「立即交还套接字」，代价是该连接不回 keep-alive 池。
      await reader.cancel().catch(() => {});
    }

    // 流意外结束（未见 [DONE]）也要交出留着的
    yield* leftover();
    yield { done: true, toolCalls: finalizeToolCalls(), finishReason };
  }

  /**
   * 交给模型服务的图：网址形式的经网络服务取回、内联成 data URL（见 fetchImageAsDataUrl），取不到的丢掉并告警，其余照原样。
   * requireImages 时一张都没留下就抛：图片就是全部内容，省掉它模型只能照着文字编。取图随这次请求的中止信号停下，中止时按
   * throwIfAborted 抛出
   */
  private async inlineImages(images: string[], request: ChatModelRequest): Promise<string[]> {
    const inlined = await Promise.all(
      images.map(async image => {
        if (!/^https?:\/\//i.test(image)) return image;
        try {
          return await fetchImageAsDataUrl(this.network.fetchUntrusted, image, this.signalOf(request));
        } catch (err) {
          this.throwIfAborted(request);
          this.logger.warn(`取不到图片，这张不交给模型: ${image}`, err);
          return undefined;
        }
      }),
    );
    const kept = inlined.filter(image => image !== undefined);
    if (kept.length === 0 && request.requireImages === true) {
      throw new TextError(t('imagesUnavailable', { count: images.length }));
    }
    return kept;
  }

  /**
   * 转换为 DeepSeek API 消息格式
   * 关键：在工具调用循环中保留 reasoning_content，
   * 但历史消息（从 memory 加载）不含 reasoning_content
   */
  private async toAPIMessage(msg: Message, request: ChatModelRequest): Promise<APIMessage> {
    // 调用方已经 prepareLLMMessages 处理过：role 已是 WellKnownRole，自定义 role / kind
    // 对应的前缀已拼接进 content。这里只需透传。
    const apiMsg: APIMessage = {
      role: toLLMRole(msg.role),
      content: msg.content ?? null,
    };

    // 多模态：图片只能放在 user 消息里，编成文字之后的 image_url 段（工具结果里的图 prepareLLMMessages 已挪到 user 消息上）
    const images =
      msg.images && msg.images.length > 0 && msg.role === 'user' ? await this.inlineImages(msg.images, request) : [];
    if (images.length > 0) {
      const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
      if (msg.content) {
        parts.push({ type: 'text', text: msg.content });
      }
      for (const img of images) {
        parts.push({ type: 'image_url', image_url: { url: img } });
      }
      apiMsg.content = parts;
    }

    // 传递思考内容给 API（工具调用循环中需要）
    if (msg.reasoningContent) {
      apiMsg.reasoning_content = msg.reasoningContent;
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      apiMsg.tool_calls = msg.toolCalls.map(tc => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.function.name,
          arguments: tc.function.arguments,
        },
      }));
    }

    if (msg.toolCallId) {
      apiMsg.tool_call_id = msg.toolCallId;
    }

    if (msg.name) {
      apiMsg.name = msg.name;
    }

    return apiMsg;
  }

  private toAPITool(tool: ToolDefinition): APITool {
    return {
      type: 'function',
      function: {
        name: tool.function.name,
        strict: this.strictToolCalls || tool.function.strict,
        description: tool.function.description,
        parameters: tool.function.parameters as Record<string, unknown>,
      },
    };
  }
}

// ===== 模型能力 =====

const { Chat, ToolCalling, Streaming, Thinking } = LLMCapabilities;

/** 单模型能力覆盖里没写的模型的能力：不按模型名猜。不收思考字段的模型在覆盖里写成不含 thinking 的 */
const DEFAULT_CAPABILITIES: LLMCapability[] = [Chat, ToolCalling, Streaming, Thinking];

// ===== 配置解析 =====

/** 解析自定义模型列表：支持逗号分隔和换行分隔；重复的 id 只留第一次出现的那个，登记与计数都按它 */
function parseCustomModels(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\n]/)
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * 解析能力覆盖 textarea：每行 `<modelId>: cap1,cap2,...`
 *
 * 按**最后一个**冒号切分：自定义 baseUrl 指向兼容网关时模型 id 可能自带冒号（如 `qwen3:8b`、
 * `xxx:free`），按首个冒号切会把 id 截断、能力段变成 `8b: chat`，这行覆盖永远不命中。
 * 能力名本身不含冒号，故末位冒号即分隔符。
 */
function parseModelCapabilities(raw: string): Map<string, LLMCapability[]> {
  const out = new Map<string, LLMCapability[]>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const modelId = trimmed.slice(0, colonIdx).trim();
    const caps = trimmed
      .slice(colonIdx + 1)
      .split(',')
      .map(s => s.trim())
      .filter(Boolean) as LLMCapability[];
    if (modelId && caps.length > 0) out.set(modelId, caps);
  }
  return out;
}

/** 解析适配器级别默认能力（逗号/空格/换行分隔） */
function parseProviderCapabilities(raw: string): LLMCapability[] {
  return raw
    .split(/[,\s\n]/)
    .map(s => s.trim())
    .filter(Boolean) as LLMCapability[];
}

// ===== Per-model handle：每个 model 独立的 LLMModel entry =====

class DeepSeekModelHandle implements LLMModel {
  constructor(
    private client: DeepSeekClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly maxOutputTokens: number,
    /** 该 model 的能力元数据（供 media 发现/下拉展示读取，非 DI 选择机制）。 */
    readonly capabilities: readonly LLMCapability[],
    /** 能思考的模型才有：档位取实例配置 */
    readonly thinking?: ThinkingLevels,
  ) {}

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    return this.client.chat(this.id, request, requestedThinking(this, request));
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this.id, request, requestedThinking(this, request));
  }
}

// ===== 插件定义 =====

const uses = { config, logger, lifecycle, provide, events, network, reach: optional(reach) };
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-deepseek',
  displayName: 'DeepSeek',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: registerModels,
});

async function registerModels({ config, logger, lifecycle, provide, events, network, reach }: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const customModels = parseCustomModels(cfg.customModels);
  const modelCapabilities = parseModelCapabilities(cfg.modelCapabilities);
  const providerCapabilities = parseProviderCapabilities(cfg.providerCapabilities);

  checkBaseUrl(cfg.baseUrl);
  // 服务在本机时登记端口给触及，会话里的命令在沙箱里拒连
  const port = loopbackPort(cfg.baseUrl);
  if (port !== undefined) reach.use.guardLocalPort(port);
  const thinking = thinkingLevelsOf({
    levels: cfg.thinkingLevels,
    default: cfg.thinkingDefault,
    background: cfg.thinkingBackground,
  });
  if (!cfg.discoverModels && customModels.length === 0) {
    throw missingConfigError('customModels', t('customModelsRequired'));
  }

  const client = new DeepSeekClient(cfg, logger.use, network.use, lifecycle.use.signal);

  // 探测远端 + 合并自定义模型。停用或停机时中止探测（中止即抛出）；发现失败按未发现远端模型继续，customModels
  // 照常注册；关闭模型发现时只注册 customModels。发现失败只留消息：消息里已带 URL 与原因（cause 也内联在内），
  // err 交给 logger 会按因果链把原因再记一遍
  let discoveryError: string | TextRef | undefined;
  const remoteIds = cfg.discoverModels
    ? await client.fetchRemoteModelIds(lifecycle.use.signal).catch((err: unknown) => {
        discoveryError = textOf(err);
        return [];
      })
    : [];
  lifecycle.use.signal.throwIfAborted();
  const remoteSet = new Set(remoteIds);
  for (const cm of customModels) {
    if (remoteSet.has(cm)) {
      logger.use.warn(`自定义模型 "${cm}" 与自动发现的模型重复，请在配置中去重`);
    }
  }
  const allModelIds = [...remoteIds, ...customModels.filter(id => !remoteSet.has(id))];

  // 一个模型都没有时抛配置错误，原因成为实例的错误信息；不抛的话插件照常激活、显示在运行，却什么都不提供。
  // 提示写在原因之前：原因里可能带着一段响应体
  if (allModelIds.length === 0) {
    throw configError(
      discoveryError
        ? t('noModelsDiscoveryFailed', { error: discoveryError })
        : t('noModels', { baseUrl: cfg.baseUrl }),
    );
  }
  if (discoveryError) logger.use.warn(`启动时只注册 customModels 里的模型；${toSource(discoveryError)}`);

  const baseLabel = `DeepSeek (${cfg.baseUrl.replace(/^https?:\/\//, '')})`;

  // 为每个 model 注册独立的 LLMModel entry
  for (const modelId of allModelIds) {
    const capabilities = [
      ...new Set([...providerCapabilities, ...(modelCapabilities.get(modelId) ?? DEFAULT_CAPABILITIES)]),
    ];
    const handle = new DeepSeekModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      cfg.contextLength,
      cfg.maxTokens,
      capabilities,
      capabilities.includes(Thinking) ? thinking : undefined,
    );
    provide.use(llm, metered(handle, events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
  }

  logger.use.info(
    !cfg.discoverModels
      ? `未开启模型发现: ${cfg.baseUrl}，注册 customModels 里的 ${allModelIds.length} 个 model entry`
      : discoveryError
        ? `模型发现失败: ${cfg.baseUrl}，注册 customModels 里的 ${allModelIds.length} 个 model entry`
        : `已连接: ${cfg.baseUrl}，注册 ${allModelIds.length} 个 model entry`,
  );
}
