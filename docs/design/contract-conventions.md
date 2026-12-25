# 契约约定

契约包（`@aalis/api-*` 与第三方的契约包）导出服务描述符，定义服务的业务层。本文是写契约时遵守的约定。core 0.20 先写下约定，现有契约里与它不一致的地方另批收敛；新写的契约照本文写。

两层的形状与句柄的行为见 [插件定义与能力](../core/context.md#选择层与业务层)，描述符与资源口见 [服务](../core/service.md#描述符)，登记型能力的范本见 [枢纽服务](./hub-services.md)，本文不重复这些规则。

## 服务名

- 服务身份就是描述符的 `name`。第三方契约的服务名带包名前缀，如 `@your-scope/api-weather` 的服务取名 `@your-scope/api-weather/forecast`；不带前缀的短名留给第一方 `@aalis/api-*`。撞名的后果见 [契约包](./api-packages.md#注册自己的服务与钩子)。
- 一个服务名只对应一份描述符，由一个契约包导出。别的包要用这个服务就导入这份描述符，不另造同名的。

## 只用标准代码

- 契约包只用 ES 标准库与各种 JS 运行时都有的 Web 标准全局（`URL`、`AbortSignal`、`ReadableStream` 等）。Node 专有的一样不用，只写在类型里也不行，如 `Buffer`、`NodeJS.Platform`、`import type { Readable } from 'node:stream'`。契约是各方都绕不开的约定：网页界面在浏览器里引它，提供者也可以由别的语言实现、由一个插件接进来，约定里带着 Node 的东西，它们就得仿一份。
- 导出的函数写明返回类型。交回 `setTimeout` 的结果而不写类型时，编译器写进声明文件的是 `NodeJS.Timeout`。
- `schema-*` 与名字不带 `node` 的 `util-*` 照同一条。要用 Node 的工具包叫 `util-node-*`，契约包、`schema-*` 与别的工具包都不依赖它。
- 仓内的包由 `test/architecture/api-layer.test.ts` 守，还没换掉的 Node 用法登记在那里，只减不增。

## 业务层

- 选择层（`list()` / `use` / `present` / `follow` / `watch`）由 core 定义，每个服务都一样，契约改不了。契约不在业务层上另写挑选哪一家的逻辑：要某一家或全部提供者都用 `list()`。
- 业务层是契约的接口，插件经活句柄调用（`caps.x.use`、`list()` 条目的 `use`）。不给 `bind` 时业务层就是提供者接口；给 `bind` 时只包装业务方法或加登记方法：`Bound*` 接口 `extends` 提供者接口，实现写 `Object.assign(Object.create(port.provider), { ... })`。
- 提供者接口不依赖句柄截下的那些行为：业务成员不叫 `then`、不用 symbol 键，不要求调用方迭代、展开或序列化句柄本身。句柄的全部边界见 [句柄的边界](../core/context.md#句柄的边界)。
- 按领域键（模型、平台）区分的提供者，条目 id 就是领域键，调用方在 `list()` 上按 `id` 取或筛（如 `resolveLLMModel(caps.llm, { provider, model })`）。契约提供的筛选辅助函数收 `Pick<ServiceSelection<P>, 'list'>`，返回 `ProviderEntry`。

## 登记方法

- 往服务里登记条目（工具、指令、页面、钩子、诊断检查、订阅）的方法放在业务层上，经资源口的 `registrar` 实现：登记归调用方这次激活，提供者换人时整体重挂，开始关时与原语在同一个同步段里撤回，从被定下要关起新登记被拒收。不让插件拿提供者接口上的原始登记方法自己管撤回。
- 登记方法返回退订。同键怎么处理由契约选键决定（按名唯一、每次独立、按激活分层），写进契约文档；对同一个键，`registrar` 只有一条规则：以后一次为准（先后怎么算见 [内核契约](kernel-contract.md) 的规则 1），被取代的那条随之撤回。
- 提供者接口上的登记方法收登记方的 `port.id`，只用于展示与记录；撤回靠 `registrar` 交回的退订，不靠 id。

## 在场

- 调用方用选择层的 `present` 判断此刻有没有提供者。契约不在业务层上另设表示「提供者在不在」的成员；业务上的可用性（例如沙箱在这台机器上能不能隔离）是另一回事，照常作为业务成员。
- 选不到提供者时，访问业务句柄上转发到提供者的成员同步抛 `ServiceUnavailableError`（按 `err.name` 认），与成员本身是同步还是异步无关。`bind` 定义的成员按契约行事，缺席时的行为写进契约文档：经 `registrar` 的登记方法照收、上线后挂上，写成 async 函数的得到被拒的 Promise。契约文档写可选依赖的用法时，写明先看 `present`。

## 同步与异步

- 做 I/O 或可能等待的成员返回 Promise。
- 只读提供者内存状态、在热路径上每次都要读的成员可以同步（例如每条消息都要读的工具定义）。同步与否要在契约里一次定好：改成异步会落到每一个调用点。
- 转发到提供者的成员缺席时的错误是同步抛出的：`caps.x.use.m().catch(...)` 接不住它。`bind` 里写成 async 函数的成员缺席时得到被拒的 Promise。

尚未约定、留到收敛批再定的：`AbortSignal` 放在参数的哪里、流式结果的形状。

## 错误与代号

出了问题要分开说给两种读者：程序认代号，人看句子。内核、core、runtime 与契约包都照下面写：

- 代号是固定的英文短词，如 `not-found`，不编数字。数字只用在外面的协议要求的地方：HTTP 状态码、会话协议错误帧的数值码。
- 抛出的错误，程序需要分辨的，在错误上挂固定的短词，认的时候看它，不用 `instanceof`：进程里装了两份这个包时，两份的类互不认得（抛它的函数与这个类取自同一份包的除外，如包内自己抛、自己接）。单独一种的，短词是错误的 `name`；同一处会抛好几种的，各种的短词在 `code` 上，如内核抛的、网页请求的；文件与进程的错误也是，用系统的写法，如 `ENOENT`。定义它的包可以另导出判断函数，如 `isTransient(err)`。
- 状态、返回值与网页消息里需要分辨的，用一组写死的短词，类型是封闭的联合；每个词的含义写在这个包的文档里。
- 给人看的是句子：界面按读者的语言显示，日志写原文，写法见 [报错](../guide/i18n.md#报错)。只有内核例外：它抛的错与往外报的信号都只有代号和数据，句子由 core 写，见 [内核的代号](../core/kernel-codes.md)。
- 程序不拿我们自己写的句子来分辨情况。

下面是内核往外报的信号，与说明「为什么失败、被拒或不合格」的各组代号。业务上的状态（会话、审批、后台任务等走到哪一步）不在这里，写在各契约的文档里。

| 代号 | 在哪个包 | 用在 | 含义见 |
|---|---|---|---|
| `KernelSignal` | `@aalis/kernel` | 内核往外报的信号的 `code` | [内核的代号](../core/kernel-codes.md#信号) |
| `KernelFailure` | `@aalis/kernel` | 内核抛的错误上的 `code`；取消信号的原因是标准的 `AbortError`，不挂它 | [内核的代号](../core/kernel-codes.md#抛错) |
| `SchemaIssueCode` | `@aalis/schema-config` | `validateConfig` 每条问题的 `code` | [包 README](../../packages/schema-config/README.md#parseconfig-的处置) |
| `CatalogIssue`、`TextIssue` | `@aalis/schema-i18n` | 字典登记的冲突、字典自查的问题 | [schema-i18n](../api/schema-i18n.md) |
| `ErrorCode`、`RPC_ERROR_CODES` | `@aalis/api-session-protocol` | 会话协议错误帧的 `error.data.code` 与 `error.code` | [api-session-protocol](../api/api-session-protocol.md) |
| `FrameErrorCode` | `@aalis/api-webui` | 插件前端的请求失败时 `error.code` | [api-webui](../api/api-webui.md) |
| `ApprovalRefusal` | `@aalis/api-approval` | 审批应答被拒的 `refusal` | [api-approval](../api/api-approval.md) |
| `ReachDecision` 的 `rule`、`ReachAskReason` | `@aalis/api-reach` | 触及判定为拒的规则、要问的原因 | [api-reach](../api/api-reach.md) |
| `UnmetRoot` 的 `kind` | `@aalis/api-doctor` | 插件缺的依赖追到的根 | [doctor](../services/doctor.md#缺与在等的共享判据-unmetdependencies) |

程序要分辨的错误（取消与超时用标准的 `DOMException`，`name` 是 `AbortError`、`TimeoutError`，不列在这里）：

| 错误的 `name` | 怎么认 | 什么时候抛 | 见 |
|---|---|---|---|
| `ServiceUnavailableError` | `err.name` | 访问业务句柄时选不到提供者 | [内核的代号](../core/kernel-codes.md#抛错) |
| `ConfigSaveRefusedError` | `isConfigSaveRefused`（`@aalis/core`） | 配置文件有还没生效的外部修改，拒绝覆盖它 | [host-config](../core/host-config.md) |
| `ConfigError` | `err.name`；由 `missingConfigError`、`configError` 造（`@aalis/schema-config`） | 配置缺了或不对，插件无法激活 | [包 README](../../packages/schema-config/README.md#parseconfig-的处置) |
| `SessionSettingsError` | `isSessionSettingsError`（`@aalis/api-session-settings`） | 写会话设置被拒，或要用的会话设置、宿主配置不在 | [api-session-settings](../api/api-session-settings.md) |
| `TransientError` | `isTransient`（`@aalis/api-llm`） | 模型服务商一时不可用，可以原样重发 | [api-llm](../api/api-llm.md) |
| `HostArgsError` | `err.name` | 启动参数有误，或数据目录不能初始化（`@aalis/runtime` 的 `parseHostArgs`、`resolveDataDir`、`initDataDir`） | [runtime](../architecture/runtime.md) |
| 不定，`code` 是 `ENOENT` | `isStorageNotFound`（`@aalis/api-storage`）；没有 `code` 的才看消息 | 存储操作的目标不存在 | [api-storage](../api/api-storage.md) |
| 不定，`code` 是 `ENOTDIR`、`ENOTEMPTY` | `err.code` | `rmdir` 的目标不是目录、不是空的 | [api-storage](../api/api-storage.md) |

## 本插件偏好

- 用户可以给任何插件的任何服务设本插件偏好（见 [服务偏好](../core/config.md#服务偏好)），契约不需要也无法声明禁止。
- 下面两类服务不宜按插件分开选，契约文档写明「只设全局偏好」：
  - 「谁生效」由当前选中者决定的服务，如 `trigger`；
  - 多个插件共用同一份数据的服务，如 `memory`、`storage`、`vectorstore`、`embedding`。
- 插件一定要某一家提供某个服务时，core 不提供强制机制：在插件文档里写明，由用户设本插件偏好。插件自己的某次调用要固定某一家，取 `list()` 里那一家的条目；需要的是那一家独有的能力，就把它做成单独的契约。
- 既提供又 required 同一个服务、实现里转调别的一家的插件：挑选规则不排除它自己的登记，它的登记排在最前时 `use` 取到的是它自己。转调时在 `list()` 上按 `id` 取那一家，那一家不在时取不到；靠本插件偏好指向那一家的，那一家不在而还有第三家时按下一级挑，仍可能取到它自己。

## 业务调用的入口

- 插件的业务调用只经 `uses` 声明的选择层：声明了才有激活条件、关闭的先后与跟随。
- `services.use.get` / `all` 只用来查某个服务在不在、列出运行期服务名（URL、配置里的名字）的提供者，以及取身份键；声明会成环或自依赖、只能动态查的，在调用处写明原因。展示与对外输出用 `services.use.inspect`。见 [动态查询](../core/context.md#动态查询-services)。
