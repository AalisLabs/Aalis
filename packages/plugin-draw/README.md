# @aalis/plugin-draw

让纯文本模型画图：SVG/HTML 标记渲染为图片与 GIF 动图（无头浏览器 + ffmpeg），也能在会话里的图上加字、拼图、裁剪、打码

## 安装

```bash
pnpm add @aalis/plugin-draw
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：无
- uses：`sessionManager`（`session-manager`，判引用的图是哪个会话的）、`logger`、`lifecycle`、`config`；可选 `tools`、`storage`、`processService`（`process`）、`attachments`（`session-attachments`，画好的图存成会话附件，没有时 `draw_image` 与 `draw_animation` 报错）、`memory`（历史里记过的图也能引用）

## 文档

详见 [docs/plugins/plugin-draw.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-draw.md)。

## 许可

见仓库根目录 LICENSE。
