import { afterEach, describe, expect, it } from 'vitest';
import {
  agent as agentService,
  type PromptContributionView,
  type TokenUsageEvent,
} from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatResponse,
  estimateMsgTokens,
  estimateTextTokens,
} from '../../packages/api-llm/src/index.js';
import { compressionDue, compressionLine, memory } from '../../packages/api-memory/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { stoppedNote } from '../../packages/plugin-agent/src/helpers.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import { type Message, prepareLLMMessages, WellKnownKinds } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 硬裁剪（按 token 的那一维）：发出的列表分头部（历史之前的系统消息，如人设、技能、摘要）、历史与
// 本轮三段。整份请求放得下就一条不丢；放不下时历史按单位成段丢，切点落在工具调用组中间时整组丢。消息仍放不下时只动本轮追加的
// （截短较早的过长工具结果、缩推理、压成摘要，最后一组不动）。仍超时历史接着按单位丢。历史
// 丢完仍超才缩、删注入的 system 块（会改开头）；头部大到剩下的不到一个单位时先缩它们，再丢历史。最后手段截短最后一组里过长的结果、
// 缩它的推理，请求不超窗。本轮的输入一条不删。
// 跨轮的缓存前缀（真的服务商插件）的用例在 agent-history-cache-prefix。
// 模型窗口 4096、输出上限 1024。消息预算未触及下限时，消息和工具共用 2560。没有工具时单位 640。
// 注入块的额度按 memoryTokenBudget 0.25 算得 1024，单条工具结果的上限按 toolResultMaxRatio 缺省的 0.15 算得 614。
// 各条消息的正文以尖括号记号开头，后面按要的大小补 x。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-trim';
const PROBE = 'zz_trim_probe';
const BUDGET = 2560;
const messageBudget = (u: TokenUsageEvent) => u.tokenBudget - u.breakdown.toolDefs;
/** 历史的时间戳从一小时前起 */
const T0 = Date.now() - 3_600_000;

/** 正文：记号后面补 pad 个 x */
const body = (marker: string, pad = 0) => (pad ? `${marker} ${'x'.repeat(pad)}` : marker);
/** 纯文本消息本身占 4 个 token，其余按每 3.5 个 ASCII 字符一个 token 填满。 */
const asciiBody = (tokens: number) => 'x'.repeat(Math.floor((tokens - 4) * 3.5));
const user = (marker: string, pad = 0): Message => ({ role: 'user', content: body(marker, pad) });
const reply = (marker: string, pad = 0): Message => ({ role: 'assistant', content: body(marker, pad) });
/** 一组工具调用：调用之后接各个结果 */
const group = (id: string, results: string[]): Message[] => [
  {
    role: 'assistant',
    content: '',
    toolCalls: results.map((_, i) => ({
      id: `${id}-${i}`,
      type: 'function' as const,
      function: { name: PROBE, arguments: '{}' },
    })),
  },
  ...results.map((content, i): Message => ({ role: 'tool', toolCallId: `${id}-${i}`, content })),
];
/** 请求里的一条：带记号的取记号，工具调用组写 call / result，其余写角色 */
const mark = (m: Message) =>
  m.toolCalls?.length
    ? 'call'
    : m.role === 'tool'
      ? 'result'
      : ((typeof m.content === 'string' && m.content.match(/<[^<>\s]+>/)?.[0]) ?? m.role);
/** 请求里 system 以外的各条 */
const turnShape = (request: ChatModelRequest) => request.messages.filter(m => m.role !== 'system').map(mark);
/** 请求的估算（与 agent 同一口径） */
const estimated = (request: ChatModelRequest) => request.messages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
/** 一次并行调 n 个探针的回复，调用 id 按第 k 次调用区分 */
const parallel = (n: number, k: number): ChatResponse => ({
  content: null,
  toolCalls: Array.from({ length: n }, (_, i) => ({
    id: `p${k}-${i}`,
    type: 'function' as const,
    function: { name: PROBE, arguments: '{}' },
  })),
});
const settle = () => new Promise(resolve => setImmediate(resolve));

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(
  decide: (request: ChatModelRequest, n: number) => ChatResponse = (_r, n) => ({ content: `<答${n}>` }),
  maxOutputTokens = 1024,
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel(decide, 4096, maxOutputTokens);
  await app.plugins.register(stepModelPlugin(model));
  // 这里数的是裁剪的预算：取全文的工具的定义不算进来
  await app.plugins.register(toolsPlugin, { toolSwitches: { background_output: 'off' } });
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test', memoryTokenBudget: 0.25 });
  expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('active');
  const host = app.bind({ agent: agentService, tools, memory, contributions, events, hooks });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', event => void usages.push(event));
  return {
    host,
    model,
    usages,
    say: (content: string, sessionId = SESSION) =>
      host.agent.use.handleMessage({ content, sessionId, platform: 'webui', userId: 'console' }),
    /** 这个会话的一条宿主通知（这一轮的输入是通知块） */
    notice: (content: string) =>
      host.agent.use.handleMessage({
        content,
        sessionId: SESSION,
        platform: 'webui',
        source: 'bg:1',
        hostNotice: { kind: 'background', id: '1' },
      }),
    /** 往这个会话的历史里按先后写几条 */
    seed: async (messages: Message[]) => {
      for (const [i, message] of messages.entries()) {
        await host.memory.use.saveMessage(SESSION, { ...message, timestamp: T0 + i });
      }
    },
    /** 登记探针工具 */
    tool: (handler: () => Promise<string>, description = '探针') =>
      host.tools.use.register({
        definition: {
          type: 'function',
          function: { name: PROBE, description, parameters: { type: 'object', properties: {} } },
        },
        handler,
        policy: { level: 0, confirm: false },
      }),
    /** 一块落在头部 system 区末尾的注入块（同摘要的锚位） */
    headBlock: (text: string) =>
      host.contributions.use.contribute('agent:prompt', { id: 'zz-head', anchor: 'context', build: () => text }),
    /** 一块落在历史之后的本轮材料（同档案、召回的锚位），按这一轮的输入给 */
    turnBlock: (build: (view: PromptContributionView) => string) =>
      host.contributions.use.contribute('agent:prompt', { id: 'zz-turn', anchor: 'turn-context', build }),
  };
}

/** 十条历史，一问一答，每条约 150 */
const TEN = Array.from({ length: 5 }, (_, i) => [user(`<问${i + 1}>`, 500), reply(`<答${i + 1}>`, 500)]).flat();

describe('本轮的输入一条不删', () => {
  it('开轮的与插进来的：排着的两条一起开轮、工具里又插进一条，超预算时三条都在，插进来那条之前的最后一组工具调用也不截短', async () => {
    const s = await boot((_r, n) => (n === 2 ? callTool(PROBE) : { content: `<答${n}>` }));
    await s.seed(TEN);
    const entered = deferred();
    const release = deferred();
    const output = body('<结果>', 2100);
    s.tool(async () => {
      entered.resolve();
      await release.promise;
      return output;
    });
    // 甲那一轮唯一一次调用期间到的乙、丙排到下一轮一起开轮；那一轮停在工具里时丁到达，插进下一次调用
    const held = s.model.hold(1);
    const a = s.say('<甲>');
    await held.entered;
    const b = s.say(body('<乙>', 1400));
    const c = s.say(body('<丙>', 1400));
    await settle();
    held.release();
    await entered.promise;
    const d = s.say(body('<丁>', 1400));
    await settle();
    release.resolve();
    await Promise.all([a, b, c, d]);

    // 第三次调用：乙、丙、丁各约 400，连同约 640 的工具组与历史超过预算；历史按单位丢掉一段即回到预算内
    expect(s.model.requests).toHaveLength(3);
    const third = s.model.requests[2];
    expect(turnShape(third).slice(-5)).toEqual(['<乙>', '<丙>', 'call', 'result', '<丁>']);
    expect(turnShape(third)).not.toContain('<问1>');
    expect(third.messages.find(m => m.role === 'tool')?.content).toBe(output);
  });

  it('宿主通知那一轮的通知块是这一轮的输入：调用工具之后超预算，它不缩', async () => {
    const s = await boot((_r, n) => (n === 1 ? callTool(PROBE) : { content: '<答>' }));
    s.tool(async () => 'x'.repeat(2100));
    const notice = '通'.repeat(1300);
    await s.host.agent.use.handleMessage({
      content: notice,
      sessionId: SESSION,
      platform: 'webui',
      source: 'bg:1',
      hostNotice: { kind: 'background', id: '1' },
    });

    // 通知块约 1960，超过注入块的额度 1024；第二次调用带着工具结果超过预算
    expect(s.model.requests).toHaveLength(2);
    const block = s.model.requests[1].messages.find(m => m.metadata?.injector === 'host-notice');
    expect(block?.content).toBe(`[宿主通知]\n${notice}`);
  });
});

describe('用量事件的总预算包含工具定义', () => {
  it('工具定义占用较多时，总用量没到压缩线就不触发自动压缩', async () => {
    const s = await boot();
    s.tool(async () => '结果', 'x'.repeat(2100));
    await s.say(asciiBody(1210));
    const [event] = s.usages;
    expect(event.trimmed).toBe(false);
    const line = compressionLine(event, 0.8);
    expect(line).toBe((BUDGET * 15) / 16);
    expect(event.untrimmedHistory).toBeGreaterThanOrEqual(line / 2);
    expect(event.used).toBeGreaterThanOrEqual(line - event.breakdown.toolDefs);
    expect(event.used).toBeLessThan(line);
    expect(compressionDue({ ...event, compressible: event.untrimmedHistory }, { compressAt: 0.8 })).toBe(false);
  });

  it('消息预算未触及下限时，相同输入下工具定义大小影响历史切点，事件总预算不变', async () => {
    const usages: TokenUsageEvent[] = [];
    for (const [size, first] of [
      [100, '<问1>'],
      [2100, '<答1>'],
    ] as const) {
      const s = await boot();
      s.tool(async () => '结果', 'x'.repeat(size));
      // 工具说明较长时只需丢一个单位。第一条历史的估算量大于消息预算的四分之一，小于总预算的四分之一。
      await s.seed([user('<问1>', 1780), reply('<答1>', 2850)]);
      await s.say(body('<问>', 1400));
      expect(turnShape(s.model.requests[0])[0]).toBe(first);
      usages.push(s.usages[0]);
    }
    expect(usages[0].breakdown.toolDefs).toBeLessThan(usages[1].breakdown.toolDefs);
    expect(usages.map(u => u.tokenBudget)).toEqual([BUDGET, BUDGET]);
  });
});

describe('先丢历史，头部的注入块不缩；头部大到剩下的不到一个单位时先缩它', () => {
  it.each([
    [9400, 4100],
    [12200, 1000],
  ])('工具说明占 %i 字符时，丢掉历史能放下就回答本轮问题', async (size, pad) => {
    const s = await boot();
    s.tool(async () => '结果', 'x'.repeat(size));
    const sent: string[] = [];
    s.host.events.use.on('outbound:message', msg => void sent.push(msg.content));
    await s.say('<当前问题>', 'empty');
    await s.seed([user('<旧问题>', pad)]);
    await s.host.events.use.emit('token:request', { sessionId: SESSION });
    await s.say('<当前问题>');
    expect(sent).toEqual(['<答1>', '<答2>']);
    expect(turnShape(s.model.requests[1])).toEqual(['<当前问题>']);
    expect(s.model.requests[0].tools?.map(t => t.function.name)).toContain(PROBE);
    expect(s.model.requests[1].tools).toEqual(s.model.requests[0].tools);
    expect(s.usages.map(u => [messageBudget(u), u.trimmed])).toEqual([
      [1024, false],
      [1024, true],
      [1024, true],
    ]);
    expect(s.usages[1].breakdown.history).toBe(0);
  });

  it('丢掉六条历史后，延续提示和工具定义能给输出留一个 token 才加提示，否则照常回答', async () => {
    const s = await boot();
    s.tool(async () => '结果');
    await s.seed(TEN.slice(0, 6));
    const sent: string[] = [];
    s.host.events.use.on('outbound:message', m => void sent.push(m.content));
    let size = 3000;
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      data.messages.at(-1)!.content = asciiBody(size);
      await next();
    });

    await s.say('测量余量');
    const [first] = s.model.requests;
    const hint = first.messages.at(-1)!;
    expect(hint.content).toMatch(/^\[系统提示\] 由于上下文长度限制/);
    size += first.maxTokens! - 1;
    await s.say('恰好放下提示');
    size++;
    await s.say('放不下提示');

    expect(sent).toEqual(['<答1>', '<答2>', '<答3>']);
    const [, fits, tight] = s.model.requests;
    expect(fits.messages.at(-1)).toEqual(hint);
    expect(fits.maxTokens).toBe(1);
    expect(tight.messages.at(-1)?.content).toBe(asciiBody(size));
    expect(tight.maxTokens).toBe(estimateMsgTokens(hint));
  });

  it('实报是估算的一半：估算超过窗口、实际放得下的，照样加延续提示', async () => {
    const s = await boot();
    await s.seed(TEN.with(-1, { ...TEN.at(-1)!, metadata: { promptRatio: 0.5 } }));
    await s.say(asciiBody(5000));
    const [request] = s.model.requests;
    expect(estimated(request)).toBeGreaterThan(4096);
    expect(request.messages.at(-1)!.content).toMatch(/^\[系统提示\] 由于上下文长度限制/);
  });

  it('用户引用延续提示时，大幅裁剪后仍要加一份系统提示', async () => {
    const s = await boot();
    await s.seed(TEN);
    await s.say('长'.repeat(1900));
    const hint = s.model.requests[0].messages.at(-1)!;
    expect(hint.content).toMatch(/^\[系统提示\] 由于上下文长度限制/);
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      data.messages.push({ role: 'user', content: hint.content });
      await next();
    });
    await s.say('长'.repeat(1900));
    expect(s.model.requests[1].messages.slice(-2)).toEqual([{ role: 'user', content: hint.content }, hint]);
  });

  it('快照和回合内各次调用按钩子筛选后的工具扣预算', async () => {
    const s = await boot((_r, n) => (n === 1 ? callTool(PROBE) : { content: '答' }));
    s.tool(async () => '结果');
    await s.seed([user('<历史>', 4100)]);
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      if (data.dryRun) data.tools = [];
      else if (s.model.requests.length) {
        const [tool] = data.tools;
        data.tools = [{ ...tool, function: { ...tool.function, description: 'x'.repeat(9400) } }];
      }
      await next();
    });
    await s.host.events.use.emit('token:request', { sessionId: SESSION });
    await s.say('<问>');
    const cost = estimateTextTokens(JSON.stringify(s.model.requests[0].tools));
    expect(s.model.requests[1].tools?.[0].function.description).toHaveLength(9400);
    expect(s.usages.map(messageBudget)).toEqual([BUDGET, BUDGET - cost, 1024]);
    expect(s.model.requests.map(turnShape)).toEqual([
      ['<历史>', '<问>'],
      ['<问>', 'call', 'result'],
    ]);
  });

  it('输入和工具恰好占满窗口时，代理丢掉历史给输出留位置', async () => {
    const s = await boot();
    s.tool(async () => '结果', 'x'.repeat(11500));
    await s.seed([user('<历史>')]);
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      const [head, past, input] = data.messages;
      const room =
        4096 - estimateTextTokens(JSON.stringify(data.tools)) - estimateMsgTokens(head) - estimateMsgTokens(past);
      input.content = asciiBody(room);
      await next();
    });
    await s.say('<问>');
    expect(s.model.requests).toHaveLength(1);
    expect(turnShape(s.model.requests[0])).toEqual(['user']);
    expect(s.usages[0].trimmed).toBe(true);
    expect(s.usages[0].used + s.usages[0].maxTokens).toBe(4096);
  });

  it('模型的输出上限与窗口一样大：回复至多占窗口的四分之一，历史照样留得下，用量与请求报的是同一个数', async () => {
    const s = await boot(undefined, 4096);
    await s.seed(TEN.slice(0, 6));
    await s.say('<问末>');
    expect(turnShape(s.model.requests[0])).toContain('<答1>');
    expect(s.model.requests[0].maxTokens).toBe(1024);
    expect(s.usages[0]).toMatchObject({ maxTokens: 1024, trimmed: false });
  });

  it('历史超出时按单位成段丢，摘要一类的头部块原样发出', async () => {
    const s = await boot();
    const head = '摘'.repeat(700);
    s.headBlock(head);
    await s.seed(TEN);
    await s.say('<问末>');

    // 头部约 1480，历史可用 2560 − 1480 − 640 = 440；十条历史约 1530，超出约 1090，丢两个单位（1280）：丢到第九条为止
    const [request] = s.model.requests;
    expect(request.messages.filter(m => m.content === head)).toHaveLength(1);
    expect(turnShape(request)).toEqual(['<答5>', '<问末>']);
  });

  it('本轮超过一个单位：按单位丢过之后仍超，历史接着丢到回到预算内，头部块照样不缩', async () => {
    const s = await boot();
    const head = '摘'.repeat(610);
    s.headBlock(head);
    await s.seed(TEN);
    await s.say(body('<问末>', 3920));

    // 本轮约 1130：丢两个单位后还差约 80，最后一条历史随之丢掉
    const [request] = s.model.requests;
    expect(request.messages.filter(m => m.content === head)).toHaveLength(1);
    expect(turnShape(request)).toEqual(['<问末>']);
  });

  it.each([
    ['按估算', 1, 1300, 1200, 500],
    ['实报是估算的一半：额度按实报的，留下的多一倍', 0.5, 3000, 3400, 1100],
  ])('头部大到剩下的不到一个单位：先按额度缩注入块再丢历史，上一句还在。%s', async (_name, ratio, size, pad, kept) => {
    const s = await boot();
    s.headBlock('摘'.repeat(size));
    await s.seed(TEN.with(-1, { ...TEN.at(-1)!, metadata: { promptRatio: ratio } }));
    await s.say(body('<问末>', pad));

    // 注入块按额度 1024 缩：头部块缩到一半左右，不是每条最少的 200 字；空出来的地方留给历史
    const [request] = s.model.requests;
    expect(turnShape(request).slice(-2)).toEqual(['<答5>', '<问末>']);
    const block = request.messages.find(m => typeof m.content === 'string' && m.content.startsWith('摘'));
    expect(block?.content).toContain('[内容已缩减]');
    const length = String(block?.content).indexOf('\n');
    expect(length).toBeGreaterThan(kept);
    expect(length).toBeLessThan(kept * 1.4);
  });

  it('头部大到剩下的不到一个单位，缩完注入块就放得下：历史一条不丢，上一轮丢掉过的也带回来', async () => {
    const s = await boot();
    s.headBlock('摘'.repeat(1300));
    await s.seed(TEN.slice(-4));
    s.host.hooks.use.middleware('agent:llm:before', async ({ messages }, next) => {
      if (!s.model.requests.length) messages.at(-1)!.content = asciiBody(1000);
      await next();
    });
    await s.say('<问6>');
    await s.say('<问末>');

    const [long, short] = s.model.requests;
    expect(turnShape(long)).not.toContain('<问4>');
    expect(turnShape(short)).toEqual([...TEN.slice(-4).map(mark), '<问6>', '<答1>', '<问末>']);
    expect(s.usages.map(u => u.trimmed)).toEqual([true, true]);
  });

  it('先缩过注入块、历史丢完还放不下：接着从最靠前的删起，留下的不再缩一遍', async () => {
    const s = await boot();
    s.headBlock('摘'.repeat(1300));
    await s.seed(TEN);
    // 四块各约 290，不到 200 字的不缩：缩过之后注入块合计仍超出额度 1024
    s.host.hooks.use.middleware('agent:llm:before', async ({ messages }, next) => {
      const short: Message = { role: 'system', content: '短'.repeat(190), metadata: { injector: 'zz/short' } };
      messages.splice(1, 0, short, short, short, short);
      await next();
    });
    await s.say(asciiBody(1200));

    const { messages } = s.model.requests[0];
    expect(messages.filter(m => m.content?.startsWith('短')).length).toBeLessThan(4);
    // 按额度与缩之前合计的比，留约 430 字；再缩一遍剩约 240 字
    const block = messages.find(m => m.content?.startsWith('摘'));
    expect(block?.content?.length).toBeGreaterThan(400);
  });

  it('头部同样大、还没有历史：照旧先截短这一轮较早的工具结果，头部块原样发出', async () => {
    const s = await boot((_r, n) => (n <= 2 ? callTool(PROBE, {}, `call-${n}`) : { content: '<答>' }));
    let runs = 0;
    s.tool(async () => body('<结果>', runs++ ? 500 : 1650));
    const head = '摘'.repeat(1010);
    s.headBlock(head);
    await s.say('<问>');

    // 头部约 1950，剩下约 610。第三次调用带着约 500 与约 170 的两组，截短前一组就放得下
    expect(s.model.requests).toHaveLength(3);
    const { messages } = s.model.requests[2];
    expect(messages.filter(m => m.content === head)).toHaveLength(1);
    expect(messages.find(m => m.role === 'tool')?.content).toContain('[工具输出已截断]');
  });

  it('历史全丢了还放不下这句话：不发请求，写明原因', async () => {
    const s = await boot();
    const sent: string[] = [];
    s.host.events.use.on('outbound:message', msg => void sent.push(msg.content));
    await s.seed(TEN);
    await s.say(asciiBody(4200));
    expect(s.model.requests).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('4096');
  });
});

it('切点落在工具调用组中间：组首连同组里剩下的结果一起丢，不截短、不压成摘要', async () => {
  const s = await boot();
  // 历史约 1970：问一约 60、调用约 30、两个结果各约 900、之后三条约 80。本轮约 600，合计超过预算；历史可用约 1490，丢一个单位
  // （640），累计在第一个结果处达到
  await s.seed([
    user('<问1>', 175),
    ...group('h', [body('<结果1>', 3150), body('<结果2>', 3150)]),
    reply('<答1>'),
    user('<问2>', 175),
    reply('<答2>'),
  ]);
  await s.say(body('<问3>', 2100));

  expect(turnShape(s.model.requests[0])).toEqual(['<答1>', '<问2>', '<答2>', '<问3>']);
});

it('本轮较早的过长工具结果照旧截短，最后一组与历史里的工具结果不动', async () => {
  const s = await boot((_r, n) => (n <= 3 ? callTool(PROBE, {}, `call-${n}`) : { content: '<答>' }));
  s.tool(async () => body('<结果>', 2000));
  const old = body('<旧结果>', 1500);
  await s.seed([user('<问1>'), ...group('h', [old]), reply('<答1>')]);
  await s.say('<问2>');

  // 历史约 490，没超出历史可用；第四次调用带着三组各约 610 的工具调用，超过预算，截短本轮第一组的结果即回到预算内
  expect(s.model.requests).toHaveLength(4);
  const results = s.model.requests[3].messages.filter(m => m.role === 'tool').map(m => m.content);
  expect(results).toHaveLength(4);
  expect(results[0]).toBe(old);
  expect(results[1]).toContain('[工具输出已截断]');
  expect(results.slice(2)).toEqual([body('<结果>', 2000), body('<结果>', 2000)]);
});

it('整份请求放得下时历史一条不丢：历史占到预算的四分之三以上也一样', async () => {
  const s = await boot();
  await s.seed([...TEN, user('<问6>', 500), reply('<答6>', 500)]);
  await s.say('<问末>');

  // 头部约 430，十二条历史约 1840，本轮约 10，合计约 2280
  expect(turnShape(s.model.requests[0])[0]).toBe('<问1>');
  expect(s.usages[0].trimmed).toBe(false);
  expect(s.usages[0].breakdown.history).toBeGreaterThan((BUDGET * 3) / 4 - 430);
});

it('整份请求恰好占满预算时不丢，多一个 token 才丢', async () => {
  const s = await boot();
  await s.seed(TEN);
  let over = 0;
  s.host.hooks.use.middleware('agent:llm:before', async ({ messages }, next) => {
    const rest = messages.slice(0, -1).reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    messages.at(-1)!.content = asciiBody(BUDGET - rest + over);
    await next();
  });
  await s.say('<问>');
  over = 1;
  await s.say('<问>');
  expect(s.usages.map(u => u.trimmed)).toEqual([false, true]);
  expect(estimated(s.model.requests[0])).toBe(BUDGET);
  expect(turnShape(s.model.requests[0])[0]).toBe('<问1>');
  expect(turnShape(s.model.requests[1])[0]).not.toBe('<问1>');
});

describe('放不下时，切点只由头部与历史定', () => {
  it.each([
    [12, 610, 4100],
    [10_800, 240, 700],
  ])('工具说明占 %i 字符时，按预算四分之一向上取整，首条历史的 %i 个 token 不够一个单位', async (size, tokens, pad) => {
    const s = await boot();
    s.tool(async () => '结果', 'x'.repeat(size));
    await s.seed([user('<首条>'), reply('<次条>', pad)]);
    // 首条只含 ASCII，固定其估算量，不受历史时间标注长度影响。
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      data.messages[1].content = asciiBody(tokens);
      await next();
    });
    await s.say(body('<问>', 1400));
    expect(turnShape(s.model.requests[0])).toEqual(['<问>']);
  });

  it('不看本轮多大：本轮材料一轮大一轮小，三轮都从同一条起，用量都报经过了硬裁剪', async () => {
    const s = await boot();
    // 本轮材料落在历史之后：第二轮约 690，其余两轮约 400
    s.turnBlock(view => 'x'.repeat(view.inputs[0]?.message.content === '<问末2>' ? 2400 : 1400));
    await s.seed([...TEN, user('<问6>', 500), reply('<答6>', 500)]);
    for (const k of [1, 2, 3]) await s.say(`<问末${k}>`);

    // 十二条历史约 1840，可用 2560 − 430 − 640 = 1490，超出不到一个单位：丢到累计达到 640 的那一条（第五条）
    expect(s.model.requests.map(request => turnShape(request)[0])).toEqual(['<答3>', '<答3>', '<答3>']);
    expect(s.usages.map(usage => usage.trimmed)).toEqual([true, true, true]);
  });

  it.each([
    [4100, false],
    [4400, true],
  ] as const)('历史只有停下标记、头部填充 %i 字符时：带着本轮材料放得下就留着，放不下才丢', async (pad, trimmed) => {
    const s = await boot();
    await s.seed([stoppedNote(undefined, 'previous-turn')]);
    s.headBlock(body('<摘要>', pad));
    s.turnBlock(view => (view.dryRun ? '' : body('<材料>', 2500)));
    await s.host.events.use.emit('token:request', { sessionId: SESSION });
    await s.say('问');
    const [request] = s.model.requests;
    const marks = request.messages.map(mark);
    expect(marks).toContain('<摘要>');
    expect(marks).toContain('<材料>');
    const stop = request.messages.findIndex(m => m.kind === WellKnownKinds.TurnStopped);
    if (trimmed) expect(stop).toBe(-1);
    else expect(stop).toBeGreaterThan(marks.indexOf('<摘要>'));
    // 快照不带本轮材料，两种都放得下
    expect(s.usages.map(u => u.trimmed)).toEqual([false, trimmed]);
  });

  it('调用前的钩子把对话放在历史之前时，头部也在对话处结束', async () => {
    const s = await boot();
    await s.seed(TEN);
    s.host.hooks.use.middleware('agent:llm:before', async ({ messages }, next) => {
      messages.splice(messages.map(mark).indexOf('<问1>'), 0, user('<示例>', 2400));
      await next();
    });
    await s.say('<问末>');

    // 头部约 430、示例约 690、十条历史约 1530，超出预算。历史可用 1490，超出不到一个单位；示例算进头部的话要丢两个单位
    expect(turnShape(s.model.requests[0]).slice(0, 2)).toEqual(['<示例>', '<答3>']);
  });

  it.each([
    ['投递失败的记录', WellKnownKinds.OutboundDeliveryFailed],
    ['没有种类的', undefined],
  ])('历史开头是一条属于历史的 system 消息（%s）：它算历史、不算头部，可用量不因它少算', async (_name, kind) => {
    const s = await boot();
    await s.seed([{ role: 'system', kind, content: body('<旧记录>', 1400) }, ...TEN]);
    await s.say(body('<问末>', 1400));

    // 头部只有系统提示，可用 1490；历史约 1930，超出约 440，丢一个单位：这条记录、问一与答一
    expect(turnShape(s.model.requests[0])[0]).toBe('<问2>');
  });

  it('工具循环里本轮持续超过一个单位：历史接着丢也按单位丢，相邻两次调用的开头一致', async () => {
    const s = await boot((_r, n) => (n <= 2 ? parallel(2, n) : { content: '<答>' }));
    let runs = 0;
    s.tool(async () => body('<结果>', runs++ < 2 ? 1600 : 1800));
    await s.seed(TEN);
    await s.say('<问末>');

    // 十条历史约 1530，没超出可用量。第二次调用带着约 1040 的一组，超出约 330；第三次调用前一组截短、压成摘要（约 90），带着约
    // 1160 的一组，超出约 530：都丢一个单位，切在同一条
    expect(s.model.requests).toHaveLength(3);
    const [, second, third] = s.model.requests.map(turnShape);
    expect(second[0]).toBe('<答3>');
    expect(third[0]).toBe('<答3>');
  });
});

describe('接在末尾的 system 块', () => {
  it.each([
    ['zz/touched', '末尾（如刚碰到的目录里的指令）', undefined],
    ['system-other', '末尾（同这一轮的说明）', undefined],
    ['system-other', '中间', '<收尾>'],
  ])('一轮中间由钩子接上的一大块 %s，在%s：照注入的块截短，这一轮照样答完', async (injector, _where, after) => {
    const s = await boot((_r, n) => (n === 1 ? callTool(PROBE) : { content: '<答>' }));
    s.tool(async () => 'ok');
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      if (data.messages.at(-1)?.role === 'tool') {
        data.messages.push({ role: 'system', content: '令'.repeat(3000), metadata: { injector } });
        if (after) data.messages.push({ role: 'system', content: after, metadata: { injector: 'zz/after' } });
      }
      await next();
    });
    await s.say('<问>');

    expect(s.model.requests).toHaveLength(2);
    const block = s.model.requests[1].messages.find(m => m.content?.startsWith('令'));
    expect(block?.content).toMatch(/^令+\n\.\.\. \[内容已缩减\]$/);
  });

  it('格式重试的反馈：头部的注入块照截，几次重试的各条反馈一字不动', async () => {
    const s = await boot();
    s.headBlock('摘'.repeat(1300));
    s.host.hooks.use.middleware('agent:reply:before', async (data, next) => {
      const { attempt = 0 } = data;
      if (attempt < 2) {
        const retryFeedback = `${attempt}${'改'.repeat(300)}`;
        Object.assign(data, { rejection: '不合格', retryFeedback, maxRetries: 2 });
      }
      await next();
    });
    await s.say('<问>');

    expect(s.model.requests).toHaveLength(3);
    const { messages } = s.model.requests[2];
    expect(messages.slice(-4).map(m => m.content)).toEqual([
      '<答1>',
      `0${'改'.repeat(300)}`,
      '<答2>',
      `1${'改'.repeat(300)}`,
    ]);
    expect(messages.find(m => m.content?.startsWith('摘'))?.content).toContain('[内容已缩减]');
  });
});

describe('缩推理、压成摘要与继续提示只看本轮', () => {
  it.each([98, 99])('工具结果的扩展汉字前有 %i 个字符时，摘要保留能放下的完整字符', async pad => {
    const s = await boot((_r, n) => (n <= 5 ? callTool(PROBE, {}, `id${n}`) : { content: '答' }));
    const prefix = 'x'.repeat(pad);
    s.tool(async () => `${prefix}𠮷${'y'.repeat(1398)}`);
    await s.say('<问>');
    const summary = prepareLLMMessages(s.model.requests.at(-1)!.messages).find(m =>
      m.content?.startsWith('[历史工具调用]'),
    );
    expect(summary?.content).toBe(`[历史工具调用] ${PROBE} → ${prefix}${pad === 98 ? '𠮷' : ''}...`);
  });

  it.each([
    [750, 1],
    [950, 2],
  ])('历史填充 %i 字符时保留历史推理和工具组，较早的调用压成 %i 组摘要，最后一组推理不动', async (pad, count) => {
    const thought = (n: number) => `<想${n}> ${'q'.repeat(1400)}`;
    const s = await boot((_r, n) =>
      n <= 3 ? { ...callTool(PROBE, {}, `call-${n}`), reasoningContent: thought(n) } : { content: '<答>' },
    );
    s.tool(async () => body('<结果>', 1400));
    const old = `<旧想> ${'r'.repeat(700)}`;
    const [call, result] = group('h', ['<旧结果>']);
    await s.seed([user('<问1>'), { ...call, reasoningContent: old }, result, reply('<答1>', pad)]);
    await s.say('<问2>');

    // 第四次调用带三组工具结果，缩短前两组推理后按扣除工具定义的预算逐组压成摘要。
    expect(s.model.requests).toHaveLength(4);
    const fourth = s.model.requests[3];
    expect(turnShape(fourth).slice(0, 4)).toEqual(['<问1>', 'call', 'result', '<答1>']);
    expect(fourth.messages.filter(m => m.content?.startsWith('[历史工具调用]'))).toHaveLength(count);
    const thoughts = fourth.messages.flatMap(m => (m.reasoningContent ? [m.reasoningContent] : []));
    expect(thoughts).toHaveLength(4 - count);
    expect(thoughts[0]).toBe(old);
    if (count === 1) expect(thoughts[1]).toContain('[推理内容已缩减]');
    expect(thoughts.at(-1)).toBe(thought(3));
  });

  it('删得多时的继续提示紧跟在本轮最后一条输入之后：宿主通知那一轮在通知块之后', async () => {
    const s = await boot();
    s.headBlock('摘'.repeat(900));
    await s.seed(TEN);
    await s.notice(body('<通知>', 3000));

    // 头部约 1780、通知约 880：十条历史全丢，仍超预算，注入块按额度缩；删了十条，加继续提示
    const [request] = s.model.requests;
    const at = request.messages.findIndex(m => m.metadata?.injector === 'host-notice');
    expect(at).toBeGreaterThan(0);
    expect(request.messages[at + 1]?.content).toMatch(/^\[系统提示\] 由于上下文长度限制/);
  });

  it('宿主通知那一轮，通知块后面还有别的 system 块（待交付提示一类）：继续提示仍紧跟在通知块之后', async () => {
    const s = await boot();
    s.headBlock('摘'.repeat(900));
    await s.seed(TEN);
    // 请求前追加在末尾的一块，同待交付提示在末条不是 user 消息时的放法
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      data.messages.push({ role: 'system', content: '<待交付>', metadata: { injector: 'zz-tail' } });
      await next();
    });
    await s.notice(body('<通知>', 3000));

    const [request] = s.model.requests;
    const at = request.messages.findIndex(m => m.metadata?.injector === 'host-notice');
    expect(at).toBeGreaterThan(0);
    expect(request.messages[at + 1]?.content).toMatch(/^\[系统提示\] 由于上下文长度限制/);
    expect(request.messages[at + 2]?.content).toBe('<待交付>');
  });
});

it('memoryTokenBudget 是占模型窗口的比例：默认 0.03，可设 0 到 1（写成 token 数的校验不过）', () => {
  const field = (agentPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).memoryTokenBudget;
  expect(field).toMatchObject({ type: 'number', default: 0.03, min: 0, max: 1 });
});

it('promptBuildTimeoutMs 可设 0 到定时器上限 2147483647，toolResultMaxRatio 与 trimThresholdRatio 可设 0 到 1，超出的配置表判无效', () => {
  const issues = (config: Record<string, unknown>) =>
    validateConfig(agentPlugin.configSchema, config).map(({ path, code }) => `${path} ${code}`);
  const keys = ['promptBuildTimeoutMs', 'toolResultMaxRatio', 'trimThresholdRatio'];
  expect(issues({ promptBuildTimeoutMs: 0, toolResultMaxRatio: 0, trimThresholdRatio: 0 })).toEqual([]);
  expect(issues({ promptBuildTimeoutMs: 2 ** 31 - 1, toolResultMaxRatio: 1, trimThresholdRatio: 1 })).toEqual([]);
  expect(issues({ promptBuildTimeoutMs: -1, toolResultMaxRatio: -0.01, trimThresholdRatio: -0.01 })).toEqual(
    keys.map(key => `${key} min`),
  );
  expect(issues({ promptBuildTimeoutMs: 2 ** 31, toolResultMaxRatio: 1.01, trimThresholdRatio: 1.01 })).toEqual(
    keys.map(key => `${key} max`),
  );
});

it('单条工具结果按估算的 token 截到窗口的 toolResultMaxRatio：中文每字按 1.5 token 算', async () => {
  const s = await boot((_r, n) => (n === 1 ? callTool(PROBE) : { content: '<答>' }));
  s.tool(async () => '汉'.repeat(1000));
  await s.say('<问>');

  const result = s.model.requests[1].messages.find(m => m.role === 'tool')!.content!;
  expect(result).toMatch(/^\[工具结果共 1000 字符，这里给了开头 \d+ 字符\]\n汉+$/);
  expect(estimateTextTokens(result)).toBeLessThanOrEqual(614);
  expect(estimateTextTokens(`汉${result}`)).toBeGreaterThan(614);
});

describe('最后一组本身超预算：最后手段才截短它', () => {
  it('并行的几个大结果：最后一组里过长的结果按同样的阈值截短，五个结果都在，请求回到预算内', async () => {
    const s = await boot((_r, n) => (n === 1 ? parallel(5, n) : { content: '<答>' }));
    s.tool(async () => body('<结果>', 2100));
    await s.say('<问>');

    // 五个结果各约 610，单这一组就超过预算
    expect(s.model.requests).toHaveLength(2);
    const second = s.model.requests[1];
    const results = second.messages.filter(m => m.role === 'tool');
    expect(results).toHaveLength(5);
    expect(results[0].content).toContain('[工具输出已截断]');
    expect(estimated(second)).toBeLessThanOrEqual(messageBudget(s.usages[1]));
  });

  it('这一组带很长的推理：最后手段缩它的推理（留 400 字），请求回到预算内', async () => {
    const s = await boot((_r, n) =>
      n === 1 ? { ...callTool(PROBE), reasoningContent: `<想> ${'q'.repeat(9000)}` } : { content: '<答>' },
    );
    s.tool(async () => 'ok');
    await s.say('<问>');

    expect(s.model.requests).toHaveLength(2);
    const second = s.model.requests[1];
    expect(second.messages.find(m => m.toolCalls?.length)?.reasoningContent).toContain('[推理内容已缩减]');
    expect(estimated(second)).toBeLessThanOrEqual(messageBudget(s.usages[1]));
  });
});
