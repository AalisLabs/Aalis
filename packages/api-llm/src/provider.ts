import { TextError } from '@aalis/schema-i18n';
import type { ToolCall } from '@aalis/schema-message';
import type { ChatModelRequest, LLMCapability } from './index.js';
import { t } from './texts.js';

export function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 解析自定义模型列表：支持逗号分隔和换行分隔；重复的 id 只留第一次出现的那个，登记与计数都按它 */
export function parseModels(raw: string): string[] {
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
 * 解析单模型能力覆盖（textarea）。格式：每行 `<modelId>: cap1,cap2,...`。
 * 返回 Map，写了的模型用这里的能力（覆盖而非叠加）。
 *
 * 模型名里也可以含冒号，能力列表从最后一个冒号之后开始。
 */
export function parseModelCapabilities(raw: string): Map<string, LLMCapability[]> {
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

export function errorDetail(err: unknown) {
  const cause = err instanceof Error ? err.cause : undefined;
  const reasons: unknown[] = cause instanceof AggregateError ? cause.errors : cause instanceof Error ? [cause] : [];
  return reasons.map(e => (e instanceof Error ? e.message : String(e))).join('; ');
}

export function responseErrors(truncate: (body: string, max: number, suffix: string) => string) {
  const bodyExcerpt = (body: string) => truncate(body.replace(/\s+/g, ' ').trim(), 500, '…');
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

  return { bodyExcerpt, upstreamMessage };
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
