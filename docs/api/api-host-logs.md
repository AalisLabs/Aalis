# api-host-logs — 宿主日志契约

**包名**: `@aalis/api-host-logs`  
**源码**: `packages/api-host-logs/src/index.ts`  
**实现**: 宿主提供（Node 宿主为 `@aalis/runtime` 的 `createHostLogs`）

## 概述

写日志是 core 发给每个插件的 `logger`；读整个日志流是宿主的管理能力：日志里有用户消息、路径与报错细节，不随 `logger` 发给每个插件，要读的插件在 `uses` 里声明本服务，订阅归本次激活。core 只把日志写给宿主注入的 logger，日志的去处与历史（Node 宿主是数据目录的 `logs/latest.log`）都在宿主那里，所以读日志的服务由宿主提供，不进 core。

本包定义 `hostLogs` 描述符（服务名 `host-logs`）与服务接口 `HostLogs`，不含实现。Node 宿主 `@aalis/runtime` 在根上独占提供它；其他宿主要给插件读日志，需自行 provide 本描述符。除了定义它的 `@aalis/schema-log` 与 runtime，`packages` 下的源码不引用日志中枢 `LogHub`（architecture 守卫 `test/architecture/log-hub-readers.test.ts` 会拦下）。

## 服务接口

```ts
interface HostLogs {
  recent(limit: number, options?: { before?: number; match?(entry: LogEntry): boolean }): Promise<LogEntry[]>;
  subscribe(listener: (entry: LogEntry) => void, options?: { history?: number }): () => void;
}
```

- `recent(limit, options)`：本轮启动以来最后 `limit` 条，按 `seq` 升序。`before` 只看 `seq` 比它小的（往前翻页），`match` 只收符合的。宿主往前只扫有限的一段，筛得很窄、翻得很深时可能不满 `limit` 条；宿主不写文件日志时没有历史，回空数组。
- `subscribe(listener, options)`：先补发最近的 `history` 条（缺省 0），再送此后的每一条，按 `seq` 递增、不重不漏。返回退订。`listener` 抛错（含返回被拒的 Promise）只丢掉这一次，不影响订阅，与日志中枢的订阅者同一规则。

业务层的 `subscribe` 是登记：订阅归本次激活，激活关闭时与其它登记同一拍撤回，插件不必自己退订；`recent` 照常转发给提供者。

## Node 宿主的做法

`start` 在登记任何插件之前，以 `createHostLogs(logHub, fileLogger, app.logger)` 独占提供本服务：实时接 runtime 的日志中枢 `logHub`（`start` 给 App 造的 logger、终端与文件日志都接在它上面），历史读本轮的 `logs/latest.log`（启动期的日志也写在里面）。读历史之前先等文件日志把已记下的写完；从文件末尾往前最多扫 16 MiB。带历史的订阅补发的是订阅那一刻之前的最近 `history` 条；补发途中到的实时记录（包括订阅者在回调里同步记的）先排着，补发完按序送，都送完才直通。

## 使用

```ts
import { hostLogs } from '@aalis/api-host-logs';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: 'my-log-viewer',
  uses: { logs: optional(hostLogs) },
  apply({ logs }) {
    logs.use.subscribe(entry => render(entry), { history: 500 });
  },
});
```

宿主不一定提供它（嵌入式宿主、测试夹具），日志页这类功能写成 `optional(hostLogs)`：宿主不提供时，订阅留在归属表里不送任何日志，提供者上线后才生效；`recent` 要先看 `present`。

## 第一方使用方

| 插件 | 用途 | 宿主不提供时 |
|---|---|---|
| `plugin-webui-server` | `/api/logs/tail`、`/api/logs/range` 的历史（`recent` 带筛选与 `before`）；`/admin` 上的实时推送（激活时订阅） | 历史接口回 503，没有实时推送 |
