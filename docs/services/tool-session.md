# 会话级工具状态服务（tool-session）

> 受众：编写或消费「按会话隔离的工具状态」的第三方插件作者。
> 先读 [服务模型](../concepts/service-model.md) 与 [惰性服务访问](../concepts/lazy-service-access.md)；本文是它们在「会话历史读取」这个具体服务上的落点。

文件名 `tool-session` 是历史上的分组名，Aalis 里没有名为 `'tool-session'` 的服务：本文讲的是 `session-history` 服务（按会话 id 读历史），契约 `@aalis/api-session-history`，实现 `@aalis/plugin-tool-session`。它遵循「`sessionId` 是会话隔离边界」这一约束，见 [§8 会话隔离](#session-isolation)。用户上传的文件是会话附件（见 [media 服务的「会话附件」](./media.md#会话附件)），不经这个服务取用。

## 1. 定位

**按 Aalis `sessionId` 读取某会话的消息历史。** 消费方经 `sessionHistory.use` 调用，契约包 `@aalis/api-session-history`。

它不是存储后端——历史数据来自 `memory` 服务；本服务是「读取入口 + 给 LLM 的工具壳（`session_get_history`）」。能不能读目标会话不由它定：每次读都取会话管理读的判定（`@aalis/api-session-manager` 的 `accessOf`，动作是读），经工具调用上下文的 `approveFor` 交给权限守卫判；通用工具与平台专属工具都经 `getHistory`，同一条规则，没有绕过路径。

## 2. 契约（`@aalis/api-session-history/src/index.ts`）

核心接口（`index.ts`）：

```ts
export interface SessionHistoryService {
  getHistory(
    options: {
      sessionId: string;
      limit?: number;
      includeArchived?: boolean;
      sinceTs?: number;   // 给 sinceTs/untilTs 任一 → 进入时间区间检索
      untilTs?: number;
      skip?: number;      // 区间模式：sinceTs 那一毫秒里跳过前几条（上一页给过的）
    },
    callCtx: ToolCallContext,
  ): Promise<SessionHistoryReadResult>;
}
```

`callCtx` 的会话是取的一方，会话管理给的取用判定经 `callCtx.approveFor` 交出（每次调用一次），调它的工具在 `touches` 里写 `session:read`（见 [api-tools](../api/api-tools.md#toolcallcontext)）；不放行时回 `{ error: 原因 }`。整个结果不超过 `callCtx.resultMaxTokens`，还留出 100 token 给调用方再添几项：放不下时先把长的各条一起截短，还放不下就少给几条。

返回类型 `SessionHistoryReadResult`（`index.ts`）是判别联合：成功为 `{ ok: true; sessionId; count; limit; includeArchived; range?; truncated?; next?; omittedNonConversation?; messages }`（`truncated`：还有没给的，区间模式是窗口内更晚的，条数模式是整个结果放不下的更早的；`next`：区间模式还有没给的时，给到的最后一条的毫秒时刻与那一毫秒里给过几条，写作「时刻#条数」，拆开写进 `sinceTs` 与 `skip` 接着读；`omittedNonConversation`：条数模式返回不满 `limit` 条时，读到的记录里略去的事件标记条数；`messages` 每条的 `content` 是可见正文，她调了工具的接着每次调用一行，`timestamp` 是服务进程时区的本地时间，同年写 `M/D HH:mm`，跨年带年份，没有时刻的为 `null`；长的与截断了的另带 `at`、`total`，截断了的还带 `to`；带平台消息编号的有 `messageId`，`role` 为 `user` 而由程序派的有 `source`，存档记的别的元数据不带，见 [plugin-tool-session](../plugins/plugin-tool-session.md)），失败为 `{ error: string }`——**没有 `ok: false` 形态，错误分支只有 `error` 字段**，消费方用 `'error' in result` 判别。

契约导出描述符 `sessionHistory = defineService<SessionHistoryService>('session-history')`（`index.ts`），消费方把描述符写进 `uses` 即得类型，`sessionHistory.use` 无需手写泛型。

## 3. 谁提供 / 谁消费

**唯一参考实现**：`@aalis/plugin-tool-session`（`packages/plugin-tool-session/src/index.ts`）

```ts
const historyService = createSessionHistoryService(caps, cfg);
caps.provide.use(sessionHistory, historyService, { label: '会话历史读取' });
```

它还注册了 LLM 工具 `session_get_history`（`index.ts`，handler 转调 `historyService.getHistory`）与直接读记忆、不经本服务的两个：`session_read_message`（按字数取一条消息里的一段）与 `session_search_messages`（按字、按人、按时间找原话），判定同样按读交出。

**消费点**：
- `@aalis/plugin-tool-onebot`：平台专属工具 `onebot_get_session_history` 把群号或 QQ 号拼成会话 id，转调本服务（`packages/plugin-tool-onebot/src/index.ts`）。这是**最完整的「写 provider 之外的消费」范例**。
- `@aalis/plugin-memory-history`：把它的跨会话查询工具挂进 `'session-history'` 工具分组，并登记一份与 `plugin-tool-session` 相同的分组名与概述（`packages/plugin-memory-history/src/index.ts`），停用其中一家时分组照样有名字与概述；它不调用服务接口本身。

注意：`session-history` 这个名字**在工具分组层面被多个插件共享贡献**，但**服务实例**目前只有 `plugin-tool-session` 一个 provider。

## 4. 写一个 provider

通常你不需要重写 `session-history`。若确要替换实现（例如对接非 memory 的历史后端），最小骨架：

```ts
import { sessionHistory } from '@aalis/api-session-history';
import type { SessionHistoryService } from '@aalis/api-session-history';
import { accessOf, sessionManager } from '@aalis/api-session-manager';
import { definePlugin, optional, provide } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';

export default definePlugin({
  name: '@you/plugin-my-history',
  uses: { provide, sessionManager: optional(sessionManager) },
  apply({ provide, sessionManager }) {
    const svc: SessionHistoryService = {
      async getHistory(options, callCtx) {
        const target = String(options.sessionId ?? '').trim();
        if (!target) return { error: 'sessionId 不能为空' };
        // 会话管理给的取用判定交给 approveFor（门槛与出卡由权限守卫判）；会话管理不在时只有当前会话判得出来历
        const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, target, 'read')]);
        if (!verdict.ok) return { error: toSource(verdict.reason) };
        return {
          ok: true,
          sessionId: target,
          count: 0,
          limit: options.limit ?? 20,
          includeArchived: false,
          messages: [],
        };
      },
    };
    provide.use(sessionHistory, svc, { label: '我的历史读取' });
  },
});
```

要点：
- **必须** 让 `package.json` 的 `aalis.service` 与 `uses`、`provide.use` 实际发布的服务同步（[清单元数据](../concepts/manifest-metadata.md)）。
- `getHistory` **必须按读调 `accessOf`**、把判定交给 `approveFor`，不自己判范围、不各写会话管理不在时的退路——否则读历史的工具绕过了读别的会话的规则；调它的工具声明了 `touches`，在处理函数之前不过守卫，不交判定就连门槛也没过。
- 失败返回 `{ error }`，**不要** throw 到工具壳外。

## 5. 标准用法

**直接读取历史**（平台专属工具的范式，`plugin-tool-onebot/src/index.ts`）：可选依赖先看 `present`，再经业务句柄 `sessionHistory.use` 调用（句柄的规则见 [选择层与业务层](../core/context.md#选择层与业务层)），把这次调用的 `callCtx` 原样交过去，规则按它判：

```ts
if (!sessionHistory.present) return JSON.stringify({ error: '没有会话历史服务，请启用 @aalis/plugin-tool-session' });
const history = sessionHistory.use;
const result = await history.getHistory({ sessionId, limit }, callCtx);
```

`uses` 里把它列为 `optional`（`plugin-tool-onebot/src/index.ts`：`sessionHistory: optional(sessionHistory)`）——它不是硬依赖，缺失时优雅降级。

## 6. 能力 / 风险

- **判定由会话管理读别的会话的规则给**（[会话管理服务](./session-manager.md#_2-8-对别的会话做事) 的 `canAccess`）：判不出来历的拒；判得出的答在不在范围内（同一棵会话树与同一个场所的在范围内，别的场所的群按「能读到的会话」）。「能读到的会话」（一组「平台:类型」，缺省全部）是会话管理的按会话字段，对所有人一样，不看是谁要读。
- **谁能读由门槛管**（[鉴权系统](../plugins/plugin-authority.md)）：`session_get_history` 声明了 `touches`（`session:read`），权限守卫拿判定定门槛：目标在范围内（判定的 `inRange`）时按范围内门槛 1 级、不确认，否则按普通门槛（只有 owner）、要确认，门槛不够与要确认的出卡。
- 本服务**不做** SSRF / 沙箱：它只读已落库的会话消息，无外部 egress。

## 7. 注意事项与边界情形

- **时间区间模式**：给 `sinceTs`/`untilTs` 任一即进入区间检索（`memory.readEntries` 一页页读，不受后端区间查询一次给几条的限制）；此模式恒含归档记录，结果 `includeArchived` 回显 `true`（`plugin-tool-session/src/index.ts`）。窗口内超 `limit` 或放不下时置 `truncated: true`、带 `next`，而非静默丢弃。
- `getHistory` 强依赖 `memory` 服务：缺失直接返回 `{ error: '没有记忆服务' }`（`index.ts`）。所以参考实现把 `memory` 列为 `optional`（运行期检测）而非 `required`。
- 会话管理不在、目标不在会话表里或判不出窗口时，只读得到当前会话（规则回「判不出」）；会话设置不在时读不出范围，当前会话所在会话树与场所以外的都按范围外判（按普通门槛、要确认）。

---

<a id="session-isolation"></a>

## 8. 会话隔离 / 访问控制（provider + consumer 必守）

不变量：**`sessionId` 是会话隔离边界**。
- 跨 `sessionId` 读取必须过会话管理的规则（`accessOf`，动作是读），判定交给 `approveFor`；provider 重写时**必须**这样做。
- 从 `callCtx.sessionId`（`ToolCallContext`）拿「当前会话」，从不信任入参里的会话身份。

## 9. 交叉链接

- 概念：[服务模型](../concepts/service-model.md)、[惰性服务访问](../concepts/lazy-service-access.md)、[清单元数据](../concepts/manifest-metadata.md)、[storage URI 文法](../concepts/storage-uri-grammar.md)、[安全模型](../concepts/security-model.md)、[消息→LLM 管线](../concepts/message-llm-pipeline.md)
- 核心：[服务](../core/service.md)、[鉴权](../plugins/plugin-authority.md)、[工具](../plugins/plugin-tools.md)、[上下文](../core/context.md)
