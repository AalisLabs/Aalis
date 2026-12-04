# plugin-memory-files — 文件记忆

**包名**: `@aalis/plugin-memory-files`  
**源码**: `packages/plugin-memory-files/src/index.ts`

## 概述

`MemoryService` 的明文文件实现：消息历史与结构化元数据存成能直接打开、搜索、手改的文件，不用数据库。契约里的可选方法除跨会话最近消息（`getRecentMessagesAcrossSessions`）之外都实现了，差别见下文「与另几家后端的差别」。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-memory-files',
  subsystem: 'memory',
  uses: {
    storage,
    provide,
    logger,
    lifecycle,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

注册优先级: **1**（低于 `plugin-memory-sqlite` 的 10 与 `plugin-memory-mongodb` 的 5，高于 `plugin-memory-inmemory` 的 -100；通过 `servicePreferences` 显式指定偏好时不按优先级选择）。记忆后端同一时间只启用一个，换后端的做法见[记忆的使用指南](../guide/memory.md#换后端与数据)；与 sqlite 同时启用时默认选用 sqlite，只用本插件的把 `@aalis/plugin-memory-sqlite` 写进 `disabledPlugins`。本插件不分实例，只能启用一个。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | string | `'data:/memory'` | 存放位置：消息与元数据文件所在目录的存储地址（storage URI），如 `data:/memory`。留空时用 `data:/memory` |
| `rangeQueryLimit` | number | `500` | 范围查询返回上限：区间消息查询（向量召回的上下文窗口扩展等）单次返回的最大条数。命中上限会静默截断 |

`path` 按存储地址解析（写法见 [storage URI 语法](../concepts/storage-uri-grammar.md)），对应的存储根须支持写入和本地路径解析（`resolveLocalPath`）；解析不了时激活失败，报「无法解析存放位置 <地址>（检查配置项 path）：<原因>」。写成本机路径（如 `/private/tmp/memory`）时拒绝激活，报一行 `ConfigError`，写明要填存储地址。

## 文件

存放位置下有两个子目录，用到时才建：

```
<存放位置>/
  messages/<文件名>.jsonl   每个会话一个
  metadata/<文件名>.json    每个命名空间一个
```

### 文件名

文件名由会话 id 或命名空间转义得出：小写字母、数字、`-` 与 `_` 原样，其余字符（含大写字母、`.`、`:`、`%`）按 UTF-8 每个字节写成 `%XX`（两位大写十六进制）。一个 id 只对应一个文件名，反过来也一样；大写字母也转义，只差大小写的两个 id 在不分大小写的文件系统上不会落到同一个文件。例：会话 `webui:Room-1` 的文件是 `messages/webui%3A%52oom-1.jsonl`，命名空间 `user:profile` 的文件是 `metadata/user%3Aprofile.json`。转义后的文件名超过文件系统的长度上限（常见为 255 字节）时，写这个会话报文件系统的错误。

### 消息文件

一行一条消息，是这条消息的 JSON：消息的全部字段原样存，工具调用、分段、图片这类结构不拆；归档了的在开头多一个 `"archived": true`。例：

```
{"archived":true,"role":"user","content":"你好","timestamp":1764900000000,"metadata":{"platform":"webui"}}
{"role":"assistant","content":"你好！","timestamp":1764900001000}
```

- 新消息在文件末尾追加一行；没给时间戳的按写入时刻补上。文件末尾没有换行（手改时删掉了）时先补一个，新的一行不会接在上一行后面。
- 归档（`archiveSpan`）、改正文（`updateMessageContent`、`replaceMessageAt`）与按时间戳删（回滚整轮）重写整个文件：先写同目录的 `<文件名>.jsonl.tmp`，再改名换上，中途出错或崩溃时原文件不动。改名之前崩溃会留下这个临时文件，这个会话下一次重写时覆盖它。一条都没改到时不写。
- 读时按 `timestamp` 排序，同毫秒的按文件里的先后（即写入序）；重写时按这个次序写回。空行跳过。
- 每一行要是带数字 `timestamp` 的 JSON 对象。读到不是的行时，读与改这个会话都报错，写明文件与行号：「消息文件 <文件> 第 <行号> 行不是带数字 timestamp 的 JSON 对象」；不跳过这一行，跳过之后的重写会把它丢掉。改好那一行即恢复。
- `clearSession` 删掉这个会话的文件；`clearAll` 删掉 `messages/` 下全部 `.jsonl` 文件，不碰元数据：各命名空间由归属插件在 `memory:clear` 中间件里自行清理（见 [plugin-commands](./plugin-commands.md) 的「`/clear` 类型」一节）。

### 元数据文件

一个命名空间一个文件，键到条目，两格缩进排版：

```json
{
  "<键>": {
    "data": {
      "name": "<示例>"
    },
    "updatedAt": 1764900000000
  }
}
```

- `data` 是存下的数据，`updatedAt` 是这一条最后写入的时刻（毫秒时间戳），供按时间清理的插件用（如合并转发原文的过期回收）。
- 写入同样先写同目录的临时文件再改名换上；只删了不存在的键时不写，也就不为没有数据的命名空间建文件。
- 文件不是 JSON 对象时，读写这个命名空间都报错：「元数据文件 <文件> 不是 JSON 对象」。不当作空的，那样之后的写入会把它盖掉。
- 条目不是带对象 `data` 的 JSON 对象时读不出：`getMetadata` 报错「元数据 <命名空间>/<键> 的 data 不是对象」，`listMetadata` 跳过它并记一条 warn，`listMetadataKeys` 照样列出（各插件经 `/clear` 整体清空命名空间时连它一并删除）。没写 `updatedAt` 或写的不是数字的条目照常返回，`updatedAt` 按 0 算。
- `listMetadata` 与 `listMetadataKeys` 按键升序列出。

## 手改

- 不在内存里缓存，每次读都读文件：运行中手改的内容，下一次读就生效。
- 本插件在本进程里对同一个文件上的读与改按调用的先后排队，它自己的追加与重写不会互相覆盖。手改不在这个队里：保存手改的同时程序正好在写同一个文件（追加新消息、重写、写元数据）时，可能丢掉其中一边的改动。要改正在对话的会话，先停用本插件，改完再启用。
- 手改要守上面的格式：消息一行一条、带数字 `timestamp`；删掉一行即删掉这条消息，去掉 `"archived": true` 即把它放回活跃历史。

## 与另几家后端的差别

- 不提供跨会话最近消息（`getRecentMessagesAcrossSessions`）：每次都要扫全部会话文件。跨会话历史插件（`@aalis/plugin-memory-history`）在这个后端上不注入别的会话的近况。
- 一次 `commitMetadata` 写到几个命名空间时一个文件一个文件地换上，不是全成或全不成：中途出错时之前的命名空间已换上，出错的与之后的不动，与 mongodb 同一档（见 [api-memory](../api/api-memory.md) 的 `commitMetadata` 分档）。一个命名空间里的整批一次换上；有不可序列化的值（如循环引用）时整批不生效，一个文件都不动。`archiveSpan` 与 `deleteMessagesByTimestamps` 只改一个文件，一次换上，全成或全不成。
- 每次读都读整个会话文件再排序：会话很长、或存了大量 base64 图片时，读得比数据库后端慢，占的内存也多。
- 关闭（停用、重载、停机）时等在途的读写落定再关。
