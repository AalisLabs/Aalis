# plugin-storage-local — 存储服务本地实现

**包名**: `@aalis/plugin-storage-local`  
**源码**: `packages/plugin-storage-local/src/index.ts`

## 概述

`@aalis/api-storage` 契约的本地文件系统实现，提供 `storage` 服务：只登记一个提供者，各根在它内部按 URI 的根名路由，全部根就绪之后才登记，依赖方激活时每个根都在；根名不认识时抛「未知存储根：x（已注册根：…）」。它给数据目录下的几个目录起稳定的名字（见「根表」），让上层用 URI 表示文件而不写宿主机绝对路径；在每条 API 内对 `..` 穿越做规范化与校验；写入、删除、建目录和下载都会记一行 info 日志，作为统一审计点；不管经哪个根，都不能读写宿主的密钥文件、不能改写主配置（见「宿主控制文件」）；`writeFile` 先判目标类型，目标是目录就直接报「不能覆盖目录」（本机文件视图的写入也一样，判在交检查点快照之前：否则检查点会留下一条「新建文件」记录，回滚时把整棵目录删掉）；写入先写临时文件再 rename，覆写沿用原文件的权限位，凭据（`secret`）一律 0600，权限位在建临时文件时就给上；`list` / `stat` / `readFile` 只记 debug，同一操作对同一 URI 在 1 秒内只记一次。它不是沙箱：无法阻止 shell 等工具启动的子进程在拿到 cwd 之后访问 OS 用户可访问的任何文件，这种隔离只能靠 OS 用户权限、容器或 OS 级沙箱。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-storage-local',
  subsystem: 'storage',
  uses: {
    provide,
    services,
    logger,
    lifecycle,
    paths: hostPaths,
    doctor: optional(doctor),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

没有配置项。插件以 required 声明 `host-paths`，宿主不提供时停在 pending。

## 根表

根是 api-storage 的固定集合 `STORAGE_ROOTS`，位置由本插件定，都在 `host-paths` 给的数据目录下；`logs` 是宿主自己用的目录，位置取自 `host-paths`：

| 根 | 路径 | 权限 | 用途 |
|---|---|---|---|
| `data` | `<数据目录>/state` | 可读、可写、可删 | 插件状态：数据库、向量库、会话、checkpoint、WebUI 凭据等 |
| `pluginData` | `<数据目录>/state/plugins` | 可读、可写、可删 | 各插件的私有数据目录 |
| `tmp` | `<数据目录>/tmp` | 可读、可写、可删 | 临时文件 |
| `cache` | `<数据目录>/cache` | 可读、可写、可删 | 缓存 |
| `places` | `<数据目录>/places` | 可读、可写、可删 | 聊天窗口的文件夹，各窗口在它下面各占一个目录（见 [plugin-reach](./plugin-reach.md)）；是给她干活的地方，改动照工作区由 checkpoint 记录 |
| `logs` | `<数据目录>/logs` | 只读 | runtime 的文件日志 `latest.log` 所在（WebUI 的日志页经宿主的 `host-logs` 读日志，不经这个根） |
| `self` | `<数据目录>/self` | 可读、可写、可删 | 存下来就会自己生效、owner 与她都会读改的内容。各插件经 api-storage 的 `content` 在 `self:/<目录名>/` 里分开，如 [plugin-persona](./plugin-persona.md) 的 `self:/persona/`、[plugin-custom-skills](./plugin-custom-skills.md) 的 `self:/custom-skills/` |
| `workspace` | `<数据目录>/workspace` | 可读、可写、可删 | 默认工作区：触及（[plugin-reach](./plugin-reach.md)）的默认工作区，文件工具按它的本机路径读写 |
| `attachments` | `<数据目录>/attachments` | 可读、可写、可删 | 会话收发与产生的附件，各会话在它下面各占一个目录（见 [plugin-session-manager 的「会话附件」](./plugin-session-manager.md#会话附件)）；不放令牌与审计，界面给它签发下载句柄 |

- 激活时建好各根的目录并取真实路径，有一个建不出来就激活失败，不登记 storage。
- `logs` 上的写入、删除、建目录与按写解析本机路径都抛「存储根 logs 只读」。
- `pluginData` 在 `data` 的目录之下，`data:/plugins/…` 与 `pluginData:/…` 指向同一批文件。
- `self` 是一个根，不按插件分开：`self:/persona/../custom-skills/x` 仍在 `self` 根里，一个插件的路径拼接失误能碰到另一个插件的内容，这层隔离是有意放弃的。
- doctor 在场时登记 `storage.roots` 检查：除 `logs` 以外的各根各写一个探针文件再删掉，每个根报一项。

## 本机文件视图

`local(credential)` 按一张触及凭据开本机文件视图（契约见 [api-storage](../api/api-storage.md#本机文件视图)），文件工具按真实路径读写本机用它。路径先取真实路径（读取跟随链接；写、移动、删除与建目录取上级的真实路径接上最后一段），再交凭据的 `allows` 判，读写的就是判过的那个路径：macOS 上判过之后的系统调用都经 `/.nofollow` 前缀，路径上任何一级在判过之后被换成符号链接时报错，不读写链接指到的地方；别的系统上没有沙箱，命令逐条批准、在本机跑，照路径读写。移动的两端与删除按整个换掉判。移动先以独占方式占住目标（源是目录建空目录，否则建空文件），再交检查点快照、再改名换掉占位：快照读源文件期间别人在目标位置建不出东西，占不住时报目标已存在、还没有记下这次移动，快照或改名失败时删掉占位（Windows 上改名换不掉已有的目录，改名之前先删目录占位）；大小写不敏感的卷上只改大小写的移动照常改名，同一个文件的别的名字（硬链接）仍按目标已存在拒。排他写（`exclusive`）先查目标在不在、在就报目标已存在，交过检查点快照之后同移动以独占方式占住目标（建空文件），再写临时文件、改名换掉占位：查过之后才出现的占不住，报目标已存在、不盖掉，写不成时删掉占位。列目录逐项按读判，读不得的不列。读文件只读普通文件：目录报「不能读取目录」，命名管道、设备等报「不是普通文件（命名管道、设备等），不读」，都不打开。写入、移动、删除与新建目录之前经 `services.use.get(checkpoint)` 交检查点快照，路径是真实路径，删除、移动的是符号链接本身时 `symlink` 为 `true`（检查点据此不备份链接指到的内容）；交给检查点的只读者读法同视图，取到的真实路径就是这次要改的路径（写入的目标、移动的两端、删掉的路径、要新建的目录）的不按凭据的读许可，批了写、没批读的路径原内容也备份得上，经链接指到别处的与别的路径照凭据判；存储地址的各方法不交。读写受保护的路径只按凭据判，不另查下面的「宿主控制文件」：全机档照读照写，别的档里要批的批了就做得到。每次写入、移动、删除、建目录记一行 info 日志（`storage.local.*`，带真实路径）。

删除与移动不跟随最后一段的链接，删、移的是链接本身：存储地址的 `delete` 与本机文件视图一样，上级取真实路径、核在根内，接上最后一段，macOS 上之后对它的系统调用经 `/.nofollow` 前缀，判过之后路径上哪一级被换成链接都报错、不跟过去；指到目录的链接不按子树查宿主控制文件（见下）。删除（存储地址的 `delete` 与本机文件视图的 `delete` 同一份实现）连同目录下的一起删。沙箱里的命令按相对路径建得出合起来超过路径长度上限的目录树，按整条路径递归删会报 `ENAMETOOLONG`、删不掉：先把路径长得再接一段名字就会超过 macOS 上限（1024 字节）的目录逐个改名挪到要删的目录下面（挪的目标在要删的这棵树里），挪之前不进去，挪完再递归删。

## 宿主控制文件

数据目录的 `secrets.yaml` 与 `aalis.config.yaml`（`host-paths` 的 `secrets` 与 `config`）由宿主（runtime）负责读写。插件在存储地址的各方法的执行点再做一道检查，不管目标经哪个根进来（本机文件视图不经它，按触及凭据判，见上）：

- `secrets.yaml` 读写都拒绝；`aalis.config.yaml` 拒绝写入，允许读取。写入、删除、移动与建目录都按写处理。
- 按 (dev, ino) 比对目标与控制文件，硬链接与符号链接都挡得住；目标还不存在时按真实路径比对。
- 删除、移动一个目录，或经 `resolveLocalPath` 以写的方式交出一个目录的本地路径时，子树里含受保护的文件也拒绝，按目录身份 (dev, ino) 判断（macOS 的 firmlink、bind mount 给同一目录的别名也认得出）。指到目录的链接不查子树：删、移的是链接本身。以读的方式交出目录（例如命令的工作目录）不查子树：拿到目录的工具本来就能按绝对路径读任何文件，挡它们靠沙箱。
- 控制文件不存在时，往它的位置写、在它下面建目录都拒绝；路径按 api-reach 的 `foldPath` 折叠后比（macOS 与 Windows 的卷默认不分大小写，`ſecrets.yaml` 这类写法落到的就是控制文件）。
- `list` 与 `stat` 不受影响。

各根的目录都不含这两个文件；根里的符号链接或硬链接指向它们时，这道检查照样拦住。它只约束经存储地址的访问，子进程拿到本地路径之后的访问不在此列（见概述）。

## 相关

- 存储服务契约：[api/api-storage.md](../api/api-storage.md)
- 存储服务说明：[services/storage.md](../services/storage.md)
- 存储 URI 文法：[concepts/storage-uri-grammar.md](../concepts/storage-uri-grammar.md)
