# plugin-memory-inmemory — 内存记忆

**包名**：`@aalis/plugin-memory-inmemory`  
**源码**：`packages/plugin-memory-inmemory/src/index.ts`

## 概述

无持久化的内存消息存储，作为 `memory` 服务的 fallback 实现。本插件不会自动启用，需要显式启用；与 SQLite、MongoDB、文件后端同时加载且未通过 `servicePreferences` 指定偏好时，服务解析选中对方。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-memory-inmemory',
  displayName: '内存记忆',
  subsystem: 'memory',
  apply(caps) { caps.provide.use(memory, service, { priority: -100 }); },
  uses: {
    config,
    logger,
    document: optional(ownHostConfig),
    provide,
  },
})
```

注册优先级 **-100**（低于 `plugin-memory-sqlite` 的 10、`plugin-memory-mongodb` 的 5 与 `plugin-memory-files` 的 1）。

## 配置

配置项由 `packages/plugin-memory-inmemory/src/index.ts` 的 `configSchema` 声明。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `rangeQueryLimit` | number | `500` | 范围查询返回上限：区间消息查询单次返回的最大条数。命中上限会静默截断（与 sqlite/mongodb 后端对齐）。改了当场生效 |
| `crossSessionMaxLimit` | number | `1000` | 跨会话查询返回上限：跨会话最近消息查询允许的最大条数；调用方请求超过此值会被收窄到此上限。改了当场生效 |

## 工作方式

- 跨会话取最近消息时，同一毫秒内后写入的消息更近，返回时按写入先后排列。
- 消息按会话 ID 存放在进程内存中，每个会话一个按时间排（同毫秒按写入序）的列表，写入按时间戳插到位置上；`archiveSpan` 只给归档的消息打标记，留下的原文与归档的照原顺序交错。`getHistory`、`getFullHistory`、`readEntries` 与 `archiveSpan` 数位置都按这个次序，与 sqlite、mongodb 相同
- 消息存成 api-memory 规定的样子（`storedMessage`，见 [api-memory](../api/api-memory.md) 的「存的字段」）：存的是拷贝，调用方之后改原来的对象不影响存下的
- `appendEntries` 把这一批接在列表末尾，整批先存成要存的样子再放进去：有不可序列化的值时整批不生效
- 结构化元数据按命名空间与 key 存放，写入和读出时均做深拷贝；`commitMetadata` 的 `put` 给了 `updatedAt` 时照它记
- `clearAll()` 清空全部会话的消息与归档，不清元数据；各命名空间由归属插件经 `memory:clear` 自行清理
- 应用重启后数据丢失
- 适用于开发/测试环境或无需持久化的场景
