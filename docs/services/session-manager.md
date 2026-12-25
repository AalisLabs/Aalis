# 会话管理服务（session-manager）

> 受众：编写或消费「会话生命周期、场所与会话树」的第三方插件作者。
> 先读 [服务模型](../concepts/service-model.md) 与 [惰性服务访问](../concepts/lazy-service-access.md)；本文是它们在「会话」这个具体服务上的落点。按会话覆盖插件配置（会话设置）不在这里，见 [api-session-settings](../api/api-session-settings.md)。

## 1. 定位

session-manager 维护对话会话的生命周期（创建 / 查询 / 状态 / 树形父子关系）与场所。消费方经 `sessionManager.use` 调用，契约包 `@aalis/api-session-manager`，参考实现 `@aalis/plugin-session-manager`。

核心职责：

- **生命周期与会话树**：CRUD + 父子树 + `active/waiting/completed/error/archived` 状态机；会话状态由本插件**自治维护**（回合开始的 `agent:turn:before` 中间件翻 `active`，同一会话的最后一轮结束时由它收口，见 §7.1），并通过 `session:*` 事件广播（`plugin-session-manager/src/index.ts`）。IM 房间由平台适配器经 `openRoom` 按地址找或建（§6.6）；入站经可等待的 `recordInbound` 收录，网关在入站相位之前等它。
- **场所与工作区**：每个会话恰好一个场所（聊天窗口或工作区），子会话取根会话的；工作区由 owner 登记（§2.7）。
- **对别的会话做事**：一个会话读另一个会话的东西（历史、媒体、资料）或对它做操作（往里送消息、对那个聊天窗口做群管、发公告等）只有一条规则，就是 `canAccess`：给出在不在范围内与被动的取法能不能取，同一个场所的会话在范围内，别的场所读的范围是本插件的按会话字段；谁能做由门槛管（§2.8）。
- **插件按会话、按场所存的数据**：会话记录与场所记录各有一份 `metadata`，插件自己读写（§2.4）。session-manager 不认识设置：会话设置的场所层与本会话层由 [plugin-session-settings](../plugins/plugin-session-settings.md) 存在这里。

它**不是**消息存储——历史消息存在 `memory` 服务里；本服务只把会话元数据、场所记录、删过的会话 id 与各会话删过的次数持久化到 `memory` 的 metadata 命名空间 `sessions`、`places`、`sessions-retired` 与 `sessions-deletions`（`plugin-session-manager/src/index.ts`）。

## 2. 契约（`@aalis/api-session-manager/src/index.ts`）

### 2.1 服务接口 `SessionManagerService`（`index.ts`）

```ts
// CRUD（kind、idGenerated、来源字段、创建来源、所属工作区、当前目录、originInstance、lastReplyAt、lastTurn、
// tokens、historyClearedAt 由服务推出或写入，不收调用方经会话字段传值）
// creation 是建档专用的参数（创建来源、所属工作区），只有会话服务传（§2.6）
// 自生成的 id 与平台无关（子会话一样，不带父会话的 id）：适配器按会话记下的地址认领与出站，不看 id
createSession(opts?: NewSessionFields, creation?: SessionCreation): Promise<SessionInfo>;
getSession(id: string): SessionInfo | undefined;
listSessions(filter?: { parentId?: string | null }): SessionInfo[];
updateSession(id: string, updates: SessionUpdates): Promise<SessionInfo>;   // metadata 与原有的合并（顶层键整键替换）
// 按精确 id 幂等 upsert：命中 → 合并式 update（发 session:updated）；未命中 → 以传入 id（不自生成）建记录（状态缺省：有回合在跑为 active，否则 waiting；发 session:created）。
// 供在会话表里没有的会话上写设置时按原样 id 建档。按 id 建出的记录没有出生平台与创建来源，不会成为 IM 房间：房间只由 openRoom 建档（§6.6）。
// id 删过（isRetired）时抛错、不建档（§2.5）
ensureSession(id: string, patch?: SessionUpdates): Promise<SessionInfo>;
deleteSession(id: string): Promise<void>;            // 连同各级子会话：叫停名下的事、等停完，再发 session:deleted、清数据（§2.5）
// 入站的收录，可等待，不建档，交回要不要往下交（§2.5）
recordInbound(message: IncomingMessage): Promise<boolean>;
// 按地址找 IM 房间；按地址找或建，同步登记；找或建的房间落定（记录落了盘）时兑现（§6.6）
findRoom(address: RoomAddress): SessionInfo | undefined;
openRoom(address: RoomAddress): SessionInfo;
roomSettled(sessionId: string): Promise<boolean>;
// 这个会话开始删除的次数：开始删除时加一，跟会话表一起落盘，会话表读不出来时没有；网关与 agent 按它认出删除之前的一代，记着往后
// 要做的事的一方按它认出记下之后删过，都用契约的 deletedSince 判（§2.5）
generationOf(sessionId: string): number | undefined;
// 删过、不会再回来的会话（id 由会话管理给的，从开始删除那一步起）：跟会话表一起落盘，重新激活、重启之后照样认得（§2.5）
isRetired(sessionId: string): boolean;
// 在两次清消息历史之间做一步：往历史里写旧消息的一方经它与清空错开（§2.5）
clearing<T>(sessionId: string | undefined, clear: () => Promise<T>): Promise<T>;
betweenClears<T>(sessionId: string, step: Promise<T> | (() => Promise<T>)): Promise<T>;
// 此刻正在清这个会话的消息历史：一个接一个补几个会话的一方轮到写时先问它，正在清的先放下
isClearing(sessionId: string): boolean;

// 对别的会话做事（§2.8）：目标是会话 id 或聊天地址，动作是读或操作；同步，不抛错。消费方经契约的 accessOf 调
canAccess(currentId: string, target: AccessTarget, action: AccessAction): AccessVerdict;

// 树形
  // 父会话未建档时（带 source 的注入回合落在还没建档的会话上）先按原样 id 兜底建档，再挂子会话；兜底建的档没有来源字段与创建来源，是空记录（§2.5）；
  // 父会话的 id 删过时抛错，子会话不建
createChildSession(parentId: string, opts?: Omit<NewSessionFields, 'parentId'>): Promise<SessionInfo>;
getChildren(parentId: string): SessionInfo[];

// 生命周期
completeSession(id: string, result?: string): Promise<void>;   // 触发 session:completed

// 当前目录与附加目录（§2.6）：当前目录是每个会话自己的，全部会话都有；附加目录写在场所上，同一个场所里的会话共用，
// 按场所写（没有会话的工作区也能写）。会话不存在、给的目录不是绝对路径时抛错，写附加目录时工作区没有记录、种类与键
// 对不上也抛错；改了发 session:updated
setCurrentDir(sessionId: string, dir: string): Promise<void>;
setExtraRoots(place: SessionPlace, extraRoots: readonly string[]): Promise<void>;

// 场所与工作区（§2.7）
placeOf(sessionId: string): SessionPlace;
getPlace(key: string): PlaceInfo | undefined;
listPlaces(): PlaceInfo[];                                    // 默认工作区在前，其余按键排
updatePlace(key: string, updates: Pick<PlaceInfo, 'metadata'>): Promise<PlaceInfo>;   // metadata 合并式改，随会话表落盘
addWorkspace(root: string): { workspace: WorkspaceInfo; existed: boolean };
listWorkspaces(): WorkspaceInfo[];
removeWorkspace(id: string): Promise<void>;

// 标题
updateSessionTitle(sessionId: string, title: string): Promise<void>;
```

`getSession` / `listSessions` / `getChildren` / `canAccess` / `placeOf` / `getPlace` / `listPlaces` / `listWorkspaces` 是**同步**方法（读内存里的会话表与场所表），不要 `await`。

### 2.2 重要类型

`SessionInfo`（`index.ts`）——会话本体：

```ts
interface SessionInfo {
  id: string;
  name?: string;                   // 没取名的没有，显示经 sessionLabel
  title?: string;                  // AI 总结或父会话指定
  parentId?: string;               // 根会话为 undefined
  children: string[];
  status: 'active' | 'waiting' | 'completed' | 'error' | 'archived';
  createdAt: number; updatedAt: number;
  createdFrom?: string;            // 创建来源：建这个会话的审批面的登记名（§2.6）
  inputContext?: string;           // 父会话传入的指令 / 上下文（见 §6.3）
  result?: string;                 // 最近一轮交回的结果，子会话完成后填，供向父会话汇报；新一轮开始时去掉
  metadata?: Record<string, unknown>;  // 插件按会话存的数据（§2.4）
  kind: 'owner' | 'room' | 'task'; // SessionKind，见下
  idGenerated?: boolean;           // id 由会话管理给的（openRoom、createSession 建的）为 true；删掉之后算不算删过只据它定，没有它的不算（§2.5）
  originPlatform?: string;         // 出生平台：IM 房间建档时记下（§6.6）；只有房间的根会话带
  originChat?: { type: string; multiParty: boolean; selfId?: string; targetId: string };  // 聊天窗口：与出生平台同时记下
  workspace?: string;              // 所属工作区的 id；缺省即默认工作区。只有根会话带（§2.6）
  currentDir?: string;             // 当前目录：每个会话各带一份，没有值时为场所的主目录（§2.6）
  originInstance?: string;         // 有出生平台的房间：接管它的平台适配器的插件实例 id（§6.6），只供列表分组
  lastReplyAt?: number;            // 她最近一次开口的时间：回合结局为 replied 时写入（§7.1）
  lastTurn?: { outcome: 'replied' | 'silent' | 'aborted' | 'interrupted' | 'error'; endedAt: number; error?: string | TextRef; origin?: FromTurn };  // 最近结束的一轮（§7.1）
  tokens?: { input: number; output: number };  // 这个会话自己的模型调用累计的 token，不含子会话（§7.4）
  historyClearedAt?: number;       // 最近一次清成消息历史的时刻，没清过的没有（§2.5）
}
```

`kind` 只按 `parentId` 与出生平台推出，新建、建档与加载入表时覆盖写入，调用方和存储提供的种类都不采信。会话种类由纯函数 `sessionKind({ parentId, originPlatform })` 给出：有父会话为 `task`，有出生平台的为 `room`（IM 房间，含 owner 自己的 QQ 私聊），其余为 `owner`。会话列表的分区（`room` 的进「IM 房间」，其余进「我的」（`owner`），子会话随根会话）、会话设置字段的 `appliesTo` 与会话协议的会话种类都按它。`owner` 只表示「没有出生平台」：包括 `mcp-server`、工作流的锚会话与定时任务指定的目标会话，并不都是 owner 本人在说话，不能拿来判断「owner 在场」。

### 2.3 事件 augmentation（`index.ts`）

本 `-api` 包通过 `declare module '@aalis/api-events'` 增量声明了会话生命周期的事件到 `EventMap`：

```ts
'session:created':   [session: SessionInfo];
'session:updated':   [session: SessionInfo];
'session:completed': [session: SessionInfo];
'session:stopping':  [sessionId: string, below: readonly string[]];   // 会话下面的各级子会话要一起停下：停它们的回合之前发
'session:deleted':   [sessionId: string];   // 会话已从表里摘掉、登记了的各方已停下它名下的事、它的数据还没清时发（§2.5）
```

建、删子会话时父会话的子会话列表也变了：子会话的 `session:created` 或 `session:deleted` 之后，父会话仍在当前表时随后发一次 `session:updated`。会话列表据此更新父会话的子会话数（[plugin-session-server](../plugins/plugin-session-server.md) 的增量推送）。

`openRoom` 建的房间的 `session:created` 在落定之内发（§2.1 的 `roomSettled`），删除在自己之内发 `session:deleted`（§2.5），两者都等监听器跑完：前者的监听器里等这个房间的落定或入站收录、后者的监听器里等按固定 id 建档的这个会话的入站收录，会与发射方互相等着。

本 `-api` 包还经 `declare module '@aalis/api-contributions'` 声明了贡献点 `session:holdings`：会在会话里留下在跑或排好要跑的事（在跑的一轮、后台任务、定时任务等）、删会话会把它停下或撤掉的插件登记一份 `SessionHoldings { id, label, count(sessionIds), stop(sessionIds) }`。`count` 同步给出这些会话名下此刻有几个（子会话由调用方展开），删除确认据它列出；`stop` 停下或撤掉、等收尾再兑现，删除时由会话管理在发 `session:deleted` 之前调（§2.5）。登记随登记它的激活撤回，不在的插件不列、不停。

**只想监听这些事件**（而不调用服务）的插件也应当依赖本 `-api` 包——它锚定了 `import type {} from '@aalis/core'` 让 augmentation 生效（`index.ts`）。

### 2.4 插件按会话、按场所存的数据（`metadata`）

会话记录与场所记录各有一份 `metadata`（`Record<string, unknown>`），供插件自由使用：随记录落盘、随记录删除，改法都是合并式（顶层键整键替换）——会话经 `updateSession(id, { metadata })`，场所经 `updatePlace(key, { metadata })`。会话管理不解读它，插件各用自己的顶层键，免得互相覆盖。

会话设置就是这样存的：[plugin-session-settings](../plugins/plugin-session-settings.md) 把场所层与本会话层的值放在两种记录的 `metadata['session-settings']` 里，平台档、平台类型档放在宿主配置文档的 `sessionConfig` 里，全局层就是各插件的插件配置。层、解析与读取器见 [api-session-settings](../api/api-session-settings.md)。会话管理没有设置接口，也不发设置变化的事件。

建会话时调用方给的 `metadata` 原样存下，里面的 `title`、`inputContext` 不当成同名字段读：标题与任务指令只认同名字段（§6.3）。

### 2.5 收录、空记录、删除与清空

- **收录**：`recordInbound(message)` 是入站的收录，可等待，不建档，交回要不要往下交：IM 房间由适配器经 `openRoom` 建档（§6.6），按 id 建出的空记录也不因入站成为房间。带着删过的 id（`isRetired`）的交回 `false`（删除之前的一代，网关放掉；从开始删除那一步起，删完之后、会话管理重新激活与重启之后也一样）；别的会话正在删除时先等删除做完；`openRoom` 建的档还没落定时先等它落定（带 `source` 的一样），没能落盘的交回 `false`；落在会话表里有的会话上的真人入站，出生平台自己的补名、更新窗口的显示名，还没记下所属实例的再解析一次，不等这些。网关在入站相位之前、会话管理在场时等它，所以指令、回复策略、agent、记忆、人设、工具等读取方看到的都是建档落定、带聊天窗口的会话；建档已落定的房间不等。
- **空记录**：`isUnfiled(root)` 判根会话是不是按 id 兜底建档留下的空记录（没有出生平台与创建来源）。会话设置对空记录不取场所层；会话协议的会话摘要对它不给场所；`placeOf` 对它照旧回默认工作区。参考实现与会话设置都用这一个判定。
- **删除**：`deleteSession(id)` 连同下面各级子会话删除，先从表里摘掉、删完各级子会话，再调贡献点 `session:holdings` 登记的各份的 `stop` 叫停这个会话名下的事，一起发、全部落定之后才发 `session:deleted`、经 `memory:clear`（范围 `session`）清它的消息历史与各插件按会话存的数据。所以任何一方删文件、清数据之前，这个会话名下在跑的都已停下，回合中途落库的几条不会留在已删会话的归档里。`stop` 抛错与 `memory:clear` 报告的失败项都不拦住其余步骤，删完之后一起交给调用方。另一处先开始或中途开始删除子会话时，父会话也等它清完，失败由发起该次删除的一方报告。子会话的删除回调若反过来等父会话删除完成，双方就会互等。有要删的会话而贡献点服务不在时抛错，什么都不动。第一方登记的有三份：agent 停下在跑的一轮、放掉排着的输入，工具注册表停下它的后台任务（落成 stopped、不通知、等它们落定），定时任务删掉指着它的动态任务（配置文件里指着删过的会话的到点不执行、发提示；删除那一刻定时任务不在的，它激活时按 `generationOf` 认出来，见 [plugin-scheduler](../plugins/plugin-scheduler.md)）。`session:deleted` 的监听方在这里忘掉按会话记的状态：工具注册表删掉它的后台任务登记，子代理清掉它的定时器，触发策略停掉它的闲置定时器。摘掉之后整个删除（先删各级子会话，再叫停、发事件、清数据）经 agent 的 `clearing` 包住：删子会话之前就停下这个会话的回合并等它收尾（没有时限：不响应中止的工具会让删除一直等到它返回），按住到清完；叫停与别的监听方（临时区、上传文件、时间线）跑的时候回合已经停下。摘掉的同一步换这个会话的代号（`generationOf`），网关交给 agent 之前、agent 交给通道之前比它放掉删除之前的一代；删除期间到的同一会话的消息怎么处理（新的一代与旧的一代）见 [api-session-manager](../api/api-session-manager.md) 的 `deleteSession`。参考实现删的是开始时认出的那几条会话记录，不在轮到时按 id 现取：一个会话的子会话在摘掉它之前取好（摘掉之后谁也挂不到它下面），删全部子会话（下一条）与取消登记工作区（§2.7）的目标在开始时取好；删一个要等，途中被单独删掉、又按同一个 id 建回来的会话（按 id 兜底建档，或在它的 id 上开子会话）不是那一条，连同它下面新开的子会话留着，也不算进删掉的个数。
- **清空连带删除子会话**：一个会话的消息历史被清空（`memory:clear` 没指定类型或类型含 `context`，且消息历史那一行清成功，按 api-memory 的 `historyCleared` 判）时，参考实现在 `next()` 之后删除它的子会话：范围为 `session` 删这个会话的，为 `all` 删全部子会话。只清别的类型（如 `/clear -t image`）或消息历史没清成时不删。plugin-commands 的 `/clear` 回执据此多一行「已删除 N 个子会话」。
- **清空与补旧消息错开**：清成了的给清到的会话记下此刻（`historyClearedAt`，随会话落盘，会话删了随之没有），没清成的不改。取清完时的，不取开始时的：清空期间收到的等清完才进历史，不会被当成漏收的再补一份。往历史里写旧消息的一方（平台适配器补存档）不补发送时间比它早的，写的那一步经 `betweenClears`，与清空互相等：只在这一步里再比一次时刻、写进历史，取消息与下附件放在外面，人敲 `/clear` 不用等它们。等的是整次清空（`clearing`，由网关的 `clearing` 包着调）做完、等着的都放开，不是历史清掉的那一刻：之后可能还在停子会话，这期间收到的还没进历史。清空还在等在做的各步时，新来的步照做、清空也等它，每个会话只让一回。agent 停下时的收尾早就在写了，拦不下，交来的是它的 Promise：正在清的那一次不等它，之后的清空都等它写完，那一次没清成、又来一次的也清得干净。会话管理停用时等在跑的清空清完，时刻随会话落盘。
- 调用方给 `createSession` 传入 `parentId` 时，父会话必须已在表里。找不到父会话时，服务抛错，不建子会话。
- **删过的 id 不再建档**：`ensureSession` 遇到删过的 id（`isRetired`，删除进行中的也是）抛错、不建档，`createChildSession` 给还没建档的父会话兜底建档经它，同样抛错。等建档返回时，父记录已被删除或替换的，也抛错、不插入子会话。上面删除一条里途中被单独删掉、又按同一个 id 建回来的，只有没有 `idGenerated` 的记录建得回来。`ensureSession` 等这个 id 的删除清完才建档。

### 2.6 来源字段、创建来源、所属工作区、附加目录与房间类别

会话之间的差别按字段判，不按会话 id 的写法，也不靠 id 里有没有冒号：

- **来源字段**（`originPlatform`、`originChat`）：IM 房间的出生平台与聊天窗口，经 `openRoom` 建档时按地址记下（§6.6），之后不变，聊天窗口的多方标记也不随适配器的声明改动。只有房间的根会话带，子会话按根会话取（纯函数 `rootSessionOf(info, lookup)`；父会话链断了的没有根会话）。按 id 建档（`ensureSession`、`createChildSession` 给父会话兜底建档）的记录不带，入站也不把它补成房间，是空记录（§2.5）；读表时缺这两个字段的记录按没有出生平台，运行时不从 id 推。
- **创建来源**（`createdFrom`）：建这个会话的审批面的登记名，只在建档时经专用参数写：`createSession` 的第二个参数（`SessionCreation`），不并进 `NewSessionFields`。只有会话服务写：owner 连接调用 `session/create` 时写这条连接所在审批面的登记名（`webui`）。已有的记录不改。专用参数只给根会话：`createSession` 带 `parentId` 又带它时抛错，会话服务建子会话时不传，子会话按根会话取。
- **所属工作区**（`workspace`）：只在建档时经 `SessionCreation` 写，只用于根会话（带了 `parentId` 抛错）。`workspace` 是工作区的 id，须有记录，不带或带 `default` 即默认工作区、不记。
- **附加目录**（`extraRoots`）：记在场所记录上，同一个场所里的会话共用，没有时不写。只经 `setExtraRoots(场所, 目录)` 改：整份替换这个场所的那一份，给空列表即去掉，给场所是它的根会话各发一次 `session:updated`。收的是场所（`SessionPlace`），不收会话 id：没有会话的工作区也要能写，会话所在的场所经 `placeOf` 取（子会话随根会话）。窗口还没有记录时建上，工作区没有记录（键对不上任何工作区、已取消登记）、种类与键或与已有的记录对不上时抛错。新值在第一次等待之前就改好：读了场所的附加目录、不等待就调它的，中间插不进别的改动（触及服务增删附加目录靠这一点不记下重叠的目录）。
- **当前目录**（`currentDir`）：建档不写，没有值即场所的主目录；子会话建时取父会话此刻的值，之后各改各的，子会话改当前目录不影响父会话。经 `setCurrentDir` 改，全部会话都有；它也是会话状态（`checkpoint:state`，见 [plugin-checkpoint](../plugins/plugin-checkpoint.md#会话状态)），回滚对话时换回那一轮开始时的。
- 目录都是真实路径，由调用方校验。所属工作区与当前目录随会话表持久化，任何清空都不清，删除会话时随记录删除；附加目录随场所记录持久化，删会话不动它，取消登记工作区时随记录删除（读回时的校验见 §2.7）。

这几项在 `createSession`、`createChildSession`、`ensureSession` 的会话字段参数里带上一律丢弃。读表时类型不对的（来源字段、创建来源、所属工作区、当前目录）去掉这一项照常载入，并告警；当前目录不是绝对路径的同样去掉；不认识的字段照常留着、不告警。

**房间类别**：纯函数 `roomClass(info, lookup, isOwner)` 按这些字段判这个会话的受众里有谁，子会话取根会话的。它用在按受众定的行为上，如网关的结构性放行、摘要模板、检查点的默认范围、发送者前缀与上传的文件内不内联：

| 会话 | 房间类别 |
|---|---|
| 有出生平台、聊天窗口为多方 | `room` |
| 有出生平台、一对一、对端是 owner 身份（`isOwner(originPlatform, originChat.targetId)`，谓词由调用方传入） | `owner-only` |
| 有出生平台、其余一对一 | `room` |
| 没有出生平台、带创建来源（WebUI 新建的、终端的，含项目工作区里的） | `owner-only` |
| 其余：不在会话表里的、按 id 建档的、`mcp-server`、工作流与定时任务的会话 | `internal` |

只认多方标记，不认类型名；判不出的一律 `internal`，失败关闭。

**从别的平台插话**：纯函数 `fromElsewhere(message, sessionManager)` 判一条入站是不是从别的平台发进房间的（owner 从 WebUI 往群里插话）：入口平台与房间（子会话取根会话）的出生平台不同。`sessionManager` 只用 `present` 与 `use`；会话管理缺席、房间没有出生平台时判不出，按否。

### 2.7 场所与工作区

每个会话恰好一个场所（`SessionPlace`：`kind` 为 `window` 或 `workspace`，`key` 是场所键），子会话取根会话的；场所管归属与插件按场所存的数据（如会话设置的场所层），也划出对别的会话做事的范围（§2.8）。`placeOf(sessionId)` 按根会话取第一条：

1. 有出生平台的为窗口，owner 自己的 IM 私聊也一样：键是 api-gateway 的 `windowKey` 拼出的 `平台:类型:目标`，不含机器人账号，同一个群里两个账号的会话是同一个窗口。聊天窗口缺失（读表时类型不对被去掉）或目标为空的坏数据同样为窗口，键里缺的段按空串拼，日志点名一次，不落进默认工作区，免得 owner 给工作区设的值套到房间上。这样的几条记录同在一个窗口里，主目录、场所层的设置与附加目录都共用。
2. 没有出生平台的按根会话记下的工作区：有值的为 `workspace:<id>`；没有的为默认工作区（默认工作区里建的 WebUI 与终端会话、`mcp-server`、工作流与定时任务的会话、按 id 建档的会话、会话表里没有的 id）。记下的工作区没有记录（坏数据）时按默认工作区，日志点名。

场所记录 `{ key, kind, name?, root?, metadata?, extraRoots?, createdAt, updatedAt }` 存在 metadata 命名空间 `places`，与会话表一同跟随本插件选中的记忆后端加载与写回；必填字段不对（含类别与键对不上、项目工作区的目录不是绝对路径）的不载入，移到 `places-rejected`；目录只有项目工作区带，窗口与默认工作区的记录带着的去掉并告警；附加目录类型不对、或里面有不是绝对路径的，去掉这一项照常载入，并告警。默认工作区的记录（没有名字，显示经 `placeLabel` 写「默认工作区」）在加载后补上；窗口的记录在 IM 房间建档时建（§6.6），显示名取群名或对方昵称、随出生平台的入站更新，这之前写附加目录的先建上（显示名先用场所键）；删除会话不删场所，同一窗口换了会话（另一个机器人账号的会话、以后的 `/new`）照样取到场所的数据。`getPlace(key)` 回这条记录（工作区的目录经 `listWorkspaces` 取），`listPlaces()` 列出全部，`updatePlace` 合并式改它的 `metadata`、随会话表落盘，没有这个键的记录时抛错。

会话的主目录就是场所的文件夹，现算、不存：窗口是 `<places>/<平台段>/<类型段>/<目标段>`（三段由 api-gateway 的 `windowDirSegments` 按窗口键转义），默认工作区是默认工作区目录，项目工作区是登记时记在场所记录上的目录；子会话随根会话。会话管理只给场所，不用宿主路径；主目录由用到它的一方按场所算（参考实现里是触及服务，见 [plugin-reach](../plugins/plugin-reach.md)）。窗口的文件夹不随建会话、建房间建出。

工作区由 owner 经会话服务登记，会话管理只管记录：

- `addWorkspace(root)`：root 是已校验的真实路径，目录校验由调用方做，不是绝对路径时抛错。同一个真实路径只登记一个，已登记的返回那一个（`existed: true`），它正在取消登记时抛错；否则生成随机的固定编号（不由路径算：目录改名或搬走后记录还在），显示名取文件夹名，允许重名。
- `listWorkspaces()`：默认工作区在前，其后按登记先后；正在取消登记的照样列出，带 `unregistering: true`；目录在不在不存储，由用到它的一方在用时检查。
- `removeWorkspace(id)`：场所是这个工作区的会话树整棵删掉（含归档的，与 `deleteSession` 相同：停下在跑的回合、叫停各自名下的事、各发 `session:deleted`、清各自的数据），再删工作区记录（连同它的 `metadata`）；项目文件夹里的文件一律不动。取消登记期间在这个工作区里建根会话被拒（途中在还没删到的会话下开的子会话随会话树一起删）；删除开始后清理出错时工作区照样取消登记，错交给调用方（一处原样交出，几处合成一个 `AggregateError`）；取消登记期间它的目录不能再登记。默认工作区、没有记录的与正在取消登记的 id 抛错；有要删的会话而贡献点服务不在时与 `deleteSession` 一样抛错，什么都不动。再添加同一个目录得到的是新工作区。

### 2.8 对别的会话做事

`canAccess(currentId, target, action)` 是对别的会话做事的唯一规则。目标 `target` 是会话 id，或聊天窗口的地址（`ChatAddress`：平台、机器人账号、类型名、目标与多方标记；会话表里没有这个窗口也判得出，如按群号操作一个从没聊过的群）；动作 `action` 是读（`'read'`：历史、媒体、记忆、关系图、群资料）或操作（`'operate'`：往里送消息、对那个聊天窗口做群管、发公告等）。回判定：判得出来历的回 `{ ok: true, inRange, passive }`（在不在范围内，被动的取法能不能取），判不出的回 `{ ok: false, reason }`（`reason` 是文字对象，交给模型的取它的 `source`）。只看两边，不看是谁要做。依次：

1. 同一会话 id、两边都找得到根会话（都在会话表里、父会话链没断）且是同一个（同一棵会话树），或目标地址就是当前会话所在的聊天窗口（窗口键相同：平台、类型名、目标，不比机器人账号）：在范围内；被动的取法读时能取。根会话是第 2 条里判不出的空记录或缺聊天窗口的记录时也一样，同一棵树里互相读与操作照样在范围内。两边都找不到根会话的不算同一棵。
2. 目标是会话 id、任一边的根会话判不出：拒绝，原因是契约导出的 `ACCESS_UNKNOWN`。判不出的有：不在会话表里、父会话链断了、按 id 兜底建档的空记录（§2.5）、有出生平台却没有聊天窗口（读表时聊天窗口类型不对被去掉的坏数据、只记了出生平台的旧记录）。过了这一步，根会话只有两种：IM 房间（出生平台加聊天窗口）与 owner 的面（有创建来源：WebUI、终端与项目会话）。目标是聊天地址而当前会话判不出：不知道它在哪个窗口，在范围外，不拒。
3. 目标是会话 id、与当前会话在同一个场所（`placeOf`：同一个聊天窗口，或网页、终端里同一个工作区）：读与操作都在范围内。
4. 别的场所：读时目标是多方的会话（群）、它的「平台:类型」在当前会话的「能读到的会话」（`readScope`）里才在范围内，一对一窗口与 owner 的面在范围外；操作一律在范围外，不读「能读到的会话」。「平台:类型」：IM 房间取出生平台与聊天窗口的类型名，owner 的面取创建来源与 `private`（第一方的登记名 `webui` 与平台名相同，终端客户端经 WebUI 连进来，它建的会话也是 `webui:private`），聊天地址取它自己的平台与类型名。
5. 被动的取法（`passive`，第 1 条之外）：读时看目标的「平台:类型」在不在当前会话的「自动带进来的会话」（`passiveScope`）里，与读范围各管各的；操作恒为否。两项经会话设置按会话读，会话设置不在时读不出某个会话收窄过的值，都按一项不勾（不退回全局层的值）；值写坏了的同样按一项不勾。

「能读到的会话」与「自动带进来的会话」是参考实现 configSchema 里的按会话字段（[plugin-session-manager](../plugins/plugin-session-manager.md#配置)），各是一组「平台:类型」（如 `onebot:group`），`*` 是全部（含以后才接上的平台与类型），缺省都是全部；按当前会话取生效值，对所有人一样。只看发起的那个会话的，是单向的：一个会话收窄了只挡它去读别的会话，别的会话能不能读它看它们自己的这两项。范围外的不是拒：谁能让她去做由各工具的门槛管。

碰别的会话的工具声明 `touches`（读的写 `session:read`，操作的写 `session:operate`），把判定经工具调用上下文的 `approveFor` 交给权限守卫：要做的全部在范围内（判定的 `inRange`）时按范围内门槛与声明的确认，否则按普通门槛、一律要确认，门槛不够与要确认的出卡（见 [plugin-authority](../plugins/plugin-authority.md)）。所以一对一窗口与 owner 的面勾不勾进「能读到的会话」不改工具的结果（别的场所的这些一律在范围外），读范围管的是群这类多方窗口。一次搜很多会话的工具（`recent_messages`、`session_search_messages`、`memory_recall` 与关系图读图的工具）用参数 `sessions` 写明搜哪些，写法与判法是契约的 `SESSIONS_PARAM` 与 `sessionsToSearch`：不写按在范围内的，点名的各会话的判定交给守卫，有一个在范围外就要批。关系图按证据记的来源会话判：事件、实体与边至少一条证据在要搜的会话里才取，人物只取有取得到的边连着的。`/relation show`、`/relation orphans` 没有这个参数，只取范围内的，全图只给 owner。选了声明 `session:read` 的工具的会话，参考实现另把「能读到哪几类会话、哪几类在范围外」写进提示词（贡献点 `agent:prompt`，锚位 `context`），她据此知道搜得到什么、什么要点名。跨会话历史与向量记忆的被动注入、关系图的注入只取被动的取法能取的（`passive`），不看是谁在这一轮：「自动带进来的会话」缺省是全部，含 owner 在网页与终端上的会话与一对一私聊，群里的一轮会自动带进这些会话里的内容，要收窄在会话设置里改。不出卡的几处：列会话（`session_list` 与传话、空闲通知按名字找目标）、她回复里存储地址的媒体标记与取文件进本机（`file_take`）只认判得出来历、并且在范围内（`inRange`）的，或这一轮的人都是 owner 的；界面下载句柄的读者是 owner，判得出来历的就签（api-media 的 `attachmentForOwner`）。

消费方一律调契约的包装函数 `accessOf(sessionManager, currentId, target, action)`，不直接调方法、不各写退路：会话管理在时转调 `canAccess`；不在时同一会话 id 在范围内（被动的取法读时能取），别的会话 id 回 `ACCESS_UNKNOWN`，聊天地址在范围外（判不出当前会话在哪个窗口）。第一方消费方，读：session-history 服务的 `getHistory`（`session_get_history`、`onebot_get_session_history` 都经它）、plugin-tool-onebot 的 `onebot_get_msg` 与 `onebot_download_attachment`（按消息所在的会话，放行后才下载附件）、`onebot_get_recent_msgs`（只看当前会话的）、`onebot_get_essence_msg_list`、`onebot_get_group_notice`、`onebot_get_group_files` 与 `onebot_download_group_file`（目标群的会话）、`onebot_get_forward_msg`（取的转发按收到它的会话：几处收到的是同一份，挑一处判，在范围内的优先；没展开过的过了才向实现端当场获取，从没收到过的判不出）与按群号或 QQ 号查资料的工具（含 `onebot_resolve_session_id`，按聊天地址）、plugin-memory-history 的被动注入与 `recent_messages`、plugin-tool-session 的 `session_read_message` 与 `session_search_messages`、plugin-memory-vector 的被动召回与 `memory_recall`（命中按所在的会话判）、plugin-user-relation 的注入、读图的工具与 `/relation show`、`/relation orphans`（事件、实体与关系按证据记的来源会话判）、plugin-subagent 的 `session_list` 与 `session_notify_idle`、plugin-prompt-budget 的 `prompt_budget_info`（查别的会话的 token 用量）、plugin-checkpoint 的 `file_versions` 与 `file_restore`（按留下旧版本的会话），以及 plugin-image-sender、plugin-media、plugin-file-reader、plugin-draw、plugin-image-generation 与 plugin-tool-system 取别的会话的附件（`send_attachment`、`analyze_image`、`transcribe_audio`、`read_uploaded_file`、`draw_image`、`draw_animation`、`generate_image`、`file_take` 与她回复里存储地址的媒体标记，经 api-media 的 `attachmentScopeOf` 按附件所在的会话目录反查会话，见 [media 服务](./media.md#附件判据)）；操作：plugin-tool-onebot 按群号或 QQ 号对窗口做事的工具（群管、发与删群公告、群打卡、戳一戳、发合并转发，按聊天地址）、`onebot_recall_self`（目标会话的读与操作两项：结果与报错带回她在那里发过的话的预览）、`onebot_forward_single_msg`（消息所在会话的读与目标窗口的操作两项，消息在范围外的会话里时另要 owner 批）、plugin-subagent 的 `session_send`（目标会话的读与操作两项：往里送消息、在那边开一轮，对方那一轮的回复交回本会话）与 plugin-scheduler 的 `scheduler_create_job`（目标会话）。用户档案给的是整理出的事实，不经这条规则（[安全模型](../concepts/security-model.md)）。

消费方约定（新的跨会话取法照此接入）：

- **逐条按目标判**：每一样东西按它所在的会话（或要操作的窗口）调 `accessOf`，不按一批整体判，也不另设自己的范围；判不出来历的不取。
- **有人要的带这一轮的人，自动发生的不带**：有人要的取法（工具）把判定交给权限守卫，一次搜很多会话的经 `sessionsToSearch` 由参数写明搜哪些、点名的一并交判定；自动发生的取法（被动注入）不带人，只看判定里的 `passive`（不看 `inRange`）；哪些「平台:类型」自动带进来已算在 `passive` 里（当前会话的「自动带进来的会话」），取法不另设管私聊的开关。
- **取法自己给「用不用」的开关**：有人要的用工具分组开关；自动发生的在提供它的插件里有按会话的开关（跨会话历史的被动注入、向量记忆的跨会话召回、关系图的注入）；文件与媒体靠工具显式给地址，同一个工具既取本会话也取别的会话，不另设开关。开关只管用不用，能取哪些会话只看这里的判定。

## 3. 谁提供 / 谁消费

**提供方（唯一参考实现）**：`@aalis/plugin-session-manager`，在 `apply()` 里 `provide.use(sessionManager, manager, { label: '会话管理' })`（`plugin-session-manager/src/index.ts`）。完整依赖见 [包清单](../../packages/plugin-session-manager/package.json) 的 `aalis.service`。会话设置与宿主配置用来按会话读「能读到的会话」与「自动带进来的会话」。plugin-session-settings 以 required 用会话管理，两边一边 required、一边 optional：会话管理先激活，读取器的登记随会话设置上线补上，会话设置不在时别的场所的会话都在范围外，被动的只取同一会话与同一棵会话树里的（§2.8）。没有 `memory` 时直接拒绝启动（`index.ts`）。

**典型消费点**：

| 消费方 | 用法 | file:line |
| --- | --- | --- |
| `plugin-session-settings` | 场所层与本会话层的值存在场所与会话记录的 `metadata` 里（`listPlaces`、`updatePlace`、`updateSession`），可设的层里各工作区的先后照 `listWorkspaces`，按 `placeOf` 与 `isUnfiled` 定一个会话取哪几层；在会话表里没有的会话上写本会话层时先 `ensureSession` 建档；听 `session:created`、`session:deleted` 推设置变化 | `plugin-session-settings/src/provider.ts` |
| `plugin-gateway` | 收到入站就记下 `generationOf`，再等 `recordInbound`（交回 `false` 的放掉），每个前置相位之前与交给 agent 之前再比（§2.5）；按 `getSession` 与 `roomClass` 判目标会话的房间类别，`owner-only` 的跳过触发与流控两个相位（结构性放行；可选依赖，缺席时全部照常走） | `plugin-gateway/src/index.ts` |
| `plugin-adapter-onebot` | 收到消息与通知时按地址 `openRoom` 找或建会话（抛错的这一件放掉、记告警），等 `roomSettled` 落定再存附件、入档、把交回的 id 写进入站；出站、认领、平台动作与上传按 `getSession` 与 `roomAddressOf` 取会话记下的账号与窗口（必需依赖） | `plugin-adapter-onebot/src/index.ts` |
| `plugin-tool-onebot` | 当前会话的账号与窗口按 `roomAddressOf` 取；按调用方给的群号或 QQ 号找会话用 `findRoom`，还没有会话时报错、不建；按 id 取到的消息所在的窗口没有会话时按判不出来历拒绝（可选依赖，缺席时照实报它不在） | `plugin-tool-onebot/src/index.ts` |
| `plugin-chat-approval` | 审批发往它的根会话记下的聊天窗口（`rootSessionOf`、`roomAddressOf`），回复按消息所在会话记下的聊天窗口认；推审批与提示时按窗口的地址 `openRoom` 找或建、等 `roomSettled` 落定再发，那里的会话删掉之后照样推到另建的会话，抛错的按没送达算；各处按地址的 `roomKey` 记（可选依赖，缺席时不发、不认应答） | `plugin-chat-approval/src/index.ts` |
| `plugin-agent` | 按 `getSession` 判会话与它的根会话；登记 `session:holdings`（在跑的回合），删除时停下这个会话的回合并等它收尾；被按住的输入在等放开之前记下 `generationOf`、放开之后再比（§2.5） | `plugin-agent/src/index.ts` |
| `plugin-scheduler` | `scheduler_create_job` 收下之前对目标会话调 `accessOf` 交操作的判定（§2.8）；登记 `session:holdings`（定时任务），删除时删掉指着这个会话的动态任务；动态任务收下时记下目标会话的 `generationOf`，之后按 `deletedSince` 认目标删没删过；配置文件里的任务按 `isRetired` 认（§2.5） | `plugin-scheduler/src/index.ts` |
| `plugin-subagent` | `createChildSession(parentId, { name, title, inputContext: task, metadata })` 派子代理（metadata 里是会话设置的 `childMetadata` 与子代理类型）；`agent:turn:after` 里回复了的一轮 `completeSession()`；`getChildren` 数并发；列会话、传话与空闲通知经 `accessOf` 按读判目标（§2.8）；用完预算时 `updateSession` 标记；交回结果后闲置到期 `deleteSession()` | `plugin-subagent/src/subagents.ts` |
| `plugin-session-server` | 会话协议的会话列表与增删改：`listSessions`、`createSession`、`updateSession`、`deleteSession`，摘要的场所取 `placeOf`、`getPlace`（空记录不给，§2.5），分区按 `kind`（§2.2）；工作区的列出、登记与取消登记：`listWorkspaces`、`addWorkspace`、`removeWorkspace`（§2.7）；签发文件句柄时经 api-media 的 `attachmentForOwner` 判会话附件（`getSession`、`listSessions` 与 `accessOf`） | `plugin-session-server/src/sessions.ts`、`plugin-session-server/src/files.ts` |
| `plugin-memory-summary` | 选摘要模板读会话记录与 `roomClass`（可选依赖，缺席时用工作模板） | `plugin-memory-summary/src/index.ts` |
| `plugin-file-reader` | 按 `getSession` 与 `roomClass` 判会话的房间类别，`room` 的不内联上传的文件；必需依赖 | `plugin-file-reader/src/index.ts` |
| `plugin-trigger-policy`、`plugin-trigger-laya`、`plugin-flow-control` | 按 `fromElsewhere` 认出从别的平台往房间里插话，直接放行 | 各自的 `src/index.ts` |
| `plugin-tool-session`、`plugin-tool-onebot`、`plugin-memory-history` | 读别的会话的历史与消息、按群号或 QQ 号对窗口做事与查资料之前调 `accessOf`（§2.8） | 各自的 `src/index.ts` |
| `plugin-image-sender`、`plugin-media`、`plugin-file-reader`、`plugin-draw`、`plugin-image-generation`、`plugin-tool-system` | 经 api-media 的 `attachmentScopeOf` 取别的会话的附件（`plugin-tool-system` 是取文件）：先调 `accessOf`（§2.8），按目录名反查附件所属的会话用 `getSession` 与 `listSessions` | `api-media/src/scope.ts` |
| `plugin-i18n` | 读者按根会话取语言；诊断写场所的显示名（`getPlace`） | `plugin-i18n/src/index.ts` |

## 4. 写一个 provider（替换实现）

绝大多数作者**不需要**重写本服务——它是单一参考实现，替换它意味着接管整套生命周期、场所与会话树。若确有需要（如换持久化后端或自定义会话模型），按下表实现。

**最小必须**：接口里被实际消费的这几个方法务必正确——`createSession` / `getSession` / `listSessions` / `updateSession` / `ensureSession` / `deleteSession` / `recordInbound` / `findRoom` / `openRoom` / `roomSettled` / `generationOf` / `isRetired` / `clearing` / `betweenClears` / `isClearing` / `canAccess` / `createChildSession` / `completeSession` / `placeOf`。`canAccess` 是必填成员：读历史的工具、跨会话历史、按 id 取消息、取别的会话的附件与按聊天地址对窗口做事都只调它（经 `accessOf`），实现得比 §2.8 宽，这些就跟着放宽。其余（场所与工作区、`updateSessionTitle` / ...）主要服务于会话服务与会话设置，可保守实现。`SessionInfo.kind` 是必填字段，建档时按 `sessionKind` 填上。替换实现还要另行提供会话附件服务（api-media 的 `session-attachments`，见 [media 服务的「会话附件」](./media.md#会话附件)）：平台适配器与会话服务把它声明成必需，参考实现由同一个插件提供。

**必须复刻的语义**：

- `metadata` 合并式改（顶层键整键替换），会话与场所两种记录都随记录落盘：会话设置的场所层与本会话层存在这里，丢了就丢了设置。
- `deleteSession` 先调 `session:holdings` 各份的 `stop`、等它们全部落定，再发 `session:deleted`、清数据（§2.5）：不然在跑的回合与后台命令在数据清掉、文件删掉之后还在写。有要删的会话而贡献点服务不在时抛错、什么都不动：不然名下在跑的没人停。
- `openRoom` 同步登记（返回之前已记进会话表），同一地址只建一个：不同步的话，同一个群同时到的两条消息各建一个房间。发 `session:created` 之前这个房间不对外（`getSession`、`listSessions`、`findRoom` 都没有它，也不给它发 `session:updated`）：不然记录写不进后端、撤回这个房间时，落定期间拉过列表或收过推送的客户端一直留着一个不存在的会话。`recordInbound` 等这个会话的建档落定再兑现：网关等它，入站管道里的读取方按建档落定的会话取设置。
- 建档落定（`roomSettled`）包含记录落盘，会话表没读出来时 `openRoom` 不建：不然在等待落盘期间进程被强杀、读表失败之后读出来之前建的房间，重启或读出来之后按地址找到的是别的会话，记在新 id 下的消息与通知成了孤儿。
- 不知道这个平台的类型声明时（它的适配器不在）`openRoom` 不建、抛错：多方标记建档时记下、之后不改，猜成多方的一对一窗口在适配器回来之后一直按多方算（会话类别不再是 owner 独占，聊天审批也认不出 owner 的私聊）。
- 自生成的 id 不取会话表里有的、记下删过次数的，也不取记下的删过的 id：同一 id 的删除做完之前，收录、`session:deleted` 与清数据都按 id 进行，交给新会话会把它的入站放掉、数据清掉；落定按删过的次数判建档之后有没有开始删除；记下的删过的 id 的入站一律放掉。
- `findRoom` 与 `openRoom` 从开始删除那一步起不再找到删着的房间：不然删除期间与之后到的消息落回删掉的那个会话。同一步起，`recordInbound` 对带着删过的 id（id 由会话管理给的会话：房间、新建的根会话、子会话）的入站一直交回 `false`（删完之后也一样）：不然删除期间才走到收录的那一条（如这个房间建档还没落定时开始删除，在收录里等着的）删完之后按新的一代交给 agent；适配器拿到 id、存附件期间房间删完了，之后才交出的那一条也照样跑完相位。两种都把这一轮与存档记在会话表里没有的 id 下，之后没有删除会清它，回复也没有适配器认领；网页新建的会话与子会话删除期间到的消息不放掉的话，同样记在会话表里没有的 id 下。按调用方给的 id 建档的（`ensureSession`）不算删过：删掉之后照常按同一个 id 补建，它之后的入站是新的一代。id 是不是会话管理给的记在会话记录上（`idGenerated`，建档时写、随记录落盘），只看它，没有它的不算，不按 id 的写法认。删过的 id 跟会话表一起落盘、经 `isRetired` 答出，会话管理重新激活、宿主重启之后照样认得：不然重新激活之后，定时任务等带 `source` 的注入指着删掉的会话时照常交给 agent，这一轮记在会话表里没有的 id 下，回复没有适配器认领。
- `ensureSession` 遇到删过的 id 抛错、不建档（`createChildSession` 给父会话兜底建档经它）：不然删掉的会话按 id 建回会话表，在列表里、能挂子会话与写设置，入站却一直被收录放掉。
- `generationOf` 在开始删除的同一步加一，删过的 ID 一直不换回去（§2.5）：不换的话，删除之前已收录、还在半路上的消息在删完之后照常回复，记进已删的会话。它跟会话表一起落盘、所有会话都记：不然记着往后要做的事的一方在删除那一刻不在（停用、重载）时，回来认不出它们指着删过的会话（按固定 ID 建档、删掉又建回来的也一样）。同一步起到删完，`recordInbound` 让没记成删过的会话（如按固定 ID 建档的）的入站等删除做完（带子会话的从删子会话之前起）：不等的话，删除期间到的消息按新的一代开轮，随后被这次删除停下、清掉。
- 清成消息历史的记下 `historyClearedAt`，`betweenClears` 与整次清空（`clearing`）互相等（§2.5）：不然平台适配器补存档时，把清掉之前漏收的写回刚清空的历史，或把等着清完、还没记的当成漏收的再补一份。`isClearing` 照实答正在做的清空：恒答假的话，一个群在清空时，排在它后面的群与停用适配器都跟着等。
- `canAccess` 对会话 id 判不出时拒绝（§2.8）：会话表里没有的会话，与以空记录或判不出窗口的记录为根的会话树，同别的会话树之间不跨会话读或操作（这样的树内部照常在范围内）；目标是聊天地址而当前会话判不出时按范围外。

下面的骨架只有会话表，房间的多方标记不读适配器的类型声明（一律按多方记下，失败关闭），不记所属实例与窗口的场所记录，没有项目工作区（只有默认工作区）、清空时连带删除子会话与持久化（建档落定不等落盘，删过的 id 与删过的次数重新激活之后认不得），写目录的三个方法没有核给的是不是绝对路径（契约要求不是时抛错），删除也不交给 agent 的 `clearing`（删子会话期间这个会话的回合照常运行，到叫停它名下的事时才停）；对别的会话只认同一棵会话树（在范围内），别的会话 id 一律判不出，聊天地址一律在范围外：

```ts
import { contributions } from '@aalis/api-contributions';
import { type Events, events } from '@aalis/api-events';
import { parseWindowKey, windowKey } from '@aalis/api-gateway';
import { type HookContextMap, hooks } from '@aalis/api-hooks';
import { historyCleared, memory } from '@aalis/api-memory';
import {
  ACCESS_UNKNOWN,
  type AccessAction,
  type AccessTarget,
  type AccessVerdict,
  type NewSessionFields,
  type PlaceInfo,
  type RoomAddress,
  roomAddressOf,
  roomKey,
  type SessionCreation,
  type SessionInfo,
  type SessionManagerService,
  type SessionPlace,
  type SessionUpdates,
  rootSessionOf,
  sessionKind,
  sessionManager,
} from '@aalis/api-session-manager';
import { definePlugin, logger, provide } from '@aalis/core';
import { TextError } from '@aalis/schema-i18n';
import type { IncomingMessage } from '@aalis/schema-message';

const DEFAULT_PLACE: PlaceInfo = { kind: 'workspace', key: 'workspace:default' };

class MySessionManager implements SessionManagerService {
  private sessions = new Map<string, SessionInfo>();
  private places = new Map<string, PlaceInfo>([[DEFAULT_PLACE.key, { ...DEFAULT_PLACE }]]);
  /** 各会话开始删除的次数：只记删过的 id，一直留着（契约要求跨激活，这个骨架没有持久化） */
  private generations = new Map<string, number>();
  /** 正在删除的会话：删完时兑现；这期间到的入站在 recordInbound 里等它（删过的见下一行） */
  private removing = new Map<string, Promise<void>>();
  /** 删过的 id（id 由会话管理给的）：带着它们的入站一律放掉，一直留着（契约要求跨激活，这个骨架没有持久化） */
  private retired = new Set<string>();
  /** openRoom 建的档发出 session:created 之前：这期间到的入站在 recordInbound 里等它，兑现为能不能往里写 */
  private opening = new Map<string, Promise<boolean>>();
  /** betweenClears 的各步与各次清空排成一队，一件做完才做下一件（契约只要求同一个会话的互相等） */
  private turn: Promise<unknown> = Promise.resolve();
  /** 早就在做、交来 Promise 的各步：不进队，清空开始之前等它们做完 */
  private underway = new Set<Promise<void>>();
  /** 正在做的清空各清哪个会话，不给的是全部 */
  private clears = new Set<{ sessionId?: string }>();
  constructor(
    private events: Events,
    /** 叫停一个会话名下的事，全部落定才兑现，交回各份抛的错 */
    private stopHoldings: (sessionId: string) => Promise<unknown[]>,
    private clear: (sessionId: string, failures: unknown[]) => Promise<void>,
  ) {}

  async createSession(opts: NewSessionFields = {}, creation?: SessionCreation): Promise<SessionInfo> {
    if (creation && opts.parentId) throw new Error('建档专用参数只给根会话');
    if ((creation?.workspace ?? 'default') !== 'default') throw new Error('这个实现只有默认工作区');
    const now = Date.now();
    const id = this.newId(); // 子会话也一样，不带父会话的 id
    let parent: SessionInfo | undefined;
    if (opts.parentId !== undefined) {
      parent = this.sessions.get(opts.parentId);
      if (!parent) throw new Error(`父会话不存在：${opts.parentId}`);
    }
    const s: SessionInfo = {
      id,
      name: opts.name,
      parentId: opts.parentId,
      children: [],
      status: opts.status ?? 'active',
      createdAt: now,
      updatedAt: now,
      inputContext: opts.inputContext,
      metadata: opts.metadata,
      createdFrom: creation?.createdFrom,
      idGenerated: true,
      ...(parent?.currentDir ? { currentDir: parent.currentDir } : {}),
      kind: sessionKind({ parentId: opts.parentId }),
    };
    this.sessions.set(id, s);
    parent?.children.push(id);
    await this.events.emit('session:created', s);
    if (parent && this.sessions.get(parent.id) === parent) await this.events.emit('session:updated', parent);
    return s;
  }
  /** 撞上已有的、删过的会话就重抽 */
  private newId() {
    let id: string;
    do id = `session-${crypto.randomUUID().slice(0, 8)}`;
    while (this.sessions.has(id) || this.generations.has(id));
    return id;
  }
  getSession(id: string) {
    return this.sessions.get(id);
  }
  /** parentId 为 null 时只列根会话：会话服务的会话列表按它取根会话 */
  listSessions({ parentId }: { parentId?: string | null } = {}) {
    const all = [...this.sessions.values()];
    return parentId === undefined ? all : all.filter(s => (s.parentId ?? null) === parentId);
  }
  async updateSession(id: string, { metadata, ...rest }: SessionUpdates) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`session ${id} 不存在`);
    Object.assign(s, rest, metadata ? { metadata: { ...s.metadata, ...metadata } } : {}, { updatedAt: Date.now() });
    await this.events.emit('session:updated', s);
    return s;
  }
  async ensureSession(id: string, patch: SessionUpdates = {}): Promise<SessionInfo> {
    if (this.retired.has(id)) throw new Error(`会话 ${id} 已删除，不按这个 id 建档`);
    const removing = this.removing.get(id);
    if (removing) return removing.then(() => this.ensureSession(id, patch));
    if (this.sessions.has(id)) return this.updateSession(id, patch);
    const now = Date.now();
    const s: SessionInfo = {
      id,
      name: patch.name,
      children: [],
      status: patch.status ?? 'waiting',
      createdAt: now,
      updatedAt: now,
      metadata: patch.metadata,
      kind: 'owner',
    };
    this.sessions.set(id, s);
    await this.events.emit('session:created', s);
    return s;
  }
  /**
   * 先摘掉、换代号、让新来的入站放掉（id 由会话管理给的）或等着（按固定 id 建档的），再删子会话、叫停名下的事（在跑的回合等）、发事件，
   * 最后清数据。删子会话、叫停、清数据的抛错不拦住其余几步，做完再交出：这个会话已摘掉，停在半路的话它的数据不清，余下子会话的
   * parentId 悬空，也无法再删一次
   */
  async deleteSession(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    const parent = s.parentId ? this.sessions.get(s.parentId) : undefined;
    if (parent) parent.children = parent.children.filter(child => child !== id);
    this.sessions.delete(id);
    this.generations.set(id, this.generationOf(id) + 1);
    if (s.idGenerated) this.retired.add(id);
    let done!: () => void;
    this.removing.set(id, new Promise<void>(resolve => (done = resolve)));
    const failures: unknown[] = [];
    for (const child of [...s.children]) await this.deleteSession(child).catch(err => void failures.push(err));
    failures.push(...(await this.stopHoldings(id)));
    await this.events.emit('session:deleted', id); // emit 逐个接住监听方的抛错，本身不抛
    await this.clearing(id, () => this.clear(id, failures)).catch(err => void failures.push(err));
    this.removing.delete(id);
    done();
    if (parent && this.sessions.get(parent.id) === parent) await this.events.emit('session:updated', parent);
    if (failures.length > 0) throw new AggregateError(failures, `删除会话时出错: ${id}`);
  }
  /** 删过的放掉；别的等这个会话的删除做完、建档落定（这个骨架不补名） */
  async recordInbound({ sessionId }: IncomingMessage) {
    if (this.retired.has(sessionId)) return false;
    await this.removing.get(sessionId);
    return this.roomSettled(sessionId);
  }
  /** 房间只由 openRoom 建，同一地址不会有两条 */
  findRoom(address: RoomAddress) {
    const key = roomKey(address);
    return this.listSessions().find(s => {
      const a = roomAddressOf(s);
      return a !== undefined && roomKey(a) === key;
    });
  }
  /** 同步登记：记进会话表之后才等待，同一地址之后的调用找到的就是它 */
  openRoom(address: RoomAddress) {
    const found = this.findRoom(address);
    if (found) return found;
    const { platform, selfId, type, targetId } = address;
    const now = Date.now();
    const s: SessionInfo = {
      id: this.newId(),
      children: [],
      status: 'waiting',
      createdAt: now,
      updatedAt: now,
      originPlatform: platform,
      originChat: { type, multiParty: true, ...(selfId === undefined ? {} : { selfId }), targetId },
      idGenerated: true,
      kind: sessionKind({ originPlatform: platform }),
    };
    this.sessions.set(s.id, s);
    const settled = this.events.emit('session:created', s).then(() => this.sessions.get(s.id) === s);
    this.opening.set(s.id, settled.finally(() => this.opening.delete(s.id)));
    return s;
  }
  roomSettled(id: string) {
    return this.opening.get(id) ?? Promise.resolve(true);
  }
  generationOf(id: string) {
    return this.generations.get(id) ?? 0;
  }
  isRetired(id: string) {
    return this.retired.has(id);
  }
  betweenClears<T>(_sessionId: string, step: Promise<T> | (() => Promise<T>)): Promise<T> {
    if (typeof step !== 'function') {
      const settled = () => void this.underway.delete(done);
      const done: Promise<void> = step.then(settled, settled);
      this.underway.add(done);
      return step;
    }
    const run = this.turn.then(step);
    this.turn = run.catch(() => {});
    return run;
  }
  async clearing<T>(sessionId: string | undefined, clear: () => Promise<T>): Promise<T> {
    // 等在做的步的时候新来的排在清空前面
    await this.turn;
    const ongoing = { sessionId };
    return this.betweenClears('', async () => {
      while (this.underway.size > 0) await Promise.all(this.underway);
      this.clears.add(ongoing);
      return clear().finally(() => this.clears.delete(ongoing));
    });
  }
  isClearing(id: string) {
    return [...this.clears].some(({ sessionId }) => sessionId === undefined || sessionId === id);
  }
  /** memory:clear 清成了消息历史的记下时刻 */
  markCleared(data: HookContextMap['memory:clear']) {
    if (!historyCleared(data)) return;
    for (const s of this.sessions.values())
      if (data.scope === 'all' || s.id === data.sessionId) s.historyClearedAt = Date.now();
  }
  /**
   * 同一棵会话树在范围内，别的会话 id 一律判不出，聊天地址一律在范围外（比 §2.8 窄：别的会话谁都读不到，当前所在的窗口
   * 也按范围外的门槛）
   */
  canAccess(currentId: string, target: AccessTarget, action: AccessAction): AccessVerdict {
    if (typeof target !== 'string') return { ok: true, inRange: false, passive: false };
    const lookup = (id: string) => this.sessions.get(id);
    const current = rootSessionOf(lookup(currentId), lookup);
    const same = currentId === target || (current !== undefined && current === rootSessionOf(lookup(target), lookup));
    return same ? { ok: true, inRange: true, passive: action === 'read' } : { ok: false, reason: ACCESS_UNKNOWN };
  }
  async createChildSession(parentId: string, opts: Omit<NewSessionFields, 'parentId'> = {}) {
    if (!this.sessions.has(parentId)) {
      const parent = await this.ensureSession(parentId);
      if (this.sessions.get(parentId) !== parent) throw new Error(`父会话不存在：${parentId}`);
    }
    return this.createSession({ ...opts, parentId });
  }
  getChildren(parentId: string) {
    return this.listSessions().filter(s => s.parentId === parentId);
  }
  async completeSession(id: string, result?: string) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`会话不存在：${id}`);
    if (s.status !== 'archived') s.status = 'completed';
    s.updatedAt = Date.now();
    s.result = result;
    await this.events.emit('session:completed', s);
  }
  async setCurrentDir(sessionId: string, dir: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`会话不存在：${sessionId}`);
    session.currentDir = dir;
    await this.events.emit('session:updated', session);
  }
  async setExtraRoots(place: SessionPlace, extraRoots: readonly string[]) {
    // 记在场所的记录上，给场所是它的根会话各发一次。种类要与已有的记录对得上；没有记录的只有窗口能建，
    // 它的键拆得成窗口键、不以工作区的前缀开头
    const existing = this.places.get(place.key);
    const known = existing
      ? existing.kind === place.kind
      : place.kind === 'window' && !place.key.startsWith('workspace:') && parseWindowKey(place.key) !== undefined;
    if (!known) throw new Error(`场所不存在：${place.key}`);
    const record = existing ?? { kind: 'window', key: place.key, name: place.key };
    this.places.set(place.key, record);
    if (extraRoots.length > 0) record.extraRoots = [...extraRoots];
    else delete record.extraRoots;
    for (const session of this.sessions.values()) {
      if (!session.parentId && this.placeOf(session.id).key === place.key) {
        await this.events.emit('session:updated', session);
      }
    }
  }
  /** 场所：有出生平台的为窗口（聊天窗口缺失的坏数据缺的段按空串拼），其余为默认工作区 */
  placeOf(sessionId: string): SessionPlace {
    const root = rootSessionOf(this.sessions.get(sessionId), id => this.sessions.get(id));
    if (root?.originPlatform === undefined) return DEFAULT_PLACE;
    const { type = '', targetId = '' } = root.originChat ?? {};
    return { kind: 'window', key: windowKey({ platform: root.originPlatform, type, targetId }) };
  }
  getPlace(key: string) {
    return this.places.get(key);
  }
  listPlaces() {
    return [...this.places.values()];
  }
  async updatePlace(key: string, { metadata }: Pick<PlaceInfo, 'metadata'>) {
    const place = this.places.get(key);
    if (!place) throw new Error(`没有场所 ${key}`);
    place.metadata = { ...place.metadata, ...metadata };
    return place;
  }
  addWorkspace(): never {
    throw new Error('这个实现只有默认工作区');
  }
  listWorkspaces() {
    return [{ id: 'default' }];
  }
  async removeWorkspace(): Promise<void> {
    throw new Error('默认工作区不能取消登记');
  }
  async updateSessionTitle(sessionId: string, title: string) {
    const s = this.sessions.get(sessionId);
    if (s) s.title = title;
  }
}

export default definePlugin({
  name: '@me/plugin-session-manager',
  uses: { provide, events, hooks, contributions, logger, memory },
  apply({ provide, events, hooks, contributions, logger, memory }) {
    if (!memory.present) {
      logger.use.error('需要 memory 服务');
      return;
    }
    // 清一个会话的数据：消息历史由默认动作清，别的插件按会话存的数据由各自的 memory:clear 中间件清
    const clear = async (sessionId: string, failures: unknown[]) => {
      const results: HookContextMap['memory:clear']['results'] = [];
      try {
        await hooks.use.run('memory:clear', { scope: 'session', sessionId, results }, () =>
          memory.use.clearSession(sessionId),
        );
      } finally {
        for (const { success, message } of results) {
          if (!success) failures.push(typeof message === 'string' ? new Error(message) : new TextError(message));
        }
      }
    };
    // 叫停一个会话名下的事：登记的各份一起叫停，全部落定才兑现，抛错的交回
    const stopHoldings = async (sessionId: string) => {
      const settled = await Promise.allSettled(
        contributions.use.collect('session:holdings').map(async ({ spec }) => spec.stop([sessionId])),
      );
      return settled.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));
    };
    const manager = new MySessionManager(events.use, stopHoldings, clear);
    hooks.use.middleware('memory:clear', async (data, next) => {
      await next();
      manager.markCleared(data);
    });
    provide.use(sessionManager, manager, {
      label: '会话管理',
      priority: 50,
    });
  },
});
```

`package.json` **双源**必须与 `uses`、实际发布的服务一致（参考实现的样子，`plugin-session-manager/package.json`）：

```jsonc
"keywords": ["aalis", "aalis-plugin"],
"aalis": {
  "service": {
    "required": ["config", "events", "hooks", "lifecycle", "logger", "memory", "provide", "services"],
    "optional": ["agent", "commands", "contributions", "host-config", "i18n", "llm", "platform", "session-settings", "storage"],
    "provides": ["session-attachments", "session-manager"]
  }
}
```

双源校验细节见 [清单元数据](../concepts/manifest-metadata.md)。同名时消费方选中哪一家的规则（本插件偏好 > 全局偏好 > priority > 位次）见 [服务模型](../concepts/service-model.md)。

## 5. 标准消费方式

### 5.1 先看 present + 可选降级

`session-manager` 在很多场景是**可选依赖**（`uses optional`）——它可能没装。业务句柄 `sessionManager.use` 是活的，缺席时访问成员抛错，所以先看 `present`（规则见 [选择层与业务层](../core/context.md#选择层与业务层)）：

```ts
const sm = sessionManager.present ? sessionManager.use : undefined;
const session = sm?.getSession(sessionId);
// sm 缺失 → session 为 undefined → 按不在会话表里处理，不致中断
```

写操作的标准错误边界是「服务不可用即报错或返回错误对象」：先看 `sessionManager.present`，缺席时抛错，或像工具里那样回一条错误给模型（`plugin-subagent/src/subagents.ts`）。

### 5.2 按会话读设置

要按会话读的配置项写成插件配置字段并标 `session`，在 apply 里经会话设置的读取门面取读取器，回合里按会话读：

```ts
const fields = caps.sessionFields.use.fields(configSchema, caps);
// 回合里
const { persona } = fields.get(message.sessionId, { platform: message.platform });
```

会话设置缺席（没装、没启用或会话管理未启动）时读取器只取全局层，插件配置里的值照常生效。读别的插件的设置项不行：读取器只读本实例的字段，跨插件要的值改为调拥有它的插件的服务。见 [api-session-settings](../api/api-session-settings.md)。

### 5.3 监听生命周期事件

`completeSession()` 发 `session:completed`，要知道会话收口的据此收尾（`plugin-session-manager/src/index.ts`）。

## 6. 配置 / 风险 → 影响（provider 与 consumer 必守）

### 6.1 `metadata` 用自己的顶层键

`updateSession` 与 `updatePlace` 的 `metadata` 按顶层键整键替换：两个插件写同一个顶层键会互相覆盖。用插件自己的名字作顶层键（如会话设置的 `session-settings`），读的时候核形状，写坏的部分按缺失处理。

### 6.2 会话隔离边界

`sessionId` 是隔离边界：`deleteSession` 会**递归删子会话**，先叫停名下的事、发 `session:deleted`，再经 `memory:clear` 钩子清空该会话历史（§2.5，`plugin-session-manager/src/index.ts`）。消费方不要跨 `sessionId` 复用配置或历史；要读别的会话的历史与媒体、对别的会话做操作，一律先调 `accessOf`（§2.8），不自己判范围。

### 6.3 子代理的任务记在顶层 `inputContext`（关键约定）

父会话交给子代理的任务记在 **顶层 `SessionInfo.inputContext`**，而非写入 `metadata`：

- 写入：`plugin-subagent` `createChildSession(parentId, { inputContext: task, ... })`（`plugin-subagent/src/subagents.ts`）；任务本身另作一条消息送进子会话。
- 读取：`subagent_wait` 交回父会话的 `task` 取 `session.inputContext`（顶层）。

实现只认顶层的 `inputContext`，`metadata` 里同名的键原样存下、不当成任务读（§2.4）。**只写入 metadata 不写顶层，等待交回的任务就是空的**。

### 6.4 子代理的层数有上限

`plugin-subagent` 在创建前沿父会话往上数层数，层数到 `maxDepth` 的会话不能再派（`plugin-subagent/src/subagents.ts`）。这是消费侧约定，不是服务硬约束——自定义协调器若复用会话树请自行守住，否则会无限递归派发。

### 6.5 标题生成会调 LLM

自动标题是参考实现自己的行为，不在契约里：它会真发一次 LLM `chat`（模型的后台调用档位，`temperature:0.3`），有成本与延迟；只给带创建来源的根会话（WebUI 新建的、终端建的，§2.6）在第一轮开始时（`agent:turn:before`）按这一轮的第一条输入自动触发：指令在网关的指令相位就处理掉了、不开轮，不拿来起标题，等第一条交给她的话；按会话字段判，不按入口平台，且异步不阻塞这一轮（`plugin-session-manager/src/index.ts`）。等模型期间标题已由别处定下的（owner 改名等），生成的标题丢掉、不发 `session:updated`，模型出错或返回空标题时也遵守这一条。此时会话管理去掉整条输入的首尾空白，把连续空白压成一个空格，最多取前 20 个 UTF-16 码元作为标题，不切断代理对。提示词要的输出语言取全局层语言链的第一项（api-i18n 的 `outputLanguageFor`，读者 `{ host: true }`），i18n 缺席时按中文。IM 房间、按 id 建档的会话与子会话不生成，owner 从 WebUI 往房间插话也不拿来给房间起名。标题监听不建档：WebUI 与终端的会话在第一条消息之前都已建档。自己实现会话管理的，要不要自动起标题自行权衡。

### 6.6 IM 房间：按地址找或建

IM 房间只由平台适配器经 `openRoom(address)` 找或建：适配器收到消息或通知（含好友申请、入群邀请这类合成通知）时，按平台、机器人账号与聊天窗口（类型名与目标）取会话，把交回的 id 写进入站再交出，只有通知、还没聊过天的群与私聊也一样。会话 id 由会话管理给（与 `createSession` 的同一种），适配器不拼也不拆；出站、认领与平台动作按会话记下的地址取（`roomAddressOf`）。`recordInbound` 不建档（§2.5）；WebUI 与终端的会话在入站之前都已建档（§2.6）；带 `source` 的内部注入（工作流的 send-message 与 agent 节点、定时任务、空闲开话题、宿主通知）落在给定的会话上，不建房间，每次工作流运行不会多出一个持久的房间。

- 找：`findRoom(address)` 找会话表里记下的地址四项都相同的根会话（地址的键是契约导出的 `roomKey`）。机器人账号也在地址里：两个账号进同一个群各一个房间，同在一个窗口（§2.7）。参考实现按地址建索引，会话表变了（建档、删除、换后端读表）就作废、下次用到时重建；同一地址有几条记录（读表读进来的坏数据）时取建档最早的（`createdAt` 最小，相同时 id 按字典序最小的），结果不取决于读表的先后。开始删除的那一步起就找不到删着的房间：删除期间与之后再来的消息另建房间（新的 id）。读表读进来的旧房间不论 id 怎么写，记齐了地址的照样按地址找到，id 不变；只记了出生平台、没有聊天窗口的找不到，之后的消息另建房间。
- 建：找不到时以新 id 建档，状态为 `waiting`，记下来源字段（§2.6）：出生平台取地址的平台；聊天窗口记下类型名、多方标记、机器人账号（地址里有才记）与目标（多方为群号，一对一为对端账号）。多方标记按这个平台适配器的类型声明解析（api-platform 的 `resolveSessionType`）：适配器没声明类型的整个平台算一个一对一类型 `private`；类型名不在平台的声明里时按多方记下，每个平台与类型名告警一次（适配器要声明它发出的类型名）。这个平台的适配器不在（停用、重载期间）时不知道它的声明，`openRoom` 抛错、不建：猜的多方标记建档之后不改，适配器回来以后这个窗口一直按猜的算；已有的房间照常找到。来源字段之后不变。建档只登记，不取名、不改状态；取名见下文，状态翻转见 §7.1。
- 同步登记：`openRoom` 在返回之前已把记录放进会话表，同一地址之后的找或建（同一拍里并发到的也一样）交回的就是它，不会建出两个。建档在返回之后落定（`roomSettled`）：先等取到这条记录的那一批落盘写完，不等 1 秒合并窗口：有一批在途时等它落定，再发一批，这期间陆续到的新房间并进这一批，已在某一批里的只等那一批（换后端的读表在途时先等它读完），一个房间至多等在途的一批与取到它的一批，各发一批的话陆续到的 N 个新房间排成 N 批全表快照、后到的等前面的每一批；写进了才发 `session:created`、建窗口的场所记录、解析所属实例；发 `session:created` 之前它不对外（`getSession`、`listSessions`、`findRoom` 都没有它，场所改名、改附加目录也不给它发 `session:updated`），客户端看到的会话都先有建档通知；这期间这个会话的 `recordInbound` 等它落定，所以网关在入站相位里看到的都是建档落定的房间，平台适配器也等它落定才往这个会话里存附件、入档、交出。没写进后端的（写盘失败；换后端时兑现之前读进来的新表里没有它，这条记录随旧表写回了旧后端）撤回这个房间：从会话表里摘掉（后端里可能写下的一半随下一次落盘删掉），等它落定的入站与适配器手上的这一件放掉，告警一条，同一地址之后的消息另建房间。落定期间开始换后端、新表在兑现之后才读完的看不到：`roomSettled` 交回 `true`，记录在旧后端里，新表读进来之后没有它，与之后的任何一次换后端一样（换后端即换库，不跨后端合并）。写进后端之后的通知途中出错只告警。会话表没读出来时（读表失败）`openRoom` 抛错、不建（§7.3）。
- 所属实例：建档落定时用 `resolvePlatformBySession` 找接管这个房间的适配器实例，记进 `originInstance`。会话列表据此把同一插件的多个实例（如两个 OneBot 实例）分组显示；路由不读它。当时没有适配器认领的（适配器没装好、连接还没上来、账号暂时不属于任何实例）先不记，与读表读进来、还没有 `originInstance` 的房间一样，在下一条真人入站时重新解析，认领到就补记并发 `session:updated`；解析期间会话被删的不写回，同一条记录的解析不并发。已记下的不改；owner 面会话与子会话不记。
- 窗口的场所记录：房间建档时建它所在窗口的场所记录（§2.7），owner 的 IM 私聊也一样；显示名先用场所键，之后随出生平台的原生入站更新为群名或对方昵称。
- 取名按多方标记：多方取消息的 `groupName`，一对一取 `nickname`，没有时不记 `name`，显示为默认名（见 [api-session-manager 的显示名](../api/api-session-manager.md#会话)）。群的首条入站可能是不带群名的戳一戳，这时同样不取名，不回退到发送者昵称。
- 补名：还没有名字（`name` 缺省）时，后到的出生平台原生入站（`msg.platform` 等于出生平台）带了群名（多方）或昵称（一对一）就补上；从 WebUI 插话的不算，不会把私聊房间起成 owner 的昵称；已有名字的（如 owner 用 `/session.set -n` 起的名）不改；没有聊天窗口的记录（读表时聊天窗口的类型不对被去掉的）判不出取群名还是昵称，不补。
- 规模：每个来过消息或通知的群与私聊都登记一次（一个机器人账号一个），没有上限。会话表按整表快照落盘（§7.3），每次写的条数随房间数线性增长。删过的 id 只写不删，每删一个 id 由会话管理给的会话（房间、网页新建的会话、子会话：子会话交回结果后闲置到期就删）占一项，存的条数与激活时读进来的条数随删除次数线性增长；落盘只写还没写成的，每次写的条数与删过的总数无关。删过的次数同样只写不删，每个删过的会话（含按固定 id 建档的）占一项，同一个 id 再删只改那一项，落盘只写变了的。

删除 IM 房间与删除其他会话相同，走 scope 为 session 的 `memory:clear`（§6.2），清空它在 Aalis 里的消息历史与长期记忆（摘要、向量记忆等），聊天平台里的消息不受影响；房间里转到后台、仍在运行的工具调用由 plugin-tools 在删除时停掉并等它们落定（`session:holdings`），后台任务登记随 `session:deleted` 删掉；这个窗口之后再来消息或通知时另建一个房间（新的 id），记忆从零开始。

### 6.7 子会话的设置在建立时写下

建子会话的插件（会话服务的 `session/create` 带 `parentId`、plugin-subagent 的 `subagent_create`）在建之前调会话设置管理面的 `childMetadata`，把父会话此刻每一项适用于子会话的生效值并进 `createChildSession` 的 `metadata` 一次写下，之后父会话与上面各层再改都不影响它；会话设置不在时不建。session-manager 只是原样存下这份 `metadata`。见 [plugin-subagent](../plugins/plugin-subagent.md) 与 [api-session-settings](../api/api-session-settings.md)。

onebot 等平台的房间在适配器第一次收到这个窗口的消息或通知时经 §6.6 的找或建登记，之后就出现在会话列表里，能在会话设置里编辑它的本会话层与场所层。

## 7. 注意事项与边界情形

### 7.1 会话状态：回合开始时翻 `active`，同一个中间件收口

参考实现只在回合真正开始时把会话翻成 `active`（「进行中」）：翻转挂在 `agent:turn:before` 中间件上，入站消息本身不改状态，群里只有消息、agent 没有开始回合（被触发判定挡下）的房间不会显示「进行中」。同一个中间件把 `next()` 包在 `try/finally` 里，`finally` 记下这一轮（`lastTurn`），并按这一轮的结局收口仍为 `active` 的会话（根会话与子会话一样）：结局为 `error` 的收口为 `error`，其余（`replied`、`silent`、`aborted`、`interrupted`，以及被拦下、没有结局的一轮）为 `completed`（`plugin-session-manager/src/index.ts`）。结局由另一个挂在 `agent:turn:after` 上的中间件按回合 id 记下：

- `next()` 正常返回时整轮已经执行完毕，`agent:turn:after` 也已执行（agent 只在这个钩子的默认动作里发它）；
- 排在它后面的输入中间件不调用 `next()` 拦下消息，或者抛错时，agent 不发 `agent:turn:after`，由这里的 `finally` 收口，会话不会停在「进行中」；
- 排在它前面的中间件拦下消息时，它根本不运行，会话也不会被翻成 `active`。

回合登记只随开始时的会话表生效。会话管理换表后，这一轮结束时不更新新表里同名会话的状态、`lastTurn` 或 `lastReplyAt`。子会话以回复完成时，plugin-subagent 在 `agent:turn:after` 里先以回复为结果调 `completeSession()`，已归档的子会话只记结果、保持归档。回合收尾时见它已不是 `active` 就不再改；出错、被停下、被打断或静默的子会话由这里收口。同一会话一轮接一轮（排着的输入在上一轮结束后开下一轮），中间件按回合 id 登记在飞的回合，会话里没有别的在飞回合时这一轮结束才收口，按的是这一轮的结局。回合中途发出的出站消息（`send_attachment` 在工具执行中直接发）不收口。

结局为 `replied` 的一轮结束时写入 `lastReplyAt`（她最近开口的时间），别的回合还在跑也照写，随 `session:updated` 推出并落盘；`silent`、`aborted`、`interrupted`、`error` 不改它。

回合开始时记下所属的会话记录，执行中才首次建档的回合在建档时记下。回合结束时，只有这条记录仍在当前表里，服务才更新最近回复时间与 `lastTurn`。后者记录结局、结束时间，结局为 `error` 或 `interrupted` 时另带 `agent:turn:after` 的 `error`（一句原因），其余结局即使带了也不记；消息被拦下、没有结局的一轮记为 `silent`，不沿用上一轮的原因；上一轮以 `aborted`、`interrupted` 结束的不改，仍是那一轮的：没做完的活不因为后来一句没开成轮就算完了，被打断的仍能续做。结局为 `interrupted` 时另带 `origin`：这一轮的事实（schema-message 的 `FromTurn`），由 `agent:turn:after` 的 `inputs` 经 api-authority 的 `originTurnOf` 拼出（与 agent 给工具调用上下文拼的同一份），没有的项不写键（存储可能把值为 `undefined` 的键存成 `null`）；发起它的那一轮（`fromTurn`）不进归档，只有这时拿得到。续做的一轮据此按被打断的那一轮算；下一轮结束时 `lastTurn` 整个换掉，`origin` 随之没了。读回时 `origin` 的形状不对（平台不是串、名单里有平台或账号不是非空串的、发言者或来源不是串、发起它的那一轮同样不对）的，整个 `lastTurn` 按可选字段的规则丢掉并告警。别的回合还在跑也照写，随 `session:updated` 推出并落盘。会话状态里没有「已停止」「被打断」：被停下、被打断的一轮收口为 `completed`，看 `lastTurn.outcome` 是不是 `aborted`、`interrupted`。

回合之外建档的会话（终端在发出入站之前建的、`/session.set` 在会话表里没有的会话上建的档）状态为 `waiting`：首条消息是被指令相位吞掉的指令时没有回合，指令回复不改状态。回合中建档的（如派子代理时给父会话兜底建档）为 `active`，由这一轮结束时收口。

边界：未装 agent 时没有回合，会话不会翻 `active`；`waiting`、`completed`、`error` 的会话在新一轮开始时翻回 `active`，已归档的不翻，回合结束时也不收口：归档是 owner 不想在列表里看到它，她在那里跑一轮不该让它回到列表，只有手动恢复（会话协议的 `session/unarchive`）才回来，开口时间照常记下；关闭时仍为 `active` 的会话由清理时的收口处理（§7.3）。

### 7.2 同步读是内存快照

`getSession`、`placeOf` 等读内存里的会话表，不 `await`。若你在 provider 切换瞬间调用，可能拿到旧 manager 的快照；经 §5.1 的业务句柄 `sessionManager.use` 调用，下一次即打到新的那一家，不要把读到的记录长期留存。

### 7.3 持久化是延迟刷盘 + 拆卸落盘

首次改动经 `markDirty()` 安排 1 秒后落盘，期间的改动并入同一批，不重置计时。`App.stop()` / reload / unload / disable 时，`lifecycle.use.onDispose` 里先等在途的自动标题落定，再由 `shutdown()` 先等在跑的清空清完（它记下的时刻与接着删的子会话随这次落盘）、再等正在执行的删除全部完成，把仍为 `active` 的会话收口为 `completed`（`waiting` / 已终态不动）、清定时器、整批落盘，之后的改动不再排落盘（`plugin-session-manager/src/index.ts`）。agent 必需本插件：停机或单独停下本插件时 agent 先关完，停下的那一轮先经回合钩子记下结局（`interrupted`，连同原因与 `origin`），再到这里落盘。这里的收口兜的是回合钩子没收口的 `active`：没装 agent 时的；装了 agent 也有：建会话不给状态时一建就是 `active`（`createChildSession` 建的子会话即是），首轮还没开始就停机的由这里收成 `completed`。每次落盘是两张表的全量快照加上还没写成的删过的 id，经一次 `commitMetadata` 整批提交，一批里墓碑的删除都在记录的写入之前，删过的 id 写在最后、只写不删（写成了的不再重写：它们只增不删，随删除次数一直增加）：后端不保证一批原子（memory-mongodb 按序执行、遇错即停）时，停在半途少的是还没写到的新记录，不会旧的没删、新的已写（如取消登记后马上再登记同一个目录，重启后两条登记），也不会房间已记为删过、记录却还在会话表里（那样按地址找到的是它，之后的入站全被放掉）；失败时下一次落盘把完整状态重写一遍，这一批里删过的 id 随之再写。落盘串行：同一时间只有一批在途，不靠后端保证几批按发出先后生效。在途时不另排落盘，它落定后在途期间有改动的再过 1 秒发出（在途时照样每秒排一次的话，后端一批慢于 1 秒、改动不断时等着的越积越多）；关闭时的落盘与换后端前的清理等它落定再取快照、发出；换后端时等它落定再换表（它失败时，它的改动随换表时的写回补进旧后端），写回旧后端的那一次用换表时取的旧表快照，排在它后面发出。读表时把坏记录移到 `-rejected` 的那一批打在正在加载的那个后端上，不在此列。在途的那一批一直不落定时（后端的一次提交不返回），后面的都等着它：停机与卸载时清理等它落定，内核不计时，单独卸载停在这里，停机至多等到宿主的停机上限；重载或随 memory 重启的会话管理要等它停下才重新激活，依赖它的插件随之起不来；运行中换后端同样等它，换表与之后往新后端的落盘都等它。session-manager 对 memory 是 required：memory 的提供者等本插件关完才开始关，清理里落盘时 memory 仍在。单独卸载 / 停用 / 重载 memory 而没有别的 memory 后端时，本插件随之被定下要关、先关完，落盘同样成立；还有别的后端时本插件不关，按换后端处理。会话表跟随本插件选中的 memory 后端（`memory.follow`）：运行中换成另一个后端时，先把未落盘的变更写回旧后端，再从新后端读取会话表、场所记录与删过的 id 整体替换，不跨后端合并；新表加载完成前的改动（含新删的 id）仍写回旧后端，旧后端的那一条登记已撤回时（卸载、停用，或重载：重载出的新实例是另一条登记）写回失败、这些改动丢掉，只记 warn。读取会话表失败时按 1、3、10 秒的间隔重试三次（每次重试前记一条 warn），其间仍用原来的会话表与落盘目标。本插件激活时（启动时，或随唯一的 memory 后端卸载、停用、重载而重新激活时）等读表（含重试）结束才对外提供服务：后端持续不可用时，这次激活约多等 14 秒，required `session-manager` 服务的插件随之推迟激活，别的插件不受影响。14 秒是三次重试间隔之和，各次读取本身的耗时另计：如 memory-mongodb 连不上库时，每次读取要等到服务器选择超时（`connectTimeoutMs`，默认 5 秒）。换后端、停用或停机会中止重试等待。重试用尽或被中止时会话列表为空、认不出之前删过的 id，会话改动不落盘，以免空表覆盖后端原有记录；也不建 IM 房间（`openRoom` 抛错，平台适配器把那里新来的消息与通知放掉、记一条告警），以免记到读出来之后找不回的会话 id 下；被中止（停用、停机或换后端）只记一行 info。重试用尽记一条 error，写明之后每 10 秒（最后一档的间隔）再读一次；之后按这个间隔接着读，每次失败只记 debug，读出来就照正常加载的口径换上读出来的表、以这个后端为落盘目标（记一条加载的 info），IM 房间照常建，聊天平台的消息与通知照常收。读不出来期间在空表上的改动（如网页新建的会话、写的设置）没有落盘，换表时不留，与这时重启之后读回的表相同。换后端、停用或停机中止接着读，清理等在途的那一次读完（读出来的照常换上）。memory 没有「后端恢复了」的信号，所以按间隔再读。崩溃（非正常退出）可能丢失最后一批落定之后的会话元数据变更：约 1 秒的合并窗口，加上在途那一批的提交耗时；新建的 IM 房间不在此列，它的记录写进后端之后才往里写东西（§6.6）：它的落定不等合并窗口，有一批在途时等它落定再发一批，这期间陆续到的新房间并进同一批，一个房间只等取到它的那一批。重写 provider 时若要更强一致性，请在关键写操作后同步落盘。

### 7.4 按会话累加 token

参考实现订阅 `@aalis/api-llm` 的 `llm:usage`（服务商登记模型时经 `metered` 发出，图像生成由插件自己发；对话、摘要、转发摘要、识图、转写与图像生成的调用都带会话 id），把每次调用的输入与输出 token 累加进这个会话的 `tokens`（`plugin-session-manager/src/index.ts`）。只记已有的会话：没有会话 id 的调用、会话不存在（含已删除）的不记，也不为用量建会话。累加不改 `updatedAt`（用量不算会话的改动，不改列表的先后），记了就发 `session:updated`、随会话落盘；删除会话时一并清掉。`tokens` 只含这个会话自己的调用，子会话的另记在子会话上，按会话树合计由消费方做。按会话的累计放在会话树上，宿主界面不依赖记账插件就能显示。

## 8. 交叉链接

- [服务模型](../concepts/service-model.md) —— DI 按名解析、同名竞争（本插件偏好 > 全局偏好 > priority > 位次）。
- [惰性服务访问](../concepts/lazy-service-access.md) —— 业务句柄为什么是活的。
- [清单元数据](../concepts/manifest-metadata.md) —— definePlugin 与 `package.json aalis.service` 双源同步与校验。
- [消息-LLM 流水线](../concepts/message-llm-pipeline.md) —— 会话设置的生效值如何进入 `agent:turn:before` / `agent:llm:before` / `agent:turn:after`。
- [api-session-settings](../api/api-session-settings.md) —— 会话设置：层、读取器与管理面。
- [Agent 服务](agent.md) —— 头号消费方。
- [Memory 服务](memory.md) —— 会话元数据与历史的持久化后端。
- [会话级工具状态服务](tool-session.md) —— 按 `sessionId` 隔离的工具态，与本服务共享同一隔离边界。
- [Persona 服务](persona.md) / `plugin-persona` —— 按会话读人设的消费方。
