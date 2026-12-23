# plugin-package-manager — 包管理器

**包名**：`@aalis/plugin-package-manager`  
**源码**：`packages/plugin-package-manager/src/index.ts`  
**契约**：[api-package-manager](../api/api-package-manager.md)

## 概述

插件包管理：从 npm 安装、卸载、更新到宿主安装集的 `dependencies`。提供 `package-manager` 服务，WebUI 的市场经它装、卸、更新（见 [plugin-webui-server](./plugin-webui-server.md)）。各方法的返回值与回执的写法见 [api-package-manager](../api/api-package-manager.md)，扩展总览见 [extensions](../extensions/index.md)。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-package-manager',
  displayName: '包管理器',
  subsystem: 'system',
  uses: {
    proc: processService,
    network,                            // npm 子进程的代理变量按本实例的出口给
    paths: hostPaths,                   // 安装集在哪（app）
    lifecycle,
    logger,
    provide,
    services,
    plugins: pluginsService,
    restart: optional(hostRestart),     // 更新之后请宿主重启接管；缺席时包照常装好，回执写明不会自动重启
    hostConfig: optional(hostConfig),   // 卸载后整理配置
    source: optional(pluginSource),     // 装完让宿主发现新插件
  },
  async apply(caps) { /* 见源码 */ },
});
```

无配置项。宿主不提供 `host-paths` 时本插件停在 pending。要装到别的目录，给 `start` 传 `appDir`。

## 能装卸什么

装卸只接受插件（`aalis-plugin`）与客户端（`aalis-interface`）包。每份安装目录只给一个 Aalis 用：两个实例共用一份时，另一个更新了插件，这边重新扫描之后认不出正在运行的是旧版，回执可能写「已加载」，要自己重启才换上新版。

## 安装目录的锁

共用宿主安装目录（`host-paths` 的 `app`）的实例通过目录锁互斥装卸与更新，锁是安装目录下的 `.aalis-package-manager.lock`。锁记录进程号、启动时间、本次开机的标识（Linux 的 boot_id、macOS 的 kern.bootsessionuuid，别的平台不记）与 pid 命名空间（只在 Linux 上记，一个容器一个）。锁里与本次的 pid 命名空间都读得到且不同时，锁是另一个容器写下的，进程号对不上，按还在用处理；但两边的开机标识不同时算重启过，照样回收。其余的，持锁进程已经不在就回收，判法是：两边的开机标识都读得到且不同（重启过）；锁里的进程号已没有进程；Windows 上那个进程号有进程在用时，再问它什么时候起的，晚于锁里记的启动时间就不是持锁的那个；进程号是本进程而启动时间不同的，是本进程复用了已退出进程的编号；锁里读不出进程号的，是断电时内容没落盘。开机标识各不相同的容器（如 LXC）或两台主机共用一个安装目录时，这把锁管不住：对方的锁会当成重启之前留下的收走。另一个实例持锁时立即提示稍后再试，并写明锁文件的路径，供人确认没有别的实例之后手动删掉；宿主受理重启后，本插件把锁留到持锁进程退出时才删。装卸途中进程被强杀的，锁会留下来：在容器里，重启后的容器是另一个 pid 命名空间，要手动删掉它（官方镜像的入口脚本会删）。

## 安装

- 安装与更新时显式传入 `--save`。
- 安装前检查包的类型关键词。指定完整版本号时，实装版本必须与请求一致；使用发布标签时，接受标签指向的版本。
- 安装后复核实装包的类型、根 `package.json` 的 `dependencies` 和目标包清单，再调用宿主的 `plugin-source.rescan()` 让加载器发现新插件。宿主不提供插件来源时视同本次没有新插件。
- 同名实例关闭期间拒绝安装，提示稍后再装。
- 激活时按已加载的插件定义记录版本，安装时新加载上的记这次装上的版本，原地重载成功时为换入的定义记录版本。给已在运行的插件安装只能重装运行中的那一版（安装写明这个版本号）：写了别的版本、不写版本、写范围或标签，以及认不出运行中是哪一版的，在动盘之前拒绝，回执写明换版本要在市场里更新它。热扫描不重载已加载的插件，装上别的版本只换了盘上的，又没有更新那样的预检与回滚凭据。

## 卸载

- 按开始卸载时已启用的插件判断依赖关系。卸载会让其中的插件失去必需服务的唯一提供者时，拒绝卸载。
- 确认根依赖已移除目标包之后，逐个发起实例卸载，不等它们关完。
- 经 `host-config` 清掉各实例的停用标记。配置块与密钥默认留着（重装后照原配置启动），调用方传 `removeConfig: true` 时一并删掉配置块与只有它们用的密钥。配置文件没写成时包照样卸掉，回执写明原因；宿主未提供配置文档时，回执说明未处理配置与密钥。
- 插件写入存储根的数据不随卸载删除。

## 更新

更新涉及包管理或管理界面直接或间接依赖的必需服务时，宿主重启接管。本插件也比较更新前后的依赖树：更新目标保留的依赖在两次都能解析且版本变化时需要重启，包括包内的嵌套依赖；目标新增或去掉依赖本身不要求重启。对于更新前后都在的其他包，包的版本、依赖的解析版本或依赖的可用性发生变化都需要重启。都不涉及时原地换上新代码，不重启（见 [api-package-manager 的 `update`](../api/api-package-manager.md#服务接口)）。

要重启的更新把装回旧版的办法交给宿主：新版没启动起来就退出时，宿主还原清单与锁文件、装回旧版再启动。以 `--service` 运行时没有这一步，起不来的要自己在安装目录里装回旧版（见 [Node 宿主的「实例锁」](../architecture/runtime.md#实例锁)里服务形态的重启）。

## 快照与还原

为根目录的 `package.json`、`package-lock.json` 和 `npm-shrinkwrap.json` 保存快照，更新预检也会复制清单和现有的锁文件。npm 写入失败或装卸、更新后的核对不通过时，还原这些文件的原始字节和访问权限位，移除本次操作新建的锁文件。遇到符号链接时，向拍快照时链接指向的文件写回内容和权限，保留链接本身。回执列出未能还原的文件。

本插件停用、重启或停机时打断所有在途的 npm 子进程（含查询安装源），等它们退出后把已改动的 `package.json` 与锁文件还原到操作前。回执写明操作没有生效以及怎样对齐 node_modules。还原完成后，新实例才能启动。

## 部署

`npm create aalis` 选了 WebUI 时自动带上本插件。缺席时市场仍可浏览，安装、卸载与更新返回 503。
