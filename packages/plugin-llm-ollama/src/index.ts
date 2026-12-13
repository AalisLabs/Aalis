import { events } from '@aalis/api-events';
import type {
  ChatModelRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMCapability,
  LLMModel,
  ThinkingLevels,
} from '@aalis/api-llm';
import {
  copyToolCall,
  errorDetail,
  fetchImageAsDataUrl,
  finishReasonOf,
  IDLE_TIMEOUT_MAX_MS,
  idleTimeout,
  imageCount,
  incompleteStream,
  isNonBlank,
  LLMCapabilities,
  llm,
  metered,
  parseModelCapabilities,
  parseProviderCapabilities,
  reasoningSplitter,
  requestedThinking,
  requestSignal,
  responseErrors,
  responseLines,
  responseText,
  retrying,
  splitReasoning,
  statusHint,
  TransientError,
  thinkingLevelsOf,
  tokenUsage,
} from '@aalis/api-llm';
import { type Network, network } from '@aalis/api-network';
import { type ProcessService, processService } from '@aalis/api-process';
import type { ToolDefinition } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { prepareLLMMessages, toLLMRole } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

const { bodyExcerpt, upstreamMessage } = responseErrors(truncateChars);
function describeError(err: unknown) {
  const detail = errorDetail(err);
  return detail ? t('withCause', { error: textOf(err), detail }) : textOf(err);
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
  const key = statusHint(status);
  const hint = key && t(key);
  const message = upstreamMessage(body);
  return textClauses([
    hint ? t('apiErrorHint', { provider, status, hint }) : t('apiError', { provider, status }),
    message ? t('upstreamMessage', { message }) : t('seeLogs'),
    ...(sent && (status === 400 || status === 422) ? [t('thinkingRejected', sent)] : []),
  ]);
}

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

interface OllamaTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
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
  done: boolean;
  /** 结束原因（stop、length、load 等），只在 done 那一帧上 */
  done_reason?: string;

  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * 原生 tool_calls 没有调用 id。非流式响应和流式终帧都生成带时间戳的 id，供下游配对调用与结果。无调用时返回 undefined。
 */
function finalizeToolCalls(calls: OllamaToolCall[] | undefined): ToolCall[] | undefined {
  if (!calls || calls.length === 0) return undefined;
  return calls.map((tc, i) => ({
    id: `call_ollama_${Date.now()}_${i}`,
    type: 'function' as const,
    function: {
      name: tc.function.name,
      arguments: JSON.stringify(tc.function.arguments),
    },
  }));
}

// ===== Ollama 客户端（共享底层 fetch 封装，多个 ModelHandle 复用） =====

class OllamaClient {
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

  /** 应答流里报的错：整行摘录记 warn，抛出带上游说明的一行，没有说明时写详情见日志 */
  private streamError(line: string): Error {
    this.logger.warn(`Ollama 应答流里报错: ${bodyExcerpt(line)}`);
    const message = upstreamMessage(line);
    return new TextError(textClauses([t('streamError'), message ? t('upstreamMessage', { message }) : t('seeLogs')]));
  }

  /**
   * 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage，5xx 报成可以重发的 TransientError。level 是
   * 这次写进请求的思考档位，不能调的模型没有、没写思考字段
   */
  private apiError(status: number, body: string, model: string, level: string | undefined): Error {
    this.logger.warn(`Ollama API 错误 (${status}): ${bodyExcerpt(body)}`);
    const Failure = status >= 500 ? TransientError : TextError;
    return new Failure(httpErrorMessage('Ollama', status, body, level === undefined ? undefined : { model, level }));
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
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return new TransientError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    }
    if (err instanceof TypeError && err.message === 'fetch failed') return new TransientError(t('unreachable'));
    if (err instanceof TypeError && err.message === 'terminated') return new TransientError(t('connectionLost'));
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
   * （由调用方决定按空列表继续还是报错）；经 signal 中止时抛中止原因
   */
  async fetchRemoteModelIds(): Promise<string[]> {
    const url = `${this.baseUrl}/api/tags`;
    try {
      // fetchFixed 的连接器不设等响应头的时限：不设这个超时，apply() 里的 await 会在「接连接不回包」的端点上一直停着，
      // 插件一直停在激活中
      const timeout = AbortSignal.timeout(10_000);
      const res = await this.network.fetchFixed(url, {
        signal: AbortSignal.any([timeout, this.activation]),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText} - ${bodyExcerpt(body)}`);
      }
      // 先读成文本再解析：res.json() 的 SyntaxError 会把响应体开头连同换行带进消息
      const text = await res.text();
      let data: { models?: unknown } | null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new TextError(t('discoveryNotJson', { excerpt: bodyExcerpt(text) }));
      }
      const list = data?.models;
      if (!Array.isArray(list) || !list.every(m => isNonBlank(m?.name))) {
        throw new TextError(t('discoveryNotList', { excerpt: bodyExcerpt(JSON.stringify(data)) }));
      }
      return list.map(m => m.name);
    } catch (err) {
      this.activation.throwIfAborted();
      throw new TextError(t('discoveryFailed', { url, error: describeError(err) }), { cause: err });
    }
  }

  /**
   * 查某模型的真实能力(Ollama /api/show 的 `capabilities`,如 completion/vision/audio/tools/thinking）。
   * 失败（含经 signal 中止）返回 null → 调用方只给 chat 加适配器默认能力。
   */
  async fetchModelCapabilities(modelId: string): Promise<string[] | null> {
    try {
      const timeout = AbortSignal.timeout(10000);
      const res = await this.network.fetchFixed(`${this.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: AbortSignal.any([timeout, this.activation]),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const data = (await res.json()) as { capabilities?: string[] };
      return Array.isArray(data.capabilities) && data.capabilities.every(isNonBlank) ? data.capabilities : null;
    } catch {
      return null;
    }
  }

  /**
   * chat / chatStream 共用的 /api/chat 请求体（两侧只差 stream 标志；分开写曾让两侧漂移）。
   * 先走 prepareLLMMessages（归一 role + 拼 kind/自定义 role 内容前缀），否则丢
   * [系统通知]/[跨会话委派] 等前缀。level 是这次的思考档位，不能调的模型没有
   */
  private async buildRequestBody(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
    stream: boolean,
  ): Promise<{ body: Record<string, unknown>; messages: OllamaMessage[]; tools?: OllamaTool[] }> {
    const messages = await Promise.all(prepareLLMMessages(request.messages).map(m => this.toOllamaMessage(m, request)));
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
    if (request.messages.some(m => m.audios && m.audios.length > 0)) {
      return this.chatOpenAIWithAudio(model, request, level);
    }
    const { body, messages, tools } = await this.buildRequestBody(model, request, level, false);

    this.logger.debug(
      `请求 Ollama${level ? ` (思考 ${level})` : ''}: ${body.model}, ${messages.length} 条消息, ${tools?.length ?? 0} 个工具`,
    );

    const startedAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await this.network.fetchFixed(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: idleTimeout(this.timeout, requestSignal(request, this.activation)).signal,
      });
      text = await responseText(response, requestSignal(request, this.activation));
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }

    if (!response.ok) throw this.apiError(response.status, text, model, level);

    const data = this.parseJsonBody(response.status, text) as OllamaChatResponse;

    if (data?.error) throw this.streamError(text);
    const parts = splitReasoning({ content: data.message.content, reasoning: data.message.thinking });
    const result: ChatResponse = {
      content: parts.content || null,
      reasoningContent: parts.reasoning || undefined,
      finishReason: finishReasonOf(data.done_reason),
    };

    const toolCalls = finalizeToolCalls(data.message.tool_calls);
    if (toolCalls) result.toolCalls = toolCalls;

    result.usage = tokenUsage(data.prompt_eval_count, data.eval_count);
    return result;
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    // 包含音频输入 → 回退为非流式（OpenAI compat 路径不支持 SSE 交互）后以单 chunk 交付。
    if (request.messages.some(m => m.audios && m.audios.length > 0)) {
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
      response = await this.network.fetchFixed(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: timer.signal,
      });
    } catch (err) {
      clearTimeout(slowConnectTimer);
      throw this.requestError(err, request, reqStart);
    }
    clearTimeout(slowConnectTimer);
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

    const toolCallBuffers: OllamaToolCall[] = [];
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
        if (data?.error) throw this.streamError(line);
        const message = data?.message;
        if (!message && data?.done !== true) throw incompleteStream();
        if (message?.content || message?.thinking || message?.tool_calls?.length) timer.touch();
        for (const tc of message?.tool_calls ?? []) {
          const index = toolCallBuffers.push(tc) - 1;
          yield {
            toolCallProgress: {
              index,
              name: tc.function.name,
              charsAccumulated: JSON.stringify(tc.function.arguments).length,
            },
          };
        }
        const parts = split.push({ content: message?.content, reasoning: message?.thinking });
        if (parts.content || parts.reasoning) yield { contentDelta: parts.content, reasoningDelta: parts.reasoning };
        if (data.done === true) {
          const rest = split.end();
          if (rest.content || rest.reasoning) yield { contentDelta: rest.content, reasoningDelta: rest.reasoning };
          yield {
            done: true,
            finishReason: finishReasonOf(data.done_reason),
            toolCalls: finalizeToolCalls(toolCallBuffers),
            usage: tokenUsage(data.prompt_eval_count, data.eval_count),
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
   * 将图片字符串解析为 Ollama 所需的纯 base64 格式。
   * 支持 data URI、HTTP(S) URL、纯 base64、文件路径。返回 null 表示图片无法获取。
   * 所有返回都会去除空白字符（Ollama 校验时不容忍 base64 内的换行/空格，
   * 否则会返回 `illegal base64 data at input byte N` 错误）。
   * 网址经网络服务取回（见 fetchImageAsDataUrl），随这次请求的中止信号（见 requestSignal）停下，中止时按 throwIfAborted 抛出。
   */
  private async resolveImage(img: string, request: ChatModelRequest): Promise<string | null> {
    const sanitize = (b64: string) => b64.replace(/[\s\r\n]+/g, '');
    const trimmed = img.trim();

    // data URI → 提取 base64（兼容多参数格式如 data:image/png;charset=utf-8;base64,...）
    const dataMatch = trimmed.match(/^data:[^,]*;base64,(.+)$/);
    if (dataMatch) return sanitize(dataMatch[1]);

    // HTTP(S) URL → 取回并转 base64
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const dataUrl = await fetchImageAsDataUrl(
          this.network.fetchUntrusted,
          trimmed,
          requestSignal(request, this.activation),
        );
        return dataUrl.slice(dataUrl.indexOf(',') + 1);
      } catch (err) {
        // 中止不是图片取不到：这次调用随之停下
        this.throwIfAborted(request);
        this.logger.warn(`取不到图片，这张不交给模型: ${trimmed}`, err);
        return null;
      }
    }

    // 其他情况：可能是本地文件路径（file:// 或绝对路径），或者已经是裸 base64。
    // 走 ProcessService.readExternalFile 探测是否为文件，避免把路径当作 base64 送给 Ollama
    // 触发 `illegal base64 data` 错误。读盘失败则按裸 base64 透传。
    // 注意：不治「相对 cwd 路径」场景——该场景脆弱且需要插件层读 process.cwd，
    // 请上游只传绝对路径或 file://。
    if (this.proc && (trimmed.startsWith('file://') || trimmed.startsWith('/'))) {
      try {
        const bytes = await this.proc.readExternalFile(trimmed);
        return Buffer.from(bytes).toString('base64');
      } catch {
        return sanitize(trimmed);
      }
    }
    return sanitize(trimmed);
  }

  /**
   * 解析一条消息里的全部图片，返回成功的那些。
   *
   */
  private async resolveImages(images: string[], request: ChatModelRequest): Promise<string[]> {
    const resolved = await Promise.all(images.map(img => this.resolveImage(img, request)));
    const valid = resolved.filter((r): r is string => r !== null);
    if (valid.length === images.length) return valid;
    this.logger.warn(`图片获取失败 ${images.length - valid.length}/${images.length} 张，按剩余的继续`);
    return valid;
  }

  /**
   * 转换为 Ollama API 消息格式
   * Ollama 的图片通过 images 字段传递 base64 数据（或 URL）
   * 工具调用结果通过 role: tool 传递
   */
  private async toOllamaMessage(msg: Message, request: ChatModelRequest): Promise<OllamaMessage> {
    // 调用方已经 prepareLLMMessages 处理过：role 已是 WellKnownRole，自定义 role / kind
    // 对应的前缀已拼接进 content。这里只需透传。
    const ollamaMsg: OllamaMessage = {
      role: toLLMRole(msg.role),
      content: msg.content ?? '',
    };

    // 传递思考内容（用于历史上下文）
    if (msg.role === 'assistant' && msg.reasoningContent) {
      ollamaMsg.thinking = msg.reasoningContent;
    }

    // 多模态：Ollama 支持 images 字段（base64 或文件路径）
    if (msg.images && msg.images.length > 0 && msg.role === 'user') {
      const valid = await this.resolveImages(msg.images, request);
      if (valid.length > 0) ollamaMsg.images = valid;
    }

    // 传递工具调用（assistant 消息中的）
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      ollamaMsg.tool_calls = msg.toolCalls.map(tc => ({
        id: tc.id,
        function: {
          name: tc.function.name,
          arguments: safeParseJSON(tc.function.arguments),
        },
      }));
    }

    if (msg.role === 'tool') {
      ollamaMsg.tool_name = msg.name;
      ollamaMsg.tool_call_id = msg.toolCallId;
    }
    return ollamaMsg;
  }

  private toOllamaTool(tool: ToolDefinition): OllamaTool {
    return {
      type: 'function',
      function: {
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters as Record<string, unknown>,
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
      prepareLLMMessages(request.messages).map(async m => {
        const role = toLLMRole(m.role);
        const blocks: Array<Record<string, unknown>> = [];
        // Modality order：Ollama 官方 best practice 要求 image/audio content
        // 必须在 text 之前。
        if (m.images && m.images.length > 0 && m.role === 'user') {
          for (const b64 of await this.resolveImages(m.images, request)) {
            hasImage = true;
            blocks.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } });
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
        // 纯文本 → string；有多模态 → array
        const content =
          blocks.length === 1 && blocks[0].type === 'text' ? blocks[0].text : blocks.length ? blocks : null;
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
    const sent = level === undefined || level === 'on' ? undefined : { model, level };
    if (sent) body.reasoning_effort = sent.level === 'off' ? 'none' : sent.level;

    this.logger.debug(`请求 Ollama (OpenAI compat, audio): ${model}, ${oaiMessages.length} 条消息`);

    if (request.requireImages && !hasImage) throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    if (audioCount > 0) {
      this.logger.info(`[ollama-audio] 发送 ${audioCount} 段音频，合计 ${(totalAudioBytes / 1024).toFixed(1)}KB`);
    }

    const httpT0 = Date.now();
    let resp: Response;
    let respText: string;
    try {
      resp = await this.network.fetchFixed(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: idleTimeout(this.timeout, requestSignal(request, this.activation)).signal,
      });
      respText = await responseText(resp, requestSignal(request, this.activation));
    } catch (err) {
      throw this.requestError(err, request, httpT0);
    }
    if (!resp.ok) {
      this.logger.warn(`[ollama-audio] HTTP ${resp.status} 失败 ${Date.now() - httpT0}ms: ${bodyExcerpt(respText)}`);
      const Failure = resp.status >= 500 ? TransientError : TextError;
      throw new Failure(httpErrorMessage('Ollama', resp.status, respText, sent));
    }
    const data = this.parseJsonBody(resp.status, respText) as {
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
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    if (data?.error) throw this.streamError(respText);
    const choice = data.choices?.[0];
    const message = choice?.message;
    if (!message) throw incompleteStream();
    const rawContent = message.content ?? '';
    const finishReason = choice.finish_reason;
    // 与 /api/chat 同一条规则：思考字段与正文开头 <think> 标签里的都算思考
    const { reasoning, content } = splitReasoning({
      content: rawContent,
      reasoning: message.reasoning_content ?? message.reasoning,
    });
    const text = content.trim();
    if (audioCount > 0) {
      this.logger.info(
        `[ollama-audio] ${model} HTTP ${Date.now() - httpT0}ms, finish=${finishReason ?? '?'}, ` +
          `raw=${rawContent.length}字 trim=${text.length}字, ` +
          `tokens prompt=${data.usage?.prompt_tokens ?? '?'} completion=${data.usage?.completion_tokens ?? '?'}`,
      );
    }
    const result: ChatResponse = {
      content: text || null,
      reasoningContent: reasoning || undefined,
      finishReason: finishReasonOf(finishReason),
    };
    result.toolCalls = message.tool_calls?.map(copyToolCall);
    result.usage = tokenUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens);
    const total = data.usage?.total_tokens;
    if (result.usage && typeof total === 'number' && Number.isFinite(total) && total >= result.usage.totalTokens)
      result.usage.totalTokens = total;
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

function safeParseJSON(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str);
  } catch {
    return {};
  }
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
  if (out.size > 0) out.add(Streaming);
  return [...out];
}

/**
 * 解析某模型能力。优先级(高→低):
 *   1. 用户 per-model 覆盖(modelCapabilities,∪ provider 默认)——逃生舱,最高
 *   2. Ollama /api/show 真实能力(detected)——权威;不再叠加 provider 默认,避免误标
 *   3. 探测不到时 provider 默认(providerCapabilities) + Chat——不按模型名猜
 */
function resolveCapabilities(
  userOverride: LLMCapability[] | undefined,
  providerCaps: LLMCapability[],
  detected: LLMCapability[] | undefined,
) {
  if (userOverride) return [...new Set([...userOverride, ...providerCaps])];
  if (detected) return detected.includes(Chat) ? detected : [];
  return [...new Set([...providerCaps, Chat])];
}

// ===== 插件入口 =====

/** 解析自定义模型列表：支持逗号分隔和换行分隔 */
function parseCustomModels(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map(s => s.trim())
    .filter(Boolean);
}

// ===== Per-model handle：每个 model 独立的 LLMModel entry =====

class OllamaModelHandle implements LLMModel {
  constructor(
    private client: OllamaClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly maxOutputTokens: number,
    /** 该 model 的能力元数据（供 media 发现/下拉展示读取，非 DI 选择机制）。 */
    readonly capabilities: readonly LLMCapability[],
    /** 能思考的模型才有：档位取实例配置 */
    readonly thinking: ThinkingLevels | undefined,
    /** 为假时发给它的请求不带工具定义 */
    private readonly sendsTools: boolean,
    /** Provider 级共享的 refresh 闭包；webui 按 providerId 找到该 provider 的任一 entry 调一次即可。关闭模型发现时没有 */
    readonly refresh?: () => Promise<{ added: string[]; removed: string[]; total: number }>,
  ) {}

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    return this.client.chat(this.id, this.outgoing(request), requestedThinking(this, request));
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this.id, this.outgoing(request), requestedThinking(this, request));
  }

  private outgoing(request: ChatModelRequest): ChatModelRequest {
    return this.sendsTools ? request : { ...request, tools: undefined };
  }
}

const uses = {
  config,
  logger,
  lifecycle,
  provide,
  events,
  network,
  proc: optional(processService),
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

async function start({ config, logger, lifecycle, provide, events, network, proc }: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const customModels = parseCustomModels(cfg.customModels);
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

  // 并发刷新可能摘掉这轮沿用的模型，保留探测结果供同一批发现重新登记。
  const registered = new Map<string, { dispose: () => void; detected: string[] | null }>();

  // 同 provider 下所有 OllamaModelHandle 共享同一份 refresh。关闭模型发现时不提供：没有可重新发现的列表
  const refresh = cfg.discoverModels ? refreshModels : undefined;

  /** 登记一个 model entry；已登记（如并发的另一次刷新先登记了）或被跳过时返回 false */
  function registerOne(modelId: string, detected: string[] | null): boolean {
    if (registered.has(modelId)) return false;
    const mapped = detected?.length ? mapOllamaCapabilities(detected) : undefined;
    const capabilities = resolveCapabilities(modelCapabilities.get(modelId), providerCapabilities, mapped);
    if (capabilities.length === 0) {
      logger.use.debug(`跳过 model entry "${modelId}": /api/show 未报告对话能力(embedding 等非对话模型)`);
      return false;
    }
    // 端点报告了能力、里面没有工具，解析出的能力里也没有 tool_calling：真的端点对带工具定义的请求回 400，发给它的请求不带。
    // 端点没报告能力（老版本的端点不报）的照旧带
    const toolless = mapped !== undefined && !mapped.includes(ToolCalling) && !capabilities.includes(ToolCalling);
    if (toolless) {
      logger.use.info(
        `模型 "${modelId}" 的端点报告它不会用工具，发给它的请求不带工具定义；要强制带上，在单模型能力覆盖里写 tool_calling`,
      );
    }
    const handle = new OllamaModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      cfg.contextLength,
      cfg.maxTokens,
      capabilities,
      capabilities.includes(Thinking) ? thinking : undefined,
      !toolless,
      refresh,
    );
    const dispose = provide.use(llm, metered(retrying(handle, events.use), events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
    registered.set(modelId, { dispose, detected });
    return true;
  }

  function unregisterOne(modelId: string): void {
    const d = registered.get(modelId);
    if (!d) return;
    try {
      d.dispose();
    } catch (err) {
      logger.use.warn(`卸载 model entry "${modelId}" 失败: ${err}`);
    }
    registered.delete(modelId);
  }

  /** 自动发现的模型并上 customModels（与自动发现重复的告警） */
  function withCustomModels(remoteIds: string[]): string[] {
    const remoteSet = new Set(remoteIds);
    for (const cm of customModels) {
      if (remoteSet.has(cm)) {
        logger.use.warn(`自定义模型 "${cm}" 与自动发现的模型重复，请在配置中去重`);
      }
    }
    return [...remoteIds, ...customModels.filter(id => !remoteSet.has(id))];
  }

  // 初次注册。停用或停机时中止探测：模型发现中止即抛出，能力探测把中止吞成空结果，所以每次 await 之后自己查。
  // 模型发现失败按未发现远端模型继续，customModels 照常注册；关闭模型发现时只注册 customModels。
  // 发现失败只留消息：消息里已带 URL 与原因（cause 也内联在内），err 交给 logger 会按因果链把原因再记一遍
  let discoveryError: string | TextRef | undefined;
  const remoteIds = cfg.discoverModels
    ? await client.fetchRemoteModelIds().catch((err: unknown) => {
        discoveryError = textOf(err);
        return [];
      })
    : [];
  lifecycle.use.signal.throwIfAborted();
  const initialIds = withCustomModels(remoteIds);
  // 一个模型都没有时抛配置错误，原因成为实例的错误信息；不抛的话插件照常激活、显示在运行，却什么都不提供。
  // 提示写在原因之前：原因里可能带着一段响应体
  if (initialIds.length === 0) {
    throw configError(
      discoveryError
        ? t('noModelsDiscoveryFailed', { error: discoveryError })
        : t('noModels', { baseUrl: cfg.baseUrl }),
    );
  }
  if (discoveryError) logger.use.warn(`启动时只注册 customModels 里的模型；${toSource(discoveryError)}`);
  // 并行查每个模型的真实能力(顺序保留→注册顺序稳定→优先级稳定);失败者只给 chat 加适配器默认能力。
  const detectedCaps = await Promise.all(initialIds.map(id => client.fetchModelCapabilities(id)));
  lifecycle.use.signal.throwIfAborted();
  for (let i = 0; i < initialIds.length; i++) registerOne(initialIds[i], detectedCaps[i]);
  // 模型都被当作非对话模型跳过（如只装了嵌入模型）时同样抛配置错误。只有 /api/show 答复过才会跳过，所以是已连接
  if (registered.size === 0) {
    throw configError(t('noChatModels', { baseUrl: cfg.baseUrl, models: initialIds.join(', ') }));
  }
  logger.use.info(
    !cfg.discoverModels
      ? `Ollama 未开启模型发现: ${cfg.baseUrl}，注册 customModels 里的 ${registered.size} 个 model entry`
      : discoveryError
        ? `Ollama 模型发现失败: ${cfg.baseUrl}，注册 customModels 里的 ${registered.size} 个 model entry`
        : `Ollama 已连接: ${cfg.baseUrl}，注册 ${registered.size} 个 model entry`,
  );

  /**
   * 重新发现并按差异增删条目（WebUI 触发，无需重启插件）。与初次注册一样随停用或停机中止：每次 await 之后自己查，
   * 中止即抛出，不再增删条目。模型发现失败同样抛出（WebUI 据此报错）、不增删条目：按空列表处理会把自动发现的
   * 条目全部注销
   */
  async function refreshModels(): Promise<{ added: string[]; removed: string[]; total: number }> {
    const next = withCustomModels(await client.fetchRemoteModelIds());
    lifecycle.use.signal.throwIfAborted();
    const nextSet = new Set(next);
    const added: string[] = [];
    const removed: string[] = [];
    // 新模型的能力并行探测（与初次注册一致），再按发现顺序登记
    const detectedCaps = await Promise.all(
      next.map(id => {
        const entry = registered.get(id);
        return entry ? entry.detected : client.fetchModelCapabilities(id);
      }),
    );
    lifecycle.use.signal.throwIfAborted();
    for (let i = 0; i < next.length; i++) {
      if (registerOne(next[i], detectedCaps[i])) added.push(next[i]);
    }
    for (const id of [...registered.keys()]) {
      if (!nextSet.has(id)) {
        unregisterOne(id);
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
    return { added, removed, total: registered.size };
  }
}
