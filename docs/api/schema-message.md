# schema-message — 平台消息数据契约

**包名**：`@aalis/schema-message`  
**源码**：`packages/schema-message/src/index.ts`  
**实现**：由各 adapter 直接 emit；本包不提供 service

## 概述

定义 `IncomingMessage` / `OutgoingMessage` / `StreamChunkMessage` 以及 LLM 协议层 `Message` —— Aalis 平台 adapter 层（OneBot / WebUI）与编排层之间的消息边界。平台语义（Incoming/Outgoing）与 LLM 协议层 `Message` 同包、严格区分。

`Message.replay`（类型 `ProviderReplay { format: string; data: unknown }`）是服务商在一次回复里交出、要随这条 assistant 消息原样带回同一个服务商的数据，如带签名的思考块。`format` 由写它的服务商定：认得它的服务商按 `data` 还原这次回复、不再看消息的正文与工具调用，别的服务商忽略；调用方不解读 `data`，要让服务商看到改过的正文或工具调用时去掉它（断在半路的参数换成 `{}` 的不用去，见 [api-llm](./api-llm.md) 的「要带回的数据」），存不存由调用方定。

## IncomingMessage 关键字段

```ts
interface IncomingMessage {
  content: string;                     // 正文；随消息转发来的聊天记录在这里只留占位，展开在 forwards
  said?: string;                       // content 里发言人亲手写的字，名字检测与禁言关键词只看它；适配器往 content 里写了别的（名片、附件引用与文件名、分享标题，或整条是平台事件合成的）就要给，一个字都没写的给空串；没给时 content 整个都是他写的
  sessionId: string;
  platform: string;
  userId?: string;
  nickname?: string;
  messageId?: string;                  // 平台侧消息 id（如 OneBot 的 message_id），存档记成 MessageId，引用回复据此反查归档原文
  attachments?: MessageAttachment[];   // 多模态附件的唯一入口，各平台适配器都只填它
  _attachmentDescriptions?: Array<string | undefined>; // 预处理时各插件给自己负责的附件写的文本描述，按 attachments 下标对齐
  sessionType?: string;                // 平台类型名：适配器在 PlatformAdapter.sessionTypes 里声明的类型之一，会话管理建档时按它记下聊天窗口；不带时平台声明了多方类型的按其中第一个、多方，只声明了一对一类型的按第一个，没声明的按 private、一对一
  selfId?: string;                     // 收到这条消息的机器人账号（平台给出时由适配器填，如 OneBot 的 self_id）
  source?: string;                     // 系统侧注入者标识；真人消息不设。带 source 即内部注入（不经触发策略、不过冷却、不过指令解析，不进长期记忆），各自成一轮、不与别的输入叠加
  arrival?: number;                    // 到达序号：网关在入站相位之前打的，这次运行内递增，用于日志关联，不落库、不进模型
  receivedAt?: number;                 // 收到的时刻：网关打到达序号时一起写，存档按它给时间戳；没一到就记的输入以它为位置（placeOf）；不进模型
  takenAsCommand?: true;               // 在指令相位里处理掉了（指令、审批的应答、意图确认的回复），不进会话历史：网关写，收件的平台适配器据此认得它收到过；不落库、不进模型
  cleared?: true;                      // 到了之后，它所在的会话清掉了消息历史：网关写，不再开轮，消息存档不再写进历史；不落库、不进模型
  recordedAt?: number;                 // 一到就记下的那一条的时间戳：存档的 recordArrival 写，读历史的一方据此认出这一轮的输入，agent 据此确定截断点；不落库、不进模型；存档补记的各条写进之后同样写上
  handedOver?: number;                 // 交接完的时刻：进了 agent 的通道（agent 写），或网关处理完没进通道（网关写）；之前还在路上，存了附件的写入方清理时不删；不落库、不进模型
  ownerApproved?: boolean;             // 注入方声明：文字算作 people（建立它的人）亲手写的，带 source 的注入只有它过指令解析，见下文
  groupName?: string;
  groupId?: string;                    // 多方聊天窗口的 id（如 OneBot 的群号，频道为 `<guild>:<channel>`）
  senderRole?: 'owner' | 'admin' | 'member'; // 群聊中发送者在群内的角色
  senderTitle?: string;                // 群聊中发送者的专属头衔
  selfRole?: 'owner' | 'admin' | 'member';   // 群聊中机器人自己在群内的角色，适配器查询后填
  selfTitle?: string;                  // 群聊中机器人自己的专属头衔
  replyTo?: { messageId; content?; userId?; nickname? };
  forwards?: ForwardedChat[];          // 随这条消息转发来的聊天记录，按在正文里出现的先后，见下文
  noticeType?: string;                 // 非消息事件，如 poke / group_upload；存档记成消息的 kind
  noticeTargetIsSelf?: boolean;        // poke 是否指向机器人；false 按未点名互动判断，省略沿用戳机器人的语义
  text?: TextRef;                      // 平台事件合成或转成的入站给人看的那句（如好友申请、戳一戳），不进模型，存档记成 Text
  triggerType?: 'direct' | 'immediate' | 'interval' | 'idle' | 'proactive';
  oneWay?: boolean; // 单向跨会话委派，发件方不接收这轮回复
  people?: ReadonlyArray<{ platform: string; userId: string }>; // 代谁执行：注入方写的这一轮的人，不带等级；不给时是发言者，[] 即没有人
  fromTurn?: FromTurn;                 // 发起它的那一轮：续做与子代理带着，见下文
  hostNotice?: {                       // 宿主撰写的事件通知，见下文
    kind: string;
    id?: string;
    untrusted?: string;
    reportOnly?: boolean;
    replyTo?: string;
    facts?: Record<string, string | number>;
    text?: TextRef;
  };
}
```

### 随消息转发来的聊天记录（forwards）

```ts
interface ForwardedChat {
  id: string;            // 平台给的转发 id：正文里它的占位按它对位
  content: string;       // 给模型看的展开，归档文本把它换进占位的位置（OneBot 的信封；获取失败时写原因；适配器关掉展开时就是占位本身）
  facts?: ForwardFacts;  // 给界面的事实；获取内容失败、展开出错与关掉展开时没有
  expansion?: TimeSpan & { reused?: true }; // 展开它的起止：取内容、识别里面的媒体与写摘要都在内，失败的也写，关掉展开时没有；reused 是用了以前展开存下的，起止仍是这一次的
}

interface TimeSpan { startedAt: number; endedAt: number } // 毫秒时刻。随消息存档，事后查用了多久；不进给模型的正文，也不给界面

interface ForwardFacts {
  count: number;          // 顶层的条数
  participants: string[]; // 参与的人，最多前 8 个（写法由适配器定，如 OneBot 的「昵称(账号)」）
  unlisted?: number;      // 没列出的人数；都列出了时没有
  text: string;           // 转发的文字：有摘要时是摘要，没有时是原文（可能截断）
  cutOff?: true;          // 原文被截断时为 true
}

type ArchivedForward = Omit<ForwardedChat, 'content'>; // 存档记下的一段（元数据的 Forwards），展开已按原位置拼进归档正文
```

随消息转发来的聊天记录（如 OneBot 的合并转发）不是发言人自己写的话。适配器在 `content` 里它所在的位置写 `forwardPlaceholder(id)`（`<forward id="…">[合并转发消息]</forward>`，转发 id 不含双引号；用户手打的同样写法先转义，同 `AT_SELF_PATTERN`），给模型的展开写在 `forwards` 一项的 `content`、给界面的事实写在 `facts`；适配器必须写占位，漏写的展开不进归档文本。归档文本（`buildIncomingContent`）把占位换回展开，模型看到的与展开写在正文里一样；发言人的话（`content`、存档的 `SpokenContent`）、点名、禁言关键词与 @ 的账号都不看展开；存档另记成 `Forwards`。别的平台有转发照这条接：渲染成占位、展开放 `forwards`、转义手打的写法；存档、会话服务、WebUI、点名与画像都不认平台。

### triggerType 语义

| 值 | 含义 |
|---|---|
| `direct` | 私聊或单一用户直连，userId 是主发言者 |
| `immediate` | 被点名：群聊被 @/名字主动触发，或指令接着走的那条（私聊里也是） |
| `interval` | 群聊没点名、因频率/活跃度被挑中；提示词按无明确主发言者写，这一轮的人照旧是这条消息的发言者 |
| `idle` | 空闲自动触发，无 userId；存档不落档，agent 以 system 指令块交给模型 |
| `proactive` | 系统代发给 agent 的任务指令，如工作流的 agent 节点；content 是任务描述而非用户消息 |

真人消息的 `triggerType` 由 `inbound:trigger` 相位生效的触发插件写入（`immediate` / `interval`），平台适配器不设置；`idle`、`proactive` 由注入方自带。预设了 `immediate` 的真人消息是已定为点名她的：只有指令服务的接着走会这样预设（这个人敲了指令、要她答，见 [api-commands 的「接着走」](./api-commands.md#接着走)），平台适配器仍不设；触发插件对它不再判要不要开口，禁言期与禁言关键词照查。flow 相位对 `immediate` 不查回复后冷却与限速，入站消息上预设的 `immediate` 在触发插件的生效范围外（或没装触发插件时）会原样生效。点名只决定她回不回与触发类型，不动这一轮的人：送进这一轮的话都按说它的人算，只有没有人的话引起的一轮（空闲开话题、没有创建者的定时任务等）才是她自己开口。

### 发起它的那一轮（fromTurn）

续做（如后台任务的结束通知开的一轮）与子代理插件送出的消息（入站回合里送出的任务与传话，交回的结果通知与空闲通知）带着发起它的那次调用所在那一轮的事实：

```ts
interface FromTurn {
  platform: string;
  userId?: string;                                         // 那一轮的物理发言者
  people: ReadonlyArray<{ platform: string; userId: string }>; // 那一轮的人（api-authority 的 TurnPeople），不带等级
  source?: string;                                         // 那一轮的来源，人亲手发来的没有
  fromTurn?: FromTurn;                                     // 那一轮自己的发起它的那一轮
}
```

权限服务按那一轮判这一轮的类别（续做与子代理都与发起它的那一轮同一类别）；带它的消息不设 `people`，这条输入的人取它的 `people`，agent 经 api-authority 的 `originTurnOf` 把发言者与这一轮的人填进工具调用上下文。等级不随名单带过去，到判时按名单现查。只由登记的注入方填（`test/architecture/host-notice-identity.test.ts`，现在是后台任务的结束通知与子代理插件送出的消息），只在那次调用在入站回合里时填，不由模型给；归档、用户档案与关系不把它当作发言者。提示词贡献与回合钩子共享同一份输入，可以从入站消息读到 `fromTurn`。

### 算作建立者亲手写的注入（ownerApproved）

`ownerApproved` 是注入方的声明：这段文字算作 `people`（建立它的人）亲手写的，里面的指令照常解析，按他们此刻的等级与权限组判。注入方必须同时设 `source`，`people` 如实写建立它的人。带 `source` 的注入里只有带这个声明的才当指令解析，判据与插件作者的写法见 [security-model](../concepts/security-model.md#注入的文字不执行指令)。

### 宿主通知（hostNotice）

`hostNotice` 标记一条由宿主撰写的事件通知，它不是任何人的发言（如执行器的后台任务结束通知）。注入方的约定：

- 必须同时设 `source`；不设 `userId`、`nickname`、`sessionType`、`triggerType`。
- 身份：不延续某次调用的通知（如插件自己发起的通知）写 `people: []`（没有人）。延续某次工具调用的通知（如 plugin-tools 执行器的后台任务结束通知）不设 `people`，改带 `fromTurn`（那次调用所在那一轮，见上文），`platform` 同那一轮。
- `replyTo` 是回复这条通知时要引用的平台消息 id，取自发起那次调用的入站消息（`ToolCallContext.inbound.messageId`）；入站消息没有平台消息 id 的不设。plugin-agent 回复时把它带进出站消息的 `replyTo`。
- `kind` 是通知的子类（如后台任务的结束通知 `'background-task'`，即 api-tools 的 `BACKGROUND_TASK_NOTICE`），`id` 是注入方生成的通知标识，供日志与注入方自己的记录对位；`id` 的含义随 `kind`，如后台任务结束通知的是任务 id。
- `facts` 是给界面的事实：扁平的键值，键由定义这个 `kind` 的契约约定（如 [api-tools 的结束通知](./api-tools.md#结束通知)）。界面认得的 `kind` 据此画成状态，写给模型的 `content` 不给人看；`facts` 不进模型的上下文。
- 宿主撰写的行一律放在 `content` 里。`untrusted` 放注入方已用 `wrapUntrustedContent`（`@aalis/api-tools`）包好的不可信段，如外部服务回来的文字，放在最后。

第一方各插件对它的处理：

- plugin-agent 以一条 system 消息呈现，内容为 `[宿主通知]`、`content`，再接 `untrusted`；不推当前 user 消息。工具调用上下文的 `userId` 与这一轮的人取 `fromTurn`（见上文）。
- plugin-message-archive 归档为 `role: 'notice'`、`kind: 'host-notice'`，元数据按登记的键记子类、`id` 与 `facts`（`HostNoticeKind`、`HostNoticeId`、`HostNoticeFacts`）；只归档 `content`，`untrusted`、`fromTurn` 与 `replyTo` 不写进消息也不写进 metadata。之后的回合从历史里只看得到宿主正文。
- 不进向量记忆，不计入关系图与用户档案的抽取计数，也不出现在它们的抽取窗口与记忆扩窗里；plugin-memory-history 的跨会话注入与 `recent_messages` 不带别的会话的宿主通知（见下文 `DIRECTIVE_KINDS`）。

带 `source` 的消息不经触发判定、不查回复后冷却，禁言与限速照常：禁言期被吞掉的通知经影子归档落成 notice，同样不含 `untrusted`。

## OutgoingMessage

```ts
interface OutgoingMessage {
  content: string;
  text?: TextRef;                     // 正文是要翻译的文字时，它的文字对象
  sessionId: string;
  platform?: string;
  hostNotice?: { kind: string; id?: string }; // 最终通知关联，工具中途发消息不带
  replyTo?: string;                   // 引用回复：被引用消息的平台消息 id
  markup?: boolean;                   // 正文含平台标记、要解析；不设的按纯文字发
  source?: 'agent' | 'system' | 'command';
  callId?: string;                    // 由工具调用发出时，那次调用的 id
  turnId?: string;                    // agent 这一轮发出的消息：这一轮的 id
  modelInfo?: { provider?: string; model?: string; promptTokens?: number; cachedPromptTokens?: number; completionTokens?: number };
  delivery?: Promise<
    | { ok: true; messageIds?: string[] }
    | { ok: false; error: string | TextRef; unconfirmed?: true; sentPieces?: number }
  >;
}
```

出站消息只带要发出去的正文与附件，不带思考与工具时间线：平台适配器只发正文；要展示思考与工具调用的客户端经会话协议拿（流式片段与 `reasoning` 条目），存档的 `Message` 照旧带 `reasoningContent` 与 `segments`。

`source='agent'` 表示由 AI 发出（她的回复与她经工具发的附件），`system` 是宿主提示，`command` 是指令回复。

`text` 是正文要翻译时它的文字对象：发起方同时写 `content`（`toSource(text)`，按原文渲染的整句）。经网关派发时，网关按这条消息所在会话（`{ sessionId, platform }`）的语言把它渲染进 `content`，i18n 缺席或渲染抛错时按原文；按连接显示的出口（会话协议的时间线、WebUI 会话的历史）另按各自的读者渲染它，其余照旧读 `content`。

`markup` 表示正文含平台标记、要解析：有标记语法的适配器（OneBot 的 `<at>`、`<image|record|video url>`、`<reply>`）把它们解析成 @、媒体与引用，并可分条延迟发送以模拟自然节奏。不设的正文一律按纯文字原样整条发出，不解析、不分条，其中回显的参数与错误信息不会变成 @、图片或引用。要发平台标记的出站自己设它，第一方只有 agent 的回复设。`attachments` 不受它影响，照常发出。媒体标记的地址不是网址的（`file://`、本机路径、存储地址、data URI、正文里写的 `base64://`），适配器不得自己读取，也不交给实现端，一律去掉并报投递失败：存储里的媒体由 plugin-image-sender 在派发前过附件判据转成附件，留在正文里的存储地址是没转成的（过不了判据、读不出、不是对应媒体，或没装它）。正文里的媒体标记怎么发，见 [media 服务的「出站转换」](../services/media.md#附件判据)。

`modelInfo` 是 agent 一轮的回复由哪个模型生成与这一轮的 token（`promptTokens` 取回复定稿时的上下文，`cachedPromptTokens` 是同一次调用报的其中命中服务商缓存的部分、那次没报时没有，`completionTokens` 是这一轮各次调用的输出之和），agent 存档时把同一份写进这条 assistant 消息的元数据（登记的键 `ModelInfo`，见下文「存档元数据的键」），会话服务据此在实时推送与回看历史里标出回复的模型与 token。需要总数时取两项之和；用时由会话协议时间线条目各自的时刻（`at`）算出。

`replyTo` 是被引用消息的平台消息 id。支持引用的适配器把引用加在这条消息的第一条分条前（OneBot v11、v12 各按自己的消息段写法，正文里模型已写了引用标记的不再加第二个），其余适配器忽略。现在只有 plugin-agent 回复带 `replyTo` 的宿主通知时带上它。

`callId` 是发出这条消息的那次工具调用的 id（`ToolCallContext.callId`），如 `send_attachment` 发的附件。会话的客户端据此把消息挂到对应的工具卡上；平台收下后，房间里的工具卡标「已发出」。

`turnId` 是 agent 这一轮发出的消息（回复与 `[错误]` 等提示）所在回合的 id。平台适配器记回复的投递失败（`WellKnownKinds.OutboundDeliveryFailed`；没有适配器接手时网关记）时把 `turnId` 或 `callId` 写进记录的元数据（登记的键 `TurnId`、`CallId`；平台适配器另写原因 `DeliveryError`，停在中途的另记 `SentPieces`；网关另写 `Unclaimed`），记录在交回结果之前写进存档（平台适配器在送达结果结算之前，网关在 `dispatchOutbound` 返回之前），会话服务回看历史时据此标出哪条没发出；出站记进会话历史的各条（不是回复的文字记成的事件标记、发出的附件）由存档同样记下 `TurnId`（api-message-archive 的 `recordOutbound`），会话服务据此认出在途回合里的那一条，取快照时不与实时条目重复。

`delivery` 是进程内的投递回执，不序列化、不持久化。目标适配器在出站监听器中同步填写；发起方等 `outbound:message` 广播结束后再等它。没有回执表示未确认，不能声称发送成功。Promise 始终 resolve；OneBot 成功表示平台接口确认接受；WebUI 自己的会话以会话历史为收件箱，成功表示已经由存档写进会话历史（打开着的页面经会话服务推送，没打开的打开时从历史看到），存档服务不在场或写入失败都算失败；没有窗口的子会话由存档认领，成功同样表示已经写进它自己的历史。均不表示人已阅读。WebUI 镜像查看其他平台会话时不得认领或覆盖目标平台的回执。

成功回执的 `messageIds` 是正文送达时平台给出的消息 id：分条发出的各一个，按发送顺序，与入站 `replyTo.messageId` 同一写法，引用回复据它认出被引用的是哪一条（如 [plugin-chat-approval](../plugins/plugin-chat-approval.md) 认审批消息）。平台不给 id、或只发出了附件时没有。

失败回执的 `error` 是给人看的原因，可以是文字对象（`TextRef`，按读者语言显示）；交给模型、写日志的一方取 `toSource`。失败回执带 `unconfirmed: true` 时表示有请求已经发出、只是没等到平台确认，那部分可能已经送达（如 OneBot 发消息或上传文件超时、等回执时断线）；发起方不得自动重发，也不得劝模型重发。只要有一部分属于这种情况适配器就带它。没有这个标记的失败才是确定没送达。失败回执带 `sentPieces` 时表示逐条发出（分条的正文与各自成一条的附件）停在了中途：前 `sentPieces` 条平台已经收下，之后的没收下或结果未知，补发只补后面的；一条都没发出时不带。

发起方用 `awaitDelivery(delivery, signal)` 等回执：回合中止或等满 `DELIVERY_WAIT_MS`（90 秒）时返回 `undefined`，只表示未确认，不表示没发出（适配器的发送不随之取消），应告诉模型「结果未确认，请勿重发」。

`outbound:delivered` 在送达之后发出，是送达部分的快照，给存档与旁观者用：文字送达时才带 `content`，部分失败不包含失败附件。认领回执的适配器在送达后对每条消息都发，只有文字的也发，存档据此调 api-message-archive 的 `recordOutbound` 记进会话历史（记法见 [plugin-message-archive](../plugins/plugin-message-archive.md)）；送达本身就是写进会话历史的适配器（WebUI）不发，改为直接调 `recordOutbound` 并等它兑现。`outbound:message` 是发送请求，不能用它判断送达。

宿主通知可在入站的 `hostNotice` 中设 `reportOnly: true`：Agent 保留人设与对话，移除本轮请求中的历史工具协议，明确要求直接转述宿主结果，不暴露或执行工具。误调用工具、空回复或遗漏正文链接先纠正，与人设格式纠正共用重试预算（至少一次），用尽才由注入方兜底。客户端只收到校验后的正文，不流出生成中或失败轮的原文。模型失败通过 `agent:turn:after` 的 `error` 结果报告，不向会话发通用错误提示。需要工具后续行动的通知不设置此项。最终转述与宿主兜底的出站 `hostNotice` 只携带 `kind`、`id`，不携带入站的不可信说明或调用者身份；它用于关联派发，不代表平台送达。

## 事件（EventMap）

```ts
'inbound:message':           [message: IncomingMessage]
'inbound:message:archived':  [data: { sessionId: string; incoming: IncomingMessage; archivedMessage: Message & { timestamp: number } }]
'assistant:message:archived': [data: { sessionId: string; message: Message }]
'outbound:message':          [message: OutgoingMessage]
'outbound:delivered':        [message: OutgoingMessage]
'outbound:stream':           [chunk: StreamChunkMessage]
'session:step':              [step: SessionStepMessage]
```

`inbound:message:archived` 是入站消息记成了最终的样子：存档的 `archiveIncoming` 记下新一条、补完或在它到的位置另记一到就记下的那一条时发，每条一次。一到就记下（`recordArrival`）时不发；之后没交给 `archiveIncoming` 的（相位里出错、挡下而没归档、agent 不在、被逐条处理丢掉、所在的一轮被拦下）不发，聊天记录里留着到的时候那一条。`archivedMessage` 是写下的那一条，带写下的时间戳：按时间从会话历史里往后读的一方（画像与关系图的提取窗口）据此认出这一条。

`assistant:message:archived` 是她的一条记进了会话历史：存档的 `saveMessage` 与 `recordOutbound` 写下 role 为 `assistant`、有正文且不带工具调用的一条之后发，工具调用前的话不发。

`session:step` 是会话里要等上一阵的一步处理的进度（识别附件、压缩上下文等），负载 `SessionStepMessage { sessionId, stepId, kind, status, text }`。做这一步的一方在真的开始时报 `start`，等这次派发完（`emit` 返回）再报一次 `done` 或 `error`，不等的话结束可能比开始先到某个订阅方；没开始的不报，报了 `start` 的要报结束，不报的话订阅方一直当它还在做。`stepId` 由报的一方生成，在这个会话里不与别的步重复，同一步的几次上报相同；`kind` 是这一步的种类，同一种处理用同一个名字；`text` 是给人看的一句（字符串，或按读者语言显示的文字对象），`start` 时写正在做什么，`done`、`error` 时写结果。任何插件都可以报；订阅方据此显示正在做什么（会话服务画成时间线上的一行，见 [plugin-session-server](../plugins/plugin-session-server.md)），没有订阅方时照常。

`StreamChunkMessage` 带 `turnId`：所在回合的 id，由 agent 在回合开始时生成，同一轮的工具调用、用量与回合结束带同一个（见 [api-agent](./api-agent.md#回合-id)）。一轮的最后一个片段是 `done: true`，这一轮在 `agent:turn:before` 被拦下时也会发这一片。

模型生成工具调用的参数时，片段带 `toolCallProgress { index, name, charsAccumulated, callId }`：`index` 是这次模型回复里的第几个调用，`charsAccumulated` 是已生成的参数字数，`callId` 是 agent 给这次调用配的 id，与之后执行它的 `tool:execute` 的 `callId` 相同，同一个调用的几次进度 `callId` 不变。会话服务据此在参数生成期间就给出工具卡。

服务商不给思考文字时（`ChatStreamChunk.hiddenReasoning`，见 [api-llm](./api-llm.md)），agent 在一段思考开始与结束时各推一片 `hiddenReasoning`（`'start'`、`'end'`）。

服务商报了一次模型调用里思考用的 token、这次调用只推过一段思考时，agent 在这次调用的增量都推完之后另推一片 `reasoningTokens`，算在那一段思考上；不止一段时分不出各段用了多少，不推。存档的时间线（`Message.segments`）里思考段（`reasoning_text`）同样记着它（`tokens`），另记这一段第一个与最后一个增量到的时刻（`startTime`、`endTime`），不给文字的思考是一段空串，时刻取它的开始与结束；会话服务据此给思考条目带上用时与 token。

一版回复没过定稿校验时，agent 单独推一片 `rejected`（给人看的一句原因，可以是文字对象），时间线里这一版之后同样记一段 `rejected`（`reason`）；上一个 `rejected` 或工具调用之后说的话就是这一版。

## 工具函数（runtime exports）

```ts
getSenderLabel(nickname?: string, userId?: string): string | undefined;
prefixSender(content: string, nickname?: string, userId?: string): string;
stripSenderPrefix(content: string, label: string | undefined): string;
labelName(name: string): string;
archivedLine(metadata: Message['metadata'], text: string): { speaker: string | undefined; line: string };
escapeMarkup(text: string): string;             // 别人写的正文进来时过一次，能拼成标记或标签的换掉起始的字
joinRendered(parts: readonly RenderedPart[]): string;   // RenderedPart = string | { user: string }
oneLine(text: string): string;                  // 换行各换成一个空格，几个人的话排在一起时每条过一次
getMessageName(userId?: string): string | undefined;
isDirectiveBlock(message: Pick<Message, 'metadata'>): boolean;      // 请求里的一条是不是本轮的指令块
laterSystemAsUser(messages: readonly Message[]): Message[];         // 只在开头收 system 的服务商用：开头之外的写成带标签的 user
buildIncomingContent(incoming: IncomingMessage, speaker?: Pick<IncomingMessage, 'nickname' | 'userId'>): string;
forwardPlaceholder(id: string): string;
withForwards(content: string, forwards: readonly ForwardedChat[] | undefined): string;
outboundMediaMessage(
  kind: 'image' | 'audio' | 'video' | 'file',
  ref: string,
  opts?: { desc?: string; source?: OutgoingMessage['source'] },
): Message & { content: string };
outboundMarkerMessage(msg: OutgoingMessage): Message | undefined;
oneSpeaker(inputs: readonly Pick<IncomingMessage, 'platform' | 'userId'>[]): boolean;
onePerson(people: ReadonlyArray<{ platform: string; userId: string }>): { platform: string; userId: string } | undefined;
wasAddressed(message: Pick<IncomingMessage, 'source' | 'triggerType'>): boolean;
AT_SELF_PATTERN: RegExp;
saidToSelf(message: Pick<IncomingMessage, 'content' | 'replyTo' | 'selfId'>): boolean;
withoutAtSelf(text: string): string;            // 去掉正文里对她的各个 @，认审批的应答词时用
AT_MARKUP: string;
REPLY_MARKUP: string;
extractMentions(text: string): string[];
readableMentions(text: string): string;
quoted(text: string): string;                   // 别人说的一段话引在给模型看的一行里，带上「」
arrivalTag(message: Pick<IncomingMessage, 'arrival'>): string;
placeOf(message: Pick<IncomingMessage, 'recordedAt' | 'receivedAt' | 'handedOver'>): number | undefined;
formatTimeLabel(ts: number, now: number): string;
parseTime(text: string, timeOfDay?: string): number | undefined;
modelContent(m: Message, now: number): Message['content'];
afterCut(m: Pick<Message, 'timestamp' | 'metadata'>, cut: number): boolean;
settledBefore(messages: readonly Pick<Message, 'metadata'>[]): number;
groupToolCalls(messages: readonly Pick<Message, 'role' | 'toolCalls' | 'toolCallId'>[]): MessageUnit[];
wireFunctionName(name: string, limit: number): string;
originalFunctionNames(
  request: {
    tools?: readonly { function: { name: string } }[];
    messages: readonly { toolCalls?: readonly { function: { name: string } }[] }[];
  },
  limit: number,
  clash: (names: { first: string; second: string; name: string }) => Error,
): (wire: string) => string;

interface MessageUnit {
  at: readonly number[];                      // 各条在原列表里的下标：工具组是调用在前、各条结果按找到的先后
  shape: 'complete' | 'partial' | 'loose' | 'single';   // 结果找齐了的工具组、没找齐的、组外的工具结果、别的单独一条
}
```

`getSenderLabel`、`prefixSender`、`getMessageName` 用于在 LLM messages 里把发言者前缀化（群聊场景必要）。昵称按 `labelName` 写：别人起的名字（昵称、群名）里半角的圆括号与方括号换成全角、换行与连着的空白并成一个空格，标签外面用的是这两样，起什么名字都做不出别人的标签或另一行。`stripSenderPrefix` 去掉归档文本里烘进的发送者前缀：只在 `content` 以 `[label]: ` 开头时去掉这一段，`label` 取存档记下的 `SenderLabel`，没有时原样返回，正文自己以 `[..]: ` 开头的不动；把归档文本重排给模型或界面看、身份另有标注的一方（OneBot 的撤回摘录与引用反查）用它。`archivedLine` 把归档的一条排成一行给模型看：说话人的标签（存档写进正文前缀的那个，没有时按元数据的昵称与账号写）与去掉那层前缀、换行写成空格的正文；向量记忆的召回片段与跨会话历史用它，几条各占一行排在一起时，正文换行之后的半截不会被当成另一条。`escapeMarkup` 给别人写的正文与模型写的描述、摘要用：能拼成 @、转发标记、附件引用，或说话人、引用、系统通知这类标签的一段换掉起始的那一个字，别的照原样、字数不变，认哪些写法见[消息与 LLM 管线](../concepts/message-llm-pipeline.md#_5-1-产出方-adapter-以-onebot-为例)；平台适配器逐段拼正文时用 `joinRendered`，程序写的段照原样给，用户写的字给成 `{ user }`，它把用户的字连成整串再转义。`oneLine` 把四种行分隔符（`\n`、`\r`、U+2028、U+2029）各换成一个空格。`buildIncomingContent` 把入站消息拼成归档文本（转发的展开换回正文里占位的位置，再加发送者前缀、引用回复、附件描述），归档与触发判定共用同一份拼法；给了说话人（`speaker`）才加发送者前缀，不看平台，谁算说话人由调用方定（参考规则是 api-message-archive 的 `speakerOf`）；归档文本是给模型看的，发言人自己写的话、附件清单与转发另记在元数据里（见下文）。`forwardPlaceholder` 是正文里一段转发所在位置的占位，适配器写进 `content`；`withForwards` 把正文里的转发占位换成对应的展开，没有对应展开的占位原样留着。`outboundMediaMessage` 是发出的图片、音频、视频与文件归档进会话历史的写法：`kind` 为 `outbound-image` / `outbound-audio` / `outbound-video` / `outbound-file`，正文是附件引用占位符（如 `[音频: 描述 | ref:data:/audio/a.mp3]`；文件的描述位记文件名，如 `[文件: 主页.html | ref:workspace:/…]`）。出站的 `source` 是 `agent` 的是她发的，`role: 'assistant'`；其余是插件发的，`role: 'notice'`，进模型时是一条系统通知，不算她的发言。时间戳与 `metadata` 由调用方补上。`outboundMarkerMessage` 是不是她回复的出站文字（`source` 不是 `agent`，如指令的回复、宿主提示）归档进会话历史的写法：一条事件标记（`role: 'system'`、`kind: 'event-marker'`，不进模型的上下文），正文是 `content`，元数据记文字对象（登记的键 `Text`，有才记）；她的回复与空文字回 `undefined`，时间戳与出站的 `Source`、`TurnId`、`CallId` 由调用方补上（与 `outboundMediaMessage` 记的附件同一条规则，见 api-message-archive 的 `recordOutbound`）。不是她回复的出站文字的归档一律用它，会话服务回看历史才能还原成同样的通知。`oneSpeaker` 判一轮的各条输入是不是同一位物理发言者（平台与账号都相同）说的：会话语义的发言者（工具调用上下文的 `userId`、人设的说话人事实）只在这时有，api-authority 的 `originTurnOf` 与人设插件都用它。`onePerson` 在一轮的人恰好一个时给出他，几个人与没有人都给 `undefined`：要「一个具体的人」的地方（认主、查自己的指令、撤卡、停一轮的发出者）经它取，几个人的一轮不算其中任何一个人。`recordedStamps` 交回几条输入（`{ message, archived }`，同 api-agent 的 `TurnInput`）记在会话历史里的时间戳：归档交回的那一条的，与一到就记下的那一条的 `recordedAt`（补成最终的样子时写失败了、没有归档交回的那一条，历史里照样有它）；认出一轮的输入在历史里是哪几条的一方（交给模型时去重、连对话回滚、检索片段去重）共用它。`wasAddressed` 判一条输入点没点名她：真人输入（不带 `source`）的触发类型为 `direct` 或 `immediate`，没有触发类型的（没经触发判定）按 `direct` 算，带来源的注入（定时任务、工作流、各种通知）不算；档案与关系子图的主发言者按它判。`AT_SELF_PATTERN` 是适配器按机器人账号写下的对她的 @（`<at self …>…</at>`），读的一方只认这个结构化标记、不按文字猜；文法与读它的几处见[消息到 LLM 的处理流水线](../concepts/message-llm-pipeline.md)。`saidToSelf` 判一句话写没写明是对她说的：@ 了她，或引用了她的话（`replyTo.userId` 就是 `selfId`），与触发判定让没让她回无关；agent 写「对谁说的」、会话服务认叫到她的话都用它。`extractMentions` 按同一套文法取一段文字 @ 了哪些账号（`<at id="…">` 与 `<at self id="…">` 里的账号，引号单双都认，按出现先后去重；@全体不是账号、不算，入站写作 `<at>all</at>`，她的回复里写作 `<at id="all">`）；存档从发言人自己写的话里抽，记成 `Mentions`。`readableMentions` 是同一套标记给人看的写法：`<at …>名字</at>` 写成「@名字」，@全体写成「@all」；会话服务给界面的提问文字用它。`quoted` 把别人说的一段话引在给模型看的一行里：换行与连着的空白并成一个空格，里面的「」换成『』，引号外面的字总是写这一行的一方的；拒绝审批的原因、撤回通知的摘录与申请的验证信息用它。`AT_MARKUP` 与 `REPLY_MARKUP` 是她的回复里 @ 与引用标记的文法（正则的源码，前者的捕获组是账号与标签里的字，后者的是平台消息编号），适配器按它们把标记变成平台的 @ 与引用，会话服务按它们把同样的标记写成给界面看的样子。`arrivalTag` 是日志行里一条输入的到达序号（` #<序号>`，带前导空格，接在动作之后；没经网关进来的为空串），网关、触发、流控、媒体与 agent 的日志据此串起同一条输入，不记正文与昵称。`placeOf` 是一条输入的位置：一到就记下的是记下的时间戳（`recordedAt`），别的是收到的时刻（`receivedAt`；没经网关进来的取交进 agent 通道的时刻 `handedOver`），比它晚到、还没判完的话在历史里都排在它后面。开轮时，agent 取第一条输入的位置与同一会话此前截断点中较晚的一个，作为这一轮的截断点，记在回合记录的 `from` 上。打断者先开轮时，早到的通知随后开轮也不会让截断点倒退。`afterCut` 判会话历史里一条是不是在截断点之后、可能还没交给她：一到就记下、还没补成最终样子的（元数据带 `Arrived`）且时间戳不早于截断点；开轮时，截断点之前的都已判完，之后还带 `Arrived` 的可能还在判定、排着或插进这一轮，补成了最终样子的已判完（交给过她，或定了不交）、不在此列。agent 读上文时跳过这些。提示贡献拿到的输入只带各自的位置。向量记忆的被动扩窗按第一条输入的位置判断，位置早于回合截断点时可能少带仍有 `Arrived` 标记的邻居。`settledBefore` 是手里没有一轮输入的一方（压缩、工具里的召回）用的截断点：最后一条带 `from` 的回合记录的 `from`，没有时为负无穷；只读存下来的记录。`groupToolCalls` 是读历史的各方共用的工具调用组归组：从带工具调用的 assistant 往后找 `toolCallId` 对得上的结果，结果找齐、遇到下一次工具调用或对不上、重复的结果就停，其间别的消息挪到这组之后、保持各自先后，回挪过之后的次序；各方只比单位的形状，组外的工具结果是 `loose`。组的结果在调用之后由存档的时钟逐条错开时间戳，按时间戳读历史的存储会把组写入期间归档的别的消息（插进来的输入、被触发判定或流控吞掉的影子归档、随后的回复）排进调用与结果之间，按相邻认组会把组拆开。agent 装载历史（`partial` 与 `loose` 不发给模型）、会话服务归并时间线、记忆摘要切单位与定切分点都用它。

`wireFunctionName` 与 `originalFunctionNames` 是各家模型服务适配共用的函数名写法。模型服务收的函数名只含字母、数字、`_` 与 `-`，至少 1 个字符，另有长度上限，各家不同，由适配按自己的上限传 `limit`（不小于 9）：`wireFunctionName` 把不超过上限、非空、只含这几种字符的名字原样交回，别的（超过上限的、空的、含别的字符的）把字母、数字、`_` 与 `-` 以外的每个 UTF-16 码元换成 `_`，取前 `limit - 9` 个字符，接 `_` 与整个原名的 `fingerprint`（见 [schema-i18n](./schema-i18n.md)，8 位小写十六进制），至多 `limit` 个字符；散列取的是原名，`a.b` 与 `a_b` 发出去不同。适配发出工具声明与历史里助手的工具调用时用它。`originalFunctionNames` 按这一次请求发出的函数名（`request` 的工具声明 `tools` 与历史 `messages` 里助手的工具调用，传整个 `ChatModelRequest` 即可）与同一个上限，交回把发出去的写法换回原名的函数，这次没有发出的名字原样交回，适配取回模型的调用时用它；两个不同的名字发出去是同一个写法时抛 `clash` 交回的错（交给它两个原名 `first`、`second` 与发出的写法 `name`，错误的文字由调用方写），适配据此不发这次请求。服务商回给、原样带回下一轮的内容（`replay`）里是发出的写法，换写是确定的，与同一份声明对得上。

`formatTimeLabel(ts, now)` 按本地时间把毫秒时间戳 `ts` 写成 `M/D HH:mm`，与 `now` 不同年时写成 `YYYY/M/D HH:mm`。同一天也写月日，避免过了零点就改写整段历史的标注。`parseTime(text, timeOfDay)` 把人或模型写的时间读成毫秒时间戳：要写明年月日，后面可以有时分秒与时区（`Z` 或 `±HH:MM`）；没写全的（如同年的标注没有年份）、没有那一天的（如 2 月 30 日）、后面跟着别的字的（如 `CST`）与读不成的给 `undefined`；没写时区的同样按本地时间，只写日期的取那天的 `timeOfDay`，缺省 `00:00`。会话工具的时间区间与工作流 `once` 触发器的 `runAt` 用它。

`modelContent(m, now)` 返回模型历史与摘要文字稿共用的正文。用户消息有非零时间戳和非空正文时，函数在正文前加上带括号的时间和一个空格，如 `(12/7 21:56) 在吗`。存档补回的消息（`metadata[WellKnownMetadataKeys.Backfilled] === true`）写成 `(12/7 21:56 漏收) 在吗`。正文以相同的带括号标注开头时不重复加。其他角色、没有时间戳或没有正文时，函数原样返回 `m.content`。

## 存档元数据的键

`Message.metadata` 是开放字典。`WellKnownMetadataKeys` 登记由一方写入、另一方读取的键：第一方插件写与读都引用常量（查询条件与索引里按路径写的拼成 `` `metadata.${WellKnownMetadataKeys.Platform}` ``），架构守卫钉住；第三方的 agent、存档与平台适配器照着写，读历史与记忆的一方（会话服务回看历史、向量记忆、用户档案与关系等）才还原得出说话人、群、文件、回复的模型与 token、工具卡的归组。

| 常量 | 键 | 谁写、写在哪 | 形状 | 谁读 |
|---|---|---|---|---|
| `VisibleContent` | `visibleContent` | agent：落库的回复是结构化输出的信封时，写解码后的可见正文 | 字符串，只在与 `content` 不同时写 | 向量检索、跨会话历史、识图的最近前文、用户档案与关系图的提取和摘要插件接着问时列出的目录优先读它，读不到时用 `content` |
| `SpokenContent` | `spokenContent` | 存档：提问里发言人自己写的话（入站消息的 `content`；合并转发的展开不在里面，只有它的占位） | 字符串，可以是空串；在与归档文本不同时写 | 会话服务给出提问条目的正文；用户档案核对原话 |
| `Attachments` | `attachments` | 存档：提问带的附件 | `ArchivedAttachment[]`，按入站顺序；没有附件时不写 | 会话服务把文件还原成卡片、图片等按地址显示 |
| `Forwards` | `forwards` | 存档：提问随附的转发（入站消息的 `forwards` 去掉展开的正文），有才写 | `ArchivedForward[]` | 会话服务把转发画成单独的块，提问的文字里去掉它们的占位 |
| `SenderLabel` | `senderLabel` | 存档：归档文本发送者前缀里的标签（`getSenderLabel` 的写法），只在加了前缀时写 | 字符串 | 把归档文本重排给模型或界面看的一方按它用 `stripSenderPrefix` 或 `archivedLine` 去掉这一层：向量记忆的召回片段、跨会话历史、OneBot 的撤回摘录与引用反查；没有这个键的不去 |
| `Mentions` | `mentions` | 存档：发言人自己写的话 @ 了哪些账号（`extractMentions` 从入站消息的 `content` 抽，引用、附件描述与转发里的不算），有才写 | 字符串数组 | 向量记忆给被 @ 的人加权；关系图的提取据此认被 @ 的人（没发过言、图里也没有的人，被 @ 了也能记进关系） |
| `Platform`、`UserId`、`Nickname` | `platform`、`userId`、`nickname` | 存档写入站消息的说话人；agent 给她自己的回复写这一轮的平台与她在那里的账号、昵称 | 字符串 | 会话服务标说话人与是不是 owner；记忆后端按平台筛最近消息；向量记忆、用户档案与关系等 |
| `GroupId`、`GroupName`、`SessionType` | `groupId`、`groupName`、`sessionType` | 存档写入站消息的群号、群名与会话类型；agent 给她自己的回复写这一轮的 | 字符串，即入站消息的同名字段 | 向量记忆与最近消息写出说话的位置，只用于显示；判是不是多方读会话记录的 `originChat.multiParty`（子会话取根会话的） |
| `MessageId` | `messageId` | 存档：平台侧的消息 id（入站消息的 `messageId`） | 字符串 | 存档按它反查被引用的原文（`findByMessageId`）；关系插件把引用与回复对回消息；平台适配器补存档时按它认哪些已在历史里 |
| `Source` | `source` | 存档写入站消息的 `source`（内部注入的来源，真人发言没有）；出站消息记进历史的各条（文字的事件标记与发出的附件）写出站的 `source`（如指令回复的 `command`）；插件自己写的其余记录（投递失败）写插件的名字 | 字符串 | 会话服务标出提问是不是内部注入的、认出指令的回复，插件发的附件按它定通知的种类 |
| `HostNoticeKind` | `hostNoticeKind` | 存档：宿主通知的子类（`hostNotice.kind`） | 字符串 | 会话服务给出通知条目的种类 |
| `HostNoticeId`、`HostNoticeFacts` | `hostNoticeId`、`hostNoticeFacts` | 存档：宿主通知的 `id` 与给界面的事实（`hostNotice.id`、`hostNotice.facts`），有才写 | 字符串；扁平的键值（值是字符串或数） | 会话服务给出通知条目的 `noticeId` 与 `facts` |
| `TurnId` | `turnId` | 存档按 agent 归档时交来的回合写在进了一轮的输入上（进一轮之前就记过的不写，见 `Arrived`）；agent 写在这一轮落库的回复、工具结果与停下标记（`TurnStopped`）上；记投递失败的一方（平台适配器，没有适配器接手时网关）写在一轮回复的投递失败记录上；出站记进历史的各条由存档按出站消息的 `turnId` 记下（有才记） | 字符串 | 会话服务把存档归回回合、标出哪一轮的回复没发出；连对话回滚据此认这一轮的消息（输入另按这一轮收下的各条的时间戳认） |
| `TurnEntry` | `turnEntry` | 存档与 `TurnId` 一起写在进了一轮的输入上（进一轮之前就记过的不写） | `'opened'`（开轮的）或 `'joined'`（插进在跑的一轮的） | 会话服务给出输入怎么进的这一轮 |
| `TriggerType` | `triggerType` | 存档：入站消息的触发类型（`IncomingMessage.triggerType`），有才写 | 字符串 | 事后审计：区分真人消息与系统注入、看出触发判定放行它的理由（放行之后仍可能被流控吞掉；进没进一轮，带 `TurnId` 的看得出，群里一到就记的话不记回合，存档里看不出） |
| `TurnRecord` | `turnRecord` | agent 写在这一轮最后落库的那条回复上；没有落库回复的一轮（静默、被停下、被打断、出错）另落一条只带 `TurnId` 与它的事件标记（`role: 'system'`、`kind: 'event-marker'`、正文为空，不进模型、不进摘要） | `TurnRecord`：`{ outcome: 'replied' \| 'silent' \| 'aborted' \| 'interrupted' \| 'error'; source?: string; unfinishedRequest?: true; from: number }`（aborted 是有人或规则让它停，interrupted 是处理消息的一方停下时还没做完，或模型请求瞬时失败而没能重试成），`source` 是这一轮的来源（输入的 `source`，真人消息开的没有），`unfinishedRequest` 是收尾时最后一次模型请求没做完、它的用量没有计入同一条上的 `ModelInfo`，`from` 是 agent 定下的回合截断点，不早于第一条输入的位置和此前各轮的截断点 | 会话服务在历史里还原这一轮的结局与来源；会话摘要的压缩按最后一条的 `from` 定切分点（`settledBefore`）；连对话回滚随这一轮删 |
| `Arrived` | `arrived` | 存档：照到的样子记下、还没判完的入站：群里的话一到就记，agent 停下时还没进一轮的那时记（`recordArrival` 写；交给 `archiveIncoming` 补成最终的样子、在它到的位置另记时不写） | `true` | 它在历史里的位置是到的时候：读历史的一方据此与截断点比（`afterCut`），截断点之后带着它的可能还没交给她 |
| `Backfilled` | `backfilled` | 存档：事后补记进历史的入站（`backfillIncoming` 写），如平台适配器从平台取回的、断开期间或收到了却没能记下的消息 | `true` | 这一条没交给过她，也没经触发判定。`modelContent` 在时间标注里写「漏收」 |
| `CallId` | `callId` | agent 写在工具结果上；记投递失败的一方写在经工具发出的消息的投递失败记录上；出站记进历史的各条由存档按出站消息的 `callId` 记下（有才记） | 字符串，即 `ToolCallContext.callId` | 会话服务把历史里的工具卡对回实时推送 |
| `AgentStopped` | `agentStopped` | agent 写在工具结果上：这次调用返回时处理消息的一方已经停下（停用、重载、停机），它随这一轮一起被中止；有人让这一轮停下的不写 | `true` | 检查点在一轮途中停下过时，据此认出那之后这一轮还有没有工具在正常地做 |
| `ActualToolName`、`ActualToolArguments` | `actualToolName`、`actualToolArguments` | agent 写在工具结果上：`agent:tool:before` 的中间件处理之后实际执行的工具名与参数（如经转调入口执行别的工具时的真名与内层参数），只在实际执行的名字与模型调用的函数名不同时写；带调用的那条 assistant 照模型发出的原样落库，回放给模型服务时不变 | 字符串；对象 | 会话服务回看历史时把工具卡的名字与参数换成实际执行的 |
| `ModelInfo` | `modelInfo` | agent 写在带 `TurnRecord` 的那一条上；没有落库回复、一次模型请求也没发出的一轮没有 | 同 `OutgoingMessage.modelInfo` | 会话服务标在回复条目上，没有回复的标在回合条目上 |
| `SentRef`、`SentName` | `ref`、`name` | 存档记发出的附件时（`outboundMediaMessage` 记的那条，见 api-message-archive 的 `recordOutbound`）：原样的地址与文件名 | 字符串 | 会话服务还原发出的附件：占位符里的地址遇到「]」会截断、描述位的「]」「\|」换成了全角，优先取这两个键 |
| `DeliveryError` | `error` | 平台适配器写在投递失败记录（`OutboundDeliveryFailed`）上：与投递结果同一句的原因 | 字符串或文字对象 | 会话服务按读者语言写出回复为什么没发出 |
| `SentPieces` | `sentPieces` | 平台适配器写在投递失败记录上：逐条发出停在中途时与投递结果同一个已发出条数，一条都没发出时不写 | 数字 | 会话服务写出回复只发出了前几条 |
| `Unconfirmed` | `unconfirmed` | 平台适配器写在投递失败记录上：已经发出、没等到平台确认的各项（如「消息（第 2 条）」「文件 a.html」） | 字符串数组 | 会话服务写出回复可能已经发出 |
| `Unclaimed` | `unclaimed` | 网关写在投递失败记录上：这条是没有适配器接手 | `true` | 会话服务写出回复没有发出的原因，与实时标的同一句 |
| `ApprovalId` | `approvalId` | 存档记出站时（api-message-archive 的 `recordOutbound`）：聊天窗口里的审批面发的审批卡与它的结局，记出站消息的 `approvalId`，有才记 | 字符串，即 `OutgoingMessage.approvalId` | 会话服务回看历史时不另画这一条：这张卡已画在工具卡上 |
| `Text` | `text` | 写通知与事件标记的一方：宿主通知的 `hostNotice.text`、平台通知的文字、平台事件合成的入站的 `IncomingMessage.text`、不是她回复的出站按 `outboundMarkerMessage` 记成事件标记时的 `OutgoingMessage.text`，没有地址的出站附件记成的事件标记、压缩分隔线同样 | 文字对象（@aalis/schema-i18n），`content` 是写给模型的话或它按原文渲染的整句 | 会话服务按读者语言显示（合成的入站画成通知），没有时显示 `content` |
| `RecallTarget` | `recallTarget` | 平台适配器写在撤回通知上：在存档里找到被撤回的原文时，那一条在这个会话历史里的时间戳。撤回只记在通知上 | 数字 | 会话服务给通知条目带上指回那一条的 `target` |

```ts
interface ArchivedAttachment {
  kind: 'image' | 'audio' | 'video' | 'file';
  name?: string;         // 入站附件带的文件名
  ref?: string;          // 地址：存储地址（<根>:/路径）或网址
  description?: string;  // 预处理识别出的描述（入站附件的 description），没有的不写
  descriptionReused?: true; // 描述用了以前识别存下的（入站附件的 descriptionReused）
  recognition?: TimeSpan; // 识别它的起止（入站附件的 recognition），没有识别的不写
}
```

`MessageAttachment.description` 是附件的文本描述（识图、转写的结果）。出站：生产者已有时填上，记进会话历史时写进占位符的描述位。入站：预处理识别出的描述本身（不含引用），没识别、识别失败的不写，适配器不填；存档的附件清单照记，会话服务据此在附件下面显示。用了同一内容以前识别存下的、这一次没有识别的，入站附件另写 `descriptionReused`。`recognition` 是预处理识别这个附件的起止，存档的附件清单照记：排在同一条里前一个附件后面的从轮到它算起，等模型的时间算在内；识别失败的、用了以前识别存下的也写，记的都是这一次的；没有识别的（文件，关了识别的，没有能用的模型的）不写。

附件种类（`MessageAttachment['kind']`）到引用种类（`AttachmentRefKind`）的对应只有一份，`ATTACHMENT_REF_KINDS`：写引用与按种类认引用的各方（媒体、OneBot 适配器，以及 `outboundMediaMessage` 自己）都查它，`AttachmentRefKind` 加种类时只改这一处。附件的 `data` 不是地址时（内联数据、本机路径），存档取预处理时写在这个附件 `ref` 上的落盘地址：预处理留着 `data`、另把附件落盘时把地址写在那里，读历史的一方就能显示它。附件描述只给模型看，存档不从里面取地址：描述里有群友起的文件名，附件清单是附件判据认的系统记下的引用。存档怎么取地址见 [plugin-message-archive](../plugins/plugin-message-archive.md)。

会话服务读历史只认登记的键，会话服务自己经 `agent:tool:after` 写进工具结果元数据的几个（审批结算、已发出、停止时还没结束、退出码、后台任务 id）除外：api-agent 约定 agent 把这份元数据原样落库。没有 `SpokenContent`、`Attachments` 的旧提问按存档正文原样显示。

**局限：**

- 适配器把附件的占位写进入站消息的 `content` 时（OneBot 把图片写成 `[图片 | ref:…]`），`SpokenContent` 照样带着它：契约里发言人写的话与附件的占位分不开，界面上提问正文里多一段占位文字，下面再出这张图。`said` 连 @ 也去掉了，不能拿来显示。

## kind 常量

`WellKnownKinds` 是框架约定的 `Message.kind` 取值，完整列表与出口前缀见[消息到 LLM 的处理流水线](../concepts/message-llm-pipeline.md)。其中三个是指令类：

| 常量 | 字面量 | 含义 | 出口前缀 |
|---|---|---|---|
| `CrossSessionDelegation` | `'cross-session-delegation'` | 系统代发的任务指令（`triggerType: 'proactive'`，如工作流的 agent 节点） | `[跨会话委派]` |
| `HostNotice` | `'host-notice'` | 宿主撰写的事件通知（入站消息带 `hostNotice`） | `[宿主通知]` |
| `IdlePrompt` | `'idle-prompt'` | 空闲开话题的提示（`triggerType: 'idle'`）交给模型时那条指令块的 `metadata.injector`；它不落档，没有这个 kind 的归档消息 | 无 |

```ts
const DIRECTIVE_KINDS: ReadonlyArray<string>; // [CrossSessionDelegation, HostNotice, IdlePrompt]
```

`DIRECTIVE_KINDS` 是宿主或系统撰写、不是任何人发言的指令类 kind：

- 归档消息的 `kind` 属于它时，抽取（用户事实、指令、关系）与记忆扩窗一律跳过，跨会话读取（plugin-memory-history 的注入与 `recent_messages`）不带别的会话的这类消息；
- 请求期消息的 `metadata.injector` 属于它时，就是本轮的指令块：`turn-context`、`turn-hint` 两个锚位落在它之后，agent 裁剪时不缩不删，`laterSystemAsUser` 把它当作开头的 system 到此为止。`isDirectiveBlock(message)` 判的就是这一条。

自己拼历史交给模型抽取的插件，应按这个常量过滤，不要只写其中一个 kind。

## 发言与对话的判据

```ts
function isPersonSpeech(message: Message): boolean;
function isVisibleReply(message: Message): boolean;
function isDialogue(message: Message): boolean;
```

- `isPersonSpeech`：真人的发言，即入站记成的 `user`（平台事件合成的入站也是），且元数据不带 `Source`。带来源的是子代理、工作流、定时任务、好友与入群申请这类内部注入。存档按入站的 `source` 记 `Source`，所以它与按入站判的 `!incoming.source` 是同一个判据。
- `isVisibleReply`：她对外可见的回复，即 `assistant`、有正文、不带工具调用、不是事件标记。
- `isDialogue`：对话，即真人的发言、她的可见回复与平台通知（`notice`，不属于 `DIRECTIVE_KINDS`、不带 `Source`）。工具记录、事件标记（指令的回复记成它）、宿主通知与代发任务、带来源的注入与插件和指令发的附件都不算。

用户档案与关系图的提取窗口按 `isDialogue` 取上下文、数前后几条，跨会话历史按它挑要带的；认发言人按 `isPersonSpeech`；向量记忆按 `isPersonSpeech` 与 `isVisibleReply` 收录。

## 身份键

```ts
function identityKey(platform: string, userId: string): string;
function parseIdentityKey(key: string): { platform: string; userId: string } | undefined;
function sameIdentity(a: { platform: string; userId: string }, b: { platform: string; userId: string }): boolean;
```

- `identityKey`：一个人的身份键 `<平台>:<账号>`。按人存的数据以它为键：用户画像、关系图的人物（节点 id、边的端点与存储键）、第三方账号的绑定。平台名按约定不含冒号，账号可以含冒号。
- `parseIdentityKey`：按第一个冒号拆回平台与账号，账号里的冒号留在账号里；不带冒号的不是身份键，返回 `undefined`。
- `sameIdentity`：两个身份是不是同一个人，平台与账号都相同才是；一个人的几个账号按字面算几个人。判主人、名单去重、认撤卡与停一轮的人都用它。

## 实现者

- 本包**只定义类型与事件名**，由所有 `plugin-adapter-*` 直接 emit；没有专门的实现包。

## 相关

- 入站编排见 [api-gateway](./api-gateway.md)
- 输入阶段的钩子 `agent:input:before` 见 [api-agent](./api-agent.md)
