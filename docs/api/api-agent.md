# api-agent — Agent 编排服务契约

**包名**：`@aalis/api-agent`  
**源码**：`packages/api-agent/src/index.ts`  
**实现**：`@aalis/plugin-agent`

## 概述

定义对话编排服务 `AgentService`、描述符 `agent`，以及一组 `agent:*` 钩子与 `agent:prompt` 贡献点。Agent 负责接收用户消息后完成「组装系统提示 → 加载历史 → 调用 LLM → 执行工具循环 → 发出回复」的完整流程。

## 服务接口

```ts
interface AgentService {
  handleMessage(message: IncomingMessage): Promise<'returned' | undefined>;
  arrive(message: IncomingMessage): Promise<void>;
  abort(
    sessionId: string,
    options?: { turnId?: string; queued?: boolean; reason?: string; by?: { platform: string; userId: string } },
  ): boolean;
  clearing(sessionIds: readonly string[] | undefined, clear: () => Promise<unknown>, reason?: string): Promise<void>;
  idle(sessionId: string): Promise<void>;
  assignModel(sessionId: string, model: ModelRef): Promise<void>;
  followUp(sessionId: string, ask: FollowUpAsk): Promise<FollowUpReply>;
}

interface FollowUpAsk {
  compose(context: { history: readonly Message[]; model: LLMModel; room: number; density: number }): {
    prompt: string;
    maxTokens: number;
  };
  purpose: string;               // 用途，记账用（如「摘要」）
  signal?: AbortSignal;
  think?: string;                // 思考档：缺省用模型的后台调用档位
}

interface FollowUpReply {
  content: string;
  finishReason?: ChatResponse['finishReason'];
}
```

对话调用经业务句柄 `agent.use` 转发给选中的那一家（`agent.use.handleMessage(...)`）。Gateway 在 `inbound:dispatch` 相位调 `handleMessage`，业务层很少直接取。`handleMessage` 交一条入站消息，返回时这条输入已落定：它所在的一轮结束，或它被放掉（`abort` 连同排队项、停机、会话删除），或它被丢掉（`agent:input:before` 的中间件不调 `next`）。实现者自己停下（停机、重载、停用）时还没进一轮的返回 `'returned'`，人说的话与宿主注入（带 `source`）都是，由网关等 agent 回来再交同一条；返回之前照到的样子记进聊天记录（消息存档的 `recordArrival`；记过、还在的不另记），记失败的照样返回它，再交时补那一条，没有再交的（停机）留在历史里。清消息历史（`clearing`）时已在通道里、还没进一轮的宿主注入同样返回 `'returned'`、不记：清成了的网关放掉，没清成的再交；人说的话这时照旧，清成了的不归档，没清成的归档、不开轮。等按住的会话放开时连排着的一起叫停了（`abort` 的 `queued`）的，放开之后都返回 `'returned'`、不记：由网关放掉、记进历史，网关那里没叫停的再交。其余情形返回 `undefined`。新消息怎么进在跑的一轮由实现定：第一方实现默认不打断它，叠进由真人消息开的那一轮或排在它之后，带来源的注入各自成一轮，会话可以改成结束后再进或打断，规则见 [plugin-agent](../plugins/plugin-agent.md) 的「新消息怎么处理」。

`arrive` 是一条入站消息到了：网关过了 `inbound:command`、判定要不要回之前交来，等它返回再往下走（[api-gateway](./api-gateway.md)）。实现者必须提供它。群里（有聊天窗口的会话）不带来源的话在这里经 message-archive 的 `recordArrival` 记进聊天记录，记下的时间戳写在消息的 `recordedAt` 上，聊天记录因此按到的先后排；之后这条输入在哪一步落定（进了一轮、被放掉、在相位里被吞掉）都只把那一条补成最终的样子（`archiveIncoming` 拿到的带着这个 `recordedAt`：同一条消息，或中间件换成的拷贝），不另记（那一条已被删掉的，如清了消息历史，进了一轮时在它到的位置另记，没进一轮的不写回来）。下文说的「归档」对这些输入就是补那一条；不归档的（被 `agent:input:before` 丢掉、所在的一轮被拦下）与没进通道就到此为止的（在相位里出错、挡下而没归档、按代号放掉、交不进来）那一条照到的时候的样子留在聊天记录里，清消息历史与删会话照常清掉它。IM 房间以外的会话里的话与带来源的注入不在这里记，照旧在进了一轮或被放掉时记。会话被按住（清消息历史、删会话）期间到的等放开再记，放开时会话已换了一代（删除开始了）的、等着的时候又清成了一次的不记。参考实现把到达序号记在消息上，展开拷贝会保留这个序号。之后交进通道时，在跑的一轮开出之前就到了的（在网关里排在同一个会话前一条后面等过的）不算这一轮开出之后才到的话，会话的「新消息进来的方式」设成结束后追加或打断时照处理时追加走。

`handleMessage` 按调用的先后交进自己的通道：交进通道之前只在会话被按住（清消息历史、删会话）时让出，按住期间到的放开之后按调用的先后交进；网关据此调了就让同一会话后到的往下交（[api-gateway](./api-gateway.md)）。等着的时候又清了一次消息历史、清成了的（会话记录上的 `historyClearedAt` 变了，如前一次没清成、放掉的一句还在逐条处理时再清），同样放掉、不归档；来时正在清的是清空期间到的，照常处理。交进通道时在消息上标交接完的时刻（schema-message 的 `handedOver`），按住期间等在入口的放开、进了通道才标：清消息历史时放掉的是已在通道里的，存了附件的写入方据此清理时只删已交接完的附件。

`assignModel` 把一个会话本会话层的对话模型设成 `model`（写进会话设置）：子代理插件给子会话指定模型时，在建好之后、发首条消息之前调；会话设置不在或写入被拒时抛错。实现者必须提供它。

`followUp` 接着这个会话的上下文问一句：用这个会话最近一次发给模型的请求（模型、消息、工具定义原样，工具结果的图片除外）接上那次的回复，末尾接一条用户消息，带着工具定义、这一次不许调用（api-llm 的 `toolChoice: 'none'`），返回模型的回复。最近一次请求用不上时（还没发过、重启过、之后会话的历史结构变了、会话的模型换了）按下一轮的组法现组一份（同 `token:request` 的快照），这时只有开头能命中缓存。末尾那条用户消息由 `compose` 按这次请求写出：`history` 是这次请求里出自会话存档的消息（带时间戳，含那次的回复，按出现次序），`model` 是这次用的模型，`room` 是末尾这条消息与输出上限合计至多能占的 token（模型窗口减去这次请求其余部分：消息与工具定义），`density` 是没量过的内容每个估算的 token 按几个算（1 到 1.5），末尾这条按 `estimateTextTokens` 乘它算；`compose` 交回的 `maxTokens` 超过输出上限的上限（模型的 `maxOutputTokens`，没有时 4096，不超过窗口的四分之一）、或 `compose` 抛错时，`followUp` 拒绝、不调模型。不发 `token:usage`。回复含工具调用或结束原因为 `tool_calls` 时 `followUp` 以错误拒绝，不把调用前言当回答交回。模型失败时以它的错误拒绝，在输出上限处停下照实交回 `finishReason`，由调用方判。参考实现交给 `compose` 的宿主通知只有归档正文，不含临时附加段。追问复用上一次请求时，模型会再次收到其中的临时附加段。组装期间会话上下文失效或代理停用时，参考实现以 `AbortError` 拒绝，不调模型。摘要插件的「用会话的模型压缩」经它压缩（[plugin-memory-summary](../plugins/plugin-memory-summary.md#用会话的模型压缩)）。实现者必须提供它。

会话删除时实现者停掉这个会话在跑的一轮、放掉排着的输入并等它收尾：经贡献点 `session:holdings` 登记一份（见 [api-session-manager](./api-session-manager.md) 的「会话名下的事」），会话管理在发 `session:deleted`、清数据之前调它的 `stop`，不停的话删掉的会话里这一轮照样执行完毕、落库。还没交给通道的按代号分：`handleMessage` 入口记下这个会话的代号（[api-session-manager](./api-session-manager.md) 的 `generationOf`），交给通道之前（按住期间等着的放开之后）判之后删没删过（`deletedSince`），删过的是删除开始之前已收录的旧一代，放掉、不归档。

`abort` 停下这个会话在跑的一轮，实现者必须提供它（停止键、`/stop`、禁言、后台页的「全部停止」都经它）。`turnId` 给了而对不上（那一轮已经结束或换成了新一轮）时什么也不停；`queued` 为真时连同排队与待插入、还没进一轮的输入一起放掉：它们不开轮，在这个会话在跑的一轮收尾时归档（不带回合 id，归档完这一轮才落定），否则照常开下一轮；还没交给它的（在判定的、等它回来的）不归它管，由网关的 `abort` 放掉（[api-gateway](./api-gateway.md#服务接口)），等按住的会话放开、还没进自己通道的交回给网关，连排着的一起叫停的一方两样都调；`reason` 只写进回合结束那一行日志，不进界面与回合结局；`by` 是停下这一轮的那一个人（平台与账号），不给即没有具体的人（停机、清历史、删会话、禁言，或发出的不是恰好一个人等）。返回值是有没有停下在跑的一轮，默认实现从终态开始提交时就返回 `false`。从发出流结束标记到写入和外发完成之间仍要等回合收尾。

`clearing` 由清消息历史的一方调（第一方是 plugin-commands 的 `/clear` 与会话管理删会话），实现者必须提供它。`sessionIds` 不给即全部会话，`clear` 是整条清理：`memory:clear` 链连同默认动作，会话管理删会话时交来的先删各级子会话、叫停会话名下的事、发 `session:deleted`，再跑这条链。先停下这些会话在跑的一轮、放掉排着与待插入的输入，等在跑的一轮落定、`arrive` 正在写的写完再跑 `clear`；从停下到 `clear` 结束按住这些会话，这期间到的输入等它结束再记、再处理（不开轮，不会回了话又被清掉）。放掉的宿主注入由 `handleMessage` 交回 `'returned'`；人说的话清成了不归档，没清成的（会话记录上的 `historyClearedAt` 没变）照 `abort` 放掉的归档、不开轮，归档完才放开那个会话。停下与按住都在各家清理之外，不看它们的中间件在清理链上的位置。实现者自己登记的 `session:holdings` 的 `stop` 与 `session:deleted` 监听在这次按住之内被调用，不能等按住放开，否则删会话一直阻塞。实现者自己停下途中调不到它：各会话还要写进历史的收尾经会话管理的 `betweenClears`（[api-session-manager](./api-session-manager.md)），之后的清空等它写完再清。`reason` 同 `abort` 的，只写进回合结束那一行日志。

`idle` 在这个会话某一刻空闲时落定：调用之前交来的输入都落定了，没有在跑的一轮、排着与待插入的，也没有按住期间交来、还没交进通道的（叫停放掉的不算）。实现者必须提供它。网关让排队的指令等它（[api-gateway](./api-gateway.md#指令相位)），调用之前交来的都处理完才执行。

事件 `agent:queue`（`{ sessionId, waiting }`）是这个会话排着与待插入的输入里逐条处理完的，按入队先后。一条列进去之后一直列到它进了一轮之后归档完、被放掉或被丢掉：从排着或待插入进了一轮的照样列着，归档完才移走。群里一到就记过的输入列着的同时已在聊天记录里，归档完是补完那一条。列表变了时发。

## 回合 id

实现者在一轮开始时生成回合 id（`turnId`），这一轮的 `agent:turn:before`、`agent:turn:after`、输入的归档（见下一节）、流式片段（`outbound:stream`）、工具调用（`ToolCallContext` 与 `tool:execute`）、用量（`token:usage`）与这一轮发出的消息（回复与 `[错误]` 等提示的 `OutgoingMessage.turnId`）都带同一个 `turnId`。每次工具调用另有 `callId`，见 [api-tools](./api-tools.md#toolcallcontext)。回应 `token:request` 的用量快照不在任何回合里，不带 `turnId`。

## 落库与外发的约定

会话服务回看历史、在实时推送里标出「未发出」都依据下面几条，别的 agent 实现照此做，历史才与实时推送、与群里看到的一致：

- **元数据的键**：落库的工具调用组（带 `toolCalls` 的 assistant 与 tool 结果）与最终回复在元数据里记下这一轮的回合 id；每次工具调用（含没有执行就失败的）在 tool 结果的元数据与时间线的 `tool_call` 段记下这次调用的 `callId`；最终回复另记这一轮的模型与 token、这一轮的平台与她在那里的身份、这一轮的群与会话类型，回复是结构化输出的信封时另记解码后的可见正文。键一律用 schema-message 登记的 `WellKnownMetadataKeys`，各键见 [schema-message 的「存档元数据的键」](./schema-message.md#存档元数据的键)表里写方为 agent 的各项。`agent:tool:after` 里别的插件写进 `metadata` 的键随 tool 结果原样落库。
- **房间里一轮只把最后一条回复交给平台**：房间（会话种类为 `room` 的 IM 群与私聊）里，一轮里工具调用之前说的话、没过定稿校验的几版都不发出（不经 `outbound:message`），只有最后一条回复发出。没过校验的那一版之后在时间线里记一段 `rejected`（带原因），并推一片带 `rejected` 的流式消息。只转述宿主通知（`hostNotice.reportOnly: true`）时，代理不为不合格的那一版记 `rejected`，也不推送该版的流式消息。会话服务回看历史时据此把那几段标「未发出」；实时推送按平台的送达结果标，不受影响。
- **输入在进入一轮时归档**：开轮的输入在 `agent:turn:before` 的默认动作里逐条处理完之后、插进来的在插入时经 message-archive 归档，`archiveIncoming` 带这一轮的回合 id 与进入方式（开轮的为 `opened`，插进来的为 `joined`），存档给没一到就记过的记成登记的键 `TurnId`、`TurnEntry`，一到就记过的（群里不带来源的话，见 `arrive`）只补那一条、不记回合；排着、还没进一轮的不在历史里（一到就记过的除外），被放掉的归档时不带回合 id。归档交回的那一条记在 `TurnInput.archived` 上：连对话回滚按这一轮各条输入记在会话历史里的时间戳（schema-message 的 `recordedStamps`：`archived` 的，与一到就记下的那一条的 `recordedAt`，补成最终的样子时写失败的照样认得）与元数据的回合 id 认这一轮的消息；两样都没有的输入没记进聊天记录，没有要删的。
- **每一轮写一条回合记录**：在 `agent:turn:after` 之前，把这一轮的结局、来源与截断点（schema-message 的 `TurnRecord`，登记的键 `TurnRecord`；agent 在开轮时取第一条输入的 `placeOf` 与同一会话此前截断点中较晚的一个作为 `from`，重载后从存档读不出此前的时只取前者）记在最后落库的那条回复的元数据上；没有落库回复的一轮（静默、被停下、被打断、出错）另落一条带回合 id、它与这一轮时间线（`segments`，有才带）的事件标记（`role: 'system'`、`kind: 'event-marker'`、正文为空）。同一条上另记这一轮的模型与 token（登记的键 `ModelInfo`），收尾时还有一次模型请求没做完的，记录里写 `unfinishedRequest`。在 `agent:turn:before` 被拦下的一轮不写。会话服务按进入方式与回合记录还原时间线，会话摘要的压缩按最后一条回合记录的截断点定切分点；不写的话，历史里少这一轮的结局（「没有回复」「已停止」「被打断」等）、来源与用量，压缩压不过这一轮之后一到就记下的话。读会话历史当这一轮的上文时跳过截断点之后一到就记下、还没补成最终样子的各条（schema-message 的 `afterCut`：还在判定、排着或插进这一轮的话，插进来的作为输入交给模型）；那时已判完、补成了最终样子的照常在上文里。被停下或被打断的一轮在历史里已有这一轮的输入或工具调用组时，参考实现在回合记录之前另落一条停下标记（`role: 'system'`、`kind: 'turn-stopped'`，正文写给下一轮的模型：被停下的有 `abort` 交来的 `by` 时写是谁，被打断的写原因），会话服务不画它；别的实现不写时，下一轮的模型只看得到一串没有回复的输入。

## 用量（token:usage）

`token:usage`（`TokenUsageEvent`）是一次模型调用的输入用量。实现者在每次调用模型之后发一次：首次调用、工具循环里的每次调用、格式重试的每次调用，调用抛错的那次不发。回应 `token:request` 时按会话现组一份消息列表发快照，不调用模型，快照不带 `turnId`；按用量触发动作的消费方（如摘要插件的自动压缩）据此排除快照。

- `used` 与 `usageRatio`：`used` 取模型服务返回的这次调用的输入 token（`ChatResponse.usage.promptTokens`），没有返回、为 0 或小得明显不实时（以及快照）是按发出的消息与工具定义算出的估计；`usageRatio` 是 `used / contextWindow`。
- `tokenBudget`：裁剪预算，照模型的 `contextLength` 算的整份，摘要插件的压缩线据它算。裁短了重发才收下的也报整份的，裁没裁过看 `trimmed`。
- `trimmed`：这次调用经过了硬裁剪，即组装后的整份放不进 `tokenBudget`（不一定真裁掉了内容），或模型没有收下、裁短了重发。
- `untrimmedHistory`：没经过硬裁剪的消息列表里，历史与工具结果占的 token，与 `used` 同一口径：模型服务实报的输入与估算差几倍，它照样折算。裁掉的部分仍在会话历史里，全量压缩能把它们一并压掉，摘要插件以它为可压缩部分。
- `reply`：这次的回复（连同思考与工具调用）占的 token，按 `used` 对估算的比例折算，每个估算的 token 至多算 1.5（再高的多半是服务端给每次请求加的固定开销，不随回复长）；快照里是 0。摘要插件把它算进下一轮的输入。
- `historyMessages`：会话历史的条数，即这一轮开头会话的活跃历史条数（含这一轮开轮的输入，也含条数线之外、没发给模型的部分），加本回合到这次调用为止追加的工具调用与结果（插进来的输入、随它们带上的夹在中间的话与它们一样按追加计，这一轮开头已在历史里的不重复计：群里一到就记的话读上文时可能已经记下）。只数对话消息，事件标记（schema-message 的 `CONTROL_KINDS`）不算，与 api-memory 的 `countHistory` 同一口径。与硬裁剪无关；快照只有活跃历史条数。
- `historyLimit`：这一轮的历史条数上限（会话设置「历史条数上限」，0 为不按条数），由 agent 填：摘要插件按它判定按条数压缩，第三方 agent 不填时摘要的条数线静默失效。

`breakdown` 与 `parts` 是同一份输入按来源的拆分：各项按估算分，再折算到 `used`，合起来与 `used` 只差取整。`breakdown` 是按固定桶的数，供 AI 自检（plugin-prompt-budget）判断，这些桶是 `TokenUsageBreakdown` 的契约字段；`parts` 是同一份数按显示的次序排好、带显示名的拆分表，不含为回复预留的 `maxTokens`，供界面照画：

```ts
interface TokenUsagePart {
  label: string | TextRef;              // 显示名
  tokens: number;
  injectors?: Record<string, number>;   // 键取原始注入者标签，提示贡献块用全局键「插件实例 id/局部 id」，内置块可用 persona-volatile 等标签
}
```

会话服务把 `parts` 原样放进会话协议的 `usage` 条目，界面按条目画行、不认分项的键。别的实现照样给出自己的分项与显示名。

## 会话设置项

模型、深度思考、最大工具迭代、历史条数上限与新消息进来的方式是 [plugin-agent](../plugins/plugin-agent.md#会话设置项) 的可按会话覆盖的配置字段，不在本契约里；别的插件要给一个会话指定模型调 `assignModel`。

## 钩子（HookContextMap）

| 钩子 | 时机 | payload |
|---|---|---|
| `agent:input:before` | 每条输入至多一次（逐条处理；还没开始处理就被拦下的一轮、或被清消息历史与删会话作废的不再处理），在它交给实现者的通道之后：会话空闲时开轮的那一条在 `agent:turn:before` 的默认动作里跑，是这一轮的第一步；待插入与排队的交给通道时就跑，处理完才进一轮（由排着的输入开的一轮，第一步等这一批处理完）。`next` 之前可以改写这条（如把图片识别为文字、解析文件内容：plugin-media 与 plugin-file-reader 挂在这里），换成别的对象时用它的展开拷贝（消息上的普通属性，如一到就记下的 `recordedAt`、交接完的 `handedOver`，哪种拷贝都带着；媒体服务记在消息对象上的这一次识别只有展开拷贝带着，结构化克隆、JSON 拷贝算另一条消息，再识别一遍，见 [media](../services/media.md) 的 `processMessage`；之后这条按交回的那个对象认：进一轮、插入、归档），不调 `next` 即丢掉它：从所在的一轮、待插入或排队里撤出，不归档（一到就记过的那一条照到的时候的样子留着）。默认动作只把这条记成处理完，`next` 放行即返回。`signal` 是 agent 这次激活的中止信号：agent 停用、重启、停机时断开，中间件替这条做的识别、下载、解析随之停下，不再等的照常放行、这条照常往下交；这一轮被停下时不断开，处理照样做完 | `{ message, signal }` |
| `agent:turn:before` | 一轮开出时。默认动作是这一轮的全部：先等开轮这一批逐条处理完，再按先后归档、跑这一轮。会话空闲时开的一轮，开轮那一条到这一步才开始处理：中间件放行之前看到的是还没处理的那一条，不调 `next` 即不处理它；由排着的输入开的一轮，这一批交给通道时就已开始处理，中间件可能看到已经处理完的，不调 `next` 也不撤回已经做的处理。放行之前各项都还没归档（没有 `archived`），读历史读不到它们，一到就记过的除外（那一条已在历史里，到这一轮归档时才补成最终的样子）。开轮这一批都被丢掉时这一轮不调模型、不归档，同被拦下。不调 `next` 即这一轮不跑：输入不归档、不发 `agent:turn:after`，实现者照发流结束标记 | `{ turnId, sessionId, inputs }`；`inputs` 是这一轮的输入（`TurnInput[]`，见下文），同一轮的输入会话与来源相同；它是活的：开轮这一批处理完时各项换成处理后的那一条、被丢掉的撤出，插进来的输入在送进模型之前追加到末尾 |
| `agent:llm:before` | 调用 LLM 之前（含工具返回后的请求，格式重试除外） | `{ messages, tools, acceptsImages, sessionId, source?, ... }`；`acceptsImages` 是这一轮的主模型能不能亲眼看图，与工具上下文的 `acceptsImages` 同一个值（媒体按它与看图方式决定当轮附件交原图还是交描述）。第一方 agent 按模型服务给这个模型登记的能力填：端点报告了视觉能力，或在模型服务的「单模型能力覆盖」（`modelCapabilities`）里写了 `vision`；第三方 agent 要按同一事实填。`source` 与本回合 `IncomingMessage.source` 相同，真人消息缺省；`signal` 是这一轮的中止信号，钩子里替这一轮做的下载、抽帧等交给它，这一轮被停下时随之停下、抛中止原因（回应 `token:request` 的估算不在回合里，不带） |
| `agent:llm:after` | LLM 返回之后（格式重试除外） | `{ response, messages }` |
| `agent:tool:before` | 工具调用之前 | `{ name, args, toolCallContext }` |
| `agent:tool:after` | 工具调用之后；`result` 可以改写，写进 `metadata` 的键随这次工具结果落库（tool 消息的元数据，`turnId`、`callId` 由 agent 写），供回看历史的一方还原调用的结局 | `{ name, result, toolCallContext, metadata }` |
| `agent:reply:before` | 发出回复之前 | `{ content, archiveContent?, visibleContent?, sessionId, ... }`。回复经结构化输出时 `content` 是整串信封，默认动作用人设服务给的函数解开它：`next` 之前看到信封，之后看到解开的结果 |
| `agent:turn:after` | 一轮处理完成（这一轮在 `agent:turn:before` 被拦下时不触发） | `{ inputs, reply, outcome, error?, sessionId, turnId }`；`inputs` 与 `agent:turn:before` 的同一份，`error` 是 `string \| TextRef` |

格式重试是代理内部的一次纠正。请求带着上一次请求的工具定义、这一次不许调用（api-llm 的 `toolChoice: 'none'`），代理直接把结果交给 `agent:reply:before` 校验。

一轮的输入是 `TurnInput`：

```ts
interface TurnInput {
  readonly message: IncomingMessage;  // 入站消息；开轮这一批逐条处理完时换成处理后的那一条
  archived?: Message;                 // 归档进会话历史的那一条（一到就记过的是补过的那一条，时间戳是到的时刻），归档之后才有；没有归档的（空闲开话题的提示、归档失败）一直没有
}
```

这些键经 declaration merging 注入 `@aalis/api-hooks` 的 `HookContextMap`。钩子用 `hooks.use.middleware` 注册，`hooks` 描述符来自 `@aalis/api-hooks`（见 [api-hooks](./api-hooks.md)）。要让 TS 看到这些键，需把 `@aalis/api-agent` 加进依赖（值导入或 side-effect import）。

提示词注入不在这条链上：摘要、语义记忆、档案、技能等走 `agent:prompt` 贡献点（`contributions.use.contribute('agent:prompt', spec)`，契约见 [api-contributions](./api-contributions.md)），由 plugin-agent 的组装器在 `agent:llm:before` **之前**统一物化；只有一轮中间才有、又不能插进已经发过的消息里的内容在 `agent:llm:before` 里追加到末尾（写法见 [api-packages](../design/api-packages.md#使用钩子需要-side-effect-增强)）。贡献的 `build(view)` 拿到的视图（`PromptContributionView`）有会话 id、平台、这一轮的输入 `inputs`（与 `agent:turn:before` 的同一份，已归档的带 `archived`；回应 `token:request` 的估算为空；有输入插进来时 `turn-hint` 锚位的贡献按那几条另构建一份，这时只有那几条）、中止信号、干跑标记、这一次调用的模型的上下文窗口 `contextWindow`（token，模型服务登记的 `contextLength`，按窗口比例定量的贡献据它算；参考实现在真实回合与 `token:request` 的快照里都填）、这一轮给模型的工具名 `tools`（模型不会用工具、会话没选上任何工具、只转述通知的一轮为空；叫她调某个工具的贡献，这里没有它就不写）与消息列表的快照；按发言者取材的贡献（档案、关系图）看各条输入的发言者与 `triggerType`，按这一轮内容检索的（语义记忆）用各条的 `archived` 正文。

`PromptContribution.rebuildEachCall` 可设为 `true`。组装器每次先移除这些贡献上次放入的块，再构建仍在登记的贡献。并行构建全部结束时，组装器只放入仍以原键登记的同一份贡献交出的非空内容。未指定时，已放入的块在同一轮内复用。参考实现按全局键跳过本轮已超时的贡献，即使它声明了 `rebuildEachCall`。下一轮和独立的 `dryRun` 估算照常构建。

## 典型用法

```ts
import type {} from '@aalis/api-agent';
import { hooks } from '@aalis/api-hooks';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-agent',
  uses: { hooks },
  apply({ hooks }) {
    hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      message.content += ' [logged]';
      await next();
    });
    hooks.use.middleware('agent:turn:after', async (data, next) => {
      await next();
    });
  },
});
```

## 实现者列表

- [@aalis/plugin-agent](../plugins/plugin-agent.md) —— 默认实现，含 11 桶 token 预算追踪与工具循环

## 相关

- `IncomingMessage` / `Message` 定义在 [schema-message](./schema-message.md)
- `agent:turn:after` 的 `outcome` 字段是 `replied | silent | aborted | interrupted | error`（五条退出路径都会触发，供生命周期订阅方收口）；结局为 `replied` 时最终回复已写进会话历史（存档写入失败时除外：实现者记一条警告，回复照发），它在最后一次模型调用之后落库，不在那次用量的 `historyMessages` 里，其余结局不落库最终回复；结局为 `error` 时 `error` 是一句原因（默认实现只填原因，发到会话的消息另加 `[错误]`，解析不出模型时另加 `[系统]`），结局为 `interrupted` 时同样带一句原因（默认实现填模型请求的瞬时失败的原因，或「处理消息的插件停下了」），会话管理记进 `SessionInfo.lastTurn`，其余结局不带。`aborted` 是有人或规则让它停（停止键、`/stop`、打断、禁言、清历史、删会话等），`interrupted` 是这一轮本身没出错、外部条件让它没做完：默认实现在 agent 停下（停机、重载、停用）时还在跑的一轮，与模型请求抛出 api-llm 的 `TransientError`（重试用尽，或流式交出一块之后断开）的一轮；`error` 是别的错误
- token 自检见 [plugin-prompt-budget](../plugins/plugin-prompt-budget.md)
- 关闭时默认实现在 `lifecycle.use.onDispose` 里停下进行中的回合并等它落定，见 [services/agent](../services/agent.md)
