# api-gateway — 消息流编排中枢契约

**包名**：`@aalis/api-gateway`  
**源码**：`packages/api-gateway/src/index.ts`  
**实现**：`@aalis/plugin-gateway`

## 概述

Gateway 是 Aalis 的运行时编排中枢，负责：

- **入站**：监听 `inbound:message` 事件，会话管理在场时先等它收录这条入站（api-session-manager 的 `recordInbound`，它说不往下交的放掉），再按 `INBOUND_PHASE_ORDER` 顺序串行触发四个相位的钩子链：
  ```
  inbound:command → inbound:trigger → inbound:flow → inbound:dispatch
  ```
  每条消息每个相位只走一遍。任一相位 handler 不调用 `next()` 即「吞掉」消息，后续相位不再触发；当指令执行掉了的（见下文「指令相位」）同样到此为止。过了 `inbound:command`，网关先把这条交给 `agent.arrive`、等它返回（群里不带来源的话在这里一到就记进聊天记录），再进 `inbound:trigger`。`inbound:trigger` 判定要不要开口并写 `triggerType`（预设了 `immediate` 的真人消息是已定为点名她的，只有指令服务的接着走会这样预设，平台适配器仍不设：不再判要不要开口，禁言期与禁言关键词照查），`inbound:flow` 按禁言、冷却、限速把关（`immediate` 穿透冷却与限速）。`inbound:dispatch` 默认动作是调用 `agent.handleMessage(message)`；agent 不在时带 `source` 的注入留到它回来再交，人说的话在宿主里还有插件在关或在起时等它一阵；`handleMessage` 交回 `'returned'` 的（agent 停下时还没进一轮），等它回来再交同一条。默认实现 plugin-gateway 对房间类别为 `owner-only` 的会话（owner 自己的会话）跳过 `inbound:trigger` 与 `inbound:flow`（插件页「结构性放行」）。
- **出站**：提供 `dispatchOutbound()` 接口，运行 `outbound:dispatch` 钩子链；默认动作是 emit `outbound:message` 给平台 adapter。

## 关键类型

```ts
interface InboundPhaseData {
  message: IncomingMessage;
  metadata: Record<string, unknown>;
  readonly agent: AgentService | undefined;   // 每次读取时取当前的 agent 服务，不在时为 undefined
  chat?: ChatScope;   // 这条入站所在的聊天窗口；带 source 的内部注入没有
  keep(): void;
}
```

四个入站相位的 payload 都是 `InboundPhaseData`，**同一消息在各相位间共享同一对象引用**——可以在 command 相位写入 metadata 让 trigger 读到。中间件就地改消息，不换成别的对象：交给 agent 的 `arrive` 与 `handleMessage` 的都是它（一到就记下的时间戳 `recordedAt` 写在它上面，见 [message-archive](../services/message-archive.md)）；网关在指令相位里处理掉的上面标 `takenAsCommand`，处理完时还没标交接完的标上 `handedOver`（[schema-message](./schema-message.md)）。

`keep` 由不往下走（不调 `next`）而这句话要留在历史里的一方在返回之前调、等它兑现：判下来她不回的，说话的人被封禁的。网关经消息存档的 `archiveIncoming` 记（哪些不落档由它定，见 [message-archive](../services/message-archive.md)）：正在清消息历史的等清完，随清空放掉的与会话删过的不记；存档在重载的等它回来，至多 30 秒，落定了还没有的不记。写不进时网关告警，不拒绝。判定的一方因此不用自己依赖消息存档，也不用管清空与删会话。

`chat` 由网关对没有 `source` 的入站按这个平台适配器的类型声明算一次（`chatScopeOf`），平台服务缺席时按没声明类型算（`private` 与不带类型名的按一对一，其余按多方）；带 `source` 的内部注入没有。回复策略按它的多方标记判生效范围。

网关过了 `inbound:command` 把这条交给 agent 的 `arrive`：群里（有聊天窗口的会话）不带来源的话一到就记进聊天记录，记下的时间戳写在消息的 `recordedAt` 上（schema-message）。之后的相位判定时，这一条与之后到的话已在聊天记录里，读聊天记录当上下文的相位按它截到这一条之前（api-memory 的 `recentBefore`）；IM 房间以外的会话里的话、带来源的注入与没记成的没有 `recordedAt`，读到的照用。这时 agent 不在、派发时它回来了的，先补交一次 `arrive` 再交。

## 指令相位

挂在 `inbound:command` 上的中间件只管拦截：说话的人被封禁、审批的应答，不调 `next`。走到底之后，网关问指令服务这一条是什么（[api-commands](./api-commands.md) 的 `recognize`，没有后果，可以反复问），指令与对意图确认的回复当场执行（`execute`），标上 `takenAsCommand`、不进入后续相位。中间件要分清是不是指令的，等 `next` 返回之后看 `takenAsCommand`。

- **不排队的**（声明了 `immediate` 的指令、对意图确认的回复）：当场执行，不等前面的。
- **排队的**：先等这个会话里排在它前面的都判完（交给了 agent，或被相位挡下、放掉），其中人说的都落定（所在的一轮结束；agent 停下时还没进一轮、交了回来的，等到它回来再交、答完，或回了没有 agent 服务的那句），再等 agent 那里这个会话空闲（[api-agent](./api-agent.md) 的 `idle`），之后重新问一次，在同一拍执行。期间会话删了的（[api-session-manager](./api-session-manager.md) 的 `deletedSince`；这时会话管理不在的不算）不执行。一开始等就定下它的位置：它不记进聊天记录，后到的不再等它记；后到的照常记、照常判，到它的入站处理结束之后才交给 agent。
- **认不出的**（带指令前缀而此刻没有登记）与指令服务不在的：指令服务与指令的登记方随重载撤回登记，此刻认不出不等于没有。宿主里还有插件在关或在起（在重载，或宿主刚启动）时，每动一下再问，认出了等排在它前面的话都交给了 agent 再执行，`/stop` 因此停得下前面那句开的一轮。从头一次要等起至多 30 秒，派发时等 agent 也算在里面；都落定了还认不出的当普通的话。清空消息历史只放掉话（见下文 `clearing`），等着的指令照样执行。
- **普通的话**：不等，当场往下走。指令执行完要接着走的（`CommandContinuation`），换成那段话往下走。

## 按会话保序交出

`inOrder(tails, key, prepare)`：同一个键的各件按调用的先后交付，交回这一件交付的结果。`prepare` 从调用时就开始、各件同时做，做完交回轮到它时要做的那一步；这一步排队：前面几件都做完了（成败不论）、这一件也备好了才做。不同的键互不等待；备的时候或那一步里抛的错以交回的 Promise 拒绝，不拦后面的；没有在途的键不留在 `tails` 里。收到入站的一方（平台适配器、会话服务）用它让同一个会话里收到的按收到的先后交给网关：附件落盘等准备同时做，网关打的到达序号与收到的先后一致。

## 回复策略的生效范围

回复策略三个插件（plugin-trigger-policy、plugin-trigger-laya、plugin-flow-control）共用的一个字段与它的判定：

```ts
/** 「生效范围」字段：插件写 audience: { ...REPLY_AUDIENCE_FIELD, session: { appliesTo: ['room'], prominence: 'common' } } */
const REPLY_AUDIENCE_FIELD: SchemaField;   // select：off 不生效、multiParty 多方房间（默认）、oneToOne 一对一房间、all 全部房间
/** 这个聊天窗口在不在生效范围里 */
function audienceIncludes(audience: string, multiParty: boolean): boolean;
```

生效范围只按聊天窗口的多方标记判，不按平台与类型名：onebot 的频道也是多方房间，默认就受管；WebUI 与终端的会话没有聊天窗口，不在任何生效范围里。参数（冷却、阈值等）是各插件可按会话覆盖的字段，按平台档、平台类型档、场所与会话设（[api-session-settings](./api-session-settings.md)）。

## 聊天窗口

`chatScopeOf` 是入站消息所在聊天窗口的解析：平台取 `message.platform`；类型名与多方标记按这个平台的类型声明解析（api-platform 的 `sessionTypesOf` 与 `resolveSessionType`：不带类型名时，平台声明了多方类型的按其中第一个、多方，没声明或只有一对一类型的按 `private`、一对一；声明里没有的类型名按多方）；目标按多方标记取，多方取 `groupId`、一对一取 `userId`。OneBot 的临时会话在私聊消息上也带群号，所以目标按类型取，不按消息上有没有 `groupId` 取。平台适配器按它算出找或建 IM 房间的地址里的类型名与目标，与会话管理记下的聊天窗口同一口径。

```ts
interface ChatScope {
  platform: string;
  type: string;         // 平台类型名
  multiParty: boolean;  // 安全判断只认它，不认类型名
  targetId: string;     // 多方为群号，一对一为对端账号；消息上没有时为空串
}
function chatScopeOf(
  message: Pick<IncomingMessage, 'platform' | 'sessionType' | 'groupId' | 'userId'>,
  types: readonly SessionTypeDecl[],
): ChatScope;
```

## 窗口键

`windowKey` 拼出聊天窗口的键 `平台:类型:目标`；session-manager 拿它作场所的窗口键（见 [会话管理](../services/session-manager.md) 的「场所」）。键里不含机器人账号：同一个群里几个账号的会话是同一个窗口。平台名与类型名按约定不含 `:`；适配器发出不合约定的名字时，前两段里的 `%` 与 `:` 转义成 `%25`、`%3A`，不同的窗口不会拼成同一个键。目标可以含 `:`（OneBot 频道的目标是 `<频道组>:<频道>`），原样放在最后。`parseWindowKey` 拆键时还原前两段的转义，目标取第二个 `:` 之后的全部，不到三段时返回 undefined。

```ts
function windowKey(window: { platform: string; type: string; targetId: string }): string;
function parseWindowKey(key: string): { platform: string; type: string; targetId: string } | undefined;
```

| 聊天窗口 | 键 |
|---|---|
| OneBot 群 `<群号>` | `onebot:group:<群号>` |
| OneBot 私聊，对端 `<对端>` | `onebot:private:<对端>` |
| OneBot 频道 | `onebot:channel:<频道组>:<频道>` |

会话的出生平台与聊天窗口是会话记录上的字段（`originPlatform`、`originChat`），IM 房间建档时按 `openRoom` 收到的地址记下，读方一律读字段，不从会话 ID 推。

`windowDirSegments` 把窗口键的三段各自转成一个文件夹名，聊天窗口的文件夹就是放窗口文件夹的目录（参考实现里是存储的 `places` 根）下的这三段：

```ts
function windowDirSegments(window: { platform: string; type: string; targetId: string }): [string, string, string];
```

每段按 UTF-16 码元转义：小写字母、数字与连字符原样，别的码元写成 `_` 加四位小写十六进制（`_` 自己是 `_005f`，`.` 是 `_002e`，大写字母也转，汉字一个码元五个字符）；空段写 `_`；整段是 Windows 的保留设备名（`con`、`prn`、`aux`、`nul`、`com0`–`com9`、`lpt0`–`lpt9`）时，第一个字符也写成 `_xxxx`（`con` 是 `_0063on`）。结果只含 `[a-z0-9_-]`（没有分隔符、点与 `..`，没有尾随的点与空格）；可逆（孤立的代理项也是一个码元），所以不同的段不会得出同一个名字；没有大写，所以在不分大小写的卷上也不撞。名字的长度不设上限：要转义的码元多的长段可能超过文件系统单段名字的上限，建文件夹的一方遇到时报错。目标为空的窗口照样有文件夹，按窗口键它们本来就是同一个场所。如 OneBot 群 `<群号>` 是 `onebot/group/<群号>`，频道 `<频道组>:<频道>` 的目标段里冒号写成 `_003a`。

## 服务接口

```ts
interface GatewayService {
  ingressMessage(message: IncomingMessage): Promise<void>;     // 主动注入入站，这条输入落定时返回；带 source 的在 agent 不在时留到它回来再交，gateway 在这期间停下过的等它也回来，期间都不返回。收下时打上到达序号 arrival 与收到的时刻 receivedAt
  dispatchOutbound(message: OutgoingMessage): Promise<void>;   // 出站派发
  clearing(sessionId: string | undefined, clear: () => Promise<boolean>): Promise<void>;   // 清消息历史时，这期间到的输入等清完
  abort(sessionId: string): boolean;                           // 叫停这个会话此刻还没落定的话：不再交给 agent，记进历史
  placed(sessionId: string): Promise<void>;                    // 此刻之前到这个会话的入站都定了位置时落定
}
```

`clearing` 由发起清理的一方在清消息历史时调（第一方是 plugin-commands 的 `/clear`），包着整条清理；`sessionId` 不给即全部会话，`clear` 交回消息历史清成了没有（[api-memory](./api-memory.md) 的 `historyCleared`），它抛的错照样交给调用方、算没清成。从调用到清完，这些会话里还没交给 agent 的输入都先不往历史里写、不交，agent 在不在都一样；调用时已经在判的，判完也等清完。清成了的，比发起清空的那条入站早到的放掉、标上 `cleared`（[schema-message](./schema-message.md)，消息存档据此不把它写回来），不再往下走，也不回没有 agent 服务的那句：人说的与带 `source` 的注入、走到哪一步的都一样，排在没做完的指令后面的、等 agent 回来的、agent 停下时交回来的都算。晚到的与没清成的照到达的先后记、判、交。指令不是历史里的话，早到的也照样执行；它交回来接着走的那段话算话。在处理入站时调的按那条入站认早晚，不在的（那条处理完之后才到点的定时器也算）把调用时已经到了的都算早到。清空途中网关重载过也一样。会话管理在时，整次清空包在它的 `clearing` 里（[api-session-manager](./api-session-manager.md)）：往历史里补写旧消息的一方、agent 停下时还在写的收尾（它的 `betweenClears`）据此与清空错开。在跑的一轮与已交给 agent 的由 agent 的 `clearing`（[api-agent](./api-agent.md)）停下、按住，两样都要调。删会话不用经它：删掉的会话按代号认。

`abort` 由叫停一个会话、连排着的一起放掉的一方调（第一方是 plugin-session-server 的「全部停止」、plugin-subagent 的 `subagent_stop`、plugin-flow-control 的禁言）：调用时这个会话还没落定的话，人说的与带 `source` 的注入、走到哪一步的都一样，不再交给 agent，也不回没有 agent 服务的那句，同 `InboundPhaseData` 的 `keep` 一样记进历史、不带回合 id。排在没做完的指令后面的、等 agent 回来的、agent 停下时交回来的都算。指令照样执行，它交回来接着走的那段话算话；调用之后到的照常。这样记的（叫停之后判下来不回、经 `keep` 记的也算）先等同会话里更早的话落定，历史里照到达的先后；与等存档回来合在一起，从叫停起至多 30 秒，到时存档在就照记。在跑的一轮与已交给 agent 的由 agent 的 `abort`（[api-agent](./api-agent.md)）停下、放掉，两样都要调，agent 在不在都一样。返回这个会话里有没有这样的话，还没认出是不是指令的不算。

`placed` 由往历史里补写旧消息的一方（第一方是 plugin-adapter-onebot 补漏收的消息）写之前调：此刻之前到这个会话的各条入站，记进了聊天记录，或处理到此为止、不一到就记（指令、被挡下、放掉、agent 不在），才落定，先收到的才排得到补的前面。前面的指令跑多久、清空按住多久、等 agent 回来等多久，就等多久；不能在 `betweenClears` 的那一步里等：清空等那一步做完，按住的等清空。

## 事件（EventMap）

```ts
'gateway:phase:done': [{
  phase: string;
  reachedEnd: boolean;      // true=链走到底；false=被 swallow
  durationMs: number;
  sessionId: string;
  platform: string;
}]
```

供遥测插件订阅；订阅方抛错不影响入站处理。

## 典型用法

```ts
import { gateway } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-gateway',
  uses: { gateway, hooks },
  apply({ gateway, hooks }) {
    hooks.use.middleware('inbound:trigger', async (data, next) => {
      if (data.message.triggerType === 'idle') {
        data.metadata.injectedReason = 'idle-followup';
      }
      await next();
    });
    void gateway.use.dispatchOutbound({
      content: '系统通知：xxx',
      sessionId: 'demo',
      source: 'system',
    });
  },
});
```

## 实现者

- [@aalis/plugin-gateway](../plugins/plugin-gateway.md)

## 相关

- 入站消息类型见 [schema-message](./schema-message.md)
- 出站的约定（发出方经 `dispatchOutbound`，适配器监听 `outbound:message`）见 [gateway 服务](../services/gateway.md) 第 7 节的「出站的约定」
