# tools 服务

## 1. 定位

**工具注册表（Tool Registry）**：管理「AI 可调用工具」的注册、查询、执行与统一权限闸。LLM function-calling 的工具池就是这个服务里的一张 `Map<name, RegisteredTool>`。

- 服务注册名：描述符 `tools`（`name: 'tools'`），绑定接口 `BoundTools`。
- 契约包：`@aalis/api-tools`（`packages/api-tools/src/index.ts`）。
- 参考实现：`@aalis/plugin-tools`（`packages/plugin-tools/src/tools.ts` 的 `ToolRegistry`）。

工具是「能力（capability）」在 LLM 侧的一种 surface（另一种是指令 command）。两者共用同一套 authority 执行守卫，详见 [`docs/concepts/security-model.md`](../concepts/security-model.md)、[`docs/plugins/plugin-authority.md`](../plugins/plugin-authority.md)。

## 2. 契约（`@aalis/api-tools`）

### 2.1 LLM 函数声明协议

```ts
export interface ToolFunction {
  name: string;
  strict?: boolean;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface ToolDefinition {
  type: 'function';
  function: ToolFunction;
}
```

### 2.2 已注册工具与上下文

```ts
export interface RegisteredTool {
  definition: ToolDefinition;
  handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;
  pluginName: string;
  policy?: OperationPolicy; // 权限声明，见 api-authority
  groups?: string[];
  display?: ToolDisplay;
  background?: { yieldSeconds?: number };
  touches?: readonly [string, ...string[]]; // 碰哪些范围（「对象:动作」，如 local:read、session:read）：守卫在处理函数调 approveFor 时判
  direct?: true; // 总是直接给模型：把工具折进搜索的一层也不折它（分组没开的照旧不给）
}

export interface ToolCallContext {
  sessionId: string;
  userId?: string;
  platform?: string;
  people: TurnPeople; // 这一轮的人，必填；空列表即没有人
  selection?: ToolSelection; // 这个会话选给模型的工具：分组与单个工具的开关
  acceptsImages?: boolean;
  contextWindow?: number; // 这次调用的主模型的上下文窗口（token），agent 工具循环填
  signal?: AbortSignal;
  inbound?: { source?: string; fromTurn?: FromTurn; messageId?: string }; // FromTurn 见 schema-message
  turnId?: string;
  callId?: string;
  output?: (text: string) => void;
  approveFor(judgments: readonly Judgment[]): Promise<Verdict>; // 取用判定，执行器给每次调用一份，声明了 touches 的工具用
}

type ToolCallRequest = Omit<ToolCallContext, 'approveFor'>; // 调用方交给执行器的
```

`people` 是这一轮的人，执行守卫每次判时按名单里各人此刻的等级与权限组裁决；要记一个人的经 schema-message 的 `onePerson` 取，几个人的一轮取不到。声明了 `touches` 的工具（碰别的会话或本机）在处理函数之前不过守卫，处理函数做之前经 `approveFor` 交这次要碰的全部目标的判定，守卫这时判（见 [api-tools](../api/api-tools.md#toolcallcontext)）。`touches` 按「对象:动作」列出碰的范围，与贡献点 `authority:scope` 登记的范围说明的 id 对应，权限页照它列出。`inbound`、`turnId`、`callId` 只由 agent 工具循环填写：所在入站回合的来源、回合 id，以及 agent 为这次调用生成的全局唯一 id（字段说明见 [api-tools](../api/api-tools.md#toolcallcontext)）。`output` 由执行器给每次调用一份：工具执行中的输出写进它，agent 回合里转成 `tool:output`。

`background` 声明工具可以转后台（响应 `signal`、晚些拿到结果仍有意义）：执行器给它的参数表补 `runInBackground` 与 `waitSeconds`，在前台等满让出时限还没结束就登记成后台任务、先回给模型，结束时通知发起它的会话（见 [api-tools](../api/api-tools.md#可转后台)、[plugin-tools](../plugins/plugin-tools.md#转后台与后台任务)）。

`handler` 返回字符串即纯文本结果；需要把图片交给主模型亲眼看时返回 `ToolExecutionResult`（`{ content, images? }`）。`policy` 是权限声明（`{ level, inScope?, confirm }`，见 [api-authority](../api/api-authority.md#权限声明)），没写的按 `UNDECLARED_POLICY`（只有 owner、要确认）。

### 2.3 服务接口 `ToolService`

```ts
register(tool: Omit<RegisteredTool, 'pluginName'>, contextId: string, seat: string): () => void | Promise<void>; // 撤回等交给了处理函数的调用落定
getDefinitions(filter?: { selection?: ToolSelection; sessionId?: string }): ToolDefinition[];
getSummaries(filter?: { selection?: ToolSelection; sessionId?: string }): ToolSummary[];
getAll(): Array<{ name; alias; exposed; place?; description; pluginName; policy; groups; display? }>;
aliasesOf(name: string): string[]; // 这个名字登记着的各条的 alias，次序同 getAll
execute(toolName, args, callCtx: ToolCallRequest): Promise<ToolExecutionResult>;
selectionOf(sessionId: string, platform?: string): ToolSelection; // 这个会话选给模型的工具
setExecutionGuard(guard: ExecutionGuard | undefined): void; // 传 undefined 摘掉，退回 fail-closed
registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>, contextId: string, seat: string): () => void;
getGroups(): ToolGroupInfo[];
```

插件侧不要自己传 `contextId` 与 `seat`（登记方的位次，门面填）。`getDefinitions`/`getSummaries`：**不传 `selection` 时只返回默认开的分组里的工具**；给了只列选上的：开关里有这条的 alias 或原名按那一项（alias 的为准），都没有按分组，`'*'` 表示全部分组（见 [api-tools](../api/api-tools.md#会话选的工具)）；给了 `sessionId` 另列这个会话的场所里限场所的工具，不给只列处处可见的。名字写露出的：同名的几条都留着，排在后面的露出 `名字_hash`（规则见 [api-tools](../api/api-tools.md#同名场所与让位)）。

**执行面过同一道闸**：`execute` 在调用方给了 `selection` 时按同样判据校验。

工具分组与单个工具的开关只管这个会话里有没有这个工具，不管谁能用：谁能用看工具的门槛与确认。聊天平台的会话只开默认开的几组（见
[plugin-tools](../plugins/plugin-tools.md)），隔离档的群要用文件与命令工具，owner 给它开 `system` 组。

选上的工具里有可转后台的时，列举与执行连同参考实现自带的四个后台任务工具（它们自己也认开关）（`background_list`、`background_output`、`background_wait`、`background_stop`）；`getAll()` 在登记了可转后台的工具时列出它们。

### 2.4 绑定门面

```ts
interface BoundTools extends ToolService {
  register(tool: Omit<RegisteredTool, 'pluginName'>): () => void;
  registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>): () => void;
}

function withToolGroups(bound: BoundTools, groups: string[]): BoundTools;
```

`register` / `registerGroup` 走 `registrar`。查询与执行同样走业务句柄 `tools.use`（如 `tools.use.getDefinitions(...)`），转发给本插件选中的那一家。`withToolGroups(tools.use, groups)` 只覆盖 `register`，其余沿原型链落到原句柄上；不要对象展开 `BoundTools`（句柄只转发属性读取与调用，展开后看不到提供者的成员）。

事件：`EventMap['tool:execute']`，只由 agent 工具循环发出，带 `turnId` 与 `callId`，开始与结束按 `callId` 配对；`'tool:output'` 是执行中的输出；`'background:changed'` 是后台任务登记的变化。本包纯契约：取不可信网址时的目标判定在网络服务（`@aalis/api-network` 的 `fetchUntrusted`）；路径解析在 `@aalis/api-storage`。另导出 `wrapUntrustedContent` 与工具结果的结局判据 `toolFailed`、`integerIn`。

### 2.5 后台任务登记

描述符 `backgroundTasks`（服务名 `background-tasks`），`list({ sessionId? })`、`output(id, after?)`、`stop(id)`；类型 `BackgroundTask`、`BackgroundTaskChange`；结束通知的种类 `BACKGROUND_TASK_NOTICE` 与给界面的事实 `BackgroundTaskNoticeFacts`。字段与语义见 [api-tools](../api/api-tools.md#后台任务登记)。

## 3. 谁提供 / 谁消费

**提供者（唯一）**：`@aalis/plugin-tools` —— `provide.use(tools, new ToolRegistry(logger.use, tasks))`，同时 `provide.use(backgroundTasks, tasks)`。本服务是**单实例中心 Registry**。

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

自建整个 `ToolService` 仅当你要替换注册表：`provide.use(tools, impl, { priority })`，**务必实现 `setExecutionGuard`**。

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

**执行守卫链路**：`execute` 先取出调用里的申请参数 `_approval`（见 [api-tools](../api/api-tools.md#申请参数)），再取工具的权限声明（没写的按 `UNDECLARED_POLICY`），若已注入 guard 则把权限声明连同调用上下文（这一轮的人、回合与调用 id、`inbound`、中止信号、调用写的原因）交给守卫：调处理函数之前交，声明了 `touches` 的在处理函数调 `approveFor` 时连同判定交。门槛不够或要确认的调用由守卫出审批卡：只在人亲手发起的一轮（含它的续做与子任务，不论在哪个会话、是谁）、调用写了原因时出，门槛不够的与要确认的请够这次门槛的人批，判定要问的只有 owner 能批（规则见 [plugin-authority](../plugins/plugin-authority.md)）；批过的调用照这一轮的人执行，不换成批的人。owner 视为等级 ∞。

## 7. 注意事项

- **守卫缺失 = fail-closed（拒绝）**：若 `plugin-authority` 未加载，参考实现等同所有人都是默认等级、没人能确认——普通门槛高于默认等级或要确认的工具一律拒绝并提示缺少权限插件，默认等级可用且无需确认的工具照常执行；声明了 `touches` 的交来的判定里有拒的（判不出来历）照样拒，有对这一轮的人在范围外的或要问的（越界、碰受保护的路径）也拒，它们要人批。
- **`http_download`** 只有 owner、不声明确认（`{ level: 'owner', confirm: false }`），声明碰本机的写与联网（`touches: ['local:write', 'local:network']`）：存到哪按写交触及的判定，与文件工具同一条规则。新写往本机存东西的下载类工具照此挂闸。
- **重名的几条都留着，排在后面的露出名字加 hash、发一条「需要处理」**（见 [plugin-tools](../plugins/plugin-tools.md)）。应选用带前缀的工具名。
- **参数类型由执行器核**：过守卫之前对着参数表核各层的 `type`、`enum`、`items`、`properties` 与 `required`，以及最外层的 `additionalProperties: false`，合不上的拒绝、不代为转换；别的关键字由处理函数自己管（见 [api-tools](../api/api-tools.md#registeredtool-结构)）。

## 8. 交叉链接

- 概念：[`service-model`](../concepts/service-model.md)、[`lazy-service-access`](../concepts/lazy-service-access.md)、[`manifest-metadata`](../concepts/manifest-metadata.md)、[`security-model`](../concepts/security-model.md)、[`storage-uri-grammar`](../concepts/storage-uri-grammar.md)、[`message-llm-pipeline`](../concepts/message-llm-pipeline.md)
- 核心：[`plugins/plugin-tools`](../plugins/plugin-tools.md)、[`plugins/plugin-authority`](../plugins/plugin-authority.md)、[`plugins/plugin-commands`](../plugins/plugin-commands.md)、[`core/service`](../core/service.md)、[`core/context`](../core/context.md)
