# 消息流网关

给别的插件打底的：每条聊天消息都先到它这里，看是不是指令、要不要回，再交给她；她说的话也经它发出去。没有设置，不用管它。

停用后，她在哪里都收不到也回不了消息，WebUI 和 QQ 都一样，「OneBot 适配器」「内置指令」「触发策略」「聊天审批」和「定时任务」会跟着停；管理界面还开着，可以在那里重新启用。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-gateway`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-gateway.md)
