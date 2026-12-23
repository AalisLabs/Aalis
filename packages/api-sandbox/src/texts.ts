// 本包自己的原文字典：沙箱事后问新建的受保护文件留不留时，审批卡上的话
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  created:
    '命令跑着的时候它们新出现、换掉或删掉了（也可能是别的程序做的），准了就照现在的样子留着；不准的，新出现的改名挪开，换掉、删掉的链接建回来。{ask}',
  createdReason: '命令结束后才查得出：这个系统上的沙箱当场拦不住新建',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-sandbox', language: 'zh-CN', source: SOURCE, locales: { en } });
