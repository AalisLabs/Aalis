# @aalis/plugin-reach

触及：按一次工具调用签发触及凭据（契约见 `@aalis/api-reach`）。主体取权限服务的 `principalOf`，主目录是会话的场所的文件夹（按会话管理给的场所现算），附加目录取会话所在场所的记录、worktree 取根会话上的记录，档位、越界策略与命令联网的设置固定，三张受保护清单在激活时按数据目录布局与真实路径算好，交给 `resolveReach` 定上限：主体是 owner 的调用有本地效果，不看会话的受众（主体的判法见权限服务的 `principalOf`：续做与子任务的类别随发起它的那一轮，授权身份按这次调用的）；不挂在会话树上的子会话没有本地效果。另管本会话临时区（建、随会话删、定期清扫）与子进程环境（owner 的 login shell 环境，沙箱内同样完整，只去掉本实例的变量与 ssh-agent 的 socket）。

## 角色

运行时插件，提供 `reach` 服务（`forCall`、`homeOf`、`checkDir`、`addDir`、`removeDir`），登记 `/dir` 一组（`/dir status`、`/dir add`、`/dir rm`）。

## 安装

```bash
pnpm add @aalis/plugin-reach
```

## 使用

参考 [docs/plugins/plugin-reach.md](../../docs/plugins/plugin-reach.md) 与 [docs/api/api-reach.md](../../docs/api/api-reach.md)。

## 许可

MIT，见本目录 LICENSE。
