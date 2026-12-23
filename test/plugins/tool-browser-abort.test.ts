import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { settledFlag, within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 浏览器工具理会调用的中止信号（这一轮被停下、工具撤回登记）：
// - 在页面上做事的工具停下即回；这一页没有别的调用在用就关掉、从页面表里摘掉，未返回的导航、取文本、点击、输入随之失败。
//   同一页上还有别的调用在用时不关页（页面按根会话共用），最后一个用它的调用停下时才关；
// - 已有步骤发给页面之后停下的，照实交回停下的原因、发出了哪几步、这一页关了没有（停下的一轮也把工具结果存进历史，报成失败时
//   模型以为没做，下一轮可能再做一遍）；一步都没发之前停下的，以停下的原因报错（browser_navigate 已关掉最早页面的除外，见最后一条）；
// - 停下之后，这次调用还没发给页面的步骤不再发出，已经发出的照旧：页面不马上关时（同一页上还有别的调用在用；同一上下文里
//   有截图在做，关页面要等它），在途的那一步返回之后，后面的步骤（输入、按回车、点击等）不再发给页面；输入逐字发，在途的那个
//   字返回之后余下的字不再敲；
// - 截图期间关页面要等截图做完：调用不等截图做完就回，页面先从表里摘掉，截图做完后关掉；
// - 关页面一直不返回时，browser_close_page 停下即回；
// - 开页的每一步（关掉超出页数的最早页面、等共用的启动与上下文、开页）停下即不再等；共用的启动照常做完、交给别的调用，
//   开页途中停下的页面开好就关掉；
// - browser_navigate 页数到上限、为开新页面关掉最早的页面时，成功、停下与出错的结果里都以 closedPageId 写明关掉的那一页；
//   关掉之后、还没有步骤发给新页面时停下的，也照停下的结果交回（steps 为空），不报成一件都没做。
// - 页数到上限时只关没有调用在用的页面（其中最久没访问的那个）；开着的页面都有调用在用时一页不关，这次开新页面报错。
//   browser_navigate 取到页面（复用的或新开登记的）与记上在用在同一拍里，同一拍里另一次导航要开新页面时不会把它当成没人在用。
//   正在开、还没登记进页面表的页面也算进页数（算在用），几次导航同时开新页面时开出来的页数不超过上限；发出开页请求后停下的，
//   迟到的页面关闭后才释放名额。
// - browser_navigate 开了新页面之后出错：pageId 没有交出，这一页没有别的调用在用就关掉、从页面表里摘掉，不占页数；
//   复用的页面出错时照旧开着。
// 插件停用时浏览器还在启动：插件把这次激活的信号交给启动器，启动器随之强杀正在启动的浏览器，发起启动的调用报已停用；启动完成
// （第一个页面开出来）、还没交出时停用的，这一代关掉，发起启动的调用同样报已停用。启动器强杀卡在握手或等第一个页面的浏览器、
// 以停下的原因失败，由 test/utils/util-chromium-stop.test.ts 用真的 puppeteer 与真进程守；下载途中停用、调用报已停用，由 tool-browser-chrome-download.test.ts 守。
// 关浏览器（插件停用、截图超时换代、启动完成还没交出时被停用、浏览器自己断开）：先体面关，宽限内没关完就强杀浏览器进程；defaultTimeout 为 0
// （不设时限）时也不一直等；停用等这一代发起的关闭都落定。手上的这一代已断开而断开事件没到的，重新启动之前同样照这样收掉。
// puppeteer 换成替身（按 util-chromium 的依赖路径 mock）：发给页面的每一步都记下来；一直不返回的步骤等用例放行，或在页面关掉
// 时失败（puppeteer 里页面的会话断开时未返回的命令随之失败），截图期间关页面要等同一上下文里的截图做完（同 puppeteer），关不掉
// 的浏览器在进程被杀之后关闭才落定。网络服务默认直连，只用来给启动参数里的本机代理；defaultTimeout 除截图超时换代那一条外一律为 0，卡住的操作没有别的时限。
// 浏览器页接在页面插件的测试台上，用例从它的页面表里读还没交给模型的 pageId。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

const fake = vi.hoisted(() => {
  /** 发给页面、还没返回的一步：用例放行（resolve），或页面关掉时随之失败（reject） */
  type Step = { name: string; resolve: () => void; reject: (err: Error) => void };
  type PageState = { closed: boolean; sent: string[]; hung: Step[]; shots: Array<() => void> };
  const pages: PageState[] = [];
  /**
   * hang：发给页面的每一步一直不返回，截图等用例放行（shots），其余等用例放行（hung）或页面关掉；launching、firstPage、opening：
   * 启动浏览器、开出第一个页面、开页面等它放行；contextHangs、pageCloseHangs、browserCloseHangs：建上下文、关页面、关浏览器
   * 一直不返回（关浏览器等到进程被杀）；browserClose：关浏览器等它放行；handedOver：页面开好、交给插件时调
   */
  const ctl = {
    hang: false,
    launching: null as Promise<void> | null,
    firstPage: null as Promise<void> | null,
    opening: null as Promise<void> | null,
    contextHangs: false,
    pageCloseHangs: false,
    browserCloseHangs: false,
    browserClose: null as Promise<void> | null,
    handedOver: null as (() => void) | null,
  };
  /** 浏览器的进程组收到的信号 */
  const kill = vi.fn();
  /** 浏览器的 close 被调 */
  const close = vi.fn();
  /** 最近启动的那个浏览器自己断开（进程崩溃、被杀）：连接标成已断开，通知听着的 */
  let disconnect = () => {};

  /** 在 context 这个上下文里开一页；context.shooting 是上下文里在做的截图，关页面先等它（同 puppeteer） */
  function openPage(browser: object, context: { shooting: Promise<void> }) {
    const state: PageState = { closed: false, sent: [], hung: [], shots: [] };
    pages.push(state);
    /** 发给页面的一步，记进 sent */
    const step =
      <T>(name: string, value: T) =>
      async (..._args: unknown[]): Promise<T> => {
        state.sent.push(name);
        if (ctl.hang) await new Promise<void>((resolve, reject) => state.hung.push({ name, resolve, reject }));
        return value;
      };
    const screenshot = async (..._args: unknown[]) => {
      state.sent.push('screenshot');
      if (ctl.hang) {
        context.shooting = new Promise<void>(resolve => state.shots.push(resolve));
        await context.shooting;
      }
      return Buffer.from('zz-png');
    };
    const keyboard = { press: step('press', undefined), type: step('type', undefined) };
    return {
      setDefaultTimeout: () => ctl.handedOver?.(),
      target: () => ({}),
      on: () => {},
      goto: step('goto', null),
      waitForSelector: step('waitForSelector', null),
      url: () => 'http://example.zz-test/',
      // 标题、正文、链接与要输入的元素在隔离环境里取：取正文与链接的带上限
      mainFrame: () => ({
        isolatedRealm: () => ({
          evaluate: (_fn: unknown, max?: number) => (max ? step('evaluate', 'zz-body') : step('title', 'zz'))(),
          evaluateHandle: async () => ({
            $: step('$', {
              evaluate: async (_fn: unknown, action: string) => {
                if (action === 'selectAll') await step('selectAll', undefined)();
              },
              dispose: async () => {},
            }),
            dispose: async () => {},
          }),
        }),
      }),
      bringToFront: step('bringToFront', undefined),
      click: step('click', undefined),
      // 输入逐字经键盘发，一个字一步
      keyboard,
      waitForNetworkIdle: step('waitForNetworkIdle', undefined),
      $: step('$', { boundingBox: async () => null, screenshot, dispose: async () => {} }),
      screenshot,
      browser: () => browser,
      close: async () => {
        await context.shooting;
        if (ctl.pageCloseHangs) await new Promise(() => {});
        state.closed = true;
        for (const { reject } of state.hung.splice(0)) reject(new Error('zz-页面已关闭'));
      },
    };
  }

  // signal 在 launching 放行之前断开的，照 puppeteer 杀进程，启动却照样返回：模拟断开落在 puppeteer 的握手刚完成、启动还没
  // 返回的时候。启动途中断开、启动随之失败的由 test/utils/util-chromium-stop.test.ts 守（真 puppeteer、真进程）
  const launch = vi.fn(async (options: { signal: AbortSignal }) => {
    let exit!: () => void;
    const exited = new Promise<void>(resolve => {
      exit = resolve;
    });
    // 同 puppeteer：起了进程就听着交进来的 signal，断开时对浏览器的进程组发 SIGKILL；同真进程，退出异步到达
    options.signal.addEventListener(
      'abort',
      () => {
        kill('SIGKILL');
        setImmediate(exit);
      },
      { once: true },
    );
    await ctl.launching;
    const listeners = new Set<() => void>();
    const browser = {
      connected: true,
      on: (event: string, listener: () => void) => {
        if (event === 'disconnected') listeners.add(listener);
      },
      off: (_event: string, listener: () => void) => {
        listeners.delete(listener);
      },
      // 等 firstPage 放行；不听取消：模拟第一个页面与停用同时到、页面先报出来
      waitForTarget: async () => {
        await ctl.firstPage;
        return {};
      },
      // 替身没有浏览器进程：启动器随即删掉它建的用户数据目录
      process: () => null,
      close: () => {
        close();
        return ctl.browserClose ?? (ctl.browserCloseHangs ? exited : Promise.resolve());
      },
      createBrowserContext: async () => {
        if (ctl.contextHangs) await new Promise(() => {});
        const context = { shooting: Promise.resolve() };
        return {
          newPage: async () => {
            await ctl.opening;
            return openPage(browser, context);
          },
        };
      },
    };
    disconnect = () => {
      browser.connected = false;
      for (const listener of [...listeners]) listener();
    };
    return browser;
  });
  return { launch, kill, close, pages, ctl, disconnect: () => disconnect() };
});
vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => ({
  default: { launch: fake.launch, defaultBrowser: 'chrome', configuration: {} },
  launch: fake.launch,
}));
// 点击与按回车之后等网络空闲算发给页面的一步，同别的步骤一样卡住、放行；它数哪些请求由 tool-browser-new-requests.test.ts 守
vi.mock('../../packages/plugin-tool-browser/src/new-requests.js', () => ({
  newRequests: (page: { waitForNetworkIdle(): Promise<void> }) => ({
    quiet: page.waitForNetworkIdle,
    [Symbol.dispose]() {},
  }),
}));

const URL = 'http://example.zz-test/';

const apps: App[] = [];
const hosts: PageHost[] = [];
afterEach(async () => {
  vi.useRealTimers();
  Object.assign(fake.ctl, {
    hang: false,
    launching: null,
    firstPage: null,
    opening: null,
    contextHangs: false,
    pageCloseHangs: false,
    browserCloseHangs: false,
    browserClose: null,
    handedOver: null,
  });
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  fake.pages.length = 0;
  fake.launch.mockClear();
  fake.kill.mockClear();
  fake.close.mockClear();
});

async function start(config: Record<string, unknown> = {}) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  apps.push(app);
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
  await app.plugins.register(browserPlugin, {
    executablePath: process.execPath,
    defaultTimeout: 0,
    ...config,
  });
  await pluginsSettled(app);
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const out = await handlers[name](args, toolContext({ sessionId: 'zz-session', acceptsImages: true, signal }));
    return JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;
  };
  const open = async () => (await call('browser_navigate', { url: URL })).pageId as string;
  /** 浏览器页的页面表里的 pageId */
  const listed = async () => (await pages.data<Array<{ id: string }>>('browser', 'pages')).map(row => row.id);
  return { app, call, open, listed };
}

/** 等第 index 个页面上在途的最新一步是 name */
const inFlight = (index: number, name: string) =>
  vi.waitFor(() => expect(fake.pages[index].hung.at(-1)?.name).toBe(name));

/** 等第 index 个页面上在途的 name 这一步，放行它 */
async function checkReading(reading: Promise<unknown>, sent: readonly string[]) {
  await release(0, 'evaluate');
  expect(await reading).toHaveProperty('text');
  expect(fake.pages[0].sent).toEqual([...sent, 'evaluate']);
  expect(fake.pages[0].closed).toBe(false);
}
async function release(index: number, name: string): Promise<void> {
  await inFlight(index, name);
  fake.pages[index].hung.pop()?.resolve();
}

/**
 * 只发一步（evaluate）的工具。多步的工具停在哪一步、没有别的调用在用时关不关页，由 STOP_POINTS 与最后一步停下的那组用例守：
 * 关不关页由 usePage 统一判，与停在第几步无关
 */
const PAGE_TOOLS = ['browser_get_text', 'browser_get_links'];

/** 已有步骤发给页面之后停下时交回的结果：停下的原因（不带原因的 abort()）、发出的步骤、这一页是否已关（pageId 失效） */
const stoppedAfter = (steps: readonly string[], pageClosed: boolean) => ({
  stopped: 'This operation was aborted',
  steps,
  pageClosed,
  note: expect.any(String),
});

/** 多步的工具、它的其余参数与依次发给页面的步骤 */
const MULTI_STEP_TOOLS: Array<[string, Record<string, unknown>, string[]]> = [
  ['browser_navigate', { url: URL, waitFor: '#q' }, ['goto', 'waitForSelector', 'title', 'evaluate']],
  ['browser_click', { selector: '#q' }, ['bringToFront', 'click', 'waitForNetworkIdle', 'title']],
  [
    'browser_type',
    // 一个字：逐字输入时一个字一步。多个字的输入途中停下由「余下的字不再敲」那条守
    { selector: '#q', text: 'z', submit: true },
    ['bringToFront', '$', 'selectAll', 'press', 'type', 'press', 'waitForNetworkIdle'],
  ],
  ['browser_screenshot', {}, ['bringToFront', 'screenshot']],
  ['browser_screenshot', { selector: '#q' }, ['bringToFront', '$', 'screenshot']],
];

/** 每个多步工具在最后一步之前的每一步在途时停下：工具、参数、停在哪一步、到那一步为止发给页面的步骤 */
const STOP_POINTS = MULTI_STEP_TOOLS.flatMap(([name, args, steps]) =>
  steps.slice(0, -1).map((step, i) => [name, args, step, steps.slice(0, i + 1)] as const),
);

describe('浏览器工具理会停下', () => {
  it.each(
    PAGE_TOOLS,
  )('%s：页面上的操作一直不返回时停下即回，交回发出的那一步；这一页关掉、从页面表里摘掉', async name => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const ac = new AbortController();
    const pending = call(name, { pageId }, ac.signal);
    await vi.waitFor(() => expect(fake.pages[0].hung).toHaveLength(1));
    ac.abort();

    expect(await within(pending, 500)).toEqual(stoppedAfter(['evaluate'], true));
    fake.ctl.hang = false;
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('同一页上另一次调用还在用时停下：这次调用即回，页面不关、留在页面表里；用它的最后一次调用停下时才关', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const acOther = new AbortController();
    const other = call('browser_navigate', { url: URL, pageId }, acOther.signal);
    const otherSettled = settledFlag(other);
    await vi.waitFor(() => expect(fake.pages[0].hung).toHaveLength(1));
    const ac = new AbortController();
    const stopped = call('browser_get_text', { pageId }, ac.signal);
    await macrotask();
    expect(fake.pages[0].hung).toHaveLength(1);
    ac.abort();

    expect(await within(stopped, 500)).toEqual({ error: 'This operation was aborted' });
    await macrotask();
    expect(otherSettled()).toBe(false);
    expect(fake.pages[0].closed).toBe(false);
    acOther.abort();
    expect(await within(other, 500)).toEqual(stoppedAfter(['goto'], true));
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
  });

  it.each(
    STOP_POINTS,
  )('%s %o：%s 在途时停下，同一页上还有别的调用在用（不关页）：交回发出的步骤；这一步返回之后，后面的步骤不再发给页面', async (name, args, stopAt, sent) => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    fake.pages[0].sent.length = 0;
    const ac = new AbortController();
    const pending = call(name, { ...args, pageId }, ac.signal);
    for (const step of sent.slice(0, -1)) await release(0, step);
    await inFlight(0, stopAt);
    const reading = call('browser_get_text', { pageId });
    ac.abort();

    expect(await within(pending, 500)).toEqual(stoppedAfter(sent, false));
    expect(fake.pages[0].sent).toEqual(sent);
    await release(0, stopAt);
    await checkReading(reading, sent);
  });

  it('browser_type 输入途中停下，同一页上还有别的调用在用（不关页）：在途的那个字返回之后，余下的字不再敲', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    fake.pages[0].sent.length = 0;
    const ac = new AbortController();
    const typing = call('browser_type', { pageId, selector: '#q', text: 'zzz', clear: false }, ac.signal);
    await release(0, 'bringToFront');
    await release(0, '$');
    await release(0, 'type');
    await inFlight(0, 'type');
    const reading = call('browser_get_text', { pageId });
    ac.abort();

    expect(await within(typing, 500)).toEqual(stoppedAfter(['bringToFront', '$', 'type'], false));
    await release(0, 'type');
    await checkReading(reading, ['bringToFront', '$', 'type', 'type']);
  });

  it.each(
    MULTI_STEP_TOOLS.filter(([name]) => name !== 'browser_screenshot'),
  )('%s %o：最后一步在途时停下，这一页没有别的调用在用：交回发出的每一步与页面已关，之后取不到这一页', async (name, args, sent) => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    fake.pages[0].sent.length = 0;
    const ac = new AbortController();
    const pending = call(name, { ...args, pageId }, ac.signal);
    for (const step of sent.slice(0, -1)) await release(0, step);
    await inFlight(0, sent.at(-1) as string);
    ac.abort();

    expect(await within(pending, 500)).toEqual(stoppedAfter(sent, true));
    fake.ctl.hang = false;
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('同一上下文里有截图在做（关页面要等它）时停下：在途的一步返回之后，后面的步骤不再发给页面；截图做完后关掉这一页', async () => {
    const { call, open } = await start();
    const shotPageId = await open();
    const pageId = await open();
    fake.ctl.hang = true;
    void call('browser_screenshot', { pageId: shotPageId });
    await release(0, 'bringToFront');
    await vi.waitFor(() => expect(fake.pages[0].shots).toHaveLength(1));
    fake.pages[1].sent.length = 0;
    const ac = new AbortController();
    const typing = call('browser_type', { pageId, selector: '#q', text: 'zz', submit: true }, ac.signal);
    await release(1, 'bringToFront');
    await release(1, '$');
    await inFlight(1, 'selectAll');
    ac.abort();

    expect(await within(typing, 500)).toEqual(stoppedAfter(['bringToFront', '$', 'selectAll'], true));
    await release(1, 'selectAll');
    await macrotask();
    expect(fake.pages[1].sent).toEqual(['bringToFront', '$', 'selectAll']);
    expect(fake.pages[1].closed).toBe(false);
    for (const shot of fake.pages[0].shots) shot();
    await vi.waitFor(() => expect(fake.pages[1].closed).toBe(true));
  });

  it('同一页上的两次调用一起停下（同一个信号）：这一页关掉，在途调用报告已关，排队调用只报中止', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const ac = new AbortController();
    const first = call('browser_get_text', { pageId }, ac.signal);
    const second = call('browser_get_links', { pageId }, ac.signal);
    await macrotask();
    expect(fake.pages[0].hung).toHaveLength(1);
    ac.abort();

    expect(await within(first, 500)).toEqual(stoppedAfter(['evaluate'], true));
    expect(await within(second, 500)).toEqual({ error: 'This operation was aborted' });
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  // 如子会话那一轮的调用早已返回，之后这一轮被停下：它不再算在这一页的使用者里，不能把别的调用正用着的页面关掉
  it('已返回的调用，信号在之后才断开：不动这一页，同一页上别的调用照常做完', async () => {
    const { call, open } = await start();
    const pageId = await open();
    const ac = new AbortController();
    expect(await call('browser_get_text', { pageId }, ac.signal)).not.toHaveProperty('error');
    fake.ctl.hang = true;
    const other = call('browser_get_text', { pageId });
    await inFlight(0, 'evaluate');
    ac.abort();

    await macrotask();
    expect(fake.pages[0].closed).toBe(false);
    await release(0, 'evaluate');
    expect(await other).not.toHaveProperty('error');
  });

  it('带着已断开的信号进来的调用以停下的原因结束，不算在用：之后最后一个在用的调用停下时，这一页照样关掉', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const ac = new AbortController();
    const other = call('browser_get_text', { pageId }, ac.signal);
    await inFlight(0, 'evaluate');
    expect(await call('browser_get_links', { pageId }, AbortSignal.abort())).toEqual({
      error: 'This operation was aborted',
    });
    expect(fake.pages[0].closed).toBe(false);
    ac.abort();

    expect(await within(other, 500)).toEqual(stoppedAfter(['evaluate'], true));
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('browser_screenshot：截图一直不返回时停下即回，不等截图做完；页面先从表里摘掉，截图做完后关掉', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const ac = new AbortController();
    const pending = call('browser_screenshot', { pageId }, ac.signal);
    await release(0, 'bringToFront');
    await vi.waitFor(() => expect(fake.pages[0].shots).toHaveLength(1));
    ac.abort();

    expect(await within(pending, 500)).toEqual(stoppedAfter(['bringToFront', 'screenshot'], true));
    fake.ctl.hang = false;
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
    expect(fake.pages[0].closed).toBe(false);
    for (const shot of fake.pages[0].shots) shot();
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('browser_close_page：关页面一直不返回时停下即回，交回关闭已发出、页面已从表里摘掉', async () => {
    const { call, open } = await start();
    const pageId = await open();
    fake.ctl.pageCloseHangs = true;
    const ac = new AbortController();
    const pending = call('browser_close_page', { pageId }, ac.signal);
    await macrotask();
    ac.abort();

    expect(await within(pending, 500)).toEqual(stoppedAfter(['close'], true));
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
  });

  it('等共用的浏览器启动时停下：这次调用即回，启动不被打断，照常交给同时在等的调用', async () => {
    const { call } = await start();
    const launching = deferred();
    fake.ctl.launching = launching.promise;
    const ac = new AbortController();
    const stopped = call('browser_navigate', { url: URL }, ac.signal);
    const other = call('browser_navigate', { url: URL });
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled());
    ac.abort();

    expect(await within(stopped, 500)).toHaveProperty('error');
    launching.resolve();
    expect((await other).pageId).toMatch(/^page_/);
    expect(fake.launch).toHaveBeenCalledTimes(1);
    expect(fake.pages).toHaveLength(1);
  });

  it('开页一直不返回时（排在同一上下文里在做的截图后面）停下即回；页面开好后关掉', async () => {
    const { call } = await start();
    await call('browser_navigate', { url: URL });
    const opening = deferred();
    fake.ctl.opening = opening.promise;
    const ac = new AbortController();
    const pending = call('browser_navigate', { url: URL }, ac.signal);
    await macrotask();
    ac.abort();

    expect(await within(pending, 500)).toHaveProperty('error');
    opening.resolve();
    await vi.waitFor(() => expect(fake.pages[1]?.closed).toBe(true));
  });

  it('页面开好、还没交给工具时停下：关掉这一页', async () => {
    const { call } = await start();
    const ac = new AbortController();
    fake.ctl.handedOver = () => ac.abort();
    const out = await within(call('browser_navigate', { url: URL }, ac.signal), 500);

    expect(out).toHaveProperty('error');
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('建上下文一直不返回时停下即回', async () => {
    const { call } = await start();
    fake.ctl.contextHangs = true;
    const ac = new AbortController();
    const pending = call('browser_navigate', { url: URL }, ac.signal);
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled());
    await macrotask();
    ac.abort();

    expect(await within(pending, 500)).toHaveProperty('error');
  });

  it('超出页数要关的最早页面一直关不掉时停下即回：交回停下的结果（还没有步骤发给新页面），写明关掉的那一页，它已从表里摘掉', async () => {
    const { call, open } = await start({ maxPages: 1 });
    const pageId = await open();
    fake.ctl.pageCloseHangs = true;
    const ac = new AbortController();
    const pending = call('browser_navigate', { url: URL }, ac.signal);
    await macrotask();
    ac.abort();

    expect(await within(pending, 500)).toEqual({ ...stoppedAfter([], true), closedPageId: pageId });
    expect(await call('browser_get_text', { pageId })).toEqual({ error: '页面不存在' });
    expect(fake.pages).toHaveLength(1);
  });
});

describe('browser_navigate 为开新页面关掉的最早页面写进结果', () => {
  it('成功时：结果里的 closedPageId 是关掉的那一页；没有关页面时不带', async () => {
    const { call } = await start({ maxPages: 1 });
    const first = await call('browser_navigate', { url: URL });
    expect(first).not.toHaveProperty('closedPageId');

    const second = await call('browser_navigate', { url: URL });
    expect(second).toMatchObject({ pageId: expect.stringMatching(/^page_/), closedPageId: first.pageId });
    expect(second.pageId).not.toBe(first.pageId);
    expect(await call('browser_get_text', { pageId: first.pageId })).toEqual({ error: '页面不存在' });
  });

  it('新页面上已有步骤发出之后停下：停下的结果里同样写明', async () => {
    const { call, open } = await start({ maxPages: 1 });
    const pageId = await open();
    fake.ctl.hang = true;
    const ac = new AbortController();
    const pending = call('browser_navigate', { url: URL }, ac.signal);
    await inFlight(1, 'goto');
    ac.abort();

    expect(await within(pending, 500)).toEqual({ ...stoppedAfter(['goto'], true), closedPageId: pageId });
  });

  it('之后开页失败：报错里同样写明', async () => {
    const { call, open } = await start({ maxPages: 1 });
    const pageId = await open();
    const failing = Promise.reject(new Error('zz-开页失败'));
    failing.catch(() => {});
    fake.ctl.opening = failing;

    expect(await call('browser_navigate', { url: URL })).toEqual({ error: 'zz-开页失败', closedPageId: pageId });
  });
});

/** 页数到上限 max、开着的页面都有调用在用时，开新页面交回的报错 */
const allBusy = (max: number) =>
  `页数已到上限 ${max}，开着的页面都有调用在用、关不了：稍后再开新页面，或带 pageId 在本会话已开的页面上导航`;

describe('页数到上限时只关没有调用在用的页面', () => {
  it('关掉没有调用在用的页面里最久没访问的那一页；更早的那一页有调用在用，不关', async () => {
    const { call, open } = await start({ maxPages: 2 });
    const busy = await open();
    const idle = await open();
    fake.ctl.hang = true;
    const reading = call('browser_get_text', { pageId: busy });
    await inFlight(0, 'evaluate');
    fake.ctl.hang = false;

    expect(await call('browser_navigate', { url: URL })).toMatchObject({ closedPageId: idle });
    await release(0, 'evaluate');
    expect(await reading).toEqual({ text: expect.stringContaining('zz-body') });
    expect(fake.pages[0].closed).toBe(false);
  });

  it('开着的页面都有调用在用：一页不关，这次开新页面报错、写明原因', async () => {
    const { call, open, listed } = await start({ maxPages: 1 });
    const pageId = await open();
    fake.ctl.hang = true;
    const reading = call('browser_get_text', { pageId });
    await inFlight(0, 'evaluate');
    fake.ctl.hang = false;

    expect(await call('browser_navigate', { url: URL })).toEqual({ error: allBusy(1) });
    expect(await listed()).toEqual([pageId]);
    expect(fake.pages).toHaveLength(1);
    await release(0, 'evaluate');
    expect(await reading).toEqual({ text: expect.stringContaining('zz-body') });
  });

  it('带 pageId 导航取到的页面当即算在用：同一拍里另一次导航要开新页面时不关它', async () => {
    const { call, open } = await start({ maxPages: 1 });
    const pageId = await open();
    const reusing = call('browser_navigate', { url: URL, pageId });
    const opening = call('browser_navigate', { url: URL });

    expect(await opening).toEqual({ error: allBusy(1) });
    expect(await reusing).toMatchObject({ pageId, title: 'zz' });
  });

  it('新开的页面登记时当即算在用：登记的那一拍之后另一次导航要开新页面时不关它', async () => {
    const { call, open } = await start({ maxPages: 2 });
    const busy = await open();
    fake.ctl.hang = true;
    void call('browser_get_text', { pageId: busy });
    await inFlight(0, 'evaluate');
    fake.ctl.hang = false;
    // 新页面交给插件时排一个微任务：插件在同一拍里登记这一页，微任务在这一拍之后发起另一次导航
    let other: Promise<Record<string, unknown>> | undefined;
    fake.ctl.handedOver = () => {
      fake.ctl.handedOver = null;
      queueMicrotask(() => {
        other = call('browser_navigate', { url: URL });
      });
    };

    expect(await call('browser_navigate', { url: URL })).toMatchObject({ pageId: expect.stringMatching(/^page_/) });
    expect(await other).toEqual({ error: allBusy(2) });
  });

  it('几次导航同时开新页面：正在开、还没登记进页面表的页面也算进页数，没有能关的就拒绝，开出来的页数不超过上限', async () => {
    const { call, open, listed } = await start({ maxPages: 1 });
    const idle = await open();
    const [first, second] = await Promise.all([
      call('browser_navigate', { url: URL }),
      call('browser_navigate', { url: URL }),
    ]);

    expect(first).toMatchObject({ pageId: expect.stringMatching(/^page_/), closedPageId: idle });
    expect(second).toEqual({ error: allBusy(1) });
    expect(await listed()).toEqual([first.pageId]);
    expect(fake.pages).toHaveLength(2);
  });

  it('开页失败之后不再算正在开：下一次开新页面照常开', async () => {
    const { call } = await start({ maxPages: 1 });
    const failing = Promise.reject(new Error('zz-开页失败'));
    failing.catch(() => {});
    fake.ctl.opening = failing;
    expect(await call('browser_navigate', { url: URL })).toEqual({ error: 'zz-开页失败' });
    fake.ctl.opening = null;

    expect(await call('browser_navigate', { url: URL })).toMatchObject({ pageId: expect.stringMatching(/^page_/) });
  });

  it('发出开页请求前停下会释放名额，下一次导航可以开页', async () => {
    const { call } = await start({ maxPages: 1 });
    const launching = deferred();
    fake.ctl.launching = launching.promise;
    const ac = new AbortController();
    const stopped = call('browser_navigate', { url: URL }, ac.signal);
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled());
    ac.abort();
    expect(await within(stopped, 500)).toEqual({ error: 'This operation was aborted' });
    launching.resolve();

    expect(await call('browser_navigate', { url: URL })).toMatchObject({ pageId: expect.stringMatching(/^page_/) });
  });

  it('登记进页面表的同一拍里不再算正在开：一页上导航在途时，另一次开新页面照常开（上限 2）', async () => {
    const { call } = await start({ maxPages: 2 });
    fake.ctl.hang = true;
    void call('browser_navigate', { url: URL });
    await inFlight(0, 'goto');
    fake.ctl.hang = false;

    const out = await call('browser_navigate', { url: URL });
    expect(out).toMatchObject({ pageId: expect.stringMatching(/^page_/) });
    expect(out).not.toHaveProperty('closedPageId');
  });

  it('maxPages 小于 1 的按默认值（5）', async () => {
    const { call, open } = await start({ maxPages: 0 });
    for (let i = 0; i < 4; i++) await open();

    expect(await call('browser_navigate', { url: URL })).not.toHaveProperty('closedPageId');
    expect(await call('browser_navigate', { url: URL })).toHaveProperty('closedPageId');
  });
});

describe('browser_navigate 开了新页面之后出错', () => {
  it('pageId 没有交出：这一页关掉、从页面表里摘掉，不占页数', async () => {
    const { call, listed } = await start({ maxPages: 1 });
    fake.ctl.hang = true;
    const failing = call('browser_navigate', { url: URL });
    await inFlight(0, 'goto');
    fake.pages[0].hung.pop()?.reject(new Error('zz-导航失败'));

    expect(await failing).toEqual({ error: 'zz-导航失败' });
    expect(await listed()).toEqual([]);
    await vi.waitFor(() => expect(fake.pages[0].closed).toBe(true));
  });

  it('这一页有别的调用在用（从浏览器页取到了 pageId）时不关', async () => {
    const { call, listed } = await start();
    fake.ctl.hang = true;
    const failing = call('browser_navigate', { url: URL });
    await inFlight(0, 'goto');
    const [pageId] = await listed();
    const reading = call('browser_get_text', { pageId });
    expect(fake.pages[0].hung).toHaveLength(1);
    fake.pages[0].hung.shift()?.reject(new Error('zz-导航失败'));

    expect(await failing).toEqual({ error: 'zz-导航失败' });
    expect(await listed()).toEqual([pageId]);
    await release(0, 'evaluate');
    expect(await reading).toEqual({ text: expect.stringContaining('zz-body') });
    expect(fake.pages[0].closed).toBe(false);
  });

  it('复用的页面出错时照旧开着', async () => {
    const { call, open, listed } = await start();
    const pageId = await open();
    fake.ctl.hang = true;
    const failing = call('browser_navigate', { url: URL, pageId });
    await inFlight(0, 'goto');
    fake.pages[0].hung.pop()?.reject(new Error('zz-导航失败'));

    expect(await failing).toEqual({ error: 'zz-导航失败' });
    expect(await listed()).toEqual([pageId]);
    expect(fake.pages[0].closed).toBe(false);
  });
});

describe('关浏览器一直不返回时宽限后强杀', () => {
  it('停用时：强杀浏览器进程，停用随之落定', async () => {
    const { app, open } = await start();
    await open();
    fake.ctl.browserCloseHangs = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    apps.splice(apps.indexOf(app), 1);
    const stopping = app.stop();

    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(fake.kill.mock.calls).toEqual([['SIGKILL']]);
  });

  it('截图超时换代时：换下的那一代强杀', async () => {
    const { call, open } = await start({ defaultTimeout: 100 });
    const pageId = await open();
    fake.ctl.hang = true;
    fake.ctl.browserCloseHangs = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const shooting = call('browser_screenshot', { pageId });
    await release(0, 'bringToFront');
    await vi.waitFor(() => expect(fake.pages[0].shots).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(100);
    expect((await shooting).error).toMatch(/^截图超过 100ms 未完成/);
    expect(fake.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(fake.kill.mock.calls).toEqual([['SIGKILL']]));
  });
});

describe('停用与这一代在途的启动、关闭', () => {
  it('启动途中被停用时：正在启动的那一代强杀，启动照样返回的也不交出，发起启动的调用报已停用', async () => {
    const { app, call } = await start();
    const launching = deferred();
    fake.ctl.launching = launching.promise;
    const pending = call('browser_navigate', { url: URL });
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled());
    apps.splice(apps.indexOf(app), 1);
    const stopping = app.stop();

    await vi.waitFor(() => expect(fake.kill.mock.calls).toEqual([['SIGKILL']]));
    launching.resolve();
    expect((await pending).error).toBe('浏览器工具已停用');
    await within(stopping, 500);
    expect(fake.close).not.toHaveBeenCalled();
  });

  it('第一个页面与停用同时到（停用落在启动完成之后、交出之前）：这一代关掉，发起启动的调用报已停用', async () => {
    const { app, call } = await start();
    const firstPage = deferred();
    fake.ctl.firstPage = firstPage.promise;
    fake.ctl.browserCloseHangs = true;
    const pending = call('browser_navigate', { url: URL });
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalled());
    apps.splice(apps.indexOf(app), 1);
    const stopping = app.stop();

    await vi.waitFor(() => expect(fake.kill.mock.calls).toEqual([['SIGKILL']]));
    firstPage.resolve();
    expect((await pending).error).toBe('浏览器工具已停用');
    await within(stopping, 500);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('停用等这一代发起、还没落定的关闭（截图超时换代换下的那一代）', async () => {
    const { app, call, open } = await start({ defaultTimeout: 100 });
    const pageId = await open();
    fake.ctl.hang = true;
    const closing = deferred();
    fake.ctl.browserClose = closing.promise;
    const shooting = call('browser_screenshot', { pageId });
    await release(0, 'bringToFront');
    expect((await shooting).error).toMatch(/^截图超过 100ms 未完成/);
    apps.splice(apps.indexOf(app), 1);
    const stopping = app.stop();

    await expect(within(stopping, 300)).rejects.toThrow('300ms 内未落定');
    closing.resolve();
    await within(stopping, 500);
  });

  it('浏览器自己断开（进程崩溃、被杀）的那一代也照关浏览器的做法收掉，停用等它落定', async () => {
    const { app, open } = await start();
    await open();
    const closing = deferred();
    fake.ctl.browserClose = closing.promise;
    fake.disconnect();
    apps.splice(apps.indexOf(app), 1);
    const stopping = app.stop();

    await expect(within(stopping, 300)).rejects.toThrow('300ms 内未落定');
    closing.resolve();
    await within(stopping, 500);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('手上的这一代已断开、断开事件没到：重新启动之前照关浏览器的做法收掉它', async () => {
    const { open } = await start();
    await open();
    const first = (await fake.launch.mock.results[0].value) as { connected: boolean };
    first.connected = false;
    await open();

    expect(fake.launch).toHaveBeenCalledTimes(2);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });
});
