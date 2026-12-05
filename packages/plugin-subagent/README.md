# @aalis/plugin-subagent

子代理与工作流：派子代理在子会话里并行做事，结果交回派它的会话；会话之间经 `session_send` 传话；工作流按依赖图编排节点，节点经子代理与送达做事，WebUI 里有「工作流」页。注册 `subagent` 工具组（subagent_create / subagent_wait / subagent_set_setting / subagent_delete / session_list / session_send / session_notify_idle）与 `workflow` 工具组（workflow_define / workflow_run / workflow_list / workflow_get_runs / workflow_remove）。

详见 [docs/plugins/plugin-subagent.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-subagent.md)。

## 安装

```bash
pnpm add @aalis/plugin-subagent
```
