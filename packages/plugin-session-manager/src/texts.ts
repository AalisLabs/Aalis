// 本插件自己的原文字典：显示名，取别的会话的配置项，清空连带删除子会话的结果行，取别的会话被拒的原因，删除会话的报错
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '会话管理',
  takeScopeLabel: '取别的会话的范围',
  takeScopeDescription:
    '从别的会话取东西时哪些会话算在范围内：范围内的按工具的范围内门槛，范围外的按普通门槛、不够就请人批。本会话只有本会话与它派出的子任务；同平台是同一平台的会话（终端客户端经 WebUI 连进来，与 WebUI 同属一个平台）；全部不限。一对一私聊与 owner 建的会话不看这一项，按东西的主人认。填错时按本会话',
  takeScopeSession: '本会话',
  takeScopePlatform: '同平台',
  takeScopeAll: '全部',
  childrenDeleted: '已删除 {count, number} 个子会话',
  deleteFailed: '删除会话时 {count, number} 处出错',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-session-manager',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
