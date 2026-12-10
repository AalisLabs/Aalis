# @aalis/api-session-history

会话历史服务契约：统一的读历史入口，每次把会话管理给的读的判定（`@aalis/api-session-manager` 的 `accessOf`）经工具调用上下文的 `approveFor` 交给权限守卫，调它的工具在 `touches` 里声明 `session:read`。本包由 `@aalis/api-tool-session` 改名而来，服务名 `session-history` 不变。

## 安装

```bash
pnpm add @aalis/api-session-history
```

## 提供

服务描述符：`sessionHistory`（服务名 `session-history`）。

```ts
import { sessionHistory } from '@aalis/api-session-history';
```

实现见 `@aalis/plugin-tool-session`。

## 文档

详见 [docs/services/tool-session.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/tool-session.md)。

## 许可

见仓库根目录 LICENSE。
