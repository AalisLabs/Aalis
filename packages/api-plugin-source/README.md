# @aalis/api-plugin-source

插件来源契约：宿主的热扫描服务描述符、包是不是插件的判定、插件包入口约定与包清单声明的服务的读法。不含服务实现。

## 角色

- `pluginSource`：服务描述符。能在运行中重新发现插件的宿主（`@aalis/runtime` 扫描 node_modules 或 packages 目录）在根上提供它；打包进来的静态插件表没有可重扫的来源，不提供。消费方以 `optional(pluginSource)` 声明，市场装完新包、WebUI 的扫描接口经它让宿主重新发现插件。它的 `declaredProvides(name)` 按这个包在册的实例答出包清单声明要提供的服务（主实例不在时看同一个包在册的后缀实例），没有在册的实例、或它是宿主绕过插件来源直接登记的回 `undefined`（读不到包清单），包没有声明时回空数组；诊断、管理界面与终端界面据它认出没在跑的插件会提供什么。
- `declaresPlugin(manifest)`：包是不是插件——`package.json` 的 `keywords` 含 `aalis-plugin`。两个加载器与包管理共用这一份判定。
- `pluginDefinitionOf(mod)`：插件包的入口约定——模块的 default 须是 `definePlugin` 的产物。两个加载器共用这一份判定。
- `declaredProvidesOf(manifest)`：包清单声明要提供的服务——`package.json` 的 `aalis.service.provides` 里的字符串。本地已装的包与安装源上的清单共用这一份读法。

## 安装

```bash
pnpm add @aalis/api-plugin-source
```

## 使用

```ts
import { optional } from '@aalis/core';
import { pluginSource } from '@aalis/api-plugin-source';

// uses: { source: optional(pluginSource) }
const names = source.present ? await source.use.rescan() : [];
```

`rescan()` 返回本次新登记的主实例名，返回时新登记的各自这一次初始化已落定（登记时缺 required 服务的不等，留在 pending），别的插件不等；判断某个插件是否就位看 plugins 服务的注册表。
