import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { LLMCapabilities, llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { anchorProbe, registerHubs } from '../fixtures/hubs.js';
import { fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { holdStep } from '../helpers/hold-step.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 摘要落库的 namespace（与插件内 SummaryStore 约定一致，经 memory 服务公开面种入） */
const SUMMARY_NAMESPACE = 'summary';
/** 固定时间戳：摘要记录的 updatedAt 不参与 build，钉死避免时间敏感 */
const FIXED_TS = '2026-01-01T00:00:00.000Z';

/** 只声明 chat 能力的假 LLM model entry：贡献不调模型 */
function fakeLLMModel(): LLMModel {
  return {
    id: 'fake-model',
    providerId: 'fake-provider',
    contextLength: 128_000,
    capabilities: [LLMCapabilities.Chat],
    async chat() {
      throw new Error('测试不应调用 LLM');
    },
  };
}

const started: App[] = [];
afterEach(async () => {
  for (const app of started.splice(0)) await app.stop();
});

/**
 * 摘要插件把 memory 与 llm 都声明为 required：两者缺一它就停在 pending，
 * 贡献根本不会登记。所以这里总是先备齐服务，再装插件并核激活。
 */
async function setup() {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  started.push(app);
  const host = app.bind({ provide, services });
  /** 组装器只要「枚举贡献」与「记日志」两样能力，从根激活绑定即可 */
  const assembly = app.bind({ contributions, logger });
  await app.plugins.register(memoryInMemory);
  const store = host.services.use.get(memory);
  if (!store) throw new Error('memory 服务未就绪');
  host.provide.use(llm, fakeLLMModel());
  await app.plugins.register(memorySummary);
  if (app.plugins.getPlugin(memorySummary.name)?.state !== 'active') {
    throw new Error('plugin-memory-summary 未激活');
  }
  return { app, assembly, memory: store };
}

async function seedSummary(store: MemoryService, sessionId: string, summary: string): Promise<void> {
  await store.saveMetadata(SUMMARY_NAMESPACE, sessionId, {
    summary,
    updatedAt: FIXED_TS,
  });
}

function baseMessages(): Message[] {
  return [
    { role: 'system', content: 'persona' },
    { role: 'system', content: '其它 system' },
    { role: 'user', content: '旧问' },
    { role: 'assistant', content: '旧答' },
    { role: 'user', content: '现在' },
  ];
}

function findSummaryBlock(messages: Message[]): Message | undefined {
  return messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-summary'));
}

function summaryBlocks(messages: Message[]): Message[] {
  return messages.filter(m => String(m.metadata?.injector ?? '').endsWith('/memory-summary'));
}

describe('plugin-memory-summary: agent:prompt 贡献', () => {
  it('无 sessionId → 不注入', async () => {
    const { assembly, memory } = await setup();
    // 库里存着别的会话的摘要，但本轮没有 sessionId
    await seedSummary(memory, 's-a', '不该出现的摘要');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages }, []);

    expect(findSummaryBlock(messages)).toBeUndefined();
    expect(messages).toHaveLength(5);
  });

  it('无摘要记录 → 不注入', async () => {
    const { assembly } = await setup();
    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    expect(findSummaryBlock(messages)).toBeUndefined();
    expect(messages).toHaveLength(5);
  });

  it('记着只读了开头的消息：写明各是哪一条、多长、读到哪里；这一轮有按字数取消息的工具时写上怎么取，没有时不提它', async () => {
    const { assembly, memory } = await setup();
    const at = new Date(2001, 0, 2, 3, 4).getTime();
    await memory.saveMetadata(SUMMARY_NAMESPACE, 's-a', {
      summary: 'SUM-BODY',
      updatedAt: FIXED_TS,
      clipped: [
        { at, chars: 25_000, read: 6200 },
        { at: at + 60_000, chars: 9000, read: 0 },
      ],
    });
    const blockWith = async (tools: string[]) => {
      const messages = baseMessages();
      await assemblePromptContributions(assembly, { messages, sessionId: 's-a', tools }, []);
      return String(findSummaryBlock(messages)?.content);
    };

    const able = await blockWith(['session_read_message']);
    expect(able).toContain('SUM-BODY');
    expect(able).toContain(`- 2001/1/2 03:04：共 25000 个字，进了摘要的是前 6200 个字；{"at":${at},"from":6200}`);
    expect(able).toContain(`- 2001/1/2 03:05：共 9000 个字，进了摘要的只有开头；{"at":${at + 60_000},"from":0}`);
    expect(able).toContain('session_read_message');

    const unable = await blockWith(['load_skill']);
    expect(unable).toContain('- 2001/1/2 03:04：共 25000 个字，进了摘要的是前 6200 个字\n');
    expect(unable).not.toContain('session_read_message');
  });

  it('摘要后面写明原文还在、这一轮有的工具怎么找回；没有的不提，一个都没有时没有这句', async () => {
    const { assembly, memory } = await setup();
    await seedSummary(memory, 's-a', 'SUM-BODY');
    const blockWith = async (tools: string[]) => {
      const messages = baseMessages();
      await assemblePromptContributions(assembly, { messages, sessionId: 's-a', tools }, []);
      return String(findSummaryBlock(messages)?.content);
    };
    const [SEARCH, HISTORY] = ['session_search_messages', 'session_get_history'];

    const both = await blockWith([SEARCH, HISTORY, 'load_skill']);
    expect(both).toContain('SUM-BODY\n\n压缩掉的原文都还在会话记录里');
    expect(both).toContain(`按字、按人找用 ${SEARCH}`);
    expect(both).toContain(`按时间取用 ${HISTORY}`);
    const one = await blockWith([HISTORY]);
    expect(one).toContain(`按时间取用 ${HISTORY}。`);
    expect(one).not.toContain(SEARCH);
    const none = await blockWith(['load_skill']);
    expect(none.endsWith('SUM-BODY')).toBe(true);
  });

  it('摘要为空串 → 不注入', async () => {
    const { assembly, memory } = await setup();
    await seedSummary(memory, 's-a', '');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    expect(findSummaryBlock(messages)).toBeUndefined();
    expect(messages).toHaveLength(5);
  });

  it('有摘要 → 注入含摘要文本的 system 块，落点在 context 槽', async () => {
    const { app, assembly, memory } = await setup();
    await seedSummary(memory, 's-a', 'SUM-BODY 用户偏好夜间工作');

    // 同槽区对照：identity 落首条 system 后，knowledge 落头部 system 区末尾并先于 context。
    // knowledge 探针的插件名必须**码元序排在被测插件全局键之后**：被测键是
    // `@aalis/plugin-memory-summary/memory-summary`，首字符 '@'(0x40) 排在字母之前，
    // 故 `zz-` 前缀稳压其后。否则被测块错标成 knowledge 时两者仍按同样次序落位，
    // 断言恒真、变异测不出。
    await app.plugins.register(anchorProbe('probe-identity', 'idn', 'identity', 'IDN'));
    await app.plugins.register(anchorProbe('zz-probe-knowledge', 'kn', 'knowledge', 'KN'));

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    const contents = messages.map(m => String(m.content));
    const idx = messages.findIndex(m => String(m.metadata?.injector ?? '').endsWith('/memory-summary'));

    // persona → IDN → 其它 system → KN → 摘要 → 历史（turn-hint 会落在最后一条 user 前，此处无）
    expect(contents[1]).toBe('IDN');
    expect(contents[3]).toBe('KN');
    expect(idx).toBe(4);
    expect(messages[idx].role).toBe('system');
    expect(messages[idx + 1]).toMatchObject({ role: 'user', content: '旧问' });
    // 头一句说明保留的原文排在之后的历史开头：模型不会以为它们是摘要之后才发生的
    expect(contents[idx]).toBe(
      '以下是之前对话的摘要，包含了较早的对话上下文。压缩时原样保留的原文（如果有）按原来的时间顺序排在之后的历史开头，内容已在摘要里概括过：\nSUM-BODY 用户偏好夜间工作',
    );
  });

  it('会话隔离：只注入当前 sessionId 的摘要', async () => {
    const { assembly, memory } = await setup();
    await seedSummary(memory, 's-a', 'A 会话摘要');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-b' }, []);
    expect(findSummaryBlock(messages)).toBeUndefined();

    const messagesA = baseMessages();
    await assemblePromptContributions(assembly, { messages: messagesA, sessionId: 's-a' }, []);
    expect(String(findSummaryBlock(messagesA)?.content)).toContain('A 会话摘要');
  });

  it('长摘要全文注入，不按预算截断：生成时的输出上限已经限住它', async () => {
    const { assembly, memory } = await setup();
    const longSummary = `HEAD-MARKER${'x'.repeat(2000)}TAIL-MARKER`;
    await seedSummary(memory, 's-a', longSummary);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    expect(String(findSummaryBlock(messages)?.content).endsWith(longSummary)).toBe(true);
  });

  // 与下一条幂等用例互补：这里验"键未物化 → 下一轮补跑"，下面验"键已物化 → 不重跑"。
  it('首轮无摘要不物化，摘要迟到后同一 messages 再组装即补上', async () => {
    const { assembly, memory } = await setup();

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);
    expect(findSummaryBlock(messages)).toBeUndefined();

    // 模拟摘要在 agent:turn:after 异步落库：首轮之后、次轮之前才就绪
    await seedSummary(memory, 's-a', 'SUM-LATE 迟到的摘要');
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    expect(summaryBlocks(messages)).toHaveLength(1);
    expect(String(findSummaryBlock(messages)?.content)).toContain('SUM-LATE 迟到的摘要');
  });

  it('连跑两次组装：幂等，不重复物化', async () => {
    const { assembly, memory } = await setup();
    await seedSummary(memory, 's-a', 'SUM-BODY');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);
    const lenAfterFirst = messages.length;
    await assemblePromptContributions(assembly, { messages, sessionId: 's-a' }, []);

    expect(summaryBlocks(messages)).toHaveLength(1);
    expect(messages).toHaveLength(lenAfterFirst);
  });
});

it.each([
  '清理中',
  '已清本会话',
  '已全局清理',
  '只清其他会话',
])('摘要读取返回时%s，只注入未涉及的会话摘要', async stage => {
  const { app, host, memory } = await setupSummary();
  started.push(app);
  await seedSummary(memory, 's', '本会话的摘要');
  const read = memory.getMetadata.bind(memory);
  const reading = holdStep();
  vi.spyOn(memory, 'getMetadata').mockImplementationOnce(async (...args) => {
    const data = await read(...args);
    await reading.wait();
    return data;
  });
  const messages = baseMessages();
  const built = assemblePromptContributions(app.bind({ contributions, logger }), { sessionId: 's', messages }, []);
  await reading.entered;
  const other = stage === '只清其他会话';
  const finish = async () => {
    reading.release();
    await built;
    expect(findSummaryBlock(messages) !== undefined).toBe(other);
  };
  await host.hooks.use.run(
    'memory:clear',
    {
      scope: stage === '已全局清理' ? 'all' : 'session',
      sessionId: other ? 'other' : 's',
      types: ['summary'],
      results: [],
    },
    async () => {
      if (stage === '清理中') await finish();
    },
  );
  expect((await read('summary', 's')) !== undefined).toBe(other);
  if (stage !== '清理中') await finish();
});

it.each(['回滚', '清理'])('生成期间提示照读上一份摘要，%s时不注入核对失败的摘要', async action => {
  const generating = holdStep();
  const checking = holdStep();
  const model = fakeSummaryLLM({
    reply: async () => {
      await generating.wait();
      return '回滚的旧内容';
    },
  });
  const { app, host, memory, compression } = await setupSummary({}, model.model);
  started.push(app);
  await seedSummary(memory, 's', '已核实的摘要');
  const prompt = async () => {
    const messages: Message[] = [{ role: 'user', content: '下一轮' }];
    await assemblePromptContributions(app.bind({ contributions, logger }), { sessionId: 's', messages }, []);
    return messages.map(m => m.content).join('\n');
  };
  await memory.saveMessage('s', { role: 'user', timestamp: 10, content: '回滚的旧内容' });
  const work = expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow(
    action === '清理' ? '清空' : '历史被改动',
  );
  await generating.entered;
  expect(await prompt()).toContain('已核实的摘要');
  await memory.deleteMessagesByTimestamps('s', [10]);
  const read = memory.getHistory.bind(memory);
  vi.spyOn(memory, 'getHistory').mockImplementationOnce(async (...args) => {
    await checking.wait();
    return read(...args);
  });
  generating.release();
  await checking.entered;
  const next = prompt();
  await new Promise(resolve => setImmediate(resolve));
  const clearing =
    action === '清理'
      ? host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', types: ['summary'], results: [] })
      : undefined;
  checking.release();
  const [text] = await Promise.all([next, work, clearing]);
  if (action === '清理') return expect(text).toBe('下一轮');
  expect(text).toContain('已核实的摘要');
  expect(text).not.toContain('回滚的旧内容');
});

it('压缩分隔标记的监听方能在事件返回前组装包含已核实摘要的提示', async () => {
  const { app, host, memory, compression } = await setupSummary();
  started.push(app);
  await memory.saveMessage('s', { role: 'user', content: '正文' });
  const gate = holdStep();
  host.events.use.on('message-archive:written', gate.wait);
  const work = compression.compress('s', { reason: 'manual' });
  await gate.entered;
  const messages = baseMessages();
  const prompt = assemblePromptContributions(app.bind({ contributions, logger }), { sessionId: 's', messages }, []);
  await new Promise(resolve => setImmediate(resolve));
  const text = findSummaryBlock(messages)?.content;
  gate.release();
  await Promise.all([prompt, work]);
  expect(text).toContain('SUMMARY-TEXT');
});
