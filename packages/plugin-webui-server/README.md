# @aalis/plugin-webui-server

Web 管理界面后端：会话连接、管理面推送、插件、服务与市场
## 角色

运行时插件

## 安装

```bash
pnpm add @aalis/plugin-webui-server
```

## 宿主路径

以 `optional(hostPaths)` 声明 `host-paths`（`@aalis/api-host-paths`），从安装集扫描本机包与前端。宿主不提供时无法从安装集发现前端，市场列表、更新预览和系统组件列表返回 503。版本查询、依赖图与装包接口不要求宿主提供该服务。Node 宿主 `@aalis/runtime` 总会提供它。

## 文档

详见 [docs/plugins/plugin-webui-server.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-webui-server.md)。

## 许可

见仓库根目录 LICENSE。
