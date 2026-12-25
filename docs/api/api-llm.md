# api-llm — 大语言模型服务契约

**包名**：`@aalis/api-llm`  
**源码**：`packages/api-llm/src/index.ts`  
**实现**：`@aalis/plugin-llm-openai`, `@aalis/plugin-llm-ollama`, `@aalis/plugin-llm-deepseek`, `@aalis/plugin-llm-anthropic`, `@aalis/plugin-llm-openai-account`

## 概述

定义所有 LLM provider 必须满足的服务契约，以及 capability 框架。每个 provider 用 `provide.use(llm, handle, { entryId: '${lifecycle.use.id}/${modelId}', label })` 为 **每个模型** 独立注册一个 entry。能力元数据在 handle 的 `capabilities` 字段上，不放进 `provide` 选项。Agent / Memory-summary 等消费方仅依赖本契约。

## 关键类型

```ts
interface ChatModelRequest {
  messages: Message[];
  tools?: ToolDefinition[];
  toolChoice?: 'none';           // 带着工具定义、这一次不许调用，见下文
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  requireImages?: boolean;       // 整份请求至少要留下一张图片，否则不发请求
  think?: string;                // 深度思考的档位 id，见下文「深度思考的档位」
  purpose?: string;              // 记账：这次调用做什么用，见下文「记账」
  sessionId?: string;            // 所在的会话：记账，提供方也可以拿它让服务商认出同一段对话
  caller?: string;               // 记账：调用方的插件实例，由绑定接口填
}
// 不含 model / provider——entry 本身已绑定到具体 model

interface ChatResponse {
  content: string | null;
  toolCalls?: ToolCall[];
  reasoningContent?: string | null;
  usage?: { promptTokens; completionTokens; totalTokens; cachedPromptTokens?; cacheWritePromptTokens?; reasoningTokens?; attempts? };
  finishReason?: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other';
  replay?: ProviderReplay;       // 服务商要随这条回复原样带回的数据，见下文「要带回的数据」
}
// ChatStreamChunk 在 done 那一段带同名的 finishReason 与 replay
```

`Message` / `ToolCall` 来自 `@aalis/schema-message`；`ToolDefinition` 来自 `@aalis/api-tools`。

**这一次不许调工具**：`toolChoice: 'none'` 时工具定义照带（请求开头不变，按前缀复用的缓存照样对得上；Anthropic 上只有工具定义与开头的 system 对得上，见 [plugin-llm-anthropic 的提示缓存](../plugins/plugin-llm-anthropic.md#特性)），这一次不许模型调用。只在请求带了工具定义时写进请求体：OpenAI 与 DeepSeek（经 util-openai-compat）、OpenAI 账号（Responses 接口）写 `tool_choice: 'none'`，Anthropic 写 `tool_choice: { type: 'none' }`；Ollama 的接口没有这个选项，不写，照常带工具定义。接口不认这个选项的服务商不保证模型不调用。

**函数名**：`ChatResponse.toolCalls`、`ChatStreamChunk.toolCalls` 与 `ToolCallProgress.name` 里的函数名是 Aalis 里的原名（请求的工具声明与历史里写的名字）。服务商收的函数名格式不同时，发出时的改写与交回之前的换回由服务商适配负责，共用的写法见 [schema-message 的 `wireFunctionName`](./schema-message.md#工具函数-runtime-exports)。

OpenAI 和 DeepSeek 兼容端点的工具调用在一次回复内各有唯一标识。插件按调用首次出现的先后分配进度位次，最终的 `toolCalls` 按相同顺序交出。各家交出的 `toolCalls` 都按模型写的先后排：回复没写完就停下（`length`、`content_filter`）时，参数断在半路的只会是最后一次，调用方据此认前面的都写完了。增量没给位次时，只有一个调用就接入该调用，多个调用则按已知标识配对。无法配对、同一位次的工具名或标识冲突、消息或增量类型错误时，插件报告应答不完整。图片地址去掉首尾空白，空图片不计入 `requireImages`。

**用量**：各数都是非负有限数，服务商交出前自己规整，记账照用。输入与输出的合计溢出时不交出用量。兼容端点报告的 `total_tokens` 是有限数且不小于两项之和时，插件采用这个总数，否则取两项之和。`cachedPromptTokens` 是 `promptTokens` 里命中服务商前缀缓存的部分，`cacheWritePromptTokens` 是 `promptTokens` 里这次写进缓存的部分，都不大于 `promptTokens`；`reasoningTokens` 是 `completionTokens` 里思考用的部分。服务商不报时没有对应的字段，与 `0`（明确没有）不同。服务商把一次调用分成几次尝试、各自计费时（如 [Anthropic](../plugins/plugin-llm-anthropic.md) 的服务端回退），`attempts` 按先后列出各次：`model` 是那次实际跑的模型，其余各数同外层的同名字段、只算那一次；这时外层各数只是交回这条回复的那一次，记账以 `attempts` 为准。没有 `attempts` 时外层各数就是这次调用的全部用量。

**要带回的数据**：`replay`（类型 `ProviderReplay`，在 `@aalis/schema-message`）是服务商在一次回复里交出、要原样带回同一个服务商的数据，如带签名的思考块。调用方把这次回复作为 assistant 消息再交给模型时写进消息的 `replay`；认得它的 `format` 的服务商按它还原这次回复，别的服务商忽略。工具调用的参数断在半路、解析不了的，服务商写 `replay` 时就换成空对象，调用方把消息里那次调用的 `arguments` 同样换成 `{}`，照带 `replay`；别处改过正文或工具调用、要让服务商看到的，去掉它。存不存由调用方定。

**结束原因**由模型插件按协议转换，服务商没报时 `finishReason` 为 `undefined`，无法归类时为 `other`。`length` 表示在输出上限处停下，`content_filter` 表示被服务商的内容审查拦下，这两种正文可能不完整、也可能没有；消费方只据此认截断，不按用量或内容猜测。兼容端点原样保留 `stop`、`length`、`tool_calls` 和 `content_filter`，`null` 与 `undefined` 视为没报；[智谱](https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%AF%B9%E8%AF%9D%E8%A1%A5%E5%85%A8)的 `sensitive` 记为 `content_filter`，`model_context_window_exceeded` 记为 `length`。[Anthropic](../plugins/plugin-llm-anthropic.md) 把 `max_tokens` 和 `model_context_window_exceeded` 记为 `length`，`tool_use` 记为 `tool_calls`，`refusal` 记为 `content_filter`。

## 服务接口

一个 model 就是一个 `'llm'` service entry。描述符 `llm` 自定义了绑定：业务层是 `LLMModel` 形状的活句柄，`chat` / `chatStream` 在请求里填上调用方这次激活的实例 id（`caller`），其余成员照原样转发。按模型选就是按条目 id 选：`resolveLLMModel(caps.llm, { provider, model })`；按能力筛遍历 `caps.llm.list()`，读条目的 `use.capabilities`。

```ts
interface LLMModel {
  readonly id: string;
  readonly providerId: string;
  readonly contextLength: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: readonly LLMCapability[];
  readonly thinking?: ThinkingLevels; // 能调深度思考的模型才声明
  chat(request: ChatModelRequest): Promise<ChatResponse>;
  chatStream?(request: ChatModelRequest): AsyncIterable<ChatStreamChunk>;
  refresh?(): Promise<{ added: string[]; removed: string[]; total: number }>;
  balance?(signal?: AbortSignal): Promise<LLMBalance[]>; // 服务商有余额接口才实现，见下文「记账」
}
```

选哪个 model 靠服务偏好（由用户在 WebUI 或配置 `servicePreferences` 里设）与会话级覆盖，不再由调用方传 `provider`。

## Capability 框架

```
chat            必须 —— 提供 .chat()
tool_calling    支持 tools 字段；没有这一项的，调用方不带 tools
streaming       提供 .chatStream()；没有这一项的，调用方调 .chat()
vision          支持 image 内容段
thinking        会思考（产出思考内容）；能不能按请求调档看 thinking 档位
audio           能接收音频输入，返回描述或问答
```

## 深度思考的档位

能调深度思考的模型在 handle 上声明它允许的档位，不能调的不声明：

```ts
interface ThinkingLevel { readonly id: string; readonly label: string | TextRef }
interface ThinkingLevels {
  readonly levels: readonly ThinkingLevel[]; // 由浅到深，至少一档
  readonly default: string;                  // 请求没带档位时用的那一档，须是 levels 里的一个
  readonly background: string;               // 后台调用（摘要、标题、提取这类机械任务）带的那一档，须是 levels 里的一个
}

export function requestedThinking(model, request): string | undefined;
export function thinkingLevelsOf(spec: { levels: string; default: string; background: string }): ThinkingLevels | undefined;
```

- 档位的 id 是提供者实例配置里写的值。请求的 `think` 填其中一档的 id，没带时按模型的默认档；模型不能调时不带。
- 提供者把档位写成线上字段之前先过 `requestedThinking`：请求带了按带的，没带时返回模型的默认档，模型不能调时为 `undefined`；请求带了模型没有的档位（含模型不能调时带了档位）时它抛给人看的错（`TextError`），请求不发出去。提供者照它返回的档位发请求，怎么写成线上字段归各提供者；有的端点没有对应的字段（如 Ollama 的音频端点遇到 `on`），这时不写、用模型自己的默认做法。
- `thinkingLevelsOf` 把提供者实例配置里的三项（档位列表、默认档位、后台调用档位）读成 `ThinkingLevels`：列表逗号分隔、由浅到深，去掉首尾空白，空项不算，一项都没有时为 `undefined`（这个实例的模型不能调档）；同一个值写两遍、默认档位或后台调用档位不在列表里时抛配置错误（`configError`），消息写明是哪个值。`off`、`none`、`on`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 取本包字典里的名字（关、关、开、最低、低、中、高、很高、最高），别的值照写。
- 摘要、标题、结构化提取这类机械任务要压低思考时，带模型的后台调用档位 `model.thinking?.background`（模型不能调时为 `undefined`）。
- 会话设置「深度思考」存的是档位 id，可选项按会话生效的模型现取（plugin-agent 的字段，见 [plugin-agent](../plugins/plugin-agent.md)）。

各提供者的档位都取实例配置 `thinkingLevels`、`thinkingDefault`、`thinkingBackground`，只声明给能力里有 `thinking` 的模型：

| 提供者 | 出厂档位 | 出厂默认档 | 出厂后台调用档 |
|---|---|---|---|
| DeepSeek | `off, low, high, max` | `high` | `off` |
| OpenAI（`reasoning_effort` 写法） | `low, medium, high` | `medium` | `low` |
| Ollama | `off, on` | `on` | `off` |
| Anthropic | `low, medium, high, xhigh, max` | `medium` | `low` |

消费方：

```ts
import { llm } from '@aalis/api-llm';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-llm-consumer',
  uses: { llm },
  apply({ llm }) {
    if (!llm.present) return;
    void llm.use.chat({ messages: [{ role: 'user', content: 'hi' }] });
  },
});
```

## 思考内容的拆分

```ts
interface ReplyDelta { readonly content?: unknown; readonly reasoning?: unknown }
interface ReplyText { readonly content: string; readonly reasoning: string }

export function reasoningSplitter(): { push(delta: ReplyDelta): ReplyText; end(): ReplyText };
export function splitReasoning(reply: ReplyDelta): ReplyText;
```

服务商把回复拆成正文（`content` / `contentDelta`）与思考（`reasoningContent` / `reasoningDelta`）用，OpenAI、DeepSeek 与 Ollama 使用这个拆分器，规则不看这次发没发思考字段：

- `ReplyDelta` 的 `content` 是正文字段，`reasoning` 是服务商单独给的思考字段（`reasoning_content`、`reasoning` 或 Ollama 的 `thinking`），不是字符串的当没有。思考字段照原样算思考。
- 正文开头（之前只有空白，或还没有正文）的一段 `<think>…</think>` 也算思考，开标签前的空白算正文。正文已经开始之后出现的 `<think>`（比如讲提示词写法的回答）、第二段 `<think>` 块、只有闭标签的都照原样算正文。思考字段与标签同时有时两者都算思考，字段的在前。
- 流式逐段调用 `push`，收到结束标记时调用 `end`，各次交出的拼起来就是整次回复。可能是标签开头或结尾的半截留到下一段再判，其余的当段交出。`end` 将开头的半截按正文交出，思考里的半截按思考交出。只有开标签时，开标签之后的都是思考。缺少结束标记时请求失败。
- 不流式的整份回复用 `splitReasoning`，等于 `push` 一次再 `end`，两次交出的拼起来。

## 记账

每次模型调用结束、服务商报了用量时发 `llm:usage` 事件（用量列出了各次尝试时每次一条，否则一条），记账插件（如 [plugin-usage-stats](../plugins/plugin-usage-stats.md)）订阅它：

```ts
interface LLMUsageEvent {
  provider: string;      // 模型所属 provider 的实例 id（LLMModel.providerId），自己调接口的插件写它自己的实例 id
  model: string;         // 登记的模型 id，自己调接口的是发给接口的模型名；是其中一次尝试的用量时，是那次实际跑的模型
  caller?: string;       // 调用方的插件实例
  sessionId?: string;    // 所在的会话
  purpose?: string;      // 做什么用
  startedAt: number;     // 调用发出的毫秒时刻；事件在调用结束时发
  inputTokens: number;
  cachedTokens?: number; // inputTokens 里前缀缓存命中的部分；服务商不报时没有，与 0 不同
  outputTokens: number;
}

export function metered(model: LLMModel, events: Pick<Events, 'emit'>): LLMModel;
```

- 服务商登记模型时套上 `metered(retrying(handle, events.use, lifecycle.use.signal), events.use)`，未使用它的调用不进用量统计和会话累计。`chat` 返回用量时记账，最终抛出 `ChatFailureWithUsage` 时也按所带用量记账并抛出原始错误。`chatStream` 在流结束、中止或失败时按最后报告的用量记账。用量带 `attempts` 时逐次各发一条、记在那次的模型下，外层的不另记；没有时发一条，记在登记的模型下。没有用量时不记账。`startedAt` 是调用 `chat`、开始读 `chatStream` 的那一刻，失败重发与重发前的等待都算在内，各次尝试写同一个。事件发出后不等监听器。
- **不经 `llm` 服务、自己调模型接口的插件**（如 [plugin-image-generation](../plugins/plugin-image-generation.md) 调图像模型）照样自己发一条 `llm:usage`，进同一份用量统计与会话累计；`startedAt` 写请求发出之前的时刻。用量用 `tokenUsage` 核成正常的数，服务商没报时不发。
- **调用方：** `caller` 由 `llm` 的绑定接口按调用方这次激活填上，调用方自己填的不算。
- **用途与会话：** 调用方在请求里带，可以缺。`purpose` 是给人看的短语，第一方的写法：对话代理的回合是「对话」，子会话里的回合是「子代理」；压缩服务的摘要是「摘要」；OneBot 适配器给合并转发写的摘要是「转发摘要」；媒体识别看图（含视频与动图的帧）是「识图」，转写语音（含视频的音轨）是「转写」；图像模型画图、改图是「生成图片」。

**余额查询：** 服务商有余额接口时在模型上实现 `balance`，同一 provider 下所有 model entries 共享同一份，按 `providerId` 找任一 entry 调一次即可。返回一个币种一项；查不到（不可达、超时、认证失败、回应认不出）时抛错，消息带原因。

```ts
interface LLMBalance { readonly currency: string; readonly amount: number }
```

## 瞬时失败的重试

```ts
export class TransientError extends TextError {} // name 为 'TransientError'
export function isTransient(error: unknown): boolean;
export class DeniedError extends TextError {} // name 为 'DeniedError'
export function isDenied(error: unknown): boolean;
export function statusFailure(status: number): typeof TextError; // 非 2xx 的状态码该报成哪种：这两个之一，或 TextError
export function retrying(model: LLMModel, events: Pick<Events, 'emit'>, stopped?: AbortSignal): LLMModel;
export const deliversReply: (chunk: ChatStreamChunk) => boolean;
export function backOff(ms: number, ...signals: Array<AbortSignal | undefined>): Promise<void>; // 等 ms 毫秒，或等到任一信号中止
export function keepTrying(work: () => Promise<boolean>, signal: AbortSignal): Promise<void>; // 在后台隔 2、4、8 秒这样翻倍、至多 60 秒再做一次，到 work 交回假或 signal 中止
```

- **哪些算瞬时：** 服务商把底层错误换成给人看的说明时，可以原样重发的几类报成 `TransientError`：连不上、按停顿计的时限到了、读应答途中连接断开、限速（429）、服务端 5xx；应答头已是 200、之后才在应答里报的限速、服务端出错与生成半路断开，或整次应答作废、同一个请求可以再发的，服务商写明了的同样算。别的失败（429 以外的 4xx；应答不是 JSON 或不合形状；调用方中止；服务商已停用或重载）不报成它。429 的应答里写明是额度用完（余额、花费或用量到顶）的，重发没用，报成 `DeniedError`；没写明的分不出，照限速多等 14 秒再报。取模型列表时，这几类同样报成它（429 不分是不是额度用完），服务商据此[在后台再取](../utils/util-openai-compat.md#取不到模型列表时)。`TransientError` 是 `TextError` 的子类，消息与文字对象照旧；判定用 `isTransient`，按 `name` 认（进程里装了两份本包时两份的类互不认得）。
- **服务商明说不给用的：** 密钥不对、没登录或没有权限，余额或额度用完，没有这个模型，报成 `DeniedError`：状态码是 401 至 404 的，与应答里写明了是这几种的（如写明额度用完的 429）。原样重发、改短了再发都一样，调用方见到它当场报给人。它同样是 `TextError` 的子类，判定用 `isDenied`，按 `name` 认。说不清是不是请求太长的（多半是 400）不报成它，照旧报 `TextError`：调用方见到两种都不是的，可能原样再发一次、再裁短了发（agent 与压缩服务这样做，至多发四次）。服务商没把这几种报成 `DeniedError` 的，调用方当成说不清的，多发几次才报。
- 服务商将 `retrying` 套在 `metered` 里面。只有 `TransientError` 触发重发，依次等 2、4、8 秒，三次重发都失败时抛出最后一次的错误。等待中 `request.signal` 中止时立即以中止原因结束。`stopped` 传服务商这次激活的中止信号（`lifecycle.use.signal`）：等待中服务商停用或重载时，立即以上一次的错误结束，不传的等到时间到了才知道。流式调用交出正文、思考文字、工具进度、工具调用或结束块后不再重发。单报思考起止的 `hiddenReasoning` 只用于计时，重发时接着同一段思考算。只报用量的块也不阻止重发。一段算不算交出了回复由 `deliversReply` 判。因为没被接受而自己重发的一方（agent、压缩服务裁短了再发）另把 `hiddenReasoning` 也算上：报了思考起止，说明请求已经收下，不是太长。等的时候模型换了档位表（如换了账号）、没有请求带的那一档了，重发时不带它，按模型现在的默认档。实际重发时才丢弃上一次尝试的用量。若在等待期间中止，记账仍取上一次尝试最后报告的用量。
- **进度：** 请求带会话 id 时，每次重发报一步 `session:step`（kind 为 `llm-retry`）：开始等时报 start（「模型请求没成，N 秒后第 n 次重试」），这一次拿到应答或交出第一块时报 done（「重试成功」），又失败或等的时候中止时报 error。插件等 start 派发完才派发结束事件，向调用方交付模型内容无需等待派发。
- **代价：** 超时也重试，4 次都一直没有收到内容时，各等满时限再加 14 秒才报错。收到内容会重新计时，总时长因此可以更长；超时与中途断开的请求在服务端可能已经生成、已经计费，重发再计一次；服务真的不在时每次调用多等 14 秒才报错。
- OpenAI、OpenAI 账号接入、DeepSeek、Ollama 与 Anthropic 都使用这个包装。不套的服务商不重试，它报的错照原样到调用方。

## 生成请求的超时

```ts
export const IDLE_TIMEOUT_MAX_MS: number; // 2^31−1
export function idleTimeout(
  ms: number,
  signal?: AbortSignal,
): { readonly signal: AbortSignal; touch(): void; pause(): void; resume(): void };
```

服务商给生成请求计超时用，按停顿计：从调用起计时，每次 `touch` 重新计时，停顿（不算 `pause` 到 `resume` 之间）满 `ms` 毫秒时 `signal` 以 `TimeoutError`（`DOMException`）中止；调用方的 `signal` 中止时随之中止，原因照抄。`ms` 为 0 或负数时不限；调用方先把它截到定时器上限 `IDLE_TIMEOUT_MAX_MS`（2^31−1 毫秒，约 24.8 天）以内再交来，报错里要写时限的，按截后的值写。

- 把 `signal` 交给请求。流式请求每解析出一段带生成内容的增量（正文、思考、工具调用的名字与参数）调一次 `touch`；保活注释、空行与没有生成内容的帧（如只有角色的首帧）不调，停住时只发这些的连接照样超时。例外是服务端声明正在推理（推理开始之后、它结束或别的内容到来之前）、其间仍在发保活帧时，保活帧也可以调 `touch`：推理可以不交出内容，想得久的请求不当成停住。
- 交出一段之前调 `pause`，调用方回来取下一段时调 `resume`：其间不计时，之后接着计、不从头计。调用方处理一段的时间不算停顿，没有生成内容的帧也不会因为交出过而重新计时。已暂停时再调 `pause`、没暂停时调 `resume` 都不起作用。
- 不流式的请求都不调：整份回复是唯一的一段，`ms` 内没读完就中止。
- Node 自带的 `fetch` 等响应头与读响应体默认各有 300 秒时限，到了就断开连接，报错也不是 `TimeoutError`。生成请求经网络服务（[network](../services/network.md)）的 `fetchFixed` 发，它的连接器不设这两个时限，`ms` 才是唯一的时限，为 0 或大于 300 秒时才管得住。
- 计时器不阻塞进程退出，请求结束后不用收尾。

## 网址形式的图片

```ts
export function fetchImageAsDataUrl(
  fetchUntrusted: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  signal: AbortSignal,
): Promise<string>;
```

服务商取回消息里一张网址形式的图片，交回内联的 `data:<类型>;base64,…`：交给模型服务的是图片本身，不把网址交给服务商去取。`fetchUntrusted` 传网络服务的同名方法，按调用方插件实例的出口与出口策略取；`signal` 是这次请求的，与 30 秒时限谁先到按谁停。类型取应答的 `Content-Type`，不是 `image/` 开头的按 `image/png` 写。

- 应答不是 2xx、正文为空或超过 20 MiB 时抛给人看的错（`TextError`）：`Content-Length` 先报超限的不读正文，没报的边读边计、超限即断。
- 取的途中抛出的原样抛出（被出口策略拒绝、连不上等），`signal` 中止时是它的中止原因。
- 取不到的那张怎么办由服务商定。OpenAI、DeepSeek、Ollama 与 Anthropic 会丢掉取不到的图片并记一条 warn。请求带 `requireImages` 时，只有整份请求一张都没留下才报错。中止不算取不到，这次调用随之停下。

## 模型引用解析

```ts
export interface ModelRef { provider?: string; model?: string }

export function listLLMModels(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  opts?: { caps?: readonly LLMCapability[] },
): ProviderEntry<LLMModel>[];

export function resolveLLMModel(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  ref?: ModelRef | null,
  requiredCaps?: LLMCapability[],
): ProviderEntry<LLMModel> | undefined;
```

`source` 传 `caps.llm` 即可。返回的是选择层的条目：`id` 是条目 id，`use` 是那个模型的业务句柄；按能力过滤读 `use.capabilities`，只给 model 时按 `use.id` 匹配。

`entryId` 写成 `` `${lifecycle.use.id}/${modelId}` `` 是本契约的约定，core 不检查：`resolveLLMModel` 给全两项时按 `${provider}/${model}` 精确比较条目的 `id`，只给 provider 时按 `${provider}/` 前缀匹配，不按约定写的条目这两种引用都命不中。

按 `{ provider, model }` 查 entry：provider+model 完全匹配优先，其次只 provider / 只 model，均为空则在满足 `requiredCaps` 的范围内按 `list()` 的次序拿首个（本插件选中的那一家在前，其余按 priority 与位次）。上层 ConfigSchema 用 `type: 'llm-ref'` 字段统一编辑。字段可以写 `modelCapability`（如 `LLMCapabilities.Vision`）：选的模型要登记了这种能力，这一项才用得上它。它只给呈现方提醒用：没登记的照样选得上、存得下，运行时用不用得上由声明字段的插件自己判。

模型引用的文字写法是条目 id `<提供者实例 id>/<模型 id>`，与 `/model` 列出的相同：

```ts
export function entryIdOf(ref: ModelRef): string;                    // 写成文字
export function modelRefOf(text: string): ModelRef | undefined;      // 读成引用：跳过开头的 npm scope，到下一个 / 为止是提供者实例 id，余下是模型 id
export const MODEL_REF_TEXT: Pick<SchemaField, 'validate' | 'fromText' | 'toText'>;  // llm-ref 字段的取值校验与文字读写，字段定义里展开它
```

模型 id 里的斜杠留在模型里，中转站带斜杠的模型 id 拆得对；只有提供者实例的后缀里带 `/` 时拆不准，这类实例的模型要在界面里选。可按会话覆盖的 `llm-ref` 字段（agent 的「模型」、子代理插件的「子代理模型」）用 `MODEL_REF_TEXT`，`/session.set` 与会话协议的写入都按它读写。

## 后台功能取对话模型

```ts
export function chatModelPicker(
  source: Pick<ServiceSelection<LLMModel>, 'list'>,
  onMissing: () => void,
): () => ProviderEntry<LLMModel> | undefined;
```

摘要、提取、压缩这类后台功能每次取 llm 服务给本插件挑的能对话的那一个（本插件偏好 › 全局偏好 › 优先级，偏好指向的不在时落到下一级），模型在插件详情的「服务偏好」里给这个插件设，插件配置里不另设模型字段。取不到时 `onMissing` 只在连着取不到的第一次调（一个插件只告警一次），取到之后复位。第一方的记忆摘要、用户画像、QQ 转发摘要与网页搜索压缩都用它。

## Token 估算

```ts
export function estimateTextTokens(text: string): number;
export function largestFitting<T>(least: number, most: number, part: (n: number) => T, maxTokens?: number): T;
export function fitPage<T>(
  items: readonly T[],
  { offset, limit, maxTokens }: { offset: number; limit: number; maxTokens?: number },
  write: (
    given: T[],
    paging: { matched: number; limit: number; offset: number; returned: number; has_more: boolean; next_offset?: number },
  ) => object,
): string;
export function fitEntries<E, T>(
  entries: readonly E[],
  keep: 'earliest' | 'latest',
  lengthOf: (entry: E) => number,
  write: (given: readonly E[], maxChars: number) => T,
  maxTokens?: number,
): T;
export function estimateMsgTokens(msg: Message): number;
```

不调分词器的估算，按大多数 BPE 分词器（GPT、DeepSeek、Qwen）的经验值取高：

- `estimateTextTokens`：中日韩文字与全角符号每个按 1.5 token，英文字母与空白 3.5 个、别的（数字、标点、别的文字）2 个按 1 token。两段中日韩文字之间的一段不足 1 的进一，合计向上取整。
- `largestFitting`：`part(n)` 里 `n` 最大、估出来又不超过 `maxTokens`（缺省不限）的那一份，都放不下时取 `least`。工具的结果据工具调用上下文的 `resultMaxTokens` 定给多少时用它。
- `fitPage`：翻页的一页，写成 JSON。`items` 从 `offset` 起至多 `limit` 条，放不进 `maxTokens` 时少给几条，至少一条。`write` 拿这一页的几条与翻页的几项写出整个结果；`next_offset` 是下一页的 `offset`，后面还有时才带。`file_list`、`list_skills`、`scheduler_list_jobs` 与 OneBot 的四个列表工具共用。
- `fitEntries`：按时间排好的几条写成一个不超过 `maxTokens` 的结果，读历史的 `session_get_history` 与 `recent_messages` 共用。放不下时长的各条先一起截短，都截到 240 个字还放不下才少给几条（至少一条），留 `keep` 那一头的；`lengthOf` 是一条有几个字，`write` 拿留下的几条与每条至多几个字来写。
- `estimateMsgTokens`：每条消息固定 4 token，加正文、工具调用（序列化成 JSON 之后）与思考内容各自的 `estimateTextTokens`；图片不按 base64 长度算，每张按 800 计。

## 提供方骨架

```ts
import { events } from '@aalis/api-events';
import { llm, type LLMModel, metered, retrying } from '@aalis/api-llm';
import { definePlugin, lifecycle, provide } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-llm',
  reusable: true,
  uses: { provide, events, lifecycle },
  apply({ provide, events, lifecycle }) {
    const handle: LLMModel = {
      id: 'demo',
      providerId: lifecycle.use.id,
      contextLength: 8192,
      capabilities: ['chat'],
      async chat() {
        return { content: '' };
      },
    };
    provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), {
      entryId: `${lifecycle.use.id}/demo`,
      label: 'demo',
    });
  },
});
```

## 实现者

- [@aalis/plugin-llm-openai](../plugins/plugin-llm-openai.md) — 通用 OpenAI 兼容
- [@aalis/plugin-llm-deepseek](../plugins/plugin-llm-deepseek.md) — DeepSeek（含思考档位）
- [@aalis/plugin-llm-ollama](../plugins/plugin-llm-ollama.md) — 本地 Ollama
- [@aalis/plugin-llm-anthropic](../plugins/plugin-llm-anthropic.md) — Anthropic Messages API（思考块经 `replay` 带回）
- [@aalis/plugin-llm-openai-account](../plugins/plugin-llm-openai-account.md) — OpenAI 账号登录、花 ChatGPT 订阅额度（推理条目经 `replay` 带回）

## 相关

- 协议层 `Message` / `ToolCall` 在 `@aalis/schema-message`；`ToolDefinition` 在 `@aalis/api-tools`
- 会话级 LLM 切换见 [plugin-agent 的会话设置项](../plugins/plugin-agent.md#会话设置项) 与 [api-session-settings](./api-session-settings.md)
