import { describe, expect, it, vi } from 'vitest';
import { estimateMsgTokens, estimateTextTokens } from '../../packages/api-llm/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import {
  describeLLMFailure,
  estimateTokens,
  historyStart,
  INPUT_CONVENTIONS,
  readHistory,
  tokenPrefixLength,
} from '../../packages/plugin-agent/src/helpers.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { CONTROL_KINDS, type Message, WellKnownKinds } from '../../packages/schema-message/src/index.js';

describe('estimateTokens', () => {
  it('多条消息求和', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    expect(estimateTokens(msgs)).toBe(estimateMsgTokens(msgs[0]) + estimateMsgTokens(msgs[1]));
  });
});

describe('tokenPrefixLength', () => {
  it('估算不超过上限的最长前缀：再多一个字就超', () => {
    for (const text of ['x'.repeat(3000), '汉'.repeat(1000), `${'ab汉'.repeat(400)}末尾`]) {
      for (const max of [0, 1, 7, 100, 614]) {
        const length = tokenPrefixLength(text, max);
        expect(estimateTextTokens(text.slice(0, length))).toBeLessThanOrEqual(max);
        expect(estimateTextTokens(text.slice(0, length + 1))).toBeGreaterThan(max);
      }
    }
  });

  it('整段都不超时是全长', () => {
    expect(tokenPrefixLength('汉'.repeat(10), 15)).toBe(10);
    expect(tokenPrefixLength('', 0)).toBe(0);
  });

  it('中文按每字 1.5 token、英文按每 3.5 字 1 token 截，不按同一个字数', () => {
    expect(tokenPrefixLength('汉'.repeat(1000), 614)).toBe(409);
    expect(tokenPrefixLength('x'.repeat(3000), 614)).toBe(2149);
  });
});

describe('historyStart', () => {
  it('活跃条数不超过它时为 0', () => {
    expect([historyStart(0, 20), historyStart(20, 20)]).toEqual([0, 0]);
  });

  it('超过条数线时按半条线成段前移，两次前移之间不变；一次跨好几段时落在半条线的整数倍上', () => {
    // 条数线 20、半条线 10：(20, 30] 起点 10，(30, 40] 起点 20
    expect([21, 25, 30, 31, 40, 57].map(n => historyStart(n, 20))).toEqual([10, 10, 10, 20, 20, 40]);
    // 奇数条数线的半条线向上取整
    expect([6, 8, 9].map(n => historyStart(n, 5))).toEqual([3, 3, 6]);
  });
});

describe('readHistory', () => {
  const user = (i: number): Message => ({ role: 'user', content: `m${i}`, timestamp: 1000 + i });
  const users = (n: number) => Array.from({ length: n }, (_, i) => user(i));
  /** n 条用户消息，第 9、10 条换成一组工具调用：带调用的助手与它的结果 */
  const withToolGroup = (n: number) => {
    const list = users(n);
    const call = { id: 'call-9', type: 'function' as const, function: { name: 'zz_probe', arguments: '{}' } };
    list[9] = { role: 'assistant', content: null, toolCalls: [call], timestamp: 1009 };
    list[10] = { role: 'tool', content: 'ok', toolCallId: call.id, timestamp: 1010 };
    return list;
  };
  /** 照契约按条数读的后端：只数对话消息，读出第 limit+1 新的那条对话消息之后的全部。记下 getHistory 收到的条数 */
  function store(messages: Message[]) {
    const limits: number[] = [];
    const said = messages.flatMap((m, i) => (CONTROL_KINDS.includes(m.kind ?? '') ? [] : [i]));
    const memory: Pick<MemoryService, 'getHistory' | 'countHistory'> = {
      getHistory: async (_sessionId, limit = 50) => {
        limits.push(limit);
        return messages.slice((said[said.length - limit - 1] ?? -1) + 1);
      },
      countHistory: async () => said.length,
    };
    return { memory, limits };
  }
  const contents = (messages: Message[]) => messages.map(m => m.content);

  it('先数再只读起点之后的那一段', async () => {
    const { memory, limits } = store(users(25));

    expect(await readHistory(memory, 's', 20)).toEqual({ count: 25, messages: users(25).slice(10) });
    expect(limits).toEqual([15]);
  });

  it('只数对话消息：丢掉最早的几条对话消息，夹在丢掉的最后一条之后的标记留下', async () => {
    // 25 条用户消息，m0、m3、m6……之后各跟一条事件标记
    const list = users(25).flatMap((m, i): Message[] =>
      i % 3 === 0
        ? [m, { role: 'system', kind: WellKnownKinds.EventMarker, content: '', timestamp: m.timestamp }]
        : [m],
    );
    // 对话消息 25 条，条数线 20、半条线 10：丢掉最早的 10 条对话消息（到 m9 为止），m9 之前的标记随之丢掉，m9 之后那条留下
    const expected = { count: 25, messages: list.slice(list.findIndex(m => m.content === 'm9') + 1) };
    expect(expected.messages[0].kind).toBe(WellKnownKinds.EventMarker);

    expect(await readHistory(store(list).memory, 's', 20)).toEqual(expected);
  });

  it('起点落在工具调用组中间时去掉开头连续的工具结果（组首在起点之前，已一起丢掉）', async () => {
    const { memory } = store(withToolGroup(25));
    const { messages, count } = await readHistory(memory, 's', 20);
    expect(count).toBe(25);
    expect(contents(messages)).toEqual(Array.from({ length: 14 }, (_, i) => `m${i + 11}`));
  });

  it('起点切开工具组时保留夹进来的消息，下一组调用及其后的孤立结果留给历史清洗', async () => {
    const list = users(25);
    const call = { id: 'call-9', type: 'function' as const, function: { name: 'zz_probe', arguments: '{}' } };
    list[9] = { role: 'assistant', content: null, toolCalls: [call], timestamp: 1009 };
    list[10] = { role: 'assistant', content: '夹在组里', toolCalls: [], timestamp: 1010 };
    list[11] = { role: 'tool', content: 'ok', toolCallId: call.id, timestamp: 1011 };
    list[12] = { role: 'assistant', content: null, toolCalls: [{ ...call, id: 'next' }], timestamp: 1012 };
    list[13] = { role: 'tool', content: '结果', toolCallId: 'next', timestamp: 1013 };
    list[14] = { role: 'tool', content: '组后', toolCallId: 'loose', timestamp: 1014 };
    const { messages } = await readHistory(store(list).memory, 's', 20);
    expect(messages).toEqual([list[10], ...list.slice(12)]);
  });

  it('没有成段丢弃时开头原样交给清洗；条数线为 0 时读全部，不数条数', async () => {
    const orphan: Message[] = [{ role: 'tool', content: 'ok', toolCallId: 'call-0', timestamp: 999 }, user(0), user(1)];
    const { memory, limits } = store(orphan);

    expect(await readHistory(memory, 's', 20)).toEqual({ count: 3, messages: orphan });
    expect(await readHistory(memory, 's', 3)).toEqual({ count: 3, messages: orphan });
    memory.countHistory = vi.fn(memory.countHistory);
    expect(await readHistory(memory, 's', 0)).toEqual({ count: 3, messages: orphan });
    expect(await readHistory(memory, 's', undefined)).toEqual({ count: 3, messages: orphan });
    expect(memory.countHistory).not.toHaveBeenCalled();
    expect(limits).toEqual([20, 3, Infinity, Infinity]);
  });

  it('条数线为 0 时条数同样只数对话消息', async () => {
    const list: Message[] = [
      user(0),
      { role: 'system', kind: WellKnownKinds.EventMarker, content: '', timestamp: 1000 },
      user(1),
    ];

    expect(await readHistory(store(list).memory, 's', 0)).toEqual({ count: 2, messages: list });
  });

  it.each([
    { initial: 20, count: 21, start: 10, reads: [20, 11] },
    { initial: 25, count: 26, start: 10, reads: [15, 16] },
    { initial: 30, count: 31, start: 20, reads: [20, 11] },
    { initial: 25, count: 18, start: 0, reads: [15, 20] },
  ])('统计时 $initial 条，读取时 $count 条，丢掉最早 $start 条', async ({ initial, count, start, reads }) => {
    const { memory, limits } = store(users(count));
    memory.countHistory = vi.fn(memory.countHistory).mockResolvedValueOnce(initial);
    expect(await readHistory(memory, 's', 20)).toEqual({ count, messages: users(count).slice(start) });
    expect(limits).toEqual(reads);
  });

  it('连续两次读取时各来一条消息，按最后一次统计的条数和起点交出历史', async () => {
    const { memory } = store(users(31));
    memory.countHistory = vi.fn(memory.countHistory).mockResolvedValueOnce(29).mockResolvedValueOnce(30);
    memory.getHistory = vi.fn(memory.getHistory).mockImplementationOnce(store(users(30)).memory.getHistory);
    expect(await readHistory(memory, 's', 20)).toEqual({ count: 31, messages: users(31).slice(20) });
    expect(memory.countHistory).toHaveBeenCalledTimes(4);
    expect(vi.mocked(memory.getHistory).mock.calls.map(([, limit]) => limit)).toEqual([19, 20, 11]);
  });

  it('没超线时照读最近条数线那么多条：数完到读之间进来的新消息不会把最早那条挤出去', async () => {
    const messages = users(3);
    const memory: Pick<MemoryService, 'getHistory' | 'countHistory'> = {
      getHistory: async (_sessionId, limit = 50) => messages.slice(-limit),
      countHistory: async () => {
        const count = messages.length;
        messages.push(user(3));
        return count;
      },
    };

    expect(await readHistory(memory, 's', 20)).toEqual({ count: 4, messages: users(4) });
  });
});

describe('INPUT_CONVENTIONS', () => {
  it('包含输入约定标题', () => {
    expect(INPUT_CONVENTIONS).toContain('【输入约定】');
    expect(INPUT_CONVENTIONS).toContain('<forward');
  });
});

describe('describeLLMFailure — 让 LLM 解析失败可诊断', () => {
  /** 说明是文字对象，这里核原文 */
  const explain = (...args: Parameters<typeof describeLLMFailure>) => toSource(describeLLMFailure(...args));

  // 这条曾经是一次真实事故：包改名（plugin-deepseek → plugin-llm-deepseek）后，配置里的
  // llm-ref 全部指向不存在的 entry，整机 LLM 静默全哑，而日志只说「LLM 服务不可用，请检查配置」
  // ——服务其实注册得好好的，坏的只是那条 ref。
  it('没有能对话的 entry → 说没有带 chat 能力的模型', () => {
    const s = explain([]);
    expect(s).toContain('未找到任何具备 chat 能力的模型');
    expect(s).not.toContain('配置指向');
  });

  it('有 entry 但配置 ref 对不上 → 同时报出要找的与现有的', () => {
    const s = explain(['@aalis/plugin-llm-deepseek/deepseek-v4-flash'], {
      provider: '@aalis/plugin-deepseek',
      model: 'deepseek-v4-flash',
    });
    // 钉**角色位**而不是「两个串都出现过」：把 wanted 与 available 互换后语义完全颠倒
    // （会把人指向反方向排查），而两条 toContain 对这种互换完全免疫。
    expect(s, '要找的与现有的必须各就各位').toMatch(
      /不存在：@aalis\/plugin-deepseek\/deepseek-v4-flash。当前可用：[^。]*@aalis\/plugin-llm-deepseek\/deepseek-v4-flash/,
    );
  });

  it('未配置 ref 时不谎称「配置指向」，也不谎称「都不可用」', () => {
    const s = explain(['@aalis/plugin-llm-ollama/gemma4:26b-mlx'], undefined);
    expect(s).not.toContain('配置指向');
    expect(s).toContain('1 个可用 entry');
  });

  it('可用列表过长时截断——这条文案会发进聊天，ollama 能有几十个 entry', () => {
    const many = Array.from({ length: 40 }, (_, i) => `@aalis/plugin-llm-ollama/model-${i}`);
    const s = explain(many, { provider: 'p', model: 'm' });
    expect(s.length, `实测未截断时 40 个模型拼出 1874 字符，当前 ${s.length}`).toBeLessThan(300);
    expect(s).toContain('model-4 等 40 个（用 /model 查看全部）');
  });

  it('只给提供者或模型时不拼接完整模型引用', () => {
    for (const ref of [{ provider: 'p' }, { model: 'm' }]) expect(explain(['x/y'], ref)).not.toContain('配置指向');
  });
});
