# Node 内置模块使用建议

> 适用版本：当前 `dev` 分支
> 配套接口：`@aalis/api-storage` / `@aalis/api-process` / `@aalis/api-network`
> 配套 lint：`biome.json` 中 `style/noRestrictedImports` 规则 + 显式 overrides 例外清单

## 0. 这份文档的定位

**这份文档是建议而非铁律。** 除了下面 § 1 明确写出的「`@aalis/core` 不 import 任何 `node:*`」与「契约包只用标准 JS」这两条之外，其它所有规则都是：

- **lint 默认值**：通过 `biome.json` 把一些 `node:*` 加入 `noRestrictedImports`，目的是当你绕过 storage / process 服务时**给出一个带解释的报错**，而不是默默引入难以审计的耦合。
- **社区约定**：让生态里的插件优先用同一套抽象（storage / process / fetch），便于用户切换后端、便于重构、便于给某些场景做沙箱。

如果你写的是**第三方插件**，并且：

- 评估后认为某个 `node:*` 用法在你的场景里是合理的；
- 接受随之而来的「与 Aalis 抽象层耦合度变低」的代价；

完全可以在你自己插件的 `biome.json` 或 lint 配置里 `noRestrictedImports: off`。**没有人会强制阻止**——这是一份建议清单，不是审批流程。作为发布到 npm 的第三方插件，发布即可被 `aalis-plugin` 关键词检索到、装上即用，能不能运行与任何评审无关；只有当你**主动把插件合入主仓库（成为一方插件）时**，code review 才会评估这些 `node:*` 用法是否合理。

下面所有「建议 / 推荐 / 优先」字样都按这个语境理解。

## 1. 总原则

`@aalis/core` 是**环境无关**的内存运行时（不 import 任何 `node:*`、不读 `process.env`、不调 `process.cwd()`），所有副作用都被推到插件层。**这一条是核心架构红线**，让 core 理论上可以在 Workers / Deno / 浏览器 host 等环境里运行。

契约包（`@aalis/api-*`）、`@aalis/schema-*` 与名字不带 `node` 的 `@aalis/util-*` 只用标准 JS，Node 专有的只写在类型里也不行，见 [契约约定](../design/contract-conventions.md#只用标准代码)。下面讲的都是插件与宿主。

基于这两条，对插件层给出以下默认建议：

- **业务插件**（agent、memory、tools、persona、scheduler、websearch、image-recognition、…）建议**优先**通过以下服务访问宿主能力，而不是直接 import `node:*`：
  - 文件系统 → `@aalis/api-storage`（`uses` 里声明 `storage` 后调 `caps.storage.use`；命名根如 workspace、data、pluginData、tmp、cache、logs、self）
  - 子进程 / 外部文件 / 临时目录 → `@aalis/api-process`（`uses` 里声明 `processService` 后调 `caps.process.use`；方法含 `spawn`/`execFile`/`makeTempDir`/`readExternalFile`）
  - 出站网络 → `@aalis/api-network`（`uses` 里声明 `network` 后调 `caps.network.use`；连配置里的固定服务用 `fetchFixed`，取模型、用户或外来消息给的网址用 `fetchUntrusted`）
  - 入站网络 → `@aalis/api-network` 的 `serve`（开监听之前核对监听地址，每个请求先核对主机名与来源）
  - 系统信息（CPU/内存/用户名）→ `plugin-tool-system` 的 `system_info` 工具

  这样做的好处：用户切换 storage 后端（local / S3 / 内存）时插件不用改，重构时影响面可控，集成测试也更便于用 mock 提供者替换。

- **基础设施插件**（提供上述服务的实现，或本身就是宿主服务，例如 HTTP 入站）通常需要直接使用对应的 `node:*`，这是它们的本职。每个例外在 `biome.json` 的 `overrides` 例外清单中显式列出，**并在本文件登记原因**——新增例外时建议同步更新两处，方便审阅者理解。

- 插件与宿主**几乎总是可以直接用**的 `node:*` 模块（详见 § 1.5 边界说明）：
  - `node:buffer` —— Web 标准 `Uint8Array` 不能完全覆盖二进制 API（`Buffer.from(x,'base64')` / `Buffer.concat` / `Buffer.toString('hex')` 一行即可）。
  - `node:path` —— 纯函数路径运算（join/resolve/dirname/extname/posix），无 I/O，无 Web 等价替代。
  - `node:url` —— `fileURLToPath` / `pathToFileURL` 推荐使用；`URL` 本身建议用全局 `URL`，避免 `import { URL } from 'node:url'` 这种冗余写法。

- **建议优先用 Web 标准替代**的 `node:*` 模块：
  - `node:crypto` —— 推荐用全局 Web Crypto（`crypto.subtle.digest` / `crypto.randomUUID` / `crypto.getRandomValues`）。Web Crypto 已能覆盖绝大多数场景；只有遇到 Web Crypto 确实没有的高级需求（如 X.509、传统 hash 算法）才需要回到 `node:crypto`，那种情况请走 § 4 流程加例外。

## 1.5 Buffer / URL / Crypto 边界

- **Buffer**：新代码默认用 `Uint8Array`；插件与宿主在以下场景显式 `import { Buffer } from 'node:buffer'` 更合适：
  - 需要 `base64` / `hex` 编解码一行完成（`Buffer.from(s,'base64')` / `.toString('base64')`）；
  - 需要 `Buffer.concat([...])` 拼接多个二进制片段。
- **URL**：`new URL(...)` 直接用全局；只有把 `file://` URI 换成本地路径或反向操作时才 `import { fileURLToPath, pathToFileURL } from 'node:url'`。
- **Crypto**：`crypto.subtle.digest('SHA-256', bytes)` 返回 `ArrayBuffer`；hex 化要手动 `Array.from(new Uint8Array(ab)).map(b=>b.toString(16).padStart(2,'0')).join('')`。`crypto.randomUUID()` 与 `crypto.getRandomValues()` 直接调全局即可。

## 2. 模块 → 提供者映射

| node 模块 | 业务插件建议做法 | 当前直接持有者 | 持有原因 |
|---|---|---|---|
| `node:fs` / `node:fs/promises` | 走 `@aalis/api-storage` | `plugin-storage-local` | StorageService 的当前实现 |
|  |  | `plugin-process-local` | `readExternalFile()`：用于 OneBot 实现端动作应答里交回的 `/tmp/...` 等不在任何 storage 根内的绝对路径 |
|  |  | `plugin-webui-server` | `existsSync` 探测前端 dist 目录（位于工作区外、由 webui-client 提供）；写数据目录的运行文件 `run/webui.json`（`run/` 不在存储根里） |
|  |  | `create-aalis-plugin` | 脚手架 CLI，物理生成新插件目录 |
|  |  | `plugin-tool-browser` | 判断自带的 Chrome 是否已下载（包资产管理） |
|  |  | `plugin-memory-sqlite/src/index.ts` | `statSync` 取数据库文件的设备号与 inode，判断两个实例是否打开了同一个库 |
|  |  | `plugin-memory-files/src/index.ts` | `open` / `readFile` / `writeFile` / `rename` / `readdir` / `rm` / `mkdir` / `stat` / `truncate` 读写记忆的消息与元数据文件：新消息与归档追加在文件末尾，消息按位置读要的几行，按 inode、大小与修改时间核文件变了没有，改动先写临时文件再换上，存储服务没有这些 |
|  |  | `plugin-package-manager/src/index.ts` | `readFile` / `writeFile` / `copyFile` / `stat` / `realpath` / `readlink` / `chmod` / `link` / `rename` / `rm` / `access` 在宿主的安装集里做目录锁（进程退出时用同步的 `readFileSync` / `rmSync` 删）、`package.json` 与锁文件的快照和还原、复制更新预检的副本，Windows 上另外找 npm 的入口脚本：这些路径不在存储根里，存储服务没有硬链接与权限位 |
|  |  | `plugin-session-server/src/approvals.ts` | `appendFile` / `mkdir` 追加审批审计：只追加的记录，存储服务没有追加写 |
|  |  | `plugin-session-server/src/dirs.ts` | `realpath` / `readdir` 列本机文件夹给界面逐层选工作区的目录：要列的是本机任意文件夹，不在存储根里 |
|  |  | `plugin-usage-stats/src/index.ts` | `appendFile` / `mkdir` / `createReadStream` 追加与按行读回用量账本：只追加的记录，存储服务没有追加写与按行读 |
|  |  | `cli` | 读数据目录 `run/webui.json`：终端客户端不在实例的进程里，没有存储服务可用 |
|  |  | `plugin-reach` | 宿主路径的真实路径（安装集、用户主目录、守护进程的入口、链接装进来的包、清单里各规则的根）、按 `.git` 找仓库的 git 目录、工作区的会话里逐层找与读项目指令文件与它们引用的文件、本会话临时区（0700、清扫）、沙箱用的 npm 配置副本、隔离档上限要量的文件夹大小与项数（按 lstat 不跟随链接合计，目录按句柄逐批读）：这些路径不在存储根内，临时区要按 0700 建、按 lstat 不跟随链接清扫，存储服务没有这些能力；存储单元之后存储服务的宿主路径根要经触及凭据，而凭据正是本插件签发的 |
|  |  | `plugin-sandbox-os` | `realpath` 取命令 PATH 各项的真实路径，推出读限在根里时另放的工具链目录；Linux 与 Windows 上另用 `lstat` / `lstatSync` / `stat` / `statfs` / `access` / `readdir` / `readlink` / `readFile` / `open` 找出、核对每条命令要盖住、要绑的路径（Windows 上命令跑着时还开着其中几处，让装着它们的目录改不了名），`lstatSync` / `readlinkSync` / `renameSync` / `statSync` / `symlinkSync` / `chmod` 把命令没经批准新建、换掉的受保护文件挪开、换回（带 Sync 的在一拍里做完，文件工具的写插不进中间），`mkdir` / `open` / `rename` / `rm` / `rmdir` 建删转发用的 socket 与替身的目录：这些路径不在存储根里 |
|  |  | `util-node-content-dirs` | 列、读、递归监听、删与挪插件包里与项目 `.aalis/` 下的内容目录（技能目录）：这些目录不在存储根里，存储的监听只认存储地址；看人配置的目录在的盘回不回话（`lstat` / `readlink` / `statfs`） |
|  |  | `util-node-nofollow` | `open` / `readlinkSync` / `closeSync` / `existsSync`：Linux 上打开判过的目录、核对、经句柄进去；`lstat` / `open` / `readdir` / `rename` / `rmdir` / `unlink`：打开要读的文件、删一棵目录树，途中不跟随链接。调用方要碰的是不在存储根里的真实路径 |
| `node:child_process` | 走 `@aalis/api-process`（`spawn`/`execFile`） | `plugin-process-local` | ProcessService 的当前实现 |
| `node:http` / `node:https` | 出站与监听走 `@aalis/api-network`（`network` 服务） | `plugin-network` | 网络服务的实现：给认 `http.Agent` 的库交连接池，经代理出口时用 `CONNECT` 建隧道；只放行公网地址的本机代理；先核对主机名与来源的监听 |
|  |  | `api-network`（仅 `node:http`） | 契约里的类型：`agentFor` 交回的 `http.Agent`，`serve` 的 `Server`、请求与回应 |
|  |  | `plugin-webui-server`（仅 `node:http` 的类型） | 经 `serve` 交来的请求与返回的 `Server`：监听由网络服务开 |
|  |  | `plugin-mcp-server`（仅 `node:http` 的类型） | 经 `serve` 交来的请求与回应：监听由网络服务开 |
| `node:net` | 出站与监听走 `@aalis/api-network`（`network` 服务） | `plugin-network` | 网络服务的实现：认 IP 字面量（`isIP`），本机代理直连判过的目标（`connect`） |
|  |  | `util-node-net-address` | 按字面与数值判地址：网段、公网单播、本机回环（`BlockList` / `isIP`） |
|  |  | `plugin-sandbox-os` | Linux 上沙箱有自己的网络，在宿主上开一个 unix socket 把公网代理的端口转进去（`createServer` / `connect`）；Windows 上每条命令开一个只用一次的命名管道，把请求交给沙箱组件（`createServer`）：都不出站，也不开网络端口 |
| `node:os` | 走 `system_info` 工具聚合返回 | `plugin-tool-system/src/tools/system.ts` | 该工具的本意就是暴露系统信息 |
|  |  | `plugin-reach` | `homedir` / `userInfo`：受保护的路径按用户主目录生成，子进程环境取 owner 的 login shell |
|  |  | `plugin-sandbox-os` | `homedir`：推工具链目录时不把用户主目录整个放出来；Linux 与 Windows 上在主目录里找按名字保护的文件 |
|  |  | `plugin-session-server/src/dirs.ts` | `homedir`：列本机文件夹时不给路径就从用户主目录列起 |
| `node:sqlite` | 消息与元数据走 `@aalis/api-memory`（`memory` 服务） | `plugin-memory-sqlite/src/index.ts` | `MemoryService` 的 SQLite 实现 |
| `node:crypto` | 推荐 Web Crypto（`crypto.subtle.digest` / `crypto.randomUUID` / `crypto.getRandomValues`） | `plugin-tool-browser` | `createHash` 取截图 PNG 内容的 sha256 作文件名 |
|  |  | `runtime/src/yaml-file.ts` | `randomBytes` 生成配置文件原子写临时文件名里的随机段 |
|  |  | `plugin-session-server/src/approvals.ts` | `createHash` 同步算审批的内容哈希 |
|  |  | `plugin-checkpoint/src/path-state.ts` | `createHash` 按流算回合结束时文件内容的摘要 |
|  |  | `plugin-adapter-onebot/src/attachments.ts` | `createHash` 按块算分块上传的附件的 sha256 |
|  |  | `plugin-session-server/src/files.ts` | `createHmac` / `timingSafeEqual` 同步签发与核验文件句柄 |
|  |  | `plugin-mcp-server` | `createHash` / `timingSafeEqual` 定时比较访问令牌 |
| `node:buffer` / `node:path` | 直接使用 | 全部 | 纯函数 / Web 标准不覆盖，无 I/O |
| `node:url` | `fileURLToPath` / `pathToFileURL` 推荐使用；`URL` 用全局 | 全部 | 仅用作路径互转时引入 |

## 3. 直接持有 node:* 的插件清单（白名单）

每行格式：`插件 — 引入的 node:* — 用途`。biome.json `overrides[1].includes` 与此清单保持一致即可让 lint 通过（plugin-memory-sqlite 除外，见其条目）。

### 基础设施（服务实现）

- **`plugin-storage-local`** — `node:fs`（`lstatSync` / `readdirSync` / `statSync` / `watch`）+ `node:fs/promises`（CRUD）
  本地文件系统后端，实现 `StorageService` 接口。其它插件落盘走 `caps.storage.use` 即可，无需绕过它。

- **`plugin-process-local`** — `node:child_process`（`spawn`）+ `node:fs/promises`（`readFile`）
  `ProcessService` 的当前实现：负责 `spawn`/`execFile`/`makeTempDir`/`readExternalFile`。`readExternalFile` 用于 OneBot 实现端动作的应答这类场景，源端给的是 OS 直读路径（如 `/tmp/xxx.jpg`），不属于任何 storage 根，所以刻意绕过 storage 沙箱直接 `fs.readFile`；该方法不受沙箱约束，调用方自行保证路径安全。

- **`plugin-network`** — `node:http`（`request` / `Agent` / `createServer`）+ `node:https`（`Agent`）+ `node:tls`（`connect`）+ `node:dns/promises`（`lookup`）+ `node:net`（`isIP` / `connect`）
  网络服务（`@aalis/api-network`）的实现。`agentFor` 交给认 `http.Agent` 的库的连接池：经代理出口时每个连接先用 `node:http` 的 `request` 向代理发 `CONNECT` 建隧道，安全连接在隧道上用 `node:tls` 做 TLS。取不可信网址时先用 `node:dns/promises` 解析、按 `@aalis/util-node-net-address` 判地址。fetch 的连接器（直连与 HTTP 代理）来自 `undici`。只放行公网地址的本机代理用 `createServer` 在 `127.0.0.1` 上听，判过的目标直连时用 `node:net` 的 `connect`（连接时的解析再判一遍），经代理出口时同样建 `CONNECT` 隧道。`serve` 用 `createServer` 替调用方开监听，先核对主机名与来源再交给调用方的处理函数。

- **`util-node-net-address`** — `node:net`（`BlockList` / `isIP`）
  按字面与数值判地址：网段、公网单播、本机回环。只算不连，不碰网络。

- **`api-network`** — `node:http`（仅类型 `Agent`、`Server`、`IncomingMessage`、`ServerResponse`）
  契约里 `agentFor` 的返回类型与 `serve` 的参数、返回类型。

### 入站网络服务

- **`plugin-webui-server`** — `node:http`（仅类型 `IncomingMessage`、`Server`）+ `node:fs`（`existsSync`）+ `node:fs/promises`（`mkdir` / `writeFile` / `rename` / `readFile` / `rm`）
  Express + ws 实现的 WebUI 后台，监听经网络服务的 `serve` 开，WebSocket 的升级请求经它交来。`existsSync` 用于探测 `webui-client` 的 dist 目录是否存在；`node:fs/promises` 写与删数据目录的运行文件 `run/webui.json`（本机客户端连接用的地址与凭据），`run/` 不在存储根里，要按凭据写、先写临时文件再改名；服务启动后浏览器拉取的用户文件都走 `storage.createReadStream`，不直接 `fs.readFile` 工作区内容。`autoOpen` 打开浏览器走 `ProcessService.spawn`。

- **`plugin-mcp-server`** — `node:http`（仅类型 `IncomingMessage`、`ServerResponse`）+ `node:crypto`（`createHash` / `timingSafeEqual`）
  HTTP/SSE 形式的 MCP 服务端，对外暴露工具/资源/提示词，监听经网络服务的 `serve` 开。每个请求的访问令牌两边先取 SHA-256 摘要再定时比较：Web Crypto 没有定时比较。

### 系统信息工具

- **`plugin-tool-system/src/tools/system.ts`** — `node:os`
  实现 `system_info` 工具（hostname/cpu/uptime/loadavg/memory/userInfo）。整个 plugin-tool-system 包只有这一个文件被列入例外；同包其它工具（shell/file 等）走 ProcessService / StorageService。

### 脚手架

- **`create-aalis-plugin`** — `node:fs`（`existsSync`）+ `node:fs/promises`（`mkdir`/`writeFile`）
  `npm create aalis-plugin` 的 CLI，在工作区外生成新插件目录，无法、也不应通过 storage 服务。

- **`create-aalis`** — `node:fs`（`existsSync` / `mkdirSync` / `mkdtempSync` / `writeFileSync` / `chmodSync` / `readdirSync` / `realpathSync` / `rmSync`）+ `node:child_process`（`spawn`，用于 `npm install`）+ `node:module`（`createRequire`）+ `node:net`（`isIP`）+ `node:os`（`tmpdir`）+ `node:url`（`fileURLToPath` / `pathToFileURL`）
  `npm create aalis` 的 CLI，在工作区外脚手架一个可运行的独立项目（生成目录、`aalis.config.yaml`、安装依赖），同样无法、也不应通过 storage 服务。模板包用 npm 装进系统临时目录里新建的目录，用 `createRequire` 找到它的入口、`import` 之后删掉这个目录。

### 浏览器自动化

- **`plugin-tool-browser/src/index.ts`** — `node:fs`（动态导入，`existsSync`）+ `node:crypto`（`createHash`）
  从 `@aalis/util-node-chromium` 取得自带 Chrome 的路径后，用 `existsSync` 判断是否已下载，属于 puppeteer 包的本地资产管理需求，storage 服务覆盖不到。没下载时调 `installBundledChrome`，它给出的命令行（puppeteer 包里的命令行脚本）经 `ProcessService.spawn` 用 node 跑。`node:crypto` 的 `createHash` 取截图 PNG 内容的 sha256 作文件名。

- **`util-node-chromium/src/launch.ts`** — `node:fs/promises`（`access` / `mkdir` / `mkdtemp` / `readlink` / `rm` / `rmdir` / `writeFile`）+ `node:os`（`tmpdir`）
  启动前查自带的 Chrome 在 puppeteer 缓存里装没装，没装就写明该在哪与安装命令。浏览器的用户数据目录由这里建（puppeteer 配置里的临时目录，没配时是系统临时目录），里面先写一份让 Chrome 不预加载网页的设置，启动失败或浏览器进程退出后删：交给 puppeteer 建的话，它在启动途中建好目录之后、起进程之前出错的不删，启动失败时删目录也不等。删之前顺着 Chrome 留在里面的链接删掉它进程单例的目录（在临时目录里，被强杀、崩溃时 Chrome 来不及删）。这些都是本机路径，不在任何存储根里。两处各用行内的 `biome-ignore` 写明理由，不整个文件放开。

- **`util-node-chromium/src/install.ts`** — `node:fs/promises`（`mkdir` / `mkdtemp` / `readdir` / `readFile` / `rename` / `rm` / `writeFile`）
  `installBundledChrome` 让 puppeteer 的命令行装进缓存根下新建的临时目录，装完整目录改名到最终位置，并清掉宿主中途崩溃留下的临时目录、把版本别名并进缓存的 `.metadata`。puppeteer 的缓存目录不在任何存储根里，命令行由调用方经自己的 `ProcessService` 跑，本模块不碰子进程。

### 记忆后端

- **`plugin-memory-files/src/index.ts`** — `node:fs/promises`（`open` / `readFile` / `writeFile` / `rename` / `readdir` / `rm` / `mkdir` / `stat` / `truncate`）
  消息每个会话两个 JSON 行文件（活跃的与归档的），新消息与归档都追加在文件末尾，`StorageService` 没有追加写，每次都整份重写会让代价随会话变长；归档的消息按索引记下的位置只读要的那几行，读过的内容按文件的 inode、大小与修改时间核还能不能用，归档没换上活跃文件时把归档文件截回原长，`StorageService` 都没有这些；改正文这类改动与元数据的写入先写同目录的临时文件再改名换上，与追加排在同一个按会话的队里，所以这些文件都在这一层直接读写。位置经存储的 `resolveLocalPath` 取得。只在这个文件里，用行内的 `biome-ignore` 写明理由，不整包放开。

- **`plugin-memory-sqlite/src/index.ts`** — `node:fs`（`statSync`）+ `node:sqlite`（`DatabaseSync`）
  数据库用 Node 自带的 `node:sqlite`，经 `process.getBuiltinModule` 取得：插件源码也在 vitest 里加载，而 vitest 解析不了静态的 `import 'node:sqlite'`。`node:sqlite` 不在受限清单里，不需要 lint 例外。它直接打开 `resolveLocalPath` 给出的本地文件，取这个文件的身份与开库属于同一层。开库后用 `statSync` 取设备号与 inode，按文件身份判断两个实例是否打开了同一个库：大小写不敏感的卷上只差大小写的两个路径、指向同一文件的硬链接，按路径字符串比较都认不出来。没有为此给 `StorageService` 增加文件身份字段，因为目前只有这一个消费者。这个文件不在 `overrides[1]` 里整条关掉 `noRestrictedImports`：`biome.json` 为它单独写了一段 override，`node:fs` 用 `allowImportNames` 只放行 `statSync`，其余受限的 `node:*` 照常报错。biome 的 override 会整体替换规则选项，这段 override 因此重抄了 `overrides[0]` 的全部路径，改 `overrides[0]` 时要一并改它。

### 包管理

- **`plugin-package-manager/src/index.ts`** — `node:fs`（`readFileSync` / `rmSync`）+ `node:fs/promises`（`readFile` / `writeFile` / `copyFile` / `stat` / `realpath` / `readlink` / `chmod` / `link` / `rename` / `rm` / `access`）
  插件市场装、卸、更新时在宿主的安装集（`host-paths` 的 `app`）里做的文件操作。目录锁先独占写一个候选文件，再用硬链接独占发布，锁里记着本进程的 pid 命名空间（`/proc/self/ns/pid` 指向的名字）；宿主受理重启后锁留到进程退出，`exit` 事件里只跑得了同步的函数，所以那时用 `readFileSync`、`rmSync` 核对并删掉它；`package.json` 与锁文件的快照保留原始字节、权限位与符号链接指向的真实路径，还原时先写同目录的临时文件再改名换上；更新预检把这几份文件复制进临时目录。Windows 上另外在 Node 所在的目录与 `PATH` 里找 npm 的入口脚本。安装集不在任何存储根里，`StorageService` 也没有硬链接与权限位。npm 本身仍经 `ProcessService.execFile` 启动。只在这个文件里，用行内的 `biome-ignore` 写明理由，不整包放开。

### 会话服务

- **`plugin-session-server/src/approvals.ts`** — `node:fs/promises`（`appendFile` / `mkdir`）+ `node:crypto`（`createHash`）
  审批的审计是只追加的 JSON 行文件，落在 host-paths 给的数据目录 `state/audit/approvals.jsonl`；`StorageService` 没有追加写，整份重写会让每条记录的代价随文件变大。内容哈希要同步算：请求在发起的同一拍里定下去留与排队次序，Web Crypto 的异步摘要会让并行的请求按完成先后乱序。两处都只在这个文件里，用行内的 `biome-ignore` 写明理由，不整包放开。
- **`plugin-session-server/src/files.ts`** — `node:crypto`（`createHmac` / `timingSafeEqual`）
  条目里的文件句柄是 HMAC 签名，条目在拼出的同一拍里就要带上它：实时推送按 `seq` 排序，历史按页同步归并，Web Crypto 的 HMAC 只有异步接口。核验用定长比较。密钥取自全局的 `crypto.getRandomValues`。同样用行内的 `biome-ignore` 写明理由。
- **`plugin-session-server/src/dirs.ts`** — `node:fs/promises`（`realpath` / `readdir`）+ `node:os`（`homedir`）
  列本机文件夹给界面逐层选工作区的目录：要列的是本机任意文件夹，不在存储根里；不给路径时从用户主目录列起。同样用行内的 `biome-ignore` 写明理由。

### 检查点

- **`plugin-checkpoint/src/path-state.ts`** — `node:crypto`（`createHash`）
  回滚前要判文件在这一轮之后改没改过，回合结束时记下内容的 SHA-256。文件经本机文件视图的 `createReadStream` 按流读，Web Crypto 的 `digest` 只收整块数据，大文件不能整份读进内存。用行内的 `biome-ignore` 写明理由。

### 平台适配

- **`plugin-adapter-onebot/src/attachments.ts`** — `node:crypto`（`createHash`）
  超过内联上限的附件分块交给实现端，第一块要带整份的 SHA-256。文件经存储服务按区间逐块读，Web Crypto 的 `digest` 只收整块数据，大文件不能整份读进内存。用行内的 `biome-ignore` 写明理由。

### 媒体

- **`plugin-media/src/cache.ts`** — `node:crypto`（`createHash`）
  描述缓存的键里写内容的 SHA-256。存储地址里的视频按流读着算，不整份读进内存；媒体服务的 `lookupDescription` 是同步的，data URI 的要当场算出。Web Crypto 的 `digest` 只收整块数据、只有异步接口。用行内的 `biome-ignore` 写明理由。

### 触及

- **`plugin-reach`** — `node:fs/promises`（`realpath` / `readlink` / `lstat` / `stat` / `readdir` / `opendir` / `writeFile` / `rename` / `mkdir` / `rm` / `access`）+ `node:os`（`homedir` / `userInfo`）
  它读写的路径不在存储根内（安装集与链接装进来的包、用户主目录、仓库的 `.git`、人给的目录（取真实路径、看是不是目录）、项目里的指令文件），本会话临时区要按 0700 建、按 lstat 不跟随链接清扫，存储服务没有这些能力；存储单元之后，存储服务读写宿主路径时要经触及凭据判，而凭据正是本插件签发的。各处 import 用行内的 `biome-ignore` 写明理由。三张受保护清单按真实路径比较：安装集、用户主目录与经链接装进来的包先取真实路径；仓库的 git 目录从主目录与附加目录往上读 `.git`，走到所在的存储根或数据目录就停；本会话临时区按 0700 建、随会话删、按修改时间清扫；沙箱里 npm 的用户配置是用户主目录 `.npmrc` 去掉 npm 认证键的副本，以随机名独占创建再改名到位，不跟随沙箱换上的符号链接，原处被换成链接、目录这类不是普通文件的先原样改名挪到临时区里的随机名下、随临时区清扫，放不上去时副本不留下。owner 的 login shell 取自 `SHELL`，没有时取操作系统账户登记的（`userInfo`）；本插件经 `ProcessService.execFile` 启动它。

### 系统沙箱

- **`plugin-sandbox-os`** — `node:fs`（`lstatSync` / `readlinkSync` / `renameSync` / `statSync` / `symlinkSync`）+ `node:fs/promises`（`access` / `chmod` / `lstat` / `mkdir` / `open` / `readdir` / `readFile` / `readlink` / `realpath` / `rename` / `rm` / `rmdir` / `stat` / `statfs`）+ `node:net`（`createServer` / `connect`）+ `node:os`（`homedir` / `release` / `tmpdir`）
  读限在根里的沙箱要另放命令运行要用的工具链目录：按命令环境的 PATH 各项取真实路径推出，PATH 里的目录不在存储根里；推的时候不把用户主目录或它的上级整个放出来，要知道主目录在哪。Linux 与 Windows 的沙箱按路径拦，每条命令前后在盘上找受保护的文件（主目录里的也找），命令没经批准新建的改名挪开；Linux 上公网代理经一个 unix socket 转进沙箱自己的网络，Windows 上请求经命名管道交给沙箱组件。起沙箱进程经 `ProcessService.spawn`。

### 内容目录

- **`util-node-content-dirs`** — `node:fs`（`existsSync` / `watch`）+ `node:fs/promises`（`lstat` / `readlink` / `realpath` / `rename` / `stat` / `statfs`）
  读插件包里带的与项目里 `.aalis/` 下的内容目录（技能目录）：列真实子目录、按真实路径限在根内读、递归监听加快照、限在根内删与挪。这些目录不在任何存储根里，存储的监听只认存储地址；写本机文件仍经存储的本机文件视图交触及判定。两处 import 用行内的 `biome-ignore` 写明理由，不整包放开。

### 不跟随链接

- **`util-node-nofollow`** — `node:fs`（`open` / `readlinkSync` / `closeSync` / `existsSync` / `constants`）+ `node:fs/promises`（`lstat` / `open` / `readdir` / `rename` / `rmdir` / `unlink`）
  本机存储、触及、内容目录与系统沙箱按判过的真实路径碰磁盘时，判过之后路径上哪一级被换成链接都不能跟过去。Linux 上要先打开目录、核对，再经 `/proc/self/fd` 进去；macOS 上载入时探内核认不认 `/.nofollow` 前缀。它在存储服务的实现之下，用不了存储服务。import 用行内的 `biome-ignore` 写明理由。

### 终端客户端

- **`@aalis/cli`** — `node:fs/promises`（`readFile`）
  读实例的 WebUI 服务写在数据目录 `run/webui.json` 的地址与 Cookie 串。客户端是另一个进程，连上实例之前没有任何服务可用，只能直接读文件。

### 宿主运行时

- **`@aalis/runtime`** — `node:fs` / `node:fs/promises`（文件日志、`node_modules` 插件加载、配置读写与监听）+ `node:child_process`（`spawn`）+ `node:module`（`createRequire`）+ `node:crypto`（`randomBytes`）+ `node:path` / `node:url`
  独立部署宿主：从 `node_modules` 加载插件、读 YAML 配置、注入存储 / 进程等环境专有件。它本身就是宿主，直接使用 `node:*` 是本职——core 的环境无关红线正是靠它把副作用兜在外层。`randomBytes`（`yaml-file.ts`）为配置文件原子写的临时文件名生成随机段。

> 历史遗留迁移已完成：`plugin-file-reader` 的 sha256 hashId 改 Web Crypto；`plugin-tool-browser` 的 Chrome 安装改走 `ProcessService`。新代码不要再加入直接动态 import `node:fs|crypto|child_process`——如有需要，请按 § 4 流程申报新的例外。

## 4. 增加新例外的流程（仅当你想合入社区 / 让 lint 通过）

1. **先评估**：能否扩展 `StorageService` / `ProcessService` 接口（如为 `ProcessService` 增补 `readExternalFile` 这样的方法）使你的需求落到既有服务里？能就走服务——通常对集成测试和后端切换更友好。
2. 若确实需要新插件直接持有某个 `node:*`：
   - 在本文件 § 3 增加条目，写清「引入的模块 + 必要理由」。
   - 在 `biome.json` `overrides[1].includes` 增加对应路径。
   - 必要时同步更新 `overrides[0]` 中该模块的提示文字（保持错误信息与白名单一致）。
3. CI 通过 = 三处自洽。审阅者据此判断是否真的「必要」。

第三方插件如果不打算合入主仓库，**完全可以在自己的 lint 配置里把 `noRestrictedImports` 关掉**，跳过这套流程。

## 5. 与其它文档的关系

- 架构总览：`docs/architecture.md`「宿主层 vs 核心层」一节。
- StorageService 接口与沙箱说明：`packages/api-storage/src/index.ts` 顶部 JSDoc。
- ProcessService 接口与方法：`packages/api-process/src/index.ts`。
- 插件作者指南：`docs/plugin-author-guide.md` —— 新作者首先建议看的就是本文件。
