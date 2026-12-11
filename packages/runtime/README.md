# @aalis/runtime

Aalis 独立部署运行时：node_modules 插件加载 + YAML 配置与密钥文件 + 一行启动 start

## 安装

```bash
pnpm add @aalis/runtime
```

## 提供 / 依赖

宿主组装件，不是插件；`start` 在根上独占登记 `host-paths`（`@aalis/api-host-paths`）、`host-logs`（`@aalis/api-host-logs`）、`host-config`（`@aalis/api-host-config`）、`plugin-source`（`@aalis/api-plugin-source`）、`host-restart`（`@aalis/api-host-restart`）与 `host-shutdown`（`@aalis/api-host-shutdown`）六个服务。主要导出：`start`、数据目录的 `parseHostArgs` / `resolveDataDir` / `derivePaths` / `isDataDirInitialized` / `initDataDir`、`createNodeModulesPluginLoader`、`createFsPluginLoader`、`createHostLogs`、`createFsYamlConfigProvider`、`createFsSecretsProvider`、`createHostRestart`、`createProcessRespawnStrategy`。配置文档、配置同步与插件发现驱动（`createConfigStore`、`installHostConfig`、`withPluginConfigSync`、`createPluginDiscovery` 等）不依赖平台，在 `@aalis/core`。peer：`@aalis/core`。

```ts
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '@aalis/runtime';

// 安装集是入口文件所在目录；数据目录按 --data、AALIS_DATA 的顺序取，缺省是这个目录下的 data/（--profile <名> 时是 data-<名>/）
start({ name: 'Aalis', appDir: dirname(fileURLToPath(import.meta.url)) });
```

第一次运行前在启动命令里加上 `--init` 初始化数据目录。

`name` 是应用给自己的名字，必填，照给人看的样子写（如 `MyApp`；只许字母与数字）。它原样是显示名，它的小写是应用名：主配置文件名（`<应用名>.config.yaml`）、环境变量名的前缀（`<应用名的大写>_`）、日志的根 scope 与终端提示的前缀都跟着应用名走。下文以 `Aalis` 这个名字为例。

配置里标了 `secret: true` 的字段，值存在数据目录的 `secrets.yaml`（0600），`aalis.config.yaml` 只放引用 `{ $secret: '<键>' }`；写进主配置的明文在启动或热重载时自动移过去。备份数据目录时连同 `secrets.yaml` 一起备份。

## 文档

详见 [docs/architecture/runtime.md](https://github.com/AalisLabs/Aalis/blob/main/docs/architecture/runtime.md)。

## 许可

见仓库根目录 LICENSE。
