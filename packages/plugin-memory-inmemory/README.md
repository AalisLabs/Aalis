# 内存记忆

聊天记录只留在内存里，重启 Aalis 就全没了。适合试用、测试，或者不想留下聊天记录的时候。要记得住，用「SQLite 记忆」。

## 要注意

- 重启或停用后，聊天记录、会话列表、摘要、待办、用户档案都会清空，找不回来。
- 不存盘的只有上面这些：收到的图片和文件、「向量记忆」记下的内容，照旧存在数据目录里。
- 几种记忆只用一个：和别的同时启用时，用的是别的那个。要用它，就停用「SQLite 记忆」这类。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-memory-inmemory`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-memory-inmemory.md)
