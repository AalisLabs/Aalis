// 本插件自己的原文字典：显示名（同为工具分组名）与分组概述、配置项，/tools 的说明与回复的标题行，/diff 的说明、回复与问句
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '系统工具',
  groupSummary: 'Shell 命令执行、文件操作、系统信息查询、HTTP 请求等系统级工具',
  shellLabel: 'Shell 工具',
  shellEnabledLabel: '启用 Shell 工具',
  maxOutputSizeLabel: '每路输出最多字数',
  fileLabel: '文件工具',
  fileEnabledLabel: '启用文件工具',
  maxReadSizeLabel: '最大读取字节',
  maxSearchBytesLabel: '单次搜索最大扫描字节',
  maxWriteSizeLabel: '最大写入字节',
  systemEnabledLabel: '启用系统工具',
  httpLabel: 'HTTP 工具',
  httpEnabledLabel: '启用 HTTP 工具',
  defaultTimeoutLabel: '默认超时 (ms)',
  defaultTimeoutDescription: 'http_request 的默认超时；http_download 不另设超时，等多久由工具执行器的让出时限管',
  maxResponseSizeLabel: '最大响应字节',
  toolsDescription: '列出所有已注册的机器交互工具',
  toolsHeading: '机器交互工具：',
  diffDescription: '看当前目录 git 工作树的状态与差异',
  diffHeading: 'git 工作树：{dir}',
  diffMore: '其余 {count, number} 行没有列出。',
  diffAsk: '{asks}。确认执行 {command} 吗？',
  diffDeclined: '没有得到确认，没有执行。',
  diffNoGit: '起不了 git：这台机器上没有装 git 或它不在命令的 PATH 里，也可能是当前目录 {dir} 已经不在了。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-tool-system',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
