// 本插件自己的原文字典：显示名、工具组概述与配置项。工具说明与工具报错给模型看，不在字典里
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '图像生成',
  groupSummary: '用图像模型画照片、插画，或照要求改会话里的图',
  modelLabel: '模型',
  modelDescription: '图像模型的名字，要支持 OpenAI 的图像接口（images/generations 与 images/edits）。',
  qualityLabel: '画质',
  qualityDescription: '原样传给服务商，如 low、medium、high，越高越贵、越慢。留空时不传，由服务商定。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-image-generation',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
