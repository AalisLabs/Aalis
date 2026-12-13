import { segmentSource } from '@aalis/api-platform';
import type {
  NormalizedMessageEvent,
  NormalizedMetaEvent,
  NormalizedNoticeEvent,
  NormalizedRequestEvent,
  OneBotProtocol,
  OneBotRawEvent,
  SendMessageParams,
} from './types.js';
import { escapeMarkup, memberInfo, parseRequest, segmentsToText, toV12Segments } from './types.js';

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
    const info = data as { user_id?: string | number; user_name?: string; nickname?: string };
    return {
      userId: info?.user_id != null ? String(info.user_id) : undefined,
      nickname: info?.nickname ? String(info.nickname) : info?.user_name ? String(info.user_name) : undefined,
    };
  }

  parseEventType(raw: OneBotRawEvent): 'message' | 'meta' | 'notice' | 'request' | 'other' {
    switch (raw.type) {
      case 'message':
        return 'message';
      case 'meta':
        return 'meta';
      case 'notice':
        return 'notice';
      case 'request':
        return 'request';
      default:
        return 'other';
    }
  }

  parseMessageEvent(
    raw: OneBotRawEvent,
    fallbackSelfId: string,
    nicknameMap?: Pick<Map<string, string>, 'get'>,
  ): NormalizedMessageEvent | null {
    const selfId = raw.self?.user_id ? String(raw.self.user_id) : fallbackSelfId;
    const detailType = (raw.detail_type ?? 'private') as string;
    const message = Array.isArray(raw.message) ? raw.message : [];
    // 优先使用消息段生成富文本，回退到 alt_message（它是用户的字，与文字段同样转义）
    const text =
      message.length > 0
        ? segmentsToText(message, selfId, nicknameMap)
        : escapeMarkup((raw.alt_message as string) ?? '');

    if (!text.trim()) return null;

    // 提取统一附件列表：带 url 或 file_id 的段记成附件，来源见 segmentSource
    const attachments: NonNullable<NormalizedMessageEvent['attachments']> = [];
    for (const seg of message) {
      const data = seg.data as Record<string, unknown>;
      const given = data.url ?? data.file_id;
      if (!given && seg.type !== 'video') continue;
      const url = segmentSource(data.url);
      const kind = seg.type === 'voice' ? 'audio' : seg.type;
      if (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'file') {
        attachments.push({ kind, url, segment: seg });
      }
    }

    // 提取引用回复的消息 ID
    let replyToMessageId: string | undefined;
    for (const seg of message) {
      const id = seg.data.message_id ?? seg.data.id;
      if (seg.type === 'reply' && id != null) {
        replyToMessageId = String(id);
        break;
      }
    }

    // 提取发送者昵称
    const sender = raw.sender as Record<string, unknown> | undefined;
    const nickname =
      (sender?.card as string) || (sender?.nickname as string) || (sender?.user_name as string) || undefined;

    // 群消息：兼容部分实现的 sender.role/sender.title（v12 标准未要求，但常见扩展）
    const { role: senderRole, title: senderTitle } = memberInfo(detailType === 'group' ? sender : undefined);

    return {
      selfId,
      detailType,
      text,
      messageId: raw.message_id != null ? String(raw.message_id) : undefined,
      userId: raw.user_id != null ? String(raw.user_id) : undefined,
      nickname,
      groupId: raw.group_id != null ? String(raw.group_id) : undefined,
      guildId: raw.guild_id != null ? String(raw.guild_id) : undefined,
      channelId: raw.channel_id != null ? String(raw.channel_id) : undefined,
      mentionSelfId: selfId,
      message,
      attachments: attachments.length > 0 ? attachments : undefined,
      replyToMessageId,
      senderRole,
      senderTitle,
    };
  }

  parseMetaEvent(raw: OneBotRawEvent): NormalizedMetaEvent {
    const subType = (raw.detail_type ?? '') as string;
    const selfId = raw.self?.user_id ? String(raw.self.user_id) : undefined;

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
    const selfId = raw.self?.user_id ? String(raw.self.user_id) : fallbackSelfId;
    const detailType = (raw.detail_type ?? '') as string;
    const subType = (raw.sub_type ?? '') as string;

    // v12 uses detail_type for notice classification
    return {
      selfId,
      noticeType: detailType || 'unknown',
      subType: subType || undefined,
      userId: raw.user_id != null ? String(raw.user_id) : undefined,
      targetId: raw.target_id != null ? String(raw.target_id) : undefined,
      groupId: raw.group_id != null ? String(raw.group_id) : undefined,
      data: {
        messageId: raw.message_id == null ? undefined : String(raw.message_id),
        operatorId: raw.operator_id != null ? String(raw.operator_id) : undefined,
        duration: raw.duration != null ? Number(raw.duration) : undefined,
      },
    };
  }

  parseRequestEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedRequestEvent | null {
    const selfId = raw.self?.user_id ? String(raw.self.user_id) : fallbackSelfId;
    // v12 中 request 事件的字段与 v11 基本相同
    const requestType = (raw.request_type ?? raw.detail_type ?? '') as string;
    return parseRequest(raw, selfId, requestType);
  }
}
