# 内置指令

在聊天里发 `/` 开头的指令来管 Aalis，WebUI、终端和 QQ 里都能用。停用后，别的插件的指令也一起用不了。

## 怎么用

- `/help`：列出你能用的指令；`/help clear` 看某一条怎么写。
- `/status`：看有几个插件在跑、几个出错。
- `/clear --type image`：只清这个会话里的图片。`image` 可以换成别的种类，`/help clear` 里列着全部。
- `/clear`：清空这个会话：聊天记录、摘要、计划、向量记忆、收发的图片和文件、回滚检查点都清掉。
- `/clear all`：全部会话都这样清空，别人的也在内，用户档案和人物关系图也一起清；同样能加 `--type` 只清一种。
- `/memory copy`：把记忆整份拷到另一个空的记忆插件，换记忆插件时用；不写参数会列出可选的。要换成「SQLite 记忆」的，先看它的说明。
- `/restart`、`/shutdown`：重启、关闭 Aalis。

带空格的内容用双引号括起来。

## 常改的设置

「指令前缀」：默认 `/`，可以换成别的符号。留空的话，直接打 `help` 就算指令。

## 要注意

- `/help` 和 `/status` 谁都能用，`/clear` 要 1 级，其余只有 owner。在设置的「权限」页，用「操作门槛」可以逐条改。
- 停用了「权限管理」，要等级或要确认的指令谁都用不了，你也一样。
- `/clear`、`/clear all` 和 `/memory copy` 会先问你一句，回 `y` 才做，问的时候不写会清掉哪些。清掉的找不回来。
- 清聊天记录会连子会话一起删：`/clear` 不加 `--type`，或者写了 `--type context`，这个会话派出去的子会话连同里面的记录和附件都删掉；换成 `/clear all`，删的是全部子会话。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-commands`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-commands.md)
