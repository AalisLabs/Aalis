# plugin-subagent — 子代理与工作流

**包名**: `@aalis/plugin-subagent`  
**源码**: `packages/plugin-subagent/src/`（`index.ts` 配置与登记，`subagents.ts` 子代理、会话之间传话与编排节点，`types.ts` 子代理类型，`workflow/` 工作流：`index.ts` 运行、工具与工作流页，`engine.ts` 按依赖图执行，`loader.ts` 定义，`persistence.ts` 运行历史，`triggers.ts` 触发器）

## 概述

派子代理在子会话里做事，结果交回派它的会话；同一实例里会话之间传话只有 `session_send` 一个入口；工作流按依赖图编排节点，节点经子代理与送达做事。子系统 `agent`。子代理的建立与送达只有一份实现：`subagent_create` 送出的任务、`session_send` 传的话与编排节点送出的指令走同一条送达、同一套结果交回。不出契约包、不声明事件、不提供服务。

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
    storage,                                      // 子代理类型与编排定义在内容目录里，运行历史在私有目录里
    cronEngine,                                   // 编排的 cron 与 interval 触发器经它订阅、校验
    services,                                     // 识别会话管理实例，重载时沿用同一实例的活动记录
    sessionManager: optional(sessionManager),
    agent: optional(agent),                       // 给子会话写模型（assignModel）、停下用完预算与被叫停的回合、空闲通知等它的 idle
    sessionSettings: optional(sessionSettings),   // 建子会话时写下父会话此刻的设置、写子会话的工具分组、按这一轮的人改子会话的设置
    gateway: optional(gateway),                   // 任务与传话经它送达；结果与空闲通知也只有它收
    document: optional(ownHostConfig),            // 「子代理模型」的全局层
    backgroundTasks: optional(backgroundTasks),   // 子会话在跑的后台任务：有的不到期销毁
    contributions: optional(contributions),       // 类型的提示词经 agent:prompt 给子代理会话
    lifecycle,                                    // 开始关之后不再做到期销毁、不再挂触发器；清理等到期销毁、运行与定义文件操作收尾
    webui: optional(webuiServer),                 // 工作流页
    authority: optional(authority),               // 判调用者是不是 owner 定运行身份，判运行身份够不够送进已有会话
    reach: optional(reach),                       // 写或删编排定义之前按定义文件的路径交判定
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

- `groups`：建子代理时与父会话此刻生效的工具分组取交集，写进子会话这一层的「工具分组」；父会话全开（`*`）时就是 `groups` 本身。父会话「单个工具的开关」里单独关的照抄；单独开的换成它此刻所指的、不属于任何分组或在 `groups` 里的分组的各条登记的 `名字_hash`，写进子会话这一层的开关：同名的登记可能在别的分组，以后登记的同名工具也不跟着开；不属于任何分组的不受 `groups` 收窄。只收窄，不放宽。不写即与父会话相同（随设置写下）。
- `model`：子代理的对话模型。不写时取父会话此刻生效的「子代理模型」（本插件的 `model` 会话字段），也没设时随设置写下父会话此刻的模型。
- 正文：经 `agent:prompt` 贡献点以 `identity` 槽给这个类型的子代理会话，按子会话记录上的 `metadata.subagent.type` 取；记录上的类型不在了按 `general`。派它的会话没有这一段。

内置一个 `general`（「通用子代理：工具与派它的会话相同」，提示词是内置的一段：只做交给你的事，你的回复就是结果）。目录里有 `general.md` 时以文件为准。

激活时读一遍，目录变了重读；写坏的（没有前置块、YAML 解析不了、没有 `description`、字段类型不对、名字不合规）跳过并记一条告警。`subagent_create` 的说明里列出各类型的名字与说明，类型变了时重新登记这个工具。类型由 owner 直接写文件，或她用文件工具写（内容目录整个在只有写要批的路径里，见 [plugin-reach](./plugin-reach.md#受保护的路径)）；不另设写类型的工具。

## 注册工具组

两个组：`subagent`（「子代理与会话间传话」）与 `workflow`（「工作流」）。

| 工具 | 参数 | 门槛 / 确认 | 说明 |
|---|---|---|---|
| `subagent_create` | `task`（必填）、`type`（不填为 `general`）、`name`（不填自动起） | owner / 要 | 派一个子代理，不等它，回 `{ id, name, type, status }` |
| `subagent_wait` | `ids`（必填）、`timeout_seconds` | 2 / 不要 | 等直接子代理做完这一轮；`timeout_seconds` 为 0 时不等，回此刻状态 |
| `subagent_set_setting` | `id`、`key`、`value` | owner / 要 | 改一个直接子代理这个会话自己那一层的一项设置 |
| `subagent_stop` | `id` | 0 / 不要 | 停一个直接子代理，连同它下面各级：在跑的一轮、排着的消息与后台任务；会话与对话记录留着 |
| `subagent_delete` | `id` | owner / 要 | 删一个直接子代理，连同它下面各级与对话记录；会一起停下它在跑的一轮与后台任务、撤掉指着它的定时任务 |
| `session_list` | 无 | 2 / 不要 | 列能传话的会话、它们在跑一轮还是空闲，空闲的子代理最近一轮怎么结束的 |
| `session_send` | `to`（会话 id 或名字）、`message`、`wait`（默认 false） | 范围内 1 / 不要；范围外只限 owner / 要 | 给另一个会话传话 |
| `session_notify_idle` | `to` | 范围内 2 / 不要；范围外只限 owner / 要 | 另一个会话空闲时通知本会话一次 |

| 工具 | 参数 | 门槛 / 确认 | 说明 |
|---|---|---|---|
| `workflow_define` | `yaml`（必填）、`persist`（默认 true） | owner / 要，按定义文件判 | 定义或覆盖一个工作流，审批卡上是 YAML 原文 |
| `workflow_run` | `id`（必填）、`vars` | owner / 要 | 手动运行一次，等它执行完毕回结果 |
| `workflow_list` | 无 | 2 / 不要 | 列出全部定义 |
| `workflow_get_runs` | `workflowId`、`limit`（默认 20） | 2 / 不要 | 最近的运行历史，按时间倒序 |
| `workflow_remove` | `id`（必填） | owner / 要，按定义文件判 | 删掉一个定义，连同定义文件与锚会话 |

`subagent_wait`、`subagent_set_setting`、`subagent_stop`、`subagent_delete` 只认调用所在会话的直接子代理（会话记录的 `parentId` 是调用所在会话）：孙代理、别的会话的子代理、根会话与不存在的 id 一律回「子代理不存在」，不交出状态、任务与结果，也不执行。

`workflow_define`、`workflow_run`、`workflow_remove` 只有 owner、要确认：编排存下来以后按定义者的身份自己运行，节点能建子代理、往别的会话传话，与 `subagent_create` 同一规则。`workflow_list` 与 `workflow_get_runs` 只看不改，2 级、不确认（运行的原因带会话 id，私聊会话的 id 带对方账号，与 `scheduler_list_jobs` 同一档）。批了 `workflow_run` 只让这次运行启动，运行里的步骤照「定义者与运行身份」按运行身份判。

`workflow_define` 与 `workflow_remove` 另在写、删之前按定义文件的真实路径交[触及](./plugin-reach.md)的判定：定义在本插件的内容目录里，整个内容目录在只有写要批的路径里，全机档放行，其余档要问，关闭档拒；不存在的定义删不了，不交判定。判定不许的不定义、不删，回 `error`。触及不在时这两个工具不可用。

`workflow_run` 所在的一轮被停下（停止键、`/stop`、禁言、`/clear`）时只是不再等，回 `error`「调用已中止，不再等」，运行照常进行，要停它到工作流页「最近运行」里取消；本插件停用、重启时同样回这句，运行随拆卸取消。

## 建子代理

`subagent_create` 按这个次序判，前一步不过就回错误、不建：

1. 会话管理、会话设置、网关在；类型存在（写错时回可用类型的列表）；要指定模型时 agent 在。
2. 调用所在会话的层数小于 `maxDepth`。
3. 传话链没到 `maxHops`。
4. 调用所在会话的预算单位没用完。
5. 同一棵会话树里忙的子代理加在建的少于 `maxConcurrent`。
6. 名字：给了的要在这个父会话的直接子会话里没被占用；没给的起 `<类型>-<序号>`，序号取没用过的最小正整数。

然后建子会话（`createChildSession`：`name` 与 `title` 都是名字，`inputContext` 是任务，`metadata` 是会话设置管理面的 `childMetadata` 加 `subagent: { type }`），写工具分组、单个工具的开关与模型（失败时删掉刚建的子会话、回错误；建的途中网关下线同样删掉），再经送达把任务发进子会话，不等。工具调用在建档前中止时，插件不建子会话。在建档或写设置期间中止时，插件删除刚建的子会话，不派任务。

## 层数、并发与预算

- 层数：沿父会话往上数的父会话个数，根会话 0 层。层数小于 `maxDepth` 的会话能派。类型的 `groups` 不含 `subagent` 的子代理不能再派。
- 忙：一个会话有回合在飞，或有发给它的送达还没落定。
- 并发：同一棵会话树（根会话相同）里忙的子代理不超过 `maxConcurrent`（0 为不限）。满时 `subagent_create` 回「同时在跑的子代理已有 N 个，等前面的交回再派」；`session_send` 发给空闲的子代理同样回这句，发给忙的照常排上。并行派发时先同时占住树里的名额和直接父会话下的名字，再建子会话。
- 预算：会话里派出的一个 1 层子代理连同它下面各级是一个单位（编排的一次运行另算，见「工作流」的「取消、超时与预算」）。单位里各会话的 token（按 `llm:usage` 累计输入加输出，删除后代不扣回）合计达到 `maxTokens`（0 为不限）时，停下单位里在跑的回合与排着的输入（agent 的 `abort`），在 1 层子代理的记录上标 `metadata.subagent.exhausted`；之后发进这个单位的 `session_send`、在它下面的 `subagent_create` 回错误，结果通知写「用完预算，已停下」。插件收到用量后才判断是否达到上限，不为已经发出的请求预留额度。同一单位内的并行请求可能在叫停前都已消耗 token，超出的量可能来自多次调用。

## 送达与结果

送进别的会话的消息（任务与传话）一律：`triggerType: 'proactive'`；`source` 为 `subagent:task`（任务）或 `subagent:message`（传话）；`platform` 是发件那次调用的平台；`content` 为「来自 <发件会话的名字>（\<id>）：」接正文；不带发言者 `userId`，不设 `ownerApproved`。身份：调用在入站回合里时带着这次调用所在那一轮（`fromTurn`：平台、发言者、这一轮的人、来源与那一轮自己的 `fromTurn`，见 [schema-message](../api/schema-message.md#发起它的那一轮-fromturn)），对方那一轮的人取它的名单、类别随它；不在入站回合里时（编排的工具节点、MCP 服务端调的）写这次调用的名单 `people`，空名单也写。带着 `source`，不过指令解析，正文写成指令的也不执行；agent 把它渲染成跨会话委派，写明不是用户的请求、不带任何授权。

每次送达经网关的 `ingressMessage` 在它自己的异步上下文里送进去：对方空闲时开一轮，有回合在跑时排在后面单开一轮，不打断它。回合钩子按这个上下文认出这次送达开的那一轮，记下回合 id、结局与回复；送达落定（那一轮结束，或在网关相位被挡下、被放掉、会话已删而没开轮）时作废，之后那个上下文里起的异步工作开的一轮不再认作它的。子代理回复了的一轮以回复为结果收口（`completeSession`）。

那一轮的结果交给谁：

1. 发件方在等（`session_send` 的 `wait`、`subagent_wait` 等着它）：交给等的那一方，不发通知。
2. 否则发件会话没有回合在飞：立即注入一条宿主通知。
3. 发件会话有回合在飞：攒着，那一轮结束时把同一轮派出的合成一条注入；那一轮里经 `subagent_wait` 取走的不再通知。

子代理里不是送达开的一轮（后台任务的结束通知开的、有人直接在子代理会话里说话开的）结束时，结果按同一条规则交给它的父会话，身份随那一轮。发件方不在回合里、也没有等待回复时，插件给消息标上 `oneWay: true`，不交回结果。等待回复的编排节点照常收结果。

通知：`source` 为 `subagent:result`，`hostNotice` 的种类是 `subagent-result`、`id` 是结束这一轮的会话 id（几个合成一条时用逗号连起来），`text` 是给人看的「<名字>这一轮结束了」；`content` 写给模型：「<名字>（\<id>）这一轮回复了：」接回复原文，或静默、被停下、被打断（带原因，并写明要不要接着做由 owner 在它的会话里点「继续」决定、不要自己叫它接着做）、出错（带原因）、没开这一轮、用完预算；交给父会话的另写「你还有 k 个子代理在跑」。`fromTurn` 是发件那一轮。通知只在内存里攒着，重启或本插件重载时丢掉；发件会话已删的不发。收件子会话自己刚被停下、整组结果都被停下或没开轮时，插件不发通知。`subagent_stop` 还会单独处理子树内的结果。

## 等待（`subagent_wait`）

等到每一个都不忙，或等满 `min(timeout_seconds, maxWaitMs)`；`timeout_seconds` 为 0 时不等。调用被中止时回「调用已中止，不再等」。回 `{ allCompleted, timedOut, subagents: [{ id, name, type, status, result, reason, task }] }`：`status` 忙时为 `active`，否则按最近一轮的结局：回复了与没回复的 `completed`、被停下 `stopped`、被打断 `interrupted` 与出错 `error`（这两种 `reason` 带原因）；从没跑过一轮的取会话状态。最近一轮的结局在那一轮收尾时就记下，等待随即返回，不等会话管理那边的收口。已销毁的回「子代理不存在」。只有最近一轮已回复且当前空闲时 `result` 才有回复，其余为 `null`。只撤掉这一轮已取走的通知。长等待按同一截止时刻分段计时。

## 会话之间传话

`session_send` 能寻址的：调用所在会话树里除自己以外的会话（父会话、各级子代理、兄弟），与别的根会话；别的树里的子代理不能直接寻址。`to` 写会话 id，或名字（会话的 `name`，没有时 `title`，再没有时默认名的原文）：按名字只在 `session_list` 列得出的会话里找，恰好一个对上才是它；对上几个回错误（只说有几个，让她用 `session_list` 看了写 id）；一个都没有回错误；发给自己回错误。

解析出目标后交读与操作两项判定（`approveFor([accessOf(sessionManager, 调用所在会话, 目标, 'read'), accessOf(sessionManager, 调用所在会话, 目标, 'operate')])`，见 [api-session-manager](../api/api-session-manager.md#对别的会话做事)；往对方会话里送消息、在那边开一轮是操作，对方那一轮的回复交回本会话是读，工具声明 `touches: ['session:read', 'session:operate']`）：判不出来历的拒；同一棵会话树（父会话、子代理、兄弟）与同一个场所的在范围内；别的场所的会话操作在范围外，「能读到的会话」里的群也一样。范围内 1 级、不确认；范围外只限 owner、要确认。之后再看网关、传话链与目标是子代理时的预算与并发。

`wait` 为 true 时等对方那一轮的结果作为工具结果回 `{ to, outcome, reply }`（出错与被打断另带 `reason`），等满 `maxWaitMs` 还没结束回 `{ to, timedOut: true, state }`，之后的结果按没人等以通知交回；不带 `wait` 时立即回 `{ sent: true, to }`。发进聊天窗口里的会话时，她在那里的回复照常发进那个窗口，同时交回发件方。

传话链：发件那一轮的 `fromTurn` 一层层往里数的层数（人亲手发来的一轮是 0）。送进去的一轮比发件那一轮多一层，结果通知带着发件那一轮，所以一来一回多一层；在同一轮里用 `wait` 等结果不加层。链长达到 `maxHops` 时 `session_send` 与 `subagent_create` 回「传话链已有 N 层，停下等人来」：两个会话互相传话、彼此在范围内或会话开了免确认时没有人拦，会一直跑下去。

已知的限制：两个会话互相等（如父会话在 `subagent_wait` 等子代理，子代理带 `wait` 给父会话传话）时，各自等满时限才放开。

## 停下子代理（`subagent_stop`）

停一个直接子代理连同它下面各级：经 agent 的 `abort` 停掉在跑的回合、放掉排着的消息。仍在网关里的送达开轮时立即叫停。插件同时停掉在跑的后台任务，撤掉它们订的空闲通知，最多等 3 秒。会话与对话记录留着，之后照常能用 `session_send` 叫它接着做。谁的一轮都能停、不确认，与停本会话的后台任务（执行器的 `background_stop`）同一规则，回执因此只有 `{ id, name, status, message }`，不带任务与结果。子树内在途的送达和回合因本次停止而中止或没开轮时，插件不向树内任何一级发这份通知，即使收件会话已经空闲或结果晚于停止回执到达。已暂存的正常结果和停止期间交回的正常回复照常通知。3 秒后仍有回合、送达或后台任务在跑时，回执写 `active` 和「还没停下」，之后交给调用者的结果照常通知。后台任务被停下时没有完成通知。有回合或送达在跑而 agent 不在时回错误，什么都不停。

## 列会话（`session_list`）

列调用所在会话树里的全部会话，加读的判定判得出来历、在范围内（判定的 `inRange`）的别的根会话；这一轮的人都是 owner 的账号时判得出来历的都列（权限服务不在时没有人是 owner）。范围外与判不出来历的不列（要发给它就写 id，过读的判定）。每项带 `id`、`name`、`kind`（`subagent` 或 `session`）、`state`（`busy` 或 `idle`：有没有回合在飞）、`doing`（`busy` 且有工具在跑时是最近开始、还没结束的那个工具名）、`self`（调用所在的会话）；子代理另带 `parent`、`type` 与 `depth`，空闲的带 `last`：最近一轮怎么结束的（`completed` 做完、`stopped` 被停下、`error` 出错、`interrupted` 被打断），没跑过一轮的没有。不带内容。

## 空闲通知（`session_notify_idle`）

目标按 `session_send` 的写法寻址，过读的判定（工具声明 `touches: ['session:read']`）：判不出来历的拒，同一棵会话树与同一个场所的在范围内，别的场所的按调用所在会话的「能读到的会话」给范围内外（只认群这类多方的，一对一窗口与 owner 的面在范围外）。目标此刻没有回合在飞时回 `{ idle: true }`，不订阅；否则订阅、回 `{ subscribed: true }`，目标空闲时（agent 的 `idle` 落定）向订阅的会话注入一条宿主通知：`source` 为 `subagent:idle`，种类 `session-idle`，只写「<名字>（\<id>）现在空闲。」，不带内容，身份是订阅那次调用所在那一轮。一次性，发完即撤；订阅的会话或目标删了时撤；只在内存里，重启丢掉。编排的锚会话不跑回合，在里面调回错误。

## 子会话不带人设

人设插件对子会话不出人设卡、会话级额外提示、结构化输出说明与上一轮状态（见 [plugin-persona](./plugin-persona.md#子会话不带人设)）。子代理的系统提示是 agent 配置的基础提示（有时）、输入约定与类型的提示词；她在派它的会话里用自己的口吻转述结果。

## 到期销毁

子会话的一轮结束（不论结局）后闲置满 `idleDeleteHours`，连同它下面各级与对话记录删掉；下一轮结束时重新计时，从没跑过一轮的不计时，重启不丢（按会话记录上的 `lastTurn.endedAt` 重算）。自己或任一下级忙、有在跑的后台任务时都不删：后台任务结束时，插件按最近一轮的结束时间重排到期检查。若结束通知又开了一轮，插件在该轮结束时重新计时。删除只在定时器里做，延时截到 24 小时、到点重判。停用、停机时开始关之后不再做到期销毁；已在删的做完，关完之前等它。

## 工作流

一个工作流（编排）= 触发器 + 节点（`deps` 连成的有向无环图）。引擎按 `deps` 分层执行，同层并行；任一节点失败整次运行失败，不再调度新的节点，没跑的记 `skipped`。节点写了 `out` 的，结果存进 `outputs`，供下游用 `{{outputs.<out>}}` 插值。

### 定义

定义存在内容目录 `self:/subagent/workflows/`（本机 `<数据目录>/self/subagent/workflows/`），位置固定，只在激活时读。插件按编排 id 排队处理保存、启停和删除，轮到操作时读取当前定义。定义使用 YAML，整份定义须能存为 JSON。插件在保存与载入时拒绝循环引用和非有限数，包括触发器过滤条件、变量和节点参数里的值。

```yaml
id: research-and-summarize       # 新定义文件的文件名（<id>.yaml）
name: 调研与汇总                 # 可选；也是锚会话的标题
description: 两路调研后汇总       # 可选
vars: { topic: 向量数据库选型 }   # 运行时传入的同名变量优先。
trigger: { type: manual }
enabled: true                    # 可选：false 为停用，不挂触发器
nodes:
  - id: scout_a
    type: agent
    instruction: "从性能角度调研：{{vars.topic}}"
    out: a
  - id: scout_b
    type: agent
    instruction: "从成本角度调研：{{vars.topic}}"
    out: b
  - id: summarize
    type: agent
    deps: [scout_a, scout_b]
    instruction: "综合下面两份调研给出结论：\n性能：{{outputs.a}}\n成本：{{outputs.b}}"
    out: report
```

新定义的 `id` 用作新定义文件的文件名（`<id>.yaml`），只能用字母（中文等各种文字都行，含泰文、天城文与 NFD 写法要用的组合符号）、数字、下划线与连字符，看不见的韩文填充字母（U+115F、U+1160、U+3164、U+FFA0）不收：带 `/`、`..` 的会把写引到定义目录之外。不合规的报错、不保存。要写的 `<id>.yaml` 已经存在、存的是另一个 id 的定义时同样报错、不保存，写明被哪一条占用：另一条定义的文件名恰好是它，或者文件系统不分大小写与字形（如 macOS 默认的 APFS），`daily` 与 `Daily`、`K` 与开尔文符号（U+212A）落到同一个文件；存的就是这个 id 的（如载入不了的旧定义）照常覆盖。定义目录里的定义按文件载入，文件名可以与 `id` 不同，`.yml` 也认；`id` 为空或带 `/`、`\`、NUL 的不载入、记一条警告，别的照常载入，不按新定义的字符集拒（如带空格、点的）。改写（同 id 覆盖、工作流页「启用」「停用」）与删除对的都是这条定义载入或保存时的文件，不按 `id` 拼路径；删除只对已载入的定义动文件，只在内存里的定义不碰存储，别的 id 回不存在、不碰存储。编排自己的锚会话和它的后代不能删除该编排。图不合法（`deps` 指向不存在的节点、成环、节点 id 重复、缺必填字段）的报错、不保存。

多个文件声明同一标识时，即使其中一份的图不合法，系统也会跳过所有同名定义，且不允许通过重定义覆盖其中一份。目录扫描、解析或校验不完整时保留一次性触发与定义者记录。

### 触发器

| 类型 | 字段 | 说明 |
|---|---|---|
| `cron` | `expr` | 按 cron 表达式周期触发，经 `cron-engine` 服务订阅 |
| `interval` | `seconds` | 每隔 `seconds` 秒触发（向下取整，最小 1），经 `cron-engine` 以 `@every <N>s` 订阅；`seconds` 要是大于 0、不超过 2147483（约 24.8 天）的数 |
| `once` | `runAt` | 在指定时间触发一次，一生只触发一次：触发即把 `firedAt` 记进运行历史文件，此后重启、重新定义都不再触发；定义不存在时记录随之清除（`workflow_remove` 当场清，手删定义文件的在下次激活扫描后补清），同 id 重建算新工作流。手动运行（工作流页「立即运行」、`workflow_run`）还没触发过的 once 算它触发过，同样记下 `firedAt`，到点不再触发。`runAt` 要能被 `Date.parse` 解析；时间已过且从未触发过的补触发一次，补触发时用到的服务还没起来的，这次运行失败、照样记成触发过。运行历史文件读不出（不存在以外的读取错误、解析失败、结构不对）时判断不了触发过没有，这次激活不安排任何 once、也不再写这个文件，定义或启用 once 时回执说明这一点；修好文件后重启，或手动运行 |
| `event` | `event`, `filter?` | 订阅一个事件；`filter` 的每个键要与事件第一个参数的同名顶层字段严格相等；事件参数数组以运行变量 `args` 注入（`{{vars.args[0].字段}}`） |
| `manual` | — | 不挂触发器，只手动运行 |

启用的定义 `cron`、`interval`、`once` 写错的，定义时报错、不保存，写明原因：`cron` 的表达式交 `cron-engine` 校验；`interval` 的 `seconds` 不是大于 0、不超过 2147483 的数（超过 2^31-1 毫秒的间隔会溢出成每毫秒触发一次）；`once` 的 `runAt` 解析不了。停用的定义不挂触发器、不校验，启用时再校验。定义目录里已有的照常载入，文件不改；启用着的、触发器写错的（含下面订阅不可作触发源的事件的）不挂触发器，记一条警告。

`event` 触发器不接受负载带会话内容（会话 id、平台、正文等）的事件：消息与回复（`inbound:message`、`inbound:message:archived`、`assistant:message:archived`、`message-archive:written`、`outbound:message`、`outbound:delivered`、`outbound:stream`），工具调用的参数、结果与输出（`tool:execute`、`tool:output`、`background:changed`），审批（`approval:created`、`approval:settled`），附件的识别结果（`media:processed`），待办（`todo:updated`），会话档案（`session:created`、`session:updated`、`session:completed`），会话的活动（`token:usage`、`token:request`、`agent:queue`、`checkpoint:changed`、`llm:usage`、`gateway:phase:done`、`memory:messages-deleted`、`memory:messages-rewritten`、`history:changed`、`session:step`、`session:deleted`）。编排按定义者的身份运行，事件参数插值进节点时，内容里不可信的部分就以定义者的身份下达，转发到别的会话还会造成跨会话泄露；单是会话 id 也让订阅者看出别人的私聊在活动。定义订阅这些事件的编排时报错、不保存。这里只列第一方声明的事件；第三方插件声明的事件照常可以订阅，由定义编排的人按插件的说明自己判断。

编排可以订阅 `scheduler:job:start`、`scheduler:job:done`。不写 `filter` 或给空对象时，任一任务的相应事件都会触发编排。事件参数是任务名字符串，非空的对象过滤器不会匹配。要按时间运行编排，用编排自己的 `cron`、`interval` 或 `once`。

工作流页上，触发器写错的定义状态写「触发源不可用」与原因，行上没有「启用」「停用」，要改掉触发器经「新建或覆盖」重新保存，或删掉它。

### 节点

| 类型 | 字段 | 说明 |
|---|---|---|
| `tool` | `tool`, `args?` | 在编排的锚会话里调一个已登记的工具，结果文本是节点输出（交给模型看的图不要）。工具服务缺席、工具明确返回错误或命令返回非零退出码时节点失败，依赖它的节点跳过 |
| `send-message` | `sessionId`, `content` | 给一个已有会话传一句话，不等、不收回复 |
| `wait` | `seconds` | 等待 0 至 2147483 秒。超出范围的定义不保存，定义目录里的不载入 |
| `agent` | `instruction`, `subagent?`, `sessionId?`, `timeoutSeconds?` | 把指令交出去、等那一轮的回复，回复是节点输出。没写 `sessionId` 时在锚会话下建一个节点子代理（类型取 `subagent`，不写为 `general`）；写了时送进已有会话，目标是子代理时也检查预算与并发名额 |

`args`（递归处理其中的字符串）、`content`、`instruction`、`sessionId` 支持 `{{vars.X}}`（运行变量）与 `{{outputs.Y}}`（上游节点的输出）插值；`id`、`tool`、`subagent`、`out`、`deps` 不插值。模板先按完整键名查找，支持中文与连字符，再按路径读取对象自身的属性。每个节点都要有非空的 `id`。`agent` 节点的 `instruction` 插值后为空或只剩空白时，节点失败并指出空字段，插件不派任务。

### 锚会话与节点子代理

每个编排一个锚会话：根会话，经会话管理的 `createSession` 建（没有出生平台与创建来源，场所是默认工作区），`name` 是编排 id，`title` 是编排的 `name`（没写时是 id），记录上 `metadata.subagent.workflow` 记编排 id。第一次要用时建，之后按记录上的标记找，找不到（被删了）就再建。锚会话不跑回合，只当节点的发件方与节点子代理的父会话：交给它的结果通知不注入，只记一条日志；在锚会话里订阅空闲通知（编排的 `tool` 节点调 `session_notify_idle`）回错误。owner 可以在 WebUI 里改锚会话的设置（档位、工具分组、子代理模型等），之后建的节点子代理随设置写下。删掉编排时连同它的锚会话与下面的节点子代理一起删；激活时删掉指向已不存在的编排的锚会话（会话管理那时在才删）。会话管理不在时 `tool`、`send-message`、`agent` 节点失败。

- `agent` 节点没写 `sessionId`：在锚会话下建一个节点子代理，走「建子代理」的同一流程与检查（类型、层数、传话链、预算），名字 `<节点 id>-<序号>`，记录上 `metadata.subagent.run` 记运行 id，任务就是指令。锚会话这棵树里忙的子代理已到 `maxConcurrent` 时排队等名额，同一棵树先到先得，运行被取消时不再等。节点子代理与别的子代理一样闲置满 `idleDeleteHours` 后销毁，节点做了什么在它的会话里。
- `agent` 节点写了 `sessionId`：送进那个已有会话、等那一轮的结果。指向发起这次运行的会话（经 `workflow_run` 调用时，那一轮在等这次运行）时立即失败。
- `send-message`：送进那个会话，不等。正文写成指令的也不执行。
- `tool`：在锚会话里调：工具调用上下文的 `sessionId` 是锚会话，`people` 是运行身份，不带 `inbound`，没有会话选的工具（不过分组与开关的闸）；工具的门槛与确认照常按运行身份判，节点出不了审批卡，要确认的被拒（owner 关掉了确认、碰的又都在范围内的，或锚会话开了免确认的除外）。

送出的指令与正文同子代理的任务、会话之间的传话同形（见上文「送达与结果」）：来源 `subagent:task`（节点子代理的任务）或 `subagent:message`（送进已有会话的），正文以「来自 <锚会话名>（<锚会话 id>）：」开头，名单 `people` 是运行身份（匿名写空名单），不在入站回合里。

送进已有会话（写了 `sessionId` 的 `agent` 节点与 `send-message`）之前，运行身份要够 `session_send` 的普通门槛（owner 在覆盖里改过的按改过的）：节点不在任何会话的一轮里，按范围外的门槛判，不问确认。不够的节点失败、写明原因；权限服务不在时判不了，节点失败。

`agent` 节点的结局：那一轮回复了，回复是输出；静默（`silent`）也算成功，输出空串；出错、被停下或被打断的节点失败（续做的结果不再回到已经收尾的那次运行）；没开轮（在网关相位被挡下、被放掉）的立即失败；`timeoutSeconds`（0 至 2147483 秒，零或省略时取 120 秒）从节点开始执行时计，包含等并发名额与创建会话的时间，超时即失败，并停下它开的那一轮。

### 定义者与运行身份

每个编排记下定义者，是一份名单：经 `workflow_define` 定义的取调用那一轮的人（工具调用上下文的 `people`），经工作流页「新建或覆盖」保存的取登录的 owner；覆盖即换成覆盖者，启用与停用沿用原来的。定义者不写进定义文件，也不从定义文件读（内容目录能被文件工具写，写在那里就伪造得出）：它按 `平台:账号` 列表连同写进文件的那份文本的哈希记在运行历史文件里，载入时文本对得上、名单每项都拆得开才带上。下面几种没有定义者：手写进定义目录、没经工作流页或 `workflow_define` 存过的定义；定义文件在磁盘上被改过的；运行历史文件读不出时载入的全部定义。要让这类编排按 owner 执行，在工作流页用「新建或覆盖」存一次。只在内存里的定义（`persist: false`），定义者也只在内存。

节点按运行身份过权限闸。运行身份取定义者与调用者里不全是 owner 的一方：调用者的名单都是 owner 的账号时取定义者（没有即匿名），否则取调用者。两者都是 owner 才按 owner 执行；owner 运行别人定义或覆盖过的编排时，按那个人此刻的等级执行。调用者按入口定：

| 入口 | 调用者 |
|---|---|
| `workflow_run` | 调用那一轮的人（工具调用上下文的 `people`） |
| 工作流页「立即运行」 | 登录的 owner |
| `cron`、`interval`、`once`、`event` 触发 | 定义者 |

`event` 触发的事件参数作为运行变量进入这次按定义者身份的运行，订阅的事件的发出方要可信。判 owner 用权限服务；它不在时（停用或重载的窗口）判不出谁是 owner：调用者与定义者的名单逐项相同时按这份名单执行，否则按匿名。

### 取消、超时与预算

运行被取消（删除编排、工作流页「取消运行」、本插件停用或重载时的拆卸）时不再调度新节点；阻塞中的 `wait` 与 `agent` 节点立即失败（「运行已取消」），`agent` 节点开的、还没结束的那一轮随之停下（agent 的 `abort`，节点子代理与写明的会话一样），排着等名额的不再等，取消之后不再建节点子代理；`tool` 节点经工具调用上下文的 `signal` 收到中止，提前不提前返回由工具定。拆卸时，插件等运行收尾、终态写进运行历史，也等已发起的定义文件保存和删除完成。重载在拆卸结束后才启动新实例。不理会中止的工具会让拆卸一直等。`agent` 节点等满 `timeoutSeconds` 时同样停下它开的那一轮。

一次运行建的节点子代理合起来是一个预算单位（连同它们下面各级）：合计达到 `maxTokens` 时停下它们在跑的回合，运行按取消收尾，原因写「节点子代理用完了这次运行的 token 预算」。

每个节点子代理在建档时继承这次运行已经累计的用量。删除前序节点不会退还额度。

### 运行历史

运行历史、once 记录与定义者记录在私有目录 `pluginData:/subagent/workflow-runs.json`（本机 `<数据目录>/state/plugins/subagent/workflow-runs.json`），形状 `{ runs, onceFired, definers }`。载入或更新历史时按当前 `maxRuns` 裁掉超额的最早已结束运行，在跑的不裁；变更后整个重写，写入一次一个，写着时又有的几次变更并成下一次写。读回时读不懂的单条运行略过并记一条告警；还在 `running` 的是进程没有正常退出时留下的，收成 `cancelled`，原因写「进程退出时中断」，没有用时；其中 `running` 的节点记 `failed`、`pending` 的记 `skipped`。每个节点的记录带状态、起止时间、输出预览（最多取 1000 个 UTF-16 码元，遇到跨界字符时退到该字符之前，再加省略号，下游插值用完整输出）与原因，`agent` 节点另带送进的会话 `sessionId`。运行与节点的原因可以是文字对象，按读者的语言显示，交给模型的取原文。节点开始、送达及结束时都更新运行记录。运行的起止时间超出可表示范围时跳过该条。一次性触发记录的时刻无效时，暂停一次性触发并拒绝覆盖文件。

### 工作流页

WebUI 插件详情里的「工作流」页（`key: 'workflows'`）：

- 概况：定义数、启用数、24 小时内的运行与失败次数（失败不含已取消的）；
- 定义表：ID、名称、触发、节点数、状态（启用、停用，或触发源不可用与原因）、定义者（没有的写「匿名」）、描述。选中一个，详情里显示它的 YAML。行动作「立即运行」（运行没有成功时回错误与原因）、「启用」「停用」（按当前状态显示其一，改写磁盘上的定义；触发源不可用的两个都没有）、「删除」（确认框，连同定义文件与锚会话）；
- 最近运行表：工作流、状态、触发来源、开始时间、用时、错误与运行 ID，列最近 50 次，更早而还在跑的接在后面。在跑的运行有行动作「取消运行」（确认框）：记录留在运行历史里、状态为「已取消」；页面没刷新、运行已经结束时点了回「这次运行已经结束」；
- 「新建或覆盖」：粘贴完整 YAML，可选不写入磁盘。

页面上的操作是 owner 亲手做的，不走审批，也不交触及的判定。定义增删、每次运行开始与结束，页面都重取。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 启用子代理、类型监听与工作流。显式无效的值报配置错误 |
| `maxWaitMs` | number | `300000` | `subagent_wait` 与 `session_send` 的 `wait` 的上限（毫秒）；0 取默认值 |
| `model` | 模型 | 不设 | 「子代理模型」：可按会话设（适用 owner 会话与房间，1 级能改），按派子代理的会话取，能按群设；类型写了模型的用类型的；没设时写「不另指定（与本会话相同）」 |
| `idleDeleteHours` | number | `24` | 交回后闲置销毁（小时）；0 即交回结果后立即销毁 |
| `maxDepth` | number | `3` | 子代理最多几层 |
| `maxConcurrent` | number | `4` | 同一棵会话树里同时忙的子代理上限；0 为不限 |
| `maxTokens` | number | `0` | 一个预算单位用掉的输入加输出 token 上限；0 为不限 |
| `maxHops` | number | `16` | 传话链的层数上限 |
| `maxRuns` | number | `200` | 运行历史保留的条数：超过则裁掉最旧的已结束的运行，在跑的不裁；最小 10，0 取默认值 |

## 相关插件

- 会话历史读取：[plugin-tool-session](./plugin-tool-session.md)
- 定时任务（与工作流共用 `cron-engine` 服务）：[plugin-scheduler](./plugin-scheduler.md)
- 建子会话时写下的设置、父会话改子会话的设置：[plugin-session-settings](./plugin-session-settings.md)
