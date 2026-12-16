import { describe, expect, it } from 'vitest';
import { groupToolCalls, type Message } from '../../packages/schema-message/src/index.js';

// ════════════════════════════════════════════════════════════
// 历史里的工具调用组（schema-message 的 groupToolCalls）：读历史的各方只比单位的形状，不各自再判哪条是组外的结果
// ════════════════════════════════════════════════════════════

const call = (...ids: string[]): Message => ({
  role: 'assistant',
  content: null,
  toolCalls: ids.map(id => ({ id, type: 'function', function: { name: 'zz_probe', arguments: '{}' } })),
});
const result = (id: string): Message => ({ role: 'tool', content: 'ok', toolCallId: id });
const said = (content: string): Message => ({ role: 'user', content });

describe('groupToolCalls', () => {
  it('空调用列表和带调用字段的用户消息各自单列，组内插话挪到组后', () => {
    const messages: Message[] = [
      result('x'),
      call(),
      { ...call('x'), role: 'user' },
      call('a', 'b'),
      said('<夹进来>'),
      result('a'),
      result('b'),
      call('c'),
      said('<乙>'),
    ];
    expect(groupToolCalls(messages)).toEqual([
      { at: [0], shape: 'loose' },
      { at: [1], shape: 'single' },
      { at: [2], shape: 'single' },
      { at: [3, 5, 6], shape: 'complete' },
      { at: [4], shape: 'single' },
      { at: [7], shape: 'partial' },
      { at: [8], shape: 'single' },
    ]);
  });
});
