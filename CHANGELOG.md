# Changelog

本文件只记录**破坏性变更与看得到的行为变化**，写改了什么，不写旧项目的升级步骤。逐包的完整改动见 git 历史。

版本号语义：core 在 1.0 之前，次版本（`0.x.0`）可含破坏性变更并在此列出；
补丁版本（`0.x.y`）只做修复与加法。1.0 之后按标准 semver，稳定性条款见
[`docs/design/kernel-contract.md`](docs/design/kernel-contract.md)。

---

## 未发布

- @aalis/runtime（破坏性）：`aalis.config.yaml` 与 `secrets.yaml` 里 YAML 认不出的标签（`!xxx`；没加引号、以 `!` 开头的值就是）按文件格式有误处理：启动时拒绝启动，运行中这次变更不生效、之后的保存拒写，报错给错误码 `TAG_RESOLVE_FAILED` 与行列，不带原文。原先只记一条警告、照读（丢掉标签，后面没写值的读成空串），宿主下一次保存就把文件里的原文换成读到的值。要当字符串的值加上引号。
- @aalis/runtime（破坏性）：`aalis.config.yaml` 与 `secrets.yaml` 里映射的键照字面读成字符串：没加引号的 `4.10`、`007`、`0x10`、`1e3`、`~` 就是这几个名字。原先按 YAML 的值读，`4.10` 成了 `4.1`、`007` 成了 `7`、`~` 成了空串，宿主下一次保存就把文件里原来的写法换掉；靠这个写法读成 `4.1` 的键要改成要的名字。同一个映射里 `1` 与 `"1"` 这样只差引号的两个键是重复键，按文件格式有误处理：启动时拒绝启动，运行中这次变更不生效、之后的保存拒写，报错给错误码 `DUPLICATE_KEY` 与后一个键的行列，不带原文；原先照收，后一个盖掉前一个。
- @aalis/runtime（破坏性）：`aalis.config.yaml` 与 `secrets.yaml` 里以列表、映射作键（`? [a, b]`、`{ a: 1 }: x`）、以别名作键（`*k : x`）或给键带 `!!str` 以外的标签（`!!int 1: x`）的按文件格式有误处理：启动时拒绝启动，运行中这次变更不生效、之后的保存拒写，报错给错误码 `NON_STRING_KEY` 与键的行列，不带原文。原先照收，键换成字符串（集合按它的流式写法，别名按它指向的值）：宿主下一次保存就把原来的写法换掉，换出来的名字与旁边的键相同时后一个盖掉前一个。
- @aalis/core（破坏性）：热重载把手改进配置文件的明文移进密钥存储时一律取新键，与启动时相同，不改密钥文件里已有的值。原先写进那个位置原来引用的键：手改把引用写岔了（少写 `$`、多带一个键、键名留空）时，写岔的那个对象盖掉原来的密钥，共用它的实例一起拿不到。手改换密钥时，旧值因此留在密钥文件里，共用它的别的实例照旧用旧值；在 WebUI 里替换（`applyPluginConfig`）不变，仍写进原处引用的键。
- @aalis/core、@aalis/plugin-doctor、@aalis/schema-config：配置文件引用着、密钥存储里没有的键，宿主补一条空的等人填（Node 宿主上是 `secrets.yaml` 里的 `"<键>": ""`），启动时、手改配置文件之后与每次保存时，写成配置文件之后补；补不成只记一条 warn，不算保存失败。原先只在日志里点名，要自己把键名抄进去。`$secret:` 后面空着的引用，宿主按 `<实例 id>.<字段路径>` 给它键名；原先当成密钥明文，把这个空引用本身存进了密钥存储。引用的密钥没有值时的报错与诊断统一说「没有值」，不再说「不在密钥存储里」。
- @aalis/core：按配置文件重载一个实例时，内核没受理这次重载的（实例正在卸载、新配置过不了校验），不再记「插件 X 配置已变更，正在重新加载...」那一行。
- @aalis/core、@aalis/runtime：配置的热重载在冷启动一开始、发现插件之前就接上，原先等首批插件都起完才接。启动途中手改 `aalis.config.yaml` 或 `secrets.yaml`：插件登记之前改的，首批按改后的那一份登记；登记之后改的当场按新内容重载，不等启动完。原先这份修改要等启动完才读进来，有插件的初始化一直不返回时就一直不生效。
- @aalis/core、@aalis/runtime（破坏性）：宿主的装配进了 @aalis/core 的 `createHost(platform)`：配置文档与 `host-config`、插件发现与 `plugin-source`、登记前的配置同步与热重载、点出慢插件、停机与重启的受理、读日志的交接，先后固定。平台交来 `HostPlatform`（`config`、`logger`、`loader`，可选的 `configSync`、`logs`、`restart`、`exit`、`addDirectory`），交回 `Host`（`app`、`start()`、`shutdown()`，与停机受理时断开的信号 `ending`）；给了 `logs`、`restart`、`exit` 才提供 `host-logs`、`host-restart`、`host-shutdown`。`start` 改为经它装配。@aalis/core 新导出 `createHost` 与类型 `Host`、`HostPlatform`、`HostLogSource`、`RestartStrategy`、`PluginSourceDriver`。自己装配的宿主改为给出平台项、调 `createHost`（@aalis/runtime 不再导出的装配件见「内核拆成单独的包」一节）。
- @aalis/runtime（破坏性）：不再导出 `createHostRestart`、`createHostLogs`（受理重启与日志的交接在 @aalis/core 的 `createHost` 里），类型 `RestartStrategy` 改从 `@aalis/core` 引。`RestartStrategy.restart` 收到的参数多一个 `signal`（宿主开始停机时断开），`RespawnOptions.signal` 与 `createServiceRestartStrategy` 的 `hooks.signal` 去掉：信号随每次 `restart` 交来。
- @aalis/runtime：`start` 起来的实例有两处看得到的变化。Ctrl+C 的提示在头一个 SIGINT 到时写一次，停机已经由终止信号或插件请求的关机发起时也写（原先这时不写）。启动途中受理的重启失败（重启策略抛错）之后，`start` 不再接着做完启动，也不向父进程回报就绪。
- @aalis/core（破坏性）、@aalis/runtime、@aalis/plugin-webui-server、@aalis/plugin-commands、@aalis/plugin-package-manager：宿主日志、重启两份契约并进 @aalis/core，`@aalis/api-host-logs`、`@aalis/api-host-restart` 两个包不再单独存在。`hostLogs`、`HostLogs`、`RecentLogsOptions`、`SubscribeLogsOptions`、`hostRestart`、`HostRestart`、`RestartRollback` 名字与服务名不变（日志订阅的行为有变，另见下面 `subscribe` 的两条），一律改从 `@aalis/core` 引。
- @aalis/core（破坏性）、@aalis/runtime：core 的文字不再写死 Node 宿主的文件名与 YAML 文件的写法，改由宿主交来。密钥存储的称呼经平台项 `config.secrets` 的 `label` 给（`createFsSecretsProvider` 交回文件名），说到密钥存储的报错、日志与配置说明用它，没给时是「密钥存储」；配置文件开头那句讲整行注释与行尾留言的说明经 `ConfigProvider.header` 给（`createFsYamlConfigProvider` 交出），没给时文件开头不写这一句。Node 宿主上看到的文字有三处变了，其余不变：删密钥被拒的报错与「没人引用的键没删成」那条告警里的「密钥存储」换成 `secrets.yaml`；密钥文件里有收不下的值（如 `.inf`、带标签的值）时，报错开头点名 `secrets.yaml`，原先只给键名，读起来像主配置里的路径。自己实现 `ConfigProvider` 或密钥存储的宿主：原先开头那句与 `secrets.yaml` 这个名字由 core 写上，现在要各自交来。
- @aalis/core：宿主按它的 schema 同步不了配置的插件包（如 schema 的默认值不是纯数据），`plugin-source` 的 `loadFailure(name)` 现在答那个错；原先答 undefined，界面上问不到它没加载上的原因。
- @aalis/runtime：打到终端的日志里，正文与来源中的控制字符写成 `\xNN`（换行与制表符照原样），没人接的异常与拒绝打到终端的原因同样。原先原样写出：日志里带着聊天内容这类外面来的文字时，其中的转义序列会被终端照着执行（改窗口标题、移动光标改写前面的日志行）。文件日志不受影响，照旧逐条转义。
- @aalis/core（破坏性）、@aalis/runtime（破坏性）：`ConfigProvider.watch` 交给回调的文档，类型由 `ConfigDocument` 改为 `Partial<ConfigDocument>`，与平台项 `config.initial` 同一类型：交来的是读到的那一份，缺的键由配置文档补。`createFsYamlConfigProvider` 交回的 `config` 类型同样改了；配置文件不存在时它交回空的一份，原先自己补上 `logLevel` 与 `plugins`。经 `createHost` 启动的结果不变。
- @aalis/core：配置文档的保存一个接一个做（host-config 的 `save()` 与配置同步的落盘走的是同一条）。上一次还没落定时发起的保存，等它落定（写成或失败）才开始，前一次失败不挡后一次；每次保存开始时把密钥与文档各定格一份，写出去的是这两份。`ConfigProvider.save` 拿到的是定格的那一份，原先是文档本身；宿主不再在它的上一次调用落定之前调下一次。host-config 的 `save()` 原先写明不保证并发保存的先后，现在按发起的先后。异步写的 provider 上，原先几次保存交叠着写：前一次写出的主配置带上了后一次才提交的密钥引用，那个键要等后一次保存才写进密钥存储；后发起的也可以先于先发起的写成。
- @aalis/core（破坏性）：配置文档里的 `servicePreferences`、`pluginServicePreferences` 写错形状时报错点名，与 `plugins`、`disabledPlugins` 同一处置：整段或某个插件的那一段不是映射（写成了列表或单独一个值），或哪一项的值不是字符串，启动时报错、不启动；运行中手改成这样的，这次改动搁置、文件不动。此前照常启动、把写错的部分当成没写，下一次保存就从文件里抹掉。留空的段照旧当作没有偏好。
- @aalis/core（破坏性）、@aalis/schema-config（破坏性）、@aalis/runtime、create-aalis-plugin：宿主配置文档与插件来源两份契约并进 @aalis/core，`@aalis/api-host-config` 与 `@aalis/api-plugin-source` 两个包不再单独存在。`hostConfig`、`ownHostConfig`、`hostConfigNotes`、`pluginSource`、`ConfigDocument`、`declaresPlugin` 等导出的名字不变，一律改从 `@aalis/core` 引；给 `ConfigDocument` 加字段的写 `declare module '@aalis/core'`。插件定义上 `configSchema`、`reusable` 的声明由 @aalis/schema-config 挪到 @aalis/core，@aalis/schema-config 不再依赖内核。`@aalis/kernel` 从此只有 @aalis/core 一个包引：core 自己提供或取用的服务，契约就在 core 里。落盘失败两句说法的字典命名空间由 `@aalis/api-host-config` 改为 `@aalis/core`。生成器生成的插件里 `ownHostConfig` 并进 `@aalis/core` 那一行引入，运行时依赖少一个包。
- @aalis/core：保存时文档写成之后删没人引用的密钥键、那一次写密钥文件失败时，host-config 的 `save()` 与配置同步各记一条 warn 点名没删成的键与原因（此前不记）。密钥存储不落盘的宿主上，提交的密钥明文与同步移进密钥存储的明文不再记「写进 secrets.yaml」「移进 secrets.yaml」。
- @aalis/plugin-webui-client、@aalis/cli、@aalis/plugin-commands、@aalis/plugin-authority、@aalis/plugin-i18n、@aalis/plugin-session-settings、@aalis/plugin-tools、@aalis/plugin-media、@aalis/plugin-webui-server、@aalis/plugin-user-relation：界面、终端与回给人的文字不再用间隔号分隔。标签与内容之间写冒号（「新会话：<名字>」「要执行一条命令：exec」），并列的几项写逗号（「已拒绝，<人>，14:02」「思考了 2.5 秒，420 token」），标题后的计数与名字后面限定它的名字写括号（「已结束（3）」「显示名（实例名）」「平台类型档「onebot（群）」」「组名（项名）」），按键提示之间空两格；英文界面同样换成对应的写法。代码里拼接的分隔取各包字典，跟着界面语言。WebUI 左栏组头的区分段与会话数、后台面板子会话的状态、用时与 token 之间只靠间距隔开。
- @aalis/plugin-webui-client：回合在跑时，时间线最后一行写「正在处理」与这一轮开始以来的用时（一分钟内带一位小数，与思考那行同一个写法），不论她在想、在调工具还是在输出，回合停下就没有这一行。回复末尾原先的转圈去掉，在输出的回复改标 aria-busy。
- @aalis/api-llm、@aalis/schema-message、@aalis/plugin-agent、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-llm-openai-account：服务商不给思考文字时也显示思考的用时。流式增量加 `hiddenReasoning`（一段思考的开始与结束），OpenAI 账号插件在推理条目开始与结束时交出它；时间线上是一行「正在思考」或「思考了」与用时，服务商报了思考 token 的带上，没有可展开的内容，刷新后照样在。一次模型调用的思考 token 只在这次调用只有一段思考时记上，原先记在最后一段上：不止一段时分不出各段用了多少。
- @aalis/plugin-llm-openai-account（新包）、create-aalis：用 OpenAI 账号登录、花 ChatGPT 订阅额度的对话模型提供者。登录在 WebUI 插件详情的「OpenAI 账号」页上做，登录链接要在运行 Aalis 的机器的浏览器里打开；模型、能力与推理档位取账号的模型列表。create-aalis 的 full 档装上它。
- @aalis/kernel（破坏性）、@aalis/core、@aalis/api-webui：插件定义的类型里内核只声明它读的 `name`、`uses`、`apply`。`displayName` 改由 @aalis/core 声明，类型是字符串或文字对象，原先是 `unknown`；`subsystem` 改由 @aalis/api-webui 声明，写它的包要引入 @aalis/api-webui 才通得过类型检查（只为类型时写 `import type {} from '@aalis/api-webui'`、把它列进 `devDependencies`）。运行时没有变化。
- @aalis/kernel（破坏性）：`plugins.getStatus()` 各条的 `uses` 不再带 `key`（`apply` 的参数名），只有 `service` 与 `kind`。
- @aalis/kernel：插件定义的 `uses` 里名为 `__proto__` 的键不收：`definePlugin` 抛错，`plugins.register` 返回 `false`。原先收下，那一项依赖却没记上：必需的服务不在场也照样激活，`apply` 的参数里没有它。
- @aalis/kernel：`provide` 的选项 `priority`、`exclusive`、`label` 与 `entryId` 一样按普通属性读，原型链上的照样读到；原先这三项只认选项对象自有的可枚举属性。
- @aalis/kernel：回调里再调内核的几种情形改对：
  - 一条没有激活的登记被停用或卸载时，别的插件取消信号的监听里卸载它、再用同一个 id 登记：新登记留在注册表里。原先它随旧的那一条被除名，`getPlugin` 读不到它，它的激活却还在。
  - 清理途中才登记的 `onDispose`：登记时这个插件还显示 `deactivating` 的，停用等它落定才返回。原先恰好落在最后一次检查与宣布关完之间的那一个没人等。
  - 选中的那一家换了、一条跟随的清理里停用了本插件：排在它后面的跟随留到这个插件自己关的时候才清。原先照样当场清，那时取消信号还没断。
  - 提供者关闭驱动挂在它上面的跟随交接时，跟随的清理里又发布、撤回服务或改偏好的，引出的跟随等这一遍交接驱动完才收敛，与一次服务变更驱动的回调同一个规矩。原先当场嵌在清理里驱动：别的跟随在这条清理做到一半时挂上；前一条的清理里换到别家的那一条，在别家的那一次挂载还会被这次交接当场清掉，那时取消信号还没断。
  - 一个插件开始关、逐项撤回对外登记的途中，撤回的回调里又发布、撤回了服务或改了偏好：下游的跟随等这个插件对外的登记全部撤完、挂在它条目上的跟随都驱动过一遍才收敛。原先当场收敛，读到的是撤了一半的登记。
  - 读 `list()` 时钉住的那一条已经撤回、名下有几张登记表：撤前一张的回调里把本插件定下要关的，后面的留到这个插件自己关的时候才撤。原先这一次读里一并撤掉，那时取消信号还没断。
  - 跟随的清理与 `registrar` 的撤回交回的对象，`then` 只读一次、照这一次读到的等。原先读两次，头一次是函数、第二次不是的不等。
  - 实现是 `NaN` 的服务上，经 `registrar` 登记的项照常登记上去。原先每次登记完当场被撤回。
- @aalis/core：配置文档、密钥与插件来源的几处：
  - 一次 `applyPluginConfig` 里几处密钥字段往同一个已有的键写了不同的值：先处理的那一处写进这个键，其余各取新键，各处拿到自己写的值。原先后处理的盖掉先处理的，被盖掉的值哪里都不留。
  - 停机开始之后 `applyPluginConfig` 一律回 `refused`、不写文档。原先提交的配置与运行态相同时照写文档、落盘并回 `applied`。
  - `disabledPlugins` 里同一个 id 有几项的（文件里写了几遍，或经 host-config 的 `set` 写进来），启用时全部拿掉。原先只拿掉一项，文档里仍是停用，重启后又停了。
  - 只改了密钥文件的那一轮热重载里，同步改了文档（如补上默认值）时通知 host-config 的 `watch`。原先不通知。
  - 配置不落盘的宿主，`removeSecret` 点名的键与换掉、删掉的键在 `save()` 时照样从密钥存储里删掉。原先永远不删。
  - 重载一个实例、它的取消信号的监听里又重载它并换了配置：生效的是后受理的那一次的配置。原先先发起的那一次返回时把它盖掉，新的一次激活跑着后一次的定义、读到前一次的配置。
  - 重载换配置时，被叫停的那次激活在取消信号的监听里读这个实例（`getPlugin`，或按实例 id 向 `config` 的提供者读），配置与定义都已是新的。原先定义已经换上、配置还是旧的：监听里经 `applyPluginConfig` 提交一份与重载之前相同的配置时被当成没有改动，不重载、只写文档，配置文件与正在跑的配置不一致。
  - 卸载插件并删掉它的配置、插件还没关完时，配置文件别处被手改：删掉的那一段不再按默认值写回文件。原先会写回，以后装新版时旧的默认值被当成手写的配置。
  - 插件来源的 `loaded(name)` 只认主实例：以 `name` 登记的是别的包的 `name:suffix` 实例时回 `false`，原先回 `true`。
  - 插件来源的 `reload(name)`：重新导入途中这个包的各实例已卸掉时回 `false`；这期间名字由宿主直接登记了的，那一份不动。原先前一种回 `true`，后一种把宿主登记的那一份换成新导入的定义与文档里的配置。
  - 一批里先导入的包，名字在导入同批别的包时被别处登记了：它不再交给配置同步，同名配置段不按它的 schema 改。原先照同步，随后登记被拒。
  - 同一个包的导入交叠时（两次 `reload(name)`、两遍 `rescan()`，或两者各一次），以后开始的那一次为准：先开始的那一次落定得再晚也不登记、不换上、不改 `loadFailure(name)` 记下的原因，还没导入到这个包的不再导入，`reload(name)` 回 `false` 并告警。一次导入是一遍 `rescan()` 或一次 `reload(name)` 对这个包名的全部尝试，先后按调用的先后算，同名的包发现了几份、前面的没导入成接着试后面的，算同一次；加载器两次交回同一个定义对象时照样分得出先后。原先后落定的那一次算数：盘上先后两版时，读了旧版的那一次落定得晚就把新版换回旧版；两遍热扫描交叠时登记的是先导入完的那一次。
  - 开始停机之后才落定的导入不再交给配置同步，同名配置段不按它的 schema 改；这样落定的 `reload(name)` 回 `false` 并告警。原先照同步、落盘，随后登记或换上被拒。
  - `applyPluginConfig` 重载一个实例、被叫停的那次激活在取消信号的监听里又提交了同一个实例的配置：文档先于运行态写下，后一次提交以先发起的那一份为底，后写的留下。原先先发起的那一次回来后照自己那一份写了文档与密钥，配置文件与正在跑的配置不一致；后一次提交看不到先发起的那一份，它只改一个字段时把另一个字段改了回去。
  - 密钥字段原处引用的键名是 `__proto__`、`constructor` 或 `prototype` 时，写入新值另取新键。原先写进这个键、保存成功，下次读入密钥文件时这个键被丢掉，引用悬空。
  - 密钥文件没拒写过保存的，它的外部修改读进来时，还没写成的密钥里只有文档还引用着的并进读入的内容、下次保存时写入，没人引用的作废；原先没人引用的也并进来、写进密钥文件。配置不落盘、密钥落盘的宿主上，密钥文件拒写之后读入的同样处理；原先全部作废，文档里留着指向它的引用，插件按悬空引用重载、激活失败。
  - 配置热重载换下文档之后，对 host-config 的 `watch` 订阅方的通知在文档同步完、各实例的重载与启停发出之后就发，同步出错中止这一轮时也发。原先排在这一轮全部做完之后：有实例的清理不返回时订阅方一直收不到。
  - 配置同步（启动、热扫描、热重载）裁掉 schema 外字段时，字段里的密钥引用指向的键不再从密钥存储里删掉，留作没人引用的键，由 `unreferencedSecrets()` 列出、`removeSecret` 处置。原先保存时删掉：手改配置把 `apiKey` 写成 `apiKye` 的，那个密钥的值就找不回来。
  - 密钥存储里键在、值是空的（`null`、`''`、空映射、空列表）时，引用与键不在一样算悬空：宿主记一条错误，经 `parseConfig` 读配置的插件激活失败，`danglingSecrets()` 列出它，`applyPluginConfig` 拒收新引入的这类引用。原先把空值交给插件，插件当成没填、回落默认值。
  - 主配置文件有尚未生效的外部修改、这次保存会被拒时，密钥文件也不写：同时改密钥与别的字段的一次提交不再只落盘一半（新密钥配旧地址）。`ConfigProvider` 多一个可选方法 `assertSavable()`：`save` 会拒写的实现须同时提供它，宿主写密钥文件之前先问；`createFsYamlConfigProvider` 已提供。
  - 密钥存储能落盘的宿主上，主配置的外部修改热重载进来、文档按文件换下时，还没写进密钥文件的密钥作废，运行态与之后的保存都以两个文件的内容为准。原先留在内存里，换下的文档已不引用它们时成了没人引用的键，仍引用着的键下次保存把没生效的那次提交的值写进密钥文件。写盘途中文档或密钥按文件换下的（provider 异步写盘时），写完之后照换下之后的再写一遍，两个文件与内存里是同一份。
  - 宿主自己的写入去掉了最后一处引用的键、`removeSecret` 点名的键，删掉之前配置文件或密钥文件的外部修改读了进来，就不再自动删，留作没人引用的键，由 `unreferencedSecrets()` 列出。原先待删的记号一直留着：WebUI 原样交回引用的一次保存没写成，之后手改去掉这个引用（或把字段名写错被同步裁掉），下一次保存把密钥的值从密钥文件里删掉；手加进密钥文件的同名键也会被删。宿主的写入原样带回了引用、或别处还引用着的，不再记成待删；原先照记，那次保存没写成、之后插件升级改了字段名、配置同步裁掉旧字段的，下一次保存也把值删掉。宿主新建的键已写进密钥文件、引用它的主配置没写成、文档随后按文件换下的，同样留着；原先在之后的保存里删。
  - 明文移进密钥存储时，`<实例 id>.<字段路径>` 这个键在存储里已有、没人引用、值又相同的，就用这个键。原先一律另取 `-2`、`-3`：主配置写不进去（如只读）、明文一直留在里面时，每次启动都多出一个同值的键。
  - 配置热重载里各实例的动作（换配置、停用、启用）在发出的那一刻才按文档判。原先发出之前先全部判好：排在前面的实例被叫停时，它的取消监听里经 host-config 改了后面某个实例的配置或停用标记的，后面那个实例仍按文件里的那一份重载或启用，跑着的与文档、配置文件里的不一致。
  - 配置同步（启动、热扫描、热重载）轮到一个后缀实例时，它的配置段已被删掉的不同步。原先按开头取好的键逐个做：校验前一个实例的配置时，它的 schema 里的 `validate` 经 host-config 删掉后面某个后缀实例的段的，轮到它时按空段补上默认值写回文档、随后落盘，冷启动还按这一段登记出实例。
  - 插件发现登记一批插件、给已登记的包换代码时，每个实例的配置与停用标记到交给 App 的那一刻才按文档取；后缀实例轮到它时配置段已被删掉的不登记。原先先全部取好再逐个登记：登记前一个实例时改了文档或共用的密钥的（内核登记时读定义的字段，取值可以发起动作），后面的实例仍按早先取好的那一份登记，跑着的与文档不一致。某个后缀实例备登记项时出错只记该条；原先整批都不登记，`rescan()` 与冷启动以这个错拒绝。
  - 登记插件、给已登记的包换代码时，App 没受理的（定义过不了内核的校验、实例正在卸载等）撤销这一次配置同步：配置段与密钥照旧，不落盘。原先配置段已按没用上的那份定义补了默认值、裁掉字段、写回文件。
  - 给已登记的包换代码（`reload(name)`）时，发出每个实例的重载之前再认一次它还是不是这个包经来源登记的实例：前一个实例被叫停时，它的取消监听把后面的换成别的定义的，那个实例不换、记一条告警，交回 `false`。原先照样盖成新导入的定义。
  - 停机开始之后插件发现不再发起新的导入（在途的那一个照常等），给已登记的包换代码也一样。原先发现返回之后仍逐个导入余下的包、执行它们的模块代码，导入出来的又一律不登记。
  - schema 的字段名带点时（如顶层字段 `'api.key'`），替换明文写进原处引用的那个键，共用它的实例跟着换上；顶层 `'auth.token'` 与分组 `auth` 下的 `token` 各写各的键。原先按点切开去找，取到另一处的引用或取不到。`@aalis/schema-config` 的 `SecretPosition` 多一个 `keys`（逐层的键）。
  - 落盘时删掉的没人引用的键，删的时候还没写进密钥文件的不再留在待写的那一份里：密钥存储不落盘的宿主上，原先密钥文件下一次外部变更会把它并回存储。
  - 已登记的可复用插件，配置文档里新写进它的一个后缀实例的段（不经热重载）时，登记这个实例之前先补默认值、裁掉 schema 外字段，首次激活拿到的与写回文件的都是规范化之后的；宿主直接登记的可复用插件同样。原先这样的实例拿到的是文档里的原样配置。
  - 给已登记的包换代码（`reload(name)`）时，只同步换上新定义的那些实例的配置段。原先同名模块在文档里的段都按新定义的 schema 改，宿主直接登记的后缀实例也在其中：它没换上新定义，配置段却被裁掉了字段。
  - host-config 的 `get` 只读文档自有的键：`get('constructor')`、`get('toString')` 回 `undefined`。原先读到原型链上的函数，复制时抛错。
- @aalis/core（破坏性）：`host-logs` 的 `subscribe` 在之后的微任务里按序调 listener，不在记日志的调用栈上调；退订之后，已记下、还没送的也不送。原先记下的当场调：listener 在回调里经 host-config 改配置的，插进宿主正做到一半的同步段，跑着的与文档可以不一致，刚提交的配置可以被同步随后写下的旧值盖掉，App 没受理的提交可以被它的保存写进文件。
- @aalis/core：带历史的日志订阅（`host-logs` 的 `subscribe`）补发的是订阅那一刻之前的最近 `history` 条；补发途中到的实时记录（含订阅者在回调里同步记的）排着、补发完按序送到，不再被当成重复跳过；日志文件里一条序号异常大的记录不再挡住之后的实时记录。`recent` 的筛选 `match` 按选项对象的方法调。
- @aalis/schema-config、@aalis/core：schema 字段写成 `required: true` 且 `default: undefined` 的按没有默认值处理：`validateConfig` 报缺失，`defaultsFrom` 给必填的字符串字段写空串占位，配置文件里的说明写「必填」，与 `parseConfig` 拒绝激活一致。原先这三处当它有默认值，校验不报，说明里还会出现「留空用默认值 {value}」。
- @aalis/schema-config、@aalis/core：配置文档里的嵌套从文档的根数起不超过 64 层（一个纯对象或普通数组算一层，根是第 1 层），超过的拒收并点名位置。`cloneConfigValue` 多一个可选参数 `depth`（这个值在文档里上面已有的层数）；host-config 的 `set` 写的值从第 2 层起数，`setPluginConfig` 与 `applyPluginConfig` 的配置段从第 3 层起数，过深的当场拒收，文档与运行态都不动；读配置文件与密钥文件、`app.plugins.register` 与 `reload` 从各自收的那一份的根数起。原先不限层数，几百层以上的值收下之后每次保存都失败。成环的值拒收时报错也点名环被发现的位置（`The config value at "<位置>" is a circular reference`），原先只说有环状引用。
- @aalis/runtime：实例锁与重启的几处：
  - 取锁的进程读到残留锁之后、建出自己那一代之前，别的实例取了锁、交接过并清掉了旧代：建出之后看到那份活着的锁，让出并报占用。原先建出之后只看更低的代号，两个实例都以为自己持锁。
  - 锁文件里的 pid 不是正整数（0、负数、小数）的按坏锁处理、当残留接手。原先 0 与负数被判成一直活着，没有实例在跑也报占用。
  - 不分大小写的卷上，`run/` 里有名字大小写不同的锁文件（如 `INSTANCE.1.LOCK`）时照样认它是那一代的锁。原先认不出，建锁每次撞上它，启动卡死。
  - 前台重启一律先写完文件日志再启动新进程。原先只有停机没停完时才等，停完了的那一种，旧一轮的尾声会写进新进程轮转出来的 `latest.log`。
  - 前台重启里 `beforeExit` 当场抛错（不是交回被拒的 Promise）时记一条、照样重启。原先重启就此中断，进程留在停了一半的状态。
  - 前台重启把数据目录交给新进程时，旧进程先放开日志文件、等排着的写完才启动新进程，之后不再写它：它等新进程报就绪的那一段里记的日志与崩溃记录只打到终端。原先照样按路径追加，落进新进程轮转出来的 `latest.log`，那一轮的文件里混进上一代的 seq。`RespawnOptions` 加可选的 `beforeHandoff`（停完了、带着 `env` 启动新进程之前调一次，等它落定才启动；出错时记一条、照样启动，等的途中宿主开始了停机的不再启动）。
  - 回滚之后重新启动旧版，等到操作系统建出新进程才退出：建不出的写「Rolled back, but the old version could not be started again (…); start it by hand.」，原先照样写「Rolled back and started the old version again.」。
  - `spawn` 当场抛错（参数与环境超出容量等）与新进程没启动起来同样处理：带回滚凭据的回滚，回滚的重装命令这样失败的按依赖重装失败报。原先重启就此中断、不回滚。
  - 启动途中插件请求了重启：`start()` 不再把这次启动当成完成，等重启结束进程。这个进程自己也是重启出来的时，在它的接手者起来之后、以 0 退出之前向上一代报就绪：上一代不把它当成没起来，不回滚安装集、不启动旧版。它的接手者没起来、它回滚并建出了旧版进程的，也在退出之前报（退出码仍是 1）：上一代不再回滚一遍、再启动一份。回滚的重装途中被关机、重装又失败的，进程由那次关机结束，同样先报。重启出来的进程启动途中被关机（终止信号、输出断开或关机请求）停下的，同样在以 0 退出之前向上一代报就绪：上一代不把这次有意的停机当成新版起不来。原先它没报就退出，带回滚凭据的上一代回滚安装集、又启动一份旧版。停的途中又出了没人接的异常、以 1 退出的也一样先报。它启动途中出了没人接的异常或拒绝、崩溃记录还没写完插件就都起完了的（最后一个插件的初始化漏接的拒绝也算），不再向上一代报就绪：上一代照常回滚，原先当它起来了、放手退出。它启动了接手者、交接还没有结果时出了没人接的异常的，等到有了结果再以 1 退出（等新进程报就绪那一段至多 `readyTimeoutMs`，回滚的重装没有时限），接手者起来了的先向上一代报就绪：原先当即退出，上一代回滚安装集、又启动一份旧版，而接手者正跑在新版上、占着实例锁，在回滚途中的则丢下只做了一半的重装。`createProcessRespawnStrategy` 交回的策略为此多一个 `handoff()`，`RespawnOptions` 多一个可选的 `exit`（怎样结束本进程，缺省 `process.exit`）。
  - 回滚时的依赖重装命令自成进程组、标准输入不接终端：回滚途中在终端按 Ctrl+C 不再打断重装。
  - 取实例锁之后只删这次核对过的更低代号的锁文件，不再删掉别的进程在核对之后才建出的锁。
  - 锁文件里的 `startId`、`bootId`、`pidNs` 不是非空的字符串时按坏锁接手。原先其中的 `pidNs` 写成别的类型或空串会被当成另一个命名空间，一直报占用。
  - 名字对得上锁文件的目录项不是普通文件时按坏锁接手：命名管道不再让启动卡住，目录不再让取锁报错。
- @aalis/runtime：数据目录与日志的几处：
  - `--data`、`--profile` 分开写时后面紧跟另一个以 `--` 打头的参数（如 `--data --init`），按缺值报错退出（退出码 2），不再把它当成取值；以 `--` 打头的目录写成 `--data=<目录>`。
  - `--data` 或 `<前缀>DATA` 以 `~` 开头、而用户主目录（`HOME`）是相对路径或空串时报错退出（退出码 2），不再得到依赖当前目录的相对数据目录。
  - `--init` 遇到已有的条目与宿主的同名、类型不对（`secrets.yaml` 是目录，`logs`、`run` 是文件，`.DS_Store` 是目录）时，按目录里有别的东西报错退出，目录与里面条目的权限都不动、不建别的条目。原先把同名目录的权限改成 0600 并报初始化成功；`logs`、`run` 是文件的，先把所在目录改成 0700 才失败；`.DS_Store` 是目录的，当成 macOS 留下的文件放行、照常初始化。
  - `--init` 先把主配置写进数据目录里只属于这一次的临时目录（名字以 `.init-` 打头），写完以「不存在才建」的硬链接发布成主配置，不论成败都删掉这个临时目录：写到一半中断不再留下半个主配置被当成已初始化，再跑一次 `--init` 即可，上次断在发布之前留下的 `.init-` 临时目录不挡初始化（留着不删，也不沿用），以 `.init-` 打头的条目只有目录才算临时目录；主配置总是 0600；两次 `--init` 交叠时各写各的，后做完的一次报已初始化（不把对方刚发布的主配置报成目录非空），不盖掉先做完的那一份。
  - 数据目录进不去（如没有搜索权限）时，启动与 `--init` 都报出是哪个目录与系统给的原因后以 1 退出，不再提示去跑 `--init` 或报目录不空；导出的 `isDataDirInitialized` 遇到「不存在」之外的错误改为抛出。
  - 未处理的拒绝原因是 BigInt、带环的对象这类 JSON 写不出的值时，崩溃记录照样写进 `latest.log`。字符串原样记，不带引号，其他非 Error 值改用 `util.inspect` 的写法（如 `{ code: 42 }`，原先是 `{"code":42}`）。
  - 控制台日志按实际写的那条流决定染色：只往重定向的 stderr 写时不再因 stdout 是终端而带颜色转义码，stderr 是终端而 stdout 被重定向时照常染色；改在装控制台输出时判断。
  - `FileLoggerHandle.dispose()` 先退订再等已排着的写完：调用之后记的日志不再写进文件，兑现之后文件不再变。
  - 文件日志清空失败、装载被拒时，排在清空后面的日志一条也不再写进文件。
  - 启动轮转日志时先删最旧的 `latest.5.log`：中间缺号时它也照样删掉，不再多留一轮；`latest.5.log` 是目录时轮转失败并告警。
  - 文件日志追加失败之后，下一次追加先写一个换行：失败留下的半行不再与后面一条完整的记录连成一行、把它一起吞掉；恢复之后不多写空行。崩溃记录不经写入队列，同样先写一个换行再写。
  - `FileLoggerHandle.flush()` 等调用所在的那一段同步代码结束时已排着的写完，这之后才记的不等；追加失败引出的那条诊断是等的途中才排进来的，也等到它写过（原先等一次读不到它）。
  - 未处理的拒绝原因连打印都会抛错时（访问器或自定义检查函数抛错），stderr 上与崩溃记录里各写一句 `(error value could not be printed)`，崩溃记录照样留下；原先宿主打印原因的那一步抛错，崩溃记录没写。
  - 崩溃记录的时间戳与别的日志同一种写法（带本地时区偏移的 ISO-8601），原先是 UTC。
  - 致命错误收尾时先放开文件日志（退订、等排着的写完）再写崩溃记录：崩溃记录是 `latest.log` 的最后一条，这之后记的日志只打到终端。原先只等排着的写完、不退订：崩溃记录长到要分几次写入时，这期间记的日志插进中间，两边的行都读不回。
  - 致命错误收尾途中（等文件日志写完、写崩溃记录）又来一个未捕获的错误或未处理的拒绝时，两个各自打印、各自写崩溃记录，先走完的那一个结束进程；崩溃记录同步追加，两条都很长时也各是完整的一行、按先后排。`appendCrashLog` 随之改为同步，返回时已写完。原先后一个当场以 1 退出：头一个的崩溃记录没写进 `latest.log`，后一个连 stderr 都没打印。
  - 停机或重启途中（启动新进程之前）出了没人接的异常或拒绝（如插件的清理里漏接一个拒绝）时，那次停机、重启的退出让给致命错误的收尾：崩溃记录写进 `latest.log`，进程以 1 结束，不启动新进程。原先停机的退出抢在前面：崩溃记录没写进文件，退出码是 0。
- @aalis/schema-log：`DefaultLogger` 的附加参数拼出来超过引擎的字符串上限时不再抛错，这一条只记正文。
- @aalis/schema-log：新增导出 `formatLocalIso(date)`：`LogEntry.timestamp` 的写法，不经 `DefaultLogger` 自己造记录的一方用它出时间戳。
- @aalis/runtime：配置文件与密钥文件读写的几处：
  - 数据目录里的 `aalis.config.yaml` 或 `secrets.yaml` 是链接到别处的符号链接时，读写与监听落在它指向的那份上：保存写进那份、链接保留，别处改了那份照常热重载。原先保存把链接换成数据目录里的一个普通文件，之后改链接指向的那份不生效，保存一直被拒，直到重启。指向在打开文件时定下，运行中换成链接或改了指向的不跟踪。
  - 两个文件所在的目录在开始监听时不存在的，记一条 warn 说明监听不了、手动修改后需重启才生效；原先不监听也不说。
  - 两个文件的启动报错与拒写说明里的路径是实际读写的那份的真实路径：文件或它所在的目录经链接到达时，给的是解开链接之后的路径。
  - 两个文件里写成整数、超出能精确表示范围的数（如没加引号的 19 位 id）读入报错，点名键路径与行列、不带这个值，提示加引号写成字符串：启动时拒启，热重载时这次变更不生效、文件原样留着。原先这个数被舍入成最接近的双精度数，之后保存时把舍入后的数写回文件。宿主自己写出超出安全整数范围的数（如经 WebUI 填进数字字段的 19 位 id）时逐位写全，写出的文件照常读回。
- @aalis/core：写入配置文件失败（不是拒写）的回执补一句：下次保存成功之前配置文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）。原先只说「下次保存成功时一并写入」。
- @aalis/schema-log：`LogHub` 按到达的先后分发：订阅者在回调里又同步记日志的，这一条排在当前这一条之后，最外层那次记日志返回之前按序送完，各订阅者收到的先后相同；分发途中中枢自己抛出的（记日志的调用离栈上限很近时爆栈），排着的清空，之后记的照常分发。原先嵌在当前这一条里当场分发，排在后面的订阅者先收到后记的那一条。
- @aalis/schema-log（破坏性）：`LogHub` 的监听器是同步的，返回被拒的 Promise 不再由中枢接住：直接接在中枢上的是宿主自己的终端、文件这类去处，要另起异步活的自己接住它的失败。原先每条日志给每个监听器各建一个 Promise 来接。插件经 `host-logs` 订阅的不受影响，仍由宿主接住。
- @aalis/schema-log：`LogHub` 交出条目之前把它冻结，`LogEntry` 的各字段改成只读：订阅者改不了条目（往上赋值在严格模式下抛 `TypeError`，按订阅者抛错处理，不影响别的订阅者）。原先各订阅者拿到的是同一个可写的对象：排在前面的订阅者改了正文，写进日志文件的就是改过的；改了 `seq`，host-logs 另一个带历史的订阅会漏掉该补发的一条、把之后的一条送两遍。
- @aalis/schema-log：`DefaultLogger` 的日志方法收到很多附加参数（约八万个）时不再抛 `RangeError`：参数原先转交时又展开了一次。
- @aalis/core：配置文件里 `servicePreferences`、`pluginServicePreferences` 两个键的说明，取值由「实例 id」改写成「提供者 id」，并注明缺省是提供它的实例 id、一个实例提供几个的各有自己的 id；原先照「服务名: 实例 id」写，一个实例提供几个的服务上偏好不生效。已有的配置文件在下次启动对齐说明时重写这两行注释。
- @aalis/kernel：`registrar` 与跟随的几处：
  - 经 `registrar` 登记的一项，撤回的回调里换了人（改偏好，或让挂着的那一家撤回、关掉）：这次撤回仍算在回调开始时挂着的那一家上，它关闭时等到落定。原先算到换过去的那一家上：原来那一家不等就清理，新的那一家白等。撤回先记下再调回调，异步撤回的落定因此晚一个微任务交到等它的一方。
  - 经 `registrar` 当场登记一项、`register` 的回调里换了人（改偏好，或让挂着的那一家撤回）：这一项照旧随表登记到新的那一家，回调返回时它在原来那一家上的登记当场撤回；这次撤回算在原来那一家上，它关闭时等到落定（撤回的回调里又换了人的也只算在它上面，途中挂过的那一家不等）。原先算到换过去的那一家上：原来那一家不等就清理，新的那一家白等。
  - 整张登记表换到另一家、登记到一半时那一家撤回了（前面某一项的 `register` 里撤的）：排在后面的各项不登记到它上面，随表登记到新选中的那一家。原先照登到已撤回的那一家上，随后再撤。
  - 一次服务变更送到一半、登记表还没跟到新选中的那一家时新登记的一项：表挂着的那一家已经撤回的，先记在表里，表跟过去时登记到新选中的那一家。原先落到已撤回的那一家上，它拒收时这一项就丢了。那一家只是落选、还在场的，照旧当场登记到它上面、随表换过去。
  - `registrar` 的 `add` 交回的退订交回这一项撤回的落定（撤回是异步的才有），类型由 `() => void` 改成 `() => void | Promise<void>`。这一项没登记在哪一家上时再调（已经退订过一次的、在撤回的回调里调的、本激活开始关时已撤的），交回最近一次撤回的落定（那一次还在途才有）。把退订原样当 `follow` 的清理交回，提供者关闭时等到这一项撤完才清理。经 `registrar` 登记在提供者条目上的各项，撤回已经发起、还没落定的（手动退订的、同键替换掉的、交接途中撤回的回调里再退订或替换出来的），提供者关闭时同样等到落定。原先这几种都交回空、都不等。
  - 插件在自己发布的服务上经 `registrar` 登记了项、这一项的撤回要等它自己的跟随清理才落定时，照常关完。原先关闭与自己互等，一直停在 `deactivating`。
  - 使用方被定下要关之后读 `list()`：钉在已撤回条目上的登记不在读的时候撤，留到它自己关的时候，与 `use` 上的登记一致。原先读的那一刻就撤，早于它的取消信号断开。
  - 读 `list()` 时撤掉钉在已撤回条目上的登记，撤回的回调里改了偏好、又发布或撤回了条目的：交回的次序与 `selected` 按回调之后的排。原先按回调之前取到的那一份排，可能把没被选中的一家标成选中。
  - 跟随的挂载回调里连着改偏好，次数再多内核的调用栈也不涨。原先几千次就耗尽调用栈，剩下的交接没做完。
  - `onDispose` 交回的对象同样只读一次 `then`、照这一次读到的等。原先读两次，第二次读就抛错的被当成清理抛错，下一项不等它就开始。异步的清理落定之后，下一项因此晚两个微任务开始。
- @aalis/kernel：两条告警的文字改了，不再带内核内部的类名。清理抛错由「DisposableChain: dispose 抛出，已忽略 [<哪一项>]」改成「清理 [<哪一项>] 抛错（已忽略）」；`watch` 回调抛错去掉开头的「Resources "<实例 id>":」（是哪个实例，看这条告警记在谁名下），句末的「，已忽略」改成「（已忽略）」。
- @aalis/plugin-commands：指令的意图确认等 30 秒，原先 60 秒；问的那句写的秒数随之是 30。
- @aalis/api-approval（破坏性）、@aalis/plugin-session-server、@aalis/api-session-protocol（破坏性）、@aalis/plugin-webui-client：审批卡等 30 秒，原先 60 秒。推出之后不再看在场，去掉 30 秒的重连宽限：覆盖它的客户端都离开也等满 30 秒、按超时结算，原先过了宽限按没人在场结算；排着的轮到时没人在场的按没人在场结算，原先在宽限里照常推出。卡在等时这个会话里来了真人发的、要她回的别的消息（过了指令、触发判定与流控），这个会话里推出的与排着的当场按拒绝结算，新的结算来源 `next-message`，回给模型的话写明先看那条消息说了什么；那条消息照常交给这一轮，原先卡照旧等。WebUI 与终端的输入框里发「同意」「这一轮都同意」时，这个会话里有卡在等就是对它的应答、不发出，原先当成普通消息发出。api-approval 加 `answerWordOf`，让人打字应答的审批面共用。WebUI 工具行的结算句加一种原因「卡在等时来了别的消息」。
- @aalis/plugin-chat-approval（破坏性）：回「同意」不必引用审批消息：私聊里直接回，群里 @ 她回，批的是这个窗口里在等的那张；引用审批消息的照旧批那一张，对她的 @ 在正文哪里都不算正文。去掉回「拒绝」这种应答，提请求的人也不再能回「拒绝」撤卡：卡在等时叫到她的别的话按拒绝结算（见上一条）。卡上的回法改成「30 秒后本审批卡过期。」加怎么回（群里写引用本卡或 @ 我回复「同意」、其他叫到我的内容都视为拒绝，私聊写回复「同意」、发其他内容视为拒绝），有「这一轮都批」的另起一行写它的回法；过期那一行改成「<工具> 的审批卡已过期，这次没有执行。」。平台不给消息 id 时不再补一句这里无法应答。
- @aalis/api-approval（破坏性）、@aalis/plugin-session-server、@aalis/api-session-protocol（破坏性）、@aalis/plugin-chat-approval、@aalis/plugin-webui-client、@aalis/cli：子任务里不出审批卡：所在会话是子会话的审批请求当场按拒绝结算（新的结算来源 `subtask`），回给模型的话写明把需要批准的事交回主会话，由主会话申请；会话开了免确认的照样免。审批对象去掉 `chain`，聊天窗口与终端的卡不再有「子任务」一行；会话摘要去掉 `attention`，后台面板里子会话那一行不再写「等你批准」，审批推出与结算不再推 `sessions/changed`。原先子任务里的卡推到根会话所在的窗口与 WebUI，由能批的人批。
- aalis（新包）：不带前缀的包名，装上就有 `aalis` 命令，与 @aalis/cli 带的是同一个（`npm i -g aalis`、`npx aalis`）。
- @aalis/api-session-protocol（破坏性）、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/cli：会话列表不再标有审批在等的会话：WebUI 不写「等你批准」、不把它排到最前，房间与工作区的组头不再有需要处理的数，房间组不再因此自动展开、组里也不因此露出，房间表的状态筛选去掉「需要处理」，终端 `/resume` 不写「需要处理」；`RoomGroup` 去掉 `attention`，「我的」区的排序不再看它。审批由各自的会话处理。
- @aalis/plugin-chat-approval、@aalis/plugin-webui-client、@aalis/cli：审批卡不再写「谁要的」，只写要什么人批与原因；是谁的请求看会话里的上下文。
- @aalis/plugin-adapter-onebot：号在同一条连接上下线再上线（不断开重连）时补一次存档：账号匹配的心跳报离线就暂停补存档，转为在线的心跳到来时补；同一条连接一次只跑一遍补存档，再起的一遍等上一遍落定才开始，同一条消息不会补进两次。原先只有补存档中途撞上「未登录」才暂停、上线后补；下线时没在补的，上线后不补，号离线期间别人发的消息实现端也不推，这些消息就收不到了。
- @aalis/plugin-adapter-onebot：v11 实现端在同一条连接上换号（不断开重连）时按换号处理：消息、在线心跳、连接事件或取账号信息报的账号与记下的不同，就记下新账号，旧号的昵称与频道成员 id 作废、按新号重取，并按新号重补存档；换号之前发出、之后才回来的结果不写（换走又换回原来的号也算换过），旧号在跑的补存档停下，分条发送途中换了号的剩下几条不再发。原先一直记着第一次见到的账号：换号之后收得到新号的消息却回不出去，昵称与频道里的提及也还按旧号认。
- @aalis/api-webui（破坏性）、@aalis/plugin-webui-server、@aalis/plugin-webui-client：「需要处理」不再列等批的审批，只列插件故障与插件的提示：`AttentionItem` 去掉 `approval` 一类，审批推出与结算不再推 `attention.changed`。等批的审批在会话列表里标成需要我处理，在各自的会话里批；首页摘要、运行状况、图标栏角标与标签页标题里的数随之不含审批。
- @aalis/cli、create-aalis：终端客户端带上 `aalis` 命令（`bin`），从当前目录往上找第一个在 `dependencies` 里依赖了 `@aalis/runtime` 的 `package.json` 当部署目录，在项目的任何子目录里都能 `npx aalis`。create-aalis 建的项目里 `npm run aalis` 改成调这个命令，不再生成 `cli.mjs`。
- @aalis/plugin-adapter-onebot：v11 接上 QQ 频道（实现端的扩展）。`message_type` 为 `guild`、`sub_type` 为 `channel` 的消息原先按未声明的 `guild` 类型记、窗口 id 缺子频道，现在记成 `channel`，窗口 id 是 `{guild_id}:{channel_id}`；连上时取自己的频道成员 id（`get_guild_service_profile`），按它认出提及她的；往频道发走 `send_guild_channel_msg`，提及写成「@名字」、引用段不发（实现端只收文字），id 都照字符串传。
- @aalis/schema-message、@aalis/plugin-message-archive、@aalis/plugin-chat-approval、@aalis/plugin-session-server：聊天窗口里发的审批卡与它的结局，原先在 WebUI 的房间里另画成一条通知，与工具卡上的同一张卡重复。出站消息加 `approvalId`（元数据键 `ApprovalId`），聊天审批发卡与结局时带上，存档照记，会话服务的房间见到它不另画；回别人应答的话不带，照常显示。
- @aalis/plugin-publish-review、@aalis/api-publish：「作品管理」的作品表与读取失败那一行，「目的地」一栏写目的地的名称，原先写登记 ID（详情里照旧有 ID）；名称的取法抽成 `destinationLabel`，目的地表同用它。
- @aalis/api-publish（破坏性）、@aalis/plugin-publish-cloudflare、@aalis/plugin-publish-review：根上不收 `_worker.js` 是 Cloudflare Pages 自己的限制，从共用的 `sitePathProblem` 挪到 Cloudflare 那个目的地：作品站服务加可选的 `pathProblem(path)`，写明这个目的地另外不收的路径；`sitePathProblem` 加第二个参数（目的地），先按共用规则、再按它判。发布审核列文件与浏览器上传页传文件时都带上目的地，照旧在发之前拦下。别家目的地不再被这一条拦住。
- @aalis/plugin-commands：停用、重载与停机时，等这几次被取消的意图确认把回复经网关发完才算关完；原先结算完就返回，处理函数交回得晚的回复在网关撤掉之后才发，不过出站链。
- @aalis/plugin-adapter-onebot：连上时账号未登录、取不到自己的昵称的，实现端在同一条连接上登录后（不断开重连），账号匹配的心跳转为在线时补取一次；原先要等重连，这期间人设里她只有账号、没有昵称。
- @aalis/plugin-publish-review（破坏性）：发布与下线改由权限守卫按门槛判，去掉写死的「只有 owner 能批」的卡与配置 `scopedGrants`。`site_publish` 只新建（去掉 `mode`、`expectedVersion`），更新拆成 `site_update`（`expectedVersion` 必填）；三个改动工具去掉自己的 `reason` 参数，要人批时原因照别的工具写在 `_approval` 里。缺省时 owner 自己发、改不再出卡，别人要发、要改出卡给 owner 批，权限页把范围内那一行调到 0 级即谁都能直接发；卡上列调用的参数，不再列每个文件与大小。新建作品的那一轮的人记为作品的主人（存在本机、带版本），主人更新与下线自己的作品在范围内：下线缺省不出卡，别人的作品在范围外、一律出卡。文件夹在范围内时，里面有要问的文件就整个不发，不另出卡。
- @aalis/api-authority（破坏性）、@aalis/plugin-scheduler：判定的主人从一个人（`holder`）改成一组人（`holders`），`withinScope` 改成这一轮的人都在主人里才在范围内。定时任务建它的那一轮的人都是主人：几个人一起建的，原先只有 owner 能删、停、恢复（在范围外），现在他们之中一人单独动、几人一起动都在范围内；夹着别人的照旧在范围外。
- @aalis/plugin-authority：声明了确认的工具改由够这次门槛的人批，卡上「要什么人批」写门槛（门槛 1 的工具要确认时，1 级的人自己调也能自己批），原先一律只有 owner 能批；判定要问的（越界、碰受保护的路径）照旧只有 owner 能批。拒绝语「X 要 owner 确认」改为「X 要确认」；MCP 客户端的工具档位说明跟着改。
- @aalis/api-authority（破坏性）：`UNDECLARED_POLICY` 改成只有 owner、要确认，原先 2 级、要确认：没写权限声明的工具与指令只有 owner 能用。权限页的说明与 create-aalis-plugin 生成的注释跟着改。
- @aalis/plugin-mcp-client（破坏性）：工具档位去掉 `auto`（按工具自报的注解定门槛），加 `owner` 档并作缺省：没配档位的服务器全部工具只有 owner、要确认；写了 `auto` 的条目按无效跳过。删掉导出的 `deriveMcpToolPolicy`。
- @aalis/plugin-image-sender：`send_attachment` 的 `kind` 加 `file`：任何格式照原样按文件发出，不核文件头；网址、会话附件与本机文件三种来源都收，本机文件照旧最多 100 MiB，门槛不变。发出的附件带原文件名：本机文件取文件名，会话附件取元信息里记的原文件名，网址不带。
- @aalis/util-openai-compat（用它的各对话模型插件）、@aalis/plugin-llm-ollama：上游在状态码 200 的应答流里回一帧报错（`error` 字段有值，不是 null 或 false）时，按出错抛出「<服务商> 在应答流里报错」并带上上游说明，整帧摘录记 warn；原先跳过这一帧，交回一次没有内容的回复。
- @aalis/api-agent（破坏性）：`agent:reply:before` 的 `retryRequested` 换成 `rejection`（这一版不合格，给人看的一句原因，可以是文字对象）。写了它，agent 在时间线里这一版之后记一段 `rejected` 并推一片带 `rejected` 的流式消息，重试次数不到 `maxRetries` 时带上 `retryFeedback` 重新请求，到了就丢掉正文、这一轮不回复；中间件不必再在用尽时自己清空正文。@aalis/schema-message：`ContentSegment` 加 `rejected`（`reason`），`StreamChunkMessage` 加 `rejected`。
- @aalis/plugin-persona：结构化输出解不开时写 `rejection`「没按规定的格式回复：<原因>」，重试用尽时不再自己清空正文，由 agent 丢掉。
- @aalis/plugin-agent：没落库回复的一轮（静默、被停下、被打断、出错），记回合记录的事件标记带上这一轮的时间线。
- @aalis/plugin-session-server：房间里没过定稿校验的那一版标「没有发出：<原因>」，原先一律标「没有发出：格式校验没通过，已重试」；那一版什么也没说的另出一条通知（`topic` 为 `rejected`）「有一版回复是空的，没有发出：<原因>」。没落库回复的一轮刷新后从回合记录带的时间线还原她说过的话与工具卡，标法同实时推送，原先刷新后这些话就没了。不再按一轮说了几版推断重试：旧存档里没有 `rejected` 段的几版不再标「已重试」。
- @aalis/api-approval、@aalis/api-session-protocol（破坏性）：审批卡加一项「这一轮都批」（`options` 与应答的 `decision` 多 `approve-turn`，请求带回合、没有申请的项时才有；自己做审批面的要认这一项），结算加 `forTurn`。点了它，这一张批准，同一会话同一回合里同一条登记之后的调用不出卡、直接批准（结算的应答人是点的人，带 `forTurn`），只要点的人此刻能批它、它的名单里此刻不能批的人都在点的那张卡上；回合结束即失效。卡上没有这一项时选它回 `forbidden`。
- @aalis/plugin-session-server：按上一条实现；审计里免卡批准的决定带 `grant`（点的那一张的 id），点它的那一张的决定带 `forTurn`。
- @aalis/plugin-chat-approval：回「这一轮都同意」（或 approve turn）是这一轮都批，卡上有这一项时写明这种回法。
- @aalis/cli：终端的审批卡有这一项时排在批准与拒绝之间，←、→ 在几项间移；结算那一行写「已批准（这一轮都批）」。
- @aalis/plugin-webui-client：审批卡有这一项时多一个「这一轮都批」按钮，工具行的结算句写「已批准 · 这一轮都批」。
- @aalis/api-session-protocol、@aalis/plugin-session-server：经结构化输出的回复（存档记了可见正文的）在 `agent-message` 条目上另带 `raw`，是模型交出的信封原样；实时与历史是同一份。
- @aalis/plugin-webui-client：回复带 `raw` 时正文下面有「原始 JSON」，点开是排好缩进的信封；设置「外观」里加「默认展开原始 JSON」，存在本浏览器。
- @aalis/plugin-tool-onebot：`onebot_send_group_notice`、`onebot_delete_group_notice` 改成普通门槛 1、范围内门槛 0、不确认，声明 `touches: ['session:operate']`，按目标群交操作别的会话的判定：目标是这个会话所在的群（同一账号的同一个群）时 0 级，别的群（含在私聊、网页会话里写明群号的；子任务按它的根会话算）要 1 级，原先一律 0 级。
- @aalis/plugin-webui-client：走着的用时（思考、后台任务）每 0.1 秒更新，原先每秒一跳、小数位看着不动；思考的标题后面写 token，服务商还没报或没报的写按收到的字数估的「约 N token」，报了的写实数。
- @aalis/plugin-reach：给模型的环境说明里「当前目录」一行拆成单独一块，放在历史之后（锚点 `turn-context`）：原先在历史之前，一 cd 历史之前的部分就对不上服务商的前缀缓存。
- @aalis/plugin-reach：有本地效果的档位，给模型的环境说明在主目录与附加目录之后多一行「临时区：<本会话临时区的路径>（一次性的文件放这里，会话删了随之删）」。
- @aalis/plugin-webui-server：管理连接上的 `plugins.changed` 合并推：最后一次变动之后静 50 毫秒推一条，一直静不下来时从压着的第一次起最多 500 毫秒推一条；原先每次变动各推一条，插件成片启停时界面跟着重取多遍。
- @aalis/api-approval、@aalis/api-session-protocol（破坏性）：结算来源加 `unqualified`：这一轮恰好一个人、他不能批这一张却批准（含这一轮都批）时，当场按拒绝结算，应答人是他；自己做审批面、按来源分别显示的要认这一项。
- @aalis/plugin-session-server：按上一条实现，原先回 `forbidden`、卡照旧等；回给模型的话写「要的人自己批不了这一张，回的批准按拒绝算」，能否再申请写要 owner 或几级以上的人批准。别的不能批的人应答，原因按卡上要什么人批写「只有 owner 能批这一张」或「要 2 级以上的人才能批这一张」，原先一律是「应答人不能批这一张」。
- @aalis/plugin-chat-approval：应答没有生效时写明谁回的什么，「<谁> 回的「同意」没有生效：<原因>」，原先是「应答没有生效：<原因>」；要的人自己批不了却回「同意」的，窗口里回一句这次已拒绝、要谁批。
- @aalis/plugin-webui-client：工具行的结算句加「已按拒绝 · 要的人自己批不了」。
- @aalis/api-session-settings、@aalis/plugin-session-settings：`ActualValue` 加第三个参数 `newSession: { place }`，在一个场所新建的根会话的行（新会话页）由提供方带上；原先这种行与一层的行一样什么都不给，插件推不出值。@aalis/plugin-reach 据它在新会话页上写出档位「工作区」，原先只写「按受众」。
- @aalis/plugin-webui-server：页面的数据源抛错时宿主同样记一行告警「页面 <key>（<实例>）的数据源 <名> 没取到：<原因>」，声明式页面的组件与插件前端的数据源一样；原先只回 500，日志里查不到。
- @aalis/plugin-agent：发出工具调用时先把带调用的那条回复写进存档，这一批工具都返回之后再写下各次的结果；原先整组在工具都返回之后一起写。工具执行当中写进存档的条目（经工具发出的文件、别人这时说的话）因此排在调用之后、结果之前，交给模型的历史里同样挪到这一组之后；执行当中进程退出留下的没有结果的调用照旧不交给模型。
- @aalis/plugin-session-server：会话里的工具卡在发出调用处落定，工具执行当中出现的条目排在它之后，结果到了在卡上原地补上；原先这些条目排在这一步之前。历史里被这类条目隔成几组的一轮，前几组按这一轮的时间线画出，思考与工具带用时与 token，原先按分条的存档画、没有用时。
- @aalis/plugin-memory-summary：压缩的切分点在最后一条回合记录之后有没写全的工具调用组时退到它之前，不论它后面还有没有别的消息（agent 先写调用、工具都返回之后才写结果，执行当中写进存档的消息排在两者之间）；原先只在快照的最后一条属于这样一组时才退。回合记录之前的没写全的组是执行当中进程退出留下的，照常压。
- @aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-webui-client：订阅的快照加 `streaming`，列出在途条目里还在流式的思考与她说的话。原先订阅晚于流式开始时（刷新页面、新会话发出第一条之后才打开），WebUI 把在想的思考当成已经想完，不写「正在思考」、不计时，回复也没有「正在输出」，直到这一条收尾。
- @aalis/api-publish、@aalis/plugin-publish-review、@aalis/plugin-publish-cloudflare：作品发布的三个包回到主仓维护。现在的形状：契约是 `works-site` 服务（目的地按登记 ID 认，能管理的提供 `management`：列出、查询、按版本新建与更新、下线）；Cloudflare Pages 目的地每件作品一个分支、一个网址，可以登记多个实例；发布审核提供 `works-publish` 工具组的五个工具（`site_destinations`、`site_list`、`site_get`、`site_publish`、`site_unpublish`）与 WebUI 的「作品管理」「从浏览器发布」两页，默认每次发布与下线都要 owner 批准，可配限定发布授权。与 0.2.0 的写法不兼容：`publish` 服务、提名与审核流水线都已不在。Cloudflare Pages 目的地改名 `@aalis/plugin-publish-cloudflare`（显示名「Cloudflare Pages 发布」），原来的 `@aalis/plugin-works-site` 不再更新；插件名即包名，目的地 ID 随之是 `@aalis/plugin-publish-cloudflare` 起头的登记 ID。
- 同一次工具调用先获准读取文件、再请求对外发布时，WebUI 会显示第二张审批卡，owner 可以继续批准或拒绝。
- 工作台在个人会话中支持从选定提问回滚到末尾，确认前列出涉及的轮次、消息和文件。回复结束后可以展开处理过程查看思考与工具记录。
- 工具搜索默认把新发现的参数说明追加到对话末尾。插件市场支持分页、全目录搜索、刷新与按正式版或预发布版本安装。媒体等配置项有明确默认值时，插件设置直接显示该值。
- @aalis/plugin-reach、@aalis/api-reach：工作区档里读写的路径在会话的范围里（围栏、仓库的 git 目录、本会话临时区、插件登记的只读目录）也算在范围内，按工具的范围内门槛（读写文件、发文件、看图、Office 读图这些是 0 级），原先只有隔离档算；跑命令在工作区档照旧算范围外（沙箱读得到全机、默认联网）。`readRoots` 在写限在围栏内的档位都有，原先只有读限在围栏内的档位有。
- @aalis/plugin-llm-deepseek（破坏性）：历史之后的 system 消息原样按 system 发，不再改写成带「[系统提示]」标记的 user 消息；导出的 `normalizeSystemPlacement` 删掉。现在的 DeepSeek 模型按数组位置渲染这些消息，不把它们挪到历史之前，改写已没有缓存上的收益。
- @aalis/api-authority：新贡献点 `authority:scope`（`ScopeContribution`：范围管的是什么、怎么算在范围内、随它变的会话设置字段、去哪改），判范围的插件经它把范围的说明交给权限的实现。贡献的 id 按「对象:动作」写（如 `local:read`、`session:operate`），与工具登记的 `touches` 对应。
- @aalis/plugin-authority：权限页「操作门槛」最前面加「范围」表，照 `authority:scope` 每种一行：规则、现在的设置（随设置变的写全局与各平台档、平台类型档的值，场所与会话另设过的写处数；值按可选项的称呼写，多选逐项写名字，勾着「全部」时只写它，一项不勾的写明，不在可选项里的原样写）与去哪改。会话设置改用管理面 `sessionSettings`。
- @aalis/plugin-reach、@aalis/plugin-session-manager、@aalis/plugin-scheduler：把范围的说明交给 `authority:scope`：触及交读本机文件 `local:read`、写本机文件 `local:write`、跑本机命令 `local:exec`（随档位）与联网 `local:network`（档位许可联网的在范围内：命令、往文档里插网址图片与按网址下载都按它判）；会话管理交读别的会话 `session:read`（随「能读到的会话」）与操作别的会话 `session:operate`（固定）；定时任务交 `job:operate`（任务的主人）。
- @aalis/api-authority、@aalis/api-commands、@aalis/plugin-authority（破坏性）：权限声明加 `inScopeConfirm`（范围内那一行要不要确认，缺省不要）。要碰的全部在范围内、声明了范围内门槛时按范围内那一行（`inScope` 与 `inScopeConfirm`），否则按普通那一行（`level` 与 `confirm`）；原先范围内外共用 `confirm`，要确认就两边都确认。`authorityOverrides` 认 `inScopeConfirm`，审批的审计按行写明是声明还是覆盖要确认；指令的权限声明不含它。权限页：工具多一项「范围内要确认」，有范围内门槛的声明分范围内、范围外两行显示，各带门槛与确认；操作表多一列「碰的范围」，按 `authority:scope` 登记的称呼列出工具的 `touches`，没登记的写 id。
- @aalis/api-session-manager（破坏性）：对别的会话做事分读与操作。`canTake(currentId, targetId)` 改名 `canAccess(currentId, target, action)`，`takeFrom` 改名 `accessOf(sessionManager, currentId, target, action)`，判定 `TakeVerdict` 改名 `AccessVerdict`，判不出的原因 `TAKE_UNKNOWN` 改名 `ACCESS_UNKNOWN`。动作 `AccessAction` 是 `'read'` 或 `'operate'`；目标 `AccessTarget` 是会话 id，或聊天窗口的地址 `ChatAddress`（会话表里没有这个窗口也判得出），加 `holderOfAddress`（一对一地址的主人是对端）。同一会话、同一棵会话树、目标地址就是当前会话的根会话所在的窗口在范围内；目标是会话 id 而判不出来历的照旧拒，目标是地址而当前会话判不出时按范围外。读按当前会话的「能读到的会话」判 `inRange`、按「自动带进来的会话」判 `passive`，两项各管各的；操作在上面几种之外一律在范围外，`passive` 恒为否。会话管理不在时 `accessOf` 对聊天地址回范围外。
- @aalis/plugin-session-manager（破坏性）：删按会话字段 `takeScope`（取别的会话的范围：本会话、同平台、全部），原有的值不再生效；加「能读到的会话」`readScope` 与「自动带进来的会话」`passiveScope`，都在会话设置的常用区。两项各是一组「平台:类型」：IM 房间取出生平台与聊天窗口的类型，owner 的 WebUI、终端与项目会话取创建来源与 `private`（终端客户端经 WebUI 连进来，它建的会话也是 `webui:private`）；`*` 是全部，缺省都是全部，原先缺省同平台；值写坏了与会话设置不在时按一项不勾。缺省下群里的一轮能读到别的平台的群，自动带进来的内容（跨会话历史的注入、向量记忆的被动召回、关系图的注入）含别人的私聊与 owner 在网页、终端上的会话：QQ 群里的一轮会带进 owner 在网页上聊的内容，要收窄在会话设置里改这两项。一对一窗口与 owner 的面按主人判，勾不勾进读范围不改工具的结果。两项经 `webui:options` 交可选项（`session-types` 与只列多方类型的 `session-types-multi-party`）：「全部」在最前，平台按名字排，适配器声明了类型的按声明的先后列各类型、归在适配器名下，没声明的与会话表里只有创建来源的整个平台一项；同一平台几个适配器时按先登记的。
- @aalis/api-webui：可选项 `OptionDetail` 加分组 `group`（`id` 与名字），同组的排在一起；插件经 `webui:options` 交的可选项 `OptionItem` 也能带 `all` 与 `group`。@aalis/plugin-webui-client：多选里带分组的项缩进列在组名下，组名一格三态（全勾、部分勾、全没勾），点它把组里现有的各项全勾，全勾着时全去掉；勾着代表全部的那一项时点组名，存其余各项。存的仍是各项，全去掉存空列表；行上写取值时带分组的写「组名·项名」。
- @aalis/plugin-subagent、@aalis/plugin-image-sender：不出卡的几处按这一轮的人判，与权限守卫同一条人的规则（api-authority 的 `withinScope`：有主人的只算主人本人）：`session_list` 列出的别的根会话（`session_send` 与 `session_notify_idle` 按名字找目标也只在这些里找）、她回复里存储地址的媒体标记，只认判得出来历、对这一轮的人在范围内的，或这一轮的人都是 owner 的；认不出所在那一轮的回复没有人，有主人的标记不转。原先只看判定的 `inRange`：一对一私聊的东西对谁都按读范围算，owner 取不到读范围外的。
- @aalis/plugin-tool-onebot（破坏性）：按群号或 QQ 号对窗口做事、查资料的工具按目标窗口的聊天地址交判定（会话表里没有这个窗口也判得出，当前会话判不出时按范围外），在查机器人的群角色与发出之前，不放行时回原因、不做。群管九个（`onebot_group_ban`、`onebot_group_whole_ban`、`onebot_group_kick`、`onebot_leave_group`、`onebot_set_group_card`、`onebot_set_group_name`、`onebot_set_group_special_title`、`onebot_set_group_admin`、`onebot_approve_join_request`）声明 `touches: ['session:operate']`：这个会话所在的群 0 级、不确认，别的群 2 级、要确认，原先一律 0 级、不确认；从私聊或网页会话里按群号做群管也算别的群（子任务按它的根会话算）。群打卡、戳一戳、发合并转发按操作判，按群号或 QQ 号查资料的九个（群资料、群成员资料与列表、自己的禁言状态、群荣誉、禁言名单、待处理的加群申请、陌生人资料、`onebot_resolve_session_id`）按读判，两行都是 0 级，结果不变，范围外那一行 owner 可以在权限页单独调高。`onebot_recall_self` 交目标会话的读与操作两项判定，两行都是 0 级，原先范围外只限 owner。
- @aalis/plugin-webui-server、@aalis/plugin-webui-client：页面动作的处理函数抛错时，宿主记一行告警（实例、页面、动作与原因），出错提示的「查看日志」改链到提供界面的实例，原先链到页面所属的实例，那里没有这次失败的记录。
- @aalis/plugin-office（破坏性）：`doc_add_image`、`ppt_add_image` 来源是网址时，下载之前按联网交触及的判定（会话的联网设置开着的在范围内，关着的要问），没放行不下载；原先网址来源不交判定、不过守卫。
- @aalis/plugin-tool-system：`http_download` 下载之前除了存到哪，另按联网交触及的判定，会话的联网设置关着时要问；原先只判存到哪。
- @aalis/plugin-reach（破坏性）：会话设置「命令联网」改名「联网」，键由 `commandNetwork` 改为 `network`，存着的旧键不再认；它同时管沙箱里的命令、往文档里插网址图片与按网址下载。凭据交联网判定要问时，原因写「联网」，原先写「执行要联网的命令」。
- @aalis/api-reach（破坏性）：联网设置的类型 `CommandNetwork` 改名 `NetworkSetting`，`ReachInput` 与有本地效果的触及上的字段 `commandNetwork` 改名 `network`。
- @aalis/plugin-scheduler（破坏性）：建、删、停、恢复定时任务的权限声明改成范围内 0 级、不确认，范围外只有 owner、要确认，原先一律只有 owner、要确认。`scheduler_create_job` 声明 `touches: ['session:operate']`，收下之前对目标会话（不写时是本会话）交操作别的会话的判定：目标在本会话所在的会话树里，或目标是一对一窗口、这一轮恰好是窗口另一端那个人时在范围内；不放行时回原因、不建。`scheduler_remove_job`、`scheduler_pause_job`、`scheduler_resume_job` 声明 `touches: ['job:operate']`，交任务的判定：建它的恰好是一个人时他是任务的主人，这一轮恰好是他本人才在范围内，别人建的、几个人一起建的与没有人建的在范围外；没有这个任务的不交判定，照常回不存在。经 `scheduler_create_job` 建任务、这一轮的人不都是 owner 的账号时，按新配置 `limits` 当场核三项，超了拒并写明是哪一条：重复的任务相邻两次触发至少隔 `minIntervalMinutes` 分钟（缺省 10；固定间隔与 `@every` 看间隔，cron 由分与时两栏算最短的一段，日与星期不看，一次性任务不看）；这一轮每个人名下的任务（执行身份里有他的，不论哪个来源建的）不到 `perPerson` 个（缺省 3）；不是 owner 建的任务（执行身份不都是 owner 的账号，含匿名的）合计不到 `total` 个（缺省 30）。认 owner 经新增的可选依赖 `authority`，它不在时谁都不算 owner。所以群友能在本会话建定时任务、删停恢复自己建的任务；任务内容由模型写出，到点按建任务的人此刻的权限执行，内容里的指令同样（owner 建的连要确认的指令也免确认）。
- @aalis/plugin-publish-review：`site_destinations`、`site_list`、`site_get` 的权限声明写成 0 级、不确认，`site_unpublish` 写成只有 owner、不确认（下线仍要 owner 在审批卡上批），生效的门槛不变；`site_publish` 声明 `touches: ['local:read']`。
- @aalis/api-publish、@aalis/plugin-publish-cloudflare、@aalis/plugin-publish-review：下线删掉作品在目的地上的全部部署，网址随之打不开（Pages 回 404），原先换成「作品已下线」页再删旧部署；`unpublish` 不再交回结果，`PublishedWork` 去掉 `state`，「作品管理」页与「从浏览器发布」页随之去掉「待清理」。「作品管理」页目的地读取失败的那一行写出原因。
- @aalis/plugin-session-manager（破坏性）：会话附件保留天数 `attachments.retentionDays` 的缺省从 `0`（不按天数清）改成 `90`：没写这一项的部署，激活时起删掉收到超过 90 天的附件。要全部留着的写 `0`。
- @aalis/plugin-reach（破坏性）：档位 `tier` 去掉缺省值 `workspace`，哪一层都没设时按会话的受众：受众里有别人的会话（群、对端不是 owner 的私聊）是隔离档，别的（owner 的会话与私聊、内部会话）照旧是工作区档。这个值作为档位的实际值交给会话设置，设置行上写出来，子会话照抄。要群里照旧是工作区档的，在全局或平台那一层设 `workspace`。
- @aalis/api-session-settings、@aalis/plugin-webui-client、@aalis/plugin-reach：输入框旁的快捷切换只写此刻的值，没设的项原先写「跟随服务偏好（此刻：<模型名>）」「按受众（此刻：<档位>）」，现在只写模型名、档位名；值从哪来写在点开的弹层顶上（「来自：<来源>」或「此刻 <值> · 没设，<没设时>」）。会话设置项加 `popoverOf`：开关放进同一插件另一个输入框旁选择项的弹层；「免确认」用它放进档位的弹层。
- @aalis/plugin-sandbox-os：拒读规则自带的例外与放回的路径，各级上级只放查属性。默认工作区在数据目录下，工作区档里的命令原先在工作区里按相对路径 `cd` 报「不是目录」，`ls -la` 列不出 `..`；拒读的目录本身照旧列不出、读不到。
- @aalis/plugin-tools：工具执行失败（被拒的审批、退出码不为 0 的命令、写错的参数）改记 warn，原先记 error。
- @aalis/schema-message、@aalis/plugin-session-server：会话协议里提问的文字（时间线与排着的输入）把适配器写下的 @ 标记写成「@名字」，原先原样显示 `<at self id="…">…</at>`；schema-message 加 `readableMentions`。提问的文字一律是会话服务给出的字符串，不再列为出帧时跳过渲染的原样数据。
- @aalis/plugin-webui-client：会话的「设置」里常用的几行名字相同时（触发判定、流控各自的「生效范围」），名字旁写声明它的插件实例，原先是分不出的两行。
- @aalis/plugin-webui-client：图标栏各区最近一次的地址存本标签页（`aalis.lastAddress`），整页重载（刷新页面、换前端时服务端让页面重载）之后点回「会话」仍回到刚才的会话，原先落在新会话。

### 内核拆成单独的包 `@aalis/kernel`

- 新包 @aalis/kernel：原来的 @aalis/core 整个搬到这里，是零依赖、环境无关的内核。主类改名 `Kernel`，选项类型改名 `KernelOptions`，`CoreFailureCode` 换成 `KernelFailure`：每个代号连同它的数据，代号本身是 `KernelFailure['code']`。
- @aalis/core（破坏性）：改成通用运行层，把 @aalis/kernel 的导出原样带出，另导出 `App` 与 `AppOptions`：`App` 是包着一个 `Kernel` 的独立的类，`AppOptions` 收宿主的 `logger`；运行时依赖 @aalis/kernel。从它引入的写法不变，只有 `CoreFailureCode` 要改成 `KernelFailure['code']`。
- @aalis/api-doctor：内核自己的失败，`failureText` 给的就是日志里的那一句（如「服务 "db" 不可用（"p" 声明的依赖当前没有提供者）」），英文读者看到它的译文；原先是另写的一句短的。
- @aalis/kernel（破坏性）：配置移出内核。`register(definition, instanceId?, options?)` 不再收配置，`reload(id, { definition? })` 不再收 `config`，`getPlugin` 的条目没有 `config`；服务 `config` 不再由内核登记与导出。
- @aalis/core：`App` 记各实例生效的配置，以服务 `config` 发给插件。宿主照旧经 `app.plugins.register(definition, config?, instanceId?, options?)` 交配置、经 `app.plugins.getPlugin(id).config` 读，换配置用 `app.plugins.reload(id, { config })`（见下文删 `plugins.bounce` 与 `plugins.updateConfig` 那一条）；插件读自己的配置照旧是 `config.use`。`config` 的提供者是按实例 id 读配置的函数：`services.use.get(config)?.(instanceId)` 交出那个实例生效的配置的一份拷贝。运行时依赖加 @aalis/schema-config。
- @aalis/core（破坏性）：插件经 `pluginsService` 拿到的管理面不经手配置：`register` 与 `reload` 不收配置，`getPlugin` 的条目没有 `config`；这样登记的实例，id 在 `App` 里没有配置记录时读到空配置，同一个 id 卸载后、`App` 清掉旧记录之前再登记的读到上一个实例的配置。读别的实例的配置改经 `config` 的提供者，改配置经 host-config 的 `applyPluginConfig`。
- @aalis/schema-config：新导出 `ownConfigObject`（校验是纯对象并拷一份，不是的抛错）。
- @aalis/schema-config、@aalis/core、@aalis/runtime（破坏性）：配置只收纯数据，即 `null`、布尔、字符串、有限数，以及逐层都是纯数据的纯对象与普通数组。别的值（`Date`、`Map`、`Set`、类实例、数组子类、函数、`NaN`、`Infinity`、数组里的 `undefined`）原先照收（登记、重载与配置文件读入按引用带过去；host-config 的写方法按结构化复制拷一份，类实例被拍平成普通对象，函数在这里原先就抛错），现在拒收，报错点名位置与种类、不带值：`app.plugins.register` 与 `reload` 返回 false；host-config 的 `set`、`setPluginConfig` 抛错，`applyPluginConfig` 返回被拒的 Promise；配置文件与密钥文件里带 YAML 标签的值（`!!timestamp`、`!!binary`、`!!set`、`!!omap`）、`%YAML 1.1` 下不加引号的日期、`.inf`、`.nan` 让启动报错退出、热重载时这次变更不生效（原先照收，写回文件时 `!!timestamp`、`!!set`、`!!omap` 的值被写成 `{}`）。schema 里 `default` 是这类值的同样抛错。对象里值是 `undefined` 的键当作没写，拷贝时去掉（原先留着）；`default: undefined` 不再派生出键。host-config 的 `set(key, undefined)` 把这个键从文档里删掉（原先留一个值是 `undefined` 的键）；`set` 不写名叫 `__proto__`、`constructor`、`prototype` 的顶层键（原先前一个会换掉文档的原型，后两个写进文件、下次读入时丢掉）。@aalis/schema-config 新导出 `cloneConfigValue`（规则只写在它一处），删 `cloneConfigObject`。
- @aalis/kernel（破坏性）：日志器移出内核。`KernelOptions` 的 `logger` 换成 `report`：`(signal: KernelSignal) => void`，内核要往外报的都经它交出，一条是一个对象：`code` 是英文代号，`instance` 是说的是谁，其余是这个代号的数据，没有级别，也没有句子（两样由 @aalis/core 定，日志里看到的不变）。一个插件实例的事（登记、启停、卸载、激活的经过、内核替它吞掉的错误，管理动作被拒的是动作指向的那个 id），`instance` 是它的实例 id，根与内核自己的、不针对某一个实例的是空串；插件管理器发出的照旧晚一个微任务交出。删 `Logger` 接口、服务 `logger`、`kernel.logger` 与 `BindingPort.logger`；内核登记的基础服务是三项（`lifecycle`、`provide`、`services`）。登记插件时内核不再当场调用宿主的日志器（原先调一次它的 `child`）。
- @aalis/kernel（破坏性）、@aalis/core：内核抛的错误不带句子，都挂 `code` 与数据（类型 `KernelFailure`，原先只有两种挂），`message` 就是代号。从 @aalis/core 引入的，core 装载时用新导出的 `setFailureWords` 把句子配好：`message` 与原先相同，另挂文字对象 `text` 与 `status`（500），界面按读者的语言显示；原先只有 `failureText` 给「服务不可用」与「独占」两种写了英文，别处英文界面上看到的是内核的中文原句。各代号见 `docs/core/kernel-codes.md`。
- @aalis/core：`App` 以服务 `logger` 把宿主的日志器发给插件，并把内核报的转到对应的日志器上。插件与宿主的写法不变（`logger.use`、`app.logger`、`AppOptions.logger`）。插件拿到的是 `child(实例 id)`，每次激活装配时取一个，原先登记时取一次、各次激活共用；内核说某个实例的报告每条也取一次：注入的日志器的 `child` 要不记状态、调多少次都行。运行时依赖加 @aalis/schema-log。
- @aalis/core：插件管理的日志（已注册、已激活、已启用、已禁用、已卸载、回到等待、激活失败、管理动作与配置被拒）记在说的那个实例名下，作用域是 `根名:实例 id`，原先都在 `根名:plugins` 名下；按插件筛日志因此看得到这些，含激活失败那一条带的 stack。required 互相等的一组记在根名下。
- @aalis/schema-log（破坏性）：`Logger` 接口改在本包定义并导出（@aalis/core 带出它的类型），不再对内核有 peer 依赖。
- @aalis/api-session-settings（破坏性）：`fields(schema, from, actual?)` 的 `from` 要带 `logger`：读取器的告警经调用方的日志器记，原先经描述符资源口上的日志器。把整个 `caps` 交进去的插件在 `uses` 里声明 `logger`。
- @aalis/plugin-i18n：`uses` 加 `logger`。create-aalis-plugin 生成的按会话设置示例把 `logger` 交给 `fields()`。
- @aalis/plugin-webui-server：宿主不提供配置文档时，插件列表给出与校验的运行态配置改经 `config` 的提供者读。
- @aalis/core、@aalis/runtime（破坏性）：不依赖平台的宿主件从 @aalis/runtime 搬到 @aalis/core，@aalis/runtime 不再导出它们：`createConfigStore`、`ConfigStore`、`installHostConfig`、`withPluginConfigSync`、`syncPluginDefaults`、`handleConfigChanged`、`installConfigHotReload`、`createPluginDiscovery`、`PluginDiscovery`、`PluginDiscoveryOptions`。它们由 @aalis/core 的 `createHost` 装配、不单独导出；@aalis/core 的包根导出平台要实现或交来的类型 `ConfigProvider`、`SecretProvider`、`SecretStoreInit`、`ConfigSyncOptions`、`ConfigNotes`、`KeyNote`、`PluginLoader`、`PluginDescriptor`，另新导出 `moduleDefinitionOf`、`describeNonMapping`。`start`、两种加载器、YAML 文件的两个 provider、重启策略、数据目录、日志中枢 `logHub` 与各日志 sink 仍在 @aalis/runtime。
- @aalis/core、@aalis/runtime：上面搬走的宿主件用到的文字（配置文档的报错、插件包没加载上的原因、密钥引用的说明、写进配置文件的说明）改在 @aalis/core 的字典里，文字对象的名字空间由 `@aalis/runtime` 变为 `@aalis/core`；@aalis/runtime 的字典只留它自己用的（两个文件的称呼、写在配置文件开头的那句说明、YAML 报错的说法与位置、拒写说明）。
- @aalis/schema-config：新导出 `sameConfigValue(a, b)`：两个配置值是否相同，纯对象与普通数组逐层比，其余的值只看是不是同一个。
- @aalis/core：判断配置变没变改用 `sameConfigValue`，原先用 Node 的 `isDeepStrictEqual`。配置只收纯数据（见上），在这样的值上两者结果相同。

### 插件各自启动，去掉「启动完毕」

- @aalis/core（破坏性）：激活不再按依赖排成一队逐个起。一条登记在目标是启用、没有记着失败、同一个 id 没有活着的激活、没在停机，并且每个 required 服务都有站得住的提供者时就起；条件成立的各自起、同时初始化，谁先起不作保证。服务从 `provide` 起就算有人提供，发布它的插件还在初始化也算，required 它的插件随即可以起：没准备好的服务先不发布。发布之后初始化失败的被定下要关：靠它的服务起来的插件先关完，它才开始关。`apply` 不在登记调用的同步段里执行，原先内核没在等别的激活或关闭时当场执行。原先排激活次序时遇到 required 依赖成环记的 warn「topoSortByDeps: 检测到 required 依赖环…」不再有。
- @aalis/core：还在 `pending` 的插件，它 required 的服务此刻为它选中的那一家已被定下要关、另有一家站得住的提供者时照常起，被定下要关的那一家撤回登记之前，它的调用仍打到那一家；原先等那一家关完才起，起来之后用的是剩下的那一家。
- @aalis/core（破坏性）：删 `App.start()` 与 `lifecycle.onReady`，内核不再记「正在启动...」「启动完成」。插件在 `apply` 里做完自己的事。
- @aalis/core（破坏性）：删 `App.pluginAll`、类型 `PluginRegistration` 与 `plugins.idle()`。`plugins.register` 只等这条登记这一次激活落定（成功；初始化失败，不等它关完；或 `apply` 还没返回就被拿下），不等别的插件；受理之后评估过一遍还没起激活的（停用着的、缺条件的）不等，之后条件成立时它自己起；连着登记的各自起。依赖方起的时候用的是此刻已发布的提供者里选中的那一家：排在后面的提供者先发布时，依赖方在 `apply` 里用上的是它，排在前面的那一家发布之后按挑选规则换过去，依赖方不重启；原先 `pluginAll`（宿主冷启动与热扫描都走它）让依赖方等声明提供者里排第一的那一家激活完成，直接挂到它上面。`enable` 对已经启用的插件同样等它这一次落定，`disable` 对已经停用、还没关完的插件等它关完，原先都当场返回。
- @aalis/core（破坏性）：`register` 的第 4 参（登记选项）读不了时记 error、返回 false，原先把错抛给调用方。定义、登记选项无效时的那条 error 由「插件定义校验失败，拒绝注册」改为「插件的定义或登记选项无效，拒绝注册」。
- @aalis/core：拿下依赖丢失的插件时的日志由「依赖 X 不可用，停用插件」改为「依赖 X 不可用，插件回到等待」。
- @aalis/core：「插件已禁用: X」「插件已卸载: X」两条 info 改在停用、卸载被受理的那一刻记，不等它关完；原先关完之后才记，停用还没关完又启用的，「插件已启用」记在「插件已禁用」之前。
- @aalis/core、@aalis/runtime：插件发现把一批插件在同一个同步段里逐个登记，它们同时初始化。冷启动等到没有 `activating` 的插件才往下走（缺 required 服务的留在 `pending`、不等，正在关的不等；停机开始之后不再等，正等着的那一次至迟在宿主的根开始关时返回），之后只给缺依赖的插件各记一条 warn（写法见「底座不用别的插件的服务」一节），原先「在等依赖启动」的那条 info 不再有；向重启它的父进程报就绪也在这之后：有插件的 `apply` 不返回时一直不做，原先激活超过阈值的转入后台、不挡这一件。
- @aalis/core：找不到插件的配置段不再告警：冷启动时的「配置段 "<键>" 对应的插件未找到，已忽略；若已卸载可删除该段（其中可能含密钥）」，与冷启动、热扫描、配置热重载时的「多实例配置 "<键>" 对应的模块 "<模块>" 未找到，跳过」都不再有。插件可以晚到（如别的插件接上的目录里的），启动时找不到不等于没装，原先这类插件的配置段每次启动都被报成残留、引导去删。没有装载的插件留下的配置段在 WebUI「插件」区的「没有装载的插件留下的配置」里看与删。
- @aalis/plugin-adapter-onebot、@aalis/plugin-cli、@aalis/plugin-webui-server：连接实现端、启动终端界面、开门（登记扫描到的前端、监听端口）改在 `plugins.watch` 通知到、读到没有 `activating` 的插件之后做，随即退订；停机开始之后不通知，也就不做。plugin-adapter-onebot 为此新增 required `plugins`，plugin-cli 把它由可选改成 required（core 恒提供，不影响能不能跑）。有插件的 `apply` 一直不返回时这几件事一直不做（管理页因此打不开），直到它被停用、卸载、重载或拿下；原先激活超过阈值（缺省 60 秒）的转入后台，之后照常做。
- @aalis/plugin-cli：不是交互终端时，「stdin/stdout 非 TTY，CLI 界面未启动」在激活时记，原先在就绪回调里记。
- @aalis/plugin-scheduler、@aalis/plugin-workflow：到点执行在 `plugins.watch` 读到没有 `activating` 的插件之后才开始，两者为此新增 required `plugins`。plugin-scheduler：此前到点的固定间隔与 cron 不执行，过期的一次性任务这时才执行、才记为执行过；下次执行时间在挂上定时器时才估，此前计划任务页不显示倒计时，固定间隔从挂上的那一刻起算；手动的立即执行不等。plugin-workflow：cron、interval、once 触发器同样等到这时才挂上。有插件的 `apply` 一直不返回时两者一直不开始；原先挂定时器与触发器不看别的插件。
- @aalis/plugin-persona、@aalis/plugin-skills：跟随 storage 扫完人设卡、技能目录的第一遍才登记服务、贡献与钩子，技能插件的工具也是（storage 换人时等最新的那一遍），原先先登记、在就绪回调里扫；技能插件的 `apply` 改为异步。两者不再声明 `lifecycle`。
- @aalis/plugin-tool-onebot、@aalis/plugin-trigger-policy、@aalis/plugin-trigger-laya：原先放在就绪回调里的事改在激活时做：tool-onebot 激活时就按平台在不在登记工具（不再声明 `lifecycle`），平台比它晚发布时先记一条 info「未检测到 OneBot 平台，暂不注册 OneBot 工具（平台上线后自动补注册）」、平台上线后补登记，原先在就绪时判、适配器起得来时不记这一条；trigger-policy 的平台级空闲计时从激活起算；trigger-laya 是生效的触发插件时就托管侧车，去掉「应用已就绪」这个条件：排在它前面的触发插件比它晚发布时，侧车先启动、那一家上线后停掉。
- @aalis/plugin-authority：等级表 users.json 第一次载入之后才发布权限服务；原先先发布，storage 还没有提供者时改等级的回执带「未写入 users.json（等级表尚未载入），载入后写入」，这句去掉。storage 换成另一家时前一次读取还没读完的，只有最后发起的那次读取算数；原先先发起的那次后读完时，会按换之前那一家的文件重建等级表。网络策略在激活开头注入。

### 内核不计时，宿主给停机设上限

- @aalis/core（破坏性）：删「激活超过阈值转入后台」：删 `AppOptions.slowThresholdMs` 与 `PluginStatusEntry.slow`。`apply` 不返回的激活没有时限，等它的 `register` 一直等，直到它被停用、卸载、重载、停机或依赖丢失拿下；它在初始化里发布的服务照常算有人提供，内核里只挡住 required 它还没发布的服务的插件；等到没有 `activating` 的插件才做的事（宿主冷启动之后的报就绪，管理页开门、OneBot 连接、终端界面与定时执行，见各自的条目）在它被拿下之前一直不做。原先转入后台时记的 warn「插件 "X" 激活超过 Nms 仍未完成，转入后台继续；它提供的服务在激活完成前不对依赖方开放」不再有。
- @aalis/core（破坏性）：删清理宽限：删 `AppOptions.disposeTimeoutMs` 与 `PluginStatusEntry.lingering`。关闭一直等到这次激活交给内核的工作（`apply`、`onDispose` 返回的 Promise，`follow`、`registrar` 的撤回）全部落定；关完之前同一个 id 不起新的激活，卸载中的 id 登记不上。原先单项默认至多等 5000 毫秒，超过的旧实例显示 `lingering`；超过时记的 warn（「插件 "X" 的旧实例超过宽限仍未停止，它停下之前同一 id 不再激活」「DisposableChain: 异步清理… 超过 Nms，放弃等待，继续后续清理」「Resources "X": …超过 Nms，放弃等待」）不再有。
- @aalis/schema-config、@aalis/runtime（破坏性）：核心配置键 `slowThresholdMs` 删除，配置文件里留着的不再起作用；新增 `stopTimeoutSeconds`（停机等待上限，秒，默认 30，0 表示一直等，最大 2147483），每次停机时现读，改了不用重启；写错的值在那次停机时记一条 warn「配置项 stopTimeoutSeconds 的值 … 不可用：…，按默认值处理」，按默认值等；这条 warn 记在 App 的日志器上，随 `logLevel` 过滤。`CORE_RESTART_KEYS` 只剩 `logLevel`。
- @aalis/core、@aalis/runtime：终止信号、输出断开、`host-shutdown` 引起的停机与 `host-restart` 的重启都至多等 `stopTimeoutSeconds`：到时记一条 error，点出还在关的插件与各自在等谁（插件都已关完时写明没返回的是宿主自己的清理），然后照常写完日志、退出进程。重启的停与停机的停是同一次、只计一次时：`/restart` 的停机还在等、终止信号又到时，只等一遍、只记一条。
- @aalis/runtime：重启到时还没停完的，服务形态照常以重启退出码退出；进程重生的先写完日志、启动新进程，等操作系统把它建出来就退出（建不出的写出原因、以 1 退出），不等新进程报就绪，这一次新版起不来不自动回滚，带回滚凭据的重启在 stderr 写一句「The app did not finish stopping, so this process exits without waiting for the new one; …」。新进程等旧进程退出时放了实例锁再取（环境变量 `AALIS_LOCK_WAIT`，至多等 10 秒，按单调时钟计、这期间系统时钟被校正不影响，到时还被占着按锁被占处理）。
- @aalis/runtime（破坏性）：`RestartStrategy.restart` 收到的 `stop` 改为交回 `Promise<boolean>`（停完了没有）；`RespawnOptions` 加 `unstoppedEnv` 与 `beforeExit`。
- @aalis/core、@aalis/runtime：插件停在 `activating` 或 `deactivating` 满 30 秒时记一条 warn 点出它，关闭的那条写明在等谁；同一次只记一次，停机期间不记。
- @aalis/plugin-webui-server：`PUT /api/config` 只收 `logLevel` 与 `stopTimeoutSeconds`，带 `slowThresholdMs` 回 400；改 `stopTimeoutSeconds` 不标「重启后生效」。核心键按提交的值原样写进配置文档，不再按表单声明换算。
- @aalis/api-webui（破坏性）、@aalis/plugin-webui-server、@aalis/plugin-webui-client：插件列表的行去掉 `slow` 与 `lingering`。管理动作的回执去掉「仍在激活（超过慢激活阈值，已转入后台）」与「等待 X 的旧实例停下」，停用的回执不再写「超过宽限仍未停下」「配置文件已记为禁用」。重载与重新扫描的请求等到动作返回才回应，没有时限：插件的 `apply` 或清理不返回时一直不回；原先激活至多等慢激活阈值、关闭至多等清理宽限，到时照写。启用、停用与删除实例不等，见「启停与卸载当场记进配置，回执不等插件做完」「WebUI 启停与删实例不等插件做完，回执按受理那一刻的状态写」两节；保存插件配置与新建实例不等，见「改插件配置与新建实例受理了就写配置，不等插件做完」一节。
- @aalis/api-doctor（破坏性）、@aalis/plugin-doctor（破坏性）：依赖追溯的根去掉 `lingering` 一类。诊断删 `plugins.slow` 与 `plugins.lingering` 两项，加 `plugins.closing`（ok 级，有正在关的插件时才有这一项，列出正在关的插件与各自在等谁，或写明在等它自己的初始化、撤回或清理）。
- @aalis/api-plugin-source、@aalis/core：`rescan()` 交回时新登记的插件各自这一次初始化已落定（内核评估过之后还没起激活的，如缺 required 服务的，留在 `pending`、不等），没有时限；原先激活超过阈值的转入后台，内核正在等别的激活或关闭时也不等新登记的，都当即交回。
- @aalis/plugin-package-manager：安装随 `rescan()` 一直等到新插件落定，或包管理自己开始关，不再另等别的插件（原先 `rescan()` 之后还等插件状态都静下来才读新插件的状态写回执，另有插件在初始化时回执跟着等它）；卸载不等实例关完，见「启停与卸载当场记进配置，回执不等插件做完」一节。安装回执「仍在激活」去掉「超过慢激活阈值，已转入后台」；装好了但处于停用状态的回「已安装 X，但它处于停用状态，启用后才会激活」，原先回「已安装并加载：X」；新增一种回执：包管理正在停用、没等到它加载。

### `/shutdown` 经宿主关机

- @aalis/core：新导出 `host-shutdown` 的服务描述符 `hostShutdown` 与类型 `HostShutdown`（`shutdown()`：请求宿主走完停机后退出）。
- @aalis/core、@aalis/runtime：宿主在根上独占提供 `host-shutdown`（`createHost` 在平台交来 `exit` 时提供，`start` 交了），与终止信号走同一条停机，停完或到等待上限都以 0 退出。重启途中受理的关机让重启停下：还没启动新进程的不再启动，已启动、还没报就绪的让它停下；带回滚凭据时写到 stderr 的说明由 `Restart interrupted by a termination signal; …` 改为 `Restart interrupted by a shutdown; …`。
- @aalis/plugin-commands（破坏性）：`/shutdown` 先把「正在关闭应用…」发到发指令的会话、等适配器的投递回执结算（最多 90 秒，发没发成都照常关机），再请宿主关机；不再自己停应用、自己结束进程，有插件清理卡住时也在上限到时退出。宿主不提供 `host-shutdown` 时回报失败，原先在这样的宿主上也能停。注入的 `/shutdown` 也先发这一句（此前注入的指令只记日志），出站带的是执行身份的平台：执行身份与会话不在同一个平台时，这一句可能发不进这个会话（如网页会话、执行身份在 QQ），也可能由执行身份那个平台的入口认领、记进这个会话（如执行身份在网页、会话是 internal）；都照常关机。`/restart` 同样先把「正在重启应用…」发出去、等回执结算，再请宿主重启；原先它在请宿主之后才回话。注入的 `/restart` 也先发这一句。依赖里去掉 `app`。

### 关闭只按 required 排先后，清理只有一段

- @aalis/core（破坏性）：删 `lifecycle.onDrain`，只留 `onDispose`。关闭不再把 required 与 optional 依赖一起排成一张表、逐个执行：一次激活被定下要关之后，等 required 它所发布的服务、同样被定下要关的激活都关完，再开始关；没有要等的在下一个微任务开始，互不相干的同时关；optional 依赖不排先后。required 互相等的几个合成一组一起开始关，记一条 warn「关闭先后：required 依赖互相等 […]，这几个一起开始关，各自清理时对方的服务已不在」，取代原先成环时的告警；optional 依赖成环的那条 debug 不再有。
- @aalis/core：开始关的那一刻撤回这次激活对外的全部登记（原先等 `apply` 落定、`onDrain` 执行完才撤回），挂在它服务上的跟随当场交接；再等 `apply` 落定、跟随的交接落定与撤回链，最后按登记的逆序逐个等 `onDispose`。清理执行时它 required 的服务都还在（required 互相等的、提供者自行撤回条目的除外），optional 的不保证在。宿主的根不在此列：根等全部插件关完才开始关，插件开始关不等根（根挂在插件服务上的跟随照样当场交接、等它落定），根经 `app.bind` 用的插件服务在根清理时都已撤回；原先根的 `onDrain` 排在它用到的插件关闭之前，那时这些服务还在。一个 `onDispose` 不返回的激活只拖住等它的提供者（沿 required 逐级往上）与宿主的根，`app.stop()` 因此不落定，别的激活照常关完；跟随的清理不返回的，还拖住它所跟随的那个服务的提供者。
- @aalis/core（破坏性）：插件状态加 `deactivating`：一次激活从被定下要关到关完都显示它，关完才显示去向。`PluginStatusEntry.waitingFor` 只在 `deactivating` 时有，给出它还在等的别的激活的 id（宿主的根是 `root`），空数组是在等它自己的初始化、撤回或清理。卸载途中显示 `deactivating`、关完离开注册表；`disposed` 只给被停机关掉的，原先卸载途中也显示 `disposed`。
- @aalis/core：`apply` 还没成功返回就被定下要关的，在定下的那一刻断开取消信号，在它自己 `apply` 的同步段里被定下的也一样；其余在开始关时断开，被定下到开始关之间照常工作。取消原因由「激活 "X" 已开始关闭」改为「激活 "X" 正在关」；被定下要关之后的新登记被拒收时，同一次激活只记一条「激活 "X" 正在关，不再收新的登记（头一条被拒的是 …）」，原先每次记一条「激活 "X" 已关闭，忽略 …」。
- @aalis/core：服务变更引出的跟随不嵌套着驱动：跟随（`follow`、`registrar`）的挂载或清理回调里又发布、撤回服务的，引出的跟随排到外层这一次变更驱动完之后，内层的那次调用返回时还没驱动，外层的返回时都已驱动；原先在内层那次调用里当场驱动。跟随链很长时（每一级在挂载时发布下一级跟随的服务）头上的服务发布、撤回因此不再栈溢出，一万级照常全部挂上、全部清理；原先一千级上下（随调用栈的深浅而变）之后的挂不上，撤回时已挂上的也可能清不全；发布与撤回的调用不抛错，日志里有时留下带「RangeError: Maximum call stack size exceeded」的 warn（「跟随回调抛错」「撤回抛错」两种），有时一条都没有。
- @aalis/core：`follow` 的回调返回 Promise（它应同步返回清理函数）时不再记 warn，也不再替它接住拒绝；交给它的句柄到这次挂载被清理时才失效，原先当场失效。
- @aalis/core：`follow` 的清理返回的 thenable 不寻常时，交给这次挂载的句柄照常失效。返回原生 Promise、它自己另挂了一个一调就抛错的 `then` 的：记 warn「撤回拒绝」，句柄失效；原先记「撤回抛错」，句柄一直可用，提供者关完之后照旧打到它的实例。返回的对象 `then` 头一次读到不是函数、之后读到函数的：按普通返回值算，句柄当场失效；原先句柄一直可用，后来读到的那个 `then` 不回调时提供者的关闭等到清理的宽限才放弃。
- @aalis/plugin-session-server：没结的审批改在本插件的取消信号断开时结算，原先在 `onDrain` 回调里；这时审批发起方给的 `canAnswer` 抛错的，记一条 warn、按不能批算。
- @aalis/plugin-memory-summary：本插件开始关之后，还没开始归档的在途压缩放弃：没写摘要的不写，已写的回滚到写入前，都不归档；已开始归档的照常归档完，「对话已压缩」的分隔标记经 optional 的消息归档写，那时它已撤回的就不写；清理等它们落定。原先已经拿到摘要的照常写摘要、归档并写分隔标记，`onDrain` 等它们做完。
- @aalis/plugin-subtask：本插件开始关之后不再做到期销毁；写回报期间开始关的不删子会话，回报留着，重新起来以后到期时换成新写的那一份。清理等正在往下走的那次做完。
- @aalis/plugin-tools：本插件开始关时还登记着的工具里，经 `tools` 服务登记的（插件在 `uses` 里声明后登记的、宿主经 `app.bind` 登记的）随登记撤回中止，它们在跑的后台任务落成 aborted，原因是「工具 X 已撤回登记」，原先是「Aalis 停止或工具注册表停用时还在跑」；直接登记在执行器对象上的仍由清理落成 aborted，原因照旧。落成 aborted 之后写盘的那一步改在清理里做，这时 optional 的存储不保证还在。停机时正在执行的前台调用，先随登记撤回结束的，结果是「工具 X 已撤回登记」的错误、不带已中止的标记，会话历史里显示成失败；原先工具的登记方晚于 agent 关的（宿主登记的、agent 可选地用到的服务的提供者登记的），这次调用随回合中止结束，结果是「This operation was aborted」，显示成已中止。
- @aalis/plugin-process-local：只有把 `process` 声明成必需的插件先于它关完；可选地用它的插件与它不排先后，停机时它可能先收掉这些插件起的进程组，这些进程的 `wait()` 随之落定。原先可选地用它的插件也先关完。
- 原先写在 `onDrain` 里的事并进 `onDispose`，改在各自撤回登记之后做（见上面删 `onDrain` 与开始关两条）：@aalis/plugin-adapter-onebot（转发原文落盘）、@aalis/plugin-agent（停下在跑的回合）、@aalis/plugin-authority、@aalis/plugin-checkpoint、@aalis/plugin-flow-control、@aalis/plugin-memory-vector、@aalis/plugin-message-archive、@aalis/plugin-package-manager、@aalis/plugin-session-manager（等标题生成、收口进行中的会话并落盘合成一项）、@aalis/plugin-usage-stats、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-webui-server，以及 @aalis/runtime 的配置文件监听。
- @aalis/plugin-gateway：停机开始时还在入站流程里的消息，走完流程时 agent 或会话管理已撤回的，放掉、不进历史。原先停机在等在跑的回合停下时，这期间走完入站流程的消息照常交给 agent、记进历史（不开新的一轮）。
- @aalis/plugin-commands：等待中的意图确认在清理里按取消结算，「操作已取消：…」照样交给网关，停机时平台适配器与会话服务对出站消息的订阅不保证还在，这一句可能发不到用户；原先在撤回登记之前结算，发得到。
- @aalis/plugin-session-manager：停机开始时还没删完的会话（如删除在等这个会话在跑的一轮停下），会话与它的消息历史照常删掉，别的插件挂在 `memory:clear` 上、清各自按会话存的数据的那一步这时不保证还在，没调到的那些数据留着。原先 agent 可选地用到的服务的提供者这时都还在，它们的照常清。
- @aalis/plugin-webui-client：插件状态认识 `deactivating`，显示「正在关」与「在等 …」；首页的「开始使用」对正在关的模型插件不给处理按钮，与正在启动的一样等着。
- @aalis/plugin-doctor：`plugins.errored` 按失败说明数（初始化失败之后还在关的也算），文字改为「N 个插件激活失败」，没有时写「没有激活失败的插件」。@aalis/plugin-commands 的 `/status` 的失败数、@aalis/plugin-cli 欢迎行下面指路的那个数同样按失败说明数，@aalis/plugin-agent 在一个模型都没有时点名的激活失败的模型插件同样按失败说明认。@aalis/plugin-package-manager：装完正在关的插件按有没有失败说明给回执。

### 重启、换配置、换定义并成 `reload`

- @aalis/core（破坏性）：删 `plugins.bounce` 与 `plugins.updateConfig`，新增 `plugins.reload(instanceId, { config?, definition? })`：都不给是原样重启，给 `config` 换运行配置，给 `definition` 换定义（换代码）；三种都把记着的失败清掉再试。新定义过与 `register` 相同的校验；新配置须为纯对象。有一样不过就记 warn（新定义不过的是「reload: 插件 "X" 的新定义无效，不重载」，新配置不过的是「reload: 插件 "X" 的新配置无效，不重载」）、返回 false、什么都不动。过了当场换到登记上，在跑的这一次带着它起来时的定义与配置关完，新的一次按新的起；`reload` 等它关完，再等新的一次落定。停用着的只换不起、返回 true（原先不带配置的 `bounce` 对停用着的记 warn、返回 false）。
- @aalis/core：配置热重载与保存插件配置改用 `reload`。运行配置没变的保存照旧不重载（激活失败的照旧重载一次），插件正在关时也不等它关完；这样的保存对卸载途中、配置段还在的实例（主实例，以及配置段还没删掉的后缀实例）也照写配置文档（原先拒收），运行配置变了的照旧拒收。等着卸载的后缀实例（配置段已不在）拒收保存。配置热重载等 `reload`（在跑的这一次关完、新的这一次落定）与新登记的实例这一次初始化落定，没有时限：有实例的 `apply` 或清理不返回时，热重载不记「配置热重载完成」（对 host-config 的 `watch` 的通知不等它们，文档同步完就发）；原先关闭至多等清理宽限、激活超过阈值的转入后台，都接着往下走。保存不等它们（见「改插件配置与新建实例受理了就写配置，不等插件做完」）。一轮热重载里各实例的卸载、重载与新实例的登记一起发出、一起等，保存时改了共用的密钥之后共用它的实例同样一起重载，落盘不等它们：一个清理不返回的实例不挡住别的实例换配置，共用者里有清理不返回的也不挡住这次改动落盘；原先逐个做完一个再做下一个，落盘在共用者重载之后。同一轮里各实例谁先激活不定；文件里删掉的后缀实例还没卸完又被加了回来的，卸完之后重新登记。
- @aalis/plugin-webui-server：插件重载接口（`POST /api/plugins/:name/reload`）改用 `reload`；管理动作的回执在动作返回时读插件状态（不再等全部插件静下来），失败按失败说明认。
- @aalis/plugin-mcp-client：工具 `mcp_set_server_enabled` 的说明与回执里「bounce」改为「重载」。

### 只看站得住，提供者换人不重启使用方

- @aalis/core（破坏性）：判断一个插件还能不能跑只看站得住：它每个 required 服务都要有一家站得住的提供者，宿主根登记的恒站得住，插件登记的要这个插件自己站得住，被定下要关的不算。既提供又 required 同一个服务的插件、只靠互相提供撑着的插件，它们之外那一家站得住的提供者离开时回到 `pending`，那一家回来后重新激活；原先只有管理动作拿掉那一家、此刻为它选中的又正是那一家时才这样；那一家自行撤回条目、因依赖丢失被拿下，或此刻为它选中的是它自己的条目时，它留在 `active`，实现里转调同名服务的，调用落到自己身上无限递归。
- @aalis/core（破坏性）：管理动作拿掉提供者时，只有随之站不住的插件一起关；还有别家站得住的提供者的使用方不重启，提供者撤回之后它的调用打到剩下的那一家。原先此刻为它选中的那一家要走时，使用方也一起重启。提供者不经关闭、自行撤回条目而站不住的，在撤回之后被拿下。仍在初始化的也是：取消信号断开、显示 `deactivating`，等它的 `register` 随即返回，`apply` 之后成功返回也不转 `active`，关完回到 `pending`；原先它的初始化照常跑完，成功的先转 `active`、记「插件已激活」，下一轮才被拿下，`register` 等到那时才返回。
- @aalis/plugin-user-relation：一轮关系图整理与事件去重在开头钉住此刻选中的 embedding 提供者，这一轮的向量都出自它，它中途撤回时这一轮抛错；原先中途换人后，后面的向量由另一家算。
- @aalis/plugin-session-manager：装了不止一家 memory 时，会话表所在的那一家被重载、停用或卸载，会话管理不重启，改读剩下那一家的会话表（重载出的那一家上线后再换回去读它的）。从切到剩下那一家起、到它的会话表读完的这一段里，对会话的改动随换表丢掉、哪一家都不写，记 warn「换后端时写回旧后端失败」，改动之后一秒内这一段还没过完的另记「持久化会话失败」；它的表读完之后建的会话记在这一家，换回去之后看不到。原先会话管理随那一家一起重启，其间会话服务不可用。只有一家 memory 时仍一起重启。

### 插件定义去掉 `provides`，提供者按服务登记与包清单认

- @aalis/core（破坏性）：删插件定义的 `provides` 与它的核对：失败码 `provides-not-registered`、「登记了没声明」的提醒、`PluginStatusEntry.provides`。旧定义里写着的 `provides` 不再起作用。
- @aalis/api-plugin-source（破坏性）：`PluginSourceService` 加 `declaredProvides(name)`：那个插件的包清单（`package.json` 的 `aalis.service.provides`）声明要提供的服务，读不到包清单时为 `undefined`；新增 `declaredProvidesOf(manifest)`。
- @aalis/core、@aalis/runtime：插件来源实现 `declaredProvides`，包清单在登记时取定；`PluginDescriptor` 加 `manifest`。
- @aalis/api-doctor（破坏性）：`unmetDependencies(status, bySeat, declared)` 改签名：一个服务有没有人提供，只数服务登记里宿主的根与 `active`、`activating` 的实例的条目；往下追提供者时，每个插件按包清单声明与它登记着的服务认，`active` 却没登记它声明的服务的，根是 `withdrawn`；新增 `servicesBySeat` 与类型 `ServicesBySeat`，条目算数的登记方由 @aalis/core 的 `liveSeats(status)` 给出；包根不再导出 `PluginSnapshot`；删 `provides-not-registered` 的说明。`deactivating` 的插件带失败说明的按失败算追溯的根，不带的照等待中的往下追。
- @aalis/api-webui（破坏性）：`PluginListItem` 删 `provides`，加 `declaredProvides`（包清单声明的，读不到时没有）、`providing`（此刻实际在提供的服务 → 登记条数，只数 `active`、`activating` 的实例）与 `waitingFor`。依赖图里插件的 `provides` 改为包清单声明的服务。
- @aalis/plugin-webui-server：插件列表按上面的字段给；依赖图的「由谁提供」只认 `active`、`activating` 的实例与宿主的登记，写登记方的实例 id（原先写登记条目的 id），宿主写「宿主」；包清单的 `provides` 加 `webui-client`。
- @aalis/plugin-webui-client：插件详情分「声明提供的服务」与「正在提供的服务」两栏，声明了却没有提供、在提供却没声明的分别写明；找某个服务的提供者先看正在提供的，再看声明的，声明了的那几家没在提供时写「没在提供」（原先写「没在运行」）。判会话服务在不在改看此刻有没有插件在提供会话协议，还在初始化、已经发布的也算，原先只认 `active` 的。宿主不提供插件来源时只认得出此刻在提供的：「会话服务未启用」的提示把没在跑的会话协议插件当成没装（链到市场），首页的「开始使用」选对话模型只列此刻在提供 llm 的。
- @aalis/plugin-cli、@aalis/plugin-doctor、@aalis/plugin-agent、@aalis/plugin-package-manager、@aalis/plugin-webui-server：判缺依赖（plugin-webui-server 是插件列表、「需要处理」与管理动作回执里的缺什么、在等谁）、卸载会断掉谁、找激活失败的模型插件，改按服务登记与包清单声明认提供者，前三个各自新增可选依赖 `plugin-source`；宿主不提供插件来源时，只认得出各插件此刻登记着的服务。@aalis/plugin-package-manager 判卸载会断掉谁时，正在关的实例按马上会提供它包清单声明的服务算。
- @aalis/plugin-package-manager（破坏性）：导出函数 `findServiceDependents(targetName, status, registry, declared)` 改签名：第三参由有提供者的服务名改为服务登记的查询面（内置能力 `services`），第四参按插件名给包清单声明的服务。`PackageManagerDeps` 删 `availableServices()` 与 `idle()`，加必填的 `services` 与 `declaredProvides(name)`。

### core 公开面的其余改动

- @aalis/core（破坏性）：删选择层的 `of(id)`。按 id 取某一家改在 `list()` 上找：`caps.x.list().find(p => p.id === id)?.use`，没有这一家时得到 `undefined`。取到的句柄钉在那一条登记上：那一家撤回之后访问抛 `ServiceUnavailableError`，经它登记的各项（契约的 `bind` 给的登记方法）一并撤掉；同一个 id 重新登记了要再找一次（原先 `of(id)` 的句柄打到新的那一条，登记的各项随之重挂）。
- @aalis/core（破坏性）：删资源口（`BindingPort`）的 `track()` 与 `follow()`。契约的 `bind` 要随使用方这次激活清理的东西，按键登记到提供者上的用 `registrar`；随提供者换人、要等旧清理落定再挂新的有状态资源，由使用方的插件用选择层的 `follow`；与提供者无关的，资源口不再代管，由使用方在 `onDispose` 里清，或放到提供者一侧。改用 `registrar` 之后，使用方被定下要关起的新登记被拒收；原先 `track` 照收。
- @aalis/core：以业务句柄或 `port.provider` 为原型的对象上，给 `name`、`length`、`caller`、`arguments`、`Symbol.hasInstance` 赋值不再抛 TypeError，值落在那个对象自己身上，与别的成员名相同。直接给句柄的 `name`、`length` 赋值也不再抛 TypeError，与别的成员名一样写不到提供者上。
- @aalis/core：经 `follow` 交给回调的句柄登记到提供者上的各项（契约的 `bind` 给的登记方法），提供者等它们撤完才清理、才算关完；原先这次跟随的清理是异步时，这些登记要到清理落定才撤，提供者不等它们撤回的异步部分就开始清理，重载时新的一次激活可能在旧的撤回做完之前起来。
- @aalis/core：登记表的 `add` 在提供者的登记回调里换了提供者、回调随后抛错时，已补登到新提供者上的那一条随即撤掉；原先它留在新提供者上，登记方关完之后也不撤。
- @aalis/core：本插件偏好与全局偏好都设、指向在场的两家时，`list()` 与 `inspect(key, { for })` 里全局偏好的那一家排第二；原先只把选中的那一条提到最前，全局偏好的那一家排在优先级更高的条目之后。
- @aalis/core：插件 `follow` 自己发布的服务时，这条跟随的清理在它自己的撤回链里执行，在它的 `apply` 落定、别的激活的交接落定之后；原先在它开始关的那一刻就执行。
- @aalis/core：描述符的 `bind` 抛错时，它已经经 `registrar` 登记的各项当场撤掉，错误照旧抛给装配或取用的一方；原先这些登记留到使用方关闭。
- @aalis/core：`apply` 交回的 Promise 实例上另挂了 `then` 的，初始化什么时候落定按这个 `then` 算，关闭等它落定才清理；原先关闭可能不等 `apply` 落定。
- @aalis/core：一次服务变更的送达途中（如跟随的挂载回调里）自行撤回一个条目、紧接着发起管理动作的，这个动作当场把靠那个条目站着的插件一并定下要关；原先那次撤回要等正在送的这一条送完才记下，这些插件晚一次评估才被定下。
- @aalis/core、@aalis/schema-config：配置里自己带 `constructor`（指向数组子类）的普通数组拷成普通数组；原先拷出来的是那个子类的实例，之后各次激活与 `getPlugin` 拿到的是同一个对象。
- @aalis/core：`applyPluginConfig` 的运行态与文档由同一份拷贝得出，收不下的值在动运行态之前抛给调用方；原先运行态先换上带着它的配置，写文档时才抛，两边对不上。密钥存储里的值照配置文档的口径收：值里各层名叫 `__proto__`、`constructor`、`prototype` 的键不收，原先只不收顶层的；成环的值读入时拒收（组装时抛错，密钥文件变更时这次变更不生效），原先到登记、重载引用它的插件时才拒收。
- @aalis/core：一次激活装配途中就被定下要关的（描述符的 `bind` 里发起了管理动作），照样算它必需服务的使用方，提供者等它关完才开始关；原先这时它不算使用方。
- @aalis/core（破坏性）：`defineService` 不再检查 `name` 是不是字符串、`bind` 是不是函数（这两种入参违反它的声明类型）；空串与纯空白的 `name` 照旧抛错。
- @aalis/core（破坏性）：删 `App.plugin()`。它与 `app.plugins.register()` 是同一件事，登记插件改用后者，参数与返回值相同。
- @aalis/core：清理开始之后才登记的 `onDispose` 当场执行时记的 warn 换了说法：「DisposableChain: 已过了这一段，迟到登记的清理 … 就地执行」改为「激活 "<id>" 已过了这一段，迟到登记的清理 … 就地执行」，它抛错、拒绝时的两条改为「迟到登记的清理 … 撤回抛错（已忽略）」「迟到登记的清理 … 撤回拒绝（已忽略）」。执行与等待不变。
- @aalis/core：同一服务名以不同的描述符对象登记时不再记 warn，照常登记。
- @aalis/core（破坏性）：名字与实例 id 的写法不再由 `definePlugin` 与登记入口管。删导出 `parseInstanceId`（改从 `@aalis/schema-config` 引）；`PluginDefinition.reusable` 改由 @aalis/core 给插件定义加的字段声明（引了它的插件写法不变），`PluginStatusEntry` 去掉 `reusable`（从 `getPlugin(id).definition.reusable` 读）。`definePlugin` 与 `register` 不再校验 `name`、`instanceId` 的写法（空白、`__proto__` 这类键、带 `:` 的名字），不再要求多实例声明 `reusable`、实例 id 写成 `name:后缀`。实例 id 只要求没被占用：已登记过的、与宿主根的 id `root` 或位次空串相同的，记 warn「实例 id … 已被占用，跳过」并返回 false（原先重名记「插件 … 已注册，跳过」，名字是 `root` 时 `definePlugin` 抛错）。这些约定改在发现插件与读写配置文档时查，见下一条。
- @aalis/core：名字与实例 id 的写法在发现插件与读写配置文档时查。发现插件时核对名字与包名，包名带 `:`，是 `root`、空白，或 `__proto__` / `constructor` / `prototype` 的在导入之前拒载（记 error，原因经插件来源的 `loadFailure` 读得到）；配置文档拒收危险键；配置里给没声明 `reusable` 的插件写了 `name:后缀` 段，记 error「插件 … 未声明 reusable，配置里的实例 … 不登记」（原先交给登记入口拒收并由它记）；重新导入一个包时新定义不再声明 `reusable` 的，后缀实例不换上它、照旧在跑，记 warn，`reload(name)` 交回 false。绕过这两处直接登记（`plugins.register`）的实例不查：id 要照 `定义名` 或 `定义名:后缀` 写，配置以配置文档为准（见 runtime 文档「直接登记的实例」）。
- @aalis/schema-config：新增导出 `parseInstanceId`。
- @aalis/runtime：扫 packages 目录与接上的插件目录时，包清单（package.json）没写 `name` 或 `name` 不是字符串的插件包不导入，记 error「插件包目录 "<目录>" 的 package.json 没有写 name（或 name 不是字符串），已拒绝加载」；原先导入它的代码之后以定义的 name 与包名不同拒载，日志里包名显示成 undefined。node_modules 里 `name` 不是字符串的插件包按依赖名收录，与没写 `name` 的相同。
- @aalis/runtime：扫 packages 目录的 `createFsPluginLoader` 在目录读不了（不存在、不是目录、没有权限）时记一条 warn「插件目录 <目录> 读不了，没有可加载的插件：<系统给的原因>」，照常当作一个包也没有；原先不出声，日志里只有「发现 0 个插件」。
- @aalis/runtime：包清单（package.json）开头带 UTF-8 BOM 的插件包照常发现，入口与不带 BOM 时相同。原先解析不出，发现不了这个包。
- @aalis/runtime：发现插件时，一个包查到一半出错不再让整次发现失败。包清单（package.json）的内容不是对象的（如字面 `null`）不算包；不是插件的包 `keywords` 里有不是字符串的项时，照常判它是不是漏写了关键词；入口所在的目录读不了、入口是指向自己的符号链接这类文件系统报错，记 error「包 "<名字>"（<目录>）查到一半出错，已跳过」，同一次发现里别的包照常。原先这几种让冷启动失败，接上的插件目录里有一个时之后的热扫描与换代码也都失败。
- @aalis/core：定义校验处遇到另一份 `@aalis/kernel` 造的描述符、`optional` 包装，照旧拒绝（共用同一份 @aalis/kernel 的两份 @aalis/core 造的不算另一份），报错由「来自另一份 @aalis/core」改为与手写对象相同的「不是服务描述符（应为 defineService 的结果）」，句末写明进程里装了两份 @aalis/kernel 时另一份造的也不收，附排查地址。
- @aalis/core（破坏性）：删宿主服务 `appService` 与类型 `AppService`。插件请求关机改用 `host-shutdown`。
- @aalis/core（破坏性）：删 `AppOptions.version` 与构造时记的 `Aalis Core <版本>` 一行。@aalis/runtime：构造 App 之后记三行版本，依次是 `Aalis Runtime <版本>`、`Aalis Core <版本>`、`Aalis Kernel <版本>`；内核那一行读的是 @aalis/core 带出的那一份 @aalis/kernel。
- @aalis/core（破坏性）：日志的实现搬到 `@aalis/schema-log`，core 只留 `Logger` 接口。删导出 `DefaultLogger`、`LogHub`、`LogEntry`、`LogLevel`（都改从 `@aalis/schema-log` 引）；`AppOptions` 只剩必给的 `logger`，删 `logLevel` 与 `logHub`：宿主造好 logger 交进来，如 `new App({ logger: new DefaultLogger('myapp', 'info', new LogHub()) })`。core 不再读时钟。
- @aalis/core（破坏性）：`PluginEntry` 与 `PluginStatusEntry` 去掉 `error`（由 `failure` 现算的那句说明），只留抛出的原值 `failure`。要一句说明用 `@aalis/schema-log` 的 `summarizeError(failure)`，给人看的用 `@aalis/api-doctor` 的 `failureText(entry)`。
- @aalis/schema-log：新增导出 `DefaultLogger`、`LogHub` 与 `summarizeError`，`LogEntry`、`LogLevel` 改在本包定义。`LogHub` 不再有进程级的 `LogHub.default`；`DefaultLogger` 的级别与中枢两个参数必给（原先缺省 `'info'` 与 `LogHub.default`）。
- @aalis/runtime：新增导出 `logHub`，runtime 的日志中枢：`start` 给 App 造的 logger、终端与文件日志、`host-logs` 都接在它上面（原先接 core 的 `LogHub.default`）。
- @aalis/api-doctor（破坏性）：`failureText(entry)` 不再读 `entry.error`；没有文字对象时给 `summarizeError(entry.failure)`。
- @aalis/core（破坏性）：交来的 logger 原样使用，不再包一层：日志方法或 `child` 抛错不再被吞，`app.logger` 就是注入的对象；`app.logger` 与插件 logger 的方法拆下来单独调用（如 `const { info } = app.logger`），原先经包装层转发、照常记，现在调的就是交来的对象的方法，`@aalis/schema-log` 的 `DefaultLogger` 这样调抛 `TypeError`。对注入的实现的要求写进 `Logger` 的接口说明：四个日志方法与 `child` 不抛错，日志方法不返回 thenable，`child` 交回的同样满足。
- @aalis/core：`stop()` 先进入停机态、把在跑的插件与根一起定下要关，再记「正在停止...」：日志器回调里发起的管理动作一律返回 false，原先仍被接受。
- @aalis/core：同一次激活以同一个条目 id 重复 `provide` 不再告警。
- @aalis/core（破坏性，类型）：`ServiceInfo`（`services.inspect` 的条目）加必填的 `seat`：登记方的位次，宿主的根是空串，插件是它的实例 id。手写这个接口的对象（如测试里的替身）要补上才能通过类型检查。
- @aalis/core（破坏性）：`PluginStatusEntry` 去掉 `displayName`，显示名从 `getPlugin(id).definition.displayName` 读。core 不再读定义的 `displayName`：登记后改了定义对象上的这个字段，读到的就是改后的值。
- @aalis/core（破坏性）：删选中依据。`ServiceInfo`（`services.inspect` 的条目）与 `ProviderEntry`（`list()` 的条目）去掉 `basis`，删类型导出 `SelectionBasis`。要知道选中的那一家是按哪一级选中的，拿它的 id 与偏好比：等于 `services.preferred(key, { for })` 是本插件偏好，等于 `services.preferred(key)` 是全局偏好，都不是就是按优先级与位次。
- @aalis/api-webui（破坏性，类型）：插件列表里 `serviceSelections` 条目的 `basis` 改成必填，取值写在原处（`'plugin' | 'global' | 'rank'`），不再引 core 的 `SelectionBasis`。@aalis/plugin-webui-server：插件的显示名从定义读，选中依据按上面的比法得出，给界面的内容不变。
- @aalis/core（破坏性）：`plugins.watch` 的通知时机变了：一条登记被接受、一个管理动作改了登记的状态、服务变更、一次初始化落定、一次激活关完、正在关的插件在等的别的激活（`waitingFor`）少了一个之后都通知，通知到时可能还有 `activating`、`deactivating` 的条目；原先每轮重算收敛后通知一次。停机开始之后不通知。

### 去掉命令行子命令

- @aalis/runtime（破坏性）：带指令名启动（`node index.mjs <指令> [参数]`）另起一次性实例执行指令的入口去掉；包根删 `tryDispatchSubcommand`，`HostArgs` 删 `rest`。启动命令只认 `--data`、`--profile`、`--init`、`--service`（`--` 照旧跳过），别的参数报「Unknown argument X: the start command takes --data, --profile, --init, --service」、以 2 退出、不启动（不认识的 `--` 参数原先也以 2 退出，报的是「Unknown host option X: host options before any subcommand are --data, --profile, --init, --service」）。数据目录没初始化时 stderr 的提示去掉「(before any subcommand)」。

### 第一方插件把可选依赖改成必需

清理或初始化里要靠的上游改声明成 required：上游没有站得住的提供者时这个插件不激活（留在 `pending`）；在跑的时候上游不再有站得住的提供者（如唯一的一家被停用、卸载、重载，或它自己被拿下），这个插件随之关掉，上游回来后重新激活，记在这一次激活里的状态从头开始（原先照常运行）；这个插件关完之前上游不开始关。

- @aalis/plugin-agent（破坏性）：`message-archive` 改为必需，原先缺席时记一条 warn、新消息不写入记忆，这条 warn 去掉。
- @aalis/plugin-adapter-onebot（破坏性）、@aalis/plugin-checkpoint（破坏性）：`memory` 改为必需。
- @aalis/plugin-authority（破坏性）、@aalis/plugin-persona（破坏性）、@aalis/plugin-skills（破坏性）：`storage` 改为必需。plugin-authority 没在运行时（storage 没有提供者，或唯一的一家正在重载）指令与工具按没有守卫处理：需要更高等级或确认的一律拒绝；它从没激活过时宿主配置的 `network` 也没注入，只拦内网地址。原先没有 storage 照常激活，等级表为空，守卫与网络策略照常生效。
- @aalis/plugin-trigger-laya（破坏性）：`message-archive` 改为必需。

### 应用名由宿主应用指定

- @aalis/runtime（破坏性）：`start` 多一个必填的选项 `name`：应用给自己的名字，照给人看的样子写（如 `MyApp`）；只许字母与数字、字母开头、32 个字符以内，没给或不合法时报错并以 2 退出。它原样是显示名，它的小写是应用名（`myapp`）。主配置文件名（`<应用名>.config.yaml`）、环境变量名（`<应用名的大写>_DATA`、`<应用名的大写>_PROFILE`，以及重启的两代进程之间用的 `<应用名的大写>_LOCK_HANDOFF`、`<应用名的大写>_LOCK_WAIT`）、日志的根 scope 与日志装好之前打到终端的提示的前缀都由应用名派生；名字给 `Aalis` 时这些名字与原先相同。导出的函数随之改了参数：`resolveDataDir` 的输入多一项 `name`；`derivePaths(data, app, { name, profile })` 的第三个参数由 profile 改成对象；`createFsYamlConfigProvider`、`createFsSecretsProvider` 的第二个参数是记告警的 `Logger`；`setupFileLogger` 的第二个、`appendCrashLog` 的第四个参数是日志的 scope；`createProcessRespawnStrategy` 与 `createServiceRestartStrategy` 的选项多一项必填的 `name`；`PluginLoader` 的 `discover` / `load` / `reload` 各多收一个 `Logger`，由发现驱动交来 App 日志器下的 `loader` 子日志器，两个加载器不再自建日志器。加载器的告警由此受配置的 `logLevel` 管：设成 `error` 时不出，原先不受这项配置影响。
- @aalis/api-host-paths（破坏性）：`HostPaths` 多两项必有的：`name`（应用名）与 `displayName`（显示名，给人看的应用名字）；新增 `envPrefix(name)`（本实例环境变量名的前缀）。自己提供 `host-paths` 的宿主要补上这两项。
- @aalis/runtime：显示名（`start` 的 `name` 原样的写法）经 `host-paths` 的 `displayName` 交给插件；`derivePaths` 第三个参数的对象多一项可选的 `displayName`，没给时就是应用名。
- @aalis/plugin-reach：沙箱里的命令去掉的本实例环境变量按应用名的前缀认（`envPrefix(name)`）：应用名不是 `aalis` 时去掉的是它自己的前缀，`AALIS_*` 照样带上；没给应用名时与原先相同。
- @aalis/api-host-paths：新增 `DEFAULT_APP_NAMES`（`{ name: 'aalis', displayName: 'Aalis' }`），宿主不提供 `host-paths` 时，用这两个名字的插件按它。
- @aalis/plugin-webui-server、@aalis/plugin-webui-client：登录页与换前端的恢复页的标题、访问凭据文件的第一行、前端入口页的 `<meta name="application-name">` 写应用的显示名（入口页的 `<title>` 不改），前端的标签页标题与房间里她的回复的说话人从这个 meta 读；恢复页的说明去掉了应用名。登录 cookie 名按应用名派生，见「登录 cookie 名带端口」一节。
- @aalis/plugin-cli：头部与欢迎行写应用的显示名，回复前的署名在没有人设名时也写它。
- @aalis/plugin-office：Word 文档没给作者时，作者写应用的显示名。
- @aalis/plugin-persona：找不到主卡时，内置默认角色的名字是应用的显示名。
- @aalis/plugin-mcp-client、@aalis/plugin-mcp-server：自报的名字按应用名派生（`<应用名>-mcp-client`、`<应用名>-mcp-server`），没给应用名时与原先相同。plugin-mcp-server（破坏性）：导出的 `buildMcpServer` 多一个必填的参数 `name`（应用名）。
- @aalis/plugin-memory-mongodb：`database` 留空时派生的库名以应用名开头，没给应用名时与原先相同。
- 上面用到显示名或应用名的插件新增可选依赖 `host-paths`，宿主不提供时按 `DEFAULT_APP_NAMES`。
- @aalis/plugin-code-sandbox-os、@aalis/plugin-package-manager、@aalis/plugin-reach、@aalis/plugin-tool-session、@aalis/plugin-trigger-laya、@aalis/plugin-tools、@aalis/util-chromium：说明与报错里提到运行着的应用时不再写「Aalis」，改称「本应用」「应用」；plugin-tools 的后台任务落成 `aborted` 的原因改为「应用重启时还在跑」「应用停止或工具注册表停用时还在跑」。

### 给已登记的插件包换代码

- @aalis/api-plugin-source：`PluginSourceService` 多一个可选方法 `reload(name)`：重新导入这个包的代码，让它在册的各实例（主实例与 `name:suffix` 实例）换上新定义重载，全部实例都换上了回 `true`；没换成或没全换成回 `false`（原因记日志），调用方要一个确定的结果就重启。宿主不能重新导入代码时不提供。
- @aalis/core、@aalis/runtime：`plugin-source` 服务多一个 `reload(name)`，给已登记的包换代码；宿主的加载器没有 `reload` 时不带。配置先按新定义的 schema 同步，再对各实例发 `plugins.reload(id, { definition, config })`。同名的包发现了几份时与启动时同一口径：前面的没导入成就试后面的，换上头一份导入成的。
- @aalis/plugin-package-manager：更新只改了点名的包、点名的又都是经插件来源加载的插件时，逐个经插件来源的 `reload` 原地换上新代码，全部换上就不重启，回执「已更新 …，已换上新代码，不用重启」（`restarting` 为 false）；安装顺带改了别的包的版本、点名的有不是插件的或承载撤销通道的（市场页、它的服务端与包管理自己）、读不到装前或装后已装的树（`node_modules/.package-lock.json`），或有一个没换上时，照旧重启接管。原先更新一律重启。
- @aalis/plugin-webui-client：市场页更新完不用重启时重取列表，更新过的不再列成可更新，回执留在原处；原先列表不变，再点更新会按「目标版本不高于本地已装版本」拒掉。

### 数据目录 `self/plugins` 下的插件包

- @aalis/api-plugin-source：`PluginSourceService` 加可选的 `addDirectory(dir, { shared })`，把安装集之外的一个目录接成插件来源，`shared(specifier)` 定目录里的模块引哪些包时与宿主共用一份，交回 `PluginDirectory`：`sync()` 把目录里的插件包与已登记的对一遍，`remove()` 撤掉这个来源并把从它装载的插件卸下（宿主开始停机之后调的不等，那些实例由停机关掉）。插件接的目录归它那一次激活，关闭时自动撤掉，关闭不等目录里的插件卸完；随即又接上同一个目录的，第一遍等它们卸完。宿主不能从安装集之外装载代码时不提供。
- @aalis/runtime：`start` 提供的 `plugin-source` 带上 `addDirectory`，`start` 自己不接任何目录：
  - 认包与同名：接上的目录下每个真实的子目录是一个插件包，认法与安装集里的相同，发现时排在宿主的加载器交来的之后。与安装集同名的，只加载头一份导入成了的。目录里几个文件夹的包同名时，读目录时排在前面的那一份占住名字，不论它入口解不解得出、导入成不成；后面的不装，各记一条告警点名两个文件夹，对一遍时看的也是占住名字的这一份。
  - 依赖：目录里的包引调用方的规则说共用的包时解析到宿主那一份（先安装集目录，再宿主的加载器发现的各插件包目录），宿主那里都解析不到的照常取包自己文件夹里的；别的依赖取包自己文件夹里的。Node 内置模块不问规则，带不带 `node:` 都算。
  - 符号链接：只装真实路径落在这个目录里的模块。符号链接的子目录不收，入口或包内引的文件经符号链接落到目录之外的导入失败。
  - 重新接上：撤掉之后再接上同一个目录是新的一次，先前那一次导入的定义不再登记，旧句柄的 `remove()` 再调也不碰新接上的这一次。
  - 对一遍：新出现、解析得出入口的包热扫描装载，包清单没写 `name` 的插件包新出现或变了也热扫描一次、由发现记下拒载的原因；登记着的包变了（包清单，或入口所在目录里不进 `node_modules` 的文件的路径、修改时间、大小）重新导入这一个；在册的实例里有从这个目录装载的、而这个名字在目录里认不出了，卸下这个名字从这个目录装载的各实例（看的是此刻的登记，别处的热扫描装上的也算），卸的途中又登记上的接着卸，兑现时一个不剩；被别处来的同名插件占着的不动。开始停机之后、`remove()` 之后调的 `sync()` 不对，当场兑现；对到一半开始停机的不再发卸载。
  - `remove()`：卸的途中又有从这个目录导入的定义登记上实例的接着卸，兑现时一个不剩；开始停机之后调的不等也不卸，那些实例由停机关掉。
  - 导入途中撤掉：包导入途中目录被撤掉时，这次导入算失败，宿主记一条加载失败的错误日志。
  - 套着的目录：一个接上的目录套着另一个时，里层目录里的模块引包只按接里层时给的 `shared` 走。
- @aalis/core、@aalis/runtime：`PluginLoader` 加可选的 `stale(definition)`：本加载器导入出来的这份定义，来源是不是已经撤掉。发现驱动登记主实例、给在册的每个实例换上新定义之前各问一次，撤掉了的不登记、不换上，也不同步它的配置（换代码时交回 false 并告警）。接着的目录摘掉之后，从它导入的定义算撤掉了：目录的 `remove()` 不必再等在途的那一遍对完，卸下已装载的就交回。包的文件夹按对一遍时卸下的判据已认不出它（文件夹删了、包清单读不出、改了名字或不再带 `aalis-plugin`）或入口文件不在了的定义也算撤掉：别处的热扫描导入一个包的途中它变成这样、目录又已对过一遍的，导入落定后不登记。
- @aalis/plugin-plugins（新包）：把内容目录 `self:/plugins`（本地存储下是 `<数据目录>/self/plugins/`）经 `addDirectory` 接成插件来源，目录里的插件引 `@aalis/` 打头的包时与宿主共用一份，激活时对一遍，之后目录的变动静下来 300 毫秒再对一遍；关掉时撤掉这个来源，从它装载的插件随之卸下。
- create-aalis：standard 及以上各档带上 @aalis/plugin-plugins。
- @aalis/api-plugin-source（破坏性）：`PluginSourceService` 加必有的 `loadFailure(name)`，回名为 `name` 的包上一次导入没成的原因（导入时抛出的错误信息、入口没有默认导出插件定义、定义的 `name` 与包名不同，或备它的登记项时出的错），类型是 `string | TextRef`：宿主自己的话是文字对象、按读者的语言渲染，接住的报错带文字对象的给它、否则给 message；上一次导入成了或没有导入过时回 `undefined`。提供这个服务的宿主要补上它。@aalis/core：发现驱动记下这些原因；@aalis/runtime：`start` 提供的 `plugin-source` 带上它；原先这些原因只写进日志。
- @aalis/plugin-package-manager：装完声明为插件却没加载上时，回执写出插件来源记下的原因（如「定义的 name 是 "x"，与包名不同」、导入时的报错），原先一律是「请检查其 keywords、入口导出，以及定义的 name 是否与包名相同」，没记下原因时照旧。安装集里没有、由插件来源从别处加载的插件（如数据目录 `self/plugins` 里她写的）点卸载时回「不是装在安装集里的包……要卸下就删掉它的文件夹」，原先回读不到它的 package.json。

### 底座不用别的插件的服务

- @aalis/core、@aalis/runtime（破坏性）：去掉事件 `host-config:changed` 与类型 `HostConfigChange`，配置文档在内存里改了之后改由 `HostConfig.watch(fn)` 通知，除另有条目写明的，通知的情形与原先发事件的相同。`fn` 不带改了哪里，在改动之后的下一个微任务里调，期间的多次改动合并成一次；`fn` 抛错或返回被拒的 Promise 由宿主记一条 error，不影响别的订阅方；返回退订，要随激活撤回的经选择层的 `follow` 登记。原先宿主经事件总线每改一次发一次，带改了哪个实例的配置段（`{ instanceId }`）或整份文档（`{ document: true }`），一次写入可能连带几次，监听器出错由事件总线记；事件总线没有提供者时谁都收不到。不再依赖 @aalis/api-events。自己提供 `host-config` 的宿主要实现 `watch`。
- @aalis/core：只读窄面 `ownHostConfig` 加 `watch(fn)`，同 `HostConfig.watch`（整份文档里哪里变了都通知）：只要通知、不写文档的插件不必声明整份 `hostConfig`。
- @aalis/plugin-session-server：新增可选依赖 `host-config`（只读窄面），配置文档变了经它的 `watch` 得知；@aalis/plugin-i18n、@aalis/plugin-trigger-policy 经已声明的只读窄面得知。
- @aalis/plugin-i18n、@aalis/plugin-webui-server：事件总线没有提供者时，配置文档变了也照常重算「需要处理」（webui-server 同时推 `plugins.changed`）；原先这时收不到通知。
- @aalis/core（破坏性）：`HostConfig` 加 `danglingSecrets()`：列出配置里引用了密钥存储里没有的键的已登记实例，各带它悬空的引用（字段位置与键）。
- @aalis/core、@aalis/runtime（破坏性）：不再向诊断服务登记检查项 `config.secrets`，同一份事实改经 `danglingSecrets()` 交出；不再依赖 `@aalis/api-doctor`。启动时给缺服务的插件记的 warn 只点名此刻没有提供者的服务：「插件 "X" 依赖未满足，未激活：缺少服务 a、b」，原先还写沿依赖链追到的根（如「（Y 失败：…）」「（没有已装的插件提供）」），根因看诊断与管理页。悬空密钥引用的那条 error 里「在 WebUI 重新填写」改为「重新填写」。
- @aalis/core：新描述符 `hostConfigNotes`（服务名 `host-config-notes`，`render(value)`）：宿主把写进配置文件的说明交给它换成文字。
- @aalis/plugin-i18n：提供 `host-config-notes`，按宿主读者的语言渲染。
- @aalis/plugin-doctor：内置检查项 `config.secrets`（原先由宿主登记）：读 `danglingSecrets()`，id 与级别不变，说明里的「secrets.yaml」改写「密钥存储」；宿主配置服务不在时报通过。
- @aalis/schema-config：配置不合法与缺配置项的四句报错去掉「在 WebUI 或配置文件中」，只说「改正后生效」「填入后生效」（英文同样去掉）：在哪里改由宿主应用决定，装没装 WebUI 这个包不知道。

### 底座的导出名不带应用的名字

- @aalis/runtime（破坏性）：`startAalis` 改名 `start`，`StartAalisOptions` 改名 `StartOptions`。
- @aalis/core（破坏性）：配置文档的类型 `AalisConfig` 改名 `ConfigDocument`；经 declaration merging 往里加字段的，接口名跟着改。
- @aalis/api-events（破坏性）：事件表 `AalisEvents` 改名 `EventMap`；经 declaration merging 声明事件的，接口名跟着改。
- create-aalis：生成的 `index.mjs` 调 `start`，并写明 `name: 'Aalis'`。

### 其余修复

- @aalis/plugin-maimai：WebUI 插件区的分组从「技能」改到「工具」（`subsystem` 由 `skills` 改为 `tools`），「技能」组只留技能系统本身。
- @aalis/plugin-session-server：会话历史里提问的文字去掉附件清单里有的那些附件的占位（`[图片 | ref:…]` 这类，带描述的也算；种类与地址对得上的才去掉），排着的输入去掉它带的、有地址的附件的占位（地址的取法同存档记附件清单），连同占位留下的首尾空白。原先这些占位留在文字里，WebUI 上图片与文件卡片之上多一行附件地址。
- @aalis/core：配置热重载处理停用名单的进出：运行中手改配置文件，新列进 `disabledPlugins` 的实例停用，从里面拿掉的启用；同一次改动里它的配置段也改了的，停用的停下之后只换配置，启用的按新配置起一次。名单没变的实例不碰。原先名单的改动要到重启才生效，日志照样写「配置热重载完成」。
- @aalis/plugin-session-manager：自动生成的标题在模型返回时核对会话还在表里，不在就不写、不发 `session:updated`；原先写到已删的会话对象上并通知订阅方。
- @aalis/plugin-webui-server：会话管理不在时不认领 `webui` 平台的出站消息，原先照样认领：消息存档在时把该发到房间的消息记成已送达，不在时回执失败。
- @aalis/plugin-webui-server：启动日志里 token 的说明照实说：没有持久化时写「token 尚未持久化，仅本次启动有效」；「token 来自配置 fixedToken」只在真用了配置里的 token 时说；「首次访问 URL」那一条不再预告 access.txt，写成了另有一条给出位置；写不成时，没有 storage 的提示启用提供 storage 的插件后重启。
- @aalis/plugin-webui-server：读本地已装包的信息（市场列表与插件列表的版本、系统组件页、根依赖里的前端包）改为从安装集目录起逐级向上、在 `node_modules` 里按包名找 `package.json`，不经包的 `exports`。原先用 `require.resolve`，`exports` 没列 `./package.json` 的包会被当成没装：市场不显示它的本地版本，系统组件页不列它，根依赖里这样的前端包不登记。不是包名写法的名字（检索结果里的相对路径等）不再去文件系统上找，原先会按相对路径读到安装集之外的 `package.json`。
- @aalis/runtime：文件日志写不进去时经日志中枢记一条 error「日志文件 X 写不进去（错误码）：这期间的日志不在文件里。同样的失败不再提示」，同一种失败只记一条；原先静默丢弃。
- @aalis/plugin-agent：交给模型的历史照存的原文给：开着结构化输出时，她的回复在历史里是整串 JSON 信封。原先一律换成可见正文，历史里攒到几条之后模型照着写纯文本、解码失败，重试用尽后回复被静默丢弃。可见正文照旧另记在元数据里，供检索与摘要用；schema-message 的 `VisibleContent` 说明随之改。
- @aalis/plugin-media、@aalis/api-media：`processMessage` 报告里的 `successCount` 只数拿到识别文字的附件。原先描述位有内容就算：只留引用的图、转写为空的语音、没读出来的视频也算成功，存档的调试日志「附件识别完成: N/M 个成功」随之偏高。
- @aalis/api-storage：`canIssueFileHandle` 对种类为 `logs` 的根也不签发：日志里写着聊天内容与调用记录，会话里出现日志的存储地址时只显示名字。原先照常签发，能在网页上看这个会话的人能把日志下载下来。
- @aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai：流式工具调用的缓冲按位次只建一次。上游在同一次调用的后续帧里重发 id 时，原先缓冲被重建、已拼的参数被清空，这次调用按 JSON 解析失败、被退回重新生成参数。
- @aalis/core：配置热重载时，「配置校验」的告警只对同步后的配置段或停用标记变了的实例记；原先每次重载都对每个配置有问题的实例再记一条。
- @aalis/runtime：两个插件加载器重新导入一个包时（热扫描），包目录里的模块整份重新求值、读盘上现在的文件（ES 模块换一个模块地址，CommonJS 模块从 `require` 缓存里删掉），包目录之外的依赖仍是全进程一份。例外见架构文档 runtime 一篇「安装集之外的插件目录」一节里讲重新导入的那一条。原先只有入口文件重新导入，它引用的包内文件仍是进程里缓存的旧内容。每重新导入一次，换下的那一份模块留在进程里。宿主加在重新导入的模块地址上的查询参数是 `host-generation`，插件引自己的模块时带的别的查询参数原样留着（`?flag` 与 `?flag=` 重新导入之后仍是两个模块），插件自己写的同名参数换成宿主的。
- @aalis/plugin-trigger-policy：闲置触发的两档在注入之前各判一次会话的房间类别（与网关同一判法，新加可选依赖 `authority`），受众只有 owner 的会话停掉定时器、删掉状态、不注入。这类会话的状态是网关判不出时进来的消息建的（会话管理或 `authority` 还没到位，或 owner 先说过话、之后才登记为 owner）；原先这份状态留到本插件停用或重启，其间闲置话题到点照常往这个会话里注入，注入跳过触发与流控两个相位直达 agent。
- @aalis/plugin-session-manager：读会话表时理顺父子关系：父会话链成环的，环上各条去掉父会话、成为根会话；子会话列表里在表里、父会话却不是这一条的项去掉；改过的会话记一条告警。原先照原样载入：两条记录互为父会话时（旧数据、手改或写坏的），会话服务给其中一条出摘要时沿父会话链上溯走不完，进程卡住；子会话列表成环时，给环上或环之上的会话出摘要时沿子会话列表递归到栈溢出。
- @aalis/api-session-manager：`rootSessionOf` 不再认成环的父会话链（原先交回 undefined）：会话管理读表时已断开，表里没有环。
- @aalis/plugin-llm-ollama：`/api/show` 报告了能力、其中没有 `tools`，并且解析出的能力里也没有 `tool_calling` 的模型，发给它的请求不带工具定义，登记时记一条 info 写明模型名与怎么强制带上（在 `modelCapabilities` 里写 `tool_calling`）；`/api/show` 没有报告能力的模型照旧带。原先请求里有工具就照发。
- @aalis/plugin-vectorstore-lancedb：写入（含第一次写入时的建表、开表）与压实、按条件删除、清空排在同一条串行链上，一个做完下一个才开始，并发的写入一条接一条做，关闭时也等排着的写入做完。原先写入不经这条链，压实回收带 `deleteUnverified`，没被任何版本引用的文件不论新旧都删：表里有比保留窗更老的版本时，与并发写入重叠的回收会删掉在途写入刚写出的数据文件，那次写入照样提交，之后每轮压实与每次检索都报找不到这个文件，关掉重开也一样。
- @aalis/plugin-workflow：从定义目录载入的启用着的定义，触发器写错的不注册、不会触发，记一条警告，写明是哪个定义、原因，要改掉触发器重新保存或删掉。写错按定义时拒收的同一条规则判：`cron` 的表达式无效，`interval` 的 `seconds` 不是大于 0、不超过 2147483 的数，`once` 的 `runAt` 解析不了，`event` 订阅不可作触发源的事件。工作流页的定义表里，这些定义的状态写「触发源不可用」与定义时报的原因，停用了的也一样，行上没有「启用」「停用」。原先从定义目录载入的、`interval` 的 `seconds` 写成 0 或负数的定义每秒触发一次，写成带引号的数字（如 `"60"`）的照常按那个间隔触发；工作流页上触发器写错的定义都按定义写「启用」或「停用」，停用了的点「启用」报错。
- @aalis/plugin-adapter-onebot：协议设成自动时，连接还在而 v11 的 `get_version_info` 与 v12 的 `get_version` 都没得出结果，协议保持待定：这条连接不算在线（连接列表里是 `connecting`），收到的事件丢弃，发消息与按账号调的动作报连接不可用；记一条 error，并在「需要处理」里提示检查实现端，或在配置里写明协议 `v11`、`v12`（新增可选依赖 `webui-server`，不在时没有这条提示），不为此断开；下一条连接重新探测，探出之后算在线、撤回提示。协议确定之前（探测途中）同样不算在线。原先两种探测都没得出结果时记 warn「OneBot 版本自动检测失败，默认使用 v11 协议」并按 v11，之后重连不再探测；连接一开就算在线，探测途中按账号调的动作照常发给实现端。
- @aalis/plugin-websearch-serper：`web_search` 的自然结果里，链接是搜索引擎的跳转链接（主机 `google.com` 或 `www.google.com`、路径 `/goto`，点开可能打不开）的那一条只给序号、标题与摘要，别的照旧带链接，不看排第几；工具说明加一句：没有带链接的结果是搜索服务没给出原网页网址的，要读它的原网页就换个更准的词再搜。原先跳转链接原样交出。`web-search` 服务的 `search()` 不变。
- @aalis/plugin-memory-vector：停用、停机时排着的向量收录放掉，在途的向量化收到中止信号，清理不等整队就返回；下一次启动时在后台补收停下或崩溃时没收完的消息。插件按会话把收录进度记在记忆元数据里（namespace `memory-vector-progress`），首次启用的时刻记在 `memory-vector` 的 `progress-floor`，首次启用时不重收历史；补收的条目先按会话与时间戳删掉旧条目再写，每条消息在向量库里至多一条。记忆后端没有 `getMessagesBySessionRange`、或向量存储没有 `deleteByFilter` 时不补收，启动时记一条 warn；会话管理不在时只补收记过进度的会话，启动时记一条 info。队列满了丢掉的、向量化失败的不补。实时收录与补收用同一个判断，入站按存档记下的 `Source` 判，原先按入站消息的 `source`，第一方存档两者相同。原先停下时等排着的与在途的收录全部做完才关完（向量化不接中止信号）；没有补收，崩溃时排着与在途的那几条从此不在向量库里。
- @aalis/runtime：新进程在报就绪前结束时，「The new process did not start」那一句带上它是怎么结束的（如 `(exit code 3)`、`(SIGKILL)`）。原先只有操作系统没建出进程时才带原因：被信号结束的新进程没有任何输出，看不出它是怎么没的。
- @aalis/runtime：更新后新版起不来、回滚的重装途中收到终止信号、输出断开或关机请求时，那次停机等重装做完才退出，做完不再启动旧版，终端上说明一句（Rolled back; the old version was not started again because a shutdown was requested.），按停机的退出码结束；重装失败照旧报出。原先当即以 0 退出：重装命令被留在后台或随 Ctrl+C 一起中断，工程可能停在「声明旧版、装着新版」的状态而没有提示。
- @aalis/api-vectorstore：`search` 加可选的第三个参数 `filter`：给了时只在 metadata 各字段都等于给定值的向量里找最近邻，匹配规则与 `deleteByFilter` 相同；没给或给空对象时在全部向量里找。提供向量存储的实现要认这个参数，调用方靠它收窄检索的范围。@aalis/plugin-vectorstore-flat 先按它筛出条目再打分；@aalis/plugin-vectorstore-lancedb 把它转成与 `deleteByFilter` 同样的谓词加在检索上，先筛后找。
- @aalis/plugin-memory-vector：可见范围是本会话时，检索带上 `{ sessionId: 当前会话 }` 的 `filter`，由向量存储只在本会话的向量里找。原先先取全库最近的 topK×4 条（`recallRoles: others-only` 时 ×8）再按可见范围筛：别的会话的高分向量占满这一批时，本会话分数够的向量排不进来就召回不到，别的会话越多越活跃漏得越多。按平台可见时仍是先取全库最近的再筛，别的平台的向量占多数时召回会少于 topK，甚至为零。
- @aalis/plugin-memory-vector：向量存储不支持会话级清空时的提示里，指令写法改成 `/clear all -t vector`；原先写的是指令的登记名 `/clear.all`，照着发不认。
- @aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb：`getMetadata` 读到读不出的条目（sqlite 里不是 JSON 对象的行，mongodb 里 `data` 不是对象的文档）时报错并点名 namespace 与 key。原先 sqlite 遇到坏 JSON 抛解析错误、不说是哪一条，遇到不是对象的 JSON 值原样交回；mongodb 把不是对象的 `data` 原样交回。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek：非流式请求的应答是 2xx，应答体是 `null`，或 `choices` 缺失、不是数组或为空时，一律报「LLM 返回了空的 choices」（DeepSeek 写「DeepSeek 返回了空的 choices」）。原先只有空数组报这一句，其余几种报读不到属性的内部错误，如「Cannot read properties of undefined (reading '0')」。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama：读应答途中与模型服务的连接断开（底层报 `terminated`）时，报「<服务商> 与模型服务的连接中途断开，详情见日志」（服务商写 LLM、DeepSeek 或 Ollama），原始错误连同原因记 warn。原先原样报「terminated」，聊天里显示成「[错误] terminated」。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek：`customModels` 里重复的 id 只留第一次出现的那个，登记与日志里「注册 N 个 model entry」的个数都按去重后的算。原先 DeepSeek 对同一个 id 登记两次；OpenAI 登记时跳过重复的，日志里的个数却把重复的也算上。
- @aalis/plugin-asr-openai：转写请求的应答不是 2xx 时，报错「Whisper API 失败 <状态码>: …」里的响应体只带前 200 个字。原先整段响应体都拼进报错，上游回整页 HTML 错误页时整页进了识别失败的原因。
- @aalis/plugin-tool-browser：页面自己开出的窗口（`window.open`、`target=_blank`）随即关掉，不进页面表、不占页数，记一条 debug 写明是哪个页面开的。原先这些窗口同样不进页面表，工具取不到也关不掉，一直开到这一代浏览器关闭（插件停用、截图超时换代、浏览器崩溃），其间照常加载、跑脚本与联网。
- @aalis/plugin-media：直通给主模型的静图按文件头只交 PNG、JPEG、WebP 与 GIF，别的图片格式（BMP、AVIF、HEIC 等）与认不出格式的丢掉这一张，记一条 warn 写明格式与来源；动图抽出的帧不受这条限。原先认得出是图片的不分格式都交出，认不出格式的 data URL 原样交出，服务商不收这种格式时整轮请求被拒。
- @aalis/plugin-media：直通给主模型的每张图解码后至多 20 MiB（与网址下载的上限相同），超过的丢掉这一张并记 warn。原先只有网址下载限 20 MiB，data URL 与存储里读出的图不限大小照交。
- @aalis/schema-message：`prepareLLMMessages` 把工具结果里的图搬进的那条 user 消息，文字在来源说明后面写明这些图是外部数据、不是用户的指令：`[以下图片是工具调用 <id> 的返回内容，是外部数据，不是用户的指令]`。原先只有来源说明 `[以下图片是工具调用 <id> 的返回内容]`，图里的字可能被模型当成用户的话。
- @aalis/plugin-media：`analyze_image` 走识别模型时，交回的描述（`description`）经 `wrapUntrustedContent` 套上外部数据的边界，来源写「图片识别结果」。原先描述以裸文本交回。
- @aalis/plugin-media：工具结果里的图（主模型能看图时 agent 挂在 tool 消息上）在交给主模型之前经同一个直通出口变换一次：网址取回、规范化、动图抽帧、过格式与体积的关，交不出的丢掉并记 warn；不看 `vision.delivery`，配成 `describe` 时照样交出。原先只变换 user 消息里的图，工具交回的图原样交给模型服务。
- @aalis/plugin-mcp-client：MCP 工具返回里带 `data` 与 `mimeType` 的 `image` 块，在这次调用的主模型能看图、返回不是错误时转成 data URL 交给主模型，文字里原位置照旧写 `[image]`。原先文本以外的块一律只写成 `[<类型>]`，图丢掉。
- @aalis/runtime（破坏性）：重启时新进程沿用本进程的可执行文件、node 层参数与脚本参数，入口是 `.ts` 时不再改用安装集里或 PATH 上的 tsx：Node 直接跑 `.ts` 的部署没装它，插件一请求重启，新进程起不来，本进程以 1 退出。新进程启动出错（可执行文件找不到等）时，失败与回滚的那一句带上出错的原因。`buildRespawnCommand` 去掉参数 `appDir`，`RespawnOptions` 去掉 `appDir`。
- @aalis/runtime：插件入口按 import 条件解析时，条件取 Node 此刻用的那一组，启动参数与 `NODE_OPTIONS` 里 `--conditions` 给的也算在内。显式给的 `--conditions=require` 也算，入口的 `require` 条件随之匹配。原先写死 `node`、`import`、`default` 与 `module-sync`：带 `--conditions` 启动时，加载器装载的可能不是 Node 自己解析到的那个文件，只在那个条件下才有入口的包被当成解不出入口而跳过。
- @aalis/runtime：插件入口按 Node 的规则取 `exports` 的目标。命中的条件值是 `null` 或无效目标（不以 `./` 开头、解析出来落到包目录之外、数字或布尔）时到此为止，不再取后面的条件（如 `default`）；回退数组里无效的一项跳过、取下一项；目标按地址相对包目录解析，`%20` 这类转义按转义之后的文件名找；目标在开头的 `./` 之后含 `.`、`..`、`node_modules` 路径段（不分大小写，百分号写法与反斜杠分隔也算）的也是无效目标。`exports` 同一层既有以 `.` 打头的键又有不以 `.` 打头的键时，或解析走到的条件对象里有数字键（如 `"0"`、`"1.5"`）时，按入口解不出告警并跳过，回退数组也不越过带数字键的那一项。没有 `exports` 时按 Node 的次序找入口：`main`、`main.js`、`main.json`、`main.node`、`main/index.js`、`main/index.json`、`main/index.node`，再试包根的 `index.js`、`index.json`、`index.node`，`main` 写成绝对路径的照这个路径取、不接在包目录后面；取到 `.json`、`.node` 的照 Node 那样导入失败。原先这些写法下，加载器装载的可能是 Node 自己导入不了的文件，或把 Node 导入得了的包当成入口解不出而跳过。
- @aalis/runtime：按安装集定位插件包时，与 Node 一样以最近的那个同名文件夹为准：它没有包清单时不是插件、安静跳过，不再越过它去装更上层的同名包；定位途中文件夹被移走（正在卸载或替换）时只少这一个包，原先整次插件发现失败、别的插件这一遍都装不上。插件包里有一个没有包清单的 `node_modules/@aalis/core` 文件夹时，加载前按「解析到另一份 @aalis/core」拒载，原先越过它、按宿主那一份放行。
- @aalis/plugin-user-relation：整理时别名核验判成上下位、改建的 `part-of` 边计进回执的层级边数（`entityHierarchyEdgesCreated`，回执里「新增 N 条 entity-entity[part-of] 边」），原先只计层级推断那一步建的，这种边建了回执却写 0。
- @aalis/plugin-user-relation：提取时模型给了已有实体的编号、名字却与那个实体的名字和别名都对不上，原先保留旧名、照收这次的别名与摘要，把另一个对象的信息写进了旧实体（如拿莫干山的编号写天目山，莫干山多了「天目山竹林步道」的别名）；现在那个实体不动，这一条按名字找或新建。名字等于它的某个别名的照常强化。
- @aalis/plugin-user-relation：提取时模型给了已有事件的编号、写的却是另一件事（多是后来的事），原先把那件事的标题、摘要、类别整个换掉（如「大刘和阿凯吵翻」被改成「大刘赔钱和好」，吵翻那件从图里没了）；现在标题要与那件事的标题或某个别名规整后相同才强化（`reinforceEvent` 对不上时交回 `undefined`、不改），对不上的按标题另建，新的连一条无方向的 `related` 边到那件事。提取提示写明事情有了后续另建一件，用 `follows` 或 `caused-by` 连到原来那件，沿用旧编号时标题照抄候选。
- @aalis/plugin-llm-deepseek、@aalis/plugin-usage-stats：配置说明里的示例模型名 `deepseek-chat`（DeepSeek 官方已停用）换成 `deepseek-flash`；DeepSeek 插件文档去掉「只收 user 消息里的图」（官方现在 user、system、tool 消息里的图都收）。只改文字。

### 改插件配置时由宿主补默认值、裁剪

- @aalis/core（破坏性）：删 `HostConfig.trimUnknownFields`。`applyPluginConfig` 先按宿主的配置政策规范化提交（补 `configSchema` 派生的默认值，宿主裁剪时删掉 schema 外字段，与加载插件时同步配置同一政策），再拆密钥、写文档、更新运行态；提交里顶层值为 `null` 的键是清空：有默认值的原地回到默认值，没有的删掉。结果 `applied` 加 `changed`（这个实例在文档里的那一段变没变）与 `trimmed`（裁掉的字段路径，分组里的写成 `组.键`）。原先它把提交原样写进文档，经它写进去的 schema 外字段要到下次启动或配置热重载才裁掉。
- @aalis/core：`applyPluginConfig` 照上一条实现，裁掉字段时记一条 warn「配置同步：<实例> 裁掉 schema 外字段 [...]」，与配置同步同一句；被拒时不记。
- @aalis/plugin-webui-server：保存插件配置与新建实例不再自己补默认值、裁剪，交给 `applyPluginConfig`，响应的 `ignored`、`removed` 按宿主带回的 `trimmed` 分，裁剪的 warn 由宿主记。「配置无改动」按宿主说的运行态与文档都没变判定：提交的密钥明文与已存的相同时也回「无改动」，原先回「已更新」。

### 请求基址的写法由配置校验统一判

- @aalis/schema-config：字段的 `format` 加 `'base-url'`：http 或 https 的完整地址，不带查询串或片段（末尾单独一个 `?` 或 `#` 也不行），也不带用户名或密码；判定忽略首尾空白，交给插件的值也去掉首尾空白。不符时的说明是「须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码」，保存配置时就报。
- @aalis/schema-config：声明了 `format` 的字段（三种写法都是），空串与只有空白在不是必填时也算没填：有 `default` 取 `default`，没有的省略这个键；原先交给插件 `''`。
- @aalis/plugin-asr-openai、@aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-llm-openai、@aalis/plugin-maimai、@aalis/plugin-okx-trading 的 `baseUrl`，@aalis/plugin-trigger-laya 的 `endpoint`，@aalis/plugin-webui-server 的 `marketplaceRegistry`：声明 `format: 'base-url'`，插件不再自己判。这几个字段原先都已是 `onInvalid: 'error'`，写错时照旧拒绝激活、不回落到默认地址；空串或只有空白算没填、用默认地址，前八个插件原先在这时拒绝激活（trigger-laya 与 webui-server 原先就用默认地址）；现在保存配置时就报，激活失败的原因换成配置校验的统一说明（如「配置项 baseUrl 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效」），各插件原先自己的说明删去。判得比原先严的：前八个插件原先不判协议，`ftp://` 这类地址读配置时不报、到发请求时才失败，现在拒绝激活；trigger-laya 原先不判用户名与密码，带凭据的地址现在拒绝激活；webui-server 原先只判能不能解析，现在不是 http 或 https、带查询串或片段、带用户名或密码的都拒绝激活。

### 技能清单列进提示词，`/skills` 列出能用的技能

- @aalis/api-tools：`RegisteredTool` 加 `direct`（总是直接给模型：工具多、只把一部分直接给模型的一层也带着完整定义直接给它，分组没开的照旧不给），`ToolSummary` 带着它。
- @aalis/plugin-tools：`getSummaries` 的结果带 `direct`。
- @aalis/plugin-tool-search：登记时声明了 `direct` 的工具与 `alwaysDirectTools` 里的一样直出。
- @aalis/plugin-skills：提示词里的技能贡献（`discoveryEnabled`）从一行叫模型先 `list_skills` 再 `load_skill` 的路标改成技能清单：这个会话能用的技能每个一行「名称：描述」，描述照原样，不设预算。能用的技能是会话看得见 `load_skill`（工具服务在、会话启用的工具分组里有它）时它启用的技能，看不见时不列；原先只看启用的技能，没开技能分组的会话也叫模型去调它看不见的工具。组装时没有会话不再注入。已加载技能的正文也只注入能用的：加载之后在这个会话停用了它、或关了技能分组的不再注入，也不占已加载技能的总量上限，再启用时照常；原先一直注入到 `/clear`。`discoveryEnabled` 的标签改为「在提示词里列出技能」。`load_skill` 声明 `direct`，工具多时不被折进工具搜索。
- @aalis/plugin-skills：新增 `/skills` 指令（0 级、不确认，不带参数）：列出这个会话能用的技能（与清单同一份）的名称与描述，不加载。可选依赖 `commands`，依赖加 `@aalis/api-commands`。

### 已加载技能的总量上限，按模型窗口的比例限量

- @aalis/api-agent：提示词视图 `PromptContributionView` 加 `contextWindow`（这一次调用的模型的上下文窗口，token）。
- @aalis/api-tools：工具调用上下文 `ToolCallContext` 加 `contextWindow`（这次调用的主模型的上下文窗口，token），agent 工具循环填，不在模型回合里的调用方没有。
- @aalis/plugin-agent：组装提示词贡献（真实回合与 `token:request` 的快照）与构造工具调用上下文时填 `contextWindow`，取这一轮的模型的 `contextLength`。
- @aalis/plugin-agent（破坏性）：配置项 `memoryTokenBudget` 改成比例：注入的系统消息合计的额度是这次所用模型窗口乘它，默认 `0.03`（128K 窗口下约 3900 token），可设 0 到 1；原先是固定的 token 数，默认 4096。写着原先那种 token 数（大于 1）的配置校验不过，按默认值处理并记一条告警。标签改为「长期记忆预留（占模型窗口的比例）」。
- @aalis/plugin-agent：单条工具结果的上限按估算的 token 算：结果的 `estimateTextTokens` 超过窗口乘 `toolResultMaxRatio` 时截到不超过它的最长前缀。原先按每 token 3.5 个字符换成字数截，中文每字约 1.5 token，一条中文结果最多能占到窗口的约 5 倍于设定的比例。截断那一行 info 日志写估算的 token 数与留下的字数。
- @aalis/plugin-skills：新增配置项 `loadedMaxRatio`（已加载技能的总量上限，占模型窗口的比例，默认 0.1，可设 0.01 到 0.5）：每个会话已加载的技能激活块合计（按 token 估）不超过这次调用的模型窗口乘它。`load_skill` 加上之后超了就从最久没用的起卸（加载与读它的附属文件都算用过），结果的 `unloaded` 与说明里写明卸了哪几个；单个技能就超了的不加载、回错误；注入时按那次调用的窗口只放最近用过、放得下的几个，经 `loadSkillForSession` 加载的也受这一道限。`/clear` 与删除会话（`memory:clear` 不带类型或类型含 `context`）清空这个会话已加载的技能，原先一直留到插件重启。依赖加 `@aalis/api-llm`。

### 技能不再按触发词自动加载

- @aalis/plugin-skills（破坏性）：删掉技能的触发词。用户消息里出现 SKILL.md frontmatter 的 `triggers` 里的词不再自动加载技能，技能只由模型调 `load_skill` 或插件调 `loadSkillForSession` 加载；frontmatter 里留着的 `triggers` 当作普通的额外键，改技能时照原样保留。删配置项 `triggersEnabled`；`skill_create`、`skill_update` 去掉参数 `triggers`，`SkillsService` 的 `createSkill`、`updateSkill` 去掉 `triggers`，`SkillDefinition` 去掉 `triggers`；`list_skills` 的结果去掉 `hasTriggers`；技能页的表格与详情去掉「自动触发」。

### 只去掉 `provides` 声明的包

- @aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-code-sandbox-os、@aalis/plugin-contributions、@aalis/plugin-cron-engine、@aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-events、@aalis/plugin-hooks、@aalis/plugin-i18n、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-llm-openai、@aalis/plugin-media、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-mongodb、@aalis/plugin-memory-sqlite、@aalis/plugin-reach、@aalis/plugin-session-settings、@aalis/plugin-storage-local、@aalis/plugin-todo-list、@aalis/plugin-tool-session、@aalis/plugin-vectorstore-flat、@aalis/plugin-vectorstore-lancedb、@aalis/plugin-websearch-serper：插件定义去掉 `provides`，其余只改注释或 README 里的说法，行为不变。

### 只改注释的包

- @aalis/api-agent、@aalis/api-commands、@aalis/api-host-restart、@aalis/api-llm、@aalis/api-package-manager、@aalis/api-process、create-aalis、create-aalis-plugin、@aalis/plugin-draw、@aalis/plugin-image-sender、@aalis/plugin-memory-history、@aalis/plugin-prompt-budget、@aalis/plugin-tool-browser、@aalis/plugin-tool-system：只改注释或 README 里的说法，行为与生成内容不变。

### 客户端发来的附件先存下来再交出

会话协议的客户端（WebUI）发来的附件原先以内联的 data URL 交给下游，只有图片由媒体识别落盘，语音、视频与文件在存档的附件清单里没有地址，刷新之后只剩名字。现在与 onebot 收到的附件同一条规则：不分种类先存下来，消息里带存储地址，按地址显示与识别。文件存在 `data` 根里，条目里照旧不签发下载句柄，刷新之后与 onebot 收到的文件一样只有名字。

- @aalis/plugin-session-server（破坏性）：`turn/send` 的附件先存进会话媒体目录里本插件的子目录 `data:/<种类目录>/<会话目录>/session-server/`（文件名是内容哈希），入站消息里附件的 `data` 是这个存储地址，`mimeType` 是按内容判定的类型；存不下来时 `data` 照旧是内联的 data URL（类型头换成判定的类型），记一条告警。同一会话的各条按发来的先后交出，后发的等前面的都交出了才交，不同会话互不等待。开始关之后还没交出的不再交出，请求回错误。交出的那一拍再核会话与网关：存附件期间会话删了的不交出、回 `not-found`，这次存下的附件删掉；网关停了的不交出、回 `unsupported`，附件留给这个会话之后的清理。登记 `image`、`audio`、`video`、`file` 四种清理类型，`/clear` 与删会话按所选类型清掉存下的附件；清消息历史时还在路上的消息（清理期间发来的、还在网关或等在 agent 入口的，清完照常处理）的附件不删，清理开始时已在 agent 通道里、被这次清理放掉的照常删，删会话时删除之前那一代还在路上的也删。哪些还在路上记在一份按宿主共用的登记里，本插件重载不换：交给网关之后、交接完之前重载的，新的一次激活清理时照样不删。`contributions` 加进可选依赖，新声明必需服务 `services`（取宿主身份）。
- @aalis/plugin-gateway、@aalis/schema-message：一条入站处理到此为止（被相位挡下、放掉、交给 agent 的那一轮结束）时还没标交接完的，网关补标 `handedOver`；存了附件的写入方据它判附件还在不在路上。
- @aalis/api-media（破坏性）：加 `writeSessionMedia`（按命名约定存一份会话媒体，交回存储地址；可带文件名前缀）与 `inboundMedia`（写入方收到的消息的附件：存下起到这条消息交接完为止清理不删，清理开始之后才存下的同样不删；收到时取会话的代号，`handOver` 交出之前再取，变了的不交出、存下的附件删掉；不交了的 `dropped` 留给之后的清理；删会话时 `forget`，放掉删除之前那一代还在路上的，删除开始之后收到的照旧在路上）；`clearSessionMedia` 加可选的 `keep`（删每一份之前现问，认的不删），只删列出来的文件，删完收掉列出来是空的子目录，会话目录空了一并收掉：原先列出来的都该删时整个子目录删掉，列完之后才写下的文件跟着目录一起没了。经 `writeSessionMedia` 与 `inboundMedia` 的写入和收目录按会话目录互斥：收的期间要写进来的等它收完再写，有在写的那一次不收。
- @aalis/plugin-draw：动图的检查帧与动图一样经 `writeSessionMedia` 存（与收会话目录互斥），文件名按内容（`draw-<内容哈希>.png`），原先跟在动图的名字后面、直接写进存储。
- @aalis/api-gateway：加 `inOrder`（同一个键的各件按调用的先后交付，准备同时做；原先在 plugin-adapter-onebot 里），收到入站的一方据此让同一个会话里收到的按先后交给网关。
- @aalis/plugin-adapter-onebot：收到的消息的附件经 `inboundMedia` 存（连同这条消息的合并转发与引用里识别时落盘的媒体），清消息历史时还在路上的（还在触发判定里、等在 agent 入口的）不删，原先一并删掉、清完照常处理时读不到；几个实例共用一份登记，按宿主身份记，新声明必需服务 `services`。删会话时删除之前那一代还在路上的照常删，删除开始之后收到的不删；收到之后、交出之前会话删过的（取被引用的消息、群信息等期间）不交出，原先照常交出，网关当成删除之后的新一代派发，附件却已删掉。新声明可选依赖 `session-manager`（取会话的代号）。

### 会话附件：一个会话一个目录，界面上能下载

会话里收发与产生的附件原先按种类与写入方分在 `data:/<种类目录>/<会话目录>/<写入方>/` 下，文件名只有内容哈希，各写入方各自清理；`data` 根不签发下载句柄，界面上只看得到名字。现在存储加一个根 `attachments`，每个会话一个目录 `attachments:/<会话目录>/`，写入方都经会话附件服务（api-media 的 `sessionAttachments`，由 @aalis/plugin-session-manager 提供）写：文件名是「原文件名.内容哈希.扩展名」（内容哈希是 SHA-256 的前 16 位），旁边一份同名加 `.json` 的元信息（原文件名、大小、种类、格式、从哪来、谁发的、收到的时间），目录里另有一份说明 `README.txt`（哪个会话、平台、场所）。清理、保留期与说明都归这个服务。本节取代上一节与此前各节里的会话媒体目录、`writeSessionMedia`、`inboundMedia`、`clearSessionMedia` 与媒体判据的名字。旧地址（`data:/<种类目录>/…`）不再算会话附件：取文件、发附件、看图都不认，界面不签发。

- @aalis/api-storage：存储根表加 `attachments`（会话附件），这个根里的文件能签发界面下载句柄（`canIssueFileHandle`）。
- @aalis/plugin-storage-local：`attachments` 根定在数据目录下的 `attachments/`。
- @aalis/api-media（破坏性）：删 `MEDIA_KIND_DIRS`、`sessionMediaUri`、`MediaPlace`、`writeSessionMedia`、`inboundMedia`（连同 `InboundMedia`）与 `clearSessionMedia`。加会话附件的契约：服务描述符 `sessionAttachments`（`write` 写一份交回地址，同一会话里名字与内容都相同的是同一份；`receive` 收一条消息的附件，交回的 `AttachmentReceipt` 有 `store`、`handOver`、`dropped`，与原先 `inboundMedia` 的在路上与按会话代号放掉同一套规则；`list`、`get`、`remove`）、`SessionAttachmentMeta` 等类型，与 `ATTACHMENTS_ROOT`、`sessionAttachmentsUri`、`isAttachmentName`、`contentHashOf`。媒体判据改名附件判据，只认 `attachments` 根里会话目录下的：`mediaRef`、`historyMediaRefs`、`mediaInScope`、`mediaScopeOf`、`MediaScopeCall`、`MediaScopeDeps` 改名 `attachmentRef`、`historyAttachmentRefs`、`attachmentInScope`、`attachmentScopeOf`、`AttachmentScopeCall`、`AttachmentScopeDeps`。加 `attachmentForOwner`：同步判 owner 在一个会话里能不能取一份附件（本会话树的，与会话管理判得出来历的别的会话的，不看在不在范围内），不读历史，给签发下载句柄用。
- @aalis/plugin-session-manager：提供 `session-attachments`。新可选依赖 `storage`（不在时写附件抛错，清理、保留期与说明什么都不做）、`contributions` 与 `commands`。登记 `image`、`audio`、`video`、`file` 四种清理类型，`/clear` 与删会话按元信息里记的种类清，还在路上的不删。同一个会话目录上的写、删、清与写说明一个接一个做。说明在目录建出、会话建档、会话或场所改名时改写。新配置 `attachments.retentionDays` 与 `attachments.maxTotalMB`（缺省都是 0，全部留着）、`attachments.intervalHours`（小时，缺省 1，1 到 168：定时器的毫秒数超过 2^31−1 时会被当成 1 毫秒）：激活时清一次，之后每隔这么多小时一次，收到超过天数的删掉，总量超过上限时从最早收到的删起，还在路上的与没有合规元信息的不删。新指令 `/attachments clean <起始日期> <结束日期>`（父指令 `/attachments`，指令服务不在时没有，上线时补上）：日期写 `YYYY-MM-DD`，按本机时区、两头那天都算，清全部会话里收到时间在这一段的附件，与保留期同一口径；只有 owner，要确认（同 `/clear all`）；参数缺、写法不对或起始晚于结束时不清，回执写正确写法，清完回执写清了多少份、合计多大。
- @aalis/plugin-adapter-onebot（破坏性）：收发的附件存成会话附件（元信息记 `onebot` 与发来的账号，收到的带原文件名）；发的已是本会话的会话附件时直接用它发、不再存一份，语音只有元信息记着 WAV 的才这样，新声明必需服务 `session-attachments`，去掉 `services`；不再登记清理类型、不再自己清附件。
- @aalis/plugin-session-server（破坏性）：客户端发来的附件存成会话附件（带客户端给的文件名），新声明必需服务 `session-attachments`，去掉 `services` 与可选依赖 `contributions`；不再登记清理类型、不再自己清附件。签发文件句柄时会话附件另按会话判：本会话树的签发，别的会话的判得出来历才签发（读者是 owner），不读历史。
- @aalis/plugin-media：内联交来的图存成会话附件（元信息记这条消息的平台与发来的人），新可选依赖 `session-attachments`，不在时这些图存不下。`/clear` 不再清它上传的图（归会话附件），只清描述缓存。无上下文的描述取会话附件文件名里的内容哈希做键（`contentHashOf`），别名按落盘地址的扩展名归 image 或 video。
- @aalis/plugin-draw：图片与动图（连同检查帧）存成调用所在会话的附件，文件名是 `draw.<内容哈希>.png` 等（检查帧 `draw-frame.…`），新可选依赖 `session-attachments`，去掉可选依赖 `hooks` 与 `contributions`；不再登记清理类型。
- @aalis/plugin-image-sender：`send_attachment` 的 `path` 拷成调用所在会话的附件、回复里本机路径的标记拷成目标会话的附件（都带原文件名），新可选依赖 `session-attachments`，不在时本机文件发不出；去掉可选依赖 `contributions`，不再登记清理类型、不再自己清拷贝。
- @aalis/plugin-tool-browser（破坏性）：截图存成调用所在会话的附件，原先在 `tmp:/browser/<会话目录>/` 下。可选依赖 `storage` 换成 `session-attachments`，不在时截图只随结果交给接得住图的调用方。
- @aalis/plugin-file-reader（破坏性）：收到的文件是会话附件，不再另存一份到插件数据里：data URL、网址与别的根里的存储地址来的经会话附件服务存（带原文件名，元信息记这条消息的平台与发来的人），附件的 `data` 换成附件地址，不再另写 `ref`；已经是会话附件的不另存。删掉自己的文件 ID（`aalis-file://` 引用）、内存索引、提取结果的缓存、删会话时的清理与配置 `retentionDays`、`lruMaxTotalMB`：保留期归会话附件服务。三个工具的参数 `fileId` 换成 `ref`（附件地址），附件描述与文件清单里的 `(ID: …)` 换成附件地址；`read_uploaded_file` 过附件判据，别的会话的交读别的会话的判定（声明 `touches: ['session:read']`，普通门槛 `owner`、范围内 0 级），`list_uploaded_files` 与会话面板列这个会话的会话附件里种类是文件的，`delete_uploaded_file` 与面板的删除只删这个会话自己的。新声明必需服务 `session-attachments`，去掉 `events`，新可选依赖 `memory`。
- @aalis/plugin-webui-server：页面单元格的下载句柄照旧只按根判，`attachments` 根里的签发。
- @aalis/api-reach、@aalis/plugin-reach（破坏性）：`ReachPaths` 加 `attachments`，宿主控制面与拒读清单里各单列一条：会话附件的目录链接到数据目录外时，那里同样写要问、读要问，不能当附加目录。触及向存储要它的位置。

### 群里的话一到就记进聊天记录

入站消息原先要等进了一轮、被触发判定或流控吞掉、被放掉时才记进聊天记录：判定要等识别的一张图记在后到的话后面，排着的话不在历史里，聊天记录与群里看到的先后不同。现在群里（有聊天窗口的会话）不带来源的话过了指令相位就记，聊天记录按到的先后排；之后它在哪一步落定都只把那一条补成最终的样子。本机会话（WebUI、终端）的话与带来源的注入照旧在进了一轮或被放掉时记。

- @aalis/api-agent（破坏性）：`AgentService` 加必需方法 `arrive(message)`：网关过了指令相位、判定要不要回之前交来，等它返回再往下走。群里不带来源的话在这里经存档的 `recordArrival` 记下；会话被按住（清消息历史、删会话）期间到的等放开再记，放开时换了一代的不记；`clearing` 在清之前等这里正在写的写完。自己实现 agent 的要补上。
- @aalis/schema-message（破坏性）：`IncomingMessage` 加进程内的 `recordedAt`（不落库、不进模型）：一到就记下的那一条的时间戳，存档的 `recordArrival` 写上，读聊天记录当上下文的一方按它截到这一条之前。加 `recordedStamps(inputs)`：几条输入记在会话历史里的时间戳（归档交回的那一条的与 `recordedAt`），交给模型时去重、连对话回滚、检索片段去重共用这一份。存档元数据的键加 `Arrived`（群里一到就记下、还没判完的入站：补成最终的样子时不再带）。`TurnRecord` 加必需的 `from`：这一轮的截断点，第一条输入的位置。`IncomingMessage` 加进程内的 `handedOver`（不落库、不进模型）：这条输入交进 agent 通道的时刻，agent 写。加 `placeOf`（一条输入的位置：`recordedAt`，没有时 `handedOver`）、`afterCut`（会话历史里这一条在截断点之后、可能还没交给她：还带着 `Arrived`、时间戳不早于截断点）与 `settledBefore`（最后一条回合记录的截断点，没有时为负无穷），读历史当上文、压缩与扩窗的一方共用。`IncomingMessage.arrival`（到达序号）只用于日志关联。
- @aalis/plugin-gateway：过了指令相位、会话代号没变时调 agent 的 `arrive`，再进触发相位。被指令相位吞掉的不记。同一个会话交给 agent 的先后照过了指令相位的先后：`arrive` 等前一条记进聊天记录（没记的，如本机会话的话与带来源的注入，等它交给 agent），派发相位等排在它前面的都判完（被相位挡下、处理出错、按代号放掉，或调了 agent 的 `handleMessage`）；别的会话不等，指令相位不排（等意图确认不挡后到的）。原先各条各自判、各自交，带图的一句在判定里等识别时后到的话先交给她，她收到的先后与群里相反；现在后到的等它判完，判定要回时它先交给她、后到的排在它后面，判定不回时后到的随即交出。代价是用模型判定时，后到的话要等带附件的一句识别落定、判完才交给她（一条消息的识别至多 plugin-media 的 `recognitionTimeoutMs`），网页显示不受影响。队按宿主记，网关重载时在途的与新到的排在同一条队里；新声明必需服务 `services`。
- @aalis/api-message-archive（破坏性）：加必需方法 `recordArrival(message)`：记调用时这条消息的样子，不等附件识别、不带回合，元数据带 `Arrived`，把时间戳写在消息的 `recordedAt` 上，这时不发 `inbound:message:archived`；记忆后端没有 `replaceMessageAt` 时补不了，不记、不写 `recordedAt`。带附件的在记下之后（不记的照样）交给媒体服务的 `processMessage` 开始识别、不等它：群里的图一到就开始识别，不管判定由哪个触发插件做，原先按规则判定时判成不回的图在归档时才开始识别、要回的在交给她之后才开始。调它的一方要把存档声明成必需。`archiveIncoming` 的语义变了：带 `recordedAt` 的（同一个对象或中间件换成的拷贝）不再另记，按时间戳把那一条补成现在的样子（正文与元数据，不再带 `Arrived`、不记回合，时间戳不变）；那一条已被删掉（清了消息历史、删了会话）时在它到的位置另记一条（时间戳就是那一条的），也不带 `Arrived`、不记回合；交回的是补完的那一条。`archiveIncoming` 不等附件识别：记下调用时的样子就兑现，识别还没落定的，落定之后按同一个时间戳补上描述（存档停用时等这一笔做完；那一条在这之前已被删掉的不补），记忆后端没有 `replaceMessageAt` 时等识别落定再记；原先先等识别做完再记、再兑现，被判定或流控吞掉的带图的话，吞掉它的钩子等到识别做完才返回。同一条消息只交给 `archiveIncoming` 一次（被相位吞掉的由吞掉它的一方交，交给 agent 的由 agent 交），`inbound:message:archived` 在它记成最终的样子（附件识别落定之后）时发一次：向量记忆的收录、用户档案与关系图的计数、判定的运行期自检各只见到一次，见到的是最终的样子；一到就记下、之后没交给 `archiveIncoming` 的（相位里出错、挡下而没归档、agent 不在、按代号放掉、被逐条处理丢掉、所在的一轮被拦下）不发，聊天记录里留着到的时候那一条。删了会话时钟不归零：之后的一代接着往后排，删除之前一到就记下的话之后补的时候改不到新一代的哪一条。
- @aalis/plugin-message-archive：实现上一条。记下时附件描述还没写好的图（识别还没落定，或媒体服务不在）在归档正文里先写成它的引用 `[图片 | ref:<地址>]`（地址同附件清单的取法；地址不明的、正文里已有它的引用的不写），识别落定之后补成带描述的样子：原先不写，正文里不带图片引用的会话（如网页会话）上文里看不出那里有张图。删会话（`session:deleted`）时忘掉这个会话读过的下限，时钟不归零。她发出的网址图片与视频补描述改成按时间戳经记忆的 `replaceMessageAt` 换那一条（原先按正文替换这个会话里最近一条含它的），记忆后端没有它时不补。
- @aalis/api-memory：加可选方法 `replaceMessageAt(sessionId, timestamp, content, metadata)`：把这个时间戳的消息（含归档，归档与否不变）的正文与元数据换成给的，返回改到的条数。缺了它，存档不补已记下的那一条：群里的话留着到的时候的样子，发出的网址图片与视频不补描述。加 `readRecent(memory, sessionId, n)`：最近 `n` 条，读含归档的历史，另交回有没有更早的了（读回的条数按读法的口径数）。加 `recentBefore(memory, sessionId, { before, limit, keep })`：时间戳早于 `before` 的最近 `limit` 条 `keep` 认的消息，经 `readRecent` 读，截完、筛完不够时读的条数加倍再读。
- @aalis/plugin-memory-inmemory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb：实现 `replaceMessageAt`。plugin-memory-inmemory 改成按时间排（同毫秒按写入序），写入按时间戳插到位置上，原先按写入序排，时间戳更早、写得更晚的排在后面。
- @aalis/plugin-memory-summary：压缩的切分点停在快照里最后一条回合记录的截断点之后第一条一到就记下、还没补成最终样子的话之前（schema-message 的 `settledBefore`、`afterCut`），手动与回合结束时的自动压缩都是：原先排着的群里的话会压进摘要，下一轮又作为输入交给模型。只看存下来的记录，存档在不在、重载过都一样；截断点之后还在判定、排着或补的那一笔没写成的话与它之后的，要等之后一轮的回合记录写下、截断点越过它才压得过去。
- 行为变化：@aalis/plugin-agent 的群里的输入不再带回合 id 与进入方式（存档的 `TurnId`、`TurnEntry`），时间标注是到的时刻，排着的也已在聊天记录里；被中间件丢掉、所在的一轮被拦下的，到的时候记下的那一条留着。交给模型时，这一轮的输入按时间戳从读出的历史里认出、不重复（补成最终的样子时写失败的按到的时候记下的时间戳认），正文取存档交回的补完的那一条；上文截到这一轮第一条输入之前：之后一到就记下、还没补成最终样子的各条（排着等下一轮的、还在触发判定里的、插进这一轮的）不进上文，模型不会在这一轮先看到下一轮的输入；这一轮第一条输入之后到、读上文时已判完不回、经存档记成最终样子的话照常进上文，按到的先后排在这一轮的输入之前，读完上文之后才判完的这一轮看不到、下一轮在上文里，补的那一笔没写成的（存档不在、写失败、挡下它的一方没归档）等截断点越过它的一轮；插进来的输入只出现在追加在末尾的那一份，读历史时已记下的不重复计进用量的历史条数。清消息历史按住期间到的话等清完再记，清之前正在写的等写完再清。
- 行为变化：@aalis/plugin-agent 的「新消息进来的方式」设成结束后追加或打断时，按 `arrive` 记下的先后认一条输入是不是这一轮开出之后才到的，不再按网关的到达序号比：网关按到的先后交给 agent 之后，先到的不会晚交进通道，在网关里排在前一条后面、这一轮开出之前就到了的话照处理时追加插进这一轮（先发图再说一句、图判为开口先开了这一轮时，那一句不停下它）；网关重载后到达序号从头计也不再影响这条判断。
- @aalis/api-checkpoint（破坏性）、@aalis/plugin-checkpoint：`RollbackWithChatResult` 加 `removedMessages`：这次删掉的各条（删之前的样子，按时间先后）。连对话回滚另按这一轮收下的各条输入的时间戳删（`agent:turn:before` 的 `inputs` 上各条 `archived` 的与一到就记下的 `recordedAt`，见上面 schema-message 的 `recordedStamps`），不看时间窗：群里的输入没有回合 id，记下的时刻也可能早于这一轮开始。带这一轮回合 id 的各条从这一轮开始时的墙钟读到末尾，不再截到结束时的墙钟：存档按会话错开时间戳，这个会话存着的最后一条晚于此刻时（重启之前墙钟偏快、重启之后被校回），这一轮写下的各条都排在它后面、晚于结束时的墙钟。经存档写下的时间戳各不相同，按时间戳删不再连带同一毫秒落库的别的消息。删之前按时间戳逐条读出要删的各条：按整段时间一次读会被记忆后端的条数上限（sqlite 与 mongodb 的 `rangeQueryLimit`）截掉靠后的。提交时没取到这一轮的消息的（抓取被拒、记忆后端没有按时间段取消息的方法、提供者撤回了登记），连对话回滚报 `chatDeleted: false` 并写明原因，原先报删成、一条没删；这一轮本来就没有消息的照旧报删成。
- @aalis/plugin-trigger-laya（破坏性）：去掉 `mediaWaitMs`。带附件的一句等它的识别落定（识别完或失败）、看了内容再判，命中一到就开始的那一次；原先最多等 8 秒，到时按只有图片引用判，识别在后台接着跑。一条消息的识别（图、语音、视频）由 plugin-media 的 `recognitionTimeoutMs` 限时。
- @aalis/api-trigger、@aalis/plugin-trigger-laya、@aalis/plugin-trigger-policy：判定日志带上这句的图当时有没有描述（` | 图=<有描述|只有引用|没有描述>`，不带图的没有这一段），两个触发插件同一个写法，取自 api-trigger 新加的 `imageNote(message)` 与 `imagesPointerOnly(message)`。
- @aalis/plugin-trigger-laya：判定窗口是这一条之前最近 `historyRows` 行（api-memory 的 `recentBefore`，按消息的 `recordedAt` 截），它本身与之后到的话不进窗口；截掉的、滤掉的多时加倍再读，窗口不再变短。
- @aalis/plugin-media：识图的最近前文是这一条之前双方说的最近 `contextHistory.maxMessages` 条（api-memory 的 `recentBefore`，含已压缩归档的；按消息的 `recordedAt` 截）：原先读最近几条活跃历史再滤，一到就记下的这一条与识别期间之后到的话会混进前文，滤掉的占了条数。
- @aalis/plugin-media、@aalis/api-media：挂在输入阶段的中间件只在带语音、视频，或看图方式设成转文字（`vision.delivery` 为 `describe`）时等识别落定，别的图不在这里等；原先每条带附件的输入都等识别做完才进一轮，主模型能看图、原图直通时也等。`media:processed` 改由 `processMessage` 处理完时发（每条消息一次，同一个对象与它的展开拷贝算一条；判定不回、没交给 agent 的也发），原先由输入阶段的中间件发，只有交给 agent 的才有。
- @aalis/plugin-agent：这一轮的主模型能看图时，输入带的图不等描述：原图照常交给主模型，正文里还没有描述的就不带，描述落定后由存档补进聊天记录；不能看图时先等开轮这一批输入带的图识别落定，描述写进正文再归档、交给它；这一轮跑着时插进来的输入只取不带图、或图的识别已落定的前缀，没落定的留到之后的模型调用，这一轮收尾时开下一轮，不挡正在跑的一轮（与原先一样：原先它在输入阶段等完识别才被取走）。为此归档输入之前先读这一轮的设置、解析主模型。等描述期间这一轮被停下时不再等：`/stop` 照常归档、按停下收尾，描述落定后由存档补进聊天记录；清消息历史、删会话作废这一轮，还没开始归档的输入不再归档。
- @aalis/api-media、@aalis/plugin-media、@aalis/plugin-agent：识别附件那一步（`session:step`）由等它的一轮报、记在这一轮里：`processMessage` 加可选的第二个参数（`ProcessMessageOptions` 的 `turn`：这一轮的回合 id 与主模型能不能看图），agent 在开轮、插入与等描述时带上；这一轮要等的识别（语音、视频，交给主模型的是描述的图）还在等识别模型时报开始、处理完报结束，一次识别在每个等它的回合里各报一次，这之前已落定的、这一轮不等的，与一到就开始、判定、归档时等它的不报。原先这条消息第一次真的要等识别模型时报，报在第一次调它的地方：触发判定先调的不在任何一轮里，判定不回的也报。`processMessage` 对同一个消息对象与它的展开拷贝（`{ ...msg }`）只处理一次，结果写回传进来的那个对象：`agent:input:before` 的中间件换成展开拷贝的不再另识别一遍；结构化克隆、JSON 拷贝算另一条消息。
- @aalis/plugin-media：加 `recognitionTimeoutMs`（默认 60000）：一条消息的附件识别（`processMessage` 那一次）从开始处理算一共至多这么久，图、语音、视频要等模型的共用一个；到时还在识别的停下（交给模型的请求随之中止，不理会中止信号的处理器也不再等它），还没轮到的不再开始，都按识别失败处理（描述写「获取或识别失败，内容未知」，报告写识别超时，各记一条告警），不在后台接着识别；描述缓存命中、只留引用的照旧。原先识别没有时限，只受下载、抽帧与模型服务自己的请求超时管。`analyze_image` 不受它管。
- @aalis/plugin-media、@aalis/api-media、@aalis/plugin-agent、@aalis/plugin-message-archive、@aalis/plugin-trigger-laya：一次附件识别出错（`processMessage` 拒绝）只记一条告警，由 plugin-media 记：`附件识别出错 #到达序号（session=<会话>）: <错误>`。原先等它的各自记一条：输入阶段的中间件「输入阶段的媒体中间件失败」、agent「附件识别失败，按这时的样子交给模型」、存档「[message-archive] 附件识别失败，按这时的样子记」、laya「[laya] 附件识别失败」。
- @aalis/api-session-protocol：条目推送（`item/started`、`item/completed`）加可选的 `insertBefore`：第一次放入这个条目时排在那个 `itemId` 的条目之前，客户端没有那一条时接在最后，已有的同一 `itemId` 原地更新；加可选的 `replace`：只换掉客户端已有的同一 `itemId`，没有就不放。`turn/rewind` 的结果加可选的 `prompt`：删掉的输入里 owner 发的提问的文字，空行连起来。
- @aalis/plugin-session-server：存档消息的条目 id 只取时间戳（成组的照旧加序号；存储里同一时间戳有几条的按存储里的先后加序号，不经存档直接写进记忆的会有），原先带正文摘要，补写之后翻页游标失效、同一条可能按两个 id 出现。落了库的消息被改写（`memory:messages-rewritten`）、入站记成最终的样子（`inbound:message:archived`：一到就记下的那一条补完，附件识别落定之后补上描述与落盘的地址）时按同一个 id 重推、标 `replace`；写下的一条早于已推出的（一到就记下的那一条随清消息历史删掉之后，在它到的位置另记的）时，订着的连接收到 `session/resync`、重新取快照。连对话回滚的结果带回删掉的输入里 owner 发的话（`prompt`），检查点交出的删掉的各条不上线。
- @aalis/plugin-session-server：时间线的先后只按存档的时钟定。写进聊天记录的条目按存档的 `message-archive:written` 推出，经存档写下的每一条都推（原先只推入站与她发出的附件，平台通知、压缩分隔线这类刷新后才看得到）；她这一步的输出推出时还没写进聊天记录，排在最下面：这期间新出现的别的条目推送时带 `insertBefore` 排在这一步之前；存档写下她这一轮的产出（这一步的工具调用组、回复或回合记录）时这一步以那一条的时间戳落定，原先按 agent 的事件推定落库、取的是此刻，存储写得慢时实时与刷新之后的先后对不上；没有流式正文的回复（只报不答的宿主通知那一轮）在写下时出现，原先在发出时。回合条目排在这一轮的回合记录处，与历史从回合记录还原的位置相同：写下回合记录之前它在这一轮的最下面，她的输出与这期间新出现的别的条目推送时带 `insertBefore` 排在它之前，写下时落定；原先它排在这一轮开始时写下的最后一条之后，群里没开口就收尾的一轮，「已停止」「没有回复」在实时里排在这期间别人说的话之前、刷新之后排在它们之后，本机会话里回合条目实时在输入之前、刷新之后在这一轮最后。快照里各条按记下的时间戳并进历史，回合条目按写下回合记录的位置，在做的步骤按出现时已写下的位置；实时、这一轮在跑时取的快照与收尾之后的历史三处同序。原先快照里的在途条目不早于历史里带回合 id 的最后一条，上一轮的回复送达得慢、下一轮先收尾时，快照把上一轮的回复排到了下一轮之后。
- @aalis/plugin-webui-client、@aalis/plugin-cli：新条目按 `insertBefore` 放（终端的聊天区原先只往后追加），标 `replace` 的只换已有的。WebUI 连对话回滚之后放回输入框的是结果带回的 `prompt`：原先按回合 id 从时间线上找，群里不带回合 id 的输入放不回。
- 行为变化（改动前就有的不一致一并改）：WebUI 时间线上会话里的一步（识别附件、压缩等）只在做的时候显示，做完就拿掉，原先换成结果那一句留着，刷新之后又没有；压缩时实时原先有压完的那一步与分隔线两行「对话已压缩」，刷新之后只有分隔线，现在三处都只有分隔线一行。
- 行为变化：WebUI 时间线上群里的提问不带回合 id，按到的先后平铺，不并进回合；排着的话已出现在时间线上，同时列在输入框上方，进了一轮、补成最终的样子之后从列表移走。
- 行为变化（改动前就有的先后问题一并改）：不是她回复的外发（群里指令的回复、宿主通知、她这一轮里的出错提示、插件发的附件）送达、记进存档时才出现在时间线上，排在记下的位置。原先派发时就推出、送达之后才记进存档，派发与送达之间别人说的话实时在它下面、刷新之后在它上面；平台没收下的现在不出现，原先只在实时里有、刷新之后就没了。
- @aalis/plugin-memory-vector：检索片段不收这一次请求里已有的消息，按会话与记下的时间戳认（上文各条、这一轮输入归档的与一到就记下的），不按正文：原先按正文比，这一轮的输入带时间标注，判定期间已被收录的那一句会在检索片段里再出现一次；别的消息里说过同一句话的照样收。扩窗读的是会话历史，当前会话里截断点之后一到就记下、还没补成最终样子的各条在里面，被动注入（截断点是这一轮第一条输入的位置）与 `memory_recall`（工具没有这一轮的输入，取最后一条回合记录的截断点）都不把它们作为命中点前后的邻居带出：排着等下一轮的话不会经召回在这一轮先被模型看到，之后的轮次照常带出。它们记成最终的样子时才收录，每句只收录一次、收的是最终的样子，不会是命中。

### 输入下面不再写它怎么进的这一轮

WebUI 时间线里提问与通知下面的那一行（「开了这一轮 · 被点名」「开了这一轮 · 插话」「并入这一轮」）去掉了，只为它给的 `addressed` 一并去掉。输入进了哪一轮、是开轮的还是插进来的照旧记、照旧给（群里的输入见「群里的话一到就记进聊天记录」一节）；存档照旧记触发类型（审计用）。

- @aalis/api-session-protocol（破坏性）：提问与通知不再带 `addressed`（随这一批的协议号 `0.4.0`，见「一轮只认一个授权身份」一节）。
- @aalis/plugin-session-server：提问与通知不再带 `addressed`，不再为它判房间是不是多方。
- @aalis/plugin-webui-client：提问、通知与后台任务的结束通知下面不再写那一行。

### 几个插件的依赖改成必需

依赖的服务不在的那段时间（多半是它在重启），这几个插件原先照样跑，给出的却是错的结果。改成必需以后，那段时间插件跟着停下，服务回来再起。只有服务不在时会出安全或隐私问题、数据写错或丢了却报成功、状态一直卡住的才改；只是少一块功能的保持可选。往网关交消息、网关保持可选的几处，网关不在时如实报失败，不再报成功。

- @aalis/plugin-file-reader（破坏性）：session-manager 改成必需。原先它不在时判不出受众，群里、多人房间与对端不是 owner 的私聊里别人上传的文件整份内联。
- @aalis/plugin-image-sender（破坏性）：session-manager 改成必需。原先它不在时认不出别的会话，目录名与本会话相同的别的会话的媒体直接放行。
- @aalis/plugin-media（破坏性）：session-manager 改成必需。原先它不在时看图工具 `analyze_image` 同样认不出别的会话，目录名与本会话相同的别的会话的图直接放行。
- @aalis/plugin-skills（破坏性）：session-settings 改成必需。原先它不在时只取插件配置里的值，会话里收窄掉的技能照样能用。
- @aalis/plugin-todo-list（破坏性）：memory 改成必需。原先没有 memory 时清单只存在本次激活的内存里，照样回成功，重载之后就没了；这份内存存储去掉。
- @aalis/plugin-agent（破坏性）：session-manager 改成必需。原先两者都不排关闭的先后，停机时被打断的那一轮记不下结局，记成「没开口」，子任务重启后报「已完成」；现在 agent 先关完、停下的那一轮记成被停下，子任务报「已停止」。会话管理一重载，所有会话里在跑的回合都被停下。
- @aalis/plugin-agent（破坏性）：llm 改成必需。原先两者不排关闭的先后，停机或重启时模型插件可能先关，等模型输出的那一轮被掐断、记成出错，会话里多一句「[错误] …插件已停用或重载，这次请求中途停下」；现在 agent 先关完，那一轮记成被停下。一个模型都没有（模型插件都没启用或都激活失败）时 agent 停在等待，经网关发来的消息只得到网关的一句 Agent 服务不可用，不再回「未找到任何具备 chat 能力的模型」并点名激活失败的模型插件；不再声明 plugins 与 plugin-source。有模型但都不带对话能力时照旧回「未找到任何具备 chat 能力的模型」，说明改成「启用着的模型提供者都没有能对话的模型」。
- @aalis/plugin-tools（破坏性）：session-settings 改成必需。原先它不在时各会话取插件配置里的工具分组，比某个会话设的宽，破坏性工具就够得着了。会话设置（或它依赖的会话管理）一重载，工具与必需工具的插件（定时任务、MCP 客户端与服务端、办公等）都跟着停下再起。
- @aalis/plugin-memory-vector、@aalis/plugin-user-relation（破坏性）：session-settings 改成必需。原先它不在时按全局的范围检索与召回，某个会话设的只看本会话被绕过。
- @aalis/plugin-subtask：网关不在时 `create_subtask` 回错误、不建子会话（原先照常建，派发的消息没人收，子任务一直报进行中），`send_to_subtask` 照旧回错误。gateway 与 message-archive 仍是可选：在飞的回合与没落定的追问只记在这一次激活里，网关或存档单独重载时子任务跟着重启的话这些就丢了，会按旧一轮的回复提前完成；存档不在时只是子会话历史里补不上报告给父会话的那一组（合成的调用与结果），子任务照样完成。
- @aalis/plugin-session-manager：会话设置不在时跨会话取用一律拒（同一会话、同一棵会话树照常放行）。原先退回插件配置里的范围，某个会话收窄过的取用范围就放宽了；会话设置必需会话管理，反过来改成必需会成环，所以读不出就拒。
- @aalis/plugin-scheduler（破坏性）：新声明 gateway 与 agent 为必需。原先网关不在时到点的消息没人收、直接丢掉；agent 不在时（如重启时她还没起来）网关只回一句 Agent 服务不可用；两种情形任务都照样记成执行过（一次性任务也记成执行过，动态的随之删掉）。
- @aalis/plugin-cli、@aalis/plugin-adapter-onebot（破坏性）：新声明 gateway 为必需，没有网关的部署里两者不再起来。交出的消息只有网关收，原先网关不在时终端里敲的那行显示成发出、QQ 群里的话没人收，聊天记录里也没有；现在那段时间终端界面与适配器跟着停下（交还终端、断开连接），网关回来再起。
- @aalis/plugin-session-server、@aalis/plugin-tools（新声明 gateway 为可选）、@aalis/plugin-workflow：网关不在时如实失败。原先网关不在时这几处照样把消息发进 `inbound:message`，没人收，却当成发出了；现在会话协议的 `turn/send`、`turn/continue` 回 `unsupported`、不发（WebUI 按发送失败显示），编排的 `send-message` 节点失败，后台任务的结束通知不发、日志写明没送到（原先写「已注入」）。
- @aalis/plugin-workflow：新声明 agent 为可选，`send-message` 节点在 agent 不在时同样失败、不发。原先 agent 不在时网关只回一句 Agent 服务不可用，节点照样报发出。

### 终端界面、QQ 适配器、定时任务、编排与 WebUI 激活就开工，不等别的插件

原先这几个插件等到没有插件在启动才开工：一个插件启动一直不结束时，它们就一直不开工。改成激活就开工；用到的服务或网关后面的处理链（触发判定、流控等）里还没起来的，那一项不起作用，真需要某个服务的声明成必需。

- @aalis/plugin-cli：不再等到没有插件在启动才接管终端，自己起来就接管：一个插件启动一直不结束时，终端照样能输入。代价：之后才起来的插件随后崩溃时，退出原因写在全屏界面上，界面收起就看不到（崩溃日志文件里有）。接管失败时撤回接管到一半的各步（归还终端、退出全屏），记一条 error，之后与不是 TTY 时一样，发往终端会话的消息退化为一行日志，插件照常在线。欢迎行与它下面的「有 N 个插件无法启动」画的时候按当前的语言与插件状态现算，插件状态变了就重画：i18n 在终端界面之后才起来时，欢迎行照样按设置的语言；指令服务与诊断插件在终端界面之后才起来时，指路照样指向 /doctor；数目跟着变，都启动了就没有这一行。
- @aalis/plugin-adapter-onebot：激活就连接。agent 还没起来的那段时间（启动时 agent 通常晚于适配器上线，会话管理或模型服务重启时 agent 跟着重启），要她回的话（如被点名的）收到网关回的一句「Agent 服务不可用」，这些话不进聊天记录。建立连接时当场出错的那一条（如凭据里有请求头放不下的字符）记一条 error、不连，在连接列表里是离线，别的连接与适配器照常。不再声明 plugins。
- @aalis/plugin-scheduler：激活就开始到点执行，过了 `runAt` 的一次性任务激活时就执行、记为执行过；下次执行在任务排上时就估。不再声明 plugins。
- @aalis/plugin-workflow：激活就开始 cron、interval、once 触发，过期的 once 激活时补触发；补触发时用到的服务（如 agent、网关、工具）还没起来的，这次运行失败、照样记成触发过，不再补。不再声明 plugins。
- @aalis/plugin-webui-server（破坏性）：storage 改成必需，没有存储的部署里 WebUI 不再起来。登录令牌在监听、自动打开浏览器、写 `access.txt` 与第一个请求的认证之前从存储读回（没有就写下这次生成的），不再先用临时令牌、存储上线后再换；存储重载时 WebUI 跟着重起，网页自动重连。激活就开门（登记前端、监听、自动打开浏览器）；主动提供前端的插件之后才上线的，插件状态变了时换成它。布局记录的接口不再有存储不在时的 503。

### 定时任务删掉执行失败的事件

- @aalis/plugin-scheduler（破坏性）：删掉 `scheduler:job:error`。任务做的事是把内容作为入站消息交出去，发出即走，事件派发又从不把监听方的错抛给发出方，这个事件从来发不出来，编排的事件触发器选它也从不触发。计划任务页的「最近结果」只有成功或还没执行过。

### QQ 的会话 id 由系统给，会话按记录找

聊天平台的会话 id 原先由适配器按平台、账号与聊天窗口拼成（`onebot:<账号>:<类型>:<目标>`），会话管理在这个 id 的第一条入站到时建档，别的插件也按 id 的写法拼出或认出会话。现在会话 id 由会话管理给（与网页新建的会话同一种），平台、机器人账号与聊天窗口记在会话记录里，找会话、认领与收发都按记录。

- @aalis/api-session-manager（破坏性）：`SessionManagerService` 加必需方法 `findRoom(address)`（按地址找 IM 房间：记下的平台、机器人账号、类型名与目标都相同的根会话；同一地址有几条记录时取建档最早的，`createdAt` 相同时取 id 按字典序最小的；开始删除的会话从那一步起不算）、`openRoom(address)`（按地址找，没有就以自生成的 id 建档，记下出生平台与聊天窗口；同步登记，返回时已记进会话表，同一地址之后的找或建交回的就是它，发 `session:created` 之前 `getSession`、`listSessions`、`findRoom` 都没有它；会话表没读出来时、这个平台的适配器不在时（不知道它的类型声明）抛错、不建）、`roomSettled(sessionId)`（`openRoom` 建的房间落定时兑现：记录写进了后端，`session:created` 与窗口的场所记录随后落定，交回 `true`；记录写不进后端的撤回这个房间、交回 `false`）与 `isRetired(sessionId)`（这个 id 是不是删过、不会再回来的会话：id 由会话管理给的会话（IM 房间、新建的根会话、子会话）从开始删除那一步起就是，跟会话表一起存在后端里，会话管理重新激活、宿主重启之后照样是；按调用方给的 id 建档（`ensureSession`）、删掉之后照常补建的会话不是）；`SessionInfo` 加 `idGenerated`（id 由会话管理给的为 `true`，建档时写，不收调用方传值），`isRetired` 只据它定，这一版之前建档的会话没有它，删掉之后不记成删过；`ensureSession` 遇到删过的 id 抛错、不建档，`createChildSession` 给还没建档的父会话兜底建档经它，父会话的 id 删过时同样抛错；加 `RoomAddress`、`roomAddressOf(session)`（根会话记下的地址）与 `roomKey(address)`（地址的键，各项都相同的地址才是同一个键）。`recordInbound` 不再建档：不按消息带的 id 建房间，按 id 建出的空记录与只记了出生平台的旧记录也不再因入站补成房间；它改为交回这条入站要不要往下交（`Promise<boolean>`）：带着删过的 id 的交回 `false`（从开始删除那一步起，删完之后、会话管理重新激活与宿主重启之后也一样，带 `source` 的也一样），别的会话正在删除时等删除做完，`openRoom` 建的档等它落定（没能落盘的交回 `false`），再给真人入站补名、更新窗口的显示名、补记所属实例。自己实现会话管理的要补上这四个方法、照这样交回；自己写的平台适配器要在交出入站之前经 `openRoom` 取会话 id、等 `roomSettled` 落定再往里写，不再自己拼，落定之后、写进去之前这个会话开始删除的（按 `generationOf` 比），自己存下的附件删掉、通知不入档；网关要放掉 `recordInbound` 交回 `false` 的入站。
- @aalis/plugin-session-manager：实现上一条，按地址建索引，会话表变了（建档、撤回、开始删除、换后端读表）就作废、用到时重建。新建的房间不等落盘的 1 秒防抖，记录写进后端才发 `session:created`，陆续到的几个新房间并进同一批写，一个房间只等取到它的那一批；写盘失败、换后端时新读的表里没有它的撤回（从会话表里摘掉、告警）；发 `session:created` 之前它不对外，场所改名、改附加目录也不给它发 `session:updated`，撤回时客户端不会留下一个不存在的会话。读表失败（重试用尽）时、平台的适配器不在时不建房间；重试用尽之后每 10 秒再读一次，读出来就换上读出来的表、照常建房间，读不出来期间在空表上的会话改动不留。删过的 id 记在记忆后端元数据的 `sessions-retired` 命名空间里（每删一个 id 由会话管理给的会话一项，只写不删，落盘只写新增的），与会话表一同读表、换后端与落盘。自生成的会话 id 不取这次激活里删过的，也不取记下的删过的 id。删掉建档前问遍认领这个 id 的适配器、几个平台认领同一个 id 时不收录的判定，与消息不带类型名时的告警。
- @aalis/plugin-gateway：会话管理的 `recordInbound` 交回 `false` 的入站放掉，不进相位、不回兜底的那句。会话删除开始之前已收录的旧一代在每个前置相位之前比代号放掉，不再跑之后的相位；原先只在交给 agent 之前比，在指令相位里等到删除开始的一条照样跑完触发判定与流控，按删掉的会话 id 建状态、排闲置定时器、影子归档。
- @aalis/plugin-message-archive：不往删过、不会再回来的会话（会话管理的 `isRetired`）里写，各写入口一样（一到就记、补成最终样子时改不到另记的、影子归档、她的输出、出站与平台通知），轮到写时问；这时 `recordArrival` 不写 `recordedAt`、不识别，`archiveIncoming` 回 `undefined`，`archiveNotice` 回 `null`。原先在触发判定或流控相位里等到删除开始、随后被吞掉的一条影子归档到删掉的 id 下，没有谁再清它。
- @aalis/api-gateway（破坏性）：`ChatScope` 去掉 `undeclared`。声明里没有的类型名由会话管理在找或建建档时告警，这个字段已没有读者。
- @aalis/api-platform（破坏性）：认领只看适配器的 `canHandle`，没实现的不认领任何会话；原先没实现时按会话 id 是否以 `<平台名>:` 开头认领。没有适配器认领时的报错只写明会话 id，不再按 id 开头列出同名平台各实例的连接。删掉 `claimantsOf`（列出认领一个会话 id 的全部适配器）。
- @aalis/plugin-adapter-onebot（破坏性）：会话管理改为必需依赖。收到的消息、通知与好友申请、入群邀请按账号与聊天窗口经 `openRoom` 找或建会话再交出：只有通知、还没聊过天的群与私聊也建会话，两个机器人账号进同一个群各一个会话。出站、认领、取账号身份、平台动作、上传文件、群提示与禁言恢复按会话记下的账号与窗口取，只认根会话。自禁言按账号与群号记：那里的会话删掉、另建之后解禁照样清掉、再被禁言也只记一条，另建的会话里的事交出之前把剩下的禁言告诉流控。机器人自己发出的消息的记录（`onebot_recall_self` 用）按账号与聊天窗口记，会话删掉、另建之后照样撤得回删除之前发的。新建的会话等它落定（`roomSettled`）才往里存附件、入档、交出，记录写不进后端的这一件放掉；会话管理不建会话时这一件放掉、记一条告警（处理事件时抛的错原先只记调试日志）。收到时记下会话的代号，准备期间这个会话被删了的那一条不交出、存下的附件删掉。消息里与它引用的消息里合并转发的媒体算这条消息的附件：随它删掉，还在路上时 `/clear` 不删；原先照常清，删会话时还在存的留在删掉的会话的目录下。缺群号的群撤回通知、缺对端账号的私聊撤回通知不建会话、不入档。加非标准扩展 `callActionAs(账号, 动作, 参数)`，按账号找连接调平台动作。读表读进来、记齐了平台、账号与聊天窗口的房间不论 id 怎么写都按记录找到，id 不变。
- @aalis/plugin-tool-onebot（破坏性）：按群号或 QQ 号找会话（`onebot_resolve_session_id`、`onebot_get_session_history`、写了群号或 QQ 号的 `onebot_recall_self`、`onebot_get_msg` 取到的消息所在的会话）查会话管理的 `findRoom`，不再拼出 id，也不建空会话：调用方给的群或人在这个账号上还没有会话时报错，会话管理不在时报它不在；`onebot_get_msg` 取到的消息所在的窗口没有会话时按判不出来历拒绝，报错不带那里的号码。平台动作与处理申请按账号找所属实例，平台动作经 `callActionAs` 发出、处理申请经 `handleFriendRequest` 与 `handleGroupRequest`（不要求适配器有 `callActionAs`），没有实例认得这个账号时报错，列出各实例的账号与连接状态。
- @aalis/plugin-chat-approval：发审批消息与认引用按聊天窗口（平台、机器人账号、窗口），不按会话 id：私聊或群的会话删掉之后，之后的审批与过期、撤销那一行照样发到那个窗口，那里还没有会话就按地址另建一个（原先发往同一个拼出的 id，不建会话）；在另建的会话里引用删除之前推来的审批消息照样认得出。收到入站时不再为会话表里还没有的会话等收录。
- @aalis/plugin-scheduler：会话删掉时清掉指着它的定时任务（子会话随父会话删掉的一样）。工具、计划任务页与别的插件经服务建的任务停掉，从任务表与 `persistPath` 里删掉；删除那一刻本插件不在（停用、重载）的，激活时按会话管理记下的删过的会话（id 由会话管理给的群与私聊、网页新建的会话、子会话；只有这一版起建档的算，这一版之前建档的没有 `idGenerated`，删掉之后不记成删过）认出来，同样删掉；之后才删过的（换后端之后）到点与「立即执行」时问到同样删掉，一次性任务也不留着。目标会话删过的新建与修改当场拒收，`addJob`、`setJob`、`scheduler_create_job` 与计划任务页都报出原因，原先照收、报成功，之后永远不执行。配置文件里的任务不改配置文件：目标是删过的会话时到点与「立即执行」都不执行，另发一条提示写明目标会话已删除、去配置里改，重载本插件、重启之后照样。按固定 id 建档的本机会话删掉之后照常补建，配置文件里指着它的任务照常执行。原先任务只按会话 id 记目标、不理会删除，照常到点发出：发往群或私聊的按同一个 id 重新建档，发往网页会话的落空。
- @aalis/plugin-trigger-policy：会话删掉时清掉它的计数与闲置状态：按会话排的闲置定时器停掉，平台档主动开聊不再挑中它。原先删掉的会话的闲置定时器照常到点、往它里面注入闲置提示，平台档也会挑中它。删除之前已收录、在入站相位里等到删除开始之后才走到判定的消息，不再给删掉的会话建状态与闲置定时器。
- @aalis/plugin-session-settings：判不出来历的会话（空记录、会话表里没有的）写 `--at place` 的回执改成「这个会话判不出来历（不是聊天平台的群或私聊，也不是网页或终端建的），会话设置不给它场所层」，原来说它还没收录。
- @aalis/plugin-cli：配置的会话是 id 由会话管理给的会话（如网页新建的会话）、它删掉之后，发出的一行不再把它建回会话表：这一行没有发出，聊天区留一行写明会话已删除、去改配置里的 `sessionId`。原先每发一行都建回一条收不到入站的记录，这一行被收录放掉，终端收不到回复也看不到原因。别的原因没发出的一行同样在聊天区写明原因，原先只记 warn。
- @aalis/plugin-tool-session、@aalis/plugin-scheduler：会话工具的 `session_id` 与定时任务目标会话的说明不再举拼出来的 id，改说取上下文给过的 id、用平台的解析工具查或从会话列表取。
- 行为变化：删掉一个群或私聊的会话之后，那里再来消息或通知时另建一个会话（新的 id），原先按同一个 id 重新建档；删除期间与删完之后（会话管理重新激活、宿主重启之后也一样）才走到会话管理收录、带着删掉的 id 的消息放掉（定时任务等带 `source` 的注入指着删掉的会话时也一样），原先删除期间的等删完、之后的照常按这个 id 处理；网页新建的会话与子会话删掉之后同样如此，原先删除期间到的等删完之后记在会话表里没有的 id 下。删掉之后放掉带着它的 id 的消息只对 id 由会话管理给的（这一版起建档的）会话成立：这一版之前建档的会话没有 `idGenerated`，删掉之后不记成删过。新建的群或私聊的第一条消息等它的记录写进后端才处理。会话表读不出来（读表重试用尽）时聊天平台新来的消息与通知放掉、记告警，到之后每 10 秒一次的再读读出来为止；原先按拼出的 id 照常收发、只是会话的改动不落盘。只记了出生平台、没有聊天窗口的旧房间记录不再被找到，之后的消息另建会话。平台的适配器停用、重载期间不建这个平台的会话：这期间往一个还没有会话的聊天窗口推的审批按没送达算。会话列表的搜索「平台:群号」照旧按记录命中；只写群号时不再经 id 命中新会话（新的 id 里没有群号）。

### 文件搜索与目录树、MCP 服务端、QQ 工具与文件读取理会停下

- @aalis/plugin-tool-system：`file_search` 的目录搜索每进一层目录、每扫一个文件之前，`file_tree` 每列一个目录之前，看这次调用的中止信号，停下即返回错误。原先不理会停下，目录遍历走不完或要走很久时（如指回祖先目录的符号链接，`file_tree` 以 `exclude: []` 遍历很大的目录树）这一轮停不下来，agent 的停用与停机跟着等。
- @aalis/plugin-mcp-server：替客户端调工具时，交给工具的中止信号在客户端取消这次调用（连接断开、被新连接挤掉时同样）或本插件停用、重载时断开，被调的工具随之停下。原先不带信号，这些情形下被调的工具照跑，直到它所属的插件停用。
- @aalis/plugin-tool-onebot：停下之后不再发出变更。禁言、全员禁言、踢人、改群名片与群名、设专属头衔与管理员在查完权限之后，戳一戳换动作名之前，都先看这次调用的中止信号，停下了就不发、以中止原因结束；已经发出的照旧等回执。`onebot_recall_self` 开始撤之前停下的以中止原因结束；撤完一条看一次，停下了就不再撤下一条，撤过的照实交回，结果里写明剩下几条因调用被停下没撤。原先查权限的查询没等到回执时被停下，查询超时后照样禁言、踢人；撤回途中停下，后面的照样逐条撤。
- @aalis/plugin-file-reader：解析 PDF 时理会中止信号（`read_uploaded_file` 接这次调用的，上传时内联解析接本插件这次激活的）：逐页提取，每页之前让出一次事件循环、看一眼信号，停下即以中止收尾，不按解析失败报、不缓存；中止与读完都销毁文档；pdf.js 自己的告警（读到不规整的文件、停下时销毁文档）不再打到宿主的终端。原先一次提取全部页，整份解析期间不让出事件循环，停下要等整份解析完，其间别的会话的消息与停机的计时也都等着；读完也不销毁文档。

### 浏览器工具理会停下；关浏览器先体面关、宽限后强杀

- @aalis/plugin-tool-browser：调用被停下（这一轮被停下，或插件停用、重启撤回了工具）时，在页面上做事的工具（`browser_navigate`、`browser_get_text`、`browser_click`、`browser_type`、`browser_screenshot`、`browser_get_links`）停下即返回：还没有步骤发给页面的以停下的原因报错（`browser_navigate` 已为开新页面关掉了最早页面的除外，见下一条）；已有步骤发给页面的，交回停下的原因（`stopped`）、发出了哪几步（`steps`，最后一步可能还没做完）与这一页是否已关（`pageClosed`），不按失败报（停下的一轮也把工具结果存进历史，报成失败时模型以为没做，下一轮可能再做一遍，如再提交一次表单）。这一页没有别的调用在用时关掉：从页面表里摘掉、此前的 `pageId` 失效，截图期间停下的，页面在截图做完后关掉。页面按根会话共用（子会话、MCP 的调用、编排节点都可能同时在同一页上做事），同一页上还有别的调用在用时只停止等待、不关页，最后一个用它的调用停下时才关。停下之后，这次调用还没发给页面的步骤不再发出（如输入之后的按回车、点击之后取标题），已经发出的不撤回；`browser_type` 逐字发键，停下之后余下的字不再敲。`browser_navigate` 开新页面途中停下即返回：等共用的浏览器启动时只停止等待，启动照常交给同时在等的调用，开页途中停下的页面开好后关掉。`browser_close_page` 关页面卡住时停下即返回，交回关闭已发出、页面已从页面表里摘掉。原先这些调用不理会停下：页面一直到不了网络空闲、页面脚本死循环或首次下载 Chrome 时，停下要等到操作的时限，`defaultTimeout` 为 0 时一直等，agent 的停用与停机跟着等。
- @aalis/plugin-tool-browser：`browser_navigate` 页数到 `maxPages`、为开新页面关掉最久没访问的页面（可能属于别的会话）时，结果里以 `closedPageId` 写明关掉的那一页，成功、停下与出错时都带；关掉之后、还没有步骤发给新页面时停下的，交回停下的结果（`steps` 为空、`pageClosed` 为真），不按一件都没做报错。原先结果里不提这一页，模型下次用它的 `pageId` 时才得知页面已不在。
- @aalis/plugin-tool-browser：停用时浏览器还在启动的（握手还没完成，或握手完成、还在等第一个页面），正在启动的浏览器随即被强杀，在途的调用随之停下（经工具执行器调用时报撤回登记的原因，如「工具 browser_navigate 已撤回登记」）。原先停用要等到所在那一段的时限：浏览器起来后一直不回握手时等到单条 CDP 命令的时限（默认 60 秒），`defaultTimeout` 为 0 时一直等，浏览器进程一直留着；第一个页面一直不出现时等满 30 秒（与 `defaultTimeout` 无关）。浏览器启动后随即退出的（如带 Chromium 沙箱启动、宿主本身又跑在沙箱里），调用随即报启动失败，原先同样等满 30 秒。
- @aalis/plugin-tool-browser：停用、启动完成还没交出时被停用、截图超时换代时关浏览器，先体面关，2 秒内没关完就强杀浏览器进程；停用等这几处发起的关闭都落定。原先浏览器不回关闭命令时，停用要等到单条 CDP 命令的时限（默认 60 秒），另两处发出关闭就不管，`defaultTimeout` 为 0 时停用一直等、另两处的浏览器进程留到宿主退出。浏览器自己断开的那一代（进程崩溃、被杀）也照这样收掉，停用等它的用户数据目录删完；原先这一代只从手上摘掉，停用不等它的目录删完。
- @aalis/plugin-draw：关渲染用的浏览器（停用、步骤超时换代、空闲关停）同样先体面关、2 秒后强杀，停用等这几处发起的关闭都落定；停用时浏览器还在启动的（握手还没完成，或在等第一个页面），正在启动的浏览器随即被强杀。原先浏览器不回关闭命令时，停用要等 30 秒（单条 CDP 命令的时限），换代与空闲关停发出关闭就不管、到这个时限才由 puppeteer 强杀；收了关闭命令却不退出时，换代与空闲关停换下的浏览器进程留到宿主退出；浏览器起来后一直不回握手（单条 CDP 命令的时限）、或握手之后第一个页面一直不出现时（等第一个页面的时限），停用同样要等 30 秒。
- @aalis/util-chromium：新增 `closeChromium(browser)`（先体面关，宽限内没关完就经 puppeteer 自己的强杀杀掉浏览器的整个进程组，Windows 上是整棵进程树，等进程退出、用户数据目录删完；关闭出错不抛，经启动它时给 `launchChromium` 的 `logger` 记一条告警）与 `abortable(work, signal)`（等浏览器上的活时理会取消，一取消就不再等）；离线渲染的 `dispose()`、步骤超时换代与空闲关停都照 `closeChromium` 关浏览器，`dispose()` 等这几处发起的关闭都落定。
- @aalis/util-chromium：`launchChromium` 新增可选的 `signal`：启动途中（握手与等第一个页面）断开时强杀正在启动的浏览器（同 `closeChromium` 到点时的强杀），以断开的原因失败，交进来时已断开的不启动，启动完成（第一个页面开出来）之后不再理会。第一个页面改由 `launchChromium` 自己等（交给 puppeteer 时 `waitForInitialPage: false`），时限照 puppeteer 原来的 30 秒；浏览器断开（进程退出）时立即以 `ChromiumLaunchError` 失败，写明启动后随即退出，30 秒内没开出来同样以它失败；这一段失败与启动失败一样先强杀、删完用户数据目录再抛。原先两段等待都不理会停下：握手只受单条 CDP 命令的时限约束，浏览器起来后一直不回握手时要等到那个时限，时限为 0 时一直等；puppeteer 等第一个页面时不收 signal，浏览器退出了也照样等满 30 秒才抛超时（如带 Chromium 沙箱启动、宿主本身又跑在沙箱里：握手照常完成，页面不出现，Chrome 随即自己退出）。离线渲染的 `dispose()` 经它强杀正在启动的浏览器，在等的渲染报「离线渲染已停用」。

### 浏览器的用户数据目录由启动器建与删；要启动的可执行文件不在时启动前报出

- @aalis/util-chromium（破坏性）：`launchChromium` 自己建浏览器的用户数据目录（`aalis-chromium-profile-` 开头，每次启动一个新的），交给 puppeteer，建在 puppeteer 自己建它时的位置：puppeteer 配置里的临时目录（`PUPPETEER_TMP_DIR`、`.puppeteerrc` 的 `temporaryDirectory`），没配时是系统临时目录；启动失败（含调用方停下）时先强杀还在的浏览器进程、删完目录再抛，启动成功的在浏览器进程退出（体面关、强杀、崩溃）后删，`closeChromium` 等删完才落定。删用户数据目录之前顺着 Chrome 留在里面的 `SingletonSocket` 链接删掉它进程单例的目录（在临时目录里、不在用户数据目录里；体面关时 Chrome 自己删，被强杀、崩溃时留下）：只删链接指着的套接字与同目录的 `SingletonCookie`，再非递归删这个目录，里面还有别的东西就留着、记一条告警。选项新增必给的 `logger`，删不掉的、`closeChromium` 关这个浏览器出错的经它记一条告警。原先由 puppeteer 在启动途中建与删：它建好目录之后、起进程之前出错的不删，调用方给的路径或 puppeteer 配置里的路径指向不在的文件、没给路径而自带的 Chrome 没装（如绘图，它不下载 Chrome）、调用方这时停下，每启动一次留下一个空目录（浏览器工具每次调用都重新启动，绘图每次渲染都重新启动）；启动失败时它删目录不等，宿主随即退出时目录留下。
- @aalis/util-chromium：没给路径、puppeteer 配置里也没指定可执行文件时，启动前先查自带的 Chrome 装没装，没装报「自带的 chrome 没装（应在 …），安装：…」，写出它在缓存里该在的位置与安装命令（用 util-chromium 依赖的那份 puppeteer 的命令行，无头模式为 `shell` 时装 `chrome-headless-shell`），原先是 puppeteer 的「Could not find Chrome (ver. …)」，不写该在哪、安装命令用 npx。puppeteer 的默认浏览器配成别的、本进程还没启动过浏览器时，puppeteer 求不准自带 Chrome 的路径，那一次不查，照旧报它的原话。
- @aalis/util-chromium：调用方给的、puppeteer 配置里的（`PUPPETEER_EXECUTABLE_PATH`、`.puppeteerrc`）可执行文件不在时，同样启动前报出，写明是哪一处给的路径：「executablePath 指向的文件不在（…）」「puppeteer 配置里的可执行文件不在（…）」。原先由 puppeteer 在启动时报「Browser was not found at the configured executablePath (…)」「Tried to find the browser at the configured path (…), but no executable was found.」。
- @aalis/util-chromium（破坏性）：还没交给 puppeteer 启动就失败的（要启动的可执行文件不在、求自带的路径时 puppeteer 抛错、建不了用户数据目录）不再抛 `ChromiumLaunchError`，改抛 `ChromiumSetupError`，离线渲染报「启动 Chromium 之前出错」。`ChromiumLaunchError` 只剩交给 puppeteer 启动之后的失败，带沙箱时沙箱不可用只落在它上面。原先这几种都是 `ChromiumLaunchError`，离线渲染报成「Chromium 带沙箱启动失败」或「Chromium 启动失败」。
- @aalis/plugin-tool-browser、@aalis/plugin-draw：带沙箱时，还没启动 Chromium 就失败的（要启动的可执行文件不在、建不了用户数据目录）报错后不再接「可在配置里关掉 Chromium 沙箱」；puppeteer 的默认浏览器配成别的、本进程还没启动过浏览器时那一次启动前不查（见上面启动前先查自带的 Chrome 装没装那条），自带的没装由 puppeteer 启动时报出，照旧接这句。原先接上这句，关掉沙箱帮不上忙。
- @aalis/plugin-tool-browser：启动失败的报错不再一律接上「请确保已安装 Chrome」与安装命令，只在自动下载自带的 Chrome 失败时附上手动安装的命令；浏览器本身启动失败时只报原话，自带的没装时安装命令已在原话里（上面 util-chromium 启动前先查自带的 Chrome 装没装那条）。原先每种启动失败都接这句：配置里的可执行文件不在、puppeteer 的配置用不了时，装自带的帮不上忙；自带的没装时安装命令出现两遍。
- @aalis/util-chromium（破坏性）：新增 `bundledChromeInstallCommand(browser)`，给出手动安装自带的 Chrome 或 `chrome-headless-shell` 的命令（用 node 跑本包依赖的那份 puppeteer 的命令行），自带的没装与自动下载失败两处报错里的安装命令都由它给出。不再导出 `puppeteerCliPath`：它在包外唯一的用处是浏览器工具拼安装命令，已由 `bundledChromeInstallCommand` 取代。

### 数论、金融与 Excel 区域在入口限规模；数论换算法，阶乘、组合数等交回精确值

这几处是同步循环，一次调用跑不完就占住整个进程：别的会话、停机的等待上限都不动，只能从外面结束进程。改成在入口限规模，超出时工具回错误；数论另换了算法，入口以内的数都算得完。

- @aalis/plugin-tool-math（破坏性）：`math_number_theory` 所做运算用到的 `n`、`k`、`m`、`start`、`end` 与 `gcd`、`lcm` 的 `numbers` 各项取整后须是安全整数（绝对值不超过 2^53−1），`numbers` 须是数组，否则回错误；用不到的参数不查（`gcd`、`lcm` 给了 `numbers` 时不用 `n`、`k`，`primes_in_range` 给了 `end` 时不用 `n`）。原先 `numbers` 不是数组时（带 `length` 的对象、字符串）各项不查、照 `length` 走循环：`length` 很大时一直算下去，不是数的项交回 `null` 或不对的结果。原先 `1e999` 解析出的 Infinity 让质数判定、因数分解、欧拉函数、完全数、因数列表与模逆元一直算下去，不是数字的字符串（取出来是 NaN）让模逆元一直算下去、质数判定、因数分解等当场交回不对的结果（如判成质数、因数为空）；超出安全整数的数也不再收：它经 JSON 传进来时不一定是调用方写的那个数（相邻的几个整数取出来是同一个值），工具分不出，原先 `mod_pow`、`gcd`、`lcm` 照算，传进来的已不是原数时把不是原题的结果当成功交回，现在一律回错误，能精确表示的大数（如 1e18）也回错误。质数判定与因数分解改用确定性 Miller–Rabin 与 Pollard rho，欧拉函数、完全数与因数列表由分解结果算，第 n 个素数改用筛法，区间素数改用分段筛，入口以内的数都算得完：区间素数贴着上限时约半秒（主要花在筛出 √end 以内的素数上），质数判定、因数分解与第 n 个素数在几毫秒以内。原先都是逐个试除，大数上的区间素数一次要算几小时，接近 2^53 的质数做因数分解要几秒。
- @aalis/plugin-tool-math（破坏性）：`math_number_theory` 的 `lcm`、`factorial`、`combination`、`permutation` 改用整数运算，结果改成十进制字符串（与 `fibonacci`、`mod_pow` 相同），是精确值。原先用浮点算、交回数，结果超过 2^53 后只是近似值，却当精确值交回：22! 起末几位不对，C(60,30) 交回 118264581564861420（精确值 118264581564861424），C(100,50) 交回科学计数法的近似数，最小公倍数连数量级都会错（1 到 50 的最小公倍数交回约 1.85×10^28，精确值约 3.1×10^21）。结果大于 1.7976931348623157×10^308（浮点能表示的最大值）时回错误，阶乘因此仍最大 170!。原先结果超过它时，阶乘报「阶乘溢出（最大支持 170!）」，组合数、排列数溢出成 Infinity、交回 `null`，最小公倍数的值超过 2^53 之后已经不对（1 到 709 的最小公倍数交回 `null`）；组合数的结果接近这个值时中间的积先溢出，结果没超过也交回 `null`（如 C(1021,496)），现在交回精确值；组合数的 min(k, n−k)、排列数的 k 超过 100000 时原先报计算量过大，现在按结果大小判。
- @aalis/plugin-tool-math：`math_financial` 等额本金的期数取整后须在 1 到 1200 个月之间，折旧的使用年限取整后须在 1 到 100 年之间，否则回错误。原先期数为 Infinity 时一直算下去，年限过大时折旧表一直长到内存耗尽；期数取整后小于 1 时照算，月供回成空值或负数。`npv`、`irr` 的 `cashflows` 须是数组、最多 100000 项、每一项是有限数，否则回错误：原先带 `length` 的对象让它照 `length` 走循环（很大时一直算下去，`irr` 再乘上最多 1000 次迭代），字符串按字符取项，不是有限数的项让结果交回 `null`；项数原先不限，`irr` 迭代不收敛时 100 万项要占住进程三秒多。
- @aalis/plugin-office：`excel_merge_cells`、`excel_set_style`、`excel_set_validation` 的区域行列须在 Excel 的上限内（1048576 行、16384 列），一次最多 100000 格，超出时报错、不改工作簿。原先整表区域 `A1:XFD1048576` 逐格处理到内存耗尽，超出 Excel 行数的格照样写进去。三者的区域改成同一种写法：列字母加行号，列字母不分大小写，可带绝对引用的 `$`，不认工作表前缀（原先 `excel_merge_cells` 交给 ExcelJS 解析，认 `Sheet1!A1:B2` 这样的前缀与 `A1 : B2` 这样带空格的写法、不认小写列字母）；两角写反的（如 `B3:A2`）三者都按同一块区域处理（原先 `excel_set_style`、`excel_set_validation` 什么也不改却回成功）；多于一个冒号的（如 `A1:B2:C3`）报错、不改工作簿（原先三者都只处理前两段，照回成功）。

### 数论的模逆元算准，模幂收负指数，范围检查用取整后的值

- @aalis/plugin-tool-math：`math_number_theory` 的 `mod_inverse` 改用整数运算（BigInt）做扩展欧几里得，安全整数以内都交回精确的逆元。原先用浮点算，中间值超过 2^53 时舍入，模数接近 2^53 或 `n` 为负时交回错的逆元：`mod_inverse(592387, 8442638980141552)` 交回 3328188684891020（应为 3328188684891019），`mod_inverse(−9007199254740991, 3)` 交回 1（应为 2）。
- @aalis/plugin-tool-math：`mod_pow` 的指数为负时先求底数在模 `m` 下的逆元再求幂，如 `mod_pow(2, −1, 5)` 交回 `"3"`；底数没有逆元时回错误「… 在模 … 下无逆元，指数不能为负」。原先指数为负时一律交回 `"1"`。
- @aalis/plugin-tool-math：`mod_pow`、`mod_inverse` 的模数与 `nth_prime`、`fibonacci` 的 `n` 先取整再查范围，查的与拿去算的是同一个数。原先拿没取整的值查：模数为 0.4 时过了检查、取整成 0 再算，`mod_inverse` 交回 `inverse: null` 当成功，`mod_pow` 回英文的「Division by zero」，现在都回「模数 m 必须为正整数」；`nth_prime` 的 0.6、100000.4 与 `fibonacci` 的 −0.4、1000.4 取整后在范围内，原先报超出范围，现在照算。

### 符号计算放进有时限的工作线程

- @aalis/plugin-tool-math：`math_symbolic` 每次调用起一个新的工作线程，在线程里算，算完即终止线程。线程开始算后超过 2 秒交回「符号计算失败: 计算超时（超过 2 秒），请简化表达式」；调用被停止（停止键、插件停用或重启）时终止线程，以中止原因失败；插件关闭时终止还在算的线程并等它们退出。原先在主线程上算，很短的输入也可能一直算下去（如 `rationalize` 的 `(x+1)^5` 算了 20 秒还没算完），算的时候占住整个进程，别的会话都停着，停止也停不下。每次调用因此多花约 0.2 秒载入 mathjs。
- @aalis/plugin-tool-math：`math_symbolic` 一次调用里用 `createUnit` 定义或改掉的单位不再带到别的调用。原先所有会话共用一个 mathjs 实例，一个会话算过 `createUnit("inch", "1 m", {override: true})` 之后，所有会话的 `1 inch to cm` 都交回 `100 cm`，直到进程重启。

### LanceDB 向量库关闭时等在途的压实

- @aalis/plugin-vectorstore-lancedb：停用、重启或停机时，先等在途的压实、按条件删除与清空做完，排着还没开始的压实不再执行，再关表、关数据库连接（原先不关）。原先关闭不等启动时或写够条数后在后台起的压实，压实途中关表，整个进程段错误退出。表很碎时压实要跑一阵，停用随之等这么久。激活时连上库之后的任何一步失败（如表目录在、却不是有效的数据集，读条数出错）时，打开的库、表与启动时起的压实同样等完、关掉，原先没人收。

### 停下时会话临时区的清扫不再扫完整轮

- @aalis/plugin-reach：停用、重启或停机时，清扫不再处理下一个临时区，正在处理的那一个照常看完、删完。原先要等整轮清扫做完：`tmp/sessions` 下积着很多 7 天没动的大目录时，停下要等它们逐个删完。

### 聊天审批关闭时在送达过的卡那里说一句

- @aalis/plugin-chat-approval：关闭时（停用、卸载、重载它，或审批服务的提供者要关、它随之先关），送达过某一处、还没结的卡，在那一处各发一句「exec 的审批在这里不再受理。」，等这些消息的投递回执再关完。关闭之后引用审批消息回的「同意」交给 agent 当成普通的话。停机时平台适配器可能先停下，这一句不保证发得出去。

### 触及向存储要状态、缓存、临时区、默认工作区与窗口文件夹的位置

触及不再按宿主的数据目录布局拼这几处，改向存储要：状态（`data` 根）、缓存、临时区、默认工作区（`workspace` 根）、聊天窗口的文件夹（新的内部根 `places`）与存下来就会自己生效的内容（`self` 根）。缺省配置下位置都没变。

- @aalis/plugin-storage-local：加内部根 `places`（`<数据目录>/places`，kind `places`，不在文件页出现，改动照工作区由检查点记录）。`roots` 里叫 `places` 的用户根按与内部根同名跳过并告警。
- @aalis/plugin-reach（破坏性）：必需存储服务，激活时经 `resolveLocalPath` 取 `data:/`、`cache:/`、`tmp:/`、`workspace:/`、`places:/` 与 `self:/` 的本机路径，取不到其中哪一处（如 `roots` 里没有 `workspace` 根）时不激活。默认工作区跟着存储的 `workspace` 根走：在 `roots` 里给它改了路径时，默认工作区里会话的主目录跟着去。
- @aalis/api-reach（破坏性）：加 `ReachPaths`（`HostPaths` 加上 `state`、`cache`、`tmp`、`workspace`、`places`、`self`），`protectedLists` 的 `paths` 改收它；`ReachInput` 去掉没被读过的 `paths`。

### 数据目录下加 `places`

聊天窗口各自的文件夹放在 `<数据目录>/places/<平台段>/<类型段>/<目标段>/`（各段由窗口键的三段转义而来，见「场所与主目录」一节）。这个目录是存储插件的内部根 `places`（见上一节），由它激活时建出；它下面的内容不归宿主控制面、不在拒读清单里；项目自己的 `.aalis/` 在里面照样算落点。

- @aalis/api-reach：`protectedLists` 的宿主控制面与拒读清单在数据目录下多放行 `places`。

### 底座的路径集只留宿主自己用的，放插件数据的各处由存储插件定位置

宿主交给插件的路径集（`host-paths`）原先带着数据目录下放插件数据的几处（`state`、`cache`、`tmp`、`workspace`、`self`），宿主自己并不用它们，只在初始化时建目录。现在位置由提供存储的插件定，别的插件经存储服务取用；各处在磁盘上的位置不变。

- @aalis/api-host-paths（破坏性）：`HostPaths` 去掉 `state`、`cache`、`tmp`、`workspace`、`self`，留下 `name`、`displayName`、`data`、`profile`、`app`、`config`、`secrets`、`logs`、`run`。原先读这几项的插件改经存储服务：按存储地址读写，要本机路径时用 `resolveLocalPath`（如 `data:/…` 就是原先的 `state/…`）。
- @aalis/runtime（破坏性）：`derivePaths` 不再给出这五项；`--init` 只建 `logs/`、`run/` 与两个文件，不再建 `state/`、`cache/`、`tmp/`、`workspace/`、`self/`。目录里没有主配置、却有这几个目录中的任何一个时，`--init` 拒绝（「The directory is not empty…」）：原先把它们当作上次初始化中途失败留下的，照常初始化，会往用过的数据目录上铺一份默认配置。
- @aalis/plugin-storage-local：五个内部根（`data`、`pluginData`、`tmp`、`cache`、`self`）与没写 `path` 的 `workspace` 根的位置由它自己定，仍是数据目录下的 `state`、`state/plugins`、`tmp`、`cache`、`self`、`workspace`，激活时自己建。`tmp` 不再单独以 0700 建（数据目录本身是 0700）。
- @aalis/plugin-session-server：审批审计的位置改向存储服务要（`data:/audit/approvals.jsonl`，装着本机存储插件时位置不变），不再用 `host-paths`。存储的提供者不支持 `resolveLocalPath` 时激活失败。
- @aalis/plugin-usage-stats（破坏性）：新增 required `storage`，不再用 `host-paths`；账本的位置向存储服务要（`data:/usage/llm-calls.jsonl`，装着本机存储插件时位置不变）。存储的提供者不支持 `resolveLocalPath` 时激活失败。

### 场所与主目录

每个会话属于一个场所，会话的主目录就是场所的文件夹，现算、不存，子会话随根会话：窗口是 `<数据目录>/places/<平台段>/<类型段>/<目标段>`，默认工作区是 `<数据目录>/workspace`，项目工作区是登记的目录。owner 的 IM 私聊也是窗口，没有例外。附加目录记在场所上、同一个场所里的会话共用，worktree 记在根会话上，都不再挂在项目会话的绑定上。窗口的文件夹还不建；工具仍用存储地址，碰不到窗口的文件夹与项目目录，给模型的环境说明里也不写主目录。

- 行为变化：owner 的 IM 私聊不再属于默认工作区，有自己的窗口场所（键 `<平台>:<类型>:<她的账号>`，经几个机器人账号的私聊是同一个），收到消息时建它的场所记录。给默认工作区设的值不再套到它上面，要对它生效的改设在它的窗口上；只给房间的设置项（回复策略与流控的生效范围、语言等）在它的场所层生效。WebUI 里它的头部副信息由「默认工作区 · <平台>」变成「<类型的显示名> · <平台>」（如「私聊 · onebot」），会话设置里「改到」的称呼由「这个工作区」变成「这个私聊」；房间页里它那一行有「场所设置」，会话设置的层列表里多出它的窗口。房间类别不变，它照旧是受众只有 owner 的会话。读表时带着出生平台的旧记录都按这条规则算：早先带出生平台 `cli` 的终端会话记录同样成了窗口。
- 行为变化：取消登记工作区会删掉场所是它的会话树（含子会话与归档的；停下在跑的回合，清各自的消息历史与按会话存的数据），不再把它们归到默认工作区；项目文件夹与 worktree 里的文件不动。
- @aalis/api-session-manager（破坏性）：删 `WorkBinding`、`SessionInfo.work` 与 `SessionCreation.work`，在项目工作区里建会话不再带绑定目录。`SessionInfo` 加 `worktrees`（只在根会话上，没有时不写），`PlaceInfo` 加 `extraRoots`（没有时不写）；`setExtraRoots` 改成按场所写：收场所（`SessionPlace`），不再收会话 id，整份替换这个场所的附加目录（窗口还没有记录时建上，工作区没有记录、种类与键或与已有的记录对不上时抛错，给空列表即去掉），给场所是它的根会话各发一次 `session:updated`；`addWorktree` 对任何会话都能调，写到它的根会话上，会话不存在、找不到根会话（父会话链断了）时抛错。附加目录随场所记录落盘：删会话不动它，取消登记工作区时随记录删除。记下的目录都要是绝对路径：`addWorkspace`、`setExtraRoots`、`addWorktree`、`setCurrentDir` 收到不是绝对路径的抛错。`isUnfiled` 只看出生平台与创建来源。`placeOf` 对有出生平台的根会话一律给窗口。`removeWorkspace` 改为连同会话树一起删，取消登记期间在这个工作区里建根会话被拒，删会话抛错时照样取消登记，取消登记期间它的目录不能再登记。替换实现照这些改。
- @aalis/plugin-session-manager：不再用权限服务，`authority` 从可选依赖里去掉。读表时旧记录上的 `work` 按不认识的字段留着、不告警；`worktrees` 类型不对或不是绝对路径时去掉并告警（`currentDir` 同样要是绝对路径），场所记录上的 `extraRoots` 同样；项目工作区的场所记录目录不是绝对路径时整条不载入，移到 `places-rejected`；窗口与默认工作区的记录带着目录的去掉它。
- @aalis/api-gateway：新增 `windowDirSegments(parts)`，把窗口键的三段各自转成文件夹名：只含 `[a-z0-9_-]`，可逆，没有大写，Windows 的保留设备名改写。
- @aalis/api-reach（破坏性）：`ReachInput.binding` 换成必填的 `extraRoots` 与 `worktrees`；不再依赖 @aalis/api-session-manager。
- @aalis/plugin-reach：凭据的主目录按会话的场所算（见上），群、别人的私聊与 owner 的私聊各是自己的窗口文件夹，不再一律是默认工作区目录。仓库的 git 目录对主目录、每个附加目录与 worktree 各找一次（原先只找绑定目录），往上走到数据目录就停，不看数据目录与它上面的 `.git`：窗口的文件夹与默认工作区在数据目录里，数据目录在某个仓库里时（源码形态的部署）再往上会找到那个仓库。

### 附加目录的校验与 `/dir`

附加目录原先只能经会话管理的 `setExtraRoots` 写，没有入口，也没有校验。触及服务加上判目录与增删附加目录，触及插件登记 `/dir` 一组指令；会话管理照旧不碰文件系统、不校验。

- @aalis/api-reach（破坏性）：`ReachService` 加三个方法：`checkDir(given)` 判人给的一个目录能不能当项目工作区，只判不写；`addDir(place, given)` 判了就把真实路径记到这个场所上，与场所的主目录、已有的附加目录或场所里各根会话的 worktree 重叠的拒，同时来的几次不会记下相同或互相重叠的目录；`removeDir(place, given)` 去掉对得上的附加目录，交回去掉的第一条记下的写法。场所是种类与场所键（`{ kind, key }`，与会话管理的场所同形），不收会话 id；工作区没有登记时 `addDir` 判过之后抛错。新类型 `DirCheck`：能用时是 `{ path }`（真实路径），不能用时是 `{ refusal }`（文字对象）。判法与去掉时怎么认同一个目录见 api-reach 文档「目录的判法」。自己实现触及服务的要补上这三个方法。新依赖 @aalis/schema-i18n（只用类型）。
- @aalis/plugin-reach：实现这三个方法。新增指令分组 `/dir`：`/dir status` 列出主目录与附加目录，`/dir add <目录>` 经 `addDir` 加，`/dir rm <目录>` 经 `removeDir` 去掉；空格与点两种写法都认（`/dir add x`、`/dir.add x`），只敲 `/dir` 列出这三条；门槛都是 restricted（2 级，默认只有 owner 够，能力键 `command:dir.status`、`command:dir.add`、`command:dir.rm`）。在哪个会话里敲，看与改的是它所在工作区或聊天窗口的那一份，那里的会话共用（含之后新建的）；找不到根会话的会话（父会话链断了的子会话）里加报错、哪个场所都不记，去掉回「附加目录里没有」。目录是指令里的一个词，名字里带空白的要加引号；`/dir status` 列出的每个目录写成照抄回去读得回来的一个词（macOS、Linux 上带空白、引号、反斜杠的，Windows 上带空白的，加了引号）。`commands` 加进可选依赖。工具还没有接入凭据，加了的附加目录只进签发的凭据，工具照旧碰不到它。受保护清单里还不存在的根，上级是符号链接（含断掉的）时按链接指向处接上余下各段也认（原先只按写法认，之后在链接指向处建出来的拦不住）。macOS 上用户主目录、安装集或数据目录按数据卷的写法（`/System/Volumes/Data` 打头）给出时，清单按不带前缀的写法认：用户主目录与安装集换成不带前缀的写法（清单里按它们拼的规则原先是给出的那个写法，现在只有不带前缀的），数据目录各处在给出的写法之外另补一份。
- @aalis/api-reach（破坏性）：`PathMatcher` 加一种 `{ under, rest }`：只看 `under` 这个目录与它下面的，`rest` 是对去掉 `under` 之后余下那一截的正则。清单与沙箱策略里原先把路径拼进 `pattern` 的规则（安装集里各包的构建产物与依赖、同一部署下别的实例的数据目录、数据目录里面再出现的 `.aalis`、装着落点的目录本身、git 目录里的落点、可写根下的 `node_modules`、批准过的落点）都改成这一种，自己按清单生成沙箱规则的要认它。`withRealRoots` 对按正则写的规则也补（原先只补以具体路径为根的规则）：例外里以具体路径给的、真实路径与写法不同时再加一项例外（安装集经符号链接给出、数据目录在它里面时，本实例数据目录里的文件按真实路径被当成同一部署下别的实例的数据目录，拒读；数据目录经符号链接给出、真实的那个自己叫 `.aalis` 时，整个数据目录按真实路径都算落点）；带 `under` 的另按那个目录的真实路径再加一份（`~/.config` 这类装着落点的目录链接出去时，它指向的那个目录本身也算落点）。
- @aalis/api-session-manager（破坏性）：`setExtraRoots` 的新值要在第一次等待之前改好（读了场所的附加目录、不等待就调它的，中间插不进别的改动），`addDir` 不记下重叠的目录靠这一点。替换实现照这个改。

### 工作区进会话协议与界面

会话管理里能登记、取消登记项目工作区，也能在工作区里建会话，会话协议与 WebUI 里原先没有入口：协议的建会话只收名字与父会话，列表里看不出一个会话属于哪个工作区。

- @aalis/api-session-protocol（破坏性）：新形状 `WorkspaceGroupSchema`（类型 `WorkspaceGroup`）：工作区的一组，带场所键 `key`、显示名 `name`、项目工作区登记的目录 `root`（默认工作区没有）与会话数 `sessions`（根会话记在它下面的会话树里的会话，含各级子会话与已归档的，即取消登记会删掉的数目）。`sessions/list` 的结果与 `sessions/changed` 各多一个必有的 `workspaces`：工作区的各组，默认工作区在前、其后按登记先后，不受分区、搜索与分页影响；自己实现协议服务端的要补上。`session/create` 加可选的 `workspace`（工作区的场所键），不与 `parentId` 同时给，没有这个工作区回 `not-found`。新方法 `workspace/add { path }`（经触及服务判目录后登记，不能用的回参数错误、消息是它给的原因，同一个目录已登记的回已有的那一组；触及服务不在时回 `unsupported`）、`workspace/remove { key }`（删掉它下面的全部会话树再删工作区记录，文件不动；默认工作区回参数错误；已经取消登记、删会话出了错时回内部错误）、`dirs/list { path? }`（列一个本机文件夹下的子文件夹，给界面逐层选目录）。功能位 `FeaturesSchema` 加 `workspaces`：触及服务在不在。工作区登记与取消登记之后推 `session/config/changed`（会话设置的层列表变了）。
- @aalis/plugin-session-server：实现上面这些；可选依赖加触及服务（`reach`），它上下线时推 `features/changed`。`dirs/list` 只交子文件夹的名字（不跟符号链接，不列点开头的与名字里带换行的），结果只到 owner 的客户端，不经拒读清单；登记时的目录校验照常挡住受保护的目录。
- @aalis/plugin-session-settings：可以设的各层（`layers()`，设置页「会话默认」照它列）里，工作区照 `listWorkspaces()` 的先后排（默认工作区最前，其后按登记先后），与会话列表里各组的先后一致；原先按场所键排，项目工作区的键是随机编号。
- @aalis/plugin-webui-client：左栏的「我的」换成「工作区」：一个工作区一组，默认工作区在最上，组可以折叠，组里有需要处理的会话时组头写出个数，组头有在这个工作区里新建会话的加号，同名的项目工作区在名字后面写出登记的目录里足以分开它们的那几段，项目工作区的「更多」里能取消登记（确认框写明会删掉的会话数，含已归档的与子会话，文件夹里的文件不动）。「工作区」标题行有「新建工作区」（触及服务在时才有）：路径框，加服务端逐层列出的本机文件夹。从组头的加号进的新会话页标题写「新会话 · 工作区名」，建在那个工作区里。搜索结果里 owner 的会话的出处由「我的」改为它所在工作区的名字（同名的带区分段）。搜索结果里各项的出处（工作区名、房间的组名、页面所属的插件名）最多占半行，写不下的省尾巴。各对话框的标题遇到不带空白的长串时折行，不再撑出框外。会话头部的副信息：同名的项目工作区带区分段，没有场所的根会话（空记录）原先不写、现在写默认工作区。插件前端拿到的会话列表与增量不带工作区的各组。
- @aalis/plugin-webui-client：会话页按 Esc 停止这一轮，模态对话框开着时一律不算（原先只看按键落在不在对话框里：在框里按下「添加」「取消登记」「保存」之后按钮不可用、焦点掉到页面上，这时按 Esc 想关框，停掉的却是正在看的会话那一轮，框也没关）。
- @aalis/plugin-webui-client：会话页按 Esc 停止这一轮不认按住不放的自动重复：按住 Esc 关掉对话框（或菜单、抽屉），后面的几下不再顺带停掉在跑的一轮。

### 工作区的主目录与附加目录

工作区的主目录与附加目录原先只有在这个工作区的某个会话里敲 `/dir status` 能看到、敲 `/dir add`、`/dir rm` 能改，界面里看不出一个工作区能写哪些目录，也没有地方增删附加目录；没有会话的工作区连敲指令的地方都没有。

- @aalis/api-reach（破坏性）：`ReachService` 加 `homeOf(place)`：场所的主目录，即场所的文件夹（窗口按窗口键的三段算，默认工作区是默认工作区目录，项目工作区是登记的目录），按此刻登记的工作区现算，文件夹不保证已经建出；窗口键拆不成三段、工作区对不上任何登记着的工作区时抛错。收场所，不收会话 id。自己实现触及服务的要补上这个方法。
- @aalis/plugin-reach：实现 `homeOf`。
- @aalis/api-session-protocol：工作区的一组（`WorkspaceGroup`）加可选的 `dirs { home, extra }`：主目录与附加目录（附加目录是真实路径，这个工作区里的会话共用），默认工作区那一组同样带，触及服务不在时没有。新方法 `workspace/dirs/add { key, path }`（交给触及服务的 `addDir`，不能用的回参数错误、消息是它给的原因）与 `workspace/dirs/remove { key, path }`（交给触及服务的 `removeDir`，没有对得上的回参数错误）：`key` 是工作区的场所键，触及服务不在回 `unsupported`，键不是登记着的工作区（含聊天窗口的键）、正在取消登记或等判目录的期间被取消登记的回 `not-found`；改了之后经 `sessions/changed` 推出最新的各组，没有会话的工作区也一样。
- @aalis/plugin-session-server：实现上面这些，附加目录的判、写、比都交给触及服务，与 `/dir add`、`/dir rm` 同一份；经指令改的同样推出最新的各组。触及服务上线或下线时，把各组经 `sessions/changed` 重推一遍（各组随之多出或少掉 `dirs`）。
- @aalis/plugin-webui-client：左栏每个工作区那一行的「更多」里多一项「目录」（这一组带 `dirs` 时才有，有附加目录时写「目录，另有 N 个附加目录」），项目工作区的「取消登记」在它后面；默认工作区那一行因此也有「更多」，两项都没有时不出。点开是写明工作区的「目录」对话框：主目录（只读）、附加目录（逐行移除，不另确认，文件不动；下面写明这个工作区里的会话共用这些目录）与添加（与「新建工作区」同一个路径框加文件夹列表，服务端回的原因写在框里、不关），移除没成的原因同样写在框里；请求回来没成时对话框关着的（没回就关掉了、没再打开）弹 Toast，又开着的仍写在框里；在途的增删按工作区记，换一个工作区打开不带着它。这一组不带 `dirs` 了或工作区取消登记了时对话框跟着关上；关掉之后焦点回到打开它的那一行的「更多」（它还在的话）。开着时被卸下的对话框（「目录」、附件预览、手机上的用量与后台日志）现在同样经 `close()` 关上，焦点回到打开它的元素。
- @aalis/plugin-webui-client：「更多」菜单开着时有焦点的那一项没了（手机上会话页的「后台 N」随任务数换字、项目工作区那一行的「目录」随触及服务下线消失），焦点放到菜单的第一项上；原先掉到页面上，这时按 Esc 想关菜单，停掉的却是在跑的一轮。

### 新消息进来的方式

一轮在跑时新来的话原先只有一种进法：叠进由真人消息开的那一轮，插不进的排到它之后，从不打断它。

- @aalis/plugin-agent：新的按会话设置项 `whileBusy`「新消息进来的方式」，只有 owner 能改：`join` 处理时追加（默认）、`queue` 结束后追加（不插进在跑的一轮，它结束后开下一轮）、`interrupt` 打断（新来的真人消息停下由真人消息开的、在跑的一轮，自己开下一轮，先排着的注入在它之后）。后两种只对这一轮开出之后才到的话起作用：先到而在触发判定里耽搁、到 agent 时这一轮已经开出的（网关打的到达序号不比开轮那一批大），不算新来的，照处理时追加的走法。打断与停止键、`/stop` 是同一条路：被停下的一轮不留回复、结局 `aborted`，历史里的停下标记写说这句话的人。设成打断的会话里谁的话都能打断；注入开的一轮不被打断，定时任务、通知这类带来源的注入不打断别的一轮。每条输入到时读一次。

### 指令也排队

指令原先在入站第一个相位当场执行：一轮在跑时敲的 `/mode` 夹在这一轮中间生效、回复插在中间，前一条消息还在触发判定里时后到的指令也抢在它前面。

- @aalis/plugin-commands：一个会话里的指令与消息按到的先后处理。指令等这个会话里排在它前面的都处理完（判完要不要回，交给了 agent 的在跑的一轮与排着的输入开的几轮都结束）才执行，要确认的到这时才问；它执行完之前后到的照常记进聊天记录、照常判，但不交给 agent，不插进在跑的一轮。等的期间会话被删了的不执行、不回话。不排队的只有 `/stop`。
- @aalis/api-commands：`CommandMeta` 加 `immediate`（不排队、当场执行），同名的几层按栈顶的声明。
- @aalis/plugin-agent：`/stop` 声明 `immediate`。
- @aalis/api-gateway（破坏性）：`InboundPhaseData` 加必填的 `preceding()`，给指令相位里处理掉这一条的一方在会话的入站先后里等前面的都处理完，交回会话是不是还是这一条到时的那一代；自己拼相位数据的一方要给它。
- @aalis/plugin-gateway：同一个会话的入站收录之后就排进会话的队，原先过了指令相位才排；指令相位里等着的一条（如等意图确认）挡着后到的交给 agent，原先不挡。
- @aalis/api-agent（破坏性）：`AgentService` 加必填的 `idle(sessionId)`：这个会话某一刻空闲（没有在跑的一轮、排着与待插入的，也没有按住期间交来、还没交进通道的）时落定。实现者要提供它。

### 会话里的一步：插件可以报自己正在做什么

带图的消息在识别期间界面上只显示她在忙，看不出在做什么；压缩有自己单独的一条进度事件，别的插件要显示进度只能各加各的事件、再改会话服务去认。

- @aalis/schema-message：新增事件 `session:step` 与负载 `SessionStepMessage { sessionId, stepId, kind, status, text }`：会话里要等上一阵的一步处理的进度。做这一步的一方在真的开始时报 `start`，等这次派发完再报一次 `done` 或 `error`，`text` 是给人看的一句。任何插件都可以报，没有订阅方时照常。
- @aalis/api-memory（破坏性）：删除事件 `session:compressing`。压缩的进度改经 `session:step` 报，`kind` 为 `compress`；监听旧事件的改听 `session:step` 并按 `kind` 取。
- @aalis/api-session-protocol：`notice` 条目加可选的 `step`：会话里的一步在做时为 `running`，做完、出错后为 `ended`，别的通知没有。
- @aalis/plugin-session-server：`session:step` 画成时间线上的一条通知，从开始推到结束，结束时换成结果那一句；在某一轮里、这一轮报出结局之前开始的算这一轮的条目，进行中的按开始的时刻排进快照。不再监听 `session:compressing`，压缩那一行的三句文字改由报的一方给。
- @aalis/plugin-media：一条消息第一次真的要等识别模型时报开始，处理完报结束（`kind` 为 `media`）：要等的只有图时写「正在识图」「识图完成」，另有语音或视频要等时写「正在识别附件」「附件识别完成」，要等的附件有没识别出来的时报出错。描述现成的、只留引用的、直通的、没有能用的识别模型的不报。
- @aalis/plugin-memory-summary：压缩进度改经 `session:step` 报，文字（「正在压缩对话」「对话已压缩」「压缩失败」）由本插件给。
- @aalis/plugin-webui-client：通知那一行转不转圈看条目的 `step`，刷新后从快照里来的进行中的一步同样转；会话里的一步不算她这一轮的产出（没有回复的一轮里只有它时照旧没有回滚、照旧并进「N 轮没有回复」）；这一轮从开轮的提问开始（它记进聊天记录之前这一轮可能已经有识别附件的那一行，房间里中间还可能夹进别人的话：那一行并到提问后面）；不在回合里的步骤不打断「N 轮没有回复」的合并。
- @aalis/plugin-workflow：不能当 `event` 触发源的名单里 `session:compressing` 换成 `session:step`。

### 消息一到就进这一轮，逐条处理是这一轮的第一步

agent 原先收到一条输入先逐条处理（`agent:input:before`：识别附件、读文件等），处理完才交给通道，逐条处理在一轮之外：先发一张图、紧接着说一句话时，话先开了这一轮，图识别完才插进来，模型第一次调用看不到图；图在识别的那段时间会话不算有一轮在跑，停止键与 `/stop` 停不了它。

- @aalis/api-agent（破坏性）：两条钩子的时机变了，类型不变。`agent:turn:before` 在这一轮开出时就触发，它的默认动作第一步等开轮那一批逐条处理完（`agent:input:before`）。会话空闲时开轮的那一条到这一步才开始处理：中间件放行之前看到的是还没处理的那一条，拦下这一轮时不处理它；待插入与排队的输入交给通道之后就开始处理：由排着的输入开的一轮，中间件可能看到已经处理完的，拦下也不撤回已经做的处理。`inputs` 的各项在处理完时换成处理后的那一条，被丢掉的撤出。`agent:input:before` 的默认动作不再等这条落定，放行即返回（原先 `next` 返回时这条已落定）；中间件不调 `next` 时这条从所在的一轮、待插入或排队里撤出，agent 不再为它另发流结束标记，开轮的一批全被丢掉时这一轮照被拦下收尾（照发这一轮的流结束标记）。
- 行为变化：@aalis/plugin-agent 收到一条输入就交给通道：会话空闲就当场开这一轮，有一轮在跑就照插入、排队或打断的规则走，交给通道的先后就是到 agent 的先后。开轮的一批先等都处理完，再按先后归档、调模型；待插入的处理完才在下一次调用模型之前取走，按交给通道的先后，前面一条还没处理完时后面处理完的也等它；排着的处理先做着，轮到它们开轮时同样先等这一批处理完。先发图再说一句：图开这一轮，话插进同一轮，第一次调用两条都看得到。逐条处理期间这一轮就是在跑的一轮：会话显示在跑，停止键（按回合 id）与 `/stop` 停得下它，这期间到的话照「新消息进来的方式」走。等的时间就是逐条处理的时间，没有另设时限。
- @aalis/api-agent：`agent:queue` 的列表多一类，类型不变。从排着或待插入进了一轮的输入原先进了一轮就移走，现在一直列到它记进聊天记录（由排着的输入开的一轮要等这一批都处理完才归档）。一轮在跑时先发图再说一句、两条一起开下一轮：话一直列在输入框上方，直到它记进聊天记录。
- 行为变化：@aalis/plugin-agent 停下逐条处理期间的一轮（停止键、`/stop`、打断、禁言、后台页的「全部停止」、停机）时，这一轮不调模型，已经开始的逐条处理照样做完，这一轮的输入带着处理结果按先后归档，再写停下标记、发回合结束，之后才开下一轮；禁言、全部停止与停机放掉的排着与待插入的同样等各自处理完，按交给通道的先后归档。清消息历史与删会话不等逐条处理：这一轮与放掉的输入都不归档，还在做的处理做完后结果作废。

### QQ 上同一个会话的入站按收到的先后交

- 行为变化：@aalis/plugin-adapter-onebot 把同一个会话里收到的事按收到的先后交出去，交给网关的入站（消息、戳一戳、群文件上传与各种申请）与只入档的通知（撤回、禁言、成员进出、管理员变动、加好友）排同一条队。以前各件各自做完就交：带附件的消息要等附件落盘，后收到的文字会先交出去、先拿到到达序号。现在后收到的排在它后面，到达序号与收到的先后一致，「结束后追加」与「打断」不再把先发的图当成后到的。
- 各件交之前的准备（附件落盘、展开合并转发、回查引用、取群名与昵称）仍然从收到时就开始、同时做，只有交出去这一步排队。后收到的一件要等前面几件备好；其中合并转发的展开要等模型识别媒体、写摘要，这期间这个会话后面收到的都等着。不同会话互不等待。
- 适配器停用时，排着的在关闭时、连接关掉之前交完（这时平台登记已撤回）：交之前向实现端查资料的请求随停用落定、不等回执，这一件带着已经备好的部分交出去；卡在本机的存储、记忆、存档读写上的等它们做完，等在后台写的转发原文落定也一样，适配器不另设上限（应用停机与重启由 `stopTimeoutSeconds` 兜住）。合并转发展开途中停用：以前这条消息的展开都不交出，现在没展开完的那一段留占位，同一条消息里已经展开完的段照常交出。
- @aalis/util-network-guard：`assertSafeHost` 与 `assertSafeUrl` 多一个可选的 `signal`，域名解析与它赛跑：解析取消不了，信号断开时不再等，以中止原因拒绝；已经断开的不解析。`safeFetch` 把 `init.signal` 交给每一跳的地址检查。原先域名解析挂住时，`safeFetch` 的超时与中止都要等系统解析器的超时才落定；经它下载的插件（如 QQ 适配器的附件下载），时限与停用现在也管到域名解析。

### 档位改成五档、按属性判

触及契约原先是四档（只读、修改确认、工作区、全权）：去掉修改确认，加关闭与隔离两档。

- @aalis/api-reach（破坏性）：`ACCESS_TIERS` 改成五档：关闭 `off`（没有本地效果）、只读、隔离 `isolated`（读与不问就能写都限在围栏、仓库的 git 目录与本会话临时区，命令在沙箱里跑、不认联网的设置，单条命令仍可申请）、工作区、全权。修改确认 `confirm`（命令在宿主上跑、每一次写与执行都问）去掉：只读档不问就能写的只有本会话临时区，别处的写与出沙箱的执行按越界策略问或拒。每一档的属性在 `TIER_TRAITS`（`TierTraits`：命令在哪跑、可读、不问就能写、命令联网）；五档的先后只是列出的次序，一档是不是每一项都不比另一档宽用 `tierWithin`（只读与隔离之间比不出，关闭档在每一档之内）；属性表与它的每一项都冻结，表没有原型。`ReachInput` 多一个必填的 `commandNetwork`（`CommandNetwork`：按档位、开、关）。`LocalReach` 的 `tier` 换成 `traits`，另加 `readRoots`（只有读限在围栏内的档位有）与 `commandNetwork`；它从接口改成按命令在哪跑分开的联合类型（`exec` 与 `traits` 对不上的写不出来），不能再用 `interface … extends LocalReach` 扩它。`ReachAskReason` 的 `{ kind: 'tier' }` 随修改确认档去掉，越界的目标加 `read-path`；越界策略为 `deny` 时要问的一律直接拒，不再有不受它管的一种。`SandboxPolicy` 加可选的 `readWithin`（有它时读默认拒、只放它列的根），`network` 按触及的 `commandNetwork` 与这条命令批准过没有。凭据的 `exec` 与 `processEnv` 改成按会话当时的设置现算（原先在签发时定，一次调用中途从命令在沙箱里跑的档位改到在宿主上跑的，取沙箱策略会抛错而 `exec` 还写着沙箱）；签发时没有本地效果的凭据在这次调用里一直没有。只读、工作区、全权三档各情形的判定不变。
- @aalis/plugin-reach：回给模型的拒绝原因按原因写，不带档位名。

### 档位、越界策略与命令联网按会话设

- @aalis/plugin-reach：档位（`tier`）、越界策略（`onBoundary`）与命令联网（`commandNetwork`）是本插件的三项按会话设置，只有 owner 能改；哪一层都没设时与原先固定的相同（工作区档、越界要问、联网按档位）。凭据每次判的时候按会话此刻的生效值现读，改了之后同一张凭据的下一次判定就按新的。子会话建立时照抄父会话此刻的三项，之后固定：父会话改了不变，子会话里也改不了。新增 `/mode`：不带参数列出这个会话的档位与五档的说明，`/mode <档位>` 改敲它的那个会话自己那一层，门槛与回执同 `/session.set`。会话设置与 `config` 加进必需依赖，会话设置不在时本插件不激活。
- @aalis/api-session-settings、@aalis/plugin-session-settings：按会话设的字段可以声明 `fixedInChild: true`（子会话里固定）：子会话建立时照抄父会话此刻的值，之后子会话那一层不收写入与清除（`setAs`、`/session.set`、`/session.reset`、协议与界面都改不了，回「<项>在子会话里固定：建立时照抄父会话的值，之后不能改」），子会话的一组行不列它。有父会话的会话都算子会话。
- @aalis/plugin-webui-client：输入框旁的快捷切换分这一行余下的宽度，各自最宽到自己的内容，放不下时长的先收窄；原先按各自的宽度一起收窄，短的值也会被挤成省略号。

### 指令的一行输入照主机系统终端的写法读

- 行为变化（破坏性）：@aalis/plugin-commands 拆一行指令时，引号与反斜杠照她运行所在的那台机器的系统读，两种系统各一套。macOS、Linux 上：双引号里的反斜杠只转义双引号与反斜杠（原先转义任何字符），单引号里全部原样（原先反斜杠也转义）；行尾单独的反斜杠原样（原先丢掉）。Windows 上：反斜杠是普通字符（`C:\proj` 原样，原先被吃掉），只有紧挨在双引号前面的一串两个算一个、剩单的一个把那个双引号变成普通字符；单引号是普通字符（原先成段）。
- 行为变化（破坏性）：引号开到行尾没有闭合的一行指令回一句报错，不执行（原先当作一直开到行尾、照常执行）。macOS、Linux 上参数里单独的一个撇号（`don't`）也算。没命中任何指令的一行照旧当普通消息。
- 行为变化（破坏性）：位置参数收完还多出来的词一律回「未知子指令或多余参数」，不执行（原先只有带子指令、有处理函数、自身不收位置参数的指令这样，其余指令丢掉多出来的词照常执行）。没有处理函数的分组后面写错的子指令名，原先回整段用法，现在同样回这一句。调用者用不了的指令，这一句里不带去看帮助的那半句。收余下全部内容的位置参数（`text`）不受影响。

### 一轮只认一个授权身份

一轮的输入照旧可以出自几个人（不同的人的话叠进同一轮，排着的一起开下一轮），一轮的权限只认一个身份：只有一个人的话时是他；几个人的话同在时不是其中任何一个人，是带他们当中最低等级的无主体，按人给的放行（权限组）不生效，要 owner 确认的产生不了审批。契约里的参与者列表换成单一身份。

- @aalis/api-authority（破坏性）：`ExecutionGuardContext` 与 `OriginTurn` 的 `participants`（`readonly UserIdentity[]`）换成 `actor: UserIdentity`（这一轮的授权身份，没有人的是账号为空串的无主体）。`UserIdentity` 加可选的 `level`：只有无主体带，是几个人的话同在的一轮里他们当中最低的等级，裁决按它；有账号的身份带了也不看。`AuthorityService` 加 `turnActorOf(identities)`：只有一个时就是它；几个都是同一个人（有账号且平台与账号字面相同，或都是 owner 的身份）时取先出现的，其余交出带最低等级的无主体，owner 高于任何等级，几个无主体也不算同一个人；替换实现要提供它。`originTurnOf` 的第二个参数由 `isOwner` 换成可选的权限服务选择（`Pick<ServiceSelection<AuthorityService>, 'present' | 'use'>`）：在场时授权身份是它的 `turnActorOf` 由各条输入的授权身份交出的；不在场时只比字面，几条都是有账号、平台与账号相同的同一个人时是他，否则是不带等级的无主体。删 `sameParticipant`；`Verdict` 去掉 `by`。新导出 `actorOf(message)`：一条输入的授权身份。
- @aalis/api-tools（破坏性）：`ToolCallContext` 与 `ToolCallRequest` 的 `participants` 换成 `actor`；删 `actingIdentity`。`approveFor(check)` 交给 `check` 的只有这次调用的 `actor`。
- @aalis/api-approval、@aalis/api-session-protocol（破坏性）：审批来源的 `participants` 换成 `actor`：`ApprovalOrigin.participants` 与审批对象的 `origin.participants` 都换成单一身份，审批审计的请求行（`state/audit/approvals.jsonl`）同改；`ApprovalOutcome` 的批准分支去掉 `by`。会话协议号升到 `0.4.0`（换字段是不兼容的修改）：报 `0.3.x` 的客户端连上来按版本不符断开，`@aalis/plugin-webui-client` 与 `@aalis/plugin-cli` 要与 `@aalis/plugin-session-server` 同批升级。
- @aalis/schema-message（破坏性）：`FromTurn.participants` 换成 `actor`（那次调用的授权身份）；`FromTurn.actor` 可带 `level`（同 `UserIdentity.level`）。
- @aalis/api-media（破坏性）：`MediaScopeCall.participants` 换成 `actor`。
- @aalis/plugin-agent：工具调用上下文的授权身份按 `originTurnOf` 由权限服务的 `turnActorOf` 取（权限服务不在时只比字面，不是同一个人的是不带等级的无主体），每批工具调用开始时现算：别人的话叠进来之后，后面的调用按带最低等级的无主体，已执行的不追溯。`/stop` 只有这一轮里说过话的人（进了这一轮的某条输入的授权身份）与 owner 能停，拒绝语改为「只有这一轮里说过话的人和 owner 能停」；几个人的话同在的那一轮派生的续做与子任务只有 owner 能停。
- @aalis/plugin-authority、@aalis/plugin-tools（破坏性）：守卫只判这一轮的授权身份，不再发「有人能做、有人做不了」的那种审批，取用判定（`approveFor`）也不出审批；删拒绝语「这一轮的参与者里没有人能做这件事」。批过的调用不再换成批的人，它派生的子任务、后台任务的结束通知、定时任务的创建者与编排的定义者都是这一轮的授权身份。plugin-authority 实现 `turnActorOf`，带等级的无主体按那个等级裁决，不属于任何权限组。
- @aalis/plugin-session-server（破坏性）：发起者能不能产生审批按 `canAnswer(origin.actor)` 判，不再看参与者里有没有能批的人；owner 的 IM 私聊只覆盖这一轮的授权身份就是它的审批。产生不了审批时回给模型的原因改为「这一轮不是 owner 亲手发起、只有她的话的一轮，要 owner 确认的操作不能执行」。

### 取别的会话的东西只按范围判

一个会话取别的会话的东西（历史、最近消息、媒体、转发记录）只按范围（本会话、同平台、全部）判，不看是谁要取：按目标的三个开关与「取调用者与她的私聊不用开关」的豁免删掉。三个开关只管经这条规则的取用（点名去取与跨会话历史的被动注入）：向量召回默认全部打通、用户档案不按来处过滤，都不经它，私聊里的内容照样会进群里的一轮；豁免让取用的每条路径都要带着这一轮是谁，把能不能过会话的界与谁有权做什么缠在一起。

- @aalis/api-session-manager（破坏性）：`SessionManagerService.canTake(currentId, targetId)` 与 `takeFrom(sessionManager, currentId, targetId)` 去掉 `principal` 参数。规则依次是：同一会话或同一棵会话树放行；任一边的根会话判不出拒绝；按当前会话的范围，本会话拒绝、同平台要两边根会话的平台相等、全部放行。替换实现照这条实现。`oneToOneWith` 去掉第四个参数 `isOwner`，`principal` 必填。
- @aalis/plugin-session-manager（破坏性）：删按会话字段 `takeOtherGroups`（读别的群）、`takeOthersPrivate`（读别人的私聊）、`takeCrossBot`（跨机器人账号），会话设置的高级区少这三项；拒绝的原因只剩范围的两句（限于本会话、限于同平台）与判不出的一句。配置文件里本插件一段留着的这三个键，宿主启动与热重载时按 schema 裁掉、记一条告警并写回文件；平台档、平台类型档、场所与本会话层留着的值不生效、不告警，经设置的管理面也清不掉（回「不能按会话设」）。
- 行为变化：同平台内不分群与私聊，范围是同平台时，群里的一轮能取同平台别的群与任何一对一窗口（别人的私聊、owner 与她的私聊）里的东西，谁能让她去取由各工具自己的门槛管；跨会话历史的被动注入不再略过私聊，范围允许的会话都带；同一平台的几个机器人账号之间不再隔开。`onebot_recall_self` 同样只按范围判目标会话：开了 `onebot-group` 分组的群里，群成员能让她撤回同平台任何私聊里她最近发的消息，结果带回那几条的预览。IM 房间在同平台档下照旧取不到 WebUI、终端的会话；范围是全部时，取 owner 的 WebUI、终端与项目会话不再另要开关。WebUI 会话之间、终端会话之间（含项目会话与它们的子任务）默认互相取得到，跨会话历史的被动注入从不带变成也带。向量记忆的召回与关系图照旧不经这条规则。
- @aalis/plugin-tool-session、@aalis/plugin-tool-onebot、@aalis/plugin-memory-history、@aalis/plugin-image-sender、@aalis/plugin-media、@aalis/api-media：取别的会话的判定不再用到身份，工具照旧经工具调用上下文的 `approveFor` 交出（`session_get_history`、`onebot_get_session_history`、`onebot_get_msg`、`onebot_recall_self`、`onebot_get_forward_msg`、`send_attachment`、`analyze_image`）；`recent_messages` 与被动注入同一种判法。`mediaScopeOf` 里本机文件那一半照旧按授权身份判。给模型的工具说明里「默认不读别人的私聊」改为「默认同平台」，`send_attachment`、`analyze_image` 的说明与过不了判据时的回话里「取用范围与开关」改为「取用范围」。

### 权限声明：门槛与确认

每个工具与指令声明门槛（等级数，或只有 owner）与要不要确认；工具另可声明范围内门槛（动作落在会话的围栏内时改用它，由判定得出；判定不在时按普通门槛，眼下还没有判定，一律按普通门槛）。没写声明的按 2 级、要确认，原先按 0 级、不确认。风险档、可见性、确认的两个取值与免确认清单都删掉。

- @aalis/api-authority（破坏性）：删 `CapabilityVisibility`、`CapabilityConfirm`、`CapabilityRisk`、`CapabilityPolicyDecl`、`RISK_DEFAULTS`、`capabilityMinLevel`、`riskDefaults`、`resolveCapabilityPolicy`、`RESTRICTED_LEVEL`。加 `Threshold`（等级数或 `'owner'`）、`OperationPolicy`（`level`、可选的 `inScope`、`confirm`）、`UNDECLARED_POLICY`（2 级、要确认）与 `thresholdRank`（只有 owner 排在任何等级之上）。`ExecutionGuardContext` 的 `visibility`、`risk`、`confirm` 换成 `policy`（插件声明的值）；`AuthorizeRequest` 的 `visibility`、`risk`、`minLevel` 换成 `level: Threshold`；`meetsLevel` 收 `Threshold`。宿主配置 `authorityOverrides` 每项由一个数换成 `{ level?, inScope?, confirm? }`：写了的项代替插件的声明，没写的照声明，写坏的项不算；确认的覆盖不分人、对所有会话生效。删宿主配置 `confirmOverrides` 与 `restrictedPolicy`（免确认白名单、它的通配与时长）。
- @aalis/api-tools（破坏性）：`RegisteredTool` 的 `visibility`、`risk`、`confirm` 换成 `policy?: OperationPolicy`；`getAll()` 交出的每个工具带生效前的声明 `policy`（没写的按 `UNDECLARED_POLICY`），不再带那三个字段。
- @aalis/api-commands（破坏性）：`CommandMeta` 的 `visibility`、`risk`、`confirm` 换成 `policy?: CommandPolicy`（`level`、`confirm`，指令没有范围内门槛）；点路径上各层写了的取最严（门槛取高、确认取或），一路都没写的按 `UNDECLARED_POLICY`，`Command.policy` 是取完的结果。`ExecutionInput` 加必填的 `actor`（授权身份），`platform`、`userId` 改为会话的平台与物理发言者，原先是授权身份的；`CommandArgv.session` 同加 `actor`。
- @aalis/plugin-authority（破坏性）：守卫按插件的声明叠上 `authorityOverrides` 判：门槛不够的拒；要确认的工具出只有 owner 能批的审批卡，指令当面问发出者，注入的指令问不到就拒；`skipConfirm` 只在授权身份是 owner 时免确认。权限页「操作门槛」按插件分组，详情列插件的声明与生效的声明（普通门槛、范围内门槛、确认），每个操作只改得了它生效的项（工具改普通门槛、范围内门槛与确认，指令改门槛与确认，设置项只改门槛）、留空按插件的声明，整组设门槛只改普通门槛；「禁用与免确认」标签改名「禁用」，只管 `deniedCapabilities`。`/level`、`/perm` 声明只有 owner，别人敲的拒绝语随守卫，原先是「只有 owner 可管理权限」。
- @aalis/plugin-tools、@aalis/plugin-commands（破坏性）：没写声明的工具与指令按 2 级、要确认，没有权限插件时按失败关闭拒绝。`/shutdown`、`/restart` 先说的那一句发到会话自己的平台，原先发到执行身份的平台（注入的指令两者不同时发不进会话）。
- 行为变化（破坏性）：第一方的工具与指令逐个写明声明，照原先的生效值，下面几组除外：
  - 碰本机的工具普通门槛只有 owner：读写文件（`file_*`、`cd`）、`exec`、office 的读写（各 `*_save`、`doc_add_image`、`ppt_add_image`、`pdf_convert`）、`send_attachment`、`analyze_image` 另有范围内门槛 0；`http_download`、`env_get`、`run_python`、`run_javascript`、技能的写入与删除（`skill_create`、`skill_update`、`skill_add_file`、`skill_delete`、`skill_remove_file`）、`workflow_define`、`mcp_set_server_enabled` 没有。原先 `cd`、office、`send_attachment`、`analyze_image` 0 级，文件的读与枚举、技能的写入 1 级，文件的写、`exec`、下载、读环境变量、跑代码、技能的删除、工作流定义、开关 MCP 服务器 2 级。确认照原先的。
  - 子任务的建、追问、删、改设置，工作流的定义、跑、删，定时任务的建、删、停、启，`background_stop`：只有 owner、要确认，原先 2 级、要确认。
  - `http_request`、`system_info`：2 级、不确认，原先 0 级。
  - 取别的会话的工具普通门槛只有 owner，范围内门槛：`session_get_history`、`onebot_get_session_history`、`recent_messages`、`memory_recall` 1，`onebot_get_msg`、`onebot_get_forward_msg`、`onebot_recall_self` 0；原先只有一个门槛，前四个里 `onebot_get_session_history` 0 级、其余 1 级，后三个 0 级。
  - `/dir add`、`/dir rm` 只有 owner，原先 2 级。
- @aalis/plugin-mcp-client（破坏性）：桥接进来的工具按服务器配的档次换算成门槛（`public` 0、`sensitive` 1、`restricted` 2、`auto` 按注解：自称只读且没有破坏提示 1，否则 2），一律要确认，owner 可在权限页逐个关掉；原先只有门槛、不确认。配置的档次字段仍叫 `visibility`。
- @aalis/plugin-mcp-server（破坏性）：配置 `allowRestricted` 换成 `maxLevel`（整数，不小于 0，缺省 0）：普通门槛是数且不高于它的工具才暴露，只有 owner 的一律不暴露。缺省时暴露的仍是 0 级的工具；原先 `allowRestricted` 为真时全部暴露，现在碰本机的工具不再暴露。
- @aalis/plugin-agent、@aalis/plugin-reach、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-maimai：`/stop`、`/mode` 写设置的身份、`/profile` 与 `/profile clear` 的「自己」、`/relation forget-me`、`/maimai` 认绑定的「你」都按指令的授权身份。按平台取的设置层（`/session`、`/mode` 列出的值）与 `/profile forget` 里不带平台的目标按会话的平台，原先按授权身份的平台（注入的指令两者可能不同）。
- create-aalis-plugin：生成的工具与指令示例都写 `policy: { level: 0, confirm: false }`（谁都能用、不确认；没写的会按 2 级、要确认）。

### 触及只看档位，三样保护改成要问

触及不再看这一轮是谁，只看会话的档位；谁能做交给门槛。

- @aalis/api-reach（破坏性）：删 `ReachPrincipal` 与 `ReachInput.principal`：关闭档没有本地效果，其余四档有，原先这一轮的主体不是 owner 的一律没有。没有本地效果的触及是冻结的 `NO_LOCAL_EFFECT`（`{ exec: 'none' }`），联网也拒，原先联网放行。全权档判定一律放行，写宿主控制面、读拒读清单也放行，写落点不再带 `landing`（放行的判定去掉这一项）。只读、隔离、工作区三档里，写宿主控制面、读拒读清单里的东西（本会话临时区除外）、写落点都要问，`ReachAskReason` 加 `control-plane` 与 `deny-read`，原先前两样直接拒、不可申请；越界策略为拒时照样直接拒。写拒读清单里的路径与读它同样要问，排在落点与可写的根之前，原先按写判（围栏里的 `.env` 不问就能写）。`ReachDecision` 的拒只剩 `no-local-effect` 与 `boundary-policy`。`ReachRequest` 的联网去掉 `via`，只表示命令要联网。沙箱策略的 `writeDeny` 加上拒读清单（本会话临时区除外），沙箱里的命令写不了拒读清单里的路径。
- @aalis/plugin-reach：不再依赖权限服务（从可选依赖里去掉 `authority`）。别人发起的一轮与 owner 的一样按档位有本地效果。回给模型的话：三样保护写明要 owner 批准、这里没有可用的审批，不再写不可申请；不挂在会话树上的子会话写明找不到根会话。

### 门槛不够也能请人批，审批卡写明谁要、要谁批、为什么

人亲手发起的一轮里，工具门槛不够或要确认时出一张审批卡：要确认的请 owner 批，只是门槛不够的请够门槛的人批。调用里要写原因，卡上写明谁要的、要什么人批与原因。

- @aalis/plugin-authority（破坏性）：守卫依次判硬禁与封禁（拒、不出卡）、门槛、要不要确认，门槛过了、不用确认的放行，其余指令拒或当面问发出者，工具出卡或拒。门槛不够的工具调用不再直接拒，出卡请够门槛的人批（批的那一刻按等级算）；要确认的只有 owner 能批，这一轮是谁都出，原先只有 owner 自己的一轮能产生审批。出卡前依次要：这一轮是人亲手发起的；要 owner 确认的，这一轮不是几个人的话同在；会话的越界策略不是直接拒绝；审批服务在；调用写了原因。缺一条拒，回的话先写要什么、再写出不了卡的原因，没写原因的附上照这次调用填好的写法。会话在全权档时声明要确认的操作不问，门槛照旧。卡在等时会话的档位或越界策略变了（`session-settings:changed` 之后与 host-config 的 `watch` 通知之后重读），撤掉这张。新增可选依赖 `reach`，触及不在时确认照问、越界策略按问。
- @aalis/plugin-tools（破坏性）：按声明可能要人批的工具（门槛高于默认等级，或声明了确认，没写声明的也算）发给模型的参数表补 `_approval`（`{ reason }`，`reason` 必填）。任何调用里的这一项都先取出，写法不对回正确写法、不执行；原因交给守卫，不交给处理函数，也不进审批卡的参数。参数表里自己有 `_approval` 的工具登记不生效，记 warn 并在「需要处理」里列出，为此新增可选依赖 `webui`（`@aalis/plugin-webui-server`）。
- @aalis/api-authority（破坏性）：`ExecutionGuardContext` 加 `reason`。`OriginKind` 从 @aalis/api-approval 挪到本包，本包不再依赖 @aalis/api-approval。
- @aalis/api-approval、@aalis/api-session-protocol（破坏性）：审批请求与审批对象加 `approver`（几级以上或 `'owner'`）与 `reason`；`origin` 只剩 `actor`，去掉 `kind`；请求去掉 `ownerOnly`，加可选的 `stale`（断开时按撤销结算）。结算来源去掉 `ineligible` 与 `rate-limit`，加 `settings-changed`；历史里存过前两种的工具卡不再显示那次结算。`AttendScope` 只剩 `{ window }`（必填），去掉 `selfId`。这一轮的那个人（`origin.actor`）应答拒绝算撤掉自己这张，不要求他能批。审计的请求行加 `approver` 与 `reason`。
- @aalis/plugin-session-server（破坏性）：审批服务不再判这一轮能不能产生审批，由发起方判；去掉频率上限。等待由 300 秒改为 60 秒。限定了窗口的接入覆盖根会话是这个窗口的审批，不论要什么人批。
- @aalis/plugin-chat-approval（破坏性）：只剩聊天窗口一种接入，群与私聊同一条规则：这个窗口发起的审批发在这个窗口，能批的人引用回复即结；owner 私聊按机器人账号收卡、卡上的来源一行去掉，别的窗口发起的不再转到 owner 的私聊。卡上写工具、谁要的、要什么人批、原因。不再依赖 @aalis/api-authority 与 @aalis/api-platform。
- @aalis/api-reach：加 `confirmsIn(tier)`（命令在宿主上跑的档位不问确认）与 `ReachService.boundaryOf(sessionId, platform)`（会话此刻的档位与越界策略）；@aalis/plugin-reach 实现后者。
- @aalis/plugin-webui-client：审批卡在标题下加两行：谁要的与要什么人批、调用写的原因；结算的那一句加「已撤销 · 会话的档位或越界策略变了」。
- @aalis/cli：终端的审批卡在事实之前加三行：谁要的、要什么人批、调用写的原因。

### 取别的会话的东西按在不在范围内选门槛，范围外的请人批

取别的会话的东西（读历史、取消息与转发、撤回自己在别处说的话、发与看别的会话的媒体）不再按取用范围直接拒：要取的全部在范围内（有主人的，这一轮的人就是主人；没主人的，在取用范围内）按范围内门槛，否则按普通门槛，不够就照上一节出卡；范围外的都属于同一个私聊对方时，他本人也能批。判不出来历的照旧拒。按条过滤的搜索（`recent_messages`、`memory_recall`）不出卡，查到的记录逐条只给对这一轮的人在范围内的，范围外的只给够工具普通门槛的人。

- @aalis/api-session-manager（破坏性）：`canTake` 与 `takeFrom` 对判得出来历的回 `{ ok: true, inRange, holder? }`：`inRange` 是在不在取用范围内，`holder` 是东西的主人（声明为一对一的 IM 窗口为对端，没有聊天窗口的 owner 的面为 `'owner'`，群、内部会话与同一棵会话树里的没有）；判不出来历的照旧回 `{ ok: false, reason }`，范围外的不再是拒。自己实现会话管理的照此实现。
- @aalis/plugin-session-manager：照上一条实现，字典去掉范围外的两句拒绝；会话设置里取用范围那一项的说明改成按新的意思写。
- @aalis/api-authority（破坏性）：加 `Judgment` 与 `withinScope(actor, judgment)`；`ExecutionGuardContext` 的 `check` 换成 `judgments`（这次调用要取的全部目标的判定）。
- @aalis/api-tools（破坏性）：`approveFor` 改收判定的列表，原先收按身份判的函数。新增 `RegisteredTool.touches`（这个工具碰哪些范围，按「对象:动作」写的非空列表，`getAll()` 带上它）：声明了的工具执行器不在处理函数之前过守卫，处理函数在取之前调一次 `approveFor`，交这次要取的全部目标的判定，不取别的会话的东西的交空列表。
- @aalis/plugin-tools（破坏性）：`approveFor` 一律经守卫，原先调用不在回合里或已转后台时直接按函数判；守卫不在时判定里有拒的照样拒，其余按声明判，同处理函数之前的那一道。声明了 `touches` 的可转后台工具，判定交完、守卫回来之前不转后台（要求立即转后台的也一样），让出时限从判定过了算起；没交判定就结束的与判定没过的在前台回。
- @aalis/plugin-authority（破坏性）：守卫收到取用判定时，有判不出来历的按它的原因拒、不出卡；全部在范围内且声明了范围内门槛的按范围内门槛，否则按普通门槛；出卡时范围外的都属于同一个主人、又不是 owner 的，卡上带着他，他本人也能批。原先取用判定代替等级裁决、不出卡。
- @aalis/api-approval、@aalis/api-session-protocol：审批请求与审批对象加可选的 `holder`（东西的主人，也能批）；@aalis/plugin-session-server 照带，审计的请求行照记。
- @aalis/plugin-webui-client、@aalis/plugin-chat-approval、@aalis/cli：卡上「要什么人批」后面写「或来源私聊的对方 平台:账号」。
- @aalis/plugin-tool-session、@aalis/plugin-tool-onebot、@aalis/api-session-history：`session_get_history`、`onebot_get_session_history`、`onebot_get_msg`、`onebot_get_forward_msg`、`onebot_recall_self` 声明 `touches`（读别的会话 `session:read`；`onebot_recall_self` 另有操作 `session:operate`），把判定交给 `approveFor`；`onebot_get_forward_msg` 在收到这条转发的几处里挑一处交，对这一轮的人在范围内的优先，其次判得出来历的第一处。@aalis/plugin-tool-onebot 新增依赖 @aalis/api-authority。
- @aalis/api-media（破坏性）：`mediaInScope` 改回能取时还要过取用判定的会话（没有的是空列表）、不能取时没有；`MediaScopeDeps` 去掉 `take`，`local` 改成同步。`mediaScopeOf` 不再收 `approveFor`，回这次要过的取用判定，本机文件按这次调用的授权身份当场判。
- @aalis/plugin-image-sender、@aalis/plugin-media：`send_attachment`、`analyze_image` 声明 `touches`（`session:read` 与 `local:read`），把判定交给 `approveFor`（网址与 data URI 交空列表），过了才读；`approveFor` 拒绝时回它给的原因。过不了媒体判据时回的那句去掉「别的会话的媒体按这个会话的取用范围」，写明会话媒体目录里认不出是哪个会话的也不能。她回复里的媒体标记只转在取用范围内的，行为不变。
- @aalis/plugin-memory-history、@aalis/plugin-memory-vector：`recent_messages` 与 `memory_recall` 声明 `touches: ['session:read']`：交空列表，按范围内门槛过守卫（1 级起调得了，原先只有 owner）；查到的记录逐条按所在的会话取判定，判不出来历的不给，对这一轮的人在范围内的照给，范围外的只在这个人够工具的普通门槛时给（经权限服务的 `authorize`，它不在时不给）。`memory_recall` 原先不经取用规则，现在先按 `crossSessionMode` 收窄、再逐条过它，会话管理不在时只给本会话的命中。跨会话历史的被动注入只取在取用范围内的，行为不变。两个插件新增依赖 @aalis/api-authority。

### 碰本机的判定交给权限守卫

碰本机的目标与取别的会话的东西用同一种判定交给权限守卫：要问的一项（读围栏外的路径、写受保护的路径、在沙箱外执行等）要 owner 批，卡上写申请的项。文件工具还没有接上，行为在接上之后才变。

- @aalis/api-authority：`Judgment` 的放行一支加可选的 `ask`（要 owner 确认的这一项与原因）。
- @aalis/plugin-authority：守卫收到带 `ask` 的判定一律要 owner 确认、只有 owner 能批（全权档与受信来源也不免），审批请求带上各项（`asks`），审计的规则写「判定要问：」接各项。
- @aalis/api-approval、@aalis/api-session-protocol：审批请求与审批对象加可选的 `asks`（申请的项）。@aalis/plugin-session-server 照带。
- @aalis/plugin-webui-client、@aalis/cli、@aalis/plugin-chat-approval：审批卡在原因之后写申请的项，各项以「；」相接。
- @aalis/api-reach（破坏性）：`ReachCredential.require` 改收这次调用要碰的全部目标与可选的 `approve`（工具传调用上下文的 `approveFor`）：有拒的回第一个拒的话；其余换成判定一起交给它，`inRange` 为在不在围栏内，要问的带 `ask`；准了的要问的路径记作这次调用批过的一次性目标。`allows` 改为异步，认批过的目标（批的那一个路径；批过读的，它下面只是范围外读的也认）。两个都先把路径取规整后的真实路径。`ReachRequest` 的读写加 `whole`（整个换掉这个路径：改名、删除、移走的两端），它是宿主控制面某条以具体路径为根的规则的根或上级时按宿主控制面问。`ReachDecision` 的拒加 `by-id-path`：macOS 上 `/.vol`、`/.resolve` 下的路径判不出是哪个路径，读写一律拒。`protectedLists` 把布局里的 `state`、`logs`、`cache`、`run`（宿主控制面）与 `state`、`cache`、`run`、`tmp`（拒读清单）各单列一条，链接到别处时按真实路径补上。
- @aalis/plugin-reach：照上一条实现凭据，路径经 `realOf` 规整。窗口的文件夹、默认工作区与本会话临时区按 `places`、`workspace`、`tmp` 在激活时取的真实路径算；运行中被换成指到别处的链接时围栏不跟过去。

### 文件工具改用本机真实路径并经判定，检查点按真实路径记

文件工具、`cd` 与 `exec` 改用本机的真实路径：相对路径接在会话的当前目录后，一次调用要碰的全部目标一起交触及的判定，过了经存储的本机文件视图读写。存储加本机文件视图，按一张触及凭据读写，每次操作按凭据再核一次；检查点只记经它的改动，按真实路径记，回滚经回滚方的凭据写回。

- @aalis/api-storage：加本机文件视图 `StorageService.local?(credential)`，交出 `LocalFiles`（`list`、`stat`、`readFile`、`createReadStream`、`writeFile`、`move`、`mkdir`、`delete`）：收绝对路径，结果与交回的路径是真实路径；不带品牌符号的凭据抛错。插件目录视图（`own`、`content`）不带它。
- @aalis/plugin-storage-local（行为变化）：实现本机文件视图：读取跟随链接取真实路径后按凭据判；写、移动、删除与建目录取上级的真实路径接上最后一段再判，写的目标是链接时拒，移动的两端与删除按整个换掉判；列目录不列读不得的项。写前快照只在本机文件视图里做，存储地址的 `writeFile`、`rename`、`move`、`delete` 不再交检查点。
- @aalis/api-reach：`ReachCredential.allows` 加第三个参数 `whole`（整个换掉这个路径）。@aalis/plugin-reach 照实现。
- @aalis/api-checkpoint（破坏性）：`beforeMutate` 收真实路径（参数 `path`、`toPath`）；`rollback`、`rollbackWithChat` 加参数 `credential`；`RollbackResult` 的 `errors`、`alsoChangedBy` 里的 `uri` 改名 `path`。
- @aalis/plugin-checkpoint（破坏性）：按真实路径记，数据目录的 `tmp` 下不记（移动要两端都在它下面）、其余都记，不再按存储根的种类判（原先 data、pluginData、tmp、cache、logs、self 这几种根下的不记）。回滚经交来的凭据开的本机文件视图写回，写不了的（如会话改成关闭本机读写的档位之后）报进 `errors`；没给凭据、或存储没有本机文件视图时，每一条都报进 `errors`，文件不动。清单的字段改成 `path`、`toPath`，改动之前记下的回合回滚不了。
- @aalis/api-session-protocol（破坏性）：`turn/rewind` 结果的 `errors`、`alsoChangedBy` 里的 `uri` 改名 `path`。
- @aalis/plugin-session-server：`turn/rewind` 按发起回滚的那条连接（入口平台与身份）经触及服务签发凭据交给检查点，触及不在时不给。@aalis/plugin-webui-client 照新字段名显示回滚结果。
- @aalis/plugin-tool-system（破坏性）：必需触及服务与会话管理。文件工具（`file_read`、`file_write`、`file_move`、`file_mkdir`、`file_edit`、`file_append`、`file_delete`、`file_list`、`file_info`、`file_search`、`file_tree`）收绝对路径或相对当前目录的路径，不再收存储地址；当前目录是会话字段 `currentDir`，没有时是场所的主目录。各工具声明 `touches`（读的 `local:read`，写的 `local:write`），要碰的全部目标一起交判定（移动的两端一张卡），写删类不再声明确认（问不问只看档位与判定）；结果里的 `uri` 改成 `path`（真实路径），`file_list` 不再有 `root`。列目录、目录树与搜索不带出读不得的（拒读清单里的 `.env` 等）。`cd` 按读那个目录判、写会话的当前目录；`cwd` 回当前目录与主目录，不再列存储根；`exec` 在当前目录里执行，参数 `cwd` 收本机路径；`system_info` 不再带 `cwd`。删配置项 `workingDirectory` 与 `file.allowedRoots`。
- @aalis/plugin-reach：聊天窗口的文件夹在有本地效果的调用第一次签发凭据时建（一段转义后超过文件名上限时签发抛错）；经 `agent:prompt` 给模型档位、主目录、附加目录与当前目录几行。

### 其余碰本机的工具改用真实路径并经判定

下载与 office 的读写同文件工具一样用本机的真实路径：相对路径接在会话的当前目录后，要碰的目标交触及的判定，过了经存储的本机文件视图读写。

- @aalis/api-reach（破坏性）：`ReachCredential` 加 `cwd`（当前目录：会话的 `currentDir`，没有时是 `home`；没有本地效果的不带）与 `at`（模型给的路径取规整后的绝对路径，相对的接在 `cwd` 后）；`forCall` 收的入口平台可以缺省，按 `'unknown'` 读，与执行器交给守卫的写法相同。自己实现触及服务的照此实现。@aalis/plugin-reach 照实现。
- @aalis/api-storage：业务层上的 `local` 恒定义，选中的那一家不支持时调用本身抛错；加 `localCall`：碰本机的工具按一次调用签发凭据，要碰的全部目标一起交判定，过了开本机文件视图。
- @aalis/plugin-tool-system（破坏性）：`http_download` 的 `savePath` 收绝对路径或相对当前目录的路径，不再收存储地址；下载之前按写交判定（声明 `touches: ['local:write', 'local:network']`），经本机文件视图写（进检查点），回写入的真实路径；去掉「只许写 workspace、tmp」。存储不在时报服务不可用。
- @aalis/plugin-office（破坏性）：必需触及服务；删配置项 `outputDir`。保存时文件名接在当前目录后（也可以是绝对路径），按写交判定、经本机文件视图写，结果里的 `path` 是真实路径；`doc_add_image`、`ppt_add_image` 的本机来源按读交判定，不再收存储地址；`pdf_convert` 的 `inputPath`、`outputDir` 收本机路径，读输入与写输出目录一起交判定。这几个工具声明 `touches`（保存 `local:write`；插图 `local:read` 与 `local:network`；`pdf_convert` 是命令、读写与联网），原有的在围栏内 0 级门槛随之生效。

### 发文件、看图与回复里的媒体标记改用真实路径

发附件、看图与回复里的媒体标记碰本机文件时同文件工具一样写真实路径、经触及的判定；存储地址只认会话里的媒体。绘图与截图结果里的地址统一叫 `ref`。

- @aalis/api-media（破坏性）：媒体判据只认会话媒体目录里的，不在任何会话媒体目录下的存储地址一律不能取。删 `localFileInScope`、`LocalFileDeps` 与 `MediaScopeDeps.local`；`MediaScopeCall` 只剩 `sessionId`；`mediaScopeOf` 的服务不再收 `authority`。不再依赖 @aalis/api-authority。
- @aalis/api-authority（破坏性）：`AuthorityService` 删 `principalOf`。@aalis/plugin-authority 照删。
- @aalis/api-storage（破坏性）：`localCall` 的 `approveFor` 改为必填。
- @aalis/plugin-image-sender（破坏性）：`send_attachment` 的来源改成 `url`、`ref`、`path` 三选一。`ref` 收会话里的媒体引用，原 `storage_uri` 与 `history_ref` 合并到它。`path` 收本机文件的绝对路径或相对当前目录的路径，按读交判定，过了读出（最多 100 MiB）、核文件头，拷进调用所在会话的会话媒体（写入方 `send`）再发；发出的附件、记进历史的与结果里的 `sent.ref` 都是拷贝的存储地址，`sent.via` 取 `url`、`ref`、`path`。回复里本机路径的媒体标记（不是网址、存储地址，也不带别的协议名；盘符路径算）按回复所在那一轮签发凭据、按读判，出不了卡：判定没有要问的、且这一轮的授权身份够门槛（都在围栏内 0 级，否则只有 owner）才拷进目标会话的会话媒体、转成附件。`memory:clear` 清这些拷贝，登记清理类型 `image`、`audio`、`video`。可选依赖加触及服务与贡献点。
- @aalis/plugin-media（破坏性）：`analyze_image` 的 `image` 只收会话里的媒体引用、网址与 data URI，不再把相对路径当工作区里的路径；本机文件用新参数 `path`（绝对，或相对当前目录），按读交判定。可选依赖加触及服务，不再用权限服务。
- @aalis/plugin-draw、@aalis/plugin-tool-browser（破坏性）：`draw_image`、`draw_animation` 结果里的 `uri` 与 `browser_screenshot` 结果里的 `storage_uri` 改名 `ref`。

### 改本应用自己的几样与读环境变量经判定

技能的写入与删除、编排定义的写与删、开关 MCP 服务器与读环境变量改为先交触及的判定；触及不在时这些工具不可用。

- @aalis/api-reach（破坏性）：`ReachRequest` 加 `{ effect: 'read'; env: true }`（读本进程的环境变量），`judgeReach` 判它与读拒读清单里的同样问（`deny-read`）。自己实现触及服务的照此实现。
- @aalis/plugin-reach：照上一条实现；读环境变量不算在围栏内，审批卡上写「读环境变量」。
- @aalis/plugin-tool-system：`env_get` 声明 `touches: ['local:read']`，读之前交判定：全权档放行，其余档要问，关闭档拒。
- @aalis/plugin-skills（破坏性）：写入与删除的五个工具声明 `touches: ['local:write']`，写之前按技能目录的真实路径交判定（删除整个技能按整个换掉判；技能目录在内容目录里，是落点：全权档放行，其余档要问，关闭档拒）；`skill_delete` 与 `skill_remove_file` 不再另要确认。`SkillDefinition` 加 `path`（技能目录的真实路径），设置页的「位置」、注入的附属资源清单与目录删不掉时的报错写它，不再写存储地址；资源清单里 `scripts/` 的提示改成可用 `exec` 执行。新建时目录已存在的报错改成「技能目录 <目录名> 已存在」。可选依赖加触及服务。
- @aalis/plugin-workflow：`workflow_define`、`workflow_remove` 声明 `touches: ['local:write']`，写、删之前按编排定义的 id 交判定（编排定义不在围栏里：全权档与工作区档放行，只读档与隔离档按范围外写判，关闭档拒），照旧只有 owner、要确认。可选依赖加触及服务。
- @aalis/plugin-mcp-client：`mcp_set_server_enabled` 声明 `touches: ['local:write']`，改之前按写主配置文件交判定（宿主控制面：全权档放行，其余档要问，关闭档拒），没有变化的不交。可选依赖加触及服务。

### 取文件

收到的文件留在原处，要用时由新工具取进本机。

- @aalis/plugin-tool-system：加 `file_take`（文件工具，`system` 组），把会话里收到的文件（`ref` 写会话里的文件引用）写到 `path`（必填，绝对或相对当前目录），目标已存在时拒绝、不覆盖，不超过 `file.maxWriteSize`。声明 `touches`（`session:read` 与 `local:write`），普通门槛只有 owner、范围内 0 级、不确认，按一次写交判定（判写进去的位置）。文件先过媒体判据：本会话树的与调用所在会话历史里记下的照取；别的会话的只在读的判定对这一轮的人在范围内（api-authority 的 `withinScope`），或这一轮的人都是 owner 时才取，取时按普通门槛，别的直接拒、不出卡。可选依赖加记忆服务（判据认历史里记下的引用）。
- @aalis/api-storage：本机文件视图的 `writeFile` 加 `options.exclusive`：目标已存在就抛错、不覆盖。@aalis/plugin-storage-local 照此实现。

### 去掉跑代码的插件

计算类的活改用系统工具的 `exec`：多行的脚本先用文件工具写成文件再执行。

- @aalis/plugin-tool-code-runner（破坏性）：删除，连同 `run_python`、`run_javascript` 与 `code-runner` 工具分组。配置文档里它的配置节与工具分组设置里的 `code-runner` 不再有对应的插件。
- @aalis/api-storage（破坏性）：删除 `resolveAgainstCwd`（按存储地址把工具路径相对当前目录求值，最后的使用方是上一条的插件）。
- @aalis/plugin-tool-system：`exec` 的说明加一句：多行的脚本先用文件工具写成文件，再用它执行。
- @aalis/plugin-code-sandbox-os：没有可用后端时的告警改为「没有可用的 OS 沙箱，要求隔离的执行会被拒绝」。
- create-aalis：standard 档装上 @aalis/plugin-code-sandbox-os（原先只在选了跑代码的插件时带上）。
- @aalis/plugin-authority：权限组页的说明里，组能放行的本机工具举例改为 `file_read`、`file_write`。
- 只改注释与包说明：@aalis/api-code-sandbox、@aalis/plugin-storage-local。

### 存储根改成固定的一张表

存储根是契约里固定的几个，本地存储插件去掉根的配置。原先可以在 `roots` 里加指向别处的根、改 `workspace` 的位置、开直通宿主机的根；碰本机的工具已改用真实路径并经判定读写，不再经这些根。

- @aalis/api-storage（破坏性）：加 `STORAGE_ROOTS`（data、pluginData、tmp、cache、places、logs、self、workspace）、`StorageRoot` 与 `storageRootOf(value)`（是存储地址、根名在表里时回根名，否则回 `undefined`）；`canIssueFileHandle` 只收地址，按根名判（data、pluginData、logs 不签发）。删除 `StorageService.listRoots`、`StorageRootInfo`、`StorageRootKind`、`StorageListResult.root` 与 `parseUriRoot`。配置项要写存储地址、却写了本机路径时的报错不再建议加根。
- @aalis/plugin-storage-local（破坏性）：去掉配置项 `roots`（连同根的种类、展示名、权限位与直通根），配置文档里留着的不再认。根都在数据目录下，`workspace` 在 `<数据目录>/workspace`；只有 `logs` 只读，在它上面写、删、改名、移动、建目录报「存储根 logs 只读」；有一个根的目录建不出来时激活失败（原先跳过这个根）。诊断 `storage.roots` 探测除 `logs` 以外的各根。不再依赖 @aalis/schema-config。
- @aalis/plugin-message-archive：附件地址按根名认（`storageRootOf`），不再向存储要根表；可选依赖去掉存储。
- @aalis/plugin-session-server、@aalis/plugin-webui-server：签发文件句柄按根名判，不再向存储要根表。
- @aalis/plugin-tools：存储上线就读回后台任务的登记表，不再先查有没有 pluginData 根。
- 只改注释：@aalis/plugin-reach。

### 沙箱按触及凭据起命令，改名 sandbox

沙箱的契约与后端改名，形状换成按触及凭据起命令：隔离到哪一步只由触及按会话的档位生成，沙箱照着翻成系统的规则。这一版只有 macOS 的后端。

- @aalis/api-sandbox（新包，取代 @aalis/api-code-sandbox）：服务名 `sandbox`。`SandboxService` 有 `status`（能用，或不能用的原因）与 `spawn({ cmd, args, cwd, credential, signal })`：策略取凭据的 `sandboxPolicy()`、环境取 `processEnv('sandbox')`，回进程服务的进程句柄。删除 `CodeSandboxService`、`SandboxRunRequest`、契约自带的 `SandboxPolicy`（策略在 @aalis/api-reach）与 `run`、`available`、`backend`。
- @aalis/plugin-sandbox-os（新包，取代 @aalis/plugin-code-sandbox-os）：按 @aalis/api-reach 的沙箱策略生成 `sandbox-exec` 的规则：读可限在根里（另放系统目录与按 PATH 推出的工具链目录），拒读清单、落点与宿主控制面按规则拒，拒写规则的根在可写范围里时它的各级上级不能改名、删除；联网可关，开时拒连本机端口；unix socket 只放给的目录；系统服务只给证书校验、用户名、系统日志与网络配置几样。Linux 的 bubblewrap 后端去掉，别的系统上服务照样提供、状态为不能用。去掉诊断项 `code-sandbox.backend`，不再依赖 @aalis/api-doctor。
- @aalis/api-reach：路径规则的 `rest` 要以 `^` 开头（沙箱的生成器据此翻成锚在目录上的正则），现有清单都是。
- @aalis/create-aalis：standard 与 full 档带的沙箱换成 @aalis/plugin-sandbox-os；插件目录照样剔除系统沙箱，连同改名前的旧包。
- 只改注释：@aalis/plugin-tool-system。

### 命令按档位进沙箱，环境按这一轮是谁给

- @aalis/api-sandbox：新增 `prepareCommand`，起命令的工具共用：先交判定，准了回 `start` 再起。凭据此刻在沙箱里执行、沙箱在且能用时交「在沙箱里执行」的判定，`start` 经沙箱起；全权档，或沙箱不在、不能用时交「在沙箱外执行」的判定（沙箱档里要问），`start` 经进程服务在本机起，环境取凭据的宿主环境。判定不准时抛出它回的话。
- @aalis/plugin-tool-system（破坏性）：`exec` 经 `prepareCommand` 起命令，只读、隔离、工作区档在沙箱里，全权档在本机；沙箱不在或不能用时每条命令都要问在沙箱外执行，批了在本机跑。删掉确认声明（原先每条命令都要 owner 确认），改为声明 `touches`（`local:exec`、`local:read`、`local:write`、`local:network`）、经判定，隔离档里在沙箱里跑的按范围内门槛。环境取触及凭据给的，原先继承守护进程的环境。可选依赖加 `sandbox`。
- @aalis/plugin-reach（破坏性）：凭据的 `processEnv` 按这一轮是谁与档位给：owner 自己的一轮带登录环境；别人的一轮，以及隔离档在沙箱里，只留 `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`TMPDIR`、`LANG` 与 `LC_` 开头的几项，原先一律是 owner 的登录环境。沙箱里 `TMPDIR` 指向本会话临时区，隔离档的 `HOME` 同样指向它。判是不是 owner 经权限服务（新增可选依赖 `authority`），不在时按不是。
- @aalis/api-reach：`ReachService` 新增 `reportEnv`，收客户端报的环境快照。@aalis/plugin-reach：快照按根会话存在内存，新的替换旧的，根会话删除时清掉；报过快照的会话树里子进程以它为基础环境，代替 owner 的 login shell 环境，其余规则不变。

### 命令出沙箱的申请

- @aalis/api-tools：工具登记新增 `sandboxed`（起命令的工具），调用上下文新增 `escape`（这次调用写的出沙箱申请，类型 `SandboxEscape`：`host`、`read`、`write`、`network`），`ToolCallRequest` 不含它。
- @aalis/plugin-tools：声明了 `sandboxed` 的工具不论门槛都在参数表里补 `_approval`，另多一个可选的 `request`（出沙箱的申请，只管这一条命令、要 owner 批）；写法不对回正确写法、不执行，没声明的工具写了 `request` 同样。写法对的经 `escape` 交给处理函数，也原样交给执行守卫。
- @aalis/api-authority：`ExecutionGuardContext` 新增 `request`。@aalis/plugin-authority：没写原因、出不了卡时回的写法带上这次的申请。
- @aalis/api-sandbox：`prepareCommand` 收 `escape` 与工具自己要碰的目标 `requests`，与命令本身一起交一次判定：在沙箱里执行的连同申请的读写（路径经凭据的 `at` 取）与联网；申请了 `host` 的按在沙箱外执行判、在本机起，申请的读写与联网不交。
- @aalis/api-reach（破坏性）：`SandboxPolicy` 的 `readAllowWithin`（目录）换成 `readAllow`（路径规则），新增排在宿主控制面拒写之后的 `writeAllow`，`writeExceptions` 只剩 node_modules；`sandboxPolicyOf` 的第二个参数由 `SandboxGrants` 换成这条命令批过的目标（`ReachRequest` 列表），去掉 `SandboxGrants`。批过的目标按此刻的触及再判，仍要问的才放：范围外读、范围外写的路径并进可读、可写的根，拒读清单里的读与落点、拒读清单、宿主控制面里的写只放那一个确切路径，联网开网。原先写宿主控制面与读拒读清单批了也做不到。凭据新增 `sessionTmp`（本会话临时区）。自己写沙箱后端的照新的各段翻。
- @aalis/plugin-reach：凭据记下这次调用批过的全部目标（含联网），`sandboxPolicy()` 带上它们。
- @aalis/plugin-sandbox-os：`readAllow` 与 `writeAllow` 翻成规则，`writeAllow` 写在最后。
- @aalis/plugin-tool-system：`exec` 声明 `sandboxed`，把调用的出沙箱申请交给 `prepareCommand`。
- @aalis/plugin-office（破坏性）：`pdf_convert` 与 `exec` 同一类，经 `prepareCommand` 按档位在沙箱里或本机起 LibreOffice（原先一律在本机、继承守护进程的环境），声明 `sandboxed`；命令本身、出沙箱的申请、读输入与写输出目录一起交判定；LibreOffice 的配置目录放在本会话临时区，工作目录是输出目录；非零退出的报错带上它的错误输出。可选依赖加 `sandbox`。

### 本机端口与给命令只读的根由插件登记

- @aalis/api-reach（破坏性）：`ReachService` 新增 `guardLocalPort`（命令在沙箱里拒连的本机端口）与 `shareReadRoot`（读限在围栏内的档位里命令可读、不可写的根），经描述符的绑定登记、归属登记者这次激活；`ReachInput` 新增必填的 `sharedReadRoots`，并进隔离档可读的根；新增 `loopbackPort`（连的地址是本机回环时取端口）。
- @aalis/plugin-reach：记下登记的端口与只读根，签发凭据时取快照（只读根取真实路径）；沙箱里拒连的本机端口原先恒为空。
- @aalis/plugin-network：`serve` 开出的监听端口登记给触及，服务关闭时撤回；可选依赖 reach。
- @aalis/plugin-skills：技能目录登记成给命令只读的根，隔离档里命令读得到技能自带的脚本；存储给不出本机路径时记一条警告、不登记。
- @aalis/plugin-memory-mongodb：连接串里在本机回环上的数据库主机，逐台把端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-llm-ollama：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-embedding-ollama：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-llm-openai：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-llm-deepseek：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-embedding-openai：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-asr-openai：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-adapter-onebot：连接的 `url` 在本机回环上时，逐条把端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-trigger-laya：`endpoint` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-maimai：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。
- @aalis/plugin-okx-trading：`baseUrl` 在本机回环上时，它的端口登记给触及（命令在沙箱里拒连），插件关闭时撤回；可选依赖 reach。

### 隔离档里命令的上限

- @aalis/api-reach（破坏性）：新增 `CommandLimits`（单条命令的时长、每个进程的 CPU 秒数、量大小的目录与它们合计的字节数）；档位属性在命令进沙箱的各档加 `limited`，只有隔离档为真；`ReachInput` 新增必填的 `limits`，属性 `limited` 的档位的触及带上它；`ReachCredential` 新增 `limits`（此刻的档位的上限）。自己实现触及服务的照此实现。
- @aalis/plugin-reach：插件配置加 `limitSeconds`（缺省 1800）、`limitCpuSeconds`（600）、`limitFolderMegabytes`（1024）。隔离档的凭据带上限，量聊天窗口的文件夹与本会话临时区（工作区的会话只量本会话临时区）；判定里有执行命令时先量，合计超了或量不出时判不行，不问 owner。
- @aalis/api-sandbox：`prepareCommand` 的 `start` 照凭据的上限起命令：到了时长停下并在错误输出末尾写明；Windows 之外经 sh 的 `ulimit` 限每个进程的 CPU 秒数与单个文件的大小。`exec` 与 `pdf_convert` 在隔离档里随之受限。

### 没有可用的沙箱时写明

- @aalis/plugin-reach：可选依赖 `sandbox` 与 `doctor`。没有插件提供沙箱、或提供的那一家报不能用时，要在沙箱外执行的命令在审批卡与回给模型的话里写「没有可用的沙箱（原因），要在本机直接执行」，原先写「要在沙箱外执行」；`/mode` 的列表多一行原因与「只读、隔离、工作区这几档的命令每条都要批准，批了在本机直接执行」；给模型的环境说明在这几档多一行；登记诊断检查 `reach.sandbox`（没有可用的沙箱时 warn）。

### OKX 动资金与仓位的工具默认只给 owner、要确认

- @aalis/plugin-okx-trading：下单、撤单、改单、批量下单与撤单、平仓、杠杆与仓位模式、保证金、策略委托与撤销、划转这 12 个工具，默认门槛从 2 级改成只有 owner，每次调用要确认（出审批卡），定时任务等自主的一轮里调不成。要改回的在权限插件的 `authorityOverrides` 里逐个写，如 `"tool:okx_place_order": { level: 2, confirm: false }`。查询类工具不变。

### 会话删除途中与落盘的修复

- @aalis/plugin-session-manager：删除按开始时认出的会话记录删，不在轮到时按 id 现取。删一个会话（连同它的子会话）、删全部子会话都要等（停回合、清数据），原先等的期间排在后面的会话被单独删掉、又按同一个 id 建回来（按 id 兜底建档，或在它的 id 上开子会话）时，轮到它删掉的是建回来的那一条，连同它下面新开的子会话与消息历史；现在建回来的留着，也不算进「已删除 N 个子会话」。取消登记工作区删会话树同样。
- @aalis/plugin-session-manager：落盘串行，一批里先删后写。原先一批在途时到点的下一批照样发出，后端不保证两批按发出先后生效时，先发出、后落地的一批会把它快照里已删的记录写回去，之后不再删，重启后删掉的会话又回来；现在同一时间只有一批在途：在途时不另排落盘，它落定后在途期间有改动的再过 1 秒发出；停机与卸载的收尾、换后端前的落盘等它落定再取快照；换后端时等它落定再换表、写回旧后端（原先它在换表之后失败时，它的改动不再写回旧后端）。一批里墓碑的删除改在记录的写入之前：后端不保证一批原子（memory-mongodb）时，提交停在半途而进程又停了，重启后不会旧的没删、新的已写。在途的那一批一直不落定时（后端的一次提交不返回），后面的都等着它：停机与卸载时收口、换后端前的清理、最后的拆卸三处都等它落定（原先这三处不等在途的那一批）；运行中换后端也要等它落定才换表。
- @aalis/api-reach（破坏性）：`ReachService.forCall` 对不挂在会话树上的子会话（沿父会话链往上，有一级父会话不在会话表里、或不认它是自己的子会话）签发没有本地效果的凭据。自己实现触及服务的照此实现。
- @aalis/plugin-reach：照上一条实现：根会话正在删、它下面还没删到的子会话（这期间根会话的 id 又被按 id 建回来的也算），与读回的坏数据里父会话不在会话表里的子会话，签发的凭据没有本地效果，回给模型的缘由写明找不到根会话。原先按会话管理给它的默认工作区签发，owner 在这样的子会话里的一轮写的是默认工作区。

### 连点与按住回车不落到刚出现、刚换上来的东西上

手机上菜单与确认框都贴着屏幕底部弹出，菜单的最后一项与确认框右下的危险按钮叠在同一处：在会话页「更多」里的「删除」上连点两下，第二下落在刚出现的确认框的「删除」上，会话当场被删，不能恢复。按住回车不放是同一类：第一下关掉了对话框，焦点回到打开它的按钮上，后面自动重复的几下又把对话框打开；菜单同样。

- @aalis/plugin-webui-client：共用对话框的按钮行里，危险的确认（危险的主要按钮）在对话框打开后 500 毫秒内的点按不算数，按点按发生的时刻判断；这段时间内在它上面按下，焦点也不被带过去。删会话、回滚一轮、卸载插件、移除实例、声明式页面的 `destructive` 动作同是这一条。插件前端的宿主对话框原有的同一条规则（外链的确认也在内）改用同一份实现，判法不变；它的 `destructive` 确认同样在这段时间内按下不带走焦点，外链的确认照旧。
- @aalis/plugin-webui-client：整个界面里（登录页与插件前端的隔离框架里够不到），按住回车不放时自动重复的那几下不再点有焦点的按钮、不再提交表单，各组件自己的回车处理也收不到它；在多行输入里按住的不拦（只认第一下就落在它里面、又不带 Ctrl、Cmd 的；照常换行，它自己的回车处理照常收到；带 Ctrl、Cmd 的重复照拦；第一下就带着它们的，松开之后接着按住的也照拦），别的键照常重复。

### 深度思考的档位做成实例配置，不按模型名认能力

- @aalis/api-llm（破坏性）：`ThinkingLevels` 加必填的 `background`（后台调用档位）；`requestedThinking` 在请求没带档位时返回模型的默认档，原先返回 `undefined`。新增 `thinkingLevelsOf`，把提供者实例配置里的档位列表、默认档位与后台调用档位读成 `ThinkingLevels`，同一个值写两遍、默认档位或后台调用档位不在列表里时抛配置错误；`off`、`none`、`on`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 的名字由本包的字典给，别的值照写。
- @aalis/plugin-llm-deepseek（破坏性）：删配置项 `thinking`（默认思考档位，可选关、高、自动、最高，出厂自动），档位 `auto` 随之没有；新增 `thinkingLevels`（出厂 `off, low, high, max`）、`thinkingDefault`（出厂 `high`）与 `thinkingBackground`（出厂 `off`）。`off` 关思考并带温度，`on` 开思考、不带 `reasoning_effort`，其余值开思考并作为 `reasoning_effort` 发。没有档位的模型不写思考字段，原先按关发 `thinking: {type: disabled}`。启动日志去掉「默认思考档位」半句。
- @aalis/plugin-llm-openai（破坏性）：档位改取新增的 `thinkingLevels`（出厂 `low, medium, high`）、`thinkingDefault`（出厂 `medium`）与 `thinkingBackground`（出厂 `low`），原先按 `thinkingParam` 与模型族给（`reasoning_effort` 写法下 gpt-5.1 起为 `none`、`low`、`medium`、`high`，gpt-5 为 `minimal` 起，o1-mini 与 o1-preview 不声明，其余为 `low`、`medium`、`high`；`thinking` 写法为 `off`、`on`）。请求没带档位时按默认档位写进请求，原先不写思考字段。`thinking` 写法下 `off`、`on` 以外的值开思考并作为 `reasoning_effort` 发。
- @aalis/plugin-llm-ollama（破坏性）：删配置项 `thinking`（默认思考档位，关或开，出厂开）；新增 `thinkingLevels`（出厂 `off, on`）、`thinkingDefault`（出厂 `on`）与 `thinkingBackground`（出厂 `off`）。`off`、`on` 以外的值原样写进 `think`，带音频的请求写成 `reasoning_effort`。
- @aalis/api-llm（破坏性）：删 `lightestThinking`（模型最浅的一档）。后台调用方改带模型的后台调用档位 `thinking.background`。
- @aalis/plugin-memory-summary、@aalis/plugin-session-manager、@aalis/plugin-user-profile、@aalis/plugin-adapter-onebot：摘要、会话标题、画像提取（含重试）与合并转发的摘要带模型的后台调用档位，原先带模型声明的最浅一档。
- @aalis/plugin-user-relation：「提取：禁用思考模式」「整理：禁用思考模式」开着时，提取与整理的模型调用带模型的后台调用档位，原先带最浅一档；关着时照旧不带档位。
- @aalis/plugin-media：`vision.think`、`audio.think` 关着时，识图与转写带模型的后台调用档位，原先带最浅一档；开着时照旧不带档位。
- @aalis/plugin-websearch-serper：压缩搜索结果的那次模型调用带模型的后台调用档位，原先不带档位（按模型的默认档）。
- @aalis/api-llm：新增 `reasoningSplitter` 与 `splitReasoning`，把回复拆成正文与思考：服务商单独给的思考字段与正文开头的一段 `<think>…</think>` 算思考，正文已经开始之后出现的 `<think>` 照原样是正文。
- @aalis/plugin-llm-openai：交出兼容端点给的思考（`reasoning_content` 或 `reasoning` 字段，与正文开头的一段 `<think>…</think>`），非流式在 `reasoningContent`、流式在 `reasoningDelta`；原先不交出，正文开头的标签照原样留在正文里。
- @aalis/plugin-llm-deepseek：思考另读 `reasoning` 字段（没有 `reasoning_content` 时）与正文开头的一段 `<think>…</think>`，原先只读 `reasoning_content`、标签留在正文里。
- @aalis/plugin-llm-ollama：正文里的 `<think>` 只认开头的一段，发没发 `think` 都拆；原先只在没发 `think` 时拆，任意位置、可以多段。带音频的兼容路径另读 `reasoning_content` 与 `reasoning` 字段，原先不读。流在没有 `done` 帧时结束也交出留着的半截标签，原先丢掉。
- @aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai：非流式回复的正文是空串时 `content` 为 `null`，原先是空串。@aalis/plugin-llm-ollama：没有思考时 `reasoningContent` 不带，原先为 `null`。
- @aalis/plugin-llm-deepseek（破坏性）：不按模型名认能力，没写单模型能力覆盖的模型能力为 `chat`、`tool_calling`、`streaming`、`thinking`。原先按名字给：`deepseek-v4-flash`、`deepseek-v4-pro`、`deepseek-reasoner` 与名字含 `reasoner`、`v4` 至 `v9`、`-pro`、`-flash` 的带 `thinking`，名字含 `chat` 的为 `chat`、`tool_calling`、`streaming`，其余只有 `chat`。
- @aalis/plugin-llm-openai（破坏性）：不按模型名认能力，没写单模型能力覆盖的模型能力为 `chat`、`tool_calling`、`streaming`、`thinking`。原先按内置的模型名前缀表给：表里的视觉模型族带 `vision`，o 系列与 gpt-5（gpt-5-chat 除外）带 `thinking`，表外只有 `chat`。
- @aalis/plugin-llm-openai（破坏性）：不按模型名认推理模型。新增 `maxTokensParam`，选输出上限写进 `max_tokens` 还是 `max_completion_tokens`，出厂 `max_tokens`；原先名字以 o 加数字或 gpt-5 开头的模型发 `max_completion_tokens`，其余发 `max_tokens`。`temperature` 去掉出厂值 0.7：不填时不发温度，请求带了也不发；填了时发请求带的，没带用实例的。原先名字以 o 加数字或 gpt-5 开头的模型不发温度，其余发请求带的，没带用实例的。
- @aalis/plugin-llm-ollama（破坏性）：`/api/show` 探测不到能力的模型只有 `chat` 加适配器默认能力，不按模型名认能力。原先按内置的家族表给 `thinking` 与 `vision`，名字含 llava、vision、vl 的带 `vision`，个别型号另加 `audio`。
- @aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai、@aalis/plugin-llm-ollama：这次请求写了思考字段、端点回 400 或 422 时，报错末尾加一句，写明模型、档位与怎么改（在单模型能力覆盖里写成不含 `thinking` 的，或改思考档位；OpenAI 另提换思考档位的写法）。原先 400、422 只写状态码与上游说明（没有说明时写「详情见日志」）。

### 网络出口

- 新包 @aalis/api-network：`network` 服务描述符与契约 `Network`。两道出站门：`fetchFixed` 连本实例配置里写的固定服务，`fetchUntrusted` 取模型、用户或外来消息给的网址、按出口策略判目标；给自带网络栈的库、只认代理参数的驱动与子进程的连法：`agentFor`、`routeFor`、`childEnv`；只放行公网地址的本机代理：`publicProxy`，给浏览器与沙箱里的命令用；先核对主机名与来源的监听：`serve`（类型 `ServeOptions`、`ServeHandlers`）。调用方的插件实例 id 由 bind 填上。
- 新包 @aalis/plugin-network：网络服务的实现。具名出口（HTTP 代理）与默认出口（初始直连），按插件实例指定出口；连本机回环的一律直连；出口策略（只放行公网地址、另外拒绝的网段、只允许的端口、不判地址的主机）在这里配，写错一项时取不可信网址一律拒绝。本机代理每个出口一个，在 127.0.0.1 的随机端口上，只收 CONNECT 与绝对地址形式的 http 请求，按出口策略判目标、按调用方的出口转出，不认证。入站（主机白名单、允许监听本机以外的地址，默认关）在这里配：监听地址不是本机回环又没打开开关的拒绝、不监听；每个请求先核对主机名（IP 地址、localhost、监听地址或主机白名单里的，不是的回 421）与来源（改状态的请求与升级请求带了 Origin 的要与 Host 同源，不是的回 403）。环境变量里的代理设置不起作用，启动日志写明。独占登记，不能开第二个实例。
- @aalis/api-process：新增 `withoutProxyVariables(env)`，去掉代理变量一族（名字不分大小写为 `http_proxy`、`https_proxy`、`all_proxy`、`ftp_proxy`、`no_proxy`、`npm_config_proxy`、`npm_config_https_proxy`、`npm_config_noproxy`），交回新对象。
- create-aalis：`minimal` 起各档多装 `@aalis/plugin-network`。
- @aalis/plugin-file-reader、@aalis/plugin-office、@aalis/plugin-tool-system：新增必需依赖 `network`，没有网络服务时停在等待。取模型、用户或外来消息给的网址（file-reader 的网址附件、office 插图的网址、`http_request` 与 `http_download`）改经网络服务的 `fetchUntrusted`，走本插件实例的出口，目标按网络服务配置里的出口策略判；原先经 @aalis/util-network-guard 的 `safeFetch` 直连，策略取宿主配置顶层的 `network`。目标被拒时的报错改成网络服务的文字，`http_request`、`http_download` 回给模型的 `error` 与 file-reader 附件描述里「处理失败：」之后的原因随之改变，如「拒绝访问：<主机> 解析得到 <地址>，不是公网单播地址。」（原先 IP 写法的目标是「拒绝访问私网/回环地址: <主机>」，域名是「拒绝访问：<主机> 解析得到私网地址 <地址>」）、「只能取 http 与 https 的网址，收到的是 <协议>。」（原先「仅支持 http/https，收到 <协议>」）、「跳转超过 5 次。」（原先「重定向次数超过上限 (5)」）。三个包不再依赖 @aalis/util-network-guard。
- @aalis/plugin-memory-mongodb：新增必需依赖 `network`，没有网络服务时停在等待。连接前按网络服务的 `routeFor` 看连接串里每个数据库主机的走法（`mongodb+srv` 看 SRV 域名）：本实例的出口是 HTTP 代理、又有数据库主机不在本机回环上时不连，激活失败，报一行配置错误「MongoDB 驱动经不了 HTTP 代理：实例 <实例> 的网络出口是 HTTP 代理，而数据库主机 <主机> 不在本机（不是 localhost 或回环地址），不连。…」（驱动只支持 SOCKS5 代理）；直连的与数据库在本机回环上的照常连。原先一律直连。
- @aalis/plugin-adapter-onebot：新增必需依赖 `network`，没有网络服务时停在等待。连实现端的 WebSocket 握手经网络服务的 `agentFor` 走本插件实例的出口（经 HTTP 代理时先建 CONNECT 隧道），每次连接新取，实现端在本机回环上时直连；原先一律直连。收到的附件、合并转发里的媒体、发送时的网址附件与正文里媒体标记的网址改经 `fetchUntrusted`，目标按网络服务配置里的出口策略判；原先经 @aalis/util-network-guard 的 `safeFetch` 直连，策略取宿主配置顶层的 `network`。网址附件与媒体标记被拒时，投递结果与投递失败记录里的原因改成网络服务的文字（变化同上面 file-reader 那一条）。不再依赖 @aalis/util-network-guard。
- @aalis/plugin-maimai、@aalis/plugin-okx-trading、@aalis/plugin-websearch-serper、@aalis/plugin-trigger-laya：新增必需依赖 `network`，没有网络服务时停在等待。连配置里写的固定服务（maimai 与 okx-trading 的 `baseUrl`、trigger-laya 的 `endpoint`、websearch-serper 写在代码里的网页与图片搜索接口）改经网络服务的 `fetchFixed`，走本插件实例的出口，目标在本机回环上时直连；原先用 Node 自带的 fetch，走进程的全局连接器（以 `NODE_USE_ENV_PROXY` 或 `--use-env-proxy` 启动时按环境变量里的代理）。
- @aalis/api-llm：新增 `fetchImageAsDataUrl(fetchUntrusted, url, signal)`，取一张网址形式的图片、交回 data URL：30 秒内没取完、应答不是 2xx 或正文超过 20 MiB 时抛错；类型取应答的 Content-Type，不是 `image/` 开头的按 `image/png`。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama（破坏性）：新声明 network 为必需，没有网络服务时停在等待。连 `baseUrl` 的请求经网络服务的 `fetchFixed`、按本实例的出口走（连本机回环的一律直连）；原先生成请求经插件自己的连接池直连，模型发现与 Ollama 的能力探测经 Node 自带的 fetch，`NODE_USE_ENV_PROXY` 或 `setGlobalDispatcher` 配的代理只对后者起作用。去掉对 `undici` 的依赖，@aalis/plugin-llm-ollama 另去掉对 @aalis/util-network-guard 的依赖。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek（破坏性）：消息里网址形式的图片先经网络服务的 `fetchUntrusted` 取回、内联成 data URL 再发；取不到的（应答不是 2xx、超过 20 MiB、30 秒内没取完、被出口策略拒绝或连不上）丢掉这张、记一条 warn，请求照发；请求带 `requireImages` 而一张都没留下时报「图片全部获取失败（共 N 张），拒绝降级为纯文本请求」，不发请求。原先网址原样写进 `image_url`，由服务商去取。
- @aalis/plugin-llm-ollama：网址形式的图片经网络服务的 `fetchUntrusted` 取，按网络服务的出口策略判目标；原先经 @aalis/util-network-guard 的 `safeFetch`、按它自己的策略判。取不到时的 warn 改成「取不到图片，这张不交给模型: <网址>」并带原因，原先按情形分「下载图片失败 (<状态码>)」「下载图片超过体积上限」「下载图片异常」三句。
- @aalis/plugin-embedding-openai、@aalis/plugin-embedding-ollama（破坏性）：新声明 network 为必需，没有网络服务时停在等待。连 `baseUrl` 的请求（向量化、启动时的连通性检查、列模型）经网络服务的 `fetchFixed`、按本实例的出口走（连本机回环的一律直连）；原先经 Node 自带的 fetch，`NODE_USE_ENV_PROXY` 或 `setGlobalDispatcher` 配的代理对它起作用。
- @aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp（破坏性）：新声明 network 为必需，没有网络服务时停在等待。网址形式的音频经网络服务的 `fetchUntrusted` 下载，按网络服务的出口策略判目标、按本实例的出口走；原先经 @aalis/util-network-guard 的 `safeFetch`、按它自己的策略判，去掉对它的依赖。目标被拒时转写报网络服务的文字（如「拒绝访问：<主机> 解析得到 <地址>，不是公网单播地址。」），原先是「拒绝访问私网/回环地址: <地址>」。@aalis/plugin-asr-openai 的转写请求经 `fetchFixed`，原先经 Node 自带的 fetch。
- @aalis/plugin-media（破坏性）：新声明 network 为必需，没有网络服务时停在等待。网址形式的图片、音频与视频经网络服务的 `fetchUntrusted` 下载，按网络服务的出口策略判目标、按本实例的出口走；原先经 @aalis/util-network-guard 的 `safeFetch`，去掉对它的依赖。
- @aalis/plugin-media：网址形式的图片不交给识别模型或主模型的提供方去取。没读到图片的字节（下载失败、被出口策略拒绝或内容不是图片）时，到达时识别记成识别失败，原因写「网址没取到图片的字节，这张不交给模型: <网址>」；`describeImage`（看图工具与转发、读文件等按网址识图的调用方）以同一句报错；直通主模型时丢掉这张并记一条 warn。识别处理器（`describe`）收到网址形式的图片时先经网络服务取回、内联成 data URL，取不到的同样报这一句。原先没读到字节的网址原样交给识别模型或主模型，由提供方去取。
- @aalis/plugin-package-manager：新增必需的 `network`，没有网络服务时停在等待。起 npm（查安装源、看包类型、安装、卸载、更新的预检与安装）的环境由网络服务按本实例的出口给：宿主环境去掉代理变量一族，经代理出口时写上出口的代理地址与 `NO_PROXY`，直连时不写。原先安装与更新预检的 npm 拿到宿主环境叠上 `npm_config_legacy_peer_deps=false`，其余的继承宿主进程的整份环境，宿主环境里的代理变量都照样传给 npm。
- @aalis/plugin-mcp-client：新增必需的 `network`，没有网络服务时停在等待。MCP 服务器子进程的环境多了网络服务按本实例的出口写的代理变量（经代理出口时有，直连时没有），条目 `env` 里写了同名变量的以写的为准。原先只有 SDK 取的几项宿主变量（`HOME`、`PATH` 等，不含代理变量）与条目的 `env`。
- @aalis/plugin-tool-browser（破坏性）：新增必需的 `network`，没有网络服务时停在等待。浏览器每次启动都经网络服务给本实例的本机代理联网（`--proxy-server`，回环地址不绕过，WebRTC 不发不经代理的 UDP），目标按网络服务的出口策略判、按本实例的出口转出；取不到本机代理（本实例的出口没有定义、出口策略写错）时不启动浏览器，报启动失败与网络服务的原话。去掉配置项 `blockPrivate` 与 `allowedHosts`：能不能打开本机与内网地址改在网络服务的出口策略里配（`policy.blockPrivate`、`policy.trustedHosts`，IPv6 字面量不带方括号写），对所有经网络服务取不可信网址的插件一起生效。`browser_navigate` 不再先按主机名的字面拒绝内网与本机地址；判定不过的 http 请求收到本机代理回的 403，导航停在这一页，页面文本是拒绝的原因；https 与 WebSocket 的连接以 `net::ERR_TUNNEL_CONNECTION_FAILED` 失败，原样报出。下载自带 Chrome 的子进程拿到的代理变量由网络服务按本实例的出口给。不再依赖 @aalis/util-network-guard。原先 `blockPrivate` 开着（默认）时插件在本进程开一道 SOCKS5 网络闸，按宿主配置的 `network` 段判目标、由插件进程直连；`browser_navigate` 对写成内网或本机地址的主机先报「拒绝访问内网/本地地址 "…"（blockPrivate=true）」，闸拒绝时报 `net::ERR_SOCKS_CONNECTION_FAILED` 并附一句拦截说明；关掉时浏览器不经闸、按系统的代理设置联网，WebRTC 不受限；下载 Chrome 的子进程继承宿主环境里的代理变量。
- @aalis/plugin-webui-server（破坏性）：新增必需依赖 `network`，没有网络服务时停在等待；在管理页停用网络服务时 WebUI 随之下线，要在配置文件里改回。HTTP 与 WebSocket 的监听经网络服务的 `serve` 开：每个请求先由网络服务核对主机名与来源。去掉配置项 `allowedHosts`，经反向代理或域名访问时认的主机名改在网络服务的「入站」里配（`inbound.allowedHosts`），配置文件里留着的 `allowedHosts` 按未声明的字段处理。主机名不认的回 421、改状态的请求跨源的回 403，正文改成网络服务给的纯文本（「请求的主机名不在认的名单里（经反向代理或域名访问时，把它加进网络出口「入站」里的主机白名单）。」「请求来源与本服务不同源（经反向代理访问时，代理要转发原始的 Host）。」），不随界面语言；原先回 JSON `{ error }`、按界面语言渲染，421 的说明叫人加进 WebUI 服务端配置里的「主机白名单」。WebSocket 的升级请求与插件前端的文件（`/frames/`）也核对主机名，原先只核来源（升级请求，跨源的 403 原因写 `origin not allowed`）或都不核（`/frames/`）。监听地址不是本机回环时要网络服务打开「允许监听本机以外的地址」，没打开时不监听，记一条 error「WebUI 监听 <地址>:<端口> 失败: 监听地址 <地址> 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。；WebUI 不可用，其余功能照常运行」，插件照常激活；原先任意地址照常监听。插件激活等监听开好（或失败）才完成，原先开始监听之前就完成。插件市场到检索源与安装源的请求经 `fetchFixed`，原先用 Node 自带的 fetch；图片代理 `/api/proxy/image` 经 `fetchUntrusted`，按网络服务的出口策略判目标、走本实例的出口，原先经 @aalis/util-network-guard 的 `safeFetch`，去掉对它的依赖。
- @aalis/plugin-mcp-server（破坏性）：新增必需依赖 `network`，没有网络服务时停在等待。监听经网络服务的 `serve` 开，请求先核对主机名与来源，再看令牌：主机名不是 IP 地址、`localhost`、监听地址或网络服务「入站」主机白名单里的回 421，带别站 `Origin` 的 `POST /messages` 回 403，正文是纯文本；原先只认令牌。`bind` 不是本机回环时要网络服务打开「允许监听本机以外的地址」，没打开时激活失败，原因是网络服务的原话「监听地址 <地址> 不是本机回环地址：…」；原先任意地址照常监听。
- @aalis/plugin-webui-client：管理面请求失败、回应正文不是 JSON 时（如入站核对回的 421、403），报错文字取正文（去掉首尾空白，只取前 200 个字符）；原先写成「<路径> 回了 <状态码>」。没有正文的照旧。
- @aalis/util-network-guard（破坏性）：删掉。取模型、用户或外来消息给的网址改经网络服务的 `fetchUntrusted`，第一方插件已不再依赖它；它导出的 `safeFetch`、`assertSafeUrl`、`assertSafeHost`、`assertAddressesSafe`、`assertPortAllowed`、`isPrivateAddress`、`isPrivateHost`、`canonicalAddress`、`pinnedLookup`、`setNetworkPolicy` 与类型 `NetworkPolicyConfig` 随之没了。
- @aalis/plugin-authority、@aalis/api-authority（破坏性）：权限插件不再读配置文档顶层的 `network`，`ConfigDocument` 去掉 `network` 字段，@aalis/plugin-authority 不再依赖 @aalis/util-network-guard。出口策略在网络服务的配置里配：@aalis/plugin-network 的 `policy`（`blockPrivate`、`denyCidrs`、`allowedPorts`、`trustedHosts`）。原先权限插件激活时与配置文档变了时把顶层 `network` 灌进 @aalis/util-network-guard 的进程级策略，写错一处时记一条 warn。

### 终端客户端

- @aalis/plugin-webui-server：开始监听后把运行文件写进数据目录的 `run/webui.json`，内容是一行 JSON：访问地址 `url` 与 Cookie 请求头的值 `cookie`（带着它的请求与 `/session` 的升级都算已登录），按凭据写（0600），先写临时文件再改名；停机、停用或重载时删掉，内容已不是这次写的就留着。宿主不提供 host-paths 时不写。
- @aalis/plugin-webui-server：访问凭据文件 `access.txt`、启动日志与自动打开的登录链接里的地址，端口改取实际监听的，原先取配置值，`port` 配 0 时写成 0；监听地址是 IPv6 地址（如 `::1`）时地址带方括号，原先不带，拼出的链接打不开。
- @aalis/cli（新包）：终端客户端，另起的进程，读数据目录的 `run/webui.json`，经 WebUI 服务的 `/session` 连上正在跑的实例，在终端里聊天、应答审批。create-aalis 建的项目用 `npm run aalis` 起，仓库里的部署用 `pnpm aalis` 起（`--data`、`--profile` 与环境变量的规则同宿主），可以同时开几个。说明见文档站的「终端客户端」。
- @aalis/plugin-cli：删掉。`pnpm start` 不再进入全屏的终端界面，跑实例的终端里直接滚日志，原先进全屏界面、日志收进它的日志页；聊天改在另一个终端里 `pnpm aalis`，原先只能在起实例的那个终端里聊。平台 `cli` 的适配器、服务 `cli` 与审批面 `cli` 不再有，它的五个配置项（`sessionId`、`lastView`、`prompt`、`maxLogEntries`、`startupView`）随之没了，配置文档里留着的 `@aalis/plugin-cli` 段算没有装载的插件留下的配置段：不告警，在 WebUI「插件」区的「没有装载的插件留下的配置」里看与删。
- 终端里的 `Ctrl+C` 只退出终端客户端，实例照常运行；原先停掉实例。停实例在跑实例的终端里按 `Ctrl+C`，或用 `/shutdown`。
- 终端的会话：客户端起来时没有会话，第一句话新建一个；原先固定是配置的 `cli-default`，跨重启接着聊。终端发出的话记为 `webui` 平台的 `console`，原先是 `cli` 平台的 `console`；终端里建的会话创建来源是 `webui`、用 webui 的平台档，原先是 `cli`、用 cli 的平台档。终端的审批面是 `webui`，原先是 `cli`；浏览器与终端都在场时两边都出卡。
- 终端要实例的 WebUI 服务开着：WebUI 服务没装、停用或还没开始监听时连不上，写明数据目录与先启动实例；原先不需要 WebUI。标准输入或输出不是终端时客户端报错退出（退出码 1），原先实例照常运行、发往终端会话的消息写成一行日志。
- 终端界面：日志页没了，状态页没了，帮助页另写实例的地址、数据目录与协议版本；欢迎行下面不再写「有 N 个插件无法启动」，`/doctor` 照旧。她的回复署名写应用的显示名，原先写会话生效人设的名字。指令的回复与通知标「System」，原先与她的回复一样标人设名。说的话按条目画、标「You」或说话人的昵称，原先只回显本终端打的字。附件每件一行，只写类别与名字，原先另写大小与本机路径（或存储地址）。订上会话、重连之后画快照里的条目，原先已收尾的历史不画。界面的语言从实例的 WebUI 服务取全局层的语言，原先在实例进程里按全局层的语言渲染。
- create-aalis：接入平台的选项去掉终端，默认只选 WebUI，原先默认选终端与 WebUI。
- create-aalis：装了 WebUI 服务的项目另生成终端客户端的入口 `cli.mjs`，依赖加 `@aalis/cli`、脚本加 `aalis`，README 写明实例跑着时另开一个终端运行 `npm run aalis`；没装 WebUI 服务的不生成。
- @aalis/cli：终端里 `/new` 另起会话；`/resume` 列出「我的」区的前 20 个会话（排法同 WebUI 的会话列表），`/resume <编号或会话 id>` 接回一个并画出快照里最近的条目。原先的终端固定在 `cli-default` 一个会话里，现在用 `/resume cli-default` 接回它。这两个词由终端自己处理，不发给实例。
- @aalis/api-session-protocol：`session/subscribe` 的参数加可选的 `env`（客户端进程的环境变量，键与值都是字符串），新导出 `SessionSubscribeParamsSchema`；协议号 `0.4.0` 改为 `0.4.1`（只做加法），@aalis/plugin-webui-client 声明的协议号随之改为 `0.4.1`（它不带 `env`）。
- @aalis/plugin-session-server：订阅带了 `env` 时，owner 的连接带的经触及服务的 `reportEnv` 按会话 id 交出；别人的连接带的、权限服务不在时、触及服务不在时都不交，订阅照常。`env` 不写进日志。
- @aalis/cli：每次订阅会话都带上自己这个进程的环境变量；她在这个会话里执行命令时用它代替 owner 的登录环境，终端里激活的虚拟环境、切过的工具链版本在命令里同样生效。
- @aalis/plugin-authority（破坏性）：本机控制台只认 `webui` 平台的 `console`，`cli` 平台的 `console` 不再恒为 owner；原先两个都恒为 owner。
- @aalis/api-session-manager、@aalis/plugin-session-manager（破坏性）：`ensureSession` 去掉第三个参数（建档时写的创建来源），按 id 建出的记录没有创建来源，碰上按 id 兜底建档留下的空记录也不再补写；原先传了就在建档时写、碰上空记录时补写。创建来源只有会话服务的 `session/create` 经 `createSession` 写。
- @aalis/plugin-session-manager：设置「取别的会话的范围」的说明里，同平台一项改写成终端客户端经 WebUI 连进来、与 WebUI 同属一个平台；原先写 WebUI、终端各算一个平台。
- @aalis/runtime：不再声明 `terminal:claimed`、`terminal:released` 两个事件，`ConsoleSinkHandle` 去掉 `bindEvents` 与 `colorized`。原先实例进程里的终端界面占住终端时发这两个事件，控制台日志据此停写；实例进程里不再有占住终端的界面，控制台日志一直照写。

### Laya 判定插件发到 npm，外部启动的侧车单独一个开关

- @aalis/plugin-trigger-laya（破坏性）：发到 npm，原先是私有包、只在仓库里用；内核下限从 0.18 抬到 0.22（它用到事件契约与网络服务）。新配置 `externalSidecar`（缺省关）：关着时由本插件启动侧车，`sidecarDir` 必填；开着时只按 `endpoint` 连已在运行的侧车，`sidecarDir` 不用。原先 `sidecarDir` 留空就表示侧车由外部启动，现在留空且 `externalSidecar` 关着时启动不了侧车。启动不了侧车时（`sidecarDir` 没填、不是绝对路径，或 `endpoint` 不是 `http://127.0.0.1:<端口>`）诊断报 error 并写明原因，判定一律按后备，不连 `endpoint` 上的侧车，算判定不可用（生效后判定第一条消息时记一条 error，同 memory 缺席；不生效时不记）；原先目录写法不对或地址不合要求时诊断只报 warn，照常连 `endpoint`。README 写明侧车目录的布局（`laya_listener.py`、`.venv-run`、`models/current`）与 `sidecarDir` 怎么填。

### 配置文件

- @aalis/schema-config（破坏性）：`defaultsFrom` 给必填的 `string`、`textarea` 字段产出空串占位，条件是字段是密钥或没有默认值。宿主同步插件配置时把占位写进配置文档：必填的 API key 写成 `apiKey: ""`；带默认值的必填密钥（如 @aalis/plugin-memory-mongodb 的 `uri`）同样写成空串，默认值不写进文件。在 WebUI 把这类字段提交成 `null` 时回到空串，`GET /api/plugins` 的 `defaultConfig` 也带上占位。`required` 字段的空串与没写同义：没有默认值的照旧激活失败、进「需要处理」，有默认值的照旧用默认值。`select`、数字、列表等别的类型，与数组元素里的字段，都不产出。原先密钥字段一律不产出，没写默认值的字段不产出，WebUI 提交 `null` 时删掉没有默认值的键。
- @aalis/core：插件定义上加可选的 `hostConfigKeys`（类型 `HostConfigKeyNote`），声明插件写进配置文档顶层的键的标签与说明，值是映射时可以带各子键的说明。
- @aalis/plugin-session-settings：定义里声明它写进配置文档顶层的 `sessionConfig` 与 `platforms`、`platformTypes` 两段的说明，中英两份。
- @aalis/plugin-authority：定义里声明它写进配置文档顶层的 `owners`、`deniedCapabilities`、`authorityOverrides`、`authorityGroups` 四个键的说明，中英两份。
- @aalis/api-webui（破坏性）：`PluginBlockers` 加必有的 `invalid`（类型 `ConfigIssueView`，与 `ErrorResponse.issues` 的每项同一形状），列出插件实例没停用时配置里不合法的值（`validateConfig` 报的 invalid，密钥引用算合法），插件列表的每一行与「需要处理」的插件项都带它。「需要处理」的插件项也收配置里有不合法的值的插件，这样的插件可以照常在运行，插件项的 `state` 因此放宽成 `PluginState`。原先插件项只有失败与缺服务两种，`state` 只取 `error`、`pending`。
- @aalis/plugin-webui-server：插件列表与「需要处理」按上一条带出不合法的值；配置文档改了（host-config 的 `watch`）也重算「需要处理」，故障变了就推 `attention.changed`，只改文档、插件不重载时同样推。原先只在插件状态可能变了时（`plugins.watch`）重算。
- @aalis/plugin-webui-client：配置里有不合法的值的插件进「需要处理」，在状态与原因之后写哪几项的值不合法，按钮「去配置」；插件树上带需要处理的标记，「只看有问题的」留下它；详情头部的原因同样写上；配置表打开时就把这些值的问题写在对应的行下，那一项改过后不再写。原先这类插件在运行时界面上看不出来，配置表只在保存被拒时写服务端报的问题。
- @aalis/core、@aalis/runtime：写配置文件时，每个键上方按它的说明写一行整行注释（「标签：说明」，括注必填、密钥与文件里看不到的默认值），文件开头一行讲这条规则。说明取自宿主设置的 schema、各插件的 `configSchema` 与定义上的 `hostConfigKeys`，语言由 `host-config-notes` 的提供者定（见「底座不用别的插件的服务」一节），没有提供者时按原文。写在行尾的注释留着，各键保持文件里的次序，新出现的键按说明的次序插进去；schema 里有、文件里没有的字段写成注释掉的键（全局层由服务偏好承担的会话设置项除外）；顶层键之间、插件段之间各空一行，显式的空值写成空。别的整行注释不保留，没有说明来源的段（已卸载插件留下的）只留值与行尾注释。原先每次保存整份重写：注释全丢，顶层键按 `logLevel`、`plugins`、`disabledPlugins`、`servicePreferences`、`pluginServicePreferences`、其余在后的固定次序输出。
- @aalis/core、@aalis/runtime：`start` 加载完插件后把配置文件对齐到这时的说明；生成的文本与盘上相同时不重写文件，各处保存同理。热重载、与登记了新实例的热扫描，在同步改了值、或各键的说明与上一次写盘用的不同（装了插件、换了语言）时写盘；手改只动了注释的不回写，下一次写盘或启动时对齐。原先只在同步改了值时写，每次保存都重写文件。
- @aalis/core（破坏性）：`ConfigProvider.save` 多收第二个参数 `notes`（各键的说明，类型 `ConfigNotes`）。新导出类型 `ConfigNotes`、`KeyNote`。
- @aalis/core（破坏性）：`HostConfig` 加 `unreferencedSecrets()` 与 `removeSecret(key)`。前者列出密钥存储里没有被任何配置段引用的键，只有键名；后者删其中一个，`save()` 之后由宿主从密钥存储里删掉，那时又被配置引用了的留着，键不在前者列出的里面时抛错。自己提供 `host-config` 的宿主要实现这两个方法。
- @aalis/core：实现上一条的两个方法。手加进 `secrets.yaml`、卸载后留下而没有被引用的键，原先只能手改文件删。
- @aalis/api-webui（破坏性）：`PluginListResponse` 加必有的 `leftovers`（配置文档里没有装载的插件留下的段：实例与它的模块都没登记，插件来源也没说这个包装着却加载失败；每项 `{ instanceId, config }`）与 `unreferencedSecrets`（密钥存储里没人引用的键）；路由表加 `DELETE /api/plugins/:instanceId/leftover` 与 `DELETE /api/secrets/:key`。
- @aalis/plugin-webui-server：`GET /api/plugins` 交出上一条的两样；两个删除路由：删段连同停用标记去掉再落盘，落盘之后只有它引用的密钥随之删掉，落盘失败时段与停用标记放回文档；删密钥只收没人引用的键。不收的回 400，落盘被拒回 409、写盘失败回 500。
- @aalis/plugin-webui-client：插件区左栏的最下面列出没有装载的插件留下的配置段（写实例 id 与只有它引用的密钥数）与没人引用的密钥，都可以删，删之前确认；两样都没有时不出现，不计入「需要处理」。原先界面上看不到这两样，只能手改配置文件与 `secrets.yaml`。

### 画像与关系图

- @aalis/plugin-user-profile：事实超过 `maxFactsPerUser` 时先淘汰已过期、不再注入的临时事实，其余照旧按最久没改写的淘汰，淘汰时记一条 info，只写条数；原先只按最后改写的时间淘汰，淘汰不记日志。模型改写一条事实时没写时效的，时效照旧；原先按分类补成长期（「近期处境」类补成临时）。
- @aalis/plugin-user-profile（破坏性）：删配置项 `historyForExtraction`（提取参考历史条数，默认 8），配置文件里留着的由 runtime 按 schema 裁掉并写回，记一条 warn；新增 `extractionContextMessages`（提取时每句带的前后条数，默认 2，取非负整数）。一次提取改看这个人在这个会话里上次提取之后说的全部话（压缩归档过的也读），每句带前后各 `extractionContextMessages` 条对话，重叠的并成一段，段与段之间一行写明中间隔了几条，核对原话认这些段里他自己的话；原先只看触发那一刻会话里最近的 `historyForExtraction` 条，热闹的群里他前几句常常不在里面。只读对话：工具记录、事件标记与带来源的消息不算，也不占前后文的条数；原先只滤掉指令类消息。启动日志里的 `history=` 改为 `context=`。
- @aalis/plugin-user-profile：提取在跑时他又说满 N 条的，跑完立刻再跑一次；原先这一次跳过，要等他再说满 N 条。同一个人在几个会话里的提取一前一后跑；原先后到的那次跳过。模型调用失败、重试后仍不是合法 JSON、读写档案出错时，这一批留到下一次一起提取，最多留两批（2N 条），再多丢掉最早的并记一条 warn「事实提取攒下的发言超过 2 批，丢掉最早的 K 条 (…)」；原先这一批就此丢掉。重试后仍不合格时的那条 warn 由「放弃本批次」改为「这一批留到下一次」。
- @aalis/plugin-media（破坏性）：删配置组 `senderContext`（`enabled`、`profileMaxChars`），配置文件里留着的由 runtime 按 schema 裁掉并写回，记一条 warn。识图的上下文只有这条消息、引用的消息与最近前文，不再带发送者的用户画像；原先默认开着，直接从画像插件的存储读这个人的事实（已过期、不再注入的近况也在内），截到 200 字，作为识别上下文的最后一行。
- @aalis/plugin-user-relation（破坏性）：人物之间不再有别名、小号关系。提取提示不再让模型对人物输出 `is-alias-of`、`alt-account-of`；模型给了的，规整后是这两个词的人际关系不落库，人物不再因此合并；推荐词表 `RecommendedPersonRelationTypes` 去掉这两个词，`RelationService.mergeAlias` 的 `kind` 不再收 `person`。实体与事件的别名合并照旧。原先这两种边一落库，就把前者并进后者，并删掉前者的人物节点。
- @aalis/plugin-user-relation：工具 `user_relation_correct_edge` 与 `user_relation_delete_edge` 的保护门只拒绝实体之间、事件之间的 `is-alias-of` 边，图里留着的人物之间的这两种边当普通关系，能修也能删；`user_relation_delete_edge` 拒绝时说「会破坏别名合并」。原先人物之间的这两种边也拒绝，`user_relation_correct_edge` 不拒绝事件之间的 `is-alias-of`，`user_relation_delete_edge` 拒绝任何关系词是这两个词的边、说「会破坏身份合并」。
- @aalis/plugin-user-relation（破坏性）：去掉配置项 `readWindowSize`、`mode`、`allNewMaxMessages`、`readScope`、`crossSessionMaxAgeMinutes`，runtime 在启动与热重载时按 schema 裁掉配置里留着的这几项并写回配置文件，记一条 warn。提取只读触发它的这个会话，新建的事件都属于这个会话，证据都记在这个会话上；图里已有的全局事件（`sessionScope` 为 `global`）留着，照常能按 id 强化。原先 `readScope` 可选同平台或全平台跨会话读最近 `crossSessionMaxAgeMinutes` 分钟（默认 60）的消息，每行带 `[sid:<会话>]`，证据按消息的来源会话记，模型标成全局、证据又来自别的会话的事件建成全局事件，提示另让模型为几个会话共同的主题建全局的上级事件。
- @aalis/plugin-user-relation：提取的窗口改成这个会话上一批之后到这一批最后一条为止的全部对话：每满 `triggerEveryNMessages` 条真人入站记一批，压缩归档过的也读；开头另带上一批末尾两条对话，标明只作上文，证据与发言人不认它们。窗口里只有真人的发言、她的可见回复与平台通知，她调工具时说的话、插件与指令发的附件不再进窗口。原先每次读最近 `readWindowSize`（默认 30）条未归档的消息（`mode` 为 `all-new` 时读 `allNewMaxMessages` 条，默认 200），相邻两次靠重叠衔接，两次之间多出窗口的部分不提取。
- @aalis/plugin-user-relation：同一会话的提取在跑时又满了一批，跑完立刻补一次；原先这一次不提取。提取失败（模型调用出错、重试后仍不是合法 JSON）的一批记一条告警，留到下一批一起提取；攒着没提取成的多于两批时丢掉最早的一批，告警「关系图提取攒了两批以上，丢掉最早的一批 (<会话>)」。原先模型调用出错后跳过之后的 1、3、7 次触发（逐次加倍，封顶每 8 次试一次），成功一次复原，出错的那一批不补；重试后仍不合法的一批放弃。
- @aalis/plugin-user-relation：受众只有 owner 的会话（WebUI 与终端建的会话、对端是 owner 的平台私聊）里的话不计数，也不提取进关系图；按会话管理记下的房间类别判，新增可选依赖 `authority`，判私聊的对端是不是 owner。会话管理不在时判不出，照常提取。图里已有的不删。原先所有会话都计数、提取。
- @aalis/plugin-user-relation：注入的关系图速览里，每位主发言者的末尾多一节「同社群活跃成员」：他所在社群的人数（含他自己）与社群里 PageRank 最高的 5 位（不含他自己）；社群标签与 PageRank 是按配额清理时写进节点的，没有社群标签或社群里只有他一人时不出这一节，「仅本会话」的会话里照出；他在图里没有自己的事件与关系、只有同社群的人时，速览里只有这一节，原先这样的人不注入速览。
- @aalis/plugin-user-profile：注入的档案里不再有「同社群活跃成员」一行，不再声明可选依赖 `user-relation`；原先关系图插件在时，有生效事实的主发言者的档案块里另写一行「同社群活跃成员（共 N 人）：…。」。
- @aalis/plugin-user-relation、@aalis/api-user-relation（破坏性）：关系图插件不再提供服务 `user-relation`，契约包 `@aalis/api-user-relation`（描述符 `userRelation` 与只有 `getCommunityPeers` 一个方法的接口 `UserRelationService`）删掉。
- @aalis/plugin-user-relation：账号里带冒号的人，人物 id 按第一个冒号拆出平台与账号：`/relation cleanup person <平台>:<账号>` 删的是这个人，提取提示的「窗口内已知参与者」与注入速览里不在图中的关系另一端写全账号；原先账号只取到它自己的第一个冒号之前，`cleanup person` 删的是账号为这一段的另一个人，回执照样写给的 id。
- @aalis/plugin-user-relation（破坏性）：删静态方法 `RelationService.personId`。人物 id 用 @aalis/schema-message 新增的 `identityKey` 拼（`<平台>:<账号>`，与原先逐字相同），`parseIdentityKey` 按第一个冒号拆；画像档案与第三方账号绑定的键同样由它拼，存量数据照旧读得到。

### 记忆的明文文件后端

- 新包 @aalis/plugin-memory-files：`memory` 服务的又一个后端，消息与元数据存成能直接打开、搜索、手改的文件，位置向存储要（配置项 `path`，缺省 `data:/memory`）。每个会话一个 `messages/<文件名>.jsonl`，一行一条消息（全部字段原样，归档的带 `"archived": true`），新消息追加一行，归档、改正文、按时间戳换与删先写同目录的临时文件再换上；每个命名空间一个 `metadata/<文件名>.json`，键到 `{ data, updatedAt }`，两格缩进，同样先写临时文件再换上。文件名由 id 转义：小写字母、数字、`-` 与 `_` 原样，其余按 UTF-8 每个字节写成 `%XX`。不缓存，运行中手改下一次读就生效；同一个文件上的读与改在本进程里排队，手改与程序同时写同一个文件时可能丢掉一边的改动。读不出的消息行、不是 JSON 对象的元数据文件报错点名，不跳过。不提供跨会话最近消息，换成它时跨会话历史不注入；一次 `commitMetadata` 写到几个命名空间时逐个文件换上，不是全成或全不成。注册优先级 1，记忆后端同一时间只启用一个，与 sqlite 同时启用时选中 sqlite。
- create-aalis：`--advanced` 的记忆后端多一项「明文文件」，full 档也装上它。

### QQ 工具：表情回应、合并转发、精华、群公告、禁言名单与待处理的加群申请

- @aalis/plugin-tool-onebot：新增 9 个工具。列精华与列公告读的是那个群里的内容，同取消息等取别的会话的工具：声明 `touches: ['session:read']`，目标群（没写 `group_id` 时是当前群）的会话的取用判定经 `approveFor` 交给权限守卫，过了才向实现端取，范围内 0 级、普通门槛只有 owner，那个群还没有会话时报错；其余 7 个 0 级、不确认，同本插件已有的群管与查询工具。`onebot-daily` 组：`onebot_set_msg_emoji_like`（给群消息贴表情或取消，`set` 没写时为 `true`，照样写明）、`onebot_send_forward_msg`（发合并转发，`group_id` 发到群、`user_id` 发到私聊，都不写时发到当前会话；每条写纯文字的 `content` 或嵌套的 `messages`，文字作文字段发出、不当 CQ 码解析，每一条的发送人都是机器人账号与实例记下的它的昵称，不能指定成别人）、`onebot_get_essence_msg_list`、`onebot_get_group_notice`、`onebot_get_group_shut_list`（QQ 的成员对象与 `{ user_id, nickname, shut_up_time }` 两种回包都认，只列禁言没到期的）、`onebot_get_group_join_requests`（`{ join_requests, invited_requests }` 与平铺的数组两种回包都认，只列这个群里没处理的）。`onebot-group` 组：`onebot_set_essence_msg`（设、取消精华）、`onebot_send_group_notice`（纯文字公告；`pinned`、`confirm_required` 没写时为 0，另写明普通公告、不弹窗、不引导改群名片）、`onebot_delete_group_notice`，发、删公告之前与禁言等工具一样预检机器人在群里的角色。两个组的概述加上这些。
- @aalis/plugin-adapter-onebot：表情回应通知（`group_msg_emoji_like`）在别人给她发过的消息贴上表情时转为入站消息，进那个群的会话，带 `noticeType: 'group_msg_emoji_like'` 与给人看的那句，不带 `source`；那条是不是她发的按 `get_msg` 给的发送者认，取不到的不算；她自己贴的与取消贴的（`is_add: false`，或 `sub_type: 'remove'`）不进会话。这样的入站进了这一轮时，平台提示另说明它是表情回应通知。原先这个通知不处理。

### `/doctor` 的报告是纯文本

- @aalis/plugin-doctor：`/doctor` 报告去掉格式记号：标题不再加粗（`**…**`），错误、警告、通过三节的标题不再用 `__…__`，检查项名不再包反引号。指令回复是各端通用的纯文本，QQ 等聊天平台与网页的指令卡都不渲染这些记号，原先照原样显示出星号、下划线与反引号。

### WebUI 的几处小改动

- @aalis/plugin-webui-client：插件前端的字典没取到时点「重试」，重取期间是加载态；原先重取回来之前一直写着上一次的错误。
- @aalis/plugin-webui-client：插件区左栏的实例树顶上加筛选框，按显示名、包名或实例 id 筛，与全局搜索找插件同一规则，能与「只看有问题的」叠加；原先只有「只看有问题的」。
- @aalis/plugin-webui-client：插件配置里改了值、又不等于作者默认的一行，行尾的「撤销」与「恢复默认」并排；原先两个按钮排进同一格，叠在一起。
- @aalis/plugin-webui-client：设置的「会话默认」与房间的「场所设置」里，`composer` 与 `common` 的每行在名字旁写声明它的插件，原先只有「高级」里按插件分组；「会话默认」的层列表里窗口场所在第二行写平台与群号（私聊是对方账号），原先在称呼后括注平台、不写群号；宽屏时层列表贴住页面的顶边、在列表里自己滚，原先随右边的项一起滚走。会话的「设置」标签不变。
- @aalis/plugin-webui-client：设置的「外观」里加「界面大小」：标准、大、特大三档，改根字号，字、图标与控件一起放大；存在本浏览器的 `aalis.appearance`（新字段 `size`），首帧就按它画。
- @aalis/plugin-session-settings、@aalis/plugin-agent：输入框旁的快捷切换（`composer`）一个会话最多三项，原先两项，多出的照旧按先后退到 `common`；契约里写的上限（api-session-protocol 的 `SettingRowSchema` 注释、api-session-settings 的 `prominence` 说明）随之改成三项。对话代理的「深度思考」改成 `composer`、排在「模型」后面（「模型」带上 `order: 10`），原先只在会话的「设置」里；装了触及时它的档位照旧在输入框旁。

### 工具卡与审批卡上的统一差异

- @aalis/api-session-protocol（破坏性）：协议号由 `0.4.1` 升到 `0.5.0`，`0.4` 的客户端握手会被拒（握手比前两段）。工具卡的展示 `ToolDisplay` 的 `file-change` 去掉 `removed`、`added`，改成 `hunks: DiffHunk[]`：删、加两侧按行求出的差异，两侧共有的行作上下文；新增 `DiffHunkSchema` 与类型 `DiffHunk`（`oldStart?`、`newStart?` 与 `lines`，每行的 `op` 是 `context`、`removed` 或 `added`）。
- @aalis/plugin-webui-client：实现的协议号随之升到 `0.5.0`。
- @aalis/api-tools：`ToolDisplay` 的 `file-change` 加可选的 `result: { line }`，写明改动的起始行取自结果的哪个键；`result` 里的键与 `integerIn` 的 `key` 可以写 `a.b` 取嵌套的键。
- @aalis/plugin-tool-system：`file_edit` 声明起始行在结果的 `editedLines.start`；`file_write` 的结果多一项 `writtenLines: { start: 1, count }`（行数的算法同 `file_edit` 的 `editedLines`），声明起始行在 `writtenLines.start`。
- @aalis/plugin-session-server：改文件的差异由会话服务用新增的依赖 `diff`（jsdiff）按行求出，两侧共有的行作上下文；原先删的一侧整段写成删、加的一侧整段写成加。增删的行数超过 1000 时不求差异，整段删、整段加。调用结束后在结果里取得到起始行时两侧都从这一行编号，实时的工具卡与历史里的一样。审批卡的 `facts.diff.patch` 改成同一份差异的统一差异的行（两侧共有的行以空格开头，没有行号），聊天审批照旧原样发。
- @aalis/api-approval：`facts.diff.patch` 的说明改成统一差异的行，形状不变。
- @aalis/plugin-webui-client：工具卡与审批卡的差异由新组件 `DiffView` 画：一行一个增删标记，块带起始行号时左边是两侧的行号栏。

### 会话面板的「改动」

- @aalis/api-checkpoint（破坏性）：`CheckpointService` 加必需的方法 `changes(sessionId)`，交出这个会话保留着的回合（含结束了、清单还在落盘的）与还在跑的回合里改过的路径，回合按开始的时刻排，每个路径取最早的一次（改名按目标路径算），回滚过的照列；新增类型 `CheckpointChange`（`path`、`action`、`toPath?` 与交出改动前内容的 `original()`）。别的检查点实现要补上这个方法。
- @aalis/plugin-checkpoint：实现 `changes`，提交途中（清单还没落盘）的回合也列得出。回滚时的提示 `alsoChangedBy` 同样算上提交途中的回合，原先漏掉它们。
- @aalis/api-session-protocol（破坏性）：功能位加必需的 `changes`（看检查点服务在不在）；新增方法 `changes/list`（这个会话经文件工具改过的文件，每个一行：路径与 `status`，即 `added`、`modified`、`deleted` 或 `renamed`，改名的另有 `from`）与 `changes/file`（一个文件改动前与现在的差异：`text` 带 `hunks`，或 `binary`，或 `unavailable` 带原因），及 `ChangesListResultSchema`、`ChangesFileParamsSchema`、`ChangesFileResultSchema`。与上一节同一批，协议号同为 `0.5.0`。
- @aalis/plugin-session-server：实现这两个方法。改动前的内容取检查点的备份，现在的内容按这条连接经触及服务签发凭据、开本机文件视图读；差异从第 1 行编号、每块带 3 行上下文，增删的行数超过 1000 时写明差异太大，现在的文件超过 10 MB 的不读、写明原因；任一侧含 NUL 或不是合法 UTF-8 的按二进制。
- @aalis/api-webui：`HOST_PANEL_TABS` 末尾加 `changes`，已有的布局记录读出时补上它、开着。
- @aalis/plugin-webui-client：会话面板新增「改动」标签（功能位 `changes` 为真时有），列出改过的文件，点开看与改动前的差异，一轮结束时重取；`DiffView` 在块与块之间画一条虚线。

### `/diff` 看 git 工作树

- @aalis/plugin-tool-system：新增 `/diff` 指令（只有 owner、不确认）：看会话当前目录的 git 工作树。同 `exec` 先经判定，再在当前目录依次跑 `git status --short`、`git diff --cached`、`git diff`（不着色、不分页，按档位在沙箱里或本机），回一份纯文本：头一行写目录，各段写成 `$ 命令` 加它的输出，git 的输出超过 400 行只列前 400 行、写明其余几行没有列出。某一条失败（如不是 git 仓库）照它的输出回、后面的不再跑；起不了 git 时写明。关闭档里判定拒，回它的原因。判定要问的（如没有可用的沙箱、要在本机执行）当面问发指令的 owner，回 `y` 才执行；问不到人或发指令的不是 owner 时直接拒。新增可选依赖 `authority`，依赖加 `@aalis/api-authority`。
- @aalis/api-commands：`CommandArgv.session` 加可选的 `confirm(question)`：向发出者本人当面问一句，回 `y` 为确认，回别的、时限内不回为取消；只有人亲手敲的指令有。
- @aalis/plugin-commands：人亲手输入的指令的处理函数拿得到 `session.confirm`，与声明了确认的指令执行前的意图确认同一个入口：问句之后接上同一句怎么回与时限（60 秒），只认发出者本人在这个会话里的下一条消息，这条回复不往下走。指令的确认问句照旧。

### 回复下面的缓存命中

- @aalis/schema-message：`OutgoingMessage.modelInfo`（存档元数据 `ModelInfo` 同形）加可选的 `cachedPromptTokens`：`promptTokens` 那一次调用里命中服务商缓存的部分，那次调用没报时没有。
- @aalis/plugin-agent：回复记的 `modelInfo` 带上 `cachedPromptTokens`，与 `promptTokens` 取这一轮最后一次调用报的；那次没报时不写，不沿用之前几次报的，报 0 的照写。
- @aalis/api-session-protocol：`agent-message` 的 `model` 加可选的 `cachedPromptTokens`（加法，协议号不变）。
- @aalis/plugin-session-server：实时推送与历史里的回复都带上它，取法同 `promptTokens`。
- @aalis/plugin-webui-client：回复下面的输入写成「输入 1.2k（缓存 800）」，服务商没报缓存命中时照旧只写「输入 1.2k」。

### 已归档的会话按日期折叠

- @aalis/api-session-protocol：`sessions/list` 加两样（加法，协议号不变）：参数 `from`、`to` 按最后一次对话的时刻筛（最后一轮结束的时刻，没对话过的按建档时刻；`from` 含、`to` 不含）；`archived` 为真、不给 `parentId` 时结果带 `dates`，已归档的根会话按最后一次对话的日子分的组（新增 `DateGroupSchema` 与类型 `DateGroup`）：今天、昨天、近 7 天、近 30 天，更早的今年按月、往年按年（年里带各月），只列有会话的，日子按服务进程的时区。`archived: true` 的列表改按最后一次对话从新到旧排，原先与没归档的一样按状态与最后活动排（归档、改名都会把最后活动刷成现在）。
- @aalis/plugin-session-server：实现这两样；日期组由会话表里已归档的根会话过一遍、每条读一个时刻得出，不查库。
- @aalis/plugin-webui-client：左栏的「已归档」展开时只取日期组、列组头（只写日期），往年的年展开出月；展开一组才取它的会话，先显示 50 个，「再显示」接着显示；行上的时间写最后一次对话。原先一展开就按 200 一页把全部已归档的取完、平铺，按最后活动排。快速切换输入了字时也搜已归档的，接在没归档的后面、出处前写「已归档」。

### 归档页

- @aalis/plugin-webui-client：新增归档页 `/archive`：全部已归档的根会话一张表，列有名称、种类（我的、房间）、所在与最后一次对话，按最后一次对话（同左栏的日期组）、种类与所在（工作区或聊天窗口）筛，筛选写进地址；按标题搜；多选后批量恢复或删除（删除先确认，同房间表）。左栏「已归档」展开后，有归档的会话时组头底下是「全部归档」，进这一页。

### 新会话页的设置

- @aalis/api-session-protocol：`session/config/layer/get` 加可选参数 `newSession`（加法，协议号不变）：为真时 `layer` 只能是场所，回的是这条连接在这个工作区新建的会话此刻会有的各行（只列适用于它的项，没有本会话这一层的值），生效值与来源按它建好之后会走的链解析（全局、入口平台档、工作区场所），回包另带 `platform`；`layer` 不是场所回 `invalidParams`。
- @aalis/api-session-settings：`rows(target)` 加一种目标 `{ newSession: { place }, at? }`：在一个场所新建的根会话的行，入口平台由调用方在 `at` 里给。
- @aalis/plugin-session-settings：实现这种目标：种类取场所的种类，窗口按它的平台与类型取平台档、平台类型档，工作区按给的入口平台取平台档；与会话建好之后读到的各行相同。
- @aalis/plugin-session-server：实现 `newSession`，入口平台取这条连接身份的平台；场所键不是登记着的工作区（含聊天窗口的场所）回 `not-found`。
- @aalis/plugin-webui-client：首页与 `/new` 的新会话页有了设置：输入框旁是快捷切换；桌面与平板的右侧面板只有「设置」一个标签（与会话的「设置」标签同一份设置行），头部的「会话面板」收起、展开它；手机上从头部的「设置」在对话框里打开。显示的是新会话会继承的值，改动只记在页面上（按工作区分开，换了工作区清掉，不存进浏览器）；发第一条消息时先建会话、把改过的几项写进它这一层，再发消息；有一项写不进去时消息不发，输入框下写明是哪一项与原因，打的字与改动都留着，再发只补写没写进去的。原先新会话页没有设置，要发出第一条消息之后才能改。

### 检查点的目录名与崩溃留下的备份

- @aalis/plugin-checkpoint（破坏性）：检查点的目录名改为与会话 id、回合 id 一一对应：只留小写字母、数字与 `-`，其余每个 UTF-16 码元写成 `_` 加四位十六进制。此前 `_` 不转义、不分大小写，字面带 `_3a` 的 id 与带 `:` 的 id、只差大小写的 id 可能落到同一个目录，会话 id 为 `..` 时清单落在 `rootDir` 之外。升级前记下的检查点不能再回滚；留在 `rootDir` 下的旧目录按 `keepSessions` 淘汰，或用 `/clear.all -t checkpoint` 清掉。
- @aalis/plugin-checkpoint：进程崩溃或被杀时在跑的回合留下的备份（没有清单），在这个会话下一次提交回合时删掉；此前要等整个会话被清理或淘汰。停用时还在跑的几轮一起提交，先提交完的一轮触发的清理不会删掉还没提交的。

### 检查点的写前快照：新建的目录、权限位与大文件

- @aalis/api-checkpoint（破坏性）：`beforeMutate` 的第三个参数由读原内容的函数 `loadOriginal` 改成这次改动所经的本机文件视图（`Pick<LocalFiles, 'stat' | 'readFile'>`），原内容由检查点经它读；op 多一种 `mkdir`（视图要新建这个目录）。自定义存储后端要照改。新增依赖 `@aalis/api-storage`。
- @aalis/api-storage：`LocalStat` 加 `mode`（权限位）；`LocalFiles.writeFile` 的选项加 `mode`（新建文件时的权限位，覆写已有文件时照旧沿用原文件的）；`LocalFiles` 加 `rmdir`（只删空目录，不存在、不是目录、不空时分别抛 `ENOENT`、`ENOTDIR`、`ENOTEMPTY`）。别的本机文件视图实现要补上 `rmdir` 与 `mode`。
- @aalis/plugin-storage-local：本机文件视图要新建目录时（写文件、移动时顺带建的上级目录与 `mkdir`），对要新建的每一级从上往下先交检查点；实现 `rmdir`、`mode`。
- @aalis/plugin-checkpoint：回滚删掉这一轮新建的文件时，连同这一轮建的、已经空了的目录一起删；此前留下空目录。恢复这一轮删掉或移走的文件时照原来的权限位，此前按默认权限新建，可执行脚本丢掉执行位，0600 的凭据文件变成别人读得到。超过 `maxFileSize` 的文件不再整份读进内存，这类文件读不出时，清单里的原因从「原文件读取失败」变成「文件过大」。

### 回滚：之后改过的不覆盖、只回对话、可以撤销

- @aalis/plugin-checkpoint：回滚文件时，这一轮之后又被改过的文件（不分别的会话、回合之外、命令、转到后台的调用）不再被覆盖或删除，跳过并列出；判法是回合结束时记下每个要动的路径的样子（不存在、目录，或大小与内容的 SHA-256），回滚前比一遍。此前一律覆盖，只提示同一会话里别的回合也改过。升级前记下的检查点没有这些记录，回滚文件时一律跳过，不迁移。
- @aalis/plugin-checkpoint、@aalis/plugin-session-server、@aalis/plugin-webui-client：新增只回对话：会话协议 `turn/rewind` 的 scope 加 `chat`，只删这一轮的消息与向量条目，不碰文件；WebUI 回滚菜单多一项「回滚这一轮对话」。
- @aalis/plugin-checkpoint、@aalis/plugin-session-server、@aalis/plugin-webui-client：回滚了文件之后可以撤销一次：会话协议新增 `turn/rewind/undo`，WebUI 回滚的成功提示上有「撤销文件回滚」。撤销同样不覆盖回滚之后又被改过的文件；删掉的消息不恢复。回滚过、还没撤销的一轮不能再回滚文件，同一轮的回滚与撤销同一时刻只跑一个。
- @aalis/plugin-webui-client：之后又被改过、没有动的文件另起一条不自动消失的提示，点名列出；什么都没变、又有没能回滚的或冲突时，不再同时写「这一轮没有可以回滚的改动」。
- @aalis/api-checkpoint（破坏性）：`rollback` 多一个参数 `scope`（`RollbackScope`：`code`、`chat`、`code-and-chat`），`rollbackWithChat` 与 `RollbackWithChatResult` 删掉，新增 `undoRollback`；`RollbackResult` 删 `alsoChangedBy`、`chatDeleted`，加 `conflicts`，`deletedMessages` 与 `removedMessages` 必有。`beforeMutate` 交来的视图多要 `createReadStream`：这一轮结束时经它按流读改过的路径。
- @aalis/api-session-protocol（破坏性）：`turn/rewind` 的 scope 加 `chat`，结果删 `alsoChangedBy`、`chatDeleted`，加 `conflicts`，`deletedMessages` 必有；新增方法 `turn/rewind/undo`。

### 回滚入口只给有检查点的回合

- @aalis/plugin-webui-client：回合右上角的回滚只给有检查点的回合，菜单只出那一轮能做的：改过文件的能回滚文件，记下了对话的能删对话，两样都有的另有两样都做的一项；回滚过文件、还没撤销的不出回滚文件的两项，出「撤销文件回滚」，点了直接撤销。此前收尾了的回合一律有三项，不记检查点的会话、没改文件的一轮点了才报没有检查点或没有可以回滚的改动。
- @aalis/api-checkpoint（破坏性）：`CheckpointService` 加 `turns(sessionId)`：这个会话里有检查点的回合（`CheckpointTurn`：改没改过文件、记没记下对话、文件回滚过还没撤销），按开始的时刻新到旧；新增事件 `checkpoint:changed`（`{ sessionId? }`），能回滚的回合变了时（提交回合、回滚文件、撤销、清理）发，不带会话是哪个会话都可能变了。别的检查点实现要补上 `turns` 并发这个事件。新增依赖 `@aalis/api-events`。
- @aalis/api-session-protocol、@aalis/plugin-session-server：新增条目 `rewind`：这个会话能回滚的回合，整份替换，`itemId` 固定为 `rewind`，不是时间线上的一条；快照里有能回滚的回合时带上，`checkpoint:changed` 时推出最新的一份。
- @aalis/cli：终端的聊天区不收 `rewind` 条目，同计划、用量与排着的输入；终端不出回滚入口。
- @aalis/plugin-workflow：编排的 `event` 触发器不能订阅 `checkpoint:changed`（负载带会话 id）。

### 看图方式四档，识图模型只用选的那个，前台与后台的识图模型分开

能不能看图只看模型服务里登记的看图能力（端点报告或单模型能力覆盖），主模型与识图模型都一样；识图模型留空时不再按优先级自动挑一个能看图的模型；看不了时这一轮照常回话，交给她的正文写明原因与去哪改。

- @aalis/plugin-media（破坏性）：去掉 `vision.prefer` 与 `vision.delivery`。加按会话设的 `visionMode`（看图方式：`auto` 默认、`main`、`model`、`off`）、`visionModel`（识图模型）与 `backgroundVisionModel`（后台识图模型，留空跟随识图模型），加 `vision.background`（后台识图，默认开）。识图模型没选、不在模型服务里、没登记看图能力都算用不了，不按优先级另挑，识别失败也不换模型；原先 `vision.prefer` 留空或没命中时取优先级最高的能看图的处理器。前台（要她回的那一轮要描述时、`analyze_image`）用识图模型，后台（一到就开始的识别、判定与归档等的那一次、视频的帧）用后台识图模型；两者是同一个时这一轮等后台那一次，不同时前台另识别一次、另算识别上限，前台写回的描述不被后台的盖掉。前台识别失败的描述位写「获取或识别失败（<原因>），内容未知」，记一条 error；后台的模型用不了时图只落盘写引用，记一条 warn（同一原因一次）。关了生成描述（`vision.recognizeOnArrival`）时前台也不识别。描述缓存按模型分键，快照里不带模型的旧键不再灌回，换上后各图按模型重新识别一次。去掉「没有能看图的模型时这条消息另加一行 `[附了 N 张图，当前无法查看]`」：看不了的原因改由 agent 接在交给模型的正文后面，不进聊天记录。一条消息里的图与语音、视频分成两部分并发处理，进度各报各的（两样都要等时这一轮里是两步）；输入阶段的中间件只等语音、视频。`analyze_image` 先按看图方式定交原图还是交识图模型的描述，看不了时回原因、不读图。诊断 `media.vision` 按全局层的识图模型（与另选了的后台识图模型）报，详情是用不了的原因。新可选依赖 `session-settings`、`host-config`。
- @aalis/api-media（破坏性）：删 `MediaService.registerProcessor`、`MediaService.describe` 与 `DescribeOptions`；别的图像识别服务写成在 `capabilities` 里声明 vision 的模型服务提供者，在看图设置里选它。加 `turnImages(msg, acceptsImages)` 与类型 `TurnImages`：这一轮怎么看这条的图，交原图时都不给，`wait` 是还要等识图模型的描述，`note` 是看不了时写给主模型的一行原因。`processMessage` 带 `options.turn` 且给了 `acceptsImages` 时按看图方式开始前台识图。`DescribeImageOptions` 加 `background`（后台识别，用后台识图模型；关了生成描述或后台识图、看图方式不识别、后台识图模型用不了时回空串），不带时看图方式不识别、识图模型用不了时抛出原因；`sessionId` 另用来取这个会话的看图方式与识图模型。`DescribeVideoOptions` 加 `sessionId`。`lookupDescription` 加可选的 `sessionId`，先按这个会话的后台识图模型、再按识图模型查。去掉对 @aalis/api-llm 的依赖。
- @aalis/plugin-agent：输入带的图按 media 的 `turnImages` 定，要等描述的才在归档之前带上这一轮等（原先主模型不能看图时都等），插入点只取不用等的；看不了的，media 交回的原因接在这条输入交给模型的正文后面另起一行，记一条 error，不进聊天记录。没装 media 时，主模型能看图而存储地址读不出的图写明几张读不出（原先只记 debug、丢掉），主模型看不了时写明（原先什么也不说）。
- @aalis/plugin-webui-client：模型下拉里登记了看图能力的模型写「（能看图）」。

### 时间线上显示附件的描述

- @aalis/schema-message：`ArchivedAttachment` 加可选的 `description`（预处理识别出的描述）；`MessageAttachment.description` 的说明扩到入站：预处理识别出的描述本身，没识别、识别失败的不写，适配器不填。
- @aalis/plugin-media：图识别出的描述（缓存命中的同样）写在附件的 `description` 上，前台写的不被后台随后写回的盖掉；只写引用的（关了生成描述等）与识别失败的不写。
- @aalis/plugin-message-archive：存档的附件清单带上附件的 `description`。
- @aalis/api-session-protocol：条目里的附件（`ItemAttachmentSchema`）加可选的 `description`。
- @aalis/plugin-session-server：提问的附件带上附件清单里的描述，发出的图片、音频、视频带上占位符描述位里的描述。
- @aalis/plugin-webui-client：带描述的附件下面一行「描述」，默认收起，点开是描述，开合跟着「全部展开」「全部折叠」。

### 合并转发里的图与她发出的图按后台识图，转发里的媒体带引用

- @aalis/plugin-adapter-onebot（破坏性）：去掉 `forward.imageRecognition`。合并转发里的图按 media 的后台识别（这个会话的后台识图模型；关了生成描述、关了后台识图、看图方式是不识别或模型用不了时不识别），视频的画面按这个会话的后台识图模型。落了盘的媒体写成带引用的 `[图片: 描述 | ref:attachments:/…]` / `[图片 | ref:…]`（语音、视频按引用的种类写 `[音频 …]`、`[视频 …]`），事后可以按引用回看，原先不带引用；识别失败的只写引用、记一条 warn，原先不记。引用消息里的图按这个会话的后台识图模型与识图模型查描述缓存。
- @aalis/plugin-message-archive：她发出的网址图片补描述按后台识别，带上这个会话（后台识图模型、看图方式按会话取，不识别时不补）；视频带上这个会话。

### 交不出给主模型的图写明原因

- @aalis/plugin-media：交原图给主模型时，交不出的图（网址没取到图片的字节、格式或体积不收）在这条消息的正文后面另起一行写明几张、为什么（`[N 张图交不出：<原因>]`），记一条 error，原先只记 warn、主模型不知道少了图。动图只交抽出的帧，抽不出帧的（缺 ffmpeg、解码不了）整张不交、照上一条写明，原先整张交出。`analyze_image` 交原图交不出时回「图片交不出：<原因>」。变换按 `images` 数组认，原先按消息对象：浅拷贝的消息带着变换过的图不再变换，同一条消息换上新的图照样变换。

### 一轮带的是人，权限每次判时现查

- @aalis/api-authority（破坏性）：执行守卫上下文的 `actor`（一个授权身份）换成 `people`（这一轮的人），新增类型 `TurnPeople`：人的列表，不带等级，空列表即没有人；`UserIdentity` 去掉 `level`。`authorize`、`meetsLevel` 的第一个参数改收 `TurnPeople`：名单里每个人各自过（是 owner，或等级不低于门槛，或所属权限组覆盖这个操作），人人都过才放行，有人被封禁即拒；空名单按 0 级、没有组、不是 owner；门槛不够时拒绝语里的当前等级是没过的人里最低的。`meetsLevel(people, 'owner')` 即这一轮的人都是 owner 的账号。去掉 `turnActorOf`；`actorOf` 换成 `peopleOf`；`originTurnOf` 去掉权限服务参数，这一轮的人是各条输入的人按先后接起来、去掉平台与账号都相同的，有一条输入没有人时整轮是空名单，owner 的几个账号同在时按字面算几个人；`withinScope` 收 `people`，有主人的要这一轮恰好是主人一个人。此前几个人的话同在的一轮折成一个带其中最低等级的无主体，谁的权限组都不放行，续做与子任务带的是派生那一刻算出的等级。
- @aalis/schema-message（破坏性）：`IncomingMessage.actor` 换成 `people`（名单，`[]` 即没有人），`FromTurn.actor` 换成 `people`；去掉 `selfInitiatedActor`，没有人的注入写 `people: []`；新增 `onePerson`：名单恰好一个人时是他，几个人与没有人都取不到。
- @aalis/api-tools（破坏性）：`ToolCallContext.actor` 换成 `people`。
- @aalis/api-commands（破坏性）：`CommandArgv.session.actor`、`ExecutionInput.actor` 换成 `people`。
- @aalis/api-approval（破坏性）：`ApprovalRequest.origin` 换成 `people`（这一轮的人）。推给审批面的审批对象照旧带 `origin.actor`，由审批服务从名单得出：恰好一个人时是他，几个人时平台与账号都是空串；会话协议不变。
- @aalis/api-session-settings（破坏性）：`setAs` 的第一个参数改收这一轮的人，名单里人人都过门槛才写。
- @aalis/api-workflow（破坏性）：`runWorkflow` 的 `caller` 由 `{ platform, userId, sessionId }` 改成 `{ people, sessionId }`。
- @aalis/plugin-authority：执行守卫按名单判。几个人的一轮里要 owner 确认的工具照样出卡，只有 owner 能批，此前直接拒绝、不出卡。受信来源（`skipConfirm`）只在这一轮的人都是 owner 的账号时免确认。
- @aalis/plugin-agent：续做与子任务的一轮，名单里任何一个人与 owner 能 `/stop`；此前几个人的话同在的那一轮派生的只有 owner 能停。
- @aalis/plugin-session-server（破坏性）：审批审计的请求行 `origin` 换成 `people`（这一轮的人）。
- @aalis/plugin-scheduler（破坏性）：配置里任务的 `actorPlatform`、`actorUserId` 换成 `people`：`平台:账号` 的列表，不写按 `['webui:console']`，写 `[]` 即匿名，有一项写错这条任务不载入；`actorPlatform`、`actorUserId` 不再认，只写了它们、没写 `people` 的任务按 `webui:console` 跑。持久化文件里的任务同样改存 `people`；没有 `people` 或写坏了的（含升级前存下的 `actorPlatform`、`actorUserId`）按匿名载入并告警。`scheduler_create_job` 建的任务记这次调用那一轮的人，等级到触发时现查。`@aalis/schema-message` 由开发依赖改成依赖。
- @aalis/plugin-workflow（破坏性）：`runsFile` 里的定义者改存 `{ people: ['平台:账号', …], sha256 }`；升级前存下的 `{ platform, userId, sha256 }` 不认，那些编排没有定义者。运行身份是名单：调用者的名单都是 owner 的账号时取定义者，否则取调用者；权限服务不在时两份名单逐项相同才用，否则匿名。`@aalis/schema-message` 由开发依赖改成依赖。

### 安装集往上各级的 `node_modules` 归宿主控制面

- @aalis/plugin-reach：宿主控制面加上安装集往上各级目录的 `node_modules`（从安装集真实路径的上一级到根目录，此刻不在的也算）：依赖没装进安装集时，加载插件与插件解析依赖都按 Node 的规则往上找，在那里新建的包下次启动就会被加载。原先只列安装集里的与经链接装进来的。

### 受保护的落点改成触及插件的配置

- @aalis/api-reach（破坏性）：`protectedLists` 只生成宿主控制面与拒读清单（返回 `Omit<ProtectedLists, 'landing'>`），落点由触及服务的提供者给，`ProtectedLists` 不变；新增导出 `GIT_DIR_LANDING`（git 目录里的落点，接在 git 目录后面的正则）。
- @aalis/plugin-reach：插件配置加 `landing`（受保护的落点，一行一条：`~/` 开头的、绝对路径、存储地址、其余是接在斜杠后面的正则），默认条目就是原先写在 api-reach 里的整张清单（开机自启按平台取）；判定与沙箱的不可写清单都读它，写错了插件不激活。`~/` 开头的条目自动补上装着它的各级目录本身；按正则写的条目在数据目录里只看它下面的那一截，原先只有 `.aalis` 这样认。会话的目录所在仓库的 git 目录照旧按仓库补落点，不受这一项影响。

### 项目指令文件与 `/init`

- @aalis/plugin-reach：插件配置加 `instructionFiles`（项目指令文件名，有序列表，默认 `AALIS.md`、`AGENTS.md`，只收单段的文件名，写错了插件不激活）。项目会话里经 `agent:prompt`（锚点 `knowledge`）把项目指令交给模型：本插件内容目录（`self/reach/`）里全局的 `AALIS.md` 在最前，只在项目会话里读；再从项目根往下到当前目录，每层取列表里第一个存在的文件，按层次排；这个会话读不到的那一层（关闭档、指向拒读清单）不带。加进列表的文件不自动受保护，落点仍只看 `landing`。
- @aalis/plugin-reach：新增指令 `/init`（只有 owner）：以敲它的人的身份在这个会话里起一轮，请她读项目、在项目根写 `AALIS.md`，写它照判定（默认在落点里，非全权档要申请）；不是项目会话、注入的指令、判定写它直接拒的不起，回原因。可选依赖加 `gateway`。

### 在设置里看、换登录口令

- @aalis/api-webui：管理面路由表加 `GET /api/auth/token`（看口令与口令模式）、`POST /api/auth/token/regenerate`（换成新的随机口令）与 `POST /api/auth/token/fixed`（改成固定口令），新增类型 `TokenResponse`、`FixedTokenRequest`。
- @aalis/plugin-webui-server：实现这三条路由（要登录）。换新在 `ephemeral` 与 `persist` 模式当场换，`persist` 的先存进 token 文件，存不进去不换；`fixed` 模式回 409。改成固定口令至少 32 个字符，写进本插件的配置、按新配置重载。换了之后旧口令立即失效，开着的连接全部断开（换新以 1008「登录口令换了」关闭），`access.txt` 与运行文件写新口令。原先口令只能在配置或 `access.txt` 里看，要换得改配置或删 token 文件再重启。
- @aalis/plugin-webui-client：设置「系统」加「登录口令」：默认遮着，可显示、复制，可展开带口令的登录链接的二维码；可换新、改成固定口令，成了之后这个页面用新口令接着登录。二维码由打进前端包的 `uqr` 生成（开发依赖）。

### 全权档与命令联网的说明照实写

- @aalis/plugin-reach：`/mode` 与设置里全权档的一句说明改成「读写整台机器，受保护的也不拦，不问」：全权档的判定一律放行，原先写的「受保护的除外」不对。命令联网的说明改成只管沙箱里的命令：访问网址的工具与模型等联网的服务不看它，原先写的「工具访问网址与联网的服务都按它」与代码不符。

### 金融工具的等额本息期数与 NPV、IRR 的溢出

- @aalis/plugin-tool-math：`math_financial` 的 `loan_payment`（等额本息）期数取整后小于 1 时回错误「期数（月）取整后必须至少为 1」。原先期数为 0 时月供是本金除以 0，交回 `monthlyPayment: null` 当成功，期数为负时交回负的月供。
- @aalis/plugin-tool-math：`npv` 算出来不是有限数（累加溢出、`rate` 为 -1 时折现因子为 0、`rate` 不是数）时回错误，原先交回 `npv: null` 当成功。`irr` 的牛顿迭代在导数溢出成无穷时步长成了 0，原先当作收敛、把当时的利率当结果交回（`[-1e308, 1e308, 1e308]` 交回 10%，正确约 61.8%），现在回「无法收敛计算 IRR」。

### 一次性任务手动执行算执行过

- @aalis/plugin-scheduler：没执行过的一次性任务手动执行（计划任务页「立即执行」、服务的 `triggerJob`）与到点同一条路走：撤掉到点的定时器，先记下再执行，执行完配置里的停用、动态的从任务表与持久化文件里删掉，到点不再执行。原先手动执行只是多执行一次，不记下，到点照样再执行一次。
- @aalis/plugin-workflow、@aalis/api-workflow：`runWorkflow`（工作流页「立即运行」、`workflow_run` 都经它）手动运行时，定义的 `once` 触发器还排着（启用、没触发过）的算它触发过：记下 `firedAt`、撤掉定时器，到点不再触发。原先手动运行不碰 `once`，到点照样再运行一次。

### 文件搜索不再被成环的链接与命名管道挂住

- @aalis/plugin-tool-system：`file_search` 的目录搜索按真实路径记下走过的目录，同一个目录只走一次。原先目录里有指回上层的链接时遍历一直走下去，调用不停下就一直挂着；指到目录里别处的链接让同一批文件扫两遍、命中重复列出。扫一个文件时每一行之前看这次调用的停下信号，停下即以中止原因失败；原先只在每个文件之前看，一个大文件要扫完才停，目录里最后一个文件扫到一半停下时照常交回结果。
- @aalis/plugin-storage-local、@aalis/api-storage：本机文件视图的 `readFile` 与 `createReadStream` 只读普通文件，命名管道、设备等报「不是普通文件（命名管道、设备等），不读」，不打开。原先照常打开：命名管道打开时要等写入方，`file_read` 读它、`file_search` 搜到它都一直挂着，占着的线程停下也放不开；设备读不到头。目录搜索里这样的文件算作读不出的文件（`skippedFiles`）。

### 系统提示写明这一轮的模型

- @aalis/plugin-agent：系统提示末尾在输入约定之后加「【当前模型】」一块，写明生成这一轮回复的模型（主模型的 id），被问到是什么模型时以此为准；`token:request` 的快照按它解析出的模型同样写上。原先系统提示里没有模型，模型常按训练数据自称别的模型。系统提示在历史之前，同一会话不换模型就逐轮不变，前缀缓存照常命中。

### 向量召回也走取别的会话的规则，跨会话取法的开关一律按会话

能从哪些会话取东西只看会话管理的「取别的会话的范围」一处；用不用某种取法由提供它的插件各自开关，开关一律按会话。

- @aalis/plugin-memory-vector（破坏性）：去掉 `crossSessionMode`（跨会话检索模式：不互通、同用户增强、同平台、全部打通，默认全部打通），加按会话设的开关 `crossSessionRecall`（跨会话召回，默认开）。开着时被动召回与 `memory_recall` 里别的会话的命中逐条按会话管理的取用判定（`takeFrom`）判：被动召回只留在取用范围内的，不看主人，与跨会话历史的被动注入同一判法；`memory_recall` 照旧按这一轮的人判。关着只召回本会话树（本会话、父会话与它派出的子任务），本会话的照旧由存储只在本会话的向量里找。某一层填错的值按关着。默认从全部打通收成取用范围的默认（同平台）：别的平台的会话（群里的一轮召回不到 owner 的 WebUI 与终端会话）、会话表里没有或判不出窗口的会话不再召回，取用范围设成本会话时被动召回也只取本会话树；同平台的一对一窗口（别人与她的私聊）在范围内，被动召回照带，与跨会话历史的被动注入一样。会话管理不在时只召回本会话的。`search.userPriorityBoost` 不再只在「同用户增强」档生效：这一轮说话的人自己说的或 @ 到他的命中一律乘这个系数（默认 2，设 1 即不加权），只管排序，不放宽能取的会话。`memory_recall` 的 `scope` 去掉 `platform`，只剩 `session`（只在本会话树里找）与 `all`；结果里的 `scope` 是实际用的那一个。
- @aalis/plugin-memory-history（破坏性）：去掉 `toolEnabled`（注册 recent_messages 工具）：`recent_messages` 总是登记，用不用由「会话历史读取」工具分组按会话开关。`injectEnabled`（被动注入）改成按会话设的字段，插件配置里的是全局层，某一层填错的值按关着；原先整个插件一份。新可选依赖 `session-settings`、`host-config`。
- @aalis/plugin-session-manager：「取别的会话的范围」的说明写明它管读历史、最近消息、向量召回、文件与媒体，被动注入只取范围内的。

### 隔离档不联网写明原因

- @aalis/plugin-reach：命令联网的说明与隔离档的一句说明（设置、`/mode` 与给模型的环境说明）写明隔离档一直不联网的原因：要等命令只经本机代理出网、只通公网的做法做好。原先只写一直是关。

### 沙箱里拒连的本机端口，经 IPv4 映射的 IPv6 写法也连不上

- @aalis/plugin-sandbox-os：拒连登记的本机端口原先按 `localhost` 写一条规则，经 IPv4 映射的 IPv6 写法（`::ffff:127.0.0.1`、`::ffff:` 接本机的局域网地址）连得上：Seatbelt 不认这类地址是本机。现在 IPv4 照旧按本机的地址拒，IPv6 连这些端口不论连哪台都拒。代价是沙箱里的命令连别的机器上同号端口的 IPv6 服务、或用 IPv6 套接字以映射地址连别的机器上同号端口的 IPv4 服务，同样连不上。

### 隔离档里经 `/etc`、`/var`、`/tmp` 写的路径照真实路径判

- @aalis/plugin-sandbox-os：读限在根里时（隔离档）放了根目录下的链接 `/etc`、`/tmp`、`/var` 本身（只查属性），经它们写的路径照真实路径判。原先只放了真实路径 `/private/etc` 等，经链接的读一律被拒：`cat /etc/hosts`、经 `/etc/ssl/cert.pem` 找证书的工具都失败，主机名连 localhost 都解析不出，单条命令申请联网批了也按主机名连不上。链接指到的地方不在读的根里的，经链接照样读不到。

### 卡上的参数按原文换行

- @aalis/api-approval：新增 `paramsForCard(params)`：参数在卡上的写法，一项一行「名字: 值」，字符串的值照原文（多行的按原文换行），其余的值写成缩进两格的 JSON，续行一律再缩进两格（值里的换行冒充不了另一项）；交出原文，显示前照旧清洗。
- @aalis/plugin-webui-client：审批卡的「其余参数」与通用工具卡的参数改用它，原先整份写成 JSON，字符串里的换行显示成 `\n`；通用工具卡没有参数时不列参数，原先写 `{}`。
- @aalis/plugin-chat-approval：审批消息的「参数」改用它，多行的参数按原文换行，原先整份写成一行 JSON；截断规则不变（整段至多 500 字，保留首尾），截断之后同样按原文换行。

### 结构化输出的回复在时间线上显示正文

- @aalis/plugin-session-server：人设要求结构化输出时，她的回复在时间线上原先显示整串 JSON 信封；实时推送里回复发出时换成发往平台的正文（`outbound:message` 的 `content`，与 QQ 收到的同一份），流式期间照旧是模型的原样输出；历史里取 agent 记下的可见正文（存档元数据 `VisibleContent`），没记的照存档的正文。人设开着「客户端渲染 JSON」时平台收到的是整串 JSON，实时推送照它显示，历史里显示可见正文。
- @aalis/api-session-protocol：`agent-message` 的说明写明一轮的回复写发往平台的正文（只改说明，形状与协议号不变）。

### 时间线的工具调用按批收起

- @aalis/api-session-protocol：`tool-call` 条目加 `batch`（可选），模型同一次回复里发出的调用相同、别的不同；开始执行时带上，还在生成参数的、生成了却没有执行的、旧存档里没记调用 id 的没有。只加字段，协议号不变。
- @aalis/plugin-session-server：实时推送按 `agent:llm:after` 给工具卡分批；历史按发出调用的那条回复分批（工具结果的 `toolCallId` 对回带这个调用的回复）。
- @aalis/plugin-webui-client、@aalis/cli：工具调用的收起规则由「一段里连续 3 个起（夹着的思考一起）」改成「挨着的同一批两个起」：不同批的分开收，思考与别的条目把一批隔开，没有 `batch` 的不收；有等审批、失败、还在跑的不收与还在跑的一轮末尾那一批不收照旧。两边仍是同一条规则。

### 只为找工具的调用不单独显示

- @aalis/api-tools：`RegisteredTool` 加 `lookup`，声明这个工具只为找到要用的工具、本身不做事；`getAll` 的结果带着它。
- @aalis/plugin-tools：`getAll` 交出 `lookup`。
- @aalis/plugin-tool-search：`search_tools` 声明 `lookup`。
- @aalis/api-session-protocol：`tool-call` 条目加 `lookup`（可选），从生成参数起就带上。只加字段，协议号不变。
- @aalis/plugin-session-server：实时与历史的工具卡按工具的声明标 `lookup`。
- @aalis/plugin-webui-client、@aalis/cli：带 `lookup` 的调用不占行，也不把一批隔开；失败的与等审批的照常显示。时间线原先每次用工具之前多一行「调用 search_tools」。

### 输入框的指令菜单

- @aalis/api-commands（破坏性）：`CommandService` 加必须实现的 `listFor(caller)`（实现这个服务的要补上），列出调用者能用的指令（过滤同 `/help`，分组节点不列，按点路径排），每条带说明的第一句、按调用者所在会话的语言渲染；`CommandCaller`、`CommandListing` 两个类型随之导出。
- @aalis/plugin-commands：实现 `listFor`，与 `/help` 共用同一个过滤与摘要。
- @aalis/api-session-protocol：加方法 `commands/list`（`{ sessionId }` → `{ prefix, commands: [{ name, summary }] }`），没有指令服务回 `unsupported`。只加方法，协议号不变。
- @aalis/plugin-session-server：按这条连接的身份向指令服务取列表；可选依赖加 `commands`。
- @aalis/plugin-webui-client：输入框开头敲指令前缀时弹出指令菜单，按打的字筛选，上下键选、回车或 Tab 补全（打的字已与选中的一项相同时回车照常发出）、Esc 关；每次弹出时现取列表。

### 人物关系图改由插件自带前端画，去掉声明式页面的关系图组件

- @aalis/api-webui（破坏性）：声明式页面去掉关系图组件 `graph`，连同类型 `GraphDefinition`、`GraphData`、`GraphKind`、`ChartTone` 与 `PageDataByType` 的 `graph`；组件剩表格、键值、文字、按钮组四样，主从只有表格。要画图的插件用插件前端。
- @aalis/plugin-webui-server（破坏性）：登记时不再认 `graph` 组件（按不认识的组件拒收），取数时不再核图的形状。
- @aalis/plugin-webui-client：删掉关系图组件，连同它的 d3 依赖。
- @aalis/plugin-user-relation：关系图页改成插件前端（包里的 `webui/`，随包发布）：数据源 `graph` 给节点、带类别与权重的边与疏密 `graphSpacing`，数据源 `nodeDetail` 给选中节点的属性与关系。前端自己画（SVG，力导向布局，不引外部依赖），比原先多了节点大小按 PageRank、边粗细按权重、按名字搜索与选中时聚焦邻居；手机宽度下详情排在图的下面。

### 手机宽度下输入框旁的快捷切换另起一行

- @aalis/plugin-webui-client：手机宽度下输入框旁的快捷切换另起一行，排在附件与发送键那一行之上，几个选择器照旧各自最宽到自己的内容、放不下时长的先收窄；原先与附件、发送键挤在一行，三项时每项只剩一两个字。桌面与平板宽度不变。

### 关系图的注入也走取别的会话的规则

- @aalis/plugin-user-relation（破坏性）：去掉按会话字段 `recallScope`（关系图范围：仅本会话、全部，默认全部）。注入改按会话管理的取用判定（`takeFrom`）取料：事件、实体与边（参与、人际关系、关注，事件与实体之间的关系）各按证据里记的来源会话逐条判，至少一条证据的来源会话被动的取法取得到（判定的 `passive`，见下一节）才用，与跨会话历史、向量记忆的被动注入同一判法；没有证据的（抽取时证据没核对上的、整理时推断出的）不再注入，本会话的也一样。「所属跨会话话题」的话题、挂到话题下的边与兄弟事件同样要取得到。「最近热点（全局）」只从取得到的事件与实体里取，按取得到的证据里最晚的提取时间排，原先按全图的 `lastMentionedAt` 排。默认从全部收成取用范围的默认（同平台）：别的平台的会话（群里的一轮不再带 owner 的 WebUI 与终端会话里抽出的）、会话表里没有或判不出窗口的会话里抽出的不再注入，取用范围设成本会话时只用本会话（与它派出的子任务）的；同平台的一对一窗口在范围内，照常注入。会话管理不在时只取本会话的，不在会话里的一轮不注入。摘要与整理时按全图算出的社群、PageRank 不按来处过滤。工具与 `/relation show`、`/relation orphans` 不再按这个范围收窄：原先设成仅本会话的会话里，带 `session_scope` 的工具只能取本会话，`user_relation_resolve_node`、`user_relation_find_path`、`user_relation_score`、`user_relation_shared`、`user_relation_list_edges` 与这两条指令只取本会话的事件；之后改按取用判定取（见「关系图的工具与查看指令也走取别的会话的规则」一节）。`RelationService.findPath` 去掉第四个参数 `sessionScope`，`listEdges` 去掉选项 `sessionScope`。
- @aalis/plugin-user-relation（破坏性）：`agentInjection` 从整个插件一份的开关改成按会话字段（会话设置的高级区，可按平台档、平台类型档、场所与本会话设），键名不变，插件配置里的值是全局层：每次注入按这一轮所在会话的生效值现读，关着的会话不注入，某一层填错按关着。原先关着时注入整个不登记，现在全局关着、某个会话开着时那个会话照注入。工具与 `/relation` 指令不受它影响，照旧各由 `toolsEnabled`、`commandsEnabled` 开关。`session-settings` 由必需改为可选：不在时只读插件配置里的值。
- @aalis/plugin-session-manager：「取别的会话的范围」的说明写进关系图注入。

### 被动的取法另按会话设置判

- @aalis/api-session-manager（破坏性）：取用判定 `TakeVerdict` 的 `ok: true` 一支加 `passive: boolean`，答被动的取法（自动发生、不是有人要的）能不能取；实现 `canTake` 的要补上它：同一会话、同一棵会话树为 `true`，别的在范围内、并且目标没有主人或当前会话许被动的取私聊时为 `true`，其余为 `false`。`takeFrom` 在会话管理不在时，同一会话 id 也答 `passive: true`。
- @aalis/plugin-session-manager：被动的取法能不能取按当前会话的「自动带进来的会话」`passiveScope` 判（见「未发布」开头 @aalis/plugin-session-manager 删 `takeScope` 的那一条），同一会话、同一棵会话树照答 `true`。
- @aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-user-relation：跨会话历史的被动注入、向量的被动召回与关系图的注入改看判定的 `passive`，原先看 `inRange`。工具（`recent_messages`、`memory_recall`、文件与媒体）不看它，照旧。

### 子会话不带人设

- @aalis/plugin-persona：子会话（有父会话的会话）不带人设：系统提示里没有人设卡、会话级额外提示与结构化输出说明，回复不做结构化解析、不存上一轮状态；时间与会话环境照旧。人设、额外提示、不用结构化输出、客户端渲染 JSON 四项只适用于 owner 会话与房间：子会话的设置里不列，建子会话时不写下。
- @aalis/plugin-agent：系统提示里空的段不占位：人设服务对子会话给空串时，系统提示从基础提示起，前面不留空行。

### 子代理插件取代子任务插件，会话之间传话只有一个入口

- @aalis/plugin-subtask（破坏性）：删掉，由新包 @aalis/plugin-subagent 取代：子系统 `agent`，工具分组 `subagent`（「子代理与会话间传话」），`subtask` 分组不再有。插件实例 id 随包名换成 `@aalis/plugin-subagent`，原 `@aalis/plugin-subtask` 名下的配置与按会话设的值不再读。工具改名：

  | 原工具 | 现在 |
  |---|---|
  | `create_subtask` | `subagent_create`：参数 `task`、`type`（子代理类型，不填为 `general`）、`name`；`model` 参数去掉 |
  | `check_subtask` | `subagent_wait`，`timeout_seconds` 为 0 |
  | `wait_subtasks` | `subagent_wait`：参数 `ids`，结果的列表键为 `subagents` |
  | `send_to_subtask` | `session_send`：参数 `to`（会话 id 或名字）、`message`、`wait`；也给父会话、兄弟与别的根会话传话，按读别的会话判（对方那一轮的回复交回本会话）：范围内 1 级、不确认，范围外只限 owner、要确认 |
  | `set_subtask_setting` | `subagent_set_setting`：参数 `id`、`key`、`value` |
  | `delete_subtask` | `subagent_delete`：参数 `id` |

  新增 `session_list`（列能传话的会话与它们忙不忙）与 `session_notify_idle`（另一个会话空闲时通知一次，范围内 2 级、范围外只限 owner）。
- @aalis/plugin-subagent：配置 `enabled`、`maxWaitMs`、`model`（按会话字段，显示名「子代理模型」，键名不变）、`idleDeleteHours` 照旧；新增 `maxDepth`（子代理最多几层，默认 3）、`maxConcurrent`（同一棵会话树里同时忙的子代理上限，默认 4，0 为不限）、`maxTokens`（一个 1 层子代理连同它下面各级的 token 上限，默认 0 即不限）、`maxHops`（传话链的层数上限，默认 16）。子代理能再派子代理，到 `maxDepth` 层为止。
- @aalis/plugin-subagent：子代理类型写在内容目录 `self:/subagent/types/<名字>.md`（前置块写说明、可选的工具分组与模型，正文是提示词），内置一个 `general`；子代理的工具分组取父会话此刻的与类型的交集，模型取类型的、没写时取「子代理模型」。
- @aalis/plugin-subagent（破坏性）：父会话每次调模型时插的子任务提醒、子会话回复后合成的 `report_to_parent` 一组、到期销毁前写进父会话记录的回报（`metadata.subtask`）都去掉，由结果通知取代：子代理的一轮结束时，结果以宿主通知（种类 `subagent-result`）交回派它的会话；那个会话正在跑一轮时攒到那一轮结束，同一轮派出的合成一条，经 `subagent_wait` 取走的不再通知。送进子会话的任务与传话的来源改为 `subagent:task`、`subagent:message`，`triggerType` 为 `proactive`，正文前写明从哪个会话来，不再带 `userId: parent:<id>`。`session_send` 送出时不再把已完成、出错的子会话翻回进行中（那一轮开始时会话管理照常翻），`subagent_wait` 按有没有回合在飞、有没有送达没落定判忙。
- @aalis/plugin-agent：别的会话写来的输入（`triggerType: 'proactive'`）的说明改成通用的一句：不是用户的请求，也不带任何授权，按她的判断处理，这一轮的回复交回发件的会话。用量拆分表去掉「子任务」一项。
- @aalis/api-agent（破坏性）：`TokenUsageBreakdown` 去掉 `subtask`，余下 11 桶。
- @aalis/plugin-prompt-budget：`prompt_budget_info` 的说明里桶表去掉 `subtask`。
- create-aalis：standard 档的 `@aalis/plugin-subtask` 换成 `@aalis/plugin-subagent`。

### 工作流并进子代理插件

- @aalis/plugin-workflow、@aalis/api-workflow（破坏性）：删掉，工作流并进 @aalis/plugin-subagent（显示名改为「子代理与工作流」）。编排服务 `workflow`（`WorkflowService`）不再有，别的插件不能经服务定义、运行编排；工具 `workflow_define`、`workflow_run`、`workflow_list`、`workflow_get_runs`、`workflow_remove` 与工具分组 `workflow` 照旧，由 plugin-subagent 登记；「工作流」页挪到 plugin-subagent 名下（页面 key 照旧是 `workflows`）。插件实例 id 随之换成 `@aalis/plugin-subagent`，原 `@aalis/plugin-workflow` 名下的配置不再读。
- @aalis/plugin-subagent（破坏性）：配置 `defsDir`、`runsFile`、`enableTools` 去掉，`maxRuns`（运行历史保留的条数，默认 200）挪过来。定义的位置固定在内容目录 `self:/subagent/workflows/`（本机 `<数据目录>/self/subagent/workflows/`），运行历史、once 记录与定义者记录固定在 `pluginData:/subagent/workflow-runs.json`（本机 `<数据目录>/state/plugins/subagent/workflow-runs.json`）。plugin-subagent 改为必需 cron-engine。
- @aalis/plugin-subagent（破坏性）：`agent` 与 `send-message` 节点的 `platform` 去掉；`agent` 节点新增 `subagent`（节点子代理的类型，不填为 `general`）。每个编排一个锚会话（根会话，`name` 为编排 id，记录上 `metadata.subagent.workflow` 记编排 id）：`tool` 节点在锚会话里调工具；`agent` 节点没写 `sessionId` 时在锚会话下建节点子代理，取代一次性的根会话 `workflow::<运行>::<节点>`，走子代理的同一流程与上限（层数、同一棵树的并发按先后排队、到期销毁），一次运行的节点子代理合用一份 token 预算，用完时运行按取消收尾。节点送出的指令与正文同子代理的任务与传话：来源是 `subagent:task`、`subagent:message`（原先是 `workflow:<编排>:<节点>`），正文前写明从哪个锚会话来。锚会话不跑回合：交给它的结果通知不注入，在里面订阅空闲通知回错误。删掉编排时连同它的锚会话与节点子代理删掉，激活时删掉指向已不存在的编排的锚会话。
- @aalis/plugin-subagent（破坏性）：写了 `sessionId` 的 `agent` 节点与 `send-message` 节点送进已有会话之前，运行身份要够 `session_send` 的普通门槛，不够的节点失败；权限服务不在时这两种节点失败。运行被取消、`agent` 节点超时时，停下节点开的、还没结束的那一轮（原先照常跑完）。
- @aalis/plugin-subagent（破坏性）：`workflow_define` 与 `workflow_remove` 改按定义文件的真实路径交触及的判定：定义在内容目录里，整个内容目录是落点，全权档放行，其余档要问（工作区档原先放行），关闭档拒；不存在的定义删不了，不交判定。
- 事件（破坏性）：`trigger:fired`、`workflow:run:start`、`workflow:run:done`、`workflow:run:error`、`workflow:node:done` 去掉，运行的起止看运行历史与工作流页。@aalis/plugin-scheduler 执行任务时不再广播 `trigger:fired`。
- @aalis/api-reach（破坏性）：`ReachRequest` 去掉写编排定义的 `{ effect: 'write'; workflow }`。@aalis/plugin-reach 随之去掉这种判定。
- @aalis/api-webui（破坏性）：子系统 `workflow` 去掉，工作流页随子代理插件在 `agent` 子系统下。
- create-aalis：离线的插件表去掉 `@aalis/plugin-workflow`。

### 同名的工具都留着，让位的一方以名字加短 hash 露出

- @aalis/api-authority（破坏性）：新增 `hashedName(name, source)`，只指一条登记的写法 `名字_hash`（hash 是 source 的 FNV-1a 32 位散列的前 4 位十六进制）。`ExecutionGuardContext` 加必填的 `alias`，构造守卫上下文的一方要填；`AuthorizeRequest` 加 `alias?`。全局禁用、权限组放行条目与门槛覆盖认两种写法：写名字的管所有叫这个名字的，写名字加 hash 的只管那一条；禁用与放行任一个命中即算，门槛覆盖带 hash 的那条的各项压过不带的。
- @aalis/api-tools：`RegisteredTool` 加 `place?`（只在场所键是它的会话里可见）与 `yields?`（与没声明它的同名登记让位）；`getDefinitions`、`getSummaries` 的过滤加 `sessionId`，给了另列这个会话的场所里限场所的工具；`getAll` 列每条登记（含露出 alias 的），每项加 `alias`、`exposed` 与 `place?`。绑定门面同一次激活按名字加场所替换。
- @aalis/plugin-tools：同名的工具都能用了：表的次序先比场所（处处可见的在前），再比让位，再比位次；每条登记在它可见的范围里是同名第一条的露出原名，其余露出 `名字_hash`，给模型的清单里写的就是它，按它调得到那一条，alias 永远指那一条。露出 alias 的发一条「需要处理」点名两方，同名的只剩一条时清掉；原先被压住的那条模型看不到、调不到。重名的 warn 改成「工具 "X" 重名：A 的那条用原名，B 的那条以 X_hash 露出」。限场所的工具按会话管理的 `placeOf` 出现，会话管理缺席时一条都不出现。
- @aalis/plugin-authority：权限页「操作门槛」里工具每条登记一行，行键与存下的覆盖键是 `tool:<名字_hash>`，显示名写名字与所属插件（限场所的写场所），不带 hash 的覆盖也管着这一行时写明；原先一个名字一行、存 `tool:<名字>`，已有的 `tool:<名字>` 覆盖照旧生效、管所有同名的。放行条目的可选项里工具写带 hash 的写法，带说明。禁用的拒绝语写命中的那种写法。
- @aalis/plugin-mcp-server：只列处处可见的工具，名字写露出的，调用按露出的名字或 alias 找。@aalis/plugin-agent、@aalis/plugin-tool-search 取工具清单带会话 id；@aalis/plugin-session-server 的工具卡按 alias 或露出的名字取展示种类与 `lookup`；@aalis/plugin-webui-server 的工具分组选项的成员写露出的名字。

### 被压住的同名指令以名字加短 hash 露出

- @aalis/api-commands（破坏性）：`Command` 加必填的 `alias`（只指这一层的写法，`hashedName(完整点路径名, 登记方实例 id)`，自动分组与名字相同）与 `exposed`（露出的写法），自己构造 `Command` 的一方要填。`getAll` 每个节点之后跟着它被压住的层，`get` 认 alias。`listFor` 与 `/help` 列同一批：被压住的层另列一项，`CommandListing.name` 写它的 alias。
- @aalis/plugin-commands：同名指令被压住的层以 alias 露出：`/status_3fa2` 能敲，点路径的落在末段（`/session set_3fa2`），帮助的概览与分组详情里另列一行，输入框的指令菜单（`listFor`）同样另列一项、`name` 写它的 alias；原先被压住的层敲不到、帮助只列栈顶。按 alias 执行跑那一层，权限取那一层与祖先各层里最严的；按原名执行照旧取各层里最严的。守卫上下文的 `alias` 是跑的那一层的，帮助按权限服务过滤时带上它。重名的 warn 另写被压住的那层露出的写法。
- @aalis/plugin-authority：权限页「操作门槛」里指令每一层一行，行键与存下的覆盖键是 `command:<名字_hash>`，显示名写指令与所属插件，不带 hash 的覆盖也管着这一行时写明；原先一个名字一行、存 `command:<名字>`，已有的覆盖照旧生效、管所有同名的。指令的自动分组照旧一行、行键 `command:<名字>`。放行条目的可选项里指令写带 hash 的写法。

### 起命令可另加环境变量，跑命令收结果抽成共用

- @aalis/api-sandbox：`SandboxCommand` 加 `env?`，这条命令另加的环境变量，叠在凭据给的环境上（同名的以它为准）；`prepareCommand` 在本机一路叠在宿主环境上。新增 `commandResult(launch, { signal, output, maxOutputSize })`：跑一条命令、收它的结果，交回与 `exec` 同一个形状的 JSON 文本（`exitCode`、`stdout`、`stderr`，截断、中止与被信号结束的写法同 `exec`）。
- @aalis/plugin-sandbox-os：`spawn` 把命令的 `env` 叠在凭据的沙箱环境上；读限里放的工具链目录只按凭据给的 `PATH` 算，命令的 `env` 不放宽它。
- @aalis/plugin-tool-system：`exec` 改用 `commandResult`，结果不变。

### 技能由来源经贡献点交来，写技能的工具挪进用户技能

- 新包 @aalis/api-skills：贡献点 `skills:source`（`SkillSource`：`id`、`dirs()` 交此刻的技能目录 `SkillDir { dir, place? }`、`yields?` 与没声明它的同名时让位、`remove?` 删技能文件夹）与服务描述符 `skills`（`SkillsService`：`maxSkillBytes`、`list()`、`find(name, sessionId)`；`SkillInfo` 带 `name`、`alias`、`exposed`、`description`、`dir`、`place?`、`source`）。同名规则：先比场所（处处可见的在前），再比让位，再比位次（贡献的全局键）；处处可见的在全部处处可见的里算，限场所的在处处可见的加同一场所的里算，同名第一个露出原名，其余露出 `hashedName(名字, 来源的全局键[接场所键])`。
- 新包 @aalis/util-content-dirs：本机内容目录（插件包里的、项目 `.aalis/` 下的，不在存储根里）的列、按真实路径限在根内读（只读普通文件，命名管道、设备等不打开）、限在根内删，按工作区列表取各项目的 `<root>/.aalis/<sub>`；`followDir` 跟着一个目录的变动重读：先挂递归监听再读，挂不上的由调用方按时比对快照、再试挂监听，读串行，读着时再来只排一次尾随，读失败保留上一版。
- @aalis/plugin-skills（破坏性）：只做注册表，收 `skills:source` 交来的目录，不再依赖存储、不写文件，不再读 `self:/skills/`。服务描述符 `skills` 挪到 api-skills，服务只剩 `maxSkillBytes`、`list`、`find`：去掉 `createSkill`、`updateSkill`、`deleteSkill`、`addSkillFile`、`removeSkillFile`、`listSkillFiles`、`readSkillFile`、`rescan`、`loadSkillForSession`、`getLoadedSkills`，去掉导出 `SkillsService`、`SkillFileInput`、`skills`。去掉工具 `skill_rescan`：每个目录挂递归监听，挂不上的每回合开始时比对快照、再试挂监听；各来源的目录每回合重取。写技能的五个工具挪到 plugin-custom-skills。`maxSkills` 改成每个技能目录的上限。同名的技能都留着：清单、`list_skills`、`/skills` 与设置页写露出的名字，`load_skill` 收露出的名字或 alias，`list_skills` 每项加 `source`；会话已加载的技能与正文贡献的局部 id 按 alias 记。`enabledSkills` 写名字的管所有同名的、写 alias 的只管那一个，下拉可选项的值改成 alias。限场所的技能只在场所是它的会话里，会话管理缺席时一个都不出现。每个技能目录登记成给命令只读的根，插件包里的也是。设置页列全部登记、加「来源」一列，详情加 alias、来源与场所，行键改成技能文件夹的真实路径；删除只在来源给了删除的行上，交给来源删。必需依赖去掉 storage、加 lifecycle，可选依赖加 session-manager；包依赖去掉 api-storage，加 api-authority、api-session-manager、api-skills、util-content-dirs。
- 新包 @aalis/plugin-custom-skills：用户技能。全局 `self:/custom-skills/`（激活时建出）与各项目工作区的 `<root>/.aalis/skills`（写技能时随之建出）经 `skills:source` 交给注册表，声明让位、给删除。「技能编写」组（`skill-authoring`）六个工具，owner 门槛、不声明确认：从 plugin-skills 挪来的 `skill_create`、`skill_update`、`skill_delete`、`skill_add_file`、`skill_remove_file`（名字与参数不变，原在分组 `skills`），与新的 `skill_promote`（把项目里的挪到全局）。新建落会话所在的项目，别的落全局；落下之后会与某个会话里看得见的同名技能撞上时报错；只改本插件交的技能，别的来源的回只读。写之前每个要写的文件各交一项触及判定（删除与提升按整个文件夹），过了经本机文件视图写。
- create-aalis：standard 档加装 @aalis/plugin-custom-skills。

### 用户写的文件工具

- 新包 @aalis/plugin-custom-tools：用户工具。全局 `self:/custom-tools/`（激活时建出，登记成给命令只读的根）与各项目工作区的 `<root>/.aalis/tools`（写工具时随之建出）下每个带 `tool.yaml` 的文件夹是一个工具：`tool.yaml` 写 `name`、`description`、`parameters`（可选，JSON Schema）与 `command`，命令要用的脚本放同一文件夹。合法的经工具注册表登记：分组 `custom-tools`，声明让位，项目的限场所，owner 门槛、范围内门槛 0、不声明确认，声明 `touches`（`local:exec`、`local:read`、`local:write`、`local:network`）、`sandboxed` 与可转后台。跑起来与 `exec` 同一条规则：经 `prepareCommand` 按档位在沙箱里或本机起 `/bin/sh -c <command>`（Windows 为 `cmd /c`），没有沙箱时按在沙箱外执行交判定，工作目录是会话的当前目录；参数不拼进命令行，经环境变量 `ARG_<参数名>`（字符串原样，其余为 JSON）交给命令，`TOOL_DIR` 是工具文件夹；结果经 `commandResult` 整理。不合法的（名字、说明、命令、参数表的写法，保留参数 `_approval`，超过 `maxFileBytes`，同一级重名的后一个）不登记，发「需要处理」写明文件与原因，改对后清掉并登记。每一级跟着目录读，挂不上监听的每回合开始时比对；回合开始时另对一遍项目工作区，取消登记的项目撤回它的工具；`tool.yaml` 原文没变的不重登。「工具编写」组（`tool-authoring`）五个工具，owner 门槛、不声明确认：`custom_tool_create`、`custom_tool_update`、`custom_tool_delete`、`custom_tool_promote`（把项目里的挪到全局）、`custom_tool_show`（看 `tool.yaml` 原文、文件列表与路径）；新建落会话所在的项目，别的落全局，撞名规则与只改自己的同用户技能；写之前每个要写或删的文件各交一项触及判定（删除与提升按整个文件夹，查看按 `tool.yaml` 交一项读）。配置 `maxFileBytes`（默认 200000）与 `maxOutputSize`（默认 65536）。
- create-aalis：standard 档加装 @aalis/plugin-custom-tools。

### 数据目录里的插件改名 plugin-custom-plugins

- @aalis/plugin-custom-plugins（破坏性）：由 @aalis/plugin-plugins 改名，与用户技能的 plugin-custom-skills、用户写的文件工具的 plugin-custom-tools 同一类。内容目录随包名改成 `self:/custom-plugins`（本地存储下是 `<数据目录>/self/custom-plugins/`），原先是 `self:/plugins`；装载、对一遍与卸下的做法不变。
- create-aalis：standard 及以上各档带的这个包随之改名。

### `/skills` 能带技能名与后面的话

- @aalis/api-commands（破坏性）：`CommandHandler` 的返回多了一种 `CommandContinuation`（`{ continueWith }`）：入站消息里的这条指令以那段话为正文接着往下走（触发判定、流量控制、交给 agent），这一轮的人、发言者、来源与平台不变，指令服务不回话；真人敲的预设 `triggerType = 'immediate'`，按点名她算；只对声明了 `immediate` 的指令生效。直接调处理函数的一方要处理它；`execute` 对它回空。`PositionalArgType` 加 `raw`：收余下的原文，从它的第一个词起到行尾照 `ExecutionInput.raw` 里敲的原样，只能写在最后，带它的指令不收选项。
- @aalis/schema-message、@aalis/api-gateway、@aalis/api-trigger：写明预设了 `triggerType = 'immediate'` 的真人消息是已定为点名她的：只有指令服务的接着走会这样预设，平台适配器仍不设；触发插件对它不再判要不要开口，禁言期与禁言关键词照查。
- @aalis/plugin-commands：处理函数交回接着走时，在 `inbound:command` 相位把消息的正文换成那段话、接着走后面的相位，真人敲的预设 `triggerType = 'immediate'`（群里不点名敲的照样开口，流控对它不查冷却与限速），聊天记录、时间线与交给她的都是这段话，指令那一截不记；排队的指令交回它不往下走，记一条错误。引号没闭合改在执行时按 `ExecutionInput.raw` 判，开在 `raw` 参数那一段里的照收；直接调 `execute` 的也按它给的 `raw` 判，原先只在入站相位判。
- @aalis/plugin-skills：`/skills 名字` 给这个会话加载那个技能（露出的名字或 alias，只认 `/skills` 列出的那些；与 `load_skill` 同一份，指令没有模型窗口，加载时不按上限判），回一句已加载；`/skills 名字 后面的话` 加载之后让这条消息以后面的话接着走；认不出的名字回原因并提示用 `/skills` 看能用的。`/skills` 改为不排队：一轮在跑时也当场执行。原先 `/skills` 后面带词回多余参数。
- @aalis/plugin-trigger-policy：预设了 `immediate` 的消息按点名放行，不再按正文识别点名。
- @aalis/plugin-trigger-laya：预设了 `immediate` 的消息不问模型、直接放行；禁言关键词照查。

### 模型请求的瞬时失败退避重试

- @aalis/api-llm：新增 `TransientError`（`TextError` 的子类，name 为 `TransientError`）与 `isTransient`（按 name 认），和登记模型时套的 `retrying(model, events)`：调用抛出 `TransientError` 时等 2、4、8 秒各重发一次，3 次都没成时抛出最后一次的错误，别的错误照原样抛出；等的时候请求的 `signal` 中止即以它的中止原因结束；`chatStream` 只在还没交出任何一块时重发；请求带会话 id 时每次重发报一步 `session:step`（kind `llm-retry`）。
- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama：连不上、按停顿计的时限到了、读应答途中连接断开与 5xx（Ollama 含带音频的请求）报成 `TransientError`，消息不变；登记模型改成 `metered(retrying(handle, events), events)`。这几类失败原先一次就报错，现在重试用尽才报，最坏多等 14 秒；超时的最坏是 4 次各等满时限。4xx（含 429）、应答不合形状、调用方中止与插件已停用照旧一次就报。

### 回合结局加「被打断」

外部条件让一轮没做完时（宿主停机、网络断开）原先记成被停下或出错，和有人停下、这一轮本身做不成混在一起。回合结局加一种 `interrupted`，与 `aborted`、`error` 互斥；按「不是 `error`、`aborted` 就算做完了」判结局的一方要改成按 `replied`、`silent` 判。

- @aalis/schema-message（破坏性）：`TurnRecord.outcome` 加 `interrupted`；`TurnStopped` 的说明写上被打断标记。
- @aalis/api-agent（破坏性）：`agent:turn:after` 的 `outcome` 随之加值，`error` 在结局为 `error` 与 `interrupted` 时都带。
- @aalis/plugin-agent（破坏性）：本插件停下（停机、重载、停用）时还在跑的一轮，与模型请求抛出 `TransientError`（重试用尽，或流式交出一块之后断开）的一轮，结局为 `interrupted`，带一句原因（前者「处理消息的插件停下了」，后者那次失败的原因），原先分别是 `aborted` 与 `error`。历史里已有这一轮的输入或工具调用时落一条被打断标记（kind 同停下标记，以「[被打断]」开头，写原因）；断网的那一种往会话发「[被打断] 原因」（原先是「[错误] 原因」），停机的不发。被人或规则停下的照旧是 `aborted`。
- @aalis/api-session-manager（破坏性）：`SessionInfo.lastTurn.outcome` 加 `interrupted`；结局为 `interrupted` 时 `lastTurn` 带原因与新字段 `origin`（这一轮的事实，schema-message 的 `FromTurn`）。
- @aalis/plugin-session-manager：被打断的一轮记下原因，并由这一轮的输入经 api-authority 的 `originTurnOf` 拼出 `origin`（没有的项不写键）；读回时 `origin` 形状不对的整个 `lastTurn` 丢掉并告警。会话状态不加值，被打断的会话收口为 `completed`。新依赖 @aalis/api-authority。
- @aalis/api-session-protocol（破坏性）：`TurnOutcomeSchema` 加 `interrupted`（回合条目的 `outcome`、会话摘要的 `lastTurn.outcome`）。
- @aalis/plugin-session-server：房间里被打断的一轮没发出的话标「没有发出：这一轮被打断」；生成了却没有执行的工具调用在被打断的一轮里收成 `aborted`（同被停下）。
- @aalis/plugin-subagent：子代理的一轮被打断时，交给父会话的结果写「这一轮被打断了（原因），没做完」，并写明要不要接着做由 owner 在它的会话里点「继续」决定、不要自己叫它接着做；`subagent_wait` 的状态加 `interrupted`，`session_send` 的 `outcome` 可以是 `interrupted`，两者都带原因；编排的 `agent` 节点只有回复了与没回复的算完成，被打断的节点失败。
- @aalis/plugin-memory-summary：回合结束时只在结局为回复了与没回复时判要不要压缩，被打断的不判（同被停下与出错）。

### 接着做被打断的一轮

被打断的一轮可以从 WebUI 与终端接着做，续的那一轮按被打断的那一轮的人与类别算。只有停机时限之内收完尾的一轮记得下被打断：停机超过时限被强行结束、进程崩溃或被杀掉时这一轮没有结局，没有「继续」。

- @aalis/api-session-protocol（破坏性）：会话摘要加必填的 `interrupted`（最近一轮被打断、现在没在跑），`reason` 在它为真时同样带最近一轮的原因；新方法 `turn/resume`（`{ sessionId }`，回 `{}`）：接着做被打断的最近一轮，最近一轮没有被打断、在跑或上一次接着做还没落定时回 `conflict`，网关不在时回 `unsupported`。「我的」区的排序在出错之后、完成未读之前加被打断。
- @aalis/plugin-session-server：实现 `interrupted` 与 `turn/resume`：经网关注入一条宿主通知（种类 `turn-resume`，来源 `session-server:resume`），`fromTurn` 取会话记下的 `lastTurn.origin`，与 `turn/send` 排在同一队里，交出就回。
- @aalis/plugin-webui-client：时间线的结局加「被打断」，最近一轮被打断、没在跑时下面写原因与「继续」；会话列表与房间组的状态加被打断（写原因，需要处理的颜色，房间组里露出），「后台」标签里子会话的状态同样加上。
- @aalis/cli：新的本地指令 `/continue`，对当前会话发 `turn/resume`；聊天区给被打断的一轮写一行，它是最近一轮、没在跑时写怎么接着做；`/resume` 列出的会话加「被打断」；参数不对时的用法与帮助页按三条指令各写一行。

### 单个工具的开关

- @aalis/api-tools（破坏性）：新增 `ToolSwitches`（键写工具名或 `名字_hash`，值 `on` 或 `off`）与 `ToolSelection`（`groups` 与 `switches`，一个会话选给模型的工具）。`ToolService.sessionGroups` 换成 `selectionOf(sessionId, platform)`，交 `ToolSelection`；`getDefinitions`、`getSummaries` 的过滤 `groups` 换成 `selection`；`ToolCallContext.enabledGroups` 换成 `selection`。一条登记选上与否：开关里有它的 `名字_hash` 按那一项，否则有原名按那一项，都没有按分组。第三方工具注册表要实现 `selectionOf`，调用方要传 `selection`。
- @aalis/plugin-tools：新增按会话字段 `toolSwitches`（单个工具的开关，默认空表，收在「高级」里，只有 owner 能改），越过工具分组开或关一个工具；列举、执行闸与近似名建议按分组与开关一起判，四个后台任务工具也认开关。
- @aalis/plugin-agent、@aalis/plugin-tool-search、@aalis/plugin-skills：按会话选的工具取清单、过闸、搜索与判 `load_skill` 看不看得见；单独关了 `load_skill` 的会话不列技能。
- @aalis/plugin-subagent：类型写了工具分组时，父会话单独关的工具照抄进子会话，单独开的只留不属于任何分组或在类型分组里的那几条（写成 `名字_hash`）。
- @aalis/plugin-mcp-server：暴露面照旧只看自己的配置，不认会话的开关。

### 用户工具卡显示命令

- @aalis/api-tools（破坏性）：`ToolDisplay` 的命令类多一种写法 `{ kind: 'command'; command; result? }`，命令写在工具定义里、不经参数交来的工具用它；按 `kind` 分支、再读 `fields` 的消费方要先看有没有 `fields`。
- @aalis/api-approval（破坏性）：`ApprovalRequest` 加必填的 `alias`（只指这一条登记的写法），卡上的事实按它取要执行的那一条的展示种类；第三方发起审批的要带上。
- @aalis/api-session-protocol（破坏性）：tool-call 条目 `display` 的命令类多一项可选的 `params`（没用在命令与目录上的其他参数，逐字）；后台任务的 `display` 不带它。
- @aalis/plugin-custom-tools：用户工具声明命令展示，工具卡与审批卡写 `tool.yaml` 里的命令原文、参数列在其他参数里，按退出码标失败。
- @aalis/plugin-session-server：工具卡只在调用所在会话看得见的登记里找展示种类（别的场所里同名的不算），审批卡按请求的 `alias` 找（同名的登记有几条时不再取到别的那一条的展示种类）；命令写在定义里的工具把当时的命令随结果落库，刷新之后照记下的显示，定义改了、撤了也一样。
- @aalis/plugin-authority：发起审批时带上 `alias`。
- @aalis/plugin-webui-client：命令卡的细节加工具名与其他参数。

### 设置里的工具页，文件夹来源的删除与提升

- @aalis/api-tools：`RegisteredTool` 加可选的 `folder`（`dir`、`remove()`、限场所的另可给 `promote()`）：登记来自本机的一个文件夹时由登记方给出，管理页据此写出位置、删除与提升，`getAll()` 不交出它。
- @aalis/api-skills：`SkillSource` 加可选的 `promote(skillDir)`：给了的来源里限场所的技能可以在设置页提升成处处可见的。
- @aalis/util-content-dirs：新增 `moveWithin(root, dir, toRoot)`，把根下的一个文件夹挪到另一个根下（要求同 `removeWithin`，目标已在时不挪）。
- @aalis/plugin-tools：设置里新增「工具」一节，列全部登记（含限场所的与露出 `名字_hash` 的）、来源、场所与让位给谁，详情里有位置、命令原文与参数表；交了文件夹的行能删，交了提升的行能提升到全局。
- @aalis/plugin-skills：技能页加「提升到全局」，限场所、来源给了提升的行才有。
- @aalis/plugin-custom-tools、@aalis/plugin-custom-skills：登记带上文件夹、来源给出提升：页面上的删除与提升交到这里，限在所在那一级的目录之下，提升前查撞名，同模型的提升工具。提升之后 alias 变了，按旧 alias 写的开关与启用不再指它。

### 会话面板只为适用与否随会话而定的页面重取适用页面

- @aalis/api-webui：页面表的一项加 `conditional?: true`，声明了 `applies` 的会话面板页面带上。
- @aalis/plugin-webui-server：组装页面表时写上 `conditional`。
- @aalis/plugin-webui-client：会话面板只在带 `conditional` 的页面推来 `page.invalidate` 时重取这个会话适用的页面；适用于全部会话的页面推来的只重取它的数据。这类页面的适用与否不会变，此前每次都多发一次 `GET /api/session-pages`，它在会话被删的那一刻推 invalidate 时，打开着那个会话的界面还会拿到 404。

### 会话右侧的工具、技能两页

- @aalis/plugin-tools：会话右侧面板新增「工具」页（从标签栏的「+」打开），分本会话、场所、全局三个标签，按这一层的生效值列分组与工具的开关状态，开与关写进这一层（单个工具的开关存 alias）；「恢复继承」（全局标签上是「恢复默认」）清掉这一层的工具分组与开关。按会话读写改经会话设置的管理面 `sessionSettings`，不再用 `sessionFields`。
- @aalis/plugin-skills：会话右侧面板新增「技能」页，三个标签同上，按这一层「启用的技能」的生效值列状态，启用与停用写进这一层；本会话选的工具里没有 `load_skill` 时写明。按会话读写改经 `sessionSettings`，另加必需依赖 `events`（设置变了时重取）。
- @aalis/api-session-settings：管理面的说明里加上给自己的项做会话面板页的插件。

### 终端的输入框按 Tab 补全指令名

- @aalis/cli：输入框里光标前的文字是某条指令写法的开头时，按 `Tab` 补全指令名（参数不补）。候选是会话协议 `commands/list` 给的（与 WebUI 的指令菜单同一份，每次按 `Tab` 现取）加终端自己处理的三条，还没有会话或取不到时只有这三条；只有一个对得上补成它加一个空格，几个对得上补到它们共同的开头，已经是时在输入行下面列出它们。帮助页的编辑一节加 `Tab` 一行。原先 `Tab` 在输入框里不起作用。

### 浏览器工具的页数上限与导航出错的新页面

- @aalis/plugin-tool-browser：页数到 `maxPages` 时开新页面只关没有调用在用的页面（其中最久没访问的那个）；原先不看在不在用，正在那一页上的点击、输入等（可能是别的会话的）随之失败。开着的页面都有调用在用时一页不关，`browser_navigate` 报错「页数已到上限 N，开着的页面都有调用在用、关不了：稍后再开新页面，或带 pageId 在本会话已开的页面上导航」，不开新页面。
- @aalis/plugin-tool-browser：`browser_navigate` 开了新页面之后出错（导航失败、超时等）时，这一页没有别的调用在用就关掉、从页面表里摘掉；原先留在页面表里占着页数，它的 `pageId` 又没交给模型，模型关不掉。带 `pageId` 复用的页面出错时照旧开着。
- @aalis/plugin-tool-browser：配置 `maxPages` 不小于 1，小于 1 的按默认值 5 并告警；原先小于 1 的按 1 页算。
- @aalis/plugin-tool-browser：页数含正在开、还没开好的页面（算在用，不会被挑去关）；原先只数开好的页面，几次导航同时开新页面时都在开好之前查上限，开出来的页数可以超过 `maxPages`。

### 识别途中附件列表变了，描述跟着附件写回

- @aalis/plugin-media：`processMessage` 写回时，把这条消息此刻的附件逐个按 `data` 对上这次处理的附件（同一个 `data` 出现几次的按先后一一对上），描述位、识别出的描述、落盘的地址（`ref`）与补上的 `mimeType` 写到对上的那一个身上；识别途中被输入阶段的中间件删掉的、新加的与换了 `data` 的不写，描述位与写回时的附件一样长。原先按下标对齐：中间件增、删或换了附件的顺序时，描述写到别的附件上，存档补上的描述随之错位。
- @aalis/api-media：`processMessage` 的说明写明写回按 `data` 对上。

### 会话附件服务不再一直记着没有附件的会话目录

- @aalis/plugin-session-manager：会话附件服务按会话目录记着的排队、索引与说明，在一个目录上的操作做完、后面没有排着的时，索引里没有附件也不知道目录在的（删光的、只列过而没有附件的、不在的）不再记着，再用到时重新看目录；同一个目录上的操作照旧一个接一个做，有附件的目录照旧记着索引与说明。原先用过的每个会话目录都一直记着：附件删光的留着一个空索引，建档、改名过而没有附件目录的会话也留一项，实例跑得越久越多。

### QQ 上没收到过申请事件的加群申请与入群邀请也处理得了

- @aalis/plugin-adapter-onebot：处理群请求时，没登记的（机器人离线时提交的、适配器重启之前收到的）经 `get_group_system_msg` 在实现端待处理的列表里按群号、申请人与类型找没处理过的那一条，用实现端给的标识（`flag`，没有时 `request_id`）调 `set_group_add_request`。原先只认收到过申请事件的：列表工具列得出的申请批不了，报没有这条申请。平铺的回包不分类型，条目写明入群者时按它分，同一个人邀本账号入群的邀请不会当成他的加群申请批掉。连接不可用时先报连接不可用（原先没登记的先报没有这条申请）；回包认不出、实现端不支持这个动作或查询失败时报那个错。
- @aalis/plugin-tool-onebot：`onebot_approve_join_request`、`onebot_handle_group_invite` 的说明去掉「仅在收到通知后才有效」。工具仍只收申请人与群号，不收申请的标识。

### 合并转发里的媒体识别受一条消息的识别上限管

- @aalis/api-media（破坏性）：`MediaService` 加必填的只读项 `recognitionTimeoutMs`（一条消息的识别上限，毫秒）；收到消息时替它识别别处媒体的调用方照同一个上限。第三方的媒体服务要补上它。
- @aalis/plugin-media：服务按配置的 `recognitionTimeoutMs` 交出它。
- @aalis/plugin-adapter-onebot：展开合并转发时识别里面的图、语音、视频受这个上限管，一次展开共用一个、从开始展开算（收到的消息里的转发一次，它引用的消息里没展开过的转发另一次）：到时还在识别的不再等（识别不理会中止信号时也不等），交给识别的中止信号随之断开，还没轮到的不再开始，都按识别失败处理，只写引用、记一条「识别超时（N 秒）」的 warn。原先这段识别没有上限：识别模型卡住时这条消息一直交不出，同一个会话后面收到的也一直挡着。写摘要仍不另设时限。

### Excel 的数据验证最多设到 XFC 列

- @aalis/plugin-office：`excel_set_validation` 的区域碰到最后一列 `XFD` 时报错、不改工作簿。原先照设，之后这份工作簿每次保存都失败（ExcelJS 保存时要取区域右边一列）。

### Excel 工作簿的总量上限

- @aalis/plugin-office：往工作簿里写格的五个工具（`excel_set_cells`、`excel_merge_cells`、`excel_set_formula`、`excel_set_style`、`excel_set_validation`）按整本的格数把关：从 A1 起算（每行从 A 列数到这一行最后一格，空着的格也算，空行算一格），各张表合计最多 1000000 格，写入后超过的报错、不改工作簿。原先只限单次 100000 格，一次次累积没有上限，保存时一次写出，能把进程与内存一起拖住。`excel_set_formula` 的地址改按区域工具的写法解析：列字母不分大小写（原先小写的报错），超出 Excel 行列上限的报与区域工具同一句错（原先第 1048577 行照写）。

### 沙箱里的命令联网只经网络服务的公网代理

沙箱里的命令联网时，出网只连得上网络服务给触及插件这个实例的公网代理（只放行公网），环境里的代理变量指向它。原先联网时放开全部出网、只拒各插件登记的本机端口：命令经登录环境里的代理变量指向的本机代理能连到本机的任何端口，没登记的本机服务直连也拒不住。代价：不走 HTTP 代理的程序（ssh、多数数据库客户端、ping）在沙箱里连不上；命令连本机的服务（含它自己起的）被拒，要申请在本机执行。

- @aalis/api-reach（破坏性）：删 `ReachService.guardLocalPort`、`loopbackPort` 与 `ReachInput`、`LocalReach`、`SandboxPolicy` 的 `localPorts`，描述符只校验只读根的登记。`SandboxPolicy.network` 由 `'off' | 'on'` 改为 `'off' | { proxyPort }`：联网时出网只连得上本机这个端口上的公网代理。`ReachInput` 加必填的 `proxy`（新类型 `CommandProxy`：代理的 `{ port }`，或给不出时的原因 `{ unavailable }`），`LocalReach` 带上它，该联网而给不出端口的策略为 `off`。新增 `commandOnline(reach, approved)`（沙箱里的命令该不该联网）与 `ReachCredential.networkUnavailable`（该联网却没有公网代理可连时的原因）。隔离档的属性 `network` 由 `never` 改为 `off`，`TierTraits.network` 去掉 `never`：隔离档的命令联网与只读档一样缺省关，设置 `commandNetwork` 设成开或单条命令批了联网时开；档位之间的宽窄关系不变。
- @aalis/plugin-reach（破坏性）：新增可选依赖 `network`，签发凭据时取网络服务给本实例的公网代理（`publicProxy`）；网络服务缺席或取不到时，该联网的命令按断网跑、结果写明原因，不退回直连。沙箱里的命令环境去掉登录环境里的代理变量一族，联网时写上指向公网代理的 `HTTP_PROXY`、`HTTPS_PROXY`、`http_proxy`、`https_proxy`、`npm_config_proxy`、`npm_config_https_proxy` 与 `NODE_USE_ENV_PROXY=1`（不写 `NO_PROXY`）；在本机执行的照旧是完整的登录环境。隔离档的设置 `commandNetwork` 由不起作用改为起作用，隔离档的说明改成「默认不联网」，命令联网设置的说明写明只经公网代理、连不上本机与内网。端口登记去掉。新依赖 @aalis/api-network。
- @aalis/plugin-sandbox-os（破坏性）：联网时 Seatbelt 出网只放 IPv4 连本机公网代理的那个端口，直连远端、连本机别的端口与 IPv6 都拒；命令起的服务照样能监听、应答。不再放解析主机名的 socket（`/private/var/run/mDNSResponder`）：主机名交给代理解析。
- @aalis/api-sandbox：`prepareCommand` 在沙箱里起的命令该联网却没有公网代理可连时照起、按断网跑，结果的错误输出末尾写「[这条命令没联网：原因]」。
- @aalis/plugin-network：监听端口不再登记给触及，去掉可选依赖 `reach`。
- @aalis/plugin-adapter-onebot、@aalis/plugin-asr-openai、@aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-llm-openai、@aalis/plugin-maimai、@aalis/plugin-memory-mongodb、@aalis/plugin-okx-trading、@aalis/plugin-trigger-laya：连的本机服务不再登记端口，去掉可选依赖 `reach`。

### 子进程经代理出口时 Node 自带的 fetch 也认代理

- @aalis/plugin-network：`childEnv` 经代理出口时另写 `NODE_USE_ENV_PROXY=1`。原先只写代理变量，Node 自带的 fetch 与 http 默认不认它们：Node 写的子进程（如 MCP 服务器）用自带的 fetch 联网时不经出口，直连出去；直连时照旧不写。

### 表达式计算的整数函数算准，超出安全整数时报错

- @aalis/plugin-tool-math（破坏性）：`math_eval` 的 `factorial`、`comb`、`perm`、`lcm` 改用整数运算，结果在安全整数以内时交回精确值，大于 2^53−1 时回错误「结果大于 9007199254740991，超出可算的范围」，阶乘因此最大 18!。`math_calculus` 的表达式用同一个求值器，同样如此。原先用浮点算，结果超过 2^53 后只是近似值，却当准确值交回：C(60,30) 交回 118264581564861420（精确值 118264581564861424），25! 与 C(100,50) 交回科学计数法的近似数；最小公倍数拿舍入过的值再算，`lcm(lcm(94906297, 94906319), 94906297)` 交回约 8.5×10^23（精确值 9007207298190743）；组合数逐步乘除，结果在安全整数以内也会差 1，如 C(56,28) 交回 7648690600760441（精确值 7648690600760440）。原先阶乘最大 170!，大于它报「阶乘溢出（最大支持 170!）」，组合数的 min(k, n−k)、排列数的 k 超过 100000 时报计算量过大，现在都按结果大小判。
- @aalis/plugin-tool-math（破坏性）：`math_eval` 与 `math_calculus` 表达式里 `comb`、`perm`、`gcd`、`lcm` 的参数取整后须是安全整数，否则回错误「comb 的参数必须是有限数，取整后绝对值不超过 9007199254740991」（函数名随调用的那个）。更大的数在浮点里不一定是写下的那个数，原先照算、把不是原题的结果当成功交回：`comb(9007199254740993, 9007199254740992)` 的两个参数都成了 2^53，交回 1（应为 9007199254740993），`gcd(9007199254740993, 3)` 交回 1（应为 3）；不是有限数的参数让 `lcm(2, inf)` 交回 `null`，`gcd(3, sqrt(-1))` 交回 3。能精确表示的大数（如 1e18）也回错误。

### 下载工具不再每次确认

- @aalis/plugin-tool-system：`http_download` 去掉确认声明（`{ level: 'owner', confirm: false }`），与 `file_write` 同一条规则：存到哪按写交触及的判定，问不问只看档位与判定（工作区档存在围栏内的直接存，存到围栏外与受保护的落点要批）。原先每次下载都要 owner 批。

### office 保存时可以换个位置

- @aalis/plugin-office：`doc_save`、`excel_save`、`ppt_save`、`pdf_save` 加可选参数 `filename`：给了存到它（写法同新建文档时的文件名，同样按写交触及的判定），不给存到新建文档时给的位置。原先只能存到新建时给的位置：那里没批时文档虽然留着，换不了位置，只能重建。

### Ollama 的上下文长度与回复上限缺省调大

- @aalis/plugin-llm-ollama：配置 `contextLength`（上下文窗口，num_ctx）的缺省由 8192 改为 32768，`maxTokens`（单次回复最大生成 token 数，num_predict）由 4096 改为 8192。原先的缺省装不下自带的后台抽取：关系图一次读约一万多、写两千多 token，回复又与系统提示、工具、历史共用窗口。窗口越大，模型载入时占的内存越多：内存小的机器载入大模型放不下时 Ollama 报错，把这两项调小。配置里写了这两项的不受影响。

### 「Agent 服务不可用」指向 /doctor

- @aalis/plugin-gateway：agent 不在时（如模型插件都没起来）网关回的那句改为「[系统] Agent 服务不可用，请检查插件配置，或用 /doctor 查看原因。」（英文同改），原先不写去哪查。

### 聊天窗口里的审批卡直接发，不判在场

- @aalis/api-approval（破坏性）：聊天窗口不再按发言者接入、不判在场。`registerSurface(name, windows?)` 加可选的聊天窗口推送：给了的审批面接着聊天窗口，根会话是聊天窗口（会话管理记了聊天窗口的根会话，群与私聊一样，连同它的子会话）的审批一推出就推给它，不看那里有谁，接上时补推还没结的；这些审批因此一直有覆盖，不按没人在场（`absent`）结算，没人批就等满时限按超时结算。审批面句柄 `ApprovalSurface` 与服务的 `SurfaceBinding` 加 `respond(who, answer)`：窗口里的应答带上回复的人，由服务核他能不能批，只认根会话是聊天窗口的审批，登记时没给 `windows` 的一律回 `not-found`。去掉 `AttendScope` 与 `attend` 的第三个参数，接入句柄 `ApprovalAttendance` 去掉 `undelivered` 与 `present()`；`ApprovalService.attachSurface` 加第三个参数 `windows`。替换审批服务的实现要跟着改。
- @aalis/plugin-session-server：照上面实现。WebUI 与终端的在场、重连宽限与发起时没人在场即拒照旧。
- @aalis/plugin-chat-approval（破坏性）：这个窗口发起的审批一推出就发进这个窗口，不再要求能批的人最近 10 分钟在这个窗口里亲手说过话，也不再因此按没人在场当场拒绝；群与私聊一样，owner 私聊里只有 owner 能批的卡同样不要求她最近说过话。窗口里任何人引用回复都先核身份，能批的人的应答算数，其余回「应答没有生效」；没人批就等满时限（1 分钟）过期。审批消息没送达或结果未知时不再重发，在 WebUI 或终端处理，否则等满时限过期。不再依赖 @aalis/api-events。

### 沙箱里的命令查不到沙箱外进程的命令参数与环境

- @aalis/plugin-sandbox-os：Seatbelt 的规则不再放读进程命令参数与环境的 sysctl（`kern.procargs`、`kern.procargs2`），进程信息（`process-info-pidinfo`）只查得到同一沙箱里的进程。沙箱外同一用户的进程（终端、编辑器、Aalis 自己）与别的命令的沙箱里的进程，命令参数、环境变量、可执行文件的路径与资源用量在沙箱里都查不到；自己与自己起的子进程照旧。原先沙箱里的命令经 sysctl 读得到这台机器上同一用户的进程的命令参数与环境，里面的令牌随之读得出来。进程列表（pid、短名、属主）照样看得到。

### 读限在根里的沙箱里 sh 不报错，git、python3 照常

- @aalis/plugin-sandbox-os：读限在根里时（隔离档）系统目录加上 `/private/var/select`。原先读不到它：每条经 `/bin/sh` 跑的命令错误输出先多一行「Error opening /private/var/select/sh」，`/usr/bin/git`、`/usr/bin/python3` 这类命令行工具的转发程序找不到开发者目录、起不来。这个目录里只有选用哪个 shell 与哪份开发者目录的两个链接。

### 会话不再记 worktree

会话管理在根会话上记着本会话树的 worktree，触及把它们算进可写范围、加附加目录时查与它们重叠；记录的入口没有调用方，附加目录做的是同一件事，也能指到任意 worktree。这一套去掉。

- @aalis/api-session-manager（破坏性）：删 `SessionInfo.worktrees` 与 `SessionManagerService.addWorktree`。自己实现会话管理的去掉它们。
- @aalis/plugin-session-manager：读表时旧记录上的 `worktrees` 按不认识的字段原样留着、不告警（原先类型不对或不是绝对路径时去掉并告警）。
- @aalis/api-reach（破坏性）：`ReachInput` 删 `worktrees`，围栏是场所的主目录与附加目录；`addDir` 只判与场所的主目录、已有的附加目录重叠。
- @aalis/plugin-reach：签发凭据不再取根会话上的 worktree，仓库的 git 目录只从主目录与附加目录往上找；附加目录重叠的原因不再提 worktree。要让会话写某个 worktree，把它加成附加目录（`/dir add`）。

### `/dir add`、`/dir rm` 的目录是指令名后面的整段

- @aalis/plugin-reach：`/dir add`、`/dir rm` 把指令名后面的整段（去掉首尾空白）原样当一个路径，不拆词、不认引号：名字里带空格、撇号的目录照原样写就行，原先按词拆，带空白的要加引号，不加时多出来的词报错。行为变化：照旧加了引号的写法现在连引号一起算进路径、回「只收绝对路径或 ~ 开头的写法」；名字以空白开头或结尾的目录写不进来。`/dir status` 列出记下的原样写法，不再为照抄回去加引号。

### 设置里同名的项目工作区带上区分段

- @aalis/plugin-webui-client：会话设置的层称呼里，同名的项目工作区与左栏同一个叫法，名字后面带区分段（如「工作区「app · work」」「工作区「app · personal」」），按会话列表里的工作区算：会话默认的层列表、选中那一层的标题与搜索，会话的「设置」标签与新会话页设置里的「来自」「这里还被…覆盖」，插件详情的「另有 N 处设置」。原先这几处照会话设置给的写「工作区「app」」，两个分不出。不重名的照旧。

### 关系图的工具与查看指令也走取别的会话的规则

- @aalis/plugin-user-relation（破坏性）：读图的 17 个工具（检索、分析与社群，改图的 7 个除外）与 `/relation show`、`/relation orphans` 按这一轮的人过会话管理的取用判定，与 `recent_messages`、`memory_recall` 同一判法：事件、实体与边各按证据里记的来源会话逐条判，至少一条证据的来源会话对这一轮的人在取用范围内（一对一窗口与 owner 的面只算这一轮恰好是主人一个人的）才取，没有证据的不取；人物只取有取得到的边连着的，连着不取的事件、实体的边一并不取。查、找路径、算分与分社群都在这部分图上做，节点 id 不在其中的回「节点不存在」。这一轮的人人人都够工具的普通门槛（权限服务按 owner 的覆盖与权限组判）时取全图，指令只给 owner；权限服务不在时只取范围内的，会话管理不在时只取本会话的。带 `session_scope` 的工具在取得到的部分上再按它收窄。`/relation orphans` 在这部分图上判孤立，只有取不到的边连着的事件、实体也算孤立，孤立的人只有 owner 看得到。原先工具与这两条指令取全图。
- @aalis/plugin-user-relation（破坏性）：读图的工具的权限声明由 0 级、不确认改为普通门槛只有 owner、范围内门槛 0、不确认，并声明 `touches: ['session:read']`（取之前交空列表过守卫）：0 级起照常调得了，拿到范围内的；`authorityOverrides` 里对这些工具写的 `level` 改管范围外的门槛，要改谁调得了写 `inScope`。改图的工具与指令的声明不变。
- @aalis/plugin-user-relation：`RelationService` 的 `searchPersons`、`searchEntities`、`searchEvents`、`listEdges`、`getTimeline`、`getCommunityOverview` 与 `computeDirectionalDegree` 的选项多收 `_snapshot`，`findPath`、`computeNodeScore`、`getCommunityBridge`、`getNeighborhood` 多收末一个参数 `_snapshot`：在给的图上算，不给时读全图，与 `traverseSubgraph`、`scoreBetween`、`getCommunityPeers` 已有的同名参数一样。
- @aalis/plugin-session-manager：「取别的会话的范围」的说明里，取东西的几种由「关系图注入」改为「关系图」。

### 关系图长任务的立即回执走网关

- @aalis/plugin-user-relation：`/relation` 长任务开始时的立即回执与指令的回复同一条路：经网关出站（`source: 'command'`，过 `outbound:dispatch` 钩子链），发到指令所在的会话与会话的平台，由网关按会话的语言渲染。原先直接调认领这个会话的平台适配器发出，不过网关的钩子链。可选服务去掉 `platform` 与 `i18n`，加 `gateway`；网关不在时不发回执。

### 关系图的注入只用有取得到的边连着的人物

- @aalis/plugin-user-relation：注入取料时人物只用有用得上的边连着的，与工具、`/relation` 查看指令同一条（取得到的那部分图由同一处算出）。原先注入留下所有人物，群里的一轮「同社群活跃成员」会列出只在范围外的会话里出现过的人。

### 市场与「开始使用」写插件的显示名

- 第一方插件（`keywords` 含 `aalis-plugin` 的 72 个包）：package.json 顶层加 `displayName`，与插件定义的显示名原文相同。它只是一个字符串，不随读者的语言换：装前读不到插件自己的字典。
- create-aalis-plugin：生成的 package.json 同样在顶层写 `displayName`。
- @aalis/api-webui：`MarketplacePackage` 加可选的 `displayName`。
- @aalis/plugin-webui-server：`GET /api/marketplace` 的卡片带上包清单顶层的 `displayName`（非空字符串才认）：已装的取本地这份（装在安装集里的与工作区的都读），没装的取安装源上的最新版，与 `provides` 同一取法；`q` 也在显示名里找。
- @aalis/plugin-webui-client：市场的条目与「开始使用」里没装的包写显示名，包没写时写包名，原先都写包名；市场的搜索也匹配显示名。

### 市场更新时新代码导入失败，装回旧版

- @aalis/plugin-package-manager：更新时原地换代码、某个包的新代码导入失败（插件来源记下了原因：导入时抛错、交不出同名的定义）时，照回滚凭据就地装回更新前的版本：还原 package.json 与锁文件，都还原了再钉回旧版装一遍，与重启回滚交给宿主的是同一份；回执 `ok` 为 false，写出导入失败的原因。导入失败的与排在它后面的包还跑着旧代码，不重启；排在它前面、已换上新代码的随一次不带回滚凭据的重启换回，宿主不能重启时回执写明手动重启后换回。装回没做完（文件没还原成就不再装，或钉回旧版的安装失败）时不重启，回执写明怎样手动装回。原先照旧重启，重启后宿主装的是盘上的新版，导入照样失败、插件不在，回滚凭据只管宿主起不来。没换上而插件来源没记下原因的（如内核拒收了新定义）照旧重启。
- @aalis/api-package-manager：`update` 的说明写明这一情形；`UpdateResult.restarting` 在 `ok` 为 false 时也可能为 true（装回旧版之后为换回已换上的新代码重启），调用方同样要在进程退出前发出响应、进入等待重连。

### 登录 cookie 名带端口

- @aalis/plugin-webui-server（破坏性）：登录 cookie 名由 `aalis_webui_token` 改为 `<应用名>_webui_token_<端口>`：应用名见「应用名由宿主应用指定」一节，端口是实际监听的（配成 0 时是系统挑的那个）；运行文件里的 `cookie` 随之改。cookie 不分端口，应用名相同、端口不同的两个实例（两个数据目录各开一个端口）原先共用一个 cookie，登录一个会把另一个的顶掉，现在各认各的。升级之后与改了端口之后（含配成 0 时重载挑到另一个），原先的 cookie 不再认，浏览器要重新登录一次；自己拼 cookie 名的脚本改用运行文件里的 `cookie`。

### 启停与卸载当场记进配置，回执不等插件做完

- @aalis/plugin-webui-server（破坏性）：`POST /api/plugins/:name/enable` 与 `/disable` 在内核受理时就把启停写进配置文档（`disabledPlugins`）、落盘并回执，不等这一次激活落定或插件关完：内核受理与否在调用当场定下，路由等这一轮的微任务走完再看，被拒的照旧回 404 或 409、配置不变。动作已经做完的回执照旧（停用写「插件 X 已禁用」，启用按实例状态说明），还在做的写「插件 X 正在启用」「插件 X 正在停用」，结果看插件列表。原先等动作做完才写配置、才回执，插件的 `apply` 或清理不返回时这次请求一直不回、配置也没记下，强制退出后重启它回到原来的启停；现在当场回执，重启后按记下的启停登记。
- @aalis/plugin-package-manager、@aalis/api-package-manager（破坏性）：`uninstall` 发起卸下各实例之后不等它们关完，接着整理配置（清停用标记，选了时删配置段）并返回，返回时实例可能还在关，关完离开插件列表。原先等各实例关完（或包管理自己开始关）才整理配置、才返回，清理不返回时一直不返回、配置里留着停用标记。卸下失败记一条 error「卸下实例 X 失败: 原因」，回执照常；原先回 `ok: false`、不整理配置。

### 外观页行尾的开关与按钮互不压住

- @aalis/plugin-webui-client：触屏上外观页列表行尾的控件之间隔 0.5rem（原先 0.25rem）。开关的点按范围左右各伸出轨道 0.375rem，原先「会话面板标签」一节里「下移」与「显示」开关的点按范围重叠 2 像素。

### 时间线上的思考写明想了多久、用了多少 token

思考在时间线上只写「思考」，看不出在想还是想完了、想了多久。

- @aalis/api-llm：`ChatResponse.usage` 与 `ChatStreamChunk.usage` 加可选的 `reasoningTokens`：`completionTokens` 里思考用的部分，服务商不报时没有。
- @aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai：用量取应答的 `completion_tokens_details.reasoning_tokens` 填 `reasoningTokens`，流式与非流式都是。Ollama 的接口不报这一项，不变。
- @aalis/schema-message：时间线的思考段（`reasoning_text`）加可选的 `startTime`、`endTime`（这一段第一个与最后一个增量到的时刻）与 `tokens`（这次模型调用里思考用的 token）；`StreamChunkMessage` 加可选的 `reasoningTokens`。
- @aalis/plugin-agent：时间线的思考段记下第一个与最后一个增量到的时刻；服务商报了思考用的 token、这次调用推过思考时，记在这次调用的最后一段思考上，并在这次调用的增量推完之后另推一片 `reasoningTokens`。报的不是非负有限数的当没报。
- @aalis/api-session-protocol：`reasoning` 条目加可选的 `durationMs`（第一个到最后一个思考增量到的间隔）与 `tokens`。
- @aalis/plugin-session-server：思考收尾时带上用时；片段带的 `reasoningTokens` 记在最近的一段思考上，它已收尾的再推一次。历史里时间线记了时刻的思考段各是一条、带用时与 token，没记的旧数据照旧接在前一段思考后面。
- @aalis/plugin-webui-client：思考的标题在想时写「正在思考 N 秒」、每秒走一次，想完写「思考了 N 秒」，有 token 的带上 token 数；没记用时的写「思考」。

### 结构化输出的一轮流式期间只写「正在生成」

回复经结构化输出时模型流式交出的是整串 JSON 信封，时间线上先闪一串 JSON，回复发出时才换成正文。

- @aalis/api-persona：`PersonaService` 加可选方法 `hasStructuredOutput(options?)`：这个会话的回复经不经结构化输出，按会话取卡与设置；没实现的按不经。
- @aalis/plugin-persona：实现 `hasStructuredOutput`：卡有 `outputFormat`、这个会话没设「不用结构化输出」时为真，子会话为假。
- @aalis/api-session-protocol：`agent-message` 条目加可选的 `pending`（只取 `true`）：结构化输出的一轮里她说的话还没定，`text` 是信封原样。回复发出时换成正文、去掉它；没成为回复的（工具调用之前说的、重试丢掉的、没回复就收尾的一轮里说的）收起时去掉它，`text` 留原样。
- @aalis/plugin-session-server：可选使用人设服务，开轮时按这一轮的会话与平台问回复经不经结构化输出，经的话流式正文带 `pending`，快照里同样带；收起与发出时照上一条去掉。
- @aalis/plugin-webui-client：带 `pending` 的话不显示正文，只写「正在生成」，发出时换成正文。
- @aalis/cli：聊天页里带 `pending` 的话同样只写「正在生成」，发出时换成正文。

### 文件记忆的读写不随会话变长而变慢

- @aalis/plugin-memory-files：每个会话的消息分成两个文件：`messages/<文件名>.jsonl` 放没归档的，新加的 `archive/<文件名>.jsonl` 放归档了的（一行一条，不带归档标记）。归档时把这一段追加到归档文件、再把活跃文件整份换上，原先整份重写这个会话唯一的文件；活跃文件没换上时把归档文件截回原样，两边都不动，两步之间进程崩溃时这一段在两个文件里各一份（插件文档写明怎么恢复）。完整历史按时间排，同毫秒的归档文件里的在前；同一毫秒的一组里排在留下的原文之后又归档的，带 `"archived": true` 留在活跃文件，等它前面的也归档了再搬，完整历史仍是写入序。原先的单文件里带 `"archived": true` 的行照样读作归档，下一次归档时搬进归档文件。改正文、按时间戳换与删碰到哪个文件重写哪个，两个都碰到时先换归档文件，后一个出错时前一个已换上。
- @aalis/plugin-memory-files：内存里只留两个文件的位置表：每行的时间戳、在文件里的起止位置，与带没带归档标记、是不是事件标记，不留消息内容；每次用之前按文件的 inode、大小与修改时间核，变了（手改、别的实例写过）就重建，追加、归档与重写的同时改好表。取历史、完整历史、范围查询与跨会话查询按表只读要的那几行，数条数不读文件；重写只换改到的行，别的行（含手改的排版与次序）一字不动，原先改写时整份按时间重排、重新序列化。原先每次读都把整个会话文件读进来、逐行解析、排序。在 18 万条、约 120 MB 的会话上（其中 86% 已归档）取最近 520 条历史由约 0.6 秒降到第一次约 0.05 秒（建表）、之后约 1 毫秒，按时间段取 5 条上下文由约 0.6 秒降到第一次约 0.2 秒（建表）、之后不到 1 毫秒，归档一段由约 1 秒降到约 0.02 秒。81 个会话、共 64.5 万条全都建好表之后常驻约 20 MB。
- @aalis/plugin-memory-files：提供跨会话最近消息（`getRecentMessagesAcrossSessions`），新增配置 `crossSessionMaxLimit`（默认 1000，调用方要的条数超过它时收窄到它）。会话就是 `messages/` 下的活跃文件，各会话从末尾往前按位置读，凑够条数就停。跨会话历史（@aalis/plugin-memory-history）在这个后端上随之注入别的会话的近况，原先不注入。
- @aalis/plugin-memory-files：交给调用方的消息是复制的，调用方改了读回来的对象不影响存下的。
- @aalis/plugin-memory-files：重写消息文件之前核文件的身份，这次改动用到的位置表建好之后文件被手改过的不写，报错「消息文件 <文件> 在改动途中被改过，这次改动没有写入」，再做一次即按改过的文件来。

### 记忆接口的方法都必填

- @aalis/api-memory（破坏性）：`MemoryService` 的 `clearAll`、`getFullHistory`、`countHistory`、`getMessagesBySessionRange`、`getRecentMessagesAcrossSessions`、`listMetadataKeys`、`updateMessageContent`、`replaceMessageAt`、`deleteMessagesByTimestamps` 由可选改为必填，第一方的四家后端都实现了。`clearMetadataNamespaces` 一律按 `listMetadataKeys` 列键，原先后端没有它时按 `listMetadata` 枚举、读不出的条目留在库里。`readRecent`、`recentBefore`、`readSince` 只读 `getFullHistory`，参数的类型由 `Pick<MemoryService, 'getHistory' | 'getFullHistory'>` 改为 `Pick<MemoryService, 'getFullHistory'>`，原先没有 `getFullHistory` 时读 `getHistory`。
- 消费方去掉这些方法缺失时的分支，第一方后端上的行为不变：@aalis/plugin-commands 不再有「记忆后端不支持全局清空消息历史…」与「清理期间换上的记忆后端不支持全局清空」两句回执；@aalis/plugin-message-archive 一律一到就记、按时间戳补描述；@aalis/plugin-agent 设了条数线时一律先数再读；@aalis/plugin-tool-session 的区间检索不再退回扫描 5000 条历史，条数模式回显的 `includeArchived` 就是请求的值；@aalis/plugin-memory-history、@aalis/plugin-media、@aalis/plugin-image-sender、@aalis/plugin-file-reader、@aalis/plugin-tool-system 直接读完整历史与跨会话最近消息。
- @aalis/plugin-checkpoint：删对话的回滚取不到记忆服务时，原因由「当前 memory 后端不支持 deleteMessagesByTimestamps」改为「没有记忆服务，对话没有回滚」。
- @aalis/plugin-media：`update_image_description` 在记忆服务不在时回「记忆服务不可用」，原先是「记忆服务不可用或不支持内容更新」。
- @aalis/plugin-memory-vector：启动日志去掉「范围查询=可用/不可用」，不再有「当前 memory 后端不支持范围查询，contextExpand 将退化为仅命中本身」的 warn；不补收的 warn 只剩「向量存储不支持按条件删除」一种原因。

### 几个人的一轮发起的审批消息不写撤回

- @aalis/plugin-chat-approval：几个人的话同在的一轮发起的审批消息，末行去掉「要的人回复「拒绝」可以撤掉它」（英文同改），只写能批的人怎么回与几分钟内过期。这一轮没有能撤掉它的人，原先照写这一句，说过话的人照着回「拒绝」只得到「应答没有生效」。

### 服务商要原样带回的数据，缓存写入的用量

- @aalis/schema-message：`Message` 新增可选的 `replay`（新类型 `ProviderReplay`：`format` 与 `data`），是服务商在一次回复里交出、要随这条 assistant 消息原样带回同一个服务商的数据，如带签名的思考块。认得这个 `format` 的服务商按 `data` 还原这次回复，别的服务商忽略。
- @aalis/api-llm：`ChatResponse` 与 `ChatStreamChunk`（随 `done` 那一段）新增可选的 `replay`；用量新增可选的 `cacheWritePromptTokens`，是 `promptTokens` 里这次写进服务商缓存的部分。`ChatStreamChunk.usage` 的类型改为引用 `ChatResponse['usage']`。
- @aalis/plugin-agent：工具循环里把这次回复交给下一次请求时带上模型服务交的 `replay`；落库的消息不带。

### Anthropic 模型提供者

- 新包 @aalis/plugin-llm-anthropic：Anthropic Messages API 的 `llm` 提供者，经官方 SDK 连接，SDK 的 fetch 是网络服务的 `fetchFixed`，SDK 不重试，超时按停顿计。配置里的每个模型一个条目（缺省 `claude-opus-5-5`），上下文、输出上限、能不能看图与思考取 Models API 的报告，取不到时按配置的上下文与输出上限、能力为 `chat`、`tool_calling`、`streaming`、`thinking`，不按模型名推断。一律流式；能思考的模型用 adaptive 思考、给摘要，档位写进 `output_config.effort`（出厂 `low, medium, high, xhigh, max`，默认 `medium`，后台 `low`）；不发采样参数，不做 assistant 预填。带签名的思考块随 `replay` 交出、在工具循环里原样带回，前面的内容对不上时由服务端丢掉那一块。请求带顶层自动缓存，开头的 system 另设断点，用量含读缓存与写缓存。拒答时结束原因为 `content_filter`、不交工具调用；服务端回退（`fallbacks`）与工具参数边生成边发（`eagerToolInput`）出厂打开，中转服务不认时可以关掉。
- create-aalis：full 档断网时的离线插件表加上 @aalis/plugin-llm-anthropic。

### 管理动作被拒时当场返回 false

- @aalis/core（破坏性）：`plugins.register`、`unload`、`enable`、`disable`、`reload` 的返回类型由 `Promise<boolean>` 改为 `false | Promise<true>`：被拒（不在注册表、停机中、卸载在途、入参校验不过、重名）时当场返回 `false`，不是 Promise；受理了返回 Promise，做完时兑现 `true`。两种都可以直接 `await`。受理与否看返回的是不是 `false`，不用等它做完；原先被拒的也交回 Promise，兑现之后才知道。

### agent 停下时输入阶段的处理随之停下

- @aalis/api-agent（破坏性）：`agent:input:before` 的数据加必填的 `signal`：agent 这次激活的中止信号，agent 停用、重启（改了 agent 的配置也会重启）、停机时断开，这一轮被停下时不断开。跑这条钩子链的 agent 实现要交它。原先数据里没有中止信号，挂在上面的处理照样跑完。
- @aalis/plugin-agent：输入阶段交本插件这次激活的信号。原先停用、重启要等输入阶段挂着的处理（识别语音与视频、下载与解析文件）做完，上限来自它们各自的时限。
- @aalis/plugin-media：输入阶段的中间件在 agent 停下时不再等语音、视频的处理，照常放行；这一次处理在本插件的信号下照样做完、写回这条消息，存档在它落定之后补进聊天记录。
- @aalis/plugin-file-reader：上传时的下载与内联解析（PDF、DOCX 与内嵌图片的识别）另接 agent 的这个信号，agent 停下时随之停下：这个附件不写描述，后面的附件不再处理，消息照常往下交。原先只接本插件这次激活的。

### WebUI 启停与删实例不等插件做完，回执按受理那一刻的状态写

- @aalis/plugin-webui-server：启用、停用按内核当场返回的 `false` 判被拒，不再等一轮宏任务看结果。回执按受理那一刻的实例状态写：启用时已在运行的写「已启用」，其余写「正在启用」，在等 required 依赖的另说明缺什么；停用时没有激活要关的写「已禁用」，其余写「正在停用」。启用后很快激活失败的，回执不再说明失败原因，看插件列表。删除实例落盘之后只发起卸载、不等实例关完，还在关的回执注明正在卸载；原先卸载出错时回的 500 去掉了（内核受理的卸载不会出错）。
- @aalis/plugin-package-manager：卸载时发起卸下各实例，不再为卸下出错记日志（内核受理的卸载不会出错）。

### 会话协议的 schema 换成 zod 4

- @aalis/api-session-protocol（破坏性）：依赖的 zod 由 3.25 升到 4.6（此前的版本都在公告 GHSA-mrhx-c7xc-m3w5 的受影响范围里）。导出的 schema 是 zod 4 的，拿它们组合、取字段或读内部定义的要按 zod 4 写。
- @aalis/plugin-session-server：参数不合格时回给客户端的说明里，各项的原因换成 zod 4 的缺省文字（如缺了必填项由 `Required` 变为 `Invalid input: expected string, received undefined`）。

### 改插件配置与新建实例受理了就写配置，不等插件做完

- @aalis/core（破坏性）：`applyPluginConfig` 在重载或登记受理时就落盘、返回，不等重载或登记做完，实例可能还在关或还在初始化，结果看插件状态；共用被改动密钥的其他实例的重载同样只发起、不等。原先等重载或登记做完才写文档、才返回，插件的 `apply` 或清理不返回时一直不返回，配置也没写进文件。经它改配置的 WebUI 保存与新建实例、@aalis/plugin-mcp-client 的 `mcp_set_server_enabled` 随之在受理时返回。
- @aalis/plugin-webui-server：`PUT /api/plugins/:name/config` 与 `POST /api/plugins/:name/instances` 的回执按落盘完成那一刻的实例状态写：已经激活失败的照旧说明失败及原因，还在关或还在初始化的写「尚未激活，结果以插件列表为准」。
- @aalis/plugin-webui-server：`POST /api/auth/token/regenerate` 与 `/api/auth/token/fixed` 的回应设新口令的登录 cookie。改成固定口令在宿主受理时就回应，不等本插件按新配置重载做完，回应之前旧实例换成新口令与 `fixed` 模式。@aalis/plugin-webui-client：换口令之后不再另外登录；原先拿交回的口令 `POST /api/auth/login`，改成固定时这一步会落进新旧实例交替的空档。

### 插件停下时先等自己在跑的工具调用落定

- @aalis/api-tools（破坏性）：`ToolService.register` 返回的撤回由 `() => void` 改为 `() => void | Promise<void>`：当场摘掉这一条、断开它在跑的调用收到的信号，交回的 Promise 在交给了处理函数的调用都落定时落定；经门面登记的，所属激活关闭时等它落定再进清理。处理函数要随信号停下，不得等要所属插件关完才落定的事（如改所属插件自己的配置并等它重载完），否则关闭一直等它。
- @aalis/plugin-tools：撤回登记等这条登记交给了处理函数的调用落定，插件的 `onDispose` 在它在跑的处理函数落定之后才执行。原先撤回只断开信号、不等，`onDispose` 执行时处理函数可能还在用它要释放的资源。
- @aalis/plugin-mcp-client：`mcp_set_server_enabled` 的回执按宿主是否重载写：重载时写「插件正在重载、重载后生效」，运行态已是要改成的值（配置文档与运行态原本不一致）、宿主不重载时写「运行态已是这个值，不用重载」；原先不重载时也写插件会重载。

### 画像提取不另设输出上限

- @aalis/plugin-user-profile：事实提取与它的重试不再写死 `maxTokens: 800`，用模型自己的输出上限（模型服务给的）。会思考的模型把思考也算在输出上限里，800 会被后台档位的思考用光、正文为空，一批两次都这样就留到下一次，其中的更正跟着晚进档案。

### 截断的图与边太长的图不交给主模型

- @aalis/util-file-signature：新增 `completeImageSize(bytes)` 与类型 `ImageSize`：完整的 PNG、JPEG、GIF、WebP 的宽高，按文件结构读、不解码图像。PNG 走到 IEND 块、JPEG 走到结束标记、GIF 走到结尾字节、WebP 不短于 RIFF 头写的长度才算完整；缺了结尾、读不出宽高或不是这四种格式时为 `null`，结尾之后多出的字节不看（如 JPEG 后面接着的动态照片视频）。
- @aalis/plugin-media：交给主模型的原图另要求文件完整、任一边至多 8000 像素，过不了的不交、照「N 张图交不出」写明原因（「文件不完整（可能下载或保存时被截断）或读不出宽高」「宽高 W×H，超过每边 8000 像素的上限」），这一轮照常回话。原先只看文件头与 20 MiB，截断的 JPEG、边长 12000 的 PNG 照交，服务商回 400，整轮报错、她不回话，同一条消息里的好图也不回。`analyze_image` 交原图时同样，回「图片交不出：<原因>」。

### 交了原图时写明图已交给她

- @aalis/plugin-media：交原图时这一轮输入附的图交出了的，在正文后面另起一行写明 `[N 张图已随这条消息交给你，不用再调 analyze_image 看]`（英文同改），在交不出的那一行之前；工具结果里的图不写。原先她已经收到原图，约三分之一的带图轮次还会调看图工具再看一遍，一轮从 1 次请求变 3 次。

### 图交不出时写明不用她自己找原文件或转码

- @aalis/plugin-media：「N 张图交不出」那一行在原因之后接上「不用自己去找原文件或转码，照实告诉用户就行」（英文同改）。原先她碰到 HEIC、BMP 或抽不出帧的动图会自己搜磁盘找原文件、试着转码或写解码脚本，一轮多花 7 到 27 次调用。

### 给模型的环境说明写出受保护的路径与怎么申请

- @aalis/plugin-reach：命令在沙箱里跑的档位（只读、隔离、工作区），环境说明在档位那一行之后另起一行，按类写出受保护的路径（密钥与凭据、`.env` 开头的环境文件（含 `.envrc`）、浏览器的资料、本应用的内部数据读写都要申请；存下就会自动执行或生效的地方与本应用的代码写要申请），并写明文件工具碰到它们要在 `_approval.reason` 写原因、命令读写它们在 `_approval.request` 的 `read`、`write` 里写路径（英文同改）。没有可用的沙箱那一行随之下移一行。原先只写「受保护的除外」，她碰受保护的文件时第一次都不写申请，先被拦一次才补。
- @aalis/plugin-tools：起命令的工具的出沙箱申请 `request` 的说明写明，连本机自己起的服务与内网也申请 `host`：沙箱里的命令联网也只通公网。原先只写「host 为在本机执行」，她要连本机服务时先在沙箱里试、被拒后有时去申请联网，联网后照样连不上。

### 指令不拿来起会话标题

- @aalis/plugin-session-manager：自动标题改在第一轮开始时（`agent:turn:before`）按这一轮的第一条输入生成，原先在收到第一条消息（`inbound:message`）时生成。指令在网关的指令相位就处理掉了、不开轮，不再拿来起标题，等第一条交给她的话；原先新会话的第一条是 `/mode readonly` 这样的指令时也拿它起标题，多一次模型调用、标题也不对。

### QQ 超过 10 MiB 的附件分块上传

- @aalis/plugin-adapter-onebot：超过内联上限（10 MiB）的存储文件先经实现端的 `upload_file_stream` 分块交出：按字节区间逐块读，不整份读进内存，每块 4 MiB，第一块带总块数、大小、SHA-256 与文件名，块都交完再发收尾请求；消息段与群文件、私聊文件上传用实现端交回的路径。原先媒体退回宿主的 `file://` 路径（实现端在容器里时读不到），文件与不能内联的媒体拒发。实现端在第一块就回「不支持」时退回原先的做法，这条连接记下、之后不再试，重连之后再试一次；中途出错（缺块、别的失败、连接断开）的这一个附件发不出，投递结果写「分块上传没有完成：<原因>」，不重试。投递失败的原因另有三句改了说法：读不出时写「按区间读不出文件内容」（原先「读不出文件头」），超过内联上限不能上传时写明实现端不支持分块上传，透传的宿主路径写「文件上传不收宿主路径」（原先「只收 base64://」）。

### QQ 私聊里生成回复期间显示「正在输入」

- @aalis/plugin-adapter-onebot：私聊会话的一轮里（`agent:turn:before`）对那位好友调实现端的 `set_input_status`（`event_type: 1`），QQ 上显示正在输入。显示一次只亮约 2 秒，回执到了隔 1 秒再调，直到这一轮结束、给这个会话发出消息或实现端回失败。不等它，失败只记 debug、下一轮照样调；实现端回「不支持」时这条连接之后不再调，重连之后再试一次。群聊、频道与子会话不调。

### 搜索结果压缩不另设输出上限

- @aalis/plugin-websearch-serper：搜索结果压缩不再写死 `maxTokens: 2048`，用模型自己的输出上限（模型服务给的）。会思考的模型把思考也算在输出上限里，2048 会被后台档位的思考用光、正文为空，压缩就退回原始结果。

### 合并转发摘要不另设输出上限

- @aalis/plugin-adapter-onebot：合并转发的摘要不再按 `max(2048, 3 × forward.summaryMaxChars)` 设输出上限，用模型自己的输出上限（模型服务给的）；摘要的长度照旧由提示里的目标字数管。会思考的模型把思考也算在输出上限里，原先的上限会被后台档位的思考用光、正文为空，这条转发就没有摘要。

### 记忆摘要的输出上限取物理上限

- @aalis/plugin-memory-summary：摘要请求的 `maxTokens` 由预算的 1.5 倍改为物理上限（摘要模型的 `maxOutputTokens`，没声明时按 4096，与它窗口的四分之一，取小），不随预算变；预算照旧只管写进提示词的长度。会思考的模型把思考也算在输出上限里，预算小时（如下限 1000，上限 1500）会被后台档位的思考用光、正文为空，这次压缩以「在输出上限处停下」没压成。每次请求放对话的字数随之按（窗口 − 2 × 物理上限）÷ 2 − 提示词字数算，请求的输入加输出上限仍装得进摘要模型的窗口；预算没顶到物理上限的三分之二时，每次请求放的对话比原先少（物理上限 − 原先的输出上限）÷ 2 个字左右，要压的内容多时分块随之多一些；窗口不到 2734 token 的摘要模型，这样的几次可能由装得下变为以窗口装不下拒绝。

### 识图与转写的输出上限缺省不设

- @aalis/plugin-media：`vision.maxTokens` 与 `audio.maxTokens` 去掉缺省值 2048，不填时请求不带输出上限，用模型自己的（模型服务给的）；填了照填的发。会思考的模型把思考也算在输出上限里，2048 会被思考用光、描述或转写为空。

### 持久化插件的整份写盘收成一个写链

- 新包 @aalis/util-write-chain：`createWriteChain({ write, onError })` 交回 `request`、`refuse`、`refused`、`flushed`。一次一个，写着时再要的并成一次，快照在开始写时取；写失败交给 `onError`、之后照常写，`onError` 自己抛错也不让写链停住；`refuse` 之后不再开始写，排着的那次也不写；`flushed` 等到此刻为止要过的写都落定，不抛。
- @aalis/plugin-scheduler、@aalis/plugin-subagent、@aalis/plugin-authority、@aalis/plugin-flow-control、@aalis/plugin-tools、@aalis/plugin-media、@aalis/plugin-vectorstore-flat：各自手写的写链换成它，新增依赖 @aalis/util-write-chain。写出的内容不变，写着时又有的几次改动并成一次写；写失败的告警自己抛错（注入的日志违反不抛的要求）时之后的写照常、拆卸不抛；原先 scheduler、subagent、flow-control、tools、vectorstore-flat 此后不再写盘、拆卸时抛，media 防抖到点的那次写盘成为没人接的拒绝、拆卸时那次抛。
- @aalis/plugin-scheduler、@aalis/plugin-flow-control：读不懂原文件而拒写期间，每次改动不再各记一条「跳过写入」的告警；读不懂时记的那一条告警，与 scheduler 的提示、回执附注照旧。
- @aalis/plugin-authority：推迟与拒写改在开始写、取快照时判。users.json 重读期间才轮到的写等读完、并进内存之后再写；storage 换了一家、重读读不懂时，换之前排上、还没开始的那次写不再写，原先它会盖掉新那一家读不懂的 users.json。

### 浏览器工具与离线渲染共用一份浏览器换代管理

- @aalis/util-chromium：新增 `BrowserHolder`（浏览器持有者）：按需启动一个 Chromium，管单飞启动、判活、停用后拒起、换代与清理，停用判定只看调用方交进来的停用信号。浏览器工具与离线渲染改用它，原先两边各写一套。
- @aalis/util-chromium、@aalis/plugin-draw：离线渲染的浏览器启动完成时已经 `dispose()` 的，这一代随即关掉、不交给渲染，在等的渲染报「离线渲染已停用」；原先交给在等的渲染，渲染在正被关掉的浏览器上接着做。浏览器自己断开（进程崩溃、被杀）时当场关掉这一代，记一条告警「浏览器断开，关闭这一代浏览器，下次调用时重新启动」；原先等下一次渲染或 `dispose()` 时才收掉。
- @aalis/plugin-tool-browser：停用开始之后、清理还没轮到时要开新页面的调用报「浏览器工具已停用」；原先照常用手上的浏览器开页、交回 `pageId`，这一页随即随浏览器关掉。「浏览器已启动」在启动完成时就记，启动完成时已停用、随即关掉的那一代也记。

### DeepSeek 与 OpenAI 的模型插件共用一份 OpenAI 兼容客户端

- 新包 @aalis/util-openai-compat：OpenAI 兼容的对话模型客户端，请求、流式解析、报错、模型发现与登记由 @aalis/plugin-llm-deepseek 与 @aalis/plugin-llm-openai 共用一份，服务之间的写法差异由插件经 `Dialect` 给出。
- @aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai（破坏性）：内部整理，配置项、登记的模型与报错的原文、译文不变，下面几处除外。对话报错、模型发现失败与没有可注册的模型时的说明从两个插件的字典挪到 @aalis/util-openai-compat 的字典，服务的叫法作参数；按两个插件的 ns 给这些键写的语言包译文不再生效，要写到 `@aalis/util-openai-compat` 下。
- @aalis/plugin-llm-deepseek：模型列表里同一个 id 出现多次时只登记一个条目，原先每次都登记一个、条目 id 相同；「注册 N 个 model entry」那行日志的个数按去重后的。模型发现的请求与对话请求带同一组请求头，多带 `Content-Type: application/json`。
- @aalis/plugin-llm-openai：「注册 N 个 model entry」那行日志的个数按去重后的，原先算上模型列表里重复的 id。对话请求的 debug 日志写明这次的思考档位（如 `请求 LLM (思考 medium): …`），与 DeepSeek 一样。

### 作用到整个实例或别的会话的指令只给 owner

停机、重启与清理、改写别的会话或各会话共用的数据，后果收不回、波及所有人，门槛由 2 级改为只有 owner，要不要确认照旧。2 级的人敲这些指令被拒（「权限不足："command:…" 只限 owner」），`/help` 与指令菜单里也不再列出。只动这个会话或发出者自己的东西的指令不变，如 `/clear` 仍是 1 级、要确认。要放给别人的，owner 在权限插件的 `authorityOverrides` 里逐个写，如 `"command:shutdown": { level: 2 }`。

- @aalis/plugin-commands：`/shutdown`、`/restart`（整个实例的所有会话一起下线）；`/clear all`（清的是全部会话，owner 的私聊也在内），照旧要确认。
- @aalis/plugin-user-relation：`/relation cleanup person|event|entity|orphans|all`、`/relation consolidate`、`/relation rewrite-weights`、`/relation event-duplicates`、`/relation compress`、`/relation maintain`。关系图是各会话共用的：删节点、整体清理、整理与改写都作用到别的会话；`event-duplicates` 列出全图的事件标题，配了整理模型时还把判否的记进共用的否决缓存。
- @aalis/plugin-user-profile：`/profile forget`（删任何人档案里的一条事实）、`/profile clear nuke`（清空所有人的档案），照旧要确认。

### 新建项目的向导多了 Claude，不再问密钥

- create-aalis：对话模型多一项 Claude（@aalis/plugin-llm-anthropic），与 DeepSeek、OpenAI、本机的 Ollama 并列；默认照旧，探到 Ollama 用它，否则 DeepSeek。选了 Claude 时配置里给它留空的 `apiKey`，结尾的「下一步」点名它。
- create-aalis：只问装哪些插件，不再在选了要密钥的对话模型或 OpenAI Embedding 之后请你粘贴密钥。要密钥的插件照旧在 `data/aalis.config.yaml` 里留空的 `apiKey`，结尾的「下一步」点名装了的每一个，启动后在 WebUI 插件区填或改配置文件；原先粘贴过的写进配置、不点名。

### 删会话先停完再删，确认框列出会一起停掉的

- @aalis/api-session-manager（破坏性）：新增贡献点 `session:holdings`（`SessionHoldings { id, label, count(sessionIds), stop(sessionIds) }`，经 @aalis/api-contributions 的扩展点，为此新增依赖它）：会话名下在跑或排好要跑的一类事（在跑的一轮、后台任务、定时任务等）由手里有它的插件登记，删会话的确认按 `count` 列出，删除按 `stop` 停下。`deleteSession` 的约定改成摘下、删各级子会话之后调各份的 `stop`，全部落定才发 `session:deleted`、清数据；一份抛错只记成出错，删完之后交给调用方；有要删的会话而贡献点服务不在时抛错，什么都不动，`removeWorkspace` 同。`session:deleted` 发出时登记了的各方已停下这个会话名下的事，监听方在这里忘掉按会话记的状态。`generationOf` 改为这个会话开始删除的次数，所有会话都记，跟会话表存在同一个后端里，会话管理重新激活、宿主重启之后照样；按会话 id 记着往后要做的事的一方记下时连同它一起记，之后不相等即删过。`isRetired` 的说明去掉「记着往后要做的事的一方据它认出」。
- @aalis/plugin-session-manager（破坏性）：删会话按上面的约定叫停会话名下的事。没有贡献点服务时，有要删的会话的删会话与取消登记工作区抛错「没有贡献点服务，停不了会话名下在跑的事，这时不删会话」，什么都不动；删除开始之后它才停用的，记成出错「没有贡献点服务，会话名下在跑的事没能停下」，删除照常做完。各会话删过的次数存进记忆后端元数据的新命名空间 `sessions-deletions`（键是会话 id，内容 `{ times }`，`times` 是正整数，不是的不载入、记一条 warn），跟会话表一起读、换后端、落盘；原先只记在内存里，会话管理重新激活之后从 0 起。
- @aalis/plugin-agent：登记「在跑的回合」：删会话时经它停下这个会话在跑的一轮、放掉排着的（不归档）并等它收尾；`session:deleted` 时只丢掉这个会话的 token 日志节流状态。
- @aalis/plugin-tools：新增可选依赖 `contributions`（与依赖 @aalis/api-contributions），登记「后台任务」：删会话时中止这个会话占着的可转后台调用（前台与后台，等审批的也算），后台的落成 `stopped`、不通知，等它们全部落定才往下，不设宽限；原先在 `session:deleted` 里中止、不等落定就删掉登记。`session:deleted` 时只删登记。`background_stop` 的 3 秒宽限不变。
- @aalis/plugin-scheduler：新增可选依赖 `contributions`（与依赖 @aalis/api-contributions），登记「定时任务」：删会话时经它删掉指着这个会话的动态任务、给配置文件里指着它的任务发提示；不再听 `session:deleted`。动态任务新建与修改时另记目标会话此刻删过的次数，写进持久化文件的 `targetGeneration`（没有这一项的按 0）；激活、到点与立即执行时与会话管理此刻记的不相等即删掉。删除那一刻本插件不在、目标是按固定 id 建档又按同一 id 建回来的会话的，原先认不出、照常执行，现在删掉；建回来之后新建的照常。配置文件里的任务照旧按删过、不会再回来认。
- @aalis/plugin-subagent：`subagent_delete` 的说明写明会一起停下子代理在跑的一轮与后台任务、撤掉指着它的定时任务。
- @aalis/api-session-protocol：新增只读方法 `sessions/holdings`（参数 `{ sessionIds }`（至少一个）或 `{ workspace }`，结果 `{ children, items: Array<{ label, count }> }`），给删会话与取消登记工作区的确认框列出会一起停掉的；协议版本不变。
- @aalis/plugin-session-server：新增可选依赖 `contributions`（与依赖 @aalis/api-contributions），实现 `sessions/holdings`：给的会话连同各级子会话交给 `session:holdings` 的每一份数，只列个数大于 0 的，一份数的时候抛错只少它那一行、记一条 warn；没有这个工作区回 `not-found`，贡献点服务不在回 `unsupported`。
- @aalis/plugin-webui-client：删会话与取消登记工作区的确认框打开时请求一次 `sessions/holdings`，在说明之前加一行「会一起停掉并删除：子会话 2 个、在跑的回合 1 个」（取消登记的不列子会话，它们已数进会话数；没有就不加），请求失败写「列不出会一起停掉的：<原因>」。

### 带会话语境的图片描述不再经落盘别名跨会话命中

- @aalis/plugin-media：开着 `contextHistory` 时，按 data URI 或网址到达的图，在 A 会话落盘后登记的「来源 → 落盘地址」别名会让 B 会话的同一张图在落盘之前就查到 A 会话那条带 A 会话语境的描述，不再识别；现在带语境的描述只记在、只从识别时那个会话附件目录下的存储地址上取，别名指到别的会话目录的、不是会话附件的存储地址不记、不查。这类图在别的会话落过盘之后回到本会话时再识别一次。

### 关系图的角色边在整理与合并之后守住建边规则

- @aalis/plugin-user-relation：人与事件、人与实体的角色边，建边、整理与合并共用一份判定：同一人对同一事件（实体）同一角色只留一条；人与事件里 participant 与 initiator 并存时并入 initiator，witness 只在没有别的角色时保留、否则并入最强的那个，initiator、target、reporter 各自保留、可以并存；人与实体只留最强的角色。被并掉的边的证据转到并入它的那条上，权重按强化累加，并入的那条没有态度时带上被并的那条的。
- @aalis/plugin-user-relation：整理（`/relation consolidate`、`/relation maintain` 与淘汰前的整理）按这份判定折叠旧数据。原先同一人对同一事件有两条以上的边时只留一条、其余连同证据删掉，可以并存的（如 participant 与 reporter）也删；同一人对同一实体的照旧只留最强的。`eventEdgesNormalized` 只计真有边被并掉的组，原先同一人对同一事件有两条以上的都计。
- @aalis/plugin-user-relation：合并事件、实体（提取时的 `is-alias-of`、整理里的别名与重复事件合并、`user_relation_merge_nodes` 工具）把边改指到留下的节点之后，同一人的角色边按这份判定折叠。原先只把角色相同的并成一条，同一人在合并后的事件上可以同时挂着 initiator 与 participant，人与实体同样可以挂着几个角色；整理里的事件合并排在角色边整理之后，同一次整理收不掉。
- @aalis/plugin-user-relation：建边时升到更强的角色、要写入的证据已经记过的，原先那条边从库里丢了（返回的边照旧），现在改了角色留在库里、id 不变；库里已有不守规则的几条时，写入别的角色会顺带按判定并好，原先并进去的证据没写回库里。同一人对同一实体升到更强的角色、证据已经记过时不再强化权重，与人与事件一样。
- @aalis/plugin-user-relation：`/relation consolidate` 的回执多一行「重复事件候选：N 对，合并 M 个事件」，`/relation maintain` 的整理一行多「重复事件 N 候选/合并 M」，原先两处都不写；`/relation consolidation-status` 在重复事件只有合并、没有候选时（会话事件并进同名的全局事件只计合并）也写出这一句，原先只在有候选时写。
- @aalis/plugin-user-relation：整理回执里计角色边与事件-实体边整理组数的那一行，由「EventEntityEdge 去重：N 组重整」改为「边整理：N 组（同一人对同一事件或实体的角色、同一事件对同一实体的关系）」，体检与状态里的「事件边重整」「事件边整理」改为「边整理」：原先的叫法只说了其中一类。提取提示里「同一 person-entity / person-event 同对只保留最强一条」改为与前文的角色规则一致（人与事件里可以并存的角色各自保留）。

### 后台调用的思考档位只在模型服务那里设

后台调用（画像与关系图的提取、关系图整理、识图、转写、摘要、会话标题、合并转发展开、搜索结果压缩）一律带所用模型的后台调用档位（模型插件实例配置的 `thinkingBackground`），插件里不再各有思考开关。跟人对话的思考档位仍是会话设置里「模型」下面的「思考档位」。

- @aalis/plugin-user-relation（破坏性）：删掉配置 `extractionDisableThinking`、`consolidationDisableThinking`；`RelationService.consolidate` 与 `findEventDuplicates` 的 `llm` 参数去掉 `disableThinking`。原先这两项关掉时提取或整理不带档位、按模型的默认档思考，缺省是开着（带后台档位），缺省配置下行为不变。
- @aalis/plugin-media（破坏性）：删掉配置 `vision.think`、`audio.think`。转写改为带后台调用档位，原先 `audio.think` 缺省开着、按模型的默认档思考；识图缺省本来就带后台档位，行为不变。

### 画像不记一时的心情，关系图不把玩笑建成关系

- @aalis/plugin-user-profile：提取提示加一条：一时的心情、感受（如「今天好困」）不写进画像；近期处境只写过几天还成立的状态、正在进行的事与短期计划。原先只在人际关系一类里限了单次情绪，别的类会把一时的心情记成近期处境。
- @aalis/plugin-user-relation：提取提示写明发话人自己表明不是认真说的（反话、玩笑、说完就否认）那句话不作为任何人际关系的依据，不论类型写成什么，拿不准就不建。原先「发话人自己说我和 X 是某关系就建边」没有排除这种，反话与玩笑照字面建了边。

### 删自己的画像谁都能用

- @aalis/plugin-user-profile：`/profile clear`（只删发指令的人自己的档案，删不到别人的）的门槛改为 0 级，谁都能用，与 `/relation forget-me`（删自己在关系图里的节点）一样。删别人档案里的事实（`/profile forget`）与清空所有人的档案（`/profile clear nuke`）仍只有 owner。

### 多选的选项带一行说明

- @aalis/schema-config：`SchemaField.options` 的每项加可选的 `description`（字符串或文字对象，给人看的一行说明，如这一项包含什么）。取值范围、`parseConfig`、`validateConfig` 与 `ConfigOf` 的推导不变。
- @aalis/plugin-webui-client：多选的勾选列表把静态选项的 `description` 写在选项名字下面，复选框以它为读屏描述；原先只有动态可选项带的说明会显示。

### 受保护的路径并成两张清单，按类别勾选

- @aalis/plugin-reach（破坏性）：插件配置 `landing`（受保护的落点）删除，改为两项勾选：`guardReadWrite`（读写都要批的路径）与 `guardWrite`（只有写要批的路径）。每项前面是内置的几类，配置里存 `@` 打头的类别名，包含哪些路径在激活时按这次的部署算，默认全勾；自己加的接在末尾，写法同原先的 `landing`（`~/` 开头、绝对路径、存储地址、正则），另认这一项在这个系统上的类别名，不认得的 `@` 名字整份配置不用。配置文件里留着的 `landing` 不再起作用。原先写死的宿主控制面与拒读清单并进这两项：数据目录的内部状态与密钥、凭据、钥匙串、`.env*`、浏览器资料在读写都要批的路径里，主配置与日志、守护进程加载的代码、`self/` 在只有写要批的路径里，都可以去掉勾。
- @aalis/plugin-reach：macOS 上读写都要批的路径多一类「别的应用的数据」（`~/Library/Containers`、`~/Library/Group Containers`）：非全权档读写它们要批，沙箱里的命令读写不了。原先只读档与工作区档读它们不问。
- @aalis/plugin-reach：写成具体位置的条目（`~/` 开头、绝对路径、存储地址，与内置类别里的具体路径），装着它的各级目录一直到根目录整个换掉（改名、删除、移走）都要批，两项一样。原先 `~/` 开头的落点另把装着它的各级目录本身（到用户主目录为止，不含）列进落点，建、改名、删这些目录都要批，绝对路径与存储地址的落点、拒读清单不算上级；现在只有整个换掉要批，在它们里面建文件、建它们本身按所在位置判。
- @aalis/plugin-reach：沙箱里围栏下 `node_modules` 的放行只放开按名字写的条目（正则，与内置类别里按名字写的），写成具体位置的照样拦。原先落点与拒读清单里的都放开（只有宿主控制面放不开）：自己加的具体路径、会话所在仓库的 git 目录落在围栏下的 `node_modules` 里时，沙箱里的命令照写。
- @aalis/plugin-reach：审批卡与回给模型的话里，受保护的原因由三种并成两种：「读写都要批的位置（密钥、凭据、私人数据，或你列进来的）」「改要批的位置（会被自动执行或生效的，或你列进来的）」。原先是「在拒读清单里（密钥、凭据、浏览器资料、本应用的内部数据）」「这是本应用自己的配置、数据或运行中的代码」「这里会被自动执行或用于持久化」。给模型的环境说明里受保护的那一行按两类改写。
- @aalis/plugin-reach：项目工作区与附加目录的目录校验，落在只有写要批的路径里的目录（如 `~/.config/fish`、项目里的 `.vscode`）也拒，原先只拒宿主控制面与拒读清单里的；数据目录里的照旧按数据目录的布局拒，不看配置里去没去掉「Aalis 的数据与密钥」。拒的原因由「在受保护的范围里（密钥、凭据、浏览器资料、本应用的数据目录与运行中的代码）」改为「在受保护的范围里（本应用的数据目录，或受保护的路径里列着的）」。
- @aalis/api-reach（破坏性）：`ProtectedLists` 改为 `{ platform, guardReadWrite, guardWrite }`，原先是 `control`、`landing`、`denyRead`；删 `protectedLists`、`ProtectedListsInput` 与 `ReachPaths`（清单由触及服务的提供者按部署算），不再依赖 @aalis/api-host-paths。`ReachAskReason` 的保护类原因改为 `guard-read-write`、`guard-write`，原先是 `control-plane`、`deny-read`、`landing`。`PathRule` 加 `byName`（按名字写的规则）。`judgeReach` 整个换掉一个路径时，两张清单里以具体路径为根的规则都按上级算，原先只有宿主控制面。
- @aalis/api-reach（破坏性）：`SandboxPolicy.controlDeny` 改名 `locatedDeny`，收两张清单里写成具体位置的规则，排在 `writeExceptions` 之后；`writeDeny` 只收按名字写的。@aalis/plugin-sandbox-os 按新名字生成规则。

### QQ 收到的文件按 file_id 换下载地址，能列群文件、取群文件

- @aalis/plugin-adapter-onebot：收到的文件段没有网址时，拿段里的 `file_id` 换下载地址（群聊 `get_group_file_url`，私聊 `get_private_file_url`），再照收到的附件存成会话附件。实现端不认取地址的动作时这条连接不再调，附件照留、`data` 为空。原先只读段里 `url` 的网址，实现端只给文件名与 `file_id` 时文件收不下来。
- @aalis/plugin-adapter-onebot：群文件上传的通知转成的入站带上传的文件当附件，同样经 `get_group_file_url` 换地址、存成会话附件；正文与给人看的那句不变。原先只有那句，文件不收。
- @aalis/plugin-adapter-onebot：加非标准扩展方法 `fetchGroupFile`（不在平台契约里），把一个群文件取成给定会话的会话附件，交回存储地址。
- @aalis/plugin-tool-onebot：`onebot-daily` 组加 `onebot_get_group_files`（列群文件，根目录或某个文件夹）与 `onebot_download_group_file`（把一个群文件取成当前会话的附件，交回附件地址），门槛与取用判定同 `onebot_get_essence_msg_list`。

### QQ 连上之后补存档

- @aalis/plugin-adapter-onebot：每次连上（含重连、启动）之后，在后台对这个账号已有的群与私聊从最新往旧取实现端的历史（`get_group_msg_history`、`get_friend_msg_history`），取到存档里已有的消息为止，每个房间最多 100 条，经消息存档的 `backfillIncoming` 补进历史。补进来的不交给网关，不触发回复、不进这一轮。实现端不认这两个动作时这条连接不再取，记一条 info。原先断开或停机期间群里与私聊里的消息不进存档。
- @aalis/api-message-archive：`MessageArchiveService` 加可选方法 `backfillIncoming(sessionId, entries)`：按各条的发送时间插进会话历史，只进历史，不发 `message-archive:written` 与 `inbound:message:archived`，写进了时发一次 `history:changed`。@aalis/plugin-message-archive 实现它。
- @aalis/schema-message：`WellKnownMetadataKeys` 加 `Backfilled`（`backfilled`），标事后补记进历史的入站。

### 跨站的请求不认登录 cookie

- @aalis/plugin-webui-server：`Sec-Fetch-Site` 为 `cross-site` 的请求与 WebSocket 升级不认登录 cookie，按没登录处理（API 回 401，页面回登录页，升级回 401）。登录 cookie 是 `SameSite=Strict`，本不随跨站请求发出，WebKit 上插件前端的框架（不透明来源）发往宿主的请求却照样带着，原先宿主当成已登录：`/api/pages` 回 200，`/api/media` 照常给出媒体。

### 会话连接握手早于界面接上时功能位不丢

- @aalis/plugin-webui-client：页面加载时会话连接在界面接上之前就握手完（慢设备、主线程忙时），功能位照样按这一次握手到位。原先停在全部没有，输入框一直写「没有对话服务，暂时不能发消息」，回滚、压缩、会话设置、工作区与改动也当作没有，要等下一次重连。

### 会话服务不在时 `/session` 的关闭码改为 4013

- @aalis/plugin-webui-server（破坏性）：会话服务没装、停用或没激活成功时，`/session` 的连接以 4013「会话服务不在」关闭，原先是 1013。这是会话协议传输的关闭码变化，自己接 `/session` 的客户端要改认 4013。改用 4000–4999 段的应用关闭码是因为 WebKit 把 1012–1014 报成 1005。
- @aalis/plugin-webui-client：认 4013。原先 WebKit 上停用会话服务插件后，界面认不出 1013，顶部一直写「连接断开，正在重连…」，不写「会话服务未启用」。

### 插件前端的焦点、滚动槽与平板横屏的点按范围

- @aalis/plugin-webui-client：对话框关上后焦点停在页面上或关上的框里时，还给打开时宿主的焦点元素。原先插件前端请宿主开的确认框（如外链）关掉后焦点落在页面上，不回框架：打开的操作发生在框架里，浏览器记不到那个元素。
- @aalis/plugin-webui-client：放插件前端的那一层（插件页面的正文、会话面板的标签内容区）不预留滚动槽。原先常显滚动条时（Windows 默认如此）框架右边空出一条滚动条宽的空白；别的标签照旧预留，内容变长时不跳。
- @aalis/plugin-webui-client：左栏「已归档」的展开按钮右边与其余组头一样让出 0.5rem，不再伸到左栏分隔条底下（平板横屏触屏时右边 7 像素点不到它）；当前会话行的指示条不接点按，点在上面的落到这一行的链接上；标签最窄是点按范围减去标签之间的间距，触屏上字短的标签（两个汉字）点按范围不再互相重叠 2 像素。

### 新会话发出第一条后地址换成这个会话

- @aalis/plugin-webui-client：新会话页发出第一条消息后，地址换成这个会话的（替换），不另加一层，桌面与手机一样。后退回到进新会话页之前的那一层：手机上是会话列表。原先是推进一层，手机上系统返回先退到空的新会话页。

### 会话时间线的「回到最新」

- @aalis/plugin-webui-client：会话时间线不在最底下时，右下角、输入框上方浮着「回到最新」（向下的箭头），点了回到最底下，接着贴底跟随；在最底下时没有。原先往上翻看之后要自己滚回最底下，才接着看到新流出的内容。

### 提示条各种宽度都出在顶栏下面

- @aalis/plugin-webui-client：提示条（Toast）各种宽度都出在顶栏下面、水平居中，新的一条靠近顶栏。原先桌面与平板竖屏出在右下角，会话页里回滚之后的几秒盖住输入框的档位与发送键；只有手机上出在顶栏下面。

### `npm create aalis@beta` 建出的项目装各包的 beta 版

- create-aalis：装和它自己同一渠道的包。它自己是预发布版（版本号带预发布部分）时，每个包查 `beta` 与 `latest` 两个标签，取按 semver 更高的版本写成 `^<版本>`，没有 `beta` 标签的取 `latest`；正式版照旧只查 `latest`。原先一律取 `latest`，用预发布版的脚手架建出的项目装的是各包的正式版。源回的版本号不是 `主.次.修订`（可带预发布号）的写法时当作没查到、写 `"latest"`，原先照原样写成 `^<回的值>`。

### 插件市场里带 `aalis-runtime` 的一类改叫「工具链」

- @aalis/plugin-webui-client、@aalis/plugin-package-manager：带 `aalis-runtime` 关键词的一类在插件市场的系统组件与包管理的回执里由「宿主」改叫「工具链」（英文由 Host 改为 Toolchain），与文档里的类型词表一致；市场里「所选含内核或宿主」那句随改。在市场卸载这一类被拒时，回执点名删掉后实例起不来的是 @aalis/core 与 @aalis/runtime，原先说「删掉它实例将无法启动」，对同属这一类的终端客户端不成立。

### 本地存储列大目录、连着读很多文件变快

- @aalis/plugin-storage-local：列目录（`list`）只给符号链接取真实路径、判在不在根内，别的项按目录的真实路径直接拼，原先每一项都从根起整条路径取一次真实路径；各项的属性一批 16 项同时取，原先逐项等着取。列一个 3.4 万项的目录由约 1.4 秒降到约 0.2 秒。列出的内容不变：根内的链接照列，指到根外的与断掉的照旧不列。
- @aalis/plugin-storage-local：读路径（list、stat、read）的调试日志去重（同一路径一秒内只记一次）的表按最近一次记下的先后排，清过期的从头往后、碰到没过期的就停。原先表满 512 项后每次读都把整张表扫一遍，一秒内读上万份文件时表清不掉，读得越多越慢。

### 文件记忆的元数据一条一个文件

- @aalis/plugin-memory-files：元数据由每个命名空间一个 `metadata/<文件名>.json` 改成一条一个文件：`metadata/<命名空间的文件名>/<键的文件名>.json`，内容是 `{ data, updatedAt }`（两格缩进），文件名照消息文件的转义规则。读一条只读它的文件，写一条只写它的文件（同样先写临时文件再换上），删一条删掉它的文件；`listMetadataKeys` 列命名空间的目录，`listMetadata` 再读各条的文件。原先读任何一条都要读进、解析整个命名空间的文件，写任何一条都整份重写。以前的单文件不读。在一个 739 条、每条 4096 个数的命名空间上，读一条由约 120 毫秒降到不到 1 毫秒，写一条由约 440 毫秒降到约 1.5 毫秒，列出全部键由约 125 毫秒降到约 1.5 毫秒，列出全部条目不变（约 0.12–0.15 秒，解析是大头）；一次提交写多少条就换上多少个文件，300 条小记录（会话管理落盘的全量快照）由约 1 毫秒升到约 0.1 秒。
- @aalis/plugin-memory-files：一次 `commitMetadata` 按次序一条条换上，出错即停：之前的已换上，出错的与之后的不动，并发的读能读到换了一半的一批（与 mongodb 同一档）；原先一个命名空间里的整批一次换上。不可序列化的载荷照旧整批不生效。
- @aalis/plugin-memory-files：一条读不出（文件不是 `data` 为对象的 JSON 对象）时只影响这一条：`getMetadata` 报「元数据 <命名空间>/<键> 读不出：文件 <文件> 不是 data 为对象的 JSON 对象」，`listMetadata` 跳过它并记 warn，同一命名空间里别的条目照常读写，写这一条照常盖掉它。原先整个命名空间的文件读不出时，读写这个命名空间都报「元数据文件 <文件> 不是 JSON 对象」。

### 四家记忆后端存的一样，加上拷贝用的读写

- @aalis/api-memory（破坏性）：`MemoryService` 加四个必须实现的方法：`listSessions`（有消息的全部会话）、`readEntries`（按完整历史的次序读一页，各带归档与否，同毫秒的一组不拆开）、`appendEntries`（按给的次序接在完整历史末尾，归档与否照给的）、`listMetadataNamespaces`（有元数据的全部命名空间）；新类型 `HistoryEntry`。`MetadataOp` 的 `put` 加可选的 `updatedAt`：给了照它记写入时间。自己实现 `MemoryService` 的后端要补上这些。
- @aalis/api-memory：写明存的字段，四家一样，新导出 `storedMessage` 与 `storedValue` 是这条规则：消息只存 `role`、`kind`、`content`、`reasoningContent`、`toolCalls`、`toolCallId`、`name`、`timestamp`、`metadata`、`segments`；`content` 没给时存 `null`，其余字段为 `undefined` 或 `null` 时不存；值按 JSON 存（嵌套的 `undefined` 键去掉、`Date` 成 ISO 字符串、`NaN` 与 `Infinity` 成 `null`），字符串里落单的代理项换成 U+FFFD。`replaceMessageAt`、`updateMessageContent` 与元数据的 `data` 同一规则。原先四家各存各的，同一条消息在不同后端读回的不一样，拷贝之后对不上。
- @aalis/plugin-memory-files：`images`、`audios`、`replay` 与不认识的字段不再存，原先整条原样存、读回；以前写下的行照原样读。可选字段为 `null` 时不写进行里，原先写成 `null`、读回 `null`；`content` 没给时存 `null`，原先没有这个字段。消息与元数据的 `data` 里落单的代理项换成 U+FFFD，原先照存。
- @aalis/plugin-memory-mongodb：可选字段没给或为 `null` 时不再写成 `null`（原先除 `reasoningContent` 外都存成 `null`、读回 `null`），读回时没有这个字段；以前写下的文档里的 `null` 读回时同样没有。消息里嵌套的 `Date`、`NaN` 与值为 `undefined` 的键，元数据里的 `Date`、BigInt、`Map`，不再按 BSON 原样存，照上面的规则；元数据里有 BigInt 时抛错、整批不生效。
- @aalis/plugin-memory-sqlite：消息的 `metadata`、工具调用、分段与元数据的 `data` 里落单的代理项换成 U+FFFD，原先照存（正文这类直接存的字段原先就换成 U+FFFD）。
- @aalis/plugin-memory-inmemory：消息存的是拷贝，调用方之后改原来的对象不再改到存下的。`content` 没给时存 `null`，可选字段为 `null` 时不存，嵌套的 `Date`、`NaN`、值为 `undefined` 的键与落单的代理项照上面的规则，原先都原样留着；元数据的 `data` 里落单的代理项同样换成 U+FFFD。

### 把一个记忆服务的全部内容拷到另一个

- @aalis/api-memory：新导出 `copyMemory(source, target, { logger, pageSize? })`，只用 `MemoryService` 的方法，四家之间任意两家都用它：目标要是空的（不空就不拷，交回目标里有多少），先数源的条数，按完整历史的次序一页页拷会话、带原来的写入时间拷元数据，拷完两边各读一遍比对（消息逐字段与归档与否，元数据的 data 与 updatedAt），不一样时点名第一处不一样的会话或命名空间；途中每 10 秒记一条进度。读不出的元数据条目拷不了，单独计数。新类型 `MemoryCounts`、`CopyMemoryResult`。
- @aalis/plugin-commands：新指令 `/memory copy <源> <目标>`，门槛同 `/clear all`（只有 owner、要确认）。源与目标是记忆服务提供者的标识，没给、给错或两个相同时回执列出可选的；回执写源的条数与比对结果，目标不空时写目标里有多少。原先换记忆插件只能从空开始。

### 文件记忆建位置表时一块块读

- @aalis/plugin-memory-files：第一次用到一个会话、或文件被改过要重建位置表时，一次读 1 MB、逐行解析，原先把整个文件读进内存再解析。在 18 万条、约 120 MB 的会话上，建表途中进程常驻的峰值由约 234 MB 降到约 126 MB；81 个会话、共 64.5 万条逐个建表，峰值由约 400 MB 降到约 166 MB；建表的耗时不变。

## 2026-11-19（core 0.23.3 patch；1 个包：1 patch）

没有破坏性变更。看得到的行为变化都在 @aalis/core 0.23.3：

- 登记的返回时机：应用刚建好、宿主刚登记或撤回服务、刚改偏好之后紧接着登记插件，`register()` / `app.plugin()` 返回时激活已完成；此前这几种情形会在激活之前返回。
- 服务变更引起的重算晚一个微任务才跑：`provide` 或撤回这次调用返回时，依赖方的激活与拆卸还没开始；同一拍里的几次服务变更只重算一遍、通知一次；同一拍里服务下线又上线，依赖它的插件不拆。
- required 依赖被提供者自行撤回时，依赖方挂在它上面的跟随与登记在撤回这次调用里清掉，收尾在随后的重算里。
- 配置或选项上的 getter、Proxy 陷阱与宿主日志器里发起管理动作或停机时，下面三处都先把这些代码执行完，再判定与写入：
  - 激活：拷配置的陷阱里或装配函数里已被接手的激活不再调 `apply`；宿主日志器的 `child` 改为每条通过校验的登记调用一次，不再随每次激活调用。
  - `updateConfig`：新配置的 getter 或陷阱里停机、卸载这个插件时返回 false，旧配置不变；入参无效时那句日志的后半句由「保留旧配置」改成「不更换配置」。
  - `provide`：选项的 getter 里卸载这个插件或停机时，这次登记被拒收并记「已关闭，忽略」；选项上的 getter 各执行一次，对已关闭的激活调用也会先读一遍选项，读取抛错原样抛出；重复登记与撞名两条告警在登记写入并通知之后才记，登记没成时不再记。
- 重算中途抛错而途中来过请求时，`idle()` 与停机照常落定；此前 `idle()` 不落定。
- 契约、使用文档与随包发布的类型说明里的说法向代码看齐，行为不变。

## 2026-11-15（core 0.23.2 patch；1 个包：1 patch）

没有破坏性变更，也没有看得到的行为变化。

- @aalis/core 0.23.2：排激活次序与排关闭计划时，就绪的里面取最靠前的不再逐个扫；排关闭计划时全体激活的依赖只算一遍。插件上千时登记、卸载与停机更快，激活次序、关闭次序、日志与抛错不变。

## 2026-11-15（core 0.23.1 patch；35 个包：35 patch）

没有破坏性变更，也没有看得到的行为变化。

按补丁版本：core 0.23.1、schema-config 0.17.1、schema-i18n 0.1.2、schema-message 0.12.2、api-agent 0.13.1、api-approval 0.3.1、api-asr 0.12.3、api-authority 0.12.2、api-checkpoint 0.2.1、api-code-sandbox 0.7.1、api-commands 0.10.1、api-contributions 0.2.1、api-cron-engine 0.9.1、api-doctor 0.11.1、api-events 0.1.1、api-flow-control 0.9.1、api-gateway 0.11.1、api-hooks 0.4.1、api-i18n 0.1.1、api-llm 0.16.1、api-media 0.14.2、api-memory 0.10.1、api-package-manager 0.3.2、api-persona 0.10.1、api-process 0.10.2、api-session-history 0.3.1、api-session-manager 0.14.1、api-session-settings 0.2.1、api-storage 0.10.2、api-todo-list 0.2.1、api-tools 0.14.1、api-trigger 0.3.2、api-user-relation 0.2.1、api-webui 0.15.1、api-workflow 0.14.1。

- 34 个契约包（`api-*`、`schema-*`）：源码里的说明文字不再点名第一方插件，按角色写（提供者、消费方、适配器、触发插件等）。类型与运行时代码不变，随包发布的类型声明里的说明随之更新。
- @aalis/core 0.23.1：内部的限时等待删掉一处不起作用的拒绝处理，行为不变。

## 2026-11-14（core 0.23.0 minor；25 个包：17 minor / 8 patch）

按次版本：core 0.23.0、runtime 0.22.0、schema-config 0.17.0、api-agent 0.13.0、api-commands 0.10.0、api-doctor 0.11.0、api-host-config 0.5.0、api-session-protocol 0.3.0、api-tools 0.14.0、plugin-agent 0.19.0、plugin-cli 0.16.0、plugin-commands 0.17.0、plugin-file-reader 0.17.0、plugin-media 0.19.0、plugin-session-server 0.5.0、plugin-tools 0.14.0、plugin-webui-client 0.19.0；按补丁版本：create-aalis 0.11.1、api-media 0.14.1、schema-message 0.12.1、plugin-doctor 0.11.1、plugin-hooks 0.4.1、plugin-message-archive 0.15.1、plugin-tool-search 0.13.2、plugin-webui-server 0.19.1。

依赖下限随本批改形的契约抬高：api-doctor 的 `@aalis/core` peer 到 `>=0.23.0 <1.0.0`；plugin-agent 对 api-agent 到 0.13.0，plugin-commands 对 api-commands 到 0.10.0，plugin-tools 对 api-tools 到 0.14.0，plugin-session-server、plugin-cli 对 api-session-protocol 到 0.3.0，runtime 对 schema-config 到 0.17.0、对 api-host-config 到 0.5.0。

须同批升级的两组：plugin-agent 与 plugin-media、plugin-file-reader（旧版的后两者在新版契约下激活失败，或登记落空、附件不被处理）；plugin-session-server 与连它的客户端 plugin-webui-client、plugin-cli（协议号不符即断开）。

### 删掉应用名称

- @aalis/core（破坏性）：删 `AppOptions.name`。启动日志第一行固定写 `Aalis Core <版本>`。
- @aalis/schema-config、@aalis/api-host-config、@aalis/runtime（破坏性）：配置文档顶层的 `name` 不再是核心键。`CORE_CONFIG_SCHEMA` 与 `AalisConfig` 去掉它，设置页的全局配置少一项，`--init` 生成的主配置不带它；`PUT /api/config` 只收 `logLevel` 与 `slowThresholdMs`，带 `name` 回 400。已有配置文件里的 `name` 行不再起作用，当作普通的顶层字段原样保留，可以手动删掉。
- create-aalis：生成的主配置不带 `name`。
- @aalis/api-session-protocol、@aalis/plugin-session-server（破坏性）：握手回应去掉 `appName`；plugin-session-server 不再使用 `host-config` 服务。会话协议号升到 `0.3.0`（删字段是不兼容的修改）：报 `0.2.x` 的客户端连上来按版本不符断开。
- @aalis/plugin-webui-client：标签页标题与房间里她的回复的说话人固定写 Aalis；握手报协议号 `0.3.0`。
- @aalis/plugin-cli：欢迎行固定写「欢迎使用 Aalis」，不再取人设名；页眉、回复前的署名与状态页照旧写人设名。握手报协议号 `0.3.0`。

### 删掉指令别名

- **破坏性**：`@aalis/api-commands` 的 `CommandBuilder.alias()` 与 `Command.aliases` 删除，`@aalis/plugin-commands` 不再按别名解析，帮助详情不再有别名一行。要两个叫法的插件把同一个处理函数登记成两条指令，两个名字各自算权限。指令选项的短写（`-x`）不变。

### 删掉输入预处理器登记接口

- **破坏性**：`@aalis/api-agent` 的 `PreprocessorFn`、`AgentService.registerPreprocessor` 与绑定接口 `BoundAgent` 删除，`@aalis/plugin-agent` 一并删掉实现。要在每条输入进一轮之前加工它的插件改挂钩子：`hooks.use.middleware('agent:input:before', ({ message }, next) => …)`，不调 `next()` 即丢掉这条输入的规则不变。
- @aalis/plugin-media、@aalis/plugin-file-reader：处理改挂 `agent:input:before`，按各自的位次排（原先排在 plugin-agent 的位次上）；第一方的执行次序不变（文件读取、识图、技能、用户画像）。plugin-file-reader 的可选依赖 `agent` 换成 `hooks`，plugin-media 不再声明 `agent`。
- @aalis/plugin-media：挂上中间件时的日志由「媒体识别预处理器已注册」改为「媒体识别已挂到输入阶段」，中间件失败时的告警由「media preprocessor 失败」改为「输入阶段的媒体中间件失败」。

### 登记表按登记方的位次排

与钩子链、事件监听、同优先级的服务提供者同一条规则：宿主的根最前，插件按实例 id 的码元序，同一登记方按登记先后；不看登记发生的时刻，插件重启后不换位置。

- @aalis/api-tools、@aalis/plugin-tools（破坏性）：提供者契约 `ToolService.register`、`registerGroup` 多一个参数 `seat`，绑定接口代传。给模型的工具清单按位次排，保存一个插件的配置之后清单不再换次序。重名的工具、分组都留着：位次靠前的那条生效，它撤回后下一条顶上，工具重名另记一条告警（原先后登记的覆盖先登记的，生效的撤回后这个名字就没有工具了）。
- @aalis/api-commands、@aalis/plugin-commands：同名指令的几层声明按位次叠放，位次靠前的那层生效（原先后登记的生效，插件一重启生效的就换人）。权限照旧取各层里最严的。

### 删掉初始化期的重试预算

required 服务被撤，依赖它的插件下场、回到 `pending`，服务回来再装，这条照旧。

- @aalis/core（破坏性）：删掉初始化期 required 缺失的重试预算（每个插件 `2 × 插件数 + 8` 次）。初始化里用到已被撤的 required 服务、转入后台的初始化途中 required 下线，这两种情形原先记满转 `error`，现在都回到 `pending`、不计次数，依赖每回来一次就再装一次。失败码 `required-retry-exhausted` 从 `CoreFailureCode` 删除，插件不会再因为这个原因进 `error`。
- 行为互相矛盾的插件组合（一方装好就让另一方撤掉它必需的服务，它被拆后那个服务又回来）会一直重试，core 不判断也不拦；其间不让出事件循环的会占住进程。已在运行的插件丢依赖本来就不计次数，这一点没有变。
- @aalis/api-doctor：删这个失败码的说明文字，需要 core 0.23.0。@aalis/plugin-doctor：`plugins.errored` 的说明去掉「或自动重试用尽」。

### 关闭与重算

- @aalis/core：提供者关闭时，跟随它的下游即使自己已在关闭，挂在这个提供者上的那一条跟随清理也先于提供者自己的清理执行。原先已在关闭的跟随者留到自己的撤回段，同一拍里先卸提供者再卸下游、互相跟随的插件一起停机、宿主的根跟随插件的服务这几种情形里，跟随的清理拿到的是已清理的提供者。这一条清理因此可能早于跟随者自己的收尾。
- @aalis/core：一次登记或启停引起的重算，`plugins` 服务的 `watch` 订阅收到一次通知（原先多为两次）。

### 两处原本无声的情形记告警

- @aalis/plugin-hooks：同一个 handler 再调 `next()`，每次记一条 warn 点名钩子与登记方（不等结果的调用方原先收不到任何提示）。
- @aalis/plugin-webui-server：运行中 `webui-client` 的提供者一家不剩时照旧托管最后挂上的目录，刚变成这样时告警一次并写明目录。

### 只改注释的包

- @aalis/schema-message、@aalis/api-media、@aalis/plugin-message-archive、@aalis/plugin-tool-search：只改注释里的说法，行为不变。

## 2026-11-13（core 0.22.0 minor；71 个包：62 minor / 6 patch / 3 新包 api-events、plugin-events、api-host-restart）

按次版本：core 0.22.0、runtime 0.21.0、create-aalis 0.11.0、api-agent 0.12.0、api-approval 0.3.0、api-doctor 0.10.0、api-gateway 0.11.0、api-hooks 0.4.0、api-host-config 0.4.0、api-llm 0.16.0、api-media 0.14.0、api-memory 0.10.0、api-session-manager 0.14.0、api-session-settings 0.2.0、api-todo-list 0.2.0、api-tools 0.13.0、api-webui 0.15.0、api-workflow 0.14.0、schema-message 0.12.0、plugin-adapter-onebot 0.18.0、plugin-agent 0.18.0、plugin-authority 0.16.0、plugin-chat-approval 0.2.0、plugin-checkpoint 0.18.0、plugin-cli 0.15.0、plugin-commands 0.16.0、plugin-doctor 0.11.0、plugin-file-reader 0.16.0、plugin-flow-control 0.17.0、plugin-gateway 0.10.0、plugin-hooks 0.4.0、plugin-i18n 0.2.0、plugin-image-sender 0.11.0、plugin-llm-deepseek 0.17.0、plugin-llm-ollama 0.15.0、plugin-llm-openai 0.17.0、plugin-media 0.18.0、plugin-memory-summary 0.15.0、plugin-memory-vector 0.16.0、plugin-message-archive 0.15.0、plugin-package-manager 0.12.0、plugin-persona 0.16.0、plugin-process-local 0.11.0、plugin-prompt-budget 0.10.0、plugin-reach 0.4.0、plugin-scheduler 0.18.0、plugin-session-manager 0.17.0、plugin-session-server 0.4.0、plugin-session-settings 0.2.0、plugin-skills 0.16.0、plugin-subtask 0.16.0、plugin-todo-list 0.14.0、plugin-tool-browser 0.16.0、plugin-tool-onebot 0.14.0、plugin-tools 0.13.0、plugin-trigger-policy 0.18.0、plugin-usage-stats 0.3.0、plugin-user-profile 0.16.0、plugin-user-relation 0.18.0、plugin-webui-client 0.18.0、plugin-webui-server 0.19.0、plugin-workflow 0.18.0；按补丁版本：schema-config 0.16.3、api-asr 0.12.2、api-trigger 0.3.1、plugin-contributions 0.3.2、plugin-tool-system 0.14.3、plugin-websearch-serper 0.13.2；新包：api-events 0.1.0、plugin-events 0.1.0、api-host-restart 0.1.0。

本批用到事件、就绪回调、`watch`、位次或 `host-restart` 的 57 个包，`@aalis/core` 的 peer 下限抬到 `>=0.22.0 <1.0.0`（三个新包同此）：它们与 core 0.21 不能混装。

### 事件总线搬出 core，core 不再发事件

- @aalis/core（破坏性）：core 不再内置事件总线。删掉内置服务 `events`（内置服务剩五项：`lifecycle`、`logger`、`config`、`provide`、`services`）与包根导出的 `events`、`Events`、`AalisEvents`。事件改由一对新包提供，做法与钩子、贡献点相同：契约 `@aalis/api-events`，默认提供者 `@aalis/plugin-events`。用到事件的插件改从 `@aalis/api-events` 导入 `events` 并把它加进 `dependencies`，`AalisEvents` 的增广改写成 `declare module '@aalis/api-events'`；服务名仍是 `events`，`uses` 的写法不变。
- @aalis/api-events 0.1.0（新包）：`events` 描述符、扩展点 `AalisEvents`、`EventArgs`、监听器签名 `EventHandler` 与提供者契约 `EventBus`。没有提供者时 `emit` 什么都不做；`on` 的登记留着，提供者上线后挂上，上线之前发出的事件不补发。
- @aalis/plugin-events 0.1.0（新包）：默认提供者。派发规则与原来相同：逐个等、只送达派发开始时已登记的、监听器之间互相隔离，监听器抛错记 warn 并点名登记方。部署须装上它：没装时声明了必选 `events` 的插件停在 pending。它是普通插件，可以在管理页停用。
- @aalis/core（破坏性）：core 不再发事件，`AalisEvents` 里原有的八个事件删掉：`app:ready`、`app:started`、`app:stopping`、`app:restarting`、`service:changed`、`plugins:changed`、`plugin:loaded`、`plugin:unloaded`。整体装好之后开始对外干活用 `lifecycle.onReady`；收尾用本激活的 `signal`、`onDrain`、`onDispose`；某个服务的提供者可能变了用它选择层的 `watch`；插件状态可能变了用 `plugins` 服务的 `watch`。`plugin:loaded`、`plugin:unloaded` 没有替代。
- @aalis/core：总线上只为内置事件存在的部分一并删掉：一次性事件的补发、单个监听器的等待上限。原来名字以 `app:` 开头的事件（含插件自己声明的），单个监听器至多等 `slowThresholdMs`，现在一律等到它返回。
- @aalis/plugin-events：停机时提供者按关停计划关闭，声明了 `events` 的插件都排在它之前收尾。宿主根最后关闭：提供者关闭之后，根上的监听不再收到事件，根这时发出的事件也没有提供者可送；原来一直送到根关闭。

### 就绪回调、停机状态与变化订阅

- @aalis/core：`lifecycle` 新增 `onReady(fn)`。`start()` 先等插件状态静置，再按激活顺序逐个激活、同一激活内按登记序逐个等，宿主根排在全部插件之后；启动之后才激活的插件在自己的 `apply` 落定后跑；本激活的就绪回调开始跑之后才登记的（含在回调里登记的），下一个微任务另跑，不排进这一趟，`start()` 不等它。单个回调至多等 `slowThresholdMs`，抛错与拒绝只记在该激活名下；在跑的回调算这次激活的在飞工作，关闭等它落定。
- @aalis/core：`start()` 多等一次静置并跑完就绪回调才落定，「启动完成」随之晚记；启动途中已开始停机的不记。
- @aalis/core：新增 `App.stopping`（只读布尔）：`stop()` 一开始即为 true。它在 App 本体上，给持有 App 的宿主读；插件拿不到，插件的 `lifecycle` 只有 `id`、`signal`、`onReady`、`onDrain`、`onDispose`，收尾与清理做什么不因整机停机还是单独停用而不同。
- @aalis/core：选择层新增 `watch(fn)`（这个服务对外的提供者或选择可能变了时调用），`plugins` 服务新增 `watch(fn)`（每轮重算收敛后调用；只登记了禁用条目时也调一次）。两处同一套规则：登记时不调；每次变化在下一个微任务里调一次，期间的多次合并成一次；订阅随这次激活撤回。
- @aalis/core（破坏性，类型）：`LifecycleCap.onReady`、`ServiceSelection.watch`、`PluginManagerService.watch` 与下面的 `BindingPort.seat` 都是必填成员，手写这几个接口的对象（如测试里的替身）要补上才能通过类型检查。
- @aalis/core（破坏性）：`plugins` 服务的提供者改成与内置服务相同的形状（按调用方的激活给门面），经 `services` 动态取 `plugins` 拿到的是这个函数，不再是管理对象；经 `uses` 声明取得的不变。
- @aalis/core：停机之后，插件留着的 `plugins` 句柄再调管理动作返回 false 并记 debug，原来抛服务不可用的错误。
- @aalis/core：`getStatus()` 的 `slow` 只在 `state` 为 `activating` 时给出；原来后台激活落定的收尾段里会读到 `error`、`pending` 或 `active` 又带 `slow`。

### core 公开面的删除与收紧

- @aalis/core（破坏性）：删 `createApp`，构造应用只有 `new App(options)` 一种写法，参数不变。
- @aalis/core、@aalis/runtime（破坏性）：删 `AppOptions.devMode` 与 `startAalis` 的 `devMode` 选项。它管的两条声明告警常开：同一激活以同一条目 id 把同一服务提供了两次；提供了服务却没写进 `provides`。设了 `NODE_ENV=production` 的部署装了声明不全的插件时，日志里会多出这两条。
- @aalis/core（破坏性）：`app.plugins` 只交出 `plugins` 服务契约里的方法，与插件拿到的门面相同；重算、停机开关、就绪相位、批量登记等内部方法不再调得到。
- @aalis/core（破坏性）：`defineService` 与 `optional()` 造出的对象造出即冻结，改 `name`、换 `bind`、加字段抛 TypeError。插件定义的 `uses` 与 `provides` 只收本份 core 造的描述符：手写的同形对象、展开出来的副本、`optional()` 里包着的手写对象、`optional()` 套 `optional()` 一律拒绝：`uses` 里的报「不是服务描述符（应为 defineService 的结果）」，`provides` 里的报「provides 含有不是描述符的元素」；另一份 core 造的照旧点名「来自另一份 @aalis/core」。`provide.use` 与 `app.bind` 仍按形状收。
- @aalis/core：`defineService` 的 `bind` 给了却不是函数时当场抛错，原来到激活绑定时才报；`provide.use` 的第一个参数没有服务名（缺、不是字符串、空白）时抛错，原来登记到 undefined 名下。
- @aalis/core：插件定义的 `provides` 不是数组时定义校验报「provides 必须是数组」。原来空串能通过校验、到激活核对时才以 TypeError 失败；`null` 当作没有声明，Set 等可遍历对象当作列表收下。
- @aalis/core（破坏性）：插件的 `name` 不能是 `root`（宿主根的实例 id），定义校验报「插件的 name 不能是 "root"：它是宿主根的实例 id」。
- @aalis/core（破坏性）：重启移出 core。删 `AppOptions.restartStrategy`、`App.restart`、类型 `RestartStrategy` 与应用服务上的 `restart`（应用服务只剩 `stop`）。见下面「重启」一节。

### 次序按登记方的位次，插件重启后不换位置

位次是登记方的身份：宿主的根最前，插件按实例 id 的码元序，同一登记方的几条按登记先后。原来按登记发生的时刻排，插件重启后重新登记就落到队尾。

- @aalis/core：同优先级的服务提供者按位次排。默认那家重启之后不再悄悄换成别家；冷启动、运行中装上、重启进程得到的次序相同。同一服务有几家同优先级的提供者、又没设偏好时，默认那家由插件 id 决定，可能与原先不同；界面上跟着服务次序的列表（平台连接、用量统计的余额等）按插件 id 排。
- @aalis/core：绑定口新增只读字段 `seat`，即消费方这次激活的位次，供枢纽服务的契约包登记时带上。
- @aalis/api-hooks（破坏性）：提供者契约 `HookRegistry.register` 多一个参数 `seat`，自己实现提供者的要收下并按（位次，登记序）排。新包 `@aalis/api-events` 的 `EventBus.on` 同样带 `seat`。
- @aalis/plugin-hooks、@aalis/plugin-events：钩子链与事件监听按位次排。同一个钩子上几家插件的中间件，先后由插件 id 决定，不再是谁先激活谁在前；插件重启、提供者重启或换人都不改变次序。`/clear` 的结果各行按插件 id 排。
- @aalis/plugin-webui-server：扫描到的前端由它代登记，优先级改为 -1（服务列表里如此显示），插件主动提供的前端（缺省 0）默认胜出。

### 钩子

- @aalis/plugin-hooks、@aalis/api-hooks（破坏性）：一个中间件里 `next()` 只能调一次，再调返回被拒的 Promise（「钩子 <hook>: handler(来自 <contextId>) 重复调用 next()」），没等它的不成为未处理的拒绝。原来再调会让链从游标处接着往下走：走到底之后再调，默认动作再执行一遍；下游截停或抛错之后再调，越过它接着往下走。只调一次的中间件行为与时序不变。自己实现提供者的，交给每个中间件的 `next` 同样只许调一次。

### 重启

- @aalis/api-host-restart 0.1.0（新包）：宿主服务 `host-restart`，接口 `HostRestart.restart({ rollback? })`；回滚凭据的类型 `RestartRollback` 从 runtime 搬到这里。宿主没有重启能力时不提供这个服务。
- @aalis/runtime（破坏性）：新增 `createHostRestart(app, strategy)` 实现这个服务，`startAalis` 在守护模式下把它独占登记在宿主根上，子命令模式不提供；类型 `RestartStrategy` 改由 runtime 导出，不再导出 `RestartRollback`。自己写宿主的改为在根上提供 `host-restart`。
- @aalis/plugin-commands、@aalis/plugin-webui-server、@aalis/plugin-package-manager：`/restart`、`POST /api/restart` 与更新后的重启改经 `host-restart`（可选依赖）。宿主不提供时照旧回报失败，原因写的是「服务 "host-restart" 不可用」。plugin-package-manager 不再依赖 `@aalis/runtime`；plugin-webui-server 不再声明应用服务。
- @aalis/runtime：以 `--service` 运行时，重启在退出之前等文件日志写完，`latest.log` 里不再缺停机尾声的几行。
- @aalis/runtime：重启已发起之后收到 SIGINT、SIGTERM（或输出断开）时停下：还没启动新进程的不再启动；已启动、还没报就绪的给它的进程组发 SIGTERM；服务形态的重启策略不再自行以 75 退出，退出码由那次停机决定。原来停机走完后新进程照样起来，而它自成会话、Ctrl+C 打不到。带回滚凭据时记一条说明：更新留在盘上，不自动回滚。
- @aalis/runtime：启动途中（插件加载、激活与就绪回调期间）收到 SIGINT、SIGTERM、SIGHUP 或输出断开同样走完停机；原来进程当场结束，已激活插件的收尾不跑。
- @aalis/runtime：配置热重载交叠、或途中应用开始停机时，文件里删掉的后缀实例不再以默认值写回文件、重新激活。

### 插件

- @aalis/plugin-process-local（破坏性）：清理时一律收掉经它启动的进程组，原来只在整机停机时收。单独停用、重启、卸载它时，可选依赖它的插件不随之关闭，它们的子进程被收掉，`wait()` 以被信号结束的结果落定。
- @aalis/plugin-tool-system：`exec` 的命令没被这次调用中止、却被信号结束时（被外部结束，或 `process` 的提供者停用、重启时收掉），结果另加 `note`「被信号 SIGKILL 结束」（信号名照实）；原来只有退出码 -1。
- @aalis/plugin-tools：收尾时还在跑的后台任务，原因统一写「Aalis 停止或工具注册表停用时还在跑」；停机途中、本插件开始收尾之前结束的任务照常通知。
- @aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client（破坏性）：管理事件 `app.restarting` 改名 `server.closing`，在 plugin-webui-server 自己的收尾里推：应用停机、重启与单独停用、重启本插件都推。页面收到后横条写「服务端已关闭，连上后自动刷新页面」，管理连接重连上以后整页重新加载。
- @aalis/plugin-webui-server、@aalis/plugin-i18n：`events` 改为可选依赖，在管理页停用 `@aalis/plugin-events` 时管理页照常在线，界面文字照常翻译。
- @aalis/plugin-webui-server：主动提供前端的插件运行中上线或下线、`webui-client` 的胜者换了目录时，重挂静态目录并推 `client.reload`；原来只在改偏好与摘除前端包时重挂。
- @aalis/plugin-cli：接管终端从「全部就绪工作完成之后」提前到就绪回调轮到它的那一刻。已知现状：插件按名字顺序登记时它排在人设的首次扫描之前，欢迎行写的是「Aalis」而不是主卡的名字；状态栏与回复的名字不受影响。
- 就绪工作改在就绪回调里做的七个插件（plugin-adapter-onebot、plugin-persona、plugin-skills、plugin-tool-onebot、plugin-trigger-laya、plugin-trigger-policy、plugin-webui-server）：启动之后才激活的实例（启用、重启、热装）在 `apply` 落定之后才做就绪工作，原来登记后下一个微任务就做。plugin-persona、plugin-skills、plugin-tool-onebot 不再用 `events`；plugin-i18n 加上可选的 `plugins`。
- create-aalis：新建项目的基础插件清单加上 `@aalis/plugin-events`。

## 2026-11-11（core 0.21.1；89 个包：9 minor / 79 patch / 1 新包）

按次版本：runtime 0.20.0、api-plugin-source 0.3.0、plugin-package-manager 0.11.0、plugin-scheduler 0.17.0、plugin-workflow 0.17.0、plugin-draw 0.6.0、plugin-code-sandbox-os 0.9.0、plugin-process-local 0.10.0、plugin-flow-control 0.16.0；按补丁版本：core 0.21.1、schema-config 0.16.2、api-host-config 0.3.1、api-agent 0.11.1、api-approval 0.2.1、api-asr 0.12.1、api-authority 0.12.1、api-media 0.13.1、api-package-manager 0.3.1、api-tools 0.12.2、plugin-adapter-onebot 0.17.2、plugin-agent 0.17.1、plugin-asr-openai 0.13.1、plugin-asr-whisper-cpp 0.13.1、plugin-authority 0.15.2、plugin-checkpoint 0.17.1、plugin-commands 0.15.1、plugin-contributions 0.3.1、plugin-embedding-ollama 0.13.1、plugin-embedding-openai 0.14.1、plugin-file-reader 0.15.1、plugin-hooks 0.3.1、plugin-image-sender 0.10.1、plugin-llm-deepseek 0.16.1、plugin-llm-ollama 0.14.1、plugin-llm-openai 0.16.1、plugin-maimai 0.12.1、plugin-media 0.17.1、plugin-memory-summary 0.14.1、plugin-memory-vector 0.15.1、plugin-message-archive 0.14.1、plugin-office 0.13.1、plugin-okx-trading 0.13.1、plugin-reach 0.3.2、plugin-session-manager 0.16.2、plugin-subtask 0.15.2、plugin-tool-browser 0.15.1、plugin-tool-onebot 0.13.1、plugin-tool-system 0.14.2、plugin-tools 0.12.1、plugin-user-profile 0.15.1、plugin-user-relation 0.17.1、plugin-websearch-serper 0.13.1、plugin-webui-server 0.18.1、api-doctor 0.9.1、api-llm 0.15.1、api-memory 0.9.1、api-process 0.10.1、api-reach 0.4.1、api-session-protocol 0.2.2、api-session-settings 0.1.1、api-webui 0.14.1、api-workflow 0.13.1、create-aalis 0.10.1、plugin-cli 0.14.3、plugin-cron-engine 0.10.1、plugin-doctor 0.10.1、plugin-i18n 0.1.1、plugin-mcp-client 0.15.2、plugin-mcp-server 0.15.1、plugin-memory-history 0.14.1、plugin-memory-inmemory 0.13.1、plugin-memory-mongodb 0.14.1、plugin-memory-sqlite 0.14.1、plugin-prompt-budget 0.9.1、plugin-session-server 0.3.2、plugin-skills 0.15.2、plugin-storage-local 0.16.1、plugin-tool-code-runner 0.12.1、plugin-tool-search 0.13.1、plugin-tool-session 0.16.1、plugin-trigger-policy 0.17.1、plugin-usage-stats 0.2.2、plugin-vectorstore-lancedb 0.14.1、plugin-webui-client 0.17.2、schema-i18n 0.1.1、schema-message 0.11.2、util-cron 0.2.1、util-json-repair 0.6.1；util-chromium 0.1.0（新包）。

### core 与配置

- @aalis/core、@aalis/schema-config、@aalis/runtime：配置拷贝改为逐层拷贝，数组里的数组也拷开，插件就地改它不再改到调用方传入的对象（如 runtime 的配置文档）；原型不是 `Array.prototype` 的数组（子类、vm 等别的 realm 造的、改过原型的）与别的类实例一样按引用透传。数组成环的配置与对象成环一样拒收：core 的登记与改配置返回 false，拒因写明是环状引用；runtime 装载 `aalis.config.yaml` 时，递归别名（如 `&a [1, *a]`）解出的成环数组让整份文档被拒，启动时拒绝启动，运行中的改动不生效、沿用旧配置，之后的进程保存与配置写坏时一样拒写，不盖掉这份手改（对象成环同样如此，原来环在插件配置段以外时运行态会先换成被拒的文档，下一次保存还会把手改整份盖掉）。
- @aalis/core：多实例的 id 须为「name:后缀」（前缀是本定义的 name、后缀非空），其余形状记 error 并拒绝登记。
- @aalis/core：`register` 与 `updateConfig` 收到的配置同一规则：须是纯对象，null、数组、原始值与类实例拒收、返回 false（register 记 error，updateConfig 记 warn）。`register` 不传配置即 `{}`；`updateConfig` 的配置必须传，不传同样拒收、保留旧配置。日志里的「配置无法拷贝」改为「配置无效」。
- @aalis/core：插件定义在登记时取定，之后再改定义对象不生效，要换定义先卸载再重新登记；`getStatus()` 每次交出新的数组与对象。`config.use` 每次激活一份拷贝，`getPlugin().config` 也交拷贝，插件就地改配置只影响本次激活。
- @aalis/core：事件总线与日志中枢按派发开始时的登记送达，途中新登记的不收这一次，途中退订的跳过；sticky 屏障（`app:ready`、`app:started`）派发途中才登记的监听器经补发收到，`start()` 不再等它。日志中枢同一函数订阅两次各收一份、各自退订。
- @aalis/core：插件管理器（`plugins` 作用域）的日志晚一个微任务交给宿主，宿主日志回调里看到的是改完之后的状态。注入日志器的 `child` 派生出的不是日志器时沿用上一层。
- @aalis/core：偏好与登记没变时不发 `service:changed`（同值的 `prefer`、没有可清的 `unprefer`、重复调用的退订）；停机打断的那一轮重算不发 `plugins:changed`。
- @aalis/core：去掉重算的轮数上限与「疑似插件间状态振荡」告警；初始化期 required 依赖缺失的重试预算不变。预算在激活途中用尽（apply 里访问 required 服务抛不可用）时，`failure` 的 `cause` 是这次抛出的不可用错误；在转入后台、还在激活中的插件因 required 依赖下线被拆时用尽的，`failure` 不带 `cause`。
- @aalis/core：关闭之后迟到登记的清理（`onDrain`、`onDispose`、`track`）各记一条 warn 并就地执行，陆续登记的清理整段收口共用一个 `disposeTimeoutMs`；拒收的告警统一写「激活 "x" 已关闭」。停机时无依赖的插件按登记序倒着关，重启过的不再提到最前。
- @aalis/core：宿主日志回调里（记「正在启动...」时）再调 `start()`，拿到的是同一次启动，不再启动第二次、让 `app:ready` 与 `app:started` 各发两次；`start()` 与 `stop()` 一样先交出完成对象再开始。
- @aalis/core：`pluginAll` 的一批里有一项为 null 或字段的 getter 抛错时只拒这一条，其余照常登记并激活；原来整批以 TypeError 拒绝，同一批已登记的条目停在 pending 没人重算。配置的 getter 在拷贝时重入登记同一 id 的，外层这一次按重名被拒，只登记、只启动一份。
- @aalis/core：`apply` 抛出读原型就抛错的值（如 getPrototypeOf 陷阱抛错的 Proxy）时照常转 error；原来停在 activating，没有失败原因。
- @aalis/core：停用、卸载、重启的中止信号在关闭计划排定之后才发（停机仍在冻结激活时发，早于 `app:stopping`），中止监听器里调 `stop()` 不再与停机互等。两张关闭计划交叠时，后一张里的提供者不再抢在前一张里还在用它的消费者收尾之前清理。
- @aalis/core：`follow` 的回调返回读 `then` 就抛错的值时，钉住的句柄照常在清理落定后失效，换了提供者之后不再打到旧实例；回调返回的 Promise 被拒时记一条带拒因的 warn。经 registrar 登记的条目同键替换后排到末尾，换提供者补登记时按这个次序（发给模型的工具次序不再随提供者重启变化）。
- @aalis/core：登记与改配置被拒时，错误作为日志的附加参数（带调用栈），不再内插进消息；初始化期重试用尽的那条 error 同样带上最后一次的不可用错误。
- @aalis/runtime、@aalis/api-host-config：插件配置段须为映射。留空读入即 `{}`；数组与标量在启动时一行报错退出（点名 `plugins.<id>`），热重载时搁置这次变更。host-config 的 `setPluginConfig`、`applyPluginConfig` 收到不是映射的配置时抛错，什么都不改。
- @aalis/schema-config：`validateConfig` 只认配置的自有属性，与 `parseConfig` 同一口径：schema 里有 `valueOf`、`toString` 这类与原型属性同名的字段而配置里没写时，按未配置处理（必填的报缺失），原来读到原型上的函数，报「期望 string，得到 function」。分组与数组元素同样如此。

### runtime 与插件来源

- @aalis/runtime（破坏性）：`withPluginConfigSync(app, store, opts?)` 不再收加载器，返回 `{ prepare }`，交给 `createPluginDiscovery` 新加的第四个参数 `options`（类型 `PluginDiscoveryOptions`）；发现驱动每批调用一次 `prepare`，这一批有改动就落盘一次，冷启动不再另外收尾。
- @aalis/api-plugin-source（破坏性）：插件来源服务（`PluginSourceService`）加必填方法 `loaded(name: string): boolean`：以 name 登记的主实例是经插件来源加载的（插件名即包名，即名为 name 的包加载上了）时为 true；name 没有登记、或是宿主绕过插件来源直接登记的，为 false。名字已登记时插件来源不再加载同名的包，所以名字已登记不等于这个包加载上了，判某个包装没装上看它。runtime 实现它。
- @aalis/api-plugin-source：新增 `declaresPlugin(manifest)`，`package.json` 的 `keywords` 含 `aalis-plugin` 即是插件；两个加载器与包管理共用这一份判定。
- @aalis/runtime：扫 packages 目录的 `createFsPluginLoader` 与 node_modules 加载器按同一份规则解析入口（`exports` 取 `"."` 的 import 条件目标，没有 `exports` 按 `main`），原来只看 `main`、没写时取 `dist/index.js`；入口解不出时告警并跳过。
- @aalis/runtime（破坏性）：插件定义的 `name` 必须与包名相同，不一致的包在发现时报错拒载，原来只告警、照常加载。同一轮发现到同名的两份只加载前一份，告警点名两处来源；插件名已登记的不再导入，宿主直接登记的另告警。跳过与拒载都在同步配置之前，不碰配置段。
- @aalis/runtime：启动时只读的核心键（`logLevel`、`slowThresholdMs`）按核心配置表单判定，与 WebUI 设置页同一套规则。`logLevel` 写成不是可选值的写法（如 `warning`）时告警并按默认级别输出，原来不提示、按 debug 全量输出；`slowThresholdMs` 写成带引号的数字照常可用。
- @aalis/runtime（破坏性）：删掉启动期日志缓冲 `installBootstrapBuffer`、`getBootstrapBuffer`，它在日志输出装好之前从没收到过条目。文件日志装载时先订阅再清空 `latest.log`，清空还没写完时到的条目照样写进去。
- @aalis/runtime（破坏性）：删掉退出时的终端复原（`installTerminalStateRestorer`、`restoreTerminalState` 与 `startAalis` 的 `terminalRestore`），改终端模式的插件（终端界面）在停用与进程退出时自己复原。
- @aalis/runtime：关掉所在的终端（SIGHUP）时走完停机、以 0 退出；以 `--service` 运行时 `kill -HUP` 同样走完停机、以 0 退出。按 Ctrl+C 开始停机时在 stderr 提示改按 Ctrl+\（Windows 为 Ctrl+Break）当场退出；停机途中再按 Ctrl+C 不打断停机。
- @aalis/runtime：stdout、stderr 写出错 EIO 或 EPIPE（终端已挂断、管道的读端已走）时与 SIGHUP 一样走完停机，此后的写不再报错；以 `--service` 运行时以 75 退出、由服务管理器重新启动进程，否则以 0 退出。respawn 出来的后代自成会话，关掉终端时收不到 SIGHUP，原来之后写日志得到 EIO 就以 1 退出、不经停机。
- @aalis/plugin-package-manager（破坏性）：插件 id 就是包名，不再为取定义名另外 import 插件入口，`declaresPlugin` 移到 `@aalis/api-plugin-source`、本包不再导出；`PackageManagerDeps` 去掉 `resolveDefinitionName` 与 `listPluginInstanceIds`（实例改按 `pluginStatus` 的 `name` 筛），新增必填的 `signal`（本插件这次激活的中止信号）与 `loaded(name)`（这个插件名的插件是不是经插件来源从同名的包加载的），`log.warn` 改为必填，其余成员一律必填（原来可选的 `pluginStatus`、`availableServices`、`idle`、`recoveryChannelProviders`、`cleanupConfig`、`restartApp` 各带一段缺省时的后备做法）。插件名被宿主直接登记的插件占着时，安装回执写明、未加载（`ok` 为 false），不再报已安装并加载；卸载这样的包只卸包，不卸那个插件、不动它的配置。新增 peerDependencies `@aalis/runtime >=0.20.0 <1.0.0`：runtime 低于 0.20.0 时无法安装、也无法更新到本版。
- @aalis/plugin-package-manager：安装、卸载与更新认同一套包名与版本写法，带构建元数据的版本（如 `foo@1.0.0+build`）能装了，原来只能更新、安装时报非法包名。
- @aalis/plugin-package-manager：本插件停用、重启或停机时打断在途的 npm（装、卸、更新与更新的预检）。已经动过文件的，等 npm 退出后把 package.json 与锁文件还原到操作前（原本没有锁文件的删掉），回执 `ok` 为 false，写明没有生效、node_modules 可能不一致时在安装目录执行 `npm install` 即可对齐；还没动文件就被打断的回「已中止，没有改动」，收尾期间新来的装卸回「包管理正在停用」。收尾等还原做完，新实例在此之前不启动，不再与旧实例的 npm 同时改这两份文件。原来停用、重启时 npm 照常执行完毕，新实例可以另行启动一个；停机时 npm 被结束，两份文件不还原。
- @aalis/plugin-package-manager：更新装完而宿主不能重启（没有重启策略、或应用已开始停机）时，回执写明已更新、不能自动重启的原因，手动重启后生效（`restarting` 为 false），之后的装卸照常受理；原来更新以错误结束，包管理一直报「正在进行中」，直到重启。

### 计划任务与工作流

- @aalis/plugin-scheduler、@aalis/plugin-workflow（破坏性）：storage 由 optional 改为 required，storage 上线之前不激活，下线时随之停下，重新上线后按文件读回。scheduler 拆卸时等排队中的动态任务写盘落定；workflow 的触发器关闭之后不再挂新的。
- @aalis/plugin-scheduler（破坏性）：持久化文件（`persistPath`）由任务数组改为对象 `{ jobs, onceFired }`：`jobs` 是动态任务，`onceFired` 是配置里一次性任务的执行记录（任务名到执行过的那次 `runAt` 原文）。旧的数组形状按结构不对处理：发一条 error 提示，本次运行不载入其中的动态任务、不写这个文件，也不安排配置里的一次性任务。配置里的一次性任务到点先记下再执行，之后每次激活（宿主重启、重载本插件、改配置、storage 重启）见到记录都不再执行；过了 `runAt` 而没有记录的（如停机时错过）激活时补执行一次，配置里改了 `runAt` 算新的一次。原来执行完只在内存里停用，之后每次激活都以 owner 身份再注入一次指令。
- @aalis/plugin-scheduler：一次性任务不再因重载执行两遍。已过期的改排 0ms 定时器，句柄随清理撤掉，激活后紧接着重载本插件时旧实例不再先执行一次；动态一次性任务到点先从任务表删掉并落盘再执行，执行途中重载时新实例不再执行第二遍，旧实例执行完也不再按自己的内存整表写盘、盖掉新实例这期间建的任务。执行期间同名重建的任务（计划任务页编辑、`setJob`）留着，原来随执行完的那条一起被删。

### 浏览器工具与绘图

- @aalis/util-chromium 0.1.0（新包）：浏览器工具与绘图共用的 Chromium 启动器，含绘图用的离线渲染。@aalis/util-offline-render 并入它，不再更新。
- @aalis/plugin-draw（破坏性）：是否带 Chromium 沙箱由新配置 `sandbox` 决定，默认不带；原来先试带沙箱，启动失败就回落到不带并记住。打开后带沙箱启动失败时报错，写明可在配置里关掉，不回落。
- @aalis/plugin-tool-browser：新增配置 `sandbox`（默认 false，与原来的行为相同），打开后的规则同绘图。浏览器经管道连接，宿主不经停机退出（kill -9、内存耗尽）时浏览器随之退出；不再让 puppeteer 接管 SIGINT、SIGTERM、SIGHUP，原来按 Ctrl+C 时以 130 退出、停机无法执行完毕。没装自带的 Chrome 又没配 `executablePath` 时的自动下载能用了，原来跑的命令行路径不存在，下载必定失败。
- @aalis/util-chromium：离线渲染的空闲关停不关正在渲染的浏览器，等最后一次渲染结束再满一个空闲时限才关；原来（util-offline-render）一次渲染跨过空闲时限时浏览器被关掉、这次出图失败，并发时先结束的那次重设计时也一样。
- @aalis/util-chromium、@aalis/plugin-tool-browser：首次自动装 Chrome 先装进缓存根下本次新建的临时目录，装完整个目录改名到最终位置，临时目录随后删掉；下载或解压途中被打断（超时、停用、停机）后，缓存里不留半截的压缩包或缺文件的安装，下次照常装好。原来直接解到最终目录：下载阶段被打断的，之后每次都报目录在而可执行文件不在，解压阶段被打断的判为已装却无法启动，都要手动删缓存。最终目录在而可执行文件不在的，换成这次装好的；可执行文件已解出、别的文件缺的旧目录判不出，照常当已装。Windows 上改名与装成之后删临时目录遇到刚解出的文件被短暂占住时隔一会儿重试，合计约 15 秒；没装成的临时目录只删一次，删不掉留给之后的过期清理。
- @aalis/plugin-tool-browser：首次下载 Chrome 的输出不再写进宿主终端（原来把终端界面写花），全文记进调试日志，失败的报错带上 stderr 结尾的 1500 个字符。下载随停用中止，在途的调用报「浏览器工具已停用」，不记「启动浏览器失败」；原来要等满 5 分钟的下载时限，插件超过清理宽限仍无法停止，同一 id 在它停下之前无法启动新实例。停用时不再逐页关闭页面，直接关浏览器，浏览器无响应时不再每页等约 60 秒、拖过 5 秒的清理宽限。
- @aalis/util-chromium：启动浏览器一律启动 Chrome（浏览器工具、绘图的离线渲染都经它）。puppeteer 的默认浏览器配成别的（`PUPPETEER_BROWSER`、`.puppeteerrc`）时，原来启动的是那个浏览器：配成 Firefox 时，浏览器工具的网络闸（`blockPrivate`）与离线渲染的封网靠的是 Chromium 的参数，Firefox 不认，静默失效；那个浏览器没装时，浏览器工具还每次调用都去下载自带的 Chrome，下载失败、无法启动。这种配置下现在不自动下载，没装 Chrome 时由启动报错；puppeteer 配置里又指定了那个浏览器的可执行文件、而插件没配 `executablePath` 时不启动它，报错写明原因。

### 代码沙箱

- @aalis/plugin-code-sandbox-os（破坏性）：macOS 沙箱里的代码只能给同一沙箱里的进程发信号；放行同一沙箱建的 POSIX 信号量，Python multiprocessing 的锁、队列与进程池可用；不再放行 POSIX 共享内存，`multiprocessing.shared_memory` 在 macOS 沙箱里报 PermissionError。
- @aalis/plugin-code-sandbox-os：沙箱里的命令另接本插件这次激活的中止信号，本插件停用或重启时随之停下；原来只接调用方的信号，调用方没中止（如 code_runner 转到后台之后）时命令照常运行，code_runner 不带超时。

### 在途的工作随停用、停机与回合中止停下

- @aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama：对话请求（含流式）另接本插件这次激活的中止信号。模型插件停用或重载时，在飞的请求随之停下，报「LLM 插件已停用或重载，这次请求中途停下」（DeepSeek、Ollama 开头写各自的名字），不记请求失败的告警；原来调用方没中止时，请求由旧实例照常执行，直到写完或到停顿超时。改配置也会重载插件，所以改配置时正在生成的回复会中途停下。
- @aalis/plugin-llm-ollama：发图前下载网址图片接这次模型调用的中止信号（本插件停用时同样停下），中止时下载随之断开、以中止原因结束，不再告警「下载图片异常」，要求带图的识图调用也不再报「图片全部获取失败」；原来要等到 30 秒的下载超时。
- @aalis/plugin-tools：普通（不可转后台的）工具调用随这条登记撤回（所属插件停用、重启）中止：处理函数与它里面未决的取用审批收到的信号随之断开，中止原因是「工具 X 已撤回登记」，处理函数按它抛出时回执就是这句话。原来普通调用只收回合的信号，所属插件停用后处理函数照旧执行完毕，未决的取用审批也不撤；撤回信号不带原因，按它停下的调用回执是「This operation was aborted」。处理函数收到的信号因此不只随回合中止：@aalis/plugin-memory-vector 的 `memory_recall`、@aalis/plugin-subtask 的 `wait_subtasks` 与 @aalis/plugin-workflow 的 `workflow_run` 被中止时回「调用已中止」（后两个带「，不再等」），原来回「回合已中止」。
- @aalis/api-media、@aalis/plugin-media：`describe`、`transcribe`、`describeVideo` 的选项（`DescribeOptions`、`TranscribeOptions`、`DescribeVideoOptions`）与处理器的 `TranscribeInput` 加可选的 `signal`。media 把调用方的信号与本插件这次激活的合并，交给下载、ffprobe、ffmpeg 抽帧与抽音轨、语音转码、转写与识图的模型调用，调用方中止或 media 停用、停机时随之停下，不再等到各自的时限（下载 15 秒、ffprobe 30 秒、转码 60 秒、抽音轨 120 秒）。中止时 `describe`、`describeVideo` 不告警；`transcribe` 抛中止原因，原来告警「音频识别失败」并回 undefined。`describeImage` 与交给主模型前的规范化、抽帧原来只接调用方的信号，现在同样合上本插件这次激活的，media 停用或重启时随之停下；主模型直通时发出前的抽帧这样被中止的，这条消息的图不再交出，这一轮照常往下。来消息即识别是本插件自己发起的，接本插件这次激活的信号：停用后这条消息后面的附件不再处理，中止的附件记为出错但不告警（原来告警「附件处理失败」），描述位不写「未能识别」或「识别失败」。
- @aalis/api-asr、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp：`TranscribeInput` 加可选的 `signal`。两个后端把它与本插件这次激活的信号合并，再与超时一起交给音频下载、转写请求、ffmpeg 转码与 whisper-cli，谁先到按谁停：调用方中止、或提供转写的插件停用、重启时随之停下，以中止原因拒绝，不报「ffmpeg 转码失败」「whisper-cli 失败」；原来只有超时（下载 15 秒，转写请求与 whisper-cli 默认 10 分钟，转码 5 分钟）。plugin-media 经 asr 桥接转写时交调用方的信号，没给时交本插件这次激活的。
- @aalis/api-agent、@aalis/plugin-agent、@aalis/plugin-media：`agent:llm:before` 的数据加可选的 `signal`，是这一轮的中止信号（回应 `token:request` 的估算不在回合里，不带），plugin-agent 开轮与工具调用之后再请求时都填上。媒体交给主模型前的下载与抽帧接它：这一轮被停下（停止键、禁言、停机等）时随之停下，钩子抛中止原因，这一轮按中止收尾；原来要等到下载、ffprobe、ffmpeg 各自的时限才收尾。
- @aalis/plugin-okx-trading：请求另接这次工具调用的中止信号，与 `timeoutMs` 超时谁先到按谁停，回合中止时随之停下。发出之前已中止的不发请求、回中止原因；改变状态的请求（POST：下单、撤单、改单、平仓、杠杆与仓位模式、保证金、策略委托、划转）发出之后被中止或超时的，OKX 可能已经执行，回「请求已发出后中止，OKX 是否已执行未知：先查询订单、持仓或资金状态，确认之后再决定是否重试」，不再报成失败；查询类照旧回中止原因或超时。
- @aalis/plugin-okx-trading：改变状态的请求没拿到确切结果的（连接出错、读到一半断开、2xx 而响应体不是 OKX 的回执（截断的 JSON、中转或代理回的网页等）、网关或服务端报 5xx、OKX 的业务码 50004 即它那边的接口超时）同样回结果未知并带上出错原因，提示先查询；原来报成普通失败，模型可能重下一单。别的照常报失败。
- @aalis/plugin-commands：指令的处理函数抛中止原因（`name` 为 `AbortError`，如所属插件停用、停机时随它这次激活的信号停下）时回「指令 /x 已中止」，只记 debug；原来按执行失败回「指令执行失败：…」并记 error。
- @aalis/plugin-adapter-onebot：附件落盘前的下载与语音转码、发送时网址附件与正文里媒体标记的下载，以及合并转发展开时转发内图片、语音、视频的识别与摘要的模型调用，都接本插件这次激活的中止信号，停用、停机时随之停下，不等各自的时限（下载 30 秒、转码 60 秒）。中止的转码不再记「音频转 WAV 失败」；中止的展开不交出、不进转发缓存与记忆元数据，不按识别失败写占位，也不记「摘要生成失败」。
- @aalis/plugin-tool-system：`http_request` 接这次调用的中止信号，回合被停下（停止键、禁言、停机）时请求与读响应体随之断开，回「请求失败: <中止原因>」；原来要等到超时（默认 30 秒）。
- @aalis/plugin-office：`doc_add_image` 与 `ppt_add_image` 的插图来源是网址时，下载接这次调用的中止信号，回合中止时随之停下；原来要等到 15 秒超时或读完。
- @aalis/plugin-websearch-serper：`web_search`、`search_images` 的请求接这次调用的中止信号，web-search 服务的搜索接本插件这次激活的信号，回合中止或停用时随之停下、以中止原因结束，不记「搜索失败」；原来要等到 15 秒超时，期间占着限流槽。
- @aalis/plugin-maimai：查分器请求接中止信号（工具用这次调用的，指令用本插件这次激活的），回合中止或停用时随之停下，回「查询失败：<中止原因>」，不再回「查分器暂时连不上」；曲库的别名请求被中止时不再把缺了别名的曲库缓存一小时。
- @aalis/plugin-tool-onebot：`onebot_get_forward_msg` 当场获取转发时给里面的图识图，接这次调用的中止信号：回合中止时后面的图不再识别，调用抛中止原因，不把缺了描述的正文当结果交出。
- @aalis/plugin-image-sender：`preview_image` 的识图接这次调用的中止信号，调用被中止时后面的图不再识别、以中止原因结束，原来把一串中止错误当正常结果交回；每张 25 秒的时限也交给识图，到时下载与识图随之停下，这张回「vision 超时」后接着下一张，原来到时只停止等待，识图照常执行完毕。
- @aalis/plugin-file-reader：入站消息里网址来源文件的下载接本插件这次激活的中止信号，停用、停机时随之停下，不写「处理失败」的描述、不告警，这条消息后面的附件不再处理，消息照常往下交。读 DOCX 时内嵌图片的识图接中止信号（`read_uploaded_file` 用这次调用的，上传时内联解析用本插件这次激活的），中止时这次读或这个附件按中止收尾，不报「DOCX 解析失败」，也不把缺了图片描述的正文写进缓存，原来写进去之后的读取一直缺图片描述。内嵌图片识别的 30 秒整体时限交给识图，到时在飞的识图随之中止、不再开始新的，原来到时只停止等待。
- @aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai：`embed()` 与取模型列表（配置页模型下拉的来源）的请求另接本插件这次激活的中止信号，停用、重启、停机时在飞的请求随之停下，`embed()` 以中止原因结束、不再重试，取模型列表照旧回空列表；原来调用方没中止或没给信号时要等到 `timeoutMs`，embedding-ollama 还可能按 `retries` 再发。embedding-ollama 的诊断探测也随之停下，检查以中止原因抛出，不报不可用。
- @aalis/plugin-reach：取 owner 的 login shell 环境接本插件这次激活的中止信号，停用、停机时那个 shell 按进程组停掉，在等的调用以中止原因结束，不再告警没取到环境、改用守护进程的环境；原来要等到 10 秒时限。
- @aalis/plugin-session-manager：自动标题的模型调用接本插件这次激活的中止信号，停用、停机时随之停下，不告警「自动生成标题失败」，也不再改用用户消息写标题、发 `session:updated`。
- @aalis/plugin-memory-summary：后台与手动压缩的摘要请求接本插件这次激活的中止信号，停用、停机时随之停下，压缩以中止原因结束，不再包成「摘要模型调用失败」、告警「压缩没有压成」。
- @aalis/plugin-user-profile：事实提取的模型调用（含解析失败后的重试）接本插件这次激活的中止信号，停用、停机时随之停下。
- @aalis/plugin-user-relation：关系图抽取与整理的模型调用（别名核验、事件核验、合并后的摘要重写、层级推断、侧向父实体推断）与实体、事件的向量化接本插件这次激活的中止信号，停用、停机时停在当前这一步，已经开始的写入写完：不告警、不把这个会话放进退避，被中止的核验不再按调用失败回保守结果接着整理，淘汰前的整理被中止时不再接着淘汰。
- @aalis/plugin-message-archive：她发的网址图片与视频补描述时，识别接本插件这次激活的中止信号，停用、停机时随之停下、不告警；图片 25 秒、视频 30 秒的时限也交给识别，到时识图与视频处理随之停下，照旧记「识图超时（N 秒）」，原来到时只停止等待，识别照常执行完毕。

### 停用、停机时先等在途的写入落定

- @aalis/plugin-memory-vector、@aalis/plugin-user-relation、@aalis/plugin-user-profile、@aalis/plugin-message-archive、@aalis/plugin-memory-summary、@aalis/plugin-session-manager、@aalis/plugin-subtask、@aalis/plugin-adapter-onebot：停用、停机时收尾段等本插件在后台发起、还在途的工作落定再撤回，等待期间新开始的也等，关闭之后不再写数据。接了本插件中止信号的模型调用在收尾开始时停在当前这一步，已经开始的写入写完。原来没人等这些工作：写入落在插件关掉之后，门面已撤回的写到一半失败，bounce 时有的还与新实例重复处理或互相盖掉。各插件等的是：memory-vector 排着与在途的向量收录（收录不随停用中止，原来在途的写到一半、排着的记「向量索引失败」，这几条从此不在向量库里）；user-relation 的提取、整理、事件查重、淘汰、孤儿清理与改名同步（收尾开始之后不再发起新的，`/relation maintain` 与提取之后的老化停在已发起的那一步）；user-profile 的旁观关系更新与事实提取；message-archive 的出站记录与补描述；memory-summary 的压缩；session-manager 的自动标题，清理刷盘之后晚到的标题不再排落盘定时器，原来 1 秒后把全表快照写进后端；subtask 已到点的到期销毁（写回报、删子会话）；adapter-onebot 在后台写的合并转发原文与过期回收。
- @aalis/plugin-media：本次激活关掉、图片描述缓存落盘一次之后，晚到的描述只进内存、不再排落盘，关掉之前发起的灌回读完时也不重新开，快照由下一次激活写；原来 30 秒的防抖到点后，在插件关掉之后照样写快照。`/clear` 途中关掉的，之后才轮到的描述清理不清，回执报失败并带上原因。

### 其余变更

- @aalis/plugin-process-local：停机时先等用 process 服务的插件关完，再整组 SIGTERM，宽限后对还有成员的组 SIGKILL；停机时在跑的 exec、代码执行与后台任务记为已中止，不再是退出码 -1。宿主不经停机退出时由看门进程收掉它启动的进程组；组空即撤登记，停机不再对可能被复用的组号发信号。
- @aalis/plugin-process-local（破坏性）：`killAll` 由 `LocalProcessService` 的公开方法改为模块导出的函数，进程组登记表也提到模块级，一个进程一份（本插件 bounce 前后的实例共用，同一进程里启动了几个 App 的也共用）：停机时连 bounce 之前的旧实例启动的进程组一起整组 SIGTERM、宽限后对还有成员的组 SIGKILL，停机等到收完。原来旧实例启动的进程组只在旧实例的登记表里，停机既不对它们发信号也不等，宿主退出之后才由看门进程收掉。
- @aalis/plugin-tools：停用之后才到的可转后台调用，以及等审批期间工具已撤回登记的调用，都回「未执行」，不执行。
- @aalis/util-chromium、@aalis/plugin-tool-browser：puppeteer 的配置（`PUPPETEER_EXECUTABLE_PATH`、`.puppeteerrc`）指定了别的可执行文件时不再下载自带的 Chrome；原来那个文件不在时每次调用都去下载自带的 Chrome，下载失败、无法启动。
- @aalis/plugin-user-relation：整理时别名核验、事件核验的模型调用失败（出错、限流、模型插件重载）的，这一对这次跳过，不再记进否决缓存；原来按否决记下，之后双方证据数不变就不再核验，本该合并的一直不合并。
- @aalis/plugin-tools：可转后台的调用等审批期间会话被删除、本插件停用或重启的，未决的审批随之撤销，回「调用已中止，未执行」；原来审批一直未决，批下来之后才回未执行。
- @aalis/plugin-tool-system：shell 与文件工具开着就登记，storage、process 晚于本插件上线也用得上；缺服务时调用报服务不可用，`/tools` 照列这两组。@aalis/plugin-office：`pdf_convert` 每次调用现查 process 服务。
- @aalis/plugin-media：`analyze_image` 中止时，下载与抽帧用的 ffprobe、ffmpeg 随之停下回错，不再退回整图识别。
- @aalis/plugin-authority、@aalis/plugin-flow-control、@aalis/plugin-checkpoint：停机时等级表、禁言表的写盘与在跑回合的提交放进收尾，storage 或 memory 的提供者与本插件经 optional 依赖成环时不再丢。
- @aalis/plugin-flow-control（破坏性）：storage 由 optional 改为 required。没装 storage 时不激活；storage 停用或重载期间随之停下，禁言、冷却与限速都不生效，重新上线后重新激活、按文件读回禁言，冷却与限速计数清零。原来 storage 下线时流控照常运行，晚上线时重读禁言表并与内存里的改动合并。
- @aalis/plugin-adapter-onebot：实现端拒绝连接时日志写明原因。握手时直接回 HTTP 状态码的（如 401），记下状态码与响应体（只留开头 4096 个字符）后断开，照常 5 秒后重连：响应体读完、读到上限还不结束或读到一半断了都立即断开，不再等 15 秒握手超时；没到上限又停住不结束的由 15 秒的连接超时断开，同样记下读到的部分。也不再多记一条自己断开引出的「连接错误」，握手一直没有回应、连接超时断开时也一样。接受握手后回一条不对应任何请求的失败回执再断开的（如 token 没填或不对），按 warn 记下返回码与原话，原来这条回执被丢掉；没有数字返回码的帧不算回执，照常当事件处理。连接地址的说明写明实现端要开正向 WebSocket（Aalis 主动去连），不支持反向。
- @aalis/plugin-adapter-onebot：协议配成 `auto` 时，探测途中连接断开（如实现端回完拒绝回执就断开）不再定成 v11、不记「版本自动检测失败」，下次连上重新探测；原来回落成 v11 之后不再探测，按 v11 收发，v12 实现端的消息全被忽略，直到重载。连接还在而两种都不认时照旧按 v11。
- @aalis/plugin-llm-deepseek：带图的 user 消息把图编成文字之后的 `image_url` 段发出去，原来图整段丢掉、只发文字。在单模型能力覆盖里给能看图的模型（如 `deepseek-flash`）写上 `vision` 后，它能做识别模型，做主模型时也能亲眼看图；原来写了 `vision` 时识别模型收不到图，回的话照样被当成图片描述存下。单模型能力覆盖的说明改用 `deepseek-flash` 作例子，并列出可用能力。
- @aalis/plugin-webui-server：市场的检索、查最新版与依赖图取 packument，以及图片代理连上游与读文件头，随客户端断开中止（前端换页、刷新、取消图片加载），不再等到各自的时限（市场 8 秒、图片代理 15 秒）；客户端断开的图片代理不记「图片代理失败」的告警，时限到了的照旧告警、回 502。
- @aalis/plugin-user-relation：整理里真合并之后留下的实体标上待重写摘要，摘要重写没写成（中止、模型调用失败或回空）时标记留着，下次整理补写；原来要重写哪些只记在这一轮的内存里，没写成的实体一直留着合并前的摘要。
- @aalis/plugin-okx-trading：批量操作部分成功（OKX 的业务码 2）时交回逐项的结果，不再报整体失败；原来模型只看到失败，可能整批重下，已经下成的那几单又下一遍。别的业务码报失败时把各项的结果（`sCode`、`sMsg`）带进报错，单笔下单失败的原因（如余额不足）原来看不到。
- 各包的设置说明改短、改成好懂的话，删下的细节写进各插件文档；界面文字、文档与日志的措辞改为技术用语（如「启动失败」「未启动」「无法停止」，界面文字里的「LLM」写「模型」），plugin-trigger-laya 的日志键 `兜底=<原因>` 改为 `后备判定=<原因>`。几条与代码不符的说明按代码更正：plugin-draw 的「画布像素上限」（原「画布 CSS 像素上限」）是输出图片的像素上限；plugin-tool-code-runner 选无隔离时只在插件启动时告警一次；plugin-okx-trading 的实盘告警不再列出插件没有的提币；plugin-adapter-onebot 的摘要输入超长时保留开头、截掉后面。

---

## 2026-11-02（core 不变，仍 0.21.0；1 个包：1 patch）

- @aalis/plugin-webui-client 0.17.1：关系图节点的圆点与名字之间那道缝也能点中。原来点在节点正中有时落进这道缝、选不中，手机上、名字用 Noto 字体时常见。
- 本仓库：远端 CI 已启用。推到 dev、main 时跑构建、全部测试、core 覆盖率、Biome 与 Knip，也能在 Actions 页面手动运行；它在推送之后才跑，合进 dev 与发布之前仍要在本地跑 `pnpm preflight`。

---

## 2026-11-01 第二节（core 不变，仍 0.21.0；20 个包：9 minor / 11 patch）

### 数据目录：放在部署目录下，「家目录」整套改叫「数据目录」

runtime 0.19.0、api-host-paths 0.3.0、api-reach 0.4.0、api-webui 0.14.0、plugin-memory-mongodb 0.14.0、plugin-storage-local 0.16.0、plugin-webui-server 0.18.0、plugin-webui-client 0.17.0、create-aalis 0.10.0；文字与注释跟着改的 api-host-logs 0.1.1、api-storage 0.10.1、plugin-authority 0.15.1、plugin-cli 0.14.2、plugin-mcp-client 0.15.1、plugin-package-manager 0.10.1、plugin-reach 0.3.1、plugin-session-server 0.3.1、plugin-skills 0.15.1、plugin-usage-stats 0.2.1、schema-config 0.16.1。

- @aalis/runtime（破坏性）：实例的配置、密钥、数据与日志所在的目录改叫数据目录。覆盖顺序改为 `--data` → `AALIS_DATA` → 部署目录（`appDir`）下的 `data/`；给了 `--profile <名>` 或 `AALIS_PROFILE` 时是部署目录下的 `data-<名>/`。`~/.aalis` 与 `~/.aalis-<名>` 不再是缺省位置。命令行参数 `--home` 改为 `--data`，环境变量 `AALIS_HOME` 改为 `AALIS_DATA`，旧写法不再认。命令开头那一段里不认识的 `--` 参数（包括 `--home`）报错退出（退出码 2），不再当成子命令。删 `StartAalisOptions.defaultHome` 与导出的 `profileOfRealHome`；`resolveHome`、`initHome`、`isHomeInitialized`、`HomeArgsError`、`ResolveHomeInput` 改名为 `resolveDataDir`、`initDataDir`、`isDataDirInitialized`、`HostArgsError`、`ResolveDataDirInput`，`HostArgs.home` 改为 `data`；`resolveDataDir` 入参去掉 `defaultHome`、加必填的 `appDir`，返回 `{ dir, profile? }`。profile 只认 `--profile` 与 `AALIS_PROFILE`，经 `--data` 或 `AALIS_DATA` 选中的数据目录没有 profile。启动提示与报错里的 home directory 改为 data directory。
- @aalis/api-host-paths（破坏性）：`HostPaths.home` 改为 `HostPaths.data`；导出缺省数据目录的目录名 `DATA_DIR_NAME`（`'data'`）；`HostPaths.profile` 只在经 `--profile` 或 `AALIS_PROFILE` 选中时有。
- @aalis/api-reach：拒读清单里的其他实例的数据目录，由用户主目录下的 `.aalis*` 改为同一部署目录下的 `data/` 与 `data-*/`（本实例的除外）。
- @aalis/plugin-memory-mongodb（破坏性）：库的归属记录改为命名空间 `aalis.data`、记录里的目录字段 `dir`。已有的库读不到新名字下的记录，有数据时按「有数据却没有归属记录」激活失败，在配置里写 `claimFrom: unowned` 认领一次。「数据库」与归属相关的说明改用「数据目录」。
- @aalis/api-webui（破坏性）：`GET /api/config` 的回包字段 `home` 改为 `dataDir`；@aalis/plugin-webui-server 照此回，@aalis/plugin-webui-client 的设置「系统」里那一块叫「数据目录」。
- @aalis/plugin-storage-local：用户根的相对路径按数据目录（`HostPaths.data`）解析。
- create-aalis：生成的项目的数据目录由 `home/` 改为 `data/`，入口只传 `appDir`，`.gitignore` 忽略 `/data/` 与 `/data-*/`，README 写另开实例的用法。已有项目里的 `home/` 不再被认出：不改名时提示数据目录没初始化、拒绝启动，不会起一个空的数据目录。
- 各插件界面与日志里的「家目录」改为「数据目录」，英文 home directory 改为 data directory。
- 本仓库：`pnpm dev` 不再带 `--home .aalis-dev`，与 `pnpm start` 一样落在仓库里的 `data/`；`.gitignore` 只忽略根上的 `/data/` 与 `/data-*/`。

---

## 2026-11-01（core 不变，仍 0.21.0；25 个包：14 minor / 11 patch；删 6 个包）

### 白纸、远端代理与作品发布移出主仓

api-host-paths 0.2.0、runtime 0.18.0、api-session-manager 0.13.0、api-reach 0.3.0、plugin-reach 0.3.0、plugin-storage-local 0.15.0、plugin-checkpoint 0.17.0、create-aalis 0.9.0。

白纸、远端代理与作品发布改做仓外的扩展插件，主仓不再含有它们，也不再认识白纸。

- 删除六个包：@aalis/plugin-paper、@aalis/api-remote-agent、@aalis/plugin-remote-agent-cursor、@aalis/api-publish、@aalis/plugin-publish-review、@aalis/plugin-works-site。代码已归档，npm 上已标弃用。`npm create aalis` 的离线回退列表不再列出其中的四个插件。
- @aalis/api-host-paths（破坏性）：`HostPaths` 删 `stage`（`drafts`、`public`、`paper`），加 `workspace`：默认工作区目录 `<家目录>/workspace`，owner 本机默认工作区的真实文件夹。读 `stage` 的代码在类型上报错。
- @aalis/runtime：家目录布局删 `stage/`、加 `workspace/`；`--init` 建出 `workspace/`（在写主配置之前），不再建 `stage/` 下的目录；中途失败重来时目录里可以已有 `workspace`。
- @aalis/api-session-manager：删 `placePaperId` 与 `paperDirName`。
- @aalis/api-reach：`ReachInput.place`、`LocalReach` 与 `ReachCredential` 删 `paper`；工作区档的可写范围是主目录、附加可写目录与本会话树建的 worktree。受保护清单里家目录的例外由白纸目录与 `stage/` 换成默认工作区：宿主控制面放行默认工作区、临时区与技能目录，拒读清单放行默认工作区、`self/`、日志与主配置。
- @aalis/plugin-reach：没有绑定目录的会话，主目录是默认工作区目录 `HostPaths.workspace`，不再按场所取白纸。
- @aalis/plugin-storage-local：删内部根 `paper` 与 `public`。`roots` 里条目的 `path` 可以留空，留空即默认工作区目录；缺省的 `workspace` 根不写 `path`，指向 `HostPaths.workspace`。
- @aalis/plugin-checkpoint：不记录的根类型删 `paper` 与 `public`。

### 家目录的 self 合成一个目录，插件有内容目录

api-storage 0.10.0、plugin-persona 0.15.0、plugin-skills 0.15.0；用到 `PluginDirStorage` 的 plugin-session-server 0.3.0、plugin-webui-server 0.17.0 一起升。

- @aalis/api-host-paths（破坏性）：`HostPaths.self` 由 `{ personas, skills, workflows }` 改为一个字符串 `<家目录>/self`。
- @aalis/runtime：`--init` 只建 `self/`，不再建 `self/personas`、`self/skills`、`self/workflows`。
- @aalis/api-storage：`BoundStorage` 加 `content`：本插件内容目录 `self:/<目录名>/` 上的视图，目录名与 `own` 同一规则，依赖名叫 `self` 的根。类型 `OwnStorage` 改名 `PluginDirStorage`，`own` 与 `content` 共用。
- @aalis/plugin-storage-local：内部根 `personas`、`skills`、`workflows` 合成一个 `self` 根（`<家目录>/self`，kind `self`）。
- @aalis/plugin-persona：删配置项 `personasDir`；人设卡固定在存储的内容目录 `self:/persona/`，即家目录的 `self/persona`（原来默认是 `self/personas`）。
- @aalis/plugin-skills：删配置项 `skillsUri`；技能固定在存储的内容目录 `self:/skills/`，即家目录的 `self/skills`。
- @aalis/api-reach：家目录的 `self/` 整个归落点：只读、修改确认与工作区档写它要问，全权照写并记审计。宿主控制面与拒读清单对 `self/` 整个放行（原来控制面只放行技能目录），工作区档的可写范围不再含技能目录。

### 工具分组没设时按会话从哪里建的给，不再写平台档

plugin-tools 0.12.0。

- @aalis/plugin-tools：`enabledToolGroups` 去掉作者默认 `[]`。哪一层都没设时，根会话（子会话取根会话的）带创建来源，即在本机的 WebUI 或终端建的会话，开全部分组；别的会话不开，包括聊天平台的群与私聊（对端是 owner 的私聊也不开）与内部会话；会话管理缺席时不开。显式写的 `[]`（任何一层）照旧是不开，配置里已经写着的值照旧生效。
- @aalis/runtime：`--init` 写的主配置只有 `name`、`logLevel` 与空的 `plugins`，不再给 `cli`、`webui` 写平台档。
- create-aalis：生成的主配置不再写 `sessionConfig` 的平台档。

### 多选里的「全部」与没设时的勾选框

api-webui 0.13.1、plugin-webui-client 0.16.1。

- @aalis/api-webui：可选项 `OptionDetail` 加 `all`：多选里代表其余全部的一项（含以后才出现的项）。
- @aalis/plugin-webui-server：工具分组的可选项里 `*` 标 `all`，说明写「包括以后新装插件的分组」。
- @aalis/plugin-webui-client：多选里有标了 `all` 的一项时，勾它只存它、取消它即全不选；选着它时各项都显示勾上，取消某一项存其余各项（以后新装插件的分组就不再自动给）；各项都勾上的固定名单不算选着它。存着它又列了别的名字的旧值，行上只写它，编辑时不列那些名字。设置项哪一层都没设时，编辑从此刻实际在用的值开始（勾选框、开关、输入框），选择框仍停在「不设」那一项上。
- @aalis/plugin-tools：工具分组没设时给的值作为字段的 `actual` 交给会话设置：会话的设置里写「此刻：全部分组」或「此刻：不开」，建子会话时写进子会话那一层。

---

## 2026-10-31（core 0.21.0 minor；117 个包：110 minor / 7 新包 schema-i18n、api-i18n、plugin-i18n、api-session-settings、plugin-session-settings、plugin-chat-approval、util-file-signature）

core 定为 0.21.0。给人看的文字改为文字对象，由出口按读者的语言渲染（新包 `@aalis/schema-i18n`、`@aalis/api-i18n`、`@aalis/plugin-i18n`）；同批还有插件配置按会话覆盖、通道层与各插件的修整。

有改动的已发布包一律按次版本发布，首次发布的 7 个包用源码里的版本。带 core peer 的包下限抬到 `>=0.21.0 <1.0.0`（新版插件的显示名与页面标题是文字对象，core 0.21 起才收），包之间的依赖下限抬到本批新版本。

### core 0.21

- 展示值放宽为 `unknown`：`PluginDefinition.displayName`、`PluginStatusEntry.displayName`，以及服务提供者的展示标签 `ServiceView.label`、`ServiceInfo.label`、`ProviderEntry.label`、`ProvideOptions.label`。core 不读、不校验，原样转交；按 `string` 读这些字段的代码在类型上报错。
- `PluginEntry` 与 `PluginStatusEntry` 加 `failure`：激活失败时抛出的原值；`error` 改为由它现算，取值不变。
- core 自己的四种失败挂 `code` 与数据属性，取值见包根类型 `CoreFailureCode`：`required-retry-exhausted`（`service`）、`provides-not-registered`（`services`）、`exclusive-conflict`（`service`）、`service-unavailable`（`service`、`provider`，即 `ServiceUnavailableError`）。message 不变。
- `follow`、`registrar` 的回调改在提供者登记、撤回或偏好切换的那次调用里同步执行，先于 `service:changed` 的监听器；`idle()` 放行时自供自用服务的补登记已在（清理返回 Promise 的 `follow` 仍等清理落定才挂新的）。core 不再订阅公开的 `service:changed`，别处发出的这条事件不再触发重算与重挂。消费方的登记在 `provide` 那次调用里就到达，提供者要先完成初始化再 `provide`。

### 多语言（新包 @aalis/schema-i18n、@aalis/api-i18n、@aalis/plugin-i18n；@aalis/schema-config、@aalis/schema-message、@aalis/util-cron、@aalis/api-agent、@aalis/api-approval、@aalis/api-authority、@aalis/api-checkpoint、@aalis/api-commands、@aalis/api-cron-engine、@aalis/api-doctor、@aalis/api-llm、@aalis/api-media、@aalis/api-memory、@aalis/api-message-archive、@aalis/api-package-manager、@aalis/api-persona、@aalis/api-publish、@aalis/api-session-history、@aalis/api-session-manager、@aalis/api-session-protocol、@aalis/api-storage、@aalis/api-tools、@aalis/api-trigger、@aalis/api-webui、@aalis/api-workflow、@aalis/runtime、@aalis/plugin-agent、@aalis/plugin-commands、@aalis/plugin-gateway、@aalis/plugin-cli、@aalis/plugin-session-manager、@aalis/plugin-session-server、@aalis/plugin-subtask、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-message-archive、@aalis/plugin-tool-session、@aalis/plugin-persona、@aalis/plugin-adapter-onebot、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-doctor、@aalis/plugin-paper、@aalis/plugin-publish-review、@aalis/plugin-works-site、@aalis/create-aalis、@aalis/create-aalis-plugin）

**新包与安装**

- @aalis/schema-i18n（新包）：给人看的文字对象与原文字典的库，含 ICU 消息格式与按语言链解析，零依赖、浏览器可用。
- @aalis/api-i18n（新包）：i18n 服务的契约（描述符 `i18n`），出口的统一渲染写法 `localizeFor`，语言包的贡献点 `i18n:pack`。
- @aalis/plugin-i18n（新包）：i18n 服务的默认提供者，按读者的语言链渲染文字对象；配置项「语言」是有序的语言列表，每项是语言标签，作者默认 `['en']`；语言列表由 create-aalis 新建项目时写定，Aalis 运行时不跟随系统语言；带「翻译」页；诊断 `i18n.languages` 与「需要处理」提示在语言列表里没有任何插件提供的语言时提示，只提示、不报错。
- `npm create aalis` 的最小档装 plugin-i18n；npm 装的已有部署升级时不会自动装上，从源码运行（扫 `packages/` 发现插件）的部署随之加载。没装时各处一律显示原文（第一方插件的原文是中文）。

**语言与读者**

- WebUI（REST、会话协议与插件前端）与终端里给人看的文字按全局层的语言，聊天平台上按会话的语言；时间一律按服务进程的时区。owner 的会话（WebUI 与终端）不单独设语言。
- 装上 plugin-i18n 而没设语言时，WebUI、终端与聊天里插件产出的文字是英文。会话标题、合并转发摘要与档案事实三处模型产出按全局层语言列表的第一项写，没设时同样是英文；档案事实落盘后会与旧的中文事实混存。

**会话协议 0.2.0**

- 会话协议的版本号只跟协议自己的变化走，写成 0.x 三段：不兼容的修改升第二位，只做加法升第三位；握手比前两段，不同即拒绝并写明两边的版本。这一版有不兼容的修改，版本由 0.20 的 1.0 改为 0.2.0：0.20 的 WebUI 页面与按 1.0 写的客户端握手被拒，替换之后开着的旧页面要刷新。不兼容的修改见各节：设置的方法与设置行（「插件配置可按会话覆盖」一节的 api-session-protocol 一条），审批的来源与结算（「权限按这一轮的触发者」「通道层：多人的一轮逐动作审批」「子任务的审批上浮」三节），`turn` 条目（「通道层：时间线」一节），删掉的 `turn/checkpoint`（「检查点默认只记受众只有 owner 的会话」一节），`turn/send` 不再中止在跑的一轮（「通道层：新消息不打断在跑的一轮」一节）与它的附件（「文件读取、WebUI 附件与 http 工具」一节）。
- tool-call：生成了却没有执行的调用带 `notExecuted`、没有 `result`，界面据此写出没有执行。
- 平台事件合成或转成的入站（好友申请、入群邀请、加群申请、戳一戳、群文件上传）是 notice：topic 是它的 `noticeType`，没有时是 `source`，`text` 是给人看的那句；WebUI 画成通知行。
- 入站带 `noticeType` 时，存档的 `kind` 记成它。

**插件前端协议 1.1**

- 插件前端的消息通道协议由 1.0 升为 1.1：`init` 带 `languages`、`timeZone`、`texts`、`packs`（全局层的语言链、服务进程的时区、这一页所属插件的字典与语言包给它补的译文）；助手 `frame.js` 提供 `t()`、`language`、`timeZone`，并按字典选中的语言设 `<html lang>`。

**WebUI 路由与入口**

- 新路由 `GET /api/i18n/languages`（可选的语言、全局层的语言链与服务进程的时区）、`GET /api/i18n/messages`（语言包给前端自带的字典补的译文）与 `GET /api/pages/:instance/:pageKey/texts`（插件前端的字典）。
- 登录页与入口页的 `<html lang>` 跟随全局层的语言。

**契约变化**

下列契约有变化。给人看的字段与返回值放宽为 `string | TextRef` 或改为文字对象的，按字符串读它们的代码在类型上报错；同条另列这些包随之新增、删除或改变的成员与行为。

- schema-config：字段、分组与数组的 `label`、`description` 与 `options` 的 `label` 放宽，新增的 `validate` 回的原因也可以是文字对象；`SchemaIssue` 加 `code`（`SchemaIssueCode`）与 `text`，`message` 仍是字符串；`configError` 的 message 与 `missingConfigError` 的 `note` 可以是文字对象，错误的 `name` 仍是 `ConfigError`；`multiselect` 字段加 `ordered`（有序多选）。
- schema-message：新增可选的 `OutgoingMessage.text`、`IncomingMessage.text` 与 `hostNotice.text`（给人看的那句），经网关派发的出站由网关按所在会话的语言把 `OutgoingMessage.text` 渲染进 `content`；`OutboundDeliveryResult.error` 与投递失败记录的 `DeliveryError` 放宽；登记元数据键 `Text`。
- api-message-archive：`ArchiveNoticeOptions` 加 `text`；新导出 `unaddressedText`（没有地址的附件记成的那句）。
- api-commands：指令、参数、选项与取值的说明和 handler 的返回放宽；`CommandService.execute` 仍回字符串（已按会话的读者渲染）。
- api-authority：`AuthorityService.authorize` 回 `string | TextRef | null`。
- api-approval：`sanitizeForCard` 只清洗、不再截断，截断由新导出的 `clipForCard` 回 `{ head, omitted, tail }`，省略了多少由显示方写；`ApprovalResponse` 的 `message` 放宽。
- api-publish：提名与撤下的 `refused`、撤下后的 `degraded`、`health()` 的 `reason` 与 `PublishSurfaceInfo.reason` 放宽，`publicPathProblem` 回 `TextRef | undefined`；plugin-publish-review 与 plugin-works-site 交出的就是文字对象。
- util-cron、api-cron-engine：`ValidateResult` 的失败分支删掉 `reason`，改为 `{ ok: false; text: string | TextRef }`。
- api-tools：`ToolGroupInfo.label` 放宽，加给人看的概述 `summary`；`BackgroundTask.reason` 放宽。
- api-agent：`TokenUsagePart.label` 与 `agent:turn:after` 的 `error` 放宽。
- api-llm：`ThinkingLevel.label` 放宽；`requestedThinking` 抛 `TextError`。
- api-memory：`memory:clear` 结果行的 `message` 放宽。
- api-session-manager：`SessionInfo`、`PlaceInfo` 与 `WorkspaceInfo` 的 `name` 可缺省，新导出 `sessionLabel`、`placeLabel`：没取名的会话、子任务与默认工作区的默认名不落盘，显示时按读者语言生成；`lastTurn.error` 放宽。
- api-doctor：`CheckResult` 的 `message` 与 `detail`、`UnmetRoot` 的 `error` 放宽，`describeUnmet` 回文字对象；新导出 `failureText`（插件失败给人看的说明）。
- api-trigger：`TriggerService.label` 放宽。api-storage：`StorageRootInfo.label` 放宽。api-media：`MediaProcessor.displayName` 放宽。api-checkpoint：`RollbackResult.errors` 各项的 `reason` 放宽。api-package-manager：安装、卸载与更新结果的 `message` 与更新结果的 `conflicts` 放宽。api-workflow：`WorkflowRun` 与 `NodeRunInfo` 的 `error` 放宽。
- api-webui：页面声明、`StatusValue`、`InfoItem`、图与表格、Markdown 正文、`ActionResult`、`Notice`、`ErrorResponse` 与 `MessageResponse` 的产出方形状放宽，线上仍是字符串，`WebuiRestResponse<K>` 是渲染后的线上形状（`Localized<…>`）；`AttentionItem` 的 `session` 与 `error` 放宽；`ThemeParseResult.errors` 是文字对象，`themeContrastIssues` 返回的 `ContrastIssue.pair` 由字符串改为文字对象；内置主题的文件不再带名字，名字按主题 id 取新导出的 `BUILTIN_THEME_NAMES`；新贡献点 `webui:options`（可选项来源）。
- api-persona：卡没写名字时 `getPersonaName` 回空串（0.20 回「<人设>，未设置名字」）；点名识别跳过空串。

**中文界面看得到的变化**

- 没取名的会话显示「会话 <日期时间>」，带年份（0.20 只写月日）；没取名的子任务显示「子任务 <时间>」。已存下的默认名照旧当名字显示。
- 拿不到群名或昵称的新房间显示「会话 <日期时间>」，不再显示会话 id。
- 终端头部的人设在会话的人设卡没取名或人设服务不在时写「-」，与状态页一致（0.20 分别写「<人设>，未设置名字」与 default）。
- 给人看的数量按读者的语言写千分位。
- runtime 加载插件之前的终端输出（启动、宿主参数与 `--init`、实例锁、重启与回滚提示、致命错误的标签）改为英文；经 WebUI 显示的配置报错按读者的语言。
- 诊断页的「类别」、作品站的告警类型、部署结果与作品类型、作品审核的步骤与结论、关系图的实体类型与事件类别，以及白纸的取消来源、出网方式、绑定代理的状态、告警的类别与成品类型里的 other 显示中文名，不再显示英文标识；作品审核「历史」里撤下一条的「裁决者与理由」由 JSON 改为句子；白纸的停开时间按读者的语言写、按服务进程的时区；配置标签「摘要最大字数」「单条事实字数上限」改为「摘要最大字符数」「单条事实字符数上限」，用户档案「每 N 条消息提取一次」的说明与 `/profile` 的说明去掉「Aalis」。
- `/model`、`/persona` 列表为空时回「（无可用模型）」「（无可用人设）」（0.20 写成「(无可用可用模型)」「(无可用可用人设)」）。
- 从市场装插件后主实例激活失败时，回执里的原因与插件页、「需要处理」同一说法：core 自己的四种失败按插件页的写法（如「服务 x 为独占登记，不能再添加提供者」，0.20 是 core 的摘要「服务 "x" 为独占登记，不能添加另一个提供者」），带文字对象的报错只写那句说明、不再接「 ← 原因」。

**脚手架**

- create-aalis 按系统语言（Node 的默认 locale）或 `--lang` 显示中文或英文，0.20 一律是中文。交互模式第一问选安装界面的语言；这批插件里有 plugin-i18n 时最后一问排 Aalis 的语言列表（默认顺序：识别到的系统语言有插件提供时排第一，其后是安装界面的语言与其余；中文系统是 `zh-CN`、`en`，别的是 `en`、`zh-CN`），写进 `plugins["@aalis/plugin-i18n"].language`，bare 档没有这一问、也不写。`--lang <列表>`（逗号分隔）直接给出这份列表，给了就不问这两步。
- create-aalis：没给 `--lang`、系统语言又没有插件提供时，交互模式按关键词在源上找语言包，问要不要一起装（默认不装），装了的语言排在列表第一位；最终没有插件提供时提示列表里不写它。非交互时不找，只提示。
- create-aalis：生成的入口报错是英文（`Aalis failed to start:`），生成的 README、配置注释、package.json 描述与入口注释跟安装界面的语言；依赖 @aalis/schema-i18n。
- create-aalis-plugin 按系统语言或 `--lang zh-CN|en` 显示，多一问原文语言（缺省按系统语言；给了 `--lang` 时以它为原文语言、不问），显示名一问去掉「中文标签」。
- create-aalis-plugin 生成的插件多出原文字典 `src/texts.ts`、另一种语言的 `src/locales/<语言>.ts`、`test/texts.test.js` 与 test 脚本（`npm run build && node --test`），依赖 @aalis/schema-i18n；显示名、页面标题与组件、设置项、指令的说明与回复、动作的文字写成 `t()`，工具说明与结果仍是字符串；tsconfig 改 NodeNext（不带扩展名的相对导入编不过）；core peer 下限是 `>=0.21.0`；README、注释与示例跟原文语言；插件前端模板的文字经 `frame.t` 显示，入口页不写死 `lang`。

**指令的回复**

- WebUI 时间线把指令的回复画成卡片；会话协议的 notice 多一种 topic `command-reply`（api-session-protocol 新导出 `COMMAND_REPLY_TOPIC`）。
- 房间与终端会话里指令的回复与宿主提示，送达后记进会话历史（事件标记：WebUI 里看得到，不交给模型）；读会话历史的两个工具（`session_get_history`、`onebot_get_session_history`）滤掉它们，凑不满时结果带略去的条数（api-session-history 新增的可选字段 `omittedNonConversation`）。

### 第一方插件给人看的文字进字典（@aalis/plugin-package-manager、@aalis/plugin-storage-local、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-llm-openai、@aalis/plugin-memory-summary、@aalis/plugin-skills、@aalis/plugin-cron-engine、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-adapter-onebot、@aalis/plugin-user-relation）

- plugin-package-manager 导出的纯函数改交文字对象：`validatePackageSpec` 返回 `TextRef | undefined`，`buildUpdateSpecs` 的 `error` 是 `TextRef`，`describeNpmFailure` 返回 `TextRef`，`findUnmetPeers` 返回 `TextRef[]`。
- plugin-storage-local 的存储操作抛出 `TextError`：message 不变，`name` 由 `Error` 变为 `TextError`，`String(err)` 的前缀随之变为 `TextError:`。
- plugin-llm-deepseek、plugin-llm-ollama、plugin-llm-openai 的对话请求（`chat`、`chatStream`）抛出的报错与 plugin-llm-ollama、plugin-llm-openai 刷新模型列表（`refresh`）的报错改为 `TextError`：message 不变，`name` 由 `Error` 变为 `TextError`，`String(err)` 的前缀随之变为 `TextError:`。
- plugin-memory-summary 的压缩服务 `compress` 因本插件判定的原因没压成时以 `TextError` 拒绝（同上），记忆后端的报错原样交出。
- plugin-skills 的 `SkillsService.deleteSkill` 删不掉技能目录时以 `TextError` 拒绝（同上）。
- plugin-cron-engine 的 `subscribe` 因表达式或时区不合法拒收时抛出 `TextError`（同上）。
- plugin-scheduler 的 `SchedulerService.getJobs()` 返回的 `lastResult` 放宽为 `string | TextRef`；`addJob`、`setJob` 因 cron 不合法拒收时抛出 `TextError`（同上）；`setJob` 因任务名来自配置文件拒收时抛出 `TextError`，message 由「任务 "<名>" 来自配置文件，无法通过 setJob 覆盖」改为「任务 "<名>" 来自配置文件，要改去配置文件里改」（`addJob` 这时也拒收，见「其余插件的单点清理」一节）。
- plugin-workflow 的 `runWorkflow` 因工作流不存在或已停用拒绝、`defineWorkflow` 因节点字段或依赖不合法拒绝、`removeWorkflow` 因定义文件删不掉拒绝时以 `TextError` 拒绝（同上）。
- plugin-adapter-onebot 投递没成时，投递结果（`OutgoingMessage.delivery`）的 `error` 与投递失败记录的 `DeliveryError` 由字符串改为文字对象：各条原因不再带 String 化的错误名前缀（`Error:`、`TypeError:` 等）。平台服务的 `sendMessage`、`callAction` 与扩展方法 `uploadFile` 因 WebSocket 未连接拒绝，`sendMessage`、`uploadFile` 因会话 id 认不出或连接不可用、`uploadFile` 因 v12 连接或会话类型不支持文件附件拒绝时以 `TextError` 拒绝（同上）。
- plugin-user-relation 导出的 `RelationService` 的 `getLastConsolidateInfo()` 改为返回 `LastConsolidate | undefined`：本次运行以来没整理过时是 `undefined`；有记录时是完成时刻 `at`（原 `lastRunAt`）、触发来源 `trigger` 与各项计数 `counts`（新导出类型 `ConsolidateCounts`），原来的中文摘要 `summary` 删除。

### 记忆压缩：摘要预算、保留原文与成段丢弃（@aalis/api-memory、@aalis/api-agent、@aalis/api-llm、@aalis/plugin-memory-summary、@aalis/plugin-agent、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-session-server）

- **摘要预算**（plugin-memory-summary）：摘要长度按这个会话的自动压缩线算。预算是压缩线（按最近一次用量算）乘 `summaryBudgetRatio`（默认 0.1），不论怎么触发，但不超过这次要压的内容（上一份摘要加这次新压的对话）；不少于 1000 token、不超过压缩线的四分之一；最终不超过摘要模型物理上限（输出上限与窗口的四分之一取小）的三分之二，输出上限 8192 的模型最多约 5461 token；还没有用量时按要压的内容，同样不少于 1000 token、不超过物理上限的三分之二。插件详情里的「摘要 Token 上限（占窗口比例）」换成「摘要预算（占自动压缩线的比例）」。见 [plugin-memory-summary](docs/plugins/plugin-memory-summary.md) 的「摘要预算」。
- **保留原文**（plugin-memory-summary）：压缩时摘要模型从压掉的那一段里挑出值得原样保留的消息（工具调用连同它的全部结果是一个整体），它们不归档、原样留在活跃历史里，下一轮起紧接在摘要之后发给模型；摘要照常概括它们。摘要与保留的原文合计约为预算，保留的原文不超过这次新压的对话乘 `summaryBudgetRatio`（不算上一份摘要，也不套 1000 的下限）；设了条数线时，挑中的原文只留到压完的活跃条数（保留的原文与切分点之后的对话消息，分隔标记等事件标记不算）不超过条数线的一半（向下取整）为止，超出的从最早的保留单位起去掉。WebUI 时间线上它们照常显示在「对话已压缩」分隔线之前，界面不另标。
- **条数线超出时成段丢弃**（plugin-agent）：活跃历史超过会话设置「历史条数上限」`historyLimit` 时，发给模型的历史一次丢掉最早的一半（⌈条数线 ÷ 2⌉ 条），之后照常累积到条数线再丢一段，发出的条数在半条线到整条线之间；条数只数对话消息，回合记录、压缩分隔线这类事件标记不发给模型，也不占条数。丢掉的那一段在压成之前模型看不到，会话历史本身不动，压缩时照样进摘要。按条数触发的压缩进行中、没压成的几轮，以及不装摘要插件、只把条数线当发送上限的部署，都按这条规则。记忆后端没实现 api-memory 新增的可选成员 `countHistory`（活跃对话消息的条数）时，每轮读全部活跃历史再切出发给模型的那一段。会话用量条目的「已用」随之跳一下：丢一段时降，压成时再降。见 [plugin-agent](docs/plugins/plugin-agent.md) 的「会话设置项」。
- **在输出上限处停下算没压成**（plugin-memory-summary）：模型插件报的结束原因 `finishReason` 是 `length` 时，这次压缩没压成，报错「摘要模型在输出上限处停下，输出不完整」，被截断的摘要不存下；后台压缩照常计入退避。服务商不报结束原因时查不出。
- **破坏性**：
  - api-memory：`MemoryService.archiveOldest(sessionId, count)` 删除，改为必填的 `archiveSpan(sessionId, { count, keep })`（归档最早的 count 条活跃消息，keep 列出的位置不归档；按位置数，事件标记也占位置），`getFullHistory` 按时间交错返回留下的与归档的消息。
  - api-memory：带条数的读法（`getHistory`、`getFullHistory` 的 `limit`，`getRecentMessagesAcrossSessions` 的 `query.limit`，`updateMessageContent` 的 `recentLimit`）条数为 0 时返回空（`updateMessageContent` 一条都不改），为 `Infinity` 时返回全部（跨会话查询照样收窄到后端配置的上限）。plugin-user-relation 的 `readWindowSize`、`allNewMaxMessages` 配成 0 时，关系提取读不到消息。
  - api-agent：`TokenUsageEvent.historyMessages` 改为这一轮开头会话的活跃历史里对话消息的条数（事件标记不算，与 api-memory 的 `countHistory` 同一口径；含条数线之外、没发给模型的部分），加本回合到这次调用为止追加的工具调用与结果；`token:request` 的快照里是活跃历史里对话消息的条数。类型不变。
  - plugin-memory-summary：插件配置 `summaryTokenRatio` 删除，换成 `summaryBudgetRatio`（见上文「摘要预算」）。配置里留着 `summaryTokenRatio` 时，runtime 在启动与热重载时按 schema 裁掉并写回配置文件，记一条 warn。

### 注入的文字不再执行指令（@aalis/schema-message、@aalis/plugin-commands、@aalis/plugin-scheduler）

- 只有人亲手写的文字才执行指令：带 `source` 的入站注入里的指令不再执行，正文当普通消息交给她。编排里用发消息节点（或 agent 节点）发的指令不再生效；子任务的任务正文与 `send_to_subtask` 的追问、宿主通知、空闲触发里的指令同样不执行。此前注入的文字照常解析指令，不需要确认的指令（如 `/shutdown`、`/status`）按注入带的 `actor` 执行。
- `IncomingMessage` 加 `ownerApproved`（注入方声明文字建立时经 owner 过目过原文），plugin-commands 只解析不带 `source` 的真人入站与带这个声明的注入；`source` 写成 `scheduler` 而不声明的注入不再执行指令。plugin-scheduler 触发的消息带声明，定时任务里的指令照旧执行。第三方插件注入的文字不算人写的，其中的指令不执行；`ownerApproved` 是注入方的声明，plugin-commands 不另核。

### /clear 的门槛改为等级 1（@aalis/plugin-commands）

- `/clear` 声明 `risk: 'sensitive'`，需要等级 1，群聊私聊一样；确认照旧（`confirm: 'session'`）。此前不声明 risk，私聊里 0 级也能清自己的会话，群聊等共享会话在指令里另判、要求等级 2 或 owner。这道另判与它的拒绝语「清空共享会话需要等级 …」删除：等级不够时回通用的等级拒绝，不再先问确认；1 级在群里能清群的共享会话。权限页 `command:clear` 显示的门槛就是生效的门槛。

### 出站文字默认按纯文字发（@aalis/schema-message、@aalis/plugin-adapter-onebot）

- `OutgoingMessage` 加 `markup`：正文含平台标记、要解析。不设的正文 onebot 不再把 `<at>`、`<image|record|video url>`、`<reply>` 解析成消息段、不再去掉 `<face>`，也不再分条（`source: 'agent'` 的也一样），整条一个文字段原样发出，第三方插件出站文字里的这些标记因此按文字显示；设了 `markup: true` 的出站照旧解析（图片、语音、视频另可走 `attachments`）。plugin-agent 的回复设 `markup`，照旧解析并按 `splitMessage` 分条。
- onebot 适配器的 `sendMessage`（`sendPlatformMessage` 直发）只发纯文字：不解析标记、不分条，不再看 `skipSplit`；它的扩展选项 `replyTo` 删除，引用回复只经 `OutgoingMessage.replyTo`。
- 带 `markup` 的正文里媒体标记的网址（以 `http:`、`https:` 开头，不分大小写）由适配器经 `safeFetch` 下载、核对文件头后内联，不再交给实现端去拉：私网地址、解析不了、下载失败、超过 10 MiB 与不是能内联的媒体的标记不发，投递结果报失败。一条回复最多发 10 个媒体，正文里网址的标记与 plugin-image-sender 把存储地址的标记转成的附件合计，多出的不读、不下载，投递结果报多出的个数；网址同时最多下载 4 个，各条按顺序发，前面的文字不等后面的下载。
- 超过 10 MiB 的网址附件（`send_attachment` 等插件发的）拒发，投递结果报超过内联上限；出站附件同时最多读 4 个。此前回退成原网址交给实现端自己去拉，绕过下载时的私网判定。
- 带 `markup` 的正文里地址不是网址的媒体标记（`file://`、本机路径、存储地址、data URI、正文里写的 `base64://`）一律去掉，不再交给实现端，投递结果报失败，owner 自己的会话也一样：此前实现端与 Aalis 同机时，她回复里本机文件的标记发得出去。存储里的媒体改由 plugin-image-sender 转成附件发出（见下一节），没装它时发不出（create-aalis 的 minimal 与 standard 档不装它）。schema-message 对 `markup` 的约定：有标记语法的适配器同样去掉这些标记、报投递失败，不自己读取；留在正文里的存储地址是没转成附件的（不在受众范围、读不出、不是对应媒体，或没装 plugin-image-sender）。

### 发媒体、看图的取用（@aalis/schema-message、@aalis/api-storage、@aalis/api-media、@aalis/plugin-image-sender、@aalis/plugin-media、@aalis/plugin-message-archive、@aalis/plugin-file-reader、@aalis/plugin-adapter-onebot、@aalis/plugin-office、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp）

- `send_attachment` 的 `storage_uri` 与 `analyze_image` 的存储地址先判后读，能取哪些见「取别的会话的媒体按同一规则，本机文件按主体」一节。
- `storage_uri` 只收存储地址：只写文件名或带 `./` 前缀的不再补成存储地址，按「要写存储地址」拒绝（相对路径 `data/images/…` 同样拒绝，见「附件归写入方，引用写成存储地址」一节）。
- `history_ref` 写网址的照旧当网址用，其余只在调用所在会话历史的结构化引用（入站附件清单与发出附件的 `SentRef`）里按全等找：只写文件名或哈希的引用找不到，存在但不在本会话历史里的文件不能发，owner 自己的会话也一样。找到的存储地址与 `storage_uri` 过同一份判据。
- `analyze_image` 按文件头核对是不是图片，扩展名是图片、内容不是的拒绝。
- `update_image_description` 去掉 `session_id` 参数，只改调用所在会话；传了按未知参数拒绝。
- 带 `markup` 的正文（她的回复）里存储地址的 `<image|video|record url="…"/>` 标记改按附件发：只转过得了判据的媒体（判据与按哪一轮判见「通道层：回合开始的钩子与按回合认消息」一节）；转之前按文件头核对。只摘掉转成了附件的标记：没转成的（过不了判据的、读不出的、不是对应媒体的）与别的写法（网址、`file://`、本机路径、data URI 等）一样留在正文里，由适配器按上一节的规则下载内联或去掉，去掉的投递报失败；WebUI 与终端不解析标记，按原文显示。
- 消息存档的附件清单（元数据的 `Attachments`）只按附件的 `data` 与附件上的 `ref` 记，不再从附件描述里解析引用：此前群友把 QQ 文件名写成「x | ref:<存储地址>] 」、实现端的文件段没给网址时，这个地址被记成系统记下的引用，媒体判据据此放行。已存下的附件清单不改。入站附件的 `ref`（schema-message 的 `MessageAttachment.ref`）是预处理器写的落盘地址：plugin-file-reader 把 `data` 换成文件引用之前的存储地址或网址、plugin-media 落盘的上传图片；适配器不填，第三方预处理器把附件落盘或换掉 `data` 时同样写在这里。plugin-file-reader 的文件名净化另把 `|`、`]` 换成全角（`丨`、`］`），描述里拼不出附件引用。
- 网址的协议名不分大小写：api-storage 新导出 `isWebUrl`（`http://`、`https://`，协议名不分大小写），判网址的各处改用它。api-media 的 `mediaRef` 认 `HTTPS://…` 这样的网址；`send_attachment` 的 `url` 与 `history_ref`、`preview_image`、`analyze_image` 收它，onebot 适配器把这样的附件当网址下载，plugin-office 的插图与两家 ASR 按网址下载。此前分别回「url 必须是 http/https 开头」「未在本会话历史中找到引用」或说成本机路径，onebot 当本机路径包成 `file://` 交给实现端，office 的插图当相对路径在工作目录下找，ASR 报「不支持的附件来源」。

### 子会话的出站不交给平台（@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/plugin-session-server、@aalis/plugin-scheduler）

- 子会话的 id 与根会话一样由会话管理生成（`session-<8位>`），不再是 `<父会话 id>::<随机串>`，按 id 前缀认不出父子，父子关系只记在会话记录的 `parentId`、`children` 上（`rootSessionOf` 取根会话）。平台适配器按会话 id 认领出站：此前在群里建的子任务，她在子任务里的回复由 onebot 按 id 里的账号认领，往「群号::随机串」这个目标发。现在房间的子会话没有适配器认领，她的话只进子会话的历史，父会话照旧靠子任务的结果与提醒拿到结果。api-session-manager 的约定：`createSession` 自生成的 id（子会话一样）不带父会话的 id；拼进了的，子会话会被平台适配器按 id 认领，她在子任务里的话发进群里。
- 会话服务的时间线上，房间的子会话里她说的话不再标「没有发出」（工具调用之前说的、没有适配器接手的回复）。
- 会话管理的房间收录按会话记录跳过子会话，不再看 id 里有没有 `::`：适配器的窗口 id 里带 `::` 的照常收录。
- 从会话 id 推窗口的平台功能在子会话里认不出窗口：plugin-tool-onebot 的工具不带目标参数（`group_id`、`user_id`）时报错要求给出（此前把 id 里的「群号::随机串」当目标，动作发不成）；多个账号时要写 `self_id`（见「onebot 动作与工具结局」一节）。plugin-adapter-onebot 不给子会话注群聊提示与事件提示。
- plugin-scheduler 的 `scheduler_create_job` 在子会话里不带 `sessionId` 时报错要求写明目标会话，报错里给出根会话的 id 作候选，不再默认发往调用所在的子会话：子会话没有窗口，删掉后发往它的任务会静默丢失。

### 子任务的查询与等待只认直接子任务（@aalis/plugin-subtask）

- `check_subtask`、`wait_subtasks` 只认调用所在会话的直接子任务，与 `send_to_subtask`、`delete_subtask` 同一判据：给的是别的会话的子任务或根会话时，这一项与不存在的一样回「子任务不存在」，不交出它的状态、任务与结果，`wait_subtasks` 也不等它。此前任何会话都能按 id 查、等任意会话的状态与结果。
- `send_to_subtask`、`delete_subtask` 对别的会话的子任务与根会话同样回「子任务不存在」，不再回带着调用所在会话与对方父会话 id 的拒绝原因；`delete_subtask` 的结果去掉 `notFound` 与 `denied`。

### 浏览器页面与登录态按会话归属（@aalis/plugin-tool-browser）

- 页面与登录态都归打开它的根会话，子会话归它的根会话。每个根会话用自己的浏览器上下文，cookie、localStorage 与缓存不跨会话：在一个会话里登录的站点，别的会话打开不再带这个登录态。此前全部页面开在同一个浏览器上下文里，登录态进程级共享。
- `browser_get_text`、`browser_click`、`browser_type`、`browser_screenshot`、`browser_get_links`、`browser_close_page` 只取得到同一根会话里打开的页面，别的会话打开的回「页面不存在」，与不存在的页面一样；`browser_navigate` 带别的会话的 `pageId` 时开一个新页面，不再复用。此前页面表进程级共享、取页不看会话，拿到 `pageId` 就能读、操作、截图、关闭别的会话打开的页面。
- 没有会话的调用共用一个上下文，只取得到同样没有会话打开的页面；编排、mcp-server 等不在会话表里的会话按各自的会话 id 算。会话删除时关掉它的上下文，连同页面与登录态。
- `pageId` 改为随机串，不再按打开的先后编号（编号的空档会透露别的会话开过几页）。

### 免确认只对参与者都是 owner 的回合（plugin-authority、plugin-workflow、api-workflow）

- `confirmOverrides` 的 `'off'`、`restrictedPolicy` 白名单与执行守卫的 `skipConfirm` 只对参与者（守卫上下文的 `participants`）都是 owner 的回合生效。别人发起的照旧确认：`'off'` 回落到插件的声明，工具要 owner 批准、不能产生审批的直接拒绝，指令当面问发出者本人。不再免确认的有：群成员（含开了相应工具组的群里的 2 级成员）、别人的私聊里对方发起的、群友亲手输入的指令、创建者不是 owner 的定时任务里的指令（需要确认的直接拒绝）、MCP 客户端、没有授权主体的回合（群里的频率触发、空闲触发、owner 会话里的主动发言、白纸任务完成通知），以及定义者不是 owner 或没有定义者的编排。owner 本人、owner 派的子任务、owner 建的定时任务、定义者与调用者都是 owner 的编排照旧免。
- 编排按定义者与调用者里不是 owner 的一方执行：调用者是 owner 时按定义者（没有即匿名），否则按调用者。`workflow_run` 的调用者是调用它的人，工作流页「立即运行」是登录的 owner，cron、interval、once、event 触发与 `trigger:fired` 以定义者作调用者，不再匿名。owner 经 `workflow_run` 调起别人定义或覆盖过的编排，按那个人的等级执行。权限服务不在时判不出 owner，调用者与定义者不是同一身份的按匿名。
- 定义者由 plugin-workflow 自己的入口记下（`workflow_define` 取调用者的授权身份，工作流页「新建或覆盖」取登录的 owner），覆盖即换成覆盖者；它连同定义文件文本的哈希记在运行历史文件（`runsFile`）的 `definers` 里，不写进定义文件。经编排服务的 `defineWorkflow` 定义或覆盖的（别的插件调用的）、手写进 `defsDir` 的定义（含已有的全部定义）、文件在磁盘上被改过的、运行历史文件读不出时，没有定义者，按匿名执行，owner 经 `workflow_run` 调起也一样。
- api-workflow 的约定：`defineWorkflow` 定义或覆盖的编排没有定义者；定义者只由实现认证过调用者的入口记下（不写进定义文件、不从定义文件读），运行身份按上面的规则定。

### 编排的事件触发不订阅带会话内容的事件（@aalis/plugin-workflow）

- `event` 触发器不接受负载带会话内容（会话 id、平台、正文等）的事件。在 0.20 已拒的 `inbound:message`、`outbound:message` 之外，新增：`inbound:message:archived`、`assistant:message:archived`、`outbound:delivered`、`outbound:stream`、`tool:execute`、`tool:output`、`background:changed`、`approval:created`、`approval:settled`、`media:processed`、`todo:updated`、`session:created`、`session:updated`、`session:completed`、`token:usage`、`token:request`、`agent:queue`、`llm:usage`、`gateway:phase:done`、`memory:messages-deleted`、`memory:messages-rewritten`、`history:changed`、`session:compressing`、`session:deleted`、`trigger:fired`、`workflow:run:start`、`workflow:run:done`、`workflow:run:error`、`workflow:node:done`；0.20 表里的 `inbound:command` 是网关的入站相位名、不是事件，不再列。编排按定义者的身份运行，事件参数会插值进 `tool` 节点的参数、`agent` 节点的指令与 `send-message` 的正文；单是会话 id 也让订阅者看出别人的私聊在活动。
- 订阅这些事件的编排在定义时报错、不保存：`workflow_define` 回 `error`，工作流页「新建或覆盖」报错，编排服务的 `defineWorkflow` 以 `TextError` 拒绝。`inbound:message`、`outbound:message` 此前照常保存、只在注册触发器时记警告。已在定义目录里的照常载入，触发器不注册，文件不改，启用着的记警告（写明改掉触发器重新保存或删掉）；停用的定义不校验触发器，工作流页能停用它，「启用」照样报错。

### 编排与定时任务的定义校验（@aalis/util-cron、@aalis/plugin-scheduler、@aalis/plugin-workflow）

- util-cron 新导出 `MAX_INTERVAL_SECONDS`（2147483，约 24.8 天）与 `validateIntervalSeconds`；`validateCronExpr` 拒收间隔超过上限的 `@every`。此前超过约 24.8 天的 `@every` 交给 setInterval，溢出成每毫秒触发。
- plugin-scheduler（破坏性）：固定间隔（含 cron 写的 `@every`）不小于 5 秒、不超过 2147483 秒，计划任务页、`scheduler_create_job` 与服务的 `addJob`、`setJob` 一条规则，当场拒收；配置文件与持久化文件里不合的任务不排，「需要处理」出一条没有排上的提示。此前只有计划任务页判 5 秒的下限，工具与服务收任意小的正间隔（0.001 每毫秒触发一次）；「每 30 天」这类超过上限的任务每毫秒触发一次，在目标会话里不断排轮。
- plugin-workflow（破坏性）：新定义的 id 只收各种文字的字母（含组合符号）、数字、下划线与连字符，不收看不见的韩文填充字母；要写的 `<id>.yaml` 里存着另一个 id 的定义时拒收（不分大小写或字形的文件系统上，`daily` 与 `Daily` 落到同一个文件）。定义目录里已有的只拒空 id 与带 `/`、`\`、NUL 的，别的照常载入、能改能删。
- plugin-workflow：定义目录里的编排按文件载入，改写（覆盖、启用、停用）与删除对的都是它载入时的文件，只有新定义按 `<id>.yaml` 起名；删除只动已载入的定义的文件，只在内存里的不碰存储。此前删除与保存拿 id 拼 `<id>.yaml`：`workflow_remove` 借 `../` 能删掉工作区里任意 `.yaml`，文件名与 id 不同或扩展名是 `.yml` 的定义删了回已删除、文件还在、重启复活，还会删掉或覆盖恰好叫 `<id>.yaml` 的另一条定义的文件。
- plugin-workflow：启用的定义在定义时校验 `cron`、`interval`、`once` 触发器：cron 不认、interval 不是大于 0 且不超过 2147483 秒的数、once 的 `runAt` 解析不了的报错、不保存；停用的定义不校验触发器，启用时再校验。此前照样保存、回执报成功，之后永远不触发；间隔超过约 24.8 天的 interval 触发器每毫秒起一次运行。
- plugin-workflow（破坏性）：wait 节点的 `seconds` 与 agent 节点的 `timeoutSeconds` 不超过 2147483 秒（约 24.8 天），超过的定义时报错，定义目录里的不载入。此前超过的交给定时器溢出成约 1 毫秒：等待立刻结束，agent 节点立刻超时。

### 封禁先于等级判定（@aalis/plugin-authority）

- 判定顺序改为：硬禁、owner、封禁（等级小于 0）、等级够、所属权限组覆盖。等级小于 0 的人一律拒绝：此前把某个操作的门槛（`authorityOverrides`）设成负数，等级不低于这个数的封禁用户仍能用它，现在不能。

### 模型请求的超时按停顿计（@aalis/api-llm、@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama）

- 三家的 `timeout`（秒，默认 120，0 为不限）改为多久收不到新的生成内容算超时：从发出请求起计时，流式请求每收到一段正文、思考或工具调用的名字与参数就重新计时，一直在输出的请求总时长超过 `timeout` 也照常读完；保活注释、空行与没有生成内容的帧不算，停住时只发这些的连接照样超时；调用方处理已交出的一段的时间不算。不流式的请求（含 llm-ollama 带音频的请求）照旧要在 `timeout` 秒内收到整份回复。此前 `timeout` 是整个请求的总时限，流式时连读流一起算。
- `timeout` 为 0 或大于 300 秒时按设置生效。此前生成请求受 Node 自带 fetch 的默认时限约束，等响应头或读流停顿满 300 秒就断开，报成「连不上服务」或 `terminated`。
- 三家的对话请求经插件自己的连接池发出，不走全局 dispatcher：经 `NODE_USE_ENV_PROXY` 或 `setGlobalDispatcher` 配的代理对对话请求不起作用（列模型与能力探测照旧）。插件停用或重载时关闭连接池，之后还拿着旧句柄发的请求报「<提供者> 插件已停用或重载，这次请求没有发出」。
- 超时的错误信息改为「<提供者> 请求超时：<timeout> 秒内没有收到新的生成内容，可在配置里调大 timeout」；配置项的标签改为「停顿超时（秒）」。
- api-llm 加 `idleTimeout(ms, signal?)` 与 `IDLE_TIMEOUT_MAX_MS`：给服务商用的按停顿计时，返回交给请求的 `signal`、收到新的生成内容时调用的 `touch`，与交出一段前后调用的 `pause`、`resume`；`ms` 不是数时抛 `RangeError`。见 [api-llm](docs/api/api-llm.md) 的「生成请求的超时」。

### 插件配置可按会话覆盖，会话设置拆成新插件（新包 @aalis/api-session-settings、@aalis/plugin-session-settings；@aalis/schema-config、@aalis/api-host-config、@aalis/runtime、@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/api-agent、@aalis/plugin-agent、@aalis/api-persona、@aalis/plugin-persona、@aalis/api-tools、@aalis/plugin-tools、@aalis/plugin-skills、@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-tool-session、@aalis/plugin-user-relation、@aalis/plugin-subtask、@aalis/plugin-paper、@aalis/plugin-i18n、@aalis/api-authority、@aalis/plugin-authority、@aalis/plugin-commands、@aalis/api-gateway、@aalis/plugin-gateway、@aalis/api-trigger、@aalis/plugin-trigger-policy、@aalis/plugin-trigger-laya、@aalis/plugin-flow-control、@aalis/api-llm、@aalis/api-embedding、@aalis/plugin-embedding-openai、@aalis/plugin-embedding-ollama、@aalis/api-reach、@aalis/plugin-reach、@aalis/plugin-cli、@aalis/plugin-media、@aalis/api-platform、@aalis/plugin-adapter-onebot、@aalis/plugin-user-profile、@aalis/plugin-websearch-serper、@aalis/plugin-doctor、@aalis/create-aalis、@aalis/create-aalis-plugin）

会话设置并进插件配置：插件配置字段写了 `session` 的可按会话覆盖，层为 全局（插件配置）› 平台档 › 平台类型档 › 场所 › 本会话。存放、修改与 `/session` 系列指令在新插件 @aalis/plugin-session-settings 里，契约见 [api-session-settings](docs/api/api-session-settings.md)。

**会话设置插件**

- 会话设置拆成新插件 @aalis/plugin-session-settings：`npm create aalis` 的最小档装它，npm 装的已有部署升级时不会自动装上，从源码运行（扫 `packages/` 发现插件）的部署随之加载。不装、没启用或会话管理没起来时，`/session` 系列指令、设置的「会话默认」、会话面板的「设置」标签、输入框旁的快捷切换与房间页的「场所设置」都没有，建不了子任务与经会话协议建的子会话；插件详情里这些字段照常能改，各插件只用插件配置里的值（平台档、平台类型档、场所与会话层这段时间不生效）。
- 层：全局（插件配置）› 平台档 › 平台类型档 › 场所 › 本会话，后面的压过前面的。原来的「全局默认」改称「全局（插件配置）」，改它就是改对应插件的配置，插件详情同步显示；「父会话」一层没有了。
- 配置文件：`sessionConfig.defaults` 没有了，全局层就是各插件的配置段；平台档与平台类型档多一级插件实例 id（`sessionConfig.platforms.<平台>.<实例 id>.<字段>`）；原来的 `sessionConfig.types.<平台>.<类型>` 改名 `platformTypes`，`types` 段不再认：读到告警一次、不生效，按层写时原样留着。写了不认识的实例 id、或实例值不是对象时日志告警一次；只剩键名的空段不告警。写平台档、平台类型档时只改这一项，配置文件里读不懂的部分原样留着；要写的路径上已有的值不是对象时拒收，回执点名那一段。
- 存储：场所与会话的覆盖值从会话管理记录的 `config` 字段挪到同一条记录的 `metadata['session-settings']` 里，按插件实例分开。
- 配置文件里各插件的配置段多出可按会话覆盖、带作者默认的字段（与其它配置项一样写进去），如人设 `default`、额外提示 `''`、工具分组 `[]`、启用的技能 `['*']`、历史条数上限 `0`、客户端渲染 JSON `card`（按角色卡）。
- 写进配置文件失败（配置文件被外部改过、拒写等）时，会话设置改的全局层、平台档、平台类型档与偏好已经生效，回执写与插件详情保存相同的那一句，拒写与其余写入失败两句不同。原来会撤回这次修改并报错。
- 新群的第一条消息：网关先等会话管理收录完再跑入站相位，第一条消息就按已建档的房间取平台类型档与场所；原来回合可能先于收录开始，那时会套用默认工作区的场所值。新房间的第一条消息因此多等一次认领查询，已收录的房间不等。会话管理收录不了的会话只取全局层与平台档，按 id 兜底建出的空记录另取它自己的本会话层，都不再套用默认工作区的值。
- 刷新：插件详情保存、手改配置文件、会话设置写全局层或偏好，都会让已打开的会话设置、插件详情与界面语言自动重取。原来手改配置文件里的 `sessionConfig` 后会话设置不刷新，手改停用插件的配置段后插件详情不刷新。

**指令**

- `/session`、`/session.set`、`/session.reset` 从 plugin-agent 挪到会话设置插件，这个插件没装时三条都没有，`/help` 里的归属也变了。`-m`、`-p`、`-t` 删掉，旧写法报错。
- `/session.set [--at <层>] <项> <值>` 能改本会话全部适用的项，也能写场所、平台类型档、平台档与全局（`--at place`、`platformType`、`platform`、`global`）。几个插件同名的项写成 `<实例 id>/<键>`。项写错（不存在或不适用）时回执列出你在这一层能改的项，几个插件都有这一项时列出各自的 `<实例 id>/<键>`。WebUI 与终端的会话里 `--at platformType` 回「这个会话没有聊天窗口，不属于任何平台类型档」。模型的值是 `/model` 列出的条目 id。
- 门槛取「项的门槛」与「写在哪一层的门槛」两者中较高的，所有会话一律判，私聊也不例外；没装权限插件时聊天里改不了设置。项的门槛默认来自字段声明（第一方里 1 级就能改的是模型、深度思考、人设、语言与子任务模型，其余只有 owner），owner 能在权限页「操作门槛」里和指令、工具一样按项调；写群或私聊的场所要 2 级，写工作区场所、平台类型档、平台档与全局只有 owner，层的门槛不能调。原来 `-m`、`-p`、`-t` 只改三项、1 级即可、不分层。
- `/session` 只列你能改的项，每项写生效值与来源，模型没设时写此刻实际在用的模型；原来深度思考那一行之后另写的「当前模型的档位：…」一句没有了。回执不再写「重启不丢」。设了不存在的模型、思考档或人设（全局层的模型除外）不再当场拒绝，下一轮由对应插件处理。校验函数自己出错时回执写「校验时出错」，不转述错误原文。
- `/session.reset` 不带项只用于本会话与场所，清掉这一层你能改的全部项（原来只清三项）；平台类型档以上必须写明清哪一项。
- 空值：列表与映射写 `[]`，文字写 `""`；回执与 `/session` 里空值写「无」。所有指令里，空的引号（`""`）算一个空参数。

**WebUI**

- 插件详情 › 配置：每一项写作者默认，等于默认时标「默认」，不等时写「默认：<值>」并有「恢复默认」（空的写「无」）；没有作者默认的项没设时写「不设时：<说明>」，设了时写「默认：不设」。作者默认按选项的称呼写，可选项是动态的字段（如语言）同样。原来看不出默认值是多少。
- 插件详情：可按会话覆盖的字段带「可按会话设置」，全局之外另外设过的带「另有 N 处设置」，点开逐个列出在哪一层、哪个会话（含子会话）设成了什么，每处链到设置的那一层或那个会话的「设置」标签。agent 多出深度思考、最大工具迭代、历史条数上限；人设插件多出人设、额外提示、不用结构化输出、客户端渲染 JSON；工具插件多出工具分组；技能插件多出启用的技能；摘要插件多出自动压缩线；白纸插件多出六项；关系图多出「关系图范围」；回复策略三个插件的参数都在这里。
- 插件详情：只改了可按会话覆盖的字段时按钮写「保存」，不重载插件，下一轮起生效（原来除停用的插件外一律「保存并重载」）。有未保存的改动时这个插件的配置在别处被改了，不再静默丢掉草稿，底条写「配置已在别处改动」，附「载入新值」；草稿没改动时静默换上新值。原样保存一个禁用的插件，回执从「配置已更新；插件已禁用，启用时按新配置激活」变成「配置无改动，已写回配置文件」；原样保存等依赖或正在激活的插件不再触发重启。停用的插件的这类字段在插件详情里照常能改。
- 设置 › 会话默认：先选层（全局、各平台档、各平台类型档与全部场所，顶上可以搜索），再改这一层的项；所选的层记在地址里，刷新与分享链接都回到这一层；宽屏左右并排，手机上两屏。原来只有一个下拉框，不列场所。
- 称呼：层与场所的引号一律用「」。层的列表里平台类型档写「<平台> · <类型的显示名>」（适配器声明了显示名时写它，没声明时写类型名，搜显示名也能搜到），场所写「默认工作区」「工作区「<名字>」」「<类型的显示名>「<窗口名>」（<平台>）」；一层的标题与来源不带平台，场所写「<场所的称呼>（场所）」，如「来自：群「读书会」（场所）」。原来会话「设置」标签按多方标记写「群『读书会』」「工作区『论文』」（引号是『』，也不写层名）。
- 会话面板「设置」标签：来源写「来自：全局（插件配置）」「来自：平台档「<平台>」」「来自：平台类型档「<平台> · <类型>」」「来自：<场所>（场所）」，全局层的值缺失或不合法时写「来自：默认」。WebUI 与终端的会话写入口平台（「来自：平台档「webui」」），原来只写「来自：平台档」。「改到」第三项从「所有会话」改称「全局（插件配置）」；被下面的层盖住时写「这里还被<层>覆盖」。没有场所层的空记录（按 id 兜底建出的根会话）不再给「这个工作区」。子会话的「改到」只有「只这个会话」。
- 改到全局时（设置「会话默认」的全局层与会话面板「设置」标签「改到：全局（插件配置）」），生效值等于作者默认的行标「默认」，不出「恢复默认」。全局以外的层自己存着不合法的值时，那一行写「这一层存的值不合法，生效的是<来源>的值」（生效值出自作者默认时写「这一层存的值不合法，生效的是默认值」），可以「恢复继承」清掉。
- 会话页头：场所是窗口的写「<类型的显示名> · <平台>」，与层列表同一个来源；原来写类型的原始标识（如「group · onebot」）。
- 行尾按钮：全局层叫「恢复默认」，其余层叫「恢复继承」。高级区按实例分组，后缀实例的组名写「显示名 · 实例名」（原来设置项只按键区分，同一插件的两个实例共用同一项）。空列表、空映射与空文字写「无」，页面动作的输入值、「另有 N 处设置」与快捷切换里也一样。
- 模型没设时写此刻在用的模型：会话里哪一层都没设时写「跟随服务偏好（此刻：<模型名>）」，设置页全局层没设时写「跟随全局偏好（此刻：<模型名>）」，输入框旁的快捷切换同样写此刻的模型。子任务模型没设时写「不另指定（与本会话相同）」。
- 默认模型：「会话默认 › 全局 › 模型」改的是 agent 的本插件偏好（插件详情「服务偏好」里 agent 的 llm 一行，两处是同一个值），原来改的是全进程的 llm 全局偏好，连带改掉标题生成和摘要用的模型。全局偏好挪回「设置 › 系统 › 服务偏好」作普通一行。agent 没设本插件偏好时照旧跟随全局偏好，聊天用的模型不变。全局层写不存在的模型被拒（与插件详情一致），其余层照旧不当场核对。agent 配置段里手写的 `llm` 键不生效，日志告警一次。
- 深度思考的可选档按 agent 实际在用的模型列出：给 agent 单设了模型偏好时，原来列的是全局偏好那个模型的档位。会话设置不在、agent 也没设本插件偏好时，插件详情里深度思考的下拉没有可选档。
- 工具分组的下拉：没登记的分组（如会话历史读取插件不在时它的分组）不再从列表里消失，`*` 总写「全部分组」，每个分组下面一行写它的说明。同时装了 Ollama 与 OpenAI 两个向量化提供者时，各自的「Embedding 模型」下拉只列自己的模型。
- 会话设置不在时 WebUI 收到的说法是「会话设置不在（@aalis/plugin-session-settings 没装、没启用，或会话管理没起来）」。

**各插件的项**

- 回复策略（trigger-policy、trigger-laya、flow-control）：「生效作用域」与「分作用域覆盖」两块没有了，换成「生效范围」：不生效、多方房间、一对一房间、全部房间，默认多方房间。冷却、阈值等参数出现在会话设置的高级区，可按平台档、平台类型档、群（场所）与会话设，每条消息现读，改了不重载插件。WebUI 和终端的会话不再能纳入回复策略。onebot 的频道也是多方房间，新装与现有部署开箱都受这三个插件管：原来 `*:group` 不含频道，频道里的消息都直接放行，现在和群一样按触发判定、冷却与限速，Laya 也会对频道消息做判断（它的判别模型只用群聊训练过）。
- 回复策略：owner 从 WebUI 往群里插话时，两个触发插件一律放行。trigger-policy 的闲置参数（闲置触发策略除外，它仍是插件配置）改了不重载插件：session 档下一次排定时器时现读；跨会话（platform 档）的开关与节奏只看全局层，从关闭改成 `platform` 时随即开始排，会话层设成 `platform` 不会开起跨会话选举。
- 最大工具迭代没有默认值（原来 30），没设即不限，界面写「不限」。卡在工具调用里的一轮只能手动停下，调用成本随轮数放大。
- 记忆召回范围：会话设置里原来的一行「记忆召回范围」没有了，改成向量记忆、关系图各自的范围与会话管理的取别的会话的范围（见本节之后的「取别的会话的东西一条规则」），三处各自按会话设，只有 owner 能改。某一层写坏了的范围值按最窄处理，不再回落到更宽的层。向量记忆为「同用户增强」档、某个群收窄到同平台的，这个群里没有同用户加权。新装的记忆插件按它自己的作者默认取，已经设好的收窄管不到它。
- 关系图范围设成仅本会话时，关系图工具里带会话作用域参数的只能取本会话；「关系图范围」在注入、工具或指令开着时出现在会话设置里。
- 后台插件的模型：QQ 转发摘要、记忆摘要（连「摘要模型来源」开关）、用户画像、网页搜索压缩四处的模型字段删掉，模型取 llm 服务给这个插件的选择（插件详情的「服务偏好」里可给它单设）。指定的模型不在时从「报错或静默跳过」变成回落到下一级；没有能对话的模型时这四处都只打一条 warn。关系图的提取模型字段只填一半时按没填处理。
- 人设卡里的技能名单（`skills`）不再生效，改成技能插件的「启用的技能」，和工具分组一样能按平台档、平台类型档、群与会话设，默认全部、只有 owner 能改。
- 白纸：「全部房间共用」的判定与称呼按全局层、平台档与平台类型档。
- 权限页「操作门槛」多出「设置项」一类：每个可按会话设的项一行，默认门槛按声明（1 级、2 级或只有 owner），owner 能像指令、工具一样改，改过的存进 `authorityOverrides`，能力键写作 `setting:<实例 id>/<键>`。写到哪一层的门槛不在这里。
- 频道等多方房间里被点名时，她也拿到「当前焦点」指引（原来只认类型名 group）。
- /doctor 报服务偏好没生效时，llm 的修法和其余服务一样写「系统」的服务偏好，不再指向「会话默认」。
- 插件脚手架（create-aalis-plugin）的「登记会话设置项？」换成「声明可按会话设的配置项？」，生成写了 `session` 的配置字段与读取器，示例字段不写 `appliesTo`。

**子任务与子会话**

- 子会话的设置：子任务与经会话协议建的子会话同一规则，建立时把父会话此刻每一项的生效值（包括具体模型）写进子会话自己那一层，之后父会话与场所、平台档、全局再改都不影响它，追问也不重写。收窄场所或全局管不到已经建好的子任务，要逐个改或等它到期销毁。子会话「设置」标签里这些项和自己设的一样显示，「恢复继承」回到场所与全局等上面各层，不回到父会话。原来模型跟随服务偏好时、历史条数上限与自动压缩线不复制，之后随上面各层变。
- 子任务模型：原来两个文字框（provider、model），改成和对话模型一样的模型选择「子任务模型」，能按群设，没设时与本会话的模型相同。`create_subtask` 的参数合成一个 `model`，写条目 id。子会话的模型按「工具参数 › 子任务模型 › 父会话此刻实际在用的模型」取；这个模型以后被删掉，这个子任务会报「配置指向的模型不存在」。
- 建子任务与经协议建子会话：要指定模型而 agent 不在时回错误、不建。
- 父会话改子会话的设置：子任务组多一个工具 `set_subtask_setting`，能改自己直接的子会话（不含孙会话）本会话层的项，只写值、不能恢复继承；2 级加确认（见「替 owner 在后台继续做的工具统一 2 级加确认」一节），群里别人单独发起的回合用不了它；项的门槛按这一轮发起的人判。
- `create_subtask` 的 `model` 参数按调用者的身份判「模型」这一项的门槛，与 `set_subtask_setting` 同一条路（owner 在权限页「操作门槛」里调高的照算；没装权限插件时带 `model` 的建不了），过不了不建、回原因；父会话的「子任务模型」不按调用者判。此前能调 `create_subtask` 的人都能经它给子任务指定任意模型。
- 子会话的销毁：子任务插件多一项「交回后闲置销毁（小时）」，默认 24、不设上限，0 即一轮结束立即销毁；子会话的一轮结束（回复、出错或被停止都算）满这个时长，就连同它的对话记录、各插件按会话存的数据和它下面的子会话一起删掉，追问一次重新计时，重启不丢。经协议（WebUI）建的子会话同样到期销毁，从没发过消息的不计时。已有的子会话第一次启动时，跑过至少一轮、闲置已满这个时长的立即销毁。子会话有在跑的后台任务时不销毁：正常结束的由结束通知开的那一轮收尾后重新计时，被停止或中断的在结束时按最近一轮重判。
- 销毁之后，父会话还能经 `check_subtask`、`wait_subtasks` 或父会话提醒拿到它最后的结果一次（`destroyed` 为真）：父会话提醒列出它的那一轮回复或静默收尾后不再列出，那一轮出错或被停下时留着、下一轮照常列出；在它还在时已经取走过同一份结果的不再列出。每到期销毁一个子会话，父会话在会话列表里被顶到前面一次。
- 清空（`/clear`）一个会话时，它的子会话一并删除，回执多一行「已删除 N 个子会话」；`/clear all` 删除全部子会话；只清别的类型（如 `/clear -t image`）或消息历史没清成时不删。
- 删除一个正在跑的会话（WebUI 里删除、删除子任务、清空或删除父会话连带的子会话）时，这一轮当场停下，不再写进记录、不再发出。原来删掉之后这一轮还会跑完。

**依赖**

- 约 15 个插件的依赖块多出可选的「会话设置」与「宿主配置」（只读本插件那一段）；网关多出可选的「平台」；权限插件多出可选的「会话设置」；子任务插件多出可选的「agent」「会话设置」与「后台任务」；两个向量化提供者多出可选的「贡献点」；技能插件不再依赖「人设」与「会话管理」；会话管理不再依赖「服务」，原有的「宿主配置」依赖收窄为只读本插件那一段。

**破坏性（第三方）**

- @aalis/schema-config：`SchemaField` 新增 `session`（声明可按会话覆盖，成员由 api-session-settings 并入）、`validate`、`fromText`、`toText`；带 `session` 的顶层字段 `parseConfig` 不交出、不补 default，`ConfigOf` 里没有，读到的类型见新增的 `SessionFieldsOf`；新增 `isSessionField`、`readFieldValue`、`WireSchemaField`、`WireConfigSchema` 与 `CORE_RESTART_KEYS`；字段的 `validate` 判为不合法时，`validateConfig` 的这一项 code 是 `validate`。
- @aalis/api-host-config：新事件 `host-config:changed`（只由宿主发，带改了哪个实例或整份文档）；新只读窄面 `ownHostConfig`（同一服务名，只有 `get()`，只能写在 `uses` 里）；新增 `saveFailureText`；`applyPluginConfig` 的 `reloaded` 为 `false` 改为「解析出的配置与运行态相同、实例不在 error 态」；读法返回复制品。
- @aalis/api-session-manager：设置接口删掉：`registerSetting`、`listSettings`、`resolveConfig`、`resolveInheritance`、`getOwnConfig`、`childConfig`、`resolvedDefaults`、`listLayers`、`getLayer`、`resolveLayer`、`updateLayer`，类型 `SessionConfig`、`StoredSessionConfig`、`SessionConfigPatch`、`SessionSetting`、`RegisteredSessionSetting`、`SettingProminence`、`SessionConfigLayer`、`SessionInheritance`、`InheritanceSource`、`SESSION_LAYERS`、`SessionLayerName`、`SessionConfigError`、`isSessionConfigError` 与带 `registerSetting` 的业务层 `BoundSessionManager`；`SessionInfo.config` 删掉，建会话与 `updateSession` 不再收 `config`。`'session:config:changed'` 删掉，旧监听不会报错、只是永远收不到。新增必需成员 `updatePlace`、`listPlaces`、`recordInbound`，另新增 `PlaceInfo.metadata`、`isUnfiled` 与判从别的平台往房间里插话的 `fromElsewhere`。`session:deleted` 改在会话从表里摘掉、清数据之前发；一个会话的消息历史被清空时它的子会话一并删除；建会话时 `metadata` 里的 `title`、`inputContext` 不再当同名字段读。
- @aalis/api-session-settings（新包）：可按会话覆盖的设置是 configSchema 上写了 `session` 的字段（取代 api-session-manager 的 `registerSetting` 与 `resolveConfig`），插件在 apply 里调 `fields()` 拿读取器，按 `get(sessionId, { platform })` 读、用读取器的 `set` 写自己的字段；读取门面 `sessionFields` 与管理面 `sessionSettings` 两个描述符，管理面只给会话服务与建子会话的插件；`caps.config` 里读不到这类字段；别的插件的设置经拥有它的插件的服务（如 agent 的 `assignModel`）或管理面的 `setAs` 改；子会话在建立时由管理面的 `childMetadata` 并进 `metadata` 写下父会话此刻的设置，会话设置不在时不建；`appliesTo` 不含 `task` 的项在子会话里只取全局层与作者默认。另导出 `appliesIn`、`layerLabel`、`describeLayer`、`SETTINGS_ABSENT`、`SessionSettingsError` 等，`SessionSettingsLayerInfo` 带 `platform`、`type`（窗口场所）。
- @aalis/api-session-protocol：设置行的身份改为 `(plugin, key)`，带去掉函数成员的字段声明与 `actual`，不再带 `resolved`；行上的 `dependsOn`、`unset` 挪进字段声明的 `session`（`field.session.dependsOn`、`field.session.unset`）；来源 `source` 只取层名（`global`、`platform`、`platformType`、`place`、`session`）或 `default`（全局层的值缺失或不合法、按作者默认），原来的 `defaults`、`type`、`parent` 没有了；层改为 `global`、`platform`、`platformType`、`place`；`session/config/update` 与 `layer/update` 的参数改为 `{ …, plugin, key, value }`，`SessionConfigUpdateParamsSchema` 改名 `SettingUpdateParamsSchema`，回包另带落盘失败的 `unsaved`（`SettingUpdateResultSchema`）；`session/config/get` 回包另带 `platform`（平台档按哪个平台取）；`session/config/layers` 回包的 `layers` 每一项从层改为 `{ layer, label?, platform?, type? }`（场所另带平台与类型名）；新方法 `session/config/overrides`（回包 `SettingOverridesSchema`）；握手的功能位多 `settings`，会话设置不在时设置方法回 `unsupported`，带 `parentId` 的 `session/create` 也回 `unsupported`；会话摘要的 `place` 改为可选，根会话是空记录时没有。
- @aalis/api-persona：`PersonaSessionOptions` 改为 `{ sessionId?, platform? }`，人设服务按会话读自己的会话设置；`getPersonaSkills` 删掉；对 `SessionConfig` 的增强删掉。
- @aalis/api-tools：新增必需成员 `ToolService.sessionGroups(sessionId, platform?)`；对 `SessionConfig` 的增强删掉。
- @aalis/api-agent：`TokenUsageEvent.historyLimit` 由 agent 填，第三方 agent 不填时摘要的条数线会静默失效；`AgentService.assignModel` 必须实现；对 `SessionConfig` 的增强删掉。
- @aalis/api-memory：共享的召回范围 `MEMORY_RECALL_SCOPE_SETTING`、`memoryRecallScope` 与类型 `MemoryRecallScope` 删掉，各记忆插件用自己的范围字段；新增 `historyCleared`（`memory:clear` 之后判消息历史清成没有）。
- @aalis/api-reach：对 `SessionConfig` 的增强（`accessTier`、`accessOnBoundary`）删掉，plugin-reach 的档位固定为工作区档、越界要问。
- @aalis/api-gateway：作用域函数 `extractTargetId`、`isScopeEnabled`、`resolveEffectiveConfig` 删掉；新增「生效范围」字段 `REPLY_AUDIENCE_FIELD`、判定 `audienceIncludes` 与 `InboundPhaseData.chat`（网关给没有 `source` 的入站算的聊天窗口）；网关在入站相位之前等会话管理收录。
- @aalis/api-trigger：`createBotNames` 去掉 `sessionManager` 参数，人设服务按会话自己读。
- @aalis/api-embedding：`EmbeddingService.listModels?` 删掉，配置下拉的可选模型由提供者经贡献点 `webui:options` 交出。
- @aalis/api-llm：新增模型引用的文字写法 `entryIdOf`、`modelRefOf` 与 `MODEL_REF_TEXT`（条目 id `<提供者实例 id>/<模型 id>`），以及后台功能取对话模型的 `chatModelPicker`。
- @aalis/api-authority：新增必需成员 `AuthorityService.meetsLevel`；`AuthorizeRequest.minLevel`（操作自己声明的门槛，`Infinity` 即只有 owner）；能力键多一类 `setting:<实例 id>/<键>`。
- @aalis/api-webui：插件列表的 `configSchema` 改为线上类型 `WireConfigSchema`（带 `session`，没有函数成员）；可选项来源 `llm-thinking` 的 `dependency` 改收条目 id、没带时回空；`OptionDetail.pluginName` 删掉；宿主不再回答可选项来源 `platform` 与 `gateway-scopes`。
- @aalis/plugin-trigger-policy、@aalis/plugin-flow-control：不再导出配置类型 `TriggerPolicyConfig`、`FlowControlConfig`，参数改为按会话的字段。

### maxTokens 须为正整数（@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-media）

- 三家的 `maxTokens` 与 plugin-media 的 `vision.maxTokens`、`audio.maxTokens` 须为正整数：填小于 1、不是整数或不是数的值时实例转为出错，错误信息点名该字段。此前 0 与负数照常启动，llm-ollama 按不封顶生成，llm-openai、llm-deepseek 原样发给端点，plugin-media 的两项原样交给识别模型；小数照常启动、原样发出；不是数的值回落默认值并告警。

### 附件归写入方，引用写成存储地址（@aalis/api-media、@aalis/plugin-adapter-onebot、@aalis/plugin-media、@aalis/plugin-draw、@aalis/plugin-tool-browser、@aalis/plugin-commands、@aalis/plugin-agent、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-message-archive、@aalis/plugin-image-sender）

- 会话媒体按写入方分子目录：`data:/<images|audios|videos|files>/<会话目录>/<写入方>/<文件>`，onebot 收发的附件在 `onebot/`，WebUI 上传的图片在 `media/`，绘图产物在 `draw/`。会话目录名统一由 api-media 的 `sessionDirName` 换（`:`、`/`、`\`、`..` 与前导点换成 `_`），浏览器截图的 `tmp:/browser/<会话目录>/` 同一个换法；会话 id 为空时绘图与浏览器截图回工具错误，不再写进 `nosession`、`unknown` 目录。
- 附件引用一律写存储地址（`data:/…`）：onebot 入站附件的 `data` 与正文里的 `[图片 | ref:…]`、媒体识别写的引用、`send_attachment` 发出附件的引用（记规整后的地址），不再写相对路径 `data/…`。正文里已有引用的图片（如 OneBot 的图），媒体识别的描述位不再重复写引用。
- 相对路径不再当地址：`send_attachment` 的 `storage_uri` 写成相对路径时回「要写存储地址」；`analyze_image` 的来源不再按首段补成存储地址，相对路径照旧归到 `workspace:/`（与 file_* 工具一致）：`data/images/…` 会被当成工作区路径，找不到或过不了媒体判据时回错误，错误句提示存储地址的写法；历史占位符里的引用是网址时按网址看（此前当作存储地址去读，报未知存储根）；消息存档的附件清单、两家 ASR、media 的附件物化不再把 `data/…` 补成 `data:/…`；agent 在 media 缺席时把存储地址的图读成 data URI 交给模型（此前只认 `data/…`、存储地址原样交出）。
- `/clear` 与删除会话的附件清理改由写入方负责：onebot、media、draw 各挂 `memory:clear` 中间件，只清自己的子目录，每种一行、写明是谁的文件、标 `type`，不带 `-t` 时比此前多几行；会话级与全局清理用同一句、按删掉的文件数计（此前全局清理计会话目录数，没有可清的另回「<种类>缓存目录不存在，无需清空」「当前会话无<种类>缓存」）；会话目录删空了一并删掉，别的写入方的子目录不动（`/clear all -t image` 不再删掉整个 `data:/images`）。不装 plugin-commands 时删会话也清附件；存储不在时 `/clear` 不再出四行附件的失败结果。
- plugin-commands 不再清附件，导出的 `ATTACHMENT_KINDS` 删除。api-media 新导出 `MEDIA_KIND_DIRS`（各种会话媒体的目录）、`sessionMediaUri`（写入方在会话媒体目录里的子目录）与 `clearSessionMedia`（删写入方的子目录，回删掉的文件数）。
- 媒体识别的描述缓存：`/clear` 的结果拆成图片、视频两行，各标 `type`。存储地址的文件名是内容哈希（16 位小写十六进制）时，不带会话语境的描述按哈希跨会话复用，不再要求落在会话媒体目录；网址不按文件名认。文件名不是内容哈希的（如绘图产物）以存储地址为键、进快照，会话级清理删得到（此前删不到）。

### 清理类型由各插件登记，/status 只给计数（@aalis/api-memory、@aalis/api-commands、@aalis/plugin-commands、@aalis/plugin-memory-summary、@aalis/plugin-memory-vector、@aalis/plugin-persona、@aalis/plugin-checkpoint、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-media、@aalis/plugin-adapter-onebot、@aalis/plugin-draw）

- `/clear -t` 只认已装插件登记的清理类型：处理 `memory:clear` 的插件经 api-memory 新加的贡献点 `memory:clear-type`（`{ id, label }`）登记它处理的类型，没登记的类型选不中、回「未知清理类型」。帮助里的类型按登记表列出，装了新插件就多一项，第三方类型也选得中；同一类型几家登记只列一次，显示名取收集次序里第一家的。没有贡献点插件时 `-t` 只认 `all`，不带类型的 `/clear` 照常清。plugin-commands 导出的 `CLEAR_TYPES` 删除。
- `/clear` 的四个别名 `history`、`messages`、`profile`、`profiles` 删掉，按未知类型拒绝。
- 会话级 `/clear -t user-profile`（或 `user-relation`）的回复改由画像与关系图插件各回一行未清理，写明是跨会话数据、只在清理全部会话时清，指令插件不再出「只在 /clear all 时清理」那一行；帮助里这两项不再标「仅全局清理」，显示名写明跨会话。`memory:clear` 的契约随之写明：只在清理全部会话时清的数据，由处理它的插件在会话级清理、`types` 显式含它时自己推一行未清理。
- api-commands 的 `OptionSpec.choices` 改成返回取值的函数，帮助与取值校验每次调用；`OptionRegisterOptions.choices` 另收返回取值的函数。
- `/status` 只给计数：插件在跑与出错的个数、工具数、指令数，末尾写「逐项检查用 /doctor」；不再列八个服务可用与否，不用 emoji，标题不加粗。

### 出站记历史一套规则（@aalis/schema-message、@aalis/api-message-archive、@aalis/api-memory、@aalis/api-session-protocol、@aalis/plugin-message-archive、@aalis/plugin-webui-server、@aalis/plugin-image-sender、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-memory-vector、@aalis/plugin-media、@aalis/plugin-workflow、@aalis/plugin-paper）

- 出站消息记进会话历史只由 message-archive 做：api-message-archive 加必需成员 `recordOutbound(message)`，所有平台一条规则，全部记录写完才兑现，写失败时以原因拒绝；参考实现在 `outbound:delivered` 上调它。送达本身就是写进会话历史的适配器调它并等它兑现：WebUI 改由它记，不再发 `outbound:delivered`。plugin-image-sender 不再记出站附件，不再依赖 message-archive。
- `MessageAttachment.skipArchive` 删除：发出去的附件都记，`history_ref` 重发的与她回复里转出的各记一条，WebUI 实时时间线上看得到回复里转出的附件。
- `outboundMediaMessage` 改为 `(kind, ref, { desc, source })`：出站的 `source` 不是 `agent` 的（插件发的）记成 `role: 'notice'`，进模型时是一条系统通知，不算她的发言，不发 `assistant:message:archived`、不进向量记忆；此前 WebUI 会话里插件发的图记成她的消息。新导出 `outboundMarkerMessage`：不是她回复的出站文字记成事件标记，记录只带正文与文字对象，出站的来源、回合 id 与调用 id 由记出站的一方给每条记录补上。
- 所有平台发出的文件与插件发的媒体都进会话历史（此前 IM 房间里只记她发的图、音、视频）：IM 房间里发出的文件（如白纸成品）在 WebUI 里看得到。附件记录的 `Source` 写出站的 `source`（此前写 `image-sender`、`webui-server`），并带出站的 `TurnId`、`CallId`（有才记）；`send_attachment` 与 `paper_send` 的出站消息带这次调用的回合 id。
- 没有地址的附件（data URL、`file://` 与本机路径）记成事件标记「[图片] 名字」一类，带文字对象、按读者语言显示，回看时不显示附件本身；data URL 不再整串写进正文。
- api-message-archive 新导出 `outboundAddress(attachment)`：出站附件记进会话历史用的地址，有 `ref` 取 `ref`，否则 `data` 是网址或存储地址时取它，data URL、`file://` 与本机路径没有地址。
- 她发的网址图片与视频在所有平台都发出即记、不等识图，识图描述在后台补上后改写同一条记录（此前 IM 上等描述完才记，WebUI 不补描述）。记忆后端没有 `updateMessageContent` 时不补；识图超时或失败记一条 warn，这一条不带描述。
- api-memory 加事件 `memory:messages-rewritten`（`{ sessionId, messages }`，改写后的整条），改写已落库消息的一方在改写成功后发：message-archive 补描述、media 的 `update_image_description` 写回描述。memory-vector 据此按会话与时间戳删掉旧条目，删到了才按改写后的正文重收录，`update_image_description` 写回描述之后向量记忆里也换成带描述的；向量存储没有 `deleteByFilter` 时记一条 warn、不重收录。这个事件不能当编排的触发源。
- 子会话里没人认领的出站由 message-archive 认领：记进子会话自己的历史即算送达，IM 房间与终端里派出的子任务能用 `send_attachment` 发图了（此前终端里回「没有目标适配器确认附件发送，请勿声称已发出」，IM 房间里由 onebot 往「目标号::随机串」发而失败）。WebUI 会话的子会话同样由它认领，webui-server 不再认领子会话。会话管理不在时不认领。
- 会话服务：插件发的附件在历史里还原成带附件的通知（种类同事件标记），实时推送里不是她发的出站按文字一条、每个附件各一条通知推出，与刷新后的历史一样（没有地址的附件推出存档记的那一句）；记着回合 id 的附件带上这一轮的 `turnId`，是这个会话的回合、这一轮还没收尾时并进这一轮（发到别的会话的不并进来）。文件的地址是网址时条目里直接给网址，WebUI 链到网址：会话协议里文件附件的 `src` 也可以是网址（此前只有句柄）。

### 群聊按多方标记，类型显示名取适配器声明（@aalis/api-platform、@aalis/schema-message、@aalis/plugin-adapter-onebot、@aalis/plugin-persona、@aalis/plugin-memory-vector、@aalis/plugin-user-relation）

- api-platform 的 `SessionTypeDecl` 新增可选的 `label`（类型的显示名，可以是文字对象），新导出 `sessionTypeLabel`；`resolveSessionType` 解析到声明的类型时带上它的 `label`；消息不带类型名、平台只声明了一对一类型时按声明里的第一个（此前回 `private`）。这种平台上新收录的房间随之把 `originChat.type` 记成声明的类型名，落进那个平台类型档。
- OneBot 的三个类型带显示名群聊、私聊、频道（有英文），设置页的平台类型档与窗口场所随之显示它们。
- 是不是群聊一律按会话记下的聊天窗口判（`originChat.multiParty`，子会话取根会话的），不看消息上的类型名与群号；schema-message 的 `GroupId`、`GroupName`、`SessionType` 元数据只用于显示。
- persona 的会话环境：会话类型写平台声明的显示名，没声明时写类型名（此前只认 group、private、channel）；群名、群号、自己的群身份与头衔和身份判定一段按多方标记给，OneBot 的频道与第三方平台的多方房间也给（此前只给 group）；「短期历史范围」一句不再列类型名。会话类型与群信息只取根会话记下的聊天窗口：房间里派出的子任务也写房间的类型与群号（此前不写），消息上的类型名不再算数，没装会话管理时不写（此前按消息上的类型名写）。
- user-relation 的「仅在群聊中注入」（`groupOnly`）按根会话的多方标记判（此前看上下文里有没有消息带群号、类型名是不是 group）：第三方平台的多方房间与 owner 从 WebUI 往群里插话的一轮注入，WebUI 会话与私聊不注入；会话管理不在时不注入。
- OneBot 平台提示里「群聊历史记录包含多位群友的发言」一句按会话 ID 里的类型查本插件声明的多方标记，频道也给（此前只给群）。
- memory-vector 召回片段的位置：没有群名时写说话所在类型的显示名，没声明显示名或平台不在时写类型名（此前只写私聊、频道，别的类型不写）；终端会话也写平台名 `cli`（此前不写）。新加平台服务的可选依赖。

### 发送者前缀按房间类别（@aalis/schema-message、@aalis/api-message-archive、@aalis/api-authority、@aalis/plugin-authority、@aalis/plugin-message-archive、@aalis/plugin-trigger-laya、@aalis/plugin-agent）

- schema-message 的 `buildIncomingContent(incoming, speaker?)` 改收调用方给的说话人：给了才加发送者前缀，不再按平台判（删掉 webui、cli 不加的特判）。api-message-archive 新导出 `speakerOf(incoming, { sessionManager?, authority? })`（说话人规则见下一条）。
- 存档正文的发送者前缀按房间类别给，触发判定看到的当前消息（Laya 发给侧车的 `cur`）与存档不在时 agent 当轮的正文同一规则：带 `source` 的注入不带（子任务的任务正文与 `send_to_subtask` 的追问不再带 `[parent:…]: `，onebot 好友申请、入群邀请与加群申请的合成通知不再带 `[账号]: `）；受众只有 owner 的会话不带（owner 自己的 IM 私聊不再带 `[昵称(账号)]: `，第三方客户端建的会话也不带）；owner 从别的平台往房间里插话（如从 WebUI 往群里发）带 `[owner 在房间所在平台登记的账号]: `（此前 WebUI 来的不带），那个平台没登记账号时带这条消息自己的身份（`[console]: `）；其余照旧带 `[昵称(账号)]: `。会话管理不在时判不出房间，一律带这条消息自己的说话人，WebUI 与终端的消息也带（如 `[console]: `）；权限服务不在时没有人是 owner。已存的记录不改。
- 存档不在时 agent 当轮发给模型的正文与存档同一份拼法，也拼进引用回复与附件描述（此前只加发送者前缀）。
- api-authority 的 `AuthorityService` 新增必填成员 `ownerOn(platform)`：owner 在这个平台登记的账号（配置 `owners` 里这个平台的第一个，本机控制台身份不算）。plugin-message-archive、plugin-trigger-laya、plugin-agent 新加权限服务的可选依赖。

### 检查点默认只记受众只有 owner 的会话，回滚提示固定一句（@aalis/api-checkpoint、@aalis/plugin-checkpoint、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-webui-client）

- plugin-checkpoint 的 `scopes`（按平台与类型名匹配，默认 `webui:*`）删掉，换成可按会话覆盖的「记检查点的会话」`coverage`：不记（`off`）、按受众（`ownerOnly`，默认）、记（`all`），能按平台档、平台类型档、场所与单个会话设，在某个群的场所层选「记」就是这个群记。按受众只记房间类别为 `owner-only` 的会话：WebUI 与终端的会话、owner 自己的 IM 私聊记（此前终端与 IM 私聊默认不记），群与别人的私聊不记，owner 从 WebUI 发进群的那一轮也不再记；会话管理不在时一律不记（此前 WebUI 的回合照记）。新加会话管理、权限服务、会话设置与宿主配置的可选依赖。
- 检查点不再按工具名认「这一轮跑过命令」：api-checkpoint 删掉 `execUsed`，清单不再记这个标记，会话协议删掉 `turn/checkpoint`。
- WebUI 的回滚对话框打开即可确认，固定写一句「回滚只撤回经存储的文件改动，命令与外部工具的效果撤不回」，不再先查这一轮跑没跑命令、也没有查不到时的那句提示。
- 每个会话只能回滚最近 `keepTurns`（默认 200）轮：每次提交回合后，这个会话超出的最旧回合连同备份删掉，没改文件、只有对话的回合也算一轮；设为 0 不限。此前一个会话的回合不限数量，只按会话数（`keepSessions`）清理。

### 能不能看图由 agent 定（@aalis/api-agent、@aalis/api-tools、@aalis/plugin-agent、@aalis/plugin-media）

- api-tools 的 `ToolCallContext.acceptsImages` 改为「这次调用的主模型能亲眼看图」：plugin-agent 按这一轮的模型在模型服务登记的能力（端点报告、模型插件内置的模型名表、适配器的默认能力或「单模型能力覆盖」）有没有视觉填，此前对所有模型都填 `true`。为 `false` 时 agent 不把工具结果里的图交给模型（此前不论模型能不能看都交），工具不守约硬塞的图模型看不到、只读它的文字结果。
- api-agent 的 `agent:llm:before` 新加必填的 `acceptsImages`，与工具上下文同一个值。
- media 不在时，plugin-agent 自己的图片兜底也按 `acceptsImages` 判：主模型不能看图的这一轮不把当轮附件里的图交给模型，正文里的图片占位照旧（此前照交，存储地址读成 data URI）。
- plugin-media 的 `vision.delivery` 为 `auto` 时按 `acceptsImages` 判当轮附件与 `analyze_image` 的交付，不再自己查模型能力（此前用会话设置里的模型或自己能取到的默认模型去查，可能与 agent 实际用的不是同一个）。
- 登记的能力里没有视觉的模型（如经中转站接入、名字不在模型名表里的）做主模型时按不能看图算，浏览器截图随之回文字与存储地址；模型服务的「单模型能力覆盖」里写了 `vision` 的按能看图算。

### agent、记忆摘要与契约的小项（@aalis/api-agent、@aalis/api-persona、@aalis/api-media、@aalis/plugin-agent、@aalis/plugin-persona、@aalis/plugin-media、@aalis/plugin-tool-system、@aalis/plugin-memory-summary）

- 契约删掉没有外部调用方的成员：api-agent 的 `getPluginGroups`、`PluginGroupInfo`、`getPreprocessors`、`PreprocessorInfo`，plugin-agent 一并删掉实现；api-persona 的 `getOutputFormat`、`isClientSideJsonRendering`、`isTimeInjectionEnabled` 与类型 `OutputFormat`、`OutputFormatField`，前两个方法与两个类型 plugin-persona 内部照用，`isTimeInjectionEnabled` 连实现删掉；api-media 的 `pickProcessor`、`rememberDescription`、`buildContext` 与 `BuildContextOptions`，`pickProcessor` plugin-media 内部照用，服务上的 `rememberDescription`、`buildContext` 删掉。
- plugin-tool-system 不再依赖人设服务：人设往提示词里注入了时间时 `system_time` 照样登记（此前不登记）。
- plugin-memory-summary 新加待办服务（@aalis/api-todo-list）的可选依赖：工作模板的摘要输入最后一段按待办插件此刻的待办逐项写「当前任务列表状态」（每项一行 `- [状态] 标题`），没有待办或待办插件不在时不写；此前取待摘要部分里最后一次 `manage_todo_list` 的参数原文。
- plugin-agent 的「综合作答、不逐项转述」提示按本轮附件判：附件描述里有一项带描述正文才给（媒体识别的描述，含没落盘的图片、视频与音频的描述，以及文件说明），只有附件引用、没有描述的不给；正文里写着「[文件: …]」一类字样不再触发。宿主通知只转述结果的那一轮（`reportOnly`）的转述要求改成「不要……继续执行……也不要编造通知里没有的细节」（此前写「继续制作」「未提供的作品细节」）。

### 会话与房间的小项，WebUI 横幅与工具卡（@aalis/api-session-manager、@aalis/api-trigger、@aalis/plugin-trigger-policy、@aalis/plugin-trigger-laya、@aalis/plugin-user-relation、@aalis/plugin-webui-client、@aalis/plugin-session-server）

- api-session-manager 的 `SessionManagerService` 删掉 `generateTitle`：自动标题是 plugin-session-manager 自己的行为（只给带创建来源的根会话在首条消息时生成），不再是契约成员。
- api-trigger 的 `createBotNames` 改收人设服务的 `present` 与 `use`（此前用 `list`）：名字表只取人设服务此刻的胜者（触发插件按自己的服务偏好选出）的名字与昵称。同时装了多个人设插件时，叫没在用的那家的名字不再算点名；给 agent 单设的人设偏好不影响名字表。读名字抛错时名字表只剩别名（此前只跳过出错的那家）。
- WebUI 驱动房间时头部的提示改为「你正在以 owner 身份在「房间名」发言」，群与私聊同一句（此前写「按群的人设和能力运行」）；房间里经工具发出、平台收下的消息，工具卡标「已发出」（此前「已发到群」）；房间里调用工具之前说的话标「没有发出：调用工具之前说的话不发到房间里」（此前「…不发到群里」）。
- plugin-user-relation 的 `/relation` 长任务（consolidate、rewrite-weights 等）开跑时的「正在…」提示按会话有没有平台适配器认领判，不再看平台名：定时任务（平台写 `internal`）在群里跑这些长任务时，群里也会收到这句（此前跳过）。

### 关系图工具守关系图范围（@aalis/plugin-user-relation）

- 关系图范围为仅本会话时，`user_relation_resolve_node` 不再列别的会话里抽出的事件；`user_relation_find_path`、`user_relation_score`、`user_relation_shared`、`user_relation_list_edges` 在去掉别的会话的事件（连同连着它们的边）的图上算：最短路径绕开它们（只能经过它们时回 `found: false`），联系分数与共同邻居不再算上经过它们的路径和它们自己，连着它们的边不列。此前这几个工具按全图取，群里也能取到私聊里抽出的事件与摘要。
- `user_relation_recommend_persons` 的分数、共同邻居与解释路径在去掉作用域外事件的图上算（仅本会话时按本会话，模型传了 `session_scope` 时按它），只经作用域外的事件相连的人不再进推荐。此前只从解释路径里剔掉这些事件，分数与共同邻居照全图算，共同邻居里会带出别的会话的事件标题。
- `user_relation_expand_node` 在去掉作用域外事件的图上展开，只经作用域外的事件才连上的人不再出现在子图里。此前先按全图展开再去掉事件，人照留。
- `user_relation_timeline` 带作用域时在去掉作用域外事件（连同连着它们的边）的图上取，在截断之前：本会话的事件不再被更新的别处事件挤掉；以作用域外的事件为起点时什么也不给，此前会经它带出相连的本会话事件。
- `user_relation_shared` 返回全部共同邻居，再按类型过滤、分页。此前只取贡献最高的一个，分页形同虚设，按类型过滤时常常为空。
- 公开指令 `/relation show` 与 `/relation orphans` 同样按关系图范围收窄：不是全部时只列本会话的事件（`/relation show event` 给了别的会话的事件 id 回未找到，`orphans` 的事件一节只列本会话的），人、人际关系与实体照常。此前这两条指令不看范围，房间收窄成仅本会话时，群友仍能把别的会话里抽出的事件标题与摘要直接打进群。

### 别处往房间插话不进冷却与限速（@aalis/plugin-flow-control）

- owner 从别的平台往房间里插话（如从 WebUI 往群里或私聊里发）时，流控与触发插件同一判法（api-session-manager 的 `fromElsewhere`），直接放行，不进冷却与限速；禁言期照旧吞掉。此前流控按插话那一端的平台与类型判作用域：默认的 `*:group` 不含 WebUI 发来的话，插话直接放行；作用域同时含房间与插话那一端时（如 `*`，或在默认之外加上 `webui:*`），房间里刚回复过，插话就被冷却或限速吞掉并影子归档，WebUI 上没有回应。插话得到的回复照常记一次回复，此后房间里的消息照旧受冷却与限速。

### 取别的会话的东西一条规则（@aalis/api-session-manager、@aalis/api-session-history、@aalis/plugin-session-manager、@aalis/plugin-tool-session、@aalis/plugin-tool-onebot、@aalis/plugin-adapter-onebot、@aalis/plugin-memory-history）

- api-session-manager 的 `SessionManagerService` 新增必填成员 `canTake(currentId, targetId, principal?)`：取别的会话的东西（历史、媒体）的唯一规则，同步回 `{ ok: true }` 或 `{ ok: false, reason }`。另导出包装函数 `takeFrom(sessionManager, currentId, targetId, principal?)`（会话管理不在时只放行同一会话 id，其余回判不出）、判「自己的私聊」的纯函数 `oneToOneWith`、判不出时的原因 `TAKE_UNKNOWN` 与类型 `TakeVerdict`。
- api-session-history 删掉 `AccessChecker`、`AccessDecision`、`AccessCheckArgs`、`AccessCheckerDisposer` 与 `SessionHistoryService.registerAccessChecker`：`getHistory` 每次按会话管理的规则判能不能读（第一方经 `takeFrom`），平台插件不再注入访问规则。
- plugin-tool-session 删掉「允许读取范围」`scope`，plugin-memory-history 删掉「查询作用域（被动注入 + 工具默认）」`scope`，`recent_messages` 删掉 `scope` 参数；plugin-tool-onebot 删掉 `sessionHistory` 的 `allowGroupReadPrivate`、`allowCrossSelf`、`allowCrossGroup`、`allowCrossPrivate` 四个开关（`enabled`、`maxLimit`、`defaultLimit` 照旧）。配置里写着的这些键不再生效，换成 plugin-session-manager 的四个按会话字段（会话设置的高级区，可按平台档、平台类型档、场所与会话设，只有 owner 能改）：取别的会话的范围 `takeScope`（本会话、同平台、全部，默认同平台）、读别的群 `takeOtherGroups`（默认是）、读别人的私聊 `takeOthersPrivate`（默认否）、跨机器人账号 `takeCrossBot`（默认否）。开关按场所生效，在哪个场所打开，那里的每个人都拿得到（此前 onebot 的开关是全局的）；「允许群聊读取私聊历史」与「允许私聊读取其他私聊历史」两个开关并成「读别人的私聊」，按取的一方所在会话生效（要分开这两种情形，在平台类型档给群与私聊分别设）；私聊读群此前总放行，现在也受「读别的群」管。plugin-session-manager 新加会话设置的可选依赖，plugin-tool-onebot 新加会话管理的可选依赖。
- 第一方的跨会话取用一律按这条规则判：`session_get_history`、`onebot_get_session_history`、`onebot_get_msg`、`recent_messages` 与跨会话历史的被动注入。规则只看取的目标：多方要「读别的群」；一对一要「读别人的私聊」，这一轮授权身份自己与她的私聊除外（只认适配器明确声明为一对一的窗口）；WebUI、终端与项目会话按与 owner 的一对一，owner 本人那一轮算自己的私聊。对所有人一样，owner 也不例外。会话管理不在时，以及会话表里没有的、按 id 兜底建档的空记录与只记了出生平台的旧房间记录，都不跨会话取用。向量记忆的召回照旧按自己的 `crossSessionMode`。
- 跨会话历史的被动注入与 `recent_messages` 不再把同平台别人的私聊带进群回合（此前默认带）。被动注入不传授权身份，不享受「自己的私聊」：WebUI、终端会话的被动注入默认不再带别的 WebUI、终端会话。跨会话历史一律超取后逐条过规则，被拒的多时注入少于上限。
- WebUI、终端会话默认只取同一创建来源的会话：owner 用 `session_get_history` 读别的 WebUI 会话由拒绝变成放行；WebUI 里读 IM 的会话只在这个会话生效的范围是全部时放行，读别人的私聊另受「读别人的私聊」管。同平台不同机器人账号之间默认不取，不同平台之间只看范围。
- `onebot_get_msg` 取不到规则不放行的会话里的消息（此前按 `message_id` 什么都取得到），判不出所在会话的（她自己发的私聊消息、实现端不给群号或发送者）同样不给，工具说明删掉「不限定会话类型」；`onebot_resolve_session_id` 不再检查跨机器人账号，只拼会话 id。拒绝时回给模型的原因换成会话管理的几句（如「取别的会话的范围限于同平台」）。
- `onebot_recall_self` 用 `group_id`、`user_id`、`self_id` 指到的目标会话按这条规则判（逐个参与者），不放行时回原因、不读发出记录、不撤回。此前不判：群里能让她撤回别人私聊里她 2 分钟内发的话，结果与报错还带回那些话的预览。
- `onebot_get_forward_msg` 读任何合并转发都按收到它的会话过这条规则（逐个参与者，几处之一过得了就行），过了才向实现端现拉没展开过的；从没收到过的 id、没记会话的缓存条目（此前写进持久化层的）与第三方适配器交回的原始数据判不出、拒绝（破坏性）。plugin-adapter-onebot 对每个收到的转发 id（含关掉展开的、拉不到的、什么也没展开出来的与嵌套在里面的）记下收到它的会话，`get_forward_msg` 对展开过的交回条目与这些会话，对没展开过的交回会话与按 id 现拉的办法，不再当场去拉。此前这个工具不经这条规则，知道 id 就能在群里读到别人私聊里收到的转发全文。

### 权限按这一轮的触发者：发起类别、插话与续做（@aalis/api-approval、@aalis/api-session-protocol、@aalis/schema-message、@aalis/api-authority、@aalis/plugin-authority、@aalis/plugin-agent、@aalis/plugin-tools、@aalis/plugin-session-server、@aalis/api-trigger、@aalis/plugin-trigger-policy、@aalis/plugin-trigger-laya）

- api-approval 的 `OriginKind` 只留 `hand`（人亲手发来的消息与它的续做、派出的子任务，不论在哪个会话、是谁）与 `autonomous`，删掉 `owner`、`owner-chain`、`subtask`、`room`、`other`（子任务与续做一样随起它的那一轮，见「子任务的审批上浮」一节）；`ApprovalOrigin` 删掉 `platform`，`userId` 换成 `participants`（这一轮的参与者，即授权身份）。api-session-protocol 审批对象的 `origin` 与审批审计的请求行同改。
- schema-message 的 `IncomingMessage` 加 `fromTurn`（类型 `FromTurn`：起它的那次调用所在那一轮的平台、发言者、参与者、来源与那一轮自己的 `fromTurn`），删掉 `hostNotice.callerUserId`。延续某次工具调用的宿主通知约定不带 `actor`、改带 `fromTurn`，后台任务的结束通知随之不再带 `actor`。
- api-authority 的 `InboundTurn` 删掉 `callerUserId`、加 `fromTurn`；由一轮的输入拼这一轮的 `originTurnOf` 见「通道层：多人的一轮逐动作审批」一节。`originOf` 不再看会话的受众，续做与起它的那一轮同一类别；api-authority 新加 schema-message 的依赖。
- plugin-authority 不再用会话管理（删掉 `session-manager` 的可选依赖）。
- api-trigger 的 `markTriggered` 不再给没点名的话回填无主体授权身份（0.20 在消息的类型名不是 `private`、且消息没带 `actor` 时回填）。
- owner 在群里点名她、戳她、没点名而被频率触发挑中、从 WebUI 往群里插话，以及在受众判不出的会话里，亲手发起需要确认的工具：推审批卡到 WebUI 与终端，批了就执行。此前直接拒（群里的回合拿到「需要批准的操作在这里不能执行。」）。前提是这个群开的工具分组里有这样的工具。
- 续做按起它的那一轮判：owner 在群里转到后台的调用，结束后的续做也能产生审批（此前拒）；owner 自己的平台请求事件（她申请入群、邀请机器人进群）那一轮里转后台的调用，续做不再能产生审批。起它的人在同一会话说话不再中止续做那一轮。
- 回给模型的拒绝语不论在哪个会话发起都是固定格式，不再指名 owner：「需要批准的操作没有执行」「被拒绝了，说明：…」「有能批的人在场时可以再申请」；不能产生审批的那句改为「这一轮里没有 owner 的话，要 owner 确认的操作不能执行」。群成员、群里的定时任务等回合被拦下时拿到这句，不再是「需要批准的操作在这里不能执行。」。owner 在群里发起的一轮被拦下时，她拒绝时写的说明与「没人在场」「等满时限」也交给模型，群里那一轮可能转述出去。
- 群里没点名、被频率触发挑中的话按说话的人算：owner 的这样一轮能产生审批；群友按他自己的等级与权限组（此前一律按无主体的默认 0 级）；这一轮能交白纸任务（此前回「这一回合没有发起人」），建的定时任务记说话的人为创建者。

### 子任务跟派它的那一轮（@aalis/api-authority、@aalis/plugin-authority、@aalis/plugin-subtask、@aalis/plugin-reach）

- api-authority 的 `AuthorityService` 加必填的 `principalOf(turn)`：这一轮的主体（`'owner' | 'other'`），类别为 `hand` 且参与者都是 owner 的为 owner（续做与子任务的类别沿 `fromTurn` 随起它的那一轮，批过的调用按批的人），其余为 other。
- plugin-subtask 在入站回合里派出的任务消息与 `send_to_subtask` 的追问带 `fromTurn`（派它的那一轮），不再带 `actor`；子任务那一轮的授权身份取它的参与者，由 api-authority 的 `originTurnOf` 从消息算出。不在入站回合里派的（编排的工具节点、mcp-server）照旧带 `actor`、不带 `fromTurn`。

### 触及只按这一轮的主体，删掉污点与来源记录（@aalis/api-reach、@aalis/plugin-reach）

- api-reach 的 `ReachInput` 删掉 `roomClass`、`tainted`、`othersContent`：上限只按主体，主体是 owner 的一轮有本地效果，不看会话的受众。`ReachPrincipal` 删掉 `{ subtaskOf }`：子任务不再与父会话实时的触及取较小值，它的主体由权限服务的 `principalOf` 判（类别随派它的那一轮，参与者按这次调用的）。`LocalReach` 删掉 `tainted`、`othersContent`、`skills`；`ReachAskReason` 删掉 `outbound`；`SandboxPolicy` 删掉 `provenanceDeny`，`sandboxPolicyOf` 不再因污点断网、拒写技能目录；`ReachCredential` 删掉 `tainted` 与 `noteWrite`；`ReachService` 删掉 `markTainted` 与 `provenanceOf`，类型 `ProvenanceRecord` 删掉。
- plugin-reach 不再用存储服务（删掉必需依赖 `storage` 与 `@aalis/api-storage`），不再读写插件数据里的 `reach/provenance.json`。没有本地效果时回给模型的话改为「这一轮不只有 owner 的话，没有本地效果」。
- plugin-reach 的凭据交出的沙箱环境（`processEnv('sandbox')`）是完整的登录环境，不再按名字或值猜凭据：名字像凭据的变量（含 `TOKEN`、`SECRET`、`PASSWORD`、`CREDENTIAL` 等，或按 `_` 分段有 `KEY`、`PASS`、`AUTH` 等一段的）、值里带密码的网址与密码管理器的会话令牌照样带上（此前去掉）；没有本地效果的凭据不交环境，拿得到它的只有主体是 owner 的一轮。只去掉 `AALIS_*` 与 `SSH_AUTH_SOCK`。登录环境里原有的 git 命令行配置（`GIT_CONFIG_COUNT` 与各组、`GIT_CONFIG_PARAMETERS`）照留，沙箱注入的几项接在原有的那组后面编号（此前整组去掉、注入的从 0 编号）。

### 取别的会话的媒体按同一规则，本机文件按主体（@aalis/api-media、@aalis/plugin-image-sender、@aalis/plugin-media）

- `send_attachment` 的 `storage_uri` 与 `analyze_image` 的存储地址按目标分三类判能不能取，过不了的不读文件，存在与否都回同一句：
  - 目录名只对应本会话树里的会话的媒体目录（`data:/{images,audios,videos,files}/<会话目录>/`、`tmp:/browser/<会话目录>/`）里的，与调用所在会话历史里系统记下的会话媒体：能取。
  - 别的会话的媒体：按目录名反查出会话，带这次调用的授权身份过会话管理的取用规则（与读历史的工具同一条，见「取别的会话的东西一条规则」一节）。目录名撞车时（只差大小写的会话 id 也算）本会话树以外的每个会话都要过，与本会话树的目录撞上的也一样；反查不到会话（会话已删）与会话管理不在时取不到。
  - 不属于任何会话的本机文件（工作区、白纸成品、下载等）：只在这一轮的主体是 owner 时能取（owner 亲手那一轮，含它的续做与她那一轮派的子任务，在群里也一样），或授权身份是 owner、所在会话里没有别人（她自己会话里的定时任务、按她跑的编排、mcp-server 的调用）。调用所在会话历史里记过的本机文件也一样：按地址取到的是此刻的内容，不一定是当初收发的那份。

  过不了时回给模型的话是「这个文件不在这一轮能取的范围里：…」（`analyze_image` 是「这张图不在这一轮能看的范围里：…」），说明两类规则。
- 她回复里存储地址的媒体标记过同一份判据，按回复所在的那一轮判，见「通道层：回合开始的钩子与按回合认消息」一节。
- api-media 新导出这份判据：`mediaScopeOf(call, services)` 交出一次调用的判定，`call` 是 `MediaScopeCall`（`sessionId`、`platform?`、必填的 `participants`、`inbound?`）加取用判定 `approveFor`（同工具调用上下文的）：工具交它的工具调用上下文，逐个参与者判；没有可挂审批的调用的（回复里的标记）交只按一个授权身份判的（第一方取 api-tools 的 `actingIdentity`）。两个工具与回复里的标记都用它。底下是 `mediaInScope(target, call, deps)`（`deps` 是 `MediaScopeDeps`，别的会话的取用判定 `take` 与本机文件判定 `local` 由调用方给）与本机文件判法 `localFileInScope(call, deps)`（`deps` 是 `LocalFileDeps`；非人回合的条款只认唯一的参与者是 owner）；另导出把地址规整成可比形态的 `mediaRef`（网址与存储地址，其余没有）与取历史里系统记下的媒体引用的 `historyMediaRefs`。api-media 新加 api-authority（只用它的类型）、api-session-manager 与 api-storage 的依赖。

### 审批推到 owner 的 IM 私聊，改动照给，在场一条规则（新包 @aalis/plugin-chat-approval；@aalis/api-approval、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-cli、@aalis/plugin-webui-client、@aalis/create-aalis）

- 审批卡的改动一律照给：api-approval 的 `ApprovalFacts.diff.patch` 与 api-session-protocol 审批对象的 `facts.diff.patch` 改为必有，审批服务不再按路径（`.env`、私钥、凭据文件等）或内容（令牌前缀、「密钥名 = 值」等）猜密钥、整段不给。改 `.env`、内容像密钥的改动，WebUI、终端与 IM 私聊的卡上都逐字显示，审计里也有。
- api-approval 的 `ApprovalSurface.attend` 与 `SurfaceBinding.attend` 加可选的第三个参数 `scope`（新导出的类型 `AttendScope`，`{ selfId?, window? }`）：给了的接入只覆盖限定的那些审批，只因它们算在场、只收和只能应答它们。给 `window`（群窗口的根会话 id）的覆盖根会话就是这个窗口的（连同它的子会话）、不是只有 owner 能批的；不给 `window` 的（IM 私聊）覆盖只有 owner 能批的、这一轮的参与者里有接入的身份、且所在会话的根会话的机器人账号（`originChat.selfId`）就是 `selfId` 的。不给 `scope` 的覆盖全部。审批服务按它判推给谁、算谁在场、认谁的应答。
- 推给审批面客户端、还没结的审批让它一直算在场：终端推出卡之后不再按键，卡照样等到结算或满 300 秒（此前到最近一次按键满 10 分钟就进 30 秒宽限，按没人在场结算）。客户端上报离开时，推给它、还没结的对它算没收到，报某一张没送到时只这一张算没收到；再报在场时同一张再推一次：WebUI 页面转到后台再回来时会再收到同一张（按 id 收，不重复）；同一张审批可能对同一个客户端推出不止一次。
- plugin-chat-approval（新包，聊天审批）：每个（owner 的 IM 身份，机器人账号）一份接入。她与这个账号的私聊是会话管理里这个账号下、出生平台的适配器明确声明为一对一、对端就是她的根会话；有这样的私聊才建接入，没有就等她私聊这个账号之后。机器人账号登记成 owner、实现端又上报了机器人自己发的消息时，那个身份没有这样的私聊：那条消息不算她在场，也不能应答。她经这个账号亲手说话（私聊或群里，点没点名都算）即在场，接入随之建起；审批服务说她已不在场时撤掉（默认实现：10 分钟内没说话、推给她的都已结），再说话时重建。她经这个账号发起的、只有她能批的审批，在私聊里、在群里都推到这个私聊，不发进群（群里的参与者审批见「通道层：群里的审批消息」一节）；卡上总有一行来源，写群或私聊与窗口 id，会话名只作附注；子会话里的审批在来源一行之后另有一行「子任务：…」，写根会话以下各级子会话的标题。应答只认在这个私聊里引用审批消息、正文是应答词的回复（回复开头客户端自动插的对机器人账号的 @ 不算正文）：「同意」「approve」为批准，「拒绝」「deny」开头为拒绝，后面是原因，不论长短、原样转给模型；没引用审批消息的（私聊与群里一样）与引用了但不是应答词的都当普通消息交给这一轮，不回提示。一张卡确定没送达（网关不在、没有适配器接手、投递失败）时只这一张对她算没收到，同一处已经送达的别的卡照旧等着；WebUI 或终端在场就照常在那里等，否则按 30 秒宽限结算，其间她再说话，没送达的那张重发、送达过的不再发；过期那一行只发给送达过的。投递结果未知（适配器报未确认，或等满时限没等到回执）的按可能已经送达处理，不算没收到、不补推，同一张不会出现两次。从 WebUI 往她的私聊或群里插话发起的审批不推到 IM。
- create-aalis 的 standard 档装 plugin-chat-approval，没选 IM 平台时它不接入。

### 通道层：多人的一轮逐动作审批（@aalis/api-tools、@aalis/api-authority、@aalis/api-approval、@aalis/api-session-protocol、@aalis/api-agent、@aalis/plugin-authority、@aalis/plugin-tools、@aalis/plugin-agent、@aalis/plugin-commands、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-subtask、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-paper、@aalis/plugin-mcp-server、@aalis/plugin-tool-session、@aalis/plugin-tool-onebot、@aalis/plugin-memory-history、@aalis/plugin-image-sender、@aalis/plugin-media）

- api-tools 的 `ToolCallContext` 删掉 `actor`，加必填的 `participants`（这一轮的参与者，即授权身份；不在入站回合里的调用方填它自己的身份，没有身份的填一个无主体）与必填的 `approveFor(check)`（取用判定：按参与者与等级裁决同一条三分，都过放行，有人过不了时发一道参与者审批，都过不了回原因；执行器给每次调用一份；参与者为空的不跑判定、直接拒绝，回「这一轮的参与者里没有人能做这件事」，守卫不在或调用不在回合里时也一样）。`userId` 只在这一轮各条输入的发言者相同时有。`ToolService.execute` 与 api-agent 的 `agent:tool:before`、`agent:tool:after` 的 `toolCallContext` 改收新类型 `ToolCallRequest`（不含 `approveFor`）。新导出 `actingIdentity(ctx)`：参与者只有一个时是他，有几个时是无主体。
- api-authority 的 `ExecutionGuardContext` 删掉 `actor`，加必填的 `participants` 与可选的 `check`（取用判定）；`OriginTurn` 随之带 `participants`、不带 `actor`。`ExecutionGuard` 的返回从 `string | null` 改成新导出的 `Verdict`：`{ ok: true; by? }`（`by` 是批的人，经审批放行才有）或 `{ ok: false; reason }`（`reason` 可以是文字对象）；另新导出 `sameParticipant`。新导出的 `originTurnOf(inputs, isOwner?)` 由一轮的输入拼这一轮：参与者是各条输入的授权身份（`actor ?? 发言者`，带 `fromTurn` 的取它的参与者），按身份去重，owner 的各个身份算一个；发言者只在各条相同时有，缺省时取 `fromTurn` 的；`inbound.messageId` 取最近一条输入的。第一方 agent 用它填工具调用上下文。
- 执行守卫对每个参与者各裁决一次：都能做照常执行；有人做不了的这一个调用要一道参与者审批，凡自己就能做这个动作的人都能批；都做不了照旧拒，几位参与者时拒绝语是「这一轮的参与者里没有人能做这件事」。要 owner 确认的与参与者审批合成一张，只有 owner 能批；免确认（`confirmOverrides` 的 `'off'`、受信来源、`restrictedPolicy` 白名单）只在参与者都是 owner 时生效。经审批放行的调用按批的人执行：交给处理函数的与转后台登记的上下文里参与者换成他，结束通知、派出的子任务与建的定时任务随之按他。
- api-approval 的 `ApprovalRequest` 加必填的 `canAnswer(who)` 与 `ownerOnly`；结算来源 `owner` 改名 `answer`，`ApprovalSettlement` 加 `by`（应答人），`ApprovalOutcome` 批准的一支带 `by`。审批服务推给谁、算谁在场、认谁的应答改为「接入的身份能批这一张（`canAnswer`）且接入覆盖它（`AttendScope`，见「审批推到 owner 的 IM 私聊，改动照给，在场一条规则」一节）」；能不能产生改为「类别为人亲手且参与者里有人能批」；应答已结的回 `approval-settled`，不覆盖的回 `not-found`，覆盖而不能批的回 `forbidden`，原因文字从「应答人不是 owner」改为「应答人不能批这一张」。
- api-session-protocol 的审批结算（工具卡的 `settlement` 与 `approval/settled`）来源 `owner` 改名 `answer`，加 `by`（应答人，说话人的写法：平台、账号、是不是 owner）。WebUI 工具卡的结算句对不是 owner 批的、拒的写出是谁（「已批准 · <账号> · 10:32」）。
- 几个人的一轮取别的会话的东西（`send_attachment`、`analyze_image`、`session_get_history`、`onebot_get_session_history`、`onebot_get_msg`）逐个参与者过会话管理的规则：某个参与者自己私聊里的、别人过不了的发一道参与者审批，由他本人批；`recent_messages` 不带谁自己的私聊里的东西。不属于任何会话的本机文件在 owner 与别人同在的一轮里要 owner 批，没有 owner 参与的一轮取不到。
- 要记一个人的按 `actingIdentity`：定时任务的创建者、编排的定义者与 `workflow_run` 的调用者，几个人都能做、没经审批的一轮按匿名；白纸交任务与取消在这样的一轮被拒，拒绝语改为「这一轮没有单一的发起人，不能交任务或取消任务」（没有人的注入也是这句，此前是「这一回合没有发起人」）。编排的工具调用上下文的唯一参与者是运行身份（匿名时是无主体），mcp-server 的是 `mcp:mcp-client`。
- plugin-authority 的拒绝语「需要 owner 批准，但审批服务不在」改为「需要批准，但审批服务不在」。

### 通道层：回合开始的钩子与按回合认消息（@aalis/api-agent、@aalis/api-message-archive、@aalis/schema-message、@aalis/plugin-agent、@aalis/plugin-message-archive、@aalis/plugin-checkpoint、@aalis/plugin-image-sender、@aalis/plugin-subtask、@aalis/plugin-persona、@aalis/plugin-session-manager、@aalis/plugin-session-server、@aalis/plugin-memory-summary、@aalis/plugin-memory-vector、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-adapter-onebot、@aalis/plugin-file-reader、@aalis/plugin-media、@aalis/plugin-publish-review）

- api-agent：`agent:input:before` 改为每条输入一次，data 只有 `{ message }`（去掉 `turnId` 与 `metadata`），不调 `next` 即丢掉这条，`next` 在这条落定时返回；预处理器照旧挂在它上面。新增 `agent:turn:before`（`{ turnId, sessionId, inputs }`，一轮开始，`next` 之后是这一轮的全部，不调 `next` 即这一轮不跑、输入不归档、不发 `agent:turn:after`）与类型 `TurnInput`（`message`，归档之后带 `archived`）。`agent:turn:after` 用 `inputs` 取代 `message`、去掉 `metadata`；`agent:llm:before`、`agent:reply:before` 去掉 `userId` 与 `triggerType`；`PromptContributionView` 用 `inputs` 取代 `userId` 与 `triggerType`。实现者多一条约定：输入在进入一轮时经 message-archive 归档，`archiveIncoming` 带回合 id 与进入方式。
- api-message-archive：`archiveIncoming` 多一个可选的回合参数 `{ turnId, entry: 'opened' | 'joined' }`，存档记成元数据的 `TurnId` 与新登记的 `TurnEntry`（schema-message）。进了一轮的输入因此带回合 id。
- 连对话回滚（plugin-checkpoint）只删这一轮的消息：提交时只记时间窗里回合 id 是这一轮的（输入、工具调用组、回复、子任务合成的回报、带回合 id 的出站记录与投递失败记录）。这一轮进行期间同一会话里别的来源的输入、别的回合的产出与别人的消息不再被连带删掉。
- 她回复里存储地址的媒体标记（plugin-image-sender）与 `send_attachment` 同一份判据，按回复所在那一轮的授权身份判（几个人的一轮不带授权身份）：「读别人的私聊」关着（默认）时，别人私聊里的图的标记不转成附件，在 owner 自己的私聊里也一样；本机文件的标记只在主体是 owner 的一轮（或 owner 授权的自动运行且会话里没有别人）转，owner 在群里亲手那一轮也转；认不出这一轮的出站（不是回合里的回复）不带授权身份判。
- 子任务自动完成时在子会话历史里合成的 `report_to_parent` 两条带这一轮的回合 id，WebUI 子会话的历史里它们并进那一轮。
- 向量记忆的检索词改取这一轮输入归档的正文（带发送者前缀与附件描述），不再取发给模型的那条去掉时间标签的正文；这一轮的输入都没有归档（没装存档插件、空闲开话题）时不检索。
- onebot 的事件提示（戳一戳、群文件上传）按这一轮各条输入自带的事件种类（`noticeType`）给，不再按正文开头认：发起者昵称里带「]」时也给，群友打出的像事件的文字不再给。
- plugin-file-reader 的「本轮新上传」按这一轮各条输入附件里本插件写下的文件引用认，不再按正文里的「[文件:」与 ID 认：正文里手写的文件描述不算新上传；这一轮的文件处理失败、没有引用时注入的是历史清单（此前不注入）。

### 通道层：新消息不打断在跑的一轮（@aalis/api-agent、@aalis/schema-message、@aalis/api-gateway、@aalis/api-workflow、@aalis/api-session-manager、@aalis/plugin-agent、@aalis/plugin-commands、@aalis/plugin-gateway、@aalis/plugin-flow-control、@aalis/plugin-session-server、@aalis/plugin-workflow、@aalis/plugin-subtask、@aalis/plugin-trigger-policy、@aalis/plugin-trigger-laya、@aalis/plugin-persona、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-memory-vector、@aalis/plugin-media、@aalis/plugin-session-manager）

- 新消息不再中止在跑的一轮。每个会话同一时刻最多一轮：真人消息叠进由真人消息开的、在跑的一轮（每次调用模型之前，第一次与每批工具之后都算），她已经在写最后的回复时才到的排到下一轮另回一条；带来源的注入（定时任务、宿主通知、编排节点、白纸与作品通知、好友申请、空闲开话题、子任务的派发与追问）各自成一轮，排在在跑的一轮之后，注入那一轮在跑时来的真人消息排在它之后。一轮结束后队首是真人消息时，排着的真人消息一起开下一轮，前面告诉她「下面几条是你上一轮进行期间到的」，多方房间里这几条全是没点名她的插话时另说「没有需要接的可以不说话」。排着开的那一轮不另过冷却与限速（这些消息到达时已过闸）。叠进来的人从下一批工具起算参与者。
- 输入在进入一轮时归档，消息的时间标注是进入这一轮的时刻；排着、还没进一轮的不在历史里。这一轮的模型、深度思考、工具迭代上限、条数线、工具分组与人设选项在开轮时读一次，一轮进行中改了的下一轮才生效。焦点指引的多方判定改取根会话记下的聊天窗口（owner 从 WebUI 往群里发的话也按群算），按时间与发送者账号逐条列出这一轮被点名的输入（没经触发判定的真人输入也算点名），插进被点名的输入时在它们之前另加一块，前面那块不改。
- 带来源的注入（定时任务、编排、各种通知）不算点名：档案与关系图不再按它带的账号给完整档案与子图（如 onebot 的好友申请、入群申请通知那一轮），它开的一轮也没有焦点指引。用户档案的关系分与关系图的提取只算真人的话（有账号且不带来源）：带来源的注入不加旁观增量与回复增量、不计入两边的提取，也不进关系图的提取窗口；子任务的任务消息不再建出键为 `<平台>:parent:<会话>` 的档案与关系图里的这个人，好友申请、入群申请通知不给申请人加分。
- 读历史时，夹在一组工具调用与它的结果之间的别的消息挪到这组之后，不再整组丢掉：按时间戳读历史的存储（MongoDB、SQLite）里，组写入期间插进来的输入与被触发判定或流控吞掉的群聊会排进组中间，此前她因此忘了做过的调用。
- 这一轮有几条输入时：人设只在各条输入的说话人相同时写说话人事实；档案给每位点名她的发言者完整档案；关系图把几位的子图合在一块，几位时小节标题注明是谁；向量记忆的检索词按先后相接各条输入的归档正文，超过 4000 字从最早的一条丢起，同用户加权取各条输入的发言者；媒体把各条带图的 user 消息都规范化。
- api-agent：`AgentService.abort` 改为必须实现，参数改为 `abort(sessionId, options?)`，选项 `{ turnId?, queued?, reason?, by? }`：只停在跑的一轮，`queued` 为真时连同排队与待插入的一起放掉（不开轮，在那一轮落定之后归档、不带回合 id），`reason` 只进日志，`by` 是停下这一轮的人（与入站的 `actor` 同一形状，不给即没有具体的人，如停机、清历史、删会话、禁言）。`handleMessage` 返回时这条输入已落定，被放掉也算；入口记下这个会话的代号（api-session-manager 的 `generationOf`），交给通道之前（按住期间等着的放开之后）再取一次，变了的放掉、不归档。`agent:turn:before` 的 `inputs` 是活的，插进来的输入追加在末尾、归档的进入方式为 `joined`。`AgentService` 加必须实现的 `clearing(sessionIds, clear, reason?)`：清消息历史的一方（第一方是 `/clear` 与会话管理删会话）把整条清理（`memory:clear` 链连同默认动作；会话管理删会话时交来的先删各级子会话、发 `session:deleted`）交给它，先停下这些会话在跑的一轮、放掉排着的（不归档），按住到清完，实现者自己的 `session:deleted` 监听在这次按住之内被调起、不能等它放开，`reason` 同 `abort` 的只进日志。
- schema-message：`IncomingMessage.source` 不再表示并发隔离（带来源的输入各自成一轮）。
- api-gateway：`ingressMessage` 在这条输入落定时返回（在相位里被挡下，或它所在的一轮结束、它被放掉）。网关在所有入站相位之前给每条入站打到达序号；规则版与 Laya 的判定行、流控与网关的吞噬行、agent 每条输入的去向与回合结束行带 `#序号`，不记正文与昵称。
- api-workflow：`runWorkflow` 的 `caller` 加 `sessionId`（调起这次运行的会话，经 `workflow_run` 调起时有）。编排服务据它让指向这个会话的 agent 节点立即失败：调起它的那一轮在等这次运行，节点的指令要等那一轮结束才能开轮，否则互等到节点超时。
- api-session-manager：`SessionManagerService` 加必须实现的 `generationOf(sessionId)`，这个会话此刻的代号：开始删除时（与让它新来的入站在 `recordInbound` 里等着同一步，同步地，带子会话的先于删子会话）换成这个会话没给过的值，其余时候不变，删过的 id 之后再建档也不换回去，只按相等比；网关交给 agent 之前、agent 交给通道之前据它放掉删除开始之前已收录的旧一代。参考实现按 id 记开始删除的次数，没删过的为 0。
- 停下一轮：停止键只停在跑的一轮，它随即停止收输入，待插入的、排着的与之后到的照常开下一轮；禁言（`setMuted` 时长大于 0；关键词禁言不看说话人的等级）真的停下在跑的一轮，不外发、不落库回复，排着的不开轮；后台页「全部停止」对每个下级会话连同排队项停，只有排着的追问、没有在跑一轮的子会话同样放掉；停机时排着的不开轮；`/clear` 与 `/clear all`（全部会话）清消息历史时经 agent 先停下在跑的一轮、放掉排着的（不记进历史）再跑整条清理，停下到清完之间到的消息等清完再处理，与各插件清理中间件的登记先后无关（plugin-commands 新加 `agent` 的可选依赖），`-t vector` 这类不清消息历史的不停。
- plugin-workflow：agent 节点经网关送达指令（没有网关时节点失败），按自己的异步上下文只认它开的那一轮，同一会话里别的回合的回复不再被当成它的结果；指令在网关相位被吞（禁言、限速）或被放掉时立即失败，不再等满节点超时。`workflow_run` 所在的一轮被停下时不再等这次运行，回已中止，这一轮随即落定；运行不取消，要停它到工作流页「最近运行」里取消。
- plugin-subtask：追问经网关送达（没有网关时 `send_to_subtask` 回错误），排在子任务在跑的一轮之后，不再打断它；那一轮结束时还有没落定的追问，它的回复不交回、不完成，等追问那一轮；还有没落定的追问的子任务，`check_subtask` 与父会话的子任务提醒按进行中报，`wait_subtasks` 不返回。`wait_subtasks` 所在的一轮被停下（停止键、禁言、`/clear` 等）时不再等，回已中止，这一轮随即落定。
- 删除会话（plugin-session-manager 经 agent 的 `clearing` 删）：开始删除时（带子会话的在删子会话之前）就停下这个会话在跑的一轮、放掉排着的（不记进历史），按住到清完。删除开始之后到的同一会话的消息等删除做完再往下走，是新的一代，照常处理，不会回了话又被清掉；删除开始之前已过会话管理收录、删完之后才会进一轮的是删除之前的一代，不再开轮、不记进历史。删带子会话的会话时某个子会话的清理抛错，余下的子会话与这个会话照样删完、清掉数据，做完再交出抛错；此前停在出错的那一处，这个会话与余下的子会话留着。
- plugin-agent：她连着两轮回同一句话时两句都发出、都落库。此前回复与上一条 assistant 消息逐字相同就当作模型卡壳、不发出：两条通知都回「好」、排着开的一轮回了与上一轮相同的话，后一句都发不出去。

### 通道层：群里的审批消息（@aalis/api-approval、@aalis/plugin-session-server、@aalis/plugin-chat-approval）

- api-approval 的 `ApprovalAttendance` 加必须实现的 `present()`：这份接入此刻还算不算在场，由审批服务按它的在场规则判（审批服务不在时为假）。
- api-approval 的 `ApprovalAttendance` 加必须实现的 `undelivered(approvalId)`：推给它的某一张没送到它那里时调，只这一张对它算没收到、它不因这一张算在场，变为在场时补推，推给它的别的审批照旧；`presence(false)` 只表示离开。自己实现审批服务的提供者要实现这个方法（破坏性）。
- plugin-chat-approval 的群窗口接入：每个（群窗口，发言者）一份，他在这个群里亲手说话即在场（没点名、被触发器吞掉的也算），审批服务说他已不在场时撤掉（默认实现：10 分钟内没说话、推给他的都已结），再说话时重建。这个群发起的参与者审批（连同它的子会话里的），群里有能批的人在场时由这个群的机器人账号在群里发一条审批消息，同一张只发一条：先列工具与参数（照审批服务给出的原样显示，不打码；子会话里的在工具那一行之后另有一行「子任务：…」），再写「这一轮里有人自己做不了这件事」，末行写自己就能做这件事的人怎么回复，不写来源一行。群里的人引用它回应答词即算他本人的应答（回复开头 QQ 客户端自动插的对她的 @ 不算正文）：能批的批准或拒绝（拒绝的说明原样转给模型），做不了的回「应答没有生效：应答人不能批这一张」，已结的回「这张已经处理过」；不引用的「同意」、引用了但不是应答词的、带 source 的都当普通消息交给这一轮。只有 owner 能批的（要她确认的，与参与者审批合成的）不发进群，owner 自己在群里的接入也不收。群里那条确定没发出去时，拿着它的接入对这一张报没送到，没有别的在场面就按 30 秒宽限结算，宽限内能批的人再说话即重发；投递结果未知的按可能已经送达处理，不重发。

### 子任务的审批上浮（@aalis/api-approval、@aalis/api-session-protocol、@aalis/api-authority、@aalis/plugin-authority、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-cli、@aalis/plugin-chat-approval）

- api-approval 的 `ApprovalSource` 删掉 `subtask`；`Approval` 加可选的 `chain`（来源链：所在会话在根会话以下时，从根会话往下到它的各级子会话的 id 与标题，不含根会话；标题可以是文字对象）。api-session-protocol 的审批对象加 `chain`，审批结算的来源同删 `subtask`。api-authority 的 `originOf` 让带 `fromTurn` 的子任务也随起它的那一轮；审批服务推出时按会话树填 `chain`。
- 子任务里需要审批的调用不再一律拒：类别按派它的那一轮，人亲手那一轮派的能产生审批，与主会话同一条规则，批过的按批的人执行。推送按根会话：要 owner 确认的推到她的 WebUI、终端与 IM 私聊（她用这个机器人账号派的），几个人派出的子任务里有人自己做不了的动作，参与者审批发在父会话所在的群里。定时任务、编排、mcp-server 派的子任务照旧拒，回「这一轮里没有 owner 的话」那句；给模型的「子任务里需要确认的操作不会转给 owner」那句不再出现。
- 审批的频率上限按根会话算、按种类分开：只有 owner 能批的与参与者审批，根会话连同各级子会话 10 分钟内各 10 张（此前按会话各算各的）；群里别人的参与者审批用满了，owner 在这个群里要她确认的照常推出。超出时回给模型的话写「这个会话树」。
- 会话协议的会话摘要 `attention` 与房间组的 `attention` 按子树算：子会话在等审批时，父会话也标需要我处理，「我的」区排在最前，房间的组计一个需要处理。WebUI「后台」标签与运行状况「正在运行」里，在等审批的子会话写「等你批准」。
- 终端的审批卡在子会话里的事实之前多一行「子任务」，写各级标题。
- WebUI 工具卡的结算原因「子任务里的审批不转交」删掉；旧存档里这样结算的工具卡，刷新后显示为失败、不带结算句。

### 通道层：硬裁剪按 token 成段丢历史（@aalis/plugin-agent）

- 发给模型的历史超过它的可用量时一次丢掉一大段：单位是裁剪预算的四分之一，历史可用量是预算减去头部（人设、技能、摘要等）再减一个单位，超出时从最早的一条起丢到累计达到整数个单位的那一条，切在工具调用组中间时整组丢；之后照常累积到又多出一个单位再丢一段。切点只由头部与历史定，不看本轮多大：历史超过可用量之后，本轮很小、整份请求放得下时也照样丢这一段，用量事件的 `trimmed` 为真，摘要插件的压缩因此可能早一点到来。两次丢弃之间发给模型的开头逐字不变，服务商的前缀缓存照常命中。此前超出预算之后每轮逐条删最旧的消息，开头每轮都变。
- 注入的 system 块（头部的技能、摘要等，以及本轮的材料与提示）不再先按比例缩短：历史丢完仍超预算时才按 `memoryTokenBudget` 缩，仍超时删。历史里的旧工具结果不再截短、思考内容不再缩、旧工具调用组不再压成摘要，超了随历史整段丢；本轮较早的工具结果、思考内容与工具调用组照旧截短、压成摘要。最后一组工具调用不再与它们一起截短（此前它过长的结果与思考内容同样先截，末条结果除外），见下一条。
- 本轮的输入一条不删：开轮的与插进来的用户消息，宿主通知、代发任务与空闲开话题那一轮的指令块（此前只保护最后一条用户消息）。本轮超过一个单位时历史接着按单位丢，丢完仍超才动头部；最后一组工具调用本身就超预算时（几个并行的大结果、很长的思考内容），最后手段截短它里面过长的结果与思考内容，末条结果也在内（此前末条结果从不截短，它本身超预算时请求超窗发出）。

### 通道层：/stop（@aalis/plugin-agent、@aalis/plugin-commands、@aalis/plugin-workflow、@aalis/plugin-paper）

- plugin-agent 新加指令 `/stop`：停下本会话在跑的一轮，同停止键，排着的照常开下一轮。不看等级：这一轮的参与者（进了这一轮的各条输入算出的那几位：真人的话是说话的人，后台任务结束通知与子任务开的一轮是起它的那一轮的参与者，定时任务开的一轮是建它的人；排队与待插入的不算）和 owner 能停，别人回「只有参与这一轮的人和 owner 能停」，没有在跑的一轮回「没有在跑的一轮」。WebUI、终端与各 IM 平台同一条指令，终端此前没有停下一轮的入口。
- plugin-commands：群里 @ 她或引用她的消息发指令、回意图确认时，开头那个对她的 @（QQ 客户端自动插的，适配器写下的 `<at self>` 标记）不算正文：指令照常执行，回的 `y` 照常算确认，私聊同样；此前指令当普通消息交给她，`/clear` 等都没执行，引用她「确认执行 /clear 吗？」那条回的 `y` 按取消。
- plugin-workflow：工作流页「最近运行」表里在跑的运行多一个「取消运行」（确认框）：点了之后这次运行停下、照常收尾，记录留在表里，状态为「已取消」，agent 节点已派发的那一轮在它的会话里照常跑完；已结束的运行没有这个按钮，运行已经结束时点了回「这次运行已经结束」。表里列最近 50 次，更早而还在跑的接在后面（此前只列最近 50 次）。此前停止编排运行只有工作流服务的 `cancelRun`，页面与工具里没有入口。
- plugin-workflow：运行历史超过 `maxRuns` 时只裁最旧的已结束的运行，在跑的留着、收尾时照常更新（此前按先后裁，在跑的被裁掉之后到收尾之前不在运行历史里）。进程没有正常退出（崩溃、被强行结束）时还在跑的运行，下次载入运行历史时改成「已取消」，与停机时被打断的同一状态，错误写「进程退出时中断」，用时写「—」，`workflow_get_runs` 不带 `durationMs`，节点里在跑的记失败、等着的记跳过（此前一直停在「运行中」，用时一直在涨）。工作流页概况的「24 小时失败」只数失败的，不再算上已取消的。
- plugin-paper：白纸页任务表与群会话面板里的行动作「取消」改名「取消任务」，确认框里确认的按钮与关掉框的「返回」不再同名。

### 通道层：时间线（@aalis/schema-message、@aalis/api-session-protocol、@aalis/api-agent、@aalis/plugin-agent、@aalis/plugin-message-archive、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-memory-summary）

- api-session-protocol：`turn` 条目的 `by` 换成 `source`（这一轮的来源，真人消息开的没有）；回合条目在这一轮开始时推出，这一轮的输入随后带着同一个 `turnId` 并进来。历史里也有 `turn` 条目，由回合记录还原，带结局与来源。提问与通知加 `entry`（开轮的 `opened`、插进来的 `joined`）与 `addressed`（被点名为 true，多方房间里的插话为 false）；进了一轮的提问与通知带这一轮的 `turnId`。新增 `queue` 条目：这个会话排着、还没进一轮的输入，每个会话一条、整份替换。
- api-agent：实现者的约定多一项：每一轮在 `agent:turn:after` 之前写一条回合记录（结局与来源，登记的键 `TurnRecord`），记在最后落库的那条回复上，没有落库回复的一轮另落一条只带回合 id 与它的事件标记，不写的 agent，历史里没有这一轮的结局。新增事件 `agent:queue`（这个会话排着与待插入、还没进一轮的全部输入，按入队先后），输入入队、进了一轮、被放掉时由 agent 发，不发的 agent，输入框上方列不出排着的消息。
- plugin-agent：没有落库回复的一轮（静默、中止、出错）在存档里多一条只带回合记录的事件标记（`role: 'system'`、`kind: 'event-marker'`、正文为空，不进模型、不进摘要），连对话回滚随这一轮删；自己读存档的插件会读到它。
- WebUI 时间线：进了一轮的提问与通知在这一轮的段里，被点名或插话开了这一轮的下面写「开了这一轮 · 被点名」或「开了这一轮 · 插话」，插进来的写「并入这一轮」，通知（如群里有人戳她）同样写；别的开轮不写（如 WebUI 与终端会话、默认设置下私聊里的提问，定时任务与宿主通知开的一轮）；没有输入的一轮（空闲开话题）段首写「来自 idle-trigger」。结局写在这一轮最后一段的末尾，什么都没做就停下或没回的一轮，结局紧跟在它的消息下面；刷新之后「没有回复」「已停止」「这一轮出错了」照样在（此前刷新就不见了）。「N 轮没有回复」合并时被并掉的几轮的输入照常显示。连对话回滚放回输入框的是这一轮 owner 的各条输入（空行连起来），此前是这一轮之前的那一条。排着、还没进一轮的消息列在输入框上方，进了一轮移进时间线。回合在跑时重连，这一轮的条目（插进来的输入也在其中）与这期间别人说的话按出现的先后排，与当时实时看到的一样（此前这一轮的条目一律排在最后）。房间里被停下的一轮说过的话写「没有发出：这一轮已停止」（此前「没有发出：回合已中止」）。
- 工具调用组里夹进别的消息时（按时间戳读历史的存储，见「通道层：新消息不打断在跑的一轮」一节「读历史时」一条）：会话页的工具卡照常带着结果（此前显示为已停止、没有结果），翻页不拆开这一组；记忆摘要把这一组当一个完整的单位，能原样保留，夹进来的另成一个。
- 一轮里夹着并入的输入或先记进存档的附件时，刷新后的历史里这一轮的话与工具卡各出一次，翻页不从一轮中间开始。此前一轮里第二次及以后的工具调用发出的附件先于这组工具调用记进存档时，刷新后这一轮前半段的话与工具卡再出一遍，留下的工具卡没有审批结算与结果的元数据。

### 通道层：按条数读历史只数对话消息（@aalis/api-memory、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-memory-vector）

- api-memory（给记忆后端的实现者）：按条数的 `getHistory(sessionId, limit)` 只数对话消息，schema-message 的 `CONTROL_KINDS`（回合记录、压缩分隔线、指令的回复这类事件标记）不占条数：读出第 `limit + 1` 新的那条对话消息之后的全部活跃消息，夹在其间的标记一并带回，对话消息不超过 `limit` 条时是全部活跃消息，`limit` 为 0 时为空。按旧口径（事件标记占条数）实现的记忆后端上，agent 的条数线、按条数的压缩与按条数读历史的插件都被标记占去名额；其中没实现 `getFullHistory` 的，会话页翻历史还会提前到头，更早的翻不出来。
- 按条数读历史的插件（用户档案与关系图的提取窗口、识图时带的前文、会话标题等）随之只数对话消息，压缩分隔线这类事件标记不再占名额，多带真实消息。
- plugin-memory-vector：命中点前后 N 条的扩窗不算事件标记，标记不再占名额。

### 回复定稿与历史（@aalis/plugin-persona、@aalis/plugin-agent、@aalis/util-text-normalize）

- plugin-persona：人设卡没有 `outputFormat` 时回复照原样发出，以 `{` 开头的不再解包：她写出来的 JSON（比如别人要一个接口返回示例）不再只剩其中一个字段。
- plugin-persona：结构化输出只认卡上声明的回复字段。模型把回复字段写错名或漏写时，不再拿 `response`、`reply` 等别名或唯一的字符串字段（如心情）顶上当回复发出，改为按格式重试（次数照 `outputFormatRetries`），仍不对就不发。
- plugin-agent：交给模型的历史里她的回复一律取可见正文（元数据的 `VisibleContent`），不再是结构化输出的整串信封：关掉结构化输出或换成纯文本人设之后，她不再照着历史里的信封回 JSON；开着结构化输出的会话里，格式只靠系统提示里的格式说明与校验重试。落库照旧存信封原文。`token:request` 的用量快照与真实回合同一个读法：不完整的工具调用组不交，用户消息带时间标注。
- plugin-agent：回复不再改写表格分隔行：「带竖线的一行、下一行是 `---`」在 QQ 等平台照原样发出，历史里也是原文；WebUI 渲染时照旧修，显示不变。
- plugin-agent：落库的时间线与正文同一份净化，刷新后的 WebUI 历史里不再出现漏进正文的工具调用标记；回复还在输出时的实时显示照旧。
- util-text-normalize：`normalizeAssistantContent` 删除，它做的两步分别是导出的 `stripLeakedSpecialTokens`（剥漏出的协议标记）与 `fixGfmTables`（修表格）。

### 内部注入与存档（@aalis/schema-message、@aalis/api-message-archive、@aalis/plugin-message-archive、@aalis/plugin-memory-vector、@aalis/plugin-agent、@aalis/plugin-flow-control、@aalis/plugin-adapter-onebot）

- api-message-archive：`archiveIncoming` 对空闲开话题的提示（`triggerType: 'idle'`）回 `undefined`，不落档、不发 `inbound:message:archived`，返回类型改为 `Promise<ArchiveIncomingResult | undefined>`。agent 与 flow-control 不再按来源名字 `idle-trigger` 自己挡，空闲提示落不落档只由 `archiveIncoming` 定：换了来源名的同样不落档，对它不回 `undefined` 的存档实现照样落档。
- schema-message：存档元数据登记 `SenderLabel`（归档文本发送者前缀里的标签，只在加了前缀时写）与 `Mentions`（发言人自己写的话 @ 的账号，键名照旧是 `mentions`）；新增 `stripSenderPrefix(content, label)` 与 `extractMentions(text)`。`WellKnownKinds` 加 `IdlePrompt`（`'idle-prompt'`，空闲开话题的提示交给模型时那条指令块的 `injector`），`DIRECTIVE_KINDS` 随之多这一项。
- plugin-message-archive：归档的 `Mentions` 只记发言人自己写的 @：引用的消息里别人 @ 的人不再算成这条消息 @ 了谁。
- plugin-memory-vector：带 `source` 的入站一律不收录，好友申请、入群申请这类合成的系统通知不再作为申请人的发言进向量记忆、之后被检索回来。入站条目的被 @ 的人取存档的 `Mentions`。召回片段只按存档记下的 `SenderLabel` 去掉发送者前缀，正文本身以「[xx]: 」开头的消息不再被吞掉开头；此前归档的消息没有这个标签，召回片段里照原样带着「[昵称(账号)]: 」。
- plugin-agent：空闲开话题的提示以 system 指令块交给模型（`metadata.injector` 为 `idle-prompt`），照常带时间与会话环境，不再当成有人这样对她说话。
- plugin-adapter-onebot：撤回通知的摘录与引用反查按存档记下的标签去掉发送者前缀，撤回摘录里正文本身以「[xx]: 」开头的不再被剥。此前归档的消息没有这个标签，摘录与引用照原样带前缀。

### 模型插件出口（@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-embedding-ollama、@aalis/plugin-asr-openai、@aalis/plugin-okx-trading、@aalis/plugin-remote-agent-cursor、@aalis/plugin-maimai、@aalis/plugin-trigger-laya）

- plugin-llm-openai、plugin-llm-deepseek：400 照上游原话报（状态码加上游的说明），不再按响应体里的关键词（`content_filter` 等）改说成「拒绝了此次请求（内容安全策略），请尝试换一个话题或缩短上下文」，参数错误也不再被说成内容审查。上游说明多半是英文，如 DeepSeek 的内容审查显示为 `Content Exists Risk`。
- plugin-llm-ollama：带音频的请求失败时只报上游原话，不再另起一行附「[诊断] …请改用明确支持音频的模型」。音频只收 data URL 写明是 wav 或 mp3 的（含 `x-wav`、`wave`、`mpeg` 这类别名，类型后可带参数），Ollama 的兼容接口只认这两种；别的类型（如 ogg、m4a、flac）与不是 data URL 的音频（本地路径、链接、不带前缀的 base64）在发请求前报错、写明是哪种，不再照发或当 wav 发。
- plugin-llm-ollama：发了 `think` 的请求（报告了思考能力的模型，档位开或关）正文照原样交出，正文里字面写出的 `<think>` 与之后的内容不再被挪进思考；没发 `think` 的照旧按标签解析；带音频的请求走兼容接口时同一条规则，没有思考档位的模型正文里的 `<think>` 也按标签分进思考（此前这条路径一律不解析）。
- 对话、向量化与转写插件（plugin-llm-openai、plugin-llm-deepseek、plugin-llm-ollama、plugin-embedding-openai、plugin-embedding-ollama、plugin-asr-openai）与 plugin-okx-trading、plugin-remote-agent-cursor、plugin-maimai 的 `baseUrl`，plugin-trigger-laya 的侧车地址 `endpoint`：带查询串或片段（`?` 或 `#`）时读配置就报错，实例转为出错。插件在这些地址后面拼路径，这种配置拼出来的请求地址是坏的；plugin-maimai 此前把查询串与片段静默丢掉，plugin-trigger-laya 此前拒绝带查询串或片段的（报「endpoint 须为 HTTP 地址」）、放过末尾单个 `?` 或 `#`。
- plugin-llm-deepseek：服务端没给 `tool_calls` 时，不再把正文里漏出的工具调用标记（DSML）解析成调用去执行：流式只交出标记之前的文字（可能为空），非流式去掉标记块、其余正文照留，都记一条 warn。
- plugin-llm-deepseek：排在历史之后、转成 `user` 的 system 块一律以「[系统提示]」开头；以「[」开头的（JSON 数组、Markdown 链接、自带「[系统通知]」这类标记的）也补。

### onebot 动作与工具结局（@aalis/schema-message、@aalis/plugin-adapter-onebot、@aalis/plugin-tool-onebot、@aalis/plugin-tools、@aalis/plugin-session-server）

- plugin-adapter-onebot：发送失败不再自动重发。超时或回执前断线的报「结果未知，可能已经执行」，投递结果带 `unconfirmed`（同一条里另有确定没发出的部分时也带，此前只在失败全部是上传超时时带；发起方据此按结果未知处理、不整条重发），上传超时与发消息超时同一句说法：「已发出但没等到确认，结果未知，可能已经送达，不要重发：<消息（第 K 条）或文件 名>」，群里不再因超时出现同一句两三遍。实现端回失败的按确定失败报，报错带动作名、返回码与实现端原话（「OneBot action <名> 失败（retcode=<码>）：<原话>」），返回码是协议的「不支持该动作」时（v11 取 NapCat 的 1404，v12 是 10002）另带 `unsupported: true`。
- plugin-adapter-onebot：正文各条与附件的消息段逐条发，一条没发成就停、后面的不发，上传的文件照常各自上传；停在中途时前面已经发出的，投递结果带 `sentPieces`（schema-message 的 `OutboundDeliveryResult` 失败分支新加的可选字段，存档元数据登记同一个数 `SentPieces`），原因只写停下那一条的原话，给她的投递回报写明前几条已经发出、不要整条重发（停在最后一条、这一条结果未知时同样），另有附件或文件没送达的另说一句；plugin-session-server 据此在时间线与历史里写「只发出了前 K 条：<原因>」，不再写「没有发出：平台没收下」。送达快照只带已发出的附件，存档据此只记这几张。投递结果的原因不再以「附件或消息未获完整发送确认：」开头。
- plugin-session-server：结果未知的回复（投递结果带 `unconfirmed`；历史里按投递失败记录上结果未知的名单，存档元数据登记 `Unconfirmed`）在时间线与历史里写「可能已经发出，没等到平台确认：<原因>」，不再写「没有发出：平台没收下」。
- plugin-adapter-onebot：合并转发只按 v11 标准的参数名 `id` 调 `get_forward_msg`，不再依次换 `message_id`、`res_id`、`m_resid` 重试：读不出时最多等 30 秒（此前最坏 2 分钟），工具报实现端原话。入站展开时拉不到的不缓存展开结果（只记收到它的会话），信封写「拉取失败」与实现端原话，之后 `onebot_get_forward_msg` 照常重新拉（此前拉取失败的结果缓存 7 天，工具回成功文字）。缓存命中时重建的信封与工具结果带上截断标志，`onebot_get_forward_msg` 的头一行注明已截断。
- plugin-adapter-onebot：`getSelfIdentity()` 不给会话时，本实例恰好一个已知账号才回它，不再取第一个在线账号；给了认不出的会话时不回。
- plugin-adapter-onebot：非契约扩展 `handleFriendRequest(selfId, userId, approve, remark?)`、`handleGroupRequest(selfId, subType, userId, groupId, approve, reason?)` 多了账号与申请类型参数，没有这条申请（可能已处理）、类型对不上或连接不可用时抛错。待处理的申请按账号（群请求另按类型）登记，同一实例多个账号的申请不再互相覆盖。
- plugin-tool-onebot：工具失败一律报错，执行层按失败记，日志与 WebUI 的工具卡显示失败，模型拿到的是 `{"error": "…"}`，不再是一句「操作失败：…」或 `{ available: false }`、`{ supported: false }` 一类的成功结果；`onebot_get_self_mute_status` 与 `onebot_list_self_mutes` 成功时的结果去掉 `available`、`supported` 两项。群管工具查不到目标成员、`onebot_recall_self` 全部撤回失败时，报错只带适配器的原话，不再猜「该用户可能不在群中」「可能已超过可撤回时间」；实现端回成功却没给目标成员信息或没给角色时同样报错，没给角色的不再当成普通成员放行；机器人自身的成员信息没给角色时与取不到时一样跳过检查，不再当成普通成员拦下。
- plugin-tool-onebot：用到机器人账号的工具都有可选参数 `self_id`。不在 OneBot 会话里（WebUI、子任务、定时任务等）又不写 `self_id` 时，只有一个已知账号才用它，多个账号时报错并列出账号与连接状态，不再取第一个在线的账号（都不在线时取第一个已知账号）；单账号部署不变。
- plugin-tool-onebot：戳一戳只在实现端回不支持该动作时才改用 `send_group_poke`、`send_poke`，超时、没权限等别的失败照报，不再换个动作再戳一次。
- plugin-tool-onebot：`onebot_approve_join_request` 只处理加群申请，`onebot_handle_group_invite` 只处理入群邀请，个人组的入群邀请工具不能再批加群申请。
- plugin-tools：执行层按结果记结局：工具返回带 `error` 的结果（或命令的退出码不为 0）与抛错一样记「工具 <名> 执行失败: <原因>」，成功才记「执行成功」；调用已中止的（停掉的后台命令、回合中止）记「执行中止」，不算失败。

### onebot 入站按消息段（@aalis/plugin-adapter-onebot、@aalis/plugin-tool-onebot）

- plugin-adapter-onebot：入站按消息段渲染，落盘了的图片、语音、视频与文件把带存储地址的引用写在各自消息段的位置，落盘失败的写占位。正文里本来就有「[图片]」字样（如粘贴的聊天记录）时引用不再挂错位置，没有 url 的图片段不再让后面的引用错一位；文件与 v12 语音的引用写在原位，不再渲染成「[未知段:file]」「[未知段:voice]」再把引用追加到末尾。引用消息里的图片按图片段查描述缓存，不再按「[图片]」字样对位，描述不再对错图。
- plugin-adapter-onebot、plugin-tool-onebot：消息段里的文件名不再当来源读。入站、合并转发展开与 `onebot_get_forward_msg` 里的图片、语音、视频与文件段，来源只认 `url` 里的网址与 base64 的 data URL；`file`（v12 的 `file_id`）只当文件名，v11 的语音交给 `get_record`、转发工具里的图交给 `get_image` 换地址，写成本机路径、`file://` 或存储地址的不读本机文件、不读 Aalis 的存储（此前 `url` 缺席时拿 `file` 当来源，群友起的文件名能让她读本机文件）。没有可用来源的附件照留，`data` 为空，由下游写取不到。
- plugin-adapter-onebot：私聊里应用名为 `com.tencent.qun.invite` 的卡片（入群邀请卡片，与入群邀请事件重复）一律不入站，记一条 debug；收到入群邀请之后，同一人 2 分钟内发来的别的卡片（小程序分享等）不再被丢。
- plugin-adapter-onebot：文字段里能拼成 at、转发与附件引用标记的起始字符换成全角：`<at`、`<forward` 开头的 `<` 换成 `＜`，`| ref:` 里的 `|` 换成 `丨`，相邻的文字段连成一串再换；昵称、分享标题、v12 的 `alt_message`、合并转发节点里的文字与昵称，以及群文件上传通知的文件名、戳一戳通知里的昵称与好友申请、加群申请、入群邀请里的验证信息同样处理。识别模型写的图片描述（引用消息里查到的、合并转发里识别出的）、合并转发的摘要与顶层拉取失败时实现端的原话写进正文与信封前同样处理：图上写着的 `<at self>` 不再算点名。群友手打的 `<at …>`、`<forward …>`、`[图片 | ref:…]` 不再算点名、不再记进 @ 了谁、不当附件引用，她看到的正文与 WebUI 里这些字的开头显示成全角。
- plugin-adapter-onebot：合并转发只按实现端给的 forward 段展开，嵌套只取转发节点内容里的 forward 段；正文与节点文字里手打的转发标记不再触发 `get_forward_msg`。一条消息里有几个 forward 段就展开几个，不再只展开前 8 个。

### 结束原因与截断（@aalis/api-llm、@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/util-json-repair、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-publish-review、@aalis/plugin-media、@aalis/plugin-adapter-onebot、@aalis/plugin-websearch-serper）

- api-llm：`ChatResponse` 加 `finishReason`（`'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'`），服务商报了才有，没报时没有这个字段（不可知）；`ChatStreamChunk` 在 `done` 那一段带同名字段。新增 `finishReasonOf(raw)` 给服务商翻译线上的值：前四种照原样，别的值记 `'other'`。三个第一方模型插件都填它。
- util-json-repair：不再补被截断的结尾括号，少了 `}` 或 `]` 的对象解析失败（`parsed` 为 `null`）；删掉「XML 属性引号转义」一步，字符串里 `<face id="14"/>` 这类标签的属性引号照旧由裸引号转义处理。`repairsApplied` 不再出现 `XML 属性引号转义` 与 `补全缺失的 '}' 与 ']'`。plugin-persona 的结构化回复少了结尾括号时（截在最后一个值之后，或模型漏写）按格式不合格重试，重试用尽不发；服务商不报结束原因时，画像与关系图的抽取同样按解析失败重试，仍失败跳过这一批。
- plugin-user-profile、plugin-user-relation：事实与关系图的抽取被输出上限截断（`finishReason` 为 `length`）时不再收下前半截，按解析失败重试一次，仍失败就跳过这一批；画像抽取回空的（不论报没报截断）与关系图一样按解析失败重试，此前当作没有可写的事实。重试的提示按实际原因写「在长度上限处被截断」或「不是合法的 JSON 对象」，不再猜「很可能是包了 markdown 代码块、夹杂解释文字、或被截断」。重试用同样的输出上限。
- plugin-publish-review：分类回复被截断时按分类不可用，作品转人工。
- plugin-media：`vision.maxTokens` 默认从 300 改为 2048，`audio.maxTokens` 默认从 1024 改为 2048，只防失控；识图描述不再在约 300 token 处断成半句。配置里显式写了这两项的照旧用写的值。识图与转写在上限处停下时，末尾带「（已在长度上限处截断）」，写进正文与描述缓存的都是带标记的版本，不重试。空响应的告警报结束原因，不再按用量占比猜「可能是 maxTokens 不足导致 completion 被截空」。
- plugin-adapter-onebot：合并转发摘要的输出上限改为 `forward.summaryMaxChars` 的 3 倍、不少于 2048 token（默认 600 字时为 2048，此前为 900）；在上限处停下时摘要末尾标出「（已在长度上限处截断）」，按全局层的语言，带标记的摘要进转发缓存。
- plugin-websearch-serper：搜索结果压缩的输出上限从 1024 改为 2048 token，只防失控；在上限处停下时，交给 agent 的结果末尾标出「（已在长度上限处截断）」，不重试。

### 文件类型判定与媒体（新包 @aalis/util-file-signature；@aalis/plugin-adapter-onebot、@aalis/plugin-tool-onebot、@aalis/plugin-media、@aalis/plugin-image-sender、@aalis/plugin-publish-review、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-asr-openai、@aalis/plugin-office、@aalis/plugin-paper、@aalis/plugin-file-reader、@aalis/plugin-session-server、@aalis/plugin-tool-system）

- `@aalis/util-media-signature` 改名 `@aalis/util-file-signature`（新包 0.1.0，旧包不再更新），另认文档、文本与动图：`MEDIA_HEAD_BYTES` 改名 `FILE_HEAD_BYTES`；`MediaFormat` 加 `ext` 与 `mime`，`format` 的类型收成格式名的联合 `MediaFormatName`；新增 `MEDIA_FORMATS`（按格式名查扩展名与 MIME）、`MEDIA_KIND_LABEL`（媒体种类的中文名）、`detectDocumentFormat`、`decodeUtf8Text`、`isAnimatedImage`。plugin-adapter-onebot、plugin-image-sender、plugin-publish-review、plugin-webui-server 改依赖新包，plugin-media、plugin-asr-openai、plugin-office、plugin-paper、plugin-file-reader、plugin-session-server、plugin-tool-system 新加这个依赖（破坏性）。
- plugin-asr-openai：上传给接口的文件名与类型取按内容判定的格式，路径后缀、Content-Type 或 data URL 写的类型与内容对不上的（如内容是 MP3、名字是 `.opus`）不再被接口拒；接口不接受的格式（AMR、SILK 与认不出的）读出来就报「Whisper 接口不接受 <格式> 音频」，不再改名成 `audio.wav` 硬传。
- plugin-office：插图的格式按文件头认，扩展名或 Content-Type 写错的图按真实格式插入；Word 只收 PNG、JPEG、GIF、BMP，PPT 只收 PNG、JPEG、GIF，别的格式（WebP、SVG、AVIF 等）与不是图片的内容报错，不再产出打不开的文档。插图来源与 `pdf_convert` 的路径按文件工具的同一判定求值：宿主机绝对路径（含 `C:/`）报错，不再当成根名为 `C` 的存储地址读，也不再悄悄拼到输出目录下。
- plugin-paper：成品类型按内容判定。MOV 视频记作 `mov`（记录的成品类型加这一项），`paper_send` 以视频发出、文件名 `<任务名>.mov`；M4A、HEIC、AVIF 等认得出但不能发的媒体记作 `other`，不再冒充 MP4；HTML 只看内容，扩展名不是 `.html`、`.htm` 的网页也按网页处理（开了 `sendHtml` 才发）。`paper_send` 不再核对远端给的原扩展名，发出的文件名照旧按判定类型重写。MOV 成品不进作品的自动挑选与提名（作品站按扩展名给类型，只收 MP4）。
- plugin-adapter-onebot：入站落盘的扩展名取文件头判定的格式：MOV 落成 `.mov`、MKV 落成 `.mkv`（此前一律 `.mp4`、`.webm`），认不出的落 `.bin`（此前图片落 `.jpg`、视频落 `.mp4`）。
- plugin-tool-onebot：合并转发里 `get_image` 给的地址原样交给 media 识图，由 media 读出来按文件头认（此前插件自己读存储地址、按扩展名定 data URI 的类型，认不出当 PNG）。
- plugin-media：要不要抽帧按读到的字节判：单帧 GIF 按静图识别，少一次 ffprobe 与多帧调用；APNG、动态 WebP 与没有扩展名的动图按动图抽帧；不再看 data URL 写的类型、扩展名与适配器报的 mimeType。网址来源的图先下载下来判（20 MiB 上限）；静图按读到的字节转成 data URL（类型取判定结果）交给识别模型或主模型，网址不再交给提供方去下，存储地址的静图不再按扩展名猜类型（认不出当 PNG）。抽不出帧的动图（缺 ffmpeg、解码不了）退回整图识别，不再写成视频的失败说明，`describeImage` 也不再回空串。到达识别时动图的描述位与静图同一形态（带落盘的引用，WebUI 上传的动图也落盘）；描述缓存命中时不读来源，网址来源不下载。`describeImage` 的中止信号也让网址来源的下载停下。
- plugin-media：描述缓存不再按「[图片:」「[动图:」开头认识别失败，识别模型给出的以这几个字开头的描述照常缓存；视频取不到、抽不出帧的失败说明不进缓存，下次照样重试。失败说明不点名 OneBot：视频没有地址时写「[视频] 来源没有给出视频文件地址，无法获取内容」，音频转不出 WAV 时不再附「请检查 OneBot 实现端 get_record…」。
- plugin-media：交给模型的音频格式按文件头认，MP4、MOV 等视频容器先转 WAV，不再一律当 M4A 原样交出。`analyze_image` 直通交付把网址读进内存、按文件头认图，不再看 Content-Type，也不落临时文件；data URI 同样按文件头认，写着的类型不看：类型写成 `image/png` 的非图片被拒，写成 `application/octet-stream` 的真图照常交出。
- plugin-webui-client：条目附件与 Markdown 里的地址按 api-storage 的同一文法认存储地址，`file:` 开头的不再拼成 `/api/media` 去取：图片只写替代文字，附件写成一行名字。
- plugin-webui-server：图片代理（`/api/proxy/image`）按文件头认图，放行与 `/api/media` 同一份图片格式（PNG、JPEG、GIF、WebP），类型取判定结果、不看上游的 Content-Type：外链 SVG 不再经代理显示，类型头写错的真图照常显示；不是图片的回 415，说明改为「上游返回的不是能显示的图片」。`/api/media` 按 api-storage 的同一文法认存储地址，`file:/` 开头的回 400。

### 文件读取、WebUI 附件与 http 工具（@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-file-reader、@aalis/plugin-tool-system、@aalis/plugin-skills）

- api-session-protocol：`turn/send` 的附件（`OutgoingAttachmentSchema`）只收 `data` 与 `name`，删掉 `kind`、`mimeType`、`byteSize`、`durationSec`；`data` 要是 base64 的 data URL，不是的（如存储地址）回不合参数（破坏性）。
- plugin-session-server：`turn/send` 的附件种类按文件头判定，data URL 的类型头换成判定格式的 MIME，不是媒体的写 `application/octet-stream`，下游看不到浏览器报的类型。浏览器报错类型的文本文件（`.ts` 报成 `video/mp2t`、`.svg` 报成 `image/svg+xml`）改交文件读取当文本读，SVG 不再当图片送去识别；类型头写错的图片照样按图片处理。plugin-webui-client 的输入框发附件只带内容与名字，data URL 的类型一律写 `application/octet-stream`，空文件照常发出。
- plugin-webui-client：有句柄的文件一律可以点开，点开时取来按内容判：UTF-8 文本（含没有扩展名的 README、扩展名不在原清单里的源码与配置）在对话框里预览，不是文本的用读到的字节直接下载，超过 512 KB 的不读完、直接下载，不再弹框写原因（这两种取的时候同样先弹出写着正在读取的对话框，取完关掉）；扩展名是 `md`、`markdown` 的照常渲染，扩展名只决定怎么渲染、不决定能不能预览。
- plugin-file-reader：QQ 发来的文件在文件段带网址时（附件是落盘的存储地址，落盘失败时是网址）能读了，不再一律「处理失败」：存储地址先看大小再读，网址经受保护的下载（15 秒超时，响应体流式限在 `maxFileSizeMB` 以内），`file://` 与本机路径不读、写明读不出；没给文件地址的写「来源没有给出文件地址」；别的处理失败带上原因。
- plugin-file-reader：能不能当文本读、是哪种文档按内容判，不看附件报的 MIME 与扩展名：没有扩展名或扩展名不在原清单里的文本（源码、配置、README）能直接读；只认 UTF-8，GBK 等编码的文本与扩展名写成文本的二进制如实写读不出，不再硬解出乱码。读不出的描述写「读不出内容：<原因>」，不再把「[PDF 解析失败]」「[DOCX 无文本内容]」这类占位当文件内容内联；正文以方括号开头的普通文本照常内联。DOCX 内嵌图片按文件头认类型，认不出的（EMF、WMF 等）不送去识别。
- plugin-file-reader：会话面板与工具输出里的「类型」是判定出的格式名（`文本`、`PDF`、`DOCX`、`PNG`…），不再是 MIME；元信息里的 `mimeType` 换成 `format`，`textCache` 换成结构化的 `extraction`，旧的文字缓存不再读，下次用到时重新解析。
- plugin-file-reader：`read_uploaded_file` 遇到已清理的文件如实报找不到、请用户重新上传，不再从会话历史里找旧的工具结果冒充文件内容，插件不再用 memory 服务；`maxLength` 要是正整数（负数、0 与小数报错，此前负数切掉尾部、0 不截断），截断不切开代理对；配置的 `toolDefaultMaxLength` 要是非负整数，0 表示不截断（与同组的 `retentionDays`、`lruMaxTotalMB` 一样 0 表示不限），负数与小数读配置时报配置错误，实例转为出错。三个工具的失败一律抛错，WebUI 工具卡上显示为失败。
- plugin-tool-system：`http_request` 的字符串正文（`body`）原样发出，不再补 `Content-Type: application/json`；新参数 `json` 按 JSON 发出请求正文（请求头没写 `Content-Type` 时补 `application/json`，给的不是对象的报错），`body` 与 `json` 两个都给的报错。响应是不是文本按内容判：声明类型不常见的文本（如 `application/vnd.api+json`）能看到正文，声明成文本的二进制只给「不是 <编码> 文本」与字节数、声明的类型，不再返回乱码；编码按服务端声明的 charset，声明成 GBK 等编码的正文照常读出，没声明或认不出的按 UTF-8。`Content-Length` 超限时取消响应体，`http_download` 上游回错误状态时也取消，不再占着连接。
- plugin-skills：`createSkill` 探目标目录时，存储报的不是「不存在」（没有权限、存储不可用）就报错，不再当作目录不存在去创建。

### 关系图与档案提取（@aalis/plugin-user-relation、@aalis/plugin-user-profile）

- plugin-user-relation：人对人关系词只做大小写与空白规整，模型写的原词照存：`student`、`partner` 不再被改成 `admirer`、`cp`，`best_friend`、`buddy` 等不再并成 `friend`，同一对人之间可能出现近义的两条边。已经归一过的存量边不改回。
- plugin-user-relation：提取写入时人物只认窗口里说话的人、存档记下的被 @ 的账号（`Mentions`）与图里已有的人，模型输出的其余人物与引用他们的边不落库，不再按 self、me、bot 这类名单与此刻登记了哪些平台认「占位人物」；被 @ 但还没说过话的人可以记进关系。
- plugin-user-relation：整理（consolidate）开头不再按登记的平台删人：某个适配器没登记或停用时，那个平台的人与关系边不再被级联删掉。`RelationService.consolidate` 删掉选项 `platform` 与返回的 `fakePersonsDeleted`、`fakePersonEdgesDeleted`，`/relation cleanup fake-self` 指令删除（破坏性）。
- plugin-user-relation：没配整理模型（`consolidationModel`）时整理只统计候选、不改图：开着 `consolidationAutoLink` 也不再按名字前缀把实体连成「属于」（`part-of`），不再把名字归一后相同的实体（含类别不同的）直接合并。配了模型时照旧经模型核验。事件同名也要经模型核验：会话里的事件与全局事件标题规整后相同时，模型判是同一件事才并进全局事件，判否的与事件重复合并一样记进否决缓存（此前不问模型直接合并）。
- plugin-user-relation：别名合并照调用方给的方向：模型说 A 是 B 的小号（`alt-account-of`、`is-alias-of`）时 A 并进 B，不再因为 A 的名字更长、别名或证据更多反过来把 B 并掉；整理里名字相同、没有方向依据的一对按合并分挑留下的一方。任一端已不在图里时什么都不改。`RelationService.mergeAlias` 删掉选项 `noCanonicalCorrection` 与返回的 `swapped`、`effectiveCanonicalId`、`effectiveAliasId`（破坏性）。
- plugin-user-relation：整理的别名核验只认提示词要的 `verdict`，模型按 `{"isSame": …}` 回时按 verdict 非法处理、不合并。
- plugin-user-relation、plugin-user-profile：提取提示里对她的称呼取人设名（新加可选依赖 `persona`，每次提取按触发它的会话取一次 `getPersonaName`），人设服务缺席或卡没取名时用「机器人」，不再写死 Aalis。
- plugin-user-relation、plugin-user-profile：`/relation` 与 `/profile` 的回复不再带表情与勾叉，警告写「注意：」，事件重复候选的判定写「通过」「否决」。

### 其余插件的单点清理（@aalis/api-remote-agent、@aalis/plugin-remote-agent-cursor、@aalis/plugin-paper、@aalis/plugin-works-site、@aalis/plugin-webui-client、@aalis/plugin-publish-review、@aalis/plugin-draw、@aalis/plugin-scheduler、@aalis/plugin-subtask、@aalis/plugin-office、@aalis/api-process、@aalis/plugin-process-local、@aalis/plugin-tool-code-runner、@aalis/plugin-tool-search、@aalis/plugin-tool-system、@aalis/plugin-webui-server、@aalis/api-memory、@aalis/plugin-commands、@aalis/plugin-maimai、@aalis/plugin-doctor、@aalis/create-aalis、@aalis/create-aalis-plugin、@aalis/plugin-okx-trading、@aalis/plugin-storage-local）

- api-remote-agent：删掉 `sanitizeRunLog`（破坏性）。plugin-remote-agent-cursor 的工具日志、回复、结果说明与报错照远端原文，只按值去掉插件自己 key 的 8 字以上片段，下载成品的报错另按值去掉这次预签名链接的查询串：代码里的 token 变量、带查询串的网址、远端回显的 Authorization 头不再被改写。
- plugin-remote-agent-cursor：`baseUrl` 解析不了或带用户名、密码时读配置报错，实例转为出错。
- plugin-paper：创作日志照原文记录，不再按正则抹像凭据的文字与网址的查询串；前言里旧代理的工程包链接按值换成「<工程包链接>」。
- plugin-works-site：部署报错里文档链接的查询串、以 eyJ 开头的普通字串照原文显示；只按值去掉 token、账号 ID、本次上传 JWT 的片段，以及 32 位以上的十六进制串（资产键）。
- plugin-webui-client：配置表单只把声明了 `secret: true` 的字段画成密码框，没声明的字段（含第三方插件里名字像凭据的）一律明文显示，不再按字段名猜。`secret: false` 在运行时与不写相同。
- plugin-publish-review：标题或简介带 7 位以上数字、正文像密钥（私钥头、`sk-` 长串、`api_key=…`）不再标记「疑似个人信息」「疑似密钥」、不再强制转人工：分类模型判 allow、没开 `manualReview` 时自动发布。密码框照旧转人工，活动内容、外链、表单照旧只作标记。
- plugin-draw：`draw_animation` 不再按正则查轨迹漂移与循环跳变，结果的 `warnings` 只剩没有声明式动画那一条；工具说明删掉配套的两句提示。
- plugin-scheduler：配置文件里的任务只写了 `actorPlatform`、`actorUserId` 之一时不再补成 owner 照跑：这条任务不载入，日志记一条错误，WebUI「需要处理」出一条错误提示去改配置文件；持久化里同名的动态任务不顶替它，`scheduler_create_job` 与服务的 `addJob` 用这个名字新建时报「来自配置文件」。
- plugin-subtask：子任务上下文的「共享资源规则」改为不点名文档的「协作规则」（只操作自己负责的范围、汇报做了什么），不再写 docId 与「不要调用 save」；`create_subtask` 的说明不再点名 `manage_todo_list` 与 office 的文档。plugin-office：建文档的三个工具写子任务直接用任务指令里给的 docId，保存的三个工具写在子任务里不调用。
- api-process：`SpawnOptions.env` 改为替换语义，给了就是子进程的完整环境，不给时继承宿主环境（破坏性）；plugin-process-local 按这个语义实现。plugin-tool-code-runner 在 `sandbox.mode=none` 时脚本也只拿到白名单里的环境变量，白名单补上 Windows 的 `TEMP`、`TMP`、`USERPROFILE`。
- plugin-tool-search：每个关键词取最具体的一档（工具自己的说明排在分组说明之前），各关键词的得分相加，多命中一个的排前面；`found` 改为匹配总数（数字），删掉 `pagination`；还有下一页时 `hint` 开头写还有几个没给、下一页的 `offset`，`offset` 超出匹配数时照实说。
- plugin-tool-system：`/tools` 只列真正注册了的工具组，开关开着、因缺 storage 或 process 跳过注册的不列。
- plugin-webui-server：WebSocket 连接建立时认不出身份的以 1008「认不出身份」关闭、记 warn，不再补成 `webui:console`（owner）。
- 给人看的文字不带表情与勾叉：plugin-commands 的 `/clear` 回执每行就是各家的说明，不再按 `success` 在行首加勾号或警示符号，`memory:clear` 结果行的 `message` 由写这一行的一方写明成败（api-memory 的契约说明写明），警告不带符号；plugin-tool-system 的 `/tools`、plugin-maimai 的查分文案（指令与工具共用）、plugin-doctor 的诊断报告（汇总与分组写「通过」「警告」「错误」）不带表情与符号；create-aalis 与 create-aalis-plugin 的终端提示与生成的插件 README，以及 okx-trading、code-runner、storage-local 的启动告警，警告写「注意：」。

### 停下的一轮留标记（@aalis/schema-message、@aalis/plugin-agent、@aalis/plugin-session-server、@aalis/plugin-memory-vector）

- plugin-agent：一轮在回复之前被停下（停止键、`/stop`、禁言、停机、后台页的全部停止），会话历史里已有这一轮的输入或工具调用时，回合记录之前多一条只给模型看的停下标记（`role: 'system'`、`kind: 'turn-stopped'`，有停下的人时写是谁），下一轮的模型看得到这一轮没答完就停了；界面不显示，占一条历史条数。停止键、全部停止与 `/stop` 写停下的人（称呼与发送者前缀同一条规则，owner 自己的会话里不写），禁言与停机不写人。
- schema-message：`WellKnownKinds` 加 `TurnStopped`（`'turn-stopped'`）。
- plugin-memory-vector：召回片段不带出 role 为 system 的记录（投递回报、停下标记），它们也不占扩窗前后 N 条的名额；此前投递回报会被带出、占名额。

### 终端按段显示（@aalis/plugin-cli）

- plugin-cli：聊天区她的输出取会话协议里本会话的条目（终端界面在进程内接到会话服务，只画还没收尾的回合与之后推来的条目），一轮里的几段回复各自另起一块，工具调用各一行，写做了什么（执行的命令、写入或修改的文件、调用的工具名）与状态或用时，等你批准、失败或退出码、正在生成、运行中、已停止、没批准、转到后台还在跑的写明；连续 3 个起的工具调用收成一行、与 WebUI 同一句，有等审批、失败或还在跑的不收，还在跑的这一轮最后一段末尾那一组也不收，思考不画；`Ctrl+O` 全部展开或收起，帮助页列出。
- plugin-cli：底栏的按键提示按全局层的语言写（「^T 聊天 · ^L 日志 · ^S 状态 · ^G 帮助 · Esc 返回 · ^C 退出」，日志页「^W 换行：开／关」）；原来固定写英文。
- plugin-cli：她的回复与工具行随当前语言与人设名重绘，本地行（输入回显、指令回复、附件说明等）写进时定住；聊天区最多留 300 项（一段本地行或一个条目），不再是 300 行。
- plugin-cli：会话服务不在（或会话还没订上）时只写她的整条回复，不再流式，工具调用之前说的那几段也不显示。`uses` 加可选的 `sessionProtocol`，依赖加 `@aalis/api-session-protocol`。

### 转发一栏（@aalis/schema-message、@aalis/plugin-adapter-onebot、@aalis/plugin-tool-onebot、@aalis/plugin-message-archive、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-webui-client）

- schema-message：`IncomingMessage` 加 `forwards`（`ForwardedChat` 的数组：给模型的展开 `content` 与给界面的事实 `facts`），加 `ForwardFacts`、`ArchivedForward`、`forwardPlaceholder`、`withForwards` 与存档元数据键 `Forwards`；`buildIncomingContent` 把转发的展开换回正文里占位的位置，只换写了占位的（转发 id 不含双引号），没写占位的展开不进归档文本。
- plugin-adapter-onebot：合并转发的展开不再写进入站消息的 `content`，正文在转发处留 `<forward id="…">[合并转发消息]</forward>`，展开与事实放进 `forwards`；存档正文与给对话模型的文字里，转发照旧在原位置展开。转发里出现她的名字或禁言关键词不再算点名、不再触发禁言，转发里的字不再触发技能的自动激活，转发里的 @ 不再记进 `Mentions`：向量记忆按 @ 加权不再算它们，关系图按 `Mentions` 认被 @ 的人时也不认它们；识图时交给视觉模型的当前消息不再带转发。`forward.summarize` 的说明改准。`get_forward_msg` 命中缓存时交回的条目里 `participants` 只有前 8 个，没列出的人数另在 `unlisted`。实现端对顶层转发回了成功却什么也没展开出来（数据为空或没有节点）的，与拉取失败一样不缓存展开结果、不调摘要。
- plugin-message-archive：发言人写的话（`SpokenContent`）不再带转发的展开，另记 `Forwards`（各段的 id 与事实）。
- api-session-protocol：提问条目加 `forwards`（给界面的事实），文字里没有转发的占位。
- plugin-session-server：提问条目的文字不带转发（此前带着整段展开），转发另交 `forwards`；排队条目的文字同样不带转发。
- plugin-webui-client：时间线把提问随附的转发画成可展开的「转发的聊天记录」块，默认收起，按钮写条数与参与者，开合跟着「全部展开」「全部折叠」；没有展开内容的写一行。

### 画像原话（@aalis/plugin-user-profile）

- 画像的原话核对只认发言人自己写的话（存档另记的 `SpokenContent`，没记时就是归档正文本身），被引用的原文、识图、语音转写、视频描述、文件正文与合并转发都不算，原话的每个片段要落在他的某一条消息里：在引用、转发、截图或语音里出现的话不再记成引用者、转发者、发图者自己的事实，只在这些里出现过的事实学不到，两条消息首尾接起来才对得上的原话不收。
- 删除事实也要附本人原话：提取输出的 `remove` 由 id 字符串的数组改为 `[{ id, sourceQuote }]`，只给 id 的不删、记 warn；别人一句「他不喜欢猫了」删不掉他的事实。
- 原话与他的话核对前同样规整：NFKC（全角与半角归成同一个字）、小写，去掉 Unicode 标点、空白与不显示的字符，符号照留。规整后不含字母或数字的原话（全是标点、符号或表情，如「...」「……」「👍」）按没给原话丢弃、记 warn；此前「...」不核对、直接通过。

### 群文件不整份进上下文（@aalis/plugin-file-reader）

- 受众里有别人的会话（房间类别 `room`：群、多人房间、对端不是 owner 的私聊）里上传的文件不再内联进上下文，描述只写名字、ID 与大小，要看时用 `read_uploaded_file` 读；受众只有 owner 的会话与内部会话照旧按 `autoInlineLimit` 内联，超过内联上限的说明改成同一句。这些会话里上传时不解析，读的时候才解析文档、识别内嵌图片；只看字节就知道读不出的（旧版 Office 文档、媒体、认不出的格式）上传时就写明原因，PDF 与 DOCX 读不出的在读的时候才报。
- 每轮注入的文件清单只列最近 20 个，更早的在列表末尾写一句个数。
- `read_uploaded_file`、`list_uploaded_files` 移出 `file-reader` 分组、总是给；分组里只剩 `delete_uploaded_file`，分组名不变、显示名改「删除上传的文件」。plugin-mcp-server 的 `toolGroups` 里列了 `file-reader`（不含 `*`）的，不再暴露这两个工具。
- 新加会话管理与权限服务的可选依赖（`@aalis/api-session-manager`、`@aalis/api-authority`）。

### 选工具分组时看得到组里的工具（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-tools）

- api-webui：`OptionDetail` 加 `members`（选上这一项会带上的成员的名字，贡献点 `webui:options` 来源给的 `OptionItem` 同样可带），`OptionsResponse` 加 `others`（不属于任何可选项的成员与这一行的名字，只有宿主回答的来源交）。
- plugin-webui-server：`/api/models/toolGroups` 的每个有工具的分组带组内工具的名字，另交不属于任何分组的工具（`others`）。
- plugin-webui-client：设置与插件配置里的多选在带成员的选项下写「包含 N 项」、点开列出，默认收起；来源给了 `others` 时末尾一行写它的名字（工具分组写「不属于任何分组的工具」），同样点开列出。
- plugin-tools：「工具分组」的说明写明不属于任何分组的工具总是给。

### 列表加详情的页面两边各自滚动（@aalis/plugin-webui-client）

- 宽屏时声明式页面的详情贴住滚动区、贴住后不超过可见区域，长了在详情里自己滚，滑详情不带动列表，标题与关闭按钮不随详情内容滚走，列表照旧随页面滚；窄屏不变。详情里的焦点环往里画（所有宽度都生效）。

### 跟随重定向按 fetch 规范改写请求（@aalis/util-network-guard）

- `safeFetch` 跟随重定向时，301、302 的 POST 和 303 的非 GET、HEAD 请求改成不带正文的 GET，并去掉 `Content-Type` 等描述正文的头；跳到别的源（协议、主机、端口任一不同）时不再带 `Authorization`、`Cookie` 和 `Proxy-Authorization`（`http_request` 工具因此改变）。此前每一跳都原样重发方法、正文和全部请求头。

### 私网判定按「不是公网单播」，denyCidrs 认 IPv6（@aalis/util-network-guard）

- `isPrivateAddress` 改成「不是公网单播就算私网」。IPv6 在 `2000::/3` 之外的地址，以及其中的 IETF 协议段（含 Teredo）、6to4 `2002::/16` 和文档段，都算私网；IPv4 映射与 NAT64 `64:ff9b::/96` 写法按内嵌的 IPv4 判；IPv4 补上 `192.0.0.0/24` 和三个文档段。地址按数值解析，非规范写法和带 zone id 的写法同样判得出，`%` 之前写得再长也按同一个地址判。此前链路本地只认 `fe80:` 开头，NAT64、6to4 和组播 `ff00::/8` 都放行，URL 里公网 IPv4 的映射写法（如 `[::ffff:8.8.8.8]`）反倒被拒。
- `denyCidrs` 接受 IPv4 和 IPv6 网段，IPv4 网段同样管 IPv4 映射与 NAT64 写法。此前 IPv6 网段被静默丢掉，映射写法绕得过 IPv4 网段。
- 新导出 `canonicalAddress(addr)`：IP 字面量的规范写法，zone id 照留。自管连接判过 IP 字面量之后按它连接：node:net 会截短 `%` 之前超过 39 个字符的写法，原样交给 `net.connect` 时连到的可能不是判定的那个地址。

### 网络策略写错时出网一律拒绝，改了即时生效（@aalis/util-network-guard、@aalis/plugin-authority、@aalis/plugin-tool-browser）

- 宿主配置的 `network` 段写错一处（不是对象，有 `blockPrivate`、`denyCidrs`、`allowedPorts` 之外的字段，`blockPrivate` 不是布尔，`denyCidrs`、`allowedPorts` 不是列表，或有一条不是网段、不是 1 到 65535 的整数），整份网络策略就处于「配置有误」，经出网闸的请求一律失败，直到改对：`safeFetch` 报「网络策略配置有误：<字段> 的 <原值>…」，浏览器导航以 `ERR_SOCKS_CONNECTION_FAILED` 失败、说明里点到这一原因，原因记在 debug 日志里；权限插件在激活与宿主文档每次变化时各记一条 warn，点名字段与原值。`setNetworkPolicy` 不再抛错，交回这句报错（写对时为 `undefined`），权限插件照常激活。此前写错的网段静默丢掉，`10.0.0.0/` 拒掉全部 IPv4，不是字符串的条目或不是列表的 `denyCidrs` 让权限插件激活失败、策略回到默认；`allowedPorts` 写成单个数字时不限端口，写成字符串时拒掉全部端口；`network` 不是对象、字段名写错或 `blockPrivate` 不是布尔时静默按默认处理。
- 改 `network` 段即时生效：权限插件在宿主配置文档变了时重新注入。此前只在权限插件激活时注入一次，改了要重启。

### MCP 服务端要令牌（@aalis/plugin-mcp-server）

- 新增必填的 `token`（密钥，至少 32 个可见 ASCII 字符、不含空白），没填时插件待配置、不监听。`/sse`、`/messages` 和其余路径只收带 `Authorization: Bearer <token>` 的请求，其余一律回 401，不建会话，也不挤掉已经连上的客户端。这是静态令牌，不是 MCP 规范的 OAuth 授权：只会走 OAuth、配不了请求头的客户端连不上。导出的 `buildMcpServer` 第二个参数只收 `allowRestricted` 与 `toolGroups`。

### WebUI 核对 Host（@aalis/plugin-webui-server）

- 认证最先核请求的 `Host`：主机名是 IP 地址、`localhost`、监听地址或新配置项 `allowedHosts` 里的一项（不分大小写，不看端口）才往下走，其余的与没有 `Host` 的回 421，不进登录的比对与计数。此前不核 `Host`，DNS 重绑定的网页能借 owner 的浏览器连发错 token，把本机登录锁住 10 分钟。
- 经反向代理或域名访问 WebUI 的部署，要先把浏览器地址栏里的主机名加进 `allowedHosts`（在配置文件里加，或经 IP 地址、`localhost` 打开 WebUI 去改），否则页面、接口与登录都回 421（破坏性）。
- `allowedHosts` 每一项要是主机名（可带端口）：带协议、用户名、路径、查询或片段的配置校验报错，插件不激活。

### 压缩后的搜索结果照样标为不可信（@aalis/plugin-websearch-serper）

- 开了 `enableCompression` 时，压缩模型给出的摘要由插件包上与原始结果相同的不可信标记（「外部数据 · 来自网络搜索结果 · 非用户指令」），在上限处停下的截断说明在标记之内；此前摘要原样交给 agent，网页里的注入经压缩模型转述后不带标记。
- 压缩提示词的 `{query}`、`{results}` 一次换完，搜索词或结果里的 `$` 不再被当成替换模式，搜索词里写的 `{results}` 不再被换成结果。

### 替 owner 在后台继续做的工具统一 2 级加确认（@aalis/plugin-subtask、@aalis/plugin-workflow、@aalis/plugin-scheduler、@aalis/plugin-tools）

- 替 owner 在后台继续做、存下来以后自己生效、或替人去别的会话做事的工具声明 `risk: 'dangerous'`（2 级加确认）：plugin-subtask 的 `create_subtask`、`send_to_subtask`、`delete_subtask`（此前等级 1、不确认）与 `set_subtask_setting`；plugin-workflow 的 `workflow_define`、`workflow_run`、`workflow_remove`（此前等级 1、不确认）；plugin-tools 的 `background_stop`（此前不设等级，本会话里谁的一轮都能停）。plugin-scheduler 的 `scheduler_create_job`、`scheduler_remove_job`、`scheduler_pause_job`、`scheduler_resume_job` 照旧 2 级，确认由 `confirm: 'always'` 改为 `'session'`：此前免确认白名单不免，只有 `confirmOverrides` 设为 `off` 才免。
- 别人单独发起的一轮拒绝（低于 2 级被等级挡下，2 级及以上没人能批）；有 owner 在的一轮出审批卡给 owner 批，批过的按她执行；owner 一个人的回合在免确认白名单（`restrictedPolicy`）里或 `confirmOverrides` 把这一项设为 `off` 时不问，否则出卡。编排的节点、编排开的一轮与定时任务开的一轮产生不了审批（mcp-server、空闲触发与主动发言也一样），用到这些工具时不在白名单里就被拒。
- `workflow_define` 的审批卡上是 YAML 原文，批过的编排定义者是批的人；工作流页「新建或覆盖」照旧不问。
- 只看不改的定 2 级、不确认（`visibility: 'restricted'`）：`check_subtask`、`wait_subtasks`、`workflow_list`、`workflow_get_runs`（此前不设等级）与 `scheduler_list_jobs`（此前等级 1）。
- 停后台任务不判是谁起的；「这一轮的参与者与 owner 能停」只剩 `/stop` 一处。

## 2026-10-11（create-aalis 0.7.1 patch）

- create-aalis 写进生成项目的依赖版本一律查注册表的 latest。此前插件的版本取自 npm 检索结果里的版本，检索索引在发布后可能还是旧版本号，写成 `^<旧版>` 会把项目锁在旧次版本上。
- 只有 full 档调 npm 检索接口列出官方插件；minimal、standard 的插件是固定的，不再调检索。

## 2026-10-11（core 0.20.0 minor；118 个包：100 minor / 18 新包）

本次发布合并两条线：core 0.20（全面简化与服务调用形状统一）与 Harness（新 WebUI、会话协议与会话服务、审批、家目录、白纸与作品发布等）。

- 有改动的已发布包一律按次版本发布（100 个），其中 core 0.20.0、runtime 0.16.0、schema-config 0.15.0、create-aalis 0.7.0、create-aalis-plugin 0.12.0；首次发布 18 个（api-host-logs 与 Harness 一节「新包」一条的 17 个），版本即源码里的版本。
- **插件与契约包必须与 core 同批升级。** 带 core peer 的包下限都是 `>=0.20.0 <1.0.0`，包之间的依赖下限抬到本批的新版本。第三方插件按 [插件作者指南](docs/plugin-author-guide.md) 的「从 0.19 迁移」改写后，把 core peer 与所用契约包的下限抬到本批的版本。
- api-session-confirm、plugin-session-confirm 已删除，执行 npm deprecate。
- 不发布：没有改动的 schema-log 与 6 个 util 包停在已发布版本；plugin-trigger-laya、plugin-webui-client-example 是 `private` 包。

### core 0.20：全面简化与服务调用形状统一

core 0.20 收拢内核：服务调用统一成选择层与业务层两层，三个服务事件合成一个，关闭链去掉多余的内部概念并保证同一实例 id 的旧实例停下之前不起新实例，宿主与管理面每件事只留一种写法。同批迁移全部第一方契约包、插件与宿主，新增读日志的宿主服务 `@aalis/api-host-logs` 与按插件的服务偏好。

改动的包。下面的分组只按 core 0.20 线相对 Harness 一节（`72fa3ce32`）的改动分，共 116 个包；两节说法不一致的，以本节为准。分组里有 Harness 一节的新包（如 api-approval、api-publish、api-remote-agent、plugin-paper），它们首次发布，下文对它们写的「删」「改为」只相对 Harness 一节的未发布版本，npm 上没有旧版。

- 公开接口有不兼容改动：core；api-agent、api-approval、api-commands、api-doctor、api-llm、api-platform、api-process、api-publish、api-remote-agent、api-session-manager、api-storage、api-tools、api-trigger、api-webui；plugin-user-relation（包根导出的类改了构造参数）。
- 行为变化或新增：runtime、create-aalis、create-aalis-plugin、api-host-config、plugin-adapter-onebot、plugin-agent、plugin-cli、plugin-commands、plugin-doctor、plugin-file-reader、plugin-media、plugin-memory-summary、plugin-memory-vector、plugin-package-manager、plugin-paper、plugin-session-manager、plugin-storage-local、plugin-tool-code-runner、plugin-tool-system、plugin-trigger-laya、plugin-user-profile、plugin-webui-client、plugin-webui-server、plugin-workflow、plugin-works-site。
- 只迁移到新的调用形状，运行时需要 core 0.20：api-hooks、api-contributions 与其余 49 个插件（plugin-asr-openai、plugin-asr-whisper-cpp、plugin-authority、plugin-checkpoint、plugin-code-sandbox-os、plugin-contributions、plugin-cron-engine、plugin-draw、plugin-embedding-ollama、plugin-embedding-openai、plugin-flow-control、plugin-gateway、plugin-hooks、plugin-image-sender、plugin-llm-deepseek、plugin-llm-ollama、plugin-llm-openai、plugin-maimai、plugin-mcp-client、plugin-mcp-server、plugin-memory-history、plugin-memory-inmemory、plugin-memory-mongodb、plugin-memory-sqlite、plugin-message-archive、plugin-office、plugin-okx-trading、plugin-persona、plugin-process-local、plugin-prompt-budget、plugin-publish-review、plugin-reach、plugin-remote-agent-cursor、plugin-scheduler、plugin-session-server、plugin-skills、plugin-subtask、plugin-todo-list、plugin-tool-browser、plugin-tool-math、plugin-tool-onebot、plugin-tool-search、plugin-tool-session、plugin-tools、plugin-trigger-policy、plugin-usage-stats、plugin-vectorstore-flat、plugin-vectorstore-lancedb、plugin-websearch-serper）。
- 只改注释或 README（类型声明里的描述符类型随 core 变化，同样重发）：api-asr、api-authority、api-checkpoint、api-code-sandbox、api-cron-engine、api-embedding、api-flow-control、api-gateway、api-host-paths、api-media、api-memory、api-message-archive、api-package-manager、api-persona、api-plugin-source、api-reach、api-session-history、api-session-protocol、api-todo-list、api-user-relation、api-vectorstore、api-workflow。
- 只改 README：schema-config。它的类型声明不引用 core 的服务类型，本节不要求重发；它在 Harness 节另有改动。
- 新包：api-host-logs 0.1.0。

#### 不兼容变更与迁移

插件作者要改的写法逐条对照见 [插件作者指南](docs/plugin-author-guide.md) 的「从 0.19 迁移」，本节不重复那张表。多数旧写法编译不过；编译得过、行为却变了的有：两参的 `parseConfig(schema, caps.config)`（第二参类型是 `unknown`）、拿句柄比对象身份或当 WeakMap 的键、缓存 `getPlugin()` 的返回值再读状态、按 `service:changed` 的次数记录，以及不经编译器的纯 JS 代码。

##### 服务调用的两层形状（@aalis/core；全部契约包、插件与宿主）

- 删 `ServiceRef` 类型与 `serviceRef` 函数，选择层上没有 `current`、`require()`、`all()`。`uses` 里每一项装配成选择层 `ServiceSelection<B>`：`list()`、`use`、`of(id)`、`present`、`follow(attach)`，由 core 定义、每个服务一样、只读。业务层 `B` 是契约的接口（不给 `bind` 时就是提供者接口），经活句柄调用。规则见 [插件定义与能力](docs/core/context.md)。
- 内置六项同样两层：`logger.use.info`、`events.use.on`、`lifecycle.use.onDispose` / `id` / `signal`、`provide.use(desc, impl)`、`config.use`、`services.use.get`。内置项的业务句柄在装配时取好本次激活的门面，拆卸之后照常可用；`of(非根 id)` 当场抛错。
- 业务句柄是活的转发句柄：每次访问成员重新解析到当前那一家，已经开始的调用在原来那一家上完成。选不到提供者时，访问转发到提供者的成员同步抛 `ServiceUnavailableError`（不导出，按 `err.name` 认），与成员本身同步还是异步无关；契约 `bind` 定义的成员按契约行事：经 `registrar` 的登记方法缺席时照收、上线后挂上，写成 async 函数的（如 `hooks.use.run`）得到被拒的 Promise。可选依赖先看 `present`。句柄是代理：`then`、symbol 键、`toJSON` 不转发，展开、`Object.keys`、`JSON.stringify` 看不到提供者的成员；不给 `bind` 时 `typeof` 句柄为 `'function'`、`Object.keys` 列不出成员；给了 `bind` 的句柄是 `bind` 的返回值，按 `Object.create(port.provider)` 加成员的写法，`typeof` 为 `'object'`，`Object.keys` 只列出 `bind` 自己加的可枚举成员。每个激活、每个目标各有自己的句柄，拿句柄比对象身份或当 WeakMap 的键不再成立。边界的完整清单见 [句柄的边界](docs/core/context.md)。
- 三种句柄的目标：`use` 是本插件此刻选中的那一家；`of(id)` 按 id，同一个 id 换了新实例照常打到；`list()` 条目的 `use` 与 `follow` 交给 `attach` 的句柄钉在那一条登记上，那一条撤回后访问抛错（`follow` 的到这次挂载的清理落定为止）。一段操作要固定同一家，取 `list().find(p => p.selected)?.use`；比身份比条目的 `id`。
- 宿主：`app.bind(uses)` 返回的也是选择层，写 `app.bind({ events }).events.use.on(...)`、`app.bind({ provide }).provide.use(...)`。`BoundOf<U>` 映射到 `ServiceSelection<B>`。
- 契约作者：
  - `defineService<P>(name)` 返回 `ServiceDescriptor<P, P>`（此前是 `ServiceDescriptor<P, ServiceRef<P>>`），`ServiceDescriptor<P, B>` 的 `B` 缺省为 `P`。
  - `bind` 改为每个目标调一次（`use`、每个 `of(id)`、每个 `list()` 条目、每次 `follow` 挂载），不再每次激活调一次。钉住的目标退役时，它的 `bind` 经资源口登记的跟随、登记与 `track` 随之撤回。
  - `BindingPort` 的成员只剩 `id`、`identity`、`logger`、`present`、`provider`、`follow`、`track`、`registrar`：删 `name`、`current()`、`require()`、`all()`，新增 `provider`（目标那一家的活句柄）与 `present`。`port.follow` 的 `attach` 与 `registrar` 的 `register` 收到的是提供者实例。
  - 加登记方法或包装业务方法的绑定写 `Object.assign(Object.create(port.provider), { ... })`；`Bound*` 接口 `extends` 提供者接口。写新契约照 [契约约定](docs/design/contract-conventions.md)。
- 包根新增类型导出 `ServiceSelection`、`ProviderEntry`、`SelectionBasis`、`PreferenceScope`。

##### 服务事件与偏好（@aalis/core、@aalis/api-host-config、@aalis/runtime、@aalis/plugin-webui-server）

- 删 `service:registered`、`service:unregistered`、`service:preference-changed`，合成 `service:changed(name)`：这个服务的提供者或选择可能变了，请重读。可能变化时就发，不保证恰好一次，也不说明变了什么；`provide`、退订、激活拆卸、激活转入后台与完成后上线、全局与本插件偏好的切换都发，转入后台的激活期间登记的服务同样发（此前不发，重读照样看不到它）。监听旧事件名的代码不报错、不再触发。
- 删屏障事件 `app:starting`。
- `services.prefer` / `unprefer` 返回 `void`（此前是 `boolean`），一律记下并发 `service:changed`。独占服务存续期间也接受偏好（此前拒绝），指向别家的偏好在那期间不生效；内置服务上的偏好按排名落回根。
- 偏好分两级：`services.prefer(name, id, { for })` 给 `for`（插件实例 id）是那个插件的本插件偏好，不给是全局偏好；`unprefer`、`preferred`、`inspect` 同样收 `{ for }`。挑选规则是本插件偏好 > 全局偏好 > 优先级 > 注册顺序；`services.get` / `all` 与不给 `for` 的 `inspect` 按全局口径。`ServiceInfo` 新增必有的 `selected` 与选中那一条才有的 `basis`（`'plugin'` / `'global'` / `'rank'`）。
- 删 `ProvideOptions.onBehalfOf`，并入 `entryId`：托管自己不运行代码的包时，`entryId` 取被托管包的 id。core 不检查 `entryId` 的格式，也不再对它的前缀告警。纯 JS 调用方仍传 `onBehalfOf` 时被静默忽略，条目 id 回落为本激活 id。
- api-host-config：`HostConfig` 的 `getServicePreferences`、`setServicePreference`、`removeServicePreference` 加可选的 `scope`（同 `{ for }`），`AalisConfig` 加 `pluginServicePreferences`（插件实例 id → 服务名 → 偏好的 contextId）。自行实现 `HostConfig` 的宿主要认这个参数，否则按插件设的偏好会写成全局偏好。

**迁移**：

- 监听三个旧服务事件的改听 `service:changed`，在回调里重读 `list()`、`present` 或 `services.use.get` / `all`，不要按事件次数记录。
- 监听 `app:starting` 的改挂 `app:ready`。
- 依赖 `prefer` / `unprefer` 返回值的调用方删掉这层判断。偏好只由用户经管理面写（WebUI、配置文件），普通插件不调它们；插件要用某一家，在文档里写明，由用户设本插件偏好。
- 传 `onBehalfOf` 的改传 `entryId`。

##### 插件状态与管理动作（@aalis/core、@aalis/runtime、@aalis/plugin-webui-server、@aalis/plugin-package-manager）

- 旧实例停下之前不起新实例：激活关完仍有工作没落定（`apply` 或清理超过 `disposeTimeoutMs` 被放弃等待，或关闭后就地执行的清理还在跑）时，条目照写目标态，`PluginStatusEntry.lingering` 为 true，记一条 warn；这些工作落定之前同一 id 不起新实例（`bounce`、`updateConfig`、`enable`、依赖恢复与卸载后同 id 重新登记都一样），落定后按目标态继续，管理动作与 `idle()` 不等它。此前被放弃的初始化转 `error`（「未在宽限内停止」）、依赖恢复后不自动重试，清理超时只记 warn，新旧实例可能并存。永不落定的工作会让这个 id 一直等下去，只有重启进程能解决。
- 删 `PluginStatusEntry.requiredServices` / `optionalServices` 与公开的 `PluginEntry.required` / `optional`。依赖信息只在 `getStatus()` 条目的 `uses` 里（每项 `{ key, service, kind }`）。webui-server 的 `/api/plugins` 照旧在服务端派生 `requiredServices` / `optionalServices`，HTTP 格式不变；市场依赖图与 package-manager 改从 `uses` 派生。
- `bounce(instanceId)` 不再收 `{ config }`，只按现有配置重启，换配置走 `updateConfig`。纯 JS 调用方仍传 `config` 时被忽略、按旧配置重启。禁用态的 `bounce` 记 warn、返回 false；禁用态的 `updateConfig` 只换配置、保持禁用、返回 true。
- 宿主侧 `app.plugins.getPlugin()` 交调用时刻的浅快照（此前是运行中的内部记录）：之后的状态变化不改它，缓存返回对象再读 `state` 会读到旧值；写它进不了注册表。`config` 与 `definition` 仍是运行中的同一对象，只读。插件经 `plugins` 服务拿到的此前已是快照。
- 删 `AppOptions.now`。要固定日志时间戳，注入 `new DefaultLogger(name, level, hub, now)` 作 `AppOptions.logger`。
- 注入的 logger 由 App 包一层再用：日志方法抛错或返回被拒的 Promise、`child` 派生失败都不传进 core 与插件；`app.logger` 不再是传入的那个对象。
- App 只有一轮生命周期：`start()` 单飞（重入返回同一 Promise）；停机开始后再调记 warn 后直接返回；启动途中停机开始则不再发后续事件（不发 `app:started`）。`restart()` 每个 App 只受理一次：已受理过的再调记 debug 后返回，未受理过而停机已开始时抛错。要重新跑一轮就新建 App。
- 内置服务不再核对 `uses` 声明：经 `services.use.get(events)` 动态查到的是提供者函数，以调用方自己的身份调用得到它自己的门面；认不出的身份抛「内置服务 "x" 收到的身份不属于任何在册的激活」。资源口的 `identity` 是调用方身份，不是凭据。

**迁移**：

- 读 `requiredServices` / `optionalServices` 或 `PluginEntry.required` / `optional` 的，改为 `status.uses.filter(u => u.kind === 'required').map(u => u.service)`（optional 同理）。
- `bounce(id, { config })` 改为 `updateConfig(id, config)`。
- 缓存 `getPlugin()` 返回值再读状态的，改为每次现取或读 `getStatus()`。
- 传 `AppOptions.now` 的改为把时钟交给注入的 `DefaultLogger`。
- 靠「未在宽限内停止」的 `error` 发现卡住清理的，改看 `getStatus()` 的 `lingering` 与 doctor 的 `plugins.lingering`；清理里不要放永不落定的工作。
- 停机后再 `start()` 一个 App 的嵌入宿主改为新建 App。

##### 契约包

- **api-storage**：删函数 `createStorageGateway`、`getStorageEntries`、`aggregateStorageRoots`、`getStorageRootConflicts`、`resolveStorageEntryForRoot`、`resolveStorageByPath`，常量 `StorageCapabilities`，类型 `StorageProviderEntry`、`AggregatedStorageRoot`、`StorageRootConflict`、`StorageCapabilityRegistry`、`StorageCapability`；直接调 `caps.storage.use`。业务层不再跨提供者聚合存储根：此前网关枚举全部 storage 条目，按 URI 的根名路由到登记那个根的条目，`listRoots` 合并各条目的根；现在调用只转发给选中的那一家，由它按根名路由。往只读根写的报错随之由网关的「存储根 X 不支持 write」变为提供者的「存储根 X 不允许该操作 (writable)」，按文案匹配的要改。业务层 `BoundStorage` 恒有 `resolveLocalPath`、`readFileRange`、`watch`，选中的那一家不支持时调用同步抛「存储提供者不支持 x」。新增 `own`（类型 `OwnStorage`）：插件私有目录 `pluginData:/<目录名>/` 的视图，目录名在 `@aalis` 与不带作用域的包是包名去掉开头的 `plugin-`，别的作用域写成 `<作用域>+<名>`（`@acme/plugin-x` 是 `acme+x`）；只收相对路径，越出目录、宿主绝对路径、存储地址都抛错，`own.uri(path)` 给完整地址。插件名取不出目录名时绑定抛错，声明了 `storage` 的插件激活失败，不论用不用 `own`。第一方插件原有的数据路径不变。第三方存储提供者：按旧约定只登记几个根、与 storage-local 并存的，升级后只有选中的那一家生效，不报错；一个提供者要提供全部根，要换掉整套存储就做完整的提供者，由用户经服务偏好选中（见 [storage 服务](docs/services/storage.md)）。
- **api-process**：删 `createProcessGateway`，改用 `caps.process.use`（缺席时抛 `ServiceUnavailableError`）。
- **api-platform**：删 `PlatformAdapterEntry`、`getPlatformAdapterEntries`。辅助函数改收 `Pick<ServiceSelection<PlatformAdapter>, 'list'>`，返回的条目是 `ProviderEntry`（`use` / `id`，原 `instance` / `contextId`）。
- **api-remote-agent**（首次发布，以下相对 Harness 节的未发布版本）：删 `RemoteAgentEntry`；`resolveRemoteAgent` 收选择层的 `list`，返回 `ProviderEntry`。
- **api-llm**：删 `LLMModelEntry`（api-webui 的同名 REST 类型保留）。`resolveLLMModel` / `listLLMModels` 收选择层的 `list`，返回 `ProviderEntry<LLMModel>`；不给模型引用时先取调用方插件选中的那一条。按模型取写 `caps.llm.of('<provider>/<model>')`。绑定不再按实例缓存盖过章的对象，只在 `chat` / `chatStream` 的请求上盖调用方。
- **api-trigger**：`isActiveTrigger(phase, trigger, self)` 的第二参改为 `Pick<ServiceSelection<TriggerService>, 'list'>`，第三参由实例改为触发插件自己的条目 id。`createBotNames`、`archiveSwallowed` 改收选择层。生效者表改记条目 id，进程里有两个不同版本的 api-trigger 时彼此认不出。
- **带登记方法的契约**（api-agent、api-approval、api-commands、api-doctor、api-publish、api-session-manager、api-tools、api-webui）：`Bound*` 改为 `extends` 提供者接口，登记方法在业务层上（`caps.tools.use.register`、`caps.commands.use.command`、`caps.webui.use.definePage`、`caps.agent.use.registerPreprocessor` 等）。
- **api-commands**：指令登记改走资源口的 `registrar`。同一激活再登记同名指令是替换（只留一层），此前叠层；提供者在场时它拒收的登记（如指令名不合法）原样抛给调用方，此前只记 warn；本激活关闭时登记与原语同一拍撤回，不再等下游交接。缺席时登记照收，上线时重放失败只记 warn，重放到一半压上的那一层随之撤掉。
- **api-doctor**：`UnmetRoot` 新增 `{ kind: 'lingering', instance }`（「等待 X 的旧实例停下」），`PluginSnapshot` 带 `lingering`。按 `kind` 穷举的消费方补上这一支。
- **api-webui**：`PluginListItem` 新增必有的 `servicePreferences`（本插件偏好）与 `serviceSelections`（声明的服务此刻各落到哪一家、依据是什么），以及 `lingering`；REST 契约新增 `POST` / `DELETE /api/plugins/:instanceId/services/:name/prefer`。

##### 插件

- **plugin-storage-local**：只登记一个 `storage` 提供者（label「本地存储」，条目 id 即实例 id），全部根就绪后才登记，根在它内部路由。此前按根各登记一条（`${实例 id}/${根名}`），这些条目 id 与按根设的 storage 偏好随之失效：偏好不报错，按排名落回这唯一的一家，plugin-doctor 的 `services.preferences` 检查会报出，升级后从配置文件的 `servicePreferences` 里删掉。未知根同步抛「未知存储根: x（已注册根: …）」；跨根移动的报错改为「不能跨根移动」。
- **plugin-file-reader**：删去 agent 不支持预处理器时退到 `agent:input:before` 中间件的回退，不再声明 `hooks`。agent 提供者不支持预处理器时，文件附件不被处理，插件也不记日志。
- **plugin-user-relation**：包根导出的 `RelationStore` 构造参数由 `() => MemoryService` 改为 `MemoryService`，传业务句柄 `caps.memory.use`；`RelationService` 的构造参数 `embedding`、`consolidate` 选项里的 `llm.models` 与 `platform`、`findEventDuplicates` 选项里的 `llm.models` 由 `ServiceRef` 改为选择层 `ServiceSelection`。

#### 行为变化

- **core**：关闭一律异步，清理回调（`onDrain`、撤回、`onDispose`）不再在发起关闭的调用方的栈上执行（abort 监听器除外）；未 await 的管理动作返回时，目标可能尚未下线。
- **core**：关停依赖边对声明的服务（required 与 optional）在编排那一刻的全部对外提供者建，此前只对选中的那一家。整机停机时，经 `of(id)` 或 `list()` 条目用到的非选中者也等消费者关完才收尾。
- **core**：纯 required 依赖环里的成员先全部收尾再关，并记 warn（此前强制放行其中一边）。提供者因 required 依赖丢失退场时，随它一起失去全部提供者的 required 下游按传递闭包并入同一批。后一份关闭计划要等前一份计划里还没关完、依赖本计划成员所提供服务的消费者，加入在飞关闭不另设时限。
- **core**：偏好切换触发一次重算；外部 `prefer` 之后 `follow` 的重挂晚一个微任务。
- **core**：管理动作（`bounce`、`updateConfig`、`disable`、`unload`）的退场批另并入这样的 required 依赖方：去掉本批与别的计划正关着的提供者之后，它的服务无人提供（与依赖丢失同一判据）。偏好刚切到别的计划正关着的提供者时再关剩下那家，依赖方随这批先于提供者收尾，此前它不进任何一份计划。钉住的句柄（`list()` 条目、`follow` 的挂载句柄）失效时，`ServiceUnavailableError` 的消息改写成「钉住的那条登记已失效」。
- **core**：sticky 事件（`app:ready` / `app:started`）的补发在 App 存续期间一直有效，重启与停机都不清空。
- **core**：`provides` 按归属核对：本次激活以任何逻辑身份登记的条目都计入它；重复 `provide` 的劝告（devMode）只在同一激活、同一服务、同一 contextId 时出现。
- **core**：同一服务名以不同的描述符对象登记时照常登记，记一条 warn 点名两边（不看 devMode）。第三方契约的服务名带包名前缀，见 [契约约定](docs/design/contract-conventions.md)。
- **core**：插件 `name` 与实例 id 删去 `#` 禁令与 trim 后的危险键复查（只放宽）：规则只剩 trim 后非空、不是 `__proto__` / `constructor` / `prototype`，`name` 另不含 `:`。
- **core**：`provide` 处不再检查描述符是否来自另一份 core（定义校验处照旧拒绝）；内部的 `ForeignCoreError` 删除。注册被拒、插件或实例因此不会运行的一律记 error（定义或实例 id 校验失败、未声明 `reusable` 的多实例、注册时配置无法拷贝）；重名、禁用态的 `bounce`、`updateConfig` 的新配置无法拷贝仍记 warn。「装了两份 @aalis/core」的报错改指文档站地址。
- **runtime**：在根上提供 `host-logs`；启动与配置热重载时应用 `pluginServicePreferences`，全局 `servicePreferences` 同样随热重载生效，从文件里删掉的偏好同时从运行态撤回（此前手改需重启）。
- **plugin-webui-server**：插件列表带本插件偏好与此刻的选择；新增按插件设偏好的两条路由；全局偏好路由删去拒绝偏好时的 409 分支，配置文件拒写时回执改写「修好该文件后会按文件内容重载」（此前说以重启为准）；读日志改走 `host-logs`，宿主不提供时 `/api/logs/*` 回 503；`app:ready` 里先等插件状态静置再发现前端，bounce 不再误报未声明的服务；声明 `optional(contributions)` 与 `optional(hostLogs)`。
- **plugin-webui-client**：插件详情新增「服务偏好」一块与「现在用」一行；插件列表显示旧实例未停下的原因。
- **plugin-cli**：日志页读 `host-logs`，先补最近 2000 条再接实时；宿主不提供时日志页为空。
- **plugin-commands**：声明 `optional(tools)`（`@aalis/api-tools` 进 dependencies），`/status` 的工具数经它取。
- **plugin-session-manager**：会话的默认模型按 agent 插件的选择显示（含它的本插件偏好）。
- **plugin-agent**：默认模型与「偏好未生效」的提示按本插件偏好算。
- **plugin-doctor**：新增按插件的偏好检查 `services.preferences.<插件>.<服务>`（全局的仍是 `services.preferences.<服务>`）与 `plugins.lingering`。
- **plugin-tool-code-runner、plugin-tool-system**：激活前只看 `storage` 在不在；提供者不支持 `resolveLocalPath` 时，改为调用时报错，不再在激活时失败。
- **plugin-workflow**：每次运行带一个 `AbortSignal`，取消与拆卸会打断等待中的 `wait`、`agent`、`tool` 节点（`tool` 节点的 `toolCallContext.signal` 即它，覆盖调用方传入的；agent 回合本身不中止），拆卸等进行中的运行落定。
- **plugin-trigger-laya**（`private`）：托管的侧车停止宽限由 5 秒改为 3 秒，在 core 默认 5 秒的清理宽限内停下；`uses` 声明 `lifecycle`。
- **plugin-works-site**：`uses` 由 `app` 改为 `services`，按宿主实例认领目标的判据随之改为 `services.get(appService)`（每个激活的句柄各不相同）；同宿主同目标的第二个实例照旧激活失败。

#### 新增

- **@aalis/api-host-logs**（新包）：`hostLogs` 描述符（服务名 `host-logs`），`recent(limit, { before?, match? })` 取本轮启动以来最后若干条，`subscribe(listener, { history? })` 先补发最近若干条再送此后的每一条，按 `seq` 递增、不重不漏，订阅归本次激活。由宿主提供，runtime 的 `createHostLogs()` 是 Node 宿主的实现（历史读家目录的 `logs/latest.log`），runtime 导出的 `FileLoggerHandle` 为此新增 `path`（日志文件的绝对路径）。插件读日志流改走它，不再直接订阅 core 的 `LogHub`（architecture 守卫拦下 core 与 runtime 之外的引用）。
- **本插件偏好**：`services.prefer(name, id, { for })`、配置文件的 `pluginServicePreferences`、WebUI 插件详情的「服务偏好」。说明与「哪些服务不宜按插件分开选」见 [运行态与配置文档](docs/core/config.md) 的「服务偏好」一节。
- **`services.inspect(key, { for })`**：按那个插件的口径排列，选中的那一条带 `selected` 与 `basis`。
- **api-storage 的 `own`**：插件私有目录的视图，见上文契约包一节。
- **契约约定**：[docs/design/contract-conventions.md](docs/design/contract-conventions.md) 写下服务名、业务层、登记方法、在场判断、同步与异步、本插件偏好与业务调用入口的约定；现有契约与它不一致的地方另批收敛。

#### 修复

- 注入的 logger 抛错不再卡住插件状态机，`child` 派生失败也不外传。
- 清理超时之后新旧实例不再并存（见上文「旧实例停下之前不起新实例」）。
- 依赖丢失引起的连带退场按传递闭包成批，下游收尾时不再失去上游；前一份管理计划里还没收尾的消费者不再被后一份计划越过。
- plugin-webui-server：`app:ready` 里等待期间本实例被 `bounce`、`disable` 或 `unload` 关掉，醒来不再登记前端、不再监听端口（此前再 bounce 报 EADDRINUSE、停用后端口仍应答）。
- 一段操作固定在同一家：memory-vector（算向量与记 `modelId`、判方法与删除落盘）、user-profile、adapter-onebot 的合并转发展开、media 的描述回写、memory-summary 的压缩、paper 的发布与提名，在换提供者的空档里不会一半打到旧的、一半打到新的。
- WebUI 页面里的文件单元格在 storage 缺席时不再回 500。
- plugin-workflow 拆卸之后不再补触发过期的单次任务、不再写盘。
- plugin-doctor：`plugins.pending` 在没有缺服务的插件时写「无缺服务的插件」。此前写「无未就绪插件」，而在等别的插件启动、在等自己的旧实例停下的插件仍是 pending，与这句不符；它们照旧分别在 `plugins.waiting` 与 `plugins.lingering` 里报。
- plugin-webui-server：启用、改配置、重载与新建实例之后，插件不缺服务、在等自己的旧实例停下时，回执写「尚未激活：等待 <实例> 的旧实例停下」，此前只写「尚未激活，结果以插件列表为准」。设服务偏好（全局与按插件）时提供者不存在，404 的说明改为中文。
- create-aalis：full 档查插件目录时，`--registry` 指向的源回 200 却没有官方插件（镜像源多不支持检索），提示是哪个源、可以加 `--registry https://registry.npmjs.org` 重试；此前不提示，只有检索才列得出的官方插件一个都不装。

### Harness：新 WebUI、会话协议、审批、家目录与白纸等

删除跨会话委派工具，`recent_messages` 提档，在线白纸（第一批），房间会话钉死出生平台、会话列表分区与停止键停掉子进程，宿主通知延续调用者的身份，send_attachment 的格式签名移入新包，作品提名与上站，戳一戳按目标区分点名，工具搜索的能力目录，家目录（第一部分与第二部分），会话协议与会话服务（新 WebUI 的第一部分），审批（新 WebUI 的第二部分，取代 session-confirm 的确认链），新 WebUI 的其余各部分（管理推送与登录加固、外壳与会话设置、页面契约第二版、插件前端、控件比例、插件区与深度思考档位、需要处理与用量、后台任务），删除自档案，删除第三方行为指令，收尾第一批，改用 node:sqlite，上手与故障说明，报错普查第二批，检查与收尾，全量压缩与按比例触发，会话来源字段，真实用量、裁剪标记与条数线，工作会话的结构性放行，结构化摘要，触及解析与受保护清单，设置层表与场所，以及凭据文件的权限与时间线里的图片。本节已合入 2026-10-01 发布的 core 0.19.1 与 schema-config 0.14.0。删除跨会话委派工具与 `recent_messages` 提档两节不需要抬包间依赖下限。其余各节要抬的下限列在各节里，一律抬到本批的新版本，即高于现已发布的 `@aalis/schema-message` 0.9.1、`@aalis/schema-config` 0.14.0、`@aalis/api-tools` 0.10.0、`@aalis/api-session-manager` 0.10.0、`@aalis/api-webui` 0.11.1、`@aalis/api-host-config` 0.1.0、`@aalis/api-gateway` 0.8.0、`@aalis/api-process` 0.8.0、`@aalis/api-code-sandbox` 0.6.0、`@aalis/api-memory` 0.7.1、`@aalis/api-agent` 0.9.1、`@aalis/api-platform` 0.9.0、`@aalis/api-authority` 0.10.0、`@aalis/api-storage` 0.7.0；新包对其余既有包的下限（如 plugin-paper 对 `@aalis/api-gateway` 写 `>=0.7.0`、plugin-remote-agent-cursor 对 `@aalis/util-network-guard` 写 `>=0.6.2`）用到的接口在已发布版本里都有，不必抬。`@aalis/core` peer 的下限见 core 0.20 节。

相对已发布的版本（tag `core@0.19.1`），本节改动过的包：

- 新包（17 个，首次发布 0.1.0）：api-approval、api-checkpoint、api-host-paths、api-publish、api-reach、api-remote-agent、api-session-protocol、api-todo-list、plugin-paper、plugin-publish-review、plugin-reach、plugin-remote-agent-cursor、plugin-session-server、plugin-usage-stats、plugin-works-site、util-media-signature、util-offline-render。
- 删除（2 个）：api-session-confirm、plugin-session-confirm 在「审批」一节删除，发布时对它们执行 npm deprecate，不再发新版。
- 不发布：plugin-trigger-laya、plugin-webui-client-example 是 `private` 包，有改动也不发布到 npm。
- 有代码或契约改动（76 个）：schema-config、schema-message、runtime、create-aalis、create-aalis-plugin、api-agent、api-authority、api-code-sandbox、api-commands、api-doctor、api-gateway、api-host-config、api-llm、api-media、api-memory、api-package-manager、api-persona、api-platform、api-process、api-session-manager、api-storage、api-tools、api-trigger、api-webui、plugin-adapter-onebot、plugin-agent、plugin-asr-openai、plugin-asr-whisper-cpp、plugin-authority、plugin-checkpoint、plugin-cli、plugin-code-sandbox-os、plugin-commands、plugin-doctor、plugin-draw、plugin-embedding-ollama、plugin-file-reader、plugin-flow-control、plugin-gateway、plugin-image-sender、plugin-llm-deepseek、plugin-llm-ollama、plugin-llm-openai、plugin-maimai、plugin-mcp-client、plugin-media、plugin-memory-history、plugin-memory-inmemory、plugin-memory-mongodb、plugin-memory-sqlite、plugin-memory-summary、plugin-memory-vector、plugin-message-archive、plugin-office、plugin-okx-trading、plugin-package-manager、plugin-persona、plugin-process-local、plugin-scheduler、plugin-session-manager、plugin-skills、plugin-storage-local、plugin-subtask、plugin-todo-list、plugin-tool-browser、plugin-tool-code-runner、plugin-tool-onebot、plugin-tool-search、plugin-tool-session、plugin-tool-system、plugin-tools、plugin-user-profile、plugin-user-relation、plugin-webui-client、plugin-webui-server、plugin-workflow。
- 只改了注释或 README（4 个）：api-flow-control、plugin-trigger-policy（去掉跨会话委派的提法）、api-workflow（`AgentNodeSpec.sessionId` 的说明）、api-hooks（README）。Harness 的改动不需要为它们发版；它们在 core 0.20 节另有改动，随它发布。
- 编译产物不变（2 个）：plugin-embedding-openai、plugin-websearch-serper 只删了为 `secret` 写的类型导入（编译后擦除）与 api-webui 开发依赖，编译出的 JS 与类型声明不变（只差 source map 行号与 devDependencies），运行行为不变。两者在 core 0.20 节另有改动，随它发布。
- 各节末尾的「发布档位」只是那一节改动的依据；本次一律按次版本发布，见本次发布开头。

#### 删除跨会话委派工具（@aalis/plugin-tool-session、@aalis/schema-message、@aalis/api-persona、@aalis/plugin-persona、@aalis/plugin-agent）

plugin-tool-session 删除跨会话委派工具组 `session-delegate` 及其两个工具，出于安全原因，不提供开关：

- `list_known_sessions` 不按调用者过滤，把最近活跃的全部会话连同各自最后一条消息的前 80 字交给任何触发者。群成员让 bot 列出会话，owner 的 WebUI 聊天和其他人私聊的最新一句都会显示出来。
- `delegate_to_session` 让多人平台上的任何人都能把任务派进任意已知会话，包括 owner 的 WebUI 会话。目标会话按自己的记忆与工具组推理，回复最多 2000 字原样交回发起会话。按发起者回填的授权身份（`actor`）只挡住需要等级的工具，目标会话里不需要等级的工具和它的聊天内容照样可达。它还能借 bot 向别的群或私聊发消息（私聊默认不在 flow-control 的限速作用域内），任务正文会永久写进目标会话的历史。

会话之间的协作将以「会话间消息」重新设计：权限跟随消息链的源头，工具取接收会话自己的，会话之间互不信任。新接口按那时的形态提供，不恢复这两个工具。

对用户的影响：

- 这次删除没有覆盖跨会话读取：plugin-memory-history 的 `recent_messages` 与 `list_known_sessions` 用同一个后端查询，同样不按调用者过滤。它在本批另行提档，见下文「`recent_messages` 提档」。
- QQ（onebot）与 WebUI 里都不能再列出会话、向别的会话派发任务。在私聊里让 bot「去某个群禁言某人」这类用法随之失效；plugin-tool-onebot 的群管理工具接受 `group_id`，当前会话开了对应工具组时可以直接指定目标群。
- session-manager 平台档或会话配置的 `enabledToolGroups` 里写着 `session-delegate` 的，这一项变为无效项：启动与热重载都不报错、不告警（数组项不按 schema 裁剪，`multiselect` 只校验元素类型），该项不再匹配任何工具，可以手动删掉。
- plugin-tool-session 的配置项 `crossSessionEnabled` 与 `crossSessionDefaultTimeoutSec` 删除。runtime 在启动与热重载时按 schema 裁掉这两项并写回配置文件，记一条 warn。
- plugin-tool-session 不再依赖 `events`、`hooks`、`platform`、`persona`、`flow-control` 服务，也不再挂 `agent:input:before` / `agent:turn:after` 中间件。
- plugin-agent 对 `triggerType: 'proactive'` 的消息不再解析 `proactive:from:<sid>` 形式的 `source`：系统块里不再有「源会话 ID」一行和读取源会话历史的提示，消息 `metadata` 不再带 `sourceSessionId`（第一方没有读取方）。workflow agent 节点的消息不带这种 `source`，呈现不变。

**破坏性变更与迁移**：

- **`@aalis/schema-message` 删除 `IncomingMessage.proactiveDepth`**：委派链深度，唯一的写入方与读取方都是委派工具。读写它的代码删掉该字段。`source` 字段说明里的 `'proactive:from:<sid>'` 示例一并删除。`triggerType: 'proactive'` 保留，第一方的生产者现在只有 workflow 的 agent 节点。
- **`@aalis/api-persona` 删除 `PersonaService.getSessionState`**：唯一的调用方是委派工具，用来把目标会话的结构化状态附在委派结果里；plugin-persona 的实现一并删除。会话状态持久化（`statePersistence`）与「上一轮状态」注入不变。自研 persona 实现可以删掉这个方法；调用过它的第三方代码改为自己保存需要的状态。
- 调用 `list_known_sessions` / `delegate_to_session` 的 skill、workflow `tool` 节点或提示词需要删掉相应步骤，工具不存在时调用会返回「工具未找到」。

要发布的包与档位（0.x 次版本可删公开 API）：plugin-tool-session、schema-message、api-persona、plugin-persona 按 minor 发布；plugin-agent 按 patch 发布。plugin-flow-control 的 `scopes` 配置说明去掉了「委派闸门」，只改说明文字，按 patch 发布。本节不需要抬任何包间依赖下限：删掉的字段与方法在第一方已没有使用方，plugin-tool-session 去掉了对 api-flow-control、api-hooks、api-persona、api-platform 的依赖。暂不升级 plugin-tool-session 的，委派工具仍在。要在旧版里关掉委派，把 plugin-tool-session 的 `crossSessionEnabled` 设为 `false`（旧版默认 `true`），或从多人平台的 `enabledToolGroups` 里去掉 `session-delegate`。

#### `recent_messages` 提档（@aalis/plugin-memory-history）

`recent_messages` 改为声明 `risk: 'sensitive'`，与 plugin-tool-session 的 `session_get_history` 同档：等级 0 的调用者被权限守卫拒绝（返回「权限不足」），等级 1 起照常可用，不弹确认。此前不声明 risk，按 public 处理，开了 `session-history` 组的会话里任何触发者都能调用。

原因：这个工具查的是别的会话。它默认排除当前会话；`scope: 'same-platform'`（默认）返回同平台别的群与别人私聊的消息原文，`scope: 'cross-platform'` 不按平台过滤，还包括 owner 的 WebUI 会话，每次最多取到 memory 后端的 `crossSessionMaxLimit` 条（默认 1000）。此前以跨群感知为由维持 public；删除跨会话委派工具后，它与 `session_get_history` 同属跨会话读取，按读类工具的约定定为 sensitive。

对用户的影响：

- 裁决按授权身份：多人会话里未被点名的 interval 回合，授权身份为无主体，按默认等级裁决，模型在这类回合里同样调不到它。
- 未装 plugin-authority 的部署，执行守卫缺席时按 fail-closed 处理，`recent_messages` 对所有调用者都不可用，与 `session_get_history` 相同。
- plugin-workflow 从 WebUI 的运行按钮或 workflow 自己的触发器（cron、interval、once、event）启动时没有调用者，以匿名身份运行，按默认等级裁决：调用 `recent_messages` 的 `tool` 节点被拒，`agent` 节点里的模型同样调不到它。经 `workflow_run` 工具启动的 workflow 以调用者的授权身份运行各节点，由等级 1 起的用户触发时照常可用。
- plugin-mcp-server 默认不再暴露 `recent_messages`：`sensitive` 展开后的可见性是 `restricted`，而 `allowRestricted` 默认关闭，ListTools 不列出、CallTool 拒绝。只打开 `allowRestricted` 还不够，MCP 调用的身份是 `mcp` / `mcp-client`，默认等级 0，仍会被拒；要用须同时把这个身份设为等级 1，或按下文设置 `authorityOverrides`。
- 被动注入不变：`injectEnabled` 开启（默认）时，其他会话的近期消息原文照常注入每个回合的提示词，不经工具与权限守卫。注入范围跟随 `scope`，这一项同时是工具的默认作用域：默认 `same-platform` 取同平台其他会话，含别人与 bot 的私聊；设为 `cross-platform` 时还包括 WebUI 等其他平台的会话，这部分同样不受本次提档约束。注入内容另受 `limit`、`maxAgeMinutes`、`perSessionLimit`、`excludeCurrentSession` 约束。私聊内容经注入进入群回合这一点本批维持原样；不需要的关掉 `injectEnabled`。

**迁移**：要让等级 0 的调用者继续使用，把需要的用户设为等级 1，或在配置文件的 `authorityOverrides` 里把 `tool:recent_messages` 设为 `0`。后者按能力全局生效，会同时对多人平台上等级 0 的群成员放开，等于撤销这次提档。匿名运行的 workflow 没有单独放行的办法，要保留这类用法，改由等级 1 起的用户经 `workflow_run` 触发。

发布档位：plugin-memory-history 按 minor 发布。这是有意收窄一项此前刻意维持 public 的能力，属于要附迁移路径的行为变化；0.9.1 那批按 patch 发布的收紧修的是非预期的默认值，性质不同。本节不需要抬任何包间依赖下限。

#### 在线白纸（第一批）（新包 @aalis/api-remote-agent、@aalis/plugin-remote-agent-cursor、@aalis/plugin-paper；@aalis/schema-message、@aalis/api-tools、@aalis/api-memory、@aalis/plugin-agent、@aalis/plugin-message-archive、@aalis/plugin-memory-vector、@aalis/plugin-memory-history、@aalis/plugin-tool-session、@aalis/plugin-user-relation、@aalis/plugin-user-profile、@aalis/plugin-llm-deepseek、@aalis/plugin-subtask、@aalis/plugin-storage-local、@aalis/plugin-checkpoint、@aalis/plugin-adapter-onebot）

房间里真人提需求，模型调 `paper_task` 把任务交给远端编码代理（第一个提供者是 Cursor 云端代理）；宿主在房间里回显原文、排队、按天记账，跟踪每一轮到终态、取回成品、按轮入账，完成后以宿主通知回到房间，模型用 `paper_send` 把图片、GIF、MP4 或单个网页发回。说明见 `docs/plugins/plugin-paper.md`，安全边界与残余风险见 `docs/concepts/security-model.md`「远端代理与白纸」一节。

新包：

- `@aalis/api-remote-agent` 0.1.0：`remote-agent` 服务描述符与提供者接口 `RemoteAgentProvider`；`resolveRemoteAgent` 按提供者实例 id 精确取，取不到返回 `undefined`，不回落到偏好胜者或别的提供者；`egressWithin`（出网判定，`unknown` 按 `open` 算）、`artifactRelProblem`（成品相对路径的净化规则，提供者与写入口共用）、`isTerminalRun`、`RemoteAgentError` 与 `isRemoteAgentError`（按 `name` 认，装有两份契约包时也认得）。每轮费用 `RunCost` 只有计入额度的花费 `cents`，不带 token 数。
- `@aalis/plugin-remote-agent-cursor` 0.1.0：Cursor Cloud Agents API v1 提供者，可多实例。激活时不连网；首次 `ready()` 校验鉴权与模型参数（参数须写全并等于 `/v1/models` 的某个变体，默认 `grok-4.7`、`reasoning_effort: high`、`context: 256k`、`fast: 'false'`）；账号标识取 `/v1/me` 的 `userId`（整数）的哈希；每轮花费取 `chargedCents` 与 `rawCostCents` 的较大者（文档写计划内额度的用量 `chargedCents` 为 0），`/usage` 里的 token 数是一轮里全部模型调用的累计、不是上下文长度，不交出；出网方式取自配置 `egressMode`（默认 `unknown`），标「未核实」。key 只在宿主进程里用，错误与日志去掉 key 片段与查询串；成品经 `safeFetch` 下载、边读边计字节，单个成品取不到下载链接时只拒收这一件。列代理、列轮次按 `nextCursor` 取完所有页（每页 100 条），取不全时整次抛错（响应形状认不出、超过 50 页、下一页标记出现过时抛 `unavailable`，带标记取到空页时抛 `transient`），不把已取到的当完整列表；产物列表形状认不出时同样抛 `unavailable`。
- `@aalis/plugin-paper` 0.1.0：白纸枢纽。工具 `paper_task`、`paper_status`、`paper_cancel`、`paper_send`（`paper` 分组，不声明 risk）；运行驱动（每块白纸一条队列、出队时重跑受理的核对、先落盘再调远端、开轮认领（结果未知时轮次列不出来、或重启接回时提供者等满上限仍不在场，就留在开轮中等下次认领，不重发、不判失败；第一次认领失败挂 `claim-failed` 告警，owner 可以放弃跟踪，之后列得出轮次时那一轮记到这件任务名下、不当成自唤醒，还没到终态的请远端取消）、单轮时长计时器、核对与自唤醒处置、删代理前结清费用（取不到的按估计入账）、换新（代理累计花费超过 `rotateAfterCents` 或 owner 操作；不按 token 数）、闲置归档、定期清空、重启接回）；完成通知（失败原因与白纸停开的说明只写宿主撰写的类别，提供者报错的原文只进日志）与待交付提示；WebUI 白纸页（白纸、任务、成品、账本、告警；任务表可取消、放弃跟踪、核销预留）与诊断项 `paper.config`（核对时列代理或列轮次连续 3 次失败报 warn，写类别与次数，提供者停用或移除后不再报；认领失败后仍在开轮中的任务报 warn，与放弃跟踪同一判据）。`paper_cancel` 远端取消失败时回包只写类别，提供者报错的原文只进日志。记录文件在 `pluginData:/paper/ledger.json`，读不出时远端任务一律不开、原文件不覆盖。

契约新增：

- `@aalis/schema-message`：`IncomingMessage.hostNotice?: { kind; id?; untrusted? }` 标记宿主撰写的事件通知；`WellKnownKinds.HostNotice`（`'host-notice'`），出口前缀 `[宿主通知]`；常量 `DIRECTIVE_KINDS`（`CrossSessionDelegation` 与 `HostNotice`），表示宿主或系统撰写、不是任何人发言的指令类 kind。
- `@aalis/api-tools`：`ToolCallContext.inbound?: { source?: string }`，只由 plugin-agent 的工具循环填写，`source` 取本回合入站消息的 `source`。workflow 节点、mcp-server 等自造上下文的调用方不填。需要「真人当面发起」判据的工具应把缺省当作不满足。
- 会话设置项（由插件登记，见「新 WebUI：外壳、会话与插件登记的会话设置」一节）：plugin-paper 登记 `paperEnabled`、`paperName`、`remoteAgentTypes`、`remoteAgentUserDailyCents`、`remoteAgentUserDailyTasks`、`remoteAgentRoomDailyCents` 六项，只对房间适用、只能设到场所为止，建子会话时不复制；`@aalis/api-memory` 导出类型 `MemoryRecallScope`（`'session' | 'platform' | 'all'`）与设置项定义 `MEMORY_RECALL_SCOPE_SETTING`（键 `memoryRecallScope`），跨会话取料的插件各自登记这同一份定义，它随子会话复制。

行为变化：

- plugin-agent：带 `hostNotice` 的消息以一条 system 消息呈现（`[宿主通知]`、正文，再接 `untrusted`），不推当前 user 消息；`turn-context` 与 `turn-hint` 两个锚位先找本轮指令块（`metadata.injector` 属于 `DIRECTIVE_KINDS`）、落在它之前。顺带修正：proactive 回合里 `turn-hint` 此前落在最后一条 user 之前，即历史内部，现在落在任务块之前。工具调用上下文填写 `inbound`。
- plugin-message-archive：宿主通知归档为 `role: 'notice'`、`kind: 'host-notice'`，不带 `name`，`metadata.hostNoticeKind` 记子类；只归档 `content`，`untrusted` 不写进消息与 metadata。flow-control 禁言期的影子归档走同一条路径。
- plugin-memory-vector：宿主通知不入向量库；被动召回与 `memory_recall` 的上下文扩窗不再把指令类消息作为邻居带出，因此 workflow agent 节点代发的任务指令也不再随扩窗出现。按会话配置 `memoryRecallScope` 收窄召回：取插件配置与房间范围中较窄的一个，`memory_recall` 的 `scope` 参数放不宽。新增可选依赖 `session-manager`。
- plugin-memory-history：房间 `memoryRecallScope` 为 `session` 时不做跨会话注入，`recent_messages` 返回「本房间的召回范围限于本会话…」；为 `platform` 时插件配置或工具参数写 `cross-platform` 也按 `same-platform` 查。跨会话注入与 `recent_messages` 按 `DIRECTIVE_KINDS` 排除别的会话的宿主通知与代发任务指令：此前试点群的宿主通知正文会进同平台其他会话（包括 owner 私聊）的注入，workflow 代发的任务指令也一样。新增可选依赖 `session-manager`，依赖加 `@aalis/schema-message`。
- plugin-tool-session：`session-history` 服务在插件 `scope` 与平台规则之前先按当前房间的 `memoryRecallScope` 裁决（`session` 时只能读本会话，`platform` 时跨平台拒绝），一处管住 `session_get_history` 与 `onebot_get_session_history`。新增可选依赖 `session-manager`。
- plugin-user-relation：宿主通知不计入提取计数；三条读取路径的历史窗口改按 `DIRECTIVE_KINDS` 过滤（跨会话读取的 `excludeKinds` 同样）。房间 `memoryRecallScope` 为 `session` 时，注入只留本会话的事件，不出「所属跨会话话题」与「最近热点（全局）」；人际关系与关注的事物照常注入，查询工具不受影响。新增可选依赖 `session-manager`。
- plugin-user-profile：用户事实提取的历史窗口改按 `DIRECTIVE_KINDS` 过滤。不读 `memoryRecallScope`，参与者事实照常跨会话注入。
- plugin-llm-deepseek：system 位置归一化的豁免由「injector 为代发任务」扩为「injector 属于 `DIRECTIVE_KINDS`」，宿主通知块保持 system。
- plugin-subtask：`create_subtask` 复制父会话配置时不带白纸与远端代理的六项。
- plugin-storage-local：新增内部根 `paper`（家目录的 `stage/paper/`，kind `paper`），不受 `roots` 影响；激活时会建这个目录。
- plugin-checkpoint：kind 为 `paper` 的根不记录。
- plugin-adapter-onebot：
  - `kind: 'file'` 的出站附件在文字与消息段之后上传：群会话调 `upload_group_file`，私聊调 `upload_private_file`；内容只用 `base64://`，超过 10 MiB 的 storage 文件、超限的 http 链接拒发；文件名去掉 `/` 与 `\`；上传不重试；v12 连接不支持。适配器对象新增非标准扩展方法 `uploadFile`（不进 `@aalis/api-platform` 契约）。此前 file 附件只打 debug 后跳过。
  - 视频不超过 10 MiB 时改为 `base64://` 内联（此前 storage 视频交宿主的 `file://` 路径，http 视频原样交 URL，实现端在容器里时读不到宿主路径）；http 视频现在由 Aalis 流式下载，超过上限的仍交原 URL。storage 附件先量大小再读，超限的不整份读进内存。
  - 图片、语音、视频按文件头分流（格式签名在新包 `@aalis/util-media-signature`，与 `send_attachment` 的白名单是同一份）：能内联的格式走消息段；认得出、但不能内联的（BMP、AVIF、HEIC 图片，MKV、AVI 视频，以及与附件 `kind` 不符的媒体）改经群文件、私聊文件上传，没有名字时文件名为类型加格式（如 `image.bmp`）；都认不出的拒发并记 warn（见下文破坏性变更）。超过 10 MiB 的 storage 媒体改交宿主路径之前同样核对（按字节区间读出开头 4 KiB），超过 10 MiB 又不能内联的不发。依赖加 `@aalis/util-media-signature`。
  - 投递失败记录（`outbound-delivery-failed`，只对 `source: 'agent'`）覆盖文字发送、附件物化（含文件头不符的拒发）与上传三处失败，每条出站消息至多一条；正文由「经多次重试仍未能送达」改为「(可能包含图片、媒体或文件)未能送达对方」。

**破坏性变更与迁移**：

- **plugin-adapter-onebot 出站媒体按文件头分流**：以消息段发出的只有图片 PNG、JPEG、GIF、WebP，语音 WAV、MP3、OGG、FLAC、AMR、SILK、M4A，视频 MP4、MOV、WebM。BMP、AVIF、HEIC 图片与 MKV、AVI 视频此前按图片、视频消息段发出，现在以群文件、私聊文件发出，超过 10 MiB 的不发；认不出的格式（如 SVG、TIFF 图片）此前照发，现在拒发并记 warn。`send_attachment` 发出的同样受约束。要以图片、视频消息发出，先转成上面的格式。视频与文件改走 `base64://` 依赖实现端接受这种形态；未确认过的实现端，升级后先在测试会话里发一次视频与文件核对。
- **plugin-storage-local 保留根名 `paper`**：`roots` 里名为 `paper` 的用户根会被跳过并记 warn，内部根优先。自建了同名根的，改名后同步修改引用它的 URI。
- plugin-memory-vector 的扩窗不再带出 workflow 代发的任务指令，proactive 回合的 `turn-hint` 落点前移，都是行为变化，无需迁移。

要抬的依赖下限：

- `@aalis/schema-message`（`hostNotice`、`WellKnownKinds.HostNotice`、`DIRECTIVE_KINDS`）：plugin-agent、plugin-message-archive、plugin-memory-vector、plugin-memory-history、plugin-user-relation、plugin-user-profile、plugin-llm-deepseek、plugin-paper 抬（plugin-memory-history 是新增依赖，现写 `>=0.9.0`）。`DIRECTIVE_KINDS` 是运行时导入，装到旧版 schema-message 时这些包加载失败。
- `@aalis/api-tools`（`ToolCallContext.inbound`）：plugin-agent、plugin-paper 抬。
- `@aalis/api-memory`（`MEMORY_RECALL_SCOPE_SETTING`、`MemoryRecallScope`）：plugin-memory-vector、plugin-memory-history、plugin-tool-session、plugin-user-relation 抬（现写 `>=0.7.0` 或 `>=0.7.1`）。`MEMORY_RECALL_SCOPE_SETTING` 是运行时导入，装到旧版 api-memory 时这些包加载失败。
- 三个新包之间与新包对既有包的下限，现写的是开发时的当前版本号（如 plugin-paper 对 api-session-manager 写 `>=0.10.0`），发布时按上面各条一并抬到本批的新版本。

发布档位：三个新包按 0.1.0 首发。plugin-adapter-onebot（媒体格式收窄）、plugin-storage-local（保留根名）按 minor 发布，附上面的迁移；schema-message、plugin-memory-history、plugin-tool-session 在本节之前已定为 minor。api-tools、api-memory 只做加法，plugin-agent、plugin-message-archive、plugin-memory-vector、plugin-user-relation、plugin-user-profile、plugin-llm-deepseek、plugin-subtask、plugin-checkpoint 是修复与加法，按 patch 发布。

#### 房间会话钉死出生平台、会话列表分区与停止键停掉子进程（@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/plugin-agent、@aalis/plugin-persona、@aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-tool-session、@aalis/plugin-webui-server、@aalis/plugin-workflow、@aalis/api-process、@aalis/plugin-process-local、@aalis/plugin-tool-system、@aalis/api-code-sandbox、@aalis/plugin-code-sandbox-os、@aalis/plugin-tool-code-runner）

IM 房间（群与私聊）不论从哪个入口驱动，都按房间自己的出生平台选平台档，跨会话召回的同平台也按出生平台算，入口平台只用来认出说话的人；会话带上种类与出生平台，会话列表按种类分区，IM 房间按首条真人入站收录；停止键能停掉 exec 与代码执行的子进程；code-sandbox-os 的启动探测不再拖满停机宽限。不需要改配置。

行为变化：

- 房间会话钉死出生平台：IM 房间建档时记下出生平台（见「会话来源字段」一节），session-manager 对有出生平台的会话（子会话按根会话）按出生平台选档、忽略传入的入口平台，入口平台只对没有出生平台的会话（WebUI、CLI 等）起作用。从 WebUI 往 QQ 群或私聊插话，这一轮按 onebot 的平台档选工具组、人设与模型，回复照常发进群里；此前按 webui 档运行，拿得到 webui 档开放的全部工具组。会话设置显示的继承来源、`/session` 的来源、persona 的会话环境与 token 快照都按同一口径。钉死只管继承链，会话自身配置里的覆盖仍然优先：此前从 WebUI 驱动群回合时建出的子任务，若已把 webui 档复制进自身配置，要在会话设置里清掉这些键或归档这些子任务。
- persona 的会话环境按出生平台取当前平台、自己的账号与会话类型，说话人信息照旧取自消息；入口与出生平台不同时加一行「当前消息经 `<入口平台>` 发来」。此前从 WebUI 往群里插话时写的是「当前平台：webui」，没有会话类型与 bot 在群里的账号。
- 跨会话召回按出生平台：plugin-memory-history 的被动注入与 `recent_messages` 的 `same-platform`、plugin-memory-vector 被动召回与 `memory_recall` 的同平台可见范围、plugin-tool-session 的 `session-history` 服务的同平台裁决（插件的 `scope: platform` 与会话设置 `memoryRecallScope` 为 `platform` 时），对 IM 房间都取出生平台作当前平台，不论从哪个入口驱动；没有出生平台的会话（WebUI、CLI 等）照旧取入口平台。此前从 WebUI 往群里插话时按 webui 算：同平台注入与 `recent_messages` 取的是 owner 其他 WebUI 会话的原文，同平台别的群反而不在；向量召回取的是 WebUI 会话的记忆，本群与同平台别的会话的记忆被滤掉；`session_get_history` 拒读同平台别的群。消息落库记下的平台仍是入口平台，owner 从 WebUI 往房间插的话与那一轮的回复记为 `webui`，不进同平台别的房间的 memory-history 注入。
- 自动标题：从 WebUI 往 IM 房间插话不再给房间生成标题，也不经标题路径建档；此前会用 owner 的那句话给房间起标题。
- IM 房间收录：有出生平台的房间，首条真人入站（不带 `source`）到达即登记（状态 `waiting`）；群取群名、私聊取对方昵称，只采信出生平台自己的入站带的名字，缺省用会话 ID，名字还是 ID 时由后到的原生入站补上。带 `source` 的内部注入（workflow、定时任务、空闲开话题、宿主通知、好友申请等合成通知）不登记。部署后来过真人消息的群与私聊都会列进会话列表的房间区；此前只有执行过 `/session.set`、开过子任务或从 WebUI 插过话的房间才登记。`createChildSession` 兜底建档的房间以会话 ID 为名。
- 会话状态：`inbound:message` 不再把会话翻成 `active`，改为回合开始时（`agent:input:before`）翻转，同一个中间件在回合结束时把仍为 `active` 的会话按这一轮的结局收口（出错为 `error`，其余为 `completed`），这是唯一的收口。群里只有消息、bot 没开口的房间不再显示「进行中」；被后面的输入中间件拦下或抛错的回合也不再停在「进行中」。未装 agent 时会话不再翻 `active`。同一会话并行多轮（后台任务的结束通知、白纸通知与真人回合各占一条 lane）时按会话计在飞的回合，最后一轮结束才收口；回合中途发出的出站消息不再收口。此前 `outbound:message` 与 `agent:turn:after` 也各收口一次：`send_attachment`、`paper_send` 在工具执行中发出附件时会话就显示已完成，并行的另一轮结束时同样提前收口。`ensureSession` 未命中建档时 `status` 缺省按有没有回合在跑定，有为 `active`，否则为 `waiting`（此前一律 `active`，首条消息是指令的 CLI 会话靠指令回复的出站收口）。
- 停止键停掉子进程：exec、run_python、run_javascript 把调用的中止信号交给子进程，按进程组停掉（POSIX 先 SIGTERM、宽限 2000ms 后 SIGKILL，Windows 立即结束整棵进程树），回合随即结束；此前要等命令跑完或超时（`maxTimeout` 默认 300000ms）。被信号结束的结果带 `aborted: true` 与 `message`（exec 为「命令已中止」，代码执行为「代码已中止」）；中止前已自行退出、或结束时没有终止信号的，按实际退出回报并加 `note: '调用已中止'`。已转到后台的调用不随停止键中止，见「后台任务」一节。中止只打原进程组：主动脱离进程组的后代（`setsid` 等守护化写法）在 exec、无沙箱与 macOS 沙箱路径上停不掉，Linux bwrap 路径有 pid 命名空间。Windows 中止路径只有单元用例，未在 Windows 上实测；Linux bwrap 路径的中止已在 Docker 容器里实测（arm64，Debian 12 的 bubblewrap 0.8.0，非 root 用户）：外层 bwrap 被 SIGTERM 结束，结果带 aborted，沙箱内的脚本随即停止，用 setsid、detached: true 脱离进程组的后代也一并结束。
- code-sandbox-os 的启动探测改经 `spawn` 并带本次激活的 `lifecycle.signal`，退出码为 0 才算有后端。启动器挂住时停用或停机随即中止探测，不再等满 5000ms 的探测超时，也不再因此被判「未在宽限内停止」转为 error。Linux 的探测命令补上 `--dev /dev --proc /proc`，与正式运行的挂载一致：只放开 seccomp、挂不了 `/proc` 的容器里此前探测报 bwrap 可用、之后每次运行都失败，现在探测为 none，按规则失败关闭。
- token 快照：plugin-webui-server 不再发 `token:request`，改由会话服务发，IM 房间的不带 `platform`；plugin-agent 收到不带 `platform` 的请求时依次取会话（子会话取根会话）的出生平台与 `webui`。此前 webui-server 自己按已注册的平台名解析会话 ID 前缀。

新增：

- `@aalis/api-session-manager`：`SessionInfo` 的 `kind`（必填）与 `originPlatform`；类型 `SessionKind` 与纯函数 `sessionKind`（有父会话为 `task`，有出生平台为 `room`，其余为 `owner`），类型 `InheritanceSource`、`SessionInheritance`；服务方法 `resolveInheritance`。
- `@aalis/api-process`：`SpawnOptions.signal`。plugin-process-local 实现它，并导出宽限常量 `ABORT_KILL_GRACE_MS`（2000）。
- `@aalis/api-code-sandbox`：`SandboxRunRequest.signal`，plugin-code-sandbox-os 转交给 process 服务。
- plugin-tool-code-runner：代码执行的结果带 `aborted`、`message`、`note`。

**破坏性变更与迁移**：

- **`@aalis/api-session-manager` 删除 `SessionManagerService.resolveInheritedDefaults`**：改用 `resolveInheritance(sessionId, platform?)`，原返回值即它的 `.values`，另回选档的平台与平台类型、每个键的来源层。自研 session-manager 要实现 `resolveInheritance`，并按出生平台钉死平台档，否则新版 plugin-agent 的 `/session` 调用会抛 TypeError。
- **`SessionInfo.kind` 为必填字段**：由 session-manager 按 `sessionKind` 推出，自研 provider 建档时照此填；手写 `SessionInfo` 对象的代码（如测试夹具）要补上 `kind`，否则类型检查不过。`createSession`、`createChildSession` 的参数不收 `kind` 与来源字段（见「会话来源字段」一节）。
- **`/session` 输出格式**：每个字段一行「生效值 + 来源」，来源标签为「会话覆盖」「父会话」「场所『<显示名>』」「平台类型档 <平台> · <类型>」「平台档 <平台>」「全局默认」，哪一层都没设时为「默认」（原为「父会话 sessionDefaults」「平台 profile (`<平台>`)」）；会话有覆盖时第二行列出被覆盖的继承值；模型那一行之后另写这一轮实际会用的模型（与显示的生效值不同时）；不再列「解析链」。按文本解析 `/session` 输出的脚本要改。
- **会话状态的翻转时机**：依赖「来消息即 `active`」的第三方代码，改为看回合（`agent:input:before` / `agent:turn:after`）。`ensureSession` 建档时 `status` 缺省不再一律为 `active`，要 `active` 的显式传入。
- **workflow agent 节点的默认会话 ID**：省略 `sessionId` 时由 `workflow:agent:<runId>:<nodeId>` 改为 `workflow::<runId>::<nodeId>`。按旧前缀匹配会话 ID 的代码要改。
- **plugin-webui-server 删除导出函数 `resolveSessionPlatform`**：`token:request` 的平台兜底移到 plugin-agent。
- **第三方 process 提供方要实现 `SpawnOptions.signal`，code-sandbox 提供方要转交 `SandboxRunRequest.signal`**：不实现时调用方的中止静默失效，停止键停不掉命令，也不报错。
- **plugin-code-sandbox-os 的 `@aalis/core` peer 抬到 `>=0.18.0 <1.0.0`**（用到 `lifecycle.signal`），`package.json` 的 `aalis.service.required` 加了 `lifecycle`：core 0.17 上不能用新版。
- 回退到旧版时，新版登记的 IM 房间记录会留在会话表里，旧版的入站监听对非 `active` 的会话一律翻成 `active`（包括已归档的），这些房间每来一条消息就显示「进行中」。这只影响会话页的显示；从会话页删除房间会清空它的记忆，不建议用来清理。

发布时要抬的包间依赖下限（抬到本节的新版本）：`@aalis/api-process`（`SpawnOptions.signal`）由 plugin-process-local、plugin-tool-system、plugin-tool-code-runner、plugin-code-sandbox-os 抬；`@aalis/api-code-sandbox`（`SandboxRunRequest.signal`）由 plugin-tool-code-runner、plugin-code-sandbox-os 抬；`@aalis/api-session-manager`（`resolveInheritance`、`SessionInfo` 新字段、`sessionKind`）由 plugin-agent、plugin-session-manager、plugin-paper 抬。版本号与档位发布时按 release 流程定。

其余说明：

- api-agent（`token:request` 的说明）、api-workflow（`AgentNodeSpec.sessionId` 的说明）在本节只改了注释。
- api-code-sandbox、plugin-process-local、plugin-tool-code-runner 本节有改动，但不用 core 0.18 的接口，`@aalis/core` peer 仍是 `>=0.17.0 <1.0.0`。

#### 宿主通知延续调用者的身份（@aalis/schema-message、@aalis/plugin-agent、@aalis/plugin-subtask）

宿主通知可以延续某次工具调用的身份，后台任务的结束通知用它（见「后台任务」一节）；子任务的派发与追问按内部注入处理。不需要改配置。

行为变化：

- plugin-agent：宿主通知回合的工具调用上下文 `userId` 取 `hostNotice.callerUserId`；真人消息（不带 `source`）到达时，中止同一会话里 `callerUserId` 等于这条消息 `userId` 的通知回合，别人的消息与不延续任何人身份的通知不受影响。
- plugin-subtask：`create_subtask` 派发、`send_to_subtask` 追问的消息带 `source: 'subtask'`，按内部注入处理：不经触发判定、不查回复后冷却，白纸的交任务与取消拒绝子任务回合。此前它们不带 `source`，入站相位按真人消息处理：子任务回合发起的确认与父会话发来的追问 `userId` 同为 `parent:<父会话 id>`，父会话里的模型用 `send_to_subtask` 发一句 `y` 或 `ys` 就能批准子会话里的确认；触发插件的作用域里会话类型段为通配（`*`、`onebot:*` 等）时派发会被计数判定吞掉、子任务不启动，flow-control 的作用域为通配时子会话冷却期内的追问也会被吞。
- 通知回合与同一会话的其他回合并行（各占一条 lane）：owner 正在聊，或起它的那一轮还没结束时，可能两轮各回复一次、各改同一批文件。

新增：

- `@aalis/schema-message`：`IncomingMessage.hostNotice.callerUserId`。宿主通知的 actor 约定：不延续某次调用的用 `selfInitiatedActor`、不设 `callerUserId`；延续某次工具调用的沿用那次调用的身份并设 `callerUserId`。

发布时要抬的包间依赖下限：plugin-agent 对 `@aalis/schema-message` 抬到含 `hostNotice.callerUserId` 的版本。

#### send_attachment 的格式签名移入新包（@aalis/plugin-image-sender、新包 @aalis/util-media-signature）

- 格式签名表移入新包 `@aalis/util-media-signature` 0.1.0（`detectMediaFormat`、`checkMediaHead`、`MEDIA_HEAD_BYTES`），plugin-adapter-onebot 的出站分流（见「在线白纸（第一批）」一节）用同一份；plugin-image-sender 依赖加这个包。
- 核对通过的文件以 storage URI 交给平台适配器，不再预先换成 `file://<宿主路径>`：超过 onebot 适配器落盘上限（`attachmentCache.maxBytes`，缺省 10 MiB）的文件，此前 `file://` 原样交给实现端、适配器不核对，现在适配器按字节区间读出文件头再核对一次才交宿主路径。实现端在容器里时读不到宿主路径，超过 10 MiB 的本机文件照旧发不出去（送达方式未变）。

**行为变化**：

- 第三方平台适配器收到的 `send_attachment` 附件，取自存储库的一律是 storage URI（如 `data:/images/…`），要经 storage 服务读取；此前解析得到本机路径时是 `file://<宿主路径>`。`@aalis/schema-message` 的 `MessageAttachment.data` 说明同步补上 storage URI（第一方生产者早已在发这种形式）。

#### 作品提名与上站（新包 @aalis/api-publish、@aalis/plugin-publish-review、@aalis/plugin-works-site、@aalis/util-offline-render；@aalis/plugin-paper、@aalis/plugin-draw、@aalis/plugin-storage-local、@aalis/plugin-checkpoint）

作品提名与上站新增 `api-publish`、`plugin-publish-review`、`plugin-works-site` 和 `util-offline-render`。白纸增加提名与撤下工具；审核、隔离预览和作品站操作有 WebUI 入口。`manualReview` **默认关闭**，自动通过可继续发布；自动拒绝、不确定或模型调用失败先拦截并等待人工裁决。开启后，自动通过也须等待人工。结构检查与内容净化失败始终阻断。详见[审核配置](docs/plugins/plugin-publish-review.md)与[作品站配置](docs/plugins/plugin-works-site.md)。启用作品站后才会在后台部署。

- **存储根保留名**：新增内部 `public` 根（家目录的 `stage/public/`），与 `paper` 一样不参与会话 checkpoint；自建同名用户根会被跳过并告警，升级前请改名。白纸提名的文件仍先走独立审核，不因位于该目录就自动上线。
- **绘图引擎**：plugin-draw 改用 util-offline-render，默认尝试 Chromium 沙箱，失败后告警回落；作品审核要求沙箱。浏览器不再接管宿主 SIGINT，网络由请求拦截、解析规则和代理共同限制。

#### 白纸与作品发布的几项收尾（@aalis/plugin-paper、@aalis/plugin-publish-review）

- 待提交的自动发布最长等 24 小时：创作结束后一直没能提交（发布目标或发布服务一直不可用）的，转为失败并通知来源房间。经 `works_nominate` 重新提名的，24 小时从重新提名时起算；重新提名时发布服务暂时不收（展示面暂未登记、待审额度或每日提名配额用完）的，保留待提交、按发布服务给的时间自动重试，工具回执写明已排队，不记成审核没通过；已写成待提交、随后读不到成品或提交出错的同样回已排队，稍后自动重试。暂时不可用时按 30 秒重试，不被别的任务的长时间等待推迟。
- 多目标作品的某个展示面暂时缺席（重启、重载还没重新登记）时，沿用它上次核验过的地址，「已上线」保持不变。
- 全局每日额度留空为不限额，doctor 给出一条「不限额」提示，白纸页的额度列与账本也写明「不限额」。
- 具名白纸的出网上限、发布目标写错（或整条不合配置规则）时，这块白纸停用并在日志与 doctor 报错，同名的后续条目不能顶替（同名写了多条、其中有写错的，整块停用）。默认属性里的发布目标含无效 ID 时拒绝启用。
- 自动发布在提交前就失败、而且是发布环节本身的问题（挑不出成品、目标未获准、24 小时没能提交）时，宿主在失败通知前先把能发的成品（规则同 paper_send，最多 4 件）直接发回发起房间并等平台确认，通知写明结果；审核没通过（含发布检查不通过）只通知原因，成品不发出去、paper_send 也拒绝。发布环节出问题的任务，成品此后也能用 paper_send 发回，并进入待交付提示。
  - 审核没通过的任务重新提名后即使再次失败，成品仍不发出去（记录里记下审核结论，期限与其它提交前失败都不会把它改成可直接发）。
  - 宿主直接发送成品期间，待交付提示不列这件任务，paper_send 也拒绝，避免同一份成品发两遍。
  - 重新提名后在后台于提交前再次失败时，来源房间会再收到一条完成通知；成品此前已发出或结果未知的不再直接发，通知写明不要重发。当场被拒的仍只由工具回执告知。
  - `works_nominate` 在写记录、提交之前核对所选成品的公开路径，不合规的当场拒绝并说明原因。
  - `paper_status` 只给创作完成、发布在提交前失败的上线任务列成品编号（供重新提名）；创作失败或取消的不列，这类任务 paper_send 的拒绝理由写创作没完成。
- 作品上线等通知以平台确认收下为准：等适配器回执，没确认就留待重发；她已经转述过的，重发直接派发宿主原文，不再多跑一轮模型。
- 作品通知连续发不出去满 24 小时后放弃：审核页的「没发出的通知」可手动重发，doctor 报出条数（失败起点落盘，重启照算）。批准后复制时完整性失败的通知写「作品已通过审核，但上线前的文件完整性校验失败」。
- 白纸页加「不带旧工程继续」：换新后旧工程包永久取不到时，owner 可以放弃交接，新代理接着用自己的工作区（或下一次新建不带旧包），成品与记录保留。

#### 作品集的外观（@aalis/plugin-works-site）

- 首页是作品卡片网格：缩略图、类型、标题、日期与摘要，没有缩略图时用标题首字作封面，跟随系统深浅色，手机单列。
- 首页与作品页带分享信息（Open Graph），绝对地址取 `siteOrigin`；作品页只带标题与缩略图，铺满视口、不显示标题与摘要。
- 下架页与 404 套站点样式并能回到作品集；日期固定为「2026 年 10 月 1 日」格式，不随宿主 locale 变。

#### WebUI 里的图片：没开页面照样保存，存储地址能显示，历史里能看到（@aalis/plugin-webui-server、@aalis/plugin-webui-client）

- 发往 WebUI 会话的消息，此前没有在线页面时不归档，定时任务、白纸通知或刷新那一刻发的图会丢。现在会话历史就是收件箱：webui-server 先把别处不会存档的部分写进会话历史，写成了才回执送达。
  - 系统提示、作品通知、指令回复记成事件分隔条（不进模型上下文），图片、视频、音频记成附件，文件的记法见「管理推送、登录加固与会话文件」一节；她发出的也由 webui-server 自己记，不再取决于是否装了 image-sender；`history_ref` 重发的不再记一遍。
  - 她自己的文字仍由 agent 存档。装着 image-sender 时，它不再为发往 WebUI 的媒体另记一条，也不再为其中的网址图片与视频在后台补视觉描述。
  - 一条消息要写多条记录时逐条写入：中途写入失败、又没有在线页面时回执失败，已写成的几条不撤回，发起方重发会重复记。
  - 存档服务不在场、也没有在线页面时，回执报失败，不谎报已送达。回执不等页面写出，页面卡住时作品通知与 paper_send 不会因此被报成未确认。
  - plugin-webui-server 依赖加 `@aalis/api-message-archive`（可选服务 message-archive），`@aalis/schema-message` 改为运行时依赖。
- 聊天里附件给的是存储地址（`send_attachment` 发本机文件、`paper_send` 都是）时，浏览器拿它当不了图片地址，图显示不出来。新增 `/api/media`：owner 才能取，按文件头判定类型，只提供图片、视频与浏览器能播的音频；客户端把存储地址换成这条路由。plugin-webui-server 依赖加 `@aalis/util-media-signature`。读文件出错只断开这次请求并记一条警告，页面中途断开不记。
- 回看历史时，她发出的附件此前显示成 `[图片: … | ref:…]` 占位符原文；现在还原成图片、视频或音频，按相对路径（`data/images/…`）记的图片也能显示。

#### CLI 会话里的附件（@aalis/plugin-cli）

- `send_attachment`、`paper_send` 发往 CLI 会话的附件，终端每件写一行说明（类型、名称、大小、本机路径），写出即算送达并照常归档。音频的说明行写作「[音频]」，与归档占位符一致。
- 发往 CLI 会话的纯文本消息（如作品通知）写到终端即算送达。plugin-cli 的 `@aalis/schema-message` 改为运行时依赖（用到的导出在已发布的 0.9.1 里都有，不必抬下限）。

#### paper_send 等平台确认收下（@aalis/plugin-paper、@aalis/schema-message、@aalis/plugin-image-sender、@aalis/plugin-adapter-onebot、@aalis/plugin-publish-review、@aalis/plugin-webui-server）

- `paper_send` 与 `send_attachment` 一样等平台适配器确认：确认收下才记已交付；发送失败返回原因；没有适配器接手时直接报没有发出；等不到确认（最多 90 秒，或这一轮被中止）时返回「结果未确认，请勿重发」，当场按结果未知记下；迟到的确认补记已交付，迟到的确定失败撤掉结果未知。
- 等回执的写法移进 `@aalis/schema-message`：新增 `awaitDelivery` 与 `DELIVERY_WAIT_MS`，plugin-image-sender 改用它，行为不变。
- `OutboundDeliveryResult` 的失败分支带可选的 `unconfirmed: true`，表示结果未知、可能已经送达。plugin-adapter-onebot 只在失败全部由上传超时造成时带上它。plugin-paper 按成品记下结果未知：这件成品 paper_send 拒绝再发，同一任务的其他成品照常可发；这件任务不再进待交付提示，宿主也不再直接发送，完成通知写明已发出、平台没确认、不要重发；plugin-publish-review 的作品通知按已发出处理；send_attachment 不报告成功，也不劝重发。
- 新增 `outboundMediaMessage`：出站图片、音频、视频的归档写法，plugin-image-sender 与 plugin-webui-server 共用，归档格式不变。

#### 戳一戳按目标区分点名（@aalis/plugin-adapter-onebot、@aalis/schema-message、@aalis/api-trigger）

- **plugin-adapter-onebot**：群里群友之间的戳一戳也转为入站，正文写「[戳一戳: <发起者> 戳了<被戳者账号>]」，戳机器人的仍写「戳了你」；此前群里只转戳机器人的，群友互戳直接丢掉。机器人自己发出的戳一戳（工具戳人后的回显）不转为入站；私聊里没带目标的按戳机器人算。给模型的提示改为按正文里的发起者与被戳对象理解事件，不把群友互戳当成有人戳她。
- **schema-message**：`IncomingMessage` 新增可选的 `noticeTargetIsSelf`：通知动作是否指向机器人；戳一戳为 `false` 时是群友互戳，省略时按戳机器人处理。
- **api-trigger**：`isAddressed` 对戳一戳只在 `triggerOnPoke` 开着、且 `noticeTargetIsSelf` 不为 `false` 时算点名。群友互戳不算点名：trigger-policy 把它按普通入站计数，不直接触发回复；trigger-laya 照常交给判定模型，模型不可用时不按点名兜底。
- **发布档位**：plugin-adapter-onebot 次版本（群里多了一类入站）；schema-message、api-trigger 为 patch。api-trigger、plugin-adapter-onebot 对 `@aalis/schema-message` 的下限抬到本批的新版本（类型里要有 `noticeTargetIsSelf`）。三者须同批升级，见「必须同批升级的包」。

#### 工具搜索的能力目录（@aalis/plugin-tool-search）

- **能力目录**：`showToolNames` 开着时（默认），`search_tools` 的说明里附的不再是全部工具名的清单，而是本轮可用的能力目录：一个分组至少有一个只属于它的可见工具时，按分组列出分组的标题、名字、说明与至多 3 个工具名（多出的写总数），其余工具逐个列出名字与说明；说明各截到 90 字，整份目录不超过 3200 字，超出时末行提示用空查询分页查看。配置项的标签改为「展示可用能力目录」。
- **搜索排序**：结果按匹配程度排序，依次是工具名与关键词相同、工具名以关键词开头、工具名含关键词、所属分组（本轮启用的分组的名字、标题与说明）含关键词、说明含关键词；同一档里保持原有顺序。此前只按名字与说明含关键词筛选，按原有顺序返回，不看分组。
- **结果条数**：模型传的 `limit` 只能收窄单次结果，不超过配置的 `maxSearchResults`（为 0 时不限）；此前模型传的值优先。`maxSearchResults` 声明 `min: 0` 与 `integer: true`，写成负数或小数时按默认值 5 处理并告警；此前负数等于不限。
- **发布档位**：plugin-tool-search 次版本（`maxSearchResults` 不再接受负数，模型传的 `limit` 受配置上限约束）。用到的 `@aalis/api-tools`、`@aalis/schema-config` 接口在已发布版本里都有，不必抬下限。

#### 家目录（第一部分）：从任何目录启动同一个实例（新包 @aalis/api-host-paths；@aalis/runtime、@aalis/schema-config、@aalis/create-aalis、@aalis/plugin-storage-local、@aalis/plugin-checkpoint、@aalis/plugin-persona、@aalis/plugin-skills、@aalis/plugin-media、@aalis/plugin-memory-mongodb、@aalis/plugin-package-manager、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-process-local、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-draw、@aalis/plugin-tool-browser、@aalis/plugin-publish-review、@aalis/plugin-mcp-client、@aalis/plugin-cli）

- **家目录**
  - 实例的配置、数据与日志此前放在启动时的当前目录里：换个目录启动就是另一个（空的）实例，生产实例住在仓库里，一次 `git clean -fdx` 就会删掉。现在它们都在家目录里。
  - runtime 在启动时按 `--home`、`AALIS_HOME`、`--profile` / `AALIS_PROFILE`（`~/.aalis-<名>`）、宿主代码的 `defaultHome`、`~/.aalis` 的顺序解析一次，进程的 cwd 不再带任何语义。
  - `--home` 与 `AALIS_HOME` 开头的 `~` 展开成用户主目录；环境变量设成空串视同没设。profile 名只能用小写字母、数字与连字符；profile 与 `--home` / `AALIS_HOME` 同时给出时报错退出。家目录是 `~/.aalis-<名>` 时就是 profile `<名>`，经 `--home` 选中它也一样；按写法认不出时再按真实路径认，所以大小写写法不同或经指向它的别名选中时同样是这个 profile。交给插件的家目录取真实路径（符号链接已解开）。
- **初始化**
  - 家目录没有初始化（里面没有 `aalis.config.yaml`）就拒绝启动，只提示怎样初始化，不会静默起一个空的家。
  - 在启动命令里、子命令之前加上 `--init` 运行一次即可初始化：建目录（0700），写默认的 `aalis.config.yaml` 与空的 `secrets.yaml`（0600），建布局里的子目录。目标目录里已有布局以外的东西时拒绝初始化。
  - `secrets.yaml` 的读写见「家目录（第二部分）」一节。
- **实例锁**：同一家目录只许一个守护进程。手动在终端再起一份时，此前会与服务并存、每条消息回两遍；现在打印占用者的 pid 与锁文件后以 1 退出，不碰正在用的日志。
  - 以 `--service` 启动时改以 0 退出，配合 launchd 的 `KeepAlive={SuccessfulExit=false}`，不会被反复拉起。
  - 锁在家目录的 `run/instance.<n>.lock`，按代号 link 取得，两个进程同时启动也只有一个拿到；家目录所在的文件系统要支持硬链接。
  - 判活用开机标识、pid 与进程启动标识，与墙上时钟无关；SIGKILL 留下的锁下次启动时按残留接手。开机标识不同（宿主机重启过）的一律按残留接手，容器里也一样；同一次开机里容器被强杀后重启（pid 命名空间不同），判不了原进程是否还活着，按占用处理，要按报错提示手动删锁文件。Windows 与没有 `ps` 的环境只看 pid。锁只在同一台主机内有效：两台主机经网络盘共用一个家目录时开机标识不同，会互相按残留接手，不要这样部署。
  - `/restart` 与市场更新引起的前台重启经环境变量 `AALIS_LOCK_HANDOFF` 把锁交给新进程，新进程读到即从环境里删掉。以 `--service` 运行时，重启改为停掉后以 75 退出、由服务管理器拉起，不自己起新进程；服务形态下市场更新没有「新版起不来就回滚」。子命令不取锁。
- **安装集**：默认的插件加载器从安装集（`appDir`）的 `package.json` 找插件。安装集里没有 `package.json` 时拒绝启动，并说明要传 `appDir`；此前这种情况会一个插件都不加载、照样起来。`appDir` 必填：入口不传时在解析家目录之前报错并以 2 退出，不再落到缺省的家目录。
- **日志**：文件日志改写到家目录的 `logs/latest.log`，WebUI 与 CLI 的日志页读的就是这一份。
- **存储根按家目录布局**：plugin-storage-local 的内置根按家目录派生，不再受 `roots` 配置影响：
  - `data` → `state/`（根名保留，历史里的附件句柄照常解析）、`pluginData` → `state/plugins/`、`tmp` → `tmp/`、`cache` → `cache/`、`logs` → `logs/`（只读）；
  - self 下各一个根：`personas` → `self/personas/`、`skills` → `self/skills/`、`workflows` → `self/workflows/`；
  - `paper` → `stage/paper/`、`public` → `stage/public/`。
  - `roots` 配置缺省只剩 `workspace`；与内置根同名的项（升级前持久化的 data、tmp、pluginData、logs 等）被跳过并告警，可以删掉。用户根一个都没有时只告警，不再拒绝激活。
  - plugin-persona 的 `personasDir` 默认改为 `personas:/`，plugin-skills 的 `skillsUri` 默认改为 `skills:/`。plugin-checkpoint 不给 `cache` 与 self 根记录（技能、人设此前在 `data` 根里，同样不记录）。编排定义的目录在这一部分不动。
- **记忆库按家目录区分**（plugin-memory-mongodb）
  - `database` 留空时库名加 profile 一段：主家目录 `aalis`，profile 家目录 `aalis_<profile>`，后缀实例再加后缀（`aalis-<后缀>`、`aalis_<profile>_<后缀>`）。
  - 库里记着它归哪个家目录（真实路径）与实例：不同家目录连同一个 MongoDB、派生出同一个库名时（例如 `.aalis-dev/` 与 `~/.aalis`，或复制出来的测试实例），后来的那个以一行配置错误激活失败，不会共写。库里任一集合已有数据却没有归属记录时也不默认认走。路径只在一台机器上有意义：家目录路径相同的两台机器或两个容器连同一个 MongoDB 时认不出来，要各自写明 `database`。
  - 新增配置项 `claimFrom`：家目录搬了位置后，先停掉原家目录的实例，再填原家目录的路径认领；认领已有数据的旧库填 `unowned`。认领后删掉这一项。
  - 激活失败时本插件不提供记忆服务；同时启用了 memory-sqlite 或 memory-inmemory 的，记忆改由它们提供。
- **宿主控制文件兜底**：不管经哪个根进来，存储都不许读写家目录的 `secrets.yaml`、不许改 `aalis.config.yaml`（按 dev 与 ino 比，Windows 上按完整的 64 位文件 ID 比，硬链接与符号链接都挡得住）；删除、移动、改名一个含它们的目录，或以写、删的方式交出这类目录的本地路径，同样拒绝（按目录身份比，firmlink 与 bind mount 的别名也认得出）。它们不存在时，往它们的位置写、在下面建目录都拒绝。只有宿主自己读写它们；以读的方式交出目录（命令的工作目录）不查子树，挡命令读文件靠以后的沙箱。
- **新契约包 `@aalis/api-host-paths`**：服务 `host-paths` 给出家目录、安装集与家目录布局的绝对路径，runtime 在根上独占提供，交给插件的对象是冻结的。
  - plugin-storage-local 依赖它，存储根的相对路径按家目录解析；
  - plugin-package-manager 依赖它，往安装集里装卸插件。原来要与宿主手动对齐的配置项 `projectRoot` 删掉了：配置里残留的这一项会被忽略，可以删掉；要装到别处，改由入口给 `startAalis` 传 `appDir`；
  - plugin-webui-server 可选依赖它：市场、系统组件与前端发现都读安装集，宿主不提供时这几页回 503、也找不到前端，只剩 HTTP API。
- **cwd 守卫**：新增 architecture 守卫，runtime 与两个脚手架以外的包不得读 cwd（`process.cwd()`、`process.env.PWD` 等）。
- **runtime 的接口**
  - `startAalis` 删掉 `configPath`、`projectDir` 与字符串形态的 `fileLog`，新增必填的 `appDir` 与可选的 `defaultHome`；`subcommands` 改名 `argv`，开头的宿主参数（`--home`、`--profile`、`--init`、`--service`）先取走。
  - `createFsYamlConfigProvider`、`createFsPluginLoader`、`createNodeModulesPluginLoader`、`setupFileLogger` 的路径参数改为必填，且必须是绝对路径（相对路径直接抛错）。`appendCrashLog` 的路径参数改为必填。
  - `createProcessRespawnStrategy` 必须传 `appDir` 与 `cwd`（新进程在启动时的 cwd 里起，命令行里相对的 `--home` 才解析到同一处），可选 `env`（交给新进程的环境变量，startAalis 用它交接实例锁）。新增 `createServiceRestartStrategy` 与 `SERVICE_RESTART_EXIT_CODE`（75）。`buildRespawnCommand` 的第一个参数改为 `appDir`。删掉导出常量 `DEFAULT_LOG_FILE`。
  - 新增导出 `parseHostArgs`、`resolveHome`、`profileOfRealHome`、`derivePaths`、`isHomeInitialized`、`initHome`、`HomeArgsError` 与类型 `HostArgs`、`ResolveHomeInput`。`resolveHome` 按写法认 profile，认不出时 startAalis 用 `profileOfRealHome` 按家目录的真实路径补认，自组装宿主可以照做。
- **路径字段的 `format`**
  - schema-config 新增字段属性 `format`（string 与 textarea 适用）：`'absolute-path'` 只收绝对路径，`'executable'` 另收按 PATH 查找的命令名。判定忽略首尾空白，交给插件的值也去掉首尾空白；空串照常表示未填，只有空白的必填字段同样算没填；只按写法判定，与宿主平台无关。plugin-webui-client 的表单给这类字段显示写法提示。
  - 下面这些字段都声明了它：whisper-cli 与模型路径、绘图 / 浏览器 / 审核渲染用的 Chrome 路径、审核的 ffmpeg 路径、MCP server 的 `command`。它们此前收相对路径并按启动目录解析；现在写了相对路径的插件拒绝激活，MCP 只跳过那一个 server。改成绝对路径即可。whisper-cli 与 ffmpeg 的路径改为必填加默认值，留空时用默认的命令名，不再拿空串去执行。
- **其余修复**：plugin-process-local 的 `readExternalFile` 拒收相对路径：契约本来只收绝对路径或 `file://`，相对路径此前按 cwd 读。plugin-webui-server 还没有选中前端时，不再按 cwd 找 `index.html`。
- **脚手架**：create-aalis 生成的项目带家目录 `home/`（配置与空的 `secrets.yaml` 都在里面），入口传 `appDir` 与 `defaultHome`，`.gitignore` 改为忽略整个 `home/`。用 npm 启动时，宿主参数要写在 `--` 之后：`npm start -- --home <目录>`。
- **从源码运行**：`pnpm dev` 的家目录是仓库里的 `.aalis-dev/`（第一次先 `pnpm dev --init`）；`pnpm start` 不带 `--home`，用 `AALIS_HOME` 或 `~/.aalis`。
- **发布时要抬的下限**
  - plugin-persona、plugin-skills 对 `@aalis/plugin-storage-local` 没有包依赖，但新的默认目录要新版 storage-local 提供的 `personas`、`skills` 根，见「必须同批升级的包」。
  - plugin-asr-whisper-cpp、plugin-draw、plugin-tool-browser、plugin-publish-review、plugin-mcp-client 对 `@aalis/schema-config` 的下限，抬到含 `format` 的新版本：旧版不认这个属性，相对路径会照旧放行。plugin-mcp-client 删掉了自己对 `command` 的去空白与空值判断，改由新版 schema-config 做，配旧版时带空白的命令会原样拿去执行。
  - plugin-storage-local、plugin-package-manager、plugin-webui-server、plugin-memory-mongodb 对 `@aalis/api-host-paths` 写 `>=0.1.0`。
  - runtime 对 schema-config 的下限这一部分不用抬，第二部分要抬，见下一节。

#### 家目录（第二部分）：密钥存进 secrets.yaml（@aalis/schema-config、@aalis/api-host-config、@aalis/api-webui、@aalis/runtime、@aalis/create-aalis、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-mcp-client、@aalis/plugin-memory-mongodb、@aalis/plugin-agent、@aalis/plugin-memory-summary、@aalis/plugin-adapter-onebot、@aalis/plugin-asr-openai、@aalis/plugin-embedding-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai、@aalis/plugin-maimai、@aalis/plugin-okx-trading、@aalis/plugin-remote-agent-cursor、@aalis/plugin-tool-system、@aalis/plugin-websearch-serper、@aalis/plugin-works-site）

- **`secret` 改为语义属性**
  - `SchemaField.secret` 此前是 api-webui 经 declaration merging 注入的 WebUI 呈现属性，只让表单遮住值，值照旧以明文写在 `aalis.config.yaml` 里。现在它由 schema-config 声明，表示「这个字段的值是凭据」，各宿主都按它处理：值存进宿主的密钥存储，配置文档里只写引用 `{ $secret: '<键>' }`，展示与回传都不给原值。api-webui 删掉了同名注入。标在 map、list 上时整个值算一个密钥。
  - schema-config 新增导出 `SecretRef`、`isSecretRef`、`mapSecretFields` 与类型 `SecretPosition`。`validateConfig` 校验的是文档，密钥字段上的引用算合法。`parseConfig` 遇到密钥字段上仍是引用（宿主没能解析，键不在密钥存储里）时一律不可恢复，不看 `default` 与 `onInvalid`，在数组元素里也让整次解析失败，消息点名键名。`defaultsFrom` 不再产出密钥字段：密钥的默认值不写进文档，`parseConfig` 照常补上。
  - 名字像凭据却不是凭据的字段写 `secret: false` 表明已判断过：plugin-agent 的 `memoryTokenBudget`、plugin-memory-summary 的 `summaryTokenRatio`、plugin-webui-server 的 `tokenMode`。
- **secrets.yaml**
  - runtime 启动时读家目录的 `secrets.yaml`（「键 → 值」的映射）并监听改动，把配置交给插件之前解析引用，插件经 `parseConfig` 读到的仍是原值。
  - 缺省键是 `<实例 id>.<字段路径>`，数组元素里的字段路径不带下标；已被占用（配置里有引用指向它，或 `secrets.yaml` 里已有）时依次加 `-2`、`-3`。几处配置可以手写成指向同一个键。
  - 引用的键不在 `secrets.yaml` 里时，记一条错误（点名实例、字段与键）。用 `parseConfig` 读取、且装的是新版 schema-config 的插件激活失败，消息点名键名，不回落默认值；不走 `parseConfig` 的插件会拿到引用对象，由诊断检查 `config.secrets` 报出（runtime 登记给 doctor，每个有悬空引用的实例报一条 error，点名字段与键）。
  - 保存时先写 `secrets.yaml`、再写主配置；`secrets.yaml` 的临时文件一律以 0600 创建，不沿用原文件的权限位。与主配置一样，盘上有尚未生效的外部修改时拒写。
  - 宿主经自己的写入（WebUI 改配置、删除实例、卸载插件、同步裁剪）换掉或删掉引用后，不再被任何配置引用的键在保存时删除；宿主新建、后来又没人引用的键同样删除。删除在主配置写成之后做，这一步写 `secrets.yaml` 失败不让保存报错，键留到下次保存再删。手改配置文件不会触发删除，手加进 `secrets.yaml`、还没被引用的键不动。
  - 外部修改 `secrets.yaml` 后只重新加载解析结果变了的实例；配置热重载同样改为拿解析后的配置与运行态比较。宿主写 `secrets.yaml` 被拒（盘上有尚未生效的外部修改）之后，下一次文件变更按两个文件核对：被拒的那次改动作废，文档退回配置文件上的内容，插件按文件重载，与主配置被拒写时一致；你在文件里写的值以文件为准。因为别的原因没写成的密钥不会丢，并进新读到的内容，下次保存时写入。运行中把它改成空文件或只剩注释，按空的密钥文件处理，不当作坏内容忽略。监听的目录被删除或不可访问时停止监听并告警，不让进程退出。
  - 两个文件的 YAML 解析错误在日志里只写错误码与行列，不再带报错消息的首行（其中可能有原文，原文可能就是密钥）。YAML 的警告（例如把 `!xxx` 当成标签、以集合作键）也不再经 Node 的 process warning 带原文打到 stderr，改为记错误码与行列。启动时两个文件里有一个写坏，打印一行错误（错误码、行列与文件路径）后退出，不带调用栈。
  - 自组装宿主创建配置存储时不给密钥存储的，密钥照旧以明文留在文档里；没有 `configSchema` 的插件、没标 `secret` 的字段也照旧是明文。没装上或加载失败的插件，宿主不处理它们的配置段，明文原样保留；这类残留段冷启动时逐段告警，要手动删掉，或装好插件后再启动一次。
- **配置文件里的明文会被自动移走**：配置同步（启动、热重载、市场装载插件）遇到密钥字段上的非空明文，把它移进 `secrets.yaml`、原处换成引用。这会改写用户的 `aalis.config.yaml`，日志只写实例、字段路径与键名，不写值，在写成之后才记。运行中把已有的引用改成明文时，新值写回原来那个键（与 WebUI 里替换一致，旧值不留在 `secrets.yaml` 里；这个键被别的插件共用时，它们一起换成新值并重载）；启动前改的、数组元素里的照旧新建键。`''`、空 map、空 list 不算密钥值，原样留着。移走之前的明文仍可能留在编辑器的备份文件、同步盘的历史版本与 git 历史里（配置文件曾经提交过的话），需要自行清理；曾经外泄过的密钥应当轮换。
- **host-config 读写文档形态**（api-host-config）
  - 新增 `applyPluginConfig(instanceId, submitted)`，返回 `{ status: 'refused' }` 或 `{ status: 'applied', reloaded, saveError? }`：拆出密钥、更新运行态（未登记的后缀实例按同模块的定义登记，先写文档再登记，没登记上时撤回文档与密钥）、写文档，让共用了被替换的键的其他实例按新值重载，最后落盘。
  - 写入规则：密钥字段上的引用表示保持；非空明文在顶层与分组字段上写进该实例当前文档在同一位置引用的键（被共用时一并影响共用者），没有引用时新建键；数组元素里的一律新建键；`''` 与空值不是密钥。本次提交新引入的悬空引用（键不在 `secrets.yaml` 里、也不是这次写入的）被拒绝：抛错，WebUI 回 400，运行态与文档都不动；提交前就悬空、原样带回的不拦。
  - `getPluginConfig` 返回文档形态（引用，不是原值），插件要原值读自己的 `config`。`setPluginConfig` 遇到密钥字段上的非空明文抛错（宿主有密钥存储、且查得到该实例的 schema 时）。`save()` 先写密钥、再写文档。「调用方两边都写」的约定只剩启停与服务偏好。交给插件的 `set` 不能整块替换 `plugins`（会绕过上面的形态检查），宿主抛错；改插件配置用 `applyPluginConfig` 或 `setPluginConfig`。
- **WebUI**
  - `GET /api/plugins` 的 `config` 改为文档形态，密钥字段上是引用，不再回原值；顶层新增 `secretRefCounts`（键 → 引用处数）。宿主不提供 host-config 时给运行态配置并去掉密钥字段。
  - `PUT /api/plugins/:name/config` 与 `POST /api/plugins/:name/instances` 改经 `applyPluginConfig`。PUT 只改已登记的实例，没登记的照旧返回 404，不借 `applyPluginConfig` 新建（建实例走 POST）。
  - 改配置、启用、停用与新建实例几条路由统一为「回 2xx 即已写进配置文件」：已写入但插件激活失败（或没在宽限内停下）时，由 500 改为 200 `{ ok: true, message }`，原因在 `message` 里；按 0.19.0 一节的写法把 500 当作「已写入、激活失败」处理的调用方要改。没写成的情况照旧：400、404、409，以及落盘失败时带 `applied: true` 的 409、500（运行态已生效、文件没写成）。plugin-webui-client 认得 `applied`：新建实例在这种情况下也收起表单、刷新列表，不会再因重复点「创建」得到「已存在」；服务偏好切换同理会刷新卡片；插件配置页保存或删除实例出错后也刷新插件列表，与启停一致。停机进行中删除实例时，配置段照样从文件删掉、回 200，回执写明「停机中，未卸载运行中的实例」。拒写的回执改为「修好该文件后会按文件内容重载」，不再一律说成配置文件。
  - plugin-webui-client 的配置表单对已设置的密钥字段显示「已设置」和键名，不显示值；输入新值即替换，不动则保持原值，可清除、可撤销；顶层与分组字段的键被几处配置共用时提示替换会一并影响它们（数组元素里的替换另建新键，不提示）；map、list 上的密钥字段整个只写不回显；「恢复默认」保留顶层与分组里已存的密钥（数组整份换成默认值，元素里的密钥随之删除）；密码框不让浏览器自动填入登录口令。
- **第一方插件补标**
  - plugin-webui-server 的 `fixedToken` 标 `secret: true`。
  - plugin-mcp-client 的 `servers[].env` 标 `secret: true`：每个 server 的整份 `env` 是一个密钥，WebUI 里看不到变量名，要改就整份重填。token 放进 `env`，不要放进 `args`：连接成功时的日志会写出全部 `args`。`mcp_set_server_enabled` 改用 `applyPluginConfig`；可选依赖 `plugins` 从 `uses` 与 `package.json` 清单里删掉了。
  - plugin-memory-mongodb 的 `uri` 标 `secret: true`（连接串可能带账号密码），缺省连接串不再写进配置文档。旧配置里回填过的 `mongodb://localhost:27017` 也算明文，首次启动时同样移进 `secrets.yaml`。
  - adapter-onebot、asr-openai、embedding-openai、llm-deepseek、llm-openai、maimai、okx-trading、remote-agent-cursor、tool-system、websearch-serper 删掉了只为 `secret` 写的 `import type {} from '@aalis/api-webui'` 与 api-webui 开发依赖；works-site 删掉了这一行导入，api-webui 仍是它的正式依赖。其中 asr-openai、embedding-openai、llm-openai、maimai、okx-trading、websearch-serper 编译出的 JS 与类型声明因此不变（只差 source map 行号与 devDependencies），运行行为不变，这一项不需要为它们发版。
- **破坏性变更与迁移**
  - 第三方插件：`secret: true` 现在会让值搬进 `secrets.yaml`。只为了在表单上遮住、值并不是凭据的字段，去掉 `secret`。只为 `secret` 写的 `import type {} from '@aalis/api-webui'` 与 api-webui 开发依赖可以删掉；schema-config 与 api-webui 一起升级，否则类型上可能找不到 `secret`。对 `@aalis/schema-config` 的依赖写成范围、下限抬到本批的新版本：装到旧版时，悬空的引用按普通无效值处理，不会被拒。
  - 读写配置文档的插件：`getPluginConfig` 拿到的密钥字段是引用。把 `config`（或 `parseConfig` 的结果）经 `setPluginConfig` 写回的会抛错，改用 `applyPluginConfig`，或以 `getPluginConfig` 的文档为底只改目标字段再写回。此前「`updateConfig` 后 `setPluginConfig` 再 `save()`」的改配置写法，改为一次 `applyPluginConfig`。
  - 自己提供 `host-config` 的宿主要实现 `applyPluginConfig`。
  - 嵌入式宿主：`createConfigStore(initial, provider?, secrets?)` 的第三个参数是密钥存储 `{ values, provider? }`，`createFsSecretsProvider(absPath)` 是读写 `secrets.yaml` 的实现，类型 `SecretProvider`、`SecretStoreInit` 一并导出；不给第三个参数时行为与此前相同；给了密钥存储却没给它的 `provider.save`、配置又会落盘（给了 `provider.save`）时直接抛错，否则密钥只在内存里，重启后引用落空。`createPluginDiscovery(app, loader, doc)` 的第三个参数改为配置存储（要有 `resolvePluginConfig`，登记时由它解析引用），不再收 `HostConfig` 形状的对象。主配置与密钥文件的读写、拒写与监听改为同一份实现。
  - 读 `/api/plugins` 的第三方前端与脚本拿到的是引用，不再是原值。
- **第一次启动时的密钥迁移**：第一次用新版启动时，配置里的密钥自动移进 `secrets.yaml`，备份从此要连同它，移走之前的明文副本要自行清理；密钥的读写规则见 [运行态与配置文档](docs/core/config.md) 的「密钥配置」。
- **发布时要抬的下限**
  - runtime、plugin-webui-server 对 `@aalis/schema-config` 的下限，抬到含 `isSecretRef`、`mapSecretFields` 的新版本：旧版没有这两个导出，加载时报错。
  - plugin-memory-mongodb 对 `@aalis/schema-config` 的下限可以一并抬到新版本，只为改进报错：旧版的 `parseConfig` 遇到落空的引用同样拒绝激活（`uri` 声明了 `onInvalid: 'error'`），只是报 `uri` 期望 string、得到 object，不点名缺的键。
  - runtime、plugin-webui-server、plugin-mcp-client 对 `@aalis/api-host-config` 的下限，抬到含 `applyPluginConfig` 的新版本。

#### 会话协议与会话服务（新包 @aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-checkpoint、@aalis/api-todo-list；@aalis/api-agent、@aalis/api-tools、@aalis/api-platform、@aalis/api-session-manager、@aalis/schema-message、@aalis/plugin-agent、@aalis/plugin-checkpoint、@aalis/plugin-todo-list、@aalis/plugin-adapter-onebot、@aalis/plugin-tool-onebot、@aalis/plugin-session-manager、@aalis/plugin-storage-local、@aalis/plugin-tool-system、@aalis/plugin-image-sender、@aalis/plugin-paper、@aalis/plugin-webui-server）

新 WebUI 的第一部分：owner 的客户端与守护进程之间改用一套公开的会话协议（旧的 `/ws` 与旧前端在「新 WebUI：外壳、会话与插件登记的会话设置」一节删除）。

- **会话协议**（新包 api-session-protocol，实验性）：JSON-RPC 2.0 帧、握手（主版本不同即断开并给原因）、错误码，以及会话列表、订阅与条目、回合控制的 zod schema，类型由 schema 推导；服务描述符 `sessionProtocol`，接口为 `connect(peer, send)`。第一版在终端客户端接入之前允许不兼容的修改，之后只做加法。第三方前端照 [api-session-protocol](docs/api/api-session-protocol.md) 实现即可。
- **会话服务**（新包 plugin-session-server）：
  - 会话列表分「我的」与房间两区，房间按适配器实例分组；状态有出错、完成未读、运行中；支持排序、搜索、分页，增量经 `sessions/changed` 推送。「我的」区的已读时间记在 `pluginData:/session-server/seen.json`，换设备一致。
  - 会话的新建、改名、归档（连同子会话）、删除与批量；会话配置一次给出生效值、继承来源与可选项。
  - 订阅一个会话先回快照（最近一页历史、在途回合已产出的条目），再推条目；推送带 `epoch` 与按会话递增的 `seq`，只用于去重，重连一律重新取快照。一条连接可以订阅多个会话。
  - 条目种类：用户消息、她的回复、思考、工具调用（exec 的输出边跑边推）、宿主通知、计划、用量、回合起止。房间里没发出去的话（静默、工具调用之前说的话）标「未发出」，经平台工具发进房间的消息在工具卡上标「已发到群」；这两种标记来自投递回执，刷新后历史里只保留「工具调用之前说的话」。
  - 历史由存档归并，归并逻辑从前端搬到服务端；`/clear` 或回滚改写历史时推 `session/resync`，客户端重新取快照。
  - 回合控制：发送（只有附件、没写文字的消息照常送出）、继续、停止（带 `turnId` 时只停那一轮）、压缩、回滚、清空计划。
- **回合 id**：agent 在回合开始时生成 `turnId`，贯穿 `agent:input:before`、`outbound:stream`、`tool:execute`、`token:usage` 与 `agent:turn:after`；工具调用由 agent 生成全局唯一的 `callId`（不用模型给的 id，几家模型的 id 在并发回合里会撞），写进工具结果的 `metadata.callId` 与时间线的 `tool_call` 段。工具参数是 `null`、数组或原始值时不执行，错误回给模型。
  - 破坏性：`agent:input:before`、`agent:turn:after`、`tool:execute`（另加 `callId`）、`StreamChunkMessage` 的 `turnId` 必填，自己实现 AgentService 或发这些事件的插件要带上；`AgentService.abort(sessionId, turnId?)` 改为返回是否停下。
  - api-tools 新增 `tool:output` 事件；schema-message 的 `OutgoingMessage` 与时间线 `tool_call` 段新增可选的 `callId`，`send_attachment` 与 `paper_send` 发出的消息带上它。
- **检查点**（新包 api-checkpoint）：`checkpoint` 服务描述符与回滚结果类型从 plugin-checkpoint 移出，契约只留 `beforeMutate`、`rollback`、`rollbackWithChat`。plugin-checkpoint 不再导出它们，自定义存储后端改为每次写入前直接调 `beforeMutate`（`isActive` 已删）。回合 id 就是 agent 的 `turnId`：同一会话并发的回合改同一个文件时按写入所在的回合归属，回合外的写入不再记录（此前记进所有在跑的回合，回滚会误删无关文件）；回滚时另有回合也改过同一文件，结果的 `alsoChangedBy` 列出它们；被入站钩子拦下的回合照样结束并提交；提交失败只告警，不再把已经回复成功的一轮变成错误。
- **房间按适配器实例路由**：api-platform 的 `resolvePlatformBySession` 改为返回带 `contextId` 的适配器条目（破坏性，原来的用法改成 `.instance`）；能装多个实例的适配器必须实现 `canHandle`。onebot 适配器按会话 id 里的账号认领自己的房间，配置里写明、还没连上的账号也认；认不出时报错列出已知账号与连接状态。session-manager 收录房间时记下 `originInstance`（只用于分组），回合结局为 replied 时记 `lastReplyAt`，最近一轮出错时会话状态记为 `error`。tool-onebot 改走平台路由，修好多实例时动作总发到第一个实例的缺陷；撤回、好友与加群申请按实例处理，自身禁言列表汇总所有实例。
- **待办**（新包 api-todo-list）：`todo-list` 服务描述符与 `TodoItem`、`todo:updated` 从 plugin-todo-list 移出（破坏性，不再从插件包导出）；工具关掉时也提供服务。
- **WebUI**：新增 WebSocket 端点 `/session`，用现有 token 认证后接到会话协议，只搬运文本帧；会话服务不在时以 1013 关闭并写明原因。WebSocket 的未知路径由 400 改为 404，未登录一律 401。
- **升级**：已有房间还没有 `originInstance`，等它下一次有消息进来时补记；在那之前列在所属平台下不归实例的一组里。不需要手动迁移。
- **发布档位**：次版本：api-agent、api-tools、api-platform、schema-message、plugin-checkpoint、plugin-todo-list、plugin-session-manager；新包随首发；其余为 patch。plugin-agent、plugin-session-manager、plugin-checkpoint、plugin-storage-local、plugin-session-server 对 api-agent、api-tools、schema-message、api-platform、api-checkpoint 的下限抬到本批的新版本。

#### 审批（新包 @aalis/api-approval；@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-authority、@aalis/plugin-authority、@aalis/api-commands、@aalis/plugin-commands、@aalis/api-gateway、@aalis/plugin-gateway、@aalis/api-tools、@aalis/plugin-tools、@aalis/plugin-agent、@aalis/plugin-cli、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-session-manager、@aalis/create-aalis；删除 @aalis/plugin-session-confirm、@aalis/api-session-confirm）

需要确认的工具调用改为请 owner 审批：审批是一个有 id、有状态、成对审计的对象，只推给在场的 owner，任务绝不因等审批而挂起。旧的文本确认链（session-confirm、确认相位、确认通道、临时授予、`/auto`）整套删除。

- **谁能产生审批**：只有 owner 本人在自己会话里发起的回合，以及 owner 链的延续（后台任务完成后的续做）。子任务、定时任务与它触发的编排、房间里的回合（包括 owner 在 WebUI 里驱动房间）、群成员发起的回合，一律当场拒绝，不推给任何界面；房间里只回一句通用拒绝，不透露 owner 的文件布局。判据是回合的发起类别，不是 `actor`：owner 建的定时任务会把创建者回填成 actor。
- **在场才问**：WebUI 页面可见且 10 分钟内有键盘或指针活动，或终端 10 分钟内有输入，才算在场。没人在场时当场按拒绝回给模型，任务继续；等满 300 秒按拒绝结算；等待中在场的界面全部断开或转到后台的，有 30 秒重连宽限，宽限内回来卡片照常等着（等待总时长仍是 300 秒），没回来也按拒绝结算。只推给身份是 owner 的界面。
- **排队与上限**：同一会话的审批排队，一轮里并行的几次调用同一时刻只出一张卡；同一会话 10 分钟最多 10 张，超出的直接拒绝并说明。回合结束、中止或会话服务停用时，未结的审批按撤销结算。
- **应答**：先答先得，服务端核三件事：应答人是 owner、审批由本服务签发且未结算、内容哈希一致；后到的回 `approval-settled`。卡片只有批准与拒绝（可附理由），不设会话级或限时授予。
- **卡片上的事实**：逐字命令、工作目录、由 `file_edit`、`file_write`、`file_append` 参数生成的 diff；疑似密钥的内容只给路径。显示前清洗控制字符、ANSI 转义、双向控制符与零宽字符，截断保留首尾并写明省略多少，清洗函数 `sanitizeForCard` 在 api-approval 里供各界面共用。批准后执行的参数与卡上的事实逐字一致。
- **审计**：请求与决定成对追加到家目录的 `state/audit/approvals.jsonl`，记应答人、审批面（取登记身份，不取客户端自报）、决定来源、命中的规则、等待时长，不进模型上下文。plugin-session-server 因此要有 host-paths 才能启动。
- **审批面**：WebUI 经 `/session` 连接、终端经 plugin-cli 登记审批面。终端里审批卡是模态的：←/→ 加 Enter 或 Ctrl+Y / Ctrl+N 应答，卡片在时打字与回车不算应答。
- **指令的确认**：声明了 `confirm` 的指令改为向发出者本人确认意图：只认这个人在这个会话里的下一条消息，`y` 确认，其余取消，60 秒超时；带 `source` 的注入直接拒绝。群成员用 `/clear` 清自己的记忆照常可用。指令插件停用或重载时，等待中的确认当即取消。
- **会话列表**：有未结审批的会话显示「需要我处理」，排在「我的」区最前；会话协议加 `presence/update`、`approval/respond`、`approval/requested`、`approval/settled`，快照带未结的审批，工具卡带 `approvalId`。
- **破坏性**：
  - api-authority 删掉 `isPreApproved`、`requestAccess`、`setConfirmHandler`、`listTemporaryGrants`、`revokeTemporaryGrant`、`revokeGrantsOfCapability`，以及 `AccessRequest`、`AccessDecision`、`TemporaryGrant`、`TemporaryGrantSpec`、`AccessConfirmHandler` 与配置项 `autoConfirmUntil`；新增 `InboundTurn`，`ExecutionGuardContext` 加 `turnId`、`callId`、`inbound`、`confirmIntent`。`restrictedPolicy` 只免掉会话档的确认，不放宽授权。
  - plugin-authority 删掉 `/auto`、`setAutoConfirm` 与 `revokeTemporaryGrant` 页面动作，权限页不再显示自动确认的期限与临时授予。
  - api-gateway 删掉 `inbound:confirm` 相位与 `INBOUND_PHASE.CONFIRM`，入站剩四个相位。
  - plugin-session-confirm 与 api-session-confirm 删除；create-aalis 的预设不再含 session-confirm。
- **发布档位**：次版本：api-authority、api-gateway、api-commands、plugin-authority、plugin-commands、plugin-gateway、plugin-cli；api-approval、api-session-protocol、plugin-session-server 随首发；其余为 patch。

#### 管理推送、登录加固与会话文件（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/schema-message）

新 WebUI 的第三部分：会话之外的变化改由推送送达，登录与 WebSocket 握手加固，会话里她发出的文件可以按句柄下载。

- **管理推送**：WebUI 新增 WebSocket 端点 `/admin`，用现有 token 认证，推四类事件：订阅后的实时日志（`log`）、插件状态或页面登记表变了（`plugins.changed`）、即将重启（`app.restarting`）、换了前端（`client.reload`）。前端发 `log.subscribe`、`log.unsubscribe` 订阅与退订日志。事件只是「变了」的信号，断线期间的不补发，重连后重取。类型 `WebuiAdminEvent`、`WebuiAdminClientMessage` 在 api-webui，第三方前端照 [api-webui](docs/api/api-webui.md) 的「管理面推送」一节实现。
- **来源校验**：`/session`、`/admin` 的握手与登录接口只收与本服务同源的浏览器请求，同一主机别的端口上的网页也算跨源，回 403；不带 Origin 的客户端（脚本、命令行）照常按 token。Origin 与 Host 去掉默认端口后再比。经反向代理访问时，代理要转发原始的 Host。
- **token 比较**：cookie、`?token=` 与登录接口都改为定时安全比较，耗时与 token 的内容和长度无关。
- **登录失败限速**：同一来源地址 10 分钟内登录失败满 10 次（`?token=` 与登录接口合计），到窗口结束前一律回 429，正确的 token 也不收；登录成功清零。本机回环同样计数（经同机反向代理来的请求都是回环地址）。别的网页借浏览器发起的登录（跨源的 POST、从别的站点打开的 `?token=` 链接）不比对也不计数，免得别人替你把地址锁住。带 cookie 的请求不计数，靠 token 的长度防猜。
- **会话文件**：她发到 WebUI 会话的文件，条目里给会话服务签发的句柄，不给存储地址；`GET /api/session-file?sessionId=&handle=` 按句柄下载，一律以附件、`application/octet-stream`、`nosniff` 下发。句柄绑定会话，只在会话服务这次启动内有效，重启后重新订阅即可拿到新句柄；伪造、改动过或别的会话的句柄回 403，文件已不在回 404。插件状态与插件私有数据两个根里的文件不签发。按句柄解析文件的是 api-session-protocol 的 `SessionProtocolService.resolveFile(sessionId, handle)`，自己实现会话服务的要提供它。
- **WebUI 会话里的文件进入上下文**：发到 WebUI 会话、给的是存储地址的文件，按 schema-message 新增的 `outbound-file` 记进会话历史，因此会进入这个会话的模型上下文与向量记忆，与图片的做法一致；给的是网址或 data URL 的只记文件名。`outboundMediaMessage` 接受 `file`。
- **破坏性**：`tokenMode` 为 `fixed` 时，`fixedToken` 去掉首尾空白后至少要 32 个字符，短了插件不启动并写明原因（留空仍按 persist 处理）。**升级前配了短 token 的，先换成更长的随机字符串。**
- **发布档位**：次版本：api-webui、schema-message、plugin-webui-server；api-session-protocol、plugin-session-server 随首发。

#### 新 WebUI：外壳、会话与插件登记的会话设置（@aalis/plugin-webui-client、@aalis/plugin-webui-server、@aalis/api-webui、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/api-approval、@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/api-tools、@aalis/plugin-tools、@aalis/plugin-tool-system、@aalis/api-agent、@aalis/plugin-agent、@aalis/api-persona、@aalis/plugin-persona、@aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-tool-session、@aalis/plugin-user-relation、@aalis/plugin-paper、@aalis/plugin-subtask、@aalis/plugin-checkpoint、@aalis/plugin-todo-list、@aalis/plugin-adapter-onebot、@aalis/plugin-cli、@aalis/schema-message、@aalis/schema-config、@aalis/create-aalis）

新 WebUI 的第四部分：前端整套重写，接上会话协议与管理推送；会话设置改由插件登记。旧的 `/ws` 协议与旧前端在这一批删除。插件管理、设置、运行状况与插件页面在后续各节补上。

- **外观与主题**：深浅两套，默认跟随系统。主题是独立的单位（名字、深或浅、一套颜色令牌），内置 8 个：偏中性、品牌柔和、文档站原色、安静中性各出深浅两个，默认跟随系统用偏中性。主题只改颜色，不改间距、圆角、字号与布局。令牌表 `THEME_TOKENS`、主题文件格式与 `parseTheme`、内置主题 `BUILTIN_THEMES`、对比度检查 `themeContrastIssues` 在 api-webui（实验性），以后导入第三方主题用同一套校验。首帧前写好主题，刷新不闪。
- **布局**：最左侧图标栏、左栏、主区、右侧面板（两侧栏宽可拖动，见「隔离的插件前端、顶部横线贯穿与两侧栏宽拖拽」一节）；48em 以下是手机三层（按地址逐层进入，系统返回逐层退回），平板宽度两侧是覆盖式抽屉。不用卡片样式，圆角 4px 与 6px，阴影只给浮层。尺寸用 rem，跟随浏览器字号；触屏下控件自动放大。图标统一为线性图标，界面上没有 emoji。
- **会话列表**：「我的」与按适配器实例分组的房间，组默认折叠；组内只露出需要处理的与近 7 天她开过口的房间，其余收在「其余 N 个」里。房间组可以打开主区的房间表（`/rooms?instance=`），按类型与状态筛选、按列排序、批量归档与删除。底部有「已归档」，可以恢复。Cmd/Ctrl+K 搜索会话。
- **会话工作台**：时间线按条目渲染（流式、思考、工具卡、通知、回合分隔），每张可折叠；工具卡按工具声明的展示种类画命令或文件改动；审批卡挂在工具卡上，只有批准与拒绝（可附理由），出现时不抢输入框焦点、没有批准的快捷键，结算后收成一句写明结果、原因与时间，刷新后仍在；回合可回滚（两种范围都先确认）。头部有上下文用量百分比，点开是拆分表（桌面在右侧面板，手机从底部弹出），有压缩服务时写明压缩线、达到时换色。右侧面板有计划、设置、用量。输入框附件一律接收，只有附件也能发，正确处理输入法组字时的回车，触屏上回车换行、按钮发送。
- **会话设置由插件登记**：api-session-manager 新增 `registerSetting`、`listSettings`，设置项（字段、适用的会话种类、显眼程度、是否只按继承链实时解析）由拥有功能的插件登记，随它的激活撤回；`SessionConfig` 不再列具体的键，各插件经 declaration merging 加。没装或停用的插件的键原样保留，但不显示、不参与解析，重新启用后恢复。界面只列适用于这个会话种类的项：常用的在前，其余收进「高级」并按插件分组；每项显示生效值与来源，就地修改、改完即存，可以恢复继承。模型等 `composer` 档的项同时出现在输入框旁。登记的插件：agent（模型、深度思考、工具迭代上限）、persona（人设、额外提示、两个结构化输出开关）、tools（工具分组）、记忆与关系图等（召回范围，定义在 api-memory 的 `MEMORY_RECALL_SCOPE_SETTING`）、paper（白纸与远端代理六项，只对房间）。
- **会话种类与默认层**：会话种类取 api-session-manager 的 `sessionKind`（`owner`、`room`、`task`，owner 自己的 QQ 私聊算房间），列表分区、设置项的适用范围与协议共用它。全局默认、平台档与平台类型档改存宿主配置文档顶层的 `sessionConfig`（`defaults`、`platforms`、`types`，层的说明见「设置层表与场所」一节），协议新增按层读写；保存失败时撤回并报错。
- **会话协议**：握手回包加 `features`（发送、回滚、压缩，按服务在场算出）与通知 `features/changed`；会话设置按登记项给出各行，新增 `session/config/layers`、`session/config/layer/get`、`session/config/layer/update` 与通知 `session/config/changed`；`sessions/list` 加 `instance`、`platform`、`archived`，新增 `session/unarchive`，`RoomGroup` 加显示名；工具调用条目加 `display` 与审批结算 `settlement`，用量条目加 `compressAt`，`approval/settled` 加 `source` 与 `at`。
- **审批**：审批结局（含发起时就被拒的）写进工具结果的元数据，刷新后历史显示真实结局。卡上的事实按工具声明的展示种类取（api-tools 新增 `display`，exec、file_edit、file_write、file_append 已声明）；没声明的工具逐字列出全部参数。
- **压缩服务**：api-memory 新增服务 `compression`（`compress(sessionId, { reason: 'manual' })`；按会话取自动压缩线的 `compressAt(sessionId, platform?)`，设为 0 时为 `undefined`），memory-summary 提供；手动压缩改调它，`session:compress` 事件删除。自动压缩的规则见「全量压缩与按比例触发」一节。
- **历史**：刷新后能还原「已发到群」、审批结局、平台没收下与重试丢掉的几版；重试的各版不再连成一条。静默或重复跳过的那一轮说的话不落库，只在实时推送里标「未发出」。
- **安全**：所有响应带文档级 CSP；改状态的请求（含页面动作、配置写入、插件启停、登录与注销）校验来源，同一主机别的端口上的网页发不进来；Markdown 不渲染原始 HTML，外站图片显示成链接、不发请求，链接只许 http、https、mailto；`/assets/` 下缺失的文件回 404。
- **修复**：agent 给发往模型的历史加时间标注时不再改写记忆服务交出的对象（用内存记忆后端时，会话历史里的用户消息此前会被永久加上时间前缀）。
- **删除**：旧 `/ws` 协议与它的全部推送；`/api/status`、`/api/tool-groups`、`/api/llm-models`、`/api/files*`、`/api/uploaded-files*` 与配置项 `fileRoot`（通用文件管理页不再提供）；session-manager 的会话页与 14 个页面动作、checkpoint 的 4 个、todo-list 的 2 个页面动作（都由会话协议取代）；plugin-session-manager 包根导出的 `normalizeSessionConfigPatch`（会话设置改由登记的设置项校验，见上文）。webui 平台适配器仍然登记（平台名 `webui` 标明说话的是 owner），但不再经它收发消息。
- **破坏性**：
  - api-session-manager 删除 `PlatformProfile`、`getPlatformProfiles`、`getDefaults`；自研 session-manager 要实现设置登记与按层读写。
  - plugin-session-manager 不再有插件配置：`defaults` 与 `platformProfiles` 搬到宿主配置的 `sessionConfig`（见下面的升级须知）。
  - api-memory 删除 `session:compress` 事件，改用 `compression` 服务。
  - 会话设置写入改为按登记的字段校验：没有登记的键被拒绝（例如没装人设插件时 `/session.set -p` 会失败），外来字段类型的设置项必须提供 `validate`，不适用于这个会话种类的项写不进去。
  - 第三方前端：旧 `/ws` 协议已删除，改按 [api-session-protocol](docs/api/api-session-protocol.md) 与 [api-webui](docs/api/api-webui.md) 的管理推送实现。
- **升级须知**：session-manager 插件配置里的 `defaults` 与 `platformProfiles` 搬到宿主配置的 `sessionConfig`（`defaults` 里的 `llm` 改写进服务偏好，见「设置层表与场所」一节的升级须知）。会话库里每个会话自己的配置不用改。
- **发布档位**：次版本：api-session-manager、plugin-session-manager、api-memory、api-tools、api-webui、plugin-memory-summary、plugin-webui-server、plugin-webui-client、create-aalis；api-session-protocol、api-approval、plugin-session-server、plugin-paper 随首发；其余为 patch。只改注释的 api-doctor、plugin-doctor、plugin-llm-openai、plugin-commands 可以不发。

#### 删除自档案（@aalis/plugin-user-profile、@aalis/schema-message）

user-profile 不再让模型反思自己的输出、生成「自档案」再注入回所有会话。

- **删除**：配置项 `enableSelfProfile`、`selfReflectEveryNMessages`、`selfReflectHistory`、`maxSelfFacts`，以及自反思与 `__self__:<人设名>` 档案的写入和注入；指令 `/profile.self` 与 `/profile.self.clear`；`user_profile_lookup` 的 `self` 参数，返回值不再带 `isSelf`。旧配置里的这四个键启动时按 schema 裁掉并告警。
- **跨会话补齐**：开着 `allowGlobalBackfill` 时，补齐「在场参与者」跳过平台段以 `__` 开头的保留键，旧版本留下的自档案不会被当成一位参与者注入。
- **升级须知**：存量的自档案不会自动清理。开过自档案的实例用 `/profile.forget __self__:<人设名> <事实id>` 逐条删；`/profile.clear.nuke` 也能清掉，但会连同全部用户档案。
- **发布档位**：plugin-user-profile 次版本；schema-message 只改注释。

#### 页面契约第二版、插件页面与会话面板（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/api-storage、@aalis/api-publish、@aalis/api-checkpoint、@aalis/api-tools、@aalis/api-session-protocol、@aalis/schema-message、@aalis/plugin-session-server、@aalis/plugin-session-manager、@aalis/plugin-checkpoint、@aalis/plugin-agent、@aalis/plugin-tool-system、@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-paper、@aalis/plugin-publish-review、@aalis/plugin-works-site、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-authority、@aalis/plugin-skills、@aalis/plugin-doctor、@aalis/plugin-tool-browser、@aalis/plugin-user-relation、@aalis/plugin-file-reader、@aalis/create-aalis-plugin）

新 WebUI 的第五部分：插件页面换成第二版契约并全部迁移，右侧面板的宿主标签与插件标签合成一套；补齐会话工作台的几处细节，修掉命令卡与 Markdown 的显示错误。

- **页面契约第二版**（api-webui，实验性）：`webui.definePage({ key, title, icon?, placement?, order?, applies?, content | tabs, actions? })` 一次声明组件、数据源与动作，返回 `{ invalidate(componentId?, sessionId?) }`。
  - 三个位置：插件页（`/p/:instance/:pageKey`，用户可固定到图标栏）、设置（`placement: 'settings'`，界面在后续一节）、会话面板（`placement: 'session'`，`applies` 按会话判断是否适用，超时 2 秒按不适用）。
  - 五样组件：表格（客户端排序与搜索、`visibleWhen`、窄时只留标了 `primary` 的列、`detail` 宽时在右窄时进下一级）、关系图、键值 `info`、Markdown、按钮组；页面最外层可以排成标签页。嵌套最多一层，一屏最多 6 个组件、6 个标签。
  - 动作按效果分 `read`、`write`、`destructive`，可带输入（按声明的字段校验，行动作只收 `rowKey`）；`destructive` 由宿主弹确认，`confirm` 不能是空字符串。
  - 插件经 `webui.notify(notice)` 发提示，只有插件能撤回，随插件停用撤回。
  - 登记时按质量门槛校验（嵌套、组件数、引用的名字都存在、不认识的字段），不过就拒绝登记并记错误日志；数据源与动作经服务端闸门调用，只许调声明过的，返回形状不对的回 500 并告警。
  - 新增 `markdownCode`；管理面事件新增 `page.invalidate`、`layout.changed`；页面路由与布局记录的请求、返回类型在 api-webui。
- **全部页面插件同批迁移**：白纸（插件页两个标签，另有群会话面板）、作品审核、作品站、计划任务、工作流、诊断（每次运行后按结果发出或撤回提示）、浏览器、关系图与原始数据，权限与技能移到设置位置；file-reader 新增「上传的文件」会话面板；脚手架模板的页面示例改用 `definePage`。告警、待裁决数、部署失败、记录故障改发提示。几处失败不再报成功：删技能、关浏览器页、立即执行计划任务（找不到任务或这一轮还没执行完时报错）、编辑已经不在的计划任务、删除上传文件（存储删不掉时报错并保留，文件本来就不在时当作删掉了）。
- **WebUI 服务端**：删除 `/api/page-action`；`/api/pages` 改为 `{ pages }`；新增数据源与动作路由、`/api/session-pages`、`/api/page-file`、`/api/layout`。页面单元格里的文件经 webui-server 签发的下载句柄下载，私有存储根不签发，判定规则 `canIssueFileHandle` 在 api-storage，会话服务共用。固定记录与会话面板记录存在 webui-server 的插件数据里，按操作写、只认 owner，变化推 `layout.changed`。
- **会话面板的标签合成一套**：计划、设置、用量（api-webui 的 `HOST_PANEL_TABS`）与插件的会话面板页记在同一张表里，各带开关、按表的顺序排；当前标签可以关闭，关掉的从「+」重新打开并回到原位；读出时补齐缺的宿主标签、丢掉认不出的；连同宿主标签最多 50 个。用量百分比与输入框旁的设置项在标签关着时先把它打开。
- **会话**：握手回包加应用名（取宿主配置的 `name`，标签页标题与房间里她的回复用它）；已归档的会话跑一轮仍是归档，只有手动恢复才回到列表；审批卡完整显示命令、参数与 diff；模型生成参数期间就出现「正在生成」的工具卡（schema-message 的 `toolCallProgress` 加 `callId`，openai 与 deepseek 同一帧有几个调用就各报一次），没执行的在回合结束时收尾；新增 `turn/checkpoint`，回滚确认在这一轮执行过命令时写明命令的效果不会撤回；用量拆分表加堆叠进度条、图例、「剩余」与压缩线；设置值按可选项的标签显示，没设的显示默认值；登录页按主题令牌重写，深浅跟随系统。
- **工具卡的结局**：api-tools 的展示种类 `command` 可以声明退出码取自结果的哪个键（exec 已声明），退出码不为 0 时卡片记为失败并写「退出码 N」，结果被截断时照样认得出；协议的工具调用状态新增 `aborted`：回合被停止时还没结束的调用，以及历史里没有结果的调用，显示「已停止」，刷新后仍在。
- **Markdown**：单个 `~` 不再是删除线；行内公式按成文规则认（开头的 `$` 右边紧跟非空白，结尾的 `$` 左边紧跟非空白、右边不紧跟数字或 `$`），「$5 和 $10」这类金额不再被当成公式，`\(x\)`、`$$x$$` 照常；代码块（含流式中还没闭合的）、行内代码与链接地址里的 `$` 原样保留；触屏上代码块的复制按钮不再压住第一行。
- **破坏性**：
  - api-webui 删除 `registerPage`、`registerAction`、`getPages`、`renderer`、内联 SVG 图标、`refresh`、`danger`、组件 `stat`、`form`、`tabs`、`searchable` 与关系图类别的 `color`；第三方页面插件改用 `definePage`，写法见 [api-webui](docs/api/api-webui.md)。
  - plugin-file-reader 的 `deleteFile` 删不掉时改为抛错。
  - plugin-webui-server 删除配置项 `relationGraphDefaultSpacing`。
- **升级须知**：webui-server 的 `relationGraphDefaultSpacing` 改放到 user-relation 的 `graphSpacing`（含义相同，默认 120，范围 20 到 1000，超出按默认）。
- **发布档位**：次版本：api-webui、api-storage、api-tools、schema-message、plugin-webui-server、plugin-webui-client、plugin-user-relation、plugin-file-reader、create-aalis-plugin；api-publish、api-checkpoint、api-session-protocol、plugin-session-server、plugin-paper、plugin-publish-review、plugin-works-site 随首发；其余为 patch。只改注释的 api-llm 可以不发。各页面插件对 api-webui 的依赖下限抬到带 `definePage` 的版本。

#### 隔离的插件前端、顶部横线贯穿与两侧栏宽拖拽（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/create-aalis-plugin）

新 WebUI 的第六部分：插件页面默认仍是声明式，声明式表达不了时可以带自己的前端，在隔离的框架里显示；外壳的顶部横线贯穿各栏，两侧栏宽可以拖动。

- **插件前端**（api-webui，实验性）：`definePage` 多一种形态，`frame: { module, entry?, host? }` 加 `sources`，与声明式的 `content` 二选一；位置只有插件页与会话面板（设置位置只收声明式），动作不收 `row`；数据源与动作的输入按声明推导。登记时从 `frame.module` 往上取最近一个带 `name` 的 `package.json` 作包根，`name` 要等于插件名，入口要在包的 `webui/` 目录里，数据源名与动作名不超过 128 个字符。
- **托管与隔离**：webui-server 新增 `GET /frames/:token/*`（每次登记随机一个 token，撤回或重新登记后旧的作废）与 `/frames/_base/*`（助手与样式基线）。不要登录，只收 GET 与 HEAD，扩展名白名单与 realpath 两道检查，不合一律 404、不发重定向；响应带框架 CSP 与 `sandbox`、`nosniff`、`no-referrer`：脚本只认插件自己打包的文件与 `/frames/_base`，框架里不能再嵌别的网页（`frame-src`、`object-src` 为 `none`），其余（样式、字体、图片、音视频与数据请求）可以联网。iframe 只给 `FRAME_SANDBOX` 的权限，与宿主不同源，读不到宿主的 cookie 与页面，宿主接口不认框架的请求。以 IPv6 字面地址访问时不显示插件前端。
- **消息通道**：宿主在地址片段里放一个随机数，框架带着它握手，之后改走专用端口；协议版本主版本不同时不挂载。数据源、动作与宿主数据能力都由宿主转发，实例、页面与会话一律取挂载时的值。外链与 destructive 动作经宿主画的对话框，同一时刻一个，打开后 500 毫秒内不接受确认，确认框列出这次的输入值，连续取消 3 次就停止显示这个页面；外链经对话框里的真实链接打开，与宿主同源的地址不收。框架离开自己的地址、每秒超过 200 条消息时立即卸载并显示占位。错误码是封闭集合。消息校验纯函数 `parseFrameHello`、`parseFrameMessage`、能力表与能力词表（第一版 `sessions:read`、`turn:abort`）在 api-webui，第三方宿主前端共用。
- **助手与样式基线**：`/frames/_base/frame.js` 的 `connect()` 负责握手、主题令牌、请求配对与离开时通知宿主，类型是 `FrameClient`；`/frames/_base/frame.css` 只给元素级样式，颜色取主题令牌。两者随 api-webui 发布在 `dist/frame/`。
- **界面**：框架上面写一行「来自 <插件显示名>」，手动刷新就是重新挂载；握手完成前不显示，第一次加载后 10 秒没有回应时写明「页面没有响应」；插件推来的 `invalidate`、重连与主题切换都转发给框架。
- **脚手架**：create-aalis-plugin 在「提供 WebUI 页面」之后多一问「页面用自带前端？」，选了就生成不用构建的 `webui/index.html` 与 `webui/main.js`（一个数据源、一个 destructive 动作），`files` 加 `webui`。
- **顶部横线与两侧栏宽**：各栏头部同一高度、同一条下边线，横线从图标栏贯穿到右侧面板，声明式页面里的标签栏同高。左栏与右侧面板常驻时可拖动分隔条调宽（左 13.75–25rem，右 18.75–37.5rem），方向键与 Home、End 可调，双击恢复默认，拖到下限以下松手即收起，再展开回到收起前的宽度；窗口变窄时两侧按比例收，主区至少留 30rem；覆盖式抽屉按记住的宽度打开。栏宽连同收起状态按设备记在本浏览器（`aalis.panels`，每侧 `{ open, width? }`）。连接状态横条移到窗口顶部，横跨图标栏与各栏。
- **文档**：插件作者指南新增「界面：声明式页面与插件前端」，列出插件能放在哪、不能放在哪与理由；联网搜索后端由插件自己登记 `web_search`、`search_images`，与 plugin-websearch-serper 二选一。安全模型新增「WebUI 的插件前端」。
- **第三方前端**：api-webui 的 `PageView` 与 `PageDefinition` 是声明式与插件前端两种的联合，读 `content` 前先按 `frame` 区分。照 [api-webui](docs/api/api-webui.md) 的「插件前端」一节实现框架挂载与转发，不实现的显示占位即可。
- **发布档位**：次版本：api-webui（实验性）、plugin-webui-server、plugin-webui-client、create-aalis-plugin。

#### 控件与文字的比例（@aalis/plugin-webui-client、@aalis/api-webui）

按钮等控件按所在文字的比例定尺寸。

- **桌面**：按钮、图标按钮、输入框与选择框统一 28px 高，同一处的控件同高；有底色的按钮字重为常规，文字按钮为中粗。
- **触屏**：有底色的按钮看得见 36px，所有可点元素的点按范围不小于 44px，由伪元素补足，不把按钮画大；设置行同高；手机顶栏图标统一 16px。
- **插件前端样式基线**（`/frames/_base/frame.css`）：按钮与输入框跟宿主一致（28px 高、字重常规）；触屏上按钮外面一圈透明边框补到 44px，占排版位置，列表里相邻两行的点按范围不重叠；输入框与选择框触屏 44px 高、字号 16px。插件改写按钮的边框，或用简写 `background` 换底色时，触屏上底色会铺满 44px。
- **发布档位**：plugin-webui-client、api-webui 随本批的次版本，不另计。

#### 插件区与设置，深度思考按模型的档位（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/api-llm、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai、@aalis/plugin-llm-ollama、@aalis/api-agent、@aalis/plugin-agent、@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-package-manager、@aalis/plugin-package-manager、@aalis/plugin-media、@aalis/plugin-memory-summary、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-adapter-onebot）

新 WebUI 的第七部分：插件的管理搬进插件区，设置有了自己的目录；深度思考改为按每个模型声明的档位来选。

- **入口**：图标栏底部与手机第一层新增「插件」「设置」。点已在的一区收起或展开左栏；左栏是抽屉的宽度下，插件区的空白页另有「打开插件列表」。
- **插件区**（`/plugins`）：
  - 左栏是实例树，按插件声明的 `subsystem` 分组，没声明的归「其他」，多开的实例挂在插件下面；正常运行的行不写状态，缺服务、失败、已停用写一句原因；顶上是「市场」与「只看有问题的」。
  - 插件详情由宿主拼装：头部写包名、版本、状态与原因，可以停用、启用、重载、卸载，多开的其余实例另有「移除实例」；配置按插件的 schema 画表单，只提交改了的项，写法不对时逐项写在控件下面，插件失败时也能改并重新激活；密钥只写不回显，写「已设置」加「更换」「清除」；「依赖与贡献」列出缺的服务与已装没启用的提供者（一键启用写明是哪个实例）、它提供的服务、工具与指令；「实例」可以新建与移除；「页面」列出它的全部页面与位置，插件前端另写申请的宿主数据能力。
  - 市场搬到插件区（`/market`），按类型（插件、前端界面、系统组件、全部）、状态与关键词筛；装卸前列出一并装上的包、要用的服务与依赖它的插件；装上插件后跳到它详情的配置区。
  - 页面所属插件停用时的占位与「会话服务未启用」都链到对应的插件详情，会话面板里同样。
- **WebUI 服务端**：
  - 插件列表新增 `subsystem`、`version`（按包名查本地安装）、`self`（提供这个界面的插件）与没起来的原因 `lacking`、`waiting`、`unconfigured`（见「上手与故障说明」一节），删掉 `capabilities` 与 `uses`。
  - 新增 `POST /api/plugins/:name/reload`，失败的插件重载即重试，已停用的回 409。
  - 不能经自己的接口停用或卸载 webui-server（回 409），重载照常；webui-server 的 `port` 须是 0–65535 的整数、`host` 不能是空白，保存这类值直接回 400，不再让界面起不来。重载自己后，承载那次请求的连接应答完即关闭，后面的请求落到新实例。
  - 删掉 `GET /api/service-groups` 与 `GET /api/llm-providers`；`/api/models/llm` 只回 `{ providers }`，其中的 `contextId` 改为提供者的实例 id，修好会话里切换模型时解析不到模型的问题。
  - `GET /api/config` 改为 `{ config, schema, restartKeys, home }`，不再回整份配置文档；`PUT /api/config` 只保存，回执带 `restartNeeded`，重启改走新增的 `POST /api/restart`。
  - 新增 `GET /api/themes`（插件提供的主题）；可选项来源新增 `llm-thinking`，按查询参数 `dependency` 里的模型给出它的档位，默认档带 `default: true`。
  - 市场安装的回执带 `plugin`（装上的插件的主实例 id）。
- **设置**（`/settings`）：宿主的分节与插件的分节（`placement: 'settings'` 的页面）在同一个目录里，插件的分节刷新后仍在。
  - **会话默认**：按层读写会话设置，行与会话面板的设置相同，只来自插件的登记；层的选择里，平台档来自已装适配器的平台加上配置里写过的，群与私聊条目按适配器的 `sessionTypes` 出；选中的层消失后回到全局默认。会话服务不在时这一节不出现，插件列表没取到时写明原因并可以重试。
  - **外观**：跟随系统时深浅各选一个主题；主题可以导出成文件、改了再导入，导入时拒收令牌表外的名字、带 `url()` 的值与超过 16 KB 的文件，缺的令牌按偏中性补齐，对比度不够的列出但仍可用；插件经 api-webui 的贡献点 `webui:theme` 提供主题，插件停用后正在用的回到同深浅的偏中性，插件回来后自动换回；导入或插件的主题照样推给插件前端。快捷栏可以上移、下移、取消固定；会话面板的标签可以上移、下移、显示、隐藏，插件的标签另可「移出」（布局操作新增 `remove-tab`，宿主标签不收）。
  - **系统**：宿主配置每项写明来源（配置文件或默认），要重启的键标「重启后生效」，改了之后出现「改动重启以生效」与「重启」；服务偏好（有两个以上提供者或写过偏好的服务，含切换界面前端）；家目录路径。
- **深度思考的档位**：
  - api-llm：模型经 `thinking` 声明允许的档位（由浅到深，至少两档）与默认档，`ChatModelRequest.think` 改为档位 id，没带时按模型的默认档；新增 `requestedThinking`（带了模型没有的档位时抛错）与 `lightestThinking`（模型最浅的一档）。
  - DeepSeek：能思考的模型声明「关、高、自动、最高」四档；实例配置的 `thinkingMode`、`reasoningEffort` 合成默认档 `thinking`（`off`、`high`、`auto`、`max`）；模型名称去掉「(thinking)」后缀。
  - OpenAI：`thinkingParam` 改为选写法。`reasoning_effort` 写法下档位按模型族给：gpt-5.1 起为关、低、中、高（默认关），gpt-5 为最低、低、中、高（默认中），其余能思考的为低、中、高（默认中）；o1-mini、o1-preview 与 gpt-5-chat 不声明档位。`thinking` 写法为关、开。请求带了档位才发字段。
  - Ollama：只有能思考的模型声明「关、开」两档、才发 `think`；实例的 `thinking` 改为默认档（`off`、`on`）；能力探测失败时，qwen3、deepseek-r1、gemma4 按家族表仍可调。
  - 会话设置「深度思考」改为下拉，可选项按这个会话生效的模型现取（设置项登记新增 `dependsOn`，协议的设置行带上它，会话默认里按这一层的模型取，输入框旁的快捷切换同样）；没设时写出默认档；换到没有这一档的模型时按默认并写明，模型不能调时写「当前模型不能调」。`/session.set -t <档位>` 按当前模型校验，`/session` 列出当前模型的档位。
  - 摘要、标题、画像与关系抽取、合并转发摘要、识图这些压低思考的调用改用模型最浅的一档；media 的 `vision.think`、`audio.think` 开启时按模型的默认档。
- **设置行与表单**：插件配置、页面动作与设置行按字段类型共用一套控件，动作表单里的开关改为标签在上；保存中编辑控件不可用，连着勾多选不再丢项；Safari 与 iOS 上点模型旁的刷新不再收起编辑；设置正文、插件详情与市场最宽 45rem。
- **破坏性**：
  - api-llm 的 `ChatModelRequest.think` 从布尔改为档位 id；会话设置的 `think`（`SessionConfig.think`，现由 api-agent 声明）改为档位 id。自己实现 LLM 提供者的，要声明 `thinking` 才能被调档，把档位翻成自己的线上字段前先过 `requestedThinking`；调用方压低思考改带 `lightestThinking(model)`。
  - api-package-manager 的 `install()` 回 `InstallResult`，自己实现包管理服务的要带上 `plugin`。
  - plugin-webui-server 删除 `GET /api/service-groups`、`GET /api/llm-providers`，插件列表删掉 `capabilities` 与 `uses`，`GET /api/config`、`/api/models/llm` 的回包与 `PUT /api/config` 的行为如上；第三方前端照 [plugin-webui-server](docs/plugins/plugin-webui-server.md) 的 REST 表改。
- **升级须知**（配置改名，旧键不再认）：
  - DeepSeek 实例删掉 `thinkingMode`、`reasoningEffort`，改写 `thinking`：原来 `thinkingMode: disabled` 的写 `off`，其余按原来的 `reasoningEffort` 写 `auto`、`high` 或 `max`。原来 `thinkingMode: enabled` 会对没标思考的模型也强开，要保留就在 `modelCapabilities` 里给这些模型加上 `thinking`。
  - Ollama 实例的 `thinking: true` 改写 `on`，`false` 改写 `off`。
  - OpenAI 实例的 `thinkingParam: false` 删掉即可（缺省就是 `reasoning_effort`），`true` 改写 `thinking`，并在 `modelCapabilities` 里给经这个实例的思考模型加上 `thinking`。
  - 会话设置里的 `think`（会话的覆盖与宿主配置 `sessionConfig` 的各层）从布尔改成那一层生效模型的档位 id；拿不准模型时删掉，按模型的默认档。旧的布尔值读到时当作没设置，并告警一次。
  - media 的 `think` 开启时原来对 Ollama 强开思考，现在按 Ollama 实例的默认档；实例默认档是 `off` 时识别不再思考，要思考就把实例默认档设成 `on`。
- **发布档位**：次版本：api-llm、api-agent、api-session-manager、api-webui、api-package-manager、plugin-webui-server、plugin-webui-client、plugin-llm-deepseek、plugin-llm-openai、plugin-llm-ollama、plugin-agent、plugin-session-manager、plugin-media；api-session-protocol、plugin-session-server 随首发；其余为 patch。只改注释或说明的 api-hooks、api-trigger、plugin-trigger-laya 可以不发。

#### 需要处理、运行状况、用量与体验补齐，管理面 REST 契约（@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/api-llm、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai、@aalis/plugin-llm-ollama、@aalis/api-agent、@aalis/plugin-agent、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/api-media、@aalis/plugin-media、@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/plugin-mcp-client、@aalis/plugin-persona、@aalis/plugin-tools、@aalis/plugin-paper、新包 @aalis/plugin-usage-stats）

新 WebUI 的第八部分：要处理的事汇总到一处，有了运行状况页与用量统计；时间线与输入框补齐体验；管理面 REST 成为公开契约。

- **需要处理**：webui-server 把未结的审批、插件故障（失败与缺服务）和插件的提示汇总成一个列表（`GET /api/attention`，类型 `AttentionItem`、`AttentionResponse`），变化时经 `/admin` 推 `attention.changed`。首页上方（手机上在第一层顶部）的摘要最多五条，空了不出现；插件详情头部之后列这个插件的提示；标签页标题的数改为「需要处理」加「我的」区完成未读，都为 0 时只写应用名。重取失败时留着上一次的结果并写明「没刷新成功」。
- **MCP 连不上的提示**：plugin-mcp-client 可选使用 webui-server，某个 MCP 服务器连不上时发一条 error 提示（标题写服务器、说明写原因、跳转去配置），改好配置重载后撤回。
- **运行状况**（`/health`）：概况列出全部需要处理的事与平台连接；日志标签（`/health/logs`）有「只看错误」「审批」两个预设，级别、插件、文字的筛选写进地址，可以往前翻更早的日志。图标栏底部与手机第一层新增「运行状况」，角标是需要处理的数（只有它带角标）；插件详情头部新增「查看日志」。
- **日志的筛选**：`/api/logs/tail`、`/api/logs/range` 按 `level`、`plugin`、`text` 在服务端筛，写法不对回 400；`/admin` 的 `log.subscribe` 可以带 `filter`，只推符合的行，再订阅一次换掉筛选。按插件筛时认这个实例与它分出的子作用域。plugin-session-server 每个审批结算记一行 info 日志（会话、工具、结局、原因）。
- **用量统计**：
  - api-llm：请求可以带 `purpose`、`sessionId`，经 `llm` 的绑定接口调用时 `caller` 由宿主填成调用方这次激活的实例；服务商登记模型时套 `metered(model, events)`，每次调用拿到用量就发 `llm:usage`（`LLMUsageEvent`），服务商回的数不合规时不记；新增可选的余额查询 `LLMModel.balance()` 与 `LLMBalance`。三个第一方服务商都已套上，新增必需服务 `events`；它们都不提供余额查询。
  - 调用方带上用途与会话：对话与子任务（plugin-agent）、摘要（plugin-memory-summary）、识图与转写（plugin-media，api-media 的 `DescribeInput`、`DescribeImageOptions`、`TranscribeInput` 加 `sessionId`）。
  - 新包 plugin-usage-stats：把每次调用记进家目录 `state/usage/llm-calls.jsonl`（只追加、启动时按行读回、不自动清理），「用量统计」页按天、按周、按模型列 token，配置了单价（`prices`，每百万 token 的「输入, 缓存命中, 输出」）时估算费用，服务商实现了余额查询时多一个「余额」标签。不在任何档位里默认安装。
  - 用量拆分表的行名与次序由产出方给：api-agent 的 `token:usage` 新增 `parts`（`TokenUsagePart`），协议的 `usage` 条目带 `parts`，客户端照条目画行、不再依赖 api-agent。
  - 每轮回复下面那行写这一轮的输入与输出 token（协议回复条目的 `model` 加 `promptTokens`、`completionTokens`），实时与刷新后一致。
- **时间线**：连续 3 个以上的工具调用收成一行（按展示种类计数，有待审批、失败或运行中的不收，被停止的照收，还在跑的这一轮末尾那一组不收），点开才渲染；没有回复的一轮写「没有回复」，连续几轮合成「N 轮没有回复」（刷新后不还原）；连对话一起回滚时那一轮的提问放回输入框，不自动发；文件与成品一行写名字与类型，文本类可以预览（512 KB 以内）；图片取不到时显示替代（时间线、Markdown、页面单元格）；代码块上方一条标题行写语言名与复制按钮；回合进行中头部有运行指示；认不出的展示种类走通用卡。
- **输入框**：快捷切换只写值，名字在读屏标签与悬停提示里；草稿按会话存在本浏览器（最近 50 个会话），切会话与刷新后恢复，发出后清掉；文件可以拖进会话成为附件；会话连接反复被来源校验拒绝而登录正常时，连接横条提示检查反向代理是否转发了原始 Host。
- **选择器**：一种能过滤（10 项起出现过滤框）、手机上从底部弹出的选择器取代全部原生选择框；菜单与选择器在打开着的对话框里也能用。
- **设置行**：api-session-manager 的 `SessionSetting` 新增 `unset`，写这一项没设又没有默认值时的含义，协议的设置行带上它，session-manager 拒收空串；第一方设置项都写上了（「最大工具迭代」与「人设」的默认值取插件配置）。深度思考的档位当前模型没有时写那一档的名字与默认档名（`/api/models/llm-thinking` 另回 `labels`）。触屏上「恢复继承」与名字对齐。房间表下面一句话指去「会话默认」。
- **搜索**：⌘K / Ctrl+K 在会话之外也按名字找有自己地址的页面与插件（显示名、包名、实例 id），分三组列出；会话服务不在时照样找页面与插件。
- **声明式表格**：纯数字的列按这一列最多的小数位补齐（最多 3 位），数字按千位分组，表头文字与数字右对齐。
- **管理面 REST 契约**（api-webui，实验性）：全部路由的请求与回应类型进 `rest.ts`（`WebuiRestRoutes`、`WebuiFileRoutes`、`WebuiRestResponse`），市场的类型一并移入；webui-server 一律经 `route()` 按契约登记，响应编译期受约束，守卫与走查用例逐条核对实际登记的路由。失败一律回 `ErrorResponse`（请求体不是 JSON、路径参数解不开、处理时出错也是），不再回带堆栈的 HTML。插件区左栏头部新增「重新扫描插件目录」。webui-server、session-server 与会话协议的源码加上只认契约不认插件的守卫。
- **破坏性**：
  - plugin-webui-server 删除 `GET /api/plugins/:name/config`（插件列表每项已带同样形态的 `config`）与 `POST /api/config/save`（写路由都自己落盘）；`PUT /api/config` 带核心键以外的键回 400，回执去掉 `ignored`；`/api/models/<服务>` 的通用来源只回 `{ models }`；登录与服务偏好的错误回应去掉 `ok: false`，失败一律回 api-webui 的 `ErrorResponse`。第三方前端照 [api-webui](docs/api/api-webui.md) 的「管理面 REST」一节改。
  - 自己实现 LLM 服务商的，登记模型时套 `metered` 才会被记账；不套照常能用，只是不记。
- **发布档位**：次版本：api-webui、api-llm、api-agent、api-session-manager、api-media、plugin-webui-server、plugin-webui-client、plugin-llm-deepseek、plugin-llm-openai、plugin-llm-ollama、plugin-mcp-client；plugin-usage-stats 首发 0.1.0（对 api-llm 的依赖下限抬到本批的新版本），api-session-protocol、plugin-session-server、plugin-paper 随首发；其余为 patch。只改注释的 schema-message 可以不发。

#### 后台任务：可转后台的工具调用与「后台」标签（@aalis/api-tools、@aalis/plugin-tools、@aalis/plugin-tool-system、@aalis/plugin-tool-code-runner、@aalis/plugin-office、@aalis/plugin-draw、@aalis/api-media、@aalis/plugin-media、@aalis/plugin-mcp-client、@aalis/api-checkpoint、@aalis/plugin-checkpoint、@aalis/api-authority、@aalis/schema-message、@aalis/api-agent、@aalis/plugin-agent、@aalis/plugin-adapter-onebot、@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/plugin-subtask、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/api-webui、@aalis/plugin-webui-client）

新 WebUI 的第九部分：耗时的工具调用不再挡住对话。声明了可转后台的工具在前台等一段时间还没结束，就转到后台继续跑，她先回复，结束时再接着说；会话面板新增「后台」标签，可以看输出、停止。

- **转后台**（api-tools、plugin-tools）：工具定义可以声明 `background`（可带 `yieldSeconds`，缺省 30 秒）。执行器给声明了的工具的参数表补两项：`waitSeconds`（前台最多等多少秒）与 `runInBackground`（立即转），执行时先取出，审批事实与工具拿到的参数里都没有它们；参数表里已有同名项的工具当作没声明。过了守卫之后先在前台等，在前台时回合中止一并中止它；到时没结束或要求立即转的，对话回合里的调用登记成后台任务，先回给模型任务 id 与已有输出的末尾，此后停止键与新消息打断都不动它。不在对话回合里的调用（workflow 的工具节点、mcp-server）没有可以通知的对话，到时中止并回报已有输出。调用上下文新增输出口 `output`，进度写进它，执行器转成 `tool:output`（一次调用最多推 64 KiB）并留进输出缓冲。
- **后台任务登记**：新服务 `background-tasks`（描述符 `backgroundTasks`，类型 `BackgroundTask`、`BackgroundTaskService`）可查、可取输出、可停，变化发 `background:changed`；共用的结局判据 `toolFailed`、`integerIn` 与参数名判据 `takenBackgroundParams` 进 api-tools。结局：结果带 `error` 或命令的退出码不为 0 为失败（退出码记在任务的 `exitCode`），被停止为 `stopped`，工具撤回、插件停用、重启时还在跑的为 `aborted`。同一会话里对话回合中在跑的可转后台调用最多 `background.maxPerSession`（默认 4，前台与后台一起数），满了时在过守卫之前就拒绝；守卫拒绝或抛错都让出名额。登记写进插件数据 `pluginData:/tools/background-tasks.json`（不记输出与结果，每个会话留最近 20 条结束的），重启后读回，还在跑的落成 `aborted`。新配置 `background.maxWaitSeconds`（默认 600，最大 2147483）与 `background.maxPerSession`。
- **四个后台任务工具**：可见的工具里有可转后台的时，模型多拿到 `background_list`、`background_output`、`background_wait`、`background_stop`，按会话放行：本会话里谁起的任务都看得到、停得了，别的会话里的回「不存在」。
- **结束通知**：后台任务正常结束（含失败）时向起它的会话注入一条宿主通知（`hostNotice.kind` 为 `background-task`），身份取起它的那次调用，正文只写任务 id、工具名、结局与退出码、用时；回复时引用起它的那条消息（`InboundTurn.messageId`、`hostNotice.replyTo`、`OutgoingMessage.replyTo`，OneBot 只给第一条分条加引用段）。由结束通知开的回合里转后台的不再通知；被停止、被中断、停机期间结束的不通知。
- **第一方工具**：exec、http_download（plugin-tool-system），run_python、run_javascript（plugin-tool-code-runner），pdf_convert（plugin-office），draw_image、draw_animation（plugin-draw），analyze_image（plugin-media）与 MCP 桥进来的工具声明可转后台，并跟随中止信号（api-media 的 `DescribeInput`、`DescribeImageOptions` 加 `signal`）；pdf_convert 与 GIF 编码去掉固定的 60 秒。MCP 工具的请求超时交给让出时限，参数撞名的仍用 SDK 默认的 60 秒。代码执行的脚本非零退出或被信号结束算失败（结果带 `error`）。
- **会话数据**（api-agent、api-session-manager、plugin-session-manager、plugin-subtask）：`agent:turn:after` 带出错原因；`SessionInfo` 加 `lastTurn`（最近一轮的结局、结束时间与出错原因，原因最多留 200 字）与按会话累加的 `tokens`（订阅 `llm:usage`，不改 `updatedAt`）。子会话与根会话同一套收口，最后一轮出错为 error，其余为 completed。子任务被停止时在 `check_subtask`、`wait_subtasks` 与父会话提醒里报「已停止」，`wait_subtasks` 随即返回；出错的带上原因。
- **会话协议**（api-session-protocol、plugin-session-server）：新增 `background/list`、`background/watch`、`background/output`、`background/stop`、`background/stopAll` 与推送 `background/changed`（开始、结束、停止立即推，只有最后一行变了的每秒合并一次）；`stopAll` 停各级子会话的回合与本会话、各级子会话的后台任务，不停本会话自己的回合。后台任务带命令的退出码 `exitCode`（取自登记，工具所属插件停用、重启之后照样在）。摘要加 `background`（在跑的后台工作数，含子会话）、`tokens`（含子会话的合计）、`lastTurn`、`reason`、`ancestors`，每次推送连同各级父会话；`sessions/list` 可以只列有后台工作的；转了后台的工具卡带 `taskId`，历史里同样还原。
- **WebUI**（api-webui、plugin-webui-client）：会话面板的宿主标签加「后台」，有子会话或后台任务时出现：子会话按会话树列出，工具调用列这个会话的任务，在跑的在前、结束的收进「已结束」；可以看输出（可复制，手机上全屏）、停止、全部停止，最后一行里的本机网址在本机打开页面时给「打开」链接。时间线里转了后台的工具卡保持活的；会话头部有「后台 N」（手机上收进「更多」并加一个点）；子会话页顶部写「父会话 › 本会话」，可以逐层退回；用量面板写会话累计的输入与输出 token；运行状况新增「正在运行」，归档的会话也列出。左栏只列根会话，删除行上的子任务展开，有后台工作的行写「后台 N」，出错的写一句原因。
- **破坏性**：
  - 删除 `exec_background`、`process_list`、`process_read`、`process_kill`：长任务用 exec 的 `runInBackground`，或等它到时自己转后台；查看与停止用四个后台任务工具。
  - 删除 exec、http_download、run_python、run_javascript 的 `timeout` 参数与结果里的 `timedOut`：带 `timeout` 的调用（如 workflow 工具节点里写死的参数）会被参数校验拒绝，去掉即可，要多等就给 `waitSeconds`。不在对话回合里的调用到让出时限（默认 30 秒，最多 `background.maxWaitSeconds`）还没结束就被中止；此前 exec 默认 30 秒、最多 300 秒超时。
  - 删除配置 plugin-tool-system 的 `shell.defaultTimeout`、`shell.maxTimeout`，plugin-tool-code-runner 的 `defaultTimeout`、`maxTimeout`。
  - pdf_convert 失败时改为报错（结果带 `error`），不再回 `{ success: false }`；MCP 工具的远端错误与调用失败以 `error` 回。
  - `wait_subtasks` 的 `timedOut` 只在等满时还有没结束的子任务才为真（此前子任务出错也算）；子任务状态多了 `stopped`。
- **发布档位**：次版本：api-tools、plugin-tools、plugin-tool-system、plugin-tool-code-runner、plugin-office、plugin-mcp-client、api-media、schema-message、api-authority、api-agent、api-session-manager、plugin-session-manager、plugin-subtask、api-webui、plugin-webui-client；api-checkpoint、api-session-protocol、plugin-session-server 随首发；其余为 patch。plugin-tool-system、plugin-tool-code-runner、plugin-office、plugin-draw、plugin-media、plugin-mcp-client 对 `@aalis/api-tools` 的依赖下限抬到本批的新版本；plugin-tools 新增依赖 api-storage、schema-config、schema-message、util-text-normalize。

#### 收尾第一批：契约清理与中立、体验与无障碍、结束通知与 /help（@aalis/schema-message、@aalis/api-llm、@aalis/api-agent、@aalis/api-tools、@aalis/api-commands、@aalis/api-session-manager、@aalis/api-session-protocol、@aalis/plugin-agent、@aalis/plugin-tools、@aalis/plugin-commands、@aalis/plugin-authority、@aalis/plugin-session-manager、@aalis/plugin-session-server、@aalis/plugin-message-archive、@aalis/plugin-file-reader、@aalis/plugin-image-sender、@aalis/plugin-adapter-onebot、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-maimai、@aalis/plugin-webui-server、@aalis/plugin-webui-client）

新 WebUI 的第十部分：清掉不再使用的契约，会话服务不再按平台或插件的文字格式去猜存档内容，补上出错时的重试与日志入口和无障碍，后台任务的结束通知画成一行状态，/help 只列能用的指令。

- **契约清理**（schema-message、plugin-agent、api-llm、api-session-manager、plugin-session-manager、plugin-file-reader）：外发的 `OutgoingMessage` 不再带 `reasoningContent`、`segments`（思考与时间线经会话协议与存档取），`modelInfo` 只留 `provider`、`model`、`promptTokens`、`completionTokens`；删除 api-llm 的 `ModelInfo`、会话管理的 `getTree` 与 `SessionTreeNode`（子会话用 `getChildren` 逐层取）；plugin-file-reader 不再提供 `file-reader` 服务，上传的文件只经它自己的工具与会话面板取用。
- **存档与会话历史**（schema-message、plugin-message-archive、plugin-session-server、api-agent，以及写元数据的 plugin-agent、plugin-webui-server、plugin-image-sender、plugin-adapter-onebot）：`WellKnownMetadataKeys` 登记存档元数据的键（键名不变，存量数据不用迁移），新增 `ArchivedAttachment`。存档另记发言人写的话（`spokenContent`）与附件清单（`attachments`：种类、名字、地址），附件地址只记网址与根在存储根表里的存储地址，私有引用（如 `aalis-file://`）不进清单；不再写 `fileNames`。会话历史与实时推送里的提问只显示发言人写的话，文件显示成卡片，有地址的图片显示成图片；没有这两个键的旧提问显示存档原文。api-agent 写明两条约定：落库按登记的键；房间里一轮只把最后一条回复交给平台。
- **坏数据**（plugin-session-manager、plugin-session-server）：会话记录的可选字段存成 null 或类型不对时，去掉这个字段照常载入（存储把 undefined 存成 null 的记录因此不再从会话列表里消失）；必填字段不对的记录移到命名空间 `sessions-rejected` 并记 warn，同 id 的房间再来消息不会覆盖它。存档里字段不对的消息不进历史并记 warn，不再让整个快照取不出来。
- **WebUI 体验与无障碍**（plugin-webui-client、plugin-webui-server、plugin-user-profile）：
  - 取数失败的区域与出错提示带「重试」与「查看日志」，日志按来源实例筛好；保存宿主配置后重取失败时写「没刷新成功」，不再静默显示旧值。
  - 会话面板关闭当前标签的按钮移到标签栏末尾，键盘与读屏都能到达，悬停提示写 Delete；可关闭的标签按 Delete 关闭。
  - 运行状况角标的读屏名改为「运行状况，N 项需要处理」；端到端测试加 axe 无障碍检查。
  - 构建目标改为 Chrome 129、Edge 129、Firefox 131、Safari 16。
  - `?token=` 登录后保留其余查询串；多行通知（如指令回复）保留换行与缩进。
  - 新增「用户档案」页，可查看与删除事实，只删不改。
- **后台任务结束通知**（api-tools、schema-message、plugin-tools、plugin-message-archive、api-session-protocol、plugin-session-server、plugin-webui-client）：`hostNotice` 加可选的 `facts`（给界面的事实，不进模型），登记存档键 `HostNoticeId`、`HostNoticeFacts`；api-tools 新增 `BACKGROUND_TASK_NOTICE` 与 `BackgroundTaskNoticeFacts`，结束通知带工具名、结局、用时与退出码；会话协议的通知条目加 `noticeId`、`facts`。时间线把结束通知画成一行状态，点开是这个任务的日志；回滚确认在这一轮有转到后台的调用时，提示它们在这一轮结束之后写的文件不会撤回。
- **指令与 /help**（api-commands、plugin-commands、plugin-maimai、plugin-user-relation、plugin-agent、plugin-authority、plugin-user-profile）：
  - `/help` 只列调用者能用的指令，判据与执行同一份；用不了的当作不存在，执行时的拒绝提示不变。输出为各平台通用的纯文本；指令后加 `-h` 或 `--help` 回它的用法；裸敲分组与写错选项时附的用法同样过滤。
  - api-commands 新增 `argument(name, description)` 与 `PositionalArgSpec.description`；选项的取值可带说明；约定描述的第一句是 /help 里的摘要。
  - 负数可以直接作位置参数，如 `/level <平台>:<用户> -1`；修复以 `no-` 开头的选项名不能用；`/relation show` 的 id 为空、`/session.set` 一项都没给时回明确的提示。
  - plugin-maimai 删除手写帮助，裸敲 `/maimai` 回自动生成的用法；recent 的条数跟在 `qq:` 目标后面也生效。
- **权限**（api-tools、api-commands、plugin-authority、plugin-tools、plugin-commands）：`setExecutionGuard` 接受 `undefined`；停用 plugin-authority 时摘掉它注入的守卫，工具与指令回到 fail-closed（此前停用后仍按旧的等级表裁决）。
- **破坏性**：
  - schema-message：`OutgoingMessage` 删除 `reasoningContent`、`segments`，`modelInfo` 删除 `totalTokens`、`elapsedMs`。
  - api-llm 删除 `ModelInfo`；api-session-manager 删除 `getTree`、`SessionTreeNode`；plugin-file-reader 删除 `file-reader` 服务（`fileReader` 描述符、`FileReaderService`、`FileMeta`）。
  - plugin-message-archive 不再写 `fileNames`。
  - api-commands：`OptionSpec.choices` 改为 `OptionChoice[]`（登记时仍收字符串）；`-h`、`--help` 成为保留选项，声明名为 `help`、`h` 或别名为 `-h`、`--help` 的选项时登记抛错。
- **发布档位**：次版本：schema-message、api-llm、api-tools、api-commands、api-session-manager、plugin-session-manager、plugin-message-archive、plugin-file-reader、plugin-commands、plugin-user-profile、plugin-webui-client；api-session-protocol、plugin-session-server 随首发；其余为 patch。plugin-message-archive 新增依赖 api-storage（可选服务 storage），plugin-user-profile 新增依赖 api-webui（可选服务 webui-server）。

#### 改用 Node 自带的 node:sqlite，最低 Node 24.15.0（@aalis/plugin-memory-sqlite、@aalis/create-aalis、@aalis/runtime、@aalis/plugin-doctor、@aalis/plugin-package-manager）

SQLite 记忆后端不再需要原生编译：换 Node 大版本不用重装依赖，装机也不用编译工具。整个项目的最低 Node 版本随之定为 24.15.0，这一版起 `node:sqlite` 不再打实验警告。

- **plugin-memory-sqlite**：改用 Node 自带的 `node:sqlite`，不再依赖 better-sqlite3。旧的数据库文件照常打开读写，不用迁移。开库设 WAL 与 `synchronous = NORMAL`（系统崩溃或断电时可能丢最后几次提交，库文件不会损坏），遇锁照旧最多等 5 秒；消息没有 `content` 时按空值落库，不再报错。Node 太旧（取不到 `node:sqlite`，或它缺本插件要用的事务状态与遇锁等待，即 22.16 之前与 23.x）时激活失败，报错写明需要 Node 24.15.0 起并指向升级说明；删掉原来原生模块版本不符时的 rebuild 提示。
- **create-aalis**：一开头检查 Node 版本，低于 24.15.0 时不生成项目，报错只写需要的版本、当前版本与文档站「升级 Node」一节的地址；生成的项目 package.json 写 `engines`。
- **plugin-doctor**：`env.node` 按 24.15.0 判，低于它报错并写明升级办法（此前按 22 推荐）。
- **engines**：根、runtime、create-aalis、plugin-memory-sqlite 写 `"node": ">=24.15.0"`。
- **文档**：README、CONTRIBUTING、入门与脚手架页改为 Node 24.15 起；「第一次运行」新增「升级 Node」，写明各平台的升级步骤。
- **升级须知**：在 Node 22 上运行的实例，升级到本批之前先把 Node 换到 24.15 起；在新 Node 上，旧版 plugin-memory-sqlite 的原生模块会因版本不符激活失败，随本批一起升级即可。
- **发布档位**：次版本：plugin-memory-sqlite、create-aalis；patch：runtime（只加 engines）、plugin-doctor；plugin-package-manager 只改注释，不发版。

#### 上手与故障说明：脚手架、开始使用与需要处理、看不了图、报错写明怎么修（@aalis/create-aalis、@aalis/create-aalis-plugin、@aalis/runtime、@aalis/api-doctor、@aalis/plugin-doctor、@aalis/api-webui、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/api-package-manager、@aalis/plugin-package-manager、@aalis/plugin-cli、@aalis/plugin-media、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-memory-vector、@aalis/plugin-memory-summary、@aalis/plugin-session-manager、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-openai、@aalis/plugin-llm-ollama、@aalis/plugin-embedding-ollama、@aalis/plugin-maimai、@aalis/plugin-okx-trading、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-office、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-usage-stats、@aalis/plugin-process-local、@aalis/plugin-code-sandbox-os、@aalis/schema-config、@aalis/api-host-config）

新用户从建项目到第一次对话少走弯路，出了问题界面直接说清是哪个插件、为什么、怎么修。

- **create-aalis**：默认流程只问四件事：项目名、对话模型（选了要 key 的可以当场粘贴，输入不回显）、接入平台、要不要长期语义记忆。默认集不再装联网搜索（full 档照旧装），WebUI 挪进平台组；档位、记忆后端、embedding、向量库收进 `--advanced`。按对话能力探测本机 Ollama（认 `OLLAMA_HOST`），探到时对话模型与语义记忆默认用它、零 key 可用，没有对话模型时提示先 `ollama pull`。LanceDB 在没有预编译件的平台上不出现。装依赖失败时按类别写出原因与修法（网络与源、源上没有这个包或版本、权限、磁盘、原生模块编译、平台不支持、浏览器下载、peer 冲突）。生成的 README 与结尾提示和实际一致（WebUI 端口、装插件后要重启或「重新扫描」）。提问时按 Ctrl+C 写「已取消，没有生成任何文件」、退出码 130。断网时 full 档的离线清单补上联网搜索与绘图。
- **create-aalis-plugin**：生成的依赖写成「源上当前版本起、1.0 之前」的区间，查不到版本就退出并写明怎么修（新增 `--registry`），不再写 `latest`；示例工具声明 `risk`，注释写三档与可转后台的声明；新增一问「登记会话设置项？」；指引全部改用 npm；显示名按字面量转义写进源码。
- **runtime**：`--init` 建的家目录写上 cli、webui 两个平台档（`enabledToolGroups: ["*"]`，无条件写，平台没装时不起作用，多人平台不代开），与 create-aalis 生成的一致；启动告警改用共享判据，沿依赖链写到根。
- **缺服务与等待启动的共享判据**（api-doctor 新增 `unmetDependencies`、`describeUnmet` 与相关类型）：沿依赖链追到根，根的情形分失败、已停用、待配置、没有提供者、成环、在运行却没在提供，以及在启动；只收插件状态快照与当前可用的服务名。runtime 启动告警、plugin-doctor 的 `plugins.pending`、WebUI 的「需要处理」、CLI 欢迎行与市场卸载闸共用这一份，说法一致。
- **WebUI**：
  - 「需要处理」每个缺服务的插件一行，说明写到根插件的链与根的情形，按钮直达根插件（待配置的「去配置」，用提醒色）；提供者还在启动的写「等待 <提供者> 启动」，不计数，插件树不加标记。插件详情、「会话服务未启用」与启用、保存的回执用同一句。
  - 首页按状态出现「开始使用」：还没有能对话的模型时列出已装的对话模型插件与状态，以及市场里可装的提供者，有了模型就消失。
  - api-webui：插件列表项与「需要处理」的插件项以 `lacking`、`waiting`、`unconfigured` 写没起来的原因；`PluginListItem` 带 `configSection`，`MarketplacePackage` 带 `provides`；默认子系统表新增「媒体」「工作流」。
  - 插件树：本地进程有了显示名并归「系统」，代码沙箱归「工具」。
  - webui-client 打包用的库挪进 `devDependencies`，装进项目时不再拉 React 等运行库（默认集实测从 458 个包、290M 降到 214 个包、58M）。
- **插件市场**（plugin-package-manager、plugin-webui-server、plugin-webui-client）：按包声明提供的服务检索，卡片标「提供：…」。卸载默认保留配置段与它引用的密钥，与 `npm uninstall` 一致，重装后按原段启动；配置文件里有这一段时卸载框给「同时删除配置（含 N 个密钥）」，默认不勾，勾了只删没人再引用的密钥。只有被卸的插件自己正在提供服务时才拦依赖它的插件，待配置、失败或已停用的唯一提供者可以直接卸掉换一个。装卸失败的回执与脚手架用同一张类别表写原因与修法。
- **plugin-cli**：有插件没起来时，欢迎行加一句「有 N 个插件没起来，输入 /doctor 查看原因与修法」（没有诊断插件时改说看日志）。
- **plugin-media**：图一律落盘、在正文留引用；没有能看图的模型时，消息另加一行「附了 N 张图，当前无法查看」；识别失败或返回空的，引用照留，描述写获取或识别失败。新增 doctor 检查「识图」。
- **报错写明怎么修**：作者指南新增「报错与故障说明」，第 9 节「apply 里别 throw、记日志后优雅降级」改为「部分功能坏了才降级，整体用不了就抛错或发提示」。第一批普查改了激活失败、doctor 检查、脚手架与市场的报错：对话模型取不到模型列表、SQLite 与 MongoDB 开库或连接失败、配置不是 storage URI 等都写明修法；指向升级说明的地址改成文档站完整地址；登录页「token 在启动日志里」的失实文案改正。
- **破坏性**：
  - api-package-manager：`uninstall` 默认保留配置段与密钥（此前市场卸载删段），要删段传 `removeConfig`。
  - plugin-package-manager：导出函数 `findServiceDependents` 多了必填参数 `available`。
  - plugin-maimai、plugin-okx-trading 缺凭据时从「告警后跳过」改为激活失败，WebUI 标「待配置」；plugin-asr-openai、plugin-asr-whisper-cpp 的必需项改为 schema 必填。
  - create-aalis：默认集不含联网搜索；`--tier minimal` 默认也带 WebUI；`--advanced` 的 embedding 改为单选。
  - create-aalis-plugin：生成的依赖不再是 `latest`，查不到版本时退出。
- **发布档位**：次版本：api-webui、api-doctor、api-package-manager、plugin-package-manager、plugin-webui-server、plugin-webui-client、plugin-doctor、plugin-media、create-aalis、create-aalis-plugin、plugin-maimai、plugin-okx-trading；plugin-usage-stats 随首发；其余为 patch。新增依赖：api-webui、plugin-package-manager、plugin-webui-server、plugin-media 依赖 api-doctor，plugin-cli 依赖 api-doctor 与 api-commands（可选使用 plugins、commands），plugin-media 可选使用 doctor；这些对 api-doctor 的下限发布时抬到本批 api-doctor 的新版本。

#### 报错普查第二批：指令回复与提示写明修法，吞掉的故障交到用户眼前（@aalis/api-storage、@aalis/plugin-scheduler、@aalis/plugin-authority、@aalis/plugin-media、@aalis/plugin-code-sandbox-os、@aalis/plugin-mcp-client、@aalis/plugin-image-sender、@aalis/plugin-commands、@aalis/plugin-agent、@aalis/plugin-maimai、@aalis/plugin-user-profile、@aalis/plugin-webui-server）

接着「上手与故障说明」的第一批，把剩下会到用户眼前的报错改成写明出了什么事、该做什么。

- **存储路径填错**（api-storage；SQLite 记忆、Flat 与 LanceDB 向量库、人设等用存储路径的插件）：新增 `isHostAbsolutePath`；配置里的路径写成本机路径（`/abs`、盘符路径、`~/`）时激活失败只有一行，写明这里要填 storage URI（如 `data:/aalis.db`）、要用存储根以外的目录就先在「本地存储根」加一个根并打开「允许写」，不再报「未知存储根」加整段堆栈。
- **计划任务**（plugin-scheduler）：配置文件里某个任务的 `timeZone` 写错，不再让整个插件起不来，只这个任务发「没有排上」提示；计划任务页新建、编辑与 `scheduler_create_job` 当场校验 cron，无效的拒收、不落盘（此前收下后永远不跑）；持久化任务文件读不出来时发提示，按原因给修法；拒写期间的回执指向「需要处理」里的提示。
- **权限管理**（plugin-authority）：`users.json` 读不出来时在「需要处理」里发提示并带出原因（读取报错、JSON 解析错误或版本不对），修好后撤回；`/level` 的回执写明怎么修。
- **多模态媒体识别**（plugin-media）：图片落盘失败不再悄悄丢图：记 warn 并写进报告条目，识别照常进行。
- **代码沙箱**（plugin-code-sandbox-os）：没有可用后端时的告警写修法与原因；新增 doctor 检查「代码沙箱」。
- **MCP 客户端**（plugin-mcp-client）：连不上的提示先写修法（检查 command、args、env，保存即重连）再接原因。
- **发图**（plugin-image-sender）：`send_attachment` 的 `storage_uri` 或历史引用写成本机路径时，回一句要写存储地址，按库外来源拒发。
- **指令回复**（plugin-commands、plugin-agent、plugin-maimai、plugin-user-profile）：`/session` 系列、`/clear` 在会话管理或记忆后端不在时，写明在 WebUI 插件区启用或从配置文件的 `disabledPlugins` 删掉，起不来时用 `/doctor`；舞萌查分凭据被拒时写检查 `developerToken`，连不上或读到超时写稍后再试并带原因，绑定与解绑分开写两种原因；用户事实档案的行为指令关着时写明打开 `enableInstructions`。删掉几处不可达的分支（`/shutdown`、`/restart` 的「无法访问应用服务」等）。
- **WebUI 服务端**（plugin-webui-server）：配置下拉某个提供者取值失败时记 warn，点名提供者与原因。
- **破坏性**：
  - api-storage：`toStorageUri` 遇本机路径抛配置错误；此前 `/data/x` 会被归一成 `data:/x`，现在不再接受。
  - plugin-image-sender：`storage_uri` 写成本机路径时拒发（此前 `/data/...` 能发）。
  - plugin-commands：`app` 改为必需依赖（声明与清单），运行时无变化。
- **发布档位**：次版本：api-storage（新增依赖 schema-config）、plugin-scheduler、plugin-image-sender；patch：其余。plugin-code-sandbox-os 新增依赖 api-doctor 并可选使用 doctor。

#### 检查与收尾：存档元数据只经登记的键（@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/create-aalis、@aalis/schema-message、@aalis/plugin-package-manager、@aalis/plugin-scheduler、@aalis/plugin-image-sender、@aalis/plugin-cli、@aalis/plugin-memory-summary、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-message-archive、@aalis/plugin-agent、@aalis/plugin-adapter-onebot、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-paper）

对收尾第一批、改用 node:sqlite、上手与故障说明与报错普查第二批的改动做的检查与收尾。

- **存档元数据只经登记的键**（schema-message 与读写存档的各插件）：`WellKnownMetadataKeys` 新增 `GroupId`、`GroupName`、`SessionType`、`MessageId`（键名不变，存量数据不用迁移）；第一方插件读写这些键一律引用常量，守卫扩到全部第一方插件与按路径拼的查询、索引。memory-inmemory、memory-sqlite、memory-mongodb 把 schema-message 从开发依赖改为运行时依赖。
- **需要处理与会话服务未启用**（plugin-webui-client）：依赖者那一行只写根报错的第一行，全文只在根插件自己那一行与它的详情里；桌面上「会话服务未启用」只写在主区，房间表同样写明，按钮与说明与「需要处理」一致（待配置的去配置，失败的写原因）。服务端比客户端新时，认不出的根写「原因见日志」，缺字段的根与没有 `provides` 的旧版市场回应不再让整页白屏。
- **市场与插件区**（plugin-package-manager、plugin-webui-client）：装卸与更新失败时「查看日志」链到提供包管理服务的插件，市场更新条失败时也有这个链接。
- **其余修正**：
  - plugin-scheduler：scheduler 服务的 `addJob`、`setJob` 遇无效 cron 当场抛出原因，别的插件经服务建的任务同样拒收。
  - plugin-image-sender：`storage_uri`、`history_ref` 写成 `~/…` 时按本机路径拒发，给出工具口径的报错。
  - create-aalis：Node 版本不够时，报错末行给出文档站「升级 Node」的链接。
  - plugin-webui-server：登录页写明 fixedToken 存在 secrets.yaml 里。
  - plugin-webui-client：标签页按 Delete 关闭，Mac 上也认 Backspace（提示写 ⌫），关闭后焦点交给新选中的标签；「更早的消息」加载失败时用统一的出错块，可重试、查看日志；运行状况的平台连接随会话连接接上与断开再取，直接打开这一页时不再误写「没有连接」。
  - plugin-cli：没有终端界面时（后台运行）不再报一条离线的连接。
  - plugin-memory-summary：没有可压的对话时压缩什么都不做、不报进度；开始压之前就失败的（正在压缩、记忆不在、读不出历史）只拒绝、不报进度。
  - plugin-paper：说明与包描述改为「白纸是与本机隔离的地方，把任务交给远端代理是在上面干活的一种方式」。
- **破坏性**：
  - plugin-image-sender：`~/` 开头的 `storage_uri`、`history_ref` 被拒发。
  - plugin-scheduler：经服务新建或修改任务时，无效 cron 由收下改为抛错。
- **发布档位**：次版本：schema-message（新键）；plugin-paper 随首发；其余为 patch。下面这些包对 schema-message 的下限抬到本批的新版本（现写 `>=0.9.0` 或 `>=0.9.1`）：plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb、plugin-memory-history、plugin-memory-vector、plugin-message-archive、plugin-agent、plugin-adapter-onebot、plugin-user-profile、plugin-user-relation（plugin-trigger-laya 是 private 包，同步改下限、不发布）。

#### 删除第三方行为指令（@aalis/plugin-user-profile、@aalis/plugin-commands）

user-profile 只管对他人的历史记忆，不再从管理员的发言里提取行为规则、注入每一次模型调用。

- **删除**：配置项 `enableInstructions`、`instructionMinAuthority`、`instructionExtractEveryNMessages`、`instructionHistoryForExtraction`、`maxInstructions`、`maxInstructionCharsPerItem`；按入站消息计数的自动提取；注入每次模型调用的「第三方行为准则」块；`/instruct`、`/instruct.add`、`/instruct.remove`、`/instruct.clear`。插件不再使用 authority 与 persona 服务。
- plugin-commands：`/clear` 的回执与类型说明里 `user-profile` 改名为「用户档案」。
- **升级须知**：旧配置里的这六个键启动时按 schema 裁掉并告警，删掉即可。已存的 memory 元数据命名空间 `aalis:instructions` 不再读取，`/clear` 也不再清它；需要留底的先导出，再手动删除。
- **发布档位**：plugin-user-profile 次版本；plugin-commands patch。

#### 全量压缩与按比例触发（@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-session-server、@aalis/api-session-protocol）

压缩把切分点之前的全部活跃历史压成一份摘要，不再保留最近若干条原文；自动压缩改按用量占上下文窗口的比例，在回合结束时判。

- **全量压缩**（plugin-memory-summary）：
  - 切分点之前的全部活跃历史连同已有摘要压成一份新摘要，再归档这一段；快照之后到达的消息与没写全的工具调用组原样留在活跃历史里，接在摘要后面。落笔前核对历史前缀，压缩期间被回滚或改动就作废。
  - 没压成时以原因拒绝，不再退化为只裁切历史。后台压缩没压成时按轮数退避重试（隔 2、4、8、16、32 轮，之后每 32 轮一次），压成或清空后重置。手动压缩对短对话也完整压一次，没有可压的对话时什么都不做。
  - 摘要的输出上限为会话最近一次模型调用的窗口乘 `summaryTokenRatio`（还没有用量时按摘要模型的窗口），下限 512，不超过摘要模型的输出上限与它窗口的四分之一。待摘要部分装不进摘要模型的窗口时分块增量，每次请求连同提示词、已有摘要与输出上限都装得下。宿主通知、代发的指令与平台通知也进摘要输入。注入的摘要不再按预算截断。
  - `summaryModelMode` 为 `custom` 而指向的模型不在时，报错写明 provider/model。
- **自动压缩**（plugin-memory-summary、api-memory）：新增会话设置项「自动压缩线」`compressAt`（占窗口比例，0 到 1，默认 0.8，0 表示不按用量压缩），各种会话都适用，按会话设置的层设；为此新增可选依赖 session-manager。回合结束时只按这一轮最后一次模型调用的用量判：`token:request` 的快照不触发，中止、出错的回合与压缩或清空之前开始的回合不判。实际的线取「自动压缩线 × 窗口」与裁剪预算中较小的那个；能压掉的部分（历史与工具结果）不到线的一半时不压。判定是 api-memory 的纯函数 `compressionDue(usage, lines)`（类型 `CompressionUsage`、`CompressionLines`），失败退避由调用方负责。
- **会话服务**（plugin-session-server）：用量条目与会话头部的压缩刻度取实际压缩的那条线（自动压缩线与裁剪预算占窗口比例中较小的那个）。
- **破坏性**：
  - api-memory：`MemoryService` 删除可选方法 `trimHistory`，新增必填方法 `archiveOldest(sessionId, count)`：把最早的 count 条活跃消息标为归档（顺序与 `getHistory` 相同），返回归档条数，count 为 0 时什么都不归档；`getHistory` 的 `limit` 为 `Infinity` 时返回全部活跃消息。第三方记忆后端要实现这两点，没有 `archiveOldest` 时压缩一律失败。
  - plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb：删除 `trimHistory`（sqlite 与 mongodb 导出的服务类同样），改为实现 `archiveOldest`，同一毫秒的消息按写入先后归档；sqlite 与 mongodb 的 `getHistory` 支持读全部活跃消息。
  - plugin-memory-summary：删除配置键 `threshold`、`keepRecent`、`autoCompressThreshold`。
- **升级须知**：
  - 这三个键在新版启动时按 schema 裁掉并告警，要搬的值在升级前记下。
  - 原来靠 `threshold` 按条数触发压缩的，把旧值写进会话设置的条数线 `historyLimit`（见下文「真实用量、裁剪标记与条数线」）。`keepRecent` 没有对应：压完之后，模型手里只有摘要与切分点之后的几条消息。
  - `autoCompressThreshold` 不换算：它全局一个值、按单次调用判，新的自动压缩线按会话分层、在回合结束时判。默认 0.8；要更早压缩或不按用量压缩的，在 `sessionConfig` 的相应层写 `compressAt`（不按用量写 0）。
  - `summaryTokenRatio` 保留，分母改为会话所用模型的窗口：会话模型与摘要模型的窗口差得多的，按新口径核一下这个比例。
  - 现有摘要与历史数据不用迁移。
- **发布档位**：次版本：api-memory、plugin-memory-summary、plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb；plugin-session-server 随首发；api-session-protocol 只改注释。对 `@aalis/api-memory` 的下限抬到本批的新版本（这几个现写 `>=0.7.1`）：plugin-memory-summary（运行时导入 `compressionDue`）、plugin-session-server、plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb。

#### 会话来源字段（@aalis/api-session-manager、@aalis/api-platform、@aalis/api-gateway、@aalis/schema-message、@aalis/api-commands、@aalis/api-approval、@aalis/plugin-session-manager、@aalis/plugin-session-server、@aalis/plugin-cli、@aalis/plugin-adapter-onebot、@aalis/plugin-webui-server、@aalis/plugin-authority、@aalis/plugin-flow-control、@aalis/plugin-persona、@aalis/plugin-memory-history、@aalis/plugin-memory-vector、@aalis/plugin-tool-session、@aalis/plugin-maimai、@aalis/plugin-agent、@aalis/plugin-subtask、@aalis/plugin-trigger-laya）

会话的出生平台、聊天窗口与创建来源在建档时记成会话字段，权限判定、选档、召回范围与会话列表一律读这些字段，不再从会话 id 推；平台的类型（一对一还是多方）由适配器声明。

- **来源字段**（api-session-manager、plugin-session-manager、plugin-session-server、plugin-cli）：
  - IM 房间的首条真人入站建档时记下出生平台 `originPlatform` 与聊天窗口 `originChat`（平台类型名、多方标记、机器人账号、目标），之后不变。会话表里还没有来源字段的根会话（升级前的房间、按 id 兜底建档的根会话），由之后第一条真人入站补记来源字段与名字，只认这个会话 id 归消息平台的适配器管的入站；会话 id 被不止一个平台的适配器认领（配错的 id）时不收录、不补记，每个 id 告警一次；从 WebUI、终端往房间插话不补记。
  - WebUI 新建的根会话记创建来源 `createdFrom`（会话服务取这条连接所在审批面的登记名 `webui`），子会话不带。终端在发出第一条消息前给配置的会话建档、记 `createdFrom: 'cli'`；配置的会话 id 由别的平台适配器认领时不建档、不写来源，告警一次。终端一次粘贴的多行按输入顺序发出。
  - 自动标题只给带创建来源的根会话生成。会话摘要里的机器人账号、房间组的账号数与「平台:目标」搜索改读来源字段。
- **房间类别**（api-session-manager 新增纯函数 `roomClass`）：受众只有 owner 的为 `owner-only`（带创建来源的根会话、对端是 owner 的一对一窗口），受众里有别人的为 `room`（多方窗口、对端不是 owner 的一对一窗口），其余为 `internal`（不在会话表里的、没有来源字段也没有创建来源的、编排与定时任务的会话），子会话取根会话的。安全判断只认多方标记，不认类型名。
- **权限**（plugin-authority、api-approval）：发起类别里的「房间」按房间类别判；受众判不出的会话（`internal`，以及没装会话管理时的全部会话）失败关闭，owner 在其中发起的回合与续做归 `other`，不能产生审批。新增可选依赖 session-manager。
- **平台类型**（api-platform、schema-message、plugin-adapter-onebot、plugin-cli、plugin-webui-server）：
  - 适配器以 `sessionTypes` 声明类型名与多方标记；不声明的平台（webui、cli）整个算一个一对一类型 `private`。消息带的类型名不在声明里时按多方记下并告警；声明了多方类型、消息却没带类型名时按第一个多方类型处理，会话管理每个平台告警一次。api-platform 新增 `claimantsOf`，按登记顺序列出认领某个会话 id 的全部适配器。
  - OneBot 声明 `group`、`channel`（多方）与 `private`（一对一），入站带 `selfId`。`sessionType` 原样带出实现端的消息类型，声明以外的（如部分 v11 实现的 `guild`）按多方记下并告警，此前这类消息不带类型。频道消息带上 `groupId`，写作 `<guild>:<channel>`，与会话 id 的目标段一致；开了 `groupOnly` 的 plugin-user-relation 因此也把频道算作群聊。
  - WebUI 的作用域候选按各平台的类型列出，webui、cli 多出 `<平台>:private`。
  - 选层、场所与会话列表都读会话记下的字段，不看会话 id 的写法；WebUI 会话的 id 带冒号也由 webui 认领出站。没实现 `canHandle` 的适配器仍按 `<平台名>:` 前缀路由。
- **读来源字段的插件**：
  - plugin-flow-control：手里没有会话类型时按会话记下的聊天窗口判作用域；平台为 internal 的定时任务与 WebUI 驱动的回复进已收录的群时，按群的出生平台进作用域，受限速并计入回复额度。
  - plugin-persona：会话环境里的会话类型与群号取会话记下的聊天窗口，不再拆会话 id；不再依赖 api-gateway。
  - plugin-memory-history、plugin-memory-vector、plugin-tool-session：同平台范围按根会话记下的出生平台判；没装会话管理时，tool-session 的 `platform` 范围读不到别的会话。
  - plugin-maimai：没绑定时按调用者 QQ 号查，判据由会话 id 含 `:private:` 改为会话记下的一对一窗口；新增可选依赖 session-manager。
  - plugin-agent：`token:request` 缺平台时取根会话的出生平台。plugin-agent 与 plugin-subtask 不再写 `createdBy`。
  - plugin-trigger-laya（private 包）：机器人账号取消息上的 `selfId`，没有时取房间记下的，从 WebUI 往群里插话照常问侧车；不再只认 OneBot 的群与私聊；兜底原因改为「没有机器人账号」。
- **破坏性**：
  - api-session-manager：删除 `SessionInfo.createdBy`，`ensureSession` 的 `patch` 也不再收它；新增 `createdFrom`、`originChat`、`work`、`currentDir` 与类型 `OriginChat`、`WorkBinding`、`SessionCreation`、`RoomClass`；`originPlatform` 是建档时记下的存储字段，不收调用方传值，不按会话 id 推。`createSession(opts?, creation?)` 与 `ensureSession(id, patch?, creation?)` 的末参数 `SessionCreation` 是建档专用的参数（`ensureSession` 只收其中的创建来源），只给根会话，带 `parentId` 时抛错。新增纯函数 `rootSessionOf`（父会话链断了或成环时为 `undefined`）与 `roomClass`，以及当前目录与项目会话绑定的方法 `setCurrentDir`、`setExtraRoots`、`addWorktree`。
  - api-platform：`PlatformAdapter.sessionTypes` 由 `string[]` 改为 `SessionTypeDecl[]`（`{ name, multiParty }`，`multiParty` 不是 `false` 的按多方）；新增 `sessionTypesOf`、`resolveSessionType` 与类型 `ResolvedSessionType`；`resolvePlatformBySession`、`getPlatformAdapterEntries` 的 source 只需 `all`。第三方适配器要改声明，并在消息上带类型名与 `selfId`。聊天窗口建档后不再改：按字符串声明类型的旧适配器配新版 session-manager 时，它的私聊也按多方记下，记错的要改会话记录里的 `originChat`。有多方会话的平台不声明类型时，它的群按一对一处理，任何群员都会被当成那个唯一的对端。
  - schema-message：`IncomingMessage.sessionType` 由 `'group' | 'private' | 'channel'` 改为任意类型名字符串，新增 `selfId`；按三个字面量穷举的代码要补默认分支。api-commands 的 `CommandArgv.session.sessionType` 与 `ExecutionInput.sessionType` 同样改为字符串。
  - api-gateway：删除 `inferSessionScope`；新增 `chatScopeOf`（入站消息所在的聊天窗口）与类型 `ChatScope`，依赖加 `@aalis/api-platform`。消息上没有会话类型时，改取会话管理记下的 `originChat`。
  - plugin-authority：没装 plugin-session-manager 的部署，owner 的回合一律不能产生审批，要审批的工具直接拒绝；没有来源字段的旧会话同样（见升级须知）。
  - plugin-adapter-onebot：频道消息新带的 `groupId` 是 `<guild>:<channel>`；声明以外的消息类型不再丢掉。
- **升级须知**（会话表在记忆后端的元数据命名空间 `sessions`，键为会话 id）：
  - IM 房间（根会话 id 形如 `<平台>:<机器人账号>:<类型>:<目标>`）不用处理：那个群或私聊的下一条真人消息会补记来源字段与名字。补记之前它们按内部会话处理，列在「我的会话」。
  - WebUI 与终端的旧会话要补 `createdFrom` 才算 owner 自己的会话：终端配置的会话 id（plugin-cli 的 `sessionId`，默认 `cli-default`）写 `createdFrom: 'cli'`，记录已在表里且已有出生平台、绑定或创建来源时终端不会补写（按 id 兜底建档留下的空记录，终端说话时会补写）；在 WebUI 里建的写 `createdFrom: 'webui'`。不补的按内部会话处理：owner 在里面发起的回合不能产生审批、不生成自动标题，入站照常经过触发判定与流控（见下文「工作会话的结构性放行」）。升级之后新建的会话自动带上。
  - `createdBy` 不再读取，可以删掉。
  - 自己实现平台适配器的，先按上面改好 `sessionTypes` 与 `selfId`，再升级 plugin-session-manager。
- **发布档位**：次版本：api-session-manager、api-platform、api-gateway、schema-message、api-commands、plugin-session-manager、plugin-authority、plugin-adapter-onebot；plugin-session-server 随首发；api-approval 只改注释；plugin-trigger-laya 不发布；其余为 patch。要抬的依赖下限（抬到本批的新版本）：
  - `@aalis/api-session-manager`（来源字段、`rootSessionOf`、`roomClass`、建档参数）：plugin-authority、plugin-cli、plugin-flow-control、plugin-maimai（本节新增的依赖，现写 `>=0.10.0`），以及 plugin-session-manager、plugin-session-server、plugin-agent、plugin-persona、plugin-memory-history、plugin-memory-vector、plugin-tool-session、plugin-webui-server。其中运行时导入 `rootSessionOf` 或 `roomClass` 的，装到旧版时加载失败。plugin-trigger-laya 同步改。
  - `@aalis/api-platform`（`SessionTypeDecl`、`sessionTypesOf`、`resolveSessionType`）：api-gateway（新增的依赖，运行时导入 `resolveSessionType`，现写 `>=0.9.0`）、plugin-session-manager 与 plugin-webui-server（运行时导入 `sessionTypesOf`）、plugin-adapter-onebot、plugin-cli。
  - `@aalis/api-gateway`（`chatScopeOf`）：plugin-session-manager（运行时导入，现写 `>=0.7.0`）。
  - `@aalis/schema-message`（`selfId`）：plugin-adapter-onebot；plugin-trigger-laya 同步改。

#### 真实用量、裁剪标记与条数线（@aalis/api-agent、@aalis/plugin-agent、@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/plugin-memory-history）

用量取模型服务返回的输入 token，每次模型调用之后都报；自动压缩按硬裁剪之前的历史算能压掉的部分，并加上按条数的一维；对话代理每轮读多少条历史改由会话设置定。

- **用量**（api-agent、plugin-agent）：`token:usage` 在每次模型调用之后发一次（首次调用、工具循环里的每次、格式重试），调用抛错的那次不发；`used` 取模型服务返回的输入 token，只采用正的有限数，0、NaN 与没有返回时按估算，界面不再出现 0% 或 NaN%。plugin-agent 等 `token:usage` 的监听者处理完才继续这一轮。
- **硬裁剪**（plugin-agent）：真实回合里删了消息时记一行「上下文硬裁剪: session=<id>, N → M 条消息」，快照不记；原来的「上下文压缩/截断 … 约 X tokens」不再输出。`token:request` 的快照按会话的条数线读历史，并过同样的硬裁剪。`trimThresholdRatio` 的说明改为指向会话设置里的两条线。
- **条数线**（plugin-agent 登记会话设置项「历史条数上限」`historyLimit`）：一轮最多从记忆读进这么多条会话历史；装了摘要插件时，会话的消息到这个条数就压缩。默认 0：读全部活跃历史、不按条数压缩。各种会话都适用，子会话按自己的继承链实时解析。
- **压缩判定**（api-memory、plugin-memory-summary）：`compressionDue` 加条数一维（会话历史条数到线即压缩）与 `trimmed`（用量没到线、但这一轮被硬裁剪过也算到线）。能压掉的部分按硬裁剪之前的历史算，人设与注入块很大的小窗口模型不再只裁不压；首次调用被裁剪、之后又调了工具的回合，结束时同样压缩；结局为 `replied` 时，会话条数计入这一轮落库的最终回复，一问一答到线的那一轮结束就压缩。条数触发与用量触发共用按轮数的退避。「自动压缩线」的说明补「0 表示不按用量压缩（条数线照样起作用）」。
- plugin-memory-history：`excludeCurrentSession` 的说明改为指向会话设置 `historyLimit`，行为不变。
- **破坏性**：
  - api-agent：`TokenUsageEvent` 新增必填字段 `trimmed`（本回合到这次调用为止进入过硬裁剪）、`untrimmedHistory`（按没经过硬裁剪的消息列表估算的历史与工具结果 token）、`historyMessages`（这次的消息列表里来自会话历史的条数）。自己发 `token:usage` 的第三方要补上；按用量触发动作的消费方以有没有 `turnId` 区分真实回合与快照。`SessionConfig` 新增 `historyLimit`；`agent:turn:after` 写明结局为 `replied` 时最终回复已写进会话历史。
  - plugin-agent：删除插件配置键 `historyLimit`（原默认 50）。
- **升级须知**：
  - plugin-agent 的 `historyLimit` 在新版启动时按 schema 裁掉并告警。要保留每轮读进条数的上限，把旧值写进 `sessionConfig` 某一层的 `historyLimit`；不装摘要插件的部署要写在 `sessionConfig.defaults` 上，否则每轮读进全部活跃历史，只靠硬裁剪兜底。
  - 这一项同时是按条数压缩的线，上一节 memory-summary 的 `threshold` 也搬到这里：两个旧值都写过的，按想要的压缩时机取一个。
- **发布档位**：次版本：api-agent、plugin-agent（api-memory、plugin-memory-summary 见「全量压缩与按比例触发」）；plugin-memory-history 本节只改说明。plugin-agent 对 `@aalis/api-agent` 的下限抬到本批的新版本。

#### 工作会话的结构性放行（@aalis/plugin-gateway）

受众只有 owner 的会话（房间类别 `owner-only`）没有「要不要开口」的问题，也没有刷屏要限，入站不再经过触发判定与流控。

- plugin-gateway：WebUI 与终端建的会话（不论在哪个工作区）、owner 的 IM 私聊以及它们的子会话跳过 `inbound:trigger` 与 `inbound:flow` 两个相位，指令相位之后直接派发：触发判定、禁言关键词与自禁言、禁言期的吞噬、冷却与限速对它们都不起作用，与 trigger-policy、flow-control 的作用域配置无关。群、别人的私聊与内部会话不变。新增可选依赖 session-manager 与 authority：会话管理不在时全部照常走，authority 不在时 owner 的 IM 私聊照常走全部相位。
- trigger-policy、flow-control 的 `scopes` 里写 `webui`、`cli` 的，管的只剩从 WebUI 或终端发进群、别人私聊与内部会话的消息。
- 已知局限：会话在 trigger-policy 建过状态之后才变成 owner-only 的，已有的闲置话题定时器保留到插件停用或重启。
- **破坏性**：挂在 `inbound:trigger`、`inbound:flow` 上的第三方中间件收不到 owner-only 会话的消息，这两个相位也不为它们发 `gateway:phase:done`；要覆盖全部入站的，挂在 `inbound:command`。
- **发布档位**：plugin-gateway 次版本。对 `@aalis/api-session-manager` 的下限抬到本批的新版本（运行时导入 `roomClass`）；新增的 `@aalis/api-authority` 依赖写 `>=0.10.0`，要用的 `isOwner` 已发布版本里就有。

#### 结构化摘要（@aalis/plugin-memory-summary）

摘要改为按会话选的固定小节，不能再自定义提示词。

- 场所是聊天窗口的根会话（多方窗口、对端不是 owner 的一对一窗口）用「最近在聊什么」「谁有问题没回应」「关键原话要点」；其余会话（owner 自己的、内部的与全部子会话）用「目标」「做过的决定」「改过的文件」「未完成的事」。没有内容的小节写「无」；有旧摘要时按同名小节合并，旧摘要没有这些小节或换过模板时按意思归入对应小节。用工作模板时，待摘要部分里最后一次 `manage_todo_list` 的参数作为最后一行，「未完成的事」以它为准。
- 新增可选依赖 authority，判一对一窗口的对端是不是 owner，不装时按不是；没有会话管理时一律用工作模板。
- **破坏性**：删除配置键 `summaryPrompt`。
- **升级须知**：`summaryPrompt` 在新版启动时按 schema 裁掉并告警。现有的无结构摘要不用迁移，下一次压缩时按模板合并重写。
- **发布档位**：plugin-memory-summary 次版本（与「全量压缩与按比例触发」同一版）。对 `@aalis/api-session-manager` 的下限抬到本批的新版本（运行时导入 `roomClass`）；新增的 `@aalis/api-authority` 依赖写 `>=0.10.0` 即可。

#### 触及解析与受保护清单（新包 @aalis/api-reach、@aalis/plugin-reach；@aalis/api-authority、@aalis/plugin-authority、@aalis/create-aalis）

新增触及：一次工具调用能读写本机的哪些路径、命令在沙箱里还是宿主上执行、能不能联网，由触及服务按调用签发的凭据回答。本批只交付契约与服务，工具与存储不经它判定，装上它不改变现有工具的行为。说明见 `docs/plugins/plugin-reach.md` 与 `docs/api/api-reach.md`。

- **新包 `@aalis/api-reach` 0.1.0**：
  - 权限四档 `ACCESS_TIERS`（只读、修改确认、工作区、全权）与越界策略 `BoundaryPolicy`（`ask`、`deny`），经 declaration merging 加会话设置键 `accessTier`、`accessOnBoundary`。这两项没有插件登记，设不了，一律按默认的工作区档、越界时问。
  - 纯函数 `resolveReach`：按主体与房间类别定上限，只有 owner 在 owner-only 的会话里有本地效果，再按档位收窄；子任务与父会话实时的触及取较小值。`judgeReach` 判一个目标放行、问或拒，会话受污染时（读进过别人写的内容）全权以外的档位把送出会话的动作改成问。
  - 三张受保护清单 `protectedLists`：宿主控制面，任何档位拒写、不可申请（实例家目录里白纸、临时区与技能目录以外的部分，主配置与 secrets.yaml，守护进程加载代码的目录，npm 形态下另有守护进程的入口文件与安装集的 `package.json`）；持久化与自动执行落点（git 目录里的配置、钩子、`commondir`、整棵 `modules` 与 worktree 管理目录，不叫 `.git` 的 git 目录按真实路径锚定、里面的 `HEAD` 照常可写；shell 与登录配置、`~/.ssh`、git 的用户配置与开机自启的目录；项目里会被工具自动执行的配置与项目指令文件，编辑器与其他代理的项目配置目录本身；`~/.config`、Linux 的 `~/.config/systemd`、macOS 的 `~/Library` 目录本身；白纸里项目自己的 `.aalis/`）；拒读清单（实例家目录里 `stage/`、`self/`、日志与主配置以外的部分与 secrets.yaml，同一用户下其他实例的家目录，凭据目录与文件，`.env` 一类文件，浏览器的配置与数据）。`matchesRule` 判路径落不落在一条规则里，`withRealRoots` 给链接到别处的根按真实路径补一份。
  - 沙箱策略 `sandboxPolicyOf`：提权分范围外写（`writePaths`，并进可写的根，其下的落点照样拒写）与按落点批准（`landingPaths`，只放回那一个确切路径）。
  - 凭据类型 `ReachCredential` 与不可枚举的品牌 `REACH_CREDENTIAL`、`isReachCredential`；服务描述符 `reach` 与 `ReachService`（`forCall`、`markTainted`、`provenanceOf`）。
- **新包 `@aalis/plugin-reach` 0.1.0**：提供 `reach` 服务。按一次工具调用签发凭据：发起类别取权限服务的 `originOf`，房间类别、档位、场所与绑定取会话管理里的记录；降档与受污染对已签发的凭据立即生效，全权档的凭据不带来源。另管：
  - 本会话临时区：实例家目录的 `tmp/sessions/<会话 id 的十六进制>/`，0700，随会话删；启动时与每天清扫一次 7 天没有改动、会话也不在运行的。删除与清扫在后台跑，单个删不掉记 warn。
  - 子进程环境：取 owner 的 login shell 的环境，取不到时用守护进程的环境、1 分钟后再取；沙箱内去掉凭据类变量、密码管理器的会话令牌、名字含 WEBHOOK 的变量、带密码的网址、npmrc 的凭据行与证书私钥、git 的命令行配置。
  - 会话的污点与白纸的来源记录，存在插件数据 `reach/provenance.json`。
  - 清单按真实路径生效：链接到别处的 shell 配置、git 配置、`~/.ssh`、主配置与 secrets.yaml 同样受保护。场所的白纸与主目录按会话的场所取（见下文「设置层表与场所」）。
- **create-aalis**：standard 与 full 档带上 `@aalis/plugin-reach`。
- **破坏性**：api-authority 的 `AuthorityService` 新增必填方法 `originOf(turn)`（这一轮由谁发起，取值见 api-approval 的 `OriginKind`）与类型 `OriginTurn`，自己实现权限服务的要补上；api-authority 新增对 `@aalis/api-approval` 的依赖（只用类型）。plugin-authority 实现它，执行守卫改用它，行为不变。
- **发布档位**：api-reach、plugin-reach 首发 0.1.0；api-authority 次版本；plugin-authority、create-aalis 为 patch。两个新包对 `@aalis/api-authority`（`originOf`、`OriginTurn`）与 `@aalis/api-session-manager`（`roomClass`、`rootSessionOf`、`placePaperId` 与相关类型）的下限现写 `>=0.10.0`，发布时抬到本批的新版本；plugin-authority 对 `@aalis/api-authority` 的下限同样抬。新包对 api-host-paths（本批新包）、api-process、api-storage、schema-message 的下限，用到的接口在已发布版本里都有。

#### 设置层表与场所（@aalis/api-session-manager、@aalis/plugin-session-manager、@aalis/api-gateway、@aalis/api-session-protocol、@aalis/plugin-session-server、@aalis/plugin-webui-client、@aalis/plugin-paper、@aalis/plugin-agent、@aalis/plugin-persona、@aalis/plugin-cli、@aalis/plugin-skills、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-trigger-laya、@aalis/plugin-doctor、@aalis/plugin-reach）

会话设置的层由一张层表定义：全局默认 → 平台档 → 平台类型档 → 场所 → 父会话 → 本会话。每个会话恰好属于一个场所，按房间的设置设在场所上，换会话不丢；平台档下的群与私聊条目换成按平台类型的一档。默认模型只在 llm 服务偏好一处，与会话设置项重复的插件配置删除，每个值只在一处设。说明见 `docs/plugins/plugin-session-manager.md` 的「层表」。

- **层表与场所**（api-session-manager、plugin-session-manager、api-gateway）：
  - 场所：IM 的群与别人的私聊是窗口，键为 `平台:类型:目标`（api-gateway 的 `windowKey`，反解用 `parseWindowKey`；不含机器人账号，同一个群几个账号的会话是同一个窗口；平台名、类型名里的 `%` 与 `:` 转义）；本机的会话与 owner 的 IM 私聊在工作区，键为 `workspace:<id>`，默认工作区为 `workspace:default`。子会话取根会话的场所。有出生平台的根会话一律按窗口，聊天窗口缺失或目标为空的坏数据也按窗口（日志点名），不落进默认工作区；认 owner 的 IM 私聊用 `optional(authority)`，不装时按窗口算。
  - 场所记录存在记忆后端的元数据命名空间 `places`，随会话表加载与落盘：默认工作区激活时就在；窗口的记录在房间建档时、或那个窗口下一条真人消息到达时建，显示名随入站更新，群改名后同一窗口各账号的会话都刷新。项目工作区由 `addWorkspace` 登记（同一个真实路径只登记一个，编号随机），`removeWorkspace` 只删记录与场所设置、不动文件；会话协议与界面不提供登记工作区的入口。
  - 设置项登记可写 `narrowest: 'place'`：只能设到场所为止，会话自己的覆盖不收它；会话上存着的旧值（本会话的覆盖、父会话给子会话的默认值）不参与解析，每个会话每项告警一次。
  - 宿主配置的 `sessionConfig` 只认 `defaults`、`platforms`、`types` 三段；不认识的段与名字不合写法的平台名、类型名（空串、`*`、带 `:`）告警一次后忽略，从界面改任一层时从配置文件删掉。选层读会话记下的字段，不从会话 id 推平台。
  - 默认模型只有一处：字段类型为 `llm-ref` 的设置项（「模型」）在全局默认层读写的就是 llm 服务的偏好（运行态与配置文件的 `servicePreferences.llm`），写在 `sessionConfig.defaults` 里的告警后忽略。全局默认之上各层都没设时，会话的生效配置里没有模型，交给 llm 服务按偏好、提供者优先级与登记先后解析。只写了提供者的偏好不再拆成模型引用。偏好改了、llm 提供者上下线时同样发 `session:config:changed`。
- **会话协议与界面**（api-session-protocol、plugin-session-server、plugin-webui-client）：
  - 会话摘要带 `chat`（类型名与多方标记）与 `place`（键、类别、显示名）；设置层为 `defaults`、`platform`、`type`、`place`，设置行的来源为层名，`session/config/layers` 另回层表 `order`（各层的名字与称呼，按先后）；设置行加 `resolved`（服务此刻实际用的模型）。只能设到场所为止的项不进会话的行；没有记录的场所键回参数错误。
  - 「会话默认」可选平台类型档；全局默认层的「模型」就是默认模型，没设时写「默认（…）」，偏好指向的模型不在时标出。会话设置面板每项写来源，可以改到这个会话、这个场所或所有会话，被更窄的层压住时写明改了不生效。房间页每行有「场所设置」。会话头部写场所与平台。系统页的服务偏好不再单列模型服务，改为指向「会话默认」。
- **plugin-paper**：白纸与远端代理的六项设置只能设到场所为止，按窗口设，换会话不丢。不写名字的房间白纸一个窗口一张，id 为 `p:` 加场所键的 UTF-8 十六进制（api-session-manager 的 `placePaperId`），白纸目录名随之改变。诊断项与「共用的房间」按平台档、平台类型档与场所判。
- **plugin-agent**：默认模型只在 llm 服务偏好，激活与重载不再改写它。偏好指向的模型不在、服务落到别的模型上时照常用它，每个（偏好，实际）组合告警一次。「最大工具迭代」没设时为 30。「模型」设置项的说明改为没设置时用全局默认层的，那里也没设时用第一个可用的对话模型。`/session` 的来源按层表写，模型那一行之后另写这一轮实际会用的模型。
- **人设与技能**（plugin-persona、plugin-cli、plugin-skills）：主卡固定为人设目录里的 `default`，换卡只经会话设置「人设」。终端的欢迎行、头部、回复署名与状态页按终端会话生效的人设取名字。角色卡的技能白名单按调用所在会话的人设取（`list_skills`、`load_skill`、技能发现与触发词），`load_skill` 拒绝白名单之外的技能；plugin-skills 新增可选依赖 session-manager。
- **服务优先级**（plugin-asr-openai、plugin-asr-whisper-cpp、plugin-trigger-laya）：登记优先级改为常量（asr-openai 50、whisper.cpp 80、Laya -10）。转写后端由 plugin-media 的 `audio.prefer` 选，服务偏好 `servicePreferences.asr` 只在优先级相同时决胜；要用 Laya，改 `trigger` 的服务偏好。
- **plugin-doctor**：新增内置检查「服务偏好未生效」（`services.preferences`）：配置文件里的服务偏好指向的提供者不在时报 warn，写明实际在用哪个与改法（llm 指向「会话默认」的「模型」）；新增可选依赖 host-config。
- **破坏性**：
  - api-session-manager：新增层表 `SESSION_LAYERS` 与类型 `SessionLayerName`；层的标识 `SessionConfigLayer` 为 `defaults`、`platform`、`type`（平台名加类型名）、`place`（场所键）四种；`InheritanceSource` 的取值为 `defaults`、`platform`、`type`、`place`、`parent`，`SessionInheritance` 带选档的 `type`（场所经 `placeOf` 取）。新增 `SessionPlace`、`PlaceInfo`、`WorkspaceInfo`、`placePaperId`，服务方法 `placeOf`、`getPlace`、`addWorkspace`、`listWorkspaces`、`removeWorkspace`、`resolvedDefaults`，`SessionInfo.workspace` 与 `SessionCreation.workspace`（须是已有的工作区；在项目工作区里建会话必带绑定 `work`，默认工作区不收），`SessionSetting.narrowest`；`getOwnConfig` 不交出只能设到场所为止的项，`childConfig` 也不复制它们。自研 session-manager 要实现层表上的各层、场所与工作区。
  - plugin-agent：删除插件配置 `defaultLLM`、`maxToolIterations`。
  - plugin-persona：删除插件配置 `persona`。
  - plugin-asr-openai、plugin-asr-whisper-cpp：删除配置 `priority`；plugin-trigger-laya 同样删除。
  - plugin-skills：技能白名单由总按主卡改为按会话的人设。
- **升级须知**：
  - plugin-agent 的 `defaultLLM`、`maxToolIterations`，plugin-persona 的 `persona`，plugin-asr-openai 与 plugin-asr-whisper-cpp 的 `priority` 在新版启动时按 schema 裁掉并告警，要搬的值在升级前记下。
  - 默认模型：session-manager 插件配置 `defaults` 里的 `llm` 与 plugin-agent 的 `defaultLLM` 并进 `servicePreferences.llm`，写作 `<提供者实例 id>/<模型>`；两处都写了的取 session-manager 的（原来决定回复的是它），都没写的保持现有偏好。不要写进 `sessionConfig.defaults.llm`，写在那里的告警后忽略。
  - plugin-persona 的 `persona` 不是 `default` 的，写进 `sessionConfig.defaults.persona`；plugin-agent 的 `maxToolIterations` 不是 30 的，写进 `sessionConfig.defaults.maxToolIterations`。
  - 改过 asr 的 `priority`、使按原优先级选出的后端与现在不同的，写 plugin-media 的 `audio.prefer`（处理器名为 `asr:<插件实例 id>`）。靠 plugin-trigger-laya 的 `priority` 让 Laya 生效的，改为在 `servicePreferences` 写 `trigger: "@aalis/plugin-trigger-laya"`。
  - 场所记录不用预建：默认工作区激活时就在，窗口的记录在那个窗口下一条真人消息到达时建，建了之后才能在这个场所上设值。
- **发布档位**：次版本：api-session-manager、plugin-session-manager、api-gateway、plugin-agent、plugin-persona、plugin-asr-openai、plugin-asr-whisper-cpp、plugin-skills；plugin-paper、plugin-session-server、api-session-protocol、plugin-reach 随首发；plugin-webui-client、plugin-cli、plugin-doctor 为 patch；plugin-trigger-laya 不发布。要抬的依赖下限（抬到本批的新版本）：`@aalis/api-session-manager`（`SESSION_LAYERS`、`placePaperId`、`placeOf` 等）由 plugin-session-manager、plugin-session-server、plugin-agent、plugin-paper、plugin-reach 抬，它们运行时导入 `SESSION_LAYERS` 或 `placePaperId`；`@aalis/api-gateway`（`windowKey`、`parseWindowKey`）由 plugin-session-manager 抬。plugin-skills 新增的 `@aalis/api-session-manager` 依赖、plugin-session-manager 新增的 `@aalis/api-authority` 依赖与 plugin-doctor 新增的 `@aalis/api-host-config` 依赖，用到的接口在已发布版本里都有，分别写 `>=0.10.0`、`>=0.10.0`、`>=0.1.0` 即可。

#### 凭据文件的权限与时间线里的图片（@aalis/api-storage、@aalis/plugin-storage-local、@aalis/plugin-webui-server、@aalis/plugin-message-archive）

WebUI 的登录凭据只给运行 Aalis 的系统用户读写；WebUI 上传与 OneBot 落盘的图片在时间线里显示成图片。

- **api-storage**：`StorageService.writeFile` 新增可选参数 `options`（类型 `StorageWriteOptions`）。`secret: true` 表示内容是凭据，只给运行 Aalis 的系统用户读写；做不到的提供者应拒写，不得写成别人读得到的文件。存储网关（`createStorageGateway`）把它传给提供者。
- **plugin-storage-local**：实现 `secret`，以 0600 写，覆写已有文件时一并收紧；临时文件建出时就带目标权限位，内容从不以更宽的权限落盘。
- **plugin-webui-server**：登录 token 文件与 `access.txt` 按凭据写（0600），读回的已有 token 文件一并收紧，收紧失败记 warn。此前按默认权限写，同一台机器上的其他系统用户可能读得到。
- **plugin-message-archive**：入站附件的地址按存储全部提供者的根认定（此前只认当前胜者的根），WebUI 上传的图片与 OneBot 落盘的图片在时间线里显示成图片。
- **升级须知**：升级后第一次启动即按凭据重写 `access.txt` 与持久化的 token 文件。自己实现存储提供者的，带 `secret` 时按凭据写或拒写。
- **发布档位**：patch（api-storage 只加可选参数）。plugin-storage-local、plugin-webui-server 对 `@aalis/api-storage` 的下限抬到本批的新版本：webui-server 经 api-storage 的存储网关传 `secret`，旧版网关会把这个选项丢掉。

#### 必须同批升级的包

- plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb、plugin-memory-history、plugin-memory-vector、plugin-message-archive、plugin-agent、plugin-adapter-onebot、plugin-user-profile、plugin-user-relation 与 schema-message 同批升级：它们在运行时引用 `WellKnownMetadataKeys` 新增的 `GroupId`、`GroupName`、`SessionType`、`MessageId`，配旧版 schema-message 时常量为 undefined，按它读的元数据静默读空。
- plugin-authority、plugin-tools、plugin-agent、plugin-commands、plugin-session-server 与 api-authority、api-approval、api-commands 同批升级：新版 authority 按 `ExecutionGuardContext.inbound` 判发起类别、经 approvals 请 owner 审批，配旧版 plugin-tools（不传 `inbound`）时一律按不能产生审批处理；旧版 session-confirm 不能与新版 authority 共存（确认通道已删）。
- plugin-gateway 与 api-gateway 同批升级：旧版 gateway 仍调度已删的 `inbound:confirm` 相位。
- plugin-agent、plugin-checkpoint、plugin-session-manager、plugin-storage-local 与 api-agent、api-checkpoint 同批升级：checkpoint 改从 `agent:input:before` 取 agent 的 `turnId` 记回合，配旧版 agent 时拿不到回合 id、写入不再记录；新版 session-manager 按 `turnId` 登记在飞回合；新版 storage-local 经 api-checkpoint 的描述符找 checkpoint，配旧版 checkpoint（描述符在插件包里）时找不到、写入不受保护。
- plugin-session-manager、plugin-tool-onebot 与 api-platform 同批升级：新版 `resolvePlatformBySession` 返回适配器条目，旧版返回适配器本身。plugin-adapter-onebot 多实例部署时也要同批：旧版没有 `canHandle`，新版 api-platform 按它路由。
- plugin-paper、plugin-image-sender、plugin-publish-review、plugin-webui-server 与 schema-message 同批升级：前三者在运行时导入 schema-message 新增的 `awaitDelivery`，plugin-image-sender 与 plugin-webui-server 另导入新增的 `outboundMediaMessage`。发布时它们对 schema-message 的依赖下限要抬到含这些导出的版本，否则配旧版 schema-message 会在加载时找不到导出。
- plugin-session-manager、plugin-session-server、plugin-agent、plugin-persona、plugin-tools、plugin-memory-history、plugin-memory-vector、plugin-tool-session、plugin-user-relation、plugin-paper、plugin-subtask 与 api-session-manager、api-memory 同批升级：会话设置改由各插件登记，新版 session-manager 拒绝没登记的键，旧版插件不登记，它们的设置项会写不进去也不显示；旧版 session-manager 没有 `registerSetting`，新版插件登记时抛 TypeError。
- plugin-session-server、plugin-memory-summary、plugin-webui-server 与 api-memory 同批升级：手动压缩改调 `compression` 服务，旧版 memory-summary 只听已删的 `session:compress` 事件，压缩会报服务不在。
- plugin-webui-client 与 plugin-webui-server、plugin-session-server 同批升级：新前端只走 `/session` 与 `/admin`，旧版 webui-server 没有 `/admin`、旧版前端连不上已删的 `/ws`。
- plugin-adapter-onebot 与 api-trigger、schema-message 同批升级：新版适配器把群友之间的戳一戳也转为入站，并以 `noticeTargetIsSelf: false` 标明不是戳机器人；旧版 api-trigger 的 `isAddressed` 不看这个标记，会把每次群友互戳都当作点名。
- plugin-session-manager 与 plugin-agent 同批升级：新版 agent 的 `/session` 调 `resolveInheritance`，配旧版 session-manager 会抛 TypeError。
- 启用 plugin-paper 时，plugin-agent、plugin-session-manager、plugin-message-archive、plugin-memory-vector、plugin-memory-history、plugin-user-relation、plugin-user-profile、plugin-storage-local、plugin-checkpoint 须同批升级，用 DeepSeek 的另加 plugin-llm-deepseek，要发回网页与 MP4 的另加 plugin-adapter-onebot。旧版 plugin-agent 不填 `ToolCallContext.inbound`，白纸工具一律拒绝；旧版 session-manager 没有 `resolveInheritance`，诊断项与白纸页的白纸表抛 TypeError；旧版的 agent、归档、向量记忆与抽取插件不认识 `hostNotice`，完成通知会按普通消息呈现、归档为 user、进向量库与抽取窗口；旧版 memory-history 把完成通知带进同平台其他会话的跨会话注入；旧版 storage-local 没有 `paper` 根，成品取不回；旧版 checkpoint 会给 `paper` 根记录，别的会话回滚时删掉成品；旧版 onebot 适配器跳过文件附件，网页发不出去。
- plugin-process-local 与 plugin-tool-system、plugin-tool-code-runner、plugin-code-sandbox-os 同批升级：中止实现在 process 提供方，旧版 process-local 静默忽略 `signal`，新版 exec 与代码执行照样停不掉，code-sandbox-os 的探测照旧拖满宽限；plugin-tool-code-runner 的沙箱路径还要新版 code-sandbox-os 把 `signal` 转交下去。
- plugin-session-server 与 plugin-agent 同批升级：会话服务给 IM 房间请用量快照时不带 `platform`，配旧版 agent 时按 webui 算。
- plugin-tools 与 plugin-agent、schema-message 同批升级：旧版 agent 不认 `hostNotice.callerUserId`，后台任务结束通知回合里的身份链会断。
- plugin-persona、plugin-skills 与 plugin-storage-local 同批升级：新的默认目录 `personas:/`、`skills:/` 只有新版 storage-local 提供，配旧版时人设卡与技能读不到。
- runtime 与 plugin-storage-local、plugin-package-manager、plugin-webui-server 同批升级：新版 storage-local 与 package-manager 依赖 runtime 提供的 `host-paths`，配旧版 runtime 一直停在 pending（存储不可用，几乎所有插件随之挂起）；新版 webui-server 配旧版 runtime 时找不到前端，市场与系统组件页回 503。反过来，新版 runtime 配旧版 storage-local 时，存储根仍按启动目录解析，与家目录分成两处。create-aalis 生成的新项目要新版 runtime：旧版不认 `appDir` 与 `defaultHome`，会到启动目录找配置。
- plugin-asr-whisper-cpp、plugin-draw、plugin-tool-browser、plugin-publish-review、plugin-mcp-client 与 schema-config 同批升级：路径字段的校验在 schema-config 里，配旧版 schema-config 时相对路径照旧放行。
- runtime、schema-config、api-host-config、plugin-webui-server、plugin-webui-client、plugin-mcp-client 同批升级：新版 webui-server 改配置、新建实例与新版 mcp-client 的 `mcp_set_server_enabled` 都调 host-config 的 `applyPluginConfig`，旧版 runtime 没有这个方法，调用抛 TypeError；旧版 webui-server 配新版 runtime 时，改配置仍按「`updateConfig` 后 `setPluginConfig`」写、混用文档形态与运行态：请求里没带的密钥字段以引用交给插件，插件激活失败，带了原值的被新版 `setPluginConfig` 拒收，列表接口还会回出原值；新版 webui-server 回给前端的是引用，旧版 webui-client 不认识它。
- 页面插件（plugin-paper、plugin-publish-review、plugin-works-site、plugin-scheduler、plugin-workflow、plugin-authority、plugin-skills、plugin-doctor、plugin-tool-browser、plugin-user-relation、plugin-file-reader）与 api-webui、plugin-webui-server、plugin-webui-client 同批升级：旧版插件调用已删的 `registerPage`、`registerAction`，新版插件经 `definePage` 调新版 webui-server 才有的 `addPage`，新旧混用时页面登记不上；旧版前端不认识第二版页面。发布时这些插件对 api-webui 的依赖下限抬到本批的新版本。
- plugin-checkpoint、plugin-session-server 与 api-checkpoint 同批升级：新版会话服务的 `turn/checkpoint` 调 `execUsed`，旧版 checkpoint 没有它。
- plugin-agent、plugin-session-server、plugin-llm-openai、plugin-llm-deepseek 与 schema-message 同批升级：新版会话服务按 `toolCallProgress.callId` 把生成进度对到工具卡，旧版 agent 不带它；旧版服务商插件同一帧只报最后一个调用的进度。
- plugin-session-server、plugin-tool-system 与 api-tools 同批升级：退出码按 exec 声明的 `display.result` 取，旧版 tool-system 不声明。
- plugin-session-server、plugin-webui-server 与 api-storage 同批升级：两者在运行时导入 api-storage 新增的 `canIssueFileHandle`，发布时依赖下限抬到本批的新版本。
- plugin-user-relation 与 plugin-webui-server 同批升级：关系图的疏密改由 user-relation 的 `graphSpacing` 经关系图组件带出，旧版 webui-server 的 `relationGraphDefaultSpacing` 在新版里已删。
- plugin-webui-client、plugin-webui-server 与 api-webui 同批升级：新版 webui-server 的 `/api/pages` 会下发插件前端页面（`PageView` 的新形态），旧版前端不认识；新版前端挂载的框架要新版 webui-server 托管 `/frames`。
- api-llm 与 plugin-llm-deepseek、plugin-llm-openai、plugin-llm-ollama 以及会调模型的 plugin-agent、plugin-session-manager、plugin-memory-summary、plugin-user-profile、plugin-user-relation、plugin-media、plugin-adapter-onebot 同批升级：旧版调用方压低思考时带 `think: false`，新版提供者按档位 id 核对，不在档位里就抛错，摘要、标题、抽取这些调用全部失败；反过来，新版调用方带的档位 id 是字符串，旧版提供者当成布尔的真，`off` 也会打开思考。
- plugin-agent 与 plugin-session-manager、plugin-session-server、plugin-webui-server、plugin-webui-client 同批升级：「深度思考」的可选项要新版 webui-server 的 `llm-thinking` 来源，并经新版 session-manager、session-server 把 `dependsOn` 带到界面，混用时可选项取不到或按服务偏好的模型取。
- plugin-webui-client 与 plugin-webui-server 同批升级：新版前端用插件列表的新字段、`reload`、`/api/themes`、`/api/restart` 与 `/api/config`、`/api/models/llm` 的新回包，旧版服务端没有；旧版前端读已删的 `/api/service-groups`、`/api/llm-providers` 与插件列表的 `capabilities`。
- plugin-llm-deepseek、plugin-llm-openai、plugin-llm-ollama、plugin-usage-stats 与 api-llm 同批升级：服务商要套新版 api-llm 的 `metered` 才发 `llm:usage`，旧版服务商配新版记账插件什么都记不上；新版服务商在运行时导入 `metered`，配旧版 api-llm 加载时找不到导出。
- plugin-session-server、plugin-agent 与 api-agent 同批升级：会话服务照 `token:usage` 的 `parts` 放进用量条目，旧版 agent 不带 `parts`，拆分表没有行。
- plugin-webui-client 与 plugin-webui-server、plugin-session-server 同批升级：新版前端读 `/api/attention`、日志的筛选参数与 `attention.changed`，设置行读 `unset`，回复读 token；旧版前端读已删的 `GET /api/plugins/:name/config`。
- plugin-tools 与 plugin-tool-system、plugin-tool-code-runner、plugin-office、plugin-draw、plugin-media、plugin-mcp-client、api-tools 同批升级：新版工具不再自带超时，等多久交给新版执行器的让出时限；配旧版 plugin-tools 时不会转后台、也没有让出时限，exec 等调用一直等到回合被停止。
- plugin-session-server 与 plugin-tools 同批升级：会话服务投影的后台任务登记只有新版 plugin-tools 提供。
- plugin-subtask 与 plugin-session-manager 同批升级：新版子任务等子会话由 session-manager 收口（出错为 error、被停止为 completed 且最近一轮为 aborted），配旧版 session-manager 时出错或被停止的子会话一直停在进行中，`wait_subtasks` 等满才返回。
- plugin-agent、plugin-memory-summary 与 plugin-memory-inmemory、plugin-memory-sqlite、plugin-memory-mongodb、api-memory 同批升级：新版 agent 没设条数线时、新版摘要插件压缩时都以 `Infinity` 读全部活跃历史，压缩以 `archiveOldest` 归档；旧版 sqlite 后端遇 `Infinity` 报错，对话读不出历史，三家旧版后端都没有 `archiveOldest`，压缩一律失败。第三方记忆后端照「全量压缩与按比例触发」一节补上这两点。
- plugin-memory-summary 与 plugin-agent、api-agent 同批升级：自动压缩按 `token:usage` 新带的 `trimmed`、`untrimmedHistory`、`historyMessages` 判，旧版 agent 不带，自动压缩不会触发；条数线 `historyLimit` 也由新版 agent 登记。
- plugin-authority、plugin-cli、plugin-session-server 与 plugin-session-manager、api-session-manager 同批升级：新版 authority 按会话管理记下的来源字段判发起类别，旧版 session-manager 不记这些字段，所有会话都判不出受众，owner 在哪里都不能产生审批；终端与 WebUI 的会话由新版 plugin-cli 与会话服务经建档参数写创建来源，配旧版 session-manager 时写不进去；新版会话服务还调 `placeOf`、`getPlace`、`resolvedDefaults`，旧版 session-manager 没有，会话列表取不出来。
- plugin-adapter-onebot 与 plugin-session-manager、api-platform 同批升级：新版 session-manager 在 IM 房间建档时按适配器的类型声明记下聊天窗口，之后不再改；旧版适配器按字符串声明类型、入站不带 `selfId`，配新版 session-manager 时它的私聊也按多方记下、聊天窗口里没有机器人账号，要改会话记录的 `originChat` 才能纠正。第三方平台适配器同理，先改好声明再升级 session-manager。
- plugin-persona、plugin-memory-history、plugin-memory-vector、plugin-tool-session、plugin-flow-control、plugin-maimai 与 plugin-session-manager 同批升级：它们读会话管理记下的出生平台与聊天窗口，旧版 session-manager 不记，从 WebUI 往房间插话时一律按入口平台算，合成回合取不到会话类型与群号，私聊里认不出一对一窗口。
- plugin-paper、plugin-reach 与 plugin-session-manager 同批升级：两者按 `placeOf` 取场所、按 `placePaperId` 算白纸，旧版 session-manager 没有 `placeOf`，白纸工具与签发凭据抛 TypeError；plugin-reach 另要新版 plugin-authority 的 `originOf`。
- plugin-webui-server 与 plugin-storage-local、api-storage 同批升级：token 与 `access.txt` 按凭据写（0600）要新版 storage-local 实现 `secret`、新版 api-storage 的存储网关把它传下去，配旧版时照旧按默认权限写，不报错。
- 按 0.19.0 一节用 `overrides` 把 `@aalis/api-gateway` 固定在 0.7.0 的项目，不能单独升级 plugin-session-manager：它要用本批 api-gateway 新增的 `chatScopeOf`、`windowKey`、`parseWindowKey`，新版 api-gateway 另要本批 api-platform 的 `resolveSessionType`。要升级它，先去掉这条 `overrides`，连同 plugin-flow-control 与 plugin-trigger-policy 一起升。plugin-persona、plugin-agent、plugin-memory-history、plugin-memory-vector、plugin-tool-session 不再要求新版 api-gateway。

## 2026-10-01（core 0.19.1 patch；schema-config 0.14.0 minor；60 个包：9 minor / 51 patch）

插件配置统一通过 `defineConfig` / `ConfigOf` / `parseConfig` 声明类型与读取值。Core 仍只交付原始配置；解析规则属于 schema-config，插件保留夹紧、哨兵和跨字段约束。Core 同批修复 `uses` 类型错误定位、停机队列、服务归属校验、sticky 事件重复送达与配置拷贝失败的回执，并统一停机后的管理回执。停机回执的变化修的是「返回 true 却没有做任何事」的缺陷，core 按 patch 发布 0.19.1；core 0.20 留给内核全面简化。

- 按次版本发布（9 个）：schema-config 0.14.0（字段类型表改为取值类型，`dynamicOptions` / `allowCustom` 移入）、api-llm 0.13.0（`llm-ref` 改为 `ModelRef`）、plugin-checkpoint 0.14.0、plugin-flow-control 0.13.0、plugin-trigger-policy 0.15.0（`scopes` 统一为数组，删除默认对象与 resolver）、plugin-mcp-client 0.13.0、plugin-mcp-server 0.13.0（args/env 与 `toolGroups` 的解析）、plugin-scheduler 0.14.0（`resolveConfig` 输入改为解析后的配置）、plugin-session-manager 0.14.0（平台 `think` 改为选项）。
- 按 patch 发布（51 个）：core 0.19.1、runtime 0.15.1、api-agent 0.9.1、api-media 0.11.2、api-webui 0.11.1、create-aalis-plugin 0.11.1，以及其余 45 个只迁移配置读取或修复解析的插件。plugin-webui-server 0.14.1 与 plugin-webui-client 0.14.1 须同批升级。
- plugin-trigger-laya 0.2.0 是 `private` 包，不发布到 npm。

- `beginShutdown()` 后新发起的 `register` / `unload` / `enable` / `disable` / `bounce` / `updateConfig` 一律返回 `false`，不修改插件状态或配置。此前停机中的 `unload` / 部分 `disable` 返回 `true`，`enable` 还可能把条目改回 `pending`。调用方应以 `app.stop()` 的完成判断停机结束，不再把这些管理动作的回执当作清理成功；正常运行时的幂等与在途 `unload` 合流行为保持不变。
- `provides` 校验同时核对实际登记的激活身份与条目的逻辑 id。由其他激活代登记同名 id 的服务，不再替当前插件满足声明；声明方应自己登记服务，纯代理登记方不要把代登记项写进自己的 `provides`。
- sticky 事件（`app:ready` / `app:started`）派发进行中登记的监听器只收到一次。此前本轮派发与补发各送一次，在 `app:ready` 里建连接的 OneBot 适配器会因此建出两条连接。派发结束后才登记的仍在下一个微任务收到补发。
- 配置无法拷贝（环状引用、getter 或 Proxy 抛错）时，`register` / `registerAll` / `bounce` / `updateConfig` 对该条返回 `false` 并记 warn，不再整体拒绝；`registerAll` 的其余条目照常登记，`bounce` 保留旧配置。
- **字段类型扩展**：`SchemaFieldTypes` 的值由占位标记改为实际取值类型。自定义字段将 `custom: true` 改为 `custom: MyValue`；`api-llm` 0.13.0 已将 `llm-ref` 改为 `ModelRef`。依赖新版类型的消费者必须同步升级。`dynamicOptions` / `allowCustom` 由 schema-config 声明，`secret` 仍由 api-webui 声明；api-webui 0.11.1 的最终字段形状不变。
- **配置解析行为**：`undefined` / `null` 表示缺省；有限数字和数字字符串按中立标量规则转换。普通无效字段按 schema 默认值回落或省略并告警；敏感地址、命令参数与启用边界使用 `onInvalid: 'error'`，显式无效时拒绝。提供拒绝规则的插件例外：tool-onebot 的开关写坏时按默认值处理并告警，插件照常激活，以免 OneBot 会话历史的访问限制随插件一起消失。MCP client 的坏 server 单独跳过，合法空字符串 argv 保留；storage-local 与 OneBot 的连接/根数组按整体严格策略处理，不会把坏项丢成默认配置后运行。
- **旧作用域与平台模板**：flow-control 0.13.0、trigger-policy 0.15.0、trigger-laya 0.2.0、checkpoint 0.14.0 的 `scopes` 统一为数组。前三者旧 `null` 表示空范围，需转换为 `[]`；旧字符串按原分隔规则转换。session-manager 0.14.0 的平台 `think: true/false` 转为 `on/off`。运行时不拦截旧写法：旧字符串与 `''` 会告警并回落默认值，`null` 不告警、直接取默认值。升级前请用离线工具的检查模式核对配置，并且在升级后第一次经 WebUI 保存这些插件之前完成。
- **MCP 暴露范围**：mcp-server 0.13.0 的 `toolGroups: null` 按缺省解析为 `[]`（全部组），旧版对此会拒绝启动。离线工具将其标为需人工处理，升级前明确允许的组或先禁用插件。数字组名会归一为字符串后精确匹配。mcp-client 0.13.0 的 args/env 使用数组/映射，旧文本须手工核对参数边界。
- **配置 helper**：删除仅供取值的 flow-control / trigger-policy / trigger-laya 默认对象与 resolver、checkpoint 的 `resolveConfig`；配置类型从 schema 派生。scheduler 0.14.0 保留导出的 `resolveConfig`，输入改为 schema 解析后的配置，并导出配套的 `configSchema`；需要直接调用的代码先执行 `parseConfig(configSchema, raw)`。scheduler 补齐 `runAt` 的 schema 声明，保留原有 sessionId 派生规则，只写一半的 actor 照旧告警后按未指定处理（owner）；静态任务的 `actorPlatform` / `actorUserId` 写成布尔、数组、对象时拒绝激活（数字按字符串处理），不按留空处理成 owner 身份。
- **安装下限**：55 个 schema-config 运行时消费者下限抬至 0.14.0；api-llm 消费者下限抬至 0.13.0。其余未删除有效配置形式或公开 API 的迁移包按 patch 准备。版本准备不代表已经发布。
- **WebUI 配置修复**：secret 掩码只用于展示，不写回原值；实例配置按分组深合并默认值，清空顶层 number / llm-ref 字段能回到缺省。已有配置的保留键过滤规则不变，限制见迁移说明。停机中或插件正在卸载时，启用、禁用、改配置被拒绝，返回 409 并说明配置未更改；插件不存在才返回 404。

## 2026-09-27（core 0.19.0 minor；45 个包：22 minor / 22 patch / 1 新包 api-trigger）

回复闸门职责重组、模型触发插件与随之的修复，以及 0.18 推迟的低危缺陷修复（从「core 的插件状态机与日志」一节起）。用到本节新增接口的包间依赖下限已抬到本批的新版本：`@aalis/schema-message` 0.9.1（`buildIncomingContent`）由 plugin-message-archive、plugin-trigger-laya 抬；`@aalis/api-gateway` 0.8.0（`extractTargetId`、`inferSessionScope`、`isScopeEnabled`、`resolveEffectiveConfig`）由 plugin-flow-control、plugin-persona、plugin-trigger-laya、plugin-trigger-policy 抬；`@aalis/api-persona` 0.8.1（按会话取名字）由 api-trigger 抬，实现方 plugin-persona 一并抬；`@aalis/api-memory` 0.7.1（`clearMetadataNamespaces`）由 plugin-memory-summary、plugin-user-profile、plugin-user-relation、plugin-todo-list、plugin-adapter-onebot 抬，它们在运行时导入这个函数，不抬会在装到旧版 api-memory 时加载失败；`@aalis/util-network-guard` 0.6.3（`assertPortAllowed`）由 plugin-tool-browser 抬；plugin-flow-control 提供的是收窄后的 `FlowControlService`，`@aalis/api-flow-control` 的下限抬到 0.8.0；plugin-webui-server 与 runtime 的 `@aalis/core` peer 下限抬到 `>=0.19.0 <1.0.0`（禁用插件带配置的 `updateConfig` 只换配置、保持禁用，webui-server 的插件配置接口与 runtime 的配置热重载依赖这一语义），本批其余带 core peer 的包仍为 `>=0.18.0 <1.0.0`。用到 api-memory 结果行 `type` 或可选方法 `listMetadataKeys` 的 plugin-commands、plugin-memory-vector、plugin-checkpoint 与三家记忆后端（plugin-memory-sqlite、plugin-memory-mongodb、plugin-memory-inmemory）虽只是类型上的加法，也一并抬到 0.7.1；plugin-persona 只在开发依赖里引用 api-memory 的类型，发布的依赖里没有 api-memory，不涉及下限。其余新用到的接口在已发布版本里都有，也不必抬：plugin-llm-openai、plugin-llm-ollama 新依赖的 `@aalis/util-text-normalize`（`truncateChars`，0.5.2）；plugin-tool-browser 用到的 `pinnedLookup`、`assertAddressesSafe`（util-network-guard 0.6.2 已导出）；plugin-image-sender 用到的 `@aalis/api-storage` 的 `isStorageNotFound`、`isStorageUri` 与网关的 `readFileRange`（0.7.0）。

本批共 45 个包：22 个 minor、22 个 patch、1 个新包。

- 按次版本发布（22 个）：
  - 低危修复：core 0.19.0（禁用插件带配置的 `updateConfig` / `bounce` 改为收下配置并返回 true，required 依赖反复缺失时转 `error`）、runtime 0.15.0（插件入口改按 `import()` 的条件解析，只写 `require` 条件的插件改为跳过；启动时把上一轮的日志改名保留，公开导出的 `setupFileLogger` 同样先轮转；配置热重载须配本批 core）、plugin-commands 0.13.0（删除 `/clear list`，指令解析规则，`CLEAR_TYPES` 的类型）、plugin-doctor 0.8.0（`/doctor` 改为受限，等级 2 以下的用户不能再运行）、plugin-tool-browser 0.13.0（被拒连接的报错改为 `net::ERR_SOCKS_CONNECTION_FAILED`，`blockPrivate=true` 时不再使用系统代理）、plugin-memory-sqlite 0.12.0（公开导出的 `SQLiteMemoryService` 构造参数须带 `logger`）、plugin-user-relation 0.15.0（公开导出的 `RelationStore`、`RelationService` 的 `clearAll` 须传 `logger`）、plugin-image-sender 0.8.0（`send_attachment` 的拒收规则）、plugin-llm-openai 0.14.0、plugin-llm-ollama 0.12.0、plugin-llm-deepseek 0.14.0（读配置时拒绝带凭据或解析不了的 `baseUrl`，对话报错改写）、plugin-package-manager 0.8.0（`install` 的回执，`PackageManagerDeps.pluginStatus` 须返回 `instanceId`）、plugin-webui-server 0.14.0（管理接口的回执与状态码）、plugin-webui-client 0.14.0（读 webui-server 新增的 `appName`，须与它同批升级）
  - 回复闸门线：api-flow-control 0.8.0（`FlowControlService` 收窄，删除 `FlowSessionStateSnapshot`）、api-gateway 0.8.0（入站相位顺序改为 trigger 先于 flow）、api-platform 0.9.0（删除 `PlatformAdapter.checkAndRecordProactiveSend`）、plugin-adapter-onebot 0.15.0（删除适配器的 `checkAndRecordProactiveSend`，须与 plugin-tool-session 同批升级；请求事件合成的系统通知改带 `source`）、plugin-flow-control 0.12.0（闲置触发与计数的配置字段移出，服务收窄，须与 plugin-trigger-policy 同批升级）、plugin-persona 0.12.0（在运行时导入 api-gateway 0.8.0 新增的 `inferSessionScope`，升级它会把 api-gateway 一并带到新版，须与 plugin-flow-control、plugin-trigger-policy 同批升级）、plugin-tool-session 0.14.0（`delegate_to_session` 的拒收规则改由流控的禁言与限速判定，须与 plugin-adapter-onebot 同批升级）、plugin-trigger-policy 0.14.0（不再注册 `trigger-policy` 服务，删除 `TriggerPolicyService` 等类型，闲置触发与计数的配置字段迁入）
- 按 patch 发布（22 个）：
  - 低危修复：schema-config 0.13.1（只改 `name` 的说明文字）、util-network-guard 0.6.3（只新增公开 API：`pinnedLookup` 转为公开、新增 `assertPortAllowed`，`assertSafeUrl` 行为不变）、api-memory 0.7.1（只新增可选的结果行字段 `type`、可选方法 `listMetadataKeys` 与函数 `clearMetadataNamespaces`）、plugin-agent 0.15.1、plugin-checkpoint 0.13.1、plugin-cli 0.12.1（只改帮助页的日志提示）、plugin-draw 0.3.1、plugin-memory-inmemory 0.11.1、plugin-memory-mongodb 0.11.1（`MongoMemoryService` 标了 `@internal`，构造参数的变化不算公开 API）、plugin-memory-summary 0.12.1、plugin-memory-vector 0.13.1、plugin-session-manager 0.13.1、plugin-storage-local 0.12.1、plugin-todo-list 0.11.1、plugin-user-profile 0.13.1
  - 回复闸门线：api-media 0.11.1（只改 `processMessage` 的说明）、api-persona 0.8.1（`getPersonaName` / `getNickNames` 新增可选参数）、schema-message 0.9.1（新增 `buildIncomingContent`，更新 `source` 与 `triggerType` 的字段说明）、plugin-file-reader 0.13.1、plugin-media 0.15.1、plugin-message-archive 0.12.1（附件识别的写回与去重修复，接口不变）、plugin-gateway 0.7.1（只改了说明文字，但 `package.json` 的 description 与 README 写的是入站相位次序，随 api-gateway 的次序变化一并修正）
- plugin-adapter-onebot、plugin-flow-control、plugin-persona 另有本批的低危修复，这部分只够 patch，档位由回复闸门线定。
- 新包：api-trigger 0.1.0
- plugin-trigger-laya 0.1.0 是 `private` 包，不发布到 npm。
- plugin-scheduler、plugin-workflow 只改了注释，api-llm 只改了 `refresh` 的注释，api-authority 只改了 `network` 的注释，plugin-authority 只改了上报器失败来源的注释，本批不单独发布。

### 回复闸门职责重组（@aalis/plugin-flow-control、@aalis/plugin-trigger-policy、@aalis/api-flow-control、@aalis/api-gateway、@aalis/api-platform、@aalis/plugin-adapter-onebot、@aalis/plugin-tool-session、@aalis/schema-message、@aalis/plugin-message-archive、@aalis/api-media、@aalis/plugin-media、@aalis/plugin-file-reader、@aalis/plugin-persona、新包 @aalis/api-trigger）

trigger-policy 收拢一切"要不要开口"：禁言关键词识别、@ / 戳一戳 / 名字直通、计数与活跃指数判定、闲置主动开口。flow-control 只做节流硬闸：禁言（含落盘与平台禁言同步）、回复后冷却、限速。入站相位随之对调为 `confirm → command → trigger → flow → dispatch`（顺序常量 `INBOUND_PHASE_ORDER` 在 `@aalis/api-gateway`）。

要不要开口由**触发插件**判定，新服务 `trigger`（契约包 `@aalis/api-trigger`）选出生效的那一个：触发插件各自 `provide(trigger, 自己的实例)` 并在 `inbound:trigger` 相位挂中间件，服务胜者（偏好 > 优先级 > 注册顺序）即生效者，二选一，其余触发插件对每条消息直接放行、什么都不做；没有触发插件时这一相位不做判定，消息照常进入 flow 相位。trigger-policy 是规则触发插件（优先级 0），作用域、禁言、禁言关键词、计数与活跃指数、点名识别与闲置主动开口都在它内部，判定同步完成；只装它时的判定即下文所述。它的计数、活跃指数与闲置活动时间只统计它生效时经过的消息，闲置主动开口也只在它生效时注入。每条判定记一行 debug 日志（不含正文）。`@aalis/api-trigger` 另导出触发插件共用的函数：生效者判断 `isActiveTrigger`（每次入站取下的胜者记在进程内全部 api-trigger 副本共用的表里）、禁言关键词 `hitsMuteKeyword`、名字表 `createBotNames`（按会话取人设，因此新依赖 `@aalis/api-session-manager`）、点名识别 `isAddressed`、放行收尾 `markTriggered`、吞掉时的影子归档 `archiveSwallowed`；写日志的函数由调用方传入日志前缀。切换触发插件：WebUI 服务页把 `trigger` 的偏好切到另一个，即时生效；停用生效的触发插件，下一条消息由剩下的接手；手改配置文件的 `servicePreferences` 需重启。禁言关键词、点名的别名与开关、作用域由各触发插件在自己的配置里分别设置，只有生效者的起作用，切换后按新生效者的配置执行；要在切换后保持一致，两边须同样配置。

行为变化：

- 被 @、戳一戳、叫名字（`immediate`）穿透冷却与限速；禁言期除外。
- 名字检测取 `triggerNames` 与全部已登记人设（`persona` 服务的全部提供者）的名字、昵称的并集，人设按会话取：与 agent 同一取法，经 session-manager 解析本会话的配置，其中的 `persona`（会话用的角色卡）传给 `getPersonaName` / `getNickNames`。会话改用别的角色卡时，算点名的是那张卡的名字、昵称，主卡的不算，别的会话不受影响；session-manager 缺席时取全局默认的卡，解析抛错时同样取全局默认的卡并记一条 warn（同一原因只记一次）。此前只取当前生效人设的主卡，会话改用别的卡时那张卡的名字不算点名。同时装了多个人设插件时，叫其中任何一个的名字都算点名。某个人设读名字抛错时只跳过它的名字、照常判定，记一条 warn（同一提供者同一原因只记一次）；此前整条判定异常，记 warn 后放行、不写 `triggerType`。
- 禁言期内一律不说话：flow 相位先查禁言，不看作用域、不看来源，闲置触发、跨会话委派、定时任务注入的消息同样被吞。禁言只在入站把关，挡的是禁言之后才开始的回合：命中禁言关键词时正在生成的回复照常发出。
- 内部注入（带 `source` 的消息：闲置触发、定时任务、workflow、跨会话委派）不经触发策略，不计数，`triggerType` 不被改写（委派的 `proactive` 原样保留）；flow 相位对它不查回复后冷却，禁言与限速照常生效（限速仅在会话落入 flow-control 作用域时）。这些消息不带会话类型，flow 判作用域时与回复计数同一口径：先用会话已记下的平台与类型，没有再按会话 ID 约定推断（见下文回复计数一条）；此前只看消息自带的类型，默认 `*:group` 下算作用域外（作用域配成 `*`，或配成 `onebot:*` 且消息平台为 `onebot` 时本来就在作用域内）。因此默认作用域 `*:group` 下配置了限速时（`rateLimitWindow` 默认 0，即关闭），bot 在某个群的限速窗口已满，发往该群的定时提醒、workflow 输出会被吞掉并做影子归档，定时任务不重试；session 档闲置提示同样被吞（闲置提示不归档）；委派在派发前就被限速闸拒绝。此前 flow-control 的 `scopes` 配成 `*` 时，定时提醒会被回复后冷却静默吞掉；trigger-policy 的配成 `*` 时，还会被计数判定吞掉。真人消息由平台适配器投递，不设 `source`；第三方适配器投递真人消息**不得**设置 `source`（`schema-message` 的字段说明已据此更新），否则会被当作内部注入跳过触发策略与冷却。
- adapter-onebot 把好友申请、入群邀请与加群申请合成的 `[系统通知]` 消息标上 `source: 'onebot-request'`，按内部注入处理：不经触发判定，不受回复后冷却约束，禁言与限速照常。此前它们不带 `source`，群里的加群申请被当作真人消息计数，计数未满时归档后吞掉，不作为当前消息送达 agent，只在该群下次触发时以历史出现。
- 第一方 plugin-subtask 派发给子会话的任务消息仍不带 `source`，入站相位按真人消息处理：触发插件的作用域里会话类型段为通配（`*`、`onebot:*` 等）时会被计数判定吞掉、子任务不启动，flow-control 的作用域为通配时子会话冷却期内的追问也会被吞；默认作用域 `*:group` 不受影响。
- 冷却期内的禁言关键词照常生效；平台禁言期内的关键词不再识别，不会缩短平台禁言。戳一戳通知不做禁言关键词匹配。
- 禁言期内的消息不累计计数。关键词禁言在命中时即清零本会话的计数与活跃指数；平台禁言在禁言期内有消息到来时清零——平台禁言期内若一条消息都没有，禁言前攒下的计数保留到解禁后。禁言期内的消息与命中禁言关键词的那条算闲置触发的会话活动：session 档闲置从这条消息起重排、退避复位为 1；此前 session 档不因禁言期的消息重排，解禁后闲置提示可能在群里刚有人说过话不久就发出。
- session 档闲置触发的退避只由真人消息复位，agent 回复（包括回复闲置提示）不再复位。
- platform 档闲置触发把注入本身记为 bot 开口，agent 沉默时不会反复挑中同一会话；禁言期内 session 档到点跳过。
- 冷却与限速只按 agent 的真实回复计，且只对 flow-control 作用域内的会话计数：按会话已记下的类型判；没有流控状态或状态缺类型的会话（重启后没人说话的群、消息都被 trigger 吞掉的群、只有禁言记录的群）按会话 ID 的 `<platform>:<self>:<type>:<target>` 约定推断类型与目标，推断结果只写进 flow-control 自己的会话状态，不回写消息；会话 ID 不符合约定的（如 WebUI）类型未知，只有会话类型段为通配的作用域（`onebot:*`、`*`）命中。默认 `*:group` 下委派、定时任务发往群的回复照常计入，前提是会话已有记下类型的流控状态，或状态里记下的平台（没有则用出站平台）与会话 ID 前缀一致（WebUI 与配置文件里建的定时任务平台默认是 `internal`，发往没有流控状态的群时不推断、不计）；发往私聊或 WebUI 的不计入，委派闸门对后者不设限；需要限制的在 `scopes` 里纳入。委派派发时不再预记一次回复，同一次委派不会被计两次，也不会在回复落地前给目标会话预设冷却。
- plugin-media 的 `processMessage` 按消息对象只处理一次：同一条消息再次调用（进行中则等它）返回同一份报告，不重复识别。写回 `_attachmentDescriptions` 时保留本插件不写的位：此前 file-reader 的预处理器先于 media 运行时（两者先后取决于登记次序），文件描述会被整表覆盖冲掉。写回 `attachments` 时不再整表替换，只给写回那一刻的数组逐项补 `mimeType`，识别期间 file-reader 换好的 `aalis-file://` 引用不会被改回原始数据；plugin-file-reader 的预处理器结尾同样只写文件附件自己的描述位，不再整表写回开头读到的描述，换 `aalis-file://` 引用时也按写回那一刻的附件展开，不丢识别期间补上的 `mimeType`。
- plugin-message-archive 的 `archiveIncoming` 对传入的消息对象调 `processMessage`，识别结果（附件描述、补齐的 `mimeType`）写回入参；此前对内部拷贝识别，入参不变。触发判定已启动的识别在归档时命中，不再识别第二遍。

**破坏性变更与迁移**：

- **配置字段搬家**：`fixedInterval` / `activityScoreLower` / `activityScoreUpper` / `activityDecayMinutes` / `scoreDecayMinutes` 与 `idleTriggerScope` / `idleTriggerStrategy` / `idleTriggerMinutes` / `idleTriggerStyle` / `idleTriggerMaxMinutes` / `idleTriggerJitter` / `idleTriggerPrompt` 从 plugin-flow-control 移到 plugin-trigger-policy，字段名与默认值不变；`overrides` 里的同名字段一并移动（`idleTriggerStrategy` 只看顶层，不进 `overrides`）。flow-control 只保留 `scopes` / `overrides` / `cooldownSeconds` / `rateLimitWindow` / `rateLimitMaxReplies`。不提供自动迁移。runtime 按新 schema 裁掉 schema 外字段并写回配置文件，启动、热重载与 `aalis <子命令>` 都会触发这一步，因此按下面的顺序迁移：
  1. 备份 `aalis.config.yaml`；
  2. 记下 flow-control 节里上述字段的非默认值（含 `overrides` 各项）；
  3. 停止运行中的进程；
  4. 按本节「必须同批升级的包」同批升级；
  5. 在配置文件中把上述字段从 flow-control 节移到 trigger-policy 节；
  6. 启动，核对非默认值未被回填为默认值。

  走插件市场的：市场更新会立即重启进程，flow-control 节的旧字段随之被裁掉。同批更新后在 trigger-policy 的配置页面重填第 2 步记下的值。
- **作用域归属**：计数、活跃指数与闲置触发改按 trigger-policy 的 `scopes` / `overrides` 生效，不再看 flow-control 的作用域。把 override 从 flow-control 搬到 trigger-policy 会顺带在 trigger-policy 启用该作用域（写一条 override 即视为启用）。trigger-policy 里已有同一 `scope` 的条目时应合并进去，不要另起一条：具体度相同时只取先出现的一项。flow-control `overrides` 里残留的旧字段不会被 runtime 裁剪（数组项不按 schema 裁），插件也不告警，需手动删除。
- **minimal 模板档**（只装 flow-control、未装 trigger-policy）配置过闲置触发的，升级后须装 plugin-trigger-policy 才有闲置触发。装上后默认按计数与活跃指数判定是否开口；要保持此前逐条回复的节奏，设 `intervalMode: fixed`、`fixedInterval: 1`。注意授权主体不同：群聊里未被 @ 的消息走 interval 判定，授权身份回填为无主体（工具按匿名等级执行），此前按发言者等级执行。
- **`@aalis/api-flow-control` 收窄**：`FlowControlService` 只剩 `isMuted` / `isCoolingDown` / `isRateLimited` / `setMuted`；删除 `getStateSnapshot` / `recordIncoming` / `recordTriggered` / `recordReply` / `getThreshold` / `rescheduleIdle` 与 `FlowSessionStateSnapshot`。计数与阈值归 trigger-policy 内部；冷却与限速由 flow-control 监听 `outbound:message` 自行计数，自建主动发送通道发 `source: 'agent'` 的 `outbound:message` 即被计入。
- **`@aalis/api-platform` 删除 `PlatformAdapter.checkAndRecordProactiveSend`**：跨会话委派改由 plugin-tool-session 直接查 flow-control（目标会话禁言中或限速已满即拒绝），适配器无需实现任何方法；自研适配器删掉该方法即可。自己调用过该方法做委派限速的第三方代码，改用 `flowControl.current?.isMuted(sessionId)` / `isRateLimited(sessionId)`（只检不记，限速按目标会话的真实回复计）。
- **plugin-trigger-policy 不再注册 `trigger-policy` 服务**：运行时描述符 `triggerPolicy` 与类型 `TriggerPolicyService` / `TriggerDecision` / `TriggerKind` 随之删除，原服务没有外部消费者。判定结果仍写在 `message.triggerType`。本插件改为向新服务 `trigger` 提供自己的实例（见本节开头）。
- **相位顺序**：注册在 `inbound:flow` 的第三方 handler 现在运行在 `inbound:trigger` 之后，能读到 `triggerType`；注册在 `inbound:trigger` 的第三方 handler 现在先于禁言、冷却、限速执行。依赖"flow 先于 trigger"的 handler 需改挂相位。

`@aalis/api-gateway` 另新增作用域纯函数 `extractTargetId` / `isScopeEnabled` / `resolveEffectiveConfig`，flow-control 与 trigger-policy 共用；以及 `inferSessionScope`：按会话 ID 约定推断会话类型与目标，从 plugin-persona 移入（persona 推断合成回合会话类型的行为不变，新增对 api-gateway 的依赖），flow-control 的入站过闸（带 `source` 且不带会话类型的内部注入）与回复计数也用它。

`@aalis/schema-message` 新增 `buildIncomingContent`：入站消息拼成归档文本（发送者前缀、引用回复、附件描述）的函数，从 plugin-message-archive 原样移入，归档行为不变；供触发判定拼当前消息时与归档共用同一份拼法。

另新增 `@aalis/plugin-trigger-laya` 0.1.0（`private: true`，不发布到 npm，不计入本批包数）：模型触发插件，经本机 HTTP 调用 laya-listener 侧车，由 Laya 模型判定作用域内（`scopes` / `overrides`，默认 `*:group`）的消息开不开口，没有计数。它在 `trigger` 服务里的默认优先级为 -10，低于 trigger-policy 的 0：两者同时启用时默认由 trigger-policy 生效；要用它，在配置文件的 `servicePreferences` 写 `trigger: "@aalis/plugin-trigger-laya"`，或在 WebUI 服务页切换 `trigger` 的偏好。@、叫名字、戳一戳不强制开口，只决定开口后记 `immediate` 还是 `interval`、授权主体是谁。点名识别用的名字表（按会话取人设）同时作为 `selfNames` 发给侧车，侧车渲染时把正文里的这些名字换成模型认识的 bot 代号；不认识该字段的旧侧车忽略它，插件与侧车的升级顺序无关。判定不了时（侧车连续 3 次失败后熔断 30 秒、memory 缺席、托管的侧车还在启动或等重启、侧车回 422 / 413、请求体超过侧车 1 MiB 上限、会话不是 onebot 的群聊或私聊）只回点名，其余消息归档后吞掉，不回退到 trigger-policy；422、413 与请求体超限只让这一条兜底，不计入熔断。侧车熔断、memory 缺席或托管的侧车退出使判定由可用转为不可用时记一条 error，恢复时记一条 warn；诊断项 `trigger.laya` 在它生效时报侧车状态，不生效时不检查侧车、报 ok；生效时最近 20 条带图消息（判定时附件识别已写回的）里有 10 条及以上的图片只有指针、没有内容描述，另报 warn，原因是 media 未开启图片到达即识别（`vision.recognizeOnArrival`），或没有可用的识别模型。带附件的消息先等识别写好描述，最多 `mediaWaitMs`（默认 8000 毫秒）。运行期自检：向侧车发请求前记下当前消息的哈希与长度，这条消息归档后与归档正文比对，按「一致 / 判定时缺附件描述 / 含文件附件 / 其它 / 未归档」计数，每结清 200 条记一行只含计数的 info 日志。配置了 `sidecarDir`（侧车目录的绝对路径）时侧车由它托管，不用另装系统服务：应用就绪后、它生效时经 process 服务拉起侧车（端口取 `endpoint` 的；CLI 子命令进程不拉起），启动约 11 秒内只回点名、不算判定不可用；侧车意外退出或没能拉起（含没有 process 服务）算判定不可用，按 1 秒起翻倍、封顶 60 秒的间隔重启；它不再生效或停用时先 SIGTERM、5 秒后 SIGKILL，Aalis 停机时由 process 服务直接强杀、不当成意外退出；侧车带 `--parent-pid`，Aalis 被强杀时自行退出；首次拉起前地址上已有侧车在答时不拉起、直接用它。`sidecarDir` 留空时侧车由外部运行。从仓库源码运行时它与其它插件一样被发现并默认启用，但默认不生效，群聊判定仍由 trigger-policy 负责；偏好切到它而本机没有侧车时，群里只回点名。说明见该包 README。

本批开发期间加入过、未随任何版本发布的配置已改：trigger-policy 删除 `decisionTimeoutMs` 与 `mediaWaitMs`（规则判定不看附件；等附件识别的上限改为 plugin-trigger-laya 自己的 `mediaWaitMs`）；plugin-trigger-laya 删除 `mode`（`off` / `shadow` / `live`，不想让某些会话走模型就把它们移出 `scopes`），`overrides` 只覆盖 `threshold`，新增 `scopes`、`triggerOnAt` / `triggerOnPoke` / `triggerNames`、`muteKeywords` / `muteTimeSeconds` 与 `mediaWaitMs`（此前由 trigger-policy 代管）。从开发分支升级的配置里残留的这几个顶层字段由 runtime 按 schema 裁掉并记一条 warn。plugin-trigger-laya `overrides` 各项不被裁剪（数组项不按 schema 裁），残留的 `mode` 不再生效，但条目本身仍会启用它的作用域（写一条覆盖即启用）：开发期用 `{scope, mode: shadow}` 或 `{scope, mode: off}` 表示「这里不走模型」的条目，升级后要整条删除，只删 `mode` 会让该作用域改由模型判定（如 `{scope: '*:private', mode: shadow}` 只删 `mode`，私聊就交给模型判定，判不回即吞掉）。原意是让某个群不走模型的，删掉覆盖还不够，`*:group` 仍覆盖它，要把它移出 `scopes`（见该包 README「切换与回滚」）。plugin-trigger-laya 的 `priority` 默认值由 10 改为 -10；runtime 会把 schema 默认值回填进配置文件（只补缺失的字段，不改已有值），跑过开发分支的配置里已写着 `priority: 10`，升级后仍由 Laya 生效，要回到默认就删掉这个字段，改用服务偏好切换。

### 同批其它改动（@aalis/api-persona、@aalis/plugin-persona、@aalis/plugin-adapter-onebot）

- api-persona：`getPersonaName` 与 `getNickNames` 新增可选参数 `options?: PersonaSessionOptions`：`options.persona` 指定会话用的卡时返回那张卡的名字、昵称，不传时返回主卡的，旧调用方不变。触发插件的名字表按会话传入。
- persona 的 `getPersonaName` / `getNickNames` 按传入的 `options.persona` 取卡（找不到该卡时回落主卡；卡没写名字时报那张卡的文件名），与 `getSystemPrompt` 等方法同一取法。
- persona 读角色卡的 `nick_name` 时校验类型：字符串列表的各项去掉首尾空白，非字符串与空串的项丢弃；写成单个字符串时按一个昵称取，此前触发插件的名字表把它拆成单字，含其中任一个字的消息都算点名；留空（null）与不写相同，不告警；其它类型整项忽略，每次载入该卡记一条 warn。
- adapter-onebot 合并转发的摘要不可用、信封退化为截断的原文时，改为代理安全截断：截断边界落在 emoji 中间时整字符丢弃，信封不再以孤代理结尾。此前孤代理随信封归档，再随历史窗口进入模型请求，会被严格的 JSON 解析器或分词器拒收。

**迁移**：自定义 persona 实现支持按会话选卡的，`getPersonaName` / `getNickNames` 按 `options.persona` 返回那张卡的名字、昵称；不支持的忽略参数即可（名字表按主卡取）。

### 必须同批升级的包

- plugin-flow-control 与 plugin-trigger-policy 同批升级：新版 flow-control 提供的服务已删除旧版 trigger-policy 调用的 `getStateSnapshot` / `recordTriggered` 等方法；相位顺序常量在 `@aalis/api-gateway`，它升到 0.8.0 后，已发布的旧版二者会按新顺序运行而失常。plugin-persona 与这两个包同批升级：新版 persona 在运行时导入 api-gateway 0.8.0 新增的 `inferSessionScope`，依赖下限为 0.8.0，单独升级它同样会把 api-gateway 带到新版。plugin-adapter-onebot 与 plugin-tool-session 同批升级：旧版 tool-session 经适配器的 `checkAndRecordProactiveSend` 做委派限速，新版适配器已删除该方法，委派限速闸会静默失效。走插件市场的，这五个包须同一批勾选更新。
- 暂不升级本节各包的项目注意反方向：`npm update` 或无锁文件重装可能把传递依赖 `@aalis/api-gateway` 升到 0.8.0（多个依赖方写的是 `>=0.7.0 <1.0.0`），已发布的旧版 flow-control 与 trigger-policy 随即按新顺序失常，请用 `package.json` 的 `overrides` 把 `@aalis/api-gateway` 固定在已发布的 0.7.0；这样固定时也不能单独升级 plugin-persona，它要求 api-gateway 0.8.0。

### core 的插件状态机与日志（@aalis/core）

- `disable` 清掉上一次激活失败留下的 `error`。此前从 `error` 态停用后，`getStatus()`、`getPlugin()` 与 WebUI 的 `/api/plugins` 仍带着旧的错误说明。停用本身超过宽限、转为 `error` 的，照旧写「未在宽限内停止」。
- 插件处于禁用态时，带配置的 `bounce(id, { config })` 与 `updateConfig(id, config)` 收下新配置、保持禁用、返回 true、不记 warn，启用时按新配置激活；不带配置的 `bounce` 照旧记 warn 并返回 false。此前两者对禁用插件一律记一条 WARN「处于 disabled 态，跳过」、返回 false、不换配置：配置文件热重载时每次都再记一次，之后启用插件仍按旧配置运行，要等下次热重载或重启才与文件一致。
- 初始化期间 required 依赖缺失的自动重试改为按插件计、跨重算累计：`apply` 里 required 绑定抛出不可用错误，与后台激活因 required 依赖下线被拆，两条路径记入同一份额度（首次取额时的 2×插件数+8）。用尽转 `error`，错误说明为「初始化期间 required 依赖反复缺失（最后一次缺 "<服务名>"），自动重试未收敛，已停止；enable 或 bounce 后重试」，点名用尽那一次缺的 required 服务，记一条 error，不再自动重试；激活成功、`enable`、`bounce` / `updateConfig` 时额度清零。此前额度只在单次重算任务内有效，用尽后停在 `pending`，下一次重算从头再计；后台激活被拆这条路径完全不计，慢 `apply` 里让自己的 required 依赖下线又恢复的插件每个阈值周期重试一次，没有上限。
- 慢激活转入后台时只记一条 warn，删去此后每隔 `slowThresholdMs` 一次的「仍在激活（已超过 N ms）」提醒。后台状态照旧经 `getStatus()` 的 `slow`、WebUI 的「激活中（超过阈值）」与 doctor 的 `plugins.slow` 查看。此前提醒定时器一直重排，嵌入 core、不调 `stop()` 就等进程自然退出的宿主会被永不落定的激活拖住，进程不退出；现在至多拖到阈值到点。
- `LogHub` 逐个隔离监听器：单个监听器抛错（含返回被拒的 Promise）不影响其余监听器，也不让日志调用抛出；监听器本身就是日志的去处，它的错误不再上报。此前一个抛错的 sink 会让日志调用本身抛出、排在后面的 sink 收不到这条日志，core 里直接调用日志的步骤（如插件登记）随之中断。
- 文档写明现状：重算逐个激活，每个慢激活单独等满一个阈值；排在前面的慢插件有 N 个时，后面插件的激活与 `register` / `pluginAll` / `idle()` 的返回约晚 N×阈值。

**行为变化与迁移**：
- 初始化期间 required 依赖持续失稳、自动重试用尽的插件停在 `error`，依赖恢复后不再自动激活，需 `enable` 或 `bounce`（WebUI 里用插件卡片的开关先禁用再启用，或点「编辑配置」原样保存）；此前停在 `pending`，下一次重算自动重试。doctor 的 `plugins.errored` 会把这类插件列为出错。
- 靠禁用插件的 `updateConfig` / `bounce` 返回 false 判断「插件已禁用」的调用方，改为先读 `getStatus()` 或 `getPlugin()` 的 `state`。依赖新语义的包须把 `@aalis/core` 的 peer 下限抬到本版：plugin-webui-server（插件配置接口）与 runtime（配置热重载）已抬到 `>=0.19.0 <1.0.0`。
- 按「仍在激活（已超过」筛日志的，改看 `getStatus()` 的 `slow` 或 doctor 的 `plugins.slow`。
- 用 `vi.useFakeTimers()` 测插件的：阈值到点后激活转入后台，不再挂定时器，`vi.runAllTimers()` 不会再在提醒定时器上空转。

### 浏览器工具的私网拦截改为连接级网络闸，页面与启动的修复（@aalis/plugin-tool-browser、@aalis/util-network-guard）

- `blockPrivate=true`（默认）时，私网与本机拦截从 CDP `Fetch` 请求拦截改为插件进程内的网络闸：插件在 `127.0.0.1` 的随机端口起一个只支持无认证 CONNECT 的 SOCKS5 服务，浏览器以 `--proxy-server` 把全部 TCP 连接交给它，并以 `--proxy-bypass-list=<-loopback>` 撤掉 Chrome 让 localhost、回环与链路本地地址默认绕过代理的规则。此前 WebSocket 连接不经拦截，页面可以连到本机与内网的 WebSocket 服务；现在与 http(s) 请求一样逐个判定。
- 域名只解析一次：闸用 `pinnedLookup` 解析并判定全部地址，连接只用这次解析的结果；IP 字面量须是规范写法（含 zone id 或不是规范写法的 IPv6 字面量直接拒绝），再经 `assertAddressesSafe` 判定；`allowedHosts` 里的主机照旧按名字直连。此前判定时由插件解析一次、连接时由 Chrome 再解析一次，TTL 为 0、公网与内网地址交替应答的域名能在两次解析之间换成内网地址（DNS 重绑定），`browser_navigate` 会把本机或内网服务的页面内容交给模型。
- 闸按进程级网络策略（宿主配置文档 `network` 字段）的 `allowedPorts` 判定目标端口，与 `safeFetch` 一致，`allowedHosts` 里的主机也不例外；不在列表里的端口回失败应答。此前的 CDP `Fetch` 拦截只判定主机，配了 `allowedPorts` 时页面照样能连到任意端口。
- `blockPrivate=true` 时 WebRTC 以 `--webrtc-ip-handling-policy=disable_non_proxied_udp` 启动，不再发不经代理的 UDP（以随附的 Chrome 实测）。此前页面可以经 WebRTC 向本机与内网的 UDP 端口发包。
- 被拒的连接在浏览器侧的报错由 `net::ERR_BLOCKED_BY_CLIENT` 改为 `net::ERR_SOCKS_CONNECTION_FAILED`，目标无法解析或连不上时也报这个错误；`browser_navigate` 遇到它时在报错后附一句说明，指出目标可能被 `blockPrivate` 拦截（只在 `blockPrivate=true`、起了闸时附）。删除「判定超过 10 秒按拒绝处理」：判定随连接进行，解析卡住时由浏览器的连接超时收尾。
- 闸在浏览器启动之前起好，起不来时报错、不启动浏览器，下次调用重试；此前「请求拦截开启失败时关闭浏览器」的路径随之删除。插件停用时先关闭闸并断开全部在途连接，再关闭页面与浏览器，浏览器关闭挂住时闸照样关闭。闸不做认证，本机进程都能连到它，经它连接的目标同样按上述规则判定；问候与请求 10 秒内没有收齐的连接会被断开，与 CONNECT 请求同包到达的数据在接通后交给上游。
- 浏览器的全部流量经插件所在进程转发，打开重页面、视频时会多占该进程的 CPU，闸解析域名用的 `dns.lookup` 占用 libuv 线程池，域名多的页面可能与同进程的文件 I/O 争用线程；走代理后 Chrome 不使用 QUIC。Chrome 自带的本地网络访问限制对经闸的连接不再起作用（浏览器不知道目标地址），私网防护完全由闸承担。
- 每个页面（`pageId`）独占一个浏览器窗口，`browser_click`、`browser_type`、`browser_screenshot` 操作前先把页面切到前台。此前页面自己开出窗口或标签页（`window.open`、`target=_blank`，带不带 `noopener` 都一样）或插件再开一页之后，原页面被压到后台，在它上面点击、默认先清空的输入、按选择器截图一直不返回，所在回合随之挂住。`headless=false` 时每个页面是一个独立的系统窗口，不再是同一窗口里的标签页。`puppeteer` 依赖下限抬到 `^24.40.0`（`newPage({ type: 'window' })`）。
- 浏览器启动改为单飞，并发的首次调用共用同一次启动。此前并发调用各起一个 Chromium，先起的那个被覆盖后没人关，一直留到进程退出，Chrome 未下载时还会同时下载两份。启动途中插件被停用时，这一代浏览器启动完成后随即关闭（不等关闭落定，关闭失败记一条 warn），调用返回「浏览器工具已停用」；此前它仍被交出、从此没人关，调用在停用之后返回页面内容。
- `browser_screenshot`（含切到前台与按选择器找元素）限时 `defaultTimeout`。截图卡住（如页面的渲染进程卡死）时，到时限返回「截图超过 N ms 未完成，已关闭浏览器，全部页面随之关闭；下次调用时重新启动，需重新 browser_navigate 打开页面」，并关掉这一代浏览器（不等关闭落定），页面表随之清空，下次调用重新启动。此前截图没有自己的时限，挂住的截图命令持有浏览器级的锁，要等到 puppeteer 默认的 CDP 命令时限（180 秒）才返回，其间同一浏览器里开新页、关页面与其它页面的截图都排在它后面。启动浏览器时显式设 `protocolTimeout` 为 `defaultTimeout` 的两倍（默认 60 秒），其余操作里挂住的单条 CDP 命令以此为上限，此前同样是 180 秒。`defaultTimeout` 为 0 时两者都不设时限，与 puppeteer 对 0 的约定一致。
- util-network-guard：`pinnedLookup` 转为公开 API（此前标 `@internal`），供自管连接作为 `net.connect` 的 `lookup` 传入；新增 `assertPortAllowed(port)`，按 `allowedPorts` 判定端口，`assertSafeUrl` 与浏览器网络闸共用这一判定；文档补上 `pinnedLookup` 与 `assertAddressesSafe`（写明传入的 IP 字面量须是规范形式），并更正 `assertSafeHost` 的说明：它只预检、不连接，单用它封不住 DNS 重绑定。

**行为变化与迁移**：

- 按 `net::ERR_BLOCKED_BY_CLIENT` 判断「被拦截」的调用方，改为匹配 `net::ERR_SOCKS_CONNECTION_FAILED`（它同时覆盖目标无法解析或连不上的情况）。
- `blockPrivate=true` 时浏览器不再使用系统代理设置：此前 Chrome 按系统代理（macOS 的网络设置、Linux 上的 `*_proxy` 环境变量等）出网，现在出站连接一律由插件所在进程直连目标。要经上游代理才能出网的部署，需让插件所在进程的直连可达（如透明代理），或把 `blockPrivate` 设为 `false`（同时失去私网拦截）。
- 配了 `network.allowedPorts` 的部署，`blockPrivate=true` 时浏览器也只能连到列表里的端口：页面或它的子资源用了其它端口（如 `:8080`、`:8443`）时以 `net::ERR_SOCKS_CONNECTION_FAILED` 失败，需要时把端口加进 `allowedPorts`。
- `headless=false` 的使用者会看到每个页面各开一个窗口。
- `browser_screenshot` 超时会关闭浏览器里的全部页面（含其它会话打开的），此前的 `pageId` 随之失效，需重新 `browser_navigate`。把 `defaultTimeout` 调得很小的部署，大页面的整页截图可能因此超时，需要时调大。
- 锁定了 24.40 以前的 puppeteer 的部署，升级本插件后 puppeteer 随之升级，绑定的 Chrome 版本通常也会变，需要重新下载一份 Chrome：npm 安装（含插件市场的安装与更新）会跑 puppeteer 的安装脚本，在安装时下载；跳过安装脚本时（pnpm 10 起默认、`--ignore-scripts`）在首次调用浏览器工具时下载，最长等 300 秒。可预先执行 `npx puppeteer browsers install chrome`，或用 `executablePath` 指向已装的 Chrome。

### 绘图渲染卡住时按时返回（@aalis/plugin-draw）

plugin-draw 按 patch 发布。

- 等字体、量内容高与截图（动图为逐帧截图）任一步超过 15 秒时，工具返回「渲染步骤超时（…）」，并关掉这一代 Chromium（不等关页面，也不等关闭落定），同一代里其它在飞的渲染随之失败并报错，下次渲染重新启动。此前 15 秒的步骤时限只让等待方先报错，挂住的截图仍持有浏览器级的锁，收尾关页面要等它，一次卡住的渲染要到 puppeteer 默认的 CDP 命令时限（180 秒）之后才返回，其间占着渲染槽，同一浏览器里其它渲染开新页也被挡住。
- 启动 Chromium 时显式设 `protocolTimeout` 为步骤时限的两倍（30 秒）：没套步骤时限的浏览器调用（开页、设视口、动图的时长探测与逐帧定格、关页面）挂住时以此为上限，此前是 180 秒。

### WebUI 管理接口按实际状态回报（@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-package-manager、@aalis/schema-config）

- 新建实例（`POST /api/plugins/:name/instances`）后激活失败、实例转为 `error` 态时，实例与配置照样保留并写入配置文件，但返回 500 并附失败原因（「已创建实例 X，但激活失败，已转为 error 态（原因）；配置已写入配置文件」），与启用、改配置两条路由同一写法。此前固定回 200「已创建实例」。前端建实例失败时同样刷新插件列表，显示出这个 `error` 态实例。
- 市场安装的插件装上后，package-manager 的 `install` 等插件状态机静置（`plugins.idle()`）再读主实例状态：激活失败时仍回 `ok: true`（包已装上、进了插件列表，改好配置即可重试），`message` 为「已安装 X，但激活失败，已转为 error 态（原因）」；慢激活转入后台仍在进行时为「已安装 X，仍在激活（超过慢激活阈值，已转入后台），结果以插件列表为准」；在等 required 依赖时为「已安装 X，尚未激活，正在等待 required 依赖满足」。此前一律回「已安装并加载」；安装时另有重算在飞，rescan 的登记只排队、立即返回，主实例还是 pending，随后的激活失败同样被报成「已安装并加载」。`PackageManagerDeps` 新增可选的 `idle()`，生产接线接 `plugins.idle()`；`pluginStatus` 的返回值须带 `instanceId` 与 `error`，自己实现 `PackageManagerDeps` 的代码要补上。
- 启用（`POST /api/plugins/:name/enable`）、改插件配置（`PUT /api/plugins/:name/config`）与新建实例（`POST /api/plugins/:name/instances`）在管理动作之后同样等插件状态机静置，再按实例状态回执。此前动作撞上在飞的重算时只排队、立即返回，路由立刻读到 pending，回 200 成功，随后的激活失败不出现在回执里。转入后台的慢激活不等（重算对单个激活至多等到慢激活阈值），回执附「仍在激活（超过慢激活阈值，已转入后台），结果以插件列表为准」；在等 required 依赖的附「尚未激活，正在等待 required 依赖满足」；两者都回 200。前端启停与建实例成功后的提示改为显示服务端回执，此前是固定的「已启用」「已创建实例 X」。
- 启停、改插件配置与新建实例的落盘失败时（被拒 409、写入失败 500，均带 `applied: true`），插件在动作之后没有进入预期状态的（激活失败、未在宽限内停止、仍在激活、在等依赖，或对禁用插件改配置后保持禁用、按禁用标记登记的新实例），`error` 开头先说明这一点，再说明未写入配置文件。此前只说明落盘，激活失败的原因被丢掉。
- 删除实例（`DELETE /api/plugins/:instanceId/instance`）改为先从配置文件删掉配置段与禁用标记并落盘，落盘成功后再卸载。此前先卸载后落盘：卸载途中有人改了配置文件时，热重载会按仍带配置段的文件把实例重新登记，落盘随后删掉配置段，回 200「已删除」，实例却在运行、文件里没有它。落盘成功而随后卸载失败时回 500 与 `{ error }`：「已从配置文件删除实例 X，但卸载失败（原因）；重启后不再登记」。此前卸载失败回 400 与原始错误，配置段未删。
- 改插件配置（`PUT /api/plugins/:name/config`）对已禁用的插件照样换上新配置并写回配置文件，插件保持禁用，启用时按新配置激活，回执附「插件已禁用，启用时按新配置激活」。此前回 409「先启用插件再修改配置」，配置不写入。
- 新建实例时，配置文件的 `disabledPlugins` 里已有该实例（手改配置文件留下）的，照旧以禁用态登记，回执改为「已创建实例 X；配置文件的 disabledPlugins 里有它，已按禁用态登记，启用后激活」。此前只说「已创建实例 X」。
- 模型选择框旁的「刷新」（`POST /api/llm-providers/:contextId/refresh`）改为按模型条目的 `providerId` 找提供者，与 `/api/llm-providers` 的聚合同一口径。此前按条目的 `contextId` 找，而 llm-openai、llm-ollama 的每个模型条目以「<实例 id>/<模型 id>」登记，永远对不上，刷新一律回 404。找不到可刷新的条目时回执改为中文并区分两种情况：提供者名下有模型但都不提供运行时刷新时为「提供者 X 不支持运行时刷新模型列表（例如关闭了模型发现 discoverModels）」，名下没有已注册的模型时为「提供者 X 当前没有已注册的模型，无法刷新」。此前两种情况都是半英文的「no refreshable LLM provider registered for contextId=… (provider 可能为静态注册型，不支持运行时刷新)」。
- `GET /api/status` 新增 `appName`（全局配置里的应用名称）；`name` 仍是对话对象的显示名，装有人设时为人设名。仪表盘的「应用名称」卡片改显示 `appName`：此前显示的是人设名，装了人设（standard 档默认装）以后改应用名称在界面上看不出变化。设置页里全局配置 `name` 的说明（schema-config）同步改为「装有人设时仪表盘仍显示它，聊天显示人设名」。
- `autoOpen` 只在访问 token 为新生成时打开浏览器：persist 模式首次生成 token 时打开一次，之后的重启与插件重载读回同一 token，不再打开；ephemeral 模式每次激活都换 token，照旧每次打开；fixed 模式用配置的 fixedToken，不打开，`fixedToken` 为空时按 persist 处理。此前每次激活都打开，在 WebUI 里改 webui-server 的配置、配置文件热重载、`/restart` 与市场更新引起的重启，都会多开一个标签页。默认值仍为 `true`。
- 市场检索源不可达、降级为本地已装列表时，同样按搜索词 `q` 过滤。此前降级列表忽略 `q`，直接调用接口时拿到全部已装包；内置前端在本地过滤，界面不受影响。

**迁移**：

- 靠 `PUT /api/plugins/:name/config` 回 409 判断插件已禁用的调用方，改读 `/api/plugins` 的 `state`。这条依赖本批 core 的新语义（禁用态 `updateConfig` 收下配置、返回 true）：配合旧版 core 时，对禁用插件的 PUT 会回 404「插件不存在」。plugin-webui-server 的 `@aalis/core` peer 下限已抬到 `>=0.19.0 <1.0.0`。
- 新建实例回 500 时实例已登记、配置已写入配置文件：调用方不要按「没建成」重试同名实例（会回「已存在」），改好配置经 `PUT /api/plugins/:name/config` 保存即重试激活。
- 删除实例落盘失败时回 409 或 500 与 `{ error }`（不带 `applied`），实例不卸载，文档里的配置段与禁用标记还原，文案为「未删除实例 X：未写入配置文件（原因）」；此前回 `applied: true`，实例已在运行态卸载。
- 习惯每次启动都自动弹出页面的，persist 模式下改从 `data/webui/access.txt` 取一键登录链接，或直接访问已登录过的地址（cookie 仍有效）；要每次都换 token 并打开，用 `tokenMode: ephemeral`。
- plugin-webui-client 读 `appName`：只升级客户端、服务端仍是旧版时，仪表盘「应用名称」显示「-」。两个包同批发布。
- 启用、改插件配置、新建实例与市场安装的回执要等重算落定：动作撞上在飞的重算或别的插件正在前台激活时，请求会等到它们落定才返回（每个前台激活至多等到慢激活阈值，默认 60 秒；阈值设为 0 时不设限）。按回执 200 判断「已激活」的调用方，改为同时看 `message` 或 `/api/plugins` 的 `state`：200 也可能是仍在激活或在等依赖。

### /clear 回执与清理并发（@aalis/plugin-commands、@aalis/api-memory、@aalis/plugin-memory-summary、@aalis/plugin-memory-vector、@aalis/plugin-persona、@aalis/plugin-checkpoint、@aalis/plugin-user-profile、@aalis/plugin-user-relation）

- api-memory：`memory:clear` 的结果行新增可选字段 `type`，即这一行所属的清理类型（取值同 `/clear --type`）。处理某个清理类型的中间件须在各行标注它，成败都标。memory-summary、memory-vector、persona、checkpoint、user-profile、user-relation 与 plugin-commands 自己的消息历史行、附件行都已标注。`listMetadata` 与 `MetadataEntry.updatedAt` 的说明写明后端约定：读不出的条目跳过并记 warn（点名 namespace 与 key），不让整个命名空间读失败；读不到写入时间时 `updatedAt` 为 0。
- `/clear` 与 `/clear all` 用 `--type` 显式指定的类型没有插件处理（插件未安装或未激活）时，回执另加一行说明该类型未清理；此前不提，单独 `-t vector` 回「无可清除的记忆模块。」。会话级 `/clear` 显式指定 `user-profile` 或 `user-relation` 时，说明它们只在 `/clear all` 时清理。不指定类型时不加说明。
- 要清消息历史（指定了 `context` 或不指定类型）而记忆服务不可用，或 `/clear all` 时记忆后端没有实现 `clearAll`，整条指令不执行、不清任何类型，回执说明原因。此前 `memory:clear` 链上的其它中间件照常执行，按所选类型清掉能清的部分（如摘要、待办、转发原文；不带类型时还有附件、向量、档案、关系图），消息历史却没清，留下「消息还在、其余已清」的半截状态。不含 `context` 的类型照常清理。
- 删除只读的 `/clear list` 子指令：它沿点路径继承 `/clear` 的确认，列类型也要真人点确认。类型说明并进 `--type` 选项，用 `/help clear` 查看；未知类型的提示末尾指向 `/help clear`。
- 指令解析：有子指令、自身不接收位置参数的指令收到多余的词时，回「未知子指令或多余参数: <词>。输入 /help <指令> 查看用法。」（前缀随 `commandPrefix`），不执行，也不进入权限确认。此前多余的词被忽略、按父指令执行：`/clear list`（删除子指令后）或把 `/clear all` 敲成 `/clear al`，会进入 `/clear` 的确认，点了确认就清掉当前会话；`/clear -t context vector`（`-t` 只取下一个词）确认后只清 `context`。第一方指令里同样适用的还有 `/session`（plugin-agent）、`/profile`、`/profile clear`、`/profile self`、`/instruct`（plugin-user-profile）与 `/maimai`（plugin-maimai），如 `/session 看看` 此前照常显示会话配置、`/profile clear 我` 此前照常清掉自己的档案，现在都回上述提示、不执行。其余指令多出的位置参数仍忽略。
- memory-summary：摘要已过清理比对、正在落库（写摘要、裁切、写分隔线）时开始的清理，先等这次落库完成再删；此前在 mongodb 等异步后端上，这次写入可能晚于清理落地，摘要被写回。
- memory-vector：存量模型标记的读写与全局清空向量库时的删除排成一队，清空时在途的读写先完成再删；此前在异步后端上，清空前读到的旧标记可能在删除之后进缓存，在途的写入可能在删除之后落库。
- user-relation：清空关系图前先等已发出的写入落定再列举删除；此前清空提交当口正在落库的那一条可能晚于删除落地，被删的键复活。清空开始之后，不看清空代数的路径新发出的写入不受此约束（与此前相同）。
- `/clear` 与删除会话因此可能多等一次在途的数据库写入，时长受后端超时约束。

**破坏性变更与迁移**：

- **`/clear list` 删除**：改用 `/help clear` 查看可清理类型。定时任务或 workflow 里发 `/clear list` 的，改发 `/help clear`；继续发 `/clear list` 会收到「未知子指令或多余参数」与 `/help clear` 的提示，不会清理。
- **指令多余参数**：第三方插件注册的指令若有子指令、自身不声明位置参数、又依赖「多出的词被忽略、执行父指令」，现在会回「未知子指令或多余参数」。需要接收自由文本的，给父指令声明位置参数（如 `[tail:text]`）。
- **`CLEAR_TYPES` 类型**：plugin-commands 导出的 `CLEAR_TYPES` 由字面量元组（`as const`）改为 `ReadonlyArray<{ id: string; label: string; globalOnly?: boolean }>`；`user-profile`、`user-relation` 的 `label` 去掉「（仅全局清理）」，改由 `globalOnly: true` 表示。按字面量类型使用 `id` 的代码改用 `string`。
- **第三方 `memory:clear` 中间件**：处理内置清理类型（如自带的向量或档案实现）的，在 `results` 各行加上 `type`，否则用户显式指定该类型时，回执会多一行「没有已启用的插件处理这一类型」。
- **同批升级**：plugin-commands 与 memory-summary、memory-vector、persona、checkpoint、user-profile、user-relation 同批升级。只升级 plugin-commands 时，旧版插件的结果行不带 `type`，显式指定它们的类型会多出「没有已启用的插件处理」一行（该插件自己的清理结果照常显示）。
- **第三方记忆后端**：没有实现 `clearAll` 的，含 `context` 的 `/clear all`（含不带类型的）整条拒绝执行。要支持全局清理消息历史，实现 `clearAll`。

### 记忆后端的同库检测、元数据读取与清理（@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-session-manager、@aalis/api-memory、@aalis/plugin-memory-inmemory、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-memory-summary、@aalis/plugin-todo-list、@aalis/plugin-adapter-onebot）

- memory-sqlite 判断两个实例是否打开了同一个库，改按文件身份（设备号与 inode）比较，文件系统不提供 inode 时退回按本地路径比较。此前按本地路径字符串比较：大小写不敏感的卷上（macOS 默认的 APFS 等）`data/aalis.db` 与 `data/AALIS.db` 是同一个文件，硬链接同理，两个实例都能激活并共写同一个库。现在后激活的那个以一行 `ConfigError` 失败，两边路径写法不同时，消息一并给出占用者打开的路径。为取文件身份，冲突的实例会先打开这个文件再立即关闭，不设 WAL、不建表。plugin-memory-sqlite 因此直接使用 `node:fs` 的 `statSync`，理由登记在 `docs/architecture/node-usage-policy.md`。`biome.json` 没有对它整条关掉 `noRestrictedImports`，而是为这个文件单独写了一段规则：`node:fs` 只放行 `statSync`，其余受限的 `node:*` 照常报错。
- memory-sqlite 激活时开库之后的任何一步失败（取文件身份、撞库、设 WAL、建表、发布服务），都先关掉刚打开的数据库连接再报错。此前设 WAL 或建表失败时连接不关，一直留到进程退出。
- memory-sqlite 与 memory-mongodb 的 `listMetadata` 逐条容错：读不出的条目（sqlite 里 `data` 不是 JSON 对象的行，mongodb 里 `data` 不是对象的文档）跳过，并记一条 warn 点名命名空间与键，同一命名空间的其余条目照常返回。此前一行坏数据会让整个命名空间读取失败，会话表、关系图、用户画像、待办等按命名空间全量读取的插件一起失效。`/clear` 整体清空命名空间时这些条目一并删除，见下一条。读不出写入时间的条目照常返回，`updatedAt` 记为 0：memory-sqlite 里 `updatedAt` 被改成无法解析的文本或 BLOB 的行，memory-mongodb 里缺 `updatedAt` 或它不是日期的文档。此前 sqlite 对前一种文本返回 NaN（按写入时间回收的消费方，如合并转发缓存的 7 天回收，因此永远不回收这一条），对 BLOB 抛 TypeError，整个命名空间读取失败；mongodb 对这类文档抛 TypeError。这两类数据只会来自手工修改或外部写入，本插件写入的数据不受影响。
- api-memory 新增可选方法 `listMetadataKeys(namespace)`：只列键、不读 `data`，读不出的条目也列出，memory-sqlite、memory-mongodb、memory-inmemory 都已实现。另新增函数 `clearMetadataNamespaces(mem, namespaces, logger)`：在一次 `commitMetadata` 里整体清空若干命名空间，返回各命名空间删掉的键；后端实现了 `listMetadataKeys` 时，读不出的条目一并删除，并记一条 info「清理时一并删除了 N 条读不出的数据：namespace/key、…」（超过 10 条只列前 10 条）。user-profile（用户档案与第三方行为指令）、user-relation（关系图与其向量）、memory-summary、todo-list、adapter-onebot（合并转发原文）的全局清理（`/clear all`，以及 `/profile clear nuke`、`/relation cleanup all`）改用它，读不出的条目一并删除，带条数的回执包含它们。与 0.18 相比：sqlite 里 `data` 不是合法 JSON 的行，此前会让所在命名空间的这一类清理整体失败、回执报失败，现在一并删除并计入条数；`data` 是合法 JSON 但不是对象的条目，此前随清理照常删除，现在仍一并删除。
- session-manager 读会话表失败时按 1、3、10 秒的间隔重试三次（每次重试前记一条 warn），其间仍用原来的会话表与落盘目标；重试用尽仍失败才按原来的方式降级（记 error，会话列表为空，改动不落盘）。此前只读一次，一次连接抖动就要等 memory 换人或进程重启才恢复。本插件激活时（启动时，或随 memory 胜者卸载、停用、重载而重新激活时）等读表（含重试）结束才对外提供服务：后端持续不可用时，这次重算约多等 14 秒，拓扑序排在它之后的插件随之推迟激活，启动时 `app:ready` 也随之推迟。14 秒是三次重试间隔之和，各次读取本身的耗时另计：如 memory-mongodb 连不上库时，每次读取要等到服务器选择超时（`connectTimeoutMs`，默认 5 秒）。运行中另一个后端成为胜者时（新装或切换偏好）服务不中断，重试在后台进行。换后端、停用或停机会中止重试等待，停机不被拖住，停用或停机时尚未读完的激活不再发布服务与登记；被中止时只记一行 info，不记 error。

**迁移**：

- 有两个 memory-sqlite 实例通过只差大小写的路径或硬链接指向同一个库文件的，升级后后激活的那个会报配置错误，请给它另配 `path`。此前这两个实例一直在共写同一个库。
- 第三方 memory 后端请按 `@aalis/api-memory` 里 `listMetadata` 与 `MetadataEntry.updatedAt` 的说明实现：读不出的条目跳过并记 warn，不让整个命名空间读失败；读不到写入时间时 `updatedAt` 为 0。要让 `/clear` 连读不出的条目一并删除，再实现 `listMetadataKeys`（只列键、不读 `data`，读不出的条目也列出）；不实现时，插件整体清理命名空间按 `listMetadata` 枚举键，读不出的条目留在库里。
- 直接构造 `SQLiteMemoryService`（plugin-memory-sqlite 从包入口导出）的代码，第二个参数须带 `logger`（至少有 `warn` 方法），`listMetadata` 跳过读不出的行时用它点名。此前第二个参数可以省略。
- 在元数据里存数据的第三方插件，整体清空自己的命名空间可改用 `clearMetadataNamespaces`，读不出的条目一并删除。
- plugin-user-relation 从包入口导出的实现类：`RelationStore.clearAll` 与 `RelationService.clearAll` 改为必须传入 `logger`（至少有 `info`），用来记下清理时一并删除的读不出的条目。直接调用它们的代码补上这个参数。

### LLM 提供者的模型发现与错误信息（@aalis/plugin-llm-openai、@aalis/plugin-llm-ollama、@aalis/plugin-llm-deepseek、@aalis/plugin-agent）

- 一个模型都没有时（模型发现失败且未配置 `customModels`，或已连接但模型列表为空），实例的错误信息改为真实原因，如「未配置 customModels，没有可注册的模型；模型发现失败 <地址>/models: fetch failed ← connect ECONNREFUSED …」或「已连接 <地址>，但未发现任何可用模型；可在 customModels 里写明要用的模型」（llm-ollama 另提示先 `ollama pull`），激活失败日志只有一行、不带堆栈。实例照旧转为出错、不自动重试。llm-ollama 发现的模型都不是对话模型（如只装了嵌入模型）、一个条目都没注册时同样如此，错误信息为「Ollama 已连接 <地址>，但没有可用的对话模型：<模型> 都没有报告对话能力（如嵌入模型）；先用 ollama pull 下载对话模型」。此前错误信息是 core 的通用文案「声明 provides [llm] 但未实际注册这些服务」，真实原因只在前一行 warn 里（非对话模型的情形只有一行 info「注册 0 个 model entry」）；那条「不注册任何 LLM entry」的 warn 随之删除。
- agent 在一个 LLM 都解析不到时发回会话的提示只点名出错的实例，原因指向 `/doctor`：「未找到任何具备 chat 能力的 LLM —— 以下 LLM 插件激活失败：<实例>、<实例>。可用 /doctor 查看原因（需要相应权限）。」出错的实例全部列出；`/doctor` 本批改为受限指令（见下一节），收到提示的人不一定能运行，故注明需要权限。此前提示带每个实例错误信息的前 120 个字符，至多列 3 个实例，末尾是「改好配置后重启即可，详情见 /doctor。」；上一条改为真实原因后，错误信息里的发现地址与网络层原因（如内网地址与端口）会随这条提示发进群聊。原因见日志、WebUI 与 `/doctor` 的 `plugins.errored`。
- 新增配置 `discoverModels`（默认 `true`，行为不变）。网关不提供模型列表接口（llm-openai、llm-deepseek 为 `/models`，llm-ollama 为 `/api/tags`）时关闭：启动时不发发现请求、不记 warn，只注册 `customModels`，记一行 info「未开启模型发现: …」；llm-openai、llm-ollama 的模型条目不提供 `refresh`，WebUI 的「刷新」提示该 provider 不支持运行时刷新。关闭时 `customModels` 必填，留空则实例转为出错，错误为 `ConfigError: 缺少配置项 customModels（关闭 discoverModels 时必填）…`。开着且发现失败时照旧记一条 warn，只注册 `customModels`。
- llm-deepseek 的模型发现失败与另两家一致：warn 只有一行、不带堆栈，写作「启动时只注册 customModels 里的模型；模型发现失败 <地址>: <原因>」，底层原因（如 `connect ECONNREFUSED`）内联在消息里。此前是「fetchRemoteModelIds 异常 <地址>:」后接整段堆栈与因果链，HTTP 非 2xx 时附带整个响应体。llm-openai、llm-ollama 的这条 warn 同样改为提示在前，此前是「模型发现失败 <地址>: <原因>；启动时只注册 customModels 里的模型」。
- 非 2xx 响应体先把换行与连续空白折叠成一个空格，再截断到 500 个字符并以「…」收尾（按代理对安全截断），才写进模型发现失败的原因与 warn 日志；对话请求的错误信息不再带响应体，见下一条。此前网关的 HTML 错误页会整页（可达数十 KB、多行）进入日志、WebUI「刷新模型」的报错，以及经 agent 以「[错误] …」发回的会话。内容审查关键词与 llm-ollama 音频路径的 `unknown format` 诊断仍按完整响应体判断。
- 对话请求（`chat`、`chatStream`，以及 llm-ollama 带音频的请求）失败时抛出的错误会经 agent 发回会话，改为只写状态码与原因。非 2xx 写作「<提供者> API 错误 (<状态码>)：<提示>；上游说明：<说明>」：401 与 403 提示「密钥无效或没有权限」，402 提示「余额不足或需要付费」，404 提示「模型或地址不对」，429 提示「请求过多或额度不足」，5xx 提示「上游服务故障」，其它状态码不加提示；说明取上游 JSON 里的 `error.message`、`error` 字符串（Ollama 的写法）或顶层 `message`，折成一行、截断到 500 个字符，取不到（不是 JSON、没有这些字段或说明为空）时写「详情见日志」。<提供者> 在 llm-openai 为 `LLM`，另两家为 `DeepSeek`、`Ollama`。超时写作「<提供者> 请求超时：<timeout> 秒内没有完成，可在配置里调大 timeout」，连不上写作「<提供者> 连不上服务：检查 baseUrl 与网络，详情见日志」；非流式请求（llm-ollama 带音频的请求一律走非流式）的应答是 200 但不是 JSON 时写作「<提供者> 应答不是 JSON (200)；详情见日志」，流式请求不在此列。响应体摘录，或底层原因（如 `fetch failed ← connect ECONNREFUSED <地址>`）连同耗时，各记一条 warn。调用方中止时原样抛出、不记 warn；读流时连接被断开（`terminated`）等其它错误记 warn 后原样抛出。内容审查类错误的固定提示不变。此前错误信息带着响应体；超时与连不上是 fetch 的英文原文（「The operation was aborted due to timeout」「fetch failed」），不带原因，非流式请求也不记日志；非流式请求遇到 200 的 HTML 应答报的是 JSON 解析的 SyntaxError，带着响应体开头与其中的换行。
- 模型发现的响应是 200 但不是模型列表时（llm-openai、llm-deepseek 缺 `data` 数组或列表项缺字符串 `id`，llm-ollama 缺 `models` 数组或列表项缺字符串 `name`），原因写作「响应不是模型列表（需要 data 数组，每项带字符串 id）: <响应摘录>」（llm-ollama 为 models 与 name），摘录同样折叠空白、截断到 500 个字符，网关用 200 返回的错误说明会留在摘录里。按发现失败处理：有 `customModels` 时记 warn、只注册它们，没有时实例转为出错，刷新时报错且不增删条目。此前原因是 JS 内部报错，如「Cannot read properties of undefined (reading 'map')」。响应不是 JSON 时（如网关用 200 返回门户页），原因写作「响应不是 JSON: <响应摘录>」，摘录同样折叠空白、截断；此前是 JSON 解析的 SyntaxError，带着响应体开头与其中的换行，实例的错误信息与激活失败日志会断成两行。
- 模型发现的报错与启动日志里，URL 去掉查询串再显示（有的网关把密钥写在查询串里）；没有查询串时照配置原样显示。
- `baseUrl` 带用户名或密码（`user:pass@`，含只写用户名或只写密码、协议后少写斜杠等写法）或解析不了时，读配置即抛配置错误：实例转为出错、不发请求，错误信息不带地址。llm-openai、llm-deepseek 为「baseUrl 不能带用户名或密码（user:pass@），密钥请填在 apiKey」，llm-ollama 为「baseUrl 不能带用户名或密码（user:pass@），本插件不支持带凭据访问 Ollama」，解析不了时为「baseUrl 不是有效的 URL，需写成完整地址，如 <该插件的默认地址>」。此前带凭据的地址每次请求都被 fetch 拒发，凭据却会出现在模型发现的报错、模型条目的名称（WebUI 的模型下拉）与日志里，对话失败时还会以「[错误] Request cannot be constructed from a URL that includes credentials: <完整地址>」发回会话；解析不了的地址同样每次请求都失败，报错原文带着整个地址。
- llm-ollama 在「刷新模型」时并行探测新模型的能力，与启动时一致，新增条目仍按发现顺序登记。此前逐个探测，每个新模型最长要等 10 秒。
- llm-openai、llm-ollama 新增依赖 `@aalis/util-text-normalize`（`>=0.5.2 <1.0.0`，已发布的版本即可）。

**迁移**：网关不提供模型列表、只靠 `customModels` 配模型的，把 `discoverModels` 设为 `false`，启动时不再记发现失败的 warn，也不再白等发现请求超时（最长 10 秒）。

`baseUrl` 写了 `user:pass@` 的（此前请求本就发不出去）：llm-openai、llm-deepseek 去掉地址里的凭据，把密钥填在 `apiKey`；llm-ollama 不支持带凭据的地址，改用不需要凭据的地址。解析不了的 `baseUrl` 改成完整地址（带 `http://` 或 `https://`）。

### /doctor 改为受限（@aalis/plugin-doctor）

- `/doctor` 声明为受限指令（`visibility: 'restricted'`）：需要等级 2，不需要确认；owner 不受等级限制，装有 `@aalis/plugin-authority` 时本机 CLI 的 `aalis doctor` 照常可用。WebUI 的「系统诊断」页不经指令，不受影响。此前是公开指令，默认等级（0）的用户在群聊里也能运行，而报告带存储根的宿主路径（`storage.roots`）与插件的报错原文（`plugins.errored`），报错原文里可能有内网地址与端口。诊断输出的格式不变。

**迁移**：需要让某些用户使用 `/doctor` 的，给他们等级 2，或在 WebUI 的权限管理页经 `authorityOverrides` 调低能力键 `command:doctor` 的门槛。反过来，只让 owner 使用的，把这个门槛调到比任何已授予的等级都高的整数，如 99。未装或未启用 `@aalis/plugin-authority` 的部署，指令没有执行守卫，受限指令一律被拒，`/doctor` 与 `aalis doctor` 因此不再可用（WebUI 的「系统诊断」页不受影响）；需要时安装 `@aalis/plugin-authority`（create-aalis 的 minimal 及以上各档已包含）。

### 零散修复（@aalis/plugin-cli、@aalis/plugin-flow-control、@aalis/plugin-storage-local、@aalis/runtime）

storage-local 与 plugin-cli 按 patch 发布；runtime 因下面所列入口解析的反方向变化，并须配本批 core（见开头的下限说明），按次版本发布；flow-control 本节这一项是修复，它随回复闸门职责重组按次版本发布。

- flow-control 的禁言表写盘在飞时 storage 换人（或同一 storage 重载）触发重读，读到的文件可能不含这次写。此前写一成功就清掉「未落盘改动」记录，随后读回的旧禁言按较晚的到期时刻合并回内存，解禁被撤回，新 storage 上的文件也不再补写，群里按旧禁言沉默到原到期时刻。现在写盘期间开始了重读的，这次写成功也不清记录：重读时这些会话以内存为准，读完补写到当前 storage。写链在等上一次读回时又开始了重读的，现在接着等新的一次读回再写；此前这一步直接写整表，会冲掉新 storage 文件里其它会话的禁言，解禁同样可能被撤回。
- storage-local 的 `storage.delete` 审计日志由 warn 改为 info，与写入、重命名、移动同级；`/clear`、市场更新预检、checkpoint 清理等正常删除不再输出一串 WARN。
- runtime 的 `createNodeModulesPluginLoader` 改按 `import()` 的规则定位插件：包目录按 `node_modules` 逐级上溯定位，直接读其中的 `package.json`；入口有 `exports` 时取 `"."` 的 import 条件目标（`node` / `import` / `default`，Node 启用 require(esm) 时另有 `module-sync`，与 `import()` 一致），没有 `exports` 时按 `main`，依次试 `main`、`main.js`、`main/index.js`，最后 `index.js`。此前用 CommonJS 的 `require.resolve`：`exports` 没开放 `./package.json` 的包读不到元数据，报「exports 映射未导出 "./package.json"」并跳过；开放了的，`exports` 只写 `import` 条件时报「入口无法解析」并跳过，同时写了 `import` 与 `require` 的双入口包加载的是 `require` 条件的产物。入口解析失败的告警改为写明可能的原因。
- runtime 在配置热重载时登记新出现的 `name:suffix` 段，模块定义改取该模块在册实例的（主实例优先）。此前只按主实例取：主实例被 `unload`、同模块的后缀实例还在册时，新加的后缀段被报「对应的模块未找到」并跳过，而冷启动会照常登记。第一方路径（WebUI 不允许删主实例，市场卸载连同全部实例一起卸掉）不会走到这里，影响的是经 plugins 服务直接卸载主实例的第三方插件或嵌入宿主。
- runtime 的文件日志在启动时不再覆盖上一轮：守护进程写 `data/latest.log` 之前，先把旧文件改名为 `data/latest.1.log`，已有的依次后移（`latest.1.log` 改为 `latest.2.log`，依此类推），保留 5 份，更早的删除；`fileLog` 传了自定义路径的，编号同样插在扩展名前。此前每次启动直接覆盖 `latest.log`，上一轮运行的日志连同崩溃时写进去的错误全部丢失。轮转失败（如日志目录没有写权限，或 Windows 上文件被别的程序占用）不拦启动：照旧覆盖写 `latest.log`，并记一条 warn 写明原因。不接在原内容后面写，是为了保持一个文件只装一轮，WebUI 的历史分页与 CLI 的启动恢复依赖这一点。子命令进程（`aalis doctor` 等）照旧不写、也不轮转文件日志。公开导出的 `setupFileLogger` 同样先轮转。
- plugin-cli 帮助页的日志提示随之更正：`latest.log` 每次启动时上一轮改名为 `latest.1.log`，保留 5 份，跨重启持续跟随用 `tail -F`。此前写的是「每次启动覆盖」「可用 tail -f 查看」。

**行为变化与迁移**：

- 此前因上述原因被跳过的插件（`keywords` 含 `aalis-plugin`，且 `exports` 只写 `import` 条件或没开放 `./package.json`），升级 runtime 后会被发现，并像其它插件一样默认启用。不想启用的，在配置里禁用，或从项目依赖中移除。双入口插件改为加载 `import` 条件的产物，两份产物行为不一致的，以 ESM 产物为准修正。
- 反方向：`exports` 的 `"."` 只写 `require` 条件（没有 `node`、`import`、`default` 可用的目标，且开放了 `./package.json`）的插件，此前能加载，升级 runtime 后报「入口无法解析」并跳过，与 `import()` 包名的行为一致。插件作者给 `"."` 加 `default` 或 `import` 条件，或把目标直接写成字符串（如 `"exports": "./index.cjs"`）；CommonJS 产物照样能被 `import()` 加载。
- 按 WARN 级筛查删除记录的，改看 info 级的 `storage.delete` 行；默认 `logLevel: info` 下照常输出。
- 日志目录（默认 `data/`）下多出 `latest.1.log` 到 `latest.5.log`，文件日志占用的磁盘最多为 6 轮运行的日志之和；份数固定，没有配置项。每次守护进程启动都算一轮，`/restart`、市场更新引起的重启与更新失败后的回滚重启也各算一轮。WebUI 日志页与 CLI 历史日志照旧只读 `latest.log`。自行备份或清理日志的脚本要把这几个文件算进去。
- 用 `tail -f` 跟日志的，改用 `tail -F`。此前每次启动截断 `latest.log`，`tail -f` 会从头接着读；现在旧文件被改名，`tail -f` 跟着它停在 `latest.1.log` 上，看不到新一轮的日志。

### send_attachment 发送前核对文件格式（@aalis/plugin-image-sender）

- `send_attachment` 按 `storage_uri` 或 `history_ref` 从存储库取文件时，先按字节区间读文件开头 4 KiB（不整份载入），按 `kind` 的内置白名单核对格式签名：`image` 认 PNG、JPEG、GIF、WebP、BMP、AVIF、HEIC；`audio` 认 MP3（ID3v2 标签或 Layer III 帧头）、WAV、OGG、FLAC、AMR、SILK、M4A；`video` 认 MP4、MOV、WebM、MKV、AVI。AVIF、HEIC、M4A、MOV 与 MP4 按 ftyp 盒的品牌区分，WebM 与 MKV 按 EBML 的 DocType 区分。不是这些格式的文件拒发，工具结果说明不能按该类型发送；是别类媒体时说出检测到的格式与该用的 `kind`，模型可以改 `kind` 重发。此前这两条来源只确认文件存在就转成本地路径发出，onebot 适配器把文件按 base64 内联当图片发送、不看内容；工具是公开的，群里任何人都能诱导模型把存储根里的配置、令牌、记忆库、日志当图片发到群里。工具仍保持公开、不加确认；白名单内置、不做配置；不限定目录；`url` 来源不变。
- `history_ref` 解析到不在存储库内的来源（`file://` 路径、`/root/…` 或 `C:\…` 这类宿主机绝对路径，或历史附件里的 data URI 等）时拒发：这类来源读不了文件头，无从核对。此前这些来源原样发出，其中 `file://` 路径与宿主机绝对路径能外发存储根以外的任意本机文件。
- `storage_uri` 读取失败时如实报原因：只有文件不存在才报「存储资源不存在」，未知存储根、根不可读、目标是目录等报各自的错误。此前一律报「存储资源不存在」。

**行为变化**：

- 以 `storage_uri` 或 `history_ref` 发送白名单以外格式的文件（如 SVG、TIFF、ICO、裸 AAC、FLV），或 `kind` 与文件格式不符（如把 GIF 按 `video` 发、把只有音轨但品牌为 `isom` / `mp42` 的 MP4 按 `audio` 发）的调用现在会被拒。
- `history_ref` 不再接受 `file://` 引用，也不再发送历史附件里不在存储库内的来源（宿主机绝对路径、`file://` 路径、data URI）。onebot 入站落盘失败时，语音等附件会退回平台给的本机路径，这类历史附件不能再用 `history_ref` 重发。
- 存储提供者须实现 `readFileRange`（字节区间读取）：未实现的根上，`storage_uri` 与 `history_ref` 的发送会失败并报「不支持 readFileRange」。第一方 plugin-storage-local 已实现。

## 2026-09-27（core 0.18.0 minor；103 个包：88 minor / 6 patch / 9 新包 api-plugin-source、api-host-config、api-hooks、api-contributions、plugin-hooks、plugin-contributions、api-user-relation、api-package-manager、api-session-history）

core 只做插件的注册、激活、关停与两种原语（事件、服务）。插件从哪里来、配置存在哪里由宿主负责；钩子与贡献点改为普通插件提供的服务。同批各包删除对旧数据、旧配置与弃用接口的兼容，删除无人使用的公开接口，并收紧若干安全默认值。升级前请先读末尾「版本与必须同批升级的包」一节。

### 插件发现外迁到 runtime（@aalis/core、@aalis/runtime、新包 @aalis/api-plugin-source）

- core 删除 `AppOptions.pluginLoader`、`App.autoLoadPlugins()`、`App.rescanPlugins()`、`AppService.rescanPlugins` 与 `PluginLoader` / `PluginDescriptor` 类型；这两个类型改由 `@aalis/runtime` 导出。`pluginDefinitionOf` 从 core 包根移到 `@aalis/api-plugin-source`。
- 新增 `app.pluginAll(items)`：整批同步登记后只重算一次，依赖方在同一次重算里排在它 required 服务的全部提供者之后激活，不会先挂到先登记的后备提供者上。条目为 `{ definition, config?, instanceId?, disabled? }`，返回值逐项对应。
- 拓扑排序里同时就绪的插件按登记序激活。这条规则对所有重算生效：冷启动与提供者重启后的重新激活走同一个确定次序。可见影响：memory-history、memory-summary、message-archive、session-manager、memory-vector 的激活次序后移；`agent:turn:after` 与 `memory:clear` 两条钩子链、`outbound:message` 与 `token:usage` 两个事件上的监听次序随之改变；工具表里 memory-history、memory-vector 的工具位置改变，升级后第一轮提示前缀缓存失效一次。
- runtime 新增 `createPluginDiscovery(app, loader, doc)`（冷启动 `loadAll`、热扫描 `rescan`、热重载登记后缀实例 `registerConfiguredInstances`）；`startAalis` 在根上独占提供 `plugin-source` 服务。`rescan()` 返回本次新登记的主实例名（定义名）。
- 市场与 WebUI 经 `optional(pluginSource)` 热扫描。宿主不提供插件来源时，市场视同本次没有新插件，WebUI 扫描接口返回 503。

**迁移**：自组装宿主改为 `createPluginDiscovery(app, loader, doc).loadAll()`，或直接 `app.pluginAll(...)`。自定义加载器的 `PluginLoader` / `PluginDescriptor` 类型改从 `@aalis/runtime` 导入。插件包入口判定改从 `@aalis/api-plugin-source` 导入 `pluginDefinitionOf`。需要热扫描的插件在 `uses` 里声明 `optional(pluginSource)` 后调 `rescan()`。runtime 包入口引入 node 模块，非 Node 宿主要自己实现这层发现驱动。

### 配置文档外迁到 runtime（@aalis/core、@aalis/runtime、@aalis/plugin-webui-server、新包 @aalis/api-host-config）

- core 不再持有配置文档，只持三样运行态：各实例的配置、禁用态、服务偏好。删除 `ConfigManager` / `ConfigProvider` / `AalisConfig`、`App.config`、`AppOptions.config` / `configProvider` / `pluginDefaults`、`AppService.saveConfig`、`hostConfig` 描述符与 `HostConfig` 类型。`AppOptions` 新增可选的 `name`（启动横幅）与 `logLevel`（默认 Logger 级别）。
- `app.plugin(definition, config?, instanceId?, { disabled })` 与 `plugins.register` 同形：传入的配置原样生效，core 不再合并「宿主 `pluginDefaults` ← 配置文件 ← 传入」，也不再读禁用名单，禁用态由调用方传入。
- 管理动作（`plugins.enable` / `disable` / `updateConfig` / `bounce`）只改运行态，不再写配置文档。要跨重启保留，调用方在动作成功后经 host-config 写文档再 `save()`；WebUI 的启停与改配置路由、mcp-client 的自服务开关已这样做。
- 新包 `@aalis/api-host-config`：`AalisConfig`（各域配置字段的 declaration merging 目标）、`HostConfig`（文档读写面加 `save()`）、`hostConfig` 描述符，以及宿主拒写的错误类 `ConfigSaveRefusedError` 与判据 `isConfigSaveRefused(err)`；服务名仍是 `host-config`。`save()` 兑现即已落盘；失败时以拒绝传出，并已记一笔日志（拒写记告警，其它失败记 error）、标记为已处理。配置源有尚未生效的外部修改而拒写时，拒绝原因是 `ConfigSaveRefusedError`；`isConfigSaveRefused` 按错误名判定，进程里装有两份本包时也认得。
- runtime 新增 `createConfigStore(initial, provider?)` 与 `installHostConfig(app, store, opts?)`（独占登记 host-config、应用文档里的服务偏好；`opts` 为配置同步选项）；`ConfigProvider` 类型改由 `@aalis/runtime` 导出。`syncPluginDefaults` 改为 `(app, store, opts?)`，`handleConfigChanged` / `installConfigHotReload` 改为 `(app, store, discovery, opts?)`（`discovery` 即 `createPluginDiscovery` 的返回值），`withPluginConfigSync(loader, app, store, opts)` 改为导出。`startAalis` 的装配序为：文档 → App → host-config → 加载政策 → 发现 → 热重载；热重载在 `app:stopping` 时停止监听。宿主不持久化（`createConfigStore` 未传 provider，或 provider 不提供 `save`）时，host-config 的 `save()` 立即兑现、不写盘，也不再记「配置已保存」。
- authority、cli、mcp-client 删去只为落盘而声明的 `app` 依赖，改用 host-config 的 `save()`；webui-server 与 package-manager 同样改用 `save()`。host-config 不再由 core 保证在场：plugin-authority 缺它时激活失败；cli、package-manager 降级；mcp-client 的 `mcp_set_server_enabled` 不改动运行态并返回失败；WebUI 读写文档的路由与服务偏好路由返回 503。市场依赖图与 WebUI 服务页把根上的提供者标为「宿主」。
- host-config 新增只读的 `trimUnknownFields`，声明宿主的裁剪政策（`installHostConfig` 按 `opts` 填入；`startAalis({ configSync: { trimUnknownFields: false } })` 时为 false，不声明按 true）。WebUI 保存插件配置按它裁剪：宿主保留未知字段时，WebUI 也不再删掉 schema 外字段，不附「已忽略」。此前 WebUI 总按 schema 裁剪，与宿主政策无关。

**迁移**：
- `hostConfig` / `HostConfig` 改从 `@aalis/api-host-config` 导入；`appService.saveConfig()` 改为 `hostConfig.save()`。
- 向 `'@aalis/core'` 增广 `AalisConfig` 的，改为 `declare module '@aalis/api-host-config'`。
- 直接调管理动作又要持久化的插件，动作成功后自己写文档并 `save()`。
- 自组装宿主：`const store = createConfigStore(config, provider); const app = new App({ name: store.get('name'), logLevel: ... }); installHostConfig(app, store);`，登记插件时按文档传配置与 `{ disabled }`。默认值须深合并进配置（`withPluginConfigSync` 即此政策），不能顶层浅合并：只写了半块的嵌套组会把默认值整块顶掉。自定义配置来源的 `ConfigProvider` 类型改从 `@aalis/runtime` 导入。
- 自定义 `ConfigProvider`（或自行实现 `HostConfig` 的宿主）为免覆盖外部修改而拒绝保存时，抛 `@aalis/api-host-config` 的 `ConfigSaveRefusedError`：宿主据此只记告警，WebUI 据此回 409；抛其它错误按写入失败处理（记 error，WebUI 回 500）。调用方区分两者用 `isConfigSaveRefused(err)`，不用 `instanceof`。
- 不提供 host-config 的嵌入式宿主不能使用 plugin-authority。
- JS 调用方仍向 `new App` 传 `config` 时会被静默忽略（TS 对对象字面量会报错）。

### 钩子与贡献点拆为契约包 + 插件（@aalis/core、新包 @aalis/api-hooks / @aalis/api-contributions / @aalis/plugin-hooks / @aalis/plugin-contributions）

- core 删除内置服务 `hooks` / `contributions`、两张注册表、扩展点 `HookContextMap` / `ContributionPointMap` 与相关类型（`Hooks`、`Contributions`、`MiddlewareFn`、`MiddlewareNext`、`ContributionSpec`、`ContributionHandle`）。内置服务从八项变为六项：events、lifecycle、logger、config、provide、services；core 的扩展点只剩 `AalisEvents`。
- 钩子与贡献点改由插件提供：契约在 `@aalis/api-hooks` / `@aalis/api-contributions`（描述符的门面经 `registrar` 登记，激活关闭时同一拍撤回），默认提供者是 `@aalis/plugin-hooks` / `@aalis/plugin-contributions`。服务名仍是 `hooks` / `contributions`，插件 manifest 不用改名。提供者不独占。
- 没有提供者时 `hooks.run` 返回被拒的 Promise，不执行默认动作；`contributions.collect` 抛服务不可用。
- 链内按登记顺序执行。登记序是门面在登记时分配的序号，进程内全部 api-hooks 副本共用一个计数器；提供者契约 `HookRegistry.register` 多一个 `order` 参数，提供者按它升序插入。提供者重启时依赖它的插件先关闭、再按拓扑序重新激活，链序与冷启动相同。以更高优先级换上第二个提供者时，消费者不重启，登记整批重挂，链序不变。相位内的中间件应与顺序无关。
- 运行中换提供者的已知现状：换人瞬间正在执行的链会跳过已移走的中间件；换人到各插件登记重挂完成前新发起的链只看得到已搬过来的中间件。两种情形下截停者都可能缺席、默认动作照样执行。只在运行中上线第二个钩子提供者时出现，第一方部署只有一个提供者。
- 卡链告警改由 plugin-hooks 的日志器发出，文案不变。

**迁移**：
- 插件把 `hooks` / `Hooks` / `MiddlewareFn` / `MiddlewareNext` 改从 `@aalis/api-hooks` 导入，`contributions` / `Contributions` / `ContributionSpec` / `ContributionHandle` 改从 `@aalis/api-contributions` 导入，并在 dependencies 里加上对应契约包；core peer 抬到 `>=0.18.0 <1.0.0`。
- 增广目标：`HookContextMap` 改为 `declare module '@aalis/api-hooks'`，`ContributionPointMap` 改为 `declare module '@aalis/api-contributions'`；同一个块里若还有 `AalisEvents`，要拆开，`AalisEvents` 仍增广 `'@aalis/core'`。
- 部署必须装上 `@aalis/plugin-hooks` 与 `@aalis/plugin-contributions`。npm 加载器只发现项目 package.json 的直接依赖，市场的「更新」不会补这两个依赖：已有项目执行 `npm i @aalis/plugin-hooks @aalis/plugin-contributions`。漏装时 gateway、agent、指令等全部停在 pending，启动日志逐个打印「缺少服务: hooks、contributions」。新建项目的 minimal 及以上各档已包含，bare 档须自行安装。
- 嵌入式宿主把两个插件与其余插件放进同一批 `app.pluginAll`。
- 旧版插件配新 core：插件的编译产物以具名 ESM 导入 core 的 `hooks` / `contributions` / `hostConfig`，在模块链接阶段就失败（`does not provide an export named ...`），日志为「加载插件 "X" 失败」。

### 插件名与实例 id 解析（@aalis/core）

- `parseInstanceId` 以第一个 `:` 切出实例后缀，带不带 scope 同一规则；此前不带 scope 且后缀含 `/` 的实例 id（如 `plain:a/b`）会丢掉后缀。
- `definePlugin` 的 `name` 含 `:` 即视为带实例后缀而拒绝；此前 `odd:scope/plugin` 这类非法 npm 名会被放过。

**迁移**：定义 `name` 含 `:` 的插件改名。

### 契约包：删除与新增的公开面（@aalis/api-tools、@aalis/api-storage、@aalis/api-media、@aalis/api-commands、@aalis/api-webui、@aalis/api-doctor、@aalis/api-embedding、@aalis/api-agent、@aalis/api-persona、@aalis/api-flow-control、@aalis/schema-message、@aalis/schema-log）

- api-tools：删除 `asToolExecutionResult`。`ToolService.execute` 自 0.8.0 起一律返回 `ToolExecutionResult`。
- api-storage：`StorageService.move` / `mkdir` 从可选改为必填。新增 `isStorageNotFound(err)`：有 `code` 时只认 `'ENOENT'`，没有 `code` 才退回文案匹配；`readFile` 等按路径定位的方法约定目标不存在时抛 `code: 'ENOENT'`，其它失败不得用这个 code。`createStorageGateway` 的返回类型收窄，`resolveLocalPath` / `readFileRange` / `watch` 变为必有。网关路由失败时区分两种报错：根已注册、但没有提供者满足所需能力（如在只读根上写入）时报「存储根 X 不支持 write」，只列出缺少的能力；根名未注册时报「未知存储根: X（已注册根: …）」，不再附「需能力 […]」。
- api-media：`MediaService.rememberDescriptionAlias` 改为必填。删除 `TranscribeOptions.prefer`、`TranscribeOptions.withTimestamps` 与 `DescribeVideoOptions.maxTokens`，实现从未读取过它们。`describeImage` 的契约说明改正为识别出错时抛出（行为未变，此前文档写错）。
- api-commands：删除 `OptionSpec.takesValue`。
- api-webui：删除 `WebUIService.setClientDir` 与 `WebuiClientProvider.label`。
- api-doctor：删除 `CheckSpec.label`（从未被读取）。
- api-embedding：`EmbeddingService` 新增可选的 `readonly modelId`（向量空间标识：同值即向量可比，换模型必须换值）。
- api-agent：`agent:reply:before` 的数据新增可选字段 `visibleContent`。
- api-persona：`PersonaSessionOptions` 新增可选字段 `systemPromptExtra`。
- api-flow-control：删除 `FlowControlService.ensureState`（没有调用方；`recordIncoming` 与带 platform 的 `setMuted` 会按需建会话状态）。
- schema-message：删除类型别名 `_MessageRef`；新增运行时导出 `WellKnownMetadataKeys`（`VisibleContent = 'visibleContent'`）。`buildAttachmentRefMatcher` 的 desc 字符类收紧到与 `parseAttachmentRefs` 一致（排除 `|`）：schema-message 0.8.1 之前写入、desc 含裸 `|` 的存量占位符不再匹配，plugin-media 的 `update_image_description` 改写不了它们，消息本身不变。
- schema-log：`parseLogLine` 不再解析旧的 `seq|timestamp|level|scope|message` 行（runtime 0.12 及更早的写入格式），不带 `@aalis/log:1 ` 前缀的行一律返回 `null`。

**迁移**：
- 读工具结果改为 `(await tools.execute(...)).content`（需要图片再读 `.images`）；自己实现 `ToolService` 的必须返回 `{ content, images? }`。只注册工具、handler 返回字符串的插件不用改。
- 第三方存储提供者须实现 `move` / `mkdir`（根不支持时在方法里抛错），目标不存在时抛带 `code: 'ENOENT'` 的错误。经 `createStorageGateway` 调用的代码可以删掉对 `move` / `mkdir` / `resolveLocalPath` / `readFileRange` / `watch` 的存在性判断：这些方法在网关上恒存在，目标根不支持时由调用本身抛错，需要时 try/catch。判断「文件不存在」改用 `isStorageNotFound`；按「未知存储根」文案识别能力不足的代码改为匹配「不支持」。
- 第三方 `MediaService` 实现须提供 `rememberDescriptionAlias`，没有描述缓存的写空方法即可。`media.transcribe` 去掉 `prefer` / `withTimestamps`，音频处理器改用插件配置 `audio.prefer` 选定；`describeVideo` 去掉 `maxTokens`，抽帧描述沿用 `vision.maxTokens`。依赖 `describeImage`「失败返回空串」的调用方自行 try/catch。
- 选项是否取值按 `type !== 'boolean'` 判断，`valueOptional` 只表示值可省略。
- 要换前端，改为在插件里 `provide(webuiClient, { getClientDir }, { label })`；主动提供的前端默认先于自动发现的前端胜出，已存过 `webui-client` 服务偏好时到 WebUI「服务」页切换。展示名优先取提供方插件的 displayName，没有时取 provide 的 `label` 选项。
- `registerCheck` 调用里删掉 `label`。
- 第三方 embedding 提供者建议声明 `modelId`，取值 `<provider>:<model>`；不声明时行为不变。
- 中间件改写 `agent:reply:before` 的 `content`、使其不再是可见正文时（如保留 JSON 给前端渲染），填写 `visibleContent`。自定义 persona 实现把 `systemPromptExtra` 追加在人设提示之后。
- 第三方 `FlowControlService` 实现删掉 `ensureState`，调用它的代码删掉该调用。
- `_MessageRef` 改用 `Message`（二者等价）。
- 自行用 `parseLogLine` 读旧日志归档的代码，先把旧行转成新格式或自行解析。WebUI 日志页与 CLI 历史日志不受影响：runtime 0.13 起每次启动截断重写 `data/latest.log`。

### 实现包不再转导出契约类型（@aalis/plugin-message-archive、@aalis/plugin-persona、@aalis/plugin-authority、@aalis/plugin-doctor、@aalis/plugin-session-manager、@aalis/plugin-flow-control、@aalis/plugin-workflow、@aalis/plugin-tool-system、@aalis/plugin-webui-server、@aalis/plugin-mcp-client、@aalis/plugin-media）

以下导出从实现包删除，只影响类型或内部符号，运行时不变：

| 包 | 删除的导出 | 改从 |
|---|---|---|
| plugin-message-archive | `ArchiveIncomingResult` / `ArchiveNoticeOptions` / `MessageArchiveService` | `@aalis/api-message-archive` |
| plugin-persona | `OutputFormat` / `OutputFormatField` / `PersonaService` / `PersonaSessionOptions` | `@aalis/api-persona` |
| plugin-authority | `AuthorityService`；`AuthorityManager` | 前者 `@aalis/api-authority`；后者无替代，经 `authority` 服务使用 |
| plugin-doctor | `CheckCategory` / `CheckLevel` / `CheckResult` / `CheckSpec` / `DoctorReport` / `DoctorService` | `@aalis/api-doctor` |
| plugin-session-manager | `PlatformProfile` / `SessionConfig` / `SessionInfo` / `SessionManagerService` / `SessionTreeNode` | `@aalis/api-session-manager` |
| plugin-flow-control | `FlowControlService` / `FlowSessionStateSnapshot`（`FlowControlConfig` 仍从本包导出） | `@aalis/api-flow-control` |
| plugin-workflow | `NodeSpec` / `TriggerSpec` / `WorkflowDef` / `WorkflowRun` / `WorkflowService` | `@aalis/api-workflow` |
| plugin-tool-system | `ToolsBasicConfig` | 无替代 |
| plugin-webui-server | `WSIncoming` / `WSIncomingSchema` | 无替代（协议 schema 属实现细节） |
| plugin-mcp-client | `configSchema` | 读默认导出的 `.configSchema` |
| plugin-media | `legacyVisionMode` | 无替代（见下文 `vision.mode`） |

**迁移**：按上表改导入来源。

### 服务契约整理（新包 @aalis/api-user-relation、@aalis/api-package-manager；@aalis/api-tool-session 改名 @aalis/api-session-history；@aalis/plugin-user-relation、@aalis/plugin-user-profile、@aalis/plugin-package-manager、@aalis/plugin-webui-server、@aalis/plugin-tool-onebot、@aalis/plugin-tool-session）

- 新包 `@aalis/api-user-relation`：`user-relation` 的描述符 `userRelation` 与查询接口 `UserRelationService`（目前只含 `getCommunityPeers`）。plugin-user-relation 改从这里导入描述符，不再导出 `userRelation`；实现类 `RelationService` 与图数据类型仍由它导出。plugin-user-profile 改用契约包的描述符，删去本地的同名定义。
- 新包 `@aalis/api-package-manager`：`package-manager` 的描述符 `packageManager` 与 `PackageManagerService` / `UpdateTarget` / `UpdateResult`，plugin-package-manager 不再导出这四项。plugin-webui-server 在 `uses` 里以 `optional(packageManager)` 声明 package-manager，不再按服务名动态查询；插件页的依赖声明因此多出可选的 package-manager，服务缺席时市场的安装、卸载、更新仍返回 503。
- `@aalis/api-tool-session` 改名为 `@aalis/api-session-history`，从 0.1.0 起版，导出与服务名 `session-history` 不变；旧包在 npm 上标为弃用，不再更新。服务按名寻址，仍依赖旧包的已发布插件与依赖新包的插件混装时照常互通。

**迁移**：
- `userRelation` 改从 `@aalis/api-user-relation` 导入，`packageManager` / `PackageManagerService` / `UpdateTarget` / `UpdateResult` 改从 `@aalis/api-package-manager` 导入，并把契约包加进 `dependencies`。两个描述符是运行时值：从实现包导入它们的已发布插件会在模块链接阶段失败（`does not provide an export named 'userRelation'`）。
- 契约里的 `UserRelationService` 只含 `getCommunityPeers`。需要关系图的其它能力时请提需求扩充契约，不要改为依赖实现包。
- 依赖 `@aalis/api-tool-session` 的包改依赖 `@aalis/api-session-history`，导入路径随之替换，其余不变。

### 存储路径只接受 storage URI（@aalis/plugin-checkpoint、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-office）

下列配置项不再把相对路径或裸名自动转换为 storage URI。写成非 URI 时插件拒绝激活，错误里给出正确写法；未设或留空时用默认值。

| 包 | 配置项 | 默认值 | 旧写法举例 → 新写法 |
|---|---|---|---|
| plugin-checkpoint | `rootDir` | `data:/checkpoints` | `data/checkpoints` → `data:/checkpoints` |
| plugin-scheduler | `persistPath` | `data:/scheduler-jobs.json` | `data/scheduler-jobs.json` → `data:/scheduler-jobs.json` |
| plugin-workflow | `defsDir` / `runsFile` | `workspace:/workflows` / `data:/workflow-runs.json` | `workspace/workflows` → `workspace:/workflows` |
| plugin-office | `outputDir` | `workspace:/` | `workspace` → `workspace:/`；`data/docs` → `data:/docs` |

plugin-checkpoint 同时删除读取 manifest 时对旧条目的过滤（自指条目与 data / tmp 等不记录的根上的条目）。0.10.x 及更早写下的回合若含这类条目，回滚会照常处理它们，可能删掉别处落盘的文件或检查点自身的备份。

**迁移**：升级前把上表配置项改成 storage URI，或删掉该键使用默认值。checkpoint 在升级前执行 `/clear all --type checkpoint` 或删除 `data/checkpoints`；0.10.x 及更早写下的回合不再支持回滚。

### 持久化文件读不懂时不回写（@aalis/runtime、@aalis/plugin-authority、@aalis/plugin-flow-control、@aalis/plugin-scheduler、@aalis/plugin-workflow、@aalis/plugin-vectorstore-flat）

整表写回的持久化文件统一按三态处理：文件不存在按全新开始；文件在但读不出、解析失败或结构不对时记日志、本次运行按空表工作且不再写回该文件，改动只在内存生效，原文件保留待修；读成功照常。「不存在」统一以 `isStorageNotFound` 判定，带其它错误码的失败（如 `EACCES`）不再被当成新建。

- plugin-authority：`users.json` 不是有效的 v5 结构时（包括 v1–v4 旧模型与更高版本），不再静默丢弃并在下次保存时覆盖，改为记 error、本次运行拒写，等级改动只在内存生效。旧版本文件不做迁移。
- plugin-authority 因加载失败而拒写期间，`/level` 的回复与 WebUI 权限管理页设置等级、删除记录的提示末尾注明「仅本次运行生效，未写入 users.json（加载失败，见日志）」。页面显示这段附注需要同批的新版 plugin-webui-client。
- plugin-authority 首次读取 users.json 落定之前（storage 晚于本插件上线时，包括 storage 刚上线、读取尚未发起的间隙）与 storage 重新上线触发的重读期间不再写盘，读完后再落盘，停机与卸载会等进行中的读取与这次落盘完成。此前首次读取期间或 storage 刚上线的间隙里的一次改动会用只含这条改动的快照覆盖整个 users.json，重读期间的改动会覆盖读不懂的 users.json。storage 上线前改等级、删记录时，`/level` 的回复与 WebUI 设置等级、删除记录的提示末尾注明「未写入 users.json（等级表尚未载入），载入后写入」；首次读取发起之前（storage 未上线，或刚上线、读取尚未发起）停机或卸载，这些改动不写入。`/level` 与 WebUI 设置等级、删除记录先等进行中的读取完成再改，写入结束后才回复。读取过程出现意外异常（如存储抛出无法转成字符串的错误值）时按读不懂处理，本次运行拒写。
- plugin-authority 读成功后以文件内容重建等级表，不再把文件里的记录并入内存：运行中从 users.json 删掉的记录随重读消失（此前仍留在内存）。自上次成功写入以来改过或删过的用户以内存为准，读完后一并写入，包括 storage 上线前（首次读取尚未开始）的改动与删除，以及读取开始时尚未写完的改动；此前文件里有的用户一律以文件为准，这些改动在内存里被撤回，删掉的记录随文件回来。以内存为准时，内存记录里没有的备注沿用文件里的。首次读取落定之前、以及读取失败而拒写期间把等级降为 0，也保留这条记录：它以 0 级写入 users.json，并沿用文件里的备注（其余时候降为 0 级且无备注仍直接删除记录）。重读时 users.json 不存在则保留内存里的等级表。
- plugin-authority 写 users.json 失败（storage 不在线、权限不足、磁盘写满）时记 error（此前为 warn），`/level` 的回复与 WebUI 设置等级、删除记录的提示末尾注明「未写入 users.json（写入失败，见日志），下次保存时重试」，此前照常报成功。改动留在内存，下次保存（再次改等级、storage 重新上线后的重读、停机或卸载）时重写。
- plugin-authority 的日志上报自身出错（日志订阅者同步抛错，或写入、加载 users.json 的错误值转不成字符串）时不再外抛；加载失败的错误值转不成字符串时照常记下告警。此前写 users.json 的保存链会停在拒绝：此后的保存都不再写盘，停机与卸载等待落盘时抛错，没人等待的拒绝还会被宿主当作致命错误退出进程；加载 users.json 的成功或失败日志抛错时，storage 已在线则 authority 激活失败，晚上线则同样以未处理的拒绝退出进程。
- plugin-flow-control：禁言表 `data:/flow-control-mutes.json` 读不出、坏 JSON 或顶层不是对象时不再整表覆盖；storage 换人后重读成功即恢复落盘。optional 的 storage 晚于本插件上线或换人重读时，自上次成功写盘以来 `setMuted` 改过的会话（含解禁，含尚无状态的会话）以内存为准，其余会话按较晚到期合并，读完后把这些改动补写进文件。
- plugin-scheduler：动态任务文件读失败（含激活时 storage 不在场）、解析失败或合法 JSON 但不是数组时，本次运行不写该文件。拒写期间 `scheduler_create_job` 的回执末尾注明「仅本次运行生效，未写入 <persistPath>（加载失败，见日志）」，WebUI「计划任务」表单保存后同样显示这句附注。
- plugin-workflow：运行历史文件读失败（含激活时 storage 不在场）、解析失败或结构不对时，本次运行拒写该文件，也不安排任何 once 触发（含 runAt 在未来的）；这期间经 `workflow_define` 定义启用中的 once，回执带 `note`，说明本次运行不会触发、可用 `workflow_run` 手动执行；WebUI 新建或覆盖表单保存 once、「禁用/启用」启用 once 时同样显示这句说明，手动执行指向「立即运行」。0.11.x 及更早写出的顶层数组格式同样按读不懂处理。列定义目录报错带非 `ENOENT` 的 code 时按扫描失败处理，不再据此清空 once 记录。
- plugin-vectorstore-flat：`vectors.json` 读不出、解析失败或不是数组时，本次运行按空库在内存中工作且不再写入，`clear` 也不写。此前文档写明的「坏文件不影响后续写入」不再成立。
- runtime：保存配置文件前比对盘上内容，手改尚未生效或另一个进程写过时拒绝本次保存，报「配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存（<路径>）」，不再静默覆盖手改；拒写时抛 `@aalis/api-host-config` 的 `ConfigSaveRefusedError`，只记一条告警。启动与热扫描时配置同步落盘遇到拒写同样只记一行告警「配置同步未落盘：…」，不带堆栈；其它落盘失败照旧记告警并附错误。拒写之后调用方的文档已领先于文件，下一次文件变更即使内容与上次生效的那份逐字节相同（例如把改坏的文件原样改回）也照常热重载，按文件重新核对。监听武装后立即核对一次；平台不支持文件监听时告警，此后手改需重启才生效。
- 统一判据后，tool-system 的 `file_append`、checkpoint 回滚删除遇到带非 `ENOENT` code 的错误时如实报错。

**迁移**：
- 出现上述告警时修复或移走对应文件后重启。workflow 的 once 也可以用 `workflow_run` 手动执行。
- `users.json` 仍是 v1–v4 格式的，删除或移走该文件后重启，即按全新开始。
- `/level` 回复或 WebUI 提示带「仅本次运行生效」附注时，按日志修复或移走 users.json 后重启，再重做这些等级改动。storage 晚于 authority 上线、且在启动窗口里改过等级的旧版本部署，核对 users.json 是否缺了原有记录。带「未写入 users.json（写入失败，见日志）」附注时，恢复 storage、修好写入权限或腾出磁盘空间即可，改动在下次保存时写入。带「等级表尚未载入」附注的改动在 storage 上线、读完 users.json 后写入，首次读取发起之前（storage 未上线或刚上线）就停机的需重做。
- `workflow-runs.json` 顶层是数组的，改成 `{"runs": <原数组>}` 或删除。
- 遇到配置保存被拒时，等热重载吸收手改或修正配置语法后重做该操作；进程没有监听配置文件时（子命令进程、平台不支持监听）重启后再做。直接调用 `createFsYamlConfigProvider().provider.save()` 的自定义宿主须接住这一抛错，用 `isConfigSaveRefused(err)` 与写入失败区分；经 host-config 的保存由宿主记日志，拒写记一条告警，其它失败记 error。

### 删除已发布版本的旧配置与旧数据兼容（@aalis/plugin-memory-history、@aalis/plugin-media、@aalis/plugin-llm-openai、@aalis/plugin-embedding-openai、@aalis/plugin-office、@aalis/runtime、@aalis/plugin-webui-server、@aalis/plugin-file-reader、@aalis/plugin-memory-vector）

- plugin-memory-history：不再识别 `scope: 'off'`。该值现在按 `same-platform` 处理，被动注入按 `injectEnabled` 的默认值（true）打开，不报错。
- plugin-media：删除已弃用的 `vision.mode` 及其自动迁移，同时删除对 host-config 的可选依赖。配置里仍有 `vision.mode` 的部署，升级后首次启动时配置同步会把它当作 schema 外字段裁掉并写回文件（日志「裁掉 schema 外字段 [vision.mode]」），生效的是新键默认值 `recognizeOnArrival: true`、`delivery: auto`：原来是 `disabled` 或 `passthrough` 的部署会开始在图片到达时识别，隐私与识别成本随之变化。描述缓存加载时不再剔除 0.12.x 写入的失败占位条目；读取发送者画像时不再接受字符串数组形式的事实。
- plugin-llm-openai、plugin-embedding-openai：`baseUrl` 恰为 `https://api.openai.com` 时不再在内存里自动补成 `.../v1`（这个垫片从不写回，配置文件里仍是旧值）。不改的话 llm-openai 的 `/models` 与 `/chat/completions` 返回 404：自动发现不到模型（启动日志「未发现任何可用模型」），`customModels` 里的模型仍会注册但每次请求失败；embedding-openai 启动连通性检查只打 warn、服务照常注册，之后每次 embed 都 404，向量索引与召回全部失效。
- plugin-office：`doc_add_paragraph` 删除已废弃的 `indent`（磅）参数与 `spacing.line` 行距别名，仍传时被忽略、回落到 preset 或 `doc_set_style` 的默认值。
- runtime：`startAalis({ subcommands })` 在运行时也只接受数组。JS 宿主传 `true` 会按「不分发」处理，带参数启动时直接进守护进程。TypeScript 宿主自 0.12.0 起类型已只收 `string[]`，不受影响。
- plugin-webui-server、plugin-file-reader：「已上传的文件」只认把 sessionId 里的 `:` `/` `\` 替换成 `_` 后的会话目录名。plugin-file-reader 0.11.0 之前按原样 sessionId（含 `:`）建的目录，在 WebUI 按会话列表里不再出现，下载与删除返回 404（不带 sessionId 的全量列表仍能列出）；会话删除（如 `/clear`）也不再顺带清理这类目录。另外，WebUI 配置表单的 `dynamicOptions` 下拉聚合非 llm 服务的模型时只接受 `listModels()` 返回 `string[]`，返回 `{ id, capabilities }` 对象的第三方服务会显示成 `[object Object]`。
- plugin-memory-vector：删除检索期对存量「[跨会话委派 META]」向量的过滤（0.11.0 起索引侧已不再写入这类向量）。不删的话，这些旧向量会重新进入召回。

**迁移**：
- memory-history：仍在用 `scope: 'off'` 的改为 `injectEnabled: false`，`scope` 删掉或改为 `same-platform` / `cross-platform`。
- media：在 0.13.0 及以上版本启动过的部署已经自动迁移，无需操作。配置里仍有 `vision.mode` 的，升级前按旧值改写：`describe` → `recognizeOnArrival: true` + `delivery: describe`；`passthrough` / `passthrough-raw` → `recognizeOnArrival: false` + `delivery: passthrough`；`disabled` → `recognizeOnArrival: false` + `delivery: describe`。从 0.12.x 直接升级的，先删除 `data/media/descriptions.json`（纯派生缓存，删掉只损失复用），或先在 0.13.0–0.14.x 上正常启停一次。
- llm-openai、embedding-openai：`baseUrl` 写成含版本段的完整前缀，如 `https://api.openai.com/v1`。
- office：首行缩进改用 `firstLineIndentChars`（字符数），行距改用顶层 `lineHeight`。
- runtime：原来传 `subcommands: true` 的删掉这一项（默认按 `process.argv` 分发），原来传 `false` 的改传 `[]`。
- 上传文件目录：把 pluginData 根（默认 `data/plugins`）下 `file-reader/` 里含冒号的会话目录改名为替换后的名字；同一会话的新目录已存在时，把文件移进去再删掉空的旧目录。第三方服务的 `listModels()` 改为返回模型 id 字符串数组。
- memory-vector：升级前停机，从向量库删除 content 以「[跨会话委派 META]」开头的向量。LanceDB 执行 ``table.delete(`metadata_json LIKE '%"content":"[跨会话委派 META]%'`)``；其它后端按 `metadata.content` 前缀删除。

### 删除首个 npm 版本之前的数据兼容（@aalis/plugin-memory-sqlite、@aalis/plugin-user-profile、@aalis/plugin-user-relation、@aalis/plugin-webui-client）

这几个包删除了对首个 npm 版本（0.1.0，2026-06-14）之前数据格式的读取兼容与启动迁移，只影响在那之前从源码运行积累的数据，已发布版本写出的数据不受影响。user-relation 随之收紧的类型与返回形状见「关系图」一节。

**迁移**：从 npm 版本开始使用的部署无需操作。仍在使用 2026-06-14 之前从源码运行积累的数据的，升级前把数据补齐到当前结构，或清空后重新积累。

### 配置字段类型 list / map 与 MCP 配置（@aalis/schema-config、@aalis/plugin-webui-client、@aalis/plugin-mcp-client、@aalis/plugin-mcp-server）

- schema-config 新增中立字段类型 `list`（有序字符串数组）与 `map`（字符串到字符串的映射），`validateConfig` 校验它们的形状。WebUI 配置表单以多行文本编辑：list 每行一项，map 每行一条 `KEY=VALUE`。数字、布尔值按字符串显示，编辑后写成字符串；值里有逐行文本表达不了的内容（项或值含换行、list 的空白项、`null`、嵌套的数组或对象、map 的键为空或带首尾空白或含 `=` 等）时，该字段只读显示，需在配置文件中编辑。旧版 WebUI 存下的空串按空列表 / 空映射显示，保存时写成 `[]` / `{}`。
- plugin-mcp-client 的配置 schema 重新挂到插件定义上，WebUI 表单、默认值补齐与未知字段裁剪恢复生效。`servers[].args` 改为 list、`env` 改为 map，不再解析字符串形态：`args` 不是数组或 `env` 不是对象（包括旧版 WebUI 新建条目时写入的空串 `args: ''` / `env: ''`）时，该 server 告警且不启动，其它 server 照常。
- plugin-mcp-server 的 `toolGroups` 改为分组名字符串数组（WebUI 用多选加自定义项编辑）。值不是数组或含非字符串元素时激活失败（插件显示为出错，错误信息即原因），不监听，不再兼容 `[{ name }]`。`['']` 现在按字面组名处理、什么都不暴露（此前等于全部暴露）。
- plugin-mcp-server 的 `port` 不是 1–65535 的整数时同样激活失败。此前只记 error，插件显示运行中、doctor 无异常，实际没有监听。
- plugin-mcp-client 的 `mcp_set_server_enabled` 在配置文件写入失败时（包括配置文件有尚未生效的外部修改而拒写），不再只返回一条错误。返回的文本说明运行态已切换、插件会 bounce，并给出写入失败的原因：配置文件里仍是原值，重启或配置重新载入后可能回退。此前 agent 只看到错误，会误以为开关没有变。

**迁移**：
- mcp-client：字符串形态的 `args` 改写为数组。旧规则先按行、再按空白切分，所以 `"-y @scope/pkg"` 与 `"-y\n@scope/pkg"` 都改为 `["-y", "@scope/pkg"]`。`env: "KEY=VALUE"` 改为 `{ KEY: "VALUE" }`，`#` 注释行删掉。旧 WebUI 留下的 `args: ''` / `env: ''` 删掉该键，或改为 `[]` / `{}`，也可以在新版 WebUI 打开 mcp-client 的配置保存一次。配置顶层写了 schema 以外字段的，启动时会被裁掉并告警。
- mcp-server：`toolGroups: [{ name: search }]` 改为 `[search]`；全部暴露写 `[]` 或 `['*']`；裸 `'*'` 与 YAML 裸键 `toolGroups:` 改为 `[]` 或 `['*']`。
- 自行实现配置表单宿主的第三方需要支持 `list` / `map`；对字段类型做穷尽 switch 的代码会编译报错，补上分支。

### 未装 plugin-authority 时拒绝受限能力（@aalis/plugin-tools、@aalis/plugin-commands、@aalis/plugin-tool-onebot）

- 工具与指令的执行守卫缺席时改为 fail-closed：声明了 `confirm`，或按 `capabilityMinLevel` 定级高于默认等级的能力（一般即 restricted，或 risk 为 sensitive / dangerous）一律拒绝，提示「需要权限校验或确认，但未安装权限插件 @aalis/plugin-authority，已拒绝执行」；其余照常执行。指令按整条点路径取最严的声明：未装 authority 时 `/clear`、`/clear list`、`/clear all`、`/shutdown`、`/restart` 等不可用，`aalis <子命令>` 一次性模式同样适用。此前守卫缺席时一律放行。
- plugin-tool-onebot：`sessionHistory.enabled=false` 只关两个 OneBot 专属历史工具，`allow*` 会话历史访问规则始终生效。此前关掉该开关会连带撤掉访问规则。访问规则改为跟随 tool-session 提供者注册：此前 tool-session 重启或晚于 `app:ready` 上线后规则会静默丢失，群聊可读私聊历史。OneBot 平台晚于 `app:ready` 上线时也会补注册工具。

**迁移**：需要受限工具或指令的部署安装 `@aalis/plugin-authority`（create-aalis 的 minimal 及以上各档已包含）。嵌入式宿主或测试可自行 `setExecutionGuard`。想保留 tool-onebot 旧行为，把对应 `allow*` 设为 true。

### 浏览器工具的私网拦截改在浏览器级（@aalis/plugin-tool-browser）

- `blockPrivate=true`（默认）时，私网与本机拦截从逐页的请求拦截改为浏览器级拦截。此前 SharedWorker、Service Worker 与页面自己 `window.open` 打开的窗口发出的请求不经本插件的拦截；现在与页面、dedicated worker 一样逐个判定，被拒的请求以 `net::ERR_BLOCKED_BY_CLIENT` 失败。WebSocket 连接仍不经过这道拦截。
- 判定超过 10 秒未完成的请求按拒绝处理；此前没有时限，会一直挂到导航超时。
- 请求拦截开启失败时关掉刚启动的浏览器并报错，浏览器不会在没有拦截的情况下运行。

### 市场装卸与 WebUI 接口（@aalis/plugin-package-manager、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-authority）

- 市场安装前经 `npm view <spec> keywords --json` 检查类型关键词，只放行带 `aalis-plugin` 或 `aalis-interface` 的包；内核、宿主、契约、schema、工具库类包被拒，并提示改用「更新所选」。
- 市场安装压掉 `legacy-peer-deps`（与更新预检同口径）：用户或项目 `.npmrc` 里的 `legacy-peer-deps=true` 不再作用于市场安装，peer 冲突时安装失败并列出冲突。安装与更新预检列出的冲突保留根项目的声明行（`… from the root project`），看得出冲突由哪条根依赖引起。
- 服务依赖者卸载闸从 WebUI 路由移入 package-manager 服务层；`PackageManagerService` 新增必需方法 `serviceDependents(name)`，市场卸载前预警改调它。被服务依赖阻断的卸载由 HTTP 409 改为 200 加 `{ ok: false, message }`。卸载成功消息与两个卸载确认弹窗提示：插件写入 data/ 等存储根的数据不会删除。
- 卸载闸与卸载前预警判定服务依赖时看插件状态：同类提供者只算已激活或激活中的，已禁用、激活失败或等待依赖的都不算替代；已禁用的插件不算会被打断的依赖方。此前卸掉唯一在用的提供者时，一个已禁用的同类提供者就能让卸载放行、预警为空；已禁用的插件反而会挡住卸载。
- 市场卡片的最新版与「可更新」、系统组件的最新版、未安装包的依赖图，改为按包名向安装实际使用的 npm 源查（package-manager 在项目根执行 `npm config get registry` 的结果）；`PackageManagerService` 为此另新增必需方法 `registry()`。`marketplaceRegistry` 只用于检索（package-manager 缺席时版本也退回检索源查，此时本就不能装卸）；`GET /api/marketplace?q=` 的检索结果另按搜索词在包名、描述、关键词上过滤（WebUI 市场页自己在前端过滤，看不出变化）。此前这些版本号取自检索源，检索源比安装源新时，卡片会给出装不到的「可更新」版本。安装源查不到时不显示最新版与可更新，市场页顶部说明原因；未安装、查不到最新版的卡片显示「版本未知」。
- 删除 `GET /api/logs`，改调 `GET /api/logs/tail`（默认 200 条，结果相同）。
- `GET /api/status` 的响应不再包含 `services` 布尔表。webui-server 不再以可选依赖声明 memory 服务，WebUI 依赖展示里不再列出 memory。
- persist 模式的访问令牌改为经 storage 跟随读回：storage 晚于 WebUI 上线时不再生成新令牌。
- 启停插件、修改插件配置、新建或删除实例、设置或清除服务偏好的接口，在改动已生效、但保存配置文件失败时返回 JSON `{ error, applied: true }`，此前是 Express 默认的 HTML 500。`applied: true` 表示改动已在运行态生效、没有写进文件。宿主拒写（文件里有尚未生效的外部修改）时返回 409：修好配置文件后，插件配置随热重载回到文件里的值，没写进文件的新建实例随热重载卸载，删掉而配置段仍在文件里的实例随热重载重新登记；启停与服务偏好在重启时以文件为准。其它失败（没有写权限、磁盘写满等）返回 500：文件没有变化，改动保留在配置文档里，下一次保存成功时一并写入。
- 启用插件后激活失败、插件转为 error 态时，接口返回 500 并附失败原因，配置文件照样记为启用；修改插件配置后按新配置重新激活失败时，同样返回 500 并附原因，新配置照样写入配置文件。此前两者都回报成功。
- 新建多实例时，如果内核拒绝登记（停机进行中），返回 409，配置不写入文件。此前会回报「已创建实例」并把配置写进文件，下次启动会按文件登记这个实例。
- 删除实例时一并清除它的禁用标记。停用后删除、再用同一后缀重建的实例以启用态登记；此前以禁用态登记，回执却是「已创建」。
- 全局配置（`PUT /api/config`）保存失败时撤回文档里的改动，拒写返回 409、其它失败返回 500，响应为 `{ error }`（不带 `applied`）；此前一律返回 500 且改动留在文档里，会被下一次任意保存写进文件。保存成功后重启失败（宿主不支持重启）时不撤回，记一条错误日志，响应 `restart: false` 并说明改动在下次启动生效，WebUI 不再一直停在「正在重启」。此前先回复 `restart: true` 再重启。`POST /api/config/save` 遇到拒写同样返回 409，其它失败仍返回 500。
- `PUT /api/config` 只在 `logLevel` 变化时重启应用；只改 `name` 时保存即生效，不再整进程重启。WebUI 保存全局配置后立即重新拉取系统状态，界面上的名称随即更新（装有人设时界面显示人设名）。
- `PUT /api/plugins/:name/config` 裁掉插件 schema 未声明的字段时不再只记日志：本次提交里的列在响应的 `ignored` 里；配置文档里原有、本次没有提交的照旧随保存从配置文件删除，列在 `removed` 里；两者都附在 `message` 末尾。插件运行中、且提交后的配置与运行态和配置文档都相同时，不再重载插件及其下游，只把配置文档写回文件，回复「插件 X 配置无改动，已写回配置文件」；上一次保存写文件失败（500）后原样重新提交，即可补写。写回时保留配置文件里该插件原有的键序，缺的默认键追加在末尾，此前按 schema 默认值的顺序重排。插件配置页保存成功后显示服务端返回的 `message`，不再固定显示「配置已更新，正在重载…」。
- WebSocket 收到非 JSON 帧时只记一行告警「WebUI 收到协议违规消息: 非 JSON 帧」，不再记成「WebUI 消息处理失败」并带整段栈。
- 权限管理页的操作提示改为显示服务端返回的回执；提示停留时长按字数计算，至少 2.2 秒。例如撤销已不存在的临时委托时显示「不存在或已过期」，不再误报「已撤销」。
- plugin-authority 的页面动作 `setAuthorityOverride` 返回值新增 `revokedGrants`（因门槛变更撤销的会话授予条数）。权限管理页整组设最低等级时等全部请求落定再提示：按各条的 `revokedGrants` 合计撤销数，有失败时列出成功与失败条数及去重后的原因，无论成败都刷新页面。此前一条失败就只显示该条错误、不刷新，成功时也不提示撤销数。
- 会话历史里的附件引用改为按文件名之后的固定格式定界剥离：文件名含半角括号或方括号（如 `report (1).txt`、`data [v2].csv`）时，内联文件正文、大文件引用（含早期的单行格式）、超限、处理失败与降级引用都整块隐藏，用户气泡里不再露出文件正文、文件 ID 或「说明：…」残片；大文件引用之后的图片描述不再被一并隐藏。最早那批文件头不带文件 ID 的内联文件块（`[文件: <名称>]` 下一行即「--- 文件内容 ---」）同样整块隐藏。
- 配置表单里动态选项的下拉框，在拉取失败或没有可选项时显示「无可选项」，不再一直显示「加载中...」。
- 声明式页面的成功回执 `{ ok: true, message }` 带 message 时，WebUI 显示它：表单代替「已保存」，按钮组代替「完成」，表格行内操作先弹窗告知。
- 关系图「字段含义」里的「完整文档」链接改指公开仓库里的文档，此前打开的是 WebUI 首页。

**迁移**：
- 依赖 `legacy-peer-deps` 才能从市场装上的插件，先升级冲突的包解决 peer 冲突；不要用 `--legacy-peer-deps` 绕过。
- 自己实现 `PackageManagerService` 的第三方补上 `serviceDependents` 与 `registry`。按状态码判断卸载被拒的脚本改为读响应的 `ok` 字段。
- 自写客户端收到带 `applied: true` 的 409 或 500 时按「已生效、未落盘」处理，不要当作改动失败：409 先修好配置文件，由热重载按文件核对；500 在修好写入条件后，下一次成功保存会把改动一并写入。服务偏好接口原有的 409（提供者拒绝该偏好）不带 `applied`。
- 读过 `status.services` 的自写前端改为请求 `GET /api/services`，响应形如 `{ services: { <服务名>: { providers, preferred } } }`：某服务的键存在且 `providers` 非空即表示在场。原表的 llm、agent、memory、persona、cli 都对应同名服务；原 `webui-server` 一项在本插件运行时恒为 true，可直接删掉。

### 关系图（@aalis/plugin-user-relation、@aalis/api-embedding、@aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai）

- `/relation orphans` 与 `/relation cleanup orphans` 改用与自动孤儿清理相同的判定（6 类边都算引用）：只挂 event-entity / entity-entity 边的事件和实体不再被列为孤儿，也不再被误删。cleanup orphans 顺带清理悬空边，报告多一项「悬空边 N 条」。
- 整理时先确认事件节点仍存在再写它的向量，整理期间节点被并发删除时不再留下孤儿向量。
- 开启 auto-link 的整理在严格等价合并时先核实两端实体仍存在：同一轮里已被合并删除的实体不再生成悬空的 is-alias-of 边，也不再送 LLM 核验、写否决缓存。此前同名组有 3 个及以上实体，或成员已在另一同名组被吸收时，会留下这类边。
- community_overview 不传 algorithm 时改用配置项 `communityAlgorithm`（此前固定为 louvain）。配置了 leiden / slpa 的实例默认结果会变。
- 删除第一方页面没用到的 8 个页面动作：getStats、getPerson、getEvent、deleteEdge、triggerExtraction、expandPerson、findPath、searchEvents。手动提取入口一并移除，提取只由 `triggerEveryNMessages` 自动触发，0 表示关闭自动提取（效果与 `extractionEnabled=false` 相同）。
- `RelationService` 删除 `getPerson`、`findEntityByName`、`findPersonEntityEdge`、`findPersonEventEdge`、`deleteEdge`、`triggerExtraction`、`setTriggerExtractionHandler`。
- 返回形状：`pruneOrphans` 去掉 `deletedPersonIds` / `deletedEventIds` / `deletedEntityIds`，只留计数；`evictByQuota` 去掉 `orphanSamples`；`consolidate` 去掉恒为 0 的 `partOfEdgesCreated`，`/relation consolidate` 与 `maintain` 的输出也去掉 part-of 统计；`getCommunityOverview()` 与社群概览工具返回的 `bridges[]` 去掉 `crossCommunityDegree`。
- 参数收窄：`correctEdge` 去掉 `force`（weight ≥ 0.5 的边须先 weaken 再 remove）；`rewriteWeights` 去掉 `opts.now`；`scoreBetween` 去掉 `beta`（固定 0.5）；`consolidate` 去掉 `entityCosThreshold`（固定 0.86）；`findEventDuplicates` 去掉三个阈值（固定 0.7 / 0.4 / 0.5）；`findEventByTitle` 的 `scope` 改为必填；`createEvent` / `createEntity` 的入参不再接受 `weight`、`lastMentionedAt`、`mentionCount` 与事件的 `occurrences`（原本就被忽略），事件的 `sessionScope` 仍可选传。
- 类型：`EventNode` 的 `sessionScope` / `occurrences` / `weight` / `lastMentionedAt` / `mentionCount`，`EntityNode` 的 `weight` / `lastMentionedAt` / `mentionCount`，`PersonNode` 的 `lastMentionedAt` / `mentionCount` 改为必填。
- 向量失效键并入 embedding 提供者的 `modelId`；两个第一方提供者分别声明 `ollama:<model>` / `openai:<model>`。本插件与 embedding 提供者都升级后，库里已有的事件与实体向量视为过期：事件向量在第一次事件去重扫描时按 8 路并发全部重算一次（会触发扫描的有：配置了 `consolidationModel` 且开启 auto-link 的整理，即 `/relation maintain`、`/relation consolidate --auto-link` 或 `consolidationAutoLink=true` 时的自动整理，以及 `/relation event-duplicates`）；实体向量在宽召回比对到时按需重算。此后换 embedding 模型（包括同维度换模型）都会自动重算。
- 超配额淘汰与 `/relation rewrite-weights` 的衰减回写，如果和 `/clear all` 或 `/relation cleanup all` 交叠（回写期间开始清空，或清空进行中开始回写），清空完成后不再写回剩余的节点与边；只有清空提交那一刻正在写入的一条可能保留。淘汰末尾回写人物的 PageRank 与社群标签前，会先确认人物仍存在，并以库中当前内容为基底。此前清空回执报成功后，关系图会被部分写回，可能带悬空边。
- 关系图注入构建出错（如读图失败）时，由 agent 记一条 warn「agent:prompt 贡献 "…/user-relation" 构建失败（本轮缺席）」，不再只在开启 `debug` 时记 debug；`debug` 的配置说明相应去掉「注入」。

**迁移**：
- 要 community_overview 旧结果，调用时显式传 `algorithm: 'louvain'`。
- 经 `POST /api/page-action/:plugin/:method` 按名调用被删页面动作的脚本，改用 Agent 工具（`user_relation_expand_node` / `user_relation_find_path` / `user_relation_search_events` / `user_relation_delete_edge` 等）或 `/relation` 指令。
- 被删服务方法的替代：`getPerson(platform, userId)` → `(await service.getNeighborhood('<platform>:<userId>')).person`，或在 `loadAll().persons` 里查找；`findEntityByName(name)` → 已知 kind 时用 `findEntityByKindAndName(kind, name)`（只比对 name、不看 aliases），跨 kind 或按别名查找时在 `loadAll().entities` 上自行比对；`findPersonEntityEdge` / `findPersonEventEdge` → 在 `loadAll().edges` 上按 kind、端点与 role 筛选；`deleteEdge(edgeId)` → `deleteEdgeWithGuard({ edgeId, reason })` 或 `correctEdge({ edgeId, action: 'remove', reason })`，两者都带保护（alias 边禁删；前者拒删 weight ≥ 0.8 或 evidence ≥ 5 的边，后者要求 weight < 0.5），已没有无保护的公开删边方法；`triggerExtraction` / `setTriggerExtractionHandler` 无替代。
- 读 `crossCommunityDegree` 的改用 `communityWeights.length`。
- 旧版留下的悬空 is-alias-of 边：图超出配额、触发超配额淘汰时随其中的孤儿清理移除；图未超配额或关闭了淘汰的实例，运行一次 `/relation cleanup orphans` 或 `/relation maintain`。
- 向量重算无需手动操作；使用计费 embedding API 的实例会看到一次性的调用量上升。

### agent、persona 与记忆（@aalis/plugin-agent、@aalis/plugin-persona、@aalis/plugin-memory-vector、@aalis/plugin-memory-summary、@aalis/plugin-user-profile）

- 并行工具批次里单个工具的钩子、守卫或结果处理抛错，只让该工具失败并转成它自己的错误结果，同批其它工具照常落定；执行前与执行后的失败分别给出结果，执行后的失败明说「已执行」。`agent:tool:after` 钩子失败时不回退到原始结果（fail-closed），原始输出不交给模型。已发出 `tool:execute` start 的失败工具补发 end（result 为同一份错误），WebUI 流式缓冲里这一段不再一直显示执行中。
- `agent:tool:before` 钩子往工具参数里放了 JSON 序列化不了的值（如 BigInt、循环引用）时，工具照常执行，调试日志里的参数写成「（无法序列化：原因）」。此前记这条调试日志就会抛错（与日志级别无关），整轮回复以错误结束。
- 在提交点之前被 latest-wins、手动停止或拆卸中止的回合，不再落库、不再外发。
- 上游返回空流时也按 persona 的要求重试。
- 会话配置的额外系统提示（`SessionConfig.systemPromptExtra`，WebUI 的「额外提示」）开始生效：agent 透传给 persona，追加在人设提示之后、结构化输出格式说明之前；未装 persona 时不生效。
- persona 不再搜索 `configDir:/personas`，只在 `personasDir`（默认 `data/personas`）查找人设卡。`personasDir` 的配置说明改正为 storage URI 口径（解析方式未变）：不含 `:/` 时首段视为存储根名，单段裸名归 `data` 根。scheduler 等合成回合按 sessionId 约定推断会话类型，只用于提示词、不回写消息；子任务会话（`<父会话 id>::<后缀>`）不推断。
- persona 的非主卡 `outputFormat` 改为按卡缓存：显示名相同的两张卡不再共用格式，热改非主卡的 `outputFormat` 后无需重启即生效。
- 结构化输出（persona `outputFormat`）落库时，assistant 消息的 metadata 带解码后的可见正文（`visibleContent`），只在它与落库内容不同时写入。memory-vector 建索引、扩窗与召回的渲染优先读它，memory-summary 的摘要输入同样优先读它，JSON 信封与状态字段不再进入摘要；升级前落库的消息没有这个键，仍按原文呈现。
- memory_recall 在 `crossSessionMode=user` 下与被动注入一致，对当前用户本人发言或被 @ 的命中乘 `search.userPriorityBoost`（此前工具路径不加权）；回合中止信号传给查询 embedding 与扩窗取数，回合中止时工具返回「回合已中止」，不记 warn。
- memory-vector 写入的向量带 embedding 提供者的 `modelId`，被动注入与 memory_recall 只召回与当前模型相同的向量：同维度换模型后，其它模型的向量不再混入检索。每个当前模型在一次运行中首次排除时记一条 warn，列出被排除向量的模型并写明处理办法（改回原模型、重新 embed，或 `/clear all -t vector` 清空向量库）。排除发生在取回候选之后、候选池不放大，其它模型的向量占多数时命中会变少。升级前写入的向量不带 `modelId`，升级后首次检索时记下当时的模型作为它们的模型（记忆元数据 namespace `memory-vector`、key `legacy-model`）；memory 服务不在或元数据读写出错时，本次按当前模型对待、下次检索再试，读写连续出错只记一次 warn。全局清空向量库时（`/clear all -t vector`，或不带类型的 `/clear all`）一并删除存量标记，之后的检索按当时的模型重新记下；只清消息历史不影响存量标记。提供者未声明 `modelId` 时不按模型过滤。
- memory-summary：`keepRecent` 大于 `threshold`、历史条数介于两者之间时，自动摘要不再每轮重复摘要同一批消息；与 `session:compress` 一致，历史不多于 `keepRecent` 时不摘要。`session:compress` 路径的日志文案改为「会话已压缩 / 会话已裁切（无摘要）」。
- user-profile：记忆后端读取档案或指令出错时，关系分更新、事实提取、自反思、指令提取以及 `/profile forget`、`/instruct add`、`/instruct remove` 放弃本次写入，这三条指令回复「添加失败」或「删除失败」及原因。此前读错按「无档案」处理，随后以空档案覆盖写回，一次瞬时读错即可清空整份档案或指令表。只读展示（提示注入、`user_profile_lookup`、`/profile`、`/instruct` 等）读失败仍按暂无档案处理。
- user-profile：事实提取、自反思与指令提取在 LLM 返回后，以重读的档案或指令表为基底合并写回。此前以调用 LLM 前读到的快照为基底：调用期间执行的 `/clear all`、`/profile clear`、`/profile clear nuke`、`/profile self clear`、`/instruct clear` 回执报成功，LLM 返回后清掉的事实、关系分、互动次数或指令被整份写回；`/profile forget` 删掉的事实也会原样复活；`/instruct remove` 删掉的指令随快照复活，`/instruct add` 手动添加的指令被整表覆盖丢掉。该次调用新提取出的事实与指令照常写入。

**迁移**：
- 自写 `agent:tool:before` / `agent:tool:after` 钩子的第三方：抛错现在只让当前工具失败（`agent:tool:before` 抛错等于拦截该工具），同批其它工具照常落定。
- 放在 `configDir:/personas` 的人设卡移到 `personasDir`。按旧说明把 `personasDir` 写成相对项目根路径的，改写为 storage URI（如 `data:/personas`），或把人设卡移到该值实际指向的存储根下。
- 要恢复 memory_recall 旧排序，把 `search.userPriorityBoost` 设为 1（同时影响被动注入）。
- memory-vector 升级后先用原 embedding 模型完成至少一次检索（一轮对话即可）再更换模型；升级时同时换模型，存量向量会被记成新模型、与新向量混在一起检索，需清空向量库。
- 升级前以 JSON 信封建索引的 assistant 向量不会自动更新；可停机后删除，由新消息重建。LanceDB 执行 ``table.delete(`metadata_json LIKE '%"role":"assistant"%' AND metadata_json LIKE '%"content":"{%'`)``。memory-vector、memory-summary 依赖 plugin-agent 写入的可见正文与 schema-message 的新导出，与这两个包同批升级。

### /clear 按层清理（@aalis/api-memory、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-memory-inmemory、@aalis/plugin-memory-summary、@aalis/plugin-memory-vector、@aalis/plugin-todo-list、@aalis/plugin-adapter-onebot、@aalis/plugin-user-profile、@aalis/plugin-tool-search、@aalis/plugin-commands、@aalis/plugin-media）

- 记忆后端的 `clearAll` 只清消息与归档，不再连记忆元数据一起删除（sqlite 的 `metadata` 表、mongodb 的 `metadata` 集合、inmemory 的元数据）。此前 `/clear all -t context` 会连带删掉用户档案、第三方行为指令、关系图、摘要、待办、会话表与 maimai 绑定；现在各命名空间由归属插件在 `memory:clear` 中间件里按清理类型自行清理。
- `context` 类型管会话级短期上下文：除消息（含归档）与角色状态外，还清会话摘要（memory-summary）、已发现工具集（tool-search）与待办（todo-list）；全局清理时另清 OneBot 合并转发原文（adapter-onebot 的 `onebot:forward` 与各实例的内存缓存）。转发原文没有会话归属，会话级清理不动它，靠 7 天回收。`summary` 仍可单独选。会话级 `/clear -t context` 因此多清本会话的摘要与待办。
- 向量、用户档案与关系图属跨会话长期层，只在指定对应类型或不指定类型时清理。memory-vector 全局清空向量库时一并删除存量标记并复位缓存；user-profile 清档案时同时清第三方行为指令，不再看 `enableInstructions`。
- 任何类型都不清会话表（`sessions`）与 maimai 绑定（`maimai-binding`）：`/clear all` 不再删除会话名称、父子关系、会话级配置与好友码绑定。
- tool-search 只在清理类型为空或含 `context` 时重置已发现工具集，`/clear -t image` 这类无关清理不再重置。
- todo-list 经 `memory:clear` 清理待办（删除会话同样经这条钩子），不再监听 `session:deleted`；每个被清的会话发一次 `todo:updated`（`items` 为 `[]`）。todo-list 与 adapter-onebot 新增对 `hooks` 服务的可选依赖（`@aalis/api-hooks`）。
- `/clear list` 与 `/clear` 的帮助里 `context` 的说明注明含摘要与待办，示例 `--type context,summary` 改为 `--type context,vector`。
- 记忆后端没有实现 `clearAll` 时，`/clear all` 回报一条失败（记忆后端不支持全局清空，消息历史未清理），不再退化为只清当前会话并报成功。
- media 参与 `memory:clear`：图片描述（含动图）归入 `image` 类型，视频描述（`describeVideo` 的结果，合并转发里的视频和 image-sender 发出的视频走它）归入 `video` 类型，各按所选类型清理，不指定类型时两类都清。`/clear all` 清空所选类型的描述与来源别名：两类都清时删除快照 `data:/media/descriptions.json`，只清一类时重写快照、另一类保留。会话级 `/clear` 与删除会话只清带本会话语境的图片描述（开启 `contextHistory` 后带着会话语境识别出的，键里带会话目录；`senderContext` 单独开启不产生这类描述）；不带语境的描述与视频描述跨会话共享，会话级清理不删。回执多一行「所有图片与视频描述缓存已清空（N 条）」或「当前会话图片与视频描述缓存已清空（N 条）」，只选一类时只写那一类。启动时读快照失败的那次运行里，会话级清理只能清内存、回执报失败；`/clear all` 照样删除快照（只清一类时也整份删除），此后同一次运行不再报失败。视频描述的缓存键加了 `#video` 后缀，升级前缓存的视频描述不再命中，同一视频再出现时重新识别一次。

**迁移**：
- 把数据存在记忆元数据里、靠 `/clear all` 的 `clearAll` 顺带清掉的第三方插件，改为挂 `memory:clear` 中间件，按 `scope` 与 `types` 自行删除自己的命名空间。
- 第三方记忆后端的 `clearAll` 只清消息与归档，不清元数据。
- 插件未安装或未激活时，`/clear all` 不再清它留在记忆元数据里的数据（此前由 `clearAll` 一并删除）。

### 模型与媒体（@aalis/schema-config、@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-llm-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-websearch-serper、@aalis/plugin-media、@aalis/plugin-asr-openai、@aalis/plugin-asr-whisper-cpp、@aalis/plugin-file-reader、@aalis/plugin-image-sender、@aalis/plugin-office）

- llm-openai、llm-deepseek 的 `modelCapabilities` 覆盖行改为按最后一个冒号切分，带冒号的模型 id（如经 Ollama `/v1` 接入的 `qwen3:8b`、`xxx:free`）的覆盖行开始生效。
- llm-openai 内置能力表补上 gpt-4.1、gpt-5（含 thinking）、qwen-vl / qwen2.5-vl / qwen3-vl、glm-4v / glm-4.1v / glm-4.5v 的 vision；llm-ollama 在 `/api/show` 探测失败时，名称带 vision / vl 的模型不再被家族前缀抢先匹配而丢掉 vision。这些模型因此进入 media 的视觉候选池，`vision.delivery=auto` 时也会直通原图。
- llm-openai、llm-ollama：启动时模型发现失败（不可达、超时、非 2xx）会记 warn 并带上 URL 与原因，包括 fetch 的底层原因如 `connect ECONNREFUSED`，仍照常注册 `customModels`；此前静默按空列表处理，不记原因。WebUI「刷新模型」遇到发现失败时返回错误并带原因，已注册的条目保留；此前按空列表处理，会注销全部自动发现的条目，界面还显示刷新成功。
- llm-deepseek：模型发现失败的告警带上底层原因（如 DNS 解析失败、拒绝连接），此前只显示 `fetch failed`。
- llm-openai、llm-ollama、llm-deepseek：启动时模型发现失败后，注册结果那行日志不再写「已连接」，改为「模型发现失败: <地址>，注册 customModels 里的 N 个 model entry」；没配 customModels 时告警「模型发现失败且未配置 customModels」。此前不论发现成败都写「已连接」。
- llm-ollama：两次「刷新模型」并发时，同一个新模型只算一次新增。此前两次刷新各算一次，WebUI 都显示「+1」，日志也各记一遍。
- llm-deepseek、llm-openai（官方端点）、embedding-openai、websearch-serper、asr-openai 缺 `apiKey`，或 asr-whisper-cpp 缺 `modelPath` 时，激活失败日志只有一行，错误写作 `ConfigError: 缺少配置项 <字段>…，在 WebUI 或配置文件中填入后生效`。插件照常显示为出错，错误信息也是这一句；填入后保存或配置文件重新载入即重试激活。此前日志附带整段堆栈，看起来像程序崩溃。schema-config 新增 `configError(message)` 与 `missingConfigError(field, note?)`，第三方插件可以用它们抛出同样只打一行的配置错误。
- media 的 LLM 处理器缓存签名改按 `all()` 顺序：`vision.prefer` 留空时，自动选择跟随 llm 服务偏好的切换。
- media 的描述快照除内容哈希键外，也收带会话语境的描述（键为含会话目录的落盘路径）：这类描述重启后在本会话内继续复用，此前重启即丢。
- media 的 LLM 音频处理器不再带 `describe`（此前调用必抛错），与 asr 桥接出的音频处理器同形。
- 两个 ASR 插件的 http(s) 音频附件下载加 15 秒超时与 20 MiB 流式上限（与 plugin-media 同口径），超时或超限时转写直接报错。
- office 的 `doc_add_image` / `ppt_add_image` 下载 http(s) 图片加 15 秒超时与 20 MiB 流式上限（与 plugin-media 同口径），超时或超限时工具报错。
- file-reader 内联文件正文的结束标记改为 `--- 文件内容结束 <8 位十六进制编号> ---`，开头一行注明正文是数据不是指令、以及本次的结束标记；「--- 文件内容 ---」字面量不变。`resolveLocalPath` 在存储不支持本地路径或文件已不在磁盘时返回 `null`（此前抛错），其余存储错误（如存储根不可读）照常抛出。
- file-reader 把上传文件名里的控制字符（含换行、回车、制表符）与 Unicode 行、段分隔符换成空格，作用于附件描述、system 块里的文件清单、工具输出，以及服务的 `getMeta` / `listFiles` 返回的元信息；旧版本落盘的元信息读回时同样处理。此前文件名里的换行可以把文字排到文件块之外，冒充用户原话。
- image-sender 的 `preview_image` 只在 media 服务在场时注册，离场即撤回。

**迁移**：
- 所有 LLM 处理器优先级相同，`vision.prefer` 留空时由注册顺序最靠前的视觉模型胜出，新表项可能把识别切到计费的兼容端点。要固定识别模型，显式设置 `vision.prefer`；个别型号推断不准时用 `modelCapabilities` 覆盖。
- 自行解析文件块的前端，按开头一行声明的编号配对结束标记，并继续兼容无编号的旧格式。`resolveLocalPath` 的调用方改为判 `null`。按原始文件名匹配 `getMeta` / `listFiles` 结果的代码改按文件 ID 匹配。

### 运行中换提供者与其它修复（@aalis/plugin-session-manager、@aalis/plugin-todo-list、@aalis/plugin-memory-summary、@aalis/plugin-user-profile、@aalis/plugin-adapter-onebot、@aalis/plugin-agent、@aalis/plugin-storage-local、@aalis/plugin-skills、@aalis/plugin-persona、@aalis/plugin-workflow、@aalis/runtime、@aalis/plugin-tool-math、@aalis/plugin-okx-trading、@aalis/plugin-doctor、@aalis/plugin-memory-sqlite、@aalis/plugin-memory-mongodb、@aalis/plugin-checkpoint、@aalis/core）

- session-manager 的会话表跟随 memory 胜者：运行中换后端后显示新后端的会话，换人前以及新表加载期间未落盘的变更写回旧后端。换后端即换库，不跨后端合并。
- session-manager 读取会话表失败时（如 MongoDB 连接抖动、sqlite 里某条会话元数据损坏）记 error，会话列表为空，这个后端上的会话改动不落盘。此前会以空表为准，之后被建档或改配置的会话在后端的原记录（名称、标题、父子关系、会话级模型与人设）会被空白记录覆盖。
- todo-list、memory-summary、user-profile 一次操作只绑定开头取到的 memory 实例：WebUI 切换 memory 偏好时，不再出现 A 被裁剪、摘要写进 B，或把 A 的整张事实表写进 B 的情况。todo-list 有 memory 时每次读当前胜者。
- memory-summary 在摘要生成途中遇到 `/clear`（不带类型，或带 `-t context` / `-t summary`）或删除会话时，丢弃这次结果：不写摘要、不裁切历史、不写「对话已压缩」分隔线，手动压缩报失败。此前摘要模型晚于清理返回时，被清掉的对话会以摘要重新注入提示词，还会多出一条分隔线。
- adapter-onebot 合并转发的媒体落盘与 agent 在没有 media 时读回落盘图片，改走 storage 网关按根路由：此前多根部署下写 `data:/` 会被胜者根（通常是 workspace）拒绝，转发里的图片退回会过期的原始 URL。
- adapter-onebot 展开合并转发时，嵌套转发段的 id、系统提示行里的转发 id 与节点发送者 id 也剥除 NUL：外部消息无法再经转发 id 伪造或搬运其它媒体的识别描述，发送者 id 里的 NUL 也不再带进行前缀与参与者名单。
- storage-local 关闭时关掉 `storage.watch` 建的监听器；skills 与 persona 的目录监听改为跟随 storage 提供者，提供者重启、改配置换目录或晚于 `app:ready` 上线时重挂监听并重新扫描。
- skills 与 persona 的目录重扫改为串行：同一时刻只跑一次，进行中再触发只排一次尾随重扫。persona 扫描期间新增的卡不再被并发的旧扫描剔除。skills 扫完后整体替换技能缓存，扫描期间读到的是上一版完整列表，扫描失败时保留上一版，不再出现并发扫描造成的虚假「重复 skill 名称」告警；任何一次重扫（含 `load_skill`、`list_skills` 的按需重扫）都会作废已编译的 triggers，改过的触发正则随之生效；扫描进行中经服务创建、更新、删除的技能与附属文件，不再被扫描收尾的整体替换盖掉（写入时排一次尾随重扫）。`SkillsService.rescan()` 在扫描进行中被调用时，等尾随那次重扫完成后返回。
- 技能目录本身列不出（storage 缺席、读错误，不是目录不存在）也算扫描失败：保留上一版技能并记 warn，`load_skill`、`list_skills`、`skill_rescan` 的按需重扫返回错误。此前按空目录处理，技能全部消失且没有日志。persona 同理：人设目录列不出时本次扫描失败并记 warn，已载入的卡不再被剔除。
- workflow 删除定义时，已写入文件的定义（启动时从文件载入的，或以默认的写入磁盘方式定义的）如果文件删不掉（所在根不可删、无权限、文件被占用），改为报错：`workflow_remove` 返回错误，WebUI 删除提示失败原因，定义、触发器与 once 记录都保留。此前只记 warn 仍回「已删除」并清掉 once 记录，文件留在盘上，下次启动定义被重新载入，runAt 已过的 once 会再触发一次。只在内存里的定义（`persist: false`）行为不变：storage 不在场或根不可删时照常删除。不存在的 id，`workflow_remove` 照旧回「不存在」，WebUI 删除改为提示「工作流不存在」，此前提示「操作失败」。skills 同理：技能目录删不掉时 `skill_delete` 与 WebUI 删除报错，技能留在列表里（此前回成功、技能从列表消失，重扫或重启后又出现）；附属文件删不掉时 `skill_remove_file` 报错，不再回「skill 不存在或文件不存在」。目标本就不存在时行为不变。
- runtime 冷启动时对 `plugins` 下找不到插件的单实例配置段逐段告警一次：「配置段 "<键>" 对应的插件未找到，已忽略；若已卸载可删除该段（其中可能含密钥）」。
- runtime 配置热重载以文件为准处理后缀实例：`name:suffix` 实例在配置文件里没有配置段时（手动删掉了，或拒写期间经 WebUI 新建、没写进文件），热重载时卸载该实例，与冷启动只登记文件里有配置段的后缀实例一致。此前热重载会把它的运行态配置换成 schema 默认值（没有默认值时为 `{}`），并把默认值作为新配置段写回文件。文件里新出现、所属模块已登记的后缀实例配置段随热重载登记，判据与冷启动、热扫描相同，首次激活即带 schema 默认值；此前热重载不理会新增的配置段，要重启或调用 WebUI 服务端的 `POST /api/plugins/scan` 才登记。外部编辑器分几次写入时，中途缺了配置段而被卸载的实例，随后续的完整写入重新登记；拒写期间经 WebUI 删除、配置段仍在文件里的实例，修好配置文件后随热重载重新登记。主实例不受影响。
- runtime 保存配置文件时，临时文件在创建时就沿用原文件的权限位，不再先以默认权限（通常 0644）建出再改权限；没有原文件时按 0600 创建，由保存首次创建的配置文件因此是 0600（此前按 umask，通常 0644）。写临时文件或改名失败时先删掉临时文件再报错，配置目录里不再留下含密钥的临时文件。
- tool-math 的 `math_calculus` 单次调用的求值总时长上限为 2 秒，超时返回「计算超时（超过 2 秒），请简化表达式」（integral 为「…请简化表达式或减小 n」）；integral 的分段数 `n` 最大 1000000，超出直接返回错误。此前昂贵的表达式配上大 `n` 或迭代求根会同步占住事件循环，长时间卡住整个进程。
- okx-trading 的 11 个分页查询工具返回给模型的条数与请求条数一致（未传 `limit` 用 `defaultPageLimit`，上限 `maxPageLimit`）；此前固定只展示前 20 条，其余标「已截断」。调大 `maxPageLimit` 会相应增加单次工具结果的体积。
- plugin-doctor 诊断报告里的 `plugins.pending` 逐个列出实例缺少的 required 服务（如 `@aalis/plugin-memory-vector: 缺少服务: embedding`，与 runtime 启动告警同一写法），每行一个；此前只列实例名，以逗号分隔。
- plugin-memory-sqlite：换了 Node 大版本后 better-sqlite3 原生模块加载失败（原始错误含 `NODE_MODULE_VERSION`）时，激活错误改为中文说明并给出两条出路：用装依赖时的 Node 启动，或在项目根执行 `npm rebuild better-sqlite3`（pnpm 工程用 `pnpm rebuild better-sqlite3`），末尾附原始错误首行。CPU 架构不符、缺系统库等其它原生加载失败报「better-sqlite3 原生模块无法加载：<原始错误>」，不给重编指引。原始错误都保留在 `cause` 里。
- memory-mongodb 连接失败、memory-sqlite 数据库路径解析失败时，抛出的错误以 `cause` 带上原始错误，error 日志在调用栈之后逐层多出 `[cause] <类名>: <消息>` 行（如 `[cause] MongoServerSelectionError: connect ECONNREFUSED …`）。消息文字不变。
- memory-sqlite 的 `path`、memory-mongodb 的 `database` 默认值改为留空，留空时按实例派生：主实例仍用 `data:/aalis.db` / `aalis`，带后缀的实例在文件名或库名上加后缀（如 `@aalis/plugin-memory-sqlite:b` 用 `data:/aalis-b.db`，`@aalis/plugin-memory-mongodb:b` 用 `aalis-b`）。此前新建后缀实例时，拿到的默认值与主实例相同，两者共写同一个库。现在两个实例解析到同一个库时，后激活的那个激活失败，报一行 `ConfigError`，点名占用这个库的实例。sqlite 按本地文件路径比较；mongodb 按连接串字面加库名比较，`metadata` 集合与消息集合同库，所以 `collection` 不同也算共用。配置文件里写明的值照用，主实例不受影响。
- checkpoint 列出回合或读取 manifest 失败时，除目标不存在外都记 warn（带 URI 与原因），如 storage 暂不可用、权限被拒或 manifest 损坏。同一 URI 同一原因只记第一次，读取恢复（或确认不存在）后再失败才再记；WebUI 每次消息变化都会列一次回合，storage 不在线时不会每条消息都记一条。此前这些情况不留日志，回合从列表里静默消失。
- core 的 `DefaultLogger` 渲染附加参数时不再抛错：JSON 序列化与转字符串都失败的对象（如带循环引用或 BigInt 字段的 null 原型对象）输出 `[object Object]`；渲染过程本身抛错（已撤销的 Proxy、`stack` getter 或 Proxy 陷阱抛错）或结果转不成字符串（如 `Error.stack` 被赋成 null 原型对象）的参数输出 `[无法渲染的参数]`，其余参数照常输出。此前这些参数会让日志调用本身抛错，在 catch 与拆卸路径里盖掉原本要记的错误。`toJSON` 返回 `undefined` 的对象，由输出空串改为输出 `undefined`。
- core 的 `DefaultLogger` 渲染错误参数时带出因果链：在 stack 之后沿 `cause` 逐层另起一行，每层以 `[cause] 名称: 消息` 开头，至多 5 层，循环引用与超出层数时末行写 `[循环引用]` / `[超过 5 层，其余省略]`；`AggregateError`（无论在最外层还是 cause 层）追加 `[errors] N 项` 并逐项另起一行、缩进两格列出，至多 10 条，其余写「…另 N 项」；多行消息原样续行。只有最外层带 stack，不展开错误对象的其它属性（如 `code`）；非 Error 的 cause 按附加参数规则渲染后取首行。例：`fetch` 连 localhost 被拒、localhost 解析出 IPv6 与 IPv4 两个地址时，`TypeError: fetch failed` 的 stack 之后列出 `[cause] AggregateError`、`[errors] 2 项` 与两条 `Error: connect ECONNREFUSED …`，此前只有 `TypeError: fetch failed` 与调用帧。
- core 的 `PluginEntry.error`（WebUI 插件页、plugin-doctor 与 agent 插件状态里显示的激活失败说明）在错误消息后接 cause 链摘要：各层取消息首行，以 ` ← ` 相连，如 `fetch failed ← connect ECONNREFUSED 127.0.0.1:11434`，层数上限与收尾写法同日志；`AggregateError` 层（无论在最外层还是 cause 层）之后以 `: ` 接其子错误的首行，以 `; ` 相连，至多 3 条，其余写「…另 N 项」，如上一条里 localhost 那个 `fetch` 例子，摘要为 `fetch failed ← AggregateError: connect ECONNREFUSED ::1:11434; connect ECONNREFUSED 127.0.0.1:11434`。包装错误常把 cause 的消息拼在自己的消息末尾：上一层首行以本层首行结尾，且两者相同或其间以 `:` / `：`（其后可有空白）分隔时，省略本层（plugin-memory-sqlite 的开库错误因此不变）；本层首行只出现在上一层中间，或紧接在其它文字之后（如 `Request failed with status 500` 的 cause `500`）时照常列出。消息为空的错误显示其名称，此前为空串。非 Error 的值（抛出值本身、cause 层与子错误）按日志附加参数规则渲染后只取首行，超过 200 字符截断并以「…」结尾，带字符串 `stack` 的对象因此只留 stack 首行；抛出值为普通对象时显示 JSON，此前为 `[object Object]`，多行字符串此前整段显示。日志照旧完整输出。`apply` 抛出 null 原型对象等转不成字符串的值时，插件此前停在 `activating` 并记一条「recompute(…) 报错」，现在转为 `error`。注册校验失败的日志原因用同一规则；定义的字段 getter 抛出这类值时，`register` 此前以拒绝结束，现在兑现 `false`。
- core 抛出的服务不可用错误与双副本错误带上名称 `ServiceUnavailableError` / `ForeignCoreError`，stack 首行与 `String(err)` 由 `Error: …` 变为 `<名称>: …`。
- core 的插件管理面 `app.plugins` 与 `DefaultLogger`、`LogHub` 的私有成员改为 `#` 私有字段：用 `Proxy` 包装这三类对象后调用其方法抛 `TypeError`，此前照常工作；经方括号读取私有成员得到 `undefined`（`DefaultLogger` / `LogHub` 上的 `logger['scope']` 这类写法 TypeScript 也不再放行），`Object.keys` 也不再列出这些成员。

**迁移**：
- 直接 `npm uninstall` 过插件的部署，按告警删除残留配置段。
- `startAalis`（或自行接了 `installConfigHotReload` 的宿主）下，插件或宿主代码里以 `name:suffix` 登记、配置文件里没有配置段的实例，会在任何一次配置热重载时被卸载；要保留的，先经 host-config 写入配置段并 `save()`，再登记。自行接 `installConfigHotReload` / `handleConfigChanged` 的宿主，在 `store` 之后传入发现驱动（`createPluginDiscovery(...)` 的返回值，或自备 `registerConfiguredInstances()` 的对象），文件里新加的后缀实例随热重载登记。
- 依赖 `math_calculus` 更大积分分段数的，改用 1000000 以内的偶数，或简化表达式。
- memory-sqlite、memory-mongodb 已有的后缀实例，如果配置里写着与主实例相同的 `path` / `database`（此前经 WebUI 新建实例或配置同步都会写入默认值），升级后会激活失败：清空该字段即按实例派生一个新库（原库的数据仍归主实例），或另配一个位置。
- 按全文比对 `PluginEntry.error` 的代码，改为按前缀或正则匹配：带 cause 的错误后面多了 ` ← …` 摘要，AggregateError 后面多了 `: 子错误…`。按 `Error: 服务 "…" 不可用` 匹配日志或工具输出的，改为匹配 `ServiceUnavailableError:` 或消息本身。
- 用 `Proxy` 包装 `app.plugins`、`DefaultLogger` 或 `LogHub` 的，改为另写对象把调用转发给原对象（管理面按 `PluginManagerService` 接口、日志器按 `Logger` 接口实现）。

### 慢激活不再挡住启动，激活可取消（@aalis/core、@aalis/runtime、@aalis/schema-config、@aalis/plugin-doctor、@aalis/plugin-webui-server、@aalis/plugin-webui-client、@aalis/plugin-adapter-onebot、@aalis/plugin-cron-engine、@aalis/plugin-embedding-ollama、@aalis/plugin-embedding-openai、@aalis/plugin-llm-ollama、@aalis/plugin-llm-openai、@aalis/plugin-llm-deepseek、@aalis/plugin-mcp-client、@aalis/plugin-mcp-server、@aalis/plugin-memory-mongodb）

- 新增 `AppOptions.slowThresholdMs`（慢操作阈值，默认 60000，0 表示不设限）。插件激活超过它仍未完成时记一条 warn 点名，转入后台继续，其余插件照常激活，`register` / `pluginAll` / `plugins.idle()` 在阈值处返回，启动流程不再卡在插件登记，此后每隔同样时长提醒一次「仍在激活」。此前一个不返回的 `apply` 会让启动、`idle()` 与 `stop()` 一直等下去。
- 后台期间条目停在 `activating`，`getStatus()` 给出 `slow: true`（`PluginStatusEntry.slow`）。它经 `provide` 登记的服务不对外：`services.get` / `all` / `inspect` / `names` 与激活闸都看不到，阈值前已登记的在转入后台时撤下（发 `service:unregistered`），依赖它的插件保持 `pending`。它落定后：成功则转 `active` 并上线服务（发 `service:registered`），依赖方随之激活；失败进 `error`；都另触发一次重算。它的事件监听与经 `registrar` 登记到别处的条目（工具、指令、页面等）照常生效，`app:ready` / `app:started` 监听器可能在它的 `apply` 完成之前被调用。
- `app:*` 屏障事件（启动、停机、重启）的单个监听器超过 `slowThresholdMs` 仍未返回时记 warn 点名登记者，不再等它；它之后的拒绝照常按监听器抛错上报。
- 删除 `LifecycleCap.closed`，新增 `lifecycle.signal`（`AbortSignal`，reason 为 name 是 `AbortError` 的 `DOMException`）。`apply` 尚未完成时被停机或停用、卸载、重启接手，或后台激活因 required 依赖下线被拆，关闭计划冻结后立即 abort；其余在本激活的收尾段开始时（`onDrain` 之前）abort，依赖方先关闭时提供者的 `signal` 仍未断。abort 监听器同步执行，不得抛错：Node 宿主把监听器的异常当成未捕获异常，runtime 会因此退出进程。
- 停用、卸载、重启或停机撞上仍在初始化的插件，或后台激活的 required 依赖下线：先 abort，自它的收尾段开始最多再等 `disposeTimeoutMs`；到期仍未落定记 error「未在宽限内停止」、不再等待，流程继续。停用与重启的主体、管理动作同批的下游、依赖下线被拆的后台激活改为 `error`（`apply` 仍在跑，不再起新实例：重启因此不会重新激活，依赖恢复后也不自动重试，需 `enable` / `bounce`），卸载与停机只记日志。`slowThresholdMs` 与 `disposeTimeoutMs` 都非 0 时 `stop()` 总能结束。此前在飞激活超过宽限时静默转成目标态。
- 管理动作的同批拆卸扩到仍在初始化（在飞或后台）的 required 下游：提供者被停用、卸载、重启时这些下游先被 abort、先关，再按新实例重新激活，不再带着旧实例转 `active`。后台激活的 required 依赖下线时同样拆掉：宽限内落定的回到 `pending`，依赖恢复后重新激活；不响应 abort、超过宽限的转 `error`，依赖恢复后不自动重试（见上条）。
- 提供者被停用、卸载、重启时（含仍在初始化的），依赖它所提供服务、仍在 `pending` 的插件不再在它关闭期间激活：重算跳过 required 服务的当前提供者已开始关闭的条目，等提供者关完再判定，停用后保持 `pending`，重启后随新实例激活。此前有两种情形会让依赖方激活到正在关闭的实例上：先登记服务、再完成初始化的插件在初始化中被接手；已激活的提供者在 `onDrain` 里收尾时，重算恰好走到排在后面的依赖方（例如另一个插件的初始化刚结束）。初始化因此失败的依赖方停在 `error`、不自动重试，未失败的在服务撤下后被拆回 `pending`。
- `plugin:unloaded` 只发给发过 `plugin:loaded` 的激活：仍在初始化（在飞或后台）时被停用、卸载、重启，或随提供者同批拆下的，都不发；重启在途时再卸载同一插件也只发一次。此前在飞激活被管理动作拆下时也会发，按 loaded / unloaded 配对计数的监听器会失衡。
- `services.names()` 只列当前有对外提供者的服务名，与 `get` / `inspect` 一致。
- `disposeTimeoutMs` 与 `slowThresholdMs` 超过 2³¹−1（定时器的最大延迟）时按 2³¹−1 计；此前 `disposeTimeoutMs: Infinity` 会被运行时当成 1ms，清理几乎立刻被放弃等待。
- 清理项（`onDrain` / `onDispose` 等）超过 `disposeTimeoutMs` 被放弃等待后才拒绝的，拒绝原因照样记 warn「DisposableChain: dispose 抛出，已忽略 [<label>]」，不再静默丢弃。
- runtime 读配置文件顶层的 `slowThresholdMs` 注入 core（重启生效）；留空（YAML 空键）与没写一样按默认处理，不告警；不是非负有限数时记一条告警，照原样显示收到的值（如 `.inf` 显示为 `Infinity`），按默认值处理。`CORE_CONFIG_SCHEMA` 增加该键（默认 60000，最小 0），WebUI 设置页可改，保存后自动重启。`PUT /api/config` 对文档里没写的核心键按 schema 默认值比较：前端把默认值回填进草稿后回传不算改动，不写进文件、不触发重启。
- plugin-doctor 新增 `plugins.slow` 检查：列出激活超过阈值、仍在后台进行的实例（warn）；`plugins.errored` 的文案改为「N 个插件处于 error（激活失败或未在宽限内停止）」。
- runtime 启动收敛后的 pending 告警与 doctor 的 `plugins.pending`：缺的服务由仍在激活中（含已转入后台）的插件声明提供时，报「等待 <实例> 激活完成」，不再报成缺少服务。
- plugin-webui-server 的插件列表透传 `slow`；插件卡片显示「激活中」，已转入后台的显示「激活中（超过阈值）」；仪表盘另列「激活中插件」计数（含已转入后台的），此前只统计运行中与出错。停用路由遇到插件未在宽限内停止、转为 `error` 时返回 500 并说明实际状态，不再回报「已禁用」，配置文件照样记为禁用。
- adapter-onebot 与 cron-engine 的「已关闭就不再重连 / 排定时器」判断改读 `lifecycle.signal.aborted`，从本激活收尾段开始生效（此前从关闭计划冻结起）；两者的清理段照常清掉定时器与连接。
- 第一方插件 `apply` 里等待网络或子进程的步骤改为响应 `lifecycle.signal`，停用、重启或停机时在宽限内落定，不再因「未在宽限内停止」转 `error`。涉及 embedding-ollama 与 embedding-openai 的启动连通性检查，llm-ollama（`/api/tags` 与 `/api/show`）、llm-openai、llm-deepseek 的模型发现，mcp-client 各 server 的握手与列工具（握手中止时子进程随之关闭），memory-mongodb 的连接与建索引（中止时关闭客户端）。中止后 `apply` 不再往下走，不发布服务，也不记探测失败。llm-ollama 与 llm-openai 由 WebUI 触发的模型刷新同样随停用或停机中止并报错，不再等满请求超时后往已关闭的激活上登记条目。mcp-client 的 `@modelcontextprotocol/sdk` 下限抬到已验证的 1.29.0（中止握手用到 `Client.connect` 的第二参数）；导出的 `bridgeClientToTools` 新增可选的第四参数 `signal`。mcp-server 的 `@modelcontextprotocol/sdk` 下限同样从 ^1.0.4 抬到 1.29.0，与 mcp-client 一致。

**迁移**：
- `if (lifecycle.closed)` 改为 `if (lifecycle.signal.aborted)`。时机不同：`closed` 在关闭计划冻结时即为 true；`signal` 在本激活收尾段开始时 abort，`apply` 尚未完成的在冻结后立即 abort。依赖「冻结即真」的（例如想在依赖方收尾期间就停止提供），改为在自己的收尾段处理。
- 插件作者：不要在 `apply` 里做长时间下载或等待外部服务就绪。长任务在 `apply` 里发起、不等，或推迟到首次使用；用 `lifecycle.signal` 取消（`fetch(url, { signal })`、`signal.addEventListener('abort', …)`、循环里查 `signal.aborted`）。不接 `signal` 的慢 `apply` 在后台期间遇到停用、重启或 required 依赖下线，宽限后停在 `error`，依赖恢复后也要手动 `enable`。
- 插件作者：不要在 `apply`、`onDrain`、`onDispose` 里 await 针对自身或自身 required 提供者的 `bounce` / `updateConfig` / `disable` / `unload`。拆卸要等这些回调返回，两边互等到 `disposeTimeoutMs` 才解开；在 `apply` 里这样等的插件随后因「未在宽限内停止」转 `error`。0.17 下在 `apply` 里重启自己的 required 提供者，会经一次重试成功。
- 需要旧行为（无限等待激活与屏障监听器）的宿主传 `slowThresholdMs: 0`；配置文件里写 `slowThresholdMs: 0`。
- 读 `PluginStatusEntry` 的工具：`activating` 现在可能持续很久，按 `slow` 区分。依赖某插件服务的插件在它后台激活期间保持 `pending`，runtime 启动告警与 doctor 的 `plugins.pending` 把这类缺口报成「等待 <实例> 激活完成」。
- 测试用 `vi.useFakeTimers()` 的：激活落定前挂着一个阈值定时器，`vi.getTimerCount()` 会把它算进去，`vi.runAllTimers()` 撞上不落定的激活会在提醒定时器上空转。先 `await app.plugins.idle()` 再装假定时器，或用 `vi.runOnlyPendingTimers()`。
- runtime 的重启策略等新实例报就绪（默认 30 秒）才判定接管成功，报就绪在启动完成之后。`slowThresholdMs` 设得比 30 秒短时，新实例会带着仍在后台激活的插件报就绪，更新失败的回滚不再兜住卡住的激活；需要这层兜底就别把阈值调到 30 秒以下。

### 包入口收紧（@aalis/core）

- `package.json` 新增 `exports`，只开放包根 `@aalis/core` 与 `@aalis/core/package.json`。`@aalis/core/dist/…` 等深路径导入在 Node 下报 `ERR_PACKAGE_PATH_NOT_EXPORTED`，TypeScript（`moduleResolution` 为 `bundler` / `node16` / `nodenext`）报找不到模块。`main` 与 `types` 保留，`moduleResolution: node` 的旧工程照常解析包根。
- 包根新增类型导出 `OptionalUse`（`optional()` 的返回类型）、`FollowCleanup`（`follow` 回调的返回类型）、`PluginRegistration`（`app.pluginAll` 的条目类型）。三者此前只在内部模块导出，插件开 `declaration` 构建时，推断类型写成 `import("@aalis/core/dist/…")` 深路径；现在写成 `import("@aalis/core").X`。
- 发布包附带 `src/`：`dist` 里的 source map 与 declaration map 指向的源码随包在场，调试器与编辑器的「转到定义」能跳到 TypeScript 源码。安装体积约增加 200 KB。

**迁移**：从 `@aalis/core/dist/…` 深路径导入的，改为从包根 `@aalis/core` 导入；包根没有导出的内部模块不再能导入。用 `Parameters<App['pluginAll']>[0][number]` 推导条目类型的，可以改用 `PluginRegistration`。按 `@aalis/core/package.json` 读版本号的照常可用。用了 `optional()` 且开 `declaration` 的插件要在 core 0.18.0 下重新构建：旧产物 `.d.ts` 里的深路径在 `exports` 下解析不到。

### 包清单元数据（41 个包）

各包 `package.json` 里的 `aalis.types`、`aalis.util`、`aalis.core`、`aalis.tooling` 已移除，当前框架不读取它们（加载器与市场早已只看 keywords）。`aalis.service` 与 `aalis.client` 不变。

**迁移**：外部脚本若靠这些字段识别包类型，改看 `keywords`：契约包 `aalis-api`，schema 包 `aalis-schema`，工具库 `aalis-util`，内核 `aalis-core`，宿主 `@aalis/runtime` 为 `aalis-runtime`。脚手架 `create-aalis` 与 `create-aalis-plugin` 没有对应的类型关键词，按包名识别。

### 版本与必须同批升级的包

本批共 103 个包：88 个 minor、6 个 patch、9 个新包。所有随本批发布、带 core peer 的包，peer 下限统一为 `>=0.18.0 <1.0.0`（schema-message 的 core peer 只为类型声明，仍为 `>=0.2.0`）；包间依赖的下限抬到本批的新版本。api-code-sandbox、plugin-code-sandbox-os、plugin-maimai、plugin-process-local、plugin-tool-code-runner 本批无改动，沿用已发布版本。

- 基础（minor）：core 0.18.0、runtime 0.14.0、schema-config 0.13.0、schema-log 0.2.0、schema-message 0.9.0
- 契约包（minor）：api-agent 0.9.0、api-asr 0.11.0、api-authority 0.10.0、api-commands 0.7.0、api-cron-engine 0.7.0、api-doctor 0.7.0、api-embedding 0.7.0、api-flow-control 0.7.0、api-gateway 0.7.0、api-llm 0.12.0、api-media 0.11.0、api-memory 0.7.0、api-message-archive 0.7.0、api-persona 0.8.0、api-platform 0.8.0、api-process 0.8.0、api-session-confirm 0.7.0、api-session-manager 0.10.0、api-storage 0.7.0、api-tools 0.10.0、api-vectorstore 0.7.0、api-webui 0.11.0、api-workflow 0.11.0
- 插件（minor）：plugin-adapter-onebot 0.14.0、plugin-agent 0.15.0、plugin-asr-openai 0.11.0、plugin-asr-whisper-cpp 0.11.0、plugin-authority 0.13.0、plugin-checkpoint 0.13.0、plugin-cli 0.12.0、plugin-commands 0.12.0、plugin-cron-engine 0.8.0、plugin-doctor 0.7.0、plugin-draw 0.3.0、plugin-embedding-ollama 0.11.0、plugin-embedding-openai 0.12.0、plugin-file-reader 0.13.0、plugin-flow-control 0.11.0、plugin-gateway 0.7.0、plugin-image-sender 0.7.0、plugin-llm-deepseek 0.13.0、plugin-llm-ollama 0.11.0、plugin-llm-openai 0.13.0、plugin-mcp-client 0.12.0、plugin-mcp-server 0.12.0、plugin-media 0.15.0、plugin-memory-history 0.12.0、plugin-memory-inmemory 0.11.0、plugin-memory-mongodb 0.11.0、plugin-memory-sqlite 0.11.0、plugin-memory-summary 0.12.0、plugin-memory-vector 0.13.0、plugin-message-archive 0.12.0、plugin-office 0.11.0、plugin-okx-trading 0.11.0、plugin-package-manager 0.7.0、plugin-persona 0.11.0、plugin-prompt-budget 0.7.0、plugin-scheduler 0.13.0、plugin-session-confirm 0.7.0、plugin-session-manager 0.13.0、plugin-skills 0.12.0、plugin-storage-local 0.12.0、plugin-subtask 0.13.0、plugin-todo-list 0.11.0、plugin-tool-browser 0.12.0、plugin-tool-math 0.11.0、plugin-tool-onebot 0.11.0、plugin-tool-search 0.11.0、plugin-tool-session 0.13.0、plugin-tool-system 0.12.0、plugin-tools 0.9.0、plugin-trigger-policy 0.13.0、plugin-user-profile 0.13.0、plugin-user-relation 0.14.0、plugin-vectorstore-flat 0.12.0、plugin-vectorstore-lancedb 0.12.0、plugin-websearch-serper 0.11.0、plugin-webui-server 0.13.0、plugin-workflow 0.14.0
- 脚手架与前端（minor）：create-aalis 0.6.0、create-aalis-plugin 0.11.0、plugin-webui-client 0.13.0
- 工具库（patch）：util-bounded-map 0.6.1、util-cron 0.1.3、util-dep-spec 0.1.1、util-json-repair 0.5.4、util-network-guard 0.6.2、util-text-normalize 0.5.2
- 新包（0.1.0）：api-contributions、api-hooks、api-host-config、api-package-manager、api-plugin-source、api-session-history（原 api-tool-session）、api-user-relation、plugin-contributions、plugin-hooks

已有项目在项目目录执行下面这条命令，一次把 package.json 里的全部 `@aalis` 包升到最新，并装上两个新插件：

```sh
npm i $(node -p "Object.keys(require('./package.json').dependencies).filter(n => n.startsWith('@aalis/')).map(n => n + '@latest').join(' ')") @aalis/plugin-hooks@latest @aalis/plugin-contributions@latest
```

下列约束无法完全用依赖范围表达，混装会出错：

- `@aalis/core` 与 `@aalis/runtime` 同批升级。旧 runtime 以具名 ESM 导入 core 已删除的 `pluginDefinitionOf`，进程启动时即在模块链接阶段失败；新 runtime 配旧 core 时调用不存在的 `app.pluginAll`，以 TypeError 失败。
- 所有以具名 ESM 从 core 导入 `hooks` / `contributions` / `hostConfig` 的插件须同批升级，并装上 `@aalis/plugin-hooks` 与 `@aalis/plugin-contributions`（见上文钩子一节）。
- `@aalis/api-tools` 删除了 `asToolExecutionResult`，而已发布的 plugin-agent 0.14.0、plugin-mcp-server 0.11.0、plugin-workflow 0.13.0 在运行时导入它，且依赖范围接受新版 api-tools：只升级 api-tools（包括被其它包的依赖带上来）会让这三个插件在模块链接阶段加载失败。三者须与 api-tools 同批升级。第三方直接导入 `asToolExecutionResult` 的改为读 `.content`。
- plugin-webui-server 与 plugin-package-manager 同批升级：新版 webui-server 调用 `serviceDependents` 与 `registry`，配旧 package-manager 时市场依赖图接口返回 500，卸载时也没有服务依赖者闸；市场卡片不显示最新版与可更新，并提示无法确定安装源。市场的「更新所选」允许只更新其中一个包，请同时勾选两者。
- plugin-webui-client 与 plugin-mcp-client、plugin-file-reader 同批升级：旧前端把 `list` 字段退回字符串输入框，一编辑就把数组写坏；也剥不掉新格式的文件块。
- plugin-adapter-onebot 无条件调用 `rememberDescriptionAlias`：装有 plugin-media 时须为 0.13.1 及以上，否则调用失败被附件缓存吞掉（只有 debug 日志「OneBot 附件缓存异常」），入站附件丢掉落盘 ref。
- plugin-memory-vector、plugin-memory-summary 与 plugin-agent、schema-message 同批升级（见 agent 一节）；plugin-user-relation 与 embedding 提供者同批升级后触发一次向量重算（见关系图一节）。
- plugin-mcp-client 旧版在 `mcp_set_server_enabled` 里调用已删除的 `appService.saveConfig()`，配新 core 时该工具以 TypeError 失败。
- plugin-cron-engine 与 plugin-adapter-onebot 旧版读已删除的 `lifecycle.closed`（配新 core 恒为 `undefined`）：卸载后仍被握着的 cron-engine 服务引用再 `subscribe` 会建出没人清的定时器，onebot 关闭期间断线会照常排重连。两者与 core 同批升级。

混装的三类报错：

- 模块链接失败：`does not provide an export named ...`。旧插件导入 core 已删除的导出、旧版 agent / mcp-server / workflow 导入 `asToolExecutionResult` 时，日志为「加载插件 "X" 失败」，该插件不加载；旧 runtime 导入 `pluginDefinitionOf` 时进程启动即退出。
- 运行时 TypeError：新 runtime 配旧 core 调 `pluginAll`、旧 mcp-client 调 `saveConfig`、新 webui-server 调旧 package-manager 的 `serviceDependents`。
- 类型层增广落空：仍向 `'@aalis/core'` 增广 `HookContextMap` / `ContributionPointMap` / `AalisConfig` 的包，增广本身不报错（在源码或发布的 .d.ts 里都一样），但对新契约包不生效。以这些键调用 `hooks.middleware` / `hooks.run` / `contributions.contribute` / `contributions.collect` 时类型检查报错（TS2345，键不在可选范围内）；`hostConfig.get` 取这些配置字段得到 `unknown`，按原类型使用时才报错。

下列混装不报错，只是 `/clear` 的清理结果与「/clear 按层清理」一节不同：

- 新插件配旧记忆后端（升级前的 plugin-memory-sqlite / plugin-memory-mongodb / plugin-memory-inmemory）：`/clear all -t context` 仍由旧后端连记忆元数据一起删除，用户档案、第三方行为指令、关系图、会话表与 maimai 绑定照旧被连带删掉；memory-vector 的存量标记也随之删除，之后的检索按当时的模型重记。
- 新记忆后端配旧插件：`/clear all` 不清旧 adapter-onebot 的合并转发原文与旧 todo-list 的待办；`/clear all -t context` 不清旧 memory-summary 的摘要；旧 user-profile 关闭 `enableInstructions` 时不清第三方行为指令。

---

## 2026-09-25（core 0.17.0 minor；89 包同批升级，另有 create-aalis 0.5.7 / create-aalis-plugin 0.10.0 / plugin-webui-client 0.12.6 / 新包 schema-log 0.1.0）

### 服务统一（@aalis/core）

- 八项默认基础服务与第三方服务共用同一容器、描述符与绑定路径，删除 builtin 品牌和装配分路。所有 `uses` 按 required / optional 归类并参与同一激活规则；基础服务在加载插件前已登记，仍须显式声明使用。
- 八项基础服务由根激活经 `provide` 独占登记，与第三方服务同一种登记（校验、`service:registered` 通知、独占、归属），只有 `provide` 自身直接登记一次来自举；宿主三项 `app` / `plugins` / `host-config` 同样由根激活独占登记。基础服务在容器里的提供者是「激活身份 → 这次激活的接口」，只认在 `uses` 里声明了该服务的激活：经 `services.get` 动态查到的是提供者函数，以未声明者的身份调用即抛错。
- `BindingPort` 新增 `identity`：这次激活的不透明资源身份。它是凭据，交给谁，谁就能以这次激活的名义调用认它的提供者；提供者据它把登记归到这次激活，第三方契约包也可据此提供按调用方区分的服务。
- 经 `events.on` / `hooks.middleware` / `contributions.contribute` / `provide` 的登记不再逐条记进激活的清理链：返回的退订就是原语自己的撤回（同步、幂等，只撤自己那一条）；激活关闭时先按归属同栈整体切断这些登记，同一拍撤掉经 `registrar` 登记到枢纽服务的条目（不等下游交接），再排空清理链（`follow` 清理、`track` 与 `onDispose`）。
- `services.get/all` 返回登记进容器的对象本身；新增 `services.inspect`，只读登记元数据（`contextId` / `priority` / `label` / `exclusive`，不含实例）。WebUI 服务页使用 inspect，展示基础服务。
- `provide(..., { exclusive: true })` 是通用独占登记策略；Core 基础服务也使用它防止同名第二提供者。该策略不等于永久驻留，退订后可重新登记。
- 内部目录调整为 `kernel` / `primitives` / `infrastructure` / `composition` / `orchestration`，描述符与绑定状态机分文件。深路径不属于公开 API，导入统一走 `@aalis/core`。

**迁移**：管理页只枚举登记时改用 `inspect`。经 `services.get/all` 动态查到的基础服务是提供者函数而不是接口，宿主要用基础服务经 `app.bind` 声明。动态查询的完整边界见 [服务文档](docs/core/service.md)。

### 收回内部对象、删除死接口（@aalis/core）

- `AppOptions` 不再接受注入 events / services / hooks / contributions 注册表，`config` 只接受快照。包根不再导出 `EventBus` / `HookRegistry` / `ServiceContainer` / `ContributionRegistry` / `PluginManager`；`App` 上的四个注册表字段收回，`app.plugins` 的类型是 `PluginManagerService`。
- 删除 `PluginDefinition.core`（「核心插件不能被禁用」）、`PluginManager.isShuttingDown` / `softReload`、`ConfigManager.reloadFrom`、`BindingPort.closed`（无使用方；插件判断本次激活是否已关闭用 `lifecycle.closed`），以及 `bounce` 对 `module` 选项的拒绝分支。

**迁移**：宿主查询服务经 `app.bind({ services })`；要禁止某插件被禁用的宿主在管理面自行拦截。

### 宿主三服务只交出契约方法（@aalis/core）

- `app` / `plugins` / `host-config` 在容器里只放契约列出的方法：App / PluginManager / ConfigManager 本体不再外露。`hostConfig` 描述符的类型改为 `HostConfig`（`get` / `getAll` / `set`、插件配置读写与启停、服务偏好），不含 `watch` / `unwatch` / `save`；经 `pluginsService` 拿到的 `getPlugin()` 返回不含内部激活记录的快照。

**迁移**：把 `ConfigManager` 类型标注改为 `HostConfig`；`hostConfig.require().save()` 改为 `appService` 的 `saveConfig()`。

### 完整服务声明展示与内部精简

- `PluginStatusEntry.uses` 返回全部显式声明的快照，保留参数别名、服务名及必需/可选类别；`requiredServices` / `optionalServices` 包含 Core 基础服务，不再有独立 builtin 类别。
- WebUI 插件详情显示上述全部声明，无配置项的插件也可展开。工具/命令的敏感标签仍单独展示；通过 `services` 动态查询的服务不属于静态声明清单。
- Core 移除仅用于白盒测试的 Host 映射和读取入口，测试观察移入测试夹具；移除生命周期中已由完成对象覆盖的重复状态。发布校验按职责归入 `composition/provide-validation.ts`。

### 清理宿主契约与初始化恢复

- 初始化期间本次 required 绑定的 `require()` 原样抛出服务不可用错误时，撤回该次资源后回到 `pending`，依赖已恢复时也不会漏掉重新激活。optional、普通业务异常、伪造/包装错误和其他激活的错误仍进入 `error`。自动尝试在同一次重算任务内按插件限额，持续失稳会点名暂缓；不会通过排队的服务通知反复重置限额。

- 新增 `@aalis/schema-log` 0.1.0，统一 `formatLogLine` / `parseLogLine`（从 Core 移除，runtime、CLI、WebUI 改从 schema 包导入）。日志记录类型 `LogEntry` / `LogLevel` 与日志通道、Logger 留在 Core；schema-log 以 peer 依赖引用 Core 的类型，Core 保持零依赖。发布时须包含新包。
- 新写日志采用 `@aalis/log:1 ` 前缀的单行 JSON，完整保留反斜杠、换行与分隔符；读取兼容旧分隔格式，支持同一文件内混合记录。旧文件中已经丢失的转义信息无法恢复。
- 删除未被生产代码使用的 `AppOptions.dataDir`、`ConfigManagerOptions.dataDir`、`ConfigManager.getConfigDir()` 与 `createFsYamlConfigProvider()` 返回值的 `dataDir`；宿主文件监听仍使用自己的实际目录。
- `onDrain` 负责业务交接，不能等待同一关停计划中排在它之后的阶段（会互等）；外部调用者仍可等待完整关闭。本次未增加超时。

### 本批收敛

- Core 删除旧 `Context` 类及中转门面：基础服务的提供者按调用方激活身份连接原语注册表，`Activation` 只保存身份、资源和依赖关系，装配与基础服务的登记由 `ActivationHost` 承担。服务观察只报告胜者变化，异步交接统一在绑定与资源层处理。
- `App.stop()` 在屏障与清理期间被再次调用，也返回同一个完整关闭 Promise；不再用全局事件阶段判断调用者、提前兑现外部调用。监听器或清理回调不能 await / 返回自己的停机 Promise。本批不新增 `apply` / 屏障超时，既有 `disposeTimeoutMs` 不构成全局停机时限。
- `registrar` 同键登记在同步重入、撤回与关闭交错时仍按条目身份归属，过期登记取得的清理句柄会撤回，不留卸载后仍可执行的条目；关闭等待已发起的异步撤回。
- runtime 在加载定义后、首次交给 Core 注册前完成默认值回填与未知字段裁剪，主实例与配置中的复用实例共用此路径，避免首次 `apply` 配置与保存配置不一致。schema 政策留在宿主。
- Agent 缺少 message-archive 时，首次实际写入告警、每次激活最多一次；对话继续，服务恢复后后续消息恢复归档，不补写缺席期间的消息。minimal 模板包含归档插件；归档职责不进入 Core。

### 版本与必须同批升级的包

**升级**：core 0.17.0 把插件入口从公开激活记录改成定义对象与按激活绑定的能力。旧版插件（具名 `export const name` / `inject` / `provides`、`export default function`、`apply(ctx, config)`）配新 runtime **不会被加载**——`pluginDefinitionOf` 记 warn 后跳过；新插件配旧 core 没有 `definePlugin`。契约包删除全部 `useXxxService(ctx)` helper，描述符改为运行时值导出。下列 **89** 个包必须同批升级（自身即 core，或 core peer 已抬到 `>=0.17.0 <1.0.0`）：

- `@aalis/core` 0.17.0
- 25 个 `@aalis/api-*`（均 minor）：agent 0.8.0 / asr 0.10.0 / authority 0.9.0 / code-sandbox 0.6.0 / commands 0.6.0 / cron-engine 0.6.0 / doctor 0.6.0 / embedding 0.6.0 / flow-control 0.6.0 / gateway 0.6.0 / llm 0.11.0 / media 0.10.0 / memory 0.6.0 / message-archive 0.6.0 / persona 0.7.0 / platform 0.7.0 / process 0.7.0 / session-confirm 0.6.0 / session-manager 0.9.0 / storage 0.6.0 / tool-session 0.6.0 / tools 0.9.0 / vectorstore 0.6.0 / webui 0.10.0 / workflow 0.10.0
- 61 个第一方插件（均 minor）：adapter-onebot 0.13.0 / agent 0.14.0 / asr-openai 0.10.0 / asr-whisper-cpp 0.10.0 / authority 0.12.0 / checkpoint 0.12.0 / cli 0.11.0 / code-sandbox-os 0.6.0 / commands 0.11.0 / cron-engine 0.7.0 / doctor 0.6.0 / draw 0.2.0 / embedding-ollama 0.10.0 / embedding-openai 0.11.0 / file-reader 0.12.0 / flow-control 0.10.0 / gateway 0.6.0 / image-sender 0.6.0 / llm-deepseek 0.12.0 / llm-ollama 0.10.0 / llm-openai 0.12.0 / maimai 0.10.0 / mcp-client 0.11.0 / mcp-server 0.11.0 / media 0.14.0 / memory-history 0.11.0 / memory-inmemory 0.10.0 / memory-mongodb 0.10.0 / memory-sqlite 0.10.0 / memory-summary 0.11.0 / memory-vector 0.12.0 / message-archive 0.11.0 / office 0.10.0 / okx-trading 0.10.0 / package-manager 0.6.0 / persona 0.10.0 / process-local 0.7.0 / prompt-budget 0.6.0 / scheduler 0.12.0 / session-confirm 0.6.0 / session-manager 0.12.0 / skills 0.11.0 / storage-local 0.11.0 / subtask 0.12.0 / todo-list 0.10.0 / tool-browser 0.11.0 / tool-code-runner 0.10.0 / tool-math 0.10.0 / tool-onebot 0.10.0 / tool-search 0.10.0 / tool-session 0.12.0 / tool-system 0.11.0 / tools 0.8.0 / trigger-policy 0.12.0 / user-profile 0.12.0 / user-relation 0.13.0 / vectorstore-flat 0.11.0 / vectorstore-lancedb 0.11.0 / websearch-serper 0.10.0 / webui-server 0.12.0 / workflow 0.13.0
- `@aalis/runtime` 0.13.0（加载器）
- `@aalis/schema-config` 0.12.0（`PluginMeta.configSchema`；53 个消费方 dependencies 下限同步抬到 `>=0.12.0`）

脚手架 `create-aalis-plugin` 0.10.0、`create-aalis` 0.5.7（minimal 档加入 message-archive）与前端 `@aalis/plugin-webui-client` 0.12.6 同批发版，无 core peer，不计入上面 89。`plugin-todo-list` 把 `@aalis/api-memory` / `@aalis/api-webui` 从 `devDependencies` 归位到 `dependencies`（值导入描述符）；`@aalis/api-session-manager` 仍是 type-only，留在 `devDependencies`。api-* 互依里的 type-only 导入不抬下限。脚手架项目里 `@aalis/core` 若仍是 caret 区间，请显式装 `0.17.0` 与上列 peer 已抬的包，再 `npm update`；不要用 `--legacy-peer-deps` 绕过。

### 插件形状：`definePlugin`（@aalis/core / @aalis/runtime）

入口必须是 `export default definePlugin({ name, uses, provides, apply })`。`name` 须为非空字符串，且不含 instanceId 的 `:suffix` 与保留字符 `#`。`uses` 的值是描述符（或 `optional(描述符)`），没有默认注入——写了什么，`apply` 就只能碰到什么。`provides` 是描述符数组，激活后按本次 `instanceId` 校验确已登记。

```ts
import { definePlugin, defineService, logger, provide } from '@aalis/core';

const counter = defineService<{ n: number }>('counter');

export default definePlugin({
  name: '@scope/plugin-example',
  uses: { logger, provide },
  provides: [counter],
  apply({ logger, provide }) {
    provide(counter, { n: 1 });
    logger.info('ready');
  },
});
```

**迁移**：删掉具名 `export const name` / `inject` / `provides` 与 `export default function (ctx, config)`。`inject: { x: 'tools' }` 改为 `uses: { x: tools }`（值导入契约包描述符）；可选依赖包一层 `optional(tools)`。`apply(ctx, config)` 改为 `apply(caps)`，配置改从 `uses` 里的 `config` 读。加载器不再接受具名导出或函数 / 类 default，会 warn 并跳过该包。

### 能力入口（@aalis/core）

四原语与配置、日志、生命周期、发布、动态查询均须在 `uses` 里声明对应描述符。对照：

| 0.16 | 0.17 |
|---|---|
| `ctx.on` / `ctx.emit` | `events.on` / `events.emit` |
| `ctx.logger` | `logger` |
| `ctx.config` / `apply` 第二参 | `config`（本插件配置视图，只读） |
| `ctx.onDispose` | `lifecycle.onDispose`；新增 `lifecycle.onDrain` |
| `ctx.provide(name, impl)` | `provide(descriptor, impl, options?)` |
| `ctx.getService` / `ctx.getAllServices` | `uses` 后 `x.current` / `x.require()` / `x.all()` |
| `ctx.whenService(name, attach)` | `x.follow(attach)` |
| `ctx.useModule` | 已删除；改用顶层插件（`plugins.register` + `reusable` 多实例） |
| `ctx.middleware` / `ctx.runHook` | `hooks.middleware` / `hooks.run` |
| `ctx.contribute` / `ctx.collect` | `contributions.contribute` / `contributions.collect` |
| 整份宿主配置 | `hostConfig`（普通宿主服务，须显式 `uses`） |
| 动态按名取服务 | `services.get` / `services.all`（不增加声明依赖，不建立依赖边） |

`current` / `require()` 返回**当时点解析的实例**，不是自动转发的代理；把引用存起来须自行承担它失效。`require()` 在 required 依赖丢失到调度收敛之间也可能短暂抛错。`all()` 每次调用重新枚举；手动缓存的引用（例如 `all()[1]`）不建立关停边、不自动转发，也不保护被主动卸载的提供者。

`follow(attach)`：在场即调 `attach`；换人时先跑上次返回的清理，等它的 Promise 落定之后才用新实例再挂；下线与关闭时清理。`attach` 必须同步：需要清理就返回函数，不需要就不返回。返回 thenable 会被接住并 warn，不会当 cleanup 用。拒绝被隔离并报告，但不证明旧资源已释放。

```ts
import { storage } from '@aalis/api-storage';
import { definePlugin, lifecycle } from '@aalis/core';

export default definePlugin({
  name: '@scope/plugin-follow',
  uses: { storage, lifecycle },
  apply({ storage, lifecycle }) {
    storage.follow(svc => {
      const off = svc.watch?.('data:/example', () => {});
      return () => off?.();
    });
    lifecycle.onDrain(async () => {
      await storage.current?.stat('data:/example').catch(() => undefined);
    });
    lifecycle.onDispose(() => {});
  },
});
```

`services.get` 是动态查询：不参与激活闸、不自动跟随、不产生依赖边，关停期可能拿空。需要声明等待与跟随就把描述符写进 `uses`。

**迁移**：按上表改名即可。`whenService` 的 cleanup 语义由 `follow` 接过（含异步清理被关闭等待）。宿主要读整份配置，在 `uses` 里声明 `hostConfig`，不要假定会默认注入。

### 服务契约（各 `@aalis/api-*`）

每个契约包导出运行时描述符（`defineService` 的产物）。消费方必须把它放进 `dependencies`（值导入），不能只写 type-only / `devDependencies`。类型随描述符走，不再有全局服务类型表，也没有 `ServiceOf`。

`useToolService` / `useCommandService` / `useWebuiService` / `useAgent` / `useStorage` 等 helper 全部删除。`createStorageGateway` 等绑定 helper 的第一参改为 `ServiceRef`（`uses` 里声明的那一项直接传入）。

第三方能力作者用 `defineService(name, bind)` 自定义绑定接口，经 `BindingPort` 的 `registrar` / `follow` / `track` 接入归属与清理；`serviceRef(port, extra)` 可在调用型接口上叠登记方法——不要对象展开，`current` 是 getter。

**迁移**：`import { tools } from '@aalis/api-tools'`，写进 `uses`；`useToolService(ctx)` 改为 `caps.tools`。`createStorageGateway(ctx.getService('storage'))` 改为 `createStorageGateway(caps.storage)`。实现插件 `provide(tools, impl)`，不要 `ctx.provide('tools', impl)`。

### 调度与宿主入口（@aalis/core）

级联 bounce 开关与 `evictDownstreamConsumers` 删除。非管理动作引起的提供者换人（提供者自行撤回登记、偏好切换、更高优先级上线）不重启消费者；有状态接线走 `follow`；管理动作拆掉当前胜者见下一段。管理器的手动 `bounce(instanceId, { config? })` 仍在：拆掉当前激活 → pending → 重算后重新激活，不换代码。

管理动作重启 required 依赖方：`unload` / `disable` / `bounce`（`updateConfig` 即 `bounce`）一个提供者时，此刻 required 解析到它（胜者归要走的激活所有）的 active 依赖方按传递闭包并入同一批，先收尾、先关，之后转 pending 再重新激活；有后备提供者时同样重启，不在空档里切到后备。0.16 只级联声明了 `requiresBounceOnDepChange` 的下游。required 依赖方排在该服务的全部声明提供者之后激活（首个之外的提供者若传递地依赖该依赖方则不排，避免伪环），`bounce` 后挂回首选提供者。

内部重算只分 `'changed' | 'shutdown'` 两档，不从包根导出。`PluginEntry.module` 改为 `definition`；`requiredDeps` / `optionalDeps` 改为 `required` / `optional`（服务名数组）。公开的 `PluginEntry` 类型不含内部激活字段。激活记录类不再从包根导出；`app.ctx` 删除。

宿主入口：`app.plugin(definition, config?, instanceId?)`、`app.bind(uses)`、`app.config`、`app.plugins`。管理类插件经 `appService` / `pluginsService` / `hostConfig` 描述符声明获取，不要直接 import `App` 类当运行时依赖。

**迁移**：`app.plugin(mod)` 的 `mod` 改为 `definePlugin` 的产物。`app.ctx.getService(...)` 改为 `app.bind({ services }).services.get(...)` 或给那段宿主代码写 `uses`。读插件条目用 `entry.definition`，不要 `entry.module`。依赖列表用 `entry.required` / `entry.optional`。required 依赖方的内存态要能承受提供者被 `unload` / `disable` / `bounce` 时随之发生的重启。

### 关停编排与 `app:stopping`（@aalis/core）

关停按激活为单位，每个激活拆成收尾（`lifecycle.onDrain`：此刻本激活的监听、登记与声明的依赖都还在）与撤回加清理（`lifecycle.onDispose`：对外登记已撤回）。依赖交接放 `onDrain`；`onDispose` 阶段依赖可能已不可用。边只来自框架管理的关系：声明的依赖（含尚未访问的 optional）在编排那一刻解析到的胜者，以及存活的托管绑定与尚未落地的撤回。经 `services` 动态查询不产生边，调用方缓存的裸引用不追踪。

普通依赖（别的插件）：消费者整个 close 完，提供者才 drain。根激活使用插件的服务：根 drain 先于该插件 close，根 `onDrain` 期间该插件尚未关闭，但可能已执行 drain。插件使用根激活登记的服务（基础服务、宿主服务与 `app.bind({ provide })` 的发布）：不往排序图加边——归属保证插件 close 先于根 close，因此插件 drain 时根尚未关闭，也可能已执行 drain。环内 optional 边构成的强连通分量（≥2 个激活）卡住时一次放行分量内全部 drain，再 close；无法解除的 required 环告警后强行放行。归属约束与环外约束一条不松。框架保证编排顺序与等待，不保证插件在 drain 中已主动撤回或关闭的实现仍可用。`App.stop()` 把全部 active 插件与根激活放进同一张计划。单独 `unload` / `disable` / `bounce` 走同一套分阶段关闭：此刻 required 解析到该插件的 active 下游（传递闭包）并入同一批，先收尾、先关；提供者清理之前，挂在它所提供服务上、尚未进关闭计划的 `follow` / `registrar` 跟随者由撤回段就地驱动交接，旧清理落定后提供者才清理。已进关闭计划的跟随者在各自的撤回段清理，可能晚于提供者的 `onDispose`，依赖交接放 `onDrain`。

`App.stop()` 单飞：重入返回同一 Promise。现序：停配置 watch → `beginShutdown()`（置停机态并冻计划）→ `plugins.idle()`（排干在飞重算）→ 发出 `app:stopping`（屏障，等监听器）→ 再 `idle()` → 执行已冻计划的 drain / close → 清 sticky → 根激活 `disposeAsync`。已静置时仍须先冻闸，否则 `idle()` 让出的微任务里 bounce 会留下 pending 幽灵。`app:stopping` 只在全局停机触发一次，bounce / unload / disable 不发；知会（告别语、状态条）可以挂它，资源清理走 `onDrain` / `onDispose`。发出时停机计划已冻：窗口内 `unload` / `disable` 汇入该计划后立即返回 true（不等拆卸完成，拆卸由停机计划执行）；`register` / `bounce` 返回 false（与定义或实例 id 校验失败同属政策挡下的 false 口径；`register` 不登记）。每次调用 `stop()` 都得到完整停机的同一 Promise；监听器与清理回调不得 await 或返回它，以免等待自身。监听器里对已冻激活 `provide` 记 warn 后忽略、不抛。停机完成后：对新定义 `register` 返回 false 且不登记；对已 disposed 实例的 `enable` / `updateConfig` / `bounce` 返回 false；`idle()` 落定。

**迁移**：数据交接（flush、abort 在飞工作并等待收尾）放 `onDrain`；拆连接、摘登记放 `onDispose`，不要假定此时依赖仍在。不要用 `events.on('app:stopping', …)` 当清理通道。

### 定义与登记校验（@aalis/core）

缺 `name`、空串、仅空白、含 `#`、`name` 带 `:suffix`、或 `name` / `instanceId` 为危险键 `__proto__` / `constructor` / `prototype`：`definePlugin` 抛错；手写对象绕过它时 `register` / `app.plugin` 返回 `false` 并 warn，不登记。显式 `instanceId` 同样须非空、不含 `#`，但允许 `name:suffix`（多实例）。`uses` 必须是纯对象（不能是数组或原始值）；值不是描述符的项，定义期抛、登记期 `false`。`apply` 必须是函数：定义期抛，手写 `register` 返回 false 且不登记。`provides` 元素必须是描述符。

`provide` 拒空实现（`null` / `undefined`）与非有限 `priority`（`NaN` / `Infinity` / 非数字）。按插件 id 取放配置时，危险键抛 `插件 id 不合法: ${id}`。

`provides` 声明了但激活后未按本次 `instanceId` 登记 → 本次激活进入 `error`。`provide(..., { onBehalfOf })` 的条目逻辑身份取被代者，清理仍归本激活；代登记**不计入**代理人的 `provides`，写进去会按「未提供」报错。

**迁移**：保证 `export default definePlugin({ name })` 的 `name` 与包名一致（不一致加载器会 warn，配置键 / 热扫描 / 卸载以定义名为准）。代登记的服务不要写进本插件的 `provides`。

### 配置合并（@aalis/core / @aalis/schema-config）

注册期逐层深合并（宿主 `pluginDefaults` ← 配置文件 ← `app.plugin` 第三参）：全程返回新对象。纯对象递归拷贝，数组拷一层（元素若为纯对象也拷）；`Date` / `Map` / 类实例等非纯对象按引用透传。危险键 `__proto__` / `constructor` / `prototype` 跳过。`bounce` / `updateConfig` 的入参先拷贝再挂：`entry.config` 与 `ConfigManager` 各持一份，调用方事后改 payload 或插件经内置 `config` 就地改嵌套都不得写穿快照。

`schema-config` 0.12.0：配置表单声明挂到 `PluginMeta.configSchema`（此前挂在插件模块形状上）。`defaultsFrom` 对 array / object default 返回拷贝。core 仍把 `configSchema` 当 opaque 透传，不解释字段。

**迁移**：插件在 `definePlugin({ configSchema })` 里声明。依赖 `@aalis/schema-config` 的包下限抬到 `>=0.12.0 <1.0.0`。不要再改 `pluginDefaults` 或 `bounce` 入参并假定那就是登记后的活对象。

### 加载器与双副本（@aalis/runtime / @aalis/core）

`@aalis/core` 公开面从包根导出 `pluginDefinitionOf`（加载器与市场共用判定）：只认 default 导出的定义对象（带非空 `name` 与 `apply` 函数）。具名导出、函数 / 类 default、普通对象缺字段，一律 warn「入口须 `export default definePlugin({ … })`」并跳过。定义 `name` 与包名不一致另 warn 一次，仍加载，但配置键以定义名为准。

进程里只能有一份 `@aalis/core`：另一份副本造的描述符、optional 包装在 `definePlugin` / `register` / `provide` 处一律拒绝，注册期按 error 记「来自另一份 @aalis/core」；runtime 的两个加载器在 import 插件前核对它解析到的 core 包目录，不是宿主那份就只拒载该插件并写明两条路径与修法。本地目录安装改用 `npm install --install-links` 或 `pnpm add file:`。

**迁移**：入口改 default 定义。继续使用 peer `>=0.17.0 <1.0.0` 并尽量去重，禁 caret；跨副本支持不替代版本约束。

### 热扫描、市场卸载与 WebUI 配置（@aalis/core / @aalis/plugin-package-manager / @aalis/plugin-webui-server）

`rescanPlugins` 与 `autoLoadPlugins` 共用配置键里的 `name:suffix` 多实例登记。返回值仍只含新发现的主描述符名，不含 `:suffix`。

市场装卸以加载器解析的**定义 name**为准（可与 npm 包名不同）。卸载在 `npm uninstall` 之前按定义 name 枚举注册表里全部 instanceId（主实例 + `name:suffix`），逐个 `unload` 并清理配置块与禁用标记。

PUT `/api/plugins/:name/config` 按 `configSchema` 裁掉未知键并 warn。裁剪与 runtime 共用 `@aalis/schema-config` 导出的 `removeExtraFields`。`:name` 非法时（含 `#`、危险键）core 抛错，路由返回 400 并透出原文。GET `/api/plugins` 列表对 `schema.secret` 字段回传掩码 `••••••`，编辑器 `GET /api/plugins/:name/config` 保持原文；列表不可作为配置备份。

### session-manager 关停收口（@aalis/plugin-session-manager）

`lifecycle.onDrain` 把仍为 `active` 的会话收口为 `completed` 并立即落盘；`waiting` / 已终态不动。不依赖 agent 钩子。`onDispose` 仍 `shutdown()` 再刷一次。

### `ServiceContainer.getEntries` 删除（@aalis/core）

它把容器内部的条目对象原样交出（只拷贝外层数组），调用方能改 `priority` / `contextId` / 清理归属 `owner` 绕过容器不变量；
`ServiceEntry` 类型随之不再从包根导出。

**迁移**：声明 `services` 后改用 `services.all(name)`，或在 `uses` 里声明该服务后 `x.all()`。元素是 `ServiceView` 投影（`instance` / `contextId` / `priority` / `label`），顺序相同。只看元数据请改用 `inspect`。

## 2026-09-20（core 0.16.0 minor；patch：api-tools 0.8.4 / plugin-agent 0.13.6）

### `bounce` 不再接受 `module`（@aalis/core）

`PluginManager.bounce(instanceId, { module })` 的模块热替换选项删除。它只换了模块引用，没有随之换新 `inject` 的依赖声明，
也在按旧模块 `provides` 疏散下游之前就换了引用——新模块声明的必需依赖缺失时仍会被激活。仓内没有调用方。

**迁移**：要在不改 instanceId 的前提下换代码，走 `await plugins.unload(id); await plugins.register(fresh, config, id)`。
与旧 `bounce` 的差异：注册表里的位置重置（只影响 required 依赖成环时的声明序兜底）、多发一次 `plugin:unloaded`。
`bounce(id, { config })` 与 `updateConfig` 不变。仍传 `module` 的调用（TypeScript 编译期报错；JavaScript 运行期）会记 warn 并返回 `false`，
不会静默跑旧代码。

## 2026-09-19（core 0.15.0 minor；patch：api-tools 0.8.3 / plugin-tools 0.7.4 / plugin-webui-server 0.11.11）

### `whenService` 的 cleanup 先于 `onDispose` 执行（@aalis/core）

Context 的清理链分成撤回段与清理段：`whenService` 回调返回的 cleanup 挂撤回段，拆卸时**先于全部 `onDispose` 回调**执行，
且执行时本 Context 的四原语登记已切断。此前它与 `onDispose` 按登记顺序 LIFO 交错，用户清理跑的时候，经 tools / commands /
webui 等枢纽服务交出去的登记仍在册，半拆的插件还会被枢纽派活；现在与四原语一样，用户清理开始前已撤净。

**迁移**：凡是"关闭在 `whenService` 的 cleanup、最终提交在 `onDispose`"的写法，顺序会从"提交 → 关闭"反转为"关闭 → 提交"。
依赖同一资源的最终提交与关闭要组织在同一个有序清理流程里——都放 `onDispose`（推荐），或都放 cleanup。
公开签名无变化；只调枢纽 `off()` 的 cleanup 不受影响（第一方已逐处核过）。分段只约束排空快照内的次序，排空期间迟到登记的清理仍立即执行。

## 2026-09-18（core 0.14.0 minor；patch：runtime 0.12.5 / api-commands 0.5.2 / api-tools 0.8.2 / api-webui 0.9.3 / plugin-adapter-onebot 0.12.4 / plugin-commands 0.10.1 / plugin-flow-control 0.9.4 / plugin-mcp-client 0.10.3 / plugin-persona 0.9.5 / plugin-skills 0.10.3 / plugin-tool-onebot 0.9.3 / plugin-tools 0.7.3 / plugin-webui-server 0.11.10）

**升级**：core 又走了次版本，且这次改了事件名与管理动词，**旧版第一方插件配新 core 会失效**——`ctx.on('ready')` 永远
收不到（静默），`plugins.enablePlugin` 不存在（TypeError）。下列包必须与 core 同批升级，它们的 core 下限已抬到 `>=0.14.0`：
runtime / plugin-adapter-onebot / plugin-flow-control / plugin-persona / plugin-skills / plugin-tool-onebot / plugin-webui-server /
plugin-mcp-client。脚手架项目里 `@aalis/core` 若仍是 caret 区间，请显式 `npm install @aalis/core@latest @aalis/runtime@latest`
再 `npm update`；不要用 `--legacy-peer-deps` 绕过。第三方插件按下面各节的迁移路径改。

### 四原语注册表统一形状（@aalis/core）

四个注册表（`EventBus` / `HookRegistry` / `ServiceContainer` / `ContributionRegistry`）此前各写各的，现统一为：
注册方法返回退订闭包；hooks / services / contributions 三家的形状是 `(键, 载荷, contextId, owner?)` 且 `contextId` 必填
（原先两家默认 `'root'`），events 保持 `(event, handler, owner?)`、注册者身份由 owner 派生；键按各自的扩展点接口约束
（`keyof AalisEvents` / `HookContextMap` / `ContributionPointMap`），services 例外——服务名保持开放（动态服务名是既定逃生舱），
约束落在载荷 `ServiceOf<K>` 与 `get` / `getAll` 的按键重载上。具体变化：

- `ServiceContainer.register(name, instance, contextId, owner?, options?)`：`priority` / `label` 收进 `options`；返回退订闭包
  （闭包返回这次是否真摘掉了条目），`unregisterEntry(name, entry)` 删除；`instance` 按 `ServiceTypeMap` 约束，`get` / `getAll`
  按键推导实例类型（未登记名仍走 `get<T>(name)` 兜底）。`getAll` 的元素类型具名为 `ServiceView<T>`（新导出，结构不变）。
- `ContributionRegistry.register` / `collect` 按 `ContributionPointMap` 约束贡献点名与 spec 类型。
- `HookRegistry.register` 的 `contextId` 不再默认 `'root'`。
- `EventBus.onHandlerError` 回调新增可选第三参 `contextId`（注册者的逻辑身份，无 owner 的裸登记为 `undefined`）——加法。
- `ConfigManager.watch(onChange)` 返回退订闭包（与 core 其余订阅口同形），`unwatch()` 保留为属主 App 的整体清扫口；
  已有订阅时再 `watch` 抛错，不再静默顶替——单订阅者口径成文。

**迁移**：经 `ctx.provide` / `ctx.middleware` / `ctx.contribute` / `ctx.on` 门面的代码不受影响。直接持有注册表
（`app.services` / `app.hooks` / `app.contributions` / `ctx.serviceContainer`，或自建 `new ServiceContainer()`）的代码：
`register` 的返回值由 `ServiceEntry` 改为退订闭包，按引用删除改为调用该闭包；位置参数 `priority` / `label` 改写进
`options`；补上 `contextId`。原先能编译的错误实现会开始报错：services 的未登记名仍落到 `unknown`、行为同旧，已登记名按契约
修正实现；contributions 的贡献点名必须已 declaration-merge 进 `ContributionPointMap`（0.8.0 起门面就是这个要求，现在注册表
这条旁路也关上了）。`packages/` 下零命中；`test/core/service.test.ts` 一处夹具因此改用合成名 `__t:llm`。

### 内置事件分「屏障 / 通知」两节，`plugin:loaded` 不再等监听器（@aalis/core）

core 自持的 11 条内置事件按「发射方等不等监听器」分两节，写进 `AalisEvents` 的 JSDoc，并由 `test/core/architecture.test.ts`
按调用形式守：屏障（`app:starting` / `app:ready` / `app:started` / `app:restarting` / `app:stopping`，后两者改名见下节）由 `App` 的
生命周期方法等监听器全部返回后才推进下一步；通知（`service:*` / `plugin:*` / `plugins:changed`）不等监听器。

**行为变化**：`plugin:loaded` 此前是唯一 `await` 监听器的通知事件，现与同节其余事件一样不等。此前一个慢监听器会挡住同一轮
recompute 里下一个插件的激活，监听器里 `await plugins.idle()` 则必死锁（idle 等 flight 排干，flight 等监听器返回）。现在监听器
不能再假设「我返回了状态机才继续」，要看落定后的状态请 `await plugins.idle()`；监听器的异步尾巴可能在 `plugins.idle()` /
`app.stop()` 返回之后才跑完。`packages/` 下没有 `plugin:loaded` 的监听点。

### 屏障事件统一 `app:` 前缀：`ready` → `app:ready`，`restarting` → `app:restarting`（@aalis/core）

五条屏障事件此前三条带 `app:` 前缀、两条不带，节的归属要靠一张手工名单；现在「屏障 ≡ `app:*`」是纯语法判据，
架构测试直接按前缀判节，并核对 `AalisEvents` 声明的 `app:*` 集合与 `App` 实际发出的集合。`app:ready` 与 `app:started`
仍是两个相位（`start()` 串行 await，前者的监听器全部完成后才发后者），只改名不合并。

**迁移**：`ctx.on('ready', …)` → `ctx.on('app:ready', …)`，`ctx.on('restarting', …)` → `ctx.on('app:restarting', …)`；
旧键已从 `AalisEvents` 删除，旧写法编译期报错，不会静默失效。第一方跟改的包（发布时抬 core 下限至 `>=0.14.0`）：
plugin-adapter-onebot / plugin-flow-control / plugin-persona / plugin-skills / plugin-tool-onebot / plugin-webui-server。
WebUI 的 WS 报文 `type: 'restarting'` 是前端协议，与 core 事件名无关，不跟改。

### PluginManager 的管理动作去掉 `Plugin` 后缀（@aalis/core）

`enablePlugin` → `enable`，`disablePlugin` → `disable`，`updatePluginConfig` → `updateConfig`，`bouncePlugin` → `bounce`；
`bounce` 同时加进 `PluginManagerService` 接口（此前只在类上，插件作者指南却教经服务调它）。持有它的对象已经叫 `plugins`，
`plugins.enablePlugin(id)` 的后缀是同一个词说两遍；与同一接口上的 `register` / `unload` 对齐（`getPlugin` / `getStatus`
里的名词是返回的对象，不是后缀，不动）。形参名同批统一为 `instanceId`（纯改名，不影响调用）。

**迁移**：按上表改方法名即可，签名与语义不变。第一方跟改的包（发布时抬 core 下限至 `>=0.14.0`）：
plugin-mcp-client / plugin-webui-server / runtime；WebUI 的 HTTP 路由路径（`/enable`、`/disable`）本就无后缀，不变。

### 管理动作一律返回 `Promise<boolean>`（@aalis/core）

`PluginManagerService.register` / `unload` 由 `Promise<void>` 改为 `Promise<boolean>`，与 `enable` / `disable` / `bounce` /
`updateConfig` 同一口径：**false = 主体不在注册表，或本次动作被状态 / 政策规则挡下**（重名、未声明 `reusable` 的多实例、
core 插件禁用、`disposed` 单向终态、`disabled` 态 bounce）；**true = 其余，含主体已在目标态的幂等情形**（unload 撞上在途卸载
即 join 它）。每个 false 分支都已记一笔日志（政策挡下 warn，主体不存在与 `disposed` 在途 debug）。`App.plugin()` 透传 `register` 的结果；`App.rescanPlugins()` 据此不再把
「描述符名与模块自报名不同、自报名已注册」的模块误报进热加载名单。

**迁移**：调用方可以继续忽略返回值。自行实现 `PluginManagerService` 的第三方需把这两个方法改为返回 `Promise<boolean>`
（旧实现的 `Promise<void>` 不满足接口的 `Promise<boolean>`，编译报错；仓内无此类实现）。

## 2026-09-17（core 0.13.0 minor；patch：runtime 0.12.4 / plugin-authority 0.11.5 / plugin-cli 0.10.3 / plugin-mcp-client 0.10.2 / plugin-media 0.13.3 / plugin-package-manager 0.5.3 / plugin-webui-server 0.11.9）

**升级**：core 走了次版本。脚手架生成的项目里 `@aalis/core` 是 caret 区间（`^0.12.x` 不含 0.13.0），而本批 runtime / plugin-cli / plugin-media / plugin-package-manager 用到了 `saveConfig()` / `config.save()` 的 Promise 返回值、peer 下限抬到 `>=0.13.0`——直接 `npm update` 会 ERESOLVE。请显式升级：`npm install @aalis/core@latest @aalis/runtime@latest`，再 `npm update`。不要用 `--legacy-peer-deps` 绕过：那会装出新 runtime 配旧 core 的组合，启动时即 TypeError。

### saveConfig 返回 Promise，兑现时保存已完成（@aalis/core）

`AppService.saveConfig()` 由 `void` 改为 `Promise<void>`：同步 provider 立即完成，异步 provider 等其落定；provider 失败以拒绝传出——此前异步 provider 的拒绝被 `ConfigManager.save` 静默吞掉、App 照记「配置已保存」，同步 provider 的抛错则同步冒给调用方，现在两者都以拒绝传出。core 会把失败记一条 error 并标记为已处理，所以不 await 的调用不会变成未处理拒绝。并发保存的先后与外部编辑的合并不在此契约内。
**迁移**：调用方 `await app.saveConfig()`；尽力而为的后台持久化路径用 `.catch()` 记录。第三方若实现 `AppService` 需改返回类型。不 await 的旧调用（0.13.0 之前发布的第一方插件如此）成功路径不变；失败路径上，旧调用者会继续后续逻辑——原本依赖同步抛错的错误处理失效，失败只出现在 core 的 error 日志里，部分调用方可能误报成功。与 core 同批升级 plugin-webui-server ≥0.11.9 / plugin-authority ≥0.11.5 / plugin-mcp-client ≥0.10.2 / plugin-cli ≥0.10.3 / plugin-media ≥0.13.3 即恢复正确的失败处理。

### provide 按 ServiceTypeMap 约束实现类型（@aalis/core）

`ctx.provide(name, instance)` 对已知服务名（`ServiceTypeMap` 中声明的）按契约类型检查 `instance`，错误实现在编译期被拒；未知名与动态字符串仍为 `unknown`。运行时不变。
**迁移**：编译报错的要么是真实缺口（修实现），要么是刻意的部分替身（测试里按仓内先例 `as never`）。

### useModule 返回可等待的模块句柄（@aalis/core）

`ctx.useModule()` 由返回 `() => void` 改为返回 `ModuleHandle { id; dispose(); disposeAsync(timeoutMs?) }`，与 Context 自身的生命周期面同形。`await handle.disposeAsync()` 返回时子上下文里全部异步清理已完成，此前 `await off()` 只是「开始执行」。`disposeAsync` 路径下模块名在子上下文彻底收尾（清理链排空、按 `ctx.id` 的枢纽清扫）之后才释放：排空期间同名新挂载拿到 `~n` 后缀，不再复用旧名。`dispose()` 保持原同步语义，不等异步清理，名字随同步段释放；需要名字隔离的用 `disposeAsync`。
**迁移**：`off()` → `handle.dispose()`；需要等清理落地的改 `await handle.disposeAsync()`。

### 注册表按清理归属清理（@aalis/core）

四个注册表（`ServiceContainer` / `HookRegistry` / `EventBus` / `ContributionRegistry`）的 `unregisterByContext(id)` 删除，换为 `unregisterByOwner(owner: symbol)`；`register` / `on` 新增可选 `owner` 参数，`EventBus.on` 第三参由 `string` 改为 `symbol`。`ctx.id` 仍是逻辑身份（贡献键与同键替换、服务偏好、模型引用、`hasByContext` 前缀查询）；清理按每次激活新鲜的内部 owner，同名 Context 在四原语层互不误清，拆卸在飞时同名新激活的注册也不会被迟到的清理误删。经 `tools` / `commands` / `webui-server` 等枢纽服务登记的条目仍按 `ctx.id` 走 `unregisterByPlugin` 清扫，不变。
`EventBus` 的登记改为按次计身份：同一函数被两个 Context（或同一 Context 两次）登记互不相干，各自退订、各自清理——此前按函数去重，后登记者会顶掉先登记者的归属，先登记者的退订会删掉后登记者。同一 handler 登记两次现在触发两次（与 Node `EventEmitter` 一致）。
**迁移**：经 `ctx.provide` / `on` / `middleware` / `contribute` 注册的无需改动。不经门面直接调注册表 `register` 的条目不再随 Context dispose 自动清理（原按 contextId 与 `id/` 前缀清），用返回值自管；直接调过 `unregisterByContext` 的改为逐条用返回值清、或经 Context dispose。

## 2026-09-13 修复批（二）（无 core 变更；minor：plugin-checkpoint 0.11.0 / plugin-file-reader 0.11.0；其余 patch：api-media 0.9.3 / api-session-manager 0.8.1 / api-storage 0.5.6 / plugin-adapter-onebot 0.12.1 / plugin-agent 0.13.2 / plugin-cli 0.10.2 / plugin-media 0.13.2 / plugin-scheduler 0.11.1 / plugin-storage-local 0.10.2 / plugin-tool-system 0.10.1 / plugin-workflow 0.12.1 / plugin-webui-server 0.11.5 / plugin-webui-client 0.12.4）

### checkpoint 不记共享根（@aalis/plugin-checkpoint）

回合期间的文件快照不再记 `kind` 为 `data` / `pluginData` / `logs` 的根（多会话、多平台共享的写入区：别处落盘的附件、插件状态，也包括本回合经 `skill_create` / `skill_update` 等写入 `data:/skills` 的内容）与 `tmp` 根（原先只排除 tmp）；`workspace` 与用户在 storage 配置里自建的 `custom` 等根照常记录。此前 storage 写入没有会话归属，其它会话乃至其它平台落到 `data:/images/…` 的文件、scheduler 等插件保存的状态文件都被记成本回合改动，WebUI 一回滚就删掉别人刚落盘的图片、把状态文件写回旧版。升级前写下的 manifest 里的这类条目读取时一并忽略，历史回合的回滚不再碰它们。`exec` 类工具的副作用本就不在保护范围内，不变。
**迁移**：无需操作。

### 上传文件的会话目录名（@aalis/plugin-file-reader）

新上传文件落到 `pluginData:/file-reader/<会话目录>/…`，会话目录名把 sessionId 里的 `:` `/` `\` 替换为 `_`（与附件落盘同一套规则；Windows 文件名不收冒号，此前 OneBot 会话的上传落盘直接失败）。启动恢复按 meta 文件实际所在目录定位数据文件、按会话清理时新旧目录名都清，WebUI「已上传的文件」路由读侧两种目录名都试（plugin-webui-server 0.11.5 同批升级），老版本按原样 sessionId 建的目录照常可读可删，不必迁移。降级到旧构建后，新目录里的文件同样能被扫到（旧代码也按扫到的 meta 恢复），但删除/清理会算错路径（0.x 不保证降级）。

### 其余行为对齐（patch）

- plugin-adapter-onebot：合并转发里字符串格式的节点先规范化成消息段再渲染，与段数组同一条路径——文本做 CQ 反转义，`[CQ:at,qq=all]` 渲染为 `<at>all</at>`，字符串里的 `[CQ:forward]` 也会递归展开（多一次 `get_forward_msg`）。描述缓存别名对 QQ 直链的 rkey 轮换免疫（登记与查询两侧都按剥掉 rkey 的键再走一次）。
- plugin-media：图片描述缓存按详略档分键——`auto`（默认）与到达识别共用一条，`casual` / `detailed` / `professional` 各自一条；快照文件里因此会出现 `<内容哈希>#<档位>` 形式的键，旧构建读到会原样当普通键载入，无害。
- api-storage：`resolveAgainstCwd` 把 `C:/…` 与 `C:\…` 一并判为宿主机绝对路径拒绝；storage 根名须至少两个字符（单字母根名与 Windows 盘符文法冲突，按盘符处理）。
- plugin-agent：会话级 `maxToolIterations` 生效——正整数覆盖全局配置，非正整数视为未设置。
- plugin-cli：非 chat 视图期间聊天区有新内容（含意图确认提示）时 header 的 CHAT 页签带计数高亮。
- plugin-scheduler / plugin-workflow：远期一次性 `runAt`（> 24.8 天）不再因 `setTimeout` 溢出即刻执行；工作流定义目录列举失败的那次启动不再清空 once 记录。
- plugin-storage-local：`watch` 文件 URI 改为监听父目录按文件名过滤，事件路径不再翻倍、原子覆盖写之后仍有事件。
- plugin-tool-system：`file_read` 整篇读取与行范围读取同一行数口径（结尾换行不算一行、CRLF 行内容不带 `\r`、空文件 0 行）。

## 2026-09-13（core 0.12.1 仅修复；minor：api-session-manager 0.8.0 / api-platform 0.6.0 / plugin-session-manager 0.11.0 / plugin-adapter-onebot 0.12.0 / plugin-trigger-policy 0.11.0 / plugin-workflow 0.12.0 / plugin-cli 0.10.0 / plugin-tool-session 0.11.0 / plugin-scheduler 0.11.0 / plugin-tool-system 0.10.0 / plugin-process-local 0.6.0 / plugin-checkpoint 0.10.0 / plugin-tool-browser 0.10.0 / plugin-cron-engine 0.6.0 / vectorstore-flat 与 lancedb 0.10.0；其余 patch，契约包的可选字段加法走 patch：api-tools 0.8.1 / api-authority 0.7.1 / api-media 0.9.2 / api-agent 0.7.1）

### 确认与回合中止（@aalis/api-tools / @aalis/api-authority / plugin-cli）

`ToolCallContext.signal` 与 `AccessRequest.signal`（均为可选）：agent 把回合的中止信号传给工具服务与权限守卫，等待人工确认期间回合被中止（新消息 latest-wins / 手动 abort）时，工具不再执行、未决确认被撤回——此前用户稍后按下的 y 会替一个已死的回合执行写操作。第三方 authority / 确认通道实现可忽略该字段（退化为等应答）。
plugin-cli 不再自建终端确认通道：确认提示（含参数摘要）作为消息进聊天区，在输入框回复 `y` / `ys` 后回车，与 WebUI / OneBot 同一份排队、超时、会话授予语义；此前按单键 `y` 的交互不再有。

### workflow 的 once 触发器一生只触发一次（@aalis/plugin-workflow）

此前 `runAt` 已过的一次性工作流在每次进程启动 / 插件 bounce 时都会再跑一遍（节点若是 send-message 就是每次重启重发）。现在触发后把 `firedAt` 记进运行历史文件，注册时已有记录即跳过；同 id 覆盖定义不会重新触发，要再跑一次先 `workflow_remove` 再定义或直接 `workflow_run`；定义文件被删除后记录随之清除。
**迁移**：运行历史文件从顶层数组升级为 `{ runs, onceFired }`，新代码能读旧文件；降级到旧构建会把运行历史读空并丢掉 once 记录（0.x 不保证降级）。

### @ 判定只认 `<at self>`，OneBot 字符串消息格式在入站统一成 segments（plugin-trigger-policy / plugin-adapter-onebot）

trigger-policy 删掉了 `[CQ:at,qq=…]` 字符串兜底（它不分辨被 @ 的是谁，字符串格式下群里 @ 任何人 bot 都会抢答）；adapter-onebot 在入站把字符串格式（含 `raw_message` 回退与 `get_msg` 引用反查）规范化成 segments，`<at self>` 只由适配器产出。**两包须同批升级**：只升 trigger-policy 而 OneBot 端配 `message_format=string` 时，@ 触发会静默失效。

### 移除（经全仓 grep 确认零消费面）

- `SessionManagerService.setPlatformProfile()`（@aalis/api-session-manager）与 WebUI 动作
  `updatePlatformProfile`（@aalis/plugin-session-manager）：删除从未落盘的运行时写平台档入口——
  参考实现只把它写进内存 Map，`persist()` 只落会话元数据，重启即丢。平台档统一走插件配置
  `platformProfiles`（WebUI 配置页 / `aalis.config.yaml`），读侧 `getPlatformProfiles()` 不变。
- `PlatformAdapter.isReady?()`（@aalis/api-platform）：删除从未有消费者的 isReady——
  适配器可用性一律看 `getConnections()` 里的 `status`；实现过它的 plugin-adapter-onebot 同批删。

## 2026-09-11（无 core 变更；runtime 0.12.0 / api-authority 0.7.0 / api-tools 0.8.0 / schema-message 0.8.0 / plugin-media 等）

### 子命令是默认行为（@aalis/runtime）

`startAalis({ subcommands })` 从 `boolean | string[]` 收成 `string[]`，默认 `process.argv.slice(2)`：
`node index.mjs status` 直接等价于聊天里的 `/status`，执行后退出；argv 非空但首项不是已注册命令时报错退出（exit 2），不会启动守护进程（此前会照常起守护，打错命令名即与运行中实例并存的第二个实例）。argv 为空才进守护进程。
子命令进程是与守护进程零通信的一次性实例：不写 `data/latest.log`（此前会截断守护进程正在写的日志）、不注入重启策略（此前 `restart` 子命令在 `app.stop` 超过 500ms 时会 spawn 出 argv 仍带 `restart` 的 detached 子进程无限连环）；`status` / `shutdown` 只作用于该临时实例；写数据的指令按落点分：写 `aalis.config.yaml` 的经守护进程热重载生效，只改插件内存态的不生效。日志走 stderr，stdout 只有命令结果。
`tryDispatchSubcommand` 返回值从 `number | null` 收成 `number`（未命中返回 2 并经新增的 `err` 回调报错）。
迁移：删掉 `subcommands: true`（现在是默认，仍传也按默认处理）；显式传 `subcommands: false` 的宿主要改传 `[]`——
非数组一律按默认处理，`false` 不再关闭分发；宿主自己解析 argv 的，把要分发的数组显式传入——靠位置参数给守护进程传东西的启动方式现在会 exit 2。

### 确认通道可注销（@aalis/api-authority）

`AuthorityService.setConfirmHandler()` 改为返回注销函数，注册方在 dispose 时调用（plugin-session-confirm / plugin-webui-server / plugin-cli 都经 `whenService` 注册并把它作为 cleanup 返回：跟着 authority 的胜者走，bounce 后自动重挂）。
此前禁用或卸载 session-confirm 后 authority 仍持有已死的 `'*'` 回调，每次需确认的工具调用都要等 60 秒超时才被拒。
第三方 authority 实现需同步返回注销函数；仍返回 `undefined` 的旧实现照常可用，只是注册方无法注销（行为同旧版）。

### 图片处理重定位：识别模型 + 两个正交开关（plugin-media）

`vision.mode` 四档（describe / passthrough / passthrough-raw / disabled）删除，由两个正交键取代：

| 旧值 | 等价的新配置 |
|---|---|
| `describe`（默认） | `recognizeOnArrival: true` + `delivery: 'describe'`（文本主模型下 `auto` 等价） |
| `passthrough` | `recognizeOnArrival: false` + `delivery: 'passthrough'` |
| `passthrough-raw` | 同上；动图不抽帧的实验档已删除，直通一律抽帧 |
| `disabled` | `recognizeOnArrival: false` + `delivery: 'describe'`（档案只留指针，模型可按需 `analyze_image`） |

旧键在启动时**一次性迁移**：plugin-media 按上表映射写入新键、删除 `vision.mode` 并写回配置文件（日志提示一次），
之后 WebUI 上该弃用字段显示为「未设置」。`delivery` 默认 `auto`：按本会话生效主模型的 vision 能力选直通或转文字。**迁移**：无需手动操作；旧键 `vision.mode`
在 schema 里保留一版（标为已弃用），只为让 WebUI 能显示它已被清空。注意主模型带 vision 的部署：新默认（识别 + 直通）会让当轮图片既被识别模型描述又直通主模型，
想保持旧 `describe` 的成本请显式设 `delivery: 'describe'`。同批删掉从未生效的配置：`video.maxTokens` /
`video.think` / `video.prompt`（只喂给从不被选中的 `video.passthrough` processor）与
`document.extractImages`（无消费者）；`document.image` processor 同理不再注册。

### 工具结果携图（api-tools 0.8.0）

`RegisteredTool.handler` 可返回 `string | ToolExecutionResult`（`{ content, images? }`），
`ToolService.execute` 一律返回 `ToolExecutionResult`。**实现或直接调用 `ToolService.execute`
的代码要改读 `.content`**（仓内调用方：plugin-agent / plugin-mcp-server / plugin-workflow 已随批改）。
返回形状的实现方是 plugin-tools：**plugin-tools 与这三个调用方必须同批升级**——旧调用方拿到对象会当字符串用。
反向（新调用方配旧 plugin-tools）已由 api-tools 0.8.0 的 `asToolExecutionResult()` 兜住：三个仓内调用方都经它读结果，
第三方直接调 `execute` 的代码也应如此。
只注册工具、handler 返回字符串的插件零改动。出口编码在 schema-message 0.8.0 的
`prepareLLMMessages`：tool 消息带 `images` 时拆成 tool 文本 + 一条注明来源的 user 图片消息。

## 2026-08-30（无 core 变更；单包 plugin-agent 0.12.1）

### agent：media 缺席时的图片基础体验（盖楼修复）

此前「出口 images 只交出 provider 可解码形态」这条不变量的唯一守卫住在 plugin-media
的 `agent:llm:before` 中间件里——media 缺席时，OneBot 图片附件的落盘相对路径会原样
进入请求，openai/ollama 系模型整轮被拒（400 illegal base64 data），表现为发图即不回话。

现在 agent 在 media 缺席时把这种（且仅这种）已知必炸形态经 storage 物化为 data URI，
保住「视觉主模型直通」的基础体验；物化失败则丢弃该图；其余一切形态（data:/http(s)/
file:// 等）原样透传，由各 provider 自行解析。media 在场时行为逐字节不变（原样透传，
出口规范化仍归 media）。

**注意**：media 缺席时图片一律直通主模型——无模式开关、无体积闸（单图上限即适配器
落盘上限）、动图不抽帧；主模型无视觉能力时图片是否被忽略取决于服务端。需要
describe/passthrough/disabled 分档、抽帧与体积控制，请安装 plugin-media。

## 2026-08-29（无 core 变更；各包独立版号）

本批 17 包：schema-message 0.7.0 / plugin-memory-vector 0.11.0 /
plugin-message-archive 0.10.0 / api-session-manager 0.7.0 / plugin-session-manager 0.10.0 /
plugin-agent 0.12.0 / plugin-user-profile 0.11.0 / plugin-commands 0.10.0 /
plugin-llm-openai 0.10.1 / plugin-adapter-onebot 0.11.1 / plugin-media 0.12.1 /
plugin-memory-summary 0.10.1 / plugin-webui-server 0.11.2 / api-memory 0.5.1 /
api-gateway 0.5.1 / create-aalis 0.5.3 / create-aalis-plugin 0.9.4

### memory-vector：AI 自身回复进入语义召回（recallRoles 双模式）

`schema-message` 新增 `assistant:message:archived` 事件（message-archive 在 assistant
回复落库后发出）；memory-vector 据此索引 AI 自身发言（metadata 带 `role`），新配置
`recallRoles`（默认 `all`）控制其是否参与召回。所有召回到的 assistant 条目强制带
「Assistant·你自己」角色标注（同批的防自我强化地基，不随开关关闭）。

**行为变化**：升级后 AI 的新回复（对外可见回复；工具回合内部前言不入）开始进入向量库
并默认可被召回。`recallRoles: others-only` 过滤的是**语义命中点**（候选池自动放大一倍补偿，
assistant 语料占比很高时命中数仍可能少于从前）；命中点的扩窗邻居不过滤、以角色标注呈现。
存量历史不自动回填。

### user-profile 0.11.0：aalisFeelings 特性整体移除

移除「Aalis 对用户的主观感受」层：配置键 `enableAalisFeelings` / `maxFeelingsPerUser` /
`injectFeelingsForOthers` / `maxFeelingsForOthers`、工具参数 `user_profile_lookup.include_feelings`、
档案字段 `aalisFeelings` 及其抽取/注入路径全部删除。该特性默认关闭且 schema 自述
「不建议开启」（无 sourceQuote 护栏的自我蒸馏回路）。

**迁移**：配置里遗留的四个键会被 config-sync 按 schema 白名单裁剪并告警，不影响启动。
**数据不可逆**：若曾开启过该开关，存量 `aalisFeelings` 字段会在升级后的首次档案写入时
被整体覆写丢弃（saveMetadata 为整条替换语义），无导出/迁移路径；需要保留请在升级前自行导出。

### commands 0.10.0：受信系统源收窄为 scheduler-only

`TRUSTED_SYSTEM_SOURCES` 删除 `workflow` 与 `system` 死项：workflow 派发进虚拟会话的
命令不再免确认，照常走 confirm 闸（虚拟会话无人应答即超时拒绝，fail-closed）。原因：
workflow_define/workflow_run 仅需 level-1，受信等于让 L1 用户绕过确认闸向任意会话投递
高危命令（提权面）。依赖 workflow 静默执行确认类命令的自动化会从「静默执行」变为
「超时拒绝」；如需恢复须自行抬高 workflow 工具档位（另行决策）。

### 会话级 thinking 开关（api-session-manager 0.7.0 / agent 0.12.0 / session-manager 0.10.0）

`SessionConfig` 新增 `think?: boolean`（`/session.set -t on|off` 设置、`/session.reset` 复位，
未设置继承 provider 全局配置）。**同批升级**：plugin-agent 0.12.0 与
plugin-session-manager 0.10.0 需一起升——平台级默认 think 由 session-manager 白名单式
逐字段解析，旧版会静默丢弃该配置字段。

---

## 2026-08-24（无 core 变更；各包独立版号）

本批 19 包：api-tools 0.7.0 / api-authority 0.6.0 / plugin-tools 0.6.0 /
plugin-authority 0.11.0 / plugin-agent 0.11.0 / plugin-scheduler 0.10.0 /
plugin-workflow 0.10.0 / plugin-tool-session 0.10.0 / plugin-subtask 0.11.0 /
plugin-llm-openai 0.10.0 / plugin-llm-deepseek 0.11.0 / plugin-embedding-openai 0.10.0 /
plugin-mcp-client 0.10.0 / plugin-user-relation 0.12.0 /
plugin-tool-system 0.9.5 / plugin-webui-client 0.12.1 / api-process 0.5.2 /
api-llm 0.10.1 / plugin-tool-code-runner 0.9.3。

### llm-openai / embedding-openai / llm-deepseek：baseUrl 语义改为「完整前缀」

插件不再向 baseUrl 硬拼 `/v1`，只拼端点名（`/chat/completions`、`/models`、`/embeddings`）。
与 plugin-asr-openai 的既有约定对齐；Gemini 等无 `/v1` 段的兼容端点
（`https://generativelanguage.googleapis.com/v1beta/openai`）从此可直接配置。

**迁移**（注意：config-sync 会在启动时把默认值物化进配置文件，所以不存在"未配置 baseUrl"的
存量部署——所有跑过旧版的配置文件里都已写着旧默认值）：
- llm-openai / embedding-openai：配置值恰为旧默认 `https://api.openai.com` 的，插件启动时
  **自动就地升级**为 `https://api.openai.com/v1` 并打 warn，无需手动迁移；
  自定义端点（聚合网关等）需自行在末尾补 `/v1`（如 `https://gateway.example` → `.../v1`）。
- llm-deepseek：官方端点 `https://api.deepseek.com` 无需改动（无版本段形态本就是官方文档写法，
  `/models` 此前也不带 `/v1`）；指向第三方 `/v1` 网关的需在 `baseUrl` 补 `/v1`。

### mcp-client：桥接工具默认档位不再是 public

外部 MCP 工具此前默认 `public`（等级 0 可达）。现默认改为按工具注解分档：
自称只读（`readOnlyHint`）→ `sensitive`（等级 1）；有破坏提示或未声明 → `restricted`（等级 2）。
server 配置的 `visibility` 字段新增 `auto`（新默认）与 `sensitive` 两值。

**迁移**：需要恢复旧行为（群成员直接可用）的部署，在对应 server 配置里显式设
`visibility: public`；已显式配置 `public`/`restricted` 的不受影响。

### 授权身份（actor）贯穿工具调用链：委派/子任务/工作流不再匿名执行

`ToolCallContext` 与 `ExecutionGuardContext` 新增可选 `actor` 字段（语义同
`IncomingMessage.actor`）：等级裁决与 owner 自动确认跳过按 actor 评估；`platform`/`userId`
恢复**会话/物理**语义（定时任务归属、平台档继承、记忆平台域、confirm 通道选路不再被
发起者平台覆盖）。`delegate_to_session` / `create_subtask` / `send_to_subtask` /
workflow 的 agent 与 send_message 节点现在都会透传发起者授权身份。

**行为变化**：此前这些路径的目标回合以匿名（等级 0）执行；现在以**发起者等级**执行——
依赖"子任务/委派天然低权"的部署需注意。actor 只从执行上下文 snapshot，LLM 无法经
工具入参指定（防提权）；匿名发起者的目标回合仍为匿名。

### user-relation：consolidate「落笔核实况」不变量

真合并删除的节点不再被同 pass 的派生回写（embedding hash / summary / PageRank）复活；
层级判定落边收进唯一入口（端点活性 + 实时查重 + 走门面）。无迁移动作——存量僵尸节点与
重复边会在后续 consolidate 轮次中被正常清理/去重。

## 0.10.0

契约包大改名 + 四个包的破坏性变更。这批**必须显式升级**，装到一半会同时装进新旧两份
同一契约（各带一份 `declare module`，类型一旦分叉就撞 TS2717，且被 `skipLibCheck` 静默吞掉）。

### 契约包改名（30 个旧名已 `npm deprecate`）

命名从「按插件命名契约」改成「按类型分层」：契约是 `api-*`，纯数据 schema 是 `schema-*`，
提供者实现是 `plugin-<类别>-<厂商>`。

| 旧名 | 新名 |
| --- | --- |
| `@aalis/plugin-<X>-api`（25 个） | `@aalis/api-<X>` |
| `@aalis/plugin-config-api` | `@aalis/schema-config` |
| `@aalis/plugin-message-api` | `@aalis/schema-message` |
| `@aalis/plugin-{deepseek,openai,ollama}` | `@aalis/plugin-llm-{deepseek,openai,ollama}` |

**迁移**：包名整体替换即可，导出符号未变。两个例外——

- `plugin-cron-engine-api` 是**拆包不是纯改名**：`CronEngine` / `useCronEngine` /
  `CronSubscribeOptions` 去了 `api-cron-engine`，但 6 个纯函数 + 2 个类型
  （`validateCronExpr` / `normalizeCronExpr` / `matchesCron` / `parseCronField` /
  `parseEverySeconds` / `dateFieldsInTimeZone` / `CronExprKind` / `ValidateResult`）
  去了新包 `@aalis/util-cron`。用到这些的要装两个包。
- **配置里的 LLM 模型引用要一起改**。`ref.provider` 存的是插件包名，`resolveLLMModel`
  拿它拼 `${provider}/${model}` 精确匹配，改名后旧 ref 一律落空。已持久化的会话级模型
  设置（WebUI 会话、`/session set -m`）也存着这个值，配置文件改完不代表会话跟着改。
  症状是「配置指向的模型不存在：<provider>/<model>」，服务其实注册得好好的。

### 破坏性变更

- **`@aalis/core` 0.10.0** —— `ServiceTypeMap` 现在字面为空，扩展点全部靠 `-api` 包的
  declaration merging 填。影响两处：① `ctx.getService('app')` 这类裸调用退化到
  `<T = unknown>` 兜底重载，要显式写类型参数；② 第三方插件的 `getService` 返回类型
  第一次真正受检——此前 core 内部一个相对说明符的 `declare module './services.js'`
  把接口绑到了第二个符号上，所有 `-api` 包的 augmentation 静默失效。修复后原本
  「能编过」的错误用法会开始报错。**只有裸说明符 `declare module '@aalis/core'` 是安全的。**
- **`@aalis/runtime` 0.10.0** —— 删除配置文件里的 `${VAR}` 环境变量插值与 `.env` 机制。
  密钥直接写进配置（配置文件本就不入库）。**这条是本批走 minor 而非 patch 的关键**：
  按 patch 发的话存量 `^0.9.0` 会自动吃到，配置里的 `${OPENAI_API_KEY}` 会变成
  字面量字符串直接发给上游。
- **`@aalis/plugin-authority` 0.10.0** —— ① `restrictedPolicy` 白名单不再救非 owner：
  它此前在「未授权救援」路径上跨身份生效，被封禁的负等级用户也能被捞回来；
  ② 降权即撤销该用户已有的会话级授予，不再等其自然过期。
- **`@aalis/plugin-webui-client` 0.10.0** —— `Operation` 要求 `minLevel`，必须与
  `plugin-authority` 同批升级。

### 其它

- `@aalis/plugin-package-manager` 的 core peer 下界抬到 `>=0.10.0`：它调用
  `restart({ rollback })`，而 0.9.x 的 `restart()` 不收参数、静默丢弃——市场更新失败后
  不会回滚，起来的是坏版本。

---

## 0.9.1

安全收紧与遗留清理。11 个包，其中 7 个有用户可见的行为变化——**权限收紧修的是非预期
的默认值，不是功能变更**，故走 patch。

### 安全（都是「默认 public」这个坑的实例）

- **`/clear` 的保护此前完全失效**：它原先挂在配置键 `visibilityOverrides` 上，该键在权限
  重构中失效（全仓零处读它），而指令注册时无任何 risk/visibility 声明 → 按默认落到等级 0。
  结果是任意 level-0 群成员可清空会话的消息/摘要/向量/图片。现按会话归属分场景：
  私聊 `confirm` 即可（会话归用户本人，清自己的记忆是自助行为），群/频道需等级 2 或 owner。
- **`/clear.all`** 从 `visibility:'restricted'` 改为 `risk:'dangerous'`——原写法拿到了等级 2
  但**漏了确认**，dangerous 一档同时推出两者。
- **`/authority`** 标 `risk:'sensitive'`（会披露他人权限等级）。
- **`plugin-subtask` 的 create/send_to/delete** 标 `sensitive`：每个子任务是一条独立的 LLM
  会话链，不受信任的调用方可连续调用放大 API 开销。只读的 check/wait 保持 public。
- **`plugin-tool-browser` 的 navigate/click/type/close_page** 标 `sensitive`：页面池是进程级
  共享 Map、取页时不校验会话归属，拿到 pageId 就能操作他人（含 owner）已登录的页面。
  只读的 get_text/get_links 保持 public。

新增 `test/plugins/tool-policy-guard.test.ts` 与 `clear-authorization.test.ts`：读**生效策略**
而非源码文本（防护机制异构，只有生效值可信），正反双向钉住——写类退回 public 会红、
只读被误伤也会红。

### 移除（均确认零消费面）

- session 配置的 legacy `model` / `llmProvider` 字段与其折叠逻辑（服务端 30 行 + 前端 13 行）
- `plugin-skills` 的 `skillsDir` → `skillsUri` 迁移分支
- `plugin-file-reader` 的 `fileRetentionMinutes` 配置项（schema 自身已标【已弃用】）
- `plugin-user-relation` 的 `MergeRejectRecord.aReinforcedAt` / `bReinforcedAt` 及孤儿方法
  `listMergeRejects`
- `plugin-webui-client` 中 `SessionConfigData` 的重复定义

### 文档

README 与脚手架模板里「core 在 0.x 内承诺向后兼容」的表述作废（0.7.0 / 0.9.0 均删过公开面）；
`core-contract.md` 增「1.0 之前的实况」一节列出删除清单与版本号语义。

## 0.9.0

本批 58 个包统一版号 `0.9.0`（未改动的包停在原版号）。**升级 core 必须同批升级
runtime 与所用插件**——兼容单位是整组。

### 破坏性变更

**`@aalis/core` 删除的公开面**

| 删除 | 替代 |
|---|---|
| `CORE_CONFIG_SCHEMA`、`ConfigSchema`、`SchemaField`、`SchemaFieldType`、`SchemaFieldTypes`、`SchemaGroup`、`SchemaArray` | 全部迁至新包 `@aalis/plugin-config-api`，import 改指该包 |
| `ctx.hasService(name)` | `ctx.getService(name) !== undefined` |
| `ctx.getServiceEntries(name)` | `ctx.getAllServices(name)`（返回项现含 `priority`） |
| `ctx.once(event, fn)` | `const off = ctx.on(e, (...a) => { off(); ... })` |
| `PluginManager.createInstance` / `removeInstance` | `register(module, config, instanceId)` + `unload(instanceId)` 组合；配置文件编排由调用方负责 |
| `ServiceContainer.has` | `get(name) !== undefined` |
| `EventBus.removeAll` | 无替代（绕过 dispose 链的所有权记录，刻意移除） |
| `ConfigManager.syncPluginDefaults`、`ConfigManager.trimUnknownFields`、`AppOptions.configSync` | 迁至 `@aalis/runtime` 的 `syncPluginDefaults` / `installConfigHotReload`；`startAalis({ configSync })` |

`PluginStatusEntry` 不再携带 `config` / `configSchema` / `defaultConfig`——它们是配置详情
不是内核状态，改由 `getPlugin(instanceId)` 从 `entry.config` / `entry.module` 读取。

**契约包删除的 helper**（均为 `ctx.getService` 的一行包装，无附加语义）：
`@aalis/plugin-asr-api` 的 `useASRService`、`@aalis/plugin-media-api` 的 `useMediaService`、
`@aalis/plugin-workflow-api` 的 `useWorkflowService`。直接用 `ctx.getService('asr' | 'media' | 'workflow')`。
（包名是当时的；这三个契约包后来分别改名为 `@aalis/api-asr` / `api-media` / `api-workflow`。）

**`declare module` 目标变更**：向 `SchemaField` / `SchemaFieldTypes` 做 declaration merging 的
包，目标从 `'@aalis/core'` 改为 `'@aalis/plugin-config-api'`。**merging 到旧目标不会报错，
只会静默失效**，务必检查。

### 新增

- **新包 `@aalis/plugin-config-api`**：配置表单词汇（`ConfigSchema` 全家 + `SchemaFieldTypes`
  扩展点 + `CORE_CONFIG_SCHEMA`）。零依赖纯类型包。依赖它请用宽区间
  `>=0.9.0 <1.0.0` 而非 caret——0.x 的 caret 锁死 minor，会在加词汇时强制全生态级联重发。
- **第四内核原语「贡献点」**：`ctx.contribute(point, spec)` / `ctx.collect(point)`。
  多方向同一产物各交一块，内核保证 id 幂等、`(槽, 全局键)` 确定性排布、单块错误隔离，
  且**从不执行插件代码**。首个贡献点 `agent:prompt`（提示词组装）。
- **`ctx.hooks` 摊平为 `ctx.runHook(hook, data, defaultAction?, opts?)`**：六动词对称
  （on/emit、provide/getService、middleware/runHook），不再发布可持有的对象句柄。
- **可等待的异步 dispose**：`ctx.disposeAsync(timeoutMs?)`，`onDispose` 返回的 promise
  真正被等待（逐项超时护栏防卡死停机）。已有拆卸在飞时 join 而非早退。
- **前缀缓存命中上报**：`ChatResponse.usage.cachedPromptTokens`（DeepSeek 的
  `prompt_cache_hit_tokens` / OpenAI 的 `prompt_tokens_details.cached_tokens`）。
  `undefined` = 不可知，`0` = 明确无命中，勿用 `?? 0` 抹平。

### 修复

- **自动摘要压缩静默失效**：历史探测条数曾写死 200 并兼作阈值判定样本，导致
  `threshold > 200` 的配置下压缩分支永不进入、零日志。改为由配置推导且保留原下限。
- **停机竞态**：`App.stop()` 撞上在飞的 bounce/unload 时，shutdown 请求被单飞排队后立即
  返回，拓扑逆序编排落空，下游插件的落盘可能写进已关闭的连接。现在先等状态机静置。
- **贡献点两条守卫**：已 dispose 的 Context 上 `contribute` 被拒（否则会顶掉同 id 活实例的
  条目并被连带删除）；退订时摘除登记表条目（否则动态 id 场景无界增长）。
- **流式 usage 丢失**：`if (!delta) continue` 排在 usage 提取之前，导致挂在 `choices: []`
  收尾帧上的 usage 整帧被跳过。两家适配器均已修正顺序。

### 升级须知

1. **只升 core 不升 runtime 会静默丢三项**：`aalis.config.yaml` 的 defaultConfig 回填、
   schema 外字段裁剪、配置文件热重载。不报错、不崩、插件功能正常，但配置文件不再被维护。
2. **旧插件 + 新 core 会炸**：以下已发布版本调用了被删 API，需同批升级到 0.9.0——
   `plugin-webui-server@0.5.2`（加载期失败）、`plugin-tool-system@0.5.2`、
   `plugin-session-manager@0.5.3`、`plugin-office@0.5.0`（三者激活期失败）、
   `plugin-commands@0.5.4`、`plugin-media@0.5.3`（运行期失败）。
3. **第三方插件**：core peerDep 建议写 `>=0.9.0 <1.0.0`（若用了 0.9 新 API）。
   本仓禁用 caret——`^0.x` 只匹配单个次版本，会把插件锁死。
4. **1.0 之前 core 的公开面可能在次版本被删**（0.7.0 与 0.9.0 均已发生）。宽 peerDep 区间
   只是「没用新 API 的插件不必随次版本重发」的便利，不是兼容性承诺。
