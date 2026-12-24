# api-storage — 统一文件/对象存储契约

**包名**：`@aalis/api-storage`  
**源码**：`packages/api-storage/src/index.ts`  
**实现**：`@aalis/plugin-storage-local`（一个提供者，内部按根路由）

## 概述

`StorageService` 把数据目录里的几个目录映射成具名 storage URI（`name:/path`），上层用 URI 而非绝对路径访问文件。根名是固定集合 `STORAGE_ROOTS`（data、pluginData、tmp、cache、places、logs、self、workspace、attachments），每个提供者都要提供，各根放什么见 [storage 服务](../services/storage.md)。

定位：

1. **命名根** —— 统一抽象，禁止上层硬编码绝对路径
2. **路径解析** —— 规范化、`..` 穿越保护、symlink realpath 校验（防 bug，不防恶意）
3. **审计点** —— 写、建目录、移动、删与按流读过 logger；别的读不全记（参考实现按区间读与本机文件视图的读都不记），日志不能当读的完整记录

**注意**：本服务**不是**沙箱。`resolveLocalPath()` 一旦把绝对路径交给 shell 等子进程，进程能访问当前 OS 用户所有可达文件。真正的隔离依赖 OS 用户权限、容器或 OS 级沙箱。

## 关键类型

```ts
const STORAGE_ROOTS = [
  'data',
  'pluginData',
  'tmp',
  'cache',
  'places',
  'logs',
  'self',
  'workspace',
  'attachments',
] as const;
type StorageRoot = (typeof STORAGE_ROOTS)[number];

interface StorageEntry { name; path; uri; isDirectory; size; mtime; ext; }
interface StorageStat  { ...StorageEntry; birthtime; }
interface StorageListResult { path: string; entries: StorageEntry[]; }
interface StorageReadStreamResult { stream: Readable; stat: StorageStat; }
interface StorageWatchEvent { uri: string; path: string; } // 创建、修改与删除都报这一种
type StorageWatchListener = (event: StorageWatchEvent) => void;
type StorageUnwatch = () => void;
```

## 服务接口

```ts
interface StorageService {
  list(uri: string): Promise<StorageListResult>;
  stat(uri: string): Promise<StorageStat>;
  readFile(uri: string, encoding?: BufferEncoding): Promise<string | Buffer>;
  readFileRange?(uri: string, start: number, end: number): Promise<Buffer>;
  createReadStream(uri: string): Promise<StorageReadStreamResult>;
  writeFile(uri: string, data: string | Buffer, options?: StorageWriteOptions): Promise<void>;
  mkdir(uri: string): Promise<string>;
  delete(uri: string): Promise<void>;
  resolveLocalPath?(uri: string, access?: 'read' | 'write'): Promise<string>;
  watch?(uri: string, listener: StorageWatchListener): StorageUnwatch;
  local?(credential: ReachCredential, record?: MutationRecorder): LocalFiles; // 见下文「本机文件视图」
}
```

目标不存在时，`readFile` 等按路径定位的方法抛出带 `code: 'ENOENT'` 的错误，其它失败不用这个 code；消费方用 `isStorageNotFound(err)` 区分「不存在」与「读不出」。`writeFile` 的 `options.secret` 表示内容是凭据（登录口令一类），只给运行 Aalis 的系统用户读写：参考实现以 0600 建文件，覆写已有文件时一并收紧，内容从不以更宽的权限落盘；做不到的提供者应拒写，不得照常写成别人读得到的文件。`readFileRange` 按字节区间 `[start, end)` 读取，供大文件窗口化访问；提供者未实现时业务层的 `readFileRange` 抛错，调用方回退 `readFile`。`watch` 监听文件或目录（目录递归）的变化，返回取消函数；事件可能经过去抖，没有变化时也可能报，收到就照现状重读；远程或虚拟根可能不支持。它认的是地址，不是当时在那里的那一个：监听的目录、文件或它的上级被换掉（删了再放、改名换上）时报一次变化，之后照样报换上来的那一个的变化；参考实现做到哪几级见 [plugin-storage-local 的「监听」](../plugins/plugin-storage-local.md#监听)。参考实现的监听器随提供者关闭而结束，需要持续监听的消费者用 `caps.storage.follow` 在新提供者上重挂。

## 本机文件视图

```ts
interface LocalEntry { name; path; isDirectory; size; mtime; ext; } // path 是真实路径
interface LocalStat extends LocalEntry { birthtime; mode; } // mode：权限位（低 9 位）
interface LocalItem extends LocalStat { id; nlink; link?; } // id：在磁盘上的编号；nlink：文件有几个名字（硬链接）；link：是符号链接时，它里面写的目标

interface LocalFiles {
  list(path: string): Promise<LocalEntry[]>;
  stat(path: string): Promise<LocalStat>;
  lstat(path: string): Promise<LocalItem>;
  readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer>;
  createReadStream(path: string): Promise<Readable>;
  writeFile(
    path: string,
    data: string | Buffer | ((target: string) => Promise<string | Buffer>),
    options?: { exclusive?: true; mode?: number },
  ): Promise<string>;
  move(from: string, to: string, options?: { signal?: AbortSignal }): Promise<{ from: string; to: string }>;
  mkdir(path: string, options?: { mode?: number }): Promise<string>;
  delete(path: string): Promise<string>;
  rmdir(path: string): Promise<void>;
}
```

`local(credential)` 按一张触及凭据（[api-reach](./api-reach.md) 的 `ReachCredential`，工具经 `reach.use.forCall(callCtx)` 签发）开一份本机文件视图，碰本机的工具按真实路径读写本机用它（一般经下文的 `localCall`）；不带品牌符号的（不是触及插件签发的）抛错。

- 路径一律是绝对路径，相对路径抛错。读取跟随符号链接取真实路径；写、移动、删除与建目录取上级目录的真实路径接上最后一段，最后一段是链接时不跟随：移动、删除的是链接本身，写的目标是链接时抛错。
- 每次操作按凭据此刻的判定（`credential.permitted`）再核一次，不行的抛错。工具在调用之前已经经 `require` 交过判定，这里兜住判定之后路径换成链接、指到别处的情形；再判之后的读写不跟随路径上的符号链接（macOS 上，15.1 及以前的除外），判过之后有一级被换成链接时抛错，不碰链接指到的地方。移动的两端与删除按整个换掉判（`whole`）。凭据认这次调用批过的一次性目标。
- 列目录不列读不得的项（读写都要批的、经链接指到范围外的）；各项的 `path` 是目录的真实路径接上名字，先目录后文件，各按名字排。
- `lstat` 看路径本身，不经任何链接：最后一段是链接时不跟随，许不许读也按链接自己的路径判，指向的不在了的链接照样取得到；上级里有链接的（经它到的是别处）算不存在。交回的 `path` 是它在磁盘上的写法；`id` 是它在磁盘上的编号，与建立时间 `birthtime` 一样，改名、移动、原地改写都不变，另写一份再换上去的是新的编号（移到命令不经批准写不了的位置时也是，见下），删掉之后别的可能用上同一个；`nlink` 是有几个名字指着这个文件（硬链接），目录的这个数各文件系统算法不同，不表示这个。不存在时抛 `code` 为 `ENOENT` 的错。
- `readFile` 与 `createReadStream` 只读普通文件：目录、命名管道、设备等抛错，不打开（命名管道打开时要等写入方，设备读不到头）。
- 写入、建目录与删除交回那个真实路径，移动交回两端的真实路径；写入自动建上级目录、原子写，权限位用 `options.mode`（低 9 位），不给时覆写沿用原文件的、新建按默认；`exclusive` 为真时目标已存在就抛错、不覆盖；移动的目标已存在时抛错，大小写不敏感的卷上只改大小写的移动（目标就是源本身）照常改名。移到命令此刻不经批准写不了的位置（凭据的 `require` 不给 `approve` 时不放行的：受保护的路径，与可写的范围外）时，移过去的普通文件（是目录的连同其下）各另写一份换上，内容、权限位与修改时间照旧：命令先前给它们留的别的名字（硬链接）、开着的描述符，改不到换上的；有一个读不出、换不成的抛错，整个放回原处；文件多、大的要写一阵，这期间 `options.signal` 中止的也放回原处，抛中止的原因。`mkdir` 递归建，已在的（指到目录的链接也算）不动；`options.mode`（低 9 位）是新建的最后一级的权限位，不给时按默认。
- `delete` 把目录连同其下一起删；`rmdir` 只删空目录，不存在、不是目录、不空时分别抛 `code` 为 `ENOENT`、`ENOTDIR`、`ENOTEMPTY` 的错，什么都不动。
- 同一路径与上下级路径上的写入、移动、删除与建目录，不论从哪个视图来，一件做完再做下一件，别的路径上的并行（目录一次建一处）；同时发起的几件谁先做不定，要分先后的等前一件交回再发起（模型在同一步里叫的几次由工具服务排好先后，见 [api-tools](./api-tools.md#同一步里的先后)）。读原文、改、写回要当一件事做的，`writeFile` 的 `data` 给函数：轮到这次写、判过目标之后才调它取内容，参数是要写的真实路径，在里面按它读原文（按自己手上的写法读，其间路径上的链接换了指向时读到的是别的文件），读到之后到写完，别的改动排在后面；它抛的错原样抛出，什么都不写。它里面不能再经视图改这个路径与它的上下级路径（会等自己）。
- 写入、移动、删除与新建目录之前交给记录方（`MutationRecorder`）：`local(credential, record)` 给了 `record` 的交给它，没给的交给此刻在场的检查点（[api-checkpoint](./api-checkpoint.md)），检查点不在的不记。路径是真实路径：写入、移动顺带建的上级目录与 `mkdir` 要新建的每一级各交一次（op 为 `mkdir`，从上往下）；每次改动怎样了都报给它、等它完：`done` 做完了，`undone` 没做成、什么都没动，`partial` 没做成、可能已经动了一部分（目录删到一半）；移动时另写了一份换上的文件一并报（`RenewedFile`：原来的编号与换上之后的信息），没移成、放回了原处的也报。原内容与之后的样子由它经存储给的只读者（`MutationReader`）读：读法同这个视图的 `lstat` 与 `createReadStream`，真实路径就是这次要改的路径或在它下面的不按凭据的读许可（批了写、没批读的也备份得上），经链接指到别处的与别的路径照凭据判。存储地址的各方法不交。

`readLocalFileWithin(files, path, limit)` 经本机文件视图读一个文件，最多读进 `limit` 个字节：从同一个读流读，读到超过 `limit` 就停下、关掉读流，交回已读到的字节数（大于 `limit`）；没超过的交回整份内容（`Buffer`）。先按 `stat` 判过大小再读的调用方用它兜住判过之后文件变大的情形。

## 业务层

描述符 `storage` 有自定义绑定，业务层是 `BoundStorage`：调用转发给本插件选中的存储提供者，由提供者按 URI 的根名分给对应的根。

```ts
type StorageMethods = StorageService &
  Required<Pick<StorageService, 'resolveLocalPath' | 'readFileRange' | 'watch' | 'local'>>;

type PluginDirStorage = Omit<StorageMethods, 'local'> & {
  uri(path?: string): string;
};

interface BoundStorage extends StorageMethods {
  readonly own: PluginDirStorage;     // pluginData:/<目录名>/
  readonly content: PluginDirStorage; // self:/<目录名>/
}
```

- `resolveLocalPath` / `readFileRange` / `watch` / `local` 在业务层上恒定义：选中的那一家不支持时，调用本身抛「存储提供者不支持 X」，调用方不必先判方法是否存在。
- `own` 是本插件私有目录 `pluginData:/<目录名>/` 上的存储视图，放插件自己的运行数据，依赖名叫 `pluginData` 的根。目录名是包名去掉 `plugin-` 前缀：`@aalis` 与不带作用域的包只取包名（`@aalis/plugin-file-reader` → `file-reader`），别的作用域另带作用域、以 `+` 相连（`@acme/plugin-file-reader` → `acme+file-reader`；npm 包名里没有 `+`，两个作用域的同名插件不共用目录）。取不出单段目录名的插件名（空、`.` 或 `..`、含斜杠或反斜杠）在绑定时抛错，插件激活失败。同一插件的多个实例共用这个目录，需要区分时由插件自己分子目录。方法与 `StorageService` 相同（没有 `local`），路径参数相对这个目录：规范化之后越出目录的（`..` 越过目录）、宿主机绝对路径与存储地址都抛错，空路径即目录本身（`own.delete('')` 删掉整个私有目录）；返回值里的地址是完整的存储地址。`own.uri(path)` 给出相对路径对应的完整存储地址，不给参数即目录本身。
- `content` 是本插件内容目录 `self:/<目录名>/` 上的存储视图，依赖名叫 `self` 的根，就像 `own` 依赖 `pluginData`。目录名、路径规则与方法都与 `own` 相同（`@aalis/plugin-persona` → `self:/persona/`）。它放存下来就会自己生效、owner 与她都会读改的内容：人设、技能、用户工具、子代理类型与工作流定义；插件自己的运行数据放 `own`。

```ts
import { storage } from '@aalis/api-storage';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-storage',
  uses: { storage },
  apply({ storage }) {
    void storage.use.readFile('data:/example.json', 'utf8');
    void storage.use.own.writeFile('state.json', '{}'); // pluginData:/acme+example-storage/state.json
    void storage.use.content.list(''); // self:/acme+example-storage
  },
});
```

业务句柄是活的，可以长期持有：每次调用都转发给此刻选中的那一家。不要把 `services.use.get(storage)` 拿到的原始实例存进字段当「当前后端」。

## 碰本机的一次调用

```ts
type LocalRequest = ReachRequest & { readonly dir?: true }; // 写的一项里，dir 为要建的是目录

interface LocalCall {
  readonly credential: ReachCredential;                        // 模型给的路径经它的 at 取绝对路径
  open(requests: readonly LocalRequest[]): Promise<LocalFiles>; // 一起交判定，过了开视图
}

function localCall(
  deps: { reach: Pick<ReachService, 'forCall'>; storage: Pick<BoundStorage, 'local'> },
  call: Parameters<ReachService['forCall']>[0] & { approveFor: ... }, // 工具的调用上下文
): Promise<LocalCall>;

function refuseLinks(
  credential: Pick<ReachCredential, 'permitted'>,
  files: Pick<LocalFiles, 'lstat' | 'stat'>,
  requests: readonly LocalRequest[],
): Promise<ReachRequest[]>; // 交回要交判定的各项
```

碰本机的第一方工具按一次调用用它：触及按这次调用签发凭据，模型给的路径经凭据的 `at` 取绝对路径（见 [api-reach](./api-reach.md)）；`open` 把这次要碰的全部目标一起交凭据的 `require`（调用上下文的 `approveFor` 出卡），过了交回本机文件视图，不许时抛错，消息是回给模型的话。不在工具调用里的（如回复里的媒体标记）没有可挂审批的调用，给一个自己判、不出卡的 `approveFor`。

交判定之前，`open` 先经 `refuseLinks` 看要写的文件、要建的目录（带 `dir`，用 `mkdir` 建的）那里现在是不是链接，是的抛「不允许写入符号链接」：视图不写链接，批了也做不成；判定跟随链接，审批卡上与拒的话里会写出它指到哪。要建目录、链接指到目录的照常：算已经在了；指到的地方读不得的，看不出是不是目录，照跟随链接的判，卡上写它指到的地方，是目录的批了就成。按整个换掉判的（`whole`）动的是链接本身，不看。这个路径自己读不得的，不说那里是不是链接：要写的文件改按这个路径本身判（`whole`），同一次里读它的那一项也是，卡上不写它指到哪，批了视图不写链接；要建的目录照跟随链接的判，卡上写它指到的地方，那里是目录的批了就算已经在了，别的批了也建不成。写文件与命令一起交判定的（经 `prepareCommand`）不经 `open`，自己先调 `refuseLinks`，把交回的各项交出去。

## URI 规范

- `workspace:/path/to/file` —— 项目工作区（用户文件）
- `data:/scheduler-jobs.json` —— Aalis 数据
- `tmp:/...` —— 临时区
- `pluginData:/my-plugin/state.json` —— 插件私有

根名不在 `STORAGE_ROOTS` 里的地址，提供者抛「未知存储根」。

把配置里的路径或裸名归一成存储地址的 `toStorageUri()` 实现在本包 `packages/api-storage/src/index.ts`（契约级文法，勿各自重抄），记忆与向量库的后端读配置里的数据位置时用它。

## 权限

`logs` 只读：写、删、建目录与 `resolveLocalPath(uri, 'write')` 都抛错（参考实现为「存储根 logs 只读」）。其余各根对所有调用方都可读、可写、可删，写什么、删什么由各工具自己的门槛把关。

## 实现者

- `@aalis/plugin-storage-local` — 本地文件系统；`apply` 里先在数据目录下建好全部根（位置由它定，没有配置），建不出就激活失败，再整体登记一个提供者 `provide.use(storage, new LocalStorage(…), { label })`。本机文件视图也由它开。根在它内部按 URI 根名路由，根名不认识时抛「未知存储根：x（已注册根：…）」。

## Helper

纯函数，不依赖服务：

- `isStorageUri` / `isWebUrl` / `toStorageUri` / `parseStorageUri` — 契约级路径文法
- `storageRootOf(value)` — 是存储地址、且根名在 `STORAGE_ROOTS` 里时回根名，否则回 `undefined`，不抛错
- `isHostAbsolutePath(input)` — 宿主机绝对路径（`/abs`、`C:\path`、`C:/path`、`\\host\share`）判据：不是存储地址，`toStorageUri` 抛配置错误
- `withoutLocations(reason, ...addresses)` — 报错的原因写给模型、群里或网页看时用：里面的网址只留主机名，本机的绝对路径只留末段；手里有出错的地址的（文件本身或所在的目录）都交给 `addresses`，照它们认（规则见 [services/storage.md](../services/storage.md)）
- `isStorageNotFound(err)` — 「目标不存在」判据：只认 `code` 为 `ENOENT`，文案不看
- `canIssueFileHandle(uri)` — 能不能给这个存储地址签发界面下载用的句柄：根是存储根，且不是 `data`（插件状态，里面有 WebUI 的登录口令与审计）、`pluginData` 或 `logs`（里面写着聊天内容与调用记录）。按根名判、不按路径。会话条目的文件句柄（plugin-session-server）与页面单元格的文件句柄（plugin-webui-server）共用这一条

## 相关

- 路径安全：本包 `toStorageUri()` / `parseStorageUri()`
