import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatStreamChunk, LLMCapabilities, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, Message, StreamChunkMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 记下每一步思考想了多久、用了多少 token：时间线里的思考段带它第一段与最后一段增量到的时刻；服务商不给思考文字、只报开始与
// 结束的，记成一段空文字的思考，时刻取开始与结束。服务商报了这次调用里思考用的 token、这次调用只有一段思考的，记在这一段上，并在
// 这次调用的增量都推完之后单独推一次；不止一段时分不出各段用了多少，不记也不推。没推过思考的调用、没报或报的不是非负有限数的，
// 不记也不推；不推流式片段的调用不推它。模型替身按脚本流式作答，每一段到之前把时钟拨到脚本写的时刻。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_reasoning_probe';
const SESSION = 'test:reasoning-steps';

/** 一次调用的脚本：每段增量到的时刻与内容 */
type Script = Array<{ at: number; chunk: ChatStreamChunk }>;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.restoreAllMocks();
});

/** 按脚本逐次作答的模型：第 n 次调用用第 n 段脚本，用完重复最后一段 */
function scriptedModel(calls: Script[], clock: { now: number }): LLMModel {
  let n = 0;
  return {
    id: 'scripted',
    providerId: '@aalis/test-fixture-scripted-llm',
    contextLength: 32_768,
    maxOutputTokens: 1024,
    capabilities: [LLMCapabilities.Chat, LLMCapabilities.ToolCalling, LLMCapabilities.Streaming],
    chat: async () => ({ content: '' }),
    async *chatStream() {
      for (const { at, chunk } of calls[Math.min(n++, calls.length - 1)]) {
        clock.now = at;
        yield chunk;
      }
    },
  };
}

async function start(calls: Script[]) {
  const clock = { now: 1 };
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  const model = scriptedModel(calls, clock);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(
    definePlugin({
      name: model.providerId,
      uses: { provide },
      apply: ({ provide }) => void provide.use(llm, model, { entryId: `${model.providerId}/${model.id}` }),
    }),
  );
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await pluginsSettled(app);
  expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('active');
  const host = app.bind({ agent: agentService, events, tools });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => 'ok',
    policy: { level: 0, confirm: false },
  });
  const streams: StreamChunkMessage[] = [];
  const archived: Message[] = [];
  host.events.use.on('outbound:stream', chunk => void streams.push(chunk));
  host.events.use.on('assistant:message:archived', ({ message }) => void archived.push(message));
  /** 说一句；extra 换掉这条输入的字段 */
  const say = (extra: Partial<IncomingMessage> = {}) =>
    host.agent.use.handleMessage({
      content: '帮我查一下',
      sessionId: SESSION,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
      ...extra,
    });
  return { streams, archived, say };
}

const usage = (reasoningTokens?: number) => ({
  promptTokens: 100,
  completionTokens: 60,
  totalTokens: 160,
  ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
});

/** 流式片段里与这一步有关的：思考、正文、工具调用的进度与思考用的 token，按推出的先后 */
const steps = (streams: readonly StreamChunkMessage[]) =>
  streams.flatMap(({ reasoningDelta, hiddenReasoning, contentDelta, toolCallProgress, reasoningTokens }) => [
    ...(reasoningDelta ? [`思考 ${reasoningDelta}`] : []),
    ...(hiddenReasoning ? [`思考${hiddenReasoning === 'start' ? '开始' : '结束'}`] : []),
    ...(contentDelta ? [`正文 ${contentDelta}`] : []),
    ...(toolCallProgress ? [`工具 ${toolCallProgress.name}`] : []),
    ...(reasoningTokens === undefined ? [] : [`token ${reasoningTokens}`]),
  ]);

describe('思考这一步的用时与 token', () => {
  it('每段思考记下第一段与最后一段增量到的时刻；各次调用报的思考 token 记在这次调用唯一的那段思考上，增量推完之后推一次', async () => {
    const { streams, archived, say } = await start([
      [
        { at: 1000, chunk: { reasoningDelta: '查' } },
        { at: 1400, chunk: { reasoningDelta: '一下' } },
        { at: 1500, chunk: { toolCallProgress: { index: 0, name: PROBE, charsAccumulated: 0 } } },
        {
          at: 1600,
          chunk: {
            done: true,
            toolCalls: [{ id: 'm1', type: 'function', function: { name: PROBE, arguments: '{}' } }],
            usage: usage(10),
          },
        },
      ],
      [
        { at: 3000, chunk: { reasoningDelta: '好了' } },
        { at: 3500, chunk: { reasoningDelta: '吧' } },
        { at: 3600, chunk: { contentDelta: '查好了' } },
        { at: 3700, chunk: { done: true, usage: usage(20) } },
      ],
    ]);
    await say();

    expect(steps(streams)).toEqual([
      '思考 查',
      '思考 一下',
      `工具 ${PROBE}`,
      'token 10',
      '思考 好了',
      '思考 吧',
      '正文 查好了',
      'token 20',
    ]);
    const reply = archived.find(m => m.role === 'assistant' && m.segments);
    expect(reply?.segments?.map(segment => (segment.type === 'tool_call' ? { type: segment.type } : segment))).toEqual([
      { type: 'reasoning_text', content: '查一下', startTime: 1000, endTime: 1400, tokens: 10 },
      { type: 'tool_call' },
      { type: 'reasoning_text', content: '好了吧', startTime: 3000, endTime: 3500, tokens: 20 },
      { type: 'text', content: '查好了' },
    ]);
  });

  it('看不到文字的思考（服务商只报开始与结束）：记成一段空文字的思考，时刻取开始与结束；开始与结束各推一次，这次调用报的 token 记在它上面', async () => {
    const { streams, archived, say } = await start([
      [
        { at: 1000, chunk: { hiddenReasoning: 'start' } },
        { at: 1800, chunk: { hiddenReasoning: 'end' } },
        { at: 1900, chunk: { contentDelta: '查好了' } },
        { at: 2000, chunk: { done: true, usage: usage(42) } },
      ],
    ]);
    await say();

    expect(steps(streams)).toEqual(['思考开始', '思考结束', '正文 查好了', 'token 42']);
    const reply = archived.find(m => m.role === 'assistant' && m.segments);
    expect(reply?.segments).toEqual([
      { type: 'reasoning_text', content: '', startTime: 1000, endTime: 1800, tokens: 42 },
      { type: 'text', content: '查好了' },
    ]);
  });

  it('看不到文字的思考没结束就又报开始（模型断开后重发）：接着同一段算，时刻取第一次开始与结束', async () => {
    const { archived, say } = await start([
      [
        { at: 1000, chunk: { hiddenReasoning: 'start' } },
        { at: 3000, chunk: { hiddenReasoning: 'start' } },
        { at: 3800, chunk: { hiddenReasoning: 'end' } },
        { at: 3900, chunk: { contentDelta: '查好了' } },
        { at: 4000, chunk: { done: true, usage: usage(42) } },
      ],
    ]);
    await say();

    const reply = archived.find(m => m.role === 'assistant' && m.segments);
    expect(reply?.segments).toEqual([
      { type: 'reasoning_text', content: '', startTime: 1000, endTime: 3800, tokens: 42 },
      { type: 'text', content: '查好了' },
    ]);
  });

  it('一次调用里不止一段思考：分不出各段用了多少 token，不记也不推；各段照样记时刻', async () => {
    const { streams, archived, say } = await start([
      [
        { at: 1000, chunk: { reasoningDelta: '先想' } },
        { at: 1100, chunk: { contentDelta: '稍等' } },
        { at: 1200, chunk: { hiddenReasoning: 'start' } },
        { at: 1500, chunk: { hiddenReasoning: 'end' } },
        { at: 1600, chunk: { contentDelta: '好了' } },
        { at: 1700, chunk: { done: true, usage: usage(30) } },
      ],
    ]);
    await say();

    expect(steps(streams)).toEqual(['思考 先想', '正文 稍等', '思考开始', '思考结束', '正文 好了']);
    const reply = archived.find(m => m.role === 'assistant' && m.segments);
    expect(reply?.segments).toEqual([
      { type: 'reasoning_text', content: '先想', startTime: 1000, endTime: 1000 },
      { type: 'text', content: '稍等' },
      { type: 'reasoning_text', content: '', startTime: 1200, endTime: 1500 },
      { type: 'text', content: '好了' },
    ]);
  });

  it('没报思考 token、报的不是非负有限数（负数、NaN、无穷）、这次调用没推过思考的：不记也不推；思考段照样记时刻', async () => {
    const turn = (reasoning: string | undefined, reasoningTokens: number | undefined): Script => [
      ...(reasoning === undefined ? [] : [{ at: 2000, chunk: { reasoningDelta: reasoning } }]),
      { at: 2100, chunk: { contentDelta: '好' } },
      { at: 2200, chunk: { done: true, usage: usage(reasoningTokens) } },
    ];
    const { streams, archived, say } = await start([
      turn('没报', undefined),
      turn('负数', -1),
      turn('不是数', Number.NaN),
      turn('无穷', Number.POSITIVE_INFINITY),
      turn(undefined, 5),
    ]);
    for (let i = 0; i < 5; i++) await say();

    expect(steps(streams).filter(step => step.startsWith('token'))).toEqual([]);
    expect(archived.filter(m => m.role === 'assistant').map(m => m.segments)).toEqual([
      [
        { type: 'reasoning_text', content: '没报', startTime: 2000, endTime: 2000 },
        { type: 'text', content: '好' },
      ],
      [
        { type: 'reasoning_text', content: '负数', startTime: 2000, endTime: 2000 },
        { type: 'text', content: '好' },
      ],
      [
        { type: 'reasoning_text', content: '不是数', startTime: 2000, endTime: 2000 },
        { type: 'text', content: '好' },
      ],
      [
        { type: 'reasoning_text', content: '无穷', startTime: 2000, endTime: 2000 },
        { type: 'text', content: '好' },
      ],
      [{ type: 'text', content: '好' }],
    ]);
  });

  it('不推流式片段的调用（只转述宿主通知的一轮）也不推思考用的 token', async () => {
    const { streams, archived, say } = await start([
      [
        { at: 2000, chunk: { reasoningDelta: '想想' } },
        { at: 2100, chunk: { contentDelta: '结果' } },
        { at: 2200, chunk: { done: true, usage: usage(20) } },
      ],
    ]);
    await say({
      content: '结果',
      source: 'zz:probe',
      userId: undefined,
      people: [],
      hostNotice: { kind: 'zz-probe', reportOnly: true },
    });

    expect(archived.find(m => m.role === 'assistant')?.content, '模型答了这一轮').toBe('结果');
    expect(steps(streams)).toEqual([]);
  });
});
