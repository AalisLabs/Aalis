# plugin-vectorstore-lancedb — LanceDB 向量存储

**包名**：`@aalis/plugin-vectorstore-lancedb`  
**源码**：`packages/plugin-vectorstore-lancedb/src/index.ts`

## 概述

基于 LanceDB 的向量存储实现，提供 `vectorstore` 服务。

LanceDB 只有 macOS（Apple 芯片）、Linux（x64、arm64）与 Windows（x64、arm64）的预编译件，Intel Mac 上无法安装，那里用 [Flat 向量库](./plugin-vectorstore-flat.md)；`npm create aalis` 在这样的机器上不列它，见[安装与启动排障](../guide/troubleshooting.md#intel-mac-与-lancedb)。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-vectorstore-lancedb',
  displayName: 'LanceDB 向量库',
  subsystem: 'embedding',
  uses: {
    storage,
    provide,
    config,
    logger,
    lifecycle,
  },
  apply(caps) { /* 见源码 */ },
});
```

运行时经 `storage.use.resolveLocalPath(uri, 'write')` 把 `path` 解析为本地目录，没有 storage 连库都无法打开，故 storage 是必需依赖；还要求该 URI 所在的存储根可写、存储提供者支持解析本地路径。声明 `required` 换来关停次序：消费者先关、提供者后关；`app.stop()` 与单独停用、热重载唯一的 storage 提供者时都成立。

注册优先级：**10**（高于 plugin-vectorstore-flat）

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | string | `'data:/lancedb'` | 数据库目录：LanceDB 数据存储 storage URI（也兼容裸名/相对路径） |
| `tableName` | string | `'vectors'` | 表名：向量表名称 |
| `optimizeEvery` | number | `500` | 压实间隔：每写入多少条向量后在后台压实一次，合并碎片、回收作废的数据文件。设 0 关闭。 |
| `cleanupRetentionMinutes` | number | `60` | 数据文件保留窗（分钟）：压实时删掉多少分钟以前的旧版本数据。调大更保守，也更占磁盘。 |

## 特性

- 启动时若向量表已存在则直接打开，不存在则在首次写入时自动创建
- 表的维度在建表时按第一条向量定下。之后写入与检索的向量维度与它不同时（换了维度不同的 embedding 模型）报错，写明表是几维、交来几维、要清空向量库；清空之后按新的维度重新建表。LanceDB 自己不拦：写入时按表的维度截断或补空，照报成功
- 利用 LanceDB 原生向量检索，显式使用余弦距离，评分为 `1 - 余弦距离`（即余弦相似度，与 plugin-vectorstore-flat 量纲一致）
- 每写入 `optimizeEvery` 条后在后台压实一次，触发它的那条写入不等它，之后的写入等它做完；压实失败记 warn 日志，下一轮重试。启动时若表已存在也会压实一次（`optimizeEvery` 为 0 时均不执行）。LanceDB 每次 add 产生一个新碎片与版本，不压实会让 data/ 与 _versions/ 无界膨胀、写入越来越慢
- 压实删掉 `cleanupRetentionMinutes` 以前的旧版本，连同只被它们引用的数据文件；没被任何版本引用的文件不论新旧一律删掉，刚写出、还没提交的数据文件也在其中，所以本实例的写入与压实不重叠（见下一条）。别的进程同时写同一张表不在这个保证之内。LanceDB 默认保留 7 天，高频压实下会让 data/ 累到数百 GB，收紧到分钟级即可把库压回真实大小
- `deleteByFilter` 把过滤条件转为 LanceDB 原生 SQL 谓词原地删除，空过滤器不删除任何记录
- `search` 给了 `filter` 时把它转成同样的谓词加在检索上（`where`），LanceDB 默认先筛后找，交回的是匹配的向量里最近的 topK 条，没有匹配的交回空数组；空 `filter` 不加谓词。某个字段给一组值时取出这个字段再比，几百个值与一个值一样快
- `list` 用同样的谓词，只读出 metadata 一列，不带出向量；空过滤器列出全部
- 写入（含第一次写入时的建表、开表）、压实、`deleteByFilter`、`clear` 排在同一条串行链上，一个做完下一个才开始；并发的写入按发起的先后一条接一条做。检索、`list` 与取条数不排队
- 自动持久化，`save()` 为空操作
- dispose 时先等串行链上排着与在途的写入、压实、`deleteByFilter`、`clear` 做完（压实没有中止参数，压实途中关表会让进程段错误退出），排着还没开始的压实不再执行，再关闭表句柄与数据库连接；激活时连上库之后的任何一步失败（如表目录在、却不是有效的数据集，读条数出错）同样这样收尾

## 配置校验

`path` 和 `tableName` 的显式无效类型会在解析本地路径或打开数据库前报配置错误；空表名也会拒绝激活。空路径仍按默认 `data:/lancedb` 处理，合法裸名和相对路径继续归一，本机路径（绝对路径或 `~/…`）报配置错误（写明要填 storage URI 并举例）。`optimizeEvery` 的 0 或负数仍关闭压实。
