import { describe, expect, it } from 'vitest';
import { ChatLog } from '../../packages/cli/src/chat-log.js';
import type { TimelineItem } from '../../packages/cli/src/session-view.js';

// 终端的聊天区按会话协议的 insertBefore 放新条目（同 WebUI 的时间线）：第一次放入时排在那一条之前，那一条不在时接在最后，
// 已有的同一 itemId 原地更新；标了 replace 的只换已有的。订上会话时快照里的条目整份换掉表里的条目，本地行留着。
// 未读按有字的回复与画出来的通知计

const said = (itemId: string, turnId?: string, text = `<${itemId}>`): TimelineItem => ({
  kind: 'agent-message',
  itemId,
  ...(turnId ? { turnId } : {}),
  at: 0,
  text,
  attachments: [],
});

const order = (log: ChatLog) =>
  log.layout(() => false).flatMap(part => ('row' in part ? ('item' in part.row ? [part.row.item.itemId] : []) : []));

describe('终端聊天区放条目', () => {
  it('带 insertBefore 的新条目排在那一条之前；那一条不在时接在最后；已有的原地更新', () => {
    const log = new ChatLog();
    log.upsert(said('a'));
    log.upsert(said('step', 't1'));
    log.upsert(said('b'), 'step');
    log.upsert(said('c'), 'gone');
    log.upsert(said('a'), 'c');
    expect(order(log)).toEqual(['a', 'b', 'step', 'c']);
  });

  it('回合条目不进表：写下回合记录之前推送的 insertBefore 指向它（它在这一轮的最下面）时接在最后，与 WebUI 排在它之前同序', () => {
    const log = new ChatLog();
    const turn: TimelineItem = { kind: 'turn', itemId: 't1', turnId: 't1', at: 0 };
    log.upsert(said('甲'));
    log.upsert(turn);
    log.upsert(said('想', 't1'), 't1');
    log.upsert(said('乙'), '想');
    log.upsert(said('丙'), 't1');
    log.upsert({ ...turn, outcome: 'replied' }, 't1');
    log.upsert(said('丁'));
    expect(order(log)).toEqual(['甲', '乙', '想', '丙', '丁']);
  });

  it('标了 replace 的（落了库的消息被改写）：已有的原地换掉，没有的不放（它在已裁掉的更早部分里）', () => {
    const log = new ChatLog();
    log.upsert(said('a'));
    log.upsert(said('a', undefined, '<a 补完>'), undefined, true);
    log.upsert(said('gone'), undefined, true);
    expect(order(log)).toEqual(['a']);
    expect(
      log.layout(() => false).flatMap(part => ('row' in part && 'item' in part.row ? [part.row.item] : [])),
    ).toMatchObject([{ text: '<a 补完>' }]);
  });

  it('快照整份换掉表里的条目：实时条目与历史条目 itemId 不同，换完各只有一份；本地行留着，在跑的回合按快照重认', () => {
    const log = new ChatLog();
    log.append(['<本地行>']);
    log.upsert({ kind: 'turn', itemId: 't1', turnId: 't1', at: 0 });
    log.upsert(said('t1/1', 't1', '<回复>'));
    log.load([said('1700', 't1', '<回复>'), said('1701')]);
    expect(order(log)).toEqual(['1700', '1701']);
    const parts = log.layout(() => false);
    expect(parts[0]).toEqual({ lines: ['<本地行>'] });
    log.upsert(said('1702'));
    expect(order(log)).toEqual(['1700', '1701', '1702']);
  });

  it('未读按有字的回复与画出来的通知计：空回复、会话里的一步与同一项的更新不计，增量让回复有了字时计一次', () => {
    const log = new ChatLog();
    const notice = (itemId: string, step?: 'running'): TimelineItem => ({
      kind: 'notice',
      itemId,
      at: 0,
      topic: 'command-reply',
      text: '<通知>',
      attachments: [],
      ...(step ? { step } : {}),
    });
    expect(log.upsert(notice('n1'))).toBe(true);
    expect(log.upsert(notice('n1'))).toBe(false);
    expect(log.upsert(notice('s1', 'running'))).toBe(false);
    expect(log.upsert(said('r1', undefined, ''))).toBe(false);
    expect(log.delta('r1', '<字>')).toBe(true);
    expect(log.delta('r1', '<更多>')).toBe(false);
  });
});
