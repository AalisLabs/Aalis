# storage 服务

**定位**：命名根（named root）+ storage URI（`<root>:/path`）的文件后端——为宿主机若干目录赋予稳定名称，对外提供 `read/write/delete/list/stat` 等基于 URI 的文件操作，使上层无需硬编码绝对路径。

- **服务注册名**：描述符 `storage`（`name: 'storage'`），业务层是 `BoundStorage`：调用转发给选中的存储提供者，另带本插件私有目录的视图 `own` 与内容目录的视图 `content`。
- **契约包**：`@aalis/api-storage`（`packages/api-storage/src/index.ts`）。
- **参考实现**：`@aalis/plugin-storage-local`（`packages/plugin-storage-local/src/index.ts`）。
- **它不是沙箱**：见 [§6](#_6-能力-风险-→-影响-安全边界)。

> 建议先阅读 URI 文法：[docs/concepts/storage-uri-grammar.md](../concepts/storage-uri-grammar.md)。本文聚焦如何实现 storage provider 以及如何消费该服务。

---

## 1. 契约：`StorageService` 接口

定义在 `packages/api-storage/src/index.ts`。所有方法的 `uri` 参数都是 `<root>:/相对路径`。

```ts
export interface StorageService {
  list(uri: string): Promise<StorageListResult>;
  stat(uri: string): Promise<StorageStat>;
  readFile(uri: string, encoding?: 'utf-8' | 'utf8'): Promise<string | Uint8Array>;
  readFileRange?(uri: string, start: number, end: number): Promise<Uint8Array>;
  createReadStream(uri: string): Promise<StorageReadStreamResult>;
  writeFile(uri: string, data: string | Uint8Array, options?: StorageWriteOptions): Promise<void>;
  mkdir(uri: string): Promise<string>;
  delete(uri: string): Promise<void>;
  resolveLocalPath?(uri: string, access?: 'read' | 'write'): Promise<string>;
  watch?(uri: string, listener: StorageWatchListener): StorageUnwatch;
  local?(credential: ReachCredential): LocalFiles; // 本机文件视图，收真实路径，见 api-storage
}
```

### 关键类型

**`STORAGE_ROOTS`**——根名的固定集合，每个提供者都要提供：

```ts
export const STORAGE_ROOTS = [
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
export type StorageRoot = (typeof STORAGE_ROOTS)[number];
```

| 根 | 放什么 |
| --- | --- |
| `data` | 插件状态：数据库、向量库、checkpoint、会话等 |
| `pluginData` | 各插件的私有目录（`own` 的落点） |
| `tmp`、`cache` | 临时区与缓存 |
| `places` | 聊天窗口的文件夹，各窗口在它下面各占一个目录 |
| `logs` | 宿主写的日志，只读 |
| `self` | 存下来就会自己生效的内容：人设、技能等（`content` 的落点） |
| `workspace` | 默认工作区 |
| `attachments` | 会话收发与产生的附件，各会话在它下面各占一个目录 |

**`StorageEntry`** 与 **`StorageStat`** 字段相近，都带 `uri`/`path`/`isDirectory`/`size`/`mtime`/`ext`；`StorageStat` 额外有 `birthtime`。

**`StorageWatchEvent`**：`{ uri: string; path: string }`——创建、修改与删除都报这一种。

**`StorageWriteOptions`**：`{ secret?: boolean }`——`secret` 表示内容是凭据（登录口令一类），只给运行 Aalis 的系统用户读写。

### 业务层 `BoundStorage`

```ts
type StorageMethods = StorageService & Required<Pick<StorageService, 'resolveLocalPath' | 'readFileRange' | 'watch' | 'local'>>;

export type PluginDirStorage = Omit<StorageMethods, 'local'> & {
  uri(path?: string): string;
};

export interface BoundStorage extends StorageMethods {
  readonly own: PluginDirStorage;     // pluginData:/<目录名>/
  readonly content: PluginDirStorage; // self:/<目录名>/
}
```

- `caps.storage.use` 的调用转发给本插件选中的存储提供者。`resolveLocalPath` / `readFileRange` / `watch` / `local` 在业务层上恒定义（类型不带 `?`）：选中的那一家不支持时，调用本身抛「存储提供者不支持 X」，调用方不必先判方法是否存在。
- `own` 是本插件私有目录 `pluginData:/<目录名>/` 上的存储视图，放插件自己的运行数据，依赖名叫 `pluginData` 的根。目录名是包名去掉 `plugin-` 前缀：`@aalis` 与不带作用域的包只取包名（`@aalis/plugin-file-reader` → `file-reader`），别的作用域另带作用域、以 `+` 相连（`@acme/plugin-file-reader` → `acme+file-reader`），取不出单段目录名的插件名在绑定时抛错；同一插件的多个实例共用这个目录，需要区分时由插件自己分子目录。方法与 `StorageService` 相同（没有 `local`），路径参数相对这个目录：规范化之后越出目录的（`..` 越过目录）、宿主机绝对路径与存储地址都抛错，空路径即目录本身（`own.delete('')` 删掉整个私有目录）；返回值里的地址是完整的存储地址。`own.uri(path)` 给出相对路径对应的完整存储地址（交给别处、写进记录时用），不给参数即目录本身。
- `content` 是本插件内容目录 `self:/<目录名>/` 上的存储视图，依赖名叫 `self` 的根，就像 `own` 依赖 `pluginData`。目录名、路径规则与方法都与 `own` 相同（`@aalis/plugin-persona` → `self:/persona/`）。它放存下来就会自己生效、owner 与她都会读改的内容：人设、技能、用户工具、子代理类型与工作流定义；插件自己的运行数据放 `own`。

---

## 2. 契约包导出的 helper

路径文法与判据（纯函数，不依赖服务）：

| 函数 | 用途 |
| --- | --- |
| `isStorageUri(s)` | **权威文法判定**。 |
| `isWebUrl(s)` | 网址判定：`http://`、`https://`，协议名不分大小写（URL 规范）。判「是不是网址」一律用它，不各写一份。 |
| `storageRootOf(value)` | 是存储地址、且根名在 `STORAGE_ROOTS` 里时回根名，否则回 `undefined`，不抛错。 |
| `toStorageUri(input, fallbackRoot='data')` / `parseStorageUri` | 契约级路径文法。`toStorageUri` 遇本机路径（宿主机绝对路径与 `~/…`）抛配置错误，写明要填 storage URI 并举例。 |
| `isHostAbsolutePath(input)` | 宿主机绝对路径（`/abs`、`C:\path`、`C:/path`、Windows 共享目录的 `\\host\share`）判据。 |
| `withoutLocations(reason, ...addresses)` | 报错的原因（`string \| TextRef`）写给模型、群里或网页看时，去掉里面的位置：网址只留主机名（写错的写成 …），本机的绝对路径（至少有一层目录的）只留末段，存储地址与相对路径不动。路径从哪里起：`/` 与 `\\` 前面是句首、空白、引号、左括号、等号、冒号、逗号这类分隔的才是，接在别的字后面的是相对路径或存储地址里的一层；盘符与 `file://` 前面不是英文字母就是。到哪里止：引号里的到配对的引号，可以有空格；没引号的到空白、引号、尖括号、圆括号、中文标点，路径另加英文的逗号、分号、冒号，名字里的撇号、后面还接着名字的一对括号（`资料(1)/a.txt`）不断开，路径里后面那个词还有斜杠的空格（`Application Support/a.wav`）也不断开。只看一句话分不清的有三种：没引号的目录名里连着几个空格或有这些标点，后半段会留下；绝对路径紧接在字后面、没有隔开，当成相对路径、不动；相对路径里某一层的名字以分隔的字收尾（`a=/b/c`），当成从那里起。手里有出错的地址的（文件本身，或它所在的目录，可以有几个）都交给 `addresses`，照它们认，前两种就去得全；没有的，写报错时路径加引号。没有要去的原样交回，有的交回去掉之后的原文。 |
| `isStorageNotFound(err)` | 「目标不存在」判据：只认 `code` 为 `'ENOENT'`，文案不看。整份读入再整份回写的消费者据它区分「全新」与「读不出」：后者应拒写，免得一次回写冲掉读不懂的原文件。 |

---

## 3. 谁提供 / 谁消费

### 提供者（参考实现）

`@aalis/plugin-storage-local`——把 `STORAGE_ROOTS` 的各根放在宿主给的数据目录下，`logs` 取宿主的日志目录（位置见 [plugin-storage-local](../plugins/plugin-storage-local.md)），没有配置。全部根就绪之后整体登记**一个**提供者，根在它内部按 URI 根名路由；根名不认识时抛「未知存储根：x（已注册根：…）」。

### 典型消费点

文件工具组、shell、custom-skills、file-reader、checkpoint、memory / persona / scheduler / media / onebot / asr / authority / office 等，均经 `caps.storage.use` 消费。插件自己的私有数据（session-server、tools、webui-server）经 `caps.storage.use.own` 读写；人设与用户技能的目录经 `caps.storage.use.content` 取（`self:/persona/`、`self:/custom-skills/`）。

---

## 4. 实现 provider

### 4.1 最小必须实现 vs 可选

| 必须 | 可选 |
| --- | --- |
| `list` `stat` `readFile` `createReadStream` `writeFile` `mkdir` `delete`，覆盖 `STORAGE_ROOTS` 的每一个根 | `resolveLocalPath`、`watch`、`readFileRange`、`local` |

不实现可选方法时，消费方经业务层调用会抛「存储提供者不支持 X」，不会静默。

`writeFile` 带 `secret` 时内容不得落成别的系统用户读得到的文件：本地文件以 0600 建出、覆写已有文件时一并收紧（参考实现的临时文件建出来就是 0600）；做不到的提供者拒写。

目标不存在时，`readFile` / `list` / `stat` / `delete` 等按路径定位的方法抛出带 `code: 'ENOENT'` 的错误；权限不足、根不可读等其它失败不得用这个 code，否则消费者会把「读不出」当成「全新」并覆盖原文件。

### 4.2 注册：一个提供者，内部按根路由

```ts
// 全部根就绪之后整体登记，依赖方激活时就看得到每一个根
caps.provide.use(storage, new LocalStorage(scoped), { label: '本地存储' });
```

- **一个提供者管全部根**：每个数据方法按 URI 的根名分给对应的根，根名不认识时抛「未知存储根」并列出已有的根。消费方的 `caps.storage.use` 只打到选中的那一家，一个后端的全部根因此要在同一个提供者里。
- **全部根就绪之后再 `provide`**：依赖方激活时看得到每一个根，不会撞上只有一部分根的提供者。
- **`priority`**：通常不设。装了多个 storage 提供者时，每个消费方按「本插件偏好 > 全局偏好 > 优先级 > 位次」选中一家，`use` 只打到它；另一家的根要经 `caps.storage.list()` 里那一家的条目访问，不存在跨提供者的根合并。

### 4.3 可编译的最小骨架

```ts
import {
  storage,
  type StorageListResult,
  type StorageReadStreamResult,
  type StorageService,
  type StorageStat,
} from '@aalis/api-storage';
import { definePlugin, provide } from '@aalis/core';

/** 每个方法按 URI 的根名分给 STORAGE_ROOTS 里对应的根 */
class MyStorage implements StorageService {
  async list(_uri: string): Promise<StorageListResult> {
    throw new Error('todo');
  }
  async stat(_uri: string): Promise<StorageStat> {
    throw new Error('todo');
  }
  async readFile(_uri: string, _enc?: 'utf-8' | 'utf8'): Promise<string | Uint8Array> {
    throw new Error('todo');
  }
  async createReadStream(_uri: string): Promise<StorageReadStreamResult> {
    throw new Error('todo');
  }
  async writeFile(_uri: string, _data: string | Uint8Array): Promise<void> {}
  async mkdir(_uri: string): Promise<string> {
    throw new Error('todo');
  }
  async delete(_uri: string): Promise<void> {}
}

export default definePlugin({
  name: '@aalis/plugin-storage-mybackend',
  uses: { provide },
  apply({ provide }) {
    provide.use(storage, new MyStorage(), { label: 'My Backend' });
  },
});
```

> 读流交标准的 `ReadableStream`：有人读才向后端要下一块，读完、出错与取消时放开后端的连接或文件。手上是 Node 读流时别用 `Readable.toWeb` 换（Node 24.21.0 上实测）：读了一块随即取消时，它之后抛出没有人接的错，进程退出。

> provider 内部务必自己做 `..` 穿越 / symlink 越界校验——契约对 URI 只规定文法，不保证安全。

---

## 5. 标准消费方式

### 5.1 业务句柄 `caps.storage.use`

```ts
import { storage } from '@aalis/api-storage';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-storage-consumer',
  uses: { storage },
  apply({ storage }) {
    void storage.use.readFile('data:/persona.yaml');
    // 私有数据：落到 pluginData:/acme+example-storage-consumer/state.json
    void storage.use.own.writeFile('state.json', '{}');
  },
});
```

业务句柄 `storage.use` 是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。**不要把 `services.use.get(storage)` 拿到的原始实例存进字段**：提供者换人后旧引用失效（有失效逻辑则抛，无则静默成功）；关闭的先后不保护这份引用。

### 5.2 required 还是 optional

- 强依赖文件 → `uses: { storage }`（required）。框架保证激活时 storage 已就绪。
- 非必需增强 → `optional(storage)`，调用前先看 `storage.present`。

### 5.3 错误边界

root 名不认识时抛「未知存储根」并附存储根列表；在只读的 logs 根上写、删时抛「存储根 logs 只读」（参考实现）。业务层上的 `resolveLocalPath` / `readFileRange` / `watch` / `local` 恒存在，提供者不支持时由调用本身抛错，需用 try/catch 处理；只有经 `services.use.get(storage)` 直接持有提供者原始实例时，才需要判断方法是否存在。`own` 收到越出私有目录的路径、宿主机绝对路径或存储地址时同样抛错。消费者应捕获这些错误并转成对 LLM/用户友好的提示。

---

## 6. 能力/风险 → 影响（安全边界）

### `resolveLocalPath` 不是沙箱

- 把 URI 解析成宿主机**绝对路径**，交给 shell 等子进程当 cwd 或起点用。
- 解析过程**只校验目标在声明根内**，**不约束子进程之后的访问范围**。
- **真正的隔离靠 OS 用户权限 / 容器 / OS 沙箱**，不是这一层。

### 存储层不分调用者

各根对所有调用方一样（只有 `logs` 只读），与 authority 等级体系是**两套**机制——storage 不读 session 等级。若工具要按调用者 authority 收紧文件访问，须在工具层实现。

### SSRF 与 storage 无关

`isStorageUri` 刻意把 `http/https/file` 排除。消费者拿到一条 URI 时应先分流：storage URI 走 `caps.storage.use`，外网 URL 走网络服务的 `fetchUntrusted`。

### data 根：可删 + 持久化原子写

`data` 根（参考实现在数据目录的 `state/`）可删——`/clear` 的附件清理依赖它；agent 侧的删除面由各工具自身的权限档把关。参考实现对写操作做「临时文件 + rename」原子覆盖（Windows 上目标正被别的程序开着、换不掉时改成原地写，这时不是原子的）；覆写沿用原文件的权限位，凭据（`secret`）一律 0600。

### 宿主控制文件

参考实现在存储地址的各方法的执行点兜底：不管经哪个根，数据目录的 `secrets.yaml` 读写都拒绝，`aalis.config.yaml` 拒绝写入（可以读）；按 (dev, ino) 比对，硬链接与符号链接都挡得住。删除目录，或经 `resolveLocalPath` 以写的方式交出目录的本地路径时，子树里含受保护的文件也拒绝（以读的方式交出目录不查子树）。本机文件视图不经这道兜底，读写这两个文件按触及凭据判。细节见 [plugin-storage-local](../plugins/plugin-storage-local.md#宿主控制文件)。

---

## 7. 边界与注意事项

1. **watch 去抖**：创建、修改与删除报同一种事件。消费者不应假定「一次写 = 一次事件」。参考实现的监听器归提供者的这次激活所有，提供者关闭（重启、改配置、卸载）时一并关闭；需要持续监听的消费者用 `caps.storage.follow` 在新提供者上重挂。
2. **checkpoint 写前快照耦合**：自定义后端若希望兼容 checkpoint 回滚，需在本机文件视图（`local`）的写入、移动、删除与新建目录之前交给记录方（`local` 的 `record`；没给时是检查点的 `beforeMutate`：经 `services.use.get(checkpoint)`（描述符来自 `@aalis/api-checkpoint`）取服务，在场就调），按真实路径调并交出一个只读者（`MutationReader`：`lstat` 与 `createReadStream` 的读法同这个视图，取到的真实路径就是这次要改的路径或在它下面的不按凭据的读许可，别的照凭据判；`lstat` 交回的 `path` 要是磁盘上的写法，`id` 与 `birthtime` 要在改名与移动之后不变，`nlink` 是硬链接的个数；写入不在回合里时检查点直接返回，不读原文件，超过大小上限的不读内容），每次新建目录（含写入、移动时顺带建的上级目录）先对要新建的每一级调一次 op 为 `mkdir` 的，删空目录的 op 是 `rmdir`；同一路径与上下级路径上的改动要一件做完再做下一件，检查点记下的才与磁盘一致；改动做没做成都调一次它交回的函数报结果、等它完（`done`、`undone`，目录删到一半的 `partial`；不报的话这一轮收不了尾），见 [api-checkpoint](../api/api-checkpoint.md)；存储地址的各方法不交。checkpoint 按路径决定是否记录：数据目录的 `tmp` 下不记录（移动要两端都在它下面），其余记录。

---

## 8. 交叉链接

- 概念：[storage-uri-grammar](../concepts/storage-uri-grammar.md)、[service-model](../concepts/service-model.md)、[lazy-service-access](../concepts/lazy-service-access.md)、[manifest-metadata](../concepts/manifest-metadata.md)、[security-model](../concepts/security-model.md)。
- 内核：[core/service.md](../core/service.md)、[plugins/plugin-authority.md](../plugins/plugin-authority.md)、[plugins/plugin-tools.md](../plugins/plugin-tools.md)、[core/context.md](../core/context.md)。
