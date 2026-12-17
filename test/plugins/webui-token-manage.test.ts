import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostConfig } from '../../packages/api-host-config/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer as webuiService } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, hostConfig, lifecycle, provide } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';
import { webuiCookie } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 登录口令的查看、换新与改成固定。看要登录，交回口令与口令模式。换新：ephemeral 与 persist 模式当场换成新的随机口令，persist
// 的存进 token 文件；fixed 模式的口令在配置里，换新回 409。改成固定：至少 32 个字符，写进本实例的配置（tokenMode 为 fixed、
// fixedToken 为它），本插件按新配置重载。换了之后旧口令立即失效（cookie 与一键登录都不认），开着的连接全部断开、要用新口令
// 重新登录；回执带上新口令的登录 cookie；access.txt 与运行文件写的是新口令。换之前已放行、还没做完的请求（在等请求体，或排在
// 换口令的队里）带的是旧口令，同样不认，回 401；本插件开始关之后才轮到的口令变更回 503、不做。监听一律在本机回环、端口 0，数据目录
// 是新建的临时目录。
// ════════════════════════════════════════════════════════════

/** Node 自带的 WebSocket（undici）接受 headers，DOM 类型里没有这个重载 */
type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const FIXED = 'zz-fixed-token-placeholder-0000000000';
/** 正好 32 个字符：固定口令的下限 */
const NEW_FIXED = 'zz-new-fixed-token-placeholder-1';
const WAIT = { timeout: 3000, interval: 20 };

const apps: App[] = [];
const homes: string[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const ws of sockets.splice(0)) ws.close();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/**
 * 起 webui-server 与它要的最少几样（host-paths、事件、内存 storage、什么都不做的会话服务、网络）。给了 doc 时经宿主的配置
 * 文档登记（改成固定要写配置），doc.save 是文档的落盘；paths 为假时不给 host-paths（没有运行文件，地址从 access.txt 取）。
 * 不给 doc 时 warns 收告警
 */
async function start(config: Record<string, unknown>, doc?: { save?: () => void }, withPaths = true) {
  const settings = { port: 0, host: '127.0.0.1', autoOpen: false, ...config };
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const hosted = doc
    ? hostedApp({ plugins: { [webuiServer.name]: settings } }, { provider: doc })
    : { app: new App({ logger: new DefaultLogger('app', 'warn', hub) }), store: undefined };
  const { app } = hosted;
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-token-manage-'));
  homes.push(home);
  const paths = withPaths ? provideHostPaths(app, home) : undefined;
  provideEvents(app);
  const files: MemoryFiles = new Map();
  const stored = memoryStorage(files);
  const bound = app.bind({ provide });
  bound.provide.use(storage, stored);
  bound.provide.use(sessionProtocol, {
    connect: () => ({ receive: async () => {}, close() {} }),
    resolveFile: () => undefined,
  });
  await registerNetwork(app);
  if (hosted.store) await registerFromDoc(app, hosted.store, webuiServer);
  else await app.plugins.register(webuiServer, settings);
  const run = () =>
    JSON.parse(readFileSync(join(paths?.run ?? '', 'webui.json'), 'utf-8')) as { url: string; cookie: string };
  const access = (line: string) =>
    new RegExp(`^${line}: (.+)$`, 'm').exec(String(files.get('data:/webui/access.txt')))?.[1];
  const accessToken = () => access('Token');
  await vi.waitFor(() => expect(accessToken()).toBeDefined(), WAIT);
  const token = accessToken() as string;
  const url = paths ? (await vi.waitFor(run, WAIT)).url : (access('URL') as string);
  return { app, url, files, stored, run, accessToken, token, warns };
}

/** 让 stored.writeFile 的第一次调用停住，交回放行的函数与「停住了没有」 */
function holdFirstWrite(stored: ReturnType<typeof memoryStorage>) {
  const write = stored.writeFile;
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let holding = false;
  stored.writeFile = async (...args) => {
    if (!holding) {
      holding = true;
      await held;
    }
    return write(...args);
  };
  return { release, holding: () => holding };
}

/** 地址 url 上那个实例认的登录 cookie */
const cookieAt = (url: string, token: string) => webuiCookie(Number(new URL(url).port), token);

/** 带 cookie 发一个请求，交回状态码、回应与回应要设的 cookie（`<名>=<值>`，没设时没有） */
async function call(url: string, path: string, token: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(new URL(path, url), {
    method: init.method ?? 'GET',
    headers: { Cookie: cookieAt(url, token), 'Content-Type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    setCookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}

/**
 * 发一个请求体还没发完的请求：兑现时服务端已放它过了访问闸、在等请求体（服务端收到 Expect: 100-continue 时先回 100 再处理请求）。
 * 交回补上请求体、等状态码与回应的函数
 */
async function holdBody(url: string, path: string, token: string, method: string) {
  const request = httpRequest(new URL(path, url), {
    method,
    headers: { Cookie: cookieAt(url, token), 'Content-Type': 'application/json', Expect: '100-continue' },
  });
  const answered = new Promise<{ status?: number; body: unknown }>((resolve, reject) => {
    request.on('response', response =>
      json(response).then(body => resolve({ status: response.statusCode, body }), reject),
    );
    request.on('error', reject);
  });
  await new Promise(resolve => request.once('continue', resolve));
  return (body: unknown) => {
    request.end(JSON.stringify(body));
    return answered;
  };
}

/** 用着本插件服务、清理停到 cleanup 兑现的插件：本插件等它关完才关，这段时间旧实例还在原地址上监听 */
const webuiUser = (cleanup: Promise<void>) =>
  definePlugin({
    name: 'zz-webui-user',
    uses: { lifecycle, webui: webuiService },
    apply({ lifecycle }) {
      lifecycle.use.onDispose(() => cleanup);
    },
  });

/** 这个口令当 cookie 用认不认 */
const authed = async (url: string, token: string) => (await call(url, 'api/auth/status', token)).body.authed === true;

/** 带着这个口令连 /session，交回等它被关掉的函数 */
async function openSession(url: string, token: string): Promise<() => Promise<void>> {
  const target = new URL('session', url);
  target.protocol = 'ws:';
  const ws = new (WebSocket as unknown as NodeWebSocketCtor)(target.href, {
    headers: { cookie: cookieAt(url, token) },
  });
  sockets.push(ws);
  let closed = false;
  ws.addEventListener('close', () => {
    closed = true;
  });
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`连不上 ${target.href}`));
  });
  return () => vi.waitFor(() => expect(closed, '连接被关掉').toBe(true), WAIT);
}

describe('看口令', () => {
  it('要登录；登录了交回口令与口令模式', async () => {
    const { url, token } = await start({ tokenMode: 'persist' });
    expect((await call(url, 'api/auth/token', 'zz-wrong')).status).toBe(401);
    expect(await call(url, 'api/auth/token', token)).toEqual({ status: 200, body: { token, mode: 'persist' } });
  });
});

describe('换新', () => {
  it('persist：换成新的随机口令并存进 token 文件；旧口令立即失效，开着的连接断开，回应时 access.txt 与运行文件已写成新口令', async () => {
    const { url, files, run, accessToken, token } = await start({ tokenMode: 'persist' });
    const closed = await openSession(url, token);
    const { status, body, setCookie } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(status).toBe(200);
    const next = body.token as string;
    expect(body.mode).toBe('persist');
    expect(next).toMatch(/^[0-9a-f]{48}$/);
    expect(next).not.toBe(token);
    expect(setCookie, '回执带上新口令的登录 cookie').toBe(cookieAt(url, next));
    expect(files.get('data:/webui/token')).toBe(next);
    expect(accessToken()).toBe(next);
    expect(String(files.get('data:/webui/access.txt')), '一键登录地址带的也是新口令').toContain(`?token=${next}`);
    expect(run().cookie).toBe(cookieAt(url, next));
    await closed();
    expect(await authed(url, token)).toBe(false);
    expect(await authed(url, next)).toBe(true);
    expect((await fetch(new URL(`?token=${token}`, url), { redirect: 'manual' })).status).toBe(401);
    await openSession(url, next);
  });

  it('ephemeral：当场换，不写 token 文件', async () => {
    const { url, files, token } = await start({ tokenMode: 'ephemeral' });
    const { body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(body.mode).toBe('ephemeral');
    expect(await authed(url, body.token as string)).toBe(true);
    expect(await authed(url, token)).toBe(false);
    expect(files.has('data:/webui/token')).toBe(false);
  });

  it('宿主不给数据目录布局（没有运行文件）：照样换，不去写运行文件', async () => {
    const { url, token, warns } = await start({ tokenMode: 'persist' }, undefined, false);
    const { status, body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(status).toBe(200);
    expect(await authed(url, body.token as string)).toBe(true);
    expect(warns.filter(message => message.includes('运行文件'))).toEqual([]);
  });

  it('两条换新前后脚到：一次一个，后一条带的口令轮到时已被前一条换掉，回 401、不再换', async () => {
    const { url, files, stored, token } = await start({ tokenMode: 'persist' });
    const { release, holding } = holdFirstWrite(stored);
    // 每次换新当场取一次 24 字节的随机数作新口令：数到两次就是后一条也到了
    const draws = vi.spyOn(crypto, 'getRandomValues');
    const drawn = () => draws.mock.calls.filter(([array]) => array?.byteLength === 24).length;
    const first = call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    await vi.waitFor(() => expect(holding()).toBe(true), WAIT);
    const second = call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    await vi.waitFor(() => expect(drawn()).toBe(2), WAIT);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b).toEqual({ status: 401, body: { error: '未登录' }, setCookie: undefined });
    expect(files.get('data:/webui/token')).toBe(a.body.token);
    expect(await authed(url, a.body.token as string)).toBe(true);
  });

  it('换之前已过访问闸、还在等请求体的请求：补上请求体之后回 401，不执行', async () => {
    const { app, url, token } = await start({ tokenMode: 'persist' }, {});
    const path = `api/plugins/${encodeURIComponent(webuiServer.name)}/config`;
    const configuring = await holdBody(url, path, token, 'PUT');
    const regenerating = await holdBody(url, 'api/auth/token/regenerate', token, 'POST');
    const { body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    const next = body.token as string;
    expect(await configuring({ config: { tokenMode: 'ephemeral' } })).toEqual({
      status: 401,
      body: { error: '未登录' },
    });
    expect(app.bind({ hostConfig }).hostConfig.use.getPluginConfig(webuiServer.name).tokenMode).toBe('persist');
    expect(await regenerating({})).toEqual({ status: 401, body: { error: '未登录' } });
    expect(await authed(url, next)).toBe(true);
  });

  it('换到一半停机：等这次换完才算关完，关完运行文件已删，不被这次写回', async () => {
    const { app, url, files, stored, run, token } = await start({ tokenMode: 'persist' });
    const { release, holding } = holdFirstWrite(stored);
    const pending = call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    await vi.waitFor(() => expect(holding()).toBe(true), WAIT);
    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    // 停机里别的几步一会儿就做完；等一会儿它仍没返回，是在等这次换口令
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    release();
    await stopping;
    const { body } = await pending;
    expect(files.get('data:/webui/token')).toBe(body.token);
    expect(run).toThrow(/ENOENT/);
  });

  it('停用开始之后才轮到的换新（停用之前已过访问闸、在等请求体）：回 503，不换，token 文件与 access.txt 不动，运行文件不被写回', async () => {
    const { app, url, files, run, token } = await start({ tokenMode: 'persist' });
    const regenerating = await holdBody(url, 'api/auth/token/regenerate', token, 'POST');
    const before = [files.get('data:/webui/token'), files.get('data:/webui/access.txt')];
    await app.plugins.disable(webuiServer.name);
    expect(run).toThrow(/ENOENT/);
    expect(await regenerating({})).toEqual({ status: 503, body: { error: '网页服务正在停下，这次没换' } });
    expect([files.get('data:/webui/token'), files.get('data:/webui/access.txt')]).toEqual(before);
    expect(run).toThrow(/ENOENT/);
  });

  it('fixed：口令在配置里，回 409，口令不变', async () => {
    const { url } = await start({ tokenMode: 'fixed', fixedToken: FIXED });
    const { status, body } = await call(url, 'api/auth/token/regenerate', FIXED, { method: 'POST' });
    expect(status).toBe(409);
    expect(body.error).toContain('固定口令');
    expect(await authed(url, FIXED)).toBe(true);
  });

  it('配置是 fixed 而 fixedToken 为空：按 persist，access.txt 的模式一行写 persist，换新存进 token 文件', async () => {
    const { url, files, token } = await start({ tokenMode: 'fixed', fixedToken: '' });
    const accessMode = () => /^# Token 模式：(.+)$/m.exec(String(files.get('data:/webui/access.txt')))?.[1];
    expect((await call(url, 'api/auth/token', token)).body.mode).toBe('persist');
    expect(accessMode()).toBe('persist');
    const { body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(body.mode).toBe('persist');
    expect(files.get('data:/webui/token')).toBe(body.token);
    expect(accessMode()).toBe('persist');
  });

  it('persist 的 token 文件写不进去：回 500，口令不变', async () => {
    const { url, files, stored, token } = await start({ tokenMode: 'persist' });
    stored.writeFile = async () => {
      throw new Error('磁盘满了');
    };
    const { status, body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(status).toBe(500);
    expect(body.error).toContain('磁盘满了');
    expect(await authed(url, token)).toBe(true);
    // 没换成的那一次不挡后面的
    stored.writeFile = memoryStorage(files).writeFile;
    const again = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(again.status).toBe(200);
    expect(files.get('data:/webui/token')).toBe(again.body.token);
  });
});

describe('改成固定', () => {
  it('少于 32 个字符的回 400，什么都不改', async () => {
    const { url, token } = await start({ tokenMode: 'persist' }, {});
    const { status, body } = await call(url, 'api/auth/token/fixed', token, {
      method: 'POST',
      body: { token: '  short  ' },
    });
    expect(status).toBe(400);
    expect(body.error).toContain('32');
    expect(await authed(url, token)).toBe(true);
  });

  it('宿主没有配置文档：回 503，口令不变', async () => {
    const { url, token } = await start({ tokenMode: 'persist' });
    const { status } = await call(url, 'api/auth/token/fixed', token, { method: 'POST', body: { token: NEW_FIXED } });
    expect(status).toBe(503);
    expect(await authed(url, token)).toBe(true);
  });

  it('按新配置重载了、配置文件没写成：回 500 并写明已生效，新口令照样能用', async () => {
    const { url, run, token } = await start(
      { tokenMode: 'persist' },
      {
        save() {
          throw new Error('配置文件写不进去');
        },
      },
    );
    const { status, body } = await call(url, 'api/auth/token/fixed', token, {
      method: 'POST',
      body: { token: NEW_FIXED },
    });
    expect(status).toBe(500);
    expect(body.applied).toBe(true);
    expect(body.error).toContain('配置文件写不进去');
    const next = await vi.waitFor(() => {
      const info = run();
      if (info.cookie !== cookieAt(info.url, NEW_FIXED)) throw new Error('运行文件还是旧的');
      return info.url;
    }, WAIT);
    expect(await authed(next, NEW_FIXED)).toBe(true);
  });

  it('写进本实例的配置（fixed 模式、fixedToken 为它，去掉两头的空白），按新配置重载：新口令能登录，旧的不能，开着的连接断开', async () => {
    const { app, url, files, run, token } = await start({ tokenMode: 'persist' }, {});
    const closed = await openSession(url, token);
    const { status, body, setCookie } = await call(url, 'api/auth/token/fixed', token, {
      method: 'POST',
      body: { token: ` ${NEW_FIXED} ` },
    });
    expect({ status, body }).toEqual({ status: 200, body: { token: NEW_FIXED, mode: 'fixed' } });
    expect(setCookie, '回执带上新口令的登录 cookie').toBe(cookieAt(url, NEW_FIXED));
    // 别的配置项照旧
    expect(app.bind({ hostConfig }).hostConfig.use.getPluginConfig(webuiServer.name)).toMatchObject({
      port: 0,
      autoOpen: false,
      tokenMode: 'fixed',
      fixedToken: NEW_FIXED,
    });
    await closed();
    // 端口配的是 0，重载之后重新挑：按运行文件里的新地址
    const next = await vi.waitFor(() => {
      const info = run();
      if (info.cookie !== cookieAt(info.url, NEW_FIXED)) throw new Error('运行文件还是旧的');
      return info.url;
    }, WAIT);
    expect(await authed(next, NEW_FIXED)).toBe(true);
    expect(await authed(next, token)).toBe(false);
    expect(String(files.get('data:/webui/access.txt'))).toMatch(
      new RegExp(`^# Token 模式：fixed$[^]*^Token: ${NEW_FIXED}$`, 'm'),
    );
  });

  it('回执不等重载做完：旧实例关掉之前就换成新口令与固定模式，回执之后拿新 cookie 的请求照样通过', async () => {
    const { app, url, token } = await start({ tokenMode: 'persist' }, {});
    const cleanup = deferred();
    await app.plugins.register(webuiUser(cleanup.promise));
    try {
      const { status, setCookie } = await call(url, 'api/auth/token/fixed', token, {
        method: 'POST',
        body: { token: NEW_FIXED },
      });
      expect(status).toBe(200);
      expect(setCookie).toBe(cookieAt(url, NEW_FIXED));
      expect(await authed(url, NEW_FIXED)).toBe(true);
      expect(await authed(url, token)).toBe(false);
      expect((await call(url, 'api/auth/token', NEW_FIXED)).body).toEqual({ token: NEW_FIXED, mode: 'fixed' });
    } finally {
      cleanup.resolve();
    }
  });

  it('换新正在写 token 文件时发起改成固定：排在换新之后，轮到时带的口令已被换掉，回 401，配置与口令模式不变', async () => {
    const { app, url, stored, token } = await start({ tokenMode: 'persist' }, {});
    const { release, holding } = holdFirstWrite(stored);
    const regenerating = call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    await vi.waitFor(() => expect(holding()).toBe(true), WAIT);
    // 改成固定的请求体解析了，它就到了处理函数
    const parse = vi.spyOn(JSON, 'parse');
    const fixedBody = JSON.stringify({ token: NEW_FIXED });
    const fixing = call(url, 'api/auth/token/fixed', token, { method: 'POST', body: { token: NEW_FIXED } });
    await vi.waitFor(() => expect(parse.mock.calls.some(([text]) => text === fixedBody)).toBe(true), WAIT);
    release();
    const [regenerated, fixed] = await Promise.all([regenerating, fixing]);
    const next = regenerated.body.token as string;
    expect(fixed).toEqual({ status: 401, body: { error: '未登录' }, setCookie: undefined });
    expect(app.bind({ hostConfig }).hostConfig.use.getPluginConfig(webuiServer.name).tokenMode).toBe('persist');
    expect((await call(url, 'api/auth/token', next)).body).toEqual({ token: next, mode: 'persist' });
  });

  it.each([
    ['别的口令：轮到时带的口令已不认，回 401', NEW_FIXED, 401],
    ['此刻的口令：带的口令照样认，轮到时已是 fixed，回 409', undefined, 409],
  ])('改成固定还在等配置落盘时来了换新，固定成%s，口令仍是固定的', async (_label, given, status) => {
    let saving: Promise<void> | undefined;
    let saves = 0;
    const save = () => {
      saves++;
      return saving;
    };
    const { app, url, token } = await start({ tokenMode: 'persist' }, { save });
    const pinned = given ?? token;
    const cleanup = deferred();
    await app.plugins.register(webuiUser(cleanup.promise));
    const saved = deferred();
    saving = saved.promise;
    const before = saves;
    const fixing = call(url, 'api/auth/token/fixed', token, { method: 'POST', body: { token: pinned } });
    await vi.waitFor(() => expect(saves).toBeGreaterThan(before), WAIT);
    // 换新到了就当场取一次 24 字节的随机数
    const draws = vi.spyOn(crypto, 'getRandomValues');
    const regenerating = call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    await vi.waitFor(() => expect(draws.mock.calls.some(([array]) => array?.byteLength === 24)).toBe(true), WAIT);
    saved.resolve();
    try {
      const [fixed, regenerated] = await Promise.all([fixing, regenerating]);
      expect([fixed.status, fixed.body]).toEqual([200, { token: pinned, mode: 'fixed' }]);
      expect([regenerated.status, regenerated.setCookie]).toEqual([status, undefined]);
      expect((await call(url, 'api/auth/token', pinned)).body).toEqual({ token: pinned, mode: 'fixed' });
    } finally {
      cleanup.resolve();
    }
  });

  it('宿主改配置时抛错：回 500，口令不变，排在后面的口令变更照常做', async () => {
    const { app, url, token } = await start({ tokenMode: 'persist' });
    app.bind({ provide }).provide.use(hostConfig, {
      watch: () => () => {},
      getPluginConfig: () => ({}),
      applyPluginConfig: async () => {
        throw new Error('配置文档读不懂');
      },
    } as unknown as HostConfig);
    const fixed = await call(url, 'api/auth/token/fixed', token, { method: 'POST', body: { token: NEW_FIXED } });
    expect(fixed.status).toBe(500);
    expect(await authed(url, token)).toBe(true);
    const { status, body } = await call(url, 'api/auth/token/regenerate', token, { method: 'POST' });
    expect(status).toBe(200);
    expect(await authed(url, body.token as string)).toBe(true);
  });

  it('宿主不受理（停机中）：回 409，口令与模式不变，回应不设 cookie', async () => {
    const { app, url, token } = await start({ tokenMode: 'persist' }, {});
    const cleanup = deferred();
    await app.plugins.register(webuiUser(cleanup.promise));
    const stopping = app.stop();
    try {
      const { status, setCookie } = await call(url, 'api/auth/token/fixed', token, {
        method: 'POST',
        body: { token: NEW_FIXED },
      });
      expect({ status, setCookie }).toEqual({ status: 409, setCookie: undefined });
      expect(await authed(url, NEW_FIXED)).toBe(false);
      expect((await call(url, 'api/auth/token', token)).body).toEqual({ token, mode: 'persist' });
    } finally {
      cleanup.resolve();
      await stopping;
    }
  });
});

describe('离开 persist', () => {
  const TOKEN_FILE = 'data:/webui/token';

  /** 等运行文件换成 settled 认可的那一次激活，交回它的地址与 cookie */
  const reloaded = (
    run: () => { url: string; cookie: string },
    settled: (info: { url: string; cookie: string }) => boolean,
  ) =>
    vi.waitFor(() => {
      const info = run();
      if (!settled(info)) throw new Error('运行文件还是上一次激活的');
      return info;
    }, WAIT);

  /** 经宿主的配置文档改本插件的口令模式，等运行文件换成下一次激活写的 */
  async function switchMode(
    app: App,
    run: () => { url: string; cookie: string },
    tokenMode: string,
  ): Promise<{ url: string; cookie: string }> {
    const before = run().cookie;
    const doc = app.bind({ hostConfig }).hostConfig.use;
    const result = await doc.applyPluginConfig(webuiServer.name, {
      ...doc.getPluginConfig(webuiServer.name),
      tokenMode,
      fixedToken: '',
    });
    expect(result.status).not.toBe('refused');
    return reloaded(run, info => info.cookie !== before);
  }

  /** 这次激活重新生成、存进 token 文件的口令：与离开 persist 之前的不同，旧口令不能登录、新的能 */
  async function expectRegenerated(files: MemoryFiles, at: { url: string; cookie: string }, leaked: string) {
    const fresh = String(files.get(TOKEN_FILE));
    expect(fresh).toMatch(/^[0-9a-f]{48}$/);
    expect(fresh).not.toBe(leaked);
    expect(at.cookie).toBe(cookieAt(at.url, fresh));
    expect(await authed(at.url, leaked)).toBe(false);
    expect(await authed(at.url, fresh)).toBe(true);
  }

  it('改成固定之后改回 persist（fixedToken 清空）：token 文件已随改成固定作废，重新生成口令，离开 persist 之前的口令不复活', async () => {
    const { app, url, files, run, token: leaked } = await start({ tokenMode: 'persist' }, {});
    expect(files.get(TOKEN_FILE)).toBe(leaked);
    const fixed = await call(url, 'api/auth/token/fixed', leaked, { method: 'POST', body: { token: NEW_FIXED } });
    expect(fixed.status).toBe(200);
    const fixedAt = await reloaded(run, info => info.cookie === cookieAt(info.url, NEW_FIXED));
    expect(files.has(TOKEN_FILE)).toBe(false);
    expect(await authed(fixedAt.url, leaked)).toBe(false);

    await expectRegenerated(files, await switchMode(app, run, 'persist'), leaked);
  });

  it('改成 ephemeral 之后改回 persist：同样重新生成，离开 persist 之前的口令不复活', async () => {
    const { app, files, run, token: leaked } = await start({ tokenMode: 'persist' }, {});
    const ephemeralAt = await switchMode(app, run, 'ephemeral');
    expect(files.has(TOKEN_FILE)).toBe(false);
    expect(await authed(ephemeralAt.url, leaked)).toBe(false);

    await expectRegenerated(files, await switchMode(app, run, 'persist'), leaked);
  });

  it('一直是 persist、只是重载：沿用存下的口令', async () => {
    const { app, url, files, run, token } = await start({ tokenMode: 'persist' }, {});
    await app.plugins.reload(webuiServer.name);
    // 端口配的是 0，重载之后重新挑：按运行文件里的新地址
    const next = await reloaded(run, info => info.url !== url);
    expect(next.cookie).toBe(cookieAt(next.url, token));
    expect(files.get(TOKEN_FILE)).toBe(token);
    expect(await authed(next.url, token)).toBe(true);
  });

  it('激活时不是 persist 而 token 文件删不掉：插件不起，写明原因，token 文件原样留着', async () => {
    const app = new App({ logger: new DefaultLogger('app', 'error', new LogHub()) });
    apps.push(app);
    provideEvents(app);
    const files: MemoryFiles = new Map([[TOKEN_FILE, 'zz-left-behind-token']]);
    const stored = memoryStorage(files);
    const remove = stored.delete;
    stored.delete = async uri => {
      if (uri === TOKEN_FILE) throw Object.assign(new Error(`EACCES: ${uri}`), { code: 'EACCES' });
      return remove(uri);
    };
    const bound = app.bind({ provide });
    bound.provide.use(storage, stored);
    bound.provide.use(sessionProtocol, {
      connect: () => ({ receive: async () => {}, close() {} }),
      resolveFile: () => undefined,
    });
    await registerNetwork(app);
    await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'ephemeral' });
    await pluginsSettled(app);
    const plugin = app.plugins.getPlugin(webuiServer.name);
    expect(plugin?.state).toBe('error');
    expect(summarizeError(plugin?.failure)).toContain(TOKEN_FILE);
    expect(summarizeError(plugin?.failure)).toContain('EACCES');
    expect(files.get(TOKEN_FILE)).toBe('zz-left-behind-token');
    expect(files.has('data:/webui/access.txt')).toBe(false);
  });
});
