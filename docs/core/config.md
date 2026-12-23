# 运行态与配置文档

`App` 只持运行态，不持配置文档。运行态有三样：各实例的配置、停用态、服务偏好，决定「现在怎么跑」。配置文档记的是「下次启动用什么」，由宿主持有并落盘：Node 宿主 `@aalis/runtime` 读写数据目录里的 `aalis.config.yaml`，并把文档作为 `host-config` 服务（契约见 [宿主配置文档契约](host-config.md)）提供给在 `uses` 里声明了它的插件。`App` 也不解释任何 schema：默认值回填与按 `configSchema` 裁剪未知字段属宿主政策。

**源码**：`packages/core/src/app.ts`（各实例的配置）、`packages/kernel/src/orchestration/plugin.ts`（停用态与重载）、`packages/core/src/host-config-contract.ts`（文档契约）、`packages/core/src/config-store.ts`、`packages/core/src/host-config.ts`、`packages/core/src/config-sync.ts`

## 插件配置解析

插件用 `@aalis/schema-config` 的 `defineConfig` 定义 schema，在 apply 中调用 `parseConfig(schema, config.use, logger.use)`，取得带默认值的配置；需要传递配置类型时使用 `ConfigOf<typeof schema>`。

缺省值（undefined / null）按字段默认值处理。普通字段的无效值回落默认并告警；标记 `onInvalid: 'error'` 的字段在显式值无效时拒绝，避免错误地址或启动参数被替换后继续运行。顶层错误使插件激活失败；数组元素里的不可恢复错误只跳过该元素。写宿主文件路径的 `string` / `textarea` 字段声明 `format: 'absolute-path'`（只收绝对路径）或 `'executable'`（绝对路径或按 PATH 查找的命令名），相对路径按无效处理；插件在后面拼路径发请求的地址声明 `format: 'base-url'`（http 或 https 的完整地址，不带查询串、片段与用户名密码）。判定忽略首尾空白，交给插件的值也去掉首尾空白，空串与只有空白都表示未填，与没写这个键同义（有默认值取默认值，必填且没有默认值算缺失），只看写法、与宿主平台无关。别的地址写法（如 WebSocket 地址）、跨字段条件等业务语义由插件在产生副作用前核对。标了 `secret: true` 的字段由宿主在交给插件之前把引用解析成原值（见[密钥配置](#密钥配置)），插件读到的就是原值；字段上仍是引用时说明键在宿主的密钥存储里没有值，`parseConfig` 一律拒绝激活并点名键名，不回落默认值，数组元素里的也让整次解析失败。

解析返回新对象，不改配置文档。写回配置时以 host-config 原文为底修改目标字段，避免把解析时补入的默认值、裁剪结果持久化；原文里密钥字段是引用，原样交回即保持原值，写回用 `applyPluginConfig`（见[跨重启保留](#跨重启保留)）。

## 改了当场生效的配置

改一项配置，插件默认重载，去掉它之后站不住的插件跟着重启。只在用的时候读的配置（条数上限、超时、注入条数这类）可以免掉：在 schema 的顶层条目（字段、分组或数组）上写 `live: true`，插件用 `liveConfig` 现读。

```typescript
import { config, definePlugin, liveConfig, logger, optional, ownHostConfig } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';

const configSchema = defineConfig({
  uri: { type: 'string', label: '地址', default: 'memory:' },
  queryLimit: { type: 'number', label: '一次最多查多少条', default: 500, live: true },
});

export default definePlugin({
  name: '@scope/plugin-x',
  configSchema,
  uses: { config, logger, document: optional(ownHostConfig) },
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use); // 只有 uri
    const live = liveConfig(configSchema, caps);

    async function search(words: string[]) {
      const { queryLimit } = live(); // 每次操作开头读一次，下面都用它
      // …
    }
  },
});
```

- **只改这类条目时不重载**：宿主不把它们交给运行态配置，登记、热重载与 `applyPluginConfig` 比较的都是去掉它们之后的配置。还没起来的插件除外：正在启动或启动失败时，手改配置文件或经 `applyPluginConfig` 改了它的任何一项，都按新值重来，因为那一次可能是按旧值走的。`parseConfig` 不交出它们，`ConfigOf` 的类型里也没有。
- **一次操作只读一次**：同一次操作里读几遍，中途改了配置就前后不一致。例如分批读历史时每批各读一次上限，改动落在两批之间会漏掉中间的记录。
- **读取不抛错**：缺的取默认值，坏值按 `parseConfig` 同一套回落并告警，同一句只记一次。会让读取抛错的写法不收：`secret`、`onInvalid: 'error'`，以及数组元素之外没有默认值的 `required`；写了的，插件调 `liveConfig` 时抛错、激活失败。
- **与可按会话覆盖的字段**：写了 `session` 的字段本来就不重载，不用再写 `live`；两个都写时按可按会话覆盖的算，经会话设置的读取器读，`liveConfig` 不交出它。
- **值以配置文档为准**：宿主直接登记实例时交入的配置里有这类条目的，读到的仍是文档里的值。实例的配置段被删掉（删实例、卸载并删配置；删实例没写成而撤回的，撤回之前也是），或换上的新版本里没有这一条时，还在跑的那一次激活读到的是默认值：短时间按默认值走就会做出收不回来的事的条目（如默认关着的演练开关）不要写 `live`，条数、超时这类没有这个问题。宿主不提供配置文档时读运行态配置，换配置就是重载。

## 运行态（core）

| 运行态 | 写入口 | 读入口 |
|---|---|---|
| 实例配置 | 宿主登记时传入（`app.plugins.register`）；`app.plugins.reload(id, { config })` 替换（停用态同样替换、保持停用，启用时按新配置激活） | 插件经内置服务 `config`（`config.use`，每次激活从当前配置拷一份，改它只影响本次激活）；宿主经 `app.plugins.getPlugin(id).config`，插件读别的实例的经 `config` 服务的提供者（`services.use.get(config)?.(id)`），都是拷贝 |
| 停用态 | 登记时的 `{ disabled }`；`plugins.enable` / `disable` | `plugins.getStatus()`、`plugins.getPlugin(id).state` |
| 服务偏好 | `services.use.prefer` / `unprefer`（全局，或给 `{ for }` 按插件实例） | `services.use.preferred` |

- 登记时交入的配置原样生效：`App` 不合并默认值，也不读停用名单。不传即 `{}`；传了就须是纯对象，`null`、数组、原始值与类实例拒收，管理动作返回 false（不当空配置、也不转换成别的形状）。入参会被逐层拷贝，调用方之后改它不影响实例。配置只收纯数据：`null`、布尔、字符串、有限数，以及逐层都是纯数据的纯对象与普通数组；里面有别的值（`Date`、`Map`、类实例、数组子类、函数、`NaN`、`Infinity`、数组里的 `undefined` 等）、嵌套超过 64 层（一个纯对象或普通数组算一层，配置本身是第 1 层）或拷贝失败（环状引用、读取抛错）时管理动作返回 false；配置本身不是纯对象时，日志只说明配置须是纯对象。日志对配置里纯数据之外的值点名位置与种类，对过深的嵌套与环状引用点名位置，读取抛错的照错误原样记。对象里值是 `undefined` 的键当作没写；名叫 `__proto__`、`constructor`、`prototype` 的键不收，各层逐个丢掉。
- 实例配置记在 `App` 的一张表里（实例 id → 配置），内核不存。登记在内核收下之后写表，被拒的不写。换配置在交给内核之前先写上、被拒就还原：重载叫停的那一次激活，它的取消监听里读这个实例，配置与定义都已是新的；被拒的那一次，内核读新定义的字段时（其中的 getter）读得到这份新配置；还原只还原仍是这一次写上的那一份，这期间重入受理的另一次换配置留着。实例卸载之后它那一份不是当场清掉：`App` 在写进一个新的实例 id、表的条数超过上次清完时的两倍时对一遍注册表、清掉不在册的，所以记着的条数不超过上次清完时的两倍。清掉之前，按这个 id 向 `config` 的提供者读到的还是它最后那一份。这期间经 `app.plugins.register` 用同一个 id 再登记的照常写上新配置；经插件拿到的管理面（`pluginsService`，登记不带配置）用同一个 id 再登记的，新实例读到的是上一个实例的配置，之后也一直是这一份，除非宿主经 `app.plugins.reload(id, { config })` 换掉。
- 管理动作（`plugins.enable` / `disable` / `reload`、`services.use.prefer` / `unprefer`）只改运行态，不写配置文档。要跨重启保留，见下文[跨重启保留](#跨重启保留)。

## 配置文档（宿主）

### ConfigDocument 结构

```typescript
// @aalis/core
interface ConfigDocument {
  logLevel: string;                // 默认日志级别
  plugins: Record<string, Record<string, unknown>>;   // 各实例配置，键为实例 id；指令前缀、agent 参数等都在这里
  disabledPlugins?: string[];      // 宿主登记插件时据此以停用态登记；运行中改了的随热重载停用或启用
  servicePreferences?: Record<string, string>;        // 服务名 → 偏好的 contextId；宿主启动与热重载时应用
  pluginServicePreferences?: Record<string, Record<string, string>>;  // 插件实例 id → 它的服务偏好，只对它生效（见下文「服务偏好」）
  [key: string]: unknown;          // 未做 declaration merging 的插件也能读到自己的顶层字段（类型为 unknown）

  // ↓ authority 域业务字段，由 api-authority 经 declaration merging 注入
  owners?: UserIdentity[];                          // Owner 列表（owner = `*`，拥有一切）
  deniedCapabilities?: string[];                    // 全局硬禁用 glob：命中即拒，连 owner 都压过
  authorityOverrides?: Record<string, Partial<OperationPolicy>>; // 单操作权限声明的覆盖（能力键 type:name → { level?, inScope?, confirm? }）
  authorityGroups?: Record<string, string[]>;       // 权限组：组名 → 放行条目（tool:… / command:… 可带通配，tool-group:<分组名>）
  // …其余 authority 字段见 @aalis/api-authority
}
```

> 模型说明见 [权限系统](../plugins/plugin-authority.md)。`owners` 等 authority 字段在 `@aalis/core` 的
> `ConfigDocument` 里不显式声明（文档契约不知晓权限语义），由 `api-authority` 经
> `declare module '@aalis/core'` 注入；不装 authority 插件时这些字段无意义。

### host-config 服务

插件在 `uses` 里声明 `hostConfig`（从 `@aalis/core` 导入）后经 `hostConfig.use` 拿到文档读写面 `HostConfig`。host-config 由宿主提供，core 不保证在场；宿主可能不提供时声明为 `optional(hostConfig)` 并自行降级。

```typescript
import { hostConfig } from '@aalis/core';

// uses: { hostConfig }，apply 里：
const doc = hostConfig.use;

// 读取
doc.get('logLevel')                    // 顶层字段
doc.getAll()                           // 完整文档
doc.getPluginConfig(instanceId)        // 插件配置（键是实例 id；密钥字段上是引用，不是原值）
doc.isPluginDisabled(instanceId)       // 是否在停用名单
doc.getServicePreferences()            // 全局偏好；给 { for: 实例 id } 是那个插件的本插件偏好

// 改插件配置并生效（运行态、文档、密钥与落盘一步完成）
await doc.applyPluginConfig(instanceId, {...})

// 写入（只改文档，不改运行态）
doc.set('logLevel', 'debug')           // 顶层字段；plugins 不能经它整块替换
doc.setPluginConfig(instanceId, {...})  // 只收文档形态，密钥字段上的明文抛错
doc.removePluginConfig(instanceId)
doc.removeSecret(key)                   // 删一个没被引用的密钥（doc.unreferencedSecrets() 列出的），落盘后生效
doc.setPluginEnabled(instanceId, true)
doc.setServicePreference('llm', ctxId)                       // 全局偏好
doc.setServicePreference('llm', ctxId, { for: instanceId })  // 本插件偏好
doc.removeServicePreference('llm')

// 落盘
await doc.save()
```

各方法的语义（`save()` 的落盘次序、失败的传出与日志，按实例 id 取放的方法遇到 `__proto__` 这类 id 抛错等）见 [宿主配置文档契约](host-config.md#服务接口)。

### 跨重启保留

改插件配置用 `applyPluginConfig(instanceId, submitted)`：按宿主的配置政策补默认值、裁剪，拆出密钥、写文档、更新运行态（没登记的后缀实例按同模块定义登记）并落盘，不等重载或登记做完，返回 `refused`（运行态不受理，文档与密钥都与提交之前相同）或 `applied`（`changed` 为文档里这一段变没变，`trimmed` 为裁掉的字段，`saveError` 为落盘失败）。`submitted` 是文档形态，顶层值为 `null` 的键是清空，密钥字段上的引用表示保持，非空明文表示替换。写入规则见 [宿主配置文档契约](host-config.md#改插件配置)。

启停与服务偏好仍是管理动作只改运行态，文档写方法只改文档，要在重启后仍然生效须两边都写，写法与第一方的用法见 [宿主配置文档契约](host-config.md#启停与偏好-运行态与文档分开写)。

## 宿主的做法（`@aalis/core` 的 `createHost` 与 Node 宿主 `@aalis/runtime`）

文档、配置同步与插件发现不依赖平台，都在 `@aalis/core` 的 `createHost` 里（见 [宿主的装配](host.md)）：平台经 `config` 交来初始文档、`ConfigProvider` 与密钥存储，经 `configSync` 交来同步的政策。读写 YAML 文件的两个 provider 与 `start` 是 Node 的，从 `@aalis/runtime` 引。

- 配置文档（平台项 `config` 的 `initial`、`provider`、`secrets`）：文档的内存态、危险键检查与落盘委托。`ConfigProvider` 负责持久化（`save`）与外部变更监听（`watch`），`save` 会拒写的实现须另给 `assertSavable`（此刻保存会被拒时抛出同样的拒写错误、不写任何东西，宿主在写密钥文件之前先问它），`createFsYamlConfigProvider` 是读写 YAML 的实现。宿主的保存一个接一个做：上一次落定（写成或失败）才调下一次 `save`，交给它的是定格的一份文档，之后不再改它；写的途中文档按文件换下的（异步写盘时），同一次保存里照换下之后的再调一次。`ConfigProvider.header` 是写在整份说明最前面的一句，讲这种存法自己的规矩，不给时没有；`createFsYamlConfigProvider` 交的是下面「配置文件里的注释」里那句整行注释会被改写、留话写在行尾。`secrets` 是密钥存储 `{ values, provider?, label? }`，`createFsSecretsProvider` 是读写 `secrets.yaml` 的实现；`label` 是给人看的称呼，填进说到密钥存储的报错、日志与配置说明，`createFsSecretsProvider` 交回的是文件名，不给时是「密钥存储」；不给时没有密钥存储，密钥字段照旧以明文留在文档里。给了密钥存储却没给它的 `provider.save`、配置又会落盘（给了 `provider.save`）时直接抛错：否则密钥只在内存里，重启后引用落空。`plugins` 与其中每个实例的配置段都须是映射：留空（YAML 空键，解析成 `null`）读入即 `{}`，与不写、写 `{}` 同义；写成数组、字符串或数字时读入报错并点名那一段，启动时拒启，热重载时这次变更不生效，不转换形状、不换成默认值写回文件。顶层 `disabledPlugins` 须是实例 id 的列表：留空读入即 `[]`；写成字符串、映射，或列表里有不是字符串的项时，同样读入报错并点名（启动时拒启，热重载时这次变更不生效）。文档与密钥存储同样只收纯数据：配置文件或密钥文件里带 YAML 标签的值（`!!timestamp`、`!!binary`、`!!set`、`!!omap`）、`%YAML 1.1` 下不加引号的日期、`.inf`、`.nan` 读入报错并点名位置与种类（整份文件的根节点带标签时报的是 `A config must be a plain object`，不带种类），处置同上。YAML 自己认不出的标签（`!xxx`；没加引号、以 `!` 开头的值就是，要当字符串得加引号）按文件格式有误处理，错误码 `TAG_RESOLVE_FAILED`：宿主照收的话读到的是丢了标签的值（没写值的是空串），之后整份落盘会把原文写没。映射的键照字面读成字符串：没加引号的 `4.10`、`007`、`~` 就是这几个名字，不读成 `4.1`、`7` 与空值；只差引号的两个键（`1` 与 `"1"`）是重复键，按文件格式有误处理，错误码 `DUPLICATE_KEY`。以列表、映射作键（`? [a, b]`、`{ a: 1 }: x`）、以别名作键（`*k : x`）或给键带 `!!str` 以外的标签（`!!int 1: x`）的同样按文件格式有误处理，错误码 `NON_STRING_KEY`：这样的键读进来只能换成别的写法，之后整份落盘会把原来的写法换掉。嵌套超过 64 层（一个映射或列表算一层，从文件的根数起）的值同样读入报错并点名位置，处置同上。两个文件里写成整数、超出能精确表示范围的数（例如没加引号的 19 位 id）读入报错并点名键路径与行列，不舍入、也不转成字符串，要原样保留请加引号写成字符串，处置同上；能精确表示的大整数与写成浮点的数照常读入。宿主自己写出超出安全整数范围的数时逐位写全（如 `12345678901234567168`），写出的文件照常读回。
- `createFsYamlConfigProvider` 保存前比对盘上内容：文件里有尚未生效的外部修改（手改尚未热重载、改坏未能解析、另一个进程写过）时拒绝本次保存、不覆盖（拒绝原因为 `@aalis/core` 的 `ConfigSaveRefusedError`，用同包的 `isConfigSaveRefused` 判定；错误只带文件路径），宿主记一条告警。保存的文本里，键上方的整行注释按宿主交来的说明生成（见下面「配置文件里的注释」），盘上那一份里各键的次序与写在行尾的注释留着（例外见「配置文件里的注释」）；生成的文本与盘上相同时不重写文件。写入先写临时文件再改名替换，临时文件创建时即沿用原文件的权限位，没有原文件时为 0600；写临时文件或改名失败时删掉临时文件再传出原错误。配置文件或 `secrets.yaml` 是链接到别处的符号链接时，读写与监听落在它指向的那份上，链接保留，报错与拒写说明里的路径也是那份；指向在打开文件时定下，运行中换成链接或改了指向的不跟踪。拒绝之后调用方的文档已领先于文件，下一次文件变更即使内容与上次生效的那份相同也照常热重载，按文件重新核对；监听开始生效后立即核对一次，生效之前的手改随之生效。
- `host-config` 服务：`createHost` 把文档以 `host-config` 服务独占登记在根激活上，并经 `services.use.prefer` 应用文档里的服务偏好（全局偏好与本插件偏好），先于任何插件登记，偏好才先于全部提供者生效。`applyPluginConfig` 按平台给的 `configSync` 补默认值、裁剪 schema 外字段，与配置同步同一政策。
- 插件发现登记插件时，按实例 id 从文档取配置（解析密钥引用后）与停用标记，交给 `app.plugins.register`（见 [插件管理](plugin.md)）。`plugins` 下查不到插件的配置段（多为直接 `npm uninstall` 后的残留，也可能是之后才接上的插件的）不登记、不告警，文档本身不改；WebUI 把它们列在「没有装载的插件留下的配置」里。
- 登记前的配置同步：发现驱动把一个实例交给 `App` 之前（冷启动、热扫描、热重载时的登记，给已登记的包换代码），当场把要跑的那份定义的 `configSchema` 派生的默认值深合并进它在文档里的配置段（密钥字段的默认值不写进文档），按 schema 裁剪未知字段（`configSync.trimUnknownFields=false` 可保留；没有 `configSchema`、或它是空对象的插件不裁），并把密钥字段上的明文移进密钥存储；一批登记完，这一批有改动、有引用要补空条目、或各键的说明与上一次写盘用的不同（装进了新插件）就落盘一次（冷启动整批至多一次）。某个实例同步时抛错只记该条、不登记它（换代码时不换）；`App` 没受理的（定义过不了校验、实例正在卸载等）撤销这次同步。首次 apply 拿到的就是规范化后的配置；没有交给 `App` 的实例，它的配置段不动。
- 热重载（`Host.start()` 在发现插件之前接上，不等插件起完；首批登记之前到的改动，首批按改后的那一份登记）：文档或 `secrets.yaml` 被外部修改后，先按改动前后的文档核对服务偏好（改了的与新加的经 `services.use.prefer` 应用，删掉的 `unprefer`，没变的不动），再按同一政策同步已登记的实例（同步改了值、有引用要补空条目、或各键的说明与上一次写盘用的不同时落盘，手改只动了注释的不回写），然后把各实例的动作一起发出、一起等：文件里已没有配置段的 `name:suffix` 实例卸载（冷启动同样不会登记它们；卸完之前同步与重载都不碰它们；主实例正在关、配置段早在这次修改之前就删了的同样不碰，如市场卸载并删除配置、插件还没关完时），解析后的配置与运行态有差异的实例调用 `reload(id, { config })`（正在启动或启动失败的，配置段改过就调用，只改了不进运行态的条目也一样），停用名单（`disabledPlugins`）里这一轮进出的实例停用或启用（新列进去的 `disable`，拿掉的 `enable`；同一次改动里它的配置段也改了的，停用的停下之后只换配置，启用的先换配置再起；名单没变的实例不碰，记着失败的不借此重试），文件里新出现的后缀实例经发现驱动登记，判据与冷启动、`rescan()` 相同。一个清理不返回的实例只拖住它自己的动作与这一轮最后的「配置热重载完成」，不挡住别的实例；对 host-config 的 `watch` 的通知在各实例的动作发出之后就发（同步出错中止这一轮时也发），不等它们做完。应用开始停机之后（`app.stopping`）到来的变更不再重载；监听在宿主根清理时摘掉。
- 对齐配置文件：`Host.start()` 在首批插件加载完之后按这时各键的说明落盘一次，生成的文本与盘上相同时不重写，拒写或写失败只记告警：升级后说明变了、手改时删掉了说明，都在这时对齐。

**配置文件里的注释**：两行配置之间的整行注释归宿主，写在行尾的注释归你。宿主写文件时在每个键上方按它的说明写一行「标签：说明」，括注必填、密钥（填写后移进 `secrets.yaml`）与文件里看不到的默认值；说明取自宿主设置、各插件的 `configSchema` 与插件定义上的 `hostConfigKeys`，语言跟随全局语言。schema 里有、文件里没有的字段写成注释掉的键，去掉 `#` 填上值即生效（全局层由服务偏好承担的会话设置项不这样写）。各键保持文件里的次序，顶层键之间、插件段之间各空一行。别的整行注释在下一次写盘时不保留，要留话请写在行尾（`键: 值  # 留言`）。例外是序列里写成一行的非空映射或列表（如 `- { platform: qq, userId: "10000" }  # 备注`）：保存时改写成多行，后面的行尾注释没处挂，不保留；序列里的映射元素按整份值认，宿主改了它的任一个值（如启停一个 MCP server），这个元素里各键的次序与行尾注释都不保留；跨行写在 `{ }`、`[ ]` 里的映射或列表，逗号后面的行尾注释不保留；以及值是空列表、空映射的顶层键（`plugins` 与 `disabledPlugins` 除外）：保存时不写进文件，这一行连同它的行尾注释一起去掉。锚点与别名（`&a`、`*a`）读成各自的一份值，保存时照值各写一份，不再共用。已卸载插件留下的段没有说明来源，只留值与行尾注释，装回后按新版本写上说明。

为别的环境写宿主时给出自己的平台项，见 [宿主的装配](host.md) 与 [Node 宿主](../architecture/runtime.md) 的「怎么为别的环境写宿主」。下面是在 Node 上不经 `start`、自己装配的写法：

```typescript
import { hostPaths } from '@aalis/api-host-paths';
import { createHost, provide } from '@aalis/core';
import {
  createFsSecretsProvider,
  createFsYamlConfigProvider,
  createNodeModulesPluginLoader,
  derivePaths,
  logHub,
} from '@aalis/runtime';
import { DefaultLogger } from '@aalis/schema-log';

// 数据目录与安装集，均为绝对路径；第三个参数里的 name 是应用名，displayName 是给人看的写法（不给时就是应用名）
const paths = derivePaths('/srv/aalis/home', '/srv/aalis/app', { name: 'aalis', displayName: 'Aalis' });
// 日志写进 runtime 的日志中枢 logHub：runtime 的终端与文件日志只订阅这一个。
// 两个文件读写与监听中的告警记在交给它们的日志器上；配置还没读进来，级别先用 info
const early = new DefaultLogger('aalis', 'info', logHub);
const { config, provider } = createFsYamlConfigProvider(paths.config, early.child('config'));
const host = createHost({
  // 不给 secrets 则没有密钥存储
  config: { initial: config, provider, secrets: createFsSecretsProvider(paths.secrets, early.child('secrets')) },
  // level 是文档里的 logLevel
  logger: level => new DefaultLogger('aalis', level, logHub),
  loader: createNodeModulesPluginLoader(paths.app),
});
// host-config 与 plugin-source 已在根上；另加的宿主服务在 start() 之前提供
host.app.bind({ provide }).provide.use(hostPaths, paths, { exclusive: true });
await host.start();
```

不经 `createHost`、自己登记插件的宿主，默认值须深合并进配置（`createHost` 的配置同步即此政策），不能顶层浅合并：只写了半块的嵌套组会把默认值整块顶掉。

## 服务偏好

同一个服务有几个提供者时，每个消费插件按「本插件偏好 > 全局偏好 > 优先级 > 位次」选中一家（见 [服务模型](../concepts/service-model.md)）。两种偏好都只由用户设，插件代码只读：

- **全局偏好**：对所有插件生效。WebUI 在设置「系统」的服务偏好里改，配置文件写 `servicePreferences`。对话代理的模型是它的本插件偏好，在「会话默认」全局层的「模型」里改。
- **本插件偏好**：只对一个插件实例生效，压过全局偏好。WebUI 在这个插件的详情页「服务偏好」里改，列出它声明的、有几个提供者的服务，选「跟随全局」即清除；配置文件写 `pluginServicePreferences`，键是插件实例 id。

```yaml
servicePreferences:
  llm: "@aalis/plugin-llm-deepseek/deepseek-flash"
pluginServicePreferences:
  "@aalis/plugin-memory-summary":
    llm: "@aalis/plugin-llm-ollama/qwen3:8b"
```

偏好指向的那家不在（停用了、模型删了）时按下一级挑，回来后切回；那期间写入的数据进的是别家。WebUI 改的立即生效并写进配置文件；手改配置文件的随热重载生效，删掉的偏好同时从运行态撤回。

这两段都要写成上面这样的对照表，值是字符串。整段或某个插件的那一段写成了列表或单独一个值，或哪一项的值不是字符串：启动时报错点名那一处、不启动；运行中手改成这样的，这次改动搁置、文件不动，改对之后再随热重载生效。留空的段当作没有偏好。

**不需要让某个插件改用别家、也不需要它固定用某一家的，就别设本插件偏好，只用全局偏好。** 下面两类服务按插件分开选会出错：

- 「谁生效」由当前选中者决定的服务，如 `trigger`：各插件看到的选中者不同，就会两边都以为自己生效，或都以为自己不生效。
- 多个插件共用同一份数据的服务，如 `memory`（message-archive 写、memory-history 读）、`storage`、`vectorstore`、`embedding`：两边选的不是同一家，就读不到对方写的。`embedding` 的输出是向量索引的键，同一份索引的读写两方必须用同一个模型；memory-vector 只比同一模型算出的向量，分开后表现为查不到，而不是查错。

插件一定要某一家提供某个服务时，core 不提供强制机制：插件在自己的文档里写明，由用户按插件设本插件偏好。

## 密钥配置

schema 里标了 `secret: true` 的字段是凭据（API key、token、可能带账号密码的连接串）。Node 宿主把它们的值存在数据目录的 `secrets.yaml` 里（0600），`aalis.config.yaml` 里只放引用 `{ $secret: '<键>' }`：

```yaml
# aalis.config.yaml
plugins:
  "@aalis/plugin-llm-deepseek":
    apiKey: { $secret: "@aalis/plugin-llm-deepseek.apiKey" }
```

```yaml
# secrets.yaml
"@aalis/plugin-llm-deepseek.apiKey": "<你的 API key>"
```

- **填写**：在 WebUI 里填，或直接把明文写进 `aalis.config.yaml`。宿主同步插件配置时（启动、热重载、市场装载插件）把密钥字段上的非空明文移进 `secrets.yaml`，原处换成引用；这会改写配置文件，日志只写实例、字段路径与键名，不写值。从配置文件里移走的明文一律按「键名」一条取新键，不改 `secrets.yaml` 里已有的值：手改把引用写岔了（少写 `$`、多带一个键）也当成填了新值，原来的密钥还在，把引用改回来就好；手改换密钥时旧值留在 `secrets.yaml` 里，共用它的别的实例照旧用旧值，不再需要时在 WebUI 的「没人引用的密钥」里或手动删掉。在 WebUI 里替换时，顶层与分组里的字段写进原处引用的那个键，键被别处共用时一并改到它们；一次提交里几处往同一个键写了不同的值时，先处理的那一处写进这个键，其余各取新键。数组元素里的字段一律取新键。移走之前的明文仍可能留在编辑器的备份文件与 git 历史里。`''`、空 map、空 list 不算密钥值，原样留在配置里。经 `applyPluginConfig`（WebUI 保存）提交时，本次新引入的悬空引用（键在 `secrets.yaml` 里没有值，也不是这次写入的）被拒绝，WebUI 回 400，运行态与文档都不动；提交前就悬空、原样带回的不拦。
- **键名**：缺省是 `<实例 id>.<字段路径>`，数组元素里的字段路径不带下标（如 mcp-client 各 server 的 `env` 是 `@aalis/plugin-mcp-client.servers.env`）；这个键已被占用（配置里有引用指向它，或 `secrets.yaml` 里已有、有值且值不同）时依次加 `-2`、`-3`。手写引用时键名可以自己起，不必与字段的位置对应；像数字、`true` 这样会被 YAML 读成别的类型的要加引号，`__proto__`、`constructor`、`prototype` 不能用。`$secret:` 后面空着的，宿主按这一条给它键名，`secrets.yaml` 里已有这个键、没有别处引用时就接着用它；数组元素里的只接着用还没有值的，已有的值可能是删掉的元素留下的。几处配置可以手写成指向同一个键，共用一个密钥；在 WebUI 里替换共用的键会一并影响它们。标在 map、list 上的字段整个值算一个密钥。
- **读取**：宿主把配置交给插件之前解析引用，插件经 `parseConfig` 读到的是原值，读取配置的代码不需要改。单行的（`string`）首尾的换行去掉再交；中间夹着换行或别的控制字符（制表符除外）的按无效处理，原因不带原值，在 WebUI 里填时保存就被拦下。引用的键在 `secrets.yaml` 里没有值（不在里面，或是 `null`、`''`、空 map、空 list）时，宿主记一条错误（点名实例、字段与键）。用 `parseConfig` 读取、且装的是新版 schema-config 的插件激活失败，消息点名键名，不回落默认值（网络出口的密码例外：只有那个出口不用，网络服务照常起，见 [plugin-network](../plugins/plugin-network.md#写错时)）；不走 `parseConfig` 的插件会拿到引用对象，由诊断插件的检查 `config.secrets` 报出（读 host-config 的 `danglingSecrets()`，每个有悬空引用的实例报一条 error，点名字段与键）。在 WebUI 重新填写，或在 `secrets.yaml` 里填上值即可。
- **空条目**：配置文件引用着、`secrets.yaml` 里没有的键，宿主补一条空的（`"<键>": ""`）等人填。启动时、手改配置文件之后与每次保存时补。没装载的插件的配置段也算，手改之后留到下一次保存补。先把配置文件保存一次，写成之后才补：写不进去（如放在只读目录里）时不补，空着的 `$secret:` 也写不回键名，两样都要自己写上。改了 `secrets.yaml` 的，宿主不自己回写它：那时还缺的键，等到下次手改配置文件、在 WebUI 里保存或重启时再补。键名写错也会多出一条空的，改回来之后它没人引用，照下面「保存」一条处置。
- **保存**：先写 `secrets.yaml`、再写 `aalis.config.yaml`，文档里的引用落盘时它指向的值已经在盘上。保存一个接一个做：上一次还没落定时发起的，等它落定（写成或失败）才开始；每次保存开始时把密钥与文档各定格一份，写出去的是这两份；写的途中（异步写盘时）读进来外部修改、按文件换下的，照换下之后的从头再写。`aalis.config.yaml` 有尚未生效的外部修改、这次保存会被拒时，`secrets.yaml` 也不写，两个文件都保持原样（宿主问过主配置能不能写之后、写完 `secrets.yaml` 之前主配置才被别的进程改了的，只写成 `secrets.yaml`；写成 `secrets.yaml` 之后主配置因别的原因写失败的也一样）。这样写进 `secrets.yaml` 的值已经生效：其中写在已有键上的新值，之后主配置按文件换下时不随之退回。之后主配置的外部修改热重载进来、文档按文件换下时，还没写进 `secrets.yaml` 的密钥一并作废，插件按两个文件的内容重载。`secrets.yaml` 的临时文件一律以 0600 创建，不沿用原文件的权限位。宿主经自己的写入（WebUI 改配置、删除实例、卸载插件）去掉了最后一处引用的键，在保存时从 `secrets.yaml` 删除。删除在主配置写成之后做；这时主配置又有尚未生效的外部修改、或写 `secrets.yaml` 失败的，不让保存报错，日志里记一条 warn 点名没删成的键，下次保存再删；没补成的空条目同样处理。键删掉之前，两个文件里任何一个的外部修改读了进来，就不再自动删它。手改配置文件不会触发删除，手加进 `secrets.yaml`、还没被引用的键也不动。配置同步写回时裁掉的字段（例如手改把字段名写错）里的引用同样不触发删除，它指向的键留在 `secrets.yaml` 里。这些留在 `secrets.yaml` 里、没有被任何配置段引用的键由 host-config 的 `unreferencedSecrets()` 列出（只有键名），`removeSecret(key)` 点名删其中一个：与上面同一条路，主配置写成之后才删，那时又被引用了的留着。
- **外部修改**：`secrets.yaml` 与主配置一样被监听，改动后只重新加载解析结果有变化的实例；有尚未生效的外部修改时保存同样拒写，之后与主配置拒写一样按文件核对：修好或改动 `secrets.yaml` 后，密钥与配置文档都以两个文件的内容为准，被拒的密钥写入与这期间没写进文件的配置改动一并作废，插件随之按文件重载；要保留那次改动，重新提交即可。配置不落盘的宿主没有配置文件上的那一份可退，被拒的密钥写入照下面写入失败时处理。写入因其它原因失败（如没有写权限）时，已提交、还没写成的密钥留在内存里，其间 `secrets.yaml` 被外部改动时，配置还引用着的并进新读到的内容（同一个键上以还没写成的值为准）、下次保存时写入，没人引用的作废（其间主配置的外部修改热重载进来时全部作废，见上一条）。改成空文件或只剩注释时按空的密钥文件处理。运行中删掉 `secrets.yaml` 不算清空：宿主读不到它时当成编辑器先删后建的中间状态，沿用内存里的值；文件要等下一次有密钥要写的保存（提交了密钥，有没人引用的键要删，或有空条目要补）才按这些值重新写出，只改了别的配置的保存不写它，在那之前重启，配置里的引用就都悬空了。要撤掉密钥，删掉文件里对应的键或把文件改成空的。两个文件格式有误时，日志只给 YAML 的错误码与行列，不带原文：启动时解析失败拒绝启动，运行中解析失败沿用上一份内容。YAML 的警告（例如不认识的指令）同样只记错误码与行列，不经 Node 的 process warning 打到 stderr；认不出的标签不算警告，按格式有误处理（见上面「宿主的做法」第一条）。
- **仍是明文的情况**：没有 `configSchema` 的插件、没有标 `secret` 的字段，值照旧留在 `aalis.config.yaml` 里；自组装宿主创建配置存储时不给密钥存储的，密钥字段也照旧以明文留在文档里。没装上或加载失败的插件，宿主不处理它们的配置段，明文原样保留；这类残留段要手动删掉（WebUI 列在「没有装载的插件留下的配置」里），或装好插件后再启动一次。
- **保护**：存储插件不许经任何根读写 `secrets.yaml`（见 [plugin-storage-local 的「宿主控制文件」](../plugins/plugin-storage-local.md#宿主控制文件)）；脚手架生成的 `.gitignore` 已包含整个数据目录 `data/`。备份数据目录时连同 `secrets.yaml` 一起备份，只备份 `aalis.config.yaml` 的，恢复后引用落空，按上面「空条目」一条补上待填的键，密钥要重新填。

> 配置里没有环境变量插值：写 `${VAR}` 会被原样当作字面量字符串处理，据此配置的鉴权将失败。

## 核心配置字段

> 表单描述是 `@aalis/core` 导出的 `CORE_CONFIG_SCHEMA`，改了要重启才生效的键是 `CORE_RESTART_KEYS`；表单词汇（字段类型、判定规则）在 `@aalis/schema-config`。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `logLevel` | select | 'info' | 日志等级 |
| `stopTimeoutSeconds` | number（0 到 2147483） | 30 | 停机等待上限（秒）：停机或重启时等插件关完的最长时间，0 表示一直等 |

`logLevel` 只在启动时读取，改了要重启；`stopTimeoutSeconds` 每次停机时现读，改了不用重启。`createHost` 按 `CORE_CONFIG_SCHEMA` 判定，与 WebUI 设置页同一套规则：留空（YAML 空键）当作未配置，不合法的写法（`logLevel` 不是可选值，`stopTimeoutSeconds` 不是有限数、小于 0 或大于 2147483，后者是定时器能计的最长时间）记一条告警，同样按默认值处理。

`stopTimeoutSeconds` 是宿主给停机设的等待上限，到时做什么见 [宿主的装配](host.md) 的停机一节；Node 宿主上哪些停机走它见 [Node 宿主](../architecture/runtime.md)。

指令前缀不是顶层字段，写在 `plugins["@aalis/plugin-commands"].commandPrefix`（默认 `/`）；写到顶层不会生效。WebUI 的 `PUT /api/config` 只收上表的键，请求体里有别的顶层键时回 400 并点名，什么都不写。
