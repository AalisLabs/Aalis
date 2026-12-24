import { Buffer } from 'node:buffer';
import { type Agent, createServer, request, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import networkPlugin from '../../packages/plugin-network/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 网络服务按调用方的插件实例选出口：按实例指定的优先，没指定的走默认出口，默认出口初始是直连；目标是本机回环的一律直连；
// 直连用网络服务自己建的连接器；出口没有定义的实例出站一律拒绝。提供者独占登记，不开第二个实例。
// 经出口的目标写文档用地址 192.0.2.1：假出口自己应答；没经出口时连不上，按短时限失败，不会连出去。
// ════════════════════════════════════════════════════════════

const TARGET = 'http://192.0.2.1/';
const quick = () => AbortSignal.timeout(2000);

const apps: App[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.stop();
  for (const close of closers.splice(0)) await close();
});

async function world(config: Record<string, unknown> = {}): Promise<App> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app, config);
  return app;
}

async function egress(options?: Parameters<typeof fakeEgress>[0]): Promise<FakeEgress> {
  const fake = await fakeEgress(options);
  closers.push(fake.close);
  return fake;
}

/** 127.0.0.1 上随机端口的本地服务，答 local */
async function localServer(): Promise<{ origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.end('local');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

describe('出口的选择', () => {
  it('没指定出口的实例走默认出口，代理要认证时带上账号密码', async () => {
    const proxy = await egress();
    const app = await world({
      egresses: [{ name: 'metered', url: proxy.url, username: 'user@x', password: 'p:w' }],
      defaultEgress: 'metered',
    });
    const net = await networkFor(app, 'plain');
    const res = await net.fetchFixed(TARGET, { signal: quick() });
    expect(await res.text()).toBe('fake-egress');
    const basic = `Basic ${Buffer.from('user@x:p:w').toString('base64')}`;
    expect(proxy.hits).toEqual([{ kind: 'connect', target: '192.0.2.1:80', authorization: basic }]);
  });

  it('指定了出口的实例走指定的出口：调用方的实例 id 由绑定填上', async () => {
    const fallback = await egress();
    const chosen = await egress({ body: 'chosen' });
    const app = await world({
      egresses: [
        { name: 'fallback', url: fallback.url },
        { name: 'chosen', url: chosen.url },
      ],
      defaultEgress: 'fallback',
      instanceEgress: [{ instance: 'assigned', egress: 'chosen' }],
    });
    const assigned = await networkFor(app, 'assigned');
    const res = await assigned.fetchFixed(TARGET, { signal: quick() });
    expect(await res.text()).toBe('chosen');
    expect(chosen.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
    expect(fallback.hits).toEqual([]);
  });

  it('默认出口初始为直连', async () => {
    const app = await world();
    const net = await networkFor(app, 'plain');
    expect(net.routeFor('192.0.2.1')).toEqual({ kind: 'direct' });
  });

  it('routeFor 交出代理出口的地址与账号密码', async () => {
    const app = await world({
      egresses: [{ name: 'p', url: 'http://10.0.0.8:3128', username: 'u', password: 's' }],
      defaultEgress: 'p',
    });
    const net = await networkFor(app, 'plain');
    expect(net.routeFor('db.example')).toEqual({
      kind: 'proxy',
      host: '10.0.0.8',
      port: 3128,
      username: 'u',
      password: 's',
    });
  });

  it('连本机回环一律直连，不论实例选了哪个出口', async () => {
    const proxy = await egress();
    const local = await localServer();
    const app = await world({ egresses: [{ name: 'p', url: proxy.url }], defaultEgress: 'p' });
    const net = await networkFor(app, 'plain');
    const res = await net.fetchFixed(`${local.origin}/fixed`, { signal: quick() });
    expect(await res.text()).toBe('local');
    expect(local.hits).toEqual(['/fixed']);
    for (const host of ['localhost', 'app.localhost', '127.0.0.53', '[::1]', '::1', '::ffff:127.0.0.1']) {
      expect(net.routeFor(host), host).toEqual({ kind: 'direct' });
    }
    expect(net.routeFor('192.0.2.1').kind).toBe('proxy');
    expect(proxy.hits).toEqual([]);
  });

  it('直连传网络服务自己的连接器，不落到全局连接器上', async () => {
    const seen: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { dispatcher?: unknown }) => {
        seen.push(init?.dispatcher);
        return new Response('ok');
      }),
    );
    const app = await world({ policy: { blockPrivate: false } });
    const net = await networkFor(app, 'plain');
    await net.fetchFixed(TARGET);
    await net.fetchUntrusted(TARGET);
    const global = (globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')];
    expect(seen).toHaveLength(2);
    for (const dispatcher of seen) {
      expect(dispatcher).toBeDefined();
      expect(dispatcher).not.toBe(global);
    }
  });

  it.each([
    ['直连、判过地址', { policy: { blockPrivate: false } }],
    ['直连、不判地址的主机', { policy: { trustedHosts: [new URL(TARGET).hostname] } }],
    [
      '经代理出口',
      { egresses: [{ name: 'p', url: 'http://127.0.0.1:9' }], defaultEgress: 'p', policy: { blockPrivate: false } },
    ],
  ])('取不可信的网址（%s）：连接器留着等响应头与读响应体的默认时限，对方停住的不会一直挂着', async (_way, config) => {
    const sent = vi.fn(async (_url: unknown, _init?: { dispatcher?: object }) => new Response('ok'));
    vi.stubGlobal('fetch', sent);
    const net = await networkFor(await world(config), 'plain');
    await net.fetchUntrusted(TARGET);
    const dispatcher = sent.mock.calls[0]?.[1]?.dispatcher;
    if (!dispatcher) throw new Error('请求没有带连接器');
    // undici 把构造参数记在描述为 options 的 symbol 属性上（经代理的在它里面那个连接器上），没有公开的读法；没给的按它的默认，
    // 各 300 秒
    const at = (owner: object, name: string) =>
      Object.getOwnPropertySymbols(owner)
        .filter(key => key.description === name)
        .map(key => Reflect.get(owner, key))[0];
    const options = at(at(dispatcher, 'proxy agent') ?? dispatcher, 'options');
    expect(options).toBeDefined();
    expect([options.headersTimeout, options.bodyTimeout]).toEqual([undefined, undefined]);
  });

  it('出口名对不上的实例出站一律拒绝，别的实例照常', async () => {
    const proxy = await egress();
    const app = await world({
      egresses: [{ name: 'p', url: proxy.url }],
      defaultEgress: 'p',
      instanceEgress: [{ instance: 'typo', egress: 'nowhere' }],
    });
    const typo = await networkFor(app, 'typo');
    const plain = await networkFor(app, 'plain');
    const refused = /插件实例 typo 的出口 nowhere 没有定义/;
    await expect(typo.fetchFixed(TARGET)).rejects.toThrow(refused);
    await expect(typo.fetchUntrusted(TARGET)).rejects.toThrow(refused);
    expect(() => typo.agentFor(TARGET)).toThrow(refused);
    expect(() => typo.routeFor('localhost')).toThrow(refused);
    expect(() => typo.childEnv({})).toThrow(refused);
    expect(proxy.hits).toEqual([]);
    expect(plain.routeFor('192.0.2.1').kind).toBe('proxy');
  });
});

describe('agentFor', () => {
  /** 经 agent 发一个请求，交回状态码；upgrade 为真时发 WebSocket 升级请求 */
  function send(agent: Agent, upgrade: boolean): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const req = request({
        host: '192.0.2.1',
        port: 80,
        path: '/',
        agent,
        signal: quick(),
        headers: upgrade
          ? {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
            }
          : {},
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on('response', res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('经代理出口时走 CONNECT 隧道，普通请求与 WebSocket 升级都经它的出口', async () => {
    const proxy = await egress({ upgrade: 'accept' });
    const app = await world({
      egresses: [{ name: 'p', url: proxy.url, username: 'u', password: 's' }],
      defaultEgress: 'p',
    });
    const net = await networkFor(app, 'plain');
    expect(await send(net.agentFor('http://192.0.2.1/'), false)).toBe(200);
    expect(await send(net.agentFor('ws://192.0.2.1/'), true)).toBe(101);
    const basic = `Basic ${Buffer.from('u:s').toString('base64')}`;
    expect(proxy.hits).toEqual([
      { kind: 'connect', target: '192.0.2.1:80', authorization: basic },
      { kind: 'connect', target: '192.0.2.1:80', authorization: basic },
    ]);
  });

  it('https 与 wss 的连接池在 CONNECT 隧道上做 TLS', async () => {
    const proxy = await egress();
    const app = await world({ egresses: [{ name: 'p', url: proxy.url }], defaultEgress: 'p' });
    const net = await networkFor(app, 'plain');
    for (const url of ['https://192.0.2.1/', 'wss://192.0.2.1/']) {
      const agent = net.agentFor(url);
      // 假出口收到 TLS 握手即关隧道，请求随之失败；没做 TLS 时它会当明文请求答 200
      await expect(
        new Promise<number>((resolve, reject) => {
          const req = httpsRequest({ host: '192.0.2.1', port: 443, path: '/', agent, signal: quick() }, res => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on('error', reject);
          req.end();
        }),
      ).rejects.toThrow();
    }
    expect(proxy.tlsHellos).toEqual(['192.0.2.1:443', '192.0.2.1:443']);
  });

  it('代理不答 200 时连接失败，报错写明出口与目标', async () => {
    const refusing = createServer();
    refusing.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
    await new Promise<void>(resolve => refusing.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>(resolve => refusing.close(() => resolve())));
    const url = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}`;
    const app = await world({ egresses: [{ name: 'p', url }], defaultEgress: 'p' });
    const net = await networkFor(app, 'plain');
    await expect(send(net.agentFor('http://192.0.2.1/'), false)).rejects.toThrow(
      /代理出口 p 没有建立到 192\.0\.2\.1:80 的隧道：代理回应 403/,
    );
  });

  it('目标是本机回环时直连', async () => {
    const proxy = await egress();
    const local = await localServer();
    const app = await world({ egresses: [{ name: 'p', url: proxy.url }], defaultEgress: 'p' });
    const net = await networkFor(app, 'plain');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${local.origin}/agent`, { agent: net.agentFor(local.origin), signal: quick() }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(200);
    expect(local.hits).toEqual(['/agent']);
    expect(proxy.hits).toEqual([]);
  });
});

describe('独占登记', () => {
  it('第二家提供 network 报独占冲突', async () => {
    const app = await world();
    await app.plugins.register(
      definePlugin({
        name: 'intruder',
        uses: { provide },
        apply({ provide }) {
          provide.use(network, {} as never);
        },
      }),
    );
    expect(app.plugins.getPlugin('intruder')?.failure).toMatchObject({
      code: 'exclusive-conflict',
      service: 'network',
    });
  });

  it('开第二个实例：它提供 network 时同样报独占冲突，头一个照常', async () => {
    const app = await world();
    await app.plugins.register(networkPlugin, {}, '@aalis/plugin-network:second');
    expect(app.plugins.getPlugin('@aalis/plugin-network:second')?.failure).toMatchObject({
      code: 'exclusive-conflict',
      service: 'network',
    });
    expect(app.plugins.getPlugin('@aalis/plugin-network')?.state).toBe('active');
  });
});
