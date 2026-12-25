# message-archive 服务

## 1. 定位

把**原始入站消息流 + 我方出站富文本 + 平台 notice 事件**持久化成 `Message` 历史条目，写入底层 `memory` 服务，供后续上下文渲染、向量检索、引用回复反查、用户档案事实提取等场景消费。它是「消息文本最终成形（发送者前缀 / 引用回复 / 图片描述 / 附件名）」的**唯一烘焙入口**——预处理只写元信息，content 的拼接全在归档阶段一锤定音。

- 服务注册名：`'message-archive'`（描述符 `messageArchive`，消费方经 `messageArchive.use` 调用）
- 契约包：`@aalis/api-message-archive`
- 参考实现：`@aalis/plugin-message-archive`

`message-archive` 本身不持久化，它委派给 `memory`（必需依赖）。它是 `memory` 之上的「会话语义层」——把会话身份、附件描述、触发来源等烘焙进 `Message.content` 与 `metadata`，让 `memory` 这个纯 KV/向量层不必理解平台语义。

## 2. 契约

契约接口（`packages/api-message-archive/src/index.ts`）：

```ts
export interface MessageArchiveService {
  /** 写一条进会话历史，交回记下的那一条（带记下的时间戳）；删过的会话不写，交回 undefined */
  saveMessage(sessionId: string, message: Message): Promise<Message | undefined>;
  /** 话一到就记：记调用时的样子（不等附件识别）、不带回合、带 Arrived，时间戳写在消息的 recordedAt 上，带附件的记下之后交给媒体服务开始识别（不等它）；之后交来带这个 recordedAt 的消息时补这一条（不再带 Arrived） */
  recordArrival(message: IncomingMessage): Promise<void>;
  /** 把入站消息记成最终的样子；空闲开话题的提示（triggerType 为 idle）不落档，回 undefined */
  archiveIncoming(message: IncomingMessage, turn?: { turnId: string; entry: 'opened' | 'joined' }): Promise<Message | undefined>;
  /** 按送达的快照把出站消息记进会话历史，所有平台一条规则；全部记录写完才兑现，写失败时以原因拒绝 */
  recordOutbound(message: OutgoingMessage): Promise<void>;
  /** 平台 notice/事件入档（系统级条目，不会触发 agent 响应） */
  archiveNotice?(options: ArchiveNoticeOptions): Promise<Message | null>;
  /** 在指定会话最近 scanLimit 条历史中查找 metadata.messageId 命中的归档消息，缺省 scanLimit=100 */
  findByMessageId?(sessionId: string, messageId: string, scanLimit?: number): Promise<Message | null>;
  /** 补记会话里漏掉的入站消息：按各条的发送时间 at 插进历史、带 Backfilled，写进了的在交来的消息上写 recordedAt，写进了时发一次 memory:messages-inserted 与 history:changed；notice 记在最早一条之前；带附件的在后台逐条识别 */
  backfillIncoming?(
    sessionId: string,
    entries: ReadonlyArray<{ message: IncomingMessage; at: number }>,
    notice?: Omit<ArchiveNoticeOptions, 'sessionId' | 'timestamp'>,
  ): Promise<void>;
}
```

方法语义：

- **时间戳与写入的先后**：同一会话里经存档写进会话历史的各条时间戳各不相同，连对话回滚按时间戳删、补一条按时间戳认都靠这一点。每个会话一个时钟，四个写入口（`saveMessage`、`recordArrival` 与 `archiveIncoming` 记的新一条、`recordOutbound`、`archiveNotice`）共用（`archiveIncoming` 在一到就记下的那一条的位置另记的一条、没写成的入站再记的一条除外，见下）：想要的时间戳（`saveMessage` 是消息带的，`archiveNotice` 是 `options.timestamp`，`recordArrival` 与 `archiveIncoming` 是这条收到的时刻（schema-message 的 `receivedAt`，网关写）、不早于这个会话上次清空历史的时刻，`recordOutbound` 与没有的取此刻）晚于这个会话上一条、也晚于这个会话在记忆里存着的最后一条就照用，否则记成两者中较晚的加 1 毫秒：时间戳与记忆里已存着的也不同，宿主重启之前墙钟偏快、重启之后被校回时照样成立（参考实现每个会话在这次激活里头一次写进某一家记忆之前读一次它存着的最后一条）。别的会话的时间戳不影响这个会话：一个会话存着的最后一条晚于此刻时，只有这个会话之后各条排在它后面。同一会话的各条按调用的先后写进记忆：先调用的都写完、通知完才取时间戳写这一条，时间戳的先后就是调用的先后，存档重载之后写的也排在重载之前还没写完的后面；每写完一条发 `message-archive:written`（`{ sessionId, message }`，`message` 是写下的那一条），下一条等这次派发完才写，前一条写失败不拦后一条。入站的一条没写成的（如一到就记时存储出错），位置留给它：再记时（开轮时的 `archiveIncoming`，或又一次 `recordArrival`）用没写成时取的时间戳，之后到的话已经记下了也排在它后面；那个时间戳上已有一条（存储报了错、其实写进去了）时另取。旁观会话历史的一方（会话服务的时间线）按收到的先后就排出与历史相同的次序；只有另记的与再记的这两种时间戳可能早于已写下的，旁观的一方收到早于已收到的时间戳时按历史重排。监听方当场处理完，不要等同一会话的存档写入（会互相等住）。
- **删过的会话不写**：往删过、不会再回来的会话（[api-session-manager](../api/api-session-manager.md) 的 `isRetired`）里添的一条不写，不发 `message-archive:written`、`inbound:message:archived` 与 `assistant:message:archived`：删除的清理已经跑过或正在等着跑，写进去的之后没有谁再清。往会话历史里添一条的入口都按这一条（一到就记、补成最终样子时改不到另记的、被触发判定或流控吞掉时的影子归档、`saveMessage`、`recordOutbound`、`archiveNotice`）；轮到写时才问，排在同一会话前一条写入后面期间开始的删除也算。这时 `recordArrival` 不写 `recordedAt`，也不启动附件识别，`archiveIncoming` 回 `undefined`，`archiveNotice` 回 `null`。按时间戳改写已有的一条（补成最终样子、补描述）不添，照常改：改到的那一条随删除清掉。会话管理不在时没有删除，照常写。
- **随清空放掉的不写**：入站的一条到了之后，它所在的会话清掉过消息历史的（schema-message 的 `cleared`，网关写），`recordArrival` 与 `archiveIncoming` 往会话历史里添它时同样不写，交回的与上一条相同，也是轮到写时才看：清掉的不写回来。
- **`saveMessage`**（必需）：直写一条已成形的 `Message` 到指定会话。最薄的一层——时间戳按上一条的规则取，再转发给 `memory.saveMessage`。role 为 `assistant`、有正文且不带工具调用的落库后发 `assistant:message:archived`。用于写已成形的条目（如 agent 的回复、投递失败提示）。
- **`recordArrival`**（必需）：话一到就记。agent 的 `arrive` 对群里（有聊天窗口的会话）不带来源的话调它，网关过了指令相位、按到的先后交来，聊天记录因此按到的先后排。记的是调用时这条消息的样子：拼法与元数据同 `archiveIncoming`，但不等附件识别、不带回合，元数据另带 `Arrived`（schema-message）；落库后把这一条的时间戳写在消息的 `recordedAt` 上（schema-message，不落库、不进模型），这时不发 `inbound:message:archived`。之后交给 `archiveIncoming` 的带着这个 `recordedAt`（同一个对象，或中间件换成的拷贝）时补这一条、不另记；兑现之前交来的另记一条。有附件的消息只有记下之后才交给媒体服务的 `processMessage` 开始识别、不等它：图一到就开始识别，不管判定由哪个触发插件做；之后判定、输入阶段与 `archiveIncoming` 对同一条消息（同一个对象或它的展开拷贝）要识别结果时命中这一次。记过的（带 `recordedAt`）再交来，那一条还在就不另记，已被删掉（如清空了历史）的重新记：agent 停下时把还没进一轮的照到的样子记下，接连停下两次的只有一条。空闲开话题的提示不落档、不识别。
- **一到就记下的话与读历史的一方**：网关同一个会话交给 agent 的先后照到的先后（[gateway](./gateway.md)），读历史的一方只按存下来的记录截：交给模型的一轮上文跳过这一轮第一条输入之后带 `Arrived` 的各条（schema-message 的 `afterCut`：还在判定、排着或插进这一轮的话，它们作为输入交给模型）；改动已记下的历史的一方（会话摘要的压缩）停在最后一条回合记录的截断点之后第一条带 `Arrived` 的之前（`settledBefore`），免得把之后还要作为一轮的输入交给模型的话压进摘要。`Arrived` 只在还没判完的那一条上：交给 `archiveIncoming` 的都已判完（交给了她，或定了不交、只当上下文），补成最终的样子时不再带，读历史的一方照常读它；没交给 `archiveIncoming` 的（相位里出错、挡下而没归档、存档不在或补的那一笔写失败等）一直带着，截断点越过它之后照常读。存档重载、暂时不在、清了消息历史、删了会话都不留要补救的状态。
- **`archiveIncoming`**（必需，核心）：存档写入定稿后交回实际写入的那一条，不等附件识别。消息带附件且 `media` 可用时，存档调用 `processMessage`，复用到达时已开始的识别。识别结果写回入参。识别结束后，存档在后台按原时间戳补描述，再发 `inbound:message:archived`。存档停用时等待补写完成。补写前记录已删除的，不补写、不发事件。存档用 `@aalis/schema-message` 的 `buildIncomingContent` 拼接发送者前缀、原文、转发内容、引用回复和附件描述，说话人由本包的 `speakerOf` 给出。存档用 `extractMentions` 从发言人写的原文里抽取 @提及，记成 `Mentions`，并将会话身份写入 `metadata`。平台事件合成的入站带 `IncomingMessage.text` 时，存档把它记进元数据 `Text`（参数截到 200 字）。带 `noticeType` 时，存档把它记为 `kind`，保留 `role: 'user'`，供读历史的一方显示为通知。
  - 没经 `recordArrival` 记过的（含记失败的）记一条新的。给了 `turn`（agent 开轮或插入时给）时另记它进的这一轮：回合 id 与进入方式（`opened` 开轮、`joined` 插进在跑的一轮）记成登记的键 `TurnId`、`TurnEntry`；没进一轮的（被触发判定或流控吞掉的影子归档、被放掉的）不给。
  - 带 `recordedAt` 的（经 `recordArrival` 记过）按时间戳读回到达记录。存档对未改写的记录更新正文与元数据，对改写过的记录保留正文和附件清单，只更新其余元数据。读回与写入之间别处又改了这一条的，以这次写入为准。两种情况都通过记忆的 `replaceMessageAt` 写入，都不带 `Arrived`、不记回合，时间戳仍是到的时刻，不发 `memory:messages-rewritten`。那一条已被删掉时（清了消息历史、删了会话，按时间戳改不到），进了一轮的（给了 `turn`）在它到的位置另记一条，她回了的话问话也在：时间戳就是那一条的，聊天记录照到的先后，同样不带 `Arrived`、不记回合。删了会话时钟不归零，之后的一代各条的时间戳都在删除之前的一代之后，另记的一条不会撞上新一代的哪一条。没进一轮的（判下来不回的、被放掉的）不另记，清掉的不写回来：交回 `undefined`、不发 `inbound:message:archived`。

  空闲开话题的提示（`triggerType: 'idle'`）不落档：它是写给模型的话，不是谁的发言，也不是要留档的事件；回 `undefined`、不发事件，agent、流控与触发插件不必各自挡。
- **`recordOutbound`**（必需）：出站消息记进会话历史的唯一实现，所有平台一条规则。不是她回复的文字记成事件标记（`outboundMarkerMessage`）；附件逐个记、不分来源与种类，按有没有地址分（`outboundAddress`：`ref`，没有时 `data` 是存储地址或网址的取 `data`），有地址的按 `outboundMediaMessage` 记（她发的 role `assistant`，插件发的 role `notice`），元数据带 `SentRef`（文件另带 `SentName`），没有地址的（data URL、`file://` 与本机路径）记成事件标记「[种类] 名字」（`unaddressedText`）并带同一句的文字对象。每条记录带出站的 `Source`、`TurnId`、`CallId`、`ApprovalId`（有才记）。图、音、视频的描述取附件带的，发出即记、不等识图；参考实现给她发的、没带描述的网址图片与视频在后台补描述，补到后经 `memory.replaceMessageAt` 按时间戳改写那一条并发 `memory:messages-rewritten`。全部记录写完才兑现（不等后台的识图），写失败时以原因拒绝，已写成的几条不撤回。要记的内容在调用时同步取走：调用之后对消息的改写不算，调用方不必另做快照。
- **`archiveNotice?`**（可选）：把平台 notice/事件（禁言、撤回、入群等）作为 `role:'notice'` 系统条目入档，`kind` 取 `noticeType`。正文去掉首尾空白后为空或会话已删除时，服务跳过写入并返回 `null`。
- **`findByMessageId?`**（可选）：按平台侧 `messageId` 在完整历史（含压缩归档掉的）最近 `scanLimit`（夹取 1..2000，缺省 100）条里从新往旧反查归档原文，命中我方已烘焙的富文本（含图片描述）。未命中返回 `null`。引用反查用缺省窗口，撤回通知找被撤回的那条时传 2000。
- **`backfillIncoming?`**（可选）：补记一个会话里漏掉的入站消息（如平台适配器从平台取回的、断开期间或收到了却没能记下的）。服务在写下消息的记忆提供者中补描述。各条按它的发送时间 `at`（毫秒）插进会话历史里它该在的位置，正文与元数据同 `archiveIncoming` 记的新一条（不记回合），另带 `Backfilled`（schema-message）。不发 `message-archive:written` 与 `inbound:message:archived`（用户档案会把入站归档通知当成一次互动），写进了至少一条时发一次 `memory:messages-inserted`（api-memory），带真写下的各条（含那条通知）的时间戳，向量记忆据此收录；再发一次 `history:changed`，会话服务据此让客户端重新取快照。写进了的，在交来的那条 `message` 的 `recordedAt` 上写下它的时间戳。后续写入失败时，存档仍为已写入的部分发通知并安排补描述，再把错误交给调用方，没有 `recordedAt` 的就是没写进的。给了 `notice`（如补到了上限、更早的没有补上）时在补进的最早一条的前一毫秒记这条通知，记法同 `archiveNotice`，不带 `Backfilled`；`entries` 为空时什么都不记。带附件的写进之后在后台交给媒体服务识别（api-media 的 `processMessage`；交给它的消息带着写下的时间戳 `recordedAt`，识别读的前文截到这一条之前），识别落定之后按时间戳把那一条补成带描述的样子（记忆的 `replaceMessageAt`），改到了发 `memory:messages-rewritten`，那一条已不在的不补；补记的各条不论在哪个会话，一条识别落定了才开始下一条（补回来的可能有几百条，每张图一次识图模型调用，不一下子都开始），兑现不等识别。存档从 `at` 起逐毫秒顺延，避开本会话已存消息及待定稿、待补描述的消息占用的时间戳。同一毫秒的几条按交来的先后排（通知在各条之前）；补进的晚于这个会话的时钟时把时钟抬到最晚的那一条，之后写的排在它后面。排在这个会话的写入里，删过的会话不写（同别的入口）。不去重：历史里已有的由调用方挡掉。

重要类型（同文件）：

- `ArchiveNoticeOptions`：`sessionId` / `noticeType` / `content` 必填（`content` 为人类可读描述，作为 `notice` 消息正文写入）；`text?` 是给人看的那句（文字对象，`content` 写它按原文渲染的整句），记成元数据 `Text`，界面按读者语言显示；`subType` / `platform` / `userId` / `targetId` / `groupId` / `operatorId` / `timestamp` / `data` 可选，`data` 整体透传进 `metadata`。字段语义对齐 OneBot v11/v12 notice 规范。
- `Message`（来自 `@aalis/schema-message`，`packages/schema-message/src/index.ts`）：`role` + `content: string | null` + 可选 `name` / `kind` / `timestamp` / `metadata`。
- `inbound:message:archived` 事件 payload（`packages/schema-message/src/index.ts`）：`{ sessionId, incoming: IncomingMessage, archivedMessage: Message & { timestamp: number } }`。注意 `archivedMessage.content` 可能已不同于 `incoming.content`（已烘焙）。`archiveIncoming` 把一条入站记成最终的样子时发一次（记的新一条、补完或另记的那一条；附件识别没落定的，落定之后补上描述时发）；同一条消息只交给它一次（没交给 agent 的由网关交：相位里不回、照样留下的与叫停时放掉的；交给 agent 的由 agent 交）。`recordArrival` 记下时不发；一到就记下、之后没交给 `archiveIncoming` 的（相位里出错、挡下而没归档、agent 不在、按代号放掉、被逐条处理丢掉、所在的一轮被拦下、agent 停下之后没有再交的）不发，聊天记录里留着到的时候那一条。判定的运行期自检、用户档案与关系图的计数据此各只见到一次，见到的是最终记下的样子。向量记忆从历史收录消息，若已收录识别完成前的正文，收到定稿通知后按原位置更新。

> `@aalis/api-message-archive` 是契约包（keywords 含 `aalis-api`），导出类型、`messageArchive` 描述符（`defineService<MessageArchiveService>('message-archive')`）、入站正文的说话人 `speakerOf` 与 `recordOutbound` 记法里的两样：`outboundAddress(att)`（出站附件的地址，没有时 `undefined`）与 `unaddressedText(att)`（没有地址的附件记成的那一句，文字对象）。发送前要改写 `data` 的适配器（如 onebot 换成自己落盘的副本）先按 `outboundAddress` 把原来的地址留在 `ref` 上。运行时服务由 `plugin-message-archive` 提供。

**归档正文**：`incomingContent(incoming, { sessionManager?, authority? })` 交回一条入站消息此刻的归档正文：发送者前缀按下面的 `speakerOf`，附件按 `archivedDescriptions`，拼法是 schema-message 的 `buildIncomingContent`。触发判定（plugin-trigger-laya 发给侧车的当前消息）与 agent 给没有归档的输入自己拼的当轮正文都用它，看到的与存档逐字一致。附件的部分另有四个函数，存档补描述时用：`archivedAttachments(incoming)` 是记进元数据的附件清单（地址取 `data`，内联数据与本机路径取 `ref`），`archivedDescriptions(incoming, attachments)` 是带上引用的描述位，`attachmentPointer(attachment, desc?)` 把一个附件写成引用，`withPointer(attachment, text)` 在描述前面带上引用。

**发送者前缀**：`speakerOf(incoming, { sessionManager?, authority? })` 给出入站正文前缀里的说话人（交给 `buildIncomingContent`）。两个服务按调用方可选依赖的在场情况给，依次：

1. 带 `source` 的（子代理、定时任务、工作流、宿主通知、平台事件合成的通知等内部注入）不给：不是任何人的发言；
2. 根会话的受众只有 owner（api-session-manager 的 `roomClass` 为 `owner-only`：owner 自己的 IM 私聊，WebUI、终端与第三方客户端建的会话）时不给；
3. 从别的平台往房间里插话（入口平台不是根会话的出生平台，如 owner 从 WebUI 往群里发）、发言者是 owner 时，给 owner 在出生平台登记的账号（权限服务的 `ownerOn`，前缀写成 `[账号]: `，没有昵称），没登记时给这条消息自己的身份；
4. 其余给这条消息自己的昵称与账号。

会话管理不在时第 2、3 条判不出，按第 4 条（WebUI 的消息也带 `[console]: `）；权限服务不在时没有人是 owner。加了前缀时，存档把这次用的标签记进元数据的 `SenderLabel`：把归档文本重排给模型或界面看的一方（向量记忆的召回片段、跨会话历史、OneBot 的撤回摘录与引用反查）按它用 schema-message 的 `stripSenderPrefix` 或 `archivedLine` 去掉这一层（owner 从别的平台插话时前缀写的是 owner 在出生平台登记的账号，与这条消息自己的身份不同；正文自己以 `[..]: ` 开头的不动）。

## 3. 谁提供 / 谁消费

**提供方**：`@aalis/plugin-message-archive`，在 `apply` 末尾 `provide.use(messageArchive, service)`（`packages/plugin-message-archive/src/index.ts`）。manifest 见 `package.json` 的 `aalis.service.provides: ['message-archive']`。

**典型消费点**（`plugin-agent` 把它列为 `required`；其余调服务的都列为 `uses optional`，先看 `messageArchive.present` 再经 `messageArchive.use` 调用）：

- `plugin-agent`：主链路。群里（有聊天窗口的会话）不带来源的话在网关交来 `arrive` 时经 `recordArrival` 一到就记；输入在进入一轮时经 `archiveIncoming` 归档（没一到就记过的带回合 id 与进入方式，一到就记过的补成最终的样子），禁言与全部停止放掉的在那一轮收尾时归档（不带回合 id，还没交给它的由网关经 `archiveIncoming` 归档；会话删除与清消息历史放掉的不归档，消息历史没清成的除外），停下时还没进一轮的经 `recordArrival` 照到的样子记下、由网关再交，并用 `saveMessage` 回档 assistant 产物（`packages/plugin-agent/src/index.ts`）。
- `plugin-adapter-onebot`：`archiveNotice` 入档群事件；`findByMessageId` 反查引用原文与被撤回的原文；`saveMessage` 入档投递失败提示（一处）；`backfillIncoming` 补记从实现端取回的、断开期间或收到了却没能记下的消息。
- `plugin-gateway`：她发进房间的消息没有适配器接手时，`saveMessage` 入档投递失败提示。
- `plugin-subagent`：停下的子代理不为自己后台任务的结束通知开轮，拦下的这一条经 `archiveIncoming` 入档。
- `plugin-gateway`：没交给 agent 而要留在历史里的入站消息做 **shadow 归档**，一到就记过的只补那一条。有两种：被流控、触发判定「吞掉」的与被封禁的人说的（各插件经相位数据的 `keep` 交来，见 [api-gateway](../api/api-gateway.md#关键类型)），叫停时放掉的。
- `plugin-webui-server`：发往 WebUI 自己会话的出站消息经 `recordOutbound` 记进历史，记成了回执才算送达（WebUI 的收件箱就是会话历史）。
- `plugin-memory-summary`：`saveMessage` 写摘要条目（`plugin-memory-summary/src/index.ts`）。
- `plugin-user-profile`：不直接调服务，而是监听 `inbound:message:archived` 事件做后台事实提取。

## 4. 写一个 provider

最小必须实现：`saveMessage` + `recordArrival` + `archiveIncoming` + `recordOutbound`。可选：`archiveNotice`（不实现则 OneBot 等 `if (!archive?.archiveNotice) return;` 静默跳过）、`findByMessageId`（不实现则引用反查回退到平台重新拉取）、`backfillIncoming`（不实现则 OneBot 连上之后不补存档）。消费方一律先判 `archive?.method` 再调，所以漏实现可选方法不会崩，只是降级。

依赖：归档必须落到某个持久层。参考实现用 `memory`（`required`）+ `media`（`optional`，仅做附件识别）。

入站正文的发送者前缀照参考实现调 `speakerOf`、附件按 `archivedDescriptions`，再交给 `buildIncomingContent`（即 `incomingContent`）：触发判定拼的当前消息按同一规则，两边不一致时判定看到的与历史里存下的那条不同。加了前缀时记下 `SenderLabel`，否则读的一方去不掉前缀；`Mentions` 用 `extractMentions` 从入站消息的 `content` 抽。空闲开话题的提示（`triggerType: 'idle'`）回 `undefined`、不落档。

时间戳照参考实现由四个写入口共用的时钟给（见 §2）：撞了的话连对话回滚按时间戳会多删，按时间戳补一条会补错。`recordArrival` 记下之后把时间戳写在消息的 `recordedAt` 上；`archiveIncoming` 拿到带 `recordedAt` 的消息时按时间戳补那一条（记忆的 `replaceMessageAt`），不另记：另记的话聊天记录里同一句话有两条。删了会话时钟不归零：删除之前一到就记下、之后才补的话按时间戳改不到新一代的哪一条。记下时不发 `inbound:message:archived`，记成最终的样子时才发：用户档案、关系图和判定的运行期自检各只见到一次，见到的是最终的样子。

出站：参考实现另监听两个事件，替换实现要同样做（见下面的骨架），否则房间与子会话里发出的消息不落库，只在实时推送里：

- `outbound:delivered`：适配器送达之后发的快照，调 `recordOutbound` 记进会话历史，写失败记 warn，不阻塞同一事件的其它监听。
- `outbound:message`：子会话没有窗口，任何适配器都不认领它的出站。还没人认领（`delivery` 未设）、会话记录有 `parentId` 的同步认领，写入历史后回 `ok: true`。写入失败或排队期间子会话被删而跳过写入时，回 `ok: false` 并说明原因。会话管理不在时判不出，不认领。

下面的服务清单与示例中 `export default definePlugin` 的 `uses` 和 `provide.use` 一致。

```jsonc
// package.json
{
  "aalis": {
    "service": {
      "required": ["provide", "events", "logger", "memory"],
      "optional": ["session-manager"],
      "provides": ["message-archive"]
    }
  }
}
```

下面的骨架假定记忆提供者固定，入站只演示无附件、到达记录未经改写的情况。保留改写和补描述的规则见第 2 节。支持切换时，写入与后续改写还需固定同一次登记，见第 5 节。

```ts
import { events } from '@aalis/api-events';
import { memory, readRecent } from '@aalis/api-memory';
import { messageArchive, outboundAddress } from '@aalis/api-message-archive';
import type { MessageArchiveService } from '@aalis/api-message-archive';
import { sessionManager } from '@aalis/api-session-manager';
import { definePlugin, logger, optional, provide } from '@aalis/core';
import {
  type IncomingMessage,
  type Message,
  type OutgoingMessage,
  outboundMarkerMessage,
  outboundMediaMessage,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';

export default definePlugin({
  name: '@aalis/plugin-my-archive',
  uses: { provide, events, logger, memory, sessionManager: optional(sessionManager) },
  apply({ provide, events, logger, memory, sessionManager }) {
    type Stamped = Message & { timestamp: number };
    // 每个会话一个时钟，四个写入口共用：同一会话里各条时间戳各不相同，也不与记忆里已存着的相同（回滚按时间戳删，补一条按时间戳认）
    const clocks = new Map<string, number>();
    const stamp = (sessionId: string, wanted = Date.now()) => {
      const at = Math.max(wanted, (clocks.get(sessionId) ?? 0) + 1);
      clocks.set(sessionId, at);
      return at;
    };
    // 时钟每次启动从 0 起：每个会话头一次写之前读一次它存着的最后一条，这个会话的时钟不低于它（示例只用一份固定的记忆，参考实现按服务的每次登记分别记）。
    // 删会话时忘掉下限、时钟不归零：之后的一代接着往后排，删除之前一到就记下的话之后补的时候改不到新一代的哪一条
    const floors = new Map<string, Promise<void>>();
    function floorOf(sessionId: string): Promise<void> {
      const floor =
        floors.get(sessionId) ??
        readRecent(memory.use, sessionId, 1).then(({ messages }) => {
          for (const { timestamp } of messages)
            clocks.set(sessionId, Math.max(clocks.get(sessionId) ?? 0, timestamp ?? 0));
        });
      floors.set(sessionId, floor);
      return floor;
    }
    events.use.on('session:deleted', sessionId => void floors.delete(sessionId));
    // 同一会话的各条按调用的先后写：接在这个会话最后一次写入（连同它的 message-archive:written 派发）后面，轮到时才取时间戳；
    // 给了 at 的（补一到就记下的那一条、它已被删掉时）用它，不取
    const writing = new Map<string, Promise<unknown>>();
    // 删过的会话不写，随清空放掉的入站（incoming 的 cleared）也不写：轮到写时问，交回 undefined
    function write(
      sessionId: string,
      message: Message,
      { wanted, at, incoming }: { wanted?: number; at?: number; incoming?: IncomingMessage } = {},
    ) {
      const done = (writing.get(sessionId) ?? Promise.resolve()).then(async () => {
        const retired = sessionManager.present && sessionManager.use.isRetired(sessionId);
        if (retired || incoming?.cleared) return undefined;
        await floorOf(sessionId);
        const stored: Stamped = { ...message, timestamp: at ?? stamp(sessionId, wanted) };
        await memory.use.saveMessage(sessionId, stored);
        await events.use.emit('message-archive:written', { sessionId, message: stored });
        return stored;
      });
      writing.set(sessionId, done.catch(() => {}));
      return done;
    }
    const arrived = { [WellKnownMetadataKeys.Arrived]: true };
    // 入站想要的时间戳：收到的时刻，不早于上次清空历史；没经网关进来的取此刻
    function arrivedAt({ sessionId, receivedAt }: IncomingMessage): number {
      const session = sessionManager.present ? sessionManager.use.getSession(sessionId) : undefined;
      return Math.max(receivedAt ?? Date.now(), session?.historyClearedAt ?? 0);
    }

    // 入站记成最终的样子了：发 inbound:message:archived，每条一次
    function announce(incoming: IncomingMessage, archivedMessage: Stamped): void {
      events.use
        .emit('inbound:message:archived', { sessionId: incoming.sessionId, incoming, archivedMessage })
        .catch(err => logger.use.debug(`inbound:message:archived 分发失败: ${err}`));
    }

    async function recordOutbound(msg: OutgoingMessage, delivering: boolean) {
      // 要记的内容在第一次等待之前取走：调用之后对消息的改写不算
      const { sessionId } = msg;
      const marker = outboundMarkerMessage(msg);
      const records: Message[] = marker ? [marker] : [];
      for (const att of msg.attachments ?? []) {
        const address = outboundAddress(att);
        // 没有地址的：参考实现记成事件标记，正文是 unaddressedText(att)；另有 Source、TurnId、CallId、ApprovalId，见契约说明
        if (address === undefined) continue;
        const desc = att.kind === 'file' ? att.name : att.description;
        const sent = outboundMediaMessage(att.kind, address, { desc, source: msg.source });
        records.push({ ...sent, metadata: { [WellKnownMetadataKeys.SentRef]: address } });
      }
      // 同时排进这个会话的写入，夹不进别的写入
      const stored = await Promise.all(records.map(entry => write(sessionId, entry)));
      if (delivering && stored.includes(undefined)) throw new Error('子会话已删除，消息未送达');
    }

    const service: MessageArchiveService = {
      async saveMessage(sessionId, message) {
        return write(sessionId, message, { wanted: message.timestamp });
      },
      async recordArrival(incoming: IncomingMessage) {
        // 空闲开话题的提示不落档。记下时不发 inbound:message:archived
        if (incoming.triggerType === 'idle') return;
        // 记过的：那一条还在就不另记，已被删掉的重新记
        const { sessionId, recordedAt: at } = incoming;
        if (at !== undefined && (await memory.use.getMessagesBySessionRange(sessionId, at, at)).length > 0) return;
        const entry: Message = { role: 'user', content: incoming.content, metadata: arrived };
        const stored = await write(sessionId, entry, { wanted: arrivedAt(incoming), incoming });
        if (!stored) return; // 会话删过、历史清空过的不记、不识别
        incoming.recordedAt = stored.timestamp;
      },
      async archiveIncoming(incoming: IncomingMessage, turn) {
        if (incoming.triggerType === 'idle') return undefined;
        const { sessionId, content, recordedAt } = incoming;
        const entry: Message = { role: 'user', content };
        let message: Stamped | undefined;
        if (recordedAt === undefined) message = await write(sessionId, entry, { wanted: arrivedAt(incoming), incoming });
        else {
          // 这里只演示到达记录未改写时的整条替换。记录已删除时，进了一轮的在原位另记
          const replaced = await memory.use.replaceMessageAt(sessionId, recordedAt, content, {});
          if (replaced > 0) message = { ...entry, timestamp: recordedAt };
          else if (turn) message = await write(sessionId, entry, { at: recordedAt, incoming });
        }
        if (!message) return undefined; // 删过的会话不记，清掉的又没进一轮的不写回来
        announce(incoming, message);
        return message;
      },
      recordOutbound: msg => recordOutbound(msg, false),
    };

    provide.use(messageArchive, service);
    // 适配器送达之后发的快照记进会话历史
    events.use.on('outbound:delivered', msg => {
      service.recordOutbound(msg).catch(err => logger.use.warn(`出站消息没能记进会话历史: ${err}`));
    });
    // 子会话没人认领的出站由存档认领
    events.use.on('outbound:message', msg => {
      if (msg.delivery || !sessionManager.present) return;
      if (!sessionManager.use.getSession(msg.sessionId)?.parentId) return;
      msg.delivery = recordOutbound(msg, true).then(
        () => ({ ok: true as const }),
        error => ({ ok: false as const, error: String(error) }),
      );
    });
  },
});
```

注册要点（参考 `docs/concepts/service-model.md`）：

- `priority`：默认 `0`。要覆盖内置归档实现取更高值（数字越大越优先，含义自行记载）。同名竞争时消费方选中哪一家按本插件偏好 > 全局偏好 > priority > 位次。
- `entryId`：单实例服务无须分桶；若一个插件按子来源拆多个归档实例，用 `entryId: '${lifecycle.use.id}/${sub}'`（见 `docs/concepts/manifest-metadata.md`）。
- `label`：可选展示名，便于 WebUI 服务面板辨识。

## 5. 标准消费姿势

`messageArchive.use`、`memory.use` 是活的业务句柄，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。参考实现写入时取 `memory.list()` 中选中条目的 `use`，用它读时间戳下限、写入与后续改写。同名重新登记后，存档在首次写入该会话之前重新读下限。入站定稿、原位另记和补描述都用到达时的登记。那次登记撤回之后才定稿的（记忆提供者重载过，agent 停下时记下的话回来后再交；或换了一家），改用此刻选中的登记：在那里按时间戳读，正文与记下时一样的就是那一条，在它上面定稿；没有的照已被删掉处理（进了一轮的在它到的位置另记，没进一轮的不写）；同一时刻记着别的一条的报错、不动它。后台补描述途中撤回的不换，失败记告警。消费方使用可选依赖时先看 `present`。

```ts
if (!messageArchive.present) return;        // 服务缺失：优雅降级，不要抛
await messageArchive.use.archiveIncoming(message);
```

- 存档只是增强时把 `message-archive` 放进 `uses` 的 optional，缺失时降级而非崩溃；关闭时还要靠它写下东西的（如 agent 的停下标记与回合记录）声明成 required，提供者等消费方关完才开始关。
- 调可选方法先判存在：`if (archive?.archiveNotice)` / `if (archive?.findByMessageId)`（`plugin-adapter-onebot/src/index.ts`）。
- 适配器已送达的消息归档失败时，存档记一条警告。管理界面和子会话靠写入历史完成送达，写入失败时投递回执报失败。

详见 `docs/concepts/lazy-service-access.md`。

## 6. 归档的次序（重点）

聊天记录按时间戳排。经存档写下的各条时间戳各不相同（§2），同一会话里按调用的先后递增：`saveMessage`、`recordArrival`、`recordOutbound` 与 `archiveNotice` 按调用的先后排，`archiveIncoming` 记新的一条时按调用的那一刻排（不等附件识别），补一到就记过的那一条时不改时间戳，那一条已被删掉、在它到的位置另记时用它的时间戳；一到就记时没写成的，再记时用没写成时取的时间戳。几个调用方并发写同一会话时，次序就是各自调用的先后；同一会话的写入与 `message-archive:written` 也按这个先后（§2），存储写得慢的一条不会被后调用的赶到前面。

主链路分两种：

- 群里（有聊天窗口的会话）不带来源的话由 agent 的 `arrive` 经 `recordArrival` 一到就记：网关过了指令相位就交来，记完才往下判，聊天记录按过指令相位的先后排，与触发判定等了多久、什么时候进一轮无关。之后它进了一轮、被吞掉或被放掉时只补那一条，位置不变；排着、还没进一轮的已在历史里。
- IM 房间以外的会话（WebUI 与终端客户端的会话、子会话等）里的话与带来源的注入由 `plugin-agent` 的通道层在进入一轮时归档（`packages/plugin-agent/src/index.ts`）：每个会话同一时刻最多一轮，开轮的在 `agent:turn:before` 的默认动作里等这一批逐条处理完之后按入队先后逐条归档，插进来的在插入点逐条归档，禁言与全部停止放掉的在这个会话在跑的一轮收尾时按先后归档，归档完这一轮才落定，还没交给它的由网关归档（会话删除与清消息历史放掉的不归档）；agent 停下时还没进一轮的那时照到的样子记下（`recordArrival`），网关再交、进了一轮时补成最终的样子。agent 在一个会话里的写入（这些输入、工具调用组、回复）都在这一轮的流程里依次发生，不交错；这些输入的存档次序因此与当时发给模型的次序一致，排着、还没进一轮的不在历史里。

> ⚠️ **注意：工具执行当中的写入落在她的工具调用组中间。**
> agent 发出调用时先写下带调用的那条回复，这一批工具都返回之后才写下结果。这期间写进存档的，即经工具发出的文件、群里一到就记的话，以及旁路的 shadow 归档另记的一条（网关交给 `archiveIncoming`，见 `plugin-gateway/src/index.ts`；一到就记过的只补那一条，不另记），时间戳落在调用与结果之间。
>
> 读历史的各方（agent 装载历史、会话服务的时间线、记忆摘要）按 schema-message 的 `groupToolCalls` 归组，夹在工具调用组中间的消息挪到组后。

## 7. 能力 / 风险 → 影响

- **跨会话隔离**：`sessionId` 是唯一隔离维度，provider 必须严格按 `sessionId` 分桶落库，绝不能把 A 会话的消息写进 B。`triggerType: 'proactive'` 的代发任务（如工作流的 agent 节点）被特殊标成 `role:'notice'` + `kind:'cross-session-delegation'`，避免目标会话回看历史时把派发任务误读为「曾有用户说过」。宿主通知（带 `hostNotice`）同理标成 `role:'notice'` + `kind:'host-notice'`，且只归档 `content`：注入方包好的不可信段 `hostNotice.untrusted` 不写进消息与 metadata，provider 也不得把它落库。
- **审计溯源**：`archiveIncoming` 把 `triggerType` / `source` 写进 `metadata`（schema-message 登记的键 `TriggerType`、`Source`），用于区分真实用户消息 vs 系统注入，也是事后审计「agent 在某群做过什么」的依据。provider 应保留这些字段。
- **本服务无 authority/SSRF/沙盒语义**：它不发起网络请求、不做权限判定。但若你的归档实现要落到外部存储，写文件请走 `storage` 的 `'<root>:/path'` 文法（注意 storage 不是沙箱，见 `docs/concepts/storage-uri-grammar.md`），下载远端资源请走网络服务的 `fetchUntrusted`（SSRF 防护，见 `docs/concepts/security-model.md`）。
- **附件富信息**：`archiveIncoming` 是把图片/语音/视频描述合入对话文本的入口（`recordArrival` 只拼到的那一刻已有的描述；识别在它记下之后开始，`archiveIncoming` 在识别落定之后补上描述），归档文本给模型看。没有描述的附件在参考实现里写成它的引用，识别落定之后补上识别的结果（见 [plugin-message-archive](../plugins/plugin-message-archive.md)）。发言人自己写的话、附件清单与随附的转发另记在 `metadata` 里（schema-message 登记的键 `SpokenContent`、`Attachments`、`Forwards`，见 [schema-message 的「存档元数据的键」](../api/schema-message.md#存档元数据的键)）：发言人写的话在与归档文本不同时记；附件清单记种类、名字、地址与预处理识别出的描述，地址怎么取、转发记什么见 [plugin-message-archive](../plugins/plugin-message-archive.md)。会话服务回看历史与实时推送的提问取这三样，附件描述（含文件读取插件内联的全文）不进气泡。

## 8. 交叉链接

- 概念：[服务模型](../concepts/service-model.md)、[懒服务访问](../concepts/lazy-service-access.md)、[manifest 元数据](../concepts/manifest-metadata.md)、[消息-LLM 管线](../concepts/message-llm-pipeline.md)、[安全模型](../concepts/security-model.md)、[storage URI 文法](../concepts/storage-uri-grammar.md)
- 核心：[service](../core/service.md)、[context](../core/context.md)、[events](../api/api-events.md)、[types](../core/types.md)
- 相关服务/契约：`@aalis/api-memory`（落库后端与 `memory:messages-rewritten` 改写通知）、`@aalis/api-media`（附件识别与补描述）、`@aalis/schema-message`（`Message` / `IncomingMessage` / `OutgoingMessage` / `WellKnownKinds` / `outboundMediaMessage` / `inbound:message:archived` 与 `outbound:delivered` 事件）
