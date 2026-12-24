import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import account from '../../packages/plugin-llm-openai-account/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { pageHost } from '../fixtures/page-host.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 已登录的账号续期时碰上登录服务限速：临时的，模型列表在后台再取到为止，对话请求等着重发。凭据事先放好，不走登录、不开回调口；
// 全局 fetch 换成替身，时钟是假的，等待由 pass 推。
// ════════════════════════════════════════════════════════════

const CREDENTIALS = 'pluginData:/llm-openai-account/credentials.json';
const TOKEN = 'https://auth.openai.com/api/accounts/oauth/token';
const MODELS = 'https://api.openai.com/v1/models';
const MODEL = {
  slug: 'gpt-a',
  visibility: 'list',
  context_window: 272000,
  input_modalities: ['text'],
  supported_reasoning_levels: [],
};
const renewed = () => Response.json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
const listed = (models: unknown[]) => () => Response.json({ models });
const limited = () => Response.json({ error: 'rate_limited' }, { status: 429 });
const REPLY = [
  { type: 'response.output_text.delta', output_index: 0, delta: '好' },
  { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1 } } },
];

const cleanups: Array<() => unknown> = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 起插件：expired 时 access 已过期，取列表之前先续期。answers 是各地址现在的应答，中途可换 */
async function start(answers: { token?: () => Response; models: () => Response }, session: 'valid' | 'expired') {
  const world = { token: renewed, ...answers };
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    asked.push(String(url));
    if (String(url) === TOKEN) return world.token();
    if (String(url) === MODELS) return world.models();
    return new Response(REPLY.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app);
  const host = app.bind({ provide, services });
  const credentials = {
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    clientId: 'oaiapp_saved',
    session: {
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + (session === 'valid' ? 3_600_000 : -1),
    },
  };
  host.provide.use(storage, memoryStorage(new Map([[CREDENTIALS, JSON.stringify(credentials)]])));
  const pages = pageHost();
  cleanups.push(pages.dispose);
  host.provide.use(webuiServer, pages.service);
  await app.plugins.register(account);
  const settle = async () => {
    for (let i = 0; i < 20; i++) await macrotask();
  };
  await settle();
  return Object.assign(world, {
    handles: () => host.services.use.all(llm).map(entry => entry.instance),
    asked: (url: string) => asked.filter(each => each === url).length,
    notices: () => pages.notices().map(({ title, detail }) => toSource({ title, detail })),
    async pass(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    },
  });
}

it('启动时续期碰上登录服务限速（429）：说明会在后台再取，限速过去就登记模型', async () => {
  const w = await start({ token: limited, models: listed([MODEL]) }, 'expired');
  expect(w.handles()).toEqual([]);
  expect(w.notices()).toEqual([
    {
      title: '还没取到模型列表',
      detail: '插件会在后台再取，取到就能用。原因：OpenAI 的登录服务出错（429），稍后再试',
    },
  ]);

  w.token = renewed;
  await w.pass(2_000);
  expect(w.handles().map(model => model.id)).toEqual(['gpt-a']);
  expect(w.notices()).toEqual([]);
});

it('对话请求等续期时碰上登录服务限速：等 2 秒重发，续上期就照常回复', async () => {
  const w = await start({ models: listed([MODEL]) }, 'valid');
  vi.setSystemTime(Date.now() + 3_600_000);
  w.token = limited;
  const reply = w.handles()[0].chat({ messages: [{ role: 'user', content: '在吗' }] });
  await w.pass(0);
  expect(w.asked(TOKEN)).toBe(1);
  w.token = renewed;
  await w.pass(2_000);
  expect((await reply).content).toBe('好');
  expect(w.asked(TOKEN)).toBe(2);
});
