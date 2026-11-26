# PluginManager — 插件管理

管理插件的注册、激活、停用和热更新。

**源码**: `packages/core/src/orchestration/plugin.ts`、`packages/core/src/types/plugin.ts`

## 插件定义

插件是 `definePlugin` 的产物（`PluginDefinition`），由宿主的加载器以 default 导出接入（入口判定 `pluginDefinitionOf` 在 `@aalis/api-plugin-source`）。形状与能力见 [插件定义与能力](context.md)。

注册表里的一条实例（管理面经 `plugins.getPlugin` 读到的形状）是 `PluginEntry`：

```typescript
interface PluginEntry {
  definition: PluginDefinition;
  instanceId: string;          // 单实例时与 definition.name 相同，多实例时为 `name:suffix`
  config: Record<string, unknown>;
  state: PluginState;
  error?: string;              // 激活失败的说明，由 failure 现算：错误消息后接 cause 链摘要
  failure?: unknown;           // 激活失败时抛出的原值（core 自己的失败带 code，见下文）
}
```

公开条目不含内部激活记录与依赖表；依赖信息只在 `getStatus()` 条目的 `uses` 里（包含 Core 基础服务）。`getStatus()` 条目同样带 `error` 与 `failure`。

`failure` 可能不可序列化、可能含敏感数据，`enable`、`disable`、`bounce` 清掉之前一直留在内存里：展示方只取其中挂的文字对象与 `code`，不整体序列化或下发。core 自己的失败是挂 `code` 与数据属性的普通 Error，取值见包根类型 `CoreFailureCode`：

| code | 情形 | 数据 |
|---|---|---|
| `exclusive-conflict` | 服务为独占登记期间又登记同名提供者 | `service` |
| `service-unavailable` | 业务句柄选不到提供者（`ServiceUnavailableError`） | `service`；指名或钉住的那一家另给 `provider` |

插件显示名 `displayName` 是展示值（字符串或文字对象，类型 `unknown`）：core 不读、不校验，原样转交给展示方。

`parseInstanceId(instanceId)`：`@scope/plugin-name:suffix` 或 `plugin-name:suffix` → `{ moduleName, suffix }`；无 suffix 时 `suffix` 为 `undefined`。模块名是 npm 包名、不含 `:`，因此以第一个 `:` 切开，带不带 scope 同一规则；后缀里可以再出现 `/` 或 `:`。

## 插件状态

| 状态 | 说明 |
|---|---|
| `pending` | 目标是启用，此刻没有激活在跑。常见的是在等 required 依赖，或上一次激活还没关完（`bounce`、依赖下线被拿下） |
| `activating` | 正在激活（调用 `apply`） |
| `active` | 已激活，正常运行 |
| `disabled` | 手动禁用 |
| `disposed` | 已定下卸载（关完就离开注册表），或停机时由停机计划关闭；终态，不再变 |
| `error` | 激活失败（带 `error` 信息：错误消息后接 cause 链各层的首行，以 ` ← ` 相连，至多 5 层；`AggregateError` 层之后接至多 3 条子错误的首行，以 `; ` 相连；上一层首行与本层首行相同，或以冒号接本层首行结尾时，省略本层；非 Error 的值只取首行、至多 200 字符。之后的评估不会自动重试，需 `enable` / `bounce`） |

## 生命周期流程

```
register(definition, config?, instanceId?, { disabled? })
  │
  ├─ 校验 definition / instanceId（失败 → false）
  ├─ 创建 PluginEntry（状态 = pending；以 { disabled: true } 登记则为 disabled），配置拷贝后原样挂上
  ├─ 从 uses 抽出 required / optional
  └─ 请求一次评估
        required 服务都有没在关的提供者 → 激活（activatePlugin：建激活、装配能力并调用 apply）
        否则保持 pending，等待服务变更
```

连着登记多个时，它们各自起（见下文「评估」）；required 的服务还没有人发布的留在 `pending`，有人发布之后再起，与登记的先后无关。

### 激活没有时限

core 不给 `apply` 设时限。一个 `apply` 不返回时，条目停在 `activating`，只有 required 它还没发布的服务的插件等着，别的插件照常起；等它的 `register` / `enable` / `bounce` / `updateConfig` 一直等着。

`apply` 尚未完成时被拿下（停机；`disable` / `unload` / `bounce` 针对它，或随这样的动作连带到它；失去 required 服务；它所靠的提供者初始化失败），它的 `lifecycle.use.signal` 在关闭计划排定后立即 abort，等它的 `register` / `enable` / `bounce` / `updateConfig` 随之返回；关闭在它的收尾段等 `apply` 落定，之后才执行收尾与清理。被拿下之后 `apply` 才落定的，不会改写条目（落定时先看这次激活是否已开始关闭），它在关闭开始之后的 `provide.use` 与经 `registrar` 的登记按已关闭的激活拒收，`onDispose` 照常登记、随清理段执行。

### 旧实例关完之前不启动新实例

拆卸等这次激活在关闭完成之前交给 core 的工作（`apply`、`onDrain` / `onDispose` 返回的 Promise，`follow` / `registrar` / `track` 撤回的返回值）全部落定才返回，期间条目已是目标态（如 `bounce` 为 `pending`、`disable` 为 `disabled`、依赖下线被拆的回到 `pending`、激活失败的为 `error`）。旧实例关完之前，同一 id 不启动新实例（同一批里的激活各自关完，它的 id 就可以再起，不等同批的别人）：`bounce`、`updateConfig`、`enable` 与依赖恢复都等它，卸载中的 id 也登记不上（条目在拆卸返回之后才从注册表摘掉）。

若本次激活 required 依赖的 `use` 句柄在 `apply` 中抛出的服务不可用错误原样传出，条目回到 `pending`，本次资源回滚完之后才按依赖重新激活。这类自动重试不计次数：依赖每回来一次就再装一次。几个插件的行为互相矛盾（一方装好就让另一方撤掉它必需的服务，它被拆后那个服务又回来）时会一直重试下去，其间不让出事件循环的会占住进程，core 不判断也不拦。optional 依赖、`of(id)`、`list()` 条目与 `follow` 交出的句柄的错误，其他激活传来的错误、包装后的新异常与普通业务错误仍进入 `error`；不按错误文本或“此刻恰好缺服务”猜测原因。

## 评估：谁该拿下、谁该起

登记、管理动作、服务变更、一次初始化落定、一次激活关完，凡是可能改变「谁该活着」的，都只请求一次评估。评估不在请求方的调用栈上做，期间的请求并进同一次；它只看注册表与容器那一刻的样子，别的计划正关着的提供者不算在。停机不经它，由停机计划拆卸。

每次评估：

1. 把站不住的插件成批拿下、回到 `pending`（站得住的定义见 [core 语义契约](../design/core-contract.md) 的 required 依赖缺失一条）。它们之间的次序由关停编排按实际绑定决定：下游先收尾，收尾时上游仍在；无依赖关系时后注册的先关。
2. 逐条看其余登记：目标是启用（`pending`）、上一次激活已经关完、每个 required 服务都有一家没在关的提供者的，起一次激活，不等它。没有激活次序，互不相干的同时初始化；optional 不在条件里。
3. 通知 `watch` 的订阅：这时条件成立的登记都已在初始化中。

拆卸与初始化都不在评估里等，各自进行，落定时各自再请求一次评估。先拿下、后起：看每一条登记之前，站不住的都已当场进了关闭计划，看到一条登记的那一刻没在关的提供者都站得住，条件成立的登记这时它 required 的每个服务都有一家站得住的提供者。条件成立到开始初始化之间隔着一次评估，没赶上、条件又不成立的不起。

服务从发布（`provide.use`）起就算有人提供，发布它的插件还在初始化也算：靠它的插件随即可以起，没准备好的服务就先不发布。提供者发布之后初始化失败的，靠它已发布的服务站着的插件并入同一批、回到 `pending`，它们先关完，它才回滚。

`disabled` / `disposed` / `error` 是显式态，评估不动它们。optional 依赖的上下线不改变谁该活着：业务句柄每次访问都重新解析到当前选中的那一家，有状态的接线经 `follow` 跟随提供者换人，不靠重启插件。

`App.stop()` 只停一次（每次调用拿到的都是完整停机的同一个 Promise）：先进入停机态（把还没被拿下的插件激活的状态写成 `disposed`，与根激活排进停机计划，还在初始化的当场 abort；之后不再起新的激活），随即执行这张计划的 drain / close；停机之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的激活不改状态，计划等它们关完。停机态下的管理动作见下文「管理动作口径」。清理回调不能 await 或返回 `stop()` 的 Promise，以免等待自身。

停机的那张计划里，无依赖关系时后注册的先关。每个激活 drain 后 close；边规则见 [插件定义与能力](context.md)。单插件 `unload` / `disable` / `bounce` 与整机停机同一套交接保证：去掉它之后站不住的插件并入同一批，先收尾、先关，提供者之后；无依赖关系时动作的主体最先关，其余后注册的先关，与停机相同。仍站得住的插件不在批里，提供者撤回登记之后它的调用打到剩下的那一家。同批的其余插件当场转回 `pending`，各自关完就可以再起，`bounce` 时等提供者重新发布服务之后各自再起。这项保证覆盖动作发起时处于 `active` 或仍在初始化的插件；仍在初始化的被 abort，关闭等它的 `apply` 落定，落定之前不会重新激活。只剩正关着的提供者时，仍在 `pending` 的插件不会开始激活（见上文评估第 2 步：正关着的提供者不算）；另有别家时照常起，正关着的那一家撤回登记之前，调用可能仍打到它。并发的管理动作、停机之间谁等谁见 [插件定义与能力](context.md)。

## 管理动作口径

六个管理动作（`register` / `unload` / `enable` / `disable` / `bounce` / `updateConfig`）一律返回 `Promise<boolean>`：

**false** = 主体不在注册表，或本次动作被状态 / 政策规则挡下，例如重名、未声明 `reusable` 的多实例、多实例 id 不是 `name:后缀`、`disposed` 单向终态、`disabled` 态的 bounce，以及**定义或实例 id 校验失败**（含空白、危险键 `__proto__` / `constructor` / `prototype`、宿主根的 id `root`）。从进入停机态起，新发起的六个动作都立即返回 false，不改状态或配置。

**true** = 正常运行中其余已受理的请求，含主体已在目标态的幂等情形。正常运行中，对已在途卸载再次 `unload` 会 join 首次卸载，返回时该实例已拆卸并离开注册表；进入停机后不再 join 或新增拆卸。

每个 false 分支都已记一笔日志：注册被拒、该插件或实例因此不会运行的记 error（读登记选项时抛错；定义或实例 id 校验失败，含定义里有另一份 `@aalis/core` 造的对象；未声明 `reusable` 的多实例；多实例 id 不是 `name:后缀`；配置无效）；重名这类只是重复请求被忽略的与其余政策挡下的记 warn；主体不存在、`disposed` 终态与停机中 debug。停机完整完成信号是 `app.stop()`。

管理动作只改运行态（实例配置、禁用态），不写配置文档。要跨重启保留，调用方在动作成功后经 host-config 写文档并 `save()`，见 [运行态与配置文档](config.md)。

每个动作只等自己这一件：`register` / `enable` 等这条登记这一次激活的结局定下（激活成功；初始化失败、已开始回滚，不等回滚关完；或 `apply` 还没返回就被拿下），条件没成立的（required 服务还没有没在关的提供者，或上一次激活还没关完）不等、留在 `pending`；`unload` / `disable` 等它关完；`bounce` / `updateConfig` 等它关完，再与 `register` 一样等它这一次激活。别的插件的初始化不等；一个管理动作的拆卸进行期间，别的登记照常起。

`watch(fn)` 在插件状态可能变了时调用 `fn`，含义是「请重读 `getStatus()`」，至少调一次：一条登记被接受、一个管理动作改了登记的状态、服务变更、一次初始化落定、一次激活关完之后都通知；停机开始之后不通知。回调里再做这些事（重启或改配置一个没停用的插件、其余改了登记状态的管理动作、发布或撤回服务条目）会再通知一次，每次通知都做就停不下来。通知到的时候，那一刻条件成立的登记都已在初始化中：要等「都起来了」，就订阅它、读到没有 `activating` 的条目。上一次激活还在关的登记那一刻条件没成立、显示 `pending`，它关完之后自己再起。规则同选择层的 `watch`：登记时不调；通知后的下一个微任务调，期间的多次合并成一次；已退订的、订阅方已开始关闭的不调；抛错与拒绝只记在订阅方名下。返回退订，随订阅方的激活撤回；宿主经 `app.plugins.watch` 登记的算在根激活名下。

插件的 `apply` 与关闭回调（`onDrain` / `onDispose`）不能等待针对自身或自身用到的任何提供者（required、optional 或经 `follow` 跟随）的 `bounce` / `updateConfig` / `disable` / `unload`：这些动作的拆卸可能要等本插件的这些回调返回，回调又在等动作完成。例如在 `apply` 中 `await` 对 required 服务唯一提供者的 `bounce`：这个动作要把本插件并入同一批拆掉，拆卸要等 `apply` 返回；在 `onDrain` 里 `await` 卸载 optional 提供者也一样，那份计划要等本插件关完。动作的对象与本插件无关时，在本插件关闭期间等它也可能互等：对象本身、或用到它的插件，与本插件在同一批关闭里且排在本插件之后，那份计划要等它们关完，而它们又排在本插件之后。一批里有谁、谁排在后面，回调里看不出来，所以关闭回调（`onDrain` / `onDispose`）里要发起管理动作就不要等它；`apply` 里等它要与本激活的 `signal` 赛跑（它何时断见 [插件定义与能力](context.md) 的 `signal`）。这几种情形两边一直互等。`apply` 里也不能等待对自身的 `enable`：它等的正是这一次 `apply` 落定。

### `register(definition, config?, instanceId?, options?)`

注册并尝试激活。`config` 原样生效（core 不合并默认值、不读配置文档）；`options.disabled` 为 `true` 时以禁用态登记、不激活。手写的定义对象（没经 `definePlugin`）在这里补上同一道校验。读 `options` 时抛错、缺 / 空 / 非法 `name`、`apply` 不是函数、`uses` 不是纯对象或里面有不是 `defineService` / `optional()` 造出来的对象（手写的同形对象也算）、非法 `instanceId`（空、危险键），以及定义里有另一份 `@aalis/core` 造的描述符或 `optional` 包装，各记一笔 error 并返回 false。不传 `config` 即 `{}`；配置无效（不是纯对象：`null`、数组、原始值、类实例；或无法拷贝：环状引用、读取抛错的 getter 或 Proxy）时同样记 error 并返回 false，不登记。停机中立即返回 false，不登记。

定义在登记时取定：core 用到的字段（`name`、`displayName`、`reusable`、`uses`、`apply`）当场各读一次，之后的激活与状态都读这一份；登记后再改定义对象不生效，要换定义先卸载再重新登记。读选项、读字段、拷配置与派生子日志器都在判停机与查重之前完成，其中的 getter、Proxy 或宿主日志器的 `child` 重入登记同一 id 时，重入的那次先登记，外层这次按重名被拒。

### `unload(instanceId)`

正常运行中拆掉激活并从注册表移除；撞上在途卸载时 join 它，返回时该实例已离开注册表。并发的头一个 unload 完成后同 id 可能已重新注册，后到的只删自己那一条，不会按名字删掉新条目。停机中立即返回 false，不改条目，也不加入额外拆卸；等待完整停机用 `app.stop()`。

### `enable(instanceId)` / `disable(instanceId)`

正常运行中启用 / 禁用。`error` 态可经 `enable` 转 `pending` 重试。`disable` 清掉上一次激活失败留下的 `error`。停机中两个动作都立即返回 false，`enable` 不会把禁用或错误条目转回 `pending`。

### `bounce(instanceId)`

增量重载：按现有配置拆掉当前激活 → 转 `pending` → 关完之后重新激活，等这一次激活的结局定下。换配置走 `updateConfig`。

- 去掉本插件之后站不住的插件随之重启（先收尾、先关，本插件重新发布服务之后各自再起）；仍站得住的不重启，空档里的调用打到剩下的那一家。有状态的接线经 `follow` 在换人时交接。
- 不换代码：跑的仍是注册时的那份定义。要换代码走 `unload` + `register`。
- `disposed`、停机进行中拒绝 bounce。
- `disabled` 态拒绝（warn，返回 false）。
- `error` 态会被重置为 pending 重试。

### `updateConfig(instanceId, config)`

换上新的运行配置，再按 `bounce` 重启。入参拷贝后再挂到 entry，插件经内置 `config` 就地改嵌套不会改到调用方的对象；配置无效（规则同 `register`）时返回 false，保留旧配置。正常运行中 `disabled` 态只换上新配置、保持禁用，返回 true，启用时按新配置激活。停机中返回 false，不更换配置。新配置在前置检查之前拷好（同 `register`）：拷贝时执行的 getter 或 Proxy 陷阱里发起的动作，前置检查按动作之后的状态判定；新配置无效时不再做前置检查。
