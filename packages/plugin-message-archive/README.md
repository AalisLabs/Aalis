# 消息归档

给别的插件打底的：收到的每条消息和她的每句回复，都由它写进聊天记录，群里她没接的话也写。她记得前面聊过什么，靠的就是这份记录。平时不用管它。

停用后，「默认 Agent」「Laya 触发判定」和「定时任务」会跟着停，她不再回话，「OneBot 适配器」收到的消息也不留记录。已有的记录在你用的记忆插件里（如「SQLite 记忆」），不会丢。

「归档调试日志」只影响日志里写得多细，嫌日志多可以关掉。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-message-archive`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-message-archive.md)
