// OpenAI 兼容的对话客户端：/chat/completions 的请求、流式解析与报错，/models 的模型发现。服务之间的差异由 Dialect 给
import type { APIUsage, ChatModelRequest, ChatResponse, ChatStreamChunk, ToolCallProgress } from '@aalis/api-llm';
import {
  acceptToolId,
  ChatFailureWithUsage,
  compatUsage,
  copyToolCall,
  DeniedError,
  describeError,
  fetchImageAsDataUrl,
  firstChoice,
  hasResponseError,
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
  providerHttp,
  readFinishReason,
  readToolCalls,
  reasoningSplitter,
  requestSignal,
  responseLines,
  responseText,
  splitReasoning,
  statusFailure,
  TransientError,
} from '@aalis/api-llm';
import type { Network } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textClauses, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { originalFunctionNames, prepareLLMMessages, wireFunctionName } from '@aalis/schema-message';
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

export type { APIUsage };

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
  cachedTokens?(usage: APIUsage): number | undefined;
  /**
   * 拆出思考之后的正文的后处理：非流式整段过 whole（toolCalls 是服务端给没给工具调用），流式每次请求经 stream 取一份；
   * 不给时照原样交出
   */
  readonly content?: {
    whole(content: string, toolCalls: boolean): string;
    stream(model: string): StreamFilter;
  };
  /** 写了思考字段、端点回 400 或 422 时接在报错末尾的一句，写明模型、档位与怎么改：不看上游说的是不是思考字段，写成有条件的 */
  thinkingRejected(sent: { model: string; level: string }): TextRef;
  /** 开着模型发现时，模型条目带 refresh（重新发现并增删条目） */
  readonly refreshable?: boolean;
}

// ===== 错误解析 =====

const { bodyExcerpt, upstreamMessage, httpErrorMessage, discoverIds } = providerHttp(t, truncateChars);

/**
 * 额度用完（余额、花费或用量到顶，或账号没有生效的付费）的几种，见于 error 的 code 或 type，重发没用。状态码多与限速一样是 429；
 * billing_hard_limit_reached 是图像接口的，400；末两个是中转站的写法，403：余额不足、密钥的额度不足
 */
const QUOTA_NAMES: ReadonlySet<unknown> = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'billing_not_active',
  'billing_hard_limit_reached',
  'insufficient_user_quota',
  'pre_consume_token_quota_failed',
]);

/** 密钥不对、没有这个模型，见于 error 的 code：应答头已是 200、之后才报的没有状态码可看，按它认 */
const DENIED_CODES: ReadonlySet<unknown> = new Set(['invalid_api_key', 'model_not_found']);

/** 限速与服务端出错写成字符串的几种，见于 error 的 code 或 type */
const TRANSIENT_NAMES: ReadonlySet<unknown> = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'slow_down',
  'server_error',
  'service_unavailable_error',
  'server_is_overloaded',
]);

/** 应答体里的 error 写明是额度用完（{@link QUOTA_NAMES}），不是限速 */
export function quotaExhausted(error: unknown): boolean {
  const { code, type } = Object(error);
  return QUOTA_NAMES.has(code) || QUOTA_NAMES.has(type);
}

/**
 * 上游报的错报成哪种：按状态码（statusFailure），error 里写明额度用完的是明说不给用。应答头已是 200、错误写在应答里的不给 status，看
 * error 里写的：code 是数字的当状态码（600 起的是服务商自己的编号），是名字的认 DENIED_CODES 与 TRANSIENT_NAMES（后一种也见于 type）
 */
function failureIn(error: unknown, status?: number) {
  const { code, type } = Object(error);
  if (status === undefined && (TRANSIENT_NAMES.has(code) || TRANSIENT_NAMES.has(type))) return true;
  const effective = status ?? Number(code);
  return effective === 429 || (effective >= 500 && effective < 600);
}

/** 应答体里的 error；不是 JSON 时没有 */
export function errorIn(body: string): unknown {
  try {
    return JSON.parse(body)?.error;
  } catch {
    return undefined;
  }
}

/**
 * 候选的结束原因里说明生成半路断开、内容没说完的几种，与给人看的说法：中转站的 error，智谱的推理异常（network_error），DeepSeek 的推理
 * 资源不足与生成被打断，vLLM 的请求被服务端停下
 */
const BROKEN_OFF: ReadonlyMap<unknown, 'brokenOff' | 'outOfResources' | 'interrupted'> = new Map([
  ['error', 'brokenOff'],
  ['network_error', 'brokenOff'],
  ['insufficient_system_resource', 'outOfResources'],
  ['aborted', 'interrupted'],
  ['abort', 'interrupted'],
]);

/** 智谱的两种写法：被内容审查拦下，写到了窗口尽头 */
const REASON_ALIASES: ReadonlyMap<unknown, string> = new Map([
  ['sensitive', 'content_filter'],
  ['model_context_window_exceeded', 'length'],
]);
const finishReasonOf = (raw: unknown) => readFinishReason(REASON_ALIASES.get(raw) ?? raw);

/** 应答里能写错误的一层 */
interface Reporting {
  error?: unknown;
  finish_reason?: string;
}

/**
 * 应答头已是 200 时，应答或流里的一帧报了错的那一层：最外层，或第一个候选（中转站交出一部分内容之后会这样报）。候选没有 error、
 * 结束原因是 BROKEN_OFF 里的也算。没报错时没有
 */
function failedLayer(data: Reporting & { choices?: Reporting[] }): Reporting | undefined {
  if (hasResponseError(data?.error)) return data;
  const choice = firstChoice(data?.choices);
  return hasResponseError(choice?.error) || BROKEN_OFF.has(choice?.finish_reason) ? choice : undefined;
}

// ===== 线上格式 =====

type APIMessagePart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface APIMessage {
  role: string;
  content: string | null | APIMessagePart[];
  reasoning_content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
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

/**
 * 函数名的上限：OpenAI 的 Chat Completions 文档写明函数名只含字母、数字、`_` 与 `-`，至多 64 个字符；经本包接的别的服务商
 * 按同一个要求发
 */
const NAME_LIMIT = 64;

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
   * 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage，报成哪种见 failureIn。level 是这次写进请求的思考
   * 档位，不能调的模型没有、没写思考字段
   */
  private apiError(status: number, body: string, model: string, level: string | undefined): Error {
    const { provider } = this.dialect;
    this.logger.warn(`${provider} API 错误 (${status}): ${bodyExcerpt(body)}`);
    const Failure = failureIn(errorIn(body), status);
    const rejected = level === undefined ? undefined : this.dialect.thinkingRejected({ model, level });
    return new Failure(httpErrorMessage(provider, status, body, rejected));
  }

  /**
   * 应答头已是 200、上游在应答里报的错（failed 见 failedLayer），stream 为真时报在应答流的一帧里：整段应答或整帧的摘录记 warn，
   * 抛出带上游说明的一行，没有说明时写详情见日志，报成哪种见 failureIn；没有 error、只写了半路断开的写明是怎么断的，报成可以重发的
   * TransientError
   */
  private upstreamError(body: string, failed: Reporting, stream: boolean): Error {
    const { provider } = this.dialect;
    this.logger.warn(`${provider} 应答里报错: ${bodyExcerpt(body)}`);
    const broken = hasResponseError(failed.error) ? undefined : BROKEN_OFF.get(failed.finish_reason);
    if (broken) return new TransientError(t(broken, { provider }));
    const message = upstreamMessage(failed);
    const Failure = failureIn(failed.error);
    return new Failure(
      textClauses([
        t(stream ? 'streamError' : 'responseError', { provider }),
        message ? t('upstreamMessage', { message }) : t('seeLogs'),
      ]),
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
   * （由调用方决定按空列表继续还是报错）；插件这次激活中止（停用或停机）时抛中止原因
   */
  fetchRemoteModelIds(): Promise<string[]> {
    const url = `${this.baseUrl}/models`;
    return discoverIds(
      url,
      this.activation,
      signal => this.network.fetchFixed(url, { headers: this.headers, signal }),
      'data',
      'id',
    );
  }

  /**
   * chat / chatStream 共用的请求体（流式差异字段由方言提供），连同把应答里的函数名换回原名的 original。level 是这次的思考档位，
   * 不能调的模型没有，不写思考字段
   */
  private async buildRequestBody(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
    stream: boolean,
  ): Promise<{
    body: Record<string, unknown>;
    messages: APIMessage[];
    tools: ToolDefinition[];
    original: (wire: string) => string;
  }> {
    const original = originalFunctionNames(
      request,
      NAME_LIMIT,
      clash => new TextError(t('toolNameClash', { provider: this.dialect.provider, limit: NAME_LIMIT, ...clash })),
    );
    const prepared = prepareLLMMessages(request.messages);
    const converted = await Promise.all(prepared.map(m => this.toAPIMessage(m, request)));
    const messages = converted.filter(m => m !== undefined);
    if (
      request.requireImages &&
      !messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type === 'image_url'))
    )
      throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    const tools = request.tools?.map(tool => this.toAPITool(tool)) ?? [];

    const body: Record<string, unknown> = {
      model,
      messages,
      // 输出上限：请求没带时取实例配置的 maxTokens，至多窗口的四分之一（只把上下文长度填小时，输入与它合计才放得下）。api-llm 的契约
      // 里 maxTokens 只是可选字段，没带时用什么由本包定
      [this.dialect.maxTokensParam]:
        request.maxTokens ?? Math.min(this.config.maxTokens, Math.floor(this.config.contextLength / 4)),
      ...this.dialect.fields(level, request, { stream, tools: tools.length > 0 }),
    };
    if (stream) body.stream = true;
    // 档位已经 requestedThinking 核过；不能调的模型没有档位，不写思考字段
    if (level !== undefined) Object.assign(body, this.dialect.thinking(level));
    if (tools.length > 0) {
      body.tools = tools;
      if (request.toolChoice) body.tool_choice = request.toolChoice;
    }
    return { body, messages, tools, original };
  }

  private post(body: object, request: ChatModelRequest, timer?: ReturnType<typeof idleTimeout>) {
    return this.network.fetchFixed(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
      signal: (timer ?? idleTimeout(this.timeout, requestSignal(request, this.activation))).signal,
    });
  }

  /** level 是这次的思考档位，不能调的模型没有，不写思考字段 */
  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    this.refuseIfClosed();
    const { body, messages, tools, original } = await this.buildRequestBody(model, request, level, false);

    this.logger.debug(
      `请求 ${this.dialect.provider}${level ? ` (思考 ${level})` : ''}: ${model}, ${messages.length} 条消息, ${tools.length} 个工具`,
    );

    const startedAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await this.post(body, request);
      text = await responseText(response, requestSignal(request, this.activation));
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }

    return this.parseReply(response, text, model, level, original);
  }

  /** 整段应答写成回复，original 把应答里的函数名换回原名。应答报了用量、却写不成回复的（报错、半路断开等），抛的错误带着用量 */
  private parseReply(
    response: Response,
    text: string,
    model: string,
    level: string | undefined,
    original: (wire: string) => string,
  ): ChatResponse {
    if (!response.ok) throw this.apiError(response.status, text, model, level);
    const data = this.parseJsonBody(response.status, text) as APIChatResponse;
    const usage = data?.usage && compatUsage(data.usage, this.dialect.cachedTokens);
    try {
      return { ...this.replyOf(data, text, original), ...(usage && { usage }) };
    } catch (err) {
      throw usage ? new ChatFailureWithUsage(err, usage) : err;
    }
  }

  /** 整段应答里的回复，不含用量；报了错、写明半路断开或不合形状的抛出。text 是应答的原文，记日志用 */
  private replyOf(data: APIChatResponse, text: string, original: (wire: string) => string): ChatResponse {
    // 应答体是 null，choices 缺失、不是数组或为空，都报同一句，不去读不存在的属性
    const failed = failedLayer(data);
    if (failed) throw this.upstreamError(text, failed, false);
    const choice = firstChoice(data?.choices);

    if (!choice) {
      throw new TextError(t('emptyChoices', { provider: this.dialect.provider }));
    }

    if (!isResponseObject(choice.message)) throw incompleteStream();
    const calls = readToolCalls(choice.message.tool_calls);
    for (const call of calls ?? []) call.function.name = original(call.function.name);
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

    return result;
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    this.refuseIfClosed();
    const { body, messages, original } = await this.buildRequestBody(model, request, level, true);

    this.logger.debug(
      `流式请求 ${this.dialect.provider}${level ? ` (思考 ${level})` : ''}: ${model}, ${messages.length} 条消息`,
    );

    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, requestSignal(request, this.activation));
    for await (const chunk of this.readStream(model, body, request, timer, level, original)) {
      timer.pause();
      yield chunk;
      this.throwIfAborted(request);
      timer.resume();
    }
  }

  /**
   * 发出流式请求并逐段解析，timer 管这次请求的停顿超时，level 是这次写进请求的思考档位，original 把应答里的函数名换回原名
   */
  private async *readStream(
    model: string,
    body: Record<string, unknown>,
    request: ChatModelRequest,
    timer: ReturnType<typeof idleTimeout>,
    level: string | undefined,
    original: (wire: string) => string,
  ): AsyncIterable<ChatStreamChunk> {
    const { provider } = this.dialect;
    const reqStart = Date.now();
    // 守护：超过 15 秒还没拿到响应头，提示可能是网络/上游慢
    const slowConnectTimer = setTimeout(() => {
      this.logger.warn(`${provider} 连接慢：已等待 15s 仍未收到响应头 (url=${this.baseUrl}/chat/completions)`);
    }, 15_000);

    let response: Response;
    try {
      response = await this.post(body, request, timer);
    } catch (err) {
      throw this.requestError(err, request, reqStart);
    } finally {
      clearTimeout(slowConnectTimer);
    }
    this.logger.debug(`${provider} 响应头到达: status=${response.status}, 耗时 ${Date.now() - reqStart}ms`);

    const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!response.ok || mediaType === 'application/json') {
      const text = await responseText(response, requestSignal(request, this.activation)).catch((err: unknown) => {
        throw this.requestError(err, request, reqStart);
      });
      let reply: ChatResponse;
      try {
        reply = this.parseReply(response, text, model, level, original);
      } catch (err) {
        // 流式的用量经交出的块记账
        if (!(err instanceof ChatFailureWithUsage)) throw err;
        yield { usage: err.usage };
        throw err.cause;
      }
      const { content, reasoningContent, ...result } = reply;
      yield { ...result, contentDelta: content ?? '', reasoningDelta: reasoningContent ?? '', done: true };
      return;
    }

    const ids = new Set<string>();
    const toolCallBuffers = new Map<number, { id: string; name: string; args: string; index: number }>();
    let finishReason: ChatStreamChunk['finishReason'];
    /** 结束原因写明半路断开时要抛的错：用量可能写在后一帧（与说完时一样），读到用量或读不下去时才抛 */
    let brokenOff: Error | undefined;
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
          if (brokenOff) throw brokenOff;
          const rest = split.end();
          const content = filter.end(rest.content);
          if (content || rest.reasoning) yield { contentDelta: content, reasoningDelta: rest.reasoning };
          const calls: ToolCall[] = [];
          for (const tc of toolCallBuffers.values()) {
            if (!tc.id || !tc.name) throw incompleteStream();
            calls.push({ id: tc.id, type: 'function', function: { name: original(tc.name), arguments: tc.args } });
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
        const usage = data?.usage && compatUsage(data.usage, this.dialect.cachedTokens);
        const failed = failedLayer(data);
        if (failed) brokenOff = this.upstreamError(payload, failed, true);
        if (brokenOff) {
          if (usage) yield { usage };
          if (usage || hasResponseError(failed?.error)) throw brokenOff;
          continue;
        }
        if (data?.choices === undefined ? !data?.usage : !Array.isArray(data.choices)) throw incompleteStream();
        const chunk: ChatStreamChunk = {};
        const choice = firstChoice(data.choices);
        finishReason = finishReasonOf(choice?.finish_reason) ?? finishReason;
        if (usage) chunk.usage = usage;
        const progress: ToolCallProgress[] = [];
        const delta = choice?.delta;
        if (delta !== undefined) {
          // 可空的字段写成 null 与缺省一样是没给：delta 的 tool_calls，续帧的 id 与函数名（这两项也可能是空串）
          if (!isResponseObject(delta) || (delta.tool_calls != null && !Array.isArray(delta.tool_calls)))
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
            let entry = toolCallBuffers.get(index);
            if (!entry) {
              entry = { id: '', name: '', args: '', index: toolCallBuffers.size };
              toolCallBuffers.set(index, entry);
            }
            if (tc.id != null && tc.id !== '' && tc.id !== entry.id) {
              if (entry.id) throw incompleteStream();
              acceptToolId(ids, tc.id);
              entry.id = tc.id;
            }
            const fn = tc.function;
            if (fn === undefined) continue;
            if (!isResponseObject(fn)) throw incompleteStream();
            const named = fn.name != null && fn.name !== '' && fn.name !== entry.name;
            if (named) {
              if (entry.name || !isNonBlank(fn.name)) throw incompleteStream();
              entry.name = fn.name;
            }
            if (fn.arguments !== undefined && typeof fn.arguments !== 'string') throw incompleteStream();
            if (fn.arguments) entry.args += fn.arguments;
            if (named || fn.arguments) {
              timer.touch();
              progress.push({ index: entry.index, name: original(entry.name), charsAccumulated: entry.args.length });
            }
          }
        }
        if (chunk.contentDelta || chunk.reasoningDelta || chunk.usage) yield chunk;
        for (const toolCallProgress of progress) yield { toolCallProgress };
      }
      throw brokenOff ?? incompleteStream();
    } catch (err) {
      // 等用量时连接断了或停顿满了时限的，照说已经知道的原因
      throw this.requestError(brokenOff ?? err, request, reqStart);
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
          this.logger.warn(`取不到图片，这张不交给模型: ${URL.parse(image)?.hostname ?? ''}`, err);
          return undefined;
        }
      }),
    );
    return inlined.filter(image => image !== undefined);
  }

  /**
   * 转成线上的消息格式。调用方已经 prepareLLMMessages 处理过：role 已是 WellKnownRole，自定义 role 与 kind 的前缀已拼进
   * content。没有字、没有图（含一张都没取到的）、没有工具调用的什么也没说，不发：有的端点为一条空消息拒掉整份请求，历史里留着
   * 一条，这个会话之后的每次请求都被拒。工具结果要与调用配对，空着照发
   */
  private async toAPIMessage(msg: Message, request: ChatModelRequest): Promise<APIMessage | undefined> {
    const apiMsg: APIMessage = {
      role: msg.role,
      content: msg.content,
    };

    // 多模态：图片只能放在 user 消息里，编成文字之后的 image_url 段（工具结果里的图 prepareLLMMessages 已挪到 user 消息上）
    const images =
      msg.images && msg.images.length > 0 && msg.role === 'user' ? await this.inlineImages(msg.images, request) : [];
    if (images.length > 0) {
      const parts: APIMessagePart[] = [];
      if (isNonBlank(msg.content)) {
        parts.push({ type: 'text', text: msg.content });
      }
      for (const img of images) {
        parts.push({ type: 'image_url', image_url: { url: img } });
      }
      apiMsg.content = parts;
    } else if (!isNonBlank(msg.content) && !msg.toolCalls?.length && msg.role !== 'tool') return undefined;

    if (this.dialect.sendsReasoning && msg.reasoningContent) {
      apiMsg.reasoning_content = msg.reasoningContent;
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      apiMsg.tool_calls = msg.toolCalls.map(copyToolCall);
      for (const call of apiMsg.tool_calls) call.function.name = wireFunctionName(call.function.name, NAME_LIMIT);
    }

    if (msg.toolCallId) {
      apiMsg.tool_call_id = msg.toolCallId;
    }

    if (msg.name) {
      apiMsg.name = msg.name;
    }

    return apiMsg;
  }

  private toAPITool(tool: ToolDefinition): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: wireFunctionName(tool.function.name, NAME_LIMIT),
        strict: this.dialect.strictTools || tool.function.strict,
        description: tool.function.description,
        parameters: tool.function.parameters,
      },
    };
  }
}
