# Anthropic

让 Aalis 用 Anthropic 的 Claude 模型聊天、看图、调用工具和深度思考。

## 要先准备什么

一把 Anthropic 的 API key，填进「API Key」。

## 常改的设置

- 「模型」：要用哪几个模型，每行写一个模型 id。它不会自己列出全部模型，写了的才能选。
- 「默认档位」：平时思考得多深，越深越慢，花的 token 也越多。单个会话可以在会话设置的「深度思考」里另选。
- 「API 地址」：用中转站时改成它的地址，不带 `/v1`。
- 「服务端回退」：默认开。模型因为安全策略不肯答时，由 Anthropic 换一个备用模型接着答。
- 「工具参数边生成边发」：默认开。用中转站时一说话就报 400，把它和「服务端回退」关掉再试。

## 要注意

聊天内容、工具结果和图片会发给 Anthropic，或你填的那个中转站，由它计费。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-llm-anthropic`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-llm-anthropic.md)
