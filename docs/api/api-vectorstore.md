# api-vectorstore — 向量数据库契约

**包名**：`@aalis/api-vectorstore`  
**源码**：`packages/api-vectorstore/src/index.ts`  
**实现**：`@aalis/plugin-vectorstore-flat`, `@aalis/plugin-vectorstore-lancedb`

## 概述

最小化的向量数据库服务契约：存向量、查最近邻（可只在 metadata 匹配的向量里查）、按 metadata 列出与删除。常被 `plugin-memory-vector` 消费做语义历史检索。描述符 `vectorstore` 不给 bind，业务层就是 `VectorStoreService` 形状的活句柄（`caps.vectorstore.use`）。

## 关键类型

```ts
interface VectorSearchResult {
  score: number;
  metadata: Record<string, unknown>;
}

interface VectorStoreService {
  add(vector: number[], metadata: Record<string, unknown>): Promise<void>;
  search(queryVector: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]>;
  size(): Promise<number>;
  clear(): Promise<void>;
  list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  deleteByFilter?(filter: Record<string, unknown>): Promise<number>;
  save(): Promise<void>;
}
```

`search` 给了 `filter` 时只在 metadata 各字段都等于给定值的向量里找最近邻，给的是数组时等于其中之一就算（空数组配不上任何一条），匹配规则与 `list`、`deleteByFilter` 相同；没给或给空对象时在全部向量里找，结果按分数从高到低。实现方要认这个参数，调用方靠它收窄检索的范围。

`list` 交回匹配的向量的 metadata，一条向量一份，不带向量与分数，次序不定；没有匹配的交回空数组，空对象匹配全部。

## 典型用法

```ts
import { embedding } from '@aalis/api-embedding';
import { vectorstore } from '@aalis/api-vectorstore';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-vectorstore',
  uses: { embedding, vectorstore },
  apply({ embedding, vectorstore }) {
    if (!embedding.present || !vectorstore.present) return;
    const embedSvc = embedding.use;
    const vs = vectorstore.use;
    void (async () => {
      const vec = await embedSvc.embed('查询内容');
      const hits = await vs.search(vec, 5);
      for (const { score, metadata } of hits) {
        void score;
        void metadata;
      }
    })();
  },
});
```

## 维度一致性

向量维度由配套的 `embedding` 服务决定。契约**不要求实现校验维度**——调用方应保证 `embedding.use.embed()` 与历史写入向量来自同一模型。维度对不上时，`lancedb` 写入与检索都报错，`flat` 照写、检索时排除并告警（见 [vectorstore 服务](../services/vectorstore.md#_7-边界情形与注意事项)）。

## 持久化

`save()` 交回时此刻库里的都已存下，没存下（如盘写满）时抛出原因，调用方据此留着重做。

- `flat` —— 进程内 + 启动时全量加载 JSON / 关停时 `save()` 落盘
- `lancedb` —— LanceDB 列存，每次 `add` 即可见

## 实现者

- [@aalis/plugin-vectorstore-flat](../plugins/plugin-vectorstore-flat.md) — 简单 in-memory + 文件，适合小规模
- [@aalis/plugin-vectorstore-lancedb](../plugins/plugin-vectorstore-lancedb.md) — 适合大规模 / 多元数据过滤

## 相关

- 消费方：[plugin-memory-vector](../plugins/plugin-memory-vector.md)
- 配套 embedding：[api-embedding](./api-embedding.md)
