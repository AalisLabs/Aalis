# Aalis 架构总览

本文档描述 Aalis 框架的整体架构设计、核心流程和扩展机制。

## 设计哲学

Aalis 核心遵循**忒修斯之船**原则：Core 只提供最小化基础设施（服务容器、插件生命周期），所有功能——LLM 调用、消息存储、对话编排、平台接入——由可插拔插件提供，事件、中间件钩子与贡献点也是插件提供的服务。可替换的是服务提供者；内置能力（`logger` / `config` / `lifecycle` / `provide` / `services`）不可经 `provide` 替换。

插件的交界面是 `definePlugin({ name, uses, apply(caps) })`：能力经描述符显式声明，按激活绑定。没有默认注入。业务服务接口由对应的 `@aalis/api-*` 包以描述符导出，core 不持有任何业务接口。详见 [api 包架构](design/api-packages.md)。

`@aalis/core` 对外暴露：

- 运行时基础设施：`App` / `definePlugin` / `defineService` / `Logger`，以及内置能力描述符（`lifecycle` / `logger` / `config` / `provide` / `services`）
- 扩展点 `PluginMeta`（插件定义的元数据，契约包经 declaration merging 挂字段）。事件、钩子与贡献点的扩展点 `EventMap` / `HookContextMap` / `ContributionPointMap` 在各自的契约包 `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions`。服务类型随描述符走，没有服务名类型表
- 宿主入口：`app.plugins` / `app.bind`
- 运行态：各实例的配置、停用态与服务偏好。登记时交来的配置原样生效，`App` 不合并默认值、不读配置文档；管理动作（`plugins.enable` / `disable` / `reload`）只改运行态，不写文档

配置文档不在 `App` 里，由宿主提供（实现在 `@aalis/core` 的 `createHost` 里，见 [宿主的装配](core/host.md)）。契约也在 `@aalis/core`：`HostConfig`（`host-config` 服务，文档读写加 `save()`）由宿主提供；`ConfigDocument` 只声明宿主层字段（`logLevel` / `plugins` / `disabledPlugins` / `servicePreferences`）加 `[key: string]: unknown` 兜底，业务字段（owners / deniedCapabilities / authorityOverrides / authorityGroups 等）由对应 api-* 经 declaration merging 注入。要跨重启保留管理动作的结果，调用方在动作成功后经 host-config 写文档并 `save()`。

业务数据契约与领域类型一律不在 core：`Message` / `ContentSegment` / `ToolCall`（OpenAI 协议形状，跨载体复用）与 `getSenderLabel` / `prefixSender` / `getMessageName` 在 `@aalis/schema-message`，`ToolDefinition` / `ToolFunction` 在 `@aalis/api-tools`，`UserIdentity` 在 `@aalis/api-authority`，`ModelRef` / `resolveLLMModel` 在 `@aalis/api-llm`。

## 宿主层 vs 核心层（Bootstrap 边界）

底座分三层，自下而上：

- **内核 `@aalis/kernel`**：服务容器、按激活绑定与插件生命周期的编排。`package.json` 没有 `dependencies`，运行时代码不加载任何外部包；不认识配置与日志器，往外只有一个报的出口（`KernelOptions.report`）。行为承诺见 [内核语义契约](design/kernel-contract.md)。
- **`@aalis/core`**：把内核的导出原样带出，加上 `App`（包着一个内核，记各实例的配置、收宿主的日志器，以 `config` / `logger` 两项服务发给插件）与宿主的装配 `createHost`（配置文档与 `host-config` 服务、配置同步、插件发现、停机与重启的受理、读日志的交接），连同 `host-config`、`plugin-source`、`host-logs`、`host-restart`、`host-shutdown` 五项服务的契约。运行时只依赖内核与几个同样不依赖平台的仓内包（`@aalis/schema-config`、`@aalis/schema-log`、`@aalis/schema-i18n`）。插件只从这一层引入。
- **Node 宿主 `@aalis/runtime`**：文件、进程、终端这些 Node 专有的实现，与把三层装起来的 `start`。

内核与 `@aalis/core` 都是**环境无关**的：源码不 import 任何 `node:` 模块，不调用 `process.cwd()` / `process.argv` / `console.*`，也不读 `process.env`，用到的宿主全局各有一张白名单（`test/kernel/architecture.test.ts`、`test/architecture/core-layer.test.ts` 守）。同一份内核可跑在浏览器、Worker、Deno 等 JS 运行时：多运行时冒烟（`test/smoke/kernel-multi-runtime.test.ts`）把同一段场景分别放进 Node（按包名解析到构建产物）与无头 Chromium 的主线程、module Worker 里实跑，核对注册激活、重载、清理与停机的结果。

> 业务插件同样受约束：直接 import `node:fs` / `node:child_process` / `node:os` / `node:http(s)` 被 biome 拦截，必须改走 `@aalis/api-storage` / `@aalis/api-process`。完整白名单与豁免理由见 [node-usage-policy](architecture/node-usage-policy.md)。

环境耦合全部收敛在宿主层 `@aalis/runtime`（monorepo 由仓库根 `src/index.ts` 一行 `start` 启动）。插件发现与配置文档由宿主持有，插件定义连同各实例的配置、停用标记经 `app.plugins.register` 交给 core，宿主路径、日志、配置文档、热扫描、重启与关机以服务的形式登记在根激活上：

| 宿主件 | 接到 core 的方式 | Node 的实现（在 `@aalis/runtime`） | 职责 |
|---|---|---|---|
| 宿主路径 | `host-paths` 服务（`@aalis/api-host-paths`） | `start` 解析数据目录与安装集（`parseHostArgs` / `resolveDataDir` / `derivePaths`） | 数据目录、安装集与宿主自己用的各处的绝对路径 |
| 读日志 | `host-logs` 服务（契约在 `@aalis/core`） | 交给 `createHost` 的 `logs`：历史读 `logs/latest.log`，实时接日志中枢 `logHub` | 读日志流：最近的历史与此后的实时日志（core 只给写日志的 logger） |
| 配置文档 | `host-config` 服务（契约在 `@aalis/core`） | `createFsYamlConfigProvider()` + `createFsSecretsProvider()`，交给 `createHost` 的 `config` | 配置与密钥文件读 / 写 / `fs.watch` 热重载 |
| 插件发现 | `app.plugins.register`；热扫描为 `plugin-source` 服务（契约在 `@aalis/core`） | `createFsPluginLoader()` / `createNodeModulesPluginLoader()`，交给 `createHost` 的 `loader` | 扫描 `packages/` 或项目依赖 + dynamic import，整批登记 |
| 关机 | `host-shutdown` 服务（契约在 `@aalis/core`） | 交给 `createHost` 的 `exit`：与终止信号走同一次停机 | 停完写完日志、`process.exit(0)`（请求由 core 受理） |
| 重启 | `host-restart` 服务（契约在 `@aalis/core`） | `createProcessRespawnStrategy()` / `createServiceRestartStrategy()`，交给 `createHost` 的 `restart` | `child_process.spawn` 重启进程，或交给服务管理器（请求由 core 受理） |

后五项服务的装配与请求的受理在 `@aalis/core` 的 `createHost`（见 [宿主的装配](core/host.md)），`start` 交给它的是 Node 才有的实现；`start` 的装配顺序见 [@aalis/runtime](architecture/runtime.md)。

另外 `@aalis/runtime` 的 `start` 还负责 stdout/stderr console-sink、文件日志、SIGINT 优雅退出 —— 这些都是**纯宿主关切**，core 完全不知情。

## 系统分层

```
┌──────────────────────────────────────────────────────────────┐
│                    平台层 (Platform Layer)                    │
│   WebUI (Express+WS+React)、OneBot v11/v12                  │
├──────────────────────────────────────────────────────────────┤
│                  网关入站相位 (Gateway Phases)               │
│   confirm → command → trigger → flow → dispatch              │
│   trigger 要不要开口：@/名字/计数评分/闲置主动开口           │
│   flow 节流硬闸：禁言/冷却/限速                              │
├──────────────────────────────────────────────────────────────┤
│                    任务编排层 (Task Layer)                    │
│   SessionManager：会话树、子代理并行、平台配置继承       │
│   Scheduler：Cron 定时任务、主动执行                       │
│   TodoList：任务跟踪、子代理协调                           │
├──────────────────────────────────────────────────────────────┤
│                    对话编排层 (Agent Layer)                    │
│   DefaultAgent：消息构建 → LLM 调用 → 工具循环 → 上下文裁剪   │
├──────────────────────────────────────────────────────────────┤
│                    服务层 (Service Layer)                      │
│   LLM、Memory、Embedding、VectorStore、Persona、Tools        │
│   Skills、ImageRecognition、WebSearch、Office                 │
│   Events、Hooks、Contributions（事件、钩子与贡献点）          │
│        接口由 api-* 提供，实现可多提供者并存                  │
├──────────────────────────────────────────────────────────────┤
│                    核心框架层 (Core Layer)                     │
│   @aalis/core：App、config / logger、宿主的装配 createHost     │
│   @aalis/kernel：definePlugin / defineService、PluginManager   │
│   ServiceContainer、内置能力描述符                             │
│   DisposableChain（清理链，不导出）                            │
│   扩展点：PluginMeta                                           │
│   （业务接口均在 api-*，类型随描述符走）                       │
└──────────────────────────────────────────────────────────────┘
```

## 消息处理完整流程

```
用户输入 (WebUI / OneBot)
  │
  ▼
Platform 适配器接收 → 发出 inbound:message 事件
  │
  ▼
plugin-gateway 入站相位链（任一相位吞掉即终止，消息不交给 Agent.handleMessage）
  │     inbound:command   先吞掉被封禁的人的话，再是指令解析与执行，以及指令意图确认的回复
  │                       （过了这一相位先交给 Agent.arrive：群里不带来源的话一到就记进聊天记录）
  │     inbound:trigger   要不要开口：由生效的触发插件判定（默认规则：禁言关键词、点名、计数与评分）
  │     inbound:flow      节流硬闸：禁言、回复后冷却、限速
  │     inbound:dispatch  默认动作 → Agent.handleMessage(incoming)
  │
  ├─ 1. 交给通道：会话空闲时开一轮，在跑的一轮由真人消息开且还收输入时待插入（处理完、下一次调用模型之前插进去），
  │     否则排队；带来源的注入各自成一轮。这是默认的进来方式，会话可改成结束后追加或打断。待插入与排队的当场开始逐条处理（1b）
  │
  ├─ 1a. hooks.use.run('agent:turn:before', { turnId, sessionId, inputs }, defaultAction)
  │     │
  │     ├─ [回合中间件] 会话状态、检查点、人设身份等
  │     └─ 全部通过 → defaultAction() 第一步等开轮这一批逐条处理完（1b），再归档这一轮的输入（带 turnId；一到就记过的只补那一条）、跑这一轮
  │
  ├─ 1b. 逐条处理：每条输入至多一次 hooks.use.run('agent:input:before', { message, signal }, defaultAction)
  │     │
  │     ├─ [预处理中间件] 图像识别、文件提取等；不调 next 即丢掉这条，从所在的一轮、待插入或排队里撤出
  │     └─ 全部通过 → defaultAction() 把这条记成处理完
  │
  ├─ 2. buildMessages()
  │     └─ [系统提示词] + [历史消息(≤50)] + [这一轮的输入（可以有几条）]
  │
  ├─ 3. 组装 agent:prompt 贡献 → 物化为带归属标识的 system 块
  │     ├─ plugin-memory-vector / memory-summary: 语义记忆、摘要（context 槽）
  │     ├─ plugin-user-profile / user-relation: 档案、关系（identity 槽）
  │     └─ plugin-skills: 技能清单与已激活正文（knowledge 槽）
  │
  ├─ 4. hooks.use.run('agent:llm:before') ← 拦截者审已成型的 messages
  │     └─ plugin-tool-search: 替换工具列表为搜索层
  │
  ├─ 4a. 插入点：取走待插入的输入，归档、连同夹在中间的话追加到末尾，再增量组装、重跑 agent:llm:before，取空为止
  │
  ├─ 5. trimMessages() ← 按 token 预算裁剪
  │
  ├─ 6. LLM.chatStream() → 流式输出 → outbound:stream 事件
  │
  ├─ 7. hooks.use.run('agent:llm:after')
  │
  ├─ 8. 工具调用循环 (最多 maxToolIterations 次，没设不限)
  │     ├─ hooks.use.run('agent:tool:before')
  │     ├─ tools.use.execute() ← 权限检查 + 执行
  │     ├─ hooks.use.run('agent:tool:after')
  │     └─ 追加工具结果 → 继续调用 LLM
  │
  ├─ 9. hooks.use.run('agent:reply:before')
  │     └─ plugin-persona: outputFormat JSON 解析
  │
  ├─ 10. 保存到 memory (用户+助手消息)
  │
  └─ 11. events.use.emit('outbound:message') → 各平台输出给用户
```

## 核心扩展机制

Aalis 提供四种互补的扩展手段，覆盖不同粒度的定制需求：

### 1. 中间件管道 (Hooks)

插件通过 `hooks.use.middleware(hook, fn)` 注册中间件，拦截核心流程的各阶段。中间件可修改数据或中断流程。同一钩子内多个 handler 按登记方的位次执行洋葱模型（宿主最前，插件按实例 id，同一插件按登记先后；无优先级数字）；跨钩子顺序由调度方（如 plugin-gateway）显式决定。`hooks` 描述符来自 `@aalis/api-hooks`，默认提供者是 `@aalis/plugin-hooks`。

```typescript
// 拦截消息（不调用 next = 丢掉这条输入，从这一轮撤出，不送进模型）
hooks.use.middleware('agent:input:before', async (data, next) => {
  if (shouldBlock(data.message)) return; // 丢掉
  data.message.content += ' [已审核]';   // 修改
  await next();                           // 继续
});
```

详见 [api-hooks](api/api-hooks.md)

### 2. 服务替换 (Service IoC)

任何服务都可以被替换。提供同名服务的插件自动参与优先级竞争：

```typescript
provide.use(agent, myAgent, { priority: 20 });
```

详见 [service.md — 服务](core/service.md)

### 3. 事件监听 (Events)

松耦合的发布/订阅模式，用于响应系统事件而不干预流程。`events` 描述符来自 `@aalis/api-events`，默认提供者是 `@aalis/plugin-events`。

```typescript
events.use.on('outbound:message', async (msg) => { /* 记录日志、统计等 */ });
```

详见 [api-events](api/api-events.md)

### 4. 贡献点 (Contribution Points)

向共享产物提交一块内容，排布权归收集方。与 hooks 的分工：**改写或截停既有流程 → hooks；向共享产物添加自己的一块 → 贡献点**。贡献者拿只读视图、不掌握控制流（无短路、无排序影响力、看不到他人产出），因此重复注入、排布漂移、错误连坐在 API 上无法表达。`contributions` 描述符来自 `@aalis/api-contributions`，默认提供者是 `@aalis/plugin-contributions`。

```typescript
contributions.use.contribute('agent:prompt', {
  id: 'my-block',
  anchor: 'context',
  build: async view => (view.dryRun ? null : `补充上下文：${await load(view.sessionId)}`),
});

for (const { key, spec } of contributions.use.collect('my-plugin:panel')) { /* ... */ }
```

### 5. Declaration Merging

第三方插件可通过 TypeScript 声明合并扩展事件、钩子与贡献点的类型表。事件表、钩子表与贡献点表在各自的契约包，增广的模块要分开写。服务类型随描述符走，不往扩展点表里登记服务名。

```typescript
declare module '@aalis/api-events' {
  interface EventMap {
    'scheduler:tick': [jobId: string];
  }
}
declare module '@aalis/api-hooks' {
  interface HookContextMap {
    'schedule:before': { jobId: string; cron: string };
  }
}
declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'my-plugin:panel': { id: string; render(): string };
  }
}
```

## 服务 IoC 与多实现解析

### 服务注册

```typescript
provide.use(llm, deepseekService, { priority: 10 });
```

`provide` 不接受 `capabilities` 选项——内核 DI 只关心「按名解析服务实例」。
领域级筛选（如按 LLM 模型的 tool-calling / vision 能力挑模型、按 storage root 选权限）
由各 `-api` 包在服务实例自己的元数据上处理（如 LLM 把能力挂在 model handle 上），
不再经过内核的服务能力匹配层。

### 服务消费

```typescript
const reply = await llm.use.chat({ messages }); // 业务句柄：每次调用打到本插件选中的那一家
```

`use` 只在已经写进 `uses` 的描述符所装配的选择层上，转发给本插件选中的那一家（不再有 capabilities 参数），选择、缺席与固定同一家的规则见 [选择层与业务层](core/context.md#选择层与业务层)。动态按名查询走 `services.use.get`，不产生依赖边。

### 多实现解析顺序

同一服务可有多个提供者。挑选规则为 **本插件偏好 > 全局偏好 > 优先级 > 位次**，细则见 [选择层与业务层](core/context.md#选择层与业务层)。

```
llm 服务：
  [0] plugin-llm-deepseek (priority=10)   ← 没有偏好时 use 打到这一家
  [1] plugin-llm-openai   (priority=0)
```

### 服务偏好

用户可通过配置（全局的 `servicePreferences`，只对一个插件的 `pluginServicePreferences`）或 WebUI（设置「系统」的服务偏好、插件详情的服务偏好）切换首选提供者
（管理面代码为 `services.use.prefer(key, contextId)`，给 `{ for: 实例 id }` 是只对那个插件生效的本插件偏好）。什么时候不该设本插件偏好见 [运行态与配置文档](core/config.md#服务偏好)。
偏好指向的那家在场时就是选中的那一家，即使其 priority 低于其他 entry；切换偏好触发服务变更，
业务句柄随之打到新选中的那一家，`follow` 订阅者随之重挂，选择层的 `watch` 随之调用。普通插件不写偏好。

## 插件生命周期

```
register
  │
  ▼
pending ──(所有 required 依赖满足)──→ activating ──→ active
  ▲                                                    │
  │                                    (required 服务没有站得住的提供者)
  │                                                    ▼
  └─────────────────(关完)───────────────────── deactivating

disabled ←─(关完)─ deactivating ←─(手动停用)─ active
  │
  └─(手动启用)─→ pending → ...
```

### 评估：谁该拿下、谁该起

评估是 PluginManager 唯一起激活的地方，也是除管理动作、初始化失败与停机之外唯一拿下激活的地方：登记、服务变更、重载（`reload`，含换配置、换定义）、其余改了登记状态的管理动作、一次初始化落定、一次激活关完，都请求一次评估（不在请求方的调用栈上做，期间的请求并进同一次）。停机不经它：`App.stop()` 进入停机态，把在跑的插件激活与根激活一起定下要关。

optional 上下线与选中的那一家换人不改变目标态，不级联重启。有状态接线走选择层的 `follow`。

#### 先拿下、后起

每次评估：

1. **成批拿下**：站不住的插件（站得住的定义见 [内核语义契约](design/kernel-contract.md) 的规则 5）关完回到 pending。关闭的先后只看 required：提供者等 required 它的插件关完才开始关，没有依赖关系的同时关。
2. **各自起**：目标是启用、上一次激活已经关完、每个 required 服务都有一家没在关的提供者的登记，起一次激活，不等它。激活没有先后，互不相干的同时初始化；服务从发布起就算有人提供，发布它的插件还在初始化也算。一个 `apply` 不返回时没有时限，只挡住 required 它还没发布的服务的插件。

关闭与初始化都不在评估里等，落定时各自再请求一次评估；每个管理动作只等自己这一件（见 [插件管理](core/plugin.md) 的管理动作口径）。

整体停机（`app.stop()`）只做一次：进入停机态，把还没被拿下的插件激活与根激活一起定下要关（`apply` 尚未完成的激活此刻收到 `lifecycle.use.signal` 的 abort），之前已被拿下、还没关完的激活不改去向，根同样等它们关完；仍在初始化的激活开始关时当场撤回它发布的登记，等它的 `apply` 落定之后才清理。每次调用都返回完整停机的同一 Promise；清理回调不能 await 或返回它，以免等待自身。提供者等 required 它的插件关完才开始关，根等全部插件关完才开始关；关闭的先后与 required 互相等时的处理见 [插件定义与能力](core/context.md)。单插件 unload / disable / reload 同样先关去掉它之后站不住的插件，它们清理时提供者仍在。动态 `services.use.get` 不产生依赖边，关停期间可能取到空。

### 隔离粒度

- **完全隔离** — 需要独立事件总线、独立日志通道时，应直接 `new App(options)` 创建新的 `App` 实例（每个 `App` 自有服务容器，事件总线随各自登记的提供者插件）。每个 App 的 logger 由宿主注入，日志通道随之各自独立。
- 按会话/租户**差异化配置**不需要激活隔离——用键控解析（参考会话设置的读取器 `fields.get(sessionId)`）。
- 选择层的 `follow(attach)`：选得到即以选中那一家的业务句柄调 attach，换人时先跑上次返回的清理再以新选中那一家的句柄调，选不到、下线与关闭时清理。attach 必须同步返回函数 cleanup（或不需要清理时不返回）。这是消费枢纽型服务、建立有状态资源的入口（参见 [docs/core/context.md](core/context.md)）。

#### 激活关闭时的推荐 API

| 场景 | API |
|---|---|
| 监听事件 | `events.use.on(event, fn)` — 关闭时自动注销 |
| 注册中间件 | `hooks.use.middleware(hook, fn)` — 关闭时自动注销 |
| 发布服务 | `provide.use(descriptor, impl)` — 关闭时自动注销 |
| 清理外部资源（连接、定时器、子进程） | `lifecycle.use.onDispose` |
| 跟随提供者 | `x.follow(attach)` |

## 中间件钩子管道

钩子（Hook）是命名的中间件管道，插件可拦截核心流程的各阶段。

### 执行模型

```
hooks.use.run(hookName, data, defaultAction?) → reachedEnd: boolean
  │
  ▼
handler A（排在前）─── await fn(data, next)
  │ next()              │ 不调用 next() → 链终止
  ▼                      ▼
handler B（排在后）   管道返回 false，defaultAction 不执行
  │ next()
  ▼
defaultAction()        ← 所有 handler 通过后执行
```

**关键约定**：
- 同一钩子内多个 handler 按 **登记方的位次**（插件按实例 id，同一插件按登记先后）执行洋葱模型，无优先级数字
- 不调用 `next()` 即中止整个管道（含 defaultAction）；`hooks.use.run()` 返回 `false`
- 一个 handler 里 `next()` 只能调一次，再调返回被拒的 Promise
- 没有 `hooks` 提供者时 `hooks.use.run()` 返回被拒的 Promise，defaultAction 不执行
- 跨钩子的顺序由调度方（如 plugin-gateway）显式决定

### Gateway 入站生命周期相位

入站消息按以下命名相位**顺序**串行执行；任一相位被 swallow 即停止后续调度：

| 相位 | 数据载荷 | 占据者 | 默认动作 |
|---|---|---|---|
| `inbound:command` | `InboundPhaseData` | plugin-authority（吞掉被封禁的人的话）、plugin-chat-approval（回审批的消息）、plugin-commands、plugin-session-server（叫到她的别的话把在等的审批卡按拒绝结算） | （无）|
| `inbound:trigger` | `InboundPhaseData` | 生效的触发插件（如 plugin-trigger-policy） | （无）|
| `inbound:flow` | `InboundPhaseData` | plugin-flow-control、plugin-session-server（同上，群里没 @ 她的） | （无）|
| `inbound:dispatch` | `InboundPhaseData` | — | `agent.handleMessage(message)` |

房间类别为 `owner-only` 的会话（owner 自己的会话）跳过 `inbound:trigger` 与 `inbound:flow`，指令相位之后直接派发，见 plugin-gateway 的[结构性放行](plugins/plugin-gateway.md#结构性放行)。

`InboundPhaseData = { message, metadata, agent }`，对象在各相位间共享传递。
第三方插件可注册到任一相位获得清晰的语义位置——无需理解优先级数字、无需与其他插件协商占位。

### 其他钩子

| 钩子名 | 数据 | 用途 |
|---|---|---|
| `outbound:dispatch` | `{ message, metadata }` | 出站主管道；默认动作是 `emit('outbound:message')`，handler 可脱敏 / 限速 / 审计。 |
| `agent:input:before` | `{ message, signal }` | 每条输入至多一次，修改/丢掉收到的消息（图像识别、文件提取）；`signal` 在 agent 停下时断开 |
| `agent:turn:before` | `{ turnId, sessionId, inputs }` | 一轮开出时，`next` 之后是这一轮的全部，第一步是开轮这一批的逐条处理（会话状态、检查点、人设身份）；`turnId` 是 agent 在回合开始时生成的回合 id |
| `agent:turn:after` | `{ inputs, reply, outcome, error?, sessionId, turnId }` | agent 回复周期完成后（摘要触发、子代理完成检测、会话记下这一轮的结局） |
| `agent:llm:before` | `{ messages, tools, sessionId }` | 修改发给 LLM 的消息列表和工具（记忆注入、技能注入、工具搜索替换） |
| `agent:llm:after` | `{ response, messages }` | 处理 LLM 返回的响应 |
| `agent:tool:before` | `{ name, args, toolCallContext }` | 修改工具调用参数 |
| `agent:tool:after` | `{ name, result, toolCallContext }` | 处理工具返回结果 |
| `agent:reply:before` | `{ content, sessionId }` | 修改最终回复内容（persona JSON 解析） |

> 入站请使用 `inbound:*` 相位，出站请使用 `outbound:dispatch`。

### 遥测事件

`gateway:phase:done` 在每个 inbound 相位结束后发出，携带 `{ phase, reachedEnd, durationMs, sessionId, platform }`，可用于度量耗时与 swallow 率，对主流程零侵入。

### 扩展自定义钩子

插件可以定义并触发自己的钩子，第三方可注入 handler：

```typescript
// 定义钩子的插件
await hooks.use.run('my-plugin:before', { task: taskData }, async () => {
  // defaultAction
});

// 注入 handler 的第三方插件
hooks.use.middleware('my-plugin:before', async (data, next) => {
  data.task.modified = true;
  await next();
});
```

## 权限与安全

权限是**两条正交的轴**：轴 A「等级」决定**谁可以执行**，轴 B「确认」做 HITL 意图核对
（owner 同样受确认轴约束，以抵御提示词注入借权）。两轴由 plugin-authority 统一裁决。

### 轴 A：等级与权限组裁决（开放整数等级）

```
每个外部身份 → 一个整数等级（缺省 0，封禁 = 负数），另可属于任意几个权限组
owner        → ∞（靠 owners 列表归属，不在等级轴上，永不能被设成有限值）
每个操作     → 一个门槛（权限声明的普通门槛：整数，或 'owner' 即只有 owner；没写声明的只有 owner、要确认）
权限组       → 一组放行条目（authorityGroups：tool:… / command:… 可带通配，tool-group:<分组名>）

门槛（先命中的算）：
  1. authorityOverrides[capability].level  ← owner 逐条改成整数或 'owner'
  2. 插件声明的普通门槛                     ← 声明了 touches 的工具交来的判定全部在范围内、又有范围内门槛（inScope）时，两步都改取它

裁决（首个命中赢）：
  1. deniedCapabilities glob 全局硬禁 → 拒（压过一切，含 owner；配置总闸，非 per-user）
  2. 封禁（level < 0）                → 拒（负数门槛、权限组都不放行）
  3. level >= 门槛                    → 放行（owner 的等级是 ∞，在这一步放行）
  4. 所属权限组的条目覆盖这个操作     → 放行；否则门槛不够（指令拒，工具出卡或拒）
```

没有命名档位（受信/管理员等表面名仅是等级整数的别称）、没有能力委托图、
没有按人禁用的清单；按人放行用权限组，它只加放行。owner **只管理权限**（不能自授）：
WebUI authority 页（仅 owner）+ 指令 `/level`（设某用户等级）与 `/perm`（设某用户所属的权限组）。
模型详见 [docs/plugins/plugin-authority.md](plugins/plugin-authority.md)。

### 轴 B：确认（HITL 意图核对）

确认轴与等级轴正交，在 plugin-authority 的执行守卫里完成。门槛与要不要确认写在操作的同一份权限声明里
（`{ level, inScope?, confirm }`，`confirm` 管范围内与不碰范围的那一次，有在范围外的一律要确认），owner 在 `authorityOverrides` 里逐项改；
确认不分人，改了对所有会话生效。

```
授权已过、要确认的操作（有在范围外的、判定要问的，或声明了 confirm，owner 改过的按改过的）
  │
  ▼
可免确认?
  ├─ 会话开了「免确认」（「要人批时」不是直接拒绝）→ 免
  ├─ skipConfirm（受信来源：scheduler 触发的指令）且这一轮的人都是 owner 的账号 → 免
  └─ 否则
       ├─ 指令：在同一会话里问发出者本人，只认他的下一条消息（y、yes 或批准词确认，其余取消，超时取消）
       └─ 工具：出审批卡（approvals）
            ├─ 人亲手发起的一轮（含它的续做，不论是谁的、在哪个会话）→ 推给能批这一张的在场 WebUI 与终端、发起它的聊天窗口，够这次门槛的人批准才执行；判定要问的只有 owner 能批
            ├─ 子会话里 → 不出卡，审批服务当场按拒绝结算
            └─ 其余（发起它的那一轮不是人亲手的，如定时任务、工作流与它们派的子代理）→ 立即拒绝，不推给任何面
```

审批的在场、排队、时限与审计见 [api-approval](api/api-approval.md)。

## 上下文窗口管理算法

`trimMessages()` 把要发出的列表分成头部（第一条非系统消息之前：人设、技能、摘要等；属于历史的系统消息不算）、历史与本轮三段，按段裁剪适配 LLM 上下文窗口：

```
大小 = 估算 × 比值；比值 = 最近一次调用实报的输入 token ÷ 它的估算，两边都连同那次的回复（回复照同一比例折算）；比量过的那份多出来的部分，比值按 1 到 1.5 算
哪些实报不作数（没报、小得不实、带图、裁短了才收下的），见 plugins/plugin-agent.md
消息预算 = contextLength × trimThresholdRatio - maxTokens - 512(安全余量) - 工具定义，下限 1024
单位 = ⌈消息预算 / 4⌉，比值大于 1 时 / 8；历史可用量 = 消息预算 - 头部 - 单位（本轮固定留一个单位）

整份放得进消息预算就原样发出。放不下时依次裁，任一步之后回到预算内即停；有历史、头部又大到剩下的不到一个单位时，先做第 4 步的缩减：
  1. 历史成段丢弃：上次丢掉的照旧丢掉；还放不下、又超出可用量时丢到累计第一次达到 k 个单位的那一条，切在工具调用组中间时整组丢
  2. 裁本轮追加的：截短过长工具输出、精简思考内容、较早的工具调用组压成摘要（历史里的与最后一组不动）
  3. 本轮超过一个单位仍超时：历史接着按单位丢，丢到下一个单位整数倍或丢完
  4. 注入的系统消息合计超过模型窗口的 memoryTokenBudget（比例）时按比例缩减，仍超时删除
  5. 最后手段：截短最后一组里过长的工具结果与它的思考内容

始终不动：首条系统消息、本轮的输入、格式重试的反馈
不删不压、只在第 5 步截短：最后一组工具调用

头部不变、历史只追加时，丢掉上次那一段还放不下时切点才往后移，两次移动之间发给模型的开头逐字不变，服务商的前缀缓存照常命中；整份确定放得下了才带回丢掉的历史。第 3、4 步会改开头。
第 3 步做完仍放不下、裁完少了 ≥6 条消息时，在本轮最后一条输入之后注入一条继续执行的系统提示。
```

细节见 [plugin-agent 的上下文裁剪算法](plugins/plugin-agent.md#上下文裁剪算法)。

## 事件列表

事件由各 `-api` 包与插件注入，按包查见[扩展点索引 §2](extensions/index.md)，契约与派发规则见 [api-events](api/api-events.md)。
core 自己不发事件。
总线上没有 `dispose` 事件，清理副作用用 `lifecycle.use.onDispose`；`memory:clear` 是钩子不是事件，见 [api-hooks](api/api-hooks.md)。

## 向量语义记忆

### 索引流程

以会话历史为准：真人说的话（定稿之后）与助手对外可见的回复都收。存档与记忆的事件只告诉插件哪里变了，正文从历史里读；停下、失败与崩溃之后怎样补，见 [plugin-memory-vector](plugins/plugin-memory-vector.md#停下与崩溃之后追上)。

```
message-archive:written → memory.readEntries → vectorstore.list 核对 → embedding.embed → vectorstore.add(vector, metadata)
```

### 检索与注入

检索通过 `agent:prompt` 贡献（context 槽）完成，非独立 hook、无优先级数字；token 干跑（dryRun）跳过真实检索。

```
agent:prompt 贡献 (context 槽):
  1. 提取最后一条用户消息
  2. embedding.embed(query)
  3. vectorstore.search(queryVector, topK*4)  ← 粗召回
  4. 阈值过滤 + 跨会话模式过滤
  5. 时间加权重排：
     finalScore = (1-timeWeight) * semanticScore + timeWeight * recencyScore
     recencyScore = exp(-0.1 * daysSince)
  6. 取前 topK，扩展上下文窗口并去重
  7. 物化为 system 块（带日期和来源标注）
```
