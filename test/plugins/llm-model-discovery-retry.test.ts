import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { doctor } from '../../packages/api-doctor/src/index.js';
import { LLMCapabilities, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type PluginDefinition, provide, services } from '../../packages/core/src/index.js';
import doctorPlugin from '../../packages/plugin-doctor/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pageHost } from '../fixtures/page-host.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 启动时取模型列表临时失败（连不上、超时、读到一半断开、429、5xx）：插件照常激活，隔 2、4、8 秒这样翻倍、至多隔 60 秒在后台再取，
// 取到就登记、停止再取。一个模型都没有期间在 WebUI 发一条提示，写明原因与接下来会怎样，取到时撤回；日志只在启动时记一条 warn，
// 再取时照旧取不到的不记。再取时遇到别的失败（密钥或地址不对、不是模型列表、列表是空的）就停下：记一条 warn、提示改成要人处理。
// 停用、重载时随激活中止，不留定时器，不再发请求。
//
// fetch 用替身，不发真实请求；setTimeout 用假时钟，退避由用例推。提示收在 webui-server 的真实登记表里（page-host），不监听端口
// ════════════════════════════════════════════════════════════

type Answer = () => Response | Promise<Response>;

const refused: Answer = () => {
  throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') });
};
const status = (code: number) => () => new Response('no luck', { status: code });
const TRANSIENT: Array<{ failure: string; answer: Answer; reason: string }> = [
  { failure: '连不上', answer: refused, reason: 'ECONNREFUSED' },
  {
    failure: '超时',
    answer: () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
    reason: 'aborted due to timeout',
  },
  {
    failure: '读到一半断开',
    answer: () =>
      new Response(new ReadableStream({ start: controller => controller.error(new TypeError('terminated')) })),
    reason: 'terminated',
  },
  { failure: '429', answer: status(429), reason: 'HTTP 429' },
  { failure: '500', answer: status(500), reason: 'HTTP 500' },
  { failure: '503', answer: status(503), reason: 'HTTP 503' },
];

const cases: Array<{ name: string; plugin: PluginDefinition; config: Record<string, unknown> }> = [
  { name: 'llm-ollama', plugin: llmOllama, config: { baseUrl: 'http://127.0.0.1:11434' } },
  { name: 'llm-openai', plugin: llmOpenai, config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' } },
  { name: 'llm-deepseek', plugin: deepseek, config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' } },
];

const listed =
  (...ids: string[]): Answer =>
  () =>
    Response.json({ data: ids.map(id => ({ id })), models: ids.map(name => ({ name })) });

const cleanups: Array<() => unknown> = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 让只等应答与微任务的工作做完：应答都在内存里，几轮宏任务足够 */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await macrotask();
}

/**
 * 登记被测插件，另有一个必需 llm 的插件（没有模型时停在 pending）。world.list 是模型列表端点现在的应答；world.show 是
 * Ollama 能力探测现在的应答，按模型答，缺省是最小可用的对话能力
 */
async function start(
  { plugin, config }: { plugin: PluginDefinition; config: Record<string, unknown> },
  list: Answer,
  show: (model: string) => ReturnType<Answer> = () => Response.json({ capabilities: ['completion'] }),
) {
  const world = {
    list,
    show,
    /** 取过几次列表 */
    asked: 0,
    /** 探测过能力的模型 */
    probed: [] as string[],
  };
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/api/show')) {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      world.probed.push(model);
      return world.show(model);
    }
    world.asked++;
    const res = await world.list();
    init?.signal?.throwIfAborted();
    return res;
  });
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => void (entry.level === 'warn' && warns.push(entry.message)));
  const app = new App({ logger: new DefaultLogger('app', 'info', hub) });
  cleanups.push(() => app.stop().catch(() => {}));
  provideEvents(app);
  await registerNetwork(app);
  const pages = pageHost();
  cleanups.push(pages.dispose);
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  const user = definePlugin({ name: 'needs-llm', uses: { llm }, apply() {} });
  await app.plugins.register(user);
  await app.plugins.register(plugin, config);
  await pluginsSettled(app);
  const models = (): LLMModel[] =>
    app
      .bind({ services })
      .services.use.all(llm)
      .map(e => e.instance);
  return Object.assign(world, {
    app,
    warns,
    models,
    ids: () => models().map(m => m.id),
    state: () => app.plugins.getPlugin(plugin.name)?.state,
    /** 必需 llm 的那个插件的状态 */
    userState: () => app.plugins.getPlugin(user.name)?.state,
    notices: () =>
      pages.notices().map(n => ({ title: renderIn(n.title, 'zh-CN'), detail: renderIn(n.detail, 'zh-CN') })),
    /** 过 ms 毫秒，到点的再取做完 */
    async pass(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    },
  });
}

describe('启动时取模型列表临时失败：插件照常激活、发提示说实情，再取到时登记、撤回提示', () => {
  it.each(cases.flatMap(c => TRANSIENT.map(t => ({ ...c, ...t }))))('$name / $failure', async c => {
    const world = await start(c, c.answer);

    expect(world.state()).toBe('active');
    expect(world.ids()).toEqual([]);
    expect(world.userState()).toBe('pending');
    expect(world.notices()).toEqual([
      { title: '还没取到模型列表', detail: expect.stringMatching(/^插件会在后台再取，取到就能用。原因：/) },
    ]);
    expect(world.notices()[0].detail).toContain(c.reason);
    expect(world.warns).toHaveLength(1);
    expect(world.warns[0]).toContain(c.reason);

    world.list = listed('m-1', 'm-2');
    await world.pass(2_000);
    expect(world.ids()).toEqual(['m-1', 'm-2']);
    expect(world.userState()).toBe('active');
    expect(world.notices()).toEqual([]);
    expect(world.warns).toHaveLength(1);

    const { asked } = world;
    await world.pass(600_000);
    expect(world.asked, '取到之后不再取').toBe(asked);
  });
});

it.each(
  cases.flatMap(c => [401, 403, 404].map(code => ({ ...c, code }))),
)('$name / 启动时回 $code：当场转 error、写明原因，不在后台再取', async c => {
  const world = await start(c, status(c.code));

  expect(world.state()).toBe('error');
  expect(summarizeError(world.app.plugins.getPlugin(c.plugin.name)?.failure)).toContain(`HTTP ${c.code}`);
  await world.pass(600_000);
  expect(world.asked).toBe(1);
  expect(world.notices()).toEqual([]);
});

describe.each(cases)('$name 后台再取', c => {
  it('一直取不到：间隔翻倍、至多 60 秒，日志不再添，提示写最近一次的原因', async () => {
    const world = await start(c, refused);
    world.list = status(503);

    const waits: number[] = [];
    let waited = 0;
    for (let asked = world.asked, i = 0; i < 300 && waits.length < 8; i++) {
      await world.pass(1_000);
      waited++;
      if (world.asked === asked) continue;
      expect(world.asked).toBe(asked + 1);
      asked = world.asked;
      waits.push(waited);
      waited = 0;
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60, 60]);
    expect(world.warns).toHaveLength(1);
    expect(world.notices()).toHaveLength(1);
    expect(world.notices()[0].detail).toContain('HTTP 503');
  });

  it.each([
    { outcome: '回 401', answer: status(401), reason: 'HTTP 401' },
    { outcome: '不是模型列表', answer: () => Response.json({ error: 'nope' }), reason: '响应不是模型列表' },
    { outcome: '列表是空的', answer: listed(), reason: '未发现任何可用模型' },
  ])('再取时$outcome：停下，记一条 warn，提示改成按原因处理', async ({ answer, reason }) => {
    const world = await start(c, refused);
    world.list = answer;
    await world.pass(2_000);

    expect(world.state()).toBe('active');
    expect(world.notices()).toEqual([
      { title: '还没取到模型列表', detail: expect.stringMatching(/^不再自动取，按原因处理后重载本插件。原因：/) },
    ]);
    expect(world.notices()[0].detail).toContain(reason);
    expect(world.warns).toHaveLength(2);
    expect(world.warns[1]).toContain(reason);
    const { asked } = world;
    await world.pass(600_000);
    expect(world.asked).toBe(asked);
  });

  it('等着再取时停用：不留定时器，不再取，提示随之撤下', async () => {
    const world = await start(c, refused);
    expect(vi.getTimerCount()).toBe(1);
    await world.app.plugins.disable(c.plugin.name);

    expect(vi.getTimerCount()).toBe(0);
    expect(world.notices()).toEqual([]);
    world.list = listed('m-1');
    await world.pass(600_000);
    expect(world.asked).toBe(1);
    expect(world.ids()).toEqual([]);
  });

  it('再取途中停用：取回的列表不登记，不记 warn，不再取', async () => {
    const world = await start(c, refused);
    let release = () => {};
    world.list = () => new Promise(resolve => (release = () => resolve(listed('m-1')() as Response)));
    await world.pass(2_000);
    expect(world.asked).toBe(2);
    await world.app.plugins.disable(c.plugin.name);
    release();
    await world.pass(600_000);

    expect(world.ids()).toEqual([]);
    expect(world.asked).toBe(2);
    expect(world.warns).toHaveLength(1);
  });

  it('等着再取时重载：由新的一次激活接着取，旧的不再取', async () => {
    const world = await start(c, refused);
    await world.app.plugins.reload(c.plugin.name);
    await pluginsSettled(world.app);
    expect(world.asked).toBe(2);
    expect(world.notices()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    world.list = listed('m-1');
    await world.pass(2_000);
    expect(world.asked).toBe(3);
    expect(world.ids()).toEqual(['m-1']);
    expect(world.notices()).toEqual([]);
  });

  it('配了 customModels：先登记它们、不发提示，再取到时补上发现的模型', async () => {
    const world = await start({ ...c, config: { ...c.config, customModels: 'mine' } }, refused);
    expect(world.ids()).toEqual(['mine']);
    expect(world.userState()).toBe('active');
    expect(world.notices()).toEqual([]);

    world.list = listed('m-1');
    await world.pass(2_000);
    expect(world.ids().sort()).toEqual(['m-1', 'mine']);
    expect(world.warns).toHaveLength(1);
  });

  it('配了 customModels、回的是 404：先登记它们，不在后台再取', async () => {
    const world = await start({ ...c, config: { ...c.config, customModels: 'mine' } }, status(404));
    expect(world.ids()).toEqual(['mine']);
    await world.pass(600_000);
    expect(world.asked).toBe(1);
  });
});

it.each(cases)('$name 没取到期间，诊断报告里每个实例有一项错误写明原因；取到之后那几项不在了', async c => {
  const world = await start(c, refused);
  await world.app.plugins.register(c.plugin, c.config, `${c.plugin.name}:second`);
  const builder = { action: () => builder };
  world.app.bind({ provide }).provide.use(commands, { command: () => builder } as never);
  await world.app.plugins.register(doctorPlugin);
  const report = async () => {
    const { checks } = await world.app.bind({ services }).services.use.get(doctor)!.runChecks();
    return checks
      .filter(check => check.id.startsWith('llm.model-list'))
      .map(({ level, message, detail }) => [level, renderIn(message, 'zh-CN'), renderIn(detail, 'zh-CN')]);
  };
  const missing = [
    'error',
    '还没取到模型列表',
    expect.stringMatching(/^插件会在后台再取，取到就能用。原因：.*ECONNREFUSED/),
  ];
  expect(await report()).toEqual([missing, missing]);

  world.list = listed('m-1');
  await world.pass(2_000);
  expect(await report()).toEqual([]);
});

it('llm-ollama 再取到的都不是对话模型：停下，提示点名这些模型', async () => {
  const world = await start(cases[0], refused, () => Response.json({ capabilities: ['embedding'] }));
  world.list = listed('nomic');
  await world.pass(2_000);

  expect(world.ids()).toEqual([]);
  expect(world.notices()[0].detail).toMatch(/^不再自动取，按原因处理后重载本插件。原因：.*没有可用的对话模型：nomic/);
});

describe('llm-ollama 启动时连不上，customModels 按默认能力登记：连上之后按探测到的能力改正', () => {
  const OLLAMA = { plugin: llmOllama, config: { baseUrl: 'http://127.0.0.1:11434', customModels: 'plain, embed' } };
  const capabilities = (model: string) =>
    Response.json({ capabilities: model === 'embed' ? ['embedding'] : ['completion', 'thinking'] });

  it('不会用工具的就地改成不带工具，非对话模型撤下；探测到了的，之后的刷新不再探测', async () => {
    const world = await start(OLLAMA, refused, refused);
    expect(world.ids()).toEqual(['plain', 'embed']);
    const [plain] = world.models();
    expect(plain.capabilities).toContain(LLMCapabilities.ToolCalling);

    world.list = listed('plain');
    world.show = capabilities;
    await world.pass(2_000);
    expect(world.ids()).toEqual(['plain']);
    expect(world.models()[0]).toBe(plain);
    expect(plain.capabilities).toEqual([LLMCapabilities.Chat, LLMCapabilities.Thinking, LLMCapabilities.Streaming]);
    expect(plain.thinking).toBeDefined();

    world.probed = [];
    expect(await plain.refresh?.()).toEqual({ added: [], removed: [], total: 1 });
    expect(world.probed).toEqual(['embed']);
  });

  it('列表取到了、能力还连不上的：照旧按默认能力留着，只为它们接着在后台再探测；其间手动刷新也探测，不算新增', async () => {
    const world = await start(OLLAMA, refused, refused);
    world.list = listed('plain', 'embed');
    await world.pass(2_000);
    expect(world.ids()).toEqual(['plain', 'embed']);
    const [plain] = world.models();
    expect(plain.capabilities).toContain(LLMCapabilities.ToolCalling);

    world.show = model => (model === 'embed' ? refused() : capabilities(model));
    expect(await plain.refresh?.()).toEqual({ added: [], removed: [], total: 2 });
    expect(plain.capabilities).not.toContain(LLMCapabilities.ToolCalling);

    const { asked, warns } = world;
    const warned = warns.length;
    await world.pass(4_000 + 8_000);
    world.show = capabilities;
    world.probed = [];
    await world.pass(16_000);
    expect(world.ids()).toEqual(['plain']);
    await world.pass(600_000);
    expect(world.probed, '都探测到之后停下').toEqual(['embed']);
    expect(world.asked, '列表取到了就不再取').toBe(asked);
    expect(warns, '再探测时照旧没问到的不再告警').toHaveLength(warned);
  });

  it('再取时列表回 404（反代不转发它）：照样补探测，之后停下', async () => {
    const world = await start(OLLAMA, refused, refused);
    world.list = status(404);
    world.show = capabilities;
    await world.pass(2_000);
    expect(world.ids()).toEqual(['plain']);
    expect(world.models()[0].capabilities).not.toContain(LLMCapabilities.ToolCalling);
    const { asked } = world;
    await world.pass(600_000);
    expect(world.asked).toBe(asked);
  });

  it('列表一直回 404、能力还连不上的：不因为列表停下，接着在后台探测，连上就改正', async () => {
    const world = await start(OLLAMA, status(404), status(502));
    expect(world.ids()).toEqual(['plain', 'embed']);
    await world.pass(2_000);
    world.show = capabilities;
    await world.pass(4_000);
    expect(world.ids()).toEqual(['plain']);
    expect(world.models()[0].capabilities).not.toContain(LLMCapabilities.ToolCalling);
    expect(world.asked, '404 的列表不再取').toBe(1);
    expect(world.warns[1], '停下时写明列表没取到的原因').toContain('HTTP 404');
  });

  it('能力都探测到了、列表还是临时取不到的：接着取列表，取到时补上发现的模型', async () => {
    const world = await start(OLLAMA, refused, refused);
    world.show = capabilities;
    await world.pass(2_000);
    expect(world.ids()).toEqual(['plain']);
    world.list = listed('plain', 'found');
    await world.pass(4_000);
    expect(world.ids()).toEqual(['plain', 'found']);
  });

  it('手动刷新时新来的模型能力没问到：先按默认能力登记，在后台接着探测、改正', async () => {
    const world = await start(OLLAMA, listed('plain'), capabilities);
    world.list = listed('plain', 'found');
    world.show = model => (model === 'found' ? refused() : capabilities(model));
    expect(await world.models()[0].refresh?.()).toEqual({ added: ['found'], removed: [], total: 2 });
    expect(world.models()[1].capabilities).toContain(LLMCapabilities.ToolCalling);
    world.show = capabilities;
    await world.pass(2_000);
    expect(world.models()[1].capabilities).toContain(LLMCapabilities.Thinking);
    expect(world.models()[1].capabilities).not.toContain(LLMCapabilities.ToolCalling);
  });
});

describe('llm-ollama 关着模型发现、比 Aalis 晚启动：customModels 先按默认能力登记，连上之后按探测到的改正', () => {
  const config = { baseUrl: 'http://127.0.0.1:11434', discoverModels: false, customModels: 'plain, viewer' };
  const OLLAMA = { plugin: llmOllama, config };
  const capabilities = (model: string) =>
    Response.json({ capabilities: model === 'viewer' ? ['completion', 'vision'] : ['completion', 'tools'] });

  const brokenBody = () =>
    new Response(new ReadableStream({ start: body => body.error(new TypeError('terminated')) }), { status: 503 });

  it.each([
    ...TRANSIENT,
    { failure: '503，正文已经断了', answer: brokenBody, reason: 'HTTP 503' },
  ])('$failure：记一条告警说在后台再取，只再探测还没探测到的，都探测到就停；不取列表', async ({ answer, reason }) => {
    const world = await start(OLLAMA, refused, model => (model === 'viewer' ? answer() : capabilities(model)));
    const [plain, viewer] = world.models();
    expect(viewer.capabilities).not.toContain(LLMCapabilities.Vision);
    expect(world.warns).toEqual([expect.stringContaining(reason)]);
    expect(world.warns[0]).toContain('在后台再取');

    world.show = capabilities;
    world.probed = [];
    await world.pass(2_000);
    expect(viewer.capabilities).toEqual([LLMCapabilities.Chat, LLMCapabilities.Vision, LLMCapabilities.Streaming]);
    expect(world.models()).toEqual([plain, viewer]);
    await world.pass(600_000);
    expect(world.probed).toEqual(['viewer']);
    expect(world.asked).toBe(0);
    expect(world.notices()).toEqual([]);
  });

  it.each([
    { outcome: '没有这个模型', answer: status(404) },
    { outcome: '没报能力', answer: () => Response.json({}) },
    { outcome: '不是 JSON', answer: () => new Response('<html>') },
  ])('答了、但$outcome：按默认能力登记，不告警、不在后台再取', async ({ answer }) => {
    const world = await start(OLLAMA, refused, answer);
    expect(world.models()[0].capabilities).toContain(LLMCapabilities.ToolCalling);
    await world.pass(600_000);
    expect(world.probed).toEqual(['plain', 'viewer']);
    expect(world.warns).toEqual([]);
  });

  it('能力手写了的：照手写的登记，不探测；都手写了时不告警、不在后台再取', async () => {
    const world = await start(
      { plugin: llmOllama, config: { ...config, modelCapabilities: 'plain: chat\nviewer: chat, vision' } },
      refused,
      status(502),
    );
    expect(world.models().map(m => m.capabilities)).toEqual([
      [LLMCapabilities.Chat],
      [LLMCapabilities.Chat, LLMCapabilities.Vision],
    ]);
    expect(world.probed).toEqual([]);
    expect(world.warns).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('只有一部分手写了能力：没写的没问到时照样再探测，手写的不跟着探测', async () => {
    const world = await start(
      { plugin: llmOllama, config: { ...config, modelCapabilities: 'viewer: chat, vision' } },
      refused,
      refused,
    );
    world.show = capabilities;
    await world.pass(2_000);
    expect(world.probed).toEqual(['plain', 'plain']);
    expect(world.models()[1].capabilities).toEqual([LLMCapabilities.Chat, LLMCapabilities.Vision]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('连上之后发现都不是对话模型：条目留着，停下，告警点名它们', async () => {
    const world = await start(OLLAMA, refused, refused);
    world.show = () => Response.json({ capabilities: ['embedding'] });
    await world.pass(2_000);
    expect(world.ids()).toEqual(['plain', 'viewer']);
    expect(world.warns[1]).toContain('没有可用的对话模型：plain, viewer');
    world.probed = [];
    await world.pass(600_000);
    expect(world.probed).toEqual([]);
  });

  it('等着再探测时停用：不留定时器，不再探测', async () => {
    const world = await start(OLLAMA, refused, refused);
    expect(vi.getTimerCount()).toBe(1);
    await world.app.plugins.disable(llmOllama.name);
    expect(vi.getTimerCount()).toBe(0);
    world.probed = [];
    await world.pass(600_000);
    expect(world.probed).toEqual([]);
  });
});
