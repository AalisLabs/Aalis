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

/** 回复上存的：估算 estimate 的一份，每个估算的 token 实占 density 个 */
const measured = (estimate: number, density: number, dropped?: number) => ({
  promptMeasure: { estimate, actual: estimate * density, dropped },
});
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
    await s.seed(30_000, () => chinese(200), measured(45_000, 0.4));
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
    await s.seed(200, () => '在', measured(200, 0.4));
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
    expect(starts).toEqual(starts.toSorted((x, y) => x - y));
    expect(new Set(starts).size, '前移过').toBeGreaterThan(1);
    expect(new Set(starts).size, '一次丢一段').toBeLessThan(6);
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

  it.each([
    ['照估算也放得下：整份发', 20_000, true],
    ['只有照比值才放得下：照旧不带', 27_000, false],
  ])('上一轮丢过历史，这一轮%s', async (_name, tokens, back) => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE });
    // 裁剪预算 24064，上一轮丢到了倒数第二条。更早的回复上记的是别的模型的比值
    const last = await s.seed(tokens, () => chinese(200), measured(tokens, 3));
    await s.host.memory.use.saveMessage(SESSION, {
      role: 'assistant',
      content: '好',
      timestamp: last + 1,
      metadata: measured(3000, 0.4, last - 1),
    });
    await s.say('接着说');
    expect(has(s.requests[0], '<旧0>')).toBe(back);
    expect(s.usages[0].trimmed).toBe(!back);
  });

  it('这一轮新来的内容按估算算足：中文的对话里读进几份 JSON，放不下时先丢历史，不会被端点拒绝', async () => {
    const s = await boot({
      window: 128_000,
      output: 16_384,
      price: { cjk: 0.6, other: 0.28 },
      toolResult: () => ROW.repeat(900),
      decide: n => (n === 2 ? probes(3) : { content: '好' }),
    });
    await s.seed(165_000, () => chinese(400), measured(165_000, 0.41));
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
    await s.seed(35_000, () => chinese(200), measured(35_000, 0.4));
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
    await s.seed(25_000, () => chinese(200), measured(25_000, 0.42));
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
    await s.seed(35_000, () => chinese(200), measured(35_000, 0.4));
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
    await s.seed(12_000, () => chinese(200), measured(12_000, 0.4));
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
      metadata: measured(35_000, 0.4),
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
    await s.seed(1500, () => ROW.repeat(5), measured(1500, 1.4));
    await s.say(chinese(17_000));
    expect(s.outcomes).toEqual(['replied']);
    const t = await boot({ window: 32_768, output: 8192, price: { cjk: 0.6, other: 0.55 } });
    await t.seed(1500, () => ROW.repeat(5), measured(1500, 1.4));
    await t.say(chinese(12_000));
    expect(t.requests[0].maxTokens).toBe(8192);
  });

  it('日志密的会话丢光历史也放不下新来的一长段中文、照估算放得下：照样发出去，由模型服务来说收不收', async () => {
    // 窗口 64000：照先前那份的 1.3 倍算要 68000 多，估算 53000，实占 21000
    const s = await boot({ window: 64_000, output: 8192, price: { cjk: 0.6, other: 0.5 } });
    await s.seed(60_000, () => ROW.repeat(10), measured(60_000, 1.3));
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
    [1_000_000, 32_768, 1.5, 2],
    [128_000, 16_384, 2, 2],
    [32_768, 8192, 3, 0],
  ])('窗口 %i、输出上限 %i，这个会话的实报是估算的 %f 倍：并行读进几份 base64，被拒 %i 次之后答得上来', async (window, output, density, refused) => {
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
    expect(s.refused()).toBe(refused);
  });

  it('实报是估算的两倍：历史放不下时丢掉一部分，不是几乎丢光', async () => {
    const s = await boot({ window: 128_000, output: 16_384, price: { cjk: 1.5, other: 2 / 3.5 } });
    // 裁剪预算 111104
    await s.seed(70_000, () => 'word '.repeat(200), measured(70_000, 2));
    await s.say('接着说');
    expect(s.usages[0].trimmed).toBe(true);
    expect(s.usages[0].used).toBeGreaterThan(111_104 / 2);
  });

  it('上次丢掉的一段，比值比三分之四还大时按比值算：放不下就不带回来', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 1.5, other: 2 / 3.5 } });
    // 裁剪预算 24064：历史估算 13000、实报约两倍
    const last = await s.seed(13_000, () => 'word '.repeat(100));
    await s.host.memory.use.saveMessage(SESSION, {
      role: 'assistant',
      content: '好',
      timestamp: last + 1,
      metadata: measured(11_500, 2, last - 4),
    });
    await s.say('接着说');
    expect(s.refused()).toBe(0);
    expect(has(s.requests[0], '<旧0>')).toBe(false);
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
    ['裁短了才收下的那一轮结束就压，之后不再被拒', {}, 2],
    ['不按用量压缩的，整份照估算还放得下的各轮先被拒、当场裁短，都答得上来', { compressAt: 0 }, 30],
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
      metadata: measured(38_000, 0.42),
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
    expect(s.refused()).toBe(2);
    expect(s.usages[0]).toMatchObject({ trimmed: true });
  });
});

describe('端点没有接受请求', () => {
  const never = () => new Error('端点不收');

  it.each([
    ['不按用量压缩', 0, [2, 4, 6, 6, 6, 6]],
    ['每轮结束压掉一段', 0.8, [2, 4, 4, 4, 4, 4]],
  ])('存着的比值是换模型之前的、比实际小得多，%s：每一轮裁短一次就发得出去，量过两三轮就不再被拒', async (_name, compressAt, expected) => {
    const s = await boot({ window: 32_768, output: 8192, summary: { compressAt } });
    await s.seed(55_000, () => 'word '.repeat(200), measured(55_000, 0.4));
    const refused: number[] = [];
    for (let k = 0; k < 6; k++) {
      await s.say('接着说');
      refused.push(s.refused());
    }
    expect(s.outcomes).toEqual(Array(6).fill('replied'));
    expect(refused).toEqual(expected);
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

  it('一直不收：原样再发一次，再裁到四分之三、裁到窗口的三分之一各发一次，报的是端点的原因', async () => {
    const sizes: number[] = [];
    const s = await boot({
      window: 32_768,
      output: 8192,
      refuse: (_actual, request) => {
        sizes.push(estimateOf(request));
        return never();
      },
    });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['error']);
    expect(sizes).toHaveLength(4);
    expect(sizes[1]).toBe(sizes[0]);
    expect(sizes[2]).toBeLessThanOrEqual((sizes[0] * 3) / 4);
    // 窗口留给输入的是 24576
    expect(sizes[3]).toBeLessThanOrEqual(24_576 / 3);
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
    await s.seed(18_000, () => chinese(300), measured(18_000, 0.41));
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
    expect(s.refused()).toBe(2);
  });

  it('中文的对话里读进两份 base64，照比值算只占两成：照样裁短重发', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.7 },
      toolResult: () => 'x'.repeat(20_000),
      decide: n => (n === 1 ? probes(2) : { content: '好' }),
    });
    await s.seed(2000, () => chinese(200), measured(2000, 0.41));
    await s.say('看看那两份');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(2);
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
    expect(Math.max(...refused)).toBeLessThanOrEqual(3);
  });

  it('窗口填成实际的四倍、内容又比估算密：第二次裁到头一次发出的三分之一，答得上来', async () => {
    const s = await boot({
      window: 131_072,
      real: 32_768,
      output: 4096,
      price: text => estimateTextTokens(text) * 1.9,
    });
    // 头一次发出的实占约 114000；占填的窗口不到一半，照窗口的三分之一裁还放不下
    await s.seed(60_000, () => chinese(200), measured(60_000, 1.9));
    await s.say('在吗');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(3);
  });

  it('头一次裁短就丢掉了占七成的一条、还不收：第二次照剩下的再裁，不重发一模一样的', async () => {
    const s = await boot({
      window: 131_072,
      real: 24_576,
      output: 4096,
      price: text => estimateTextTokens(text) * 1.9,
    });
    // 估算的 60000 里头一条占 42000；丢掉它剩下 18000，不到头一次发出的三分之一，实占约 34000
    await s.seed(60_000, i => chinese(i ? 200 : 28_000), measured(60_000, 1.9));
    await s.say('在吗');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(3);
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

  it.each([
    ['同一次调用', [1, 2, 3], 1],
    ['裁短了收下之后的下一次调用', [1, 2, 4], 2],
  ])('历史很短的会话，头两次不收、%s又不收：接着再发，答得上来', async (_name, nth, calls) => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      refuse: refuseNth(...nth),
      decide: n => (n < calls ? callTool(PROBE) : { content: '好' }),
    });
    await s.seed(2000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(3);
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
    expect(refused).toEqual([2, 4, 6, 8, 10]);
  });

  it('发来的一段很长、同样密：第二次裁短就裁到再密也收得下', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 1.5, other: 0.82 }, report: () => undefined });
    // 估算历史 16000、这一段 6000，实际是估算的 2.9 倍；窗口留给输入的是 24576
    await s.seed(16_000, () => 'x'.repeat(400));
    await s.say('x'.repeat(21_000));
    expect(s.outcomes).toEqual(['replied']);
    expect(s.refused()).toBe(3);
  });

  it('存着的比值是换模型之前的、比实际大得多：照实报的用量照样作数', async () => {
    const s = await boot({ window: 128_000, output: 16_384, price: CHINESE });
    await s.seed(20_000, () => chinese(200), measured(20_000, 4));
    await s.say('在吗');
    expect(s.usages[0].used).toBeLessThan(10_000);
  });

  it('发来的一段自己放得下、只是留给回复的不够整份输出上限：输入裁不短，申请的输出裁短了发', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: { cjk: 0.6, other: 0.6 } });
    await s.say(ROW.repeat(640));
    expect(s.outcomes).toEqual(['replied']);
    expect(s.requests[0].maxTokens).toBe(Math.ceil(8192 / 3));
  });

  it('余地小、申请的输出早就不到上限的几成：照这次申请的裁，不重发一模一样的', async () => {
    const asked: Array<number | undefined> = [];
    const s = await boot({
      window: 8192,
      output: 2048,
      overhead: 60,
      refuse: (actual, request) => {
        asked.push(request.maxTokens);
        return actual + request.maxTokens! > 8192 ? new Error('太长') : undefined;
      },
    });
    await s.say(chinese(5000));
    expect(s.outcomes).toEqual(['replied']);
    // 原样再发一次，再裁到四分之三、三分之一
    const first = asked[0]!;
    expect(first).toBeLessThan(2048 / 3);
    expect(asked).toEqual([first, first, Math.ceil((first * 3) / 4), Math.ceil(first / 3)]);
  });

  it.each([
    ['接着叫工具的那次', 1],
    ['不合格重写的那次', 0],
  ])('输入裁不短、裁短了申请的输出才收下：这一轮里%s照收下的那次申请，不再被拒', async (_name, calls) => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.31 },
      decide: n => (n <= calls ? callTool(PROBE) : { content: '好' }),
    });
    s.host.hooks.use.middleware('agent:reply:before', async (data, next) => {
      if (!calls && !data.attempt) Object.assign(data, { rejection: '不合格', retryFeedback: '重写', maxRetries: 1 });
      await next();
    });
    // 实占约 30600、估算约 28200：余下的不到输出上限的三分之一
    await s.say('word '.repeat(19_740));
    expect(s.outcomes).toEqual(['replied']);
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1].maxTokens).toBe(s.requests[0].maxTokens);
    expect(s.refused()).toBe(3);
  });

  it.each([
    [32_768, 8192, [4, 4, 1]],
    [128_000, 16_384, [4, 3, 1]],
  ])('窗口 %d 几乎占满、工具每次又带回一段：后一次先照收下的那份发，还不收就接着裁短，每次调用至多发四次', async (window, output, tries) => {
    /** 每次调用里各次发出时申请的输出，末一次是收下的 */
    const calls: number[][] = [[]];
    const s = await boot({
      window,
      output,
      price: { cjk: 0.6, other: 0.31 },
      toolResult: () => 'x '.repeat(750),
      decide: n => (n <= 2 ? callTool(PROBE) : { content: '好' }),
      refuse: (actual, request) => {
        calls.at(-1)!.push(request.maxTokens!);
        if (actual + request.maxTokens! > window) return new Error('太长');
        calls.push([]);
      },
    });
    // 实占约是窗口的百分之九十六
    await s.say('word '.repeat(Math.floor((window * 0.96 - 200) / 0.31 / 5)));
    expect(s.outcomes).toEqual(['replied']);
    expect(calls.map(each => each.length)).toEqual([...tries, 0]);
    expect(calls.slice(1, 3).map(each => each[0])).toEqual(calls.slice(0, 2).map(each => each.at(-1)));
  });

  it.each<[string, number, string, (abort: () => void) => Error]>([
    ['一直不收：也至多发四次', 4, 'error', never],
    [
      '说过一会儿就好：不裁不重发',
      1,
      'interrupted',
      () => new TransientError({ i18n: 'test', key: 'k', source: '限速' }),
    ],
    [
      '不收的当口这一轮被停下：不重发',
      1,
      'aborted',
      abort => {
        abort();
        return new Error('断开');
      },
    ],
  ])('裁短了收下之后，再调用时%s', async (_name, tries, outcome, refusal) => {
    let accepted = 0;
    let after = 0;
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.31 },
      decide: () => callTool(PROBE),
      refuse: (actual, request) => {
        if (accepted) {
          after++;
          return refusal(() => s.host.agent.use.abort(SESSION));
        }
        if (actual + request.maxTokens! > 32_768) return new Error('太长');
        accepted++;
      },
    });
    await s.say('word '.repeat(19_740));
    expect(s.refused() - after, '头一次调用被拒过').toBe(3);
    expect(after).toBe(tries);
    expect(s.outcomes).toEqual([outcome]);
  });

  it('输入裁不短、只裁短了申请的输出才收下的：也算裁过，这一轮结束就压', async () => {
    const s = await boot({
      window: 8192,
      output: 2048,
      price: estimateTextTokens,
      overhead: 4330,
      toolDescription: base64(3200, 300),
    });
    await s.seed(400, () => chinese(75));
    await s.say('接着说');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.requests[0].messages, '历史都在').toHaveLength(6);
    expect(s.usages[0].trimmed).toBe(true);
    expect(s.steps).toEqual(['start', 'done']);
  });

  it.each([
    ['只报用量的一段不是回复：照样裁短重发', { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }, 2],
    ['报了一段看不见的思考就是收下了：不重发', { hiddenReasoning: 'start' as const }, 1],
  ])('不收之前先流出一段。%s', async (_name, prelude, refused) => {
    const s = await boot({ window: 32_768, output: 8192, price: DENSE, prelude });
    await s.seed(23_000, () => 'word '.repeat(200));
    await s.say('接着说');
    expect(s.refused()).toBe(refused);
    expect(s.outcomes).toEqual([refused === 2 ? 'replied' : 'error']);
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
    expect(s.refused()).toBe(2);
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
    0.35, 0.6, 0.9,
  ])('历史照估算占 %f，拒了一次：原样再发就收下，早先的话都在，用量照实报的给，不提前压', async share => {
    const reported: number[] = [];
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      refuse: refuseNth(1),
      report: actual => {
        reported.push(actual);
        return actual;
      },
    });
    // 窗口留给输入的是 24576，中文的实占是估算的四成
    await s.seed(24_576 * share, () => chinese(200), measured(24_576 * share, 0.4));
    for (let k = 0; k < 4; k++) await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, true, true, true]);
    expect(s.usages.map(u => u.used)).toEqual(reported);
    expect(s.steps).toEqual([]);
  });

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
    await s.seed(600, () => chinese(100), measured(600, 1.2));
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
    await s.seed(16_000, () => chinese(200), measured(16_000, 0.4));
    for (let k = 0; k < 4; k++) await s.say(`<话${k}>`);
    expect(s.outcomes).toEqual(Array(4).fill('replied'));
    expect(has(s.requests[3], '<话0>')).toBe(true);
  });

  it('原样再发还不收：裁短了答，这一轮结束就压', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, refuse: refuseNth(1, 2) });
    // 实占约 6400，够压缩线 22560 的四分之一
    await s.seed(16_000, () => chinese(200), measured(16_000, 0.4));
    await s.say('在吗');
    expect(s.outcomes).toEqual(['replied']);
    expect(s.steps).toEqual(['start', 'done']);
  });

  it('裁短了才收下的：用量里的预算照旧是整份的，随后的压缩照平时的篇幅写摘要', async () => {
    const s = await boot({ window: 32_768, output: 8192, price: CHINESE, refuse: refuseNth(1, 2) });
    await s.seed(20_000, () => chinese(200), measured(20_000, 0.4));
    await s.say('在吗');
    expect(s.usages[0]).toMatchObject({ trimmed: true, tokenBudget: 24_064 });
    // 压缩线 24064 的十六分之十五，它的一成
    expect(s.summaries.map(summary => summary.budget)).toEqual([2256]);
  });

  it('裁到三分之一才收下、头部带着很长的摘要：摘要按平时的额度截，不跟着裁短的份再缩', async () => {
    const s = await boot({ window: 32_768, output: 8192 });
    await s.host.memory.use.saveMetadata('summary', SESSION, { summary: `【目标】${chinese(6000)}` });
    await s.seed(8000, () => chinese(200));
    s.refuseNext(3);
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
      refuse: refuseNth(1, 2),
    });
    await s.seed(20_000, () => chinese(200), measured(20_000, 0.4));
    await s.say('在吗');
    await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([false, true]);
    expect(s.requests.map(request => request.maxTokens)).toEqual([6144, 8192]);
  });

  it('整份照比值放得下、照估算放不下：裁短了才收下的那一轮只量过一截，之后各轮照旧发整份', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: CHINESE,
      summary: { compressAt: 0 },
      refuse: refuseNth(2, 3),
    });
    // 窗口留给输入的是 24576
    await s.seed(40_000, () => chinese(200), measured(40_000, 0.4));
    for (let k = 0; k < 5; k++) await s.say('在吗');
    expect(s.requests.map(request => has(request, '<旧0>'))).toEqual([true, false, true, true, true]);
  });

  it('裁短时丢掉的是早先密的那段：整份仍照先前量过的疏密算，再来一段长的，直接裁、不会又被拒', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: text => estimateTextTokens(text) * (text.includes('<密>') ? 2.2 : text.includes('<平>') ? 1 : 0.3),
      summary: { compressAt: 0 },
    });
    await s.seed(18_000, i => (i < 26 ? `<密>${chinese(200)}` : chinese(200)));
    await s.say('在吗');
    const before = s.refused();
    s.refuseNext(2);
    await s.say('在吗');
    expect(has(s.requests[1], '<旧0>'), '裁短了才收下').toBe(false);
    await s.say(`<平>${chinese(3300)}`);
    expect(s.outcomes).toEqual(['replied', 'replied', 'replied']);
    expect(s.refused()).toBe(before + 2);
  });

  it.each<[number, string, ChatResponse[]]>([
    [2, '只答一句', []],
    [3, '只答一句', []],
    [2, '还调了一次工具', [callTool(PROBE)]],
    [2, '答了很长一段', [{ content: chinese(2000) }]],
  ])('最近几句比早先的密、不按用量压缩，接连 %d 次不收、那一轮%s：下一轮起早先的话都在', async (odds, _name, replies) => {
    let next: ChatResponse[] = [];
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.45 },
      summary: { compressAt: 0 },
      decide: () => next.shift() ?? { content: '好' },
    });
    // 中文实占约 14000、日志约 4500；裁剪预算 24064
    await s.seed(35_000, () => chinese(200), measured(35_000, 0.4));
    for (let k = 0; k < 6; k++) await s.say(ROW.repeat(24));
    const before = s.refused();
    s.refuseNext(odds);
    next = [...replies];
    await s.say('在吗');
    expect(has(s.requests.at(-1)!, '<旧0>'), '裁短了才收下').toBe(false);
    for (let k = 0; k < 4; k++) {
      await s.say('在吗');
      expect(has(s.requests.at(-1)!, '<旧0>'), `之后第 ${k + 1} 轮`).toBe(true);
    }
    expect(s.refused()).toBe(before + odds);
  });

  it('早先是中文、贴进一段日志真的放不下，不按用量压缩：只有那一轮先被拒，之后直接裁', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      price: { cjk: 0.6, other: 0.45 },
      summary: { compressAt: 0 },
    });
    // 实占约 14000，贴的约 13000；照估算只有约 8000
    await s.seed(35_000, () => chinese(200), measured(35_000, 0.4));
    await s.say(ROW.repeat(420));
    expect(s.refused()).toBe(2);
    for (let k = 0; k < 20; k++) await s.say('在吗');
    expect(s.outcomes).toEqual(Array(21).fill('replied'));
    expect(s.refused()).toBe(2);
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
      refuse: refuseNth(2, 3),
    });
    await s.seed(70_000, () => chinese(200), measured(70_000, 0.4));
    for (let k = 0; k < 3; k++) await s.say('在吗');
    const kept = s.requests.map(({ messages }) => messages.filter(m => String(m.content).includes('<旧')).length);
    expect(kept[1]).toBeLessThan(kept[0]);
    expect(kept[2]).toBeGreaterThan(kept[1]);
  });

  it('裁到四分之三还放不下工具定义：消息照样留 1024，上一轮说的话还在', async () => {
    const s = await boot({
      window: 32_768,
      output: 8192,
      summary: { compressAt: 0 },
      toolDescription: 'word '.repeat(6200),
      refuse: refuseNth(2, 3),
    });
    // 工具定义估算约 8900，整份约 10900，它的四分之三约 8200
    await s.seed(2000, () => 'word '.repeat(60));
    for (let k = 0; k < 2; k++) await s.say(`<话${k}>`);
    expect([has(s.requests[1], '<旧0>'), has(s.requests[1], '<话0>')]).toEqual([false, true]);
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
    await s.seed(165_000, () => chinese(400), measured(165_000, 0.41));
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
    await s.seed(15_000, () => ROW.repeat(10), measured(16_000, 1.2));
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
    await s.seed(12_000, () => chinese(200), measured(12_000, 0.4));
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
  await s.seed(100, () => '在', measured(27_000, 0.95));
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
