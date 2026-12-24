# plugin-tool-onebot — OneBot 群管/账号/历史工具

**包名**：`@aalis/plugin-tool-onebot`
**源码**：[packages/plugin-tool-onebot/src/index.ts](https://github.com/AalisLabs/Aalis/blob/main/packages/plugin-tool-onebot/src/index.ts)

## 概述

把 OneBot 协议的群管理、群信息、账号查询、特殊交互、会话历史读取、附件下载，以及好友/群请求处理封装成 LLM 可调用的工具，按职责分为 `onebot-daily`、`onebot-group`、`onebot-personal` 三个工具组。

工具命名统一前缀 `onebot_*`，可在任意会话（包括 webui、其它平台）中调用——取消息与消息附件用 `message_id`，按群号或 QQ 号指定目标的工具用 `group_id` / `user_id`，可省略时默认用当前 OneBot 会话的窗口。三个工具组在聊天平台上默认不暴露，需要在会话设置的平台档里列出（或写 `'*'`）；工具分组没设时只有在本机（WebUI、终端）建的会话开全部分组，接入 OneBot 后要为 onebot 平台单独列组。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-tool-onebot',
  uses: {
    tools: optional(tools),
    platform: optional(platform),
    media: optional(media),
    sessionHistory: optional(sessionHistory),
    sessionManager: optional(sessionManager),
    logger,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```


> 工具经 `withToolGroups(tools, …)` 登记到 `tools` 服务，分为三个工具组：`onebot-daily`（只读查询与戳一戳、好友赞、表情回应、发合并转发、原样转发消息）、`onebot-group`（群务管理、设精华、发删群公告、群打卡、审批加群申请）、`onebot-personal`（退群、删好友、处理好友申请与入群邀请）。工具在插件激活时与 `platform` 服务可能变了时（选择层的 `watch`）检测，出现 OneBot 平台即注册一次，平台离场不反注册；没有 OneBot 平台时不注册。

## 跨会话调用

多数群/私聊相关工具接受可选的 `group_id`（目标群号）或 `user_id`（目标 QQ 号，私聊场景）；不传时回退到当前 OneBot 会话。用到机器人账号的工具都有可选参数 `self_id`（`onebot_list_self_mutes` 汇总全部账号，`onebot_get_recent_msgs` 只看当前会话的窗口，这两个没有它）：在 OneBot 会话里可以省，不在 OneBot 会话里且有多个账号时必填。

解析优先级：

1. 显式传入的 `group_id` / `user_id` / `self_id`
2. 回退到当前会话的 OneBot 上下文：会话管理里记下的这个会话的账号与聊天窗口（如果当前会话恰好是 onebot 群/私聊）。子会话不算 OneBot 会话，账号不从根会话推。会话管理不在时判不出当前会话是哪个群或私聊，要用它的工具报错时写明没有会话管理服务
3. 都没有时，`self_id` 取各 OneBot 实例的已知账号（不论在不在线）：恰好一个就用它；没有则报错；多于一个时报错，列出各账号与连接状态，要求用 `self_id` 写明。

这意味着 LLM 不需要切到目标群的会话再调工具——一次性把目标 ID 传进来即可。

按群号或 QQ 号找会话的工具（`onebot_resolve_session_id`、`onebot_get_session_history`、写了 `group_id` 或 `user_id` 的 `onebot_recall_self`、`onebot_get_msg` 与 `onebot_download_attachment` 取到的消息所在的会话、`onebot_get_essence_msg_list`、`onebot_get_group_notice`、`onebot_get_group_files` 与 `onebot_download_group_file` 的目标群）查会话管理的 `findRoom`（平台、账号与聊天窗口）：会话 ID 由会话管理给，不按群号拼。调用方给的群或人在这个账号上还没有会话（会话在机器人收到那里的消息或通知时才建，删掉之后等下一条再建）时报错，不顺手建空会话；会话管理不在时同样报错。`onebot_get_msg`、`onebot_download_attachment` 与 `onebot_forward_single_msg` 取到的消息所在的窗口没有会话时按判不出来历拒绝，报错不带那里的群号或 QQ 号：号码取自消息、不是调用方给的，不先于取用判定透露出去。

按会话判的工具把判定经 `approveFor` 交给权限守卫（会话管理的 `accessOf`，见 [session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)），对窗口做事的判定在查机器人的群角色与发出动作之前，不放行时回它的原因、不做；读的工具什么时候向实现端取见下面各工具的说明。按群号或 QQ 号给目标的，交的是目标窗口的聊天地址：会话表里没有这个窗口也判得出，当前会话判不出时按范围外。

- **读别的会话的东西**（`touches: ['session:read']`）：`onebot_get_session_history`、`onebot_get_msg`、`onebot_download_attachment`、`onebot_get_forward_msg`、`onebot_get_essence_msg_list`、`onebot_get_group_notice`、`onebot_get_group_files`、`onebot_download_group_file` 交目标会话的读的判定。目标在范围内时按范围内门槛（`onebot_get_session_history` 1 级，其余 0 级）、不确认，否则按普通门槛（只有 owner）、要确认，门槛不够与要确认的出卡（见[安全模型](../concepts/security-model.md)的「对别的会话做事」）。
- **看当前窗口在平台上最近的几条**（`onebot_get_recent_msgs`，`touches: ['session:read']`）：交当前会话自己的读的判定，总在范围内：门槛与 `onebot_get_msg` 同一份，0 级、不确认。看得到的是这个窗口里的人在 QQ 里本来就看得到的；没有人的一轮（定时任务、她自己开口）也叫得动，发出去没等到回执时都核实得了。
- **撤回自己的消息**（`onebot_recall_self`，`touches: ['session:read', 'session:operate']`）：交目标会话的读与操作两项判定（回执里带着她在那里说的话），两行都是 0 级，范围内不确认，范围外要确认。
- **原样转发一条消息**（`onebot_forward_single_msg`，`touches: ['session:read', 'session:operate']`）：交消息所在会话的读与目标窗口的操作两项判定，两行都是 0 级。消息在范围内、转到当前窗口的不确认；转到别处要确认；消息在范围外的会话里（如别人的私聊）时要 owner 批，卡上写明是把别的会话里的消息转出来。
- **按群号或 QQ 号查资料**（`touches: ['session:read']`）：`onebot_get_group_info`、`onebot_get_group_member_info`、`onebot_get_group_member_list`、`onebot_get_self_mute_status`、`onebot_get_group_honor_info`、`onebot_get_group_shut_list`、`onebot_get_group_join_requests`、`onebot_get_stranger_info` 与 `onebot_resolve_session_id` 按目标窗口交读的判定，两行都是 0 级，范围内不确认，范围外要确认；范围外那一行 owner 可以在权限页单独调高。
- **按群号或 QQ 号对窗口做事**（`touches: ['session:operate']`）：按目标窗口交操作的判定。这个会话所在的窗口（同一个群或私聊，不比机器人账号；子会话按它的根会话算）在范围内；别处在范围外，从私聊、网页会话里写明群号的也算别处。
  - 群管九个（`onebot_group_ban`、`onebot_group_whole_ban`、`onebot_group_kick`、`onebot_leave_group`、`onebot_set_group_card`、`onebot_set_group_name`、`onebot_set_group_special_title`、`onebot_set_group_admin`、`onebot_approve_join_request`）：这个会话所在的群 0 级、不确认；别的群 2 级、要确认。
  - 发、删群公告（`onebot_send_group_notice`、`onebot_delete_group_notice`）：范围内 0 级、不确认，范围外 1 级、要确认。
  - 群打卡、戳一戳、发合并转发（`onebot_send_group_sign`、`onebot_poke`、`onebot_send_forward_msg`）：两行都是 0 级，范围内不确认，范围外要确认；范围外那一行 owner 可以在权限页单独调高。
- 其余不交判定，0 级、不确认：只给消息 id 的（`onebot_delete_msg`、`onebot_set_essence_msg`、`onebot_set_msg_emoji_like`）、列全部的（`onebot_get_group_list`、`onebot_get_friend_list`、`onebot_list_self_mutes`、`onebot_get_login_info`）、`onebot_send_like` 与机器人账号自己的人际关系（`onebot_delete_friend`、`onebot_handle_friend_request`、`onebot_handle_group_invite`）。

## 注册工具

### 群管理（`groupManagement.enabled`）

| 工具 | 说明 |
|---|---|
| `onebot_group_ban` | 禁言群成员（duration=0 解除） |
| `onebot_group_whole_ban` | 全员禁言开关 |
| `onebot_group_kick` | 踢出群成员 |
| `onebot_leave_group` | 机器人主动退群 |
| `onebot_set_group_card` | 设置群名片 |
| `onebot_set_group_name` | 修改群名 |
| `onebot_set_group_special_title` | 设置专属头衔 |
| `onebot_set_group_admin` | 设置/取消管理员 |
| `onebot_delete_msg` | 撤回消息（需 message_id，撤回他人消息需管理员） |
| `onebot_recall_self` | 撤回机器人自己最近发的消息（含合并转发与发出的文件，从这次调用开始的一刻往回数最近的 N 条，等批期间发出的不算；已经撤掉的也不算：她用这两个撤回工具撤的，与收到过撤回通知的（群管理撤的、在别的设备上撤的）；按发送顺序认，回执先后不影响顺序，无需 message_id，条数由 count 指定；其中没有消息编号的报撤不了、不改撤更早的：实现端没给，如发出的文件，或还没等到它确认、可能已经发出；要撤的几条都没有编号时，写明更早一条能撤的与它的 message_id）；`group_id`、`user_id`、`self_id` 指到的目标会话的读与操作两项判定（会话管理的跨会话规则）经 `approveFor` 交给权限守卫，过不了时在读发出记录之前回原因，不撤回 |
| `onebot_set_essence_msg` | 设置/取消精华消息（按 message_id，`enable` 选 `set_essence_msg` 或 `delete_essence_msg`） |
| `onebot_send_group_notice` | 发布纯文字的群公告；`pinned`、`confirm_required` 可选，缺省都不开 |
| `onebot_delete_group_notice` | 删除群公告（`notice_id` 来自 `onebot_get_group_notice`） |

### 群信息查询（`groupInfo.enabled`）

| 工具 | 说明 |
|---|---|
| `onebot_get_group_info` | 群基础信息 |
| `onebot_get_group_member_info` | 单个成员信息 |
| `onebot_get_group_member_list` | 群成员列表，支持关键词、角色筛选与分页 |
| `onebot_get_group_honor_info` | 群荣誉（龙王、群聊之火等） |
| `onebot_get_forward_msg` | 解析合并转发消息，可调用 `media` 服务识别其中的图片；取的转发按收到它的会话判：工具优先选收到它且允许读取的当前会话，其次选范围内的会话，再选能判定的其他会话，把选中会话的读判定经 `approveFor` 交给权限守卫：命中适配器缓存的与没展开过、按 id 当场获取的一样，当场获取的过了才获取；没记会话的（从没收到过的、别的适配器交回的原始数据）按判不出拒绝 |
| `onebot_get_msg` | 按 message_id 取原始消息；取到的消息所在的会话的读的判定经工具调用上下文的 `approveFor` 交给权限守卫，过不了时回原因，判不出对端的（她自己发的私聊消息、实现端不给群号或发送者）与那里没有会话的拒绝，报错不带号码 |
| `onebot_get_recent_msgs` | 看当前会话那个群或私聊在平台上最近的几条，她自己发的也在内；`limit` 缺省 10，至多 20，不翻更早的。见[行为说明](#行为说明)的「核实发没发出去」 |
| `onebot_download_attachment` | 按历史消息或事件里的 `message_id`（必填）取回图片、语音、视频、文件或 QQ 闪传里的文件。`index` 按附件出现的顺序从 1 起，默认 1；闪传里的文件接在附件后面数，写正文里列出的序号；没列的（如引用里的），接在那条消息的附件后面数。工具按 `onebot_get_msg` 的规则判定，放行后只下载选中的附件，存入调用所在会话，交回 `{ ref, kind, name }` |
| `onebot_get_self_mute_status` | 查询机器人在某群被禁言剩余时长，缺少有效到期时刻时报告无法核实 |
| `onebot_list_self_mutes` | 列出机器人被禁言的群，最近会过期的在最前 |
| `onebot_get_essence_msg_list` | 群的精华消息：消息 id、发送人、设精华的人与时间，内容渲染成文字（图片等写占位）；目标群的会话的读的判定与 `onebot_get_msg` 同样经 `approveFor` 交给权限守卫，过不了时回原因，不向实现端取 |
| `onebot_get_group_notice` | 群公告：公告 id、发布人、发布时间、文字与图片张数；判定同 `onebot_get_essence_msg_list` |
| `onebot_get_group_files` | 群文件：不写 `folder_id` 列根目录（`get_group_root_files`），写了列那个文件夹（`get_group_files_by_folder`）；文件给 `file_id`、文件名、`busid`、大小、上传时间与上传人，文件夹给 `folder_id`、名字与文件数；判定同 `onebot_get_essence_msg_list` |
| `onebot_download_group_file` | 把列表里的群文件取成当前会话的附件，交回附件地址 `ref`。`file_id`、`name` 必填，`busid` 可选。判定同 `onebot_get_essence_msg_list`。取回方式与上限见[行为说明](#行为说明)。 |
| `onebot_get_group_shut_list` | 群里当前被禁言的成员：账号、名字、禁言到期的秒级时间戳与剩余秒数 |
| `onebot_get_group_join_requests` | 群里还没处理的加群申请：请求 id、申请人账号与名字、验证信息 |

### 账号与好友（`account.enabled`）

| 工具 | 说明 |
|---|---|
| `onebot_get_group_list` | 机器人加入的所有群 |
| `onebot_get_friend_list` | 好友列表 |
| `onebot_get_stranger_info` | 陌生人信息 |
| `onebot_get_login_info` | 当前账号资料 |
| `onebot_delete_friend` | 删除好友 |

### 特殊交互（`interaction.enabled`）

| 工具 | 说明 |
|---|---|
| `onebot_poke` | 戳一戳（群内或私聊） |
| `onebot_send_like` | 给好友点赞 |
| `onebot_send_group_sign` | 群打卡 |
| `onebot_set_msg_emoji_like` | 给群消息贴表情或取消（表情回应，按 message_id 与表情 id） |
| `onebot_send_forward_msg` | 自己写一份合并转发发出：`group_id` 发到群，`user_id` 发到私聊，都不写时发到当前会话 |
| `onebot_forward_single_msg` | 把一条已有的消息原样转发，目标的写法同上：`message_id` 是要转的消息，要转的是一份聊天记录时写 `forward_id`（`<forward id="…">` 里的 id），两个写一个 |

### 会话历史（`sessionHistory.enabled`）

`onebot_get_session_history` 需要 [`plugin-tool-session`](plugin-tool-session.md) 提供的 `session-history` 服务（可选依赖，缺失时该工具报错）。

| 工具 | 说明 |
|---|---|
| `onebot_resolve_session_id` | 查（self_id, target_type, target_id）这个群或私聊的会话 ID；还没有会话时报错 |
| `onebot_get_session_history` | 按 QQ 群/私聊号读取最近若干条历史。截短了的一条带 `at`、`total`、`to`，用 [plugin-tool-session](plugin-tool-session.md) 的 `session_read_message` 接着看（`from` 写它的 `to`） |

这两个工具可从任意会话调用。`onebot_resolve_session_id` 只查会话 id、不读历史；`onebot_get_session_history` 读别的会话按会话管理的跨会话规则（[plugin-session-manager](./plugin-session-manager.md)），与通用的 `session_get_history` 同一条。门槛：`onebot_resolve_session_id` 按目标窗口交读的判定，两行都是 0 级；`onebot_get_session_history` 与 `session_get_history` 相同，普通门槛只有 owner、范围内门槛 1 级，范围内不确认，范围外要确认，目标在范围内时按范围内门槛。「能读到的会话」缺省是全部：别的群在范围内；别的场所的私聊在范围外，读要 owner 在卡上批。要挡就在会话设置里收窄这个群的「能读到的会话」，一项不勾时本会话树与同一个场所以外的都在范围外。

### 请求处理（无配置开关）

| 工具 | 说明 |
|---|---|
| `onebot_handle_friend_request` | 同意/拒绝好友申请 |
| `onebot_approve_join_request` | 同意/拒绝加群申请 |
| `onebot_handle_group_invite` | 同意/拒绝被邀请入群 |

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `groupManagement` | object | — | 群管理工具 |
| `groupManagement.enabled` | boolean | `true` | 启用群管理工具：禁言、踢人、设置群名片、撤回消息等 |
| `groupInfo` | object | — | 群信息查询 |
| `groupInfo.enabled` | boolean | `true` | 启用群信息查询：查询群/成员信息 |
| `account` | object | — | 账号与好友 |
| `account.enabled` | boolean | `true` | 启用账号与好友查询：群列表、好友列表等 |
| `interaction` | object | — | 特殊交互 |
| `interaction.enabled` | boolean | `true` | 启用特殊交互：戳一戳、群打卡等 |
| `sessionHistory` | object | — | 会话历史读取 |
| `sessionHistory.enabled` | boolean | `true` | 启用 OneBot 专属历史工具：注册按群号或 QQ 号读取近期聊天记录的工具。能读哪些会话按会话管理的跨会话规则。 |
| `sessionHistory.maxLimit` | number | `100` | 单次最多读取条数（不小于 1）：读取聊天记录一次最多返回的条数，模型要的更多时按这个值算。 |
| `sessionHistory.defaultLimit` | number | `20` | 默认读取条数（不小于 1）：模型没指定条数时读取的条数，不能超过「单次最多读取条数」。 |

工具启用开关若显式给出非布尔值（如 YAML 的 `no`、带引号的 `'false'`），按表中默认值处理并告警，插件照常激活。历史条数仍按既有上下限收口。

> 群管理等工具不要求在目标群的会话内调用。对调用者的访问控制是交给权限守卫的判定（哪些工具交、交什么见上面的「跨会话调用」）；放行之后，下面「行为说明」的「权限预检」一条列的九个工具再由 `assertAdminPermission` 查机器人在群内的角色。

## 行为说明

- **adapter 调用**：平台动作按账号找实例：工具从各实例的 `getConnections` 中选出该账号的连接，优先在线且已确认账号的，其次在线，最后才选其余连接。工具经适配器的非标准扩展 `callActionAs(selfId, action, params)` 发出，适配器再按账号定位连接，与目标会话无关。同一账号只在一个 OneBot 适配器实例里配置，工具把动作发到账号所在的实例；没有实例认得这个账号时报错，列出各实例已知的账号与连接状态。
- **结局**：失败一律报错（执行层按失败记，日志与 WebUI 的工具卡显示失败，模型拿到的是带 `error` 的结果），成功才返回结果。`onebot_recall_self` 全部撤回失败时报错，部分失败仍返回成功并列出失败项。报错只带适配器的原话，不猜原因。
- **核实发没发出去**：没等到回执的，她的回复与经工具发的，给模型的话不同，会话历史里有没有也不同。她的回复照常在会话历史里，另记一条「[投递回报]」，写明哪几部分没等到确认、可能已经送达、先不要重发。经工具发的写在那次调用的结果里：本插件转发消息的工具写「结果未知」「先不要重做」，发附件的 `send_attachment` 写「附件发送结果未知」「先不要重发」；会话历史里只有这次调用，没有发出去的那一条。两种都用 `onebot_get_recent_msgs` 核实：它向实现端取平台上此刻的，有一条是她自己发的、时间不早于这次发送、内容也一样，就是发出去了；一条回复在平台上可能是几条，转发只看得到占位，靠是不是她自己发的、时间与先后认；应答里没有发送状态，实现端把没发成功的也列出来时分不出来。看不到的说不准，可能晚到，说明里让她隔几秒再看一次，还没有的问过对方再重发。群走 `get_group_msg_history`，私聊走 `get_friend_msg_history`，一次调用只取一次，不论要几条都取 20 条（取得少时，最近几条在平台上取不到的话，实现端可能一条都不回）。只看当前会话的窗口，不收目标参数，写了别的参数的报错；当前会话不是 QQ 的群或私聊（网页、终端、频道，子会话也不算）时报错。结果是 `{ count, messages }`，从早到晚，应答里写明在别处的（类型不同、别的群、发给别的机器人账号的，私聊里发送者或她发给的人不是对方）不给，没写类型的按有没有群号认，不成形的跳过；等应答时这条连接换过号的报错，取回来的不给；每条有 `message_id`、`time`（写到秒）、`from`（昵称(账号)，群里先取群名片）与 `text`，她自己发的带 `self: true`，引用了别的消息的带 `reply_to`（被引用的那条的 id）；`text` 的写法同精华列表，超过 500 字的截短并写明还剩多少字，没有内容的写 `[空消息]`。放不进单条工具结果的上限时先把长的一起截短，再少给早的，结果最前面加一项 `note`：「放不下，更早的 N 条没给」，这时 `limit` 调大也看不到更早的。取回来的不进会话历史，不触发回复，也不算收到过：漏收的之后照常由补存档补进来。实现端不支持这个动作、没取到（账号没登录、连接断了、超时，带适配器的原话）、返回格式认不出时分别报错。已撤回的没有通用的字段标，实现端还列着的照给，看不出撤回了。
- **扩展方法按实例取**：撤回自己发的消息（`onebot_recall_self`）按目标会话找到发出消息的实例；处理好友申请、加群申请与入群邀请按当前会话记下的（或 `self_id` 写明的）账号找到收到申请的实例，经它的扩展方法 `handleFriendRequest`、`handleGroupRequest` 处理（缺了报这个实例不支持处理申请），申请通知注入在收到它的账号的会话里，在那里调用即落到对的实例。`onebot_list_self_mutes` 汇总所有实例记下的自身禁言。
- **列表翻页**：`onebot_get_group_member_list`、`onebot_get_group_list`、`onebot_get_friend_list` 与 `onebot_list_self_mutes` 按 `limit`（缺省 30，至多 200）与 `offset` 分页。一页放不进单条工具结果的上限（调用上下文的 `resultMaxTokens`，由模型窗口算出）时少给几条，至少一条；后面还有时结果带 `next_offset`，是下一页的 `offset`。
- **按需取回附件**适用于历史里只有占位或网址、没有 `attachments:/` 地址，或网址已过期的消息，以及到达时不下载的 QQ 闪传（见 [plugin-adapter-onebot](./plugin-adapter-onebot.md#qq-闪传)）。`onebot_download_attachment` 只查一次消息，把判过的原始消息交给适配器的 `fetchMessageAttachment`。`onebot_download_group_file` 用 `fetchGroupFile` 取列表里的群文件。两者都按账号找实例，缺少扩展时报错。适配器经网络服务下载，单文件上限为 `attachmentCache.fetchMaxBytes`（默认 100 MiB），与到达时的自动保存上限分开。两个工具都声明可转后台：下载不另设时限，等多久由[工具执行器](./plugin-tools.md#转后台与后台任务)的让出时限管，停只认这次调用的中止信号与适配器停用（见 [plugin-adapter-onebot](./plugin-adapter-onebot.md#按需取回附件)）。模型在同一步里取几个的，取完一个再取下一个，再列、再读会话附件的等它们取完；要同时取的各带 `runInBackground`。取回后可用 `read_uploaded_file` 读文档、`analyze_image` 看图，或用 `file_take` 取进本机目录。
- **群请求认申请类型**：`onebot_approve_join_request` 只处理加群申请，`onebot_handle_group_invite` 只处理入群邀请，账号与类型一起交给适配器，对不上或没有这条申请时报错（可能已处理）。调用在查询期间中止或连接换号时，适配器不发审批动作。适配器没收到过申请事件的（如机器人离线时提交的、适配器重启之前收到的），按群号、申请人与类型在实现端待处理的列表里找，`onebot_get_group_join_requests` 列出的照样处理得了（见 [plugin-adapter-onebot](./plugin-adapter-onebot.md) 的请求事件一节）。平铺的待处理列表不分类型，没写入群者（`target_uin`）的条目分不出是加群申请还是入群邀请，不按这一类处理，对得上的只有这种条目时报返回格式认不出。工具只收申请人与群号，不收申请的标识，用的标识只取适配器记下的与实现端列出的。
- **换动作名只看不支持**：戳一戳的动作名各实现端不同，只在实现端回不支持该动作时才改用另一个动作名（群里 `group_poke` 之后 `send_group_poke`，私聊 `friend_poke` 之后 `send_poke`）；超时、没权限等别的错误原样报出，不换个动作再戳一次。
- **图像识别联动**：没展开过、按 id 当场获取的转发，`onebot_get_forward_msg` 会把转发消息中的图片交给 `media` 服务的 `describeImage`（带选中会话、后台识别选项和调用的中止信号。`get_image` 给的地址原样交过去，由 media 读出来按文件头认），识别结果以 `[图片: 描述]` 的形式嵌入返回文本；文字、昵称、分享标题、闪传卡片与图片描述的写法、转义同[适配器展开的原文](./plugin-adapter-onebot.md)；缓存命中时工具读取选中会话的附件引用与描述。`limit` 按顶层节点计数，工具截取部分节点时保留节点内的嵌套内容，省去整篇摘要，展开时截断过的在头一行注明「已截断（嵌套超深、节点超限）」中的对应项。
- **转发里的图从哪读**：图片段里写的只有网址与 base64 的 data URL 直接交给识图；别的（文件名、本机路径、像存储地址的串）只当 `get_image` 的 `file` 参数，读的是实现端交回的地址，换不出地址的不识别、写 `[图片]`。
- **可选的开关都写明**：调可选开关的动作时写明取值，不靠实现端的缺省（各实现端的缺省不同）：贴表情带 `set`（工具没写时为 `true`）；发公告带 `pinned`、`confirm_required`（工具没写时都为 0）与固定的 `type: 1`（普通公告）、`tip_window_type: 1`（不弹窗）、`is_show_edit_card: 0`（不引导改群名片）；查加群申请带 `group_id`、`only_pending: true` 与 `count: 100`。设精华、取消精华只按 message_id，不预检权限，同 `onebot_delete_msg`。
- **合并转发的节点**：照 NapCat 的写法发 `node` 段。每条写 `content`（作一个文字段发出，不当 CQ 码解析，写进去的 `[CQ:…]` 原样显示）或嵌套的 `messages`（这一条是一个合并转发，写法同外层，可多层），二选一。每一条的发送人都是机器人自己：`user_id` 用机器人账号、`nickname` 用该账号任一连接已取得的昵称（都没取到时写账号），不能指定成别人（0 级工具，指定别人就能以别人的名义与头像伪造聊天记录）。没有节点、任一节点两样都写或都没写、文字为空时，工具报错，整条不发。空字符串也算写了 `content`。转别人发过的话用 `onebot_forward_single_msg`。结果里带实现端给的 `message_id`。
- **原样转发**：调实现端的 `forward_group_single_msg`（`message_id`、`group_id`）或 `forward_friend_single_msg`（`message_id`、`user_id`），同在 QQ 里点「转发」：内容由实现端照原消息转，工具不经手，不能借它改写别人的话。聊天记录里的发送人、图片与条数照原来的；单独一条转出去，发送人是机器人自己。给 `message_id` 的先取一次消息，看它在哪个会话；给 `forward_id` 的由适配器按收件记录换成带着它的那条消息（同一份收到过几次时是最后一次的），没收到过的判不出、拒绝，嵌在别的聊天记录里的没有自己的消息、报错说明。实现端不支持、转不了时报它的原话，不改成抄文字重发。结果带实现端给的新消息 id（NapCat 不给，这样的撤不了）。实现端回的私聊消息里没有对方是谁，她自己在私聊里发的那些判不出在哪个会话，转不了，要重新发一次。
- **两种回包形状都认**：`onebot_get_group_shut_list` 认 QQ 的成员对象（`uin`、`nick`、`cardName`、`shutUpTime`）与 `{ user_id, nickname, shut_up_time }`，名字取群名片、没有时取昵称，只列禁言没到期的；`onebot_get_group_join_requests` 认 `{ join_requests, invited_requests }`（只读 `join_requests`）与平铺的数组，只列这个群里没处理的（`checked` 不为 `true`），申请人取 `requester_uin`、没有时取 `invitor_uin`。平铺的数组靠入群者（`target_uin`）认出加群申请，入群者不是申请人的不列。工具先核对申请人，再按群号和处理状态筛选。回包不是对象的列表、缺账号或申请人、到期时刻不是有限数字、平铺的条目缺入群者时，工具报返回格式认不出；精华与公告列表不是对象的列表时同样报错。
- **权限预检**：禁言、全员禁言、踢人、设置群名片、改群名、设置专属头衔、设管理员、发公告、删公告这些工具会先调用 `assertAdminPermission`，检查机器人在目标群的角色（专属头衔与设管理员要求群主，禁言与踢人还会比较目标成员的角色），不满足时报错，执行层按失败记；取不到机器人自身成员信息或其中没有角色时跳过检查（真不够权限时实现端的返回码会报出来），查不到目标成员时报错带适配器的原话，实现端回成功却没给成员信息或没给角色时同样报错（写明没给的是哪样），不当成普通成员。禁言或解禁后，工具回查成员信息，按到期时刻核实结果。到期时刻不晚于发出禁言动作的时刻时，工具报告禁言未生效。否则工具按动作发出时刻加请求时长算出预期到期时刻，两者相差不超过 60 秒就算生效，即使回查时禁言已经结束。偏差超过 60 秒时，工具报告剩余秒数和时长不符。回查失败、缺少到期时刻或时刻解析不出时，工具只确认指令已发送，写明无法验证是否生效。
- **停下之后不再发出变更**：调用被停下（这一轮被停下，或本插件停用、重启撤回了工具）之后不再发出变更动作。权限预检之后、戳一戳换动作名之前，都先看这次调用的中止信号，停下了就不发，调用以中止原因结束；已经发出的照旧等回执（结果未知，不能当成没发生）。`onebot_recall_self` 开始撤之前停下的以中止原因结束；撤完一条看一次，停下了就不再撤下一条，撤过的照实交回：结果照常列出撤了哪几条、哪几条失败，并写明剩下几条因调用被停下没撤（一条也没撤成时照旧报撤回失败，同样写明）。查询类动作没有中止，停下之后照旧等回执。
