# api-host-config — 宿主配置文档契约

**包名**: `@aalis/api-host-config`  
**源码**: `packages/api-host-config/src/index.ts`  
**实现**: 宿主提供（`@aalis/core` 的 `installHostConfig`，Node 宿主 `@aalis/runtime` 的 `start` 接上）

## 概述

配置文档记录「下次启动用什么」：插件配置、禁用名单、服务偏好与各域业务字段（如 authority 的 `owners`）。`App` 只持运行态（各实例的配置、禁用态、服务偏好），不读写配置文档；文档的读写由 `@aalis/core` 的宿主件（`createConfigStore`、`installHostConfig`）做，落盘交给宿主给的 provider。

本包定义 `hostConfig` 描述符（服务名 `host-config`）、读写面 `HostConfig` 与配置文档类型 `ConfigDocument`，不含实现。Node 宿主 `@aalis/runtime` 把 `aalis.config.yaml` 以本服务独占登记在根上；其他宿主要让插件读写文档，需自行 provide 本描述符。该服务由宿主而非插件提供，需要读写文档的插件（WebUI、市场、authority 等）在 `uses` 里显式声明，通常写成 `optional(hostConfig)`，宿主未提供时自行降级。

## 配置文档类型

```ts
interface ConfigDocument {
  logLevel: string;
  plugins: Record<string, Record<string, unknown>>;
  /** 被禁用的插件实例 id；宿主登记插件时据此以禁用态登记 */
  disabledPlugins?: string[];
  /** 服务偏好：serviceName → preferred contextId；宿主启动时与配置热重载时应用到服务容器 */
  servicePreferences?: Record<string, string>;
  /** 本插件偏好：插件实例 id → (serviceName → preferred contextId)，只对那个插件生效；应用时机同 servicePreferences */
  pluginServicePreferences?: Record<string, Record<string, string>>;
  [key: string]: unknown;
}
```

本包只声明宿主层字段。各域业务字段经 declaration merging 注入；`[key: string]: unknown` 兜底，未做 declaration merging 的插件也能读到自己的顶层字段（类型为 `unknown`）。

```ts
import type {} from '@aalis/api-host-config'; // declaration merging 锚点

declare module '@aalis/api-host-config' {
  interface ConfigDocument {
    myFeature?: { enabled: boolean };
  }
}
```

第一方的注入方如 `@aalis/api-authority`（`owners`、`deniedCapabilities` 等，见 [api-authority](./api-authority.md)）。

### 顶层键的说明

插件配置在 `plugins` 里，由各插件的 `configSchema` 说明。插件写进文档顶层的键没有 schema，由写它的插件在定义里声明说明，本包经 declaration merging 给插件定义加上 `hostConfigKeys`：

```ts
interface HostConfigKeyNote {
  label: string | TextRef;
  description?: string | TextRef;
  /** 值是映射时，各子键的说明 */
  fields?: Record<string, HostConfigKeyNote>;
}

definePlugin({
  name: '@acme/plugin-example',
  hostConfigKeys: {
    myFeature: { label: '示例功能', description: '开关与参数', fields: { enabled: { label: '启用' } } },
  },
  apply() {},
});
```

键名到说明。宿主拿它向人说明这些键，例如写配置文件时写在键的上方；文字对象按读者语言渲染。

## 服务接口

```ts
interface HostConfig {
  watch(fn: () => void | Promise<void>): () => void; // 文档在内存里被改了之后调 fn，见下文「变化通知」
  get<K extends keyof ConfigDocument>(key: K): ConfigDocument[K];
  getAll(): Readonly<ConfigDocument>;
  set<K extends keyof ConfigDocument>(key: K, value: ConfigDocument[K]): void;
  getPluginConfig<T extends Record<string, unknown> = Record<string, unknown>>(instanceId: string): T;
  setPluginConfig(instanceId: string, config: Record<string, unknown>): void;
  applyPluginConfig(instanceId: string, submitted: Record<string, unknown>): Promise<ApplyPluginConfigResult>;
  removePluginConfig(instanceId: string): void; // 只改文档；落盘后不再被任何配置引用的密钥由宿主一并删掉
  unreferencedSecrets(): string[]; // 密钥存储里没有被任何配置段引用的键，只有键名
  removeSecret(key: string): void; // 删一个没有被引用的键，落盘后生效
  danglingSecrets(): Array<{ instanceId: string; refs: Array<{ path: string; key: string }> }>; // 悬空的密钥引用
  isPluginDisabled(instanceId: string): boolean;
  setPluginEnabled(instanceId: string, enabled: boolean): void;
  getServicePreferences(scope?: { for?: string }): Record<string, string>;
  setServicePreference(name: string, contextId: string, scope?: { for?: string }): void;
  removeServicePreference(name: string, scope?: { for?: string }): void;
  save(): Promise<void>;
}

type ApplyPluginConfigResult =
  | { status: 'refused' }
  | { status: 'applied'; reloaded: boolean; changed: boolean; trimmed: string[]; saveError?: unknown };
```

本接口读写的都是**文档形态**：schema 里 `secret: true` 的字段在文档里是引用 `{ $secret: '<键>' }`，值在宿主的密钥存储里（Node 宿主是数据目录的 `secrets.yaml`），宿主交给插件（运行态、`config` 服务）之前解析成原值。

- `set` 写一个顶层字段，只改文档。`plugins` 不能经它整块替换，宿主会抛错；改插件配置用 `applyPluginConfig` 或 `setPluginConfig`。
- `getPluginConfig` 返回实例在文档里的配置，密钥字段上是引用、不是原值；插件要原值读自己的 `config`。
- 读法（`get`、`getAll`、`getPluginConfig`、`getServicePreferences`）返回复制品，写方法存的也是入参的复制品：之后改这些对象都不影响文档，要改经写方法写回。
- 写方法（`set`、`setPluginConfig`、`applyPluginConfig`）只收纯数据：`null`、布尔、字符串、有限数，以及逐层都是纯数据的纯对象与普通数组。里面有别的值（`Date`、类实例、函数、`NaN` 等）或放进文档后嵌套超过 64 层（从文档的根数起，一个纯对象或普通数组算一层：`set` 写的值从第 2 层起，插件配置段从第 3 层起）时抛错（`applyPluginConfig` 是返回被拒的 Promise），文档与运行态不动。对象里值是 `undefined` 的键当作没写；`set(key, undefined)` 即从文档里删掉这个键；`set` 不写名叫 `__proto__`、`constructor`、`prototype` 的顶层键。
- `setPluginConfig` 与 `applyPluginConfig` 收到的配置须是纯对象，`null`、数组、标量抛错，文档与运行态不动。
- `setPluginConfig` 只写文档、不改运行态，只收文档形态：宿主有密钥存储、且查得到该实例的 schema 时，密钥字段上的非空明文（例如把 `config` 服务给的运行态原样写回）抛错，不让原值进文档。
- `applyPluginConfig` 改一个实例的配置并让它生效，见下文[改插件配置](#改插件配置)。
- `unreferencedSecrets` 列出密钥存储里没有被任何配置段引用的键，只有键名、不带值；没登记的实例留下的配置段里的引用照算，宿主没有密钥存储时为空。`removeSecret` 删其中一个：`save()` 之后由宿主从密钥存储里删掉，那时又被配置引用了的留着；键不在 `unreferencedSecrets()` 里（不在密钥存储里，或还被引用）时抛错。
- `danglingSecrets` 列出配置里引用了密钥存储里没有的键（键在、值是空的同样算）的已登记实例，各带它悬空的引用：`path` 是字段在该实例配置里的位置，`key` 是引用的键。这样的引用宿主原样交给插件：经 `parseConfig` 读配置的插件激活失败，不经它的照常激活、拿到的是引用对象。诊断插件的检查 `config.secrets` 读它。
- 三个服务偏好方法的 `scope` 与 core 的 `services.prefer` 同形：给 `for`（插件实例 id）读写那个插件的本插件偏好（文档的 `pluginServicePreferences`），不给读写全局偏好（`servicePreferences`）。删掉一个插件的最后一条本插件偏好时，它那一段一并去掉。两种偏好的用法与什么时候不该设本插件偏好，见 [运行态与配置文档](../core/config.md#服务偏好)。
- 其余写方法只改文档，不改运行态。
- 按实例 id 取放的方法遇到 `__proto__` / `constructor` / `prototype` 这类 id 抛「插件 id 不合法」。
- `save()` 持久化当前文档，宿主有密钥存储时先写密钥、再写文档。返回的 Promise 兑现时保存已完成（宿主不持久化时立即兑现、不写盘）；失败以拒绝传出，调用方应 `await`。配置源有尚未生效的外部修改而拒写时，拒绝原因是本包导出的 `ConfigSaveRefusedError`，调用方用本包的 `isConfigSaveRefused(err)` 把它与写入失败等其它原因区分（WebUI 前者回 409、后者回 500）。判据按错误的 `name` 判定，不用 `instanceof`：进程里装有两份本包时，宿主抛出的是它那份的类。失败时提供方已记一笔日志（拒写记告警，其它记 error）并把拒绝标记为已处理，不 `await` 的调用不会变成未处理拒绝。不保证并发保存的先后，也不负责与外部编辑合并。

## 改插件配置

`applyPluginConfig(instanceId, submitted)` 一步完成规范化、拆出密钥、更新运行态、写文档与落盘：

1. 按宿主的配置政策规范化 `submitted`：补上 `configSchema` 派生的默认值，宿主裁剪时删掉 schema 外字段，与宿主加载插件时同步配置同一政策（Node 宿主取 `start({ configSync })` 的 `trimUnknownFields`，缺省裁剪）；
2. 按实例的 schema 把密钥字段上的新值拆出来暂存，文档里换成引用；
3. 已登记的实例经 `reload(id, { config })` 换上解析后的配置（解析结果与运行态相同、实例不在 `error` 态时不重启）；没登记的后缀实例按同模块已登记的定义登记（模块须声明 `reusable`）；
4. 重载或登记受理了（或不用重启）就提交密钥、写文档，不等它们做完；文档里引用了被改动的键的其他实例，按新值重新加载，同样不等；
5. 落盘（先密钥、后文档）。

返回时插件可能还在关或还在初始化，结果看插件状态。

`submitted` 是文档形态。顶层值为 `null` 的键是清空：有默认值的回到默认值，没有的删掉，键在配置里的位置不变。密钥字段上另可写新值：

- 引用 `{ $secret: '<键>' }`：保持原值（写别的键即改为指向那个键）；
- 非空明文：顶层与分组里的字段写进该实例当前文档在同一位置引用的那个键，键被别的配置共用时一并改到它们；那里没有引用时新建键。同一次提交里几个字段引用同一个键、填的值不同时，先一个写进这个键，其余各新建键。数组元素里的字段一律新建键（元素可能被重排或增删，按下标找到的可能是别的元素的键）；
- `''`、空 map、空 list：不是密钥值，原样写进文档。

新键是 `<实例 id>.<字段路径>`，数组元素里的字段路径不带下标，被占用时依次加 `-2`、`-3`。宿主没有密钥存储时不拆，值原样进文档。本次提交新引入的悬空引用（键不在密钥存储里或在里面但值是空的，也不是这次写入的）被拒绝：抛错，运行态与文档都不动；提交前就悬空、原样带回的不拦。

返回值：运行态不受理（停机中、等着卸载的后缀实例、要换配置而实例正在卸载，或新的后缀实例登记被拒）时为 `{ status: 'refused' }`，文档与密钥都不改。受理后为 `{ status: 'applied', reloaded, changed, trimmed, saveError? }`：`reloaded` 为 `false` 表示解析出的配置与运行态相同、实例不在 `error` 态，没有重启（可按会话覆盖的字段不进运行态，只改它们时不重启；正在关的同样不重启，初始化失败后回滚还没关完的也算正在关，关完显示 `error` 之后的保存才重试）；`changed` 是这个实例在文档里的那一段变没变；`trimmed` 是裁掉的 schema 外字段的路径（分组里的写成 `组.键`），宿主另记一条告警；`saveError` 是落盘失败的原因（拒写用 `isConfigSaveRefused` 判定），此时改动已在运行态与文档里生效，只是没写进文件。重载受理之后、返回之前运行态已被后受理的另一次提交取代（如重载叫停的那次激活在取消时又提交了同一个实例）时，以后受理的那一份为准：这一次返回 `applied`、`changed` 为 `false`，不写文档与密钥、不落盘，也不记裁剪的告警。实例 id 不合法、实例不存在且没有可用来新建它的同模块定义时抛错。

## 变化通知

```ts
watch(fn: () => void | Promise<void>): () => void;
```

文档在内存里确实被改了之后调用 `fn`，含义是「请重读」，不说明改了哪里：写方法改完、且改前改后确实不同时（写入相同的值不调；读法交出的是复制品，就地改了再写回照常调；`setPluginEnabled` 不调，启停由 `plugins` 服务的 `watch` 通知），`applyPluginConfig` 受理且文档变了时（落盘失败也调，`refused` 不调），加载插件时补写了它的配置段之后（默认值、裁剪），配置热重载换下文档之后（解析失败、文档没换不调）。不表示已落盘。

登记时不调；改动之后的下一个微任务里调，期间的多次改动合并成一次。`fn` 抛错或返回被拒的 Promise 由宿主记一条 error，不影响别的订阅方。返回退订。要随本插件的激活撤回，经选择层的 `follow` 登记：

```ts
// uses: { hostConfig: optional(hostConfig) }
caps.hostConfig.follow(config => config.watch(reread));
```

只读窄面 `ownHostConfig` 带同一个 `watch`，只要通知、不写文档的插件声明窄面即可。权限、语言、会话服务、触发策略与 WebUI 服务端据此重读。

## 只读窄面 `ownHostConfig`

```ts
interface OwnHostConfig {
  get(): Record<string, unknown>;   // 本实例在配置文档里的那一段（复制品，文档形态）；没有这一段时为空对象
  watch(fn: () => void | Promise<void>): () => void;   // 同 HostConfig.watch：整份文档里哪里变了都通知
}
const ownHostConfig: ServiceDescriptor;   // 与 hostConfig 同一个服务名，业务层只有 get 与 watch
```

插件读自己那一段配置的文档形态、或只要文档变化的通知时声明它（如 `document: optional(ownHostConfig)`），不必声明整份 `hostConfig`。会话设置的读取器经它取可按会话覆盖的字段的全局层。只供消费，写在 `uses` 里，不能拿去 provide。

## 配置文件里说明的渲染 `hostConfigNotes`

```ts
interface HostConfigNotes {
  render<T>(value: T): Localized<T>;
}
const hostConfigNotes: ServiceDescriptor;   // 服务名 host-config-notes
```

宿主写配置文件时在各键上方写说明（见 [运行态与配置文档](../core/config.md)），说明是文字对象：宿主把整份说明交给 `render`，拿回文字对象都换成文字的同形值。由管语言的插件提供（`@aalis/plugin-i18n` 按宿主读者的语言渲染）；没有提供者时、`render` 抛错时宿主按原文写。

## 落盘失败的说法

`saveFailureText(err, reconcile)` 给落盘失败的那一句（文字对象）：拒写（`isConfigSaveRefused`）说已在运行态生效、未写入配置文件，并按 `reconcile` 说之后怎样与文件对齐（`reload`：修好文件后按文件内容重载；`restart`：重启时以文件内容为准）；其余失败说写入失败、改动保留在文档里。WebUI 保存插件配置、会话设置写宿主文档的几层与会话协议的 `unsaved` 都用这一句。

## 启停与偏好：运行态与文档分开写

管理动作（`plugins.use.enable` / `disable`、`services.use.prefer`）只改运行态，不写文档；除 `applyPluginConfig` 外，`HostConfig` 的写方法只改文档，不改运行态。要让启停与服务偏好跨重启保留，调用方两边都写：先做管理动作，受理了就写文档、再 `save()`，不等它做完（启停被拒时当场返回 `false`，受理的那一刻目标已经改了）。

```ts
import { hostConfig } from '@aalis/api-host-config';
import { optional, pluginsService } from '@aalis/core';

// uses: { plugins: pluginsService, doc: optional(hostConfig) }
async function disablePersistently(id: string): Promise<boolean> {
  if (!plugins.present || plugins.use.disable(id) === false) return false; // 运行态：受理了就往下，不等它关完
  const store = doc.present ? doc.use : undefined;
  if (store) {
    store.setPluginEnabled(id, false); // 文档
    await store.save();
  }
  return true;
}
```

第一方的写法见 WebUI 的启停路由（`packages/plugin-webui-server/src/routes/plugins.ts`）。WebUI 的改配置与新建实例路由、mcp-client 的 `mcp_set_server_enabled` 工具（`packages/plugin-mcp-client/src/index.ts`）改配置，用的是 `applyPluginConfig`。

## 第一方消费方

| 插件 | 用途 | 宿主未提供时 |
|---|---|---|
| plugin-authority | 读 owners 等裁决字段；WebUI 权限页改动后落盘 | 激活失败（`apply` 内访问 `hostConfig.use` 的成员时抛 `ServiceUnavailableError`） |
| plugin-webui-server | 全局配置、插件配置、启停、实例增删与服务偏好路由 | 读写文档的路由与服务偏好路由返回 503 |
| plugin-mcp-client | `mcp_set_server_enabled` 经 `applyPluginConfig` 改配置并落盘 | 工具返回失败，不改运行态 |
| plugin-package-manager | 卸载后清掉禁用标记，选了同时删除配置时删配置块 | 不整理 |
| plugin-session-settings | 写全局层（插件配置与本插件偏好）、平台档与平台类型档（`sessionConfig`） | 这三层写不了，平台档与平台类型档为空 |
| plugin-doctor | 体检读服务偏好（`services.preferences`）与引用了不存在的密钥的实例（`config.secrets`，`danglingSecrets`） | 这两项不报 |
| plugin-i18n（只读窄面） | 文档变了时重查语言设置的提示 | 不随文档重查 |
| plugin-session-server（只读窄面） | 文档变了时推 `session/config/changed` | 不推 |
| plugin-trigger-policy（只读窄面） | 文档变了时按新的全局层重排平台级空闲触发 | 不随文档重排 |
| 按会话读字段的插件（agent、reach、会话管理等，声明 `document: optional(ownHostConfig)`） | 交给会话设置的读取器，取可按会话覆盖的字段的全局层 | 全局值取运行态配置里的同名键 |

## 相关

- Node 宿主的装配（`createConfigStore`、`installHostConfig`、`withPluginConfigSync`）：[architecture/runtime](../architecture/runtime.md)
- core 持有的运行态：[core/config](../core/config.md)
