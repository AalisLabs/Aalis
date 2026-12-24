import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import account from '../../packages/plugin-llm-openai-account/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { pageHost } from '../fixtures/page-host.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 已登录的账号没有可用模型的两种情形：续期碰上登录服务限速是临时的，模型列表在后台再取到为止，对话请求等着重发；列表取到了、里面
// 没有能用的要人处理，不再取，说明原因。凭据事先放好，不走登录、不开回调口；全局 fetch 换成替身，时钟是假的，等待由 pass 推。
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
/** 列表里都是用不了的：没列出来的一个，上下文长度认不出的一个 */
const UNUSABLE = [
  { ...MODEL, slug: 'gpt-hidden', visibility: 'hide' },
  { ...MODEL, slug: 'gpt-broken', context_window: 'big' },
];
const NO_USABLE = {
  title: '还没取到模型列表',
  detail: '不再自动取，按原因处理后重载本插件。原因：账号的模型列表里一个能用的都没有',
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

/** 起插件：expired 时 access 已过期，取列表之前先续期；none 是没登录。answers 是各地址现在的应答，中途可换 */
async function start(
  answers: { token?: () => Response; models: () => Response },
  session: 'valid' | 'expired' | 'none' = 'valid',
) {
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
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => void (entry.level === 'warn' && warns.push(entry.message)));
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app);
  const host = app.bind({ provide, services });
  const credentials = {
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    clientId: 'oaiapp_saved',
    ...(session !== 'none' && {
      session: {
        accessToken: 'at-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + (session === 'valid' ? 3_600_000 : -1),
      },
    }),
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
    app,
    warns,
    /** 账号页「可用模型」一栏 */
    async available() {
      const items = await pages.data<{ label: unknown; value: unknown }[]>('openai-account', 'openaiAccountStatus');
      return toSource(items.find(item => toSource(item.label) === '可用模型')?.value);
    },
    act: (action: string) => pages.act('openai-account', action),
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

it('账号的列表不报输出上限：条目按 32768 报，对话给回复留的位置与摘要的篇幅照它算', async () => {
  const w = await start({ models: listed([MODEL]) });
  expect(w.handles()[0]).toMatchObject({ contextLength: 272000, maxOutputTokens: 32768 });
});

it('对话请求等续期时碰上登录服务限速：等 2 秒重发，续上期就照常回复', async () => {
  const w = await start({ models: listed([MODEL]) });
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

it('登录着、列表里一个能用的都没有：发提示、记一条告警写明原因，账号页指到那里，不在后台再取', async () => {
  const w = await start({ models: listed(UNUSABLE) });
  expect(w.handles()).toEqual([]);
  expect(w.notices()).toEqual([NO_USABLE]);
  expect(w.warns.filter(line => line.includes('账号的模型列表里一个能用的都没有'))).toHaveLength(1);
  expect(await w.available()).toBe('没有。原因在「需要处理」里');
  await w.pass(600_000);
  expect(w.asked(MODELS)).toBe(1);
});

it('后台再取到的列表里一个能用的都没有：停下，提示改成按原因处理', async () => {
  const w = await start({ models: () => new Response('down', { status: 503 }) });
  w.models = listed(UNUSABLE);
  await w.pass(2_000);
  expect(w.notices()).toEqual([NO_USABLE]);
  await w.pass(600_000);
  expect(w.asked(MODELS)).toBe(2);
});

it('刷新时账号的列表变成一个能用的都没有：条目撤下，刷新报原因，同样发提示', async () => {
  const w = await start({ models: listed([MODEL]) });
  w.models = listed(UNUSABLE);
  await expect(w.handles()[0].refresh?.()).rejects.toThrow('账号的模型列表里一个能用的都没有');
  expect(w.handles()).toEqual([]);
  expect(w.notices()).toEqual([NO_USABLE]);
});

it('条目撤光之后插件停用：旧句柄再刷新照样报错，不记告警、不发提示', async () => {
  const w = await start({ models: listed([MODEL]) });
  const [handle] = w.handles();
  w.models = listed(UNUSABLE);
  await handle.refresh?.().catch(() => {});
  await w.app.plugins.disable(account.name);
  w.models = listed([MODEL]);
  const warned = w.warns.length;
  await expect(handle.refresh?.()).rejects.toThrow();
  expect({ notices: w.notices(), warns: w.warns.slice(warned) }).toEqual({ notices: [], warns: [] });
});

it('刷新时取不到列表：条目留着，只把原因报给点刷新的人，不告警、不在后台再取', async () => {
  const w = await start({ models: listed([MODEL]) });
  w.models = () => new Response('down', { status: 503 });
  await expect(w.handles()[0].refresh?.()).rejects.toThrow('OpenAI 服务出错（503）');
  expect(w.handles().map(model => model.id)).toEqual(['gpt-a']);
  await w.pass(600_000);
  expect({ warns: w.warns, asked: w.asked(MODELS) }).toEqual({ warns: [], asked: 2 });
});

it('退出登录：吊销成了、应答的正文断在途中，照样回已退出登录', async () => {
  const w = await start({ models: listed([MODEL]) });
  const broken = () => new Response(new ReadableStream({ start: body => body.error(new TypeError('terminated')) }));
  vi.stubGlobal('fetch', async (url: string | URL) =>
    String(url).endsWith('/revoke')
      ? broken()
      : Response.json({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }),
  );
  expect(await w.act('openaiSignOut')).toMatchObject({ status: 200 });
  expect(w.warns).toEqual([]);
});

it('没登录时列表空是正常的：不发提示、不告警；列表里没有能用的之后退出登录，提示撤回', async () => {
  const signedOut = await start({ models: listed(UNUSABLE) }, 'none');
  expect({ notices: signedOut.notices(), warns: signedOut.warns }).toEqual({ notices: [], warns: [] });

  const w = await start({ models: listed(UNUSABLE) });
  expect(w.notices()).toEqual([NO_USABLE]);
  const signingOut = w.act('openaiSignOut');
  await w.pass(0);
  expect(w.notices()).toEqual([]);
  await signingOut;
});
