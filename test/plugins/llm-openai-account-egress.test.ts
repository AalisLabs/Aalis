import { afterEach, expect, it, vi } from 'vitest';
import { ModelHandle } from '../../packages/api-llm/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import type { Account } from '../../packages/plugin-llm-openai-account/src/account.js';
import account from '../../packages/plugin-llm-openai-account/src/index.js';
import { ResponsesClient } from '../../packages/plugin-llm-openai-account/src/responses.js';
import { resolveSource, type TextRef } from '../../packages/schema-i18n/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { pageHost } from '../fixtures/page-host.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-llm-openai-account 的出站都经网络服务、按本实例的出口走：登录服务（续期、用授权码换令牌、取吊销地址）与模型服务
// （模型列表、生成）的地址写死在代码里（https），经假出口建隧道，假出口收到 TLS 握手即关、不往外连；消息里网址形式的图片先经
// fetchUntrusted 取回（文档用地址 192.0.2.2，假出口应答）。登录回调口开在本机回环上，不经出口。用例只许连本机回环，实现退回
// 直连时连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

const CRED = 'pluginData:/llm-openai-account/credentials.json';

function credentials(expiresIn: number) {
  return {
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    clientId: 'oaiapp_saved',
    session: { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + expiresIn },
  };
}

async function start(egressUrl: string, expiresIn: number) {
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egressUrl }],
    instanceEgress: [{ instance: account.name, egress: 'out' }],
  });
  const host = app.bind({ provide });
  host.provide.use(storage, memoryStorage(new Map([[CRED, JSON.stringify(credentials(expiresIn))]])));
  const pages = pageHost();
  cleanups.push(pages.dispose);
  host.provide.use(webuiServer, pages.service);
  await app.plugins.register(account, {});
  return pages;
}

it('取模型列表、用授权码换令牌、退出时取吊销地址、续期都经它的出口', async () => {
  // 模型列表取不到，后台再取的等待不走：再取不混进下面数的请求
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const egress = await fakeEgress();
  cleanups.push(egress.close);
  // access 还有一小时：启动时直接取模型列表
  const pages = await start(egress.url, 3600_000);

  await pages.act('openai-account', 'openaiSignIn');
  const markdown = resolveSource(await pages.data<TextRef>('openai-account', 'openaiSignInLink'));
  const authorize = new URL(/\((https:[^)]+)\)/.exec(markdown)?.[1] ?? '');
  const q = Object.fromEntries(authorize.searchParams);
  await fetch(`${q.redirect_uri}?${new URLSearchParams({ code: 'c', state: q.state, client_id: 'oaiapp_saved' })}`);
  await pages.act('openai-account', 'openaiSignOut');

  // access 只剩一分钟：启动时先续期
  await start(egress.url, 60_000);

  expect(egress.hits.map(hit => hit.target)).toEqual([
    'api.openai.com:443', // 启动：模型列表
    'auth.openai.com:443', // 登录回调：用授权码换令牌
    'api.openai.com:443', // 换令牌没成、原来的登录还在：按登录状态更新模型列表
    'auth.openai.com:443', // 退出登录：取吊销地址
    'auth.openai.com:443', // 第二次启动：续期
  ]);
  expect(egress.tlsHellos).toEqual(egress.hits.map(hit => hit.target));
});

it('生成请求与消息里网址形式的图片经它的出口', async () => {
  const egress = await fakeEgress();
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: account.name, egress: 'out' }],
    policy: { blockPrivate: false },
  });
  const network = await networkFor(app, account.name);
  const signedIn = {
    token: async () => ({ token: 'at', clientId: 'c' }),
    signal: new AbortController().signal,
  } as unknown as Account;
  const client = new ResponsesClient(signedIn, network, silentLogger(), new AbortController().signal, 5000);
  const model = new ModelHandle(client, 'gpt-a', account.name, 1000, undefined, [], undefined);

  await model
    .chat({ messages: [{ role: 'user', content: '看图', images: ['http://192.0.2.2/cat.png'] }] })
    .catch(() => {});

  expect(egress.hits.map(hit => hit.target)).toEqual(['192.0.2.2:80', 'api.openai.com:443']);
});
