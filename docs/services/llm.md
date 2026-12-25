# llm 服务

## 1. 定位

`llm` 是 Aalis 的 **LLM 对话服务**：把一次「消息列表 + 工具定义 → 文本/思考/工具调用」的推理调用抽象成统一契约，屏蔽 OpenAI / DeepSeek / Ollama 等后端差异。

- 服务注册名：`'llm'`（描述符 `llm`，消费方经 `llm.use` 调用；按模型选用 `resolveLLMModel(llm, { provider, model })`）。
- 契约包：`@aalis/api-llm`（`packages/api-llm/src/index.ts`），导出 `llm` 描述符与 `resolveLLMModel` 等 helper。
- 关键设计：**每个 model 是一个独立 entry**。一个 provider 插件（如 OpenAI）会按 `listModels()` 结果为**每个模型**单独 `provide.use(llm, handle, …)`，entry 已绑定具体 `(provider, model)`，`ChatModelRequest` 不再携带 `model` 字段（`packages/api-llm/src/index.ts`）。

## 2. 契约

### 核心服务接口 `LLMModel`

每个 entry 的实例满足 `LLMModel`（`packages/api-llm/src/index.ts`）：

```ts
interface LLMModel {
  readonly id: string;            // model id（provider 内唯一，如 'gpt-4o'）
  readonly providerId: string;    // 所属 provider 的 contextId（plugin instanceId）
  readonly contextLength: number; // 上下文窗口 tokens
  readonly maxOutputTokens?: number; // per-model 输出上限提示（可选）

  // 能力元数据：chat/vision/tool_calling/audio/video…——领域数据，不是 DI 选择机制
  readonly capabilities: readonly LLMCapability[];

  // 能调深度思考的模型允许的档位：由浅到深、各有 id 与显示名、一个默认档、一个后台调用档；不能调的不声明
  readonly thinking?: ThinkingLevels;

  chat(request: ChatModelRequest): Promise<ChatResponse>;
  chatStream?(request: ChatModelRequest): AsyncIterable<ChatStreamChunk>;

  // 让 webui 触发重新探测远端模型列表并增删 entries（远端动态发现型 provider 实现，静态型可不实现）
  refresh?(): Promise<{ added: string[]; removed: string[]; total: number }>;

  // 查服务商账户的余额（服务商有余额接口才实现）；一个币种一项，查不到时抛错
  balance?(signal?: AbortSignal): Promise<LLMBalance[]>;
}
```

### 请求 / 响应类型

`ChatModelRequest`（`packages/api-llm/src/index.ts`）——**不含 model/provider**，entry 已绑定：

```ts
interface ChatModelRequest {
  messages: Message[];          // 来自 @aalis/schema-message
  tools?: ToolDefinition[];     // 来自 @aalis/api-tools
  temperature?: number;
  maxTokens?: number;           // 调用方期望的输出上限——provider 必须尊重（见 §6/§7）
  signal?: AbortSignal;         // 取消
  think?: string;               // 思考档位 id（模型 thinking.levels 之一）；不带=按模型的默认档
  purpose?: string;             // 记账：这次调用做什么用（给人看的短语），调用方填
  sessionId?: string;           // 记账：所在的会话，调用方填
  caller?: string;              // 记账：调用方的插件实例，由 llm 的绑定接口填
}
```

每次调用结束、服务商报了用量时发 `llm:usage`（服务商、模型、调用方、会话、用途、调用发出的时刻、输入、缓存命中、输出），由服务商登记时套的 `metered` 发出，不经本服务、自己调模型接口的插件自己发，见 [api-llm 的记账](../api/api-llm.md#记账)。连不上、超时、读应答途中断开、429 与 5xx 由登记时套的 `retrying` 退避重试，重试期间带会话 id 的请求报 `session:step`（kind `llm-retry`），见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)。

`ChatResponse`：`{ content: string | null; toolCalls?: ToolCall[]; reasoningContent?: string | null; usage?: { promptTokens, completionTokens, totalTokens, cachedPromptTokens?, cacheWritePromptTokens?, reasoningTokens? }; finishReason?: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'; replay?: ProviderReplay }`。`cachedPromptTokens` 是 `promptTokens` 中命中 provider 前缀缓存的部分（≤ `promptTokens`），provider 不支持或本次无命中时省略；`undefined`（不可知）与 `0`（明确无命中）语义不同，消费方不要用 `?? 0` 抹平。`cacheWritePromptTokens` 是 `promptTokens` 中这次写进缓存的部分，省略的语义同上。`reasoningTokens` 是 `completionTokens` 中思考用的部分，provider 不报时省略，同样不要抹成 `0`。`toolCalls` 里的函数名是 Aalis 里的原名，发出时的改写与交回之前的换回由服务商适配负责，见 [api-llm 的函数名](../api/api-llm.md#关键类型)。`replay` 是 provider 要随这条回复原样带回的数据，调用方再交回这条 assistant 消息时写进它的 `replay`，见 [api-llm 的要带回的数据](../api/api-llm.md#关键类型)。`finishReason` 是服务商报的结束原因，没报时没有（不可知）；`'length'` 是在输出上限处停下，`'content_filter'` 是被服务商的内容审查拦下，消费方认截断只看这两种。翻译线上的值的规则见 [api-llm 的结束原因](../api/api-llm.md#关键类型)。

`ChatStreamChunk`：流式增量。字段互斥语义要点——
- `contentDelta` / `reasoningDelta`：正文 / 思考增量。
- `hiddenReasoning`（`'start' | 'end'`）：服务商不给思考文字时，一段思考开始与结束各报一次，调用方据此计时；给文字的思考用 `reasoningDelta`，不报它。它单独成一片，不算交出了内容，之后遇到瞬时失败照样重发。
- `toolCallProgress`（`{ index, name, charsAccumulated }`）：工具调用**生成进度**，仅供 UI 渲染「正在生成工具调用」，与最终的 `toolCalls` 互斥；`name` 是 Aalis 里的原名，同 `ChatResponse.toolCalls`。
- `toolCalls`：**最终**组装好的工具调用，应随 `done: true` 一起 yield；函数名是 Aalis 里的原名，同 `ChatResponse.toolCalls`。
- `usage`：可在末帧给出。
- `finishReason`：随 `done: true` 那一段给出，语义同 `ChatResponse.finishReason`。
- `replay`：随 `done: true` 那一段给出，语义同 `ChatResponse.replay`。

### 能力枚举 `LLMCapability`

字面量值（`packages/api-llm/src/index.ts`）：`chat` / `tool_calling` / `streaming` / `vision` / `thinking` / `audio`（原生音频理解）。运行时常量从 `LLMCapabilities` 导入。

### 解析助手（消费方用）

- `resolveLLMModel(source, ref?, requiredCaps?): ProviderEntry<LLMModel> | undefined`——`source` 是 `Pick<ServiceSelection<LLMModel>, 'list'>`（传 `caps.llm` 即可），在 `list()` 上把 `{ provider?, model? }` 解析为最匹配的条目。解析顺序：① provider+model 都有 → 拼条目 id `${provider}/${model}` 精确查；② 仅 provider → 该 provider 下首个；③ 仅 model → 按模型自己的 `use.id` 严格匹配；④ 都空 → 取首个满足能力者（本插件选中的那一家在前，其余按挑选规则排）。
- `listLLMModels(source, { caps? }): ProviderEntry<LLMModel>[]`——列举（可按能力过滤），供 `/model` 列表与前端下拉。
- 条目是 core 的 `ProviderEntry<LLMModel>`：`{ id, label?, priority, selected, use }`，`use` 是这个模型的业务句柄，钉在这一条登记上（见 [选择层与业务层](../core/context.md#选择层与业务层)）。按模型选用 `resolveLLMModel(caps.llm, { provider, model })`；按能力筛遍历 `caps.llm.list()`，读 `p.use.capabilities`。
- `ModelRef`：`{ provider?, model? }`，由 ConfigSchema `type: 'llm-ref'` 字段编辑，YAML 存为嵌套对象。
- `requestedThinking(model, request)`：提供者用，这次请求的档位：带了按带的，没带按模型的默认档；带的档位不是这个模型声明的（含模型不能调时带了）就抛错。
- `thinkingLevelsOf(spec)`：提供者用，把实例配置里的档位列表、默认档位与后台调用档位读成模型声明的档位，配错时抛配置错误。
- `reasoningSplitter()` / `splitReasoning(reply)`：提供者用，把回复拆成正文与思考：思考字段与正文开头的一段 `<think>…</think>` 算思考，规则见 [api-llm 的思考内容的拆分](../api/api-llm.md#思考内容的拆分)。

> 关键：`resolveLLMModel` / `listLLMModels` 的 `requiredCaps` 过滤源是 **模型自带的 `use.capabilities` 元数据**，不依赖 core 的能力选择（core 0.5.0 起已移除能力维度的 DI 选择）。

## 3. 谁提供 / 谁消费

**参考实现（provider）**：
- `@aalis/plugin-llm-openai`（`packages/plugin-llm-openai/src/index.ts`）——OpenAI 兼容 `chat/completions`（`baseUrl` 为完整前缀，含版本段），远端动态发现 + 实现 `refresh`。请求、流式解析、报错、模型发现与登记与 DeepSeek 共用 [`@aalis/util-openai-compat`](../utils/util-openai-compat.md)，插件只写配置与服务的写法差异。
- `@aalis/plugin-llm-deepseek`（`packages/plugin-llm-deepseek/src/index.ts`）——DeepSeek，含思考档位（翻成 thinking.type 与 reasoning_effort）/ 剥离漏进正文的 DSML 标记。
- `@aalis/plugin-llm-ollama`（`packages/plugin-llm-ollama/src/index.ts`）——本地 Ollama，`/api/show` 真实能力探测 + 音频改路 OpenAI 兼容端点。
- `@aalis/plugin-llm-anthropic`（`packages/plugin-llm-anthropic/src/index.ts`）——Anthropic Messages API，经官方 SDK、SDK 的 fetch 换成网络服务的 `fetchFixed`；能力与上限取 Models API 的报告，思考块经 `replay` 在工具循环里带回。
- `@aalis/plugin-llm-openai-account`（`packages/plugin-llm-openai-account/src/index.ts`）——用 OpenAI 账号登录、花 ChatGPT 订阅额度，Responses API；模型、能力与推理档位取账号的模型列表，推理条目经 `replay` 在工具循环里带回。

**典型消费方**：
- `@aalis/plugin-agent`（`packages/plugin-agent/src/index.ts`，解析并消费 `chatStream`、用 `maxOutputTokens` 算 token 预算）——核心对话循环。
- `@aalis/plugin-media`（`packages/plugin-media/src/llm-adapter.ts`）——扫描所有 `llm` entry，按 `capabilities` 把 vision/audio 模型包成 MediaProcessor（`chat({ messages, maxTokens, think })`，关掉思考链时带模型的后台调用档位）。
- `@aalis/plugin-websearch-serper`（`packages/plugin-websearch-serper/src/index.ts`）——可选依赖 `llm` 压缩搜索结果。
- 其它：`plugin-memory-summary` / `plugin-user-profile` / `plugin-user-relation` / `plugin-session-manager`。

## 4. 写一个 provider

### 最小必须 vs 可选

| 成员 | 必须 | 说明 |
| --- | --- | --- |
| `id` / `providerId` / `contextLength` / `capabilities` | 必须 | entry 元数据 |
| `chat()` | 必须 | 非流式契约 |
| `chatStream()` | 可选 | 实现了的在 `capabilities` 里写上 `streaming`，agent 据它走流式；没有的 agent 调 `chat`，收齐的回复按一段推（见 §5） |
| `maxOutputTokens` | 建议 | 否则消费方回退默认值，token 预算估算变粗 |
| `refresh()` | 可选 | 仅远端动态发现型需要；按差异增删条目，还在列表里的不撤下重登，要更新上下文长度、能力或推理档位的在句柄上就地换；没有时 webui 的「刷新」按钮照常显示，点击后提示该 provider 不支持运行时刷新 |
| `balance()` | 可选 | 服务商有余额接口才实现；记账插件的「余额」一页按它出现 |

### 双源 manifest 必须同步

provider 在源码里经 `provide.use` 发布 `llm`，`package.json` 的 `aalis.service.provides` 也要写上它（见 [manifest 元数据](../concepts/manifest-metadata.md)）：

源码入口是 `export default definePlugin({ name, subsystem: 'llm', reusable: true, uses: { config, logger, lifecycle, provide, events }, apply })`（`packages/plugin-llm-deepseek/src/index.ts`）。多实例靠 `reusable`，归组靠 `subsystem`；不要再写具名 `export const subsystem`。

`package.json`（`packages/plugin-llm-deepseek/package.json`）：
```json
{ "aalis": { "service": { "provides": ["llm"] } } }
```
若依赖可选服务（如 Ollama 用 `process` 读本地文件），两处都要写 `uses optional` / `aalis.service.optional`（`packages/plugin-llm-ollama/src/index.ts`、`package.json`）。

### 注册：每个 model 一个 entry

参考 `packages/util-openai-compat/src/index.ts`（`provideModels`）：

```ts
import { events } from '@aalis/api-events';
import { llm, metered, retrying } from '@aalis/api-llm';
import type { ChatModelRequest, ChatResponse, LLMCapability, LLMModel } from '@aalis/api-llm';
import { config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { prepareLLMMessages } from '@aalis/schema-message';

class MyModelHandle implements LLMModel {
  id = 'demo';
  providerId = '';
  contextLength = 8192;
  maxOutputTokens = 2048;
  capabilities: readonly LLMCapability[] = [];

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    const messages = prepareLLMMessages(request.messages);
    void messages;
    return { content: '' };
  }
}

export default definePlugin({
  name: '@acme/plugin-example',
  uses: { provide, events, logger, lifecycle, config },
  async apply({ provide, events, logger, lifecycle, config }) {
    void config;
    const handle = new MyModelHandle();
    handle.providerId = lifecycle.use.id;
    provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), {
      entryId: `${lifecycle.use.id}/${handle.id}`,
      label: `MyProvider / ${handle.id}`,
    });
    logger.use.info('llm model registered');
  },
});
```

要点：
- **`entryId` 必须是 `${lifecycle.use.id}/${modelId}`**——`resolveLLMModel` 用条目 `id === \`${provider}/${model}\`` 精确命中（`packages/api-llm/src/index.ts`）；不按此约定会导致 `llm-ref` 选择失效。
- 不要传 `priority`，默认 `0` 即可；用户通过 preference 选默认 model（见 §5）。同名多 provider 并存时，消费方选中哪一家按本插件偏好 > 全局偏好 > priority > 位次（[服务模型](../concepts/service-model.md)）。
- `capabilities` 要**如实**反映该 model 实际能力——它驱动 media 的多模态处理器注册与前端过滤（§6）。
- `provide.use` 返回 dispose 函数；实现 `refresh()` 时缓存它以便增删 entry（`packages/plugin-llm-ollama/src/index.ts`）。
- 登记时套上 `metered(retrying(handle, events.use, lifecycle.use.signal), events.use)`：拿到用量的调用发 `llm:usage`，自己的 `chat` 与 `chatStream` 不用管记账（[api-llm 的记账](../api/api-llm.md#记账)）；连不上、超时、读应答途中断开、429 与 5xx 报成 `TransientError`，由 `retrying` 退避重试；密钥不对、欠费、没有这个模型报成 `DeniedError`，调用方当场报（[api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)）。
- 模型取自远端列表的，启动时可能临时取不到：照常激活，用 `modelListKeeper` 在后台再取并告诉人原因（[util-openai-compat 的取不到模型列表时](../utils/util-openai-compat.md#取不到模型列表时)）。

## 5. 消费方标准用法

### 业务句柄是活的 + 按 ref 解析

`llm.use` 是活的业务句柄，条目的 `use` 钉在那一条登记上，两者的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。按配置里的 `ModelRef` 选模型时用 `resolveLLMModel`，它顺带做 ref 解析与能力过滤；调用经条目的 `use`，`llm` 的绑定给请求盖上 `caller`：

```ts
import { LLMCapabilities, resolveLLMModel } from '@aalis/api-llm';

const entry = resolveLLMModel(llm, cfg.extractionModel /* ModelRef */, [LLMCapabilities.Chat]);
if (!entry) return;                            // 服务缺失/无满足能力者 → 优雅降级，这次不提取
try {
  const resp = await entry.use.chat({ messages, temperature: 0 });
  return parseExtraction(resp);
} catch (err) {
  logger.use.warn(`LLM 调用失败，跳过：${err}`); // 错误边界：provider 抛错要兜住
}
```
（实证：`packages/plugin-user-relation/src/extractor.ts` 按配置的 `extractionModel` 选提取模型，并配 `uses: { llm: optional(llm) }`。）

### 可选依赖处理

消费方若把 LLM 当可选增强，用 `uses optional`，`resolveLLMModel` 返回 `undefined`（或 `llm.present` 为 `false`）时降级（如上）。若是硬依赖，用 `uses` 必选，并在 ref 解析不到时报错。agent 以必选声明 llm：一个模型都没有时停在等待启动，登记上之后自动起来；有模型、但没有一个带对话能力时，回合报出原因。

### 流式消费

agent 按 `resolveLLMModel(this.caps.llm, ref, ['chat'])` 只要求 `chat` 能力，对解析到的条目取 `use` 后看它的能力：有 `streaming` 的调 `chatStream`，没有的调 `chat`、收齐的回复按一段增量推；没有 `tool_calling` 的不给工具定义（`packages/plugin-agent/src/index.ts`）。自己写的消费方同样按这两项能力决定走不走流式、带不带 `tools`。流中要尊重 `signal.aborted`。

### 选默认 model

未传 ref 时，`resolveLLMModel` 取 `list()` 里首个满足能力的条目（本插件选中的那一个模型在前）。全局偏好由用户设：WebUI 设置「系统 › 服务偏好」的 llm 一行，或配置的 `servicePreferences`（见 [配置](../core/config.md)）；对话代理的模型是它的本插件偏好（「会话默认」全局层的「模型」，见 [plugin-agent](../plugins/plugin-agent.md#会话设置项)）；插件代码不写偏好，管理面代码对应 `services.use.prefer('llm', contextId)`（contextId = `${provider}/${model}`）。会话级覆盖经会话设置的读取器（plugin-agent 的 `fields.get`，见 [api-session-settings](../api/api-session-settings.md#读取门面-sessionfields)）。token 预算估算用 `maxOutputTokens`：`tokenBudget ≈ contextLength - maxOutputTokens - safetyMargin`。

## 6. 能力 / 风险 → 影响

### 出口必须调 `prepareLLMMessages`（强约束）

provider 在**序列化前**（流式与非流式两条路径都要）必须先调 `prepareLLMMessages(request.messages)`（`@aalis/schema-message`，`packages/schema-message/src/index.ts`）。它把自定义 role 转成 `WellKnownRole`（`system/user/assistant/tool`）并给 content 加前缀（如 `notice`→system 加 `[系统通知]`、kind `cross-session-delegation` 加 `[跨会话委派]`）。之后的 role 只有这四种，provider 原样写进请求体。**跳过它会导致**：① provider 收到非法 role 报错；② `[系统通知]`/`[跨会话委派]` 等语义前缀丢失。请求常以 system 结尾（这一轮的材料）：目标 API 或模型的模板只在开头收 system 的，接着调 `laterSystemAsUser`，把开头之外的写成带标签的 user。详见 [消息→LLM 管线](../concepts/message-llm-pipeline.md)。

### 出站经网络服务，消息里的网址用 `fetchUntrusted`

provider 的出站都经网络服务（[network](network.md)），按本插件实例的出口走：调自家 API 端点（配置里写的 baseUrl）用 `fetchFixed`；从消息里的网址取图片、音频的字节用 `fetchUntrusted`，按出口策略判目标，以防 SSRF，不用裸 `fetch`。图片用 api-llm 的 `fetchImageAsDataUrl`（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)）取回、内联成 data URL 再交给模型服务，不把网址交给服务商去取（实证：`packages/plugin-llm-*/src/index.ts`）。详见 [安全模型](../concepts/security-model.md)。

### capabilities 是领域元数据，驱动下游发现

`capabilities` 决定 media 是否把该 model 当 vision/audio 处理器（`packages/plugin-media/src/llm-adapter.ts`）。乱标会让不支持的 model 被喂多模态输入而报错；漏标则该能力不可用。第一方的三家都不按模型名猜能力：没写单模型能力覆盖时，DeepSeek 与 OpenAI 兼容给 `chat`、`tool_calling`、`streaming`、`thinking`，Ollama 用 `/api/show` 的真实 `capabilities`、探测不到时给 `chat`、`tool_calling`、`streaming`（`packages/plugin-llm-*/src/index.ts`）。

### 该服务**不涉及** authority/确认/沙盒

`llm` 是出口推理服务，本身不做 authority 风险分级或 HITL 确认——这些发生在工具层（`tools` 服务的执行守卫，确认经 `approvals` 审批）。provider 不要在 chat 路径里塞鉴权逻辑。

## 7. 注意事项与边界情形

1. **尊重调用方 `maxTokens`**：provider 必须用 `request.maxTokens ?? 配置默认`，不能硬编码字面量。OpenAI 早期把上限硬编码为 `4096`，现已修正为 `request.maxTokens ?? 配置的 maxTokens`（OpenAI 与 DeepSeek 共用的 `packages/util-openai-compat/src/client.ts`），Ollama（`num_predict`）同。新 provider 照此实现。

2. **OpenAI 推理模型**：OpenAI 官方的推理模型（o 系列、gpt-5 系列）**不接受** `max_tokens`（需 `max_completion_tokens`）、**不接受**非默认 `temperature`。OpenAI 兼容插件不按模型名认推理模型，由实例配置定：`maxTokensParam` 选输出上限写进哪个字段（缺省 `max_tokens`），`temperature` 不填时一律不发温度（请求带了也不发）（`packages/plugin-llm-openai/src/index.ts`）。

3. **DeepSeek `forceJsonOutput` 会破坏 tool_calls**：`response_format: {type:'json_object'}` 与 `tool_calls` 互斥，同时下发会破坏工具调用循环。provider 必须**仅在无 tools 时**加 `response_format`（`packages/plugin-llm-deepseek/src/index.ts`）。DeepSeek 还会把原生工具调用标记（DSML）泄漏进 `content`：插件只剥离、不当调用执行，工具调用只取服务端给的；流式分支同理。

4. **Ollama 非流式路径也必须 `prepareLLMMessages`**：曾有 bug 仅在流式分支调用，导致非流式丢 `[系统通知]`/`[跨会话委派]` 前缀。现已对齐（`packages/plugin-llm-ollama/src/index.ts`）。音频请求会自动改路到 OpenAI 兼容 `/v1/chat/completions`（`/api/chat` 不支持 audios），该路径也先 `prepareLLMMessages`。

5. **`chatStream` 是可选的**：agent 看能力里有没有 `streaming` 决定走不走流式（`packages/plugin-agent/src/index.ts`），只实现 `chat` 的 model 照样能用来对话，回复收齐了才推。实现了 `chatStream` 而没写 `streaming` 的，agent 不走流式。

6. **`think` 的语义**：`request.think === undefined` 表示「按模型的默认档」，带了就必须是模型声明的档位之一，提供者经 `requestedThinking` 拒绝别的值。三家对能思考的模型都把这次的档位写进请求（没带时写默认档），各按自己的协议写成线上字段：DeepSeek 写 `thinking.type`（v4 系列不发会保持开启），强度写 `reasoning_effort`；Ollama 写 `think`（原生思考模型省略字段会默认思考，content 可能为空）；OpenAI 按实例选的写法（`packages/plugin-llm-*/src/index.ts`）。

7. **per-model entry 的登记先后要稳定**：Ollama 并行探测能力时保留顺序（`packages/plugin-llm-ollama/src/index.ts`），因为同一个插件登记的几条在相同 priority 下按登记先后排（[服务模型](../concepts/service-model.md)）。

## 8. 交叉链接

- [服务模型](../concepts/service-model.md)——按名 DI、同名多实现、本插件偏好 > 全局偏好 > priority > 位次、`provide`。
- [惰性服务访问](../concepts/lazy-service-access.md)——业务句柄为什么是活的、提供者重载。
- [manifest 元数据](../concepts/manifest-metadata.md)——`aalis.service` 与 definePlugin 双源同步。
- [消息→LLM 管线](../concepts/message-llm-pipeline.md)——`prepareLLMMessages` / role 转译 / kind 前缀。
- [安全模型](../concepts/security-model.md)——取不可信网址的 SSRF 防护。
- [core/service](../core/service.md)、[plugins/plugin-tools](../plugins/plugin-tools.md)、[core/context](../core/context.md)、[plugins/plugin-authority](../plugins/plugin-authority.md)。
