# 宿主重启契约

**包名**：`@aalis/core`  
**源码**：`packages/core/src/host-restart-contract.ts`  
**实现**：宿主交来重启策略，本包的 `createHost` 受理请求（见 [宿主的装配](host.md)）

## 概述

重启是宿主的事：怎么换一个新进程、旧进程何时退出、新实例没起来怎么办，只有宿主知道。`App` 只管插件的装配与启停，没有重启的概念；要重启的插件在 `uses` 里声明本服务。

契约是 `hostRestart` 描述符（服务名 `host-restart`）、服务接口 `HostRestart` 与回滚凭据 `RestartRollback`，都从 `@aalis/core` 引入。宿主把重启策略（`HostPlatform.restart`）交给 `createHost`，它就在根上独占提供本服务、受理请求；不能重启的宿主不交，如没有重启能力的嵌入式宿主。服务缺席即「这个宿主不能重启」。

## 服务接口

```ts
interface HostRestart {
  restart(opts?: { rollback?: RestartRollback }): void;
}

interface RestartRollback {
  reason: string;
  restore: Array<{ path: string; content: string; deleteIfEmpty?: boolean }>;
  postRestore?: {
    cmd: string;
    args: string[];
    cwd: string;
    env?: Record<string, string | undefined>;
    display?: string;
  };
}
```

- `restart(opts)`：请求重启。受理后立即返回，停机与换新实例在之后进行，时序由宿主决定。只受理一次：已受理过的再调是空操作；未受理过而应用已开始停机时抛错。
- `opts.rollback`：新实例没能接管时，宿主用它把工程恢复原样。由发起方在改动工程之前构造：`restore` 是要还原的文件（绝对路径与原内容；`deleteIfEmpty` 表示这个文件原本不存在，回滚时删掉它），`postRestore` 是还原之后要跑的命令（如重新安装依赖），`env` 是它的整份环境，省略时继承宿主的（里面可能有带口令的代理地址，宿主不把它写进输出），`display` 是它写给人看的写法，照着贴进终端就能跑：没跑成、或有文件没还原而跳过它时，宿主把它写进输出，由人手动补跑，省略时写 `cmd` 与 `args` 用空格接起来的样子。凭据只在宿主的内存里，不落盘。

## Node 宿主的做法

`start` 按启动方式选交给 `createHost` 的重启策略：直接启动的进程自己拉起下一代、等它报就绪后退出；带 `--service` 由服务管理器托管的进程停机后以约定的退出码退出，由服务管理器拉起。直接启动时，新实例在就绪之前退出的，按 `rollback` 还原文件、执行 `postRestore`，再拉起原来的版本（这期间收到终止信号或关机请求的，还原与 `postRestore` 照常做完，不再拉起原来的版本，进程随后退出）；由服务管理器托管时不回滚，带回滚凭据的重启照常退出并记一条说明。细节见 [runtime](../architecture/runtime.md)。

## 使用

```ts
import { definePlugin, hostRestart, optional } from '@aalis/core';

export default definePlugin({
  name: 'my-admin',
  uses: { restart: optional(hostRestart) },
  apply({ restart }) {
    // 某个管理动作里
    if (restart.present) restart.use.restart();
  },
});
```

写成 `optional(hostRestart)` 并先看 `present`：宿主不提供时，访问 `restart.use` 的成员会抛「服务不可用」。

## 第一方使用方

| 插件 | 用途 | 宿主不提供时 |
|---|---|---|
| `plugin-commands` | `/restart` 指令：先把「正在重启应用…」发出去，再请宿主重启 | 指令回报失败 |
| `plugin-webui-server` | `POST /api/restart`（设置页的重启按钮） | 回 500，界面不去等待重连 |
| `plugin-package-manager` | 市场更新成功之后重启接管，带回滚凭据；原地换代码时新代码导入失败、就地装回旧版之后，为换回已换上新代码的包重启，不带回滚凭据 | 包照常装好，回执写明不会自动重启；装回旧版之后回执写明手动重启后换回 |
