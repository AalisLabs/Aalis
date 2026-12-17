# @aalis/runtime —— 独立部署运行时（Node 宿主层）

## 它是什么

Aalis 把「通用的」和「Node 专有的」分开：

- **`@aalis/core`** = **通用运行层**，环境无关。内核（`@aalis/kernel`）之上是 `App`（各实例的配置与日志器）和不依赖平台的宿主件：
  配置文档与 `host-config` 服务、配置同步与热重载、插件发现驱动、点出慢插件、带上限的停机。不碰 I/O、不读 `process.env`、不知道 node_modules，
  插件定义与各实例配置由宿主登记时交来；日志由宿主经 `AppOptions.logger` 注入：级别、去处与时钟都是这个 logger 的事（设计理念见 docs/core）。
- **`@aalis/runtime`** = **Node 宿主层**。用 Node API 做 core 不做的几件事（读写 YAML 文件、从 node_modules 或目录找插件、数据目录、实例锁、
  控制台与文件日志、进程级重启），并提供「一行启动」`start`。

core 是环境无关的逻辑，runtime 是承载它的 Node 实现。要在 Deno / 浏览器 / 嵌入环境中运行，
**另写一个宿主包**实现同样契约即可，core 与各插件契约保持不变（忒修斯之船）。

## Node 专属性 ≠ 包管理器

- runtime 用 `node:fs / module / child_process / process` + 读 `node_modules`，所以它绑定的是
  **Node.js 这个 JS 运行时**。
- **与包管理器无关**：`npm` / `pnpm` / `yarn` 都能用——它们都产出 `node_modules`，runtime 从
  **项目根**沿 `node_modules` 逐级上溯定位插件包（取真实路径），因此 **npm 扁平 / pnpm 隔离 /
  monorepo 软链** 三种 `node_modules` 拓扑都自洽。

## 设施（exports）

| 导出 | 作用 |
|---|---|
| `start(opts)` | **一行启动**：解析数据目录 → 读数据目录里的 `aalis.config.yaml` 与 `secrets.yaml` → 组装 `App` 并接上宿主路径与配置文档 → 挂 SIGINT/SIGTERM/SIGHUP 优雅退出（SIGHUP 即关掉所在的终端；stdout、stderr 写出错 EIO 或 EPIPE 时同样停机，respawn 出来的后代关掉终端时收不到 SIGHUP、靠这一条；写已挂断的终端出错不打断停机；SIGINT 开始停机时在 stderr 提示改按 Ctrl+\ 当场退出，SIGQUIT 不接）→ 从安装集的 `node_modules` 发现并登记已装插件，等该起的插件都起来过（没有正在初始化的插件）；另有进程级重生。返回 `App`。数据目录见「数据目录」一节，装配顺序见「start 的装配顺序」。 |
| `createNodeModulesPluginLoader(appDir)` | **独立部署**插件加载器：读安装集（绝对路径）`package.json` 的 `dependencies`+`optionalDependencies`，按 `@aalis/core` 的 `declaresPlugin`（**唯一标准：`keywords` 含 `aalis-plugin`**；契约 `aalis-api`/前端 `aalis-interface`/核心 `aalis-core`/工具链 `aalis-runtime`/工具库 `aalis-util` 因不带该词自然排除）发现并动态 import。包目录按 `node_modules` 逐级上溯定位，入口按 `import()` 的规则解析（`exports` 取 `"."` 的 import 条件目标，没有 `exports` 时按 `main`）。 |
| `createFsPluginLoader(packagesDir)` | **monorepo 自托管**加载器：扫给定的 packages 目录（绝对路径，本仓库入口传 `<仓库>/packages`），复用同一 `aalis-plugin` 纯关键词正向门，入口与 node_modules 加载器同一份解析。目录读不了（不存在、不是目录、没有权限）时告警、带上系统给的原因，当作一个包也没有。 |
| `createFsYamlConfigProvider(configPath, logger)` | 文件系统 + YAML 配置 provider（`configPath` 为绝对路径，读写与监听中的告警记在 `logger` 上；返回 `{config, provider}`，交给 `createConfigStore`）。保存时重新生成文件：键上方的整行注释按交来的说明写，盘上那一份里各键的次序与写在行尾的注释留着（序列里写成一行的非空映射或列表改写成多行，后面的行尾注释不保留），别的整行注释不保留；生成的文本与盘上相同时不重写。有尚未生效的外部修改时拒写，provider 另带 `assertSavable` 供宿主写密钥文件之前先问会不会拒写。 |
| `createFsSecretsProvider(secretsPath, logger)` | 文件系统 + YAML 密钥存储（`secretsPath` 为绝对路径，`start` 传数据目录里的 `secrets.yaml`，告警记在 `logger` 上；返回 `{values, provider, label}`，作为 `createConfigStore` 的第三个参数，`label` 是文件名，报错、日志与配置说明里说到密钥存储时用它）。读写、拒写与监听同配置文件，另有五处不同：文件不存在时按空映射处理、第一次保存时建出；运行中改成空文件或只剩注释时按空映射处理；临时文件一律以 0600 创建；每次保存按交来的键值整份重新生成，不沿用盘上那一份：手写的注释（行尾注释也算）不保留，键按交来的次序写；生成的文本与盘上相同时也照写，顺带把权限位收回 0600（配置文件这种情况不重写）。类型 `SecretProvider`、`SecretStoreInit` 由 `@aalis/core` 导出。 |
| `parseHostArgs` / `resolveDataDir` / `derivePaths` / `isDataDirInitialized` / `initDataDir` | 数据目录的解析、路径派生与初始化（见「数据目录」）。启动参数有误时，`parseHostArgs` 或 `resolveDataDir` 抛 `HostArgsError`。`derivePaths` 不检查参数，`start` 已校验应用名，`resolveDataDir` 已校验部署目录并把数据目录解析成绝对路径。 |
| `createHostRestart(app, stop, strategy)` | `host-restart` 服务的实现（`@aalis/api-host-restart`）：受理一次重启请求，下一个微任务里把控制交给重启策略 `strategy.restart({ stop, rollback })`，停机与换新实例的时序由策略决定。`stop` 是宿主交来的停机函数，交回停完了没有；`start` 交的是至多等 `stopTimeoutSeconds` 的那一个，到时还没停完的交回 false。只受理一次：已受理过的再调记 debug 后返回；未受理过而停机已开始时抛错；策略失败只记 error。 |
| `createProcessRespawnStrategy({ name, cwd })` | 进程级重启策略（子进程重生：新进程沿用本进程的可执行文件、node 层参数与脚本参数，入口是 `.ts` 时也一样；打到终端的提示以 `[<name>]` 打头，`name` 是应用名）。可选的 `signal` 由宿主在因终止信号、输出断开或插件请求的关机（`host-shutdown`）发起停机时 abort：重启途中收到这些的，还没启动新进程就不再启动，已启动、还没报就绪的让它停下（给它的进程组发 SIGTERM；Windows 上是强制结束），进程由那次停机结束，不等新进程退出：它在后台停下，这期间还占着实例锁；回滚途中收到的，还原与重装照常做完（重装失败照旧以 1 退出），做完不再启动旧版，`start` 的那次停机等策略返回才退出。停机之后、启动新进程之前等可选的 `beforeExit` 落定（出错时记一条、照样往下走）：`start` 在这里把文件日志写完，新进程一起来就轮转日志，旧一轮的尾声要先写进去。停完了、就要带着 `env` 启动新进程时同步调一次可选的 `beforeHandoff`：`start` 在这里放开日志文件，此后本进程记的日志与崩溃记录只打到终端，不写进新进程那一轮的文件；被停机打断的与停机没停完的不调。新进程没启动起来有三种来路，同样处理（有回滚凭据就回滚）：就绪前退出、操作系统没建出进程、`spawn` 当场抛错。等新进程报就绪至多等可选的 `readyTimeoutMs`（缺省 30 秒），到时按接手成功处理、本进程退出：此后新进程没报过就绪就退出的，不再回滚。回滚时的依赖重装命令自成进程组、标准输入不接终端，在终端按 Ctrl+C 打断不了它。本进程自己也是重启出来的、启动途中又受理了重启时，把数据目录交给了一个已经建出来的后继进程（接手的进程起来了，或回滚之后建出了旧版进程）就在退出之前向上一代报就绪；没有后继进程的各种结局不报。交来的 `stop` 没停完（交回 false 或抛错）时，本进程里还有没关完的插件，不与新进程并存：启动新进程，等操作系统建出它就退出（建不出的写一句原因、以 1 退出），不等它报就绪，新进程起不来也不回滚；这时交给新进程的是可选的 `unstoppedEnv`、不是 `env`（实例锁不当场交出去，见下文「前台重启的交接」）。 |
| `createServiceRestartStrategy(hooks)` / `SERVICE_RESTART_EXIT_CODE` | 服务形态的重启策略：停掉 App 后以 75 退出，由服务管理器重新启动进程（见「实例锁」的服务形态重启）。`hooks.name` 是应用名，打到终端的提示以 `[<name>]` 打头。`hooks.beforeExit` 在退出前等到落定（被拒时记一条、照样退出），`start` 在这里把文件日志写完；`hooks.signal` 同上，退出之前 abort 了就不以 75 退出。 |

不依赖平台的宿主件从 `@aalis/core` 引，`start` 用的就是它们；自己装配宿主时与上面的 Node 实现搭着用：

| `@aalis/core` 的导出 | 作用 |
|---|---|
| `createPluginDiscovery(app, loader, store, options?)` | 发现驱动（加载器的 `discover` / `load` / `reload` 各多收一个 `Logger`，由它交来 App 日志器下的 `loader` 子日志器；加载器可选的 `stale(definition)` 回答一份导入出来的定义的来源是不是已经撤掉，登记或换上之前问一次，撤掉了的不登记）：`loadAll()` 发现并导入全部插件，按配置存储取各实例的配置（解析密钥引用后）与禁用标记（含 `name:suffix` 实例），逐个交给 `app.plugins.register`，返回时该起的插件都起来过了（没有正在初始化的插件）；`rescan()` 登记新出现的插件与配置里尚未注册的 `name:suffix` 实例，返回本次新登记的主实例名（插件名，即包名），即 `plugin-source` 服务的实现；`registerConfiguredInstances()` 只登记配置里尚未注册的 `name:suffix` 实例（模块取注册表里该模块在册实例的定义，主实例优先；主实例已卸载时取同模块其它在册实例的），供配置热重载调用。插件名即包名：包名带 `:`，是 `root`、空白，或 `__proto__` / `constructor` / `prototype` 的不能作插件名，导入之前报错拒载；定义的 `name` 与描述符名（包名）不同的包报错拒载；名字已登记的不再导入（宿主直接登记的另告警）；同一轮发现到同名的几份，头一份导入成了的占住这个名字，后面同名的不再导入，告警点名两处来源，前面的没导入成（导入抛错、定义名与包名不同）时照常导入后面的，不告警；`loaded(name)` 只看主实例，以 `name` 登记的主实例是经本驱动登记的回 `true`；`declaredProvides(name)` 回这个包的包清单声明要提供的服务，主实例在册看主实例、不在时看同一个包在册的后缀实例，没有在册的实例、或它不是经本驱动登记的回 `undefined`；`loadFailure(name)` 回这个包上一次导入没成的原因（包名不能作插件名、导入抛错、入口不是插件定义、定义名与包名不同、备登记项时出错），这个包再导入成了才清掉；`reload(name)` 给已登记的包换代码：重新发现这个包、经加载器的 `reload` 导入新定义（加载器没有时退化为 `load`；同名的几份里前面的没导入成就试后面的，与上面发现时同一口径）、过 `options.prepare`，再让它在册的各实例一起以 `plugins.reload(id, { definition, config })` 重载，全部被接受回 `true`；新定义没有声明 `reusable` 时在册的后缀实例不换上它，记告警，回 `false`。后缀实例的模块定义取这一批新登记的，没有就取注册表里在册的。`options.prepare(definitions)` 每批（冷启动一批、每次热扫描一批）在交给 core 之前调用一次，传入这一批要登记的定义，返回其中准备好的；被拒载、跳过的定义不经过它（`start` 在这里挂配置同步）。加载器契约 `PluginLoader`（`discover` / `load` / 可选的 `reload` 与 `stale`）与 `options` 的类型 `PluginDiscoveryOptions` 由 `@aalis/core` 导出。 |
| `createConfigStore(initial, provider?, secrets?)` | 配置文档：内存态加危险键闸，读写方法与 `HostConfig` 同名，但读法交出文档本身（不是复制品），写方法不查形态、不拦 `plugins` 整块替换、不通知订阅方（要通知另调 `changed()`）；落盘委托给 `provider.save`（不提供表示宿主不持久化，保存立即兑现、不写盘），外部变更经 `provider.watch` 接入。`secrets`（`{ values, provider? }`）是密钥存储：给了才把密钥字段拆进它、文档里只留引用，`resolvePluginConfig(id, schema)` 把文档形态解析成交给 core 的配置；落盘（`persist(notes)`）时先写密钥再写文档，连同各键的说明交给 `provider.save(config, notes)`，几次落盘一个接一个做、各写开始时定格的那一份；`notesChanged(notes)` 回答说明与上一次写成时用的是否不同（本进程还没写成过时为否）。密钥文件拒写之后，配置也落盘的宿主上下一次密钥文件变更按文件核对；配置不落盘的宿主没有文件上的那一份可退，没写成的密钥并进读入的内容、下次保存时写入。不给时密钥照旧以明文留在文档里。本身不碰文件。 |
| `installHostConfig(app, store, opts?)` | 把文档作为 `host-config` 服务独占登记在根激活上，并应用文档里的服务偏好；`applyPluginConfig` 在这里实现。规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」。 |
| `withPluginConfigSync(app, store, opts?)` | 加载政策：返回交给 `createPluginDiscovery` 的 `options`（`{ prepare }`），发现驱动每批登记之前按 `configSchema` 同步这一批的配置。规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」。 |
| `syncPluginDefaults` / `handleConfigChanged` / `installConfigHotReload` | 同一政策的其余入口，参数为 `(app, store, opts?)`，后两者在 `store` 之后另收发现驱动 `discovery`；`syncPluginDefaults` 与 `handleConfigChanged` 另收可选的尾参数 `previous`（变更前的文档，热重载时作拆密钥与核对停用名单的基线，不给时只把名单里列着的停用；`installConfigHotReload` 自动传）。三者依次：为已登记实例补默认值并裁剪；处理外部变更；接管变更监听。规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」。 |
| `describeConfig(app, store, batch?)` / `alignConfigFile(app, store)` | 配置文件里的说明。`describeConfig` 生成各键现在该写的说明（类型 `ConfigNotes`）：宿主设置取 `CORE_CONFIG_SCHEMA`，宿主自己记的四个键取 `@aalis/core` 的字典，插件写进顶层的键取定义上的 `hostConfigKeys`，各插件段取定义的 `configSchema`（`batch` 是这一批定下要登记、还没登记的定义）；一行写成「标签：说明」，括注必填、密钥与文件里看不到的默认值，整份交给 `host-config-notes`（`@aalis/core` 的 `hostConfigNotes`，由管语言的插件提供）换成文字，没有人提供、或它抛错时按原文。`alignConfigFile` 按这时的说明落盘一次，规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」。 |

两种重启都沿用原来的环境变量：前台重启的新进程继承当前进程的环境，服务形态由服务管理器按服务配置里的环境重新启动进程，都不重读 shell 的配置。改了环境变量要从改过的环境重新启动 Aalis：前台运行的先停掉，再从新开的终端启动；服务形态改了服务配置要让服务管理器重新载入（launchd 先 `bootout` 再 `bootstrap`，systemd 先 `daemon-reload` 再 `restart`）。这样重启不会丢掉启动时在命令前临时给的变量，也不与服务管理器给的环境冲突。

`start` 的 `opts`：`name`（应用给自己的名字，必填，见「应用名」）、`appDir`（安装集，即部署目录，绝对路径，必填；数据目录缺省在它下面；这两项不传时在解析数据目录之前报错并以 2 退出）、`pluginLoader`、`consoleSink` / `fileLog`（默认开）、`argv`（默认 `process.argv.slice(2)`）、`configSync`。

停机的等待上限是配置文档的顶层键 `stopTimeoutSeconds`（秒，默认 30，0 表示一直等），管理界面的系统设置里能改。终止信号、输出断开、插件请求的关机（`host-shutdown`）引起的停机与重启（`host-restart`）都至多等这么久，每次停机时现读，改了不用重启。内核与 `App` 不计时：一个插件的清理不返回，`App.stop()` 就一直不落定；上限由 `@aalis/core` 的 `stopWithin` 计。到时记一条 error，点出还在关的插件与各自在等谁（`getStatus()` 的 `waitingFor`），然后照常写完日志、退出进程。重启的照常换新进程：服务形态的以 75 退出，进程重生的见上表 `createProcessRespawnStrategy` 一行。

插件的初始化与关闭同样没有时限：core 一直等，不因为慢而拿下它。一个条目停在 `activating` 满 30 秒时，宿主记一条 warn 点出它；停在 `deactivating` 满 30 秒时同样记一条，写明它在等谁（对方还没关完，或还没交还挂在它服务上的跟随），或是它自己的初始化、撤回或清理没返回。同一次只记一条。停机期间不记：那时还没关完的由上面的停机上限报。时长从宿主经状态通知看到它进了这个状态算起，不随系统时间的调整变；状态通知是合并过的，两次通知之间离开又回到同一个状态的与前一次算同一次。

文件日志写数据目录的 `logs/latest.log`，`fileLog: false` 关掉。启动时先轮转旧日志：上一轮的改名为
`latest.1.log`（编号插在扩展名前），已有的依次后移，保留 5 份，更早的删除。每次守护进程启动都算一轮，
`/restart`、市场更新引起的重启与更新失败后的回滚重启也各算一轮。轮转失败不影响启动：照旧覆盖写
`latest.log`，并记一条告警写明原因。不接在原内容后面写，是因为一个文件只装一轮、seq 随文件位置单调递增，
WebUI 的历史分页依赖这一点。前台重启把数据目录交给新进程之后，旧进程不再写这个文件：它还在等新进程报就绪的那一段里记的日志与崩溃记录只打到终端。运行中写不进去（磁盘满、目录被删）时记一条 error 点出日志文件与错误码，这期间的日志不在文件里；同一种失败只记一次。

`start` 经 `withPluginConfigSync` 在加载器导入定义后、登记之前同步插件配置，经 `installConfigHotReload` 处理 `aalis.config.yaml` 与 `secrets.yaml` 的外部修改，规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」；`configSync.trimUnknownFields: false` 可保留未知字段。
直接组装 `App` 的宿主仍自行决定配置政策；`App` 不解释 schema，也不替运行中的实例改配置。

## 应用名

应用经 `start` 的 `name` 给自己的名字，照给人看的样子写（如 `MyApp`）。只许字母与数字、字母开头、32 个字符以内，没给或不合法时报错并以 2 退出：本包不替应用起名字。这个名字有两种写法：

- **显示名**是它原样的写法（`MyApp`），用在界面标题、横幅与对外自报的名字上；
- **应用名**是它的小写（`myapp`），由应用名派生：
  - 主配置文件名 `<应用名>.config.yaml`；
  - 环境变量名的前缀 `<应用名的大写>_`：`<前缀>DATA`、`<前缀>PROFILE`，以及重启的两代进程之间用的 `<前缀>LOCK_HANDOFF`、`<前缀>LOCK_WAIT`；
  - 日志的根 scope：App 的日志器是 `<应用名>`，插件的日志器是它的子日志器，宿主自己的是 `<应用名>:config`、`<应用名>:secrets`、`<应用名>:loader`、`<应用名>:runtime`；
  - 日志装好之前打到终端的提示的前缀 `[<应用名>]`。

插件经 `host-paths` 服务的 `displayName` 与 `name` 读到这两种写法。

本文其余各处以名字 `Aalis` 为例（`aalis.config.yaml`、`AALIS_DATA`）。启动日志里 `Aalis Runtime <版本>`、`Aalis Core <版本>`、`Aalis Kernel <版本>` 三行报的是这三个包的版本（内核那一行是 `@aalis/core` 带出的那一份），不随应用名变。

## 数据目录

数据目录装着一个实例的全部状态：配置、密钥、数据库、日志、人设卡、技能、默认工作区。它缺省放在部署目录（安装集 `appDir`）里，不在用户主目录下：没另行指定时，一个部署的配置、数据与日志都在它自己的目录里。runtime 在启动时解析一次，之后不变。解析数据目录时，只有相对路径要用启动时的 cwd，`start` 不切换 cwd。覆盖顺序：

1. 命令行 `--data <目录>`；
2. 环境变量 `AALIS_DATA`；
3. 部署目录下的 `data/`；给了 `--profile <名>` 或 `AALIS_PROFILE` 时是部署目录下的 `data-<名>/`（名字只能用小写字母、数字与连字符，以字母或数字开头，最长 32 个字符）。

| 怎么启动 | 数据目录 |
|---|---|
| 脚手架生成的项目：`npm start` | `<项目目录>/data/` |
| 本仓库：`pnpm dev`、`pnpm start` | `<仓库>/data/` |
| 再加 `--profile <名>`（`npm start -- --profile <名>`、`pnpm dev --profile <名>`） | 部署目录下的 `data-<名>/` |
| 加 `--data <目录>` 或设 `AALIS_DATA` | 那个目录 |

部署目录下的 `data/` 与 `data-*/` 要写进 `.gitignore`，只认根上的（脚手架生成的与本仓库的都已写上）。它们在 git 工作树里，`git clean -x`（`-fdx`、`-fdX`）会连同数据目录一起删掉，部署目录里不要这样清理。

`AALIS_DATA`、`AALIS_PROFILE` 设为空串时视同未设。profile 与 `--data` / `AALIS_DATA` 同时给出时报错退出，不静默挑一个。`--data` 与 `AALIS_DATA` 开头的 `~` 展开为用户主目录，主目录（`HOME`）是相对路径或空串时报错退出；命令行与环境变量里写的相对路径按启动时的 cwd 解析一次，之后全程用绝对路径。

profile 只由 `--profile` 与 `AALIS_PROFILE` 给出：经 `--data` 或 `AALIS_DATA` 选中的数据目录没有 profile，不论它叫什么，插件按 profile 派生的名字（如 MongoDB 记忆库的库名）也按没有 profile 算，要固定就在插件配置里写明（如 memory-mongodb 的 `database`）。数据目录初始化之后，交给插件的路径取真实路径：符号链接、大小写与末尾分隔符不同的写法指向同一个目录时，插件拿到的是同一个字符串。

数据目录没有初始化（里面没有 `aalis.config.yaml`）就拒绝启动，只提示怎样初始化，不会静默创建一个空的家；数据目录进不去（如没有搜索权限）时报出是哪个目录与系统给的原因后退出，不说成没初始化。在启动命令里加上 `--init` 运行一次即可初始化：建目录（0700）、建宿主自己用的子目录（`logs`、`run`）、写空的 `secrets.yaml` 与默认的 `aalis.config.yaml`（0600），然后退出；主配置最后写，它是初始化的判据：每次初始化在数据目录里另建一个只属于这一次的临时目录（名字以 `.init-` 打头），主配置在里面写完，再以「不存在才建」的硬链接发布成主配置，不论成败都删掉这个临时目录。写到一半断了（磁盘写满、进程被杀）不会留下半个主配置；两次 `--init` 交叠时，后做完的一次报已初始化，不盖掉先做完的那一份。默认配置只有日志级别与空的插件段，不写平台档，与 `npm create aalis` 生成的一致：工具分组哪一层都没设时，在本机（WebUI、终端）建的会话开全部分组，别的会话不开（plugin-tools 按根会话的创建来源判，见 [plugin-tools](../plugins/plugin-tools.md)）。插件段为空，不写语言列表：`--init` 不看系统语言，装了 `@aalis/plugin-i18n` 时按它的默认英文显示，要改在设置里改。目标目录已存在时，里面只能有 `--init` 自己会建的条目（上次初始化中途失败留下的：`logs`、`run`、`secrets.yaml`、名字以 `.init-` 打头的临时目录）与 macOS 的 `.DS_Store`，有其它内容（包括已初始化的数据目录里的 `aalis.config.yaml`，以及主配置不在了的数据目录里 `state`、`self` 这类放插件数据的目录）就拒绝，不覆盖任何文件；已有的 `secrets.yaml` 保留，权限收紧为 0600；已有的 `.init-` 临时目录留着不删，也不沿用。这些条目类型不对时（`logs`、`run` 是文件，`secrets.yaml` 不是文件）同样拒绝，不改它们的权限。

启动命令只认宿主参数（`--data`、`--profile`、`--init`、`--service`），如 `node index.mjs --data <目录>`。`--` 跳过（`pnpm dev -- --init` 会把它原样传进来）；别的参数一律报错退出（退出码 2），不启动：带着不认识的参数照常启动，打错参数时就进了不该进的实例。`--data`、`--profile` 分开写时后面紧跟的是另一个以 `--` 打头的参数（如 `--data --init`），按缺值报错退出，不把它当成取值；以 `--` 打头的目录写成 `--data=<目录>`。经 `npm start` 启动时，额外参数要放在 `--` 之后才会传给入口：`npm start -- --data <目录>`、`npm start -- --init`。

安装集（`appDir`）是放 `package.json` 与 `node_modules` 的目录，也就是部署目录，由入口显式传：脚手架生成的 `index.mjs` 传它所在的项目目录，本仓库的 `src/index.ts` 传仓库根。没有传自定义 `pluginLoader`、而 `<安装集>/package.json` 不存在时，`start` 拒绝启动（exit 1），提示把入口文件所在的目录作为 `appDir` 传入；它在但读不了或解析不出时，默认加载器记一条告警，照常启动（一个插件都没有）。

解析结果作为 `host-paths` 服务（`@aalis/api-host-paths`）独占登记在根上，插件要定位安装集或数据目录时在 `uses` 里声明它，不读 `process.cwd()`（有 architecture 守卫）。它只给出宿主自己用的各处：`--init` 建出它们，位置如下。

```
<数据目录>/
  aalis.config.yaml            主配置，密钥字段只放引用
  secrets.yaml                 密钥的值（0600）
  logs/                        文件日志 latest.log
  run/                         实例锁；WebUI 服务的运行文件 webui.json（本机客户端连接用的地址与凭据）
```

数据目录下放插件数据的各处不归宿主：位置由提供存储的插件定，它激活时自己建。装着 `@aalis/plugin-storage-local` 时是：

```
<数据目录>/
  state/                       实例状态：数据库、向量库、会话、checkpoint、WebUI 凭据等
  state/plugins/               各插件的私有数据
  cache/                       缓存
  tmp/                         临时文件
  workspace/                   默认工作区：owner 本机默认工作区的真实文件夹；storage-local 缺省的 workspace 根指向它，触及的默认工作区取这个根
  places/                      聊天窗口各自的文件夹（places/<平台段>/<类型段>/<目标段>/，各段由窗口键转义而来），是 storage-local 的 places:/ 根，触及向它要
  self/                        存下来就会自己生效的内容：人设、技能等，各插件按目录名分开（如 self/persona、self/custom-skills）；self/custom-plugins 下是数据目录里的插件包，由 `@aalis/plugin-custom-plugins` 交给宿主装载
  attachments/                 会话收发与产生的附件，各会话一个目录
```

插件经 `@aalis/plugin-storage-local` 的根访问这两组目录：`state/` 是 `data:/`，`state/plugins/` 是 `pluginData:/`，`tmp/`、`cache/`、`places/`、`logs/`、`self/`、`attachments/` 分别是 `tmp:/`、`cache:/`、`places:/`、`logs:/`（`logs:/` 只读）、`self:/`、`attachments:/`；插件经 api-storage 的 `content` 取 `self:/<目录名>/`。各根的位置不能配置；`run/` 不经存储访问：实例锁归 runtime，运行文件 `webui.json` 归 WebUI 服务（见 [plugin-webui-server 的「运行文件」](../plugins/plugin-webui-server.md#运行文件)）；`workspace/` 是 `workspace:/`，默认工作区。见 [plugin-storage-local](../plugins/plugin-storage-local.md)。

`secrets.yaml` 是「键 → 值」的映射，存 schema 里 `secret: true` 的字段的值，`aalis.config.yaml` 里只写引用 `{ $secret: '<键>' }`。runtime 启动时读它并监听改动，把配置交给插件之前解析引用；直接写进 `aalis.config.yaml` 的明文在同步插件配置时被移进来；保存时先写它、再写主配置。引用的键不在里面时记一条错误，用 `parseConfig` 读配置的插件激活失败；悬空的引用经 host-config 的 `danglingSecrets()` 给出，诊断插件的检查 `config.secrets` 据它报出。键名、写入与清理规则见 [运行态与配置文档](../core/config.md#密钥配置)。这两个文件由 runtime 负责读写：经 storage 读写 `secrets.yaml`、改写 `aalis.config.yaml` 都会被拒绝（见 [plugin-storage-local 的「宿主控制文件」](../plugins/plugin-storage-local.md#宿主控制文件)）。

配置里写宿主文件路径的字段声明 `format: 'absolute-path'` 或 `'executable'`（见 `@aalis/schema-config`）：相对路径没有可靠的基准，一律不收。

## 实例锁

同一数据目录只许一个守护进程：没有锁时，手动在终端另行启动一个实例会与服务并存，每条消息回两遍。锁放在数据目录的 `run/` 里，文件名 `instance.<n>.lock`，代号 n 最大的那份是现行锁。

- **取锁**：先把完整内容写进临时文件，再 link 成下一个代号。link 在目标已存在时原子失败，同一代号只有一个进程拿得到，读到的锁内容也总是完整的；所以数据目录所在的文件系统要支持硬链接（exFAT、部分 SMB 挂载不行，启动时一行报错退出）。link 成功后再看一遍其余的代号（更低的与更高的）：还有活着的持有者就让出刚建的这一代并报占用。确认之后删掉这次核对过的更低代号的旧文件；核对之后才出现的不删，它可能是别的进程刚取的。
- **释放**：进程退出时删掉自己这一代，只在锁文件的内容仍是自己那份时才删，同名的锁可能已是别的实例的。
- **判活**：锁里记 pid、本次开机的标识（Linux 的 boot_id、macOS 的 kern.bootsessionuuid）、pid 命名空间（Linux）、进程启动标识（Linux 是 `/proc/<pid>/stat` 的启动滴答数，其它 POSIX 是 UTC 下的 `ps -o lstart=`）与交接令牌的哈希。这些都与墙上时钟无关，NTP 步进时钟、夏令时回拨都不影响判断。开机标识不同判残留；同一次开机里 pid 命名空间不同（另一个容器共用这个数据目录）判不了，按占用处理；pid 不在、或启动标识不同（pid 被复用）判残留。SIGKILL 或服务管理器超时强杀留下的锁，下次启动时按残留接手。容器部署有一处例外：同一次开机里容器被强杀（SIGKILL、OOM）后重启，新进程在另一个 pid 命名空间里，仍按占用处理，要手动删掉报错里点名的锁文件。实例锁只在同一台主机内有效：两台主机经网络盘共用一个数据目录时开机标识不同，互相按残留接手，挡不住，不要这样部署。
- **读不到启动标识时**只看 pid：Windows 上一律读不到；Linux 读 `/proc/<pid>/stat`，其它 POSIX 系统调 `ps`，读不出时同样只看 pid。强杀留下的锁、pid 又恰好被别的进程占用时，启动会一直报占用；确认没有实例在运行时删掉报错里点名的锁文件即可。
- **被占用**：打印占用者的 pid 与锁文件后以 1 退出，不碰正在用的日志。以 `--service` 启动（服务单元带上）时以 0 退出：配合 launchd 的 `KeepAlive={SuccessfulExit=false}`，不会每隔几秒被 launchd 重新启动、抢锁失败地循环。锁文件读不了（权限）时不猜它是残留，报错退出；名字对得上的不是普通文件（目录、命名管道等，不去读它），或内容不合规（字段缺了或类型不对）时按残留接手。
- **前台重启的交接**：取锁时生成一个随机令牌，锁里只记它的哈希。`/restart` 与市场更新引起的前台重启，把令牌经环境变量 `AALIS_LOCK_HANDOFF` 交给新进程；新进程看到锁里的哈希对得上就接手，并立即把它从环境里删掉，不让插件启动的子进程与侧车继承。旧进程停机没停完的那次重启不交令牌：它里面还有没关完的插件，退出之前锁还是它的。这时设的是 `AALIS_LOCK_WAIT`，新进程等旧进程放了锁再取：旧进程在退出的那一刻放（`start` 登记的 `exit` 监听里），这之后它不再跑异步代码，只剩排在 `start` 之后登记的 `exit` 监听。至多等 10 秒（按单调时钟计，这期间系统时钟被校正不影响），到时锁还被占着就照锁被占着处理。
- **服务形态的重启**：以 `--service` 运行时，`/restart` 与市场更新停掉 App 后以 75 退出，由服务管理器（launchd 的 KeepAlive、systemd 的 `Restart=on-failure`）启动新进程；输出断了（stdout、stderr 写出 EPIPE 或 EIO，如日志转发进程异常退出）同样停完以 75 退出；不自己启动新进程，否则它会脱离服务管理器的监管。服务形态下没有「新版启动失败就回滚」，市场更新照常退出并记一条说明。
- **只有 `start` 取锁**：自己组装 App 的宿主不经过这一步，需要时自行保证同一数据目录只启动一个实例。

## start 的装配顺序

0. **数据目录与安装集**：解析数据目录（见「数据目录」），处理 `--init`，没初始化就退出；没传插件加载器而安装集里没有 `package.json` 时也退出。
1. **实例锁**：取实例锁（见「实例锁」），被占用就退出。之后才装日志 sink、写日志：第二个实例不会把正在用的 `latest.log` 轮转走。
2. **文档与密钥**：`createFsYamlConfigProvider(<数据目录>/aalis.config.yaml, <config 日志器>)` 读 YAML，`createFsSecretsProvider(<数据目录>/secrets.yaml, <secrets 日志器>)` 读密钥，`createConfigStore(config, provider, secrets)` 建配置文档。任一文件写坏或读不了时一行报错退出（exit 1），报错不含文件内容。
3. **App**：`new App({ logger })`：logger 是接在 runtime 的日志中枢 `logHub` 上的 `DefaultLogger`（`@aalis/schema-log`），根 scope 是应用名，级别取自文档的 `logLevel`，按 `CORE_CONFIG_SCHEMA` 判定，没写的与不合法的（告警）用 `info`。随后记三行版本（自上而下：本包、core、内核；core 与内核自己不记版本，内核的版本从 core 的位置去找）。接着接上对初始化或关闭迟迟不结束的插件的点名（见上文停机等待上限之后的一段），先于任何插件登记。
4. **host-paths、host-logs、host-restart 与 host-config**：在根上独占提供 `host-paths`、`host-logs`（`createHostLogs`：历史读本轮的 `logs/latest.log`，实时接 runtime 的日志中枢 `logHub`）与 `host-restart`（`createHostRestart`，带 `--service` 时用服务形态的策略，否则用进程重生的策略）；然后 `installHostConfig(app, store, opts.configSync)`。文档里的服务偏好在全部提供者上线之前生效。
5. **加载政策**：`withPluginConfigSync(app, store, opts.configSync)` 建配置同步。
6. **发现**：`createPluginDiscovery(app, loader, store, <配置同步>)` 建发现驱动（加载器缺省 `createNodeModulesPluginLoader(<安装集>)`，外面包一层 `withPluginDirectories`，安装集之外的目录经它接上，见「安装集之外的插件目录」一节；配置同步经 `prepare` 挂上），`start` 以它的 `rescan`、`loaded`、`declaredProvides`、`loadFailure`、`reload`，加上接目录的 `addDirectory`，在根上独占提供 `plugin-source`；在 `loadAll()` 之前挂上终止信号与输出断开的处理器，并在根上独占提供走同一条停机的 `host-shutdown`，此后收到的都走完停机；`loadAll()` 整批登记全部插件，首批规范化的结果在登记前发起落盘一次（不等它写完），返回时该起的插件都起来过了；加载期间已受理重启或已开始停机的，不再往下走（不接热重载，也不在这里向父进程回报：进程重生的策略在接手的进程起来之后、退出之前回报），等重启或停机结束进程；否则 `alignConfigFile(app, store)` 把配置文件对齐到这时的说明。
7. **热重载**：`installConfigHotReload(app, store, discovery, opts.configSync)`，文件里新出现的后缀实例经发现驱动登记；应用开始停机之后到来的变更不再重载，宿主根清理时摘掉监听。

### 直接登记的实例

配置同步与热重载把在册的每个实例都当作配置文档里的一段来管。绕过发现驱动直接登记（`plugins.register`）的实例也在其中，登记方要照这套约定：

- 定义名照发现时对包名的要求写：不带 `:`，不是 `root`、空白，或 `__proto__` / `constructor` / `prototype`。实例 id 写成定义名（主实例），或 `定义名:后缀`（定义声明了 `reusable`）。core 与 runtime 都不查直接登记的定义名与 id。
- 配置以文档为准：下一次同步时它的配置换成文档里那一段，文档里没有段的按 schema 的默认值建段、写回文件。
- 交给 `plugins.register`、`plugins.reload` 的配置里名叫 `__proto__` / `constructor` / `prototype` 的键不生效：`App` 收下配置时逐层丢掉这三个键，与配置文档在读入与写入时、密钥文件读入的值与 `applyPluginConfig` 收下的提交一样。
- 后缀实例由文档里的段定义：文档里没有段的后缀实例，下一次热重载时被卸载。

要多跑一个实例，在配置文档里加 `name:suffix` 段，由宿主登记。

## 两种部署模型（同一套契约，两个加载器）

- **独立（纯 npm/pnpm）**：`npm create aalis@latest <dir>` 生成项目——`package.json` 含所选 @aalis 插件、
  `index.mjs`（`start({ name: 'Aalis', appDir: <项目目录> })`）与数据目录 `data/`。
  运行时 `createNodeModulesPluginLoader` 从项目的 `node_modules` 发现插件。
- **monorepo 自托管**：本仓库自身，入口 `src/index.ts` 以仓库根为安装集，从 `@aalis/runtime` 引入
  `createFsPluginLoader` 扫 `packages/`。`pnpm dev` 与从源码运行的实例都用仓库里的 `data/` 作数据目录（第一次先
  `pnpm dev --init`）。

## 安装集之外的插件目录

`plugin-source` 的 `addDirectory(dir, { shared })` 把安装集之外的一个目录接成插件来源：下面每个真实的子目录是一个插件包，认法与别处相同
（包清单的 `keywords` 含 `aalis-plugin`，入口按 `import()` 的规则解析）。`start` 自己不接任何目录；接哪个目录、哪些包
与宿主共用一份、什么时候对一遍由调用方定。数据目录的 `self/custom-plugins` 由 [`@aalis/plugin-custom-plugins`](../plugins/plugin-custom-plugins.md) 接上并监听。

- 发现时排在宿主的加载器交来的之后。同名的几份只加载头一份导入成了的，所以装进安装集的包导入成了时不会被目录里同名的包
  顶掉（它导入失败时照常导入目录里的）。目录里两个文件夹的包同名时，读目录时排在前面的那一份占住这个名字，不论它入口解不解
  得出、导入成不成：后面同名的不装，发现时记一条告警点名两个文件夹；对一遍时看的也是前面那一份。
- 目录里的包引一个包（包名或包名加子路径）时，调用方给的 `shared` 说共用的解析到宿主那一份：依次从安装集目录、宿主的
  加载器发现的各插件包目录解析，第一个解析得出的算数（契约包往往只是各插件的依赖，从安装集根上解析不到），都解析不到才
  从发起导入的模块照常解析。所以宿主解析得到的这样的包，目录里的插件自己不用装，装了也用不到，进程里仍只有宿主那一份；
  宿主各处都解析不到的，用的是插件自己装的那一份。别的依赖装在包自己的文件夹里。相对路径、包内别名与 Node 内置模块（带不带
  `node:` 都算）不问 `shared`。
- 只装真实路径落在这个目录里的模块：符号链接的子目录不收；入口、或这里的模块引的文件经符号链接落到目录之外的，导入失败并
  写明落到了哪。接目录的一方管得住往目录里写，管不住链接指向的地方。Node 内置模块与解析到宿主那一份的包不在此限。
- 只支持 ES 模块。
- 目录须已存在；同一个目录（按真实路径）已经接着时抛错。撤掉之后再接上同一个目录是新的一次：先前那一次导入的插件不算它
  装载的（还没登记的不再登记），旧句柄的 `remove()` 再调也不碰新接上的这一次。

`addDirectory` 接上时不装载，交回一个句柄。`sync()` 把目录里的插件包与已登记的对一遍，各遍依次做，第一遍当作上一遍什么都没有：

| 目录里 | 做什么 |
|---|---|
| 新出现的包解析得出入口，名字没有登记 | 热扫描一次（与 `plugin-source` 的 `rescan` 相同），装载并激活 |
| 包清单没写 `name` 的插件包新出现（解析得出入口）或变了 | 热扫描一次：这样的包装不上，发现记下拒载的原因 |
| 包变了，登记着的就是这一份 | 重新导入这一个（与 `plugin-source` 的 `reload` 相同），它的各实例重启，停用着的只换不起 |
| 这个名字在目录里认不出了（文件夹删了、包清单读不出、改了名字或不再带 `aalis-plugin`），在册的实例里有从这个目录装载的 | 卸下这个名字在册、从这个目录装载的各实例，卸的途中又登记上的接着卸，配置段留着；看的是此刻的登记，别处的热扫描装上的也算，别处正在导入、还没登记的导入落定后不登记 |
| 文件夹在但入口解析不出（没构建完） | 不动，入口出来后再比 |
| 名字被别处来的同名插件占着 | 不动 |

- 「包变了」看的是包清单，加上入口文件所在目录里（不进 `node_modules`）每个文件的路径、修改时间与大小：入口在 `dist/` 里的包，
  构建产物变了才算，改 `src/` 不算；入口就在包根的，整个包目录都算。
- 重新导入时包目录里的模块整份重新求值、读盘上现在的文件（CommonJS 模块先从 `require` 的缓存里删掉），但包清单的
  `imports`（`#` 打头的包内别名）改了映射、包里的符号链接改了指向、包目录里嵌着的私有依赖的包清单改了入口（`exports`、
  `main`）时，Node 仍沿用本进程第一次的解析结果。主包的包清单改了 `type` 也不生效，Node 记着每个文件按哪种模块格式加载。
  CommonJS 模块里用动态 `import()` 或 `require()` 引的包内 ES 模块仍是上一次的那一份。发起导入的 CommonJS 模块的地址上
  不带这一代的代号，宿主认不出它属于哪一代。上述改动要在重启后才生效。
- 装载、重新导入或卸下失败只记一条错误日志，`sync()` 不拒绝，之后照常对。开始停机之后、`remove()` 之后调的不对，当场兑现。
- `remove()` 当即摘掉目录（之后的发现不再看它，它的模块解析钩子注销），卸下调用之后在册的、定义出自这次接上的目录的各实例：
  卸的途中又有这样的实例登记上的（如热扫描从还在册的定义登记后缀实例）接着卸，resolve 时注册表里没有这样的实例。
  已经导入、还没登记的不再登记：发现驱动在登记前问加载器这份定义的来源撤掉了没有（加载器的 `stale`）。所以不等在途的
  那一遍。宿主开始停机之后调的不等，当场兑现，那些实例由停机关掉：接目录的一方常在自己的清理里等 `remove()`，停机又等
  这个清理，等停机就互相卡住。

## 怎么为别的环境写宿主

core 的 `App` 构造只接收宿主的 `logger`（必给），插件发现、配置文档与重启都不经它注入。
`start` 按配置文件的 `logLevel` 造 logger（改了要重启）。
`@aalis/runtime` 的包入口会引入 Node 模块，非 Node 宿主不能用它。不依赖平台的宿主件（上面第二张表）都在 `@aalis/core`，
接上该环境自己的两样实现就能用；不用它们、自己编排的宿主照下面两条的后半做：

- **插件加载器**（`PluginLoader`）：回答到哪里找插件、怎么导入（例：Deno 用 import map、无 node_modules；浏览器打包成静态插件表），
  交给 `createPluginDiscovery`。发现驱动把定义连同各实例的配置与禁用标记逐个交给 `app.plugins.register(definition, config?, instanceId?, { disabled? })`。
  连着登记的各自起，依赖方等它 required 的服务有人发布之后再起，与登记的先后无关（见 [插件管理](../core/plugin.md) 的 `register`）。`@aalis/plugin-events`、`@aalis/plugin-hooks` 与
  `@aalis/plugin-contributions` 一并登记。
- **配置文档的持久化**（`ConfigProvider`，要把密钥拆出文档时另给 `SecretProvider`）：`App` 只持运行态（各实例的配置、禁用态、服务偏好），
  文档的读写与落盘由宿主负责（例：浏览器配置走 fetch / IndexedDB），交给 `createConfigStore`。交给 `App` 的配置原样生效，schema 默认值怎样并进去见
  [运行态与配置文档](../core/config.md) 的「宿主的做法」。
  文档里的服务偏好经根绑定的 `services.use.prefer` 应用（全局偏好与给 `{ for }` 的本插件偏好），放在登记插件之前。schema 里 `secret: true` 的字段存在哪由宿主定：
  Node 宿主存进 `secrets.yaml`、文档里只留引用，交给 `App` 之前解析回原值；不做这一层的宿主把值以明文留在文档里，
  插件读取的方式不变。

六项宿主服务都经根绑定 `app.bind({ provide })` 登记：

- `hostPaths`（`@aalis/api-host-paths`）：数据目录与安装集的绝对路径。`@aalis/plugin-storage-local` 与
  `@aalis/plugin-package-manager` 以 required 声明它，不提供时两者停在 pending；WebUI 以 `optional` 声明，
  缺席时市场与系统组件接口返回 503，也发现不到前端。
- `hostLogs`（`@aalis/api-host-logs`）：要让插件读日志流时提供（WebUI 的日志页以 `optional` 声明，缺席时日志历史接口返回 503、没有实时推送）。
- `hostConfig`（`@aalis/core`）：要让管理类插件读写配置文档时提供。
- `pluginSource`（`@aalis/core`）：能在运行中重新发现插件时提供。
- `hostRestart`（`@aalis/api-host-restart`）：宿主能重启时提供（例：浏览器里「重启」改为重建实例）。不提供时 `/restart` 指令与 WebUI 的重启按钮回报失败，市场更新照常装好、回执写明不会自动重启。
- `hostShutdown`（`@aalis/api-host-shutdown`）：插件能请宿主关机时提供。不提供时 `/shutdown` 指令回报失败。

`hostPaths` 与 `hostConfig` 都要在登记任何插件之前就位，顺序为先提供 `hostPaths`，再 `installHostConfig`。
后五项不提供时，以 `optional` 声明它们的插件自行降级：市场视同没有新插件，WebUI 读写配置文档与扫描插件的接口返回 503。

在此之上再写一个等价的 `startXxx`。**core 与各插件契约不变**：这正是把 runtime 单独成包的目的。
