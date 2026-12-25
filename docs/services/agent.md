# agent 服务（对话回合编排）

> 受众：想替换/扩展对话编排引擎，或想在 LLM 回合的各阶段挂钩子（预处理、改提示、改回复、收尾）的第三方插件作者。

## 1. 定位

`agent` 是**对话回合编排引擎**——接收一条入站消息，组装系统提示 + 历史，调用 `llm`，跑工具调用循环，最终把回复派发出去，并在每个阶段广播 `agent:*` 钩子。

- 服务注册名：描述符 `agent`（`name: 'agent'`）
- 契约包：`@aalis/api-agent`（`packages/api-agent/src/index.ts`）
- 默认实现：`@aalis/plugin-agent`（`packages/plugin-agent/src/index.ts`，类 `DefaultAgent`）

`agent` 是「编排者」而非「能力」：它本身不持有 LLM/记忆/工具，而是经 `uses` 组合 `memory` / `persona` / `tools` / `gateway`，都是 optional（缺哪个就降级，见 §6/§7）。事件、钩子与贡献点是 required 服务 `events` / `hooks` / `contributions`，由 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions` 提供；存档 `message-archive` 也是 required（清理时的停下标记、回合记录与放掉的输入要经它写进历史）；会话管理 `session-manager` 也是 required（每一轮开始与结束时经它的回合钩子记下结局，停下的那一轮要在它关之前记成被停下）；模型 `llm` 也是 required（停机时等模型输出的那一轮要在模型插件关之前记成被停下）。缺少任一时默认实现停在 pending。

## 2. 契约

`AgentService` 接口（`packages/api-agent/src/index.ts`）。`handleMessage`、`arrive`、`abort`、`clearing`、`idle`、`assignModel` 与 `followUp` 都必须实现：

```ts
export interface AgentService {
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
```

- 加工每条输入（把图片识别为文字、解析文件内容等）挂 `agent:input:before` 钩子：每条输入至多一次，在它交给通道之后、送进模型之前（开轮的那一批是这一轮的第一步）；**不调 `next()` 即丢掉这条输入**（从所在的一轮、待插入或排队里撤出，不归档）。实现者要在每条输入送进模型之前跑这条钩子链，不跑的话这些加工不生效。
- 对话调用走业务句柄 `agent.use`（如 `agent.use.handleMessage(message)`）：转发给本插件选中的那一家，每次访问成员重新解析。`handleMessage` 返回时这条输入已落定（所在的一轮结束，或它被放掉、被丢掉）；按调用的先后交进自己的通道（只在会话被按住时让出，放开之后按调用的先后交进），网关据此调了就让同一会话后到的往下交；进了自己的通道时在消息上标交接完的时刻（schema-message 的 `handedOver`）；入口记下这个会话的代号（api-session-manager 的 `generationOf`），交给通道之前（按住期间等着的放开之后）判之后删没删过（`deletedSince`），删过的是会话删除之前的一代，放掉、不归档；等着的时候又清了一次消息历史、清成了的一样放掉（来时正在清的照常处理）。agent 停下时还没进一轮的，与清消息历史时还没进一轮的宿主注入（带 `source`）交回 `'returned'`，网关等 agent 回来、没清成时再交同一条；等按住的会话放开时连排着的一起叫停了的也交回，由网关放掉。
- `arrive(message)`：一条入站消息到了。网关过了 `inbound:command`、判定要不要回之前交来，等它返回再往下走。群里（有聊天窗口的会话）不带来源的话在这里经 message-archive 的 `recordArrival` 记进聊天记录（记下的时间戳写在消息的 `recordedAt` 上），聊天记录按到的先后排；之后它在哪一步落定都只把那一条补成最终的样子（下文的「归档」对它就是补那一条），不另记（那一条已被删掉的，如清了消息历史，进了一轮时在它到的位置另记，没进一轮的不写回来）、不带回合 id；被丢掉、所在的一轮被拦下的那一条照到的时候的样子留着。IM 房间以外的会话里的话与带来源的注入不在这里记。会话被按住（清消息历史、删会话）期间到的等放开再记，放开时会话已换了一代的、等着的时候又清成了一次的不记。
- `abort(sessionId, { turnId?, queued?, reason?, by? })`：停下这个会话在跑的一轮。给了 `turnId` 而对不上（那一轮已结束或换成了新一轮）时什么也不停；`queued` 为真时连同排队与待插入、还没进一轮的输入一起放掉（不开轮，在那一轮收尾时归档，不带回合 id，归档完这一轮才落定），等按住的会话放开、还没进通道的交回给网关，否则它们照常开下一轮；`reason` 只写进回合结束那一行日志；`by` 是停下这一轮的那一个人（平台与账号），不给即没有具体的人，参考实现据此在历史里给下一轮的模型写停下标记（schema-message 的 `TurnStopped`）。返回有没有停下在跑的一轮。
- `clearing(sessionIds, clear, reason?)`：清消息历史的一方（`/clear` 与会话管理删会话）把整条清理（`memory:clear` 链连同默认动作；会话管理删会话时交来的先删各级子会话、叫停会话名下的事、发 `session:deleted`）交给它：先停下这些会话（不给即全部会话）在跑的一轮、放掉排着与待插入的输入，等在跑的一轮落定、`arrive` 正在写的写完再跑 `clear`，按住这些会话到 `clear` 结束，这期间到的输入之后再记、再处理。放掉的宿主注入交回 `'returned'`；人说的话清成了不归档，没清成的照 `abort` 放掉的归档、不开轮，归档完才放开。停下与按住在各家清理之外，不看中间件在清理链上的位置。实现者自己登记的 `session:holdings` 的 `stop` 与 `session:deleted` 监听在这次按住之内被调用，不能等按住放开。`reason` 同 `abort` 的，只写进回合结束那一行日志。
- 事件 `agent:queue`：`{ sessionId, waiting }`，这个会话排着与待插入的输入里逐条处理完的，按入队先后。一条列进去之后一直列到它进了一轮之后归档完、被放掉或被丢掉：从排着或待插入进了一轮的照样列着，归档完才移走；群里一到就记过的列着的同时已在聊天记录里。列表变了时发。
- `idle(sessionId)`：这个会话某一刻空闲时落定：调用之前交来的输入都落定了，没有在跑的一轮、排着与待插入的，也没有按住期间交来、还没交进通道的（叫停放掉的不算）。网关让排队的指令等它，子代理插件判订阅的对方空闲了没有、把结果与空闲通知交给子代理会话之前也等它。
- `assignModel(sessionId, model)`：把这个会话本会话层的对话模型设成 `model`（写进会话设置）。子代理插件给子会话指定模型时，在建好之后、发首条消息之前调；会话设置不在或写入被拒时抛错。
- `followUp(sessionId, ask)`：接着这个会话的上下文问一句：用最近一次发给模型的请求接上那次的回复，末尾接 `ask.compose` 写出的用户消息，这一次不许调工具，返回模型的回复。摘要插件的「用会话的模型压缩」经它压缩，细则见 [api-agent](../api/api-agent.md)。
- `TokenUsageEvent` / `TokenUsageBreakdown` / `TokenUsagePart`：每次 LLM 调用之后通过 `token:usage` 事件 emit 的输入用量：`used` 取模型服务返回的输入 token（没有时取估算），11 桶拆分与按显示次序排好、带显示名的拆分表 `parts`（界面照画）按估算分、折算到 `used`，另带这次的回复占的 token（`reply`）、这次调用是否经过了硬裁剪（`trimmed`）、没经过硬裁剪的列表里历史与工具结果占的 token（`untrimmedHistory`）、会话历史的条数（`historyMessages`，只数对话消息，含条数线之外、没发给模型的部分）与所在回合的 `turnId`（回应 `token:request` 的快照不带）。
- **回合 id**：实现者在一轮开始时生成 `turnId`，这一轮的 `agent:turn:before`、`agent:turn:after`、输入的归档（`archiveIncoming` 的回合参数，存档给没一到就记过的记成 `TurnId` 与进入方式 `TurnEntry`）、`outbound:stream`、`ToolCallContext` 与 `tool:execute`、`token:usage` 都带同一个。每次工具调用另生成全局唯一的 `callId`（不取模型给的 tool call id，模型给的不保证唯一），工具开始与结束事件按它配对。

`agent:*` 钩子（declaration merging 注入 `@aalis/api-hooks` 的 `HookContextMap`）——这是 agent 服务最重要的扩展面：

| 钩子 | 触发时机 | data 关键字段 |
|---|---|---|
| `agent:input:before` | 每条输入至多一次（逐条处理；还没开始处理就被拦下或作废的不再处理），在它交给通道之后：会话空闲时开轮的那一条在 `agent:turn:before` 的默认动作里跑，待插入与排队的交给通道时就跑 | `{ message, signal }`。`signal` 是 agent 这次激活的中止信号，agent 停用、重启、停机时断开（这一轮被停下时不断开），替这条做的处理随之停下、照常放行。不调 `next()` → 丢掉这条，从所在的一轮、待插入或排队里撤出；默认动作只把这条记成处理完，`next()` 放行即返回 |
| `agent:turn:before` | 一轮开出时 | `{ turnId, sessionId, inputs }`。`inputs` 是这一轮的输入（`TurnInput`：`message`，归档后带 `archived`），是活的：开轮这一批处理完时各项换成处理后的那一条、被丢掉的撤出，插进来的输入在送进模型之前追加到末尾；`next()` 之后是这一轮的全部（先等开轮这一批逐条处理完，再归档、调模型；这一批都被丢掉时同被拦下）；不调 `next()` → 这一轮不跑、输入不归档；会话空闲时开的一轮，开轮那一条不再逐条处理（由排着的输入开的一轮，这一批交给通道时就已开始处理，不撤回） |
| `agent:llm:before` | 每次调 LLM 前（首轮 + 每次工具迭代） | `{ messages, tools, sessionId?, … }`。可改 `messages`/`tools` |
| `agent:llm:after` | 每次 LLM 返回后 | `{ response, messages }` |
| `agent:tool:before` | 每个工具执行前 | `{ name, args, toolCallContext }` |
| `agent:tool:after` | 每个工具执行后 | `{ name, result, toolCallContext }` |
| `agent:reply:before` | 定稿前，回复校验/修复 | `{ content, archiveContent?, visibleContent?, sessionId, …; rejection?, retryFeedback?, attempt?, maxRetries? }` |
| `agent:turn:after` | 回合终态（五条路径都发；这一轮被 `agent:turn:before` 拦下时不发） | `{ inputs, reply, outcome, error?, sessionId, turnId }`。`outcome ∈ 'replied'｜'silent'｜'aborted'｜'interrupted'｜'error'`；`error` 只在结局为 `error`、`interrupted` 时带，是一句原因 |

钩子用 `hooks.use.middleware` 注册，`hooks` 描述符来自 `@aalis/api-hooks`（见 [api-hooks](../api/api-hooks.md)）。要让 TS 看到这些键，需把 `@aalis/api-agent` 加进依赖。

> **提示词注入不在这条链上**：摘要、语义记忆、用户档案、关系图、技能正文、平台提示等走 `agent:prompt` 贡献点（`contributions.use.contribute`，契约见 [api-contributions](../api/api-contributions.md)），由 plugin-agent 的组装器在 `agent:llm:before` **之前**统一物化。往提示词加内容请用贡献点，本钩子留给改写/截停语义；只有一轮中间才有、又不能插进已经发过的消息里的内容在这里追加到末尾（写法见 [api-packages](../design/api-packages.md#使用钩子需要-side-effect-增强)）。

## 3. 谁提供 / 谁消费

**提供方**：`@aalis/plugin-agent`。`provide.use(agent, agentImpl)`，未声明 priority（= 默认 0）。

**消费方**：

- `plugin-gateway`：过了 `inbound:command` 调 `agent.use.arrive(message)`，入站终相 `inbound:dispatch` 调 `agent.use.handleMessage(message)`（每条消息先看 `agent.present`）——**这是 agent 被驱动的主入口**。
- `plugin-session-server`：停止键（`turn/abort`）调 `agent.use.abort(sessionId, { turnId, reason: '停止键', by: 连接身份 })`，只停在跑的一轮；agent 不在时回 `unsupported`；后台页「全部停止」对每个下级会话调 `abort(id, { queued: true, reason: '全部停止', by: 连接身份 })`，还没交给 agent 的经网关的 `abort`（[gateway](./gateway.md)）放掉，agent 不在时只有后一样。
- `plugin-flow-control`：禁言（`setMuted` 时长大于 0）调 `abort(sessionId, { queued: true, reason: '禁言' })`，不交 `by`；还没交给 agent 的经网关的 `abort` 放掉。
- `plugin-commands`：清消息历史的 `/clear` 把整条 `memory:clear` 链交给 `clearing`（`/clear all` 不给会话 id），外面包一层网关的 `clearing`（[gateway](./gateway.md)），留住还没轮到的话与宿主注入，清成了的放掉早到的。
- `plugin-trigger-policy`：只看 agent 在不在，不在时闲置到点不开口。
- `plugin-session-manager`：删会话时把删子会话、叫停会话名下的事、发 `session:deleted` 与清数据交给 `clearing([id], …)`。

**钩子订阅方**：`plugin-file-reader` / `plugin-media`（`agent:input:before`，处理文件附件、识别媒体附件）、`plugin-persona`（`agent:turn:before`，记下会话环境）、`plugin-checkpoint`、`plugin-session-manager`、`plugin-memory-summary`、`plugin-subagent` / `plugin-tool-search` 等。

## 4. 写一个 provider

99% 的需求用**钩子**就够了，无需替换整个服务。只有当你要彻底接管编排逻辑时才自己 provide `agent`。

**最小必须**：`handleMessage`、`arrive`、`abort`、`clearing`、`idle`、`assignModel` 与 `followUp`。

```ts
import { agent, type AgentService, type FollowUpAsk, type FollowUpReply } from '@aalis/api-agent';
import { definePlugin, optional, provide } from '@aalis/core';
import { llm, type ModelRef } from '@aalis/api-llm';
import type { IncomingMessage } from '@aalis/schema-message';

class MyAgent implements AgentService {
  async handleMessage(_message: IncomingMessage): Promise<'returned' | undefined> {
    // 入口记下会话管理给这个会话的代号（generationOf），交给自己的通道之前判之后删没删过（deletedSince），删过的放掉、不归档；进了通道时标
    // handedOver；开轮时跑 turn:before（默认动作先等开轮这一批跑完 input:before，再按先后归档）→ llm:before → 工具循环 →
    // reply:before → turn:after；这条落定（所在的一轮结束，或它被放掉、被丢掉）之后才返回。自己停下时还没进一轮的照到的样子
    // 记下（recordArrival）、交回 'returned'，清消息历史时只交回宿主注入（带 source）、不记；停下途中的收尾经会话管理的 betweenClears 登记
    return undefined;
  }
  async arrive(_message: IncomingMessage): Promise<void> {
    // 群里不带来源的话在这里经 message-archive 的 recordArrival 一到就记（记下的时间戳写在消息的 recordedAt 上）
  }
  abort(
    _sessionId: string,
    _options?: { turnId?: string; queued?: boolean; reason?: string; by?: { platform: string; userId: string } },
  ): boolean {
    return false;
  }
  async clearing(_sessionIds: readonly string[] | undefined, clear: () => Promise<unknown>): Promise<void> {
    // 先停下这些会话在跑的一轮、放掉排着的并按住它们，等落定再清，清完才放开
    await clear();
  }
  async idle(_sessionId: string): Promise<void> {
    // 等到这个会话空闲：之前交来的都落定，没有在跑的一轮、排着与待插入的
  }
  async assignModel(_sessionId: string, _model: ModelRef): Promise<void> {
    throw new Error('不支持给会话指定模型');
  }
  async followUp(_sessionId: string, _ask: FollowUpAsk): Promise<FollowUpReply> {
    throw new Error('不支持接着会话的上下文追问');
  }
}

export default definePlugin({
  name: '@acme/plugin-my-agent',
  uses: { provide, llm: optional(llm) },
  apply({ provide }) {
    provide.use(agent, new MyAgent(), { priority: 50 });
  },
});
```

default agent 用整个 service 注册（不是 per-entry）。自定义 `handleMessage` 必须在一轮开始时生成 `turnId` 并在上述钩子与事件里带上，归档输入时把回合交给 `archiveIncoming`，并把交回的那一条记在这一轮输入的 `archived` 上（连对话回滚按回合 id 与各条输入的 `archived` 认这一轮的输入，都没有的话删不掉它们），在 `agent:turn:after` 之前写这一轮的回合记录（`TurnRecord`，见 [api-agent](../api/api-agent.md#落库与外发的约定)；不写的话会话服务的历史里没有这一轮的结局），必须在五条终态路径都发 `agent:turn:after`，结局为 `error` 时在 `error` 里给一句原因。漏发的话，工作流的 agent 节点认不到结局、在指令落定时按没开轮失败，经 `session_send`、`subagent_create` 送达开的一轮向发件会话报成没有开这一轮，子代理里别的一轮不回报父会话，出错的一轮收口为 completed 而不是 error，`lastReplyAt` 不更新，`lastTurn` 记为 silent，会话服务按 silent 收尾；不给原因的话，会话的 `lastTurn` 没有原因，界面上出错的会话写不出原因。

## 5. 标准消费方式

业务句柄 `agent.use` 是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

```ts
if (agent.present) agent.use.abort(sessionId);
```

加工每条输入：

```ts
import type {} from '@aalis/api-agent';
import { hooks } from '@aalis/api-hooks';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-my-pre',
  uses: { hooks },
  apply({ hooks }) {
    hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      await next();
    });
  },
});
```

登记随本次激活撤回，不必再手写 `lifecycle.use.onDispose`。

**服务缺失**：`memory`、`gateway` 等是 optional 依赖（required 的几项见 §1）。`memory` 缺失则无历史；`gateway` 缺失则 fallback 到 `events.use.emit('outbound:message')`（**跳过审计/脱敏/限速/authority 中间件链，仅限测试/嵌入式**）。

**关停**：默认实现在开始关的那一拍（`lifecycle.use.signal` 断开时）停下全部在跑的一轮（记成被打断，`outcome=interrupted`）、放掉排着与待插入的（与停止键同一条收尾路径），在 `lifecycle.use.onDispose` 里等它们落定：放掉的照到的样子记进历史（经 `recordArrival`，记过、还在的不另记）、交回给网关，由它等 agent 回来再交，再交时补那一条。本服务随即撤回，发起清空的一方调不到 `clearing`：各会话的收尾经会话管理的 `betweenClears` 登记，之后的清空等它写完再清，清空的历史里不留清空之前的（所以不等到清理时才停：撤回服务到轮到清理之间来的清空等不到它）；与经 `clearing` 停下的一样没有时限，不响应中止的工具会让 `/clear` 一直等到它返回。停下之后交给通道的输入不开轮，等在跑的一轮落定之后同样照到的样子记下、交回。清理时本插件已不对外发布服务，它登记的钩子、监听与指令已撤，停下之后到的只有开始关之前已进了 `handleMessage`、还在逐条处理或等按住的会话放开的输入。被打断的一轮的被打断标记与回合记录、放掉的排着与待插入的输入经 `message-archive` 写进历史，在清理返回之前写完：它是 required，提供者等本插件关完才开始关；单独 unload / disable / reload 存档的提供者而没有别的提供者时，本插件随之被定下要关、先关完。停下之后才交给通道的照样去记，但清理不等它们：存档的提供者那时可能已开始关，写不进的记一条告警、不进历史，照样交回。session-manager 同是 required：本插件先关完，停下的那一轮先经它的回合钩子记成被打断，它才开始关。llm 也是 required：最后一个模型插件要关时本插件先关完，等模型输出的那一轮记成被打断，不被先关的模型插件掐断成出错。memory / tools / gateway 是 optional，关闭时与本插件没有先后（`packages/plugin-agent/src/index.ts`）。

## 6. 能力 / 风险 → 影响

**ToolCallContext 的这一轮的人**：agent 构造工具上下文时用 api-authority 的 `originTurnOf(这一轮的输入)` 拼会话、`platform`、`userId`、`people` 与 `inbound`：`people` 是这一轮的人（不带等级，权限服务判时现查），`platform`/`userId` 保持会话语义。默认实现还传入 `selection`（这个会话选的工具，执行时过同一道闸）、`acceptsImages`（这一轮的模型在模型服务登记了视觉能力时为 `true`；为 `false` 时工具结果里的图不挂到 tool 消息上，模型只读文字结果；media 不在时当轮附件里的图也不交，正文里的图片占位照旧）、`contextWindow`（这一轮的模型的 `contextLength`）、回合 `signal`（守卫等审批期间被 abort 的工具不再执行），以及 `turnId` 与每次调用各自的 `callId`；`inbound` 是本回合的 `source`、发起它的那一轮 `fromTurn` 与入站消息的平台消息 id `messageId`。自定义 provider 必须保留这一轮的人的语义（同样用 `originTurnOf` 拼），否则系统触发的工具会以错误的人执权。续做（如后台任务结束通知开的一轮）的消息不带发言者与 `people`，`userId` 取发起它的那一轮的发言者、这一轮的人取那一轮的，执行守卫按那一轮判这一轮的类别；归档与提示词钩子仍按消息本身的 `userId`（没有）。子代理插件在入站回合里派出的任务消息同样不带 `people`，这一轮的人取派它的那次调用那一轮的，执行守卫同样按派它的那一轮判类别，`userId` 是消息本身的 `parent:<父会话 id>`。

**新消息怎么处理（通道层）**：默认不打断在跑的一轮：真人消息叠进由真人消息开的那一轮或排在它之后，带来源的注入各自成一轮；会话的「新消息进来的方式」可以改成结束后追加或打断。规则见 [plugin-agent](../plugins/plugin-agent.md) 的「新消息怎么处理」。

**reply:before 重试协议**：钩子判这一版不合格时写 `rejection`（给人看的一句原因）、`retryFeedback`（给模型的反馈）与 `maxRetries`。agent 在时间线里这一版之后记一段 `rejected` 并推一条流式消息；重试次数不到 `maxRetries` 时带上反馈重新请求，到了就丢掉这一版，这一轮不回复。上游吐空流时同样按此重试，只是没有失败输出可回放，只追加反馈消息。

**落库口径**：`content` 是外发内容，`archiveContent` 缺省时等于 LLM 原文、是落库内容，`visibleContent` 缺省时等于 `content`、是可见正文。可见正文与落库内容不同时（如落库的是结构化输出的整串 JSON），agent 把它写进 assistant 消息 metadata 的 `visibleContent` 键（`WellKnownMetadataKeys.VisibleContent`）。

**token 预算契约**：每次 LLM 调用后 emit `token:usage`；监听 `token:request` 在客户端重连时重算快照。

**出站走 gateway**：回复经 `gateway.use.dispatchOutbound`。provider 务必经 gateway，不要直接 emit。

## 7. 边界情形与注意事项

**`abort` 中止不了已经进入 `execute` 的工具**：`AbortSignal` 在 LLM 流式消费、工具循环每次迭代头部，以及流结束标记 / 落库 / 外发之前的提交点被检查；提交点之前被中止的回合不落库、不外发，按 `outcome=aborted` 收尾（关停时停下的按 `interrupted`）。一旦进入并行 `tools.use.execute()`，当前在飞的 handler 会执行完毕，副作用照常发生，只是下一轮 LLM 不再发起。默认实现把 `signal` 放进 `ToolCallContext`，工具 handler 可自行尊重它；契约不强制每个工具都中断。

**abort 路径不回滚已完成的工具记录**（有意为之）：删除会让 agent「忘记自己刚做过的有副作用的事」导致下一轮重复调用。真正的 orphan 由 `sanitizeToolCallHistory` 在装载历史时兜底过滤。

**工具链路异常只影响该工具**：同一批并行工具中，某个工具的 `agent:tool:before` / `agent:tool:after` 钩子、守卫或结果处理抛错时，该工具得到一条错误结果（执行前失败为「工具调用失败」；执行后失败为「工具已执行，但结果处理失败」，不回退到原始输出），同批其它工具的结果与整组记录照常落库，回合继续。

## 8. 交叉链接

- [concepts/message-llm-pipeline](../concepts/message-llm-pipeline.md)
- [concepts/service-model](../concepts/service-model.md)
- [concepts/lazy-service-access](../concepts/lazy-service-access.md)
- [concepts/manifest-metadata](../concepts/manifest-metadata.md)
- [concepts/security-model](../concepts/security-model.md)
- [plugins/plugin-authority](../plugins/plugin-authority.md) / [plugins/plugin-tools](../plugins/plugin-tools.md)
- [api/api-events](../api/api-events.md)、[api/api-hooks](../api/api-hooks.md)、[api/api-contributions](../api/api-contributions.md)
- [services/llm](./llm.md)、[services/memory](./memory.md)、[services/message-archive](./message-archive.md)、[services/gateway](./gateway.md)
