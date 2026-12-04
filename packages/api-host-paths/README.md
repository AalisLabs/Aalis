# @aalis/api-host-paths

宿主路径契约：`host-paths` 服务描述符与路径类型 `HostPaths`。不含服务实现。

## 角色

- `hostPaths`：服务描述符。Node 宿主 `@aalis/runtime` 在启动时解析数据目录与安装集，把结果以它独占登记在根上；别的宿主要让插件定位这些目录，自己提供。插件在 `uses` 里声明它，不读 `process.cwd()`。
- `HostPaths`：应用名（`name`，宿主应用给自己起的名字，没另给时是 `aalis`）、显示名（`displayName`，给人看的应用名字，没另给时是 `Aalis`）、数据目录（`data`）、可选的 profile 名、安装集（`app`），以及数据目录里宿主自己用的各处的绝对路径（`config`、`secrets`、`logs`、`run`、`self`）。
- `envPrefix(name)`：本实例环境变量名的前缀，应用名的大写加下划线（`aalis` 的是 `AALIS_`）。

`--init` 会建出这几个目录。数据目录下放插件数据的各处（状态、缓存、临时文件、默认工作区等）不在这份路径里：位置由提供存储的插件定，插件经存储服务取用。`logs` 是文件日志所在；`self` 放存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），runtime 从 `self/plugins` 装载数据目录里的插件包，存储插件另以 `self:/` 根把它给插件用，各插件经 api-storage 的 `content` 在里面按目录名分开；`run` 里放 runtime 自己的实例锁；`secrets.yaml` 存配置里密钥字段的值，只由宿主读写，存储插件不许经任何根读写它。

## 安装

```bash
pnpm add @aalis/api-host-paths
```

## 使用

```ts
import { hostPaths } from '@aalis/api-host-paths';

// uses: { paths: hostPaths }
const { app, home } = caps.paths.use;
```

数据目录的解析规则（`--data`、`AALIS_DATA`、`--profile` 等）见 `@aalis/runtime` 的文档。
