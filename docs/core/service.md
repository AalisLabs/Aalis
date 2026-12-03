# 服务：描述符、按名解析、偏好

插件通过**服务描述符**声明与发布服务；容器按名保存多个提供者，每个消费方按「本插件偏好 > 全局偏好 > 优先级 > 位次」选中其中一家。

**源码**: `packages/core/src/composition/descriptors.ts`、`packages/core/src/composition/binding.ts`、`packages/core/src/primitives/services.ts`、`packages/core/src/composition/core-services.ts`

消费与发布的插件侧入口见 [插件定义与能力](context.md)。本页补描述符、容器投影、以及动态查询 / 偏好（`services`）。

## 描述符

一个服务有两张面：容器中的提供者登记，与消费方通过描述符得到的两层接口——选择层（`ServiceSelection`，core 定义，每个服务都一样）与业务层（契约定义）。容器保存 `provide` 交进来的实现对象本身；描述符的 `bind` 用资源口为消费方的这次激活造业务层。两层的形状见 [插件定义与能力](context.md#选择层与业务层)。

```typescript
import { defineService } from '@aalis/core';

interface Clock {
  now(): number;
}

// 普通调用型：不给 bind，业务层就是按 Clock 形状转发的活句柄
export const clock = defineService<Clock>('clock');

// 注册型：给 bind，用资源口的 registrar / follow / track 造自动归属的登记方法
interface Inbox {
  add(handler: (msg: string) => void): () => void;
}
export interface BoundInbox extends Inbox {
  register(handler: (msg: string) => void): () => void;
}
export const inbox = defineService<Inbox, BoundInbox>('inbox', port => {
  const entries = port.registrar<{ id: string; handler: (msg: string) => void }>({
    key: item => item.id,
    register: (provider, item) => provider.add(item.handler),
  });
  // 只加 register，其余成员沿原型链落到活句柄上
  return Object.assign(Object.create(port.provider) as BoundInbox, {
    register: (handler: (msg: string) => void) => entries.add({ id: 'default', handler }),
  });
});
```

- 契约包导出描述符（**值导入**，进 `dependencies`，不是 type-only）。类型与绑定实现随描述符走，不需要一张全局服务名 → 类型表。
- 服务身份是描述符的 `name`。契约包装了两份也指向同一服务；同一服务名以不同的描述符对象登记时照常登记，`provide` 处记一条 warn 点名两边（无关契约撞名，或同一契约包装了两份）。第三方契约的服务名带包名前缀，见 [契约包](../design/api-packages.md)。
- 描述符与 `optional()` 包装造出即冻结：改 `name`、换 `bind`、加字段都不生效（严格模式下抛 `TypeError`）。插件定义的 `uses` 只收 `defineService` / `optional()` 造出来的那个对象，手写的同形对象与展开出来的副本在定义校验处（`definePlugin` 与注册）拒绝，报「不是服务描述符（应为 defineService 的结果）」。`provide.use` 与 `app.bind` 不做这道检查：`provide.use` 只读服务名，没有服务名（缺、不是字符串、空白）即抛错。
- 进程里只能有一份 `@aalis/core`：另一份副本造的描述符、`optional` 包装在定义校验处（`definePlugin` 与注册）一律拒绝，错误写明「来自另一份 @aalis/core」；宿主 runtime 在 import 插件前也会核对包目录并只拒载该插件。插件以 peerDependencies 引用 core，排查见 [第三方插件开发者指南](../guide/third-party-plugin.md#two-cores)。
- `provide.use(descriptor, impl)` 按描述符约束实现类型。
- Core 默认登记的五项基础服务与第三方服务共用容器、描述符和 `bind`；`uses` 中的 required / optional 规则也相同。基础服务以 `exclusive` 登记，防止同名接口指向另一套实现；这项登记策略第三方同样可以使用。
- 领域能力（LLM 的 `vision` / `tool_calling`）挂在服务实例 / model handle 的元数据上，由各 `-api` 的 helper 筛选，不进内核 DI。

### 资源口：binder 的范围

消费方每次激活装配 `uses` 时，core 为每项声明造一个选择层，并对每个目标各调一次描述符的 `bind`，返回值就是该目标的业务句柄：`use` 的目标是本插件选中的那一家（随偏好与上下线换人），`of(id)` 的目标按 id 固定那一家，`list()` 条目的 `use` 与 `follow` 交给 `attach` 的句柄的目标钉在那一条登记上（首次取用时各调一次 `bind`）。钉住的目标作废时（`follow` 这次挂载的清理落定；`list()` 的条目撤回之后的下一次 `list()`），它的 `bind` 经资源口登记的跟随、登记与 `track` 随之撤回，不留到激活关闭。bind 可以包装业务方法（如 `llm` 给请求附上调用方 id：`chat: req => port.provider.chat({ ...req, caller: port.id })`）、加登记方法，改不了选谁。传入的 `BindingPort` 是 binder 接入这次激活生命周期的全部入口。经它登记的东西随这次激活撤回，异步的撤回由关闭等到、拒绝被接住；不经它持有的东西（模块级缓存、交给别处的闭包）core 看不见，也不会替它清理。

- `follow(attach)`：随提供者换人的有状态资源。换人时先跑上次返回的清理（异步的等它落定）再挂新实例，下线与关闭时清理。提供者变更的那次调用返回之前驱动它（`registrar` 同），先于选择层 `watch` 的回调；跟随的挂载或清理回调是被一次服务变更驱动的时候，回调里又发布、撤回服务的，引出的跟随排到这一次变更驱动完之后（通知不嵌套）。
- `registrar({ key, register })`：按键登记到提供者上的条目。同键以后调用的那次为准（替换先前那条），提供者换人时整体重挂，关闭时与原语在同一步里同步撤回。
- `track(off, label?)`：binder 自己持有、不属于任何提供者的资源，例如它自建的定时器或对外部来源的订阅。`off` 在这次激活的撤回段执行；返回一次性的退订，手动退订启动的异步清理同样由关闭等到。
- `id` / `identity` / `logger`：这次激活的逻辑名与资源身份（见下文），以及它的日志器（这个插件登记时派生的那一个，各次激活共用）。
- `provider` / `present`：目标那一家的活句柄（规则同业务句柄：每次访问成员重新解析，缺席时访问成员抛错；提供者是函数时可直接调用），与它此刻在不在。在转发之上加或改成员用 `Object.assign(Object.create(port.provider), { ... })`。

跟提供者有关的状态用 `follow`，按键登记的条目用 `registrar`，两者都不合适时才用 `track`。

第三方登记契约（`BindingPort` / `Registrar`）见 [枢纽服务](../design/hub-services.md)。

## 内置服务的登记

五项内置服务（`lifecycle` / `logger` / `config` / `provide` / `services`）与第三方服务走同一条登记路径：加载插件前，根激活经 `provide` 以 `exclusive` 登记它们，同样经过 `provide` 的校验、触发服务变更、归属根激活。唯一的例外是 `provide` 自身：根激活要先取得 `provide` 才能登记其余四项，因此 `provide` 的提供者由 `ActivationHost` 直接写入容器一次来自举。插件管理面 `plugins` 同样由根激活经 `provide` 独占登记。宿主路径 `host-paths`、读日志 `host-logs`、配置文档 `host-config`、重启 `host-restart`、关机 `host-shutdown` 与插件来源 `plugin-source` 不在 core，由宿主在根上提供（Node 宿主 `@aalis/runtime` 同样独占登记）。

事件、钩子与贡献点不是内置服务：`events` / `hooks` / `contributions` 的契约在 `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions`，由插件 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions` 以普通（非独占）登记提供，见 [api-events](../api/api-events.md)、[api-hooks](../api/api-hooks.md)、[api-contributions](../api/api-contributions.md)。

内置服务在容器中的提供者是函数 `(identity: symbol) => 门面`：传入一次激活的身份，返回给这次激活用的接口（`lifecycle`、`config`、`provide` 每次激活一份，`logger` 是它那条登记的、各次激活共用，`services` 各方共用），经这个接口登记的回调与服务都归这次激活。内置描述符的 `bind` 是 `port => port.provider(port.identity)`，只用公开的资源口；业务句柄在装配时就取好这次激活的门面，本次激活拆卸之后门面照常可用。提供者按身份认出调用方的激活，认不出就抛错。与第三方服务一样，提供者不核对 `uses` 里的声明：经 `services.use.get(logger)` 动态查到的是提供者函数，以调用方自己的 `identity` 调用，得到的是它自己的门面。

## 资源身份

资源口的 `identity` 是这次激活的不透明资源身份（`symbol`）。`id` 是日志、展示、路由用的逻辑名；core 的归属与核对用 `identity`，不从 `id` 字符串推断。枢纽服务在自己的登记本上记下的 `port.id` 只用于展示与按登记方分层，撤回由 `registrar` 交回的退订驱动。

资源口的 `seat` 是这次激活的登记位次：宿主的根是空串，插件激活是它的实例 id。枢纽服务给跨插件的登记排次序时先比它的码元序，同一位次再按登记先后，与同优先级的服务提供者同一条规则；第一方的钩子链与事件监听这样排，插件重启不改变次序。

`identity` 是调用方身份：提供者据它认出调用方、把登记归到这次激活。它按激活区分，同一 `id` 的前后两次激活（如 reload 前后）身份不同，旧激活迟到的释放不会落到新激活上；按插件持久的状态（命名空间、存档）用 `id`。内置服务按这种方式为每个调用方交出门面；第三方契约包也可以同样提供按调用方区分的服务：提供者登记为 `(identity) => 接口`，描述符的 `bind` 以 `port.identity` 取用，提供者按身份保存的状态由 `bind` 经 `port.follow` 释放（attach 里以 `port.identity` 取得接口，返回的清理调用接口的释放方法），提供者换人与这次激活关闭时都会释放。binder 不要把 `identity` 交给这次激活以外的代码，否则别处的登记会记到这次激活名下。

## 解析顺序

同一服务名可有多个提供者，挑选规则只有一条，见 [选择层与业务层](context.md#选择层与业务层)。`services.get` / `all` 与不给 `for` 的 `inspect` 按全局口径，不看本插件偏好；无提供者时 `get` 返回 `undefined`。

`provide.use(descriptor, impl, { exclusive: true })` 要求这个服务名下没有其他登记；该条目存在期间，任何第二条登记都被拒绝。它不改变解析顺序，也不会让这条登记一直占着这个服务名；退订后可以重新登记。

## ServiceView

容器对外交出条目的投影，每次读都是新对象，改投影字段不影响容器；投影不包含清理归属：

```typescript
interface ServiceView<T = unknown> {
  instance: T;
  contextId: string;  // 注册者逻辑身份（展示 / 偏好 / 路由），清理不按它认
  priority: number;
  label?: unknown;    // 展示值（字符串或文字对象），core 原样转交
}
```

`services.use.all(key)` 返回该投影的数组快照，顺序遵循「全局偏好 > 优先级 > 位次」。选择层的 `list()` 给的是 `ProviderEntry`（`id` / `label` / `priority` / `selected` / `basis` / `use`），按本插件的口径排序，不含原始实例。

`instance` 是登记进容器的对象本身，直接序列化会连同提供者的内部状态一起带出去。展示与对外输出用 `services.inspect(key, { for? })`（`get` / `all` 的用途见 [动态查询](context.md#动态查询-services)）：返回 `contextId` / `seat` / `priority` / `label` / `exclusive` / `selected`，选中的那一条另带 `basis`，不含实例（`seat` 是登记方的位次：宿主的根是空串，插件是它的实例 id）；给 `for`（插件实例 id）按那个插件的解析顺序排列，不给按全局口径。WebUI 的服务列表与插件详情里各插件此刻的选择都用这一元数据入口。

## 行为边界

- 业务句柄的规则见 [选择层与业务层](context.md#选择层与业务层)。
- 关闭的先后只看本插件声明为 required 的服务，按服务名算：与本插件都被定下要关时，这些服务的每一家提供者都等本插件关完才开始关，不只是选中的那一家；optional 不参与。
- `services.get` / `services.all` 给的是原始实例：存起来不会跟着换人。它们不增加声明、不计入激活条件、不自动跟随，也不排关闭的先后。提供者关闭期间仍可能拿空；需要声明等待与跟随的，写进 `uses` 并使用 `follow`。
- 顶层 required 没有站得住的提供者时插件停在 `pending`，有了之后重新激活；选中的那一家换人不重启消费者。
- 消费方的跟随与登记在提供者 `provide` 那次调用返回之前就到达（在被服务变更驱动的跟随回调里 `provide` 的，排到那次变更驱动完之后才到）：提供者先完成初始化再 `provide`。

## `services`：动态查询与偏好

管理、展示面用。插件在 `uses` 里声明 `services` 后经 `services.use` 拿到：

```typescript
interface Services {
  get(key: ServiceDescriptor | string): unknown | undefined;
  all(key: ServiceDescriptor | string): ServiceView[];
  inspect(key: ServiceDescriptor | string, scope?: { for?: string }): ServiceInfo[];
  names(): string[];
  preferred(key: ServiceDescriptor | string, scope?: { for?: string }): string | undefined;
  prefer(key: ServiceDescriptor | string, contextId: string, scope?: { for?: string }): void;
  unprefer(key: ServiceDescriptor | string, scope?: { for?: string }): void;
}
```

有描述符就用描述符（带类型）；只有运行期字符串（URL、配置里的服务名）就用名字，类型由调用方收窄。

`names` 列出此刻有提供者的服务名。

动态查内置服务拿到的是提供者函数，不是门面：以调用方自己的 `identity` 调用才得到门面，认不出的身份即抛错。要用内置服务，在 `uses` 里声明它。

`prefer(key, contextId, scope?)` 设偏好，无视 priority：给 `scope.for`（插件实例 id）是那个插件的本插件偏好，不给是全局偏好。一律记下：指向的那家不在场照样记下，在场后生效；它不在时按下一级挑。独占服务同样如此，独占条目存续期间没有别家可选，指向别家的偏好在那期间不生效。切换偏好触发服务变更：业务句柄随之打到新选中的那一家，`follow` 订阅者按选中的变化重挂，选择层的 `watch` 随之调用。偏好只由用户经管理面写，普通插件不调 `prefer` / `unprefer`：WebUI 设置「系统」的服务偏好与配置项 `servicePreferences` 设的是全局偏好，插件详情的服务偏好与配置项 `pluginServicePreferences` 设的是本插件偏好（见 [运行态与配置文档](config.md#服务偏好)）。

跨多 entry 按会话持久化选择，推荐走请求维度的 hint（把选择存在用户 profile），而不是容器维度的偏好——`prefer` 是进程级的（全局，或按插件实例），不适合 per-user。参见 [plugin-author-guide §13](../plugin-author-guide.md#_13-用户偏好放哪里-——-per-user-不进容器)。

## ServiceContainer

容器不外露：注册走 `provide.use(descriptor, impl)`，消费走 `uses` 后的选择层或 `services.use.get`，宿主同样经 `app.bind` 取这两项。

容器按名字存取，不认识类型——实现是否满足契约由描述符在 `provide` 处约束。`register` 的 `owner` 是清理归属，必填（激活门面自动传入）。`unregisterByOwner` 按 owner 而非 contextId 批量清理，同名激活互不误清。

宿主要用内置五项的接口经 `app.bind`，如 `app.bind({ lifecycle }).lifecycle.use`；动态查询与登记元数据经 `app.bind({ services }).services.use`。

哪个插件此刻在提供什么，看实际的登记：`services.inspect` 的每一条带登记方的位次 `seat`（宿主的根是空串，插件是它的实例 id），本次激活以任何逻辑身份登记的条目都算它的。条目 id 的格式由服务契约约定，core 不检查。
