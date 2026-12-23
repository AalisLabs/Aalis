import { oneBotMessageId, parseCqParams } from '@aalis/api-platform';
import { AT_MARKUP, forwardPlaceholder, REPLY_MARKUP } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';

/** truncateChars 的上限是 UTF-16 码元数，先按码点走到截断位置。 */
export function truncateCodePoints(text: string, limit: number, suffix = ''): string {
  let end = 0;
  for (const char of text) {
    if (limit-- === 0) break;
    end += char.length;
  }
  return truncateChars(text, end, suffix);
}

export const ATTACHMENT_LABELS = { image: '图片', audio: '语音', video: '视频', file: '文件' };

/** OneBot 连接配置 */
export interface OneBotConnectionConfig {
  /** WebSocket 地址 (如 ws://127.0.0.1:8080) */
  url: string;
  /** 鉴权 token (可选) */
  accessToken?: string;
  /** 机器人自身 ID (可选，连接后自动获取) */
  selfId?: string;
  /** 协议版本: 'v11' | 'v12' | 'auto' */
  protocol: 'v11' | 'v12' | 'auto';
}

/** OneBot 事件（兼容 v11 & v12 的原始格式） */
export interface OneBotRawEvent {
  time: number;
  /** v12: 'meta' | 'message' | 'notice' | 'request' */
  type?: string;
  /** v11: 'message' | 'notice' | 'request' | 'meta_event' */
  post_type?: string;
  /** v12 */
  detail_type?: string;
  /** v11 */
  message_type?: string;
  meta_event_type?: string;
  sub_type?: string;
  self?: { platform?: string; user_id: string };
  self_id?: number | string;
  [key: string]: unknown;
}

/** 标准化后的消息事件 */
export interface NormalizedMessageEvent {
  selfId: string;
  detailType: string; // 'private' | 'group' | 'channel'
  text: string;
  messageId?: string;
  userId?: string;
  /** 用户昵称 */
  nickname?: string;
  groupId?: string;
  guildId?: string;
  channelId?: string;
  /** 正文里按它标 `<at self>` 的 id：频道消息是自己的频道成员 id（没取到时为空、不标），别的消息是 selfId */
  mentionSelfId?: string;
  message: OneBotMessageSegment[];
  /** 统一附件列表（image/record/video/file 等） */
  attachments?: Array<{
    kind: 'image' | 'audio' | 'video' | 'file';
    /** 来源由 `@aalis/api-platform` 的 `segmentSource` 判定，没有可用来源时为空串 */
    url: string;
    name?: string;
    /** 来源的消息段：落盘后按段把引用写回正文的这个位置 */
    segment: OneBotMessageSegment;
  }>;
  /** 引用回复的原消息 ID */
  replyToMessageId?: string;
  /** 群消息：发送者在群内的角色（owner/admin/member），从 sender.role 提取 */
  senderRole?: 'owner' | 'admin' | 'member';
  /** 群消息：发送者的专属头衔，从 sender.title 提取 */
  senderTitle?: string;
}

/** 标准化后的通知事件 */
export interface NormalizedNoticeEvent {
  selfId: string;
  /** 通知类型: poke, group_upload, group_increase, group_decrease, group_admin, group_recall 等 */
  noticeType: string;
  subType?: string;
  userId?: string;
  /** 私聊戳一戳真正发起的人，实现端给了才有：这时 userId 是会话的对端，不一定是发起的人 */
  senderId?: string;
  targetId?: string;
  groupId?: string;
  /** 附加数据（如上传文件的信息等） */
  data?: Record<string, unknown> & { fileId?: string; duration?: number };
}

interface NormalizedBaseRequestEvent {
  selfId: string;
  /** 发起请求的用户 ID */
  userId: string;
  /** 验证信息 */
  comment?: string;
  /** 请求 flag，调用处理 API 时必须传回 */
  flag: string;
}

/** 标准化后的请求事件（加好友 / 加群 / 邀请入群） */
export type NormalizedRequestEvent =
  | (NormalizedBaseRequestEvent & { requestType: 'friend' })
  | (NormalizedBaseRequestEvent & {
      requestType: 'group';
      /** 子类型: 'add' = 用户申请加群, 'invite' = 被邀请入群 */
      subType: 'add' | 'invite';
      /** 群 ID */
      groupId: string;
    });

/** 标准化后的元事件 */
export interface NormalizedMetaEvent {
  subType: string;
  selfId?: string;
  /** 实现端版本信息 (v12) */
  version?: { impl?: string; version?: string; onebot_version?: string };
}

/** OneBot 消息段 */
export interface OneBotMessageSegment {
  type: string;
  data: Record<string, unknown>;
}

/** OneBot Action 响应 */
export interface OneBotActionResponse {
  status: 'ok' | 'async' | 'failed';
  retcode: number;
  data: unknown;
  message?: string;
  wording?: string;
  echo?: string;
}

/** 协议层解析出的机器人自身账号信息 */
interface OneBotSelfInfo {
  userId?: string;
  nickname?: string;
}

/** 发送消息参数 (标准化) */
export interface SendMessageParams {
  detailType: string;
  targetId: string;
  /** 要发的消息段，引用段在内 */
  segments: ParsedSegment[];
}

/** 协议处理器接口 */
export interface OneBotProtocol {
  readonly version: 'v11' | 'v12';

  /** 实现端回「不支持该动作」时的返回码：只有这个码算不支持，适配器据此给失败标 unsupported，别处不认数字 */
  readonly unsupportedRetcode: number;

  /** 往这种窗口发的消息能不能带引用 */
  canQuote(detailType: string): boolean;

  /** 构造发送消息的 action 名称和 params */
  buildSendMessage(params: SendMessageParams): {
    action: string;
    params: Record<string, unknown>;
    sent?: ParsedSegment[];
  };

  /** 获取自身信息的 action 名称 */
  getSelfInfoAction(): string;

  /** 解析自身信息响应 */
  parseSelfInfo(data: unknown): OneBotSelfInfo;

  /** 解析原始事件类型 */
  parseEventType(raw: OneBotRawEvent): 'message' | 'meta' | 'notice' | 'request' | 'other';

  /** 事件上报的账号（v11 的 self_id，v12 的 self.user_id），经 {@link reportedAccount} 认：认不出的算没报 */
  selfOf(raw: OneBotRawEvent): string | undefined;

  /** 消息事件的类型（v11 的 message_type，频道记成 channel；v12 的 detail_type）：缺失或不是非空字符串时没有 */
  messageType(raw: OneBotRawEvent): string | undefined;

  /** 解析消息事件为标准化格式，认不出消息类型的不解析；channelSelfId 是自己的频道成员 id，v11 频道消息里的提及按它认 */
  parseMessageEvent(
    raw: OneBotRawEvent,
    fallbackSelfId: string,
    nicknameMap?: Pick<Map<string, string>, 'get'>,
    channelSelfId?: string,
    detailType?: string,
  ): NormalizedMessageEvent | null;

  /** 解析元事件为标准化格式 */
  parseMetaEvent(raw: OneBotRawEvent): NormalizedMetaEvent;

  /** 解析通知事件为标准化格式 */
  parseNoticeEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedNoticeEvent;

  /** 解析请求事件为标准化格式 */
  parseRequestEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedRequestEvent | null;
}

/**
 * 实现端报的账号：正的安全整数，或 0 以外的非空字符串，交回字符串；0（没登录）、空与别的类型都算没报。事件上的账号与取账号
 * 信息的应答都经它认
 */
export function reportedAccount(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  return typeof value === 'string' && value !== '' && value !== '0' ? value : undefined;
}

/** 实现端给的名字（群名片、昵称）：按先后取第一个非空字符串，别的类型不算 */
export function nameOf(...candidates: unknown[]): string | undefined {
  return candidates.find((value): value is string => typeof value === 'string' && value !== '');
}

/**
 * 能拼成标记的起始字符与它的全角替身：at 与转发标记开头、结束标签（`</at>`、`</forward>`，读的一方按它们认标记到哪里为止）的
 * `<`，附件引用里 `| ref:` 的 `|`（与 formatAttachmentRef 净化描述同一个换法）
 */
const MARKUP_STARTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/<(?=\/?(?:at|forward)[\s>])/g, '＜'],
  [/\|(?= ref:)/g, '丨'],
];

/**
 * 用户写的字（文字段、昵称、分享标题，通知里的文件名与验证信息）写进正文前过这张表：读的一方（@ 判定、存档的 Mentions、附件
 * 引用、归档文本把转发占位换回展开）只认适配器按消息段写下的标记，手打的因此不算标记。只换起始字符，其余照原样
 */
export function escapeMarkup(text: string): string {
  return MARKUP_STARTS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** 逐段渲染出的一段：适配器写下的照原样，文字段里用户写的字记成 { user }，由 {@link joinRendered} 连成串再转义 */
export type RenderedPart = string | { user: string };

/**
 * 拼出正文：相邻的用户文字（中间只隔着渲染成空串的段时也算相邻）先连成一串再过 escapeMarkup。按单段转义的话，分在两个文字段里
 * 的半个标记各自看不出来，拼起来就是真标记
 */
export function joinRendered(parts: RenderedPart[]): string {
  let out = '';
  let run = '';
  for (const part of parts) {
    if (typeof part !== 'string') run += part.user;
    else if (part) {
      out += escapeMarkup(run) + part;
      run = '';
    }
  }
  return out + escapeMarkup(run);
}

/**
 * 将 OneBot 消息段数组转换为富文本（含 XML 标记），供 LLM 消费。
 * @param segments 消息段数组
 * @param selfId 机器人自身 ID，用于标记 <at self>
 * @param nicknameMap 可选的 userId→昵称 映射，用于丰富 <at> 标签
 * @param media 图片、语音、视频与文件段写什么：给了就写给的（如落盘后带存储地址的引用），没给写占位
 */
export function segmentsToText(
  segments: OneBotMessageSegment[],
  selfId?: string,
  nicknameMap?: Pick<Map<string, string>, 'get'>,
  media?: (seg: OneBotMessageSegment) => string | undefined,
): string {
  return joinRendered(
    segments.map((seg): RenderedPart => {
      switch (seg.type) {
        case 'text':
          return { user: String(seg.data.text ?? '') };
        case 'at':
        case 'mention': {
          const uid = idOf(seg.type === 'at' ? seg.data.qq : seg.data.user_id);
          if (!uid) return '';
          if (seg.type === 'at' && uid === 'all') return '<at>all</at>';
          const nick = escapeMarkup(nicknameMap?.get(uid) ?? uid);
          const selfAttr = selfId && uid === selfId ? ' self' : '';
          return `<at${selfAttr} id="${uid}">${nick}</at>`;
        }
        case 'mention_all':
          return '<at>all</at>';
        case 'face':
          return `[表情:${idOf(seg.data.id) ?? ''}]`;
        case 'reply':
          return ''; // 回复引用是元数据，不作为内联内容
        case 'forward': {
          const id = idOf(seg.data.id);
          return id ? forwardPlaceholder(id) : '[合并转发消息]';
        }
        case 'image':
        case 'record':
        case 'voice':
        case 'audio':
        case 'video':
        case 'file': {
          const kind = seg.type === 'record' || seg.type === 'voice' ? 'audio' : seg.type;
          return media?.(seg) ?? `[${ATTACHMENT_LABELS[kind]}]`;
        }
        case 'share':
          return `[分享: ${escapeMarkup(String(seg.data.title ?? ''))}]`;
        case 'json':
          return '[JSON卡片]';
        case 'xml':
          return '[XML卡片]';
        case 'poke':
          return '[戳一戳]';
        default:
          // 未识别段类型：保留类型名避免整条消息文本为空被静默丢弃
          return seg.type ? `[未知段:${seg.type}]` : '';
      }
    }),
  );
}

/** 消息段里发言人亲手写的字：只取文字段，段与段之间用换行隔开 */
export function saidIn(segments: OneBotMessageSegment[]): string {
  return segments.flatMap(seg => (seg.type === 'text' ? [String(seg.data.text ?? '')] : [])).join('\n');
}

/** 入群邀请卡片的应用名（群分享卡片是 com.tencent.troopsharecard，不算） */
const GROUP_INVITE_CARD_APP = 'com.tencent.qun.invite';

/**
 * 消息是不是一张入群邀请卡片：只有一个 json 段，卡片的 app 是 {@link GROUP_INVITE_CARD_APP}。邀请人在私聊里发来的这张卡片与
 * 入群邀请事件（request/group/invite）是同一件事，交给模型的是事件合成的系统通知；json 段只渲染成「[JSON卡片]」，丢掉它不丢内容
 */
export function isGroupInviteCard(segments: OneBotMessageSegment[]): boolean {
  if (segments.length !== 1 || segments[0].type !== 'json') return false;
  const card = segments[0].data.data;
  if (typeof card !== 'string') return false;
  try {
    return (JSON.parse(card) as { app?: unknown } | null)?.app === GROUP_INVITE_CARD_APP;
  } catch {
    return false;
  }
}

/**
 * CQ 转义还原（纯文本三项；参数值另含 `&#44;`，见 {@link parseCqParams}）。
 *
 * 顺序固定为 `&#91;` → `&#93;` → `&amp;`：`&amp;` 必须最后还原。否则原文里的字面量
 * `&amp;#91;`（发送方想表达的就是字面量 `&#91;`）会先被还原成 `&#91;`，再被当成方括号
 * 转义还原成 `[`，凭空变出一个段边界字符。
 */
function unescapeCqText(s: string): string {
  return s.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
}

/**
 * 把字符串消息格式（`message` 为含 `[CQ:…]` 码的字符串）规范化为消息段数组。
 *
 * 段类型名与 data 键沿用 v11 段语义（`at.qq` / `image.url|file` / `face.id` /
 * `reply.id` 等），参数原样透传不重命名；未知 CQ 类型也照原样成段，由
 * `segmentsToText()` 的兜底分支渲染。
 */
export function parseCqMessageToSegments(raw: string): OneBotMessageSegment[] {
  const segments: OneBotMessageSegment[] = [];
  const pushText = (text: string): void => {
    if (text) segments.push({ type: 'text', data: { text: unescapeCqText(text) } });
  };
  const regex = /\[CQ:([A-Za-z_][A-Za-z0-9_-]*)((?:,[^\]]*)?)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = regex.exec(raw);
  while (match !== null) {
    pushText(raw.slice(lastIndex, match.index));
    segments.push({ type: match[1], data: parseCqParams(match[2]) });
    lastIndex = match.index + match[0].length;
    match = regex.exec(raw);
  }
  pushText(raw.slice(lastIndex));
  return segments;
}

/**
 * 把一份 OneBot 消息载荷规范化成消息段数组：`message` 可以是段数组、也可以是含 `[CQ:…]` 码的
 * 字符串（实现端 `message_format=string`）；两者都拿不到内容时回退到 `raw_message` 原文——
 * 它同样是 CQ 字符串，因此一并规范化。
 *
 * 入站事件（v11 `parseMessageEvent`）与 `get_msg` 回包（引用消息反查）共用这一条路径：
 * 附件提取、回复提取、`segmentsToText()`（`<at self>` 标记与 selfId 判定）之后都只面对段数组，
 * CQ 码不会流到下游文本里。
 */
export function normalizeOneBotMessage(message: unknown, rawMessage?: unknown): OneBotMessageSegment[] {
  const segments = Array.isArray(message)
    ? (message as OneBotMessageSegment[])
    : typeof message === 'string'
      ? parseCqMessageToSegments(message)
      : [];
  if (segments.length > 0) return segments;
  return typeof rawMessage === 'string' ? parseCqMessageToSegments(rawMessage) : [];
}

/** 抽象消息段（协议无关） */
export interface ParsedSegment {
  type: 'text' | 'at' | 'image' | 'audio' | 'reply' | 'video';
  data: Record<string, unknown>;
  /** 标记解析出的段在正文里的原文（见 {@link parseContentToSegments}），发出后按它记发出的正文（见 {@link sentText}） */
  source?: string;
}

/** 一条发出的正文：文字段的字与标记解析出的段的原文按先后连起来；附件物化出的段、自动添加的引用不算 */
export function sentText(segments: ParsedSegment[]): string {
  return segments.map(seg => (seg.type === 'text' ? String(seg.data.text) : (seg.source ?? ''))).join('');
}

// ===== 合并转发（forward）解析与格式化 =====

/**
 * 从 get_forward_msg 返回的 data 或一个 forward 消息段的 data 中
 * 提取出节点数组。各家实现字段不一：messages / message / content。
 */
export function getForwardNodes(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  return [obj.messages, obj.message, obj.content].find(Array.isArray);
}

/** 扫描消息段中的所有 forward 段，返回 {id, inlineNodes?} 列表 */
export function collectForwardSegments(segments: OneBotMessageSegment[]): Array<{
  id: string;
  inlineNodes?: unknown[];
}> {
  const out: Array<{ id: string; inlineNodes?: unknown[] }> = [];
  for (const seg of segments) {
    if (seg.type !== 'forward') continue;
    const data = seg.data ?? {};
    const id = idOf(data.id);
    if (!id) continue;
    const inline = getForwardNodes(data);
    out.push({ id, inlineNodes: inline?.length ? inline : undefined });
  }
  return out;
}

/**
 * 媒体标记里的 url 属性：值按配对的引号取，双引号起的到双引号止、单引号起的到单引号止，值里可以有另一种引号（如网址里的
 * 撇号）。两个捕获组依次是双引号里与单引号里的值。解析、分条时保护标记、图片单独成条三处共用
 */
export const MARKER_URL = `url=(?:"([^"]*)"|'([^']*)')`;

/** 媒体标记的标签对应的消息段类型 */
const MARKER_KINDS: Record<string, 'image' | 'audio' | 'video'> = {
  image: 'image',
  record: 'audio',
  video: 'video',
};

/**
 * 解析内容字符串中的 XML 标记，拆分为抽象消息段列表。
 *
 * 支持的标记：
 * - `<at id="QQ">昵称</at>` / `<at self id="QQ">昵称</at>` → @提及（新格式）
 * - `<at>QQ</at>` / `<at self>QQ</at>` → @提及（旧格式/无昵称兼容）
 * - `<face …/>` → 丢弃（不产出消息段）
 * - `<image url="..."/>` → 图片
 * - `<record url="..."/>` → 语音
 * - `<video url="..."/>` → 视频
 * - `<reply id="..."/>` → 引用回复
 */
export function parseContentToSegments(content: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  // 匹配新旧两种 at 格式 + face/reply + 媒体标记
  const regex = new RegExp(
    String.raw`${AT_MARKUP}|<face\s+id=["'][^"']*["']\s*\/>|${REPLY_MARKUP}|<(image|record|video)\s+${MARKER_URL}\s*\/>`,
    'g',
  );

  let lastIndex = 0;
  let match: RegExpExecArray | null = regex.exec(content);
  while (match !== null) {
    if (match.index > lastIndex) {
      const text = content.slice(lastIndex, match.index);
      segments.push({ type: 'text', data: { text } });
    }
    // face 标签不转为消息段（防止 LLM 误发 QQ 表情，也兼容v12版本）：正则照样吃掉它
    const source = match[0];
    if (match[2] !== undefined) {
      // at 标签：优先用 id 属性（新格式，标签内容是名字），回退到标签内容（旧格式/纯ID）
      const id = (match[1] ?? match[2]).trim();
      segments.push({ type: 'at', data: match[1] !== undefined && match[2] ? { id, name: match[2] } : { id }, source });
    } else if (match[3] !== undefined) {
      segments.push({ type: 'reply', data: { id: match[3] }, source });
    } else if (match[4] !== undefined) {
      segments.push({ type: MARKER_KINDS[match[4]], data: { url: match[5] ?? match[6] }, source });
    }
    lastIndex = match.index + match[0].length;
    match = regex.exec(content);
  }

  if (lastIndex < content.length) {
    const text = content.slice(lastIndex);
    segments.push({ type: 'text', data: { text } });
  }

  return segments;
}

/** 出站正文切出的一条：原文（算分条延迟用）与解析出的消息段 */
export interface OutgoingPiece {
  text: string;
  segments: ParsedSegment[];
}

export function hasContent(piece: OutgoingPiece): boolean {
  return piece.segments.some(seg => seg.type !== 'reply');
}

/** 将抽象消息段转为 OneBot v11 格式 */
export function toV11Segments(segments: ParsedSegment[]): OneBotMessageSegment[] {
  const result: OneBotMessageSegment[] = [];
  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        result.push({ type: 'text', data: { text: seg.data.text } });
        break;
      case 'at':
        result.push({ type: 'at', data: { qq: Number(seg.data.id) || seg.data.id } });
        break;
      case 'image':
      case 'audio':
      case 'video':
        result.push({ type: seg.type === 'audio' ? 'record' : seg.type, data: { file: seg.data.url } });
        break;
      case 'reply':
        result.push({ type: 'reply', data: { id: oneBotMessageId(String(seg.data.id)) } });
        break;
    }
  }
  return result;
}

/** 将抽象消息段转为 OneBot v12 格式 */
export function toV12Segments(segments: ParsedSegment[]): OneBotMessageSegment[] {
  const result: OneBotMessageSegment[] = [];
  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        result.push({ type: 'text', data: { text: seg.data.text } });
        break;
      case 'at':
        if (seg.data.id === 'all') {
          result.push({ type: 'mention_all', data: {} });
        } else {
          result.push({ type: 'mention', data: { user_id: String(seg.data.id) } });
        }
        break;
      case 'image':
      case 'audio':
      case 'video':
        result.push({ type: seg.type === 'audio' ? 'voice' : seg.type, data: { file_id: String(seg.data.url) } });
        break;
      case 'reply':
        result.push({ type: 'reply', data: { message_id: String(seg.data.id) } });
        break;
    }
  }
  return result;
}

/** 实现端给的编号只认字符串与数字。 */
export function idOf(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

export function senderId(raw: OneBotRawEvent, detailType: string): string | undefined {
  const sender = raw.sender as Record<string, unknown> | undefined;
  return (detailType === 'channel' ? idOf(sender?.tiny_id) : undefined) ?? idOf(raw.user_id);
}

/**
 * 消息段里第一个带消息 id 的引用段引用的消息：v12 的引用段写在 message_id（没写时也认 id），v11 的写在 id。收到的消息与经
 * get_msg 取回的被引消息都按它取，同一条消息取到同一个 id
 */
export function replyIdOf(segments: OneBotMessageSegment[], version: OneBotProtocol['version']): string | undefined {
  for (const seg of segments) {
    if (seg.type !== 'reply') continue;
    const id = (version === 'v12' ? idOf(seg.data.message_id) : undefined) ?? idOf(seg.data.id);
    if (id !== undefined) return id;
  }
  return undefined;
}

export function messageEvent(
  raw: OneBotRawEvent,
  version: OneBotProtocol['version'],
  parsed: NormalizedMessageEvent,
): NormalizedMessageEvent {
  const v12 = version === 'v12';
  const sender = raw.sender as Record<string, unknown> | undefined;
  const { role, title } = memberInfo(parsed.detailType === 'group' ? sender : undefined);
  const nickname = nameOf(sender?.card, sender?.nickname, v12 ? sender?.user_name : undefined);
  return {
    ...parsed,
    nickname: nickname && escapeMarkup(nickname),
    replyToMessageId: replyIdOf(parsed.message, version),
    messageId: idOf(raw.message_id),
    userId: senderId(raw, parsed.detailType),
    groupId: idOf(raw.group_id),
    guildId: idOf(raw.guild_id),
    channelId: idOf(raw.channel_id),
    senderRole: role,
    senderTitle: title,
  };
}

export function memberInfo(sender?: Record<string, unknown>): {
  role?: NormalizedMessageEvent['senderRole'];
  title?: string;
} {
  const role = sender?.role;
  const title = sender?.title;
  return {
    role: role === 'owner' || role === 'admin' || role === 'member' ? role : undefined,
    title: typeof title === 'string' && title ? title : undefined,
  };
}

export function parseRequest(raw: OneBotRawEvent, selfId: string, requestType: string): NormalizedRequestEvent | null {
  const userId = idOf(raw.user_id);
  const flag = idOf(raw.flag);
  const comment = raw.comment != null ? String(raw.comment) : undefined;

  if (!userId || !flag) return null;

  if (requestType === 'friend') {
    return { selfId, requestType: 'friend', userId, flag, comment };
  }

  if (requestType === 'group') {
    const subType = raw.sub_type === 'add' || raw.sub_type === 'invite' ? raw.sub_type : undefined;
    const groupId = idOf(raw.group_id);
    if (!subType || !groupId) return null;
    return { selfId, requestType: 'group', subType, userId, groupId, flag, comment };
  }

  return null;
}
