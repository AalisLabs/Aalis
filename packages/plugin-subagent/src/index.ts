import { agent } from '@aalis/api-agent'; // 也是本包 declaration merging 的激活点（agent:* 钩子与 agent:prompt 贡献点）
import { authority } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { cronEngine } from '@aalis/api-cron-engine';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { MODEL_REF_TEXT } from '@aalis/api-llm';
import { reach } from '@aalis/api-reach';
import { sessionManager } from '@aalis/api-session-manager';
import { sessionSettings } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { backgroundTasks, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { registerSubagents } from './subagents.js';
import { t } from './texts.js';
import { watchTypes } from './types.js';
import { registerWorkflows } from './workflow/index.js';

// =====================================================================
// plugin-subagent：派子代理在子会话里做事，结果交回派它的会话；会话之间传话只有 session_send 一个入口；工作流按 deps 分层执行
// 节点，碰会话的节点经同一套建立与送达。子代理的建立与送达只有一份实现（subagents.ts），子代理类型在内容目录 types/ 里
// （types.ts），工作流在 workflow/ 里。
// =====================================================================

const configSchema = defineConfig({
  enabled: { type: 'boolean', label: t('enabledLabel'), default: true, onInvalid: 'error' },
  maxWaitMs: { type: 'number', label: t('maxWaitMsLabel'), default: 300000, min: 0, live: true },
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
    live: true,
  },
  maxConcurrent: {
    type: 'number',
    label: t('maxConcurrentLabel'),
    description: t('maxConcurrentDescription'),
    default: 4,
    min: 0,
    integer: true,
    live: true,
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
    live: true,
  },
  maxRuns: { type: 'number', label: t('maxRunsLabel'), description: t('maxRunsDescription'), default: 200, live: true },
});

const uses = {
  tools: optional(tools),
  events,
  hooks,
  logger,
  config,
  /**
   * 子代理类型在内容目录 types/ 里：激活时读一遍，目录变了重读。工作流定义在内容目录 workflows/ 里、运行历史在私有目录里，激活时
   * 读回
   */
  storage,
  /** 工作流的 cron 与 interval 触发器经它订阅（cron 按整分钟检查，interval 独立计时），cron 表达式经它校验 */
  cronEngine,
  sessionManager: optional(sessionManager),
  /** 给子会话指定模型（assignModel），停下叫停的与用完预算的回合，等对方空闲；不在时这几样做不了 */
  agent: optional(agent),
  /**
   * 会话设置的管理面：建子会话之前取 childMetadata、写子会话的工具分组、按调用者的身份改子会话的设置（setAs）、读本插件的子代理
   * 模型。不在时不建子会话：子会话无法写下父会话此刻的设置
   */
  sessionSettings: optional(sessionSettings),
  /** 任务与传话经它送达（落定时知道）；不在时发不出。结果与空闲通知也只有它收 */
  gateway: optional(gateway),
  /** 按会话字段的全局层与改了当场生效的几项上限：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 子会话在跑的后台任务：有的不到期销毁；不在时没有 */
  backgroundTasks: optional(backgroundTasks),
  /** 类型的提示词经 agent:prompt 给子代理会话；不在时子代理没有类型的提示词 */
  contributions: optional(contributions),
  /** 开始关（信号断开）之后不再做到期销毁、不再挂触发器；清理等在飞的运行收尾 */
  lifecycle,
  /** 工作流页与类型文件写坏时的「需要处理」；无 WebUI 时工作流照常运行，写坏的只记日志 */
  webui: optional(webuiServer),
  /** 判调用者是不是 owner 定运行身份，判运行身份够不够送进已有会话；缺席时前者按两份名单比，后者节点失败 */
  authority: optional(authority),
  /** 写或删工作流定义之前按定义文件的路径交判定；缺席时这两个工具不可用 */
  reach: optional(reach),
};
export type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-subagent',
  displayName: t('displayName'),
  subsystem: 'agent',
  configSchema,
  uses,
  async apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    if (!cfg.enabled) return;
    const live = liveConfig(configSchema, caps);
    const limits = () => {
      const { maxWaitMs, maxRuns, ...rest } = live();
      return {
        ...rest,
        maxWaitMs: maxWaitMs || configSchema.maxWaitMs.default,
        maxRuns: maxRuns > 0 ? maxRuns : configSchema.maxRuns.default,
      };
    };
    // 节点子代理用完预算、全部停止点在锚会话上时取消运行：运行只在工作流读回之后才有
    let workflows: Awaited<ReturnType<typeof registerWorkflows>> | undefined;
    const fields = caps.sessionSettings.use.fields(configSchema, caps);
    const subagents = registerSubagents(caps, cfg, limits, fields, {
      onRunSpent: runId => workflows?.overBudget(runId),
      onAnchorStopped: workflowId => workflows?.cancelRuns(workflowId),
    });
    // 类型扫完第一遍才登记 subagent_create（它的说明里列出各类型）、才读工作流（节点按类型建子代理）
    await watchTypes(caps, types => subagents.setTypes(types));
    workflows = await registerWorkflows(caps, () => limits().maxRuns, subagents.nodes);
  },
});
