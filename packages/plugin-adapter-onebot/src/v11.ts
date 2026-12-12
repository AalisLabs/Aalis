import { WellKnownNoticeTypes } from '@aalis/schema-message';
import type {
  NormalizedMessageEvent,
  NormalizedMetaEvent,
  NormalizedNoticeEvent,
  NormalizedRequestEvent,
  OneBotProtocol,
  OneBotRawEvent,
  ParsedSegment,
  SendMessageParams,
} from './types.js';
import { normalizeOneBotMessage, segmentSource, segmentsToText, toV11Segments } from './types.js';

/**
 * OneBot v11 协议处理器
 *
 * v11 特点:
 * - 事件使用 post_type / message_type / meta_event_type
 * - ID 均为 number 类型
 * - 发送消息: send_msg / send_private_msg / send_group_msg
 * - 获取自身信息: get_login_info
 * - 获取版本: get_version_info
 * - QQ 频道（实现端的扩展）：消息事件 message_type guild、sub_type channel，发送 send_guild_channel_msg；频道、子频道与成员
 *   的 id 都是字符串，可能超出安全整数，照原样传
 */
export class OneBotV11 implements OneBotProtocol {
  readonly version = 'v11' as const;
  /** v11 规范没定义「不支持该动作」的返回码；NapCat 对未知动作回 1404「不支持的API」，取它。别的实现端用别的码时补在这里 */
  readonly unsupportedRetcode = 1404;

  buildSendMessage(params: SendMessageParams): { action: string; params: Record<string, unknown> } {
    if (params.detailType === 'channel') {
      const [guild_id, channel_id] = params.targetId.split(':');
      return {
        action: 'send_guild_channel_msg',
        params: { guild_id, channel_id, message: toV11Segments(channelSegments(params.segments)) },
      };
    }
    const actionParams: Record<string, unknown> = {
      message: toV11Segments(params.segments),
    };

    if (params.detailType === 'private') {
      return {
        action: 'send_private_msg',
        params: { ...actionParams, user_id: Number(params.targetId) || params.targetId },
      };
    } else if (params.detailType === 'group') {
      return {
        action: 'send_group_msg',
        params: { ...actionParams, group_id: Number(params.targetId) || params.targetId },
      };
    }

    // fallback: 使用 send_msg
    return {
      action: 'send_msg',
      params: {
        ...actionParams,
        message_type: params.detailType,
      },
    };
  }

  getSelfInfoAction(): string {
    return 'get_login_info';
  }

  parseSelfInfo(data: unknown) {
    const info = data as { user_id?: number | string; nickname?: string };
    return {
      userId: info?.user_id != null ? String(info.user_id) : undefined,
      nickname: info?.nickname ? String(info.nickname) : undefined,
    };
  }

  parseEventType(raw: OneBotRawEvent): 'message' | 'meta' | 'notice' | 'request' | 'other' {
    switch (raw.post_type) {
      case 'message':
        return 'message';
      case 'meta_event':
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
    nicknameMap?: Map<string, string>,
    channelSelfId?: string,
  ): NormalizedMessageEvent | null {
    const selfId = raw.self_id != null ? String(raw.self_id) : fallbackSelfId;
    const channel = raw.message_type === 'guild' && raw.sub_type === 'channel';
    const detailType = channel ? 'channel' : ((raw.message_type ?? 'private') as string);
    // 频道里的提及写的是频道成员 id，不是登录的 QQ 号
    const mentionSelfId = channel ? channelSelfId : selfId;
    // 段数组 / CQ 字符串 / 仅 raw_message 原文三种载荷在此归一（见 normalizeOneBotMessage）：
    // 之后附件/回复/富文本只有段数组一条路径——CQ 码不流进文本，<at self> 标记与 selfId
    // 判定只有一处，raw_message 回退路径上同样成立。
    const message = normalizeOneBotMessage(raw.message, raw.raw_message);
    const text = segmentsToText(message, mentionSelfId, nicknameMap);

    if (!text.trim()) return null;

    // 提取统一附件列表（image/record/video/file），来源见 segmentSource
    const attachments: NonNullable<NormalizedMessageEvent['attachments']> = [];
    for (const seg of message) {
      const url = segmentSource(seg.data.url);
      const name = seg.data.file ? String(seg.data.file) : undefined;
      if (seg.type === 'image' && seg.data.url) {
        attachments.push({ kind: 'image', url, name, segment: seg });
      } else if (seg.type === 'record' && (seg.data.url || seg.data.file)) {
        // OneBot v11: 'record' = 语音段
        attachments.push({ kind: 'audio', url, name, segment: seg });
      } else if (seg.type === 'video') {
        // 放宽 URL/file 约束：部分 OneBot 实现（如 NapCat 在 某些场景）不会同步返回 URL，
        // 此时仍保留 attachment 让下游 media 能输出「无法获取」描述，避免静默丢失
        attachments.push({ kind: 'video', url, name, segment: seg });
      } else if (seg.type === 'file' && (seg.data.url || seg.data.file)) {
        attachments.push({ kind: 'file', url, name, segment: seg });
      }
    }

    // 提取引用回复的消息 ID
    let replyToMessageId: string | undefined;
    for (const seg of message) {
      if (seg.type === 'reply' && seg.data.id != null) {
        replyToMessageId = String(seg.data.id);
        break;
      }
    }

    // 提取发送者昵称（优先群名片，回退到昵称）
    const sender = raw.sender as Record<string, unknown> | undefined;
    const nickname = (sender?.card as string) || (sender?.nickname as string) || undefined;

    // 群消息：提取发送者群角色 (owner/admin/member) 与专属头衔
    let senderRole: 'owner' | 'admin' | 'member' | undefined;
    let senderTitle: string | undefined;
    if (detailType === 'group' && sender) {
      const role = sender.role;
      if (role === 'owner' || role === 'admin' || role === 'member') {
        senderRole = role;
      }
      const title = sender.title;
      if (typeof title === 'string' && title.length > 0) {
        senderTitle = title;
      }
    }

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
      mentionSelfId,
      message,
      attachments: attachments.length > 0 ? attachments : undefined,
      replyToMessageId,
      senderRole,
      senderTitle,
    };
  }

  parseMetaEvent(raw: OneBotRawEvent): NormalizedMetaEvent {
    const subType = (raw.meta_event_type ?? '') as string;
    const selfId = raw.self_id != null ? String(raw.self_id) : undefined;

    return {
      subType,
      selfId,
    };
  }

  parseNoticeEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedNoticeEvent | null {
    const selfId = raw.self_id != null ? String(raw.self_id) : fallbackSelfId;
    const noticeType = (raw.notice_type ?? '') as string;
    const subType = (raw.sub_type ?? '') as string;

    // v11 poke: notice_type='notify', sub_type='poke'
    if (noticeType === 'notify' && subType === 'poke') {
      return {
        selfId,
        noticeType: WellKnownNoticeTypes.Poke,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        targetId: raw.target_id != null ? String(raw.target_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
      };
    }

    // 群文件上传: notice_type='group_upload'
    if (noticeType === 'group_upload') {
      const file = raw.file as Record<string, unknown> | undefined;
      return {
        selfId,
        noticeType: 'group_upload',
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
        data: file
          ? {
              fileId: file.id,
              fileName: file.name,
              fileSize: file.size,
              busid: file.busid,
            }
          : undefined,
      };
    }

    // 群成员增减: notice_type='group_increase' / 'group_decrease'
    if (noticeType === 'group_increase' || noticeType === 'group_decrease') {
      return {
        selfId,
        noticeType,
        subType,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
        data: {
          operatorId: raw.operator_id != null ? String(raw.operator_id) : undefined,
        },
      };
    }

    // 群管理员变动: notice_type='group_admin'
    if (noticeType === 'group_admin') {
      return {
        selfId,
        noticeType: 'group_admin',
        subType,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
      };
    }

    // 群禁言: notice_type='group_ban', sub_type='ban' | 'lift_ban'
    if (noticeType === 'group_ban') {
      return {
        selfId,
        noticeType: 'group_ban',
        subType: subType || undefined,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
        data: {
          operatorId: raw.operator_id != null ? String(raw.operator_id) : undefined,
          duration: raw.duration != null ? Number(raw.duration) : undefined,
        },
      };
    }

    // 消息撤回: notice_type='group_recall' / 'friend_recall'
    if (noticeType === 'group_recall' || noticeType === 'friend_recall') {
      return {
        selfId,
        noticeType,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
        data: {
          operatorId: raw.operator_id != null ? String(raw.operator_id) : undefined,
          messageId: raw.message_id != null ? String(raw.message_id) : undefined,
        },
      };
    }

    // 群消息的表情回应: notice_type='group_msg_emoji_like'，likes 是 [{ emoji_id, count }]，user_id 是贴表情的人。取消贴的两种
    // 写法都认：is_add=false，或 sub_type='remove'。表情 id 只收数字（QQ 表情的 id 或 Unicode 表情的码点）
    if (noticeType === 'group_msg_emoji_like') {
      const likes = Array.isArray(raw.likes) ? (raw.likes as Array<{ emoji_id?: unknown } | null>) : [];
      return {
        selfId,
        noticeType,
        userId: raw.user_id != null ? String(raw.user_id) : undefined,
        groupId: raw.group_id != null ? String(raw.group_id) : undefined,
        data: {
          messageId: raw.message_id != null ? String(raw.message_id) : undefined,
          emojiIds: likes.map(like => String(like?.emoji_id ?? '')).filter(id => /^\d+$/.test(id)),
          removed: raw.is_add === false || subType === 'remove',
        },
      };
    }

    // 其他未处理的通知类型
    return {
      selfId,
      noticeType: noticeType || 'unknown',
      subType: subType || undefined,
      userId: raw.user_id != null ? String(raw.user_id) : undefined,
      groupId: raw.group_id != null ? String(raw.group_id) : undefined,
    };
  }

  parseRequestEvent(raw: OneBotRawEvent, fallbackSelfId: string): NormalizedRequestEvent | null {
    const selfId = raw.self_id != null ? String(raw.self_id) : fallbackSelfId;
    const requestType = (raw.request_type ?? '') as string;
    const userId = raw.user_id != null ? String(raw.user_id) : '';
    const flag = raw.flag != null ? String(raw.flag) : '';
    const comment = raw.comment != null ? String(raw.comment) : undefined;

    if (!userId || !flag) return null;

    if (requestType === 'friend') {
      return { selfId, requestType: 'friend', userId, flag, comment };
    }

    if (requestType === 'group') {
      const subType = raw.sub_type === 'add' || raw.sub_type === 'invite' ? raw.sub_type : undefined;
      const groupId = raw.group_id != null ? String(raw.group_id) : undefined;
      if (!subType || !groupId) return null;
      return { selfId, requestType: 'group', subType, userId, groupId, flag, comment };
    }

    return null;
  }
}

/** 频道发送只收文字（实现端的约定）：提及写成「@名字」（没有名字写 id），引用段不发，别的段照常交给实现端 */
function channelSegments(segments: ParsedSegment[]): ParsedSegment[] {
  return segments.flatMap((seg): ParsedSegment[] => {
    if (seg.type === 'reply') return [];
    if (seg.type === 'at') return [{ type: 'text', data: { text: `@${String(seg.data.name ?? seg.data.id)}` } }];
    return [seg];
  });
}
