// 本插件自己的原文字典：显示名、按会话设置与配置项（含项目指令文件名、受保护的落点与它们写错时的原因）、给模型的受保护路径说明、目录不能用的原因、/dir 一组、/mode 与 /init 的说明与回话、没有可用的沙箱时的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '触及',
  // 按会话设置
  tierLabel: '档位',
  tierDescription:
    '这个会话在本机能读到哪、不问能写到哪、命令在哪跑。会话的目录指它的主目录与附加目录；五档的说明用 /mode 看',
  tierOff: '关闭',
  tierOffSummary: '不读写本机的文件，不跑命令',
  tierReadonly: '只读',
  tierReadonlySummary: '命令在沙箱里跑，默认不联网；能读整台机器（受保护的除外）；不问就能写的只有本会话的临时区',
  tierIsolated: '隔离',
  tierIsolatedSummary: '命令在沙箱里跑，默认不联网；读与写都只在会话的目录里，别处要问',
  tierWorkspace: '工作区',
  tierWorkspaceSummary: '命令在沙箱里跑，默认联网；能读整台机器（受保护的除外）；会话的目录里不问就能写，别处要问',
  tierFull: '全权',
  tierFullSummary: '命令在本机跑；读写整台机器，受保护的也不拦，不问',
  onBoundaryLabel: '越界策略',
  onBoundaryDescription: '要做的事超出档位不问就许的范围时：问 owner，或直接拒绝。设成直接拒绝时，要问的一律直接拒绝',
  onBoundaryAsk: '问',
  onBoundaryDeny: '直接拒绝',
  commandNetworkLabel: '命令联网',
  commandNetworkDescription:
    '命令在沙箱里跑的档位里，沙箱里的命令不另申请时联不联网；按档位即取这一档的默认（工作区档开，只读与隔离档关）。联网时命令只经本机的公网代理出网：只通公网，连不上本机的服务与内网，不走 HTTP 代理的程序（ssh、数据库客户端等）连不上。只管命令：访问网址的工具与模型等联网的服务不看它。命令在本机跑的档位不受它管；单条命令可以申请',
  commandNetworkTier: '按档位',
  commandNetworkOn: '开',
  commandNetworkOff: '关',
  limitSecondsLabel: '隔离档：单条命令的时长上限（秒）',
  limitSecondsDescription: '隔离档里一条命令从起到停最多多少秒，转到后台的接着算；到时停下',
  limitCpuLabel: '隔离档：每个进程的 CPU 上限（秒）',
  limitCpuDescription: '隔离档里命令起的每个进程最多用多少秒 CPU，到了由系统结束；Windows 上不限',
  limitFolderLabel: '隔离档：文件夹大小上限（MB）',
  limitFolderDescription:
    '隔离档里聊天窗口的文件夹与本会话临时区合计最多多少：每条命令起之前量，超了不执行；单个文件也不超过它（Windows 上不限单个文件）。附加目录不量',
  instructionFilesLabel: '项目指令文件名',
  instructionFilesDescription:
    '项目会话里，从项目根往下到当前目录，每层目录取这里第一个存在的文件，按层次放进她的提示词；本插件内容目录（self/reach/）里的 AALIS.md 是全局的，放在最前，也只在项目会话里读。一行一个文件名，写在前面的先取。加进这里的文件不会因此受保护：要她改它之前先申请，就把它也加进受保护的落点',
  instructionFileBadName: '项目指令文件名：只写文件名，不带目录：{entry}',
  landingLabel: '受保护的落点',
  landingDescription:
    '存下来就会被自动执行或生效的地方。非全权档写它们要申请、owner 批，沙箱里的命令写不了。一行一条：~/ 开头的是用户主目录下的路径，装着它的各级目录本身也算；/ 开头的是绝对路径；self:/ 这类是存储地址；其余是正则，接在路径里的斜杠后面匹配，如 \\.envrc$。默认的几类：self:/ 是她的人设、技能与她写的插件，存下就生效；.git 的钩子与配置在下一次 git 操作时执行；shell 与登录配置、ssh 与 git 的全局配置、开机自启在下一次登录或开机时执行；.envrc、.vscode、.husky 这类项目配置在打开项目、跑工具时执行；AALIS.md、AGENTS.md 是项目指令，下一轮就读进她的提示词；.aalis/ 是项目设置。删掉一条，那一类在非全权档里不问就能改。会话的目录所在仓库的 git 目录另按仓库保护，删掉 .git 那一条也照旧',
  landingEmpty: '受保护的落点里有空的条目',
  landingNoPath: '受保护的落点：~/ 后面要写路径：{entry}',
  landingNoRoot: '受保护的落点：没有这个存储根：{entry}',
  landingBadPattern: '受保护的落点：不是合法的正则：{entry}',
  // 给模型的环境说明：按拒读清单与落点、宿主控制面的默认条目分类写
  protectedPaths:
    '受保护的（在会话的目录里也算）：密钥与凭据（~/.ssh、~/.aws 这类凭据目录与文件，.env 开头的环境文件）、浏览器的资料、本应用的内部数据，读写都要申请；存下就会自动执行或生效的地方（shell 与登录配置、git 的钩子与配置、开机自启、.envrc 与 .vscode 这类项目配置、AALIS.md 与 AGENTS.md、人设与技能）与本应用的代码，写要申请。文件工具碰到这些要在 `_approval.reason` 写为什么要这样做；命令读写这些要在 `_approval.request` 的 read、write 里写路径',
  // 目录不能用的原因
  dirForm: '只收绝对路径或 ~ 开头的写法：{path}',
  dirMissing: '目录不存在或读不到：{path}',
  dirNotDir: '不是目录：{path}',
  dirTooBroad: '不能是用户主目录本身或根目录：{path}',
  dirProtected: '{path} 在受保护的范围里（密钥、凭据、浏览器资料、本应用的数据目录与运行中的代码）',
  dirHoldsProtected: '{path} 里面有受保护的条目（{inner}），范围太大',
  dirOverlaps: '{path} 与这里的主目录或已有的附加目录重叠（{other}）',
  // 指令
  dirDescription: '看与增删附加目录。看与改的是当前会话所在的工作区或聊天窗口那一份，那里的会话共用',
  dirStatusDescription: '列出主目录与附加目录。看的是当前会话所在的工作区或聊天窗口',
  dirAddDescription: '给当前会话所在的工作区或聊天窗口加一个附加目录。那里的会话共用这一份',
  dirRmDescription:
    '从当前会话所在的工作区或聊天窗口去掉一个附加目录。那里的会话共用这一份，都不再有它；目录照 /dir status 列出的写法写',
  dirArgument: '目录：绝对路径，或 ~ 开头的写法。指令名后面的整段就是目录（去掉首尾空白），不拆词、不认引号',
  dirsListed: '主目录：{home}\n附加目录：\n{extra, lines}',
  dirsListedNone: '主目录：{home}\n附加目录：无',
  dirAdded: '已添加附加目录 {path}',
  dirRemoved: '已移除附加目录 {path}',
  dirNotListed: '附加目录里没有 {path}',
  dirNoRoot: '这个会话找不到根会话（父会话链断了），附加目录记不上',
  // /mode
  modeDescription: '看当前会话的档位与五档的说明。带档位时把当前会话改成那一档',
  modeArgument: '档位的名字，照 /mode 列出的写',
  modeCurrent: '这个会话的档位：{tier}',
  modeTier: '{name}（{label}）：{summary}',
  modeHint: '改这个会话的档位：/mode <档位的名字>',
  modeNoSandbox: '这台机器上没有可用的沙箱（{reason}）：{tiers, list}这几档的命令每条都要批准，批了在本机直接执行',
  // /init
  initDescription: '让她读项目、在项目根写 AALIS.md。写的是项目说明与约定，已有的按现在的项目改写；非全权档写它要申请',
  initStarted: '已请她读项目、在 {root} 写 AALIS.md',
  initNotProject: '只在项目工作区的会话里能用',
  initNeedsPerson: '要亲手敲：这一轮以敲它的人的身份起',
  initOff: '这个会话是关闭档，读写不了本机的文件',
  initDenied: '这个会话的越界策略是直接拒绝，写不了受保护的 AALIS.md',
  // 没有可用的沙箱
  sandboxMissing: '没有插件提供沙箱：装上并启用提供沙箱的插件',
  checkSandbox: '沙箱能用',
  checkNoSandbox: '没有可用的沙箱：{reason}',
  checkNoSandboxDetail: '{tiers, list}这几档的命令每条都要批准，批了在本机直接执行',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-reach', language: 'zh-CN', source: SOURCE, locales: { en } });
