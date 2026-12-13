import { EventEmitter } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type NetworkProvider, network, type ServeHandlers } from '../../packages/api-network/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 请求体的读取与认证的先后：没登录的请求不读、不解析请求体，直接按认证回 401；不登录也要读请求体的只有登录接口，它只收一个
// 够放口令的小请求体；已登录的请求照常按通用的上限解析。网络服务换成内存替身：serve 只收下处理函数、不监听，请求用
// node:http 的 IncomingMessage / ServerResponse 在进程内交给它。
// ════════════════════════════════════════════════════════════

const TOKEN = 'zz-fixed-token-placeholder-0000000000';
/** 替身报的监听端口：登录 cookie 的名字并进它 */
const PORT = 45678;
const COOKIE = webuiCookie(PORT, TOKEN);

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function start() {
  const app = new App({ logger: new DefaultLogger('app', 'error', new LogHub()) });
  apps.push(app);
  provideEvents(app);
  const bound = app.bind({ provide });
  bound.provide.use(storage, memoryStorage(new Map()));
  bound.provide.use(sessionProtocol, {
    connect: () => ({ receive: async () => {}, close() {} }),
    resolveFile: () => undefined,
  });
  let handlers: ServeHandlers | undefined;
  const refuse = () => {
    throw new Error('用例里不联网');
  };
  const fakeNetwork: NetworkProvider = {
    fetchFixed: refuse,
    fetchUntrusted: refuse,
    agentFor: refuse,
    routeFor: refuse,
    childEnv: (_c, base) => ({ ...base }),
    publicProxy: refuse,
    serve: async (_caller, _options, given) => {
      handlers = given;
      const server = Object.assign(new EventEmitter(), {
        listening: true,
        address: () => ({ address: '127.0.0.1', family: 'IPv4', port: PORT }),
        close: () => server,
        closeIdleConnections: () => {},
      });
      return server as never;
    },
  };
  bound.provide.use(network, fakeNetwork);
  await app.plugins.register(webuiServer, {
    port: 0,
    host: '127.0.0.1',
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
  });
  await vi.waitFor(() => expect(handlers).toBeDefined(), { timeout: 3000, interval: 20 });
  return handlers as ServeHandlers;
}

/** 在进程内发一个带 JSON 请求体的请求，交回状态码、回应正文与 Set-Cookie */
function send(handlers: ServeHandlers, method: string, url: string, body: Buffer, cookie?: string) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  req.headers = {
    host: `127.0.0.1:${PORT}`,
    'content-type': 'application/json',
    'content-length': String(body.length),
    ...(cookie ? { cookie } : {}),
  };
  req.push(body);
  req.push(null);
  const res = new ServerResponse(req);
  return new Promise<{ status: number; body: string; setCookie: unknown }>(resolve => {
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      resolve({
        status: res.statusCode,
        body: chunk === undefined ? '' : String(chunk),
        setCookie: res.getHeader('set-cookie'),
      });
      return (end as (...a: unknown[]) => ServerResponse)(chunk, ...rest);
    }) as never;
    handlers.request(req, res);
  });
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value));

describe('没登录的请求不读请求体', () => {
  it('请求体不是 JSON 的 POST /api/*：回 401，不回解析失败的 400', async () => {
    const handlers = await start();
    const r = await send(handlers, 'POST', '/api/plugins/x/reload', Buffer.from('{not json'));
    expect(r.status, r.body).toBe(401);
    expect(JSON.parse(r.body)).toEqual({ error: '未登录' });
  });

  it('9 MB 级的 JSON：回 401，请求体没有被整段解析', async () => {
    const handlers = await start();
    const body = Buffer.from(`[${'{},'.repeat(3 * 1024 * 1024)}{}]`);
    expect(body.length).toBeGreaterThan(9 * 1024 * 1024);
    expect(body.length).toBeLessThan(10 * 1024 * 1024);
    const parse = vi.spyOn(JSON, 'parse');
    const r = await send(handlers, 'POST', '/api/plugins/x/reload', body);
    expect(r.status).toBe(401);
    const big = parse.mock.calls.filter(([text]) => typeof text === 'string' && text.length > 1024 * 1024);
    expect(big).toHaveLength(0);
  });
});

describe('登录接口', () => {
  it('照常能登录：对的口令回 200 并设登录 cookie，错的回 401', async () => {
    const handlers = await start();
    const ok = await send(handlers, 'POST', '/api/auth/login', json({ token: TOKEN }));
    expect(ok.status, ok.body).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ ok: true });
    expect(String(ok.setCookie).split(';')[0]).toBe(COOKIE);
    const wrong = await send(handlers, 'POST', '/api/auth/login', json({ token: 'nope' }));
    expect(wrong.status).toBe(401);
  });

  it('请求体超过登录接口的上限（16 KB）：回 413「请求体太大」，不比对口令', async () => {
    const handlers = await start();
    const r = await send(handlers, 'POST', '/api/auth/login', json({ token: 'x'.repeat(16 * 1024) }));
    expect(r.status, r.body).toBe(413);
    expect(JSON.parse(r.body)).toEqual({ error: '请求体太大' });
    expect(r.setCookie).toBeUndefined();
  });
});

describe('已登录的请求', () => {
  it('请求体照常按通用的上限解析：比登录接口的上限大的照收，不是 JSON 的回 400', async () => {
    const handlers = await start();
    // 改成固定读请求体里的口令：读到了才过得了长度一关，走到「宿主没有配置文档」的 503
    const long = 'k'.repeat(64 * 1024);
    const fixed = await send(handlers, 'POST', '/api/auth/token/fixed', json({ token: long }), COOKIE);
    expect(fixed.status, fixed.body).toBe(503);
    const bad = await send(handlers, 'POST', '/api/plugins/x/reload', Buffer.from('{not json'), COOKIE);
    expect(bad.status, bad.body).toBe(400);
    expect(JSON.parse(bad.body)).toEqual({ error: '请求体要是合法的 JSON 对象或数组' });
  });
});
