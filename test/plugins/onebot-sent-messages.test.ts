import { describe, expect, it } from 'vitest';
import { extractSentMessageId, SentMessageTracker } from '../../packages/plugin-adapter-onebot/src/sent-messages.js';

// ════════════════════════════════════════════════════════════
// OneBot 自身发出消息记录 —— 支撑「撤回自己发的消息」
// ════════════════════════════════════════════════════════════

const T0 = 1_700_000_000_000;
const SID = 'onebot:111:group:222';

describe('extractSentMessageId', () => {
  it('从 {message_id} 取出（数字/字符串都转字符串）', () => {
    expect(extractSentMessageId({ message_id: 12345 })).toBe('12345');
    expect(extractSentMessageId({ message_id: 'abc' })).toBe('abc');
  });
  it('缺失 / 空 / 非对象 → 空串', () => {
    expect(extractSentMessageId({})).toBe('');
    expect(extractSentMessageId({ message_id: [123] })).toBe('');
    expect(extractSentMessageId({ message_id: '' })).toBe('');
    expect(extractSentMessageId(null)).toBe('');
    expect(extractSentMessageId('x')).toBe('');
    expect(extractSentMessageId(undefined)).toBe('');
  });
});

describe('SentMessageTracker', () => {
  it('撤回预览保留前 40 个码点，包括边界处的扩展汉字', () => {
    const tracker = new SentMessageTracker();
    const prefix = `${'甲'.repeat(39)}𠀀`;
    tracker.record(SID, '1', `${prefix}尾`, T0, 1);
    expect(tracker.recent(SID, 1, T0)[0].preview).toBe(prefix);
  });

  it('record + recent：新→旧返回，preview 去标签/CQ码并截断', () => {
    const t = new SentMessageTracker();
    t.record(SID, '1', '你好', T0, 1);
    t.record(SID, '2', '世界 <image src="x"/> [CQ:face,id=1]', T0 + 1, 2);
    const recent = t.recent(SID, 10, T0 + 2);
    expect(recent.map(r => r.messageId)).toEqual(['2', '1']);
    expect(recent[0].preview).toBe('世界');
  });

  it('每会话条数上限（20）：只保留最近 20 条', () => {
    const t = new SentMessageTracker();
    for (let i = 0; i < 25; i++) t.record(SID, String(i), `m${i}`, T0 + i, i);
    const recent = t.recent(SID, 100, T0 + 25);
    expect(recent.length).toBe(20);
    expect(recent[0].messageId).toBe('24'); // 最新
    expect(recent[recent.length - 1].messageId).toBe('5'); // 最旧保留的
  });

  it('超出保留时窗（30min）→ 不返回', () => {
    const t = new SentMessageTracker();
    t.record(SID, '1', 'old', T0, 1);
    expect(t.recent(SID, 10, T0 + 31 * 60_000)).toEqual([]);
  });

  it('写入另一会话时回收过期会话，时钟回拨也读不到已清记录', () => {
    const t = new SentMessageTracker();
    t.record(SID, '1', '甲', T0, 1);
    t.record('onebot:111:group:333', '2', '乙', T0 + 31 * 60_000, 2);
    expect(t.recent(SID, 1, T0)).toEqual([]);
  });

  it('回执逆序时，最后发的过期也不丢掉仍在保留期内的回执', () => {
    const t = new SentMessageTracker();
    t.record(SID, '2', '乙', T0, 2);
    t.record(SID, '1', '甲', T0 + 1000, 1);
    const now = T0 + 30 * 60_000 + 1;
    t.record('onebot:111:group:333', '3', '丙', now, 3);
    expect(t.recent(SID, 1, now).map(r => r.messageId)).toEqual(['1']);
  });

  it('forget 移除一条，使「撤回最近一条」可重复往前走', () => {
    const t = new SentMessageTracker();
    t.record(SID, '1', 'a', T0, 1);
    t.record(SID, '2', 'b', T0 + 1, 2);
    expect(t.recent(SID, 1, T0 + 2)[0].messageId).toBe('2');
    t.forget(SID, '2');
    expect(t.recent(SID, 1, T0 + 2)[0].messageId).toBe('1');
    t.forget(SID, '1');
    expect(t.recent(SID, 1, T0 + 2)).toEqual([]);
  });

  it('会话隔离：不同 sessionId 互不可见', () => {
    const t = new SentMessageTracker();
    t.record('onebot:111:group:A', '1', 'a', T0, 1);
    t.record('onebot:111:group:B', '2', 'b', T0, 1);
    expect(t.recent('onebot:111:group:A', 10, T0).map(r => r.messageId)).toEqual(['1']);
    expect(t.recent('onebot:111:group:B', 10, T0).map(r => r.messageId)).toEqual(['2']);
  });
});
