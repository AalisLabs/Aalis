# 核心类型定义

`@aalis/core` 导出的是运行时基础设施。业务服务接口、消息、工具、指令等一律在 `@aalis/api-*` / `@aalis/schema-*`，类型随服务描述符走，core 不持有领域词汇。

**源码**：`packages/core/src/index.ts` 把内核的包根 `packages/kernel/src/index.ts` 原样带出（内核值导出的固定清单见 `test/kernel/purity.test.ts`），另加 `App` 与宿主的装配；内核的类型按分层散在 `packages/kernel/src` 的 `types/`、`primitives/`、`resources/`、`composition/`、`orchestration/`。

一律从包根 `@aalis/core` 导入。`package.json` 的 `exports` 只开放包根与 `@aalis/core/package.json`（读版本号用），`@aalis/core/dist/…` 等深路径报 `ERR_PACKAGE_PATH_NOT_EXPORTED`（清单由 `test/architecture/core-layer.test.ts` 核对）；`@aalis/kernel` 的 `exports` 同形，由 `test/kernel/package-exports.test.ts` 连同 Node 实测核对。

领域接口请到对应契约包查阅，文档入口：[api 包](../api/README.md) 与 [服务](../services/README.md)。

---

## 插件定义

```typescript
interface PluginMeta {} // 内核里字面为空；额外字段由契约包 declaration merging 挂上

interface PluginDefinition<U = {}> extends PluginMeta {
  name: string;
  uses?: U;
  apply(caps: BoundOf<U>): void | Promise<void>;
}

function definePlugin<U extends object = {}>(
  definition: PluginDefinition<U> & { uses?: CheckedUses<U> },
): PluginDefinition<U>;
```

内核与 `App` 不看 `name` 的写法；没另给实例 id 的登记以它为实例 id，实例 id 只要求没被占用（宿主根占着 `root` 与空串）。内核只声明它读的这三项，别的字段由读它的一方挂到 `PluginMeta` 上：`displayName`（字符串或文字对象）、`configSchema`、`reusable`（宿主读）与 `hostConfigKeys` 由 `@aalis/core` 声明，`subsystem` 与 `extends` 由 `@aalis/api-webui` 声明。

`uses` 逐项核对：某一项不是描述符（也不是 `optional()` 的返回值）时，编译错误只落在这一项上，其余绑定照常推导，apply 里不会连带出现「类型为 never」的报错。

### PluginMeta 增强

内核对 `PluginMeta` 的字段零感知，只原样带在定义上：

```typescript
// @aalis/core：配置表单是插件配置的唯一声明来源
declare module '@aalis/kernel' {
  interface PluginMeta {
    configSchema?: ConfigSchema;
  }
}

// @aalis/api-webui：仅用于前端展示
declare module '@aalis/core' {
  interface PluginMeta {
    extends?: ExtendDeclaration; // { events?: string[]; hooks?: string[] }
  }
}
```

写 `definePlugin({ configSchema, extends, … })` 时，对应包必须在编译图里（值导入或 `import type {}`），否则字段在类型上不存在。`App` 不解释 `configSchema`：默认值回填与按 schema 裁剪未知字段属宿主政策（`@aalis/core` 的配置同步，由宿主接上，见 [运行态与配置文档](config.md)）。

### 注册表条目

```typescript
type PluginState = 'pending' | 'activating' | 'active' | 'deactivating' | 'disabled' | 'disposed' | 'error';

interface PluginEntry {
  definition: PluginDefinition;
  instanceId: string;          // 登记时给的；没给的是 definition.name
  state: PluginState;
  failure?: unknown;           // 激活失败时抛出的原值；抛出的是 undefined 时换成 Error('undefined')
}

```

内核抛出的错误挂的 `code` 与数据是 `KernelFailure`，往外报的一条是 `KernelSignal`；`setFailureWords` 收的写句子的函数交回 `FailureWords`（`message` 与要挂到错误上的别的属性）：见 [内核的代号](kernel-codes.md)。

公开类型不声明内部激活记录。`getPlugin()` 交出调用时刻的浅快照：之后的状态变化不改它，要最新的就再调一次或看 `getStatus()`，写它也进不了注册表；宿主的 `app.plugins.getPlugin` 交出的条目另带 `config`（类型 `PluginEntry & { config: Record<string, unknown> }`），是当前配置的一份拷贝，`definition` 是这条登记的定义对象（登记时交的，`reload` 换过就是换上的那一个；字段在交来时已取定，改它不生效），状态与配置变更须经管理 API。状态摘要 `PluginStatusEntry` 同样带 `failure`，另含 `waitingFor`（只在 `deactivating` 时有：它还在等的别的激活的 id，空数组就是在等它自己的初始化、撤回或清理）；`uses` 是声明里各项的服务名与是否 required，每项为 `{ service, kind: 'required' | 'optional' }`，零声明为 `[]`。Core 基础服务也计入。定义上的各项经 `getPlugin(instanceId)` 从 `entry.definition` 读取；配置见 [插件管理](plugin.md)。

---

## 描述符与绑定

```typescript
interface ServiceDescriptor<P, B = P> {
  readonly name: string;
  bind(port: BindingPort<P>): B;
}

interface ServiceSelection<B> {
  list(): ProviderEntry<B>[];
  readonly use: B;
  readonly present: boolean;
  follow(attach: (handle: B) => FollowCleanup): () => void;
  watch(fn: () => void | Promise<void>): () => void;
}

interface ProviderEntry<B> {
  readonly id: string;
  readonly label?: unknown;
  readonly priority: number;
  readonly selected: boolean;
  readonly use: B;                 // 钉在这一条登记上
}

interface ServiceView<T = unknown> {
  instance: T;
  contextId: string;
  priority: number;
  label?: unknown;
}

interface BindingPort<P> { /* id, identity, seat, present, provider, registrar */ }
interface Registrar<Item> {
  add(item: Item): () => void | Promise<void>;
}

function defineService<P>(name: string): ServiceDescriptor<P, P>;
function defineService<P, B>(name: string, bind: (port: BindingPort<P>) => B): ServiceDescriptor<P, B>;
function optional<P, B>(descriptor: ServiceDescriptor<P, B>): OptionalUse<P, B>;
```

`P` 是提供者形状，`B` 是业务层：不给 `bind` 时 `B` 就是 `P`，业务层是按 `P` 转发的活句柄。自定义 `bind` 要在转发之上加或改成员，写 `Object.assign(Object.create(port.provider), { ... })`。不要对象展开——展开看不到提供者的成员。`ServiceView` 是 `services.all` 返回的原始实例投影；选择层的 `list()` 给 `ProviderEntry`。

`ProviderOf<D>` / `BoundOf<U>`（每项声明一个 `ServiceSelection`）/ `CheckedUses<U>` / `Uses` 是推导载体。`OptionalUse<P, B>` 是 `optional()` 的返回类型，`FollowCleanup`（`void | (() => unknown)`）是 `follow` 回调的返回类型，两者都从包根导出。详见 [service.md](service.md)、[hub-services.md](../design/hub-services.md)。

`BindingPort.identity` 是这次激活的不透明资源身份（`symbol`），即调用方身份，见 [资源身份](service.md#资源身份)。

`ServiceInfo` 是无实例的登记元数据：`contextId`、`seat`（登记方的位次：宿主的根是空串，插件是它的实例 id）、`priority`、可选 `label`、`exclusive: boolean`、`selected: boolean`。由 `services.inspect(key, { for? })` 返回，顺序与选中按所查口径（给 `for` 为那个插件，不给为全局）。

---

## 基础服务与宿主服务

值导出（插件放进 `uses`）：`lifecycle`、`logger`、`config`、`provide`、`services`。`events` / `hooks` / `contributions` 不在 core，从 `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions` 导入。

宿主服务：`pluginsService`。两类都由根激活经 `provide` 独占登记（`provide` 自己由内核直接登记在根激活上），共用同一套服务协议，都须显式 `uses`；上面五项里 `lifecycle`、`provide`、`services` 由内核登记、提供者按调用方的激活交出接口，`config`、`logger` 由 `App` 登记、提供者按实例 id 交出，见 [内置服务的登记](service.md#内置服务的登记)。配置文档的 `hostConfig` 也从本包引入，由宿主提供。

```typescript
interface LifecycleCap {
  readonly id: string;
  readonly signal: AbortSignal;   // 取消信号：时机见 context.md 的 signal 一节
  onDispose(fn: () => void | Promise<void>, label?: string): () => void;
}

interface ProvideOptions {
  priority?: number;
  exclusive?: boolean;
  label?: unknown; // 展示值，core 原样转交
  entryId?: string;
}

type Provide = <D extends ServiceDescriptor<any, any>>(
  descriptor: D,
  implementation: ProviderOf<D>,
  options?: ProvideOptions,
) => () => void;
```

`PluginManagerService` 的五个管理动作返回 `false | Promise<true>`：被拒时当场返回 false，受理了返回做完时兑现 true 的 Promise；哪些被拒、各自等到什么见 [plugin.md](plugin.md) 的管理动作口径。

---

## 扩展点

core 的扩展点只有 `PluginMeta`（见上文）。服务没有类型表——类型随描述符走。事件、钩子与贡献点的扩展点随各自的契约包，增广目标分别是 `declare module '@aalis/api-events'`、`declare module '@aalis/api-hooks'` 与 `declare module '@aalis/api-contributions'`。

| 扩展点 | 所在包 | 含义 | 谁注入 |
|---|---|---|---|
| `EventMap` | `@aalis/api-events` | 事件名 → 参数元组 | 契约包内字面为空；`schema-message` / `api-session-manager` / `api-tools` 等注入 |
| `HookContextMap` | `@aalis/api-hooks` | 钩子名 → 中间件上下文 | 契约包内字面为空；`api-agent` / `api-gateway` / `api-memory` 等注入 |
| `ContributionPointMap` | `@aalis/api-contributions` | 贡献点名 → spec（须含 `id: string`） | 如 `api-agent` 的 `agent:prompt` |

事件的派发规则与声明写法见 [api-events](../api/api-events.md)。谁注入了哪一族事件 / 钩子 / 贡献点，见 [扩展点索引](../extensions/index.md)。

---

## 配置与日志

`App` 不持配置文档；插件自己的配置视图是内置服务 `config`（`Readonly<Record<string, unknown>>`）。配置文档类型 `ConfigDocument` 与读写面 `HostConfig` 见 [宿主配置文档契约](host-config.md)，宿主交来的 `ConfigProvider` 见 [运行态与配置文档](config.md)，装配的类型 `HostPlatform` / `Host` 见 [宿主的装配](host.md)，都由本包导出。

表单词汇（`ConfigSchema` / `SchemaField` / …）在 `@aalis/schema-config`。权限词汇（`OperationPolicy`、`Threshold` 等）在 `@aalis/api-authority`。

日志：接口 `Logger`（四个日志方法与 `child`）定义在 `@aalis/schema-log`，core 带出它的类型；实现由宿主经 `AppOptions.logger` 注入。现成的实现与记录类型也在 `@aalis/schema-log`：`DefaultLogger` / `LogHub`、`LogEntry` / `LogLevel`、行编解码 `formatLogLine` / `parseLogLine`、时间戳的写法 `formatLocalIso` 与抛出值的摘要 `summarizeError`，各自的行为见该包的 README。

---

## 编排

`App` / `AppOptions`；内核的 `Kernel` / `KernelOptions` 与出口的类型 `Report` / `KernelSignal`（直接用内核的宿主用）；`PluginEntry` / `PluginState`。插件加载器的类型 `PluginLoader` / `PluginDescriptor` 随发现驱动在本包（Node 的加载器实现在 `@aalis/runtime`），插件包入口判定 `pluginDefinitionOf` 见 [插件来源契约](plugin-source.md)。

事件的 `Events` / `EventHandler` / `EventBus`、钩子的 `Hooks` / `MiddlewareFn` / `MiddlewareNext` 与贡献点的 `Contributions` / `ContributionSpec` / `ContributionHandle` 见 [api-events](../api/api-events.md)、[api-hooks](../api/api-hooks.md)、[api-contributions](../api/api-contributions.md)。
