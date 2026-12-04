# api-authority — 权限校验与执行守卫契约

**包名**: `@aalis/api-authority`  
**源码**: `packages/api-authority/src/index.ts`  
**实现**: `@aalis/plugin-authority`

描述符 `authority`（`name: 'authority'`），不给 bind，业务层就是 `AuthorityService` 形状的活句柄（`caps.authority.use`）。

## 概述

定义三件事：

1. **`AuthorityService.authorize`** —— capability 统一闸。tools / commands 的执行守卫在操作边界过这道裁决：
   裁决 `deniedCapabilities(全局硬禁) > owner(∞) > 封禁(level < 0) > 用户 level >= 操作门槛 > 所属权限组覆盖`。
   模型详见 [docs/plugins/plugin-authority.md](../plugins/plugin-authority.md)。
2. **`ExecutionGuard`** —— tools/commands surface 的适配器。`plugin-commands` 与 `plugin-tools` 在执行前调用（声明了 `scoped` 的工具在处理函数交取用判定时）；裁决委托 authorize，已授权但声明了确认的操作在守卫里确认（见下文「守卫流程」）。
3. **身份** —— `UserIdentity`（全 surface 统一身份类型）。

## 两条正交轴

- **轴 A · 授权（谁能用）**：每个外部身份对应一个整数 **level**（缺省 0，封禁=负数）；owner = ∞（经 `owners` 列表命中，**不是**有限数字，无法被设成有限等级）。每个操作有一个门槛（权限声明的普通门槛：整数，或只有 owner），调用者 `level >= 门槛` 才放行；等级不够时，所属权限组（`authorityGroups`）里有条目覆盖这个操作也放行。封禁（等级小于 0）一律拒。
- **轴 B · 确认（HITL 意图核验）**：与等级正交，**owner 也是被确认对象**（抵御会话内提示注入借权静默调高危）。工具由模型调用，确认是 owner 审批（[api-approval](./api-approval.md)）；指令由人亲手输入，确认是向发出者本人核对意图。

两轴写在操作的同一份权限声明里（`OperationPolicy`，见下文「权限声明」）。

## 关键类型

```ts
type CapabilityId = string;                          // 例: "tool:file_write" / "command:shutdown"
type Threshold = number | 'owner';                   // 门槛：等级（整数），或只有 owner

interface OperationPolicy {
  level: Threshold;                  // 普通门槛（轴 A）
  inScope?: Threshold;               // 范围内门槛（轴 A）：只给动作可能落在某个范围里的工具，见下文「权限声明」
  confirm: boolean;                  // 要不要确认（轴 B）
}

const UNDECLARED_POLICY: OperationPolicy;           // { level: 2, confirm: true }：没写权限声明的操作按它
function thresholdRank(threshold: Threshold): number; // 门槛比高低用的数：只有 owner 为正无穷

interface ExecutionGuardContext {
  name: string;
  type: 'command' | 'tool';
  policy: OperationPolicy;           // 操作的权限声明（没写的已按 UNDECLARED_POLICY 补上）；owner 在 authorityOverrides 里改的由守卫叠上
  sessionId: string;
  platform: string;
  userId?: string;                   // 物理发言者（会话语义），不参与裁决
  actor: UserIdentity;               // 授权身份（入站回合里是这一轮的，见下文 originTurnOf）：按它裁决；指令一路是发出者
  toolGroups?: readonly string[];    // 工具所属的工具分组（工具一路由执行器填，指令没有）：原样转给 authorize
  args?: Record<string, unknown>;
  skipConfirm?: boolean;             // 受信系统源（scheduler）：仍走 authorize；已授权且这一轮的授权身份是 owner 时跳过确认
  turnId?: string;                   // 调用所在回合（工具调用由 agent 工具循环填写）；审批随回合结束撤销
  callId?: string;                   // 这次工具调用的 id；审批卡据它挂到工具卡上
  inbound?: InboundTurn;             // 调用所在的入站回合；缺省 = 不在由入站消息驱动的回合里（编排节点、mcp-server 等）
  confirmIntent?: () => Promise<boolean>; // 向发出者本人核对意图（指令用），resolve true 为确认
  signal?: AbortSignal;              // 调用方的中止信号（回合中止、工具撤回登记等）：等审批期间断开，审批即撤销
  reason?: string;                   // 调用里写的原因（工具参数 `_approval` 的 reason，执行器取出、不交给处理函数）：出审批卡要它，写在卡上
  judgments?: readonly Judgment[];    // 声明了 scoped 的工具这次要碰的全部目标各自的判定（经 approveFor 交来）：取别的会话的东西，或碰本机；没给的不是这种调用
}

// 一个目标的判定：取别的会话的一样东西（会话管理的取用规则给，见 api-session-manager 的 TakeVerdict），或碰本机的一个目标（触及
// 凭据给，见 api-reach）。放行的带在不在范围内（取用范围；碰本机的是围栏）与东西的主人（一对一窗口是对端，owner 的面是 owner，
// 群与同一棵会话树里的没有）；要 owner 确认的带 ask，写这一项与原因；判不出或不可申请的拒绝，带一句原因
type Judgment =
  | { ok: true; inRange: boolean; holder?: { platform: string; userId: string } | 'owner'; ask?: string | TextRef }
  | { ok: false; reason: string | TextRef };

// 对这一轮的授权身份在不在范围内：有主人的，授权身份就是主人（平台与账号相同，账号不空），不看 inRange；没主人的看 inRange。
// 主人是 owner、或授权身份是 owner 的另一个账号时按范围外算：owner 够任何门槛，结局一样
function withinScope(actor: UserIdentity, judgment: Extract<Judgment, { ok: true }>): boolean;

interface InboundTurn {
  source?: string;                   // 同 IncomingMessage.source：真人消息为 undefined
  fromTurn?: FromTurn;               // 同 IncomingMessage.fromTurn：续做与子任务都带着发起它的那一轮，与它同一类别（类型见 schema-message）
  messageId?: string;                // 这一轮最近一条输入的平台消息 id，后台任务的结束通知据它引用这条消息
}

interface UserIdentity {
  platform: string;
  userId: string;
  level?: number;                    // 只有无主体（账号为空串）带：几个人的话同在的一轮里他们当中最低的等级，裁决按它；有账号的带了也不看
}

type Verdict = { ok: true } | { ok: false; reason: string | TextRef };
type ExecutionGuard = (ctx: ExecutionGuardContext) => Promise<Verdict>;
// 拦截的原因指令一路回复给发出者，工具一路交给模型
```

### 权限声明

工具与指令登记时给 `policy: OperationPolicy`（工具见 [api-tools](./api-tools.md) 的 `RegisteredTool.policy`，指令见
[api-commands](./api-commands.md) 的 `CommandMeta.policy`）：

| 项 | 含义 | 例 |
| --- | --- | --- |
| `level` | 普通门槛：几级以上能用，`'owner'` 即只有 owner | 查天气 `0`；读写本机文件 `'owner'` |
| `inScope` | 范围内门槛：只有动作可能落在某个范围（围栏、取用范围）里的工具有。这次动作在范围内（由判定得出）时改用它，判定不在时按普通门槛 | 读写文件的工具 `0` |
| `confirm` | 要不要确认。确认是操作的属性，不分人：工具是一张只有 owner 能批的审批，指令是向发出者本人核对意图 | 跑命令、删文件 `true` |

没写声明的按 `UNDECLARED_POLICY`（2 级、要确认）。指令没有范围内门槛（`CommandPolicy`）。三项 owner 都能在
`config.authorityOverrides` 里逐个改。

## 服务接口

```ts
interface AuthorityService {
  // 是否 owner（owners 配置命中 → 拥有一切，level = ∞）
  isOwner(platform: string, userId?: string): boolean;

  // owner 在这个平台登记的账号：配置 owners 里这个平台的第一个，没有时为 undefined。本机控制台（webui 的 console）
  // 恒为 owner，但不是登记的账号，不算。入站正文的发送者前缀据它写 owner 从别的平台往房间里插话的那条（api-message-archive 的 speakerOf）
  ownerOn(platform: string): UserIdentity | undefined;

  // 这一轮从哪里来（OriginKind）：只看消息事实（来源、发起它的那一轮、授权身份有没有账号与等级），不看会话类型与受众，
  // 不判是不是 owner，不按授权身份判。只有 hand 的一轮能出审批卡，由执行守卫判
  originOf(turn: OriginTurn): OriginKind;

  // 这一轮的主体，定本地效果：类别为 hand 且这一轮的授权身份是 owner 的为 owner；续做与子任务的类别沿 fromTurn 随发起它的那一轮，
  // 授权身份是那一轮交来的；其余为 other（有别人的话同在的一轮也是）
  principalOf(turn: OriginTurn): 'owner' | 'other';

  // capability 统一闸：null 放行；否则是拒绝原因（字符串或文字对象，读法同 ExecutionGuard 的拒绝原因）
  // 裁决：deniedCapabilities(全局硬禁) > owner(∞) > 封禁(level < 0) > 用户 level >= 操作门槛 > 所属权限组覆盖；
  // 门槛取 config.authorityOverrides 里这个能力的 level，没有时取 request.level；组的放行条目取自 config.authorityGroups。
  // 门槛为只有 owner 时拒绝语写只限 owner
  authorize(
    identity: UserIdentity | { platform: string; userId?: string },
    request: AuthorizeRequest, // { capability, level, toolGroups? }
  ): string | TextRef | null;

  // 这个身份的等级够不够这个门槛：owner 恒过，封禁（等级为负数）恒不过，其余等级不低于门槛才过；门槛为 'owner' 即只有 owner。
  // 不看能力、权限组与硬禁（那些归 authorize），给会话设置按层固定的门槛用。提供者要实现它
  meetsLevel(identity: UserIdentity | { platform: string; userId?: string }, threshold: Threshold): boolean;

  // 一轮的授权身份，由 originTurnOf 交来各条输入的授权身份：只有一个时就是它（带的等级原样留着）；几个都是同一个人（有账号且平台
  // 与账号字面相同，或都是 owner 的身份）时取先出现的那个；其余是无主体（平台取第一个的），带各身份有效等级里最低的那个（owner 高于
  // 任何等级，有被封禁的人时为负），几个无主体也不算同一个人。按人给的放行（所属权限组）排不了高低，无主体都没有。
  // 提供者要实现它
  turnActorOf(identities: readonly [UserIdentity, ...UserIdentity[]]): UserIdentity;

  // 设置 target 外部身份的等级（覆盖式整数；level=0 默认值且记录里没有备注等别的内容则清记录）。
  // 单 owner 终态：权限只由 owner 管理。调用方自行确保仅 owner 可达（防自授）。
  setUserLevel(target: UserIdentity, level: number): void;

  // 删除用户记录（等级一并清除，回退默认 0）
  removeUser(platform: string, userId: string): void;

  save(): void;
  listUsers(): AuthorityUserEntry[]; // { platform, userId, isOwner, level, note? }
}
```

`OriginTurn` 是判发起类别与主体要的回合信息，取执行守卫上下文的五项。由入站消息拼一轮用 `originTurnOf`，调用方不各自拼：

```ts
type OriginKind = 'hand' | 'autonomous'; // 人亲手发来的一轮（含它的续做与派出的子任务），或其余
type OriginTurn = Pick<ExecutionGuardContext, 'sessionId' | 'platform' | 'userId' | 'actor' | 'inbound'>;

// 一条输入的授权身份：带发起它的那一轮的（续做与子任务）取那一轮的 actor，没有时取它自己的 actor（定时任务等注入方回填的），
// 再没有时是发言者（插话不带 actor，就是发言者），没有发言者的是无主体（账号为空串）
function actorOf(message: IncomingMessage): UserIdentity;

// 由一轮的输入拼这一轮。一轮的输入可以出自几个人：权限服务在场时授权身份是它的 turnActorOf 由各条输入的 actorOf（按输入先后，
// 不去重）交出的，只有一个人的话时是他，几个人的话同在时是带他们当中最低等级的无主体；不在场时只比字面（没有等级可比，也认不出
// owner 的几个账号）：只有一条时是它，几条都是有账号、平台与账号相同的同一个人时是他，否则是不带等级的无主体（平台取第一条的）。
// 发言者：各条输入的发言者相同时是他，不同时没有，缺省时取发起它的那一轮的；inbound 取第一条的 { source, fromTurn } 与最近
// 一条输入的 messageId
function originTurnOf(
  inputs: readonly [IncomingMessage, ...IncomingMessage[]],
  authority?: Pick<ServiceSelection<AuthorityService>, 'present' | 'use'>,
): OriginTurn;
```

agent 与回复里媒体标记的出站转换用 `originTurnOf(这一轮的输入, 自己的权限服务选择)` 拼一轮，权限服务不在时怎么取只写在这个函数里。历史里别人的话、工具读进来的内容都不进这一轮的输入，引用与转发进某条输入的内容算发这条输入的人的。判据见 [plugin-authority](../plugins/plugin-authority.md#发起回合的类别)与[这一轮的主体](../plugins/plugin-authority.md#这一轮的主体)。

## 守卫流程：门槛、确认与出卡

执行前 `ExecutionGuard` 对这一轮的授权身份（`actor`）判一次，不看物理发言者。按的是生效声明：操作的声明叠上 owner 在 `authorityOverrides` 里改的。

1. **判定**：上下文带 `judgments`（取别的会话的东西、碰本机）时，判定里有拒的（判不出来历、不可申请）按第一个拒的原因拒，不出卡。
2. **硬禁与封禁**：拒，不出卡，用 `authorize` 的拒绝语。
3. **门槛**：等级够或所属组覆盖即过（`authorize` 的轴 A）。交给它的是声明的普通门槛；带 `judgments`、要取的全部对这一轮的授权身份在范围内（`withinScope`）且声明了范围内门槛时，交范围内门槛。
4. **要不要 owner 确认**：判定里有带 `ask` 的一律要（碰本机越界或碰受保护的路径，是这个会话的档位定的，受信来源也不免）；此外生效声明要确认、这个会话此刻的档位不是全权（触及服务的 `boundaryOf` 与 api-reach 的 `confirmsIn`；触及不在时按不是全权），且不是可免的确认。可免的确认：只有 `skipConfirm` 的受信来源（带 `ownerApproved` 的注入即定时任务触发的指令），且只在这一轮的授权身份是 owner 时。确认的覆盖不分人，关掉了就对所有会话、所有人的一轮都不问。
5. 门槛过了、不用确认：放行。

没放行的，指令与工具分开：

- **指令**：由人亲手输入，不出卡。门槛不够拒，用 `authorize` 的拒绝语；要确认的是发出者本人的意图：调用方给了 `confirmIntent` 就调它，发出者确认才执行，没给（例如适配器没给发出者的消息）就无从确认，直接拒。指令一路的授权身份是发出者。
- **工具**：由模型调用，要人批。要 owner 确认的只有 owner 能批（卡上的 `approver` 为 `'owner'`），否则够门槛的人能批（`approver` 是门槛，批的那一刻按等级算）；不用确认、带 `judgments` 的，范围外的目标都属于同一个主人、又不是 owner 时，他本人也能批（请求带 `holder`，卡上写在要什么人批后面），几个不同主人或夹着没主人的不加。判定里有带 `ask` 的，请求带 `asks`（各项的 `ask`，卡上写成「申请的项」），审计的规则写「判定要问：」接各项。依次要：这一轮是人亲手发起的（`originOf` 为 `hand`，含它的续做与子任务，不论在哪个会话）；要 owner 确认的，这一轮不是几个人的话同在（授权身份有账号）；这个会话的越界策略不是直接拒绝（触及不在时按问）；审批服务在；调用里写了原因（`reason`）。缺一条拒，回的话先写要什么（门槛的拒绝语，或「要 owner 确认」），再写出不了卡的原因，没写原因的附上照这次调用填好的写法。都满足就调 `approvals.request`，谁要的是这一轮的授权身份。批了回 `{ ok: true }`，这次调用照这一轮的授权身份执行，不换成批的人；拒绝、过期时把审批服务给的话回给模型，只拒这一个调用。卡在等时这个会话的档位或越界策略变了，守卫撤掉这张（请求的 `stale` 断开，审批按撤销结算、来源 `settings-changed`）：它在 `session-settings:changed` 之后与配置文档变了（host-config 的 `watch`）之后重读，与卡发出时的值比。

声明了 `scoped` 的工具（取别的会话的东西、碰本机）在调处理函数之前不过守卫：处理函数在取之前经工具调用上下文的 `approveFor`（见 [api-tools](./api-tools.md#toolcallcontext)）交这次要碰的全部目标的判定，执行器把它作为 `judgments` 连同这次调用交给守卫，按上面的流程判一次，门槛、确认与出卡都在这时。范围外的不是拒：owner 取范围外的直接取到，别人取范围外的按普通门槛，门槛不够照上面出卡。

## 关键类型（请求）

```ts
interface AuthorizeRequest {
  capability: CapabilityId;        // 操作主能力（tool:<name> / command:<name> / setting:<实例 id>/<键>）
  level: Threshold;                 // 操作声明的门槛（工具与指令是权限声明的普通门槛，会话设置项是字段声明的）；owner 在 authorityOverrides 里改过的按改过的
  toolGroups?: readonly string[];   // 被裁决的工具所属的工具分组（工具一路由执行器填）：权限组的 tool-group: 条目按它覆盖，权限服务不反查工具表
}
```

## CapabilityId 命名约定

守卫按 `${type}:${name}` 拼装能力串：

- 工具：`tool:<工具名>`，例 `tool:file_write`
- 指令：`command:<path>`，例 `command:shutdown`

## 配置字段（declaration merging 注入 `@aalis/api-host-config` 的 `ConfigDocument`）

以下字段位于配置文档顶层，由宿主经 `host-config` 服务提供读写。

- `owners?: UserIdentity[]` —— owner 列表（owner = ∞，拥有一切）
- `deniedCapabilities?: string[]` —— 全局硬禁用（glob；命中即拒，连 owner 都压过）
- `authorityOverrides?: Record<string, Partial<OperationPolicy>>` —— owner 对单条操作的权限声明的覆盖（能力键 `type:name`，如 `tool:weather`、`setting:<实例 id>/<键>`）：写了的项（`level`、`inScope`、`confirm`）代替插件的声明，门槛可以写成只有 owner，也可以把只有 owner 调低；没写的项照声明，写坏的项不算。不分人，对所有会话生效
- `authorityGroups?: Record<string, string[]>` —— 权限组：组名 → 放行条目。条目写成 `tool:<名或通配>`、`command:<名或通配>`（通配同 `deniedCapabilities`）或 `tool-group:<工具分组名>`；裸 `*` 与别的前缀不命中任何操作。只加放行，硬禁与封禁照旧先拒，确认照旧。成员关系不在契约里，参考实现记在 users.json

## 管理入口

owner 仅管理权限（无自授）：

- **WebUI authority 页**（owner-only）—— 设等级、管权限组与成员、管覆盖
- **`/level`** 指令 —— 设某用户的等级
- **`/perm`** 指令 —— 设某用户所属的权限组

## 实现者

- [@aalis/plugin-authority](../plugins/plugin-authority.md)

## 相关

- 权限数据（level / note / groups）存于 `data:/users.json`（数据目录的 `state/users.json`）
- 工具的确认经 [api-approval](./api-approval.md) 的 `approvals` 服务（由 `plugin-session-server` 提供）；指令的意图确认由 `plugin-commands` 在同一会话里问发出者
- 用户身份模型 `UserIdentity` 在本 api 包中定义，是全 surface 统一的调用者身份类型
  （WebUI action 的 caller 第三参、scheduler actor 快照等均为该类型）
