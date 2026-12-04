# api-host-paths — 宿主路径契约

**包名**: `@aalis/api-host-paths`  
**源码**: `packages/api-host-paths/src/index.ts`  
**实现**: 宿主提供（Node 宿主为 `@aalis/runtime` 的 `startAalis`）

## 概述

数据目录装着一个实例的全部状态：配置、密钥、数据库、日志、人设卡、技能、默认工作区。安装集是放 `package.json` 与 `node_modules` 的目录（源码形态另有 `packages/`），也就是部署目录；没有另行指定时数据目录就在它下面：没有 profile 时是 `data/`，profile `<名>` 是 `data-<名>/`。两者都由宿主在启动时解析一次，之后不变；进程的 cwd 不带任何语义。

本包定义 `hostPaths` 描述符（服务名 `host-paths`）、路径类型 `HostPaths`、缺省数据目录的目录名 `DATA_DIR_NAME`（`'data'`，宿主按它解析数据目录，触及按它认出同一部署下的其他实例）、环境变量名前缀的算法 `envPrefix(name)`（应用名的大写加下划线，`aalis` 的是 `AALIS_`）与宿主没另给时的应用名与显示名 `DEFAULT_APP_NAMES`（`{ name: 'aalis', displayName: 'Aalis' }`，宿主不提供 host-paths 时，用这两个名字的插件按它），不含实现。Node 宿主 `@aalis/runtime` 在根上独占提供它，解析规则见 [runtime 的「数据目录」](../architecture/runtime.md#数据目录)；其他宿主要让插件定位这些目录，需自行 provide 本描述符。插件要用时在 `uses` 里声明，不读 `process.cwd()`（architecture 守卫 `test/architecture/process-cwd.test.ts` 会拦下）。

## 服务接口

```ts
interface HostPaths {
  readonly name: string;      // 应用名：宿主应用给自己起的名字，没另给时是 aalis；主配置文件名、环境变量名的前缀与日志的根 scope 由它派生
  readonly displayName: string; // 显示名：给人看的应用名字（界面标题、横幅、对外自报的名字），没另给时是 Aalis
  readonly data: string;      // 数据目录（Node 宿主给真实路径，符号链接已解开）
  readonly profile?: string;  // 经 --profile 或环境变量 <前缀>PROFILE 选中数据目录时才有（数据目录是部署目录下的 data-<profile>）
  readonly app: string;       // 安装集
  readonly config: string;    // <数据目录>/<应用名>.config.yaml
  readonly secrets: string;   // <数据目录>/secrets.yaml（密钥的值，由宿主读写）
  readonly state: string;     // 插件状态：数据库、向量库、checkpoint、各插件的数据目录
  readonly logs: string;      // 文件日志 latest.log 所在目录
  readonly cache: string;     // 缓存
  readonly run: string;       // 实例锁（runtime 自用）与本机客户端用的运行文件（连接地址与凭据）
  readonly tmp: string;       // 临时区
  readonly self: string;      // 存下来就会自己生效的内容：人设、技能等，各插件按目录名分开
  readonly workspace: string; // 默认工作区：owner 本机默认工作区的真实文件夹
  readonly places: string;    // 聊天窗口各自的文件夹所在的目录；窗口自己的文件夹第一次要用时才建
  readonly attachments: string; // 会话里收到的文件（图片、音频、视频与别的文件）存放的目录
}
```

除 `name`、`displayName` 与 `profile` 外全部是绝对路径。插件里要按应用分开的名字（如只按主机区分的 cookie）从 `name` 取。宿主在登记任何插件之前提供，运行中不会替换，所以插件可以在激活时取一次留用。

第一方插件不直接拼这些路径，而是经 `@aalis/plugin-storage-local` 按它们派生的内部根访问：`state` 是 `data:/`（`state/plugins` 是 `pluginData:/`），`tmp`、`cache`、`logs`、`self` 是同名的根；`self` 放存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），各插件经 api-storage 的 `content` 在 `self:/<目录名>/` 里分开；`workspace` 是默认工作区：storage-local 里没写 `path` 的用户根（缺省的 `workspace:/`）指向它，它也是触及（plugin-reach）的默认主目录。`secrets.yaml` 存配置里密钥字段的值（见 [运行态与配置文档](../core/config.md#密钥配置)），只由宿主读写；经 storage 读写 `secrets.yaml`、改写 `config` 都会被拒绝。

## 使用

```ts
import { hostPaths } from '@aalis/api-host-paths';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: 'my-plugin',
  uses: { paths: hostPaths },
  apply({ paths }) {
    const { app } = paths.use; // 安装集
  },
});
```

宿主不一定提供它（嵌入式宿主、测试夹具）。离开它就做不了事的插件声明为 required，宿主不提供时停在 pending；只有部分功能依赖它的插件写成 `optional(hostPaths)`，取不到时让对应功能降级（例如 WebUI 的市场与系统组件接口回 503）。自己组装 `App` 的宿主要在登记插件之前提供它，顺序为先 `hostPaths`、再 `installHostConfig`，见 [运行态与配置文档](../core/config.md)。

## 第一方使用方

| 插件 | 用途 | 宿主不提供时 |
|---|---|---|
| `plugin-storage-local` | 用户根的相对路径按数据目录解析；没写 `path` 的用户根（缺省的 `workspace` 根）取 `workspace`；内部根按 `state`、`tmp`、`cache`、`logs`、`self` 派生；拦住经存储访问 `secrets` 与改写 `config` | 停在 pending（required） |
| `plugin-package-manager` | 往安装集里装卸插件（与插件加载器读同一份 `package.json`） | 停在 pending（required） |
| `plugin-webui-server` | 市场、系统组件与前端发现读安装集（可选依赖） | 市场与系统组件接口回 503，发现不到前端，只剩 HTTP 接口 |
