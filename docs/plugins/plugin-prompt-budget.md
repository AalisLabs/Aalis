# plugin-prompt-budget — Prompt 预算自检（AI 内省）

**包名**：`@aalis/plugin-prompt-budget`  
**源码**：`packages/plugin-prompt-budget/src/index.ts`  
**子系统**：agent

## 设计动机

`plugin-agent` 已 emit `token:usage` 事件（含 11 桶 breakdown 与给界面画的分项 `parts`），WebUI 经 `plugin-session-server` 的用量条目画出拆分表。但 **AI 自己在工具循环里跑时看不到 WebUI**，怀疑「是不是 prompt 太大了」的时候没有内省路径。

本插件提供一个**主动 query** 工具：让模型在 tool loop 中直接查到自己最近一次 LLM 调用的预算消耗，决定是否减少 tool 输出 / 调整策略（历史压缩不由模型发起，见下）。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-prompt-budget',
  subsystem: 'agent',
  apply(caps) { /* 见源码 */ },
  uses: {
    tools: optional(tools),
    events,
    lifecycle,
    logger,
    sessionManager: optional(sessionManager),
  },
});
```

不依赖 emit `token:usage` 的一方：没有 agent 时一直返回 noData。`sessionManager` 判能不能查别的会话，缺席时只能查当前会话。

## 行为

1. 在 `apply()` 中订阅 `'token:usage'`，维护 `Map<sessionId, snapshot + observedAt>` 缓存（每个 session 只保留最近一次）
2. 注册一个名为 `prompt_budget_info` 的工具供 AI 调用

## 工具：`prompt_budget_info`

**用途**：查询当前 session 最近一次 LLM 调用的 prompt token 消耗。

**参数**：

| 名 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `sessionId` | string | 否 | 默认用 `callCtx.sessionId`；传入可查其他会话 |

0 级、不确认。查别的会话按会话管理的跨会话规则（[session-manager 服务](../services/session-manager.md#_2-8-对别的会话做事)）：声明 `touches: ['session:read']`，取之前把目标会话的判定经 `approveFor` 交给权限守卫。当前会话与在范围内的照给；范围外的要确认，判不出来历的拒绝。没过的返回 `{ "error": "<原因>" }`。

**返回**（JSON 字符串）：

正常：

```json
{
  "sessionId": "...",
  "ageMs": 1234,
  "observedAt": "5/18 16:32",
  "tag": "OK | INFO | WARN | CRITICAL",
  "used": 11857,
  "contextWindow": 32000,
  "usageRatio": 0.3705,
  "maxTokens": 4096,
  "tokenBudget": 27392,
  "breakdown": {
    "system": 567, "persona": 387, "memorySummary": 0,
    "memoryVector": 0, "skills": 123, "platform": 12,
    "systemOther": 45, "history": 8901,
    "toolResults": 2300, "toolDefs": 89, "reservedForReply": 4096
  },
  "top3": [{ "name": "history", "tokens": 8901 }, ...],
  "advice": "预算健康，无需干预。"
}
```

`observedAt` 是记下这份用量的时刻，按服务所在的时区写；`ageMs` 是到现在过了多少毫秒。

无数据（首轮调用前 / 该 session 从未调过 LLM）：

```json
{
  "noData": true,
  "sessionId": "...",
  "advice": "本 session 尚未产生 token:usage 事件..."
}
```

## tag 阈值

| usageRatio | tag | advice |
|---|---|---|
| `>= 0.85` | CRITICAL | 上下文几乎用尽。建议：清理 toolResults / 缩减 system prompt。历史压缩不由模型发起，由记忆压缩插件按阈值自动触发、WebUI 亦可手动；你能做的是减少后续工具输出体量。 |
| `>= 0.70` | WARN | 上下文压力较高。历史压缩不由模型发起，由记忆压缩插件按阈值自动触发、WebUI 亦可手动；你能做的是减少后续工具输出体量。 |
| `>= 0.50` | INFO | 预算健康，无需干预。 |
| `< 0.50` | OK | 预算健康，无需干预。 |

阈值与 `plugin-agent` 内的节流 logger 一致，便于 WebUI 日志、AI 自检、人类观察对齐口径。

advice 文案不写压缩阈值数字、也不承诺「压缩一定会发生」：自动压缩线是 [plugin-memory-summary](./plugin-memory-summary.md) 可按会话设的「自动压缩线」，各层可以设成不同的值，没装该插件时就没有自动压缩。对模型只讲它自己能做的事——减少后续工具输出体量。

## 与其他模块的关系

```
plugin-agent                             plugin-session-server
   │                                          ▲
   │ emit('token:usage', snapshot)            │
   │           ┌──────────────────────────────┘ 用量条目，WebUI 画出来
   ▼           │
 [event bus]  ─┼─→ plugin-prompt-budget  ──→ 工具 prompt_budget_info
               │                              （AI 自查）
               └─→ plugin-memory-summary  ──→ 阈值触发自动压缩
```

完全只读消费者，不修改 emit 数据。

## 实现复杂度

- 0 业务逻辑、0 计算，仅缓存最近一次事件
- 运行时依赖：`@aalis/api-events`（`events` 描述符）、`@aalis/api-tools`（`tools` 描述符）、`@aalis/api-session-manager`（`sessionManager` 描述符与 `accessOf`）、`@aalis/schema-i18n`（界面文字的字典）、`@aalis/schema-message`（时刻的写法）、`@aalis/util-bounded-map`；`@aalis/core` 为 peer

## 何时启用

- 长会话 / 工具密集场景下 AI 误判 token 余量频繁时
- 配合 `memory-summary` 自动压缩用：让 AI 在自动压缩触发前提前主动减负
- 调试 system prompt 膨胀：top3 字段能立刻看出哪个桶在涨

## 相关

- token:usage 事件结构与 11 桶含义：[plugin-agent](./plugin-agent.md)
- 自动压缩：[plugin-memory-summary](./plugin-memory-summary.md)
- WebUI 面板：[plugin-webui-server](./plugin-webui-server.md)
