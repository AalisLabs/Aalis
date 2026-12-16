# @aalis/plugin-adapter-onebot

OneBot v11/v12 协议适配器（QQ 等平台接入，多连接 + 自动重连）

适配器在附件到达时按 `attachmentCache.maxBytes` 自动保存，默认每个文件最多 10 MiB。她主动取回消息附件或群文件时，适配器按 `attachmentCache.fetchMaxBytes` 限制大小，默认每个文件最多 100 MiB。适配器经网络服务下载，把文件存进调用所在会话。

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
