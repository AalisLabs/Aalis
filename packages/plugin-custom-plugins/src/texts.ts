// 本插件自己的原文字典：显示名与激活失败的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '数据目录里的插件',
  noDirectorySource: '宿主的插件来源不能从安装集之外的目录装载插件（没有 addDirectory），本插件用不了',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-custom-plugins',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
