# plugin-llm-anthropic — Anthropic LLM 服务

**包名**：`@aalis/plugin-llm-anthropic`  
**源码**：`packages/plugin-llm-anthropic/src/index.ts`

## 概述

Anthropic Messages API 的 LLM 提供者，经官方 SDK（`@anthropic-ai/sdk`）连接：为配置里的每个模型实现一个 `LLMModel`（`@aalis/api-llm`）并注册为 `llm` 服务条目，支持流式输出、工具调用、思考、图片输入、提示缓存与服务端回退；带签名的思考块经 `replay` 在工具循环里原样带回。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-llm-anthropic',
  displayName: 'Anthropic',
  subsystem: 'llm',
  reusable: true,
  uses: { config, logger, lifecycle, provide, events, network },
  apply: registerModels,
})
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：SDK 的 `fetch` 换成网络服务的 `fetchFixed`（连 `baseUrl`），取消息里网址形式的图片用 `fetchUntrusted`。SDK 自己不重试（`maxRetries: 0`）。每个模型 ``provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), { entryId: `${lifecycle.use.id}/${modelId}`, label })``：拿到用量的调用发 `llm:usage`（见 [api-llm 的记账](../api/api-llm.md#记账)）；停顿超时、连不上、读应答途中断开、429、5xx、流里报的过载、限速、处理超时或服务端内部错误，与结束原因是 [`schema_enforcement_failed`](#特性) 的报成 `TransientError`，等 2、4、8 秒各重发一次，只在交出第一段之前重发（见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)），别的 4xx 不重发。每月花费到了用量档的上限时，状态码与错误类型同限速（429、`rate_limit_error`），应答里的 `details.error_code` 写明是 `enforced_spend_limit_reached`：到下个月才恢复，当场报错、不重发（[Anthropic 的说明](https://platform.claude.com/docs/en/api/rate-limits#reaching-your-spend-cap)）。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | API Key：Anthropic API 密钥（secret），以 `Authorization: Bearer` 发出。缺失时实例转为出错，不提供任何模型 |
| `baseUrl` | string | `'https://api.anthropic.com'` | API 地址：服务地址，不带版本段；插件在其后拼 `/v1/messages` 与 `/v1/models/<模型>`。经中转服务时写中转服务的地址，它要认 `Authorization: Bearer` 形式的密钥 |
| `models` | textarea | `'claude-opus-5-5'` | 模型：要用的模型 id，每行一个或逗号分隔，重复的只留第一次出现的那个。空着时实例转为出错并点名该字段 |
| `modelCapabilities` | textarea | `''` | 单模型能力覆盖：逐个模型指定能力，写了的以这里为准。格式 `<modelId>: <cap1>,<cap2>,...`，每行一条，按最后一个冒号切分，`#` 开头的行不算。没有 `tool_calling` 的不给工具，没有 `streaming` 的收齐整段才显示 |
| `timeout` | number | `120` | 停顿超时（秒）：多久收不到新的生成内容算超时，持续输出（含思考）不算；`chat` 也按这个计。0 为不限 |
| `maxTokens` | number | `32000` | 最大 Token：Models API 没报模型的输出上限时，单次回复最多生成的 token 数；须为正整数，否则实例转为出错 |
| `contextLength` | number | `200000` | 上下文长度：Models API 没报模型的上下文窗口时用这个值 |
| `thinkingLevels` | string | `'low, medium, high, xhigh, max'` | 思考档位：逗号分隔，由浅到深，写的是发给模型服务的 `output_config.effort`（官方认 `low`、`medium`、`high`、`xhigh`、`max`，各模型支持的不同）。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带思考强度 |
| `thinkingDefault` | string | `'medium'` | 默认档位：会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错 |
| `thinkingBackground` | string | `'low'` | 后台调用档位：摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错 |
| `fallbacks` | boolean | `true` | 服务端回退：模型因安全策略拒答时，由服务端换缺省的备用模型接着答。只用在模型服务报了有备用模型的模型上；中转服务多半不报，经它的请求就不带。请求仍因 `fallbacks` 被拒（回 400）的，关掉这一项 |
| `eagerToolInput` | boolean | `true` | 工具参数边生成边发：工具定义带 `eager_input_streaming`。中转服务可能不认这个字段而回 400，那时关掉 |

## 特性

- **模型能力与上限**：登记时逐个模型查 Models API（`GET /v1/models/<模型>`，10 秒为限，停用或停机时中止）：`max_input_tokens` 作上下文长度，`max_tokens` 作输出上限，`capabilities.image_input.supported` 为真时加 `vision`，`capabilities.thinking.types.adaptive.supported` 为真时加 `thinking`，`chat`、`tool_calling`、`streaming` 总有。查不到（不可达、超时、非 2xx）时记一条 warn、按配置登记：上下文与输出上限取 `contextLength` 与 `maxTokens`，能力为 `chat`、`tool_calling`、`streaming`、`thinking`；报告里的数不是正整数、能力不是对象的，那一项当没报。过一会儿可能就好的（连不上、10 秒没应答、429、5xx），插件在后台再查：每次先等，依次是 2、4、8、16、32 秒，之后都是 60 秒；查到了就在原来的登记上换（长度、上限、能力、思考档位与收不收回退），不撤下重登，之后的请求照新的，照旧查不到的不再记日志。别的失败（404、401、400、每月花费到顶）不再查，后台再查时碰上的停下、再记一条 warn。停用、重载或停机时当场停。`modelCapabilities` 写了的模型能力以它为准。请求接口不支持音频输入，插件忽略配置中的 `audio`，并按模型记一条 warn 说明原因。不按模型名推断能力：中转服务不提供 Models API 时，能看图的模型要在 `modelCapabilities` 里写上完整能力并带 `vision`，不收思考字段的写成不含 `thinking` 的。
- **请求**：一律流式（`chat` 经同一条流式请求收齐了交回）。能力里有 `thinking` 的模型带 `thinking: {type: "adaptive", display: "summarized", block_binding: {prefix_mismatch_behavior: "drop_block"}}` 与 beta `thinking-binding-controls-2026-08-01`，思考深度由模型自己定，档位（名字与校验见 [api-llm 的深度思考的档位](../api/api-llm.md#深度思考的档位)）写进 `output_config.effort`；能力里没有 `thinking` 时，插件不发 `thinking`、`output_config.effort` 和上述 beta。服务端自行决定是否思考和思考深度。输出上限用请求带的，没带用模型的。不发 `temperature`、`top_p`、`top_k`，不做 assistant 预填
- **消息的写法**：开头连续的 system 消息进顶层 `system`；之后的 system 消息（历史之后的易变块、本轮材料、指令块）各写成 user 消息里的一段，首尾各一行标签 `[系统提示]`、`[系统提示结束]`，看得出哪几句不是人说的（schema-message 的 `laterSystemAsUser`）：[Messages API 对话中间的 system](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages) 只有一部分模型收，还只能紧跟在 user 之后、assistant 之前。没有历史的指令轮（如子代理的第一轮）里，指令块与它之后的材料同样写成 user。tool 消息写成 user 消息里的 `tool_result`；相邻同角色的并成一条，并行的工具结果因此在同一条 user 消息里。第一条不是 user 时（历史按条数截断、从 assistant 开始）前面补一条「更早的对话不在上下文里」。空白的正文不写。工具调用与工具结果的 id 不合 Messages API 的写法（只收英文字母、数字、下划线与连字符，别家模型留下的可能不合）时，发出时换成 `call_<序号>`（跳过这次请求里已有的 id），同一个 id 的调用、结果与工具图片的说明换成同一个；存下的消息不改
- **思考与带回**：思考的摘要非流式通过 `reasoningContent` 返回，流式通过 `reasoningDelta` 逐段返回。`done` 那一段带 `replay`（`format` 为 `anthropic-messages`，`data` 是这次回复按顺序的内容块：正文、带签名的思考、加密的思考、工具调用与回退块）；assistant 消息带这个 `format` 的 `replay` 时，插件原样发它的块，不再看消息的正文与工具调用，否则按正文与工具调用重建、不带思考。agent 只在工具循环里把 `replay` 交给下一次请求，落库的消息不带（见 [api-llm 的关键类型](../api/api-llm.md#关键类型)里的「要带回的数据」）。思考块的签名连着它之前的 system、工具与消息：前面的内容改过时，服务端按 `drop_block` 丢掉对不上的那一块与之后的思考块，不报错
- **提示缓存**：每个请求至多设四处缓存断点（块上的 `cache_control: {type: "ephemeral"}`），都设在能设的块上（正文、图、工具调用与工具结果能，思考与回退块不能）。[官方的规则](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)是：一次请求至多 4 处；服务端只在断点处写缓存，读的时候从每处断点往回至多看 20 块、连它自己，找先前写下的。所以断点设在下一次请求照样有的那一段的末尾：
  - 开头那几条 system（人设、知识、摘要）的最后一块。历史被裁短或压缩之后，还读得到工具定义与这一段
  - 会话历史的最后一块。每轮的材料（时间、会话环境、对谁说的等）都带 `metadata.injector`、历史里的不带，第一条带着它的之前就是历史末尾，材料排在这一轮的输入之前还是之后都按它认。下一轮的历史以这一轮的历史开头，整段读得到。例外是输入到了之后、开轮之前别人又说的话：下一轮排在这句输入后面，从那里起对不上，读得到的是更早写下的一处
  - 她最近一轮（元数据的 `TurnId`）的第一条之前。上一轮调了很多次工具，或之后别人又说了几十句时，从历史末尾往回 20 块看不到上一轮写下的那一处，从这里看得到
  - 最后一条里的最后一块，随对话往后挪，工具循环里下一次请求读得到上一次的

  没有历史的第一轮，每轮的材料与开头那几条连在一起、一起进顶层 `system`，下一轮读不到。不是 agent 拼的请求（如生成摘要）只有第一处与最后一处。官方另写明，思考设置、档位、`tool_choice` 与有没有图变了，`messages` 里的都对不上，这样的一次只读得到第一处；模型或工具清单变了的全部对不上。不带请求顶层的 `cache_control`（自动缓存）：Amazon Bedrock 不收，回 400，请求转给它的中转也就用不了。用量里 `promptTokens` 是未缓存的输入、读缓存与写缓存三项之和，`cachedPromptTokens` 是读缓存的部分，`cacheWritePromptTokens` 是写缓存的部分。服务端报了思考用的输出 token（`output_tokens_details.thinking_tokens`）时用量带 `reasoningTokens`
- 插件只接受归属于打开的工具块的参数增量。工具标识重复、参数错位或事件数据损坏时，调用失败，异常中不附带事件原文。插件按有效的非负计数累计用量，流式调用在第一段内容之前中止时也按开始帧已报告的用量记账。已收到状态码时，读取错误正文超时仍按状态码处理。
- **拒答与服务端回退**：`stop_reason` 为 `refusal` 时结束原因为 `content_filter`，不交工具调用与 `replay`（拒答可能把工具调用截在半途），记一条带类别与说明的 warn。`fallbacks` 打开时登记查 Models API 也带 beta `server-side-fallback-2026-07-01`，报了许用的备用模型（`allowed_fallback_models` 不是空的）的模型，请求带 `fallbacks: "default"` 与这个 beta：不认它的服务会以 400 拒掉整份请求，所以没报的不带。带着这个 beta 查模型信息被 400 拒的，不带它再问一次，上下文长度与能力照报告，回退当没报。报了而请求仍因 `fallbacks` 被拒的（如经中转服务，它替你报了、转发的平台不收），关掉 `fallbacks`，插件不自己去掉重发。历史里有回退块的请求一律带这个 beta（不带会被 400 拒）：一轮里先回退过、跑工具时插件重载成关了回退或没查到模型信息的，接着的请求只带 beta、不带 `fallbacks`。模型拒答时服务端换备用模型在同一次回复里接着写，回复里出现回退块，插件保留正文与回退块，丢弃回退之前的工具调用。`chat().reasoningContent` 与 `replay` 只保留回退后的思考。`chatStream` 在回退之前已交给调用方的思考增量无法撤回。插件在回退时记一条 info。服务端回退时各次尝试分开计费：回复的 `usage.iterations` 逐次列出（拒答的那次也列着，出字之前就拒的也是），顶层用量只算交回的那一次；之后约一小时里服务端把同一段对话直接交给备用模型的一轮，`usage.iterations` 只列着备用模型那一次。`iterations` 里有备用模型那一次（`fallback_message`）时，用量带 `attempts` 逐次列出各次的模型与用量（见 [api-llm 的用量](../api/api-llm.md#关键类型)），记账按它每次记一条、记在那次实际跑的模型下；没有时照顶层记一条，记在请求的模型下
- **工具参数边生成边发**：`eagerToolInput` 打开时工具定义带 `eager_input_streaming: true`，不开时服务端把每个参数整个生成完才发出，长参数（如写文件的内容）会静默很久、按停顿计的时限会当它超时。工具定义的 `strict` 照传；[严格工具](https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use)的参数断在输出上限时，服务端不给这一块收尾，插件照交已有的参数；断在上下文窗口上限（`model_context_window_exceeded`）时，凑得成规定格式的[照样收尾、里面的值可能不全](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/troubleshooting)，与写完了的分不开，所以停在这个上限、最后一块是工具调用的一律当没写完：参数去掉收尾的括号交出，agent 认出是断的、不执行，结束原因记 `length`。工具调用开始与每段参数各交一个 `toolCallProgress`
- **函数名**：工具定义与历史里助手的工具调用，名字超过 128 个字符、为空或含字母、数字、`_` 与 `-` 以外字符的（Anthropic 定义工具的文档写明工具名匹配 `^[a-zA-Z0-9_-]{1,128}$`）按 [schema-message 的 `wireFunctionName`](../api/schema-message.md#工具函数-runtime-exports) 发成合这个格式的写法，别的原样；模型的工具调用与 `toolCallProgress` 里的名字按这一次请求发出的名字（工具定义与历史里助手的工具调用）换回原名，`replay` 里留发出的写法。同一次请求里两个不同的名字发出去是同一个写法时不发请求，报错写明这两个原名
- **超时**：`timeout` 按停顿计，规则见 [api-llm 的生成请求的超时](../api/api-llm.md#生成请求的超时)。算作新内容的是正文、思考与工具调用的开始和参数；超时报「Anthropic 请求超时：\<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」。SDK 自带的时限设成定时器上限，`fetchFixed` 不设等响应头与读响应体的时限，时限只有这一个
- **结束原因**：

  | `stop_reason` | `finishReason` |
  |---|---|
  | `end_turn`、`stop_sequence` | `stop` |
  | `max_tokens`、`model_context_window_exceeded` | `length` |
  | `tool_use` | `tool_calls` |
  | `refusal` | `content_filter` |
  | 其余（如 `pause_turn`） | `other` |
  | `schema_enforcement_failed` | 不交回复，按失败报 |

  `schema_enforcement_failed` 是比 Claude 5.5 新的模型写不成严格工具规定的格式：[文档](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/troubleshooting#schema-enforcement-failed)要求丢弃整次应答、不执行里面的工具调用，同一个请求可以再发。插件报 `TransientError`，写明是工具参数不合格式：还没交出内容的等着重发，已经交出的这一轮按出错收尾；用量照记

- **错误信息**：对话请求失败时的错误信息会经 agent 发回会话：非 2xx 时写状态码，401/403、402、404、429、5xx 各加一句提示（密钥无效或没有权限、余额不足或需要付费、模型或地址不对、请求过多或额度不足、上游服务故障），并附上游说明（折成一行后截断到 500 个字符），取不到说明时写「详情见日志」。回复途中流里报错时写「Anthropic 回复途中报错 (\<错误类型>)」与上游说明。400 且这次写了思考档位时末尾再加一句「如果是因为思考字段被拒」，写明模型、档位与怎么改。超时、连不上、读应答途中连接断开、插件已停用或重载各一句；对话请求另接本插件这次激活的中止信号，停用或重载时在飞的请求随之停下。原始错误只记 warn 日志
- **图片输入**：带图的 user 消息在文字之后写 base64 图片块，只收 jpeg、png、gif、webp，别的类型丢掉这张并记一条 warn。网址形式的图先经网络服务的 `fetchUntrusted` 在本机取回、内联成 data URL 再发（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)），取不到的丢掉这张并记一条 warn；请求带 `requireImages` 时一张都没留下就报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求。工具结果里的图由 `prepareLLMMessages` 挪到这段工具应答之后的 user 消息上
- **SDK 读的环境变量**：密钥与地址只取配置，不读 `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL`。SDK 仍读进程的 `ANTHROPIC_LOG`（日志级别，日志经本插件的日志器）、`ANTHROPIC_CUSTOM_HEADERS`（每行一个 `名字: 值`，加到每个请求上）与 `ANTHROPIC_OPEN_TELEMETRY` 打头的几个（宿主进程登记了全局追踪时 SDK 记的追踪），宿主环境里设了就生效

## 配置校验

`apiKey` 缺失、`baseUrl` 写法不对（不是 http 或 https 的完整地址、带查询串或片段、带用户名或密码）、`maxTokens` 不是正整数、`models` 空着、思考档位的默认档或后台档不在档位里时，实例进入错误态，不登记模型。其余数字、布尔字段按 schema 解析，错误类型回落默认值并告警。
