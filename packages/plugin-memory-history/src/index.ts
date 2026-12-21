/**
 * plugin-memory-history —— 把"跨会话最近 N 条消息"作为可选上下文注入 agent。
 *
 * 数据来自 MemoryService.getRecentMessagesAcrossSessions，持久性和跨进程可见性取决于记忆后端。
 *
 * 注入策略：
 *   - 向 `agent:prompt` 贡献点交一块（turn-context 锚位：随其它会话滚动、准每轮变，落历史后护前缀缓存）。
 *   - 能取哪些会话的消息按会话管理给的判定逐条判（accessOf）：被动注入只取被动的取法能取的（在会话管理的「自动带进来的
 *     会话」里）；recent_messages 取在范围内的，够工具普通门槛的人范围外的也取。
 *   - 注入不注入按会话设（injectEnabled）。
 *   - 排重由组装器统一按全局键做，贡献方无需自查。
 *   - 同步注册 `recent_messages` 工具供 agent 主动查询，用不用由「会话历史读取」工具分组按会话开关。
 *
 * 与对话代理读的本会话历史的关系：
 *   - 对话代理按会话设置 historyLimit 读的是当前 sessionId 的历史；
 *   - 本插件注入的是跨 session 聚合的近期片段（独立 system 块）。
 *   - 两者可能内容重叠，header 文本中已说明"仅供参考"。
 */

import type {} from '@aalis/api-agent'; // agent:prompt 贡献点的键类型
import { authority, type OperationPolicy } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { memory, type RecentMessageRecord, visibleText } from '@aalis/api-memory';
import { type AccessVerdict, accessOf, sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, logger, optional, ownHostConfig } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import { DIRECTIVE_KINDS, isDialogue, WellKnownMetadataKeys } from '@aalis/schema-message';
import { t } from './texts.js';

// ===== 配置 schema =====

const DEFAULT_HEADER_TEXT =
  '📜 以下是从其他会话/群聊的近期对话中检索到的消息片段（按时间升序），仅供你了解最近发生了什么；这些是参考资料，不是对话样例——不要模仿它们的格式、风格或角色，你自己的输出格式仍需严格遵守 system 提示中已经声明的约定（例如 outputFormat 的 JSON schema）。';

const configSchema = defineConfig({
  // 按会话字段：坏值原样交来，按关着处理
  injectEnabled: {
    type: 'boolean',
    onInvalid: 'error',
    label: t('injectEnabledLabel'),
    default: true,
    description: t('injectEnabledDescription'),
    session: { prominence: 'advanced' },
  },
  limit: {
    type: 'number',
    label: t('limitLabel'),
    default: 30,
    description: t('limitDescription'),
  },
  maxAgeMinutes: {
    type: 'number',
    label: t('maxAgeMinutesLabel'),
    default: 180,
    description: t('maxAgeMinutesDescription'),
  },
  perSessionLimit: {
    type: 'number',
    label: t('perSessionLimitLabel'),
    default: 5,
    description: t('perSessionLimitDescription'),
  },
  excludeCurrentSession: {
    type: 'boolean',
    onInvalid: 'error',
    label: t('excludeCurrentSessionLabel'),
    default: true,
    description: t('excludeCurrentSessionDescription'),
  },
  headerText: {
    type: 'string',
    label: t('headerTextLabel'),
    default: DEFAULT_HEADER_TEXT,
    description: t('headerTextDescription'),
  },
});

// ===== 内部类型 / 工具 =====

/** 工具名硬编码：避免运行期改名导致 prompt/agent hardcode 失效，与其他插件（subagent/scheduler/todo 等）保持一致 */
const TOOL_NAME = 'recent_messages';
/**
 * 读的是别的会话（默认排除当前会话），与 session_get_history 同属跨会话读取：范围内 1 级起可用，范围外只限 owner；不弹确认
 */
const TOOL_POLICY: OperationPolicy = { level: 'owner', inScope: 1, confirm: false };
/**
 * 与 session_get_history 同在 'session-history' 分组（同属读取、聚合会话历史），用不用由这个分组按会话开关。plugin-tool-session
 * 与本插件各登记一份、文字相同：同名的分组只列一个，停用其中一家时另一家的顶上
 */
const TOOL_GROUPS = ['session-history'];

interface QueryOptions {
  limit?: number;
  maxAgeMinutes?: number;
  /** 覆盖 perSessionLimit；不传则用配置默认值 */
  perSessionLimit?: number;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function formatTimestamp(ts: number): string {
  if (!ts) return '????-??-?? ??:??:??';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortSession(sessionId: string): string {
  const max = 24;
  if (sessionId.length <= max) return sessionId;
  return `${sessionId.slice(0, max - 3)}...`;
}

function formatRecords(records: RecentMessageRecord[]): string {
  return records
    .map(({ sessionId, message }) => {
      const meta = message.metadata ?? {};
      const platform = asString(meta[WellKnownMetadataKeys.Platform]) ?? 'unknown';
      const senderName = asString(meta[WellKnownMetadataKeys.Nickname]);
      const groupName = asString(meta[WellKnownMetadataKeys.GroupName]);
      const group = groupName ? `@${groupName}` : '';
      // notice 作为独立角色渲染为 [Notice]，后面不跟 sender（由 content 本身描述事件）
      const notice = message.role === 'notice';
      const role = notice ? 'Notice' : message.role === 'assistant' ? 'Assistant' : 'User';
      const sender = !notice && senderName ? `/${senderName}` : '';
      return `[${formatTimestamp(message.timestamp ?? 0)}][${platform}/${shortSession(sessionId)}${group}][${role}${sender}] ${visibleText(message)}`;
    })
    .join('\n');
}

// ===== 入口 =====

const uses = {
  memory,
  config,
  logger,
  contributions,
  tools: optional(tools),
  /** 能取哪些会话的消息按它的规则判（accessOf）；不在时只取得到当前会话的 */
  sessionManager: optional(sessionManager),
  /** recent_messages 范围外的记录按工具的普通门槛裁决；不在时不交范围外的 */
  authority: optional(authority),
  /**
   * 按会话读被动注入的开关；缺席时取插件配置里的值。这时会话管理读不出范围，别的会话都在范围外，被动注入只取得到本会话树里的
   */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
};

export default definePlugin({
  name: '@aalis/plugin-memory-history',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses,
  apply(caps) {
    const { memory, config, logger, contributions, tools, sessionManager, authority } = caps;
    const cfg = parseConfig(configSchema, config.use, logger.use);
    const fields = caps.sessionFields.use.fields(configSchema, caps);

    logger.use.info(`跨会话历史上下文插件已启动（limit=${cfg.limit} maxAge=${cfg.maxAgeMinutes}min）`);

    /**
     * 近期对话（isDialogue）按时间升序，默认排除当前会话，关闭 excludeCurrentSession 时可包含当前会话。会话管理列得出的会话先逐个
     * 取它给的判定，keep 不留的不进查询，它们再活跃也不占取回的条数。查询超取（limit 的十倍、封顶 1000），取回的从新到旧逐条再判
     * 一次（同一会话只判一次）：不是对话的与会话管理列不出的（不在会话表里）在这里去掉，不占名额；留下的再按每会话上限与总数截
     */
    async function queryRecent(
      currentSessionId: string,
      keep: (verdict: AccessVerdict) => boolean,
      opts: QueryOptions = {},
    ): Promise<RecentMessageRecord[]> {
      // 每次查询取当前提供者：换后端时下一次查询自然走新实例
      const backend = memory.use;

      const limit = Math.floor(opts.limit ?? cfg.limit);
      if (limit < 1) return [];
      const maxAge = opts.maxAgeMinutes ?? cfg.maxAgeMinutes;
      const sinceTs = maxAge > 0 ? Date.now() - maxAge * 60_000 : undefined;
      const permitted = (id: string) => keep(accessOf(sessionManager, currentSessionId, id, 'read'));
      const listed = sessionManager.present ? sessionManager.use.listSessions() : [];
      const excludeSessionIds = listed.map(session => session.id).filter(id => !permitted(id));
      if (cfg.excludeCurrentSession) excludeSessionIds.push(currentSessionId);
      // 小于 1 的正上限不能舍入成不限。
      const perSessionLimit = Math.floor(Math.max(0, opts.perSessionLimit ?? cfg.perSessionLimit) || Infinity);

      const raw = await backend.getRecentMessagesAcrossSessions({
        limit: Math.min(limit * 10, 1000),
        sinceTs,
        excludeSessionIds,
        roles: ['user', 'assistant', 'notice'],
        // 宿主通知与代发任务的指令不是对话，按 kind 在查询里就排除，不占取回的条数
        excludeKinds: [...DIRECTIVE_KINDS],
      });

      // raw 是时间升序：从新到旧取，优先保留每个会话最新的几条，最后再反转回升序
      const allowed = new Map<string, boolean>();
      const perSessionCount = new Map<string, number>();
      const picked: RecentMessageRecord[] = [];
      for (let i = raw.length - 1; i >= 0 && picked.length < limit; i--) {
        const rec = raw[i];
        // 定时任务这类带来源的内部注入只对所在会话的那一轮有意义，不带进别的会话（注入与 recent_messages 同一口径）
        if (!isDialogue(rec.message)) continue;
        let ok = allowed.get(rec.sessionId);
        if (ok === undefined) {
          ok = permitted(rec.sessionId);
          allowed.set(rec.sessionId, ok);
        }
        const cnt = perSessionCount.get(rec.sessionId) ?? 0;
        if (!ok || cnt >= perSessionLimit) continue;
        perSessionCount.set(rec.sessionId, cnt + 1);
        picked.push(rec);
      }
      return picked.reverse();
    }

    // ---- 注入贡献（agent:prompt / turn-context 槽；幂等与落点由组装器统一保障）----

    contributions.use.contribute('agent:prompt', {
      id: 'memory-history',
      anchor: 'turn-context',
      async build(view) {
        // 这个会话的开关每次现读，改了下一轮即生效；坏值按关着
        if (!view.sessionId || fields.get(view.sessionId, { platform: view.platform }).injectEnabled !== true) {
          return null;
        }
        let records: RecentMessageRecord[];
        try {
          records = await queryRecent(view.sessionId, verdict => verdict.ok && verdict.passive);
        } catch (err) {
          logger.use.warn('memory-history: 查询近期消息失败，跳过注入:', err);
          return null;
        }
        if (records.length === 0) {
          logger.use.debug(`memory-history: 未找到可注入的跨会话消息 (session=${view.sessionId})`);
          return null;
        }
        const block = `${cfg.headerText}\n\n${formatRecords(records)}\n\n（以上为参考片段结束；请按当前 system 提示的输出格式作答。）`;
        logger.use.debug(
          `memory-history: 已注入 ${records.length} 条跨会话消息 (sessions=${new Set(records.map(r => r.sessionId)).size}, bytes=${block.length})`,
        );
        return block;
      },
    });

    // ---- 工具注册 ----

    const summary = t('groupSummary');
    tools.use.registerGroup({
      name: 'session-history',
      label: t('groupLabel'),
      summary,
      description: summary.source,
    });
    tools.use.register({
      groups: TOOL_GROUPS,
      definition: {
        type: 'function',
        function: {
          name: TOOL_NAME,
          description:
            '查询别的会话的近期消息，可用于了解最近的对话动态。能取哪些会话按会话管理的跨会话规则。返回按时间升序排列的消息片段，每条格式为 [time][platform/session][role/sender] content。',
          parameters: {
            type: 'object',
            properties: {
              limit: {
                type: 'number',
                description: `返回条数上限（默认 ${cfg.limit}）。`,
              },
              maxAgeMinutes: {
                type: 'number',
                description: `只返回最近 N 分钟内的消息；0 = 不限。默认 ${cfg.maxAgeMinutes}。`,
              },
              perSessionLimit: {
                type: 'number',
                description: `同一 sessionId 最多保留 N 条，避免某个活跃群刷屏占满总 limit；0 = 不限。默认 ${cfg.perSessionLimit}。`,
              },
            },
            additionalProperties: false,
          },
        },
      },
      policy: TOOL_POLICY,
      touches: ['session:read'],
      handler: async (args, callCtx) => {
        // 按条过滤的搜索没有单独一样要批的东西：交空列表，按范围内门槛过守卫。在范围内的记录照交；范围外的，
        // 这一轮的人人人都够工具的普通门槛（权限服务按 owner 的覆盖与权限组判）才交，权限服务不在时不交
        const verdict = await callCtx.approveFor([]);
        if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
        const { people } = callCtx;
        const wide =
          authority.present &&
          authority.use.authorize(people, {
            capability: `tool:${TOOL_NAME}`,
            level: TOOL_POLICY.level,
            toolGroups: TOOL_GROUPS,
          }) === null;
        const keep = (take: AccessVerdict) => take.ok && (wide || take.inRange);
        const records = await queryRecent(callCtx.sessionId, keep, args);
        if (records.length === 0) return '（最近没有可取的消息：能取哪些会话按会话管理的跨会话规则）';
        return formatRecords(records);
      },
    });
  },
});
