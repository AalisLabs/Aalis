import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 浏览器经网络服务的本机代理连网（真 Chromium + 测试自己在本机启动的 http / udp 服务）：
// 浏览器的全部 TCP 连接经本机代理，页面、SharedWorker、Service Worker、页面自己 window.open 出的窗口、重定向的每一跳与
// WebSocket 都经过它，目标按网络服务的出口策略判；WebRTC 不发 UDP。
//
// 取址约定：页面由 127.0.0.1 提供（出口策略里不判地址的主机），「不该到达」的目标写成 http://localhost:端口，与页面同一个
// 服务。代理放过时请求真会落到服务端，所以「服务端收不到」就是被拦的直接证据。页面一侧按 CORS 读回应：服务端的回应允许
// 跨源读，代理回的拒绝不允许，读不到即 blocked。
// 判定不过时，http 的请求收到代理回的拒绝原因（导航停在这一页），https 与 WebSocket 的隧道建不起来。
//
// 不外发：网络服务的域名解析全部由 DNS 替身作答（未知主机一律解析失败），Chrome 自己的后台请求同样经代理、被拒；
// 测试启动的 Chrome 另把 127.0.0.1 以外的主机（含 IP 字面量）映射到本机没有服务的端口，绕过代理直连时也出不了本机。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

const dns = vi.hoisted(() => {
  /** 重绑定主机名被解析的次数：第一次答 ::1，此后答 127.0.0.1 */
  const counts = { rebind: 0 };
  // 只认测试自己的主机名，其余一律解析失败，测试进程不向外发 DNS 查询
  const lookup = vi.fn(async (host: string) => {
    if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'intranet.zz-test') return [{ address: '10.1.2.3', family: 4 }];
    if (host === 'rebind.zz-test') {
      return ++counts.rebind === 1 ? [{ address: '::1', family: 6 }] : [{ address: '127.0.0.1', family: 4 }];
    }
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  });
  return { counts, lookup };
});
vi.mock('node:dns/promises', () => ({ lookup: dns.lookup }));

/** 为真时启动参数去掉插件给的 --webrtc-ip-handling-policy：WebRTC 发 UDP 的对照组用 */
const launchArgs = vi.hoisted(() => ({ dropWebRtcPolicy: false }));

// 测试里启动的 Chrome 追加参数：除 127.0.0.1 外的主机一律映射到 127.0.0.1:1（只作用于浏览器自己解析的连接，经代理的连接由
// 网络服务解析）；WebRTC 不用 mDNS 主机名（否则会向局域网发组播）。
// 不映射成「解析不到」：导航因解析失败出错时，Chrome 会拿公网域名做一次 DNS 探测
vi.mock(
  '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js',
  async importOriginal => {
    // 只声明用到的部分，不经类型导入引用 puppeteer
    type Launch = (options?: { args?: string[] } & Record<string, unknown>) => Promise<unknown>;
    const actual = await importOriginal<{ launch: Launch; default: Record<string, unknown> }>();
    const launch: Launch = options =>
      actual.launch({
        ...options,
        args: [
          ...(options?.args ?? []).filter(
            arg => !(launchArgs.dropWebRtcPolicy && arg.startsWith('--webrtc-ip-handling-policy=')),
          ),
          '--host-resolver-rules=MAP * 127.0.0.1:1, EXCLUDE 127.0.0.1',
          '--disable-features=WebRtcHideLocalIpsWithMdns',
        ],
      });
    return { ...actual, default: { ...actual.default, launch }, launch };
  },
);

const RUN_JS = `
const q = new URLSearchParams(location.search);
const kind = q.get('kind'), target = q.get('target'), tag = q.get('tag');
const probe = url => fetch(url, { mode: 'cors', cache: 'no-store' }).then(() => 'passed', () => 'blocked');
const done = r => fetch('/zz-done/' + tag + '?r=' + encodeURIComponent(r), { cache: 'no-store' });
async function run() {
  if (kind === 'page') return probe(target);
  if (kind === 'ws') {
    return new Promise(resolve => {
      const ws = new WebSocket(target);
      ws.onopen = () => resolve('passed');
      ws.onerror = () => resolve('blocked');
    });
  }
  if (kind === 'rtc') {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: target }] });
    pc.createDataChannel('zz');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => {
      pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve();
      setTimeout(resolve, 3000);
    });
    pc.close();
    return 'gathered';
  }
  if (kind === 'shared') {
    return new Promise(resolve => {
      const worker = new SharedWorker('/shared.js');
      worker.port.onmessage = e => resolve(e.data);
      worker.port.postMessage(target);
    });
  }
  if (kind === 'sw') {
    await navigator.serviceWorker.register('/sw.js');
    const reg = await navigator.serviceWorker.ready;
    return new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = e => resolve(e.data);
      reg.active.postMessage(target, [channel.port2]);
    });
  }
  // popup：新窗口自己探测并回报（插件随即关掉它，不一定来得及），本页不回报
  window.open('/run.html?' + new URLSearchParams({ kind: 'page', target, tag }));
  return null;
}
run().then(r => r === null || done(r), e => done('error:' + e));
`;
const SHARED_JS = `
onconnect = e => {
  const port = e.ports[0];
  port.onmessage = ev =>
    fetch(ev.data, { mode: 'cors', cache: 'no-store' }).then(() => 'passed', () => 'blocked').then(r => port.postMessage(r));
};
`;
const SW_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('message', e =>
  e.waitUntil(
    fetch(e.data, { mode: 'cors', cache: 'no-store' }).then(() => 'passed', () => 'blocked').then(r => e.ports[0].postMessage(r)),
  ),
);
`;
const ROUTES: Record<string, [string, string]> = {
  '/normal.html': ['text/html; charset=utf-8', '<title>普通页</title><body><script src="/normal.js"></script></body>'],
  '/normal.js': ['text/javascript', "document.body.append('zz-子资源已加载');"],
  '/run.html': ['text/html; charset=utf-8', '<title>run</title><body><script src="/run.js"></script></body>'],
  '/run.js': ['text/javascript', RUN_JS],
  '/shared.js': ['text/javascript', SHARED_JS],
  '/sw.js': ['text/javascript', SW_JS],
};

let server: Server;
/** 与 server 同端口、监听 ::1 的第二个服务：不判地址的 IPv6 字面量的目标，也是重绑定用例里第一次解析到的地址 */
let server6: Server;
let udp: UdpSocket;
let port: number;
let origin: string;
const hits: string[] = [];
const hits6: string[] = [];
const udpPackets: string[] = [];

/** 与页面同一个服务、但主机写成 localhost：代理放过时请求会真的落到服务端 */
const secret = (tag: string) => `http://localhost:${port}/zz-secret/${tag}`;
/** 两个服务都算：localhost 也可能连到监听 ::1 的那个 */
const secretHits = (tag: string) => [...hits, ...hits6].filter(p => p === `/zz-secret/${tag}`);

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hits.push(url.pathname + url.search);
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: url.searchParams.get('to') ?? '/' });
      res.end();
      return;
    }
    const route = ROUTES[url.pathname];
    if (route) {
      res.writeHead(200, { 'content-type': route[0], 'cache-control': 'no-store' });
      res.end(route[1]);
      return;
    }
    // 允许跨源读：到达了服务端的探测在页面一侧读得到回应
    res.writeHead(url.pathname.startsWith('/zz-') ? 200 : 404, {
      'content-type': 'text/plain',
      'access-control-allow-origin': '*',
    });
    res.end('zz');
  });
  // WebSocket 握手：记下到达的路径即断开，不必真的建立连接
  server.on('upgrade', (req, socket) => {
    hits.push(`upgrade ${new URL(req.url ?? '/', 'http://x').pathname}`);
    socket.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
  server6 = createServer((req, res) => {
    hits6.push(new URL(req.url ?? '/', 'http://x').pathname);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('zz-v6');
  });
  server6.on('upgrade', (req, socket) => {
    hits6.push(`upgrade ${new URL(req.url ?? '/', 'http://x').pathname}`);
    socket.destroy();
  });
  // 监听失败（没有 IPv6 回环、端口在 ::1 上被占）立即带原因报出，不等到钩子超时
  await new Promise<void>((resolve, reject) => {
    server6.once('error', reject);
    server6.listen(port, '::1', resolve);
  });
  udp = createSocket('udp4');
  udp.on('message', (_msg, rinfo) => udpPackets.push(`${rinfo.address}:${rinfo.port}`));
  await new Promise<void>(resolve => udp.bind(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  udp.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await new Promise<void>(resolve => server6.close(() => resolve()));
});

/** 启动一个装好网络服务（network 是它的插件配置）与浏览器插件的 App，工具 handler 收进返回的表里 */
async function startBrowserTools(
  network: Record<string, unknown>,
): Promise<{ app: App; handlers: Record<string, Handler> }> {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide });
  const handlers: Record<string, Handler> = {};
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: Handler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app, network);
  await app.plugins.register(browserPlugin, { headless: true, defaultTimeout: 20_000 });
  await pluginsSettled(app);
  return { app, handlers };
}

async function navigate(handlers: Record<string, Handler>, url: string): Promise<{ error?: string; text?: string }> {
  return JSON.parse((await handlers.browser_navigate({ url }, toolContext({ sessionId: 's' }))) as string);
}

/** 等页面（或它启动的 worker）把探测结果回报到 /zz-done/<tag> */
async function waitForDone(tag: string, timeoutMs = 30_000): Promise<string> {
  const prefix = `/zz-done/${tag}?r=`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = hits.find(p => p.startsWith(prefix));
    if (hit) return decodeURIComponent(hit.slice(prefix.length));
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`${timeoutMs}ms 内没等到 ${tag} 的回报`);
}

/** 打开 run.html，让页面 / WebSocket / WebRTC / SharedWorker / Service Worker 去访问 target，等它回报 */
async function runScenario(
  handlers: Record<string, Handler>,
  kind: 'page' | 'ws' | 'rtc' | 'shared' | 'sw',
  target: string,
  tag: string,
): Promise<string> {
  const out = await navigate(handlers, `${origin}/run.html?${new URLSearchParams({ kind, target, tag })}`);
  if (out.error) throw new Error(`打开场景页失败: ${out.error}`);
  return waitForDone(tag);
}

describe('出口策略只放行公网地址（默认）：浏览器的连接经本机代理判', () => {
  let app: App | undefined;
  let handlers: Record<string, Handler>;

  beforeAll(async () => {
    ({ app, handlers } = await startBrowserTools({ policy: { trustedHosts: ['127.0.0.1', '::1'] } }));
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  }, 30_000);

  it('正常页面加载不受影响：不判地址的主机的页面与子资源照常加载', async () => {
    const out = await navigate(handlers, `${origin}/normal.html`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('zz-子资源已加载');
  }, 60_000);

  it('trustedHosts 里的主机放行：页面与 SharedWorker 的请求都到达服务端', async () => {
    const allowed = (tag: string) => `${origin}/zz-secret/${tag}`;
    expect(await runScenario(handlers, 'page', allowed('allowed-page'), 'allowed-page')).toBe('passed');
    expect(await runScenario(handlers, 'shared', allowed('allowed-shared'), 'allowed-shared')).toBe('passed');
    expect(secretHits('allowed-page')).toHaveLength(1);
    expect(secretHits('allowed-shared')).toHaveLength(1);
  }, 60_000);

  it('trustedHosts 里的 IPv6 字面量放行', async () => {
    const out = await navigate(handlers, `http://[::1]:${port}/zz-v6-allowed`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('zz-v6');
    expect(hits6).toContain('/zz-v6-allowed');
  }, 60_000);

  it('页面 fetch 回环地址被拦，服务端收不到', async () => {
    expect(await runScenario(handlers, 'page', secret('page'), 'page')).toBe('blocked');
    expect(secretHits('page')).toEqual([]);
  }, 60_000);

  it('写成 IP 字面量的回环地址被拦（IPv4 映射的 IPv6 写法，代理放过时会连到 127.0.0.1）', async () => {
    const target = `http://[::ffff:127.0.0.1]:${port}/zz-secret/mapped`;
    expect(await runScenario(handlers, 'page', target, 'mapped')).toBe('blocked');
    expect(secretHits('mapped')).toEqual([]);
  }, 60_000);

  it('WebSocket 连回环地址被拦，服务端收不到握手', async () => {
    expect(await runScenario(handlers, 'ws', `ws://localhost:${port}/zz-secret/ws`, 'ws')).toBe('blocked');
    expect([...hits, ...hits6]).not.toContain('upgrade /zz-secret/ws');
  }, 60_000);

  it('WebRTC 不发 UDP：页面向本机 STUN 端口收集候选，UDP 服务收不到包', async () => {
    const before = udpPackets.length;
    expect(await runScenario(handlers, 'rtc', `stun:127.0.0.1:${udp.address().port}`, 'rtc')).toBe('gathered');
    expect(udpPackets.slice(before)).toEqual([]);
  }, 60_000);

  it('SharedWorker fetch 回环地址被拦，服务端收不到', async () => {
    expect(await runScenario(handlers, 'shared', secret('shared'), 'shared')).toBe('blocked');
    expect(secretHits('shared')).toEqual([]);
  }, 60_000);

  it('Service Worker fetch 回环地址被拦，服务端收不到', async () => {
    expect(await runScenario(handlers, 'sw', secret('sw'), 'sw')).toBe('blocked');
    expect(secretHits('sw')).toEqual([]);
  }, 60_000);

  it('运行中途由页面 window.open 打开的新窗口随即被关掉，关掉之前发出的请求同样经代理被拦', async () => {
    // 新窗口不一定来得及回报：不等回报，给它足够的时间之后看服务端
    const out = await navigate(
      handlers,
      `${origin}/run.html?${new URLSearchParams({ kind: 'popup', target: secret('popup'), tag: 'popup' })}`,
    );
    expect(out.error).toBeUndefined();
    await new Promise(r => setTimeout(r, 3000));
    expect(secretHits('popup')).toEqual([]);
  }, 60_000);

  it('重定向到回环地址被拦：跳转前一跳到达，跳转目标收不到；导航停在代理回的拒绝原因上', async () => {
    const out = await navigate(handlers, `${origin}/redirect?to=${encodeURIComponent(secret('redirect'))}`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('拒绝访问本机的主机名 localhost');
    expect(hits).toContain(`/redirect?to=${encodeURIComponent(secret('redirect'))}`);
    expect(secretHits('redirect')).toEqual([]);
  }, 60_000);

  it('重定向到局域网与链路本地地址被拦：导航停在代理回的拒绝原因上', async () => {
    const targets = [
      'http://192.168.255.254:8080/',
      'http://10.255.255.1:8080/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fe80::1]:8080/',
    ];
    for (const target of targets) {
      const out = await navigate(handlers, `${origin}/redirect?to=${encodeURIComponent(target)}`);
      expect(out.error, target).toBeUndefined();
      expect(out.text, target).toContain('不是公网单播地址');
    }
  }, 60_000);

  it('重定向到 https 的回环地址被拦：代理不建隧道，导航失败', async () => {
    const out = await navigate(handlers, `${origin}/redirect?to=${encodeURIComponent(`https://localhost:${port}/`)}`);
    expect(out.error).toContain('net::ERR_TUNNEL_CONNECTION_FAILED');
  }, 60_000);

  it('解析到私网的主机名被拦：按解析出的地址判', async () => {
    const out = await navigate(handlers, `${origin}/redirect?to=${encodeURIComponent('http://intranet.zz-test/')}`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('intranet.zz-test 解析得到 10.1.2.3');
    expect(dns.lookup).toHaveBeenCalledWith('intranet.zz-test', expect.objectContaining({ all: true }));
  }, 60_000);

  it('DNS 解析失败按拒绝处理', async () => {
    const out = await navigate(handlers, `${origin}/redirect?to=${encodeURIComponent('http://dnsfail.zz-test/')}`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('getaddrinfo ENOTFOUND dnsfail.zz-test');
    expect(dns.lookup).toHaveBeenCalledWith('dnsfail.zz-test', expect.objectContaining({ all: true }));
  }, 60_000);

  it('拦截之后正常请求照常可用', async () => {
    const out = await navigate(handlers, `${origin}/normal.html`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('zz-子资源已加载');
  }, 60_000);
});

describe('DNS 重绑定：连接时的解析同样要判过', () => {
  let app: App | undefined;
  let handlers: Record<string, Handler>;

  // 策略：::1 放行、127.0.0.1 受限；替身第一次把 rebind.zz-test 答成 ::1，此后答成 127.0.0.1
  beforeAll(async () => {
    ({ app, handlers } = await startBrowserTools({ policy: { blockPrivate: false, denyCidrs: ['127.0.0.1/32'] } }));
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  }, 30_000);

  it('判定时解析到放行的地址、连接时解析到受限的地址：连接被拒，两个服务都收不到请求', async () => {
    const out = await navigate(handlers, `http://rebind.zz-test:${port}/zz-secret/rebind`);
    expect(out.error).toBeUndefined();
    expect(out.text).toContain('rebind.zz-test 解析得到 127.0.0.1，在另外拒绝的网段里');
    expect(dns.counts.rebind).toBeGreaterThanOrEqual(2);
    expect([...hits, ...hits6]).not.toContain('/zz-secret/rebind');
  }, 60_000);
});

describe('出口策略放行私网地址、启动参数去掉 WebRTC 的限制（对照）', () => {
  let app: App | undefined;
  let handlers: Record<string, Handler>;

  beforeAll(async () => {
    launchArgs.dropWebRtcPolicy = true;
    ({ app, handlers } = await startBrowserTools({ policy: { blockPrivate: false } }));
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    launchArgs.dropWebRtcPolicy = false;
  }, 30_000);

  it('页面、SharedWorker 与 WebSocket 访问回环地址都经代理到达服务端', async () => {
    expect(await runScenario(handlers, 'page', secret('open-page'), 'open-page')).toBe('passed');
    expect(await runScenario(handlers, 'shared', secret('open-shared'), 'open-shared')).toBe('passed');
    // 服务端收到握手即断开，页面一侧总是 onerror；到没到达看服务端
    await runScenario(handlers, 'ws', `ws://localhost:${port}/zz-secret/open-ws`, 'open-ws');
    expect(secretHits('open-page')).toHaveLength(1);
    expect(secretHits('open-shared')).toHaveLength(1);
    expect(hits).toContain('upgrade /zz-secret/open-ws');
  }, 60_000);

  it('WebRTC 照常向 STUN 端口发 UDP（第一组「收不到包」的对照）', async () => {
    const before = udpPackets.length;
    expect(await runScenario(handlers, 'rtc', `stun:127.0.0.1:${udp.address().port}`, 'open-rtc')).toBe('gathered');
    expect(udpPackets.length).toBeGreaterThan(before);
  }, 60_000);
});
