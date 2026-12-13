import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type LogFilter,
  logMatcher,
  type WebuiAdminClientMessage,
  type WebuiAdminEvent,
} from '../../packages/api-webui/src/index.js';
import { App, definePlugin } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { parseLogFilter, logMatcher as serverMatcher } from '../../packages/plugin-webui-server/src/logs.js';
import {
  DefaultLogger,
  formatLogLine,
  type LogEntry,
  LogHub,
  type LogLevel,
} from '../../packages/schema-log/src/index.js';
import { provideHostLogs } from '../fixtures/host-logs.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 日志的筛选：级别（这一级及以上）、插件实例与文字。历史（GET /api/logs/tail、/api/logs/range）与 /admin 上的实时推送
// 按同一份筛选在服务端筛。日志作用域是根作用域、实例 id、插件分出的子作用域依次用「:」接起来：按插件筛时认实例与
// 它的子作用域，后缀实例（name:suffix）与主实例的子作用域同形，按登记着的最长的实例 id 认；卸掉的插件照样能按名字筛
// ════════════════════════════════════════════════════════════

/** Node 自带的 WebSocket（undici）接受 headers，DOM 类型里没有这个重载 */
type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const TOKEN = 'webui-logs-test-token-000000000000';

const apps: App[] = [];
const sockets: WebSocket[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const probe = definePlugin({ name: 'zz-log-a', apply() {} });
/** host-logs 接的中枢：推给页面的日志从这里来 */
const pageHub = new LogHub();
const other = definePlugin({ name: 'zz-log-b', apply() {} });

const line = (seq: number, level: LogLevel, scope: string, message: string): LogEntry => ({
  seq,
  timestamp: `2026-10-04T10:00:0${seq}.000+08:00`,
  level,
  scope,
  message,
});

/** 写进 logs/latest.log 的历史：两个实例与它们的子作用域、另一个插件、宿主、卸掉的插件与根作用域 */
const HISTORY = [
  line(1, 'info', 'aalis:zz-log-a', 'A 启动'),
  line(2, 'debug', 'aalis:zz-log-a:worker', 'A 的子作用域'),
  line(3, 'warn', 'aalis:zz-log-a:2', '第二个实例告警'),
  line(4, 'error', 'aalis:zz-log-a:2:worker', '第二个实例的子作用域出错'),
  line(5, 'error', 'aalis:zz-log-b', 'B 出错：Timeout'),
  line(6, 'info', 'aalis:runtime', '宿主的日志'),
  line(7, 'info', 'aalis:zz-log-gone', '卸掉的插件'),
  line(8, 'info', 'aalis', '根作用域'),
];

describe('日志筛选规则', () => {
  it('按级别下限、正文和最长的已登记实例名同时筛选，仍可查询已卸载实例', () => {
    const match = logMatcher(['zz-log-a', 'zz-log-a:2', 'zz-log-b']);
    const selected = (filter: LogFilter) => HISTORY.filter(match(filter)).map(entry => entry.seq);
    expect(selected({})).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(selected({ plugin: 'zz-log-a' })).toEqual([1, 2]);
    expect(selected({ plugin: 'zz-log-a:2', level: 'warn', text: '实例' })).toEqual([3, 4]);
    expect(selected({ plugin: 'zz-log-a:2', level: 'error', text: '实例' })).toEqual([4]);
    expect(selected({ plugin: 'zz-log-b', text: 'tIMEoUT' })).toEqual([5]);
    expect(selected({ plugin: 'zz-log-b', text: '启动' })).toEqual([]);
    expect(selected({ plugin: 'zz-log-gone' })).toEqual([7]);
    expect(selected({ plugin: 'zz-log' })).toEqual([]);
  });

  it('服务端沿用同一订阅时也按当前登记表区分后缀实例与子作用域', () => {
    const names = new Set(['zz-log-a']);
    const match = serverMatcher(name => names.has(name))({ plugin: 'zz-log-a' });
    expect(HISTORY.filter(match)).toEqual(HISTORY.slice(0, 4));
    names.add('zz-log-a:2');
    expect(HISTORY.filter(match)).toEqual(HISTORY.slice(0, 2));
  });

  it('服务端接受最低级别，忽略空筛选，拒绝未知级别和重复参数', () => {
    expect(parseLogFilter({ level: 'debug', plugin: '', text: '' })).toEqual({ level: 'debug' });
    expect(parseLogFilter({ level: 'other' })).toBeUndefined();
    expect(parseLogFilter({ level: ['warn', 'error'] })).toBeUndefined();
  });
});

/**
 * 启动 webui-server：host-logs 的历史读临时数据目录的 logs/latest.log，实时接 pageHub；装着 zz-log-a、它的实例 2 与
 * zz-log-b。应用自己的日志进 hub（只收告警及以上），不进推给页面的 pageHub
 */
async function start(hub = new LogHub()) {
  const home = mkdtempSync(join(tmpdir(), 'aalis-webui-logs-'));
  homes.push(home);
  mkdirSync(join(home, 'logs'));
  const file = join(home, 'logs', 'latest.log');
  writeFileSync(file, HISTORY.map(formatLogLine).join(''));
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  provideEvents(app);
  apps.push(app);
  provideHostPaths(app, home);
  provideHostLogs(app, { hub: pageHub, file });
  const port = await freePort();
  await app.plugins.register(storageLocal, {});
  await app.plugins.register(probe);
  await app.plugins.register(probe, {}, 'zz-log-a:2');
  await app.plugins.register(other);
  await registerNetwork(app);
  await app.plugins.register(webuiServerPlugin, {
    host: '127.0.0.1',
    port,
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
  });
  await waitListening(port);
  return port;
}

async function get(port: number, path: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie: webuiCookie(port, TOKEN) } });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** 回来的日志的序号 */
const seqs = async (port: number, path: string) => {
  const { status, body } = await get(port, path);
  expect(status, path).toBe(200);
  return (body as LogEntry[]).map(entry => entry.seq);
};

describe('日志的历史', () => {
  it('按级别、插件、文字筛，三项可以一起用；limit 取最后几条符合的，range 往前翻同样筛', async () => {
    const port = await start();
    expect(await seqs(port, '/api/logs/tail')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await seqs(port, '/api/logs/tail?level=warn')).toEqual([3, 4, 5]);
    expect(await seqs(port, '/api/logs/tail?level=info')).toEqual([1, 3, 4, 5, 6, 7, 8]);
    // 实例认它的子作用域；实例 2 登记着，它的日志不算主实例的
    expect(await seqs(port, '/api/logs/tail?plugin=zz-log-a')).toEqual([1, 2]);
    expect(await seqs(port, `/api/logs/tail?plugin=${encodeURIComponent('zz-log-a:2')}`)).toEqual([3, 4]);
    // 卸掉了的插件不在登记表里，照样按名字认
    expect(await seqs(port, '/api/logs/tail?plugin=zz-log-gone')).toEqual([7]);
    // 根作用域后面没有实例
    expect(await seqs(port, '/api/logs/tail?plugin=aalis')).toEqual([]);
    expect(await seqs(port, '/api/logs/tail?text=timeout')).toEqual([5]);
    expect(await seqs(port, `/api/logs/tail?text=${encodeURIComponent('实例')}`)).toEqual([3, 4]);
    expect(await seqs(port, `/api/logs/tail?level=error&plugin=${encodeURIComponent('zz-log-a:2')}`)).toEqual([4]);
    // 空的筛选项当没给
    expect(await seqs(port, '/api/logs/tail?level=&plugin=&text=')).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    expect(await seqs(port, '/api/logs/tail?plugin=zz-log-a&limit=1')).toEqual([2]);
    expect(await seqs(port, '/api/logs/range?plugin=zz-log-a&before=2')).toEqual([1]);
    expect(await seqs(port, '/api/logs/range?level=error&before=5&limit=1')).toEqual([4]);
  });

  it('筛选写法不对回 400：级别不是四种之一，或同一项给了几次', async () => {
    const port = await start();
    for (const path of [
      '/api/logs/tail?level=fatal',
      '/api/logs/tail?plugin=a&plugin=b',
      '/api/logs/range?before=5&text=a&text=b',
    ]) {
      const { status, body } = await get(port, path);
      expect(status, path).toBe(400);
      expect(body, path).toEqual({ error: expect.any(String) });
    }
  });
});

/** 一条 /admin 连接：收到的日志按到达顺序留存 */
async function openAdmin(port: number) {
  const ws = new (WebSocket as unknown as NodeWebSocketCtor)(`ws://127.0.0.1:${port}/admin`, {
    headers: { cookie: webuiCookie(port, TOKEN) },
  });
  sockets.push(ws);
  const logs: string[] = [];
  ws.onmessage = event => {
    const e = JSON.parse(String(event.data)) as WebuiAdminEvent;
    if (e.type === 'log') logs.push(e.entry.message);
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('连不上 /admin'));
  });
  const send = (message: WebuiAdminClientMessage | Record<string, unknown>) => ws.send(JSON.stringify(message));
  return { send, logs };
}

describe('实时日志', () => {
  it('订阅时带上筛选只推符合的；再订阅换掉筛选，不带筛选推全部；筛选写法不对的订阅告警后忽略，之前的订阅照旧', async () => {
    const hub = new LogHub();
    const warns: string[] = [];
    hub.onEntry(entry => {
      if (entry.level === 'warn' && entry.message.startsWith('WebUI /admin')) warns.push(entry.message);
    });
    const port = await start(hub);
    // 推给页面的日志取 host-logs，它接 pageHub；探针往那里写，作用域与插件的一样
    const a = new DefaultLogger('aalis:zz-log-a', 'debug', pageHub);
    const a2 = new DefaultLogger('aalis:zz-log-a:2', 'debug', pageHub);
    const b = new DefaultLogger('aalis:zz-log-b', 'debug', pageHub);
    const conn = await openAdmin(port);
    /** 等这条连接上之前的消息都生效：垫一条认不出的消息，它的告警出来时前面的都处理过了 */
    const settled = async () => {
      const before = warns.length;
      conn.send({ type: 'nope' });
      await vi.waitFor(() => expect(warns.length).toBe(before + 1));
    };
    const subscribe = async (filter?: LogFilter | Record<string, unknown>) => {
      conn.send(filter === undefined ? { type: 'log.subscribe' } : { type: 'log.subscribe', filter });
      await settled();
    };

    await subscribe({ plugin: 'zz-log-a', level: 'info' });
    a.debug('A 调试');
    a.info('A 信息');
    a2.error('A2 出错');
    b.error('B 出错');
    a.child('worker').warn('A 子作用域告警');
    await vi.waitFor(() => expect(conn.logs).toEqual(['A 信息', 'A 子作用域告警']));

    await subscribe({ text: 'TIMEOUT' });
    b.info('B 等待 timeout');
    a.info('A 无关');
    await vi.waitFor(() => expect(conn.logs.slice(2)).toEqual(['B 等待 timeout']));

    // 写法不对：只告警，之前按文字筛的订阅照旧
    const before = warns.length;
    conn.send({ type: 'log.subscribe', filter: { level: 'fatal' } });
    await vi.waitFor(() => expect(warns.length).toBe(before + 1));
    b.info('又一次 timeout');
    a.info('仍然无关');
    await vi.waitFor(() => expect(conn.logs.slice(3)).toEqual(['又一次 timeout']));

    await subscribe();
    a.debug('全部都推');
    await vi.waitFor(() => expect(conn.logs.slice(4)).toEqual(['全部都推']));
  });

  it('内核说某个插件的话记在它名下：按这个插件筛，看得到它激活失败的那一条与抛出的错误的 stack', async () => {
    // 应用自己的日志也进推给页面的中枢，像真实宿主那样
    const port = await start(pageHub);
    const conn = await openAdmin(port);
    conn.send({ type: 'log.subscribe', filter: { plugin: 'zz-log-broken', level: 'error' } });
    // 订阅生效之前写的收不到：反复写探针，到收到一条为止
    const probing = new DefaultLogger('app:zz-log-broken', 'debug', pageHub);
    await vi.waitFor(() => {
      probing.error('订阅已生效');
      expect(conn.logs).toContain('订阅已生效');
    });
    const boom = new Error('boom');
    await apps[apps.length - 1].plugins.register(
      definePlugin({
        name: 'zz-log-broken',
        apply() {
          throw boom;
        },
      }),
    );
    await vi.waitFor(() =>
      expect(conn.logs.filter(message => message !== '订阅已生效')).toEqual([
        `插件 "zz-log-broken" 激活失败: ${boom.stack}`,
      ]),
    );
  });
});
