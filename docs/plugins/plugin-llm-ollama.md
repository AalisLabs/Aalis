# plugin-llm-ollama — Ollama 本地模型 LLM

**包名**：`@aalis/plugin-llm-ollama`  
**源码**：`packages/plugin-llm-ollama/src/index.ts`

## 概述

Ollama 本地模型 LLM 服务提供者，通过 Ollama REST API 连接本地运行的模型。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-llm-ollama',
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

出站都经 [network 服务](../services/network.md)、按本实例的出口走：连 `baseUrl` 用 `fetchFixed`，取消息里网址形式的图片用 `fetchUntrusted`。每个发现的模型单独注册为一条 `llm` 服务条目（登记时套上 `metered` 与 `retrying`：拿到用量的调用发 `llm:usage`，见 [api-llm 的记账](../api/api-llm.md#记账)；连不上、超时、读应答途中断开、429 与 5xx，含带音频的请求，报成 `TransientError` 退避重试，见 [api-llm 的瞬时失败的重试](../api/api-llm.md#瞬时失败的重试)），能力按模型解析，优先级从高到低：`modelCapabilities` 覆盖（另加 `providerCapabilities`，写了的模型不探测）、Ollama `/api/show` 探测结果；探测不到时为 `chat`、`tool_calling`、`streaming` 加 `providerCapabilities`，不按模型名推断。

`/api/show` 探测到能力但其中没有对话能力的模型（如只报 `embedding` 的嵌入模型）不注册条目，不会出现在 `/model` 与 WebUI 的模型列表里；确需注册可用 `modelCapabilities` 显式声明能力。

`/api/show` 报告了能力、其中没有 `tools` 的模型，对话代理不给它工具（Ollama 对带工具定义的请求回 400），登记时记一条 info 写明模型名；要强制给，在 `modelCapabilities` 里给它写上 `tool_calling`。

`modelCapabilities` 每行按**最后一个**冒号切分模型 id 与能力段——Ollama 模型 id 自带 tag（`qwen3:8b`、`bge-m3:latest`），带 tag 的 id 照原样写即可（`bge-m3:latest: chat,streaming`）。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `baseUrl` | string | `'http://localhost:11434'` | Ollama 地址：本地 Ollama 服务的 HTTP 地址 |
| `customModels` | textarea | `''` | 自定义模型：手动添加的模型名称（每行一个或逗号分隔）。用于补充自动发现列表中未出现的模型。与自动发现重复时会提示去重。 |
| `discoverModels` | boolean | `true` | 自动发现模型：启动时向 Ollama 查询已安装的模型，之后可在 WebUI 刷新。服务不提供模型列表时关闭，这时只用自定义模型（必填），也不能刷新。 |
| `modelCapabilities` | textarea | `''` | 单模型能力覆盖：逐个模型指定能力，优先于自动探测，能力为这里写的加上适配器默认能力。没写 tool_calling 的不给工具，没写 streaming 的不走流式。 格式：`&lt;modelId&gt;: &lt;cap1&gt;,&lt;cap2&gt;,...`，每行一条。如：nemotron3:33b: chat,tool_calling,streaming,vision |
| `providerCapabilities` | string | `''` | 适配器默认能力：探测不到能力的模型有 chat、tool_calling、streaming，这里写另加的；写了单模型能力覆盖的模型也加。逗号分隔，通常留空，填了可能给模型标上它没有的能力。例：vision |
| `timeout` | number | `120` | 停顿超时（秒）：多久收不到新的生成内容算超时，持续输出（含思考）不算；不流式的请求要在这段时间内收到完整回复。模型大、上下文长或工具参数很长时宜调大。0 为不限。改了当场生效：在等回复的照旧，之后发出的（含失败之后重发的）按新值。 |
| `temperature` | number | `0.7` | 温度：0-2，越高越随机。改了当场生效，同 `timeout` |
| `maxTokens` | number | `8192` | 最大 Token：单次回复最大生成 token 数（num_predict），会思考的模型把思考也算在内；对话里至多用上下文长度的四分之一。须为正整数，否则实例转为出错 |
| `contextLength` | number | `32768` | 上下文长度：模型上下文窗口大小。插件仅在原生请求中发送 num_ctx，音频请求走兼容接口。窗口越大，模型载入时占的内存越多。内存不足时可调小窗口，对话的回复上限随之变小（至多为窗口的四分之一） |
| `keepAlive` | string | `'5m'` | 模型保活时间：模型在显存中保留的时间，须带单位，如 5m、1h、1h30m；0 为立即卸载，负的时长（如 -1m）为一直留着。无单位的数（如 -1、3600）不收，写了实例转为出错 |
| `thinkingLevels` | string | `'off, on'` | 思考档位：逗号分隔，由浅到深，写的是发给 Ollama 的 think 的值：off、on 是关与开，其余值原样发（如 gpt-oss 的 low、medium、high）。只用于能力里有 thinking 的模型。会话设置的「深度思考」从这里选。空着表示不能调档，请求不带 think。 |
| `thinkingDefault` | string | `'on'` | 默认档位：会话设置的「深度思考」没设、或设的那一档不在思考档位里时用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |
| `thinkingBackground` | string | `'off'` | 后台调用档位：摘要、会话标题、信息提取、识图这类后台的机械任务用这一档；须是思考档位里的一个，否则实例转为出错。思考档位空着时不用。 |

## 工作方式

1. 对话请求走 Ollama 原生 `/api/chat` 端点；消息含音频输入时改走 OpenAI 兼容的 `/v1/chat/completions`（原生 `/api/chat` 不支持音频）。音频的 `input_audio.format` 按 data URL 写明的类型给（`mpeg`、`mp3` 给 mp3，`wav`、`x-wav`、`wave` 给 wav；类型后面可以带参数，如 `;rate=16000`），只收这两种：Ollama 的兼容接口不看 format、按文件头认音频，只认 wav 与 mp3。别的类型（如 ogg、m4a、flac）在发请求前报错、写明是哪种，不猜成 wav；不是 data URL 的（本地路径、链接、不带前缀的 base64）同样在发请求前报错，插件不读路径与链接
2. 消息的写法：开头连续的 system 消息照发，之后的（历史之后的易变块、本轮材料、指令块）各写成一条 user，首尾各一行标签 `[系统提示]`、`[系统提示结束]`（schema-message 的 `laterSystemAsUser`），两个端点相同。Ollama 自带的模板多半把各处的 system 合成一段写在最前面，每轮变的材料会让历史对不上缓存；llama3.1、mistral 等还只在最后一条是 user 或工具结果时才写出「轮到助手」，以 system 结尾的请求会接不下去
3. 支持流式输出：`/api/chat` 以换行分隔的 JSON（NDJSON）逐块返回；带音频的请求不走流式，整段结果作为单个块交付
4. 思考档位：能力里有 `thinking` 的模型声明实例配置的档位（`thinkingLevels`、`thinkingDefault`、`thinkingBackground`，名字与校验见 [api-llm 的深度思考的档位](../api/api-llm.md#深度思考的档位)）；请求带了档位按请求，没带按默认档位，带了别的档位拒绝。`/api/chat` 上 `off` 写成 `think: false`，`on` 写成 `think: true`，其余值原样写进 `think`（如 gpt-oss 的 `low`、`medium`、`high`），能思考的模型总是明说（原生思考模型省略字段会默认思考，content 可能为空）；音频走的兼容路径只认 `reasoning_effort`，`off` 发 `reasoning_effort: "none"`，`on` 不发，其余值写成 `reasoning_effort`。没有思考能力的模型与 `thinkingLevels` 空着时不声明档位，也不发 `think`。思考内容取原生的 `thinking` 字段与正文开头的一段 `<think>…</think>`，正文已经开始之后字面写出的 `<think>` 照原样交出（拆法见 [api-llm 的思考内容的拆分](../api/api-llm.md#思考内容的拆分)），不看这次发没发 `think`；音频走的兼容路径同一条规则，思考字段读 `reasoning_content` 或 `reasoning`。`/api/show` 探测失败的模型不按名字带思考能力，不声明档位、不发 `think`；要调档时在 `modelCapabilities` 里写上 `thinking`
5. 启动时经 `/api/tags` 发现已安装模型，与 `customModels` 合并后注册（发现与能力探测在停用或停机时中止）；发现失败（不可达、超时、非 2xx、响应不是 JSON 或不是模型列表）时记一条 warn（带 URL 与原因），只注册 `customModels`，连不上、超时、读到一半断开、429 与 5xx 的由插件在[后台再取](../utils/util-openai-compat.md#取不到模型列表时)，取到就注册（Ollama 比 Aalis 晚启动时就是这样接上的）。模型的能力临时没问到（`/api/show` 连不上、超时、读到一半断开、429、5xx）时先按默认能力注册，同样记一条 warn、在后台再探测，问到就就地改正，没有对话能力的撤下（一个都不剩时条目留着，另记一条 warn 点名它们，不再探测）；答了却没报能力的（没下载这个模型、不是 JSON 等）不在后台再探测。没有可注册的模型、又不会再取（别的失败且未配置 `customModels`，已连接但没有已安装的模型，或模型都是非对话模型）时实例转为出错，错误信息先写怎么修（确认 Ollama 在运行、`baseUrl` 写对，或 `ollama pull` 一个对话模型），再写原因。之后可经模型条目的 `refresh`（由 WebUI 触发）重新发现，按差异增删条目，无需重启插件；重新发现（含后台再取）时另探测一次还没探测到能力的条目，列表没取到时也一样；发现失败时刷新报错（消息带 URL 与原因），停用或停机时进行中的刷新随之中止并报错，并上 `customModels` 之后没有对话模型（列表为空，或都是非对话模型）时刷新报错，这三种情况都不按列表增删条目（条目与刷新入口都留着，装了模型之后能再刷出来）
6. 服务不提供 `/api/tags`（如只转发对话接口的反向代理）时关闭 `discoverModels`：启动时不发发现请求、不记 warn，只注册 `customModels`（此时必填，留空时实例转为出错并点名该字段），没手写的能力照常经 `/api/show` 探测，临时没问到的照样在后台再探测；模型条目不提供 `refresh`，WebUI 的「刷新」会提示该 provider 不支持运行时刷新
7. `timeout` 按停顿计，规则见 [api-llm 的生成请求的超时](../api/api-llm.md#生成请求的超时)。算作新内容的是含非空正文、思考或工具调用的帧；工具调用要等 Ollama 生成完整才一次给出，生成期间不算输出。带音频的请求不流式。大模型或长上下文出第一段内容慢，这段等待也算停顿。超时报「Ollama 请求超时：\<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」。对话请求经网络服务的 `fetchFixed` 发出：没有 Node 自带 fetch 等响应头与读响应体各 300 秒的默认时限
8. 对话请求失败时的错误信息会经 agent 发回会话，只写状态码与原因：非 2xx 时写状态码，401/403、402、404、429、5xx 各加一句提示（密钥无效或没有权限、余额不足或需要付费、模型或地址不对、请求过多或额度不足、上游服务故障），并附上游 JSON 里的说明（`error.message`、`error` 字符串或顶层 `message`，折成一行后截断）；取不到说明（如 HTML 错误页）时写「详情见日志」。这次请求写了思考字段（带音频的请求档位为 `on` 时不写）、端点回 400 或 422 时，末尾再加一句「如果是因为思考字段被拒」，写明模型、档位与怎么改：模型不收思考字段时在 `modelCapabilities` 里给它写不含 `thinking` 的能力，只是不认这个值时改思考档位。超时、连不上、读应答途中连接断开、插件已停用或重载（停用或重载之后还拿着旧句柄发的请求，不发出）各一句；对话请求另接本插件这次激活的中止信号，停用或重载时在飞的请求（调用方没中止）随之停下，报插件已停用或重载、这次请求中途停下，不记 warn；非流式请求（带音频的请求一律走非流式）的应答是 200 但不是 JSON 时写明。响应体与底层原因（如 `connect ECONNREFUSED <地址>`）只记 warn 日志，响应体先把换行与连续空白折叠成一个空格，再截断到 500 个字符（按代理对安全截断）。模型发现失败的原因带响应体摘录（同样折叠与截断）
9. `baseUrl` 声明 `format: 'base-url'`，由配置校验判：不是 http 或 https 的完整地址、带查询串或片段（`?` 或 `#` 之后的部分）或带用户名或密码（`user:pass@`）的 `baseUrl` 保存配置时就报，读配置时报配置错误，实例转为出错、不发请求，错误信息不带 URL。插件不支持带凭据访问 Ollama：带凭据的 URL 本就发不出请求（fetch 拒绝），凭据还会出现在报错与 WebUI 的模型下拉里；插件在 `baseUrl` 后面拼路径，带查询串或片段时拼出来的地址是坏的
10. 消息里的图片转成 Ollama 要的 base64：原生请求只取 data URL 中的数据，音频请求保留图片的媒体类型。两种请求都去掉数据中的空白，丢弃空图片；网址形式的先经网络服务的 `fetchUntrusted` 取回（见 [api-llm 的网址形式的图片](../api/api-llm.md#网址形式的图片)），取不到的（应答不是 2xx、超过 20 MiB、30 秒内没取完、被出口策略拒绝或连不上）丢掉这张并记一条 warn，请求照发，别的写法（本机路径、`file://`、不带前缀的 base64）同样丢掉；请求带 `requireImages` 时一张都没留下就报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求
11. 原生应答的用量取 `prompt_eval_count`（输入）与 `eval_count`（输出）：Ollama 计数为 0 时不写这一项，缺的按 0 记，照样记账；写了的计数与别的服务商一样，不是非负数时这次不记账（见 [api-llm 的记账](../api/api-llm.md#记账)）

原生非流式应答明确给出 `done: false`、消息格式错误或工具缺名、参数不是对象时，插件报告应答不完整。音频请求拆出思考后保留正文的缩进与换行。

## 配置校验

`keepAlive` 原样作为字符串发给 Ollama，按 Go 的时长写法判：一段或几段带单位的数（单位 `ns`、`us`、`µs`、`ms`、`s`、`m`、`h`，可带正负号与小数，如 `-1m`、`1.5h`、`1h30m`），或单独的 `0`；不加引号的 `0` 读作 `"0"`。别的写法（无单位的数如 `-1`、`3600`，带空格的，空字符串）在读配置时报配置错误并点出 `keepAlive`，实例转为出错，不退回缺省的 `5m`：Ollama 解析不了这些字符串，照发每次对话都会失败。`timeout` 的 0 或负数仍表示不限时。
