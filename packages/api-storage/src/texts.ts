// 本包自己的原文字典：配置路径写成本机路径时的报错（经插件状态与「需要处理」给人看）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  hostPath: '这里要写 storage URI（<根名>:/<路径>，如 {example}），不能写本机路径 "{path}"',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-storage', language: 'zh-CN', source: SOURCE, locales: { en } });
