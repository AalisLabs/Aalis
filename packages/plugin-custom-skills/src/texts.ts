// 本插件自己的原文字典：显示名，「技能编写」工具分组的名字与概述
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '用户技能',
  groupLabel: '技能编写',
  groupSummary: '新建、修改、删除用户技能与它的附属文件，把项目里的技能提升到全局',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-custom-skills', language: 'zh-CN', source: SOURCE, locales: { en } });
