import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { todoList } from '../../packages/api-todo-list/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import {
  conversationOf,
  endTurn,
  fakeSummaryLLM,
  requestTokens,
  setupSummary,
  startTurn,
  usageEvent,
} from '../fixtures/memory-summary.js';

// ════════════════════════════════════════════════════════════
// 全量压缩：切分点之前的全部活跃历史压成一份摘要，切分点之后到达的消息原样留在活跃历史里。
// 后台压缩在回合结束时按这一轮最后一次调用的用量判定；手动压缩短对话也完整压一次。
// 没压成什么都不动：不写摘要、不归档、不写分隔标记。
// 用量的窗口与裁剪预算缺省都是 1000，默认压缩线 0.8 下有效阈值为 800。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(...args: Parameters<typeof setupSummary>) {
  const env = await setupSummary(...args);
  apps.push(env.app);
  const statuses: string[] = [];
  env.host.events.use.on('session:step', info => void statuses.push(`${info.sessionId}:${info.status}`));
  return { ...env, statuses };
}

async function seed(memory: MemoryService, sessionId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await memory.saveMessage(sessionId, { role: i % 2 === 0 ? 'user' : 'assistant', content: `第 ${i} 条消息` });
  }
}

const active = (memory: MemoryService, sessionId: string) => memory.getHistory(sessionId, Infinity);
const summaryOf = async (memory: MemoryService, sessionId: string) =>
  (await memory.getMetadata('summary', sessionId))?.summary;
const MARKER = { role: 'system', kind: 'event-marker', content: '对话已压缩' };
const shape = (m: Message) => ({ role: m.role, kind: m.kind, content: m.content });
/** 没有触发的后台压缩不会有任何动静：等几拍再看 */
const settle = () => new Promise<void>(r => setTimeout(r, 20));

/** 摘要模型挂在闸门上：放行前可以往会话里写消息、改历史 */
function gatedLLM() {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const llm = fakeSummaryLLM({
    reply: async () => {
      await gate;
      return 'SUMMARY-TEXT';
    },
  });
  return { ...llm, release };
}

describe('plugin-memory-summary: 压缩随停用中止', () => {
  it('摘要模型调用途中停用：交给它的中止信号随之断开，压缩以中止原因拒绝，不告警没压成', async () => {
    const llm = fakeSummaryLLM({
      reply: request =>
        new Promise<string>((_, reject) =>
          request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true }),
        ),
    });
    const warns: string[] = [];
    const logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { app, memory, compression } = await setup({}, llm.model, logger as never);
    await seed(memory, 's', 3);
    const failure = compression.compress('s', { reason: 'manual' }).then(
      () => undefined,
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    await app.plugins.disable('@aalis/plugin-memory-summary');
    expect(llm.requests[0].signal?.aborted).toBe(true);
    expect(await failure).toMatchObject({ name: 'AbortError' });
    expect(warns.filter(line => line.includes('没有压成'))).toEqual([]);
  });
});

describe('plugin-memory-summary: 思考档位', () => {
  it('摘要请求带模型的后台调用档位（故意不是最浅的一档）', async () => {
    const llm = fakeSummaryLLM();
    const thinking = {
      levels: [
        { id: 'off', label: '关' },
        { id: 'low', label: '低' },
        { id: 'high', label: '高' },
      ],
      default: 'high',
      background: 'low',
    };
    const { memory, compression } = await setup({}, { ...llm.model, thinking });
    await seed(memory, 's', 3);

    await compression.compress('s', { reason: 'manual' });

    expect(llm.requests.map(request => request.think)).toEqual(['low']);
  });
});

describe('plugin-memory-summary: 手动压缩', () => {
  it('历史只有 3 条：照常报进度，三条全部进摘要，活跃历史只剩分隔标记', async () => {
    const llm = fakeSummaryLLM();
    const { memory, compression, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 3);

    await compression.compress('s', { reason: 'manual' });

    expect(statuses).toEqual(['s:start', 's:done']);
    for (const i of [0, 1, 2]) expect(llm.text()).toContain(`第 ${i} 条消息`);
    expect(await summaryOf(memory, 's')).toBe('SUMMARY-TEXT');
    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
  });

  it('排在前面的监听方处理开始很慢：后面的监听方照样先收到开始、再收到结束', async () => {
    const { host, memory, compression } = await setup({}, fakeSummaryLLM().model);
    await seed(memory, 's', 3);
    let release!: () => void;
    const slow = new Promise<void>(r => (release = r));
    host.events.use.on('session:step', async info => {
      if (info.status === 'start') await slow;
    });
    const seen: string[] = [];
    host.events.use.on('session:step', info => void seen.push(info.status));
    const compressed = compression.compress('s', { reason: 'manual' });
    await settle();
    release();
    await compressed;
    expect(seen).toEqual(['start', 'done']);
  });

  it('历史为空、或只剩分隔标记时什么都不做，不报进度、不调模型', async () => {
    const llm = fakeSummaryLLM();
    const { memory, compression, statuses } = await setup({}, llm.model);
    await compression.compress('s', { reason: 'manual' });
    expect(statuses).toEqual([]);

    await seed(memory, 's', 2);
    await compression.compress('s', { reason: 'manual' });
    await compression.compress('s', { reason: 'manual' });
    expect(statuses).toEqual(['s:start', 's:done']);
    expect(llm.requests).toHaveLength(1);
    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
  });

  it('同一会话正在压缩时再压：拒绝并说明，不另行发起一次', async () => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 4);
    const first = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('正在压缩');
    llm.release();
    await first;
    expect(llm.requests).toHaveLength(1);
  });

  it('开始压之前就失败（读不出历史）：拒绝并带原因，不报进度', async () => {
    const { memory, compression, statuses } = await setup();
    vi.spyOn(memory, 'getHistory').mockRejectedValueOnce(new Error('记忆库读不出'));
    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('记忆库读不出');
    expect(statuses).toEqual([]);
  });

  it('压缩期间到达的消息不受影响：落定后仍在活跃历史里，不进这次的摘要', async () => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 4);
    const done = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    await memory.saveMessage('s', { role: 'user', content: '压缩期间的提问' });
    await memory.saveMessage('s', { role: 'assistant', content: '压缩期间的回答' });
    llm.release();
    await done;

    expect((await active(memory, 's')).map(m => m.content)).toEqual(['压缩期间的提问', '压缩期间的回答', '对话已压缩']);
    expect(llm.text()).not.toContain('压缩期间');
  });
});

describe('plugin-memory-summary: 切分点', () => {
  const call = (id: string) => ({ id, type: 'function' as const, function: { name: `probe_${id}`, arguments: '{}' } });

  it.each([
    ['只写了 assistant', [] as string[]],
    ['结果只写了一部分', ['a']],
  ])('快照末尾的工具调用组没写全（%s）：切分点退到它之前，它与随后写入的结果都留在活跃历史里', async (_label, before) => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 3);
    await memory.saveMessage('s', { role: 'assistant', content: '', toolCalls: [call('a'), call('b')] });
    const result = (id: string) => memory.saveMessage('s', { role: 'tool', toolCallId: id, content: `结果 ${id}` });
    for (const id of before) await result(id);

    const done = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    for (const id of ['a', 'b'].filter(id => !before.includes(id))) await result(id);
    llm.release();
    await done;

    expect((await active(memory, 's')).map(m => [m.role, m.toolCallId ?? m.toolCalls?.map(c => c.id).join()])).toEqual([
      ['assistant', 'a,b'],
      ['tool', 'a'],
      ['tool', 'b'],
      ['system', undefined],
    ]);
    expect(llm.text()).toContain('第 2 条消息');
    expect(llm.text()).not.toContain('probe_a');
  });

  it('没写全的组里夹着别的消息（按时间戳读历史的存储，组写入期间到的排在调用与结果之间）：切分点照样退到组首之前，夹进来的与随后写入的结果都留在活跃历史里', async () => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 3);
    await memory.saveMessage('s', { role: 'assistant', content: '', toolCalls: [call('a'), call('b')] });
    await memory.saveMessage('s', { role: 'user', content: '<夹进来>' });
    await memory.saveMessage('s', { role: 'tool', toolCallId: 'a', content: '结果 a' });

    const done = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    await memory.saveMessage('s', { role: 'tool', toolCallId: 'b', content: '结果 b' });
    llm.release();
    await done;

    expect(
      (await active(memory, 's')).map(m => [m.role, m.toolCallId ?? m.toolCalls?.map(c => c.id).join() ?? m.content]),
    ).toEqual([
      ['assistant', 'a,b'],
      ['user', '<夹进来>'],
      ['tool', 'a'],
      ['tool', 'b'],
      ['system', '对话已压缩'],
    ]);
    expect(llm.text()).not.toContain('<夹进来>');
  });

  it('调用写下、结果还没写时又写进了别的消息（工具执行当中发出的文件、别人这时说的话）：切分点照样退到组首之前，它们与随后写入的结果都留在活跃历史里', async () => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 3);
    await memory.saveMessage('s', { role: 'assistant', content: '', toolCalls: [call('a')] });
    await memory.saveMessage('s', { role: 'user', content: '<执行当中>' });

    const done = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    await memory.saveMessage('s', { role: 'tool', toolCallId: 'a', content: '结果 a' });
    llm.release();
    await done;

    expect(
      (await active(memory, 's')).map(m => [m.role, m.toolCallId ?? m.toolCalls?.map(c => c.id).join() ?? m.content]),
    ).toEqual([
      ['assistant', 'a'],
      ['user', '<执行当中>'],
      ['tool', 'a'],
      ['system', '对话已压缩'],
    ]);
    expect(llm.text()).not.toContain('<执行当中>');
  });

  it('执行当中进程退出留下的没写全的组，之后又有一轮写下了回合记录：不再等它的结果，照常压进摘要', async () => {
    const llm = gatedLLM();
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 3);
    await memory.saveMessage('s', {
      role: 'assistant',
      content: '<更早一轮的答>',
      metadata: { turnRecord: { outcome: 'replied' } },
    });
    await memory.saveMessage('s', { role: 'assistant', content: '', toolCalls: [call('a')] });
    await memory.saveMessage('s', { role: 'user', content: '<之后一轮的问>' });
    await memory.saveMessage('s', {
      role: 'assistant',
      content: '<之后一轮的答>',
      metadata: { turnRecord: { outcome: 'replied' } },
    });

    const done = compression.compress('s', { reason: 'manual' });
    await expect.poll(() => llm.requests.length).toBe(1);
    llm.release();
    await done;

    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
    expect(llm.text()).toContain('<之后一轮的答>');
  });
});

describe('plugin-memory-summary: 落笔前核对', () => {
  it('压缩期间前缀里的一条被删（回滚）：整次作废，不写摘要、不归档、不写分隔标记，以原因拒绝', async () => {
    const llm = gatedLLM();
    const { memory, compression, statuses } = await setup({}, llm.model);
    for (let i = 0; i < 4; i++) {
      await memory.saveMessage('s', {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `第 ${i} 条`,
        timestamp: 1000 + i,
      });
    }
    const done = compression.compress('s', { reason: 'manual' }).then(
      () => 'done',
      (err: Error) => err.message,
    );
    await expect.poll(() => llm.requests.length).toBe(1);
    await memory.deleteMessagesByTimestamps('s', [1002]);
    llm.release();

    expect(await done).toContain('历史被改动');
    expect(await summaryOf(memory, 's')).toBeUndefined();
    expect((await active(memory, 's')).map(m => m.content)).toEqual(['第 0 条', '第 1 条', '第 3 条']);
    expect(statuses).toEqual(['s:start', 's:error']);
  });

  it('写摘要与归档之间又追加了一条：它在段外，照常压成，追加的那条留在活跃历史里', async () => {
    const { memory, compression, statuses } = await setup();
    await seed(memory, 's', 4);
    const save = memory.saveMetadata.bind(memory);
    memory.saveMetadata = async (namespace, key, data) => {
      await save(namespace, key, data);
      if (namespace === 'summary') await memory.saveMessage(key, { role: 'user', content: '追加' });
    };
    const archive = memory.archiveSpan.bind(memory);
    const spans: unknown[] = [];
    memory.archiveSpan = (sessionId, span) => {
      spans.push(span);
      return archive(sessionId, span);
    };

    await compression.compress('s', { reason: 'manual' });

    expect(spans).toEqual([{ count: 4, keep: [] }]);
    expect(await summaryOf(memory, 's')).toBe('SUMMARY-TEXT');
    expect((await active(memory, 's')).filter(m => m.kind !== MARKER.kind).map(m => m.content)).toEqual(['追加']);
    expect(statuses).toEqual(['s:start', 's:done']);
  });
});

describe('plugin-memory-summary: 没压成', () => {
  const failing: Array<[string, Partial<LLMModel>]> = [
    [
      '抛错',
      {
        async chat() {
          throw new Error('fake timeout');
        },
      },
    ],
    ['返回空白', { chat: async () => ({ content: '  ' }) }],
    [
      '流式中途断开',
      {
        async chat() {
          throw new Error('本用例应走 chatStream');
        },
        async *chatStream() {
          yield { contentDelta: '前半截…' };
          throw new Error('fake stream timeout');
        },
      },
    ],
  ];

  it.each(failing)('摘要模型%s：历史、摘要与分隔标记都不动，以原因拒绝并报 error', async (_label, behavior) => {
    const model = { ...fakeSummaryLLM().model, ...behavior } as LLMModel;
    const { memory, compression, statuses } = await setup({}, model);
    await memory.saveMetadata('summary', 's', { summary: 'GOOD-OLD-SUMMARY' });
    await seed(memory, 's', 6);

    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('摘要模型');

    expect(await summaryOf(memory, 's')).toBe('GOOD-OLD-SUMMARY');
    expect((await active(memory, 's')).map(m => m.content)).toEqual([0, 1, 2, 3, 4, 5].map(i => `第 ${i} 条消息`));
    expect(statuses).toEqual(['s:start', 's:error']);
  });

  it('流式摘要模型：增量拼成整段摘要', async () => {
    const model = {
      ...fakeSummaryLLM().model,
      async *chatStream() {
        yield { contentDelta: '流式' };
        yield { contentDelta: '摘要' };
      },
    } as LLMModel;
    const { memory, compression } = await setup({}, model);
    await seed(memory, 's', 2);
    await compression.compress('s', { reason: 'manual' });
    expect(await summaryOf(memory, 's')).toBe('流式摘要');
  });
});

describe('plugin-memory-summary: 后台触发', () => {
  it('只认这一轮的用量：不带 turnId 的快照、上一轮留下的用量远超阈值也不触发', async () => {
    const llm = fakeSummaryLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    const far = { used: 990, compressible: 900 };

    await host.events.use.emit('token:usage', usageEvent('s', far));
    await endTurn(host, 's');
    await host.events.use.emit('token:usage', usageEvent('s', far, { turnId: 'earlier' }));
    await endTurn(host, 's');
    await settle();
    expect(llm.requests).toHaveLength(0);

    await endTurn(host, 's', far);
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);
  });

  it.each(['aborted', 'interrupted', 'error'] as const)('结局为 %s 的回合不判', async outcome => {
    const llm = fakeSummaryLLM();
    const { host, memory } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    await endTurn(host, 's', { used: 990, compressible: 900 }, { outcome });
    await settle();
    expect(llm.requests).toHaveLength(0);
  });

  it('回差：压完后用量仍到线、可压缩部分不到线的一半时不触发；涨到线的一半后再压', async () => {
    const llm = fakeSummaryLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);

    await seed(memory, 's', 2);
    await endTurn(host, 's', { used: 850, compressible: 399 });
    await settle();
    expect(llm.requests).toHaveLength(1);

    await endTurn(host, 's', { used: 850, compressible: 400 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:done', 's:start', 's:done']);
  });

  it('有效阈值：压缩线 × 窗口高于裁剪预算时按裁剪预算判', async () => {
    const llm = fakeSummaryLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    await endTurn(host, 's', { used: 499, compressible: 400, tokenBudget: 500 });
    await settle();
    expect(statuses).toEqual([]);

    await endTurn(host, 's', { used: 500, compressible: 250, tokenBudget: 500 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);
  });

  // 用量是硬裁剪之后量的：裁剪预算 900、压不掉的部分 100，可压缩部分至多 800，失败之后涨不了多少
  const trimmed = (compressible: number) => ({ used: compressible + 100, compressible, tokenBudget: 900 });

  it('失败不裁切：历史、摘要与分隔标记都不动；之后隔一轮再试，用量已涨到裁剪预算也照样重试并压成', async () => {
    let fail = true;
    const llm = fakeSummaryLLM({
      reply: () => {
        if (fail) throw new Error('fake timeout');
        return 'NEW-SUMMARY';
      },
    });
    const { host, memory, statuses } = await setup({}, llm.model);
    await memory.saveMetadata('summary', 's', { summary: 'OLD-SUMMARY' });
    await seed(memory, 's', 20);

    await endTurn(host, 's', trimmed(750));
    await expect.poll(() => statuses).toEqual(['s:start', 's:error']);
    expect(await active(memory, 's')).toHaveLength(20);
    expect(await summaryOf(memory, 's')).toBe('OLD-SUMMARY');

    fail = false;
    await endTurn(host, 's', trimmed(800));
    await settle();
    expect(llm.requests).toHaveLength(1);

    await endTurn(host, 's', trimmed(800));
    await expect.poll(() => statuses).toEqual(['s:start', 's:error', 's:start', 's:done']);
    expect(await summaryOf(memory, 's')).toBe('NEW-SUMMARY');
    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
  });

  it('连续没压成：第 k 次失败之后隔 2 的 k 次方轮再试，封顶 32 轮', async () => {
    const llm = fakeSummaryLLM({
      reply: () => {
        throw new Error('fake timeout');
      },
    });
    const { host, memory } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    const retried: number[] = [];
    for (let turn = 1; turn <= 100; turn++) {
      const before = llm.requests.length;
      await endTurn(host, 's', trimmed(800));
      await settle();
      if (llm.requests.length > before) retried.push(turn);
    }
    expect(retried).toEqual([1, 3, 7, 15, 31, 63, 95]);
  });

  it('压缩落定之前开始、落定之后才结束的一轮不判：它的用量是按压缩之前的历史算的', async () => {
    const llm = gatedLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => llm.requests.length).toBe(1);

    const during = startTurn(host, 's');
    await memory.saveMessage('s', { role: 'user', content: '压缩期间的提问' });
    await memory.saveMessage('s', { role: 'assistant', content: '压缩期间的回答' });
    llm.release();
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);
    await during.end({ used: 900, compressible: 500 });
    await settle();
    expect(llm.requests).toHaveLength(1);
    expect((await active(memory, 's')).map(m => m.content)).toEqual(['压缩期间的提问', '压缩期间的回答', '对话已压缩']);

    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:done', 's:start', 's:done']);
  });

  it('这一轮最后一次用量之后、回合结束之前到了一条快照：仍按这一轮的用量判', async () => {
    const llm = fakeSummaryLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    const turn = startTurn(host, 's');
    await host.events.use.emit(
      'token:usage',
      usageEvent('s', { used: 900, compressible: 500 }, { turnId: turn.turnId }),
    );
    await host.events.use.emit('token:usage', usageEvent('s', { used: 100, compressible: 50 }));
    await turn.end();
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);
  });

  it('清空之前开始、清空之后才结束的一轮不判：它的用量是按清空之前的历史算的', async () => {
    const llm = fakeSummaryLLM();
    const { host, memory, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    const turn = startTurn(host, 's');
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', results: [] });
    await turn.end({ used: 900, compressible: 500 });
    await settle();
    expect(llm.requests).toHaveLength(0);

    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:done']);
  });

  it.each([
    ['手动压缩压成', 'manual'],
    ['会话级清理（/clear、删除会话）', 'session'],
    ['全局清理', 'all'],
  ] as const)('失败记录在%s之后清掉：下一次到线照常压缩', async (_label, reset) => {
    let fail = true;
    const llm = fakeSummaryLLM({
      reply: () => {
        if (fail) throw new Error('fake timeout');
        return 'NEW-SUMMARY';
      },
    });
    const { host, memory, compression, statuses } = await setup({}, llm.model);
    await seed(memory, 's', 6);
    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => statuses).toEqual(['s:start', 's:error']);

    fail = false;
    if (reset === 'manual') await compression.compress('s', { reason: 'manual' });
    else await host.hooks.use.run('memory:clear', { scope: reset, sessionId: 's', results: [] });
    await seed(memory, 's', 2);
    const before = llm.requests.length;
    await endTurn(host, 's', { used: 900, compressible: 500 });
    await expect.poll(() => llm.requests.length).toBe(before + 1);
  });
});

describe('plugin-memory-summary: 分块', () => {
  it('输入超过摘要模型的单次容量：逐块增量，上一块的结果作为下一块的已有摘要，每次请求都装得下，最终一份摘要', async () => {
    const llm = fakeSummaryLLM({ contextLength: 3000, maxOutputTokens: 512, reply: (_req, i) => `摘要${i}` });
    const { memory, compression } = await setup({}, llm.model);
    for (let i = 0; i < 30; i++) {
      await memory.saveMessage('s', {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `第 ${i} 条消息。。。。。。。。。。`,
      });
    }
    await memory.saveMessage('s', { role: 'user', content: `长消息${'甲'.repeat(1200)}完` });

    await compression.compress('s', { reason: 'manual' });

    const chunks = llm.requests.map(conversationOf);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const request of llm.requests) expect(requestTokens(request)).toBeLessThanOrEqual(3000);
    for (let i = 0; i < 30; i++) {
      expect(
        chunks.filter(chunk => chunk.includes(`第 ${i} 条消息`)),
        `第 ${i} 条`,
      ).toHaveLength(1);
    }
    expect(chunks.join('').match(/甲/g)).toHaveLength(1200);
    expect(chunks.join('')).toContain('完');
    for (let i = 1; i < chunks.length; i++) expect(llm.text(i)).toContain(`以下是之前的对话摘要：\n摘要${i - 1}`);
    expect(await summaryOf(memory, 's')).toBe(`摘要${chunks.length - 1}`);
    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
  });

  it('待办作为最后一行一起分块：每次请求仍装得下，只在最后一块出现一次', async () => {
    // 窗口取到待办那一行不超过每次容量的一半：超过一半的会切成几段
    const llm = fakeSummaryLLM({ contextLength: 5000, maxOutputTokens: 512 });
    const { memory, compression, host } = await setup({}, llm.model);
    const title = `核对${'办'.repeat(380)}`;
    host.provide.use(todoList, {
      get: async () => [{ id: 1, title, status: 'in-progress' }],
      clear: async () => {},
    });
    for (let i = 0; i < 5; i++)
      await memory.saveMessage('s', { role: 'user', content: `第 ${i} 条${'。'.repeat(260)}` });

    await compression.compress('s', { reason: 'manual' });

    const chunks = llm.requests.map(conversationOf);
    expect(chunks.length).toBeGreaterThan(1);
    for (const request of llm.requests) expect(requestTokens(request)).toBeLessThanOrEqual(5000);
    const todoLine = `当前任务列表状态：\n- [in-progress] ${title}`;
    expect(chunks.at(-1)).toContain(todoLine);
    expect(chunks.filter(chunk => chunk.includes('当前任务列表状态'))).toHaveLength(1);
  });

  it('中间一块失败：整次失败，摘要与历史都不动', async () => {
    const llm = fakeSummaryLLM({
      contextLength: 3000,
      maxOutputTokens: 512,
      reply: (_req, i) => {
        if (i === 1) throw new Error('第二块超时');
        return `摘要${i}`;
      },
    });
    const { memory, compression, statuses } = await setup({}, llm.model);
    await memory.saveMetadata('summary', 's', { summary: 'OLD-SUMMARY' });
    for (let i = 0; i < 60; i++) {
      await memory.saveMessage('s', { role: 'user', content: `第 ${i} 条消息。。。。。。。。。。` });
    }

    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('第二块超时');

    expect(llm.requests).toHaveLength(2);
    expect(await summaryOf(memory, 's')).toBe('OLD-SUMMARY');
    expect(await active(memory, 's')).toHaveLength(60);
    expect(statuses).toEqual(['s:start', 's:error']);
  });

  it('分块途中会话被清空：不再请求后面的块，整次作废', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const llm = fakeSummaryLLM({
      contextLength: 3000,
      maxOutputTokens: 512,
      reply: async (_req, i) => {
        if (i === 0) await gate;
        return `摘要${i}`;
      },
    });
    const { host, memory, compression } = await setup({}, llm.model);
    for (let i = 0; i < 60; i++) {
      await memory.saveMessage('s', { role: 'user', content: `第 ${i} 条消息。。。。。。。。。。` });
    }
    const done = compression.compress('s', { reason: 'manual' }).then(
      () => 'done',
      (err: Error) => err.message,
    );
    await expect.poll(() => llm.requests.length).toBe(1);
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', results: [] });
    release();

    expect(await done).toBe('压缩期间会话被清空');
    expect(llm.requests).toHaveLength(1);
  });

  it('每次请求都装得下：输入（提示词、至多物理上限那么多的已有摘要、这一块）加输出上限不超过摘要模型的窗口', async () => {
    // 物理上限 min(4096, 8192 / 4) = 2048，也是请求的输出上限；上一块的摘要可能是按更大的预算写的，摘要模型每次都写到物理
    // 上限（按每字 2 token 折算）
    const llm = fakeSummaryLLM({ contextLength: 8192, maxOutputTokens: 4096, reply: () => '摘'.repeat(1024) });
    const { memory, compression } = await setup({}, llm.model);
    for (let i = 0; i < 60; i++) {
      await memory.saveMessage('s', {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `第 ${i} 条消息${'。'.repeat(100)}`,
      });
    }

    await compression.compress('s', { reason: 'manual' });

    expect(llm.requests.length).toBeGreaterThan(1);
    for (const request of llm.requests) expect(requestTokens(request)).toBeLessThanOrEqual(8192);
    expect((await active(memory, 's')).map(shape)).toEqual([MARKER]);
  });

  it('摘要模型的窗口装不下输出上限：拒绝并说明（输出上限是物理上限 min(512, 512 / 4) = 128），不调模型', async () => {
    const llm = fakeSummaryLLM({ contextLength: 512, maxOutputTokens: 512 });
    const { memory, compression } = await setup({}, llm.model);
    await seed(memory, 's', 2);
    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow(
      '摘要模型的上下文窗口（512）装不下提示词、已有摘要与摘要的输出上限（128）',
    );
    expect(llm.requests).toHaveLength(0);
    expect(await active(memory, 's')).toHaveLength(2);
  });
});

describe('plugin-memory-summary: 摘要输入里的通知', () => {
  it('定时任务派来的指令等通知与对话一起进摘要输入、按每条 200 字截断；压缩分隔标记不进', async () => {
    const llm = fakeSummaryLLM();
    const { memory, compression } = await setup({}, llm.model);
    await memory.saveMessage('s', { role: 'system', kind: 'event-marker', content: '对话已压缩' });
    await memory.saveMessage('s', {
      role: 'notice',
      kind: 'cross-session-delegation',
      content: `每天九点整理日报${'甲'.repeat(300)}`,
    });
    await memory.saveMessage('s', { role: 'assistant', content: '日报已整理' });

    await compression.compress('s', { reason: 'manual' });

    expect(llm.text()).toContain(`通知: 每天九点整理日报${'甲'.repeat(192)}…`);
    expect(llm.text()).not.toContain('甲'.repeat(193));
    expect(llm.text()).toContain('助手: 日报已整理');
    expect(llm.text()).not.toContain('对话已压缩');
  });
});
