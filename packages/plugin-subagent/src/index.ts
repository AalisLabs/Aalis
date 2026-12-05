import { agent } from '@aalis/api-agent'; // 也是本包 declaration merging 的激活点（agent:* 钩子与 agent:prompt 贡献点）
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { ownHostConfig } from '@aalis/api-host-config';
import { MODEL_REF_TEXT } from '@aalis/api-llm';
import { sessionManager } from '@aalis/api-session-manager';
import { sessionSettings } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { backgroundTasks, tools } from '@aalis/api-tools';
import { type BoundOf, config, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { registerSubagents } from './subagents.js';
import { t } from './texts.js';
import { watchTypes } from './types.js';

// =====================================================================
// plugin-subagent：派子代理在子会话里做事，结果交回派它的会话；会话之间传话只有 session_send 一个入口。子代理的建立与送达只有
// 一份实现（subagents.ts），子代理类型在内容目录 types/ 里（types.ts）。
// =====================================================================

const configSchema = defineConfig({
  enabled: { type: 'boolean', label: t('enabledLabel'), default: true, onInvalid: 'error' },
  maxWaitMs: { type: 'number', label: t('maxWaitMsLabel'), default: 300000 },
  // 按会话字段：按派子代理的会话解析，能按群设；1 级可改
  model: {
    type: 'llm-ref',
    label: t('modelLabel'),
    description: t('modelDescription'),
    ...MODEL_REF_TEXT,
    session: { appliesTo: ['owner', 'room'], prominence: 'advanced', unset: t('modelUnset'), minLevel: 1 },
  },
  idleDeleteHours: { type: 'number', label: t('idleLabel'), description: t('idleDescription'), default: 24, min: 0 },
  maxDepth: {
    type: 'number',
    label: t('maxDepthLabel'),
    description: t('maxDepthDescription'),
    default: 3,
    min: 1,
    integer: true,
  },
  maxConcurrent: {
    type: 'number',
    label: t('maxConcurrentLabel'),
    description: t('maxConcurrentDescription'),
    default: 4,
    min: 0,
    integer: true,
  },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    description: t('maxTokensDescription'),
    default: 0,
    min: 0,
    integer: true,
  },
  maxHops: {
    type: 'number',
    label: t('maxHopsLabel'),
    description: t('maxHopsDescription'),
    default: 16,
    min: 1,
    integer: true,
  },
});

const uses = {
  tools: optional(tools),
  events,
  hooks,
  logger,
  config,
  /** 子代理类型在内容目录 types/ 里：激活时读一遍，目录变了重读 */
  storage,
  sessionManager: optional(sessionManager),
  /** 给子会话写类型或子代理模型（assignModel），停下用完预算的回合，空闲通知等它的 idle；不在时这几样做不了 */
  agent: optional(agent),
  /**
   * 会话设置的管理面：建子会话之前取 childMetadata、写子会话的工具分组、按调用者的身份改子会话的设置（setAs）、读本插件的子代理
   * 模型。不在时不建子会话：子会话无法写下父会话此刻的设置
   */
  sessionSettings: optional(sessionSettings),
  /** 任务与传话经它送达（落定时知道）；不在时发不出。结果与空闲通知也只有它收 */
  gateway: optional(gateway),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 子会话在跑的后台任务：有的不到期销毁；不在时没有 */
  backgroundTasks: optional(backgroundTasks),
  /** 类型的提示词经 agent:prompt 给子代理会话；不在时子代理没有类型的提示词 */
  contributions: optional(contributions),
  /** 开始关（信号断开）之后不再做到期销毁；清理等正在往下走的那次做完 */
  lifecycle,
};
export type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-subagent',
  displayName: t('displayName'),
  subsystem: 'agent',
  configSchema,
  uses,
  async apply(caps) {
    const parsed = parseConfig(configSchema, caps.config.use, caps.logger.use);
    if (!parsed.enabled) return;
    const limits = { ...parsed, maxWaitMs: parsed.maxWaitMs || configSchema.maxWaitMs.default };
    const subagents = registerSubagents(caps, limits, caps.sessionSettings.use.fields(configSchema, caps));
    // 类型扫完第一遍才登记 subagent_create：它的说明里列出各类型
    await watchTypes(caps.storage, caps.logger.use, types => subagents.setTypes(types));
  },
});
