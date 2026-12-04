// 本插件自己的原文字典：显示名、按会话设置与配置项、目录不能用的原因、/dir 一组与 /mode 的说明与回话、没有可用的沙箱时的说明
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
  tierIsolatedSummary: '命令在沙箱里跑，不联网；读与写都只在会话的目录里，别处要问',
  tierWorkspace: '工作区',
  tierWorkspaceSummary: '命令在沙箱里跑，默认联网；能读整台机器（受保护的除外）；会话的目录里不问就能写，别处要问',
  tierFull: '全权',
  tierFullSummary: '命令在本机跑；读写整台机器（受保护的除外），不问',
  onBoundaryLabel: '越界策略',
  onBoundaryDescription: '要做的事超出档位不问就许的范围时：问 owner，或直接拒绝。设成直接拒绝时，要问的一律直接拒绝',
  onBoundaryAsk: '问',
  onBoundaryDeny: '直接拒绝',
  commandNetworkLabel: '命令联网',
  commandNetworkDescription:
    '命令在沙箱里跑的档位不另申请时联不联网：沙箱里的命令、工具访问网址与联网的服务都按它；按档位即取这一档的默认。命令在本机跑的档位不受它管；隔离档不认这一项，一直是关，单次可以申请',
  commandNetworkTier: '按档位',
  commandNetworkOn: '开',
  commandNetworkOff: '关',
  limitSecondsLabel: '隔离档：单条命令的时长上限（秒）',
  limitSecondsDescription: '隔离档里一条命令从起到停最多多少秒，转到后台的接着算；到时停下',
  limitCpuLabel: '隔离档：每个进程的 CPU 上限（秒）',
  limitCpuDescription: '隔离档里命令起的每个进程最多用多少秒 CPU，到了由系统结束；Windows 上不限',
  limitFolderLabel: '隔离档：文件夹大小上限（MB）',
  limitFolderDescription:
    '隔离档里聊天窗口的文件夹与本会话临时区合计最多多少：每条命令起之前量，超了不执行；单个文件也不超过它（Windows 上不限单个文件）。附加目录与 worktree 不量',
  // 目录不能用的原因
  dirForm: '只收绝对路径或 ~ 开头的写法：{path}',
  dirMissing: '目录不存在或读不到：{path}',
  dirNotDir: '不是目录：{path}',
  dirTooBroad: '不能是用户主目录本身或根目录：{path}',
  dirProtected: '{path} 在受保护的范围里（密钥、凭据、浏览器资料、本应用的数据目录与运行中的代码）',
  dirHoldsProtected: '{path} 里面有受保护的条目（{inner}），范围太大',
  dirOverlaps: '{path} 与这里的主目录、已有的附加目录或会话的 worktree 重叠（{other}）',
  // 指令
  dirDescription: '看与增删附加目录。看与改的是当前会话所在的工作区或聊天窗口那一份，那里的会话共用',
  dirStatusDescription: '列出主目录与附加目录。看的是当前会话所在的工作区或聊天窗口',
  dirAddDescription: '给当前会话所在的工作区或聊天窗口加一个附加目录。那里的会话共用这一份',
  dirRmDescription:
    '从当前会话所在的工作区或聊天窗口去掉一个附加目录。那里的会话共用这一份，都不再有它；目录照 /dir status 列出的写法写',
  dirArgument: '目录：绝对路径，或 ~ 开头的写法。是一个词，名字里带空白时整个加引号',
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
  // 没有可用的沙箱
  sandboxMissing: '没有插件提供沙箱：装上并启用提供沙箱的插件',
  checkSandbox: '沙箱能用',
  checkNoSandbox: '没有可用的沙箱：{reason}',
  checkNoSandboxDetail: '{tiers, list}这几档的命令每条都要批准，批了在本机直接执行',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-reach', language: 'zh-CN', source: SOURCE, locales: { en } });
