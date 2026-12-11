# @aalis/core

Aalis 的通用运行层：插件与宿主从这里引入。它把内核 `@aalis/kernel` 的接口原样带出（`definePlugin`、`defineService`、三项内置服务等），`App` 在内核之上记各实例的配置、收着宿主的日志器，以服务 `config`、`logger` 发给插件，并把内核往外报的转到日志器上。环境无关，不包含业务服务或文件系统实现。

给宿主用的另有几样不依赖平台的组装件：配置文档与 `host-config` 服务（`createConfigStore`、`installHostConfig`）、配置同步与热重载（`withPluginConfigSync`、`installConfigHotReload` 等）、插件发现驱动（`createPluginDiscovery`）、点出慢插件（`reportSlowPlugins`）与带上限的停机（`stopWithin`）。文件、进程这些 Node 专有的实现在 `@aalis/runtime`，它的 `start` 把两边装在一起。

## 安装

```bash
pnpm add @aalis/core
```

## 使用

```typescript
import { definePlugin, lifecycle, logger } from '@aalis/core';

export default definePlugin({
  name: '@scope/plugin-example',
  uses: { lifecycle, logger },
  apply({ lifecycle, logger }) {
    logger.use.info('ready');
    lifecycle.use.onDispose(() => logger.use.info('bye'));
  },
});
```

`apply` 返回即激活完成；登记的清理属于这次激活，关闭时执行。参见 [插件定义与生命周期](https://github.com/AalisLabs/Aalis/blob/main/docs/core/context.md)、[服务](https://github.com/AalisLabs/Aalis/blob/main/docs/core/service.md) 和 [第三方插件指南](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/third-party-plugin.md)。

## 许可

见仓库根目录 LICENSE。
