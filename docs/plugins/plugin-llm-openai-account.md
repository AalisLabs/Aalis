# plugin-llm-openai-account — OpenAI 账号

**包名**：`@aalis/plugin-llm-openai-account`  
**源码**：`packages/plugin-llm-openai-account/src/index.ts`（插件定义、模型列表与「OpenAI 账号」页）；登录与令牌在 `account.ts`，请求与流式解析在 `responses.ts`

## 概述

用 OpenAI 账号登录（Sign in with ChatGPT）、花 ChatGPT 订阅额度的 LLM 提供者：登录后按账号的模型列表为每个模型实现一个 `LLMModel`（`@aalis/api-llm`）并注册为 `llm` 服务条目，支持流式输出、工具调用、推理档位与图片输入；推理条目经 `replay` 在工具循环里原样带回。不用 API 密钥，登录在 WebUI 插件详情的「OpenAI 账号」页上做。

一份订阅只供订阅者本人使用，不能拿来服务别人。部署在群聊或多人场合时，这个账号的模型只该给 owner 自己用：在会话设置里只把 owner 私聊的「模型」设成本插件的模型，全局与别的会话不选它（见 [plugin-session-settings](./plugin-session-settings.md)）。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-llm-openai-account',
  displayName: t('displayName'),
  subsystem: 'llm',
  configSchema,
  uses: {
    config, logger, lifecycle, provide, events, network, storage,
    webui: optional(webuiServer), i18n: optional(i18n), paths: optional(hostPaths),
  },
  apply,
})
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：登录服务、令牌端点与模型请求用 `fetchFixed`，取消息里网址形式的图片用 `fetchUntrusted`，登录回调口用 `serve` 开在 `127.0.0.1`。每个模型 ``provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), { entryId: `${lifecycle.use.id}/${modelId}`, label: `OpenAI (ChatGPT) / ${modelId}` })``：拿到用量的调用发 `llm:usage`（见 [api-llm 的记账](../api/api-llm.md#记账)）；停顿超时、连不上、读应答途中断开、429、5xx 与服务端报的一时不可用报成 `TransientError`，等 2、4、8 秒各重发一次，只在交出第一段之前重发（见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)）。凭据存在插件私有目录（`storage.own`）的 `credentials.json`，按密钥写（见 [api-storage](../api/api-storage.md)）。WebUI 不在时没有「OpenAI 账号」页，已登录的照常提供模型，没登录的登录不了。i18n 不在时回调页用原文，宿主路径服务不在时登录报给 OpenAI 的应用名用缺省的显示名。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `timeout` | number | `120` | 超时（秒）：多久收不到新的生成内容算超时，持续输出不算，推理期间服务端发的保活也算收到；`chat` 也按这个计。0 为不限 |

模型、档位与能力都取自账号的模型列表，没有可配的项。

## 登录

- **在哪登录**：WebUI 插件详情里本插件的「OpenAI 账号」页。页上显示状态（已登录、还没登录、等你在浏览器里登录、登录失效了）、账号邮箱、登记着的模型、令牌有效到几时，上一次登录没成时显示原因；已登录时另有一个去 ChatGPT 用量页的链接。状态只看令牌：已登录时再点「登录」，状态照样是已登录、模型照常可用，页上另出现这次的登录链接
- **登录的步骤**：点「登录」，插件在 `127.0.0.1` 的空闲端口上开回调口，页上出现「Continue with ChatGPT」链接。在运行 Aalis 的这台机器的浏览器里打开它、在 OpenAI 那边登录并授权，浏览器跳回 `http://127.0.0.1:<端口>/auth/callback`，插件换来令牌、存好凭据、登记模型、刷新「OpenAI 账号」页，回调页显示登录好了或没成的原因。回调地址是本机回环，别的机器上的浏览器跳不回来，所以链接要在这台机器上打开。授权码换令牌用 PKCE（S256）。回调口只认 `GET /auth/callback`（别的回 404，解析不了的请求目标也是），只认这次的 `state`，同一个授权结果只处理一次：处理期间再来的回 400「已经用过或过期了」，处理完回调口随即关掉，再来的连不上
- **时限与重来**：点「登录」后 10 分钟没完成就关掉回调口、状态回到原样，回调已经进来、还排着队的照常处理完；再点「登录」先关掉上一次没完成的，连点几次的依次处理，只留最后一次的回调口。前一次的回调已经进来、排在后一次之后才处理完的，照常存下它换来的令牌，只结束它自己那一次的等待。点「退出登录」之前点的登录，之后才轮到的作废：「登录」不开回调口，回调不换令牌，回执与回调页都说这个登录链接已经用过或过期了
- **核对**：令牌端点交回的 `id_token` 核 `nonce`、`aud`（要含签发给本机的 client id）与 `sub`，不验签（是用授权码直接向令牌端点换来的）；授予的范围里没有 `chatgpt.tokens.use.direct` 的不算登录成功（这个账号或工作区不能用订阅额度）；应答不写 `scope` 时按请求的范围算（RFC 6749 第 5.1 节：与请求的相同时可以不写）。令牌端点交回的 access token（登录与续期都是）要合 Bearer 令牌的写法（RFC 6750 第 2.1 节），不合的报错、不存
- **本机的登记**：第一次点「登录」时生成这台机器的标识（`urn:uuid:` 打头）并存下，之后一直沿用。第一次登录做动态注册，带宿主应用的显示名作应用名，回调带回签发给本机的 client id，换令牌之前就存下，换令牌没成也留着；之后的登录沿用这个 client id，并带上次的邮箱作登录提示。登记与登录时的账号绑在一起。要换另一个账号，先退出登录，再停用本插件，删掉插件私有目录里的 `credentials.json`（`<数据目录>/state/plugins/llm-openai-account/credentials.json`），启用后重新登录，机器标识与 client id 都重新登记；这个文件只在插件启动时读，运行中删掉它，登录照旧用原来的登记
- **退出登录**：「退出登录」要确认。确认后当即算退出，不等排在前面的登录与续期做完：在飞的生成请求（含在等续期的）随之中止、报没登录，之后的请求报没登录、不发出，等着的登录链接收掉、回调口关掉，账号页显示还没登录。轮到它时先清掉本地的令牌、撤下模型，再到登录服务的 OpenID 配置里取吊销地址、吊销长期令牌，不管吊销成没成都把凭据写盘，本机的登记（标识、client id、邮箱）留着；凭据文件写不进时回执报「存不了 OpenAI 账号的凭据」，本地照样已退出，文件里的令牌留到写进去为止：再点「退出登录」时再写，写进去才回已退出；停用、重载与停机时也再写一次，写不进记一条 warn。远端没确认吊销时回执写明，可以到 ChatGPT 的设置里断开这个应用；凭据文件也写不进的，回执在存不了凭据之后一并写明

## 网络与地区

OpenAI 不对中国大陆、香港与澳门提供服务。在这些地区部署时，要在 [plugin-network](./plugin-network.md) 的 `instanceEgress` 里把本插件的实例指到 OpenAI 支持的地区的代理出口；模型请求回 403 时报错里写明这一条。登录在浏览器里做，浏览器走的是它自己的网络，同样要能连上 `auth.openai.com`。

## 特性

- **模型列表**：已登录时启动时取一次 `GET /v1/models`（30 秒为限），登录状态变了（登录、退出、登录失效）之后重取，按差异增删条目；模型句柄的 `refresh()` 也重取。只登记 `visibility` 为 `list` 的模型，`context_window` 作上下文长度，不是正整数的记一条 warn、不登记。能力总有 `chat`、`tool_calling`、`streaming`；`input_modalities` 含 `image` 时加 `vision`；`supported_reasoning_levels` 里有表示深浅的档（`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）时加 `thinking`，档位按列表的顺序，别的档不收。默认档取模型报的 `default_reasoning_level`（不在档位里时取第一个），后台调用档取第一个（档位名与校验见 [api-llm 的深度思考的档位](../api/api-llm.md#深度思考的档位)）。启动时取不到列表（含应答读到一半断开）的记一条 warn、先不登记，插件照常运行：一个条目都没有就没有 `refresh()` 可调，要重载插件或在「OpenAI 账号」页重新登录才再取；登录成功之后那次取不到也一样。应答读全了但不是 JSON、没有 `models` 列表的报列表认不出
- **令牌**：access token 离到期不到 5 分钟就先续期，换来的令牌先存进凭据文件再拿去用；写不进凭据文件时这次请求报「存不了 OpenAI 账号的凭据」、不重发，换来的令牌照样留在内存里用，再续期用的也是它；停用、重载与停机时再写一次，写不进记一条 warn。续期请求不接本插件这次激活的中止信号。对话请求在等续期时，调用方中止、停顿超时、本插件停下或点了退出登录，这次请求随即结束，续期照旧做完、存好。停用、重载与停机时等排着的操作落定再关：在途的续期等它把换来的令牌存好，在途的退出登录的吊销请求随中止信号停下、本地照样清掉令牌并存好，别的操作的请求随中止信号停下；至多等 35 秒，等满记一条 warn；停机与重启时这段等待受宿主的停机等待上限管（见 [Node 宿主](../architecture/runtime.md) 的 `stopTimeoutSeconds`），上限比 35 秒短时，到了上限宿主不再等、退出进程，这条 warn 也来不及记。停下之后不再发起续期。对话请求回 401 时放掉这个应答：这次用的 access token 已被别的请求换掉的，直接拿现在的重发；还是它的，不看到期时刻续一次期、拿换来的令牌重发；每个请求至多重发一次，重发仍是 401 的报错（见「错误信息」），续期没成的照下面续期的规矩报。点登录、回调换令牌、续期与退出登录排成一队依次做，各自在轮到时读凭据：几个请求同时要换同一枚令牌时（快到期或回 401）共用一次续期，成没成都交给每个还在等它的请求，这次续期落定之前不另发（长期令牌每次续期都换新的，两个续期同时用同一个会被判重用），续期途中退出登录的等续期落定再吊销换来的新令牌，续期途中登录完成的不被续期盖掉。续期报 `invalid_grant`、`invalid_refresh_token`、`token_expired`、`refresh_token_expired`、`refresh_token_invalidated` 或 `refresh_token_reused`（应答的 `error` 是这个字符串，或是 `code` 为它的对象）时长期令牌用不了了（别的 4xx 只报错，凭据与登录都不动）：清掉本地的令牌，状态写成登录失效，请求报登录失效、要去「OpenAI 账号」页重新登录，模型条目随后撤下（启动时碰上的插件照常起来、不登记模型）；凭据文件写不进时这次请求报存不了凭据，令牌照样清掉、登录照样算失效，之后的请求不再拿用不了的长期令牌续期。续期应答没给新的长期令牌时沿用原来的，没给有效期的报错、凭据不动，应答不是 JSON 的按什么都没给算。没收全登录服务的应答（连不上、读到一半断开、超时）与 5xx 报成 `TransientError`，没收全的报「连不上 OpenAI 的登录服务，详情见日志」，本插件停下造成的按中止报
- **流的读法**：应答按 SSE 读，换行认 LF、CRLF 与 CR；流在一段事件中间结束的，这段不算；认不出的一段报错、不重发。收到结局（`response.completed` 或 `response.incomplete`）就收住、交回，不等流结束：回复已经收全，之后连接才断或迟迟不关都不影响它。调用方中途不读了时放掉应答的连接
- **请求**：一律流式，`POST /v1/responses`，带 `store: false` 与 `include: ["reasoning.encrypted_content"]`（不在服务端存，推理条目靠加密内容带回下一轮）；`chat` 经同一条流式请求收齐了交回。能推理的模型写 `reasoning.effort`。不发 `temperature`、`top_p` 与输出上限，订阅额度下不收
- **消息的写法**：开头连续的 system 消息并成顶层 `instructions`；之后的 system 消息写成 `developer` 条目（不收 system 角色的条目）。tool 消息写成 `function_call_output`；工具写成顶层函数工具，没写 `strict` 的写 `false`（服务端缺省按严格校验参数形状）。空白的正文不写
- **推理与带回**：推理的摘要不返回，没有 `reasoningContent` 与 `reasoningDelta`；推理条目开始与结束时各交一个 `hiddenReasoning`（`start`、`end`），界面据此显示想了多久。`done` 那一段带 `replay`（`format` 为 `openai-responses`，`data` 是这次回复按顺序的输出条目：带加密内容的推理、回答与函数调用）；assistant 消息带这个 `format` 的 `replay` 时，插件原样发它的条目，不再看消息的正文与工具调用，否则按正文与工具调用重建、不带推理。agent 只在工具循环里把 `replay` 交给下一次请求，落库的消息不带（见 [api-llm 的关键类型](../api/api-llm.md#关键类型)里的「要带回的数据」）
- **工具调用的进度**：函数调用开始与每段参数各交一个 `toolCallProgress`
- **函数名**：函数工具与历史里助手的函数调用，名字超过 64 个字符、为空或含字母、数字、`_` 与 `-` 以外字符的（Responses API 的文档没写函数名的格式，按同一家 Chat Completions 文档写明的）按 [schema-message 的 `wireFunctionName`](../api/schema-message.md#工具函数-runtime-exports) 发成合这个格式的写法，别的原样；模型的函数调用与 `toolCallProgress` 里的名字按这一次请求发出的名字（工具与历史里助手的函数调用）换回原名，`replay` 里留发出的写法。同一次请求里两个不同的名字发出去是同一个写法时不发请求，报错写明这两个原名
- **用量**：`promptTokens` 取 `input_tokens`，`cachedPromptTokens` 与 `cacheWritePromptTokens` 取其中读缓存与写缓存的部分，`reasoningTokens` 取输出里推理的部分
- **超时**：`timeout` 按停顿计，规则见 [api-llm 的生成请求的超时](../api/api-llm.md#生成请求的超时)。算作新内容的是正文、函数调用的开始和参数；推理条目开着时（它开始之后、它结束或别的输出条目开始之前），服务端发的保活事件也重新计时：推理的摘要不返回，服务端想的期间只发保活事件，想得比 `timeout` 久的请求照常收齐。超时报「OpenAI 请求超时：\<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」
- **结束原因**：

  | 结局 | `finishReason` |
  |---|---|
  | `response.completed`，输出里有函数调用 | `tool_calls` |
  | `response.completed`，没有函数调用 | `stop` |
  | `response.incomplete`，原因 `max_output_tokens` | `length` |
  | `response.incomplete`，原因 `content_filter` | `content_filter` |
  | `response.incomplete`，别的原因 | `other` |

- **错误信息**：对话请求失败时的错误信息会经 agent 发回会话：订阅用量到上限时给出 ChatGPT 用量页的地址、写明额度恢复后再用，不重发；账号或工作区不能用订阅额度、没登录、登录失效各一句；401 先按这次用的令牌换一枚重发一次（见上面的「令牌」），重发仍是 401 的让去「OpenAI 账号」页重新登录；403 写明可能是出口不在支持的地区、要在 `instanceEgress` 里指到代理出口；429、5xx 与别的非 2xx 写状态码。401、403、429、5xx 与别的非 2xx 附上游说明（去掉这次请求的 access token、折成一行后截断到 500 个字符），取不到说明时写「详情见日志」；额度用完、不能用订阅额度、没登录、登录失效这几句不附。回复途中流里报错时写「OpenAI 回复途中报错（\<错误码>）」与上游说明；流里报的是额度用完时同上，只给用量页的地址、不附上游说明。超时、连不上、回复没收完连接就断了、插件已停用或重载各一句：请求没拿到应答的（连不上服务、出口不通）报「连不上 OpenAI」，拿到应答之后读到一半连接断开、或流没收到结局就结束的报「OpenAI 的回复没收完连接就断了」；对话请求另接本插件这次激活的中止信号，停用或重载时在飞的请求随之停下；点了退出登录时同样停下，报没登录。原始错误只记 warn 日志：写不进凭据文件与没收全登录服务的应答在出错的那一处连原因记一条，对话请求与登录回调不再另记
- **图片输入**：带图的 user 消息在文字之后写 `input_image`，只收 jpeg、png、gif、webp 的 data URL，别的丢掉这张并记一条 warn。网址形式的图先经网络服务的 `fetchUntrusted` 在本机取回、内联成 data URL 再发（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)），取不到的丢掉这张并记一条 warn；请求带 `requireImages` 时整个请求的图一张都没留下才报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求。工具结果里的图由 `prepareLLMMessages` 挪到这段工具应答之后的 user 消息上

## 配置校验

`timeout` 按 schema 解析，类型不对时回落默认值并告警。凭据文件认不出（不是对象、缺本机标识）时记一条 warn、按没登录过处理，令牌字段不全的、access token 不合 Bearer 令牌写法的（与令牌端点交回时同一个核法）不算登录着；凭据文件读不出（存储报错，不是文件不存在）时实例进入错误态，不当成没登录过，免得下次登录覆盖原来的凭据。
