import { describe, expect, it } from 'vitest';
import { extractSentMessageId, SentMessageTracker } from '../../packages/plugin-adapter-onebot/src/sent-messages.js';

// ════════════════════════════════════════════════════════════
// OneBot 自身发出消息记录 —— 支撑「撤回自己发的消息」
// ════════════════════════════════════════════════════════════

const T0 = 1_700_000_000_000;
const [room, other] = ['222', '333'].map(targetId => ({ platform: 'onebot', selfId: '111', type: 'group', targetId }));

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
    tracker.record(room, '1', `${prefix}尾`, T0, 1);
    expect(tracker.recent(room, 1, T0)[0].preview).toBe(prefix);
  });

  it('record + recent：新→旧返回，preview 去标签/CQ码并截断', () => {
    const t = new SentMessageTracker();
    t.record(room, '1', '你好', T0, 1);
    t.record(room, '2', '世界 <image src="x"/> [CQ:face,id=1]', T0 + 1, 2);
    const recent = t.recent(room, 10, T0 + 2);
    expect(recent.map(r => r.messageId)).toEqual(['2', '1']);
    expect(recent[0].preview).toBe('世界');
  });

  it('每会话条数上限（20）：只保留最近 20 条', () => {
    const t = new SentMessageTracker();
    for (let i = 0; i < 25; i++) t.record(room, String(i), `m${i}`, T0 + i, i);
    const recent = t.recent(room, 100, T0 + 25);
    expect(recent.length).toBe(20);
    expect(recent[0].messageId).toBe('24'); // 最新
    expect(recent[recent.length - 1].messageId).toBe('5'); // 最旧保留的
  });

  it('超出保留时窗（30min）→ 不返回', () => {
    const t = new SentMessageTracker();
    t.record(room, '1', 'old', T0, 1);
    expect(t.recent(room, 10, T0 + 31 * 60_000)).toEqual([]);
  });

  it('写入另一会话时回收过期会话，时钟回拨也读不到已清记录', () => {
    const t = new SentMessageTracker();
    t.record(room, '1', '甲', T0, 1);
    t.record(other, '2', '乙', T0 + 31 * 60_000, 2);
    expect(t.recent(room, 1, T0)).toEqual([]);
  });

  it('回执逆序时，最后发的过期也不丢掉仍在保留期内的回执', () => {
    const t = new SentMessageTracker();
    t.record(room, '2', '乙', T0, 2);
    t.record(room, '1', '甲', T0 + 1000, 1);
    const now = T0 + 30 * 60_000 + 1;
    t.record(other, '3', '丙', now, 3);
    expect(t.recent(room, 1, now).map(r => r.messageId)).toEqual(['1']);
  });

  it('forget 移除一条，使「撤回最近一条」可重复往前走', () => {
    const t = new SentMessageTracker();
    const otherAccount = { ...room, selfId: '333' };
    t.record(otherAccount, '2', '同号', T0, 1);
    t.record(room, '1', 'a', T0, 1);
    t.record(room, '2', 'b', T0 + 1, 2);
    expect(t.recent(room, 1, T0 + 2)[0].messageId).toBe('2');
    t.forget(room.selfId, '2');
    expect(t.recent(otherAccount, 1, T0 + 2)[0].preview).toBe('同号');
    expect(t.recent(room, 1, T0 + 2)[0].messageId).toBe('1');
    t.forget(room.selfId, '1');
    expect(t.recent(room, 1, T0 + 2)).toEqual([]);
  });

  it('同一账号的不同聊天窗口各自保存发送记录', () => {
    const t = new SentMessageTracker();
    t.record(room, '1', 'a', T0, 1);
    t.record(other, '2', 'b', T0, 1);
    expect(t.recent({ ...room }, 10, T0).map(r => r.messageId)).toEqual(['1']);
    expect(t.recent({ ...other }, 10, T0).map(r => r.messageId)).toEqual(['2']);
  });
});
