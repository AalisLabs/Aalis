import { ADDRCONFIG, promises as dns, type LookupAddress } from 'node:dns';
import { getEventListeners } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { type AddressInfo, getDefaultAutoSelectFamily, type Socket, setDefaultAutoSelectFamily } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertAddressesSafe,
  assertPortAllowed,
  assertSafeHost,
  assertSafeUrl,
  isPrivateAddress,
  isPrivateHost,
  pinnedLookup,
  safeFetch,
  setNetworkPolicy,
} from '../../packages/util-network-guard/src/index.js';

// ════════════════════════════════════════════════════════════
// util-network-guard：SSRF 安全 fetch（统一原语）
//   字面 IP 用例不触 DNS，确定性。重定向用 stub fetch 验证逐跳校验，用本机服务验证跟随时怎么改写请求。
// ════════════════════════════════════════════════════════════

const mkRes = (status: number, location?: string): Response =>
  ({
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'location' ? (location ?? null) : null) },
  }) as unknown as Response;

// 策略是进程级单例：每例后复位到默认（拦私网、无 CIDR、不限端口），防跨用例污染。
// stubGlobal 装的 fetch 只有 unstubAllGlobals 收得掉，restoreAllMocks 收不掉——
// 漏收会让后面真连接的用例拿到上一例的假 fetch。
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setNetworkPolicy({});
});

describe('isPrivateAddress（含从 tools-api 并入的 CGNAT / benchmark 段）', () => {
  it('私网 / 回环 / 链路本地 / 元数据 → true', () => {
    for (const ip of [
      '10.0.0.1',
      '127.0.0.1',
      '0.0.0.0',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '::1',
      'fc00::1',
      'fe80::1',
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
  });
  it('CGNAT 100.64/10 与 benchmark 198.18/15 → true（并入的新段）', () => {
    expect(isPrivateAddress('100.64.0.1')).toBe(true);
    expect(isPrivateAddress('100.127.255.255')).toBe(true);
    expect(isPrivateAddress('198.18.0.1')).toBe(true);
    expect(isPrivateAddress('198.19.255.255')).toBe(true);
    expect(isPrivateAddress('100.63.0.1')).toBe(false); // 100.63 不在 CGNAT
    expect(isPrivateAddress('198.20.0.1')).toBe(false);
  });
  it('公网 IP → false；解析失败 → true（按危险处理）', () => {
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('1.1.1.1')).toBe(false);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });
  it('不是公网单播的 IPv6 一律算私网（每个网段一个样本）', () => {
    for (const ip of [
      'febf::1', // 链路本地 fe80::/10 里不以 fe80: 开头的
      'fec0::1', // 站点本地
      'ff02::1', // 组播
      '100::1', // 丢弃段
      '4000::1', // 2000::/3 之外的 4000::/2
      '2001:0:4136:e378::1', // Teredo
      '2001:db8::1', // 文档段
      '3fff::1', // 文档段
      '64:ff9b:1::1', // 本地 NAT64 前缀
      '::7f00:1', // IPv4 兼容写法
      '2002:808:808::1', // 6to4（内嵌的是公网 8.8.8.8，整段照拒）
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it('非规范写法和带 zone id 的照样判', () => {
    // 后三个 % 之前超过 39 个字符：node:net 会把这一段截短，不能原样交给 BlockList
    for (const ip of [
      '0::1',
      '0:0:0:0:0:0:0:1',
      '::1%lo0',
      'fe80::1%en0',
      'fe80:0000:0000:0000:0000:0000:100.200.30.4%en0',
      'fc00:0000:0000:0000:0000:0000:100.200.30.4%en0',
      '0000:0000:0000:0000:0000:ffff:127.0.0.10%lo0',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it('IPv4 映射与 NAT64 写法按那个 IPv4 判', () => {
    for (const ip of ['64:ff9b::a00:1', '64:ff9b::10.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['64:ff9b::808:808', '::ffff:808:808', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
  it('IPv4 的协议段和文档段 → true', () => {
    for (const ip of ['192.0.0.9', '192.0.2.1', '198.51.100.1', '203.0.113.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it('公网单播的 IPv6 照旧放行', () => {
    // 2001:200::1 紧挨着 2001::/23 外面
    for (const ip of ['2606:4700:4700::1111', '2001:200::1', '2400:cb00::1']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe('isPrivateHost（字符串级 host 判定）', () => {
  it('localhost / *.localhost / 0.0.0.0 → true', () => {
    expect(isPrivateHost('localhost')).toBe(true);
    expect(isPrivateHost('foo.localhost')).toBe(true);
    expect(isPrivateHost('0.0.0.0')).toBe(true);
    expect(isPrivateHost('')).toBe(true);
  });
  it('私网 IP 字面量（含 [] 包裹的 IPv6）→ true', () => {
    expect(isPrivateHost('192.168.1.1')).toBe(true);
    expect(isPrivateHost('[::1]')).toBe(true);
  });
  it('公网域名 / 公网 IP → false（域名留给 DNS 解析后再判）', () => {
    expect(isPrivateHost('example.com')).toBe(false);
    expect(isPrivateHost('8.8.8.8')).toBe(false);
  });
});

describe('assertSafeUrl', () => {
  it('拒绝非 http(s) 协议', async () => {
    await expect(assertSafeUrl('ftp://example.com/')).rejects.toThrow(/http\/https/);
    await expect(assertSafeUrl('file:///etc/passwd')).rejects.toThrow();
    await expect(assertSafeUrl('not a url')).rejects.toThrow(/非法 URL/);
  });

  it('拒绝私网/回环/元数据字面 IP（含 IPv6 字面量）', async () => {
    await expect(assertSafeUrl('http://127.0.0.1/')).rejects.toThrow(/私网|回环/);
    await expect(assertSafeUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow();
    await expect(assertSafeUrl('http://10.0.0.5/')).rejects.toThrow();
    await expect(assertSafeUrl('http://[::1]/')).rejects.toThrow();
  });

  it('放行公网字面 IP', async () => {
    await expect(assertSafeUrl('http://1.1.1.1/x')).resolves.toBeInstanceOf(URL);
  });
});

describe('可配网络出口策略（setNetworkPolicy）', () => {
  it('denyCidrs：命中配置网段的公网 IP 被拒（私网默认仍拦）', async () => {
    setNetworkPolicy({ denyCidrs: ['1.1.1.0/24'] });
    await expect(assertSafeUrl('http://1.1.1.1/')).rejects.toThrow(/受限网段/);
    await expect(assertSafeUrl('http://8.8.8.8/')).resolves.toBeInstanceOf(URL); // 不在网段，放行
  });

  it('allowedPorts：仅放行白名单端口，其余拒（默认端口按协议推断）', async () => {
    setNetworkPolicy({ allowedPorts: [80, 443] });
    await expect(assertSafeUrl('https://1.1.1.1/')).resolves.toBeInstanceOf(URL); // 默认 443
    await expect(assertSafeUrl('http://1.1.1.1/')).resolves.toBeInstanceOf(URL); // 默认 80
    await expect(assertSafeUrl('http://1.1.1.1:6379/')).rejects.toThrow(/端口/); // 内网常见 Redis 口被拦
  });

  it('assertPortAllowed：未配置 allowedPorts 时不限；配置后只放行列表里的端口（自管连接直接调用）', () => {
    expect(() => assertPortAllowed(6379)).not.toThrow();
    setNetworkPolicy({ allowedPorts: [443] });
    expect(() => assertPortAllowed(443)).not.toThrow();
    expect(() => assertPortAllowed(6379)).toThrow('拒绝访问端口 6379（不在允许列表）');
  });

  it('blockPrivate:false：放行私网/localhost（本地自动化场景的总开关）', async () => {
    setNetworkPolicy({ blockPrivate: false });
    await expect(assertSafeUrl('http://127.0.0.1/')).resolves.toBeInstanceOf(URL);
    // 但 denyCidrs 仍可单独点名拦截
    setNetworkPolicy({ blockPrivate: false, denyCidrs: ['127.0.0.0/8'] });
    await expect(assertSafeUrl('http://127.0.0.1/')).rejects.toThrow(/受限网段/);
  });

  it('denyCidrs 认 IPv6 网段，不写前缀长度的是单个地址；IPv6 网段不管 IPv4 地址', async () => {
    setNetworkPolicy({ denyCidrs: ['2606:4700::/32', '2400:cb00::1'] });
    await expect(assertSafeUrl('http://[2606:4700:4700::1111]/')).rejects.toThrow(/受限网段/);
    await expect(assertSafeUrl('http://[2400:cb00::1]/')).rejects.toThrow(/受限网段/);
    await expect(assertSafeUrl('http://[2400:cb00::2]/')).resolves.toBeInstanceOf(URL);
    expect(() => assertAddressesSafe('x', ['2606:4700:0000:0000:0000:0000:100.200.30.4%en0'])).toThrow(/受限网段/);
    setNetworkPolicy({ denyCidrs: ['::/0'] });
    await expect(assertSafeUrl('http://8.8.8.8/')).resolves.toBeInstanceOf(URL);
  });

  it('IPv4 网段也管 IPv4 映射与 NAT64 写法', () => {
    setNetworkPolicy({ blockPrivate: false, denyCidrs: ['127.0.0.0/8'] });
    for (const addr of ['::ffff:7f00:1', '64:ff9b::7f00:1']) {
      expect(() => assertAddressesSafe('x', [addr]), addr).toThrow(/受限网段/);
    }
  });

  it('null 与没写一样：blockPrivate 照拦私网，denyCidrs、allowedPorts 不限', () => {
    expect(setNetworkPolicy({ blockPrivate: null, denyCidrs: null, allowedPorts: null } as never)).toBeUndefined();
    expect(() => assertAddressesSafe('x', ['1.1.1.1'])).not.toThrow();
    expect(() => assertAddressesSafe('x', ['127.0.0.1'])).toThrow(/私网/);
    expect(() => assertPortAllowed(6379)).not.toThrow();
  });

  it.each([
    ['abc', 'network 的 "abc" 不是对象'],
    [['10.0.0.0/8'], 'network 的 ["10.0.0.0/8"] 不是对象'],
    [{ allowed_ports: [443] }, 'allowed_ports 的 [443] 不起作用'],
    [{ blockPrivate: 'false' }, 'blockPrivate 的 "false" 不是布尔'],
    [{ denyCidrs: ['10.0.0.0/33'] }, 'denyCidrs 的 "10.0.0.0/33"'],
    [{ denyCidrs: ['fd00::/129'] }, 'denyCidrs 的 "fd00::/129"'],
    [{ denyCidrs: ['10.0.0.0/'] }, 'denyCidrs 的 "10.0.0.0/"'],
    [{ denyCidrs: ['10.0.0.0/8/1'] }, 'denyCidrs 的 "10.0.0.0/8/1"'],
    [{ denyCidrs: ['not-a-cidr'] }, 'denyCidrs 的 "not-a-cidr"'],
    [
      { denyCidrs: ['fe80:0000:0000:0000:0000:0000:100.200.30.4%x/64'] },
      'denyCidrs 的 "fe80:0000:0000:0000:0000:0000:100.200.30.4%x/64"',
    ],
    [{ denyCidrs: [8] }, 'denyCidrs 的 8'],
    [{ denyCidrs: '10.0.0.0/8' }, 'denyCidrs 的 "10.0.0.0/8" 不是列表'],
    [{ allowedPorts: ['443'] }, 'allowedPorts 的 "443"'],
    [{ allowedPorts: [0] }, 'allowedPorts 的 0'],
    [{ allowedPorts: [70000] }, 'allowedPorts 的 70000'],
    [{ allowedPorts: [80.5] }, 'allowedPorts 的 80.5'],
    [{ allowedPorts: [Infinity] }, 'allowedPorts 的 Infinity'],
    [{ allowedPorts: 443 }, 'allowedPorts 的 443 不是列表'],
  ])('网络策略写错一处，读策略的断言都抛点名原值的错：%j', async (cfg, named) => {
    // 不抛错，交回读策略的断言抛的那一句：「网络策略配置有误：<字段> 的 <原值> …」
    const problem = setNetworkPolicy(cfg as never);
    expect(problem).toContain(`网络策略配置有误：${named}`);
    expect(() => assertPortAllowed(443)).toThrow(problem);
    expect(() => assertAddressesSafe('x', ['1.1.1.1'])).toThrow(problem);
    await expect(assertSafeHost('1.1.1.1')).rejects.toThrow(problem);
    await expect(assertSafeUrl('http://1.1.1.1/')).rejects.toThrow(problem);
    // 注入一份写对的即恢复
    setNetworkPolicy({ denyCidrs: ['1.1.1.0/24'] });
    expect(() => assertAddressesSafe('x', ['1.1.1.1'])).toThrow(/受限网段/);
    expect(() => assertAddressesSafe('x', ['8.8.8.8'])).not.toThrow();
  });
});

describe('safeFetch 逐跳重定向校验', () => {
  it('2xx 直接返回', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mkRes(200)));
    const res = await safeFetch('http://1.1.1.1/');
    expect(res.status).toBe(200);
  });

  it('30x 跳到内网 → 拦截（堵住重定向绕过）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mkRes(302, 'http://169.254.169.254/latest/meta-data/')));
    await expect(safeFetch('http://1.1.1.1/')).rejects.toThrow(/私网|回环|拒绝/);
  });

  it('强制 redirect:manual 与 pin dispatcher 传给底层 fetch，并透传 init', async () => {
    const f = vi.fn().mockResolvedValue(mkRes(200));
    vi.stubGlobal('fetch', f);
    await safeFetch('http://1.1.1.1/', { headers: { 'x-test': '1' } });
    expect(f).toHaveBeenCalledWith(
      'http://1.1.1.1/',
      expect.objectContaining({ redirect: 'manual', headers: { 'x-test': '1' }, dispatcher: expect.anything() }),
    );
  });
});

describe('safeFetch 跟随重定向时按 fetch 规范改写请求', () => {
  interface Landed {
    method: string;
    headers: IncomingHttpHeaders;
    body: string;
  }
  const landed: Landed[] = [];
  const redirectSockets: Socket[] = [];
  const servers: Server[] = [];

  // 本机服务：`/<3xx>?to=<Location>` 回那个跳转（带 `big` 时附 2 MiB 正文），`/land` 记下落地请求的方法、请求头与正文
  const start = async (): Promise<number> => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://placeholder');
        if (url.pathname === '/land') {
          landed.push({ method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() });
          res.end('ok');
          return;
        }
        redirectSockets.push(req.socket);
        res.writeHead(Number(url.pathname.slice(1)), { location: url.searchParams.get('to') ?? '' });
        res.end(url.searchParams.has('big') ? Buffer.alloc(2 * 1024 * 1024) : undefined);
      });
    });
    servers.push(server);
    // 不绑定 host：理由同下面真连接的用例
    await new Promise<void>(resolve => server.listen(0, resolve));
    return (server.address() as AddressInfo).port;
  };

  afterEach(async () => {
    landed.length = 0;
    redirectSockets.length = 0;
    for (const server of servers.splice(0)) {
      // 先断掉还开着的连接：没取消的跳转正文还在写，直接 close 会一直等它
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('跨源去掉 Authorization、Cookie、Proxy-Authorization，其余请求头照带', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const a = await start();
    const b = await start();
    const headers = {
      authorization: 'Bearer zz-placeholder',
      cookie: 'k=v',
      'proxy-authorization': 'Basic zz-placeholder',
      'x-keep': '1',
    };
    for (const [url, init] of [
      [`http://localhost:${a}/307?to=http://localhost:${b}/land`, { method: 'POST', headers }], // 端口不同
      [`http://localhost:${a}/301?to=http://127.0.0.1:${a}/land`, { headers }], // 端口相同、主机不同
    ] as const) {
      await (await safeFetch(url, init)).text();
      const got = landed.at(-1)?.headers;
      expect([got?.authorization, got?.cookie, got?.['proxy-authorization'], got?.['x-keep']]).toEqual([
        undefined,
        undefined,
        undefined,
        '1',
      ]);
    }
  });

  it('301、302 的 POST 与 303 的非 GET、HEAD 改成不带正文的 GET，去掉描述正文的头；同源照带 Authorization', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const a = await start();
    const bodyHeaders = ['content-encoding', 'content-language', 'content-location', 'content-type'];
    const headers = {
      authorization: 'Bearer zz-placeholder',
      'content-encoding': 'identity',
      'content-language': 'en',
      'content-location': '/zz',
      'content-type': 'application/json',
    };
    for (const [status, method] of [
      [301, 'POST'],
      [302, 'POST'],
      [303, 'PUT'],
    ] as const) {
      await (await safeFetch(`http://localhost:${a}/${status}?to=/land`, { method, headers, body: '{"k":1}' })).text();
      const got = landed.at(-1);
      expect([got?.method, got?.body, got?.headers.authorization]).toEqual(['GET', '', 'Bearer zz-placeholder']);
      expect(
        bodyHeaders.filter(name => got?.headers[name] !== undefined),
        `${status}`,
      ).toEqual([]);
    }
    await safeFetch(`http://localhost:${a}/303?to=/land`, { method: 'HEAD', headers });
    expect([landed.at(-1)?.method, landed.at(-1)?.headers.authorization]).toEqual(['HEAD', 'Bearer zz-placeholder']);
  });

  it('其余照原样：302 的 PUT、307 的 POST、308 的 PATCH 保留方法、正文与 Content-Type', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const a = await start();
    for (const [status, method] of [
      [302, 'PUT'],
      [307, 'POST'],
      [308, 'PATCH'],
    ] as const) {
      const init = { method, headers: { 'content-type': 'application/json' }, body: '{"k":1}' };
      await (await safeFetch(`http://localhost:${a}/${status}?to=/land`, init)).text();
      const got = landed.at(-1);
      expect([got?.method, got?.body, got?.headers['content-type']]).toEqual([method, '{"k":1}', 'application/json']);
    }
  });

  it('多跳时每一跳在上一跳改写过的请求上再改：跨源 302 之后的同源 307 照旧不带 Authorization、不带正文', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const a = await start();
    const b = await start();
    const next = encodeURIComponent(`http://127.0.0.1:${b}/307?to=/land`);
    const init = { method: 'POST', headers: { authorization: 'Bearer zz-placeholder' }, body: '{"k":1}' };
    await (await safeFetch(`http://localhost:${a}/302?to=${next}`, init)).text();
    const got = landed.at(-1);
    expect([got?.method, got?.body, got?.headers.authorization]).toEqual(['GET', '', undefined]);
  });

  it('跳转的正文不读，当场取消，不占着连接', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const a = await start();
    // 正文要大：小的正文 undici 收完就把连接放回池里，套接字不会断
    const res = await safeFetch(`http://localhost:${a}/302?to=/land&big`);
    expect(await res.text()).toBe('ok');
    const [socket] = redirectSockets;
    await vi.waitFor(() => expect(socket.destroyed).toBe(true), { timeout: 5_000 });
  });
});

// 域名解析换成替身，挂住的那一次永不落定（getaddrinfo 取消不了），不出网
describe('域名解析随 signal 落定', () => {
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

  it.each<[where: string, url: string, before: () => void, lookups: number]>([
    ['第一跳的地址检查', HANGING, () => {}, 1],
    [
      '跳转之后那一跳的地址检查',
      'http://1.1.1.1/',
      () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mkRes(302, HANGING))),
      1,
    ],
    // 地址检查解析出公网地址，连接时 pinnedLookup 再解析的那一次挂住：由 fetch 自己的中止管
    [
      '连接时的解析',
      HANGING,
      () => vi.mocked(dns.lookup).mockImplementationOnce((async () => [{ address: '1.1.1.1', family: 4 }]) as never),
      2,
    ],
  ])('safeFetch 挂在%s上时断开信号：不再等解析，以中止原因拒绝', async (_where, url, before, lookups) => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(hang);
    before();
    const controller = new AbortController();
    const fetching = safeFetch(url, { signal: controller.signal });
    await expect.poll(() => lookup.mock.calls.length).toBe(lookups);
    const reason = new Error('停下');
    controller.abort(reason);
    expect(await settledWithin100ms(fetching)).toBe(reason);
  });

  it('safeFetch 拿到已经断开的信号时不解析，当场以中止原因拒绝', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(hang);
    const reason = new Error('停下');
    expect(await settledWithin100ms(safeFetch(HANGING, { signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('解析落定之后摘掉加在 signal 上的监听：一个信号用于多次检查时不越积越多', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '1.1.1.1', family: 4 }]) as never);
    const { signal } = new AbortController();
    await assertSafeHost('zz-hang.example', signal);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('解析失败之后同样摘掉加在 signal 上的监听', async () => {
    const failure = Object.assign(new Error('getaddrinfo ENOTFOUND zz-hang.example'), { code: 'ENOTFOUND' });
    vi.spyOn(dns, 'lookup').mockRejectedValue(failure);
    const { signal } = new AbortController();
    await expect(assertSafeHost('zz-hang.example', signal)).rejects.toBe(failure);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });
});

describe('assertAddressesSafe（pin dispatcher 与 assertSafeHost 共用的地址校验，堵 rebinding）', () => {
  it('全公网地址 → 不抛', () => {
    expect(() => assertAddressesSafe('x.com', ['1.1.1.1', '8.8.8.8'])).not.toThrow();
  });
  it('含私网/回环/元数据 → 抛（rebinding 到内网会在连接前被此判定拦下）', () => {
    expect(() => assertAddressesSafe('x.com', ['127.0.0.1'])).toThrow(/私网/);
    expect(() => assertAddressesSafe('x.com', ['1.1.1.1', '169.254.169.254'])).toThrow(/私网/);
    expect(() => assertAddressesSafe('x.com', ['10.0.0.1'])).toThrow();
  });
  it('denyCidrs 命中 → 抛；blockPrivate:false 时私网放行、denyCidrs 仍拦', () => {
    setNetworkPolicy({ denyCidrs: ['1.1.1.0/24'] });
    expect(() => assertAddressesSafe('x.com', ['1.1.1.1'])).toThrow(/受限网段/);
    setNetworkPolicy({ blockPrivate: false });
    expect(() => assertAddressesSafe('x.com', ['127.0.0.1'])).not.toThrow();
    setNetworkPolicy({ blockPrivate: false, denyCidrs: ['127.0.0.0/8'] });
    expect(() => assertAddressesSafe('x.com', ['127.0.0.1'])).toThrow(/受限网段/);
  });
});

// ════════════════════════════════════════════════════════════
// pinnedLookup 的回调契约 + 真实 dispatcher 端到端
//
// 回调形状由 Node 的 net 按 `options.all` 决定，不是固定的：happy-eyeballs
// （autoSelectFamily，Node 20+ 默认开）下带 all、要 `{address,family}[]`；关掉时
// 不带 all、要旧的三参形式。押注单一形状 → safeFetch 对**任何** URL 抛
// ERR_INVALID_IP_ADDRESS，而上层只看到笼统的 `TypeError: fetch failed`。
// 两个档位各有一条端到端用例守着。
//
// 本文件其余用例都 stub 掉 global fetch，dispatcher 从来没被走过，
// 这正是上面那个缺陷得以逃逸的口子。下面这条启动本地服务真连一次堵住它。
// ════════════════════════════════════════════════════════════
describe('pinnedLookup 与真实连接', () => {
  const UNDICI_OPTIONS = { hints: ADDRCONFIG, all: true } as const;

  it('options.all 时交回 { address, family } 数组，而非裸地址串', async () => {
    setNetworkPolicy({ blockPrivate: false }); // localhost 走 /etc/hosts，不出网；afterEach 复位
    const got = await new Promise<string | LookupAddress[]>((resolve, reject) => {
      pinnedLookup('localhost', UNDICI_OPTIONS, (err, list) => {
        if (err) reject(err);
        else resolve(list);
      });
      setTimeout(() => reject(new Error('lookup 回调未触发')), 5000);
    });
    expect(Array.isArray(got)).toBe(true);
    const addresses = got as LookupAddress[];
    expect(addresses.length).toBeGreaterThan(0);
    for (const a of addresses) {
      expect(typeof a.address).toBe('string');
      expect(a.address.length).toBeGreaterThan(0);
      expect([4, 6]).toContain(a.family);
    }
  });

  it('safeFetch 真的连得上（走 undici dispatcher，不 stub fetch）', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    // 不绑定 host：localhost 首个解析是 ::1，只听 127.0.0.1 会让关掉 happy-eyeballs 的那档连不上
    await new Promise<void>(resolve => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    // 用 localhost 而非字面 IP：字面 IP 不触发 DNS，就绕开了 pinnedLookup
    setNetworkPolicy({ blockPrivate: false });
    try {
      const res = await safeFetch(`http://localhost:${port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('pong');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('关掉 happy-eyeballs 时也连得上（另一种回调形状）', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    // 不绑定 host：localhost 首个解析是 ::1，只听 127.0.0.1 会让关掉 happy-eyeballs 的那档连不上
    await new Promise<void>(resolve => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const prev = getDefaultAutoSelectFamily();
    setDefaultAutoSelectFamily(false);
    setNetworkPolicy({ blockPrivate: false });
    try {
      const res = await safeFetch(`http://localhost:${port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('pong');
    } finally {
      setDefaultAutoSelectFamily(prev);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('无 options.all 时交回裸地址串 + family（Node 的旧三参形式）', async () => {
    setNetworkPolicy({ blockPrivate: false });
    const { address, family } = await new Promise<{ address: unknown; family: unknown }>((resolve, reject) => {
      pinnedLookup('localhost', { hints: ADDRCONFIG }, (err, addr, fam) => {
        if (err) reject(err);
        else resolve({ address: addr, family: fam });
      });
      setTimeout(() => reject(new Error('lookup 回调未触发')), 5000);
    });
    expect(typeof address).toBe('string');
    expect([4, 6]).toContain(family);
  });

  it('出口闸拒绝时以 Error 回调，不静默交回地址', async () => {
    const err = await new Promise<Error | null>((resolve, reject) => {
      pinnedLookup('localhost', UNDICI_OPTIONS, e => resolve(e));
      setTimeout(() => reject(new Error('lookup 回调未触发')), 5000);
    });
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toMatch(/私网|回环|拒绝/);
  });
});
