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
| `search.topK` | number | `5` | 最大返回数：语义搜索返回的命中条数（每条会再带上下文窗口） |
| `search.timeWeight` | number | `0.3` | 时间权重：0=纯语义，1=纯时间近因 |
| `search.userPriorityBoost` | number | `2` | 同用户加权系数：「跨会话检索模式」选「同用户增强」时，同一用户消息的命中分数乘以该系数（&gt;1 表示优先） |
| `search.perItemMaxChars` | number | `0` | 单条截断字数：每条消息呈现给模型时的字符上限；0 = 不截断（推荐）。超出会以「…[已截断，还剩 N 个字符未展示]」明示。 |
| `search.minScore` | number | `0` | 最低相似度阈值：0~1，命中分数（时间加权前的语义分）低于该值则丢弃。0 表示不过滤 |
| `contextExpand` | object | — | 上下文情景扩展：命中后取它在原会话里前后相邻的消息，还原当时的情景。 |
| `contextExpand.window` | number | `2` | 扩展窗口：命中前后各取 N 条消息。0 = 仅命中本身，建议 2~5 |
| `contextExpand.crossSession` | boolean | `true` | 跨会话也扩展：命中消息来自其他会话时，是否对那个会话也取上下文 |
| `indexing` | object | — | 索引设置：控制后台向量索引的削峰与并发。搜索路径不受该队列影响。 |
| `indexing.concurrency` | number | `10` | 最大并发索引数：同时进行的后台向量化与写入任务数。0 或负数表示不限制；建议 2~10，过高可能压垮本地向量化服务。 |
| `indexing.maxQueueSize` | number | `500` | 最大索引队列长度：待索引消息队列上限。0 或负数表示不限制；超出后丢弃最旧待索引消息，避免内存无限增长。 |
| `recallRoles` | select | `'all'` | 召回角色范围：AI 自己过去的回复是否作为命中参与召回。「只召回对方」只让对方的消息作为命中，命中前后扩展出的消息不过滤；不论哪档，召回的 AI 回复都标明是 AI 自己说的。 |
| `crossSessionMode` | select | `'all'` | 跨会话检索模式：控制向量记忆的跨会话可见范围 |

`contextExpand.window` 必须是非负整数（schema 的 `min: 0`、`integer: true`）；显式给出无效类型、负数或小数时插件激活失败，报「配置项 contextExpand.window 小于下限 0」或「期望整数」，WebUI 保存时就拦下，不会带默认扩展窗口继续检索。扩展带出的相邻消息含 user、assistant、notice 与 tool 各种角色（细节见「工作原理」）。

`recallRoles: others-only` 不过滤命中点前后扩展出的邻居，是为了保留情景完整；角色标注不随这个开关关闭，是为了防止自我强化。

## 工作原理

1. **消息入库**: 监听 `inbound:message:archived`（入站 user 消息）与 `assistant:message:archived`
   （AI 自身落库回复，含她发出的附件的记录）两个事件，metadata 带 `role`。入站侧 embed 归档文本（message-archive
   已烘入引用与附件描述，发送者前缀按 api-message-archive 的 `speakerOf`；群里一到就记的那一条在它补成最终的样子时才有这个事件，
   每条只收录一次、收的是最终的样子），说话人、平台与群取存档记在元数据里的；assistant 侧 embed 可见正文
   （落库内容是结构化输出信封时取 metadata 的 `visibleContent`，缺省为 `content`），在取得自身身份时
   embed 前经 `prefixSender` 加自身发送者前缀；
   带 `source` 的内部注入不入库（宿主通知、定时任务、编排、子任务派发、好友与入群申请等平台事件合成的通知，
   与用户档案同一判据：不是谁在跟她说话）；插件发出的媒体记成通知（role `notice`），不进向量库。入站条目的被 @ 的人
   取存档记下的 `Mentions`（只算发言人自己写的），另记存档的 `SenderLabel`（存档记了才记，消息表老化后渲染时作后备）
   - 已落库的消息被改写（`memory:messages-rewritten`，如她发出的网址图片补上了识图描述）：排进同一个索引队列，
     同一条（会话与时间戳）的收录或前一次改写还在做时先等它落定，同一条的几次改写按到达的先后落定。只管她与对方的发言：先按改写后的正文算出条目（assistant 按她的
     发言，user 按存档消息的元数据，与入站收录同一份事实），算成了才按会话与时间戳删掉旧条目、写进新的；删不到的
     （原来就没收录）不收录；向量化失败时旧条目留着，记一条 warn。向量存储没有 `deleteByFilter` 时记一条 warn、
     不重收录，免得同一条留两份。条目按会话与时间戳认：同一会话里经存档写下的各条时间戳各不相同（存档每个会话一个时钟，各写入口共用），
     换掉或回滚删掉一条不会连带别的条目
   - 停用、停机时，开始关之后不再收新的消息（收录的事件监听已撤回），排着的放掉、在途的向量化收到中止信号，清理不等整队就返回；
     放掉的与中止的在下一次启动时补收（见下节）
2. **语义检索**: 经 `agent:prompt` 贡献点（turn-context 锚位），组装请求时：
   - 检索词取这一轮各条输入归档的正文（与入库时同一份正文，带发送者前缀与附件描述）按先后相接，embed 为查询向量；
     相接之后超过 4000 字时从最早的一条丢起；这一轮的输入都没有归档（没装存档插件、空闲开话题）时不检索
   - 从 vectorstore 检索 topK×4 候选（`recallRoles: others-only` 时 ×8，补偿角色过滤损耗），按 embedding 模型（见下节）、minScore 与跨会话模式过滤后时间衰减加权重排；
     可见范围是本会话时，检索带上 `filter: { sessionId: 当前会话 }`，由存储只在本会话的向量里找，别的会话的向量再多也不占候选；
     按平台可见时（判断见下文「可见范围为同平台时」一段，不是单个字段相等，交不给存储）仍是先取全库最近的这些候选再筛，别的平台的向量占多数时
     召回会少于 topK，甚至为零；
     `crossSessionMode: user` 时，这一轮各条输入的发言者本人发言或被 @ 的命中再乘 `search.userPriorityBoost`
   - 当 `contextExpand.window > 0` 且 memory 服务支持 `getMessagesBySessionRange` 时，命中点经范围查询
     扩出前后各 N 条邻居还原情景（`contextExpand.crossSession` 关闭时不扩展其他会话的命中）；事件标记（`CONTROL_KINDS`，
     如压缩分隔线、指令的回复）不在范围查询里，role 为 system 的记录（投递回报、停下标记，只写给所在会话下一轮的模型）
     取回后跳过，两者都不带出，也不占 N 条的名额；
     否则只注入命中本身。这一次请求里已有的消息（上文各条、这一轮各条输入，按会话与记下的时间戳认，不按正文）不收；扩窗读的是
     会话历史，当前会话里这一轮截断点（第一条输入的位置）之后一到就记下、还没补成最终样子的各条（排着等下一轮的、还在触发判定里
     的、插进这一轮的，schema-message 的 `afterCut`）在里面，命中点前后的邻居不收它们：它们之后作为一轮的输入交给模型，模型不会在
     这一轮先看到一句之后才轮到它回的话；截断点之前的与已补成最终样子的（判完了）照常带出。命中出自向量，存档把它们记成最终的样子时才收录，不会是命中。指令类消息
     （`DIRECTIVE_KINDS`，见 [schema-message](../api/schema-message.md#kind-常量)）不是任何人的发言，不作为邻居带出
   - 注入为独立 system 消息；assistant/notice/tool 消息按角色标注
     （`Assistant·你自己` 等），AI 自己的历史回复不会以他人发言形态回流；正文优先取 metadata 的
     `visibleContent`，缺省按 `content` 呈现（升级前落库的消息没有该键）
   - 每条片段带来源标签 `[平台/位置/说话人 @ 时间]`：平台取向量记下的平台（终端会话也写）；位置有群名写 `群「名」`，
     否则写说话所在类型的显示名（平台声明的 `label` 取原文，如 OneBot 的私聊、频道；平台不在或没声明显示名时写类型名），
     都没有时不写。身份已在标签里，对方发言的正文按存档记下的 `SenderLabel` 去掉归档文本的发送者前缀，没记的不去，
     正文自己以 `[..]: ` 开头的照原样
   - `recallRoles` 配置控制 AI 自身回复是否参与召回（`all` 默认 / `others-only`）；
     角色标注不随该开关关闭。存量未打 role 的旧向量按对方对待
3. **主动召回**: 注册 `memory_recall` 工具，按任意 query 检索，与被动注入共用同一检索排序
   （候选放大、模型过滤、角色过滤、minScore、可见范围、时间衰减、`user` 模式的同用户加权）与扩窗取数；同用户加权的
   用户是调用的物理发言者（`ToolCallContext.userId`），这一轮几个人说话时没有它、不加权；`scope` 与 `contextWindow` / `crossSession` 参数只能比插件配置更窄，不能更宽。
   工具没有这一轮的输入，截断点取存下来的最后一条回合记录的（schema-message 的 `settledBefore`，比这一轮的早，之间到的话已在
   交给模型的上文里）：调用所在会话里它之后一到就记下、还没补成最终样子的各条与被动注入一样不作为命中点前后的邻居给。
   普通门槛只有 owner，范围内门槛 1 级，不确认；它声明 `scoped`，按条过滤：检索前交空列表，守卫按范围内门槛判，
   不够的照常出卡。排好序的命中按所在的会话取会话管理的判定（`takeFrom`），判不出来历的去掉；对这一轮的授权身份在范围内的
   （api-authority 的 `takeInScope`）留下，范围外的只在这个人够工具的普通门槛（权限服务的 `authorize`）时留，权限服务不在时
   去掉；去掉的不占 `topK` 名额。会话管理不在时只留本会话的命中

可见范围为同平台时（这个会话的 `crossSessionMode` 为 `platform`，或 `memory_recall` 传 `scope: 'platform'`），被动注入与 `memory_recall` 按同一个当前平台取：IM 房间（群与私聊，含其子任务）取会话管理记下的出生平台（`originPlatform`，子会话取根会话的；见 [api-session-manager](../api/api-session-manager.md)），不论这一轮从哪个入口驱动，owner 从 WebUI 往群里插话时不会召回 owner 自己 WebUI 会话的记忆；没有出生平台的会话（WebUI、CLI 等）取入口平台。向量入库时记下的平台（`metadata.platform`）是那一轮的入口平台，user 与 assistant 两侧同一口径：owner 从 WebUI 往房间里插的话和那一轮的回复记为 `webui`。候选向量记下的平台等于当前平台，或它所在会话记下的出生平台等于当前平台，即算同平台；平台都不从会话 ID 推。

## 停下与崩溃之后追上

插件按会话记下收录进度，存在记忆元数据里（namespace `memory-vector-progress`，key 是会话 id，值 `{ upTo }`）：这个会话里时间戳不超过 `upTo`、该收录的消息都已落定（收录成功、按规则跳过，或失败并记了 warn）。被停下放掉的、被中止的不算落定。首次启用的时刻记在 namespace `memory-vector`、key `progress-floor`，没有进度的会话从这个时刻起算，首次启用时不重收历史。

- **记进度**：存档每写下一条（`message-archive:written`），该收录的记进未完成集合，落定才拿掉；进度取未完成里最早的那条之前，没有未完成的取见过的最后一条。进度往前了才写，同一会话同时至多一笔在写。开始关之后不再写。该不该收录与实时收录是同一个判断（见「工作原理」第 1 条）。
- **补收**：每次启动后在后台逐个会话读进度之后的存量（`getMessagesBySessionRange`），该收录的等收录队列空着时放进去，不经「队满丢最旧」；补收的条目先按会话与时间戳删掉旧条目再写，重扫到已收录过的不留两份，补收处理过的消息随后到的收录事件跳过。会话管理在时读进度记过的会话与会话管理列出的全部会话，不在时只读记过进度的会话（向量记忆停着时才出现的新会话不补收，启动时记一条 info）。存量读完之前这个会话的进度不往前写。启动后先来了新消息的会话当场读它的存量。还没补完的「一到就记下」的那条不在补收里，它补完时照常收录。
- **不补收的情形**：记忆后端没有 `getMessagesBySessionRange`，或向量存储没有 `deleteByFilter` 时，启动时记一条 warn、不补收，实时收录照常，进度照记；停下或崩溃时排着的消息不进向量库。没有 memory 服务时不记进度、不补收；memory 晚到的，它上线时开始。
- **不补的**：队列满了丢掉的最旧消息、向量化失败的消息算落定，下次启动不重试。
- **清理不动进度**：`/clear` 的各种类型（会话级与全局）都不删收录进度与首次启用的时刻。进度记的是哪些消息已经交给过收录，清掉的向量不会在下次启动时补收回来。

## 按会话设检索范围

`crossSessionMode` 可按会话设（[api-session-settings](../api/api-session-settings.md)，只有 owner 能改）：能按平台档、平台类型档、群与单个会话分别设，被动召回与 `memory_recall` 都按调用所在会话的生效值，每次检索现读。它是这个会话的上限：`memory_recall` 的 `scope` 参数只能比它窄，传 `all` 也放不宽。某一层填错的值按最窄（不互通）处理，不回落到更宽的层。「同用户增强」只在这个会话的生效值就是 `user` 时加权：某个群收窄成 `platform` 时它在这个群里没有同用户加权。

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
- **memory**（可选）: 消息存储服务，三个用途：提供 `getMessagesBySessionRange` 时用于命中点的上下文情景扩展，缺失或不支持时退化为仅取命中本身；记忆元数据存放存量标记（见上节），缺失时存量向量按当前模型对待；记忆元数据存放收录进度，`getMessagesBySessionRange` 读补收的存量（见「停下与崩溃之后追上」），缺失时不记进度、不补收。该服务在调用点惰性查询、能力也在调用点判定，故 memory provider 晚于本插件注册或重载后无需重启即生效。plugin-memory-inmemory 的元数据不持久，与持久化向量库（plugin-vectorstore-flat / plugin-vectorstore-lancedb）搭配时，每次重启都会按当时的模型重记存量标记
- **session-manager**（可选）: 读会话记下的出生平台，在调用点现取；缺失时当前平台取入口平台，同平台过滤只认向量记下的入口平台。启动时补收也读它列出的全部会话，缺失时只补收记过进度的会话
- **platform**（可选）: 召回片段的位置写类型的显示名，取平台声明里的 `label`（原文）；缺失或没声明显示名时写类型名
- **session-settings**（必需）: 按会话读 `crossSessionMode`（见「按会话设检索范围」）。不在时本插件停下：按全局的范围检索会绕过某个会话设的只检索本会话
