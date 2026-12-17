import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_NAMES } from '../../packages/api-host-paths/src/index.js';
import { BUILTIN_THEMES, DEFAULT_THEMES } from '../../packages/api-webui/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import { createAuthSystem, LOGIN_FAILURE_ADDRESSES_MAX } from '../../packages/plugin-webui-server/src/auth.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { createLocalizer } from '../../packages/plugin-webui-server/src/localize.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// webui-server auth — 单 token（单 owner）
//
// 认证挂到一个按登记先后分派的假 app 上（只认方法与完整路径），用最小 req/res mock 走登录/识别/注销流程、token 比较、
// 登录失败限速，不启动 HTTP 服务器。没有 i18n：登录页与回应里的文字是原文（按读者语言的见 webui-i18n.test.ts）。
// 主机名与来源的核对在网络服务的入站里（见 network-serve.test.ts）。固定 token 的长度在插件激活时校验。
// ════════════════════════════════════════════════════════════

// 定时安全比较的调用记下来，核对 token 比较走的是它、比的是等长的摘要；判定仍由原函数做
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

interface MockRes {
  statusCode: number;
  jsonBody: unknown;
  headers: Record<string, string | string[]>;
  htmlBody?: string;
  redirectTo?: string;
}

function makeRes(): MockRes & Record<string, unknown> {
  const res: MockRes & Record<string, unknown> = {
    statusCode: 200,
    jsonBody: undefined,
    headers: {},
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.jsonBody = body;
    return res;
  };
  res.setHeader = (name: string, value: string | string[]) => {
    res.headers[name] = value;
    return res;
  };
  res.type = () => res;
  res.send = (body: string) => {
    res.htmlBody = body;
    return res;
  };
  res.redirect = (_code: number, url: string) => {
    res.redirectTo = url;
    return res;
  };
  res.vary = () => res;
  res.end = () => res;
  return res;
}

function makeReq(over: {
  path?: string;
  method?: string;
  cookie?: string;
  body?: unknown;
  query?: Record<string, string>;
  /** 来源地址，默认本机回环 */
  address?: string;
  /** 其余请求头（sec-fetch-site） */
  headers?: Record<string, string | undefined>;
}) {
  const path = over.path ?? '/';
  const search = new URLSearchParams(over.query).toString();
  return {
    path,
    originalUrl: search ? `${path}?${search}` : path,
    method: over.method ?? 'GET',
    query: over.query ?? {},
    headers: { cookie: over.cookie, ...over.headers },
    body: over.body,
    socket: { remoteAddress: over.address ?? '127.0.0.1' },
  };
}

/** 从 Set-Cookie 头里取指定 cookie 的 `name=value` 对（供后续请求回带） */
function extractCookie(res: MockRes, name: string): string | undefined {
  const raw = res.headers['Set-Cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const hit = list.find(c => c.startsWith(`${name}=`));
  return hit?.split(';')[0];
}

const TOKEN = 'test-token-abc';

/** i18n 缺席的出口：回应里的文字按原文渲染 */
const LOCALIZER = createLocalizer({ present: false } as never, {} as Logger);

/** 认证所属实例监听的端口，与 cookie 名 */
const PORT = 3000;
const COOKIE_NAME = `aalis_webui_token_${PORT}`;

function makeAuth() {
  return createAuthSystem(TOKEN, LOCALIZER, DEFAULT_APP_NAMES, () => PORT);
}

type Handler = (req: unknown, res: unknown, next: () => Promise<void>) => unknown;

/** 把渲染回应的中间件与认证挂上的中间件、路由按登记先后排成一列；路由只在方法与完整路径都对上时接手 */
function stackOf(auth: ReturnType<typeof makeAuth>) {
  const stack: Array<{ method?: string; path?: string; handle: Handler }> = [
    { handle: LOCALIZER.middleware as Handler },
  ];
  const routeOf =
    (method: string) =>
    (path: string, ...handlers: Handler[]) =>
      stack.push(...handlers.map(handle => ({ method, path, handle })));
  auth.install({
    use: (handle: Handler) => stack.push({ handle }),
    get: routeOf('GET'),
    post: routeOf('POST'),
  } as never);
  return stack;
}

/** 走一遍认证：nexted 为 true 表示交给了后面的路由 */
async function run(
  auth: ReturnType<typeof makeAuth>,
  req: ReturnType<typeof makeReq>,
): Promise<{ res: MockRes; nexted: boolean }> {
  const res = makeRes();
  const stack = stackOf(auth);
  let nexted = false;
  let i = 0;
  const next = async (): Promise<void> => {
    while (i < stack.length) {
      const layer = stack[i++];
      if (layer.method && (layer.method !== req.method || layer.path !== req.path)) continue;
      await layer.handle(req, res, next);
      return;
    }
    nexted = true;
  };
  await next();
  return { res, nexted };
}

describe('单 token 登录', () => {
  it('token 登录：带上登录 cookie，带着它的请求放行', async () => {
    const auth = makeAuth();
    const { res } = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token: TOKEN } }));
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody).toEqual({ ok: true });
    const cookie = extractCookie(res, COOKIE_NAME);
    expect(auth.authed({ headers: { cookie } })).toBe(true);
    expect((await run(auth, makeReq({ path: '/api/plugins', cookie }))).nexted).toBe(true);
  });

  it('口令里有要编码的字符：登录 cookie 的值按 URL 编码，带着它的请求照常算已登录', async () => {
    const token = 'k+e#y&a%b;c d';
    const auth = createAuthSystem(token, LOCALIZER, DEFAULT_APP_NAMES, () => PORT);
    const { res } = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token } }));
    const cookie = extractCookie(res, COOKIE_NAME);
    expect(cookie).toBe(`${COOKIE_NAME}=${encodeURIComponent(token)}`);
    expect(auth.authed({ headers: { cookie } })).toBe(true);
  });

  it('错误 token → 401', async () => {
    const auth = makeAuth();
    const { res } = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token: 'nope' } }));
    expect(res.statusCode).toBe(401);
  });

  it('?token= 命中 → 设 cookie 并 302 到同一路径，只去掉 token，其余查询串照留', async () => {
    const auth = makeAuth();
    const { res } = await run(auth, makeReq({ path: '/', query: { token: TOKEN } }));
    expect(res.redirectTo).toBe('/');
    expect(extractCookie(res, COOKIE_NAME)).toBeTruthy();

    const logs = await run(
      auth,
      makeReq({ path: '/health/logs', query: { level: 'error', token: TOKEN, plugin: '@x/p:2', text: 'a b' } }),
    );
    expect(logs.res.redirectTo).toBe('/health/logs?level=error&plugin=%40x%2Fp%3A2&text=a+b');
  });

  it('注销：清掉登录 cookie（带端口的那个名字）', async () => {
    const auth = makeAuth();
    const { res } = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token: TOKEN } }));
    const logout = await run(
      auth,
      makeReq({ path: '/api/auth/logout', method: 'POST', cookie: extractCookie(res, COOKIE_NAME) }),
    );
    expect(logout.res.jsonBody).toMatchObject({ ok: true });
    expect(logout.res.headers['Set-Cookie']).toBe(`${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  });
});

describe('跨站的请求', () => {
  it('Sec-Fetch-Site 为 cross-site 的请求与 WebSocket 升级不认 cookie：带着正确的 cookie 取 /api/pages、/api/media 也回 401，升级被拒；same-site、same-origin、none 与不带这个头的照旧', async () => {
    const auth = makeAuth();
    const cookie = `${COOKIE_NAME}=${TOKEN}`;
    const requests = [{ path: '/api/pages' }, { path: '/api/media', query: { uri: 'attachments:/a.png' } }];
    for (const site of ['cross-site', 'same-site', 'same-origin', 'none', undefined]) {
      const accepted = site !== 'cross-site';
      const headers = { 'sec-fetch-site': site };
      for (const request of requests) {
        const { res, nexted } = await run(auth, makeReq({ ...request, cookie, headers }));
        expect([nexted, res.statusCode], `${site} ${request.path}`).toEqual([accepted, accepted ? 200 : 401]);
      }
      expect(auth.authed({ headers: { cookie, ...headers } }), `${site} 升级`).toBe(accepted);
    }
  });
});

describe('cookie 名', () => {
  it('按应用名与端口：应用名相同、端口不同的两个实例各认各的 cookie，同一个浏览器登录一个不顶掉另一个', async () => {
    const a = createAuthSystem(TOKEN, LOCALIZER, DEFAULT_APP_NAMES, () => 3000);
    const b = createAuthSystem('other-token', LOCALIZER, DEFAULT_APP_NAMES, () => 3001);
    const signIn = await run(a, makeReq({ path: '/', query: { token: TOKEN } }));
    expect(extractCookie(signIn.res, 'aalis_webui_token_3000')).toBe(`aalis_webui_token_3000=${TOKEN}`);
    expect([a.cookie, b.cookie]).toEqual([`aalis_webui_token_3000=${TOKEN}`, 'aalis_webui_token_3001=other-token']);
    // cookie 不分端口：浏览器给两个实例带的是同一组
    const jar = `${a.cookie}; ${b.cookie}`;
    expect(a.authed({ headers: { cookie: jar } })).toBe(true);
    expect(b.authed({ headers: { cookie: jar } })).toBe(true);
    expect(a.authed({ headers: { cookie: b.cookie } })).toBe(false);
  });

  it('改了端口：口令没变，原先端口名下的 cookie 也不认', () => {
    const before = createAuthSystem(TOKEN, LOCALIZER, DEFAULT_APP_NAMES, () => 3000);
    const after = createAuthSystem(TOKEN, LOCALIZER, DEFAULT_APP_NAMES, () => 3001);
    expect(after.authed({ headers: { cookie: before.cookie } })).toBe(false);
    expect(after.authed({ headers: { cookie: after.cookie } })).toBe(true);
  });

  it('端口在开始监听之后才问：建认证时不问，配成 0 时用系统挑的那个', () => {
    const port = vi.fn(() => 4567);
    const auth = createAuthSystem(TOKEN, LOCALIZER, DEFAULT_APP_NAMES, port);
    expect(port).not.toHaveBeenCalled();
    expect(auth.cookie).toBe(`aalis_webui_token_4567=${TOKEN}`);
  });
});

describe('同名的几个 cookie', () => {
  // 同一主机别的端口上的网页能种下同名、路径更长的 cookie（cookie 不分端口，HttpOnly 只挡同名同路径的覆盖），浏览器把路径长的
  // 排在前面，请求头里同名的几项是「种下的; 登录的」
  it('其中一项是当前口令就算已登录：排在前面的别的值（含解不开的）挡不住接口请求与 WebSocket 升级', async () => {
    const auth = makeAuth();
    for (const planted of ['x', '%E0']) {
      const cookie = `${COOKIE_NAME}=${planted}; ${COOKIE_NAME}=${TOKEN}`;
      expect(auth.authed({ headers: { cookie, 'sec-fetch-site': 'same-origin' } }), planted).toBe(true);
      expect((await run(auth, makeReq({ path: '/api/plugins', cookie }))).nexted, planted).toBe(true);
    }
  });

  it('没有一项是当前口令：照旧 401；每一项都以等长的摘要做定时安全比较', async () => {
    const compare = vi.mocked(timingSafeEqual);
    const auth = makeAuth();
    const cookie = `${COOKIE_NAME}=x; ${COOKIE_NAME}=short; ${COOKIE_NAME}=${TOKEN}-and-more`;
    compare.mockClear();
    expect(auth.authed({ headers: { cookie } })).toBe(false);
    expect(compare).toHaveBeenCalledTimes(3);
    for (const [a, b] of compare.mock.calls) expect([a.byteLength, b.byteLength]).toEqual([32, 32]);
    const { res, nexted } = await run(auth, makeReq({ path: '/api/plugins', cookie }));
    expect([nexted, res.statusCode]).toEqual([false, 401]);
  });
});

describe('token 比较', () => {
  it('cookie、?token= 与登录三处都以等长的摘要做定时安全比较：正确、错误、长度不同的 token 判定照旧', async () => {
    const compare = vi.mocked(timingSafeEqual);
    const lengths = new Set<number>();
    for (const [given, ok] of [
      [TOKEN, true],
      ['test-token-abd', false],
      ['short', false],
      [`${TOKEN}-and-more`, false],
    ] as const) {
      const auth = makeAuth();
      compare.mockClear();
      expect(auth.authed({ headers: { cookie: `${COOKIE_NAME}=${given}` } })).toBe(ok);
      const viaQuery = await run(auth, makeReq({ path: '/', query: { token: given } }));
      expect(viaQuery.res.redirectTo === '/').toBe(ok);
      const viaLogin = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token: given } }));
      expect(viaLogin.res.statusCode).toBe(ok ? 200 : 401);
      // 每处一次比较，两边等长，且长度与给的 token 无关：比较的耗时不透露 token 的长度
      expect(compare).toHaveBeenCalledTimes(3);
      for (const [a, b] of compare.mock.calls) {
        expect(a.byteLength).toBe(b.byteLength);
        lengths.add(a.byteLength);
      }
    }
    expect(lengths.size).toBe(1);
  });
});

describe('登录失败限速', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const login = (auth: ReturnType<typeof makeAuth>, token: string, address?: string) =>
    run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token }, address }));
  const viaQuery = (auth: ReturnType<typeof makeAuth>, token: string, address?: string) =>
    run(auth, makeReq({ path: '/', query: { token }, address }));

  it('同一地址失败满 10 次后，登录与 ?token= 都回 429，正确的 token 也不收；本机回环同样计数，别的地址不受影响', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    for (let i = 0; i < 5; i++) expect((await login(auth, 'wrong')).res.statusCode).toBe(401);
    for (let i = 0; i < 5; i++) expect((await viaQuery(auth, 'wrong')).res.statusCode).toBe(401);

    const locked = await login(auth, TOKEN);
    expect(locked.res.statusCode).toBe(429);
    expect(locked.res.headers['Retry-After']).toBe('600');
    expect(locked.res.jsonBody).toEqual({ error: expect.stringContaining('10 分钟') });
    expect(extractCookie(locked.res, COOKIE_NAME)).toBeUndefined();
    const lockedQuery = await viaQuery(auth, TOKEN);
    expect(lockedQuery.res.statusCode).toBe(429);
    expect(lockedQuery.res.redirectTo).toBeUndefined();
    expect(lockedQuery.res.htmlBody).toContain('登录失败次数过多');

    expect((await login(auth, TOKEN, '192.0.2.7')).res.statusCode).toBe(200);
  });

  it('从第一次失败算起 10 分钟后自动解除，计数从零重来', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    await login(auth, 'wrong');
    vi.advanceTimersByTime(5 * 60_000);
    for (let i = 0; i < 9; i++) await login(auth, 'wrong');
    vi.advanceTimersByTime(5 * 60_000 - 1);
    const stillLocked = await login(auth, TOKEN);
    expect(stillLocked.res.statusCode).toBe(429);
    expect(stillLocked.res.headers['Retry-After']).toBe('1');
    vi.advanceTimersByTime(1);
    // 解除之后没有登录成功过，新的窗口照样数满 10 次才拒
    for (let i = 0; i < 10; i++) expect((await login(auth, 'wrong')).res.statusCode).toBe(401);
    expect((await login(auth, TOKEN)).res.statusCode).toBe(429);
    vi.advanceTimersByTime(10 * 60_000);
    expect((await login(auth, TOKEN)).res.statusCode).toBe(200);
  });

  it('登录成功清零：?token= 与登录接口成功之后，都重新从零计数', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    for (let i = 0; i < 9; i++) await login(auth, 'wrong');
    expect((await viaQuery(auth, TOKEN)).res.redirectTo).toBe('/');
    for (let i = 0; i < 9; i++) expect((await login(auth, 'wrong')).res.statusCode).toBe(401);
    expect((await login(auth, TOKEN)).res.statusCode).toBe(200);
    // 从零数满 10 次才拒
    for (let i = 0; i < 10; i++) expect((await login(auth, 'wrong')).res.statusCode).toBe(401);
    expect((await login(auth, TOKEN)).res.statusCode).toBe(429);
  });

  it('登录接口给的 token 不是字符串：回 401，照样计失败', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    for (let i = 0; i < 10; i++) expect((await login(auth, 123 as never)).res.statusCode).toBe(401);
    expect((await login(auth, TOKEN)).res.statusCode).toBe(429);
  });

  it('地址里的 token 为空：按没带 token 往下走，不比对、不计失败', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    for (let i = 0; i < 10; i++) {
      const r = await viaQuery(auth, '');
      expect([r.res.statusCode, r.res.htmlBody?.includes('<p class="note">')]).toEqual([401, false]);
    }
    expect((await login(auth, TOKEN)).res.statusCode).toBe(200);
  });

  it('别的站点打开的 ?token= 不比对、不计失败；之后正确的 token 照常登录', async () => {
    const auth = makeAuth();
    for (const site of ['cross-site', 'same-site']) {
      for (let i = 0; i < 10; i++) {
        const r = await run(auth, makeReq({ path: '/', query: { token: 'x' }, headers: { 'sec-fetch-site': site } }));
        expect(r.res.statusCode, site).toBe(401);
        expect(r.res.htmlBody, site).toContain('访问 token');
      }
      const r = await run(auth, makeReq({ path: '/', query: { token: TOKEN }, headers: { 'sec-fetch-site': site } }));
      expect(r.res.redirectTo, `${site} 带着正确的 token 也不设 cookie`).toBeUndefined();
      expect(extractCookie(r.res, COOKIE_NAME)).toBeUndefined();
    }
    // 已登录的页面被同站的别的网页（同一主机别的端口）带着乱写的 token 打开：照常放行。跨站的不带 cookie，见「跨站的请求」
    const authed = await run(
      auth,
      makeReq({
        path: '/',
        query: { token: 'x' },
        cookie: `${COOKIE_NAME}=${TOKEN}`,
        headers: { 'sec-fetch-site': 'same-site' },
      }),
    );
    expect(authed.nexted).toBe(true);

    // 以上都没计数：登录与粘贴的链接（Sec-Fetch-Site 为 none）照常成功
    expect((await login(auth, TOKEN)).res.statusCode).toBe(200);
    const pasted = await run(
      auth,
      makeReq({ path: '/', query: { token: TOKEN }, headers: { 'sec-fetch-site': 'none' } }),
    );
    expect(pasted.res.redirectTo).toBe('/');
  });

  describe('带着有效 cookie 打开的 ?token=（书签、地址栏历史里的一键登录链接）', () => {
    const cookie = `${COOKIE_NAME}=${TOKEN}`;

    it('URL 里的 token 不对也不回登录页：按已登录处理，302 到同一路径，只去掉 token，其余查询串照留', async () => {
      const auth = makeAuth();
      const r = await run(
        auth,
        makeReq({ path: '/health/logs', query: { level: 'error', token: 'old-token-from-bookmark' }, cookie }),
      );
      expect(r.res.statusCode).not.toBe(401);
      expect(r.res.redirectTo).toBe('/health/logs?level=error');
    });

    it('不计失败：连着 10 次带不对的 token，之后不带 cookie 的正确登录照常成功', async () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const auth = makeAuth();
      for (let i = 0; i < 10; i++) await run(auth, makeReq({ path: '/', query: { token: 'stale' }, cookie }));
      expect((await login(auth, TOKEN)).res.statusCode).toBe(200);
    });

    it('不受锁定：同一来源地址被别人连错 10 次锁住时照常进得去', async () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const auth = makeAuth();
      for (let i = 0; i < 10; i++) await login(auth, 'guess');
      expect((await login(auth, TOKEN)).res.statusCode).toBe(429);
      const r = await run(auth, makeReq({ path: '/', query: { token: TOKEN }, cookie }));
      expect(r.res.statusCode).not.toBe(429);
      expect(r.res.redirectTo).toBe('/');
    });

    it('cookie 认的不是当前 token（口令换过）的照旧比对：对的登录、设上新 cookie，不对的回登录页并计数', async () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const auth = makeAuth();
      const stale = `${COOKIE_NAME}=old-token`;
      const ok = await run(auth, makeReq({ path: '/', query: { token: TOKEN }, cookie: stale }));
      expect([ok.res.redirectTo, extractCookie(ok.res, COOKIE_NAME)]).toEqual(['/', cookie]);
      for (let i = 0; i < 10; i++) {
        const wrong = await run(auth, makeReq({ path: '/', query: { token: 'stale' }, cookie: stale }));
        expect(wrong.res.statusCode).toBe(401);
      }
      expect((await login(auth, TOKEN)).res.statusCode).toBe(429);
    });
  });

  it('计数表有上限：失败过的地址到了上限，再记新地址时丢掉最早的那条，表不随地址数无限增长', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const auth = makeAuth();
    const first = '192.0.2.1';
    for (let i = 0; i < 10; i++) await login(auth, 'wrong', first);
    expect((await login(auth, TOKEN, first)).res.statusCode).toBe(429);
    const others = Array.from({ length: LOGIN_FAILURE_ADDRESSES_MAX }, (_, i) => `2001:db8::${i.toString(16)}`);
    const last = others.pop() as string;
    for (const address of others) await login(auth, 'wrong', address);
    expect((await login(auth, TOKEN, first)).res.statusCode, '表刚满，最早的那条还在').toBe(429);
    await login(auth, 'wrong', last);
    expect((await login(auth, TOKEN, first)).res.statusCode, '最早的那条被挤掉').toBe(200);
    // 后来的照常计数
    for (let i = 0; i < 9; i++) await login(auth, 'wrong', last);
    expect((await login(auth, TOKEN, last)).res.statusCode).toBe(429);
  });
});

describe('未认证拦截', () => {
  it('API 请求 401 JSON；GET 页面返回登录页（仅 token 表单）', async () => {
    const auth = makeAuth();
    const api = await run(auth, makeReq({ path: '/api/plugins' }));
    expect(api.res.statusCode).toBe(401);
    expect(api.nexted).toBe(false);
    const page = await run(auth, makeReq({ path: '/' }));
    expect(page.res.statusCode).toBe(401);
    expect(page.res.htmlBody).toContain('访问 token');
    expect(page.res.htmlBody).not.toContain('用户名');
    // 文档级 CSP 只许同源脚本：登录页不带内联脚本，脚本另由不需登录的同源地址给出
    expect(page.res.htmlBody).toMatch(/<script src="\/api\/auth\/login\.js"><\/script>/);
    expect(page.res.htmlBody).not.toMatch(/<script>/);
    const script = await run(auth, makeReq({ path: '/api/auth/login.js' }));
    expect(script.res.statusCode).toBe(200);
    expect(script.res.htmlBody).toContain('/api/auth/login');
  });

  it('登录页写明 token 在哪：启动日志不打印 token，只给 access.txt 的位置；fixed 模式是配置项 fixedToken，值在 secrets.yaml 里', async () => {
    const page = await run(makeAuth(), makeReq({ path: '/' }));
    const hint = page.res.htmlBody?.match(/<h1>Aalis WebUI<\/h1>\s*<p>([^<]*)<\/p>/)?.[1];
    expect(hint).toBe(
      '访问 token 在数据目录的 state/webui/access.txt 里，完整路径见启动日志「访问凭据已写入」那行；' +
        '用固定 Token 时，值存在数据目录的 secrets.yaml 里。',
    );
  });

  it('登录页按默认主题的令牌着色，深浅跟随系统；不用卡片、不加阴影，圆角只用小档', async () => {
    const page = await run(makeAuth(), makeReq({ path: '/' }));
    const style = page.res.htmlBody?.match(/<style>([\s\S]*)<\/style>/)?.[1] ?? '';
    const [darkPart, lightPart = ''] = style.split('@media (prefers-color-scheme: light)');
    const declared = (part: string) =>
      Object.fromEntries([...part.matchAll(/(--color-[a-z0-9-]+):([^;}]+)/g)].map(m => [m[1], m[2]]));
    for (const [part, id] of [
      [darkPart, DEFAULT_THEMES.dark],
      [lightPart, DEFAULT_THEMES.light],
    ] as const) {
      expect(declared(part), id).toEqual(expect.objectContaining(BUILTIN_THEMES[id].colors));
    }
    expect(style).toContain('color-scheme:light dark');
    // 规则里的颜色只引用令牌：去掉令牌的声明之后没有颜色字面量
    const rules = style.replace(/--color-[a-z0-9-]+:[^;}]+;?/g, '');
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(rules).toContain('var(--color-bg)');
    expect(style).not.toContain('box-shadow');
    expect(page.res.htmlBody).not.toContain('class="card"');
    expect(new Set([...style.matchAll(/border-radius:([^;}]+)/g)].map(m => m[1]))).toEqual(new Set(['4px']));
  });

  it('status 端点：匿名 authed=false；token 登录后 authed=true', async () => {
    const auth = makeAuth();
    const anon = await run(auth, makeReq({ path: '/api/auth/status' }));
    expect(anon.res.jsonBody).toEqual({ authed: false });
    const { res } = await run(auth, makeReq({ path: '/api/auth/login', method: 'POST', body: { token: TOKEN } }));
    const cookie = extractCookie(res, COOKIE_NAME);
    const authed = await run(auth, makeReq({ path: '/api/auth/status', cookie }));
    expect(authed.res.jsonBody).toEqual({ authed: true });
  });
});

describe('固定 token 的长度', () => {
  const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
  });

  /** 只看激活成败；给一个空闲端口，激活成功的不去占默认端口 */
  async function activate(fixedToken: string) {
    const app = new App({ logger: silent });
    provideEvents(app);
    provideMemoryStorage(app);
    apps.push(app);
    const port = await freePort();
    await registerNetwork(app);
    await app.plugins.register(webuiServer, {
      port,
      host: '127.0.0.1',
      autoOpen: false,
      tokenMode: 'fixed',
      fixedToken,
    });
    await pluginsSettled(app);
    return app.plugins.getPlugin(webuiServer.name);
  }

  it('fixed 模式的 token 去掉首尾空白后不足 32 个字符：激活失败并写明原因', async () => {
    const short = await activate(`  ${'k'.repeat(31)}  `);
    expect(short?.state).toBe('error');
    expect(summarizeError(short?.failure)).toContain('fixedToken');
    expect(summarizeError(short?.failure)).toContain('32');
  });

  it('够 32 个字符的照常激活；留空的仍按 persist 处理', async () => {
    expect((await activate('k'.repeat(32)))?.state).toBe('active');
    expect((await activate(''))?.state).toBe('active');
  });
});
