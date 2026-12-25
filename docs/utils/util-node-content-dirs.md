# util-node-content-dirs（本机内容目录）

> 这是一个 **util 包**：零服务、不进 DI 容器。在 `package.json` 里依赖它，然后直接 `import` 使用。util 包的统一约定见 [清单元数据 → util 关键词](../concepts/manifest-metadata.md)。

## 概述

`@aalis/util-node-content-dirs` 给读本机内容目录的插件用：插件包里带的、项目里 `.aalis/` 下的目录不在任何存储根里，存储的读与监听够不着它们（存储的监听只认存储地址）。本包直接碰本机文件：列真实子目录、按真实路径限在根内读、跟着目录的变动重读（递归监听，再按快照比对）、限在根内删与挪，以及按工作区列表取各项目里的目录。另给读人配置的目录的插件用：碰它之前看它在的盘回不回话。

它不经[触及](../plugins/plugin-reach.md)判定：调用方只拿它读自己交出或收到的目录，删与挪只给 owner 在管理页上亲手点的那一下（点下去本身就是批准）；模型写本机文件经存储的本机文件视图（api-storage 的 `localCall`）交判定。用 `node:fs` 的理由见 [node 用法政策](../architecture/node-usage-policy.md)。

源码 `packages/util-node-content-dirs/src/`（`files.ts` 是直接碰文件的几样，`follow.ts` 是跟随目录，`disk.ts` 看盘回不回话）。消费者：技能的注册表（plugin-skills）、用户技能（plugin-custom-skills）、用户工具（plugin-custom-tools）；只用看盘的：触及（plugin-reach）、存储（plugin-storage-local）、系统沙箱（plugin-sandbox-os）。

## 导出 API

| 导出 | 说明 |
|---|---|
| `diskAnswers(path)` | 从根起一级一级看过去，跟着链接走，途经的盘都回话了才兑现；有一级 5 秒没回话的抛错，消息写明是哪一级，盘回来之前后来的随即得到同一个错。断开的网络盘上一次系统调用不回来、一直占着线程池的一个线程，经它看的在整个进程里只占一个。回话之后盘才断开的拦不住 |
| `onceAtATime(what, work, freshMs?)` | 做 `what`（写进报错的话），同一件同一时刻至多做一次，后来的共用；5 秒没回来的抛错，真的回来之前不再另做 |
| `isNotFound(err)` | 错误码是 `ENOENT` |
| `listFolders(dir)` | 目录下的真实子目录（不收符号链接与点开头的），交回真实路径，按名字的码元序；目录不存在时为空，在的盘没回话的与别的读错抛出 |
| `listFiles(dir)` | 文件夹下的全部文件（递归），相对路径用 `/` 分段，按码元序；读不出的目录跳过。不跟随符号链接，列过之后 `dir` 自己与它的上级换成了链接的同样不跟（经 [util-node-nofollow](util-node-nofollow.md)，哪些系统上做不到见那里） |
| `checkRelPath(rel)` | 校验相对路径，交回 `/` 分段的写法：不能为空、不能是绝对路径（含盘符），不能有空段、`.` 与 `..` 段；不合格时抛错 |
| `checkExactRelPath(rel)` | 校验同 `checkRelPath`，但原样使用：不去首尾空白，不把反斜杠换成 `/`，含反斜杠或空字符时抛错；合格时原样交回 |
| `readWithin(root, rel, maxBytes?)` | 读根下一个文件的文本（UTF-8）：`root` 是 `listFolders` 交回的写法；`rel` 原样接在后面，取真实路径，落在根之外的（写着 `..` 的、经符号链接指出去的、根自己换成了链接的）抛错；按判过的真实路径不跟随链接（路径的每一级，经 util-node-nofollow；它做不到的系统里，macOS 与 Linux 上仍不跟随最后一段）、以不阻塞的方式打开，按打开的句柄核是普通文件、核大小，再从这个句柄读：判过之后换成链接的报错、不读链接指到的，不是普通文件的（含判过之后换进来的命名管道、设备）报不是普通文件，打开不挂住；给了 `maxBytes` 的超过时抛错；不存在时抛带 `ENOENT` 的错误 |
| `removeWithin(root, dir)` | 删掉根下的一个文件夹连同其下：`dir` 是 `listFolders` 交回的写法，要是真实目录（不是符号链接）、在根的真实路径之下且不是根本身，否则抛错。删到一半失败的，已经删掉的回不来，报错写明「没有删完，里面的可能已经删掉一部分」与原因。列过之后路径上哪一级换成了链接都不跟过去（经 util-node-nofollow） |
| `moveWithin(root, dir, toRoot)` | 把根下的一个文件夹连同其下挪到另一个根下、文件夹名不变：对 `dir` 的要求与不跟随链接同 `removeWithin`，`toRoot` 下已经有这个名字的抛错、不挪；两处不在同一个卷上时 `rename` 的 `EXDEV` 原样抛出 |
| `followDir(dir, { file, includeFiles, read, apply, onError })` | 跟着目录 `dir`：先挂监听再读，变动静下 300 毫秒读一遍，`read` 读成的交给 `apply`，`read` 抛错时保留上一版、交给 `onError('read', err)`；读串行，读着时再来只排一次尾随。监听只让变动早一点读到，不一定靠得住（目录还不存在、监听出错时交给 `onError('watch', err)`、Linux 上监听数用完、目录删掉或挪走之后又建的没有事件），由调用方在合适的时机调 `settle`。交回 `DirFollower`：`ready`（第一遍读完）、`reread()`（读一遍）、`settle()`（比对一次各真实子目录名与其下 `file` 的修改时间与大小，`includeFiles` 为真时连带 `file` 的子目录里全部文件的名字；变了就读，没变的等读着与排着的读完。没挂着监听的再试一次）、`close()`（关掉监听，之后读完的不再交出） |
| `projectDirs(workspaces, sub)` | 各项目工作区（带 `root` 的）里的 `<root>/.aalis/<sub>`，交回 `{ dir, place }`，`place` 是场所键 `workspace:<id>` |

## 用法

```ts
import { followDir, listFolders } from '@aalis/util-node-content-dirs';

let folders: string[] = [];
const follower = followDir(dir, {
  file: 'SKILL.md',
  read: () => listFolders(dir),
  apply: found => {
    folders = found;
  },
  onError: (kind, err) => logger.warn(`${kind === 'read' ? '读' : '监听'} ${dir} 出错：${String(err)}`),
});
await follower.ready;
// 每回合开始：await follower.settle()；不再用时：follower.close()
```
