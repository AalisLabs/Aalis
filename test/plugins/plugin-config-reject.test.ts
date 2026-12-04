import { afterEach, describe, expect, it, vi } from 'vitest';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import maimai from '../../packages/plugin-maimai/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import okx from '../../packages/plugin-okx-trading/src/index.js';
import browser from '../../packages/plugin-tool-browser/src/index.js';
import serper from '../../packages/plugin-websearch-serper/src/index.js';
import { parseConfig, validateConfig } from '../../packages/schema-config/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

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
    vi.fn(async (url: string | URL) => {
      requests.push(String(url));
      return Response.json({ data: [{ id: 'm' }], embeddings: [[1]], choices: [] });
    }),
  );
  const app = new App({ logLevel: 'error' });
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
  await app.plugin(plugin, config);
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
    expect(app.plugins.getPlugin(plugin.name)?.error).toContain(field);
    expect(requests).toEqual([]);
  });

  it('whisper 进程参数无效时不调用进程服务', async () => {
    const { app, requests, processes } = await activate(whisper, { modelPath: '/model.bin', threads: 'bad' }, true);
    expect(app.plugins.getPlugin(whisper.name)?.state).toBe('error');
    expect(app.plugins.getPlugin(whisper.name)?.error).toContain('threads');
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
    expect(app.plugins.getPlugin(okx.name)?.error).toContain('confirmRealMoney');
    expect(requests).toEqual([]);
    expect(registerTool).not.toHaveBeenCalled();
    expect(registerGroup).not.toHaveBeenCalled();
    expect(registry.getAll()).toEqual([]);
    expect(registry.getGroups()).toEqual([]);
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

describe('请求基址带查询串或片段：读配置时报错，不发请求', () => {
  const plugins = [
    { plugin: okx, extra: { apiKey: 'k', secretKey: 's', passphrase: 'p' } },
    { plugin: maimai, extra: { developerToken: 'zz-placeholder-token' } },
  ];
  // 按原文判：末尾单个问号与片段解析后查询串为空，拼出来的地址照样是坏的
  const forms = [
    { form: '带查询串', baseUrl: 'https://example.test/api?key=zz-placeholder-secret' },
    { form: '末尾单个问号', baseUrl: 'https://example.test/api?' },
    { form: '带片段', baseUrl: 'https://example.test/api#frag' },
  ];
  it.each(plugins.flatMap(p => forms.map(f => ({ ...p, ...f }))))('$plugin.name / $form', async ({
    plugin,
    extra,
    baseUrl,
  }) => {
    const { app, requests } = await activate(plugin, { ...extra, baseUrl });
    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(instance?.error).toContain('baseUrl 不能带查询串或片段（? 或 # 之后的部分）：插件在它后面拼接路径');
    expect(requests).toEqual([]);
  });
});

describe('请求基址解析不了或带用户名、密码：读配置时报错，不发请求', () => {
  const plugins = [
    { plugin: okx, extra: { apiKey: 'k', secretKey: 's', passphrase: 'p' } },
    { plugin: maimai, extra: { developerToken: 'zz-placeholder-token' } },
  ];
  const forms = [
    { form: '解析不了', baseUrl: 'not-a-url' },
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
    expect(instance?.error).toContain('baseUrl 需为不带用户名或密码的完整 URL');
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
    expect(entry?.error).toBe(`缺少配置项 ${missing[0]}，在 WebUI 或配置文件中填入后生效`);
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
      message: `配置项 contextExpand.window ${reason}，在 WebUI 或配置文件中改正后生效`,
    });
  });
});
