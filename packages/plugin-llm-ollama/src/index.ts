import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import type { ChatModelRequest, ChatResponse, ChatStreamChunk, LLMCapability } from '@aalis/api-llm';
import {
  type APIUsage,
  acceptToolId,
  compatUsage,
  copyToolCall,
  describeError,
  fetchImageAsDataUrl,
  firstChoice,
  hasResponseError,
  hasText,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  imageCount,
  incompleteStream,
  isNonBlank,
  isResponseObject,
  isTransient,
  LLMCapabilities,
  llm,
  ModelHandle,
  metered,
  networkFailure,
  parseModelCapabilities,
  parseModels,
  parseProviderCapabilities,
  providerHttp,
  readFinishReason,
  readToolCalls,
  reasoningSplitter,
  requestSignal,
  responseLines,
  responseText,
  retrying,
  serialRefresh,
  splitReasoning,
  statusFailure,
  TransientError,
  thinkingLevelsOf,
  tokenUsage,
  toolArgumentsObject,
} from '@aalis/api-llm';
import { type Network, network } from '@aalis/api-network';
import { type ProcessService, processService } from '@aalis/api-process';
import type { ToolDefinition } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { laterSystemAsUser, prepareLLMMessages } from '@aalis/schema-message';
import { modelListKeeper, withCustomModels } from '@aalis/util-openai-compat';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

const { bodyExcerpt, upstreamMessage, httpErrorMessage, discoverIds } = providerHttp(t, truncateChars);

const configSchema = defineConfig({
  baseUrl: {
    type: 'string',
    label: t('baseUrlLabel'),
    default: 'http://localhost:11434',
    format: 'base-url',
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
    // 回复与系统提示、工具、历史共用上下文窗口：缺省的 32768 里回复占四分之一，自带的后台抽取写得下也读得下
    default: 8192,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 32768,
    description: t('contextLengthDescription'),
  },
  keepAlive: {
    type: 'string',
    label: t('keepAliveLabel'),
    default: '5m',
    // 原样作为字符串发出，Ollama 按 Go 的时长写法解析：带单位的一段或几段，或单独的 0；无单位的数解析不了
    pattern: '^[-+]?(0|((\\d+(\\.\\d*)?|\\.\\d+)(ns|us|µs|μs|ms|s|m|h))+)$',
    onInvalid: 'error',
    description: t('keepAliveDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'off, on',
    description: t('thinkingLevelsDescription'),
  },
  thinkingDefault: {
    type: 'string',
    label: t('thinkingDefaultLabel'),
    default: 'on',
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

type OllamaConfig = ConfigOf<typeof configSchema>;

// ===== Ollama API 消息格式 =====

interface OllamaMessage {
  role: string;
  content: string;
  thinking?: string;
  images?: string[];
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
  tool_call_id?: string;
}

interface OllamaToolCall {
  id?: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

interface OllamaChatResponse {
  /** 中途出错时流里只有这一项 */
  error?: unknown;
  message: {
    content: string;
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  done_reason?: string | null;

  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * 两个接口共用的消息归一：role 归一、按种类加前缀，开头之外的 system 写成 user 的一段。Ollama 自己的模板多半把各处的 system 合成
 * 一段写在最前面，llama3.1、mistral 等还只在最后一条是 user 或工具结果时才写出「轮到助手」
 */
const toWire = (messages: Message[]) => laterSystemAsUser(prepareLLMMessages(messages));

const nativeCall = (tc: OllamaToolCall) => ({
  id: tc.id,
  function: { name: tc.function.name, arguments: JSON.stringify(tc.function.arguments) },
});

/** 收齐调用后只给缺少编号的调用分配编号，整次回复的编号不能重复。 */
function finalizeToolCalls(calls: ReturnType<typeof nativeCall>[] | undefined): ToolCall[] | undefined {
  if (!calls?.length) return undefined;
  const ids = new Set<string>();
  return calls.map(({ id, function: fn }, i) => {
    if (id === undefined) id = `call_ollama_${Date.now()}_${i}`;
    acceptToolId(ids, id);
    return { id, type: 'function', function: fn };
  });
}

/** 原生应答的用量：Ollama 的计数为 0 时不写这一项，缺的按 0 记；写了的照别的服务商一样由 tokenUsage 核 */
function nativeUsage({ prompt_eval_count, eval_count }: OllamaChatResponse): ChatResponse['usage'] {
  return tokenUsage(prompt_eval_count ?? 0, eval_count ?? 0);
}

// ===== Ollama 客户端（共享底层 fetch 封装，多个 ModelHandle 复用） =====

const hasAudio = (request: ChatModelRequest) => request.messages.some(m => m.audios?.length);

function checkMessage(data: OllamaChatResponse, stream: boolean) {
  if (!isResponseObject(data) || (data.done !== undefined && typeof data.done !== 'boolean')) throw incompleteStream();
  const { message, done } = data;
  if (stream && done && message === undefined) return;
  if (!stream && done === false) throw incompleteStream();
  if (!isResponseObject(message)) throw incompleteStream();
  const calls = message.tool_calls;
  if (
    calls !== undefined &&
    (!Array.isArray(calls) ||
      calls.some(c => !isNonBlank(c?.function?.name) || !isResponseObject(c.function.arguments)))
  )
    throw incompleteStream();
}

class OllamaClient {
  private post(path: string, body: object, request: ChatModelRequest, timer?: ReturnType<typeof idleTimeout>) {
    return this.network.fetchFixed(this.baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: (timer ?? idleTimeout(this.timeout, requestSignal(request, this.activation))).signal,
    });
  }

  private async postAndRead(path: string, body: object, request: ChatModelRequest) {
    const startedAt = Date.now();
    try {
      const response = await this.post(path, body, request);
      const text = await responseText(response, requestSignal(request, this.activation));
      return { response, text, startedAt };
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }
  }

  readonly baseUrl: string;
  private timeout: number;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly contextLength: number;
  readonly keepAlive: string;
  private logger: Logger;
  private proc: ProcessService | null;

  /**
   * network 按本插件实例的出口连：连 baseUrl 的请求用 fetchFixed（连接器不设等响应头与读响应体的时限，timeout 是唯一的
   * 时限），取消息里网址形式的图片用 fetchUntrusted
   */
  constructor(
    config: OllamaConfig,
    logger: Logger,
    proc: ProcessService | null,
    private readonly network: Network,
    private readonly activation: AbortSignal,
  ) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    // schema 中 timeout 单位为「秒」，存储为毫秒；0 或负数不限，超过定时器上限按上限计，报错里的秒数是生效的值（见 idleTimeout）
    this.timeout = Math.min(config.timeout * 1000, IDLE_TIMEOUT_MAX_MS);
    this.temperature = config.temperature;
    this.maxTokens = config.maxTokens;
    this.contextLength = config.contextLength;
    this.keepAlive = config.keepAlive;
    this.logger = logger;
    this.proc = proc;
  }

  /**
   * 上游在应答里报的错，stream 为真时报在应答流的一行里：整段应答或整行的摘录记 warn，抛出带上游说明的一行，没有说明时写
   * 详情见日志
   */
  private upstreamError(body: string, data: unknown, stream: boolean): Error {
    this.logger.warn(`Ollama 应答里报错: ${bodyExcerpt(body)}`);
    const message = upstreamMessage(data);
    return new TextError(
      textClauses([
        t(stream ? 'streamError' : 'responseError'),
        message ? t('upstreamMessage', { message }) : t('seeLogs'),
      ]),
    );
  }

  /**
   * 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage，报成哪种见 statusFailure。level 是这次写进请求的思考档位，
   * 不能调的模型没有、没写思考字段
   */
  private apiError(status: number, body: string, model: string, level?: string, label = `Ollama API 错误 (${status})`) {
    this.logger.warn(`${label}: ${bodyExcerpt(body)}`);
    const Failure = statusFailure(status);
    const rejected = level === undefined ? undefined : t('thinkingRejected', { model, level });
    return new Failure(httpErrorMessage('Ollama', status, body, rejected));
  }

  /** 本插件已停用或重载（停用之后还拿着旧句柄发来的请求）：不发，报插件已停用或重载、这次请求没有发出 */
  private refuseIfClosed(): void {
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
  }

  /** 这次请求已中止时抛出：调用方中止的抛它的中止原因，本插件停用或重载的报中途停下 */
  private throwIfAborted(request: ChatModelRequest): void {
    request.signal?.throwIfAborted();
    if (this.activation.aborted) throw new TextError(t('pluginStopped'));
  }

  /**
   * 对话请求没拿到完整应答（fetch 或读响应体时抛出）：原始错误连同原因记 warn，超时、连不上与读应答途中连接断开（底层报
   * terminated）各换成一句说明、报成可以重发的 TransientError，其它错误原样返回。调用方经 request.signal 中止时原样返回、
   * 不记日志，agent 按中止收尾；本插件停用或重载时中止的报中途停下，不记日志
   */
  private requestError(err: unknown, request: ChatModelRequest, startedAt: number): unknown {
    if (request.signal?.aborted) return err;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    this.logger.warn(`Ollama 请求失败 (耗时 ${Date.now() - startedAt}ms): ${toSource(describeError(err))}`);
    const key = networkFailure(err);
    if (key === 'requestTimeout') return new TransientError(t(key, { seconds: this.timeout / 1000 }));
    if (key) return new TransientError(t(key));
    return err;
  }

  /** 对话应答按 JSON 解析；不是 JSON 时截断后的应答体记 warn，抛出一行说明 */
  private parseJsonBody(status: number, text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      this.logger.warn(`Ollama 应答不是 JSON (${status}): ${bodyExcerpt(text)}`);
      throw new TextError(t('notJson', { status }));
    }
  }

  /**
   * 发现远端模型 id 列表。不可达、超时、非 2xx、响应不是 JSON 或不是模型列表时抛出，消息带 URL 与原因
   * （由调用方决定按空列表继续还是报错）；插件这次激活中止（停用或停机）时抛中止原因
   */
  fetchRemoteModelIds(): Promise<string[]> {
    const url = `${this.baseUrl}/api/tags`;
    return discoverIds(url, this.activation, signal => this.network.fetchFixed(url, { signal }), 'models', 'name');
  }

  /**
   * 查某模型的真实能力(Ollama /api/show 的 `capabilities`,如 completion/vision/audio/tools/thinking）。
   * 答了却没报能力的（没有这个模型、版本旧）返回 null，登记时由 resolveCapabilities 按默认能力处理。连不上、超时、
   * 读到一半断开、429 与 5xx 报 TransientError，过一会儿再问可能就有。
   */
  async fetchModelCapabilities(modelId: string): Promise<string[] | null> {
    const url = `${this.baseUrl}/api/show`;
    const failed = (error: string | TextRef) => new TransientError(t('probeFailed', { url, error }));
    try {
      const timeout = AbortSignal.timeout(10000);
      const res = await this.network.fetchFixed(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: AbortSignal.any([timeout, this.activation]),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 429 || res.status >= 500) throw failed(`HTTP ${res.status}`);
        return null;
      }
      const data = (await res.json()) as { capabilities?: string[] };
      return Array.isArray(data.capabilities) && data.capabilities.every(isNonBlank) ? data.capabilities : null;
    } catch (err) {
      if (networkFailure(err)) throw failed(describeError(err));
      if (isTransient(err)) throw err;
      return null;
    }
  }

  /**
   * chat / chatStream 共用的 /api/chat 请求体（两侧只差 stream 标志，共用一份才不会两侧各写各的）。
   * 消息见 toWire。level 是这次的思考档位，不能调的模型没有
   */
  private async buildRequestBody(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
    stream: boolean,
  ): Promise<{ body: Record<string, unknown>; messages: OllamaMessage[]; tools?: ToolDefinition[] }> {
    const messages = await Promise.all(toWire(request.messages).map(m => this.toOllamaMessage(m, request)));
    if (request.requireImages && !messages.some(m => m.images?.length))
      throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    const tools = request.tools?.map(t => this.toOllamaTool(t));

    const body: Record<string, unknown> = {
      model,
      messages,
      stream,
      options: {
        temperature: request.temperature ?? this.temperature,
        num_predict: request.maxTokens ?? this.maxTokens,
        num_ctx: this.contextLength,
      },
      keep_alive: this.keepAlive,
    };

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    // 能思考的模型总是明说 think：gemma4:31b 等原生思考模型省略字段会默认思考，content 可能为空。off、on 写成开关，其余值
    // 原样发（如 gpt-oss 的 low、medium、high）。没有思考能力的模型不发
    if (level !== undefined) body.think = level === 'off' ? false : level === 'on' ? true : level;
    return { body, messages, tools };
  }

  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    this.refuseIfClosed();
    // 包含音频输入 → 改走 OpenAI 兼容的 /v1/chat/completions（/api/chat 不支持 audios）
    if (hasAudio(request)) {
      return this.chatOpenAIWithAudio(model, request, level);
    }
    const { body, messages, tools } = await this.buildRequestBody(model, request, level, false);

    this.logger.debug(
      `请求 Ollama${level ? ` (思考 ${level})` : ''}: ${body.model}, ${messages.length} 条消息, ${tools?.length ?? 0} 个工具`,
    );

    const { response, text } = await this.postAndRead('/api/chat', body, request);
    if (!response.ok) throw this.apiError(response.status, text, model, level);

    const data = this.parseJsonBody(response.status, text) as OllamaChatResponse;

    if (hasResponseError(data?.error)) throw this.upstreamError(text, data, false);
    checkMessage(data, false);
    const parts = splitReasoning({ content: data.message.content, reasoning: data.message.thinking });
    const result: ChatResponse = {
      content: parts.content || null,
      reasoningContent: parts.reasoning || undefined,
      finishReason: readFinishReason(data.done_reason),
    };

    const toolCalls = finalizeToolCalls(data.message.tool_calls?.map(nativeCall));
    if (toolCalls) result.toolCalls = toolCalls;

    result.usage = nativeUsage(data);
    return result;
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    // 包含音频输入 → 回退为非流式（OpenAI compat 路径不支持 SSE 交互）后以单 chunk 交付。
    if (hasAudio(request)) {
      const r = await this.chatOpenAIWithAudio(model, request, level);
      yield {
        contentDelta: r.content ?? '',
        reasoningDelta: r.reasoningContent ?? '',
        usage: r.usage,
        toolCalls: r.toolCalls,
        done: true,
        finishReason: r.finishReason,
      };
      return;
    }
    const { body, messages } = await this.buildRequestBody(model, request, level, true);

    this.logger.debug(`流式请求 Ollama${level ? ` (思考 ${level})` : ''}: ${body.model}, ${messages.length} 条消息`);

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
    const reqStart = Date.now();
    const slowConnectTimer = setTimeout(() => {
      this.logger.warn(`Ollama 连接慢：已等待 15s 仍未收到响应头 (url=${this.baseUrl}/api/chat)`);
    }, 15_000);

    let response: Response;
    try {
      response = await this.post('/api/chat', body, request, timer);
    } catch (err) {
      throw this.requestError(err, request, reqStart);
    } finally {
      clearTimeout(slowConnectTimer);
    }
    this.logger.debug(`Ollama 响应头到达: status=${response.status}, 耗时 ${Date.now() - reqStart}ms`);

    if (!response.ok) {
      const errorText = await responseText(response, requestSignal(request, this.activation)).catch((err: unknown) => {
        throw this.requestError(err, request, reqStart);
      });
      throw this.apiError(response.status, errorText, model, level);
    }

    if (!response.body) {
      throw new TextError(t('emptyBody'));
    }

    const toolCallBuffers: ReturnType<typeof nativeCall>[] = [];
    let finishReason: ChatResponse['finishReason'];
    const split = reasoningSplitter();
    const streamStart = Date.now();
    const stall = setTimeout(() => this.logger.warn('Ollama 流停滞：响应头已到但 30s 仍未收到首帧'), 30000);
    try {
      const lines = responseLines(response.body, () => {
        clearTimeout(stall);
        this.logger.debug(`Ollama 首帧到达: 耗时 ${Date.now() - streamStart}ms (从响应头算起)`);
      });
      for await (const line of lines) {
        timer.signal.throwIfAborted();
        if (!line.trim()) continue;
        const data = this.parseJsonBody(response.status, line) as OllamaChatResponse;
        if (hasResponseError(data?.error)) throw this.upstreamError(line, data, true);
        checkMessage(data, true);
        const { message, done } = data;
        finishReason = readFinishReason(data.done_reason) ?? finishReason;
        if (hasText(message?.content) || hasText(message?.thinking) || message?.tool_calls?.length) timer.touch();
        const usage = done ? nativeUsage(data) : undefined;
        for (const tc of message?.tool_calls ?? []) {
          const call = nativeCall(tc);
          const index = toolCallBuffers.push(call) - 1;
          const fn = call.function;
          yield { usage, toolCallProgress: { index, name: fn.name, charsAccumulated: fn.arguments.length } };
        }
        const parts = split.push({ content: message?.content, reasoning: message?.thinking });
        if (parts.content || parts.reasoning)
          yield { contentDelta: parts.content, reasoningDelta: parts.reasoning, usage };
        if (done) {
          const { content, reasoning } = split.end();
          if (content || reasoning) yield { contentDelta: content, reasoningDelta: reasoning, usage };
          yield {
            done,
            finishReason,
            toolCalls: finalizeToolCalls(toolCallBuffers),
            usage,
          };
          return;
        }
      }
      throw incompleteStream();
    } catch (err) {
      throw this.requestError(err, request, reqStart);
    } finally {
      clearTimeout(stall);
    }
  }

  /**
   * 图片统一为 data URL，原生接口只取逗号后的数据。
   * 支持 data URI、HTTP(S) URL、纯 base64、文件路径。返回 null 表示图片无法获取。
   * 仅去除 base64 数据中的空白，保留 data URL 头部。
   * 网址经网络服务取回（见 fetchImageAsDataUrl），随这次请求的中止信号（见 requestSignal）停下，中止时按 throwIfAborted 抛出。
   */
  private async resolveImage(img: string, request: ChatModelRequest): Promise<string | null> {
    const trimmed = img.trim();
    const clean = (s: string) => s.replace(/\s+/g, '');
    const head = /^data:[^,]*;base64,/i.exec(trimmed)?.[0];
    if (head) return head + clean(trimmed.slice(head.length));

    // HTTP(S) URL → 取回并转 base64
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        return await fetchImageAsDataUrl(this.network.fetchUntrusted, trimmed, requestSignal(request, this.activation));
      } catch (err) {
        // 中止不是图片取不到：这次调用随之停下
        this.throwIfAborted(request);
        this.logger.warn(`取不到图片，这张不交给模型: ${URL.parse(trimmed)?.hostname ?? ''}`, err);
        return null;
      }
    }

    // 裸 base64 也可能以斜杠开头，绝对路径和 file:// 地址先按文件读取。
    let data: string | undefined;
    if (this.proc && (trimmed.startsWith('file://') || trimmed.startsWith('/'))) {
      try {
        const bytes = await this.proc.readExternalFile(trimmed);
        data = Buffer.from(bytes).toString('base64');
      } catch {
        // 读取失败时按裸 base64 处理。
      }
    }
    if (data === undefined) {
      data = clean(trimmed);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
      if (data.endsWith('=') ? data.length % 4 !== 0 : data.length % 4 === 1) return null;
    }
    return `data:image/png;base64,${data}`;
  }

  /** 解析一条消息里的全部图片，返回成功的那些。 */
  private async resolveImages(images: string[], request: ChatModelRequest): Promise<string[]> {
    const resolved = await Promise.all(images.map(img => this.resolveImage(img, request)));
    const valid = resolved.filter((r): r is string => r !== null && !r.endsWith(','));
    if (valid.length !== images.length)
      this.logger.warn(`图片获取失败 ${images.length - valid.length}/${images.length} 张，按剩余的继续`);
    return valid;
  }

  /**
   * 转换为 Ollama API 消息格式（msg 已经过 toWire）
   * 原生请求的 images 字段只传裸 base64
   * 工具调用结果通过 role: tool 传递
   */
  private async toOllamaMessage(msg: Message, request: ChatModelRequest): Promise<OllamaMessage> {
    const ollamaMsg: OllamaMessage = {
      role: msg.role,
      content: msg.content ?? '',
    };

    // 传递思考内容（用于历史上下文）
    if (msg.role === 'assistant' && msg.reasoningContent) {
      ollamaMsg.thinking = msg.reasoningContent;
    }

    if (msg.images && msg.images.length > 0 && msg.role === 'user') {
      const valid = await this.resolveImages(msg.images, request);
      if (valid.length > 0) ollamaMsg.images = valid.map(url => url.slice(url.indexOf(',') + 1));
    }

    // 传递工具调用（assistant 消息中的）
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      ollamaMsg.tool_calls = msg.toolCalls.map(tc => ({
        id: tc.id,
        function: {
          name: tc.function.name,
          arguments: toolArgumentsObject(tc.function.arguments),
        },
      }));
    }

    if (msg.role === 'tool') {
      ollamaMsg.tool_name = msg.name;
      ollamaMsg.tool_call_id = msg.toolCallId;
    }
    return ollamaMsg;
  }

  private toOllamaTool(tool: ToolDefinition): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
      },
    };
  }

  /**
   * 调用 Ollama 的 OpenAI 兼容 /v1/chat/completions 端点。当 messages 包含
   * audios 字段时，/api/chat 原生路径不支持，必须走这里。
   * 音频请求中的工具定义、调用和结果也由这个端点传递。
   */
  async chatOpenAIWithAudio(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): Promise<ChatResponse> {
    // 将 Aalis Message 转为 OpenAI multimodal content blocks
    let audioCount = 0,
      totalAudioBytes = 0;
    let hasImage = false;
    const oaiMessages = await Promise.all(
      toWire(request.messages).map(async m => {
        const { role } = m;
        const blocks: Array<Record<string, unknown>> = [];
        // Modality order：Ollama 官方 best practice 要求 image/audio content
        // 必须在 text 之前。
        if (m.images && m.images.length > 0 && m.role === 'user') {
          for (const url of await this.resolveImages(m.images, request)) {
            hasImage = true;
            blocks.push({ type: 'image_url', image_url: { url } });
          }
        }
        if (m.audios && m.audios.length > 0 && m.role === 'user') {
          for (const a of m.audios) {
            const { data, format } = decodeAudioForOpenAI(a);
            audioCount++;
            totalAudioBytes += Math.floor((data.length * 3) / 4);
            blocks.push({ type: 'input_audio', input_audio: { data, format } });
          }
        }
        if (m.content) {
          blocks.push({ type: 'text', text: m.content });
        }
        // 纯文本 → string；有多模态 → array。没有内容的写空串：只有带工具调用的消息收 null，别的写 null 时整份请求被拒
        const content = blocks.length === 1 && blocks[0].type === 'text' ? blocks[0].text : blocks.length ? blocks : '';
        return { role, content, tool_calls: m.toolCalls?.map(copyToolCall), tool_call_id: m.toolCallId, name: m.name };
      }),
    );

    const body: Record<string, unknown> = {
      model,
      messages: oaiMessages,
      tools: request.tools?.map(tool => this.toOllamaTool(tool)),
      stream: false,
      max_tokens: request.maxTokens ?? this.maxTokens,
      temperature: request.temperature ?? this.temperature,
    };
    // Ollama 0.20+ 的兼容路径只认 reasoning_effort、不认 /api/chat 的 think：关 → reasoning_effort: "none"，
    // 节省 ~5-8x completion tokens（实测 935 → 155）；开按模型默认，不发；其余值作为 reasoning_effort 发。sent 是写了字段的档位，
    // 被拒时的报错用
    const sent = level === 'on' ? undefined : level;
    if (sent !== undefined) body.reasoning_effort = sent === 'off' ? 'none' : sent;

    this.logger.debug(`请求 Ollama (OpenAI compat, audio): ${model}, ${oaiMessages.length} 条消息`);

    if (request.requireImages && !hasImage) throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    if (audioCount > 0) {
      this.logger.info(`[ollama-audio] 发送 ${audioCount} 段音频，合计 ${(totalAudioBytes / 1024).toFixed(1)}KB`);
    }

    const { response, text, startedAt } = await this.postAndRead('/v1/chat/completions', body, request);
    if (!response.ok) {
      const label = `[ollama-audio] HTTP ${response.status} 失败 ${Date.now() - startedAt}ms`;
      throw this.apiError(response.status, text, model, sent, label);
    }
    const data = this.parseJsonBody(response.status, text) as {
      error?: unknown;
      choices?: Array<{
        message?: {
          tool_calls?: ToolCall[];
          content?: string;
          reasoning_content?: string | null;
          reasoning?: string | null;
        };
        finish_reason?: string;
      }>;
      usage?: APIUsage;
    };
    if (hasResponseError(data?.error)) throw this.upstreamError(text, data, false);
    const choice = firstChoice(data?.choices);
    const { message, finish_reason } = choice ?? {};
    const finishReason = readFinishReason(finish_reason);
    if (!isResponseObject(message)) throw incompleteStream();
    const rawContent = message.content ?? '';
    // 与 /api/chat 同一条规则：思考字段与正文开头 <think> 标签里的都算思考
    const { reasoning, content } = splitReasoning({
      content: rawContent,
      reasoning: message.reasoning_content ?? message.reasoning,
    });
    if (audioCount > 0) {
      this.logger.info(
        `[ollama-audio] ${model} HTTP ${Date.now() - startedAt}ms, finish=${finish_reason ?? '?'}, ` +
          `raw=${rawContent.length}字 正文=${content.length}字, ` +
          `tokens prompt=${data.usage?.prompt_tokens ?? '?'} completion=${data.usage?.completion_tokens ?? '?'}`,
      );
    }
    const result: ChatResponse = {
      content: content || null,
      reasoningContent: reasoning || undefined,
      finishReason,
    };
    result.toolCalls = readToolCalls(message.tool_calls);
    if (data.usage) result.usage = compatUsage(data.usage);
    return result;
  }
}

/**
 * data URL 的音频类型（audio/ 之后的部分）→ OpenAI 兼容接口 input_audio 的 format。只收 wav 与 mp3：Ollama 的兼容接口不看
 * format、只把 data 按 base64 解码（ollama 仓的 openai/openai.go），之后按文件头认音频，只认 wav 与 mp3（llm/media.go 的
 * AudioFormat；mlxrunner/model/audio/audio.go 的 Decode 只认 wav）
 */
const AUDIO_FORMATS = new Map([
  ['mpeg', 'mp3'],
  ['mp3', 'mp3'],
  ['wav', 'wav'],
  ['x-wav', 'wav'],
  ['wave', 'wav'],
]);

/**
 * 把 `data:audio/<类型>[;参数];base64,…` 解析为 OpenAI input_audio 需要的 `{ data, format }`。format 只按写明的类型映射；
 * 认不出的类型与不是 data URL 的（本地路径、链接、裸 base64）在发请求前报错：猜成 wav 时上游只回一句解码失败，看不出是格式的事
 */
function decodeAudioForOpenAI(payload: string): { data: string; format: string } {
  const m = payload.match(/^data:audio\/([^;,]+)(?:;[^;,]+)*;base64,(.+)$/);
  if (!m) throw new TextError(t('audioDataUrlOnly'));
  const format = AUDIO_FORMATS.get(m[1].toLowerCase());
  if (!format) throw new TextError(t('audioFormatUnsupported', { format: m[1] }));
  return { data: m[2], format };
}

// ===== 模型能力映射 =====

const { Chat, ToolCalling, Streaming, Vision, Audio, Thinking } = LLMCapabilities;

/** Ollama /api/show 的 capabilities 字符串 → Aalis LLMCapability(无关项忽略)。 */
function mapOllamaCapabilities(caps: string[]): LLMCapability[] {
  const out = new Set<LLMCapability>();
  for (const c of caps) {
    switch (c.toLowerCase()) {
      case 'completion':
        out.add(Chat);
        break;
      case 'tools':
        out.add(ToolCalling);
        break;
      case 'vision':
        out.add(Vision);
        break;
      case 'audio':
        out.add(Audio);
        break;
      case 'thinking':
        out.add(Thinking);
        break;
      // insert / embedding / 其它:与对话能力无关,忽略
    }
  }
  // Ollama 对话模型一律支持流式
  out.add(Streaming);
  return [...out];
}

/**
 * 解析某模型能力。优先级(高→低):
 *   1. 用户 per-model 覆盖(modelCapabilities,∪ provider 默认)——逃生舱,最高,写了的不探测
 *   2. Ollama /api/show 真实能力(detected)——权威;不再叠加 provider 默认,避免误标
 *   3. 探测不到时 Chat + ToolCalling + Streaming,∪ provider 默认——不按模型名猜
 */
function resolveCapabilities(
  userOverride: LLMCapability[] | undefined,
  providerCaps: LLMCapability[],
  detected: LLMCapability[] | undefined,
) {
  if (detected) return detected.includes(Chat) ? detected : [];
  const base = userOverride ?? [Chat, ToolCalling, Streaming];
  return [...new Set([...base, ...providerCaps])];
}

// ===== 插件入口 =====

const uses = {
  config,
  logger,
  lifecycle,
  provide,
  events,
  network,
  proc: optional(processService),
  doctor: optional(doctor),
  webui: optional(webuiServer),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-ollama',
  displayName: 'Ollama',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: start,
});

async function start({
  config,
  logger,
  lifecycle,
  provide,
  events,
  network,
  proc,
  doctor,
  webui,
}: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const customModels = parseModels(cfg.customModels);
  const modelCapabilities = parseModelCapabilities(cfg.modelCapabilities);
  const providerCapabilities = parseProviderCapabilities(cfg.providerCapabilities);

  const thinking = thinkingLevelsOf({
    levels: cfg.thinkingLevels,
    default: cfg.thinkingDefault,
    background: cfg.thinkingBackground,
  });
  if (!cfg.discoverModels && customModels.length === 0) {
    throw missingConfigError('customModels', t('customModelsRequired'));
  }

  const client = new OllamaClient(cfg, logger.use, proc.use, network.use, lifecycle.use.signal);
  const baseLabel = `Ollama (${cfg.baseUrl.replace(/^https?:\/\//, '')})`;

  /** 登记着的条目；probed 是 /api/show 报过它的能力，没报过的重新发现时再探测（能力手写的除外） */
  const registered = new Map<string, { handle: ModelHandle; withdraw: () => void; probed: boolean }>();

  /** 最近一次没取到模型列表的原因，取到之后为空 */
  let failure: unknown;

  const reload = serialRefresh(refreshModels);
  // 列表临时没取到、或有条目的能力没问到时在后台再取，到列表有了结果、能力都问到为止；列表已有结果的只补探测
  const settled = modelListKeeper(
    { logger, lifecycle, doctor, webui },
    async () => {
      const result = await reload(isTransient(failure));
      const missing = result.unprobed ?? result.failure;
      if (missing) throw missing;
    },
    () => registered.size > 0,
  );
  // 关闭模型发现时没有可重新发现的列表，故不提供 refresh。
  const refresh = cfg.discoverModels
    ? async () => {
        const { failure, unprobed, ...result } = await reload(true);
        if (failure) throw failure;
        if (unprobed) settled(unprobed);
        return result;
      }
    : undefined;

  /** 取一次模型列表，没取到交回 undefined、原因记在 failure */
  async function listModels() {
    failure = undefined;
    const ids = await client.fetchRemoteModelIds().catch((err: unknown) => {
      failure = err;
    });
    lifecycle.use.signal.throwIfAborted();
    return ids;
  }

  /**
   * 并行探测这些模型的能力，按顺序交回，没有结果的为 null；有临时失败的，unprobed 是其中一个的原因。写了单模型覆盖的能力照写的来，
   * 不探测
   */
  async function probe(ids: string[]) {
    let unprobed: unknown;
    const detected = await Promise.all(
      ids.map(id =>
        modelCapabilities.has(id)
          ? null
          : client.fetchModelCapabilities(id).catch((err: unknown) => {
              unprobed = err;
              return null;
            }),
      ),
    );
    lifecycle.use.signal.throwIfAborted();
    return { detected, unprobed };
  }

  /** 登记一个 model entry，已登记的就地换成这次的能力；没有对话能力的跳过，返回 false */
  function registerOne(modelId: string, detected: string[] | null): boolean {
    const mapped = detected?.length ? mapOllamaCapabilities(detected) : undefined;
    const capabilities = resolveCapabilities(modelCapabilities.get(modelId), providerCapabilities, mapped);
    if (capabilities.length === 0) {
      logger.use.debug(`跳过 model entry「${modelId}」: /api/show 未报告对话能力(embedding 等非对话模型)`);
      return false;
    }
    if (mapped && !mapped.includes(ToolCalling)) {
      logger.use.info(
        `模型「${modelId}」的端点报告它不会用工具，对话代理不给它工具；要强制给，在单模型能力覆盖里写 tool_calling`,
      );
    }
    const levels = capabilities.includes(Thinking) ? thinking : undefined;
    const known = registered.get(modelId);
    if (known) {
      Object.assign(known.handle, { capabilities, thinking: levels });
      known.probed = Boolean(mapped);
      return true;
    }
    const handle = new ModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      cfg.contextLength,
      cfg.maxTokens,
      capabilities,
      levels,
      refresh,
    );
    const withdraw = provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
    registered.set(modelId, { handle, withdraw, probed: Boolean(mapped) });
    return true;
  }

  // 初次注册。停用或停机时中止：模型发现与能力探测中止即抛出。模型发现失败按未发现远端模型继续，customModels 照常注册；关闭模型
  // 发现时只注册 customModels。临时没取到列表的、没问到能力的在后台再取
  const remoteIds = cfg.discoverModels ? await listModels() : undefined;
  const initialIds = [...withCustomModels(remoteIds ?? [], customModels, logger.use)];
  // 一个模型都没有、又不会在后台再取时抛配置错误，原因成为实例的错误信息；不抛的话插件照常激活、显示在运行，却什么都不提供。
  // 提示写在原因之前：原因里可能带着一段响应体
  if (initialIds.length === 0 && !isTransient(failure)) {
    throw configError(
      failure ? t('noModelsDiscoveryFailed', { error: textOf(failure) }) : t('noModels', { baseUrl: cfg.baseUrl }),
    );
  }
  // 并行探测能力，按模型列表的顺序登记，保持服务优先级稳定。
  const { detected, unprobed } = await probe(initialIds);
  for (let i = 0; i < initialIds.length; i++) registerOne(initialIds[i], detected[i]);
  // 模型都被当作非对话模型跳过（如只装了嵌入模型）时同样抛配置错误。只有 /api/show 答复过才会跳过，所以是已连接
  if (registered.size === 0 && !isTransient(failure)) {
    throw configError(t('noChatModels', { baseUrl: cfg.baseUrl, models: initialIds.join(', ') }));
  }
  if (unprobed ?? failure) settled(unprobed ?? failure);
  logger.use.info(
    !cfg.discoverModels
      ? `Ollama 未开启模型发现: ${cfg.baseUrl}，注册 customModels 里的 ${registered.size} 个 model entry`
      : failure
        ? `Ollama 模型发现失败: ${cfg.baseUrl}，注册 customModels 里的 ${registered.size} 个 model entry`
        : `Ollama 已连接: ${cfg.baseUrl}，注册 ${registered.size} 个 model entry`,
  );

  /**
   * WebUI 触发或后台再取。relist 为真时重新发现，按差异增删条目；能力还没探测到的条目一并再探测。交回增删了哪些，与没取到列表的原因
   * failure、没问到能力的原因 unprobed（几个没问到时是其中一个的）。与初次注册一样随停用或停机中止，中止即抛出，不再增删条目。不重新
   * 发现、或没取到列表时，只给登记着的补探测：按空列表处理会把自动发现的条目全部注销。没有一个条目能留下（新列表为空，或都不是对话
   * 模型）时抛出、不增删条目：与初次注册的规则一致，条目撤光了 refresh 也随之没了，装了模型也刷不回来
   */
  async function refreshModels(relist: boolean) {
    const remoteIds = relist ? await listModels() : undefined;
    const next = remoteIds ? withCustomModels(remoteIds, customModels, logger.use) : new Set(registered.keys());
    const fresh = [...next].filter(id => !registered.get(id)?.probed);
    const added: string[] = [];
    const removed: string[] = [];
    // 能力并行探测（与初次注册一致），再按发现顺序登记；探测出没有对话能力的从 next 里去掉
    const { detected, unprobed } = await probe(fresh);
    for (let i = 0; i < fresh.length; i++) {
      const known = registered.has(fresh[i]);
      if (!registerOne(fresh[i], detected[i])) next.delete(fresh[i]);
      else if (!known) added.push(fresh[i]);
    }
    // 条目没有一个在新列表里，就是新列表里没有对话模型。新登记的条目都在新列表里，所以在这里抛出时没有登记过新条目，条目不增不删
    if (![...registered.keys()].some(id => next.has(id))) {
      throw (
        failure ??
        new TextError(
          relist && registered.size
            ? t('refreshNoModels', { baseUrl: cfg.baseUrl })
            : fresh.length
              ? t('noChatModels', { baseUrl: cfg.baseUrl, models: fresh.join(', ') })
              : t('noModels', { baseUrl: cfg.baseUrl }),
        )
      );
    }
    for (const [id, { withdraw }] of registered) {
      if (!next.has(id)) {
        withdraw();
        registered.delete(id);
        removed.push(id);
      }
    }
    if (added.length || removed.length) {
      logger.use.info(
        `Ollama 模型列表已刷新: +${added.length} (${added.join(',') || '-'}) / -${removed.length} (${removed.join(',') || '-'}) / 现共 ${registered.size}`,
      );
    } else {
      logger.use.debug(`Ollama 模型列表已刷新: 无变化 (共 ${registered.size})`);
    }
    return { added, removed, total: registered.size, failure, unprobed };
  }
}
