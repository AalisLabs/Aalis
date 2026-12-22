import { type RoomAddress, roomKey } from '@aalis/api-session-manager';
import { idOf, truncateCodePoints } from './types.js';

// ============================================================
// sent-messages.ts — 机器人自身近期发出消息的记录
//
// 支撑「撤回自己发的消息」：每条发出时就记下、占着先后，应答到了填上它的 message_id，
// 工具层据此撤回（delete_msg）。QQ 通常只允许撤回 ~2 分钟内的消息，故只需短时窗 + 每个键条数上限。按账号与聊天窗口记。
// 纯逻辑、now 由调用方注入（performance.now()，几条在同一毫秒里发出也分得出先后），便于单测。
// ============================================================

interface SentMessageRecord {
  selfId?: string;
  /** 还没等到实现端确认的、它没给的是空串：占着先后，撤不了 */
  messageId: string;
  /** 发出的时刻（performance.now()） */
  ts: number;
  /** 内容预览（去标签、截断），便于撤回时回显「撤回了哪条」 */
  preview: string;
}

/** 从 OneBot send_msg 响应中提取 message_id（缺失/空返回 ''） */
export function extractSentMessageId(data: unknown): string {
  return idOf((data as { message_id?: unknown } | null)?.message_id) ?? '';
}

function toPreview(content: string): string {
  const plain = content
    .replace(/<[^>]+>/g, '')
    .replace(/\[CQ:[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCodePoints(plain, 40);
}

/**
 * 每个窗口用有界数组按发送顺序保留最近的记录，超量裁掉最早发出的，过期按记录时间判断。
 */
export class SentMessageTracker {
  private store = new Map<string, SentMessageRecord[]>();

  private readonly perKey = 20;
  private readonly retentionMs = 30 * 60 * 1000;

  /** 发出一条之前记下，编号空着。应答到了由发的一方填上交回的这条的 messageId，确定没发成的用 {@link drop} 去掉 */
  begin(room: RoomAddress, content: string, now: number): SentMessageRecord {
    const key = roomKey(room);
    const record = { selfId: room.selfId, messageId: '', ts: now, preview: toPreview(content) };
    this.store.set(key, [...(this.store.get(key) ?? []), record].slice(-this.perKey));
    this.prune(now);
    return record;
  }

  /** 去掉一条没发成的 */
  drop(record: SentMessageRecord): void {
    this.remove(each => each === record);
  }

  /** 返回这个键的各条（新→旧，过期项剔除）。 */
  recent(room: RoomAddress, now: number): SentMessageRecord[] {
    return (this.store.get(roomKey(room)) ?? []).filter(e => now - e.ts <= this.retentionMs).reverse();
  }

  /** 撤回成功后移除一条，使「撤回最近一条」可重复地往前走。 */
  forget(selfId: string | undefined, messageId: string): void {
    this.remove(each => each.selfId === selfId && each.messageId === messageId);
  }

  private remove(match: (record: SentMessageRecord) => boolean): void {
    for (const list of this.store.values()) {
      const idx = list.findIndex(match);
      if (idx < 0) continue;
      list.splice(idx, 1);
      return;
    }
  }

  /** 丢弃空的与全部过期的键，避免 Map 无限增长。 */
  private prune(now: number): void {
    for (const [key, l] of this.store) {
      if (l.every(e => now - e.ts > this.retentionMs)) this.store.delete(key);
    }
  }
}
