// ----- LLM 服务接口 -----
//
// 提供完整的 LLM 抽象 + 能力声明框架。
// 任何需要调用或实现 LLM 服务的插件都应从本包导入相关类型。

import type { Events } from '@aalis/api-events';
import { readCapped } from '@aalis/api-network';
import type { ToolDefinition } from '@aalis/api-tools';
import type { ProviderEntry, ServiceSelection } from '@aalis/core';
import { defineService } from '@aalis/core';
import { configError, type SchemaField } from '@aalis/schema-config';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import type { Message, ProviderReplay, SessionStepMessage, ToolCall } from '@aalis/schema-message';
import { ChatFailureWithUsage } from './provider.js';
import { t } from './texts.js';

export * from './provider.js';

export interface ChatResponse {
  content: string | null;
  /**
   * 模型的工具调用，按模型写的先后排：回复没写完就停下时，参数断在半路的只会是最后一次。函数名是 Aalis 里的原名（请求的工具声明与历史
   * 里写的名字）：服务商收的函数名格式不同时，发出时的改写与交回之前的换回由服务商适配负责（共用的写法见 schema-message 的
   * wireFunctionName）
   */
  toolCalls?: ToolCall[];
  reasoningContent?: string | null;
  /**
   * 服务商报的用量：各数都是非负有限数，子项不超过所属项（如 cachedPromptTokens 不超过 promptTokens）。服务商交出前自己规整
   * （可用 {@link tokenUsage}），{@link metered} 记账时照用
   */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /**
     * promptTokens 中由 provider 前缀缓存命中的部分（≤ promptTokens）。
     *
     * 计费意义：命中部分通常远低于常规输入价（DeepSeek 上下文缓存约 1/10）。
     * 服务商未报告时省略此字段，`undefined` 表示"不可知"，
     * 与 `0`（明确无命中）语义不同，消费方不要用 `?? 0` 抹平二者。
     */
    cachedPromptTokens?: number;
    /** completionTokens 中思考用的部分。服务商不报时省略，`undefined` 表示不可知，与 `0` 不同 */
    reasoningTokens?: number;
    /** promptTokens 中这次写进 provider 前缀缓存的部分（≤ promptTokens）；不报时省略，与 `0`（明确没写）语义不同 */
    cacheWritePromptTokens?: number;
    /**
     * 服务商把这次调用分成几次尝试、各自计费时（如服务端回退：拒答的那次与接着答的备用模型那次分开计费），按先后列出各次：
     * model 是那次实际跑的模型，其余各数同上面的同名字段，只算那一次。有它时以它为准：记账逐项记在各自的模型下，上面各数
     * 只是交回这条回复的那一次。没有时上面各数就是这次调用的全部用量，记一条，模型是登记的模型
     */
    attempts?: Array<Omit<NonNullable<ChatResponse['usage']>, 'attempts'> & { model: string }>;
  };
  /**
   * 服务商按各自协议归一化的结束原因，未报告时省略，无法归类时为 other。
   * length 表示在输出上限处停下，content_filter 表示被服务商的内容审查拦下，这两种正文可能不完整、也可能没有。消费方只据此认截断，
   * 不按用量或内容去猜。
   */
  finishReason?: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other';
  /** 服务商要随这条回复原样带回的数据，调用方把回复作为 assistant 消息再交给同一个服务商时写进它的 replay */
  replay?: ProviderReplay;
}

/**
 * 工具调用增量进度（非完整 ToolCall，仅用于 UI 提示「正在生成」）。
 * 提供者按调用分别交出进度。仅收到调用标识或空参数增量时，可能没有进度。
 */
export interface ToolCallProgress {
  /**
   * 调用的位次，按调用首次出现的先后从 0 起分配。服务端回退（见 {@link ChatResponse.usage} 的 attempts）丢掉回退之前的调用，
   * 之后从 0 重新分配，回退之前报过的位次可能再分给回退之后的另一个调用。交出的 toolCalls 只含没丢掉的调用，每个调用的位次
   * 就是它在 toolCalls 里的下标；丢掉的调用（回退之前的，拒答时的全部）报过的位次对不上交出的调用。按位次配工具卡、卡上的
   * 工具名取第一次进度的、开始执行时按交出的调用换掉的调用方，回退之后由同一位次的调用接手回退之前那次的卡：生成参数期间卡上
   * 可能仍是被丢弃的那个工具名，开始执行时改对
   */
  index: number;
  /** 当前已确定的函数名，是 Aalis 里的原名（见 {@link ChatResponse.toolCalls}）；名称尚未到达时为空串 */
  name: string;
  /** 已累积的 arguments JSON 字符数（不含 name），用于显示进度 */
  charsAccumulated: number;
}

export interface ChatStreamChunk {
  contentDelta?: string;
  reasoningDelta?: string;
  /**
   * 模型在思考、服务商却不给思考的文字时（只有加密内容或什么都没有），一段思考开始时报 'start'、结束时报 'end'，调用方据此计时。
   * 给文字的思考用 reasoningDelta，不报这个。它单独成一片，这样的片不算交出了内容：{@link retrying} 之后遇到瞬时失败照样重发，
   * 重发的那次再报一次开始，调用方接着同一段思考算
   */
  hiddenReasoning?: 'start' | 'end';
  /** 模型的工具调用，函数名是 Aalis 里的原名，见 {@link ChatResponse.toolCalls} */
  toolCalls?: ToolCall[];
  /** 工具调用生成进度（与 toolCalls 互斥：前者是增量提示，后者是最终结果） */
  toolCallProgress?: ToolCallProgress;
  done?: boolean;
  /** 见 {@link ChatResponse.usage} */
  usage?: ChatResponse['usage'];
  /** 结束原因，随 done 那一段给出，见 {@link ChatResponse.finishReason} */
  finishReason?: ChatResponse['finishReason'];
  /** 随 done 那一段给出，见 {@link ChatResponse.replay} */
  replay?: ProviderReplay;
}

// ----- per-model service entry -----
//
// 每个 LLM model 是 ServiceContainer 'llm' 服务名下独立的 entry。
//   - 每个条目携带该模型声明的能力
//   - `resolveLLMModel(llm, ref, ['vision'])` 按条目业务句柄上的元数据 `use.capabilities` 直接命中合适 model
//     （消费方过滤，不是 DI 选择）

/** 条目已绑定模型与服务商，请求不含 model 和 provider 字段。 */
export interface ChatModelRequest {
  messages: Message[];
  tools?: ToolDefinition[];
  /**
   * none：带着工具定义发（请求开头不变，缓存照常命中），这一次不许模型调用。提供者的接口不认这个选项时照常发工具定义、不保证
   */
  toolChoice?: 'none';
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * 深度思考的档位：模型声明的 {@link LLMModel.thinking} 里某一档的 id；没带时按模型的默认档。模型不能调（没声明档位）时
   * 不带，带了模型没有的档位提供者拒绝（见 {@link requestedThinking}）
   */
  think?: string;
  /**
   * 消息里的图片是否为必需载荷。缺省 false。
   *
   * false（附带图片，如把群消息附件一并递给主模型）：图片取不到时 provider 应
   * warn 并按纯文本继续，不打断这一轮。
   * true（图片就是全部内容，如视觉识别）：一张都取不到就该抛——否则视觉模型只
   * 看得到 prompt 里的占位文字，会照着编出一段描述，而调用方拿到非空内容便记成
   * 成功，失败被伪装成幻觉。
   *
   * 这个判断只有调用方做得了，provider 无从区分两种语义。
   */
  requireImages?: boolean;
  /** 这次调用做什么用，记账用：给人看的短语，如「对话」「摘要」「识图」「子代理」。调用方填，可以缺 */
  purpose?: string;
  /**
   * 这次调用所在的会话。调用方填，可以缺。记账用，提供方也可以拿它让服务商认出同一段对话（如命中前缀缓存）；它里面可能有聊天账号，
   * 不原样发给服务商
   */
  sessionId?: string;
  /** 调用方的插件实例，记账用：经 `llm` 的绑定接口调用时按调用方这次激活填上，调用方自己填的不算 */
  caller?: string;
}

/**
 * 单个 LLM model 的 service entry。
 *
 * 一个 LLM provider 插件实例按其发现的模型列表，
 * 在 apply() 期间为**每个 model 单独**调用 `provide(llm, modelHandle, { entryId })`，
 * model handle 上的 capabilities 字段诚实地反映该 model 的能力。
 *
 * 调用约定：
 *   const handle = resolveLLMModel(llm, ref, ['vision'])?.use;
 *   await handle?.chat({ messages });   // entry 已知道是哪个 model
 *
 * 默认 model 是 llm 服务的偏好，由用户经管理面（WebUI 或宿主配置的 `servicePreferences`）设为 `<provider>/<model>`。
 */
export interface LLMModel {
  /** model id（provider 内唯一，如 'gpt-4o'）。来源：provider plugin 注册时填入。 */
  readonly id: string;
  /** 该 model 所属 provider 的 contextId（即 plugin instanceId）。 */
  readonly providerId: string;
  /** 上下文窗口 tokens。用于上层做 prompt 截断决策。 */
  readonly contextLength: number;
  /**
   * Provider 建议的最大输出 token（per-model 上限提示）。可选。
   * Agent 用于计算 tokenBudget 预留：`tokenBudget ≈ contextLength - min(maxOutputTokens, contextLength / 4) - safetyMargin`。
   * 调用方未在 ChatModelRequest 显式指定时，Provider 会以此为默认。
   */
  readonly maxOutputTokens?: number;

  /**
   * 该 model 的能力元数据（chat/vision/tool_calling/audio/video…）。
   * 这是「模型能干啥」的领域数据——供 media 发现可处理图/音/视的模型、前端下拉展示与过滤用，
   * **不是** DI 选择机制（服务选择一律走配置 + 按名解析）。provider 注册时填。
   */
  readonly capabilities: readonly LLMCapability[];

  /** 能调深度思考的模型允许的档位；不能调的模型不声明 */
  readonly thinking?: ThinkingLevels;

  chat(request: ChatModelRequest): Promise<ChatResponse>;
  chatStream?(request: ChatModelRequest): AsyncIterable<ChatStreamChunk>;

  /**
   * 让管理面板（webui）触发该 provider 重新探测远端模型列表并 diff 当前已注册 entries。
   *
   * - **远端动态发现型** provider（Ollama / OpenAI）应实现：重新拉取模型列表端点（如 `{baseUrl}/models`）等
   *   并合并 `customModels`、按 model id 增删 `'llm'` entries。还在列表里的不撤下重登（撤下会打断正在
   *   用它的调用方，重登会改变登记的先后），要更新上下文长度、能力或推理档位的在句柄上就地换。
   * - **静态契约型** provider（如 DeepSeek）可不实现。webui 的"刷新"按钮照常显示，对没有 refresh 的
   *   provider 由 webui-server 返回 404，提示该 provider 不支持运行时刷新。
   * - 同一 provider 下所有 model entries 共享同一份 refresh 闭包；webui 按 provider 的 contextId（即各 entry 的
   *   `providerId`，不是 entry 自己的 contextId `<provider>/<model>`）找到该 provider 的任一 entry，调一次即可。
   * - **失败语义**：发现失败（不可达、超时、非 2xx、响应不是 JSON 或不是模型列表）时抛错，消息带原因；已注册的
   *   entries 原样保留、不增删——不得把失败当成远端没有模型而注销自动发现的条目。经停用或停机中止时同样抛错。
   */
  refresh?(): Promise<{ added: string[]; removed: string[]; total: number }>;

  /**
   * 查服务商账户的余额（可选）：服务商有余额接口才实现，同一 provider 下所有 model entries 共享同一份，按 providerId
   * 找任一 entry 调一次即可。查不到（不可达、超时、认证失败、回应认不出）时抛错，消息带原因
   */
  balance?(signal?: AbortSignal): Promise<LLMBalance[]>;
}

/** 服务商账户的余额：一个币种一项 */
export interface LLMBalance {
  readonly currency: string;
  readonly amount: number;
}

// ----- 记账 -----

/**
 * 一次模型调用的用量，`llm:usage` 事件的内容；用量列出了各次尝试时（{@link ChatResponse.usage} 的 attempts）是其中一次的。
 * 对话模型由 {@link metered} 发，不经 llm 服务、自己调模型接口的插件（如图像模型的）照样自己发一条。
 * cachedTokens 是 inputTokens 里前缀缓存命中的部分，服务商不报时没有（与 0 不同）；caller、sessionId、purpose 取请求里的同名字段
 */
export interface LLMUsageEvent {
  /** 服务商：模型所属 provider 的实例 id（{@link LLMModel.providerId}），自己调接口的插件写它自己的实例 id */
  provider: string;
  /** 登记的模型 id（{@link LLMModel.id}），自己调接口的是发给接口的模型名；是其中一次尝试的用量时，是那次实际跑的模型 */
  model: string;
  caller?: string;
  sessionId?: string;
  purpose?: string;
  /** 调用发出的毫秒时刻；事件在调用结束时发。重发与重发前的等待都在这两个时刻之间，各次尝试写同一个 */
  startedAt: number;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
}

declare module '@aalis/api-events' {
  interface EventMap {
    /** 一次模型调用结束、服务商报了用量：发射方是服务商登记的 {@link metered} 模型与自己调模型接口的插件，消费方如记账插件 */
    'llm:usage': [usage: LLMUsageEvent];
  }
}

/**
 * 换掉 chat 与 chatStream，其余字段与方法照原样转给 model；服务商会就地换的四个字段（重取模型列表、后来才查到模型信息）每次读现值。
 * 逐个字段列出，LLMModel 加了字段这里漏写时编译报错（chatStream 要写出来，没有时是 undefined）
 */
function withCalls(model: LLMModel, calls: { chat: LLMModel['chat']; chatStream: LLMModel['chatStream'] }): LLMModel {
  const refresh = model.refresh?.bind(model);
  const balance = model.balance?.bind(model);
  return {
    id: model.id,
    providerId: model.providerId,
    get contextLength() {
      return model.contextLength;
    },
    get maxOutputTokens() {
      return model.maxOutputTokens;
    },
    get capabilities() {
      return model.capabilities;
    },
    get thinking() {
      return model.thinking;
    },
    ...calls,
    refresh,
    balance,
  } satisfies Record<keyof LLMModel, unknown>;
}

export const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** 输入和输出都已报告才有用量，子项至多为所属项的数量。 */
export function tokenUsage(
  promptTokens: unknown,
  completionTokens: unknown,
  cached?: unknown,
  reasoning?: unknown,
  total?: unknown,
): ChatResponse['usage'] {
  if (!isCount(promptTokens) || !isCount(completionTokens)) return undefined;
  const totalTokens = promptTokens + completionTokens;
  if (!Number.isFinite(totalTokens)) return undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens: isCount(total) && total >= totalTokens ? total : totalTokens,
    ...(isCount(cached) ? { cachedPromptTokens: Math.min(cached, promptTokens) } : {}),
    ...(isCount(reasoning) ? { reasoningTokens: Math.min(reasoning, completionTokens) } : {}),
  };
}

/**
 * chat 返回或抛出 ChatFailureWithUsage 时、chatStream 结束时，按最后报告的用量发 llm:usage，不等监听器：用量列出了各次尝试时
 * 逐次各发一条、记在那次的模型下，没有时发一条。
 */
export function metered(model: LLMModel, events: Pick<Events, 'emit'>): LLMModel {
  const report = (request: ChatModelRequest, startedAt: number, usage: ChatResponse['usage']) => {
    if (!usage) return;
    for (const each of usage.attempts ?? [{ ...usage, model: model.id }]) {
      void events.emit('llm:usage', {
        provider: model.providerId,
        model: each.model,
        caller: request.caller,
        sessionId: request.sessionId,
        purpose: request.purpose,
        startedAt,
        inputTokens: each.promptTokens,
        ...(each.cachedPromptTokens !== undefined ? { cachedTokens: each.cachedPromptTokens } : {}),
        outputTokens: each.completionTokens,
      });
    }
  };
  const { chatStream } = model;
  return withCalls(model, {
    async chat(request) {
      const startedAt = Date.now();
      let response: ChatResponse;
      try {
        response = await model.chat(request);
      } catch (err) {
        const hasUsage = err instanceof ChatFailureWithUsage;
        if (hasUsage) report(request, startedAt, err.usage);
        request.signal?.throwIfAborted();
        throw hasUsage ? err.cause : err;
      }
      report(request, startedAt, response.usage);
      request.signal?.throwIfAborted();
      return response;
    },
    chatStream:
      chatStream &&
      async function* (request) {
        const startedAt = Date.now();
        // 重试层可能已预读下一块，甚至在交出第一份用量前就被关闭。记账以它读到的为准。
        const stream: AsyncIterable<ChatStreamChunk> & { retryUsage?: Pick<ChatStreamChunk, 'usage'> } =
          chatStream.call(model, request);
        const current = stream.retryUsage ?? {};
        try {
          for await (const chunk of stream) {
            if (!stream.retryUsage && chunk.usage) current.usage = chunk.usage;
            yield chunk;
          }
        } finally {
          report(request, startedAt, current.usage);
        }
      },
  });
}

// ----- 瞬时失败的重试 -----

/**
 * 可以原样重发的模型请求失败：连接没建立或中途断开、按停顿计的时限到了、限速（429）、服务端 5xx，应答头已是 200、之后才在应答里
 * 报的后两种、生成半路断开与整次应答作废也算。服务商把底层错误换成给人看的说明时报成它，{@link retrying} 只认它；别的失败（429 以外的 4xx、写明
 * 额度用完的 429、应答不合形状、调用方中止、服务商已停用）不报成它。取模型列表时同样这几种失败也报成它，服务商据此在后台再取
 */
export class TransientError extends TextError {
  override name = 'TransientError';
}

/** 是不是 {@link TransientError}：按 name 认，进程里装了两份本包时两份的类互不认得 */
export function isTransient(error: unknown): boolean {
  return error instanceof Error && error.name === 'TransientError';
}

/**
 * 服务商明说不给用的模型请求失败：密钥不对、没登录或没有权限，余额或额度用完，没有这个模型。原样重发、改短了再发都一样，调用方见到它
 * 当场报给人。说不清是不是请求太长的不报成它（多半是 400）：调用方会裁短了重发
 */
export class DeniedError extends TextError {
  override name = 'DeniedError';
}

/** 是不是 {@link DeniedError}：同 {@link isTransient} 按 name 认 */
export function isDenied(error: unknown): boolean {
  return error instanceof Error && error.name === 'DeniedError';
}

/** 瞬时失败之后重发之前等的毫秒数：第 n 次重发之前等第 n 项，用完不再重发 */
const RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

/** 等 ms 毫秒或等到任一信号中止，重发前由调用处检查是哪一个 */
export function backOff(ms: number, ...signals: Array<AbortSignal | undefined>): Promise<void> {
  const signal = AbortSignal.any(signals.filter(each => each !== undefined));
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const abort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** 在后台隔一阵再做一次 work，先等 2、4、8 秒这样翻倍、至多 60 秒：做到它交回假（不用再做了）或 signal 中止为止 */
export async function keepTrying(work: () => Promise<boolean>, signal: AbortSignal): Promise<void> {
  for (let delay = 2_000; ; delay = Math.min(delay * 2, 60_000)) {
    await backOff(delay, signal);
    if (signal.aborted || !(await work())) return;
  }
}

/** 这一段交出了回复：正文、思考、工具调用，或说完了。只报思考起止的 hiddenReasoning 和只报用量的不算 */
export const deliversReply = ({ done, contentDelta, reasoningDelta, toolCallProgress, toolCalls }: ChatStreamChunk) =>
  Boolean(done || contentDelta || reasoningDelta || toolCallProgress || toolCalls?.length);

/**
 * 模型抛出 {@link TransientError} 时，重试层依次等 2、4、8 秒各重发一次，耗尽后抛出最后一次的错误。其他错误原样抛出。
 * 等待重发时若 request.signal 中止，重试层把整段调用的 {@link ChatFailureWithUsage} 原样抛给 {@link metered}，由它记账后抛出中止原因。
 * 没有这类错误时，重试层直接抛出中止原因。stopped 是服务商这次激活的中止信号：等待重发时它中止（服务商停用或重载），重试层当场抛出
 * 上一次的错误。chatStream 交出内容后不再重发，因为调用方可能已处理它。只报思考起止的 hiddenReasoning 和只报用量的块不算内容。
 * 服务商用 `provide(llm, metered(retrying(model, events, lifecycle.use.signal), events), { entryId })` 登记模型，实际重发时才丢弃上一次的用量。
 * 请求带会话 id 时每次重发报一步 `session:step`（kind 为 llm-retry）：开始等时开始，这一次拿到应答或交出第一块时以 done 结束，
 * 又失败或等的时候中止时以 error 结束
 */
export function retrying(model: LLMModel, events: Pick<Events, 'emit'>, stopped?: AbortSignal): LLMModel {
  function retries({ sessionId, signal }: ChatModelRequest) {
    // 只串行派发同一请求的进度，模型与调用方都不等监听器。
    let dispatched = Promise.resolve();
    let stepId: string | undefined;
    function report(status: SessionStepMessage['status'], text: TextRef) {
      if (sessionId === undefined) return;
      const step = { sessionId, stepId: stepId!, kind: 'llm-retry', status, text };
      dispatched = dispatched.then(() => events.emit('session:step', step));
    }
    return {
      done() {
        if (!stepId) return;
        report('done', t('retryRecovered'));
        stepId = undefined;
      },
      async waitForRetry(attempt: number, err: unknown) {
        if (stepId) report('error', t('retryFailed', { n: attempt }));
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !isTransient(err)) throw err;
        stepId = crypto.randomUUID();
        report('start', t('retryWaiting', { seconds: delay / 1000, n: attempt + 1 }));
        await backOff(delay, signal, stopped);
      },
      // 定时器到点与调用方恢复执行之间也可能中止。检查之后同步重发，才可丢弃上次用量。
      resume(err: unknown) {
        if (!signal?.aborted && !stopped?.aborted) return;
        report('error', t('retryStopped'));
        // 整段调用由外层记完这次用量，再抛调用方的中止原因。服务商停用的抛这次的错误
        throw signal?.aborted && !(err instanceof ChatFailureWithUsage) ? signal.reason : err;
      },
    };
  }
  /** 重发的请求：等的时候模型的档位表可能换了（如换了账号），原来那一档已经没有的不带，按模型现在的默认档 */
  const again = (request: ChatModelRequest): ChatModelRequest =>
    model.thinking?.levels.some(({ id }) => id === request.think) ? request : { ...request, think: undefined };
  const { chatStream } = model;
  async function* stream(request: ChatModelRequest, current: Pick<ChatStreamChunk, 'usage'>) {
    const { done, waitForRetry, resume } = retries(request);
    for (let attempt = 0, asked = request; ; attempt++, asked = again(request)) {
      current.usage = undefined;
      let yielded = false;
      let pending: ChatStreamChunk | undefined;
      try {
        for await (const chunk of chatStream!.call(model, asked)) {
          if (chunk.usage) current.usage = chunk.usage;
          request.signal?.throwIfAborted();
          yielded ||= deliversReply(chunk);
          // 用量是累计值。首次交付前只暂存本次的最新用量，重发时随本次尝试一起丢弃。
          if (!yielded && chunk.usage) {
            pending = chunk;
            continue;
          }
          done();
          if (yielded && pending) {
            yield pending;
            request.signal?.throwIfAborted();
            pending = undefined;
          }
          yield chunk;
          request.signal?.throwIfAborted();
        }
        done();
        if (pending && !request.signal?.aborted) yield pending;
        request.signal?.throwIfAborted();
        return;
      } catch (err) {
        if (yielded) {
          request.signal?.throwIfAborted();
          throw err;
        }
        try {
          await waitForRetry(attempt, err);
          resume(err);
        } catch (failure) {
          if (pending && !request.signal?.aborted) yield pending;
          request.signal?.throwIfAborted();
          throw failure;
        }
      }
    }
  }
  return withCalls(model, {
    async chat(request) {
      const { done, waitForRetry, resume } = retries(request);
      for (let attempt = 0, asked = request; ; attempt++, asked = again(request)) {
        try {
          const response = await model.chat(asked);
          done();
          return response;
        } catch (err) {
          await waitForRetry(attempt, err);
          resume(err);
        }
      }
    },
    chatStream:
      chatStream &&
      (request => {
        const retryUsage: Pick<ChatStreamChunk, 'usage'> = {};
        return Object.assign(stream(request, retryUsage), { retryUsage });
      }),
  });
}

// ----- 生成请求的超时 -----

/** 定时器能表示的最长时限（2^31−1 毫秒，约 24.8 天）：调用方把时限截到它再交给 idleTimeout，报错里写的也是截后的值 */
export const IDLE_TIMEOUT_MAX_MS = 2 ** 31 - 1;

/**
 * 生成请求的超时按停顿计，给服务商用：signal 交给请求，从调用起计时，每次 touch 重新计时，停顿（不算 pause 到 resume 之间）满
 * ms 毫秒时 signal 以 TimeoutError 中止；调用方的 signal 中止时 signal 随之中止，原因照抄。ms 为 0 或负数时不限，调用方先把它
 * 截到 IDLE_TIMEOUT_MAX_MS 以内再交来。流式请求每解析出一段带生成内容的增量（正文、思考、工具调用的名字与参数）调一次
 * touch，保活注释、空行与没有生成内容的帧不调；例外是服务端声明正在推理（推理开始之后、它结束或别的内容到来之前）、其间仍在
 * 发保活帧时，保活帧也可以调 touch：推理可以不交出内容，想得久的请求不当成停住。交出一段之前调 pause、调用方回来取下一段时调
 * resume，其间不计时、之后接着计，调用方处理一段的时间不算停顿；已暂停时再调 pause、没暂停时调 resume 都不起
 * 作用。不流式的请求都不调，即 ms 内没读完整份回复就中止。计时器不阻塞进程退出，请求结束后不用收尾。生成请求经网络服务
 * （@aalis/api-network）的 fetchFixed 发，它的连接器不设等响应头与读响应体的时限，ms 才是唯一的时限
 */
export function idleTimeout(
  ms: number,
  signal?: AbortSignal,
): { readonly signal: AbortSignal; touch(): void; pause(): void; resume(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException(`No new content within ${ms}ms`, 'TimeoutError'));
  /** 到时限的时刻；暂停时 left 记着还剩多久 */
  let deadline = performance.now() + ms;
  let left: number | undefined;
  let timer = ms > 0 ? setTimeout(abort, ms).unref() : undefined;
  return {
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    touch: () => {
      if (left !== undefined) {
        left = ms;
      } else if (timer) {
        deadline = performance.now() + ms;
        clearTimeout(timer);
        timer = setTimeout(abort, ms).unref();
      }
    },
    pause: () => {
      if (left !== undefined) return;
      clearTimeout(timer);
      left = deadline - performance.now();
    },
    resume: () => {
      if (left === undefined) return;
      if (timer) {
        deadline = performance.now() + left;
        timer = setTimeout(abort, Math.max(left, 0)).unref();
      }
      left = undefined;
    },
  };
}

// ----- 网址形式的图片 -----

/** 取一张网址形式的图片的时限（毫秒）与正文上限（字节） */
const IMAGE_FETCH_TIMEOUT_MS = 30_000;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * 取回消息里一张网址形式的图片，交回内联的 data URL，给服务商用：交给模型服务的是图片本身，不把网址交给服务商去取。
 * fetchUntrusted 传网络服务（@aalis/api-network）的同名方法，按调用方插件实例的出口与出口策略取；signal 是这次请求的，与 30 秒
 * 时限谁先到按谁停。类型取应答的 Content-Type，不是 image/ 开头的按 image/png 写。应答不是 2xx、正文为空或超过 20 MiB（Content-Length
 * 先报超限的不读正文，没报的边读边计、超限即断）时抛给人看的错（TextError）；取的途中抛出的原样抛出，signal 中止时是它的中止原因
 */
export async function fetchImageAsDataUrl(
  fetchUntrusted: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  const res = await fetchUntrusted(url, {
    signal: AbortSignal.any([AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS), signal]),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new TextError(t('imageStatus', { status: res.status }));
  }
  if (Number(res.headers.get('content-length')) > IMAGE_MAX_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new TextError(t('imageTooLarge', { max: IMAGE_MAX_BYTES }));
  }
  const bytes = await readCapped(res, IMAGE_MAX_BYTES);
  if (!bytes) throw new TextError(t('imageTooLarge', { max: IMAGE_MAX_BYTES }));
  if (!bytes.length) throw new TextError(t('imageEmpty'));
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  return `data:${type.startsWith('image/') ? type : 'image/png'};base64,${bytes.toString('base64')}`;
}

// ----- 深度思考的档位 -----

/**
 * 一个思考档位：id 是提供者配置里写的值（请求的 think 填它），label 给人看，可以是文字对象（@aalis/schema-i18n），出口按
 * 读者语言渲染；给模型或写日志的取 toSource
 */
export interface ThinkingLevel {
  readonly id: string;
  readonly label: string | TextRef;
}

/**
 * 模型允许的思考档位：levels 由浅到深排、至少一档；default 是请求没带档位时用的那一档，background 是后台调用（摘要、标题、
 * 提取这类机械任务）带的那一档，两者都是 levels 里的一个。提供者照这次的档位发请求，怎么写成线上字段归各提供者
 */
export interface ThinkingLevels {
  readonly levels: readonly ThinkingLevel[];
  readonly default: string;
  readonly background: string;
}

/**
 * 这次请求的档位：带了按带的，没带按模型的默认档；模型不能调时为 undefined。带了却不在模型声明的档位里（含模型不能调时
 * 带了档位）时抛给人看的错（TextError）。提供者把档位写成线上字段之前先过它，调用方要先按模型声明的档位选
 */
export function requestedThinking(
  model: Pick<LLMModel, 'id' | 'thinking'>,
  request: Pick<ChatModelRequest, 'think'>,
): string | undefined {
  const { think } = request;
  if (think === undefined) return model.thinking?.default;
  if (!model.thinking?.levels.some(level => level.id === think)) {
    throw new TextError(t('noSuchLevel', { model: model.id, level: think }));
  }
  return think;
}

/** 常见的档位值取通用名字（本包字典的键），别的值照写 */
const LEVEL_NAMES = new Map<string, `level${'Off' | 'On' | 'Minimal' | 'Low' | 'Medium' | 'High' | 'Xhigh' | 'Max'}`>([
  ['off', 'levelOff'],
  ['none', 'levelOff'],
  ['on', 'levelOn'],
  ['minimal', 'levelMinimal'],
  ['low', 'levelLow'],
  ['medium', 'levelMedium'],
  ['high', 'levelHigh'],
  ['xhigh', 'levelXhigh'],
  ['max', 'levelMax'],
]);

/**
 * 提供者实例配置里的三项读成模型声明的档位：levels 逗号分隔、由浅到深，去掉首尾空白，空项不算，一项都没有时为 undefined
 * （这个实例的模型不能调档，default 与 background 不查）。同一个值写了两遍、default 或 background 不在其中时抛配置错误
 * （configError），消息写明是哪个值。名字：off、none、on、minimal、low、medium、high、xhigh、max 取本包字典里的名字，
 * 别的照写
 */
export function thinkingLevelsOf(spec: {
  levels: string;
  default: string;
  background: string;
}): ThinkingLevels | undefined {
  const ids = spec.levels
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);
  if (ids.length === 0) return undefined;
  const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
  if (repeated !== undefined) throw configError(t('levelRepeated', { level: repeated }));
  const levels = ids.join(', ');
  if (!ids.includes(spec.default)) throw configError(t('defaultNotListed', { level: spec.default, levels }));
  if (!ids.includes(spec.background)) throw configError(t('backgroundNotListed', { level: spec.background, levels }));
  return {
    levels: ids.map(id => {
      const name = LEVEL_NAMES.get(id);
      return { id, label: name ? t(name) : id };
    }),
    default: spec.default,
    background: spec.background,
  };
}

// ----- 思考内容的拆分 -----

/** 一段回复增量：content 是正文字段，reasoning 是服务商单独给的思考字段（reasoning_content、reasoning 或 Ollama 的 thinking）；不是字符串的当没有 */
export interface ReplyDelta {
  readonly content?: unknown;
  readonly reasoning?: unknown;
}

/** 拆开之后的正文与思考，没有时是空串 */
export interface ReplyText {
  readonly content: string;
  readonly reasoning: string;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

/** text 末尾与 tag 开头重合的最长一段（不到整个 tag）的长度，没有时为 0 */
function partialTagLength(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(tag.slice(0, length))) return length;
  }
  return 0;
}

/**
 * 一次回复的拆分器，流式逐段 push、结束时 end：思考字段照原样算思考；正文开头（之前只有空白，或还没有正文）的
 * <think>…</think> 算思考，之后的正文、正文中间出现的 <think> 照原样算正文。可能是标签开头或结尾的半截留到下一段再判，
 * end 交出留着的（开头的半截按正文，思考里的半截按思考）；只有开标签、流就结束的，开标签之后的都是思考
 */
export function reasoningSplitter(): { push(delta: ReplyDelta): ReplyText; end(): ReplyText } {
  let state: 'lead' | 'think' | 'body' = 'lead';
  let held = '';
  return {
    push(delta) {
      let reasoning = typeof delta.reasoning === 'string' ? delta.reasoning : '';
      let content = '';
      let text = held + (typeof delta.content === 'string' ? delta.content : '');
      held = '';
      if (state === 'lead') {
        const start = text.search(/\S/);
        if (start === -1) return { content: text, reasoning };
        content = text.slice(0, start);
        text = text.slice(start);
        if (text.startsWith(OPEN_TAG)) {
          state = 'think';
          text = text.slice(OPEN_TAG.length);
        } else if (OPEN_TAG.startsWith(text)) {
          held = text;
          return { content, reasoning };
        } else {
          state = 'body';
        }
      }
      if (state === 'think') {
        const close = text.indexOf(CLOSE_TAG);
        if (close === -1) {
          const cut = text.length - partialTagLength(text, CLOSE_TAG);
          held = text.slice(cut);
          return { content, reasoning: reasoning + text.slice(0, cut) };
        }
        reasoning += text.slice(0, close);
        text = text.slice(close + CLOSE_TAG.length);
        state = 'body';
      }
      return { content: content + text, reasoning };
    },
    end() {
      const rest = held;
      held = '';
      return state === 'think' ? { content: '', reasoning: rest } : { content: rest, reasoning: '' };
    },
  };
}

/** 不流式的整份回复：push 一次再 end，两次的拼起来 */
export function splitReasoning(reply: ReplyDelta): ReplyText {
  const split = reasoningSplitter();
  const first = split.push(reply);
  const rest = split.end();
  return { content: first.content + rest.content, reasoning: first.reasoning + rest.reasoning };
}

// ----- LLM 能力声明（capability 框架）-----

export interface LLMCapabilityRegistry {
  Chat: 'chat';
  ToolCalling: 'tool_calling';
  Streaming: 'streaming';
  Vision: 'vision';
  /** 会思考（产出思考内容）；能不能按请求调档看 {@link LLMModel.thinking} */
  Thinking: 'thinking';
  /** 原生音频理解（能接收音频输入，返回描述/问答，如 Gemini / GPT-4o-audio / Gemma 4 E系列） */
  Audio: 'audio';
}

export type LLMCapability = LLMCapabilityRegistry[keyof LLMCapabilityRegistry];

export const LLMCapabilities = {
  Chat: 'chat',
  ToolCalling: 'tool_calling',
  Streaming: 'streaming',
  Vision: 'vision',
  Thinking: 'thinking',
  Audio: 'audio',
} as const satisfies LLMCapabilityRegistry;

// SchemaFieldTypes 属配置表单词汇,扩展点随词汇一起住在 @aalis/schema-config
// （本文件 import 了它，所以这里是 module augmentation 而非 ambient 声明）。
declare module '@aalis/schema-config' {
  interface SchemaFieldTypes {
    /**
     * LLM 模型引用：值为 {@link ModelRef}，前端渲染为
     * 联动 select（provider 列表来自 `/api/models/llm` 的 contextId 聚合；
     * model 列表由所选 provider 决定）。运行时由消费方用
     * `resolveLLMModel(caps.llm, value)` 解析。parseConfig 不校验这个类型的取值，除 `''`（未选）外照配置的拷贝规则拷一份交出。
     */
    'llm-ref': ModelRef;
  }
  interface SchemaField {
    /**
     * llm-ref：选的模型要登记了这种能力，这一项才用得上它（如识图模型要 vision）。只给呈现方提醒用：没登记的照样选得上、存得下，
     * 可选项里标出来，选上之后写明去哪加；运行时用不用得上由声明字段的插件自己判
     */
    modelCapability?: LLMCapability;
  }
}

// ----- LLM model entry 解析助手 -----

/**
 * LLM model 引用：`{ provider, model }` 二元组。
 * 由 ConfigSchema type='llm-ref' 字段统一编辑，YAML 中以嵌套对象形式存储。
 */
export interface ModelRef {
  /** provider 的 contextId（plugin instanceId，如 `<包名>:main`）。 */
  provider?: string;
  /** model id（provider 内唯一，如 `gpt-4o`）。 */
  model?: string;
}

/** 模型引用写成文字：条目 id `<提供者实例 id>/<模型 id>`，与 `/model` 列出的写法相同 */
export function entryIdOf(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}

/**
 * 条目 id 读成模型引用：开头的 npm scope（`@scope/`）跳过，到下一个 `/` 为止是提供者实例 id，余下是模型 id（模型 id 里的
 * 斜杠留在模型里）；拆不出非空的两段时为 undefined。提供者实例 id 的后缀里带 `/` 的拆不准，这类实例的模型要在界面里选
 */
export function modelRefOf(text: string): ModelRef | undefined {
  const start = text.startsWith('@') ? text.indexOf('/') + 1 : 0;
  const cut = text.indexOf('/', start);
  if (cut <= start || cut === text.length - 1) return undefined;
  return { provider: text.slice(0, cut), model: text.slice(cut + 1) };
}

/** llm-ref 字段的取值校验与文字读写：服务与模型都是非空字符串，文字是条目 id。字段定义里展开它 */
export const MODEL_REF_TEXT = {
  validate(value: unknown) {
    const ref = value as ModelRef | null;
    return typeof ref?.provider === 'string' && ref.provider !== '' && typeof ref.model === 'string' && ref.model !== ''
      ? undefined
      : t('badModelRef');
  },
  fromText: modelRefOf,
  toText: (value: unknown) => entryIdOf(value as ModelRef),
} satisfies Pick<SchemaField, 'validate' | 'fromText' | 'toText'>;

/**
 * 列出（可按能力过滤的）llm 提供者条目，供 `/model` 列表与前端下拉用。
 * 能力源为 `use.capabilities`（model 自带元数据），是展示/列举用途，非 DI 选择。
 */
export function listLLMModels(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  opts?: { caps?: readonly LLMCapability[] },
): ProviderEntry<LLMModel>[] {
  const all = source.list();
  const caps = opts?.caps;
  if (!caps || caps.length === 0) return all;
  return all.filter(e => caps.every(c => e.use.capabilities.includes(c)));
}

/**
 * 在 `list()` 上把 ref 解析为最匹配的提供者条目。
 *
 * 解析顺序（命中即返回）：
 * 1. ref.provider + ref.model 都有 → 直接拼接条目 id `${provider}/${model}` 查找
 * 2. 仅 ref.provider → 在该 provider 名下的条目中（按 capability 过滤后）取首个
 * 3. 仅 ref.model → 按模型自己的 `use.id` 严格匹配
 * 4. 都为空 → 取首个满足 capability 的条目（本插件选中的那一家在前，其余按挑选规则排）
 *
 * requiredCaps 按模型元数据 `use.capabilities` 过滤。找不到返回 undefined。
 */
export function resolveLLMModel(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  ref?: ModelRef | null,
  requiredCaps?: LLMCapability[],
): ProviderEntry<LLMModel> | undefined {
  const all = listLLMModels(source, { caps: requiredCaps });
  if (ref?.provider && ref.model) return all.find(e => e.id === entryIdOf(ref));
  if (ref?.provider) return all.find(e => e.id.startsWith(`${ref.provider}/`));
  if (ref?.model) return all.find(e => e.use.id === ref.model);
  return all[0];
}

/**
 * 后台功能取对话模型（摘要、提取、压缩这类插件）：每次取 llm 服务给本插件挑的能对话的那一个（本插件偏好 › 全局偏好 › 优先级，
 * 偏好指向的不在时落到下一级）。取不到时 onMissing 只在连着取不到的第一次调（一个插件只告警一次），取到之后复位
 */
export function chatModelPicker(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  onMissing: () => void,
): () => ProviderEntry<LLMModel> | undefined {
  let missing = false;
  return () => {
    const entry = resolveLLMModel(source, undefined, ['chat']);
    if (!entry && !missing) onMissing();
    missing = entry === undefined;
    return entry;
  };
}

// ----- Token 估算 -----
//
// 各家的 BPE 分词疏密不一，取下面的经验值：
//   - 英文字母与空白约 3.5 个字符 1 token
//   - 中日韩文字每个约 1.5 token
//   - 其余约 2 个字符 1 token：数字至多三位合一个（有的一位一个），标点一两个合一个，别的文字也比英文密
// 多半估得比实际多（中文多一倍以上），日志、行情这类数字密的可能少两三成。

const CJK_REGEX = /[\u2E80-\u9FFF\uA000-\uA4FF\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
/** 先比码位，长的英文不必逐字跑正则 */
const isCjk = (text: string, i: number) => text.charCodeAt(i) >= 0x2e80 && CJK_REGEX.test(text[i]);
/** 英文字母与空白 */
const isLight = (code: number) => ((code | 32) >= 97 && (code | 32) <= 122) || code === 32 || (code >= 9 && code <= 13);

/** 估算文本的 token 数（按中日韩文字、英文、其余三类字符算） */
export function estimateTextTokens(text: string): number {
  let tokens = 0;
  let i = 0;
  while (i < text.length) {
    if (isCjk(text, i)) {
      tokens += 1.5;
      i++;
    } else {
      /** 这一段有几个十四分之一 token：3.5 个字符与 2 个字符 1 token 的公倍数，免得累加出小数的误差 */
      let run = 0;
      for (; i < text.length && !isCjk(text, i); i++) run += isLight(text.charCodeAt(i)) ? 4 : 7;
      tokens += Math.ceil(run / 14);
    }
  }
  return Math.ceil(tokens);
}

/**
 * part(n) 里 n 最大、估出来又不超过 maxTokens（缺省不限）的那一份，n 从 least 到 most，都放不下时取 least。工具的结果据
 * ToolCallContext 的 resultMaxTokens 定给多少：超过的会从尾部截掉，模型看不到给到了哪里
 */
export function largestFitting<T>(least: number, most: number, part: (n: number) => T, maxTokens = Infinity): T {
  const fits = (result: T) =>
    estimateTextTokens(typeof result === 'string' ? result : JSON.stringify(result)) <= maxTokens;
  let given = least;
  // 先试 most：多半放得下，一次就够
  for (let upper = most, n = most; given < upper; n = Math.ceil((given + upper) / 2)) {
    if (fits(part(n))) given = n;
    else upper = n - 1;
  }
  return part(given);
}

/** 翻页的一页写进结果的几项：next_offset 是下一页的 offset，后面还有时才带 */
interface Paging {
  matched: number;
  limit: number;
  offset: number;
  returned: number;
  has_more: boolean;
  next_offset?: number;
}

/**
 * 翻页的一页，写成 JSON：items 从 offset 起至多 limit 条，放不进 maxTokens（缺省不限）时少给几条。至少给一条，接着取总能往前走。
 * write 拿这一页的几条与翻页的几项，写出整个结果
 */
export function fitPage<T>(
  items: readonly T[],
  { offset, limit, maxTokens }: { offset: number; limit: number; maxTokens?: number },
  write: (given: T[], paging: Paging) => object,
): string {
  const most = items.slice(offset, offset + limit).length;
  const part = (returned: number) => {
    const next = offset + returned;
    const has_more = next < items.length;
    const paging = { matched: items.length, limit, offset, returned, has_more, ...(has_more && { next_offset: next }) };
    return JSON.stringify(write(items.slice(offset, next), paging));
  };
  return largestFitting(Math.min(1, most), most, part, maxTokens);
}

/** 几条合成一个结果放不下时，长的一条至少留这么多个字 */
const BRIEF_CHARS = 240;

/**
 * 按时间排好的几条写成一个不超过 maxTokens（缺省不限）的结果：放不下时长的各条先一起截短，都截到 BRIEF_CHARS 个字还放不下才少给几条
 * （至少一条），留 keep 那一头的。lengthOf 是一条有几个字，write 拿留下的几条与每条至多几个字来写
 */
export function fitEntries<E, T>(
  entries: readonly E[],
  keep: 'earliest' | 'latest',
  lengthOf: (entry: E) => number,
  write: (given: readonly E[], maxChars: number) => T,
  maxTokens?: number,
): T {
  const total = entries.length;
  const longest = Math.max(BRIEF_CHARS, ...entries.map(lengthOf));
  // n 先数条数，条数够了再数每条在 BRIEF_CHARS 之外多给几个字
  const part = (n: number) => {
    const count = Math.min(n, total);
    const given = keep === 'latest' ? entries.slice(total - count) : entries.slice(0, count);
    return write(given, BRIEF_CHARS + n - count);
  };
  return largestFitting(1, total + longest - BRIEF_CHARS, part, maxTokens);
}

/** 单张图片的保守 token 估算（实测 800×600 静图经 ViT 编码为 500–800 visual token）。 */
const IMAGE_TOKENS_ESTIMATE = 800;

/** 估算单条消息的 token 数（含 toolCalls + reasoningContent） */
export function estimateMsgTokens(msg: Message): number {
  let t = 4;
  if (msg.content) t += estimateTextTokens(msg.content);
  if (msg.toolCalls) t += estimateTextTokens(JSON.stringify(msg.toolCalls));
  if (msg.reasoningContent) t += estimateTextTokens(msg.reasoningContent);
  // 图片不是按 base64 长度计费的：估一个保守常量，让预算/统计/裁剪看得见它们
  if (msg.images) t += msg.images.length * IMAGE_TOKENS_ESTIMATE;
  return t;
}

// ----- 服务描述符（按激活绑定）-----

/**
 * 调用型。业务层在请求里填上调用方这次激活的实例 id（{@link ChatModelRequest.caller}），其余成员照原样转发。
 * 按模型选就是按条目 id 选：`resolveLLMModel(caps.llm, { provider, model })`；按能力筛遍历 `caps.llm.list()`，读条目的
 * `use.capabilities`
 */
export const llm = defineService<LLMModel, LLMModel>('llm', port =>
  // chatStream 是可选成员：取的时候才看选中的那一家有没有
  Object.create(port.provider, {
    chat: { value: (request: ChatModelRequest) => port.provider.chat({ ...request, caller: port.id }) },
    chatStream: {
      get: () => {
        const chatStream = port.provider.chatStream;
        return chatStream && ((request: ChatModelRequest) => chatStream({ ...request, caller: port.id }));
      },
    },
  }),
);
