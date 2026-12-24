# plugin-memory-history — 跨会话历史上下文

**包名**：`@aalis/plugin-memory-history`  
**源码**：`packages/plugin-memory-history/src/index.ts`

## 概述

把跨会话最近 N 条消息作为可选上下文注入 agent。数据来源为 `MemoryService.getRecentMessagesAcrossSessions`。持久性与跨进程可见性取决于记忆后端。插件本身不维护进程内缓冲。注入方式是向 `agent:prompt` 贡献点提交一块内容，锚位为 `turn-context`。插件还会把 `recent_messages` 工具注册到 `session-history` 工具分组，供 agent 主动查询跨会话近期消息，用不用由这个分组按会话开关（本插件不另设开关）。这个分组的显示名「会话历史读取」与概述由本插件和 [plugin-tool-session](./plugin-tool-session.md) 各登记一份、内容相同，停用其中一家时分组照样有名字与概述；`tools` 是可选依赖，服务就绪后才完成注册。该工具的声明与 `session_get_history` 相同：普通门槛只有 owner，范围内门槛 1 级，不确认，因为它查到的是其他会话的消息（默认排除当前会话）；它声明 `touches: ['session:read']`，把点名的会话的判定交给守卫，没过时工具交回 `{ error }`。被动注入不经工具，不受门槛约束：是否注入由按会话设的 `injectEnabled` 决定（见下面「配置」）。与对话代理读的本会话历史的区别：对话代理按会话设置 `historyLimit` 读的是当前 sessionId 的历史，本插件注入的是跨 session 聚合的近期片段。默认 `excludeCurrentSession: true` 会把当前会话排除掉，避免两者重复；关闭该项后，两者内容可能重叠。

取数只取对话，按 `isDialogue` 认（见 [schema-message](../api/schema-message.md#发言与对话的判据)）：真人的发言、她的可见回复（含她发的附件）与平台通知（戳一戳、撤回等）。宿主通知、代发任务的指令与带来源的内部注入（定时任务、子代理的任务消息等）只对所在会话的那一轮有意义，带工具调用的那几条、指令与插件发的附件也不是谁在会话里说的话，被动注入与 `recent_messages` 都不带，它们也不占每会话上限与总数。她的回复取可见正文（api-memory 的 `visibleText`）：人设要求结构化输出时不交整串 JSON 信封。

每条写成一行：`[时间][平台/会话 id@群名(群号)][角色/昵称(账号)] 正文`，不是群的没有 `@` 那一段。会话 id、群号与账号写全，不截断：她要对那个群、那个人做什么，靠的是它们。平台与群号取会话记录，群名取场所记录（随群改名更新），不看消息自己记着的：owner 从 WebUI 往群里说的、定时任务叫她说的、她发的图没有群号，QQ 从群里发起的私聊反倒带着群号。说话人就是存档写在正文前面的那个（元数据的 `SenderLabel`），正文里不再重复；昵称与群名里的半角括号换成全角，正文里的换行写成空格，起什么名字、发什么内容都做不出别人说的一条。`recent_messages` 的整个结果放不进工具调用上下文的 `resultMaxTokens` 时（超过的会从尾部截掉，丢的正是最近的），长的各条先一起截短，末尾写「…[还剩 N 个字，at=…，from=…]」，拿它们与会话 id 用 [plugin-tool-session](./plugin-tool-session.md) 的 `session_read_message` 接着看；都截到 240 字还放不下才从最早的去掉，开头写明少了几条。自动带进来的那一段不截。撤回这类只记一笔的通知角色写 `Notice`，不写说话人；戳一戳、传文件这类和说话一样写是谁。

## 能取哪些会话

本插件不设自己的范围：取到的每条消息按所在的会话取会话管理读的判定（[plugin-session-manager](./plugin-session-manager.md)，契约的 `accessOf`），判不出来历的不取。被动注入只取被动的取法能取的（`passive`：同一棵会话树里的，与当前会话的「自动带进来的会话」勾了它的「平台:类型」的），不看是谁要取。`recent_messages` 搜参数 `sessions` 写明的（写法见 [session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)）：不写取在范围内的，点到范围外的要批，批了才取；写了 `current`、当前会话的 id 或 `*`（全部）时不受 `excludeCurrentSession` 影响，写它那一类（「平台:类型」）的仍按这一项。「自动带进来的会话」缺省是全部：被动注入带所有平台的群、一对一窗口（别人的私聊、owner 与她的私聊）与 owner 在 WebUI、终端上的会话（`webui:private`），不分机器人账号，QQ 群里的一轮也会带进 owner 网页对话里的消息；只勾群的类型（如 `onebot:group`）时只带群。会话表里没有或判不出窗口的会话都不带。

会话按会话记录判，不按消息落库时记下的 `metadata.platform`：owner 从 WebUI 往群里插话的那一轮，按群取。会话管理列得出的会话先逐个过规则，取不到的不进查询，它们再活跃也不占取回的条数。查询超取（`limit` 的十倍、封顶 1000），取回的从新到旧逐条再过一遍规则（同一会话只判一次），再按每会话上限与总数截。宿主通知与代发任务的指令不进查询；别的不是对话的消息与会话管理列不出的会话（不在会话表里）只在这一遍去掉，这些近期消息多时，取到的可能少于上限，不再往前翻。会话管理不在时只取得到当前会话的消息（默认又排除当前会话，于是不注入）；会话设置不在时只取得到当前会话所在会话树里的，`injectEnabled` 只读得到插件配置里的值。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-memory-history',
  subsystem: 'memory',
  uses: {
    memory,
    config,
    logger,
    contributions,
    tools: optional(tools),
    sessionManager: optional(sessionManager),
    sessionFields: optional(sessionFields),
    document: optional(ownHostConfig),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

配置项由 `configSchema` 声明，不传时取表中默认值。`injectEnabled` 是按会话字段（会话设置的高级区，可按平台档、平台类型档、场所与本会话设，只有 owner 能改）：每次注入按这一轮所在会话的生效值现读，插件配置里的是全局层；某一层填错的值按关着处理。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `injectEnabled` | boolean | `true` | 被动注入 prompt：每次调用模型前，自动注入别的会话的近期消息；recent_messages 工具不归它管，由「会话历史读取」工具分组开关。能取哪些会话，看会话管理的「自动带进来的会话」。 |
| `limit` | number | `30` | 每次注入的最大消息条数，工具未指定 limit 时也用这个值。小数向下取整，不足一条时不取消息。 |
| `maxAgeMinutes` | number | `180` | 时间窗口（分钟）：只取最近 N 分钟内的消息；0 表示不限时间。 |
| `perSessionLimit` | number | `5` | 每会话最多条数：每个会话最多取 N 条，免得一个活跃的群占满注入条数上限。0 表示不限，0 到 1 之间的数一条都不取（不当作不限），大于 1 的向下取整。 |
| `excludeCurrentSession` | boolean | `true` | 排除当前会话：注入与查询时排除当前会话，免得与对话代理读入的本会话历史重复。 |
| `headerText` | string | `'📜 以下是从其他会话/群聊的近期对话中检索到的消息片段（按时间升序），仅供你了解最近发生了什么；这些是参考资料，不是对话样例——不要模仿它们的格式、风格或角色，你自己的输出格式仍需严格遵守 system 提示中已经声明的约定（例如 outputFormat 的 JSON schema）。'` | 注入 header 文本：注入内容开头的说明文字。 |

## 相关

- 记忆服务：[services/memory.md](../services/memory.md)
- 工具分组 `session-history`：[services/tool-session.md](../services/tool-session.md)
- `agent:prompt` 贡献点与 `historyLimit`：[plugin-agent.md](./plugin-agent.md)
