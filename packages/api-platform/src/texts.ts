// 本包自己的原文字典：写给模型的文件大小
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  fileSize: '{size, size}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-platform', language: 'zh-CN', source: SOURCE, locales: { en } });
