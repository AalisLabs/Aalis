# 内核的代号

内核不写给人看的句子。它往外说的每件事是一个英文代号加数据，写成什么句子、记成什么级别由上一层定：经 `@aalis/core` 用内核时，由 core 写成日志的句子与界面上的说明（界面上的按读者的语言）。

一件事走哪条出路，看调用方要的结果给不给得出来：

- **信号**：内核自己能接着往下走的（吞掉一个清理抛的错、拒掉一次多余的登记、说一声插件激活了），交给宿主给的出口 `KernelOptions.report`，每条是一个对象 `{ code, instance, ...数据 }`。
- **抛错**：调用方要的结果给不出来的（服务没有提供者、定义写错了），抛给调用方，错误上挂着 `code` 与数据。

同一件事只走一条：抛出去的内核不另报。装配或 `apply` 抛出来的错误使这次激活失败，内核随即报 `activation-failed`，`error` 就是那个错误。两种不算失败：内核接到这个错误时，这次激活已经定下要关的，报 `activation-aborted`；是这次激活的 required `use` 句柄抛的 `service-unavailable` 的，插件回到等待，报 `activation-waiting`。

类型是包根的 `KernelSignal` 与 `KernelFailure`：按 `code` 收窄之后，只有这个代号带的数据。

## 信号

`instance` 是说的是谁：插件实例的事是它的实例 id；宿主根的，与不针对某一个实例的，是空串。`error` 是内核吞掉的原值，抛出来是什么就是什么，不一定是 Error。最后一列是 core 记日志用的级别，内核不带级别。

### 内核起停

| 代号 | 数据 | 什么时候 | 日志级别 |
|---|---|---|---|
| `kernel-stopping` | | 开始停机，在跑的激活已经定下要关 | info |
| `kernel-stopped` | | 全部激活关完 | info |

### 登记与管理动作

| 代号 | 数据 | 什么时候 | 日志级别 |
|---|---|---|---|
| `plugin-registered` | `disabled` 是不是以停用态登记 | 登记被受理 | info |
| `plugin-register-invalid` | `error` | 插件定义校验不过，或读登记选项时抛错；登记被拒 | error |
| `instance-occupied` | | 实例 id 已被占用；登记被拒 | warn |
| `plugin-enabled` | | 启用被受理，且改了目标或清掉了记着的失败 | info |
| `plugin-disabled` | | 停用被受理，且改了目标 | info |
| `plugin-unloaded` | | 卸载被受理，不等它关完；已经在卸载、又来一次的不再报 | info |
| `plugin-reload-invalid` | `error` | `reload` 的新定义校验不过，或读它时抛错；在跑的那一次不动 | warn |
| `action-refused` | `action` 是哪个动作（`register`、`unload`、`enable`、`disable`、`reload`）；`reason` 是 `absent`（没有这个实例）、`stopping`（已经开始停机）或 `unloading`（正在卸载） | 管理动作在前置检查处被拒 | debug |

### 一次激活的经过

写着关完之后怎样的，说的是其间没有别的管理动作时。

| 代号 | 数据 | 什么时候 | 日志级别 |
|---|---|---|---|
| `plugin-activated` | | `apply` 成功返回，这时还没被定下要关 | info |
| `activation-failed` | `error` | 初始化失败；关完之后插件显示 `error` | error |
| `activation-waiting` | `service` 缺的服务 | 初始化途中用到的 required 服务不可用：装配或 `apply` 抛出来的，是这次激活的 required `use` 句柄抛的 `service-unavailable`；关完之后回到等待 | debug |
| `activation-superseded` | | 这次激活已经定下要关：定下时还在装配的不再调 `apply`，`apply` 已经在跑的等它成功返回 | debug |
| `activation-aborted` | `error` | 内核接到装配或 `apply` 抛出来的错误时，这次激活已经定下要关；不记失败 | debug |
| `dependency-lost` | `service` 缺的服务 | 没在关的提供者撤回了服务、没有别家可用：靠它的插件，与靠这些插件的服务的，一起定下要关，各报一条，关完之后回到等待；`apply` 还没返回的也算。由管理动作或初始化失败带着一起关的不报 | info |
| `required-cycle` | `instances` 互相等的几个 | 定下要关时，几个插件的 required 依赖互相等；它们并成一组，等组外必需它们的服务、也定下要关的都关完，再一起开始关 | warn |

### 服务与登记

| 代号 | 数据 | 什么时候 | 日志级别 |
|---|---|---|---|
| `service-registered` | `service`；`entryId` 条目 id，与实例 id（宿主根的是 `root`）相同时是 `undefined` | 经 `provide` 发布了一个服务 | debug |
| `registration-refused` | `kind` 是 `provide`、`follow`、`watch` 或 `registrar`；`service`；`key` 只有 `registrar` 的有 | 已经定下要关的激活又来登记；一次激活只报头一条 | warn |
| `registration-failed` | `service`、`key`、`error` | 有了提供者或换了一家之后，经 `registrar` 登记的一项在这一家上没登记成；没有被退订或替换的留着，下次换人再试 | warn |
| `follow-failed` | `service`、`error` | `follow` 的挂载抛错；下次换人再挂 | warn |
| `watch-failed` | `service`、`error` | `watch` 的回调抛错或拒绝 | warn |

### 清理与撤回

| 代号 | 数据 | 什么时候 | 日志级别 |
|---|---|---|---|
| `cleanup-failed` | `label` 登记时给的标签；`index` 在清理链里的序号；`error` | 一项清理抛错或拒绝；余下的照常清理 | warn |
| `cleanup-late` | `label` | 清理链已经取走之后才登记的清理；当场执行 | warn |
| `withdraw-threw` | `error`；`service`，撤回 `follow` 的清理与经 `registrar` 登记的一项时给；`key`，只有经 `registrar` 登记的给；`label`，迟到登记的清理登记时给的标签 | 撤回抛错 | warn |
| `withdraw-rejected` | `error`；`service`、`key`、`label` 同上 | 撤回交回的 Promise 被拒 | warn |

## 抛错

错误上挂着 `code` 与下面的数据。经 `@aalis/core` 用内核时，core 装载的那一刻就把句子配好：`message` 是原文，`text` 是文字对象，界面按读者的语言显示（见 [报错](../guide/i18n.md#报错)），`status` 是 500，HTTP 出口不会把它当成请求方写错了。直接用 `@aalis/kernel` 的，`message` 就是代号；要自己写句子，在装载时调一次 `setFailureWords`。

### 服务

| 代号 | 数据 | 什么时候 |
|---|---|---|
| `service-unavailable` | `service`；`consumer` 是谁在用（宿主的根是 `root`）；`provider` 钉住的那一家，没有钉住时是 `undefined` | 访问业务句柄时选不到提供者，或句柄钉住的那一条已经失效：`list()` 给的，那条登记撤回之后；`follow` 给的，这次挂载的清理做完之后。错误的 `name` 是 `ServiceUnavailableError` |
| `exclusive-conflict` | `service` | 已有同名条目时独占发布，或独占发布期间又来一家 |
| `provide-invalid-descriptor` | | `provide` 的第一个参数没有服务名：`name` 不是字符串，或是空的、只有空白 |
| `provide-empty-implementation` | `service` | `provide` 的实现是 `null` 或 `undefined` |
| `provide-invalid-priority` | `service`；`priority` 收到的值 | `provide` 的 `priority` 不是有限数 |
| `service-name-empty` | | `defineService` 的名字是空的或只有空白 |
| `builtin-unknown-identity` | `service` | 动态查到内置服务的提供者，交给它的身份不属于任何在册的激活 |

### 插件定义

`definePlugin` 抛。登记与换定义时再核一遍，那时不抛，作 `plugin-register-invalid`、`plugin-reload-invalid` 的 `error` 报出。

| 代号 | 数据 | 什么时候 |
|---|---|---|
| `plugin-uses-not-plain` | `plugin` 定义的 `name` | `uses` 不是纯对象 |
| `plugin-uses-reserved-key` | `plugin`、`key` | `uses` 有名为 `__proto__` 的键 |
| `plugin-uses-invalid-descriptor` | `plugin`、`key` | `uses` 的这一项不是服务描述符，或是另一份内核造的（见 [装了两份内核](../guide/third-party-plugin.md#two-cores)） |
| `plugin-apply-not-function` | `plugin` | `apply` 不是函数 |

### 取消信号的原因

| 代号 | 数据 | 什么时候 |
|---|---|---|
| `activation-closing` | `instance` 同信号的 `instance` | `lifecycle.use.signal` 断开：这次激活开始关；还在初始化的，定下要关的那一刻。不是抛出来的，是信号的 `reason`：标准的 `AbortError`（`DOMException`），认它看 `name`，它的 `code` 是标准里的数值 |
