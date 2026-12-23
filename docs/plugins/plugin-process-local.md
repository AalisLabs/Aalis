# plugin-process-local — 本地进程

**包名**：`@aalis/plugin-process-local`  
**源码**：`packages/plugin-process-local/src/index.ts`  
**契约**：[process 服务](../services/process.md)

## 概述

`@aalis/api-process` 的本地实现，提供 `process` 服务：用 `node:child_process` 启动子进程，用 `@aalis/api-storage` 的 `tmp:/` 根分配本地临时目录，按绝对路径读存储之外的文件。它不是沙箱：子进程有 Aalis 所在系统用户的全部权限，替模型跑的命令要隔离，见 [sandbox 服务](../services/sandbox.md)。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-process-local',
  displayName: '本地进程',
  subsystem: 'system',
  uses: {
    provide,
    lifecycle,
    logger,
    storage: optional(storage),   // 只有建临时目录要它，缺席时别的方法照常可用
  },
  apply(caps) { /* 见源码 */ },
});
```

无配置项。

## 行为

- **进程组**：macOS 与 Linux 上每个子进程自成一个进程组，超时与中止停的是整组；Windows 上结束整棵进程树。
- **中止**：先发 SIGTERM，2 秒后组里还有成员就整组 SIGKILL；超时直接 SIGKILL。
- **输出**：标准输出与标准错误合计默认最多留 10 MB，超出的丢弃并标明截断，不结束进程。子进程退出后最多再等 200 毫秒收尾。
- **关闭**：本插件停用、重载或 Aalis 停机时，把还有成员的进程组收掉再算关完；调用方以 `detached` 启动、不等结果的除外。Aalis 意外退出时，macOS 与 Linux 上由一个看门进程照样收掉。

各条的完整约定见 [process 服务](../services/process.md)。

## 部署

`npm create aalis` 的 minimal / standard / full 档已包含本插件。停用它时，把 `process` 声明成必需的插件（plugin-adapter-onebot、plugin-asr-whisper-cpp、plugin-custom-tools、plugin-media、plugin-package-manager、plugin-sandbox-os）随之停在 pending，可选用它的插件少掉要启动子进程的那部分功能。
