# vectorstore 服务

## 1. 定位

向量数据库服务：存放 embedding 向量 + 元数据，提供近邻检索（topK）。它是语义记忆等子系统的「底层向量存储后端」，本身不做 embedding、不懂消息语义——只认 `number[]` 与 `Record<string, unknown>`。

- 服务注册名：`'vectorstore'`（描述符 `vectorstore`，消费方经 `vectorstore.use` 调用）
- 契约包：`@aalis/api-vectorstore`（`packages/api-vectorstore`）
- 内置参考实现：`@aalis/plugin-vectorstore-flat`（零依赖，JSON 文件）、`@aalis/plugin-vectorstore-lancedb`（LanceDB 高性能）

## 2. 契约

`packages/api-vectorstore/src/index.ts`：

```ts
// VectorSearchResult（index.ts）
export interface VectorSearchResult {
  /** 余弦相似度分数 */
  score: number;
  /** 存储时附带的元数据 */
  metadata: Record<string, unknown>;
}

// VectorStoreService（index.ts）
export interface VectorStoreService {
  add(vector: number[], metadata: Record<string, unknown>): Promise<void>;
  search(queryVector: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]>;
  size(): Promise<number>;
  clear(): Promise<void>;
  list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  deleteByFilter(filter: Record<string, unknown>): Promise<number>;
  save(): Promise<void>;
}
```

类型随描述符提供：`defineService<VectorStoreService>('vectorstore')`（`index.ts`），消费方把描述符写进 `uses` 即得类型，`vectorstore.use` 推断为 `VectorStoreService`。

方法语义（以契约注释 + 参考实现为准）：

- `add(vector, metadata)`：追加一条向量。契约**未规定唯一性/去重**——同向量重复 `add` 会得到多条记录。元数据是后续 `search` 结果、`list` 与 `deleteByFilter` 的唯一寻址依据。
- `search(queryVector, topK, filter?)`：返回**最多** topK 条，按 `score` 降序。给了 `filter` 时只在 metadata 各字段都等于给定值的向量里找，给的是数组时等于其中之一就算（空数组配不上任何一条），匹配规则与 `list`、`deleteByFilter` 相同；没给或给空对象时在全部向量里找。实现方要认它：memory-vector 把取得到的会话作为一组交来，不认的话交回的是全库最近的一批，被取不到的会话占满时就召回不到。`score` 约定为**余弦相似度**（见 §6 跨后端可比性）。
- `size()`：当前向量总数。
- `clear()`：清空全部数据。
- `list(filter)`：交回匹配的条目的 metadata，一条向量一份，不带向量与分数，次序不定；没有匹配的交回空数组，空对象匹配全部。memory-vector 用它核对一条消息的向量是不是已经在库里、与历史一不一样，不必先算向量。
- `deleteByFilter(filter)`：删除「metadata 中 filter 的每个键都精确相等（给数组时等于其中之一）」的条目，返回删除条数。语义是「全部键匹配才删」，flat 与 lancedb 实现一致（flat `index.ts`、lancedb `index.ts`）；**空 filter 返回 0、不删任何东西**（防误清全库，两实现均如此）。
- `save()`：持久化。契约把持久化时机交给调用方：消费者在写入与删除之后应显式 `save()`（参考实现里 LanceDB 是 no-op，flat 才真正落盘）。交回时此刻库里的都已存下；没存下（如盘写满）时抛出原因，消费者据此留着重做，不当成已经存下。

## 3. 谁提供 / 谁消费

提供方：

- `@aalis/plugin-vectorstore-flat`：`FlatVectorStore`，`packages/plugin-vectorstore-flat/src/index.ts`，按默认 priority 注册。
- `@aalis/plugin-vectorstore-lancedb`：`LanceDBVectorStore`，`packages/plugin-vectorstore-lancedb/src/index.ts`，以 `{ priority: 10 }` 注册（比 flat 高 → 同时装两个、没有偏好时消费方选中 lancedb）。

消费方：

- `@aalis/plugin-memory-vector`（向量记忆）：`packages/plugin-memory-vector/src/index.ts`
  - 声明依赖：`uses` 中 `vectorstore`、`embedding` 为必需。
  - 取服务：单次调用（`search`、`size`）经业务句柄 `vectorstore.use`（活句柄，每次访问成员重新解析）；一段操作（核对、删旧写新再落盘，清空再落盘）取 `list()` 里选中那一条的 `use` 固定在同一家，选不到时退回 `vectorstore.use`。
  - 典型调用：收录时 `list` 核对库里已有的，不一样才 `deleteByFilter` 删旧的、`add` 写新的，再 `save`；回滚与按会话清空用 `deleteByFilter` + `save`；清库 `clear` + `save`；检索 `search`，并对结果做 `score >= minScore` 过滤。
- `@aalis/plugin-commands` 仅探测可用性：`services.use.get('vectorstore') !== undefined`（`packages/plugin-commands/src/index.ts`）。

## 4. 写一个 provider

契约的方法都要实现：`add`、`search`、`size`、`clear`、`list`、`deleteByFilter`、`save`。

双源元数据必须同步声明（manifest 与导出都要写，见 docs/concepts/manifest-metadata.md）：

- `package.json` 的 `aalis.service.provides`：

```jsonc
{
  "keywords": ["aalis", "aalis-plugin"],
  "aalis": { "service": { "provides": ["vectorstore"] } }
}
```

- 入口 `apply` 里 `provide.use(vectorstore, store)`

两处必须一致。若 provider 还依赖别的服务，`uses required` 也要双源同步（第一方插件由 `test/architecture/manifest-parity.test.ts` 核对）——内置的 flat 与 lancedb 都落盘经 storage，两者都另有 `required: ['storage']`。

可编译最小骨架：

```ts
import { vectorstore } from '@aalis/api-vectorstore';
import type { VectorSearchResult, VectorStoreService } from '@aalis/api-vectorstore';
import { definePlugin, lifecycle, provide } from '@aalis/core';

class MyVectorStore implements VectorStoreService {
  private rows: Array<{ vector: number[]; metadata: Record<string, unknown> }> = [];

  async add(vector: number[], metadata: Record<string, unknown>): Promise<void> {
    this.rows.push({ vector, metadata });
  }

  async search(
    queryVector: number[],
    topK: number,
    filter: Record<string, unknown> = {},
  ): Promise<VectorSearchResult[]> {
    const scored = this.rows
      .filter(r => matches(r.metadata, filter))
      .map(r => ({ score: cosine(queryVector, r.vector), metadata: r.metadata }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.min(topK, scored.length));
  }

  async size(): Promise<number> {
    return this.rows.length;
  }
  async clear(): Promise<void> {
    this.rows = [];
  }
  async list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    return this.rows.filter(r => matches(r.metadata, filter)).map(r => r.metadata);
  }
  async deleteByFilter(filter: Record<string, unknown>): Promise<number> {
    if (Object.keys(filter).length === 0) return 0;
    const before = this.rows.length;
    this.rows = this.rows.filter(r => !matches(r.metadata, filter));
    return before - this.rows.length;
  }
  async save(): Promise<void> {}
}

/** 各字段都等于给定值，给数组时等于其中之一 */
const matches = (metadata: Record<string, unknown>, filter: Record<string, unknown>) =>
  Object.entries(filter).every(([k, v]) => [v].flat().includes(metadata[k]));

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) return Number.NEGATIVE_INFINITY;
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

export default definePlugin({
  name: '@aalis/plugin-vectorstore-mine',
  uses: { provide, lifecycle },
  apply({ provide, lifecycle }) {
    const store = new MyVectorStore();
    provide.use(vectorstore, store);
    lifecycle.use.onDispose(() => store.save());
  },
});
```

注册细节：

- `provide.use(vectorstore, store, opts?)`。`opts.priority` 是普通数字（越大越优先，含义自行记载）；lancedb 用 `10` 表「优先于 flat 默认」。同名竞争时消费方选中哪一家：**本插件偏好 > 全局偏好 > priority > 位次**（DI 仅按名，无能力匹配，见 docs/concepts/service-model.md）。
- 存储路径用 storage URI（如 `data:/vectorstore`），经 `toStorageUri()` 归一；需要本地真实路径（LanceDB 这类原生库）用 `caps.storage.use.resolveLocalPath(uri, 'write')`。注意：vectorstore 自身不是单 owner 上下文里的「按会话隔离」资源，隔离靠消费者写进 metadata 的字段（见 §6）。

## 5. 消费者标准写法

```ts
import { vectorstore } from '@aalis/api-vectorstore';
import { definePlugin, logger } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example',
  uses: { vectorstore, logger },
  async apply({ vectorstore, logger }) {
    if (!vectorstore.present) {
      logger.use.warn('无 vectorstore，语义检索关闭');
      return;
    }
    const s = vectorstore.use;
    await s.add([0], { sessionId: 's', timestamp: Date.now() });
    await s.save();
    const topK = 5;
    const candidates = await s.search([0], Math.min(topK * 4, await s.size()));
    void candidates;
  },
});
```

错误边界：`search` 与 `list` 在空库返回 `[]`（flat、lancedb 均如此）。上例对 required 依赖也先看 `present`，缺席规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

## 6. 跨后端可比性、风险与隔离

- **score 必须是余弦相似度语义**。flat 用归一化点积（真余弦）；lancedb 显式用 `distanceType('cosine')` 后取 `1 - _distance`（`index.ts`），与 flat 量纲对齐。**provider 若返回别的度量（如 1 − L2、内积未归一），会破坏消费者跨后端通用的阈值** ——`memory-vector` 的 `minScore`（0~1）与时间加权融合（`search.timeWeight`）都假设 score 是余弦相似度。换后端不应要求用户重调阈值。
- **跨会话/隔离不在本服务**。Aalis 是单 owner，但向量库会混装所有会话的数据；隔离由消费者写入 metadata（如 `{ sessionId }`）并用 `deleteByFilter`/检索过滤实现。provider 不得擅自基于 metadata 做可见性裁剪——它不懂业务语义。
- 本服务不涉及 authority 的权限声明、确认与审批、SSRF（网络服务的 fetchUntrusted）——它不直接对外发请求，也不暴露危险动作。涉及落盘的安全边界归 storage（storage **不是沙箱**，见 docs/concepts/security-model.md / storage-uri-grammar.md）。LanceDB 的 `resolveLocalPath` 把绝对路径交给原生库，仍受 storage root 授权约束，但绕过了 storage 的 URI 边界——provider 应只用它指向自有数据目录。

## 7. 边界情形与注意事项

- **跨后端 score 不严格等价**。lancedb 取 `1 - _distance`（cosine 距离 → 相似度），与 flat 的归一化点积理论一致；但两后端浮点路径、归一化时机不同，**绝对分值在边界处可能有微小差异**，迁移后端后命中集合可能轻微漂移。早期 lancedb 曾用默认 L2（`1 - L2` 既非相似度也与 flat 不可比），现已改为显式 cosine（见 lancedb `search` 的注释）——若你看到旧库/旧版本表现异常，先确认 `distanceType('cosine')` 生效。
- **维度不匹配**（换了 embedding 模型却复用旧库）：
  - flat：`dotProduct` 对长度不等返回 `Number.NEGATIVE_INFINITY`，不匹配项被排到末尾并被下游 `minScore` 过滤，**不会读越界产 NaN、不会静默清空**；并一次性告警提示清库重建。注：早期的「flat dim-mismatch 产 NaN」已修复为 `-Infinity`。自研 provider 应照此处理（骨架里的 `cosine` 已对齐）。
  - lancedb：维度由表 schema 固定。`add` 与 `search` 先比向量长度与表的维度，不同就报错，写明表是几维、交来几维、要清空向量库。LanceDB 自身写入时不报错，按表的维度截断或补空；检索时只报找不到匹配的向量列。
- **flat 并发写竞态（已加固）**：索引默认 `concurrency=10` 会并发 `save()`，裸 `writeFile` 同路径并发写可能交错损坏 JSON、致下次 `init` 解析失败、只能按空库启动。flat 的写盘经 `@aalis/util-write-chain` 的写链一次一个，写失败时等着它的 `save()` 抛出原因，下次 `save()` 再写整份。自研「文件型」provider 必须同样串行化持久化，可用同一个写链。
- **flat 全量内存 + 全量重写**：所有向量常驻内存、每次 save 整库 `JSON.stringify` 落盘——大规模数据用 lancedb。
- **lancedb 写入与压实回收串行**：写入（含第一次写入时的建表、开表）与压实、`deleteByFilter`、`clear()` 排在同一条串行链上，一个做完下一个才开始。压实回收带 `deleteUnverified`，没被任何版本引用的文件不论新旧都删，与写入重叠会删掉在途写入的数据文件，之后压实与检索都报找不到文件。并发的首批 `add` 在链上一条接一条做：第一条建表，其余写进已建的表；建表与 `clear()` 的删表不会交错。
- **lancedb `deleteByFilter` 走原生 SQL 删除**：把 filter 各键拼成 `metadata_json` 上的谓词（`metaJsonFieldPredicate`：一个值用 LIKE，字符串值自带引号定界、数字值靠尾随 `,`/`}` 定界，杜绝「1751 误配 17510」这类数字前缀误删；一组值用 `regexp_match` 取出这个字段再比），交 LanceDB `table.delete()` 原地删除，**不把整表读进 JS**（旧实现 `query().toArray()` 全表载入 + 复制重建，在大库上会 OOM 硬崩，现已改）。删除经同一条串行链与写入、后台压实、`clear()` 互斥；空过滤器直接返回 0、不删（防误清全库）。谓词无索引，全表扫并生成新版本待压实回收，频繁按会话删仍有成本。

## 8. 交叉链接

- 概念：[service-model](../concepts/service-model.md)（DI 按名、挑选规则）、[lazy-service-access](../concepts/lazy-service-access.md)（业务句柄是活的）、[manifest-metadata](../concepts/manifest-metadata.md)（`aalis.service` 与 definePlugin 双源）、[storage-uri-grammar](../concepts/storage-uri-grammar.md)、[security-model](../concepts/security-model.md)（storage 非沙箱）。
- 内核：[core/service](../core/service.md)、[core/context](../core/context.md)、[core/plugin.md](../core/plugin.md)。
- 相关契约/服务：`@aalis/api-storage`（落盘后端，[api/api-storage](../api/api-storage.md)）、`@aalis/api-embedding`（产生 `queryVector`，[api/api-embedding](../api/api-embedding.md)）、消费方 `@aalis/plugin-memory-vector`。
