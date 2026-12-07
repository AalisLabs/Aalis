# @aalis/api-host-config

宿主配置文档契约：`host-config` 服务描述符、`HostConfig` 读写面与配置文档类型 `ConfigDocument`。不含服务实现。

## 角色

- `hostConfig`：服务描述符。Node 宿主 `@aalis/runtime` 把配置文档（`aalis.config.yaml`）以它独占登记在根上；别的宿主要让插件读写文档，自己提供。管理类插件（WebUI、市场、authority）在 `uses` 里声明它。
- `HostConfig`：文档读写面加 `save()`。读写的是文档形态：schema 里 `secret: true` 的字段在文档里是引用 `{ $secret: '<键>' }`，值在宿主的密钥存储里，插件读原值用自己的 `config`。
  - 读法（`get`、`getAll`、`getPluginConfig`、`getServicePreferences`）返回复制品，写方法存的也是入参的复制品：之后改这些对象都不影响文档，要改经写方法写回。
  - 改插件配置用 `applyPluginConfig(instanceId, submitted)`：按宿主的配置政策补默认值、裁剪，拆出密钥、更新运行态、写文档并落盘一步完成，不等重载或登记做完，返回 `{ status: 'refused' }` 或 `{ status: 'applied', reloaded, changed, trimmed, saveError? }`。
  - `setPluginConfig` 只写文档，密钥字段上的非空明文抛错（宿主查得到 schema 时）。
  - `unreferencedSecrets()` 列出密钥存储里没有被任何配置段引用的键（只有键名），`removeSecret(key)` 删其中一个，`save()` 之后生效。
  - `danglingSecrets()` 列出配置里引用了密钥存储里没有的键的已登记实例，各带它悬空的引用（字段位置与键）。
  - 其余写方法只改文档；启停、服务偏好等管理动作只改运行态，要跨重启保留，调用方两边都写。
- `ownHostConfig`：只读窄面，与 `hostConfig` 同一个服务名、描述符对象不同。`get()` 返回本实例在文档里那一段的复制品（没有这一段时为空对象），`watch(fn)` 同 `HostConfig.watch`（整份文档里哪里变了都通知），没有写方法。按会话读带标记字段（configSchema 顶层写了 `session` 的字段）的插件、只要文档变化通知的插件在 `uses` 里声明它，不声明整份 `hostConfig`。它只供消费，不能拿去 provide。
- `HostConfig.watch(fn)`：宿主配置文档在内存里确实被改了之后调用 `fn`，含义是「请重读」，不说明改了哪里。写入相同的值、启停、配置文件解析失败都不调；不表示已落盘。登记时不调；改动之后的下一个微任务里调，期间的多次改动合并成一次；`fn` 抛错或返回被拒的 Promise 由宿主记一条 error，不影响别的订阅方。返回退订；要随本插件的激活撤回，经选择层的 `follow` 登记：`caps.hostConfig.follow(config => config.watch(fn))`。
- `hostConfigNotes`（服务名 `host-config-notes`）：宿主写进配置文件的说明的渲染，`render(value)` 把值里的文字对象换成文字。由管语言的插件提供，没有提供者或它抛错时宿主按原文写。
- `ConfigDocument`：配置文档类型，也是各域业务字段做 declaration merging 的目标。
- `HostConfigKeyNote` 与插件定义上的 `hostConfigKeys`：插件写进文档顶层的键的说明（标签、说明，值是映射时各子键的说明），键名到说明，宿主拿它向人说明这些键。
- `ConfigSaveRefusedError` / `isConfigSaveRefused(err)`：配置源有尚未生效的外部修改、宿主为免覆盖而拒写时 `save()` 的拒绝原因，以及用来把它与写入失败区分的判据。判据按错误的 `name` 判定，进程里装有两份本包时也认得。
- `saveFailureText(err, reconcile)`：落盘失败的那一句（文字对象）。拒写说已在运行态生效、未写入配置文件，并按 `reconcile`（`'reload'` 或 `'restart'`）说之后怎样与文件对齐；其余失败说写入失败、改动保留在文档里。

## 安装

```bash
pnpm add @aalis/api-host-config
```

## 使用

```ts
import { optional } from '@aalis/core';
import { hostConfig } from '@aalis/api-host-config';

// uses: { plugins: pluginsService, doc: optional(hostConfig) }
if ((await plugins.use.disable(id)) && doc.present) {
  doc.use.setPluginEnabled(id, false);
  await doc.use.save();
}
```

扩展文档字段：

```ts
declare module '@aalis/api-host-config' {
  interface ConfigDocument {
    myFeature?: { enabled: boolean };
  }
}
```
