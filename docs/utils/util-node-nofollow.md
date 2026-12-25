# util-node-nofollow（不跟随判过之后换上的链接）

> 这是一个 **util 包**：零服务、不进 DI 容器。在 `package.json` 里依赖它，然后直接 `import` 使用。util 包的统一约定见 [清单元数据 → util 关键词](../concepts/manifest-metadata.md)。

## 概述

`@aalis/util-node-nofollow` 给按真实路径碰本机文件的插件用。这些插件先取真实路径、判许不许，再把路径交给系统调用。沙箱里的命令同时在跑，能在这中间把路径上的一级目录换成指到别处的链接：照原来的写法交，读写就落到没判过的地方。Node 没有从打开的目录起算的调用（`openat` 这一类），本包按系统给出等效的做法：

| 系统 | 做法 | 判过之后路径上有一级被换成链接 |
|---|---|---|
| macOS 15.2 起 | 路径前加内核认的 `/.nofollow` 前缀 | 报 `ELOOP` |
| Linux | 先打开目录、核打开的就是判过的那一个，再经 `/proc/self/fd/<句柄>` 进去 | 打开之前换的报 `ELOOP`，链接断掉的报 `ENOENT`、指到文件的报 `ENOTDIR`；打开之后换的不相干，动的仍是判过的那个目录 |
| Windows、15.1 及以前的 macOS、没有 `/proc` 的 Linux | 照路径交 | 跟得过去 |

源码 `packages/util-node-nofollow/src/index.ts`，无依赖。直接用 `node:fs` 的理由见 [node 用法政策](../architecture/node-usage-policy.md)。消费者：本机存储（plugin-storage-local）、触及（plugin-reach）、本机内容目录（util-node-content-dirs）、系统沙箱（plugin-sandbox-os）；会话服务（plugin-session-server）与记忆文件（plugin-memory-files）只用 `entriesOf`。

## 导出 API

| 导出 | 说明 |
|---|---|
| `inDir(dir, call)` | 在目录 `dir` 里做一件事。`call` 收这个目录交给系统调用的写法，下面的一项接上分隔符与名字。这个写法只在 `call` 交回的 Promise 没落定时有效 |
| `atEntry(path, call)` | 对 `path` 这一项本身做一件事。`call` 收这一项交给系统调用的写法，同样只在没落定时有效 |
| `entryName(path)` | `path` 在装着它的目录（`dirname`）里的名字，根目录是空串。Windows 上网络共享的根 `\\server\share` 的 `basename` 是 `share`，接到 `dirname` 后面就成了里面的一项，要用它 |
| `openToRead(path)` | 打开 `path` 要读，交回句柄。它自己换成了链接的报错；换进来的命名管道打开不挂住，是不是普通文件由调用方按句柄核 |
| `removeTree(path)` | 删掉 `path`，是目录的连同其下一起删，链接只删链接本身，查不到是什么的当成文件删。一个目录一个目录地进去删，途中哪一级换成了链接都不跟过去；命令按相对路径建出、合起来超过系统路径长度上限的树也删得掉：过长的一截先改成随机名、挪到 `path` 下面，删到一半失败的就剩在那里（`path` 自己就接近上限的，里面过长的照系统报 `ENAMETOOLONG`），名字不是 UTF-8 的（Linux）同样。一个目录不是因为里面有东西才删不掉的（上级不可写、是挂载点），里面的一项不动。它下面别人先删掉了的算删成；它自己途中不在原处了（连同上级被改名、整个被别人删掉）报 `ENOENT`。报 `EPERM` 的分不清是哪一种（sshfs 对有东西的目录也这样报），当成里面有东西：带不可改标志的、粘滞位目录里别人的，里面删得掉的先删掉了。没删完的，动过里面的才在抛的错上带 `partial: true`，没带的一项都没动 |
| `entriesOf(at, missed?)` | 目录里的各项与类型，`at` 是交给系统调用的写法（`inDir` 给的）。名字同 `nameOf`；类型是那一项本身的，链接算链接。文件系统不给类型时，与 Windows 上有哪一项报成链接时（同步盘的根文件夹也这样报），逐项补查：刚被别人删掉的跳过，别的错交给 `missed`，它交回当成哪一种，交回 `undefined` 的跳过，没给的照抛 |
| `unopenable(err)` | 查一项的属性报的错，是不是 Windows 系统自己也打不开它（unix socket 的文件这类）：这样的读、写、查属性都不行，只删得掉。没有权限的不是 |
| `nameOf(raw)` | 按字节读出来的名字（`readdir`、`opendir` 的 `encoding` 给 `buffer`）：是 UTF-8 的交字符串，不是的原样交字节 |
| `under(at, name)` | 目录 `at` 下名叫 `name` 的一项；两样里有写成字节的，接出来的也是字节 |

Linux 上认打开的是不是判过的那一个，看的是它的写法：换成经 `/proc/<进程号>/root` 指到另一个挂载命名空间里、写法一样的目录的链接时认不出，跟得过去。摆出这种目录要能挂载，系统沙箱（plugin-sandbox-os）不许里面的命令挂载。

路径都要传真实路径（`realpath` 取到的写法）。前两个交回 `call` 的结果，它抛的错照抛，报错的文字与 `path`、`dest` 里换回原来的路径。`inDir` 的 `dir` 可以写成字节：Linux 上的名字不一定是 UTF-8，解成字符串就找不到它。整条路径长过系统上限的目录进不去，照系统报 `ENAMETOOLONG`。

最后一段归 `call` 管：它本身可能是链接，要用不跟随它的调用（`lstat`、`readlink`、`mkdir`、`rename`、`unlink`、`rmdir`，带 `O_NOFOLLOW` 或独占的 `open`）。`mkdir` 不带 `recursive`：按住的目录被别人删掉时，Node 在 Linux 上一直重试、不返回；要建几级的逐级建。

## 用法

```ts
import { lstat, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { atEntry, inDir } from '@aalis/util-node-nofollow';

const info = await atEntry(real, at => lstat(at));
const names = await inDir(realDir, at => readdir(at));
// 两端各在一个目录里
await atEntry(from, a => atEntry(to, b => rename(a, b)));
// 同一个目录里动很多项，只进一次
await inDir(realDir, async at => {
  for (const name of names) await rename(join(at, name), join(at, `${name}.bak`));
});
```
