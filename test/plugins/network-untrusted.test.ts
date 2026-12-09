import { getEventListeners } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo, getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../packages/core/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 取不可信的网址（fetchUntrusted）：只收 http 与 https，按出口策略判端口、主机名与地址，不是公网单播的拒绝，IPv4 映射与
// NAT64 写法按内嵌的 IPv4 判，一个域名解析出的地址有一个被拒就整个拒；直连时连接只用判过的那次解析；经代理出口时先在本机
// 解析并判，解析不出就拒；跳转手动跟随、每一跳重判，下一跳按 fetch 规范改写，跳转的正文当场取消；解析随 signal 落定；
// 策略写错时一律拒绝；不判地址的主机名单里的主机不判地址、端口照判。
// 解析换成替身（不做真的 DNS 查询）。实现写错时可能真连出去的用例都把默认出口设成假出口，或只连 127.0.0.1 上的本地服务。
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

async function untrusted(config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app, config);
  return networkFor(app, 'fetcher');
}

async function egress(): Promise<FakeEgress> {
  const fake = await fakeEgress();
  closers.push(fake.close);
  return fake;
}

/** 默认出口是假出口的配置：实现漏判时请求落到假出口上，不会连出去 */
const viaFake = (proxy: FakeEgress, policy: Record<string, unknown> = {}) => ({
  egresses: [{ name: 'fake', url: proxy.url }],
  defaultEgress: 'fake',
  policy,
});

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** 127.0.0.1 上随机端口的本地服务：route 按路径答（正文默认 local），记下每个请求与它的正文 */
async function localServer(route: (req: IncomingMessage) => Answer = () => ({})) {
  const seen: IncomingMessage[] = [];
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(req);
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      bodies.push(body);
      const { status = 200, headers = {}, body: answer = 'local' } = route(req);
      res.writeHead(status, headers).end(answer);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, seen, bodies };
}

/** 本地服务的路由：`/<3xx>?to=<Location>` 回那个跳转（带 big 时附 2 MiB 正文），别的照常答 */
function redirector(req: IncomingMessage): Answer {
  const url = new URL(req.url ?? '/', 'http://placeholder');
  const status = Number(url.pathname.slice(1));
  if (!(status >= 300 && status < 400)) return {};
  const body = url.searchParams.has('big') ? Buffer.alloc(2 * 1024 * 1024) : '';
  return { status, headers: { location: url.searchParams.get('to') ?? '' }, body };
}

describe('地址判定', () => {
  it('不是公网单播的地址拒绝；198.18.0.0/15 的报错写明基准测试保留段与 fake-ip', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy));
    answers['fakeip.test'] = [['198.18.3.4']];
    await expect(net.fetchUntrusted('http://10.0.0.1/')).rejects.toThrow(
      '拒绝访问：10.0.0.1 解析得到 10.0.0.1，不是公网单播地址。',
    );
    await expect(net.fetchUntrusted('http://198.18.0.7/')).rejects.toThrow(/198\.18\.0\.0\/15.*基准测试.*fake-ip/);
    await expect(net.fetchUntrusted('http://fakeip.test/')).rejects.toThrow(
      /fakeip\.test 解析得到 198\.18\.3\.4.*fake-ip/,
    );
    await expect(net.fetchUntrusted('http://printer.local/')).rejects.toThrow('拒绝访问本机的主机名 printer.local。');
    await expect(net.fetchUntrusted('http://app.localhost/')).rejects.toThrow('拒绝访问本机的主机名 app.localhost。');
    await expect(net.fetchUntrusted('http://localhost/')).rejects.toThrow('拒绝访问本机的主机名 localhost。');
    await expect(net.fetchUntrusted('file:///etc/hosts')).rejects.toThrow(
      '只能取 http 与 https 的网址，收到的是 file:。',
    );
    await expect(net.fetchUntrusted('not a url')).rejects.toThrow('not a url 不是网址。');
    expect(proxy.hits).toEqual([]);
  });

  it('映射与 NAT64 写法还原成 IPv4 再判', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy, { denyCidrs: ['100.64.0.0/10'] }));
    await expect(net.fetchUntrusted('http://[::ffff:10.0.0.1]/')).rejects.toThrow(/不是公网单播地址/);
    await expect(net.fetchUntrusted('http://[64:ff9b::a00:1]/')).rejects.toThrow(/不是公网单播地址/);
    await expect(net.fetchUntrusted('http://[::ffff:100.64.0.1]/')).rejects.toThrow(/不是公网单播地址/);
    // 内嵌公网 IPv4 的映射写法放行（在 IPv6 的表里它落在 ::/3，按 IPv6 判会被拒）
    const res = await net.fetchUntrusted('http://[::ffff:8.8.8.8]/', { signal: quick() });
    expect(await res.text()).toBe('fake-egress');
    expect(proxy.hits.map(hit => hit.target)).toEqual(['[::ffff:808:808]:80']);
  });

  it('另外拒绝的网段管映射与 NAT64 写法，不受「只放行公网地址」影响', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy, { blockPrivate: false, denyCidrs: ['10.0.0.0/8'] }));
    await expect(net.fetchUntrusted('http://[::ffff:10.1.2.3]/')).rejects.toThrow(/在另外拒绝的网段里/);
    await expect(net.fetchUntrusted('http://[64:ff9b::a01:203]/')).rejects.toThrow(/在另外拒绝的网段里/);
    expect(proxy.hits).toEqual([]);
  });

  it('一个域名解析出的地址有一个被拒就整个拒', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy));
    answers['mixed.test'] = [['8.8.8.8', '10.0.0.1']];
    await expect(net.fetchUntrusted('http://mixed.test/')).rejects.toThrow(
      '拒绝访问：mixed.test 解析得到 10.0.0.1，不是公网单播地址。',
    );
    expect(proxy.hits).toEqual([]);
  });
});

describe('端口', () => {
  it('没写端口的按协议定：http 是 80，https 是 443', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy, { allowedPorts: ['80'] }));
    const res = await net.fetchUntrusted('http://8.8.8.8/', { signal: quick() });
    expect(await res.text()).toBe('fake-egress');
    await expect(net.fetchUntrusted('https://8.8.8.8/')).rejects.toThrow('拒绝访问端口 443：不在只允许的端口里。');
    expect(proxy.hits.map(hit => hit.target)).toEqual(['8.8.8.8:80']);
  });
});

describe('经代理出口', () => {
  it('本机解析不出就拒，不交给代理', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy));
    await expect(net.fetchUntrusted('http://nowhere.test/')).rejects.toThrow(
      /经代理出口取 nowhere\.test 之前要先在本机解析它并判一遍，没有解析出来：getaddrinfo ENOTFOUND nowhere\.test/,
    );
    expect(proxy.hits).toEqual([]);
  });

  it('解析出私网就拒；判过的把主机名交给代理', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy));
    answers['internal.test'] = [['10.1.1.1']];
    answers['public.test'] = [['8.8.8.8']];
    await expect(net.fetchUntrusted('http://internal.test/')).rejects.toThrow(/internal\.test 解析得到 10\.1\.1\.1/);
    const res = await net.fetchUntrusted('http://public.test/', { signal: quick() });
    expect(await res.text()).toBe('fake-egress');
    expect(proxy.hits.map(hit => hit.target)).toEqual(['public.test:80']);
  });
});

describe('直连', () => {
  it('连接只用判过的那次解析：连接时再解析出被拒的地址就不连', async () => {
    const local = await localServer();
    const net = await untrusted({ policy: { blockPrivate: false, denyCidrs: ['10.0.0.0/8'] } });
    // 第一次解析（判定）得到本地服务的地址，连接时那次得到被拒的地址
    answers.localhost = [['127.0.0.1'], ['10.9.9.9']];
    const failed = await net.fetchUntrusted(`http://localhost:${local.port}/`, { signal: quick() }).catch(err => err);
    expect(failed).toBeInstanceOf(TypeError);
    expect(String((failed as TypeError).cause)).toMatch(/localhost 解析得到 10\.9\.9\.9，在另外拒绝的网段里/);
    expect(local.seen).toHaveLength(0);
    // 两次都是本地服务的地址时照常取到，连接用的是替身给的那次解析
    answers.localhost = [['127.0.0.1']];
    const res = await net.fetchUntrusted(`http://localhost:${local.port}/ok`, { signal: quick() });
    expect(await res.text()).toBe('local');
    expect(lookup.mock.calls.filter(([host]) => host === 'localhost')).toHaveLength(4);
  });

  it('关掉自动选族时同样连得上：这时连接时的解析交回三参的旧形式', async () => {
    const local = await localServer();
    const net = await untrusted({ policy: { blockPrivate: false } });
    answers.localhost = [['127.0.0.1']];
    const prev = getDefaultAutoSelectFamily();
    setDefaultAutoSelectFamily(false);
    try {
      const res = await net.fetchUntrusted(`http://localhost:${local.port}/`, { signal: quick() });
      expect(await res.text()).toBe('local');
    } finally {
      setDefaultAutoSelectFamily(prev);
    }
  });
});

describe('跳转', () => {
  it('每一跳重判；跨源去掉凭据头，同源保留；303 改成不带正文的 GET', async () => {
    const other = await localServer();
    const local = await localServer(req => {
      if (req.url === '/to-denied') return { status: 302, headers: { location: `http://127.0.0.2:${other.port}/` } };
      if (req.url === '/cross') return { status: 307, headers: { location: `http://127.0.0.1:${other.port}/landed` } };
      if (req.url === '/same') return { status: 307, headers: { location: '/landed' } };
      if (req.url === '/see-other') return { status: 303, headers: { location: '/landed' } };
      return {};
    });
    const net = await untrusted({ policy: { blockPrivate: false, denyCidrs: ['127.0.0.2'] } });
    const base = `http://127.0.0.1:${local.port}`;
    await expect(net.fetchUntrusted(`${base}/to-denied`)).rejects.toThrow(
      /127\.0\.0\.2 解析得到 127\.0\.0\.2，在另外拒绝的网段里/,
    );
    const credentials = { authorization: 'Bearer secret', cookie: 'sid=1' };
    await net.fetchUntrusted(`${base}/cross`, { method: 'POST', body: 'x', headers: credentials, signal: quick() });
    expect(other.seen.at(-1)?.headers.authorization).toBeUndefined();
    expect(other.seen.at(-1)?.headers.cookie).toBeUndefined();
    expect(other.seen.at(-1)?.method).toBe('POST');
    await net.fetchUntrusted(`${base}/same`, { headers: credentials, signal: quick() });
    expect(local.seen.at(-1)?.url).toBe('/landed');
    expect(local.seen.at(-1)?.headers.authorization).toBe('Bearer secret');
    await net.fetchUntrusted(`${base}/see-other`, {
      method: 'POST',
      body: 'form',
      headers: { 'content-type': 'text/plain' },
      signal: quick(),
    });
    expect(local.seen.at(-1)?.method).toBe('GET');
    expect(local.seen.at(-1)?.headers['content-type']).toBeUndefined();
    expect(local.bodies.at(-1)).toBe('');
  });

  it('至多跟 5 跳，第 6 次跳转报错', async () => {
    const local = await localServer(req => {
      const hop = Number(req.url?.slice(1));
      return hop > 0 ? { status: 302, headers: { location: `/${hop - 1}` } } : {};
    });
    const net = await untrusted({ policy: { blockPrivate: false } });
    const base = `http://127.0.0.1:${local.port}`;
    const res = await net.fetchUntrusted(`${base}/5`, { signal: quick() });
    expect(await res.text()).toBe('local');
    await expect(net.fetchUntrusted(`${base}/6`, { signal: quick() })).rejects.toThrow('跳转超过 5 次。');
  });

  it('跨源（端口不同，或端口相同、主机不同）去掉 Authorization、Cookie、Proxy-Authorization，别的头照带', async () => {
    const a = await localServer(redirector);
    const b = await localServer(redirector);
    const net = await untrusted({ policy: { blockPrivate: false } });
    answers.localhost = [['127.0.0.1']];
    const headers = {
      authorization: 'Bearer zz-placeholder',
      cookie: 'k=v',
      'proxy-authorization': 'Basic zz-placeholder',
      'x-keep': '1',
    };
    for (const [url, landing] of [
      [`http://127.0.0.1:${a.port}/307?to=http://127.0.0.1:${b.port}/land`, b],
      [`http://localhost:${a.port}/301?to=http://127.0.0.1:${a.port}/land`, a],
    ] as const) {
      await net.fetchUntrusted(url, { headers, signal: quick() });
      const got = landing.seen.at(-1);
      expect([got?.url, got?.headers.authorization, got?.headers.cookie, got?.headers['proxy-authorization']]).toEqual([
        '/land',
        undefined,
        undefined,
        undefined,
      ]);
      expect(got?.headers['x-keep']).toBe('1');
    }
  });

  it('301、302 的 POST 与 303 的非 GET、HEAD 改成不带正文的 GET，去掉描述正文的头；别的照原样；同源照带 Authorization', async () => {
    const a = await localServer(redirector);
    const net = await untrusted({ policy: { blockPrivate: false } });
    const bodyHeaders = ['content-encoding', 'content-language', 'content-location', 'content-type'];
    const headers = {
      authorization: 'Bearer zz-placeholder',
      'content-encoding': 'identity',
      'content-language': 'en',
      'content-location': '/zz',
      'content-type': 'application/json',
    };
    for (const [status, method, landed] of [
      [301, 'POST', 'GET'],
      [302, 'POST', 'GET'],
      [303, 'PUT', 'GET'],
      [303, 'HEAD', 'HEAD'],
      [302, 'PUT', 'PUT'],
      [307, 'POST', 'POST'],
      [308, 'PATCH', 'PATCH'],
    ] as const) {
      const body = method === 'HEAD' ? undefined : '{"k":1}';
      await net.fetchUntrusted(`http://127.0.0.1:${a.port}/${status}?to=/land`, {
        method,
        headers,
        body,
        signal: quick(),
      });
      const got = a.seen.at(-1);
      const rewritten = landed !== method;
      expect([got?.url, got?.method, a.bodies.at(-1), got?.headers.authorization], `${status} ${method}`).toEqual([
        '/land',
        landed,
        rewritten ? '' : (body ?? ''),
        'Bearer zz-placeholder',
      ]);
      expect(
        bodyHeaders.filter(name => got?.headers[name] !== undefined),
        `${status} ${method}`,
      ).toEqual(rewritten ? [] : bodyHeaders);
    }
  });

  it('多跳时每一跳在上一跳改写过的请求上再改：跨源 302 之后的同源 307 照旧不带 Authorization、不带正文', async () => {
    const a = await localServer(redirector);
    const b = await localServer(redirector);
    const net = await untrusted({ policy: { blockPrivate: false } });
    const next = encodeURIComponent(`http://127.0.0.1:${b.port}/307?to=/land`);
    await net.fetchUntrusted(`http://127.0.0.1:${a.port}/302?to=${next}`, {
      method: 'POST',
      headers: { authorization: 'Bearer zz-placeholder' },
      body: '{"k":1}',
      signal: quick(),
    });
    const got = b.seen.at(-1);
    expect([got?.url, got?.method, b.bodies.at(-1), got?.headers.authorization]).toEqual([
      '/land',
      'GET',
      '',
      undefined,
    ]);
  });

  it('跳转的正文不读，当场取消，不占着连接', async () => {
    const a = await localServer(redirector);
    const net = await untrusted({ policy: { blockPrivate: false } });
    // 正文要大：小的正文收完连接就回到池里，套接字不会断。不带 signal：它到时中止请求，也会断开这条连接
    const res = await net.fetchUntrusted(`http://127.0.0.1:${a.port}/302?to=/land&big`);
    expect(await res.text()).toBe('local');
    const [redirect] = a.seen;
    await vi.waitFor(() => expect(redirect.socket.destroyed).toBe(true), { timeout: 5_000 });
  });
});

// 解析换成挂住的替身，那一次永不落定（getaddrinfo 取消不了）
describe('解析随 signal 落定', () => {
  const HANGING = 'http://zz-hang.example/';
  const hang = () => new Promise<never>(() => {});

  /** 100 毫秒内落定的拒绝原因；没落定为「还在等」 */
  function settledWithin100ms(fetching: Promise<Response>): Promise<unknown> {
    return Promise.race([
      fetching.then(
        () => '交回了响应',
        (err: unknown) => err,
      ),
      new Promise(resolve => setTimeout(resolve, 100, '还在等')),
    ]);
  }

  it.each<[where: string, url: (port: number) => string, before: () => void, lookups: number]>([
    ['第一跳的地址检查', () => HANGING, () => {}, 1],
    ['跳转之后那一跳的地址检查', port => `http://127.0.0.1:${port}/302?to=${HANGING}`, () => {}, 1],
    // 判定的那次解析得到本地服务的地址，连接时那次挂住：由 fetch 自己的中止管
    [
      '连接时的解析',
      () => HANGING,
      () => lookup.mockImplementationOnce(async () => [{ address: '127.0.0.1', family: 4 }]),
      2,
    ],
  ])('挂在%s上时断开信号：不再等解析，以中止原因拒绝', async (_where, url, before, lookups) => {
    const local = await localServer(redirector);
    const net = await untrusted({ policy: { blockPrivate: false } });
    lookup.mockImplementation(hang);
    before();
    const controller = new AbortController();
    const fetching = net.fetchUntrusted(url(local.port), { signal: controller.signal });
    await expect.poll(() => lookup.mock.calls.length).toBe(lookups);
    const reason = new Error('停下');
    controller.abort(reason);
    expect(await settledWithin100ms(fetching)).toBe(reason);
  });

  it('拿到已经断开的信号时不解析，当场以中止原因拒绝', async () => {
    const net = await untrusted({ policy: { blockPrivate: false } });
    lookup.mockImplementation(hang);
    const reason = new Error('停下');
    expect(await settledWithin100ms(net.fetchUntrusted(HANGING, { signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('解析落定之后摘掉加在 signal 上的监听，成败都摘：一个信号用于多次取时不越积越多', async () => {
    const net = await untrusted({});
    answers['private.test'] = [['10.0.0.1']];
    const { signal } = new AbortController();
    await expect(net.fetchUntrusted('http://private.test/', { signal })).rejects.toThrow(/不是公网单播地址/);
    await expect(net.fetchUntrusted('http://nowhere.test/', { signal })).rejects.toThrow(/ENOTFOUND nowhere\.test/);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });
});

describe('策略写错', () => {
  it('取不可信目标一律拒绝，报错点出写错的那项；固定服务照常', async () => {
    const proxy = await egress();
    const local = await localServer();
    for (const policy of [
      { denyCidrs: ['10.0.0.0/33'] },
      { allowedPorts: ['https'] },
      { trustedHosts: ['http://nas.lan'] },
    ]) {
      const net = await untrusted(viaFake(proxy, policy));
      const field = Object.keys(policy)[0];
      await expect(net.fetchUntrusted('http://192.0.2.1/')).rejects.toThrow(
        new RegExp(`出口策略有误：policy\\.${field} .*取模型、用户或外来消息给的网址一律拒绝`),
      );
      const res = await net.fetchFixed(`http://127.0.0.1:${local.port}/`, { signal: quick() });
      expect(await res.text()).toBe('local');
    }
    expect(proxy.hits).toEqual([]);
  });
});

describe('不判地址的主机', () => {
  it('名单里的主机在「只放行公网地址」开着时也取得到；名单按字面比，名单外的照判', async () => {
    const local = await localServer();
    const net = await untrusted({ policy: { trustedHosts: ['localhost'] } });
    const res = await net.fetchUntrusted(`http://localhost:${local.port}/trusted`, { signal: quick() });
    expect(await res.text()).toBe('local');
    expect(local.seen.map(req => req.url)).toEqual(['/trusted']);
    // 写了 localhost 不等于放行 127.0.0.1
    await expect(net.fetchUntrusted(`http://127.0.0.1:${local.port}/`)).rejects.toThrow(/不是公网单播地址/);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('只允许的端口对名单里的主机照样生效', async () => {
    const local = await localServer();
    const net = await untrusted({ policy: { trustedHosts: ['127.0.0.1'], allowedPorts: ['443'] } });
    await expect(net.fetchUntrusted(`http://127.0.0.1:${local.port}/`)).rejects.toThrow(
      `拒绝访问端口 ${local.port}：不在只允许的端口里。`,
    );
    expect(local.seen).toHaveLength(0);
  });

  it('经代理出口时名单里的主机不做本机预检，直接交给代理', async () => {
    const proxy = await egress();
    const net = await untrusted(viaFake(proxy, { trustedHosts: ['NAS.lan'] }));
    const res = await net.fetchUntrusted('http://nas.lan/', { signal: quick() });
    expect(await res.text()).toBe('fake-egress');
    expect(proxy.hits.map(hit => hit.target)).toEqual(['nas.lan:80']);
    expect(lookup).not.toHaveBeenCalled();
  });
});
