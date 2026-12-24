# api-session-protocol — 会话协议契约（实验性）

**包名**：`@aalis/api-session-protocol`  
**源码**：`packages/api-session-protocol/src/index.ts`  
**实现**：`@aalis/plugin-session-server`

## 概述

owner 的客户端（WebUI 与终端客户端）与守护进程之间的线上格式。本包定义 JSON-RPC 2.0 帧、握手与错误码，会话列表与增量、订阅与条目、回合控制、改动、后台任务、在场与审批的参数与结果，全部写成 zod 4 的 schema，类型由 schema 推导；另有服务描述符 `sessionProtocol`（服务名 `session-protocol`）。不含实现。

- **服务端**按 `sessionMethods` 校验收到的每一帧，自己发出的帧由推导出的类型约束。
- **客户端**（含第三方前端）照着这些 schema 实现，可以直接用它们解析服务端的帧。
- **传输层**（WebUI 的 WebSocket 等）负责认证，把连接接到 `sessionProtocol.connect`。WebUI 的端点是 `/session`，连接方式与关闭码见 [plugin-webui-server](../plugins/plugin-webui-server.md#session-会话协议)。

与 [api-platform](../services/platform.md) 的分工：平台契约管 Aalis 接入外部聊天平台（连接、账号、按会话发消息），每个 IM 适配器一个实例；会话协议管 owner 自己的客户端怎么看到和操作会话，IM 房间经平台契约产生会话，owner 经会话协议看到同一批会话。

**版本**：`SESSION_PROTOCOL_VERSION` 现为 `0.6.0`，标 experimental。协议号只跟协议自己的变化走，不跟包版本：没到 1.0 写成 0.x 三段，不兼容的修改升第二位，只做加法升第三位，握手比前两段；1.0 以后不兼容的修改升第一位，握手比第一段。对象 schema 不拒多余的键，旧客户端读到新加的字段照常解析。0.20 发布的那一代报两段的 `1.0`。

## 帧

| 帧 | schema | 说明 |
|---|---|---|
| 请求 | `RequestFrameSchema` | `{ jsonrpc: '2.0', id, method, params? }`，`params` 是对象，没有参数的方法传 `{}` 或不传 |
| 结果 | `ResultFrameSchema` | `{ jsonrpc: '2.0', id, result }`，`result` 是对象 |
| 错误 | `ErrorFrameSchema` | `{ jsonrpc: '2.0', id, error: { code, message, data? } }`；认不出请求 id 时 `id` 为 `null` |
| 通知 | `NotificationFrameSchema` | 服务端推送，`{ jsonrpc: '2.0', method, params }`，不带 id，客户端不回 |

错误的数值码见 `RPC_ERROR_CODES`：

| 键 | 码 | 用在 |
|---|---|---|
| `parseError` | -32700 | 帧不是 JSON |
| `invalidRequest` | -32600 | 不是 JSON-RPC 2.0 请求（缺 id、jsonrpc 不对、params 不是对象）；握手之前调别的方法；重复握手 |
| `methodNotFound` | -32601 | 没有这个方法 |
| `invalidParams` | -32602 | 参数不合 schema |
| `internalError` | -32603 | 服务端处理出错（如落盘失败） |
| `applicationError` | -32000 | 业务错误，原因看 `error.data.code` |

业务错误码 `error.data.code`：`not-found`（会话、审批等对象不存在）、`forbidden`（这条连接的身份不能做这件事，如应答人不能批这一张审批）、`conflict`、`approval-settled`（审批已经结算）、`hash-mismatch`（应答带的内容哈希对不上）、`expected-turn-mismatch`（`turn/abort` 带的回合 id 不是正在跑的那一轮）、`unsupported`（协议版本不兼容，或所需的服务不在）。

## 握手

客户端连上后先发 `initialize { protocolVersion, client: { name, version } }`，服务端回：

```ts
{
  protocolVersion: string;            // 服务端的协议版本
  experimental: true;
  server: { name: string };
  identity: { platform: string; userId: string };  // 传输层认证出的身份
  surface: string;                    // 这条连接所在审批面的登记名（如 webui）
  features: { send: boolean; rewind: boolean; compress: boolean; settings: boolean; workspaces: boolean; changes: boolean };  // 功能位
}
```

比的部分不同时回 `unsupported`，错误信息写明两边的版本，随即断开；只差第三段照常握手。`protocolVersion` 收两段或三段的写法，0.20 的客户端报的 `1.0` 照样得到这条拒绝，不按参数不合处理。握手之前的其它请求回 `invalidRequest`。

**文字与语言**：读者是 owner 自己。帧里给人看的字段在服务端是字符串或文字对象，发出前按全局层的语言（[api-i18n](./api-i18n.md) 的读者 `{ host: true }`）渲染成字符串，时间按服务进程的时区；每条连接的读者相同，全局层的语言改了之后发出的帧按新的语言。原样数据不渲染：`tool-call` 的 `args`、`output` 与 `result`，任何位置的 `facts`（审批、宿主通知与 `user-message` 随附转发的），设置行的 `value`、`effective` 与 `actual.value`（`actual.label` 照常渲染），`session/config/overrides` 各处的 `value`，与字段的 `default`。读线上形状按 schema-i18n 的 `Localized<…>`。

**功能位**：发送、回滚、压缩、设置、登记工作区、改动六项，分别看对话服务（agent）、检查点服务、压缩服务（api-memory 的 `compression`）、会话设置服务（api-session-settings）、触及服务（[api-reach](./api-reach.md)，登记工作区要它判目录）、检查点服务在不在，界面据此决定输入框能不能用、回滚与压缩的入口、会话设置的各处、「新建工作区」与「改动」出不出现。这几个服务上线或下线、功能位变了时，服务端给每条连接推 `features/changed { features }`。计划、审批、用量不在功能位里，按数据出现：有计划条目才有计划，有用量条目才有用量。

## 会话与列表

| 方法或通知 | 参数 | 结果 |
|---|---|---|
| `sessions/list` | `{ section?, parentId?, instance?, platform?, archived?, background?, query?, from?, to?, cursor?, limit? }` | `{ sessions: SessionSummary[], nextCursor?, groups: RoomGroup[], workspaces: WorkspaceGroup[], dates?: DateGroup[], archivedGroups?: RoomGroup[] }` |
| `sessions/watch` | `{}` | `{}`；之后推 `sessions/changed` |
| `sessions/changed`（通知） | `{ upserts: SessionSummary[], removes: string[], groups: RoomGroup[], workspaces: WorkspaceGroup[] }` | — |
| `session/create` | `{ name?, parentId?, workspace? }` | `{ session: SessionSummary }`；带 `parentId` 时会话设置服务不在回 `unsupported`、不建；`workspace` 见下文「工作区」 |
| `session/rename` | `{ sessionId, title }` | `{}` |
| `session/archive` | `{ sessionId }` | `{}`，连同子会话 |
| `session/unarchive` | `{ sessionId }` | `{}`，连同子会话，已归档的统一恢复为 `completed`，包括最后一轮出错的会话。没归档的不动 |
| `session/delete` | `{ sessionId }` | `{}`，连同子会话，并清空它们的消息历史与长期记忆。清理有一处没完成就回 `internalError`，此时会话已经删除。若缺少贡献点服务而无法开始删除，同样回 `internalError`，会话仍在 |
| `session/batch` | `{ op: 'archive' \| 'delete', ids }` | `{ failed: Array<{ sessionId, message }> }` |
| `sessions/holdings` | `{ sessionIds }`（至少一个）或 `{ workspace }`（场所键） | `{ children, items: Array<{ label, count }> }`，见下文「删之前列出会一起停掉的」 |
| `workspace/add` | `{ path }` | `{ workspace: WorkspaceGroup }`，见下文「工作区」 |
| `workspace/remove` | `{ key }` | `{}`，见下文「工作区」 |
| `dirs/list` | `{ path? }` | `{ path, parent?, dirs: string[] }`，见下文「工作区」 |
| `workspace/dirs/add` | `{ key, path }` | `{}`，见下文「工作区的目录」 |
| `workspace/dirs/remove` | `{ key, path }` | `{}`，见下文「工作区的目录」 |
| `session/config/get` | `{ sessionId }` | `{ items: SettingRow[], platform? }`，见下文「会话设置」 |
| `session/config/update` | `{ sessionId, plugin, key, value }` | 同 `session/config/get`，另带 `unsaved?` |
| `session/config/layers` | `{}` | `{ layers: SettingLayerInfo[], order: Array<{ name, label }> }` |
| `session/config/layer/get` | `{ layer, newSession? }` | `{ items: SettingRow[], platform? }`；`newSession` 见下文「会话设置」 |
| `session/config/layer/update` | `{ layer, plugin, key, value }` | 同 `session/config/layer/get`，另带 `unsaved?` |
| `session/config/overrides` | `{ plugin }` | `{ items: Array<{ key, entries: Array<{ target, value }> }> }` |
| `session/config/changed`（通知） | `{}` | — |
| `session/markSeen` | `{ sessionId }` | `{}` |
| `features/changed`（通知） | `{ features }` | —，见「握手」的功能位 |

**删之前列出会一起停掉的**：`sessions/holdings` 只读，给删除与取消登记工作区的确认框用。给会话的，各连同下面各级子会话（开始前就不存在的跳过）；给工作区的，是记在它下面的全部会话树（与 `workspace/remove` 删的是同一批）。`children` 是给的会话（给工作区时为它下面的根会话）之外、会一起删掉的子会话个数（非负整数）；`items` 是会话名下在跑或排好要跑的各类（如在跑的回合、后台任务、定时任务），按会话管理的 `session:holdings` 登记数（见 [api-session-manager](./api-session-manager.md) 的「会话名下的事」），只列个数大于 0 的，`label` 是这一类的称呼（文字）、`count` 是正整数；一类数的时候出错只少它那一行。没有这个工作区回 `not-found`，登记处（贡献点服务）不在回 `unsupported`。

### 摘要

```ts
interface SessionSummary {
  id: string;
  title: string;              // 标题，没有时是会话名
  parentId?: string;
  childCount: number;
  kind: 'owner' | 'room' | 'task';  // 会话种类（api-session-manager 的 sessionKind）：task 子会话，room IM 房间（含 owner 自己的私聊），owner 其余
  section: 'owner' | 'rooms'; // 子会话归在根会话的区里
  platform?: string;          // 根会话的出生平台；owner 在 WebUI、终端的会话等没有
  instance?: string;          // 房间：接管它的适配器实例（插件实例 id）
  account?: string;           // 房间：根会话聊天窗口记下的机器人账号（originChat.selfId）
  chat?: { type: string; multiParty: boolean };  // 根会话的聊天窗口：平台类型名（平台自定，界面原样显示）与多方标记；IM 的群与私聊才有
  place?: { key: string; kind: 'window' | 'workspace'; name: string };  // 根会话的场所：场所键、类别与显示名；根会话是空记录时没有
  createdAt: number;
  updatedAt: number;          // 最后活动：会话档案最近一次变化
  lastReplyAt?: number;       // 她最近一次开口（回合结局为 replied）
  running: boolean;           // 有回合在跑
  error: boolean;             // 最近一轮出错
  interrupted: boolean;       // 最近一轮被打断、那之后没清过消息历史、现在没在跑：可以 turn/resume 接着做
  unread: boolean;            // 只用于「我的」区，房间恒为 false
  archived: boolean;
  background: number;         // 在跑的后台工作数，见下文
  tokens?: { input: number; output: number };  // 本会话与各级子会话的模型调用累计的 token
  lastTurn?: { outcome: 'replied' | 'silent' | 'aborted' | 'interrupted' | 'error'; endedAt: number };  // 最近结束的一轮
  reason?: string;            // 出错或被打断时最近一轮的一句原因
  ancestors?: Array<{ id: string; title: string }>;  // 子会话才有：各级父会话，根在前
}

interface RoomGroup {
  platform: string;
  instance?: string;          // 还没记下实例的房间按平台成一组，没有 instance
  label: string;              // 组名：实例的显示名（插件显示名，非默认实例另带实例名）；没有实例的组是平台名
  rooms: number;
  accounts: number;           // 组里房间涉及的机器人账号数，多于 1 时界面在行内标出账号
}

type DateGroup =                // 已归档的会话按最后一次对话的日子分的一组，见下文「已归档」
  | { span: 'today'; from: number }
  | { span: 'yesterday' | 'last7' | 'last30'; from: number; to: number }
  | { span: 'month'; month: number; from: number; to: number }      // 今年再早的一个月，month 是 1–12
  | { span: 'year'; year: number; from: number; to: number; months: Array<{ month: number; from: number; to: number }> };

interface WorkspaceGroup {
  key: string;                // 场所键：摘要 place.key 与它相同的根会话在这一组；没有场所的根会话算默认工作区
  name: string;
  root?: string;              // 项目工作区登记的目录（真实路径）；默认工作区没有
  sessions: number;           // 根会话记在它下面的会话树里的会话数，含各级子会话与已归档的：取消登记会删掉这么多
  dirs?: { home: string; extra: string[] };  // 这个工作区的目录：主目录与附加目录（真实路径，这个工作区里的会话共用）；触及服务不在时没有
}
```

- **`chat` 与 `place`**：子会话取根会话的。场所的类别 `window` 是 IM 的群与私聊（owner 自己的私聊也一样），`workspace` 是本机的工作区（默认工作区、项目工作区）（见 [api-session-manager](./api-session-manager.md) 的场所）。显示名：窗口取群名或对方昵称，默认工作区为「默认工作区」，项目工作区默认取文件夹名；窗口还没有场所记录时是场所键。按层读写场所时层为 `{ scope: 'place', key }`。根会话是按 ID 兜底建档的空记录（api-session-manager 的 `isUnfiled`）时没有 `place`：这类会话没有场所层，界面的「改到」不给场所。

### 列表的规则

- **分区**：「我的」（`owner`）是 owner 自己的会话，房间（`rooms`）是 IM 群与私聊（根会话的种类为 `room`）。不给 `section` 时两区都列，「我的」在前。
- **排序**：「我的」区按出错、被打断、完成未读、运行中依次靠前（有未结审批的不因此靠前），其余按最后活动从新到旧；房间按最后活动从新到旧，靠分组里的状态露出，不显示未读。已归档的列表另按最后一次对话排，见下文「已归档」。
- **子会话**：不给 `parentId` 时只列根会话；给了就列它的直接子会话，按最后活动从新到旧，`section` 不起作用。父会话不存在回 `not-found`。
- **归档**：缺省不含已归档的会话；`archived: true` 只列已归档的（界面的「已归档」区），归档的子会话同样按它取。她在已归档的会话里跑一轮不会让它回到列表，只有 `session/unarchive` 才回来。
- **一组房间**：`instance` 只列这个适配器实例接管的房间，`platform` 只列这个平台还没记下实例的房间（`groups` 里没有 `instance` 的那一组），两者不同时给（同时给回 `invalidParams`）。房间表据此翻页取全一组，筛选与排序在客户端做。
- **分组**：`groups` 是没归档的房间的分组，不受分区、搜索与分页影响；已归档的房间的分组见下文「已归档」。组按平台排，同平台里有实例的在前（按实例 id），没记下实例的那组在后。组名 `label` 由服务端给出，客户端不按平台名或实例 id 查表。
- **后台**：`background: true` 只列 `background` 大于 0 的会话，已归档的与没归档的都列，运行状况的「正在运行」据此取；不与 `archived` 同时给（同时给回 `invalidParams`），只取 `true`。
- **工作区**：`workspaces` 是工作区的各组，默认工作区在前，其后按登记先后，同样不受分区、搜索与分页影响。
- **搜索**：`query` 按名称、标题、id 匹配，不分大小写，没取名的会话的默认名不参与匹配；也认「平台:目标」，按会话记下的出生平台与聊天窗口的目标（群号或对端账号）判，例如 `onebot:20001` 命中 QQ 群 20001 的会话。
- **时间范围**：`from`、`to` 按最后一次对话的时刻筛（最后一轮结束的时刻，即摘要的 `lastTurn.endedAt`，没对话过的按 `createdAt`），`from` 含、`to` 不含，任何列表都能带。
- **分页**：`limit` 缺省 50、最大 200；`cursor` 取上一页的 `nextCursor`，没有下一页时不给，客户端原样带回、不解读。游标记的是上一页最后一条在排序里的位置，这一页从它之后取：两页之间别的会话增删或换位，没变动过的会话不漏也不重复，变动过的由 `sessions/changed` 给出。坏的 `cursor` 回 `invalidParams`。

### 已归档

- **排序**：`archived: true` 的列表按最后一次对话从新到旧，不分区、不看状态；归档与改名刷新的最后活动不影响它。
- **日期组**：不给 `parentId`、`archived: true` 时结果另带 `dates`：已归档的根会话按最后一次对话的日子分的组，日子按服务进程的时区，只列有会话的组，新的在前，同样不受分区、搜索、时间范围与分页影响。最后一次对话落在 `[from, to)` 的会话在这一组，`today` 没有 `to`（之后的都算今天）。近 30 天之内依次是 `today`（今天）、`yesterday`（昨天）、`last7`（近 7 天里再早的）、`last30`（近 30 天里再早的）；更早的按月：今年的一个月一组（`month`），往年的一年一组（`year`，`months` 是这一年里有会话的各月，新的在前），年与月都截到近 30 天的起点。服务端把会话表过一遍、每条读一个时刻得出，不查库。客户端拿一组的 `from`、`to` 按时间范围取这一组的会话；`dates` 不随推送下发，客户端收到 `sessions/changed` 后重取。
- **房间的分组**：不给 `parentId`、`archived: true` 时结果另带 `archivedGroups`：已归档的房间的分组，分法、排法与组名同 `groups`，`rooms` 与 `accounts` 数的是已归档的房间，同样不受分区、搜索、时间范围与分页影响。一个实例接管的房间全部归档时 `groups` 里没有它那一组，已归档的房间按 `archivedGroups` 找组名。不随推送下发。

### 按会话树算的字段

- **`background`**：本会话在跑的后台任务数（见下文「后台任务」），加各级子会话里有回合在跑、或有后台任务在跑的会话数（一个子会话算一个）。本会话自己的回合不算，那是 `running`。界面的「后台 N」取它。
- **`tokens`**：本会话与各级子会话的模型调用累计的输入与输出 token（api-session-manager 的 `SessionInfo.tokens` 按子树相加），对话、摘要、识图、转写的调用都在里面；都还没有记账时没有。
- **`lastTurn`、`reason`**：最近结束的一轮的结局与结束时间（被拦下、没有结局的一轮记为 silent，上一轮被停下、被打断的不改，仍是那一轮的）；`error` 或 `interrupted` 为真时 `reason` 是那一轮的一句原因（agent 给的），没给原因的没有。子会话与根会话一样收口：出错为 error，其余为 completed，被停下的从 `lastTurn.outcome` 为 aborted、被打断的从它为 interrupted 看出。
- **`ancestors`**：子会话的各级父会话的 id 与标题，根会话在前；界面的路径「父会话 › 本会话」据此逐层退回。

### 增量

`sessions/watch` 之后，会话建档、改动、完成、删除，回合开始与结束，已读变化，后台任务的开始、结束与删除，以及 token 记账，都推一条 `sessions/changed`：变了的会话连同它的各级父会话给完整摘要（父会话的 `background`、`tokens` 按子树算），删掉的给 id，另附最新的房间分组与工作区的各组。工作区登记与取消登记同样推一条，触及服务上线或下线时也推一条（见下文「工作区的目录」）。建、删子会话时父会话的子会话数变了，父会话也在 `upserts` 里。推送不去重，客户端按 id 用最新一条覆盖。连接关闭即停止推送。

### 工作区

- **建在工作区里**：`session/create` 带 `workspace`（工作区的场所键）时，根会话建在这个工作区里，不给即默认工作区；没有这个工作区回 `not-found`。子会话随根会话，`workspace` 不与 `parentId` 同时给（同时给回 `invalidParams`）。
- **登记**：`workspace/add` 的 `path` 是人给的写法（绝对路径，或 `~` 开头），经触及服务的 `checkDir` 判目录（不看会话）：不能用的回 `invalidParams`，消息就是它给的原因；这个目录的工作区正在取消登记时同样回 `invalidParams`。同一个真实路径已登记的回已有的那一组。触及服务不在时回 `unsupported`，功能位 `workspaces` 为假。
- **取消登记**：`workspace/remove` 删掉根会话记在它下面的全部会话树（含已归档的，停下在跑的回合），再删工作区记录；文件夹里的文件不动。收到 `internalError` 时工作区可能还在。有会话要删却缺少贡献点服务时，服务保留工作区，一个会话都不删。删除开始后清理出错，服务仍取消登记。请以随后推送的 `sessions/changed` 中的 `workspaces` 为准。默认工作区回 `invalidParams`，没有这个工作区回 `not-found`。删要等：做完之前 `workspaces` 里照样列着它，会话数随删除递减；这期间在它里面建会话、再取消登记它，都回 `not-found`。
- **推送**：新登记与取消登记做完之后推一条 `sessions/changed`（带最新的各组）与一条 `session/config/changed`（层的列表变了）；取消登记删掉的会话不在这一条里，它们在删除途中各自推一条、进 `removes`。
- **本机文件夹**：`dirs/list` 列一个本机文件夹下的子文件夹，给界面逐层选目录。不给 `path` 时是操作系统用户的主目录；`path` 须是绝对路径。回的 `path` 是真实路径，`parent` 是上一级（根目录没有），`dirs` 只有子文件夹的名字（不跟符号链接、不列点开头的与名字里带换行的），按名字排。相对路径、不存在、不是文件夹、读不了回 `invalidParams`。
- **读者**：工作区登记的目录、工作区的主目录与附加目录、列出的文件夹是本机的绝对路径，只发给这条连接的读者（owner 的客户端），不进模型的上下文。`dirs/list` 不按读写都要批的路径筛；登记时的目录校验照常把受保护的目录挡在外面。

### 工作区的目录

- **各组**：工作区的一组带 `dirs`：`home` 是主目录，即这个工作区的文件夹（默认工作区是默认工作区目录，项目工作区是登记的目录，与 `root` 是同一个路径；取触及服务的 `homeOf`，见 [api-reach](./api-reach.md#服务)），`extra` 是这个工作区的附加目录（真实路径，没有时是空列表），这个工作区里的会话共用。默认工作区那一组同样带。触及服务不在时都不带。
- **增删**：`workspace/dirs/add` 的 `key` 是工作区的场所键，`path` 是人给的写法（绝对路径，或 `~` 开头），交给触及服务的 `addDir`：判了就记到这个工作区上（判法见 [api-reach](./api-reach.md#目录的判法)），不能用的回 `invalidParams`，消息就是它给的原因。`workspace/dirs/remove` 交给触及服务的 `removeDir`（怎么认同一个目录见 api-reach），没有对得上的回 `invalidParams`。判、写、比都在触及服务那里，与指令 `/dir add`、`/dir rm` 同一份。触及服务不在时两个都回 `unsupported`；键不是登记着的工作区（含聊天窗口的键），或它正在取消登记、等判目录的期间被取消登记，回 `not-found`。
- **推送**：改了之后（经这两个方法，或经指令），服务端经 `sessions/changed` 推出最新的各组，没有会话的工作区也一样。触及服务上线或下线时各组多出或少掉 `dirs`，客户端收到 `features/changed` 不必重取列表：服务端给 watch 的连接把各组重推一遍。

### 完成未读

「我的」区的会话在她最近一次开口晚于 owner 上次 `session/markSeen` 的时刻时为完成未读。已读时刻由服务端记下并持久化，换连接、换设备都一致；客户端在 owner 看过会话（打开、看到新回复）时调 `markSeen`。

### 会话设置

会话设置是各插件配置里写了 `session` 的字段（[api-session-settings](./api-session-settings.md)），协议与客户端都不认识具体的项：一行的身份是 `(plugin, key)`，带去掉函数成员的字段声明，客户端按字段渲染。会话设置服务不在时这些方法回 `unsupported`，功能位 `settings` 为假。

```ts
interface SettingRow {
  plugin: string;                  // 声明它的插件实例 id，「高级」里按它分组
  key: string;                     // 字段名
  field: WireSchemaField & { session: SessionFieldSpec };  // 字段声明原样（含 session、default），去掉函数成员
  prominence: 'composer' | 'common' | 'advanced';           // 生效的显眼程度
  value?: unknown;                 // 这一处自己写的原样值：会话的行里是本会话这一层，层的行里是这一层；全局层不合法的值也照样给出
  effective?: unknown;             // 解析到这一处为止的生效值（校验过）；哪一层都没有、字段又没有默认值时没有
  source?: 'default' | 'global' | 'platform' | 'platformType' | 'place' | 'session';  // 生效值出自哪一层
  actual?: { value: unknown; label?: string };  // 没有生效值时，声明字段的插件给出的此刻实际在用的值
}

type SettingLayer =
  | { scope: 'global' }                                     // 全局（插件配置）
  | { scope: 'platform'; platform: string }                 // 平台档：按平台名，不区分适配器实例
  | { scope: 'platformType'; platform: string; type: string }  // 平台类型档：这个平台这种类型的聊天窗口
  | { scope: 'place'; key: string };                        // 场所：键取自会话摘要的 place

interface SettingLayerInfo {
  layer: SettingLayer;
  label?: string;      // 平台类型档：适配器声明的类型显示名；场所：场所的称呼（不带平台）
  platform?: string;   // 窗口场所：平台与类型名
  type?: string;
}
```

- **层表：** `session/config/layers` 回包的 `order` 是全部层的名字与称呼，按先后（后面的压过前面的）：全局（插件配置）`global`、平台档 `platform`、平台类型档 `platformType`、场所 `place`、本会话 `session`。层表定义在 api-session-settings 的 `SESSION_LAYERS`，客户端的来源文字、先后说明与选层的称呼都按回包里的这一份，不另存。
- **可以设的各层：** `layers` 按层表的先后：全局；各平台档（已装适配器的平台加上配置里写过的平台，卸了适配器后还能清掉）；各平台类型档（适配器声明的类型加上配置里写过的，没声明类型的平台不单列；声明了显示名的带 `label`）；全部场所（工作区在前，先后同列表里的 `workspaces`：默认工作区最前，其后按登记先后）。场所的 `label` 不带平台：取了名的工作区写「工作区「名字」」，默认工作区写「默认工作区」，窗口写类型的显示名（没声明时写类型名）与窗口名；窗口另带 `platform`、`type`，界面在层的列表里据此补上平台。
- **哪些行：** 会话的行只列适用于它的项（字段的 `appliesTo`，不写即全部），只能设到场所为止的项（`narrowest: 'place'`）不列；全局与平台档列全部；平台类型档只列适用于房间或子会话的项；场所按它的类别列：窗口列适用于房间的项，工作区列适用于 owner 的会话的项。声明它的插件没装或没启用时不列，值保留。
- **排序：** `composer`、`common` 在前，`advanced` 在后；同一显眼程度按声明的 `order`，没给的排在后面。`composer` 也放进输入框旁的快捷切换，同一组最多三项，多出的已退到 `common`。
- **可选项：** 字段的 `dynamicOptions` 是来源名，客户端经 webui-server 的 `/api/models/:service` 取（插件经贡献点 `webui:options` 交的来源、`toolGroups` 与 `llm-thinking` 由宿主回答，其余合并那个服务各提供者的 `listModels()`，见 [api-webui](./api-webui.md#可选项与模型)）；`llm-ref` 字段按模型列表渲染。声明了 `dependsOn` 的行取可选项时把依赖的那一行的生效值放在 `dependency` 查询参数里（那一行没设时传它的 `actual`；模型写成条目 id `<提供者实例 id>/<模型 id>`），那一行变了就重取。
- **生效值：** 哪一层都没设时依次写字段的默认值、`actual`（如「跟随服务偏好（此刻：<模型名>）」）、`unset`。按层读写的各行带解析到这一层为止的生效值与来源：窗口场所在全局、平台档、平台类型档之上，工作区场所只在全局之上，平台类型档在全局、平台档之上，平台档只在全局之上。
- **取哪几层：** 子会话按根会话取。平台档：有出生平台的按出生平台；其余按入口平台，按根会话取接管它的 id 的平台适配器，没有时取这条连接的平台；`session/config/get` 的回包另带 `platform`，就是这次取平台档用的平台，界面的来源文字照它写。平台类型档按聊天窗口的类型名，没有聊天窗口的不取。场所按会话的场所；空记录与不在会话表里的会话没有场所层。
- **新会话的行：** `session/config/layer/get` 带 `newSession: true` 时，`layer` 只能是场所（其余层回 `invalidParams`），给的是这条连接在这个工作区新建的会话（`session/create` 带上这个 `workspace` 建出的）此刻会有的各行：只列适用于它的项，没有本会话这一层的值，生效值与来源按它建好之后会走的链解析（全局、入口平台档、工作区场所），回包另带 `platform`。入口平台是这条连接身份的平台（这条连接建出的会话没有平台适配器认领时，取平台档也按它）。场所键不是登记着的工作区（含聊天窗口的场所）回 `not-found`。界面在会话建好之前据此显示新会话页的设置。
- **写：** `value` 给值即写入这一处，`null` 删掉这一处（全局层是恢复默认，其余层是恢复继承）。没有这一项、不合字段的值、不适用于这个会话或这一层的项、写进本会话的只能设到场所为止的项、不合法的层与没有记录的场所键回 `invalidParams`，什么都不改；`null` 不看适用范围。全局、平台档与平台类型档写进宿主的配置文档（写了 `preference` 的字段是声明它的插件的本插件偏好），先在运行态生效再落盘；落盘失败时不撤回，回包另带 `unsaved`：与插件详情保存的回执同一句（拒写与其余写入失败两句不同）。场所写进场所记录，本会话写进会话记录。
- **`session/config/overrides`：** 一个插件实例的各项在全局之外写过的各处，按项分组：每处是一层，或某个会话的本会话层（带标题，子会话另带父会话）；子会话逐个列出。插件详情的「另有 N 处设置」用它。
- **`session/config/changed`：** 会话设置变了（场所与会话记录上的值、字段登记增减、会话增删，即 `session-settings:changed`）、工作区登记与取消登记（见上文「工作区」）或宿主配置文档变了（host-config 的 `watch`）时推给每条连接，不带参数；客户端重取打开着的会话的设置、层的列表与快捷切换。

## 订阅与条目

| 方法或通知 | 参数 | 结果 |
|---|---|---|
| `session/subscribe` | `{ sessionId, env? }` | 快照 `{ epoch, seq, session, items, approvals, streaming, before? }` |
| `session/unsubscribe` | `{ sessionId }` | `{}` |
| `session/history` | `{ sessionId, before?, limit? }` | `{ items, before? }` |
| `item/started`、`item/completed`（通知） | `{ sessionId, epoch, seq, item, insertBefore?, replace? }` | — |
| `item/delta`（通知） | `{ sessionId, epoch, seq, itemId, text }` | — |
| `session/resync`（通知） | `{ sessionId, epoch, seq }` | — |

- **快照**：订阅一律先回快照，内容是最近一页历史、在途回合已产出的条目、会话当前的计划（`plan`）、最近一次用量（`usage`）与能回滚的回合（`rewind`），以及这个会话推出、还没结的审批（`approvals`，见下文「审批」）。`streaming` 是快照里的在途条目中还在流式的（思考与她说的话）的 `itemId`：之后还有它们的增量与收尾推来，客户端据此把它们当成正在输出（订阅晚于流式开始时也一样，如刷新页面、新会话发出第一条之后才打开）。还没有用量时，服务端在快照之后请 agent 算一次，结果按推送到达。一条连接可以订阅多个会话；重复订阅同一个会话等于重新取快照。删除会话会撤销它在所有连接上的订阅。取快照期间会话被删除，即使同一 ID 又建回，服务也回 `not-found`，不返回快照，不请求用量。
- **客户端的环境**：`session/subscribe` 的 `env` 是客户端进程的环境变量（键与值都是字符串），完整给出。只收 owner 的连接给的：换掉这个会话树此前收到的那一份，本机执行命令时以它代替 owner 的登录环境；不带 `env` 的订阅不动已有的那一份。别人的连接带了也照常订上，环境不收。
- **推送与去重**：之后的推送带 `epoch`（会话服务每次启动换一个）与 `seq`。`seq` 在一个 `epoch` 内递增，同一会话的推送 `seq` 递增但不一定连续。客户端丢掉 `seq` 不大于快照的推送；`epoch` 变了就重新订阅。快照回应发出之前，这条连接收不到这个会话的推送。不按 `seq` 补发，快照本身就能从断线中恢复。
- **条目的增量与正本**：`item/started` 放入一个条目；`item/delta` 的 `text` 接在条目的流式文字后面（消息与思考的正文，`tool-call` 的输出）；`item/completed` 里的全文是唯一正本，按 `itemId` 覆盖。一次成形的条目不经 `started` 直接 `completed`；同一个条目可以再次 `completed`，例如平台的送达结果晚到。新的条目接在最后；带 `insertBefore` 的排在那个 `itemId` 的条目之前，客户端没有那一条时接在最后。`insertBefore` 只在第一次放入这个条目时起作用，已有的同一 `itemId` 原地覆盖、不挪位置。带 `replace: true` 的只换掉客户端已有的同一 `itemId`，没有就不放：落了库的消息被改写（一到就记下的那一条补完识别结果、写回图片描述）时按同一个 `itemId` 重推，在途回合里她写进了聊天记录的输出与回合条目再推时也带它，客户端没有的在还没翻出或已裁掉的更早部分里。`item/delta` 指向客户端没有的条目时丢掉。存档消息的 `itemId` 是它的时间戳（成组归并的加序号），改写之后不变。
- **历史与在途回合**：快照里的历史是已收尾回合的存档归并；取快照时还没收尾、或之后才结束或开始的回合，它落了库的消息不进这份历史，由在途条目与之后的推送给出。回合结束之后还在等平台送达结果的（房间里的回复、经工具发进房间的消息）也算没收尾。快照剔除已回滚的回合。对于留在快照里的回合，服务按同一个 `itemId` 推出迟到的送达结果。提问、通知、发出的附件与不是她回复的外发按存档写下的推送，与历史里同一条消息的 `itemId` 相同，两边重叠时按 `itemId` 合并；进了一轮的提问与通知带这一轮的 `turnId`，这一轮还没收尾时由在途条目给出；群里一到就记下的提问不带 `turnId`，记下时就单独推出，不并进回合。快照里在途条目按位置（见「先后」）并进历史，这一轮进行期间别人说的话照样排在它的条目中间。
- **先后**：只按存档的时钟定，写进了聊天记录的条目按记下的先后排。她一轮里一步的输出（思考、正文、工具卡）推出时还没写进聊天记录，排在最下面、按出现先后：这期间新出现的别的条目（如别人说的话、指令的回复、会话里的一步）推送时带 `insertBefore` 指向这一步的第一条，快照里同样排在这一步之前；存档写下她这一轮的产出（这一步带调用的那条回复、回复或回合记录）时这一步就落在那里。她发出工具调用时就写下带调用的那条回复，所以工具卡在调用处落定，工具执行当中出现的条目（如经工具发出的附件）排在它之后，结果到了在卡上原地补上。不是她回复的外发（指令的回复、宿主提示、插件发的附件）送达、记进聊天记录时才推出。回合条目排在这一轮的回合记录处：写下回合记录之前它在这一轮的最下面，她的输出推出时带 `insertBefore` 指向它，她没有还没写进聊天记录的输出时新出现的别的条目同样指向它，写下回合记录时它就落在那里，与历史从回合记录还原的位置相同。会话里的一步不进聊天记录，排在开始时已写下的之后，做完客户端就拿掉。实时看到的、这一轮在跑时取的快照与收尾之后的历史里同序。
- **`session/resync`**：会话的历史被改写（如 `turn/rewind` 删了这一轮的对话（`chat`、`code-and-chat`）、`/clear` 清掉了消息历史），或会话服务在回合结束时没见过这一轮开始（如中途重载），客户端重新订阅取快照。
- **`session/history`**：取更早的一页，`before` 取快照或上一页的 `before`，缺省是最新一页。`limit` 是这一页计划归并的存档消息条数（缺省 100、最大 200）；同一轮的消息即使隔着其他消息也不拆页，快照还涵盖在途回合的开头，因此实际条数可能超过 `limit`。往前找开头最多读到页尾之前 8 × (`limit` + 1) 条，开头在这之前的一轮拆在两页里；在途的一轮也一样，快照只给它在页首之后的条目，之前的由更早的一页按同样的位置给出，与快照同取实时的样子（同一个 `itemId`，翻出之后的变化按上面的 `replace` 原地换掉），这一轮收尾之后取的页照存档给出；开头在页首之前、已经结束的一轮，最新一页里只画调用在这一页里的那部分，之前的由更早的页画出。`before` 指向的消息已不在存档里（被回滚删掉）时回 `not-found`。

条目（`SessionItemSchema`，按 `kind` 区分）统一带 `itemId`、`at`，多数带 `turnId`（所在回合的 id：进了某一轮的输入带它，进一轮之前就记下的（群里的话一到就记，agent 停下时还没进一轮的那时记）、被触发判定或流控吞掉的、被放掉的输入与回合外的宿主事件没有）：

| kind | 内容 |
|---|---|
| `user-message` | 文字、附件、随附的转发、说话人（平台、用户 id、昵称、注入来源、是否 owner）。文字是发言人自己写的话，附件取存档记下的附件清单（见 [schema-message 的「存档元数据的键」](./schema-message.md#存档元数据的键)）；给模型看的发送者前缀、引用与附件描述不在文字里。存档没记这两样的旧提问，文字是存档正文原样。随这条提问转发来的聊天记录在 `forwards`，每项带给界面的事实 `facts`（`count` 条数、`participants` 前 8 个参与者、`unlisted` 没列出的人数、`text` 转发的文字即摘要或截断的原文、`cutOff` 原文被截断），获取失败、展开出错或适配器关掉了展开的没有 `facts`；文字里没有它们的占位。进了一轮的另带 `entry`：开轮的为 `opened`，插进在跑的一轮的为 `joined`。进了一轮的通知（宿主通知、平台事件合成的入站）同样带这一项。平台适配器连上之后补存档补回的（存档记了 schema-message 的 `Backfilled`）带 `backfilled: true` |
| `agent-message` | 文字与附件（可以只有附件）；一轮的回复写发往平台的正文：回复经结构化输出时模型交出的是整串 JSON 信封，流式时照原样推、带 `pending`（`text` 还不是给人看的正文，客户端不显示它），回复发出时换成平台收到的正文、去掉 `pending`，没成为回复的（工具调用之前说的、没过定稿校验的、没回复就收尾的一轮里说的）收起时去掉 `pending`、`text` 留原样；历史里取 agent 记下的可见正文（schema-message 的 `VisibleContent`），不带 `pending`。记了可见正文的回复另带 `raw`：存档里模型交出的信封原样，实时（回复写下时挂上、发出时随条目推出）与历史是同一份；没经结构化输出的回复没有。聊天平台的房间里，她的话定了（成了回复或收起）之后，正文里的 @ 与引用标记写成 Markdown（@ 是「@名字」，引用是一行块引用，写明引用了谁的哪句话），流式期间是原文，实时与历史一样（写法见[会话服务的「提及与引用」](../plugins/plugin-session-server.md#提及与引用)）。`model`：生成这条回复的服务商与模型，以及这一轮的 token（`promptTokens` 是这一轮最后一次调用的上下文，`cachedPromptTokens` 是其中命中服务商缓存的部分、取同一次调用报的，`completionTokens` 是这一轮各次调用的输出合计；服务商没报时没有），实时与历史里还原的一致；房间里没发出去的带 `undelivered.reason`（房间的子会话没有窗口，不带）：工具调用之前说的话（她只把一轮最后的回复发进群）、没过定稿校验的那版（写明原因）、没回复就收尾的一轮（静默、中止、出错）里最后一次工具调用之后说的话、平台没收下或发送出错的回复（逐条发出停在中途的写明只发出了前几条，结果未知的写可能已经发出、没等到平台确认） |
| `reasoning` | 思考文字，服务商不给文字的是空串。想完（流式收尾）时带 `durationMs`：第一个到最后一个思考增量到的间隔，不给文字的是从开始到结束；服务商报了这次模型调用里思考用的 token、这次调用只有一段思考的另带 `tokens`，调用结束才知道，那时已想完的再推一次。历史里按存档的时间线还原同样的两项，没记的旧数据没有 |
| `tool-call` | `itemId` 就是工具调用的 callId；存档里没记 callId 的旧数据除外，它们在历史里的 `itemId` 是别的不透明 id。工具名、参数、状态（generating、queued、running、completed、failed、denied、aborted）、流式输出（`exec` 等）、结果、耗时；结果是带 `error` 的 JSON 对象、或 `display` 里的退出码不为 0 时为 failed。审批没批准的为 denied；结果不带 `error`、或 `display` 里有退出码的（命令跑完之后才问的：沙箱里它新建的受保护文件留不留）与转到后台之后才问的照结果算。模型还在生成参数时卡片已推出，状态是 generating，只有工具名、`args` 为空；之后同一个 `itemId` 换成要执行的参数：排在同一步里前面几次后面的（见 [api-tools](./api-tools.md#同一步里的先后)）先是 queued，轮到了转为 running，不用排的直接是 running。`at` 与耗时从轮到算起。回合被停止时还没结束的调用（工具返回时回合的中止信号已触发，包括生成了还没执行的）为 aborted，停止之后工具照样返回了结果也不改；历史里没有结果的调用（重启或被打断）同样为 aborted。生成了却没有执行、回合不是被停止的（达到工具调用上限、回合出错）在回合结束时以 failed 收尾；生成了却没有执行的带 `notExecuted`、没有 `result`，界面据此写出没有执行，它们不落库、历史里没有。参数不合法、执行前出错这类没有执行就失败的调用，按回给模型的错误收成 failed，历史里同样以 callId 为 id。`display` 是按工具定义上声明的展示种类解析好的展示（见下文），没声明的没有，界面走通用卡。这次调用的审批推给了审批面时带 `approvalId`（挂上时再推一次 `item/started`），结算后带 `approvalId` 与 `settlement`（再推一次），发起时就结算、没推给审批面的同样带；没批准的（拒绝、没人应答、撤销）状态是 denied。房间里经工具发出、平台收下的消息，工具卡带 `sentToRoom`。`batch` 是它所在的一批：模型同一次回复里发出的调用相同，别的不同（不透明的标识，界面只比相不相同，如把一批收成一行）；交给工具服务时带上，还在生成参数的、生成了却没有执行的、存档里没记 callId 的旧数据没有。`lookup` 标出只为找工具、本身不做事的调用（工具登记时声明，见 [api-tools](./api-tools.md#registeredtool-结构)），从生成参数起就带上，界面可以不单独显示它。转到后台的调用带 `taskId`（后台任务的 id，见下文「后台任务」）：卡片本身以转后台时回给模型的那段结果收尾（completed），任务的状态、耗时、最后一行与输出按 `taskId` 看后台任务；后台任务登记里已经找不到的（超出保留被清掉），只画这次调用本身。可转后台的工具（api-tools 的 `background`）在前台跑着的调用带 `canBackground`（只取 `true`），可以经 `background/move` 转到后台；返回（含转到后台）、没批准与停止时不再带，历史里没有 |
| `notice` | 宿主事件，`topic` 区分种类：宿主通知取通知的种类（如 `background-task`），存档里的压缩分隔线为 `event-marker`，达到工具调用上限为 `tool-limit`（带 `canContinue`，可以 `turn/continue`），房间里没过定稿校验、什么也没说的一版为 `rejected`（`text` 写原因，实时与历史一致）。会话里的一步（schema-message 的 `session:step`，如识别附件、压缩）的 `topic` 取它的种类（压缩为 `compress`）：从开始推到结束，`text` 是报的一方给的那句，带 `step`，在做的为 `running`，做完、出错后为 `ended`、`text` 换成结果那一句，种类与别的通知同名时同样按 `step` 认它是一步；在某一轮里、这一轮报出结局之前开始的带这一轮的 `turnId`；它只在实时推送与在做时的快照里，排在开始时这个会话里写下的最后一条之后，不进历史；客户端收到 `ended` 就拿掉这一行，刷新之后同样没有它，结果在聊天记录里的另有一条（如压缩的分隔线）。不是她发的外发消息（`OutgoingMessage.source` 不是 `agent`）也是通知，文字一条、每个附件各一条（有地址的附件那几条 `text` 为空、带这个附件；没有地址的是存档记的那一句，如「[图片] 名字」，不带附件）：指令的回复为 `command-reply`（`COMMAND_REPLY_TOPIC`，`text` 是整段回复），其余（宿主提示、插件发的附件等）为 `event-marker`；实时与历史一样：message-archive 在送达之后记进历史，记下时推出（WebUI 自己的会话在认领时记，见 [schema-message](./schema-message.md) 的 `outboundMarkerMessage` 与 `outboundMediaMessage`），送达之前与平台没收下的不推。宿主通知另带 `noticeId`（`hostNotice.id`）与 `facts`（`hostNotice.facts`，给界面的事实，键由定义这个种类的契约约定，见 [schema-message](./schema-message.md#宿主通知-hostnotice)）。宿主通知的 `text` 取 `hostNotice.text`，没给时是写给模型的正文；界面认得的种类按事实画成状态、不显示 `text`，如后台任务的结束通知（[api-tools](./api-tools.md#结束通知) 的 `BACKGROUND_TASK_NOTICE`，`noticeId` 是任务 id）。平台事件合成或转成的入站（带 schema-message 的 `IncomingMessage.text`，如好友申请、戳一戳）不是谁的发言，同样是通知：`topic` 是它的通知子类型（`IncomingMessage.noticeType`），没有时是它的来源（`IncomingMessage.source`），`text` 是给人看的那句。撤回通知在存档里找到了原文的带 `target`：被撤回的那一条的 `itemId`（存档记的 schema-message 的 `RecallTarget` 按存档消息的 `itemId` 同一种算法换算），它指的那一条在平台上被撤回了，读者据此标出；那一条可能在还没翻出的更早历史里 |
| `plan` | 待办，整份替换；每个会话一条，`itemId` 固定为 `plan` |
| `usage` | 最近一次的 token 用量与分项；每个会话一条，`itemId` 固定为 `usage`，整份替换。它不是时间线上的一条，界面画在会话头部（用量百分比与拆分表）。`parts` 是产出方给的拆分表（显示名、token 数，按显示的次序，不含为回复预留的 `maxTokens`），界面照它画行、不认分项；某一项带 `injectors` 时是它按注入者的明细，键是注入者的全局键「插件实例 id/局部 id」，界面按实例前缀合并到插件；`compressAt` 是这个会话实际压缩的用量比例（与 `usageRatio` 同一口径）：由压缩服务按会话给的自动压缩线与 `tokenBudget` 算出（api-memory 的 `compressionLine`），没有压缩服务或不按用量压缩时没有 |
| `turn` | 回合开始时推出，`source` 是这一轮的来源（开轮那条输入的 `source`，真人消息开的没有）；结束时带结局（`outcome` 取 replied、silent、aborted、interrupted、error；被下游拦下、没有结局的一轮为 silent），没有回复的一轮另带 `model`（与回复的同形：最后一次做完的调用的上下文与缓存、各次调用的输出合计；一次请求也没发出的没有），收尾时最后一次请求没做完的带 `unfinishedRequest`，它的用量没有计入 `model`。历史里由 agent 写的回合记录（schema-message 的 `TurnRecord`）还原，排在记着回合记录的那一条（这一轮最后落库的那条）之后，带的项与实时相同；实时与在跑时的快照里同一个位置（见上面的「先后」）；没写回合记录的（旧存档、不写的第三方 agent）历史里没有回合条目。被下游拦下的一轮 agent 不写记录，历史里同样没有 |
| `queue` | 这个会话排着的输入（排着与待插入、已过逐条处理的，按入队先后），整份替换；每个会话一条，`itemId` 固定为 `queue`。它不是时间线上的一条，界面画在输入框上方。`entries` 各条写说话人、给人看的那句（宿主通知与平台事件合成的入站是它们的文字对象，同通知）与附件个数。一条进了一轮之后，记进聊天记录时从列表里移走、在时间线上作为这一轮的输入出现；群里的话一到就已在时间线上、同时列在这里，补成最终的样子时才移走。快照带当前的列表（空的不带）；会话服务重启之后，到下一次排队变化之前没有 |
| `rewind` | 这个会话里能回滚的回合（有检查点的，见 [api-checkpoint](./api-checkpoint.md) 的 `turns`），按开始的时刻新到旧，整份替换；每个会话一条，`itemId` 固定为 `rewind`。它不是时间线上的一条，界面据此给回合出回滚入口。`turns` 各项写 `turnId`、`files`（改过文件，能回滚文件）、`chat`（记下了对话，能删对话）、`undo`（文件回滚过、还没撤销：能撤销，不能再回滚文件）。快照里有能回滚的回合时才带；之后检查点报能回滚的回合变了（提交回合、回滚文件、撤销、清理）时推最新的一份，列表可以为空。检查点服务不在时没有 |

附件（`ItemAttachmentSchema`）有 `kind`、`src`、`name`、`description`、`descriptionReused`。`src`：图片、音频、视频是媒体地址（存储地址或网址），其他文件是网址，或会话服务签发的不透明句柄（存储里的文件）。取不到可下载的来源时没有 `src`，只有名字，例如入站时只有内联数据、没有落盘的上传。`description` 是附件的描述：提问的取附件清单里预处理识别出的，发出的图片、音频、视频取占位符的描述位；没有的不带。`descriptionReused` 为 `true` 时，提问的这份描述用了同一内容以前识别存下的，没有重新识别。

**文件句柄**：

- **形状**：只含字母、数字、`-`、`_` 与一个 `.` 的字符串。客户端不解析它，原样拿去下载。
- **取法**：经传输层给的下载入口取，WebUI 是 `GET /api/session-file?sessionId=<会话 id>&handle=<句柄>`（见 [plugin-webui-server](../plugins/plugin-webui-server.md#rest-api)），一律以附件、`application/octet-stream` 下发。
- **有效范围**：句柄绑定签发它的会话与文件，换个会话 id 用不了；只在签发它的那次启动（同一个 `epoch`）内有效，会话服务重启之后 `epoch` 变了，客户端重新订阅，快照里是新的句柄。
- **不签发的**：插件状态、插件私有数据与日志的存储根（`data` 映射到数据目录的 `state/`，里面有登录口令与审计；`logs` 里写着聊天内容与调用记录）里的文件、不是存储地址的来源，以及这个会话签不了的会话附件（别的会话的附件目录里、反查不到会话或会话管理判不出来历的；读者是 owner，判得出来历的不看在不在范围内都签）。这些附件只有名字。

**工具卡的展示**（`display`，按 `kind` 区分）：种类是宿主维护的封闭集合，以后按加法加。各项从参数里逐字取出，命令的退出码与改动的起始行从结果里取：

```ts
type ToolDisplay =
  | { kind: 'command'; command: string; cwd?: string; exitCode?: number; params?: Record<string, unknown> } // 命令、工作目录、结果里的退出码与其他参数
  | { kind: 'file-change'; path: string; hunks: DiffHunk[] };             // 路径与删、加两侧按行求出的差异

interface DiffHunk {
  oldStart?: number; // 这一块在改前一侧的起始行号（从 1 起），知道才有
  newStart?: number; // 这一块在改后一侧的起始行号，知道才有
  lines: { op: 'context' | 'removed' | 'added'; text: string }[]; // 上下文（两侧共有）、删、加的行，文字不含 \n
}
```

工具没声明、种类不认识、声明的命令或路径不是字符串时没有 `display`。`params` 是没用在命令与工作目录上的其他参数（逐字，没有时不带）；命令写在工具定义里的，`command` 是定义里的原文，参数全在 `params` 里。后台任务的 `display` 不带 `params`（不下发模型给的参数）。`exitCode` 只在工具声明了退出码取自结果的哪个键（api-tools 的 `ToolDisplay.result`）、调用已结束、结果是 JSON 对象且那一项是整数时才有。

`hunks` 是删、加两侧（如 `file_edit` 的 `oldText` 与 `newText`；整份写入与追加只有加的一侧）按 `\n` 切成行求出的差异：两侧共有的行作上下文，整段一块，两侧都没有行时为空；增删太多时会话服务不求差异，整段删、整段加。差异无损：上下文行与删的行依次用 `\n` 接起来是删的一侧，上下文行与加的行接起来是加的一侧。工具声明了起始行取自结果的哪个键、调用已结束、结果是 JSON 对象且那一项是整数时，这一块带 `oldStart` 与 `newStart`，都是这一行；调用结束之前没有。

**审批的结算**（`settlement`，与 `approval/settled` 同形）：

```ts
interface ApprovalSettlement {
  state: 'approved' | 'denied' | 'expired' | 'cancelled';
  source: 'answer' | 'unqualified' | 'absent' | 'subtask' | 'timeout' | 'next-message' | 'settings-changed' | 'turn-ended' | 'shutdown'; // unqualified：这一轮的那个人批不了却批准，按拒绝结算；subtask：子会话里不出卡；next-message：卡在等时这个会话里来了真人发的、叫到她的别的消息，按拒绝结算；settings-changed：会话的档位、审批设置或权限变了，发起方撤卡
  at: number;   // 结算的时刻
  by?: { platform: string; userId?: string; nickname?: string; owner: boolean }; // 应答人（source 为 answer 时有），同 user-message 的说话人：客户端据 owner 判是不是 owner 批的
  forTurn?: true; // 按「这一轮都批」批准的：点的那一张，与之后因它免卡的（来源都是 answer，应答人是点的人）
}
```

**刷新之后**：历史与实时推送标出同样的结局。

- **工具结果的元数据**：会话服务在工具结果落库之前（agent 的 `agent:tool:after` 钩子），把审批的结算、「平台已收下经它发出的消息」、「回合停止时这次调用还没结束」、命令的退出码、命令写在定义里的工具当时的命令与转到后台的任务 id 写进这次结果的元数据，历史里的工具卡据此带上 `approvalId`、`settlement`、`sentToRoom`、`taskId`，状态为 aborted，`display` 带上退出码（结果过长时 agent 落库的是截断后的结果，从中取不到）、按记下的命令显示（工具的定义之后改了或撤了也一样）。
- **投递失败**：回复平台没收下时适配器、没有适配器接手时网关在存档里记一条投递失败（schema-message 的 `OutboundDeliveryFailed`，带这一轮的 `turnId`），记完才交回结果，历史据此给那一轮的回复标 `undelivered`。
- **没过校验与工具调用之前**：没过定稿校验的几版（时间线里的 `rejected` 段）与工具调用之前说的话由存档的时间线推出，历史里同样标 `undelivered`。没回复就收尾的一轮，agent 把这一轮的时间线记在回合记录上，历史从它还原。
- **不落库的**：中途断掉、没收完的那次模型调用说的话不落库，只在实时推送里。不是她发的外发消息（指令的回复、宿主提示、插件发的附件等）送达之后由 message-archive 记进存档、记下时才推出：送达之前与平台没收下的不出现，没装存档插件时也不出现。
- **发起时就结算的审批**：发起时没人在场、所在会话是子会话，或回合已经中止、发起方已经撤卡，审批没推给审批面，工具卡照样带 `approvalId` 与 `settlement`、状态是 denied，结算同样写进工具结果的元数据；不推 `approval/requested`。

## 回合控制

| 方法 | 参数 | 结果 |
|---|---|---|
| `turn/send` | `{ sessionId, content, attachments?, answering? }` | `{}`；以连接的身份发一条入站消息，网关收下就回，回合的进展经条目推送。文字去掉首尾空白；只有附件、没写文字的照常发出，两者都空（含只有空白）的不合参数。`answering` 是发的人看着的那张卡（`{ approvalId, contentHash }`，同 `approval/respond`）：只有文字、是应答词（「同意」「这一轮都同意」，见 api-approval 的 `answerWordOf`）的，轮到交出时就是这条连接对那张卡的应答、不发出，那张已经结算的回 `approval-settled`、不应答别的卡，应答被拒时回的错误同 `approval/respond`；不带 `answering` 的应答词照普通消息发出 |
| `turn/continue` | `{ sessionId }` | `{}`；工具调用达到上限后请她接着做 |
| `turn/resume` | `{ sessionId }` | `{}`；接着做被打断的最近一轮（摘要的 `interrupted` 为真时可用），交出就回，进展经条目推送。注入的是一条宿主通知（种类 `turn-resume`，来源 `session-server:resume`），带被打断的那一轮的事实（api-session-manager 的 `lastTurn.origin`）：续的那一轮的人、平台与类别都随那一轮，不随发起请求的连接。与 `turn/send` 排在同一队里，轮到时才核：这个会话有回合在跑、上一次接着做的那一条还没落定（续的那一轮还没结束，也没在入站相位被挡下）、最近一轮没有被打断（含没有记下事实的）、那之后清过消息历史时回 `conflict` |
| `turn/abort` | `{ sessionId, turnId? }` | `{}`；停下这个会话在跑的一轮（排着的随即开下一轮），带 `turnId` 时只在那一轮还在跑时停，对不上回 `expected-turn-mismatch` |
| `session/compress` | `{ sessionId }` | `{}`；调压缩服务，压完才回，进度以 `compress` 通知推送；压缩做完后（不管是这个方法还是后台发起的）推最新用量。没压成（摘要模型不在或失败、期间会话被清空或历史被改动）回 `internalError`，错误信息写明原因，压缩通知同样写明失败；同一会话经本服务发起的压缩尚未完成时再次请求，直接回 `conflict`，时间线上没有新的通知 |
| `turn/rewind/preview` | `{ sessionId, turnId, scope }` | `{ revision, turnIds, fileCount, messageCount, complete }`：范围回滚的预览，这一段是从这一轮的第一条消息到会话末尾（见 [api-checkpoint](./api-checkpoint.md) 的 `previewRange`）。执行时要交回的修订号、牵涉的回合、牵涉的回合改过的文件数、这一段的消息条数、能不能执行 |
| `turn/rewind` | `{ sessionId, turnId, scope: 'code' \| 'chat' \| 'code-and-chat', expectedRevision? }` | `code` 只回滚文件，`chat` 只删这一轮的对话，`code-and-chat` 两样都做。回滚结果，字段同 [api-checkpoint](./api-checkpoint.md) 的 `RollbackResult`（删掉的各条 `removedMessages` 不上线）：恢复、删除的文件，没能回滚的与原因，这一轮之后又被改过、没有动的（`conflicts`），删掉的消息条数（`deletedMessages`）；删掉的输入里有 owner 发的提问时另有 `prompt`（它们的文字，同提问条目的文字，空行连起来；客户端放回输入框）。回合 id 就是 agent 的 `turnId`。检查点只按已提交（收尾）的回合回滚，在跑的回合没有可回滚的清单；界面只在这个会话没有回合在跑时，给 `rewind` 条目列出的回合出回滚入口，菜单只出那一轮能做的几项 |
| `turn/rewind/undo` | `{ sessionId, turnId, rangeId? }` | 撤销这一轮上一次回滚对文件做的改动，结果同 `turn/rewind`（没有 `prompt`）；上一次回滚之后又被改过的不动、列进 `conflicts`，没有可撤销的回滚时 `errors` 里写原因。被另一轮挡着的什么都不动，`errors` 里写明先动哪一轮，另带 `blockedBy: { turnId, first }`：`first` 是 `undo` 的先对那一轮 `turn/rewind/undo`，是 `rollback` 的先回滚它的文件，再来撤销；那一轮的对话可能已经删了，`rewind` 条目照样列着它 |
| `plan/clear` | `{ sessionId }` | `{}` |
| `commands/list` | `{ sessionId }` | `{ prefix, commands: [{ name, summary }] }`：输入框的指令菜单。指令的前缀，与这条连接的身份在这个会话里能用的指令（过滤同 `/help`），按名字排；`name` 是照着敲的写法（不带前缀，各级之间空格隔开），`summary` 是说明的第一句，按这个会话的语言渲染好。指令随插件上下线增减，没有变更通知，要用时现取 |

**范围回滚**：从某一轮回滚到会话末尾。客户端先 `turn/rewind/preview`，`complete` 为真时把 `revision` 作为 `expectedRevision` 交给 `turn/rewind`；预览之后历史或检查点变了的不执行，`errors` 里写原因。结果另带 `turnIds`（牵涉的回合）与 `rangeId`（存下了恢复记录时），`ok` 要 `errors` 与 `conflicts` 都为空（文件有冲突时对话不删），`prompt` 只取目标那一轮的消息。把 `rangeId` 连同这一轮的 `turnId` 交给 `turn/rewind/undo` 撤销这次范围回滚：删掉的消息照原样放回，回滚过的文件撤销；没做完、恢复记录还在的，结果仍带 `rangeId`，可以拿它再撤销，接着做完。这三个方法只限 owner 在自己的会话（会话种类 `owner`）里用，别的回 `forbidden`；这个会话有回合在跑、有在跑的后台工作、有消息在发、接着做的那一条还没落定、经本服务发起的压缩（`session/compress`）还没压完或另一个回滚在做时回 `conflict`；回合结束后的后台压缩不经本服务，这时的范围回滚照常收下。不带 `expectedRevision`、`rangeId` 时 `turn/rewind`、`turn/rewind/undo` 按单轮执行。回滚、撤销与范围预览进行期间（单轮的也算），这个会话的 `turn/send`、`turn/continue`、`turn/resume`、`session/compress` 与别的回滚回 `conflict`。

发给 agent 的附件（`OutgoingAttachmentSchema`）只有 `data` 与 `name`，`data` 要是 base64 的 data URL，服务端核对正文的字符、填充和长度。任一附件编码不合要求时整条请求回 `invalidParams`，不存附件。种类由会话服务按文件头判定，交给下游的类型是判定格式的 MIME，不是媒体的写 `application/octet-stream`：浏览器报的类型靠扩展名猜（`.ts` 报成 `video/mp2t`），不随附件发，下游也看不到。附件先存下来，入站消息里带存储地址（见 [plugin-session-server 的「发来的附件」](../plugins/plugin-session-server.md#发来的附件)）。所需的服务不在时回 `unsupported`：`turn/send` 与 `turn/continue` 要网关，`turn/resume` 要网关与 agent，`turn/abort` 要 agent，`turn/rewind/preview`、`turn/rewind`、`turn/rewind/undo` 要检查点，`session/compress` 要压缩，`plan/clear` 要待办，`commands/list` 要指令。网关在、agent 不在时 `turn/send` 与 `turn/continue` 照收：指令照常执行，别的话在它重载时由网关等它回来再交，等不到就在会话里回一句 agent 服务不在。

## 改动

这个会话经文件工具改过的文件，取自检查点（[api-checkpoint](./api-checkpoint.md) 的 `changes`）：命令（如 `exec`）的改动不经检查点，不在其中。检查点服务不在时两个方法回 `unsupported`，功能位 `changes` 为假。服务端不推送改动，客户端打开时取、一轮结束时（会话摘要的 `lastTurn.endedAt` 变了）重取。

| 方法 | 参数 | 结果 |
|---|---|---|
| `changes/list` | `{ sessionId }` | `{ files: Array<{ path, status: 'added' \| 'modified' \| 'deleted' \| 'renamed', from? }> }` |
| `changes/file` | `{ sessionId, path }` | `{ kind: 'text', hunks: DiffHunk[] } \| { kind: 'binary' } \| { kind: 'unavailable', reason }` |

- **列表**：每个改过的路径一行，按它最早的一次改动排、定状态：覆盖已有的是 `modified`，新建是 `added`，删除是 `deleted`，改名或移动是 `renamed`（`path` 是目标路径，`from` 是原路径）。回滚不删记录，回滚过的照列。
- **一个文件**：`path` 是列表给的那个，不在列表里的回 `not-found`。改动前的内容取检查点的备份，现在的内容经这条连接的身份签的触及凭据开本机文件视图读（同 `turn/rewind` 的写回），读的是此刻的样子，之后别处的改动也在里面。`text` 是按行求出的差异（`DiffHunk` 见「订阅与条目」的工具卡的展示），两侧从第 1 行编号，每块带 `oldStart`、`newStart` 与前后各 3 行上下文，相隔不超过 6 行的改动并成一块；与改动前相同（如回滚过）时没有块，改动前不存在的全是加的行，已删掉的全是删的行。任一侧含 NUL 或不是合法 UTF-8 的是 `binary`。`unavailable` 是看不了，`reason` 写明原因：没留改动前的备份（超过检查点的大小上限、读不出、是目录级改动或链接的删除与移动）、读不了现在的内容（触及服务或本机文件视图不在、这个会话的档位不让读等）、文件现在太大（超过 10 MB 的不读）、增删的行太多。

## 后台任务

在后台替 owner 跑着的东西：现在是转到后台的工具调用（声明了可转后台的工具在前台等满让出时限还没结束，模型要求立即转后台，或经 `background/move` 手动转，见 [api-tools](./api-tools.md#后台任务登记)）。各级子会话的回合不在这里，它们来自会话树（`sessions/list` 带 `parentId` 按层取，摘要的 `background` 已算进去）。

| 方法或通知 | 参数 | 结果 |
|---|---|---|
| `background/list` | `{}` | `{ tasks: BackgroundTask[] }`：全部会话在跑的与保留的结束的任务（每个会话留最近 20 条结束的），已归档的会话的也在 |
| `background/watch` | `{}` | `{}`；之后推 `background/changed` |
| `background/changed`（通知） | `{ upserts: BackgroundTask[], removes: string[] }` | — |
| `background/output` | `{ taskId, after? }` | `{ text, end, truncated }`：`text` 是 `after` 之后的输出，`end` 是至今的输出总字数，下次带作 `after` 只取新增的。`after` 之后的给不全时（一次至多给末尾 64 KiB，或有没留下的）`truncated` 为真，`text` 是给得出的最后一段、不接在 `after` 后面，一点没留下时是空串。Aalis 重启之前的任务取存着的全文 |
| `background/stop` | `{ taskId }` | `{}`；中止它并等它落定（最多几秒）才回，状态经 `background/changed` 推出（`stopped`）。被停止的不给她发结束通知 |
| `background/move` | `{ sessionId, itemId }` | `{}`；把一张带 `canBackground` 的工具卡（`itemId`）上的调用当场转到后台，与等满让出时限转后台结果相同：卡片以转后台的那段收尾、带 `taskId`，任务经 `background/changed` 推出。在等审批的先记下，批准时才转，没批准的照常落成 denied。不是这个会话里在前台跑的可转后台调用回 `not-found`，什么都不改 |
| `background/stopAll` | `{ sessionId }` | `{}`；停掉这个会话下面的全部后台工作：各级子会话在跑的回合与排着的输入，本会话与各级子会话在跑的后台任务，等它们停下来（最多等 3 秒）才回，之后在本会话里记一条通知：`topic` 是 `background-stopped`，`text` 列出停了哪些、哪些还没停下来，没有在跑、也没有放掉什么的就没有这一条。本会话自己的回合不停（那是 `turn/abort`） |

```ts
interface BackgroundTask {
  id: string;
  sessionId: string;
  kind: 'tool-call';          // 宿主维护的封闭集合，以后按加法加
  label: string;              // 显示名：工具调用是工具名
  call?: { tool: string; turnId: string; callId: string };  // tool-call 才有；callId 就是工具卡的 itemId
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  startedAt: number;
  endedAt?: number;
  lastLine?: string;          // 输出的最后一行
  lastOutputAt?: number;      // 最后一次有输出的时刻
  reason?: string;            // 失败或被打断的一句原因
  exitCode?: number;          // 命令的退出码（取自登记，工具撤回登记、Aalis 重启之后照样在）
  display?: ToolDisplay;      // 同工具卡：按工具声明的展示种类从参数解析，不带退出码
}
```

- **状态**：失败是结果带 `error` 或退出码不为 0；被停止是经 `background/stop`、`background/stopAll` 或模型自己停的；被打断是工具撤回登记、工具注册表停用或 Aalis 重启时还在跑的。界面只画推送来的状态：按了停止之后等推送，不先自行标成已停止。
- **不下发的**：模型给的参数与工具的结果都不下发。`display` 按工具现在的声明从参数解析，工具已撤回登记时没有；退出码在 `exitCode`，取自后台任务登记（随登记落盘），不随工具在不在。
- **推送的节拍**：开始、结束、停止与删除立即推；只有最后一行与最后输出时间变了的暂存起来，每秒至多推一次；状态变了时，暂存的那次并进这一次。删掉的（会话删除、超出保留）在 `removes` 里。`background/watch` 不依赖后台任务登记在不在，登记晚些上线时照样推。
- **服务不在**：没有后台任务登记时，`background/list`、`background/output`、`background/stop`、`background/move` 回 `unsupported`；`background/stopAll` 照样停子会话的回合。没有对话服务时（如正在重载），`background/stopAll` 照样放掉子会话里排着的输入、停后台任务。任务不认识回 `not-found`，会话不存在回 `not-found`。

## 在场与审批

需要批准的工具调用（如要确认的）以审批对象的形式出现，对象与规则见 [api-approval](./api-approval.md)。每条连接都在它所在的审批面上（传输层登记的那一个，握手回它的登记名）；在场上报与应答都记在这个审批面的登记身份名下，连接自己报不了别的面。

| 方法或通知 | 参数 | 结果 |
|---|---|---|
| `presence/update` | `{ active }` | `{}` |
| `approval/requested`（通知） | `{ approval: Approval }` | — |
| `approval/settled`（通知） | `{ approvalId, state, source, at, by?, forTurn? }`：结局（`approved`、`denied`、`expired`、`cancelled`）、从哪里来、结算的时刻、应答人与是不是按「这一轮都批」批准的，同工具卡上的 `settlement` | — |
| `approval/respond` | `{ approvalId, decision: 'approve' \| 'approve-turn' \| 'deny', contentHash, note? }` | `{}` |

- **在场**：`active` 为真表示页面可见且刚有键盘或指针活动，为假表示页面转到后台，即刻不在场。最近一次为真的上报在 10 分钟内即算在场，推给这条连接、还没结的审批也让它一直算在场，所以客户端在有活动时按需重报（例如节流到每分钟一次），页面转到后台、或最近一次活动满 10 分钟时报一次假。从没上报过的连接不算在场。
- **推送**：审批推出时，`approval/requested` 推给在场、身份能批这一张的连接（WebUI 的连接只有 owner 的控制台身份），不要求这条连接订阅了那个会话；不在场的连接变为在场时补推还没结的。报过假之后再报真，推给过它、还没结的同一张会再推一次，客户端按 `approval.id` 收即不重复。结算时 `approval/settled` 推给拿到过这条请求的连接。订阅了会话的连接另从快照的 `approvals` 与工具卡的 `approvalId`、`settlement` 看到它。
- **推出之后等满时限**：在场只在发起与轮到它推出时看，那时没人在场的按没人在场（`absent`）结算；推出之后在场的连接全部断开或转为不在场也等满时限（默认实现 30 秒），期间有连接恢复在场（重连后重报在场）就推给它。聊天窗口的会话里的审批在有审批面接着聊天窗口时不按没人在场结算（见 [api-approval](./api-approval.md)）。
- **应答**：先答先得。已结算的一律回 `approval-settled`；还在等的，`approvalId` 要是本服务签发的（不认识回 `not-found`），`decision` 要在审批对象的 `options` 里（不在回 `forbidden`），应答人（这条连接的身份）要能批这一张（否则 `forbidden`），`contentHash` 要与审批对象的一致（否则 `hash-mismatch`）。这一轮恰好一个人时，他（审批请求的 `people`）应答除外：拒绝是撤掉他自己这张；他批不了却批准（含这一轮都批）的，内容哈希对得上就当场按拒绝结算、来源 `unqualified`，回 `{}`，不记「这一轮都批」。审批服务不在时回 `unsupported`。`note` 是说明，拒绝时回给模型。
- **显示**：`facts` 是逐字的参数，可能带控制符、双向控制符与零宽字符。卡片显示之前一律经 api-approval 的 `sanitizeForCard` 清洗。

```ts
interface Approval {
  id: string;
  sessionId: string;
  turnId?: string;
  callId?: string;            // 工具卡的 itemId
  tool: string;
  facts: { command?: string; cwd?: string; diff?: { path: string; patch: string }; params: Record<string, unknown> };
  approver: number | 'owner'; // 要什么人批：几级以上，或只有 owner
  reason: string;             // 调用里写的原因
  asks?: string[];            // 申请的项：判定要问的各项与原因
  options: Array<'approve' | 'approve-turn' | 'deny'>; // approve-turn 是「这一轮都批」，请求带回合、没有 asks 时才有
  contentHash: string;        // 应答时原样带回
  expiresAt: number;          // 到期的时刻（毫秒时间戳）
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
}
```

## 服务接口

```ts
interface SessionPeer {
  identity: { platform: string; userId: string };
  surface: ApprovalSurface;            // 传输层经 approvals.use.registerSurface 登记得到的审批面句柄
  disconnect(reason: string): void;    // 服务端要断开这条连接时调用
}

interface SessionConnection {
  receive(frame: string): Promise<void>;  // 这一帧处理完、回应已发出时落定，不会被拒
  close(): void;                          // 底层连接已关闭
}

interface SessionProtocolService {
  connect(peer: SessionPeer, send: (frame: string) => void): SessionConnection;
  /** 核验文件句柄：这次启动内为这个会话签发的，回存储地址与文件名，否则 undefined */
  resolveFile(sessionId: string, handle: string): { uri: string; name: string } | undefined;
}
```

传输层下发文件之前调 `resolveFile`：伪造的、改动过的、别的会话的、会话服务重启之前签发的句柄回 `undefined`。核验出的存储地址由传输层自己读出，当附件下发，不按存储地址提供任意读取。

服务端在两种情况下调 `disconnect`：握手时协议版本不兼容（回完错误帧之后）；会话服务停止或重载（客户端重连时接到新的提供者）。原因的长度不设上限（版本不兼容时原样带着客户端报的版本号），传输层的关闭原因有长度限制的（WebSocket 的关闭帧最多 123 字节）自己截短。

## 使用

传输层登记自己的审批面，把一条已认证的 WebSocket 接到会话协议：

```ts
import { approvals } from '@aalis/api-approval';
import { sessionProtocol } from '@aalis/api-session-protocol';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-transport',
  uses: { sessionProtocol: optional(sessionProtocol), approvals: optional(approvals) },
  apply({ sessionProtocol, approvals }) {
    const surface = approvals.use.registerSurface('webui');
    function accept(socket: WebSocketLike, identity: { platform: string; userId: string }) {
      if (!sessionProtocol.present) return socket.close(4013, '会话服务不在');
      const conn = sessionProtocol.use.connect(
        { identity, surface, disconnect: reason => socket.close(1000, reason) },
        frame => socket.send(frame),
      );
      socket.on('message', data => void conn.receive(String(data)));
      socket.on('close', () => conn.close());
    }
  },
});
```

客户端用 schema 解析服务端的帧：

```ts
import { sessionMethods, sessionNotifications } from '@aalis/api-session-protocol';

const page = sessionMethods['sessions/list'].result.parse(reply.result);
const change = sessionNotifications['sessions/changed'].parse(frame.params);
```

## 实现者列表

- [@aalis/plugin-session-server](../plugins/plugin-session-server.md)
