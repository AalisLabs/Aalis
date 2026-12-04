# @aalis/plugin-sandbox-os

系统沙箱：按触及给的策略在 macOS 的 sandbox-exec 里跑命令

## 安装

```bash
pnpm add @aalis/plugin-sandbox-os
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`sandbox`（服务名 `sandbox`）
- uses：`processService`（`process`）、`logger`、`lifecycle`、`provide`

## 文档

详见 [docs/plugins/plugin-sandbox-os.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-sandbox-os.md)。

## 许可

见仓库根目录 LICENSE。
