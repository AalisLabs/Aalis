// ----- 记忆服务接口 -----
import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import type { HookContextMap } from '@aalis/api-hooks'; // 也是 declaration merging 的锚点（下方 HookContextMap 增强）
import { defineService, type Logger } from '@aalis/core';
import { isTextRef, type TextRef } from '@aalis/schema-i18n';
import {
  CONTROL_KINDS,
  isPersonSpeech,
  type Message,
  stripSenderPrefix,
  type ToolCall,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';

/** 优先使用消息的可见正文，避免把结构化回复的外层字段当作正文。 */
export function visibleText(m: Message): string {
  const visible = m.metadata?.[WellKnownMetadataKeys.VisibleContent];
  return typeof visible === 'string' ? visible : (m.content ?? '');
}

/** 按字面替换正文，替换文本中的美元符也原样写入。 */
export function replaceLiteral(content: string, from: string, to: string): string {
  return content.replaceAll(from || /(?:)/gu, () => to);
}

export function unreadableKeys(keys: string[], entries: MetadataEntry[]): string[] {
  const readable = new Set(entries.map(e => e.key));
  return keys.filter(key => !readable.has(key));
}

/** 跨会话最近消息查询参数 */
export interface RecentMessagesAcrossSessionsQuery {
  /** 最大返回条数（按 timestamp DESC 取最近 N 条；最终返回时升序） */
  limit: number;
  /** 仅返回 timestamp >= sinceTs 的消息（毫秒）；省略则不限 */
  sinceTs?: number;
  /** 排除这些 sessionId（通常排除当前会话避免与会话内 history 重复） */
  excludeSessionIds?: string[];
  /** 只返回这些角色的消息 */
  roles: Array<Message['role']>;
  /**
   * Kind 黑名单：排除 `message.kind ∈ excludeKinds` 的条目。
   * 典型用法：`excludeKinds: ['event-marker', 'cross-session-delegation']` 屏蔽控制类与委派类。
   */
  excludeKinds?: string[];
}

/** 按字、按人、按时间搜消息（searchMessages）：给了的几项都要对上 */
export interface MessageSearchQuery {
  /** 只在这些会话里搜，空数组时什么都搜不到 */
  sessionIds: readonly string[];
  /** 含这段文字（不是空串，调用方保证），怎样算含见 {@link textFinder} */
  text?: string;
  /** 只要这些角色的消息 */
  roles?: ReadonlyArray<Message['role']>;
  /**
   * 只要这个账号的人说的（isPersonSpeech）：元数据的 UserId 是它，或发送者标签写着它。两者不同的是从别的平台往房间里说的：标签写他在
   * 房间那个平台的账号
   */
  speaker?: string;
  /** 时间戳（毫秒）的下界与上界，两头都含 */
  sinceTs?: number;
  untilTs?: number;
  /** 调用方另加的判断：对得上别的几项的再问它，交回 false 的不算，不占 limit */
  accept?: (message: Message) => boolean;
  /** 多于这么多条时取最近的，照带条数的读法 */
  limit: number;
}

/** 正则里的记号转义成它们自己：交给别的正则引擎时用它，RegExp 的 source 会把行分隔符改写成 \u2028，PCRE 不认 */
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 按字面找 text 的正则写法，只有英文字母不分大小写（i 标志还会认全角字母、带变音符的字母等）；带 u 标志用，半个代理对对不上整个的 */
const literal = (text: string) => escapeRegExp(text).replace(/[a-z]/gi, c => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/**
 * 接在 (要找的字) 后面：它的开头不在 JSON 串的一个转义序列中间（\n 的 n、\u8bed 的几位）。连着的反斜杠两个两个成对，单出来的那个
 * 起一个转义序列。写在后面是对上了字才往前看，长的参数里找不到时不变慢
 */
const NOT_INSIDE_ESCAPE = String.raw`(?<!(?<!\\)(?:\\\\)*\\(?:u[\da-fA-F]{0,3})?\1)`;

/**
 * text 在 JSON 串里的几种写法（不含两头的引号）：非 ASCII 的字有的照写、有的写成 \uXXXX；& < > 与两个行分隔符也有的写成 \uXXXX
 * （Go 的缺省写法）
 */
export function inJson(text: string): string[] {
  const coded = (written: string, chars: RegExp) =>
    written.replace(chars, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const plain = JSON.stringify(text).slice(1, -1);
  const forms = [plain, coded(plain, /[&<>\u2028\u2029]/g)];
  return [...new Set([...forms, ...forms.map(form => coded(form, /[^\x20-\x7e]/g))])];
}

/**
 * 在一条消息里找 text（不是空串）的头一处，没有时回 undefined。按字面找连着的一段，只有英文字母不分大小写。先找可见正文
 * （{@link visibleText}），整个落在发送者前缀里的不算：不然搜一个人的名字时他说的每一句都算。再找工具调用的参数，skip 认的调用
 * 除外：参数存的是模型给的 JSON 串，按 {@link inJson} 的写法找，不从一个转义序列的中间算起（\nowner 里没有 now）。交回的 at 是在
 * 正文或那次调用（call）的参数里的第几个字
 */
export function textFinder(text: string, skip?: (call: ToolCall) => boolean) {
  const said = new RegExp(literal(text), 'u');
  const passed = new RegExp(`(${inJson(text).map(literal).join('|')})${NOT_INSIDE_ESCAPE}`, 'u');
  return (message: Message): { at: number; call?: ToolCall } | undefined => {
    const visible = visibleText(message);
    const label = message.metadata?.[WellKnownMetadataKeys.SenderLabel];
    const own = stripSenderPrefix(visible, typeof label === 'string' ? label : undefined);
    // 命中的末尾要过了前缀：从前缀末尾往前退 text 的长度减 1 起找
    const from = Math.max(0, visible.length - own.length - text.length + 1);
    const at = visible.slice(from).search(said);
    if (at >= 0) return { at: from + at };
    for (const call of message.toolCalls ?? []) {
      if (skip?.(call)) continue;
      const at = call.function.arguments.search(passed);
      if (at >= 0) return { at, call };
    }
  };
}

/**
 * 一条消息合不合 query 里会话与时间之外的几项，事件标记不合。各家后端都由它定：经查询语言筛的后端先在库里粗筛（只许多给，不许漏），
 * 再逐条过它，别另写一份判法
 */
export function searchMatcher({ text, roles, speaker, accept }: MessageSearchQuery): (message: Message) => boolean {
  const find = text === undefined ? undefined : textFinder(text);
  const saidBy = (message: Message) => {
    const { [WellKnownMetadataKeys.UserId]: userId, [WellKnownMetadataKeys.SenderLabel]: label } =
      message.metadata ?? {};
    return (
      isPersonSpeech(message) &&
      (userId === speaker || label === speaker || (typeof label === 'string' && label.endsWith(`(${speaker})`)))
    );
  };
  return message =>
    !CONTROL_KINDS.includes(message.kind ?? '') &&
    (!roles || roles.includes(message.role)) &&
    (speaker === undefined || saidBy(message)) &&
    (!find || find(message) !== undefined) &&
    (!accept || accept(message));
}

/** 跨会话查询结果条目 */
export interface RecentMessageRecord {
  sessionId: string;
  message: Message;
}

/** `listMetadata` 的一条结果。 */
export interface MetadataEntry {
  key: string;
  data: Record<string, unknown>;
  /**
   * 最后写入时间（毫秒时间戳）。
   *
   * 应用层据此按时间清理（如平台适配器对合并转发的持久化用它做 7 天惰性回收）。
   *
   * 读不到写入时间时为 0（如外部写入、缺该字段的条目），条目本身照常返回。
   */
  updatedAt: number;
}

/**
 * `commitMetadata` 的一条操作。`put` 覆盖写，`del` 删除（不存在则忽略）。`put` 给了 updatedAt（毫秒时间戳，非负整数，调用方
 * 保证）时照它记这一条的写入时间，不给时记此刻：拷贝时保留原来的写入时间
 */
export type MetadataOp =
  | { op: 'put'; namespace: string; key: string; data: Record<string, unknown>; updatedAt?: number }
  | { op: 'del'; namespace: string; key: string };

/** 完整历史里的一条：消息与它归档了没有 */
export interface HistoryEntry {
  message: Message;
  archived: boolean;
}

export function storedEntries(entries: readonly HistoryEntry[]) {
  return entries.map(({ message, archived }) => ({ message: storedMessage(message), archived }));
}

export const last = <T>(items: readonly T[], n: number) => items.slice(Math.max(0, items.length - n));

export function queryLimit(value: number) {
  return Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)));
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalString = (value: unknown) => value === undefined || typeof value === 'string';

function segment(value: unknown) {
  if (!isRecord(value)) return false;
  if (value.type === 'text') return typeof value.content === 'string';
  if (value.type === 'rejected') return typeof value.reason === 'string' || isTextRef(value.reason);
  if ([value.startTime, value.endTime].some(n => n !== undefined && !Number.isFinite(n))) return false;
  if (value.type === 'reasoning_text')
    return typeof value.content === 'string' && (value.tokens === undefined || Number.isFinite(value.tokens));
  return (
    value.type === 'tool_call' &&
    typeof value.name === 'string' &&
    isRecord(value.args) &&
    optionalString(value.result) &&
    optionalString(value.callId)
  );
}

/** 从持久化记录读回的消息。工具参数保留原串，调用方按工具定义解析。 */
export function isStoredMessage(m: unknown): m is Message & { timestamp: number } {
  return (
    isRecord(m) &&
    Number.isSafeInteger(m.timestamp) &&
    typeof m.role === 'string' &&
    (typeof m.content === 'string' || m.content === null) &&
    [m.kind, m.reasoningContent, m.toolCallId, m.name].every(optionalString) &&
    (m.metadata === undefined || isRecord(m.metadata)) &&
    (m.segments === undefined || (Array.isArray(m.segments) && m.segments.every(segment))) &&
    (m.toolCalls === undefined ||
      (Array.isArray(m.toolCalls) &&
        m.toolCalls.every(
          c =>
            c?.type === 'function' &&
            typeof c.id === 'string' &&
            typeof c.function?.name === 'string' &&
            typeof c.function.arguments === 'string',
        )))
  );
}

export type ArchiveVerifier = (selected: readonly Message[]) => void;

/** JSON 文本里落单的代理项的转义（JSON.stringify 把它写成 \udXXX，成对的照字符写出）；「\\」整个匹配掉，它后面的 u 不是转义 */
const LONE_SURROGATE_ESCAPE = /\\\\|\\ud[89a-f][0-9a-f]{2}/g;

/**
 * 值存下的样子：按 JSON 存（同 JSON.parse(JSON.stringify(value))：值为 undefined 的键去掉、数组里的 undefined 成 null、Date
 * 成 ISO 字符串、NaN 与 Infinity 成 null），字符串（含对象的键）里落单的代理项（半个 UTF-16 字符）换成 U+FFFD。交出的是拷贝；
 * 不可序列化的（循环引用、BigInt）抛错。四家后端写消息的各字段（见 {@link storedMessage}）与元数据的 data 都经它
 */
export function storedValue<T>(value: T): T {
  const json = JSON.stringify(value).replace(LONE_SURROGATE_ESCAPE, matched =>
    matched === '\\\\' ? matched : '\\ufffd',
  );
  return JSON.parse(json) as T;
}

/**
 * 一条消息存下的样子，四家后端写入前都经它，读回的就是它（见 {@link MemoryService.saveMessage}）：只留 role、kind、content、
 * reasoningContent、toolCalls、toolCallId、name、timestamp、metadata、segments；content 没给时为 null，timestamp 没给时补此刻；
 * 其余字段为 undefined 或 null 时没有；值经 {@link storedValue}
 */
export function storedMessage(message: Message): Message & { timestamp: number } {
  return storedValue({
    role: message.role,
    kind: message.kind ?? undefined,
    content: message.content ?? null,
    reasoningContent: message.reasoningContent ?? undefined,
    toolCalls: message.toolCalls ?? undefined,
    toolCallId: message.toolCallId ?? undefined,
    name: message.name ?? undefined,
    timestamp: message.timestamp ?? Date.now(),
    metadata: message.metadata ?? undefined,
    segments: message.segments ?? undefined,
  });
}

/**
 * 带条数的读法（getHistory、getFullHistory 的 limit，getRecentMessagesAcrossSessions、searchMessages 的 query.limit，
 * updateMessageContent 的 recentLimit）一个规则：条数是非负整数或 Infinity（调用方保证），为 0 时返回空（updateMessageContent 一条都不改），
 * 为 Infinity 时返回全部（getRecentMessagesAcrossSessions 照样收窄到后端配置的上限）
 */
export interface MemoryService {
  /**
   * 存一条消息，四家存的字段与读回的一样（{@link storedMessage} 是这条规则）：
   * - 只存 role、kind、content、reasoningContent、toolCalls、toolCallId、name、timestamp、metadata、segments；别的字段（images、
   *   audios、replay 与不认识的）不存，调用方不能指望读回来。
   * - content 没给时存 null；timestamp 没给时补写入时刻。其余字段为 undefined 或 null 时不存，读回时值为 undefined；空串、空数组、
   *   空对象照存。
   * - 值按 JSON 存：嵌套里值为 undefined 的键去掉、数组里的 undefined 成 null、Date 成 ISO 字符串、NaN 与 Infinity 成 null。
   * - 字符串（含嵌套的值与对象的键）里落单的代理项换成 U+FFFD。
   * 改写已有消息的 replaceMessageAt（正文与元数据）、updateMessageContent（要换的与换成的文字）照同一规则存
   */
  saveMessage(sessionId: string, message: Message): Promise<void>;
  /**
   * 最近 limit 条活跃（未归档）对话消息，按时间升序（同毫秒按写入序）。条数只数对话消息：schema-message 的 CONTROL_KINDS
   * （回合记录、压缩分隔线这类事件标记）不发给模型，不占条数。读出的是第 limit+1 新的那条对话消息之后的全部活跃消息，夹在
   * 其间的标记一并带回；对话消息不超过 limit 条时是全部活跃消息
   */
  getHistory(sessionId: string, limit?: number): Promise<Message[]>;
  clearSession(sessionId: string): Promise<void>;
  /**
   * 归档一段：把最早的 count 条活跃消息（顺序与 getHistory 相同：时间，同毫秒按写入序）标为归档，其中 keep 列出的位置（这一段
   * 里从 0 数的下标）不归档、原样留在活跃历史里；返回归档条数。
   * count 与 keep 按位置数，事件标记也占位置（与按条数读不同），即 getHistory(sessionId, Infinity) 里的位置。
   *
   * - count 与 keep 的元素都是非负整数（调用方保证），count 为 0 时什么都不归档；大于活跃条数时这一段就是全部活跃消息。
   *   keep 里落在这一段之外的下标不起作用，重复的下标与一个相同。
   * - verify 在后端选定这段活跃记录时同步核对，抛错则不归档。核对与写入使用同一组记录，插入不会挤掉选中的消息。
   * - sqlite 与 inmemory 全成或全不成。mongodb 的 updateMany 可能只归档一部分。files 先追加归档文件，
   *   替换活跃文件失败时尝试截回追加前的长度。两步之间崩溃或截回失败时，两份文件可能都有同一条消息。
   * - 归档的消息不再进 getHistory；getFullHistory 照样有，按原来的顺序（留下的与归档的照时间交错）。
   */
  archiveSpan(
    sessionId: string,
    span: { count: number; keep: readonly number[] },
    verify?: ArchiveVerifier,
  ): Promise<number>;
  /**
   * 取消归档：归档的消息里时间戳晚于 after 的（-Infinity 时是全部）与时间戳在 at 里的恢复成活跃，返回恢复的条数。恢复的照原来的次序
   * （时间，同毫秒按写入序）排回活跃历史，完整历史不变。回滚对话时用它撤掉回滚到的那一刻之后的压缩归档。
   * sqlite、inmemory 全成或全不成；mongodb 可能只恢复一部分；files 先追加到活跃文件再从归档文件删掉，两步之间崩溃时两份文件可能
   * 都有同一条消息
   */
  restoreArchived(sessionId: string, span: { after: number; at: readonly number[] }): Promise<number>;

  /**
   * 清空所有会话的所有消息和归档。**不含元数据**：各命名空间由归属插件挂 `memory:clear`
   * 中间件自行清理（后端不知道哪个命名空间属于哪一层，一并删掉会连带清掉用户没选的类型）。
   */
  clearAll(): Promise<void>;
  /** 获取完整历史（含已归档消息），用于 UI 展示：最近 limit 条，事件标记也占条数（界面要画它们） */
  getFullHistory(sessionId: string, limit?: number): Promise<Message[]>;
  /** 活跃（未归档）对话消息的条数，与 getHistory 按条数读同一口径：getHistory(sessionId, Infinity) 里不属于 CONTROL_KINDS 的条数 */
  countHistory(sessionId: string): Promise<number>;

  // ----- 范围查询（后端可限制单次返回条数，超出部分静默截断） -----

  /** 范围查询：取指定会话内 [fromTs, toTs] 区间的消息（按时间升序，同毫秒按写入序）。 */
  getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]>;

  /**
   * 跨会话取最近 N 条消息（按 timestamp 升序返回），供"跨会话历史注入"等场景使用。
   *
   * 实现需保证：
   * - 仅返回未归档（archived=false）消息
   * - 按 `timestamp DESC` 取最近 `limit` 条后再升序输出
   * - 按 `query.excludeSessionIds` / `query.roles` / `query.sinceTs` 过滤
   * - 返回结果中每条带 `sessionId`，调用方可据此区分来源
   */
  getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]>;

  /**
   * 按字、按人、按时间搜消息：合 query 的对话消息（含归档，不含 CONTROL_KINDS）里最近 limit 条，按时间升序。同毫秒的先后每次
   * 一样（接着往前取的一方靠它不重不漏），同一会话里按写入序。能搜哪些会话由调用方先定，写进 query.sessionIds
   */
  searchMessages(query: MessageSearchQuery): Promise<RecentMessageRecord[]>;

  // ═══════════════════════════════════════════════════════════════════════
  // 结构化元数据存储
  //
  // 元数据只约定按命名空间与键读写，载荷的筛选与索引由使用方负责。
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * 保存结构化元数据（namespace 隔离，key 唯一）。data 照 {@link storedValue} 的规则存，四家读回的一样（同消息的值：按 JSON
   * 存，落单的代理项换成 U+FFFD）；不可序列化的（循环引用、BigInt）抛错，什么都不写
   */
  saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void>;
  /** 读取元数据，没有这一条时为 undefined。条目读不出（数据损坏、不是对象）时抛错，点名 namespace 与 key */
  getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined>;
  /**
   * 列出指定 namespace 下所有元数据条目。
   *
   * 读不出的条目（数据损坏、不是对象）跳过并由后端记 warn（点名 namespace 与 key），不让整个命名空间读失败。
   * 按本方法枚举键删不掉这些条目：整体清空命名空间用 {@link clearMetadataNamespaces}。
   */
  listMetadata(namespace: string): Promise<MetadataEntry[]>;
  /**
   * 列出指定 namespace 下全部条目的键，不读 data，读不出的条目也列出。
   *
   * 用途是按命名空间整体清理（经 {@link clearMetadataNamespaces}）：listMetadata 跳过读不出的条目，按它枚举键
   * 会把这些条目留在库里。
   */
  listMetadataKeys(namespace: string): Promise<string[]>;
  /** 删除元数据条目 */
  deleteMetadata(namespace: string, key: string): Promise<void>;
  /**
   * 批量提交一组元数据变更。
   *
   * **要的是「一次调用交付整批」，不是速度**（实测 500 条批量写只快 1.1×）。没有它的时候，
   * 会话管理的刷盘是「逐条 saveMetadata + 全表扫删孤儿」，任何一条抛错
   * 就停在半新半旧，而它已经把 dirty 置 false、下一次 debounce 不会重试。
   *
   * ⚠️ **原子性按后端分档，不是统一承诺** —— 不要按「要么全成要么全不成」来依赖它：
   * - **sqlite**：真事务，全成或全不成，并发读不撕裂。
   * - **inmemory**：先整批序列化再同步落，等价于事务。
   * - **mongodb**：`bulkWrite({ordered:true})`，**不是事务**（多文档事务要求副本集，而本项目
   *   对单机部署也要能用）。语义是「按序执行、遇错即停」：失败点之前的写已生效、之后的未执行，
   *   不会乱序，但会停在半新半旧；大批量还会被驱动分批，并发读能采到中间态。
   * - **files**：一条一个文件，按序一条条换上，与 mongodb 同一档：遇错即停，失败点之前的已生效，并发读能采到中间态。
   *
   * 因此调用方要么容忍半新半旧、要么自己具备重试能力（如会话管理每次写全量快照，
   * 失败后 dirty 复位、下次自愈）。
   *
   * 各条的 `data` 照 saveMetadata 的规则存；有一条不可序列化（循环引用、BigInt）时抛错，整批不生效。
   */
  commitMetadata(ops: readonly MetadataOp[]): Promise<void>;

  /** 指定会话 content 含 oldText 的消息（含归档）里最近的 recentLimit 条，把 oldText 替换为 newText，返回受影响的条数 */
  updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit?: number): Promise<number>;

  /**
   * 把指定会话里这个时间戳的消息（含归档，归档与否不变）的正文与元数据换成给的，返回改到的条数。同一会话里经消息存档写下的
   * 各条时间戳各不相同，按它认得出是哪一条
   */
  replaceMessageAt(
    sessionId: string,
    timestamp: number,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<number>;

  /** 按时间戳批量删除指定会话的消息（用于回滚整轮对话），返回实际删除条数 */
  deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number>;

  // ----- 拷贝：把一家的全部内容读出来、写进另一家 -----

  /** 有消息（活跃或归档）的全部会话 id，次序不定 */
  listSessions(): Promise<string[]>;
  /**
   * 按完整历史的次序（同 getFullHistory：时间，同毫秒按写入序）读一页，各带归档与否：时间戳晚于 after 的前 limit 条，最后一条
   * 所在那一毫秒的整组都带上（所以可能多于 limit 条）；after 不给时从头读。把一页最后一条的时间戳当 after 读下一页，读到空页
   * 为止，拼起来就是完整历史，同毫秒的一组不会拆在两页。limit 是正整数（调用方保证）
   */
  readEntries(sessionId: string, page: { after?: number; limit: number }): Promise<HistoryEntry[]>;
  /**
   * 按给的次序接在这个会话完整历史的末尾，归档与否照给的，消息照 saveMessage 的规则存：同毫秒的几条读回时就是给的先后。
   * 各条的时间戳按次序不降，且不早于这个会话里已有的（调用方保证）。拷贝把读出的一页页依次写进空会话，读回的与读出的逐条
   * 一样。一次调用的原子性按后端分档：sqlite 与 inmemory 全成或全不成；mongodb 是一次有序的 insertMany，files 先写归档文件
   * 再写活跃文件，都不是事务，中途出错时可能只写进了一部分
   */
  appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void>;
  /** 有元数据的全部命名空间，次序不定（后端自己记账用的不算） */
  listMetadataNamespaces(): Promise<string[]>;
}

/** clearMetadataNamespaces 的 info 里最多点名几条读不出的条目 */
const UNREADABLE_NAMED_LIMIT = 10;

/**
 * 整体清空若干命名空间，返回各命名空间删掉的键（与 namespaces 同序）。全部删除在一次 commitMetadata 里提交，
 * 原子性按后端分档（见 commitMetadata）。
 *
 * 按 listMetadataKeys 列键，读不出的条目与其余条目一并删除，并记一条 info 点名（namespace/key）。
 * 「读不出」就是 listMetadata 跳过的那些：列出的键里 listMetadata 没有返回的。列键与读取是两次查询，
 * 其间被并发删除的条目也会记为读不出。
 */
export async function clearMetadataNamespaces(
  mem: MemoryService,
  namespaces: readonly string[],
  logger: Pick<Logger, 'info'>,
): Promise<string[][]> {
  const listed: string[][] = [];
  const unreadable: string[] = [];
  for (const namespace of namespaces) {
    const keys = await mem.listMetadataKeys(namespace);
    for (const key of unreadableKeys(keys, await mem.listMetadata(namespace))) unreadable.push(`${namespace}/${key}`);
    listed.push(keys);
  }
  await mem.commitMetadata(
    namespaces.flatMap((namespace, i) => listed[i].map(key => ({ op: 'del' as const, namespace, key }))),
  );
  if (unreadable.length > 0) {
    const omitted = unreadable.length - UNREADABLE_NAMED_LIMIT;
    logger.info(
      `清理时一并删除了 ${unreadable.length} 条读不出的数据：${unreadable.slice(0, UNREADABLE_NAMED_LIMIT).join('、')}` +
        (omitted > 0 ? ` 等（另有 ${omitted} 条未列出）` : ''),
    );
  }
  return listed;
}

declare module '@aalis/api-hooks' {
  interface HookContextMap {
    /**
     * 记忆清除钩子（统一编排）。清消息历史的发起方（第一方是 `/clear` 与会话管理删会话）经 agent 的 `AgentService.clearing`
     * 跑整条链：先停下并按住这些会话再清，期间到的输入清完再处理；直接跑这条链的，期间到的输入照常开轮、回了话又被清掉。会话留着的
     * （不是删会话），外面再包一层网关的 `GatewayService.clearing`：没包的，清空之前到、还没轮到的宿主注入之后仍开一轮
     */
    'memory:clear': {
      /** 清除范围: session=当前会话, all=全局 */
      scope: 'session' | 'all';
      /** 指定清除的类型（为空则全部清除），取值是 {@link ClearTypeContribution} 登记的 id */
      types?: string[];
      /** 当前会话 ID（scope=session 时必填） */
      sessionId?: string;
      /**
       * 各子系统报告的结果（由中间件填充）。
       *
       * `type` 是这一行所属的清理类型。处理某个清理类型的插件经贡献点 `memory:clear-type` 登记它，并在各行标注它，成败都标：
       * `/clear` 只认登记了的类型，对显式要求的每个类型核对有没有标注它的行，没有就回报「没有已启用的插件处理这一类型」。
       * `context` 只标在清消息历史的那一行上，成败都标（{@link historyCleared} 按它判）；随消息历史一起清的别的数据不标。
       * 只在清理全部会话时清的数据（跨会话的），由处理它的插件在会话级清理、types 显式含它时自己推一行未清理的结果。
       * `message` 给人看，要自己写明成败（`/clear` 每行原样列出，不按 `success` 另加标记），可以是文字对象（@aalis/schema-i18n），
       * `/clear` 按会话的语言回给发指令的人；写日志的取 toSource。
       */
      results: Array<{ source: string; type?: string; success: boolean; message: string | TextRef }>;
    };
  }
}

/**
 * 一个清理类型：处理它的插件登记，`/clear -t` 的可选项、帮助里的说明与认不认这个类型都按登记表现取。同一类型可由几家登记
 * （如几家写入方都清图片），显示名取收集次序里第一家的
 */
export interface ClearTypeContribution {
  /** 类型名：`/clear -t` 的写法，也是 memory:clear 结果行的 type */
  id: string;
  /** 显示名，可以是文字对象 */
  label: string | TextRef;
}

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'memory:clear-type': ClearTypeContribution;
  }
}

/**
 * memory:clear 在 next() 之后：这次清了消息历史（没指定类型或类型含 context），结果里消息历史的各行（type 为 context）都清成了。
 * 清空之后要连带做事的中间件按它判，消息历史没清成就不动
 */
export function historyCleared(data: HookContextMap['memory:clear']): boolean {
  if (data.types && !data.types.includes('context')) return false;
  const history = data.results.filter(result => result.type === 'context');
  return history.length > 0 && history.every(result => result.success);
}

/**
 * 会话里最近 n 条消息，按时间升序：读含归档的历史（getFullHistory）。exhausted 为真时没有更早的了：读回的不到 n 条（事件标记也占
 * 条数）。n 是非负整数或 Infinity（同带条数的读法）
 */
export async function readRecent(
  memory: Pick<MemoryService, 'getFullHistory'>,
  sessionId: string,
  n: number,
): Promise<{ messages: Message[]; exhausted: boolean }> {
  const messages = await memory.getFullHistory(sessionId, n);
  return { messages, exhausted: messages.length < n };
}

/**
 * 会话里时间戳早于 before 的最近 limit 条 keep 认的消息，按时间升序；before 不给时不截。经 {@link readRecent} 读：头一次读
 * 2 × limit 条，截完、筛完不够 limit 条且没读完时，读的条数加倍再读。读聊天记录当上下文的一方（触发判定的窗口、识图的前文）按当前
 * 这一条的 recordedAt 截：它一到就记进了聊天记录，判定与识别期间之后到的话也已在历史里。limit 是非负整数或 Infinity（同带条数的读法）
 */
export async function recentBefore<T extends Message>(
  memory: Pick<MemoryService, 'getFullHistory'>,
  sessionId: string,
  { before, limit, keep }: { before?: number; limit: number; keep: (message: Message) => message is T },
): Promise<T[]> {
  if (limit === 0) return [];
  for (let want = 2 * limit; ; want *= 2) {
    const { messages, exhausted } = await readRecent(memory, sessionId, want);
    const picked = messages.filter((m): m is T => (before === undefined || (m.timestamp ?? 0) < before) && keep(m));
    if (picked.length >= limit || exhausted) return picked.slice(-limit);
  }
}

/**
 * 会话里从 since 这一刻起 keep 认的全部消息（window，时间戳不早于 since），连同 since 之前最近 lead 条 keep 认的（lead），都按
 * 时间升序。经 {@link readRecent} 读（含归档）：头一次读 2 × (lead + 1) 条，读回的最早一条还不早于 since（没读全 since 之后的）
 * 或 lead 不够、又没读完时，读的条数加倍再读。提取窗口（上一批之后的全部对话、各句的前文）经它读。lead 是非负整数
 */
export async function readSince(
  memory: Pick<MemoryService, 'getFullHistory'>,
  sessionId: string,
  { since, lead, keep }: { since: number; lead: number; keep: (message: Message) => boolean },
): Promise<{ lead: Message[]; window: Message[] }> {
  for (let want = 2 * (lead + 1); ; want *= 2) {
    const { messages, exhausted } = await readRecent(memory, sessionId, want);
    const before = messages.filter(m => (m.timestamp ?? 0) < since && keep(m));
    const reached = messages.length > 0 && (messages[0].timestamp ?? 0) < since;
    if (exhausted || (reached && before.length >= lead)) {
      return {
        lead: last(before, lead),
        window: messages.filter(m => (m.timestamp ?? 0) >= since && keep(m)),
      };
    }
  }
}

// ----- 记忆变更事件契约 -----
//
// 动了已落库的消息、或把消息按原来的时间写进历史的一方发通知：删除由动手的检查点发（回滚），改写由改写的一方发（消息存档给发出的附件补上
// 识图描述、改写图片描述的工具写回描述），插入由检查点（撤销范围回滚放回消息）与消息存档（补记漏掉的入站）发。消费方：向量记忆
// （按会话与时间戳删掉、重收录或补收派生的向量）、会话服务（history:changed 时通知订阅的客户端重新取快照）、agent（删掉了量过的话，
// 之后不照那时量出的用量折算）。
declare module '@aalis/api-events' {
  interface EventMap {
    /** 某会话的若干消息被按时间戳删除（回滚等场景），下游存储应同步清理 */
    'memory:messages-deleted': [payload: { sessionId: string; timestamps: number[] }];
    /**
     * 某会话已落库的消息正文被改写（如出站附件补上识图描述）：改写的一方在改写成功后发，messages 是改写后的整条（时间戳不变）。
     * 建派生索引的下游按会话与时间戳换掉旧条目
     */
    'memory:messages-rewritten': [payload: { sessionId: string; messages: Message[] }];
    /**
     * 消息按它原来的时间写进了某会话的历史，可能落在已有的各条之间（撤销范围回滚放回的、事后补记的）：写的一方写完后发，timestamps
     * 是真写下的各条的时间戳，中途失败时只含已写下的。按时间顺序读历史、可能已读过那一段的下游据此补上
     */
    'memory:messages-inserted': [payload: { sessionId: string; timestamps: number[] }];
    /** 某会话的历史发生结构性变化（删除、回滚，补记进了漏掉的消息），前端应重新拉取 */
    'history:changed': [payload: { sessionId: string }];
  }
}

// ----- 会话压缩 -----
//
// 压缩把切分点之前的活跃历史压成一份摘要（参考实现一次只压从最早起、摘要模型一次装得下的那些，其余等下一次），摘要模型挑出的
// 原文原样留在活跃历史里、接在摘要之后，切分点之后到达的消息再接在它们后面。提供方：记忆摘要（回合结束时用量或会话条数到线，它自己在后台触发）；使用方：会话服务
// （手动压缩；功能位与用量条目的压缩线看这个服务在不在）。进度经 schema-message 的 'session:step' 广播（kind 为 compress）。

/** 会话压缩服务 */
export interface CompressionService {
  /**
   * 把切分点之前的活跃历史压成一份摘要（一次装不下时可以只压最早的一段，其余留在活跃历史里），摘要模型挑出的原文原样留在活跃
   * 历史里、接在摘要之后；manual 是 owner 手动，短对话也完整压一次。压成才落定；没压成时以原因拒绝：这个会话正在压缩、记忆或摘要模型不在、模型失败、期间被清空或历史
   * 被改动。没有可压的对话（历史为空、只剩分隔标记）时什么都不做，照常落定
   */
  compress(sessionId: string, request: { reason: 'manual' }): Promise<void>;
  /**
   * 这个会话的自动压缩线（占窗口比例，与 api-agent 的 token:usage 里 usageRatio 同一口径）；设为 0 时为 undefined。
   * 实际的线还受裁剪预算限制（见 compressionLine）。platform 是入口平台：没有出生平台的会话按它选平台档
   */
  compressAt(sessionId: string, platform?: string): number | undefined;
}

/** 一次压缩判定用的量，取自真实回合的一次模型调用 */
export interface CompressionUsage {
  /** 这次调用的输入量，加上它的回复（token）：回复下一轮就在输入里 */
  used: number;
  /** 这次调用所用模型的上下文窗口（token） */
  contextWindow: number;
  /** 裁剪预算（token），照窗口算的整份：裁短了重发才收下的也是它 */
  tokenBudget: number;
  /** 历史、工具结果与这次的回复占的 token，按硬裁剪之前的列表算：全量压缩能压掉的部分 */
  compressible: number;
  /** 经过了硬裁剪：到了丢内容的地步 */
  trimmed: boolean;
  /** 会话历史的条数，只数对话消息（同 countHistory） */
  historyMessages: number;
}

/** 压缩的触发线：缺省或 0 表示这一维不判 */
export interface CompressionLines {
  /** 自动压缩线，占窗口比例 */
  compressAt?: number;
  /** 条数线 */
  historyLimit?: number;
}

/**
 * 用量一维的压缩线（token）。compressAt 为正时是 min(compressAt × 窗口, 裁剪预算 × 15 / 16)：压缩在回合结束后做，留出的十六
 * 分之一让到线的那一轮放得下，压缩先于硬裁剪。compressAt 缺省或为 0 时取裁剪预算，这时它只是上限、不是触发线：compressionDue
 * 不按用量判
 */
export function compressionLine(
  usage: Pick<CompressionUsage, 'contextWindow' | 'tokenBudget'>,
  compressAt: number | undefined,
): number {
  return compressAt ? Math.min(compressAt * usage.contextWindow, (usage.tokenBudget * 15) / 16) : usage.tokenBudget;
}

/**
 * 是否该压缩：任一维到线即该压缩。
 *
 * 用量一维：compressAt 为正时，用量到 compressionLine 且能压掉的部分至少是线的一半，或被硬裁剪过（到了丢内容的地步）且能压掉的
 * 部分至少是线的四分之一时该压缩；裁过之后用量没到线的（窗口填得比服务端实际的大），改为至少是用量的四分之一。压完能压掉的部分只剩
 * 挑中的原文（token 默认不超过这次新压的对话的一成）、这次没压进摘要的（一次只压最早一段时没装下的）与切分点之后的几条。都压进了
 * 时一般到不了四分之一，不会接着再触发（留下得多、很快又到线时，下一次压缩的输入大半就是它们，留下的随之变少）；没压进的还够触发
 * 时，之后的回合结束时接着触发，从最早的接着压，压到不够为止。压不掉的部分（人设、工具定义等）再大也不会让它空转。
 * compressAt 缺省或为 0 时这一维不判，被硬裁剪过也一样。
 *
 * 条数一维：会话历史的条数（只数对话消息）到条数线时该压缩；压完只剩挑中的原文、这次没压进的、切分点之后的几条与分隔标记，挑中的
 * 原文只留到它与其余对话消息合计不超过条数线的一半（向下取整）为止；都压进了时一般要再积累条数线的一半左右才会再到线
 */
export function compressionDue(usage: CompressionUsage, lines: CompressionLines): boolean {
  if (lines.historyLimit && usage.historyMessages >= lines.historyLimit) return true;
  if (!lines.compressAt) return false;
  const line = compressionLine(usage, lines.compressAt);
  return usage.trimmed
    ? usage.compressible >= Math.min(line, usage.used) / 4
    : usage.used >= line && usage.compressible >= line / 2;
}

export const compression = defineService<CompressionService>('compression');

export { type CopyMemoryResult, copyMemory, type MemoryCounts } from './copy.js';

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const memory = defineService<MemoryService>('memory');
