# @aalis/plugin-adapter-onebot

OneBot v11/v12 协议适配器（QQ 等平台接入，多连接 + 自动重连）

适配器在附件到达时按 `attachmentCache.maxBytes` 自动保存，默认每个文件最多 10 MiB。她主动取回消息附件或群文件时，适配器按 `attachmentCache.fetchMaxBytes` 限制大小，默认每个文件最多 100 MiB。适配器经网络服务下载，把文件存进调用所在会话。

收到 QQ 闪传（卡片或 `https://qfile.qq.com/q/` 开头的分享链接）时，适配器在正文里列出里面的文件与大小，不自动下载；她要用时按序号取回其中一个，存法与上限同消息附件。实现端要有 `get_flash_file_list` 与 `get_flash_file_url` 两个动作，没有的写明它还不支持闪传。

## 角色

运行时插件

## 安装

```bash
pnpm add @aalis/plugin-adapter-onebot
```

## 文档

详见 [docs/plugins/plugin-adapter-onebot.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-adapter-onebot.md)。

## 许可

见仓库根目录 LICENSE。
