// 本插件自己的原文字典：显示名、工具分组名与概述、配置项、/clear 的类型显示名与结果行
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '向量记忆',
  groupLabel: '长期记忆',
  groupSummary: '按关键词找以前的对话',
  searchLabel: '搜索设置',
  topKLabel: '召回条数',
  topKDescription:
    '被动召回最多返回的命中条数，也是主动召回没写条数时的默认值。主动召回最多 15 条，本项大于 15 时按 15。负数按 0 处理，0 不返回命中。',
  timeWeightLabel: '时间权重',
  timeWeightDescription: '0=纯语义，1=纯时间近因',
  userPriorityBoostLabel: '同用户加权系数',
  userPriorityBoostDescription:
    '这一轮发言者本人说的或 @ 到他的命中，正分乘以系数，负分除以系数，零分不变。系数不超过 1 时不加权。',
  perItemMaxCharsLabel: '单条截断字数',
  perItemMaxCharsDescription:
    '每条消息呈现给模型时的字符上限；0 = 不截断（推荐）。超出会以「…[已截断，还剩 N 个字符未展示]」明示。',
  minScoreLabel: '最低相似度阈值',
  minScoreDescription: '最低语义分为 0 到 1。设为 0 时接受负分，始终排除非有限分数。',
  contextExpandLabel: '上下文情景扩展',
  contextExpandDescription: '命中后取它在原会话里前后相邻的消息，还原当时的情景。',
  windowLabel: '扩展窗口',
  windowDescription: '命中前后各取 N 条消息。0 = 仅命中本身，建议 2~5',
  crossSessionLabel: '跨会话也扩展',
  crossSessionDescription: '命中消息来自其他会话时，是否对那个会话也取上下文',
  recallRolesLabel: '召回角色范围',
  recallRolesDescription:
    'AI 自己过去的回复是否作为命中参与召回。「只召回对方」只让对方的消息作为命中，命中前后扩展出的消息不过滤；不论哪档，召回的 AI 回复都标明是 AI 自己说的。',
  recallRolesAll: '对方与 AI 自己都召回',
  recallRolesOthers: '只召回对方（过滤 AI 自己的回复）',
  crossSessionRecallLabel: '跨会话召回',
  crossSessionRecallDescription:
    '开启时，被动召回按会话管理的「自动带进来的会话」筛选命中，memory_recall 不点名时搜「能读到的会话」，点名别的要批。关闭时只召回同一棵会话树中的记忆（本会话、父会话、它们派出的子会话）。会话管理不在时只召回本会话的记忆。',
  clearedAll: '所有向量记忆已清空',
  clearedSession: '向量记忆已清空（{count, number} 条）',
  clearFailed: '向量清空失败：{error}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-memory-vector', language: 'zh-CN', source: SOURCE, locales: { en } });
