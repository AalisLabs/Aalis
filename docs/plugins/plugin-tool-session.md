# plugin-tool-session — 会话工具

**包名**：`@aalis/plugin-tool-session`  
**源码**：`packages/plugin-tool-session/src/index.ts`

## 概述

注册 `session-history` 服务与三个工具：`session_get_history` 读一个会话的历史，`session_read_message` 取一条长消息里的一段，`session_search_messages` 按字、按人、按时间找原话。

`session_get_history` 按 sessionId 读取指定会话的消息，不写 `sessionId` 是本会话，支持按条数读取最近消息，或按时间区间（`within_minutes` 或 `since`/`until`）检索。不要把它当作全局搜索工具（按字、按人找用 `session_search_messages`，语义检索请用 `memory_recall`）。读出的消息不含事件标记（schema-message 的 `CONTROL_KINDS`，如压缩分隔线、指令的回复）：它们不是对话内容，不交给模型；按条数读时多读一倍再去掉它们，取最后 `limit` 条；还是凑不满 `limit` 条时，结果带 `omittedNonConversation`，写明略去了几条非对话记录（没略去的不带）。每条的 `content` 是这条消息的全文：可见正文（她的回复是结构化输出的信封时，是发出去的那句话，不是整串 JSON），她调了工具的接着每次调用一行「[调用 名字] 参数」，参数是模型给的原串，工具的结果是它后面 `role` 为 `tool` 的几条。带调用的一条至多给 4000 字（写文件这类调用的参数会有几万字，读历史多半不为看它）。整个结果放不进调用上下文的 `resultMaxTokens`（超过的会从尾部截掉，丢的正是最近的几句）时，长的各条先一起截短，都截到 240 字还放不下才少给几条（至少一条），带 `truncated: true`：按条数读的留最近的，按区间读的留最早的。按区间读没给全时（超过 `limit` 或放不下）另带 `next`，`since` 照抄它、`until` 照旧就接着读，不重不漏：它写着给到的最后一条的时刻与那一毫秒里已经给过几条。`role` 为 `user` 而由程序派的（定时任务、别的会话传来的话）带 `source`（来源），人说的不带。平台的消息编号写在 `messageId`（转发、撤回这类工具收它），存档记的别的元数据不带：里面常有正文或调用参数的又一份。`session_get_history` 交回的 `timestamp` 是服务进程时区的本地时间（同年写 `12/22 12:30`，跨年带年份，没有时刻的为 `null`），与历史里每句话前的时间标注同一种写法；按时间区间读时，结果的 `range` 写读的是哪一段（`from`、`to`，同一种写法，没给起点时不带 `from`）。`since`、`until` 要写明年月日，没写全的、没有那一天的回错误；毫秒时间戳之外的数（不带分隔的日期、按秒的时间戳）也回错误；没写时区的按服务进程的时区算。只写日期的，`since` 从那天零点起，`until` 到那天的最后一刻，两头写同一天就是那一整天。

`session_read_message` 按字数取一条消息里的一段，看一条很长的消息用：摘要只写了它的开头（[plugin-memory-summary](./plugin-memory-summary.md) 在摘要后面写明是哪几条、从哪里接着取），或 `session_get_history` 交回的历史里有它：超过 4000 字的与截断了的，那条在 `content` 前面带 `at` 与 `total`，截断了的另在后面带 `to`（整个结果太长时，没到模型手里的是尾部：看得到 `to` 的，它写的那一段也都看到了，没看全又没看到 `to` 的，那一段从它的开头重取），意思与这个工具的同名项一样。参数：`at` 是那条消息的毫秒时刻（同一毫秒有几条时取最长的）；`from` 是前面几个字不要，默认 0；`length` 是取几个字，默认 4000，最多 10000，代理对不拆开；整个结果超过调用上下文的 `resultMaxTokens`（超过的不会全到模型手里）时少取一些，取放得下的最长一段；`sessionId` 不写是本会话。取的是同一份全文，含归档的。结果带 `total`（全文几个字）、`from`、`content` 与排在它后面的 `to`（取到第几个字）：`to` 比 `total` 小就是后面还有，`from` 写 `to` 接着取。没有这一刻的消息、起点超出全文时回错误。

`session_search_messages` 在会话记录里找原话，对话压缩之后找回当时说的话、跑过的命令也靠它。参数：

- `text`：要找的字，按字面找连着的一段，不分英文大小写，不认通配与正则。找可见正文与她调工具的参数（参数里引号、换行转义过的，中文与 `&`、`<`、`>` 写成 `\uXXXX` 的都找得到；转义用的字母与编码不算字，换行后面的 `owner` 不会让 `now` 命中）。
- `speaker`：只要谁说的，写账号（名字后面括号里的那个；从别的平台往房间里说的，写哪边的账号都行），她自己写 `me`（连她的工具调用）。按人找不含带来源的（好友申请、定时任务这类由程序写进来的）；戳一戳、表情回应这类记成他发来的，算他说的。`text` 与 `speaker` 至少写一个。
- `sessions`：搜哪些会话，写法与 `recent_messages`、`memory_recall` 相同（[api-session-manager](../api/api-session-manager.md#对别的会话做事) 的 `SESSIONS_PARAM`），不写是能读到的全部，只搜本会话写 `["current"]`。
- `since`、`until`：时间的起止，时刻的写法同 `session_get_history`；接着上次找时把 `next` 写进 `until`，`since` 不收它。
- `limit`：给几条，按配置的 `defaultLimit` 与 `maxLimit`。

命中的含归档的，不含事件标记，从新到旧排，整个结果放不进调用上下文的 `resultMaxTokens` 时少给几条（至少一条）。每条带会话 id、毫秒时刻 `at`、`timestamp`、角色与说话人 `name`，由程序派的另带 `source`（同上）；全文不超过 240 字的给整条，长的给命中处前后的 240 字，另带 `total`、`from`、`to`，与 `session_read_message` 的同名项一个意思，拿 `at` 与 `to` 能接着看。还有更早的时结果带 `next`，`until` 照抄它接着找，不重不漏：它写着最早那条的时刻与那一毫秒里已经给过几条。不算命中的：整个落在发送者前缀里的（搜一个人的名字，不会把这个人说的每一句都带出来），与这个工具自己以前的调用和结果（同一条里另有正文或别的调用的，照常算；读历史的工具把它们转抄进自己的结果之后，那份结果照常算，看得出是「[调用 session_search_messages]」）。

搜一次就把能搜的会话现扫一遍，没有索引，记录越多越慢；用 SQLite 时扫的这一会儿别的事都停着（十万条约零点二到零点六秒，看每条多长；刚启动、库文件还没读进系统缓存时头一次更久，七百多兆的库量到过 3.3 秒）。`sessions`、`since` 写窄了就快。用文件后端时，要搜的会话里有一个的文件有读不出的行，整次搜索就报错，写明哪个文件第几行；改好那一行之前，`sessions` 点名别的会话照常搜。

读别的会话按会话管理读别的会话的规则（[plugin-session-manager](./plugin-session-manager.md)），本插件不另设范围：每次读都按读调契约的 `accessOf`（当前会话取调用所在的会话；搜索经 `sessionsToSearch`，点名的各会话逐个判），把判定交给工具调用上下文的 `approveFor`。三个工具都声明了 `touches: ['session:read']`，门槛与出卡由权限守卫按判定定：目标在范围内时按范围内门槛 1 级、不确认，否则按普通门槛（只有 owner）、要确认。过得了照常读，过不了回原因。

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
| `session-history` | `session_search_messages` | 按字、按人、按时间找原话（同一条规则） |

`enabled` 为 false 时本插件不注册任何服务与工具。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 启用会话历史读取工具 |
| `maxLimit` | number | `100` | 单次最多读取条数（不小于 1）：读取会话历史一次最多返回的条数，模型要的更多时按这个值算。建议 50~200。 |
| `defaultLimit` | number | `20` | 默认读取条数（不小于 1）：模型没指定条数时读取的条数，不能超过「单次最多读取条数」。调高能给模型更多上下文，也更耗 token。 |
| `includeArchivedDefault` | boolean | `false` | 默认包含已归档消息 |
| `perMessageMaxChars` | number | `0` | 每条消息截断字数：返给模型的每条历史消息的字符上限；0 = 不截断（推荐）。超出的部分截掉，末尾标「…[已截断，还剩 N 个字符未展示]」，可以用 `session_read_message` 接着取。带工具调用的一条另有 4000 字的上限；整个结果放不下时长的各条会截得更短。 |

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
      /** 区间模式：sinceTs 那一毫秒里跳过前几条（上一页给过的），与 sinceTs 一起由上一页的 next 拆出 */
      skip?: number;
    },
    callCtx: ToolCallContext,
  ): Promise<SessionHistoryReadResult>;
}
```

读别的会话的结果：守卫放行时照常读出；不放行时回 `{ error: 原因 }`：判不出来历的是会话管理给的一句，门槛不够、出不了卡或卡没批的是守卫给的原因。会话管理不在、目标不在会话表里或判不出窗口时只读得到当前会话；会话设置不在时，别的场所的都按范围外判，同一个场所与当前会话所在会话树里的照常在范围内。`session_get_history` 与 plugin-tool-onebot 的 `onebot_get_session_history` 都经这个服务读取，同一条规则。
