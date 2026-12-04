// 本插件自己的原文字典：显示名，沙箱不能用的原因，spawn 拒绝时的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '系统沙箱',
  noPlatform: '这个系统（{platform}）上还没有沙箱，这一版只支持 macOS',
  probeFailed: 'sandbox-exec 跑不起来（{reason}）：它是 macOS 自带的，确认 /usr/bin/sandbox-exec 能执行后重载本插件',
  killed: '被信号 {signal} 结束（含 5 秒超时）',
  exitCode: '退出码 {code}',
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
