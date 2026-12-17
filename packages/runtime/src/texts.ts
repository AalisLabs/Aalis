// 本包自己的原文字典：配置文件与密钥文件的称呼、写在配置文件开头的说明、YAML 报错的说法与位置、拒写说明。它们用在经 WebUI 显示的拒写说明、日志（取原文）
// 与启动时打到终端的报错（取英文），三处共用一份。其余插件加载之前与插件体系之外打到终端的话不进字典，直接写英文
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  configFile: '配置文件',
  secretsFile: '密钥文件',
  // 写在配置文件开头：讲写这个文件时怎样对待注释（见 config-text.ts）
  configHeader: '两行配置之间的整行注释由系统按各项的说明生成，写盘时会改写；要留话请写在行尾（键: 值  # 留言）',
  yamlSyntax: '语法错误',
  yamlPosition: '{code}（第 {line} 行第 {col} 列）',
  yamlInexactInteger: '{path} 处的整数超出能精确表示的范围，要原样保留请加引号写成字符串',
  saveRefused: '{file}有尚未生效的外部修改，为免覆盖已拒绝本次保存（{path}）',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/runtime', language: 'zh-CN', source: SOURCE, locales: { en } });
