// 本包自己的原文字典：未启动的原因（缺、在等）的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  lacking: '缺少服务 {service}（{trace}）',
  failed: '{path} 失败：{reason}',
  reasonInLog: '原因见日志',
  disabled: '{path} 已停用',
  starting: '等待 {instance} 启动',
  withdrawn: '{path} 在运行但没有提供 {service}',
  unprovided: '没有已装的插件提供',
  unprovidedVia: '{path} → 没有已装的插件提供 {service}',
  cycle: '互相等待成环：{instances, list}',
  cycleVia: '{path} → 互相等待成环：{instances, list}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-doctor', language: 'zh-CN', source: SOURCE, locales: { en } });
