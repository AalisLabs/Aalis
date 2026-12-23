# plugin-doctor — 系统诊断

**包名**：`@aalis/plugin-doctor`  
**源码**：`packages/plugin-doctor/src/index.ts`  
**契约**：[doctor 服务](../services/doctor.md)

## 概述

`doctor` 服务的默认提供者：收各插件登记的检查项，跑一遍，出一份报告。内置几项与具体功能无关的检查，另给 WebUI 的诊断页与 `/doctor` 指令。它不自己定时跑。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-doctor',
  displayName: '系统诊断',
  subsystem: 'platform',
  uses: {
    provide,
    logger,
    events,
    services,
    plugins: optional(pluginsService),   // plugins.status 读插件状态；缺席时报一条 warn、跳过插件检查
    commands: optional(commands),        // /doctor
    webui: optional(webuiServer),        // 诊断页与提示
    hostConfig: optional(hostConfig),    // services.preferences 与 config.secrets 读宿主配置
    source: optional(pluginSource),      // plugins.pending 追根时，认没在跑的插件会提供什么
  },
  apply(caps) { /* 见源码 */ },
});
```

无配置项。

## 检查项

| 检查项 | 查什么 | 登记方 |
|---|---|---|
| `env.node` | Node 版本够不够（24.15.0 起） | 本插件 |
| `env.platform` | 写出系统平台，恒为通过 | 本插件 |
| `plugins.status` | 激活失败、缺服务、在等与正在关的插件 | 本插件 |
| `services.preferences` | 服务偏好指向的提供者在不在 | 本插件 |
| `config.secrets` | 配置里引用的密钥在不在密钥存储里 | 本插件 |
| `storage.roots` | 数据目录里各存储根写不写得进去 | [plugin-storage-local](./plugin-storage-local.md) |
| `i18n.languages` | 语言列表里有没有插件提供不了的语言 | [plugin-i18n](./plugin-i18n.md) |
| `reach.sandbox` | 有没有可用的命令沙箱 | [plugin-reach](./plugin-reach.md) |

登记检查项的还有 plugin-embedding-ollama、plugin-media 与 plugin-trigger-laya。内置各项的判据、报告的形状与怎样登记自己的检查项见 [doctor 服务](../services/doctor.md)。

## 入口

- **诊断页**：在插件详情里，「立即运行」跑一遍，下面列上次运行的时间、三种结果的个数与结果表。
- **`/doctor`**：跑一遍并回一份纯文本报告，默认 2 级、不确认；报告里有存储根的路径与插件的报错原文，不对 0 级开放。
- **提示**：每次跑完有错误或警告时，在 WebUI 发一条提示，跳到诊断页；全部通过后撤回。
