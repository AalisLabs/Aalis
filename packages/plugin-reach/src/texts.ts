// 本插件自己的原文字典：显示名、按会话设置与配置项（含项目指令文件名、两项受保护的路径与它们的内置类别、写错时的原因）、给模型的受保护路径说明、目录不能用的原因、/dir 一组、/mode 与 /init 的说明与回话、没有可用的沙箱时的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '触及',
  // 权限页「范围」里的一行
  scopeReadLabel: '读本机文件',
  scopeReadRule:
    '档位许可的读在范围内：只读、工作区与全机档读整台机器，隔离档读会话的目录（聊天窗口的文件夹或工作区、附加目录、它们所在仓库的 git 目录、本会话临时区与插件登记的只读目录）。受保护的位置除全机档外都在范围外',
  scopeWriteLabel: '写本机文件',
  scopeWriteRule:
    '档位许可的写在范围内：只读档只有本会话临时区，隔离与工作区档是会话的目录（聊天窗口的文件夹或工作区、附加目录、它们所在仓库的 git 目录与本会话临时区），全机档整台机器。受保护的位置除全机档外都在范围外',
  scopeExecLabel: '跑本机命令',
  scopeExecRule: '档位许可的在范围内：只读、隔离与工作区档在沙箱里跑，全机档在本机跑；要出沙箱的在范围外',
  scopeNetworkLabel: '联网',
  scopeNetworkRule:
    '联网在档位许可时在范围内：工作区与全机档联网，只读与隔离档不联网，「联网」设置可以改；不许可的要联网在范围外。命令、往文档里插网址图片与按网址下载都按它判',
  scopeWhere: '会话设置里的「档位」：全局、平台档、平台类型档、场所与本会话都能设，指令 mode 改本会话',
  // 按会话设置
  tierLabel: '档位',
  tierDescription:
    '这个会话在本机能读到哪、不问能写到哪、命令在哪跑。会话的目录指它的主目录与附加目录。没设时按受众：受众里有别人的会话（群、别人的私聊）是隔离档，别的是工作区档；五档的说明用指令 mode 看',
  tierUnset: '按受众',
  tierOff: '关闭',
  tierOffSummary: '不读写本机的文件，不跑命令',
  tierReadonly: '只读',
  tierReadonlySummary: '命令在沙箱里跑，默认不联网；能读整台机器（受保护的除外）；不问就能写的只有本会话的临时区',
  tierIsolated: '隔离',
  tierIsolatedSummary: '命令在沙箱里跑，默认不联网；读与写都只在会话的目录里，别处要问',
  tierWorkspace: '工作区',
  tierWorkspaceSummary: '命令在沙箱里跑，默认联网；能读整台机器（受保护的除外）；会话的目录里不问就能写，别处要问',
  tierFull: '全机',
  tierFullSummary: '命令在本机跑；读写整台机器，受保护的也不拦',
  noConfirmLabel: '免确认',
  noConfirmDescription: '够门槛的不问直接做，不够门槛的直接拒绝，不出审批卡',
  onBoundaryLabel: '要人批时',
  onBoundaryDescription: '要人批的时候出卡问，或直接拒绝；直接拒绝时免确认不生效',
  onBoundaryAsk: '问',
  onBoundaryDeny: '直接拒绝',
  networkLabel: '联网',
  networkDescription:
    '命令在沙箱里跑的档位里，沙箱里的命令、往文档里插网址图片与按网址下载不另申请时联不联网；按档位即取这一档的默认（工作区档开，只读与隔离档关）。联网时命令只经本机的公网代理出网：只通公网，连不上本机的服务与内网，不走 HTTP 代理的程序（ssh、数据库客户端等）连不上。别的访问网址的工具与模型等联网的服务不看它。命令在本机跑的档位不受它管；不联网时单条命令可以申请，插图与下载要人批',
  networkTier: '按档位',
  networkOn: '开',
  networkOff: '关',
  limitSecondsLabel: '隔离档：单条命令的时长上限（秒）',
  limitSecondsDescription:
    '隔离档里一条命令从起到停最多多少秒，转到后台的接着算，最大 2147483；到时停下命令的进程组。macOS 上命令自己脱离进程组的后代不在组里，停不掉',
  limitCpuLabel: '隔离档：每个进程的 CPU 上限（秒）',
  limitCpuDescription: '隔离档里命令起的每个进程最多用多少秒 CPU，到了由系统结束；Windows 上不限',
  limitFolderLabel: '隔离档：文件夹大小上限（MB）',
  limitFolderDescription:
    '隔离档里聊天窗口的文件夹与本会话临时区合计最多多少：每条命令起之前量，超了不执行；单个文件也不超过它（Windows 上不限单个文件）。附加目录不量',
  limitFolderEntriesLabel: '隔离档：文件夹项数上限',
  limitFolderEntriesDescription:
    '隔离档里聊天窗口的文件夹与本会话临时区下合计最多多少项，文件、目录与别的项各算一个：每条命令起之前与大小一起量，超了不执行。附加目录不量',
  instructionFilesLabel: '项目指令文件名',
  instructionFilesDescription:
    '工作区的会话里，每层目录取这里第一个存在的文件，按层次放进她的提示词：从项目根往下到当前目录，项目在用户主目录里面的从主目录算起，她用文件工具碰到项目里别的目录时那里的也给。文件里写 @路径 的，那个文件一并带上。本插件内容目录（self/reach/）里的 AALIS.md 是全局的，放在最前。聊天窗口的会话都不带。一行一个文件名，写在前面的先取。加进这里的与用 @路径 引用的文件不会因此受保护：要她改它之前先申请，就把它也加进只有写要批的路径',
  instructionFileBadName: '项目指令文件名：只写文件名，不带目录：{entry}',
  guardReadWriteLabel: '读写都要批的路径',
  guardReadWriteDescription:
    "全机档之外读或写这些位置要申请、owner 批，沙箱里的命令读写不了（Linux 与 Windows 上新建得出，之后的命令照样读不到）。勾选的是内置的几类，包含哪些路径按这次的部署算；去掉勾，那一类在全机档之外也不问就能读写，如去掉「本应用的数据与密钥」，她在沙箱里能读密钥、改自己的权限状态。末尾可以加自己的：~/ 开头的是用户主目录下的路径，/ 开头的是绝对路径（Windows 上写 D:\\… 或 D:/…），self:/ 这类是存储地址，其余是正则，接在路径里的斜杠后面匹配，如 \\.secret$；正则只用这些写法，判定与沙箱的意思才一样：字母、数字与符号（元字符要它本身就在前面加反斜杠），方括号（只含 ASCII 字符与 0-9、a-z、A-Z 之内的范围），点号与取反的方括号后面接 * 或 +，圆括号分组、|、$ 与跟在后面的 *、+、?（非 ASCII 的字后面不接），\\d、\\w 这类、'{n}' 计数、(? 开头的分组与 ^ 不收。写成具体位置的，装着它的各级目录改名、删掉也要批",
  guardWriteLabel: '只有写要批的路径',
  guardWriteDescription:
    "存下来就会被自动执行或生效的地方。全机档之外写这些位置要申请、owner 批，沙箱里的命令写不了（Linux 与 Windows 上新建得出，命令结束后问留不留）。勾选的是内置的几类，包含哪些路径按这次的部署算；去掉勾，那一类在全机档之外也不问就能改：去掉「本应用的配置与日志」，她在沙箱里能改配置文件，包括这两项清单本身；去掉「本应用的程序」，她能改自己运行的代码，下次启动生效。会话的目录所在仓库的 git 目录另按仓库保护，去掉「git 仓库的钩子与配置」也照旧。末尾可以加自己的：~/ 开头的是用户主目录下的路径，/ 开头的是绝对路径（Windows 上写 D:\\… 或 D:/…），self:/ 这类是存储地址，其余是正则，接在路径里的斜杠后面匹配，如 Makefile$；正则只用这些写法，判定与沙箱的意思才一样：字母、数字与符号（元字符要它本身就在前面加反斜杠），方括号（只含 ASCII 字符与 0-9、a-z、A-Z 之内的范围），点号与取反的方括号后面接 * 或 +，圆括号分组、|、$ 与跟在后面的 *、+、?（非 ASCII 的字后面不接），\\d、\\w 这类、'{n}' 计数、(? 开头的分组与 ^ 不收。写成具体位置的，装着它的各级目录改名、删掉也要批",
  guardHostData: '本应用的数据与密钥',
  guardHostDataNote:
    '数据目录里除默认工作区、self、日志与主配置以外的全部：secrets.yaml、插件状态、缓存、运行中的文件、临时区、聊天窗口的文件夹（本会话所在窗口的除外）、会话附件；同一部署下别的实例的数据目录',
  guardCredentials: '凭据',
  guardCredentialsNote:
    '~/.ssh、~/.aws、~/.config/gh、~/.gnupg、~/.npmrc、~/.netrc、~/.git-credentials、~/.docker/config.json、~/.kube/config、~/.cargo/credentials.toml、~/.cargo/credentials、~/.gem/credentials、~/.local/share/uv/credentials、~/.lmstudio/credentials，以及各处 etc 目录下的 npmrc 与 aau_token；Windows 上另有 ~/_netrc 与 ~/AppData/Roaming 下 GitHub CLI、gnupg、uv、npm 的凭据',
  guardKeychain: '钥匙串与系统的凭据库',
  guardKeychainNote:
    'macOS 上是 ~/Library/Keychains，Windows 上是 ~/AppData 里系统存凭据、保险库与密钥的目录（Microsoft 下的 Credentials、Vault、Protect、Crypto）',
  guardEnv: '.env 文件',
  guardEnvNote: '各处名字以 .env 开头的文件与目录，.env.example、.env.sample、.env.template 除外',
  guardProcessEnv: '进程的环境变量',
  guardProcessEnvNote:
    '/proc 下各进程与各线程的 environ（/proc/<进程号>/environ、/proc/<进程号>/task/<线程号>/environ），含本应用自己的环境变量与里面的密钥；/proc/self、/proc/thread-self 按真实路径落在这里',
  guardBrowsers: '浏览器资料',
  guardBrowsersNote: '常见浏览器的配置与数据：Cookie、历史、保存的密码',
  guardOtherApps: '别的应用的数据',
  guardOtherAppsNote: '~/Library/Containers、~/Library/Group Containers：沙箱里的应用存数据的地方',
  guardHostConfig: '本应用的配置与日志',
  guardHostConfigNote: '主配置文件（这两项清单也写在里面）与日志目录',
  guardHostProgram: '本应用的程序',
  guardHostProgramNote:
    '安装目录的依赖与构建产物（源码形态下另有各包的），在别处加载的插件包与往上各级的 node_modules；npm 形态下另有 package.json 与入口文件',
  guardSelf: '她自己的人设、技能与插件',
  guardSelfNote: 'self:/ 整个目录，存下就生效',
  guardGit: 'git 仓库的钩子与配置',
  guardGitNote:
    '各处的 .git 与裸仓库 .bare、<名字>.git 本身与它们里面的钩子、配置、子模块与 worktree 的管理目录，下一次 git 操作时执行',
  guardShell: 'shell 与登录配置',
  guardShellNote:
    '各 shell 的 rc 与 profile 文件、~/.config/fish、~/.ssh、~/.gitconfig、~/.config/git，下一次登录时执行；Windows 上另有 PowerShell 的 profile',
  guardAutostart: '开机自启',
  guardAutostartNote:
    '登录时自动运行的项：macOS 上是 ~/Library/LaunchAgents，Linux 上是 ~/.config/systemd/user 与 ~/.config/autostart，Windows 上是开始菜单里的启动文件夹',
  guardProjectConfig: '项目里会自动执行的配置',
  guardProjectConfigNote:
    '.envrc、.vscode 里的 tasks.json 与 settings.json、*.code-workspace、.husky、.pre-commit-config.yaml，以及别的代理与编辑器的可执行配置（.claude、.cursor、.codex 里的与 .mcp.json），打开项目、跑工具时执行',
  guardInstructions: '项目指令',
  guardInstructionsNote: 'AALIS.md、AGENTS.md 与项目级的 .aalis/，会读进她的提示词',
  guardEmpty: '{label}里有空的条目',
  guardNoPath: '{label}：~/ 后面要写路径：{entry}',
  guardNoRoot: '{label}：没有这个存储根：{entry}',
  guardBadPattern: '{label}：不是合法的正则：{entry}',
  guardSandboxPattern: '{label}：沙箱不认正则里的 {form}，只用说明里列的写法：{entry}',
  guardFoldPattern:
    '{label}：这个系统上按名字比时，路径先按文件系统的规则折叠（大小写、ß 与 ss、ſ 与 s、ﬁ 与 fi、组合与分解写法认作同名），这样写连写法相同的路径也对不上，改写成折叠后的写法 {folded}：{entry}',
  guardUnknownCategory: '{label}：没有这个内置类别：{entry}',
  // 给模型的环境说明：按两项受保护的路径此刻的条目分两类写，内置类别写名字与说明，自己加的照写
  protectedPaths:
    '受保护的位置在会话的目录里也算。读写都要申请的：{readWrite, list}。写要申请的：{write, list}。文件工具碰到这些要在 `_approval.reason` 写为什么要这样做；命令读写这些要在 `_approval.request` 的 read、write 里写路径',
  protectedCategory: '{label}（{note}）',
  protectedNone: '无',
  // 目录不能用的原因
  dirForm: '只收绝对路径或 ~ 开头的写法：{path}',
  dirMissing: '目录不存在或读不到：{path}',
  dirNotDir: '不是目录：{path}',
  dirTooBroad: '不能是用户主目录本身或根目录：{path}',
  dirProtected: '{path} 在受保护的范围里（本应用的数据目录，或受保护的路径里列着的）',
  dirHoldsProtected: '{path} 里面有受保护的条目（{inner}），范围太大',
  dirOverlaps: '{path} 与这里的主目录或已有的附加目录重叠（{other}）',
  // 指令
  dirDescription: '看与增删附加目录。看与改的是当前会话所在的工作区或聊天窗口那一份，那里的会话共用',
  dirStatusDescription: '列出主目录与附加目录。看的是当前会话所在的工作区或聊天窗口',
  dirAddDescription: '给当前会话所在的工作区或聊天窗口加一个附加目录。那里的会话共用这一份',
  dirRmDescription:
    '从当前会话所在的工作区或聊天窗口去掉一个附加目录。那里的会话共用这一份，都不再有它；目录照指令 dir status 列出的写法写',
  dirArgument: '目录：绝对路径，或 ~ 开头的写法。指令名后面的整段就是目录（去掉首尾空白），不拆词、不认引号',
  dirsListed: '主目录：{home}\n附加目录：\n{extra, lines}',
  dirsListedNone: '主目录：{home}\n附加目录：无',
  dirAdded: '已添加附加目录 {path}',
  dirRemoved: '已移除附加目录 {path}',
  dirNotListed: '附加目录里没有 {path}',
  dirNoRoot: '这个会话找不到根会话（父会话链断了），附加目录记不上',
  // /mode
  modeDescription: '看当前会话的档位与五档的说明。带档位时把当前会话改成那一档',
  modeArgument: '档位的名字，照指令 mode 列出的写',
  modeCurrent: '这个会话的档位：{tier}',
  modeTier: '{name}（{label}）：{summary}',
  modeHint: '改这个会话的档位：{prefix}mode <档位的名字>',
  modeNoSandbox: '这台机器上没有可用的沙箱（{reason}）：{tiers, list}这几档的命令每条都要批准，批了在本机直接执行',
  // /init
  initDescription:
    '让她读项目、在项目根写 AALIS.md。写的是项目说明与约定，已有的按现在的项目改写；全机档之外写它要申请',
  initStarted: '已请她读项目、在 {root} 写 AALIS.md',
  initNotProject: '只在项目工作区的会话里能用',
  initNeedsPerson: '要亲手敲：这一轮以敲它的人的身份起',
  initOff: '这个会话是关闭档，读写不了本机的文件',
  initDenied: '写不了 AALIS.md：{reason}',
  // 没有可用的沙箱
  sandboxMissing: '没有插件提供沙箱：装上并启用提供沙箱的插件',
  checkSandbox: '沙箱能用',
  checkNoSandbox: '没有可用的沙箱：{reason}',
  checkNoSandboxDetail: '{tiers, list}这几档的命令每条都要批准，批了在本机直接执行',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-reach', language: 'zh-CN', source: SOURCE, locales: { en } });
