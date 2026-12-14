# authority 服务

## 1. 定位

访问控制服务：在任何敏感操作的边界回答「这一轮的人此刻能不能执行这个能力」。它把**等级与权限组授权**（轴 A）与**人确认 / HITL**（轴 B）两套正交机制收敛到一个 `authorize()` 闸与执行守卫里：工具门槛不够或要确认时出审批卡（`approvals`），请够门槛的人或 owner 批；指令的确认向发出者本人核对意图。

- 服务注册名：`'authority'`（消费方经 `authority.use` 调用）。
- 契约包：`@aalis/api-authority`（接口 + 类型 + 权限声明的缺省值 `UNDECLARED_POLICY` 与门槛比较 `thresholdRank` + 对 `@aalis/core` 的 `ConfigDocument` 的 declaration merging）。
- 参考实现包：`@aalis/plugin-authority`（见 `packages/plugin-authority/src/index.ts`）。

## 2. 契约（@aalis/api-authority）

### 2.1 权限声明

```ts
// packages/api-authority/src/index.ts
export type Threshold = number | 'owner';  // 门槛：等级（整数），或只有 owner
export interface OperationPolicy {
  level: Threshold;     // 普通门槛
  inScope?: Threshold;  // 范围内门槛：只给动作可能落在某个范围（档位给的本机范围、别的会话的范围）里的工具，这次碰的全部在范围内时改用它
  confirm: boolean;     // 要不要确认：不在范围外的那一次看它，范围外一律要确认
}
export const UNDECLARED_POLICY: OperationPolicy; // { level: 'owner', confirm: true }：没写声明的操作按它
export function thresholdRank(threshold: Threshold): number; // 比高低用：只有 owner 为正无穷
```

- 轴 A（授权 / 等级）：门槛决定谁能用。范围内门槛在判定这次动作在范围内时改用，判定不在时按普通门槛。有范围内门槛的声明是两行：
  范围内 `inScope` 加 `confirm`，范围外 `level` 加一律要确认。
- 轴 B（确认 / HITL）：`confirm` 是否需要「人确认这一步」，与等级正交，**owner 也生效**（防会话内提示注入借权静默调用高危）；
  确认是操作的属性，不分人。

工具的声明写在 `RegisteredTool.policy`，指令的写在 `CommandMeta.policy`（`CommandPolicy`，没有范围内门槛）。各项 owner
都能在 `authorityOverrides` 里逐个改。

### 2.2 服务接口 `AuthorityService`

`packages/api-authority/src/index.ts`：

```ts
export interface AuthorityService {
  // 是否 owner（owners 配置命中 → 拥有 `*`）
  isOwner(platform: string, userId?: string): boolean;

  // owner 在这个平台登记的账号：配置 owners 里这个平台的第一个，没有时为 undefined；本机控制台身份不算
  ownerOn(platform: string): UserIdentity | undefined;

  // 统一权限闸（轴 A）。返回 null 放行；否则为拒绝原因，可以是文字对象：给人看的经出口渲染，给模型的取 toSource。
  // 名单里每个人各自按 deniedCapabilities(全局硬禁) > owner(∞) > 封禁(level < 0) > level >= 门槛 > 所属权限组覆盖 判，
  // 人人都过才放行；空名单按一个查不到记录的人（0 级、没有组、不是 owner）。等级与组每次判时现查
  authorize(people: TurnPeople, request: AuthorizeRequest): string | TextRef | null;

  // 名单里每个人的等级都够这个门槛：owner 恒过、封禁恒不过，空名单按 0 级，不看能力、权限组与硬禁；给按层固定的门槛用
  //（会话设置的层）。meetsLevel(people, 'owner') 即这一轮的人都是 owner 的账号
  meetsLevel(people: TurnPeople, threshold: Threshold): boolean;

  // 读一次 owner 的覆盖，交回按这一份查生效声明的函数：插件的声明叠上覆盖（带 hash 的那条压过不带的），执行守卫判门槛与确认按
  // 同一种叠法。工具执行器每次取声明取一个，据它定交给模型的声明里补不补申请参数。交回的是调用这一刻的快照，配置改了要重新取
  policies(): (capability: CapabilityId, declared: OperationPolicy, alias: CapabilityId) => OperationPolicy;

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
interface AuthorizeRequest { capability: CapabilityId; alias?: CapabilityId; level: Threshold; toolGroups?: readonly string[]; } // level 是声明的普通门槛（会话设置项是字段声明的门槛）；alias 是只指一条登记的写法，不给时判这个名字登记着的每一条
interface UserIdentity { platform: string; userId: string; } // 一个人
type TurnPeople = readonly UserIdentity[]; // 这一轮的人：按先后排、去掉重复的，账号不为空串；空列表即没有人。不带等级
interface AuthorityUserEntry { platform; userId; isOwner: boolean; level: number; note?: string; }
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
  people: TurnPeople;                // 这一轮的人（入站回合里由 api-authority 的 originTurnOf 拼）：按它裁决，每次判时现查；指令一路是发出者
  toolGroups?: readonly string[];    // 工具所属的工具分组（工具一路由执行器填）：原样转给 authorize，权限组的 tool-group: 条目按它覆盖
  skipConfirm?: boolean;             // 受信来源（scheduler 触发的指令）：仍走 authorize；已授权且这一轮的人都是 owner 的账号时跳过确认
  turnId?; callId?;                  // 工具调用所在回合与这次调用的 id（agent 工具循环填写）
  inbound?: InboundTurn;             // { source?, fromTurn?, messageId? }：调用所在的入站回合，判发起类别用
  confirmIntent?: () => Promise<boolean>; // 指令用：向发出者本人核对意图
  signal?: AbortSignal;              // 回合中止信号：等审批期间中止即撤销
  reason?: string;                   // 调用里写的原因（工具参数 _approval 的 reason，执行器取出）：出审批卡要它
  request?: Readonly<Record<string, unknown>>; // 调用里写的出沙箱申请（_approval 的 request）：没写原因时回的写法照它填
  judgments?: readonly Judgment[];    // 声明了 touches 的工具这次要碰的全部目标各自的判定（工具调用上下文的 approveFor 交来）：对别的会话做的事，或碰本机
}
// 放行 { ok: true }；拦截 { ok: false, reason }
type ExecutionGuard = (ctx: ExecutionGuardContext) => Promise<Verdict>;
// 一个目标的判定（对别的会话做的一件事，或碰本机的一个目标）：放行的带在不在范围内，归人所有的东西（如定时任务）带主人（一个或几个人），
// 要 owner 批的带 ask；判不出或不可申请的拒绝。withinScope(people, 判定) 答对这一轮的人在不在范围内（有主人的，要这一轮的人都在主人里）
type Judgment =
  | { ok: true; inRange: boolean; holders?: readonly [UserIdentity, ...UserIdentity[]]; ask?: string | TextRef }
  | { ok: false; reason: string | TextRef };
```

`judgments` 只在声明了 `touches` 的工具的处理函数调 `approveFor` 时给：执行器在处理函数之前不过守卫，处理函数做之前交判定，守卫这时判一次（门槛、确认与出卡）。判法见 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡)：判定里有拒的拒、不出卡；要碰的全部对这一轮的人在范围内（`withinScope`）时按范围内门槛（没写的按普通门槛）与 `confirm`，否则按普通门槛、一律要确认；有带 `ask` 的只有 owner 能批，卡上写申请的项。

没有注入守卫时，参考实现 plugin-tools / plugin-commands 按 fail-closed 处理：等同所有人都是默认等级（`DEFAULT_AUTHORITY`）、没人能确认。普通门槛高于默认等级或要确认的操作一律拒绝，声明了 `touches` 的工具交来的判定里有对这一轮的人在范围外的或要问的也拒（它们要人批），其余照常执行。

### 2.4 配置字段（declaration merging 注入 `ConfigDocument`）

`packages/api-authority/src/index.ts` 把 authority 域业务字段注入 `@aalis/core` 的 `ConfigDocument`（配置文档契约本身不知道任何权限语义）。这些字段位于配置文档顶层，参考实现经 `host-config` 服务读取，改动后以 `save()` 落盘：

| 字段 | 含义 |
|---|---|
| `owners?: UserIdentity[]` | owner 列表，owner = `*`，拥有一切；写坏的项不算 |
| `deniedCapabilities?: string[]` | 全局能力硬禁（glob），命中即拒，**连 owner 都压过**；写坏的项不算 |
| `authorityOverrides?: Record<string, Partial<OperationPolicy>>` | owner 逐条改操作的权限声明（键 `type:name`，含 `setting:<实例 id>/<键>`）：写了的项（`level`、`inScope`、`confirm`）代替插件的声明，没写的项照声明，写坏的项不算；不分人，对所有会话生效 |
| `authorityGroups?: Record<string, string[]>` | 权限组：组名 → 放行条目（`tool:…`、`command:…` 可带通配，`tool-group:<分组名>`）；只加放行，硬禁与封禁照旧先拒。成员记在参考实现的 users.json 里 |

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
| 入站正文的发送者前缀 | `packages/api-message-archive/src/index.ts`（`speakerOf`，plugin-message-archive、plugin-trigger-laya、plugin-agent 调） | 以 `isOwner` 判房间类别与发言者是不是 owner，owner 从别的平台往房间里插话时以 `ownerOn` 取 owner 在房间所在平台登记的账号写进前缀；缺席时没有人是 owner |
| 权限页 | `packages/plugin-authority/src/index.ts` | 设置里的声明式页面（用户等级、权限组、owner、操作门槛、禁用），处理函数经闭包里本次激活的 manager 调用；组成员的读写（`setUserGroups`、带组的用户列表）只在 manager 上，不在契约里 |

## 4. 写一个 provider（替换默认 authority 实现）

绝大多数作者**不需要**重写 authority——参考实现已覆盖单 owner 个人 bot 的全部场景。只有当你要换一套裁决模型（如接你自己的 RBAC / 外部 IAM）时才重写；那时务必把两套机制都实现完整，否则会破坏全框架的安全边界。

### 4.1 必须实现 vs 可选

`AuthorityService` 没有「可选」方法。第一方插件跨包只调用 `isOwner`、`ownerOn`（存档、触发判定与 agent 据它写发送者前缀）、`authorize`（指令的帮助据它过滤，会话设置据它裁决写入，按条过滤的检索工具据它定范围外的记录给不给，编排的节点往已有会话送消息前据它判运行身份）、`meetsLevel`（会话设置按层固定的门槛，回复里本机路径的媒体标记的门槛，以及判这一轮是不是 owner）、`policies`（工具执行器据它定交给模型的声明里补不补申请参数），其余方法由参考实现自己的守卫与管理面使用，是替换实现时需要提供的完整面。行为侧最小可用集是：

- **必须**：`isOwner`、`ownerOn`、`authorize`（轴 A）、`meetsLevel`、`policies`、`save`、`listUsers`，以及注入 commands / tools 的执行守卫（轴 B 在守卫里完成）。
- **管理面用**：`setUserLevel`、`removeUser`（权限页的等级动作与 `/level` 调）。权限组的成员（`setUserGroups`）只在参考实现上，替换实现要自己提供管理入口。
- **裁决不变量（必须保留）**：`deniedCapabilities` 硬禁 **压过 owner**；封禁先于等级与组，所属组只加放行；等级不够、所属组也不覆盖即不放行，**门槛不够的发起者批不了自己的这一次**（杜绝自我提权）：指令拒，工具只能出卡请够门槛的人批，发起者本人不够门槛、不在能批的人里；只是要确认的（门槛够了），够门槛的发起者自己也能批；范围外一律要确认；要确认的操作只在 `skipConfirm` 且这一轮的人都是 owner 的账号时免，或会话开了「免确认」时不出卡、门槛不够即拒，判定要问的只在这一轮的人全是 owner 时直接做；只对这一轮的人裁决，名单里每个人各自过、人人都过才放行，等级与组每次判时现查，空名单按 0 级、不是 owner；工具的确认由够这次门槛的人批，判定要问的只经 owner 批；出不出卡按这一轮从哪里来判、不按这一轮是谁判，只有人亲手发起的一轮（含它的续做与子任务，不论在哪个会话、是谁）出卡，子任务里的由审批服务当场拒；批过的调用照这一轮的人执行，不换成批的人。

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
import { authority, withinScope } from '@aalis/api-authority';
import type {
  AuthorityService,
  AuthorityUserEntry,
  AuthorizeRequest,
  ExecutionGuardContext,
  OperationPolicy,
  Threshold,
  TurnPeople,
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
  authorize(people: TurnPeople, req: AuthorizeRequest): string | TextRef | null {
    // 名单里每个人各自判（空名单按一个查不到记录的人）：1) deniedCapabilities 硬禁（压过 owner） 2) owner 放行
    // 3) 等级不低于门槛（req.level，'owner' 即只有 owner）；人人都过才放行
    return null; // null 放行；字符串或文字对象是拒绝原因
  }
  meetsLevel(people: TurnPeople, threshold: Threshold): boolean {
    // 名单里每个人：owner 恒过，封禁恒不过，其余等级不低于门槛（'owner' 即只有 owner）；空名单按 0 级
    return false;
  }
  policies(): (capability: string, declared: OperationPolicy, alias: string) => OperationPolicy {
    // 读一次你记的覆盖，交回按它把插件的声明叠上覆盖的函数：守卫判门槛与确认、工具执行器补不补申请参数都按这种叠法
    return (_capability, declared) => declared;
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
      // 声明了 touches 的工具经 approveFor 交来判定（对别的会话做事、碰本机）：有拒的拒；要碰的全部在范围内的按范围内门槛
      //（没写的按普通门槛）与 confirm，有在范围外的按普通门槛、一律要确认
      const judgments = g.judgments ?? [];
      for (const judgment of judgments) if (!judgment.ok) return judgment;
      const out = judgments.some(judgment => judgment.ok && !withinScope(g.people, judgment));
      const level = g.judgments !== undefined && !out ? (g.policy.inScope ?? g.policy.level) : g.policy.level;
      const confirm = out || g.policy.confirm;
      // 按等级裁决这一轮的人
      const denied = impl.authorize(g.people, { capability, level, toolGroups: g.toolGroups });
      if (denied) return { ok: false, reason: denied };
      // 判定里有要问的（带 ask）同样要确认
      const asked = judgments.some(judgment => judgment.ok && judgment.ask !== undefined);
      if (!confirm && !asked) return { ok: true };
      // 要确认：指令调 g.confirmIntent，工具出审批卡请人批（approvals.request）；做不到就拒，不能当作放行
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
  policy: { level: 'owner', inScope: 0, confirm: false }, // 普通门槛只有 owner，范围内门槛 0；要不要问由触及的判定定
  touches: ['local:exec', 'local:read', 'local:write', 'local:network'], // 碰的范围：处理函数交判定时才过守卫，权限页照它列出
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

消费方判空的真实写法见 `packages/plugin-commands/src/commands.ts` 的 `permits`（`authority.present` 为 `false` 时按非 owner、等级 0、没人能确认处理，与没有守卫时执行路径的 fail-closed 同一判据 `needsAuthority`）。要让 owner 在新的界面上应答审批，经 `approvals.use.registerSurface(name)` 登记审批面（见 docs/api/api-approval.md），不经 authority。

### 5.3 错误边界

- `authorize` 同步返回，`null` = 放行，其余（字符串或文字对象）是拒绝原因，不要当成功值。读法见[多语言指南「读别的插件交来的文字」](../guide/i18n.md#读别的插件交来的文字)：给人看的经出口渲染，给模型的取 `toSource`。
- 守卫拒绝（`{ ok: false, reason }`）时，工具执行器把 `toSource(reason)` 以 `{ error }` JSON 返回给 LLM（`tools.ts`），不抛异常。

## 6. 能力 / 风险 → 影响

### 6.1 裁决优先级（轴 A，`authority-model.ts` 的 `resolveAccess`）

首个命中即决：

1. `deniedCapabilities` glob 命中 → **拒**（压过 owner，保 `deny > owner` 不变量；这是配置总闸，非 per-user）。
2. 封禁（`level < 0`）→ **拒**（门槛设成负数、所属组覆盖都不放行；owner 的等级是 ∞，落不进这一步）。
3. `level >= 门槛` → 放行（owner 的 ∞ 在这一步放行，任何门槛都压不过它）。
4. 所属权限组的放行条目覆盖这个操作 → 放行；否则拒。`tool-group:` 条目按请求的 `toolGroups` 比，其余按能力串匹配（通配同 `deniedCapabilities`），写法不对的条目不命中；成员指向没定义的组不放行。

门槛（`authority-manager.ts` 的 `authorize`）：`authorityOverrides` 里这个能力的 `level` 写了且写对时取它（带 alias 的那条压过不带的），否则取请求的 `level`（工具与指令是权限声明的普通门槛，会话设置项是字段声明的门槛，没写的只有 owner），按 `thresholdRank` 比高低（只有 owner 为正无穷）。参考实现的守卫按生效声明取门槛：普通门槛；带判定（`judgments`）、要碰的全部对这一轮的人在范围内（api-authority 的 `withinScope`）时取范围内门槛（没写的取普通门槛）。名单里每个人各自按上面四步判，人人都过才放行，拒绝语里的当前等级是没过的人里最低的；空名单按一个查不到记录的人判。请求不带 alias 时按这个名字此刻登记着的每一条（权限页列的指令与工具的登记）各带上它的 alias 判一遍，全部过了才放行，同名的几条里收紧了任何一条都不过；一条登记都没有的只按不带 hash 的写法判（见 [api-authority 的两种写法](../api/api-authority.md#两种写法)）。另有 `meetsLevel(people, threshold)`：只看名单里每个人的等级够不够（owner 恒过、封禁恒不过），不看能力、权限组与硬禁，给会话设置按层固定的门槛用。owner 等级 `OWNER_RANK = +Infinity`，未登记身份的等级 `DEFAULT_AUTHORITY = 0`。

### 6.2 确认轴（轴 B，对 owner 同样生效）

confirm 与等级**正交**，对 owner 同样生效。守卫顺序见 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡)：取用判定里有拒的拒；硬禁与封禁拒；门槛（`authorize`，轴 A）过了、不用确认（轴 B）的放行；其余指令拒或问发出者，工具出卡或拒（`packages/plugin-authority/src/index.ts`）。

确认怎么做（`packages/plugin-authority/src/index.ts` 的守卫）：
- 要不要确认：有在范围外的与判定里有要问的一律要；其余看生效声明的 `confirm`，owner 在 `authorityOverrides` 里写了的按写的（`policyOf`，`authority-manager.ts`）。覆盖不分人，对所有会话、所有人的一轮生效。审计写明要确认是因为范围外、声明的还是覆盖的。
- 免确认有两处。`skipConfirm`（scheduler 触发的指令）只免声明的确认，且只在**这一轮的人都是 owner 的账号**时（守卫上下文的 `people`，不看物理发言者）；它**不绕 `authorize`**（仍评估等级，防提权）。会话设置「免确认」（触及服务 `boundaryOf` 交的 `noConfirm`，「要人批时」是直接拒绝的不算）：一律不出卡，够门槛的直接做，不够的直接拒；判定要问的只有这一轮的人全是 owner（`meetsLevel(people, 'owner')`，与卡上只有 owner 能批同一个判据，权限组与门槛覆盖都不放宽它）时直接做，否则直接拒。
- 指令：调 `confirmIntent` 向发出者本人核对意图（plugin-commands 只给人亲手输入的指令带上）；没有就拒。
- 工具：出一张审批卡（几个人的一轮也一样），门槛不够的与要确认的由够这次门槛的人批，判定要问的只有 owner 能批。只在人亲手发起的一轮出（`authority-model.ts` 的 `originKind` 为 `hand`，含它的续做与派出的子任务，不论在哪个会话、是谁；子任务里的请求由审批服务当场按拒绝结算），出卡前的其余条件见 [plugin-authority](../plugins/plugin-authority.md)；发起它的那一轮不是人亲手的（定时任务、编排与它们派的子任务等）直接拒、不出卡。批过的调用照这一轮的人执行，不换成批的人。审批服务不在时立即拒。

## 7. 边界与注意事项

- **守卫是反向注入，时序敏感**：authority 经 `commands.follow` / `tools.follow` 注入守卫（`packages/plugin-authority/src/index.ts`）。任何一方未上线时另一方退化：没 authority → tools/commands 无守卫，需要鉴权或确认的操作全拒；没 `approvals` → 要出卡的工具调用全拒。重写时保持 `follow`（provider 重启会重新触发），不要用一次性 `services.use.get`（无依赖边）。
- **owner 判定含内置本地控制台身份**：`platform === 'webui'` 且 `userId === 'console'` 恒为 owner（`authority-manager.ts`）。这是设计而非后门——`platform` 由适配器填写，远端用户无法伪造成 `webui`，能填这个平台名的只有本进程内代码（已具完全能力）。因此新增平台适配器**不得**把自身 platform 命名为 `webui`；暴露新的本地 surface 时也注意别误用 `console` 这个 userId。

## 8. 交叉链接

- docs/plugins/plugin-authority.md — 权限系统总览（等级与权限组的设计与配置面）。
- docs/concepts/security-model.md — 威胁模型、SSRF（网络服务的 `fetchUntrusted`）、插件作者责任边界。
- docs/api/api-approval.md — 审批：在场、排队、时限、应答核验与审计。
- docs/concepts/service-model.md — DI 按名解析、priority、覆盖同名服务。
- docs/concepts/lazy-service-access.md — 消费 authority 的业务句柄为什么是活的。
- docs/concepts/manifest-metadata.md — `aalis.service` 与 definePlugin 双源元数据同步。
- docs/concepts/storage-uri-grammar.md — `users.json` 等级存储经 storage 服务；storage 不是沙盒。
- docs/plugins/plugin-tools.md / docs/plugins/plugin-commands.md — 工具/指令的权限声明（`policy`）怎么生效。
