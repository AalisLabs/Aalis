# @aalis/runtime

Aalis 独立部署运行时：node_modules 插件加载 + YAML 配置与密钥文件 + 一行启动 startAalis

## 安装

```bash
pnpm add @aalis/runtime
```

## 提供 / 依赖

宿主组装件，不是插件；`startAalis` 在根上独占登记 `host-paths`（`@aalis/api-host-paths`）、`host-logs`（`@aalis/api-host-logs`）、`host-config`（`@aalis/api-host-config`）、`plugin-source`（`@aalis/api-plugin-source`）、`host-restart`（`@aalis/api-host-restart`）与 `host-shutdown`（`@aalis/api-host-shutdown`）六个服务。主要导出：`startAalis`、数据目录的 `parseHostArgs` / `resolveDataDir` / `derivePaths` / `isDataDirInitialized` / `initDataDir`、`createNodeModulesPluginLoader`、`createFsPluginLoader`、`createPluginDiscovery`、`createConfigStore`、`installHostConfig`、`createHostLogs`、`withPluginConfigSync`、`createFsYamlConfigProvider`、`createFsSecretsProvider`、`createHostRestart`、`createProcessRespawnStrategy`。peer：`@aalis/core`。

```ts
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAalis } from '@aalis/runtime';

// 安装集是入口文件所在目录；数据目录按 --data、AALIS_DATA 的顺序取，缺省是这个目录下的 data/（--profile <名> 时是 data-<名>/）
startAalis({ appDir: dirname(fileURLToPath(import.meta.url)) });
```

第一次运行前在启动命令里加上 `--init` 初始化数据目录。

以本包为底座的另一个应用给 `startAalis` 传 `name`：自己的名字，照给人看的样子写（如 `MyApp`；只许字母与数字，缺省 `Aalis`）。它原样是显示名，它的小写是应用名：主配置文件名（`<应用名>.config.yaml`）、环境变量名的前缀（`<应用名的大写>_`）、日志的根 scope 与终端提示的前缀都跟着应用名走。下文以缺省的名字为例。

配置里标了 `secret: true` 的字段，值存在数据目录的 `secrets.yaml`（0600），`aalis.config.yaml` 只放引用 `{ $secret: '<键>' }`；写进主配置的明文在启动或热重载时自动移过去。备份数据目录时连同 `secrets.yaml` 一起备份。

## 文档

详见 [docs/architecture/runtime.md](https://github.com/AalisLabs/Aalis/blob/main/docs/architecture/runtime.md)。

## 许可

见仓库根目录 LICENSE。
