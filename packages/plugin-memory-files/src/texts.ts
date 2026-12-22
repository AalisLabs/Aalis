// 本插件自己的原文字典：显示名、配置项、存放位置解析失败（插件失败原因）、读不出的文件、改动途中被改过的文件与追加到一半失败的文件
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '文件记忆',
  pathLabel: '存放位置',
  pathDescription: '消息与元数据文件所在目录的存储地址（storage URI），如 data:/memory。留空时用 data:/memory。',
  rangeQueryLimitLabel: '范围查询返回上限',
  rangeQueryLimitDescription: '区间消息查询单次返回的最大条数。命中上限会静默截断。按整毫秒分页的读取不受此项限制。',
  crossSessionMaxLimitLabel: '跨会话查询返回上限',
  crossSessionMaxLimitDescription: '跨会话最近消息查询允许的最大条数；调用方请求超过此值会被收窄到此上限',
  pathUnresolvable: '无法解析存放位置 {uri}（检查配置项 path）：{error}',
  lineUnreadable: '消息文件 {file} 第 {line} 行不是有效的消息记录',
  fileChanged: '消息文件 {file} 在改动途中被改过，这次改动没有写入',
  halfLineLeft:
    '消息文件 {file} 追加到一半失败（{error}），截回原来的长度也失败（{truncateError}）：末尾可能有半行，删掉它才能继续读写这个会话',
  metadataUnreadable: '元数据 {namespace}/{key} 读不出（文件 {file}）：{reason}',
  notJsonObject: '内容不是 JSON 对象',
  dataMissing: '缺 data',
  dataNotObject: 'data 不是对象',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-memory-files', language: 'zh-CN', source: SOURCE, locales: { en } });
