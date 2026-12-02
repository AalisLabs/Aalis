# platform 服务（平台适配器）

## 1. 定位

`platform` 是 Aalis 的**平台抽象服务**：每个聊天/终端平台（OneBot、CLI、WebUI、Telegram、Discord……）实现一个 `PlatformAdapter` 并以服务名 `platform` 注册。它统一了「查询连接状态 / 按 sessionId 发消息 / 调平台原生 API / 自报机器人身份」这几件事，使核心与其它插件无须知道具体平台细节。

- 服务注册名（DI key）：`'platform'` —— `platform.use` 打到本插件选中的那一家，`platform.list()` 列出全部（**多 adapter 并存是常态**）。
- 契约包：`@aalis/api-platform`（`packages/api-platform/src/index.ts`）。
- 该契约包**既是 runtime 服务契约也带聚合/路由 helper 纯函数**：`PlatformAdapter` 接口是要 `provide.use(platform, …)` 注册的真实服务；而 `getPlatform*` / `resolvePlatformBySession` / `sendPlatformMessage` / `callPlatformAction` 等是消费方应优先使用的纯函数 helper（传 `caps.platform` 即可，没有 entry、无自递归隐患，取代了历史上的 `PlatformRouter` facade，见 `src/index.ts`）。

> 关键认知：**`platform` 是天然的多实例服务**。同时跑 CLI + OneBot 时，`'platform'` 名下有两个 entry。消费方几乎从不用 `platform.use` 打「选中的那一家」，而是用 helper 按 `platform` 名或按 `sessionId` 路由到正确的 adapter。

## 2. 契约

### 核心接口 `PlatformAdapter`（`src/index.ts`）

```ts
export interface PlatformAdapter {
  adapterName: string;                       // 显示名，如 'OneBot' / 'CLI'
  platform: string;                          // 平台标识，如 'onebot'/'cli'/'webui'
  sessionTypes?: readonly SessionTypeDecl[]; // 平台类型：类型名与一对一还是多方；不声明的平台整个算一个一对一类型 private

  getConnections(): PlatformConnection[];    // 必须：当前所有连接快照
  sendMessage(                               // 必须：向某 sessionId 发纯文本
    sessionId: string,
    content: string,
    options?: { skipSplit?: boolean },
  ): Promise<void>;

  canHandle?(sessionId: string): boolean | Promise<boolean>;        // 路由用，见下
  getSelfIdentity?(sessionId?: string): PlatformSelfIdentity | undefined;  // 自报机器人身份
  callAction?(sessionId: string, action: string, params: Record<string, unknown>): Promise<unknown>; // 平台原生 API
}
```

### 重要类型

`PlatformConnection`（`src/index.ts`）——单条连接状态：`id` / `platform` / `selfId?` / `selfNickname?` / `status: 'online'|'offline'|'connecting'` / `detail?: Record<string, unknown>`。

`PlatformSelfIdentity`（`src/index.ts`）——机器人自身身份，用于 prompt 注入与归档：`platform` / `selfId?` / `nickname?`。

helper 返回的条目是 core 的 `ProviderEntry<PlatformAdapter>`：`use`（这个 adapter 的业务句柄）、`id`（插件实例 id，即 contextId），另有 `label?` / `priority` / `selected`。

`SessionTypeDecl`（`src/index.ts`）——平台类型：`name`（类型名，非空、不含 `:`、不是 `*`，与窗口键 `平台:类型:目标` 的第二段同一套写法）/ `label?`（给人看的显示名，可以是文字对象；界面按读者语言显示，写给模型的会话类型与召回片段的位置取原文；不给时写类型名）/ `multiParty`（多方为 true，一对一为 false）。类型名由平台自定，消息在 `IncomingMessage.sessionType` 上带它。

### 聚合 / 路由 helper（纯函数，第一参是 `Pick<ServiceSelection<PlatformAdapter>, 'list'>`）

第一参传 `caps.platform` 即可：helper 只调它的 `list()`，每次调用重新枚举。只在部分 adapter 里找时，给一个只列它们的 `{ list }`。要条目本身直接用 `caps.platform.list()`。

| helper | 作用 |
| --- | --- |
| `getPlatformAdapters(source)` | 枚举所有 adapter（`list()` 各条的 `use`） |
| `getPlatformNames(source)` | 枚举所有平台名（`adapter.platform` 去重） |
| `aggregatePlatformConnections(source)` | 聚合所有连接 |
| `aggregatePlatformDetails(source)` | 聚合展示详情（每项 `{ adapterName, platform, contextId, connections }`，`contextId` 取条目的 `id`） |
| `getPlatformSelfIdentity(source, platform, sessionId?)` | 按平台名取自身身份；同平台装了多个实例时，取第一个认得这个会话的实例给出的身份 |
| `sessionTypesOf(adapter)` | 平台的类型：声明的条目；没声明（没写、空列表，或平台没有适配器）时为 `[{ name: 'private', multiParty: false }]` |
| `resolveSessionType(types, name)` | 按平台的类型解析消息带的类型名：不带类型名时，声明里有多方类型的按其中第一个、多方，只有一对一类型的按第一个，没声明的按 `private`、一对一；声明里有的按声明；声明里没有的按多方并标出 `undeclared`。解析到声明的类型时带上它的 `label` |
| `sessionTypeLabel(source, platform, type)` | 平台类型的显示名：这个平台各适配器声明里这个类型的 `label`；平台不在、类型没声明或没给显示名时为 `undefined`，调用方写类型名 |
| `resolvePlatformBySession(source, sessionId, logger?)` | 按 sessionId 找接管它的 adapter 条目（`ProviderEntry<PlatformAdapter>`，`use` 是那个 adapter，`id` 是插件实例 id；按 `canHandle`，没实现的不认领），按 `list()` 的顺序取第一个认领者；`canHandle` 抛错按不认领，经 `logger` 告警 |
| `sendPlatformMessage(source, sessionId, content, options?)` | 按 sessionId 路由发文本（无 adapter 接管则抛错，见下） |
| `callPlatformAction(source, sessionId, action, params)` | 按 sessionId 路由调原生 action（无 adapter 接管、或 adapter 不支持 `callAction` 则抛错） |

没有 adapter 接管时，两个发送 helper 的报错写明 sessionId。

类型随描述符提供：`defineService<PlatformAdapter>('platform')`（`src/index.ts`），消费方把描述符写进 `uses` 即得类型，`platform.use` 推断为 `PlatformAdapter`，`platform.list()` 的条目为 `ProviderEntry<PlatformAdapter>`。

## 3. 谁提供 / 谁消费

### 参考实现（provider）

- **OneBot 适配器** `packages/plugin-adapter-onebot/src/index.ts` —— 协议类平台的完整范例：实现了可选方法 `canHandle`、`getSelfIdentity`、`callAction`，声明 `group`（多方）、`private`（一对一）、`channel`（多方）三个类型（显示名群聊、私聊、频道），入站消息带类型名与机器人账号（`selfId`），在插件 `apply` 里注册。收到消息与通知时按平台、账号与聊天窗口经 session-manager 的 `openRoom` 找或建会话，出站与平台动作按会话记下的账号与窗口取。它可以装多个实例（`reusable`），每个实例可带多个账号：`canHandle` 只认会话记下的账号在本实例连接里的（含配置里写明、连接还没上来的），会话因此按账号路由到所属实例。还附带若干**非标准扩展方法**（`callActionAs` / `getSelfMutes` / `getSentMessages` / `handleFriendRequest` 等），通过交叉类型暴露给特定消费者（`plugin-tool-onebot`），见 §6。
- **CLI 适配器** `packages/plugin-cli/src/index.ts` —— 最小实现的范例：只实现 `adapterName` / `platform` / `getConnections` / `sendMessage` + `canHandle`（只认配置给的那一个会话 id，默认 `cli-default`）；不声明类型，整个平台算一个一对一类型 `private`。

> 其它提供 `platform` 的插件：`plugin-webui-server`（`src/index.ts`）。它登记平台只为平台名与连接状态，不实现 `canHandle`、不认领会话：网页会话经会话协议收发，不经平台路由。注意它和 CLI 都同时 provide 别的服务名（`cli` / `webui-server`），一个插件提供多服务是允许的。

### 典型消费点

- **plugin-agent**：`getPlatformSelfIdentity(this.caps.platform, incoming.platform, incoming.sessionId)` 给归档的 assistant 消息打 `userId`/`nickname` 元数据（`src/index.ts`）；`uses` 中声明 `platform: optional(platform)`。
- **plugin-persona**：在 `agent:turn:before` 中间件里取 `getPlatformSelfIdentity`，把机器人自身身份装进 `PersonaIdentity` 注入人设 prompt；会话类型按根会话记下的聊天窗口经 `sessionTypeLabel` 取显示名（`src/index.ts`，`uses` 中声明 `platform: optional(platform)`）。
- **plugin-memory-vector**：召回片段的位置没有群名时写说话所在类型的显示名，按向量记下的平台与类型名经 `sessionTypeLabel` 取（`src/index.ts`，`uses` 中声明 `platform: optional(platform)`）。
- **plugin-user-relation**：用 `sendPlatformMessage(platform, sessionId, text)` 主动外发（`src/commands.ts`）；用 `getPlatformNames(platform)` 做「真实平台白名单」过滤伪造 person（`src/extractor.ts`、`src/service.ts`）。
- **plugin-webui-server**：`aggregatePlatformDetails(platform)` 喂平台面板（`src/index.ts`）。
- **plugin-session-settings**：`getPlatformAdapters(platform)` 列可设的平台档与各平台声明的平台类型档，类型的显示名经 `sessionTypeLabel` 取。
- **plugin-gateway**：按入站消息的平台取适配器的类型声明，算出聊天范围（`data.chat`），回复策略三个插件按它判生效范围。
- **plugin-session-manager**：`openRoom` 建档时按地址的平台取适配器的类型声明（`sessionTypesOf` 与 `resolveSessionType`），定下聊天窗口的多方标记；建档落定后用 `resolvePlatformBySession` 找接管这个会话的适配器实例，记进 `SessionInfo.originInstance`，供会话列表按实例分组；当时没有认领者的，之后的真人入站再补记（`src/index.ts`）。
- **plugin-tool-onebot**：平台动作与处理好友申请、群请求按账号找所属实例（`getConnections` 里有这个账号的那一个），经它的扩展方法 `callActionAs(账号, 动作, 参数)`、`handleFriendRequest`、`handleGroupRequest` 发出；撤回自己发的消息按目标会话找到发出消息的实例（`resolvePlatformBySession`）取它的发出记录（`getSentMessages`），撤回动作 `delete_msg` 按账号发；当前会话的账号从会话记录取；自身禁言列表汇总所有 onebot 实例（`src/index.ts`）。

## 4. 写一个 provider

### 最小必须 vs 可选

**必须实现**：`adapterName`、`platform`、`getConnections()`、`sendMessage()`。
**要收发消息就必须实现**：`canHandle()`。没实现的 adapter 不认领任何会话，`sendPlatformMessage` / `callPlatformAction` 都找不到它。IM 房间按会话记下的地址判（api-session-manager 的 `roomAddressOf`），不看 id 的写法；插件能装多个实例（`reusable`）时只认地址里的账号属于自己实例的会话。
**按能力实现**：`getSelfIdentity`（要让 agent/persona 认知自身身份就实现）、`callAction`（暴露平台原生 API）。
**有多方会话就必须声明**：`sessionTypes`（类型名与一对一还是多方），并在入站消息上带类型名。不声明的平台整个算一个一对一类型 `private`：它的群会按一对一记下，群里任何人都会被当成那个唯一的对端。声明了多方类型、消息却没带类型名的，按声明里第一个多方类型记下（失败关闭，一对一的聊天也当多方）；只声明了一对一类型的，按其中第一个记下。给类型写 `label`，设置页的平台类型档、模型看到的会话类型与召回片段都用它，不写时写类型名。消息带了声明里没有的类型名时按多方记下，session-manager 每个平台与类型名告警一次。

### 会话 ID 约定

会话 ID 由 session-manager 给，适配器不拼、也不拆。IM 适配器收到一条消息或通知，先按地址（平台、机器人账号、平台类型名、目标）调 session-manager 的 `openRoom` 找或建会话，等 `roomSettled(id)` 兑现（新会话的记录写进了后端；已有的会话立即兑现）再往这个会话里写（存附件、入档、把交回的会话 id 写进入站消息发出）：交回 `false` 的（记录写不进后端撤回了、落定之前开始删除）与 `openRoom` 抛错的（会话表没读出来、这个平台的适配器不在）这一条放掉，抛错要自己接住。落定之后、写进去之前（如存附件期间）这个会话开始删除的，交出的入站在 session-manager 的收录里放掉（删除期间与删完之后一样），不用另比；自己存下的东西与不经收录的写入（附件、通知入档）在 `openRoom` 交回时记下 `generationOf(id)`，写之前再取一次，变了的不写、已存下的删掉：删除时的清理可能在存完之前就跑过，之后没有谁会清它们。新建的房间记下出生平台与聊天窗口（平台类型名、多方标记、机器人账号、目标），之后不变；这几项是会话字段（`originPlatform`、`originChat`），读方按字段判。`openRoom` 同步登记，同一地址先后两次找或建拿到同一个会话；只找不建用 `findRoom`。所以 IM 适配器要在 `uses` 里把 `sessionManager` 声明成必需：它不在时收到的消息没有会话可落。

选层（平台档、平台类型档、场所）与会话列表都读这些字段，不看 ID：房间不论从哪个入口驱动（包括 owner 从 WebUI 往群里插话），都按记下的出生平台选平台档、按聊天窗口的类型名选平台类型档。出站与认领同样按会话记下的地址取账号与目标（`roomAddressOf(sessionManager.use.getSession(sessionId))`，只认根会话）。子会话的 ID 同样由 session-manager 给，没有窗口，适配器不会把它认成哪个窗口。

### 入站消息：出站接口之外还需 emit

`PlatformAdapter` 只覆盖**出站**与查询。**入站**不在接口里——adapter 收到平台消息后须 `events.use.emit('inbound:message', msg)`（msg 为 `IncomingMessage`，`packages/schema-message/src/index.ts`），由 `plugin-gateway`（`src/index.ts` 监听）接管路由到 agent。OneBot 见 `src/index.ts` 一带的 `events.use.emit('inbound:message', …)`；CLI 见 `src/index.ts`。出站文本回显则可订阅 `events.use.on('outbound:message', …)`（CLI `src/index.ts`）。详见 [message-llm-pipeline](../concepts/message-llm-pipeline.md)。

### 注册（`provide`）

```ts
import { events } from '@aalis/api-events';
import { platform } from '@aalis/api-platform';
import type { PlatformAdapter, PlatformConnection } from '@aalis/api-platform';
import { roomAddressOf, sessionManager } from '@aalis/api-session-manager';
import { definePlugin, logger, provide } from '@aalis/core';

export default definePlugin({
  name: '@your-scope/plugin-adapter-foo',
  subsystem: 'platform',
  uses: { provide, events, sessionManager, logger },
  apply({ provide, events, sessionManager, logger }) {
    let online = false;
    const addressOf = (sid: string) => roomAddressOf(sessionManager.use.getSession(sid));

    // 平台客户端收到群消息时调它：按地址找或建会话，等它落定再带上交回的 id 发出入站。没能落定的这一条放掉；找或建抛错的
    // （会话表没读出来、本适配器重载期间）记一条告警、这一条放掉，不让拒绝漏出去
    async function onGroupMessage(groupId: string, text: string) {
      try {
        const room = sessionManager.use.openRoom({ platform: 'foo', selfId: 'bot-123', type: 'group', targetId: groupId });
        if (!(await sessionManager.use.roomSettled(room.id))) return;
        await events.use.emit('inbound:message', { sessionId: room.id, platform: 'foo', sessionType: 'group', content: text /* … */ });
      } catch (err) {
        logger.use.warn(`群 ${groupId} 的消息没能交出:`, err);
      }
    }

    const adapter: PlatformAdapter = {
      adapterName: 'Foo',
      platform: 'foo',
      sessionTypes: [
        { name: 'private', multiParty: false },
        { name: 'group', multiParty: true },
      ],

      getConnections(): PlatformConnection[] {
        return [{ id: 'foo:bot', platform: 'foo', status: online ? 'online' : 'offline' }];
      },
      canHandle(sid) {
        return addressOf(sid)?.platform === 'foo';
      },
      getSelfIdentity() {
        return { platform: 'foo', selfId: 'bot-123', nickname: 'FooBot' };
      },
      async sendMessage(_sessionId, _content) {},
    };

    provide.use(platform, adapter);
  },
});
```

注册选项（`provide.use(descriptor, instance, { priority?, label?, entryId? })`，`packages/core/src/composition/core-services.ts`）：

- **priority**：普通数字，越大越优先。platform 通常用默认 `0`。
- **entryId**：单插件多连接想拆成多 entry 时用 `'${lifecycle.use.id}/${sub}'`（per-entry provide，见 [service-model](../concepts/service-model.md)）；单 adapter 内自管多连接（如 OneBot 的 `states[]`）则不需要。
- **label**：展示用，会进 `list()` / `services.use.inspect` 返回条目的 `label`。
- **双源同步**：`package.json` 的 `aalis.service.provides` 写上 `platform`，与 `provide.use` 实际发布的服务一致。见 [manifest-metadata](../concepts/manifest-metadata.md)。

## 5. 标准消费方式

- **优先用 helper，而非裸 `platform.use`**：要发消息用 `sendPlatformMessage(platform, sessionId, text)`；要按名取身份用 `getPlatformSelfIdentity(platform, name, sessionId)`；要列平台用 `getPlatformNames(platform)`；要调原生 API 用 `callPlatformAction(platform, sessionId, action, params)`。这些 helper 内部都走 `source.list()` 聚合，天然处理多 adapter。
- **helper 每次重新枚举**：helper 每次调用都读 `source.list()`；条目的 `use` 钉在那一条登记上，一次发送从认领到发出都落在同一个适配器实例上，它中途撤回则访问成员抛错，同一 id 重新登记的新实例由下一次调用重新枚举取到。见 [选择层与业务层](../core/context.md#选择层与业务层)。
- **platform 是可选依赖**：上面所有消费者都在 `uses` 里以 `optional(platform)` 声明它。没有任何 adapter 时，`getPlatformNames` 返回 `[]`、`getPlatformSelfIdentity` 返回 `undefined`、`sendPlatformMessage`/`callPlatformAction` 抛错（无 adapter 接管 / 不支持 callAction）。消费方必须容忍这些：persona/agent 在 `identity?.selfId` 处用可选链优雅降级（`plugin-agent/src/index.ts`）。
- **错误边界**：`resolvePlatformBySession` 对每个 adapter 的 `canHandle` 抛错只告警（传了 `logger` 时）、按不认领处理，不中断（`src/index.ts`）——你的 `canHandle` 抛错不会拖垮全局路由，但也意味着会被静默跳过，实现应保证稳健。

## 6. 能力 / 风险 → 影响

- **跨会话身份隔离**：`getSelfIdentity(sessionId?)` 必须按 `sessionId` 定位到**正确的连接**再返回身份（OneBot 按会话记下的账号 → `findStateBySelfId`）。多账号/多连接平台若忽略 `sessionId` 永远返回同一身份，会把 A 会话的机器人身份泄漏进 B 会话的 LLM prompt（persona 把它装进 `AsyncLocalStorage` 正是为防跨会话泄漏，`plugin-persona/src/index.ts`）。
- **`callAction` 是平台原生权能的逃逸口**：它能调任意平台 Action（封禁、踢人等）。本服务**不在 adapter 层做 authority 校验**——风险/等级控制由调用工具侧（如 `plugin-tool-onebot` 的工具定义 + 其 `risk` 标注）经 authority 把关。provider 实现 `callAction` 时应假设调用方已鉴权，但要对会话没有记下地址/连接不可用做硬校验（OneBot 在不可用时 throw）。authority 模型见 [security-model](../concepts/security-model.md) 与 `docs/plugins/plugin-authority.md`。
- **`platform` 不是沙盒**：它只是出口抽象；`sendMessage`/`callAction` 直达真实平台，没有任何隔离层。SSRF 安全出口请走 `safeFetch`（`util-network-guard`），不要在 adapter 里裸 `fetch` 外部 URL。

## 7. 边界与注意事项

- **路由只看 `canHandle`**（没实现的不认领，见 §4）：几个 adapter 都认领同一个会话时按 `list()` 的顺序（本插件偏好 > 全局偏好 > priority > 位次）落到第一个，所以能多实例的适配器要只认自己实例账号的会话（OneBot 即是）。
- **`getPlatformNames` 用 `adapter.platform` 字段去重，不是用服务名**：同一 `platform` 字符串值的多个 adapter 会被并成一个名。确保 `platform` 字段在你的生态里唯一且稳定（它会进 authority 作用域、user-relation 白名单、归档 metadata）。
- **非标准扩展方法不在契约里**：OneBot 的 `getSelfMutes` / `getSentMessages` / `handleFriendRequest` 等是 `PlatformAdapter & {…}` 交叉类型上附加的扩展（`adapter-onebot/src/index.ts`），只对知情消费者（`plugin-tool-onebot`，怎么找实例见 §3，再用 `typeof` 探测方法）可见。第三方 adapter **不要**依赖这些；要扩展平台专属能力，沿用「`callAction(sessionId, action, params)` 走平台原生 API」这条标准通道，或自己另起一个独立服务名而非污染 `platform` 契约。
- **多 entry 时 `platform.use` 选中的那一家基本无意义**：因为 platform 是按名/按 sessionId 路由的多实例服务。误用 `platform.use` 当「主平台」会在多 adapter 时打到不确定的那一个（按本插件偏好 > 全局偏好 > priority > 位次）。一律用 helper。

## 8. 交叉链接

- 概念：[service-model](../concepts/service-model.md)（DI 按名、多 entry、per-entry provide）、[lazy-service-access](../concepts/lazy-service-access.md)（业务句柄是活的、提供者重载）、[manifest-metadata](../concepts/manifest-metadata.md)（`aalis.service` 与 definePlugin 双源 + `subsystem`）、[message-llm-pipeline](../concepts/message-llm-pipeline.md)（`inbound:message`/`outbound:message` 与 agent 路由）、[security-model](../concepts/security-model.md)、[storage-uri-grammar](../concepts/storage-uri-grammar.md)。
- 核心：`docs/core/service.md`、`docs/plugins/plugin-authority.md`、`docs/core/context.md`、`docs/api/api-events.md`。
- 相关契约包：`@aalis/schema-message`（`IncomingMessage`/`OutgoingMessage`）、`plugin-gateway`（入站路由）、`plugin-flow-control`（限速闸门后端）。
