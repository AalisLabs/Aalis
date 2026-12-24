# @aalis/plugin-tool-onebot

OneBot 平台工具：群管/戳一戳等平台动作

消息附件到达时太大没存下，或网址已过期时，`onebot_download_attachment` 按 `message_id` 和附件序号 `index`（从 1 起，默认 1）取回图片、语音、视频或文件。QQ 闪传里的文件到达时不下载，也用它取，`index` 写正文里列出的序号。工具按 `onebot_get_msg` 的跨会话规则判定。`onebot_download_group_file` 取群文件列表里的文件。两者都把文件存进调用所在会话，交回附件地址 `ref`。

发消息没等到回执时，`onebot_get_recent_msgs` 看当前会话那个群或私聊在平台上最近的几条，核实到底发出去没有。

## 角色

运行时插件

## 安装

```bash
pnpm add @aalis/plugin-tool-onebot
```

## 文档

详见 [docs/plugins/plugin-tool-onebot.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-tool-onebot.md)。

## 许可

见仓库根目录 LICENSE。
