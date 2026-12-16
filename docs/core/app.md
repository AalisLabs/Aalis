# App — 应用容器

`App` 是 Aalis 的顶层容器：包着一个内核（`@aalis/kernel` 的 `Kernel`），加上各实例的配置与宿主的日志器。插件生命周期由内核管；消息路由、指令、权限、工具等能力由插件提供。

**源码**: `packages/core/src/app.ts`（内核主类在 `packages/kernel/src/orchestration/kernel.ts`）

## 构造函数

```typescript
import { App } from '@aalis/core';
import { DefaultLogger, LogHub } from '@aalis/schema-log';

const app = new App({ logger: new DefaultLogger('myapp', 'info', new LogHub()) });
```

`App` 不感知"文件系统 / 进程 / 终端"等任何 I/O 概念，也不持有配置文档。插件从哪里来、配置存在哪里由宿主负责：
宿主把插件定义连同各实例的配置与禁用标记经 `app.plugins.register` 交进来。重启与关机也是宿主的事：core 没有重启的概念，`stop()` 等插件关完、宿主在根上登记的清理做完，不结束进程；宿主以 `host-restart`、`host-shutdown` 服务提供（见 [api-host-restart](../api/api-host-restart.md)、[api-host-shutdown](../api/api-host-shutdown.md)）。
Node 宿主 `@aalis/runtime` 的做法见文末与 [运行态与配置文档](config.md)。

`AppOptions` 只有一个字段，必给：

| 字段 | 类型 | 说明 |
|---|---|---|
| `logger` | `Logger` | 宿主的 Logger 实现。core 只定接口、不带实现，也不读时钟：级别、去处与时间戳都是这个 logger 的事（`@aalis/schema-log` 有现成的 `DefaultLogger`，写进它的 `LogHub`）。注入的实现须保证日志方法与 `child` 不抛错、日志方法不返回 thenable、`child` 交回的也是这样的 Logger，并且 `child` 不记状态、调多少次都行；`app.logger` 就是注入的这个对象。插件拿到的是 `child(实例 id)`，每次激活装配时取一个；内核往外报的由 `App` 转过来：说某个实例的（登记、启停、卸载、激活失败这些插件管理的经过，关闭里的告警、服务登记的调试行）交给同样取来的 `child(实例 id)`，每报一条取一次；内核停机的两条（「正在停止...」「已停止」）与不针对某一个实例的交给注入的这个对象。其中插件管理器发出的推迟一个微任务交给它，彼此先后不变：日志回调里发起的管理动作或 `stop()` 看到的是改完之后的状态；插件自己的日志不推迟 |

构造时：

- 建一个内核。内核初始化服务容器与根激活；创建 `ActivationHost`：直接登记 `provide` 的提供者来自举，再由根激活经 `provide` 独占登记 `lifecycle`、`services`
- 内核创建 `PluginManager`，由根激活经 `provide` 独占登记 `pluginsService`：它在容器里是按调用方的激活交出门面的函数，门面上只有契约列出的方法；PluginManager 本体不外露；`getPlugin` 交出调用时刻的浅快照，不含内部激活记录
- `App` 经根激活的 `provide` 独占登记 `config`、`logger` 两项服务，并把内核往外报的出口（`KernelOptions.report`）接到上表的 `logger` 上

配置文档与其中的服务偏好由宿主接入，不在构造时处理：`installHostConfig` 在登记任何插件之前应用偏好。

## 关键属性

| 属性 | 类型 | 说明 |
|---|---|---|
| `plugins` | `App['plugins']` | 插件管理面：比插件经 `pluginsService` 拿到的那一份（`PluginManagerService`）多经手配置（登记的第二个参数是配置、`reload` 可带配置，条目带 `config`），其余相同。宿主登记插件用 `app.plugins.register(definition, config?, instanceId?, options?)`，各方法见 [插件管理](plugin.md) |
| `logger` | `Logger` | 日志器 |
| `stopping` | `boolean` | 应用是否已开始停机：运行中为 false，`stop()` 一开始即 true，停完之后不变 |

根激活不对外。宿主经 `bind` 取能力；插件经自己激活上的 `uses` 取能力。原语注册表不外露：宿主查询服务、看元数据经 `app.bind({ services })`，消费服务经 `app.bind({ x: descriptor })`。

## 核心方法

### `app.bind(uses)`

按与插件同一套描述符为根激活装配各项选择层，与插件拿到的同样分选择层与业务层。登记归属根激活、随 App 停止撤回。插件拿的是自己激活的绑定，不复用这里的。根激活关闭、撤回它登记的服务之后（根自己的 `onDispose` 里、停机做完之后）再对基础服务与 `pluginsService` 调 `app.bind` 会抛 `ServiceUnavailableError`：要用的在这之前取好。

```typescript
import { lifecycle, logger } from '@aalis/core';

const { logger: log, lifecycle: life } = app.bind({ logger, lifecycle });
life.use.onDispose(() => log.use.info('宿主自己的清理在这里做'));
```

### `app.stop()`

只停一次：重入返回同一 Promise。步骤：

1. 插件管理进入停机态（之后五个管理动作一律返回 false，也不再起新的激活），同一个同步段里把还没被拿下的插件激活与根激活一起定下要关，`apply` 尚未完成的插件此刻收到 `lifecycle.use.signal` 的 abort；这些插件关完显示 `disposed`
2. 按 required 的先后关：提供者等 required 它的插件关完才开始关（required 互相等的几个一起开始关，彼此不排先后），没有依赖关系的同时关，根等全部插件关完才开始关；停机之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的激活不改去向，根同样等它们关完

「正在停止...」在第 1 步做完之后记：日志回调里发起的管理动作一样被拒。

宿主登记在根激活上的清理回调不能 `await app.stop()`，也不能直接返回该 Promise：停机正等待这些回调返回，二者会互等。需要请求停机时可以调用 `void app.stop()`；完整停机完成由外部宿主等待。插件拿不到 App，要关机的插件用宿主提供的 [`host-shutdown`](../api/api-host-shutdown.md)。

`stop()` 等到仍在初始化的插件的 `apply` 与全部清理项落定才返回，没有时限：一个插件的清理不返回，`stop()` 就一直不落定，这个插件一直显示 `deactivating`，`getStatus()` 里它的 `waitingFor` 给出它在等谁（空数组就是在等它自己的初始化、撤回或清理）。Node 宿主给停机设的等待上限见 [Node 宿主](../architecture/runtime.md) 的 `stopTimeoutSeconds`。关闭的先后见 [插件定义与能力](context.md)。

## 基础指令

App 本身不注册指令。基础指令由插件提供，例如 `@aalis/plugin-commands` 提供 `/help`、`/status`、`/clear`、`/shutdown`、`/restart`，`@aalis/plugin-authority` 提供 `/authority`、`/level`、`/perm`。各条的门槛与用法见 [plugin-commands](../plugins/plugin-commands.md#内置指令) 与 [plugin-authority](../plugins/plugin-authority.md#指令)。

## 插件发现与配置文档（宿主件，不在 App 里）

插件发现、配置文档与配置同步都属**宿主政策**，`App` 不做。本包另外导出这几样不依赖平台的宿主件，Node 宿主 `@aalis/runtime` 的 `start` 把它们与 Node 的实现（YAML 文件、node_modules 加载器）装在一起：

- `createPluginDiscovery(app, loader, store, options?)`：发现驱动。冷启动时发现并登记全部插件，运行中热扫描、给已登记的包换代码；`start` 把其中几项作为 `plugin-source` 服务独占提供在根上（契约见 [插件来源契约](plugin-source.md)）。各入口见 [Node 宿主](../architecture/runtime.md)。
- `createConfigStore` / `installHostConfig`：配置文档与 `host-config` 服务，见 [运行态与配置文档](config.md)。
- config-sync：默认值回填、按 configSchema 裁剪未知字段、配置外部变更的热重载编排（`withPluginConfigSync` / `syncPluginDefaults` / `installConfigHotReload`，`start` 默认接线；`configSync.trimUnknownFields=false` 可保留未知字段）。

`App` 只持有机制：各实例的运行配置与禁用态、`plugins.register`、`plugins.reload`。不用这几样宿主件的嵌入式宿主需要时用这些公开 API 自行编排。
