import { afterEach, describe, expect, it, vi } from 'vitest';
import { platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import adapterOnebot from '../../packages/plugin-adapter-onebot/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import customTools from '../../packages/plugin-custom-tools/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import maimai from '../../packages/plugin-maimai/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import okx from '../../packages/plugin-okx-trading/src/index.js';
import browser from '../../packages/plugin-tool-browser/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import toolSession from '../../packages/plugin-tool-session/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import serper from '../../packages/plugin-websearch-serper/src/index.js';
import { liveConfigReader, parseConfig, validateConfig } from '../../packages/schema-config/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 实际走 App 激活路径；fetch 与进程服务均由替身接管，不连接外部服务。
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
});

async function activate(plugin: PluginDefinition, config: Record<string, unknown>, withProcess = false) {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      new Headers(init?.headers); // 与真的 fetch 一样先核请求头
      requests.push(String(url));
      return Response.json({ data: [{ id: 'm' }], embeddings: [[1]], choices: [] });
    }),
  );
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  apps.push(app);
  const registry = makeToolRegistry(app.logger);
  const registerTool = vi.spyOn(registry, 'register');
  const registerGroup = vi.spyOn(registry, 'registerGroup');
  app.bind({ provide }).provide.use(tools, registry);
  const processes: string[] = [];
  if (withProcess) {
    const host = app.bind({ provide });
    host.provide.use(processService, {
      execFile: async (command: string) => {
        processes.push(command);
        return { stdout: '', stderr: '', code: 0 };
      },
      makeTempDir: async () => ({ path: '/tmp/test', uri: 'tmp:/test', cleanup: async () => {} }),
      spawn: () => {
        throw new Error('unexpected spawn');
      },
      readExternalFile: async () => new Uint8Array(),
    } as never);
    host.provide.use(storage, { readFile: async () => new Uint8Array(), writeFile: async () => {} } as never);
  }
  await registerNetwork(app);
  await app.plugins.register(plugin, config);
  await pluginsSettled(app);
  return { app, requests, processes, registry, registerTool, registerGroup };
}

describe('关键配置在副作用前拒绝', () => {
  it.each([
    {
      plugin: deepseek,
      config: { apiKey: 'secret', baseUrl: {}, discoverModels: false, customModels: 'm' },
      field: 'baseUrl',
    },
    { plugin: ollama, config: { baseUrl: [], discoverModels: false, customModels: 'm' }, field: 'baseUrl' },
    { plugin: embeddingOpenai, config: { apiKey: 'secret', baseUrl: {} }, field: 'baseUrl' },
    { plugin: embeddingOllama, config: { baseUrl: {} }, field: 'baseUrl' },
    { plugin: asrOpenai, config: { apiKey: 'secret', baseUrl: 'bad-url' }, field: 'baseUrl' },
    { plugin: serper, config: { apiKey: {} }, field: 'apiKey' },
    { plugin: maimai, config: { developerToken: 'secret', baseUrl: [] }, field: 'baseUrl' },
    { plugin: okx, config: { apiKey: 'k', secretKey: 's', passphrase: 'p', baseUrl: [] }, field: 'baseUrl' },
    { plugin: browser, config: { allowedProtocols: ['http', {}] }, field: 'allowedProtocols' },
  ])('$plugin.name：无效 $field 不发请求', async ({ plugin, config, field }) => {
    const { app, requests } = await activate(plugin, config);
    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('error');
    expect(summarizeError(app.plugins.getPlugin(plugin.name)?.failure)).toContain(field);
    expect(requests).toEqual([]);
  });

  it('whisper 进程参数无效时不调用进程服务', async () => {
    const { app, requests, processes } = await activate(whisper, { modelPath: '/model.bin', threads: 'bad' }, true);
    expect(app.plugins.getPlugin(whisper.name)?.state).toBe('error');
    expect(summarizeError(app.plugins.getPlugin(whisper.name)?.failure)).toContain('threads');
    expect(requests).toEqual([]);
    expect(processes).toEqual([]);
  });

  it('OKX 实盘安全开关类型错误时不登记工具', async () => {
    const { app, requests, registry, registerTool, registerGroup } = await activate(okx, {
      apiKey: 'k',
      secretKey: 's',
      passphrase: 'p',
      demo: false,
      confirmRealMoney: 'true',
    });
    expect(app.plugins.getPlugin(okx.name)?.state).toBe('error');
    expect(summarizeError(app.plugins.getPlugin(okx.name)?.failure)).toContain('confirmRealMoney');
    expect(requests).toEqual([]);
    expect(registerTool).not.toHaveBeenCalled();
    expect(registerGroup).not.toHaveBeenCalled();
    expect(registry.getAll()).toEqual([]);
    expect(registry.getGroups().map(group => group.name)).toEqual(['other']);
  });

  it('OKX 合法实盘安全开关会登记工具，注册表对照可观察', async () => {
    const { app, registry } = await activate(okx, {
      apiKey: 'k',
      secretKey: 's',
      passphrase: 'p',
      demo: false,
      confirmRealMoney: true,
    });
    expect(app.plugins.getPlugin(okx.name)?.state).toBe('active');
    expect(registry.getGroups().map(group => group.name)).toContain('okx');
    expect(registry.getAll().some(tool => tool.name.startsWith('okx_'))).toBe(true);
  });

  it('DeepSeek 自定义地址与有限数字密钥保持目标地址', async () => {
    const { app, requests } = await activate(deepseek, { apiKey: 12345, baseUrl: 'https://gateway.invalid/v1' });
    expect(app.plugins.getPlugin(deepseek.name)?.state).toBe('active');
    expect(requests).toEqual(['https://gateway.invalid/v1/models']);
  });

  it('Embedding OpenAI 缺省地址仍使用官方端点', async () => {
    const { app, requests } = await activate(embeddingOpenai, { apiKey: 'key' });
    expect(app.plugins.getPlugin(embeddingOpenai.name)?.state).toBe('active');
    expect(requests).toEqual(['https://api.openai.com/v1/embeddings']);
  });
});

// baseUrl 声明 format: 'base-url'，由配置校验判：说明统一，不带原值
describe('请求基址不是 http 或 https 的完整地址、带查询串或片段、带用户名或密码：读配置时报错，不发请求', () => {
  const plugins = [
    { plugin: okx, extra: { apiKey: 'k', secretKey: 's', passphrase: 'p' } },
    { plugin: maimai, extra: { developerToken: 'zz-placeholder-token' } },
  ];
  // 按原文判：末尾单个问号与片段解析后查询串为空，拼出来的地址照样是坏的
  const forms = [
    { form: '解析不了', baseUrl: 'not-a-url' },
    { form: '不是 http 或 https', baseUrl: 'ftp://example.test/api' },
    { form: '带查询串', baseUrl: 'https://example.test/api?key=zz-placeholder-secret' },
    { form: '末尾单个问号', baseUrl: 'https://example.test/api?' },
    { form: '带片段', baseUrl: 'https://example.test/api#frag' },
    { form: '带用户名或密码', baseUrl: 'https://user:pass@example.test/api' },
  ];
  it.each(plugins.flatMap(p => forms.map(f => ({ ...p, ...f }))))('$plugin.name / $form', async ({
    plugin,
    extra,
    baseUrl,
  }) => {
    const { app, requests } = await activate(plugin, { ...extra, baseUrl });
    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toBe(
      '配置项 baseUrl 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效',
    );
    expect(requests).toEqual([]);
  });
});

// 密钥字段由 schema-config 统一判：放不进请求头的值在读配置时就拒绝。放过去的话，fetch 的报错带着整串原值进日志与给人看的原因
describe('密钥夹着换行：读配置时报错，点名哪一项、不带值，不发请求', () => {
  const key = 'zz-PLACEHOLDER\nTAIL';
  it.each([
    { plugin: deepseek, config: { apiKey: key }, field: 'apiKey' },
    { plugin: llmOpenai, config: { apiKey: key }, field: 'apiKey' },
    { plugin: anthropic, config: { apiKey: key }, field: 'apiKey' },
    { plugin: embeddingOpenai, config: { apiKey: key }, field: 'apiKey' },
    { plugin: asrOpenai, config: { apiKey: key }, field: 'apiKey' },
    { plugin: serper, config: { apiKey: key }, field: 'apiKey' },
    { plugin: maimai, config: { developerToken: key }, field: 'developerToken' },
    { plugin: okx, config: { apiKey: key, secretKey: 's', passphrase: 'p' }, field: 'apiKey' },
    { plugin: okx, config: { apiKey: 'k', secretKey: 's', passphrase: key }, field: 'passphrase' },
  ])('$plugin.name 的 $field', async ({ plugin, config, field }) => {
    const { app, requests } = await activate(plugin, config);
    expect(summarizeError(app.plugins.getPlugin(plugin.name)?.failure)).toBe(
      `配置项 ${field} 夹着换行或别的控制字符，改正后生效`,
    );
    expect(requests).toEqual([]);
  });
});

// 缺了就整体用不了的配置项在 schema 里标必填、不带默认值：parseConfig 抛出点名缺项的配置错误，插件激活失败而不是
// 启动了却什么都不做；validateConfig 报 missing，WebUI 据此把插件标成「待配置」并列出没填的键
describe('缺必填配置：激活失败并点名缺的键，WebUI 标「待配置」', () => {
  it.each([
    { plugin: maimai, missing: ['developerToken'], withProcess: false },
    { plugin: okx, missing: ['apiKey', 'secretKey', 'passphrase'], withProcess: false },
    { plugin: asrOpenai, missing: ['apiKey'], withProcess: false },
    { plugin: whisper, missing: ['modelPath'], withProcess: true },
  ])('$plugin.name', async ({ plugin, missing, withProcess }) => {
    const { app, requests, processes, registerTool } = await activate(plugin, {}, withProcess);
    const entry = app.plugins.getPlugin(plugin.name);
    expect(entry?.state).toBe('error');
    expect(summarizeError(entry?.failure)).toBe(`缺少配置项 ${missing[0]}，填入后生效`);
    expect(
      validateConfig(plugin.configSchema, {})
        .filter(issue => issue.kind === 'missing')
        .map(issue => issue.path),
    ).toEqual(missing);
    expect(requests).toEqual([]);
    expect(processes).toEqual([]);
    expect(registerTool).not.toHaveBeenCalled();
  });
});

// 写 0 没有意义的项（时限、条数、大小、并发）在 schema 里声明下限：越界的由配置校验报出，运行时告警并用缺省值，插件里不另夹取
describe('没有意义的 0 与负数由配置校验报出', () => {
  /** 每个包里缺了就不解析的必填项 */
  const REQUIRED: Record<string, Record<string, unknown>> = {
    [asrOpenai.name]: { apiKey: 'k' },
    [embeddingOpenai.name]: { apiKey: 'k' },
    [maimai.name]: { developerToken: 'k' },
    [okx.name]: { apiKey: 'k', secretKey: 's', passphrase: 'p' },
    [serper.name]: { apiKey: 'k' },
  };
  const FIELDS: Array<[plugin: PluginDefinition, path: string, min: number, fallback: number]> = [
    [asrOpenai, 'timeoutMs', 1000, 600_000],
    [embeddingOllama, 'timeoutMs', 1000, 30_000],
    [embeddingOpenai, 'timeoutMs', 1000, 30_000],
    [maimai, 'timeoutMs', 1000, 30_000],
    [okx, 'timeoutMs', 1000, 15_000],
    [toolSystem, 'http.defaultTimeout', 1000, 30_000],
    [toolSystem, 'http.maxResponseSize', 1, 1_048_576],
    [toolSystem, 'shell.maxOutputSize', 1, 65_536],
    [customTools, 'maxOutputSize', 1, 65_536],
    [toolSystem, 'file.maxReadSize', 1, 1_048_576],
    [toolSystem, 'file.maxSearchBytes', 1, 1_048_576],
    [toolSystem, 'file.maxWriteSize', 1, 10_485_760],
    [serper, 'maxPerMinute', 1, 10],
    [serper, 'maxPerDay', 1, 100],
    [serper, 'maxConcurrent', 1, 3],
    [adapterOnebot, 'attachmentCache.maxBytes', 1, 10_485_760],
    [adapterOnebot, 'attachmentCache.fetchMaxBytes', 1, 104_857_600],
    [toolOnebot, 'sessionHistory.maxLimit', 1, 100],
    [toolOnebot, 'sessionHistory.defaultLimit', 1, 20],
    [toolSession, 'maxLimit', 1, 100],
    [toolSession, 'defaultLimit', 1, 20],
  ];

  it.each(
    FIELDS.map(([plugin, path, min, fallback]) => ({
      name: plugin.name,
      schema: plugin.configSchema!,
      path,
      min,
      fallback,
    })),
  )('$name 的 $path：小于 $min 的告警并用缺省值，$min 照用', ({ name, schema, path, min, fallback }) => {
    const keys = path.split('.');
    const configOf = (value: number) => ({
      ...REQUIRED[name],
      ...(keys.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>),
    });
    const read = (value: number) => {
      const warnings: string[] = [];
      const logger = { warn: (message: string) => warnings.push(message) };
      // 改了当场生效的条目由插件用时现读，规则相同
      const parsed = {
        ...parseConfig(schema, configOf(value), logger),
        ...liveConfigReader(schema)(configOf(value), logger),
      };
      return { warnings, value: keys.reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], parsed) };
    };
    for (const value of [0, -1, min - 1]) {
      expect(validateConfig(schema, configOf(value))).toEqual([expect.objectContaining({ path, kind: 'invalid' })]);
      expect(read(value)).toEqual({ value: fallback, warnings: [expect.stringContaining(path)] });
    }
    expect(read(min)).toEqual({ value: min, warnings: [] });
  });

  it.each([
    { plugin: toolSystem, config: { shell: { maxOutputSize: 6.5 } } },
    { plugin: customTools, config: { maxOutputSize: 6.5 } },
  ])('$plugin.name 的 maxOutputSize 是字数，不收小数', ({ plugin, config }) => {
    expect(validateConfig(plugin.configSchema!, config)).toEqual([expect.objectContaining({ kind: 'invalid' })]);
  });

  it('搜索的三项限额写 0：激活时与运行中改成 0 之后都按缺省值限，照常搜得了', async () => {
    const zeros = { apiKey: 'k', maxPerMinute: 0, maxPerDay: 0, maxConcurrent: 0 };
    const { app, requests, registry } = await activate(serper, zeros);
    const search = () => registry.execute('web_search', { query: '<词>' }, toolRequest({ sessionId: 's' }));
    expect((await search()).content).not.toContain('上限');
    await app.plugins.reload(serper.name, { config: { ...zeros, defaultNumResults: 3 } });
    expect((await search()).content).not.toContain('上限');
    expect(requests).toHaveLength(2);
  });

  it.each([
    [{ maxLimit: 5000, defaultLimit: 2000 }, '默认 1000，最多 1000'],
    [{ maxLimit: 100, defaultLimit: 3.5 }, '默认 3，最多 100'],
  ])('两个读历史的工具按 %j 取条数：单次最多封顶 1000，默认条数取整、不超过它', async (limits, stated) => {
    const { app, registerTool } = await activate(toolSession, limits);
    app.bind({ provide }).provide.use(platform, { adapterName: 'onebot', platform: 'onebot' } as never);
    await app.plugins.register(toolOnebot, { sessionHistory: limits });
    await pluginsSettled(app);
    for (const name of ['session_get_history', 'onebot_get_session_history']) {
      const tool = registerTool.mock.calls.map(([each]) => each).find(each => each.definition.function.name === name);
      expect(JSON.stringify(tool?.definition), name).toContain(stated);
    }
  });
});

// 取值范围交给 schema 的约束键：配置错误不带堆栈、写明哪一项与怎么改，WebUI 保存时就拦下
describe('memory-vector 的扩展窗口', () => {
  it.each([
    { window: -1, reason: '小于下限 0' },
    { window: 1.5, reason: '期望整数' },
  ])('contextExpand.window = $window：$reason', ({ window, reason }) => {
    const raw = { contextExpand: { window } };
    expect(validateConfig(memoryVector.configSchema, raw)).toContainEqual(
      expect.objectContaining({ path: 'contextExpand.window', kind: 'invalid' }),
    );
    let thrown: unknown;
    try {
      parseConfig(memoryVector.configSchema!, raw);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({
      name: 'ConfigError',
      message: `配置项 contextExpand.window ${reason}，改正后生效`,
    });
  });
});
