# plugin-tool-system — 系统工具集

**包名**：`@aalis/plugin-tool-system`  
**源码**：`packages/plugin-tool-system/src/index.ts`

## 概述

机器交互基础工具集，提供 Shell 命令、文件操作、系统信息和 HTTP 请求等工具。四类工具各有独立的配置开关，但对外只暴露 `system` 一个工具分组（见下文[工具组](#工具组)）。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-tool-system',
  uses: {
    tools: optional(tools),
    logger,
    config,
    network,
    reach,
    sessionManager,
    memory: optional(memory),
    commands: optional(commands),
    storage: optional(storage),
    process: optional(processService),
    sandbox: optional(sandbox),
    authority: optional(authority),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `shell` | object | — | Shell 工具 |
| `shell.enabled` | boolean | `true` | 启用 Shell 工具 |
| `shell.maxOutputSize` | number | `65536` | `exec` 结果里 stdout、stderr 各自最多给这么多字的原文，写明略去多少字的那一句另计；不小于 1 的整数 |
| `file` | object | — | 文件工具 |
| `file.enabled` | boolean | `true` | 启用文件工具 |
| `file.maxReadSize` | number | `1048576` | 最大读取字节，不小于 1 |
| `file.maxSearchBytes` | number | `1048576` | 单次搜索最大扫描字节，不小于 1 |
| `file.maxWriteSize` | number | `10485760` | 最大写入字节，不小于 1（`file_edit`、`file_append` 的原文也不能超过它） |
| `system` | object | — | 系统工具 |
| `system.enabled` | boolean | `true` | 启用系统工具 |
| `http` | object | — | HTTP 工具 |
| `http.enabled` | boolean | `true` | 启用 HTTP 工具 |
| `http.defaultTimeout` | number | `30000` | 默认超时 (ms)，不小于 1000：http_request 的默认超时；http_download 不另设超时，等多久由工具执行器的让出时限管 |
| `http.maxResponseSize` | number | `1048576` | 最大响应字节，不小于 1 |

各工具启用开关的显式值无效时，插件拒绝激活。

## 路径与当前目录

文件工具、`cd` 与 `exec` 的路径是本机的路径：绝对路径，或相对当前目录的路径（`notes/a.md`、`../other`）。当前目录是会话字段 `currentDir`（见 [api-session-manager](../api/api-session-manager.md)），每个会话各一份，落盘；没有设过时是场所的主目录（窗口的文件夹、默认工作区或登记的项目目录）。工具交回与结果里的路径是真实路径。

一次调用先经[触及服务](plugin-reach.md)按这次调用签发凭据（`reach` 必需：没有判定就不碰本机），要碰的全部目标一起交凭据的 `require` 判（读的交读，改的交读与写，移动的两端与删除按整个换掉判；移动两端在一次判定里，要问时只出一张卡），判定经调用上下文的 `approveFor` 交给权限守卫：档位许可的（判定放行的）在范围内、按范围内门槛，要问的由守卫出卡，拒的回原因。判过之后经存储的本机文件视图（`StorageService.local`，见 [api-storage](../api/api-storage.md#本机文件视图)）读写，视图每次操作按凭据再核一次。列目录、目录树与搜索不带出读不得的（读写都要批的 `.env` 等，显示隐藏文件时一样）。

- `cd`：按读那个目录交判定，目标得是目录，过了写会话的当前目录。模型在同一步里连着叫别的时，排在它前面的按旧目录做完它才换，后面的（文件工具、`exec` 等，不论哪种）等它换好才开始，都在新目录里；没换成的，后面的按旧目录做（见 [api-tools](../api/api-tools.md#同一步里的先后)）。会话不在会话表里时（MCP 服务端、工作流的工具节点）写不了，报错。
- `cwd`：回当前目录与场所的主目录；没有本地效果的会话回错误。
- `exec`：在当前目录里执行，参数 `cwd` 同样收绝对路径或相对当前目录的路径；没有本地效果的会话不执行。在哪跑按会话的档位，经 [sandbox 服务](../services/sandbox.md) 的 `prepareCommand`：只读、隔离、工作区档在沙箱里，全机档在本机；沙箱不在或不能用时，每条命令都要问「在沙箱外执行」，批了在本机跑。声明 `sandboxed`：调用可以在 `_approval` 的 `request` 里申请出沙箱（在本机执行，读、写沙箱外的路径，联网，见 [api-tools](../api/api-tools.md#申请参数)），只管这一条命令，随命令一起问。门槛与文件工具相同（普通门槛只有 owner，档位许可的按范围内门槛 0：只读、隔离、工作区档在沙箱里跑，全机档在本机跑），不声明确认；环境取触及凭据给的（见 [plugin-reach](./plugin-reach.md#子进程环境)）。隔离档里的命令照触及的上限跑（时长、每个进程的 CPU、文件夹与单个文件的大小，见 [sandbox 服务](../services/sandbox.md)），自己不设超时。命令没有标准输入（接空设备）：读标准输入的命令（没写文件的 `cat`、`grep`，等人输入的脚本）当即读到头；读到头就退出的监视命令要用它自己一直跑的选项。Windows 上命令交给 `cmd.exe`，输出按 UTF-8 读；`cmd` 一次只执行一行、至多约八千个字符，多行的与更长的不执行，回错误写明改用脚本文件。
- `env_get`：读本进程的环境变量，里面有密钥，读之前按读环境变量交判定，与读那些读写都要批的路径一样：全机档放行，其余档要问，关闭档拒。`names` 与 `pattern` 都没写的直接回错，不交判定。名字里带 key、secret、password、token、credential、auth、private 的（不分大小写），值换成 `[REDACTED]` 字样，不给模型。
- `file_take`：把会话里收到的文件（会话附件，`ref` 写会话里的文件引用）取进本机，写到 `path`（必填，绝对或相对当前目录，一般用原文件名），目标已存在时拒绝、不覆盖，不超过 `file.maxWriteSize`。按一次写交判定（判写进去的位置，读的那一头不算）。文件先过附件判据（见 [media 服务](../services/media.md#附件判据)）：本会话树的与调用所在会话历史里记下的照取；别的会话的只在会话管理读的判定在范围内（判定的 `inRange`），或这一轮的人都是 owner 的账号时才取，取时按普通门槛、要确认（交给守卫的判定不算在范围内，与写的那一项在一张卡上），别的直接拒、不出卡；不在会话附件目录下的谁都取不了。随 `file` 开关登记。

给模型的档位、主目录、附加目录、本会话临时区与当前目录由触及插件经提示词给出（见 [plugin-reach](plugin-reach.md)）。


## 工具组

本插件只向 tools 服务注册**一个**工具分组 `system`（标签「系统工具」），下面四类工具全部落在这一个分组里（看旧版本与恢复文件的 `file_versions`、`file_restore` 由 [plugin-checkpoint](./plugin-checkpoint.md#看旧版本与恢复) 登记，也在这个分组里）：

| 源码模块 | 工具 | 配置开关 |
|---|---|---|
| shell | Shell 命令执行 | `shell.enabled` |
| file | 文件读写操作 | `file.enabled` |
| system | 系统信息查询 | `system.enabled` |
| http | HTTP 请求 | `http.enabled` |

> **shell / file / system / http 是配置开关与源码模块名，不是分组名。** 平台档的 `enabledToolGroups` 只认 `system` 这一个组名：写 `['file']` 匹配不到本插件的任何工具（静默、无告警）；写 `['system']` 则一次放开 exec、file_write、http_request 等全部工具。要按类收窄，用上表的配置开关关掉整类，而不是在平台档里按模块名列；`file_versions` 与 `file_restore` 由 plugin-checkpoint 登记，不随 `file.enabled` 关掉。

## shell 工具：exec 的停止与转后台

shell 工具只有 `exec`。`exec` 声明命令类展示（命令在 `command`，工作目录在 `cwd`，退出码在结果的 `exitCode`，不为 0 时工具卡记为失败、写明退出码），`file_edit`、`file_write`、`file_append` 声明改文件类展示（路径在 `path`；`file_edit` 删的一侧是 `oldText`、加的一侧是 `newText`，另两个只有加的一侧 `content`；起始行在结果的 `editedLines.start`、`writtenLines.start`，`file_write` 的结果写明写进的行 `writtenLines: { start: 1, count }`，行数的算法同 `file_edit` 的 `editedLines`，`file_append` 不写），会话的工具卡与审批卡据此显示命令或差异，见 [api-tools](../api/api-tools.md#展示种类)。

`exec` 声明可转后台（`background`，让出时限用执行器的默认 30 秒），等多久交给 [plugin-tools](plugin-tools.md) 的执行器：在前台等满让出时限还没结束，执行器把这次调用登记成后台任务、先回给模型，命令照常运行，正常结束时向发起它的会话发结束通知；模型可以用执行器补的 `waitSeconds` 改前台等多久，用 `runInBackground` 立即转后台。查看输出、等待与停止用执行器的后台任务工具（`background_list`、`background_output`、`background_wait`、`background_stop`）。参数里没有超时，没有「到时就杀」；不在对话回合里的调用（工作流的工具节点、mcp-server）到让出时限还没结束，由执行器中止并回报已有输出。

Windows 上命令里的程序名不从当前目录里找（`cmd` 自己缺省会先找那里），要跑当前目录里的写 `.\build.bat`：沙箱里的命令写得进工作目录，在那里放一个 `git.bat`，之后批准在本机执行的 `git` 就成了它。

命令要按前台写法给出，不要再加 `&` 或 `nohup`：命令自己放到后台的子进程在 shell 退出之后要么随即被停掉（Linux 与 Windows 的沙箱里），要么不受管理、无法停止，没有结束通知，再写的输出也不收，要留日志就让它写进文件。长驻进程（开发服务器、文件监视）正常运行时不会结束，也就没有结束通知，是否就绪看它的输出。

`exec` 只认执行器给这次调用的中止信号：在前台时随回合中止（WebUI 的停止键、禁言、停机等停下这一轮），转到后台之后随停止、工具撤回登记与执行器停用中止。中止时命令按进程组停掉：POSIX 先 SIGTERM、宽限 2000ms 后 SIGKILL，Windows 立即结束整棵进程树。结果只在命令确实是被信号结束时标为中止，因为这条结果随工具调用落库，下一轮模型看到「已中止」可能把已经生效的命令（如 `git push`）再跑一遍：

| 情形 | 结果 |
|---|---|
| 中止时命令被信号结束 | `aborted: true`、`message: '命令已中止'`，带已收集的输出 |
| 中止前命令已自行退出（包括孙进程占着管道的收尾窗口），或结束时没有终止信号（Windows 下强制结束可能如此） | 按实际退出码与输出回报，另加 `note: '调用已中止'` |
| 启动进程前已中止（含等审批时） | 不执行命令，只返回 `error`、没有退出码，写明没有执行，等审批时中止的写明是回合停下了还是工具撤回了登记 |

没被中止而被信号结束的（被外部结束，或 `process` 的提供者停用、重启时把还在跑的命令收掉），按退出码 `-1` 与已收集的输出回报，另加 `note` 写明信号，如 `'被信号 SIGKILL 结束'`。

中止只打原进程组：命令里主动脱离进程组的后代（`setsid`、以 `detached: true` 启动的子进程等守护化写法）会活下来，Linux 与 Windows 的沙箱里的除外：那里的随命令一起停掉。

### 边跑边写输出

`exec` 在命令运行期间把 stdout 与 stderr 按到达顺序写进执行器给这次调用的输出口（`ToolCallContext.output`，见 [api-tools](../api/api-tools.md#toolcallcontext)）。两路各自流式解码，多字节字符被拆在两次读取之间也不出乱码。推给会话客户端的工具卡、转到后台之后留下输出，都由执行器做（见 [plugin-tools](plugin-tools.md)）。工具结果照旧在命令结束时一次给出、落库、交给模型。stdout 与 stderr 各自最多给 `shell.maxOutputSize` 个字的原文，整份也放得进单条工具结果的上限；超过的给开头与末尾，全文留下、怎么取写在 `hint` 里（见 [plugin-tools 的「留下全文」](plugin-tools.md#留下全文)）。

## http 工具：请求正文、响应与下载

`http_request` 的请求正文有两个参数，只给一个：`body` 是字符串，原样发出，不补任何请求头（fetch 按字符串给 `text/plain;charset=UTF-8`）；`json` 是对象，按 `JSON.stringify` 发出，请求头里没写 `Content-Type`（不分大小写）时补 `application/json`；给的不是对象（字符串、数组、`null`）报错，字符串正文用 `body`。两个都给的报错。响应正文是不是文本按内容判：按服务端声明的 charset（`Content-Type` 的 `charset` 参数，没声明的与认不出的按 UTF-8）解得开、不含 NUL 字节的给出正文（服务端声明的类型不常见也照样给），否则（二进制，或编码与声明的不符）只给「不是 <编码> 文本」与字节数、声明的 `Content-Type`；声明是 `application/json` 的正文美化后给出。`Content-Length` 超过 `http.maxResponseSize` 的不读，取消响应体，不占着连接（没有正文的应答如 HEAD 的，报的是对应 GET 的长度，不算超过）；`http_download` 上游回错误状态时同样取消。`http_request` 交回 `status`（状态码）、`head`（状态说明与响应头，按 JSON 写）与 `body`（正文），超过上限不读的交回 `status`、`error` 与 `head`：状态说明、响应头与正文都由对方服务器写，`head` 与 `body` 各按不可信内容包好（见 [plugin-tools](plugin-tools.md#抓取外部内容的工具套不可信数据边界)）。方法不是 GET、HEAD、OPTIONS 时，请求可能已经发出而没拿到完整应答的（到时、被停、连接中途断开、第一跳答了跳转而之后没去成、读应答时出错、应答超过上限），`error` 后面加「（对方可能已经执行，先查再决定要不要重发）」；第一跳就被出口拒绝、域名解析不了、连接没建立成的与参数不对的没有发出，不加；分不清的按可能已经发出。

两个工具取的网址来自模型或用户，经 [network 服务](../services/network.md)当不可信网址取：按网络出口的出口策略判目标（默认只放行公网地址），走本插件实例的出口。目标被拒时工具回 `error`，写「请求失败：」或「下载失败：」加网络服务的报错，如「请求失败：拒绝访问：<主机> 解析得到 <地址>，不是公网单播地址。」

`http_download` 的保存路径用绝对路径或相对当前目录的路径，下载之前按写与联网交触及的判定（声明 `touches: ['local:write', 'local:network']`），过了经存储的本机文件视图写（进检查点），回写入的真实路径；只限 owner、不声明确认，问不问只看档位与判定（工作区档存在围栏内的不问，存到围栏外与受保护的路径要批；会话的联网设置关着时要批）；`url` 不是完整的 http 或 https 网址的直接回错，不交判定。它声明可转后台：下载只认执行器给这次调用的中止信号，参数里没有超时，等多久同样由执行器的让出时限管；中止时下载停住、不写盘。`http.defaultTimeout` 只给 `http_request`：它另接执行器给这次调用的中止信号（随回合中止），与超时谁先到按谁停。

## file 工具：exclude/include 与 file_search 行为

`file_search` 与 `file_tree` 接受可选参数 `exclude`、`include`（数组，glob 字符串）。

### 默认排除（DEFAULT_EXCLUDE_PATTERNS）

```
**/node_modules/**   **/dist/**     **/build/**      **/out/**
**/.git/**           **/.next/**    **/.nuxt/**      **/.turbo/**
**/.cache/**         **/coverage/** **/.venv/**      **/__pycache__/**
```

调用方传入 `exclude` 时**替换**默认列表（不追加）；`exclude: []` 关闭全部默认，全量搜索。
`include` 仅做**正向白名单**（命中即保留），未指定时所有未被 exclude 的条目都纳入。

### Glob 语义

- `*` 匹配单段内任意字符（不跨 `/`）
- `**/` / `/**` 匹配**零或多层**目录（`node_modules/**` 命中根目录下的 `node_modules/foo.js`）
- `?` 单字符（不跨 `/`）

### 目录级早跳

`walkFiles()` 在递归进入目录前先用 exclude 测试目录路径，命中则整棵子树短路。
对 `node_modules` / `.git` 等大目录是 O(命中即跳)，不会逐文件遍历再丢弃。

`file_search` 的目录搜索边走边扫，不先把整棵树走完：`maxResults` 或 `maxSearchBytes` 用完（或正则匹配的时限用完）就停，后面的目录不再列；用不完时（命中与扫过的字节都不够）照样走完整棵树。

### 停下

`file_search` 与 `file_tree` 理会这次调用的中止信号：`file_search` 目录遍历每进一层、逐文件扫描每扫一个文件之前、扫一个文件时每一行之前，`file_tree` 每列一个目录之前，都看一眼，停下即返回错误，不再往下走；`file_move` 移到命令不经批准写不了的位置时里面的文件要各另写一份，这时停下，整个放回原处，返回错误。

`file_search` 的目录搜索在一次调用里按真实路径记下走过的目录，同一个目录只走一次：指回上层的链接不让遍历成环，指到目录里别处的链接不让同一批文件扫两遍。`file_tree` 同样按真实路径只展开一次：指向已经列过的目录的链接照样列出名字，不往下展开，结果不随链接数成指数涨。命名管道、设备等不是普通文件的不读（本机文件视图拒读），算作读不出的文件（`skippedFiles`）；直接搜或读这样的路径回错误。

### 截断提示

`file_search` 结果默认 50 条，最多 200 条（`maxResults`）；超出时 `advice` 字段会建议缩小搜索范围或追加 `include`。

`file_tree` 至多列 500 项（目录与文件合计，按遍历序）：列满了就停，后面的目录不再列，结果带 `truncated: true` 与 `advice`（写明只列了前 500 项，建议用更深一层的 `path`、更小的 `maxDepth`，或用 `pattern`、`exclude` 缩小范围）；`summary` 里的目录数与文件数是列出的。没有截断时不带这两项。

`file_list` 按 `limit`（缺省 50）与 `offset` 分页。一页放不进单条工具结果的上限（调用上下文的 `resultMaxTokens`，由模型窗口算出）时少给几条，至少一条；后面还有时结果带 `next_offset`，是下一页的 `offset`。

目录模式下读不出来的文件（权限不足、枚举之后被删）不计入命中，但也不会被静默跳过：返回体带
`skippedFiles` 计数，`advice` 里明确提示「不要据此断言找不到」。这样的文件一行没扫，不提示的话结果照常给出
`matchCount` 且 `truncated` 为 `false`，模型会把这个「非截断」的信号当成「不存在」。

### 单行字节上限

按行读取的工具（`file_read` 的行范围、`file_search`）对**单行**另有字节上限：`file_read` 取 `file.maxReadSize`，
`file_search` 取这次调用的 `maxSearchBytes`（不随扫描预算的余量变小）。超上限的行按字节截断，余下部分丢弃到下一个换行：
`file_read` 交付截断后的开头，`file_search` 只搜开头。这样的一行字节数够上扫描预算，`file_search` 扫到它就停下，结果里写明是
哪一行（目录模式是 `cutFile` 与 `cutLine`，文件模式是 `cutLine`），`advice` 说明这一行后面没有搜、用 `exec` 或 `file_read` 查。
无换行的大文件（单行 JSON、压缩产物）因此不会被整行载入内存——否则预算判定发生在整行已成型
之后，上限形同虚设，而超过 V8 单字符串上限时抛出的 `RangeError` 是从流的 `data` 事件栈上同步
抛出的，工具侧的 try/catch 接不住，会一路逃到宿主的未捕获异常处理器把进程打掉。

### 目录模式的续搜协议

目录搜索的预算（`maxResults` / `maxSearchBytes`）与正则匹配的时限（见下一节）跨文件累加，用完即 `truncated: true`。此时结果里一定带 `nextStartFile`（相对所搜目录的文件路径）与 `nextStartLine`：下一次调用传**同一个 `path`** 加这两个值，并把本次的 `pattern` / `isRegex` / `ignoreCase` / `exclude` / `include` **原样重传**，就从断点原地接着走、接着扫，不遗漏；断点之前的目录不再列。断点之前走过哪些目录续搜时不再记得：断点之后经链接指到断点之前已经走过的目录的，那批文件这一次照样走、照样扫（同一次调用里不会）。除此之外不重复。这几个参数任一不同则断点失效：文件集或匹配规则一变，断点指向的位置就不再是同一个（漏传 `isRegex` 会静默按字面量少命中，漏传 `exclude` 则断点文件可能已被排除，直接报 `startFile` 未找到）。

- `startFile`：从这个文件开始扫，遍历序（目录优先、字典序、与 `walkFiles` 同源）在它之前的文件整体跳过：按它的各段逐层直接找到它，排在它之前的项不列、不走；只在目录搜索生效，不在该目录下（不在了、被排除了、是目录）时直接报错而非静默从头重扫
- `startLine`：文件模式下是文件内起始行；目录模式下须与 `startFile` 同传，表示在 `startFile` 内的起始行，其余文件一律整篇扫

断点的取法：

| 耗尽方式 | `nextStartFile` | `nextStartLine` |
| --- | --- | --- |
| `maxResults` 用完 | 停下的那个文件 | 最后一条命中行 + 1 |
| `maxSearchBytes` 用完 | 停下的那个文件 | 最后扫描行 + 1 |
| 正则匹配的时限用完 | 停下的那个文件 | 正在匹配的那一行（这一行没有搜） |

断点只有这三种：预算或时限一用完，停在哪个文件就从那个文件续，不存在「从下一个文件第 1 行开始」的情形。预算正好在某文件最后一行用完时，`nextStartLine` 会越过该文件末尾：下次续搜只是多开一次空文件，命中集不受影响。

### 正则匹配的时限

一次 `file_search` 里匹配总共最多 1 秒，各文件共用。V8 的正则在主上下文里同步回溯，超时与中止信号都打不断，`(a+)+$`、对一行长文本的 `.*foo.*bar` 这类写法能把整个进程冻住；所以匹配放在一个专用的 `node:vm` 上下文里按批（一批至多 256 行）跑，带时限，到时连正在回溯的那一次一起打断。时限用完就停下：`truncated: true`，断点落在正在匹配的那一行，`advice` 写明停在哪一行、这个正则在那附近太慢，换简单的写法或用 `isRegex: false`；同一个正则照断点也能接着搜。模式的写法不另做检查，能编译的正则都照常跑，编译不了的直接回错，不交判定。`isRegex: false` 时模式按**字面量**转义后走同一条路。

## file 工具：同时改同一个文件

模型在同一步里叫的几次由工具服务按叫的先后做（见 [api-tools](../api/api-tools.md#同一步里的先后)）：先写后追加的两段都在，先写后编辑的编辑得到，先写脚本再用 `exec` 跑的跑得到，先下载再读的读得到。只读的声明了 `parallel`，连着的几次同时做：`file_read`、`file_list`、`file_info`、`file_search`、`file_tree`、`cwd`、`system_info`、`system_time`、`env_get`，与 `http_request` 的 GET、HEAD、OPTIONS。改动与命令一次一个，几次下载、几条 `exec` 因此一个接一个；要同时跑的带 `runInBackground` 转到后台。

别的会话同时来改同一个文件的，由本机文件视图排队（见 [api-storage](../api/api-storage.md#本机文件视图)），`file_edit` 与 `file_append` 的读原文、改、写回当一件事做：两次改同一个文件不会各读到同一份原文、后写的盖掉先写的，编辑目录里的文件时目录也不会在中间被移走。

`file_append` 读原文失败时不当成空文件：**只有「文件不存在」（`ENOENT`）才走创建**，那里其实已经有文件的（读的那一刻它的目录刚好被挪开）报目标已存在、不盖掉；读原文的其余错误（权限、瞬时 IO 错）一律原样返回错误——否则整篇写回会把原文静默截断成只剩追加的部分。宁可这次追加失败，也不拿空串当原文。

`file_append` 按字节把内容接在原文后面，原文不解码，什么编码都原样保留；`file_edit` 按文本改，原文不是合法的 UTF-8 时拒绝（「文件不是 UTF-8 编码，不能按文本编辑；整份重写用 file_write」），不解码再编码改坏没动的字节。

`file_edit`、`file_append` 的原文读到超过 `file.maxWriteSize` 就停下、拒绝：写回的整份内容受它管，原文超过时追加必然超过、编辑只有删掉大段才不超。`file_read` 整份读时超过 `file.maxReadSize` 的不读；判过大小之后文件变大的，读到超过上限就停下，同样按过大回。

## 指令

- `/tools` — 列出本插件开着的工具组（shell / file / system / http 里开关开着的）。storage、process、sandbox 是可选依赖，开着的组不论它们在不在都登记，调用时打到那一刻选中的提供者：晚于本插件上线、中途换一家都接得上，换代不打断在跑的命令；调用那一刻它们不在，用到它们的工具（文件工具、`cd` 与 `http_download` 要 storage，`exec` 在本机执行时要 process）报服务不可用，sandbox 不在时 `exec` 按沙箱不能用处理（要问在沙箱外执行）
- `/diff` — 看会话当前目录的 git 工作树，门槛只有 owner、不确认（`{ level: 'owner', confirm: false }`）。碰本机，同 `exec` 先经判定：用这条指令的身份经触及签发凭据，交 api-sandbox 的 `prepareCommand`，再在凭据的当前目录依次跑 `git status --short`、`git diff --cached`、`git diff`（不着色、不分页，按档位在沙箱里或本机），合成一份纯文本：头一行写目录，各段写成 `$ 命令` 加它的输出，git 的输出超过 400 行只列前 400 行、写明其余几行没有列出。某一条失败（如不是 git 仓库）照它的输出回，后面的不再跑；起不了 git（没装、不在命令的 PATH 里或当前目录不在了）时写明。判定拒的（关闭档、「要人批时」是直接拒绝）回它的原因。判定要问的（如没有可用的沙箱、要在本机执行）经 `argv.session.confirm` 当面问发指令的人，只问 owner 本人：问句写要问的各项，确认了才执行；问不到（注入的指令）或发指令的不是 owner（owner 在权限覆盖里调低了门槛）时不问，由判定直接拒。authority 是可选依赖，缺席时没有人是 owner。它看的是项目自己的 git：命令（如 `exec`）做的改动检查点不记、不能回滚，只能这样看
