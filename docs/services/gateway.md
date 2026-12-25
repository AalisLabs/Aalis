# gateway 服务

## 1. 定位

`gateway` 是 Aalis 的**消息流编排中枢**：把平台适配器（OneBot / WebUI 等）和 agent 之间的入站 / 出站消息路由统一收口到一条带相位的管道里。

- 服务注册名：`'gateway'`（描述符 `gateway`，消费方经 `gateway.use` 调用）。
- 契约包：`@aalis/api-gateway`（`packages/api-gateway/src/index.ts`）。
- 默认实现包：`@aalis/plugin-gateway`（`packages/plugin-gateway/src/index.ts`）。

它做两件事：

- **入站**：监听 `inbound:message` 事件，按 `INBOUND_PHASE_ORDER` 顺序串行运行 `inbound:command → inbound:trigger → inbound:flow → inbound:dispatch` 四个命名相位；过了 `inbound:command` 先交给 `agent.arrive`、等它返回（群里不带来源的话在这里一到就记进聊天记录，记下的时间戳写在消息的 `recordedAt` 上，见 §2.2），终相 `dispatch` 的默认动作是调用 `agent.handleMessage`。前三相位任一被 swallow（handler 未调用 `next()`）即停止后续调度，消息不交给 `agent.handleMessage`；房间类别为 `owner-only` 的会话（owner 自己的会话）跳过 trigger 与 flow 两个相位，见插件页「结构性放行」（`packages/plugin-gateway/src/index.ts`）。
- **出站**：提供 `dispatchOutbound()`，运行 `outbound:dispatch` 钩子链，默认动作是向 `outbound:message` 事件总线广播，由平台适配器接收并发送（`packages/plugin-gateway/src/index.ts`）。

> core 自身不再绑定任何路由实现：消息路由由网关插件承担，不在 core。最小应用若不加载 gateway，则**没有人**监听 `inbound:message`，消息不会被处理 —— gateway 是路由的必要部件，不存在 core 兜底。

## 2. 契约

来自 `packages/api-gateway/src/index.ts`。

### 2.1 服务接口

```ts
// packages/api-gateway/src/index.ts
export interface GatewayService {
  /**
   * 主动注入一条入站消息（idle-trigger / webui 直发 / 内部自检等）。与 emit('inbound:message') 一样走入站相位链，返回时这条输入
   * 已落定：在相位里被挡下，或交给 agent 之后它所在的一轮结束、它被放掉。带 source 的在 agent 不在时留到它回来再交，gateway 在这期间停下过
   * 的，等它也回来，期间都不返回。收下时打上到达序号与收到的时刻（schema-message 的 arrival 与 receivedAt）
   */
  ingressMessage(message: IncomingMessage): Promise<void>;

  /** 派发一条出站消息，经过 outbound:dispatch 钩子链（脱敏 / 限速 / 审计），默认动作 emit('outbound:message')。 */
  dispatchOutbound(message: OutgoingMessage): Promise<void>;

  /**
   * 清一个会话（不给即全部会话）的消息历史时，由发起清理的一方包着整条清理调；clear 交回消息历史清成了没有。清完之前这些会话里到的
   * 输入都先不记、不判，清成了的放掉比发起清空的那条入站早到的话与宿主注入（指令照样执行），其余的按到达的先后处理。会话管理在时包在它的
   * clearing 里
   */
  clearing(sessionId: string | undefined, clear: () => Promise<boolean>): Promise<void>;

  /**
   * 叫停这个会话此刻还没落定的话与宿主注入：不再交给 agent，经消息存档记进历史（指令照样执行，之后到的照常）。已交给 agent 的由它的
   * abort 停，两样都要调。返回有没有这样的话
   */
  abort(sessionId: string): boolean;

  /** 此刻之前到这个会话的各条入站都定了位置时落定：记进了聊天记录，或处理到此为止、不一到就记。往历史里补写旧消息的一方写之前等它 */
  placed(sessionId: string): Promise<void>;
}
```

契约包导出服务描述符 `gateway = defineService<GatewayService>('gateway')`（`packages/api-gateway/src/index.ts`），服务类型随描述符携带，不经 declaration merging。插件在 `uses` 里声明 `gateway` 后，`gateway.use` 推断为 `GatewayService`；按字符串名动态查询（`services.use.get('gateway')`）不带类型。

### 2.2 入站相位常量与相位数据

```ts
// packages/api-gateway/src/index.ts
export const INBOUND_PHASE = {
  COMMAND:  'inbound:command',  // 中间件先拦（封禁、审批的应答），默认动作问指令服务：指令与意图确认的回复当场执行
  TRIGGER:  'inbound:trigger',  // 要不要开口：禁言关键词/点名识别/判定（生效的触发插件，如 plugin-trigger-policy）
  FLOW:     'inbound:flow',     // 节流硬闸：禁言/冷却/限速（plugin-flow-control）
  DISPATCH: 'inbound:dispatch', // 默认派发到 agent.handleMessage（plugin-gateway 提供默认动作）
} as const;

export const INBOUND_PHASE_ORDER = [
  INBOUND_PHASE.COMMAND, INBOUND_PHASE.TRIGGER, INBOUND_PHASE.FLOW, INBOUND_PHASE.DISPATCH,
] as const;
export type InboundPhase = (typeof INBOUND_PHASE_ORDER)[number];
```

每个相位对应一个命名 hook 键，相位间数据由同一对象引用传递：

```ts
// packages/api-gateway/src/index.ts
export interface InboundPhaseData {
  message: IncomingMessage;
  metadata: Record<string, unknown>;
  /** 当前可用的 agent 服务（不在时为 undefined），每次读取时取当前的：相位之间与中间件等待期间可能换人 */
  readonly agent: AgentService | undefined;
  /** 这条入站所在的聊天窗口；带 source 的内部注入没有 */
  chat?: ChatScope;
  /** 不往下走而这句话要留在历史里的一方在返回之前调、等它兑现：经消息存档记下，与清空、删会话、存档重载错开 */
  keep(): Promise<void>;
}
```

网关过了指令相位把这条交给 agent 的 `arrive`，群里（有聊天窗口的会话）不带来源的话在这里记进聊天记录，记下的时间戳写在消息的 `recordedAt` 上（schema-message）；IM 房间以外的会话里的话、带来源的注入与 agent 不在时没有；agent 在派发时才回来的，先补交一次 `arrive` 再交。之后的相位判定时，这一条与之后到的话已在聊天记录里：读聊天记录当判定上下文的一方按 `recordedAt` 截到这一条之前（api-memory 的 `recentBefore`，plugin-trigger-laya 这样做）。网关在等收录之前排队，未收录的消息在收尾时交出位置。同一个会话交给 agent 的先后照到达顺序：`arrive` 等前面的消息都定了位置（记进了聊天记录；没记的到交给 agent 为止；在指令相位里处理掉的，排队的指令到它开始等前面的为止，别的到这次入站处理结束为止），`inbound:dispatch` 等排在它前面的都判完（被相位挡下、处理出错、放掉，或调了 `handleMessage`），别的会话不等。指令怎么认、怎么等见 [api-gateway 的「指令相位」](../api/api-gateway.md#指令相位)。读历史的一方据此只按位置截：一轮第一条输入之前到的话在它交给 agent 时都已判完（schema-message 的 `placeOf`、`afterCut`）。处理到此为止时（被相位挡下、放掉、交给 agent 的那一轮结束）还没标交接完的，网关在消息上标交接完的时刻（`handedOver`），交给 agent 的在它进通道时已标上。

相位 hook 与出站 hook 经 declaration merging 注入 `@aalis/api-hooks` 的 `HookContextMap`（`packages/api-gateway/src/index.ts`）：四个 `inbound:*` 相位载荷均为 `InboundPhaseData`；`outbound:dispatch` 载荷为 `{ message: OutgoingMessage; metadata: Record<string, unknown> }`。

### 2.3 遥测事件

```ts
// packages/api-gateway/src/index.ts —— 注入 EventMap
'gateway:phase:done': [data: {
  phase: string;
  reachedEnd: boolean;   // true=往下走；false=某 handler 未调用 next() 终止了链，或当指令执行掉了
  durationMs: number;
  sessionId: string;
  platform: string;
}];
```

对主流程零侵入：observer 异常不影响入站处理；遥测插件可订阅它统计各相位耗时 / swallow 率 / 消息流转路径。

### 2.4 消息载体类型（来自 `@aalis/schema-message`）

gateway 不持有消息类型，只搬运。`IncomingMessage` / `OutgoingMessage` 与相关事件签名（`inbound:message` / `outbound:message` 等）都定义在 `packages/schema-message/src/index.ts`。适配器需要填充的就是这两个结构，详见下文「写一个适配器」与 `concepts/message-llm-pipeline.md`。

## 3. 谁提供 / 谁消费

**提供方（唯一）**：`@aalis/plugin-gateway`（`packages/plugin-gateway/src/index.ts`，`provide.use(gateway, service)`）。required `events` 与 `hooks`（由 `@aalis/plugin-events` 与 `@aalis/plugin-hooks` 提供，缺少时本插件停在 pending）；完整依赖见 [包清单](../../packages/plugin-gateway/package.json) 的 `aalis.service`。没有 agent 时仍可处理出站、运行钩子链，dispatch 对人说的话回一条系统提示，带 `source` 的注入留到 agent 回来再交；会话管理用来在相位之前收录入站、交给 agent 之前比代号（见 §4），也与 authority 一起判房间类别做结构性放行；会话管理不在时全部照常走，authority 不在时没有人是 owner。她发进房间的消息没有适配器接手时，网关经消息存档记一条投递失败、记完才返回（见 [plugin-gateway](../plugins/plugin-gateway.md) 的「没有适配器接手」），存档或会话管理不在时不记。

**消费方分两类：**

- **直接调服务（`gateway.use`）** —— 主要是 agent 自己回话，外加主动注入消息的系统侧触发器：
  - `packages/plugin-agent/src/index.ts`：**主出站流** —— agent 生成回复后先看 `gateway.present`，再 `gateway.use.dispatchOutbound(message)` 把出站消息交给 gateway 运行出站钩子链（缺失时回退 `events.use.emit('outbound:message', message)`，中间件链被跳过）。
  - `packages/plugin-trigger-policy/src/idle-scheduler.ts`：idle 触发，`gateway.use.ingressMessage(msg)`（gateway 是 trigger-policy 的必需依赖，缺席的瞬间放弃这次注入）。
  - `packages/plugin-commands/src/index.ts`：指令结果与意图确认的提示经 `gateway.use.dispatchOutbound` 回到会话（反过来，网关经 `commands` 服务认与执行指令，可选）；清消息历史的 `/clear` 把整条清理交给 `gateway.use.clearing`。
  - `packages/plugin-session-server/src/background.ts`（全部停止）、`packages/plugin-subagent/src/subagents.ts`（`subagent_stop`）、`packages/plugin-flow-control/src/index.ts`（禁言）：叫停一个会话时，agent 的 `abort` 之外再调 `gateway.use.abort(sessionId)`，放掉还没交给 agent 的。
- **注册到相位 hook（不经服务接口；hook 键后期绑定，注册与 gateway 的加载先后无关）** —— 各中间件占据一个语义相位：
  - `plugin-authority`（吞掉被封禁的人的话）、`plugin-chat-approval`（回审批的消息）→ `INBOUND_PHASE.COMMAND`
  - 触发插件（`plugin-trigger-policy` 等，只有 `trigger` 服务选中的那一家判定）→ `INBOUND_PHASE.TRIGGER`
  - `plugin-flow-control` → `INBOUND_PHASE.FLOW`
  - `plugin-session-server`（叫到她的别的话把在等的审批卡按拒绝结算，不截下）→ `INBOUND_PHASE.COMMAND` 与 `INBOUND_PHASE.FLOW`

**平台适配器不调网关的接口、也不注册相位**：它与网关之间只经事件总线，往上发 `inbound:message`、监听 `outbound:message`（会话向会话管理取，见 §5）。例如 `@aalis/plugin-adapter-onebot`（提供 `platform`，`packages/plugin-adapter-onebot/src/index.ts`）在多处 `events.use.emit('inbound:message', {...})`，并 `events.use.on('outbound:message', ...)` 发送。这种「适配器与网关只经事件总线交互，gateway 接管编排」是有意的解耦：适配器不调 gateway 的接口，加载顺序也无所谓（事件是后期绑定的）。但交出的入站只有 gateway 收，它不在时消息没人收：QQ 适配器把 `gateway` 写进 `uses` 声明成必需、不调用，网关不在的那段时间跟着停下。

## 4. 写一个 provider（替换 gateway 实现 —— 少见）

通常你不需要重写 gateway；默认实现已覆盖四个入站相位、结构性放行与出站钩子链。仅当你要替换整套编排策略时才自己 provide `gateway`。

**最小必须实现**：`ingressMessage`、`dispatchOutbound`、`clearing`、`abort` 与 `placed` 五个方法 + 监听 `inbound:message` 把消息送入 `ingressMessage`，收下时在消息上写 `arrival` 与 `receivedAt`，在指令相位里处理掉的写 `takenAsCommand`（schema-message）：平台适配器据它们认出哪些收到过，不写的话漏收的消息补错。随清空放掉的写 `cleared`：不写的话，已经交给消息存档、还排着没写的一句会写回刚清空的历史。**可选但强烈建议**：保留相位调度与 `gateway:phase:done` 遥测，否则 `plugin-authority`、`plugin-flow-control` 等相位插件会失效；保留结构性放行，否则 owner 自己的会话会被触发判定与流控挡住；她发进房间的消息没有适配器接手时记一条投递失败（schema-message 的 `OutboundDeliveryFailed`），否则刷新之后会话服务的历史与她下一轮都以为这条发出去了。

会话管理在场时，网关收到消息就按 [api-session-manager](../api/api-session-manager.md) 的 `generationOf` 记下会话代号，再等 `recordInbound` 收录。收录会等新房间建档落定，交回 `false` 时网关放掉这条消息。网关在每个前置相位之前、交给 agent 的 `arrive` 和 `handleMessage` 之前都按记下的代号判收到之后会话删没删过（契约的 `deletedSince`），删过就停止处理，不回兜底提示；判的时候会话管理不在（如它重载的空档）的照常往下走，排队的指令也照常执行。这样，收录期间开始删除的会话不会再因这条消息建立判定状态或排定时器。按固定 id 建档的会话从开始删除那一步起就换了代号，删除期间才到的消息带着新代号，等删除完成后照常处理。

交给 agent 的 `arrive`（[api-agent](../api/api-agent.md)，会话没删过的才交，等它返回）、同一个会话的排队与补标交接完照 §2.2 做。不调 `arrive` 的话群里的话要等进了一轮、被吞掉或被放掉才记进聊天记录，聊天记录按落定的先后排，读聊天记录的触发判定也拿不到截断点（消息不带 `recordedAt`）。不排的话带图的一句在判定里等识别时，后到的话先交给 agent，她收到的先后与聊天记录相反；读历史的一方按位置截也就不成立，排着、还在判定的话会进上文或被压进摘要。指令相位走到底之后认与执行指令（[api-gateway 的「指令相位」](../api/api-gateway.md#指令相位)）：没有这一步，指令都当普通的话交给她；排队的不等前面的，指令会越过前面还在判定、还在跑的话先执行；认不出的不等登记方回来，agent 重载时敲的 `/stop`、`/model` 当普通的话交给她；等过之后不重新问、问与执行隔了等待，执行时登记可能已经撤回。`keep()`（也是必填项）替判定的各方记进历史：不等在清的清完就记的话，清空途中说的那句随后被一起清掉；不管清空放掉没有的话，清掉的又写回来。不补标交接完的话没交给 agent 的（被相位挡下的）在收到它的写入方眼里一直在路上，附件清理时不删。`clearing` 要包着会话管理的 `clearing`（[api-session-manager](../api/api-session-manager.md)，它在时）：不包的话，平台适配器补写漏收的消息、agent 停下时的收尾与清空不再互相等，清掉之前的又写回刚清空的历史。清完之前，这些会话里过了指令相位的都等着，不交给 `arrive`、不进触发判定：先记下的话随后被一起清掉，历史里就少了清空之后说的那句。清成了的，比发起清空的那条早到的话都放掉（指令照样执行）：不放的话，排在一条没做完的指令后面的一句，指令做完又开一轮、又写回刚清空的历史。看到没有在清的与交给 agent 要在同一拍：隔一拍的话，这中间开始的清空不知道有这一条。agent 不在时、会话正在清消息历史时带 `source` 的注入要留着，之后再交、同一个会话里按到达的先后，清成了的同样放掉早到的，`handleMessage` 返回 `'returned'` 的（人说的话也会）也一样：定时任务投递之前就记成执行过，后台任务结束只通知一次，丢掉的没有谁会再说一遍。`abort` 要够得到这些留着的、等着的与还在判定的话，放掉的记进历史：做成空方法的话，agent 重载时按「全部停止」、设禁言，它回来照样把排着的一件件做下去。

`package.json` 的 `aalis.service` 与源码的 `uses`、`provide.use` 发布的服务**双源必须同步**（参考默认实现 `packages/plugin-gateway/package.json` 的 `aalis.service.provides: ['gateway']` + `required: ['events', 'hooks', 'logger', 'provide']` + `optional: ['agent', 'authority', 'commands', 'i18n', 'message-archive', 'platform', 'session-manager']`；另必需 `services`，按宿主记各会话的队与留着的注入，与 `plugins`，等 agent、指令的登记方与消息存档时看宿主动过没有、还有没有插件在关或在起）：

```jsonc
// package.json（与下方骨架的 uses 对应）
{
  "keywords": ["aalis", "aalis-plugin"],
  "aalis": {
    "service": {
      "provides": ["gateway"],
      "required": ["events", "hooks", "provide"],
      "optional": ["agent", "commands", "message-archive", "session-manager"]
    }
  }
}
```

骨架用到的描述符来自 `@aalis/api-agent`、`@aalis/api-commands`、`@aalis/api-gateway`、`@aalis/api-hooks`、`@aalis/api-message-archive` 与 `@aalis/api-session-manager`，六者都须写进 `dependencies`。

可编译最小骨架（与默认实现同构，仅留主干）：

```ts
import { agent } from '@aalis/api-agent';
import { commands } from '@aalis/api-commands';
import { events } from '@aalis/api-events';
import { gateway, INBOUND_PHASE, INBOUND_PHASE_ORDER } from '@aalis/api-gateway';
import type { GatewayService, InboundPhaseData } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { messageArchive } from '@aalis/api-message-archive';
import { deletedSince, sessionManager } from '@aalis/api-session-manager';
import { definePlugin, optional, provide } from '@aalis/core';
import type { IncomingMessage, OutgoingMessage } from '@aalis/schema-message';

export default definePlugin({
  name: '@aalis/plugin-gateway',
  uses: {
    provide,
    events,
    hooks,
    agent: optional(agent),
    commands: optional(commands),
    messageArchive: optional(messageArchive),
    sessionManager: optional(sessionManager),
  },
  apply({ provide, events, hooks, agent, commands, messageArchive, sessionManager }) {
    // 各会话的队尾：placed 在它和前面的都定了位置（记进了聊天记录；没记的交给了 agent、是排队的指令、开始等前面的，或这次入站处理
    // 结束）时落定，handed 在它与排在它前面的都判完时落定：被挡下的一条自己不等前一条，后到的等它时一并等到更前面的（参考实现
    // 另按宿主记，网关重载时在途的旧处理与新到的排在同一条队里）
    const lines = new Map<string, { placed: Promise<void>; handed: Promise<void> }>();
    function enqueue(sessionId: string) {
      let place!: () => void;
      let judged!: () => void;
      const before = lines.get(sessionId);
      const mine = {
        placed: new Promise<void>(r => (place = r)).then(() => before?.placed),
        handed: new Promise<void>(r => (judged = r)).then(() => before?.handed),
      };
      lines.set(sessionId, mine);
      void mine.handed.then(() => {
        if (lines.get(sessionId) === mine) lines.delete(sessionId);
      });
      const hand = () => {
        place();
        judged();
      };
      return { before, place, hand };
    }

    async function dispatchOutbound(message: OutgoingMessage): Promise<void> {
      const data = { message, metadata: {} as Record<string, unknown> };
      await hooks.use.run('outbound:dispatch', data, async () => {
        await events.use.emit('outbound:message', data.message);
      });
    }

    async function processInbound(message: IncomingMessage): Promise<void> {
      const { before, place, hand } = enqueue(message.sessionId);
      try {
        const generation = sessionManager.present ? sessionManager.use.generationOf(message.sessionId) : undefined;
        // 会话管理说不往下交的（删除之前的一代、建档没能落盘）放掉
        if (sessionManager.present && !(await sessionManager.use.recordInbound(message))) return;
        // 收到之后会话删过；此刻会话管理不在的不算
        const superseded = () =>
          sessionManager.present && deletedSince(sessionManager.use, message.sessionId, generation);
        const data: InboundPhaseData = {
          message,
          metadata: {},
          // 相位之间与中间件等待期间 agent 都可能换人，交接时取当前服务
          get agent() {
            return agent.present ? agent.use : undefined;
          },
          // 不往下走而要留在历史里的一方调它，只登记，没走到底才记
          keep: () => {
            keep = true;
          },
        };
        let keep = false;
        // 指令相位的默认动作：指令与意图确认的回复当场执行。真实实现里认不出的、指令服务不在的，宿主还没落定时等它动一下再问
        const command = async () => {
          const ask = () => (commands.present ? commands.use.recognize(message) : 'unknown');
          if (ask() === 'queued') {
            // 排队的：定下位置，等前面的都判完、agent 那里这个会话空闲，会话没删过才执行；等过了要重新问
            place();
            await before?.handed;
            await data.agent?.idle(message.sessionId);
            if (superseded()) return;
          }
          const kind = ask();
          if (kind !== 'talk' && kind !== 'unknown' && (await commands.use.execute(message))) message.takenAsCommand = true;
        };
        for (const phase of INBOUND_PHASE_ORDER.filter(p => p !== INBOUND_PHASE.DISPATCH)) {
          if (superseded()) return;
          const isCommand = phase === INBOUND_PHASE.COMMAND;
          const reachedEnd = await hooks.use.run(phase, data, isCommand ? command : undefined);
          if (!reachedEnd || message.takenAsCommand) {
            if (isCommand) message.takenAsCommand = true;
            // 真实实现里先等前面的都定了位置、在清的清完、存档回来，随清空放掉的不记，写不进只告警
            if (!reachedEnd && keep && messageArchive.present) await messageArchive.use.archiveIncoming(message);
            return;
          }
          // 过了指令相位：等前面的消息都定了位置再交给 agent 记下这一条（群里的话一到就记），记完再判要不要回
          if (isCommand) {
            await before?.placed;
            if (superseded()) return;
            await data.agent?.arrive(data.message);
            if (data.message.recordedAt !== undefined) place();
          }
        }
        // 前面的都判完才交给 agent
        await before?.handed;
        await hooks.use.run(INBOUND_PHASE.DISPATCH, data, async () => {
          if (superseded()) return;
          // 调了就算判完：agent 按调用的先后交进通道，handleMessage 在这一轮结束之后才返回。真实实现里 agent 不在时人说的话先等它
          // 一阵、等不到回一句兜底，带 source 的留着、等它回来再交；handleMessage 交回 'returned'（agent 停下时还没进一轮）的一样
          const handled = data.agent?.handleMessage(data.message);
          hand();
          await handled;
        });
      } finally {
        hand();
        message.handedOver ??= Date.now();
      }
    }

    events.use.on('inbound:message', msg => {
      void processInbound(msg);
    });

    const service: GatewayService = {
      ingressMessage: msg => processInbound(msg),
      dispatchOutbound,
      // 真实实现里清完之前，这些会话里到的话先不记、不判，带 source 的注入留着、清成了的放掉早到的
      clearing: async (sessionId, clear) => {
        await (sessionManager.present ? sessionManager.use.clearing(sessionId, clear) : clear());
      },
      // 真实实现里放掉这个会话还没落定的话、记进历史，交回有没有这样的话
      abort: () => false,
      // 真实实现里等这个会话排着的都定了位置
      placed: async () => {},
    };
    provide.use(gateway, service);
  },
});
```

> `provide.use` 无需传 priority —— gateway 一般是单提供方。同名竞争时消费方选中哪一家按 `本插件偏好 > 全局偏好 > priority > 位次`；细节见 `concepts/service-model.md`。

## 5. 写一个平台适配器（最常见）

平台适配器是「适配器如何插入」的答案。它不实现 `gateway`，收发不调它的接口（补漏收的消息时等 `placed`），只提供 `platform`，与事件总线交互；交出的入站只有 gateway 收，把 `gateway` 写进 `uses` 声明成必需，网关不在时适配器跟着停下，不让入站没人收：

- **入站**：经会话管理按地址找或建会话、等它落定，再把平台原始消息映射成带这个会话 id 的 `IncomingMessage`，`events.use.emit('inbound:message', msg)`；取会话的做法、哪些放掉与 `sessionManager` 要声明成必需见 [platform 的会话 ID 约定](platform.md#会话-id-约定)。gateway 会自动接管相位链；适配器**不要**自己做指令/流控/触发判定（这些是相位插件的职责，参考 `packages/plugin-adapter-onebot/src/index.ts` 注释「适配器不再做流控/触发判定」）。
- **出站**：`events.use.on('outbound:message', msg)`，按会话记下的地址（api-session-manager 的 `roomAddressOf`）认领属于自己平台的消息再发送，平台适配器的 `canHandle` 用同一个判定（`packages/plugin-adapter-onebot/src/index.ts`）。

```ts
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { platform } from '@aalis/api-platform';
import { roomAddressOf, sessionManager } from '@aalis/api-session-manager';
import { definePlugin, provide } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example',
  // gateway 只声明、不调用：交出的入站只有它收
  uses: { provide, events, gateway, sessionManager },
  apply({ provide, events, sessionManager }) {
    const ownsRoom = (sid: string) => roomAddressOf(sessionManager.use.getSession(sid))?.platform === 'myplat';
    provide.use(platform, {
      adapterName: 'MyPlat',
      platform: 'myplat',
      getConnections: () => [],
      canHandle: ownsRoom,
      async sendMessage() {},
    });
    events.use.on('outbound:message', async msg => {
      if (!ownsRoom(msg.sessionId)) return;
    });
  },
});
```

> 想从系统侧（非用户消息）主动喂入一条消息（idle / 定时 / 自检），先看 `gateway.present` 再调 `gateway.use.ingressMessage(msg)`，或 `events.use.emit('inbound:message', msg)`（plugin-scheduler 的写法）。两者都由 gateway 插件走完整入站相位链；gateway 缺席时两者都无人处理（见 §8），emit 不能当作 gateway 缺席时的回退。系统侧注入要设置 `source`（见 §7）。

## 6. 标准消费方式

- **业务句柄是活的**：`gateway.use` 的选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。
- **gateway 视为可选依赖时给出回退**：plugin-agent 把 gateway 声明为 `optional`，出站时 `gateway.present ? gateway.use.dispatchOutbound(msg) : events.use.emit('outbound:message', msg)`，缺席时记一条 warn 后走事件总线（`packages/plugin-agent/src/index.ts`）。若插件**必须**调用 gateway 才有意义，则写成 `uses required: ['gateway']`（如 plugin-commands 靠它回送指令结果与确认提示，`packages/plugin-commands/src/index.ts`），gateway 缺席时插件停在 pending、不激活。只注册相位 hook 不需要依赖 gateway。
- **注册相位 = 用 `hooks.use.middleware(INBOUND_PHASE.X, (data, next) => ...)`**：洋葱模型，`await next()` 放行进入后续相位；**不调用 `next()`** 即「我已处理」，整条入站管道立即停止、不交给 `agent.handleMessage`（`packages/plugin-chat-approval/src/index.ts`）。每条消息只调一次；指令相位里要分清这一条是不是指令的，等 `next()` 返回之后看 `message.takenAsCommand`。相位内多个 handler 按登记方的位次执行（插件按实例 id，同一插件按登记先后），无需优先级数字。`hooks.use.middleware` 签名见 `packages/api-hooks/src/index.ts`（`Hooks`）。
- **错误边界**：默认实现把 `processInbound` / `dispatchOutbound` 整体 try/catch 并降级为 `logger.use.warn`（`packages/plugin-gateway/src/index.ts`）—— 单条消息出错不拖垮总线。你的相位 handler 也应自行兜底，别让异常冒泡出相位链。

## 7. 能力 / 风险 → 影响

- **出站的约定**：发出方经 `dispatchOutbound()` 发出站消息，走 `outbound:dispatch` 钩子链（脱敏、限速、审计等中间件挂在这里），默认动作 emit `outbound:message`；平台适配器监听 `outbound:message` 接收最终发送指令（它是链尾）。以网关为可选依赖的发出方在网关不在时直接 emit `outbound:message`（见 §6 的回退），这条路不经钩子链（`packages/api-gateway/src/index.ts`）。
- **COMMAND 相位与在跑的一轮**：`inbound:command` 排在最前。指令意图确认的回复（发出者本人在同一会话的下一条消息）在这里当场结算、不进入后续相位，**不会**被当成输入插进这个会话在跑的一轮（`packages/plugin-commands/src/index.ts`）。若你新增相位插在 COMMAND 之前并 swallow 消息，会破坏这一语义。人在回路确认机制本身见 `concepts/security-model.md` 与 `plugins/plugin-authority.md`。
- **代谁执行用 `people` 而非 `userId`**：系统侧触发器（scheduler / 工作流等）投递的 `IncomingMessage` 应填 `people: [{ platform, userId }, …]`，表示「AI 代谁执行」，没有人的写 `[]`；agent 拼工具调用上下文的这一轮的人时优先用 `people`，权限服务按名单里各人此刻的等级裁决，避免提权（`packages/schema-message/src/index.ts`）。`people` 不能由 LLM 在工具入参里自由指定。
- **`source` 标识系统侧注入**：闲置触发、定时任务、工作流等触发器投递的消息必须设置 `IncomingMessage.source`；平台适配器投递真人消息**不得**设置。带 `source` 的消息被视为内部注入：不经触发策略（不计数、不改写 `triggerType`），不过回复后冷却，不过指令解析（声明了 `ownerApproved` 的除外，见 [注入的文字不执行指令](../concepts/security-model.md#注入的文字不执行指令)），禁言与限速照常生效；受众只有 owner 的会话除外，它们跳过整个流控相位（plugin-gateway 的[结构性放行](../plugins/plugin-gateway.md#结构性放行)）。带 `source` 的输入在 agent 里各自成一轮，不与别的输入叠加，注入方的来源应当标识发送方（`packages/schema-message/src/index.ts`）。
- **到达序号**：每条入站在所有相位之前打一个这次运行内递增的到达序号（`IncomingMessage.arrival`，网关重载过也接着数），被指令相位吞掉的也有。网关据它认哪些比一次清空早到，此外只用于日志关联：触发插件的判定行、流控与网关的吞噬行、网关排进会话的队与判完了等前面的话两行、media 识图结束与识别失败的告警行、agent 每条输入的去向与回合结束行都带 `#序号`。网关的两行是 debug：等收录之前排进会话的队时一行（`排进会话的队 #序号: session=…`，不带相位）；判完之后前面还有没判完的、真的要等时一行（`[inbound:dispatch] 判完了，等前面的话 #序号: session=…`），不用等的不记。不落库、不进模型。
- **`ingressMessage` 在这条输入落定时返回**：注入方（工作流的 agent 节点、子代理的追问）据此知道它没开轮：返回时还没认到这一轮的结局，就是在相位里被挡下或被放掉。带 `source` 的在 agent 不在时由网关留着，它回来（网关自己也停下过的，等两者都在）交出、落定之后才返回；不想等的注入方自己先看 agent 在不在。
- gateway 自身不碰 storage / 网络出口；附件落盘、经 SSRF 守卫取网址（网络服务的 `fetchUntrusted`）等是适配器与 media 层的事，见 `concepts/storage-uri-grammar.md` / `concepts/security-model.md`。

## 8. 边界与注意事项

- **没有 core 兜底路由**：core 不注册 `inbound:message` 监听，路由完全由 gateway 插件承担。不加载 gateway 时 `inbound:message` 无人消费，消息被静默丢弃，应把 gateway 视为必需件。
- **相位顺序是单一真相，只在 `@aalis/api-gateway` 改**：默认实现用 `INBOUND_PHASE_ORDER.filter(p => p !== DISPATCH)` 推导前置相位（`packages/plugin-gateway/src/index.ts`）。新增相位**只**改 `@aalis/api-gateway` 的常量数组，调度方零改动；不要在自己插件里硬编码相位顺序。
- **`ingressMessage` 走内部路径而非再 emit**：默认实现里 `ingressMessage` 直接调 `processInbound`，刻意避免「emit → 自己监听 → 再处理」的事件总线递归歧义（`packages/plugin-gateway/src/index.ts`）。你若重写 gateway 应保持这一点。

## 9. 交叉链接

- 服务模型 / 同名竞争 / DI 选择规则：`concepts/service-model.md`、`core/service.md`
- 业务句柄是活的、提供者重载：`concepts/lazy-service-access.md`
- 双源 manifest（`package.json aalis.service` vs definePlugin）：`concepts/manifest-metadata.md`
- 消息载体类型与端到端流水线：`concepts/message-llm-pipeline.md`（`IncomingMessage` / `OutgoingMessage` 在 `@aalis/schema-message`）
- 确认 / 人在回路 / 授权：`concepts/security-model.md`、`plugins/plugin-authority.md`
- 相位 hook / 洋葱中间件机制：`api/api-hooks.md`、`packages/api-hooks/src/index.ts`、`packages/plugin-hooks/src/index.ts`
- 存储 URI 文法（适配器附件落盘相关）：`concepts/storage-uri-grammar.md`
