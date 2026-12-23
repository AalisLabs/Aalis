# plugin-tool-session — 会话工具

**包名**：`@aalis/plugin-tool-session`  
**源码**：`packages/plugin-tool-session/src/index.ts`

## 概述

注册 `session-history` 服务与 `session_get_history`、`session_read_message` 两个工具。前一个按 sessionId 读取指定会话的消息，支持按条数读取最近消息，或按时间区间（`within_minutes` 或 `since`/`until`）检索。不要把它当作全局搜索工具（语义检索请用 `memory_recall`）。读出的消息不含事件标记（schema-message 的 `CONTROL_KINDS`，如压缩分隔线、指令的回复）：它们不是对话内容，不交给模型；按条数读时多读一倍再去掉它们，取最后 `limit` 条；还是凑不满 `limit` 条时，结果带 `omittedNonConversation`，写明略去了几条非对话记录（没略去的不带）。每条的 `content` 是可见正文：她的回复是结构化输出的信封时，交的是发出去的那句话，不是整串 JSON。`session_get_history` 交回的 `timestamp` 是服务进程时区的本地时间（同年写 `12/22 12:30`，跨年带年份，没有时刻的为 `null`），与历史里每句话前的时间标注同一种写法；按时间区间读时，结果的 `range` 写读的是哪一段（`from`、`to`，同一种写法，没给起点时不带 `from`）。`since`、`until` 要写明年月日，没写全的、没有那一天的回错误；毫秒时间戳之外的数（不带分隔的日期、按秒的时间戳）也回错误；没写时区的按服务进程的时区算。只写日期的，`since` 从那天零点起，`until` 到那天的最后一刻，两头写同一天就是那一整天。

`session_read_message` 按字数取一条消息里的一段，看一条很长的消息用：摘要只写了它的开头（[plugin-memory-summary](./plugin-memory-summary.md) 在摘要后面写明是哪几条、从哪里接着取），或 `session_get_history` 交回的历史里有它：超过 4000 字的与按 `perMessageMaxChars` 截断了的，那条在 `content` 前面带 `at` 与 `total`，截断了的另在后面带 `to`（整个结果太长时，没到模型手里的是尾部：看得到 `to` 的，它写的那一段也都看到了，没看全又没看到 `to` 的，那一段从它的开头重取），意思与这个工具的同名项一样。参数：`at` 是那条消息的毫秒时刻（同一毫秒有几条时取最长的）；`from` 是前面几个字不要，默认 0；`length` 是取几个字，默认 4000，最多 10000，代理对不拆开；整个结果超过调用上下文的 `resultMaxTokens`（超过的不会全到模型手里）时少取一些，取放得下的最长一段；`sessionId` 不写是本会话。取的是可见正文，含归档的。结果带 `total`（全文几个字）、`from`、`content` 与排在它后面的 `to`（取到第几个字）：`to` 比 `total` 小就是后面还有，`from` 写 `to` 接着取。没有这一刻的消息、起点超出全文时回错误。

读别的会话按会话管理读别的会话的规则（[plugin-session-manager](./plugin-session-manager.md)），本插件不另设范围：每次读都按读调契约的 `accessOf`（当前会话取调用所在的会话），把判定交给工具调用上下文的 `approveFor`。两个工具都声明了 `touches: ['session:read']`，门槛与出卡由权限守卫按判定定：目标在范围内时按范围内门槛 1 级、不确认，否则按普通门槛（只有 owner）、要确认。过得了照常读，过不了回原因。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-tool-session',
  subsystem: 'session',
  uses: {
    tools: optional(tools),
    logger,
    config,
    provide,
    memory: optional(memory),
    sessionManager: optional(sessionManager),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 注册工具组

| 工具组 | 工具 | 说明 |
|---|---|---|
| `session-history` | `session_get_history` | 按 sessionId 读取近期消息（按会话管理的跨会话规则） |
| `session-history` | `session_read_message` | 按字数取一条消息里的一段（同一条规则） |

`enabled` 为 false 时本插件不注册任何服务与工具。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 启用会话历史读取工具 |
| `maxLimit` | number | `100` | 单次最多读取条数（不小于 1）：读取会话历史一次最多返回的条数，模型要的更多时按这个值算。建议 50~200。 |
| `defaultLimit` | number | `20` | 默认读取条数（不小于 1）：模型没指定条数时读取的条数，不能超过「单次最多读取条数」。调高能给模型更多上下文，也更耗 token。 |
| `includeArchivedDefault` | boolean | `false` | 默认包含已归档消息 |
| `perMessageMaxChars` | number | `0` | 每条消息截断字数：返给模型的每条历史消息的字符上限；0 = 不截断（推荐）。超出的部分截掉，末尾标「…[已截断，还剩 N 个字符未展示]」，可以用 `session_read_message` 接着取。 |

## 提供的服务

`session-history`

```typescript
interface SessionHistoryService {
  getHistory(
    options: {
      sessionId: string;
      limit?: number;
      includeArchived?: boolean;
      sinceTs?: number;
      untilTs?: number;
    },
    callCtx: ToolCallContext,
  ): Promise<SessionHistoryReadResult>;
}
```

读别的会话的结果：守卫放行时照常读出；不放行时回 `{ error: 原因 }`：判不出来历的是会话管理给的一句，门槛不够、出不了卡或卡没批的是守卫给的原因。会话管理不在、目标不在会话表里或判不出窗口时只读得到当前会话；会话设置不在时，别的场所的都按范围外判，同一个场所与当前会话所在会话树里的照常在范围内。`session_get_history` 与 plugin-tool-onebot 的 `onebot_get_session_history` 都经这个服务读取，同一条规则。
