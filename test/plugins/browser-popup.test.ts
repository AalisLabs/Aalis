import { afterEach, describe, expect, it, vi } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 页面自己弹出的东西：自己开出的窗口（window.open、target=_blank）随即关掉，不进页面表、不占页数，记一条 debug 写明开它的
// 窗口的地址，开它的页面照常可用；弹出的 JS 对话框 alert、confirm、prompt 关掉，beforeunload 放行，开着时载入等不到完成；
// 页面触发的下载一律不许，建上下文时就禁掉。puppeteer 换成替身（按 util-node-chromium 的依赖路径 mock），不启动真浏览器：替身页面
// 记下 dialog 的监听，用例照 puppeteer 的做法把对话框交给弹它的页面、把新窗口的目标交给启动时给的 targetFilter；网络服务默认直连，
// 只用来给启动参数里的本机代理。哪些窗口关、宿主自己开的不误关，由 tool-browser-cdp.test.ts 用真的 puppeteer 守。
// ════════════════════════════════════════════════════════════

type LaunchOptions = { targetFilter(target: object): boolean };
type FakeDialog = { type(): string; message(): string; accept(): Promise<void>; dismiss(): Promise<void> };

const fake = vi.hoisted(() => {
  /** 替身页面登记的 dialog 监听，按开页先后 */
  const dialogListeners: Array<(dialog: FakeDialog) => void> = [];
  /** 给了时载入期间弹出这种对话框：对话框关掉之前载入不完成，300ms 后报超时（同真浏览器停在对话框上） */
  const onGoto: { dialog?: string } = {};
  /** 各次建浏览器上下文给的选项 */
  const contextOptions: unknown[] = [];
  const pageClose = vi.fn(async () => {});
  const launch = vi.fn(async (_options: LaunchOptions) => {
    const newPage = async () => ({
      setDefaultTimeout: () => {},
      on: (event: string, listener: never) => {
        if (event === 'dialog') dialogListeners.push(listener);
      },
      goto: () =>
        new Promise<void>((resolve, reject) => {
          if (!onGoto.dialog) return resolve();
          const timer = setTimeout(() => reject(new Error('Navigation timeout of 300 ms exceeded')), 300);
          const close = async () => {
            clearTimeout(timer);
            resolve();
          };
          const type = onGoto.dialog;
          for (const listener of dialogListeners)
            listener({ type: () => type, message: () => `zz-${type}`, accept: close, dismiss: close });
        }),
      url: () => 'http://example.zz-test/',
      close: pageClose,
      // 标题与正文在隔离环境里取：取正文的带上限
      mainFrame: () => ({
        isolatedRealm: () => ({ evaluate: async (_fn: unknown, max?: number) => (max ? 'zz-body' : 'zz') }),
      }),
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
      createBrowserContext: async (options?: unknown) => {
        contextOptions.push(options);
        return { newPage };
      },
    };
  });
  return { launch, dialogListeners, onGoto, contextOptions, pageClose };
});
vi.mock('../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => ({
  default: { launch: fake.launch, defaultBrowser: 'chrome', configuration: {} },
  launch: fake.launch,
}));

const URL = 'http://example.zz-test/';

const apps: App[] = [];
const hosts: PageHost[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  fake.dialogListeners.length = 0;
  fake.contextOptions.length = 0;
  delete fake.onGoto.dialog;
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
  const { handlers, service } = recordToolCalls();
  host.provide.use(tools, service);
  const pages = pageHost();
  hosts.push(pages);
  host.provide.use(webuiServer, pages.service);
  await registerNetwork(app);
  // executablePath 给了在的文件：跳过「Chrome 未安装就自动下载」那一步，启动由替身接走
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, maxPages: 2 });
  await pluginsSettled(app);
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(await handlers.get(name)!(args, { sessionId: 's' })) as Record<string, unknown>;
  return { call, pages, debugs };
}

describe('页面开出的新窗口', () => {
  it('页面开出的新窗口被关掉、页面表与页数不变；记一条 debug 写明开它的窗口的地址（已关掉的不写），开它的页面照常可用；没有开启者的是宿主自己开的，不关，问完就断开这条会话', async () => {
    const { call, pages, debugs } = await start();
    const opener = (await call('browser_navigate', { url: URL })).pageId as string;

    const { targetFilter } = fake.launch.mock.calls[0][0];
    const closeTarget = vi.fn(async (_method: string, _params: object) => {});
    const detached: unknown[] = [];
    const report = (openerId?: string, openerUrl?: string) =>
      targetFilter({
        type: () => 'page',
        opener: () => openerUrl && { url: () => openerUrl },
        createCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: `zz-${openerId}-popup`, openerId } }),
          connection: () => ({ send: closeTarget }),
          detach: async () => void detached.push(openerId),
        }),
      });
    // 一律接上：不接上的 puppeteer 不再管，关不掉
    expect(report('a', `${URL}opener?${'x'.repeat(300)}`)).toBe(true);
    expect(report('b')).toBe(true);
    expect(report()).toBe(true);
    await vi.waitFor(() => expect(closeTarget).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(detached).toEqual([undefined]));
    expect(closeTarget.mock.calls).toEqual([
      ['Target.closeTarget', { targetId: 'zz-a-popup' }],
      ['Target.closeTarget', { targetId: 'zz-b-popup' }],
    ]);
    const logged = debugs.filter(message => message.includes('开出的新窗口'));
    expect(logged).toEqual([
      expect.stringContaining(`${URL}opener?`),
      expect.stringContaining('关掉 网页 开出的新窗口'),
    ]);
    expect(logged[0].length).toBeLessThan(250);

    expect((await pages.data<Array<{ id: string }>>('browser', 'pages')).map(row => row.id)).toEqual([opener]);
    expect(await call('browser_get_text', { pageId: opener })).toEqual({ text: expect.stringContaining('zz-body') });
    expect(fake.pageClose).not.toHaveBeenCalled();
    // 新窗口不占页数：上限是 2，再开一页不关掉最早的那一页
    expect((await call('browser_navigate', { url: URL })).closedPageId).toBeUndefined();
  });
});

describe('页面弹出的 JS 对话框', () => {
  it('载入时弹出 alert 的页面照常载入、交回正文；对话框的文字只记进 debug，不进工具结果', async () => {
    const { call, debugs } = await start();
    fake.onGoto.dialog = 'alert';
    const out = await call('browser_navigate', { url: URL });
    expect(out.error).toBeUndefined();
    expect(out.text).toEqual(expect.stringContaining('zz-body'));
    expect(JSON.stringify(out)).not.toContain('zz-alert');
    expect(debugs).toContainEqual(expect.stringContaining('zz-alert'));
  });

  it('alert、confirm、prompt 一律关掉（dismiss），beforeunload 放行（accept）', async () => {
    const { call } = await start();
    await call('browser_navigate', { url: URL });
    const handled: string[] = [];
    for (const type of ['alert', 'confirm', 'prompt', 'beforeunload']) {
      const dialog: FakeDialog = {
        type: () => type,
        message: () => '',
        accept: async () => void handled.push(`${type}:accept`),
        dismiss: async () => void handled.push(`${type}:dismiss`),
      };
      for (const listener of fake.dialogListeners) listener(dialog);
    }
    await vi.waitFor(() => expect(handled).toHaveLength(4));
    expect(handled).toEqual(['alert:dismiss', 'confirm:dismiss', 'prompt:dismiss', 'beforeunload:accept']);
  });
});

describe('页面触发的下载', () => {
  it('建浏览器上下文时禁止下载', async () => {
    const { call } = await start();
    await call('browser_navigate', { url: URL });
    expect(fake.contextOptions).toEqual([{ downloadBehavior: { policy: 'deny' } }]);
  });
});
