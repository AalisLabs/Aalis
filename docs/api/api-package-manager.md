# api-package-manager — 包管理契约

**包名**：`@aalis/api-package-manager`  
**源码**：`packages/api-package-manager/src/index.ts`  
**实现**：[@aalis/plugin-package-manager](../plugins/plugin-package-manager.md)

## 概述

本包定义 `packageManager` 描述符（服务名 `package-manager`）、服务接口 `PackageManagerService`、安装的结果 `InstallResult`、卸载的选项 `UninstallOptions` 与更新用的 `UpdateTarget` / `UpdateResult`，不含实现。装卸都落在宿主安装集（`host-paths` 的 `app`）`package.json` 的 `dependencies`：Node 宿主的 npm 加载器只从那里发现插件。

## 服务接口

```ts
interface PackageManagerService {
  install(npmPkg: string): Promise<InstallResult>;
  uninstall(pluginName: string, options?: UninstallOptions): Promise<{ ok: boolean; message: string | TextRef }>;
  serviceDependents(name: string): string[];
  registry(): Promise<string>;
  update(targets: UpdateTarget[]): Promise<UpdateResult>;
}

interface InstallResult {
  ok: boolean;
  message: string | TextRef;
  plugin?: string;
}

interface UninstallOptions {
  removeConfig?: boolean;
}

interface UpdateTarget {
  name: string;
  version: string;
}

interface UpdateResult {
  ok: boolean;
  message: string | TextRef;
  conflicts?: Array<string | TextRef>;
  restarting?: boolean;
}
```

- `install`：装进根 `dependencies` 与 node_modules，随后经宿主的 `plugin-source` 热扫描让加载器发现它。只接受插件（`aalis-plugin`）与客户端（`aalis-interface`）包。主实例已从这个包加载时只能重装运行中的那一版（`npmPkg` 写明这个版本号）：写了别的版本、不写版本、写范围或标签，以及认不出运行中是哪一版的，在动 `package.json` 与 node_modules 之前拒绝，返回 `ok: false`、不带 `plugin`，`message` 写明运行中的版本、换版本要用 `update`（热扫描不重载已加载的插件，装上别的版本只换了盘上的，又没有 `update` 的预检与回滚凭据）。装后等主实例这一次激活的结局定下再读它的状态：激活失败、转为 `error` 态（如缺配置）时仍返回 `ok: true`，`message` 说明激活失败及原因，初始化失败、回滚还没做完（状态是 `deactivating`，失败说明已有）的同样这么说；本插件开始关闭而不再等时还在激活、或在等 required 依赖时同样返回 `ok: true`，`message` 说明尚未激活，正在关、没有失败说明的同还在激活。主实例以停用态登记的（配置文档里留着它的停用标记）同样返回 `ok: true`，`message` 说明它处于停用状态。本插件开始关闭时它还没登记、名字也没被宿主直接登记的插件占着的，热扫描可能还没走到登记这一步：返回 `ok: true`、不带 `plugin`，`message` 说明没等到它加载。装上的插件已登记时 `plugin` 是它的主实例 id，即包名（插件名即包名），界面据它打开这个插件；客户端这类不进插件列表的包与没装成的不给。就位看以包名登记的主实例是不是从这个包加载的（`plugin-source` 的 `loaded`）：声明为插件却没被加载的（含定义的 `name` 与包名不同、发现时被拒载的）返回 `ok: false`，`message` 写出插件来源记下的原因（`plugin-source` 的 `loadFailure`），没记下原因时写要查的几处；插件名被宿主直接登记的插件占着（加载器跳过了它）的，`message` 写明这一点。
- `uninstall`：从根 `dependencies` 摘掉并执行 npm uninstall，卸掉它的全部实例并清掉它们的停用标记（否则重装时带着上次的停用态登记）。卸实例只发起、不等它们关完：清理不返回时照样整理配置并返回。类型、撤销通道、来源与服务依赖者几道闸都在服务层，被拒时返回 `{ ok: false, message }`。配置段与它们引用的密钥默认留着，重装后照原配置启动，与在终端里 `npm uninstall` 一致；`options.removeConfig` 为 `true` 时一并删掉各实例的配置段，落盘后只有这些段引用的密钥随之删除（`host-config` 的 `removePluginConfig`）。宿主未提供配置文档时，市场在回执中说明未处理配置与密钥。配置文档没有要改的就不写配置文件；写了却没写成时包已卸掉，仍返回 `ok: true`，`message` 写明原因与要手动删的残留。插件名被宿主直接登记的插件占着（不是经 `plugin-source` 从这个包加载的）时只卸包，那个插件的实例、配置与服务依赖者闸都不动，`message` 写明这一点。安装集里没有这个包、而插件来源从别处加载了它（如数据目录 `self/custom-plugins` 里她写的插件）时返回 `ok: false`，`message` 写明卸载不适用、删掉它的文件夹即可卸下。
- 停用、重启与停机时，提供者开始关的那一刻（这次激活的中止信号断开）打断在途的 npm。已经动过文件的，等 npm 退出后还原 `package.json` 与锁文件的原始字节和访问权限位（原本没有锁文件的删掉），三个操作都回 `ok: false`，`message` 写明没有生效、node_modules 可能与它们不一致，在安装目录执行 `npm install` 即可对齐；还没动文件就中止的写已中止、没有改动；还原本身失败的写明哪份没还原、原因。提供者的清理（`onDispose`）等这些做完才算关完，同一个 id 的新实例在此之前不启动；开始关之后新来的操作回「包管理正在停用」。
- npm 本身失败（连不上源、源上没有、权限、磁盘、平台不支持、peer 冲突、浏览器下载、原生模块编译）时，三个操作的 `message` 只写认出的原因与修法，npm 的整段输出记进日志；认不出的写 npm 的最后一条报错，并指向安装排障页。`update` 的预检遇到不是 peer 冲突的失败时同样写原因（「依赖预检没跑成：…」），不报成冲突。
- `serviceDependents(name)`：卸载 `name` 会打断的插件——`name` 的某个实例正在提供的某个服务没有别的登记方（宿主的根或别的插件）正在提供（「正在提供」指已激活或激活中；正在关、已停用、激活失败或等待依赖的提供者不算），而这些插件 required 该服务（已停用的不算，正在关的照算）。`name` 的实例只是在等别的插件启动时（pending，按 [缺与在等的共享判据](../services/doctor.md#缺与在等的共享判据-unmetdependencies) 不缺什么）马上就会提供，照样算在提供；`name` 的实例正在关时还没定下来、关完可能再起，与激活中同样对待，它声明的服务照样算在提供；它的实例都没在提供时（如待配置、激活失败、停用，或 pending 而缺服务）卸掉它断不了谁，为空：依赖方本来就缺这个服务，换一个提供者时可以先卸后装。`name` 是插件名，即包名；这个名字被宿主直接登记的插件占着时卸的只是包，为空。卸载闸与市场的卸载前预警共用这一份判定。
- `registry()`：安装与更新实际使用的 npm 源，即在安装集目录执行 `npm config get registry` 的结果（去掉尾部斜杠），首次成功后缓存；查询失败时拒绝且不缓存，下次调用重查。市场的最新版与「可更新」按它查，才与真正装到的版本一致。作用域源（`@scope:registry`）不在此列。
- `update(targets)`：整批更新到指定版本。原地重载要求安装前后都能读取依赖树。更新目标保留且两次都能解析的依赖（含包内嵌套依赖）版本须保持不变，目标新增或去掉依赖本身不触发重启。其他保留的包版本须保持不变，它们解析到的依赖版本和可用性也须保持不变。更新目标还须全部由插件来源加载，既不承载撤销通道（市场页、它的服务端与包管理自己），也不提供该通道直接或间接依赖的必需服务。满足上述条件时，市场逐个调用插件来源的 `reload` 原地换上新代码，全部换上就不重启（调用方不点名自己所在的包，否则它关闭时等这次调用就等不到头），`ok` 为 true、`restarting` 为 false，`message` 写明已换上新代码；有一个没换上、插件来源记下了导入没成的原因（`plugin-source` 的 `loadFailure`：新代码导入失败、交不出同名的定义）时停下，照回滚凭据就地装回更新前的版本：还原 `package.json` 与锁文件，都还原了再钉回旧版装一遍（与重启回滚交给宿主的是同一份），`ok` 为 false，`message` 写出原因；导入失败的与排在它后面的还跑着旧代码，排在它前面、已换上新代码的随一次不带回滚凭据的重启换回（`restarting` 为 true；宿主不能重启时为 false，`message` 写明手动重启后换回），没有这样的包时不重启；装回没做完（文件没还原成就不再装，或钉回旧版的安装失败）时不重启，`message` 写明怎样手动装回。不满足上述原地重载条件，或重载失败而插件来源没有记下原因（如内核拒收了新定义）时，市场请求宿主重启。必须整批提交：peer 冲突只有对整张版本映射一次预检才能发现，逐个更新还会重启多次、中间态半新半旧。`restarting` 时进程即将退出，调用方要在退出前发出响应；装完而宿主不能重启（嵌入宿主不提供 `host-restart`、或应用已开始停机）时 `ok` 为 true、`restarting` 为 false，`message` 写明原因、手动重启后生效，包管理操作照常可继续；预检发现依赖冲突时，`conflicts` 列出冲突要点。npm 非零退出时，市场只把失败码 `ERESOLVE` 认作冲突。

## 获取方式

```ts
import { packageManager } from '@aalis/api-package-manager';
import { definePlugin, optional } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

export default definePlugin({
  name: '@acme/plugin-example-market',
  uses: { packageManager: optional(packageManager) },
  apply({ packageManager }) {
    // 在处理指令或请求时调用，不要在 apply 里直接装包（每次激活都会装一次并触发重扫）；服务缺席时 present 为 false
    async function install(npmPkg: string): Promise<string | TextRef> {
      if (!packageManager.present) return '没有包管理服务';
      return (await packageManager.use.install(npmPkg)).message;
    }
    // 把 install 挂到指令或路由的处理函数上
  },
});
```

## 消费方

| 插件 | 用途 | 服务缺席时 |
|---|---|---|
| [plugin-webui-server](../plugins/plugin-webui-server.md) | 市场的安装、卸载、更新路由与卸载前预警；按 `registry()` 查最新版与可更新 | 三条路由返回 503，依赖图的 `serviceDependents` 为空，市场列表仍可浏览（最新版退回检索源查） |

## 实现者

- `@aalis/plugin-package-manager`（源码 `packages/plugin-package-manager/src/index.ts`）。起 npm 的每一处（查安装源、看包类型、安装、卸载、更新的预检与安装）用的环境由网络服务按本实例的出口给（[network 服务](../services/network.md) 的 `childEnv`）：宿主环境去掉代理变量一族，经代理出口时写上出口的代理地址与 `NO_PROXY`，直连时不写。
