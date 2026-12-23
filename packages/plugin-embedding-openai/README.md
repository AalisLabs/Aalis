# OpenAI Embedding

用 OpenAI 的接口把文字换算成向量，让「向量记忆」能按意思找回以前聊过的话。

它是给别的插件用的：主要是「向量记忆」，那边还要再装一个向量库；「人物关系图」也会用它找出相似的记录。

## 要先准备什么

一把 OpenAI 的 API key，填进「API Key」。

## 常改的设置

- 「API 地址」：用中转站或别家兼容的服务时，改成它的地址，写到版本段为止，比如 `https://api.openai.com/v1`。
- 「Embedding 模型」：默认是 `text-embedding-3-small`。下拉里列着这个地址上的全部模型，要选专门做 embedding 的。

## 要注意

- 要记的聊天内容会发给 OpenAI，或你填的那家服务，由它计费：每条记下的消息、每次找回忆都要调一次。
- 换了「Embedding 模型」以后，以前记下的就找不出来了，换回原来的模型又能找到。不打算换回去的，发 `/clear all -t vector`：全部会话的向量记忆都清空，找不回来，之后由新消息重新积累；聊天记录不受影响。
- 和「Ollama Embedding」装一个就够，那个在本机算，不用 key。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-embedding-openai`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-embedding-openai.md)
