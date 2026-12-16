# plugin-memory-vector — 语义记忆

**包名**: `@aalis/plugin-memory-vector`  
**源码**: `packages/plugin-memory-vector/src/index.ts`

## 概述

向量语义记忆插件。将消息嵌入向量空间，在 LLM 调用前自动检索相关历史片段注入上下文。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-memory-vector',
  subsystem: 'memory',
  uses: {
    vectorstore,
    embedding,
    memory: optional(memory),
    tools: optional(tools),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    platform: optional(platform),
    sessionFields,
    document: optional(ownHostConfig),
    events,
    hooks,
    contributions,
    provide,
    logger,
    config,
    lifecycle,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `search` | object | — | 搜索设置 |
| `search.topK` | number | `5` | 被动召回的命中上限，也是主动召回的默认条数。负数按 0 处理，0 不返回命中。 |
| `search.timeWeight` | number | `0.3` | 时间权重：0=纯语义，1=纯时间近因 |
| `search.userPriorityBoost` | number | `2` | 这一轮发言者本人说的或 @ 到他的命中，正分乘以系数，负分除以系数，零分不变。系数不超过 1 时不加权。 |
| `search.perItemMaxChars` | number | `0` | 单条截断字数：每条消息呈现给模型时的字符上限；0 = 不截断（推荐）。超出会以「…[已截断，还剩 N 个字符未展示]」明示。 |
| `search.minScore` | number | `0` | 最低语义分为 0 到 1。设为 0 时接受负分，始终排除非有限分数。 |
| `contextExpand` | object | — | 上下文情景扩展：命中后取它在原会话里前后相邻的消息，还原当时的情景。 |
| `contextExpand.window` | number | `2` | 扩展窗口：命中前后各取 N 条消息。0 = 仅命中本身，建议 2~5 |
| `contextExpand.crossSession` | boolean | `true` | 跨会话也扩展：命中消息来自其他会话时，是否对那个会话也取上下文 |
| `indexing` | object | — | 索引设置：控制后台向量索引的削峰与并发。搜索路径不受该队列影响。 |
| `indexing.concurrency` | number | `10` | 同时进行的后台收录任务上限。正小数向上取整，0 或负数不限制。建议 2 到 10。 |
| `indexing.maxQueueSize` | number | `500` | 同时排队等候收录的条数上限，不含在途任务。队满时暂停读取历史，有空位后继续，不丢消息。正小数向上取整，0 或负数不限制。 |
| `recallRoles` | select | `'all'` | 召回角色范围：AI 自己过去的回复是否作为命中参与召回。「只召回对方」只让对方的消息作为命中，命中前后扩展出的消息不过滤；不论哪档，召回的 AI 回复都标明是 AI 自己说的。 |
| `crossSessionRecall` | boolean | `true` | 开启时，被动召回与 `memory_recall` 按会话读取规则逐条筛选其他会话的命中。关闭时只召回同一棵会话树中的记忆（本会话、父会话、它们派出的子任务）。会话管理不在时只召回本会话的记忆。按会话设置（见「跨会话召回」）。 |

`contextExpand.window` 必须是非负整数（schema 的 `min: 0`、`integer: true`）；显式给出无效类型、负数或小数时插件激活失败，报「配置项 contextExpand.window 小于下限 0」或「期望整数」，WebUI 保存时就拦下，不会带默认扩展窗口继续检索。扩展带出的相邻消息含 user、assistant、notice 与 tool 各种角色（细节见「工作原理」）。

`recallRoles: others-only` 不过滤命中点前后扩展出的邻居，是为了保留情景完整；角色标注不随这个开关关闭，是为了防止自我强化。

## 工作原理

1. **消息入库**。插件只从当前选中的记忆后端读取消息。`message-archive:written` 通知插件从哪个会话继续读，
   `inbound:message:archived` 通知入站定稿，`memory:messages-rewritten` 通知正文改写。插件只使用通知中的会话和时间戳。
   - 队列只记录位置。每次向量化前，插件按会话和时间戳重读这一条。历史里已经没有的、仍带 `arrived` 的和不符合收录规则的消息都跳过。
   - 入站使用存档正文，包括发送者前缀、引用和附件描述。说话人、平台与群取存档元数据。
     被 @ 的人取 `Mentions`，只算发言人自己写的内容。存档提供 `SenderLabel` 时，插件一并保存，供渲染时去掉发送者前缀。
     带 `source` 的内部注入、宿主通知和插件以通知形式发出的媒体不入库。
   - 对外可见的 assistant 回复和附件记录使用可见正文，有 `visibleContent` 时优先用它。插件在向量化前用 `prefixSender` 添加自身发送者前缀。
     向量元数据中的 `role` 区分对方发言与 assistant 回复。
   - 同一位置按先后依次收录。插件先算向量，再按会话和时间戳删除旧条目并写入新条目，重复读取不会留下两份。
     改写后正文为空时直接删除该位置的向量。向量化失败时保留已有向量并记一条 warn。
2. **语义检索**: 经 `agent:prompt` 贡献点（turn-context 锚位），组装请求时：
   - 检索词取这一轮各条输入归档的正文（与入库时同一份正文，带发送者前缀与附件描述）按先后相接，embed 为查询向量；
     相接之后超过 4000 字时从最早的一条丢起；这一轮的输入都没有归档（没装存档插件、空闲开话题）时不检索
   - 从 vectorstore 检索 topK×4 候选（`recallRoles: others-only` 时 ×8，补偿角色过滤损耗），按所在会话（见「跨会话召回」）、embedding 模型（见下节）
     与 minScore 过滤后时间衰减加权重排。跨会话召回开着时先取全库最近的这些候选，别的会话的逐条按读别的会话的规则判，只留取得到的，
     取不到的会话的向量占多数时召回会少于 topK，甚至为零；关着时本会话的检索带上 `filter: { sessionId: 当前会话 }`，由存储只在本会话的向量里找，
     别的会话的向量再多也不占候选，树里还有父会话或子任务时它们另从全库最近的那一批里取；
     这一轮各条输入的发言者本人发言或被 @ 的命中按 `search.userPriorityBoost` 加权。
   - 当 `contextExpand.window > 0` 且 memory 服务在时，命中点经范围查询（`getMessagesBySessionRange`）
     扩出前后各 N 条邻居还原情景，不限制相隔时间。分页读到无效或超出查询范围的时间戳时报错。扩窗只处理保留下来的命中（`contextExpand.crossSession` 关闭时不扩展其他会话的命中）；事件标记（`CONTROL_KINDS`，
     如压缩分隔线、指令的回复）不在范围查询里，role 为 system 的记录（投递回报、停下标记，只写给所在会话下一轮的模型）
     取回后跳过，两者都不带出，也不占 N 条的名额；
     否则只注入命中本身。这一次请求里已有的消息（上文各条、这一轮各条输入，按会话与记下的时间戳认，不按正文）不收；扩窗读的是
     会话历史，当前会话里这一轮截断点（第一条输入的位置）之后一到就记下、还没补成最终样子的各条（排着等下一轮的、还在触发判定里
     的、插进这一轮的，schema-message 的 `afterCut`）在里面，命中点前后的邻居不收它们：它们之后作为一轮的输入交给模型，模型不会在
     这一轮先看到一句之后才轮到它回的话；截断点之前的与已补成最终样子的（判完了）照常带出。插件不收录带 `arrived` 的入站，因此它们不会成为命中点。指令类消息
     （`DIRECTIVE_KINDS`，见 [schema-message](../api/schema-message.md#kind-常量)）不是任何人的发言，不作为邻居带出
   - 注入为独立 system 消息；assistant/notice/tool 消息按角色标注
     （`Assistant·你自己` 等），AI 自己的历史回复不会以他人发言形态回流；正文优先取 metadata 的
     `visibleContent`，缺省按 `content` 呈现（升级前落库的消息没有该键）
   - 每条片段带来源标签 `[平台/位置/说话人 @ 时间]`：平台取向量记下的平台；位置有群名写 `群「名」`，
     否则写说话所在类型的显示名（平台声明的 `label` 取原文，如 OneBot 的私聊、频道；平台不在或没声明显示名时写类型名），
     都没有时不写。身份已在标签里，对方发言的正文按存档记下的 `SenderLabel` 去掉归档文本的发送者前缀，没记的不去，
     正文自己以 `[..]: ` 开头的照原样
   - `recallRoles` 配置控制 AI 自身回复是否参与召回（`all` 默认 / `others-only`）；
     角色标注不随该开关关闭。存量未打 role 的旧向量按对方对待
3. **主动召回**: 注册 `memory_recall` 工具，按任意 query 检索，与被动注入共用同一检索排序
   （候选放大、所在会话、模型过滤、角色过滤、minScore、时间衰减、同用户加权）与扩窗取数；同用户加权的
   用户是调用的物理发言者（`ToolCallContext.userId`），这一轮几个人说话时没有它、不加权。`scope` 传 `session` 时只在本会话树里找，
   与跨会话召回关着时一样，传 `all` 或不传按这个会话的跨会话召回；结果里的 `scope` 是实际用的那一个。`scope` 与 `contextWindow` / `crossSession`
   参数只能比插件配置更窄，不能更宽。
   工具没有这一轮的输入，截断点取存下来的最后一条回合记录的（schema-message 的 `settledBefore`，比这一轮的早，之间到的话已在
   交给模型的上文里）：调用所在会话里它之后一到就记下、还没补成最终样子的各条与被动注入一样不作为命中点前后的邻居给。
   普通门槛只有 owner，范围内门槛 1 级，不确认；它声明 `touches: ['session:read']`，按条过滤：检索前交空列表，守卫按范围内门槛判，
   不够的照常出卡。别的会话的命中的判法见「跨会话召回」

## 跨会话召回

`crossSessionRecall` 是按会话字段（会话设置的高级区，[api-session-settings](../api/api-session-settings.md)，只有 owner 能改）：能按平台档、平台类型档、场所与本会话分别设，被动召回与 `memory_recall` 都按调用所在会话的生效值，每次检索现读。某一层填错的值按关着处理，不回落到更宽的层。它只管用不用跨会话召回；能取哪些会话，被动召回看会话管理的「自动带进来的会话」，`memory_recall` 看「能读到的会话」（[plugin-session-manager](./plugin-session-manager.md#配置)），本插件不设自己的范围。

- **开着**（默认）：命中按所在的会话取会话管理读的判定（[session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)，契约的 `accessOf`），判不出来历的去掉。被动召回是自动发生的，不带这一轮的人：只留被动的取法能取的（`passive`：同一棵会话树里的，与当前会话的「自动带进来的会话」勾了它的「平台:类型」的），与跨会话历史的被动注入同一判法；「自动带进来的会话」缺省是全部，带所有平台的群、一对一窗口（别人的私聊、owner 与她的私聊）与 owner 在 WebUI、终端上的会话（`webui:private`），QQ 群里的一轮也会召回 owner 网页对话里的记忆；只勾群的类型（如 `onebot:group`）时只带群。会话表里没有或判不出窗口的会话都不带。`memory_recall` 是有人要的：在范围内的（判定的 `inRange`）留下，范围外的只在这个人够工具的普通门槛（权限服务的 `authorize`，照算 owner 的覆盖与权限组）时留，权限服务不在时去掉。去掉的都不占 `topK` 名额。会话按会话记录判，不按向量记下的 `metadata.platform`：owner 从 WebUI 往群里插话的那一轮按群取。会话管理不在时只留本会话的命中。
- **关着**：插件按根会话判断是否属于同一棵会话树。只有本会话、父会话和它们派出的子任务在召回范围内。`memory_recall` 传 `scope: 'all'` 也不能扩大范围。会话管理不在时只召回本会话的记忆。
- 同用户加权只管排序，不放宽能取的会话：取不到的会话里本人说的照样不召回。

## 停下与崩溃之后追上

插件按会话记下收录进度，存在记忆元数据里（namespace `memory-vector-progress`，key 是会话 id，值 `{ upTo }`）：这个会话里时间戳不超过 `upTo`、该收录的消息都已落定（收录成功、按规则跳过、历史里已没有这一条，或失败并记了 warn）。首次启用的时刻记在 namespace `memory-vector`、key `progress-floor`，没有进度的会话从这个时刻起算，首次启用时不重收历史。

- 启动后，插件在后台逐个读取记过进度的会话和会话管理列出的会话。会话管理缺席时只读记过进度的会话，插件记一条 info。先有写入通知的会话当场开始读，无需等待其他会话。
- 每个会话同时只有一次顺序读取。插件从进度之后用 `getMessagesBySessionRange` 逐页读到空，游标随每条记录前进。读空页期间又有写入时，插件再读一页。进度取最早未落定时间戳减 1，没有未落定位置时取游标。进度增加时才写，同一会话同时至多写一笔。
- 带 `arrived` 的入站等待定稿。插件读到回合记录时放行截断点之前仍未定稿的入站，截断点处和之后的继续等待。已定稿但尚未收录完的消息仍挡住进度。
- 尚未读到、等定稿或仍排队的消息在收录时直接取最新正文。其他已读位置的改写或定稿只替换向量库里仍有的条目。写入落在本次读取的起点及以前，或重新写入本次运行中已读又被删除的位置时，插件按插入处理，即使没有向量也写。两种单点重做都在 `memory-vector-rewrites` 记下会话和时间戳，插入另记 `insert: true`。落定后删除记录，启动时恢复未完成的重做。
- 停用、停机或切换记忆后端时，插件释放排队任务，中止在途向量化。被作废的任务不算落定，下次按所选后端的进度继续。没有记忆后端时暂停收录。
- 回滚时，插件撤销对应位置的任务并删除向量。只清消息历史时，插件释放等定稿和排队的位置，把起点移到游标，保留已存进度。删除会话时，插件撤销该会话的收录并删除进度。
- 清空向量时，插件暂停相关会话的顺序读取，撤销排队任务，中止向量化请求，同时读取各会话的历史末尾。等已开始的向量写入完成后，插件把游标、起点和进度移到取到的位置，再删向量。清理结束后从该位置继续读，收录清理期间写入并保留在历史中的新消息。删会话引起的清理不重建进度。
- 向量存储没有 `deleteByFilter` 时，插件记一条 warn，从本次运行看到的每个会话第一条写入开始读，直接写入并记进度。此时不从已存进度补收，也不做单点重做。

## embedding 模型与存量向量

只有同一 embedding 模型算出的向量才能互相比较。embedding 提供者声明了 `modelId`（向量空间标识，第一方提供者为 `ollama:<model>` / `openai:<model>`）时：

- **写入**：新向量的 metadata 带 `modelId`，取自算这条向量的同一提供者实例。
- **检索**：被动注入与 `memory_recall` 只保留与查询向量同模型的候选，同维度换模型后其它模型的向量也不会混入排序。排除发生在取回候选之后，候选池大小不变；库里其它模型的向量占多数时，实际命中会少于 `topK`，甚至为零。
- **存量向量**：升级前写入的向量不带 `modelId`。插件首次检索时读取记忆元数据中的存量标记（namespace `memory-vector`、key `legacy-model`）：已有记录则把存量向量视为该模型生成，没有记录则记下当前模型。memory 服务不在或元数据读写出错时，本次把存量向量视为与当前模型一致（与升级前相同），下次检索时再试；读写连续出错只记一次 warn。
- **告警**：因模型不一致排除候选时，每个当前模型在一次运行中只记一次 warn，列出被排除向量的模型。要继续召回这些记忆，改回原模型或用当前模型重新 embed 这些向量；不再需要时用 `/clear all -t vector` 清空向量库，由新消息重建。

提供者未声明 `modelId` 时，写入不带该键，检索也不按模型过滤。

存量标记记的是升级后首次检索时的模型，存放在记忆元数据里。只清消息历史（如 `/clear all -t context`）不动它；全局清空向量库（`/clear all -t vector`，或不带类型的 `/clear all`）时，插件一并删除存量标记并复位缓存（清空时正在进行的标记读写先完成再删），之后的检索按当时的模型重新记下；删除失败只记一条 warn，不影响清空结果。以下两种情况存量向量会被记成当时的模型、继续混入检索，需清空向量库：升级时同时换了模型；memory 后端是元数据不持久的 plugin-memory-inmemory 而向量库持久化，换模型后一重启，标记就按新模型重记。

## 依赖

- **vectorstore**: 向量存储服务（如 plugin-vectorstore-flat 或 plugin-vectorstore-lancedb）
- **embedding**: 文本嵌入服务（如 plugin-embedding-ollama 或 plugin-embedding-openai）
- **memory**（可选）: 消息存储服务，三个用途：`getMessagesBySessionRange` 用于命中点的上下文情景扩展，缺失时退化为仅取命中本身；记忆元数据存放存量标记（见上节），缺失时存量向量按当前模型对待；记忆元数据存放收录进度与重做位置，`getMessagesBySessionRange` 读取待收录消息（见「停下与崩溃之后追上」），缺失时暂停收录。该服务在调用点惰性查询，故 memory provider 晚于本插件注册或重载后无需重启即生效。plugin-memory-inmemory 的元数据不持久，与持久化向量库（plugin-vectorstore-flat / plugin-vectorstore-lancedb）搭配时，每次重启都会按当时的模型重记存量标记
- **session-manager**（可选）: 别的会话的命中按它读的判定逐条判（经 `accessOf`），本会话树按它的会话表认，都在调用点现取；缺失时只召回本会话的命中。启动时补收也读它列出的全部会话，缺失时只补收记过进度的会话
- **platform**（可选）: 召回片段的位置写类型的显示名，取平台声明里的 `label`（原文）；缺失或没声明显示名时写类型名
- **session-settings**（必需）: 按会话读 `crossSessionRecall`（见「跨会话召回」）。不在时本插件停下：只读得到全局层会绕过某个会话关掉的跨会话召回
