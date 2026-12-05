# plugin-session-manager — 会话管理器

**包名**: `@aalis/plugin-session-manager`  
**源码**: `packages/plugin-session-manager/src/index.ts`

## 概述

会话生命周期管理，支持会话树形结构；场所与工作区的记录；取别的会话的东西的规则（`canTake`）；会话附件服务（`session-attachments`，见下面「会话附件」）。本插件不认识设置：插件按会话、按场所存的数据放在会话与场所记录的 `metadata` 里，会话设置（[plugin-session-settings](./plugin-session-settings.md)）的场所层与本会话层就存在这里。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-session-manager',
  uses: {
    memory,
    agent: optional(agent),
    llm: optional(llm),
    i18n: optional(i18n),
    platform: optional(platform),
    sessionFields: optional(sessionFields),
    document: optional(ownHostConfig),
    storage: optional(storage),
    contributions: optional(contributions),
    config,
    events,
    hooks,
    lifecycle,
    logger,
    provide,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

这一项是按会话字段（会话设置的高级区，可按平台档、平台类型档、场所与本会话设，只有 owner 能改），管取别的会话的东西（[session-manager 服务](../services/session-manager.md) §2.8）。按取的一方所在的会话取生效值，对所有人一样；全局层就是这里的插件配置。会话设置不在时读不出某个会话收窄过的范围，别的会话都按范围外算（同一会话与同一棵会话树照常在范围内）。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `takeScope` | select | `'platform'` | 取别的会话的范围：从别的会话取原文时哪些会话在范围内。`session`（本会话）只有本会话与它派出的子任务；`platform`（同平台）同一平台的会话（终端客户端经 WebUI 连进来，与 WebUI 同属一个平台）；`all`（全部）都在 |

取原文指读会话历史的工具、按消息 id 取消息与跨会话历史；同平台按两边根会话的平台比，同平台之内不分群与私聊，也不分机器人账号。填错时不回落到更宽的层，按本会话。范围按场所生效：在哪个场所放宽，那里的每一轮都按放宽的范围算。范围外的不是取不到：取用工具对范围外的按普通门槛判，门槛不够的出卡；一对一窗口与 owner 的面有主人，取用工具按这一轮是不是恰好主人一个人判，不看范围（见 [session-manager 服务](../services/session-manager.md) §2.8）。会话设置的层与存放见 [plugin-session-settings](./plugin-session-settings.md)。

会话附件的保留期（插件配置，不按会话设）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `attachments.retentionDays` | number | `30` | 附件收到超过这么多天就删掉；`0` 为不按天数清 |
| `attachments.maxTotalMB` | number | `2048` | 全部会话的附件加起来超过这么多 MB 时，从最早收到的删起；`0` 为不按总量清 |

## 功能

- **会话 CRUD**: 创建、查询、更新、归档、删除会话。删除会递归删除子会话：先从表里摘掉，再删各级子会话、发 `session:deleted`、经 `memory:clear` 钩子以会话级、不带类型清理，该会话的消息历史、摘要、待办与向量随之清空。摘掉之后整个删除（删子会话、发事件与清数据）包在 agent 的 `clearing` 里：它先停下这个会话在跑的回合并等它收尾，从这时起按住这个会话到清完。删某个子会话抛错不拦住余下的子会话与这个会话自己的发事件、清数据，全部做完再交出抛错，几处时合成一个 `AggregateError`（各级的摊平成一层）；各处的抛错带会话 ID 记一条告警。摘掉的同一步换这个会话的代号（`generationOf`，按 ID 记开始删除的次数，删过的 ID 一直记着，插件重新激活时清空），ID 由会话管理给的会话（房间、新建的根会话、子会话）另记成删过、不会再回来（`isRetired`，跟会话表一起落盘，重新激活、重启之后照样认得，带着它的入站一律放掉）；删除期间到的同一会话的消息怎么处理见 [api-session-manager](../api/api-session-manager.md) 的 `deleteSession`
- **清空连带删除子会话**: `memory:clear` 清了一个会话的消息历史（没指定类型或类型含 `context`，消息历史那一行清成功）之后，删掉它的子会话；范围为 `all` 时删掉全部子会话。某个子会话的删除抛错同样不拦住其余的，全部做完再交出。只清别的类型或消息历史没清成时不删（见 [session-manager 服务](../services/session-manager.md) §2.5）
- **插件数据**: 会话与场所记录各有一份 `metadata`，`updateSession`、`updatePlace` 合并式改（顶层键整键替换），随记录落盘、随记录删除；建会话时给的 `metadata` 原样存下，里面的 `title`、`inputContext` 不当成同名字段读
- **会话树**: 支持父子会话关系（用于子任务系统）
- **取别的会话的东西**: `canTake` 按上面的范围与会话记录给出一个会话取另一个会话的历史与媒体的判定（在不在范围内、东西的主人），不看是谁要取。规则与消费方见 [session-manager 服务](../services/session-manager.md) §2.8
- **会话种类与列表分区**: 会话种类按 `sessionKind` 给出：子会话为 task，群与私聊为 room，其余为 owner。群与私聊由平台适配器在收到消息或通知时按地址（平台、机器人账号、类型名、目标）经 `openRoom` 找或建，以自生成的 id 记下出生平台与聊天窗口，`findRoom` 只找不建（建档、落定与找的口径见 [session-manager 服务](../services/session-manager.md) §6.6）。会话列表把它们列在「IM 房间」区，owner 自己的 WebUI 会话列在「我的」区（`owner`）。入站经 `recordInbound` 收录：可等待，不建档，交回要不要往下交，网关在入站相位之前等它、交回 `false` 的放掉（等什么、哪些交回 `false` 见同一文档 §2.5）。WebUI 的会话（终端客户端经它连进来）在入站之前经会话服务建档，记下创建来源（审批面的登记名，如 `webui`）；自动标题只给带创建来源的根会话生成，输出语言见 [session-manager 服务](../services/session-manager.md) §6.5。会话没取名时显示默认名，见 api-session-manager 的 [`sessionLabel`](../api/api-session-manager.md#会话)。所属工作区、根会话的 worktree、当前目录随会话表持久化，附加目录随场所记录持久化（见 [session-manager 服务](../services/session-manager.md) §2.6）。房间建档落定时记下接管它的平台适配器实例（`originInstance`），供会话列表按实例分组；没有适配器认领的，下一次有消息进来时补记
- **场所与工作区**: 每个会话恰好一个场所，子会话取根会话的：IM 的群与私聊（owner 自己的也一样）是窗口（键 `平台:类型:目标`，不含机器人账号），本机的会话在默认工作区或记下的项目工作区。场所记录存于 memory 的元数据命名空间 `places`，与会话表一同加载与落盘：默认工作区的记录激活时就在，窗口的记录在房间建档时建（这之前写附加目录的先建上，显示名先用场所键）、显示名随入站更新（建了或改了名，场所是这个窗口的根会话各发一次 `session:updated`，会话列表里场所的显示名跟着变），工作区的记录由 `addWorkspace` 建（同一个真实路径只登记一个，编号随机），`removeWorkspace` 删掉场所是它的会话树（含归档的）与它的记录（连同 `metadata`），不动文件（见 [session-manager 服务](../services/session-manager.md) §2.7）
- **会话状态**: 回合开始翻 `active`（已归档的不翻，只有手动恢复才回到列表），会话里最后一轮结束时按这一轮的结局收口为 `error` 或 `completed`，根会话与子会话一样；每一轮结束时记下这一轮的结局、结束时间与出错原因（`lastTurn`），结局为 `replied` 时另记下她最近开口的时间（`lastReplyAt`）（见 [session-manager 服务](../services/session-manager.md) §7.1）
- **按会话累加 token**: 订阅 `llm:usage`，把每次模型调用的输入与输出 token 累加进这个会话的 `tokens`；只记已有的会话，不改 `updatedAt`，随会话落盘与删除（见 [session-manager 服务](../services/session-manager.md) §7.4）
- **事件发射**: `session:created`、`session:updated`、`session:deleted`（从表里摘掉之后、清数据之前）、`session:completed`；建、删子会话之后父会话也发一次 `session:updated`（子会话列表变了）
- **持久化**: 会话表与场所记录存于 memory 的元数据命名空间 `sessions` 与 `places`，删过的会话 ID 存于 `sessions-retired`（只写不删，每删一个 ID 由会话管理给的会话一项，落盘只写新增的），写操作经 1 秒防抖后整批提交，一批里先删后写；同一时间只有一批在途：在途时不另排，它落定后在途期间有改动的再过 1 秒发出，收尾的与换后端的等它落定；新建的 IM 房间落定时不等防抖，有一批在途时等它落定再发一批，这期间陆续到的新房间并进同一批，一个房间只等取到它的那一批（见 [session-manager 服务](../services/session-manager.md) §7.3）。停用、停机时，清理先等在途的自动标题落定，再把仍为 `active` 的会话收口为 `completed`、整批刷一次盘，之后的改动不再排落盘。会话表跟随本插件选中的 memory 后端：运行中选中的那一家换成另一个后端（如新装或启用首选后端）时，先把未落盘的变更写回旧后端，再从新后端读取会话表整体替换。换后端即换库，不跨后端合并；新表加载完成前的改动仍写回旧后端，旧后端的那一条登记已撤回时（卸载、停用，或重载：重载出的新实例是另一条登记）写回失败、这些改动丢掉，只记 warn。读取会话表失败时按 1、3、10 秒的间隔重试三次（每次重试前记一条 warn），其间仍用原来的会话表与落盘目标。本插件激活时（启动时，或随唯一的 memory 后端卸载、停用、重载而重新激活时）等读表（含重试）结束才对外提供服务：后端持续不可用时，这次激活约多等 14 秒，required `session-manager` 服务的插件随之推迟激活，别的插件不受影响。14 秒是三次重试间隔之和，各次读取本身的耗时另计：如 memory-mongodb 连不上库时，每次读取要等到服务器选择超时（`connectTimeoutMs`，默认 5 秒）。换后端、停用或停机会中止重试等待。重试用尽或被中止时会话列表为空，会话改动不落盘，以免空表覆盖后端原有记录，也不建 IM 房间；被中止（停用、停机或换后端）只记一行 info。重试用尽记一条 error，之后每 10 秒再读一次（每次失败只记 debug），读出来就换上读出来的表、以这个后端为落盘目标，记一条加载的 info；读不出来期间在空表上的改动没有落盘，换表时不留，与这时重启之后读回的相同。换后端、停用或停机中止接着读。读回的每条会话记录先核字段：存储把没有的可选字段存成 `null` 的（MongoDB 就是这样）去掉这个键。会进会话列表与协议、类型不对会让读者出错的可选字段（标题、父会话、创建来源、id 是不是会话管理给的、出生平台、聊天窗口、所属工作区、worktree、当前目录、所属实例、最近回复时间、最近一轮、token）类型不对时，去掉这个字段照常载入，记一条 warn 点名记录与字段，下次落盘写的就是去掉之后的记录。`id`、子会话、状态、两个时间缺了或类型不对时，这条记录不载入，原样移到元数据命名空间 `sessions-rejected`（同一个键），记一条 warn 点名记录与字段：留在会话表里的话，之后同 id 的建档（如 `ensureSession` 按固定 id 建档）会整条覆盖它。移走时先写副本再删原处，后端停在半途也不丢记录。一条坏记录不会让会话列表取不出来。字段核完之后理顺父子关系：父会话链成环的（如两条记录互为父会话），环上各条去掉父会话、成为根会话；子会话列表里在表里、父会话却不是这一条的项去掉；改过的会话记一条 warn 点名，下次落盘写的是理顺之后的记录。读进来之后，沿父会话链上溯与沿子会话列表下行都一定会停。场所记录同样核字段：键、类别（与键对得上）、两个时间不对的与目录不是绝对路径的项目工作区记录移到 `places-rejected`，它下面的会话按所属工作区没有记录算；名字、`metadata`、附加目录类型不对的（附加目录里有不是绝对路径的也算）去掉这一项照常载入；目录只有项目工作区带，窗口与默认工作区的记录带着的同样去掉。清空、读取历史等消息类操作始终走当前选中的那一家

## 会话附件

本插件提供 api-media 的会话附件服务（`session-attachments`）：会话收发与产生的附件存在存储根 `attachments` 下，每个会话一个目录 `attachments:/<会话目录>/`，文件名是「原文件名.内容哈希.扩展名」，旁边一份同名加 `.json` 的元信息。布局、文件名、元信息与写入方经服务写的约定见 [media 服务的「会话附件」](../services/media.md#会话附件)，这里写本插件怎么做说明、清理与保留期。存储不在时写附件抛错，说明、清理与保留期什么都不做。

- **说明**：每个会话目录里一份 `README.txt`，写这个会话的标题（没取名时是默认名）、id、来源平台（根会话的出生平台或创建来源，都没有时不写）与所在场所（显示名与是聊天窗口还是工作区），并说明附件文件名与元信息的写法；文字按宿主语言写出。写附件时一并写说明（这次运行里写过、内容没变的不重写）；会话建档、改名（标题、名字）与场所改名时（`session:created`、`session:updated`），它与它的各级子会话有附件目录的按此刻的样子改写，没有附件目录的不建。会话还没建档时先不写，建档时补上。说明写不下不拦附件，下一次写进这个目录时再写。
- **清理**：经贡献点 `memory:clear-type` 登记 `image`、`audio`、`video`、`file` 四种清理类型（显示名「图片缓存」「语音缓存」「视频缓存」「文件缓存」），在 `memory:clear`（`/clear` 与删会话）里按元信息里的种类清所选的几种，四种都清时连同没有合规元信息的文件；会话级清这个会话的，全局清各会话的；还在路上的附件不删（见 [media 服务的「会话附件」](../services/media.md#会话附件)）。每种一行结果、标 `type`，`source` 为 `session-attachments`，句子是「会话附件里的<种类>已清空（N 个）」；清理出错时每种一行失败。没有附件剩下的会话目录连同说明删掉。只清消息历史（`-t context`）时不动附件、不出结果行。删会话时它的附件目录随删除时的清理删掉，删除之前那一代还在路上的附件一并删。
- **保留期**：激活时清一次，之后每小时一次：收到超过 `attachments.retentionDays` 天的删掉，剩下的加起来超过 `attachments.maxTotalMB` 时从最早收到的删起；还在路上的不删，没有合规元信息的不删。每次清的时候按目录列出来的样子重新对一遍（手动删掉的不再记着，新放进来的读进来），没有附件剩下的会话目录删掉。停用时停在当前这一步，关闭等它。
