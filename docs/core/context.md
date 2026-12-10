# 插件定义与能力

插件与框架的交界面是一份**定义对象**和一次激活上**按声明装配的能力**，不是一份公开的执行上下文。

**源码**: `packages/core/src/composition/plugin-definition.ts`、`packages/core/src/composition/descriptors.ts`、`packages/core/src/composition/binding.ts`、`packages/core/src/composition/core-services.ts`

## 定义对象

```typescript
import { definePlugin, logger, provide, lifecycle, optional } from '@aalis/core';
import { memory } from '@aalis/api-memory';

export default definePlugin({
  name: '@scope/plugin-example',
  displayName: '示例',
  uses: { logger, provide, lifecycle, memory: optional(memory) },
  apply({ logger, provide, lifecycle, memory }) {
    logger.use.info(`激活 ${lifecycle.use.id}`);
  },
});
```

`definePlugin` 在模块加载时校验声明表（`uses` 每一项都是描述符或 `optional()` 包装）并原样返回，好让 `apply` 的参数类型从 `uses` 推导出来。加载器只接受 **default 导出的定义对象**。

core 不看 `name` 与 `instanceId` 的写法，只要求实例 id 没被占用：宿主根占着 `root` 与空串，已登记的各占各的。插件名与包名一致、包名不带 `:` 也不与宿主根占着的两个相同、多实例写成 `name:suffix`、不用 `__proto__` 这类键，是宿主 `@aalis/runtime` 的规矩，由它在发现与读写配置文档时查。手写、未经 `definePlugin` 的对象在 `register` 还会再做一遍定义校验：校验失败（含定义里有另一份 `@aalis/core` 造的描述符或 `optional` 包装）返回 `false` 并记 error，不抛错。定义期 `definePlugin` 抛错；登记期不抛、返回 `false`。

字段：

| 字段 | 说明 |
|---|---|
| `name` | 插件名，与 `package.json` 的 `name` 一致；单实例时即实例 id |
| `displayName` / `subsystem` | 展示元数据。core 不读、不校验 `subsystem` 取值 |
| `uses` | 用到的全部能力。键是 `apply` 的参数名，值是 `defineService` 造的描述符（手写的同形对象不收）；可选依赖包一层 `optional()`。没有默认注入 |
| `reusable` | 由 `@aalis/schema-config` 声明、宿主读：允许同一份定义按配置文档里的 `name:suffix` 段登记多个实例；默认 false。core 不读它 |
| `apply(caps)` | 拿到各项选择层后的装配。可返回 Promise |

`PluginMeta` 是空接口：core 对额外字段零感知，只原样带在定义上。配置表单（`configSchema`）由 `@aalis/schema-config`、对 core 的扩展声明（`extends`）由 `@aalis/api-webui` 经 declaration merging 挂进来。详见 [types.md](types.md)。

## uses 与装配

只装配声明了的：`apply` 只收到 `uses` 里声明的各项。`uses` 说明插件依赖什么，激活条件与关闭的先后据此安排；它不是授权边界，插件是同进程的可信代码，经 `services` 能动态查到任何服务（见 [安全模型](../concepts/security-model.md)）。Core 基础服务与第三方服务共用容器与装配路径——都是描述符，放进 `uses`，每一项装配成一个选择层，业务层由各自的 `bind` 生成。

```typescript
import { definePlugin, optional, logger, provide } from '@aalis/core';
import { tools } from '@aalis/api-tools';
import { memory } from '@aalis/api-memory';

export default definePlugin({
  name: '@scope/plugin-example',
  uses: {
    logger,
    provide,
    tools,                 // required：未就绪则插件保持 pending
    memory: optional(memory),
  },
  apply({ tools, memory }) {
    tools.use.register({ /* ... */ });
    if (memory.present) {
      // optional：可能选不到提供者，先看 present 再用 memory.use
    }
  },
});
```

- **required**（未包 `optional` 的服务）：计入激活条件。没有站得住的提供者时插件停在 `pending`，有了之后重新激活。
- **optional**：不计入激活条件；选择层与业务层与 required 完全相同，只差在是否计入激活条件。
- **Core 基础服务**（`logger` / `config` / `lifecycle` / `provide` / `services`）：构造 `App` 时由根激活经 `provide` 独占登记（`provide` 自身直接登记一次），与第三方服务同一条路径；提供者按调用方身份交出给它的接口（`lifecycle`、`config`、`provide` 每次激活一份，`logger` 每条插件登记一份，`services` 各方共用），声明同样计入 required / optional。它们在加载插件前已经可用；不声明也不影响框架管理资源，只是 `apply` 拿不到对应接口。见 [内置服务的登记](service.md#内置服务的登记)。
- required 计入关闭的先后（访问与否无关）：提供者等 required 它的插件关完才开始关；optional 不参与。

`optional()` 的包装标记只有造出它的那一份 core 认得；描述符自有 `optional` 字段不算。

## Core 默认登记的服务

| 描述符 | 业务层（`caps.x.use`） | 作用 |
|---|---|---|
| `lifecycle` | `LifecycleCap` | `id`、`signal`、`onDispose` |
| `logger` | `Logger` | 这个插件的日志器：登记时派生，各次激活共用同一个。不要就地改它，要加作用域用 `child` |
| `config` | 只读对象 | 这次激活的插件配置视图。配置文档是宿主提供的另一项服务，见下方 `host-config` |
| `provide` | `Provide` | 唯一的服务发布入口 |
| `services` | `Services` | 动态查询与偏好。查到的不是声明依赖 |

五项的业务句柄在装配时就取好这次激活的门面：根是唯一的提供者、活得比插件长，本次激活拆卸之后门面照常可用（`logger` 照常记、`config` 照常可读）。

事件（`events`）、钩子（`hooks`）与贡献点（`contributions`）不是 Core 基础服务，由插件 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions` 提供，描述符从 `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions` 导入，见 [api-events](../api/api-events.md)、[api-hooks](../api/api-hooks.md)、[api-contributions](../api/api-contributions.md)。

宿主管理面另有一个服务，同样由根激活独占登记、通过 `uses` 声明：

| 描述符 | 服务名 | 说明 |
|---|---|---|
| `pluginsService` | `plugins` | 插件管理动作与状态 |

宿主还可以在根上提供自己的服务，core 不保证它们在场，插件宜以 `optional` 声明并在缺席时降级。Node 宿主 `@aalis/runtime` 的 `start` 提供六项：

| 描述符 | 服务名 | 契约包 | 说明 |
|---|---|---|---|
| `hostPaths` | `host-paths` | `@aalis/api-host-paths` | 数据目录、安装集与宿主自己用的各处的绝对路径，见 [api-host-paths](../api/api-host-paths.md) |
| `hostLogs` | `host-logs` | `@aalis/api-host-logs` | 读日志：最近的历史与此后的实时日志，订阅随激活撤回，见 [api-host-logs](../api/api-host-logs.md) |
| `hostConfig` | `host-config` | `@aalis/api-host-config` | 配置文档的读写与 `save()`，见 [运行态与配置文档](config.md) |
| `hostRestart` | `host-restart` | `@aalis/api-host-restart` | 请求宿主重启，可带回滚凭据；不能重启的宿主不提供，见 [api-host-restart](../api/api-host-restart.md) |
| `hostShutdown` | `host-shutdown` | `@aalis/api-host-shutdown` | 请求宿主走完停机后退出；不能由插件关掉的宿主不提供，见 [api-host-shutdown](../api/api-host-shutdown.md) |
| `pluginSource` | `plugin-source` | `@aalis/api-plugin-source` | 热扫描：`rescan()` 重新发现并登记新插件；`loaded(name)` 查以这个名字登记的插件是不是经插件来源加载的；`declaredProvides(name)` 读它的包清单声明要提供的服务 |

## provide

```typescript
import { definePlugin, defineService, provide } from '@aalis/core';

interface Greeter {
  hello(name: string): string;
}
const greeter = defineService<Greeter>('greeter');

export default definePlugin({
  name: '@scope/plugin-greeter',
  uses: { provide },
  apply({ provide }) {
    provide.use(greeter, { hello: name => `hi ${name}` }, { priority: 10, label: 'default' });
  },
});
```

实现按描述符的提供者类型约束，容器保存的就是这个对象；实现是 `null` / `undefined`、`priority` 不是有限数字时抛错。返回的退订同步撤回这一条登记，重复调用无副作用；未退订的登记在提供方激活关闭时整体撤回。选项：

- `priority` / `label`：解析序与展示
- `exclusive`：独占这个服务名；与已有登记冲突、或该条目存在期间添加其他提供者，都会抛错。Core 基础服务与第三方使用同一规则
- `entryId`：条目的逻辑身份（偏好、展示与 `list()` 条目的 `id` 认它），缺省为本激活 id。一个激活登记同一服务的多条时各给一个，`list()` 才分得清；托管自己不运行代码的包（如 WebUI 服务端替扫描到的前端包登记）时取被托管包的 id。格式由服务契约约定，core 不检查；清理仍归本激活

关闭的先后按登记归属算：一次激活登记了哪些服务，就等 required 这些服务的插件关完，同名的几家提供者都等。

## 选择层与业务层

`apply` 收到的每一项都是一个选择层 `ServiceSelection<B>`：由 core 定义、每个服务都一样，只管选哪一家；`B` 是业务层，由契约定义。required 与 optional 拿到的是同一接口。

```typescript
interface ServiceSelection<B> {
  list(): ProviderEntry<B>[];  // 全部提供者，每次调用重新枚举；本插件选中的那一条在前
  readonly use: B;             // 默认业务句柄：转发给本插件当前选中的那一家
  readonly present: boolean;   // 本插件此刻能否选到一家
  follow(attach: (handle: B) => void | (() => unknown)): () => void;
  watch(fn: () => void | Promise<void>): () => void; // 提供者或选择可能变了时调用 fn，回调里重读
}

interface ProviderEntry<B> {
  readonly id: string;         // 条目的逻辑身份（contextId）
  readonly label?: unknown;    // 展示值，core 原样转交
  readonly priority: number;
  readonly selected: boolean;  // 是否为本插件当前选中的那一家
  readonly basis?: 'plugin' | 'global' | 'rank'; // 选中依据，只在选中的那一条上有
  readonly use: B;             // 钉在这一条登记上的业务句柄，见下文
}
```

契约不给 `bind` 时，业务层就是按提供者形状转发的活句柄；给了 `bind` 时是 `bind` 的返回值（如 `tools` 的 `register`、`webuiServer` 的 `definePage`）。

挑选规则只有一条：**本插件偏好 > 全局偏好 > 优先级 > 位次**。偏好指向的那家不在就按下一级挑，回来后切回。位次是登记方的次序：宿主自己登记的最前，插件按实例 id 的码元序（逐个码元比较，不看语言环境），同一个插件登记的几条按登记先后；不看登记发生的时刻，插件重启不改变默认是哪一家。

业务句柄是活的转发句柄：

- `use` 每次访问成员都重新解析到本插件此刻选中的那一家，存进字段或闭包也会跟着换人；已经开始的一次调用在原来那一家上完成。
- 选不到提供者时，访问转发到提供者的成员同步抛 `ServiceUnavailableError`，与成员本身同步还是异步无关。错误类不导出，按 `err.name === 'ServiceUnavailableError'` 或 `err.code === 'service-unavailable'` 认（另带 `service`，钉住的那一家给 `provider`）；可选依赖先看 `present`，要「选不到就当没有」写 `caps.x.present ? caps.x.use : undefined`。required 依赖丢失到本插件被拿下之间也可能短暂选不到。契约 `bind` 定义的成员按契约行事：经 `registrar` 的登记方法（`tools.use.register`、`commands.use.command`、`webui.use.definePage`、`hostLogs.use.subscribe` 等）缺席时照收、上线后挂上（在钉住的句柄上登记的只挂在那一条登记上，同一个 id 重新登记了也不重挂：`list()` 条目的随那一条撤回一并撤掉，`follow` 交给 attach 的到这次挂载的清理落定时撤掉），写成 async 函数的（如 `hooks.use.run`）得到被拒的 Promise。
- `list()` 条目的 `use` 钉在那一条登记上：撤回之前访问转发给它，撤回之后访问抛错，同一个 id 换了新实例也不跟过去。按 id 取某一家，在用的时候现找：`caps.x.list().find(p => p.id === id)?.use`。
- 一段操作（先读后写、先查后删、算向量与记下模型标识）要落在同一家上，取选中那一条的句柄：`const v = caps.x.list().find(p => p.selected)?.use`，选不到时是 `undefined`；要选不到时照样抛不可用错误，写 `?? caps.x.use`。途中那一家撤回，后续访问抛错，不会落到另一家上。比较身份就比条目 id，如 `caps.trigger.list().find(p => p.selected)?.id === caps.lifecycle.use.id`。
- 要用提供者建立长期状态（SDK 句柄、订阅）走 `follow`。
- 只要知道这个服务的提供者或选择可能变了（提供者上线、下线、偏好切换）走 `watch(fn)`：不说明变了什么，回调里重读 `list()`、`present`。登记时不调；每次变化在下一个微任务里调一次，期间的多次变化合并成一次；已退订的、本激活已被定下要关的不调；抛错与拒绝只记在本激活名下。返回退订，随这次激活撤回。

### 句柄的边界

活句柄是一层代理，只转发属性读取与方法调用，以下几处与直接持有实例不同：

- 不给 `bind` 时 `typeof` 句柄是 `'function'`，提供者本身是函数时句柄可以直接调用。给了 `bind` 的句柄是 `bind` 的返回值：按 `Object.create(port.provider)` 加成员的写法，`typeof` 为 `'object'`。
- `then`、symbol 键（含 `Symbol.iterator` / `Symbol.asyncIterator`）与 `toJSON` 不转发：`await` 句柄得到句柄本身，句柄不能 `for…of` 或展开迭代，打印与 `JSON.stringify` 不触发解析。
- `in`、`Object.keys`、对象展开看不到提供者的成员（不给 `bind` 时什么成员都列不出，给了的只列出 `bind` 自己加的可枚举成员），`structuredClone` 句柄抛错；在句柄上写属性落不到提供者。
- 每次读方法得到一个新的包装函数（`h.m !== h.m`），调用时才再解析并以真实实例作 `this`，用 `#` 私有字段的提供者照常工作。包装函数不能 `new`：提供者成员里的类经句柄取出后无法构造，需要构造的由提供者给工厂方法。
- 返回 `this` 的方法交出的是真实实例，它不再跟着换人。
- 缺席时 `String(句柄)` 同样抛错（它要读 `toString`）。

自定义 `bind` 要在转发之上加或改几个成员时，写 `Object.assign(Object.create(port.provider), { ... })`：没覆盖的成员沿原型链落到活句柄上。不要用对象展开去拼——展开看不到提供者的成员。

## follow

跟随选中的提供者建立有状态资源，取代整插件重启式的依赖更新。选中的那一家换人不重启消费者。

```typescript
apply({ llm, lifecycle }) {
  const stop = llm.follow(handle => {
    const client = handle.connect();
    return () => client.close(); // 同步返回清理函数；清理本身可以是异步的
  });
  lifecycle.use.onDispose(stop);
}
```

- **attach 必须同步**返回 `void` 或清理函数，返回值不是函数就当没有清理。attach 抛错只记 warn，这一次没有清理可跑，跟随照旧，下次换人时再调。
- 选得到即以选中那一家的业务句柄调 attach；换人时先跑上次返回的清理，等它的 Promise **落定**（完成或被拒——被拒只记 warn，不代表资源已释放）之后才以新选中那一家的句柄调 attach。选不到时只清理。
- 交给 attach 的句柄钉在挂上的那一条登记上：那一家撤回、或同一个 id 换了新实例，它仍打到原来那一家，直到这次挂载的清理落定，之后访问抛错。
- 等待期间再换人只跟到最新的。关闭或退订之后不再挂载，哪怕旧清理后来才落定。
- 旧清理永不落定则新的永不挂上。
- 选中的那一条不变则不重挂。

`registrar`（注册型能力）与 `follow` 不同：换人时立即在新提供者重挂，旧异步撤回可后台进行，关闭会等它。不能声称所有新旧资源绝无重叠。见 [枢纽服务](../design/hub-services.md)。

## 动态查询（`services`）

```typescript
apply({ services }) {
  const online = services.use.get(llmDesc) !== undefined; // 查在不在；有描述符则带类型
  const entries = services.use.all(name);                 // 运行期字符串（URL、配置里的服务名）的全部提供者
  const rows = services.use.inspect('llm');               // 只读元数据，展示与对外输出用
}
```

插件的业务调用只经 `uses` 声明的选择层。`get` / `all` 只用来查某个服务在不在、列出运行期服务名的提供者，以及取身份键（如按宿主实例记录）；声明会成环或自依赖、只能动态查的，在调用处写明原因。展示与对外输出（管理面列表、HTTP 回包、日志）用 `inspect`，不用 `all()`：后者的条目带实例，直接序列化会把提供者连同内部状态（如密钥）一起带出去。

`get` / `all` 给的是原始实例，按全局口径解析（不看本插件偏好），不享有业务句柄的转发语义。查到的服务**不是声明依赖**：不计入激活条件，不自动重绑，不排关闭的先后，提供者关闭期间可能拿空。需要声明等待与跟随就写进 `uses`。动态查内置服务拿到的是提供者函数，不是门面：以调用方自己的身份调用才得到它自己的接口，认不出的身份即抛错。

`services.use.inspect(key, { for? })` 只读登记元数据（`contextId` / `seat` / `priority` / `label` / `exclusive` / `selected`，选中的那一条另带 `basis`；`seat` 是登记方，宿主的根是空串，插件是它的实例 id），不含实例：给 `for`（插件实例 id）即按那个插件的解析顺序排列，与它自己的 `list()` 同一条规则；不给即全局口径。

`prefer(key, contextId, { for })` / `unprefer` / `preferred` 管理偏好：给 `for`（插件实例 id）是那个插件的本插件偏好，不给是全局偏好。偏好只由用户经管理面写（WebUI、配置），普通插件不调。

## 生命周期

`lifecycle.use.id` 是这次激活的实例 id（多实例为 `name:suffix`）：日志、展示、路由用的逻辑名，不是资源身份。归属用不透明激活身份，不从 id / `entryId` 字符串前缀猜。

### `signal`

`lifecycle.use.signal` 是这次激活的取消信号（`AbortSignal`），用来中止 `apply` 里发起的长任务，也可在定时器、重连等回调里查 `signal.aborted` 判断本激活是否已开始关闭：

```typescript
async apply({ lifecycle }) {
  const res = await fetch(url, { signal: lifecycle.use.signal });
  // ...
}
```

两个 abort 时机：

- `apply` 尚未完成时被拿下（停机；`disable` / `unload` / `reload` 针对它，或随这样的动作连带到它；失去 required 服务；它所靠的提供者初始化失败）：被定下要关的那一刻 abort，在它自己 `apply` 的同步段里被定下的也一样。
- 其余情形：在本激活开始关的那一刻 abort，`onDispose` 回调执行时已断。被定下要关之后，它先等 required 它的插件关完，这段时间它的 `signal` 未断、它照常工作。

reason 是 name 为 `'AbortError'` 的 `DOMException`。abort 监听器同步执行，不得抛错：监听器的异常由宿主运行时按未捕获异常处理（Node 下 runtime 会因此退出进程）。

### `onDispose`

```typescript
lifecycle.use.onDispose(async () => {
  await conn.close();
}, 'db');

lifecycle.use.onDispose(async () => {
  await persistPendingWork(); // 停下在手的活、把数据交给 required 的下层并等它确认
}, 'flush');
```

- 执行时本激活对外的登记（发布的服务、登记到别的服务上的条目）已经撤回，不再有新的调用进来；它 required 的服务都还在（提供者等本激活关完才开始关，见下文），optional 的不保证在。停下在手的活、把数据交给 required 的下层并等待确认、释放自有资源，都放在这里。
- 按登记的逆序逐个等：上例中后登记的 `flush` 先执行，落定之后才执行 `db`。都可以返回 Promise。unload / disable / reload、依赖丢失、激活失败的回滚与停机都走到，会等待异步清理。
- `label` 仅进诊断日志，抛错时点名。

关闭一律异步。一次激活的关闭有三个时刻：

- **被定下要关**（管理动作点到它、它不再站得住、它初始化失败、停机）：同步设关闭标记，此后经它的 `provide`、`follow`、`registrar` 与 `watch` 的新登记被拒收（同一次激活只记一条 warn），`onDispose` 照常登记，状态显示 `deactivating`；初始化还没成功返回的，`signal` 这一刻 abort。这一刻不撤任何登记：已激活的照常工作，它发布的服务照常被选中。
- **开始关**：等 required 它所发布服务的、自己也被定下要关、还没关完的激活都关完之后；没有要等的，在定下之后的下一个微任务。这一刻在同一个同步段里 abort `signal`、撤回它发布的全部服务条目与它经 `registrar` 登记到别处的条目、驱动挂在它服务上的跟随者交接。之后依次：等它的 `apply` 落定 → 等跟随者交接落定 → 撤回链（`follow` 返回的清理）→ 清理链（`onDispose`）。
- **关完**：状态按去向显示，等它关完的提供者得以开始关，同一个 id 可以再起。

撤回与清理都不在发起关闭的调用方的栈上执行（`apply` 还没成功返回就被定下要关时的 abort 监听器除外）。不追踪动态查询拿到的原始实例。

关闭的先后只看 required：

1. 插件用别的插件的服务（声明为 required 的，按服务名，同名几家提供者都算）：提供者等 required 它的、也被定下要关的插件关完才开始关，含它被定下之后、开始关之前才被定下的。optional 不参与：optional 的提供者与使用方谁先谁后不定。没有依赖关系的插件之间没有先后，同时关。
2. 插件使用根激活登记的服务（基础服务、宿主服务，以及宿主经 `app.bind({ provide })` 发布的服务）：根等全部插件激活关完才开始关，插件清理时这些服务都还在。
3. 根激活使用插件的服务（宿主经 `app.bind` 取用）：不让插件等根。根的清理执行时插件都已关完，用不到插件的服务。

required 互相等（成环）的几个合成一组：一起等组外的使用方，同一个同步段里一起开始关，彼此不排先后，并告警；这几个清理时对方的服务已不在。只靠 optional 连成的环不算环。一个激活迟迟关不完，只拖住等它的提供者与宿主的根（required 这些提供者的登记要等提供者回来才再起），不拖住别的激活。单独 unload / disable / reload 提供者时，去掉它之后站不住的插件（站得住见 [core 语义契约](../design/core-contract.md) 的规则 5）与它一起被定下要关，上述先后同样成立；提供者因 required 依赖丢失被拿下、或发布服务之后初始化失败回滚时同此；这覆盖动作发起时处于 active 或仍在初始化的插件；之前已被别的动作定下要关、还没关完、required 它所发布服务的插件，提供者同样等它关完。提供者开始关的那一刻，挂在它所提供服务上的 `follow` 就地被驱动交接，旧清理落定之后提供者才清理：跟随方已被定下要关、还没开始关的也一样，这一条 `follow` 的清理因此可能早于跟随方自己开始关。这里保证的是框架的调用顺序与等待：插件若在清理中自行撤回服务或关闭连接，框架无法维持该实现可用；业务交接仍须返回可等待的 Promise，并处理失败。

关闭回调不能等待要等本激活关完才落定的事。例如宿主代码在登记到根激活上的 `onDispose` 中 `await app.stop()`（或返回这个 Promise）：停机要等这次清理完成，清理又在等停机完成，两者就会互等。别处的调用者仍可 `await app.stop()` 等实际关闭完成；重复调用拿到同一次停机，不会提前兑现。对本插件 required 的提供者（直接 required，或隔着别的插件）做管理动作同理：提供者等本插件关完才开始关，在 `onDispose` 里 await 它会互等。对别的插件的管理动作在这里等也可能互等，`onDispose` 里要发起管理动作就不要等它；跟随（`follow`）的清理里同样不要等对被跟随的提供者的管理动作，也不要等本激活的 `signal`：被跟随的提供者开始关时先等这次清理落定，那时本激活可能还没开始关、`signal` 还没断，它若正 required 着本激活发布的服务，两边互等。调用约束见 [插件管理](plugin.md) 的管理动作口径。

异步清理逐项等到落定，没有时限。清理要等的事（网络请求、子进程）让它理会本激活的 `signal`、尽快结束，清理等它做完；不要自己设时限、到时放手：放手之后那件事还在后台跑，而这次激活已经显示关完。一个插件的清理不返回，它一直显示 `deactivating`，等它的提供者、宿主的根与 `App.stop()` 都一直等着；Node 宿主给停机设的等待上限见 [Node 宿主](../architecture/runtime.md) 的 `stopTimeoutSeconds`。

旧实例关完之前同一 id 不启动新实例（见 [plugin.md](plugin.md#旧实例关完之前不启动新实例)）。`register()` 会一直等一个不返回的 `apply`，直到它被拿下（停用、卸载、重载、停机、失去 required 服务或它所靠的提供者初始化失败）。

## 宿主入口

宿主不拿插件那份绑定。`App` 提供：

- `app.plugin(definition, config?, instanceId?, options?)`：注册定义对象，配置与禁用标记由宿主传入；登记多个就连着调
- `app.bind(uses)`：按与插件同一套描述符为**根激活**装配各项选择层（如 `app.bind({ provide }).provide.use(...)`），登记归属根激活、随 App 停止撤回
- `app.plugins` / `app.logger`
- `app.stopping`：应用是否已开始停机。插件读不到它，插件关闭时用 `lifecycle` 的 `signal`、`onDispose`

插件拿的是自己激活的绑定，不复用 `app.bind` 的那一份。

## 内部职责

服务装配、资源管理与插件编排按职责组织，所有服务共用描述符、容器和绑定路径：

| 部分 | 职责 |
|---|---|
| `kernel/DisposableChain` | 逆序执行、逐项等待异步清理，链取走后才登记的异步清理交给使用方记着；不认识服务或插件 |
| `infrastructure/Resources` | 一次激活的资源记录与关闭过程：关闭标记，撤回、清理两条链，初始化等待，进行中工作的记录；撤回、清理两段结束前各等还没落定的工作 |
| `orchestration/Activation` | 内部身份、配置视图、资源记录、声明的依赖与关闭的进度；不提供原语操作门面 |
| `orchestration/ActivationHost` | 创建激活、经根激活登记内置服务、按 `uses` 装配能力；开始关时按归属一次同步切断本激活的原语登记 |
| `orchestration/ClosingOrder` | 激活之间的关闭先后：被定下要关的激活等 required 它所发布服务的、也被定下要关的激活关完才开始关；required 互相等的几个合成一组一起开始关 |
| `composition/core-services` | 内置五项的描述符与提供者：提供者按调用方身份交出这次激活的 `lifecycle` / `provide` 等接口 |
| `composition/descriptors`、`plugin-definition` | 服务与插件定义、类型推导，以及资源口契约 |
| `composition/binding` | 选择层与活句柄、资源口：观察选中的提供者变化，负责 `follow` 交接、`registrar` 登记与逐条撤回 |

插件只使用 `apply` 收到的能力，宿主通过 `app.bind` 装配根激活的能力。上表中的内部类不属于公开 API，包的 `exports` 也不开放它们所在的深路径。
