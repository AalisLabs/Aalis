# tools 服务

## 1. 定位

**工具注册表（Tool Registry）**：管理「AI 可调用工具」的注册、查询、执行与统一权限闸。LLM function-calling 的工具池就是这个服务里的工具表，同名的几条都留着（次序与露出的名字见 [api-tools](../api/api-tools.md#同名场所与让位)）。

- 服务注册名：描述符 `tools`（`name: 'tools'`），绑定接口 `BoundTools`。
- 契约包：`@aalis/api-tools`（`packages/api-tools/src/index.ts`）。
- 参考实现：`@aalis/plugin-tools`（`packages/plugin-tools/src/tools.ts` 的 `ToolRegistry`）。

工具是「能力（capability）」在 LLM 侧的一种 surface（另一种是指令 command）。两者共用同一套 authority 执行守卫，详见 [`docs/concepts/security-model.md`](../concepts/security-model.md)、[`docs/plugins/plugin-authority.md`](../plugins/plugin-authority.md)。

## 2. 契约（`@aalis/api-tools`）

类型、服务接口 `ToolService`、绑定门面、事件与后台任务登记见 [api-tools](../api/api-tools.md)，本篇不再重列。

## 3. 谁提供 / 谁消费

**提供者（唯一）**：`@aalis/plugin-tools` —— `provide.use(tools, registry)`（`ToolRegistry` 的实例），同时 `provide.use(backgroundTasks, tasks)`。本服务是**单实例中心 Registry**。

**工具提供者**：`plugin-tool-system`、`plugin-tool-math`、`plugin-tool-browser`、`plugin-tool-search`、`plugin-tool-onebot`、`plugin-skills`、`plugin-custom-tools`、`plugin-todo-list`、`plugin-memory-*` 等经 `tools.use.register` 登记。

**核心消费者**：

- `plugin-agent` —— 先看 `tools.present`，再 `tools.use.getDefinitions(...)` / `tools.use.execute(...)`
- `plugin-authority` —— `tools.follow(svc => { svc.setExecutionGuard(guard); return () => svc.setExecutionGuard(undefined); })` 注入权限守卫，停用时摘掉
- `plugin-mcp-server` —— `uses: { tools }` required
- WebUI 经 `getAll()` 列工具，权限页经它列工具的权限声明

## 4. 写一个工具提供者

```ts
import { tools, withToolGroups } from '@aalis/api-tools';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-tool-hello',
  uses: { tools: optional(tools) },
  apply({ tools }) {
    const grouped = withToolGroups(tools.use, ['hello']);
    grouped.registerGroup({ name: 'hello', label: '示例工具' });
    grouped.register({
      definition: {
        type: 'function',
        function: {
          name: 'hello_echo',
          description: '原样回显一段文本。',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '要回显的文本' } },
            required: ['text'],
            additionalProperties: false,
          },
        },
      },
      policy: { level: 0, confirm: false }, // 只读、不涉隐私：谁都能用，不确认
      handler: async args => JSON.stringify({ echo: String(args.text ?? '') }),
    });
  },
});
```

`pluginName` 由绑定门面填本次激活 id，**不要**自己传。登记不强制 required；若还要读 `getDefinitions` / `execute`，用 `uses: { tools }`（required）并经 `tools.use` 调用；optional 时先看 `tools.present`。

自建整个 `ToolService` 仅当你要替换注册表：`provide.use(tools, impl, { priority })`，契约里的方法都要实现（见 [api-tools](../api/api-tools.md#服务接口)），**务必实现 `setExecutionGuard`**。

## 5. 标准消费写法

业务句柄 `tools.use` 是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。可选依赖时按 `present` 降级：

```ts
const selection = tools.present ? tools.use.selectionOf(sessionId, platform) : undefined;
const defs = tools.present ? tools.use.getDefinitions({ selection, sessionId }) : [];
const result = tools.present
  ? await tools.use.execute(call.name, call.args, { sessionId, userId, platform, people, selection })
  : { content: JSON.stringify({ error: 'tools 服务不可用' }) };
```

`execute` 把失败转成 `{ error }` 回灌 LLM，**不会**冒泡异常（以 `plugin-tools` 实现为准）。

## 6. 能力 / 风险 → 影响

工具是受 authority 管的「能力」，`tool:<name>` 即其 capability id，管所有叫这个名字的；`tool:<名字_hash>` 只管那一条登记。两条正交轴：门槛与确认，都写在权限声明 `policy` 里。`getAll()` 交出的 `policy` 已按 `UNDECLARED_POLICY` 补上，不含 owner 在权限配置里的覆盖。

**提供者必须遵守**：每个工具写对权限声明：碰本机的普通门槛写 `'owner'`；还没接触及判定的写/删/执行类要确认，接上的（文件工具、`cd`、`http_download`、office 的读写）不声明确认，问不问只看档位与判定（见 [security-model](../concepts/security-model.md#插件作者怎么写权限声明)）。取模型、用户或外来消息给的网址走网络服务的 `fetchUntrusted`。插件自己的数据走 storage URI；按模型给的本机路径读写的，先经触及服务签发的凭据交判定，再经存储的本机文件视图读写（见 [plugin-tool-system](../plugins/plugin-tool-system.md#路径与当前目录)）。

**执行守卫链路**：`execute` 先取出调用里的申请参数 `_approval`（见 [api-tools](../api/api-tools.md#申请参数)），再取工具的权限声明（没写的按 `UNDECLARED_POLICY`），若已注入 guard 则把权限声明连同调用上下文（这一轮的人、回合与调用 id、`inbound`、中止信号、调用写的原因）交给守卫：调处理函数之前交，声明了 `touches` 的在处理函数调 `approveFor` 时连同判定交。门槛不够或要确认的调用由守卫出审批卡：只在人亲手发起的一轮（含它的续做与子任务，不论在哪个会话、是谁）、调用写了原因时出，子任务里的请求由审批服务当场按拒绝结算，门槛不够的与要确认的请够这次门槛的人批，判定要问的只有 owner 能批（规则见 [plugin-authority](../plugins/plugin-authority.md)）；批过的调用照这一轮的人执行，不换成批的人。owner 视为等级 ∞。

## 7. 注意事项

- **守卫缺失 = fail-closed（拒绝）**：若 `plugin-authority` 未加载，参考实现等同所有人都是默认等级、没人能确认——普通门槛高于默认等级或要确认的工具一律拒绝并提示缺少权限插件，默认等级可用且无需确认的工具照常执行；声明了 `touches` 的交来的判定里有拒的（判不出来历）照样拒，有对这一轮的人在范围外的或要问的（越界、碰受保护的路径）也拒，它们要人批。
- **`http_download`** 只有 owner、不声明确认（`{ level: 'owner', confirm: false }`），声明碰本机的写与联网（`touches: ['local:write', 'local:network']`）：存到哪按写交触及的判定，与文件工具同一条规则。新写往本机存东西的下载类工具照此挂闸。
- **重名的几条都留着，排在后面的露出名字加 hash、发一条「需要处理」**（见 [plugin-tools](../plugins/plugin-tools.md)）。应选用带前缀的工具名。
- **参数类型由执行器核**：过守卫之前对着参数表核各层的 `type`、`enum`、`items`、`properties` 与 `required`，以及最外层的 `additionalProperties: false`，合不上的拒绝、不代为转换；别的关键字由处理函数自己管（见 [api-tools](../api/api-tools.md#registeredtool-结构)）。

## 8. 交叉链接

- 概念：[`service-model`](../concepts/service-model.md)、[`lazy-service-access`](../concepts/lazy-service-access.md)、[`manifest-metadata`](../concepts/manifest-metadata.md)、[`security-model`](../concepts/security-model.md)、[`storage-uri-grammar`](../concepts/storage-uri-grammar.md)、[`message-llm-pipeline`](../concepts/message-llm-pipeline.md)
- 核心：[`plugins/plugin-tools`](../plugins/plugin-tools.md)、[`plugins/plugin-authority`](../plugins/plugin-authority.md)、[`plugins/plugin-commands`](../plugins/plugin-commands.md)、[`core/service`](../core/service.md)、[`core/context`](../core/context.md)
