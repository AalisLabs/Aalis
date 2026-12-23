# Flat 向量库

给「向量记忆」存数据用的，单独装没有用处。它把数据存成本机的一个文件，不用另装东西，也不用设置，适合自己用、聊得不太多的情况。

## 要注意

- 数据在数据目录的 `state/vectorstore/vectors.json` 里，停用或重启后还在。
- 它把全部数据都放在内存里，每次保存都整份重写。记得多了会变慢、占内存，那时换成「LanceDB 向量库」。
- 向量库只用一个：两个都启用时，用的是「LanceDB 向量库」。两家的数据不通用，换了以后从空的开始积累。
- 文件坏了时，首页的「需要处理」里会提示。照提示修好之前，新记下的内容重启后就没了。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-vectorstore-flat`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-vectorstore-flat.md)
