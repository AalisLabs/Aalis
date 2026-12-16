import { idOf, truncateCodePoints } from './types.js';

// ============================================================
// sent-messages.ts — 机器人自身近期发出消息的记录
//
// 支撑「撤回自己发的消息」：sendMessage 时记录每条发出消息的 message_id，
// 工具层据此撤回（delete_msg）。QQ 通常只允许撤回 ~2 分钟内的消息，故只需短时窗 + 每个键条数上限。键由调用方定（适配器按账号与
// 聊天窗口记）。
// 纯逻辑、now 由调用方注入，便于单测。
// ============================================================

interface SentMessageRecord {
  /** 发起顺序，同一毫秒的发送也能区分。 */
  order: number;
  messageId: string;
  /** 记录时间（毫秒） */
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
 * 每个键维护一个「近期发出消息」环形缓冲。按键隔离，超量按条数裁剪、整体按时窗过期。
 */
export class SentMessageTracker {
  private store = new Map<string, SentMessageRecord[]>();

  private readonly perKey = 20;
  private readonly retentionMs = 30 * 60 * 1000;

  /** 记录一条刚发出的消息：调用方只交实现端给了的 messageId */
  record(key: string, messageId: string, content: string, now: number, order: number): void {
    let list = this.store.get(key);
    if (!list) {
      list = [];
      this.store.set(key, list);
    }
    list.push({ messageId, ts: now, order, preview: toPreview(content) });
    list.sort((a, b) => a.order - b.order);
    if (list.length > this.perKey) list.splice(0, list.length - this.perKey);
    this.prune(now);
  }

  /** 返回这个键最近 limit 条（新→旧，过期项剔除）。 */
  recent(key: string, limit: number, now: number): SentMessageRecord[] {
    const list = (this.store.get(key) ?? []).filter(e => now - e.ts <= this.retentionMs);
    return list.slice(-Math.max(1, limit)).reverse();
  }

  /** 撤回成功后移除一条，使「撤回最近一条」可重复地往前走。 */
  forget(key: string, messageId: string): void {
    const list = this.store.get(key);
    if (!list) return;
    const idx = list.findIndex(e => e.messageId === messageId);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.store.delete(key);
  }

  /** 丢弃全部回执都已过期的键，避免 Map 无限增长。 */
  private prune(now: number): void {
    for (const [key, l] of this.store) {
      if (l.every(e => now - e.ts > this.retentionMs)) this.store.delete(key);
    }
  }
}
