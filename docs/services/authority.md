# authority 服务

## 1. 定位

访问控制服务：在任何敏感操作的边界回答「这一轮的人此刻能不能执行这个能力」。它把**等级与权限组授权**（轴 A）与**人确认 / HITL**（轴 B）两套正交机制收敛到一个 `authorize()` 闸与执行守卫里：工具门槛不够或要确认时出审批卡（`approvals`），请够门槛的人或 owner 批；指令的确认向发出者本人核对意图。

- 服务注册名：`'authority'`（消费方经 `authority.use` 调用）。
- 契约包：`@aalis/api-authority`（接口 + 类型 + 权限声明的缺省值 `UNDECLARED_POLICY` 与门槛比较 `thresholdRank` + 对 `@aalis/core` 的 `ConfigDocument` 的 declaration merging）。
- 参考实现包：`@aalis/plugin-authority`（见 `packages/plugin-authority/src/index.ts`）。

## 2. 契约（@aalis/api-authority）

权限声明、服务接口 `AuthorityService`、执行守卫的上下文与判定、注入配置文档的字段见 [api-authority](../api/api-authority.md)，本篇不再重列。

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
| plugin-tools 执行点 | `packages/plugin-tools/src/tools.ts` | 把工具的权限声明（没写的按 `UNDECLARED_POLICY`）连同调用上下文交给 `this._guard({...})`（带上工具的分组 `toolGroups`），拒绝即拦截：没声明 `touches` 的在调处理函数之前交，声明了的在处理函数调 `approveFor` 时连同判定（`judgments`）交 |
| plugin-commands 执行点 | `packages/plugin-commands/src/index.ts` | 人亲手输入的指令带 `confirmIntent`，守卫需要确认时经它问发出者本人 |
| plugin-gateway 入站 | `packages/plugin-gateway/src/index.ts` | 以 `isOwner` 作 `roomClass` 的 owner 谓词判会话的房间类别，`owner-only` 的跳过触发与流控（结构性放行）；缺席时没有人是 owner |
| plugin-file-reader 附件描述 | `packages/plugin-file-reader/src/index.ts` | 以 `isOwner` 作 `roomClass` 的 owner 谓词判会话的房间类别，`room` 的不内联上传的文件；缺席时没有人是 owner |
| 入站正文的发送者前缀 | `packages/api-message-archive/src/index.ts`（`speakerOf`，plugin-message-archive、plugin-trigger-laya、plugin-agent 调） | 以 `isOwner` 判房间类别与发言者是不是 owner，owner 从别的平台往房间里插话时以 `ownerOn` 取 owner 在房间所在平台登记的账号写进前缀；缺席时没有人是 owner |
| 权限页 | `packages/plugin-authority/src/index.ts` | 设置里的声明式页面（用户等级、权限组、owner、操作门槛、禁用），处理函数经闭包里本次激活的 manager 调用；组成员的读写（`setUserGroups`、带组的用户列表）只在 manager 上，不在契约里 |

## 4. 写一个 provider（替换默认 authority 实现）

绝大多数作者**不需要**重写 authority——参考实现已覆盖单 owner 个人 bot 的全部场景。只有当你要换一套裁决模型（如接你自己的 RBAC / 外部 IAM）时才重写；那时务必把两套机制都实现完整，否则会破坏全框架的安全边界。

### 4.1 必须实现 vs 可选

`AuthorityService` 没有「可选」方法，五个方法第一方插件跨包都在调：`isOwner`、`ownerOn`（存档、触发判定与 agent 据它写发送者前缀）、`authorize`（指令的帮助据它过滤，会话设置据它裁决写入，按条过滤的检索工具据它定范围外的记录给不给，编排的节点往已有会话送消息前据它判运行身份）、`meetsLevel`（会话设置按层固定的门槛，回复里本机路径的媒体标记的门槛，以及判这一轮是不是 owner）、`policies`（工具执行器据它定交给模型的声明里补不补申请参数）。行为侧最小可用集是：

- **必须**：`isOwner`、`ownerOn`、`authorize`（轴 A）、`meetsLevel`、`policies`，以及注入 commands / tools 的执行守卫（轴 B 在守卫里完成）。
- **管理入口自己提供**：等级、备注与权限组的管理（权限页、`/level`、`/perm`）在参考实现里，经它自己的类调，不在契约上；换掉参考实现时它们一并不在，替换实现要自己提供管理入口。
- **裁决不变量（必须保留）**：照 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡) 与 `authorize` 的契约裁决，防提权的几条不能放宽：`deniedCapabilities` 硬禁压过 owner，门槛不够的发起者批不了自己的这一次，批过的调用照这一轮的人执行、不换成批的人。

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
      // 带上只指这一条登记的写法：不带时按这个名字登记着的每一条判，同名的另一条被收紧时这一条也过不了
      const denied = impl.authorize(g.people, { capability, alias: `${g.type}:${g.alias}`, level, toolGroups: g.toolGroups });
      if (denied) return { ok: false, reason: denied };
      // 判定里有要问的（带 ask）同样要确认
      const asked = judgments.some(judgment => judgment.ok && judgment.ask !== undefined);
      if (!confirm && !asked) return { ok: true };
      // 要确认：指令调 g.confirmIntent，工具出审批卡请人批（approvals.request），等的期间 g.signal 断开即作废；做不到就拒，不能当作放行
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
  definition: { type: 'function', function: { name: 'exec' /* description、parameters */ } },
  /* handler 等 */
  policy: { level: 'owner', inScope: 0, confirm: false }, // 普通门槛只有 owner，范围内门槛 0；要不要问由触及的判定定
  touches: ['local:exec', 'local:read', 'local:write', 'local:network'], // 碰的范围：处理函数交判定时才过守卫，权限页照它列出
});
// 真实例：packages/plugin-tool-system/src/tools/shell.ts（exec 工具）
// 指令：CommandMeta.policy，packages/api-commands/src/index.ts（指令没有范围内门槛）
commands.use.command('level <target:string> <level:number>', '设等级', { policy: { level: 'owner', confirm: false } }); // packages/plugin-authority/src/index.ts
```

守卫调用：执行点把工具的权限声明（没写的按 `UNDECLARED_POLICY`）放进 `guard({ name, type, policy, ... })`，拒绝即拦截（`packages/plugin-tools/src/tools.ts`）。

### 5.2 直接消费 authority 服务（自定义 surface）

业务句柄 `authority.use` 是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。可选依赖先看 `present`：

```ts
if (!authority.present) throw new Error('Authority 服务不可用'); // 可选依赖：缺失要兜底
const auth = authority.use;
if (!auth.meetsLevel(people, 'owner')) throw new Error('只有 owner 能用'); // people：这一轮的人
const denied = auth.authorize(people, { capability: 'tool:memory_recall', level: 1 }); // 判这一轮的人能不能用这一项
if (denied) return toSource(denied);
```

消费方判空的真实写法见 `packages/plugin-commands/src/commands.ts` 的 `permits`（`authority.present` 为 `false` 时按非 owner、等级 0、没人能确认处理，与没有守卫时执行路径的 fail-closed 同一判据 `needsAuthority`）。要让 owner 在新的界面上应答审批，经 `approvals.use.registerSurface(name)` 登记审批面（见 docs/api/api-approval.md），不经 authority。

### 5.3 错误边界

- `authorize` 同步返回，`null` = 放行，其余（字符串或文字对象）是拒绝原因，不要当成功值。读法见[多语言指南「读别的插件交来的文字」](../guide/i18n.md#读别的插件交来的文字)：给人看的经出口渲染，给模型的取 `toSource`。
- 守卫拒绝（`{ ok: false, reason }`）时，工具执行器把 `toSource(reason)` 以 `{ error }` JSON 返回给 LLM（`tools.ts`），不抛异常。

## 6. 能力 / 风险 → 影响

### 6.1 裁决优先级（轴 A）

首个命中即定：全局硬禁、封禁、等级够门槛、所属权限组覆盖。每一步的细节与门槛的取法见 [plugin-authority](../plugins/plugin-authority.md) 的「等级模型（轴 A）」，`authorize` 与 `meetsLevel` 的契约见 [api-authority](../api/api-authority.md#服务接口)。

### 6.2 确认轴（轴 B，对 owner 同样生效）

confirm 与等级正交，对 owner 同样生效。守卫什么时候被调、交回什么见 [api-authority 的守卫流程](../api/api-authority.md#守卫流程-门槛、确认与出卡)，参考实现的次序与怎么确认、出卡与撤卡见 [plugin-authority](../plugins/plugin-authority.md#确认-轴-b-与出卡) 的「确认（轴 B）与出卡」。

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
