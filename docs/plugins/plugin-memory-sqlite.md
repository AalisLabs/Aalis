# plugin-memory-sqlite — SQLite 记忆存储

**包名**：`@aalis/plugin-memory-sqlite`  
**源码**：`packages/plugin-memory-sqlite/src/index.ts`

## 概述

基于 Node 自带的 `node:sqlite` 的 `MemoryService` 实现，用本地 SQLite 文件保存消息历史和结构化元数据（`metadata` 表），是 `memory` 服务的零配置默认后端。

## 运行要求

需要 Node.js 24.15.0 起：从这一版起使用 `node:sqlite` 不再打印实验特性警告。在更早的 Node 上安装会收到 engines 不符的警告；Node 22.16 之前与 23.x 的 `node:sqlite` 缺失或缺本插件要用的接口（事务状态、遇锁等待），插件激活失败，报错写明当前 Node 版本、需要 24.15.0 起，并指向文档站上[第一次运行](../guide/first-run.md#upgrade-node)里的升级步骤（报错里写的是完整地址，经 npm 装的项目里没有 `docs/`）。

升级后照常启动。本插件没有原生模块，换 Node 版本后不用为它重装或重编依赖。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-memory-sqlite',
  subsystem: 'memory',
  reusable: true,
  uses: {
    storage,
    provide,
    logger,
    lifecycle,
    config,
    document: optional(ownHostConfig),
  },
  apply(caps) { /* 见源码 */ },
});
```

注册优先级：**10**（高于 `plugin-memory-mongodb` 的 5、`plugin-memory-files` 的 1 和 `plugin-memory-inmemory` 的 -100；通过 `servicePreferences` 显式指定偏好时不按优先级选择）

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | string | `''` | 数据库路径：SQLite 数据库文件的存储地址（storage URI），如 `data:/aalis.db`。留空时按实例自动命名；两个实例不能共用一个库。写法与命名规则见下 |
| `rangeQueryLimit` | number | `500` | 范围查询返回上限：单次查询指定时间区间时返回的消息条数上限。超出的部分会静默截断。改了当场生效 |
| `crossSessionMaxLimit` | number | `1000` | 跨会话查询返回上限：跨会话最近消息查询允许的最大条数；调用方请求超过此值会被收窄到此上限。改了当场生效 |

两项查询上限都向下取整，最小为 1，最大为 `Number.MAX_SAFE_INTEGER`。

## 特性

- `path` 按 storage URI 解析：首段路径视为存储根名（如 `data/aalis.db` 即 `data:/aalis.db`），单段裸名归 `data` 根，也可以直接写 `data:/xxx.db`；对应存储根须支持写入和本地路径解析（`resolveLocalPath`），否则启动时报错。写成本机路径（如 `/private/tmp/aalis.db`、`~/aalis.db`）时拒绝激活，报一行 `ConfigError`，写明要填 storage URI 并举例；存储根是固定的几个，数据库只能放在其中某个根里
- `path` 缺省或为 `null` 时仍按实例派生；显式给出布尔值、数组或对象等无效类型时拒绝激活，不会回落到默认数据库文件。
- 可多实例（`@aalis/plugin-memory-sqlite:<后缀>`）。`path` 留空时按实例派生：主实例用 `data:/aalis.db`，带后缀的实例在文件名上加后缀（如 `:b` 实例用 `data:/aalis-b.db`）；配置里写明的 `path` 照用。两个实例打开的是同一个文件时，后激活的那个激活失败，报一行 `ConfigError`，点名占用该文件的实例；两边路径写法不同时一并给出占用者打开的路径。是否同一个文件按文件身份（设备号与 inode）判断，大小写不敏感的卷上只差大小写的路径、硬链接都算同一个文件；文件系统不提供 inode 时退回按本地路径比较
- 开库失败时报错先写怎么修（检查数据库文件所在目录存在且可写，或在 `path` 换个位置；路径解析失败的检查 `path`），再带出 SQLite 给出的原因，原错误作 `cause`；取不到 `node:sqlite` 的情况见「运行要求」
- 自动创建 `messages` 表（含 `(sessionId, timestamp)` 与 `(archived, timestamp)` 两个索引）和 `metadata` 表
- 消息存成 api-memory 规定的样子（`storedMessage`，见 [api-memory](../api/api-memory.md) 的「存的字段」）：没有的字段那一列是 NULL，读回时没有这个字段；工具调用、元数据与分段存成 JSON 文本
- `readEntries` 先按 `(sessionId, timestamp)` 索引从 `after` 之后跳过 `limit - 1` 条，找到这一页最后一毫秒，再读到它为止（同毫秒按自增 id，即写入序），不从会话开头数；`appendEntries` 在一个事务里逐条插入，插入语句只编译一次
- `metadata` 表的 `updatedAt` 列是 UTC 文本，精确到毫秒（如 `2026-08-01 03:04:05.123`）；`commitMetadata` 的 `put` 给了 `updatedAt` 时写成这个格式
- 消息的时间戳必须是安全整数。正文、工具调用、分段或元数据等字段损坏时，读取消息报错。
- `listMetadata` 逐行解析：`data` 不是 JSON 对象的行（手改或损坏）跳过并记一条 warn，点名命名空间与键，同一命名空间的其余条目照常返回。`listMetadataKeys` 只取键、不读 `data`，跳过的行也在其中：各插件经 `/clear` 整体清空命名空间时连同它们一并删除。`updatedAt` 读不出（被改成无法解析的文本或 BLOB）的行照常返回，`updatedAt` 记为 0
- 开库后设 WAL 日志模式与 NORMAL 同步级别：读写互不阻塞；NORMAL 只在检查点时刷盘，系统崩溃或断电可能丢掉最后几次提交，库文件不会损坏。遇锁（别的进程正在写这个库）最多等 5 秒
- `commitMetadata`、`appendEntries`、`deleteMessagesByTimestamps` 与 `archiveSpan` 各在一个事务里执行，中途出错整批回滚
- `getHistory()`（默认 50 条，传 `Infinity` 取全部）只取未归档消息，正序返回最近 N 条对话消息与夹在其间的事件标记（标记不占条数：先找到第 N+1 新的那条对话消息，再取它之后的全部）；`countHistory()` 同样只数对话消息；`archiveSpan()` 在一个事务里先选出最早的若干条未归档消息（带核对时先交给核对），再把其中调用方没列出位置的标记为归档，不做物理删除
- `/clear` 经指令插件调用 `clearSession()`（删除该会话全部消息，含归档）；`/clear all` 调用 `clearAll()`，只清空 `messages` 表。两者均仅在清理类型为空或包含 `context` 时执行。`metadata` 表不经这两个方法清理，各命名空间由归属插件在 `memory:clear` 中间件里自行删除（见 [plugin-commands](./plugin-commands.md) 的「`/clear` 类型」一节）
- dispose 时关闭数据库连接；激活时开库之后的任何一步失败（撞库、设 WAL、建表等），也先关掉刚打开的连接再报错
