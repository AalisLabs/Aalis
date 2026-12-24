import { fitEntries, largestFitting } from '@aalis/api-llm';
import { type MemoryService, memory, textFinder, visibleText } from '@aalis/api-memory';
import { type SessionHistoryReadResult, type SessionHistoryService, sessionHistory } from '@aalis/api-session-history';
import { accessOf, SESSIONS_PARAM, sessionManager, sessionsToSearch } from '@aalis/api-session-manager';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import {
  archivedLine,
  CONTROL_KINDS,
  formatTimeLabel,
  type Message,
  parseTime,
  type ToolCall,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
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
 * - 数或纯数字字符串：毫秒时间戳，0 是从头。别的早于 1973 年 3 月的不收，多半是别的写法（不带分隔的日期 20261222、按秒的时间戳）。
 * - ISO 8601 等写明年月日的字符串，读法见 schema-message 的 parseTime：没写时区的按进程的时区，只写日期的取那天的 timeOfDay。
 * 无法解析时返回 `null`。
 */
export function parseTimestamp(value: unknown, timeOfDay?: string): number | null {
  if (typeof value === 'number' || (typeof value === 'string' && /^\s*\d+\s*$/.test(value))) {
    const ms = Number(value);
    return ms === 0 || (Number.isFinite(ms) && ms >= 1e11) ? ms : null;
  }
  return typeof value === 'string' ? (parseTime(value, timeOfDay) ?? null) : null;
}

/** 读不成时间的报错后面写明该怎么写：没有那一天、带 T 而有一项只写一位或用斜杠的也读不成，不能只说要写明年月日 */
const TIME_HINT =
  '（写成 2026-12-24、2026-12-24T08:00 这样：年月日写全、有这一天，带 T 的月、日、时、分各两位、用连字符；也可以给毫秒时间戳）';

/**
 * 根据工具入参解析出时间区间 [fromTs, toTs]（毫秒）。
 * - 给定 `since`/`until`（ISO 或毫秒）→ 绝对区间；`until` 省略时取 `now`。只写日期的，`since` 从那天零点起，`until` 到那天的最后一刻。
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
        return { error: `无法解析 since 时间：${String(args.since)}${TIME_HINT}` };
      }
      fromTs = parsed;
    }
    let toTs = now;
    if (hasUntil) {
      const parsed = parseTimestamp(args.until, '23:59:59.999');
      if (parsed == null) {
        return { error: `无法解析 until 时间：${String(args.until)}${TIME_HINT}` };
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

const callLine = ({ function: { name, arguments: args } }: ToolCall) => `[调用 ${name}] ${args}`;

/** 一条消息的全文：可见正文，她调了工具的接着每个调用一行（名字与参数原串）。三个工具的 at、total、from、to 都按它数 */
const fullText = (message: Message) =>
  [visibleText(message), ...(message.toolCalls ?? []).map(callLine)].filter(Boolean).join('\n');

/** text 里跳过前 from 个字之后至多 length 个字的一段，代理对不拆开（from 落在一对中间时从这一对的开头给起）；to 是给到第几个字 */
function spanOf(text: string, from: number, length: number) {
  const skipped = Math.max(0, from);
  const start = truncateChars(text, skipped).length;
  const content = truncateChars(text.slice(start), skipped - start + length);
  return { from: start, content, to: start + content.length };
}

/** 程序派的一条（定时任务、别的会话传来的话）的来源；人说的没有 */
const sourceOf = ({ role, metadata }: Message) =>
  role === 'user' ? metadata?.[WellKnownMetadataKeys.Source] : undefined;

function formatHistoryMessage(message: Message, index: number, maxChars: number): Record<string, unknown> {
  const text = fullText(message);
  // 写文件这类调用的参数可能有几万字，读历史多半不为看它：带调用的一条至多给这么多
  const most = Math.min(maxChars, message.toolCalls?.length ? READ_DEFAULT_CHARS : Infinity);
  const cut = text.length > most;
  const { content, to } = spanOf(text, 0, most);
  return {
    index,
    role: message.role,
    source: sourceOf(message),
    // 长的带毫秒时刻与全文几个字，截断了的另写给到第几个字：session_read_message 凭它们接着取。结果太长时截掉的是尾部：时刻与全文
    // 几个字排在正文前面，给到第几个字排在后面，看得到它的，正文也都看到了
    ...(cut || text.length > READ_DEFAULT_CHARS ? { at: message.timestamp, total: text.length } : {}),
    content: cut ? `${content}…[已截断，还剩 ${text.length - to} 个字符未展示]` : text,
    ...(cut ? { to } : {}),
    timestamp: typeof message.timestamp === 'number' ? formatTimeLabel(message.timestamp, Date.now()) : null,
    name: message.name ?? null,
    // 存档记的别的几项不带：里面有同一份正文、调用参数的又一份，也没有哪个工具收它们
    messageId: message.metadata?.[WellKnownMetadataKeys.MessageId],
  };
}

/** 历史的结果比上限少写这么多 token：调服务的工具还要把时刻换成标签、添上自己的几项 */
const WRAP_TOKENS = 100;

/** 各条（按时间升序）写成历史的结果：放不下时先截短、再少给几条（fitEntries）。about 按留下的几条写别的几项 */
function historyOf(
  wanted: readonly Message[],
  keep: 'earliest' | 'latest',
  about: (given: readonly Message[]) => Omit<SessionHistoryResult, 'ok' | 'count' | 'messages'>,
  perMessageMaxChars: number,
  { resultMaxTokens = Infinity }: ToolCallContext,
): SessionHistoryResult {
  const write = (given: readonly Message[], maxChars: number): SessionHistoryResult => ({
    ok: true,
    count: given.length,
    ...about(given),
    messages: given.map((message, i) =>
      formatHistoryMessage(message, i + 1, Math.min(perMessageMaxChars || Infinity, maxChars)),
    ),
  });
  return fitEntries(wanted, keep, message => fullText(message).length, write, resultMaxTokens - WRAP_TOKENS);
}

/**
 * 接着取的记号（next）：一页末尾那条的毫秒时刻，与那一毫秒里已经给过几条。times 是这一页各条的时刻，这一页自己是从 edge 接着取的
 * 时算上它跳过的 skip 条
 */
const markAfter = (times: readonly (number | undefined)[], edge: number | undefined, skip: number) => {
  const last = times.at(-1);
  return `${last}#${times.filter(time => time === last).length + (last === edge ? skip : 0)}`;
};

/** 起止时刻写的是 next 时拆成时刻与要跳过的条数，不是时原样 */
const readMark = (value: unknown): { at: unknown; skip: number } => {
  const [, at = value, skip = 0] = /^(\d+)#(\d+)$/.exec(String(value)) ?? [];
  return { at, skip: Number(skip) };
};

/** 从 edge 接着取的一页里去掉那一毫秒里已经给过的 skip 条；页里头几条就是那一毫秒的 */
const pastMark = <T>(
  page: readonly T[],
  timeOf: (entry: T) => number | undefined,
  edge: number | undefined,
  skip: number,
) => page.filter((entry, i) => i >= skip || timeOf(entry) !== edge);

/**
 * 会话里 [fromTs, toTs] 内最早的 count 条对话消息，按时间升序（同毫秒按写入序）。一页页读：区间查询一次给几条由记忆后端封顶，
 * 封掉的看不出来
 */
async function saidBetween(
  store: MemoryService,
  sessionId: string,
  { fromTs, toTs }: { fromTs: number; toTs: number },
  count: number,
): Promise<Message[]> {
  const said: Message[] = [];
  for (let after = Math.ceil(fromTs) - 1; ; ) {
    const page = (await store.readEntries(sessionId, { after, limit: count })).map(({ message }) => message);
    said.push(...page.filter(message => isSaid(message) && (message.timestamp ?? 0) <= toTs));
    const lastAt = page.at(-1)?.timestamp ?? toTs;
    if (said.length >= count || page.length < count || lastAt >= toTs) return said;
    after = lastAt;
  }
}

/** 读几条：没写时按配置的缺省，不超过配置的上限 */
const limitOf = (wanted: unknown, cfg: PluginConfig) =>
  Math.max(1, Math.min(cfg.maxLimit, Math.floor(Number(wanted) || cfg.defaultLimit)));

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

      const limit = limitOf(options.limit, cfg);
      const includeArchived =
        typeof options.includeArchived === 'boolean' ? options.includeArchived : cfg.includeArchivedDefault;

      // 区间检索模式：给定 sinceTs / untilTs 任一即进入。区间查询天然含归档（含完整记录），
      // 故 include_archived 在此模式下不再区分，结果统一回显 includeArchived: true。
      const hasRange = typeof options.sinceTs === 'number' || typeof options.untilTs === 'number';

      try {
        if (hasRange) {
          const fromTs = typeof options.sinceTs === 'number' ? options.sinceTs : 0;
          const toTs = typeof options.untilTs === 'number' ? options.untilTs : Date.now();
          const range = { fromTs, toTs };
          const skip = options.skip ?? 0;
          const timeOf = (message: Message) => message.timestamp;
          // 窗口内超过 limit 或放不下时取最早的几条（按阅读顺序），truncated 写明窗口内还有，next 写从哪接着读。多读一条就知道还有没有
          const read = await saidBetween(store, targetSessionId, range, skip + limit + 1);
          const said = pastMark(read, timeOf, fromTs, skip);
          const about = (given: readonly Message[]) => ({
            sessionId: targetSessionId,
            limit,
            includeArchived: true,
            range,
            ...(given.length < said.length
              ? { truncated: true, next: markAfter(given.map(timeOf), fromTs, skip) }
              : {}),
          });
          return historyOf(said.slice(0, limit), 'earliest', about, cfg.perMessageMaxChars, callCtx);
        }

        // 多读一倍再去掉事件标记，取最后 limit 条；还是凑不满时写明略去了几条非对话记录
        const read = includeArchived
          ? await store.getFullHistory(targetSessionId, limit * 2)
          : await store.getHistory(targetSessionId, limit * 2);
        const said = read.filter(isSaid);
        const history = said.slice(-limit);
        const omitted = history.length < limit ? read.length - said.length : 0;
        const about = (given: readonly Message[]) => ({
          sessionId: targetSessionId,
          limit,
          includeArchived,
          ...(given.length < history.length ? { truncated: true } : {}),
          ...(omitted > 0 ? { omittedNonConversation: omitted } : {}),
        });
        return historyOf(history, 'latest', about, cfg.perMessageMaxChars, callCtx);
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
 * 按字数取一条消息的全文（fullText）里的一段（含归档的）：at 是它的毫秒时刻，同一毫秒有几条时取最长的；跳过前 from 个字，取至多
 * length 个，代理对不拆开，整个结果放不下时少取一些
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
    .sort((a, b) => fullText(b).length - fullText(a).length);
  if (!message) return { error: `会话 ${target} 里没有时刻是 ${at} 的消息：at 照摘要或历史里给的写` };
  const text = fullText(message);
  const { from } = spanOf(text, span.from ?? 0, 0);
  // 至少两个字：一个代理对放得下，接着取总能往前走
  const length = Math.min(READ_MAX_CHARS, Math.max(2, span.length ?? READ_DEFAULT_CHARS));
  if (from >= text.length) return { error: `这条消息只有 ${text.length} 个字，前 ${from} 个之后没有了` };
  const part = (chars: number) => {
    const { content, to } = spanOf(text, from, chars);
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
      to,
    };
  };
  return largestFitting(2, length, part, callCtx.resultMaxTokens);
}

const SEARCH_TOOL = 'session_search_messages';
/** 搜索结果的开头：存下的工具结果不带工具名，凭它认出是搜索的结果 */
const SEARCH_HEAD = `{"tool":"${SEARCH_TOOL}"`;
/** 命中的一条至多给这么多个字，命中处前面留这么多个 */
const HIT_CHARS = 240;
const HIT_LEAD = 80;

/** 搜索工具自己以前的调用（经转调入口调的，名字在参数里） */
const isSearch = ({ function: { name, arguments: args } }: ToolCall) =>
  name === SEARCH_TOOL || args.includes(`"${SEARCH_TOOL}"`);

/** 一条里只有搜索工具自己以前的结果或调用：不算命中，不然搜过一次之后每次都先搜到它们 */
const isOwnSearch = (message: Message) =>
  message.role === 'tool'
    ? message.content?.startsWith(SEARCH_HEAD)
    : !visibleText(message) && message.toolCalls?.length && message.toolCalls.every(isSearch);

interface SearchArgs {
  text?: string;
  speaker?: string;
  sessions?: string[];
  since?: string;
  until?: string;
  limit?: number;
}

/** 在能搜的会话里按字、按人、按时间找，从新到旧交回，整个结果放不下时少给几条 */
async function searchMessages(
  { memory, sessionManager }: Pick<HistoryToolCaps, 'memory' | 'sessionManager'>,
  cfg: PluginConfig,
  args: SearchArgs,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  if (!memory.present) return { error: '没有记忆服务' };
  const text = args.text?.trim() ? args.text : undefined;
  const speaker = args.speaker?.trim();
  if (!text && !speaker) return { error: 'text（要找的字）与 speaker（谁说的）至少写一个' };
  const now = Date.now();
  // until 写的是上一页的 next 时，读到那一毫秒为止，去掉那一毫秒里已经给过的几条
  const { at: until, skip } = readMark(args.until);
  const range = resolveTimeRange({ since: args.since, until }, now);
  if (range && 'error' in range) return range;
  const search = sessionsToSearch(sessionManager, callCtx.sessionId, args.sessions);
  if ('error' in search) return search;
  const verdict = await callCtx.approveFor(search.judgments);
  if (!verdict.ok) return { error: toSource(verdict.reason) };

  const listed = sessionManager.present ? sessionManager.use.listSessions().map(session => session.id) : [];
  const find = text === undefined ? undefined : textFinder(text, isSearch);
  const limit = limitOf(args.limit, cfg);
  const found = await memory.use.searchMessages({
    sessionIds: [...new Set([callCtx.sessionId, ...listed])].filter(search.includes),
    text,
    roles: speaker === 'me' ? ['assistant'] : undefined,
    speaker: speaker === 'me' ? undefined : speaker || undefined,
    sinceTs: range?.fromTs,
    untilTs: range?.toTs,
    accept: message => !isOwnSearch(message) && (!find || find(message) !== undefined),
    limit: skip + limit + 1,
  });
  const fresh = pastMark(found.reverse(), ({ message }) => message.timestamp, range?.toTs, skip);
  const messages = fresh.slice(0, limit).map(({ sessionId, message }) => {
    const full = fullText(message);
    const { at: hitAt, call } = find?.(message) ?? { at: 0 };
    // 在调用的参数里的，换成全文里的位置
    const at = call ? full.indexOf(callLine(call)) + callLine(call).indexOf(call.function.arguments) + hitAt : hitAt;
    const { from, content, to } = spanOf(full, Math.min(at - HIT_LEAD, full.length - HIT_CHARS), HIT_CHARS);
    const cut = content.length < full.length;
    return {
      sessionId,
      at: message.timestamp,
      timestamp: formatTimeLabel(message.timestamp ?? 0, now),
      role: message.role,
      source: sourceOf(message),
      name: archivedLine(message.metadata, '').speaker,
      ...(cut ? { total: full.length, from } : {}),
      content,
      // 排在正文后面，同 formatHistoryMessage
      ...(cut ? { to } : {}),
    };
  });
  const page = (count: number) => {
    const given = messages.slice(0, count);
    const times = given.map(({ at }) => at);
    const next = fresh.length > count ? { next: markAfter(times, range?.toTs, skip) } : {};
    return { tool: SEARCH_TOOL, count, ...next, messages: given };
  };
  return largestFitting(Math.min(1, messages.length), messages.length, page, callCtx.resultMaxTokens);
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
  const summary = t('groupSummary');
  tools.use.registerGroup({
    name: 'session-history',
    label: t('sessionHistory'),
    summary,
    description: summary.source,
  });

  tools.use.register({
    groups: ['session-history'],
    definition: {
      type: 'function',
      function: {
        name: 'session_get_history',
        description: [
          '按 sessionId 读取指定会话的消息，不写 sessionId 是本会话。你调了工具的那条，正文后面每次调用一行「[调用 名字] 参数」，',
          '结果是它后面 role 为 tool 的几条。role 为 user 又带 source 的是程序派的（定时任务、别的会话传来的话），不是人说的。',
          '两种模式：',
          '①【条数】默认——读最近若干条（limit 控制），不含指令回复等非对话记录；',
          '  凑不满又略去了这类记录时，结果带 omittedNonConversation（略去的条数）。',
          '②【时间区间】给定 within_minutes（最近 N 分钟）或 since/until（绝对区间）时启用——',
          '  取该会话落在区间内的消息（含归档完整记录），按时间正序返回最早的 limit 条；',
          '  窗口内更多时结果带 truncated:true 与 next：since 照抄 next、until 照旧，接着读后面的。',
          '整个结果放不下时，长的各条先截短（带 at、total、to，用 session_read_message 接着看），还放不下就少给几条、带 truncated:true：',
          '  按条数读的少给更早的，按区间读的少给更晚的。',
          '适合在用户明确提到另一个会话、需要核实原文上下文、或要查「某段时间里聊了什么」时使用。',
          `能读哪些会话按会话管理的跨会话规则；不要把它当作全局搜索工具，按字、按人找用 ${SEARCH_TOOL}，语义检索请用 memory_recall。`,
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description:
                '目标会话的 ID，不写是本会话。会话 ID 由系统给，不能按群号或 QQ 号拼：取上下文里给过的会话 ID，或用平台的解析会话 ID 工具（如 onebot_resolve_session_id）查',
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
                '时间区间下界，ISO 8601（如 2026-06-15T08:00，没写时区的按服务所在的时区，只写日期的从那天 0 点起）或毫秒时间戳，接着上次往后读时照抄上次结果的 next。给定 since/until 即进入区间模式。',
            },
            until: {
              type: 'string',
              description:
                '时间区间上界，ISO 8601（只写日期的到那天结束，要一整天就两头写同一天）或毫秒时间戳。省略时默认取「现在」。',
            },
          },
          additionalProperties: false,
        },
      },
    },
    // 读=信息暴露向量（可含跨会话日志/记忆）：范围内 1 级起可用、不确认，范围外只限 owner、由守卫一律要确认
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read'],
    parallel: true,
    handler: async (args, callCtx) => {
      const { at: since, skip } = readMark(args.since);
      const range = resolveTimeRange({ ...args, since }, Date.now());
      if (range && 'error' in range) return JSON.stringify({ error: range.error });
      const result = await historyService.getHistory(
        {
          sessionId: String(args.sessionId ?? '').trim() || callCtx.sessionId,
          limit: Number(args.limit) || undefined,
          includeArchived: args.include_archived as boolean | undefined,
          sinceTs: range ? range.fromTs : undefined,
          untilTs: range ? range.toTs : undefined,
          skip,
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
    parallel: true,
    handler: async (args, callCtx) => JSON.stringify(await readMessage(caps, args as unknown as ReadArgs, callCtx)),
  });

  tools.use.register({
    groups: ['session-history'],
    definition: {
      type: 'function',
      function: {
        name: SEARCH_TOOL,
        description: [
          '在会话记录里按字、按人、按时间找原话，含归档了的：对话压缩之后要找回当时说的话、跑过的命令，或要查谁在哪说过什么时用。',
          `从新到旧交回命中的各条：at 是毫秒时刻，长的只给命中处前后的一段（total、from、to 与 session_read_message 的同名项一样，拿它接着看），带 next 的是还有更早的，until 照抄 next 接着找。`,
          '要看命中的那条前后说了什么、一次调用做没做成，用 session_get_history，since 与 until 写它前后的时刻。',
          '按意思找用 memory_recall。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description:
                '要找的字，按字面找连着的一段，不分英文大小写，不认通配与正则。你调工具的参数也在找的范围里。与 speaker 至少写一个',
            },
            speaker: {
              type: 'string',
              description: '只要谁说的：写账号（名字后面括号里的那个），你自己写 me',
            },
            sessions: SESSIONS_PARAM,
            since: { type: 'string', description: '从什么时候起，ISO 8601 或毫秒时间戳' },
            until: {
              type: 'string',
              description: '到什么时候为止，写法同 since；接着上次往前找时照抄上次结果的 next',
            },
            limit: { type: 'number', description: `给几条，默认 ${cfg.defaultLimit}，最多 ${cfg.maxLimit}` },
          },
          additionalProperties: false,
        },
      },
    },
    // 与 session_get_history 读的是同样的东西
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read'],
    parallel: true,
    handler: async (args, callCtx) => JSON.stringify(await searchMessages(caps, cfg, args as SearchArgs, callCtx)),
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
