import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createNetServer, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../packages/core/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 只放行公网地址的本机代理（publicProxy）：收 CONNECT 与绝对地址形式的 http 请求，目标按取不可信网址的规则判（端口、
// 不判地址的主机、本机的主机名、地址），判过的按调用方实例的出口转出：经代理出口的向它发 CONNECT，目标是本机回环的直连，
// 直连时连接只用判过的那次解析。同一个出口的调用方拿到同一个地址，网络服务关闭时代理随之关闭。
// 解析换成替身；判错时可能连出去的用例都把默认出口设成假出口，或只连 127.0.0.1 上的本地服务。
// ════════════════════════════════════════════════════════════

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));

/** 替身解析的表：主机名 → 依次各次解析的结果（最后一项一直重复）；不在表里的按 ENOTFOUND 失败 */
let answers: Record<string, string[][]> = {};
beforeEach(() => {
  answers = {};
  lookup.mockReset();
  lookup.mockImplementation(async (host: string) => {
    const queue = answers[host];
    if (!queue) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    const addresses = queue.length > 1 ? queue.shift()! : queue[0];
    return addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  });
});

const quick = () => AbortSignal.timeout(2000);

const apps: App[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const close of closers.splice(0)) await close();
});

async function world(config: Record<string, unknown>): Promise<App> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app, config);
  return app;
}

async function egress(): Promise<FakeEgress> {
  const fake = await fakeEgress();
  closers.push(fake.close);
  return fake;
}

/** 默认出口是假出口的配置：漏判时连接落到假出口上，不会连出去 */
const viaFake = (proxy: FakeEgress, policy: Record<string, unknown> = {}) => ({
  egresses: [{ name: 'fake', url: proxy.url }],
  defaultEgress: 'fake',
  policy,
});

/** 127.0.0.1 上随机端口的本地服务，答 local，记下每个请求的路径；开着的连接随用例结束断开 */
async function localServer(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.end('local');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as AddressInfo).port, seen };
}

/** 经本机代理发 CONNECT：代理答 200 时在隧道上发一个 GET，交回正文；不答 200 时交回状态码 */
function connectVia(proxy: string, target: string): Promise<{ status: number; body?: string }> {
  const { hostname, port } = new URL(proxy);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'CONNECT', path: target, signal: quick() });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0 });
        return;
      }
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        data += chunk;
      });
      socket.once('end', () => resolve({ status: 200, body: data.slice(data.indexOf('\r\n\r\n') + 4) }));
      socket.once('error', reject);
      socket.write(`GET / HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
    });
    req.once('error', reject);
    req.end();
  });
}

/** 经本机代理发绝对地址形式的 GET，交回状态码与正文 */
function getVia(proxy: string, url: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(proxy);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, path: url, agent: false, signal: quick() }, res => {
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

describe('判目标', () => {
  it('经它连内网地址被拒，不交给出口', async () => {
    const proxy = await egress();
    const app = await world(viaFake(proxy));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await connectVia(address, '10.0.0.1:443')).toEqual({ status: 403 });
    expect(await connectVia(address, '[::ffff:10.0.0.1]:443')).toEqual({ status: 403 });
    expect(await connectVia(address, '198.18.0.7:443')).toEqual({ status: 403 });
    expect(proxy.hits).toEqual([]);
  });

  it('绝对地址形式的 http 请求同样判，回应写明原因；不是绝对地址的 http 请求回 400', async () => {
    const proxy = await egress();
    const app = await world(viaFake(proxy));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    expect(await getVia(address, 'http://10.0.0.1/admin')).toEqual({
      status: 403,
      body: '拒绝访问：10.0.0.1 解析得到 10.0.0.1，不是公网单播地址。',
    });
    expect((await getVia(address, '/admin')).status).toBe(400);
    expect(proxy.hits).toEqual([]);
  });

  it('端口不在只允许的里面被拒', async () => {
    const proxy = await egress();
    const app = await world(viaFake(proxy, { blockPrivate: false, allowedPorts: ['443'] }));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    expect(await connectVia(address, '192.0.2.1:8080')).toEqual({ status: 403 });
    expect((await getVia(address, 'http://192.0.2.1/')).status).toBe(403);
    expect(await connectVia(address, '192.0.2.1:443')).toEqual({ status: 200, body: 'fake-egress' });
    expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:443']);
  });

  it('不判地址的主机名单同样生效：名单里的本机地址取得到，只允许的端口照判', async () => {
    const local = await localServer();
    const proxy = await egress();
    const app = await world(viaFake(proxy, { trustedHosts: ['127.0.0.1'], allowedPorts: [String(local.port)] }));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    expect(await connectVia(address, `127.0.0.1:${local.port}`)).toEqual({ status: 200, body: 'local' });
    expect(await connectVia(address, `localhost:${local.port}`)).toEqual({ status: 403 });
    expect(await connectVia(address, '127.0.0.1:1')).toEqual({ status: 403 });
    expect(local.seen).toEqual(['/']);
    expect(proxy.hits).toEqual([]);
  });

  it('出口没有定义或出口策略写错时不交出地址', async () => {
    const app = await world({ instanceEgress: [{ instance: 'typo', egress: 'nowhere' }] });
    await expect((await networkFor(app, 'typo')).publicProxy()).rejects.toThrow(
      /插件实例 typo 的出口 nowhere 没有定义/,
    );
    const broken = await world({ policy: { denyCidrs: ['not-a-range'] } });
    await expect((await networkFor(broken, 'browser')).publicProxy()).rejects.toThrow(
      /出口策略有误：policy\.denyCidrs not-a-range 不是网段/,
    );
  });
});

describe('转出', () => {
  it('判过的目标按调用方的出口转出：两种请求都向出口发 CONNECT', async () => {
    // 目标是解析到 127.0.0.1 的域名：只看字面，不算回环，照样经出口；没经出口时会直连到本地服务，不会连出去
    const local = await localServer();
    const proxy = await egress();
    const app = await world(viaFake(proxy, { blockPrivate: false }));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    answers['service.test'] = [['127.0.0.1']];
    const target = `service.test:${local.port}`;
    expect(await connectVia(address, target)).toEqual({ status: 200, body: 'fake-egress' });
    expect(await getVia(address, `http://${target}/page`)).toEqual({ status: 200, body: 'fake-egress' });
    expect(proxy.hits).toEqual([
      { kind: 'connect', target, authorization: undefined },
      { kind: 'connect', target, authorization: undefined },
    ]);
    expect(local.seen).toEqual([]);
  });

  it('「只放行公网地址」关着时回环直连，不经出口', async () => {
    const local = await localServer();
    const proxy = await egress();
    const app = await world(viaFake(proxy, { blockPrivate: false }));
    const address = await (await networkFor(app, 'browser')).publicProxy();
    expect(await connectVia(address, `127.0.0.1:${local.port}`)).toEqual({ status: 200, body: 'local' });
    expect(await getVia(address, `http://127.0.0.1:${local.port}/absolute`)).toEqual({ status: 200, body: 'local' });
    expect(local.seen).toEqual(['/', '/absolute']);
    expect(proxy.hits).toEqual([]);
  });

  it('目标回的状态码转不出去时断开这个请求，代理照常工作', async () => {
    // Node 的 http 客户端收下 099 这样的状态码，转给客户端时写不出去
    const odd = createNetServer(socket => socket.once('data', () => socket.end('HTTP/1.1 099 Odd\r\n\r\n')));
    await new Promise<void>(resolve => odd.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>(resolve => odd.close(() => resolve())));
    const local = await localServer();
    const app = await world({ policy: { blockPrivate: false } });
    const address = await (await networkFor(app, 'browser')).publicProxy();
    await expect(getVia(address, `http://127.0.0.1:${(odd.address() as AddressInfo).port}/`)).rejects.toThrow();
    expect(await getVia(address, `http://127.0.0.1:${local.port}/after`)).toEqual({ status: 200, body: 'local' });
  });

  it('直连时连接只用判过的那次解析：连接时再解析出被拒的地址就不连', async () => {
    const local = await localServer();
    const app = await world({ policy: { blockPrivate: false, denyCidrs: ['10.0.0.0/8'] } });
    const address = await (await networkFor(app, 'browser')).publicProxy();
    // 第一次解析（判定）得到本地服务的地址，连接时那次得到被拒的地址
    answers.localhost = [['127.0.0.1'], ['10.9.9.9']];
    expect(await connectVia(address, `localhost:${local.port}`)).toEqual({ status: 502 });
    expect(local.seen).toEqual([]);
    answers.localhost = [['127.0.0.1']];
    expect(await connectVia(address, `localhost:${local.port}`)).toEqual({ status: 200, body: 'local' });
    expect(lookup.mock.calls.filter(([host]) => host === 'localhost')).toHaveLength(4);
  });
});

describe('地址与关闭', () => {
  it('同一个出口的调用方拿到同一个地址；网络服务关闭时代理随之关闭，开着的隧道断开', async () => {
    const local = await localServer();
    const proxy = await egress();
    const app = await world({
      egresses: [{ name: 'p', url: proxy.url }],
      instanceEgress: [{ instance: 'other', egress: 'p' }],
      policy: { blockPrivate: false },
    });
    const first = await (await networkFor(app, 'first')).publicProxy();
    expect(await (await networkFor(app, 'second')).publicProxy()).toBe(first);
    expect(await (await networkFor(app, 'other')).publicProxy()).not.toBe(first);

    // 开一条到本地服务的隧道并留着
    const { hostname, port } = new URL(first);
    const tunnel = await new Promise<Socket>((resolve, reject) => {
      const req = request({ host: hostname, port, method: 'CONNECT', path: `127.0.0.1:${local.port}` });
      req.once('connect', (_res, socket) => resolve(socket));
      req.once('error', reject);
      req.end();
    });
    const closed = new Promise<void>(resolve => tunnel.once('close', () => resolve()));
    tunnel.on('error', () => {});

    await app.stop();
    await closed;
    await expect(connectVia(first, '192.0.2.1:443')).rejects.toThrow(/ECONNREFUSED/);
    expect(proxy.hits).toEqual([]);
  });
});

/**
 * 127.0.0.1 上只说原始字节的目标：收到第一段数据后交给 on。open 是此刻开着的连接，用例结束时都断开；allowHalfOpen 为真时收到对方
 * 的结束后仍可接着写
 */
async function rawTarget(
  on: (socket: Socket) => void,
  allowHalfOpen = false,
): Promise<{ port: number; open: Set<Socket> }> {
  const open = new Set<Socket>();
  const server = createNetServer({ allowHalfOpen }, socket => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => {});
    socket.once('data', () => on(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(async () => {
    for (const socket of open) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, open };
}

/** 本机回环直连的代理（「只放行公网地址」关着） */
async function loopbackProxy(): Promise<{ app: App; host: string; port: number }> {
  const app = await world({ policy: { blockPrivate: false } });
  const { hostname, port } = new URL(await (await networkFor(app, 'browser')).publicProxy());
  return { app, host: hostname, port: Number(port) };
}

const until = async (done: () => boolean, ms: number) => {
  for (const start = Date.now(); !done() && Date.now() - start < ms; ) await new Promise(r => setTimeout(r, 20));
  return done();
};

describe('连接的收尾', () => {
  it('绝对地址形式的请求：目标发了一半正文就断开，客户端随之断开，不一直等', async () => {
    const proxy = await loopbackProxy();
    const target = await rawTarget(socket => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n0123456789');
      setTimeout(() => socket.destroy(), 50);
    });
    const outcome = await new Promise<string>(resolve => {
      const req = request(
        { host: proxy.host, port: proxy.port, path: `http://127.0.0.1:${target.port}/`, agent: false },
        res => {
          res.on('data', () => {});
          res.on('error', () => {});
          res.on('close', () => resolve(`closed complete=${res.complete}`));
        },
      );
      req.on('error', err => resolve(`error ${err.message}`));
      req.end();
      setTimeout(() => {
        resolve('still waiting');
        req.destroy();
      }, 2000);
    });
    expect(outcome).toBe('closed complete=false');
  });

  it('隧道：目标发完就关时，客户端照样收齐；之后客户端再发的照读丢掉，等它结束才关，不留下连接', async () => {
    const proxy = await loopbackProxy();
    const size = 8 * 1024 * 1024;
    const target = await rawTarget(socket => socket.end(Buffer.alloc(size, 'a')));
    // 进程里开着的 TCP 连接数：前面用例留下的关完之后从 0 数起
    const tcp = () => process.getActiveResourcesInfo().filter(kind => kind === 'TCPSocketWrap').length;
    await until(() => tcp() === 0, 1500);
    const before = tcp();
    const head = 'HTTP/1.1 200 Connection Established\r\n\r\n'.length;
    let got = -head;
    const errors: string[] = [];
    // 收到对方的结束后还能接着写：看代理这一侧是结束了（照读）还是拆掉了（再写就被重置）
    const client = connect({ host: proxy.host, port: proxy.port, allowHalfOpen: true });
    client.on('error', err => errors.push(err.message));
    client.on('data', chunk => {
      got += chunk.length;
    });
    const ended = new Promise<void>(resolve => client.once('end', () => resolve()));
    const closed = new Promise<void>(resolve => client.once('close', () => resolve()));
    // 先不读：写往客户端的数据积在代理那一侧
    client.pause();
    client.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: x\r\n\r\nGO`);
    await new Promise(resolve => setTimeout(resolve, 300));
    client.resume();
    await ended;
    expect(got).toBe(size);
    client.write('MORE');
    await new Promise(resolve => setTimeout(resolve, 100));
    client.write('MORE');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(errors).toEqual([]);
    client.end();
    await closed;
    expect(errors).toEqual([]);
    expect(await until(() => tcp() === before, 1500), '代理两侧的连接都关了').toBe(true);
  }, 30_000);

  it('隧道：客户端先结束、随后断开，代理往它写出错时到目标的连接随之断开，目标还在发也不留着', async () => {
    const proxy = await loopbackProxy();
    // 目标收到对方的结束后照样一直往回发，从不结束
    const target = await rawTarget(socket => {
      const timer = setInterval(() => socket.write(Buffer.alloc(1024, 'x')), 10);
      socket.once('close', () => clearInterval(timer));
    }, true);
    const client = connect({ host: proxy.host, port: proxy.port });
    client.on('error', () => {});
    client.on('data', () => {});
    client.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: x\r\n\r\nGO`);
    expect(await until(() => target.open.size === 1, 1500)).toBe(true);
    client.end();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(target.open.size).toBe(1);
    client.destroy();
    expect(await until(() => target.open.size === 0, 1500)).toBe(true);
  });

  it('绝对地址形式的请求：目标回完不关连接、客户端也还连着时，到目标的连接照样关掉', async () => {
    const proxy = await loopbackProxy();
    const target = await rawTarget(socket =>
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok'),
    );
    const client = connect({ host: proxy.host, port: proxy.port });
    client.on('error', () => {});
    let text = '';
    client.setEncoding('utf8');
    client.on('data', chunk => {
      text += chunk;
    });
    client.write(
      `GET http://127.0.0.1:${target.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: keep-alive\r\n\r\n`,
    );
    expect(await until(() => text.endsWith('ok'), 1500)).toBe(true);
    expect(await until(() => target.open.size === 0, 1500)).toBe(true);
    client.destroy();
  });

  it('转给目标的请求去掉逐跳的头（Connection 与它列出的头、Keep-Alive、TE、Trailer、Upgrade、代理凭据），回完之后到目标的连接关掉', async () => {
    const proxy = await loopbackProxy();
    const seen: IncomingHttpHeaders[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((req, res) => {
      seen.push(req.headers);
      res.end('ok');
    });
    // 目标自己从不关空闲的连接：关不关全看代理
    server.keepAliveTimeout = 0;
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    closers.push(
      () =>
        new Promise<void>(resolve => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const { port } = server.address() as AddressInfo;
    const hops = [
      'Connection: keep-alive, X-Hop',
      'X-Hop: 1',
      'Keep-Alive: timeout=5',
      'TE: trailers',
      'Trailer: X-Tail',
      'Upgrade: h2c',
      'Proxy-Authorization: Basic eDp5',
      'Proxy-Connection: keep-alive',
    ];
    for (let i = 0; i < 5; i++) {
      // 原样写出请求：Node 的 http 客户端不许不分块的请求带 Trailer
      const reply = await new Promise<string>(resolve => {
        let text = '';
        const socket = connect({ host: proxy.host, port: proxy.port });
        socket.setEncoding('utf8');
        socket.on('data', chunk => {
          text += chunk;
          if (text.endsWith('ok')) {
            socket.destroy();
            resolve(text);
          }
        });
        socket.write(
          `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${hops.join('\r\n')}\r\nX-Kept: 1\r\n\r\n`,
        );
      });
      expect(reply).toMatch(/^HTTP\/1\.1 200/);
    }
    expect(seen).toHaveLength(5);
    for (const headers of seen) {
      expect(headers['x-kept']).toBe('1');
      for (const name of [
        'x-hop',
        'keep-alive',
        'te',
        'trailer',
        'upgrade',
        'proxy-authorization',
        'proxy-connection',
      ]) {
        expect(headers[name], name).toBeUndefined();
      }
      // Node 的 http 客户端不经连接池时自己写上 Connection: close
      expect(headers.connection).toBe('close');
    }
    expect(await until(() => sockets.size === 0, 1500)).toBe(true);
  });

  it('网络服务关闭时，到目标的连接一起断开：开着的隧道与正在转发的请求', async () => {
    const proxy = await loopbackProxy();
    // 目标收到请求后只回响应头，正文一直不发完
    const target = await rawTarget(socket => socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n'));
    const tunnel = connect({ host: proxy.host, port: proxy.port });
    tunnel.on('error', () => {});
    tunnel.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: x\r\n\r\nGO`);
    const forwarded = request({
      host: proxy.host,
      port: proxy.port,
      path: `http://127.0.0.1:${target.port}/`,
      agent: false,
    });
    forwarded.on('error', () => {});
    forwarded.on('response', res => res.on('error', () => {}));
    forwarded.end();
    expect(await until(() => target.open.size === 2, 1500)).toBe(true);
    await proxy.app.stop();
    expect(await until(() => target.open.size === 0, 1500)).toBe(true);
  });
});
