// 本插件自己的原文字典：显示名与回复里标记判定不许的原因
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '图片发送',
  markupRefused: '回复里的媒体标记出不了卡，判定要问或门槛不够的不发',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-image-sender', language: 'zh-CN', source: SOURCE, locales: { en } });
