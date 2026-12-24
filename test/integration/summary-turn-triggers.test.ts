import { afterEach, expect, it } from 'vitest';
import { agent, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import messageArchive from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 回合结束时的后台压缩，用量到不了压缩线时的触发：会话条数（含这一轮落库的最终回复）到了条数线，或这一轮经过了硬裁剪
// （可压缩部分按裁剪之前的历史算）。对话代理发出真实的用量事件，摘要插件据此在后台压缩。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const PROBE = 'zz_ctx_probe';
/** 预存的十条：各两千字、开头是序号，压完认得出归档的是哪几条 */
const SEEDS = Array.from({ length: 10 }, (_, i) => `${i}${'a'.repeat(1999)}`);

/** callsTool：第一次对话调用先调一次探针工具，之后都直接回复；historyLimit 是对话代理配置里的条数线 */
async function boot(contextLength: number, { systemPrompt = 'test bot', callsTool = false, historyLimit = 0 } = {}) {
  const { app, store } = hostedApp({ plugins: { [agentPlugin.name]: { systemPrompt, historyLimit } } });
  apps.push(app);
  await registerHubs(app);
  const recorder: ChatModelRequest[] = [];
  let replies = 0;
  let toolPending = callsTool;
  await app.plugins.register(
    createMockLLMPlugin({
      contextLength,
      recorder,
      responses: (request): ChatResponse => {
        if (request.purpose === '摘要') return { content: 'SUMMARY-OF-OLD' };
        if (!toolPending) return { content: `回答${++replies}` };
        toolPending = false;
        return {
          content: null,
          toolCalls: [{ id: 'call-1', type: 'function', function: { name: PROBE, arguments: '{}' } }],
        };
      },
    }),
  );
  if (callsTool) await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(messageArchive, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await registerFromDoc(app, store, agentPlugin);
  await app.plugins.register(memorySummary);
  await pluginsSettled(app);
  for (const plugin of [sessionManagerPlugin, agentPlugin, memorySummary]) {
    expect(app.plugins.getPlugin(plugin.name)?.state, `${plugin.name} 未激活`).toBe('active');
  }
  const host = app.bind({ agent, events, memory, sessionManager, tools });
  if (callsTool) {
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
    });
  }
  const statuses: string[] = [];
  host.events.use.on('session:step', info => void statuses.push(info.status));
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', event => void usages.push(event));
  const ask = (sessionId: string, content: string) =>
    host.agent.use.handleMessage({ content, sessionId, platform: 'webui', userId: 'u1' });
  const summaries = () => recorder.filter(r => r.purpose === '摘要').length;
  const active = async (sessionId: string) =>
    (await host.memory.use.getHistory(sessionId, Infinity)).map(m => String(m.content));
  /** 预存十条两千字的历史：估算约 5800 token */
  const seedLong = async (sessionId: string) => {
    for (let i = 0; i < 10; i++) {
      await host.memory.use.saveMessage(sessionId, {
        role: i % 2 ? 'assistant' : 'user',
        content: SEEDS[i],
        timestamp: 1000 + i,
      });
    }
  };
  return { host, recorder, statuses, usages, ask, summaries, active, seedLong };
}

/** 一次模型请求里各条消息的正文 */
const textsOf = (request: ChatModelRequest | undefined) => (request?.messages ?? []).map(m => String(m.content ?? ''));

/** 压过一次之后的活跃历史正文：预存的从最早起至少归档了一条，没压进的按原来的顺序排在最前，分隔标记在最后 */
function expectEarliestArchived(texts: string[]) {
  const left = texts.filter(text => SEEDS.includes(text));
  expect(left.length, '最早的至少归档一条').toBeLessThan(SEEDS.length);
  expect(texts.slice(0, left.length), '没压进的按原来的顺序排在最前').toEqual(SEEDS.slice(SEEDS.length - left.length));
  expect(texts.at(-1)).toBe('对话已压缩');
}

it('条数线：回合结束时会话条数（含落库的最终回复）到线就全量压缩，下一轮读之前已压完；用量远不到压缩线', async () => {
  const { recorder, statuses, usages, ask, summaries, active } = await boot(100_000, { historyLimit: 4 });
  const SESSION = 'zz-ctx-count';

  // 第一轮读进 1 条、落库回复后 2 条；第二轮读进 3 条、落库回复后 4 条，到线
  await ask(SESSION, '第一问');
  expect(summaries()).toBe(0);
  await ask(SESSION, '第二问');
  expect(usages.map(u => u.historyMessages)).toEqual([1, 3]);
  expect(usages.at(-1)).toMatchObject({ trimmed: false });
  expect(usages.at(-1)?.usageRatio).toBeLessThan(0.1);
  await expect.poll(() => statuses).toEqual(['start', 'done']);
  expect(await active(SESSION)).toEqual(['对话已压缩']);
  const summarized = textsOf(recorder.find(r => r.purpose === '摘要')).join('\n');
  for (const text of ['第一问', '回答1', '第二问', '回答2']) expect(summarized).toContain(text);

  // 第三轮读进分隔标记与这一问，最早的消息都在摘要里，分隔标记不算条数；压完不再触发
  await ask(SESSION, '第三问');
  await new Promise<void>(r => setTimeout(r, 20));
  expect(usages.at(-1)?.historyMessages).toBe(1);
  expect(summaries()).toBe(1);
  const texts = textsOf(recorder.at(-1));
  expect(texts.some(text => text.includes('SUMMARY-OF-OLD'))).toBe(true);
  expect(texts.some(text => text.includes('第三问'))).toBe(true);
});

// 下面三条：窗口 4096、最大输出 1024，裁剪预算 2560，低于 0.8 × 4096，有效阈值就是裁剪预算
it('没有工具、压缩线乘窗口高于裁剪预算：入口估算超过裁剪预算的那一轮带 trimmed，结束时从最早的压起', async () => {
  const { statuses, usages, ask, active, seedLong } = await boot(4096);
  const SESSION = 'zz-ctx-trimmed';
  await seedLong(SESSION);

  await ask(SESSION, '在吗');

  const last = usages.at(-1);
  expect(last).toMatchObject({ trimmed: true, tokenBudget: 2560, turnId: expect.any(String) });
  expect(last?.used, '裁剪之后的用量到不了裁剪预算').toBeLessThan(2560);
  expect(last?.untrimmedHistory, '可压缩部分够线的四分之一').toBeGreaterThanOrEqual(600);
  await expect.poll(() => statuses).toEqual(['start', 'done']);
  expectEarliestArchived(await active(SESSION));
});

it('首次调用被硬裁剪、之后调了一次工具：最后一次调用照样带 trimmed，回合结束时从最早的压起', async () => {
  const { statuses, usages, ask, active, seedLong } = await boot(4096, { callsTool: true });
  const SESSION = 'zz-ctx-trimmed-tool';
  await seedLong(SESSION);

  await ask(SESSION, '帮我查一下');

  expect(usages).toHaveLength(2);
  const last = usages[1];
  expect(last).toMatchObject({ trimmed: true, turnId: usages[0].turnId });
  expect(last.used, '最后一次调用自己没超裁剪预算').toBeLessThan(2560);
  await expect.poll(() => statuses).toEqual(['start', 'done']);
  expectEarliestArchived(await active(SESSION));
});

it('压不掉的部分超过裁剪预算：每轮都被硬裁剪，按裁剪之前的历史判可压缩部分，没装下的接着压，压到不够线的四分之一就不再触发', async () => {
  // 人设约 2860 token，单它就超过裁剪预算：裁剪之后发出的历史只剩当前这条消息；线是裁剪预算 2560 的十六分之十五
  const { statuses, usages, ask, summaries, seedLong } = await boot(4096, { systemPrompt: 'p'.repeat(10_000) });
  const SESSION = 'zz-ctx-heavy-system';
  await seedLong(SESSION);

  await ask(SESSION, '在吗');
  const first = usages.at(-1);
  expect(first?.trimmed).toBe(true);
  expect(first && first.breakdown.history + first.breakdown.toolResults, '发出的历史不够').toBeLessThan(600);
  expect(first?.untrimmedHistory, '裁剪之前的历史够').toBeGreaterThanOrEqual(600);
  await expect.poll(() => statuses).toEqual(['start', 'done']);

  // 一次请求装不下的留在活跃历史里：之后每轮结束时裁剪之前的历史还够线的四分之一就接着压，不够了就不再触发
  const done = () => statuses.filter(status => status === 'done').length;
  for (let round = 1; ; round++) {
    expect(round, '有限几轮之内压到不够').toBeLessThan(20);
    const compressed = summaries();
    await ask(SESSION, `第${round}问`);
    const usage = usages.at(-1);
    expect(usage?.trimmed).toBe(true);
    if ((usage?.untrimmedHistory ?? 0) >= 600) {
      await expect.poll(done).toBe(compressed + 1);
      continue;
    }
    await new Promise<void>(r => setTimeout(r, 20));
    expect(summaries()).toBe(compressed);
    expect(statuses.length).toBe(2 * compressed);
    break;
  }
  expect(summaries(), '没装下的接着压过').toBeGreaterThan(1);
});
