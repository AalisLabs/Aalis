import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import {
  type WebuiAdminClientMessage,
  type WebuiAdminEvent,
  webuiClient,
  webuiServer,
} from '../../packages/api-webui/src/index.js';
import {
  App,
  type AppOptions,
  definePlugin,
  hostConfig,
  type Logger,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { createAdminChannel } from '../../packages/plugin-webui-server/src/admin-channel.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostLogs } from '../fixtures/host-logs.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort, upgrade, waitListening, webuiCookie } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// WebUI 的 /admin：会话之外的管理面事件推送。启动真的 webui-server，经真实的 WebSocket 收发：
// 认证、日志的订阅与退订、插件与页面登记表变化、服务端关闭与换前端，以及多个标签页的连接都是 WebSocket 升级。
// 事件只有 TypeScript 类型，帧的形状在这里逐字核对。末尾一组是各端点共用的升级来源校验。
// ════════════════════════════════════════════════════════════

/** Node 自带的 WebSocket（undici）接受 headers，DOM 类型里没有这个重载 */
type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const TOKEN = 'admin-channel-test-token-00000000';
const WEBUI_CONFIG = { host: '127.0.0.1', autoOpen: false, tokenMode: 'fixed', fixedToken: TOKEN };

const apps: App[] = [];
/** host-logs 接的中枢：推给页面的日志从这里来 */
const pageHub = new LogHub();
const sockets: WebSocket[] = [];
const rawSockets: Socket[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const socket of rawSockets.splice(0)) socket.destroy();
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 在 app 上装 webui-server（前面的插件由 setup 装）并启动；推给页面的日志取 host-logs，它接 pageHub */
async function start(app: App, setup?: (app: App) => Promise<void>) {
  apps.push(app);
  provideEvents(app);
  provideMemoryStorage(app);
  provideHostLogs(app, { hub: pageHub });
  const port = await freePort();
  await setup?.(app);
  await registerNetwork(app);
  await app.plugins.register(webuiServerPlugin, { ...WEBUI_CONFIG, port });
  await waitListening(port);
  return port;
}

const quietApp = (options: Partial<AppOptions> = {}) => new App({ logger: silentLogger(), ...options });

/** 一条 /admin 连接：收到的事件按到达顺序留存 */
async function openAdmin(port: number) {
  const ws = new (WebSocket as unknown as NodeWebSocketCtor)(`ws://127.0.0.1:${port}/admin`, {
    headers: { cookie: webuiCookie(port, TOKEN) },
  });
  sockets.push(ws);
  const events: WebuiAdminEvent[] = [];
  ws.onmessage = event => void events.push(JSON.parse(String(event.data)) as WebuiAdminEvent);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('连不上 /admin'));
  });
  const send = (message: WebuiAdminClientMessage | string) =>
    ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  const logs = () => events.flatMap(e => (e.type === 'log' ? [e.entry.message] : []));
  const count = (type: WebuiAdminEvent['type']) => events.filter(e => e.type === type).length;
  return { ws, events, send, logs, count };
}

describe('/admin 管理面推送', () => {
  it('升级请求：没有 token 或 token 不对回 401，带 token 的接受', async () => {
    const port = await start(quietApp());
    expect((await upgrade(port, '/admin', {}, rawSockets)).status).toBe(401);
    expect((await upgrade(port, '/admin', { cookie: webuiCookie(port, 'wrong') }, rawSockets)).status).toBe(401);
    expect((await upgrade(port, '/admin', { cookie: webuiCookie(port, TOKEN) }, rawSockets)).status).toBe(101);
  });

  it('日志：订阅之后才推、退订之后不推，可以再订阅；认不出的消息只告警，连接照常', async () => {
    // webui-server 自己的告警进这个中枢；推给页面的日志取 host-logs 接的 pageHub，探针往那里写
    const hub = new LogHub();
    const warns: string[] = [];
    hub.onEntry(e => {
      if (e.level === 'warn' && e.message.startsWith('WebUI /admin')) warns.push(e.message);
    });
    const port = await start(new App({ logger: new DefaultLogger('app', 'warn', hub) }));
    const probe = new DefaultLogger('admin-probe', 'info', pageHub);
    const a = await openAdmin(port);
    const b = await openAdmin(port);

    /** 同一条连接上的消息按序处理：垫一条认不出的消息，它的告警出来时，之前的消息都已生效 */
    const settled = async (conn: typeof a) => {
      const before = warns.length;
      conn.send('不是 JSON');
      await vi.waitFor(() => expect(warns.length).toBe(before + 1));
    };

    a.send(JSON.stringify({ type: 'nope' }));
    await vi.waitFor(() => expect(warns).toEqual(['WebUI /admin 收到认不出的消息，已忽略']));
    a.send({ type: 'log.subscribe' });
    await settled(a);
    probe.info('探针一');
    await vi.waitFor(() => expect(a.logs()).toEqual(['探针一']));
    expect(a.events.find(e => e.type === 'log')).toEqual({
      type: 'log',
      entry: {
        seq: expect.any(Number),
        timestamp: expect.any(String),
        level: 'info',
        scope: 'admin-probe',
        message: '探针一',
      },
    });

    a.send({ type: 'log.unsubscribe' });
    await settled(a);
    probe.info('探针二');
    // 一条连接上的推送按序到达：重新订阅后的探针三到了，之前的探针二要推就已经到了
    a.send({ type: 'log.subscribe' });
    await settled(a);
    probe.info('探针三');
    await vi.waitFor(() => expect(a.logs()).toEqual(['探针一', '探针三']));

    // 没订阅的 b 一条也没收到：它订阅之后的探针四是它收到的第一条
    b.send({ type: 'log.subscribe' });
    await settled(b);
    probe.info('探针四');
    await vi.waitFor(() => expect(b.logs()).toEqual(['探针四']));
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('插件停用与启用之后都推 plugins.changed', async () => {
    const probePlugin = definePlugin({ name: 'admin-probe-plugin', apply() {} });
    const app = quietApp();
    const port = await start(app, async app => void (await app.plugins.register(probePlugin)));
    const a = await openAdmin(port);

    await app.plugins.disable(probePlugin.name);
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBeGreaterThanOrEqual(1));
    const afterDisable = a.count('plugins.changed');
    await app.plugins.enable(probePlugin.name);
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBeGreaterThan(afterDisable));
    expect(new Set(a.events.map(e => JSON.stringify(e)))).toEqual(new Set(['{"type":"plugins.changed"}']));
  });

  it('宿主配置文档变了（host-config 的 watch）：推 plugins.changed，插件详情与界面语言据它重取', async () => {
    const { app } = hostedApp();
    const port = await start(app);
    const a = await openAdmin(port);
    const doc = app.bind({ hostConfig }).hostConfig.use;
    const before = a.count('plugins.changed');
    doc.set('zz-probe', { v: 1 });
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBe(before + 1));
    doc.set('zz-probe', { v: 2 });
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBe(before + 2));
  });

  it('页面登记与撤回：插件状态不变，也各推一次 plugins.changed', async () => {
    const app = quietApp();
    const port = await start(app);
    const a = await openAdmin(port);
    const pages = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/pages`, { headers: { cookie: webuiCookie(port, TOKEN) } });
      return ((await res.json()) as { pages: Array<{ key: string }> }).pages.map(p => p.key);
    };
    const service = app.bind({ services }).services.use.get(webuiServer)!;

    const before = a.count('plugins.changed');
    const off = service.addPage(
      { key: 'probe-page', title: '探针页', content: [{ type: 'markdown', id: 'm', data: () => '' }] },
      'admin-page-owner',
    );
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBe(before + 1));
    expect(await pages()).toContain('probe-page');
    off();
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBe(before + 2));
    expect(await pages()).not.toContain('probe-page');
  });

  it.each([
    ['应用停机', (app: App) => app.stop()],
    ['单独停用本插件', (app: App) => app.plugins.disable(webuiServerPlugin.name)],
  ])('%s：连接关闭之前推 server.closing', async (_, close) => {
    const app = quietApp();
    const port = await start(app);
    const a = await openAdmin(port);
    const closed = new Promise<void>(resolve => a.ws.addEventListener('close', () => resolve()));
    await close(app);
    await closed;
    expect(a.events.at(-1)).toEqual({ type: 'server.closing' });
  });

  it('切换前端：推 client.reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-admin-client-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>A</title>');
    const client = definePlugin({
      name: 'admin-client-a',
      uses: { provide },
      apply({ provide }) {
        provide.use(webuiClient, { getClientDir: () => dir });
      },
    });
    const { app } = hostedApp();
    const port = await start(app, async app => void (await app.plugins.register(client)));
    const a = await openAdmin(port);

    const res = await fetch(`http://127.0.0.1:${port}/api/services/webui-client/prefer`, {
      method: 'POST',
      headers: { cookie: webuiCookie(port, TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ contextId: client.name }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(a.events).toContainEqual({ type: 'client.reload' }));
  });

  it('主动提供前端的插件运行中上线、下线：胜者换了目录才重挂并推 client.reload；一家不剩时照旧托管最后挂上的目录并告警', async () => {
    const dirOf: Record<string, string> = {};
    const clientOf = (name: string, mark: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'aalis-admin-client-'));
      dirs.push(dir);
      dirOf[mark] = dir;
      writeFileSync(join(dir, 'index.html'), '<!doctype html>');
      writeFileSync(join(dir, 'mark.txt'), mark);
      return definePlugin({
        name,
        uses: { provide },
        apply({ provide }) {
          provide.use(webuiClient, { getClientDir: () => dir });
        },
      });
    };
    const mounts: string[] = [];
    const orphaned: string[] = [];
    const logger: Logger = {
      ...silentLogger(),
      info: (...args) => void (String(args[0]).startsWith('前端静态目录') && mounts.push(String(args[0]))),
      warn: (...args) => void (String(args[0]).includes('前端提供者') && orphaned.push(String(args[0]))),
      child: () => logger,
    };
    const app = quietApp({ logger });
    const port = await start(app, async app => void (await app.plugins.register(clientOf('zz-client-late-seat', 'B'))));
    // 开门之前的插件变化不重挂：启动只挂一次
    expect(mounts).toHaveLength(1);
    const a = await openAdmin(port);
    const mark = async () =>
      (await fetch(`http://127.0.0.1:${port}/mark.txt`, { headers: { cookie: webuiCookie(port, TOKEN) } })).text();
    /** 做一次插件变化并等它推到页面；交回这时托管的是哪个目录。plugins.changed 合并后才推，到时同一轮的重挂已做完 */
    const change = async (act: () => false | Promise<unknown>) => {
      const before = a.count('plugins.changed');
      await act();
      await pluginsSettled(app);
      await vi.waitFor(() => expect(a.count('plugins.changed')).toBeGreaterThan(before));
      return mark();
    };
    expect(await mark()).toBe('B');

    // 同优先级按位次：实例名排在前面的后来者胜出
    expect(await change(() => app.plugins.register(clientOf('aa-client-early-seat', 'A')))).toBe('A');
    await vi.waitFor(() => expect(a.count('client.reload')).toBe(1));

    // 胜者没换的插件变化不重挂
    expect(await change(() => app.plugins.register(definePlugin({ name: 'zz-unrelated', apply() {} })))).toBe('A');
    expect(a.count('client.reload')).toBe(1);

    expect(await change(() => app.plugins.disable('aa-client-early-seat'))).toBe('B');
    await vi.waitFor(() => expect(a.count('client.reload')).toBe(2));

    // 一家都不剩：没有可换的目录，不推；照旧托管最后挂上的那个，告警一次写明是哪个目录
    expect(orphaned).toEqual([]);
    expect(await change(() => app.plugins.disable('zz-client-late-seat'))).toBe('B');
    expect(a.count('client.reload')).toBe(2);
    expect(orphaned).toEqual([`已没有前端提供者（webui-client），仍在托管最后挂上的前端目录: ${dirOf.B}`]);
    // 还是一家不剩时的别的插件变化不再告警
    await change(() => app.plugins.register(definePlugin({ name: 'zz-unrelated-later', apply() {} })));
    expect(orphaned).toHaveLength(1);
    // 又有了提供者之后再一家不剩：再告警一次
    expect(await change(() => app.plugins.enable('aa-client-early-seat'))).toBe('A');
    await change(() => app.plugins.disable('aa-client-early-seat'));
    expect(orphaned).toEqual([
      `已没有前端提供者（webui-client），仍在托管最后挂上的前端目录: ${dirOf.B}`,
      `已没有前端提供者（webui-client），仍在托管最后挂上的前端目录: ${dirOf.A}`,
    ]);
  });

  it('启动时一个前端都没有、从没挂过目录：之后的插件变化不报「已没有前端提供者」', async () => {
    const warns: string[] = [];
    const logger: Logger = {
      ...silentLogger(),
      warn: (...args) => void warns.push(String(args[0])),
      child: () => logger,
    };
    const app = quietApp({ logger });
    const port = await start(app);
    expect(warns.some(line => line.includes('未发现任何前端'))).toBe(true);
    const a = await openAdmin(port);
    const before = a.count('plugins.changed');
    await app.plugins.register(definePlugin({ name: 'zz-unrelated', apply() {} }));
    await pluginsSettled(app);
    await vi.waitFor(() => expect(a.count('plugins.changed')).toBeGreaterThan(before));
    expect(warns.filter(line => line.includes('前端提供者'))).toEqual([]);
  });

  it('8 个标签页的 /admin 与 /session 都是 WebSocket 升级（101），不占浏览器对每个主机约 6 条的 HTTP 连接', async () => {
    const app = quietApp();
    // /session 接到一个只收不发的会话服务替身，连接一直开着
    app.bind({ provide }).provide.use(sessionProtocol, {
      connect: () => ({ receive: async () => {}, close() {} }),
      resolveFile: () => undefined,
    });
    const port = await start(app);
    for (let tab = 0; tab < 8; tab++) {
      expect((await upgrade(port, '/admin', { cookie: webuiCookie(port, TOKEN) }, rawSockets)).status).toBe(101);
      expect((await upgrade(port, '/session', { cookie: webuiCookie(port, TOKEN) }, rawSockets)).status).toBe(101);
    }
  });
});

describe('plugins.changed 合并推', () => {
  /** 一条开着的连接的替身：记下推来的帧 */
  function channel() {
    const admin = createAdminChannel(silentLogger(), () => () => true);
    const frames: string[] = [];
    admin.accept({ readyState: 1, send: (json: string) => frames.push(json), on() {} } as never);
    const changes = () => frames.filter(json => json === '{"type":"plugins.changed"}').length;
    return { admin, frames, changes };
  }
  // 先撤假定时器上的监视再换回真的：监视留着时，换回之后全局没有 setTimeout
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('连着来的只推一次：最后一次之后静 50 毫秒才推，推过之后再来的另起一段；别的事件照常当场推', () => {
    vi.useFakeTimers();
    const { admin, frames, changes } = channel();
    admin.send({ type: 'plugins.changed' });
    vi.advanceTimersByTime(30);
    admin.send({ type: 'plugins.changed' });
    admin.send({ type: 'client.reload' });
    expect(frames).toEqual(['{"type":"client.reload"}']);
    vi.advanceTimersByTime(49);
    expect(changes()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(changes()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(changes()).toBe(1);
    // 推过之后再来的另起一段，照样静 50 毫秒才推
    admin.send({ type: 'plugins.changed' });
    vi.advanceTimersByTime(49);
    expect(changes()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(changes()).toBe(2);
  });

  it('一直有变动、静不到 50 毫秒时，从压着的第一次起 500 毫秒推一次', () => {
    vi.useFakeTimers();
    const { admin, changes } = channel();
    // 第 0 到 480 毫秒每 40 毫秒一次，停在第 499 毫秒
    for (let t = 0; t <= 480; t += 40) {
      admin.send({ type: 'plugins.changed' });
      vi.advanceTimersByTime(t === 480 ? 19 : 40);
    }
    expect(changes()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(changes()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(changes()).toBe(1);
  });

  it('主线程忙过了 500 毫秒的上限之后又来一次：定时器的时长是 0，不是负数', () => {
    vi.useFakeTimers();
    const delays = vi.spyOn(globalThis, 'setTimeout');
    const { admin } = channel();
    admin.send({ type: 'plugins.changed' });
    vi.setSystemTime(Date.now() + 1000);
    admin.send({ type: 'plugins.changed' });
    expect(delays.mock.calls.map(([, ms]) => ms)).toEqual([50, 0]);
  });

  it('关掉之后压着的不再推', () => {
    vi.useFakeTimers();
    const { admin, changes } = channel();
    admin.send({ type: 'plugins.changed' });
    admin.dispose();
    vi.advanceTimersByTime(1000);
    expect(changes()).toBe(0);
  });
});

describe('WebSocket 升级的来源校验', () => {
  it('/session、/admin：同源与不带 Origin 的接受；跨源回 403，同一主机的别的端口、换个主机名、Origin 为 null 都算跨源', async () => {
    const port = await start(quietApp());
    const crossOrigins = [`http://127.0.0.1:${port + 1}`, `http://localhost:${port}`, 'https://evil.example', 'null'];
    for (const path of ['/session', '/admin']) {
      const sameOrigin = { cookie: webuiCookie(port, TOKEN), origin: `http://127.0.0.1:${port}` };
      expect((await upgrade(port, path, sameOrigin, rawSockets)).status).toBe(101);
      expect((await upgrade(port, path, { cookie: webuiCookie(port, TOKEN) }, rawSockets)).status).toBe(101);
      for (const origin of crossOrigins) {
        const { status } = await upgrade(port, path, { cookie: webuiCookie(port, TOKEN), origin }, rawSockets);
        expect(status, `${path} ${origin}`).toBe(403);
      }
    }
  });
});
