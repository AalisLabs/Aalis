// 本插件自己的原文字典：显示名、配置项，两个工具分组的名字与概述，tool.yaml 不合法时的「需要处理」
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '用户工具',
  maxFileBytesLabel: '单个文件的大小上限（字节）',
  maxFileBytesDescription: 'tool.yaml 超过它的不登记；写工具的工具写下的每个文件也按它先拒超大的。',
  maxOutputSizeLabel: '每路输出最多字数',
  toolsGroupLabel: '用户工具',
  toolsGroupSummary: '数据目录与项目里 tool.yaml 写的命令工具',
  authoringGroupLabel: '工具编写',
  authoringGroupSummary: '新建、修改、删除、查看用户工具，把项目里的工具提升到全局',
  invalidTitle: '用户工具 {file} 没有登记',
  invalidDetail: '改好这个文件，下一回合重读后登记。原因：{reason}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-custom-tools', language: 'zh-CN', source: SOURCE, locales: { en } });
