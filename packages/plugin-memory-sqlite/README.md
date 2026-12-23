# SQLite 记忆

把聊天记录存在本机的一个数据库文件里，重启后还在；会话列表、摘要、待办、用户档案也存在里面。不用另装数据库，也不用填什么。

## 常改的设置

「数据库路径」：一般留空，文件就是数据目录里的 `state/aalis.db`。要改就写成 `data:/名字.db` 这样，不收本机路径；改了以后从空的开始。

## 要注意

- 会话离不开记忆：停用它、又没有别的记忆可用时，会话就开不了。
- 几种记忆只用一个：「文件记忆」「MongoDB 记忆」「内存记忆」和它各存各的，同时启用时默认用它。
- 从「文件记忆」「MongoDB 记忆」换过来时，原来的聊天不会自己跟过来。它一启用就开始记，不再是空的，`/memory copy` 就拷不进去了：要带上原来的，启用它之前先在配置文件里指定还用原来的那个，步骤见[换后端与数据](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/memory.md#换后端与数据)。
- 停用不会删掉数据，再启用就接着用。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-memory-sqlite`，点「安装」。建项目时默认选的就是它，没改选的已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-memory-sqlite.md)
