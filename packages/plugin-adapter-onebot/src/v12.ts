import { segmentSource } from '@aalis/api-platform';
import type {
  NormalizedMessageEvent,
  NormalizedMetaEvent,
  NormalizedNoticeEvent,
  NormalizedRequestEvent,
  OneBotMessageSegment,
  OneBotProtocol,
  OneBotRawEvent,
  SendMessageParams,
} from './types.js';
import { idOf, messageEvent, nameOf, parseRequest, reportedAccount, segmentsToText, toV12Segments } from './types.js';

/**
 * OneBot v12 协议处理器
 *
 * v12 特点:
 * - 事件使用 type / detail_type
 * - ID 均为 string 类型
 * - 发送消息: send_message (统一)
 * - 获取自身信息: get_self_info
 * - 获取版本: get_version
 * - 元动作: get_supported_actions, get_status, get_version, get_latest_events
 */
export class OneBotV12 implements OneBotProtocol {
  readonly version = 'v12' as const;
  /** v12 规范的 10002 UnsupportedAction */
  readonly unsupportedRetcode = 10002;

  canQuote(): boolean {
    return true;
  }

  buildSendMessage(params: SendMessageParams): { action: string; params: Record<string, unknown> } {
    const actionParams: Record<string, unknown> = {
      detail_type: params.detailType,
      message: toV12Segments(params.segments),
    };

    if (params.detailType === 'private') {
      actionParams.user_id = params.targetId;
    } else if (params.detailType === 'group') {
      actionParams.group_id = params.targetId;
    } else if (params.detailType === 'channel') {
      const [guildId, channelId] = params.targetId.split(':');
      actionParams.guild_id = guildId;
      actionParams.channel_id = channelId;
    }

    return { action: 'send_message', params: actionParams };
  }

  getSelfInfoAction(): string {
    return 'get_self_info';
  }

  parseSelfInfo(data: unknown) {
    const info = data as Record<string, unknown> | null;
    return {
      userId: reportedAccount(info?.user_id),
      nickname: nameOf(info?.nickname, info?.user_name),
    };
  }

  /** 按账号列在 bots 里，还不知道自己是哪个账号时认不出 */
  onlineOf(status: unknown, selfId: string | undefined): boolean | undefined {
    if (selfId === undefined) return undefined;
    const bots = (status as Record<string, unknown> | null | undefined)?.bots;
    const bot = Array.isArray(bots) ? bots.find(b => idOf(b?.self?.user_id) === selfId) : undefined;
    return typeof bot?.online === 'boolean' ? bot.online : undefined;
  }

  parseEventType(raw: OneBotRawEvent): 'message' | 'meta' | 'notice' | 'request' | 'other' {
    const type = raw.type;
    switch (type) {
      case 'message':
      case 'meta':
      case 'notice':
      case 'request':
        return type;
      default:
        return 'other';
    }
  }

  selfOf(raw: OneBotRawEvent): string | undefined {
    return reportedAccount(raw.self?.user_id);
  }

  messageType(raw: OneBotRawEvent): string | undefined {
    return typeof raw.detail_type === 'string' && raw.detail_type ? raw.detail_type : undefined;
  }

  parseMessageEvent(
    raw: OneBotRawEvent,
    fallbackSelfId: string,
    nicknameMap?: Pick<Map<string, string>, 'get'>,
    _channelSelfId?: string,
    detailType = this.messageType(raw),
  ): NormalizedMessageEvent | null {
    const selfId = this.selfOf(raw) ?? fallbackSelfId;
    if (detailType === undefined) return null;
    // 没有消息段时退回 alt_message：它是用户的字，当成一个文字段
    const message: OneBotMessageSegment[] =
      Array.isArray(raw.message) && raw.message.length > 0
        ? raw.message
        : [{ type: 'text', data: { text: raw.alt_message } }];
    const text = segmentsToText(message, selfId, nicknameMap);

    if (!text.trim()) return null;

    // 提取统一附件列表：带 url 或 file_id 的段记成附件，来源见 segmentSource
    const attachments: NonNullable<NormalizedMessageEvent['attachments']> = [];
    for (const seg of message) {
      const data = seg.data as Record<string, unknown>;
      if (!data.url && !data.file_id && seg.type !== 'video') continue;
      const url = segmentSource(data.url);
      const kind = seg.type === 'voice' ? 'audio' : seg.type;
      if (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'file') {
        attachments.push({ kind, url, segment: seg });
      }
    }

    return messageEvent(raw, this.version, {
      selfId,
      detailType,
      text,
      mentionSelfId: selfId,
      message,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
  }

  parseMetaEvent(raw: OneBotRawEvent): NormalizedMetaEvent {
    const subType = (raw.detail_type ?? '') as string;
    const selfId = this.selfOf(raw);

    const version = raw.version as Record<string, unknown> | undefined;

    return {
      subType,
      selfId,
      version: version
        ? {
            impl: version.impl as string | undefined,
            version: version.version as string | undefined,
            onebot_version: version.onebot_version as string | undefined,
          }
        : undefined,
    };
  }

  parseNoticeEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedNoticeEvent {
    const selfId = this.selfOf(raw) ?? fallbackSelfId;
    const detailType = (raw.detail_type ?? '') as string;
    const subType = (raw.sub_type ?? '') as string;

    // v12 uses detail_type for notice classification
    return {
      selfId,
      noticeType: detailType || 'unknown',
      subType: subType || undefined,
      userId: idOf(raw.user_id),
      targetId: idOf(raw.target_id),
      groupId: idOf(raw.group_id),
      data: {
        messageId: idOf(raw.message_id),
        operatorId: idOf(raw.operator_id),
        duration: raw.duration != null ? Number(raw.duration) : undefined,
      },
    };
  }

  parseRequestEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedRequestEvent | null {
    const selfId = this.selfOf(raw) ?? fallbackSelfId;
    // v12 中 request 事件的字段与 v11 基本相同
    const requestType = (raw.request_type ?? raw.detail_type ?? '') as string;
    return parseRequest(raw, selfId, requestType);
  }
}
