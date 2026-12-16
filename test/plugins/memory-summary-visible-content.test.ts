import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { conversationOf, fakeSummaryLLM, setupSummary, systemOf } from '../fixtures/memory-summary.js';

async function setup(messages: Message[]) {
  const llm = fakeSummaryLLM();
  const { app, host, memory, compression } = await setupSummary({ summaryBudgetRatio: 0 }, llm.model);
  onTestFinished(() => app.stop());
  for (const message of messages) await memory.saveMessage('s', message);
  const compress = async () => {
    await compression.compress('s', { reason: 'manual' });
    return llm.requests[0];
  };
  return { host, compress };
}

describe('plugin-memory-summary: 摘要输入与模型历史共用正文', () => {
  it('用户消息按压缩开始时的年份标注时间，补回的写漏收', async () => {
    const { host, compress } = await setup([
      { role: 'user', content: '上次的提问', timestamp: new Date(2024, 11, 7, 21, 56).getTime() },
      {
        role: 'user',
        content: '漏收的提问',
        timestamp: new Date(2025, 11, 31, 23, 58).getTime(),
        metadata: { [WellKnownMetadataKeys.Backfilled]: true },
      },
    ]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2025, 11, 31, 23, 59).getTime());
    onTestFinished(() => clock.mockRestore());
    host.events.use.on('session:step', step => {
      if (step.status === 'start') clock.mockReturnValue(new Date(2026, 0, 1).getTime());
    });

    expect(conversationOf(await compress())).toBe(
      '用户: (2024/12/7 21:56) 上次的提问\n用户: (12/31 23:58 漏收) 漏收的提问',
    );
  });

  it('助手回复保留完整的 JSON 信封与普通正文，用户和助手没有正文时写空', async () => {
    const envelope = JSON.stringify({ reply: '北京今天晴', mood: '开心' });
    const { compress } = await setup([
      { role: 'user', content: null },
      { role: 'assistant', content: envelope, metadata: { [WellKnownMetadataKeys.VisibleContent]: '北京今天晴' } },
      { role: 'assistant', content: ' 普通回复 ' },
      { role: 'assistant', content: '' },
    ]);
    expect(conversationOf(await compress())).toBe(`用户: (空)\n助手: ${envelope}\n助手:  普通回复 \n助手: (空)`);
  });

  it('通知与工具结果只有空白时都标明为空', async () => {
    const { compress } = await setup([
      { role: 'notice', content: ' ' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'c', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
      },
      { role: 'tool', toolCallId: 'c', content: ' ' },
    ]);
    expect(conversationOf(await compress())).toBe('通知: (空)\n助手: 调用 lookup({})\n工具结果(lookup): (空)');
  });

  it('工具调用前言取存下的原文，去掉首尾空白，只有空白时省略，参数截到 200 字', async () => {
    const envelope = JSON.stringify({ reply: '先查一下', mood: '专注' });
    const args = JSON.stringify({ query: '天气'.repeat(120) });
    const { compress } = await setup([
      {
        role: 'assistant',
        content: `  ${envelope}\n`,
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }],
        metadata: { [WellKnownMetadataKeys.VisibleContent]: '先查一下' },
      },
      { role: 'tool', toolCallId: 'c1', content: '晴' },
      {
        role: 'assistant',
        content: '  ',
        toolCalls: [{ id: 'c2', type: 'function', function: { name: 'search', arguments: args } }],
      },
      { role: 'tool', toolCallId: 'c2', content: '多云' },
    ]);
    expect(conversationOf(await compress())).toBe(
      `助手: ${envelope} 调用 get_weather({"city":"北京"})\n工具结果(get_weather): 晴\n` +
        `助手: 调用 search(${args.slice(0, 200)}…)\n工具结果(search): 多云`,
    );
  });

  it('系统提示先列摘要各节，再要求最后一行写保留编号，随后说明预算', async () => {
    const { compress } = await setup([{ role: 'user', content: '第一问' }]);
    const system = systemOf(await compress());
    expect(system).toContain('\n按下面的小节依次输出，');
    expect(system).not.toContain('第一行写【保留原文】');
    expect(system).toMatch(
      /【未完成的事】.*\n最后一行写【保留原文】，后面列出要保留的编号，如 #3 #12；一条都不留时写「无」。\n摘要与保留的原文合计约/,
    );
  });
});
