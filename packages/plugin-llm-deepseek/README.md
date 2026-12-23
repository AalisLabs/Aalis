# DeepSeek

让 Aalis 用 DeepSeek 的模型聊天、调用工具和深度思考。

## 要先准备什么

一把 DeepSeek 的 API key，填进插件配置的「API Key」。填好后它会自己列出能用的模型。

## 常改的设置

- 「API 地址」：用中转站时改成它的地址。
- 「默认档位」：平时思考得多深，越深越慢，花的 token 也越多。单个会话可以在会话设置的「深度思考」里另选。
- 「单模型能力覆盖」：能看图的模型要在这里写一行，写出它的全部能力，比如 `deepseek-flash: chat,tool_calling,streaming,thinking,vision`；不写 `vision` 就不会把图片发给它。

## 要注意

聊天内容、工具结果和图片会发给 DeepSeek，或你填的那个中转站，由它计费。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-llm-deepseek`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-llm-deepseek.md)
