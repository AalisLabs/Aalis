import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult, SpawnOptions } from '../../packages/api-process/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// tool-browser 的连接经它的出口：浏览器每次启动都显式带上网络服务给本实例的本机代理（--proxy-server）、撤掉回环绕过代理的
// 默认（--proxy-bypass-list=<-loopback>）、不发不经代理的 UDP，取不到本机代理时不启动；下载自带 Chrome 的子进程拿到的
// 代理变量按本实例的出口。
// puppeteer 换成替身（按 util-chromium 的依赖路径 mock），不启动真浏览器；下载 Chrome 的命令行由 process 服务的替身接走，
// 不真下载，puppeteer 的缓存根是每条用例自己的临时目录。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

const fake = vi.hoisted(() => {
  const browsers: Array<{ connected: boolean }> = [];
  const launch = vi.fn(async (_options: { args?: string[] }) => {
    const page = {
      setDefaultTimeout: () => {},
      target: () => ({}),
      on: () => {},
      goto: async () => {},
      url: () => 'http://example.zz-test/',
      // 标题与正文在隔离环境里取：取正文的带上限
      mainFrame: () => ({
        isolatedRealm: () => ({ evaluate: async (_fn: unknown, max?: number) => (max ? 'zz-body' : 'zz') }),
      }),
      close: async () => {},
    };
    const browser = {
      connected: true,
      on: () => {},
      off: () => {},
      // 第一个页面随即开出
      waitForTarget: async () => ({}),
      // 替身没有浏览器进程：启动器随即删掉它建的用户数据目录
      process: () => null,
      close: async () => {},
      createBrowserContext: async () => ({ newPage: async () => page }),
    };
    browsers.push(browser);
    return browser;
  });
  /** puppeteer 的缓存根：自带的 Chrome 按它求路径，那里没有，启动前要下载 */
  const cache = { dir: '' };
  return { launch, browsers, cache };
});
vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => ({
  default: {
    launch: fake.launch,
    executablePath: () => `${fake.cache.dir}/chrome/zz-chrome`,
    defaultBrowser: 'chrome',
    lastLaunchedBrowser: 'chrome',
    get configuration() {
      return { cacheDirectory: fake.cache.dir };
    },
  },
  launch: fake.launch,
}));

const apps: App[] = [];
const egresses: FakeEgress[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.stop();
  for (const egress of egresses.splice(0)) await egress.close();
  fake.browsers.length = 0;
  fake.launch.mockClear();
  if (fake.cache.dir) await rm(fake.cache.dir, { recursive: true, force: true });
  fake.cache.dir = '';
});

/**
 * 网络服务配一个假出口 metered，probe 实例指到它，浏览器工具指到 browserEgress（默认也是它）；交回 App、假出口与
 * browser_navigate
 */
async function start(browserConfig: Record<string, unknown>, proc?: object, browserEgress = 'metered') {
  const egress = await fakeEgress();
  egresses.push(egress);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  provideEvents(app);
  const host = app.bind({ provide });
  const handlers: Record<string, Handler> = {};
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: Handler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  if (proc) host.provide.use(processService, proc as never);
  await registerNetwork(app, {
    egresses: [{ name: 'metered', url: egress.url }],
    instanceEgress: [
      { instance: browserPlugin.name, egress: browserEgress },
      { instance: 'zz-probe', egress: 'metered' },
    ],
  });
  await app.plugins.register(browserPlugin, browserConfig);
  await pluginsSettled(app);
  const navigate = async () =>
    JSON.parse(
      (await handlers.browser_navigate({ url: 'http://example.zz-test/' }, toolContext({ sessionId: 's' }))) as string,
    ) as { error?: string };
  return { app, egress, navigate };
}

describe('tool-browser 的连接经它的出口', () => {
  it('浏览器每次启动都显式传代理参数：本实例出口的本机代理，回环也经它，不发不经代理的 UDP', async () => {
    // executablePath 给了在的文件：跳过「Chrome 未安装就自动下载」那一步，启动由替身接走
    const { app, navigate } = await start({ executablePath: process.execPath });
    // 本机代理按出口各一个：同一出口的实例拿到同一个地址，直连的实例拿到另一个
    const proxy = await (await networkFor(app, 'zz-probe')).publicProxy();
    expect(await (await networkFor(app, 'zz-direct')).publicProxy()).not.toBe(proxy);

    expect((await navigate()).error).toBeUndefined();
    // 浏览器断开（崩溃、被杀）之后下次调用重新启动
    fake.browsers[0].connected = false;
    expect((await navigate()).error).toBeUndefined();

    expect(fake.launch).toHaveBeenCalledTimes(2);
    for (const [options] of fake.launch.mock.calls) {
      expect(options.args).toEqual(
        expect.arrayContaining([
          `--proxy-server=${proxy}`,
          '--proxy-bypass-list=<-loopback>',
          '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        ]),
      );
    }
  });

  it('取不到本机代理（本实例的出口没有定义）时不启动浏览器，报网络服务的原话', async () => {
    const { navigate } = await start({ executablePath: process.execPath }, undefined, 'zz-missing');
    expect((await navigate()).error).toBe(
      `浏览器启动失败：插件实例 ${browserPlugin.name} 的出口 zz-missing 没有定义，它的出站连接一律拒绝。`,
    );
    expect(fake.launch).not.toHaveBeenCalled();
  });

  it('下载 Chrome 的子进程拿到的代理变量按本实例的出口', async () => {
    fake.cache.dir = await mkdtemp(join(tmpdir(), 'zz-browser-egress-'));
    vi.stubEnv('ALL_PROXY', 'http://inherited.invalid:1');
    const spawned: Array<SpawnOptions | undefined> = [];
    const failed: ExecResult = { stdout: '', stderr: 'zz-下载失败', code: 1, signal: null };
    const proc = {
      spawn: (_cmd: string, _args: readonly string[], opts?: SpawnOptions) => {
        spawned.push(opts);
        return { wait: async () => failed };
      },
    };
    const { egress, navigate } = await start({}, proc);

    expect((await navigate()).error).toContain('zz-下载失败');
    expect(spawned).toHaveLength(1);
    const env = spawned[0]?.env ?? {};
    expect(env).toMatchObject({
      PATH: process.env.PATH,
      HTTP_PROXY: egress.url,
      HTTPS_PROXY: egress.url,
      NO_PROXY: 'localhost,127.0.0.1,::1',
    });
    // 安装器给的变量照留：命令行装进它指定的临时目录
    expect(env.PUPPETEER_CACHE_DIR?.startsWith(fake.cache.dir)).toBe(true);
    expect(env).not.toHaveProperty('ALL_PROXY');
    expect(fake.launch).not.toHaveBeenCalled();
  });
});
