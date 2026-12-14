// 本插件自己的原文字典：显示名与配置项。报错不进字典
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: 'Cloudflare Pages 发布',
  accountIdLabel: 'Cloudflare 账号 ID',
  accountIdDescription: 'Pages 项目所在的账号',
  projectNameLabel: 'Pages 项目名',
  projectNameDescription: '已建好的 Direct Upload 项目，专给作品用：每件作品是它的一个分支',
  labelLabel: '目的地名称',
  labelDescription: '多个 Pages 项目并用时显示的名称',
  apiTokenLabel: 'API 令牌',
  apiTokenDescription:
    '只给这个账号的 Cloudflare Pages 编辑权限。由英文字母、数字与 -._~+/ 组成，末尾可以带 =；首尾的空白会去掉，中间不能有空白',
  apiBaseLabel: 'API 地址',
  apiBaseDescription: '一般不用改；测试时指向本机的替身。末尾不带 /',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-publish-cloudflare',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
