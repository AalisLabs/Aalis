import { estimateTextTokens } from '@aalis/api-llm';
import { memory, visibleText } from '@aalis/api-memory';
import { type SessionHistoryReadResult, type SessionHistoryService, sessionHistory } from '@aalis/api-session-history';
import { accessOf, sessionManager } from '@aalis/api-session-manager';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import { CONTROL_KINDS, formatTimeLabel, type Message } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

// ===== 插件元数据与能力声明 =====

const configSchema = defineConfig({
  enabled: { type: 'boolean', label: t('enabledLabel'), default: true, onInvalid: 'error' },
  maxLimit: {
    type: 'number',
    label: t('maxLimitLabel'),
    default: 100,
    min: 1,
    description: t('maxLimitDescription'),
  },
  defaultLimit: {
    type: 'number',
    label: t('defaultLimitLabel'),
    default: 20,
    min: 1,
    description: t('defaultLimitDescription'),
  },
  includeArchivedDefault: { type: 'boolean', label: t('includeArchivedDefaultLabel'), default: false },
  perMessageMaxChars: {
    type: 'number',
    label: t('perMessageMaxCharsLabel'),
    default: 0,
    description: t('perMessageMaxCharsDescription'),
  },
});

const uses = {
  tools: optional(tools),
  logger,
  config,
  provide,
  memory: optional(memory),
  /** 能不能读目标会话按它的规则判（accessOf）；不在时只能读当前会话 */
  sessionManager: optional(sessionManager),
};
type Caps = BoundOf<typeof uses>;
type HistoryCaps = Pick<Caps, 'memory' | 'logger' | 'sessionManager'>;
type HistoryToolCaps = Pick<Caps, 'tools' | 'logger' | 'memory' | 'sessionManager'>;

type PluginConfig = ConfigOf<typeof configSchema>;

type SessionHistoryResult = Extract<SessionHistoryReadResult, { ok: true }>;

// ===== 时间区间解析（纯函数，单测覆盖见 test/plugins/session-history-range.test.ts） =====

/**
 * 把一个时间值解析为毫秒时间戳。接受：
 * - number：直接当毫秒时间戳（有限值）。
 * - 纯数字字符串：当毫秒时间戳。
 * - ISO 8601 等可被 `Date.parse` 识别、写明年份的字符串。
 * 无法解析时返回 `null`。
 */
export function parseTimestamp(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    // 没写年份的（如历史里的时间标注 12/22 12:30）会被 Date.parse 读成 2001 年
    if (!/^\d{4}[-/]/.test(trimmed)) return null;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * 根据工具入参解析出时间区间 [fromTs, toTs]（毫秒）。
 * - 给定 `since`/`until`（ISO 或毫秒）→ 绝对区间；`until` 省略时取 `now`。
 * - 否则给定 `within_minutes`（正数）→ 相对区间 [now - N 分钟, now]。
 * - 都没给 → 返回 `null`（调用方退回纯条数检索）。
 * 解析失败或区间非法时返回 `{ error }`。
 */
export function resolveTimeRange(
  args: { within_minutes?: unknown; since?: unknown; until?: unknown },
  now: number,
): { fromTs: number; toTs: number } | { error: string } | null {
  const hasSince = args.since != null && args.since !== '';
  const hasUntil = args.until != null && args.until !== '';
  const hasWithin = args.within_minutes != null && args.within_minutes !== '';

  if (hasSince || hasUntil) {
    let fromTs = 0;
    if (hasSince) {
      const parsed = parseTimestamp(args.since);
      if (parsed == null) {
        return { error: `无法解析 since 时间：${String(args.since)}（请用 ISO 8601 或毫秒时间戳）` };
      }
      fromTs = parsed;
    }
    let toTs = now;
    if (hasUntil) {
      const parsed = parseTimestamp(args.until);
      if (parsed == null) {
        return { error: `无法解析 until 时间：${String(args.until)}（请用 ISO 8601 或毫秒时间戳）` };
      }
      toTs = parsed;
    }
    if (fromTs > toTs) return { error: 'since 不能晚于 until' };
    return { fromTs, toTs };
  }

  if (hasWithin) {
    const minutes = Number(args.within_minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return { error: `within_minutes 必须为正数：${String(args.within_minutes)}` };
    }
    return { fromTs: now - minutes * 60_000, toTs: now };
  }

  return null;
}

/** 交给模型的历史不含事件标记（CONTROL_KINDS，如压缩分隔线、指令的回复）：它们不是对话内容 */
const isSaid = (message: Message) => !CONTROL_KINDS.includes(message.kind ?? '');

function formatHistoryMessage(message: Message, index: number, perMessageMaxChars: number): Record<string, unknown> {
  const text = visibleText(message);
  const cut = perMessageMaxChars > 0 && text.length > perMessageMaxChars;
  return {
    index,
    role: message.role,
    // 长的带毫秒时刻与全文几个字，截断了的另写给到第几个字：session_read_message 凭它们接着取。结果太长时截掉的是尾部：时刻与全文
    // 几个字排在正文前面，给到第几个字排在后面，看得到它的，正文也都看到了
    ...(cut || text.length > READ_DEFAULT_CHARS ? { at: message.timestamp, total: text.length } : {}),
    content: cut
      ? `${text.slice(0, perMessageMaxChars)}…[已截断，还剩 ${text.length - perMessageMaxChars} 个字符未展示]`
      : text,
    ...(cut ? { to: perMessageMaxChars } : {}),
    timestamp: typeof message.timestamp === 'number' ? formatTimeLabel(message.timestamp, Date.now()) : null,
    name: message.name ?? null,
    metadata: message.metadata ?? undefined,
  };
}

function createSessionHistoryService(
  { memory, logger, sessionManager }: HistoryCaps,
  cfg: PluginConfig,
): SessionHistoryService {
  return {
    async getHistory(options, callCtx) {
      if (!memory.present) return { error: '没有记忆服务' };
      const store = memory.use;

      const targetSessionId = String(options.sessionId ?? '').trim();
      if (!targetSessionId) return { error: 'sessionId 不能为空' };

      // 会话管理给的取用判定交给 approveFor（门槛与出卡由权限守卫判）
      const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, targetSessionId, 'read')]);
      if (!verdict.ok) return { error: toSource(verdict.reason) };

      const limit = Math.max(1, Math.min(cfg.maxLimit, Math.floor(Number(options.limit) || cfg.defaultLimit)));
      const includeArchived =
        typeof options.includeArchived === 'boolean' ? options.includeArchived : cfg.includeArchivedDefault;

      // 区间检索模式：给定 sinceTs / untilTs 任一即进入。区间查询天然含归档（含完整记录），
      // 故 include_archived 在此模式下不再区分，结果统一回显 includeArchived: true。
      const hasRange = typeof options.sinceTs === 'number' || typeof options.untilTs === 'number';

      try {
        if (hasRange) {
          const fromTs = typeof options.sinceTs === 'number' ? options.sinceTs : 0;
          const toTs = typeof options.untilTs === 'number' ? options.untilTs : Date.now();
          const ranged = await store.getMessagesBySessionRange(targetSessionId, fromTs, toTs);
          // 区间查询按时间升序返回。窗口内超过 limit 时取**最早**的 limit 条（按阅读顺序、与「区间」语义一致），
          // 并以 truncated 明示「窗口内还有更多、请缩小窗口」——不再静默丢弃。
          // 注意：记忆后端的区间查询通常有约 500 条的硬上限，极大窗口可能在后端那步就已截断，故 truncated 为保守信号。
          const said = ranged.filter(isSaid);
          const sliced = said.slice(0, limit);
          const truncated = said.length > sliced.length;
          const result: SessionHistoryResult = {
            ok: true,
            sessionId: targetSessionId,
            count: sliced.length,
            limit,
            includeArchived: true,
            range: { fromTs, toTs },
            ...(truncated ? { truncated: true } : {}),
            messages: sliced.map((message, index) => formatHistoryMessage(message, index + 1, cfg.perMessageMaxChars)),
          };
          return result;
        }

        // 多读一倍再去掉事件标记，取最后 limit 条；还是凑不满时写明略去了几条非对话记录
        const read = includeArchived
          ? await store.getFullHistory(targetSessionId, limit * 2)
          : await store.getHistory(targetSessionId, limit * 2);
        const said = read.filter(isSaid);
        const history = said.slice(-limit);
        const omitted = history.length < limit ? read.length - said.length : 0;
        const result: SessionHistoryResult = {
          ok: true,
          sessionId: targetSessionId,
          count: history.length,
          limit,
          includeArchived,
          ...(omitted > 0 ? { omittedNonConversation: omitted } : {}),
          messages: history.map((message, index) => formatHistoryMessage(message, index + 1, cfg.perMessageMaxChars)),
        };
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.use.warn(`session-history 读取失败 (${targetSessionId}): ${message}`);
        return { error: `读取会话历史失败：${message}` };
      }
    },
  };
}

/** 一次至多取这么多个字，与没写时取的 */
const READ_MAX_CHARS = 10_000;
const READ_DEFAULT_CHARS = 4000;

/**
 * 按字数取一条消息的可见正文里的一段（含归档的）：at 是它的毫秒时刻，同一毫秒有几条时取最长的；跳过前 from 个字，取至多
 * length 个，代理对不拆开。整个结果不超过调用方给模型的上限（resultMaxTokens）：超过的会从尾部截掉，模型看到的就到不了 to
 */
async function readMessage(
  { memory, sessionManager }: Pick<HistoryToolCaps, 'memory' | 'sessionManager'>,
  { sessionId, at, ...span }: ReadArgs,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  if (!memory.present) return { error: '没有记忆服务' };
  const target = sessionId?.trim() || callCtx.sessionId;
  const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, target, 'read')]);
  if (!verdict.ok) return { error: toSource(verdict.reason) };
  const [message] = (await memory.use.getMessagesBySessionRange(target, at, at))
    .filter(isSaid)
    .sort((a, b) => visibleText(b).length - visibleText(a).length);
  if (!message) return { error: `会话 ${target} 里没有时刻是 ${at} 的消息：at 照摘要或历史里给的写` };
  const text = visibleText(message);
  const from = truncateChars(text, Math.max(0, span.from ?? 0)).length;
  // 至少两个字：一个代理对放得下，接着取总能往前走
  const length = Math.min(READ_MAX_CHARS, Math.max(2, span.length ?? READ_DEFAULT_CHARS));
  if (from >= text.length) return { error: `这条消息只有 ${text.length} 个字，前 ${from} 个之后没有了` };
  const part = (chars: number) => {
    const content = truncateChars(text.slice(from), chars);
    return {
      ok: true,
      sessionId: target,
      role: message.role,
      ...(message.name === undefined ? {} : { name: message.name }),
      timestamp: formatTimeLabel(at, Date.now()),
      total: text.length,
      from,
      content,
      // 排在正文后面，同 formatHistoryMessage
      to: from + content.length,
    };
  };
  let fits = 2;
  for (let most = length; fits < most; ) {
    const chars = Math.ceil((fits + most) / 2);
    if (estimateTextTokens(JSON.stringify(part(chars))) <= (callCtx.resultMaxTokens ?? Infinity)) fits = chars;
    else most = chars - 1;
  }
  return part(fits);
}

interface ReadArgs {
  sessionId?: string;
  at: number;
  from?: number;
  length?: number;
}

function registerSessionHistoryTools(
  { tools, logger, ...caps }: HistoryToolCaps,
  historyService: SessionHistoryService,
  cfg: PluginConfig,
): void {
  tools.use.registerGroup({
    name: 'session-history',
    label: t('sessionHistory'),
    summary: t('groupSummary'),
    description: '按 sessionId 读取近期会话历史，用于核实跨会话上下文',
  });

  tools.use.register({
    groups: ['session-history'],
    definition: {
      type: 'function',
      function: {
        name: 'session_get_history',
        description: [
          '按 sessionId 读取指定会话的消息。',
          '两种模式：',
          '①【条数】默认——读最近若干条（limit 控制），不含指令回复等非对话记录；',
          '  凑不满又略去了这类记录时，结果带 omittedNonConversation（略去的条数）。',
          '②【时间区间】给定 within_minutes（最近 N 分钟）或 since/until（绝对区间）时启用——',
          '  取该会话落在区间内的消息（含归档完整记录），按时间正序返回最早的 limit 条；',
          '  窗口内更多时结果带 truncated:true（请缩小时间窗再查）。',
          '适合在用户明确提到另一个会话、需要核实原文上下文、或要查「某段时间里聊了什么」时使用。',
          '能读哪些会话按会话管理的跨会话规则；不要把它当作全局搜索工具，语义检索请用 memory_recall。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description:
                '目标会话的 ID。会话 ID 由系统给，不能按群号或 QQ 号拼：取上下文里给过的会话 ID，或用平台的解析会话 ID 工具（如 onebot_resolve_session_id）查',
            },
            limit: {
              type: 'number',
              description: `读取多少条（区间模式下为区间内上限），默认 ${cfg.defaultLimit}，最多 ${cfg.maxLimit}`,
            },
            include_archived: {
              type: 'boolean',
              description: '是否包含已归档消息（仅条数模式生效；区间模式恒含归档）。默认使用插件配置。',
            },
            within_minutes: {
              type: 'number',
              description: '时间区间：最近 N 分钟内的消息。与 since/until 互斥，后者优先。',
            },
            since: {
              type: 'string',
              description:
                '时间区间下界，ISO 8601（如 2026-06-15T08:00:00Z）或毫秒时间戳。给定 since/until 即进入区间模式。',
            },
            until: {
              type: 'string',
              description: '时间区间上界，ISO 8601 或毫秒时间戳。省略时默认取「现在」。',
            },
          },
          required: ['sessionId'],
          additionalProperties: false,
        },
      },
    },
    // 读=信息暴露向量（可含跨会话日志/记忆）：范围内 1 级起可用、不确认，范围外只限 owner、由守卫一律要确认
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read'],
    handler: async (args, callCtx) => {
      const targetSessionId = String(args.sessionId ?? '').trim();
      if (!targetSessionId) return JSON.stringify({ error: 'sessionId 不能为空' });
      const range = resolveTimeRange(args, Date.now());
      if (range && 'error' in range) return JSON.stringify({ error: range.error });
      const result = await historyService.getHistory(
        {
          sessionId: targetSessionId,
          limit: Number(args.limit) || undefined,
          includeArchived: args.include_archived as boolean | undefined,
          sinceTs: range ? range.fromTs : undefined,
          untilTs: range ? range.toTs : undefined,
        },
        callCtx,
      );
      if ('error' in result || !result.range) return JSON.stringify(result);
      const now = Date.now();
      const { fromTs, toTs } = result.range;
      // 没给起点时服务交的是 0，不写成 1970 年
      const from = fromTs > 0 ? formatTimeLabel(fromTs, now) : undefined;
      return JSON.stringify({ ...result, range: { from, to: formatTimeLabel(toTs, now) } });
    },
  });

  tools.use.register({
    groups: ['session-history'],
    definition: {
      type: 'function',
      function: {
        name: 'session_read_message',
        description:
          '按字数取一条消息里的一段：一条消息很长，摘要只写了开头，或 session_get_history 把它截断了时，用它接着看后面的。' +
          '结果的 total 是全文几个字，to 是取到第几个字，比 total 小就是后面还有，from 写 to 接着取。没看全又没看到 to 的，那一段从它的开头重取。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '消息所在会话的 ID，不写是本会话' },
            at: { type: 'integer', description: '那条消息的毫秒时刻，照摘要或 session_get_history 里那条的 at 写' },
            from: { type: 'integer', description: '前面几个字不要，默认 0' },
            length: { type: 'integer', description: `取几个字，默认 ${READ_DEFAULT_CHARS}，最多 ${READ_MAX_CHARS}` },
          },
          required: ['at'],
          additionalProperties: false,
        },
      },
    },
    // 与 session_get_history 读的是同样的东西
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read'],
    handler: async (args, callCtx) => JSON.stringify(await readMessage(caps, args as unknown as ReadArgs, callCtx)),
  });

  logger.use.info('会话历史读取工具已注册');
}

// ===== 插件入口 =====

export default definePlugin({
  name: '@aalis/plugin-tool-session',
  displayName: t('displayName'),
  subsystem: 'session',
  configSchema,
  uses,
  apply(caps) {
    const parsed = parseConfig(configSchema, caps.config.use, caps.logger.use);
    const maxLimit = Math.min(1000, parsed.maxLimit);
    const cfg: PluginConfig = {
      ...parsed,
      maxLimit,
      defaultLimit: Math.min(Math.floor(parsed.defaultLimit), maxLimit),
      perMessageMaxChars: Math.max(0, parsed.perMessageMaxChars),
    };
    if (!cfg.enabled) return;

    const historyService = createSessionHistoryService(caps, cfg);
    caps.provide.use(sessionHistory, historyService, { label: t('sessionHistory') });
    registerSessionHistoryTools(caps, historyService, cfg);
  },
});
