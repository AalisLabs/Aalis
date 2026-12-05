// 本插件自己的原文字典：显示名、工具分组名与概述，插件配置与按会话字段「子代理模型」的称呼与说明，结果通知与空闲通知给人看的那句
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '子代理',
  groupLabel: '子代理与会话间传话',
  groupSummary: '派子代理并行做事，会话之间传话',
  enabledLabel: '启用子代理工具',
  maxWaitMsLabel: '单次等待最大时长 (ms)',
  modelLabel: '子代理模型',
  modelDescription: '派子代理时子会话用的模型，按派它的会话取，能按群设；子代理类型写了模型的用类型的',
  modelUnset: '不另指定（与本会话相同）',
  idleLabel: '交回后闲置销毁（小时）',
  idleDescription:
    '子会话一轮结束后这么久没有新消息，就连同对话记录销毁，每来一条重新计时。0 即交回结果后立即销毁；有后台任务在运行时不销毁',
  maxDepthLabel: '子代理最多几层',
  maxDepthDescription: '根会话派的子代理是第 1 层；到了这一层的子代理不能再派',
  maxConcurrentLabel: '同时在跑的子代理上限',
  maxConcurrentDescription: '同一棵会话树里同时在跑的子代理最多几个；0 为不限',
  maxTokensLabel: '每个子代理的 token 上限',
  maxTokensDescription: '派出的一个子代理连同它下面各级用掉的输入加输出 token 达到这个数时停下；0 为不限',
  maxHopsLabel: '传话链的层数上限',
  maxHopsDescription: '会话之间一来一回各算一层，链长到了这个数不再往外传话，停下等人来',
  resultNotice: '{names, list}这一轮结束了',
  idleNotice: '{name}现在空闲',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-subagent', language: 'zh-CN', source: SOURCE, locales: { en } });
