# @aalis/plugin-subagent

子代理与会话间传话：派子代理在子会话里并行做事，结果交回派它的会话；会话之间经 `session_send` 传话。注册 `subagent` 工具组（subagent_create / subagent_wait / subagent_set_setting / subagent_delete / session_list / session_send / session_notify_idle）。

详见 [docs/plugins/plugin-subagent.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-subagent.md)。

## 安装

```bash
pnpm add @aalis/plugin-subagent
```
