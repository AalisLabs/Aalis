import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostPaths } from '../../packages/api-host-paths/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer as webuiService } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';

// ════════════════════════════════════════════════════════════
// WebUI 服务开始监听后，把本机客户端连接要的地址与 Cookie 串写进数据目录 run 目录下的 webui.json，按凭据写（0600）；
// 关闭时删掉它，已被别的实例换掉的留着。地址里的端口是实际监听的（配成 0 时由系统挑），access.txt 与启动日志里的地址
// 与它是同一个；IPv6 地址在地址里带方括号。监听一律在本机回环、端口 0，数据目录是新建的临时目录。
// ════════════════════════════════════════════════════════════

/** Node 自带的 WebSocket（undici）接受 headers，DOM 类型里没有这个重载 */
type NodeWebSocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const CONFIG = { port: 0, autoOpen: false, tokenMode: 'fixed', fixedToken: 'run-file-test-token-00000000000000' };

const apps: App[] = [];
const homes: string[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const WAIT = { timeout: 3000, interval: 20 };

/**
 * webui-server 加上它要的最少几样：host-paths（临时数据目录）、事件、内存 storage、什么都不做的会话服务替身。
 * prepare 在启用 webui-server 之前对数据目录做手脚、登记别的插件
 */
async function launch(host = '127.0.0.1', prepare?: (paths: HostPaths, app: App) => unknown) {
  const infos: string[] = [];
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (...args: unknown[]) => void infos.push(args.map(String).join(' ')),
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const app = new App({ logger });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-run-file-'));
  homes.push(home);
  const paths = provideHostPaths(app, home);
  await prepare?.(paths, app);
  provideEvents(app);
  const files: MemoryFiles = new Map();
  const bound = app.bind({ provide });
  bound.provide.use(storage, memoryStorage(files));
  bound.provide.use(sessionProtocol, {
    connect: () => ({ receive: async () => {}, close() {} }),
    resolveFile: () => undefined,
  });
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { ...CONFIG, host });
  return { app, paths, files, infos, warns };
}

/** 启动并等运行文件写出 */
async function start(host?: string, prepare?: Parameters<typeof launch>[1]) {
  const launched = await launch(host, prepare);
  const runFile = join(launched.paths.run, 'webui.json');
  const info = await vi.waitFor(() => JSON.parse(readFileSync(runFile, 'utf-8')) as Record<string, string>, WAIT);
  return { ...launched, runDir: launched.paths.run, runFile, info };
}

/** 带着 Cookie 串连 /session：升级被接受即通过了认证 */
async function openSession(base: string, cookie: string): Promise<void> {
  const url = new URL('session', base);
  url.protocol = 'ws:';
  const ws = new (WebSocket as unknown as NodeWebSocketCtor)(url.href, { headers: { cookie } });
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`连不上 ${url.href}`));
  });
}

describe('WebUI 服务的运行文件', () => {
  it('开始监听后写出运行文件：实际端口的地址与能通过 /session 认证的 Cookie 串，只给本机用户读写', async () => {
    const { runDir, runFile, info } = await start();
    expect(Object.keys(info).sort()).toEqual(['cookie', 'url']);
    const url = new URL(info.url);
    expect(url.hostname).toBe('127.0.0.1');
    expect(Number(url.port)).toBeGreaterThan(0);
    // cookie 名并进实际监听的端口（配的是 0）
    expect(info.cookie).toBe(`aalis_webui_token_${url.port}=${CONFIG.fixedToken}`);
    expect(statSync(runFile).mode & 0o777).toBe(0o600);
    // 先写临时文件再改名：run 目录里不留临时文件
    expect(readdirSync(runDir)).toEqual(['webui.json']);
    await openSession(info.url, info.cookie);
  });

  it('端口配 0 时，access.txt 与启动日志里的地址同样是实际端口', async () => {
    const { info, files, infos } = await start();
    expect(Number(new URL(info.url).port)).toBeGreaterThan(0);
    await vi.waitFor(() => expect(String(files.get('data:/webui/access.txt'))).toContain(`URL: ${info.url}`), WAIT);
    expect(infos).toContain(`WebUI 已启动: ${info.url}`);
  });

  it('端口配 0 时，交出的服务报的端口是实际监听的：开始监听之前没有（undefined），之后不是 0', async () => {
    // 服务一发布，要用它的插件就可以起：这时还没开始监听
    const before: Array<number | undefined> = [];
    const { app, info } = await start(undefined, async (_paths, app) => {
      await app.plugins.register(
        definePlugin({
          name: 'zz-port-reader',
          uses: { webui: webuiService },
          apply({ webui }) {
            before.push(webui.use.getPort());
          },
        }),
      );
    });
    expect(before).toEqual([undefined]);
    const port = app.bind({ webui: webuiService }).webui.use.getPort();
    expect(port).not.toBe(0);
    expect(port).toBe(Number(new URL(info.url).port));
    expect((await fetch(`http://127.0.0.1:${port}/api/auth/status`)).ok).toBe(true);
  });

  it('运行文件写不进去时记一条告警，不留临时文件，WebUI 照常运行', async () => {
    // 运行文件的位置上是个非空目录：临时文件写得出来，改名盖不过去
    const { paths, files, warns } = await launch(undefined, p =>
      mkdirSync(join(p.run, 'webui.json', 'occupied'), { recursive: true }),
    );
    await vi.waitFor(() => expect(warns.join('\n')).toContain('运行文件'), WAIT);
    // 先记告警，再删临时文件
    await vi.waitFor(() => expect(readdirSync(paths.run)).toEqual(['webui.json']), WAIT);
    const access = await vi.waitFor(() => {
      const text = files.get('data:/webui/access.txt');
      if (text === undefined) throw new Error('access.txt 还没写');
      return String(text);
    }, WAIT);
    const url = /^URL: (\S+)$/m.exec(access)?.[1];
    expect((await fetch(`${url}api/auth/status`)).ok).toBe(true);
  });

  it('IPv6 地址写进地址时带方括号', async () => {
    const { info } = await start('::1');
    expect(info.url).toMatch(/^http:\/\/\[::1\]:[1-9]\d*\/$/);
    await openSession(info.url, info.cookie);
  });

  it('关闭时删掉运行文件', async () => {
    const { app, runFile } = await start();
    apps.splice(apps.indexOf(app), 1);
    await app.stop();
    expect(existsSync(runFile)).toBe(false);
  });

  it('运行文件已被别的实例换掉时，关闭不删它', async () => {
    const { app, runFile } = await start();
    const other = '{"url":"http://127.0.0.1:1/","cookie":"aalis_webui_token_1=other"}\n';
    writeFileSync(runFile, other);
    apps.splice(apps.indexOf(app), 1);
    await app.stop();
    expect(readFileSync(runFile, 'utf-8')).toBe(other);
  });
});
