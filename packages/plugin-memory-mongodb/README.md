# MongoDB 记忆

把聊天记录存进 MongoDB，会话列表、摘要、待办这些也存在里面。已经有 MongoDB，或者想把数据放到别的机器上时用它；只在一台机器上自己用，「SQLite 记忆」更省事。

## 要先准备什么

一个正在运行的 MongoDB，要自己装。把连接地址填进「MongoDB URI」，默认连本机的 `mongodb://localhost:27017`。

## 常改的设置

- 「数据库名」：留空时自动起名，比如 `aalis`。几套 Aalis 连同一个 MongoDB 时，各填一个不同的名字。
- 「认领库的归属」：平时留空。Aalis 的数据目录搬了位置，启动时报这个库归别的目录时，照报错里写的填，启动一次后再清空。

## 要注意

- 数据都在你填的那个 MongoDB 里。连不上时它启动不了，没有别的记忆可用时，会话也开不了。
- 几种记忆只用一个：和「SQLite 记忆」同时启用时，用的是 SQLite 记忆。要用它，就停用别的。
- 换过来时，原来的聊天不会自己跟过来。要带上「SQLite 记忆」里的：两个都启用着，发 `/memory copy` 看两边的名字，再发 `/memory copy <原来的> <新的>`，拷完停用「SQLite 记忆」。拷的时候别聊天。
- 给 Aalis 设了 HTTP 代理时，连不上别的机器上的 MongoDB：在「网络出口」插件的「按实例指定出口」里，给它指定 `direct`。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-memory-mongodb`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-memory-mongodb.md)
