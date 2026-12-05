import { describe, expect, it } from 'vitest';
import type { TimelineItem } from '../../packages/cli/src/session-view.js';
import { scriptedInstance, terminalOn } from '../fixtures/terminal.js';

// ════════════════════════════════════════════════════════════
// 结构化输出的一轮里她还没定的话（带 pending）：正文是模型交出的信封原样，聊天区只写一行「正在生成」，不画信封；回复发出、换成
// 正文并去掉 pending 之后照常画正文。终端客户端接在照会话协议回应的替身上：第一句话建会话、订上，快照里是这些条目
// ════════════════════════════════════════════════════════════

const base = { turnId: 't1', at: 0 };
const ENVELOPE = '{"reply":"<好的>","mood":"<开心>"';
const said = (pending: boolean, text: string): TimelineItem => ({
  kind: 'agent-message',
  itemId: 't1/1',
  ...base,
  text,
  attachments: [],
  ...(pending ? { pending: true as const } : {}),
});

describe('结构化输出的一轮里还没定的话', () => {
  it('带 pending 的只写「正在生成」、不画信封；换成正文之后画正文', async () => {
    const instance = scriptedInstance({
      'session/subscribe': () => ({ epoch: 'e1', seq: 0, items: [said(true, ENVELOPE)], approvals: [] }),
    });
    const term = await terminalOn(async () => instance.endpoint, { rows: 30, columns: 100 });
    await term.say('<建会话>');
    await term.shown('正在生成');
    expect(term.lines().find(line => line.includes('正在生成'))).toMatch(/✦ Aalis\s+│ 正在生成/);
    expect(term.lines().some(line => line.includes('"reply"'))).toBe(false);

    instance.push('item/completed', { sessionId: 's1', epoch: 'e1', seq: 1, item: said(false, '<好的>') });
    await term.shown('<好的>');
    expect(term.lines().find(line => line.includes('<好的>'))).toMatch(/✦ Aalis\s+│ <好的>/);
    expect(term.lines().some(line => line.includes('正在生成'))).toBe(false);
  });
});
