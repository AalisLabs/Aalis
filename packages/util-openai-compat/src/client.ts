// OpenAI 兼容的对话客户端：/chat/completions 的请求、流式解析与报错，/models 的模型发现。服务之间的差异由 Dialect 给
import type { ChatModelRequest, ChatResponse, ChatStreamChunk, ToolCallProgress } from '@aalis/api-llm';
import {
  acceptToolId,
  copyToolCall,
  errorDetail,
  fetchImageAsDataUrl,
  finishReasonOf,
  hasText,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  imageCount,
  incompleteStream,
  isFunctionCallType,
  isNonBlank,
  isResponseIndex,
  isResponseObject,
  networkFailure,
  readToolCalls,
  reasoningSplitter,
  requestSignal,
  responseErrors,
  responseLines,
  responseText,
  splitReasoning,
  statusHint,
  TransientError,
  tokenUsage,
} from '@aalis/api-llm';
import type { Network } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { prepareLLMMessages } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

// ===== 使用方给的配置与服务差异 =====

/** 两家插件共有的配置项（parseConfig 读出的值） */
export interface CompatConfig {
  /** 不填时不发 Authorization */
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly customModels: string;
  readonly discoverModels: boolean;
  readonly modelCapabilities: string;
  readonly providerCapabilities: string;
  /** 停顿超时（秒） */
  readonly timeout: number;
  readonly maxTokens: number;
  readonly contextLength: number;
  readonly thinkingLevels: string;
  readonly thinkingDefault: string;
  readonly thinkingBackground: string;
}

/** 应答里的 usage：各家共有的字段。前缀缓存的命中量各家写在不同的字段，由 {@link Dialect.cachedTokens} 读 */
export interface APIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  /** 输出里思考用的 token 数（思考模型才报） */
  completion_tokens_details?: { reasoning_tokens?: number };
}

/** 正文的流式后处理，一次流式请求一份 */
export interface StreamFilter {
  /** 拆出思考之后的一段正文，交回这一段要交出的 */
  push(delta: string): string;
  /** 收尾：拆分器留着的正文，交回连同自己留着的要交出的 */
  end(rest: string): string;
}

/** 一家服务与 OpenAI 的写法不同的地方 */
export interface Dialect {
  /** 日志与报错里称呼服务的名字 */
  readonly provider: string;
  /** 条目显示名的开头：`<label> (<baseUrl 去掉协议>) / <模型 id>`；模型列表刷新的日志也用它 */
  readonly label: string;
  /** 输出上限写进的字段 */
  readonly maxTokensParam: string;
  /** 这次的思考档位写成的请求体字段；只在模型有档位时调 */
  thinking(level: string): Record<string, unknown>;
  /**
   * 请求体里由服务定的其余字段（温度、输出格式等）。level 是这次的思考档位，不能调的模型没有；stream 是不是流式；
   * tools 是不是带了工具
   */
  fields(
    level: string | undefined,
    request: ChatModelRequest,
    options: { stream: boolean; tools: boolean },
  ): Record<string, unknown>;
  /** 消息里的思考写成 reasoning_content 交回去（工具调用循环里要带） */
  readonly sendsReasoning?: boolean;
  /** 工具定义一律按 strict 发；不开时沿用各工具自己声明的 */
  readonly strictTools?: boolean;
  /** usage 里前缀缓存命中的输入 token 数 */
  cachedTokens(usage: APIUsage): number | undefined;
  /**
   * 拆出思考之后的正文的后处理：非流式整段过 whole（toolCalls 是服务端给没给工具调用），流式每次请求经 stream 取一份；
   * 不给时照原样交出
   */
  readonly content?: {
    whole(content: string, toolCalls: boolean): string;
    stream(model: string): StreamFilter;
  };
  /** 写了思考字段、端点回 400 或 422 时接在报错末尾的一句：写明模型、档位与怎么改 */
  thinkingRejected(sent: { model: string; level: string }): TextRef;
  /** 开着模型发现时，模型条目带 refresh（重新发现并增删条目） */
  readonly refreshable?: boolean;
}

// ===== 错误解析 =====

const { bodyExcerpt, upstreamMessage } = responseErrors(truncateChars);
function describeError(err: unknown) {
  const detail = errorDetail(err);
  return detail ? t('withCause', { error: textOf(err), detail }) : textOf(err);
}
/**
 * 非 2xx 应答的错误信息（会经 agent 发回会话）：状态码、常见状态码的一句提示与上游 JSON 里的说明；没有说明时
 * （不是 JSON 或没有说明字段）写「详情见日志」。这次请求写了思考字段（thinkingRejected 是这时接在末尾的那句）、端点回 400
 * 或 422 时，末尾再写明模型、档位与怎么改；不按上游说明的字面去猜是不是思考字段的事。响应体本身只进日志，由调用方记
 */
function httpErrorMessage(provider: string, status: number, body: string, thinkingRejected?: TextRef): TextRef {
  const key = statusHint(status);
  const hint = key && t(key);
  const message = upstreamMessage(body);
  return textClauses([
    hint ? t('apiErrorHint', { provider, status, hint }) : t('apiError', { provider, status }),
    message ? t('upstreamMessage', { message }) : t('seeLogs'),
    ...(thinkingRejected && (status === 400 || status === 422) ? [thinkingRejected] : []),
  ]);
}

// ===== 线上格式 =====

type APIMessageContent =
  | string
  | null
  | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;

interface APIMessage {
  role: string;
  content: APIMessageContent;
  reasoning_content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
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
  error?: unknown;
  choices: Array<{
    message: {
      content: string | null;
      /** 兼容端点与中转站给的思考，写在这两个字段之一 */
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: string;
  }>;
  usage?: APIUsage;
}

/** 流式正文不做后处理时：照原样交出 */
const PASS_THROUGH: StreamFilter = { push: delta => delta, end: rest => rest };

// ===== 客户端（不是 service，只是底层 fetch 封装，多个模型句柄共用） =====

async function* eventsOf(lines: AsyncIterable<string>) {
  let data: string[] = [];
  for await (const line of lines) {
    if (!line) {
      if (data.length) yield data.join('\n');
      data = [];
    } else if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.trimStart().startsWith('{')) yield line;
  }
  if (data.length) yield data.join('\n');
}

export class CompatClient {
  private readonly baseUrl: string;
  /** 停顿超时（毫秒） */
  private readonly timeout: number;

  /**
   * network 按使用方这个插件实例的出口连：连 baseUrl 的请求用 fetchFixed（连接器不设等响应头与读响应体的时限，timeout 是
   * 唯一的时限），取消息里网址形式的图片用 fetchUntrusted。activation 是使用方这次激活的中止信号
   */
  constructor(
    private readonly config: CompatConfig,
    private readonly dialect: Dialect,
    private readonly logger: Logger,
    private readonly network: Network,
    private readonly activation: AbortSignal,
  ) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    // 配置里 timeout 单位为「秒」，存储为毫秒；0 或负数不限，超过定时器上限按上限计，报错里的秒数是生效的值（见 idleTimeout）
    this.timeout = Math.min(config.timeout * 1000, IDLE_TIMEOUT_MAX_MS);
  }

  /** 请求头：没有 apiKey 时不发 Authorization */
  private get headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) h.Authorization = `Bearer ${this.config.apiKey}`;
    return h;
  }

  /**
   * 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage，5xx 报成可以重发的 TransientError。level 是
   * 这次写进请求的思考档位，不能调的模型没有、没写思考字段
   */
  private apiError(status: number, body: string, model: string, level: string | undefined): Error {
    const { provider } = this.dialect;
    this.logger.warn(`${provider} API 错误 (${status}): ${bodyExcerpt(body)}`);
    const Failure = status >= 500 ? TransientError : TextError;
    const rejected = level === undefined ? undefined : this.dialect.thinkingRejected({ model, level });
    return new Failure(httpErrorMessage(provider, status, body, rejected));
  }

  /** 上游在应答流里报的错：整帧摘录记 warn，抛出带上游说明的一行，没有说明时写详情见日志 */
  private streamError(frame: string): Error {
    const { provider } = this.dialect;
    this.logger.warn(`${provider} 应答流里报错: ${bodyExcerpt(frame)}`);
    const message = upstreamMessage(frame);
    return new TextError(
      textClauses([t('streamError', { provider }), message ? t('upstreamMessage', { message }) : t('seeLogs')]),
    );
  }

  /** 使用方已停用或重载（停用之后还拿着旧句柄发来的请求）：不发，报插件已停用或重载、这次请求没有发出 */
  private refuseIfClosed(): void {
    if (this.activation.aborted) throw new TextError(t('pluginClosed', { provider: this.dialect.provider }));
  }

  /** 这次请求已中止时抛出：调用方中止的抛它的中止原因，使用方停用或重载的报中途停下 */
  private throwIfAborted(request: ChatModelRequest): void {
    request.signal?.throwIfAborted();
    if (this.activation.aborted) throw new TextError(t('pluginStopped', { provider: this.dialect.provider }));
  }

  /**
   * 对话请求没拿到完整应答（fetch 或读响应体时抛出）：原始错误连同原因记 warn，超时、连不上与读应答途中连接断开（底层报
   * terminated）各换成一句说明、报成可以重发的 TransientError，其它错误原样返回。调用方经 request.signal 中止时原样返回、
   * 不记日志，agent 按中止收尾；使用方停用或重载时中止的报中途停下，不记日志
   */
  private requestError(err: unknown, request: ChatModelRequest, startedAt: number): unknown {
    const { provider } = this.dialect;
    if (request.signal?.aborted) return err;
    if (this.activation.aborted) return new TextError(t('pluginStopped', { provider }));
    this.logger.warn(`${provider} 请求失败 (耗时 ${Date.now() - startedAt}ms): ${toSource(describeError(err))}`);
    const key = networkFailure(err);
    if (key === 'requestTimeout') return new TransientError(t(key, { provider, seconds: this.timeout / 1000 }));
    if (key) return new TransientError(t(key, { provider }));
    return err;
  }

  /** 对话应答按 JSON 解析；不是 JSON 时截断后的应答体记 warn，抛出一行说明 */
  private parseJsonBody(status: number, text: string): unknown {
    const { provider } = this.dialect;
    try {
      return JSON.parse(text);
    } catch {
      this.logger.warn(`${provider} 应答不是 JSON (${status}): ${bodyExcerpt(text)}`);
      throw new TextError(t('notJson', { provider, status }));
    }
  }

  /**
   * 发现远端模型 id 列表。不可达、超时、非 2xx、响应不是 JSON 或不是模型列表时抛出，消息带 URL 与原因
   * （由调用方决定按空列表继续还是报错）；经 signal 中止时抛中止原因
   */
  async fetchRemoteModelIds(): Promise<string[]> {
    const url = `${this.baseUrl}/models`;
    try {
      // fetchFixed 的连接器不设等响应头的时限：不设这个超时，apply() 里的 await 会在「接连接不回包」的端点上一直停着，
      // 插件一直停在激活中
      const timeout = AbortSignal.timeout(10_000);
      const res = await this.network.fetchFixed(url, {
        headers: this.headers,
        signal: AbortSignal.any([timeout, this.activation]),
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
      if (!Array.isArray(list) || !list.every(m => isNonBlank(m?.id))) {
        throw new TextError(t('discoveryNotList', { excerpt: bodyExcerpt(JSON.stringify(data)) }));
      }
      return list.map(m => m.id);
    } catch (err) {
      this.activation.throwIfAborted();
      throw new TextError(t('discoveryFailed', { url, error: describeError(err) }), { cause: err });
    }
  }

  /**
   * chat / chatStream 共用的请求体（流式差异字段由方言提供）。level 是这次的思考档位，不能调的模型
   * 没有，不写思考字段
   */
  private async buildRequestBody(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
    stream: boolean,
  ): Promise<{ body: Record<string, unknown>; messages: APIMessage[]; tools: APITool[] }> {
    const prepared = prepareLLMMessages(request.messages);
    const messages = await Promise.all(prepared.map(m => this.toAPIMessage(m, request)));
    if (
      request.requireImages &&
      !messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type === 'image_url'))
    )
      throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    const tools = request.tools?.map(tool => this.toAPITool(tool)) ?? [];

    const body: Record<string, unknown> = {
      model,
      messages,
      // 输出上限缺省回退到配置的 maxTokens，不写死字面量（遵守 llm-api 契约）
      [this.dialect.maxTokensParam]: request.maxTokens ?? this.config.maxTokens,
      ...this.dialect.fields(level, request, { stream, tools: tools.length > 0 }),
    };
    if (stream) body.stream = true;
    // 档位已经 requestedThinking 核过；不能调的模型没有档位，不写思考字段
    if (level !== undefined) Object.assign(body, this.dialect.thinking(level));
    if (tools.length > 0) {
      body.tools = tools;
      if (request.toolChoice) body.tool_choice = request.toolChoice;
    }
    return { body, messages, tools };
  }

  /** 应答里的 usage 换成契约的用量 */
  private usageOf(usage: APIUsage) {
    return tokenUsage(
      usage.prompt_tokens,
      usage.completion_tokens,
      this.dialect.cachedTokens(usage),
      usage.completion_tokens_details?.reasoning_tokens,
      usage.total_tokens,
    );
  }

  /** level 是这次的思考档位，不能调的模型没有，不写思考字段 */
  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    this.refuseIfClosed();
    const { body, messages, tools } = await this.buildRequestBody(model, request, level, false);

    this.logger.debug(
      `请求 ${this.dialect.provider}${level ? ` (思考 ${level})` : ''}: ${model}, ${messages.length} 条消息, ${tools.length} 个工具`,
    );

    const startedAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await this.network.fetchFixed(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: idleTimeout(this.timeout, requestSignal(request, this.activation)).signal,
      });
      text = await responseText(response, requestSignal(request, this.activation));
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }

    if (!response.ok) throw this.apiError(response.status, text, model, level);

    const data = this.parseJsonBody(response.status, text) as APIChatResponse;
    // 应答体是 null，choices 缺失、不是数组或为空，都报同一句，不去读不存在的属性
    if (data?.error) throw this.streamError(text);
    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;

    if (!choice) {
      throw new TextError(t('emptyChoices', { provider: this.dialect.provider }));
    }

    if (!isResponseObject(choice.message)) throw incompleteStream();
    const calls = readToolCalls(choice.message.tool_calls);
    const hasCalls = Boolean(calls?.length);
    const parts = splitReasoning({
      content: choice.message.content,
      reasoning: choice.message.reasoning_content ?? choice.message.reasoning,
    });
    const content =
      parts.content && this.dialect.content ? this.dialect.content.whole(parts.content, hasCalls) : parts.content;

    const result: ChatResponse = {
      content: content || null,
      reasoningContent: parts.reasoning || undefined,
      finishReason: finishReasonOf(choice.finish_reason),
    };

    if (hasCalls) result.toolCalls = calls;
    if (data.usage) result.usage = this.usageOf(data.usage);

    return result;
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    const { body, messages } = await this.buildRequestBody(model, request, level, true);

    this.logger.debug(
      `流式请求 ${this.dialect.provider}${level ? ` (思考 ${level})` : ''}: ${model}, ${messages.length} 条消息`,
    );

    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, requestSignal(request, this.activation));
    for await (const chunk of this.readStream(model, body, request, timer, level)) {
      timer.pause();
      yield chunk;
      this.throwIfAborted(request);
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
    const { provider } = this.dialect;
    const reqStart = Date.now();
    // 守护：超过 15 秒还没拿到响应头，提示可能是网络/上游慢
    const slowConnectTimer = setTimeout(() => {
      this.logger.warn(`${provider} 连接慢：已等待 15s 仍未收到响应头 (url=${this.baseUrl}/chat/completions)`);
    }, 15_000);

    let response: Response;
    try {
      response = await this.network.fetchFixed(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: timer.signal,
      });
    } catch (err) {
      clearTimeout(slowConnectTimer);
      throw this.requestError(err, request, reqStart);
    }
    clearTimeout(slowConnectTimer);
    this.logger.debug(`${provider} 响应头到达: status=${response.status}, 耗时 ${Date.now() - reqStart}ms`);

    if (!response.ok) {
      const errorText = await responseText(response, requestSignal(request, this.activation)).catch((err: unknown) => {
        throw this.requestError(err, request, reqStart);
      });
      throw this.apiError(response.status, errorText, model, level);
    }

    const ids = new Set<string>();
    const toolCallBuffers = new Map<number, { id: string; name: string; args: string; index: number }>();
    let finishReason: ChatStreamChunk['finishReason'];
    const split = reasoningSplitter();
    const filter = this.dialect.content?.stream(model) ?? PASS_THROUGH;

    if (!response.body) {
      throw new TextError(t('emptyBody', { provider }));
    }
    const streamStart = Date.now();
    const stall = setTimeout(() => this.logger.warn(`${provider} 流停滞：响应头已到但 30s 仍未收到首帧 SSE`), 30000);
    try {
      const lines = responseLines(response.body, () => {
        clearTimeout(stall);
        this.logger.debug(`${provider} 首帧到达: 耗时 ${Date.now() - streamStart}ms (从响应头算起)`);
      });
      for await (const payload of eventsOf(lines)) {
        timer.signal.throwIfAborted();
        if (payload.trim() === '[DONE]') {
          const rest = split.end();
          const content = filter.end(rest.content);
          if (content || rest.reasoning) yield { contentDelta: content, reasoningDelta: rest.reasoning };
          const calls: ToolCall[] = [];
          for (const tc of toolCallBuffers.values()) {
            if (!tc.id || !tc.name) throw incompleteStream();
            calls.push({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } });
          }
          yield { done: true, toolCalls: calls.length ? calls : undefined, finishReason };
          return;
        }
        const data = this.parseJsonBody(response.status, payload) as {
          error?: unknown;
          choices?: Array<{
            finish_reason?: string;
            delta?: {
              content?: string;
              reasoning?: string;
              reasoning_content?: string;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                type?: string;
                function?: Partial<ToolCall['function']>;
              }>;
            };
          }>;
          usage?: APIUsage;
        };
        if (data?.error) throw this.streamError(payload);
        if (data?.choices === undefined ? !data?.usage : !Array.isArray(data.choices)) throw incompleteStream();
        const chunk: ChatStreamChunk = {};
        const choice = data.choices?.[0];
        finishReason = finishReasonOf(choice?.finish_reason) ?? finishReason;
        if (data.usage) chunk.usage = this.usageOf(data.usage);
        const progress: ToolCallProgress[] = [];
        const delta = choice?.delta;
        if (delta !== undefined) {
          if (!isResponseObject(delta) || (delta.tool_calls !== undefined && !Array.isArray(delta.tool_calls)))
            throw incompleteStream();
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (hasText(delta.content) || hasText(reasoning)) timer.touch();
          const parts = split.push({ content: delta.content, reasoning });
          if (parts.content) {
            const content = filter.push(parts.content);
            if (content) chunk.contentDelta = content;
          }
          if (parts.reasoning) chunk.reasoningDelta = parts.reasoning;
          for (const tc of delta.tool_calls ?? []) {
            if (!isResponseObject(tc) || !isFunctionCallType(tc.type)) throw incompleteStream();
            let { index } = tc;
            if (index !== undefined && !isResponseIndex(index)) throw incompleteStream();
            if (index === undefined && toolCallBuffers.size < 2) index = toolCallBuffers.keys().next().value ?? 0;
            if (index === undefined && tc.id)
              for (const [key, call] of toolCallBuffers) {
                if (call.id !== tc.id) continue;
                index = key;
                break;
              }
            if (index === undefined) throw incompleteStream();
            const entry = toolCallBuffers.get(index) ?? { id: '', name: '', args: '', index: toolCallBuffers.size };
            if (tc.id !== undefined && tc.id !== entry.id) {
              if (entry.id) throw incompleteStream();
              acceptToolId(ids, tc.id);
              entry.id = tc.id;
            }
            const fn = tc.function;
            if (fn !== undefined) {
              if (!isResponseObject(fn)) throw incompleteStream();
              const named = fn.name !== undefined && fn.name !== entry.name;
              if (named) {
                if (entry.name || !isNonBlank(fn.name)) throw incompleteStream();
                entry.name = fn.name;
              }
              if (fn.arguments !== undefined) {
                if (typeof fn.arguments !== 'string') throw incompleteStream();
                entry.args += fn.arguments;
              }
              if (named || fn.arguments) {
                timer.touch();
                progress.push({ index: entry.index, name: entry.name, charsAccumulated: entry.args.length });
              }
            }
            toolCallBuffers.set(index, entry);
          }
        }
        if (chunk.contentDelta || chunk.reasoningDelta || chunk.usage) yield chunk;
        for (const toolCallProgress of progress) yield { toolCallProgress };
      }
      throw incompleteStream();
    } catch (err) {
      throw this.requestError(err, request, reqStart);
    } finally {
      clearTimeout(stall);
    }
  }

  /**
   * 图片地址去掉首尾空白，跳过空地址和空的 base64 数据。网址经网络服务取回并内联成 data URL，取不到的丢掉并告警。
   * 取图随请求中止。组装完整请求后再按 requireImages 检查图片总数。
   */
  private async inlineImages(images: string[], request: ChatModelRequest): Promise<string[]> {
    const inlined = await Promise.all(
      images.map(async raw => {
        const image = raw.trim();
        if (!image || /^data:[^,]*;base64,$/i.test(image)) return undefined;
        if (!/^https?:\/\//i.test(image)) return image;
        try {
          return await fetchImageAsDataUrl(this.network.fetchUntrusted, image, requestSignal(request, this.activation));
        } catch (err) {
          this.throwIfAborted(request);
          this.logger.warn(`取不到图片，这张不交给模型: ${image}`, err);
          return undefined;
        }
      }),
    );
    return inlined.filter(image => image !== undefined);
  }

  /**
   * 转成线上的消息格式。调用方已经 prepareLLMMessages 处理过：role 已是 WellKnownRole，自定义 role 与 kind 的前缀已拼进
   * content
   */
  private async toAPIMessage(msg: Message, request: ChatModelRequest): Promise<APIMessage> {
    const apiMsg: APIMessage = {
      role: msg.role,
      content: msg.content,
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

    if (this.dialect.sendsReasoning && msg.reasoningContent) {
      apiMsg.reasoning_content = msg.reasoningContent;
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      apiMsg.tool_calls = msg.toolCalls.map(copyToolCall);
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
        strict: this.dialect.strictTools || tool.function.strict,
        description: tool.function.description,
        parameters: tool.function.parameters as Record<string, unknown>,
      },
    };
  }
}
