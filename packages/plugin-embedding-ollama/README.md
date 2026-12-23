# Ollama Embedding

用 Ollama 把文字换算成向量，让「向量记忆」能按意思找回以前聊过的话。不用 API key。

它是给别的插件用的：主要是「向量记忆」，那边还要再装一个向量库；「人物关系图」也会用它找出相似的记录。

## 要先准备什么

- 运行着的 Ollama。
- 一个下载好的 embedding 模型。默认用 `nomic-embed-text`，先在终端里执行 `ollama pull nomic-embed-text`。

## 常改的设置

- 「Ollama 地址」：默认连本机；Ollama 在别的机器上时，改成它的地址。
- 「Embedding 模型」：下拉里列着 Ollama 里的全部模型，聊天模型也在内，要选专门做 embedding 的。

## 要注意

- 要记的聊天内容会发给你填的那个 Ollama。
- 模型没下载、或者 Ollama 没运行时，聊天照常，只是新内容记不进、旧内容也找不到。用 `/doctor` 能看出来。
- 换了「Embedding 模型」以后，以前记下的就找不出来了，换回原来的模型又能找到。不打算换回去的，发 `/clear all -t vector`：全部会话的向量记忆都清空，找不回来，之后由新消息重新积累；聊天记录不受影响。
- 和「OpenAI Embedding」装一个就够。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-embedding-ollama`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-embedding-ollama.md)
