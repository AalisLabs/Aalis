// 本插件自己的原文字典：显示名，发在聊天窗口的审批消息（子会话里的另有子任务一行）、提示与过期行
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '聊天审批',
  request: '需要批准：{tool}',
  asker: '谁要的：{who}',
  askerSeveral: '谁要的：这一轮有几个人说话',
  approverOwner: '要什么人批：只有 owner',
  approverLevel: '要什么人批：{level, number} 级以上',
  reason: '原因：{value}',
  asks: '申请的项：{value}',
  subtask: '子任务：{chain}',
  chainStep: '{head} › {tail}',
  factCommand: '命令：{value}',
  factCwd: '目录：{value}',
  factFile: '文件：{value}',
  factPatch: '改动：{value}',
  factParams: '参数：{value}',
  clipped: '{head}…（省略 {count, number} 字）…{tail}',
  howToAnswer:
    '能批的人引用这条消息回复「同意」{turn, select, yes {或「这一轮都同意」（这一轮里再要这个工具不再问）} other {}}，或「拒绝」加原因；要的人回复「拒绝」可以撤掉它；{minutes, number} 分钟内不回按过期。',
  howToAnswerSeveral:
    '能批的人引用这条消息回复「同意」{turn, select, yes {或「这一轮都同意」（这一轮里再要这个工具不再问）} other {}}，或「拒绝」加原因；{minutes, number} 分钟内不回按过期。',
  answerElsewhere: '这条审批无法在这里应答，请到 WebUI 或终端处理。',
  alreadySettled: '这张已经处理过。',
  answerRefused: '{who} 回的「{word}」没有生效：{reason}',
  wordApprove: '同意',
  wordApproveTurn: '这一轮都同意',
  wordDeny: '拒绝',
  unqualifiedOwner:
    '要的人自己批不了这一张，这次已拒绝。要做这件事需要 owner 批准：owner 可以在网页上批，或在这里引用卡回复「同意」。',
  unqualifiedLevel: '要的人自己批不了这一张，这次已拒绝。要做这件事需要 {level, number} 级以上的人引用卡回复「同意」。',
  expired: '{tool} 的审批已过期。',
  cancelled: '{tool} 的审批已撤销。',
  closed: '{tool} 的审批在这里不再受理。',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-chat-approval', language: 'zh-CN', source: SOURCE, locales: { en } });
