# 核心（@aalis/core）

`@aalis/core` 是环境无关的插件底座，插件只从它引入。它把内核 `@aalis/kernel`（资源寿命、服务这一种协作原语、服务装配与插件生命周期；零依赖）的导出原样带出，加上 `App`（包着一个内核，记各实例的配置、收宿主的日志器，发 `config`、`logger` 两项服务）与宿主的装配 `createHost`；运行时不加载第三方包。插件从哪里来、配置文档存在哪里由宿主负责；事件、钩子与贡献点由普通插件提供。领域功能一律由 `@aalis/api-*` 契约包 + 插件实现。插件拿到的是按激活绑定的能力，不是一份公开的执行上下文。

## 按顺序读

| 篇目 | 讲什么 |
|---|---|
| [App — 应用容器](./app.md) | 构造、`plugins` / `bind`、停止 |
| [插件定义与能力](./context.md) | `definePlugin`、`uses` / `provide`、基础服务、选择层与业务层、`follow` |
| [Plugin — 插件管理](./plugin.md) | `PluginEntry`、状态机、评估、管理动作 `false \| Promise<true>` 口径 |
| [Service — 服务](./service.md) | 描述符、按名仲裁、`services.prefer` |
| [运行态与配置文档](./config.md) | `App` 持有的运行态；配置文档由宿主的装配管（Node 的文件实现在 `@aalis/runtime`） |
| [宿主的装配](./host.md) | `createHost`：平台交来什么、根上提供哪些宿主服务，冷启动、停机、重启与关机的受理 |
| [宿主配置文档契约](./host-config.md) | `hostConfig` 描述符、读写面 `HostConfig` 与配置文档类型 `ConfigDocument` |
| [插件来源契约](./plugin-source.md) | `pluginSource` 描述符、插件入口判定 `pluginDefinitionOf` 与包清单的认法 |
| [宿主日志契约](./host-logs.md) | `hostLogs` 描述符与 `HostLogs`：最近的日志与此后的实时日志 |
| [宿主重启契约](./host-restart.md) | `hostRestart` 描述符与 `HostRestart`：请求宿主重启，可带回滚凭据 `RestartRollback` |
| [宿主关机契约](./host-shutdown.md) | `hostShutdown` 描述符与 `HostShutdown`：请求宿主走完停机后退出 |
| [内核的代号](./kernel-codes.md) | 内核往外报的信号与抛出的错误：每个代号的含义、数据与日志级别 |
| [Types — 类型](./types.md) | core 导出的类型；领域类型从 `@aalis/api-*` 取 |

「插件定义与能力」「插件管理」「服务」「内核的代号」「类型」讲的主要是内核的行为，承诺见 [内核语义契约](../design/kernel-contract.md)；「App」「运行态与配置文档」「宿主的装配」与五篇契约讲 `@aalis/core` 在内核之上加的。

## 相关

- 整体分层与包结构：[架构总览](../architecture.md)
- 服务模型的心智：[concepts/service-model.md](../concepts/service-model.md)、[concepts/lazy-service-access.md](../concepts/lazy-service-access.md)
- 事件、钩子与贡献点：[api-events](../api/api-events.md)、[api-hooks](../api/api-hooks.md)、[api-contributions](../api/api-contributions.md)
- 写插件：[第三方插件开发者指南](../guide/third-party-plugin.md)
