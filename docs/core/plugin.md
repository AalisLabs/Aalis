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

`failure` 可能不可序列化、可能含敏感数据，`enable`、`disable`、`reload` 清掉之前一直留在内存里：展示方只取其中挂的文字对象与 `code`，不整体序列化或下发。core 自己的失败是挂 `code` 与数据属性的普通 Error，取值见包根类型 `CoreFailureCode`：

| code | 情形 | 数据 |
|---|---|---|
| `exclusive-conflict` | 服务为独占登记期间又登记同名提供者 | `service` |
| `service-unavailable` | 业务句柄选不到提供者（`ServiceUnavailableError`） | `service`；指名或钉住的那一家另给 `provider` |

插件显示名 `displayName` 是展示值（字符串或文字对象，类型 `unknown`）：core 不读、不校验，原样转交给展示方。

`parseInstanceId(instanceId)`：`@scope/plugin-name:suffix` 或 `plugin-name:suffix` → `{ moduleName, suffix }`；无 suffix 时 `suffix` 为 `undefined`。模块名是 npm 包名、不含 `:`，因此以第一个 `:` 切开，带不带 scope 同一规则；后缀里可以再出现 `/` 或 `:`。

## 插件状态

| 状态 | 说明 |
|---|---|
| `pending` | 目标是启用，此刻没有激活在跑。常见的是在等 required 依赖，或关完之后等着再起（`reload`、依赖下线被拿下） |
| `activating` | 正在激活（调用 `apply`） |
| `active` | 已激活，正常运行 |
| `deactivating` | 正在关：从被定下要关到关完都显示它，关完才按去向显示（`pending`、`disabled`、`error`、`disposed`，卸载的离开注册表）。`getStatus()` 条目的 `waitingFor` 给出它还在等的别的激活的 id（插件的实例 id，宿主的根是 `root`），空数组就是在等它自己这一边：初始化返回、它登记在别处的条目撤回完、清理返回 |
| `disabled` | 手动禁用 |
| `disposed` | 停机时被关掉，关完之后显示；终态，不再变 |
| `error` | 激活失败（带 `error` 信息：错误消息后接 cause 链各层的首行，以 ` ← ` 相连，至多 5 层；`AggregateError` 层之后接至多 3 条子错误的首行，以 `; ` 相连；上一层首行与本层首行相同，或以冒号接本层首行结尾时，省略本层；非 Error 的值只取首行、至多 200 字符。之后的评估不会自动重试，需 `enable` / `reload`） |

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

core 不给 `apply` 设时限。一个 `apply` 不返回时，条目停在 `activating`，只有 required 它还没发布的服务的插件等着，别的插件照常起；等它的 `register` / `enable` / `reload` 一直等着。[Node 宿主](../architecture/runtime.md) 在它满 30 秒时记一条 warn 点出它，停在 `deactivating` 满 30 秒的同样记一条。

`apply` 尚未完成时被拿下（停机；`disable` / `unload` / `reload` 针对它，或随这样的动作连带到它；失去 required 服务；它所靠的提供者初始化失败），它的 `lifecycle.use.signal` 在被定下要关的那一刻 abort，等它的 `register` / `enable` / `reload` 随之返回；它开始关时已发布的登记当场撤回，清理等 `apply` 落定之后才执行。被拿下之后 `apply` 才落定的，不会改写条目（落定时先看这次激活是否已被定下要关），它被定下要关之后的 `provide.use` 与经 `registrar` 的登记被拒收（同一次激活只记一条 warn），`onDispose` 照常登记、随清理段执行。

### 旧实例关完之前不启动新实例

一次激活等它在关完之前交给 core 的工作（`apply`、`onDispose` 返回的 Promise，`follow` / `registrar` / `track` 撤回的返回值）全部落定才算关完。从被定下要关到关完，条目显示 `deactivating`，关完才按去向显示（如 `reload` 与依赖下线被拿下的为 `pending`、`disable` 为 `disabled`、激活失败的为 `error`、停机关掉的为 `disposed`，卸载的离开注册表）。旧实例关完之前，同一 id 不启动新实例（一起被定下要关的激活各自关完，它的 id 就可以再起，不等别人）：`reload`、`enable` 与依赖恢复都等它，卸载中的 id 也登记不上（条目关完之后才从注册表摘掉）。

若本次激活 required 依赖的 `use` 句柄在 `apply` 中抛出的服务不可用错误原样传出，条目回到 `pending`，本次资源回滚完之后才按依赖重新激活。这类自动重试不计次数：依赖每回来一次就再装一次。几个插件的行为互相矛盾（一方装好就让另一方撤掉它必需的服务，它被拆后那个服务又回来）时会一直重试下去，其间不让出事件循环的会占住进程，core 不判断也不拦。optional 依赖、`of(id)`、`list()` 条目与 `follow` 交出的句柄的错误，其他激活传来的错误、包装后的新异常与普通业务错误仍进入 `error`；不按错误文本或“此刻恰好缺服务”猜测原因。

## 评估：谁该拿下、谁该起

登记、管理动作、服务变更、一次初始化落定、一次激活关完，凡是可能改变「谁该活着」的，都只请求一次评估。评估不在请求方的调用栈上做，期间的请求并进同一次；它只看注册表与容器那一刻的样子，已被定下要关的提供者不算在。停机不经它：`App.stop()` 把在跑的插件一起定下要关。

每次评估：

1. 把站不住的插件成批定下要关，关完回到 `pending`（站得住的定义见 [core 语义契约](../design/core-contract.md) 的 required 依赖缺失一条）。关闭的先后见本节末尾。
2. 逐条看其余登记：目标是启用（`pending`）、上一次激活已经关完、每个 required 服务都有一家没在关的提供者的，起一次激活，不等它。没有激活次序，互不相干的同时初始化；optional 不在条件里。
3. 通知 `watch` 的订阅：这时条件成立的登记都已在初始化中。

关闭与初始化都不在评估里等，各自进行，落定时各自再请求一次评估。先拿下、后起：看每一条登记之前，站不住的都已当场被定下要关，看到一条登记的那一刻没在关的提供者都站得住，条件成立的登记这时它 required 的每个服务都有一家站得住的提供者。条件成立到开始初始化之间隔着一次评估，没赶上、条件又不成立的不起。

服务从发布（`provide.use`）起就算有人提供，发布它的插件还在初始化也算：靠它的插件随即可以起，没准备好的服务就先不发布。提供者发布之后初始化失败的，靠它已发布的服务站着的插件与它一起被定下要关、关完回到 `pending`，它们先关完，它才回滚。

`disabled` / `disposed` / `error` 是显式态，评估不动它们。optional 依赖的上下线不改变谁该活着：业务句柄每次访问都重新解析到当前选中的那一家，有状态的接线经 `follow` 跟随提供者换人，不靠重启插件。

`App.stop()` 只停一次（每次调用拿到的都是完整停机的同一个 Promise）：先进入停机态，把还没被拿下的插件激活与根激活一起定下要关（还在初始化的当场 abort；之后不再起新的激活），这些插件关完显示 `disposed`；停机之前已被管理动作、依赖丢失或初始化失败拿下、还没关完的激活不改去向，根同样等它们关完。停机态下的管理动作见下文「管理动作口径」。清理回调不能 await 或返回 `stop()` 的 Promise，以免等待自身。关闭没有时限，见 [App](app.md)。

关闭的先后只看 required，规则在 [插件定义与能力](context.md) 的「关闭的先后只看 required」一段。单插件 `unload` / `disable` / `reload` 与整机停机同一套：去掉它之后站不住的插件与它一起被定下要关，先关完，提供者之后。仍站得住的插件不在其中，提供者撤回登记之后它的调用打到剩下的那一家。一起被定下的其余插件关完回到 `pending`，`reload` 时等提供者重新发布服务之后各自再起。只剩正关着的提供者时，仍在 `pending` 的插件不会开始激活（见上文评估第 2 步：正关着的提供者不算）；另有别家时照常起，正关着的那一家撤回登记之前，调用可能仍打到它。并发的管理动作、停机之间谁等谁见 [插件定义与能力](context.md)。

## 管理动作口径

五个管理动作（`register` / `unload` / `enable` / `disable` / `reload`）一律返回 `Promise<boolean>`：

**false** = 主体不在注册表，或本次动作被状态 / 政策规则挡下，例如重名、未声明 `reusable` 的多实例、多实例 id 不是 `name:后缀`、卸载在途、`reload` 的新定义或新配置无效，以及**定义或实例 id 校验失败**（含空白、危险键 `__proto__` / `constructor` / `prototype`、宿主根的 id `root`）。从进入停机态起，新发起的五个动作都立即返回 false，不改状态或配置。

**true** = 正常运行中其余已受理的请求，含主体已在目标态的幂等情形。正常运行中，对已在途卸载再次 `unload` 会 join 首次卸载，返回时该实例已拆卸并离开注册表；进入停机后不再 join 或新增拆卸。

每个 false 分支都已记一笔日志：注册被拒、该插件或实例因此不会运行的记 error（读登记选项时抛错；定义或实例 id 校验失败，含定义里有另一份 `@aalis/core` 造的对象；未声明 `reusable` 的多实例；多实例 id 不是 `name:后缀`；配置无效）；重名这类只是重复请求被忽略的、`reload` 的新定义或新配置无效的，与其余政策挡下的记 warn；主体不存在、卸载在途与停机中 debug。停机完整完成信号是 `app.stop()`。

管理动作只改运行态（实例配置、禁用态），不写配置文档。要跨重启保留，调用方在动作成功后经 host-config 写文档并 `save()`，见 [运行态与配置文档](config.md)。

每个动作只等自己这一件：`register` / `enable` 等这条登记这一次激活的结局定下（激活成功；初始化失败、已开始回滚，不等回滚关完；或 `apply` 还没返回就被拿下），条件没成立的不等（required 服务还没有没在关的提供者时留在 `pending`，上一次激活还没关完时仍显示 `deactivating`）；`unload` / `disable` 等它关完；`reload` 等它关完，再与 `register` 一样等它这一次激活。别的插件的初始化不等；一个管理动作拿下的激活还在关的期间，别的登记照常起。

`watch(fn)` 在插件状态可能变了时调用 `fn`，含义是「请重读 `getStatus()`」，至少调一次：一条登记被接受、一个管理动作改了登记的状态、服务变更、一次初始化落定、一次激活关完之后都通知；停机开始之后不通知。回调里再做这些事（重载一个没停用的插件、其余改了登记状态的管理动作、发布或撤回服务条目）会再通知一次，每次通知都做就停不下来。通知到的时候，那一刻条件成立的登记都已在初始化中：要等「都起来了」，就订阅它、读到没有 `activating` 的条目。上一次激活还在关的登记那一刻条件没成立、显示 `deactivating`，它关完之后自己再起；连这些也要等的，等到连 `deactivating` 的条目也没有，一个关不完的插件会让它一直等。规则同选择层的 `watch`：登记时不调；通知后的下一个微任务调，期间的多次合并成一次；已退订的、订阅方已被定下要关的不调；抛错与拒绝只记在订阅方名下。返回退订，随订阅方的激活撤回；宿主经 `app.plugins.watch` 登记的算在根激活名下。

本激活关完要等的回调（`apply`、`onDispose`、跟随的清理、`track` 登记的清理）不能等待要等本激活关完才做得完的 `reload` / `disable` / `unload`：对象是自身，或是本插件 required 的提供者（直接 required，或隔着别的插件）。提供者等 required 它的插件关完才开始关，而本激活关完要等这些回调返回，两边一直互等。例如在 `apply` 中 `await` 对 required 服务唯一提供者的 `reload`：这个动作要先关掉本插件，关闭要等 `apply` 落定。对别的插件的管理动作在 `onDispose` 里等也可能互等，所以 `onDispose` 里要发起管理动作就不要等它；`apply` 里等它要与本激活的 `signal` 赛跑（它何时断见 [插件定义与能力](context.md) 的 `signal`）。跟随（`follow`）的清理里同样不要等对被跟随的提供者的管理动作：它要等这个清理落定。`apply` 里也不能等待对自身的 `enable`：它等的正是这一次 `apply` 落定。

### `register(definition, config?, instanceId?, options?)`

注册并尝试激活。`config` 原样生效（core 不合并默认值、不读配置文档）；`options.disabled` 为 `true` 时以禁用态登记、不激活。手写的定义对象（没经 `definePlugin`）在这里补上同一道校验。读 `options` 时抛错、缺 / 空 / 非法 `name`、`apply` 不是函数、`uses` 不是纯对象或里面有不是 `defineService` / `optional()` 造出来的对象（手写的同形对象也算）、非法 `instanceId`（空、危险键），以及定义里有另一份 `@aalis/core` 造的描述符或 `optional` 包装，各记一笔 error 并返回 false。不传 `config` 即 `{}`；配置无效（不是纯对象：`null`、数组、原始值、类实例；或无法拷贝：环状引用、读取抛错的 getter 或 Proxy）时同样记 error 并返回 false，不登记。停机中立即返回 false，不登记。

定义在登记时取定：core 用到的字段（`name`、`displayName`、`reusable`、`uses`、`apply`）当场各读一次，之后的激活与状态都读这一份；登记后再改定义对象不生效，要换定义走 `reload(instanceId, { definition })`。读选项、读字段、拷配置与派生子日志器都在判停机与查重之前完成，其中的 getter、Proxy 或宿主日志器的 `child` 重入登记同一 id 时，重入的那次先登记，外层这次按重名被拒。

### `unload(instanceId)`

正常运行中拆掉激活并从注册表移除；撞上在途卸载时 join 它，返回时该实例已离开注册表。停机中立即返回 false，不改条目，也不加入额外拆卸；等待完整停机用 `app.stop()`。

### `enable(instanceId)` / `disable(instanceId)`

正常运行中启用 / 禁用。`error` 态可经 `enable` 转 `pending` 重试。`disable` 清掉上一次激活失败留下的 `error`。停机中两个动作都立即返回 false，`enable` 不会把禁用或错误条目转回 `pending`。

### `reload(instanceId, change?)`

重启、换配置、换定义是同一个动作：把当前这次激活关掉 → 关完回到 `pending` → 按登记上的定义与配置再起一次，等这一次激活的结局定下。`change` 都不给就是原样重启；给 `config` 换上新的运行配置；给 `definition` 换上新定义（换代码）。

- 新定义过与 `register` 相同的校验，名字须与这条登记的相同，多实例的登记还须声明 `reusable`；新配置的规则同 `register`，拷贝后再挂到 entry，插件经内置 `config` 就地改嵌套不会改到调用方的对象。有一样不过就什么都不动：记一条 warn，返回 false，在跑的那一次照常跑。读 `change` 与新定义的字段、拷新配置都在前置检查之前完成（同 `register`）：其中执行的 getter 或 Proxy 陷阱里发起的动作，前置检查按动作之后的状态判定；新定义或新配置无效时不再做前置检查。
- 校验过了当场换到登记上：在跑的这一次带着它起来时的定义与配置关（关闭的先后看它自己的依赖声明），之后谁站得住按新定义算。
- 去掉本插件之后站不住的插件随之重启，仍站得住的不重启（先后见上文「关闭的先后只看 required」一段）。有状态的接线经 `follow` 在换人时交接。
- `disabled` 态只换不起：换上新的定义或配置、保持禁用，返回 true，启用时按新的起。
- `error` 态清掉失败再试一次。
- 卸载在途、已进入停机态时返回 false，不换定义或配置。
