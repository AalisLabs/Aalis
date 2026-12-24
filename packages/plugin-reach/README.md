# @aalis/plugin-reach

触及：按一次工具调用签发触及凭据（契约见 `@aalis/api-reach`）。只看会话的档位，不看这一轮是谁（谁能做由权限守卫按门槛判）：主目录是会话的场所的文件夹（按会话管理给的场所现算），附加目录取会话所在场所的记录，档位、要人批时与联网取会话此刻的设置，两张受保护清单（读写都要批的路径、只有写要批的路径）在激活时按数据目录布局、插件配置里勾的类别与列进来的路径、真实路径算好，交给 `resolveReach`；关闭档与找不到根会话的子会话没有本地效果。另管本会话临时区（建、随会话删、定期清扫）与子进程环境（owner 自己的一轮是 owner 的 login shell 环境，别人的一轮与读限在围栏内的档位在沙箱里只留找命令与用户名的几项；沙箱内另去掉本实例的变量、ssh-agent 的 socket 与代理变量，联网时写上指向网络服务公网代理的代理变量）。

## 角色

运行时插件，提供 `reach` 服务（`forCall`、`reportEnv`、`boundaryOf`、`homeOf`、`checkDir`、`addDir`、`removeDir`、`shareReadRoot`），登记 `/dir` 一组（`/dir status`、`/dir add`、`/dir rm`）、`/mode` 与 `/init`；工作区的会话里把项目指令文件（默认 `AALIS.md`、`AGENTS.md`，逐层取，连同它们用 `@路径` 引用的文件）交给模型。

## 安装

```bash
pnpm add @aalis/plugin-reach
```

## 使用

参考 [docs/plugins/plugin-reach.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-reach.md) 与 [docs/api/api-reach.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-reach.md)。

## 许可

MIT，见本目录 LICENSE。
