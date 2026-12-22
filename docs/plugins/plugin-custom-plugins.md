# plugin-custom-plugins — 数据目录里的插件

**包名**: `@aalis/plugin-custom-plugins`  
**源码**: `packages/plugin-custom-plugins/src/index.ts`  
**契约**: [插件来源契约](../core/plugin-source.md)（`@aalis/core`）

## 概述

装载内容目录里的插件包：`self:/custom-plugins`（本地存储下是数据目录的 `self/custom-plugins/`）下每个子目录是一个插件包，写在数据里、不经安装集。本插件只管这个目录在哪、什么时候与登记对一遍；认包、导入、模块解析与卸下由宿主做，规则见 [runtime 文档](../architecture/runtime.md#安装集之外的插件目录)。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-custom-plugins',
  displayName: '数据目录里的插件',
  subsystem: 'system',
  uses: { storage, source: pluginSource, lifecycle },
  async apply({ storage, source, lifecycle }) { /* 见源码 */ },
});
```

无配置项。

## 行为

- **激活**：建出内容目录，经存储的 `resolveLocalPath` 取它的本机路径，交给插件来源的 `addDirectory` 接上，监听这个目录，然后叫宿主对一遍（`sync()`）。不等这一遍做完：目录里的插件各自起。
- **与宿主共用的包**：接目录时由本插件给规则。目录里的插件引 `@aalis/` 打头的包（内核与各契约包）用宿主那一份，自己不用装；别的依赖装在插件自己的文件夹里。
- **目录变了**：存储的监听报变动之后，等 300 毫秒没有新的变动才对一遍（一次构建会连着写好几个文件）；等的时候又来变动就重新等。
- **关掉**（停用、卸载、重载，或 `storage`、`plugin-source` 的提供者不在了）：摘掉监听，排着的那一次作废；宿主撤掉这个来源，从这个目录装载的插件随之卸下（本插件不等它们关完），配置段留着。再启用时等先前的都卸完再重新装载。
- 宿主的插件来源没有 `addDirectory` 时激活失败，说明写「宿主的插件来源不能从安装集之外的目录装载插件」。

## 往目录里放插件

见[脚手架指南](../guide/scaffolding.md#放进数据目录不装进项目)。包里的 `@aalis/*` 解析到宿主那一份；与安装集里同名的，安装集那一份导入成了就不装；只支持 ES 模块；经符号链接落到这个目录之外的不装。
