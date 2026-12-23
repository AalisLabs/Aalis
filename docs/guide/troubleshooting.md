# 安装与启动排障

> 无法安装、无法启动、无法登录时按这一页查。脚手架与插件市场的报错里写的「安装排障」就是这一页。
> 实例已启动、某些插件未启动（「需要处理」里的失败、缺服务、待配置）怎么看，见[第一次运行](./first-run.md#开始使用与需要处理)。

## 先看哪里

| 在哪 | 有什么 |
|---|---|
| 脚手架或插件市场的报错 | `npm install` 失败时认出的原因与修法，各类见下文「`npm install` 失败」 |
| npm 的完整日志 | 脚手架报错里「npm 的完整日志：」那一行给出路径（在 npm 缓存目录的 `_logs/` 下，npm 打印了日志位置时才有这一行）；经插件市场安装时，npm 的整段输出记在 Aalis 的日志里（`npm install … 失败:` 那一行） |
| `data/logs/latest.log` | Aalis 的完整日志。跑实例的终端里照常滚动，WebUI 在「运行状况」的日志标签。写不进去时（磁盘满、目录被删）宿主记一条 error（`日志文件 … 写不进去（错误码）`），跑实例的终端与 WebUI 的日志页照常看得到；同一种失败只提示一次 |
| `/doctor` | 失败与缺服务（无法启动）的插件逐个写原因与修法，以及各插件登记的检查项（如识图 `service/media.vision`、Ollama Embedding 的 `service/embedding.ollama`）。在 WebUI 或终端客户端的聊天里输入 |

## Node 版本

Aalis 要 Node.js 24.15.0 起。`npm create aalis` 一开头检查版本，不够就退出并给出升级步骤的地址；已有项目在旧 Node 上运行时，`/doctor` 的 `env.node` 报 error，Node 22.16 之前或 23.x 上 SQLite 记忆还会激活失败，报错写明当前版本。升级步骤见[第一次运行的「升级 Node」](./first-run.md#upgrade-node)。

## `npm install` 失败

`npm create aalis` 装依赖失败时，按 npm 的报错认出下面几类，写明原因、修法、重试命令与 npm 日志的位置；认不出的写「原因见上面 npm 的报错」。它问完安装界面的语言与项目目录名之后下载模板包（给了 `--yes` 或 `--tier` 时一开头就下载），下载失败时认同样几类，写明是哪一类原因，2 分钟还没下载完的写明没有下载完，重试时重新运行刚才的命令，要换一个源就加 `--registry <源地址>`。插件市场的安装、更新与卸载认同样几类，回执里只写原因与修法；npm 装、卸与更新前的预检 10 分钟还没做完，或查包 2 分钟还没查完的，停掉它，回执写「等了 N 分钟还没做完，已停下」，修法同下面的「网络与源」。

### 网络与源

报错含 `ENOTFOUND`、`ETIMEDOUT`、`ECONNRESET`、`ECONNREFUSED`、`EAI_AGAIN`、`EIDLETIMEOUT`（源回到一半停住，npm 等到超时）或 `network timeout at:`（npm 等到超时也没等到源回应，错误码写的是 `FETCH_ERROR`）：连不上 npm 源。插件市场的回执写「等了 N 分钟还没做完，已停下」时也先按这里查：源收下请求却不回应时，npm 按缺省设置要等约 16 分钟才报错，市场的时限先到。检查网络与代理设置后重试；默认源不通时换一个能访问的源，再重新安装：

```bash
npm config set registry <源地址>
npm install
```

`npm config get registry` 查看当前用的源。脚手架查插件版本与插件市场检索默认用官方源，与 `npm install` 用的源分开（脚手架下载模板包时，没给 `--registry` 就与 `npm install` 用同一个源）：脚手架用 `--registry <源地址>` 指定，市场检索在 WebUI 服务端的 `marketplaceRegistry` 里改（不少镜像不支持检索接口，检索不到时市场只列已装的包，并在页面上写明）。

### 源上没有这个包或版本

报错含 `E404` 或 `ETARGET`：源上找不到这个包，或没有要的那个版本。核对包名与版本；用的是镜像源时，刚发布的版本可能还没同步过来，稍后重试或临时换回官方源。

### 没有写入权限

报错含 `EACCES`：npm 没有权限写项目目录、npm 缓存或全局目录。不要用 `sudo` 重试，那样装出来的文件归 root 所有，之后的每次安装都会撞上同样的错。把目录改回当前用户所有：

```bash
npm config get cache                 # npm 缓存目录
sudo chown -R "$(whoami)" <目录>      # 项目目录或上面查到的缓存目录
```

报的是全局目录时，改用 nvm 装的 Node（全局目录在用户主目录下），或执行 `npm config set prefix ~/.npm-global` 把全局目录挪到用户主目录。经插件市场安装时，「当前用户」是运行 Aalis 的那个用户。

### 文件正被占用

报错含 `EPERM` 或 `EBUSY`，多在 Windows 上：npm 要换掉、删掉的文件正被别的程序占着，或者没有权限改。运行中的 Aalis 会一直占着它加载的原生模块（如 LanceDB 的 `.node` 文件），Aalis 不退出就换不掉。先停下 Aalis，打开终端，在项目目录里执行：

```bash
npm install <包名>@<版本>       # 装或更新，版本写市场里选的那一个
npm uninstall <包名>            # 卸载
```

再启动 Aalis。`npm create aalis` 时遇到的，关掉占着它的程序再重试。还不行就看杀毒软件或编辑器是不是占着报错里写的那个文件；项目放在 `C:\Program Files` 这类要管理员权限的目录里时，挪到自己的目录下。

插件市场一直提示「另一个实例正在改这个安装目录」，而确实没有别的 Aalis 在用这个目录时，是上次留下的锁（装到一半被强行结束）：删掉提示里写的那个文件再试。

### 磁盘空间不够

报错含 `ENOSPC`：腾出空间后重试。npm 缓存可以用 `npm cache clean --force` 清掉。

### 平台不支持

报错含 `EBADPLATFORM`：某个依赖不支持这台机器的系统或 CPU 架构，报错里写着是哪个包。`npm ls <包名>` 查是哪个插件带进来的；建项目时加 `--advanced` 重新生成，换掉那个插件。经插件市场安装时，这个插件在这台机器上无法安装。

### 依赖版本冲突

报错含 `ERESOLVE`：npm 解不开依赖版本。新生成的项目里不该出现，请把 npm 的日志附进[问题报告](https://github.com/AalisLabs/Aalis/issues)。

经插件市场安装时是 peer 依赖冲突，回执逐条列出谁要哪个版本。多半是插件要的 `@aalis/core` 与实例里装的不相容：先在市场里更新内核与相关插件，或换一个支持当前内核版本的插件版本。市场安装不沿用项目 `.npmrc` 里的 `legacy-peer-deps`，冲突不会被放过去。

### 下载浏览器失败

用到浏览器的插件（浏览器工具、绘图）装的时候要下载 Chrome，下载不下来时报 `Failed to set up chrome`。设好镜像地址后重新安装：

```bash
PUPPETEER_CHROME_DOWNLOAD_BASE_URL=<镜像地址> \
PUPPETEER_CHROME_HEADLESS_SHELL_DOWNLOAD_BASE_URL=<镜像地址> \
npm install
```

也可以先不装这些插件：从 `package.json` 的 `dependencies` 删掉它们再 `npm install`（`npm ls puppeteer` 查是哪几个）。经插件市场安装时，把这两个环境变量设进启动 Aalis 的环境，重新启动 Aalis 后再装（应用内的重启沿用原来的环境变量）。

### 原生模块编译失败

报错含 `gyp ERR!`、`node-gyp` 或 `prebuild-install`：某个依赖没有这个平台的预编译件，要在本机编译，而本机缺 C/C++ 编译工具。装上编译工具后重试：

| 系统 | 装什么 |
|---|---|
| macOS | `xcode-select --install` |
| Linux | `build-essential` 与 `python3`（按发行版的包名） |
| Windows | Visual Studio 的「使用 C++ 的桌面开发」 |

或者建项目时加 `--advanced`，换掉用到这个依赖的插件（`npm ls <包名>` 查是哪个）。默认装的插件都不需要编译。

## Intel Mac 与 LanceDB

LanceDB 向量库只有 macOS（Apple 芯片）、Linux（x64、arm64）与 Windows（x64、arm64）的预编译件，Intel Mac 上无法安装。`npm create aalis` 在这样的机器上不列 LanceDB，full 档也不装它；语义记忆用 Flat 向量库（零依赖，脚手架的默认）。已经装了 LanceDB 的项目在 Intel Mac 上换成 Flat：

```bash
npm uninstall @aalis/plugin-vectorstore-lancedb
npm install @aalis/plugin-vectorstore-flat
```

两个向量库的数据不通用，换了之后语义记忆从空开始积累。

## WebUI 打不开：端口被占

WebUI 默认监听 `127.0.0.1:3000`。端口被别的程序占着时，WebUI 无法启动、其余功能照常，日志里有一行：

```text
WebUI 监听 127.0.0.1:3000 失败: listen EADDRINUSE: address already in use 127.0.0.1:3000；WebUI 不可用，其余功能照常运行
```

查是谁占着：macOS 与 Linux 执行 `lsof -nP -iTCP:3000 -sTCP:LISTEN`，Windows 执行 `netstat -ano | findstr :3000`。停掉那个程序，或给 WebUI 换一个端口，写进 `data/aalis.config.yaml`：

```yaml
plugins:
  "@aalis/plugin-webui-server":
    port: 3001
```

保存后宿主热重载配置，WebUI 按新端口监听。另一个 Aalis 实例（用另一个数据目录）同样会占端口，两个实例要各用各的端口。

## WebUI 一直不出现：有插件停在初始化

WebUI 的监听、聊天平台的连接、定时任务与工作流的定时触发，都在各自的插件激活时就开始，不等别的插件。一个插件的初始化一直不返回（等一个连不上的外部服务、下载卡住）时，只有 required 它发布的服务的插件跟着等：比如提供存储的插件停在初始化，WebUI 就一直不起（登录口令存在存储里）；进程照常在跑，日志照常写在跑实例的终端里；完整日志在数据目录的 `logs/latest.log`。初始化满 30 秒还没返回的插件，宿主在日志里记一条 warn 点出它（`插件 "<名字>" 的初始化过了 30 秒还没返回，仍在等`），照这个名字去查它在等什么。

修好它等的东西，或者先停用它：把它的名字写进 `data/aalis.config.yaml` 顶层的 `disabledPlugins`，再重启。

```yaml
disabledPlugins:
  - "<插件名>"
```

## 停用、重载或卸载一个插件一直不返回

这类动作要等插件关完才返回。插件的清理一直不返回（等一个断不开的连接、等一轮做不完的工作）时，它一直显示「正在关」，这次动作也一直等着，别的插件照常运行。正在关满 30 秒的插件，宿主在日志里记一条 warn 点出它（`插件 "<名字>" 的关闭过了 30 秒还没做完：…`），冒号后面写明它在等谁（对方还没关完，或还没交还挂在它服务上的跟随），或是它自己的初始化、撤回或清理没返回。停机期间不记这一条：到停机等待的上限时，宿主把还没关完的一并点出。

## 登录口令在哪

WebUI 要用登录口令登录。一键登录的链接写在数据目录的 `state/webui/access.txt`（脚手架生成的项目里是 `data/state/webui/access.txt`），启动日志里「登录口令已写入」那一行给出它的完整路径；日志本身不打印登录口令。把文件里「一键登录」那一行的链接粘进浏览器，或在登录页粘贴「登录口令」那一行的值。

- 默认的 `tokenMode: persist` 把登录口令存在 `state/webui/token`，重启沿用；要换一个新的，在设置「系统」的「登录口令」里换新，或删掉这个文件后重启。
- `ephemeral` 每次启动换一个新的，只写在 `access.txt` 里。
- `fixed` 用配置项 `fixedToken`（至少 32 个字符）；它是密钥字段，启动后值存在数据目录的 `secrets.yaml` 里（配置文件里是引用），`access.txt` 里同样写着。
- `access.txt` 写不进去时，日志写「登录口令未能写入」：修好数据目录 `state/webui/` 的写权限后重启；或改用 `fixed`，在 `fixedToken` 里填一个登录口令，用它登录。
- WebUI 必需存储：没有提供 storage 的插件在跑时它不启动，不监听、也不写 `access.txt`。在管理界面里停用存储插件会让管理界面一起停下，这时要改配置文件把存储插件启用回来再启动。

持有登录口令的人等同 owner。对外暴露之前先读 [plugin-webui-server 的「登录身份与权限」](../plugins/plugin-webui-server.md)。

## 终端客户端连不上

[终端客户端](./terminal.md)（create-aalis 建的项目用 `npm run aalis`，仓库里的部署用 `pnpm aalis`）写「… is not running on <数据目录>: there is no <运行文件>」或「Cannot connect to ws://…/session: …」时，按这几样查：

- **实例在跑吗**：它只连正在跑的实例，先在另一个终端 `npm start`（仓库里 `pnpm start`）。
- **数据目录对吗**：它按与宿主相同的规则定数据目录，实例是带 `--profile` 或 `--data`（或对应的环境变量）起的，它也要带同样的。连上之后帮助页（`Ctrl+G`）的「连接」一节写着地址与数据目录。
- **WebUI 服务开着吗**：它经 WebUI 服务连接，地址与登录用的 Cookie 读自数据目录的 `run/webui.json`，由 WebUI 服务开始监听后写下。WebUI 服务没装、停用了或还没起来（见上文「WebUI 一直不出现」）时没有这个文件。
- **运行文件是之前留下的**：实例没走完停机就退出（崩溃、被强行结束）时来不及删它，里面的地址已经没人监听；重新启动实例会写新的。

## 卸载之后留下的配置段

`npm uninstall` 一个插件、或在插件市场里卸载（默认不勾「同时删除配置」）之后，它在 `aalis.config.yaml` 里的配置段与引用的密钥都留着，重新装上就按原来的配置启动。

WebUI「插件」区的插件树底下，「没有装载的插件留下的配置」一组列出此刻没有装载的插件的配置段，带只有它引用的密钥数；删一段，连同它的停用标记与只有它引用的密钥一起删掉。由别的插件接上的插件（如数据目录里自装的插件）在接上之前也列在这里，那个插件没起来时一直列着，这时别删。在插件市场卸载时勾上「同时删除配置（含 N 个密钥）」，宿主同样删掉配置段与只有它用的密钥。

不用 WebUI 时手改文件：删 `data/aalis.config.yaml` 里 `plugins` 下的那一段；段里写成 `{ $secret: "<键>" }` 的密钥值在 `data/secrets.yaml` 里，没有别的段引用同一个键时一并删掉（手改文件不会触发宿主清理没人引用的密钥）。
