import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 页面自己开出的窗口（window.open、target=_blank）随即关掉：不进页面表、不占页数，记一条 debug 写明是哪个页面开的；
// 开它的页面照常可用。puppeteer 换成替身（按 util-chromium 的依赖路径 mock），不启动真浏览器：替身页面记下 popup 的监听，
// 用例照 puppeteer 的做法把新窗口交给开它的页面；网络服务默认直连，只用来给启动参数里的本机代理。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

const fake = vi.hoisted(() => {
  /** 替身页面登记的 popup 监听，按开页先后 */
  const popupListeners: Array<(popup: { close(): Promise<void> } | null) => void> = [];
  const pageClose = vi.fn(async () => {});
  const launch = vi.fn(async () => {
    const newPage = async () => ({
      setDefaultTimeout: () => {},
      on: (event: string, listener: (popup: { close(): Promise<void> } | null) => void) => {
        if (event === 'popup') popupListeners.push(listener);
      },
      goto: async () => {},
      url: () => 'http://example.zz-test/',
      title: async () => 'zz',
      evaluate: async () => 'zz-body',
      close: pageClose,
    });
    return {
      connected: true,
      on: () => {},
      off: () => {},
      // 第一个页面随即开出
      waitForTarget: async () => ({}),
      // 替身没有浏览器进程：启动器随即删掉它建的用户数据目录
      process: () => null,
      close: async () => {},
      createBrowserContext: async () => ({ newPage }),
    };
  });
  return { launch, popupListeners, pageClose };
});
vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => ({
  default: { launch: fake.launch, defaultBrowser: 'chrome', configuration: {} },
  launch: fake.launch,
}));

const URL = 'http://example.zz-test/';

const apps: App[] = [];
const hosts: PageHost[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  fake.popupListeners.length = 0;
  fake.launch.mockClear();
  fake.pageClose.mockClear();
});

/** 启动浏览器工具（页数上限 2），浏览器页接在页面插件的测试台上；debugs 收调试日志 */
async function start() {
  const hub = new LogHub();
  const debugs: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'debug') debugs.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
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
  const pages = pageHost();
  hosts.push(pages);
  host.provide.use(webuiServer, pages.service);
  await registerNetwork(app);
  // executablePath 给了在的文件：跳过「Chrome 未安装就自动下载」那一步，启动由替身接走
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, maxPages: 2 });
  await pluginsSettled(app);
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await handlers[name](args, toolContext({ sessionId: 's' }))) as string) as Record<string, unknown>;
  return { call, pages, debugs };
}

describe('页面开出的新窗口', () => {
  it('页面开出的新窗口被关掉、页面表与页数不变；记一条 debug 写明是哪个页面开的，开它的页面照常可用', async () => {
    const { call, pages, debugs } = await start();
    const opener = (await call('browser_navigate', { url: URL })).pageId as string;

    const popup = { close: vi.fn(async () => {}) };
    for (const listener of fake.popupListeners) listener(popup);
    await vi.waitFor(() => expect(popup.close).toHaveBeenCalledTimes(1));
    expect(debugs).toContainEqual(expect.stringContaining(opener));

    expect((await pages.data<Array<{ id: string }>>('browser', 'pages')).map(row => row.id)).toEqual([opener]);
    expect(await call('browser_get_text', { pageId: opener })).toEqual({ text: expect.stringContaining('zz-body') });
    expect(fake.pageClose).not.toHaveBeenCalled();
    // 新窗口不占页数：上限是 2，再开一页不关掉最早的那一页
    expect((await call('browser_navigate', { url: URL })).closedPageId).toBeUndefined();
  });
});
