// 本插件自己的原文字典：显示名、工具分组名与概述，回复里标记判定不许的原因
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '图片发送',
  groupLabel: '发送文件',
  groupSummary: '发图片、语音、视频与文件，发之前先看看图片',
  markupRefused: '回复里的媒体标记出不了卡，判定要问或门槛不够的不发',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-image-sender', language: 'zh-CN', source: SOURCE, locales: { en } });
