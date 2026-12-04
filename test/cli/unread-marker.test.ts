import { describe, expect, it } from 'vitest';
import type { TimelineItem } from '../../packages/cli/src/session-view.js';
import { scriptedInstance, settle, terminalOn } from '../fixtures/terminal.js';

// ════════════════════════════════════════════════════════════
// 停在帮助页时进了聊天区的新消息：标题栏的 CHAT 页签带计数，切回聊天页即清。她带正文的回复与画出来的通知各计一条，流式写出的
// 回复在有了正文时计一次；工具调用与还没有正文的回复不计。终端客户端接在照会话协议回应的替身上，推送由用例发
// ════════════════════════════════════════════════════════════

/** s1 上快照之后的第 seq 个推送 */
const at = (seq: number) => ({ sessionId: 's1', epoch: 'e1', seq });

describe('非聊天页的新消息提示', () => {
  it('帮助页收到消息：CHAT 页签带计数，再来一条递增；流式写出的回复计一次，工具调用不计；Ctrl+T 切回聊天即清', async () => {
    const instance = scriptedInstance();
    const term = await terminalOn(async () => instance.endpoint, { rows: 20, columns: 100 });
    await term.say('<建会话>');
    await settle();
    expect(instance.called('turn/send')).toHaveLength(1);
    await term.ctrl('g');
    expect(term.frame()).toContain('[HELP]');
    expect(term.frame()).not.toMatch(/CHAT\(\d+\)/);

    const notice: TimelineItem = {
      kind: 'notice',
      itemId: 'n1',
      at: 0,
      topic: 'zz',
      text: '<第一条>',
      attachments: [],
    };
    instance.push('item/completed', { ...at(1), item: notice });
    await settle();
    expect(term.frame()).toContain('CHAT(1)');

    const reply = (itemId: string, text: string): TimelineItem => ({
      kind: 'agent-message',
      itemId,
      turnId: 't1',
      at: 0,
      text,
      attachments: [],
    });
    instance.push('item/started', { ...at(2), item: reply('t1/1', '') });
    await settle();
    expect(term.frame(), '还没有正文的回复不计').toContain('CHAT(1)');
    instance.push('item/delta', { ...at(3), itemId: 't1/1', text: '整条' });
    instance.push('item/delta', { ...at(4), itemId: 't1/1', text: '回复' });
    instance.push('item/completed', { ...at(5), item: reply('t1/1', '整条回复') });
    instance.push('item/started', {
      ...at(6),
      item: { kind: 'tool-call', itemId: 'c1', turnId: 't1', at: 0, name: 'zz_probe', args: {}, status: 'running' },
    });
    await settle();
    expect(term.frame(), '流式写出的回复计一次，工具调用不计').toContain('CHAT(2)');
    instance.push('item/completed', { ...at(7), item: reply('t1/3', '<第二条>') });
    await settle();
    expect(term.frame()).toContain('CHAT(3)');

    await term.ctrl('t');
    expect(term.frame()).toContain('[CHAT]');
    expect(term.frame()).not.toMatch(/CHAT\(\d+\)/);
    expect(term.frame().split('整条回复').length - 1, '流式写出的回复只画一次').toBe(1);
    await term.exit();
  });
});
