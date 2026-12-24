// 本包自己的原文字典：核心配置表单、校验原因与配置错误
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  logLevelLabel: '日志等级',
  logLevelDescription: '日志输出等级',
  stopTimeoutSecondsLabel: '停机等待上限（秒）',
  stopTimeoutSecondsDescription:
    '停机或重启时等插件关完的最长时间。到时还没关完的不再等，把还在关的插件记进日志后退出；0 表示一直等',
  missing: '必填字段缺失',
  expectedGroup: '期望对象（分组），得到 {got}',
  expectedArray: '期望数组，得到 {got}',
  expectedItem: '期望对象元素，得到 {got}',
  expectedString: '期望 string，得到 {got}',
  expectedNumber: '期望有限数值，得到 {got}',
  expectedBoolean: '期望 boolean，得到 {got}',
  expectedChoice: '期望 string 或 number，得到 {got}',
  expectedChoiceItem: '期望 string 或 number 元素，得到 {got}',
  expectedStringItem: '期望 string 元素，得到 {got}',
  expectedMap: '期望对象（映射），得到 {got}',
  expectedStringValue: '期望 string 值，得到 {got}',
  notGroup: '期望对象（分组）',
  notArray: '期望数组',
  notItem: '期望对象元素',
  integer: '期望整数',
  min: '小于下限 {min}',
  max: '大于上限 {max}',
  pattern: '不匹配模式 {pattern}',
  patternHidden: '不匹配模式',
  notOption: '不是可选值（{options, list}）之一',
  notOptionHidden: '不是可选值',
  absolutePath: '须为绝对路径',
  executable: '须为绝对路径或命令名（不含路径分隔符）',
  baseUrl: '须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码',
  reservedKey: '保留键不可用',
  controlCharacter: '夹着换行或别的控制字符',
  secretUnresolved: '引用的密钥 {key} 在宿主的密钥存储里没有值',
  validateFailed: '{reason}',
  validateError: '校验时出错',
  notObject: '配置整体期望对象，改正后生效',
  invalid: '配置项 {path} {reason}，改正后生效',
  missingField: '缺少配置项 {field}，填入后生效',
  missingFieldNote: '缺少配置项 {field}（{note}），填入后生效',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/schema-config', language: 'zh-CN', source: SOURCE, locales: { en } });
