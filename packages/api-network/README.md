# @aalis/api-network

网络出口契约：`network` 服务描述符与服务接口 `Network`。不含服务实现，默认实现见 `@aalis/plugin-network`。

## 角色

- `network`：服务描述符。契约给了 bind：`Network` 的每个方法由 bind 填上调用方这个插件实例的 id，提供方按它选出口。
- `Network`：`fetchFixed` 连本实例配置里写的固定服务；`fetchUntrusted` 取模型、用户或外来消息给的网址，按出口策略判目标；`agentFor`、`routeFor`、`childEnv` 给自带网络栈的库、只认代理参数的驱动与子进程交出同一个出口的连法；`publicProxy` 交出只放行公网地址的本机代理，给浏览器与沙箱里的命令用；`serve` 开 HTTP 监听，每个请求先核对主机名与来源。
- `NetworkProvider`：提供方的形状，每个方法多收调用方的实例 id。
- `ServeOptions`、`ServeHandlers`：`serve` 的监听地址与端口、核对通过之后的处理函数。

自己开连接的插件以必需依赖声明它。

## 安装

```bash
pnpm add @aalis/api-network
```

## 使用

```ts
import { network } from '@aalis/api-network';

// uses: { network }
const res = await network.use.fetchFixed(`${baseUrl}/models`, { signal });
const page = await network.use.fetchUntrusted(urlFromModel, { signal });
```

详见 [docs/services/network.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/network.md)。
