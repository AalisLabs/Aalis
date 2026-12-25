# @aalis/runtime —— 独立部署运行时（Node 宿主层）

## 它是什么

Aalis 把「通用的」和「Node 专有的」分开：

- **`@aalis/core`** = **通用运行层**，环境无关。内核（`@aalis/kernel`）之上是 `App`（各实例的配置与日志器）和宿主的装配 `createHost`（见 [宿主的装配](../core/host.md)）：
  配置文档与 `host-config` 服务、配置同步与热重载、插件发现、点出慢插件、停机与重启的受理、读日志的交接。不碰 I/O、不读 `process.env`、不知道 node_modules，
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
| `start(opts)` | **一行启动**：解析数据目录 → 读数据目录里的 `aalis.config.yaml` 与 `secrets.yaml` → 经 `@aalis/core` 的 `createHost` 装出实例并接上宿主路径 → 挂 SIGINT/SIGTERM/SIGHUP 优雅退出（SIGHUP 即关掉所在的终端；stdout、stderr 写出错 EIO 或 EPIPE 时同样停机，respawn 出来的后代关掉终端时收不到 SIGHUP、靠这一条；写已挂断的终端出错不打断停机；头一个 SIGINT 到时在 stderr 提示改按 Ctrl+\ 当场退出，SIGQUIT 不接）→ 从安装集的 `node_modules` 发现并登记已装插件，等该起的插件都起来过（没有正在初始化的插件）；另有进程级重生。返回 `App`。数据目录见「数据目录」一节，装配顺序见「start 的装配顺序」。 |
| `createNodeModulesPluginLoader(appDir)` | **独立部署**插件加载器：读安装集（绝对路径）`package.json` 的 `dependencies`+`optionalDependencies`，按 `@aalis/core` 的 `declaresPlugin`（**唯一标准：`keywords` 含 `aalis-plugin`**；契约 `aalis-api`/客户端 `aalis-interface`/核心 `aalis-core`/工具链 `aalis-runtime`/工具库 `aalis-util` 因不带该词自然排除）发现并动态 import。包目录按 `node_modules` 逐级上溯定位，入口按 `import()` 的规则解析（`exports` 取 `"."` 的 import 条件目标，没有 `exports` 时按 `main`）。 |
| `createFsPluginLoader(packagesDir)` | **monorepo 自托管**加载器：扫给定的 packages 目录（绝对路径，本仓库入口传 `<仓库>/packages`），复用同一 `aalis-plugin` 纯关键词正向门，入口与 node_modules 加载器同一份解析。目录读不了（不存在、不是目录、没有权限）时告警、带上系统给的原因，当作一个包也没有。 |
| `createFsYamlConfigProvider(configPath, logger)` | 文件系统 + YAML 配置 provider（`configPath` 为绝对路径，读写与监听中的告警记在 `logger` 上；返回 `{config, provider}`，交给 `createHost` 的 `config`；`config` 是文件里读到的那一份，缺的键由配置文档补，文件不存在时告警、交回空的一份）。保存时重新生成文件：键上方的整行注释按交来的说明写，盘上那一份里各键的次序与写在行尾的注释留着，别的整行注释不保留（例外与不写进文件的键见 [配置系统](../core/config.md) 的「配置文件里的注释」）；生成的文本与盘上相同时不重写。有尚未生效的外部修改时拒写，provider 另带 `assertSavable` 供宿主写密钥文件之前先问会不会拒写。 |
| `createFsSecretsProvider(secretsPath, logger)` | 文件系统 + YAML 密钥存储（`secretsPath` 为绝对路径，`start` 传数据目录里的 `secrets.yaml`，告警记在 `logger` 上；返回 `{values, provider, label}`，作为 `createHost` 的 `config.secrets`，`label` 是文件名，报错、日志与配置说明里说到密钥存储时用它）。读写、拒写与监听同配置文件，另有五处不同：文件不存在时按空映射处理、第一次保存时建出；运行中改成空文件或只剩注释时按空映射处理；临时文件一律以 0600 创建；每次保存按交来的键值整份重新生成，不沿用盘上那一份：手写的注释（行尾注释也算）不保留，键按交来的次序写；生成的文本与盘上相同时也照写，顺带把权限位收回 0600（配置文件这种情况不重写）。类型 `SecretProvider`、`SecretStoreInit` 由 `@aalis/core` 导出。 |
| `parseHostArgs` / `resolveDataDir` / `derivePaths` / `isDataDirInitialized` / `initDataDir` | 数据目录的解析、路径派生与初始化（见「数据目录」）。启动参数有误时，`parseHostArgs` 或 `resolveDataDir` 抛 `HostArgsError`；目录已初始化或不是空的时，`initDataDir` 也抛它。`derivePaths` 不检查参数，`start` 已校验应用名，`resolveDataDir` 已校验部署目录并把数据目录解析成绝对路径。 |
| `createProcessRespawnStrategy({ name, cwd })` | 进程级重启策略（子进程重生：新进程沿用本进程的可执行文件、node 层参数与脚本参数，入口是 `.ts` 时也一样；打到终端的提示以 `[<name>]` 打头，`name` 是应用名）。随每次重启交来的 `signal`（见 [宿主的装配](../core/host.md) 的「重启」）在宿主受理停机时断开（终止信号、输出断开与插件经 `host-shutdown` 请求的都算）：重启途中断开的，还没启动新进程就不再启动，已启动、本进程还在等它报就绪的让它停下（给它的进程组发 SIGTERM；Windows 上是强制结束），进程由那次停机结束，不等新进程退出：它在后台停下，这期间还占着实例锁；回滚途中断开的，还原与重装照常做完，做完不再启动旧版，`start` 的那次停机等策略返回才退出。数据目录交出去之后才断开的不算打断，后继进程照常接手，本进程同样由那次停机结束：新进程报了就绪或等到了时限之后，以及不等就绪就退出的两处（停机没停完的那次重启、回滚之后重新启动旧版）启动了后继进程之后。停机之后、启动新进程之前等可选的 `beforeExit` 落定（出错时记一条、照样往下走）：`start` 在这里把文件日志写完，新进程一起来就轮转日志，旧一轮的尾声要先写进去。停完了、就要带着 `env` 启动新进程时调一次可选的 `beforeHandoff`，等它落定才启动（出错时记一条、照样启动；等的途中宿主开始了停机的不再启动）：`start` 在这里放开日志文件（见下文文件日志一段）；停完时已被停机打断的与停机没停完的不调。新进程没启动起来有三种来路，同样处理（有回滚凭据就回滚）：就绪前退出、操作系统没建出进程、`spawn` 当场抛错。等新进程报就绪至多等可选的 `readyTimeoutMs`（缺省 30 秒），到时按接手成功处理、本进程退出：此后新进程没报过就绪就退出的，不再回滚。回滚时的依赖重装命令自成进程组、标准输入不接终端，在终端按 Ctrl+C 打断不了它。本进程自己也是重启出来的、启动途中又受理了重启时，把数据目录交给了一个已经建出来的后继进程（接手的进程起来了，或回滚之后建出了旧版进程）就在退出之前向上一代报就绪；没有后继进程的各种结局不报。宿主这时已经在停的（如回滚的重装途中要停、重装又失败）由那次停机结束进程，`start` 在它的退出之前报：有意的停机不是新版起不来。策略结束进程经可选的 `exit`（不给时跑完退出钩子就结束；macOS 与 Linux 上还有文件读写没返回的，再等 1 秒把进程换掉，退出码不变）：`start` 在致命错误的收尾已经开始时不退出，进程由那次收尾写完崩溃记录后结束。交接途中（从启动新进程起，到新进程起来了，或没起来而回滚做完）本进程出了没人接的异常的，等交接有了结果再以 1 退出，后继进程起来了的照样先向上一代报就绪：交回的策略另带 `handoff()`（交接有了结果就兑现，不拒绝；还没开始交接时交回 undefined），`start` 在致命错误的收尾里、退出之前等它。其中有时限的只有等新进程报就绪那一段（`readyTimeoutMs`），回滚的重装、向上一代发送的落定没有。交来的 `stop` 没停完（交回 false 或抛错）时，本进程里还有没关完的插件，不与新进程并存：启动新进程，等操作系统建出它就退出（建不出的写一句原因、以 1 退出），不等它报就绪，新进程起不来也不回滚；这时交给新进程的是可选的 `unstoppedEnv`、不是 `env`（实例锁不当场交出去，见下文「前台重启的交接」）。 |
| `createServiceRestartStrategy(hooks)` / `SERVICE_RESTART_EXIT_CODE` | 服务形态的重启策略：停掉 App 后以 75 退出，由服务管理器重新启动进程（见「实例锁」的服务形态重启）。`hooks.name` 是应用名，打到终端的提示以 `[<name>]` 打头。`hooks.beforeExit` 在退出前等到落定（被拒时记一条、照样退出），`start` 在这里把文件日志写完；交来的 `signal` 同上，退出之前断开了就不以 75 退出。 |

装配的先后、停机与重启的受理、读日志的交接不在本包：`start` 把上面的 Node 实现作为平台项交给 `@aalis/core` 的 `createHost`，见 [宿主的装配](../core/host.md)。插件发现的规则见 [插件来源契约](../core/plugin-source.md)。

加载器契约 `PluginLoader`（`discover` / `load` / 可选的 `reload` 与 `stale`）由 `@aalis/core` 导出。`discover`、`load`、`reload` 各多收一个 `Logger`（App 日志器下的 `loader` 子日志器）；`stale(definition)` 回答一份导入出来的定义的来源是不是已经撤掉，登记主实例、给在册的每个实例换上之前各问一次，撤掉了的不登记、不换上。

两种重启都沿用原来的环境变量：前台重启的新进程继承当前进程的环境，服务形态由服务管理器按服务配置里的环境重新启动进程，都不重读 shell 的配置。改了环境变量要从改过的环境重新启动 Aalis：前台运行的先停掉，再从新开的终端启动；服务形态改了服务配置要让服务管理器重新载入（launchd 先 `bootout` 再 `bootstrap`，systemd 先 `daemon-reload` 再 `restart`）。这样重启不会丢掉启动时在命令前临时给的变量，也不与服务管理器给的环境冲突。

`start` 的 `opts`：`name`（应用给自己的名字，必填，见「应用名」）、`appDir`（安装集，即部署目录，绝对路径，必填；数据目录缺省在它下面；这两项不传时在解析数据目录之前报错并以 2 退出）、`pluginLoader`、`consoleSink` / `fileLog`（默认开）、`argv`（默认 `process.argv.slice(2)`）、`configSync`。

停机的等待上限是配置文档的顶层键 `stopTimeoutSeconds`，管理界面的系统设置里能改。它由 `@aalis/core` 的 `createHost` 计，取值、何时读、到时记什么见 [宿主的装配](../core/host.md) 的停机一节。Node 宿主上终止信号、输出断开、插件请求的关机（`host-shutdown`）引起的停机与重启（`host-restart`）都走它；到时照常写完日志、退出进程。重启的照常换新进程：服务形态的以 75 退出，进程重生的见上表 `createProcessRespawnStrategy` 一行。

插件的初始化或关闭迟迟不结束时的点名同样由 `createHost` 做，规则见 [宿主的装配](../core/host.md)。

打到终端的日志（`consoleSink: false` 时只打 warn 及以上，打到 stderr）里，正文与来源中的控制字符写成 `\xNN`，换行与制表符照原样：日志可以带着聊天内容这类外面来的文字，其中的转义序列不交给终端执行。没人接的异常与拒绝打到终端的原因同样处理。

文件日志写数据目录的 `logs/latest.log`，`fileLog: false` 关掉。启动时先轮转旧日志：上一轮的改名为
`latest.1.log`（编号插在扩展名前），已有的依次后移，保留 5 份，更早的删除。每次守护进程启动都算一轮，
`/restart`、市场更新引起的重启与更新失败后的回滚重启也各算一轮。轮转失败不影响启动：照旧覆盖写
`latest.log`，并记一条告警写明原因。不接在原内容后面写，是因为一个文件只装一轮、seq 随文件位置单调递增，
WebUI 的历史分页依赖这一点。前台重启把数据目录交给新进程时，旧进程先放开这个文件、等排着的写完才启动新进程，之后不再写它：它还在等新进程报就绪的那一段里记的日志与崩溃记录只打到终端。没人接的异常与拒绝收尾时也先放开它、等排着的写完，再把崩溃记录同步追加进去：崩溃记录是这个文件的最后一条，这之后记的日志只打到终端。停机或重启途中出的也一样，那次停机、重启的退出让给这次收尾，进程以 1 结束。运行中写不进去（磁盘满、目录被删）时记一条 error 点出日志文件与错误码，这期间的日志不在文件里；同一种失败只记一次。

每个插件实例登记之前当场同步它的配置，`aalis.config.yaml` 与 `secrets.yaml` 的外部修改经热重载生效，两样都在 `createHost` 里，规则见 [运行态与配置文档](../core/config.md) 的「宿主的做法」；`configSync.trimUnknownFields: false` 可保留未知字段。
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

数据目录装着一个实例的全部状态：配置、密钥、数据库、日志、人设卡、技能、默认工作区。它缺省放在部署目录（安装集 `appDir`）里，不在用户主目录下：没另行指定时，一个部署的配置、数据与日志都在它自己的目录里。runtime 在启动时解析一次，之后不变；`start` 不切换 cwd。覆盖顺序：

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

数据目录没有初始化（里面没有 `aalis.config.yaml`）就拒绝启动，只提示怎样初始化，不会静默创建一个空的家；数据目录进不去（如没有搜索权限）时报出是哪个目录与系统给的原因后退出，不说成没初始化。在启动命令里加上 `--init` 运行一次即可初始化：建目录（0700）、建宿主自己用的子目录（`logs`、`run`）、写空的 `secrets.yaml` 与默认的 `aalis.config.yaml`（0600），然后退出；主配置最后写，它是初始化的判据：每次初始化在数据目录里另建一个只属于这一次的临时目录（名字以 `.init-` 打头），主配置在里面写完，再以「不存在才建」的硬链接发布成主配置，不论成败都删掉这个临时目录。写到一半断了（磁盘写满、进程被杀）不会留下半个主配置；两次 `--init` 交叠时，后做完的一次报已初始化，不盖掉先做完的那一份。默认配置只有日志级别与空的插件段，不写平台档，与 `npm create aalis` 生成的一致：工具分组哪一层都没设时，在本机（WebUI、终端）建的会话开全部分组，别的会话不开（plugin-tools 按根会话的创建来源判，见 [plugin-tools](../plugins/plugin-tools.md)）。不写语言列表：`--init` 不看系统语言，装了 `@aalis/plugin-i18n` 时按它的默认英文显示，要改在设置里改。目标目录已存在时，里面只能有 `--init` 自己会建的条目（上次初始化中途失败留下的：`logs`、`run`、`secrets.yaml`、名字以 `.init-` 打头的临时目录）与 macOS 的 `.DS_Store`，有其它内容（包括已初始化的数据目录里的 `aalis.config.yaml`，以及主配置不在了的数据目录里 `state`、`self` 这类放插件数据的目录）就拒绝，不覆盖任何文件；已有的 `secrets.yaml` 保留，权限收紧为 0600；已有的 `.init-` 临时目录留着不删，也不沿用。名字相同、类型不对的（`logs`、`run` 不是目录，`secrets.yaml` 不是文件，这三样是符号链接的看它指向的；`.DS_Store` 不是文件）不算数，同样按有其它内容拒绝，目录与它们的权限都不改。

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

`secrets.yaml` 是「键 → 值」的映射，存 schema 里 `secret: true` 的字段的值，`aalis.config.yaml` 里只写引用 `{ $secret: '<键>' }`。runtime 启动时读它并监听改动，把配置交给插件之前解析引用；直接写进 `aalis.config.yaml` 的明文在同步插件配置时被移进来；保存时先写它、再写主配置。引用的键在里面没有值时记一条错误，插件激活失败，或只停用要它的那一项，缺的键由宿主补一条空的等人填；悬空的引用经 host-config 的 `danglingSecrets()` 给出，诊断插件的检查 `config.secrets` 据它报出。键名、写入与清理规则见 [运行态与配置文档](../core/config.md#密钥配置)。这两个文件由 runtime 负责读写：经存储地址读写 `secrets.yaml`、改写 `aalis.config.yaml` 都会被拒绝（见 [plugin-storage-local 的「宿主控制文件」](../plugins/plugin-storage-local.md#宿主控制文件)）；文件工具经本机文件视图碰它们按触及凭据判。

配置里写宿主文件路径的字段声明 `format: 'absolute-path'` 或 `'executable'`（见 `@aalis/schema-config`）：相对路径没有可靠的基准，一律不收。

## 实例锁

同一数据目录只许一个守护进程：没有锁时，手动在终端另行启动一个实例会与服务并存，每条消息回两遍。锁放在数据目录的 `run/` 里，文件名 `instance.<n>.lock`，代号 n 最大的那份是现行锁。

- **取锁**：先把完整内容写进临时文件，再 link 成下一个代号。link 在目标已存在时原子失败，同一代号只有一个进程拿得到，读到的锁内容也总是完整的；所以数据目录所在的文件系统要支持硬链接（exFAT、部分 SMB 挂载不行，启动时一行报错退出）。link 成功后再看一遍其余的代号（更低的与更高的）：还有活着的持有者就让出刚建的这一代并报占用。确认之后删掉这次核对过的更低代号的旧文件；核对之后才出现的不删，它可能是别的进程刚取的。
- **释放**：进程退出时删掉自己这一代，只在锁文件的内容仍是自己那份时才删，同名的锁可能已是别的实例的。
- **判活**：锁里记 pid、本次开机的标识（Linux 的 boot_id、macOS 的 kern.bootsessionuuid）、pid 命名空间（Linux）、进程启动标识（Linux 是 `/proc/<pid>/stat` 的启动滴答数，其它 POSIX 是 UTC 下的 `ps -o lstart=`）与交接令牌的哈希。这些都与墙上时钟无关，NTP 步进时钟、夏令时回拨都不影响判断。开机标识不同判残留；同一次开机里 pid 命名空间不同（另一个容器共用这个数据目录）判不了，按占用处理；pid 不在、或启动标识不同（pid 被复用）判残留。SIGKILL 或服务管理器超时强杀留下的锁，下次启动时按残留接手。容器部署有一处例外：同一次开机里容器被强杀（SIGKILL、OOM）后重启，新进程在另一个 pid 命名空间里，仍按占用处理，要手动删掉报错里点名的锁文件；官方镜像不用，它的入口脚本占住卷之后把留下的锁删掉（见[用 Docker 运行](../guide/docker.md)）。实例锁只在同一台主机内有效：两台主机经网络盘共用一个数据目录时开机标识不同，互相按残留接手，挡不住，不要这样部署。
- **读不到启动标识时**只看 pid：Windows 上一律读不到，Linux 与其它 POSIX 系统上读不出时也一样。强杀留下的锁、pid 又恰好被别的进程占用时，启动会一直报占用；确认没有实例在运行时删掉报错里点名的锁文件即可。
- **被占用**：打印占用者的 pid 与锁文件后以 1 退出，不碰正在用的日志。以 `--service` 启动（服务单元带上）时以 0 退出：配合 launchd 的 `KeepAlive={SuccessfulExit=false}`，不会每隔几秒被 launchd 重新启动、抢锁失败地循环。锁文件读不了（权限）时不猜它是残留，报错退出；名字对得上的不是普通文件（目录、命名管道等，不去读它），或内容不合规（字段缺了或类型不对）时按残留接手。
- **前台重启的交接**：取锁时生成一个随机令牌，锁里只记它的哈希。`/restart` 与市场更新引起的前台重启，把令牌经环境变量 `AALIS_LOCK_HANDOFF` 交给新进程；新进程一读到令牌就把它从环境里删掉（不让插件启动的子进程与侧车继承），再拿读到的值取锁，锁里的哈希对得上就接手。旧进程停机没停完的那次重启不交令牌：它里面还有没关完的插件，退出之前锁还是它的。这时设的是 `AALIS_LOCK_WAIT`，新进程等旧进程放了锁再取：旧进程在退出的那一刻放（`start` 登记的 `exit` 监听里），这之后它不再跑异步代码，只剩排在 `start` 之后登记的 `exit` 监听。至多等 10 秒（按单调时钟计，这期间系统时钟被校正不影响），到时锁还被占着就照锁被占着处理。
- **服务形态的重启**：以 `--service` 运行时，`/restart` 与市场更新停掉 App 后以 75 退出，由服务管理器（launchd 的 KeepAlive、systemd 的 `Restart=on-failure`）启动新进程；输出断了（stdout、stderr 写出 EPIPE 或 EIO，如日志转发进程异常退出）同样停完以 75 退出；不自己启动新进程，否则它会脱离服务管理器的监管。服务形态下没有「新版启动失败就回滚」，市场更新照常退出并记一条说明。
- **只有 `start` 取锁**：自己组装 App 的宿主不经过这一步，需要时自行保证同一数据目录只启动一个实例。

## start 的装配顺序

0. **数据目录与安装集**：解析数据目录（见「数据目录」），处理 `--init`，没初始化就退出；没传插件加载器而安装集里没有 `package.json` 时也退出。
1. **实例锁**：取实例锁（见「实例锁」），被占用就退出。之后才装日志 sink、写日志：第二个实例不会把正在用的 `latest.log` 轮转走。
2. **文档与密钥**：`createFsYamlConfigProvider(<数据目录>/aalis.config.yaml, <config 日志器>)` 读 YAML，`createFsSecretsProvider(<数据目录>/secrets.yaml, <secrets 日志器>)` 读密钥。任一文件写坏或读不了时一行报错退出（exit 1），报错不含文件内容。这两个日志器在 `App` 的日志器建出来之前就要用，级别固定为 `info`。
3. **装出实例**：把 Node 的实现作为平台项交给 `@aalis/core` 的 `createHost`，装配的先后见 [宿主的装配](../core/host.md)：
   - `config`：上一步读到的文档、provider 与密钥存储。文档的形状不对（如插件配置段不是映射）时同样一行报错退出。
   - `logger`：接在 runtime 的日志中枢 `logHub` 上的 `DefaultLogger`（`@aalis/schema-log`），根 scope 是应用名，级别是交来的 `logLevel`。
   - `loader`：缺省 `createNodeModulesPluginLoader(<安装集>)`，外面包一层 `withPluginDirectories`，安装集之外的目录经它接上（见「安装集之外的插件目录」一节）；`addDirectory` 接的就是这一层。传入的加载器没有 `reload` 时这一层也没有，`plugin-source` 不带换代码的 `reload`。
   - `configSync`：`opts.configSync`。
   - `logs`：实时接 `logHub`，历史读本轮的 `logs/latest.log`。
   - `restart`：带 `--service` 时用服务形态的策略，否则用进程重生的策略。
   - `exit`：写完日志，以 0 退出。

   `createHost` 返回后记三行版本（自上而下：本包、core、内核；core 与内核自己不记版本，内核的版本从 core 的位置去找），再在根上独占提供 `host-paths`。
4. **信号**：挂上终止信号与输出断开的处理器：都调 `Host.shutdown()`，停机落定后写完日志退出。在冷启动之前挂上，此后收到的都走完停机。
5. **冷启动**：`Host.start()` 接上配置的热重载、登记首批插件并等它们起来过、发起一次保存把配置文件对齐到这时的说明（各步见 [宿主的装配](../core/host.md) 的「冷启动」）。加载期间已受理重启或已开始停机的交回 `false`，`start` 不再往下走（不在这里向父进程回报：受理了重启的，进程重生的策略在接手的进程起来之后、退出之前回报；被停机停下的，那次停机在退出之前回报，父进程不把这次有意的停机当成新版起不来、不回滚），等重启或停机结束进程。致命错误的收尾已经开始的同样不再往下走，也不回报：父进程还在等它报就绪、带着回滚凭据的照常回滚（宿主也已开始停机的，那次收尾在退出之前回报；已受理的重启交接成了的，策略照样回报，见上面 `createProcessRespawnStrategy` 一项）。
6. **回报就绪**：本进程是重启出来的，就向父进程回报就绪。返回 `App`。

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
  宿主各处都解析不到的，用的是插件自己装的那一份。别的依赖装在包自己的文件夹里。一个接着的目录套着另一个时，里层目录里的
  模块只按接里层时给的 `shared` 走，外层的不管它。相对路径、包内别名与 Node 内置模块（带不带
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
  `imports`（`#` 打头的包内别名）改了映射、包里的模块经包名引自己而 `exports` 里那个子路径改了映射、包里的符号链接改了
  指向、包目录里嵌着的私有依赖的包清单改了入口（`exports`、`main`）、CommonJS 模块里省了扩展名的 `require('./part')` 该取的文件换了（如包里多了更优先的同名文件）时，Node 仍沿用本进程第一次的解析结果。主包的包清单改了 `type` 也不生效，Node 记着每个文件按哪种模块格式加载。入口所在的目录是指到包目录之外的符号链接时，入口文件本身重新求值，它引的那个目录里的别的模块按包目录之外的算，仍是上一次的那一份。
  CommonJS 模块里用动态 `import()` 引的包内模块（ES 模块与 CommonJS 模块都是）、用 `require()` 引的包内 ES 模块仍是上一次的那一份。发起导入的 CommonJS 模块的地址上
  不带这一代的代号，宿主认不出它属于哪一代。上述改动要在重启后才生效。
- 装载、重新导入或卸下失败只记日志，`sync()` 不拒绝，之后照常对。开始停机之后、`remove()` 之后调的不对，当场兑现。
- `remove()` 当即摘掉目录（之后的发现不再看它，它的模块解析钩子注销），卸下调用之后在册的、定义出自这次接上的目录的各实例：
  卸的途中又有这样的实例登记上的（如热扫描从还在册的定义登记后缀实例）接着卸，resolve 时注册表里没有这样的实例。
  已经导入、还没登记的不再登记：发现驱动在登记前问加载器这份定义的来源撤掉了没有（加载器的 `stale`）。所以不等在途的
  那一遍。同一个目录随即又接上的，新句柄的第一遍等先前的都卸完再对。宿主开始停机之后调的不等，当场兑现，那些实例由
  停机关掉。

## 怎么为别的环境写宿主

`@aalis/runtime` 的包入口会引入 Node 模块，非 Node 宿主不能用它。装配的先后、停机与重启的受理、读日志的交接都在 `@aalis/core` 的
`createHost`，不依赖平台：给出该环境自己的平台项（`HostPlatform`，见 [宿主的装配](../core/host.md)）就能用。

- **日志器**（`logger(level)`，必给）：级别、去处与时钟都是它的事。`start` 按配置文件的 `logLevel` 造（改了要重启）。
- **插件加载器**（`loader`，必给，类型 `PluginLoader`）：回答到哪里找插件、怎么导入（例：Deno 用 import map、无 node_modules；浏览器打包成静态插件表）。
  定义连同各实例的配置与停用标记逐个交给 `app.plugins.register`；连着登记的各自起，依赖方等它 required 的服务有人发布之后再起，
  与登记的先后无关（见 [插件管理](../core/plugin.md) 的 `register`）。`@aalis/plugin-events`、`@aalis/plugin-hooks` 与
  `@aalis/plugin-contributions` 一并交出。
- **配置文档的持久化**（`config.provider`，类型 `ConfigProvider`；要把密钥拆出文档时另给 `config.secrets`）：例：浏览器配置走 fetch / IndexedDB。
  不给 `provider` 时文档只在内存里。schema 里 `secret: true` 的字段存在哪由宿主定：Node 宿主存进 `secrets.yaml`、文档里只留引用，
  交给 `App` 之前解析回原值；不给密钥存储的宿主把值以明文留在文档里，插件读取的方式不变。
- **读日志、重启、关机**（`logs`、`restart`、`exit`）：各对应下面的一项服务。

`createHost` 总在根上独占提供 `hostConfig` 与 `pluginSource`；平台给了对应的项时另有下面三项，不给时以 `optional` 声明它们的插件自行降级：

- `hostLogs`（`logs`）：WebUI 的日志页以 `optional` 声明，缺席时日志历史接口返回 503、没有实时推送。
- `hostRestart`（`restart`）：宿主能重启时给（例：浏览器里「重启」改为重建实例）。缺席时 `/restart` 指令与 WebUI 的重启按钮回报失败，市场更新照常装好、回执写明不会自动重启。
- `hostShutdown`（`exit`）：插件能请宿主关机时给。缺席时 `/shutdown` 指令回报失败。

`hostPaths`（`@aalis/api-host-paths`：数据目录与安装集的绝对路径）不归 `createHost`：有文件系统的宿主在调 `Host.start()` 之前经
`host.app.bind({ provide })` 提供。`@aalis/plugin-storage-local` 与 `@aalis/plugin-package-manager` 以 required 声明它，不提供时两者停在
pending；WebUI 以 `optional` 声明，缺席时市场接口返回 503，也发现不到前端。

不经 `createHost`、自己编排的宿主用 `App` 的公开 API：`new App({ logger })`、`app.bind`、
`app.plugins.register(definition, config?, instanceId?, { disabled? })`。文档里的服务偏好经根绑定的 `services.use.prefer` 应用
（全局偏好与给 `{ for }` 的本插件偏好），放在登记插件之前；交给 `App` 的配置原样生效，schema 默认值须深合并进去。这样的宿主不提供
`hostConfig`、`pluginSource` 时，以 `optional` 声明它们的插件自行降级：市场视同没有新插件，WebUI 读写配置文档与扫描插件的接口返回 503。

在此之上再写一个等价的 `startXxx`。**core 与各插件契约不变**：这正是把 runtime 单独成包的目的。
