import { describe, expect, it } from 'vitest';
import { ChatLog } from '../../packages/cli/src/chat-log.js';
import type { TimelineItem } from '../../packages/cli/src/session-view.js';
import { call } from '../fixtures/terminal.js';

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

/** 排好的各项里被打断的回合：交出这一行要不要写怎么接着做 */
const cuts = (log: ChatLog) =>
  log.layout(() => false).flatMap(part => ('interrupted' in part ? [part.interrupted] : []));

describe('终端聊天区放条目', () => {
  it('回合交错时，只展开运行中回合最后一段末尾的工具组', () => {
    const log = new ChatLog();
    const tool = (itemId: string) => call({ itemId, name: 'test', batch: 'b' });
    log.load([
      { kind: 'turn', turnId: 't1', itemId: 't1', at: 0 },
      tool('1'),
      tool('2'),
      said('a', 't2'),
      tool('3'),
      tool('4'),
    ]);
    expect(order(log)).toEqual(['a', '3', '4']);
  });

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

  it('被打断的一轮在它的条目后面占一行；只有最近一轮、没有在跑的回合时写怎么接着做；快照照同样的规则', () => {
    const log = new ChatLog();
    const turn = (turnId: string, outcome?: 'interrupted' | 'replied'): TimelineItem => ({
      kind: 'turn',
      itemId: turnId,
      turnId,
      at: 0,
      ...(outcome ? { outcome } : {}),
    });
    log.upsert(turn('t1'));
    log.upsert(said('一', 't1'));
    log.upsert(turn('t1', 'interrupted'), 't1');
    log.upsert(turn('t1', 'interrupted'), 't1');
    expect(
      log.layout(() => false).map(part => ('interrupted' in part ? 'cut' : 'row' in part ? 'row' : 'lines')),
    ).toEqual(['row', 'cut']);
    expect(cuts(log)).toEqual([true]);
    log.upsert(turn('t2'));
    expect(cuts(log), '开了下一轮').toEqual([false]);
    log.upsert(said('二', 't2'));
    log.upsert(turn('t2', 'interrupted'), 't2');
    expect(cuts(log)).toEqual([false, true]);
    log.upsert(turn('t3'));
    log.upsert(turn('t3', 'replied'));
    expect(cuts(log), '最近一轮回复了').toEqual([false, false]);

    log.load([said('1700', 't1'), turn('t1', 'interrupted'), said('1701', 't2'), turn('t2', 'interrupted')]);
    expect(cuts(log)).toEqual([false, true]);
    log.load([said('1700', 't1'), turn('t1', 'interrupted'), turn('t2')]);
    expect(cuts(log), '快照里最近一轮还在跑').toEqual([false]);

    const overlapping = new ChatLog();
    overlapping.upsert(turn('t1'));
    overlapping.upsert(turn('t2'));
    overlapping.upsert(turn('t2', 'interrupted'));
    expect(cuts(overlapping), '还有别的回合在跑').toEqual([false]);
    overlapping.upsert(turn('t1', 'replied'));
    expect(cuts(overlapping)).toEqual([true]);
  });

  it('被打断的回合占的一项同样计进上限，超出从最早的裁', () => {
    const log = new ChatLog();
    for (let i = 0; i < 300; i++) log.upsert(said(String(i)));
    log.upsert({ kind: 'turn', itemId: 't1', turnId: 't1', at: 0, outcome: 'interrupted' });
    expect(order(log)).toHaveLength(299);
    expect(order(log)[0]).toBe('1');
    expect(cuts(log)).toHaveLength(1);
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
    const lines = () => ['<本地行>'];
    log.append(lines);
    log.upsert({ kind: 'turn', itemId: 't1', turnId: 't1', at: 0 });
    log.upsert(said('t1/1', 't1', '<回复>'));
    log.load([said('1700', 't1', '<回复>'), said('1701')]);
    expect(order(log)).toEqual(['1700', '1701']);
    const parts = log.layout(() => false);
    expect(parts[0]).toEqual({ lines });
    log.upsert(said('1702'));
    expect(order(log)).toEqual(['1700', '1701', '1702']);
  });

  it.each([100, 300])('重放 %i 条历史时保留末尾的本地行，超限只裁掉最早的条目', count => {
    const log = new ChatLog();
    const items = Array.from({ length: count }, (_, i) => said(String(i)));
    const lines = () => ['这一行没有发出'];
    log.load(items);
    log.append(lines);
    log.load(items);
    expect(log.layout(() => false).at(-1)).toEqual({ lines });
    expect(order(log)).toEqual(items.slice(count === 300 ? 1 : 0).map(item => item.itemId));
  });

  it('本地行跟在仍在快照的最近前项之后，同一位置按原序排列，找不到前项就放在开头', () => {
    const log = new ChatLog();
    const first = () => ['开头'];
    const one = () => ['一'];
    const two = () => ['二'];
    const last = () => ['结尾'];
    log.upsert(said('gone'));
    log.append(first);
    log.upsert(said('a'));
    log.append(one);
    log.upsert(said('removed'));
    log.append(two);
    const turn = { kind: 'turn', turnId: 't', itemId: 't', at: 0, outcome: 'interrupted' } as const;
    log.upsert(turn);
    log.upsert({ ...turn, turnId: 'removed', itemId: 'removed-turn' });
    log.append(last);
    log.load([{ ...turn, turnId: 'other', itemId: 'other' }, said('new'), said('a'), turn, said('b')]);
    expect(log.layout(() => false)).toMatchObject([
      { lines: first },
      { interrupted: false },
      { row: { item: { itemId: 'new' } } },
      { row: { item: { itemId: 'a' } } },
      { lines: one },
      { lines: two },
      { interrupted: true },
      { lines: last },
      { row: { item: { itemId: 'b' } } },
    ]);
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
