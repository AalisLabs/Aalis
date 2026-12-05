// 本插件自己的原文字典：配置项
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  modelLabel: '模型',
  timeoutMsLabel: '请求超时 (ms)',
  timeoutMsDescription: '整段上传与识别的最长时间，超时即中止，默认 10 分钟。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-asr-openai', language: 'zh-CN', source: SOURCE, locales: { en } });
