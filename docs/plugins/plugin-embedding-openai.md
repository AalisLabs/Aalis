# plugin-embedding-openai — OpenAI 嵌入服务

**包名**: `@aalis/plugin-embedding-openai`  
**源码**: `packages/plugin-embedding-openai/src/index.ts`

## 概述

OpenAI 兼容 API 的 `EmbeddingService` 实现，向量空间标识 `modelId` 为 `openai:<model>`。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-embedding-openai',
  uses: {
    config,
    logger,
    lifecycle,
    provide,
    network,
    contributions: optional(contributions),
    reach: optional(reach),
  },
  apply(caps) { /* 见源码 */ },
});
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：连 `baseUrl` 的请求（向量化、启动时的连通性检查、列模型）用 `fetchFixed`。

`baseUrl` 在本机回环上时，它的端口登记给[触及](plugin-reach.md)（`guardLocalPort`），会话里的命令在沙箱里拒连，插件关闭时撤回。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | API Key：OpenAI API 密钥（secret） |
| `baseUrl` | string | `'https://api.openai.com/v1'` | API 地址：API 端点完整前缀（含版本段）；插件只在其后拼 /embeddings 与 /models |
| `model` | select | `'text-embedding-3-small'` | Embedding 模型：用于生成文本向量的模型 |
| `timeoutMs` | number | `30000` | 请求超时 (ms)：单次 embedding 请求的超时时间。 |

## 特性

- `embed()` 与取模型列表的请求都带 `AbortSignal.timeout(timeoutMs)`，并接本插件这次激活的中止信号（`embed()` 另接调用方的 `signal`）：停用、重启时在飞的请求随之停下。这不是可选项：`apply()` 会 await 一次启动连通性探测，对端不应答时，它一直停在激活中，required `embedding` 的插件都在等；索引路径上则是 `plugin-memory-vector` 的一个并发槽被无限期占用


- 调用 `/embeddings` 端点
- 模型下拉（贡献点 `webui:options` 的来源 `embedding-openai`，即 `model` 字段的 `dynamicOptions`）从 `/models` 获取可用模型，只列本插件的；取模型列表的请求在停用或停机时随之停下，取不到时为空列表
- apiKey 缺失时抛错
- 启动时用 `embed('ping')` 做一次连通性检查。apply 会等检查结束，停用或停机时中止；检查失败只记警告，服务照常注册
- 修改 `baseUrl` 可对接兼容 OpenAI 格式的其他 Embedding 服务（须写到完整前缀，如 `http://host/v1`）

## 配置校验

`apiKey` 的显式无效值、`baseUrl` 的错误类型、不是 http 或 https 的完整地址、带查询串或片段（插件在它后面拼路径）或带用户名或密码的地址会使实例进入错误态，启动连通性探测不会发请求；`baseUrl` 的写法由它声明的 `format: 'base-url'` 交配置校验判。缺省地址仍用官方端点；`timeoutMs` 小于 1000 时仍夹到 1000 毫秒。
