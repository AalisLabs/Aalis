// 本插件自己的原文字典：显示名、配置项与禁言表读不懂时的提示
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '消息流控',
  cooldownSecondsLabel: '回复后冷却（秒）',
  rateLimitWindowLabel: '限速窗口（秒，0=关闭）',
  rateLimitMaxRepliesLabel: '窗口内最大回复数',
  callLimitWindowLabel: '同一个人叫她的计数窗口（分钟）',
  callLimitMaxCallsLabel: '窗口内最多叫几次，再叫按普通消息算（0=不限）',
  badShape: '禁言表顶层不是 JSON 对象',
  loadFailedTitle: '禁言表 {uri} 读不出来，里面的禁言没有生效',
  loadFailedDetail:
    '修好这个文件（能读取、内容是完好的 JSON）后重载本插件；不要里面的禁言就把它移走再重载。修好之前设与解除的禁言只在本次运行生效。原因：{error}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-flow-control', language: 'zh-CN', source: SOURCE, locales: { en } });
