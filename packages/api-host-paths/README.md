# @aalis/api-host-paths

宿主路径契约：`host-paths` 服务描述符与路径类型 `HostPaths`。不含服务实现。

## 角色

- `hostPaths`：服务描述符。Node 宿主 `@aalis/runtime` 在启动时解析数据目录与安装集，把结果以它独占登记在根上；别的宿主要让插件定位这些目录，自己提供。插件在 `uses` 里声明它，不读 `process.cwd()`。
- `HostPaths`：应用名（`name`，宿主应用给自己起的名字，没另给时是 `aalis`）、显示名（`displayName`，给人看的应用名字，没另给时是 `Aalis`）、数据目录（`data`）、可选的 profile 名、安装集（`app`），以及数据目录布局里各处的绝对路径（`config`、`secrets`、`state`、`logs`、`cache`、`run`、`tmp`、`self`、`workspace`、`places`、`attachments`）。
- `envPrefix(name)`：本实例环境变量名的前缀，应用名的大写加下划线（`aalis` 的是 `AALIS_`）。

`--init` 会建出布局里的目录。插件的数据经 `@aalis/plugin-storage-local` 按这些路径派生的内部根读写（`state` 是 `data:/`，`tmp`、`cache`、`logs`、`self` 是同名的根）；`self` 放存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），各插件经 api-storage 的 `content` 在里面按目录名分开；`workspace` 是默认工作区，owner 本机默认工作区的真实文件夹，存储插件缺省的 `workspace:/` 根与触及的默认主目录都指向它；`places` 下是聊天窗口各自的文件夹，窗口自己的文件夹第一次要用时才建；`attachments` 放会话里收到的文件（图片、音频、视频与别的文件）；`run` 里放 runtime 自己的实例锁；`secrets.yaml` 存配置里密钥字段的值，只由宿主读写，存储插件不许经任何根读写它。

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
