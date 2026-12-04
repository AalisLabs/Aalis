# @aalis/plugin-doctor

自检诊断：体检配置/服务/依赖并给出修复建议

## 安装

```bash
pnpm add @aalis/plugin-doctor
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`doctor`
- uses：`provide`、`logger`、`events`、`services`；可选 `plugins`、`commands`、`webui`（`webui-server`）、`hostConfig`（`host-config`）、`source`（`plugin-source`）

## 文档

详见 [docs/services/doctor.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/doctor.md)。

## 许可

见仓库根目录 LICENSE。
