import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import puppeteer from '../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import type { Browser } from '../../packages/util-chromium/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolContext } from '../fixtures/tool-call.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 要靠 puppeteer 自己的行为才守得住的几件事：
// - 网页开出的新窗口，连同新窗口再开的，都随即关掉，宿主自己开的页面一个都不误关：哪一层的窗口 puppeteer 会报、什么时候报、
//   开页返回与报上来谁先谁后，由它自己定；
// - 点击之后只等这一次引出的请求：哪些请求报、回音怎么报由它定；浏览器断开时在等的调用当场报错：它有的等待不听断开；
// - 标题、正文与链接在网页的隔离环境里截断之后才交回宿主：宿主从连接上收到多长，网页改写 String、Array 等内建影响不到。
// 不开浏览器：真的 puppeteer 接一条 CDP 连接的替身，插件照常开页、导航。替身按收到的顺序作答，交来求值的函数在 node:vm 里
// 真的执行，网页自己的环境与隔离环境各是一个 vm 上下文，共用一个 document。
// ════════════════════════════════════════════════════════════

const launch = vi.hoisted(() => vi.fn());
vi.mock('../../packages/util-chromium/src/launch.js', async original => ({
  ...(await original<object>()),
  launchChromium: launch,
  closeChromium: async () => {},
}));

/** 网页自己的环境与 puppeteer 建的隔离环境，各自的执行上下文 id */
const PAGE_WORLD = 1;
const ISOLATED_WORLD = 2;

/** 普通链接；SVG 的不是它，地址从属性上取。都有地址 */
class Anchor {
  hasAttribute = () => true;
  constructor(
    readonly href: string,
    readonly innerText = '链接',
  ) {}
}

interface OpenOptions {
  opener: string;
  url: string;
  context: string;
}

class FakeChrome {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  /** 收到关闭命令的窗口，按先后 */
  closed: string[] = [];
  /** 求值交回宿主的内容，最长的有多长：字符串算它自己，别的算 JSON */
  longestReply = 0;
  document: Record<string, unknown> = { title: '标题', body: { innerText: '正文' }, querySelector: () => null };
  /** 网页改写内建：在网页自己的环境里先执行 */
  tamper = '';
  /** 开着的窗口所在的浏览器上下文 */
  private windows = new Map<string, string>();
  private contexts = 0;
  private attached = 0;
  private isolatedName = '';
  private sessions = new Map<string, { target: string; attachPage?: () => void }>();
  private targets = new Map<string, object>();
  /** 在等第一次应答的窗口：Chrome 在载入提交之前把发给它的渲染进程的命令压着不送，只有 Target 的命令照答 */
  private loading = new Set<string>();

  close() {}
  private emit(message: object) {
    setImmediate(() => this.onmessage?.(JSON.stringify(message)));
  }

  /** 在标签页下面挂一个页面目标：窗口自己的那个，或网页带出的 */
  private attachPage(id: string, tab: string, info: object) {
    const targetInfo = { attached: true, title: '', canAccessOpener: false, targetId: id, type: 'page', ...info };
    this.targets.set(id, targetInfo);
    this.sessions.set(`page-${id}`, { target: id });
    this.emit({
      sessionId: `tab-${tab}`,
      method: 'Target.attachedToTarget',
      params: { sessionId: `page-${id}`, targetInfo, waitingForDebugger: false },
    });
  }

  /**
   * 开一个窗口：标签页目标下面挂页面目标。opener 是开它的窗口，没有的是宿主开的；开它的窗口已关掉时，浏览器报上来的页面目标
   * 同样没有开启者。网址在载入提交之前是空串，一直不应答、应答是下载或 204 的一直是空串
   */
  open({ opener, url = 'about:blank', context = this.windows.get(opener ?? '') ?? 'CTX1' }: Partial<OpenOptions> = {}) {
    const id = `T${this.windows.size + 1}`;
    this.windows.set(id, context);
    if (!url) this.loading.add(id);
    this.sessions.set(`tab-${id}`, {
      target: `tab-${id}`,
      attachPage: () => {
        const openerId = opener && !this.closed.includes(opener) ? opener : undefined;
        this.attachPage(id, id, { url, browserContextId: context, openerId });
      },
    });
    const targetInfo = { attached: true, url, title: '', browserContextId: context, canAccessOpener: false };
    this.emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: `tab-${id}`,
        targetInfo: { ...targetInfo, targetId: `tab-${id}`, type: 'tab' },
        waitingForDebugger: false,
      },
    });
    return id;
  }

  /** 窗口 tab 里的网页带出另一个页面类目标，同在一个标签页下面：嵌着的查看器（webview） */
  attachInside(tab: string, id: string, info: { type: string }) {
    this.attachPage(id, tab, { url: 'https://inside.invalid/', browserContextId: this.windows.get(tab), ...info });
  }

  /** 窗口 id 里的网页发出一个请求；type 是协议里的类型，浏览器替网页提前取的是 Prefetch */
  request(id: string, requestId: string, type = 'Fetch') {
    const url = `https://a.invalid/${requestId}`;
    this.emit({
      sessionId: `page-${id}`,
      method: 'Network.requestWillBeSent',
      params: {
        requestId,
        loaderId: 'L1',
        frameId: id,
        documentURL: URL,
        type,
        request: { url, method: 'GET', headers: {} },
      },
    });
  }

  /** 那个请求有了应答，正文还在传 */
  respond(id: string, requestId: string) {
    const response = { url: `https://a.invalid/${requestId}`, status: 200, headers: {} };
    this.emit({
      sessionId: `page-${id}`,
      method: 'Network.responseReceived',
      params: { requestId, loaderId: 'L1', frameId: id, type: 'Fetch', hasExtraInfo: false, response },
    });
  }

  /** 窗口关掉了 */
  detach(id: string) {
    const detached = (sessionId: string, targetId: string, parent?: string) =>
      this.emit({ sessionId: parent, method: 'Target.detachedFromTarget', params: { sessionId, targetId } });
    detached(`page-${id}`, id, `tab-${id}`);
    detached(`tab-${id}`, `tab-${id}`);
  }

  /** 浏览器进程退出 */
  exit() {
    this.onclose?.();
  }

  private evaluate(params: {
    functionDeclaration: string;
    executionContextId: number;
    arguments: { value: unknown }[];
  }) {
    const world = createContext({ document: this.document, HTMLAnchorElement: Anchor, URL: globalThis.URL });
    if (params.executionContextId === PAGE_WORLD) runInContext(this.tamper, world);
    try {
      const fn = runInContext(`(${params.functionDeclaration}\n)`, world) as (...args: unknown[]) => unknown;
      const value = fn(...params.arguments.map(arg => arg.value));
      this.longestReply = Math.max(
        this.longestReply,
        (typeof value === 'string' ? value : JSON.stringify(value)).length,
      );
      return { result: { type: typeof value, value } };
    } catch (err) {
      const exception = { type: 'object', subtype: 'error', className: 'Error', description: `${err}\n` };
      return { result: exception, exceptionDetails: { text: 'Uncaught', exception } };
    }
  }

  send(raw: string) {
    const { id, method, params, sessionId } = JSON.parse(raw);
    const reply = (result: object = {}) => this.emit({ id, sessionId, result });
    const session = this.sessions.get(sessionId);
    const target = session?.target ?? '';
    const event = (name: string, body: object) => this.emit({ sessionId, method: name, params: body });
    if (this.loading.has(target) && !method.startsWith('Target.')) return;
    switch (method) {
      case 'Browser.getVersion':
        return reply({ product: 'Chrome/1', userAgent: 'x', protocolVersion: '1.3', revision: '', jsVersion: '' });
      case 'Target.getBrowserContexts':
        return reply({ browserContextIds: [] });
      case 'Target.createBrowserContext':
        return reply({ browserContextId: `CTX${++this.contexts}` });
      case 'Target.createTarget':
        return reply({ targetId: this.open({ context: params.browserContextId }) });
      case 'Target.setAutoAttach':
        reply();
        return session?.attachPage?.();
      case 'Target.attachToTarget': {
        const attached = `more-${++this.attached}`;
        this.sessions.set(attached, { target: params.targetId });
        const targetInfo = this.targets.get(params.targetId);
        this.emit({
          method: 'Target.attachedToTarget',
          params: { sessionId: attached, targetInfo, waitingForDebugger: false },
        });
        return reply({ sessionId: attached });
      }
      case 'Target.getTargetInfo':
        return reply({ targetInfo: this.targets.get(target) });
      case 'Target.closeTarget': {
        const closing = params.targetId as string;
        this.closed.push(closing);
        reply({ success: true });
        return this.detach(closing);
      }
      case 'Page.getFrameTree':
        return reply({ frameTree: { frame: { id: target, loaderId: 'L0', url: 'about:blank', securityOrigin: '' } } });
      case 'Page.createIsolatedWorld':
        this.isolatedName = params.worldName;
        return reply({ executionContextId: ISOLATED_WORLD });
      case 'Page.navigate': {
        const at = { frameId: target, loaderId: 'L1', timestamp: 1 };
        event('Page.frameStartedLoading', { frameId: target });
        reply({ frameId: target, loaderId: 'L1' });
        event('Page.lifecycleEvent', { ...at, name: 'init' });
        event('Page.frameNavigated', {
          type: 'Navigation',
          frame: { id: target, loaderId: 'L1', url: params.url, securityOrigin: '', mimeType: 'text/html' },
        });
        for (const [worldId, name] of [
          [PAGE_WORLD, ''],
          [ISOLATED_WORLD, this.isolatedName],
        ] as const) {
          const isDefault = worldId === PAGE_WORLD;
          const auxData = { isDefault, type: isDefault ? 'default' : 'isolated', frameId: target };
          event('Runtime.executionContextCreated', {
            context: { id: worldId, origin: '', name, uniqueId: `${target}-${worldId}`, auxData },
          });
        }
        for (const name of ['DOMContentLoaded', 'load', 'networkAlmostIdle', 'networkIdle'])
          event('Page.lifecycleEvent', { ...at, name });
        return event('Page.frameStoppedLoading', { frameId: target });
      }
      case 'Runtime.callFunctionOn':
        return reply(this.evaluate(params));
      default:
        return reply();
    }
  }
}

const URL = 'https://a.invalid/';
let app: App;
let panels: PageHost;
afterEach(async () => {
  await app.stop();
  panels.dispose();
});

async function setup(config: Record<string, unknown> = {}) {
  // 每一代浏览器一个替身，chrome 是最近启动的那个
  const chromes: FakeChrome[] = [];
  launch.mockImplementation(({ onTarget }: { onTarget(target: unknown): void }) => {
    const chrome = new FakeChrome();
    chromes.push(chrome);
    const targetFilter = (target: unknown) => {
      onTarget(target);
      return true;
    };
    return puppeteer.connect({ transport: chrome as never, protocolTimeout: 20_000, targetFilter });
  });
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const { service, handlers } = recordTools();
  const host = app.bind({ provide, events });
  host.provide.use(tools, service);
  panels = pageHost();
  host.provide.use(webuiServer, panels.service);
  host.provide.use(network, { publicProxy: async () => 'stub' } as never);
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, maxPages: 2, ...config });
  await vi.waitFor(() => expect(handlers.has('browser_navigate')).toBe(true));
  const call = async (name: string, args: Record<string, unknown>, sessionId = 's', signal?: AbortSignal) =>
    JSON.parse(String(await handlers.get(name)!(args, toolContext({ sessionId, signal })))) as Record<string, unknown>;
  const navigate = (sessionId?: string, signal?: AbortSignal) =>
    call('browser_navigate', { url: URL }, sessionId, signal);
  // 会话 s 已开着一个页面，窗口是 T1
  const { pageId } = await navigate();
  return { chromes, chrome: chromes[0], call, navigate, pageId, host };
}

/** 收到开页命令时先扣住：交回之前浏览器那边的事由用例排，release 之后照常开出 */
function holdCreate(chrome: FakeChrome) {
  const held: Array<() => void> = [];
  const send = chrome.send.bind(chrome);
  chrome.send = raw => {
    if (JSON.parse(raw).method === 'Target.createTarget') held.push(() => send(raw));
    else send(raw);
  };
  return { held, release: () => held.shift()!() };
}

/** 协议替身上几条来回都走完：该关的都已发出关闭命令 */
const settled = () => new Promise(resolve => setTimeout(resolve, 60));

describe('网页开出的新窗口', () => {
  it('新窗口再开出的窗口也随即关掉，开它们的页面照常可用、不占页数', async () => {
    const { chrome, call, navigate, pageId } = await setup();
    // 网页里：const w = window.open(''); w.open('').open('')，同一拍里开出三层
    const first = chrome.open({ opener: 'T1' });
    const second = chrome.open({ opener: first });
    const third = chrome.open({ opener: second });
    await vi.waitFor(() => expect([...chrome.closed].sort()).toEqual([first, second, third]));
    expect(await call('browser_get_text', { pageId })).toMatchObject({ text: expect.stringContaining('正文') });
    // 上限是 2：新窗口不占页数，再开一页不关掉最早的那一页；宿主自己开的页面不当成新窗口关
    expect(await navigate()).not.toHaveProperty('closedPageId');
    expect(await panels.data('browser', 'pages')).toHaveLength(2);
    expect(chrome.closed).toHaveLength(3);
  });

  it('网址还没应答的（或应答是下载、204，一直没有网址）不等它载入就关掉', async () => {
    const { chrome } = await setup();
    const popup = chrome.open({ opener: 'T1', url: '' });
    await vi.waitFor(() => expect(chrome.closed).toEqual([popup]));
  });

  it('页面关掉的同一刻开出的窗口，报上来时已没有开启者：照样关掉', async () => {
    const { chrome, call, pageId } = await setup();
    const send = chrome.send.bind(chrome);
    let popup = '';
    // 浏览器收到关闭命令之前，网页的定时器刚开出一个窗口
    chrome.send = raw => {
      if (!popup && JSON.parse(raw).method === 'Target.closeTarget') popup = chrome.open({ opener: 'T1' });
      send(raw);
    };
    expect(await call('browser_close_page', { pageId })).toEqual({ ok: true });
    await vi.waitFor(() => expect(chrome.closed).toEqual(['T1', popup]));
  });

  it('同一会话同时开几页，途中网页又开出窗口：宿主的页面都留着，只关掉新窗口', async () => {
    const { chrome, navigate } = await setup({ maxPages: 4 });
    const { held, release } = holdCreate(chrome);
    const opening = [navigate(), navigate()];
    await vi.waitFor(() => expect(held).toHaveLength(2));
    // 新窗口先报上来，这时两页都在开
    const popup = chrome.open({ opener: 'T1' });
    await settled();
    release();
    await settled();
    release();
    for (const page of await Promise.all(opening)) expect(page).toHaveProperty('pageId');
    await vi.waitFor(() => expect(chrome.closed).toEqual([popup]));
    await settled();
    expect(chrome.closed).toEqual([popup]);
    expect(await panels.data('browser', 'pages')).toHaveLength(3);
  });

  it('别的会话的页面一直没开好，不耽误关这个会话的新窗口', async () => {
    const { chrome, navigate } = await setup({ maxPages: 3 });
    const { held, release } = holdCreate(chrome);
    const other = navigate('other');
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const popup = chrome.open({ opener: 'T1' });
    await vi.waitFor(() => expect(chrome.closed).toEqual([popup]));
    release();
    expect(await other).toHaveProperty('pageId');
    await settled();
    expect(chrome.closed).toEqual([popup]);
  });

  it('开页途中调用停下的，迟到的那一页只关一次', async () => {
    const { chrome, navigate } = await setup();
    const { held, release } = holdCreate(chrome);
    const stop = new AbortController();
    const late = navigate('s', stop.signal);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    stop.abort(new Error('停下'));
    expect(await late).toHaveProperty('error');
    release();
    await vi.waitFor(() => expect(chrome.closed).toEqual(['T2']));
    await settled();
    expect(chrome.closed).toEqual(['T2']);
  });

  it.each([
    ['之前', 0, 30],
    ['之后', 30, 0],
  ])('开页失败、窗口却开出来了的，也关掉：窗口在失败%s报上来', async (_label, openDelay, failDelay) => {
    const { chrome, navigate } = await setup();
    const send = chrome.send.bind(chrome);
    chrome.send = raw => {
      const { id, method, params } = JSON.parse(raw);
      if (method !== 'Target.createTarget') return send(raw);
      setTimeout(() => chrome.open({ context: params.browserContextId }), openDelay);
      const failed = JSON.stringify({ id, error: { code: -32000, message: '开页失败' } });
      setTimeout(() => chrome.onmessage?.(failed), failDelay);
    };
    expect(await navigate()).toMatchObject({ error: expect.stringContaining('开页失败') });
    await vi.waitFor(() => expect(chrome.closed).toEqual(['T2']));
  });

  it('开页途中会话被删：这次报错，之后同一会话重开的页面不误关、它的新窗口照样关', async () => {
    const { chrome, navigate, host } = await setup();
    const { held, release } = holdCreate(chrome);
    const late = navigate();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await host.events.use.emit('session:deleted', 's');
    release();
    expect(await late).toMatchObject({ error: expect.stringContaining('会话已删除') });
    const again = navigate();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    release();
    expect(await again).toHaveProperty('pageId');
    await settled();
    expect(chrome.closed).not.toContain('T3');
    const popup = chrome.open({ opener: 'T3' });
    await vi.waitFor(() => expect(chrome.closed).toContain(popup));
    expect(chrome.closed).not.toContain('T3');
  });

  it('浏览器退出、重新启动之后：重开的页面不误关，它的新窗口照样关', async () => {
    const { chrome, chromes, navigate } = await setup();
    chrome.exit();
    expect(await navigate()).toHaveProperty('pageId');
    expect(chromes).toHaveLength(2);
    const popup = chromes[1].open({ opener: 'T1', url: '' });
    await vi.waitFor(() => expect(chromes[1].closed).toEqual([popup]));
  });

  it('嵌着的查看器，以及浏览器自带的那一页，都不动', async () => {
    const { chrome, call, pageId } = await setup();
    chrome.attachInside('T1', 'V1', { type: 'webview' });
    chrome.open({ context: '默认的上下文' });
    await settled();
    expect(chrome.closed).toEqual([]);
    expect(await call('browser_get_text', { pageId })).toMatchObject({ text: expect.stringContaining('正文') });
  });

  it('新窗口刚开出来就自己关掉了的，不出错', async () => {
    const { chrome, call, pageId } = await setup();
    // 关它的命令浏览器回「没有这个目标」
    const send = chrome.send.bind(chrome);
    chrome.send = raw => {
      const { id, method } = JSON.parse(raw);
      if (method !== 'Target.closeTarget') return send(raw);
      const error = { code: -32602, message: 'No target with given id found' };
      setImmediate(() => chrome.onmessage?.(JSON.stringify({ id, error })));
    };
    chrome.open({ opener: 'T1' });
    await settled();
    expect(await call('browser_get_text', { pageId })).toMatchObject({ text: expect.stringContaining('正文') });
  });
});

/** 会话 s 的那一页；替身不作答取元素与鼠标的命令，点击换成 run */
async function clicking(run: (chrome: FakeChrome) => void) {
  const opened = await setup();
  const browser = (await launch.mock.results.at(-1)!.value) as Browser;
  const page = await browser
    .targets()
    .find(target => target.type() === 'page')!
    .page();
  vi.spyOn(page!, 'click').mockImplementation(async () => run(opened.chrome));
  const click = async () => {
    const from = Date.now();
    expect(await opened.call('browser_click', { pageId: opened.pageId, selector: '#a' })).toMatchObject({ ok: true });
    return Date.now() - from;
  };
  return { ...opened, click };
}

describe('点击之后等网络空闲', () => {
  it('点击之前就没应答的请求（上一页、拿掉的子框架留下的）不等，之后的每次都一样', async () => {
    const { chrome, click } = await clicking(() => {});
    chrome.request('T1', 'left-over');
    await settled();
    expect(await click()).toBeLessThan(2000);
    expect(await click()).toBeLessThan(2000);
  }, 15_000);

  it('点击引得浏览器替网页提前取的不等：同样等不到回音', async () => {
    const { click } = await clicking(chrome => chrome.request('T1', 'early', 'Prefetch'));
    expect(await click()).toBeLessThan(2000);
  });

  it('点击引出的请求照旧等到应答', async () => {
    let answered = false;
    const { click } = await clicking(chrome => {
      chrome.request('T1', 'new');
      setTimeout(() => {
        answered = true;
        chrome.respond('T1', 'new');
      }, 800);
    });
    expect(await click()).toBeLessThan(3000);
    expect(answered).toBe(true);
  });
});

/** 收到这条命令后浏览器没了：给了 answer 的先答一声，跟着的事件（窗口报上来、页面脱离）都不报 */
function dieAt(chrome: FakeChrome, method: string, answer?: object) {
  const send = chrome.send.bind(chrome);
  chrome.send = raw => {
    const message = JSON.parse(raw);
    if (message.method !== method) return send(raw);
    if (answer) setImmediate(() => chrome.onmessage?.(JSON.stringify({ id: message.id, result: answer })));
    setTimeout(() => chrome.exit(), 100);
  };
}

describe('浏览器崩溃、被杀时，在等的调用当场报错', () => {
  const lost = { error: '浏览器已断开，全部页面随之关闭、登录态清空；需重新 browser_navigate 打开页面' };

  it('点击之后在等请求的应答', async () => {
    const { call, pageId } = await clicking(chrome => {
      chrome.request('T1', 'new');
      setTimeout(() => chrome.exit(), 100);
    });
    const from = Date.now();
    expect(await call('browser_click', { pageId, selector: '#a' })).toEqual(lost);
    expect(Date.now() - from).toBeLessThan(1000);
  }, 15_000);

  it.each([
    ['还没答', undefined],
    ['答了、页面还没报脱离', { success: true }],
  ])('关页：浏览器%s', async (_label, answer) => {
    const { chrome, call, pageId } = await setup();
    dieAt(chrome, 'Target.closeTarget', answer);
    expect(await within(call('browser_close_page', { pageId }), 1000)).toEqual(lost);
  });

  it('开新页、先关最早的一页：报断开并写明关了哪一页，不占着页数，接着重开就成', async () => {
    const { chrome, navigate, pageId } = await setup({ maxPages: 1 });
    dieAt(chrome, 'Target.closeTarget', { success: true });
    expect(await within(navigate(), 1000)).toEqual({ ...lost, closedPageId: pageId });
    expect(await navigate()).toHaveProperty('pageId');
  });

  it('给新会话建上下文', async () => {
    const { chrome, navigate } = await setup();
    dieAt(chrome, 'Target.createBrowserContext');
    expect(await within(navigate('other'), 1000)).toEqual(lost);
  });

  it.each([
    ['页面还没开好', 'Target.createTarget', { targetId: 'T9' }],
    ['迟到的页面开好了、正在关', 'Target.closeTarget', { success: true }],
  ])('开页时停下的，浏览器没了之后不占着页数：%s', async (_label, method, answer) => {
    const { chrome, call, navigate, pageId } = await setup({ maxPages: 1 });
    expect(await call('browser_close_page', { pageId })).toEqual({ ok: true });
    dieAt(chrome, method, answer);
    const stop = new AbortController();
    const late = navigate('s', stop.signal);
    await new Promise(resolve => setImmediate(resolve));
    stop.abort(new Error('停下'));
    expect(await late).toEqual({ error: '停下' });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await navigate()).toHaveProperty('pageId');
  });

  it('开新页时浏览器答了、窗口还没报上来：不占着页数，接着重开就成', async () => {
    const { chrome, chromes, call, navigate, pageId } = await setup({ maxPages: 1 });
    expect(await call('browser_close_page', { pageId })).toEqual({ ok: true });
    dieAt(chrome, 'Target.createTarget', { targetId: 'T9' });
    expect(await within(navigate(), 1000)).toEqual(lost);
    expect(await navigate()).toHaveProperty('pageId');
    expect(chromes).toHaveLength(2);
  });
});

describe('标题、正文与链接在网页里截断', () => {
  /** 网页把截断要用到的内建改成交回几百万字 */
  const TAMPER = `
    const huge = 'x'.repeat(5_000_000);
    Array.from = () => [huge];
    Array.prototype.slice = function () { return [huge]; };
    String.prototype.slice = String.prototype.substring = () => huge;
    String.prototype[Symbol.iterator] = function* () { yield huge; };
  `;

  it('网页给出几百万字、改写了内建，宿主收到的仍只有截断后的；按码点截，正文写明总长', async () => {
    const { chrome, call, navigate } = await setup({ maxContentLength: 1000 });
    chrome.tamper = TAMPER;
    // 每个「𠮷」是一个码点、两个码元；头上的「a」让码元位置与码点错开
    const long = `a${'𠮷'.repeat(2_000_000)}`;
    chrome.document = { title: long, body: { innerText: long }, querySelector: () => ({ textContent: long }) };
    const cut = `a${'𠮷'.repeat(999)}\n... [内容已截断，共 2000001 字符]`;

    const opened = await navigate();
    expect(opened).toMatchObject({ title: `a${'𠮷'.repeat(299)}`, text: expect.stringContaining(cut) });
    const { pageId } = opened;
    expect(await call('browser_get_text', { pageId })).toMatchObject({ text: expect.stringContaining(cut) });
    expect(await call('browser_get_text', { pageId, selector: 'svg' })).toMatchObject({
      text: expect.stringContaining(cut),
    });
    expect(chrome.longestReply).toBe(cut.length);
  });

  it('码元数超过上限、码点数没超过的正文原样交回；没有正文、找不到元素照旧交回空文本与报错', async () => {
    const { chrome, call, navigate } = await setup({ maxContentLength: 1000 });
    const text = '𠮷'.repeat(1000);
    chrome.document = { title: text, body: { innerText: text }, querySelector: () => null };
    const { pageId, ...opened } = await navigate();
    expect(opened.title).toBe('𠮷'.repeat(300));
    expect(opened.text).toContain(text);
    expect(opened.text).not.toContain('内容已截断');
    expect(await call('browser_get_text', { pageId, selector: '#none' })).toMatchObject({
      error: expect.stringContaining('未找到元素：#none'),
    });
    chrome.document = { title: '', body: null, querySelector: () => null };
    expect(await call('browser_get_text', { pageId })).not.toHaveProperty('error');
  });

  it('链接的地址超过 2000 字只交前 2000 字、写明原来多长，不超过的与 javascript:、data: 照列', async () => {
    const { chrome, call, pageId } = await setup();
    chrome.tamper = TAMPER;
    const head = 'data:text/csv,';
    const exact = `https://a.invalid/${'x'.repeat(1982)}`;
    const svg = (href: string) => ({ textContent: '矢量', hasAttribute: () => true, getAttribute: () => href });
    const anchors = [
      new Anchor(head + 'x'.repeat(20_000_000)),
      new Anchor(exact),
      new Anchor(`${exact}y`),
      new Anchor('javascript:void(0)'),
      new Anchor('data:,ok'),
      svg('𠮷'.repeat(2000)),
      svg('𠮷'.repeat(3_000_000)),
    ];
    chrome.document = { title: '', body: null, querySelectorAll: () => anchors };
    const { links } = await call('browser_get_links', { pageId });
    expect(JSON.parse(String(links).split('\n---\n')[1])).toEqual([
      { text: '链接', href: `${head}${'x'.repeat(1986)}... [地址已截断、打不开，共 20000014 字符]` },
      { text: '链接', href: exact },
      { text: '链接', href: `${exact}... [地址已截断、打不开，共 2001 字符]` },
      { text: '链接', href: 'javascript:void(0)' },
      { text: '链接', href: 'data:,ok' },
      { text: '矢量', href: '𠮷'.repeat(2000) },
      { text: '矢量', href: `${'𠮷'.repeat(2000)}... [地址已截断、打不开，共 6000000 字符]` },
    ]);
    expect(chrome.longestReply).toBeLessThan(20_000);
  });

  it('一个链接的文字长过数组的上限，只截它自己，别的链接照列', async () => {
    const { chrome, call, pageId } = await setup();
    const anchors = [new Anchor(URL, 'x'.repeat(1.4e8)), new Anchor(URL, '短的')];
    chrome.document = { title: '', body: null, querySelectorAll: () => anchors };
    const { links } = await call('browser_get_links', { pageId });
    expect(JSON.parse(String(links).split('\n---\n')[1])).toEqual([
      { text: `${'x'.repeat(100)}... [文字已截断]`, href: URL },
      { text: '短的', href: URL },
    ]);
  });
});
