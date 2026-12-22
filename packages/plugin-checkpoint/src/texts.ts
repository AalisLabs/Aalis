// 本插件自己的原文字典：显示名与配置项，/clear 的类型显示名与结果行，没回滚成、没撤销成的原因，rootDir 的配置报错
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '回滚检查点',
  rootDirLabel: '存储目录',
  rootDirDescription: '检查点的存放位置，填存储地址（storage URI），默认 data:/checkpoints。',
  maxFileSizeLabel: '单文件大小上限（字节）',
  maxFileSizeDescription: '超过此大小的文件不做内容快照，只记为跳过。',
  keepSessionsLabel: '保留的会话数',
  keepSessionsDescription: '最多保留多少个会话的检查点，每次提交回合后超出的，删去最近一次提交最早的。设为 0 不限。',
  keepTurnsLabel: '每个会话保留的回合数',
  keepTurnsDescription:
    '每个会话最多保留这么多轮的检查点，超出时删去最早的几轮（连同备份），只能回滚最近这么多轮；只有对话的回合也算一轮。设为 0 不限。',
  coverageLabel: '记检查点的会话',
  coverageDescription:
    '哪些会话的回合建检查点，回滚靠它。「按受众」只在受众只有你的会话里记（WebUI、终端与你自己的私聊），群与别人的私聊不记。',
  coverageOff: '不记',
  coverageOwnerOnly: '按受众（只有你时记）',
  coverageAll: '记',
  rootDirNotUri: 'plugin-checkpoint 配置错误：rootDir 不是 storage URI，请写成 <根名>:/<路径>',
  clearType: '检查点（对话回滚存档）',
  clearedAll: '所有检查点已清空（{count, number} 个会话）',
  clearedSession: '当前会话的检查点已清空（{count, number} 轮）',
  noneInSession: '当前会话无检查点',
  clearFailed: '检查点清空失败：{error}',
  clearAllFailed: '{count, number} 个会话的检查点没删掉',
  notSnapshotUnreadable: '未快照（原文件读取失败，不可回滚）',
  notSnapshotDirectory: '未快照（目录或读取失败）',
  notSnapshotSymlink: '未快照（这是链接：删掉的回滚不恢复，要的话手动建回）',
  tooLarge: '文件过大 ({size} > {max})',
  noCheckpoint: 'checkpoint 不存在',
  noCredential: '没有写回：没有回滚方的触及凭据',
  deleteMessagesFailed: '删除消息失败：{error}',
  messagesNotCaptured: '这一轮提交时没取到这一轮的消息，对话没有回滚',
  alreadyRewound: '这一轮的文件已经回滚过，先撤销上次回滚',
  rewinding: '这一轮正在回滚或撤销',
  noUndo: '没有可以撤销的回滚',
  undoNotSaved: '文件回滚完了，撤销记录没存下，不能撤销：{error}',
  undoNotCleared: '撤销完了，清单里的撤销记录没删掉：{error}',
  stateNotRestored: '这个会话的摘要、待办这类状态没能写回：{error}',
  rangeTargetIncomplete: '目标回合没有完整的检查点',
  rangeTargetGone: '目标回合的输入已不在历史中',
  rangeIncomplete: '范围检查点不完整，或预览已过期',
  rangeUnavailable: '范围检查点不可用，或文件已回滚',
  rangePreviewExpired: '范围预览已过期',
  rangeHistoryChanged: '范围回滚期间历史发生变化',
  rangeUndoUnsafe: '回滚后的历史已变化，不能安全撤销',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-checkpoint', language: 'zh-CN', source: SOURCE, locales: { en } });
