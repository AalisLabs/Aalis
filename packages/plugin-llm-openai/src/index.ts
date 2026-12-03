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
import type { ToolDefinition } from '@aalis/api-tools';
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, missingConfigError, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import type { Message, ToolCall } from '@aalis/schema-message';
import { prepareLLMMessages, toLLMRole } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { Agent } from 'undici';
import { t } from './texts.js';

// ===== 插件元数据 =====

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
 * （不是 JSON 或没有说明字段）写「详情见日志」。响应体本身只进日志，由调用方记
 */
function httpErrorMessage(provider: string, status: number, body: string): TextRef {
  const hint = statusHint(status);
  const message = upstreamMessage(body);
  return textClauses([
    hint ? t('apiErrorHint', { provider, status, hint }) : t('apiError', { provider, status }),
    message ? t('upstreamMessage', { message }) : t('seeLogs'),
  ]);
}

/**
 * 思考档位的两种写法（thinkingParam）：一个档位写成的请求体字段。reasoning_effort 写法原样发；thinking 写法（DeepSeek 风格
 * 的端点）off 关思考，on 开思考、不指定强度，其余值开思考并作为强度（reasoning_effort）发
 */
const THINKING_PARAMS: Record<'reasoning_effort' | 'thinking', (level: string) => Record<string, unknown>> = {
  reasoning_effort: level => ({ reasoning_effort: level }),
  thinking: level => {
    if (level === 'off') return { thinking: { type: 'disabled' } };
    if (level === 'on') return { thinking: { type: 'enabled' } };
    return { thinking: { type: 'enabled' }, reasoning_effort: level };
  },
};

const configSchema = defineConfig({
  apiKey: {
    type: 'string',
    label: 'API Key',
    secret: true,
    onInvalid: 'error',
    description: t('apiKeyDescription'),
  },
  baseUrl: {
    type: 'string',
    label: t('baseUrlLabel'),
    default: 'https://api.openai.com/v1',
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
    default: 4096,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 128000,
    description: t('contextLengthDescription'),
  },
  thinkingParam: {
    type: 'select',
    label: t('thinkingParamLabel'),
    default: 'reasoning_effort',
    options: [
      { label: t('thinkingParamEffort'), value: 'reasoning_effort' },
      { label: t('thinkingParamThinking'), value: 'thinking' },
    ],
    description: t('thinkingParamDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'low, medium, high',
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
});

type OpenAIConfig = ConfigOf<typeof configSchema>;

// ===== OpenAI-compatible 消息格式 =====

type APIMessageContent =
  | string
  | null
  | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;

interface APIMessage {
  role: string;
  content: APIMessageContent;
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
      /** 兼容端点给的思考，写在这两个字段之一 */
      reasoning_content?: string | null;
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
     * OpenAI 自动前缀缓存的命中量（≥1024 token 的相同前缀自动生效，无需请求侧声明）。
     * 命中部分按折扣价计费，故上报以便评估缓存收益。兼容代理端点不返回该字段的情形。
     */
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/**
 * OpenAI 推理模型(o 系列 o1/o3/o4… 与 gpt-5 系列 gpt-5/-mini/-nano/-chat…)：
 * 拒 max_tokens(需 max_completion_tokens)、拒非默认 temperature。
 */
function isReasoningModel(model: string): boolean {
  return /^(o\d|gpt-5)/i.test(model);
}

// ===== OpenAI 客户端（不是 service、仅是底层 fetch 封装，多个 ModelHandle 共享） =====

class OpenAIClient {
  private apiKey: string | undefined;
  readonly baseUrl: string;
  private timeout: number;
  readonly temperature: number;
  readonly maxTokens: number;
  private thinkingFields: (level: string) => Record<string, unknown>;
  private logger;
  /**
   * 生成请求的连接池：不设等响应头与读响应体的时限（默认各 300 秒），timeout 是唯一的时限。dispatcher 是 Node 自带 fetch
   * 认的扩展字段，DOM 的 RequestInit 里没有（测试的类型检查带 DOM），带它的选项按 RequestInit 断言
   */
  private readonly dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

  constructor(
    cfg: OpenAIConfig,
    logger: Logger,
    private readonly activation: AbortSignal,
  ) {
    this.apiKey = cfg.apiKey;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    // schema 中 timeout 单位为「秒」，存储为毫秒；0 或负数不限，超过定时器上限按上限计，报错里的秒数是生效的值（见 idleTimeout）
    this.timeout = Math.min(cfg.timeout * 1000, IDLE_TIMEOUT_MAX_MS);
    this.temperature = cfg.temperature;
    this.maxTokens = cfg.maxTokens;
    this.thinkingFields = THINKING_PARAMS[cfg.thinkingParam];
    this.logger = logger;
  }

  /**
   * 停用时关掉生成请求的连接池。在飞的请求不用等：它们的信号合着本插件这次激活的（见 signalOf），停用开始时已经中止；
   * 停用之后发来的请求由入口的 refuseIfClosed 拒绝（报插件已停用或重载）
   */
  close(): void {
    void this.dispatcher.close();
  }

  /** 构造请求头（无 apiKey 时不发 Authorization） */
  private get headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  /** 对话请求的非 2xx 应答：截断后的响应体记 warn，抛出的错误见 httpErrorMessage */
  private apiError(status: number, body: string): Error {
    this.logger.warn(`LLM API 错误 (${status}): ${bodyExcerpt(body)}`);
    return new TextError(httpErrorMessage('LLM', status, body));
  }

  /** 本插件已停用或重载（停用之后还拿着旧句柄发来的请求）：不发，报插件已停用或重载、这次请求没有发出 */
  private refuseIfClosed(): void {
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
  }

  /** 这次请求的中止信号：调用方的与本插件这次激活的合起来，调用方没中止、本插件停用或重载时请求同样停下 */
  private signalOf(request: ChatModelRequest): AbortSignal {
    return request.signal ? AbortSignal.any([request.signal, this.activation]) : this.activation;
  }

  /**
   * 对话请求没拿到完整应答（fetch 或读响应体时抛出）：原始错误连同原因记 warn，超时与连不上各换成一句说明，其它错误原样
   * 返回。调用方经 request.signal 中止时原样返回、不记日志，agent 按中止收尾；本插件停用或重载时中止的报中途停下，不记日志
   */
  private requestError(err: unknown, request: ChatModelRequest, startedAt: number): unknown {
    if (request.signal?.aborted) return err;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    this.logger.warn(`LLM 请求失败 (耗时 ${Date.now() - startedAt}ms): ${toSource(describeError(err))}`);
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return new TextError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    }
    if (err instanceof TypeError && err.message === 'fetch failed') return new TextError(t('unreachable'));
    return err;
  }

  /** 对话应答按 JSON 解析；不是 JSON 时截断后的应答体记 warn，抛出一行说明 */
  private parseJsonBody(status: number, text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      this.logger.warn(`LLM 应答不是 JSON (${status}): ${bodyExcerpt(text)}`);
      throw new TextError(t('notJson', { status }));
    }
  }

  /**
   * 发现远端模型列表（仅含 id）。不可达、超时、非 2xx、响应不是 JSON 或不是模型列表时抛出，消息带 URL 与原因
   * （由调用方决定按空列表继续还是报错）；经 signal 中止时抛中止原因
   */
  async fetchRemoteModelIds(signal?: AbortSignal): Promise<string[]> {
    const url = `${this.baseUrl}/models`;
    try {
      // 无超时会让 apply() 里的 await 在「接连接不回包」的端点上停摆到 undici 兜底,
      // 插件一直停在激活中
      const timeout = AbortSignal.timeout(10_000);
      const res = await fetch(url, {
        headers: this.headers,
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

  /** level 是这次的思考档位，不能调的模型没有，不写思考字段 */
  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    this.refuseIfClosed();
    const messages = prepareLLMMessages(request.messages).map(m => this.toAPIMessage(m));
    const tools = request.tools?.map(t => this.toAPITool(t));

    const reasoning = isReasoningModel(model);
    const body: Record<string, unknown> = {
      model,
      messages,
      // 推理模型(o 系列 / gpt-5 系列)拒 max_tokens(需 max_completion_tokens)且只接受默认 temperature → 分支处理；
      // 缺省回退到配置的 this.maxTokens，而非字面量 4096（遵守 llm-api 契约）。
      [reasoning ? 'max_completion_tokens' : 'max_tokens']: request.maxTokens ?? this.maxTokens,
      ...(reasoning ? {} : { temperature: request.temperature ?? this.temperature }),
    };
    if (level !== undefined) Object.assign(body, this.thinkingFields(level));

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    this.logger.debug(`请求 LLM: ${body.model}, ${messages.length} 条消息, ${tools?.length ?? 0} 个工具`);

    const startedAt = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: idleTimeout(this.timeout, this.signalOf(request)).signal,
        dispatcher: this.dispatcher,
      } as RequestInit);
      text = await response.text();
    } catch (err) {
      throw this.requestError(err, request, startedAt);
    }

    if (!response.ok) throw this.apiError(response.status, text);

    const data = this.parseJsonBody(response.status, text) as APIChatResponse;
    const choice = data.choices[0];

    if (!choice) {
      throw new TextError(t('emptyChoices'));
    }

    const parts = splitReasoning({
      content: choice.message.content,
      reasoning: choice.message.reasoning_content ?? choice.message.reasoning,
    });
    const result: ChatResponse = {
      content: parts.content || null,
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
        cachedPromptTokens: data.usage.prompt_tokens_details?.cached_tokens,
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
    const messages = prepareLLMMessages(request.messages).map(m => this.toAPIMessage(m));
    const tools = request.tools?.map(t => this.toAPITool(t));

    const reasoning = isReasoningModel(model);
    const body: Record<string, unknown> = {
      model,
      messages,
      // 同 chat()：推理模型分支 max_completion_tokens / 略去 temperature，缺省回退 this.maxTokens。
      [reasoning ? 'max_completion_tokens' : 'max_tokens']: request.maxTokens ?? this.maxTokens,
      ...(reasoning ? {} : { temperature: request.temperature ?? this.temperature }),
      stream: true,
      // 流式必须显式声明才会在收尾帧返回 usage（真 OpenAI 端点无此开关则整条流不含 usage）。
      stream_options: { include_usage: true },
    };
    if (level !== undefined) Object.assign(body, this.thinkingFields(level));

    if (tools && tools.length > 0) {
      body.tools = tools;
    }

    this.logger.debug(`流式请求 LLM: ${body.model}, ${messages.length} 条消息`);

    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, this.signalOf(request));
    for await (const chunk of this.readStream(body, request, timer)) {
      timer.pause();
      yield chunk;
      timer.resume();
    }
  }

  /** 发出流式请求并逐段解析，timer 管这次请求的停顿超时 */
  private async *readStream(
    body: Record<string, unknown>,
    request: ChatModelRequest,
    timer: ReturnType<typeof idleTimeout>,
  ): AsyncIterable<ChatStreamChunk> {
    const reqStart = Date.now();
    const slowConnectTimer = setTimeout(() => {
      this.logger.warn(`LLM 连接慢：已等待 15s 仍未收到响应头 (url=${this.baseUrl}/chat/completions)`);
    }, 15_000);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: timer.signal,
        dispatcher: this.dispatcher,
      } as RequestInit);
    } catch (err) {
      clearTimeout(slowConnectTimer);
      throw this.requestError(err, request, reqStart);
    }
    clearTimeout(slowConnectTimer);
    this.logger.debug(`LLM 响应头到达: status=${response.status}, 耗时 ${Date.now() - reqStart}ms`);

    if (!response.ok) {
      const errorText = await response.text().catch((err: unknown) => {
        throw this.requestError(err, request, reqStart);
      });
      throw this.apiError(response.status, errorText);
    }

    const toolCallBuffers = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: ChatStreamChunk['finishReason'];
    const split = reasoningSplitter();

    /** 收尾交出拆分器留着的，[DONE] 与流意外结束两处共用 */
    function* leftover(): Generator<ChatStreamChunk> {
      const rest = split.end();
      if (rest.content || rest.reasoning) yield { contentDelta: rest.content, reasoningDelta: rest.reasoning };
    }

    if (!response.body) {
      throw new TextError(t('emptyBody'));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let firstChunkLogged = false;
    const streamStart = Date.now();
    const streamStallTimer = setTimeout(() => {
      if (!firstChunkLogged) {
        this.logger.warn(`LLM 流停滞：响应头已到但 30s 仍未收到首帧 SSE`);
      }
    }, 30_000);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstChunkLogged) {
          firstChunkLogged = true;
          clearTimeout(streamStallTimer);
          this.logger.debug(`LLM 首帧到达: 耗时 ${Date.now() - streamStart}ms (从响应头算起)`);
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed?.startsWith('data: ')) continue;
          const payload = trimmed.slice(6);
          if (payload === '[DONE]') {
            yield* leftover();
            // 组装工具调用
            const toolCalls: ToolCall[] = [];
            for (const [, tc] of [...toolCallBuffers.entries()].sort((a, b) => a[0] - b[0])) {
              toolCalls.push({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } });
            }
            yield { done: true, toolCalls: toolCalls.length > 0 ? toolCalls : undefined, finishReason };
            return;
          }

          try {
            const data = JSON.parse(payload);
            const chunk: ChatStreamChunk = {};

            // usage 与结束原因必须在 delta 守卫**之前**取：OpenAI 的 include_usage 形态把 usage 挂在 `choices: []` 的
            // 收尾帧上，兼容端点的结束原因可能在不带 delta 的末帧上，等到守卫之后再取整帧已被跳过。
            const reason = finishReasonOf(data.choices?.[0]?.finish_reason);
            if (reason) finishReason = reason;
            if (data.usage) {
              chunk.usage = {
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.prompt_tokens + data.usage.completion_tokens,
                cachedPromptTokens: data.usage.prompt_tokens_details?.cached_tokens,
              };
            }

            const delta = data.choices?.[0]?.delta;
            if (!delta) {
              if (chunk.usage) yield chunk; // 纯 usage 收尾帧照样上报
              continue;
            }

            // 兼容端点的思考写在 reasoning_content 或 reasoning；带生成内容的增量重新计时
            const reasoningField = delta.reasoning_content ?? delta.reasoning;
            if (delta.content || reasoningField) timer.touch();
            const parts = split.push({ content: delta.content, reasoning: reasoningField });
            if (parts.content) chunk.contentDelta = parts.content;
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

    // If we get here without [DONE], yield done
    yield* leftover();
    const toolCalls: ToolCall[] = [];
    for (const [, tc] of [...toolCallBuffers.entries()].sort((a, b) => a[0] - b[0])) {
      toolCalls.push({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } });
    }
    yield { done: true, toolCalls: toolCalls.length > 0 ? toolCalls : undefined, finishReason };
  }

  private toAPIMessage(msg: Message): APIMessage {
    // 调用方已经 prepareLLMMessages 处理过：role 已是 WellKnownRole，
    // 自定义 role / kind 的前缀（[系统通知] / [跨会话委派] 等）已拼接进 content。
    // 这里只需透传。toLLMRole 作为防御性幂等调用。
    const apiMsg: APIMessage = {
      role: toLLMRole(msg.role),
      content: msg.content,
    };

    // 多模态：如果消息包含图片，构造 content 数组
    if (msg.images && msg.images.length > 0 && msg.role === 'user') {
      const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
      if (msg.content) {
        parts.push({ type: 'text', text: msg.content });
      }
      for (const img of msg.images) {
        parts.push({ type: 'image_url', image_url: { url: img } });
      }
      apiMsg.content = parts;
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
        strict: tool.function.strict,
        description: tool.function.description,
        parameters: tool.function.parameters as Record<string, unknown>,
      },
    };
  }
}

// ===== 模型能力映射 =====

const { Chat, ToolCalling, Streaming, Vision, Thinking } = LLMCapabilities;

// resolveCapabilities 的前缀匹配按表序取第一个命中，更具体的前缀必须排在更短的前缀之前
// （gpt-4.1 在 gpt-4 之前，否则 gpt-4.1-mini 会命中 gpt-4、丢掉 Vision）。
// 表里的 Vision 影响 media 的视觉路由与 vision.delivery=auto 的交付判定；漏标只是退回识别模型转文字，误标会把原图直通给
// 不收图的模型，故只收确认全系支持看图的族。
const MODEL_CAPABILITIES: Record<string, LLMCapability[]> = {
  'gpt-4o': [Chat, ToolCalling, Streaming, Vision],
  'gpt-4o-mini': [Chat, ToolCalling, Streaming, Vision],
  'gpt-4.1': [Chat, ToolCalling, Streaming, Vision],
  'gpt-4-turbo': [Chat, ToolCalling, Streaming],
  'gpt-4': [Chat, ToolCalling, Streaming],
  // gpt-5-chat 是非推理的对话模型，不收思考档位
  'gpt-5-chat': [Chat, ToolCalling, Streaming, Vision],
  'gpt-5': [Chat, ToolCalling, Streaming, Vision, Thinking],
  'gpt-3.5-turbo': [Chat, ToolCalling, Streaming],
  o1: [Chat, Thinking],
  'o1-mini': [Chat, Thinking],
  'o1-preview': [Chat, Thinking],
  o3: [Chat, ToolCalling, Streaming, Thinking],
  'o3-mini': [Chat, ToolCalling, Streaming, Thinking],
  'o4-mini': [Chat, ToolCalling, Streaming, Thinking],
  // Gemini chat 族（OpenAI 兼容端点/聚合网关）：全系多模态。用具体版本前缀而非裸
  // 'gemini-'，避免把 gemini-embedding-* 等非对话模型也误挂 Vision（media 视觉路由
  // vision.prefer 留空时会误选）。resolveCapabilities 做前缀匹配，故各写一条。
  'gemini-1.5': [Chat, ToolCalling, Streaming, Vision],
  'gemini-2': [Chat, ToolCalling, Streaming, Vision],
  'gemini-pro': [Chat, ToolCalling, Streaming, Vision],
  'gemini-flash': [Chat, ToolCalling, Streaming, Vision],
  'gemini-exp': [Chat, ToolCalling, Streaming, Vision],
  // 通义千问与智谱的视觉族（DashScope / 智谱开放平台的兼容端点）。只声明看图，工具调用各型号不一，不标
  'qwen-vl': [Chat, Streaming, Vision],
  'qwen2.5-vl': [Chat, Streaming, Vision],
  'qwen3-vl': [Chat, Streaming, Vision],
  'glm-4v': [Chat, Streaming, Vision],
  'glm-4.1v': [Chat, Streaming, Vision],
  'glm-4.5v': [Chat, Streaming, Vision],
};

const DEFAULT_CAPABILITIES: LLMCapability[] = [Chat];

function resolveCapabilities(model: string, userOverride?: unknown, providerCaps?: LLMCapability[]): LLMCapability[] {
  const out = new Set<LLMCapability>(providerCaps ?? []);
  // 用户显式声明优先（覆盖启发式）
  if (Array.isArray(userOverride) && userOverride.length > 0) {
    for (const c of userOverride as LLMCapability[]) out.add(c);
    return [...out];
  }
  // 精确匹配
  if (MODEL_CAPABILITIES[model]) {
    for (const c of MODEL_CAPABILITIES[model]) out.add(c);
    return [...out];
  }
  // 模糊匹配
  const lower = model.toLowerCase();
  for (const [known, caps] of Object.entries(MODEL_CAPABILITIES)) {
    if (lower.startsWith(known)) {
      for (const c of caps) out.add(c);
      return [...out];
    }
  }
  for (const c of DEFAULT_CAPABILITIES) out.add(c);
  return [...out];
}

// ===== 插件入口 =====

/** 解析自定义模型列表：支持逗号分隔和换行分隔 */
function parseCustomModels(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * 解析用户能力覆盖配置（textarea）。格式：每行 `<modelId>: cap1,cap2,...`。
 * 返回 Map，供 resolveCapabilities() 作为 userOverride（覆盖而非叠加）。
 *
 * 按**最后一个**冒号切分：兼容端点的模型 id 可能自带冒号（Ollama /v1 的 `qwen3:8b`、
 * OpenRouter 的 `xxx:free`、OpenAI 微调模型 `ft:gpt-4o-mini:org::id`），按首个冒号切会把 id
 * 截断、能力段变成 `8b: chat`，这行覆盖永远不命中。能力名本身不含冒号，故末位冒号即分隔符。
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

/**
 * 解析适配器级别默认能力（逗号/空格/换行分隔）。
 */
function parseProviderCapabilities(raw: string): LLMCapability[] {
  return raw
    .split(/[,\s\n]/)
    .map(s => s.trim())
    .filter(Boolean) as LLMCapability[];
}

// ===== Per-model handle：每个 model 独立的 LLMModel entry =====

class OpenAIModelHandle implements LLMModel {
  constructor(
    private client: OpenAIClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly maxOutputTokens: number,
    /** 该 model 的能力元数据（供 media 发现/下拉展示读取，非 DI 选择机制）。 */
    readonly capabilities: readonly LLMCapability[],
    /** 能思考的模型才有：档位取实例配置 */
    readonly thinking: ThinkingLevels | undefined,
    /** Provider 级共享的 refresh 闭包；webui 按 providerId 找到该 provider 的任一 entry 调一次即可。关闭模型发现时没有 */
    readonly refresh?: () => Promise<{ added: string[]; removed: string[]; total: number }>,
  ) {}

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    return this.client.chat(this.id, request, requestedThinking(this, request));
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this.id, request, requestedThinking(this, request));
  }
}

// ===== 插件定义 =====

const uses = { config, logger, lifecycle, provide, events };
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-openai',
  displayName: 'OpenAI',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: registerModels,
});

async function registerModels({ config, logger, lifecycle, provide, events }: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const customModels = parseCustomModels(cfg.customModels);
  const modelCapabilities = parseModelCapabilities(cfg.modelCapabilities);
  const providerCapabilities = parseProviderCapabilities(cfg.providerCapabilities);

  checkBaseUrl(cfg.baseUrl);
  const thinking = thinkingLevelsOf({
    levels: cfg.thinkingLevels,
    default: cfg.thinkingDefault,
    background: cfg.thinkingBackground,
  });
  // 官方端点不收不带 key 的请求：留空时激活就报缺 apiKey，不等第一次调用才回 401；兼容端点（本地服务等）可以不要 key，
  // 所以只按 host 认官方（按前缀匹配会误伤 api.openai.com.cn 这类镜像域名）
  const isOfficialOpenAI = new URL(cfg.baseUrl).hostname === 'api.openai.com';
  if (!cfg.apiKey && isOfficialOpenAI) {
    throw missingConfigError('apiKey', t('apiKeyRequired'));
  }
  if (!cfg.discoverModels && customModels.length === 0) {
    throw missingConfigError('customModels', t('customModelsRequired'));
  }

  const client = new OpenAIClient(cfg, logger.use, lifecycle.use.signal);
  lifecycle.use.onDispose(() => client.close(), '关闭生成请求的连接池');
  const baseLabel = `OpenAI (${cfg.baseUrl.replace(/^https?:\/\//, '')})`;

  // 已注册 model entry 的句柄表：modelId → dispose（来自 provide 返回值）
  const registered = new Map<string, () => void>();

  // 关闭模型发现时不提供 refresh：没有可重新发现的列表
  const refresh = cfg.discoverModels ? refreshModels : undefined;

  function registerOne(modelId: string): void {
    if (registered.has(modelId)) return;
    const capabilities = resolveCapabilities(modelId, modelCapabilities.get(modelId), providerCapabilities);
    const handle = new OpenAIModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      cfg.contextLength,
      cfg.maxTokens,
      capabilities,
      capabilities.includes(Thinking) ? thinking : undefined,
      refresh,
    );
    const dispose = provide.use(llm, metered(handle, events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
    registered.set(modelId, dispose);
  }

  function unregisterOne(modelId: string): void {
    const d = registered.get(modelId);
    if (!d) return;
    try {
      d();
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

  // 初次注册。停用或停机时中止探测（中止即抛出）；发现失败按未发现远端模型继续，customModels 照常注册；
  // 关闭模型发现时只注册 customModels。发现失败只留消息：消息里已带 URL 与原因（cause 也内联在内），
  // err 交给 logger 会按因果链把原因再记一遍
  let discoveryError: string | TextRef | undefined;
  const remoteIds = cfg.discoverModels
    ? await client.fetchRemoteModelIds(lifecycle.use.signal).catch((err: unknown) => {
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
  for (const modelId of initialIds) registerOne(modelId);
  logger.use.info(
    !cfg.discoverModels
      ? `未开启模型发现: ${cfg.baseUrl}，注册 customModels 里的 ${initialIds.length} 个 model entry`
      : discoveryError
        ? `模型发现失败: ${cfg.baseUrl}，注册 customModels 里的 ${initialIds.length} 个 model entry`
        : `已连接: ${cfg.baseUrl}，注册 ${initialIds.length} 个 model entry`,
  );

  /**
   * 重新发现并按差异增删条目（WebUI 触发）。与初次注册一样随停用或停机中止：中止即抛出，不再增删条目。
   * 发现失败同样抛出（WebUI 据此报错）、不增删条目：按空列表处理会把自动发现的条目全部注销
   */
  async function refreshModels(): Promise<{ added: string[]; removed: string[]; total: number }> {
    const next = withCustomModels(await client.fetchRemoteModelIds(lifecycle.use.signal));
    lifecycle.use.signal.throwIfAborted();
    const nextSet = new Set(next);
    const added: string[] = [];
    const removed: string[] = [];
    for (const id of next) {
      if (!registered.has(id)) {
        registerOne(id);
        added.push(id);
      }
    }
    for (const id of [...registered.keys()]) {
      if (!nextSet.has(id)) {
        unregisterOne(id);
        removed.push(id);
      }
    }
    if (added.length || removed.length) {
      logger.use.info(
        `OpenAI 模型列表已刷新: +${added.length} (${added.join(',') || '-'}) / -${removed.length} (${removed.join(',') || '-'}) / 现共 ${registered.size}`,
      );
    } else {
      logger.use.debug(`OpenAI 模型列表已刷新: 无变化 (共 ${registered.size})`);
    }
    return { added, removed, total: registered.size };
  }
}
