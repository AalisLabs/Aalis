// 本插件自己的原文字典：显示名，沙箱不能用的原因，spawn 拒绝时的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '系统沙箱',
  noPlatform: '这个系统（{platform}）上还没有沙箱，这一版只支持 macOS、Linux 与 Windows',
  seatbeltFailed:
    'sandbox-exec 5 秒内没有跑起来（{reason}）：它是 macOS 自带的，确认 /usr/bin/sandbox-exec 能执行后重载本插件',
  bwrapFailed:
    'bubblewrap 5 秒内没有跑起来（{reason}）：没装或早于 0.5 的先装上新的（Debian 与 Ubuntu 上是 apt install bubblewrap），装了还不行的多半是系统不许普通用户建隔离环境，做法见本插件的文档；之后重载本插件',
  windowsFailed:
    '微软的 MXC 组件 20 秒内没有跑起来（{reason}）：装好后第一次跑，杀毒软件要先扫一遍它的文件，重载本插件再试。还不行的，它要 Windows 11 24H2 起、装了 2026 年 10 月起的系统更新，Aalis 在登录着的桌面里跑（以服务方式、经远程终端启动的不行），改好后重载本插件',
  windowsMissing:
    '微软的 MXC 组件没装上：它随本插件一起装，包源里取不到时包管理器跳过它、不报错（国内的镜像源可能还没有它），安装时跳过了可选依赖的同样。包源换成官方的（https://registry.npmjs.org），在项目目录里把依赖重新安装一遍，之后重载本插件。从源码跑的实例没有这个组件',
  notEnforced: '试跑时沙箱该拒的没有拒，这台机器上沙箱的规则没有生效',
  killed: '被信号 {signal} 结束',
  exitCode: '退出码 {code}',
  exitCodeSaid: '退出码 {code}：{said}',
  tooMany:
    '要单独保护的位置太多，系统的沙箱一次盖不了，没有执行：可写的目录里 {inside} 处，别处 {outside} 处。可写的目录里多的，把工作目录缩小到用得着的那一处；Linux 上申请写的是还没有的路径时，它最近的已有上级里每一项都算，改成申请写那个上级，或换到项数少的目录里。别处多的是用户主目录、工具链目录里按名字受保护的文件，清理掉不用的，或在触及插件的设置「读写都要批的路径」里去掉用不着的那一类；Windows 上各个盘根目录下的文件夹也各算一处，多的归到一个文件夹里',
  moving: '工作目录里的路径一直在变，沙箱绑不稳，没有执行：多半有别的命令在反复改名或换链接，等它停下再执行',
  unmountable: '沙箱盖不住 {path}：它自己或它所在的目录名字不是 UTF-8，没有执行。先在本机改名或挪走',
  held: '{path} 正被别的程序独占着，这时 Windows 的沙箱起不来，没有执行：等那个程序放开它再执行',
  writeOnly: '{paths, list}只批了写，读也是要批的：这个系统上的沙箱分不开读和写，没有执行。把读与写一起申请再执行',
  socket: '{paths, list}是别的程序开的 socket，沙箱里连不上，没有执行。要用它，申请在本机执行',
  lineTooLong: '命令行太长，Windows 的沙箱里至多约八千个字符，没有执行：写成脚本文件再执行它',
  notRun: '沙箱没起来，命令没有执行：{reason}',
  noCwd: '工作目录 {path} 不在，没有执行',
  remoteCwd:
    '工作目录 {path} 在网络位置，Windows 的沙箱里进不去，没有执行。把工作目录换到本机的盘上；要用网络位置里的文件，申请在本机执行、命令里写完整路径',
  hiddenCwd: '工作目录 {path} 在沙箱里读不到，没有执行。把工作目录换到读得到的地方，或申请读它、申请在本机执行',
  unavailable: '沙箱不能用：{reason}',
  notCredential: '在沙箱里起命令要带触及插件签发的凭据',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-sandbox-os',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
