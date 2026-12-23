import { afterEach, describe, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition, services } from '../../packages/core/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { holdStep } from '../helpers/hold-step.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 模型发现失败（不可达、非 2xx、响应不是模型列表）不等于「远端没有模型」：
// - 启动时按未发现远端模型继续（customModels 照常注册），但要记一条 warn 并带上真实原因，不带堆栈。fetch
//   网络失败的消息固定是「fetch failed」，原因（拒绝连接、DNS、TLS）在 cause 上，只拼 message 就丢了。
// - 一个模型都没有（发现失败且没配 customModels，或已连接但列表为空）时实例转 error，错误信息写明原因；
//   插件不抛的话实例照常转 active，却什么都不提供。临时失败（连不上、超时、429、5xx）的除外：插件照常激活、在后台再取，
//   见 llm-model-discovery-retry.test.ts。Ollama 的模型都是非对话模型（如只装了嵌入模型）、一个都没注册时同理。
// - WebUI 触发的刷新要报错并保留已注册条目。按空列表处理会把自动发现的条目全部注销，路由还回成功。
// - 启动时发现失败后，注册结果那行日志不能再说「已连接」。
// - 关闭 discoverModels（网关不提供模型列表）时不发发现请求、不记 warn，只注册 customModels，也不提供刷新；
//   Ollama 照常经 /api/show 探测能力。
// - 响应是 200 但不是模型列表时写明「响应不是模型列表」并带上响应摘录（网关可能用 200 回错误说明），不是 JS 内部报错；
//   不是 JSON（如网关的门户页）时写明「响应不是 JSON」，摘录折成一行，不是 JSON.parse 带着换行的 SyntaxError。
// - baseUrl 声明 format: 'base-url'：不是 http 或 https 的完整地址、带用户名或密码、带查询串或片段时，读配置就抛配置错误，
//   不发请求：带凭据的 URL fetch 拒发，凭据还会出现在报错与条目名称（WebUI 的模型下拉）里；插件在 baseUrl 后面拼路径，带查询串
//   或片段时拼出来的地址是坏的。
//
// fetch 用替身，不发真实请求。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
});

type Mode =
  | 'ok'
  | 'empty'
  | 'brokenBody'
  | 'http500'
  | 'http404'
  | 'refused'
  | 'refusedBoth'
  | 'notList'
  | 'longNotList'
  | 'badItems'
  | 'html200'
  | 'duplicated';

/**
 * 发现端点按 mode 应答；Ollama 能力探测答 showCapabilities（默认是最小可用的对话能力）。refused 仿 undici 网络失败：
 * 消息固定、原因在 cause。refusedBoth 仿连 localhost 时两个地址族都被拒：cause 是消息为空的 AggregateError，原因在
 * 子错误上。empty 仿已连接但列表为空。notList 仿网关用 200 回错误说明，longNotList 同样但说明很长，badItems 仿列表项
 * 缺 id（Ollama 缺 name），html200 仿网关用 200 回多行的门户页，duplicated 仿列表里同一个 id 出现两次。
 * 与真实 fetch 一样先构造 Request：带凭据或解析不了的 URL 在这里就被拒绝。discoveryCalls 记发现请求（/models、
 * /api/tags）的次数，shown 记经 /api/show 探测过的模型
 */
function stubFetch(
  mode: Mode,
  showCapabilities = ['completion'],
): { mode: Mode; discoveryCalls: number; shown: string[] } {
  const state = { mode, discoveryCalls: 0, shown: [] as string[] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      new Request(u);
      if (u.endsWith('/api/show')) {
        state.shown.push((JSON.parse(String(init?.body)) as { model: string }).model);
        return Response.json({ capabilities: showCapabilities });
      }
      state.discoveryCalls++;
      if (state.mode === 'refused')
        throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') });
      if (state.mode === 'refusedBoth')
        throw new TypeError('fetch failed', {
          cause: new AggregateError([
            new Error('connect ECONNREFUSED ::1:9'),
            new Error('connect ECONNREFUSED 127.0.0.1:9'),
          ]),
        });
      if (state.mode === 'brokenBody') {
        const body = new ReadableStream({ start: controller => controller.error(new Error('读取中断')) });
        return new Response(body, { status: 503 });
      }
      if (state.mode === 'http500') return new Response('upstream down', { status: 500 });
      if (state.mode === 'http404') return new Response('no such route', { status: 404 });
      if (state.mode === 'empty') return Response.json(u.endsWith('/api/tags') ? { models: [] } : { data: [] });
      if (state.mode === 'notList') return Response.json({ error: { message: 'quota exceeded' } });
      if (state.mode === 'longNotList') return Response.json({ error: { message: 'x'.repeat(5_000) } });
      if (state.mode === 'html200')
        return new Response('<html>\r\n  <head><title>portal</title></head>\r\n</html>\r\n', { status: 200 });
      if (state.mode === 'duplicated')
        return Response.json({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o' }, { id: 'o3' }] });
      if (state.mode === 'badItems')
        return Response.json(
          u.endsWith('/api/tags') ? { models: [{ id: 'qwen3:8b' }] } : { data: [{ name: 'gpt-4o' }] },
        );
      return Response.json(u.endsWith('/api/tags') ? { models: [{ name: 'qwen3:8b' }] } : { data: [{ id: 'gpt-4o' }] });
    }),
  );
  return state;
}

async function world() {
  const hub = new LogHub();
  const warns: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  hub.onEntry(entry => {
    logs.push(entry.message);
    if (entry.level === 'warn') warns.push(entry.message);
    if (entry.level === 'error') errors.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'info', hub) });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  const modelIds = (): string[] =>
    app
      .bind({ services })
      .services.use.all(llm)
      .map(e => e.instance.id);
  return { app, warns, errors, logs, modelIds };
}

const STACK_FRAME = /\n\s+at /;

const OLLAMA = { baseUrl: 'http://127.0.0.1:11434' };
const GATEWAY = { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' };
const FAILURES = [
  { mode: 'http500' as const, reason: 'HTTP 500' },
  { mode: 'brokenBody' as const, reason: 'HTTP 503' },
  { mode: 'refused' as const, reason: 'ECONNREFUSED' },
  { mode: 'refusedBoth' as const, reason: 'connect ECONNREFUSED ::1:9; connect ECONNREFUSED 127.0.0.1:9' },
  { mode: 'notList' as const, reason: '响应不是模型列表' },
  { mode: 'html200' as const, reason: '响应不是 JSON' },
];

const startupCases: Array<{ name: string; plugin: PluginDefinition; config: Record<string, unknown> }> = [
  { name: 'llm-ollama', plugin: llmOllama, config: { ...OLLAMA, customModels: 'mine' } },
  { name: 'llm-openai', plugin: llmOpenai, config: { ...GATEWAY, customModels: 'mine' } },
  { name: 'llm-deepseek', plugin: deepseek, config: { ...GATEWAY, customModels: 'mine' } },
];

describe('启动时模型发现失败：记 warn 并带上原因，customModels 照常注册', () => {
  it.each(startupCases.flatMap(c => FAILURES.map(f => ({ ...c, ...f }))))('$name / $mode', async ({
    plugin,
    config,
    mode,
    reason,
  }) => {
    stubFetch(mode);
    const { app, warns, logs, modelIds } = await world();
    await app.plugins.register(plugin, config);

    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
    expect(warns, `应只有一条发现失败的 warn: ${JSON.stringify(warns)}`).toHaveLength(1);
    // 原因只出现一次：消息里内联过的 cause 不再由 logger 按因果链渲染一遍
    expect(
      warns.join('\n').split(reason).length - 1,
      `发现失败没有记下原因，或原因重复记了多遍，warn: ${JSON.stringify(warns)}`,
    ).toBe(1);
    expect(warns[0], '发现失败的 warn 不该带堆栈').not.toMatch(STACK_FRAME);
    const log = logs.join('\n');
    expect(log).not.toContain('已连接');
    expect(log).toContain('注册 customModels 里的 1 个 model entry');
    expect(modelIds()).toEqual(['mine']);
  });
});

const withoutCustom = startupCases.map(({ config: { customModels: _, ...config }, ...rest }) => ({
  ...rest,
  config,
}));

describe('没有可注册的模型：实例转 error，错误信息写明原因', () => {
  it.each(
    withoutCustom.flatMap(c => [
      { ...c, mode: 'http404' as const, reason: 'HTTP 404' },
      { ...c, mode: 'empty' as const, reason: '未发现任何可用模型' },
    ]),
  )('$name / $mode', async ({ plugin, config, mode, reason }) => {
    stubFetch(mode);
    const { app, warns, errors, logs } = await world();
    await app.plugins.register(plugin, config);
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure), '错误信息没有写明原因').toContain(reason);
    if (mode !== 'empty') {
      expect(logs.join('\n')).not.toContain('已连接');
      expect(summarizeError(instance?.failure), '发现失败却说已连接').not.toContain('已连接');
      // 修法写在原因之前：原因里可能带着一段响应体
      const fix = plugin === llmOllama ? '确认 Ollama 在运行、baseUrl 写对' : '检查 apiKey、baseUrl 与网络';
      expect(summarizeError(instance?.failure), '错误信息没有写怎么修').toMatch(
        new RegExp(`^取不到(?: Ollama 的)?模型列表，没有可注册的模型：${fix}`),
      );
    }
    expect(warns, `原因已在错误信息里，不该另记 warn: ${JSON.stringify(warns)}`).toEqual([]);
    expect(errors, `应只有一条激活失败日志: ${JSON.stringify(errors)}`).toHaveLength(1);
    expect(errors[0], '配置错误的日志不该带堆栈').not.toMatch(STACK_FRAME);
  });

  it.each([
    { name: '发现的模型都是非对话模型', config: OLLAMA, model: 'qwen3:8b' },
    {
      name: '关闭模型发现，customModels 都是非对话模型',
      config: { ...OLLAMA, customModels: 'mine', discoverModels: false },
      model: 'mine',
    },
  ])('llm-ollama / $name', async ({ config, model }) => {
    stubFetch('ok', ['embedding']);
    const { app, warns, errors } = await world();
    await app.plugins.register(llmOllama, config);
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(llmOllama.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure), '错误信息没有写明原因').toContain('没有可用的对话模型');
    expect(summarizeError(instance?.failure), '错误信息没有点名被跳过的模型').toContain(model);
    expect(warns).toEqual([]);
    expect(errors, `应只有一条激活失败日志: ${JSON.stringify(errors)}`).toHaveLength(1);
    expect(errors[0], '配置错误的日志不该带堆栈').not.toMatch(STACK_FRAME);
  });
});

const refreshCases: Array<{ name: string; plugin: PluginDefinition; config: Record<string, unknown> }> = [
  { name: 'llm-ollama', plugin: llmOllama, config: OLLAMA },
  { name: 'llm-openai', plugin: llmOpenai, config: GATEWAY },
];

describe.each(refreshCases)('$name 同一实例按发起顺序刷新', ({ plugin, config }) => {
  it.each([false, true])('前一次发现失败为 %s，后一次都等它结束再取列表', async fail => {
    const gate = holdStep();
    let round = 0;
    vi.stubGlobal('fetch', async (url: string | URL) => {
      if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
      const id = ['initial', 'first', 'last'][round++];
      if (id === 'first') {
        await gate.wait();
        if (fail) return new Response(null, { status: 503 });
      }
      return Response.json({ data: [{ id }], models: [{ name: id }] });
    });
    const { app, modelIds } = await world();
    await app.plugins.register(plugin, config);
    const refresh = app.bind({ services }).services.use.get(llm)!.refresh!;
    const first = refresh();
    await gate.entered;
    const second = refresh();
    await macrotask();
    const requested = round;
    gate.release();
    if (fail) await expect(first).rejects.toThrow('503');
    else expect((await first).added).toEqual(['first']);
    expect((await second).removed).toEqual([fail ? 'initial' : 'first']);
    expect(modelIds()).toEqual(['last']);
    expect(requested).toBe(2);
  });
});

describe('刷新时模型发现失败：报错并带上原因，已注册条目保留', () => {
  it.each(refreshCases.flatMap(c => FAILURES.map(f => ({ ...c, ...f }))))('$name / $mode', async ({
    plugin,
    config,
    mode,
    reason,
  }) => {
    const state = stubFetch('ok');
    const { app, modelIds } = await world();
    await app.plugins.register(plugin, config);
    const before = modelIds();
    expect(before, '前置：启动时发现了模型').toHaveLength(1);
    const [entry] = app.bind({ services }).services.use.all(llm);
    if (!entry?.instance.refresh) throw new Error(`${plugin.name} 未登记可刷新的条目`);

    state.mode = mode;
    await expect(entry.instance.refresh()).rejects.toThrow(reason);
    expect(modelIds(), '发现失败被当成远端没有模型，自动发现的条目被注销').toEqual(before);
  });
});

it.each(refreshCases)('$name 刷新时远端回空列表：报错写明远端没有模型，已注册条目与刷新入口保留', async ({
  plugin,
  config,
}) => {
  const state = stubFetch('ok');
  const { app, modelIds } = await world();
  await app.plugins.register(plugin, config);
  const before = modelIds();
  const [entry] = app.bind({ services }).services.use.all(llm);
  if (!entry?.instance.refresh) throw new Error(`${plugin.name} 未登记可刷新的条目`);

  state.mode = 'empty';
  await expect(entry.instance.refresh()).rejects.toThrow(
    `${plugin === llmOllama ? '模型列表里没有对话模型' : '模型列表是空的'}，已登记的模型条目保留`,
  );
  expect(modelIds()).toEqual(before);
  state.mode = 'ok';
  expect(await entry.instance.refresh()).toEqual({ added: [], removed: [], total: 1 });
});

it('llm-ollama 刷新时模型列表里只剩非对话模型：报错，已注册条目与刷新入口保留，装了对话模型之后能再刷出来', async () => {
  let tags = ['qwen3:8b'];
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (!String(url).endsWith('/api/show')) return Response.json({ models: tags.map(name => ({ name })) });
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return Response.json({ capabilities: model === 'nomic-embed-text' ? ['embedding'] : ['completion'] });
  });
  const { app, modelIds } = await world();
  await app.plugins.register(llmOllama, OLLAMA);
  const [entry] = app.bind({ services }).services.use.all(llm);
  if (!entry?.instance.refresh) throw new Error('llm-ollama 未登记可刷新的条目');

  tags = ['nomic-embed-text'];
  await expect(entry.instance.refresh()).rejects.toThrow('模型列表里没有对话模型，已登记的模型条目保留');
  expect(modelIds()).toEqual(['qwen3:8b']);
  tags = ['nomic-embed-text', 'llama3:8b'];
  expect(await entry.instance.refresh()).toEqual({ added: ['llama3:8b'], removed: ['qwen3:8b'], total: 1 });
});

it.each([...startupCases, ...withoutCustom])('$name 启动发现成功时只记一次已连接，配置 $config', async ({
  plugin,
  config,
}) => {
  stubFetch('ok');
  const { app, logs } = await world();
  await app.plugins.register(plugin, config);
  expect(logs.filter(m => m.includes('已连接'))).toHaveLength(1);
});

describe('关闭 discoverModels：不发发现请求、不记 warn，只注册 customModels', () => {
  it.each(startupCases)('$name', async ({ plugin, config }) => {
    // 替身按不可达应答：真发了发现请求就会记 warn
    const state = stubFetch('refused');
    const { app, warns, logs, modelIds } = await world();
    await app.plugins.register(plugin, { ...config, discoverModels: false });

    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
    expect(state.discoveryCalls, '关闭后仍请求了模型列表').toBe(0);
    expect(warns).toEqual([]);
    expect(modelIds()).toEqual(['mine']);
    expect(
      logs.filter(m => m.includes('未开启模型发现')),
      `注册结果应有一行说明未开启模型发现: ${JSON.stringify(logs)}`,
    ).toHaveLength(1);
    const [entry] = app.bind({ services }).services.use.all(llm);
    expect(entry?.instance.refresh, '关闭模型发现后不该提供刷新').toBeUndefined();
    expect(state.shown, 'Ollama 关闭模型发现时仍要经 /api/show 探测能力').toEqual(plugin === llmOllama ? ['mine'] : []);
  });

  it.each(withoutCustom)('$name / 未配置 customModels：实例转 error，点名缺的配置', async ({ plugin, config }) => {
    const state = stubFetch('ok');
    const { app } = await world();
    await app.plugins.register(plugin, { ...config, discoverModels: false });
    await pluginsSettled(app);

    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('error');
    expect(summarizeError(app.plugins.getPlugin(plugin.name)?.failure)).toContain('缺少配置项 customModels');
    expect(state.discoveryCalls).toBe(0);
  });
});

describe('customModels 写了重复的 id：只留第一次出现的那个，登记与日志里的个数都按去重后的，不当作与发现的重复告警', () => {
  it.each(startupCases)('$name', async ({ plugin, config }) => {
    stubFetch('ok');
    const { app, logs, warns, modelIds } = await world();
    await app.plugins.register(plugin, { ...config, discoverModels: false, customModels: 'mine, other\nmine' });

    expect(modelIds()).toEqual(['mine', 'other']);
    expect(logs.filter(l => l.includes('注册 customModels 里的 2 个 model entry'))).toHaveLength(1);
    expect(warns).toEqual([]);
  });
});

describe('模型列表里同一个 id 出现多次：只登记一个条目，日志里的个数按去重后的', () => {
  it.each([
    { name: 'llm-openai', plugin: llmOpenai },
    { name: 'llm-deepseek', plugin: deepseek },
  ])('$name', async ({ plugin }) => {
    stubFetch('duplicated');
    const { app, logs, modelIds } = await world();
    await app.plugins.register(plugin, GATEWAY);

    expect(modelIds()).toEqual(['gpt-4o', 'o3']);
    expect(logs.filter(l => l.includes('注册 2 个 model entry'))).toHaveLength(1);
  });
});

describe('响应是 200 但不是模型列表：写明原因并带上响应摘录', () => {
  it.each(
    withoutCustom.flatMap(c => [
      { ...c, mode: 'notList' as const, excerpt: 'quota exceeded' },
      { ...c, mode: 'badItems' as const, excerpt: c.plugin === llmOllama ? '"id":"qwen3:8b"' : '"name":"gpt-4o"' },
    ]),
  )('$name / $mode', async ({ plugin, config, mode, excerpt }) => {
    stubFetch(mode);
    const { app } = await world();
    await app.plugins.register(plugin, config);
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toContain('响应不是模型列表');
    expect(summarizeError(instance?.failure), '没有带上响应摘录').toContain(excerpt);
  });

  it.each(withoutCustom)('$name / 不是 JSON：写明并带上一行摘录', async ({ plugin, config }) => {
    stubFetch('html200');
    const { app, errors } = await world();
    await app.plugins.register(plugin, config);

    const error = summarizeError(app.plugins.getPlugin(plugin.name)?.failure);
    expect(error).toContain('响应不是 JSON：<html> <head><title>portal</title></head> </html>');
    expect(error, '错误信息带着响应体里的换行').not.toMatch(/[\r\n]/);
    expect(errors, `应只有一条激活失败日志: ${JSON.stringify(errors)}`).toHaveLength(1);
    expect(errors[0], '激活失败日志带着响应体里的换行').not.toMatch(/[\r\n]/);
  });

  it.each(withoutCustom)('$name / 响应很长时摘录截断', async ({ plugin, config }) => {
    stubFetch('longNotList');
    const { app } = await world();
    await app.plugins.register(plugin, config);

    const error = summarizeError(app.plugins.getPlugin(plugin.name)?.failure);
    expect(error).toContain('响应不是模型列表');
    expect(error.endsWith('…'), '摘录没有截断').toBe(true);
    expect(error.length, `错误信息带着整段响应，长 ${error.length}`).toBeLessThan(1_000);
  });
});

const SECRET = 'PLACEHOLDER-SECRET';
// 配置校验的统一说明，不带原值
const BASE_URL_ERROR =
  'ConfigError: 配置项 baseUrl 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效';

describe('baseUrl 不是 http 或 https 的完整地址、带用户名或密码、带查询串或片段：读配置时抛配置错误，不发请求', () => {
  const plugins = [
    { name: 'llm-ollama', plugin: llmOllama, extra: {}, scheme: 'http', host: '127.0.0.1:11434' },
    { name: 'llm-openai', plugin: llmOpenai, extra: { apiKey: 'k' }, scheme: 'https', host: 'gw.invalid/v1' },
    { name: 'llm-deepseek', plugin: deepseek, extra: { apiKey: 'k' }, scheme: 'https', host: 'gw.invalid/v1' },
  ];
  it.each(
    plugins.flatMap(p => [
      { ...p, form: '用户名与密码', url: `${p.scheme}://user:${SECRET}@${p.host}` },
      // 密钥写在用户名的位置
      { ...p, form: '只有用户名', url: `${p.scheme}://${SECRET}@${p.host}` },
      // 密钥写在密码的位置，用户名留空
      { ...p, form: '只有密码', url: `${p.scheme}://:${SECRET}@${p.host}` },
      // 特殊协议少写斜杠时 URL 解析照样补上，凭据照样在
      { ...p, form: '协议后没有斜杠', url: `${p.scheme}:user:${SECRET}@${p.host}` },
      // 端口非法，解析不了，无从判断有没有凭据
      { ...p, form: '解析不了且带凭据', url: `${p.scheme}://user:${SECRET}@gw.invalid:99999/v1` },
      { ...p, form: '没写协议', url: 'gw.invalid/v1' },
      { ...p, form: '不是 http 或 https', url: `ftp://${p.host}` },
      // 插件在 baseUrl 后面拼路径：带查询串或片段时路径落进查询串或片段，请求地址是坏的
      { ...p, form: '带查询串', url: `${p.scheme}://${p.host}?key=${SECRET}` },
      // 解析后查询串为空，拼出来的地址照样是坏的
      { ...p, form: '末尾单个问号', url: `${p.scheme}://${p.host}?` },
      { ...p, form: '带片段', url: `${p.scheme}://${p.host}#frag` },
    ]),
  )('$name / $form', async ({ plugin, extra, url }) => {
    const state = stubFetch('ok');
    const { app, logs, errors, modelIds } = await world();
    // 配了 customModels：不校验 baseUrl 的话实例照常转 active，凭据随条目名称进 WebUI 的模型下拉
    await app.plugins.register(plugin, { ...extra, baseUrl: url, customModels: 'mine' });
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(errors, `应只有一条激活失败日志: ${JSON.stringify(errors)}`).toHaveLength(1);
    expect(errors[0], '激活失败日志不是这条配置错误').toContain(BASE_URL_ERROR);
    expect(errors[0], '配置错误的日志不该带堆栈').not.toMatch(STACK_FRAME);
    expect(modelIds(), '不该注册任何条目').toEqual([]);
    expect(state.discoveryCalls + state.shown.length, '不该发出请求').toBe(0);
    for (const text of [summarizeError(instance?.failure), ...logs]) expect(text).not.toContain(SECRET);
  });
});
