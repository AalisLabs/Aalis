# Core 扩展点索引（一方扩展速查）

`@aalis/core` 与基础契约包暴露的 `declare module` 扩展点，及**本仓库内**谁在 augment 什么——
便于在一方代码里查定义、查谁扩了什么。

> **这不是注册门禁。** 第三方插件扩展任一扩展点，只需在你自己的包里对扩展点所在的模块写
> `declare module`（事件表 `'@aalis/api-events'`、钩子表 `'@aalis/api-hooks'`、贡献点表 `'@aalis/api-contributions'`、
> 配置字段 `'@aalis/core'`，见 [plugin-author-guide](../plugin-author-guide.md)），
> 编译期即生效——**无需在本表登记**，也不会（无法）出现在本表里。扩展点的**权威定义**在各
> `-api` 包的 `declare module` 声明；本表只收录本仓库的一方包，作发现与查阅之用，并非全集。
查找一个事件/钩子/贡献点的真实定义，按本表「扩展者」列的包名去 `packages/<包目录>/src/index.ts` 查（一方实现；例外路径在行内标注）。

> **核心原则**：core 不持有事件、钩子与贡献点的类型表。事件表、钩子表与贡献点表是
> `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions` 里的空接口，键值由各 `-api` 包通过 declaration merging 注入。
> 服务类型随描述符走，不经一张核心服务名表。
> 这是「忒修斯之船」原则——业务概念可以全部换掉，core 永远不感知它们。

---

## 1. 服务描述符（不是一张核心类型表）

契约包导出运行时描述符（`defineService` 的结果）。消费方 `import { tools } from '@aalis/api-tools'` 写进 `uses`，`apply` 参数类型从描述符推导。同名多实现时，`use` 打到哪一家由「本插件偏好 > 全局偏好 > priority > 位次」决定。

> 领域能力（LLM 的 tool-calling / vision 等）**不在描述符的 name 上**——
> 它们挂在服务**实例 / model-handle 元数据**上，由各领域 `*-api` 的 helper（如 `resolveLLMModel`）按需筛选。

一方契约包各导出一条描述符，服务名即包名去掉 `api-` 前缀（`agent` / `asr` / `authority` / `checkpoint` / `commands` /
`contributions` / `cron-engine` / `doctor` / `embedding` / `events` / `flow-control` / `gateway` / `hooks` / `host-config` / `host-logs` / `host-paths` / `host-restart` / `host-shutdown` / `i18n` / `llm` / `media` /
`memory` / `message-archive` / `network` / `package-manager` / `persona` / `platform` / `plugin-source` / `process` /
`reach` / `sandbox` / `session-history` / `session-manager` / `session-protocol` / `session-settings` / `skills` / `storage` / `todo-list` / `tools` / `trigger` / `vectorstore`）。例外：

| 契约包 | 服务 |
|---|---|
| `@aalis/api-approval` | 服务名是 `approvals` |
| `@aalis/api-publish` | 服务名是 `works-site` |
| `@aalis/api-webui` | 导出 `webui-server` 与 `webui-client` 两条 |
| `@aalis/api-host-config` | 另导出 `host-config-notes` |
| `@aalis/api-media` | 另导出 `session-attachments`（`src/session-attachments.ts`） |
| `@aalis/api-memory` | 另导出 `compression` |
| `@aalis/api-tools` | 另导出 `background-tasks` |

`host-config` 与 `session-settings` 各有两条同名的描述符：`ownHostConfig` 与 `sessionFields` 是只读的窄面，只写进 `uses`，不拿来 `provide`。

没有独立契约包、在自己 `src/index.ts` 里就地 `defineService` 的插件：

| 插件包 | 注册的服务 |
|---|---|
| `@aalis/plugin-scheduler` | `scheduler` |
| `@aalis/plugin-websearch-serper` | `web-search` |

宿主管理面（须显式 uses）：`plugins` 由内核在根激活上提供（`packages/kernel/src/orchestration/host-services.ts`）；
`host-paths`、`host-logs`、`host-config`、`host-restart`、`host-shutdown` 与 `plugin-source` 由宿主提供，Node 宿主 `@aalis/runtime` 六项都提供。

---

## 2. `EventMap`

事件签名表。`events.use.on(name, handler)` 在编译期靠它做事件名 + payload 约束。

**位置**：`packages/api-events/src/index.ts`（空 interface；增广写 `declare module '@aalis/api-events'`）。契约与派发规则见 [api-events](../api/api-events.md)
（没有 `dispose` 事件——清理副作用用 `lifecycle.use.onDispose`，见 [context](../core/context.md)）

**扩展者**：

| api 包 | 注入的事件键 |
|---|---|
| `@aalis/schema-message` | `inbound:message` / `inbound:message:archived` / `assistant:message:archived` / `outbound:message` / `outbound:delivered` / `outbound:stream` / `session:step` |
| `@aalis/api-agent` | `token:usage` / `token:request` / `agent:queue` |
| `@aalis/api-approval` | `approval:created` / `approval:settled` |
| `@aalis/api-checkpoint` | `checkpoint:changed` |
| `@aalis/api-doctor` | `doctor:updated` |
| `@aalis/api-gateway` | `gateway:phase:done` |
| `@aalis/api-llm` | `llm:usage` |
| `@aalis/api-media` | `media:processed` |
| `@aalis/api-memory` | `memory:messages-deleted` / `memory:messages-rewritten` / `memory:messages-inserted` / `history:changed` |
| `@aalis/api-message-archive` | `message-archive:written` |
| `@aalis/api-session-manager` | `session:created` / `session:updated` / `session:completed` / `session:stopping` / `session:deleted` |
| `@aalis/api-session-settings` | `session-settings:changed` |
| `@aalis/api-todo-list` | `todo:updated` |
| `@aalis/api-tools` | `tool:execute` / `tool:output` / `background:changed` |
| `@aalis/plugin-scheduler` | `scheduler:job:start` / `scheduler:job:done` |

---

## 3. `HookContextMap`

中间件钩子上下文表。`hooks.use.middleware(name, fn)` 在编译期靠它推 data 类型。

**位置**：`packages/api-hooks/src/index.ts`（空 interface；增广写 `declare module '@aalis/api-hooks'`）

**扩展者**：

| api 包 | 注入的钩子键 |
|---|---|
| `@aalis/api-agent` | `agent:input:before` / `agent:turn:before` / `agent:llm:before` / `agent:llm:after` / `agent:tool:before` / `agent:tool:after` / `agent:reply:before` / `agent:turn:after` |
| `@aalis/api-gateway` | `inbound:command` / `inbound:trigger` / `inbound:flow` / `inbound:dispatch` / `outbound:dispatch` |
| `@aalis/api-memory` | `memory:clear` |

---

## 4. `ContributionPointMap`

贡献点表：贡献点名 → spec 类型。`contributions.use.contribute(point, spec)` / `collect(point)` 在编译期靠它推 spec 类型。

与 `HookContextMap` 的分工：**改写或截停既有流程 → hooks；往共享产物添自己的一块 → 贡献点**。
贡献者拿只读视图、无短路、无排序影响力；排布与执行策略归收集方（贡献点 owner）。

**位置**：`packages/api-contributions/src/index.ts`（空 interface；增广写 `declare module '@aalis/api-contributions'`）

**扩展者**：

| api 包 | 注入的贡献点键 |
|---|---|
| `@aalis/api-agent` | `agent:prompt`（提示词块，锚位 identity / knowledge / context / turn-context / turn-hint） |
| `@aalis/api-authority` | `authority:scope`（工具的 `touches` 引用的一种范围：称呼与怎么算在范围内） |
| `@aalis/api-checkpoint` | `checkpoint:state`（不在消息里的会话状态：每轮记下，回滚对话时写回） |
| `@aalis/api-i18n` | `i18n:pack`（语言包） |
| `@aalis/api-memory` | `memory:clear-type`（`/clear` 的清理类型） |
| `@aalis/api-session-manager` | `session:holdings`（会话名下在跑或排好要跑的事：删会话时列出、叫停） |
| `@aalis/api-skills` | `skills:source`（技能来源交的技能目录） |
| `@aalis/api-webui` | `webui:options`（字段的 `dynamicOptions` 引用的可选项来源，`src/rest.ts`）/ `webui:theme`（主题文件，`src/theme.ts`） |

---

## 5. `ConfigDocument`（配置 schema 业务字段）

宿主配置文档的字段表。`@aalis/core` 的 `ConfigDocument` 只声明宿主层字段（`logLevel` / `plugins` / `disabledPlugins` / `servicePreferences` / `pluginServicePreferences`），
业务字段由 `-api` 包通过 declaration merging 注入。`App` 不持配置文档。

**位置**：`packages/core/src/host-config-contract.ts`（`interface ConfigDocument`；增广写 `declare module '@aalis/core'`）。表单描述 `CORE_CONFIG_SCHEMA` 在
`packages/schema-config/src/index.ts`，那是宿主侧的渲染词汇，与本接口是两件事。

**扩展者**：

| api 包 | 注入的字段 |
|---|---|
| `@aalis/api-authority` | `owners` / `deniedCapabilities` / `authorityOverrides` / `authorityGroups` |
| `@aalis/api-session-settings` | `sessionConfig` |

---

## 6. 按激活绑定的领域业务层

各契约包导出**描述符**（值）。消费方写进 `uses`，`apply` 拿到选择层，业务层（`caps.x.use`）带契约定义的登记方法：登记自动归属这次激活，提供者换人整体重挂。不要再给 Context 挂领域方法。

**扩展者**：

| api 包 | 业务层上额外的方法（在提供者接口之外） |
|---|---|
| `@aalis/api-tools` | `tools.use.register` / `registerGroup`；`withToolGroups(tools.use, groups)` |
| `@aalis/api-commands` | `commands.use.command(name, description?)` |
| `@aalis/api-webui` | `webui.use.definePage` / `notify`（描述符 `webuiServer`） |
| `@aalis/api-events` | `events.use.on` |
| `@aalis/api-hooks` | `hooks.use.middleware` |
| `@aalis/api-contributions` | `contributions.use.contribute` |
| `@aalis/api-approval` | `approvals.use.registerSurface` |
| `@aalis/api-doctor` | `doctor.use.registerCheck` |
| `@aalis/api-session-settings` | `sessionFields.use.fields` / `sessionSettings.use.fields` |
| `@aalis/api-reach` | `reach.use.shareReadRoot` |
| `@aalis/api-host-logs` | `hostLogs.use.subscribe` |

示例：

```ts
import { commands } from '@aalis/api-commands';
import { tools, withToolGroups } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: 'my-plugin',
  uses: { tools, commands: optional(commands), webui: optional(webuiServer) },
  apply({ tools, commands, webui }) {
    const grouped = withToolGroups(tools.use, ['my-group']);
    grouped.register({
      definition: {
        type: 'function',
        function: { name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'pong',
    });

    commands.use.command('hello', 'hi').action(async () => 'hi');

    webui.use.definePage({ key: 'my', title: '我的', icon: 'star', content: [{ type: 'markdown', id: 'about', data: () => '你好' }] });
  },
});
```

第三方要造同类登记方法：在自己的契约包 `defineService(name, port => …)`，用 `port.registrar`（`BindingPort`），在 `Object.create(port.provider)` 上加方法，不要给内部激活记录加方法。

---

## 7. `PluginMeta`

插件定义的元数据扩展点（内核对这里的字段零感知，只原样带在定义上）。`PluginDefinition` 自持 `name` / `uses` / `apply`。

**扩展者**：

| 包 | 注入的字段 |
|---|---|
| `@aalis/core` | `displayName`（给人看的名字，`packages/core/src/app.ts`） |
| `@aalis/schema-config` | `configSchema`（插件配置表单 schema，默认值经 `defaultsFrom` 派生）、`reusable`（允许宿主按配置文档的 `name:suffix` 段登记多个实例） |
| `@aalis/api-host-config` | `hostConfigKeys`（插件写进配置文档顶层的键的说明） |
| `@aalis/api-webui` | `extends`（对 core 扩展的声明，仅前端展示；页面与提示在 apply 里经 `webui.use.definePage` / `notify`）、`subsystem`（插件列表里归到哪一组，第一方界面认的 id 见 `DEFAULT_SUBSYSTEM_METADATA`） |

---

## 8. 各服务的 `XxxCapabilityRegistry`

按服务隔离的能力注册表。每个服务自己定义一个 `XxxCapabilityRegistry` interface，
第三方插件可以 augment 它新增能力字面量。

**示例**：

- `LLMCapabilityRegistry`（`packages/api-llm/src/index.ts`）— LLM 能力

第三方扩展示例：

```ts
declare module '@aalis/api-llm' {
  interface LLMCapabilityRegistry {
    AudioInput: 'audio_input';
  }
}
```

---

## 速查：我想……

- 加一个**新事件** → 在自己的 `*-api` 包内 `declare module '@aalis/api-events' { interface EventMap { ... } }`
- 加一个**新钩子** → 在自己的 `*-api` 包内 `declare module '@aalis/api-hooks' { interface HookContextMap { ... } }`
- 加一个**新贡献点** → 在自己的 `*-api` 包内 `declare module '@aalis/api-contributions' { interface ContributionPointMap { ... } }`（spec 须含 `id: string`）
- 加一个**新服务** → 在 `-api` 包 `export const mySvc = defineService<MyIface>('my-svc')`（登记型再给 `bind`）。领域能力放到实例 / model-handle 元数据上，用 helper 筛选（可选 `XxxCapabilityRegistry` 见第 8 节）
- 加一个**登记方法** → `defineService` 的 `bind` 里用 `BindingPort.registrar`，返回 `Object.assign(Object.create(port.provider), { 登记方法 })`
- 加一个**配置字段** → 在 `*-api` 包 `declare module '@aalis/core' { interface ConfigDocument { myField: ... } }`
