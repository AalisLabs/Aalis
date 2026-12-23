# 会话服务

给 WebUI 和终端打底的：那里的会话列表、聊天内容，停止、回滚这些按钮，都靠它。要人批准的事也归它管：把审批发给谁、等多久、批了没有。没有设置，不用管它。

停用后，WebUI 和终端里看不到会话，也发不了消息；「聊天审批」会跟着停，凡是要批准的事，她都做不成。QQ 里不用批准的聊天不受影响。

每次审批要做什么、谁批的，都记在数据目录的 `state/audit/approvals.jsonl` 里，命令的原文也在内。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-session-server`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-session-server.md)
