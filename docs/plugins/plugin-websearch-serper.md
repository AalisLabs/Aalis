# plugin-websearch-serper — Web 搜索

**包名**：`@aalis/plugin-websearch-serper`  
**源码**：`packages/plugin-websearch-serper/src/index.ts`

## 概述

注册 `web_search` 与 `search_images` 两个工具（归入 `search` 工具分组），通过 Serper.dev API 执行 Google 网页搜索和图片搜索（经 [network 服务](../services/network.md)按本实例的出口连）；同时提供 `web-search` 服务（`providerName` 为 `serper`），供其他插件调用。两个工具内置三重限流保护。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-websearch-serper',
  uses: {
    tools: optional(tools),
    network,                        // 连搜索接口按本实例的出口走：不在时本插件停在等待
    logger,
    config,
    lifecycle,
    provide,
    llm: optional(llm),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | Serper API Key：Serper.dev API 密钥（secret）。**缺失时 apply 直接抛错，插件转 error 态**——启动不中断，但网络搜索不可用 |
| `maxPerMinute` | number | `10` | 每分钟最大次数：频率限制：每分钟最多搜索次数，不小于 1 |
| `maxPerDay` | number | `100` | 每天最大次数：频率限制：每天最多搜索次数，不小于 1 |
| `maxConcurrent` | number | `3` | 最大并发：同时进行的搜索请求数上限，不小于 1 |
| `defaultNumResults` | number | `5` | 默认结果数：每次搜索返回的结果条数 |
| `enableCompression` | boolean | `false` | 启用搜索结果压缩：启用后，搜索结果将先经过模型压缩整合后再返回给 Agent，减少 Token 消耗并提升信息质量。 |
| `compressionPrompt` | textarea | `''` | 压缩提示词：自定义压缩搜索结果的提示词。留空使用默认提示。提示词中用 {query} 代表搜索关键词、{results} 代表搜索结果（不写 {results} 模型就收不到结果）。 |

压缩模型没有配置项：取 llm 服务给本插件挑的能对话的那一个，在插件详情的「服务偏好」里给本插件设。压缩是后台调用，按这个模型的后台思考档位；模型不能调档时不带档位。

## 注册的工具

### `web_search`

参数：`{ query: string, numResults?: number }`

`numResults` 缺省取 `defaultNumResults`，并限定在 1-10 之间。

结果按以下顺序拼成文本：直接回答（answerBox）、知识图谱（仅在有 description 时输出）、自然搜索结果（序号、标题、链接、摘要；链接是搜索引擎的跳转链接的那一条只给序号、标题与摘要，不看它排第几：主机是 `google.com` 或 `www.google.com`、路径是 `/goto` 的，Serper 没给出原网页网址时给它，点开可能打不开；工具说明里告诉模型，没带链接的结果要读原网页就换个更准的词再搜），整体标注为不可信内容；没有任何结果时返回「未找到搜索结果。」。

启用 `enableCompression` 后，这段文本会先交给 LLM 压缩成摘要再返回，摘要同样标注为不可信内容（压缩模型读的是网页原文）；压缩不另设输出上限，用模型自己的（模型服务给的输出上限）：会思考的模型把思考也算在上限里，思考用多少由模型定，另设的小上限会被思考用光、正文为空；模型在上限处停下（模型插件报的结束原因 `finishReason` 是 `length`）时，摘要末尾标出「（已在长度上限处截断）」，写到一半被服务商的内容审查拦下（`content_filter`）时标出「（已被服务商的内容审查截断）」，都不重试；压缩失败、回空或没有可用模型时返回原文。请求失败或被限流时返回 JSON 字符串 `{ error }`，被限流时另附当前限流状态 `status`。

### `search_images`

参数：`{ query: string, numResults?: number }`

`numResults` 的缺省值与取值范围同 `web_search`。

调用 Serper 图片搜索，返回 JSON：`{ query, count, images }`。`images` 为各候选图的 title、imageUrl、thumbnailUrl、source、link、width、height 序列化后的文本，整体标注为不可信内容。通常先用它取得候选图片 URL，再交给 `send_attachment` 发送。

## 限流

内置 `RateLimiter` 实现三重保护：
- 分钟窗口限流
- 天窗口限流
- 并发数限制

`web_search` 与 `search_images` 共用同一个限流器，超限时返回 JSON 错误信息，不抛异常；`web-search` 服务的 `search()` 不经过此限流器。

## 配置校验

`apiKey` 缺失或显式无效时实例进入错误态，搜索请求不会发出。数字字符串按数值解析；其余错误类型回落默认值并告警。
