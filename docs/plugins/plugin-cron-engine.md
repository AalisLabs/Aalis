# plugin-cron-engine — Cron 调度引擎

**包名**：`@aalis/plugin-cron-engine`  
**源码**：`packages/plugin-cron-engine/src/index.ts`  
**契约**：[cron-engine 服务](../services/cron-engine.md)

## 概述

`cron-engine` 服务的默认提供者：解析 cron 表达式、别名（`@daily` 等）与 `@every` 间隔，到点调订阅者。[plugin-scheduler](./plugin-scheduler.md) 与 [plugin-subagent](./plugin-subagent.md) 的工作流触发器都 required 它。它只管定时与触发，不管任务的定义、存储、权限与执行。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-cron-engine',
  displayName: 'Cron 调度引擎',
  subsystem: 'scheduler',
  uses: { provide, logger, lifecycle },
  apply(caps) { /* 见源码 */ },
});
```

无配置项。

## 行为

- **共用一条整分钟的计时**：全部 cron 订阅共用一个计时器，每轮按下一个整分钟重排；`@every` 的每个订阅各有自己的计时器，不参与整分钟的比对。
- **晚到的回补**：计时器晚到（事件循环阻塞、机器休眠）时，把落下的每个整分钟各求值一遍，最多回补最近 5 分钟，再早的跳过并记一条 warn。进程没在运行时错过的不补。
- **时钟往回拨**：按当前时刻重新起算并记一条 warn，回拨跨过的分钟不补跑。
- **订阅者出错**：同步抛错与异步拒绝都记 error，不影响别的订阅者。
- **时区**：订阅带的时区不合法时当场抛错「非法时区：…」，对 `@every` 无意义。
- **关闭**：清掉全部计时器与订阅；关闭开始之后再来的订阅不建计时器，记一条 warn。

边界情形（夏令时、日与星期取交集、查下次触发的上限等）见 [cron-engine 服务的「边界情形与注意事项」](../services/cron-engine.md#_7-边界情形与注意事项)。

## 部署

`npm create aalis` 的 standard 与 full 档已包含本插件。停用它时，plugin-scheduler 与 plugin-subagent 随之停在 pending。
