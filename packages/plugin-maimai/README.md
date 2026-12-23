# 舞萌 DX 查分

在聊天里查舞萌 DX 的玩家信息、Best 50、最近游玩和曲目。成绩来自查分器 maimai.lxns.net，要查的人得在那里有成绩。

## 要先准备什么

在 https://maimai.lxns.net 申请一个开发者 token，填进「开发者 API Token」。

## 怎么用

- `/maimai bind <好友码>`：绑定自己的好友码，以后查自己不用再写。
- `/maimai info`、`/maimai b50`、`/maimai recent`：玩家信息、Best 50、最近游玩。后面写好友码或 `qq:QQ 号` 就是查那个人。
- `/maimai song <关键词>`：按曲名、艺术家或别名找曲目。

也可以不用指令，直接问。QQ 群和私聊里要这样问，先在会话设置的「工具分组」里选上「舞萌 DX 查分」。

## 常改的设置

- 「私聊缺省绑定」：QQ 私聊里没绑定过的人，按他的 QQ 号查。默认打开。

## 要注意

- 查询时会把好友码或 QQ 号发给查分器。
- 会话里谁都能查，也能查别人的。
- 绑定记在记忆插件里（如「SQLite 记忆」），一个记忆插件都没启用时绑定不了。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-maimai`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-maimai.md)
