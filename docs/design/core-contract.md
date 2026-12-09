# core 语义契约（1.0 承诺书）

本文是 `@aalis/core`（下文也叫内核）对插件生态的**行为承诺**。1.0 起，下列规则与约定在任何 1.x 版本中不变；
未列入承诺的一切（内部实现、算法、数据结构、日志文案）随时可换。负责检查的测试：
`test/core/purity.test.ts`（词汇禁令 + 公开面快照）、`test/core/architecture.test.ts`（内部分层、宿主全局白名单）；
`pnpm run coverage:core`（只跑 `test/core`、只统计 `packages/core/src`，行、语句、函数、分支四项阈值均为 100%，
preflight 执行；core 源码禁用 v8 / c8 / istanbul 的 ignore 注释，由 architecture 测试守）。

## 一、名词与规则

从上到下读：名词、规则、接口上的约定（第二节）、推论（第三节）。推论由规则与约定推得出，不是另外的承诺。
规则里说「记一条日志」的地方，承诺的只是留下一条记录。
「谁该活着」「关闭」「管理动作与停机」「看得见的状态」四组的主体另有一份照规则写的参照模型（`test/helpers/reference-model.ts`，它不管的情形列在文件头），
`test/core/reference-model.test.ts` 拿它与真内核跑同一批穷举与随机的场景，逐个比对状态与先后。

### 名词

- **插件登记**：交给内核的一个插件实例，带定义、实例 id、配置，外加一个目标：启用或停用。同一个实例 id 至多一条。
- **激活**：一条插件登记的一次运行，从内核为它拷配置、装配、调 `apply` 起，到关完为止，这段时间它活着。每次激活的身份各不相同，同一个 id 的前后两次也不同。
- **根激活**：宿主自己的那一次。App 建好就有。宿主经 `app.bind` 取到的能力归它。
- **条目**：某次激活发布的一个服务实现，带服务名、条目 id、优先级。发布它的那一方是它的提供者。
- **声明**：插件定义的 `uses` 里写的它用哪些服务，分必需（required）与可选（optional）。
- **在场**：一个条目从发布起，到发布它的那次激活开始关、或提供者自己把它撤回为止。
- **定下要关**（也说拿下）：内核决定关掉一次激活的那一刻（管理动作点到它、它的初始化失败、它不再站得住、停机）。
- **开始关**：内核把一次激活对外的登记全部撤回的那一刻。
- **关完**：见规则 3。
- **等待**：插件登记的状态 `pending`，见规则 17。
- **站得住**：见规则 5。

### 规则

归属与清理

1. **归属。** 插件经这次激活的能力（`provide`、`onDispose`、`follow`、`registrar`、`watch`）做的每一项登记都归这次激活。发布服务只有 `provide.use` 一个入口。经 `registrar` 登记到别的服务上的各项，同一张归属表（一次 `registrar()` 调用交回的）里同一个键以后一次为准（含在前一次登记的回调里重入的）：被取代的那一项随之撤回，它的旧退订不再起作用。
2. **取消信号与拒收。** `lifecycle.use.signal` 是这次激活的取消信号，断开时的 reason 是 `AbortError` 的 `DOMException`。`apply` 还没成功返回就被定下要关的，在定下的那一刻断开，在它自己 `apply` 的同步段里被定下的也一样；其余的在开始关的那一刻断开，从被定下到开始关之间信号未断、它照常工作。从被定下要关起，经它的 `provide`、`follow`、`registrar`、`watch` 的新登记被拒收、不抛（同一次激活只记一条日志；`provide` 校验第一个参数（见第二节「描述符」）、读选项时出的错照常抛）；`onDispose` 照收。
3. **关完。** 一次激活关完，是指归它的登记全部撤回，它交给内核的工作、挂在它条目上的跟随的交接（规则 12）全部落定。交给内核的工作是：`apply`、`onDispose` 返回的 Promise，`follow` 的清理与 `registrar` 的撤回的返回值。内核不计时，没落定就一直等。
4. **隔离。** `follow` 的挂载抛错，`onDispose`、`follow` 的清理、`registrar` 的撤回、`watch` 的回调抛错或拒绝：记一条日志，别的回调照常执行，内核照常做完这次交接与关闭，别的激活不受影响。初始化失败见规则 7。

谁该活着

5. **站得住。** 一次激活站得住，当且仅当它必需的每个服务都有一个在场的条目，并且发布那个条目的激活自己也站得住。根激活恒站得住。只靠自己发布的条目、或只靠互相提供撑着的不算。被定下要关的激活不算。
6. **激活条件。** 一条插件登记起一次激活，当且仅当：目标是启用，没有记着失败，同一个 id 没有活着的激活，没有在停机，并且它现在起来就站得住。条件成立的各自起、同时初始化，互不等待。条件成立到开始初始化之间可以隔一小段，没赶上、条件又不成立了的不起。
7. **失败。** 还没被定下要关的激活初始化失败（拷配置、装配或 `apply` 抛错或拒绝）的，被定下要关，它的插件登记记下失败；已被定下要关之后才失败的不记，去向照定下它的那一处。记着失败的不会自己再起，直到有人对它做管理动作。例外：这次激活必需依赖的 `use` 句柄抛出的不可用错误原样传了出来，这时不记失败，关完之后回到等待，不计次数。只认这一种：可选依赖、`list()` 条目与 `follow` 交出的句柄抛的，自己另造或包过的错误，别的激活留下的错误，都照失败算。
8. **站不住的拿下。** 活着、还没被定下要关的激活不再站得住时被定下要关，它的插件登记回到等待，条件再成立时再起。因为别的激活被定下要关而站不住的，与那次激活在同一刻被定下，不论那次激活为什么被定下；因为提供者不经关闭、自己撤回了条目而站不住的，在撤回之后隔一小段被定下。仍然站得住的不动：它用的那一家换了人，它不重启。

用哪一家

9. **挑选。** 同一个服务名可以有多个条目，按「本插件偏好 > 全局偏好 > 优先级 > 位次」排，排第一的是选中的。偏好指向的那家不在场就按下一级挑，回来后切回。位次只看是谁登记的，不看登记发生的时刻：根在前，插件按实例 id 的码元序（逐个码元比较，不看语言环境），同一插件的几条按登记先后。独占的发布在已有同名条目时抛错（`code` 为 `exclusive-conflict`）；独占的条目在场时，同名的发布同样抛错。
10. **句柄。** `use` 指向本插件此刻选中的条目；`list()` 每次调用重新枚举在场的全部条目、选中的那一条在前，每个条目的 `use` 钉在那一个条目上，不跟到同一个 id 的新条目。这两种句柄不等待服务上线：转发的成员每次访问时才解析，指向的条目不在场时，这样的访问同步抛不可用错误（`name` 为 `ServiceUnavailableError`，错误类不导出）。描述符的 `bind` 自己定义的成员、`follow` 交出的句柄见第二节。
11. **通知与跟随。** 选中的条目可能变了时（发布、撤回、关闭、偏好切换），选择层的 `watch` 回调在下一个微任务里被调一次，期间的多次合并成一次，含义是「请重读」；已退订的、订阅方已被定下要关的不调。`follow(attach)`：选中的那一条不变则不动；换人时先跑上次返回的清理，等它落定之后才以新选中那一家的句柄再挂；选不到与关闭时清理。经 `registrar` 登记的各项落在句柄指向的那个条目上：指向换了，当场在新的那一个上重新登记，不等旧的撤回落定。

关闭

12. **一次激活自己的关闭次序。** 开始关的那一刻，撤回它对外的全部登记（发布的条目、经 `registrar` 登记到别的服务上的各项），挂在它条目上的跟随（别的激活的 `follow`，以及别的激活经 `registrar` 登记在这些条目上的各项）当场被驱动交接 → 等它的 `apply` 落定、等这些交接落定 → 撤回链（它自己的 `follow` 的清理），到这里为止各项撤回的异步部分（含 `registrar` 的）都等到落定 → 清理链（`onDispose`，按登记的逆序逐个等）。交接不经 `watch` 的通知；一个跟随的清理没落定，不耽误别的跟随被驱动。已被定下要关、还没开始关的跟随方同样被驱动：只清掉挂在这个提供者上的那一条、不再挂新的，它其余的跟随仍在它自己关的时候清理。
13. **激活之间的先后。** 一次激活开始关之前，必需它所发布的服务、并且自己也被定下要关的别的激活都已经关完，含它被定下之后、开始关之前才被定下的。按服务名算，同名的几家都排在使用方之后。只看必需依赖，可选依赖与没有依赖关系的不排先后。没有要等的，在定下之后的下一个微任务开始关。必需依赖互相等的几个合成一组：一起等组外的使用方，一起开始关，彼此不排先后，并记一条日志。
14. **根最后关。** 根激活在全部插件激活关完之后才开始关。根经 `app.bind` 用插件的服务，不让插件等根。

管理动作与停机

15. **管理动作。** `register`、`unload`、`enable`、`disable`、`reload`。每个动作当场改掉目标并把要拿下的激活定下要关。`reload(id, { config?, definition? })` 是重启、换配置、换定义的同一个动作：都不给就是原样重启，三种都把记着的失败清掉再试；新定义过与 `register` 相同的校验，名字须与这条插件登记的相同（多实例的还须声明 `reusable`），新配置须为纯对象，有一样不过就什么都不动；过了当场换到这条插件登记上，活着的这一次到关完为止照它起来时的算；停用着的只换不起。每个动作只等自己这一件：`register`、`enable` 等这一次激活的结局定下（成功；初始化失败，不等回滚关完；或 `apply` 还没返回就被拿下），条件没成立的不等；`unload`、`disable` 等它关完，卸载的随即离开注册表；`reload` 等它关完，再与 `register` 一样等新的这一次；对正在卸载的插件登记再调 `unload`，等那一次做完。受理与否在调用当场判定：被拒（主体不在、被状态挡下或入参校验不过）时当场返回 false，不是 Promise；其余受理，返回一个 Promise，等完上面各自那一件之后兑现 true。
16. **停机。** `App.stop()` 只做一次，每次调用拿到同一个 Promise；`App.stopping` 从这一刻起为 true。从它开始：新发起的管理动作一律当场返回 false，什么都不改；还活着、还没被定下要关的激活与根激活一起被定下要关，这些激活的插件登记从此算被停机关掉。全部激活关完时它落定。App 只有这一轮：要再跑一轮就新建 App。

看得见的状态

17. **状态。** 每条插件登记的状态由目标、记着的失败与它的激活现算：有激活时，被定下要关的是 `deactivating`（到关完为止），`apply` 还没成功返回的是 `activating`，返回了的是 `active`；没有激活时，被停机关掉的是 `disposed`，目标是停用的是 `disabled`，记着失败的是 `error`，其余是 `pending`（即等待）。`deactivating` 的另给出它还在等的别的激活（`waitingFor`），这一项为空就是在等它自己的 `apply`、撤回或清理。
18. **状态订阅。** 插件登记的状态可能变了时，`plugins.watch` 的回调随后被调一次，含义是「请重读」；期间的多次合并成一次，已退订的、订阅方已被定下要关的不调。回调被调的那一刻，激活条件成立的插件登记都已起了激活。

## 二、接口上的约定

这些是各个接口自己的形状，不是生命周期规则。

- **声明与装配**：插件在 `definePlugin({ uses })` 里声明描述符，`apply` 拿到按这次激活装配的各项选择层，没有默认注入。`uses` 说明插件依赖什么，激活条件与关闭的先后据此安排；它不是授权边界：插件是同进程的可信代码，经 `services` 能动态查到任何服务。访问控制按会话与主体做（见 [安全模型](../concepts/security-model.md)），不在插件之间。
- **基础服务**：内核的原语只有服务一种。内核默认登记的五项基础服务（`lifecycle`、`logger`、`config`、`provide`、`services`）与别的服务走同一套容器、描述符与必需、可选规则，由根激活独占登记；它们按调用方的身份认出是哪次激活：`lifecycle`、`config`、`provide` 交出只属于那次激活的一份，`logger` 交出那条插件登记的日志器（登记时派生，各次激活共用同一个；根拿到的是 `app.logger`），`services` 各方共用一份。
- **句柄转发什么**：业务句柄（`use` 与 `list()` 条目的 `use`）是描述符 `bind` 的返回值，`bind` 定义的成员按它的契约行事。描述符不给 `bind` 时它是转发句柄：只转发属性读取与调用；`then`、symbol 键、`toJSON` 不转发，在句柄上写属性落不到服务实现上（其余边界见 [句柄的边界](../core/context.md#句柄的边界)）。已经开始的一次调用在原来那一家上完成。
- **`follow` 交出的句柄**：钉在挂上的那一个条目上，直到这次挂载的清理落定：这期间那个条目撤回了，句柄也照常转发，清理里还能经句柄把东西交还给原来那一家；清理落定之后的访问抛不可用错误。
- **退订**：`provide.use` 交回的退订函数同步、幂等，只撤回自己那一条。
- **动态查询**：`services.get` 返回登记进容器的对象本身，`services.all` 列出每一条（`instance` 是它）；它们不增加声明、不计入激活条件、不跟随、不参与关闭的先后。动态查到的内置服务是一个函数：以调用方自己的身份调用得到它自己的那一份，认不出的身份抛错。`services.inspect` 只给条目的元数据，不给实例：每条带是否选中 `selected` 与登记方的位次 `seat`，选中的那一条另带依据 `basis`，`label` 是登记方给的值、原样转交。
- **口径**：选择层（`use`、`list()`、`present`、`follow()`）按本插件的口径；`services.get`、`all`、`names` 与不给 `for` 的 `inspect` 按全局口径（不看本插件偏好）；`inspect(key, { for })` 按那个插件的口径。排序是同一套规则（规则 9）。
- **偏好**：只经 `services.prefer` / `unprefer` 写，给 `{ for }` 是那个插件的本插件偏好，不给是全局偏好。
- **发布的选项**：`entryId` 给条目指定逻辑身份（偏好与 `list()` 条目的 `id` 认它）；`exclusive` 是独占；`priority` 是优先级。
- **资源口**：`identity` 是这次激活的身份，提供者据它认出调用方、把登记归到这次激活；`seat` 是这次激活的登记位次（根是空串，插件是它的实例 id）。
- **描述符**：`defineService` 与 `optional()` 造出即冻结。插件定义的 `uses` 只收它们造出来的对象：手写的同形对象、展开出来的副本、另一份内核副本造的，在定义校验处（`definePlugin` 与登记）都不收。`provide.use` 的第一个参数没有服务名时抛错。
- **管理面**：`getStatus` / `getPlugin` 交出的是那一刻的浅快照：`getPlugin` 的 `config` 是当前配置的一份拷贝，`definition` 是这条插件登记的定义对象（登记时交的，`reload` 换过就是换上的那一个；字段在交来时已取定）。`register` 与 `reload` 的配置入参被拷贝。

**事件、钩子与贡献点不是内核原语**：它们是普通服务，契约在 `@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions`，默认提供者是 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions`（非独占）。登记经描述符的 `registrar`，归属与撤回遵守规则 1、3、12；各自的行为约定随契约包，见 [api-events](../api/api-events.md)、[api-hooks](../api/api-hooks.md)、[api-contributions](../api/api-contributions.md)。

## 三、推论

这些结果常被问到，所以写出来。括号里是它由哪几条推出。

- 未 await 的管理动作返回时，目标可能还没下线。（12、13：撤回与清理不在发起方的栈上执行）
- `onDispose` 执行时，这次激活对外的登记已经撤回，经句柄不再有新的调用进来；它必需的服务都还在，可选的不保证在。必需的服务不在的只有两种情形：下一条说的互相等，与后面说的提供者自行撤回。（「在场」的定义、8、10、12、13、14，第二节「`follow` 交出的句柄」）
- 必需依赖互相等的几个，清理时对方的服务已经不在。（12、13）
- 插件清理时，根登记的服务都还在（宿主自己撤回的除外）。（14）
- 只靠自己发布的条目、或只靠互相提供撑着的插件站不住：撑着它的别家被定下要关或撤回了条目，它就回到等待。（5、8）
- 提供者换人（自行撤回、偏好切换、更高优先级上线、管理动作拿掉选中的那一家）之后仍站得住的插件不重启，换人经 `watch` 看得到。（8、11）
- 提供者被定下要关时，去掉它就站不住的插件与它一起被定下，它们先关完，它才开始关（与它互相等的除外，见规则 13）；提供者是初始化失败的、是自己站不住才被定下的也一样。（5、7、8、13）
- 提供者不经关闭、自己撤回一个条目时当场生效；必需它、又没有别家可用的插件随后被拿下，它们清理时这个服务已经不在。从撤回到被拿下之间，这些插件访问这个服务可能抛不可用错误。（「在场」的定义、8、10）
- 条目从发布起就算数，发布它的插件还在初始化也算：必需它的插件随即可以起。（「在场」的定义、5、6）
- 一个 `apply` 不返回时，插件登记停在 `activating`，只有必需它还没发布的服务的插件等着，别的照常起；等它的 `register` / `enable` / `reload` 一直等。（「定下要关」的定义、3、6、15、17）
- 一个激活迟迟关不完，只拖住等它的提供者与根（必需这些提供者的插件登记要等提供者再起来才起），不拖住别的激活。（5、6、12、13、14）
- 一起被定下要关的激活各自关完，同一个 id 随即可以再起，不等别的。（6、13）
- 同一个 id 任何时刻至多一次激活活着；它关完之前同一个 id 不起新的，卸载中的 id 也登记不上。（「插件登记」的定义、6、15）
- 一次激活关完之后，容器里没有归它的条目，别的服务上没有归它的登记。（1、3）
- 停机之前已被拿下、还没关完的激活照它的插件登记显示，不显示 `disposed`；根同样等它们关完。（14、16、17）

## 四、原语准入规则

新增 core 原语必须同时满足三条，缺一不议：
1. **真实形状反复出现**——至少两个互不相关的领域在手工模拟同一交互形状；
2. **现有原语只能不安全地表达**——用现有原语实现必然放弃某类保障（幂等/定序/隔离/……），
   而非仅仅"写起来啰嗦"；
3. **事故实证**——已有因用现有原语手工模拟该形状而产生的真实缺陷记录。

原语增补永远是**纯加法**（新门面动词 + 新注册表），不改变既有原语的任何规则与约定。

## 五、内核负面清单（永不进入 core）

消息 / 会话 / 命令 / 用户 / 人设 / 调度 / 鉴权 / 存储 / LLM / 表单与渲染词汇 /
插件发现与加载 / 配置文档与持久化 / 配置同步政策 / 多实例的配置文件编排 / 任何 `node:` API 与运行时依赖。
领域词汇一律经扩展点（契约包 `@aalis/api-events` 的 `EventMap`、`@aalis/api-hooks` 的 `HookContextMap`、
`@aalis/api-contributions` 的 `ContributionPointMap`）与服务描述符由 `-api` 包注入。服务类型随描述符走，不经一张全局类型表。
插件元数据（`PluginMeta`）由 schema-config / api-webui 等经 declaration merging 挂字段，core 对那些字段零感知。

## 六、公开面稳定性

| 层 | 成员 | 承诺 |
|---|---|---|
| stable | `definePlugin` / `defineService` / `optional`、选择层 `ServiceSelection` 的 `list()` / `use` / `present` / `follow()` / `watch()` 与条目 `ProviderEntry`、业务句柄的转发语义、基础服务描述符（`logger` / `config` / `lifecycle` / `provide` / `services`）、宿主描述符（`pluginsService`）、`App.plugin` / `App.bind` / `App.plugins` 与 `AppOptions` 的全部成员：宿主注入件 `logger` / `logHub`，调节项 `logLevel`（接口即清单）、`PluginManagerService` 接口的全部成员（接口即清单，不在此另抄一份）、core 自己的失败所带 `code` 的取值与各自的数据属性（`CoreFailureCode`：`exclusive-conflict` 带 `service`，`service-unavailable` 带 `service` 与 `provider`） | 1.x 内不破坏 |
| internal | `@internal` 标注成员、私有方法、激活记录类、注册表类 `ServiceContainer` 与 `PluginManager` 类、`DisposableChain` 等未从包根导出者 | 无承诺 |

## 七、1.0 之前的实况（避免误读上表）

**上表的承诺自 1.0 起生效。1.0 之前 core 的公开面在次版本里被删过，且不止一次：**

| 版本 | 删除的公开面 |
|---|---|
| 0.7.0 | `Context.createScope`、`ScopedConfigManager`、`ScopedServiceContainer` |
| 0.9.0 | `CORE_CONFIG_SCHEMA` / `ConfigSchema` 全家、`Context.once` / `hasService` / `getServiceEntries`、`PluginManager.createInstance` / `removeInstance`、`ServiceContainer.has`、`EventBus.removeAll`、`ConfigManager.syncPluginDefaults`、`AppOptions.configSync` |
| 0.12.0 | `ServicePriority` / `ServicePriorityValue`（0.11.0 仍从包根导出，服务优先级改为裸数字后移除） |
| 0.13.0 | 四个注册表的 `unregisterByContext`（换为 `unregisterByOwner(owner: symbol)`）；另有三处是签名改变而非删除：`saveConfig()` 返回 `Promise<void>`、`useModule()` 返回 `ModuleHandle`、`EventBus.on` 第三参由 `string` 改为 `symbol` |
| 0.14.0 | `ServiceContainer.unregisterEntry`（`register` 改为返回退订闭包）；签名改变：`ServiceContainer.register(name, instance, contextId, owner?, options?)` 与 `HookRegistry.register` 的 `contextId` 必填；`ContributionRegistry` 的注册与读取动词按 `ContributionPointMap` 约束键；`ServiceContainer` 的服务名保持开放，约束落在载荷 `ServiceOf<K>` 与 `get` / `getAll` 的按键重载上；事件键 `ready` / `restarting`（改名 `app:ready` / `app:restarting`，屏障统一 `app:` 前缀）；`PluginManagerService.enablePlugin` / `disablePlugin` / `updatePluginConfig`（改名 `enable` / `disable` / `updateConfig`；类上的 `bouncePlugin` 改 `bounce`）；签名改变：`PluginManagerService.register` / `unload` 由 `Promise<void>` 改 `Promise<boolean>`（六个管理动作同一口径）；行为：`plugin:loaded` 不再等监听器 |
| 0.16.0 | `PluginManager.bounce(instanceId, { module })` 的 `module` 选项（模块热替换；改用 `unload` + `register`） |
| 0.17.0 | **删除**：包根激活记录类与 `App` 上的公开激活入口、包根的四个注册表类（`EventBus` / `HookRegistry` / `ServiceContainer` / `ContributionRegistry`）与 `PluginManager`、`App` 上的四个注册表字段与 `AppOptions` 的注册表注入、插件模块形状（具名 `name` / `inject` / `provides` 与函数 default）、全局服务类型表与 `ServiceOf`、级联 bounce 开关与 `evictDownstreamConsumers`、契约包 `useXxxService` helper、`ServiceContainer.getEntries` 与包根 `ServiceEntry`、子模块机制（`useModule` / `ModuleHandle`，含同步 `dispose()`）。**签名或类型改变**：`apply` 入参改为 `uses` 装配出的绑定接口；四原语与配置 / 日志 / 生命周期改为显式能力描述符；按名取服务改为绑定接口上的取值与枚举，有状态跟随改为 `follow`；`PluginEntry` 的定义字段改为 `definition`，依赖字段改为服务名数组 `required` / `optional`，公开类型不含内部激活字段；重算只分 `changed` 与 `shutdown` 两档（不从包根导出）；`schema-config` 把配置表单声明挂到 `PluginMeta.configSchema`；`hostConfig` 为须显式声明的普通宿主服务 |
| 0.18.0 | **删除**：插件发现（`AppOptions.pluginLoader`、`App.autoLoadPlugins` / `rescanPlugins`、`AppService.rescanPlugins`、`PluginLoader` / `PluginDescriptor` 类型，移至 `@aalis/runtime`；`pluginDefinitionOf` 移至 `@aalis/api-plugin-source`）；配置文档（`ConfigManager` / `ConfigManagerOptions` / `ConfigProvider` / `ConfigDocument`、`App.config`、`AppOptions.config` / `configProvider` / `pluginDefaults`、`App.saveConfig` / `AppService.saveConfig`、`hostConfig` 描述符与 `HostConfig` 类型；文档契约移至 `@aalis/api-host-config`，文档实现与 `ConfigProvider` 移至 `@aalis/runtime`）；内置服务 `hooks` / `contributions`、扩展点 `HookContextMap` / `ContributionPointMap` 与类型 `Hooks` / `Contributions` / `MiddlewareFn` / `MiddlewareNext` / `ContributionSpec` / `ContributionHandle`（移至 `@aalis/api-hooks` / `@aalis/api-contributions`，默认提供者为 `@aalis/plugin-hooks` / `@aalis/plugin-contributions`）；`LifecycleCap.closed`（改用 `lifecycle.signal.aborted`）；包内深路径导入（`package.json` 声明 `exports`，只开放包根 `@aalis/core` 与 `@aalis/core/package.json`，`@aalis/core/dist/…` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）。**新增**：`App.pluginAll`、`AppOptions.name` / `logLevel` / `slowThresholdMs`、`app.plugin` 与 `plugins.register` 的第 4 参 `{ disabled }`、`LifecycleCap.signal`、`PluginStatusEntry.slow`、包根类型导出 `OptionalUse` / `FollowCleanup` / `PluginRegistration`（公开签名里的类型，封住深路径后须能从包根命名）。**行为**：登记时的配置原样生效，core 不再合并默认值、不读禁用名单；管理动作只改运行态，不写配置文档；拓扑排序中同时就绪的插件按登记序激活；`DefaultLogger` 在错误参数的 stack 之后逐层列出 `cause`（至多 5 层）与 `AggregateError` 的子错误（至多 10 条）；`PluginEntry.error` 在消息后接 cause 链摘要；`app.plugins`（插件管理面）与 `DefaultLogger` / `LogHub` 的私有成员改为 `#` 私有字段，经 `Proxy` 包装后调用方法抛 `TypeError`；激活超过 `slowThresholdMs`（默认 60000）转入后台，重算与 `register` / `idle()` / `start()` 不再等它，后台期间它经 `provide` 登记的服务不对外（依赖方保持 pending），落定后成功转 active 并上线服务、失败进 error，另触发一次重算；仍在初始化的 required 下游并入管理动作的同一批，required 依赖丢失的后台激活被拆掉；停用、卸载、重启、停机与后台激活的 required 依赖丢失都先 abort 仍在初始化的激活，轮到它关时起至多再等 `disposeTimeoutMs`，宽限内落定的转目标态（依赖丢失为 pending），到期记 error「未在宽限内停止」，目标态为 `disabled` / `pending` 的转 `error`、依赖恢复后不自动重试；`app:*` 屏障的单个监听器至多等 `slowThresholdMs`；`services.names()` 只列有对外提供者的服务名；`disposeTimeoutMs` / `slowThresholdMs` 超过 2³¹−1 按 2³¹−1 计 |
| 0.19.0 | 无删除。**行为**：禁用态带配置的 `bounce(id, { config })` / `updateConfig` 收下新配置、保持禁用并返回 true，启用时按新配置激活（不带配置的 `bounce` 照旧记 warn、返回 false）；`disable` 清掉上一次激活失败留下的 `error`；初始化期间 required 依赖缺失的自动重试按插件跨重算累计（`apply` 里 required 绑定抛不可用与后台激活因 required 依赖下线被拆记入同一份额度，首次取额为 2×插件数+8），用尽转 `error` 并点名所缺服务、不再自动重试，激活成功、`enable`、`bounce` / `updateConfig` 时额度清零（此前用尽后停在 `pending`）；慢激活转入后台时只记一条 warn，不再每隔 `slowThresholdMs` 提醒；`LogHub` 逐个隔离监听器，单个监听器抛错（含返回被拒的 Promise）不影响其余监听器，也不让日志调用抛出 |
| 0.20.0 | **删除**：单层的服务引用（类型与构造函数，以及它上面的 `current` / `require()` / `all()`）；事件 `service:registered` / `service:unregistered` / `service:preference-changed`（合成 `service:changed`，「可能变了，请重读」）与 `app:starting`；`ProvideOptions.onBehalfOf`（并入 `entryId`）；`BindingPort.name`；`PluginStatusEntry.requiredServices` / `optionalServices` 与 `PluginEntry.required` / `optional`（依赖信息只在 `uses`，required 的服务名取 `uses.filter(u => u.kind === 'required').map(u => u.service)`）；`bounce` 的 `{ config }`（换配置走 `updateConfig`）；`AppOptions.now`（日志时钟随注入的 logger）。**签名或类型改变**：`uses` 的每一项装配成选择层 `ServiceSelection`（`list()` / `use` / `of()` / `present` / `follow()`），业务层经活句柄调用，内置六项同样两层，`app.bind` 返回的也是选择层；`BindingPort` 删 `current()` / `require()` / `all()`、加 `provider` / `present`，`bind` 改为每个目标调一次；`defineService<P>(name)` 的业务层缺省为 `P`；`services.prefer` / `unprefer` 返回 `void`，`prefer` / `unprefer` / `preferred` / `inspect` 加 `{ for }`（本插件偏好），`ServiceInfo` 加 `selected` / `basis`；宿主侧 `getPlugin()` 交调用时刻的浅快照。**新增**：包根类型 `ServiceSelection` / `ProviderEntry` / `SelectionBasis` / `PreferenceScope`；`PluginStatusEntry.lingering`。**行为**：关闭一律异步；旧实例关完仍有工作没落定时同一 id 不启动新实例（取代「未在宽限内停止」转 `error`）；关闭的先后对声明服务的全部对外提供者都排；纯 required 依赖环全部先收尾并告警；依赖丢失时随之被拿下的插件按传递闭包成批；独占期间也接受偏好；内置服务不再核对 `uses`；`start()` 重复调用共用同一次启动、`restart()` 只受理一次；sticky 补发在 App 存续期间一直有效；注入的 logger 由 App 包一层再用；插件 id 删 `#` 禁令与 trim 后的危险键复查（只放宽） |
| 0.21.0 | 无删除。**签名或类型改变**：`PluginDefinition.displayName`、`PluginStatusEntry.displayName` 与服务提供者的展示标签（`ServiceView` / `ServiceInfo` / `ProviderEntry` 的 `label`、`ProvideOptions.label`）由 `string` 放宽为 `unknown`（展示值，core 原样转交）。**新增**：`PluginEntry.failure` / `PluginStatusEntry.failure`（激活失败抛出的原值，`error` 改为由它现算）；包根类型 `CoreFailureCode`；core 自己的四种失败挂 `code` 与数据属性，`ServiceUnavailableError` 加 `code`、`service`、`provider` |
| 0.22.0 | **删除**：事件总线（内置服务 `events` 与包根的 `events` / `Events` / `EventMap`，移至 `@aalis/api-events`，默认提供者为 `@aalis/plugin-events`）；core 发的八个事件 `app:ready` / `app:started` / `app:stopping` / `app:restarting` / `service:changed` / `plugins:changed` / `plugin:loaded` / `plugin:unloaded`（改用 `lifecycle.onReady`、本激活的收尾与 `watch`，后两个没有替代）；`createApp`（只留 `new App`）；`AppOptions.devMode`（两条声明告警常开）；重启（`AppOptions.restartStrategy`、`App.restart`、类型 `RestartStrategy`、应用服务的 `restart`，移至宿主服务 `host-restart`，契约在 `@aalis/api-host-restart`）；`app.plugins` 上契约以外的方法。**签名或类型改变**：`plugins` 服务的提供者按调用方的激活给门面；描述符与 `optional()` 包装造出即冻结，插件定义的 `uses` / `provides` 只收本份 core 造的；插件的 `name` 不能是 `root`；同优先级的提供者按登记方的位次排，不再按登记先后。**新增**：`lifecycle.onReady`、`App.stopping`、选择层与 `plugins` 服务的 `watch`、`BindingPort.seat` |
| 0.23.0 | **删除**：`AppOptions.name`（启动日志第一行固定写 `Aalis Core <版本>`）；初始化期 required 缺失的重试预算与失败码 `required-retry-exhausted`（两种情形都回到 pending、不计次数，行为互相矛盾的插件之间的来回 core 不判断、不拦）。**行为**：提供者关闭时已在关闭的跟随者挂在它上面的那一条也先清理；一次重算 `plugins.watch` 只通知一次 |
| 0.24.0 | **删除**：`BindingPort.track()`（跟提供者有关的资源走 `follow`、按键登记走 `registrar`）；`ServiceSelection.of(id)`（按 id 取某一家改在 `list()` 上找）；`App.start()` 与 `lifecycle.onReady`（插件在 `apply` 里做完自己的事）；`App.pluginAll`、包根类型 `PluginRegistration` 与 `PluginManagerService.idle()`；`lifecycle.onDrain`（只留 `onDispose`）；`PluginManagerService.bounce` / `updateConfig`（并成 `reload`）；`AppOptions.slowThresholdMs`（激活超过阈值转入后台、后台期间服务不对外）、`AppOptions.disposeTimeoutMs`（清理的宽限）与 `AppOptions.version`（连同构造时记的 `Aalis Core <版本>` 一行，版本行改由宿主记）；插件定义的 `provides`，连同失败码 `provides-not-registered` 与「登记了没声明」的提醒；`PluginStatusEntry.provides` / `slow` / `lingering`；宿主服务 `appService` 与类型 `AppService`（请求关机改用宿主服务 `host-shutdown`，契约在 `@aalis/api-host-shutdown`）。**签名或类型改变**：`PluginState` 加 `deactivating`；`PluginManagerService` 的 `register` / `unload` / `enable` / `disable` / `reload` 与 `App.plugin` 的返回类型由 `Promise<boolean>` 改为 `false | Promise<true>`（被拒当场返回 false，受理的返回做完兑现 true 的 Promise，规则 15）；`Logger` 的接口说明写明对实现方的要求：四个日志方法与 `child` 不抛错，日志方法不返回 thenable，`child` 交回的同样满足。**新增**：`PluginManagerService.reload(instanceId, { config?, definition? })`（重启、换配置、换定义同一个动作，规则 15）；`PluginStatusEntry.waitingFor`（只在 `deactivating` 时有：还在等的别的激活的 id，宿主的根是 `root`）；`ServiceInfo.seat`（必填：登记方的位次，宿主的根是空串，插件是它的实例 id）。**行为**：激活没有先后（规则 6）：条件成立的各自起、同时初始化，`apply` 不在登记调用的同步段里执行，依赖方起的时候用此刻已发布的提供者里选中的那一家、不等排在前面的提供者（原先 `pluginAll` 让它直接挂到声明提供者里排第一的那一家）；服务从发布起就算有人提供，发布方还在初始化也算；required 的服务有一家站得住的提供者就起，不看此刻为它选中的是哪一家（原先选中的那一家已被定下要关时等它关完才起）；`apply` 不返回的激活没有时限，内核不计时。谁该活着只看站得住（规则 5、8）：既提供又 required 同一个服务的、只靠互相提供撑着的，它们之外那一家站得住的提供者离开时回到 `pending`；管理动作拿掉提供者时，仍站得住的使用方不重启（原先此刻选中的那一家要走时一起重启）；提供者自行撤回条目使仍在初始化的插件站不住时，不等它初始化完就定下要关（原先等它初始化完，成功的先转 `active` 再拿下）。管理动作各等自己这一件（规则 15）：`register`、`enable` 等这一次激活落定，条件没成立的不等，`enable` 对已启用的也等；`disable` 对已停用的等它关完；`register` 的登记选项读不了时记 error、返回 false（原先抛出）。关闭只按 required 排先后（规则 13）：没有要等的在下一个微任务开始关，互不相干的同时关，optional 不排先后，required 互相等的合成一组一起开始关并记一条日志；根最后关（规则 14）：根经 `app.bind` 用插件的服务不让插件等根，根清理时这些服务都已撤回（原先根的 `onDrain` 排在它用到的插件关闭之前）；一次激活自己的关闭次序（规则 12）：开始关的那一刻撤回它对外的全部登记，再等 `apply` 落定、跟随的交接与撤回链，最后逐个等 `onDispose`（原先等 `apply` 落定、`onDrain` 执行完才撤回）；关完要等交给内核的工作全部落定，没有时限，关完之前同一个 id 不起新的激活。`apply` 还没成功返回就被定下要关的，在定下的那一刻断开取消信号，其余在开始关时断开；取消原因写「正在关」，被拒的新登记同一次激活只记一条。被卸载的登记关完之前显示 `deactivating`、关完离开注册表，`disposed` 只给被停机关掉的（规则 17）。`plugins.watch` 在登记被接受、管理动作改了登记状态、服务变更、一次初始化落定、一次激活关完之后都通知，停机开始之后不通知，通知到时条件成立的登记都已在初始化中（规则 18）。`stop()` 在同一个同步段里把在跑的插件与根激活一起定下要关，进入停机态之后才记日志：日志器回调里发起的管理动作一律返回 false。注入的（与缺省的）logger 不再由 App 包一层：日志方法与 `child` 的抛错不再被吞，`app.logger` 就是注入的对象，插件的 logger 各次激活是同一个对象；`app.logger` 与插件 logger 的方法拆下来调用时调的是交来的对象的方法（原先经包装层转发），缺省的 `DefaultLogger` 这样调抛 `TypeError`。同一激活以同一条目 id 重复 `provide` 不再告警。`follow` 的 attach 返回 Promise 时不再告警、不再替它接住拒绝，交给它的句柄到这次挂载被清理时才失效（原先当场失效）。`follow` 的清理返回的 thenable 不寻常时（原生 Promise 另挂了一调就抛错的 `then`，或 `then` 头一次读到不是函数、之后读到函数），交给这次挂载的句柄照常失效（原先一直可用）。服务变更引出的跟随不嵌套着驱动：跟随的挂载或清理回调里又发布、撤回服务的，引出的跟随排到外层这一次变更驱动完之后（原先在内层那次调用里当场驱动） |

因此插件生态里常见的 `peerDependencies: { "@aalis/core": ">=0.2.0 <1.0.0" }` **不是**"core 保证
0.x 内兼容"的推论——它只是"没用到新 API 的插件不必随次版本重发"的便利区间。用了某个版本才有的
API，就把下限抬到那个版本（如 0.13.0 这批的 runtime / plugin-media / plugin-package-manager
因用到 `saveConfig()` / `config.save()` 的 Promise 返回值，抬到 `>=0.13.0 <1.0.0`）。

**版本号语义**：core 在 1.0 之前，次版本（0.x.0）可含破坏性变更并在变更记录中列出；
补丁版本（0.x.y）只做修复与加法。1.0 之后按标准 semver。

**禁 caret，一律用宽区间**：`@aalis/core` 的 peerDep 用 `>=x.y.z <1.0.0`；`@aalis/schema-config`
被五十余个包依赖，同样用 `workspace:>=0.9.0 <1.0.0`（发布时原样保留）。0.x 的 caret 锁死 minor——
用了 caret，被依赖包加一个词汇就会让所有已发布消费者拒收新版，node_modules 里出现两份副本，
而 declaration merging 按模块副本生效，扩展点的类型合并会分成两份，彼此看不见。

**发布流程不引入 changesets**：bump 档位按源码与 npm 实况的差异逐包判定，包间依赖范围与 core peer
下限由 `test/architecture/dep-ranges.test.ts`、`test/architecture/release-claims.test.ts` 守住。

**token 统计的固定桶不作为兼容残留删除**：plugin-agent 按注入者把提示词开销归入固定桶，这些桶是
`@aalis/api-agent` 中 `TokenUsageBreakdown` 的契约字段，供 AI 自检（plugin-prompt-budget）判断；WebUI 不认桶名，按同一事件里
产出方给的 `parts`（显示名与次序）画拆分表。改成通用的按注入者统计属于改契约的接口，须另行立项。

## 八、内部分层（非承诺面，改动须守）

core 源码按职责分目录；各条里的「依赖」「引用」写的是允许的方向，由 `test/core/architecture.test.ts` 检查。目录边界与公开包边界无关：

- **资源内核** `kernel/`（`disposable-chain.ts`）：清理链、逆序排空、错误隔离与上报；链取走后才登记的异步清理交给使用方记着。只引用本层，不认识服务、配置或激活记录。
- **协作原语** `primitives/`（services）：服务注册表及登记元数据。依赖 kernel 与基础词汇，不认识激活记录、Logger 或 Config；诊断经回调送出。
- **基础设施** `infrastructure/`（resources、config-values、logger）：一次激活的资源记录与关闭过程（撤回、清理两条链，初始化等待，完成信号，进行中工作的记录）、配置值的安全处理（跳过危险键与拷贝）、日志通道。依赖 kernel、primitives 与基础词汇，不负责服务装配和插件调度。
- **服务装配** `composition/`：`descriptors` 保存服务描述符、类型推导与依赖提取；`binding` 保存选择层、活句柄、资源口、不可用错误与 `follow` / `watch` / `registrar`；`core-services` 定义内置五项的描述符与提供者；其余包含 runtime 接线与 plugin-definition。依赖基础设施、原语、kernel 与基础词汇，不 import 编排层。
- **插件编排** `orchestration/`（app、activation、activation-host、closing、plugin、plugin-activation、host-services）：创建激活、经根激活登记内置服务、启动、调度、关闭的先后，以及管理服务描述符。最上层，其下各层与 `types/` 的文件都可引用。

src 根只留 `index.ts`。`types/` 按种类存放词汇；`types/app.ts`、`types/plugin.ts` 是编排层的词汇，类型 barrel 会带出它们：下层不得引用这两份与 barrel。基础词汇文件只相互引用。

文件内 import 与包根导出按分层组织，Biome 的 organizeImports 分组与目录保持一致。同一模块既导值又导类型时使用内联 `type`；全部为类型时使用 `export type {}`。

文件前言与分节：带前言的文件用 60 个 `=` 的 `//` 横幅夹住前言（首行「文件名 — 一句话」），无前言的文件不补；文件内分节一律一行 `// ----- 节名 -----`。JSDoc 描述在前、`@internal` 等标签收尾（单行式也展开成多行）；不用警示符号，告诫写成陈述句。

插件能力与公开管理条目类型不包含内部激活记录；宿主的插件管理服务在容器里只放契约列出的方法。插件拿到的是窄能力对象，第三方 binder 拿到的是 BindingPort。私有成员一律写成 `#` 私有字段（不带 `_` 前缀），不用 TypeScript 的 `private` / `protected` / `public` 修饰符与构造函数参数属性：前者由 Biome 的 useConsistentMemberAccessibility 拦，后者由 core 编译选项 `erasableSyntaxOnly` 拦。公开面与分层分别由 purity / architecture 测试约束。

诊断与错误的写法（文字规矩，没有自动检查——用正则检查的话，变异测试证明它会被折行的调用与含引号的英文绕过）：错误对象一律作 logger 的附加参数
（`logger.error('xxx 失败:', err)`），不内插进消息——内插只剩 message，丢掉 stack 与 cause 链；日志行编码与转义由宿主负责。

外来代码（插件定义与配置里的 getter、Proxy 陷阱，宿主日志器，监听器与回调）不在判定与写入之间执行：要么在判定之前
执行完（登记时取定定义字段、拷好配置、派生好子日志器，再查重与写入；改配置时先拷好新配置，再判定与写入；`provide` 先读完选项，再判定与写入）；要么在状态写完之后才执行（插件管理器的日志晚一个微任务交给宿主、`provide` 的撞名告警在写入并通知之后才记、
每次激活的配置在挂上激活记录之后才拷、定下要关时记完谁等谁之后才发取消信号、停机时根激活先被定下要关再记「正在停止...」）。

不拆 kernel 包：包是发布单位不是模块化单位；维持可拆的依赖方向，出现不依赖 core 的真实使用者时再议。资源内核不从包根导出。一次激活自己的关闭顺序是断开取消信号 → 切断对外登记 → 等初始化落定、等切断之后的交接（afterCut）→ 撤回链 → 清理链 → afterCleanup，撤回、清理两段结束前各等本激活还没落定的工作；它什么时候开始由编排层定（`orchestration/closing.ts`），资源内核不解释依赖。清理链取走之后才登记的清理就地执行（它握着资源，不能忽略）；每个 Resources 至多跟踪一次初始化、至多关一次（调用方保证）。

不把编排改成按条目的判别联合状态机（per-entry lane）：它要的收益——关闭只有一个形状、状态不会写错——已由「显示的状态不存、
由登记上的目标与它的激活现算」拿到，`test/architecture/state-write-sites.test.ts` 核对 core 里没有写状态的地方、
激活引用只有挂上与清掉两处写。

## 九、刻意不提供：按插件子树划分的服务视图

core 不提供 isolate 式的服务视图（同一服务名在一组插件里另成一个池，组内外互不可见）。它能做、现有机制做不到的只有一件事：可见性分区。一组插件私有的提供者不出现在别的插件的 `list()` 与 `services.all` 里，别的插件选中的那一家缺席时也不会落到它，服务变更的通知只在组内传播。

不需要它的原因：

- 同名的多个提供者本来就能并存，不需要靠分区让两家共存。
- 「让某个插件改用另一家实现」由本插件偏好做到：`services.prefer(name, id, { for })`，配置里写 `pluginServicePreferences`。插件不用改代码，激活条件与 `follow` 都按它此刻选中的那一家算。按调用参数选的（模型、平台）在 `list()` 上按条目 `id` 找；按会话选的走会话设置；要整套分开的（两个租户、两套人设）用多个进程，各用一个数据目录（`--profile`）。
- 私有的服务取一个唯一的服务名即可，不需要藏起来。
- 同一进程里它也不是安全边界：插件是可信代码（见第二节「声明与装配」），访问控制按会话与主体做。
- 激活只有根与插件两层，没有可以隔离的插件子树。

将来要让未修改的插件用非默认的实现，形状就是按消费者覆盖偏好，即 0.20 起的本插件偏好，不是 isolate。

重开条件：

- 可见性分区，两条同时满足：出现真实的任务出错，原因是私有提供者出现在别的插件的 `list()` / `services.all` 里或在回退时被别的插件选中，且唯一服务名与本插件偏好都解决不了；core 先有了插件嵌套。
- 一个进程里跑多个 App，满足任一条：profile 多到多进程的内存或启动成本成为实测问题，并给出数字；有嵌入宿主提出这个需求。
