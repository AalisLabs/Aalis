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
    services,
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

会话管理在场时，网关收到消息就记下会话代号（api-session-manager 的 `generationOf`），再等会话管理收录这条入站（`recordInbound`）：适配器经 `openRoom` 找或建的新房间等建档落定（记录落盘、建档通知与窗口的场所记录），按调用方给的 id 建档的会话正在删除时等删除做完，建档已落定的房间不等；收录交回 `false` 的（带着删过的 id，是删除之前的一代；建档没能落盘）放掉，不进相位、不回「没有 agent 服务」的那句提示；入站管道里的读取方看到的都是建档落定、带聊天窗口的会话，第一条消息就按这个房间取平台类型档与场所的设置。网关在每个相位开始前、交给 agent 的 `arrive` 之前与 `inbound:dispatch` 的默认动作交给 agent 之前按记下的代号判会话之后删没删过（`deletedSince`）：删过的是删除开始之前收到的那一代，放掉，不再跑之后的相位（触发判定与流控会按删掉的会话 id 建状态、排定时器），不交给 agent、不回「没有 agent 服务」的那句提示；判的时候会话管理不在（如它重载的空档）的照常往下走。再对没有 `source` 的入站按这个平台适配器的类型声明算一次聊天窗口，写进 `InboundPhaseData.chat`（平台服务缺席时按没声明类型算：`private` 与不带类型名的按一对一，其余按多方），回复策略三个插件按它的多方标记判生效范围；带 `source` 的内部注入不给。

入站消息按下表顺序执行；任一相位中某个 handler 不调用 `next()` 即视为「已处理」，整个管道立即停止（不再进入后续相位）。不往下走而这句话要留在历史里的（判下来她不回的、说话的人被封禁的），在返回之前调相位数据的 `keep`，由网关记（见 [api-gateway](../api/api-gateway.md#关键类型)）。

| 相位（钩子键） | 数据 | 占据者 | 默认动作 |
|---|---|---|---|
| `inbound:command` | `InboundPhaseData` | plugin-authority（吞掉被封禁的人的话）；plugin-chat-approval（回审批的消息）；plugin-session-server（叫到她的别的话把在等的审批卡按拒绝结算） | 问指令服务这一条是什么（[api-commands](../api/api-commands.md) 的 `recognize`），指令与意图确认的回复当场执行（`execute`），不进入后续相位；认不出的见下文「指令的登记方不在时」 |
| `inbound:trigger` | `InboundPhaseData` | 生效的触发插件（如 plugin-trigger-policy） | （无）|
| `inbound:flow` | `InboundPhaseData` | plugin-flow-control；plugin-session-server（同上，群里没 @ 她的） | （无）|
| `inbound:dispatch` | `InboundPhaseData` | — | `agent.handleMessage(message)`；agent 不在时人说的话先等它回来、等不到回「没有 agent 服务」的提示，带 `source` 的注入留到它回来（见下文「agent 不在时」）；会话删除之前的一代放掉 |

`inbound:command` 排在最前：指令意图确认的回复（发出者本人对确认提示的下一条消息）在这里当场结算，不进入后续相位，也就不会被当成输入插进 agent 在跑的一轮。每条消息每个相位只走一遍，中间件对同一条只调一次；指令相位的中间件排在认指令之前，看得到指令，要分清的等 `next` 返回之后看消息上的 `takenAsCommand`。

网关收下一条入站时打上到达序号与收到的时刻（`arrival`、`receivedAt`，见 [schema-message](../api/schema-message.md)）：等过前面的指令、等过清空才记进聊天记录的，存档也按收到的时刻记。网关在等收录之前就把每条入站排进所属会话的队，未收录的在收尾时交出位置。交给 agent 的先后就是排进队的先后，与它们在聊天记录里的先后一致：交给 `arrive` 之前等前面的消息都定了位置（记进了聊天记录；没记的，如 IM 房间以外的会话里的话与带来源的注入，到交给 agent 为止；在指令相位里处理掉的，排队的指令到它开始等前面的为止，别的到这次入站处理结束为止），进 `inbound:dispatch` 之前等排在它前面的都判完（被相位挡下、处理出错、放掉，或调了 agent 的 `handleMessage`：agent 按调用的先后交进通道，不等它返回）。前一条在判定相位里等识别、等判定时，后到的照样记下、照样判，判完了也等它，它被挡下或交给 agent 之后才往下交，中间夹着被挡下的也一样，后到的不越过更前面还没判完的；判定要回时它先交给 agent，后到的排在它后面。排队的指令在 `inbound:command` 相位等排在它前面的都判完、其中人说的都落定、agent 那里这个会话空闲（`AgentService.idle`），重新问一次再执行；期间会话删过的不执行、不回话（它到时或等完时会话管理不在的不比，照常执行）；它执行完、这次入站处理结束之前，后到的照常记、照常判，但不交给 agent。指令相位里等着的一条（如等意图确认）同样挡着后到的交给 agent。别的会话不等。队按宿主记：网关重载时在途的旧处理与重载之后到的排在同一条队里。

过了 `inbound:command`、进 `inbound:trigger` 之前，会话没删过的把这条交给 agent 的 `arrive`、等它返回：群里（有聊天窗口的会话）不带来源的话在这里一到就记进聊天记录，记完才判要不要回，聊天记录因此按到的先后排；记下的时间戳写在消息的 `recordedAt` 上（schema-message），之后读聊天记录当判定上下文的相位按它截到这一条之前。在指令相位里处理掉的（被中间件吞掉、当指令执行掉了）不记，网关在消息上标 `takenAsCommand`。agent 不在时不记；进 `inbound:dispatch` 要交给它时它回来了的，先补交一次 `arrive` 再交，后到的才排在它后面。

一条入站在这里的处理到此为止（被相位挡下、放掉、交给 agent 的那一轮结束）时，还没标交接完的，网关在消息上标交接完的时刻（`handedOver`）；交给 agent 的在它进 agent 的通道时就已标上。会话附件据此判附件还在不在路上（见 api-media 会话附件服务的 `receive`）。

`InboundPhaseData = { message: IncomingMessage; metadata: Record<string, unknown>; readonly agent: AgentService | undefined; chat?: ChatScope; keep(): void }`

各相位读取 `agent` 时取当前服务。等待期间服务换人，网关把消息交给派发时的提供者。

### agent 不在时

agent 停用、重载或随它依赖的服务（如它用的唯一一家模型）重启时，轮到交给它的一条分两种：

- 人说的话：宿主里还有插件正在关或在起时先等 agent 回来，回来了照常交给它；都落定了还没有它，或从头一次看到它不在起满 30 秒，往会话里回一句「没有 agent 服务」。已经交给 agent、它停下时还没进一轮的（`handleMessage` 返回 `'returned'`）一样，30 秒从它停下之后算起；停用的每条各回一句。同一个会话里排在它们后面的排队指令（如 `/clear`）等它们答完或回了这一句才执行。
- 带 `source` 的内部注入（到点的提醒、后台任务与子代理的结束通知、别的会话传来的话、好友与入群申请）：网关留着，不往会话里说话，agent 回来时交给它，同一个会话里按到达的先后。已经交给 agent、它停下或清消息历史时还没进一轮的同样留着再交，清空清成了的按下面的规则放掉。

同一个会话里更早的一句交给了 agent，它停下、还没交回来（在收尾），新的已经在了：后到的话与注入等更早的那一句交回来、再交给新的，或在停下的那个手里了结，再按先后交；人说的话等满 30 秒的不再等。

人说的话等不等只看宿主落没落定，不认是谁在重载：改了模型插件的配置、agent 自己重载、它靠的别的服务重载、宿主刚启动时来的话都照这一条；有一个插件一直起不完时，要等满 30 秒才回那一句。等着的挡着同一个会话里后来的话，它们接在后面、按到达的先后处理；别的会话不等。等的期间会话删过的放掉，不回那一句；开始清消息历史的，等清完，清成了的放掉（见下文「清消息历史时」），没清成的再交或再回；叫停了的放掉（见下文「叫停时」）；本插件重载过的接着等，停用着的到时限再看。

留着的注入算已经判完，不挡这个会话后来的话。`ingressMessage` 到它落定才返回，留着的期间不返回。留着的注入与 agent 交回来的话，下面三种放掉、不再交，`ingressMessage` 随之返回：

- 等着的期间会话删过：再交之前按会话代号认出来。
- 清空了这个会话（或全部会话）的消息历史：放掉比这次清空早到的，见下文「清消息历史时」。
- 叫停了这个会话：放掉叫停时已经到了的、记进历史，见下文「叫停时」。

留着的注入按宿主记，不设时限：本插件自己停用、重载过，从市场更新、原地换上新代码的，或随它与 agent 都依赖的服务（如钩子）重载、与 agent 先后停下的，照样留着，等本插件与 agent 都在时交出。只在内存里：整个停机时没交出的不再来，其中已经交给 agent 的照到的样子写进了历史，还没交给它的没有。

### 本插件随重载停下时

本插件靠的钩子、事件服务重载时，本插件与封禁、触发判定、流控这几方都随它重启。这时还没走完相位的话接着走，不丢：走下一个相位之前，等宿主里的插件都落定、判定的几方都登记回来，至多 30 秒，之后派发时等 agent 也算在这 30 秒里。只重载本插件的一样。钩子插件停用了、回不来的，这一条走不下去，告警后放掉。

### 指令的登记方不在时
登记指令的插件与指令插件停用、重载时，指令随之撤回，如 agent 登记的 `/stop`、`/bg`、`/model`、`/persona`。这时敲的一条，指令服务认不出（`recognize` 交回 `unknown`），或指令服务自己不在。宿主里还有插件在关或在起的，网关在指令相位里等着，宿主每动一下再问一次，认出了等排在它前面的话都交给了 agent，再问一次、当场执行，`/stop` 因此停得下前面那句开的一轮。不等到都落定，所以别的插件要起很久也不耽误它。都落定了还认不出的，或从头一次认不出起满 30 秒的，当普通的话往下走；之后派发时等 agent 也算在这 30 秒里。排着等前面的一轮时登记方重载了的，轮到时重新问，同样这样等。
由此，宿主没落定时：
- 打错的指令、恰好以指令前缀开头的话，也等这一阵才交给 agent；
- 指令插件没装、停用着时没有谁分得出哪些是普通的话，每一句都等这一阵。
### 清消息历史时

发起清空的一方经网关的 `clearing` 包着整条清理（见 [api-gateway](../api/api-gateway.md#服务接口)）。从发起到清完，这个会话（`/clear all` 是每个会话）里还没交给 agent 的话都等着：先不记进聊天记录、不判要不要回，agent 停着、清到一半才回来的一样，兜底的那句「没有 agent 服务」也等清完才回；发起时已经在判的，判完也等清完，判下来不回、要留在历史里的一样。清完再看清成了没有：

- 清成了：比发起清空的那条指令早到的放掉，不进聊天记录、不开轮、不回那一句，人说的话与内部注入一样，不论走到哪一步：排在没做完的指令后面的、还在判定的、等 agent 回来的、在 agent 那里又交回来的都算。如私聊里一条指令在跑，后面排着一句，这时从网页清掉这个会话的历史，指令做完之后那句不再处理。晚到的照到达的先后记、判、处理。
- 没清成（如记忆后端出错）：都照到达的先后记、判、处理，一句不少。

指令不是历史里的话：清空之前敲的、排着的，与这期间敲的都照样执行（要等前面的话处理完的那些照旧等），注入的也一样；它交回来[接着走](./plugin-commands.md#接着走)的那段话算话，清空之前敲的随清空放掉。清空途中 agent 回来、网关自己重载，都不会把清空之前的交出去，后到的也不会越过先到的。放掉的话带的附件留给之后的清理（见 [media 服务的「会话附件」](../services/media.md)）。只清图片这类不含消息历史的不经它，话与注入照常处理。

### 叫停时

后台页的「全部停止」、`subagent_stop` 与禁言叫停一个会话时，除了 agent 的 `abort`，再调网关的 `abort`（见 [api-gateway](../api/api-gateway.md#服务接口)）：这个会话里已经到了、还没交给 agent 的话都放掉，人说的话与内部注入一样，不论走到哪一步：排在没做完的指令后面的、还在判定的、等 agent 回来的、在 agent 那里又交回来的（清空没清成、等它放开的也由它交回来）都算。它们不开轮，也不回「没有 agent 服务」，记进历史，之后的一轮读得到。如子代理要用的模型插件正在重载时按了「全部停止」，排着等它做的事不会在重载做完之后又开始。

指令照样执行。叫停之后到的照常。叫停时正在清消息历史的等清完，清成了的不记，没清成的记。历史里照到达的先后：同一个会话里更早的一句还在 agent 手里收尾的，等它落定再记；消息存档、会话管理也在重载的等它们回来。这几样合起来从叫停起至多 30 秒，到时还没有存档的不记，别的照记。`/stop` 与停止键只停在跑的一轮，排着的照常，不经它。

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
