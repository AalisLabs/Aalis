# plugin-message-archive — 消息归档

**包名**：`@aalis/plugin-message-archive`  
**源码**：`packages/plugin-message-archive/src/index.ts`

## 概述

持久化会话消息（入站消息、助手回复、平台 notice 等）以供检索；入站消息落库前会把发送者前缀、转发的展开、引用回复内容和附件描述合进归档文本，说话人按 api-message-archive 的 `speakerOf` 给，规则见 [services/message-archive.md](../services/message-archive.md) 的「发送者前缀」。注册 `message-archive` 服务（`MessageArchiveService`，契约见 `@aalis/api-message-archive`），提供 `saveMessage` / `recordArrival` / `archiveIncoming` / `recordOutbound` / `archiveNotice` / `findByMessageId` / `backfillIncoming` 七个方法。本插件不自行存储，所有写入与读取均委派给 `memory` 服务（必需依赖），且每次调用时懒查服务引用。`archiveIncoming` 写入定稿后就交回实际写入的那一条，不等附件识别。消息带附件且 `media` 可用时，`recordArrival` 写入后和 `archiveIncoming` 定稿时都会调用 `processMessage`。它按消息对象复用到达时已开始的识别，结果写回入参。识别结束后，存档在后台按原时间戳补描述，再发 `inbound:message:archived`。补描述的这一笔记在本插件的在途写入里，停用时等它做完（识别随 media 停用中止时照中止时的样子补）；那一条在这之前已被删掉的不补、不发。

`archiveIncoming` 按消息种类定角色：代发任务（`triggerType: 'proactive'`）落成 `role: 'notice'`、`kind: 'cross-session-delegation'`；宿主通知（带 `hostNotice`）落成 `role: 'notice'`、`kind: 'host-notice'`，不带 `name`，元数据记通知的子类、id 与给界面的事实（见下段），`metadata.source` 照常写。宿主通知只归档 `content`：注入方包好的不可信段 `hostNotice.untrusted` 不写进消息也不写进 metadata。归档的 notice 在出口转成 system，之后这个房间每一轮都看得到，不可信段只能在注入的那一轮出现。其余入站消息落成 `role: 'user'`，入站带 `noticeType`（平台事件转成的入站，如戳一戳）时存档的 `kind` 记成它。三种都照常发 `inbound:message:archived`，下游按 `kind` 或 `hostNotice` 自行跳过。空闲开话题的提示（`triggerType: 'idle'`）不落档：它是写给模型的话，不是谁的发言，也不是要留档的事件；`recordArrival` 不记，`archiveIncoming` 回 `undefined`，都不发 `inbound:message:archived`，不论来源叫什么。agent 开轮或插入时交来这条进的那一轮，记新的一条时元数据另记回合 id 与进入方式（`TurnId`、`TurnEntry`）；没进一轮的（被触发判定或流控吞掉的、被放掉的）不记。

群里的话一到就记：agent 对有聊天窗口的会话里不带来源的话调 `recordArrival`，按上面的规则记下调用时它的样子（不等附件识别、不记回合；带附件的记下之后交给 media 开始识别），元数据另带 `Arrived`，把这一条的时间戳写在消息的 `recordedAt` 上，这时不发 `inbound:message:archived`。之后交给 `archiveIncoming` 的带着这个 `recordedAt` 时（同一个对象，或中间件换成的拷贝），存档按时间戳读回这一条，用 `replaceMessageAt` 定稿。记录未变时更新整条，改写过时保留实存的正文与附件清单，只更新其余元数据。两种情况都不带 `Arrived`（交到这里的都已判完）、不记回合，时间戳仍是到的时刻，不发 `memory:messages-rewritten`。存档用到达时写入的那家记忆定稿、另记与补描述，本插件在两次调用之间重载、从市场更新而原地换上新代码的同样。那家的登记撤回之后才定稿的（记忆提供者重载过，或换了一家），存档到此刻选中的那一家按时间戳找：正文与记下时一样的就是那一条，在它上面定稿；没有的照下面已被删掉的处理；同一时刻记着别的一条的报错，不动它。后台补描述途中撤回的不换，失败记告警。那一条已被删掉、改不到时（清了消息历史、删了会话；或不经清理链删了，按时间戳改到 0 条），进了一轮的（交来时给了回合）在它到的位置另记一条：时间戳就是那一条的，聊天记录照到的先后，同样不带 `Arrived`、不记回合；没进一轮的不另记，清掉的不写回来，回 `undefined`、不发事件。补完或另记的那一条（附件识别落定之后）发一次 `inbound:message:archived`：用户档案、关系图与判定的运行期自检各只见到一次，见到的是最终的样子；会话服务的时间线据它把到的时候推出的那一条换成最终的样子。向量记忆按进度读历史，可能在识别完成前就收录了不带 `Arrived` 的正文，收到定稿通知后按位置更新。没交给 `archiveIncoming` 的（相位里出错、挡下而没归档、agent 不在、按代号放掉、被逐条处理丢掉、所在的一轮被拦下）留着到的时候那一条，不发。`recordArrival` 没写成的不写 `recordedAt`，`archiveIncoming` 照没记过的记，位置是没写成时取的时间戳：之后到的话已经记下了，它照样排在前面。

读历史的一方按存下来的记录截（`Arrived` 只在还没判完的那一条上；agent 交给模型的上文跳过这一轮第一条输入之后带 `Arrived` 的，会话摘要的压缩停在最后一条回合记录的截断点之后第一条带 `Arrived` 的之前，见 schema-message 的 `afterCut`、`settledBefore`），插件重载、暂时不在、清了消息历史、删了会话都不留要补救的状态。

删过、不会再回来的会话（可选依赖 `session-manager` 的 `isRetired`）不往里添：往会话历史里添一条的入口（一到就记、补成最终样子时改不到另记的、影子归档、`saveMessage`、`recordOutbound`、`archiveNotice`、`backfillIncoming`）轮到写时问它，删过的不写、不发写完与归档的通知，`recordArrival` 不写 `recordedAt`、不识别，`archiveIncoming` 回 `undefined`，`archiveNotice` 回 `null`：删除的清理已经跑过或正在等着跑，写进去的之后没有谁再清。按时间戳改写已有的一条照常改。

归档文本是给模型看的。元数据按 schema-message 登记的键（`WellKnownMetadataKeys`，见 [schema-message 的「存档元数据的键」](../api/schema-message.md#存档元数据的键)）另记说话人（`Platform`、`UserId`、`Nickname`）、加了发送者前缀时用的标签（`SenderLabel`）、发言人自己写的话里 @ 的账号（`Mentions`，引用、附件描述与转发里的不算）、来源（`Source`）、宿主通知的子类、id 与给界面的事实（`HostNoticeKind`、`HostNoticeId`、`HostNoticeFacts`），给人看的那句文字对象（`Text`：平台事件合成的入站的 `IncomingMessage.text`、宿主通知的 `hostNotice.text`、`archiveNotice` 的 `text`，参数截到 200 字），以及给人看的三样：发言人写的话（`SpokenContent`，入站消息的 `content`，在与归档文本不同时记；附件描述补进正文时一并记下）、附件清单（`Attachments`，每项是种类、名字、地址与预处理识别出的描述 `description`，描述用了以前识别存下的另带 `descriptionReused`，识别过的（失败的也算）带识别的起止 `recognition`）与转发（`Forwards`，入站消息的 `forwards` 去掉展开的正文：id、事实与展开的起止 `expansion`；正文已按原位置拼进归档文本，不另存）。附件的地址先取它的 `data`：网址照记，里面的 `]` 写成 `%5D`（归档文本里的引用以 `]` 结束，两处写法相同），存储地址由 `storageRootOf` 按地址语法识别。`data` 不是地址时（内联数据、本机路径），按同样的规则取预处理时写在附件 `ref` 上的落盘地址（媒体识别存下上传的图片时写的）；附件描述里的引用不取：描述里有群友起的文件名，这份清单是附件判据认的系统记下的引用。两处都没有地址时省略 `ref`，仍记已有的描述，包括视频画面描述和音轨转写。会话服务回看历史与实时推送的提问取这三样。

记下时没有描述的附件（识别还没落定、不识别这一种，或提供描述的插件不在）在归档文本里写成它的引用，如 `[图片 | ref:<地址>]`、`[音频 | ref:<地址>]`，写在它的描述位上：读上文的一方看得到这里有个附件、按需看找得到它，入站和补记的识别落定后，存档按时间戳读出当前记录，只补仍无描述的附件，保留期间的正文和元数据改写。识别给的描述、转写与没识别成的说明写在引用后面，如 `[视频 | ref:<地址>] [画面] 海边`、`[音频 | ref:<地址>] [音频] 没有转写出文字，可能没有人声`；话里已带着这个地址的（图与文件的描述）不另写。正文经人改写时，存档在空着的引用处填入描述并保留引用，地址不明、没有引用的把识别结果追加到正文。地址同附件清单的取法；地址不明的（内联数据），与正文里已有它的引用的（适配器按消息段写下的，如 OneBot 的图）不写。

时间戳与写入的先后：同一会话里经本插件写进会话历史的各条时间戳各不相同，与记忆里这个会话已存着的各条也不同，按会话与时间戳认消息的下游（连对话回滚、补一条、向量记忆、会话服务的条目 id）因此分得开。每个会话一个时钟，四个写入口（`saveMessage`、入站记一条、`recordOutbound`、`archiveNotice`）共用，按宿主记（插件重载、从市场更新而原地换上新代码、删了会话都不归零；在一到就记下的那一条的位置另记的一条、没写成的入站再记的一条除外，见上）：想要的时间戳（`saveMessage` 是消息带的，`archiveNotice` 是选项里的；入站是收到的时刻 `receivedAt`，等过前面的指令、等过清空才记的也是，清空途中到的不早于会话记录上清空的时刻；没有的与出站取此刻）晚于这个会话上一条就照用，否则记成上一条加 1 毫秒；别的会话的时间戳不影响它。时钟每次启动从 0 起：每个会话在这次激活里头一次写进某一家记忆之前，读一次它在那一家里存着的最后一条，这个会话的时钟不低于它的时间戳，重启之前墙钟偏快、重启之后被校回时新写的照样排在已有的之后；存档按记忆服务的每次登记分别读下限，同名重新登记也重新读。读取失败时，下次写入再读。删了会话（`session:deleted`）时忘掉读过的下限，之后再写这个会话重新读；时钟不归零：之后的一代接着往后排，与删除之前的一代不会撞上同一个时间戳，删除之前一到就记下的话之后补的时候改不到新一代的哪一条。同一会话的各条按调用的先后写：接在前一条（连同它的 `message-archive:written` 派发）后面，轮到时才定下限、取时间戳、写进当时选中的那一家记忆，写完发 `message-archive:written`；前一条写失败不拦后一条。`recordOutbound` 的几条一起排进去。

补记漏掉的入站（`backfillIncoming`）的规则见 [services/message-archive.md](../services/message-archive.md) 的 `backfillIncoming`。交给识别的是调用时取走的一份拷贝（附件是那时的拷贝，描述位照交来的样子）；改写通知 `memory:messages-rewritten` 让会话服务换掉时间线上的那一条；补记的识别排成的一队记在本插件的在途写入里，停用时不再开始新的，等在识别的那一条落定。

出站消息记进会话历史只由本插件做（`recordOutbound`），所有平台一条规则：

- 不是她回复的文字（指令的回复、宿主提示等，`OutgoingMessage.source` 不是 `agent`）按 schema-message 的 `outboundMarkerMessage` 记一条事件标记，不进模型的上下文，会话服务据此在历史里还原成通知（指令的回复是 `command-reply`）。她的回复由 agent 存档，这里不记。
- 附件逐个记，不分来源、种类，也不分是否随她的回复发出（重发的、回复里转出的都记）。地址按 api-message-archive 的 `outboundAddress` 取：附件的 `ref`，没有时 `data` 是存储地址或网址的取 `data`。有地址的按 `outboundMediaMessage` 记：她发的（`source` 为 `agent`）是 `role: 'assistant'`，照常发 `assistant:message:archived`；插件发的是 `role: 'notice'`，进模型时是一条系统通知，不发这个事件。引用里网址的 `]` 同样写成 `%5D`；元数据带原样的地址（`SentRef`），文件的描述位写文件名、另带 `SentName`。没有地址的（data URL、`file://` 与本机路径）记成事件标记「[图片] 名字」一类（api-message-archive 的 `unaddressedText`，没有名字时只写种类），元数据带同一句的文字对象，按读者语言显示，内容本身不进历史。
- 每条记录（文字的事件标记、附件与没有地址的标记）的元数据带出站的 `Source`、`TurnId`、`CallId` 与 `ApprovalId`，都是有才记。要记的内容在调用时取走，调用之后对消息的改写不算。
- 图、音、视频的描述取附件带的，发出即记、不等识图。她发的网址图片与视频没带描述时，记完、这一条的 `assistant:message:archived` 派发完之后在后台调 `media` 的 `describeImage`（带 `background` 与这个会话：后台识别，用这个会话的后台识图模型，不识别时回空串、不补）/ `describeVideo`（带这个会话）（图片限时 25 秒，视频 30 秒；时限与本插件这次激活的中止信号一起交给识别，到时或停用时存档停止等待，随后返回的描述不写入），拿到描述后按时间戳读当前记录，经记忆的 `replaceMessageAt` 只补仍为空的引用，改到了就发 `memory:messages-rewritten`，向量记忆据此按带描述的正文重收录。`media` 不在时不补，也不报错；识图超时或失败记一条 warn，这一条保持不带描述。插件发的只记不识别。停用、停机时，开始关的那一刻监听与服务已撤、识图随中止信号停下，清理等已认领的子会话出站、已送达的出站记录与补描述落定：已经开始的写入写完，之后不再有写入。

谁来调：送达之后发 `outbound:delivered` 的适配器（如 onebot）由本插件监听它调，记录写失败时记一条 warn，不阻塞同一事件的其它监听；送达本身就是写进会话历史的适配器（WebUI）直接调、等它兑现，写失败时回执没发出。子会话没有窗口，任何适配器都不认领它的出站：本插件监听 `outbound:message`，还没人认领、会话记录有 `parentId` 的同步认领，记进子会话自己的历史即算送达。写入失败或排队期间子会话被删而跳过写入时，回执报未送达并说明原因。有窗口的会话没人认领时（适配器不在）照旧算没发出；会话管理不在时判不出是不是子会话，不认领。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-message-archive',
  displayName: '消息归档',
  subsystem: 'message',
  uses: {
    memory,
    media: optional(media),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    events,
    logger,
    lifecycle,
    config,
    provide,
    services,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

配置项由 `packages/plugin-message-archive/src/index.ts` 的 `configSchema` 声明。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `debugLogs` | boolean | `true` | 归档调试日志：记录图片解释完成和消息写入记忆等调试日志。 |

## 相关

- 服务契约 `@aalis/api-message-archive`：[services/message-archive.md](../services/message-archive.md)
- 底层存储 `memory` 服务：[api/api-memory.md](../api/api-memory.md)
- 附件识别 `media` 服务：[plugins/plugin-media.md](./plugin-media.md)
- 存储地址的语法：[concepts/storage-uri-grammar.md](../concepts/storage-uri-grammar.md)
- 消息到 LLM 的处理流水线：[concepts/message-llm-pipeline.md](../concepts/message-llm-pipeline.md)
