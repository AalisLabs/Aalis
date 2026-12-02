# App — 应用容器

`App` 是 Aalis 的顶层容器，负责初始化核心子系统与管理插件生命周期。消息路由、指令、权限、工具等能力由插件提供。

**源码**: `packages/core/src/orchestration/app.ts`

## 构造函数

```typescript
import { App } from '@aalis/core';

const app = new App({ logLevel: 'info' });
```

core 不感知"文件系统 / 进程 / 终端"等任何 I/O 概念，也不持有配置文档。插件从哪里来、配置存在哪里由宿主负责：
宿主把插件定义连同各实例的配置与禁用标记经 `app.plugin` 交进来。重启与关机也是宿主的事：core 没有重启的概念，`stop()` 只把插件关完、不结束进程；宿主以 `host-restart`、`host-shutdown` 服务提供（见 [api-host-restart](../api/api-host-restart.md)、[api-host-shutdown](../api/api-host-shutdown.md)）。
Node 宿主 `@aalis/runtime` 的做法见文末与 [运行态与配置文档](config.md)。

`AppOptions` 的字段全部可选：

| 字段 | 类型 | 说明 |
|---|---|---|
| `logLevel` | `LogLevel` | 默认 Logger 的级别；缺省 `'info'`。注入了 `logger` 时不用 |
| `logHub` | `LogHub` | 自定义日志通道；缺省=`LogHub.default`（进程级共享）。注入了 `logger` 时不用 |
| `logger` | `Logger` | 自定义 Logger 实现；缺省=`DefaultLogger`（写入 logHub）。注入的实现须保证日志方法与 `child` 不抛错、日志方法不返回 thenable、`child` 交回的也是这样的 Logger；`app.logger` 就是注入的（或缺省的）这个对象。插件的子日志器在登记时经 `child` 派生（每条通过定义与配置校验的登记一次），它的各次激活共用同一个。插件管理器（作用域 `plugins`）的日志推迟一个微任务交给它，彼此先后不变：日志回调里发起的管理动作或 `stop()` 看到的是改完之后的状态；插件自己的日志不推迟。要按 App 固定日志时间戳，注入 `new DefaultLogger('aalis', level, hub, now)` |

构造时：

- 初始化服务容器、logger 及根激活
- 创建 `ActivationHost`：直接登记 `provide` 的提供者来自举，再由根激活经 `provide` 独占登记其余四项基础服务
- 创建 `PluginManager`，由根激活经 `provide` 独占登记 `pluginsService`：它在容器里是按调用方的激活交出门面的函数，门面上只有契约列出的方法；PluginManager 本体不外露；`getPlugin` 交出调用时刻的浅快照，不含内部激活记录

配置文档与其中的服务偏好由宿主接入，不在构造时处理：runtime 的 `installHostConfig` 在登记任何插件之前应用偏好。

## 关键属性

| 属性 | 类型 | 说明 |
|---|---|---|
| `plugins` | `PluginManagerService` | 插件管理面（与插件经 `pluginsService` 拿到的同一契约） |
| `logger` | `Logger` | 日志器 |
| `stopping` | `boolean` | 应用是否已开始停机：运行中为 false，`stop()` 一开始即 true（宿主重启时发起的也一样），停完之后不变 |

根激活不对外。宿主经 `bind` 取能力；插件经自己激活上的 `uses` 取能力。原语注册表不外露：宿主查询服务、看元数据经 `app.bind({ services })`，消费服务经 `app.bind({ x: descriptor })`。

## 核心方法

### `app.bind(uses)`

按与插件同一套描述符为根激活装配各项选择层，与插件拿到的同样分选择层与业务层。登记归属根激活、随 App 停止撤回。插件拿的是自己激活的绑定，不复用这里的。

```typescript
import { lifecycle, logger } from '@aalis/core';

const { logger: log, lifecycle: life } = app.bind({ logger, lifecycle });
life.use.onDispose(() => log.use.info('已停止'));
```

### `app.stop()`

只停一次：重入返回同一 Promise。步骤：

1. 插件管理进入停机态（之后五个管理动作一律返回 false，也不再起新的激活），同一个同步段里把还没被拿下的插件激活与根激活一起定下要关，`apply` 尚未完成的插件此刻收到 `lifecycle.use.signal` 的 abort；这些插件关完显示 `disposed`
2. 按 required 的先后关：提供者等 required 它的插件关完才开始关，没有依赖关系的同时关，根等全部插件关完才开始关；停机之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的激活不改去向，根同样等它们关完

「正在停止...」在第 1 步做完之后记：日志回调里发起的管理动作一样被拒。

宿主登记在根激活上的清理回调不能 `await app.stop()`，也不能直接返回该 Promise：停机正等待这些回调返回，二者会互等。需要请求停机时可以调用 `void app.stop()`；完整停机完成由外部宿主等待。插件拿不到 App，要关机的插件用宿主提供的 [`host-shutdown`](../api/api-host-shutdown.md)。

`stop()` 等到仍在初始化的插件的 `apply` 与全部清理项落定才返回，没有时限：一个插件的清理不返回，`stop()` 就一直不落定，这个插件一直显示 `deactivating`，`getStatus()` 里它的 `waitingFor` 给出它在等谁（空数组就是在等它自己的初始化、撤回或清理）。Node 宿主给停机设的等待上限见 [Node 宿主](../architecture/runtime.md) 的 `stopTimeoutSeconds`。关闭的先后见 [插件定义与能力](context.md)。

### `app.plugin(definition, config?, instanceId?, options?)`

注册单个插件，返回值同 `plugins.register`（false = 重名、未声明 `reusable` 的多实例、多实例 id 不是 `name:后缀`、读登记选项时抛错、定义 / 实例 id 校验失败、配置无效（不是纯对象或无法拷贝）、或停机中）。`instanceId` 缺省用 `definition.name`。

- `config` 原样生效：core 不合并默认值，也不读配置文档。入参会被拷贝（纯对象与普通数组逐层拷开，危险键 `__proto__` / `constructor` / `prototype` 跳过），调用方之后改它不影响实例；`Date`、`Map`、类实例等非纯对象按引用透传，调用方与插件都不要就地改它们。默认值回填是宿主政策：runtime 的 `withPluginConfigSync` 在登记前把 schema 派生默认值深合并进文档。
- `options.disabled` 为 `true` 时以禁用态登记、不激活，之后经 `plugins.enable` 启用。core 不读禁用名单，由宿主按配置文档传入。

登记当场生效；随后的那次评估里它的 required 服务都有没在关的提供者的，起一次激活，本方法等这次激活落定（激活成功；或初始化失败、已开始回滚，不等回滚关完；或 `apply` 还没返回就被拿下）才 resolve，不等别的插件。那次评估里条件没成立的留在 `pending`、不等，之后条件成立时自己起。`apply` 不返回的激活没有时限，本方法一直等着，直到它被拿下，见 [插件管理](plugin.md) 的「激活没有时限」。

要登记多个就连着调 `app.plugin`（如 `await Promise.all([app.plugin(a), app.plugin(b)])`）：它们各自起，互不相干的同时初始化；required 的服务由另一个插件提供、而那个插件还没发布它的，留在 `pending`，等它发布之后再起，与登记的先后无关。

## 基础指令

App 本身不注册指令。基础指令由插件提供，例如 `@aalis/plugin-commands` 提供 `/help`、`/status`、`/clear`、`/shutdown`、`/restart`，`@aalis/plugin-authority` 提供 `/authority`、`/level`、`/perm`。

| 指令 | 可见性 | 说明 |
|---|---|---|
| `/help` | public | 列出调用者能用的指令；`/help <指令>` 看用法 |
| `/status` | public | 显示系统状态（插件在跑与出错的个数、工具数、指令数） |
| `/clear [--type/-t <type>]` | restricted（risk: sensitive，等级 1） | 清空当前会话指定类型记忆 |
| `/clear all [--type/-t <type>]` | restricted | 全局清空指定类型记忆 |
| `/shutdown` | restricted | 关闭应用 |
| `/restart` | restricted | 重启应用 |
| `/authority [target]` | restricted（risk: sensitive，等级 1） | 查看自己或指定用户的权限等级与所属权限组（owner 显示 ∞） |
| `/level <target> <level>` | restricted | owner 给某外部身份设置权限等级（整数；0 默认，负数封禁；仅 owner 可用，防自授） |
| `/perm <target> [groups]` | restricted | owner 覆盖式设某外部身份所属的权限组（组名用空格隔开，不给即清空；仅 owner 可用，防自授） |

## 插件发现与配置文档（宿主，不在 core）

插件发现、配置文档与配置同步都属**宿主政策**。Node 宿主 `@aalis/runtime` 提供：

- `createPluginDiscovery(app, loader, store)`：`loadAll()` 在冷启动时发现并导入全部插件，按配置存储取各实例的配置（解析密钥引用后）与禁用标记（含配置键里的 `name:suffix` 实例），逐个交给 `app.plugin`，返回时没有正在初始化的插件，靠别的插件在初始化里发布的服务才起的也都起来过了；`rescan()` 热扫描新出现的插件，返回本次新登记的主实例名；`registerConfiguredInstances()` 只登记配置里尚未注册的 `name:suffix` 实例，供配置热重载调用。`loaded(name)` 回以 `name` 登记的主实例是不是经本驱动登记的；`declaredProvides(name)` 回这个包的包清单声明要提供的服务（主实例不在时看同一个包在册的后缀实例），没有在册的实例、或它不是经本驱动登记的回 `undefined`。`startAalis` 把 `rescan`、`loaded` 与 `declaredProvides` 作为 `plugin-source` 服务独占提供在根上（契约 `@aalis/api-plugin-source`），市场与 WebUI 经 `optional(pluginSource)` 调用。
- `createConfigStore` / `installHostConfig`：配置文档与 `host-config` 服务，见 [运行态与配置文档](config.md)。
- config-sync：默认值回填、按 configSchema 裁剪未知字段、配置外部变更的热重载编排（`withPluginConfigSync` / `syncPluginDefaults` / `installConfigHotReload`，`startAalis` 默认接线；`configSync.trimUnknownFields=false` 可保留未知字段）。

core 只持有机制：各实例的运行配置与禁用态、`app.plugin`、`plugins.reload`。不经 runtime 的嵌入式宿主需要时用这些公开 API 自行编排。
