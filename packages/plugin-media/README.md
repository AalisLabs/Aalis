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

## 文档

详见 [docs/plugins/plugin-media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-media.md)。

## 许可

见仓库根目录 LICENSE。
