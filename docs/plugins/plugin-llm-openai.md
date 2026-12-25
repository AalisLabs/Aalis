# plugin-llm-openai — OpenAI LLM 服务

**包名**：`@aalis/plugin-llm-openai`  
**源码**：`packages/plugin-llm-openai/src/index.ts`（配置与写法的选项）；请求、流式解析、报错与模型发现在 [`@aalis/util-openai-compat`](../utils/util-openai-compat.md)，与 plugin-llm-deepseek 共用

## 概述

OpenAI 兼容接口的 LLM 提供者：为每个可用模型实现一个 `LLMModel`（`@aalis/api-llm`）并注册为 `llm` 服务条目（条目 id 为 `<实例 id>/<modelId>`），支持流式输出、工具调用和多模态图片输入。可对接任何兼容 OpenAI API 格式的服务。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-llm-openai',
  uses: {
    config,
    document: optional(ownHostConfig),
    logger,
    lifecycle,
    provide,
    events,
    network,
    doctor: optional(doctor),
    webui: optional(webuiServer),
  },
  apply(caps) { /* 见源码 */ },
});
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：连 `baseUrl` 用 `fetchFixed`，取消息里网址形式的图片用 `fetchUntrusted`。每个模型登记时套上 `metered` 与 `retrying`：拿到用量的调用发 `llm:usage`（见 [api-llm 的记账](../api/api-llm.md#记账)）；连不上、超时、读应答途中断开、429 与 5xx（[写在 200 的应答里](../utils/util-openai-compat.md#概述)的也算），与[结束原因写明生成半路断开的](../utils/util-openai-compat.md#概述)报成 `TransientError`，等 2、4、8 秒各重发一次，流式请求只在交出第一段之前重发（见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)），别的 4xx 与[写明额度用完的 429](../utils/util-openai-compat.md#概述) 不重发。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | — | API Key：OpenAI API 密钥（本地服务可留空）（secret）。`baseUrl` 的主机是 `api.openai.com` 时必填，留空则激活时报配置错误 |
| `baseUrl` | string | `'https://api.openai.com/v1'` | API 地址：写到版本段为止，如 https://api.openai.com/v1；插件在后面拼 /chat/completions 与 /models。也可填其他兼容服务的地址。 |
| `customModels` | textarea | `''` | 自定义模型：手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。 |
| `discoverModels` | boolean | `true` | 自动发现模型：启动时向服务查询可用模型，之后可在 WebUI 刷新。服务不提供模型列表时关闭，这时只用自定义模型（必填），也不能刷新。 |
| `modelCapabilities` | textarea | `''` | 单模型能力覆盖：逐个模型指定能力。没写的模型能力为 chat、tool_calling、streaming、thinking，写了的为这里写的；都另加上适配器默认能力。没有 tool_calling 的不给工具，没有 streaming 的不走流式。不收思考字段的模型写成不含 thinking 的，就不发思考字段；能看图的模型要写上 vision。 格式：`&lt;modelId&gt;: &lt;cap1&gt;,&lt;cap2&gt;,...`，每行一条。如：gpt-4o: chat,tool_calling,streaming,vision 可用能力：chat / tool_calling / vision / streaming / thinking 等。 |
| `providerCapabilities` | string | `''` | 适配器默认能力：给所有模型额外加上的能力，逗号分隔。例：chat,tool_calling,streaming |
| `timeout` | number | `120` | 停顿超时（秒）：多久收不到新的生成内容算超时，持续输出不算；不流式的请求要在这段时间内收到完整回复。模型不输出思考内容或输入很长时宜调大。0 为不限。改了当场生效：在等回复的照旧，之后发出的（含失败之后重发的）按新值。 |
| `temperature` | number | 不设 | 温度：0-2，越高越随机。不填就不发温度，后台任务在请求里自带的温度也不发，一律按端点自己的默认；填了之后，自带温度的请求按它自带的发，其余按这里的。OpenAI 官方的推理模型只收默认温度，要空着。改了当场生效，同 `timeout`。 |
| `maxTokens` | number | `16384` | 最大 Token：单次回复最大生成 token 数，会思考的模型把思考也算在内；至多用上下文长度的四分之一。须为正整数，否则实例转为出错 |
| `maxTokensParam` | select | `'max_tokens'` | 插件按此配置选择输出上限字段，不按模型名判断是否为推理模型。多数兼容端点认 max_tokens；OpenAI 官方的推理模型只认 max_completion_tokens。 |
| `contextLength` | number | `128000` | 上下文长度：模型上下文窗口大小 |
| `thinkingParam` | select | `'reasoning_effort'` | 思考档位的写法：思考档位怎么写进请求。换写法时把思考档位、默认档位与后台调用档位一起改：thinking.type 写法常用 off, on，默认 on，后台 off。 |
| `thinkingLevels` | string | `'low, medium, high'` | 思考档位：逗号分隔，由浅到深，写的是发给端点的值，按「思考档位的写法」写进请求。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考字段。 |
| `thinkingDefault` | string | `'medium'` | 默认档位：会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |
| `thinkingBackground` | string | `'low'` | 后台调用档位：摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |

## 特性

- **SSE 流式**：`chatStream()` 解析 SSE 事件流，累积 tool_calls delta
- **思考档位**：能力里有 `thinking` 的模型（没写单模型能力覆盖的模型都有，写了覆盖的看有没有 `thinking`）声明实例配置的档位（`thinkingLevels`、`thinkingDefault`、`thinkingBackground`，名字与校验见 [api-llm 的深度思考的档位](../api/api-llm.md#深度思考的档位)）；请求带了档位按请求，没带按默认档位，带了别的档位拒绝。这次的档位一律按 `thinkingParam` 写进请求体：`reasoning_effort` 写法（OpenAI 官方与多数兼容端点）发 `reasoning_effort: <档位>`；`thinking` 写法（DeepSeek 风格的端点或中转）`off` 发 `thinking: {type: disabled}`，`on` 发 `thinking: {type: enabled}`，其余值发 `thinking: {type: enabled}` 并把这个值写成 `reasoning_effort`。出厂档位是 `reasoning_effort` 写法的 `low, medium, high`（默认 `medium`，后台 `low`）；换成 `thinking` 写法时三项一起改，常用 `off, on`（默认 `on`，后台 `off`）。不收思考字段的模型（如 OpenAI 官方的非推理模型）在 `modelCapabilities` 里写成不含 `thinking` 的
- **思考内容**：兼容端点给的思考（`reasoning_content` 或 `reasoning` 字段）与正文开头的一段 `<think>…</think>` 算思考（拆法见 [api-llm 的思考内容的拆分](../api/api-llm.md#思考内容的拆分)），非流式通过 `reasoningContent` 返回，流式通过 `reasoningDelta` 逐段返回
- **动态模型列表**：启动时请求 `/models` 发现模型（停用或停机时中止），列表里重复的 id 只留一个，与 `customModels` 合并（重复项会告警）后逐个注册；发现失败（不可达、超时、非 2xx、响应不是 JSON 或不是模型列表）时记一条 warn（带 URL 与原因），只注册 `customModels`，连不上、超时、读到一半断开、429 与 5xx 的由插件在[后台再取](../utils/util-openai-compat.md#取不到模型列表时)，取到就注册。一个模型都没有、又不会再取（别的失败且未配置 `customModels`，或已连接但列表为空）时实例转为出错，错误信息先写怎么修（检查 `apiKey`、`baseUrl` 与网络，或在 `customModels` 里写明要用的模型），再写原因。模型句柄上的 `refresh()` 会重新发现，并增删已注册的条目；发现失败时报错（消息带 URL 与原因），停用或停机时中止并报错，并上 `customModels` 之后一个模型都没有时报错写明模型列表是空的，这三种情况都不增删条目（条目与刷新入口都留着，远端有了模型之后能再刷出来）
- **不提供 `/models` 的网关**：关闭 `discoverModels`。启动时不发发现请求、不记 warn，只注册 `customModels`（此时必填，留空时实例转为出错并点名该字段），模型句柄不提供 `refresh()`，WebUI 模型选择框旁的「刷新」会提示该 provider 不支持运行时刷新
- **超时**：`timeout` 按停顿计，规则见 [api-llm 的生成请求的超时](../api/api-llm.md#生成请求的超时)。算作新内容的是 `content`、思考（`reasoning_content` 或 `reasoning`）与工具调用的名字和参数；超时报「LLM 请求超时：\<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」。模型思考时不发出思考内容的（如 OpenAI 官方的推理模型），思考期间不算有新内容。对话请求经网络服务的 `fetchFixed` 发出：没有 Node 自带 fetch 等响应头与读响应体各 300 秒的默认时限
- **错误信息**：对话请求失败时的错误信息会经 agent 发回会话，只写状态码与原因：非 2xx 时写状态码，401/403、402、404、429、5xx 各加一句提示（密钥无效或没有权限、余额不足或需要付费、模型或地址不对、请求过多或额度不足、上游服务故障），并附上游 JSON 里的说明（`error.message`、`error` 字符串或顶层 `message`，折成一行后截断）；取不到说明（如 HTML 错误页）时写「详情见日志」。这次请求写了思考字段、端点回 400 或 422 时，末尾再加一句「如果是因为思考字段被拒」，写明模型、档位与怎么改：模型不收思考字段时在 `modelCapabilities` 里给它写不含 `thinking` 的能力，只是不认这个值时改思考档位或换 `thinkingParam`。超时、连不上、读应答途中连接断开、插件已停用或重载（停用或重载之后还拿着旧句柄发的请求，不发出）各一句；对话请求另接本插件这次激活的中止信号，停用或重载时在飞的请求（调用方没中止）随之停下，报插件已停用或重载、这次请求中途停下，不记 warn；非流式请求的应答是 200 但不是 JSON 时写明。响应体与底层原因（如 `connect ECONNREFUSED <地址>`）只记 warn 日志，响应体先把换行与连续空白折叠成一个空格，再截断到 500 个字符（按代理对安全截断）。模型发现失败的原因带响应体摘录（同样折叠与截断）
- **地址与密钥校验**：不填 `baseUrl` 时使用官方默认地址；`baseUrl` 声明 `format: 'base-url'`，由配置校验判：显式填写的 `baseUrl` 若类型错误、不是 http 或 https 的完整地址、带查询串或片段（`?` 或 `#` 之后的部分：插件在它后面拼路径，拼出来的地址是坏的），或带用户名或密码（`user:pass@`），保存配置时就报，读配置时实例转为出错、不发请求，也不会带着 `apiKey` 改发到默认地址。错误信息不带 URL；密钥填在 `apiKey`。显式填写的 `apiKey` 类型错误时同样拒绝激活，避免丢失鉴权后继续请求；本地服务仍可不填密钥
- **兼容性**：修改 `baseUrl` 可对接 Ollama、vLLM、LocalAI 等兼容服务——须写到完整前缀（如 `http://localhost:11434/v1`），Gemini 的兼容接口为 `https://generativelanguage.googleapis.com/v1beta/openai`。注意 plugin-llm-ollama 自身的 `baseUrl` 语义不同：填服务器根地址（默认 `http://localhost:11434`），由插件自行拼接 `/api/chat` 等路径。接 Ollama 用 [plugin-llm-ollama](./plugin-llm-ollama.md)：本插件把 system 消息照原位发，Ollama 上 llama3.1、mistral 等的模板只在最后一条是 user 或工具结果时才写出「轮到助手」，以 system 结尾的请求（代发任务、宿主通知的回合）会接不下去。接中转站上的 Claude 模型用 [plugin-llm-anthropic](./plugin-llm-anthropic.md)：经本插件的 OpenAI 写法时，有的中转站拒绝没有正文的工具调用，她用过一次工具，之后的请求就都被拒
- **能力**：没写 `modelCapabilities` 的模型能力为 `chat`、`tool_calling`、`streaming`、`thinking`，不按模型名推断；能看图的模型要在 `modelCapabilities` 里写上 `vision`。`vision` 决定 media 能否选它做识图模型，以及它做主模型时能不能亲眼看图（agent 据此填 `acceptsImages`：当轮附件在 media 的看图方式（`visionMode`）是 `auto` 或 `main` 时交原图，工具结果里的图交给它）。`modelCapabilities` 每行按**最后一个**冒号切分模型 id 与能力段，带冒号的 id（如经 Ollama `/v1` 接入的 `qwen3:8b`）照原样写即可。插件合并 `providerCapabilities` 与单模型能力（没写覆盖时为上面四项）。请求接口不支持音频输入，插件忽略两处配置中的 `audio`，并按模型记一条 warn 说明原因
- **图片输入**：带图的 user 消息编成文字之后的 `image_url` 段。网址形式的图先经网络服务的 `fetchUntrusted` 在本机取回、内联成 data URL 再发（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)），不把网址交给服务商去取；取不到的（应答不是 2xx、超过 20 MiB、30 秒内没取完、被出口策略拒绝或连不上）丢掉这张并记一条 warn，请求照发；请求带 `requireImages` 时一张都没留下就报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求
