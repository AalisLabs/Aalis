# @aalis/plugin-tool-session

会话历史读取工具。提供三个工具与 `session-history` 服务：`session_get_history` 按 Aalis sessionId 读取指定会话的消息，`session_read_message` 按字数取一条长消息里的一段，`session_search_messages` 按字、按人、按时间找原话。能读哪些会话按会话管理的跨会话规则。

详见 [docs/plugins/plugin-tool-session.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-tool-session.md)。

## 安装

```bash
pnpm add @aalis/plugin-tool-session
```
