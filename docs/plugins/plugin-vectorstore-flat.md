# plugin-vectorstore-flat — 平面文件向量存储

**包名**：`@aalis/plugin-vectorstore-flat`  
**源码**：`packages/plugin-vectorstore-flat/src/index.ts`

## 概述

基于 JSON 文件的平面向量存储，适合轻量/开发场景。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-vectorstore-flat',
  uses: {
    storage,
    provide,
    config,
    logger,
    lifecycle,
    webui: optional(webuiServer),
  },
  apply(caps) { /* 见源码 */ },
});
```

向量全部存在 storage 上的 `vectors.json` 里，没有 storage 既读不出也写不进，故 storage 是必需依赖。本插件关完之前它必需的 storage 不会开始关，因此 `onDispose` 里 `await store.save()` 时 storage 仍在。单独停用或热重载 storage 而没有别的 storage 提供者时，本插件随之被定下要关、先关完，保存同样成立。落盘由调用方调用 `save()` 触发（见 api-vectorstore 契约），写盘失败时 `save()` 抛出原因，下次 `save()` 再写整份。dispose 时的保存是最后一次冲刷，没存下时记一条告警。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `path` | string | `'data:/vectorstore'` | 存储目录：JSON 向量文件存储目录（storage URI）。也兼容旧格式「data/vectorstore」。 |

## 特性

- 向量归一化后写入 `vectors.json`
- 搜索时使用余弦相似度（归一化后等价于点积）排序取 topK
- 支持 `add` / `search` / `list` / `deleteByFilter` / `clear` / `save` / `size`
- `search` 给了 `filter` 时先按 metadata 各字段相等（给一组值时等于其中之一）筛出条目再打分取 topK，没有匹配的交回空数组；`list` 与 `deleteByFilter` 用同一个匹配
- dispose 时自动保存，并 `await` 落盘完成后才结束拆卸（必需依赖：本插件关完 storage 才开始关；必须 await，void 化会让停机时最后一批向量来不及落盘）
- 数据文件读不出（不存在以外的读取错误，如权限不足）、解析失败或内容不是数组时告警并按空库启动，本次运行不再写入 `vectors.json`（`clear` 也不写），新增向量只在内存中生效，原文件保持原样，`save()` 与 `clear()` 都抛出原因：向量记忆据此留着重做，修复或移走该文件后重载本插件，这段时间说的话与改写补收进来。同时发一条「需要处理」（id `vectors-load`，级别 `error`），写明文件、后果、修法与原因：读不出的写去查 `path` 的根名与读取权限，内容不对的写修好或移走文件。提示随重载撤回；WebUI 不在时只记日志。文件不存在视为冷启动，照常写入
- 适合开发调试和小规模数据，大规模场景建议使用 plugin-vectorstore-lancedb

## 配置校验

`path` 的显式无效类型会在读写存储前报配置错误；合法的 `data/vectorstore` 相对路径仍归一为 `data:/vectorstore`。写成本机路径（绝对路径或 `~/…`）时同样报配置错误，写明要填 storage URI 并举例。
