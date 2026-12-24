import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { type Network, network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import { App, type PluginDefinition, provide, services } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import asrWhisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import type { Account } from '../../packages/plugin-llm-openai-account/src/account.js';
import { sendAs } from '../../packages/plugin-llm-openai-account/src/responses.js';
import serper from '../../packages/plugin-websearch-serper/src/index.js';
import { registerMarketplaceRoutes } from '../../packages/plugin-webui-server/src/routes/marketplace.js';
import { registerProxyRoutes } from '../../packages/plugin-webui-server/src/routes/proxy.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 不用应答正文的几条路（请求失败、换令牌重发、正文超限、跟随跳转）：正文要么读完、要么取消，否则正文大的那条连接一直占着，到超时或回收时才放开。
// 网络服务是替身（跟随跳转的用真的网络服务，替身是 fetch），每次都回 respond 给的应答，正文一直不结束，记下有没有取消；取消
// 本身报错，各处报的仍是请求失败那一条，跳转照跟。
// ════════════════════════════════════════════════════════════

let opened: number;
let released: number;
let respond: (body: ReadableStream<Uint8Array>) => Response;
const failing = (status: number) => (body: ReadableStream<Uint8Array>) => new Response(body, { status });

const answer = async () => {
  opened++;
  return respond(
    new ReadableStream({
      cancel: () => {
        released++;
        throw new Error('取消时连接已断');
      },
    }),
  );
};
const net = { fetchFixed: answer, fetchUntrusted: answer } as unknown as Network;

const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  opened = 0;
  released = 0;
  respond = failing(503);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(plugin: PluginDefinition, config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  const host = app.bind({ provide, services });
  const handlers = new Map<string, (args: object, ctx: ToolCallContext) => Promise<string>>();
  host.provide.use(network, net as never);
  host.provide.use(processService, { makeTempDir: async () => ({ cleanup: async () => {} }) } as never);
  host.provide.use(storage, {} as never);
  host.provide.use(tools, {
    register: (tool: never) => {
      const { definition, handler } = tool as { definition: { function: { name: string } }; handler: never };
      handlers.set(definition.function.name, handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await app.plugins.register(plugin, config);
  expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
  return { get: host.services.use.get, handlers };
}

/** 放开了每一个应答，至少有一个 */
const expectReleased = () => {
  expect(opened).toBeGreaterThan(0);
  expect(released).toBe(opened);
};

describe('请求失败时取消应答正文', () => {
  it('向量化（OpenAI 格式）：向量化与取模型列表', async () => {
    const { get } = await start(embeddingOpenai, { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' });
    const service = get(embedding) as unknown as {
      embed(text: string): Promise<unknown>;
      listModels(): Promise<unknown>;
    };
    await expect(service.embed('你好')).rejects.toThrow('OpenAI embedding 请求失败：503');
    expectReleased();
    expect(await service.listModels()).toEqual([]);
    expectReleased();
  });

  it('向量化（Ollama）：取模型列表', async () => {
    respond = () => Response.json({ embeddings: [[0.1]] });
    const { get } = await start(embeddingOllama, { baseUrl: 'http://ollama.invalid' });
    opened = 0;
    respond = failing(503);
    const service = get(embedding) as unknown as { listModels(): Promise<unknown> };
    expect(await service.listModels()).toEqual([]);
    expectReleased();
  });

  it('图片搜索', async () => {
    const { handlers } = await start(serper, { apiKey: 'k' });
    const reply = await handlers.get('search_images')?.({ query: '猫' }, toolContext({ sessionId: 's' }));
    expect(reply).toContain('Serper images API 错误 503');
    expectReleased();
  });

  it.each([
    ['OpenAI 接口', asrOpenai, { apiKey: 'k' }],
    ['whisper.cpp', asrWhisper, { modelPath: '/zz-nonexistent/ggml.bin' }],
  ] as const)('语音转写（%s）：下载网址形式的音频', async (_name, plugin, config) => {
    const { get } = await start(plugin, config);
    await expect(
      get(asr)?.transcribe({ attachment: { kind: 'audio', data: 'https://example.invalid/a.mp3' } }),
    ).rejects.toThrow('下载失败 503');
    expectReleased();
  });

  it.each([
    ['上游回错误', failing(503), 503],
    [
      '报的大小超过上限',
      (body: ReadableStream<Uint8Array>) => new Response(body, { headers: { 'content-length': String(2 ** 40) } }),
      413,
    ],
  ] as const)('图片代理：%s', async (_what, reply, status) => {
    respond = reply;
    const { expressApp, invoke } = captureRoutes();
    registerProxyRoutes(expressApp as never, silentLogger(), net);
    const req = { headers: { [IMAGE_PROXY_HEADER]: '1' }, query: { url: 'https://example.invalid/a.png' } };
    expect((await invoke('GET /api/proxy/image', req)).status).toBe(status);
    expectReleased();
  });

  it.each([
    ['检索', 'GET /api/marketplace', { q: '' }, 503, 200, '返回 503'],
    [
      '取一个包的版本表',
      'GET /api/marketplace/versions',
      { name: 'zz-demo' },
      503,
      503,
      '暂时无法读取安装源的版本信息',
    ],
    ['源上没有这个包', 'GET /api/marketplace/versions', { name: 'zz-demo' }, 404, 503, '暂时无法读取安装源的版本信息'],
  ] as const)('插件市场：%s', async (_what, path, query, upstream, status, said) => {
    respond = failing(upstream);
    const appDir = mkdtempSync(join(tmpdir(), 'aalis-market-body-'));
    cleanups.push(() => rmSync(appDir, { recursive: true }));
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ dependencies: {} }));
    const { expressApp, invoke } = captureRoutes();
    registerMarketplaceRoutes(
      expressApp,
      {
        logger: silentLogger(),
        plugins: ref(),
        services: { inspect: () => [] },
        packageManager: fixedRef({ registry: async () => 'https://install.invalid' } as never),
        appDir,
        network: net,
      } as never,
      'https://search.invalid',
      () => new Map(),
      () => {},
    );
    const res = await invoke(path, { query });
    expect(res.status).toBe(status);
    expect(JSON.stringify(res.body)).toContain(said);
    expectReleased();
  });
});

it('账号线路的请求回 401：取消应答的正文，换一枚令牌重发', async () => {
  const account = { token: async (_signal: AbortSignal, rejected?: string) => ({ token: rejected ? 'at-2' : 'at-1' }) };
  const sent: string[] = [];
  respond = failing(401);
  const { res } = await sendAs(account as unknown as Account, new AbortController().signal, async ({ token }) => {
    sent.push(token);
    return token === 'at-1' ? answer() : new Response('好');
  });
  expect(sent).toEqual(['at-1', 'at-2']);
  expect(await res.text()).toBe('好');
  expectReleased();
});

it('取不可信网址跟随跳转：取消跳转应答的正文，照去下一跳', async () => {
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerNetwork(app);
  const { fetchUntrusted } = await networkFor(app, 'zz-caller');
  respond = body => new Response(body, { status: 302, headers: { location: 'https://1.1.1.1/b' } });
  const fetched = vi.fn(async (url: string) => (url.endsWith('/b') ? new Response('到了') : answer()));
  vi.stubGlobal('fetch', fetched);
  cleanups.push(() => vi.unstubAllGlobals());
  expect(await (await fetchUntrusted('https://1.1.1.1/a')).text()).toBe('到了');
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(['https://1.1.1.1/a', 'https://1.1.1.1/b']);
  expectReleased();
});
