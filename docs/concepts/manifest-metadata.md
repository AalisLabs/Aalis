# 插件清单元数据：两套独立元数据源（manifest metadata）

**适用对象**：编写或维护 Aalis 插件的第三方作者。

## 概述：为什么插件作者要关心它

一个 Aalis 插件会把元数据写在两个互不相通的地方。它们由不同的代码、在不同的时间读取，用途也不同。

| 源 | 写在哪 | 谁读 | 何时读 | 干什么 |
|---|---|---|---|---|
| **A. 运行时定义** | `export default definePlugin({ uses, … })` | **core**（`PluginManager`） | 插件**已安装并加载进进程后** | 定激活条件与关闭的先后 |
| **B. 安装前披露源** | `package.json` 的 `aalis.service.{provides,required,optional}` | **webui-server 的市场路由**（`provides` 另有诊断、管理界面与包管理读，见下文） | 插件**还在 npm 上、尚未安装时** | 给用户看「装它会引入/需要哪些服务」 |

关键事实是：**core 永远不读 `package.json`，市场在装前只读得到 `package.json`。** 装上并加载之后，市场的依赖图另读运行中插件的 `uses`，提供的服务仍读包清单。作为作者，你需要把两边写成一致：`aalis.service.required` / `optional` 对应 `uses`，`aalis.service.provides` 对应 `apply` 里经 `provide.use` 实际发布的服务。本仓库用 `test/architecture/manifest-parity.test.ts` 守第一方插件的 `required` / `optional`：核对源是 default 导出的定义对象，`uses` 经 core 的 `dependencies` 展开、按每项是否 required 分开（`optional()` 包装走同一套归一化，内置能力与其余服务同样计入）。

除了这两套服务元数据，`package.json` 上还有几个纯关键词或标记门：`keywords` 里的类型词（如 `aalis-plugin`）决定一个包能不能被当插件加载、在市场归到哪一类；`aalis.client` 决定它能不能被当前端发现。顶层的 `displayName` 是装前的显示名，见下文「顶层 `displayName`」。

> 运行时 DI 的**语义**（`uses` 里 required 与 optional 如何选、发布服务的约定、`follow`）已在 `docs/plugin-author-guide.md` 第 2–3.5 节详述，本文不重复。

---

## 源 A：运行时定义（core 读）

### 加载器只认 default 定义

两加载器共用 `@aalis/core` 的 `pluginDefinitionOf`：入口的 **default 导出**须是 `definePlugin` 的产物（带非空 `name` 与函数 `apply` 的对象）。具名导出、函数 default、类 default、普通对象都会 warn 并跳过——「装了没反应」必须出声。default 为函数或类不算：它们天然继承 `Function.prototype.apply`，只查 `.apply` 会把函数误当插件。

宿主的插件发现（在 `@aalis/core` 的 `createHost` 里）拿到定义后逐个交给 `app.plugins.register` 注册。定义的 `name` 必须与包名（`package.json` 的 `name`）相同：插件名即包名，配置键、实例 id、热扫描与卸载都按它认；不一致的包在发现时报错拒载。

典型入口（以 `@aalis/plugin-tools` 为准）：

```ts
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { backgroundTasks, tools } from '@aalis/api-tools';
import { config, definePlugin, lifecycle, logger, optional, ownHostConfig, provide } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-tools',
  displayName: '工具注册表',
  subsystem: 'agent',
  configSchema,
  uses: {
    logger, provide, events, lifecycle, config,
    sessionFields,
    document: optional(ownHostConfig),
    storage: optional(storage),
    sessionManager: optional(sessionManager),
    gateway: optional(gateway),
  },
  apply(caps) {
    // …
    caps.provide.use(tools, new ToolRegistry(caps.logger.use, tasks));
    caps.provide.use(backgroundTasks, tasks);
  },
});
```

对应的 `aalis.service`：`provides` 为 `tools`、`background-tasks`；`required` 为 `config`、`events`、`lifecycle`、`logger`、`provide`、`session-settings`；`optional` 为 `storage`、`host-config`、`session-manager`、`gateway`。

`configSchema` 由 `@aalis/schema-config` 经 declaration merging 挂到 `PluginMeta` 上，是配置的唯一声明来源。`extends` 由 `@aalis/api-webui` 挂到 `PluginMeta`，写在 `definePlugin({ extends: { events, hooks } })` 里，供前端展示；webui-server 读 `entry.definition.extends`。

### `uses`：激活条件与关闭的先后

未包 `optional()` 的服务计入激活条件：每个都有站得住的提供者才会激活（[内核语义契约](../design/kernel-contract.md)规则 5、6）；它与提供者都要关时，提供者等它关完才开始关（required 互相等的除外，见规则 13）。包了 `optional()` 的不计入激活条件，缺席不拦激活，到场后自动接上（缺席时 `present` 为 false，访问 `use` 的成员抛错）。内置能力与 `plugins` 由根激活提供、始终在场，插件不会因它们而等，关闭的先后也不因它们而变；`events` / `hooks` / `contributions` / `hostConfig` 由插件或宿主提供，与其他外部服务一样计入激活条件。

### 提供的服务：以实际发布为准

插件在 `apply` 里经 `provide.use` 发布服务，从发布起这个服务就算有人提供。哪个插件此刻在提供什么，看服务的登记：`services.inspect(服务名)` 的每一条带登记方的位次 `seat`（宿主的根是空串，插件是它的实例 id）。

以任何逻辑身份登记的条目（含以 `entryId` 替别的包登记的）都计入登记的激活；别的激活登记的同 id 条目不算。

---

## 源 B：`package.json` 的 `aalis.service`（市场读）

core 完全不感知这块。市场路由从 npm registry 的 packument 读取 `aalis.service` 和依赖名，做安装前披露：卡片与搜索读所选渠道选出的那一版（默认档是 `latest` 标签指的那一版），版本详情与装前的依赖披露读请求给的那一版（卡片上的版本，或在详情里选中的版本）。`provides` 另有三处读者，宿主的插件来源（`plugin-source` 服务的 `declaredProvides`）按插件名交出它：诊断靠它认出停用、出错或在等依赖的插件会提供什么（这些插件此刻没有登记，只有这一处认得出）；管理界面的插件详情把它与插件实际在提供的服务并排显示；包管理卸载前预判会断谁时，靠它认出在启动的插件马上会提供什么。

`PluginManifest.service` 的形状：

```ts
service?: { required?: string[]; optional?: string[]; provides?: string[] };
```

写法（以 `@aalis/plugin-scheduler` 的形态为准：字符串服务名，与描述符 `.name` 对齐）：

```jsonc
{
  "name": "@aalis/plugin-scheduler",
  "keywords": ["aalis", "aalis-plugin"],
  "aalis": {
    "service": {
      "required": ["config", "cron-engine", "events", "lifecycle", "logger", "provide", "tools"],
      "optional": ["storage", "webui-server"],
      "provides": ["scheduler"]
    }
  }
}
```

用户在 WebUI 市场点开一个还没安装的包时，前端展示「装它会新增哪些服务、需要哪些、可选用哪些」。安装之前 core 拿不到运行时定义，只能靠这份静态声明。市场另显示包里的 README，它是写给使用者看的：装之前要让人知道的事（要填什么、数据发到哪、要另装什么）写在那里。

> `aalis.service` 与「安装后」披露不是一回事。插件装好并运行之后，它依赖什么以 core 状态里的 `uses` 为准（`PluginStatusEntry.uses`，每项标明 required 或 optional），它在提供什么以服务的登记为准。`aalis.service` 与它们一旦漂移，「安装前 / 安装后」的披露就不一致。

`create-aalis-plugin` 生成的 `aalis.service` 总有 `required: ["logger"]`（对应生成的 `uses: { logger, … }`）；勾选了扩展点时再写出对应的 `optional`（与 `uses: { tools: optional(tools), … }` 对齐）。一旦你经 `provide.use` 发布新的服务或改 `uses`，要同步 `package.json`。

---

## 两套源必须一致

| 源 A（`definePlugin`） | 源 B（`package.json`） |
|---|---|
| `apply` 里 `provide.use(scheduler, …)` 发布的服务（描述符 `.name === 'scheduler'`） | `aalis.service.provides = ["scheduler"]` |
| `uses` 里未包 `optional()` 的服务（内置能力与宿主服务同样计入） | `aalis.service.required` |
| `uses` 里 `optional()` 包装的服务 | `aalis.service.optional` |

第一方核对：`test/architecture/manifest-parity.test.ts` 对每个 `keywords` 含 `aalis-plugin` 的包 `import()` 源码入口，要求 default 是插件定义，并逐项比较后两组名字，另核对顶层 `displayName` 等于定义 `displayName` 的原文。第一组在定义里没有对照项，要作者对着 `provide.use` 写对。比对走编译后的导出（或源码入口的 default），不要用正则扫源码——嵌套数组（如工具参数 `required: ['urls']`）会假阳性。

第三方仓库没有这条测试时，应用同一规则自己做 CI。

---

## 类型/标记门：`keywords` 与 `aalis.client`

### `keywords` 类型词：加载门 + 市场分类

唯一判定「这是不是可加载插件」的依据，是 `keywords` 含 `'aalis-plugin'`：

```ts
export function declaresPlugin(manifest: unknown): boolean {
  const keywords = (manifest as { keywords?: unknown } | null | undefined)?.keywords;
  return Array.isArray(keywords) && keywords.includes('aalis-plugin');
}
```

这个纯函数在 `@aalis/core`，两个加载器与包管理共用。每类包打各自的类型词，互斥：

| 包类型 | 类型关键词 | 会被当插件加载？ | 市场归类 |
|---|---|---|---|
| 功能插件 | `aalis-plugin` | 是 | `plugin` |
| 契约/SDK（`*-api`） | `aalis-api` | 否 | `api` |
| 纯数据 schema（`schema-*`） | `aalis-schema` | 否 | `schema` |
| 客户端（网页前端与终端客户端） | `aalis-interface` | 否 | `interface` |
| 工具库（`util-*`） | `aalis-util` | 否 | `util` |
| 核心 / 工具链 | `aalis-core` / `aalis-runtime` | 否 | （不进市场检索五类） |

市场按类型词分类（`classifyPackage`），五类各发一条 npm 检索再合并。功能插件必须有 `keywords: ["aalis-plugin"]`，否则两个加载器都不会发现它——这是比 `aalis.service` 更硬的门。脚手架默认就带上了它。

漏写关键词且 peer/dependencies 含 `@aalis/core`、又没有任何 `aalis-*` 类型词时，加载器会 warn「依赖 "<包名>" 疑似 Aalis 插件但 keywords 缺 "aalis-plugin"，不会被加载——若确为插件请补关键词」。

### `aalis.client: true`：前端发现门（会被读取）

前端包用 `aalis.client: true` 标记自己是一个 WebUI 前端候选。收录条件是 `aalis.client === true` **且** `dist/index.html` 存在。`@aalis/plugin-webui-client` 同时标了 `aalis.client: true` 和 `keywords: ["aalis-interface"]`。终端客户端 `@aalis/cli` 也带 `aalis-interface`、不标 `aalis.client`，市场照样装卸更新它，前端发现不收它。客户端包都不会被 runtime 当插件加载。

插件也可以在 `apply` 里 `provide.use(webuiClient, impl)` 主动覆盖自动发现。

### 顶层 `displayName`：装前的显示名

`package.json` 顶层的 `displayName`（非空字符串才认）是给人看的包名。市场的卡片与「开始使用」里没装的包有它时写它、没有时写包名，搜索也匹配它：已装的取本地这份，没装的取安装源上所选渠道选出的那一版（与卡片上的 `aalis.service.provides` 同一取法）；前端发现拿它作前端候选的名字（没有时依次用 `description`、包名）。

装上并加载之后，插件列表、详情等处写的是 `definePlugin` 的 `displayName`，所以两处写成同一句：定义的显示名是文字对象（`t('displayName')`）时，`package.json` 里写它的原文。`package.json` 里只能写一个字符串，不随读者的语言换：装前读不到插件自己的字典。第一方插件由 `manifest-parity` 核对两处一致。

---

## 注意事项与边界情形

1. **两套源不自动核对。** core 不读 `package.json`，市场在装前只读得到 `package.json`——必须手写一致；第一方的 `required` / `optional` 靠 `manifest-parity` 测试兜底。
2. **`aalis.service.provides` 要等于插件实际发布的服务名。** 少写了，市场按服务搜不到它，它没在跑时诊断也认不出它会提供这个服务，它在运行时插件详情给这一项标「插件包里没有声明」，在它启动时卸载，包管理卸载前的预判漏掉依赖这一项的插件；多写了，它在运行却没发布这一项时，诊断把它报成「在运行但没有提供」，插件详情标「声明了，却没有提供」。
3. **市场读的是 npm packument 里所选渠道选出的那一版**（默认档是 `latest` 标签指的那一版，版本详情读选中的那一版），不是你本地工作区——`aalis.service` 改了之后要发版才会在市场生效。
4. **`keywords: ["aalis-plugin"]` 是加载硬门。** 漏了它，插件永远不被发现。
5. **`aalis` 字段只有 `service` 与 `client` 两个键会被读取**（顶层的 `displayName` 不在 `aalis` 下）。 前者供市场披露（`provides` 另供诊断、管理界面与包管理），后者控制前端发现。包类型只看 `keywords`，`aalis` 下的其它键没有代码读取，不要把行为挂在上面。
6. **`extends` 写在 `definePlugin` 对象上**（`PluginMeta` 字段），不要另导出带下划线的具名绑定；消费端读 `definition.extends`。

---

## 交叉链接

- 运行时 DI **语义**：`docs/plugin-author-guide.md` 第 2–3.5 节。
- 服务模型：`docs/concepts/service-model.md`。
- 存储 URI 文法（单一提供者内按根路由）：`docs/concepts/storage-uri-grammar.md`。
- 安装后能力披露：`docs/services/webui.md`。
- 脚手架默认产物：`docs/guide/scaffolding.md`。
