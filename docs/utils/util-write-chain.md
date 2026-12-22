# util-write-chain（整份写盘的写链）

> 这是一个 **util 包**：零服务、不进 DI 容器。在 `package.json` 里依赖它，然后直接 `import` 使用。util 包的统一约定见 [清单元数据 → util 关键词](../concepts/manifest-metadata.md)。

## 概述

`@aalis/util-write-chain` 给激活时整份读回、改了整份写回的插件落盘：任务表、禁言表、等级表、运行历史这类数据，每次改动都把整份快照写到同一个文件。手写这条写链容易出的错都收在这里：两次写交错写坏文件、快照取早了漏掉改动、一次写失败（或上报失败的日志抛错）让之后的写都不再发出、拆卸时没等写完、读不懂原文件时照样写把它盖掉。

源码 `packages/util-write-chain/src/index.ts`，无依赖。消费者：scheduler（动态任务）、subagent（工作流的运行历史、once 记录与定义者）、authority（用户等级）、flow-control（禁言表）、tools（后台任务登记）、media（图片描述缓存的快照）、vectorstore-flat（向量库）。

## 导出 API

| 导出 | 说明 |
|---|---|
| `createWriteChain({ write, onError })` | 建一条写链。`write` 写一次：开始写时才调用，取那一刻的快照写出去，抛错或交回的 Promise 拒绝算这次写失败；`onError` 收一次写失败的错误，写链照常，`onError` 自己抛错也不让写链停住 |
| `WriteChain.request()` | 要写一次。没有写在跑时当场开始；有写在跑时排在它之后，已经排着一次时由那一次一并写（快照在它开始时取，并掉的几次不丢改动）。拒写之后不写 |
| `WriteChain.refuse()` | 拒写：此后不再开始写，排着的那次也不写，在跑的照常写完。整份读回失败（不是「不存在」）时调用，免得这次运行的整份快照盖掉读不懂的原文件 |
| `WriteChain.refused` | 调过 `refuse` |
| `WriteChain.flushed()` | 等到此刻为止要过的写都落定（成败都算）；不抛，之后才要的写不等。`onDispose` 里 `await` 它 |
| `WriteChainOptions` | `createWriteChain` 的参数类型 |

读回本身不在写链里：「不存在」与「读不懂」由调用方用 api-storage 的 `isStorageNotFound` 区分，读不懂时调 `refuse()`（见[服务持久化与重载语义](../design/service-persistence.md#整份快照的加载失败)）。拒写要随重读解除、或要在开始写时另判条件的（如读取进行中推迟），在 `write` 开头判，不写时直接返回。

## 用法

```ts
import { createWriteChain } from '@aalis/util-write-chain';

const writes = createWriteChain({
  write: () => storage.use.writeFile('data:/my-plugin.json', JSON.stringify([...items.values()])),
  onError: err => logger.use.warn(`写入 my-plugin.json 失败: ${err}`),
});

try {
  // 读回 items
} catch (err) {
  if (!isStorageNotFound(err)) writes.refuse();
}

// 每次改动之后
writes.request();

lifecycle.use.onDispose(() => writes.flushed());
```
