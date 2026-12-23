// 本插件自己的原文字典：显示名、配置项与数据文件读不懂时的提示
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: 'Flat 向量库',
  pathLabel: '存储目录',
  pathDescription: 'JSON 向量文件存储目录（storage URI）。也兼容旧格式「data/vectorstore」。',
  badShape: '向量库文件的内容不是数组',
  loadFailedTitle: '向量库文件 {uri} 读不出来，里面的内容没有加载',
  loadFailedReading:
    '确认配置项 path 的根名写对、这个文件能读取，然后重载本插件。修好之前新收录的内容存不下来，重载之后补收。原因：{error}',
  loadFailedContent:
    '修好这个文件后重载本插件；不要里面的内容就把它移走再重载。修好之前新收录的内容存不下来，重载之后补收。原因：{error}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-vectorstore-flat',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
