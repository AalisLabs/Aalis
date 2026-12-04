# @aalis/plugin-user-relation

用户关系图谱：抽取事件/实体/关系

## 安装

```bash
pnpm add @aalis/plugin-user-relation
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：`userRelation`（服务名 `user-relation`；描述符来自 `@aalis/api-user-relation`）
- uses：`memory`、`logger`、`lifecycle`、`config`、`events`、`hooks`、`contributions`、`provide`、`sessionFields`（`session-settings`）；可选 `llm`、`persona`、`platform`、`tools`、`commands`、`webui`（`webui-server`）、`embedding`、`sessionManager`（`session-manager`）、`authority`、`document`（`host-config`）、`i18n`

## 文档

详见 [docs/plugins/user-relation.md](../../docs/plugins/user-relation.md)。

## 许可

见仓库根目录 LICENSE。
