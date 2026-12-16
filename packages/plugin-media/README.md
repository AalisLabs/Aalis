# @aalis/plugin-media

媒体处理：音视频/图片的转码与收发支撑

## 安装

```bash
pnpm add @aalis/plugin-media
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`media`
- uses：`logger`、`config`、`lifecycle`、`events`、`hooks`、`provide`、`proc`（`process`）、`storage`、`network`、`sessionManager`（`session-manager`）；可选 `llm`、`asr`、`tools`、`memory`、`reach`、`attachments`（`session-attachments`）、`doctor`、`contributions`、`sessionFields`（`session-settings`）、`document`（`host-config`）

## 工具

`analyze_image` 查看图片，`update_image_description` 把描述写回会话历史。`transcribe_audio` 按需转写音频文件或视频音轨，包括作为普通文件收到的录音。用 `audio` 指定会话附件引用或网址，用 `path` 指定本机文件。`language` 省略时使用插件的默认语种。

## 文档

详见 [docs/plugins/plugin-media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-media.md)。

## 许可

见仓库根目录 LICENSE。
