import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatResponse,
  type ChatStreamChunk,
  DeniedError,
  estimateMsgTokens,
  estimateTextTokens,
  LLMCapabilities,
  type LLMModel,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { estimateToolTokens } from '../../packages/plugin-agent/src/helpers.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { shortening, sizedSummary } from '../fixtures/memory-summary.js';
import { callTool, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 服务商实报的用量与估算不一样时，裁剪、压缩线与追问的余量都按实报的折算。真的代理、内存记忆与摘要插件；模型替身照真的端点来：
// 按字数算出输入 token 报回去，输入加输出上限超过窗口就拒绝。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-ratio';
const PROBE = 'zz_probe';
const SUMMARY = 'ZZ-SUMMARY';
const CJK = /[\u2E80-\u9FFF\uFF00-\uFFEF]/g;

/** 每个中文字、每个别的字符各多少 token */
interface Price {
  cjk: number;
  other: number;
}
/** 中文每字 0.6、英文每字符 0.3：估算是 1.5 与 1/3.5，中文多估一倍半 */
const CHINESE: Price = { cjk: 0.6, other: 0.3 };
/** 编号与数字密的 JSON：约 2 个字符 1 token，比估算多约两成 */
const DENSE: Price = { cjk: 0.6, other: 0.5 };
/** 与估算一致 */
const AS_ESTIMATED: Price = { cjk: 1.5, other: 1 / 3.5 };

/** 一次并行叫 n 个探针 */
const probes = (n: number): ChatResponse => ({
  content: null,
  toolCalls: Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    type: 'function' as const,
    function: { name: PROBE, arguments: '{}' },
  })),
});

/** 回复上存的：每个估算的 token 实占 density 个 */
const measured = (density: number) => ({ promptRatio: density });
const chinese = (chars: number) => '她说的话很长'.repeat(Math.ceil(chars / 6)).slice(0, chars);
const ROW = '{"id":"a3f9c2e1","ts":"2026-12-24T10:15:32.118Z","ok":true,"ms":184}\n';

/** 大小写与数字混排的一长串，seed 不同内容不同 */
const base64 = (chars: number, seed: number) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let x = seed;
  return Array.from({ length: chars }, () => {
    x = (x * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff;
    return alphabet[(x >> 16) & 63];
  }).join('');
};
const PICTURE: IncomingMessage['attachments'] = [
  { kind: 'image', data: `data:image/png;base64,${'A'.repeat(400)}`, mimeType: 'image/png' },
];

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

interface Setup {
  window: number;
  /** 服务端实际的窗口，缺省与配置的 window 一样 */
  real?: number;
  output: number;
  price?: Price | ((text: string) => number);
  /** 服务端给每次请求另加的固定开销 */
  overhead?: number;
  summary?: Record<string, unknown>;
  trimThresholdRatio?: number;
  systemPrompt?: string;
  toolDescription?: string;
  /** 第 n 次叫探针（从 1 数）的结果 */
  toolResult?: (n: number) => string | { content: string; images: string[] };
  /** 第 n 次对话调用（从 1 数，被拒的不算）的回复，缺省是一句「好」 */
  decide?: (n: number, request: ChatModelRequest) => ChatResponse;
  /** 能看图，一张图多少 token */
  image?: number;
  /** 报回去的输入 token，缺省照实报；undefined 是不报 */
  report?: (actual: number, request: ChatModelRequest, n: number) => number | undefined;
  /** 不收这次对话请求的原因；缺省照窗口判。摘要的请求一律照窗口判 */
  refuse?: (actual: number, request: ChatModelRequest) => Error | undefined;
  /** 流式交出正文之后以它断开 */
  breakOff?: Error;
  /** 每次应答（连同被拒的）之前先流出这一段 */
  prelude?: ChatStreamChunk;
}

async function boot(setup: Setup) {
  const {
    window,
    real = window,
    output,
    price = AS_ESTIMATED,
    toolDescription = '探针',
    toolResult,
    decide,
    report,
  } = setup;
  const requests: ChatModelRequest[] = [];
  const summaries: Array<{ followUp: boolean; budget: number }> = [];
  let refused = 0;
  /** 接着的几次请求不收，原因与长短无关 */
  let odd = 0;
  const priceOf =
    typeof price === 'function'
      ? price
      : (text: string) => {
          const wide = text.match(CJK)?.length ?? 0;
          return wide * price.cjk + (text.length - wide) * price.other;
        };
  const tooLong = (actual: number, request: ChatModelRequest) =>
    actual + (request.maxTokens ?? 0) > real ? new Error(`最长 ${real}，收到 ${actual}`) : undefined;
  const { refuse = tooLong } = setup;
  const answer = (request: ChatModelRequest): ChatResponse => {
    const bodies = request.messages.map(
      m => `${m.content ?? ''}${m.reasoningContent ?? ''}${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`,
    );
    if (request.tools?.length) bodies.push(JSON.stringify(request.tools));
    const images = request.messages.reduce((sum, m) => sum + (m.images?.length ?? 0), 0);
    const extra = (setup.overhead ?? 0) + images * (setup.image ?? 0);
    const actual = Math.ceil(bodies.reduce((sum, body) => sum + 4 + priceOf(body), extra));
    const followUp = String(request.messages.at(-1)?.content).startsWith('暂停对话：');
    if (followUp || String(request.messages[0]?.content).startsWith('你是对话摘要助手')) {
      const refusal = tooLong(actual, request);
      if (refusal) throw refusal;
      const asked = request.messages.map(m => m.content).join('\n');
      summaries.push({ followUp, budget: Number(/合计约 (\d+) tokens/.exec(asked)?.[1]) });
      const content = shortening(request) ? sizedSummary(200, '短的') : `【目标】\n${SUMMARY}\n【保留原文】无`;
      return { content, finishReason: 'stop' };
    }
    const refusal = odd > 0 ? new Error('一时的怪错') : refuse(actual, request);
    if (refusal) {
      odd = Math.max(0, odd - 1);
      refused++;
      throw refusal;
    }
    requests.push(structuredClone({ ...request, signal: undefined }));
    const response = decide?.(requests.length, request) ?? { content: '好' };
    const promptTokens = report ? report(actual, request, requests.length) : actual;
    return promptTokens === undefined
      ? response
      : { ...response, usage: { promptTokens, completionTokens: 1, totalTokens: promptTokens + 1 } };
  };
  const model: LLMModel = {
    id: 'step-model',
    providerId: '@aalis/test-fixture-step-llm',
    contextLength: window,
    maxOutputTokens: output,
    capabilities: [
      LLMCapabilities.Chat,
      LLMCapabilities.ToolCalling,
      LLMCapabilities.Streaming,
      ...(setup.image ? [LLMCapabilities.Vision] : []),
    ],
    chat: async request => answer(request),
    async *chatStream(request): AsyncIterable<ChatStreamChunk> {
      if (setup.prelude) yield setup.prelude;
      const { content, reasoningContent, ...rest } = answer(request);
      if (reasoningContent) yield { reasoningDelta: reasoningContent };
      if (content) yield { contentDelta: content };
      if (setup.breakOff) throw setup.breakOff;
      yield { done: true, ...rest } as ChatStreamChunk;
    },
  };
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, {
    systemPrompt: setup.systemPrompt ?? 'test',
    ...(setup.trimThresholdRatio && { trimThresholdRatio: setup.trimThresholdRatio }),
  });
  await app.plugins.register(memorySummary, setup.summary ?? {});
  expect(app.plugins.getPlugin(memorySummary.name)?.state).toBe('active');
  const host = app.bind({ agent: agentService, tools, memory, events, hooks, sessionManager, archive: messageArchive });
  let toolCalls = 0;
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: toolDescription, parameters: { type: 'object', properties: {} } },
    },
    handler: async () => toolResult?.(++toolCalls) ?? 'ok',
    policy: { level: 0, confirm: false },
  });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', event => void usages.push(event));
  /** 交出去的各条消息的正文，报错也在里面 */
  const said: string[] = [];
  host.events.use.on('outbound:message', message => void said.push(message.content));
  const steps: string[] = [];
  host.events.use.on('session:step', info => void (info.kind === 'compress' && steps.push(info.status)));
  const outcomes: string[] = [];
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    outcomes.push(data.outcome);
    await next();
  });
  return {
    app,
    host,
    requests,
    summaries,
    usages,
    said,
    steps,
    outcomes,
    refused: () => refused,
    refuseNext: (n: number) => {
      odd = n;
    },
    /** 说一句，等这一轮与它带起的后台压缩落定 */
    async say(content: string, attachments?: IncomingMessage['attachments']) {
      await host.agent.use.handleMessage({
        content,
        attachments,
        sessionId: SESSION,
        platform: 'webui',
        userId: 'console',
      });
      for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r));
      while (steps.at(-1) === 'start') await new Promise(r => setImmediate(r));
    },
    /** 跑一遍清理，消息历史清成了没有照 cleared */
    async clear(target: Pick<HookContextMap['memory:clear'], 'scope' | 'sessionId' | 'types'>, cleared = true) {
      const data: HookContextMap['memory:clear'] = { ...target, results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {
        if (target.types) return;
        if (cleared) await host.memory.use.clearSession(target.sessionId ?? SESSION);
        data.results.push({ source: 'memory', type: 'context', success: cleared, message: '' });
      });
    },
    /** 照回滚那样删掉这些条 */
    async rollBack(messages: Message[]) {
      const timestamps = messages.map(m => m.timestamp!);
      await host.memory.use.deleteMessagesByTimestamps(SESSION, timestamps);
      await host.events.use.emit('memory:messages-deleted', { sessionId: SESSION, timestamps });
      await host.events.use.emit('history:changed', { sessionId: SESSION });
    },
    /** 追问一句，交回它拿到的余量与倍数 */
    async ask() {
      let given!: { room: number; density: number };
      await host.agent.use.followUp(SESSION, {
        purpose: '摘要',
        compose: context => {
          given = context;
          return { prompt: '暂停对话：压缩', maxTokens: 100 };
        },
      });
      return given;
    },
    /** 预存估算约 tokens 的历史，回复带上 metadata；交回最后一条的时间戳 */
    async seed(tokens: number, text: (i: number) => string, metadata?: Record<string, unknown>) {
      const start = Date.now() - 86_400_000;
      let sum = 0;
      let i = 0;
      for (; sum < tokens; i++) {
        const role = i % 2 ? 'assistant' : 'user';
        const message: Message = { role, content: `<旧${i}>${text(i)}`, timestamp: start + i };
        sum += estimateMsgTokens(message);
        await host.memory.use.saveMessage(SESSION, i % 2 ? { ...message, metadata } : message);
      }
      return start + i - 1;
    },
  };
}

/** 整份请求的估算 */
const estimateOf = ({ messages, tools = [] }: ChatModelRequest) =>
  messages.reduce((sum, m) => sum + estimateMsgTokens(m), estimateToolTokens(tools));

const has = (request: ChatModelRequest, text: string) =>
  request.messages.some(m => String(m.content ?? '').includes(text));

describe('估算比实报多（中文）', () => {
  it('历史用到实报的压缩线才压：压之前早先的话一直在，用量到了线', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      decide: () => ({ content: chinese(260) }),
    });
    for (let k = 1; k <= 200 && s.steps.length === 0; k++) {
      await s.say(`<话${k}>${chinese(60)}`);
      expect(has(s.requests.at(-1)!, '<话1>'), `第 ${k} 轮`).toBe(true);
    }
    expect(s.steps).toEqual(['start', 'done']);
    // 裁剪预算 24064 的十六分之十五是 22560
    expect(s.usages.at(-1)).toMatchObject({ trimmed: false, tokenBudget: 24_064 });
    expect(s.usages.at(-1)!.used).toBeGreaterThan(22_000);
    expect(s.usages.at(-1)!.untrimmedHistory, '与用量同一口径').toBeLessThan(s.usages.at(-1)!.used);
  });

  it('裁剪触发比例调低了的，照调低之后的预算判实报的作不作数：压之前早先的话一直在', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: CHINESE,
      trimThresholdRatio: 0.25,
      decide: () => ({ content: chinese(260) }),
    });
    for (let k = 1; k <= 200 && s.steps.length === 0; k++) {
      await s.say(`<话${k}>${chinese(60)}`);
      expect(has(s.requests.at(-1)!, '<话1>'), `第 ${k} 轮`).toBe(true);
    }
    expect(s.steps).toEqual(['start', 'done']);
    expect(s.usages.at(-1)).toMatchObject({ trimmed: false, tokenBudget: 15_104 });
    expect(s.usages.at(-1)!.used).toBeGreaterThan(14_000);
  });

  it('一直没出声的（没有回复可以随着存），压缩过也一样：照上一次实报的算，放得下就一条不丢', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, decide: () => ({ content: '' }) });
    for (let k = 1; k <= 260; k++) await s.say(`<话${k}>${chinese(300)}`);
    expect(s.steps.filter(step => step === 'done').length, '压过').toBeGreaterThan(1);
    expect(s.usages.filter(usage => usage.trimmed)).toEqual([]);
  });

  const target = { scope: 'session' as const, sessionId: SESSION };
  it.each<[string, (s: Awaited<ReturnType<typeof boot>>) => Promise<void>]>([
    [
      '补记进一条漏掉的消息',
      s => {
        const message = { content: '漏掉的', sessionId: SESSION, platform: 'webui', userId: 'console' };
        return s.host.archive.use.backfillIncoming!(SESSION, [{ message, at: Date.now() - 5 }]);
      },
    ],
    ['只清了向量记忆', s => s.clear({ ...target, types: ['vector'] })],
    ['清空消息历史没清成', s => s.host.agent.use.clearing([SESSION], () => s.clear(target, false))],
    ['清空了别的会话', s => s.clear({ ...target, sessionId: 'zz-other' })],
  ])('一直没出声、比值只在内存里，%s：历史一条没少，照旧用它，早先的话都在，也不提前压', async (_name, act) => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, decide: () => ({ content: '' }) });
    // 裁剪预算 24064：估算约 26000，实占约 10500
    await s.seed(22_000, () => chinese(200));
    await s.say('在吗');
    await s.say(chinese(2400));
    await act(s);
    await s.say('接着说');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, true, true]);
    expect(s.steps).toEqual([]);
  });

  it('发来很长的一段：放得下就照给输出上限', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, decide: () => ({ content: chinese(300) }) });
    for (let k = 0; k < 20; k++) await s.say(chinese(60));
    // 估算 31500，实报 12600
    await s.say(chinese(21_000));
    expect(s.outcomes.at(-1)).toBe('replied');
    expect(s.requests.at(-1)!.maxTokens).toBe(8192);
  });

  it('用量的各项与回复都折算成实报的口径：各项合起来就是用量', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      systemPrompt: chinese(2000),
      toolDescription: chinese(1000),
      toolResult: () => chinese(1400),
      decide: n => (n === 1 ? callTool(PROBE) : { content: chinese(900), reasoningContent: chinese(600) }),
    });
    // 一千多条短的：各条取整的零头不能攒进合计
    await s.seed(12_000, () => '好');
    await s.say('查一下');
    for (const { used, parts, breakdown, untrimmedHistory } of s.usages) {
      expect(Math.abs(parts.reduce((sum, { tokens }) => sum + tokens, 0) - used)).toBeLessThanOrEqual(parts.length / 2);
      expect(breakdown.history).toBeGreaterThan(4000);
      expect(Math.abs(untrimmedHistory - breakdown.history - breakdown.toolResults)).toBeLessThanOrEqual(1);
    }
    // 正文与思考 1500 字，估算约 2250，照这一份的比值折算
    expect(s.usages[1].reply).toBeGreaterThan(1000);
    expect(s.usages[1].reply).toBeLessThan(1500);
  });

  it('比值随回复存着：重启之后第一次调用就照它算，历史一条不丢；快照同样', async () => {
    const before = await boot({ window: 32_768, output: 8192, price: CHINESE });
    await before.seed(20_000, () => chinese(200));
    await before.say(chinese(300));
    const stored = await before.host.memory.use.getHistory(SESSION, Infinity);

    const s = await boot({ window: 32_768, output: 8192, price: CHINESE });
    for (const message of stored) await s.host.memory.use.saveMessage(SESSION, message);
    // 估算约 31000，超过裁剪预算；实报约 12500
    await s.host.memory.use.saveMessage(SESSION, {
      role: 'user',
      content: chinese(7000),
      timestamp: stored.at(-1)!.timestamp! + 1,
    });
    await s.host.events.use.emit('token:request', { sessionId: SESSION, platform: 'webui' });
    await expect.poll(() => s.usages.length).toBe(1);
    expect(s.usages[0].trimmed).toBe(false);
    await s.say('接着说');
    expect(has(s.requests[0], '<旧0>')).toBe(true);
    // 快照折算出来的与实报的差不到一成
    expect(Math.abs(s.usages[0].used / s.usages[1].used - 1)).toBeLessThan(0.1);
    expect(Math.abs(s.usages[0].untrimmedHistory / s.usages[1].untrimmedHistory - 1)).toBeLessThan(0.1);
  });

  it('一轮里叫了很多次工具：上次调用时已在的按实报算，放得下就一条不动', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      toolResult: () => chinese(1400),
      decide: n => (n <= 10 ? callTool(PROBE) : { content: '好' }),
    });
    // 历史估算 14000、实报约 5600；十份结果估算 21000、实报约 8400
    await s.seed(14_000, () => chinese(200));
    await s.say('都查一遍');
    expect(s.usages.map(u => u.trimmed)).toEqual(Array(11).fill(false));
  });

  it('人设很长：它在量过的那份里，照那份的比例算', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, systemPrompt: chinese(10_000) });
    await s.seed(30_000, () => chinese(200), measured(0.4));
    await s.say('在吗');
    expect(has(s.requests[0], '<旧0>')).toBe(true);
  });

  it('这一轮叫的几个工具各读回一大份、只有它们就放不下：一份一份地截短，放得下就停', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      toolResult: () => ROW.repeat(300),
      decide: n => (n === 1 ? probes(8) : { content: '好' }),
    });
    await s.seed(200, () => '在', measured(0.4));
    await s.say('都读一下');
    // 每份截到单条的上限约 4900，八份约 39000，裁剪预算 24064：截短四份就放得下
    const results = s.requests[1].messages.filter(m => m.role === 'tool');
    const isShort = results.map(m => String(m.content).includes('[工具输出已截断]'));
    expect(isShort).toEqual([true, true, true, true, false, false, false, false]);
  });

  it('不按用量压缩、历史放不下时：丢掉疏密不同的一段，实报的比值跟着变，丢掉的也不会又回来', async () => {
    let turn = 0;
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      decide: () => ({ content: turn % 3 ? chinese(200) : 'let me look into it. '.repeat(12) }),
    });
    // 每二十条换一种：中文、JSON
    await s.seed(74_000, i => (Math.floor(i / 20) % 2 ? ROW.repeat(8) : chinese(220)));
    const starts: number[] = [];
    for (turn = 1; turn <= 160; turn++) {
      await s.say(turn % 4 ? chinese(120) : `${ROW}${chinese(40)}`);
      const first = s.requests.at(-1)!.messages.find(m => String(m.content).includes('<旧'));
      starts.push(Number(String(first?.content).match(/<旧(\d+)>/)?.[1]));
    }
    expect(s.usages.every(u => u.trimmed)).toBe(true);
    // 头一次还没有比值，照估算丢得多；量过之后只往后移
    starts.shift();
    expect(starts).toEqual(starts.toSorted((x, y) => x - y));
    expect(new Set(starts).size, '前移过').toBeGreaterThan(1);
    expect(new Set(starts).size, '一次丢一段').toBeLessThan(10);
  });

  it.each([
    ['忽高忽低', [1, 0.9, 0.96, 0.88, 0.99, 0.93]],
    ['先低后高', [0.9, 0.94, 0.88, 1, 0.91, 0.97]],
  ])('不按用量压缩、实报的比值轮轮在变（%s）：切点移的次数与比值不变时差不过一次，不往回移', async (_name, swings) => {
    const movesOf = async (report: Setup['report']) => {
      const s = await boot({ window: 8192, output: 2048, price: CHINESE, summary: { compressAt: 0 }, report });
      for (let k = 0; k < 90; k++) await s.say(`<话${k}>${chinese(200)}`);
      const starts = s.requests.map(({ messages }) =>
        Number(
          messages
            .map(m => m.content)
            .join()
            .match(/<话(\d+)>/)?.[1],
        ),
      );
      expect(starts).toEqual(starts.toSorted((x, y) => x - y));
      return new Set(starts).size;
    };
    const steady = await movesOf(undefined);
    const swinging = await movesOf((actual, _request, n) => Math.round(actual * swings[n % swings.length]));
    expect(steady).toBeGreaterThan(2);
    expect(Math.abs(swinging - steady)).toBeLessThanOrEqual(1);
  });

  it('不按用量压缩、比值一直不变：历史丢过一段之后，又说几句短的，切点不动', async () => {
    const s = await boot({ window: 8192, output: 2048, price: CHINESE, summary: { compressAt: 0 } });
    for (let k = 0; k < 90; k++) await s.say(`<话${k}>${chinese(200)}`);
    const starts = s.requests.map(
      ({ messages }) =>
        messages
          .map(m => m.content)
          .join('')
          .match(/<话\d+>/)?.[0],
    );
    const moves = starts.flatMap((start, k) => (k > 0 && start !== starts[k - 1] ? k : []));
    expect(moves.length).toBeGreaterThan(1);
    // 一个单位是裁剪预算的八分之一到四分之一，一轮不到它的四分之一
    for (const [i, k] of moves.entries()) if (i > 0) expect(k - moves[i - 1], `第 ${k} 轮`).toBeGreaterThan(2);
  });

  it('这一轮新来的内容按估算算足：中文的对话里读进几份 JSON，放不下时先丢历史，不会被端点拒绝', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: { cjk: 0.6, other: 0.28 },
      toolResult: () => ROW.repeat(900),
      decide: n => (n === 2 ? probes(3) : { content: '好' }),
    });
    await s.seed(165_000, () => chinese(400), measured(0.41));
    await s.say('在吗');
    await s.say('读一下那几份记录');
    expect(s.outcomes).toEqual(['replied', 'replied']);
    expect(s.refused()).toBe(0);
    expect(has(s.requests[1], '<旧0>'), '读之前都在').toBe(true);
    expect(has(s.requests[2], '<旧0>'), '读之后放不下').toBe(false);
  });

  it('短对话里模板的零头占了实报的大半：之后发来长的，照估算算，不会被当成放不下', async () => {
    const s = await boot({ window: 32_768, output: 8192, report: actual => actual + 2000 });
    await s.say('在吗');
    await s.say(`<长>${'word '.repeat(9000)}`);
    expect(s.usages.map(u => u.trimmed)).toEqual([false, false]);
    expect(s.usages[0].used).toBeGreaterThan(2000);
  });

  it.each([
    [32_768, 8192, 2000, 9000],
    [128_000, 16_384, 4000, 18_000],
  ])('窗口 %i、输出上限 %i，服务端给每次请求另加 %i：只说过一句短的，随后连上定义约 %i 的一批工具，这一句、重启之后、清空之后都发得出去', async (window, output, overhead, more) => {
    const description = 'word '.repeat((more * 3.5) / 5);
    const s = await boot({ window, output, overhead });
    await s.say('在吗');
    s.host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_more', description, parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
      policy: { level: 0, confirm: false },
    });
    await s.say('接着说');
    const again = await boot({ window, output, overhead, toolDescription: description });
    for (const message of await s.host.memory.use.getHistory(SESSION, Infinity))
      await again.host.memory.use.saveMessage(SESSION, message);
    await again.say('重启之后再说');
    await s.clear({ scope: 'session', sessionId: SESSION });
    await s.say('清空之后再说');
    expect(s.outcomes).toEqual(['replied', 'replied', 'replied']);
    expect(again.outcomes).toEqual(['replied']);
  });

  it('服务端的固定开销占了头一次的大半、隔一次才报用量：贴的一长段下一句还看得到，没报的那次用量也不虚高', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      overhead: 4000,
      report: (actual, _request, n) => (n % 2 ? actual : undefined),
      decide: () => ({ content: 'word '.repeat(400) }),
    });
    await s.say('在吗');
    await s.say(`<长>${'word '.repeat(5000)}`);
    await s.say('接着说');
    expect(has(s.requests[2], '<长>')).toBe(true);
    // 贴的一段估算 7100 多，连同头一轮共约 11900
    expect(s.usages[1].used).toBeLessThan(17_000);
  });

  it('服务端的固定开销比头一次的整份还大：不摊到回复上，短短两句到不了压缩线', async () => {
    const content = chinese(1700);
    const s = await boot({ window: 32_768, output: 8192, overhead: 4000, decide: () => ({ content }) });
    await s.say('在吗');
    expect(s.usages[0].reply).toBeLessThanOrEqual(Math.ceil(estimateMsgTokens({ role: 'assistant', content }) * 1.5));
    expect(s.steps).toEqual([]);
  });

  it('看过一张用量是估算十倍多的图：之后只说字的照先前的比值算，早先的话都在', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      image: 9000,
      summary: { compressAt: 0 },
    });
    // 裁剪预算 24064：历史实占约 14000；连图量出的比值是 0.64，照它算，接着说的一长段就放不下
    await s.seed(35_000, () => chinese(200), measured(0.4));
    await s.say('看看图', PICTURE);
    await s.say(chinese(2400));
    expect(s.usages[0].used).toBeGreaterThan(23_000);
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, true]);
    expect(s.usages.map(u => u.trimmed)).toEqual([false, false]);
  });

  it('照着一张图连读 25 份中文：图不改变文字的比值，放得下就一份都不截短', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: CHINESE,
      image: 1200,
      toolResult: n => `<份${n}>${chinese(4600)}`,
      decide: n => (n > 1 && n <= 26 ? callTool(PROBE) : { content: '好' }),
    });
    await s.seed(25_000, () => chinese(200), measured(0.42));
    await s.say('在吗');
    await s.say('照着图把这些都看一遍', PICTURE);
    expect(s.usages.at(-1)!.used, '不到窗口的七成').toBeLessThan(128_000 * 0.7);
    expect(s.usages.map(u => u.trimmed)).toEqual(Array(27).fill(false));
    expect(s.steps).toEqual([]);
  });

  it('每句话都带一张图：历史用到压缩线才压，压之前头一句一直在', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      image: 1200,
      systemPrompt: 'You are a helpful assistant. '.repeat(40),
      decide: () => ({ content: chinese(150) }),
    });
    for (let k = 1; k <= 120 && s.steps.length === 0; k++) {
      await s.say(`<话${k}>${chinese(170)}`, PICTURE);
      expect(has(s.requests.at(-1)!, '<话1>'), `第 ${k} 句`).toBe(true);
    }
    expect(s.steps).toEqual(['start', 'done']);
    // 裁剪预算 24064，压缩线至多是它的十六分之十五
    expect(s.usages.at(-1)!.used).toBeGreaterThan(20_000);
  });

  it.each([
    ['没报用量', undefined],
    ['只报了没命中缓存的一小截', 300],
  ])('有一次%s：照先前量出的比值算，早先的话都在', async (_name, first) => {
    const reports = [first, 14_000];
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, report: () => reports.shift() });
    await s.seed(35_000, () => chinese(200), measured(0.4));
    for (let k = 0; k < 2; k++) await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, true]);
  });

  it('没报用量的那次，回复也按先前的比值折算', async () => {
    const content = chinese(900);
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      report: () => undefined,
      decide: () => ({ content }),
    });
    await s.seed(12_000, () => chinese(200), measured(0.4));
    await s.say('在吗');
    expect(s.usages[0].reply).toBe(Math.round(estimateMsgTokens({ role: 'assistant', content }) * 0.4));
  });

  it('每轮想两三千 token、思考随历史交回，窗口又小：到线才压，压之前早先的话一直在', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      decide: n => ({ content: chinese(200), reasoningContent: chinese(2500 + (n % 5) * 700) }),
    });
    for (let round = 0; round < 3; round++) {
      const done = s.steps.length;
      const first = s.requests.length;
      while (s.steps.length === done) {
        await s.say(`<话${s.requests.length}>${chinese(60)}`);
        expect(has(s.requests.at(-1)!, `<话${first}>`), `第 ${s.requests.length} 句`).toBe(true);
      }
    }
    expect(s.usages.some(u => u.trimmed)).toBe(false);
  });

  it('回滚到很早、说了两句短的、再撤销这次回滚：短的那两次不当成新的比值，放回来的话都看得到', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE });
    await s.seed(35_000, () => chinese(200));
    await s.host.memory.use.saveMessage(SESSION, {
      role: 'assistant',
      content: '好',
      timestamp: Date.now() - 80_000_000,
      metadata: measured(0.4),
    });
    await s.say('在吗');
    const rolledBack = (await s.host.memory.use.getHistory(SESSION, Infinity)).slice(2);
    await s.host.memory.use.deleteMessagesByTimestamps(
      SESSION,
      rolledBack.map(m => m.timestamp!),
    );
    for (let k = 0; k < 2; k++) await s.say('在吗');
    for (const message of rolledBack) await s.host.memory.use.saveMessage(SESSION, message);
    await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧9>'))).toEqual([true, false, false, true]);
    expect(s.usages.map(u => u.trimmed)).toEqual([false, false, false, false]);
  });
});

describe('估算比实报少（代码、JSON）', () => {
  it('一次调用之后按实报算：这一轮再读进长的，先丢历史再发，不会被端点拒绝；之后各轮照常', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: DENSE,
      toolResult: () => ROW.repeat(700),
      decide: n => (n === 1 ? callTool(PROBE) : { content: '好' }),
    });
    await s.seed(84_000, () => ROW.repeat(10));
    await s.say('读一下那份记录');
    for (let k = 0; k < 4; k++) await s.say('接着说');
    expect(s.outcomes).toEqual(Array(5).fill('replied'));
    expect(s.refused()).toBe(0);
    expect(s.steps).toEqual(['start', 'done']);
  });

  it('JSON 多的会话里贴进一长段中文：没量过的至多照估算算，发得出去；放得下就给足输出上限', async () => {
    // 历史实报约 2000；一段估算 25500、实占 10200，一段估算 18000
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 0.6, other: 0.55 } });
    await s.seed(1500, () => ROW.repeat(5), measured(1.4));
    await s.say(chinese(17_000));
    expect(s.outcomes).toEqual(['replied']);
    const t = await boot({ window: 32_768, output: 8192, price: { cjk: 0.6, other: 0.55 } });
    await t.seed(1500, () => ROW.repeat(5), measured(1.4));
    await t.say(chinese(12_000));
    expect(t.requests[0].maxTokens).toBe(8192);
  });

  it('日志密的会话丢光历史也放不下新来的一长段中文、照估算放得下：照样发出去，由模型服务来说收不收', async () => {
    // 窗口 64000：照先前那份的 1.3 倍算要 68000 多，估算 53000，实占 21000
    const s = await boot({ window: 64_000, output: 8192, price: { cjk: 0.6, other: 0.5 } });
    await s.seed(60_000, () => ROW.repeat(10), measured(1.3));
    await s.say(chinese(35_000));
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(0);
  });

  it.each([
    [32_768, 8192],
    [128_000, 16_384],
  ])('日志多、用量照实报，窗口 %i：每轮读几份日志，40 轮里一次都不会太长', async (window, output) => {
    let calls = 0;
    const s = await boot({
      window,
      output,
      systemPrompt: 'You are helpful. '.repeat(300),
      price: text => text.length * (text.includes('"ts"') ? 0.6 : 0.28),
      toolResult: n => ROW.repeat(Math.ceil((window / 500) * (1 + (n % 3)))),
      decide: () => (++calls % 4 ? probes(1 + (calls % 3)) : { content: ROW.repeat(4) }),
    });
    for (let k = 0; k < 40; k++) await s.say(ROW.repeat(3));
    expect(s.outcomes).toEqual(Array(40).fill('replied'));
    expect(s.refused()).toBe(0);
  });

  it.each([
    [1_000_000, 32_768, 1.5],
    [128_000, 16_384, 2],
    [32_768, 8192, 3],
  ])('窗口 %i、输出上限 %i，这个会话的实报是估算的 %f 倍：并行读进几份 base64，被拒一次之后答得上来', async (window, output, density) => {
    const s = await boot({
      window,
      output,
      price: text => text.length * (text.includes('word ') ? density / 3.5 : 0.75),
      toolResult: n => base64(window / 2, n),
      decide: n => (n === 2 ? probes(4) : { content: '好' }),
    });
    await s.seed((window * 0.3) / density, () => 'word '.repeat(200));
    await s.say('在吗');
    await s.say('读一下那几份');
    expect(s.outcomes).toEqual(['replied', 'replied']);
    expect(s.refused()).toBe(1);
  });

  it('实报比估算多四成：历史放不下时丢掉一部分，不是几乎丢光', async () => {
    const s = await boot({ window: 128_000, output: 16_384, price: { cjk: 1.5, other: 1.4 / 3.5 } });
    // 裁剪预算 111104
    await s.seed(90_000, () => 'word '.repeat(200), measured(1.4));
    await s.say('接着说');
    expect(s.refused()).toBe(0);
    expect(s.usages[0].trimmed).toBe(true);
    expect(s.usages[0].used).toBeGreaterThan(111_104 / 3);
  });

  it('一次并行读进几份 JSON、被端点拒绝过：裁到发得出去，之后说的话都答得上来', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: { cjk: 0.6, other: 0.7 },
      toolResult: () => ROW.repeat(1300),
      decide: n => (n === 2 ? probes(4) : { content: chinese(60) }),
    });
    await s.say('在吗');
    await s.say('读一下那几份记录');
    expect(s.refused(), '估算少算得多').toBeGreaterThan(0);
    const before = s.refused();
    for (let k = 0; k < 6; k++) await s.say('接着说');
    expect(s.outcomes.slice(2)).toEqual(Array(6).fill('replied'));
    expect(s.refused(), '不再被拒').toBe(before);
  });

  it('不报用量的端点，对话里 JSON 多：每轮都答得上来', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.55 },
      report: () => undefined,
      toolResult: () => ROW.repeat(25),
      decide: n => (n % 2 ? callTool(PROBE) : { content: chinese(60) }),
    });
    for (let k = 0; k < 50; k++) await s.say('再查一次');
    expect(s.outcomes).toEqual(Array(50).fill('replied'));
  });

  it.each([
    ['裁短了才收下的那一轮结束就压，之后不再被拒', {}, 1],
    ['不按用量压缩的，整份照比值还放得下的各轮先被拒、当场裁短，都答得上来', { compressAt: 0 }, 40],
  ])('放不下的是早先那段密的、剩下的疏：%s', async (_name, summary, refused) => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.8 },
      summary,
      decide: () => ({ content: chinese(200) }),
    });
    await s.seed(19_000, i => (i < 12 ? ROW.repeat(40) : chinese(200)));
    for (let k = 0; k < 40; k++) await s.say(chinese(200));
    expect(s.outcomes).toEqual(Array(40).fill('replied'));
    expect(s.refused()).toBe(refused);
  });

  it('把历史全挤掉的一轮回滚之后：丢到哪一条不再作数，放得下就整份发', async () => {
    const s = await boot({ window: 32_768, output: 8192, summary: { compressAt: 0 } });
    // 裁剪预算 24064：历史 17000，发来的一段 23000
    const last = await s.seed(17_000, () => 'word '.repeat(200));
    await s.say(`<长>${'word '.repeat(16_000)}`);
    expect(has(s.requests[0], '<旧'), '历史全丢了').toBe(false);
    const all = await s.host.memory.use.getHistory(SESSION, Infinity);
    const later = all.flatMap(m => (m.timestamp! > last ? m.timestamp! : []));
    await s.host.memory.use.deleteMessagesByTimestamps(SESSION, later);
    await s.say('接着说');
    await s.say('再说');
    expect(s.requests.slice(1).map(request => has(request, '<旧0>'))).toEqual([true, true]);
    expect(s.usages.map(u => u.trimmed)).toEqual([true, false, false]);
  });

  it('读进一份密的、被它挤掉历史的一轮回滚之后：照剩下的回复上存的比值算，早先的话都在', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: text => estimateTextTokens(text) * (text.includes('<密>') ? 1.4 : 0.42),
      summary: { compressAt: 0 },
    });
    // 实占约 16000，那一份估算 13000
    await s.seed(38_000, () => chinese(200));
    await s.host.memory.use.saveMessage(SESSION, {
      role: 'assistant',
      content: '好',
      timestamp: Date.now() - 1000,
      metadata: measured(0.42),
    });
    await s.say('开始');
    const before = await s.host.memory.use.getHistory(SESSION, Infinity);
    await s.say(`<密>${base64(32_000, 7)}`);
    expect(has(s.requests[1], '<旧0>')).toBe(false);
    const all = await s.host.memory.use.getHistory(SESSION, Infinity);
    await s.rollBack(all.slice(before.length));
    await s.say('接着说');
    expect(has(s.requests[2], '<旧0>')).toBe(true);
  });

  it.each([
    ['这个会话', { scope: 'session' as const, sessionId: SESSION }],
    ['全部会话', { scope: 'all' as const }],
  ])('清空%s之后头一次调用端点没报用量：按估算给，不照清掉的那些话的比值折算', async (_name, target) => {
    let cleared = false;
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      report: actual => (cleared ? undefined : actual),
    });
    await s.say(chinese(8500));
    await s.host.agent.use.clearing('sessionId' in target ? [SESSION] : undefined, () => s.clear(target));
    cleared = true;
    await s.say('word '.repeat(3000));
    expect(s.usages[1].used).toBe(estimateOf(s.requests[1]));
  });

  it('会话删了又用同一个编号建起来：不接着删掉的那个的比值算', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE });
    await s.seed(12_000, () => chinese(200));
    await s.say('在吗');
    const all = await s.host.memory.use.getHistory(SESSION, Infinity);
    await s.host.memory.use.deleteMessagesByTimestamps(
      SESSION,
      all.map(m => m.timestamp!),
    );
    await s.host.events.use.emit('session:deleted', SESSION);
    // 估算超过裁剪预算 24064，实报约 11000
    await s.seed(27_000, () => chinese(200));
    await s.say('在吗');
    expect(s.usages.map(u => u.trimmed)).toEqual([false, true]);
  });

  it('头一次调用还没有实报可照，被端点拒绝：当场裁短了再发，这一轮答得上来，下一轮不再被拒', async () => {
    const s = await boot({ window: 128_000, output: 16_384, price: DENSE, summary: { compressAt: 0 } });
    await s.seed(100_000, () => 'const value = readConfig(path); '.repeat(20));
    for (let k = 0; k < 4; k++) await s.say('接着说');
    expect(s.outcomes).toEqual(Array(4).fill('replied'));
    expect(s.refused()).toBe(1);
    expect(s.usages[0]).toMatchObject({ trimmed: true });
  });
});

describe('端点没有接受请求', () => {
  it.each([
    ['不按用量压缩', 0],
    ['每轮结束压掉一段', 0.8],
  ])('存着的比值是换模型之前的、比实际小得多，%s：裁短一次就发得出去，量过之后不再被拒', async (_name, compressAt) => {
    const s = await boot({ window: 32_768, output: 8192, summary: { compressAt } });
    await s.seed(55_000, () => 'word '.repeat(200), measured(0.4));
    for (let k = 0; k < 6; k++) await s.say('接着说');
    expect(s.outcomes).toEqual(Array(6).fill('replied'));
    expect(s.refused()).toBe(1);
  });

  it.each([
    0.1, 0.3, 0.9,
  ])('服务商明说不给用（密钥不对、欠费、没有这个模型），历史占窗口的 %f：只发一次就报，报的是它的原因', async share => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      refuse: () => new DeniedError({ i18n: 'test', key: 'k', source: '密钥无效或没有权限' }),
    });
    await s.seed(24_576 * share, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['error']);
    expect(s.refused()).toBe(1);
    expect(s.said.at(-1)).toContain('密钥无效或没有权限');
  });

  it('过一会儿就好的错（限速、连不上）与长短无关：不裁不重发', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      refuse: () => new TransientError({ i18n: 'test', key: 'k', source: '连不上' }),
    });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['interrupted']);
    expect(s.refused()).toBe(1);
  });

  it('一直不收：裁到三分之一再发一次，申请的输出不裁，报的是端点的原因', async () => {
    const sizes: number[] = [];
    const outputs: unknown[] = [];
    const s = await boot({
      window: 32_768,
      output: 8192,
      refuse: (_actual, request) => {
        sizes.push(estimateOf(request));
        outputs.push(request.maxTokens);
        return new Error('端点不收');
      },
    });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['error']);
    expect(sizes).toHaveLength(2);
    expect(sizes[1]).toBeLessThanOrEqual(sizes[0] / 3);
    expect(outputs).toEqual([8192, 8192]);
    expect(s.said.at(-1)).toContain('端点不收');
  });

  it('一个模型、用量照实报：中文的对话里一轮并行读进五份日志，照比值算只占三成，照样当太长裁短重发；之后各轮照常', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: DENSE,
      toolResult: () => ROW.repeat(1100),
      decide: n => (n === 2 ? probes(5) : { content: '好' }),
    });
    await s.seed(18_000, () => chinese(300), measured(0.41));
    await s.say('在吗');
    await s.say('读一下那几份记录');
    for (let k = 0; k < 5; k++) await s.say('接着说');
    expect(s.outcomes).toEqual(Array(7).fill('replied'));
  });

  it('整段 base64，实际是估算的两倍多、估算又不到一半：照样裁短重发', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 1.5, other: 0.7 } });
    await s.seed(11_000, () => 'x'.repeat(1000));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(1);
  });

  it.each<[string, number, Record<string, unknown>]>([
    ['自己放得下、连同输出放不下', 40_000, {}],
    ['自己放得下、连同输出放不下，不按用量压缩', 40_000, { compressAt: 0 }],
    ['自己就放不下', 60_000, {}],
    ['自己就放不下，不按用量压缩', 60_000, { compressAt: 0 }],
  ])('贴进一大段很密的（%s）：那一轮报端点的原因，那段留在历史里，之后每句都答得上来', async (_, chars, summary) => {
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 0.6, other: 0.7 }, summary });
    const pasted = base64(chars, 1);
    await s.say(pasted);
    expect(s.outcomes).toEqual(['error']);
    expect(s.said.at(-1)).toContain('最长 32768');
    expect((await s.host.memory.use.getHistory(SESSION)).some(m => m.content?.includes(pasted))).toBe(true);
    for (let k = 1; k <= 12; k++) {
      await s.say(`<话${k}>`);
      expect(s.outcomes.at(-1), `第 ${k} 句`).toBe('replied');
    }
    expect(has(s.requests.at(-1)!, '<话1>'), '之后的话都在').toBe(true);
  });

  it('中文的对话里读进两份 base64，照比值算只占两成：照样裁短重发', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.7 },
      toolResult: () => 'x'.repeat(20_000),
      decide: n => (n === 1 ? probes(2) : { content: '好' }),
    });
    await s.seed(2000, () => chinese(200), measured(0.41));
    await s.say('看看那两份');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(1);
  });

  it('窗口填成实际的四倍、不按用量压缩：装不下时照估算只占填的窗口两成，照样裁短重发，每一轮都答得上来', async () => {
    const s = await boot({
      window: 128_000,
      real: 32_768,
      output: 16_384,
      summary: { compressAt: 0 },
      decide: () => ({ content: 'word '.repeat(100) }),
    });
    // 实际留给输入的是 16384
    await s.seed(15_000, () => 'word '.repeat(200));
    const refused: number[] = [];
    for (let k = 0; k < 20; k++) {
      const before = s.refused();
      await s.say('word '.repeat(40));
      refused.push(s.refused() - before);
    }
    expect(s.outcomes).toEqual(Array(20).fill('replied'));
    expect(s.refused()).toBeGreaterThan(0);
    expect(Math.max(...refused)).toBe(1);
  });

  it('窗口填成实际的四倍、自动压缩开着：装不下的那一轮结束就压，两百轮里先被拒的不超过两成、不连着超过三轮', async () => {
    const s = await boot({
      window: 128_000,
      real: 32_768,
      output: 16_384,
      price: CHINESE,
      decide: () => ({ content: chinese(546) }),
    });
    let turns = 0;
    let run = 0;
    let longest = 0;
    for (let k = 1; k <= 200; k++) {
      const [before, steps] = [s.refused(), s.steps.length];
      await s.say(chinese(163));
      run = s.refused() > before ? run + 1 : 0;
      if (run) turns++;
      if (run === 1) expect(s.steps.slice(steps), `第 ${k} 轮先被拒，这一轮结束就压`).toEqual(['start', 'done']);
      longest = Math.max(longest, run);
    }
    expect(s.outcomes).toEqual(Array(200).fill('replied'));
    expect(turns).toBeGreaterThan(0);
    expect(turns).toBeLessThanOrEqual(40);
    expect(longest).toBeLessThanOrEqual(3);
  });

  it('比估算密得多的内容，不报用量、也不按用量压缩：每一轮当场裁短，都答得上来', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 1.5, other: 0.8 },
      report: () => undefined,
      summary: { compressAt: 0 },
    });
    // 估算 22000、实际约 61000；窗口留给输入的是 24576
    await s.seed(22_000, () => 'x'.repeat(400));
    const refused: number[] = [];
    for (let k = 0; k < 5; k++) {
      await s.say('接着说');
      refused.push(s.refused());
    }
    expect(s.outcomes).toEqual(Array(5).fill('replied'));
    expect(refused).toEqual([1, 2, 3, 4, 5]);
  });

  it('存着的比值是换模型之前的、比实际大得多：照实报的用量照样作数', async () => {
    const s = await boot({ window: 128_000, output: 16_384, price: CHINESE });
    await s.seed(20_000, () => chinese(200), measured(4));
    await s.say('在吗');
    expect(s.usages[0].used).toBeLessThan(10_000);
  });

  it.each<[string, string, (abort: () => void) => Error]>([
    ['还不收：不再发', 'error', () => new Error('端点不收')],
    ['说过一会儿就好：不裁不重发', 'interrupted', () => new TransientError({ i18n: 'test', key: 'k', source: '限速' })],
    [
      '不收的当口这一轮被停下：不重发',
      'aborted',
      abort => {
        abort();
        return new Error('断开');
      },
    ],
  ])('裁短了收下之后，再调用时%s', async (_name, outcome, refusal) => {
    let accepted = 0;
    let after = 0;
    const s = await boot({
      window: 32_768,
      output: 8192,
      decide: () => callTool(PROBE),
      refuse: () => {
        if (accepted) {
          after++;
          return refusal(() => s.host.agent.use.abort(SESSION));
        }
        if (s.refused() === 0) return new Error('太长');
        accepted++;
      },
    });
    await s.seed(12_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.refused() - after, '头一次调用被拒过').toBe(1);
    expect(after).toBe(1);
    expect(s.outcomes).toEqual([outcome]);
  });

  it.each([
    [
      '只报用量的一段不是回复：照样裁短重发',
      { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } },
      'replied',
    ],
    ['报了一段看不见的思考就是收下了：不重发', { hiddenReasoning: 'start' as const }, 'error'],
  ])('不收之前先流出一段。%s', async (_name, prelude, outcome) => {
    const s = await boot({ window: 32_768, output: 8192, price: DENSE, prelude });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.refused()).toBe(1);
    expect(s.outcomes).toEqual([outcome]);
  });

  it('窗口填得比实际大、一轮里调几次模型：头一次裁短了收下，这一轮之后的各次都照它裁，不再被拒', async () => {
    const s = await boot({
      window: 128_000,
      real: 46_000,
      output: 16_384,
      toolResult: () => 'word '.repeat(300),
      decide: n => (n <= 4 ? callTool(PROBE) : { content: '好' }),
    });
    await s.seed(70_000, () => 'word '.repeat(200));
    await s.say('查一下');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.requests).toHaveLength(5);
    expect(s.refused()).toBe(1);
    expect(s.steps).toEqual(['start', 'done']);
  });

  it('已经交出过一段的不重发', async () => {
    const s = await boot({ window: 32_768, output: 8192, breakOff: new Error('断了') });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['error']);
    expect(s.requests).toHaveLength(1);
  });
});

/** 第几次请求（从 1 数，被拒的也算）不收，原因与长短无关 */
const refuseNth = (...nth: number[]) => {
  let n = 0;
  return () => (nth.includes(++n) ? new Error('一时的怪错') : undefined);
};

describe('端点因为别的原因不收', () => {
  it.each([
    ['发来的一段很长', chinese(12_000), undefined],
    ['工具定义很多', '在吗', 'word '.repeat(6200)],
  ])('%s，余额用完了：报的是余额，不是超出模型窗口', async (_name, content, toolDescription) => {
    const s = await boot({
      window: 32_768,
      output: 4096,
      price: CHINESE,
      toolDescription,
      refuse: () => new Error('余额不足'),
    });
    await s.seed(600, () => chinese(100), measured(1.2));
    await s.say(content);
    expect(s.outcomes).toEqual(['error']);
    expect(s.said.at(-1)).toContain('余额不足');
  });

  it('不收的是早先的一句（过不了内容审查）、不按用量压缩：每一轮当场裁短，都答得上来', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      refuse: (_actual, request) => (has(request, '<旧2>') ? new Error('过不了审查') : undefined),
    });
    await s.seed(16_000, () => chinese(200), measured(0.4));
    for (let k = 0; k < 4; k++) await s.say(`<话${k}>`);
    expect(s.outcomes).toEqual(Array(4).fill('replied'));
    expect(has(s.requests[3], '<话0>')).toBe(true);
  });

  it('拒了一次：裁短了答，这一轮结束就压', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, refuse: refuseNth(1) });
    // 实占约 6400，够压缩线 22560 的四分之一
    await s.seed(16_000, () => chinese(200), measured(0.4));
    await s.say('在吗');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.steps).toEqual(['start', 'done']);
  });

  it('裁短了才收下的：用量里的预算照旧是整份的，随后的压缩照平时的篇幅写摘要', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, refuse: refuseNth(1) });
    await s.seed(20_000, () => chinese(200), measured(0.4));
    await s.say('在吗');
    expect(s.usages[0]).toMatchObject({ trimmed: true, tokenBudget: 24_064 });
    // 压缩线 24064 的十六分之十五，它的一成
    expect(s.summaries.map(summary => summary.budget)).toEqual([2256]);
  });

  it('裁到三分之一才收下、头部带着很长的摘要：摘要按平时的额度截，不跟着裁短的份再缩', async () => {
    const s = await boot({ window: 32_768, output: 8192 });
    await s.host.memory.use.saveMetadata('summary', SESSION, { summary: `【目标】${chinese(6000)}` });
    await s.seed(8000, () => chinese(200));
    s.refuseNext(1);
    await s.say('在吗');
    const summary = s.requests[0].messages.find(m => String(m.content).includes('【目标】'))!;
    expect(summary.content).toContain('[内容已缩减]');
    // 注入块的额度是窗口的百分之三，即 983
    expect(estimateMsgTokens(summary)).toBeGreaterThan(800);
    expect(estimateMsgTokens(summary)).toBeLessThan(1100);
  });

  it('裁短了才收下的只管这一轮：不按用量压缩的，下一轮照旧发整份', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      refuse: refuseNth(1),
    });
    await s.seed(20_000, () => chinese(200), measured(0.4));
    await s.say('在吗');
    await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([false, true]);
    expect(s.requests.map(request => request.maxTokens)).toEqual([8192, 8192]);
  });

  it('整份照比值放得下、照估算放不下：裁短了才收下的那一轮只量过一截，之后各轮照旧发整份', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      refuse: refuseNth(2),
    });
    // 窗口留给输入的是 24576
    await s.seed(40_000, () => chinese(200), measured(0.4));
    for (let k = 0; k < 5; k++) await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, false, true, true, true]);
  });

  it('早先是中文、贴进一段日志真的放不下，不按用量压缩：只有那一轮先被拒，之后直接裁', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.45 },
      summary: { compressAt: 0 },
    });
    // 实占约 14000，贴的约 13000；照估算只有约 8000
    await s.seed(35_000, () => chinese(200), measured(0.4));
    await s.say(ROW.repeat(420));
    expect(s.refused()).toBe(1);
    for (let k = 0; k < 20; k++) await s.say('在吗');
    expect(s.outcomes).toEqual(Array(21).fill('replied'));
    expect(s.refused()).toBe(1);
  });

  it('早先密的那段照常丢掉之后：比值跟着剩下的走，窗口用得满', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: text => estimateTextTokens(text) * (text.includes('<密>') ? 2.2 : 0.4),
      summary: { compressAt: 0 },
    });
    await s.seed(10_000, () => `<密>${chinese(200)}`);
    for (let k = 0; k < 120; k++) await s.say(chinese(300));
    expect(Math.max(...s.usages.slice(60).map(u => u.used))).toBeGreaterThan(20_000);
  });

  it('历史本来就放不下、不按用量压缩：裁短了才收下的那一轮多丢的，下一轮不接着丢', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      refuse: refuseNth(2),
    });
    await s.seed(70_000, () => chinese(200), measured(0.4));
    for (let k = 0; k < 3; k++) await s.say('在吗');
    const kept = s.requests.map(({ messages }) => messages.filter(m => String(m.content).includes('<旧')).length);
    expect(kept[1]).toBeLessThan(kept[0]);
    expect(kept[2]).toBeGreaterThan(kept[1]);
  });
});

describe('端点没有照实报用量', () => {
  it.each([
    [0, '照它给'],
    [-1, '当它没报，按估算给'],
  ])('报的比估算的四分之一多 %i：%s', async (more, expected) => {
    let estimate = 0;
    const s = await boot({
      window: 32_768,
      output: 8192,
      report: (_actual, request) => {
        estimate = estimateOf(request);
        return Math.ceil(estimate / 4) + more;
      },
    });
    await s.seed(12_000, () => chinese(200));
    await s.say('在吗');
    expect(s.usages[0].used).toBe(expected === '照它给' ? Math.ceil(estimate / 4) : estimate);
  });

  it.each([
    ['一律报个小数', () => 100],
    ['不报', () => undefined],
  ])('%s：用量按估算给；历史放不下、丢了早先的话的那一轮结束就压', async (_name, report) => {
    const s = await boot({ window: 32_768, output: 8192, report, decide: () => ({ content: chinese(260) }) });
    let lost = 0;
    for (let k = 1; k <= 120 && s.steps.length === 0; k++) {
      await s.say(`<话${k}>${chinese(60)}`);
      if (!has(s.requests.at(-1)!, '<话1>')) lost++;
    }
    expect(s.steps).toEqual(['start', 'done']);
    expect(lost).toBeLessThanOrEqual(1);
    expect(s.usages.at(-1)!.used).toBeGreaterThan(10_000);
  });

  it('时报时不报：没报的那次读进来的还是没量过的，按估算算足', async () => {
    let calls = 0;
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: DENSE,
      toolResult: () => ROW.repeat(540),
      report: actual => (++calls === 3 ? undefined : actual),
      decide: n => (n === 2 ? probes(1) : n === 3 ? probes(2) : { content: '好' }),
    });
    await s.seed(165_000, () => chinese(400), measured(0.41));
    await s.say('在吗');
    // 历史实报约 67000；三份各估算 16000、实际 19000，第一份照中文的比值算只有 6600
    await s.say('读一下那几份记录');
    expect(s.outcomes).toEqual(['replied', 'replied']);
    expect(s.refused()).toBe(0);
  });
});

describe('接着会话的上下文压缩', () => {
  it('重启之后还没说话就追问：照回复上存的比值，余量按实占算', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: DENSE });
    await s.seed(15_000, () => ROW.repeat(10), measured(1.2));
    const given = await s.ask();
    expect(given.density).toBe(1.2);
    // 历史估算 15000 多
    expect(given.room).toBeLessThan(32_768 - 15_000 * 1.2);
  });

  it.each([
    ['比估算少的（中文）', CHINESE, chinese(300)],
    ['比估算多的（JSON）', DENSE, ROW.repeat(10)],
  ])('追问的余量按实报算，那次的回复同样折算：%s', async (_name, price, content) => {
    const s = await boot({ window: 32_768, output: 8192, price, decide: () => ({ content }) });
    await s.seed(15_000, () => content);
    await s.say('在吗');
    const given = await s.ask();
    const [{ used, reply }] = s.usages;
    const estimate = estimateMsgTokens({ role: 'assistant', content });
    expect(Math.abs(given.room - (32_768 - used - reply))).toBeLessThanOrEqual(1);
    // 末尾那条还没量过：按这个会话的比值算，比估算少的照估算算足
    expect(given.density).toBeCloseTo(Math.max(1, reply / estimate), 2);
  });

  it('服务端的固定开销大：那次的回复与末尾这条每个估算的 token 至多算 1.5', async () => {
    const content = chinese(500);
    const s = await boot({ window: 32_768, output: 8192, overhead: 4000, decide: () => ({ content }) });
    await s.say(chinese(2000));
    const { room, density } = await s.ask();
    expect(density).toBe(1.5);
    const reply = estimateMsgTokens({ role: 'assistant', content }) * 1.5;
    expect(Math.abs(room - (32_768 - s.usages[0].used - reply))).toBeLessThanOrEqual(1);
  });

  it('对话里的图比估算贵得多：余量照那次实报的算', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, image: 3000 });
    await s.seed(12_000, () => chinese(200), measured(0.4));
    await s.say('看看图', PICTURE);
    const { room } = await s.ask();
    const [{ used, reply }] = s.usages;
    expect(Math.abs(room - (32_768 - used - reply))).toBeLessThanOrEqual(1);
  });

  it('追问里去掉了的工具图片不占余量', async () => {
    const images = Array.from({ length: 6 }, () => PICTURE![0].data!);
    const s = await boot({
      window: 8192,
      output: 2048,
      image: 800,
      summary: { compressAt: 0 },
      toolResult: () => ({ content: '截图', images }),
      decide: n => (n === 1 ? callTool(PROBE) : { content: '好' }),
    });
    await s.say('看看截图');
    expect(s.requests[1].messages.find(m => m.role === 'tool')?.images).toHaveLength(6);
    expect((await s.ask()).room).toBeGreaterThan(7000);
  });

  it.each([
    [32_768, 8192],
    [128_000, 16_384],
    [272_000, 32_768],
  ])('窗口 %i、输出上限 %i：到线的自动压缩用得上（历史占满时目录只列最近的）', async (window, output) => {
    const s = await boot({
      window,
      output,
      summary: { compressWithSessionModel: true },
      decide: () => ({ content: chinese(100) }),
    });
    await s.seed(window * 0.5, () => chinese(100));
    for (let k = 0; k < 400 && s.steps.length === 0; k++) await s.say(chinese(Math.ceil(window / 300)));
    expect(s.summaries.map(summary => summary.followUp)).toEqual([true]);
  });
});

it('工具定义占满裁剪预算：总预算是它们实占的加上给消息留的 1024', async () => {
  const price = { cjk: 0.6, other: 0.95 / 3.5 };
  const s = await boot({ window: 32_768, output: 8192, price, toolDescription: 'x'.repeat(90_000) });
  await s.seed(100, () => '在', measured(0.95));
  await s.say('在吗');
  const [usage] = s.usages;
  const toolDefs = estimateToolTokens(s.requests[0].tools!) * 0.95;
  expect(toolDefs).toBeGreaterThan(24_064);
  expect(Math.abs(usage.tokenBudget - (toolDefs + 1024 * 0.95))).toBeLessThanOrEqual(1);
});

it('压不掉的部分占去大半预算：放不下、丢了早先的话的那一轮结束就压', async () => {
  const s = await boot({
    window: 32_768,
    output: 8192,
    toolDescription: 'x'.repeat(52_500),
    decide: () => ({ content: chinese(100) }),
  });
  let lost = 0;
  for (let k = 1; k <= 120 && s.steps.length === 0; k++) {
    await s.say(`<话${k}>${chinese(60)}`);
    if (!has(s.requests.at(-1)!, '<话1>')) lost++;
  }
  expect(s.steps).toEqual(['start', 'done']);
  expect(lost).toBeLessThanOrEqual(1);
});

it.each([
  ['与估算一致', AS_ESTIMATED],
  ['比估算密三成', { cjk: 1.95, other: 1.3 / 3.5 }],
])('存着的摘要比换上的模型的窗口还大、%s：每一轮都看得到上一句，压得成', async (_name, price) => {
  const s = await boot({ window: 8192, output: 2048, price });
  await s.host.memory.use.saveMetadata('summary', SESSION, { summary: `【目标】${'some words here '.repeat(3000)}` });
  for (let k = 1; k <= 10; k++) {
    await s.say(`<话${k}>${chinese(60)}`);
    if (k > 1 && !s.steps.length) expect(has(s.requests.at(-1)!, `<话${k - 1}>`), `第 ${k} 句`).toBe(true);
  }
  expect(s.steps.slice(0, 2)).toEqual(['start', 'done']);
  expect(s.steps).not.toContain('error');
});
