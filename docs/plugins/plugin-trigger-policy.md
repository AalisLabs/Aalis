# @aalis/plugin-trigger-policy

> 平台无关的开口判定 —— 规则触发插件（@ 提及 / 戳一戳 / 名字命中 / 计数 / 评分阈值）+ 禁言关键词 / 闲置主动开口

## 定位

回答「这条消息要不要让 agent 开口」。本插件是一个触发插件（见 [`trigger` 服务](../services/trigger.md)）：持有每会话的计数、活跃指数与闲置调度状态，在 `inbound:trigger` 相位处理生效范围、禁言、禁言关键词、点名识别与规则判定，放行时标记 `triggerType`。它只在自己是 `trigger` 服务选中的那一家（生效的触发插件）时判定；与模型触发插件 `@aalis/plugin-trigger-laya` 二选一。放行之后能不能说（禁言、冷却、限速）由下一相位的 [plugin-flow-control](./plugin-flow-control.md) 把关。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-trigger-policy',
  uses: {
    logger,
    events,
    hooks,
    lifecycle,
    config,
    provide,
    gateway,
    agent: optional(agent),
    trigger: optional(trigger),
    flowControl: optional(flowControl),
    persona: optional(persona),
    sessionManager: optional(sessionManager),
    authority: optional(authority),
    sessionFields: optional(sessionFields),
    document: optional(ownHostConfig),
  },
  apply(caps) { /* 见源码 */ },
});
```

本插件向 `trigger` 服务提供自己的实例（标签「规则（计数/评分）」，优先级 0），并以 optional 声明 `trigger` 本身：经它判断自己是不是生效的触发插件，写 required 的话自己发布的那一条不算数，要另有站得住的触发插件它才起，一家都没有时它回到等待。`agent` 只看在不在：缺席时闲置到点不开口。`flow-control` 缺席时不限同一个人叫几次，也不设禁言：禁言关键词照样吞掉当条消息，但不会写入禁言期。`session-manager` 用来判从别的平台往房间里插话（入口平台与房间的出生平台不同），缺席时判不出。`session-manager` 与 `authority` 还用来在闲置开口之前判房间类别（与 plugin-gateway 同一判法），任一缺席时按不是 `owner-only`；`authority` 另用来认一对一的对方是不是被封禁，缺席时按没被封禁。`session-settings` 用来按会话读生效范围与参数，缺席时取插件配置里的值。

## 接入相位

```
inbound:trigger   （由 plugin-gateway 在 inbound:command 之后、inbound:flow 之前触发）
```

房间类别为 `owner-only` 的会话（owner 自己的会话）入站不经本相位：plugin-gateway 跳过它（[结构性放行](./plugin-gateway.md#结构性放行)），生效范围怎么配都不计数、不判定、不识别禁言关键词，也不进状态表、不排闲置话题。会话在本插件建过状态之后才判成 `owner-only` 的（网关判不出时进来的消息建的状态：会话管理或 `authority` 还没到位时 owner 在私聊里说过话，或 owner 先说过话、之后才登记为 owner），闲置的两档在开口之前各判一次：判成 `owner-only` 就停掉它的定时器、删掉它的状态，不注入。

判定流程（记下这条、判定、清零接连做完，中间不等别的事，也不看附件、不等识别，所以放行的先后就是到的先后）：

0. 本插件不是生效的触发插件（`trigger` 服务选中的是另一家）→ `next()`，什么都不做：不计数、不识别、不归档。生效者每次入站只取一次，判定途中切换偏好不会让同一条消息被判两次。
1. 带 `source` 的内部注入（闲置触发、定时任务、工作流）→ `next()` 跳过策略：不计数，不改写 `triggerType`（工作流 agent 节点的 `proactive` 原样保留）。真人消息由平台适配器投递，不设 `source`。从别的平台往房间里插话（owner 从 WebUI 往群里发，api-session-manager 的 `fromElsewhere`）同样直接放行。
2. 不在生效范围内 → `next()` 放行；之前在范围内时建过状态的，状态随之删掉，改回来之后从下一条消息重新建。生效范围按网关算的聊天窗口（`InboundPhaseData.chat`）的多方标记判，按这个会话现读；WebUI 与终端的会话没有聊天窗口，不在任何生效范围里。生效范围判断先于禁言关键词，避免群聊的禁言关键词作用到私聊等不在生效范围内的会话。
3. 会话处于禁言期（`flow.isMuted`）→ 本会话计数与活跃指数清零，记为真人活动（见第 5 步），`next()` 交给 flow 相位吞掉。禁言期内的消息不累计计数，也不再识别禁言关键词（不会缩短平台禁言）。平台禁言只能在这一步清零：平台禁言期内若一条消息都没有，禁言前攒下的计数保留到解禁后。本插件还没有该会话的状态时（如平台禁言先于任何消息）照样建立。
4. 命中禁言关键词 → `flow.setMuted(sessionId, muteTimeSeconds, platform)`，本会话计数与活跃指数当场清零，记为真人活动 → 影子归档 → 吞掉。
5. 记入站：评分衰减、计数 +1、评分增量、用户交互次数；记为真人活动：更新最近消息时间，闲置退避复位为 1，并从这条消息起重排 session 档闲置触发。
6. 识别点名：预设了 `triggerType = 'immediate'` 的（指令接着走的那条，见 [api-trigger](../services/trigger.md)）就是点名，不再识别；戳一戳按 `triggerOnPoke`；其余消息按 `triggerOnAt`（@ 自己）与名字检测（`triggerNames` 与在用的人设按本会话取的名字、昵称）。`triggerOnPoke` 关闭时戳一戳不算点名，也不做 @ / 名字检测。禁言关键词与名字检测都只看发言人亲手写的字（`IncomingMessage.said`）：被 @ 的人的名片、文件名、分享标题、随消息转发来的聊天记录、平台事件合成的通知都不算。认出点名的那条调 `flow.noteCall`：同一个人叫得太勤的（见 [plugin-flow-control](./plugin-flow-control.md#同一个人叫得太勤)）按没点名的判。
7. 判定：点名直接开口；否则按 `intervalMode` 看此刻的计数与活跃指数是否达标。记一行判定日志（见下）。
8. 开口：计数与活跃指数清零、记录触发时间；点名的写 `triggerType = 'immediate'`，否则写 `'interval'`（api-trigger 的 `markTriggered`）；`next()`。点名只决定她回不回与触发类型，不动这一轮的人：被频率挑中的那句话照旧按说它的人算（他的等级与权限组，他亲手发起的一轮能出审批卡）。不开口：影子归档（经相位数据的 `keep` 由网关记，见 [api-gateway](../api/api-gateway.md#关键类型)）后吞掉。

在用的人设读名字抛错时，名字检测只用别名，照常判定，记一条 warn（同一原因只记一次）：

```
[trigger] 人设读名字失败，点名识别只用别名: <错误>
```

判定是同步的，同一会话接连到达的消息按到达顺序逐条判定：`intervalMode` 为 `fixed`、`fixedInterval` 为 2 时，同一时刻到达的 4 条放行第 2、4 条（默认的 `both` 下第 1 条的活跃指数已达下限，放行第 1、3 条）。

计数在判定放行时即复位。放行后若被 flow 相位的冷却或限速吞掉，这次触发作废，动态阈值也回到上限；冷却通常只有十秒量级，这期间再次累计到阈值的概率很低，因此不做预判。

**判定日志**：每条判定一行 debug 日志，不含消息正文：

```
[trigger] 判定 #<到达序号> | session=<会话> | speak=<true|false> | addressed=<true|false> | reason=<reason> [| 图=<有描述|只有引用|没有描述>]
```

到达序号是网关打的（没经网关进来的不带）。`reason` 形如 `计数=3/5 指数=0.412 (阈值=0.850)`，点名时为 `点名`。带图的一句写明它的图判定时的样子（不等识别，判的是这时的样子）：`有描述`（识别写回了内容描述，识别失败的占位也算），`只有引用`（只有不带描述的图片引用），`没有描述`（识别还没落定、出错没写回，或媒体服务不在）；不带图的不写这一段。

## 与模型触发插件二选一

本插件与 `@aalis/plugin-trigger-laya`（经本机侧车由 Laya 模型判定，侧车与模型不在包里、要另外放好，说明见 `packages/plugin-trigger-laya/README.md`）都是完整的触发插件，由 `trigger` 服务选中的那一家决定哪个生效（偏好 > 优先级 > 位次）。两个都启用、没有偏好时本插件生效（Laya 的优先级 -10 低于本插件的 0，两者都是插件里的常量，不可配置）；偏好指向 Laya 时 Laya 生效，本插件对每条消息直接放行，计数与闲置都停下。切换方式：

- **切到 Laya**：在配置文件的 `servicePreferences` 写 `trigger: "@aalis/plugin-trigger-laya"`，或在 WebUI 设置「系统」的服务偏好里把 `trigger` 切到「Laya 模型」（即时生效）。
- **切到规则判定（即时）**：在 WebUI 设置「系统」的服务偏好里把 `trigger` 切到「规则（计数/评分）」，下一条消息起由本插件判定。
- **停用 Laya**：从下一条消息起改由本插件判定。
- 手改 `aalis.config.yaml` 的 `servicePreferences` 随配置热重载生效。

本插件的计数、活跃指数与闲置活动时间只统计它生效时经过的消息与 bot 回复；从不生效切回生效时，计数接着它上次生效时的状态算。

## 计数与评分

- 每条入站计数 +1；活跃指数增加 `1 / fixedInterval`，同一用户交互越多权重越高（上限 1.5 倍）。`scoreDecayMinutes > 0` 时活跃指数按距上一条消息的时间线性衰减。
- 动态阈值在 `activityScoreLower` 与 `activityScoreUpper` 之间：刚触发时为上限，随距上次触发的时间在 `activityDecayMinutes` 内线性降到下限。
- `intervalMode`：`fixed` 只看计数是否达到 `fixedInterval`；`dynamic` 只看活跃指数是否达到当前阈值；`both` 任一满足即可。`scoreDecayMinutes = 0` 且 `activityScoreUpper ≤ 1` 时，计数达标必然伴随活跃指数达标，`both` 与 `dynamic` 等价。

## 闲置触发

闲置触发只在本插件生效、agent 在的时候开口：到点时它不是生效的触发插件，或 agent 停用着、正在重载，就跳过，不注入，也不记为 bot 开口（session 档按原退避重排，platform 档照常等下一轮）。

此刻不许开口的会话，session 档不排，platform 档不挑，到点时才变成这样的也不注入：

- 不在生效范围内的（判法同判定流程第 2 步）：把一个群的「生效范围」设成「不生效」，她就不再主动往那个群里说话。改回来时 session 档从那时起重新算，platform 档照常挑它；其间群里有人说过话的，等下一条消息来了再算。
- 一对一的对方被封禁的（等级小于 0，见 [plugin-authority](./plugin-authority.md#被封禁的人)）：他说的话她不理，也不主动找他。解封之后 platform 档照常挑它，session 档从他下一条消息起重新算。群里有人被封禁不影响往群里开口。
- 房间类别为 `owner-only` 的（见上）。

`idleTriggerScope` 三档：

- `off`：关闭。
- `session`：每会话一个定时器，真人消息到来时退避复位为 1 并重排。到点时会话处于禁言期则跳过并按原退避重排；否则 `gateway.ingressMessage` 注入一条 `source='idle-trigger'` 消息，`exponential` 风格下退避翻倍（上限 `idleTriggerMaxMinutes`）。间隔不低于 60 秒。只有真人消息复位退避，agent 回复（包括回复闲置提示）不复位。
- `platform`：跨会话共用一个定时器。`idleTriggerStrategy` 决定触发时机：`all-quiet` 在所有会话都静默满 `idleTriggerMinutes` 后触发，`fixed` 从开始排（启动，或从关闭改成 `platform`）起每隔 `idleTriggerMinutes` 触发一次。到点后，在不处于禁言、冷却或限速已满状态的会话中，选最近活动最早的一个注入闲置触发消息。候选还要按它自己的设置：这个会话生效的 `idleTriggerScope` 不是 `platform`（被单独关成 `off` 或改成 `session`）就跳过，提示词也按候选会话生效的 `idleTriggerPrompt` 取。跨会话的开关与节奏只看全局层（插件配置）：`idleTriggerScope` 的全局层是 `platform` 才排这个定时器，`idleTriggerMinutes` 取全局层，`idleTriggerStrategy` 只在插件配置里；某个会话层设成 `platform` 不会开起跨会话选举。每轮之间至少隔一个阈值量级（`idleTriggerMinutes`，下限 60 秒）。进程内还没有任何活动记录时，以启动时刻为静默起点。

闲置参数改了不重载插件，随即重排。session 档按会话现读，会话与场所层变了（`session-settings:changed`）、宿主配置文档变了（host-config 的 `watch`）时，按新值从最近一次重排的时刻（有人说话、她开口）重新算，已经过了的当场触发，抖动沿用那时掷的；关掉的不再开口，没在排的从此刻起算。上一次到点注入的那一条还没落定时不排，落定后从那时起算。会话设置下线时（重载、停用）不重排，等它回来再排；其间有人说话、她开口的照常重排，参数取插件配置里的值。platform 档现读全局层，宿主配置文档变了时重排：从关闭改成 `platform` 时不用重启就开始排，改了 `idleTriggerMinutes` 按新值从上一轮（与静默开始）的时刻重新算，已经过了的当场触发。文档里改的是别处时同样重排，下一轮的时刻不变。

会话的「最近活动」取真人消息与 bot 开口中较晚者；bot 开口指 agent 的真实回复或闲置注入本身。因此 agent 对闲置提示沉默时，刚被注入的会话在下一轮也不会再次当选。禁言期内的真人消息与命中禁言关键词的那条同样算真人活动，只是不计数（判定流程第 3、4 步）：session 档从这条消息起重排、退避复位为 1，platform 档的静默计时与挑选候选看的最近活动也随之更新。

注入的消息携带 `triggerType: 'idle'`、`source: 'idle-trigger'`：本相位跳过策略判定；flow 相位对它不查回复后冷却，禁言照常生效，会话在 flow-control 的生效范围内时限速也照常生效（内部注入没有网关算的聊天窗口，flow-control 按会话管理或流控状态记下的窗口判，默认的多方房间下发往群的闲置提示在限速窗口已满时被吞；闲置提示按存档的规则不落档，见 [services/message-archive.md](../services/message-archive.md)）。

会话删除（`session:deleted`）时清掉本插件里这个会话的状态：session 档的闲置定时器停掉，platform 档也不再挑中它，不再往删掉的会话里注入闲置提示。删除之前已收录、在入站相位里等到删除开始之后才走到判定的消息，不再给删过、不会再回来的会话（会话管理的 `isRetired`）建状态与定时器，原样交给下一个处理者（网关随后按代号放掉它）。

## 出站联动

监听 `outbound:message`：`source === 'agent'`、本插件生效且持有该会话状态时，记为 bot 开口并重排 session 档闲置触发，不复位闲置退避。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `audience` | select | `'multiParty'` | 生效范围：`off` 不生效、`multiParty` 多方房间、`oneToOne` 一对一房间、`all` 全部房间 |
| `intervalMode` | select | `'both'` | 间隔模式：`fixed` / `dynamic` / `both` |
| `triggerOnAt` | boolean | `true` | 检测 @ 提及：@ 自己算被点名，点名直接开口，回合记为 immediate |
| `triggerOnPoke` | boolean | `true` | 戳一戳直触发：戳一戳等注意力动作视同 @ 即时触发；关闭后此类动作落回正常意愿评估，不强制回复。 |
| `triggerNames` | string | `''` | 触发名别名（逗号、顿号或换行分隔）。消息正文里出现其中任一个名字就算点名，在用的人设的名字与昵称也算。按子串匹配：名字太短（如单个字）时，正好含有它的别的话也会被当成点名。 |
| `muteKeywords` | string | `''` | 禁言关键词（逗号、顿号或换行分隔） |
| `muteTimeSeconds` | number | `60` | 禁言关键词命中时长（秒），不小于 1 |
| `fixedInterval` | number | `5` | 固定间隔（每 N 条触发），不小于 1 |
| `activityScoreLower` | number | `0.3` | 活跃指数阈值下限 |
| `activityScoreUpper` | number | `0.85` | 活跃指数阈值上限 |
| `activityDecayMinutes` | number | `10` | 阈值衰减分钟，不小于 1 |
| `scoreDecayMinutes` | number | `0` | 评分衰减分钟（0=不衰减） |
| `idleTriggerScope` | select | `'off'` | 闲置触发范围 |
| `idleTriggerStrategy` | select | `'all-quiet'` | 闲置触发策略（platform 档） |
| `idleTriggerMinutes` | number | `180` | 闲置触发分钟，最大 28800（20 天）；0 与负数不排，不到 1 的按 1 分钟 |
| `idleTriggerStyle` | select | `'exponential'` | 闲置触发风格（session 档） |
| `idleTriggerMaxMinutes` | number | `1440` | 闲置触发上限分钟（`exponential` 的退避最长到多少），1 到 28800（20 天） |
| `idleTriggerJitter` | boolean | `true` | 闲置触发抖动（±10%，不低于 60 秒） |
| `idleTriggerPrompt` | string | `''` | 闲置触发系统提示（留空用内置提示） |

除 `idleTriggerStrategy` 外都是可按会话覆盖的字段（[api-session-settings](../api/api-session-settings.md)），只适用于房间，只有 owner 能改：全局层是这里的插件配置，另可按平台档、平台类型档、群（场所）与单个会话设，例如只给某个群设别的禁言关键词或固定间隔。每条消息按会话现读，改了不重载插件，下一条消息起生效。会话设置不在场时只取插件配置里的值。

两个闲置分钟的上限来自计时器能表示的最长时长（约 24.8 天），留出了抖动的余量。写得超出表里的范围时告警：插件配置里的回落默认，某一层或某个会话上写的按没设处理，取上面一层的值；在界面上写不进去。

## 状态清理

会话状态每天扫描一次：没有闲置定时器、且真人消息与 bot 开口都在 30 天以前的会话被删除。

## 与 persona 的协作

- 名字检测（`@aalis/api-trigger` 的 `createBotNames` 与 `isAddressed`）自动合并在用的人设的 `getPersonaName()` 与 `getNickNames()`，角色卡里声明的名字、昵称无需在触发名里重复配置。人设按会话取，与 agent 同一取法：把这条消息的会话交给这两个方法，人设服务按会话读它的「人设」；会话改用别的角色卡时，算点名的是那张卡的名字、昵称，主卡的不算，别的会话不受影响。在用的人设是本插件按服务偏好选出的人设提供者：同时装了多个人设插件时，只有它的名字算点名；给 agent 单设了人设偏好时，本插件要设同一个。
- 禁言关键词**不**合并 persona：统一由本插件配置下发，避免角色卡措辞意外成为禁言开关，也避免进程级单例 persona 跨平台泄漏。
