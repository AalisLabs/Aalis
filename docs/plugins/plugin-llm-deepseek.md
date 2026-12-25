# plugin-llm-deepseek — DeepSeek LLM 服务

**包名**：`@aalis/plugin-llm-deepseek`  
**源码**：`packages/plugin-llm-deepseek/src/index.ts`（配置与 DeepSeek 自己的写法）；请求、流式解析、报错与模型发现在 [`@aalis/util-openai-compat`](../utils/util-openai-compat.md)，与 plugin-llm-openai 共用

## 概述

DeepSeek API 的 LLM 提供者：为每个可用模型实现一个 `LLMModel`（`@aalis/api-llm`）并注册为 `llm` 服务条目，支持流式输出、工具调用、思考模式和图片输入。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-llm-deepseek',
  displayName: 'DeepSeek',
  subsystem: 'llm',
  reusable: true,
  uses: {
    config, document: optional(ownHostConfig), logger, lifecycle, provide, events, network,
    doctor: optional(doctor), webui: optional(webuiServer),
  },
  apply: registerModels,
})
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：连 `baseUrl` 用 `fetchFixed`，取消息里网址形式的图片用 `fetchUntrusted`。每个模型 ``provide.use(llm, retrying(metered(handle, events.use), events.use, lifecycle.use.signal), { entryId: `${lifecycle.use.id}/${modelId}`, label })``：拿到用量的调用发 `llm:usage`（见 [api-llm 的记账](../api/api-llm.md#记账)）；连不上、超时、读应答途中断开、429 与 5xx（[写在 200 的应答里](../utils/util-openai-compat.md#概述)的也算），与结束原因写明生成被打断的（`insufficient_system_resource`、`aborted`）报成 `TransientError`，等 2、4、8 秒各重发一次，流式请求只在交出第一段之前重发（见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)），别的 4xx 与[写明额度用完的 429](../utils/util-openai-compat.md#概述) 不重发。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | API Key：DeepSeek API 密钥（secret）。**缺失时 apply 直接抛错，插件转 error 态**——启动不中断，但本插件不提供任何模型 |
| `baseUrl` | string | `'https://api.deepseek.com'` | API 地址：API 端点完整前缀（官方无版本段）；插件只在其后拼 /chat/completions 与 /models |
| `customModels` | textarea | `''` | 自定义模型：手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。 |
| `discoverModels` | boolean | `true` | 自动发现模型：启动时向服务查询可用模型。服务不提供模型列表时关闭，这时只用自定义模型，且必须填写。 |
| `modelCapabilities` | textarea | `''` | 单模型能力覆盖：逐个模型指定能力。没写的模型能力为 chat、tool_calling、streaming、thinking，写了的为这里写的；都另加上适配器默认能力。没有 tool_calling 的不给工具，没有 streaming 的不走流式。不收思考字段的模型写成不含 thinking 的，就不发思考字段；能看图的模型要写上 vision。 格式：`&lt;modelId&gt;: &lt;cap1&gt;,&lt;cap2&gt;,...`，每行一条。如：deepseek-flash: chat,tool_calling,streaming,thinking,vision 可用能力：chat / tool_calling / vision / streaming / thinking 等。 |
| `providerCapabilities` | string | `''` | 适配器默认能力：给所有模型额外加上的能力，逗号分隔。例：chat,tool_calling,streaming |
| `timeout` | number | `120` | 停顿超时（秒）：多久收不到新的生成内容算超时，持续输出（含思考）不算；不流式的请求要在这段时间内收到完整回复。0 为不限。改了当场生效：在等回复的照旧，之后发出的（含失败之后重发的）按新值。 |
| `temperature` | number | `0.7` | 温度：0-2，越高越随机。改了当场生效，同 `timeout` |
| `maxTokens` | number | `131072` | 最大 Token：单次回复最大生成 token 数，会思考的模型把思考也算在内；至多用上下文长度的四分之一。所接端点的上限更低时要填小。须为正整数，否则实例转为出错 |
| `contextLength` | number | `1000000` | 上下文长度：模型上下文窗口大小。所接端点的窗口更小时要填小 |
| `strictToolCalls` | boolean | `false` | Strict 工具调用：开启后所有工具定义都用 strict 模式，模型给的参数严格符合 JSON Schema。 |
| `forceJsonOutput` | boolean | `false` | 强制 JSON 输出：开启后不带工具的请求要求模型输出 JSON，配合角色卡的输出格式使用。系统提示里须含 json 字样。 |
| `thinkingLevels` | string | `'off, low, high, max'` | 思考档位：逗号分隔，由浅到深，写的是发给 DeepSeek 的值：off 关闭思考；on 开启思考、不指定强度；其余值开启思考，并作为 reasoning_effort 发（官方认 low、high、max）。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考字段。 |
| `thinkingDefault` | string | `'high'` | 默认档位：会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |
| `thinkingBackground` | string | `'off'` | 后台调用档位：摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |

## 特性

- **思考档位**：能力里有 `thinking` 的模型（没写单模型能力覆盖的模型都有，写了覆盖的看有没有 `thinking`）声明实例配置的档位（`thinkingLevels`、`thinkingDefault`、`thinkingBackground`，名字与校验见 [api-llm 的深度思考的档位](../api/api-llm.md#深度思考的档位)）；请求带了档位按请求，没带按默认档位，带了别的档位拒绝。这次的档位一律写进请求体：

  | 档位 | `thinking.type` | `reasoning_effort` | `temperature` |
  |---|---|---|---|
  | `off` | `disabled` | 不发 | 发 |
  | `on` | `enabled` | 不发 | 不发 |
  | 其余值 | `enabled` | 这个值 | 不发 |

  v4 系列不发 `thinking` 会保持开启，所以关也要明说。不能思考的模型与 `thinkingLevels` 空着时没有档位，不写思考字段、照常发 `temperature`。思考内容取 `reasoning_content`（有的中转站写在 `reasoning`）与正文开头的一段 `<think>…</think>`（拆法见 [api-llm 的思考内容的拆分](../api/api-llm.md#思考内容的拆分)），非流式通过 `reasoningContent` 返回，流式通过 `reasoningDelta` 逐段返回；漏进正文的 DSML 从拆出的正文里剥
- **Strict 工具调用**：启用 `strictToolCalls` 后，每个工具定义的 `function` 字段带上 `strict: true`；关闭时沿用各工具自身声明的 `strict`（参考 api-docs.deepseek.com）
- **强制 JSON 输出**：启用 `forceJsonOutput` 后，不带工具的请求携带 `response_format: {type:"json_object"}`，配合角色卡的 `outputFormat` 可提升格式遵循率；带工具的请求不加（`json_object` 与工具调用互斥，工具调用走 `tool_calls` 字段）。system prompt 里须含 json 字样，启用 `outputFormat` 的角色卡自动满足
- **SSE 流式解析**：`chatStream()` 解析 SSE 事件流，累积 tool_calls delta
- **漏进正文的工具调用标记**：服务端没解析出工具调用时，模型的工具调用标记（DSML）会漏进 `content`。插件只剥离、不当调用执行，工具调用只取服务端给的，并记一条 warn：流式在检测到标记起始后不再交出之后的正文，只剩标记之前的文字（可能为空）；非流式去掉标记块，未闭合的块从起始标记一直去到文末，其余正文照留
- **模型发现**：启动时 `fetchRemoteModelIds()` 请求 `/models` 获取远端模型列表（停用或停机时中止），列表里重复的 id 只留一个，与 `customModels` 合并后为每个模型注册一个独立的 `llm` 服务条目。发现失败（不可达、超时、非 2xx、响应不是 JSON 或不是模型列表）时记一条 warn（带 URL 与原因），只注册 `customModels`，连不上、超时、读到一半断开、429 与 5xx 的由插件在[后台再取](../utils/util-openai-compat.md#取不到模型列表时)，取到就注册；一个模型都没有、又不会再取（别的失败且未配置 `customModels`，或已连接但列表为空）时实例转为出错，错误信息先写怎么修（检查 `apiKey`、`baseUrl` 与网络，或在 `customModels` 里写明要用的模型），再写原因。网关不提供 `/models` 时关闭 `discoverModels`：不发发现请求、不记 warn，只注册 `customModels`（此时必填，留空时实例转为出错并点名该字段）
- **超时**：`timeout` 按停顿计，规则见 [api-llm 的生成请求的超时](../api/api-llm.md#生成请求的超时)。算作新内容的是 `content`（含为防 DSML 泄漏暂不交出的）、`reasoning_content` 或 `reasoning` 与工具调用的名字和参数；超时报「DeepSeek 请求超时：\<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」。对话请求经网络服务的 `fetchFixed` 发出：没有 Node 自带 fetch 等响应头与读响应体各 300 秒的默认时限
- **错误信息**：对话请求失败时的错误信息会经 agent 发回会话，只写状态码与原因：非 2xx 时写状态码，401/403、402、404、429、5xx 各加一句提示（密钥无效或没有权限、余额不足或需要付费、模型或地址不对、请求过多或额度不足、上游服务故障），并附上游 JSON 里的说明（`error.message`、`error` 字符串或顶层 `message`，折成一行后截断）；取不到说明（如 HTML 错误页）时写「详情见日志」。这次请求写了思考字段、端点回 400 或 422 时，末尾再加一句「如果是因为思考字段被拒」，写明模型、档位与怎么改：模型不收思考字段时在 `modelCapabilities` 里给它写不含 `thinking` 的能力，只是不认这个值时改思考档位。超时、连不上、读应答途中连接断开、插件已停用或重载（停用或重载之后还拿着旧句柄发的请求，不发出）各一句；对话请求另接本插件这次激活的中止信号，停用或重载时在飞的请求（调用方没中止）随之停下，报插件已停用或重载、这次请求中途停下，不记 warn；非流式请求的应答是 200 但不是 JSON 时写明。响应体与底层原因（如 `connect ECONNREFUSED <地址>`）只记 warn 日志，响应体先把换行与连续空白折叠成一个空格，再截断到 500 个字符（按代理对安全截断）。模型发现失败的原因带响应体摘录（同样折叠与截断）
- **`baseUrl` 校验**：字段声明 `format: 'base-url'`，由配置校验判：不是 http 或 https 的完整地址、带查询串或片段（`?` 或 `#` 之后的部分）或带用户名或密码（`user:pass@`）的 `baseUrl` 保存配置时就报，读配置时报配置错误，实例转为出错、不发请求，错误信息不带 URL；密钥填在 `apiKey`。带凭据的 URL 本就发不出请求（fetch 拒绝），凭据还会出现在报错与 WebUI 的模型下拉里；插件在 `baseUrl` 后面拼路径，带查询串或片段时拼出来的地址是坏的
- **能力覆盖**：没写 `modelCapabilities` 的模型能力为 `chat`、`tool_calling`、`streaming`、`thinking`，不按模型名推断；不收思考字段的模型写成不含 `thinking` 的，就不发思考字段。`modelCapabilities` 每行按**最后一个**冒号切分模型 id 与能力段，`baseUrl` 指向兼容网关时带冒号的模型 id（如 `qwen3:8b`）照原样写即可。插件合并 `providerCapabilities` 与单模型能力（没写覆盖时为上面四项）。请求接口不支持音频输入，插件忽略两处配置中的 `audio`，并按模型记一条 warn 说明原因
- **图片输入**：带图的 user 消息编成文字之后的 `image_url` 段。工具结果里的图由 `prepareLLMMessages` 挪到这段工具应答之后的一条 user 消息上。网址形式的图先经网络服务的 `fetchUntrusted` 在本机取回、内联成 data URL 再发（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)），不把网址交给服务商去取；取不到的（应答不是 2xx、超过 20 MiB、30 秒内没取完、被出口策略拒绝或连不上）丢掉这张并记一条 warn，请求照发；请求带 `requireImages` 时一张都没留下就报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求。插件不按模型名推断 `vision`：要让能看图的模型（如 `deepseek-flash`）看图，在 `modelCapabilities` 里写上它的完整能力并带 `vision`，例如 `deepseek-flash: chat,tool_calling,streaming,thinking,vision`（这一行代替缺省的四项能力，漏写的能力就没有了）。`vision` 决定 media 能否选它做识图模型，以及它做主模型时能不能亲眼看图

## 配置校验

显式填写的 `apiKey` 无效时，实例进入错误态。`maxTokens` 的校验规则见配置表。其余数字、布尔字段类型错误时，配置校验采用默认值并告警。
