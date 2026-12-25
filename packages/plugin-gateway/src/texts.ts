// 本插件自己的原文字典：显示名，agent 不在时的回复，没有适配器接手时写给模型的投递回报（用原文）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '消息流网关',
  agentUnavailable:
    '[系统] agent 服务这会儿不在，或还在重载，这句没有处理，稍后再说一遍；一直这样，用指令 doctor 查看原因。',
  noAdapterNote: '[投递回报] 刚才这条没有发出：没有平台适配器接手。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-gateway', language: 'zh-CN', source: SOURCE, locales: { en } });
