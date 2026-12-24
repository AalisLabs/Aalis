import { afterEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 浏览器的启动：
// - 浏览器本身启动失败时报它的原话，不附安装 Chrome 的命令：失败的原因不止没装，自带的没装时启动器自己写明安装命令
//   （见 tool-browser-chrome-download 与 util-chromium-launch）。每次启动带上本机代理、取不到本机代理时不启动，由
//   browser-egress 守着。
// - 并发的首次调用共用同一次启动；启动途中插件被停用时调用报错：还没交给 puppeteer 的不再启动浏览器，启动完成（第一个页面
//   开出来）、还没交出的由启动方自己关掉（还在启动的由启动器强杀，见 tool-browser-abort）。停用信号断开之后、清理还没轮到时
//   开新页面同样报错，手上的浏览器不再交出。
// - 经管道连浏览器：这里只断言启动参数带 pipe: true；宿主不经停机退出时浏览器随之退出，
//   由 test/utils/util-chromium-launch.test.ts 守。
// - SIGINT、SIGTERM、SIGHUP 不交给 puppeteer 处理：它默认在 SIGINT 时先杀浏览器、再 process.exit(130)，宿主的停机无法执行完毕；
//   信号归宿主，浏览器在插件停用时关。
// - browser_navigate 的导航错误原样返回，不附说明。
// puppeteer 换成替身（按 util-chromium 的依赖路径 mock），不启动真浏览器；网络服务换成替身，本机代理的地址按 proxyDelayMs
// 推迟交回，替身浏览器不经它连网。工具服务换成替身，撤回登记时调 onWithdraw（给了的话），停用的清理等它交回的落定。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

const fake = vi.hoisted(() => {
  const instances: { closed: boolean }[] = [];
  const goto = vi.fn(async () => {});
  /** 替身浏览器 close() 的结果：默认立即落定，用例可换成失败 */
  const closeResult = vi.fn(async () => {});
  /** 替身页面的 close()：默认立即落定，用例可换成一直阻塞 */
  const pageClose = vi.fn(async () => {});
  const launch = vi.fn(async () => {
    const state = { closed: false };
    instances.push(state);
    const page = {
      setDefaultTimeout: () => {},
      target: () => ({}),
      on: () => {},
      goto,
      url: () => 'http://example.zz-test/',
      // 标题与正文在隔离环境里取：取正文的带上限
      mainFrame: () => ({
        isolatedRealm: () => ({ evaluate: async (_fn: unknown, max?: number) => (max ? 'zz-body' : 'zz') }),
      }),
      close: pageClose,
    };
    return {
      get connected() {
        return !state.closed;
      },
      on: () => {},
      off: () => {},
      // 第一个页面 200 毫秒后开出，其间不听取消：停用落在这段里的，第一个页面与停用同时到
      waitForTarget: () => new Promise(r => setTimeout(r, 200)),
      // 替身没有浏览器进程：启动器随即删掉它建的用户数据目录
      process: () => null,
      close: () => {
        state.closed = true;
        return closeResult();
      },
      createBrowserContext: async () => ({ newPage: async () => page }),
    };
  });
  return { launch, goto, closeResult, pageClose, instances };
});
vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => ({
  default: { launch: fake.launch, defaultBrowser: 'chrome', configuration: {} },
  launch: fake.launch,
}));

/** 网络服务替身交回本机代理地址之前推迟的毫秒数 */
let proxyDelayMs = 0;
/** 工具撤回登记时调：停用信号已断开，清理（onDispose）等它交回的落定 */
let onWithdraw: (() => Promise<void>) | null = null;

afterEach(() => {
  fake.launch.mockClear();
  fake.pageClose.mockClear();
  fake.instances.length = 0;
  proxyDelayMs = 0;
  onWithdraw = null;
});

async function startBrowserTools(
  logger: Logger = silentLogger(),
  config: Record<string, unknown> = {},
): Promise<{ app: App; handlers: Record<string, Handler> }> {
  const app = new App({ logger });
  provideEvents(app);
  const host = app.bind({ provide });
  const handlers: Record<string, Handler> = {};
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: Handler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => onWithdraw?.();
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(network, {
    publicProxy: () => new Promise(resolve => setTimeout(resolve, proxyDelayMs, 'http://127.0.0.1:1')),
  } as never);
  // executablePath 给了在的文件：跳过「Chrome 未安装就自动下载」那一步，启动由替身接走
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, ...config });
  await pluginsSettled(app);
  return { app, handlers };
}

async function navigate(handlers: Record<string, Handler>): Promise<{ error?: string; pageId?: string }> {
  return JSON.parse(
    (await handlers.browser_navigate({ url: 'http://example.zz-test/' }, toolContext({ sessionId: 's' }))) as string,
  );
}

describe('浏览器进程', () => {
  it('经管道连接浏览器', async () => {
    const { app, handlers } = await startBrowserTools();
    try {
      expect((await navigate(handlers)).error).toBeUndefined();
      expect(fake.launch).toHaveBeenCalledWith(expect.objectContaining({ pipe: true }));
    } finally {
      await app.stop();
    }
  });

  it('SIGINT、SIGTERM、SIGHUP 不交给 puppeteer 处理', async () => {
    const { app, handlers } = await startBrowserTools();
    try {
      expect((await navigate(handlers)).error).toBeUndefined();
      expect(fake.launch).toHaveBeenCalledWith(
        expect.objectContaining({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }),
      );
    } finally {
      await app.stop();
    }
  });
});

describe('浏览器本身启动失败', () => {
  it('报启动失败的原话，不附安装 Chrome 的命令', async () => {
    // 带沙箱时另提怎么关沙箱（见 tool-browser-sandbox）
    const { app, handlers } = await startBrowserTools(silentLogger(), { sandbox: false });
    try {
      fake.launch.mockRejectedValueOnce(new Error('zz-launch 失败'));
      const out = await navigate(handlers);
      expect(out.error).toBe('浏览器启动失败：zz-launch 失败');
    } finally {
      await app.stop();
    }
  });
});

describe('启动单飞与停用', () => {
  it('并发的首次调用只启动一个浏览器；停用后浏览器已关闭', async () => {
    const { app, handlers } = await startBrowserTools();
    const [a, b] = await Promise.all([navigate(handlers), navigate(handlers)]);
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    expect(fake.launch).toHaveBeenCalledTimes(1);
    await app.stop();
    expect(fake.instances).toEqual([{ closed: true }]);
  });

  it('启动途中停用：调用报错，浏览器不再启动；停用后到达的调用不再启动浏览器', async () => {
    const { app, handlers } = await startBrowserTools();
    // 停用落在还在取本机代理的时候：收尾要等这次启动落定
    proxyDelayMs = 100;
    const pending = navigate(handlers);
    await new Promise(r => setTimeout(r, 20));
    await app.stop();
    expect((await pending).error).toContain('浏览器工具已停用');

    const late = await navigate(handlers);
    expect(late.error).toContain('浏览器工具已停用');
    expect(fake.launch).not.toHaveBeenCalled();
  });

  it('停用信号断开之后、清理还没轮到时开新页面：手上的浏览器不再交出，调用报已停用', async () => {
    const { app, handlers } = await startBrowserTools(undefined, { maxPages: 1 });
    expect((await navigate(handlers)).error).toBeUndefined();
    // 第二次开新页面先关掉第一页：关页面等用例放行，放行落在停用信号断开之后、清理之前
    const pageClosing = deferred();
    fake.pageClose.mockReturnValueOnce(pageClosing.promise);
    const pending = navigate(handlers);
    const withdrawn = deferred();
    const cleanup = deferred();
    onWithdraw = () => {
      withdrawn.resolve();
      return cleanup.promise;
    };
    const stopping = app.stop();
    await withdrawn.promise;
    pageClosing.resolve();

    expect((await pending).error).toBe('浏览器工具已停用');
    cleanup.resolve();
    await stopping;
  });
});

describe('停用时浏览器关闭一直阻塞或失败', () => {
  it('页面关闭一直阻塞：清理不逐页关页面，直接关浏览器（页面随之关闭）', async () => {
    const { app, handlers } = await startBrowserTools();
    expect((await navigate(handlers)).error).toBeUndefined();
    fake.pageClose.mockReturnValueOnce(new Promise<void>(() => {}));
    await app.plugins.disable(browserPlugin.name);
    expect(fake.instances).toEqual([{ closed: true }]);
    expect(fake.pageClose).not.toHaveBeenCalled();
    await app.stop();
  });

  it('第一个页面与停用同时到、关闭这一代浏览器失败：调用仍报「浏览器工具已停用」，关闭失败记 warn', async () => {
    const hub = new LogHub();
    const warns: string[] = [];
    hub.onEntry(entry => {
      if (entry.level === 'warn') warns.push(entry.message);
    });
    const { app, handlers } = await startBrowserTools(new DefaultLogger('app', 'warn', hub));
    fake.closeResult.mockRejectedValueOnce(new Error('zz-close 失败'));
    const pending = navigate(handlers);
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled(), 5000);
    await app.stop();
    expect((await pending).error).toBe('浏览器工具已停用');
    expect(warns).toContainEqual(expect.stringContaining('关闭浏览器失败: zz-close 失败'));
  });
});

describe('browser_navigate 的导航错误', () => {
  it('原样返回，不附说明', async () => {
    const { app, handlers } = await startBrowserTools();
    try {
      const msg = 'net::ERR_TUNNEL_CONNECTION_FAILED at http://example.zz-test/';
      for (const reason of [new Error(msg), msg]) {
        fake.goto.mockRejectedValueOnce(reason);
        expect((await navigate(handlers)).error).toBe(msg);
      }
    } finally {
      await app.stop();
    }
  });
});
