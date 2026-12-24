// 本包自己的原文字典：审批面的句柄在提供者不在场时回的应答被拒原因，`answer` 之外的结算来源各写什么原因
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  serviceAbsent: '没有审批服务',
  settledUnqualified: '要的人自己批不了',
  settledAbsent: '没人在场',
  settledSubtask: '子会话里不出审批卡',
  settledTimeout: '等待超时',
  settledNextMessage: '卡在等时来了别的消息',
  settledSettingsChanged: '会话的档位、审批设置或权限变了',
  settledTurnEnded: '发起它的调用已停下',
  settledShutdown: '审批服务已停止',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/api-approval', language: 'zh-CN', source: SOURCE, locales: { en } });
