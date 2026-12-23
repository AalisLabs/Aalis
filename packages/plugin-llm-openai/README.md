# OpenAI

让 Aalis 用 OpenAI 的模型聊天、调用工具和深度思考。中转站、自己搭的模型服务，只要提供和 OpenAI 一样的接口，也用它来接。

## 要先准备什么

一把 OpenAI 的 API key，填进「API Key」。填好后它会自己列出能用的模型。接自己搭的、不要 key 的服务时可以留空。

## 常改的设置

- 「API 地址」：接别的服务时改成它的地址，写到版本段为止，比如 `https://api.openai.com/v1`。
- 「自动发现模型」和「自定义模型」：服务不提供模型列表时，关掉前一个，在后一个里写上要用的模型。
- 「单模型能力覆盖」：每行写一个模型和它的全部能力，比如 `gpt-4o: chat,tool_calling,streaming,vision`。写了 `vision` 才会把图片发给它。不能思考的模型要是一说话就报 400，也在这里给它写一行，不带 `thinking`。
- 「默认档位」：平时思考得多深。单个会话可以在会话设置的「深度思考」里另选。
- 「最大 Token」：一次回复最多写多长，默认 4096，回复老是写到一半就停时调大。
- 「输出上限的字段」：用 OpenAI 官方的推理模型时，改成 `max_completion_tokens`，「温度」留空。

要同时接几家服务，就给这个插件加几个实例，每个实例填一家的地址和 key。

## 要注意

聊天内容、工具结果和图片会发给 OpenAI，或你填的那家服务，由它计费。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-llm-openai`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-llm-openai.md)
