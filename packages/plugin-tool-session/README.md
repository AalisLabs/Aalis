# @aalis/plugin-tool-session

会话历史读取工具。提供 `session_get_history`、`session_read_message` 两个工具与 `session-history` 服务：前一个按 Aalis sessionId 读取指定会话最近若干条消息，后一个按字数取一条长消息里的一段。能读哪些会话按会话管理的跨会话规则。

详见 [docs/plugins/plugin-tool-session.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-tool-session.md)。

## 安装

```bash
pnpm add @aalis/plugin-tool-session
```
