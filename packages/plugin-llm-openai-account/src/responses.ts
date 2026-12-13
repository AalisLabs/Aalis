import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  fetchImageAsDataUrl,
  idleTimeout,
  type LLMCapability,
  type LLMModel,
  requestedThinking,
  type ThinkingLevels,
  TransientError,
} from '@aalis/api-llm';
import type { Network } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textClauses } from '@aalis/schema-i18n';
import { type Message, prepareLLMMessages } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { type Account, RESOURCE } from './account.js';
import { t } from './texts.js';

// ===== 线上的约定（Responses API，订阅额度下的限制） =====

/** 本插件写进 replay 的 format：data 是这次回复的输出条目（推理、回答、函数调用），原样带回下一轮 */
const REPLAY_FORMAT = 'openai-responses';

/** 一个输入或输出条目：形状归 OpenAI，本插件只认 type 与用到的几个字段 */
type Item = Record<string, unknown>;

/** 额度用完：不是瞬时的，重发也一样 */
const USAGE_LIMIT = 'subscription_sharing_usage_limit_exceeded';
/** 这两种是服务端一时不可用，可以重发：应答是 503，按状态码就认得出；回复途中报在流里时按它认 */
const TRANSIENT_CODES = new Set(['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable']);

/** 错误信息与日志里附带的摘录：先去掉这次请求的 access token，空白折叠成一个空格，截到 500 字符 */
const excerpt = (raw: string, token: string) =>
  truncateChars(raw.replaceAll(token, '<令牌>').replace(/\s+/g, ' ').trim(), 500, '…');

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** 流里报的错误（response.failed 的 error、error 事件）写成要抛的错；token 是这次请求的 access token */
function failedError(raw: unknown, token: string): Error {
  const { code, message } = record(raw);
  const codeText = typeof code === 'string' ? code : '?';
  if (code === USAGE_LIMIT) return new TextError(t('usageLimit'));
  const upstream =
    typeof message === 'string' && message ? t('upstreamMessage', { message: excerpt(message, token) }) : t('seeLogs');
  const Failure = TRANSIENT_CODES.has(codeText) || codeText === 'server_error' ? TransientError : TextError;
  return new Failure(textClauses([t('streamFailed', { code: codeText }), upstream]));
}

/**
 * 不是 2xx 的应答写成要抛的错：额度用完、401、403 报给人看的错并写明怎么办，429 与 5xx 可以重发；token 是这次请求的
 * access token
 */
async function httpError(res: Response, token: string): Promise<Error> {
  const raw = await res.text().catch(() => '');
  let code: unknown;
  let message: unknown;
  try {
    const body = record(JSON.parse(raw));
    const error = record(body.error);
    code = error.code ?? body.code;
    message = error.message ?? body.message ?? body.detail;
  } catch {}
  const upstream: TextRef =
    typeof message === 'string' && message
      ? t('upstreamMessage', { message: excerpt(message, token) })
      : raw.trim()
        ? t('upstreamMessage', { message: excerpt(raw, token) })
        : t('seeLogs');
  if (code === USAGE_LIMIT) return new TextError(t('usageLimit'));
  if (code === 'subscription_sharing_user_not_eligible') return new TextError(t('notEligible'));
  if (res.status === 401) return new TextError(textClauses([t('authRejected'), upstream]));
  if (res.status === 403) return new TextError(textClauses([t('forbidden'), upstream]));
  if (res.status === 429) return new TransientError(textClauses([t('rateLimited'), upstream]));
  if (res.status >= 500) return new TransientError(textClauses([t('upstreamError', { status: res.status }), upstream]));
  return new TextError(textClauses([t('apiError', { status: res.status }), upstream]));
}

/** 应答正文按 SSE 读成一个个事件：data 行拼起来按 JSON 解析，解析不了的报认不出；流在一段中间结束的，这段不算（SSE 的规定） */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncIterable<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = function* (block: string): Generator<Record<string, unknown>> {
    const data = block
      .split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      throw new TextError(t('badEvent'));
    }
    yield record(event);
  };
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        yield* parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf('\n\n');
      }
    }
  } finally {
    // 读到一半停下（调用方不再取、流里报错）时放掉连接；读完了再取消不起作用
    await reader.cancel().catch(() => {});
  }
}

// ===== 消息 =====

/** 工具写成顶层函数工具；没写严格模式的写 strict: false（服务端缺省按严格校验参数形状，一般的参数定义过不了） */
const toolOf = (tool: ToolDefinition): Item => ({
  type: 'function',
  name: tool.function.name,
  description: tool.function.description,
  parameters: tool.function.parameters,
  strict: tool.function.strict ?? false,
});

/** 一次回复的结局：response.completed 或 response.incomplete 带的 response */
interface Outcome {
  status: 'completed' | 'incomplete';
  response: Record<string, unknown>;
}

/** 结局写成 done 那一段：工具调用、结束原因、用量与 replay（输出条目为空时不带，调用方按正文带回） */
function doneOf({ status, response }: Outcome): ChatStreamChunk {
  const output = Array.isArray(response.output) ? (response.output as unknown[]).map(record) : [];
  const calls = output.filter(item => item.type === 'function_call');
  const reason = record(response.incomplete_details).reason;
  const usage = record(response.usage);
  const input = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  return {
    done: true,
    toolCalls: calls.length
      ? calls.map(call => ({
          id: String(call.call_id),
          type: 'function' as const,
          function: { name: String(call.name), arguments: typeof call.arguments === 'string' ? call.arguments : '' },
        }))
      : undefined,
    finishReason:
      status === 'completed'
        ? calls.length
          ? 'tool_calls'
          : 'stop'
        : reason === 'max_output_tokens'
          ? 'length'
          : reason === 'content_filter'
            ? 'content_filter'
            : 'other',
    usage:
      input === undefined || outputTokens === undefined
        ? undefined
        : {
            promptTokens: input,
            completionTokens: outputTokens,
            totalTokens: count(usage.total_tokens) ?? input + outputTokens,
            cachedPromptTokens: count(record(usage.input_tokens_details).cached_tokens),
            cacheWritePromptTokens: count(record(usage.input_tokens_details).cache_write_tokens),
            reasoningTokens: count(record(usage.output_tokens_details).reasoning_tokens),
          },
    replay: output.length ? { format: REPLAY_FORMAT, data: output } : undefined,
  };
}

// ===== 客户端（各模型共用） =====

export class ResponsesClient {
  constructor(
    private readonly account: Account,
    private readonly network: Network,
    private readonly logger: Logger,
    private readonly activation: AbortSignal,
    /** 按停顿计的时限（毫秒），见 idleTimeout */
    private readonly timeout: number,
  ) {}

  /** 这次请求的中止信号：调用方的与本插件这次激活的合起来 */
  private signalOf(request: ChatModelRequest): AbortSignal {
    return request.signal ? AbortSignal.any([request.signal, this.activation]) : this.activation;
  }

  /**
   * 请求没拿到完整回复时抛出的错误：调用方中止的抛它的中止原因、本插件停用或重载的报中途停下；已经写成给人看的错（含可以
   * 重发的）原样抛；停顿超时、连不上（没拿到应答）与拿到应答之后读到一半断开（回复没收完）报可以重发的错，记 warn
   */
  private failure(err: unknown, request: ChatModelRequest, timer: AbortSignal, received: boolean): unknown {
    if (request.signal?.aborted) return request.signal.reason;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    this.logger.warn('OpenAI 账号的请求失败:', err);
    if (err instanceof TextError) return err;
    if (timer.aborted) return new TransientError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    return new TransientError(t(received ? 'streamInterrupted' : 'unreachable'), { cause: err });
  }

  async *chatStream(
    model: AccountModel,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
    const body = await this.body(model, request, level);
    this.logger.debug(
      `流式请求 OpenAI 账号${level ? ` (推理 ${level})` : ''}: ${model.id}, ${(body.input as unknown[]).length} 个输入条目`,
    );
    // 交出一段期间不计时：调用方处理一段的时间不算停顿
    const timer = idleTimeout(this.timeout, this.signalOf(request));
    let received = false;
    try {
      const token = await this.account.token();
      const res = await this.network.fetchFixed(`${RESOURCE}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: timer.signal,
      });
      received = true;
      if (!res.ok) throw await httpError(res, token);
      if (!res.body) throw new TransientError(t('streamInterrupted'));
      for await (const chunk of this.read(res.body, timer, token)) {
        timer.pause();
        yield chunk;
        timer.resume();
      }
    } catch (err) {
      throw this.failure(err, request, timer.signal, received);
    }
  }

  /**
   * 流式事件交成契约的增量：正文与函数调用的名字、参数逐段交出并重新计时；推理条目不给文字，开始与结束各交出一次 hiddenReasoning，
   * 不重新计时（没有生成的内容）。结局（completed 或 incomplete）写成 done 那一段；流里报错按错误抛，没有结局就断了报可以重发的错。
   * 别的事件（元数据等）不交出，推理条目的内容随结局的输出带回
   */
  private async *read(
    body: ReadableStream<Uint8Array>,
    timer: ReturnType<typeof idleTimeout>,
    token: string,
  ): AsyncIterable<ChatStreamChunk> {
    /** 正在生成的函数调用：按输出序号找，值是名字与已收到的参数；序号在交出的工具调用里的位置是加进来的先后 */
    const calls = new Map<unknown, { name: string; args: string }>();
    const progress = (index: unknown): ChatStreamChunk => {
      const call = calls.get(index) as { name: string; args: string };
      return {
        toolCallProgress: {
          index: [...calls.keys()].indexOf(index),
          name: call.name,
          charsAccumulated: call.args.length,
        },
      };
    };
    let outcome: Outcome | undefined;
    for await (const event of sseEvents(body)) {
      switch (event.type) {
        case 'response.output_text.delta':
          if (typeof event.delta === 'string' && event.delta) {
            timer.touch();
            yield { contentDelta: event.delta };
          }
          break;
        case 'response.output_item.added': {
          const item = record(event.item);
          if (item.type === 'reasoning') yield { hiddenReasoning: 'start' };
          if (item.type !== 'function_call') break;
          calls.set(event.output_index, { name: String(item.name), args: '' });
          timer.touch();
          yield progress(event.output_index);
          break;
        }
        case 'response.output_item.done':
          if (record(event.item).type === 'reasoning') yield { hiddenReasoning: 'end' };
          break;
        case 'response.function_call_arguments.delta': {
          const call = calls.get(event.output_index);
          if (!call || typeof event.delta !== 'string' || !event.delta) break;
          call.args += event.delta;
          timer.touch();
          yield progress(event.output_index);
          break;
        }
        case 'response.completed':
          outcome = { status: 'completed', response: record(event.response) };
          break;
        case 'response.incomplete':
          outcome = { status: 'incomplete', response: record(event.response) };
          break;
        case 'response.failed':
          throw failedError(record(event.response).error, token);
        case 'error':
          throw failedError(event.error ?? event, token);
      }
    }
    timer.signal.throwIfAborted();
    if (!outcome) throw new TransientError(t('streamInterrupted'));
    yield doneOf(outcome);
  }

  /**
   * 请求体：开头连续的系统消息进 instructions，之后的写成输入条目（见 itemsOf）；不发采样参数与输出上限（订阅额度下不收），
   * 能推理的模型写档位，推理的加密内容要回来（store: false 下带回下一轮靠它）
   */
  private async body(
    model: AccountModel,
    request: ChatModelRequest,
    level: string | undefined,
  ): Promise<Record<string, unknown>> {
    const prepared = prepareLLMMessages(request.messages);
    let head = 0;
    while (head < prepared.length && prepared[head].role === 'system') head++;
    const instructions = prepared
      .slice(0, head)
      .map(m => m.content ?? '')
      .filter(content => content.trim())
      .join('\n\n');
    const input = (await Promise.all(prepared.slice(head).map(m => this.itemsOf(m, request)))).flat();
    return {
      model: model.id,
      ...(instructions ? { instructions } : {}),
      input,
      ...(request.tools?.length
        ? { tools: request.tools.map(toolOf), ...(request.toolChoice && { tool_choice: request.toolChoice }) }
        : {}),
      ...(level !== undefined ? { reasoning: { effort: level } } : {}),
      include: ['reasoning.encrypted_content'],
      store: false,
      stream: true,
    };
  }

  /**
   * 一条消息（prepareLLMMessages 之后只有四种角色）写成的输入条目：assistant 带本插件的 replay 时原样放回它的输出条目，否则
   * 写正文与函数调用；tool 写成 function_call_output；user 写正文与图；后面的 system 写成 developer（system 角色的条目不收）
   */
  private async itemsOf(m: Message, request: ChatModelRequest): Promise<Item[]> {
    const content = m.content?.trim() ? m.content : '';
    switch (m.role) {
      case 'assistant':
        if (m.replay?.format === REPLAY_FORMAT) return m.replay.data as Item[];
        return [
          ...(content ? [{ role: 'assistant', content }] : []),
          ...(m.toolCalls ?? []).map(call => ({
            type: 'function_call',
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        ];
      case 'tool':
        return [{ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content ?? '' }];
      case 'user': {
        const images = m.images?.length ? await this.images(m.images, request) : [];
        if (images.length === 0) return content ? [{ role: 'user', content }] : [];
        return [{ role: 'user', content: [...(content ? [{ type: 'input_text', text: content }] : []), ...images] }];
      }
      default:
        return content ? [{ role: 'developer', content }] : [];
    }
  }

  /**
   * 交给模型的图写成 input_image：网址形式的经网络服务取回、内联成 data URL（见 fetchImageAsDataUrl），取不到的、不是 jpeg、
   * png、gif、webp 的丢掉并告警；requireImages 时一张都没留下就抛
   */
  private async images(images: string[], request: ChatModelRequest): Promise<Item[]> {
    const items = await Promise.all(
      images.map(async (image): Promise<Item | undefined> => {
        let url = image;
        if (/^https?:\/\//i.test(image)) {
          try {
            url = await fetchImageAsDataUrl(this.network.fetchUntrusted, image, this.signalOf(request));
          } catch (err) {
            request.signal?.throwIfAborted();
            if (this.activation.aborted) throw new TextError(t('pluginStopped'));
            this.logger.warn(`取不到图片，这张不交给模型: ${image}`, err);
            return undefined;
          }
        }
        if (!/^data:image\/(jpe?g|png|gif|webp);base64,/i.test(url)) {
          this.logger.warn(`模型服务不收这种图片，这张不交给模型: ${url.slice(0, 40)}`);
          return undefined;
        }
        return { type: 'input_image', image_url: url };
      }),
    );
    const kept = items.filter(item => item !== undefined);
    if (kept.length === 0 && request.requireImages === true) {
      throw new TextError(t('imagesUnavailable', { count: images.length }));
    }
    return kept;
  }
}

// ===== 每个模型一个条目 =====

export class AccountModel implements LLMModel {
  constructor(
    private readonly client: ResponsesClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly capabilities: readonly LLMCapability[],
    /** 能推理的模型才有：档位取账号模型列表里的 */
    readonly thinking: ThinkingLevels | undefined,
    /** 重新取账号的模型列表、按差异增删条目（同一个账号的各条目共用） */
    private readonly resync: () => Promise<{ added: string[]; removed: string[]; total: number }>,
  ) {}

  refresh(): Promise<{ added: string[]; removed: string[]; total: number }> {
    return this.resync();
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this, request, requestedThinking(this, request));
  }

  /** 经同一条流式请求、收齐了交回（订阅额度下只收流式请求） */
  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    let content = '';
    let done: ChatStreamChunk = {};
    for await (const chunk of this.chatStream(request)) {
      content += chunk.contentDelta ?? '';
      if (chunk.done) done = chunk;
    }
    return {
      content: content || null,
      toolCalls: done.toolCalls,
      usage: done.usage,
      finishReason: done.finishReason,
      replay: done.replay,
    };
  }
}
