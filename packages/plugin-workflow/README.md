# @aalis/plugin-workflow

工作流编排：多步骤任务的声明式编排

## 安装

```bash
pnpm add @aalis/plugin-workflow
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`workflow`
- uses：`cronEngine`、`storage`、`events`、`hooks`、`lifecycle`、`logger`、`config`、`provide`；可选 `tools`、`webui`（`webui-server`）、`authority`、`gateway`、`agent`

## 文档

详见 [docs/plugins/plugin-workflow.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-workflow.md)。

## 许可

见仓库根目录 LICENSE。
