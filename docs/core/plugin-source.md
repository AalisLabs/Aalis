# 插件来源契约

**包名**: `@aalis/core`  
**源码**：`packages/core/src/plugin-source-contract.ts`  
**实现**: 本包的 `createHost` 在根上提供，发现与导入经宿主交来的加载器做（见 [宿主的装配](host.md)）

## 概述

插件从哪里来由宿主负责，`App` 只接收已定义好的插件（`app.plugins.register`）。契约是四件事，都从 `@aalis/core` 引入：

- `pluginSource` 描述符（服务名 `plugin-source`）：宿主的热扫描入口。经 `createHost` 装配的宿主总在根上提供它（加载器交回的是一张固定的表时，重扫只是再问它一遍）；不经 `createHost`、自己编排的宿主没有可重扫的来源时可以不提供。
- `declaresPlugin(manifest)`：包是不是插件。两个加载器与包管理共用这一份判定。
- `pluginDefinitionOf(mod)`：插件包的入口判定。两个加载器共用这一份判定。
- `declaredProvidesOf(manifest)`：包清单里声明要提供的服务名。本地已装的包与安装源上的清单共用这一份读法。

## 服务接口

```ts
interface PluginSourceService {
  rescan(): Promise<string[]>;
  loaded(name: string): boolean;
  declaredProvides(name: string): string[] | undefined;
  loadFailure(name: string): string | TextRef | undefined;
  reload?(name: string): Promise<boolean>;
  addDirectory?(dir: string, options: { shared(specifier: string): boolean }): PluginDirectory;
}

interface PluginDirectory {
  sync(): Promise<void>;
  remove(): Promise<void>;
}
```

- `rescan()` 重新发现插件，登记新出现且尚未注册的插件，以及配置文档里尚未注册的 `name:suffix` 实例（所属模块早已注册的也登记）。
- 返回值只列出其中的主实例名（插件名，即包名）。
- 兑现时，这批新登记的实例各自这一次初始化已落定。`rescan()` 不等没起激活的实例（停用着的、缺条件的），也不等别的插件。要判断某个插件是否就位，看 plugins 服务的注册表（`getStatus()`），不看返回值。
- 同一个包的导入交叠时（两次 `reload(name)`、两遍 `rescan()`，或两者各一次），以后开始的那一次为准：它看到的来源更新。先开始的那一次落定得再晚也不登记、不换上，也不改 `loadFailure(name)` 记下的原因，还没导入到这个包的不再导入。一次导入是一遍 `rescan()` 或一次 `reload(name)` 对这个包名的全部尝试，先后按调用的先后算：同名的包发现了几份、前面的没导入成接着试后面的，算同一次。
- `loaded(name)` 回以 `name` 登记的主实例是不是经本来源加载的（插件名即包名，即名为 `name` 的包加载上了没有）：没有登记或宿主绕过插件来源直接登记的回 `false`。名字已登记时本来源不再加载同名的包：要判断某个包装没装上，看它，不看名字登记了没有。
- `declaredProvides(name)` 回名为 `name` 的插件包在包清单（`package.json` 的 `aalis.service.provides`）里声明要提供的服务名，按这个包在册的实例回答：主实例在册看主实例，不在时看同一个包在册的 `name:suffix` 实例。没有在册的实例、或它是宿主绕过插件来源直接登记的时回 `undefined`，读不到包清单；包没有声明或清单读不出来时回空数组。这是包自己的说法，不看它此刻有没有在跑；它实际在提供什么，看服务的登记（`services.inspect` 每一条的 `seat`）。诊断据它认出停用、出错或在等依赖的插件会提供什么（见 [缺与在等的共享判据](../services/doctor.md#缺与在等的共享判据-unmetdependencies) 的 `declared`）。
- `loadFailure(name)` 回名为 `name` 的包上一次导入没成的原因，一句给人看的话：包名不能作插件名（带 `:`，是 `root`、空白，或 `__proto__` / `constructor` / `prototype`）、导入时抛出的错误信息、入口没有默认导出插件定义、定义的 `name` 与包名不同，或登记它、给它换上新定义时出的错（如按它的 schema 同步不了配置）。宿主自己的话是文字对象（`TextRef`），按读者的语言渲染；接住的报错带文字对象的给它，否则给 `message`。上一次导入成了、或没有导入过它时回 `undefined`。包发现了却没加载上（`loaded(name)` 为 `false`）、`reload(name)` 回 `false` 时问它。
- `reload(name)` 重新导入名为 `name` 的包的代码，让它在册的各实例（主实例与 `name:suffix` 实例）换上新定义重载：宿主接了配置同步的，各实例的配置先按新定义的 schema 同步；再各自关掉这一次激活、按新定义再起，与 plugins 服务的 `reload` 换定义同一语义（停用着的只换不起）。只换经本来源加载的包；同名的包发现了几份时，前面的没导入成就试后面的，与启动时加载哪一份同一口径。兑现时各实例这一次重载已落定，全部实例都换上了新定义回 `true`。回 `false` 是没换成或没全换成，原因已记日志：包不是经本来源加载的、发现不到了、新代码导入失败或交不出同名的插件定义、重新导入途中这个包又开始了一次导入、重新导入成功后加载器判定来源已撤掉（那时还没换的实例不换）、重新导入途中它的各实例已卸掉、重新导入途中宿主开始了停机、某个实例的配置按新定义同步时出错（那个实例不换）、新定义没有声明 `reusable`（在册的 `name:suffix` 实例不换上它）、发出某个实例的重载之前它已不是经本来源登记的（那个实例不换），或 core 拒收了新定义；调用方要一个确定的结果就重启。宿主不能重新导入代码时不提供这个方法。
- `addDirectory(dir, { shared })` 把安装集之外的一个目录（本机绝对路径，须已存在）接成插件来源：下面每个真实的子目录是一个插件包，认法与安装集里的相同，发现时排在安装集之后（同名的包安装集里的优先）；只装真实路径落在这个目录里的模块，符号链接的子目录不收。`shared` 定目录里的模块引哪些包时与宿主共用一份：收到的是包名或包名加子路径，交回 true 的从宿主的安装集解析（包自己文件夹里另有一份也不用，宿主那里解析不到才照常解析），交回 false 的取包自己文件夹里的；内核与目录里的插件用到的契约包要共用。接上时不装载：装载与之后的更新都由调用方经交回的 `sync()` 叫宿主做，什么时候调由调用方定（如监听到目录变动之后）。`sync()` 把目录下现在的插件包与上一遍见到的比（第一遍当作上一遍什么都没有），新出现的装载，入口所在目录里的文件或包清单变了的重新导入，不在了的把它在册的各实例卸下，名字被别处来的同名插件占着的不动；兑现时这一遍的动作都已落定，失败的只记日志、不拒绝；各遍依次做，同一个目录上一次接上的还没撤完的，等它撤完再对；宿主开始停机之后、`remove()` 之后调的什么都不做。`remove()` 撤掉这个来源：之后的发现不再看这个目录，已经导入、还没登记的不再登记；卸下调用之后在册的、定义出自这次接上的目录的各实例，兑现时注册表里没有这样的实例，卸不下的只记日志、不拒绝；宿主开始停机之后调的不等，那些实例由停机关掉。插件接的目录归它那一次激活：关闭时自动撤掉，关闭不等目录里的插件卸完（它们可以提供接目录的插件必需的服务，要等后者关完才关得了），提前不要的才自己调 `remove()`；在自己的初始化与清理里调 `sync()`、`remove()` 都不要等，它们可以要卸下这样的插件；激活已被定下要关时再接的不接上，交回的句柄什么都不做。目录已经接着时抛错。宿主不能从安装集之外装载代码时不提供这个方法。Node 宿主的装载规则见 [runtime 文档](../architecture/runtime.md#安装集之外的插件目录)。

本服务由 `createHost` 以本描述符独占登记在根上，发现与导入经宿主交来的加载器 `PluginLoader` 做：冷启动时把发现的插件连同配置文档里的配置（解析密钥引用后）与停用标记逐个交给 `app.plugins.register`。名字已登记的不再导入（宿主直接登记的另告警）；同一轮发现到同名的几份，头一份导入成了的占住这个名字，后面同名的不再导入，告警点名两处来源，前面的没导入成时照常导入后面的，不记这条同名的告警。Node 宿主的两个加载器重新导入一个包时，包目录里的模块（含嵌在里面的 `node_modules`）整份重新求值、读盘上现在的文件（ES 模块换一个模块地址导入，CommonJS 模块先从 `require` 的缓存里删掉），包目录之外的依赖仍是全进程一份；换下的那一份模块留在进程里。有几种改动重新导入之后仍不生效，见 [architecture/runtime](../architecture/runtime.md)「安装集之外的插件目录」里讲重新导入的那一条。插件定义的 `name` 必须与包名相同，不一致的包在发现时报错拒载。扫描范围由加载器决定：`createNodeModulesPluginLoader` 读取项目 `package.json` 的直接依赖，`createFsPluginLoader` 扫描 `packages/` 目录。

## 消费方

没有它也能降级的消费方以 `optional(pluginSource)` 声明，宿主不提供时自行降级；离不开它的（如下表的 `plugin-custom-plugins`）以 required 声明，宿主不提供时停在 pending：

```ts
import { optional, pluginSource } from '@aalis/core';

// uses: { source: optional(pluginSource) }
const names = source.present ? await source.use.rescan() : [];
```

| 插件 | 用途 | 宿主未提供时 |
|---|---|---|
| plugin-package-manager | 装完新包后让宿主发现它，按 `loaded` 判它装没装上；卸载时按主实例认：主实例是经它从这个包加载的，就卸掉这个插件名下的全部实例，插件名被宿主直接登记的占着，就只卸包；卸载前的服务依赖者闸按 `declaredProvides` 认出目标马上就提供的服务 | 视同本次没有新插件、已登记的都不是经它加载的：声明为插件的包报未加载，插件名已登记的报被宿主直接登记的插件占用，卸载时只卸包；依赖者闸只按此刻的服务登记判 |
| plugin-webui-server | `POST /api/plugins/scan`；插件列表每一行的 `declaredProvides`，未启动的原因与「需要处理」按 `declaredProvides` 追根 | 扫描返回 503；列表行不带 `declaredProvides`，没在跑的提供者认不出 |
| plugin-doctor | 诊断的未就绪与在等按 `declaredProvides` 追根 | 没在跑的提供者认不出 |
| plugin-custom-plugins | 经 `addDirectory` 把内容目录 `self:/custom-plugins` 接成插件来源，目录变了叫宿主对一遍（required） | 停在 pending；宿主提供了 `plugin-source` 却没有 `addDirectory` 时激活失败 |

各方读到 `undefined` 都当作没有声明。

## 包是不是插件

```ts
function declaresPlugin(manifest: unknown): boolean;
```

`package.json` 的 `keywords` 含 `aalis-plugin` 即是插件；读不到（`undefined`）或 `keywords` 不是数组都不是。加载器只收这样的包，包管理据它分开「本就不是插件」（如前端界面包）与「声明为插件却没加载上」。每类包各带自己的类型关键词（契约 `aalis-api`、前端 `aalis-interface`、工具库 `aalis-util`、核心 `aalis-core`、工具链 `aalis-runtime`），都不带 `aalis-plugin`。

## 入口判定

```ts
function pluginDefinitionOf(mod: unknown): PluginDefinition | null;
```

模块的 `default` 须是 `definePlugin` 的产物，即带非空 `name` 与 `apply` 函数的对象；对不上返回 `null`。`default` 为函数或类时不算插件定义。它们继承了 `Function.prototype.apply`，只检查 `.apply` 会误判。对普通函数 `fn` 调用 `fn.apply(caps)` 时，能力对象 `caps` 用作 `this`，函数体会执行，但函数收不到任何实参。

## 包清单声明的服务

```ts
function declaredProvidesOf(manifest: unknown): string[];
```

`package.json` 的 `aalis.service.provides` 里的字符串：这个包声明要提供的服务名。读不到、没有声明或不是数组时为空数组，数组里不是字符串的项略过。本地已装的包与安装源上的清单同一读法：市场卡片的「提供」与按服务搜都按它读。

## 相关

- Node 宿主的加载器与装配序：[architecture/runtime](../architecture/runtime.md)
- 插件包的 `aalis-plugin` 关键词（加载器的发现门）：[guide/third-party-plugin](../guide/third-party-plugin.md)
- 包清单的 `aalis.service`：[concepts/manifest-metadata](../concepts/manifest-metadata.md)
