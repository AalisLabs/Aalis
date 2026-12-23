# 脚手架上手指南（Scaffolding）

> 受众：第一次接触 Aalis，想**搭建一个可运行的机器人实例**，或**编写一个可安装的插件**的人。
> 本文讲两个脚手架各自的用途、运行哪条命令、问什么、生成了什么、有哪些约定、下一步往哪走。
>
> 相关源码：`packages/create-aalis/src/cli.ts`（建项目）、`packages/template/src/`（建项目的模板：各问的选项、装哪些插件、生成的文件）、`packages/create-aalis-plugin/src/cli.ts`（建插件）。
> 两个脚手架都用 `@aalis/schema-i18n` 提供终端文字的字典。项目脚手架还用 `@aalis/util-dep-spec` 比较依赖版本。

---

## 两个脚手架，两件事

Aalis 提供两个互不相干的脚手架，先确认你需要哪个：

| 命令 | 产出 | 何时用 | 入口源码 |
|---|---|---|---|
| `npm create aalis` | 一个**可运行的独立项目**（机器人实例） | 你要部署 / 跑一个自己的 Aalis bot | `create-aalis/src/cli.ts` |
| `npm create aalis-plugin` | 一个**插件骨架包**（npm 包） | 你要给 Aalis 写并发布一个扩展插件 | `create-aalis-plugin/src/cli.ts` |

心智模型：
- **项目** = 一个数据目录 `data/`（主配置 `aalis.config.yaml`，密钥字段只放引用；密钥文件 `secrets.yaml`；另有数据与日志）+ 一行 `start()` + 若干装进 `node_modules` 的 `@aalis/plugin-*`。运行时从项目 `package.json` 的依赖里发现并加载这些插件。
- **插件** = 一个默认导出 `definePlugin({ name, uses, apply })` 产物的 npm 包（`create-aalis-plugin` 生成 `src/index.ts`），被某个项目装进去后由 runtime 发现、交给 core 注册。

两个脚手架都不写 `workspace:`（产物不在 Aalis 仓库里，外部无法安装），依赖版本按生成时源上的最新版写，但写法不同：项目的根依赖写 `^<最新版>`（最新版是预发布版时写确切的版本号），它是终端用户项目的锁定点，跨次版本升级走插件市场的「更新」（带预检与回滚）；插件的依赖写 `>=<最新版> <1.0.0`，它会发布出去被别人装，规则见 [第三方插件开发者指南](./third-party-plugin.md#_5-1-类型从哪里-import-依赖怎么归类)。

两个脚手架遇到未知选项都会写明选项名，以退出码 1 结束。提问期间按 `Ctrl+C`，两个脚手架都会取消创建，以退出码 130 结束，不打印错误，也不生成文件。

---

## 一、`npm create aalis` —— 创建一个机器人项目

### Quickstart

> 前提：Node.js 24.15.0 起（与 CI 一致）。版本不够时脚手架一开头就退出，写明需要的版本、当前版本，并指向 [第一次运行](./first-run.md#upgrade-node) 里的升级步骤。

```bash
# 交互式：问对话模型、接入平台、要不要长期语义记忆，建好后自动 npm install
npm create aalis@latest my-bot

# 另问模板档、记忆后端、embedding 与向量库
npm create aalis@latest my-bot -- --advanced

# 非交互：上面几问全取默认（适合 CI / 管道 / 快速起步）
npm create aalis@latest my-bot -- --yes

# 按某一档的默认装、跳过安装
npm create aalis@latest my-bot -- --tier minimal --no-install

# 指定 Aalis 的语言列表（安装界面也按它显示），不问两步语言
npm create aalis@latest my-bot -- --yes --lang zh-CN,en

# 模板与各包装 beta、rc 与正式版里最新的
npm create aalis@latest my-bot -- --yes --channel beta

# 服务器与容器：WebUI 监听给的地址，启动时不打开浏览器
npm create aalis@latest my-bot -- --yes --webui-host 0.0.0.0
```

> 注意 `--` 分隔符：`npm create` 后给脚手架的 flag 必须放在 `--` 之后，否则会被 npm 自身解析、传不到脚手架。
>
> 显式写 `@latest`：不带版本时 `npm create` 会直接复用 `~/.npm/_npx/` 里已缓存的旧版 `create-aalis` 而不检查更新；
> 0.4 之前的版本经 `.bin` 软链调用时会静默退出（exit 0、无输出、不生成任何文件）。

运行后：

```bash
cd my-bot
npm start
```

### 交互式提问

没有 `--yes` / `--tier` 且终端是 TTY 时逐项提问（非 TTY 环境提前退出，写明改用 `--yes` 或 `--tier` 的写法）。输入有误时，脚手架说明原因后重问。两问之间、下载模板包与等待插件目录时也能按 `Ctrl+C` 取消创建。

终端里的文字有中文与英文两种。脚手架一开头识别一次系统语言（Node 的 Intl 默认 locale，跟 `LANG`），没给 `--lang` 时第一问是**安装界面的语言**：只在中文、英文里选，识别结果预选，回车即可；识别到的是别的语言或认不出时预选英文。之后的提问与提示按选的语言显示，生成的 README、配置里的注释、`package.json` 的描述与入口的注释也按它写。

接着默认流程问四件事，第一件之后先[下载模板包](#下载模板包)：

1. **项目目录名**：默认 `my-aalis-bot`，必须是合法 npm 包名（全小写、无空格、不以 `.`/`_` 开头等）。目录已存在且非空时退出，加 `--force` 覆盖写入（对着已有项目会把配置与密钥文件写回初始，见下表）。
2. **对话模型**（单选）：DeepSeek、OpenAI、Claude、Ollama（本机运行，零 key）。探到本机的 Ollama 时默认 Ollama，否则默认 DeepSeek。多装几个对话模型以后在插件市场装。
3. **接入平台**（多选）：WebUI 管理界面、OneBot（QQ 等），默认 WebUI。选了 WebUI 自动带上前端与安装引擎（见下文「伴生依赖」），不选就不装。
4. **要长期语义记忆吗**（是或否）：按意思找回很久以前聊过的内容，要一个 embedding 模型。探到 Ollama 时默认「要」，否则默认「不要」。答「要」会装向量记忆、一个 embedding 提供者与 Flat 向量库：有 Ollama 可用（探到了，或对话模型选了 Ollama）时用 Ollama Embedding，否则用 OpenAI Embedding。这一组由哪些插件组成见[记忆由哪些插件组成](./memory.md)。

只问装哪些插件，不问密钥与地址：要密钥的插件在生成的配置里留空项，结尾的「下一步」逐个点名；密钥、接口地址、模型名这类设置启动后在 WebUI 插件区填，不装 WebUI 的改配置文件（见下文「配置约定」）。

选项序号用逗号或空格分隔（`1,2` 与 `1 2` 一样），直接回车取默认。只输入逗号或逗号夹空格时，脚手架会重新提问。

这批插件里有 `@aalis/plugin-i18n`（`minimal` 起各档都有）时，最后一问排 **Aalis 的语言列表**（写进它的配置，见下文「配置约定」）：列出这批插件提供的全部语言，默认顺序是识别到的系统语言（有插件提供时）、安装界面的语言、其余；按优先顺序输入序号，输入的排在前面，没输入的照原顺序接在后面（只排序不删除），回车用默认顺序，排好后显示整条列表再确认。`bare` 档没有这个插件，只问安装界面的语言。

没给 `--lang`、而识别到的系统语言没有任何插件提供时（第一方插件提供中文与英文），交互模式在问完上面几件事之后去源上找语言包：按关键词 `aalis-lang-<小写的完整标签>` 检索，没有再按基础语言（如 `ja-JP` 先找 `aalis-lang-ja-jp`，再找 `aalis-lang-ja`），只收确实带这个关键词的包，找到时问要不要一起装（默认不装），装的包写进依赖、它的语言排在默认顺序的第一位。检索用同一个 `--registry`；连不上源时写明没能检索；没找到时，源是官方源就只说没有，别的源另提示它可能不支持检索、可以加 `--registry https://registry.npmjs.org` 重试。最终还是没有插件提供时提示一句「没有插件提供这种语言」，列表里不写它。非交互时不检索，只提示。

**`--advanced`** 在项目名之后先问**模板档**，选了 `minimal` 或 `standard` 再接着问上面的对话模型与平台，另问**记忆后端**（SQLite、内存、MongoDB、明文文件，默认 SQLite）；`standard` 档答「要」语义记忆时，再问 **Embedding 提供者**（单选，默认同上）与**向量库**（Flat 或 LanceDB，默认 Flat）。没有 LanceDB 预编译件的平台（如 Intel Mac）不列 LanceDB。

| 档 | 装什么 |
|---|---|
| `bare` | 只装 `@aalis/core` + `@aalis/runtime`（完全自定义起点） |
| `minimal` | 最简对话实例：事件、钩子、贡献点、多语言、本地存储与进程、网络出口、网关、指令、流控、agent、工具、提示词预算、权限、会话管理、会话设置、会话服务（会话协议与审批）、消息归档、跨会话历史（`MINIMAL_BASE`），加所选的对话模型、平台与记忆后端 |
| `standard` | 默认流程装的就是这一档：minimal 加人设系统、记忆摘要、用户事实档案、人物关系图、文件读取、系统工具、触及（给本地工具签发读写与执行的凭据）、OS 沙箱（隔离执行的后端）、搜索工具（工具多时按需检索）、多模态媒体识别、定时任务与 Cron 调度引擎、触发策略、任务计划、回滚检查点、技能系统、用户技能（数据目录与项目里的技能，带写技能的工具）、用户工具（数据目录与项目里 tool.yaml 写的命令工具，带写工具的工具）、数据目录插件（`@aalis/plugin-custom-plugins`）、子代理与工作流、会话工具、系统诊断、MCP 客户端、聊天审批（`STANDARD_EXTRA`；聊天审批在没选 IM 平台时不接入），语义记忆按那一问装。不含联网搜索，需要时在插件市场装 |
| `full` | 实时查 npm 上全部已发布的官方插件（含联网搜索）；脚手架按不同包名计数。检索失败、响应损坏，或未达到源声明的总数就遇到没有新包名的一页时，脚手架使用模板包里的离线清单。`--registry` 指向的源不支持检索、查回 0 个官方插件时（镜像源多是这样），只装 standard 档的插件与各问的全部选项，并提示加 `--registry https://registry.npmjs.org` 重试。没有 LanceDB 预编译件的平台不装 LanceDB |

`minimal` 起各档都包含 `@aalis/plugin-events`、`@aalis/plugin-hooks` 与 `@aalis/plugin-contributions`：事件、钩子与贡献点由这三个插件提供，网关、agent、指令等都依赖它们，缺了会停在 pending。`bare` 档不含，在其上自行加装这类插件时要一并装上。`full` 档要下载浏览器（浏览器工具与绘图插件），装得慢，也更可能遇到下载失败，见[安装与启动排障](./troubleshooting.md#下载浏览器失败)。

### 下载模板包

有哪些选项、默认答案是什么、装哪些插件、生成哪些文件，都在模板包 `@aalis/template` 里，它随框架发版。脚手架问完项目目录名、核过目录之后，从源上下载它，读进来之后照它往下问；给了 `--yes` 或 `--tier` 时一开头就下载。下载用 npm 装进系统的临时目录，不跑安装脚本，读完、失败或取消时都删掉这个目录（删不掉的由系统清理，不影响结果）；这期间按 `Ctrl+C`、进程被停掉（`SIGTERM`）或终端关掉都算取消，以退出码 130 结束。

- 从哪个源取：给了 `--registry` 的用它；没给时脚手架不替 npm 指定源，npm 照你自己的配置取，环境变量 `NPM_CONFIG_REGISTRY`、`.npmrc` 里的源都算。用户级或全局的 npm 配置里给 `@aalis` 单独设了源（`@aalis:registry`）的，给没给 `--registry` 都从那个源装。
- 装哪一版：不给 `--channel` 时是 `latest` 标签指的那一版，给了时按各包同一套取法（见下文「生成了什么（项目布局）」里的依赖版本），标签向 `--registry` 的源查，没给时向环境变量 `npm_config_registry` 里的源查（大小写都认，`npm create` 会把 `.npmrc` 里的源写进它），再没有时向官方源查。没按渠道定下版本时用 `latest`，并在终端里说明。
- 取不到时显示 npm 的报错，写明是哪一类原因与怎么重试，以退出码 1 结束，不生成项目。连不上源时隔 1 秒、5 秒各再试一次，断网时几秒就报出来；源收下请求却不回应时，每次等 30 秒。npm 从启动到退出最多 2 分钟（查标签另有 8 秒的时限，不算在内），到时停掉它，写明 2 分钟内没有下载完与怎么重试，同样以退出码 1 结束。脚手架不带备用的旧模板：连不上源时建不了项目，可以加 `--registry <源地址>` 换一个。
- 装上了却读不进来的（包里缺入口文件、语法不对、它引的依赖不在），写明原因与怎么重试，同样以退出码 1 结束，不生成项目。
- 源上的模板比脚手架认得的格式新，写明改用 `npm create aalis@latest`；模板要的 Node.js 版本比当前的高，写明需要的版本。两种都不生成项目。

### 探测本机的 Ollama

`minimal` 与 `standard` 档在问对话模型之前探一次本机的 Ollama：设了 `OLLAMA_HOST`（Ollama 自己的地址变量）时探它，否则探 `http://127.0.0.1:11434`；请求 `/api/tags`，1 秒内没有像样的回应就当没有；项目脚手架在这 1 秒内对每个模型并发请求 `/api/show`，查询模型能力。`OLLAMA_HOST` 的写法与 Ollama 一致：两端的引号去掉；不写协议按 `http`、端口默认 11434（只写 `ollama.com` 的是 `https://ollama.com`），写了小写的 `http://` 或 `https://` 的用协议的默认端口（大写的协议名照样认，端口仍默认 11434）；只写端口（如 `:11434`）的连本机，不带方括号的 IPv6（如 `::1`）照样认，端口不是 0 至 65535 的整数时用默认端口；协议不是 `http`、`https` 或拼不成地址时脚手架退出，写明怎么改。

- 探到了：打印「探到 Ollama（地址），零 key 可用」，对话模型默认 Ollama，语义记忆默认「要」并用 Ollama Embedding。
- 用到 Ollama 时，结尾的「下一步」列出启动前要下载的模型：Ollama 里还没有对话模型时提示 `ollama pull <对话模型名>`（判据与 Ollama 对话模型插件相同：`/api/show` 报的能力里没有 `completion` 的嵌入模型不算，查不到能力的算）；语义记忆用 Ollama Embedding 而里面没有 `nomic-embed-text` 时提示 `ollama pull nomic-embed-text`。
- 设了 `OLLAMA_HOST` 的，它的地址写进两个 Ollama 插件配置段的 `baseUrl`。

### `--yes` 与命令行 flag 的默认值

| flag | 作用 | 默认 |
|---|---|---|
| `--yes` / `-y` | 不提问，取默认流程的全部默认答案 | 探到 Ollama：对话模型 Ollama，语义记忆用 Ollama Embedding 与 Flat；没探到：对话模型 DeepSeek，不装语义记忆。平台是 WebUI，记忆后端 SQLite，档位 `standard` |
| `--advanced` | 另问模板档、记忆后端、embedding 与向量库 | 不问 |
| `--tier <档>` | 按这一档的默认装，不提问；`bare` / `minimal` / `standard` / `full` | — |
| `--no-install` | 跳过自动 `npm install` | 默认会装 |
| `--force` | 目标目录非空时也覆盖写入：生成的文件全部写回初始内容，对着已有项目时 `data/aalis.config.yaml` 回到初始配置、`data/secrets.yaml` 清空，已填的密钥会丢 | 默认报错退出 |
| `--registry <url>` | 下载模板包，查插件目录、语言包与版本用的 npm 源：写 `http` 或 `https` 的完整网址（如 `https://registry.npmmirror.com`），写成别的（如少了协议），下载模板包之前就退出并写明写法；带了用户名或口令的同样退出，私有源的令牌写进 `.npmrc` | 模板包用你的 npm 配置里的源，其余用 `https://registry.npmjs.org` |
| `--channel <档>` | 模板包与各包另装成熟度不低于这一档的预发布版：`rc`、`beta` 或 `alpha`（不分大小写；alpha < beta < rc < 正式版），取法见下文「生成了什么（项目布局）」里的依赖版本；别的值退出并写明可选的几个。交互模式不问渠道 | 模板包与各包都装默认标签（`latest`）上的版本 |
| `--webui-host <地址>` | WebUI 服务的监听地址，给服务器与容器用：写主机名或 IP，照原样写进配置，生成的 README 里也写这个地址（通配地址写成 `127.0.0.1`），同时关掉启动时自动打开浏览器；不是本机回环地址（`127.0.0.1` 这类回环 IP、`::1`、`localhost`）时另打开网络服务的「允许监听本机以外的地址」，否则 WebUI 不会监听它。带了端口、方括号或协议的，下载模板包之前就退出并写明写法；要装的插件里没有 WebUI 服务时退出并写明，不生成项目 | 不写，WebUI 只在本机访问（`127.0.0.1`） |
| `--lang <列表>` | Aalis 的语言列表，逗号分隔，每项是语言标签（如 `zh-CN`、`en`），不合法时退出并写明是哪一项。按给的顺序写进 plugin-i18n 的配置（`zh_CN` 这类写法收下，写成 `zh-CN`）；安装界面按列表的先后在中文、英文里选（列表之后再看系统语言），选法同 [schema-i18n 的「语言链与渲染」](../api/schema-i18n.md#语言链与渲染)：先找语言与文字都相同的，再找语言相同的，如 `zh-TW,en` 选英文；都对不上时用英文。给了它交互模式也不问两步语言；`bare` 档没有 plugin-i18n，只用来定安装界面的语言 | 按系统语言：安装界面识别，中文系统列表写 `zh-CN`、`en`，别的写 `en`、`zh-CN` |

> `--registry` 只影响脚手架下载模板包，查 `aalis-plugin` 目录、语言包与版本号；生成项目里 `npm install` 仍用你自己的 npm 配置（二者解耦）。

`--tier`、`--registry`、`--channel`、`--webui-host` 与 `--lang` 用空格或等号接取值都认（`--tier minimal`、`--tier=minimal`）；同一个写了多次时取命令行里最后一次。

### 安装失败时

`npm install` 的输出照常显示在终端。失败时脚手架按 npm 的报错认出是哪一类，写明原因与修法，再给出重试命令、npm 完整日志的位置与[安装与启动排障](./troubleshooting.md)的地址，各类见那一页的[「`npm install` 失败」](./troubleshooting.md#npm-install-失败)；认不出的写「原因见上面 npm 的报错」。默认装的插件都不需要在本机编译。

### 生成了什么（项目布局）

```
my-bot/
├── package.json        # @aalis/core + @aalis/runtime + 所选插件（装了 WebUI 服务的另加 @aalis/cli；版本见下），engines 写 Node 24.15.0 起
├── index.mjs           # 一行 start 启动
├── data/               # 数据目录（**不入库**）：配置、密钥、数据与日志都在这里
│   ├── aalis.config.yaml   # 主配置：logLevel / plugins（含 plugin-i18n 的语言列表）/ disabledPlugins；密钥字段只放引用
│   └── secrets.yaml        # 密钥的值（生成时为空，0600）
├── .gitignore          # node_modules/ /data/ /data-*/ *.log dist/
└── README.md           # 启动、终端客户端、配置、装更多插件，以及第一次运行与安装排障的文档地址
```

首次启动后，`data/` 里还会出现 `state/`（数据库、向量库、会话、checkpoint、WebUI 凭据等）、`self/`（人设与技能）、`tmp/`、`cache/`、`logs/`（`latest.log`）、`run/`（实例锁）、`workspace/`（文件工具的默认工作根）、`places/`（聊天窗口各自的文件夹）与 `attachments/`（各会话收发与产生的附件）。这些子目录由用到它们的部分在启动时建出（多数是存储插件的根），完整布局见 [runtime 的「数据目录」](../architecture/runtime.md#数据目录)。

入口 `index.mjs`：

```js
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '@aalis/runtime';

const here = dirname(fileURLToPath(import.meta.url));
start({ name: 'Aalis', appDir: here }).catch(err => {
  console.error('Aalis failed to start:', err);
  process.exit(1);
});
```

`start()` 是 `@aalis/runtime` 的总入口（`packages/runtime/src/start.ts`）：`name` 是应用的名字（主配置文件名与环境变量名的前缀由它来）；`appDir` 是安装集（这个项目目录），数据目录缺省是它下面的 `data/`；在同一个项目里另开一个实例用 `npm start -- --profile <名>`，数据目录是 `data-<名>/`；设 `AALIS_DATA` 或用 `npm start -- --data <目录>` 启动可以把数据目录放到别处（规则见 [runtime 的「数据目录」](../architecture/runtime.md#数据目录)）。新位置第一次要加 `--init` 初始化，如 `npm start -- --profile <名> --init`，它写的配置与脚手架一样不写平台档（见下文「配置约定」）；它不写语言列表，装了 plugin-i18n 时按它的默认英文显示，要改在设置里改。经 npm 启动时这些参数要放在 `--` 之后，如 `npm start -- --data <目录>`。它读数据目录里的 `aalis.config.yaml`，用 node_modules 加载器扫项目依赖、按 `keywords` 含 `aalis-plugin` 发现插件并加载。

装了 WebUI 服务的项目另依赖终端客户端 `@aalis/cli`，脚本里加 `aalis`，调它带的 `aalis` 命令。实例跑着时另开一个终端运行 `npm run aalis`，在终端里聊天、应答审批；数据目录的规则同 `index.mjs`，参数同样放在 `--` 之后，如 `npm run aalis -- --profile <名>`。用法见[终端客户端](./terminal.md)。

`package.json` 的依赖版本由脚手架逐包向源的标签查：查到的是正式版写 `^<版本>`，是预发布版写确切的版本号，查不到的写 `"latest"`（`npm install` 时再取最新）。预发布版不写 caret：caret 在同一主次修订号上还收预发布号按 ASCII 序不低于它的别的预发布版，`npm install` 可能装上没选中的那一版，如 `^0.24.0-RC.1` 收 `0.24.0-beta.3`、`^0.24.0-beta.2` 收 `0.24.0-next.5`。不给 `--channel` 时只查默认标签 `latest`，装发布者挂在上面的那一版，它带不带预发布号都照装。给了 `--channel` 时连同 `latest` 另查成熟度不低于所给档的标签（`rc` 查 `rc`；`beta` 查 `beta`、`rc`；`alpha` 查 `alpha`、`beta`、`rc`），在查到的版本里取成熟度不低于所给档、按 semver 最高的那一版：成熟度看预发布号的第一段（不分大小写），alpha < beta < rc < 正式版，第一段是别的（如 `next`）的不取，`latest` 指着比所给档更不成熟的版本时也不取它。源上没有的标签算没查到，照常在别的标签里选；有一个标签的查询本身失败（连不上、超时、回别的错误码，或回的内容不合格式）时，这个包不按查到的部分选，写 `"latest"`。给了 `--channel` 时，写成 `"latest"` 的包（查询失败的，与标签上没有够成熟版本的）在终端里另起一行列出，说明它们没按所给渠道定下版本。

结尾打印「下一步」：进目录（跳过了安装的另加 `npm install`）、用到 Ollama 时要下载的模型、`npm start`；装了要密钥的插件时逐个点名哪个插件的哪个键要填，写明启动后在 WebUI 插件区填或填进配置文件（`full` 档另装了不少要手配的插件，点名的不是全部，另写一句其余的启动后在「需要处理」里列出）；最后是[第一次运行](./first-run.md)的地址与装更多插件的办法（`full` 档不写后者）。

### 自动补齐的「伴生」依赖

某些选择会自动带上必需的配套包，避免遗漏：

- 选了 **WebUI**（`@aalis/plugin-webui-server`）→ 自动加 `@aalis/plugin-webui-client`（前端静态资源，缺它 404）+ `@aalis/plugin-package-manager`（市场「安装」否则 503）。

### 配置约定

`data/aalis.config.yaml` 只写需要的几段，其余插件用默认配置启动：

- 要密钥的插件（DeepSeek、OpenAI、Claude、OpenAI Embedding，以及 `full` 档的联网搜索）写一个空的 `apiKey: ""`，让改配置文件的人看得到填在哪。空串不算填了：DeepSeek、Claude、OpenAI Embedding 与联网搜索激活失败，在 WebUI 标「待配置」；OpenAI 对话模型的 apiKey 只在连官方地址时必填，显示为「失败」加原因，按钮「去处理」（见[第一次运行](./first-run.md)）。填了值的在启动时移进 `secrets.yaml`。
- 设了 `OLLAMA_HOST` 时，两个 Ollama 插件写上 `baseUrl`。
- 给了 `--webui-host` 时，`@aalis/plugin-webui-server` 写上 `host`（给的地址）与 `autoOpen: false`；地址不是本机回环的，`@aalis/plugin-network` 写上 `inbound.listenBeyondLoopback: true`。别人能连上之后，持有登录口令的人等同 owner：对外开放之前先读[登录身份与权限](../plugins/plugin-webui-server.md#登录身份与权限)。用域名访问的，把域名加进网络服务的主机白名单（`inbound.allowedHosts`）。
- 这批插件里有 `@aalis/plugin-i18n` 时写它的 `language`：Aalis 的语言列表，交互模式最后一问排，给了 `--lang` 时按它写，都没有时按默认顺序：识别到的系统语言（有插件提供时，写成提供它的那种，`zh-TW` 写 `zh-CN`）、安装界面的语言、其余（一起装了语言包时，它的语言排第一），如中文系统写 `language: ["zh-CN", "en"]`，别的系统写 `["en", "zh-CN"]`。列表只在这时写定一次，Aalis 运行时不看系统语言，之后要改在设置里改。`bare` 档不写。

不写平台档；runtime 的 `--init` 同样不写。工具分组（plugin-tools 的 `enabledToolGroups`）哪一层都没设时，在本机（WebUI、终端）建的会话开全部分组，别的会话只开默认开的几组：在 WebUI 与终端里建的会话开箱就有全部工具，聊天平台（如 OneBot）的群与私聊、工作流与定时任务这类内部会话只有查看与收发会话里的文件与媒体、查长期记忆的工具和没写分组的工具，没有 `system`、`skills`、`scheduler`、`subagent` 等组的。要给聊天平台开组，在会话设置的平台档（写在配置文档的顶层字段 `sessionConfig` 里，按插件实例 id 放这个实例的值，见 [plugin-session-settings](../plugins/plugin-session-settings.md)）或群、会话上列出该**组名**或写 `"*"`；列出的就是全部，默认开的几组要留着的也写上。组名要写准——`plugin-tool-system` 的 shell / 文件 / 系统 / HTTP 工具全部落在 `system` 这**一个**组里（见 [plugin-tool-system](../plugins/plugin-tool-system.md)）。之后接入 OneBot 等多人平台时不会自动开组，需要在平台档里按需列出——群成员能驱动哪些等级够得着的工具靠这道闸控制（见 [security-model](../concepts/security-model.md)）。

首次启动时 runtime 会把每个已装插件 `configSchema` 的默认值同步写回该文件（`config-sync`），几行的初始配置会展开成全量键值——这是预期行为，之后可直接在文件里改任意项；WebUI 配置页与文件双向同步。

**密钥的值存在 `data/secrets.yaml` 里**，`data/aalis.config.yaml` 只放引用。填写时直接写进 `aalis.config.yaml` 或在 WebUI 配置页填都可以：启动或热重载时，runtime 把标了 `secret` 的字段上的明文移进 `secrets.yaml`（0600），原处换成 `{ $secret: '<键>' }`，日志只写字段路径与键名。在配置文件里把已有的引用改写成明文时另取新键，旧值留在 `secrets.yaml` 里，共用它的别的插件照旧用旧值。也可以只写引用（`{ $secret: '<键>' }`，键名自己起）：`secrets.yaml` 里没有这个键时宿主补一条空的，把值填在那里。移走之前的明文可能还留在编辑器的备份文件里。`data/` 在生成的 `.gitignore` 内、不入库；备份数据目录时连同 `secrets.yaml` 一起备份。规则见 [运行态与配置文档](../core/config.md#密钥配置)。配置里写的 `${VAR}` 原样当作字面量字符串，不替换成环境变量。

> 装更多插件：长尾插件交给 WebUI 的插件市场（可按名称、说明或提供的服务搜），装上立即加载；也可以在项目目录 `npm install @aalis/plugin-<name>`，之后重启实例或在 WebUI 插件区点「重新扫描」才加载。

---

## 二、`create-aalis-plugin` —— 创建一个插件骨架

### Quickstart

```bash
# 交互式
npm create aalis-plugin@latest

# 指定包名，其余逐项问
npm create aalis-plugin@latest my-plugin

# 全取默认（tool 模板，无 command / webui / 可按会话设的配置项）
npm create aalis-plugin@latest my-plugin -- --yes

# 原文语言写英文（终端也按英文显示）
npm create aalis-plugin@latest my-plugin -- --yes --lang en
```

生成后：

```bash
cd my-plugin
npm install
npm run build
```

生成时脚手架向 npm 源查依赖的最新版本（`{源}/{包}/latest`），默认官方源，`--registry <源地址>` 指定其他源：写 `http` 或 `https` 的完整网址，写成别的、或带了用户名或口令时，查版本之前就退出并写明写法。依赖范围的上界是 `1.0.0`，脚手架要求源返回有效的 `0.x` 版本号。查不到就退出，写明是哪个包查不到、检查网络或用 `--registry` 指定能访问的源，不生成任何文件。目标目录已存在时同样退出，写明换一个插件名或先移走这个目录。

### 交互式提问与默认值

非 TTY 且无 `--yes` 时提前退出，写明改用 `--yes`。终端里的文字有中文与英文两种，按系统语言（Node 的 Intl 默认 locale，跟 `LANG`）显示，别的语言按英文；`--lang zh-CN` 或 `--lang en` 同时指定插件的原文语言与终端的显示语言，给了就不问原文语言，别的值退出并写明只收这两种。依次问：

| 提问 | 默认 | 说明 |
|---|---|---|
| 包名 | `aalis-plugin-sample` | 合法 npm 包名，支持 `@scope/my-plugin`，排除加载器保留的 `root`、`constructor`、`prototype`。目录名取最后一段 |
| 原文语言 | 系统语言（中文或英文，认不出时英文） | 只收 `zh-CN` 与 `en`。生成的字典按它写原文、另一种语言写译文；源码注释、README、给模型的工具说明与结果、日志、示例数据与配置默认值也按它写 |
| 显示名 | 由包名推导 | 去掉 `plugin-` 前缀、连字符转空格、首字母大写；写进字典的原文，另一种语言的译文照抄并标待翻译 |
| 注册 AI 工具？ | **是** | 生成 `uses: { tools: optional(tools) }` 与 `tools.use.register` 示例 |
| 注册斜杠指令？ | 否 | 生成 `uses: { commands: optional(commands) }` 与 `commands.use.command` 示例 |
| 提供 WebUI 页面？ | 否 | 生成 `uses: { webui: optional(webuiServer) }` 与 `webui.use.definePage` 示例 |
| 页面用自带前端？ | 否 | 只在上一问选了「是」时问。选了就把页面写成插件前端：另生成 `webui/` 里的静态网页，见下文「页面用自带前端」 |
| 声明可按会话设的配置项？ | 否 | 生成一个写了 `session` 的配置字段、`uses` 里的 `sessionFields`、`document` 与 `config`，见下文「可按会话设的配置项」 |

`--yes` / `-y` 跳过全部，取上表默认（即只生成 tool 扩展点，原文语言取终端的显示语言）。yes/no 输入兼容 `y/yes/true/1` 与 `n/no/false/0`。

<a id="放进数据目录不装进项目"></a>
### 放进数据目录，不装进项目

插件也可以直接生成在数据目录的 `self/custom-plugins/` 下，不写进项目的依赖。装着 [`@aalis/plugin-custom-plugins`](../plugins/plugin-custom-plugins.md) 时（`npm create aalis` 的 standard 及以上各档已包含）它监听这个目录：构建出入口后自动装载，再构建时重新导入，删掉文件夹时卸下。

```bash
cd <数据目录>/self/custom-plugins
npm create aalis-plugin@latest my-plugin -- --yes
cd my-plugin
npm install
npm run build
```

包里的 `@aalis/*` 解析到宿主那一份，装了也只用作类型；别的依赖装在这个文件夹里。只支持 ES 模块，经符号链接落到这个目录之外的不装。装载规则见 [runtime 文档](../architecture/runtime.md)的「安装集之外的插件目录」一节。

### 生成了什么（插件骨架）

```
my-plugin/
├── package.json        # name / displayName / keywords:["aalis-plugin"] / peerDep core / schema-i18n 与所选能力的契约包 / test 脚本
├── tsconfig.json       # 自包含 compilerOptions（不 extends 任何外部配置，独立目录也能 tsc），按 NodeNext 解析
├── src/index.ts        # export default definePlugin({ name, displayName, uses, apply })
├── src/texts.ts        # 给人看的文字的原文字典（defineTexts，ns 是包名）
├── src/locales/en.ts   # 另一种语言的译文（原文是英文时为 zh-CN.ts）
├── test/texts.test.js  # 字典自检（checkTexts），npm test 先构建再跑它
├── webui/              # 只在页面用自带前端时生成：index.html 与 main.js
└── README.md           # 开头给使用者看（待你填写），后面「开发」一节写构建、装进 Aalis 项目的办法、多语言与已选扩展点清单
```

### 生成的 `package.json` 约定

关键约定（`<最新版>` 是生成时源上各包各自的最新版）：

```jsonc
{
  "name": "my-plugin",
  "displayName": "My Plugin",             // 显示名原文，市场与「开始使用」装前按它显示
  "type": "module",
  "keywords": ["aalis-plugin"],          // 市场发现 + 加载硬门（见下）
  "main": "dist/index.js",
  "types": "dist/index.d.ts",
  "files": ["dist"],                      // 发布包只含编译产物；页面用自带前端时另有 "webui"
  "scripts": { "build": "tsc", "dev": "tsc --watch", "test": "npm run build && node --test" },
  "dependencies": {
    "@aalis/api-tools": ">=<最新版> <1.0.0",   // 选了对应扩展点才写入（描述符是值导入）
    "@aalis/schema-i18n": ">=<最新版> <1.0.0"  // 字典要它，什么扩展点都不选也写
  },
  "peerDependencies": { "@aalis/core": ">=<最新版> <1.0.0" },
  "devDependencies": { "@aalis/core": ">=<最新版> <1.0.0", "typescript": "^5.7.0", "@types/node": "^22.0.0" },
  "aalis": { "service": { "required": ["logger"], "optional": ["tools"] } }  // 与 uses 对齐：logger 为 required，optional(tools) 为 optional
}
```

- **`keywords: ["aalis-plugin"]` 是加载硬门**：两个加载器都只认这个关键词来判定「这是不是可加载插件」（`@aalis/core` 的 `declaresPlugin`）。漏了它，插件永远不被发现。
- **`@aalis/core` 走 peerDependency**，区间 `>=<生成时源上的最新版> <1.0.0`。要让插件也装得进用旧版 core 的项目，自己把下限降到用到的 API 首次出现的那一版（依赖的契约包对 core 也有下限，一并改）。插件不必随其后的 core 次版本升级重发（别用 `^0.x` caret 把自己锁死，也别用裸 `*`）。**注意 1.0 之前 core 的公开面可能在次版本被删**，用了更新的 API 就把下限再抬；稳定性承诺自 1.0 起生效，见 `docs/design/kernel-contract.md`。
- **依赖写区间**：`dependencies` 里的 `@aalis/api-*` 与 `devDependencies` 里的 `@aalis/core` 写 `>=<生成时源上的最新版> <1.0.0`。区间能被包管理器去重到与宿主同一份安装，跨次版本也不断；不写 `latest`（发布出去等于不设上限），也不写 caret（0.x 下跨次版本即断）。
- **脚手架按所选扩展点把对应的契约包写入 `dependencies`**：tool→`@aalis/api-tools`、command→`@aalis/api-commands`、webui→`@aalis/api-webui`、可按会话设的配置项→`@aalis/api-session-settings` 与 `@aalis/schema-config`。描述符是值导入，不能只放 `devDependencies`。`@aalis/schema-i18n` 总在 `dependencies` 里：字典（`src/texts.ts`）运行时要它。
- **`test` 脚本**：`npm run build && node --test`，跑 `test/texts.test.js` 的字典自检（原文与译文都解析得了、参数对得上、各语言不缺键），不另装测试框架。
- **`aalis.service` 与 `uses` 对齐**：`required` 固定含 `logger`；勾选的扩展点按 `optional(...)` 的服务名写进 `optional`（tool → `tools`，command → `commands`，webui → `webui-server`，可按会话设的配置项 → `session-settings` 与 `host-config`，另在 `required` 加 `config`）。一旦你经 `provide.use` 发布新的服务或把某依赖改成 required，要**同步** `package.json` 的 `aalis.service`，否则市场「装前披露」与按服务搜都会缺项——核对纪律见 [concepts/manifest-metadata.md](../concepts/manifest-metadata.md)。

### 生成的 `src/index.ts` 形状

入口必须默认导出 `definePlugin` 的产物。`--yes`（只勾选 tool，原文语言中文）生成的形状（注释从略）：

```ts
import { tools } from '@aalis/api-tools';
import { definePlugin, logger, optional } from '@aalis/core';
import { t } from './texts.js';

export default definePlugin({
  name: 'my-plugin',
  displayName: t('displayName'),
  uses: { logger, tools: optional(tools) },
  apply({ logger, tools }) {
    logger.use.info('插件已加载');

    tools.use.register({
      policy: { level: 0, confirm: false },
      definition: {
        type: 'function',
        function: {
          name: 'hello',
          description: '示例工具：返回问候语',
          parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        },
      },
      async handler(args) {
        return `你好, ${(args as { name: string }).name}!`;
      },
    });
  },
});
```

没有默认注入：`apply` 只收到 `uses` 里声明的各项。`optional(tools)` 缺席不拦激活，登记会在 tools 到场或换人时由描述符的 registrar 重挂。

给人看的文字（显示名、指令的说明与回复、页面的标题与组件、设置项的 label 与说明、动作的 label、确认句、回执与报错、插件前端的按钮与状态）写成 `t('键')`，取自 `src/texts.ts`，按读者的语言显示；给模型的（工具说明与结果）保持字符串，注释写明不进字典，日志也照原文。相对导入写 `.js` 扩展名（按 NodeNext 解析，产物在 Node 里原样加载）。字典的形状：

```ts
// src/texts.ts
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: "My Plugin",
} as const;

export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: 'my-plugin',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
```

```ts
// src/locales/en.ts
import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: "My Plugin", // 待翻译
});
```

字典由服务端入口 `src/index.ts` 导入，`ns` 是包名：插件前端的 `frame.t` 也由宿主从服务进程的目录取这份字典。显示名写进字典前按 ICU 的引号规则转义（`{`、`}`、`#` 与撇号连着的一段整段用撇号括起，段内撇号写成两个；单独的撇号写成两个）；模板自带的句子在另一种语言里写好了译文，显示名照抄并标待翻译。

工具声明用 OpenAI 函数调用协议的嵌套形状 `{ type: 'function', function: { name, description, parameters } }`（`ToolDefinition`，`packages/api-tools/src/index.ts`），不是平铺的 `{ name, description }`。`handler` 返回 `Promise<string | ToolExecutionResult>`——字符串即纯文本；需要把图片交给主模型时返回 `{ content, images }`。

`policy` 是工具的权限声明：门槛（几级以上能经自然语言驱动它，`'owner'` 即只有 owner）与要不要确认。模板的示例工具只读、不涉隐私，写 `{ level: 0, confirm: false }`。怎么定：

| 用在 | 写法 | 谁能用 |
|---|---|---|
| 只读、不涉隐私 | `{ level: 0, confirm: false }` | 任何人 |
| 涉隐私（别人的消息、账户数据） | 提高门槛，如 `{ level: 1, confirm: false }` | 等级够的用户 |
| 碰本机（读写文件、跑命令） | 普通门槛写 `'owner'` | 只有 owner |
| 写、删、执行 | 高门槛加 `confirm: true` | 等级够的用户每次也要人批，够这次门槛的人能批，owner 自己用也要 |

什么都不写时只有 owner、要确认，所以只读的工具要写明 0 级，别人才用得了。owner 能在权限页逐个改。详见 [安全模型的「插件作者怎么写权限声明」](../concepts/security-model.md#插件作者怎么写权限声明)。耗时长、晚些拿到结果仍有用的工具（构建、下载、渲染）可以声明 `background: {}`，交给执行器转后台，要求见 [插件作者指南「长任务与取消」](../plugin-author-guide.md#长任务与取消)；模板的示例工具是即时的，不声明，只在注释里写了声明法。只读又慢的工具（查询、下载网页）可以声明 `parallel: true`，模型在同一步里叫几次时同时做；不声明的按叫的先后一次做完再做下一次，改东西的不要声明（见 [api-tools 的「同一步里的先后」](../api/api-tools.md#同一步里的先后)），模板同样只写在注释里。

选了 command 时追加 `import { commands } from '@aalis/api-commands'`、`uses` 里 `commands: optional(commands)`，以及 `commands.use.command('hello', t('commandDescription'), { policy: { level: 0, confirm: false } }).action(async () => t('commandReply'))`（示例指令谁都能用、不确认；没写声明的只有 owner、要确认）。选了 webui 时追加 `webuiServer` 与一段 `webui.use.definePage`：一个键值组件，数据源直接写在声明里（页面与动作一次给出，不是静态字段），用户从「页面」或插件详情里打开它。描述符来自各自的 `*-api` 包，**不**来自 core。各扩展点一览见 [第三方插件开发者指南](./third-party-plugin.md) 第 5 节。

脚手架同时生成 README。插件市场与插件详情页显示的就是它，读的人是使用者：标题是显示名，接着是写明它让使用者能做什么的提示，与「要先准备什么」「怎么用」「要注意」三节的提示（要填什么、要另外装什么、数据发到哪个外部服务等），发布前换成正文，没有内容的小节删掉。「怎么用」按勾选的功能给提示：工具写对她说什么会用到它，指令写有哪几条，页面写叫什么、能做什么，可按会话设的配置项写哪些设置常改；一项都没勾时没有这一节。提示之后有一句怎么装，写着这个包的名字，留着就行。开发说明在后面单独一节「开发」，其中写明构建命令、装进 Aalis 项目的三种办法、「多语言」一节（字典与译文在哪、改了跑 `npm test`、文档站上[多语言指南](./i18n.md)的地址），以及入口与 `src/index.ts` 一致的 `uses`。

### 可按会话设的配置项

「声明可按会话设的配置项？」选了「是」时，`src/index.ts` 多三样：

- 一份 `configSchema`（`defineConfig`），里面一个问候语字段 `greeting`，写了 `session: { prominence: 'advanced' }`：它可按会话设，收进会话设置的「高级」；不写 `appliesTo` 即适用全部会话种类。宿主不把它交给 `config`，`parseConfig` 也不产出它；
- `uses` 加 `config`、`sessionFields: optional(sessionFields)` 与 `document: optional(ownHostConfig)`（`logger` 模板本来就声明了），`apply` 里调一次 `sessionFields.use.fields(configSchema, { config, document, logger })` 拿读取器。登记随这次激活撤回，会话设置晚上线时自动补上；
- 同时选了工具时，示例工具按这次调用所在的会话读这一项的生效值：`fields.get(ctx.sessionId, { platform: ctx.platform }).greeting`，本会话、群、平台档等逐层叠出，哪一层都没设时是插件配置里的值；会话设置插件不在时只取插件配置里的值。

这一项出现在插件详情的配置里（标「可按会话设置」，改了不重载），也出现在 WebUI 的会话设置与设置里「会话默认」的各层里。契约见 [api-session-settings](../api/api-session-settings.md)。

### 页面用自带前端

页面默认声明式；「页面用自带前端？」选了「是」时，`webui.use.definePage` 写成插件前端的形态（契约见 [api-webui 的「插件前端」](../api/api-webui.md#插件前端)）：

```ts
const items = ['示例条目一', '示例条目二', '示例条目三'];
const page = webui.use.definePage({
  key: 'my-plugin',
  title: t('displayName'),
  frame: { module: import.meta.url },
  sources: { items: { data: () => items } },
  actions: {
    remove: {
      label: t('removeLabel'),
      effect: 'destructive',
      confirm: t('removeConfirm'),
      input: { item: { type: 'string', label: t('itemLabel'), required: true } },
      handler: ({ input }) => {
        // 没有这一条时抛 TextError(t('noSuchItem', …))；删掉这一条，再 page.invalidate('items')（打开着的页面收到通知后
        // 重取），回执是 t('removed', …)
      },
    },
  },
});
```

另生成两份文件，都不用构建：

- `webui/index.html`：入口，引用宿主提供的样式基线 `/frames/_base/frame.css`，颜色跟随宿主的主题；不写死 `lang` 与文字，标题是显示名；
- `webui/main.js`：从 `/frames/_base/frame.js` 导入助手，`connect()` 握手后取数据源 `items` 列出条目，每条一个删除按钮调动作 `remove`（宿主先弹确认框，框里列出这一条），插件 `invalidate` 之后重取。按钮、加载中与空列表的文字在握手之后经 `frame.t` 写入，键与服务端同一份 `src/texts.ts`，按宿主界面的语言显示，助手按选中的语言设 `<html lang>`（见 [api-webui 的「助手」](../api/api-webui.md#助手)）。两种原文语言共用这一份脚本，注释是英文。

`package.json` 的 `files` 带上 `webui`，README 的「开发」里多一节「插件前端」，写明框架里能做什么、不能做什么。宿主从 `frame.module`（`import.meta.url`）往上取最近一个带 `name` 的 `package.json`（只写 `type` 的跳过），它的 `name` 要等于插件名，那一层就是包根，只托管它下面的 `webui/`；不符就拒绝登记。

---

## 从脚手架到能用的插件

`create-aalis-plugin` 生成的骨架能加载、会打印日志，并按选项登记工具/指令/页面。让别的插件能用你这个能力需要两步。

### 1. 提供一个服务

在 `uses` 里声明 `provide` 与依赖的描述符，在 `apply` 里经 `provide.use` 发布服务，并同步 `package.json` 的 `aalis.service`：

```ts
import { storage } from '@aalis/api-storage';
import { definePlugin, defineService, provide } from '@aalis/core';

const myService = defineService<MyService>('my-service');

export default definePlugin({
  name: 'my-plugin',
  uses: { provide, storage },
  apply({ provide }) {
    provide.use(myService, new MyService(), { label: 'my-service' });
  },
});
```

```jsonc
// package.json —— 源 B：市场装前披露与按服务搜（webui-server 读）
"aalis": { "service": { "provides": ["my-service"], "required": ["provide", "storage"] } }
```

> 这两套元数据**不自动核对**，必须手写一致。完整规则与第一方守卫见 [concepts/manifest-metadata.md](../concepts/manifest-metadata.md)。服务的注册/选优/per-entry 见 [concepts/service-model.md](../concepts/service-model.md) 与 [concepts/lazy-service-access.md](../concepts/lazy-service-access.md)。

### 2. 加配置

需要 API key / 地址等参数时，把 `configSchema` 写在 `definePlugin` 上（WebUI 据此自动渲染表单），声明 `config` 与 `logger` 并在 apply 中解析：

```ts
import { config, definePlugin, logger } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';

const configSchema = defineConfig({
  apiKey: { type: 'string', label: 'API Key', required: true, secret: true, onInvalid: 'error' },
});

export default definePlugin({
  name: 'my-plugin',
  configSchema,
  uses: { config, logger },
  apply({ config, logger }) {
    const cfg = parseConfig(configSchema, config.use, logger.use);
    // 使用 cfg.apiKey；必填缺失会在解析时报告
  },
});
```

`secret: true` 由 `@aalis/schema-config` 声明，表示值是凭据：宿主存进 `secrets.yaml`、WebUI 不回显，插件经 `parseConfig` 读到的仍是原值。字段属性的细节见 [第三方插件开发者指南](./third-party-plugin.md) 第 3 节。

### 3. 本地验证 → 发布

- **本地运行**：在 Aalis 项目目录里执行 `npm install --install-links ../my-plugin`，并在该项目的 `.npmrc` 写 `install-links=true`（否则下一次普通 `npm install` 会改回符号链接）；或在插件目录 `npm pack`，再在项目目录 `npm install <生成的 .tgz>`。不能装成符号链接：插件目录 devDependencies 里的 `@aalis/core` 会成为进程里的第二份，插件被拒绝加载，见 [装了两份 @aalis/core](./third-party-plugin.md#two-cores)。拷贝安装不随源码同步，改动并重新构建后需再次安装。装好后重启实例，或在 WebUI 插件区点「重新扫描」，插件才会加载。**插件默认启用**——`plugins` 段只放配置，启停看顶层 `disabledPlugins` 数组，没有 `enabled` 开关。
- **发布**：`npm publish --access public`，发布前的清单见 [插件作者指南「发布到插件市场」](../plugin-author-guide.md#发布到插件市场)。用户经 WebUI 的插件市场安装时立即加载；在终端 `npm install` 的，重启实例或点「重新扫描」后加载。

完整的「从零到发布」最短路径见 [第三方插件开发者指南](./third-party-plugin.md)。

---

## 下一步

- 启动之后怎么用（要准备什么 / 零 key 走 Ollama / 在 WebUI 里发第一条消息 / 未启动的插件怎么看）：[guide/first-run.md](./first-run.md)
- 无法安装、无法启动：[guide/troubleshooting.md](./troubleshooting.md)
- 插件包的完整契约与发布流程：[guide/third-party-plugin.md](./third-party-plugin.md)
- 两套元数据源（`definePlugin` 的 uses 与实际发布的服务 vs `package.json` aalis.service）与核对纪律：[concepts/manifest-metadata.md](../concepts/manifest-metadata.md)
- 服务模型（描述符 / 选择层与业务层 / `services.prefer` / per-entry）：[concepts/service-model.md](../concepts/service-model.md)
- 业务句柄为什么能存起来、何时用 `follow`：[concepts/lazy-service-access.md](../concepts/lazy-service-access.md)
- 插件作者的安全责任边界：[concepts/security-model.md](../concepts/security-model.md)
