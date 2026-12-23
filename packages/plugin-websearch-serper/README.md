# Serper 网络搜索

让 Aalis 上网搜索网页和图片，搜到的是 Google 的结果。问新闻、查资料、核实一个说法时用得上。

## 要先准备什么

在 serper.dev 注册，拿一个 API key，填进「Serper API Key」。没填时搜不了。

## 怎么用

直接问，它觉得需要时也会自己去搜。QQ 群和私聊里，先在会话设置的「工具分组」里选上「网页搜索」。要把搜到的图片发出来，另装「图片发送」插件。

## 常改的设置

- 「每分钟最大次数」「每天最大次数」：防止搜得太多，默认 10 和 100，所有会话合在一起算，重启后重新数。
- 「启用搜索结果压缩」：先让模型把结果缩成摘要，对话里省 token，但每搜一次多调用一次模型。

## 要注意

- 搜索词会发给 Serper，由它计费。
- 选上「网页搜索」的群里，谁都能让它搜。
- 它只拿到标题、网址和摘要，不打开网页。要读全文，配「浏览器工具」。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-websearch-serper`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-websearch-serper.md)
