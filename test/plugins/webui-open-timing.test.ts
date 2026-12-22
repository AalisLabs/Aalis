import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';
import { freePort, waitListening } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 开门（登记前端、listen）在本插件激活时就做，不等别的插件：一个插件初始化一直不结束时管理界面照样连得上。实例在读登录口令期间
// 被关掉（reload、disable）的不再登记与监听，接手的新实例 listen 不撞 EADDRINUSE，停用之后端口不再应答。
// 用一个读得慢的 storage 让实例停在读登录口令上，再关掉它。实例在等监听开好期间被关掉的，醒来不再写 access.txt，开好的监听随即关掉。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const id = webuiServerPlugin.name;

async function answers(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    return true;
  } catch {
    return false;
  }
}

describe('webui-server：开门的时机', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  /** 放了一份扫得到的前端的数据目录：已开始关闭的实例若照常登记，会撞上「正在关，不再收新的登记」 */
  function homeWithClient(): string {
    const home = mkdtempSync(join(tmpdir(), 'aalis-webui-open-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const client = join(home, 'packages', 'fake-client');
    mkdirSync(join(client, 'dist'), { recursive: true });
    writeFileSync(join(client, 'package.json'), JSON.stringify({ name: 'fake-client', aalis: { client: true } }));
    writeFileSync(join(client, 'dist', 'index.html'), '<!doctype html><title>fake</title>');
    return home;
  }

  /** 一个实例：level 及以上的日志进 said；files 是 storage（不给时用内存的）；net 是网络服务的替身（不给时登记真的） */
  async function instance(
    level: 'info' | 'warn',
    files: StorageService = memoryStorage(new Map()),
    net?: NetworkProvider,
  ) {
    const said: string[] = [];
    const logHub = new LogHub();
    logHub.onEntry(e => said.push(e.message));
    const app = new App({ logger: new DefaultLogger('app', level, logHub) });
    provideEvents(app);
    cleanups.push(() => app.stop());
    app.bind({ provide }).provide.use(storage, files);
    if (net) app.bind({ provide }).provide.use(network, net);
    else await registerNetwork(app);
    return { app, said };
  }

  it('别的插件还在初始化（一直不结束）时照样监听、连得上，之后再有插件起来也不再开一遍', async () => {
    const port = await freePort();
    const { app, said } = await instance('info');
    const gate = deferred();
    cleanups.push(() => gate.resolve());
    const slow = definePlugin({
      name: 'slow',
      async apply() {
        await gate.promise;
      },
    });
    const loaded = Promise.all([
      app.plugins.register(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false }),
      app.plugins.register(slow),
    ]);
    await vi.waitFor(() => expect(app.plugins.getPlugin(id)?.state).toBe('active'), { interval: 5 });
    await waitListening(port);
    expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating');

    gate.resolve();
    await loaded;
    await app.plugins.register(definePlugin({ name: 'later', apply() {} }));
    await pluginsSettled(app);
    await sleep(50);
    expect(said.filter(m => m.startsWith('WebUI 已启动'))).toHaveLength(1);
  });

  it('读登录口令期间被重载：被关掉的那次醒来不登记前端、不监听，接手的那次照常监听，没有 EADDRINUSE；停用后端口不再应答', async () => {
    const port = await freePort();
    const reading = deferred();
    const release = deferred();
    cleanups.push(() => release.resolve());
    const files = memoryStorage(new Map());
    let first = true;
    // 只有第一次读令牌停住：接手的那次照常读
    const slowStorage = {
      ...files,
      async readFile(...args: Parameters<StorageService['readFile']>) {
        if (!first) return files.readFile(...args);
        first = false;
        reading.resolve();
        await release.promise;
        return 'persisted-token-0123456789abcdef';
      },
    } as StorageService;
    const { app, said } = await instance('info', slowStorage);
    provideHostPaths(app, homeWithClient());
    const serving = app.plugins.register(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await reading.promise;
    // 重载在调用的同步段里就触发这次激活的取消信号，之后才等在途的读令牌
    const reloading = app.plugins.reload(id);
    release.resolve();
    await Promise.all([serving, reloading]);
    await waitListening(port);
    await sleep(50);
    expect(said.filter(m => m.startsWith('WebUI 已启动'))).toHaveLength(1);
    expect(said.filter(m => m.includes('EADDRINUSE') || m.includes('正在关，不再收新的登记'))).toEqual([]);

    await app.plugins.disable(id);
    expect(await answers(port)).toBe(false);
  });

  it('读登录口令期间被停用：醒来不登记前端、不监听', async () => {
    const port = await freePort();
    const reading = deferred();
    const release = deferred();
    cleanups.push(() => release.resolve());
    const slowStorage = {
      ...memoryStorage(new Map()),
      async readFile() {
        reading.resolve();
        await release.promise;
        return 'persisted-token-0123456789abcdef';
      },
    } as StorageService;
    const { app, said } = await instance('warn', slowStorage);
    provideHostPaths(app, homeWithClient());
    const serving = app.plugins.register(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await reading.promise;
    // 停用在调用的同步段里就触发取消信号，之后才等在途的读令牌
    const disabling = app.plugins.disable(id);
    release.resolve();
    await Promise.all([serving, disabling]);
    await sleep(50);
    expect(await answers(port)).toBe(false);
    expect(said.filter(m => m.includes('正在关，不再收新的登记'))).toEqual([]);
  });

  it('等监听开好期间被停用：醒来不写 access.txt，开好的监听随即关掉', async () => {
    const port = await freePort();
    const listening = deferred();
    const release = deferred();
    cleanups.push(() => release.resolve());
    // 只有 serve 的替身：开监听前停一下，放行后在给的地址上真的听起来
    const slowNetwork = {
      async serve(_caller, { host, port }, { request }) {
        listening.resolve();
        await release.promise;
        const server = createServer(request);
        await new Promise<void>(resolve => server.listen(port, host, resolve));
        return server;
      },
    } as NetworkProvider;
    const { app, said } = await instance('info', undefined, slowNetwork);
    provideHostPaths(app, homeWithClient());
    const serving = app.plugins.register(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await listening.promise;
    const disabling = app.plugins.disable(id);
    release.resolve();
    await Promise.all([serving, disabling]);
    await sleep(50);
    expect(await answers(port)).toBe(false);
    expect(said.filter(m => m.includes('登录口令已写入'))).toEqual([]);
  });
});
