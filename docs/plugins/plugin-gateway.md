# @aalis/plugin-gateway

> 消息流网关 —— Aalis 运行时的入站 / 出站编排中枢

## 定位

消息路由不在 core 里。`plugin-gateway` 提供 `gateway` 服务，在 `inbound:message` 事件上按 `INBOUND_PHASE_ORDER` 顺序串行调度四个**命名生命周期相位**，并暴露 `dispatchOutbound()` 接口运行 `outbound:dispatch` 钩子链。所有「对消息流的横切关注」——指令拦截、流控、触发策略、脱敏、限速、审计——都应通过相位中间件参与。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-gateway',
  uses: {
    events,
    hooks,
    lifecycle,
    logger,
    provide,
    plugins: pluginsService,
    agent: optional(agent),
    commands: optional(commands),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    i18n: optional(i18n),
    platform: optional(platform),
    messageArchive: optional(messageArchive),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 注册的服务

| 服务名 | 接口 | 说明 |
|---|---|---|
| `gateway` | `GatewayService` | `ingressMessage(msg)` / `dispatchOutbound(msg)` |

## 入站生命周期相位

会话管理在场时，网关先等它收录这条入站（`recordInbound`）：按调用方给的 id 建档的会话正在删除时等删除做完；收录交回 `false` 的（会话删过）放掉，不进相位、也不回话；入站管道里的读取方看到的都是带聊天窗口的会话，第一条消息就按这个房间取平台类型档与场所的设置。之后每个相位开始前、交给 agent 之前再看一次：会话已经删了的放掉（触发判定与流控会按删掉的会话 id 建状态、排定时器），这一条记进聊天记录之后消息历史清空了的也放掉（再往下走，它开的一轮会把它写回去）；看的时候会话管理不在（如它重载的空档）的照常往下走。再对没有 `source` 的入站按这个平台适配器的类型声明算一次聊天窗口，写进 `InboundPhaseData.chat`（平台服务缺席时按没声明类型算：`private` 与不带类型名的按一对一，其余按多方），回复策略三个插件按它的多方标记判生效范围；带 `source` 的内部注入不给。

入站消息按下表顺序执行；任一相位中某个 handler 不调用 `next()` 即视为「已处理」，整个管道立即停止（不再进入后续相位）。不往下走而这句话要留在历史里的（判下来她不回的、说话的人被封禁的），在返回之前调相位数据的 `keep`，由网关记（见 [api-gateway](../api/api-gateway.md#关键类型)）。

| 相位（钩子键） | 数据 | 占据者 | 默认动作 |
|---|---|---|---|
| `inbound:command` | `InboundPhaseData` | plugin-authority（吞掉被封禁的人的话）；plugin-chat-approval（回审批的消息）；plugin-session-server（叫到她的别的话把在等的审批卡按拒绝结算） | 问指令服务这一条是什么（[api-commands](../api/api-commands.md) 的 `recognize`），指令与意图确认的回复在这里执行（`execute`，排队的先等前面的），不进入后续相位 |
| `inbound:trigger` | `InboundPhaseData` | 生效的触发插件（如 plugin-trigger-policy） | （无）|
| `inbound:flow` | `InboundPhaseData` | plugin-flow-control；plugin-session-server（同上，群里没 @ 她的） | （无）|
| `inbound:dispatch` | `InboundPhaseData` | — | `agent.handleMessage(message)`；agent 不在的见下文「有插件在关或在起时」 |

`inbound:command` 排在最前：指令意图确认的回复（发出者本人对确认提示的下一条消息）在这里当场结算，不进入后续相位，也就不会被当成输入插进 agent 在跑的一轮。每条消息每个相位只走一遍，中间件对同一条只调一次；指令相位的中间件排在认指令之前，看得到指令，要分清的等 `next` 返回之后看消息上的 `takenAsCommand`。

网关收下一条入站时打上到达序号与收到的时刻（`arrival`、`receivedAt`，见 [schema-message](../api/schema-message.md)）：等过前面的指令才记进聊天记录的，存档也按收到的时刻记。网关在等收录之前就把每条入站排进所属会话的队，未收录的在收尾时交出位置。交给 agent 的先后就是排进队的先后，与它们在聊天记录里的先后一致：交给 `arrive` 之前等前面的消息都定了位置（记进了聊天记录；没记的，如 IM 房间以外的会话里的话与带来源的注入，到交给 agent 为止；是指令的，认出来就算；在指令相位里被挡下的，到这次入站处理结束为止），进 `inbound:dispatch` 之前等排在它前面的都判完（被相位挡下、处理出错、放掉，或调了 agent 的 `handleMessage`：agent 按调用的先后交进通道，不等它返回）。前一条在判定相位里等识别、等判定时，后到的照样记下、照样判，判完了也等它，它被挡下或交给 agent 之后才往下交，中间夹着被挡下的也一样，后到的不越过更前面还没判完的；判定要回时它先交给 agent，后到的排在它后面。排队的指令在 `inbound:command` 相位等排在它前面的都判完、agent 那里这个会话空闲（`AgentService.idle`）再执行；期间会话删过的不执行、不回话；它执行完、这次入站处理结束之前，后到的照常记、照常判，但不交给 agent。指令相位里等着的一条（如等意图确认）同样挡着后到的交给 agent。别的会话不等。

过了 `inbound:command`、进 `inbound:trigger` 之前，会话没删过的把这条交给 agent 的 `arrive`、等它返回：群里（有聊天窗口的会话）不带来源的话在这里一到就记进聊天记录，记完才判要不要回，聊天记录因此按到的先后排；记下的时间戳写在消息的 `recordedAt` 上（schema-message），之后读聊天记录当判定上下文的相位按它截到这一条之前。在指令相位里处理掉的（被中间件吞掉、当指令执行掉了）不记，网关在消息上标 `takenAsCommand`。agent 不在时不记。

一条入站在这里的处理到此为止（被相位挡下、放掉、交给 agent 的那一轮结束）时，还没标交接完的，网关在消息上标交接完的时刻（`handedOver`）；交给 agent 的在它进 agent 的通道时就已标上。会话附件据此判附件还在不在路上（见 api-media 会话附件服务的 `receive`）。

`InboundPhaseData = { message: IncomingMessage; metadata: Record<string, unknown>; readonly agent: AgentService | undefined; chat?: ChatScope; keep(): void }`

各相位读取 `agent` 时取当前服务。等待期间服务换人，网关把消息交给派发时的提供者。

### 有插件在关或在起时

改了配置、换了代码的插件重载时，以及宿主刚启动时，封禁、触发判定、流控、指令的登记方与 agent 都可能正不在。网关在每个相位开始前、排队的指令执行前看一眼宿主，有插件正在关或在起的，等它们都落定再往下走，日志里写一行在等哪几个；同一个会话后来的话接在后面，别的会话各自等。看的是整个宿主，不认是谁在重载，所以与这条话不相干的插件重载时也等。

从宿主这一次没落定算起，agent 不在的至多等 30 秒，在的至多等 5 秒，到时照常往下走、写一行 warn：别的插件起得慢（如在连一个连不上的外部服务），只耽误头 5 秒里到的话。到时封禁、触发判定或流控还没回来的，那几道这时不起作用；要什么权限的指令没有权限插件时照旧拒绝。

都落定了 agent 仍不在（停用着、没起来）的：

- 人说的话：往会话里回一句，写明 agent 服务不在、这句没有处理。
- 带 `source` 的内部注入（到点的提醒、后台任务与子代理的结束通知、别的会话传来的话、好友与入群申请）：记进历史，不往会话里说话，写一行 warn。

都落定了还没有谁登记的指令，当普通的话交给 agent。

已经排在 agent 那里、还没轮到时它重载的几条，它先记进历史；它回来之后，网关把每个会话里最后的那一条再交给它，前面的它在历史里看得到，一轮一起答。它停用了的不再交；其间清了消息历史、删了会话的也不再交。

### 本插件重载时

本插件随它靠的钩子、事件服务重载，或自己重载时，在它这里、还没交给 agent 的几条不再处理，每条写一行 warn：这时封禁、触发判定与流控的登记也在撤，接着走会漏过它们。话记进历史，指令不记；要她答就再说一遍。

### 清空与叫停

清消息历史（`/clear`）、停止键、禁言与「全部停止」都由发起的一方直接找 agent（[api-agent](../api/api-agent.md) 的 `clearing` 与 `abort`），管的是它在跑的一轮与排在它那里的。还在网关里的几条照常往下走：排在没做完的指令后面、还没记进聊天记录的一句，清空之后才记下，算清空之后说的；叫停时还在判要不要回的一句，判完照样交给 agent，要停就再停一次。

同一相位内多个 handler 按 **登记方的位次**（插件按实例 id，同一插件按登记先后）执行 Koa 风格洋葱模型，无优先级数字。

## 结构性放行

受众只有 owner 的会话跳过 `inbound:trigger` 与 `inbound:flow`，`inbound:command` 之后直接进 `inbound:dispatch`。判据是会话的房间类别（api-session-manager 的 `roomClass`，子会话取根会话的）为 `owner-only`：

- 跳过：WebUI 与终端建的会话（不论在哪个工作区，含项目会话）、owner 已登记的 IM 身份的一对一私聊，以及它们的子会话；
- 照常走全部相位：群与别人的私聊（含 owner 从 WebUI 往里插话）、`internal` 会话（`mcp-server`、工作流与定时任务的会话、按 ID 建档的会话）。

受众只有 owner 时没有「要不要开口」的问题，也没有刷屏要限：触发判定、禁言关键词与自禁言、触发插件的计数与闲置话题、禁言期的吞噬、冷却与限速对这些会话一律不起作用，与触发插件和流控的生效范围无关。跳过的是整个相位：挂在这两个相位上的中间件（触发插件、流控与第三方的）都收不到这些消息，触发插件与流控不需要知道这件事；审计、脱敏等要覆盖这些会话的中间件挂 `inbound:command`（全部入站）或 `inbound:dispatch`（交给 agent 的入站）。跳过触发后消息不带 `triggerType`，agent 按直接对话处理。出站不变：生效范围覆盖到这些会话时（如 owner 的 IM 私聊在一对一房间或全部房间的生效范围里）流控照样记回复冷却，只是它们的入站不经流控，记了也不起作用。

房间类别在 `inbound:command` 之后判，那时这条入站已经收录（见上文）。owner 谓词取 authority 的 `isOwner`。会话管理不在时判不出房间类别，全部照常走；authority 不在时没有人是 owner：owner 的 IM 私聊按 `room` 照常走全部相位，WebUI 与终端的会话（带创建来源）照样跳过。

放行按每条入站当时的房间类别判，不回头清理触发插件已建的状态。会话在 [trigger-policy](./plugin-trigger-policy.md) 建过状态之后才变成 `owner-only` 的（owner 先在 IM 私聊里说过话、之后才登记为 owner；会话管理就绪之前到达的 owner 私聊），闲置话题到点时触发插件先判房间类别，是 `owner-only` 的停掉定时器、删掉这份状态，不注入。

## 出站钩子

| 钩子键 | 数据 | 默认动作 |
|---|---|---|
| `outbound:dispatch` | `{ message, metadata }` | `events.use.emit('outbound:message', message)`；见下文「没有适配器接手」 |

**没有适配器接手**：默认动作发完 `outbound:message` 之后消息上没有 `delivery`（没有平台适配器认领），而它是她发的（`source: 'agent'`）、所在会话是房间（会话管理记的类别是 `room`，与会话服务实时标「没有发出」的同一个判法）时，网关经消息存档记一条投递失败（schema-message 的 `OutboundDeliveryFailed`，带 `Unclaimed` 标明是没有适配器接手，以及消息的 `turnId` 或 `callId`），记进存档才返回：会话服务刷新之后的历史与她下一轮的上下文都据此知道这条没发出。适配器重载或停用期间、连接的账号还没登记时会这样。存档或会话管理不在时不记，写不进时记一条 warn。

## 自定义扩展

```ts
import { INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-gateway-mw',
  uses: { hooks },
  apply({ hooks }) {
    hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
      await next();
    });
    hooks.use.middleware('outbound:dispatch', async (data, next) => {
      data.message.content = redact(data.message.content);
      await next();
    });
  },
});
```

## 遥测事件

每个 inbound 相位执行结束后 emit `gateway:phase:done`；结构性放行跳过的相位不运行，也不发这个事件：

```ts
events.use.on('gateway:phase:done', ({ phase, reachedEnd, durationMs, sessionId, platform }) => {
  void phase;
  void reachedEnd;
  void durationMs;
  void sessionId;
  void platform;
});
```

`reachedEnd: false` 表示该相位被 swallow，整条管道在该相位终止。

## 与 `inbound:message` / `outbound:message` 事件的关系

- 平台适配器仍以 `events.use.emit('inbound:message', msg)` 提交入站消息；gateway 监听该事件并把它送进相位链。
- 适配器仍以 `events.use.on('outbound:message', ...)` 接收最终发送指令；gateway 在 `dispatchOutbound` 末尾 `emit` 该事件。
- 出站消息带文字对象（`text`）时，gateway 先按这条消息所在会话（`{ sessionId, platform }`）的语言把它渲染进 `content`，再走 `outbound:dispatch` 链；i18n 缺席或渲染抛错时按原文渲染，渲染抛错时告警一次（之后再出错不再告警）。
- 发出方经 `gateway.use.dispatchOutbound(msg)` 发出站消息，约定见 [gateway 服务](../services/gateway.md) 第 7 节的「出站的约定」。

## 应用入口要求

完整发行应加载 `@aalis/plugin-gateway`（提供 `gateway` 服务）。core 没有默认的入站路由：不加载 gateway 时 `inbound:message` 无人消费，消息被静默丢弃。

本插件 required `events` 与 `hooks`，还须装上其提供者 [`@aalis/plugin-events`](./plugin-events.md) 与 [`@aalis/plugin-hooks`](./plugin-hooks.md)；缺少时本插件停在 pending，启动日志报缺的服务，如「依赖未满足，未激活：缺少服务 hooks」。

## 配置项

无。该插件不消费任何配置。

## 已知限制

- agent 停用着时到的提醒只记进历史，启用之后不补说：翻历史，或再问她一句。
- 有插件在重载时，所有会话的话都等它，至多 5 秒，agent 不在时至多 30 秒。这时先说一句，紧接着敲 `/stop` 停不下来，等它开始答了再敲一次。
- 按「全部停止」时还在判要不要回的一句照样会答：再按一次。前面一条指令还没做完、后面排着一句，这时从别处清掉这个会话的，那一句也照样答：再清一次。
- 更新网关，或它靠的钩子、事件服务时，还没交给她的几句只记进历史，不答：再说一遍。
