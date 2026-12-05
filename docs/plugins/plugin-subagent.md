# plugin-subagent — 子代理

**包名**: `@aalis/plugin-subagent`  
**源码**: `packages/plugin-subagent/src/`（`index.ts` 配置与登记，`subagents.ts` 子代理与会话之间传话，`types.ts` 子代理类型）

## 概述

派子代理在子会话里做事，结果交回派它的会话；同一实例里会话之间传话只有 `session_send` 一个入口。子系统 `agent`。子代理的建立与送达只有一份实现：`subagent_create` 送出的任务与 `session_send` 传的话走同一条送达、同一套结果交回。不出契约包、不声明事件、不提供服务。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-subagent',
  subsystem: 'agent',
  uses: {
    tools: optional(tools),
    events,
    hooks,
    logger,
    config,
    storage,                                      // 子代理类型在内容目录 types/ 里
    sessionManager: optional(sessionManager),
    agent: optional(agent),                       // 给子会话写模型（assignModel）、停下用完预算的回合、空闲通知等它的 idle
    sessionSettings: optional(sessionSettings),   // 建子会话时写下父会话此刻的设置、写子会话的工具分组、按这一轮的人改子会话的设置
    gateway: optional(gateway),                   // 任务与传话经它送达；结果与空闲通知也只有它收
    document: optional(ownHostConfig),            // 「子代理模型」的全局层
    backgroundTasks: optional(backgroundTasks),   // 子会话在跑的后台任务：有的不到期销毁
    contributions: optional(contributions),       // 类型的提示词经 agent:prompt 给子代理会话
    lifecycle,                                    // 开始关之后不再做到期销毁；清理等正在往下走的那次做完
  },
  apply(caps) { /* 见源码 */ },
});
```

## 子代理类型

类型存在内容目录 `self:/subagent/types/<名字>.md`（本机 `<数据目录>/self/subagent/types/`），名字取文件名，只收字母（含组合符号）、数字、下划线与连字符。格式是 YAML 前置块加正文：

```
---
description: 一句话说明，给她挑类型时看（必填）
groups: [search, browser]        # 可选：工具分组的子集
model: <提供者实例 id>/<模型 id>  # 可选
---
正文：这个类型的提示词
```

- `groups`：建子代理时与父会话此刻生效的工具分组取交集，写进子会话这一层的「工具分组」；父会话全开（`*`）时就是 `groups` 本身。只收窄，不放宽。不写即与父会话相同（随设置写下）。
- `model`：子代理的对话模型。不写时取父会话此刻生效的「子代理模型」（本插件的 `model` 会话字段），也没设时随设置写下父会话此刻的模型。
- 正文：经 `agent:prompt` 贡献点以 `identity` 槽给这个类型的子代理会话，按子会话记录上的 `metadata.subagent.type` 取；记录上的类型不在了按 `general`。派它的会话没有这一段。

内置一个 `general`（「通用子代理：工具与派它的会话相同」，提示词是内置的一段：只做交给你的事，你的回复就是结果）。目录里有 `general.md` 时以文件为准。

激活时读一遍，目录变了重读；写坏的（没有前置块、YAML 解析不了、没有 `description`、字段类型不对、名字不合规）跳过并记一条告警。`subagent_create` 的说明里列出各类型的名字与说明，类型变了时重新登记这个工具。类型由 owner 直接写文件，或她用文件工具写（内容目录整个是落点，见 [plugin-reach](./plugin-reach.md)）；不另设写类型的工具。

## 注册工具组

`subagent`（「子代理与会话间传话」）。

| 工具 | 参数 | 门槛 / 确认 | 说明 |
|---|---|---|---|
| `subagent_create` | `task`（必填）、`type`（不填为 `general`）、`name`（不填自动起） | owner / 要 | 派一个子代理，不等它，回 `{ id, name, type, status }` |
| `subagent_wait` | `ids`（必填）、`timeout_seconds` | 2 / 不要 | 等直接子代理做完这一轮；`timeout_seconds` 为 0 时不等，回此刻状态 |
| `subagent_set_setting` | `id`、`key`、`value` | owner / 要 | 改一个直接子代理这个会话自己那一层的一项设置 |
| `subagent_delete` | `id` | owner / 要 | 删一个直接子代理，连同它下面各级与对话记录 |
| `session_list` | 无 | 2 / 不要 | 列能传话的会话与它们在跑一轮还是空闲 |
| `session_send` | `to`（会话 id 或名字）、`message`、`wait`（默认 false） | owner / 要，按范围判 | 给另一个会话传话 |
| `session_notify_idle` | `to` | 范围内 2、范围外只限 owner / 不要，按范围判 | 另一个会话空闲时通知本会话一次 |

`subagent_wait`、`subagent_set_setting`、`subagent_delete` 只认调用所在会话的直接子代理（会话记录的 `parentId` 是调用所在会话）：孙代理、别的会话的子代理、根会话与不存在的 id 一律回「子代理不存在」，不交出状态、任务与结果，也不执行。

## 建子代理

`subagent_create` 按这个次序判，前一步不过就回错误、不建：

1. 会话管理、会话设置、网关在；类型存在（写错时回可用类型的列表）；要指定模型时 agent 在。
2. 调用所在会话的层数小于 `maxDepth`。
3. 传话链没到 `maxHops`。
4. 调用所在会话的预算单位没用完。
5. 同一棵会话树里忙的子代理加在建的少于 `maxConcurrent`。
6. 名字：给了的要在这个父会话的直接子会话里没被占用；没给的起 `<类型>-<序号>`，序号取没用过的最小正整数。

然后建子会话（`createChildSession`：`name` 与 `title` 都是名字，`inputContext` 是任务，`metadata` 是会话设置管理面的 `childMetadata` 加 `subagent: { type }`），写工具分组与模型（失败时删掉刚建的子会话、回错误；建的途中网关下线同样删掉），再经送达把任务发进子会话，不等。

## 层数、并发与预算

- 层数：沿父会话往上数的父会话个数，根会话 0 层。层数小于 `maxDepth` 的会话能派。类型的 `groups` 不含 `subagent` 的子代理不能再派。
- 忙：一个会话有回合在飞，或有发给它的送达还没落定。
- 并发：同一棵会话树（根会话相同）里忙的子代理不超过 `maxConcurrent`（0 为不限）。满时 `subagent_create` 回「同时在跑的子代理已有 N 个，等前面的交回再派」；`session_send` 发给空闲的子代理同样回这句，发给忙的照常排上。同一轮里并行派的几个先占名额再建，不会一起越过上限。
- 预算：会话里派出的一个 1 层子代理连同它下面各级是一个单位。单位里各会话的 token（会话管理按 `llm:usage` 累计的输入加输出）合计达到 `maxTokens`（0 为不限）时，停下单位里在跑的回合与排着的输入（agent 的 `abort`），在 1 层子代理的记录上标 `metadata.subagent.exhausted`；之后发进这个单位的 `session_send`、在它下面的 `subagent_create` 回错误，结果通知写「用完预算，已停下」。每次记完用量判一次，所以至多超出一次模型调用的量。

## 送达与结果

送进别的会话的消息（任务与传话）一律：`triggerType: 'proactive'`；`source` 为 `subagent:task`（任务）或 `subagent:message`（传话）；`platform` 是发件那次调用的平台；`content` 为「来自 <发件会话的名字>（<id>）：」接正文；不带发言者 `userId`，不设 `ownerApproved`。身份：调用在入站回合里时带着这次调用所在那一轮（`fromTurn`：平台、发言者、这一轮的人、来源与那一轮自己的 `fromTurn`，见 [schema-message](../api/schema-message.md#发起它的那一轮-fromturn)），对方那一轮的人取它的名单、类别随它；不在入站回合里时（编排的工具节点、MCP 服务端调的）写这次调用的名单 `people`，空名单也写。带着 `source`，不过指令解析，正文写成指令的也不执行；agent 把它渲染成跨会话委派，写明不是用户的请求、不带任何授权。

每次送达经网关的 `ingressMessage` 在它自己的异步上下文里送进去：对方空闲时开一轮，有回合在跑时排在后面单开一轮，不打断它。回合钩子按这个上下文认出这次送达开的那一轮，记下回合 id、结局与回复；送达落定（那一轮结束，或在网关相位被挡下、被放掉、会话已删而没开轮）时作废，之后那个上下文里起的异步工作开的一轮不再认作它的。子代理回复了的一轮以回复为结果收口（`completeSession`）。

那一轮的结果交给谁：

1. 发件方在等（`session_send` 的 `wait`、`subagent_wait` 等着它）：交给等的那一方，不发通知。
2. 否则发件会话没有回合在飞：立即注入一条宿主通知。
3. 发件会话有回合在飞：攒着，那一轮结束时把同一轮派出的合成一条注入；那一轮里经 `subagent_wait` 取走的不再通知。

子代理里不是送达开的一轮（后台任务的结束通知开的、有人直接在子代理会话里说话开的）结束时，结果按同一条规则交给它的父会话，身份随那一轮。只对从会话的一轮里发出的送达交回结果；不在会话的一轮里发出的只记一条日志。

通知：`source` 为 `subagent:result`，`hostNotice` 的种类是 `subagent-result`、`id` 是结束这一轮的会话 id（几个合成一条时用逗号连起来），`text` 是给人看的「<名字>这一轮结束了」；`content` 写给模型：「<名字>（<id>）这一轮回复了：」接回复原文，或静默、被停下、出错（带原因）、没开这一轮、用完预算；交给父会话的另写「你还有 k 个子代理在跑」。`fromTurn` 是发件那一轮。通知只在内存里攒着，重启或本插件重载时丢掉；发件会话已删的不发。

## 等待（`subagent_wait`）

等到每一个都不忙，或等满 `min(timeout_seconds, maxWaitMs)`；`timeout_seconds` 为 0 时不等。调用被中止时回「调用已中止，不再等」。回 `{ allCompleted, timedOut, subagents: [{ id, name, type, status, result, reason, task }] }`：`status` 忙时为 `active`，否则按最近一轮的结局：出错 `error`（`reason` 带原因）、被停下 `stopped`、其余 `completed`；从没跑过一轮的取会话状态。最近一轮的结局在那一轮收尾时就记下，等待随即返回，不等会话管理那边的收口。已销毁的回「子代理不存在」。取走的结果不再另行通知。

## 会话之间传话

`session_send` 能寻址的：调用所在会话树里除自己以外的会话（父会话、各级子代理、兄弟），与别的根会话；别的树里的子代理不能直接寻址。`to` 写会话 id，或名字（会话的 `name`，没有时 `title`，再没有时默认名的原文）：按名字只在 `session_list` 列得出的会话里找，恰好一个对上才是它；对上几个回错误（只说有几个，让她用 `session_list` 看了写 id）；一个都没有回错误；发给自己回错误。

解析出目标后交一次取用判定（`approveFor([takeFrom(调用所在会话, 目标)])`，见 [api-session-manager](../api/api-session-manager.md)）：判不出来历的拒；同一棵会话树在范围内；别的根会话按取用范围与主人给范围内外。门槛范围内外都只限 owner、要确认。之后再看网关、传话链与目标是子代理时的预算与并发。

`wait` 为 true 时等对方那一轮的结果作为工具结果回 `{ to, outcome, reply }`（出错另带 `reason`），等满 `maxWaitMs` 还没结束回 `{ to, timedOut: true, state }`，之后的结果按没人等以通知交回；不带 `wait` 时立即回 `{ sent: true, to }`。发进聊天窗口里的会话时，她在那里的回复照常发进那个窗口，同时交回发件方。

传话链：发件那一轮的 `fromTurn` 一层层往里数的层数（人亲手发来的一轮是 0）。送进去的一轮比发件那一轮多一层，结果通知带着发件那一轮，所以一来一回多一层；在同一轮里用 `wait` 等结果不加层。链长达到 `maxHops` 时 `session_send` 与 `subagent_create` 回「传话链已有 N 层，停下等人来」：两个会话互相传话、在全权档或确认关掉时没有人拦，会一直跑下去。

已知的限制：两个会话互相等（如父会话在 `subagent_wait` 等子代理，子代理带 `wait` 给父会话传话）时，各自等满时限才放开。

## 列会话（`session_list`）

列调用所在会话树里的全部会话，加取用判定判得出、在范围内的别的根会话；范围外与判不出来历的不列（要发给它就写 id，过取用判定）。每项带 `id`、`name`、`kind`（`subagent` 或 `session`）、`state`（`busy` 或 `idle`：有没有回合在飞）、`doing`（`busy` 且有工具在跑时是最近开始、还没结束的那个工具名）、`self`（调用所在的会话）；子代理另带 `parent`、`type` 与 `depth`。不带内容。

## 空闲通知（`session_notify_idle`）

目标按 `session_send` 的写法寻址，过同样的取用判定。目标此刻没有回合在飞时回 `{ idle: true }`，不订阅；否则订阅、回 `{ subscribed: true }`，目标空闲时（agent 的 `idle` 落定）向订阅的会话注入一条宿主通知：`source` 为 `subagent:idle`，种类 `session-idle`，只写「<名字>（<id>）现在空闲。」，不带内容，身份是订阅那次调用所在那一轮。一次性，发完即撤；订阅的会话或目标删了时撤；只在内存里，重启丢掉。

## 子会话不带人设

人设插件对子会话不出人设卡、会话级额外提示、结构化输出说明与上一轮状态（见 [plugin-persona](./plugin-persona.md#子会话不带人设)）。子代理的系统提示是 agent 配置的基础提示（有时）、输入约定与类型的提示词；她在派它的会话里用自己的口吻转述结果。

## 到期销毁

子会话的一轮结束（不论结局）后闲置满 `idleDeleteHours`，连同它下面各级与对话记录删掉；下一轮结束时重新计时，从没跑过一轮的不计时，重启不丢（按会话记录上的 `lastTurn.endedAt` 重算）。忙的与有在跑的后台任务的不删：正常结束的后台任务由结束通知开的那一轮收尾时重排，被停止、中断的结束时（`background:changed`）重排。删除只在定时器里做，延时截到 24 小时、到点重判。停用、停机时开始关之后不再做到期销毁；已在删的做完，关完之前等它。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 启用子代理工具；显式无效的值报配置错误 |
| `maxWaitMs` | number | `300000` | `subagent_wait` 与 `session_send` 的 `wait` 的上限（毫秒）；0 取默认值 |
| `model` | 模型 | 不设 | 「子代理模型」：可按会话设（适用 owner 会话与房间，1 级能改），按派子代理的会话取，能按群设；类型写了模型的用类型的；没设时写「不另指定（与本会话相同）」 |
| `idleDeleteHours` | number | `24` | 交回后闲置销毁（小时）；0 即交回结果后立即销毁 |
| `maxDepth` | number | `3` | 子代理最多几层 |
| `maxConcurrent` | number | `4` | 同一棵会话树里同时忙的子代理上限；0 为不限 |
| `maxTokens` | number | `0` | 一个预算单位用掉的输入加输出 token 上限；0 为不限 |
| `maxHops` | number | `16` | 传话链的层数上限 |

## 相关插件

- 会话历史读取：[plugin-tool-session](./plugin-tool-session.md)
- 建子会话时写下的设置、父会话改子会话的设置：[plugin-session-settings](./plugin-session-settings.md)
