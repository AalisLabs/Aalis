# 插件作者隐式契约指南

本文档整理 Aalis 插件作者需要遵守、但 API 文档不会显式提醒的几条约定。
写完一个插件、确认它能运行之后，建议通读本指南，核对是否遗漏了其中任何一条。

> **重要前置阅读**：[node-usage-policy](architecture/node-usage-policy.md) —— 业务插件**不能**直接 import `node:fs` / `node:child_process` / `node:os` / `node:http(s)`，必须通过 `@aalis/api-storage` / `@aalis/api-process` 等服务访问（`caps.storage.use` / `caps.process.use`）。biome 会拦截违例。

> **完整参考文档**（给第三方作者与维护者的全景）：
> - [概念层 concepts/](concepts/README.md) —— 服务模型、惰性访问、双源 manifest、存储文法、安全模型、消息管线（**写插件前先通读这 6 篇**）。
> - [服务契约层 services/](services/README.md) —— 各 `*-api` 契约逐篇讲解：如何编写 provider、如何消费、边界与常见错误。
> - [工具库 utils/](utils/README.md) —— `util-*` 工具库（bounded-map / json-repair / text-normalize 等）。
> - [脚手架上手 guide/scaffolding.md](guide/scaffolding.md) —— `npm create aalis@latest`（建项目）与 `create-aalis-plugin`（建插件）从零到能跑。
>
> 本指南（下文）专讲那些 **API 文档不会显式提醒、但容易出错**的隐式约定。

---

## 1. 服务实例替换：你需要主动通知下游吗？

| 场景 | 你要不要做什么 |
|---|---|
| 插件 dispose 时不主动 dispose 自己 provided 的服务实例 | **什么都不用做**，激活撤回会从容器注销 |
| 插件 active 期间临时换一个服务实例（同名 provide 二次） | **不要这么做**。同激活同名不带 `entryId` 的二次登记照样登记上，下游按条目 id（在 `list()` 上找、偏好）只命中其中一条。要换实现：`reload` 自己 |
| 插件配置变更触发热重载 | **经 host-config 的 `applyPluginConfig(id, config)`**（宿主换上新配置再重启，并写进配置文档；只按现有配置重启用 `reload(id)`）。PluginManager 负责关掉激活、关完之后重新激活。下游**不会**一律级联重启 |

选中的那一家换人不重启消费者。下游的业务句柄 `use` 每次访问都重新解析；有状态资源用 `follow`，登记用登记型业务层。

在 active 期间二次 `provide` 同一描述符（不带新 `entryId`）换实现，是反模式。正确做法是让 PluginManager 走完整 reload：

```typescript
await plugins.use.reload(lifecycle.use.id);
```

`plugins` 与 `lifecycle` 都须写进 `uses`（`plugins` 是普通宿主服务，`pluginsService` 描述符）。几乎从不需要在 apply 内部替换实例：配置变了 → host-config 的 `applyPluginConfig`；运行时事件让服务能力变了 → 改服务内部状态而非重新 provide。

---

## 2. `uses`：required 与 optional

| 不包 `optional()` | 包一层 `optional()` |
|---|---|
| 没这个服务无法 apply | 有更好，没有也能跑（功能降级） |
| 没有站得住的提供者时停下（插件转 pending） | 服务消失时可以保留主功能 |
| 选择层与业务层与 optional **相同**（业务层是提供者形状的活句柄或契约自定义的绑定） | 只差算不算激活条件，不差 API；用前先看 `present` |

没有默认注入：`apply` 只收到 `uses` 里声明的各项，内置能力（`logger` / `config` / `lifecycle` / `provide` / `services`）也一样；不声明 `lifecycle` / `logger` 不影响框架对这次激活的管理。`logger` 是宿主日志器按实例 id 取的子日志器，每次激活装配时取一个：要加作用域用 `child`；日志方法经它调用，不要拆下来单独传（缺省的日志器拆下来调用会抛 `TypeError`）。`uses` 说明插件依赖什么，不是授权边界：插件是同进程的可信代码（见 [安全模型](concepts/security-model.md)）。

以下是普通服务，同样须显式 uses：

- `plugins`：core 在根激活上提供的插件管理面。
- `hostConfig`（配置文档，从 `@aalis/core` 引入）：由宿主提供。Node 宿主 `@aalis/runtime` 会提供，别的宿主不一定；缺席时要降级的插件写 `optional(hostConfig)`。
- `hostPaths`（数据目录与安装集的绝对路径，`@aalis/api-host-paths`）：由宿主提供，Node 宿主同样会提供。插件要定位这些目录时声明它，不读 `process.cwd()`。
- `hostLogs`（读日志流，从 `@aalis/core` 引入）：由宿主提供，Node 宿主同样会提供。写日志用 `logger`；要读整个日志流（日志页一类）时声明它，不直接订阅日志中枢 `LogHub`（`@aalis/schema-log`；有 architecture 守卫）。
- `hostRestart`（请求宿主重启，从 `@aalis/core` 引入）：由宿主提供，不能重启的宿主（如嵌入式宿主）不提供；写成 `optional(hostRestart)`，先看 `present`。
- `hostShutdown`（请求宿主关机，从 `@aalis/core` 引入）：由宿主提供，不能由插件关掉的宿主不提供；写成 `optional(hostShutdown)`，先看 `present`。
- `events` / `hooks` / `contributions`（`@aalis/api-events` / `@aalis/api-hooks` / `@aalis/api-contributions`）：由插件提供，默认提供者是 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions`。部署里缺了它们，依赖它们的插件停在 pending。

`uses` 的值是描述符（或 `optional()` 包着的描述符），不是字符串。领域能力（LLM 的 tool-calling / vision）不是 core DI 的一维：用各域 `*-api` helper 按实例 / 句柄元数据过滤（见第 10 节）。

---

## 3. 提供服务的隐式约定

插件提供的服务在 `apply` 里经 `provide.use` 发布。从发布起这个服务就算有人提供，required 它的插件随即可以开始：没准备好就先不发布。

以任何逻辑身份登记的条目（含以 `entryId` 替别的包登记的）都计入本次激活：随它撤回，`services.inspect` 里登记方 `seat` 是本插件的实例 id。

包清单的 `aalis.service.provides` 写这个包要发布的服务，与 `provide.use` 实际发布的保持一致：市场装前披露与按服务搜读它，诊断靠它认出没在跑的插件会提供什么（见 [清单元数据](concepts/manifest-metadata.md)）。

---

## 3.5 提供者换人与 `follow`

选中的那一家换人**不**级联重启下游。业务句柄 `caps.x.use` 每次访问成员即重新解析，存起来也会跟着换人。要把有状态资源（SDK 句柄、订阅、登记在提供者实例上的规则）挂到会换人的提供者上，用 `follow`：

```typescript
sessionManager.follow(sm => {
  const timer = setInterval(() => refresh(sm), 60_000);
  return () => clearInterval(timer);
});
```

- `attach` 必须同步返回 `void` 或清理函数。`async` 回调类型上被拒；运行期返回的不是函数就当没有清理。
- 交给 `attach` 的是选中那一家的业务句柄，钉在挂上的那一条登记上，直到这次挂载的清理落定。
- 换人时先跑上次清理，等 Promise 落定（完成或被拒）才挂新选中的那一家；等待期间多次切换合并到最新。
- 拒绝被隔离并报告，不证明旧资源已释放。旧清理永不落定会阻塞交接。
- 提供者开始关时同样先跑这次清理，等它落定才做自己的清理（required 与 optional 的跟随都等）。清理要自己停下这次挂载上的工作，不要等本插件的 `lifecycle.use.signal`：换人时它不会断；本插件被定下要关、还在等 required 它的插件关完时也还没断，而那些插件可能正等着这次清理。

往 hub 登记（工具 / 指令 / 页面）走业务层的登记方法：`tools.use.register`、`commands.use.command`、`webui.use.definePage`。它们用 registrar：同键替换、换人整体重挂、被定下要关之后拒收。它与 `follow` 的串行交接不同，不能声称新旧资源绝无重叠。

关闭的先后只看 required，按服务名算：整机停机时，你 required 的服务的每一家提供者，含你经 `list()` 条目用到的、不是此刻选中的那一家，都等你关完才开始关；optional 的不等。单独卸载、停用或重载某个提供者时，与它一起被定下要关、先关完的是去掉它之后站不住的插件（站得住的定义见 [内核语义契约](design/kernel-contract.md) 的规则 5）；你以 optional 声明它、它之外还有站得住的别家，或经 `list()` 条目用到它，它照样先走：之后经 `list()` 条目的访问抛 `ServiceUnavailableError`，`use` 换到下一家、选不到时同样抛错，调用处要能处理。

长期缓存 `services.use.get` / `services.use.all(desc)[i].instance` 拿到的原始实例：关闭的先后不保护这份引用。提供者有失效逻辑则抛，没有则可能静默成功。

动态 `services.use.get` 不产生依赖边，关停期可能拿空。

---

## 4. `reusable: true` 的代价

```typescript
export default definePlugin({
  name: '@aalis/plugin-foo',
  reusable: true,
  // ...
});
```

声明后宿主按配置文档里的 `name:suffix` 段给同一份定义登记多个实例（典型用例：多个 LLM provider 配多套 API key）。需要保证：

- `apply` 内**不直接注册全局指令**（会重复注册），改为通过 `commands` 服务路由，handler 内根据 `lifecycle.use.id` 区分实例
- 如果提供服务，所有实例提供的服务**同名**，下游各按 priority + preference 选中其中一家（域能力另由 `*-api` helper 按实例/句柄元数据过滤）；服务实例之间互不串扰
- `displayName` 内最好包含配置区分信息（`` displayName: `OpenAI / ${cfg.model}` ``）让 WebUI 能区分

没有多实例需求就不要声明 reusable：配置文档里误写的 `name:suffix` 段会从报错、不登记变成多起一个实例，掩盖配置错误。

### 反模式：单实例 apply 内多次 `provide` 同一服务名

不带 `entryId` 二次登记，下游按条目 id 只会命中其中一个。

正确做法二选一：

**方案 A：`reusable: true` + 配置后缀**——适合「多套独立配置」：

```yaml
plugins:
  '@aalis/plugin-foo:chat': { ... }
  '@aalis/plugin-foo:vision': { ... }
```

**方案 B：单实例 apply 内传 `options.entryId` 拆子粒度**——适合「单插件实例、但对外提供多个 entry」：

```typescript
apply({ provide, lifecycle, config, logger }) {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  for (const model of cfg.models) {
    provide.use(llm, new LLMBackend(model), {
      entryId: `${lifecycle.use.id}/${model.id}`,
      label: `OpenAI / ${model.id}`,
    });
  }
}
```

下游的 `use` 按 preference 打到默认那一家，或在请求参数中显式传 `provider` / `model` hint，由 `*-api` helper（如 `resolveLLMModel(caps.llm, { provider, model })`）按条目 id 与 handle 元数据定位。

---

## 5. dispose：什么放进去、什么不放

### 应该放入 `onDispose`

```typescript
lifecycle.use.onDispose(() => {
  clearInterval(timer);
  childProcess.kill();
  websocket.close();
  fileHandle.close();
});
```

外部资源（OS handle、网络连接、子进程、定时器）**必须**手动清理。回调**可以是异步的**：unload / disable / reload、依赖丢失、激活失败的回滚与停机关掉激活时，按登记的逆序逐个等 promise 落定，没有时限：让手上的事（网络请求、子进程）理会 `signal` 尽快结束，清理等它们做完，不要到时放手不等。

### 交接也放在 `onDispose`

`onDispose` 执行时，本激活对外的登记（发布的服务、事件监听、登记到别的服务上的条目）已经撤回，不再有新的调用进来；它 required 的服务都还在，optional 的不保证在。停下在手的活、把数据交给 required 的下层并等它确认，都放在这里。

关闭的先后只看 required：提供者等 required 它所发布服务的插件关完才开始关（按服务名，同名的几家提供者都等），所以这里调 required 的下层是安全的；optional 的提供者与你谁先关不定，用之前看 `present`。没有依赖关系的插件同时关。宿主根激活等全部插件激活关完才开始关：插件清理时根登记的服务（基础服务、宿主服务）都还在；根清理时插件都已关完。required 互相等的几个一起开始关，清理时对方的服务已不在，见 [插件定义与能力](core/context.md)。

### 不要放入

通过 `events.use.on` / `hooks.use.middleware` / `provide.use` / 业务层的 `register` 登记的东西都会随激活撤回，不必再在清理里手动退订（退订是幂等的，多调一次无害，只是多余）。

### 已经进来、还在跑的调用

撤回只挡住之后的新调用，不等已经在执行的：撤回之前进到本插件的调用（别的插件对你发布的服务的调用、事件处理器、钩子、指令的执行）和它们发起的异步工作，在你的 `onDispose` 执行期间可能仍在跑。经 `tools.use.register` 登记的工具例外：撤回时它在跑的调用收到中止信号（`ctx.signal`），`onDispose` 等交给了处理函数的调用落定之后才执行；处理函数要随信号停下，不要等要本插件关完才落定的事（如改本插件自己的配置并等它重载完），否则关闭一直等它。core 只等交给它的工作（`apply`、`onDispose` 返回的 Promise 等，见 [PluginManager](core/plugin.md)）。要在关闭前完成的，自己记下这些 Promise，在 `onDispose` 里先等它们落定、再释放它们用着的资源；要停下的，传 `lifecycle.use.signal`。事件处理器里另行发起、没有 `return` 或 `await` 的 Promise，`emit` 不等它，它的拒绝也不经监听器的错误隔离，要自己接住。

### 边界：在清理回调里访问其它服务

required 的服务在 `onDispose` 时都还在，交接给它们放这里。optional 的**不能**假定 `x.present` 还为真：选不到就跳过，不要把只能在 dispose 时落盘的数据攒到最后（每次写点后就保存）。单独 unload / disable / reload 提供者时，去掉它之后站不住的插件与它一起被定下要关、先关完，它们清理时提供者仍在；关完之后它们回到 pending（reload 的提供者重新发布服务之后各自再起）。

`App.stop()` 进入停机态，把在跑的插件都定下要关。从进入停机态起，新发起的 `register` / `unload` / `enable` / `disable` / `reload` 一律立即返回 false，不改变状态或配置；关闭由这次停机负责，停机是否完成看 `app.stop()`。

---

## 6. 配置 schema：能力比形式重要

`configSchema` 写在 `definePlugin` 上，同时描述表单、配置类型与解析规则；Node 宿主写配置文件时，也拿各字段的 `label` 与 `description` 当键上方的注释。使用 `@aalis/schema-config` 的 `defineConfig` 保留类型信息，在 apply 开头调用 `parseConfig(configSchema, config.use, logger.use)`，后续只使用解析结果。Core 不解释 schema。

- `secret: true` 表示值是凭据（API key、token、带账号密码的连接串）：宿主把值存进密钥存储（Node 宿主是数据目录的 `secrets.yaml`），配置文件里只放引用，WebUI 只显示「已设置」、不回显原值。插件经 `parseConfig` 读到的仍是原值；引用的键在密钥存储里没有值时 `parseConfig` 拒绝激活，不回落默认值（不走 `parseConfig` 的插件会拿到引用对象，由诊断检查 `config.secrets` 报出）。单行的（`string`）去掉首尾的换行再交给插件，中间夹着换行或别的控制字符（制表符除外）的按无效处理、不带原值，插件把它放进请求头前不用再核；多行的写 `textarea`。存放与写入规则见 [运行态与配置文档](./core/config.md#密钥配置)
- `required: true` 且没有默认值的字段未填时，`parseConfig` 抛出配置错误；数组元素中此类错误只丢弃该元素并告警。跨字段、条件必填等语义仍由插件核对
- `default` 是唯一默认值来源；宿主用 `defaultsFrom` 回填文档（密钥字段的默认值不写进文档；必填的 `string` / `textarea` 是密钥或没有默认值时写空串占位，`required` 字段的空串算未填），插件用 `parseConfig` 取得默认值，不依赖宿主是否做过回填
- 普通字段无效时回落默认值并告警；`onInvalid: 'error'` 的字段拒绝无效值，即使有默认值也不回落。地址、密钥、启动参数、访问边界等字段应显式声明这一策略；缺省规则不变
- 写宿主文件路径的 `string` / `textarea` 字段声明 `format`：`'absolute-path'` 只收绝对路径，`'executable'` 另收按 PATH 查找的命令名（不含路径分隔符，`C:foo` 这类带盘符的相对写法不算）；判定忽略首尾空白，交给插件的值也去掉首尾空白，空串与只有空白都表示未填，与没写这个键同义（有 `default` 取 `default`，`required` 且没有 `default` 算缺失）；只看写法、与宿主平台无关，Windows 形状的绝对路径在 POSIX 宿主上同样通过。配置里的相对路径没有可靠的基准：宿主进程的 cwd 不带语义（数据目录与安装集经 `host-paths` 取得，见 [api-host-paths](./api/api-host-paths.md)）。插件在后面拼路径发请求的地址（`baseUrl`、`endpoint` 这类）声明 `format: 'base-url'`：只收 http 或 https 的完整地址，不带查询串或片段（末尾单独一个 `?` 或 `#` 也不行），也不带用户名或密码，同样去掉首尾空白，不用插件自己再判
- 用 `ConfigOf<typeof configSchema>` 推导配置类型；解析后的派生列表等另行计算，不重复维护默认值对象或取值断言
- 嵌套对象用 `SchemaGroup`，数组用 `SchemaArray`，不要用裸 JSON 字符串字段
- 插件经 `hostConfig` 写进配置文档顶层的键（插件配置段之外的）没有 schema，在 `definePlugin` 的 `hostConfigKeys` 里声明它们的标签与说明，值是映射时可以带各子键的说明（见 [宿主配置文档契约](./core/host-config.md#顶层键的说明)）

### 配置变更如何触发 reload

用户在 WebUI 点保存 → WebUI 调 host-config 的 `applyPluginConfig(instanceId, newConfig)`，宿主补默认值、裁剪、拆出密钥、写配置文档，以解析后的配置调 `reload(instanceId, { config })`，受理了就落盘，不等重载做完。`reload` 本身只改运行态：

1. 配置先拷贝再挂进 entry
2. 如果当前 active：关掉你的激活（按登记的逆序等 `onDispose`，异步清理会被等待；这期间显示 `deactivating`）→ 关完回到 pending → 重新激活
3. 如果之前 error：直接 pending → 重新激活

**你 apply 内不需要做任何特殊处理**。无状态服务的下游经业务句柄的下一次调用会自然打到新实例。

---

## 7. 测试插件的最小写法

```typescript
import { App } from '@aalis/core';
import contributionsPlugin from '@aalis/plugin-contributions';
import eventsPlugin from '@aalis/plugin-events';
import hooksPlugin from '@aalis/plugin-hooks';
import { DefaultLogger, LogHub } from '@aalis/schema-log';
import myPlugin from './src/index.js';

it('required 依赖到场后激活', async () => {
  const app = new App({ logger: new DefaultLogger('test', 'error', new LogHub()) });
  // 事件、钩子与贡献点由插件提供：插件用到它们时，测试里要一并登记三个默认提供者（部署里由宿主随其他插件整批发现登记）
  await Promise.all([app.plugins.register(eventsPlugin), app.plugins.register(hooksPlugin), app.plugins.register(contributionsPlugin)]);
  await app.plugins.register(fakeDepProvider);
  await app.plugins.register(myPlugin, { /* config */ });
  expect(app.plugins.getPlugin('my-plugin')?.state).toBe('active');
  await app.stop();
});
```

构造是同步的。配置经 `app.plugins.register(definition, config)` 传入，core 不合并 schema 默认值；插件的 parseConfig 负责解析与默认值。测试里登记的 `@aalis/plugin-events` / `@aalis/plugin-hooks` / `@aalis/plugin-contributions` 放进 devDependencies。`register()` 等这条登记这一次激活的结局定下才兑现；它的 required 服务此刻还没有提供者时当场兑现、留在 `pending`，所以被依赖的插件先登记并 await，兑现之后即可断言状态。不要用 `setTimeout` 等激活。

---

## 8. 何时多实例插件、何时新 App

| 隔离需求 | 用法 |
|---|---|
| 一个独立插件实例（默认）| `app.plugins.register(definition, cfg)` |
| 按会话/租户差异化配置或服务 | **键控解析**：按 key 查表（参考会话设置的读取器 `fields.get(sessionId)`），不需要上下文隔离 |
| 同一份定义跑多套独立配置 | `@aalis/runtime` 宿主下：定义声明 `reusable: true`，在配置文档里加 `name:suffix` 段，宿主按段登记，实例与它的配置都以文档为准。自己组装、不接配置同步的宿主：以另一个实例 id 再登记一次 `app.plugins.register(definition, cfg, '<实例 id>')`。每个实例是独立的一条登记，各有自己的激活。约束见第 4 节 |
| 完全独立的事件总线 / 日志通道 / 服务容器 | `new App({ logger })` 新建 App；日志通道随各自注入的 logger |

宿主取根激活绑定用 `app.bind(uses)`，与插件同一套描述符；登记归属根激活、随 App 停止撤回。插件拿的是自己激活的绑定，不复用这里的。

---

## 9. 速查：apply 里做什么 / 别做什么

### 应该在 apply 里做

- `provide.use(desc, impl)` 登记服务
- `events.use.on` / `events.use.emit`
- `hooks.use.middleware` / `hooks.use.run`
- `x.follow(attach)` 跟随会换人的提供者
- `tools.use.register` / `commands.use.command` / `webui.use.definePage`（经 `uses` 拿到的业务层登记方法）
- `lifecycle.use.onDispose` 清理外部资源与交接
- 启动后台 worker / 连接外部服务（发起即可，不要在 apply 里等它就绪，见下）

### 不应该在 apply 里做

- 长时间下载、等外部服务就绪或其它可能很久不返回的 `await`。`apply` 不返回时你的插件一直停在激活中，required 它还没发布的服务的插件都在等，宿主冷启动的返回也在等；停用、重载、停机接手时 `lifecycle.use.signal` 会 abort，但这些动作要等 `apply` 落定才结束，落定之前你的插件也不会重新激活。做法见下文「长任务与取消」
- 直接修改全局 process 状态（`process.env`、信号 handler）
- 跨插件 import 实现细节（应只 import `@aalis/api-xxx`）
- 绕过业务层的登记方法、拿动态查询的原始实例直接登记
- 整体用不了时写一行日志就 return：插件显示在运行，用户却不知道它什么都没做。缺必填配置、连不上必需的后端、运行环境不满足时在 apply 里抛错，插件进 `error` 态，原因出现在「需要处理」与 `/doctor`；只有部分功能坏了才降级并记日志。写法见下一节「报错与故障说明」

### 长任务与取消

- 长任务放后台：在 apply 里发起、不 `await`，就绪状态由服务自己表达（如 `isReady()`、首次调用时等就绪）；或推迟到首次使用时再做。apply 本身尽快返回。
- 用 `lifecycle.use.signal` 取消：`fetch(url, { signal: lifecycle.use.signal })`、`lifecycle.use.signal.addEventListener('abort', …)`、循环里查 `lifecycle.use.signal.aborted`。定时器、重连等回调里判断「本激活是否已开始关闭」也查它。
- abort 的两个时机：apply 尚未完成时被拿下（停机；停用、卸载、重载针对它或连带到它；失去 required 服务；它所靠的提供者初始化失败），被定下要关的那一刻 abort；其余情形在本激活开始关的那一刻 abort（`onDispose` 执行时已断；被定下要关之后先等 required 你的插件关完，这段时间你的 signal 仍未断）。reason 是 `AbortError`。
- abort 监听器同步执行，不得抛错：Node 宿主把监听器的异常当成未捕获异常，runtime 会因此退出进程。
- `apply` 还没返回时，你已经经 `provide.use` 登记的服务、经 `events.use.on` 挂的监听与经业务层登记方法（工具、指令、页面等）登记的条目都已生效，可能在 apply 完成之前就被调用：需要自身就绪的逻辑放在 apply 末尾再登记，或在回调里自查就绪。

工具调用的长任务（构建、下载、转换、渲染、远端调用）不要自己做后台进程表与轮询工具，在工具定义上声明 `background`，交给执行器转后台（见 [api-tools](./api/api-tools.md#可转后台)）：

```typescript
tools.use.register({
  definition: { type: 'function', function: { name: 'acme_render', description: '…', parameters } },
  background: { yieldSeconds: 20 }, // 不写用执行器的默认 30 秒
  handler: async (args, ctx) => {
    const job = startRender(args, { signal: ctx.signal });
    job.on('log', line => ctx.output?.(`${line}\n`));
    return JSON.stringify(await job.done);
  },
});
```

- 声明的前提：工具响应 `ctx.signal`（收到中止就停下并尽快返回，不留后台残余），晚些拿到结果仍有意义。顺序要紧或本来就快的工具（文件读写、浏览器交互、发消息与平台动作、搜索）不要声明。
- `ctx.signal` 是执行器给这次调用的：在前台时随回合中止，转到后台之后只随停止、工具撤回登记与执行器停用中止。自己的超时不要再加一层「到时就杀」：等多久由让出时限管。
- 进度写进 `ctx.output`：前台时推给界面，转到后台之后成为任务的最后一行与可取的输出。结果照旧在结束时一次返回。
- 参数表里不要用 `runInBackground`、`waitSeconds` 这两个名字：执行器要补上它们，同名的工具被当作没声明。

### 漏了不报错、要自己记得的几件事

- **按会话存了数据，要随清空与删会话清掉**：在钩子 `memory:clear` 上挂中间件，按 `scope`、`sessionId` 与 `types` 删自己的数据，结果写进 `results`；`/clear` 与删会话都走这条链，不挂的话会话没了、数据还在。想让 `/clear -t` 能单独清它，再经贡献点 `memory:clear-type` 登记一个类型（见 [api-memory 的「钩子与贡献点」](api/api-memory.md#钩子与贡献点)）。只在内存里按会话记的状态，监听 `session:deleted` 忘掉；会在会话里留下在跑或排好要跑的事的，经贡献点 `session:holdings` 登记，删会话时才停得下它们（见 [api-session-manager 的「会话」](api/api-session-manager.md#会话)）。
- **工具碰本机或别的会话，要声明 `touches`**：读写本机路径、起命令、联网取东西存进本机，读或操作别的会话，都算。声明之后，处理函数在做之前要交这次碰的目标的判定：本机的用触及凭据的 `require` 或 `localCall`，别的会话的用 `accessOf` 加 `ctx.approveFor`。不声明的话，要不要人批只看固定的门槛，与这次碰的是哪里无关（见 [api-tools 的「RegisteredTool 结构」](api/api-tools.md#registeredtool-结构)与 [api-storage 的「碰本机的一次调用」](api/api-storage.md#碰本机的一次调用)）。
- **只读又慢的工具，要声明 `parallel`**：模型在同一步里叫的几次，工具服务按叫的先后一次做完再做下一次，只有声明了 `parallel: true` 的彼此同时做；查询、搜索、下载网页这类不声明的话，一步里叫几次就等几倍的时间。改东西的、往外发的、起命令的、等别的事做完的、拿不准的不要声明（见 [api-tools 的「同一步里的先后」](api/api-tools.md#同一步里的先后)）。
- **给人看的话用文字对象**：配置项的标签与说明、指令的回复、提示、报错写进自己的字典，用 `t()` 取，出口按读者的语言渲染；写成字符串的只有一种语言。交给模型的与写日志的取原文 `toSource`（见[多语言：给人看的文字](guide/i18n.md)）。
- **收到停下的信号就停**：工具听 `ctx.signal`，插件自己发起的事听 `lifecycle.use.signal`，把信号一路传给网络请求、模型调用与子进程。不听的话，停止键按下之后它还在跑，插件的停用与重载也要一直等它（见上文「长任务与取消」与 [api-tools 的「ToolCallContext」](api/api-tools.md#toolcallcontext)）。

---

## 9.5 报错与故障说明

用户看得到的报错写两件事：出了什么事，用户该做什么。「该做什么」具体到配置项、命令或页面，例如 schema-config 的 `missingConfigError('apiKey')` 给出的「缺少配置项 apiKey，填入后生效」。用户看得到的报错有：激活失败的原因、WebUI 提示、诊断结果、指令回复的失败分支、安装与卸载的回执。抛给模型的工具错误（写给模型看，让它换个做法）与抛给调用方的契约错误（由调用方转述）不在此列。

- 修法写在前面，原因放在最后：原因里常带一段响应体或系统报错，放前面会把修法挤到看不见的地方。包装下层错误时把原错误作 `cause`，宿主显示插件的错误信息时会把它的消息接在后面（「… ← 原因」），不用自己再拼一遍。
- 指向文档时写文档站上那一页的完整地址（`https://aalis.acenyan.com/...`），不写仓库里的路径：经 npm 装的项目里没有 `docs/`。
- 配置问题用 schema-config 的 `missingConfigError` / `configError` 抛：不带堆栈，激活失败的日志只有一行，不像程序崩溃。

整体用不了的故障要落到用户看得见的地方，只写一行日志不算告诉了用户：

| 什么时候发现 | 怎么报 | 用户在哪看到 |
|---|---|---|
| 激活时：缺配置、连不上必需的后端、运行环境不满足 | 在 `apply` 里抛错 | 「需要处理」、插件详情与 `/doctor` 的 `plugins.errored`；依赖它的插件写到它为止的依赖链，链尾就是这句 |
| 激活后：凭据过期、后台任务一直失败、外部服务掉线 | `webui.use.notify` 发提示，`detail` 写修法，问题解决后 `clear` | 「需要处理」与插件详情 |
| 能自己检查的状态：模型能不能用、目录能不能写 | 登记 doctor 检查，`warn` 与 `error` 的 `detail` 写修法 | `/doctor` 与 WebUI 的诊断页；没装 WebUI 的用户靠 `/doctor` |

- 缺了就整体用不了的配置项在 schema 里写 `required: true`，不配 `default`：`parseConfig` 缺了就抛 `missingConfigError`，WebUI 把插件标成「待配置」并列出没填的键。带 `default` 的必填项永远算填了。不要自己判空后写日志、return；只在一定条件下才必填的（比如只在用官方地址时必填 `apiKey`）自己判，同样抛 `missingConfigError`。
- 取值范围交给 schema 的约束键（number 的 `min`、`max`、`integer`，string 的 `pattern`、`format`）：WebUI 保存时就拦下，激活时报出是哪一项、错在哪。
- 只有部分功能坏了才降级：一个自定义存储根建不了、一张角色卡读不懂。日志写明是哪一项、为什么、怎么修。
- 空 `catch` 与 `.catch(() => {})` 只用于尽力而为的收尾（关连接、删临时文件、取消读流）与有明确兜底的解析；吞下的若是用户该知道的故障，改成抛错、提示或诊断。

---

## 10. 领域能力——写在实例 / 句柄上，不进 core

declaration-merging 扩展点：`@aalis/api-events` 的 `EventMap`、`@aalis/api-hooks` 的 `HookContextMap` 与 `@aalis/api-contributions` 的 `ContributionPointMap`（空接口，由各 `-api` 填）。服务类型随描述符走，没有「服务名 → 实例」的核心类型表可 augment。

领域能力（LLM 的 tool-calling / vision）落在**服务实例 / model-handle 的元数据**上，由各 `-api` 包导出能力枚举 + 过滤 helper：

```typescript
export interface LLMCapabilityRegistry {
  Chat: 'chat';
  ToolCalling: 'tool_calling';
  Vision: 'vision';
  // …
}
```

运行时由各域 helper 在选择层的 `list()` 上做过滤（如 `resolveLLMModel(caps.llm, { provider, model }, requiredCaps)` 读条目的 `use.capabilities`），不是 core DI。存储根的读写删由根的权限位携带，提供者在每个操作前核对，不按能力挑提供者。

不要在每个实现包里也声明自己的能力枚举——只 `-api` 包声明，实现包按需引用。

### `EventMap` 是封闭的：动态事件名怎么办？

`EventMap` / `HookContextMap` **没有** `[key: string]` 兜底：没声明过的事件名会在 `events.use.on` / `events.use.emit` 处直接编译报错。固定事件逐条 declare；事件名需要运行时动态生成时，在自己命名空间内合并一条模板字面量签名：

```typescript
declare module '@aalis/api-events' {
  interface EventMap {
    'myplugin:ready': [];
    [k: `myplugin:channel:${string}`]: [msg: ChannelMessage];
  }
}
```

两条纪律：

- **前缀必须是自己插件的命名空间**。模板签名会吸收该前缀下的一切事件名，与他人前缀重叠时会互相吞并类型。
- **不要把模板签名当万能逃逸口**。能枚举的事件就逐条声明。

---

## 11. 消费跨插件服务的顺序

| 顺序 | 写法 | 何时用 |
|---|---|---|
| ① | `uses: { tools }` 等描述符 + 业务层的登记方法 | 契约包的业务层带登记方法（tools / commands / webui） |
| ② | `x.follow(attach)` | 跨插件消费 + 需要在 provider 换人时自动重接有状态资源 |
| ③ | `uses: { x }`（required）+ `x.use.…` | 已声明依赖；激活时 provider 应在，但收敛间隙仍可能短暂选不到（访问成员抛 `ServiceUnavailableError`） |
| ④ | `optional(x)` + 先看 `x.present` 再 `x.use.…` | 探测性可选依赖 |

反模式：没写进 `uses`，又去 `services.use.get` 当依赖用：它不算激活条件，也不排关闭的先后。`get` / `all` / `inspect` 各自的用途见 [动态查询](core/context.md#动态查询-services)。

`follow` 比自己经 `watch` 跟随轻量：已就绪立刻同步触发、反复上下线重接、关闭自动清理。

---

## 12. 描述符与类型

消费方 `import { llm } from '@aalis/api-llm'`（值导入）即可：`uses: { llm }` 之后 `apply` 参数类型从描述符推导，无需手写服务名字符串、也无需副作用 import 一张类型表。

没把描述符写进 `uses` 时，动态 `services.use.get('llm')` 没有类型可依凭，由调用方自行收窄。

实现包的 `provide.use` 也用同一份描述符——保持「接口契约 → `-api` 包 / 实现 → 实现包」的单向依赖。自己写契约包时照 [契约约定](design/contract-conventions.md) 写。

---

## 13. 用户偏好放哪里？—— per-user 不进容器

容器的 `services.prefer(key, contextId)` 用来锁定某个服务选中的那一家（全局，或给 `{ for }` 只对某个插件实例）。**这个机制只用于管理员级 / App 级 default**，由用户经管理面设，不要拿来存 per-user 偏好。

- 容器是进程级单例。A 用户锁定 OpenAI、B 用户锁定 DeepSeek 会互相覆盖
- preferences 只有全局与插件实例两级，没有 user 维度
- per-user 偏好语义是**请求维度的 hint**，不是容器维度的 default

把用户偏好的 LLM/embedding 存在用户 profile 里，每次请求显式传入。优先级链：**req 显式 ref > user 偏好 ref > `services.prefer` > 优先级与位次**——最后两级由 `resolveLLMModel(caps.llm, undefined)` 回落到 `list()[0]`（本插件选中的那一家）。

多租户：

- **不同公司**：每租户一个独立进程 + 独立 `AALIS_DATA_DIR`
- **沙盒/测试**：`new App(options)` 新建独立 App
- **同租户内多用户**：profile + 请求级 hint

不要为了多租户改服务容器。让 IoC 保持「一进程 = 一产品实例」。

---

<a id="ui-placement"></a>
## 14. 界面：声明式页面与插件前端

插件不画宿主的界面，只声明自己有什么，由宿主按契约画出来；没装、没启用就不出现，界面不报错、不留空壳。页面默认声明式：用 `webui.use.definePage` 交出组件、数据源与动作，样式、窄屏变形、确认框与输入表单都由宿主统一画（见 [api-webui 的「声明式页面」](api/api-webui.md#声明式页面)）。声明式表达不了的页面（自绘的画布、拖拽编排这类交互）才用插件前端：插件包里的一份静态网页，在宿主画的隔离框架里运行，与宿主页面不同源，只能经宿主调这一页声明过的数据源与动作（见 [api-webui 的「插件前端」](api/api-webui.md#插件前端)）。

**插件前端可以联网；脚本只认插件自己打包的文件。** 外站的样式、字体、图片、音视频与数据请求都放行；脚本只认包里 `webui/` 下的文件与宿主的公用目录，页面里写的内联脚本、`eval` 与外站脚本都不执行，框架里也不能再嵌别的网页。打包的 WebAssembly 照常用，Worker 由 blob 起（写法见 [api-webui 的「作者须知」](api/api-webui.md#作者须知)）。显示别人给的文字（群成员的昵称与消息、网页标题）一律用只显示纯文字的写法：

```js
// 对：按纯文字显示
cell.textContent = member.nickname;
// 错：别人的文字会被当成标记
cell.innerHTML = member.nickname;
```

写错时注入的标记虽然无法运行脚本，仍能借样式把页面上的链接地址、输入框的值带到外站（属性选择器配外站的背景图），也能让框架跳走。

**能放在哪**

「页面」（`/pages`）按下面三种位置列出全部已登记页面。插件自带网页时，这里也列出它申请的宿主数据能力。

| 位置 | 插件声明什么 | 出现在哪 |
|---|---|---|
| 插件详情的页面（`placement: 'plugin'`，默认） | 声明式页面或插件前端 | 插件详情里的页面入口，地址 `/p/:instance/:pageKey`；用户可以在「页面」列表或页面标题栏把它固定到图标栏 |
| 设置的一节（`placement: 'settings'`） | 只收声明式页面 | 设置的分节目录 |
| 会话右侧面板（`placement: 'session'`） | 声明式页面或插件前端，可用 `applies` 只对部分会话适用 | 面板标签栏的「+」，用户打开后记住 |
| 会话设置项 | configSchema 的顶层字段写 `session`（显眼程度，可选适用的会话种类与门槛），apply 里调 `sessionFields.use.fields(configSchema, caps)` 拿读取器、按会话读（`uses` 里要有 `config` 与 `logger`）；字段没有默认值时用 `unset` 写一句没设时怎样（见 [api-session-settings](api/api-session-settings.md)）。可选项要现取的，字段的 `dynamicOptions` 写来源名，插件经贡献点 `webui:options` 交这个来源（见 [api-webui 的「可选项与模型」](api/api-webui.md#可选项与模型)） | 会话的「设置」标签、设置的「会话默认」、输入框旁的快捷切换（`prominence: 'composer'`） |
| 提示 | `webui.use.notify`：一条待处理事项或故障，带级别，可附跳转；事情处理好了就撤回 | 「需要处理」（运行状况页、首页摘要、运行状况的角标与标签页标题的数，每条计 1）与发出它的插件详情 |
| 主题 | 经贡献点 `webui:theme` 交一份主题文件（`contributions.use.contribute('webui:theme', { id, theme })`，见 [api-webui 的「插件提供的主题」](api/api-webui.md#插件提供的主题)），只收颜色令牌，与导入的主题走同一套校验 | 设置「外观」的主题选择；插件停用后消失，正在用的回到同深浅的偏中性 |
| 工具卡的展示 | 工具定义上的 `display`（命令、文件改动） | 时间线的工具卡与审批卡上的事实 |

**不能放在哪：** 图标栏（插件页面由用户固定）、会话头部、输入框旁（快捷切换只收会话设置项）、时间线与消息、会话列表的行、浮层与弹窗、宿主自己的设置分区；工具卡只认 `display` 的种类，不收插件画的卡片。

**为什么：** 这些地方是 owner 读对话、做决定的地方（审批、停止、发送），内容要由宿主按会话协议与契约里的数据统一画，才能在每个插件组合下都干净、插件画不出仿冒宿主的界面、宿主升级后不会静默失效；照同一套协议实现的第三方前端、终端客户端与编辑器扩展也要能画出同样的东西，而它们画不了插件前端。插件前端只在两个位置里、占它自己的格子，外围的标题栏、标签栏、出处一行、确认框与 Toast 都由宿主画；设置不收插件前端，设置与宿主自己的分区是同一套样子。

---

## 15. 联网搜索后端

联网搜索不是宿主的内置能力。plugin-websearch-serper 登记 `web_search`、`search_images` 两个工具；换搜索后端就是另写一个插件，自己登记这两个工具，与 plugin-websearch-serper 二选一（停用其中一个）。

---

## 16. 模型服务商：记账与余额

写一个 LLM 服务商插件时，登记模型要套两层：`provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), { entryId })`。`metered` 在每次调用拿到用量时发一条 `llm:usage`，记账插件（如 [plugin-usage-stats](plugins/plugin-usage-stats.md)）靠这条事件记账；不套就不记账，用量统计里看不到这个服务商的调用。`retrying` 对服务商报成 `TransientError` 的失败（连不上、超时、读应答途中断开、429、5xx）退避重试，自己的 `chat` 与 `chatStream` 只管把这几类报成它；密钥不对、欠费、没有这个模型的报成 `DeniedError`，agent 见到它当场报，不当成请求太长、裁短了再发（[api-llm 的「瞬时失败的重试」](api/api-llm.md#瞬时失败的重试)）。插件的 `uses` 因此要带上 `events`。服务商有余额接口时可以在模型上实现 `balance`，用量统计页按服务商有没有实现决定出不出现「余额」。写法见 [api-llm 的「记账」](api/api-llm.md#记账)。

调模型的插件在请求里带 `purpose`（给人看的短语，如「摘要」）与 `sessionId`，记账才知道这次调用做什么用、算在哪个会话上；调用方的实例由 `llm` 的业务层填，不用自己写。

---

## 发布到插件市场

Aalis 市场走**纯 npm 路线**，无自建服务器、无静态索引——发现靠 npm registry 的 keyword 检索，分发靠 npm 包本身。要让你的插件出现在市场里：

1. **打 keyword**：`package.json` 的 `keywords` 必须含 `"aalis-plugin"`（脚手架已自动产出）。
   市场按 `npm registry search keywords:aalis-plugin` 发现插件。**官方插件用 `@aalis/` scope**
   （市场标「官方」）；社区插件任意包名（标「社区」）。
2. **依赖正确归类**（决定发布后能否被正确安装——脚手架已产出正确形态）：
   - `@aalis/core` → **`peerDependencies: ">=0.20.0 <1.0.0"`**（用了哪版 API 就把下限写到哪版）
     + `devDependencies: ">=x.y.z <1.0.0"`（本地编译用，x.y.z 是开发时用的版本）。**不要用 caret**（`^0.20.0` 只匹配 `0.20.x`）。
     进程里只能装一份 core，插件解析到另一份即被拒绝加载，见 [装了两份 @aalis/core](guide/third-party-plugin.md#two-cores)。
     > **注意**：这条宽松 peer 只针对 `@aalis/core` 本身。你依赖的 `@aalis/api-*`
     > 契约包**不在稳定性承诺内**——0.x 期间仍可能改签名。消费它们的插件要关注 CHANGELOG。
   - 仅 `import type` 的 api 包 → **`devDependencies`**（编译期擦除）。
     **注意**：描述符是值导入，所在契约包进 `dependencies`。若你写的是 `-api` 契约包且其导出类型引用别的包，那些要留 `dependencies`。
   - 运行时用到值（描述符、helper、常量）的 api/util 包 → `dependencies: ">=x.y.z <1.0.0"`，不写 caret、精确版本或 `latest`，理由见[第三方插件开发者指南的「依赖怎么归类」](guide/third-party-plugin.md#_5-1-类型从哪里-import-依赖怎么归类)。`create-aalis-plugin` 生成的依赖已是这种写法。
   - 市场展示字段直接读 `package.json`：`displayName`/`description`/`author`/`license`/`repository`/`version`。顶层的 `displayName` 是卡片的标题（没写时写包名），写成与 `definePlugin` 的 `displayName` 原文相同的一句；它只是一个字符串，不随读者的语言换。
3. **声明 `aalis.service` 供装前披露**：市场在 npm 上**安装前**只能读 `package.json`
   （拿不到 `definePlugin`），所以在 `package.json` 加：
   ```json
   "aalis": { "service": { "required": ["llm"], "optional": ["memory"], "provides": ["my-service"] } }
   ```
   `required` / `optional` 与 `definePlugin` 的 `uses` 一致，`provides` 与 `apply` 里 `provide.use` 实际发布的服务一致（都写描述符 `.name`；内置能力同样写）。装上并加载之后，市场的依赖图按运行中插件的 `uses` 取它必需的服务，它提供的服务仍读 `provides`。
   **`provides` 要写**：市场按服务搜靠它，卡片写「提供：…」；用户缺某个服务时，界面提示的正是「在插件市场按服务搜」。诊断也靠它认出停用、出错或在等依赖的插件会提供什么。
4. **breaking change 记 changelog**：**1.0 之前 core 的公开面可能在次版本被删**。宽 peerDep 区间是为了让不用新 API 的插件不必随次版本频繁重发，不是兼容性承诺。
   稳定性承诺自 **1.0** 起生效，条款见 `docs/design/kernel-contract.md`。
5. **发布**：在插件包目录执行 `npm publish`。不发布的插件用 `npm install --install-links <插件目录>` 或 `npm pack` 出的 tarball 装进 Aalis 项目，见 [第三方插件开发者指南](guide/third-party-plugin.md#two-cores) 里拷贝安装的写法。

> 安全模型：市场是**透明披露 + 用户知情同意**，不是技术隔离。安装第三方插件
> 等于授予它声明的能力；真正的执行隔离由容器化层负责。

## 相关文档

- [docs/architecture.md](architecture.md) — 整体架构
- [docs/core/context.md](core/context.md) — 插件定义与能力
- [docs/core/plugin.md](core/plugin.md) — PluginManager
- [docs/design/contract-conventions.md](design/contract-conventions.md) — 写契约包时遵守的约定
- [docs/design/service-persistence.md](design/service-persistence.md) — 各服务 reload 时的状态保持情况
