// 本插件自己的原文字典：显示名、服务标签、配置项、/clear 的类型与结果行、压缩没压成的原因、压缩进度的几句
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  compacting: '正在压缩对话',
  compacted: '对话已压缩',
  compactionFailed: '压缩失败',
  clearType: '会话摘要',
  budgetRatioLabel: '摘要预算',
  budgetRatioDescription:
    '压缩后摘要（连同保留的原文）的目标长度，按这个会话自动压缩线的比例算。至少 {min} token，最多压缩线的四分之一，其余限制见文档。',
  compressAtLabel: '自动压缩线',
  compressAtDescription: '用量到上下文窗口的这个比例时压缩；0 表示不按用量压缩（条数线照样起作用）',
  sessionModelLabel: '用会话的模型压缩',
  sessionModelDescription:
    '接着这个会话的上下文压缩：用会话的模型，能用上缓存；花费按会话的模型算。关着时用 llm 服务给本插件挑的模型',
  whenIdleLabel: '闲时压缩',
  whenIdleDescription: '一轮结束后静置一阵、没有新的一轮就压缩一次，省得模型服务的缓存过期后整份重读',
  idleSecondsLabel: '闲时压缩：静置多久（秒）',
  idleSecondsDescription: '要比缓存留的时间短，如缓存留 5 分钟就填 240',
  idleCompressAtLabel: '闲时压缩：用量下限',
  idleCompressAtDescription: '用量到自动压缩线的这个比例才压；其中大半压不掉的不压',
  displayName: '记忆摘要',
  compressionLabel: '会话压缩',
  noChatModel: '没有可用的对话模型',
  modelFailed: '摘要模型调用失败：{error}',
  filtered: '摘要输出被过滤，无法压缩',
  outputTruncated:
    '摘要模型在输出上限处停下，没写完；思考也算在上限里。常这样就把它的「后台调用档位」调低，或调大它的「最大 Token」（至多用到「上下文长度」的四分之一，不够时连它一起调大；上限由服务商报的，调了没用）',
  emptySummary: '摘要模型返回了空内容',
  windowTooSmall: '摘要模型的上下文窗口（{contextLength}）装不下提示词、已有摘要与摘要的输出上限（{maxTokens}）',
  clearedDuring: '压缩期间会话被清空或回滚',
  invalidSummary: '会话摘要或判定记录损坏',
  notRewindable: '那时的摘要没记下压到了哪一条（之前的版本存下的），换不回去',
  historyChanged: '压缩期间历史被改动',
  busy: '这个会话正在压缩，稍后再试',
  noMemory: '没有记忆服务',
  clearedAll: '所有会话摘要已清空',
  clearedSession: '当前会话摘要已清空',
  clearFailed: '摘要清空失败：{error}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-memory-summary',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
