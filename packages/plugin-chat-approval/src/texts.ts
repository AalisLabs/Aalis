// 本插件自己的原文字典：显示名，发在聊天窗口的审批消息、提示与过期行
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '聊天审批',
  request: '需要批准：{tool}',
  approverOwner: '要什么人批：只有 owner',
  approverLevel: '要什么人批：{level, number} 级以上',
  reason: '原因：{value}',
  asks: '申请的项：{value}',
  factCommand: '命令：{value}',
  factCwd: '目录：{value}',
  factFile: '文件：{value}',
  factPatch: '改动：{value}',
  factParams: '参数：{value}',
  clipped: '{head}…（省略 {count, number} 字）…{tail}',
  howToAnswer: '{seconds, number} 秒后本审批卡过期。请回复「同意」审批本操作，发其他内容视为拒绝。',
  howToAnswerGroup:
    '{seconds, number} 秒后本审批卡过期。请引用本卡或 @ 我回复「同意」审批本操作，其他叫到我的内容都视为拒绝。',
  approveTurn: '回复「这一轮都同意」，这一轮里再用这个工具就不再问。',
  alreadySettled: '这张已经处理过。',
  answerRefused: '{who} 回的「{word}」没有生效：{reason}',
  wordApprove: '同意',
  wordApproveTurn: '这一轮都同意',
  unqualifiedOwner:
    '要的人自己批不了这一张，这次已拒绝，这张不能再批。要做的话让我再申请一次，新的卡出来后由 owner 批。',
  unqualifiedLevel:
    '要的人自己批不了这一张，这次已拒绝，这张不能再批。要做的话让我再申请一次，新的卡出来后由 {level, number} 级以上的人批。',
  expired: '{tool} 的审批卡已过期，这次没有执行。',
  cancelled: '{tool} 的审批已撤销。',
  closed: '{tool} 的审批在这里不再受理。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-chat-approval', language: 'zh-CN', source: SOURCE, locales: { en } });
