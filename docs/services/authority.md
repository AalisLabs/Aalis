# authority 服务

## 1. 定位

访问控制服务：在任何敏感操作的边界回答「这个身份此刻能不能执行这个能力」。它把**等级与权限组授权**（轴 A）与**人确认 / HITL**（轴 B）两套正交机制收敛到一个 `authorize()` 闸与执行守卫里：工具门槛不够或要确认时出审批卡（`approvals`），请够门槛的人或 owner 批；指令的确认向发出者本人核对意图。

- 服务注册名：`'authority'`（消费方经 `authority.use` 调用）。
- 契约包：`@aalis/api-authority`（接口 + 类型 + 权限声明的缺省值 `UNDECLARED_POLICY` 与门槛比较 `thresholdRank` + 对 `@aalis/api-host-config` 的 `AalisConfig` 的 declaration merging）。
- 参考实现包：`@aalis/plugin-authority`（见 `packages/plugin-authority/src/index.ts`）。

## 2. 契约（@aalis/api-authority）

### 2.1 权限声明

```ts
// packages/api-authority/src/index.ts
export type Threshold = number | 'owner';  // 门槛：等级（整数），或只有 owner
export interface OperationPolicy {
  level: Threshold;     // 普通门槛
  inScope?: Threshold;  // 范围内门槛：只给动作可能落在某个范围（围栏、取用范围）里的工具，判定这次动作在范围内时改用它
  confirm: boolean;     // 要不要确认
}
export const UNDECLARED_POLICY: OperationPolicy; // { level: 2, confirm: true }：没写声明的操作按它
export function thresholdRank(threshold: Threshold): number; // 比高低用：只有 owner 为正无穷
```

- 轴 A（授权 / 等级）：门槛决定谁能用。范围内门槛在判定这次动作在范围内时改用，判定不在时按普通门槛。
- 轴 B（确认 / HITL）：`confirm` 是否需要「人确认这一步」，与等级正交，**owner 也生效**（防会话内提示注入借权静默调用高危）；
  确认是操作的属性，不分人。

工具的声明写在 `RegisteredTool.policy`，指令的写在 `CommandMeta.policy`（`CommandPolicy`，没有范围内门槛）。三项 owner 都能在
`authorityOverrides` 里逐个改。

### 2.2 服务接口 `AuthorityService`

`packages/api-authority/src/index.ts`：

```ts
export interface AuthorityService {
  // 是否 owner（owners 配置命中 → 拥有 `*`）
  isOwner(platform: string, userId?: string): boolean;

  // owner 在这个平台登记的账号：配置 owners 里这个平台的第一个，没有时为 undefined；本机控制台身份不算
  ownerOn(platform: string): UserIdentity | undefined;

  // 这一轮从哪里来（api-approval 的 OriginKind）：只看消息事实，不看会话类型与受众，不判是不是 owner，不按授权身份判
  originOf(turn: OriginTurn): OriginKind;

  // 这一轮的主体，定本地效果：hand（含随发起它的那一轮的续做与子任务）且这一轮的授权身份是 owner 的为 owner；其余 other
  principalOf(turn: OriginTurn): 'owner' | 'other';

  // 统一权限闸（轴 A）。返回 null 放行；否则为拒绝原因，可以是文字对象：给人看的经出口渲染，给模型的取 toSource。
  // 裁决：deniedCapabilities(全局硬禁) > owner(∞) > 封禁(level < 0) > level >= 门槛 > 所属权限组覆盖
  authorize(identity: UserIdentity | { platform: string; userId?: string },
            request: AuthorizeRequest): string | TextRef | null;

  // 等级够不够这个门槛：owner 恒过、封禁恒不过，不看能力、权限组与硬禁；给按层固定的门槛用（会话设置的层）
  meetsLevel(identity: UserIdentity | { platform: string; userId?: string }, threshold: Threshold): boolean;

  // 一轮的授权身份：各身份是同一个人时取先出现的；不是时是带其中最低等级的无主体，按人给的放行（权限组等）都没有
  turnActorOf(identities: readonly [UserIdentity, ...UserIdentity[]]): UserIdentity;

  // 设 target 外部身份等级（覆盖式整数；level=0 且记录里没有备注等别的内容则清记录）。调用方自保仅 owner 可达。
  setUserLevel(target: UserIdentity, level: number): void;
  removeUser(platform: string, userId: string): void;

  save(): void;
  listUsers(): AuthorityUserEntry[];
}
```

关键入参类型：

```ts
// packages/api-authority/src/index.ts
interface AuthorizeRequest { capability: CapabilityId; level: Threshold; toolGroups?: readonly string[]; } // level 是声明的普通门槛（会话设置项是字段声明的门槛）
interface UserIdentity { platform: string; userId: string; level?: number; } // level 只有无主体（账号为空串）带：几个人的话同在的一轮里他们当中最低的等级，裁决按它；有账号的带了也不看
interface AuthorityUserEntry { platform; userId; isOwner: boolean; level: number; note?: string; }
type OriginTurn = Pick<ExecutionGuardContext, 'sessionId' | 'platform' | 'userId' | 'actor' | 'inbound'>;
```

`CapabilityId` 是 `string`，按惯例为 `<type>:<name>`，如 `tool:exec`、`command:shutdown`（守卫处由 `${g.type}:${g.name}` 拼装，见 `packages/plugin-authority/src/index.ts`）。

### 2.3 执行守卫契约（跨切面）

`commands` / `tools` 服务不直接依赖 authority；它们暴露 `setExecutionGuard()`，由 authority 注入一个守卫函数：

```ts
// packages/api-authority/src/index.ts   守卫上下文（执行前最小信息）
interface ExecutionGuardContext {
  name; type: 'command'|'tool';
  policy: OperationPolicy;           // 权限声明（没写的已按 UNDECLARED_POLICY 补上）；owner 的覆盖由守卫叠上
  sessionId; platform; userId?; args?;
  actor: UserIdentity;               // 授权身份（入站回合里是这一轮的，见 api-authority 的 originTurnOf）：按它裁决；指令一路是发出者
  toolGroups?: readonly string[];    // 工具所属的工具分组（工具一路由执行器填）：原样转给 authorize，权限组的 tool-group: 条目按它覆盖
  skipConfirm?: boolean;             // 受信来源（scheduler 触发的指令）：仍走 authorize；已授权且这一轮的授权身份是 owner 时跳过确认
  turnId?; callId?;                  // 工具调用所在回合与这次调用的 id（agent 工具循环填写）
  inbound?: InboundTurn;             // { source?, fromTurn?, messageId? }：调用所在的入站回合，判发起类别用
  confirmIntent?: () => Promise<boolean>; // 指令用：向发出者本人核对意图
  signal?: AbortSignal;              // 回合中止信号：等审批期间中止即撤销
  reason?: string;                   // 调用里写的原因（工具参数 _approval 的 reason，执行器取出）：出审批卡要它
  take?: readonly TakeJudgment[];    // 取别的会话的东西：声明了 scoped 的工具这次要取的全部目标各自的判定（工具调用上下文的 approveFor 交来）
}
// 放行 { ok: true }；拦截 { ok: false, reason }
type ExecutionGuard = (ctx: ExecutionGuardContext) => Promise<Verdict>;
// 一样东西的判定：判得出来历的，在不在取用范围内与东西的主人；判不出的拒绝。takeInScope(actor, 判定) 答对授权身份在不在范围内
type TakeJudgment =
  | { ok: true; inRange: boolean; holder?: { platform: string; userId: string } | 'owner' }
  | { ok: false; reason: string | TextRef };
```

`take` 只在声明了 `scoped` 的工具的处理函数调 `approveFor` 时给：执行器在处理函数之前不过守卫，处理函数取之前交判定，守卫这时判一次（门槛、确认与出卡）。判法见 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡)：判定里有拒的拒、不出卡；要取的全部对授权身份在范围内（`takeInScope`）且声明了范围内门槛时按范围内门槛，否则按普通门槛；出卡时范围外的都属于同一个主人（不是 owner）的，他本人也能批。

没有注入守卫时，参考实现 plugin-tools / plugin-commands 按 fail-closed 处理：等同所有人都是默认等级（`DEFAULT_AUTHORITY`）、没人能确认。普通门槛高于默认等级或要确认的操作一律拒绝，其余照常执行。

### 2.4 配置字段（declaration merging 注入 `AalisConfig`）

`packages/api-authority/src/index.ts` 把 authority 域业务字段注入 `@aalis/api-host-config` 的 `AalisConfig`（配置文档契约本身不知道任何权限语义）。这些字段位于配置文档顶层，参考实现经 `host-config` 服务读取，改动后以 `save()` 落盘：

| 字段 | 含义 |
|---|---|
| `owners?: UserIdentity[]` | owner 列表，owner = `*`，拥有一切 |
| `deniedCapabilities?: string[]` | 全局能力硬禁（glob），命中即拒，**连 owner 都压过** |
| `authorityOverrides?: Record<string, Partial<OperationPolicy>>` | owner 逐条改操作的权限声明（键 `type:name`，含 `setting:<实例 id>/<键>`）：写了的项（`level`、`inScope`、`confirm`）代替插件的声明，没写的项照声明，写坏的项不算；不分人，对所有会话生效 |
| `authorityGroups?: Record<string, string[]>` | 权限组：组名 → 放行条目（`tool:…`、`command:…` 可带通配，`tool-group:<分组名>`）；只加放行，硬禁与封禁照旧先拒。成员记在参考实现的 users.json 里 |
| `network?: { blockPrivate?; denyCidrs?; allowedPorts? }` | SSRF 出口闸，注入进程级网络策略，`safeFetch` 按它判定（见第 6 节） |

## 3. 谁提供 / 谁消费

**提供方（参考实现）**：`@aalis/plugin-authority`。工具的审批卡经 `approvals`（`@aalis/api-approval`，由 plugin-session-server 提供）发出，它缺席时要出卡的工具调用一律拒绝。
- 注册：`caps.provide.use(authority, manager)`，`packages/plugin-authority/src/index.ts`（`new AuthorityManager(...)`）。
- 裁决纯函数：`packages/plugin-authority/src/authority-model.ts`（`resolveAccess` / `matchAnyCap` / 门槛的写法 `isThreshold` / 发起回合类别 `originKind`）。
- 策略层 / 状态：`packages/plugin-authority/src/authority-manager.ts`（`AuthorityManager implements AuthorityService`）。
- 数据层：`packages/plugin-authority/src/user-store.ts`（`users.json` 等级存储，经 storage 服务）。

**消费方**：

| 消费点 | 文件 | 用法 |
|---|---|---|
| commands / tools 服务 | `packages/plugin-authority/src/index.ts` | `commands.follow` / `tools.follow` 调 `setExecutionGuard(guard)` 注入闸（反向注入），返回的清理调 `setExecutionGuard(undefined)` 摘掉 |
| plugin-tools 执行点 | `packages/plugin-tools/src/tools.ts` | 执行前把工具的权限声明（没写的按 `UNDECLARED_POLICY`）连同调用上下文交给 `this._guard({...})`（带上工具的分组 `toolGroups`），拒绝即拦截 |
| plugin-commands 执行点 | `packages/plugin-commands/src/index.ts` | 人亲手输入的指令带 `confirmIntent`，守卫需要确认时经它问发出者本人 |
| plugin-gateway 入站 | `packages/plugin-gateway/src/index.ts` | 以 `isOwner` 作 `roomClass` 的 owner 谓词判会话的房间类别，`owner-only` 的跳过触发与流控（结构性放行）；缺席时没有人是 owner |
| plugin-file-reader 附件描述 | `packages/plugin-file-reader/src/index.ts` | 以 `isOwner` 作 `roomClass` 的 owner 谓词判会话的房间类别，`room` 的不内联上传的文件；缺席时没有人是 owner |
| 入站正文的发送者前缀 | `packages/api-message-archive/src/index.ts`（`speakerOf`，plugin-message-archive、plugin-trigger-laya、plugin-agent 调） | 以 `isOwner` 判房间类别与授权身份是不是 owner，owner 从别的平台往房间里插话时以 `ownerOn` 取 owner 在房间所在平台登记的账号写进前缀；缺席时没有人是 owner |
| 权限页 | `packages/plugin-authority/src/index.ts` | 设置里的声明式页面（用户等级、权限组、owner、操作门槛、禁用），处理函数经闭包里本次激活的 manager 调用；组成员的读写（`setUserGroups`、带组的用户列表）只在 manager 上，不在契约里 |

## 4. 写一个 provider（替换默认 authority 实现）

绝大多数作者**不需要**重写 authority——参考实现已覆盖单 owner 个人 bot 的全部场景。只有当你要换一套裁决模型（如接你自己的 RBAC / 外部 IAM）时才重写；那时务必把两套机制都实现完整，否则会破坏全框架的安全边界。

### 4.1 必须实现 vs 可选

`AuthorityService` 没有「可选」方法。第一方插件跨包只调用 `isOwner`、`ownerOn`（存档、触发判定与 agent 据它写发送者前缀）、`principalOf`（媒体的取用判据据它判本机文件）、`turnActorOf`（agent 与回复里媒体标记的转换经 originTurnOf 据它取一轮的授权身份）、`authorize`（指令的帮助据它过滤，会话设置据它裁决写入）、`meetsLevel`（会话设置按层固定的门槛）、`listUsers`，其余方法由参考实现自己的守卫与管理面使用，是替换实现时需要提供的完整面。行为侧最小可用集是：

- **必须**：`isOwner`、`ownerOn`、`originOf`、`principalOf`、`turnActorOf`、`authorize`（轴 A）、`meetsLevel`、`save`、`listUsers`，以及注入 commands / tools 的执行守卫（轴 B 在守卫里完成）。
- **管理面用**：`setUserLevel`、`removeUser`（权限页的等级动作与 `/level` 调）。权限组的成员（`setUserGroups`）只在参考实现上，替换实现要自己提供管理入口。
- **裁决不变量（必须保留）**：`deniedCapabilities` 硬禁 **压过 owner**；封禁先于等级与组，所属组只加放行；等级不够、所属组也不覆盖即不放行，**绝不让发起者本人批**（杜绝自我提权）：指令拒，工具只能出卡请够门槛的人批（取别的会话的东西时，范围外的都属于同一个主人的，主人本人也能批）；要确认的操作只在 `skipConfirm` 且这一轮的授权身份是 owner 时免；只对这一轮的授权身份裁决；几个人的话同在的一轮的授权身份是带最低等级的无主体，谁的权限组都不放行；工具的确认只经 owner 批；出不出卡按这一轮从哪里来判、不按授权身份判，只有人亲手发起的一轮（含它的续做与子任务，不论在哪个会话、是谁）出卡；批过的调用照这一轮的授权身份执行，不换成批的人。

### 4.2 注册（provide）

DI 按名解析：同名 `'authority'` 的多家提供者中，消费方选中哪一家按「本插件偏好 > 全局偏好 > priority > 位次」（见 docs/concepts/service-model.md）。要让你的实现覆盖参考实现，注册时给更高优先级：

```ts
provide.use(authority, new MyAuthority(...), { priority: 50 }); // 高于默认 0 即覆盖
```

`provide.use` 第三参支持 `priority` / `label` 等元数据；按整体框架惯例 per-entry 注册用 `entryId: '${lifecycle.use.id}/<sub>'`（authority 是单实例服务，无需子条目）。**不要**仅靠移除参考实现来「让位」——显式优先级更明确可靠。

### 4.3 双源元数据必须同步

提供的服务与 `uses` 有两套独立元数据源（见 docs/concepts/manifest-metadata.md），代码与 package.json 必须一致：

```ts
// src/index.ts
uses: { commands: optional(commands), tools: optional(tools) }; // 反向注入守卫，故 optional
// apply 里：provide.use(authority, impl)
```
```jsonc
// package.json
{ "aalis": { "service": { "provides": ["authority"], "optional": ["commands", "tools"] } } }
```

### 4.4 可编译最小骨架

```ts
import type { OriginKind } from '@aalis/api-approval';
import { authority, takeInScope } from '@aalis/api-authority';
import type {
  AuthorityService,
  AuthorityUserEntry,
  AuthorizeRequest,
  ExecutionGuardContext,
  OriginTurn,
  Threshold,
  UserIdentity,
  Verdict,
} from '@aalis/api-authority';
import { commands } from '@aalis/api-commands';
import { tools } from '@aalis/api-tools';
import { definePlugin, optional, provide } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

class MyAuthority implements AuthorityService {
  isOwner(platform: string, userId?: string) { /* owners 命中判定 */ return false; }
  ownerOn(_p: string): UserIdentity | undefined { return undefined; }
  originOf(turn: OriginTurn): OriginKind {
    // 按这一轮从哪里来判：不在入站回合里为 autonomous，续做与子任务随发起它的那一轮……（判据见 plugin-authority）
    return 'autonomous';
  }
  principalOf(turn: OriginTurn): 'owner' | 'other' {
    // hand 且这一轮的授权身份是 owner 为 owner（判据见 plugin-authority）
    return 'other';
  }
  authorize(id: { platform: string; userId?: string }, req: AuthorizeRequest): string | TextRef | null {
    // 1) deniedCapabilities 硬禁（压过 owner） 2) owner 放行 3) 等级不低于门槛（req.level，'owner' 即只有 owner）
    return null; // null 放行；字符串或文字对象是拒绝原因
  }
  meetsLevel(id: { platform: string; userId?: string }, threshold: Threshold): boolean {
    // owner 恒过，封禁恒不过，其余等级不低于门槛（'owner' 即只有 owner）
    return false;
  }
  turnActorOf(ids: readonly [UserIdentity, ...UserIdentity[]]): UserIdentity {
    // 都是同一个人时取先出现的；不是时是无主体，带各身份有效等级里最低的那个（owner 高于任何等级）
    return ids.length === 1 ? ids[0] : { platform: ids[0].platform, userId: '' };
  }
  setUserLevel(_t: UserIdentity, _l: number) {}
  removeUser(_p: string, _u: string) {}
  listUsers(): AuthorityUserEntry[] { return []; }
  save() {}
}

export default definePlugin({
  name: '@aalis/plugin-my-authority',
  uses: { provide, commands: optional(commands), tools: optional(tools) },
  apply({ provide, commands, tools }) {
    const impl = new MyAuthority();
    provide.use(authority, impl);
    const guard = async (g: ExecutionGuardContext): Promise<Verdict> => {
      const capability = `${g.type}:${g.name}`;
      // 取别的会话的东西（声明了 scoped 的工具经 approveFor 交来判定）：判不出来历的拒；要取的全部在范围内、声明了范围内门槛的按它
      const take = g.take ?? [];
      for (const judgment of take) if (!judgment.ok) return judgment;
      const inScope = g.take !== undefined && take.every(judgment => judgment.ok && takeInScope(g.actor, judgment));
      const level = inScope && g.policy.inScope !== undefined ? g.policy.inScope : g.policy.level;
      // 按等级裁决这一轮的授权身份
      const denied = impl.authorize(g.actor, { capability, level, toolGroups: g.toolGroups });
      if (denied) return { ok: false, reason: denied };
      if (!g.policy.confirm) return { ok: true };
      // 要确认：指令调 g.confirmIntent，工具出审批卡请 owner 批（approvals.request）；做不到就拒，不能当作放行
      return { ok: false, reason: `操作已取消：${capability} 需要确认` };
    };
    // 停用时摘掉：守卫闭包里是这次激活的状态，摘掉后 commands / tools 退回 fail-closed
    commands.follow(svc => {
      svc.setExecutionGuard(guard);
      return () => svc.setExecutionGuard(undefined);
    });
    tools.follow(svc => {
      svc.setExecutionGuard(guard);
      return () => svc.setExecutionGuard(undefined);
    });
  },
});
```

## 5. 标准消费方式

### 5.1 绝大多数插件作者：不直接调 authority

工具/指令的权限**只靠声明**——在登记时写权限声明 `policy`，守卫自动生效，**无需手写 `authority.use`**：

```ts
// 工具：RegisteredTool.policy，packages/api-tools/src/index.ts
tools.use.register({
  name: 'exec', /* ... */,
  policy: { level: 'owner', inScope: 0, confirm: true }, // 普通门槛只有 owner，范围内门槛 0；执行前由 owner 审批
});
// 真实例：packages/plugin-tool-system/src/tools/shell.ts（exec 工具）
// 指令：CommandMeta.policy，packages/api-commands/src/index.ts（指令没有范围内门槛）
commands.use.command('level <target:string> <level:number>', '设等级', { policy: { level: 'owner', confirm: false } }); // packages/plugin-authority/src/index.ts
```

守卫调用：执行点把工具的权限声明（没写的按 `UNDECLARED_POLICY`）放进 `guard({ name, type, policy, ... })`，拒绝即拦截（`packages/plugin-tools/src/tools.ts`）。

### 5.2 直接消费 authority 服务（管理面 / 自定义 surface）

业务句柄 `authority.use` 是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。可选依赖先看 `present`：

```ts
if (!authority.present) throw new Error('Authority 服务不可用'); // 可选依赖：缺失要兜底
const auth = authority.use;
if (caller && !auth.isOwner(caller.platform, caller.userId)) throw new Error('只有 owner 可管理权限');
auth.setUserLevel({ platform, userId }, level);
auth.save();
```

消费方判空的真实写法见 `packages/plugin-commands/src/index.ts`（`authority.present` 为 `false` 时按非 owner、等级 0 处理）。要让 owner 在新的界面上应答审批，经 `approvals.use.registerSurface(name)` 登记审批面（见 docs/api/api-approval.md），不经 authority。

### 5.3 错误边界

- `authorize` 同步返回，`null` = 放行，其余（字符串或文字对象）是拒绝原因，不要当成功值。读法见[多语言指南「读别的插件交来的文字」](../guide/i18n.md#读别的插件交来的文字)：给人看的经出口渲染，给模型的取 `toSource`。
- 守卫拒绝（`{ ok: false, reason }`）时，工具执行器把 `toSource(reason)` 以 `{ error }` JSON 返回给 LLM（`tools.ts`），不抛异常。

## 6. 能力 / 风险 → 影响

### 6.1 裁决优先级（轴 A，`authority-model.ts` 的 `resolveAccess`）

首个命中即决：

1. `deniedCapabilities` glob 命中 → **拒**（压过 owner，保 `deny > owner` 不变量；这是配置总闸，非 per-user）。
2. `isOwner` → **放行**（owner = ∞）。
3. 封禁（`level < 0`）→ **拒**（门槛设成负数、所属组覆盖都不放行）。
4. `level >= 门槛` → 放行。
5. 所属权限组的放行条目覆盖这个操作 → 放行；否则拒。`tool-group:` 条目按请求的 `toolGroups` 比，其余按能力串匹配（通配同 `deniedCapabilities`），写法不对的条目不命中；成员指向没定义的组不放行。

门槛（`authority-manager.ts` 的 `authorize`）：`authorityOverrides[cap].level` 写了且写对时取它，否则取请求的 `level`（工具与指令是权限声明的普通门槛，会话设置项是字段声明的门槛，没写的只有 owner），按 `thresholdRank` 比高低（只有 owner 为正无穷）。参考实现的守卫按生效声明取门槛：普通门槛；带取用判定（`take`）、要取的全部对授权身份在范围内（api-authority 的 `takeInScope`）且声明了范围内门槛时取范围内门槛。另有 `meetsLevel(identity, threshold)`：只看等级够不够（owner 恒过、封禁恒不过），不看能力、权限组与硬禁，给会话设置按层固定的门槛用。owner 等级 `OWNER_RANK = +Infinity`，未登记身份的等级 `DEFAULT_AUTHORITY = 0`。

### 6.2 确认轴（轴 B，对 owner 同样生效）

confirm 与等级**正交**，对 owner 同样生效。守卫顺序见 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡)：取用判定里有拒的拒；硬禁与封禁拒；门槛（`authorize`，轴 A）过了、不用确认（轴 B）的放行；其余指令拒或问发出者，工具出卡或拒（`packages/plugin-authority/src/index.ts`）。

确认怎么做（`packages/plugin-authority/src/index.ts` 的守卫）：
- 要不要确认取生效的声明：插件声明的 `confirm`，owner 在 `authorityOverrides` 里写了的按写的（`policyOf`，`authority-manager.ts`）。覆盖不分人，对所有会话、所有人的一轮生效。
- 免确认只有 `skipConfirm`（scheduler 触发的指令），且只在**这一轮的授权身份是 owner** 时（守卫上下文的 `actor`，不看物理发言者）；它**不绕 `authorize`**（仍评估等级，防提权）。
- 指令：调 `confirmIntent` 向发出者本人核对意图（plugin-commands 只给人亲手输入的指令带上）；没有就拒。
- 工具：出一张审批卡，要确认的只有 owner 能批，只是门槛不够的够门槛的人能批；取别的会话的东西时，范围外的目标都属于同一个主人、又不是 owner 的，他本人也能批（请求带 `holder`）。只在人亲手发起的一轮出（`authority-model.ts` 的 `originKind` 为 `hand`，含它的续做与派出的子任务，不论在哪个会话、是谁），出卡前的其余条件见 [plugin-authority](../plugins/plugin-authority.md)；发起它的那一轮不是人亲手的（定时任务、编排与它们派的子任务等）直接拒、不出卡。批过的调用照这一轮的授权身份执行，不换成批的人。审批服务不在时立即拒。

### 6.3 网络出口（SSRF）

authority 在 `apply` 时把 `config.network` 注入进程级网络策略：`setNetworkPolicy(config.get('network') ?? {})`（`packages/plugin-authority/src/index.ts`）。宿主配置文档变了（`host-config:changed` 带 `document`）再注入一次，改了即时生效。注入在初始化一开始做，不等等级表读完。权限插件没在运行时不注入：从没激活过的（如 storage 一直没有提供者），策略是默认的，只拦内网地址，`denyCidrs` 与 `allowedPorts` 不生效；激活过又停下的，策略停在最后一次注入的样子，之后改 `network` 要等它重新激活才生效。写错时策略处于「配置有误」，经出网闸的请求一律失败，权限插件照常激活、裁决不受影响（见 docs/utils/network-guard.md）。SSRF 防护归属在权限域，但实际守卫在 `@aalis/util-network-guard` 的 `safeFetch`——**由 LLM/用户 URL 触发的出口必须走 `safeFetch`**，本地固定服务（ollama/onebot daemon）走裸 fetch 不受影响。详见 docs/concepts/security-model.md。

## 7. 边界与注意事项

- **守卫是反向注入，时序敏感**：authority 经 `commands.follow` / `tools.follow` 注入守卫（`packages/plugin-authority/src/index.ts`）。任何一方未上线时另一方退化：没 authority → tools/commands 无守卫，需要鉴权或确认的操作全拒；没 `approvals` → 要出卡的工具调用全拒。重写时保持 `follow`（provider 重启会重新触发），不要用一次性 `services.use.get`（无依赖边）。
- **owner 判定含内置本地控制台身份**：`platform ∈ {webui, cli}` 且 `userId === 'console'` 恒为 owner（`authority-manager.ts`）。这是设计而非后门——`platform` 由适配器填写，远端用户无法伪造成 `cli`/`webui`，能填这两个平台名的只有本进程内代码（已具完全能力）。因此新增平台适配器**不得**把自身 platform 命名为 `cli` 或 `webui`；暴露新的本地 surface 时也注意别误用 `console` 这个 userId。

## 8. 交叉链接

- docs/plugins/plugin-authority.md — 权限系统总览（等级与权限组的设计与配置面）。
- docs/concepts/security-model.md — 威胁模型、SSRF / `safeFetch`、插件作者责任边界。
- docs/api/api-approval.md — 审批：在场、排队、时限、应答核验与审计。
- docs/concepts/service-model.md — DI 按名解析、priority、覆盖同名服务。
- docs/concepts/lazy-service-access.md — 消费 authority 的业务句柄为什么是活的。
- docs/concepts/manifest-metadata.md — `aalis.service` 与 definePlugin 双源元数据同步。
- docs/concepts/storage-uri-grammar.md — `users.json` 等级存储经 storage 服务；storage 不是沙盒。
- docs/plugins/plugin-tools.md / docs/plugins/plugin-commands.md — 工具/指令的权限声明（`policy`）怎么生效。
