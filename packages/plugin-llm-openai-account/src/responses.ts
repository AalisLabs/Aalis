import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  DeniedError,
  fetchImageAsDataUrl,
  idleTimeout,
  imageCount,
  isCount,
  requestSignal,
  responseErrors,
  responseLines,
  statusFailure,
  TransientError,
  tokenUsage,
  toolArgumentsObject,
} from '@aalis/api-llm';
import type { Network } from '@aalis/api-network';
import { isWebUrl } from '@aalis/api-storage';
import type { ToolDefinition } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textClauses } from '@aalis/schema-i18n';
import { type Message, originalFunctionNames, prepareLLMMessages, wireFunctionName } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { type Account, type Grant, jsonOf, logged, RESOURCE, record } from './account.js';
import { t } from './texts.js';

// ===== 线上的约定（Responses API，订阅额度下的限制） =====

/**
 * 本插件写进 replay 的 format：data 是这次回复的输出条目（推理、回答、函数调用），原样带回下一次请求。带上产生它的登记的 client id：
 * 推理的加密内容只有原来的账号认得，换了账号的按正文与工具调用写
 */
const replayFormat = (clientId: string) => `openai-responses:${clientId}`;

/** 一个输入或输出条目：形状归 OpenAI，本插件只认 type 与用到的几个字段 */
type Item = Record<string, unknown>;

/**
 * 函数名的上限：Responses API 的文档没写函数名的格式，按同一家 Chat Completions 文档写明的发（只含字母、数字、`_` 与 `-`，至多
 * 64 个字符）；Responses API 超过 64 个字符整份请求被拒来自使用者的报告，不是服务商的原文
 */
const NAME_LIMIT = 64;

/** ChatGPT 设置里查看与管理订阅用量的一页：额度用完的报错与账号页的链接都指向它 */
export const USAGE_PAGE = 'https://chatgpt.com/settings/usage';
/** 明说不给用的两种：额度用完（状态码与限速一样是 429），账号或工作区不能用订阅额度。在流里与应答体里报的是同一句 */
const DENIALS: ReadonlyMap<unknown, TextRef> = new Map([
  ['subscription_sharing_usage_limit_exceeded', t('usageLimit', { url: USAGE_PAGE })],
  ['subscription_sharing_user_not_eligible', t('notEligible')],
]);
/** 流里报的这几种可以重发：前两种是服务端一时不可用，后一种是限速。应答不是 2xx 时按状态码（503、429）认 */
const TRANSIENT_CODES = new Set([
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable',
  'rate_limit_exceeded',
]);

const { bodyExcerpt } = responseErrors(truncateChars);

/** 上游的说明写成报错里的一句：先去掉这次请求的 access token 再摘录；空白的写详情见日志 */
const upstreamOf = (message: string, token: string) =>
  message.trim() ? t('upstreamMessage', { message: bodyExcerpt(message.replaceAll(token, '<令牌>')) }) : t('seeLogs');

/** 流里报的错误（response.failed 的 error、error 事件）写成要抛的错；token 是这次请求的 access token */
function failedError(raw: unknown, token: string): Error {
  const { code, message } = record(raw);
  const codeText = typeof code === 'string' ? code : '?';
  const denial = DENIALS.get(code);
  if (denial) return new DeniedError(denial);
  const upstream = upstreamOf(typeof message === 'string' ? message : '', token);
  const Failure = TRANSIENT_CODES.has(codeText) || codeText === 'server_error' ? TransientError : TextError;
  return new Failure(textClauses([t('streamFailed', { code: codeText }), upstream]));
}

/**
 * 不是 2xx 的应答写成要抛的错：额度用完、401、403 写明怎么办，报成哪种按状态码（statusFailure）；token 是这次请求的
 * access token
 */
export async function httpError(res: Response, token: string): Promise<Error> {
  const raw = await res.text().catch(() => '');
  const body = jsonOf(raw);
  const error = record(body.error);
  const code = error.code ?? body.code;
  const message = error.message ?? body.message ?? body.detail;
  const upstream = upstreamOf(typeof message === 'string' && message ? message : raw, token);
  const denial = DENIALS.get(code);
  if (denial) return new DeniedError(denial);
  if (res.status === 401) return new DeniedError(textClauses([t('authRejected'), upstream]));
  if (res.status === 403) return new DeniedError(textClauses([t('forbidden'), upstream]));
  if (res.status === 429) return new TransientError(textClauses([t('rateLimited'), upstream]));
  if (res.status >= 500) return new TransientError(textClauses([t('upstreamError', { status: res.status }), upstream]));
  return new (statusFailure(res.status))(textClauses([t('apiError', { status: res.status }), upstream]));
}

/**
 * 拿账号的令牌发一次请求，交回应答与发它的令牌。回 401 时放掉这个应答，按这一枚被拒的令牌再要一枚（别的请求已经换掉的直接用现在
 * 的，还是它就续期），只重发这一次。signal 先结束时不再等令牌
 */
export async function sendAs(
  account: Account,
  signal: AbortSignal,
  send: (grant: Grant) => Promise<Response>,
): Promise<{ res: Response; grant: Grant }> {
  let grant = await account.token(signal);
  let res = await send(grant);
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    grant = await account.token(signal, grant.token);
    res = await send(grant);
  }
  return { res, grant };
}

/** 应答正文按 SSE 读成一个个事件：data 行拼起来按 JSON 解析，解析不了的报认不出；流在一段中间结束的，这段不算（SSE 的规定） */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncIterable<Record<string, unknown>> {
  let data: string[] = [];
  for await (const line of responseLines(body, () => {})) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    if (line) continue;
    const text = data.join('\n');
    data = [];
    if (!text) continue;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      throw new TextError(t('badEvent'));
    }
    yield record(event);
  }
}

// ===== 消息 =====

/** 工具写成顶层函数工具；没写严格模式的写 strict: false（服务端缺省按严格校验参数形状，一般的参数定义过不了） */
const toolOf = (tool: ToolDefinition): Item => ({
  type: 'function',
  name: wireFunctionName(tool.function.name, NAME_LIMIT),
  description: tool.function.description,
  parameters: tool.function.parameters,
  strict: tool.function.strict ?? false,
});

/**
 * 一条消息（prepareLLMMessages 之后只有四种角色）写成的输入条目：assistant 带着这个登记（clientId）的 replay 时原样放回它的输出
 * 条目，否则写正文与函数调用；tool 写成 function_call_output；user 写正文与图（images 是取好的）；后面的 system 写成 developer
 * （system 角色的条目不收）
 */
function itemsOf(m: Message, images: Item[], clientId: string): Item[] {
  const content = m.content?.trim() ? m.content : '';
  switch (m.role) {
    case 'assistant':
      if (m.replay?.format === replayFormat(clientId)) return m.replay.data as Item[];
      return [
        ...(content ? [{ role: 'assistant', content }] : []),
        ...(m.toolCalls ?? []).map(call => ({
          type: 'function_call',
          call_id: call.id,
          name: wireFunctionName(call.function.name, NAME_LIMIT),
          arguments: call.function.arguments,
        })),
      ];
    case 'tool':
      return [{ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content ?? '' }];
    case 'user':
      if (images.length === 0) return content ? [{ role: 'user', content }] : [];
      return [{ role: 'user', content: [...(content ? [{ type: 'input_text', text: content }] : []), ...images] }];
    default:
      return content ? [{ role: 'developer', content }] : [];
  }
}

/** 一次回复的结局：response.completed 或 response.incomplete 带的 response */
interface Outcome {
  status: 'completed' | 'incomplete';
  response: Record<string, unknown>;
}

/** 带回的输出条目：参数解析不了的函数调用（回复没写完就停下时，最后那次可能断在半路）换成 {}，别的原样 */
const replayable = (item: Item): Item =>
  item.type === 'function_call' && !Object.keys(toolArgumentsObject(String(item.arguments))).length
    ? { ...item, arguments: '{}' }
    : item;

/**
 * 结局写成 done 那一段：工具调用（original 把名字换回原名）、结束原因、用量与 replay（输出条目见 replayable，为空时不带，调用方按正文
 * 带回；clientId 是这次请求所用登记的，见 replayFormat）
 */
function doneOf({ status, response }: Outcome, clientId: string, original: (wire: string) => string): ChatStreamChunk {
  const output = Array.isArray(response.output) ? (response.output as unknown[]).map(record) : [];
  const calls = output.filter(item => item.type === 'function_call');
  const reason = record(response.incomplete_details).reason;
  const usage = record(response.usage);
  const { cached_tokens: cached, cache_write_tokens: cacheWrite } = record(usage.input_tokens_details);
  const tokens = tokenUsage(
    usage.input_tokens,
    usage.output_tokens,
    cached,
    record(usage.output_tokens_details).reasoning_tokens,
    usage.total_tokens,
  );
  if (tokens && isCount(cacheWrite)) tokens.cacheWritePromptTokens = Math.min(cacheWrite, tokens.promptTokens);
  return {
    done: true,
    toolCalls: calls.length
      ? calls.map(call => ({
          id: String(call.call_id),
          type: 'function' as const,
          function: {
            name: original(String(call.name)),
            arguments: typeof call.arguments === 'string' ? call.arguments : '',
          },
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
    usage: tokens,
    replay: output.length ? { format: replayFormat(clientId), data: output.map(replayable) } : undefined,
  };
}

// ===== 客户端（各模型共用） =====

export class ResponsesClient {
  /** 现有的模型列表是用哪个登记（client id）取的，档位只对它写（见 body） */
  listedFor?: string;

  constructor(
    private readonly account: Account,
    private readonly network: Network,
    private readonly logger: Logger,
    private readonly activation: AbortSignal,
    /** 按停顿计的时限（毫秒），见 idleTimeout */
    private readonly timeout: number,
  ) {}

  /**
   * 请求没拿到完整回复时抛出的错误：调用方中止的抛它的中止原因、本插件停用或重载的报中途停下、退出了登录（untilSignOut 是
   * 发请求时账号的 signal）的报还没登录；已经写成给人看的错（含可以重发的）原样抛；停顿超时、连不上（没拿到应答）与拿到应答
   * 之后读到一半断开（回复没收完）报可以重发的错。原因记 warn，抛出处已记过的不再记
   */
  private failure(
    err: unknown,
    request: ChatModelRequest,
    timer: AbortSignal,
    received: boolean,
    untilSignOut: AbortSignal,
  ): unknown {
    if (request.signal?.aborted) return request.signal.reason;
    if (this.activation.aborted) return new TextError(t('pluginStopped'));
    if (untilSignOut.aborted) return new DeniedError(t('notSignedIn'));
    if (!logged(err)) this.logger.warn('OpenAI 账号的请求失败:', err);
    if (err instanceof TextError) return err;
    if (timer.aborted) return new TransientError(t('requestTimeout', { seconds: this.timeout / 1000 }));
    return new TransientError(t(received ? 'streamInterrupted' : 'unreachable'), { cause: err });
  }

  async *chatStream(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): AsyncIterable<ChatStreamChunk> {
    if (this.activation.aborted) throw new TextError(t('pluginClosed'));
    const original = originalFunctionNames(
      request,
      NAME_LIMIT,
      clash => new TextError(t('toolNameClash', { limit: NAME_LIMIT, ...clash })),
    );
    const bodyFor = await this.body(model, request, level);
    this.logger.debug(
      `流式请求 OpenAI 账号${level ? ` (推理 ${level})` : ''}: ${model}, ${request.messages.length} 条消息`,
    );
    // 交出一段期间不计时：调用方处理一段的时间不算停顿。退出登录时随之中止
    const untilSignOut = this.account.signal;
    const timer = idleTimeout(this.timeout, requestSignal(request, AbortSignal.any([this.activation, untilSignOut])));
    let received = false;
    try {
      const { res, grant } = await sendAs(this.account, timer.signal, ({ token, clientId }) =>
        this.network.fetchFixed(`${RESOURCE}/responses`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(bodyFor(clientId)),
          signal: timer.signal,
        }),
      );
      received = true;
      if (!res.ok) throw await httpError(res, grant.token);
      if (!res.body) throw new TransientError(t('streamInterrupted'));
      for await (const chunk of this.read(res.body, timer, grant, original)) {
        timer.pause();
        yield chunk;
        timer.resume();
      }
    } catch (err) {
      throw this.failure(err, request, timer.signal, received, untilSignOut);
    }
  }

  /**
   * 流式事件交成契约的增量：正文与函数调用的名字、参数逐段交出并重新计时；推理条目不给文字，开始与结束各交出一次 hiddenReasoning，
   * 不重新计时（没有生成的内容）。推理条目开着时（它开始之后、它结束或别的输出条目开始之前）保活事件也重新计时：服务端想的期间
   * 只发保活事件，想得久的请求不当成停住；别的时候保活事件不重新计时。收到结局（completed 或 incomplete）就收住、写成 done 那一段，
   * 不等流结束：回复已经收全，之后连接断了或迟迟不关都不影响它；流里报错按错误抛，没有结局就断了报可以重发的错。别的事件（元数据
   * 等）不交出，推理条目的内容随结局的输出带回。original 把函数调用的名字换回原名
   */
  private async *read(
    body: ReadableStream<Uint8Array>,
    timer: ReturnType<typeof idleTimeout>,
    { token, clientId }: Grant,
    original: (wire: string) => string,
  ): AsyncIterable<ChatStreamChunk> {
    /** 正在生成的函数调用：按输出序号找，值是原名与已收到的参数；序号在交出的工具调用里的位置是加进来的先后 */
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
    let reasoning = false;
    for await (const event of sseEvents(body)) {
      switch (event.type) {
        case 'keepalive':
          if (reasoning) timer.touch();
          break;
        case 'response.output_text.delta':
          if (typeof event.delta === 'string' && event.delta) {
            timer.touch();
            yield { contentDelta: event.delta };
          }
          break;
        case 'response.output_item.added': {
          const item = record(event.item);
          reasoning = item.type === 'reasoning';
          if (reasoning) yield { hiddenReasoning: 'start' };
          if (item.type !== 'function_call') break;
          calls.set(event.output_index, { name: original(String(item.name)), args: '' });
          timer.touch();
          yield progress(event.output_index);
          break;
        }
        case 'response.output_item.done':
          if (record(event.item).type === 'reasoning') {
            reasoning = false;
            yield { hiddenReasoning: 'end' };
          }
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
      if (outcome) break;
    }
    timer.signal.throwIfAborted();
    if (!outcome) throw new TransientError(t('streamInterrupted'));
    yield doneOf(outcome, clientId, original);
  }

  /** 经同一条流式请求、收齐了交回（订阅额度下只收流式请求） */
  async chat(model: string, request: ChatModelRequest, level: string | undefined): Promise<ChatResponse> {
    let content = '';
    let done: ChatStreamChunk = {};
    for await (const chunk of this.chatStream(model, request, level)) {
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

  /**
   * 交回按登记写请求体的函数：历史里的 replay 只带给产生它的登记（见 itemsOf），用哪个登记发要到取得令牌、或回 401 换了令牌才知道，
   * 图在这之前取好。开头连续的系统消息进 instructions，之后的写成输入条目；requireImages 时整个请求一张图都没留下就抛。不发采样
   * 参数与输出上限（订阅额度下不收），能推理的模型写档位，推理的加密内容要回来（store: false 下带回下一轮靠它）。
   * 档位来自发起时的模型列表，发出时已经换了账号的不写（那个账号的列表里可能没有这一档），由服务端定
   */
  private async body(
    model: string,
    request: ChatModelRequest,
    level: string | undefined,
  ): Promise<(clientId: string) => Record<string, unknown>> {
    const { listedFor } = this;
    const prepared = prepareLLMMessages(request.messages);
    let head = 0;
    while (head < prepared.length && prepared[head].role === 'system') head++;
    const instructions = prepared
      .slice(0, head)
      .map(m => m.content ?? '')
      .filter(content => content.trim())
      .join('\n\n');
    const rest = prepared.slice(head);
    const images = await Promise.all(
      rest.map(m => (m.role === 'user' && m.images?.length ? this.images(m.images, request) : [])),
    );
    if (request.requireImages && images.every(kept => kept.length === 0))
      throw new TextError(t('imagesUnavailable', { count: imageCount(request) }));
    return clientId => ({
      model,
      ...(instructions ? { instructions } : {}),
      input: rest.flatMap((m, i) => itemsOf(m, images[i], clientId)),
      ...(request.tools?.length
        ? { tools: request.tools.map(toolOf), ...(request.toolChoice && { tool_choice: request.toolChoice }) }
        : {}),
      ...(level !== undefined && clientId === listedFor ? { reasoning: { effort: level } } : {}),
      include: ['reasoning.encrypted_content'],
      store: false,
      stream: true,
    });
  }

  /**
   * 交给模型的图写成 input_image：网址形式的经网络服务取回、内联成 data URL（见 fetchImageAsDataUrl），取不到的、不是 jpeg、
   * png、gif、webp 的丢掉并告警
   */
  private async images(images: string[], request: ChatModelRequest): Promise<Item[]> {
    const items = await Promise.all(
      images.map(async (image): Promise<Item | undefined> => {
        let url = image;
        if (isWebUrl(image)) {
          try {
            url = await fetchImageAsDataUrl(
              this.network.fetchUntrusted,
              image,
              requestSignal(request, this.activation),
            );
          } catch (err) {
            request.signal?.throwIfAborted();
            if (this.activation.aborted) throw new TextError(t('pluginStopped'));
            this.logger.warn(`取不到图片，这张不交给模型: ${URL.parse(image)?.hostname ?? ''}`, err);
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
    return items.filter(item => item !== undefined);
  }
}
