# Aalis

Aalis 是一个装在自己电脑或服务器上的 AI 智能体。你可以把她放进 QQ 群，当一个有自己性格、记得住人和事的群友；也可以让她当你的助手：在浏览器里和她对话，让她读写文件、跑命令、按时做事。

她的每一样能力都由插件提供：接哪个聊天平台、用哪家的模型、记忆存在哪里、给她哪些工具，都可以按需装上、换掉或停用。程序跑在你自己的机器上，配置、聊天记录与记忆默认存在本机的数据目录里。

文档站：<https://aalis.acenyan.com>，源码在 [`docs/`](docs/)。

## 能做什么

### 在 QQ 群里当群友

Aalis 经 OneBot 协议接入 QQ。OneBot 是 QQ 机器人常用的接口协议，由 NapCat 这类程序实现，它们负责登录 QQ 号。

在群里，她被 @、被叫到名字或被戳一戳时会回话；别的时候按消息条数和群里的活跃程度决定要不要插一句。也可以设成群里冷清久了由她开个话题，或者定几个禁言关键词，有人说到时她安静一阵。

她记得人和事：从聊天里记下每个人的长期事实（喜好、经历、近况），每一条都要对得上这个人自己说过的原话；把聊天里的人、事件和事物之间的关系整理成一张关系图；很长的对话压成摘要。装上语义记忆后，她还能按意思找回很久以前聊过的内容。

收到的图片和视频画面交给能看图的模型识别，语音交给语音识别插件（本机的 whisper.cpp，或 OpenAI 的 Whisper 接口）或能听音频的模型转成文字。她的性格和说话方式写在一张角色卡（一个 YAML 文件）里，不同的群可以用不同的角色卡。

### 在自己的电脑上当助手

WebUI 是在浏览器里打开的管理界面。你可以在里面和她开多个会话；把电脑上的一个项目文件夹登记成工作区，在里面开的会话就在这个文件夹里干活，项目根目录的 `AALIS.md` 会作为项目说明交给她。

每一轮她调了哪些工具、改了哪些文件，都按顺序显示在对话里。她用文件工具做的改动可以逐个文件看差异，也可以整轮回滚（跑命令改的不在其中）。转到后台的长任务、她派出去的子代理（在另一个会话里替她做一部分事），都列在会话旁的面板里，随时可以停下。

QQ 的群和私聊也在 WebUI 里，你可以看着，也可以以 owner（这个实例的主人，也就是你）的身份在里面说话。插件的启停与配置、权限、外观和插件市场同样在这里管。

### 给她工具，让她做事

装好就有跑命令、读写文件、发 HTTP 请求这些工具，发给她的文档（DOCX、PDF 等）她也读得了；浏览器、Office 文档、画图、联网搜索等在插件市场里装。

她可以自己建定时任务（按 cron 表达式、按固定间隔，或到点执行一次），建任务默认要你批准。几步要分头做的事可以写成一份 YAML 工作流：每一步交给一个子代理或直接调一个工具，互不依赖的几步同时做，后面的步骤拿前面的结果汇总；工作流可以定时、随事件或手动运行。

扩展她不一定要写插件。技能是一个带 `SKILL.md` 说明的文件夹，用户工具是一份 `tool.yaml` 写好的命令，放进数据目录就能用，她自己也能写；经 MCP（让模型调用外部工具的通用协议）还能接上现成的工具服务器。

### 她能碰什么，由你定

两件事分开管。谁能用哪个工具，按人管：群友默认是 0 级，你可以给人调等级、分权限组；每个工具都定了几级能用、要不要你确认。QQ 的群和私聊默认不开跑命令、读写文件这类工具，要开的话在设置里按平台或按群列出要开的工具分组。要确认的会出一张审批卡：在 WebUI 里点批准或拒绝；在 QQ 里，审批发在发起它的那个群或私聊里，能批的人引用那条消息回「同意」或「拒绝」。

能碰到本机的哪里，按会话管，叫档位：

| 档位 | 不用问你就能做的 |
|---|---|
| 关闭 | 什么都不能做：不读写本机文件，不跑命令 |
| 只读 | 读整台机器；只写本会话的临时文件夹；命令默认不联网 |
| 隔离 | 只读写会话的文件夹；命令默认不联网，有时长、CPU 与占用空间的上限 |
| 工作区（默认） | 读整台机器，写会话的文件夹；命令能连公网，连不上本机与内网的服务 |
| 全权 | 命令直接在本机跑，什么都不拦，要确认的操作也不再问你 |

会话的文件夹：项目工作区里是登记的目录，QQ 的每个群和私聊各有一个，其余会话共用数据目录下的 `workspace/`。超出档位的事会出审批卡问你，也可以设成直接拒绝。读写密钥、凭据、`.env` 这类文件，改 shell 配置、git 钩子这类会被自动执行的地方，在只读、隔离、工作区三档里默认都要先问你。档位只有你能改，在输入框旁就能切换。

只读、隔离、工作区三档的命令在系统沙箱（操作系统给命令划出的隔离区）里跑：macOS 用自带的 `sandbox-exec`，不用另装东西；Linux 用 bubblewrap，要先装上；Windows 用微软的 MXC 组件，要 Windows 11 24H2 起，不用另装东西，它会向微软上报运行状态（都见 [plugin-sandbox-os](docs/plugins/plugin-sandbox-os.md)）。沙箱起不来时，这三档的每条命令都要你批准，批了在本机直接跑。

### 模型、存储与插件都能换

对话模型可以接 DeepSeek、OpenAI（以及兼容它接口的服务）、Claude 和本机的 Ollama，OpenAI 也可以用 ChatGPT 订阅的账号登录，每个会话可以用不同的模型。聊天记录可以存在 SQLite（默认）、MongoDB、内存（重启就丢）或一个个能直接打开的文件里，换的时候用 `/memory copy` 把原来的全部内容拷过去；语义记忆的向量库有 Flat 和 LanceDB 两种。模型、角色卡、档位这类设置先定一个全局的值，再按平台、按群或按单个会话分别改。

插件市场在 WebUI 里，可以按名称、说明或提供的服务搜 npm 上的插件，装上立即加载；更新时先检查依赖，新代码加载不了就装回更新前的版本。

## 开始用

需要 Node.js 24.15.0 或更新的版本（升级办法见[第一次运行](docs/guide/first-run.md#upgrade-node)）。

```bash
npm create aalis@latest my-bot
cd my-bot
npm start
```

建项目时会问：对话模型用哪家（DeepSeek、OpenAI、Claude，或本机的 Ollama）、接哪些平台（WebUI、OneBot），以及要不要长期语义记忆。本机在跑 Ollama 时默认用它，不需要任何 API key；选了别家的，启动后在 WebUI 里填 key。

不想装 Node 的，可以[用 Docker 运行](docs/guide/docker.md)。

启动后会自动用带登录口令的链接打开浏览器。WebUI 默认在 `http://127.0.0.1:3000`，登录链接也写在 `data/state/webui/access.txt` 里。还没有能用的对话模型时，首页上方的「开始使用」会列出缺什么，带你去填 key 或装一个模型插件；之后在聊天页发出第一条消息就行。

接 QQ：用 NapCat 这类 OneBot 实现端登录机器人的 QQ 号，在它那边开一个正向 WebSocket（NapCat 里叫「WebSocket 服务器」），把地址填进 OneBot 适配器的连接设置（建项目时没选 OneBot 的，先在插件市场装上）；再到设置的「权限」页，把你自己的 QQ 号（平台写 `onebot`）加成 owner。

接着看：

- [第一次运行](docs/guide/first-run.md)：从启动到第一次对话之间的事，key 填在哪，没起来的插件在哪看
- [脚手架上手指南](docs/guide/scaffolding.md)：建项目的全部选项与生成的文件
- [安装与启动排障](docs/guide/troubleshooting.md)：装不上、起不来、登不进
- [OneBot 适配器](docs/plugins/plugin-adapter-onebot.md)与[安全模型](docs/concepts/security-model.md)：接 QQ 的细节，权限与档位的完整规则

仓库里现在的代码是预发布版（beta），这份说明按它写。上面的命令建出的项目装各包默认标签（`latest`）上的版本，还没有这里写的部分功能，差别见 [CHANGELOG](CHANGELOG.md) 的「未发布」一节；要试预发布版，在命令后加 `-- --channel beta`，建出的项目装各包 beta、rc 与正式版里最新的那一版。

## 给开发者

Aalis 的内核 `@aalis/kernel` 很小，只管插件的登记、启动与停下，以及插件之间怎么协作；插件从带出它接口的 `@aalis/core` 引入。协作只有一种方式，叫服务：一个插件提供某个服务，别的插件声明要用它；同一个服务可以由几个插件提供，按偏好与优先级选用其中一个。消息、会话、模型、工具、存储、权限，连事件和钩子，都是插件。内核没有运行时依赖，也不用 Node 的内置模块；读配置文件、发现并加载插件、重启进程由 Node 上的宿主 `@aalis/runtime` 负责。官方插件提供的服务，接口都在对应的 `@aalis/api-*` 契约包里。

插件是一个 npm 包：`package.json` 的 `keywords` 里有 `aalis-plugin`，入口默认导出 `definePlugin(...)` 的结果。`npm create aalis-plugin@latest my-plugin` 生成一个能构建、能发布的骨架。

- [第三方插件开发者指南](docs/guide/third-party-plugin.md)：从零写到发布进插件市场
- [插件作者隐式契约指南](docs/plugin-author-guide.md)：API 文档不会提醒、插件要遵守的几条约定
- [架构总览](docs/architecture.md)、[内核 API](docs/core/README.md) 与 [内核语义契约](docs/design/kernel-contract.md)
- [官方插件清单](docs/plugins/README.md)

1.0 之前，`@aalis/core` 的次版本（`0.x.0`）可能含破坏性变更，`@aalis/api-*` 契约包的接口也还会改，这些都记在 [CHANGELOG](CHANGELOG.md)。插件把 core 写成 `peerDependencies: { "@aalis/core": ">=x.y.z <1.0.0" }`，下限写到用到的那一版，不用 `^`：0.x 下它跨一个次版本就不匹配了。

### 在这个仓库里开发

需要 Node.js 24.15.0 以上与 pnpm 10 以上。

```bash
pnpm install
pnpm build
pnpm dev --init   # 第一次：初始化仓库里的数据目录 data/
pnpm dev          # 启动，加载 packages/ 下的全部插件
pnpm aalis        # 另开一个终端：用终端客户端和她聊天
```

终端客户端（`packages/cli`）不发布到 npm，只在仓库里用，见[终端客户端](docs/guide/terminal.md)。日常检查跑 `pnpm run ci:local`（构建、Biome 与测试），完整的检查是 `pnpm preflight`；环境、测试纪律、提交规范与分支见 [CONTRIBUTING](CONTRIBUTING.md)。

### 仓库布局

| 目录 | 内容 |
|---|---|
| `packages/kernel` | 内核 |
| `packages/core` | 通用运行层：带出内核的接口，插件从这里引入 |
| `packages/runtime` | Node 上的宿主：配置文件、插件发现、重启 |
| `packages/api-*` | 契约包：各个服务的接口 |
| `packages/plugin-*` | 插件，以及 WebUI 的前端 |
| `packages/schema-*`、`packages/util-*` | 共用的数据格式与工具函数 |
| `packages/cli` | 终端客户端 |
| `packages/create-aalis`、`packages/create-aalis-plugin` | 建项目与建插件的脚手架 |
| `packages/template` | 建项目的模板：`create-aalis` 运行时从 npm 下载它 |
| `src/` | 在仓库里起实例与终端客户端的入口 |
| `docs/` | 文档站源码 |
| `test/` | 测试 |

## 许可证

WebUI 的服务端与前端（`@aalis/plugin-webui-server`、`@aalis/plugin-webui-client`，插件市场也在其中）用 AGPL-3.0-only，其余各包都用 MIT。基于 MIT 的部分写插件、二次开发（包括经 `@aalis/api-webui` 给 WebUI 加页面）只需保留版权声明；修改或分发 WebUI 与插件市场本身受 AGPL-3.0 约束，改过的版本作为网络服务提供给别人用时，也要公开对应的源码。

版权 © 2026 Ace Nyan。贡献授权见 [CONTRIBUTING.md](CONTRIBUTING.md#0-贡献授权-cla)。
