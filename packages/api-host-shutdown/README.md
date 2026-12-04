# @aalis/api-host-shutdown

宿主关机契约：`host-shutdown` 服务描述符与服务接口 `HostShutdown`。不含服务实现。

## 角色

- `hostShutdown`：服务描述符。Node 宿主 `@aalis/runtime` 在根上独占提供；不能由插件关掉的宿主（如嵌入式宿主）不提供。
- `HostShutdown`：`shutdown()` 请求宿主停掉应用，然后结束运行。

插件以可选依赖声明它：服务缺席即这个宿主不能由插件关。

## 安装

```bash
pnpm add @aalis/api-host-shutdown
```

## 使用

```ts
import { hostShutdown } from '@aalis/api-host-shutdown';

// uses: { shutdown: optional(hostShutdown) }
if (shutdown.present) shutdown.use.shutdown();
```

详见 [docs/api/api-host-shutdown.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-host-shutdown.md)。
