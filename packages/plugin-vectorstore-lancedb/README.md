# LanceDB 向量库

给「向量记忆」存数据用的，单独装没有用处。聊得多、记得久的时候用它；聊得不多的，用不挑机器的「Flat 向量库」就够。装好就能用，一般不用改设置。

## 要注意

- Intel 芯片的 Mac 上装不了。能装的是苹果芯片的 Mac，以及 x64 和 arm64 的 Linux、Windows。
- 数据在数据目录的 `state/lancedb/` 里，停用或重启后还在。
- 向量库只用一个：两个都启用时，用的是它。两家的数据不通用，换了以后从空的开始积累。
- 换了 embedding 模型后，新模型的向量长度可能和原来的不一样，这时新内容记不进、旧内容也找不到，换回原来的模型就恢复。要用新模型，发 `/clear all -t vector`：全部会话的向量记忆都清空，找不回来，之后由新消息重新积累；聊天记录不受影响。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-vectorstore-lancedb`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-vectorstore-lancedb.md)
