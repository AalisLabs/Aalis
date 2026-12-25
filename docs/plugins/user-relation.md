# `plugin-user-relation`：关系图

**包名**：`@aalis/plugin-user-relation`  
**源码**：`packages/plugin-user-relation/src/index.ts`

## 概述

用 LLM 从对话中提取人物、事件、实体及其关系，维护一张人物关系图。每个会话累计 `triggerEveryNMessages` 条入站消息后自动提取一次，受众只有 owner 的会话不提取；这一轮的会话开着 `agentInjection` 时，把这一轮点名她的各位发言者（真人输入里 triggerType 为 direct、immediate 或没经触发判定的输入的发言者；带来源的注入不算）的子图速览合在一块里，经 `agent:prompt` 贡献点的 `turn-context` 槽注入；有几位时各小节标题注明是谁的。每位的速览末尾有「同社群活跃成员」一节：他所在社群的人数（含他自己）与社群里 PageRank 最高的 5 位（不含他自己，写成「名字(账号)」）；社群标签与 PageRank 是按配额清理时写进节点的，没有社群标签或社群里只有他一人时不出这一节；他在图里没有自己的事件与关系、只有同社群的人时，速览里只有这一节。另提供 Agent 工具、`/relation` 指令与 WebUI 的关系图页与原始数据页（见文末），并登记清理类型 `user-relation`、参与 `memory:clear`：仅 scope 为 all 时清空整张图；会话级清理不动它，显式选了 `user-relation` 时回一行未清理，写明是跨会话数据、只在清理全部会话时清。字段与术语对照见 [关系图：字段含义速查](./user-relation-graph.md)。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-user-relation',
  displayName: '人物关系图',
  subsystem: 'memory',
  uses: {
    memory,
    logger,
    lifecycle,
    config,
    events,
    hooks,
    contributions,
    llm: optional(llm),
    persona: optional(persona),
    tools: optional(tools),
    commands: optional(commands),
    webui: optional(webuiServer),
    embedding: optional(embedding),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    sessionFields: optional(sessionFields),
    document: optional(ownHostConfig),
    gateway: optional(gateway),
  },
  apply(caps) { /* 见源码 */ },
});
```

提取计数只算真人的话，与用户档案同一判据（有账号且不带来源，按入站消息的 `source` 认）：不带 `userId` 的入站（如宿主通知）与带来源的注入（子代理的任务消息、定时任务、好友与入群申请通知等）不计入每个会话的提取计数。一句话只计一次：存档每条入站记录只发一次归档事件，一到就记下的那一条在它补成最终的样子时发。受众只有 owner 的会话（WebUI 与终端建的会话、对端是 owner 的平台私聊）里的话不计数、不提取：按会话管理记下的房间类别判（`roomClass`，见 [api-session-manager](../api/api-session-manager.md)，子会话取根会话的），对端是不是 owner 问 authority；会话管理不在时判不出，照常提取，authority 不在时没有人是 owner。

每满 N 条记一批，批尾取这 N 条里最大的时间戳（识别完附件才补发事件的那一句，时间戳早于它之后到的话）。提取的窗口是这个会话上一批之后到这一批批尾为止的全部对话，经 api-memory 的 `readSince` 按时间往后读，压缩归档过的也读到。提取器从本次图操作选中的记忆后端补读历史，并把结果写入同一后端。对话按 `isDialogue` 认（见 [schema-message](../api/schema-message.md#发言与对话的判据)）：真人的发言、她的可见回复与平台通知；工具记录、指令的回复、插件与指令发的附件和带来源的输入不算，它们不是谁在会话里说话，不交给模型抽关系：子会话不会凭任务消息建出 `<平台>:parent:<父会话>` 这个人。她的回复按可见正文交给模型、核对引文，不带结构化输出的整串 JSON 信封。交给模型的对话一条占一行，正文里的换行写成空格。窗口开头另带上一批末尾的两条对话，放在只作上文的标题下：证据与发言人只认窗口里的。提取新建的事件都属于这个会话（`sessionScope` 是它），提取只按编号强化本会话或全局（`global`）的事件。编号指向其他会话时，插件按标题在本会话查找或新建事件。实体跨会话共享。

同一会话同时只跑一次提取：在跑时满了的批等它跑完立刻补，补的那次读到待提取各批中时间戳最大的批尾；停用、停机时中止的不补。模型调用或写入图时出错，或重试后输出仍被截断、无法解析为 JSON 对象、拆成几个 JSON 对象（一行一个，或写进一个数组）、有内容却没有要提取的任何一项或字段类型不符时，插件记一条告警，把这一批留到下一批一起提取。写到一半出错的，已写下的留着，再提一次得到的与一次写完的相同：证据收录过的节点与边不加权、不计提及，只把说明与态度照新的换；人物的提及没有证据可认，等别的都写完，放在最后一次提交里一起计，没写完时新提到的人提及次数是 0。剩下两种会多算一次：模型没给证据、或证据没核对上的节点与边；最后那次提交在文件记忆、MongoDB 上只写成一部分的，或写成了却报错的，已写下的那几个人。没有可用的提取模型（设的 `extractionModel` 不在，或没设时没有能对话的模型）时，这一批算提取过了、之后不再补，连着没有时只告警一次。事件和实体各自使用独立的 `refKey`，两类可以同名。插件去掉事件标题和实体名称的首尾空白，忽略名称为空的条目。多个引用键指向同一节点时，插件按实际节点排除自环、核对有效连边，合并证据并只记一次提及。同一批内同类引用键重复时，插件向模型说明类别并重试一次。重试仍重复时，插件不写图，保留消息到下一批一起提取。每满一批就检查积压，即使模型还在运行也只保留最近两批，丢掉最早一批时记一条告警。建图每写一条都在全图里查一遍重名与已有的边，每条之间照第 2 节的整理那样让出；停用、停机时这一批照样写完，关完之前等它。删除会话时清除该会话的提取进度，丢弃迟到的模型结果，已开始建图的批次停止后续写入。提取写完之后的整图维护（淘汰前的整理与淘汰）是对整张图的事，不随触发它的会话被删而停下，只随清空关系图与本插件停用而停；提取写别名边时触发的合并同样整步做完，不停在半路。

提取写入时人物只认确定的事实：窗口里说话的人（真人，与带账号的她自己）、存档记下的被 @ 的账号（元数据的 `Mentions`，按那条消息的平台拼成 `<平台>:<账号>`）、这一轮读到的图里已有的人。提取期间删除的人物即使以同一账号重新建档，插件也会按建档时刻排除指向这份新档的关系。模型输出的其余人物不落库，引用他们的边一起丢掉，不按名字或此刻登记了哪些平台认。提取提示里对她的称呼取人设名（按触发提取的会话取一次 `getPersonaName`），人设服务缺席或卡没取名时用「机器人」。

插件核对每条证据的全部消息 id 是否都在本次窗口内。给出引文（`evidence.quote`）时，至少一条证据消息须包含这段原话，比较时忽略空白。开启 `strictSelfAssertion` 时，人际关系必须有非空引文，且 `evidence.messageIds` 所列消息中至少一条由发起人本人发送并包含这段原话，否则插件不建这条人际边。归档元数据有 `SpokenContent` 时，插件只在这部分本人发言中查找自证引文，引用、识图和转发内容不能单独作证。缺少这个字段时，插件用消息正文查找。其余节点和边仍可写入，插件只丢弃无效证据。

复用已有实体：模型给了候选里某个实体的编号时，名字要与那个实体的名字或某个别名规整后相同才强化它（名字只是换写法时换成新写法）；都对不上时编号指的不是它，那个实体不动，这一条按名字找同类的实体或新建，记一条审计。实体的名字与类别不经提取改。

复用本会话或全局事件时，标题要与那件事的标题或某个别名规整后相同才强化它（标题只是换写法时换成新写法）；都对不上时编号指的不是这件事（多是后来的事，如吵翻之后的和好），那件事不动，这一条按标题另建，新的连一条无方向的 `related` 边到那件事，记一条审计。事情有了后续，提示要模型另建一件，用 `follows`（接着发生）或 `caused-by`（由它引起）连到原来那件。事件的标题不经提取改。

候选召回：交给模型的候选事件是 `candidateEventDays` 天内活跃的前 `candidateEventLimit` 个。实体候选另按名字召回：窗口里真人消息的文字（规整后）含某个实体的名字或别名（两个字以上）时，这个实体也进候选，免得超过活跃天数的老实体被重建一份。活跃的取 `candidateEventLimit`×2，两路合计不超过 ×4。

`/relation` 的长任务（consolidate、rewrite-weights、event-duplicates、compress、maintain）开始执行时先往指令所在的会话推一句「正在……，请稍候」的回执，与指令的回复同一条路：经网关出站（`source: 'command'`），发到这个会话与会话的平台，定时任务注入的也一样；这一句由网关按会话的语言渲染，有没有人收到看平台适配器认不认领这个会话。网关不在时不推。

注入只用这一轮取得到的那部分图，取不取得到看会话管理读的判定（`accessOf`，见 [api-session-manager](../api/api-session-manager.md#对别的会话做事)）：事件、实体与边（参与、人际关系、关注，事件之间、事件与实体之间、实体之间的关系）各按证据里记的来源会话逐条判，至少一条证据的来源会话被动的取法取得到（判定的 `passive`：同一棵会话树里的，与这一轮所在会话的「自动带进来的会话」勾了它的「平台:类型」的）才用，与跨会话历史、向量记忆的被动注入同一判法；没有证据的（抽取时证据没核对上的、整理时推断出的）判不出来历，不用。连着不用的事件、实体的边一并不用；人物只用有用得上的边连着的，「同社群活跃成员」也只从这些人里列。子图在这部分图上展开，「所属跨会话话题」的话题、挂到话题下的边与兄弟事件同样要取得到；「最近热点（全局）」只从取得到的事件与实体里取，按取得到的证据里最晚的提取时间排。范围与开关按这一轮所在的会话现读（会话管理的「自动带进来的会话」`passiveScope`，缺省是全部，含别人的私聊与 owner 在网页、终端上的会话，可按会话设），会话管理不在时只取本会话的，不在会话里的一轮不注入。

读图的工具（检索、分析与社群那 17 个，改图的 7 个除外）与 `/relation show`、`/relation orphans` 是有人要的取法。工具用参数 `sessions` 写明搜哪些会话，写法与 `recent_messages`、`memory_recall` 相同（见 [session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)）：不写取在范围内的（判定的 `inRange`：同一棵会话树与同一个场所的在范围内，别的场所的群看「能读到的会话」，一对一窗口与 owner 的面在范围外；不看「自动带进来的会话」），点到范围外的要批，批了才取。事件、实体与边各按证据里记的来源会话逐条判，至少一条证据的来源会话在要搜的会话里才取，没有证据的不取；人物只取有取得到的边连着的，连着不取的事件、实体的边一并不取。查、找路径、算分、分社群都在这部分图上做：证据只留要搜的会话的，证据条数也只数这些；社群与 PageRank 在这部分图上现算（算法与参数同按配额清理），不读按配额清理时按全图写进节点的；节点 id 不在其中的与不存在的回得一样。写 `*` 批了取全图，判不出来历的、没有证据的与不挂边的人也在内，社群与 PageRank 读按配额清理时写进节点的。指令没有这个参数：只取范围内的，owner 自己敲的取全图；权限服务不在时只取范围内的。会话管理不在时只取本会话的。带会话作用域参数 `session_scope` 的工具（`user_relation_expand_node`、`user_relation_search_events`、`user_relation_timeline`、`user_relation_recommend_persons`、`user_relation_gossip`、`user_relation_community_overview`）在取得到的部分上再按模型传的作用域收窄，不传不收窄；作用域写着一个会话而没写 `sessions` 时，连这个会话一起搜；写成只有 `sessions` 才认的 `*`、`auto`、`current` 或一类会话时当场报错，说明要写在 `sessions` 里。`/relation orphans` 在这部分图上判孤立：只有取不到的边连着的事件、实体也算孤立；这部分图里的人都有边连着，孤立的人只有 owner 看得到。

节点与边上的其余内容不按来处过滤：摘要是跨会话合成的，取得到的事件与实体的摘要里仍可能带着别的会话里得知的事；交给提取模型的候选事件、候选实体与窗口里发言人的一跳邻居取自全图，含别的会话（包括私聊与 owner 的网页会话）里的事件标题、实体的编号、名字与别名，以及一跳邻居里的实体名与人际关系类型，可能由此落到本会话新建的事件与人际关系上；模型按编号复用别的会话里的实体时，本会话核对上的证据也记到它上面，它从此在本会话取得到。这与摘要跨会话合成是同一类；按配额清理时按全图算出的社群标签与 PageRank（注入的「同社群活跃成员」一节与「核心」「活跃」标记）同样照全图。与用户档案的事实不按来处过滤是同一类。

## 存储结构

存储基于 `MemoryService.saveMetadata`（namespace `user-relation`），key schema：

| 前缀 | 形式 | 说明 |
|---|---|---|
| `person:` | `person:{platform}:{userId}` | `PersonNode`；key 与 `displayName` 解耦，昵称变化不影响引用 |
| `event:` | `event:{uuid}` | `EventNode` |
| `entity:` | `entity:{uuid}` | `EntityNode` |
| `edge:` | `edge:{uuid}` | `RelationEdge`（`kind` 决定具体子型） |

边的 `from*` / `to*` 永远引用 key/id，**不引用 name**。

整张图留在内存里：第一次用到时从选中的记忆后端读一次，之后注入、提取、整理、工具、指令与页面都用这一份，不再整张读库；写入落库之后随即照改，没写成的（库报错、一批只写成一部分）下次用到时重读。照编号改或删一个节点、一条边之前（强化节点、改名、改类别、拆别名、调权重、删除、衰减回写、按配额与孤儿清理、写回排名），从库里取那一条核对；按名字找已有的节点、找同一对节点之间已有的边并强化它、合并、折叠与跟着节点一起删的边，照内存里的这一份。

几家记忆后端各留各的：选中的换成另一家时用另一家的图，换回来接着用原来那份；清空一家的图时，另一家的读写照常；同一家这时来的写入被拒，删除照做，清空没做成的也确实删掉。同一家重载之后重读。边到 10,000 条的图占二三十 MB 内存，那家记忆后端或本插件停用后放掉。

不经本插件改了库里的图，要重载本插件（停用再启用也行）才保证看得到，包括直接改数据库、手改「文件记忆」的 JSON 文件、另一个进程写同一个库，与用 `/memory copy` 往读过图的那一家里拷。图是空的时候不留在内存里，拷进去随即看得到。改之前先停用本插件更稳妥：没重载时，按配额清理与孤儿清理要删的里面有一条与库里的对不上，这一次就一条都不删。

注入从这一轮的发言者沿边往外走，取不取得到走到哪条判哪条。边有增删改之后，头一次用到时把边表过一遍、排好每个节点连着哪些边，之后只看发言者周围的边；「最近热点（全局）」仍看全部事件与实体，「同社群活跃成员」仍看全部人物。

---

## 1. 淘汰公式 (`evictByQuota`)

入参 quota 形状（关键默认值）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `maxPersons` / `maxEvents` / `maxEntities` / `maxEdges` | — | 各类容量上限；为 `0` 跳过该类 |
| `pagerankDamping` / `Iterations` / `Epsilon` | `0.85` / `20` / `1e-4` | PageRank 收敛参数 |
| `hysteresisPct` | `0.2` | 滞回：`count ≥ quota·(1+hysteresisPct)` 才触发 |
| `targetPct` | `0.8` | 触发后裁到 `floor(quota·targetPct)` |

### 流程

```
Phase 0 — 衰减回写（weightDecayHalfLifeDays > 0 时）
  插件把事件、实体与边的有效权重写入 weight，保留衰减基准和 lastReinforcedAt

Phase 1 — 孤儿即删
  先删除悬空边与涉及孤儿节点的否决缓存，再删除没有存活边引用的节点

Phase 2 — 超额淘汰（persons / events / entities 各跑一次）
  if count < quota · (1 + hysteresisPct): skip
  toDelete = count − floor(quota · targetPct)
  sort by evictScore DESC
  delete first toDelete

Phase 3 — 边超额
  if edges.length ≥ quota_edge · (1 + hysteresisPct):
    sort by (effW × max(端点 PR 平均, 0.000001)) ASC, delete toDelete

Phase 4 — 收尾
  配额淘汰删除记录后再次清理孤儿。插件把 PageRank 与社群标签（communityAlgorithm）一次提交写回三类节点
```

逐条回写、算淘汰分、核对与删除的循环（清理孤儿与 `/relation rewrite-weights` 的也一样）照第 2 节的整理那样让出，别的会话的收发在让出的那些段里走；PageRank、社群发现与孤儿判定各自一口气算完（满图上各不到 0.3 秒）。让出期间读图的，看得到正在删的节点先没了边、有的权重已经衰减有的还没有；排名与社群标签的数只在同一批内可比，所以逐条核对完一次提交，整批落库之后内存里的图才换上，读图的不会看到两批混在一起；mongodb、files 的一次提交是按序一条条写进去的，写到一半出错时重读到的两批混着，下一次清理再整批写过。停用、停机时，衰减回写停在让出处，写过的留着，下次照各条自己的衰减基准接着算、不会多衰减一次；已经开始的删除照样删完，不留下没了边的节点；没提交的排名不写。

### 评分函数

$$
\text{ageScore}(n) = \frac{\text{now} - n.\text{lastReinforcedAt}}{\max(\text{effW}(n),\,0.05)\ \cdot\ \max(\text{PR}(n),\,10^{-6})\ \cdot\ \big(1 + \ln(1 + |n.\text{evidence}|)\big)}
$$

`effW(n)` 是从最近一次强化或调整时的权重和 `lastReinforcedAt` 算出的有效权重。衰减回写不重置节点年龄。关闭衰减时，插件直接使用 `weight`。证据数量（最多按 10 条算）只参与加权，不构成豁免。`PR(n)` 为 `computePageRank` 在当前 snapshot 上的个性化 PageRank 值，种子向量按 `kind` 分配，人物、实体、事件依次为 `2`、`1.5`、`1`（重要性 人>物>事 内嵌）。人物按 `(now − lastMentionedAt) / (max(mentionCount, 1) × max(PR, 0.000001))` 降序淘汰。

**事件特有 — naked tier**：

$$
\text{isNaked}(\text{ev}) = \big(\#\{\text{event-entity 边, relationType=part-of}\} = 0\big) \;\land\; \big(\forall\,p_i,p_j \in \text{participants}(\text{ev}): \neg \text{personPersonEdgeExists}(p_i,p_j)\big)
$$

$$
\text{eventEvictScore}(\text{ev}) =
\begin{cases}
\text{ageScore}(\text{ev}) + \frac{\text{MAX\_SAFE\_INT}}{2} & \text{isNaked}(\text{ev}) \\
\text{ageScore}(\text{ev}) & \text{otherwise}
\end{cases}
$$

没有通过 `part-of` 挂到任何实体、参与者之间也没有人际关系边的事件是裸事件。插件给这类事件的淘汰分加上固定偏移，再按总分降序排列。

**实体淘汰**：直接按 `ageScore` 倒排，无 naked tier。

---

## 2. Consolidate 公式

触发：
- 自动：每次提取完成后，若 `evictionEnabled` 开启、至少配置了一项配额，且 `isOverQuota` 判定已达到淘汰触发阈值（即下一次 `evictByQuota` 会实际删除节点或边），`RelationExtractor` 先运行一次 consolidate，再执行 `evictByQuota`（consolidate 这一步受 `consolidateAfterEviction` 开关控制；trigger = `'eviction'`）。几个会话的提取先后完成时只跑一份：前一份没跑完，后完成的不再起，留给下一次提取
- 手动：`/relation consolidate`、`/relation maintain` 指令（trigger = `'manual'`）；其它代码直接调用 `service.consolidate()` 时 trigger 默认为 `'api'`。上次运行的触发来源可用 `getLastConsolidateInfo()` 查询

**没有定时调度**。无 setInterval / cron / scheduler 注册。

整理里的模型调用（别名、事件核验，层级与父实体推断，摘要重写）与实体、事件的向量化接本插件这次激活的中止信号：停用、停机时停在当前这一步、抛中止原因，之前做完的写入留着；写图都在这一步的模型调用或向量化之后，每一步要么做完要么没做。事件两两比、实体两两比（没有向量模型时只比名字）、层级推断找候选与逐对核验的循环每连着占住进程约 50 毫秒让出 50 毫秒（图大时，只比名字要一秒上下，配了向量模型要几秒到几十秒），合并在每并完一个之后同样让出（`user_relation_merge_nodes` 一次并几个的也一样，停用时停在两个之间），各步共用一份图、改过图或等过模型的一步之后才换成当前的，换之前同样让出，别的会话的收发在让出的那些段里走；停用、停机时停在让出处。让出期间图有变化的，两两比仍照开头读到的图，落笔前照下一段复查；合并期间别的写入排在它后面。淘汰前的整理被中止时不告警，也不接着淘汰。停用、停机时，关完之前等在途的提取（连同其后的整理与老化）与在途的整理、事件查重、手动权重回写、淘汰与孤儿清理（`/relation` 指令、工具与抽取器调进来的都在内）、改名同步落定：已经开始的写入写完，之后不再有写入；工具、指令与页面正在做的改图与清空同样等做完，之后再来的被拒绝。开始关之后不再发起新的整理、事件查重、淘汰、孤儿清理与改名同步，几步连着做的停在已发起的那一步：`/relation maintain` 回已中止，提取之后不再接着老化。

模型返回后，插件在写入队列里用当前图复查候选。插件逐一核对事件标题和实体名称，包括推断共同父实体所用的所有成员名称。名称变化的配对不参与成簇，任一成员改名都会使对应的共同父实体推断失效。别名核验要求召回条件仍成立，两个实体之间没有带证据的层级关系。层级核验要求名称仍满足包含和长度条件，两个实体之间任一方向都没有边。失效的候选仍列在候选清单里，插件丢弃核验结论，不合并、不建边、不记否决，也不计入核验和建边次数。插件在同一队列里整理同端点的边。提取也在同一队列内写完节点与边。全图清空使清空前及清空期间取得的快照失效。整理与事件查重途中清空了图的照常收尾，不再写入，也不再问模型、不再算向量。淘汰从一份全图里找出关联边。插件在写入队列里核对待删记录，回执只计实际删除的节点和边。读图时，插件跳过损坏的节点和边，按记录键告警。可选的排名、时间和社群权重等数值一旦填写就必须是有限数。

开头先并完图里留着的别名边：提取或整理判定过是同一个、合并停在半路的（停用、存储报错），照边的方向逐条接着并，不看 `autoLink`、不用模型。整理里合并时存储报错的，记一条告警，边留着，下次整理再并，不影响整理的其余几步。

主要工作：
1. **遗留边整理**（计入 `eventEdgesNormalized`，只计真有边被并掉的组）：同一人对同一事件、同一实体的角色边按建边规则折叠（见下）；同一 (event, entity) 只保留强度最高的关系（part-of > related > about，别的都更弱；一样强的留权重大的），其余边的 evidence 并入保留边后删除，权重取几条里最大的
2. **实体层级推断**（`entityHierarchyCandidates` / `entityHierarchyEdgesCreated`）：实体 A 的规范名是 B 的真子串（A 至少 3 个字符，且两者之间尚无 entity-entity 边）时，A 记为 B 的父实体候选。配置了 `consolidationModel` 时经 `inferEntityHierarchy` 核验后建 `part-of` 边（不受 `autoLink` 限制）：每 40 对问一次，问完一次就写下；一次调用失败、输出被截断或认不出时，只有这 40 对没判成，答复里没写明是或否的对同样算没判成，都留到下次整理再问。判了不从属的记进否决缓存，两端的名称、类别与证据都没变时不再问，候选数照样算上它们；与别名核验的否决分开记，不从属的两个照样核验是不是同一个。未配置时只统计候选
3. **别名合并**：name/aliases 归一后完全相同的实体记为别名候选；`autoLink` 开启且配置了 `consolidationModel` 时，先经 `verifyAliasPair` 核验，同意的先各写一条 `is-alias-of` 边、一次提交，再逐对 `mergeAlias`（留下的一方按合并分挑），否决则不合并并记入否决缓存（两端的名称、类别与证据都没变时不再问），判定为上下位则改建 `part-of` 边（新建的计入 `entityHierarchyEdgesCreated`），模型调用失败、输出被截断、缺少判定或判定不合法时，插件跳过这一对，不记否决，下次整理再判。事件核验也遵循这条规则；未配置整理模型时只统计候选、不改图。`autoLink` 与 LLM 同时启用时，还会做宽召回别名核验、事件重复合并、兄弟实体共同父实体推断（父实体与指向它的几条 `part-of` 边一次提交）和合并后摘要重写。经模型核验要合并的，先给留下的实体在库里标上待重写摘要（`summaryStale`）再合并，等它的别名边都并完才重写，重写写成时去掉；模型调用中止、失败、输出被截断（含被服务商的内容审查拦在半路）或回空时，原摘要留着，下次整理补写。模型等候期间摘要或别名有变化时，插件丢弃这次写出的摘要，保留现有摘要和待重写标记。找重复事件（`/relation event-duplicates` 同）时，插件把同一会话作用域里的事件两两比标题与摘要，文字或向量相近的再算联系评分；整次的联系评分合计最多扩展 100 万次，用完之后的对只按共同邻居算，评分只低不高，图大时可能漏报一部分，`/relation` 的 `event-duplicates`、`consolidate`、`maintain` 与 `consolidation-status` 的回执这时写明

角色边的建边规则（建边、整理与合并共用这一条）：同一人对同一事件、同一实体，同一角色只留一条。人与事件里 participant 与 initiator 并存时并入 initiator；witness 只在没有别的角色时保留，否则并入最强的那个（initiator > participant > target > reporter > witness）；initiator、target、reporter 各自保留，可以并存。人与实体只留最强的角色（enthusiast > creator > owner > critic > participant > visitor > mentioned）。被并掉的边的证据转到并入它的那条上，权重在证据多出新的时按强化累加、没有多出时取大的。被并的每一条证据，引的消息都已在保留的同一会话某一条里、又不比它新，或加进来也会被裁掉的，算没有多出，保留的证据原样不动。不同角色并到一条时（折叠，或写入的角色并入更强的），那条自己的说明与态度（`sentiment`）留着，缺的才沿用被并角色的；同一角色又写一次的，说明与态度照新的换。建边时连同要写入的角色一起判，写入并到的那条；要并入更强的角色、证据却已经收在这两者之间另一个角色那条上的，是先前并过的又来一遍，什么都不变；升到更强的角色时原来那条改成新角色，id 不变。

---

## 3. Alias / 合并规则

### 触发路径

- `entityEntityEdges` 含 `relationType = is-alias-of` ⇒ `mergeAlias({kind: 'entity'})`
- `eventEventEdges` 含 `relationType = is-alias-of` ⇒ `mergeAlias({kind: 'event'})`。若两个事件分属不同会话且都不属于 `global`，插件保留两个事件，把这条边记为 `related`。
- consolidate 跑同名核验也走 `mergeAlias`

提取给出的别名边早就在、两端也都在的（上一次合并停在半路），同样接着合并，整理开头也接着并（见第 2 节）。合并途中存储报错时，这一批算没提取成，告警并留到下一批。别名边不能单独删、也不能调权重（`user_relation_delete_edge` 与 `user_relation_correct_edge` 回错误，写明该怎么办）：两端不是同一个的，由 owner 赶在下次整理之前用 `/relation cleanup` 删掉其中一个节点，边随之删掉。

### 合并语义 (`mergeAlias`)

1. 方向：留下的一方由调用方定。提取按模型给的边方向（`A is-alias-of B` 即 A 并进 B），整理在没有方向时（严格等价、宽召回与事件重复合并）按合并分（`pickCanonicalByMergeScore`）挑，会话里与全局事件同名的事件并进全局事件，`user_relation_merge_nodes` 工具按调用方指定的 canonical；任一端已不在图里时什么都不改
2. 主节点保留自己的别名，再收录被合并节点的名称和别名，排除主节点名称。事件按标题原文去重。实体在合并、改名和强化时按规整后的名字去重，最多保留 20 个别名。已满时，插件为尚未收录的被合并实体名称或改名前的名称留出最后一个位置。
3. 所有引用 `alias.id` 的边 ⇒ rewire 到 `canonical.id`；人与事件、人与实体的角色边改指后与同一人在 canonical 上已有的按建边规则折叠，事件与实体的边改指后同一 (event, entity) 只留强度最高的关系（都见第 2 节），同一次整理里合并的事件、实体不用等下一次整理。别的边改指后与已有的同键时并成一条：证据合并，权重在证据多出新的时按强化累加、没有多出时取大的
4. 删除 `alias` 节点与它的否决记录，再删两者之间的别名边
5. 节点层面不保留合并记录，合并不可逆（经 `user_relation_merge_nodes` 工具合并时会在日志中写一条审计记录）。这个工具的结果里，`mergedAliasIds` 是并进去的，`skippedAliasIds` 是图里没有这个类别（实体或事件）的节点、没并的，填的编号是另一类节点的也在内；一个都没有时报错，写明类别；没并完的（停用、清空着、存储报错）报错写明已并入的与还没并的，并到一半的那个下次整理也会接着并完
6. 动别的之前先写下从 `alias` 到主节点的别名边，最后才删：停在半路时图里留着它，下次整理照它接着并完。并边先写下并好的、再删并掉的，在一次提交里做完。合并途中停下的（存储报错、记忆后端重载），再合并一次与一次做完的相同：并过的证据不丢，权重也不再累加

### 大号 / 小号

人物之间没有别名，人物节点不合并：两个账号是不是同一个人，凭对话里的一句话判不准，合并又删掉一方、不可逆。提取提示不让模型对人物输出 `is-alias-of`、`alt-account-of`，推荐词表里也没有这两个词；模型给了的，规整后是这两个词的人际关系在落库前丢掉，不当成普通关系记下。同一个人的几个账号在图里是几个人物节点。

---

## 4. Rename / 节点改名风险盘点

| 字段 | 用作 key？ | rename 安全性 |
|---|---|---|
| `PersonNode.displayName` | 否（key = `person:{platform}:{userId}`） | 引用层完全安全 |
| `EventNode.title` | 否（key = `event:{uuid}`） | 引用层完全安全 |
| `EntityNode.name` | 否（key = `entity:{uuid}`） | 引用层完全安全 |

业务层风险（**与引用完整性无关**）：

1. `PersonNode.displayName` 是平台昵称，由入站消息归档时携带的昵称同步（见 `rename-watcher.ts`），时间戳早于名字取自的那一句的不认。那一句的时间戳记在人物节点的 `nicknameSeenAt` 上，有值时名字就是这一句带的昵称：改名同步每认下一句就记下这一句的时间戳；提取建人或给还没有名字的人写上名字时，这批里他自己说过带昵称的话，名字与时间都取带昵称的最晚一句，没说过（只被提到，或他的话都不带昵称）时名字用模型给的、不记时间。时间戳是存档把这句记进会话历史时取的，一到就记的话取它到达的时刻；等附件识别的话，归档事件识别完才发，可能晚于之后的新话，带的仍是到达的时刻，早于 `nicknameSeenAt` 就不认。LLM 改它会与平台实际昵称脱节。**禁改**：类型层即 `renameNode({kind: 'event'|'entity', ...})` 不接受 `'person'`，工具层额外拦截 `id` 含 `:` 的 person key。
2. `Event/Entity` 改名通过 `service.renameNode` / 工具 `user_relation_rename_node`：
   - 原 `title` / `name` **自动**进 `aliases`（去重），旧名仍可被搜索命中：实体按名字检索时，只差空格、大小写与标点的写法当同一个；
   - 写入 `nameHistory: NodeNameAudit[]`（`{from, to, at, by, reason}`），无静默改名；
   - `key`/`id` 不变，引用边不受影响。
3. 工具描述里强制要求 `reason`（≤80 字），LLM 必须给出改名理由 → 防止「风格化」反复改。

### LLM 工具：`user_relation_rename_node`

| 参数 | 必填 | 说明 |
|---|---|---|
| `node_id` | 是 | event / entity 的 UUID（带 `:` 的 person key 直接被拒） |
| `new_name` | 是 | 新 title / name，≤80 字符，与原名不同（同名 = no-op，不写 audit） |
| `reason` | 是 | 改名理由 |

同名拆物（一个名字承载两类含义、需要拆成两个节点）**不在 rename 范围**，目前也没有对应工具；`user_relation_split_alias` 只从 entity 的 `aliases` 中移除误绑的别名，不会重建节点。

---

## 5. Person-Person `hierarchy` 维度（与 `directed` 正交）

`PersonPersonEdge` 同时携带两个独立维度：

| 维度 | 取值 | 语义 |
|---|---|---|
| `directed` | `true` / `false` | **声明方向**：`true` = A 单方面声明与 B 有此关系（B 不一定认同）；`false` = 对称关系，A→B 与 B→A 视为同一条边。提取提示词要求 person-person 边一律填 `true`，双向关系由双方各写一条 `true` 边表达；未填时 `addPersonPersonEdge` 默认取 `true` |
| `hierarchy` | `superior` / `peer` / `subordinate` / `unknown` | **从 `fromPerson` 视角看的上下位**：A 视 B 为上 / 平 / 下 / 不明 |

**关键：不要用 `relationType` 文本去暗示层级**（如「mentor」不自动 = superior，因为方向取决于谁是 from）。

### 例

| 自然语言 | from | to | relationType | directed | hierarchy |
|---|---|---|---|---|---|
| 「X 是我师傅」(说话人=A) | A | X | mentor | true | superior |
| 「X 是我徒弟」(说话人=A) | A | X | mentor | true | subordinate |
| 「我和 X 是同学」(说话人=A) | A | X | classmate | true | peer |
| 「B 是我朋友」(说话人=A，B 是否认同未知) | A | B | friend | true | peer |

### 合并规则（addPersonPersonEdge）

同一对端点的有向关系与对称关系分别保存。对称关系反向描述时，插件先按已存方向互换 `superior` 与 `subordinate`，平级保持不变。即使证据已经收录，新观察也能补全层级。只补层级时不重复强化边。

新观察给出具体值时采用新值，给出 `unknown` 或未填时保留已有值。

$$
\text{hierarchy}_{\text{merged}} = \begin{cases}
\text{hierarchy}_{\text{new}} & \text{if } \text{hierarchy}_{\text{new}} \notin \{\text{unknown}, \emptyset\} \\
\text{hierarchy}_{\text{old}} & \text{otherwise（old 为空时取 new）}
\end{cases}
$$

边的描述最多保留前 40 个码点，超长时在末尾加省略号。同一会话中引文相同的证据按消息编号合并。一条证据同时与多组重合时，插件把这些组并为一条，取全部消息编号和最近的提取时间。

事件、实体与边保留的证据：按提取时间最新的 10 条，另加每个来源会话最新的一条。别的会话再提多少次，本会话提过的也至少留最新的那一条，按来源会话取图时照样取得到。算分、挑合并后留下的一方与各处显示的证据条数最多按 10 条算。

---

## 6. 配置

配置 schema 定义在 `packages/plugin-user-relation/src/index.ts`（`configSchema`）。`agentInjection` 是按会话字段（会话设置的高级区，可按平台档、平台类型档、场所与本会话设，只有 owner 能改）：每次注入按这一轮所在会话的生效值现读，插件配置里的是全局层；某一层填错的值按关着处理；会话设置不在时只读插件配置里的值。它只管注入，工具与 `/relation` 指令照旧各由 `toolsEnabled`、`commandsEnabled` 开关。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `extractionEnabled` | boolean | `true` | 从对话中提取新关系：关闭后不再从对话中提取新的人物、事件与关系；已有的关系照常注入，也照常能查、能删。 |
| `triggerEveryNMessages` | number | `20` | 自动触发阈值：每会话累计 N 条入站消息后自动执行一次模型提取。0=关闭自动提取。 |
| `candidateEventDays` | number | `7` | 候选事件回溯天数：提取时把最近 N 天的活跃事件作为候选清单交给模型，避免重复创建同名事件 |
| `candidateEventLimit` | number | `20` | 候选事件最大数量：控制 prompt 体积 |
| `senderNeighborhoodEdgeLimit` | number | `8` | 候选人 1 跳邻居展示上限：提取时，对窗口内每位已知发言人附带其 1 跳邻居子图（已关联的事件/实体/人际关系，按权重降序），上限条数。0 = 关闭 |
| `extractionModel` | llm-ref | — | 提取使用的模型：建议挑一个具备 chat 能力的便宜模型；留空则使用默认的对话模型 |
| `consolidationModel` | llm-ref | — | 整理使用的模型：整理关系图用的模型，用来核验别名、推断实体层级与重写合并后的摘要。留空时整理只规整旧边，别名与层级只统计候选、不改图。 |
| `consolidationAutoLink` | boolean | `false` | Consolidate autoLink：开启且配置了整理模型时，经模型核验后自动合并别名；名字包含的层级边不看这个开关，配了整理模型就核验后建。没配整理模型时只统计候选、不改图。 |
| `consolidationSkipLowScorePairs` | boolean | `true` | 整理：跳过低分候选：开启时，两端综合分都低于阈值的别名候选不交给模型核验，以节省模型调用。默认开启。 |
| `consolidationLowScoreThreshold` | number | `0.2` | 整理：低分阈值：综合分低于这个值算低分，取 0 到 1，默认 0.2。设 0 即不跳过；只在开启「整理：跳过低分候选」时生效。 |
| `consolidateAfterEviction` | boolean | `true` | 淘汰前自动整理：自动淘汰前先整理一次关系图（去重、规整边、推断层级），再执行淘汰。 |
| `evictionEnabled` | boolean | `true` | 启用自动老化：每次提取后检查关系图。四类上限都为 0 时只删孤立节点；配了上限时，某类达到上限 ×(1+「淘汰滞回」) 才删孤立节点，并把达到的各类删到上限 ×「淘汰回落目标」，先删最旧、最不重要的。 |
| `maxPersons` | number | `1500` | 人物总数上限：超出时先删久未被提及、提及次数少、不重要的人物。0=不限。 |
| `maxEvents` | number | `2500` | 事件总数上限：超出时先删久未强化、权重低、不重要的事件。0=不限。 |
| `maxEntities` | number | `1500` | 实体总数上限：同上策略。0=不限。 |
| `maxEdges` | number | `10000` | 边总数上限：超出时保留权重与两端节点重要性最高的边。0=不限。 |
| `pagerankDamping` | number | `0.85` | PageRank 阻尼系数：淘汰打分用。常用 0.85。 |
| `pagerankIterations` | number | `20` | PageRank 最大迭代次数：20 通常够用；图较大、邻接稠密可调到 30~50。 |
| `pagerankEpsilon` | number | `0.0001` | PageRank 收敛阈值：L1 误差小于该值即提前停止迭代。 |
| `communityAlgorithm` | select | `'louvain'` | 社群发现默认算法：按配额清理关系图之后用来划分社群的算法，也是查看社群概况时的默认算法。louvain 最快；leiden 保证社群内部连通；slpa 允许一个人属于多个社群。 |
| `evictHysteresisPct` | number | `0.2` | 淘汰滞回 (0~1)：数量达到上限的 (1+该值) 倍才开始淘汰，如上限 500、该值 0.2 时到 600 才淘汰，避免每写一条就删一条。 |
| `evictTargetPct` | number | `0.8` | 淘汰回落目标 (0.1~1)：开始淘汰后删到上限的这个比例为止。如上限 500、滞回 0.2、该值 0.8 时，到 600 开始淘汰，一次删到 400。 |
| `weightDecayHalfLifeDays` | number | `180` | 权重时间衰减半衰期（天）：淘汰与排序时，权重随多久没被强化而衰减，每过这么多天减半。0 = 不衰减。 |
| `weightDecayFloor` | number | `0.3` | 权重衰减下限因子 (0~1)：衰减后的权重不低于原权重的这个比例。默认 0.3。 |
| `agentInjection` | boolean | `true` | 向 agent 注入关系上下文：把当前发言者的关系图速览注入提示词，放在历史之后、当前消息之前；关系图工具与 `/relation` 指令不归它管。按会话设（见上）。能取哪些会话里记下的事件与关系，看会话管理的「自动带进来的会话」 |
| `injectionMaxDepth` | number | `2` | 注入：BFS 最大深度：0=仅起点；1=直接邻居；2=同事件其他参与者 / 朋友的朋友。token 敏感，默认 2 |
| `injectionMaxBreadth` | number | `10` | 注入：单节点展开邻居上限：按 weight 降序展开。默认 10 |
| `maxInjectedEvents` | number | `5` | 注入：事件条数上限 |
| `maxInjectedRelations` | number | `8` | 注入：人际关系条数上限 |
| `maxParticipantsPerEvent` | number | `5` | 注入：每事件展示参与者数：超出会显示 +N 人。默认 5 |
| `maxCooccurrencePartners` | number | `5` | 注入：共现伙伴展示数：基于事件桥统计的隐式二跳；0 关闭该小节 |
| `maxGlobalHotEvents` | number | `5` | 注入：全局热点事件数：与当前用户无关，取得到的会话里最近提到的事件；0 关闭 |
| `maxGlobalHotEntities` | number | `5` | 注入：全局热点实体数：与当前用户无关，取得到的会话里最近提到的实体；0 关闭 |
| `groupOnly` | boolean | `false` | 仅在群聊中注入：私聊一般无需关系图上下文。按会话管理记下的聊天窗口判，根会话（子会话取根会话的）的窗口是多方才注入：OneBot 的群与频道、第三方平台声明的多方类型都算，owner 从 WebUI 往群里插话的一轮也算；WebUI、终端会话不算，不看消息带不带群号。会话管理不在时判不出，不注入 |
| `toolsEnabled` | boolean | `true` | 向 Agent 暴露 dig 工具：允许模型调用关系图工具：检索、分析、社群，以及改名、修边、删除、合并等写工具 |
| `commandsEnabled` | boolean | `true` | 注册指令 relation：注册指令 relation，用于查看、清理与整理关系图；cleanup、consolidate 等维护指令只给 owner |
| `strictSelfAssertion` | boolean | `true` | 人际关系是否要求发起人原话自证。 |
| `digToolDefaultMaxDepth` | number | `2` | dig 工具：默认深度 |
| `digToolDefaultMaxBreadth` | number | `8` | dig 工具：默认宽度 |
| `digToolHardMaxDepth` | number | `4` | dig 工具：硬上限深度：Agent 传入更大值会被截断 |
| `digToolHardMaxBreadth` | number | `20` | dig 工具：硬上限宽度 |
| `findPathDefaultMaxDepth` | number | `4` | find_path 默认深度 |
| `findPathHardMaxDepth` | number | `6` | find_path 硬上限 |
| `searchEventsDefaultLimit` | number | `10` | search_events 默认条数 |
| `searchEventsHardMaxLimit` | number | `50` | search_events 条数硬上限 |
| `graphSpacing` | number | `120` | 关系图疏密：关系图布局的理想边长（像素），越大越稀疏，建议 60 到 250；超出 20 到 1000 时按默认 |
| `debug` | boolean | `false` | 调试日志：开启后会输出提取/工具调用的详细日志 |

表中略去的细节：

- `extractionEnabled` 是写入的总开关，只停提取；要彻底不用，停用整个插件。
- 提取与整理的模型调用都是后台调用，带所选模型的后台调用档位（模型插件实例配置的 `thinkingBackground`）。提取是结构化输出任务，思考型模型开着思考时可能把输出上限全花在推理上、返回空内容，后台档位一般设成关闭思考。
- `extractionModel` 与 `consolidationModel` 只收服务与模型都是非空字符串的 `{ provider, model }`：只填一项的配置校验不过，界面保存时拒绝，配置文件里这样写的告警后按没填处理。
- `consolidationModel` 用于 `/relation consolidate`、`/relation maintain`、`/relation event-duplicates` 与淘汰前的自动整理，做三件事：别名候选的语义核验、合并后摘要重写、实体层级推断（见第 2 节）。推荐选上下文大的模型。
- `consolidationSkipLowScorePairs` 与 `consolidationLowScoreThreshold` 只作用于宽召回阶段的别名候选。开启时，插件跳过两端的 `compositeScore` 都低于阈值的候选，默认阈值为 0.2。分档还看同类百分位。
- `consolidateAfterEviction` 的顺序与 `/relation maintain` 一致：先整理再淘汰，PageRank 在去重后的图上算，入出度更完整。
- `evictionEnabled`：孤立节点指没有任何边的节点；配了上限时，没到触发线既不整理也不淘汰。没有硬豁免，重要性完全由 PageRank、权重衰减与被提及次数（`mentionCount`）决定；人物、事件、实体与边的排序公式见第 1 节。
- `communityAlgorithm`：算出的社群写进节点的社群缓存，取全图的一轮里 `user_relation_community_peers` 与 `user_relation_community_bridge` 读它；只取一部分图的一轮用这里的算法在这部分图上现算。`user_relation_community_peers` 统计可见的全部同社群成员（不含本人）后再分页，每页最多 20 人。`user_relation_community_overview` 不传 `algorithm` 时用这里的算法，模型调用时可以临时传 `algorithm` 换一个。louvain 是经典的硬划分；leiden 是 Louvain 加上内部连通性修正（refinement）；slpa 即 Speaker-Listener Label Propagation，原生重叠社区，跨群人物能有多个社群隶属度。
- `evictTargetPct`：触发后裁到 `floor(上限 × 该值)`，取值在 0.1 到 1 之间，超出时拒绝保存。
- `weightDecayHalfLifeDays` 与 `weightDecayFloor` 控制半衰期和下限。插件取 `decayBase`，缺省时取 `weight` 作为基准，按 `基准权重 × max(0.5^(距 lastReinforcedAt 的天数 / 半衰期), 下限因子)` 计算。首次回写保留衰减前的权重，重复回写不改变同一时刻的结果。强化与调整重新计时，以当时的 `weight` 为基准：回写过的是回写后的，没回写过的不先折算。同一事件对同一实体的几条关系折成一条时，留下的那条证据多出或权重换成更大的，同样重新计时；两样都没变的只删被并的，不重新计时。同键的边、同一人的角色边并成一条时不重新计时：时间取较新的，两条各自的基准并成新的基准，较新那条回写过的，`weight` 照它衰减到的比例算，所以先并再回写、先回写再并，得到的相同。
- `maxGlobalHotEvents` 与 `maxGlobalHotEntities` 只取这一轮取得到的事件与实体，按取得到的证据里最晚的提取时间排序（不按记着任何会话里最近一次提及的 `lastMentionedAt`）。
- `toolsEnabled`：工具名为 `user_relation_*`。分页的工具一页连同翻页说明放不进单条工具结果的上限（见 [api-tools](../api/api-tools.md) 的 `resultMaxTokens`）时少给几条，至少给一条，照 `pagination.nextOffset` 接着取。读图的工具声明 `touches: ['session:read']`，普通门槛只有 owner、范围内门槛 0、不确认：取之前把点名的会话的判定交给守卫，不点名时 0 级起调得了，拿到范围内的那部分（见上文）。写工具带保护门，1 级起能用，不逐次确认：改的是她自己的记忆，不碰本机文件也不对外。
- `/relation forget-me`、`/relation compress`、`/relation maintain` 与工具 `user_relation_rename_node` 从头到尾用开头选中的记忆服务，中途换了记忆服务也不会改到另一份图。
- `commandsEnabled`：`show`、`orphans`、`forget-me` 与 `consolidation-status` 公开；`cleanup`、`consolidate`、`rewrite-weights`、`event-duplicates`、`compress` 与 `maintain` 只给 owner：关系图是各会话共用的，删节点、整体清理、整理与改写都作用到别的会话，`event-duplicates` 列出全图的事件标题，不合并节点，可能更新向量、节点哈希和否决缓存。名称、实体的类别或证据内容变化后会重新核验。`cleanup` 的五条（`person`、`event`、`entity`、`orphans`、`all`）删掉的找不回来，执行前要你[当面确认](./plugin-commands.md#意图确认)，别的几条不问；`person`、`event`、`entity` 给的 id 不在图里或种类不对时回未找到。
- 无论是否开启 `strictSelfAssertion`，插件都先核对双方身份，在写入关系前补齐人物节点。

## 7. WebUI 页面

插件详情里有两页，数据源与删除动作直接用本次激活的 `RelationService`：

- **人物关系图**（`key: 'user-relation'`）：插件前端，网页在包里的 `webui/`（不经构建的浏览器模块，不引外部依赖：`model.js` 算中心度与布局，`view.js` 画图与交互）。数据源 `graph` 给全图：节点分人物、事件、实体三类，边按六种 kind 分类、带权重（0 到 1），另给疏密 `graphSpacing`；数据源 `nodeDetail`（输入 `id`）给选中节点的属性与连着它的关系（对端的 id 与名字、关系、权重、最近强化、最新证据）。引用了缺失节点的边不画，记一条告警。前端：
  - 节点与边取主题的分类色（人物、事件、实体依次第 1 到 3 色，六种边依次第 1 到 6 色），上方的图例只列图里有的类别；
  - 节点大小按 PageRank：边当无向，一个节点把分按相连各边的权重比例分给对端，阻尼 0.85，权重为 0 的边当没有，没有边的节点把分均分给所有节点；从均分开始迭代，各节点变化之和小于 1e-6 或满 100 轮停。半径让面积与分数成正比，分数恰为平均的半径 8，限在 5 到 20；
  - 边的粗细按权重，0 到 1 对应 1 到 4；
  - 布局是力导向（Fruchterman–Reingold）：理想边长 k 取 `graphSpacing`，斥力 k²/d 只算距离 2k 以内的点对，边的引力 d²/k，向中心的引力 0.05·d；每轮每个点最多移动「温度」那么远，温度从 k 线性降到 0；轮数随节点数减少，1000 个节点以内 300 轮，再多是 300000 除以节点数，最少 50 轮；起点按黄金角螺旋排开，同样的数据排出同样的图；
  - 搜索框打字时，名字含搜索词（不分大小写）的节点亮、其余变暗，回车选中匹配里中心度最高的并移到视野中心；
  - 点节点（或聚焦后按回车、空格）选中：它与邻居亮、其余变暗（两端都亮的边才亮），旁边显示属性与关系，点关系里的对端改选它；Esc、点背景、关闭按钮或再打字取消；
  - 拖动平移、双指缩放，滚轮以指针处为中心缩放，角上有放大、缩小与复位；宽时详情在图的右边，窄时（手机）排在图的下面。
- **关系图原始数据**（`key: 'user-relation-raw'`）：人物、事件、实体三个标签各一张表，行动作「删除」（确认框，连同相关的边）。删除前先核节点在且种类对，找不到时回错误；删除后两页都重取。

抽取写入的变化不推送，靠打开时取一次与手动刷新。
