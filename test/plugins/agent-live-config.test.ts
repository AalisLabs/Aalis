import { afterEach, expect, it } from 'vitest';
import { agent as agentService, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { type App, hostConfig } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs, use } from '../fixtures/hubs.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// agent 的行为准则、注入内容的额度、提示词构建超时、工具结果比例与裁剪比例改了当场生效：agent 不重载，在跑的一轮不停、从头到尾
// 用开轮时的那一份，下一轮与独立的用量估算用新的。每个用例都在一轮的工具执行当中改。
// 模型窗口 8192、输出上限 1024：裁剪预算是 8192 乘裁剪比例再减 1536。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-live';
const PROBE = 'zz_live_probe';
const OLD = {
  systemPrompt: '<旧准则>',
  memoryTokenBudget: 0.25,
  promptBuildTimeoutMs: 10_000,
  toolResultMaxRatio: 0.1,
  trimThresholdRatio: 1,
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 每一轮先调一次探针、拿到结果就收尾的 agent；探针第一次执行时停住，直到 release */
async function boot() {
  const section = (given: Partial<typeof OLD>) => ({ ...defaultsFrom(agentPlugin.configSchema), ...OLD, ...given });
  const { app, store } = hostedApp({ plugins: { [agentPlugin.name]: section({}) } });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel((_request, n) => (n % 2 === 1 ? callTool(PROBE) : { content: '好' }), 8192);
  for (const plugin of [
    stepModelPlugin(model),
    memoryInMemoryPlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    toolsPlugin,
    messageArchivePlugin,
  ])
    await use(app, plugin);
  await registerFromDoc(app, store, agentPlugin);
  const host = app.bind({ agent: agentService, contributions, events, hostConfig, tools });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', usage => void usages.push(usage));
  const entered = deferred();
  const release = deferred();
  const contexts: ToolCallContext[] = [];
  host.tools.use.register({
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async (_args, context) => {
      contexts.push(context);
      entered.resolve();
      await release.promise;
      return 'x'.repeat(6000);
    },
  });
  const say = () => host.agent.use.handleMessage({ content: '在吗', sessionId: SESSION, platform: 'webui' });
  return {
    host,
    model,
    usages,
    contexts,
    say,
    /** 跑一轮，工具执行当中照 next 改配置，再把这一轮跑完 */
    changeDuringTurn: async (next: Partial<typeof OLD>) => {
      const turn = say();
      await entered.promise;
      const applied = await host.hostConfig.use.applyPluginConfig(agentPlugin.name, section(next));
      release.resolve();
      await turn;
      expect(applied).toMatchObject({ status: 'applied', changed: true, reloaded: false });
      expect(model.requests, '在跑的一轮没有停下').toHaveLength(2);
    },
  };
}

const text = (request: ChatModelRequest) => request.messages.map(m => m.content).join('\n');
/** 请求里最后一条工具结果约多少 token */
const resultTokens = (request: ChatModelRequest) =>
  estimateTextTokens(request.messages.findLast(m => m.role === 'tool')?.content ?? '');

it('行为准则、构建超时、工具结果比例与裁剪比例：这一轮之后的调用照旧，下一轮起用新的', async () => {
  const t = await boot();
  let builds = 0;
  // 头一次组装还没有料；之后每次要 60 毫秒才给出来：旧的超时等得到，新的等不到
  t.host.contributions.use.contribute('agent:prompt', {
    id: 'zz-slow',
    anchor: 'turn-context',
    build: async () => {
      if (++builds === 1) return null;
      await new Promise(resolve => setTimeout(resolve, 60));
      return '<慢块>';
    },
  });
  await t.changeDuringTurn({
    systemPrompt: '<新准则>',
    promptBuildTimeoutMs: 5,
    toolResultMaxRatio: 0.02,
    trimThresholdRatio: 0.5,
  });
  const [first, second] = t.model.requests;
  expect([text(first), text(second)].map(all => [all.includes('<旧准则>'), all.includes('<新准则>')])).toEqual([
    [true, false],
    [true, false],
  ]);
  expect(text(second)).toContain('<慢块>');
  expect(t.usages.map(({ tokenBudget }) => tokenBudget)).toEqual([6656, 6656]);
  expect(t.contexts[0].resultMaxTokens).toBe(819);
  expect(resultTokens(second)).toBeGreaterThan(700);
  expect(resultTokens(second)).toBeLessThanOrEqual(819);

  await t.say();
  const [third, fourth] = t.model.requests.slice(2);
  expect(text(third)).toContain('<新准则>');
  expect(text(third)).not.toContain('<旧准则>');
  expect(text(third) + text(fourth)).not.toContain('<慢块>');
  expect(t.usages.slice(2).map(({ tokenBudget }) => tokenBudget)).toEqual([2560, 2560]);
  expect(t.contexts[1].resultMaxTokens).toBe(163);
  expect(resultTokens(fourth)).toBeLessThanOrEqual(163);
});

it('注入内容的额度：整份请求放不下时，这一轮之后的调用照旧的额度缩，下一轮起照新的', async () => {
  const t = await boot();
  t.host.contributions.use.contribute('agent:prompt', {
    id: 'zz-head',
    anchor: 'context',
    build: () => `<块>${'y'.repeat(28_000)}`,
  });
  await t.changeDuringTurn({ memoryTokenBudget: 0.05 });
  await t.say();
  const blocks = t.model.requests.map(request =>
    estimateTextTokens(request.messages.find(m => m.content?.startsWith('<块>'))?.content ?? ''),
  );
  // 额度是窗口的 0.25（2048）与 0.05（409）；缩过的块末尾另有一句说明
  expect(blocks.map(tokens => Math.round(tokens / 1000))).toEqual([2, 2, 0, 0]);
  expect(blocks[2]).toBeGreaterThan(0);
});

it('独立的用量估算（token:request）用新的', async () => {
  const t = await boot();
  t.host.contributions.use.contribute('agent:prompt', {
    id: 'zz-head',
    anchor: 'context',
    build: () => 'y'.repeat(28_000),
  });
  t.host.contributions.use.contribute('agent:prompt', {
    id: 'zz-slow',
    anchor: 'turn-context',
    build: async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      return '<慢块>';
    },
  });
  const snapshot = async () => {
    const before = t.usages.length;
    await t.host.events.use.emit('token:request', { sessionId: SESSION });
    const [{ tokenBudget, breakdown }] = t.usages.slice(before);
    const of = (id: string) => Object.entries(breakdown.injectors ?? {}).find(([key]) => key.endsWith(id))?.[1] ?? 0;
    return { tokenBudget, persona: breakdown.persona, head: of('zz-head'), slow: of('zz-slow') };
  };
  const before = await snapshot();
  expect(before.tokenBudget).toBe(6656);
  expect(before.slow).toBeGreaterThan(0);

  await t.changeDuringTurn({
    systemPrompt: '新'.repeat(500),
    memoryTokenBudget: 0.05,
    promptBuildTimeoutMs: 5,
    trimThresholdRatio: 0.5,
  });
  const after = await snapshot();
  expect(after).toMatchObject({ tokenBudget: 2560, slow: 0 });
  expect(after.persona).toBeGreaterThan(before.persona);
  // 照新的额度（窗口的 0.05，即 409）缩了留着；照旧的额度缩不到放得下，整块会被去掉
  expect(after.head).toBeGreaterThan(0);
  expect(after.head).toBeLessThan(500);
});
