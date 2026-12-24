# @aalis/plugin-image-generation

用图像模型画照片、插画，或照要求改会话里的图（换背景、换画风、加减东西），走 OpenAI 的图像接口

## 安装

```bash
pnpm add @aalis/plugin-image-generation
```

装好后填 `apiKey` 才启用。改图要本机装有 ffmpeg，从零画不用。

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：无（登记工具 `generate_image`）
- uses：`network`、`storage`、`attachments`（`session-attachments`，画好的图存成会话附件）、`sessionManager`（`session-manager`，判引用的图是哪个会话的）、`events`（发用量）、`logger`、`lifecycle`、`config`；可选 `tools`、`processService`（`process`，改图时起 ffmpeg）、`memory`（历史里记过的图也能引用）

## 文档

详见 [docs/plugins/plugin-image-generation.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-image-generation.md)。

## 许可

见仓库根目录 LICENSE。
