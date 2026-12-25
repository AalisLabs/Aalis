# api-session-manager — 会话、场所与树形管理契约

**包名**：`@aalis/api-session-manager`  
**源码**：`packages/api-session-manager/src/index.ts`  
**实现**：`@aalis/plugin-session-manager`

## 概述

定义会话的树形层级、会话种类、场所与工作区，以及对别的会话做事（读与操作）的唯一规则。会话管理不认识设置：插件按会话、按场所存的数据放在会话记录与场所记录的 `metadata` 里，各插件自己读写。会话设置（模型、人设、工具分组等插件配置字段按平台档、平台类型档、场所与会话覆盖）由 [api-session-settings](./api-session-settings.md) 定义、[@aalis/plugin-session-settings](../plugins/plugin-session-settings.md) 实现，场所层与本会话层的值就存在这两种记录的 `metadata` 里。

## 会话

```ts
type SessionKind = 'owner' | 'room' | 'task';

/** 子会话为 task，有出生平台为 room（含 owner 自己的私聊），其余为 owner */
function sessionKind(session: Pick<SessionInfo, 'parentId' | 'originPlatform'>): SessionKind;

interface OriginChat {
  type: string;          // 平台类型名
  multiParty: boolean;   // 多方标记：建档时按适配器的声明记下，之后不随声明改动
  selfId?: string;       // 机器人账号：消息上带了才有
  targetId: string;      // 多方为群号，一对一为对端账号；与窗口键第三段同口径
}

interface SessionInfo {
  id: string;
  name?: string;                   // 没取名的没有，显示经 sessionLabel
  title?: string;
  parentId?: string;
  children: string[];
  status: 'active' | 'waiting' | 'completed' | 'error' | 'archived';
  createdAt: number;
  updatedAt: number;
  createdFrom?: string;            // 创建来源：建这个会话的审批面的登记名（如 webui）
  inputContext?: string;
  result?: string;
  metadata?: Record<string, unknown>;  // 插件按会话存的数据（如会话设置的本会话层），updateSession 合并式改
  kind: SessionKind;               // sessionKind 的结果
  idGenerated?: boolean;           // id 由会话管理给的（openRoom、createSession 建的）为 true；删掉之后算不算删过只据它定，没有它的不算
  originPlatform?: string;         // 出生平台：IM 房间建档时记下；只有房间的根会话带
  originChat?: OriginChat;         // 聊天窗口：与出生平台同时记下
  workspace?: string;              // 所属工作区的 id（不带 workspace: 前缀）；缺省即默认工作区。只有根会话带
  currentDir?: string;             // 当前目录：每个会话各带一份，没有值时为场所的主目录
  originInstance?: string;         // 有出生平台的房间：接管它的平台适配器的插件实例 id；只供列表分组
  lastReplyAt?: number;            // 她最近一次开口的时间：回合结局为 replied 时写入
  lastTurn?: { outcome: 'replied' | 'silent' | 'aborted' | 'interrupted' | 'error'; endedAt: number; error?: string | TextRef; origin?: FromTurn };  // 最近结束的一轮
  tokens?: { input: number; output: number };  // 这个会话自己的模型调用累计的 token，不含子会话
  historyClearedAt?: number;       // 最近一次清成消息历史的时刻，没清过的没有
}
```

**显示名**：会话的显示一律经

```ts
function sessionLabel(session: Pick<SessionInfo, 'name' | 'parentId' | 'createdAt'>): string | TextRef;
```

有 `name` 时就是它；没取名时根会话是「会话 <建档时间>」（简短的日期时间，带年份），子会话是「子会话 <建档时间>」（简短的时间）。默认名是本包字典里的文字对象，不落盘，显示时按读者的语言生成，时间按服务进程的时区；交给模型的取它的 `source`。标题另算，读者按「标题，没有时用 `sessionLabel`」取。场所同理经 `placeLabel`，没有名字的默认工作区显示「默认工作区」（见下文「场所与工作区」）。

会话种类是会话列表的分区、会话设置字段的 `appliesTo` 与会话协议的 `SessionSummary.kind` 共同的来源。它与审批无关：出不出审批卡按这一轮从哪里来（人亲手发起的才出），不按会话种类。

会话之间的差别按字段判，不按会话 ID 的写法：

- 来源字段 `originPlatform` 与 `originChat`：IM 房间由平台适配器按地址经 `openRoom` 找或建（见下文「按地址找房间」），建档时记下（出生平台取地址的平台，聊天窗口取地址的类型名、机器人账号与目标，多方标记按这个平台的类型声明解析），之后不变。只有 IM 房间的根会话带，子会话按根会话取（`rootSessionOf`）。按 ID 建档（`ensureSession`、`createChildSession` 给父会话兜底建档）的记录不带，入站也不把它补成房间。读表时缺这两个字段的记录按没有出生平台，运行时不从 ID 推。
- 创建来源 `createdFrom`：建这个会话的审批面的登记名，经专用参数写（`createSession` 的第二个参数，类型 `SessionCreation`），只有会话服务（owner 连接的 `session/create`，写这条连接所在审批面的登记名）传。只在建档时写，已有记录不改。专用参数只给根会话：`createSession` 带 `parentId` 又带它时抛错，子会话按根会话取。
- 所属工作区 `workspace`：只在建档时经 `SessionCreation` 写，只用于根会话，子会话随根会话。`workspace` 是工作区的 id，须有记录（没有时抛错）；不带或带 `default` 即默认工作区，不记。
- 附加目录 `extraRoots`：记在场所记录上（`PlaceInfo.extraRoots`，真实路径，由调用方校验，没有时不写），同一个场所里的会话共用。只经 `setExtraRoots(场所, 目录)` 改：整份替换这个场所的那一份，给空列表即去掉，给场所是它的根会话各发一次 `session:updated`；窗口还没有场所记录时建上（显示名先用场所键）。收的是场所（`SessionPlace`），不收会话 id：没有会话的工作区也要能写，会话所在的场所经 `placeOf` 取（子会话随根会话）。工作区没有记录（键对不上任何工作区、已取消登记）、种类与键或与已有的记录对不上、给的目录里有不是绝对路径的时抛错。新值在第一次等待之前就改好：读了场所的附加目录、不等待就调它的，中间插不进别的改动。
- 当前目录 `currentDir`：建档不写，没有值即场所的主目录；子会话建时取父会话此刻的值，之后各改各的。只经 `setCurrentDir` 改，全部会话都有；会话不存在、给的不是绝对路径时抛错。
- 所属工作区与当前目录随会话表持久化，任何清空都不清，删除会话时随记录删除。附加目录随场所记录持久化：删会话不动它，取消登记工作区时随记录删除。

`createSession`、`createChildSession`、`ensureSession` 的会话字段参数里带上这几项一律丢弃。`kind` 由 session-manager 按 `parentId` 与出生平台推出，新建、建档与加载时覆盖写入，调用方传的值与存储里的旧值都不采信；参数类型里同样没有它们，也没有下面四个由 session-manager 写入的字段。

房间类别 `roomClass(info, lookup, isOwner)` 是按这些字段判「受众里有谁」的纯函数，子会话取根会话的；它用在按受众定的行为上（网关的结构性放行、摘要模板、检查点的默认范围、发送者前缀、上传的文件内不内联等）：有出生平台的，聊天窗口为多方的是 `room`，一对一而对端是 owner 身份的是 `owner-only`（`isOwner` 由调用方传入），其余一对一是 `room`，只认多方标记、不认类型名；没有出生平台、带创建来源的是 `owner-only`；其余（不在会话表里的、按 ID 建档的、`mcp-server`、工作流与定时任务的会话）一律 `internal`。

`originChatOf(sessionId, sessionManager)` 取会话所在的聊天窗口，即根会话建档时记下的 `originChat`（子会话取根会话的）；会话管理缺席、会话不在表里或根会话没有聊天窗口时为 `undefined`。判是不是多方读它的 `multiParty`。

按地址找房间：

```ts
/** 平台名，与聊天窗口里的机器人账号（找或建时给了才有）、类型名、目标（多方为群号，一对一为对端账号） */
type RoomAddress = { platform: string } & Pick<OriginChat, 'selfId' | 'type' | 'targetId'>;

/** 根会话记下的地址；子会话、会话不在表里、没有出生平台或聊天窗口的为 undefined */
function roomAddressOf(session: SessionInfo | undefined): RoomAddress | undefined;
/** 地址的键：各项都相同的地址才是同一个键 */
function roomKey(address: RoomAddress): string;
```

- `roomAddressOf(session)` 取 IM 房间记下的地址，各项同 `originChat`。子会话没有（子会话没有窗口，不按根会话推）。适配器的出站与认领（api-platform 的 `canHandle`）按它取账号与目标，不看会话 ID 的写法。
- `roomKey(address)` 是地址的键（没给账号的与账号为空串的不是同一个键）：按地址找房间、按聊天窗口记东西时作 Map 的键，与 `findRoom` 认的同一个地址同一口径。
- `findRoom(address)` 按地址找房间：会话表里记下的地址各项都相同的根会话。同一地址有几条记录时取建档最早的（`createdAt` 最小，相同时 ID 按字典序最小的）；没有时为 `undefined`。按会话表此刻的记录找：删除会话从开始删除那一步起不算，换后端读表之后按新表，`openRoom` 建的房间从发 `session:created` 起才算。
- `openRoom(address)` 按地址找房间，没有就建：以自生成的 ID 建档（与 `createSession` 的一样，不由地址拼出），记下出生平台与聊天窗口（多方标记按这个平台适配器的类型声明；声明里没有的类型名按多方记下，参考实现每个平台与类型名告警一次），状态为 `waiting`，不取名（之后由出生平台的入站补上）。同步登记：返回时已记进会话表，同一地址之后的找或建（同一拍里的也一样）交回的就是它；建档在返回之后落定（见 `roomSettled`）。发 `session:created` 之前它不对外：`getSession`、`listSessions`、`findRoom` 都没有它，也不收 `session:updated`；没能落定而撤回的房间从没对外出现过，撤回时不发事件。会话表没读出来时（读表失败，读出来之前会话的改动不落盘）不建、抛错：建了的记录落不了盘，读出来之后按地址找到的是后端里原来的房间，记在新 ID 下的东西找不回。这个平台的适配器不在时（停用、重载期间）同样不建、抛错：不知道它的类型声明，多方标记建档时记下、之后不改，猜错的一直按猜的算；已有的房间照常找到。抛错的调用方按没取到会话算（这一条消息或通知放掉、往里发的按没送达）。平台适配器收到消息与通知、别的插件要往一个聊天窗口发消息时用它取会话，把交回的 ID 写进消息；会话 ID 由会话管理给，适配器不拼。
- `roomSettled(sessionId)` 在 `openRoom` 建的房间落定时兑现：记录写进了会话表所在的后端，`session:created`、窗口的场所记录与所属实例随后落定，交回 `true`。记录没能写进后端的（写盘失败；换后端时兑现之前读进来的新表里没有它）撤回这个房间、交回 `false`，之后同一地址的找或建另建；落定之前开始删除的同样交回 `false`。交回 `true` 说的是记录写进了兑现时会话表所在的后端：落定期间开始换后端、新表在兑现之后才读完的，与之后的任何一次换后端一样，新表里没有它（换后端不跨后端合并）。不是 `openRoom` 正在建的会话立即兑现为 `true`。往 `openRoom` 交回的会话里写东西（存附件、入档、交出入站、往里发消息）之前，在交回之后接着等它：记录没落盘的会话 ID 重启之后找不回，写下的东西成了孤儿。兑现之后、写进去之前（如存附件期间）这个会话开始删除的：交出的入站在 `recordInbound` 里放掉；自己存下的东西与不经收录的写入（附件、通知入档）由写的一方处理：开始存之前记下 `generationOf`，写之前用 `deletedSince` 判，删过的不写、已存下的自己删掉（删除时的清理可能在存完之前就跑过，之后没有谁会清它们）。

`fromElsewhere(message, sessionManager)` 判一条入站是不是从别的平台发进房间的（owner 从 WebUI 往群里插话）：入口平台与房间（子会话取根会话）的出生平台不同。`sessionManager` 只用 `present` 与 `use`；会话管理缺席、房间没有出生平台时判不出，按否。触发插件与流控对它直接放行。

- `originInstance`：接管这个房间的适配器的插件实例 id（`contextId`），与 `@aalis/api-platform` 的 `resolvePlatformBySession` 解析到的相同：`openRoom` 建档落定时解析，落盘保存，记下后不再重算。会话列表据此把同一插件的多个实例分组显示；路由不读它，平台动作仍按会话实时路由。还没有适配器认领（适配器没装好、连接还没上来、账号暂时不属于任何实例）的为 undefined，下一条真人入站时重新解析，认领到就补记并发 `session:updated`；同一条记录已有解析在途的不重复解析。没有出生平台的会话不记。
- `lastReplyAt`：回合结局（`agent:turn:after` 的 `outcome`）为 `replied` 时写入，`silent`、`aborted`、`interrupted`、`error` 不改；同一会话别的回合还在跑时同样写入，随 `session:updated` 推出。
- `lastTurn`：每一轮结束时写入这一轮的结局（取值同 `agent:turn:after` 的 `outcome`；消息被拦下、没有结局的一轮记为 `silent`，上一轮以 `aborted`、`interrupted` 结束的不改，仍是那一轮的）与结束时间；结局为 `error` 或 `interrupted` 时带 `agent:turn:after` 给的一句原因（`error`，最多留 200 字，空串当作没给），其余结局不带。结局为 `interrupted` 时另带 `origin`：这一轮的事实（schema-message 的 `FromTurn`，由这一轮的输入经 api-authority 的 `originTurnOf` 拼出：平台、发言者、这一轮的人、来源与发起它的那一轮；没有的项不写），续做的一轮据此按这一轮算；下一轮结束时整个换掉。别的回合还在跑时同样写入，随 `session:updated` 推出并落盘；读回时形状不对的整个 `lastTurn` 丢掉并告警。被停下、被打断的会话收口为 `completed`，从 `lastTurn.outcome` 为 `aborted`、`interrupted` 看出。
- `tokens`：按 `@aalis/api-llm` 的 `llm:usage` 累加这个会话自己的输入与输出 token（对话、摘要、转发摘要、识图、转写与图像生成的调用都带会话 id），不含子会话。只记已有的会话，不为用量建会话；不改 `updatedAt`，记了就发 `session:updated`；随会话落盘，删除会话时一并清掉。

`status` 的变化：回合开始时翻 `active`；会话里最后一轮结束时，仍为 `active` 的会话（根会话与子会话一样）按这一轮的结局收口，结局为 `error` 的收口为 `error`，其余（含被停下、被打断、消息被拦下、没有结局的一轮）为 `completed`。子会话以回复完成时，plugin-subagent 在回合结束之前先以回复为结果调 `completeSession`。种类 `owner` 只表示「没有出生平台」，包括 `mcp-server`、工作流的锚会话与定时任务指定的目标会话，不代表 owner 本人在场。

收录与空记录：

- `recordInbound(message)` 是入站的收录，可等待，交回这条入站要不要往下交；不建档：IM 房间由适配器经 `openRoom` 建档，按 ID 建出的空记录也不因入站成为房间。带着删过、不会再回来的 ID（`isRetired`，ID 由会话管理给的会话从开始删除那一步起就是）的入站都是删除之前的一代：交回 `false`，删除期间与删完之后一样，会话管理重新激活、宿主重启之后也一样，带 `source` 的也一样；往下交的话这一轮与存档记在删掉的 ID 下，没有谁再清它。没记成删过的会话正在删除时先等删除做完，其中按固定 ID 建档、删掉之后照常补建的会话之后的是新的一代。`openRoom` 建的档还没落定的先等它落定（带 `source` 的一样），没能落盘、落定之前开始删除的交回 `false`。落在会话表里有的会话上的真人入站（不带 `source`），出生平台自己的给还没取名的房间补名、更新窗口的显示名，还没记下所属实例的再解析一次，不等这些。不会拒绝。网关在入站相位之前等它（[api-gateway](./api-gateway.md)），交回 `false` 的放掉；入站管道里的读取方（指令、回复策略、agent、记忆、人设、工具等）看到的都是建档落定的会话。
- `isUnfiled(root)` 判根会话是不是按 ID 兜底建档留下的空记录：没有出生平台与创建来源。这种记录由 `createChildSession` 给不在表里的父会话兜底建档、`ensureSession` 按 ID 建档等路径造出，入站不把它补成房间。会话设置对空记录不取场所层，会话协议的会话摘要对它不给场所。

建会话与改会话：

- `createSession`、`createChildSession`、`ensureSession` 的 `metadata` 原样存下，里面的 `title`、`inputContext` 不当成同名字段读：标题与任务指令只认同名字段。
- `createSession` 收到 `parentId` 时要求父会话已在表里，否则抛错，不建子会话。
- `ensureSession(id)` 按调用方给的固定 ID 建档，同一 ID 正在删除时等清理完成再建档。删除过程中的 `stop`、`session:deleted` 监听与 `memory:clear` 处理不能等待同一 ID 重新建档，双方会互相等待。ID 删过（`isRetired`，从开始删除那一步起，删除进行中的也是）时抛错、不建档；`createChildSession` 给还没建档的父会话兜底建档经它，父会话的 ID 删过时同样抛错，子会话不建。删掉的会话不再回到会话表里：建回来的记录在会话列表里、能挂子会话与写设置，入站却一直被收录放掉。
- `updateSession` 的 `metadata` 与原有的合并，顶层键整键替换，发 `session:updated`。

删除与清空：

- `deleteSession(id)` 连同下面各级子会话删除：先从表里摘掉、删各级子会话，再调贡献点 `session:holdings` 登记的各份的 `stop` 停下这个会话名下的事、全部落定才往下（没有上限，见下文「会话名下的事」），然后发 `session:deleted`，最后经 `memory:clear` 清它的消息历史与各插件按会话存的数据。任何一方删文件、清数据之前，这个会话名下在跑的都已停下。`stop` 抛错与 `memory:clear` 报告的失败项都不拦住其余步骤，删完之后一起交给调用方；有要删的会话而贡献点服务不在时抛错，什么都不动（不在表里的会话、没有子会话的清空连带删除照常）。参考实现有 agent 时摘掉之后就把整个删除（先删各级子会话，再叫停、发事件、清数据）交给它的 `clearing`（[api-agent](./api-agent.md)），先停下这个会话的回合并按住它，到清完。新旧两代：ID 由会话管理给的会话（IM 房间、新建的根会话、子会话）从开始删除那一步起（删完之后、会话管理重新激活与宿主重启之后也一样），带着它的 ID 的消息（带 `source` 的也一样）在 `recordInbound` 里放掉，IM 房间同一个窗口之后的消息经 `openRoom` 另建会话；按固定 ID 建档的会话开始删除之后到的消息在 `recordInbound` 里等删除做完，是新的一代，不被这次删除停下，存档也不被它清掉。开始删除之前已过 `recordInbound` 的是旧的一代，按代号（`generationOf`）分：网关每个前置相位之前与交给 agent 之前、agent 交给通道之前比代号放掉、不归档。
- `generationOf(sessionId)` 是这个会话开始删除的次数，分删除前后的两代：开始删除时（与 `recordInbound` 从此放掉带着删过的 ID 的入站、让别的会话新来的入站等着同一步，同步地，带子会话的先于删子会话）加一；其余时候不变，删过的 ID 之后再建档也不变；没删过的为 0。所有会话都记，跟会话表存在同一个后端里：会话管理重新激活、宿主重启之后照样；换后端时跟会话表一样换成新后端里记下的。会话表读不出来时交回 `undefined`，与没删过的 0 分得开。记下之后这个会话删没删过一律由契约包导出的 `deletedSince(sessions, sessionId, before)` 判：两次都读得出、后一次更大的算；此刻读不出的、更小的（换了后端）不算；记下时读不出的（`before` 是 `undefined`）无从比，只认删过、不会再回来的（`isRetired`），按固定 ID 建档的之后删了也认不出。据它判的是上一条说的几处（[api-agent](./api-agent.md) 的 `handleMessage`、[plugin-gateway](../plugins/plugin-gateway.md) 的每个前置相位之前与派发之前），与群里的话一到就记的两处（网关过了指令相位交给 agent 的 `arrive` 之前比，`arrive` 等按住放开之后再判，删过的不记）：在一个入站相位里等着时开始删除的旧一代，这个相位照样跑完（指令照样执行），之后的相位不再跑；这期间被触发判定或流控吞掉时的影子归档由存档按 `isRetired` 挡下，不记在删掉的会话 ID 下（见 [message-archive 服务](../services/message-archive.md)）。拿到会话 ID 之后、写进去之前自己先存东西的一方（平台适配器存附件与通知入档、网页端存上传的附件）同样据它比，怎么比见 `roomSettled`。按会话 ID 记着往后要做的事的一方（如 [plugin-scheduler](../plugins/plugin-scheduler.md) 的动态任务），记下时连同它一起记（读不出的照样记成没有，不当成 0），之后判成删过的即记下之后删的：删除那一刻自己不在、没被叫停的，回来时据此认出并清掉。会话管理不在时没有删除：记下时不在的同读不出来，判的时候不在的按没删过。参考实现删过的 ID 每个占一项，记在记忆后端元数据的 `sessions-deletions` 命名空间（键是会话 ID，内容 `{ times }`），只写不删，落盘只写变了的；自生成的 ID 避开其中的（同一 ID 的删除做完之前收录与清数据都按 ID 进行，交给新会话会把它的入站放掉、数据清掉）。换后端前后的次数互不相干：新后端里记得更多的会话，换之前记下的（在途、已过收录的消息，动态任务）会被当成删除之前的一代放掉、删掉；记得更少或一样多的，换之后才删的可能认不出。
- `isRetired(sessionId)` 答这个 ID 是不是删过、之后不会再回来的会话：记录上带着 `idGenerated` 的会话（ID 由会话管理给：IM 房间、新建的根会话、子会话）从开始删除那一步起就是（找或建与新建会话都不再交出这个 ID，按 ID 建档的 `ensureSession` 抛错），之后一直是。它跟会话表存在同一个后端里，会话管理重新激活、宿主重启之后照样是；换后端时跟会话表一样换成新后端里记下的；会话表读不出来时认不出之前删的，读出来之后照样认得。记录上没有这个标记的会话不是（按调用方给的 ID 建档的 `ensureSession` 没有它，删掉之后照常按同一个 ID 补建）。收录据它放掉入站。参考实现每个删过的 ID 占一项，记在记忆后端元数据的 `sessions-retired` 命名空间（键是会话 ID），只写不删，落盘只写新增的。
- `clearing(sessionId, clear)` 清一个会话（不给即全部会话）的消息历史，`clear` 是整次清空：连同停下并按住 agent、清完再放开；交回它的结果。先等在做的 `betweenClears` 各步落定才清，等着的时候新来的步照做、也等它，每个会话只让一回，不会一直轮不到。经网关的 `clearing`（[api-gateway](./api-gateway.md)）清的由网关调它，发起清空的一方不必另调；删会话清数据由会话管理自己包着。
- `betweenClears(sessionId, step)` 在两次清消息历史之间做一步，交回它的结果：正在清这个会话的（含清全部会话的；还在等各步的不算），等整次清空做完再做，清成了的这时记好了 `historyClearedAt`；做着时开始的清空，等这一步落定（抛错也算）才清，不设时限。所以这一步要短，里面不能等清空（会互相等死）。往历史里写旧消息的一方经它写，不写发送时间早于 `historyClearedAt` 的：取之前与写的这一步里各读一次，不同就重新取；取的过程放在外面。早就在做、停不下来等清空的（agent 停下时在写的收尾），`step` 给它的 Promise：当场算在做的，不等正在清的那一次；那一次不等它，之后的清空（含已经登记、还在等各步的）都等它落定才清。
- `isClearing(sessionId)` 此刻正在清这个会话的消息历史（含清全部会话的；还在等各步的不算）：这时调 `betweenClears` 要等整次清空做完。一个接一个补几个会话的一方（如平台适配器补漏收的消息）轮到写时先问它，正在清的先放下，别让后面的会话跟着等。
- 一个会话的消息历史被清空（`memory:clear` 没指定类型或类型含 `context`，且消息历史那一行清成功，判法是 [api-memory](./api-memory.md) 的 `historyCleared`）时，它的子会话一并删除：范围为 `session` 删这个会话的子会话，为 `all` 删全部子会话。只清别的类型、或消息历史没清成时不删。

会话名下的事：会在会话里留下在跑或排好要跑的事（在跑的一轮、后台任务、定时任务等）、删会话会把它停下或撤掉的插件，经贡献点 `session:holdings`（[api-contributions](./api-contributions.md)）登记一份 `SessionHoldings`：`id`（局部 id）、`label`（这一类的称呼，可以是文字对象）、`count(sessionIds)`（这些会话名下此刻有几个，只数给的这几个，子会话由调用方展开，同步给出）、`stop(sessionIds)`（停下或撤掉、等它们收尾再兑现，没有上限）。登记随登记它的激活撤回：不在的插件不列、不停，它记着的往后要做的事回来时按 `generationOf` 认出删过的。删除确认按 `count` 列出（会话协议的 `sessions/holdings`），删除按 `stop` 停下。`stop` 由会话管理在删除时调，这时会话已从表里摘掉、被按住，不能等这些会话的入站与回合（它们在等这次删除做完）；抛错只算这一类没停好。按会话存的数据、插件自己的内部状态不在此列，它们在 `session:deleted` 或 `memory:clear` 里清。

## 对别的会话做事

一个会话对另一个会话做事只有一条规则，就是服务上的必填方法 `canAccess`；消费方一律调包装函数 `accessOf`。事分两种动作：读（`'read'`：历史、媒体、记忆、关系图、群资料）与操作（`'operate'`：往里送消息、对那个聊天窗口做群管、发公告等）。目标是会话 id，或聊天窗口的地址（`ChatAddress`，会话表里没有这个窗口也判得出，如按群号操作一个从没聊过的群）。它给的是判定：判得出来历的，答在不在范围内与被动的取法（自动发生、不是有人要的，如被动注入）能不能取；判不出的拒绝。范围外的不是拒，谁能做由门槛管（工具把判定交给权限守卫，见 [api-authority](./api-authority.md) 的[守卫流程](./api-authority.md#守卫流程-门槛、确认与出卡)）。

```ts
/** 读它的东西，或对它做操作 */
type AccessAction = 'read' | 'operate';
/** 聊天窗口的地址：RoomAddress 加多方标记，多方标记由给地址的一方按适配器的声明给 */
type ChatAddress = RoomAddress & Pick<OriginChat, 'multiParty'>;
/** 要判的目标：会话 id，或聊天窗口的地址 */
type AccessTarget = string | ChatAddress;
type AccessVerdict = { ok: true; inRange: boolean; passive: boolean } | { ok: false; reason: TextRef };
/** 判不出会话的来历时的原因：包装函数与实现共用 */
const ACCESS_UNKNOWN: TextRef;
/**
 * 会话管理在时转调 canAccess；不在时同一会话 id 在范围内（被动的取法读时能取），别的会话 id 回 ACCESS_UNKNOWN，
 * 聊天地址在范围外（判不出当前会话在哪个窗口）
 */
function accessOf(
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
  currentId: string,
  target: AccessTarget,
  action: AccessAction,
): AccessVerdict;
```

`canAccess(currentId, target, action)` 同步给出、不抛错，只看两边，不看是谁要做：同一会话、同一棵会话树与同一个场所里的在范围内，判不出来历的会话 id 拒绝，别的场所按读范围与「自动带进来的会话」判，操作一律在范围外。逐条的规则见 [session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)。

被动的取法（被动注入）只看 `passive`；有人要的取法（工具）不看它，照 `inRange` 判。读范围与「自动带进来的会话」是参考实现的两个按会话字段（[plugin-session-manager](../plugins/plugin-session-manager.md#配置)），各是一组「平台:类型」，`*` 是全部，缺省都是全部，对所有人一样；参考实现经会话设置读它们，会话设置不在时与值写坏了时按一项不勾。拒绝的原因是文字对象，交给模型的取它的 `source`，不写平台名。

一次搜很多会话的工具用同一个参数写明搜哪些会话，声明与认法都在这里：

```ts
/** 工具参数 sessions 的声明（字符串列表） */
const SESSIONS_PARAM: ToolParameterProperty;
/** 参数里写的 names 指哪些会话；写了会话表里没有的会话或类时交回 error */
function sessionsToSearch(
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
  currentId: string,
  names: readonly string[] | undefined,
): SessionSearch | { error: string };
interface SessionSearch {
  judgments: AccessVerdict[];                // 交给 approveFor：点名的各会话的判定
  all: boolean;                              // 写了 *
  includes(sessionId: string): boolean;      // 这个会话搜不搜
}
```

| 写法 | 搜的会话 | 交的判定 |
|---|---|---|
| `auto`，不写与空列表同它 | 在范围内的 | 没有 |
| `current` | 本会话树 | 没有 |
| 「平台:类型」（如 `onebot:private`） | 会话表里这一类的各会话，连它们派出的子会话 | 逐个 |
| 会话 id | 那一个 | 它的 |
| `*` | 判得出来历的全部 | 一项范围外的 |

工具先把 `judgments` 交给 `approveFor`，过了再按 `includes` 搜：全在范围内的不出卡，有一个在范围外就要批，判不出来历的拒。先用 `includes` 从会话表里挑出要搜的会话、交给存储过滤，免得别的会话的内容占满取回的条数。

取会话树与类的两个函数：`sessionTreeOf(sessionId, sessionManager)` 是会话树里各会话的 id（根会话与各级子会话；会话管理不在、会话不在表里或父会话链断了时只有它自己），`sessionTypeOf(info, lookup)` 是会话的「平台:类型」（子会话取根会话的，判不出的为 `undefined`；owner 的面的类型是导出的 `SURFACE_TYPE`）。

## 场所与工作区

每个会话恰好一个场所，子会话取根会话的。场所管归属与插件按场所存的数据（如会话设置的场所层），也划出对别的会话做事的范围：同一个场所的会话互相在范围内（见上文「对别的会话做事」）；碰本机按会话的档位（见 [api-reach](./api-reach.md)）。

```ts
interface SessionPlace {
  kind: 'window' | 'workspace';   // window：IM 的群与私聊（含 owner 自己的）；workspace：本机的工作区
  key: string;                    // 窗口为 `平台:类型:目标`；工作区为 `workspace:<id>`，默认工作区为 `workspace:default`
}
interface PlaceInfo extends SessionPlace {
  name?: string;                  // 显示名；默认工作区没有，显示经 placeLabel。工作区的目录经 WorkspaceInfo 取
  metadata?: Record<string, unknown>;  // 插件按场所存的数据，经 updatePlace 合并式改，随场所记录落盘
  extraRoots?: string[];               // 附加可写目录（真实路径）：这个场所里的会话共用，只经 setExtraRoots 改
}
interface WorkspaceInfo {
  id: string;                     // 默认工作区为 default
  name?: string;
  root?: string;
  unregistering?: true;           // 正在取消登记（removeWorkspace 开始到它落定）时带
}
/** 场所的显示名：没有名字时为「默认工作区」（文字对象） */
function placeLabel(place: Pick<PlaceInfo, 'name'>): string | TextRef;
```

`placeOf(sessionId)` 按根会话取第一条：

1. 有出生平台的为窗口，owner 自己的 IM 私聊也一样：键由 api-gateway 的 `windowKey` 拼出，不含机器人账号，同一个群里两个账号的会话是同一个窗口。聊天窗口缺失（读表时类型不对被去掉）或目标为空的坏数据同样为窗口，键里缺的段按空串拼，日志点名一次，不落进默认工作区：owner 给工作区设的值不会套到房间上。
2. 没有出生平台的按根会话记下的工作区：有值的为 `workspace:<id>`；没有的为默认工作区——WebUI 与终端在默认工作区建的会话、没有发起会话的内部会话（`mcp-server`、工作流、定时任务）、按 ID 建档（不带来源字段）的会话，以及会话表里没有的 ID。记下的工作区没有记录（坏数据）时按默认工作区，日志点名。

场所记录 `{ key, kind, name?, root?, metadata?, extraRoots?, createdAt, updatedAt }` 存在记忆后端元数据的 `places` 命名空间，与会话表一同跟随选中的记忆后端加载与写回。`listPlaces()` 列出全部场所记录（默认工作区在前，其余按键排）；`updatePlace(key, { metadata })` 合并式改 `metadata`（顶层键整键替换），没有这个键的记录时抛错。默认工作区的记录在激活时补上；窗口的记录在 IM 房间建档（`openRoom`）时建，显示名取群名或对方昵称，随出生平台的入站更新，这之前写附加目录的先建上（显示名先用场所键）；删除会话不删场所，同一窗口换了会话照样取到它的数据（如场所层的设置）。窗口场所不提供删除。

场所有文件夹，会话的主目录就是它（现算、不存，子会话随根会话）：窗口是 `<places>/<平台段>/<类型段>/<目标段>`（三段由 api-gateway 的 `windowDirSegments` 按窗口键转义），默认工作区是默认工作区目录，项目工作区是登记时记下的目录。会话管理只给场所，主目录由用到它的一方按场所算（触及，见 [plugin-reach](../plugins/plugin-reach.md)）；窗口的文件夹不随建会话、收入站建出。

工作区：

- `addWorkspace(root)`：root 是已校验的真实路径（目录校验由调用方做），不是绝对路径时抛错。同一个真实路径只登记一个，已登记的返回那一个（`existed: true`），它正在取消登记时抛错；否则生成随机的固定编号（不由路径算），显示名取文件夹名，允许重名。
- `listWorkspaces()`：全部工作区，默认工作区在前，其后按登记先后。正在取消登记的照样列出，带 `unregistering: true`。目录在不在由用到它的一方在用时检查，不存储。
- `removeWorkspace(id)`：场所是这个工作区的会话树整棵删掉（含归档的；与 `deleteSession` 相同，停下在跑的回合、叫停各自名下的事、各发 `session:deleted`、清各自的数据），再删工作区记录（连同它的 `metadata`）；项目文件夹里的文件一律不动。取消登记期间在这个工作区里建根会话被拒（途中在还没删到的会话下开的子会话随会话树一起删）；删除开始后清理出错时工作区照样取消登记，错交给调用方（一处原样交出，几处合成一个 `AggregateError`）；取消登记期间它的目录不能再登记。默认工作区、没有记录的与正在取消登记的 ID 抛错；有要删的会话而贡献点服务不在时与 `deleteSession` 一样抛错，什么都不动。之后再添加同一个目录得到的是新工作区。

## 服务接口（节选）

描述符 `sessionManager`（`name: 'session-manager'`），调用型：业务层就是 `SessionManagerService` 形状的活句柄。

```ts
interface SessionManagerService {
  createSession(opts?, creation?: SessionCreation): Promise<SessionInfo>;
  getSession(id: string): SessionInfo | undefined;
  listSessions(filter?: { parentId?: string | null }): SessionInfo[];
  updateSession(id, updates: SessionUpdates): Promise<SessionInfo>;   // metadata 合并式改
  ensureSession(id, patch?): Promise<SessionInfo>;
  deleteSession(id: string): Promise<void>;                            // 叫停名下的事、等停完，再发 session:deleted、清数据
  recordInbound(message: IncomingMessage): Promise<boolean>;           // 入站的收录（不建档），可等待，交回要不要往下交
  findRoom(address: RoomAddress): SessionInfo | undefined;              // 按地址找 IM 房间
  openRoom(address: RoomAddress): SessionInfo;                          // 按地址找或建，同步登记
  roomSettled(sessionId: string): Promise<boolean>;                     // openRoom 建的房间落定（记录落了盘）
  generationOf(sessionId: string): number | undefined;                 // 开始删除的次数，分删除前后的两代，跨激活成立；读不出来时没有
  isRetired(sessionId: string): boolean;                               // 删过、不会再回来的会话（ID 由会话管理给的），跨激活成立
  clearing<T>(sessionId: string | undefined, clear: () => Promise<T>): Promise<T>; // 清消息历史，clear 是整次清空
  betweenClears<T>(sessionId: string, step: Promise<T> | (() => Promise<T>)): Promise<T>; // 在两次清消息历史之间做一步
  isClearing(sessionId: string): boolean;                              // 此刻正在清这个会话的消息历史
  canAccess(currentId: string, target: AccessTarget, action: AccessAction): AccessVerdict;  // 对别的会话做事，消费方经 accessOf 调
  createChildSession(parentId, opts?): Promise<SessionInfo>;
  getChildren(parentId: string): SessionInfo[];
  completeSession(id: string, result?: string): Promise<void>;

  setCurrentDir(sessionId: string, dir: string): Promise<void>;                    // 这个会话自己的当前目录
  setExtraRoots(place: SessionPlace, extraRoots: readonly string[]): Promise<void>; // 写到这个场所上

  placeOf(sessionId: string): SessionPlace;
  getPlace(key: string): PlaceInfo | undefined;
  listPlaces(): PlaceInfo[];
  updatePlace(key: string, updates: Pick<PlaceInfo, 'metadata'>): Promise<PlaceInfo>;
  addWorkspace(root: string): { workspace: WorkspaceInfo; existed: boolean };
  listWorkspaces(): WorkspaceInfo[];
  removeWorkspace(id: string): Promise<void>;

  updateSessionTitle(sessionId: string, title: string): Promise<void>;
}
```

> 完整签名以源码 `index.ts` 为准；上面是消费方最常用的部分。

事件：`session:created`、`session:updated`（建、删子会话时父会话的子会话列表也变了，父会话随后发一次）、`session:completed`、`session:stopping`（一个会话下面的各级子会话要一起停下：停它们的回合之前发，发的一方等监听器做完再停；监听方据此不再把停下的结果告诉这个会话与它们彼此）、`session:deleted`（会话已从表里摘掉、登记了的各方已停下它名下的事、它的数据还没清时发；监听方在这里忘掉按会话记的状态）。`openRoom` 建的房间的 `session:created` 在落定之内发，删除在自己之内发 `session:deleted`，两者都等监听器跑完：前者的监听器里等这个房间的落定或入站收录、后者的监听器里等按固定 ID 建档的这个会话的入站收录，会与发射方互相等着（见 [api-events](./api-events.md)）。

## 实现者

- [@aalis/plugin-session-manager](../plugins/plugin-session-manager.md) — 会话与场所记录、删过的会话 ID 与各会话删过的次数持久化到 `MemoryService` 的 `sessions`、`places`、`sessions-retired`、`sessions-deletions` namespace

## 相关

- 会话设置（层、读取器、`/session` 系列指令）见 [api-session-settings](./api-session-settings.md) 与 [plugin-session-settings](../plugins/plugin-session-settings.md)
- 会话在会话协议上的读写见 [api-session-protocol](./api-session-protocol.md)
