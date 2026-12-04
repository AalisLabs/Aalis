import { request, type Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';

// ════════════════════════════════════════════════════════════
// 网络服务的监听（serve）：每个请求先核对主机名（IP 地址、localhost、监听地址或主机白名单里的），不在的回 421；改状态的请求与
// 升级请求带了 Origin 的，要与 Host 同源，不是的回 403；不过的不交给处理函数。监听地址不是本机回环时要打开「允许监听本机以外的
// 地址」，关着时拒绝、不监听。开出的端口登记给触及（命令在沙箱里拒连），服务关闭时撤回。用例只在 127.0.0.1 上听；本机以外的监听地址用文档用地址 192.0.2.1：本机没有这个地址，真去听会失败。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const app of apps.splice(0)) await app.stop();
});

async function world(config: Record<string, unknown> = {}): Promise<App> {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerNetwork(app, config);
  return app;
}

/** 以 instance 为调用方在 127.0.0.1 的随机端口上开监听，交回端口与交到处理函数的请求、升级请求 */
async function serving(config: Record<string, unknown> = {}, instance = 'web') {
  const net = await networkFor(await world(config), instance);
  const seen: string[] = [];
  const upgrades: string[] = [];
  const server = await net.serve(
    { host: '127.0.0.1', port: 0 },
    {
      request: (req, res) => {
        seen.push(`${req.method} ${req.url}`);
        res.end('ok');
      },
      upgrade: (req, socket) => {
        upgrades.push(req.url ?? '');
        socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      },
    },
  );
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, seen, upgrades };
}

/** 发一个请求，交回状态码与正文；headers 里的 host 替换默认的 Host */
function send(
  port: number,
  { method = 'GET', path = '/', headers = {} }: { method?: string; path?: string; headers?: Record<string, string> },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
      });
      res.once('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

/** 发一个 WebSocket 升级请求，交回状态码：升级成了是 101 */
function upgrade(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      agent: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers },
    });
    req.once('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.once('response', res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once('error', reject);
    req.end();
  });
}

/** 照原样发一段请求文本，交回应答的状态码：用来发 node 的 http 客户端发不出的请求（不带 Host） */
function sendRaw(port: number, text: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.end(text));
    let head = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      head += chunk;
    });
    socket.once('close', () => resolve(Number(head.split(' ')[1])));
    socket.once('error', reject);
  });
}

describe('主机名', () => {
  it('主机名不在名单里回 421，不交给处理函数；主机白名单里的照收，不分大小写、不看端口', async () => {
    const { port, seen } = await serving({ inbound: { allowedHosts: ['app.example'] } });
    const refused = await send(port, { path: '/rebind', headers: { host: `evil.example:${port}` } });
    expect(refused.status).toBe(421);
    expect(refused.body).toMatch(/请求的主机名不在认的名单里/);
    expect((await send(port, { path: '/a', headers: { host: 'app.example' } })).status).toBe(200);
    expect((await send(port, { path: '/b', headers: { host: 'APP.example:8443' } })).status).toBe(200);
    expect(seen).toEqual(['GET /a', 'GET /b']);
  });

  it('主机白名单里有一项写错时整个名单回落成空的，只认 IP 地址、localhost 与监听地址', async () => {
    const { port } = await serving({ inbound: { allowedHosts: ['app.example', 'https://app.example'] } });
    expect((await send(port, { headers: { host: 'app.example' } })).status).toBe(421);
    expect((await send(port, { headers: { host: `localhost:${port}` } })).status).toBe(200);
  });

  it('IP 形式的 Host 与 localhost 照收', async () => {
    const { port, seen } = await serving();
    for (const host of [`192.168.1.5:${port}`, `[::1]:${port}`, `localhost:${port}`, `127.0.0.1:${port}`]) {
      expect((await send(port, { headers: { host } })).status).toBe(200);
    }
    expect(seen).toHaveLength(4);
  });

  it('没有 Host 的请求回 421，不交给处理函数', async () => {
    // HTTP/1.1 的请求不带 Host 时 node 自己先回 400，到不了核对；HTTP/1.0 可以不带
    const { port, seen } = await serving();
    expect(await sendRaw(port, 'GET /nohost HTTP/1.0\r\n\r\n')).toBe(421);
    expect(seen).toEqual([]);
  });

  it('出口没有定义的实例照常能开监听', async () => {
    const { port } = await serving({ instanceEgress: [{ instance: 'typo', egress: 'nowhere' }] }, 'typo');
    expect((await send(port, {})).status).toBe(200);
  });
});

describe('来源', () => {
  it('改状态的请求带了不同源的 Origin 回 403；同源的、不带 Origin 的与不改状态的照收', async () => {
    const { port, seen } = await serving();
    const host = `127.0.0.1:${port}`;
    const crossed = await send(port, { method: 'POST', path: '/x', headers: { host, origin: 'http://evil.example' } });
    expect(crossed.status).toBe(403);
    expect(crossed.body).toMatch(/请求来源与本服务不同源/);
    expect(
      (await send(port, { method: 'POST', path: '/same', headers: { host, origin: `http://${host}` } })).status,
    ).toBe(200);
    expect((await send(port, { method: 'POST', path: '/none', headers: { host } })).status).toBe(200);
    expect((await send(port, { path: '/get', headers: { host, origin: 'http://evil.example' } })).status).toBe(200);
    expect(seen).toEqual(['POST /same', 'POST /none', 'GET /get']);
  });

  it('Origin 与 Host 两边去掉默认端口再比：http 的 80、https 的 443 写不写都算同源，默认端口对不上协议的不算', async () => {
    const { port, seen } = await serving({ inbound: { allowedHosts: ['a.example'] } });
    const post = (host: string, origin: string) => send(port, { method: 'POST', headers: { host, origin } });
    expect((await post('a.example:80', 'http://a.example')).status).toBe(200);
    expect((await post('a.example', 'http://a.example:80')).status).toBe(200);
    expect((await post('a.example:443', 'https://a.example')).status).toBe(200);
    expect((await post('a.example', 'https://a.example:443')).status).toBe(200);
    expect((await post('a.example:443', 'http://a.example')).status).toBe(403);
    expect(seen).toHaveLength(4);
  });

  it('IP 形式的 Origin 不自动放行，要与 Host 同源', async () => {
    const { port, seen } = await serving();
    const host = `127.0.0.1:${port}`;
    for (const origin of [`http://192.168.1.5:${port}`, 'http://127.0.0.1:1']) {
      expect((await send(port, { method: 'POST', headers: { host, origin } })).status).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it('升级请求同样核对主机名与来源，不过的不交给处理函数', async () => {
    const { port, upgrades } = await serving();
    const host = `127.0.0.1:${port}`;
    expect(await upgrade(port, { host, origin: 'http://evil.example' })).toBe(403);
    expect(await upgrade(port, { host: 'evil.example', origin: 'http://evil.example' })).toBe(421);
    expect(await upgrade(port, { host, origin: `http://${host}` })).toBe(101);
    expect(await upgrade(port, { host })).toBe(101);
    expect(upgrades).toEqual(['/ws', '/ws']);
  });
});

describe('监听地址', () => {
  it('本机回环只认回环的 IP 地址与 localhost：*.localhost 这样要解析的名字同样要打开开关，不去解析', async () => {
    // 端口给的是 listen 当场就报错的值：没在前面拒掉的话报的是端口错，也不会去解析这个名字
    const net = await networkFor(await world(), 'web');
    await expect(net.serve({ host: 'app.localhost', port: 70000 }, { request: () => {} })).rejects.toThrow(
      '监听地址 app.localhost 不是本机回环地址',
    );
  });

  it('监听地址不是本机回环时要打开开关：关着时拒绝、不监听，打开之后才去听', async () => {
    const closed = await networkFor(await world(), 'web');
    await expect(closed.serve({ host: '192.0.2.1', port: 0 }, { request: () => {} })).rejects.toThrow(
      '监听地址 192.0.2.1 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。',
    );
    // 打开之后去听：本机没有这个地址，失败在监听这一步
    const open = await networkFor(await world({ inbound: { listenBeyondLoopback: true } }), 'web');
    await expect(open.serve({ host: '192.0.2.1', port: 0 }, { request: () => {} })).rejects.toThrow(/EADDRNOTAVAIL/);
  });

  it('打开开关之后核对照旧', async () => {
    const { port, seen } = await serving({ inbound: { listenBeyondLoopback: true } });
    expect((await send(port, { headers: { host: 'evil.example' } })).status).toBe(421);
    const host = `127.0.0.1:${port}`;
    expect((await send(port, { method: 'POST', headers: { host, origin: 'http://evil.example' } })).status).toBe(403);
    expect(seen).toEqual([]);
  });
});

describe('开出的端口登记给触及', () => {
  it('开出的监听端口登记成命令在沙箱里拒连的本机端口，服务关闭时撤回', async () => {
    const app = await world();
    const guarded: number[] = [];
    app.bind({ provide }).provide.use(reach, {
      guardLocalPort(port: number) {
        guarded.push(port);
        return () => guarded.splice(guarded.indexOf(port), 1);
      },
    } as never);
    const net = await networkFor(app, 'web');
    const server = await net.serve({ host: '127.0.0.1', port: 0 }, { request: () => {} });
    const { port } = server.address() as AddressInfo;
    expect(guarded).toEqual([port]);
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(guarded).toEqual([]);
  });
});
