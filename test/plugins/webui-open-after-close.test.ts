import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, LogHub, provide } from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { freePort, waitListening } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 开门（登记前端、listen）排在这一轮激活收敛之后，再等 token 读回。实例在等这一轮收敛期间被关掉（bounce、disable），
// 这一轮没收敛应用就停机，或在等读回期间被停用，都不能再登记与监听：否则它成了占着端口的旧实例，接手的新实例 listen 报
// EADDRINUSE，禁用之后端口照样应答。
// 用一个 apply 睡一会儿的插件把 bounce 之后的重算拉长，在新实例等这一轮收敛期间再关掉它；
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

  /** 放了一份扫得到的前端的数据目录：已关闭的实例若照常登记，会撞上「已关闭，忽略 provide」 */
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
    await app.pluginAll([{ definition: webuiServerPlugin, config: { port, host: '127.0.0.1', autoOpen: false } }]);
    await app.plugins.idle();
    await waitListening(port);

    // bounce 之后的重算里，新实例在等这一轮收敛；慢插件 apply 期间这一轮一直不收敛
    let slowStarted!: () => void;
    const started = new Promise<void>(r => {
      slowStarted = r;
    });
    const bounced = app.plugins.bounce(id);
    void app.plugin(
      definePlugin({
        name: 'slow',
        async apply() {
          slowStarted();
          await sleep(300);
        },
      }),
    );
    await started;
    return { app, port, logs, bounced };
  }

  it('再 bounce：只有接手的实例在监听，没有 EADDRINUSE，禁用后端口不再应答', async () => {
    const { app, port, logs, bounced } = await start();
    await app.plugins.bounce(id);
    await bounced;
    await app.plugins.idle();
    await waitListening(port);
    await sleep(50);
    expect(logs.filter(m => m.includes('EADDRINUSE') || m.includes('已关闭，忽略') || m.includes('放弃等待'))).toEqual(
      [],
    );

    await app.plugins.disable(id);
    await app.plugins.idle();
    expect(await answers(port)).toBe(false);
  });

  it('disable：还在等这一轮收敛的实例不登记前端、不监听', async () => {
    const { app, port, logs, bounced } = await start();
    await app.plugins.disable(id);
    await bounced;
    await app.plugins.idle();
    await sleep(50);
    expect(await answers(port)).toBe(false);
    expect(logs.filter(m => m.includes('已关闭，忽略') || m.includes('放弃等待'))).toEqual([]);
  });

  /** webui-server 与一个 apply 卡在 release 之前的插件放在同一轮里激活；listened() 是记了几次「WebUI 已启动」 */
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
    const slow = definePlugin({
      name: 'slow',
      async apply() {
        await gate;
      },
    });
    const loaded = app.pluginAll([
      { definition: webuiServerPlugin, config: { port, host: '127.0.0.1', autoOpen: false } },
      { definition: slow },
    ]);
    await sleep(20);
    expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating');
    expect(app.plugins.getPlugin(id)?.state).toBe('active');
    return { app, port, loaded, release, said, listened: () => said.filter(m => m.startsWith('WebUI 已启动')).length };
  }

  it('同一轮里排在后面的插件还在激活时不监听，这一轮收敛之后才监听，之后的轮次不再开一遍', async () => {
    const w = await round();
    await sleep(50);
    expect(w.listened()).toBe(0);
    expect(await answers(w.port)).toBe(false);

    w.release();
    await w.loaded;
    await waitListening(w.port);
    await w.app.plugin(definePlugin({ name: 'later', apply() {} }));
    await w.app.plugins.idle();
    await sleep(50);
    expect(w.listened()).toBe(1);
    expect(w.said.filter(m => m.includes('watch 回调抛错'))).toEqual([]);
  });

  it('这一轮还没收敛时登记了一个禁用的插件（管理面会为它通知一次）：不监听，收敛之后才监听', async () => {
    const w = await round();
    await w.app.plugin(definePlugin({ name: 'off', apply() {} }), {}, undefined, { disabled: true });
    await sleep(50);
    expect(w.listened()).toBe(0);

    w.release();
    await w.loaded;
    await waitListening(w.port);
    expect(w.listened()).toBe(1);
  });

  it('这一轮还没收敛就停机：不监听', async () => {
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
    // 排在本插件之后才提供 storage：本插件的 apply 已过，读回在这一轮收敛之前发起
    await app.pluginAll([
      { definition: webuiServerPlugin, config: { port, host: '127.0.0.1', autoOpen: false } },
      {
        definition: definePlugin({
          name: 'late-storage',
          uses: { provide },
          provides: [storage],
          apply: ({ provide }) => void provide.use(storage, lateStorage),
        }),
      },
    ]);
    await reading;
    // 让开门那一段走到等读回上
    await sleep(20);
    // 停用在调用的同步段里就触发取消信号，之后才等在途的读回
    const disabling = app.plugins.disable(id);
    release();
    await disabling;
    expect(await answers(port)).toBe(false);
    expect(logs.filter(m => m.includes('已关闭，忽略'))).toEqual([]);
  });
});
