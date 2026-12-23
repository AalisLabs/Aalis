# OpenAI 账号

用你的 ChatGPT 账号登录，让 Aalis 用上 OpenAI 的模型，花的是订阅里的额度。不用 API key。

## 要先准备什么

一个有订阅额度的 ChatGPT 账号。

## 怎么用

1. 打开这个插件详情里的「OpenAI 账号」页，点「登录」。
2. 页上出现「Continue with ChatGPT」链接，在运行 Aalis 的这台机器的浏览器里打开它，登录并授权。10 分钟内有效，别的机器上的浏览器登录不了。
3. 登录好以后，账号能用的模型会自己列出来，在会话设置的「模型」里选。

不用了就点「退出登录」。

## 要注意

- 订阅只能你本人用。Aalis 也在群里、或者有别人和它说话时，只在你自己的会话里选这里的模型，并在设置的「会话默认」里给别的会话选好别家的模型。
- 聊天内容、工具结果和图片会发给 OpenAI。额度用完后，要等它恢复才能再用。
- OpenAI 不对中国大陆、香港和澳门提供服务。在这些地方，要先在「网络出口」插件里加一个代理，再在「按实例指定出口」里把它指给这个插件；登录用的浏览器也要能打开 OpenAI 的网站。
- 登录凭据存在这台机器的数据目录里，重启后不用重新登录。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-llm-openai-account`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-llm-openai-account.md)
