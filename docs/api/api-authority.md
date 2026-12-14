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
2. **`ExecutionGuard`** —— tools/commands surface 的适配器。`plugin-commands` 与 `plugin-tools` 在执行前调用（声明了 `touches` 的工具在处理函数交判定时）；裁决委托 authorize，已授权但声明了确认的操作在守卫里确认（见下文「守卫流程」）。
3. **身份** —— `UserIdentity`（全 surface 统一身份类型，一个人）与这一轮的人 `TurnPeople`（人的列表）。

## 两条正交轴

- **轴 A（授权，谁能用）**：每个外部身份对应一个整数 **level**（缺省 0，封禁=负数）；owner = ∞（经 `owners` 列表命中，**不是**有限数字，无法被设成有限等级）。每个操作有一个门槛（权限声明的普通门槛：整数，或只有 owner），一个人 `level >= 门槛` 才过；等级不够时，所属权限组（`authorityGroups`）里有条目覆盖这个操作也过。封禁（等级小于 0）一律拒。一轮带的是人（`TurnPeople`），名单里每个人各自过、人人都过才放行，等级与组每次判时现查。
- **轴 B（确认，HITL 意图核验）**：与等级正交，**owner 也是被确认对象**（抵御会话内提示注入借权静默调高危）。工具由模型调用，确认是一张够这次门槛的人能批的审批卡（[api-approval](./api-approval.md)）；指令由人亲手输入，确认是向发出者本人核对意图。

两轴写在操作的同一份权限声明里（`OperationPolicy`，见下文「权限声明」）。

## 关键类型

```ts
type CapabilityId = string;                          // 例: "tool:file_write" / "command:shutdown"
type Threshold = number | 'owner';                   // 门槛：等级（整数），或只有 owner

interface OperationPolicy {
  level: Threshold;                  // 普通门槛（轴 A）
  inScope?: Threshold;               // 范围内门槛（轴 A）：只给动作可能落在某个范围里的工具，见下文「权限声明」
  confirm: boolean;                  // 要不要确认（轴 B）：不在范围外的那一次看它，范围外一律要确认
}

const UNDECLARED_POLICY: OperationPolicy;           // { level: 'owner', confirm: true }：没写权限声明的操作按它
function thresholdRank(threshold: Threshold): number; // 门槛比高低用的数：只有 owner 为正无穷
// 按声明，默认等级的人不经权限插件用不了的操作：门槛高于默认等级，或要确认。没有守卫时工具执行器与指令表都按它拒，工具执行器
// 另按它给参数表补申请参数 `_approval`（声明了 touches 的工具不看它也补）
function needsAuthority(policy: OperationPolicy): boolean;
function hashedName(name: string, source: string): string; // 只指一条登记的写法，见下文「两种写法」

interface ExecutionGuardContext {
  name: string;
  alias: string;                     // 只指这一条登记（指令是跑的那一层）的写法：工具与指令的执行器都填
  type: 'command' | 'tool';
  policy: OperationPolicy;           // 操作的权限声明（没写的已按 UNDECLARED_POLICY 补上）；owner 在 authorityOverrides 里改的由守卫叠上
  sessionId: string;
  platform: string;
  userId?: string;                   // 物理发言者（会话语义），不参与裁决
  people: TurnPeople;                // 这一轮的人（入站回合里由 originTurnOf 拼，见下文）：按它裁决，每次判时现查；指令一路是发出者，不在入站回合里的调用方填它代谁执行的名单，没有人的是空名单
  toolGroups?: readonly string[];    // 工具所属的工具分组（工具一路由执行器填，指令没有）：原样转给 authorize
  args?: Record<string, unknown>;
  skipConfirm?: boolean;             // 受信系统源（scheduler）：仍走 authorize；已授权且这一轮的人都是 owner 的账号时跳过确认
  turnId?: string;                   // 调用所在回合（工具调用由 agent 工具循环填写）；审批随回合结束撤销
  callId?: string;                   // 这次工具调用的 id；审批卡据它挂到工具卡上
  inbound?: InboundTurn;             // 调用所在的入站回合；缺省 = 不在由入站消息驱动的回合里（编排节点、mcp-server 等）
  confirmIntent?: () => Promise<boolean>; // 向发出者本人核对意图（指令用），resolve true 为确认
  signal?: AbortSignal;              // 调用方的中止信号（回合中止、工具撤回登记等）：等审批期间断开，审批即撤销
  reason?: string;                   // 调用里写的原因（工具参数 `_approval` 的 reason，执行器取出、不交给处理函数）：出审批卡要它，写在卡上
  request?: Readonly<Record<string, unknown>>; // 调用里写的出沙箱申请（`_approval` 的 request，原样）：没写原因、出不了卡时，回的写法照它填
  judgments?: readonly Judgment[];    // 声明了 touches 的工具这次要碰的全部目标各自的判定（经 approveFor 交来）：对别的会话做的事，或碰本机；没给的不是这种调用
}

// 一个目标的判定：对别的会话做的一件事（会话管理的规则给，见 api-session-manager 的 AccessVerdict），或碰本机的一个目标（触及
// 凭据给，见 api-reach）。放行的带在不在范围内（别的会话的按场所与能读到的会话；碰本机的看档位许不许可这一项），归某一个人的
// 东西（如定时任务，建它的那一轮的人都是主人）带主人；要 owner 批的带 ask，写这一项与原因；判不出或不可申请的拒绝，带一句原因
type Judgment =
  | { ok: true; inRange: boolean; holders?: readonly [UserIdentity, ...UserIdentity[]]; ask?: string | TextRef }
  | { ok: false; reason: string | TextRef };

// 对这一轮的人在不在范围内：有主人的，这一轮的人都在主人里（平台与账号相同）才算，不看 inRange；夹着主人以外的人的不算，没有人
// 的一轮也不算。没主人的看 inRange
function withinScope(people: TurnPeople, judgment: Extract<Judgment, { ok: true }>): boolean;

// 一种范围的说明：判这种范围、给判定写 inRange 的插件交给贡献点 `authority:scope`（经 api-contributions），贡献的 id 写成
// 「对象:动作」（如 local:read、session:read），工具登记的 touches 引用它；权限的实现照登记列给 owner 看。field 是交它的插件实例
// 自己的一个会话设置字段，范围随它变的给：列出它现在在各层的值
interface ScopeContribution {
  label: string | TextRef;            // 这种范围管的是什么，如本机文件、别的会话的东西
  rule: string | TextRef;             // 怎么算在范围内
  field?: string;
  where?: string | TextRef;           // 去哪改
}

interface InboundTurn {
  source?: string;                   // 同 IncomingMessage.source：真人消息为 undefined
  fromTurn?: FromTurn;               // 同 IncomingMessage.fromTurn：续做与子任务都带着发起它的那一轮，与它同一类别（类型见 schema-message）
  messageId?: string;                // 这一轮最近一条输入的平台消息 id，后台任务的结束通知据它引用这条消息
}

interface UserIdentity {             // 一个人
  platform: string;
  userId: string;
}

// 这一轮的人：按进这一轮的先后排，平台与账号都相同的只留第一个，账号不为空串；空列表即没有人。不带等级、组，也不带是不是 owner：
// 权限服务每次判时现查
type TurnPeople = readonly UserIdentity[];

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
| `inScope` | 范围内门槛：只有动作可能落在某个范围（档位给的本机范围、别的会话的范围）里的工具有。这次碰的全部在范围内（由判定得出）时改用它，判定不在时按普通门槛 | 读写文件的工具 `0` |
| `confirm` | 要不要确认。确认是操作的属性，不分人：工具是一张够这次门槛的人能批的审批，指令是向发出者本人核对意图。管不在范围外的那一次（全部在范围内，或没碰有范围的东西：指令与不声明 `touches` 的工具一直是这种）；范围外一律要确认，不看它 | 派子代理 `true` |

有范围内门槛的声明是两行：范围内 `inScope` 加 `confirm`，范围外 `level` 加一律要确认；落在哪一行由判定定（见下文「守卫流程」）。没写声明的按 `UNDECLARED_POLICY`（只有 owner、要确认）。指令没有范围内门槛（`CommandPolicy` 不含 `inScope`）。各项 owner 都能在 `config.authorityOverrides` 里逐个改。

## 服务接口

```ts
interface AuthorityService {
  // 是否 owner（owners 配置命中 → 拥有一切，level = ∞）
  isOwner(platform: string, userId?: string): boolean;

  // owner 在这个平台登记的账号：配置 owners 里这个平台的第一个，没有时为 undefined。本机控制台（webui 的 console）
  // 恒为 owner，但不是登记的账号，不算。入站正文的发送者前缀据它写 owner 从别的平台往房间里插话的那条（api-message-archive 的 speakerOf）
  ownerOn(platform: string): UserIdentity | undefined;

  // capability 统一闸：null 放行；否则是拒绝原因（字符串或文字对象，读法同 ExecutionGuard 的拒绝原因）
  // 裁决：全局硬禁拒；名单里有人被封禁（level < 0）拒；名单里每个人各自过（是 owner，或等级不低于门槛，或所属权限组覆盖这个
  // 操作），人人都过才放行。空名单按一个查不到记录的人算（0 级、没有组、不是 owner）。等级与组每次判时现查。
  // 门槛取 config.authorityOverrides 里这个能力的 level（带 hash 的那条压过不带的），没有时取 request.level；组的放行条目取自
  // config.authorityGroups。不带 alias 的请求按这个名字此刻登记着的每一条各判一遍，全部过了才放行（见下文「两种写法」）。
  // 门槛不够时拒绝语的当前等级写没过的人里最低的；门槛为只有 owner 时拒绝语写只限 owner
  authorize(people: TurnPeople, request: AuthorizeRequest): string | TextRef | null; // request: { capability, alias?, level, toolGroups? }

  // 名单里每个人的等级都够这个门槛：owner 恒过，封禁（等级为负数）恒不过，其余等级不低于门槛才过；空名单按 0 级；门槛为 'owner'
  // 即只有 owner，meetsLevel(people, 'owner') 就是这一轮的人都是 owner 的账号。不看能力、权限组与硬禁（那些归 authorize），给会话
  // 设置按层固定的门槛用。提供者要实现它
  meetsLevel(people: TurnPeople, threshold: Threshold): boolean;

  // 读一次 owner 在 authorityOverrides 里写的覆盖，交回按这一份查生效声明的函数：一条登记的生效声明是 declared（插件的声明）
  // 叠上覆盖，capability 是不带 hash 的写法、alias 是只指这一条的写法，带 hash 的那条的各项压过不带的。执行守卫判门槛与确认按
  // 的是同一种叠法；工具执行器每次取声明取一个，据它定交给模型的声明里补不补申请参数。交回的函数是调用这一刻的快照，配置之后
  // 改了要重新取。提供者要实现它
  policies(): (capability: CapabilityId, declared: OperationPolicy, alias: CapabilityId) => OperationPolicy;

  // 设置 target 外部身份的等级（覆盖式整数；level=0 默认值且记录里没有备注等别的内容则清记录）。
  // 单 owner 终态：权限只由 owner 管理。调用方自行确保仅 owner 可达（防自授）。
  setUserLevel(target: UserIdentity, level: number): void;

  // 删除用户记录（等级一并清除，回退默认 0）
  removeUser(platform: string, userId: string): void;

  save(): void;
  listUsers(): AuthorityUserEntry[]; // { platform, userId, isOwner, level, note? }
}
```

`OriginTurn` 是一轮的事实，取执行守卫上下文的五项：判发起类别只用 `people` 与 `inbound`，`sessionId`、`platform`、`userId` 是这一轮的事实，给工具调用上下文、触及与子任务用。由入站消息拼一轮用 `originTurnOf`，调用方不各自拼：

```ts
type OriginKind = 'hand' | 'autonomous'; // 人亲手发来的一轮（含它的续做与派出的子任务），或其余
type OriginTurn = Pick<ExecutionGuardContext, 'sessionId' | 'platform' | 'userId' | 'people' | 'inbound'>;

// 一条输入的人：带发起它的那一轮的（续做与子任务）取那一轮的名单，没有时取它自己带的名单（定时任务等注入方写的），再没有时是
// 发言者（插话不带名单，就是发言者），没有发言者的是空名单
function peopleOf(message: IncomingMessage): TurnPeople;

// 由一轮的输入拼这一轮，不查权限服务、不算等级、不判 owner。这一轮的人：各条输入的 peopleOf 按输入先后接起来，平台与账号都相同的
// 只留第一个（owner 的几个账号按字面算几个人）；有一条输入的人为空时整轮是空名单。发言者：各条输入的发言者相同时是他，不同时没有，
// 缺省时取发起它的那一轮的；inbound 取第一条的 { source, fromTurn } 与最近一条输入的 messageId
function originTurnOf(inputs: readonly [IncomingMessage, ...IncomingMessage[]]): OriginTurn;
```

agent 与回复里媒体标记的出站转换用 `originTurnOf(这一轮的输入)` 拼一轮。历史里别人的话、工具读进来的内容都不进这一轮的输入，引用与转发进某条输入的内容算发这条输入的人的。判据见 [plugin-authority](../plugins/plugin-authority.md#发起回合的类别)。

## 守卫流程：门槛、确认与出卡

执行前 `ExecutionGuard` 对这一轮的人（`people`）判一次，名单里每个人此刻的等级与组都现查，不看物理发言者。按的是生效声明：操作的声明叠上 owner 在 `authorityOverrides` 里改的。

1. **判定**：上下文带 `judgments`（对别的会话做事、碰本机）时，判定里有拒的（判不出来历、不可申请）按第一个拒的原因拒，不出卡。
2. **硬禁与封禁**：拒，不出卡，用 `authorize` 的拒绝语。
3. **门槛**：名单里每个人都是等级够或所属组覆盖才过（`authorize` 的轴 A，空名单按 0 级）。带 `judgments`、要碰的全部对这一轮的人在范围内（`withinScope`）时按范围内门槛（没写的按普通门槛），否则按普通门槛。交给它的是这个门槛。
4. **要不要确认**：这个会话开了「免确认」（触及服务的 `boundaryOf` 交的 `noConfirm`；「要人批时」是直接拒绝的不算，触及不在时按没开）的一律不用。此外判定里有带 `ask` 的一律要（碰本机越界或碰受保护的路径，是这个会话的档位定的，受信来源也不免），有在范围外的一律要；其余的看生效声明的 `confirm`，且不是可免的确认。可免的确认：只有 `skipConfirm` 的受信来源（带 `ownerApproved` 的注入即定时任务触发的指令），且只在这一轮的人都是 owner 的账号时。确认的覆盖不分人，关掉了就对所有会话、所有人的一轮都不问（范围外的照样问）。
5. 门槛过了、不用确认：放行。开了「免确认」、门槛不够的直接拒，用 `authorize` 的拒绝语，不出卡；判定里有带 `ask` 的只有这一轮的人全是 owner（`meetsLevel(people, 'owner')`，与卡上只有 owner 能批同一个判据，权限组与门槛覆盖都不放宽它）时放行，否则直接拒、不出卡。

没放行的，指令与工具分开：

- **指令**：由人亲手输入，不出卡。门槛不够拒，用 `authorize` 的拒绝语；要确认的是发出者本人的意图：调用方给了 `confirmIntent` 就调它，发出者确认才执行，没给（例如适配器没给发出者的消息）就无从确认，直接拒。指令一路的这一轮的人是发出者。
- **工具**：由模型调用，要人批。几个人的一轮也照样出卡。判定里有带 `ask` 的只有 owner 能批（卡上的 `approver` 为 `'owner'`），门槛不够的与要确认的由够这次门槛的人批（`approver` 是门槛，批的那一刻按等级算）。判定里有带 `ask` 的，请求带 `asks`（各项的 `ask`，卡上写成「申请的项」），审计的规则写「判定要问：」接各项。依次要：这一轮是人亲手发起的（发起类别为 `hand`，含它的续做与子任务，不论在哪个会话；判据见 [plugin-authority](../plugins/plugin-authority.md#发起回合的类别)）；这个会话的「要人批时」不是直接拒绝（触及不在时按问）；审批服务在；调用里写了原因（`reason`）。缺一条拒，回的话先写要什么（门槛的拒绝语，或「要确认」），再写出不了卡的原因，没写原因的附上照这次调用填好的写法。都满足就调 `approvals.request`，请求的 `people` 是这一轮的人。批了回 `{ ok: true }`，这次调用照这一轮的人执行，不换成批的人；拒绝、过期时把审批服务给的话回给模型，只拒这一个调用；子任务里的请求由审批服务当场按拒绝结算（来源 `subtask`），同样回它给的话。卡在等时出这张卡的依据变了，守卫撤掉这张（请求的 `stale` 断开，审批按撤销结算、来源 `settings-changed`）：这个会话的档位、「要人批时」或「免确认」与卡发出时的值不同，或按此刻的名单与门槛重判，有人被拒（封禁、硬禁）或 `approver` 变了（owner 改了这次用的门槛）。参考实现在 `session-settings:changed` 之后、配置文档变了（host-config 的 `watch`）之后与等级表变了之后重判。

声明了 `touches` 的工具（碰别的会话、碰本机）在调处理函数之前不过守卫：处理函数在做之前经工具调用上下文的 `approveFor`（见 [api-tools](./api-tools.md#toolcallcontext)）交这次要碰的全部目标的判定，执行器把它作为 `judgments` 连同这次调用交给守卫，按上面的流程判一次，门槛、确认与出卡都在这时。范围外的不是拒：按普通门槛、一律要确认，照上面出卡，owner 取范围外的也要批。

## 关键类型（请求）

```ts
interface AuthorizeRequest {
  capability: CapabilityId;        // 操作主能力（tool:<name> / command:<name> / setting:<实例 id>/<键>）
  alias?: CapabilityId;            // 只指一条登记的能力串（tool:<alias> / command:<alias>）：给了的只判那一条，两种写法都认；不给的判这个名字登记着的每一条
  level: Threshold;                 // 操作声明的门槛（工具与指令是权限声明的普通门槛，会话设置项是字段声明的）；owner 在 authorityOverrides 里改过的按改过的
  toolGroups?: readonly string[];   // 被裁决的工具所属的工具分组（工具一路由执行器填）：权限组的 tool-group: 条目按它覆盖，权限服务不反查工具表
}
```

## CapabilityId 命名约定

守卫按 `${type}:${name}` 拼装能力串：

- 工具：`tool:<工具名>`，例 `tool:file_write`
- 指令：`command:<path>`，例 `command:shutdown`

### 两种写法

同名的工具与指令都留着（见 [api-tools](./api-tools.md#同名场所与让位)、[api-commands](./api-commands.md)），每条登记另有一个只指它的写法 alias：`hashedName(name, source)` 算出 `名字_hash`，hash 是 source 的 FNV-1a 32 位散列（按 UTF-16 码元）的前 4 位十六进制，不依赖运行环境。工具与指令的 source 是登记方的实例 id，限场所的工具另接 `\0` 与场所键；重启、重新登记后不变，换了场所后变。

能力串因此有两种写法：`<type>:<名字>` 管所有叫这个名字的，`<type>:<alias>` 只管那一条。守卫上下文带 `alias`，`authorize` 的请求可以带 `alias`：

- 全局禁用：任一个命中即拒；
- 权限组放行：任一个命中即放；
- 门槛覆盖：先叠不带 hash 的，再叠带 hash 的，带 hash 的那条的各项压过不带的。

`authorize` 的请求不带 `alias` 时问的是这个名字：参考实现按这个名字此刻登记着的每一条（权限页列的那些登记）各带上它的 alias 照上面判一遍，全部过了才放行，哪一条没过按那一条的原因拒。同名的几条里 owner 在页上收紧了任何一条都不过，失败时关闭；只有一条登记时与带上它的 alias 判的结果相同。这个名字此刻一条登记都没有的（会话设置项、已撤回的工具）只按不带 hash 的写法判。

插件卸掉以后，存下的带 hash 的写法不会落到同名的另一条上：另一条的 alias 由它自己的实例 id 算。

## 配置字段（declaration merging 注入 `@aalis/core` 的 `ConfigDocument`）

以下字段位于配置文档顶层，由宿主经 `host-config` 服务提供读写。

- `owners?: UserIdentity[]` —— owner 列表（owner = ∞，拥有一切）；写坏的项不算
- `deniedCapabilities?: string[]` —— 全局硬禁用（glob；命中即拒，连 owner 都压过；写坏的项不算）。工具与指令写名字的管所有同名的，写 alias 的只管那一条（见「两种写法」）
- `authorityOverrides?: Record<string, Partial<OperationPolicy>>` —— owner 对单条操作的权限声明的覆盖（能力键 `type:name`，如 `tool:weather`、`setting:<实例 id>/<键>`）：写了的项（`level`、`inScope`、`confirm`）代替插件的声明，门槛可以写成只有 owner，也可以把只有 owner 调低；没写的项照声明，写坏的项不算。不分人，对所有会话生效。工具与指令的键写 alias 的那条压过写名字的
- `authorityGroups?: Record<string, string[]>` —— 权限组：组名 → 放行条目。条目写成 `tool:<名或通配>`、`command:<名或通配>`（写 alias 的只放那一条，通配同 `deniedCapabilities`）或 `tool-group:<工具分组名>`；裸 `*` 与别的前缀不命中任何操作。只加放行，硬禁与封禁照旧先拒，确认照旧。成员关系不在契约里，参考实现记在 users.json

## 管理入口

owner 仅管理权限（无自授）：

- **WebUI authority 页**（owner-only）—— 设等级、管权限组与成员、管覆盖；「操作门槛」先列贡献点 `authority:scope` 交来的各种范围，工具另列它碰的范围（`touches`，按登记的称呼写）
- **`/level`** 指令 —— 设某用户的等级
- **`/perm`** 指令 —— 设某用户所属的权限组

两条指令的处理函数自己核这一轮的人全是 owner：权限组与门槛覆盖放得开指令的门槛，放不开它们。

## 实现者

- [@aalis/plugin-authority](../plugins/plugin-authority.md)

## 相关

- 权限数据（level / note / groups）存于 `data:/users.json`（数据目录的 `state/users.json`）
- 工具的确认经 [api-approval](./api-approval.md) 的 `approvals` 服务（由 `plugin-session-server` 提供）；指令的意图确认由 `plugin-commands` 在同一会话里问发出者
- 用户身份模型 `UserIdentity` 在本 api 包中定义，是全 surface 统一的一个人的身份类型（WebUI action 的 caller 第三参等）；
  这一轮的人 `TurnPeople` 是它的列表
