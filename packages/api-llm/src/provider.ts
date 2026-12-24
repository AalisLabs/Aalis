import { TextError, type TextRef, textClauses, textOf } from '@aalis/schema-i18n';
import type { ToolCall } from '@aalis/schema-message';
import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  DeniedError,
  isTransient,
  type LLMCapability,
  type LLMModel,
  requestedThinking,
  TransientError,
  tokenUsage,
} from './index.js';
import { t } from './texts.js';

/** 整段请求收到了最终用量后失败。保留重试所用的错误名，记账层只处理最后一次的结果并还原原错。 */
export class ChatFailureWithUsage extends Error {
  constructor(
    cause: unknown,
    readonly usage: NonNullable<ChatResponse['usage']>,
  ) {
    super('收到用量后调用失败', { cause });
    if (isTransient(cause)) this.name = 'TransientError';
  }
}

interface ModelClient {
  chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse>;
  chatStream(model: string, request: ChatModelRequest, level: string | undefined): AsyncIterable<ChatStreamChunk>;
}

/** 重新取模型列表排着队做：每次都在前一次落定后才取，失败只交给对应的调用方 */
export function serialRefresh<A extends unknown[], T>(reload: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (...args) => {
    const run = () => reload(...args);
    const next = tail.then(run, run);
    tail = next;
    return next;
  };
}

/**
 * 每个模型登记一个句柄，同一服务商的句柄共用客户端和刷新方法。上下文长度、能力与推理档位不是只读：重取模型列表后变了的由服务商
 * 就地换成新的，不撤下重登
 */
export class ModelHandle implements LLMModel {
  constructor(
    private readonly client: ModelClient,
    readonly id: string,
    readonly providerId: string,
    public contextLength: number,
    readonly maxOutputTokens: number | undefined,
    public capabilities: readonly LLMCapability[],
    public thinking: LLMModel['thinking'],
    readonly refresh?: LLMModel['refresh'],
  ) {}

  async chat(request: ChatModelRequest) {
    return this.client.chat(this.id, request, requestedThinking(this, request));
  }

  async *chatStream(request: ChatModelRequest) {
    yield* this.client.chatStream(this.id, request, requestedThinking(this, request));
  }
}

export function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function splitModels(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map(s => s.trim())
    .filter(Boolean);
}

export function parseModels(raw: string): string[] {
  return [...new Set(splitModels(raw))];
}

export function networkFailure(err: unknown) {
  if (err instanceof DOMException && err.name === 'TimeoutError') return 'requestTimeout';
  if (err instanceof TypeError) {
    if (err.message === 'fetch failed') return 'unreachable';
    if (err.message === 'terminated') return 'connectionLost';
  }
}

export function isResponseObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface APIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

/** 兼容端点的缓存命中量可由使用方指定读取字段。 */
export function compatUsage(usage: APIUsage, cachedTokens?: (usage: APIUsage) => number | undefined) {
  return tokenUsage(
    usage.prompt_tokens,
    usage.completion_tokens,
    cachedTokens ? cachedTokens(usage) : usage.prompt_tokens_details?.cached_tokens,
    usage.completion_tokens_details?.reasoning_tokens,
    usage.total_tokens,
  );
}

const FINISH_REASONS = ['stop', 'length', 'tool_calls', 'content_filter'] as const;

/**
 * 服务商报的结束原因翻成 {@link ChatResponse.finishReason}：前四种照原样，别的字符串记 other，没报（undefined 或 null）时为
 * undefined，不是字符串的报应答不完整
 */
export function readFinishReason(value: unknown): ChatResponse['finishReason'] {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw incompleteStream();
  return FINISH_REASONS.find(reason => reason === value) ?? 'other';
}

export function hasResponseError(error: unknown): boolean {
  return error != null && error !== false;
}

export function firstChoice<T>(choices: T[] | undefined): T | undefined {
  if (!Array.isArray(choices) || !choices.length) return;
  if (!isResponseObject(choices[0])) throw incompleteStream();
  return choices[0];
}

export function isFunctionCallType(value: unknown): boolean {
  return value === undefined || value === 'function';
}

export function isResponseIndex(index: number): boolean {
  return Number.isSafeInteger(index) && index >= 0;
}

export function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

export function acceptToolId(ids: Set<string>, id: string) {
  if (!isNonBlank(id) || ids.has(id)) throw incompleteStream();
  ids.add(id);
}

/** 整段应答的工具调用列表：null 与缺省一样是没给 */
export function readToolCalls(calls: ToolCall[] | undefined): ToolCall[] | undefined {
  if (calls == null) return;
  if (!Array.isArray(calls)) throw incompleteStream();
  const ids = new Set<string>();
  return calls.map(call => {
    if (
      !isFunctionCallType(call?.type) ||
      !isNonBlank(call?.function?.name) ||
      typeof call.function.arguments !== 'string'
    )
      throw incompleteStream();
    acceptToolId(ids, call.id);
    return copyToolCall(call);
  });
}

/**
 * 解析单模型能力覆盖（textarea）。格式：每行 `<modelId>: cap1,cap2,...`。
 * 返回 Map，写了的模型用这里的能力（覆盖而非叠加）。
 *
 * 模型名里也可以含冒号，能力列表从最后一个冒号之后开始。
 */
export function parseModelCapabilities(raw: string): Map<string, LLMCapability[]> {
  const out = new Map<string, LLMCapability[]>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const modelId = trimmed.slice(0, colonIdx).trim();
    const caps = splitModels(trimmed.slice(colonIdx + 1)) as LLMCapability[];
    if (modelId && caps.length > 0) out.set(modelId, caps);
  }
  return out;
}

/** 解析适配器默认能力（逗号/空格/换行分隔） */
export function parseProviderCapabilities(raw: string): LLMCapability[] {
  return raw.split(/[,\s]/).filter(Boolean) as LLMCapability[];
}
/** 常见状态码的一句提示 */
export function statusHint(status: number) {
  if (status === 401 || status === 403) return 'hintAuth' as const;
  if (status === 402) return 'hintPayment' as const;
  if (status === 404) return 'hintNotFound' as const;
  if (status === 429) return 'hintRateLimit' as const;
  if (status >= 500) return 'hintUpstream' as const;
  return undefined;
}

/** 非 2xx 的状态码报成哪种错：401 至 404 是明说不给用，429 与 5xx 可以原样重发，别的说不清 */
export function statusFailure(status: number) {
  if (status >= 401 && status <= 404) return DeniedError;
  return status === 429 || (status >= 500 && status < 600) ? TransientError : TextError;
}

export function responseErrors(truncate: (body: string, max: number, suffix: string) => string) {
  const bodyExcerpt = (body: string) => truncate(body.replace(/\s+/g, ' ').trim(), 500, '…');
  /** 应答体里的错误说明：解析过的给解析出的值，没解析的给原文 */
  function upstreamMessage(body: unknown): string {
    let data = body;
    try {
      if (typeof body === 'string') data = JSON.parse(body);
    } catch {
      return '';
    }
    const { error, message: own } = (data ?? {}) as { error?: string | { message?: unknown }; message?: unknown };
    const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : own;
    return typeof message === 'string' ? bodyExcerpt(message) : '';
  }

  return { bodyExcerpt, upstreamMessage };
}

interface ProviderTexts {
  (key: 'discoveryNotJson' | 'discoveryNotList', params: { excerpt: string }): TextRef;
  (key: 'discoveryFailed', params: { url: string; error: string | TextRef }): TextRef;
  (key: 'seeLogs' | NonNullable<ReturnType<typeof statusHint>>): TextRef;
  (key: 'apiError', params: { provider: string; status: number }): TextRef;
  (key: 'apiErrorHint', params: { provider: string; status: number; hint: TextRef }): TextRef;
  (key: 'upstreamMessage', params: { message: string }): TextRef;
}

/** 报错连同底层原因写成一句：fetch 连不上时消息固定，原因（拒绝连接、DNS、TLS）在 cause 上 */
export function describeError(err: unknown): string | TextRef {
  const cause = err instanceof Error ? err.cause : undefined;
  const reasons: unknown[] = cause instanceof AggregateError ? cause.errors : cause instanceof Error ? [cause] : [];
  const detail = reasons.map(e => (e instanceof Error ? e.message : String(e))).join('; ');
  return detail ? t('withCause', { error: textOf(err), detail }) : textOf(err);
}

export function providerHttp(t: ProviderTexts, truncate: Parameters<typeof responseErrors>[0]) {
  const { bodyExcerpt, upstreamMessage } = responseErrors(truncate);
  /** 只在带思考字段的请求收到 400 或 422 时附加档位提示。响应体摘录由调用方记入日志。 */
  function httpErrorMessage(provider: string, status: number, body: string, thinkingRejected?: TextRef) {
    const key = statusHint(status);
    const hint = key && t(key);
    const message = upstreamMessage(body);
    return textClauses([
      hint ? t('apiErrorHint', { provider, status, hint }) : t('apiError', { provider, status }),
      message ? t('upstreamMessage', { message }) : t('seeLogs'),
      ...(thinkingRejected && (status === 400 || status === 422) ? [thinkingRejected] : []),
    ]);
  }
  /** 取模型列表里的模型名。连不上、超时、读到一半断开、429 与 5xx 报 {@link TransientError}，过一会儿再取可能就有 */
  async function discoverIds(
    url: string,
    activation: AbortSignal,
    fetchList: (signal: AbortSignal) => Promise<Response>,
    listKey: 'data' | 'models',
    nameKey: 'id' | 'name',
  ): Promise<string[]> {
    let transient = false;
    try {
      // 连接器不设等响应头的时限，激活时也要限制等待时间。
      const res = await fetchList(AbortSignal.any([AbortSignal.timeout(10_000), activation]));
      if (!res.ok) {
        transient = res.status === 429 || res.status >= 500;
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText} - ${bodyExcerpt(body)}`);
      }
      // 单独解析文本，避免把带换行的响应体直接写入错误消息。
      const text = await res.text();
      let data: Record<string, unknown> | null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new TextError(t('discoveryNotJson', { excerpt: bodyExcerpt(text) }));
      }
      const list = data?.[listKey];
      if (!Array.isArray(list) || !list.every(m => isNonBlank(m?.[nameKey]))) {
        throw new TextError(t('discoveryNotList', { excerpt: bodyExcerpt(JSON.stringify(data)) }));
      }
      return list.map(m => m[nameKey]);
    } catch (err) {
      activation.throwIfAborted();
      const Failure = transient || networkFailure(err) ? TransientError : TextError;
      throw new Failure(t('discoveryFailed', { url, error: describeError(err) }), { cause: err });
    }
  }
  return { bodyExcerpt, upstreamMessage, httpErrorMessage, discoverIds };
}

export function requestSignal(request: ChatModelRequest, activation: AbortSignal) {
  return request.signal ? AbortSignal.any([request.signal, activation]) : activation;
}

/** 收到客户端错误状态时，读取错误正文失败仍按已知状态码分类。 */
export async function responseText(response: Response, signal: AbortSignal) {
  try {
    return await response.text();
  } catch (err) {
    signal.throwIfAborted();
    if (response.ok || response.status >= 500) throw err;
    return '';
  }
}

export function copyToolCall(tc: ToolCall): ToolCall {
  return { id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } };
}

/** 工具参数解析成对象：解析不了或不是对象时 {}，与调用方把坏参数换成 {} 的做法一致 */
export function toolArgumentsObject(args: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(args);
    if (isResponseObject(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  return {};
}

export function imageCount(request: ChatModelRequest) {
  return request.messages.reduce((count, m) => count + (m.images?.length ?? 0), 0);
}

export function incompleteStream() {
  return new TextError(t('incompleteStream'));
}

/** 逐行解码，支持跨块的 UTF-8、CRLF 与没有行尾的末行。提前退出时取消剩余响应体并释放读取锁。 */
export async function* responseLines(body: ReadableStream<Uint8Array>, first: () => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let started = false;
  let skipLF = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (!started && !done) {
        started = true;
        first();
      }
      const text = decoder.decode(value, { stream: !done });
      let from = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (skipLF && ch === '\n') {
          from = i + 1;
          skipLF = false;
          continue;
        }
        skipLF = ch === '\r';
        if (!skipLF && ch !== '\n') continue;
        yield buffer + text.slice(from, i);
        buffer = '';
        from = i + 1;
      }
      buffer += text.slice(from);
      if (done) {
        if (buffer) yield buffer;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
