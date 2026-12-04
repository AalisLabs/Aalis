# @aalis/plugin-media

媒体处理：音视频/图片的转码与收发支撑

## 安装

```bash
pnpm add @aalis/plugin-media
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`media`
- uses：`logger`、`config`、`lifecycle`、`events`、`hooks`、`provide`、`proc`（`process`）、`storage`、`sessionManager`（`session-manager`）；可选 `llm`、`asr`、`tools`、`memory`、`authority`、`doctor`、`contributions`

## 文档

详见 [docs/plugins/plugin-media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-media.md)。

## 许可

见仓库根目录 LICENSE。
