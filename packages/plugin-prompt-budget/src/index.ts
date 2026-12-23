/**
 * @aalis/plugin-prompt-budget —— 暴露 Prompt 预算自检工具
 *
 * 设计动机：@aalis/plugin-agent 已 emit `token:usage` 事件（含 11 桶 breakdown），
 * plugin-session-server 订阅它，WebUI 据此画出拆分表。但 AI 自己跑在工具循环里时，
 * 没有看 WebUI 的机会——需要一个**主动 query** 路径，让模型怀疑"是不是 prompt 太大了"
 * 时能立即查到当前 session 的最新预算消耗。
 *
 * 实现：监听 `token:usage` 事件维护 sessionId → 最新 usage 缓存，注册
 * `prompt_budget_info` 工具供 AI 查询。零业务逻辑，纯只读 introspection。
 */

import type { TokenUsageEvent } from '@aalis/api-agent';
import { events } from '@aalis/api-events';
import { accessOf, sessionManager } from '@aalis/api-session-manager';
import { tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import { formatTimeLabel } from '@aalis/schema-message';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { t } from './texts.js';

/** 事件契约形状来自 @aalis/api-agent 的 TokenUsageEvent，本插件只追加入库时刻 */
interface TokenUsage extends TokenUsageEvent {
  /** 本插件追加：记录入库时刻，方便 AI 判断数据新鲜度 */
  observedAt: number;
}

const uses = {
  /** 声明为可选：没有工具服务时本插件照常激活，缓存先暂存，工具服务上线即补登记 */
  tools: optional(tools),
  events,
  lifecycle,
  logger,
  /** 能不能查别的会话按它的规则判（accessOf）；不在时只能查当前会话 */
  sessionManager: optional(sessionManager),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-prompt-budget',
  displayName: t('displayName'),
  subsystem: 'agent',
  uses,
  apply(caps) {
    registerBudgetTool(caps);
  },
});

function registerBudgetTool({ tools, events, lifecycle, logger, sessionManager }: Caps): void {
  /** sessionId → 最新一次的 token:usage 快照（派生只读，逐出后 AI 重查即重算）；有界防长跑泄漏 */
  const cache = createBoundedMap<string, TokenUsage>({ max: 500, ttlMs: 6 * 60 * 60 * 1000 });

  events.use.on('token:usage', u => {
    if (!u || typeof u.sessionId !== 'string') return;
    cache.set(u.sessionId, { ...u, observedAt: Date.now() });
  });

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'prompt_budget_info',
        description:
          '查询当前 session 最近一次 LLM 调用的 prompt token 预算消耗。' +
          '当你怀疑「system prompt 过大」「上下文快满了」或想验证压缩 / 工具裁剪是否生效时使用。' +
          '返回 11 桶 breakdown（system / persona / memorySummary / memoryVector / skills / ' +
          'platform / systemOther / history / toolResults / toolDefs / reservedForReply）' +
          '及 used / contextWindow / usageRatio。' +
          '注意：数据由上一次 LLM 调用 emit，刚启动或未调用时返回 noData。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description:
                '可选。默认使用当前调用 session（callCtx.sessionId）；传入可查询其他会话，能查哪些按会话管理的跨会话规则。',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    touches: ['session:read'],
    parallel: true,
    handler: async (args, callCtx) => {
      const sessionId = (args.sessionId as string) || callCtx.sessionId;
      const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, sessionId, 'read')]);
      if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
      const u = cache.get(sessionId);
      if (!u) {
        return JSON.stringify({
          noData: true,
          sessionId,
          advice:
            '本 session 尚未产生 token:usage 事件（可能是首轮调用前或本 session 从未调过 LLM）。' +
            '在 LLM 至少调用一次后再查询本工具即可。',
        });
      }
      const now = Date.now();
      const tag =
        u.usageRatio >= 0.85 ? 'CRITICAL' : u.usageRatio >= 0.7 ? 'WARN' : u.usageRatio >= 0.5 ? 'INFO' : 'OK';
      // top3 提示哪几个桶最大。breakdown 里的 injectors 是 Record 不是 token 数，
      // 混进来会让比较器返回 NaN——排序结果按规范即未定义，故先滤掉非数值项。
      const buckets = Object.entries(u.breakdown)
        .filter((e): e is [string, number] => typeof e[1] === 'number')
        .sort((a, b) => b[1] - a[1]);
      const top3 = buckets.slice(0, 3).map(([k, v]) => ({ name: k, tokens: v }));
      // advice 不写死压缩阈值、也不断言压缩插件在场：阈值是记忆压缩插件自己的配置项，
      // 该插件未装时根本没有自动压缩。对模型只讲它自己能做的事。
      const compressionNote =
        '历史压缩不由模型发起，由记忆压缩插件按阈值自动触发、WebUI 亦可手动；你能做的是减少后续工具输出体量。';
      const advice =
        u.usageRatio >= 0.85
          ? `上下文几乎用尽。建议：清理 toolResults / 缩减 system prompt。${compressionNote}`
          : u.usageRatio >= 0.7
            ? `上下文压力较高。${compressionNote}`
            : '预算健康，无需干预。';
      return JSON.stringify({
        sessionId,
        ageMs: now - u.observedAt,
        observedAt: formatTimeLabel(u.observedAt, now),
        tag,
        used: u.used,
        contextWindow: u.contextWindow,
        usageRatio: Number(u.usageRatio.toFixed(4)),
        maxTokens: u.maxTokens,
        tokenBudget: u.tokenBudget,
        breakdown: u.breakdown,
        top3,
        advice,
      });
    },
  });

  lifecycle.use.onDispose(() => cache.clear());
  logger.use.info('prompt_budget_info 工具已注册');
}
