import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type {} from '../../packages/api-webui/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import type { ConfigSchema, SchemaField } from '../../packages/schema-config/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 两个向量化提供者各经贡献点 webui:options 交自己的可选项来源，配置里「Embedding 模型」的下拉指向它：来源只列本实例连着的
// 那一家的模型。两家都装时各自的下拉只列自己的模型，不按服务名把别家的混进来。插件在 baseUrl 后面拼路径，baseUrl 声明
// format: 'base-url'：不是 http 或 https 的完整地址、带查询串或片段、带用户名或密码的，读配置时就报错，不发请求。取模型列表
// 接本插件这次激活的中止信号，停用时到上游的请求随之断开。
// ════════════════════════════════════════════════════════════

/** 本地假服务：Ollama 的 /api/tags 与 OpenAI 的 /models 各答一份模型名，嵌入请求一律答一个向量 */
async function fakeServer(models: { ollama?: string[]; openai?: string[] }): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/tags')
      return res.end(JSON.stringify({ models: (models.ollama ?? []).map(name => ({ name })) }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: (models.openai ?? []).map(id => ({ id })) }));
    if (req.url === '/api/embed') return res.end(JSON.stringify({ embeddings: [[0.1]] }));
    res.end(JSON.stringify({ data: [{ embedding: [0.1] }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const apps: App[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const modelField = (plugin: PluginDefinition) => (plugin.configSchema as ConfigSchema).model as SchemaField;

describe('向量化提供者的模型下拉', () => {
  it('两家都装：各自的模型字段指向自己的来源，来源只列本实例那一家的模型', async () => {
    const ollama = await fakeServer({ ollama: ['zz-ollama-a', 'zz-ollama-b'] });
    const openai = await fakeServer({ openai: ['zz-openai-a'] });
    servers.push(ollama.server, openai.server);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await registerNetwork(app);
    await app.plugins.register(embeddingOllama, { baseUrl: ollama.url, model: 'zz-ollama-a', retries: 0 });
    await app.plugins.register(embeddingOpenai, {
      apiKey: 'zz-placeholder-key',
      baseUrl: `${openai.url}/v1`,
      model: 'zz-openai-a',
    });

    expect(modelField(embeddingOllama).dynamicOptions).toBe('embedding-ollama');
    expect(modelField(embeddingOpenai).dynamicOptions).toBe('embedding-openai');
    const sources = app.bind({ contributions }).contributions.use.collect('webui:options');
    const list = async (id: string) => {
      const source = sources.find(({ spec }) => spec.id === id);
      if (!source) throw new Error(`没有来源 ${id}`);
      return (await source.spec.list()).map(({ value, label }) => ({ value, label }));
    };
    expect(await list('embedding-ollama')).toEqual([
      { value: 'zz-ollama-a', label: 'zz-ollama-a' },
      { value: 'zz-ollama-b', label: 'zz-ollama-b' },
    ]);
    expect(await list('embedding-openai')).toEqual([{ value: 'zz-openai-a', label: 'zz-openai-a' }]);
  });
});

describe('向量化提供者的 baseUrl 不是 http 或 https 的完整地址、带查询串或片段、带用户名或密码：读配置时报错，不发请求', () => {
  const plugins = [
    { name: 'embedding-openai', plugin: embeddingOpenai, extra: { apiKey: 'zz-placeholder-key' } },
    { name: 'embedding-ollama', plugin: embeddingOllama, extra: { retries: 0 } },
  ];
  // 按原文判：末尾单个问号与片段解析后查询串为空，拼出来的地址照样是坏的
  const forms = [
    { form: '不是 http 或 https', baseUrl: 'ftp://example.test/v1' },
    { form: '带查询串', baseUrl: 'https://example.test/v1?key=zz-placeholder-secret' },
    { form: '末尾单个问号', baseUrl: 'https://example.test/v1?' },
    { form: '带片段', baseUrl: 'https://example.test/v1#frag' },
    { form: '带用户名或密码', baseUrl: 'https://user:pass@example.test/v1' },
  ];
  it.each(plugins.flatMap(p => forms.map(f => ({ ...p, ...f }))))('$name / $form', async ({
    plugin,
    extra,
    baseUrl,
  }) => {
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        requested.push(String(url));
        return Response.json({ data: [{ embedding: [0.1] }], embeddings: [[0.1]] });
      }),
    );
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await registerNetwork(app);
    await app.plugins.register(plugin, { ...extra, baseUrl });
    await pluginsSettled(app);

    const instance = app.plugins.getPlugin(plugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toBe(
      '配置项 baseUrl 须为 http 或 https 的完整地址，不带查询串或片段（? 或 # 之后的部分），也不带用户名或密码，改正后生效',
    );
    expect(requested, '不该发出请求').toEqual([]);
  });
});

describe('向量化提供者取模型列表随停用中止', () => {
  it.each([
    { name: 'embedding-ollama', plugin: embeddingOllama, path: '/api/tags', extra: { retries: 0 }, suffix: '' },
    {
      name: 'embedding-openai',
      plugin: embeddingOpenai,
      path: '/v1/models',
      extra: { apiKey: 'zz-placeholder-key' },
      suffix: '/v1',
    },
  ])('$name：取模型列表途中停用，到上游的请求随之断开', async ({ name, plugin, path, extra, suffix }) => {
    const seen = { requested: false, closed: false };
    const server = createServer((req, res) => {
      if (req.url === path) {
        seen.requested = true;
        req.on('close', () => {
          seen.closed = true;
        });
        return; // 只收不回
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/embed' ? { embeddings: [[0.1]] } : { data: [{ embedding: [0.1] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${suffix}`;
    await registerNetwork(app);
    await app.plugins.register(plugin, { ...extra, baseUrl, model: 'zz-model' });
    const source = app
      .bind({ contributions })
      .contributions.use.collect('webui:options')
      .find(({ spec }) => spec.id === name);
    if (!source) throw new Error(`没有来源 ${name}`);
    const pending = source.spec.list();
    await expect.poll(() => seen.requested).toBe(true);
    await app.plugins.disable(plugin.name);
    await expect.poll(() => seen.closed).toBe(true);
    await pending;
  });
});
