# api-host-shutdown — 宿主关机契约

**包名**: `@aalis/api-host-shutdown`  
**源码**: `packages/api-host-shutdown/src/index.ts`  
**实现**: 宿主提供（Node 宿主为 `@aalis/runtime`）

## 概述

关机是宿主的事：停机最多等多久、停完怎样结束进程，只有宿主知道。core 的 `App.stop()` 只把插件关完，不计时，也不结束进程；要关机的插件在 `uses` 里声明本服务。

本包定义 `hostShutdown` 描述符（服务名 `host-shutdown`）与服务接口 `HostShutdown`，不含实现。Node 宿主 `@aalis/runtime` 在根上独占提供它。不能由插件关掉的宿主不提供，如嵌入别的程序里的宿主。服务缺席即「这个宿主不能由插件关」。

## 服务接口

```ts
interface HostShutdown {
  shutdown(): void;
}
```

- `shutdown()`：请求关机，宿主停掉应用，然后结束运行。受理后立即返回，停机在之后进行；已在停机时再调，不另起一次。
- 停机一开始插件就陆续关闭。要在关机之前发出去的消息（如回一句「正在关闭」），先发完再调它。

## Node 宿主的做法

`startAalis` 独占提供本服务。受理之后在下一个微任务里开始停机，与终止信号（Ctrl+C、`SIGTERM`、关掉所在的终端）走同一条：至多等停机的等待上限 `stopTimeoutSeconds`，写完日志，以 0 退出。细节见 [runtime](../architecture/runtime.md)。

## 使用

```ts
import { hostShutdown } from '@aalis/api-host-shutdown';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: 'my-admin',
  uses: { shutdown: optional(hostShutdown) },
  apply({ shutdown }) {
    // 某个管理动作里
    if (shutdown.present) shutdown.use.shutdown();
  },
});
```

写成 `optional(hostShutdown)` 并先看 `present`：宿主不提供时，访问 `shutdown.use` 的成员会抛「服务不可用」。

## 第一方使用方

| 插件 | 用途 | 宿主不提供时 |
|---|---|---|
| `plugin-commands` | `/shutdown` 指令：先把「正在关闭应用…」发出去，再请宿主关机 | 指令回报失败 |
