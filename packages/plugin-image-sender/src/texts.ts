// 本插件自己的原文字典：显示名、清理类型、清理回执与回复里标记判定不许的原因
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '图片发送',
  clearTypeImage: '图片缓存',
  clearTypeAudio: '语音缓存',
  clearTypeVideo: '视频缓存',
  cleared: '发出的本机文件的拷贝已清空（{count, number} 个）',
  clearFailed: '发出的本机文件的拷贝清空失败：{error}',
  markupRefused: '回复里的媒体标记出不了卡，判定要问或门槛不够的不发',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-image-sender', language: 'zh-CN', source: SOURCE, locales: { en } });
