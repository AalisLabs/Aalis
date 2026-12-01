import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, LogHub, lifecycle, provide } from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { freePort, waitListening } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 开门（登记前端、listen）排在没有正在初始化的插件之后，再等 token 读回。实例在等别的插件初始化期间被关掉
// （reload、disable），还有插件在初始化时应用就停机，或在等读回期间被停用，都不能再登记与监听：否则它成了占着端口的旧实例，
// 接手的新实例 listen 报 EADDRINUSE，禁用之后端口照样应答。
// 用一个 apply 卡在闸上的插件让 reload 之后一直有插件在初始化，在新实例等它期间再关掉它；
// 用一个读得慢的 storage 让实例停在等读回上，再关掉它。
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

describe('webui-server：开门前的等待期间被关掉的实例不再登记与监听', () => {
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

  async function start() {
    const port = await freePort();
    const logs: string[] = [];
    const logHub = new LogHub();
    logHub.onEntry(e => {
      if (e.level === 'warn' || e.level === 'error') logs.push(e.message);
    });
    const app = new App({ logLevel: 'warn', logHub });
    provideEvents(app);
    cleanups.push(() => app.stop());
    provideHostPaths(app, homeWithClient());
    await app.plugin(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await waitListening(port);

    // reload 之后新实例等没有正在初始化的插件才开门；慢插件的 apply 卡在闸上，放开之前一直有插件在初始化
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    cleanups.push(release);
    void app.plugins.reload(id);
    void app.plugin(
      definePlugin({
        name: 'slow',
        async apply() {
          await gate;
        },
      }),
    );
    // 新实例起来了、慢插件还在初始化：它这时正等着开门
    await vi.waitFor(() => expect(app.plugins.getPlugin(id)?.state).toBe('active'), { interval: 5 });
    expect(app.plugins.getPlugin('slow')?.state).toBe('activating');
    return { app, port, logs, release };
  }

  it('再 reload：只有接手的实例在监听，没有 EADDRINUSE，禁用后端口不再应答', async () => {
    const { app, port, logs, release } = await start();
    await app.plugins.reload(id);
    release();
    await waitListening(port);
    await sleep(50);
    expect(logs.filter(m => m.includes('EADDRINUSE') || m.includes('正在关，不再收新的登记'))).toEqual([]);

    await app.plugins.disable(id);
    expect(await answers(port)).toBe(false);
  });

  it('disable：还在等别的插件初始化的实例不登记前端、不监听', async () => {
    const { app, port, logs, release } = await start();
    await app.plugins.disable(id);
    release();
    await pluginsSettled(app);
    await sleep(50);
    expect(await answers(port)).toBe(false);
    expect(logs.filter(m => m.includes('正在关，不再收新的登记'))).toEqual([]);
  });

  /** webui-server 与一个 apply 卡在 release 之前的插件一起登记；listened() 是记了几次「WebUI 已启动」 */
  async function round() {
    const port = await freePort();
    const said: string[] = [];
    const logHub = new LogHub();
    logHub.onEntry(e => said.push(e.message));
    const app = new App({ logLevel: 'info', logHub });
    provideEvents(app);
    cleanups.push(() => app.stop());
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    cleanups.push(release);
    const slow = definePlugin({
      name: 'slow',
      async apply() {
        await gate;
      },
    });
    const loaded = Promise.all([
      app.plugin(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false }),
      app.plugin(slow),
    ]);
    await vi.waitFor(() => expect(app.plugins.getPlugin(id)?.state).toBe('active'), { interval: 5 });
    expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating');
    return { app, port, loaded, release, said, listened: () => said.filter(m => m.startsWith('WebUI 已启动')).length };
  }

  it('别的插件还在初始化时不监听，没有正在初始化的插件之后才监听，之后再有插件起来也不再开一遍', async () => {
    const w = await round();
    await sleep(50);
    expect(w.listened()).toBe(0);
    expect(await answers(w.port)).toBe(false);

    w.release();
    await w.loaded;
    await waitListening(w.port);
    await w.app.plugin(definePlugin({ name: 'later', apply() {} }));
    await sleep(50);
    expect(w.listened()).toBe(1);
    expect(w.said.filter(m => m.includes('watch 回调抛错'))).toEqual([]);
  });

  it('还有插件在初始化时登记了一个禁用的插件（管理面会为它通知一次）：不监听，没有正在初始化的插件之后才监听', async () => {
    const w = await round();
    await w.app.plugin(definePlugin({ name: 'off', apply() {} }), {}, undefined, { disabled: true });
    await sleep(50);
    expect(w.listened()).toBe(0);

    w.release();
    await w.loaded;
    await waitListening(w.port);
    expect(w.listened()).toBe(1);
  });

  it('有插件停用之后清理不返回、一直显示正在关：照常监听，不被它挡住', async () => {
    const port = await freePort();
    const said: string[] = [];
    const logHub = new LogHub();
    logHub.onEntry(e => said.push(e.message));
    const app = new App({ logLevel: 'info', logHub });
    provideEvents(app);
    cleanups.push(() => app.stop());
    const closing = deferred();
    cleanups.push(() => closing.resolve());
    const stuck = definePlugin({
      name: 'stuck',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closing.promise);
      },
    });
    await app.plugin(stuck);
    void app.plugins.disable(stuck.name);
    await app.plugin(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await waitListening(port);
    expect(app.plugins.getPlugin(stuck.name)?.state).toBe('deactivating');
    expect(said.filter(m => m.startsWith('WebUI 已启动'))).toHaveLength(1);
  });

  it('还有插件在初始化时就停机：不监听', async () => {
    const w = await round();
    const stopping = w.app.stop();
    // 还在激活的那个插件晚一点才落定：停机等它的这段时间里不得开门
    await sleep(20);
    w.release();
    await Promise.all([w.loaded, stopping]);
    expect(w.listened()).toBe(0);
  });

  it('等 token 读回期间 disable：醒来不登记前端、不监听', async () => {
    const port = await freePort();
    const logs: string[] = [];
    const logHub = new LogHub();
    logHub.onEntry(e => {
      if (e.level === 'warn' || e.level === 'error') logs.push(e.message);
    });
    const app = new App({ logLevel: 'warn', logHub });
    cleanups.push(() => app.stop());
    provideHostPaths(app, homeWithClient());
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    let readStarted!: () => void;
    const reading = new Promise<void>(r => {
      readStarted = r;
    });
    const lateStorage = {
      async readFile() {
        readStarted();
        await gate;
        return 'persisted-token-0123456789abcdef';
      },
      async writeFile() {},
    } as unknown as StorageService;
    // 本插件那次登记返回之后，另一个插件才在自己的 apply 里提供 storage：本插件的 apply 已过；提供方这时还在初始化、门还没开，
    // 读回在开门之前发起
    const serving = app.plugin(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
    await Promise.all([
      serving,
      app.plugin(
        definePlugin({
          name: 'late-storage',
          uses: { provide },
          async apply({ provide }) {
            await serving;
            provide.use(storage, lateStorage);
          },
        }),
      ),
    ]);
    await reading;
    // 让开门那一段走到等读回上
    await sleep(20);
    // 停用在调用的同步段里就触发取消信号，之后才等在途的读回
    const disabling = app.plugins.disable(id);
    release();
    await disabling;
    expect(await answers(port)).toBe(false);
    expect(logs.filter(m => m.includes('正在关，不再收新的登记'))).toEqual([]);
  });
});
