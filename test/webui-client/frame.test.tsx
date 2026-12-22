// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_THEMES,
  FRAME_PROTOCOL_VERSION,
  FRAME_SANDBOX,
  type FrameHostMessage,
  type FrameInit,
  type FramePageView,
  type FrameResult,
  type PageView,
  THEME_TOKENS,
} from '../../packages/api-webui/src/index.js';
import { clock, stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  type FakeRest,
  group,
  type Harness,
  HOME_WORKSPACE,
  language,
  lists,
  reconnectAdmin,
  renderApp,
  requests,
  restCalls,
  server,
  setupDesktop,
  setupDialogs,
  summary,
} from './harness.js';
import { snapshot } from './items.js';
import {
  actionPath,
  BOARD,
  data,
  dataPath,
  hostTabs,
  layoutStore,
  pagePath,
  pageTab,
  ROSTER,
  refOf,
  textsPath,
} from './pages.js';

// ════════════════════════════════════════════════════════════
// 插件前端的宿主一侧：iframe 的属性与握手（来源窗口、nonce、只认一次、主版本、握手前不可见、第一次 load 之后超时、
// 第二次 load 与 leaving 卸载、IPv6 不挂载）与出处一行；init 带界面的语言与这个插件的字典（每次挂载重取，取到之前不挂，
// 形状不对的补充丢掉，全局语言变了重挂）；转发（数据与动作带上挂载时的实例、页面与会话，没声明的动作
// 不发请求，destructive 经宿主确认框，open 的两种目标，同一时刻一个宿主对话框，连续取消卸载，HTTP 回应对到错误码，
// invalidate 的过滤与重连，主题推送，页面撤回时卸载）；宿主数据能力按申请转发；在途与频率上限，反复挂载卸载后监听、
// 端口与计时器回到基线。框架一侧由用例扮演：hello 是派发到窗口上的消息，端口换成同步投递的假端口
// ════════════════════════════════════════════════════════════

/** 握手超时，从第一次 load 起算 */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** 宿主对话框打开后多久内不接受点按 */
const DIALOG_ARM_MS = 500;
const MAX_PENDING = 8;
const MESSAGES_PER_SECOND = 200;

/**
 * 假的 MessagePort：同步投递，按结构化克隆复制；关了以后不再投递。与真的端口一样，收的一方设上 onmessage 之前发来的
 * 排着，设上时按先后交出
 */
class FakePort {
  private listener: ((event: { data: unknown }) => void) | null = null;
  private readonly queued: unknown[] = [];
  peer?: FakePort;
  closed = false;

  get onmessage() {
    return this.listener;
  }

  set onmessage(listener: ((event: { data: unknown }) => void) | null) {
    this.listener = listener;
    for (const data of this.queued.splice(0)) listener?.({ data });
  }

  postMessage(data: unknown): void {
    const peer = this.peer;
    if (!peer || this.closed || peer.closed) return;
    const copy = structuredClone(data);
    if (peer.listener) peer.listener({ data: copy });
    else peer.queued.push(copy);
  }

  close(): void {
    this.closed = true;
  }
}

let channels: FakeChannel[] = [];

class FakeChannel {
  readonly port1 = new FakePort();
  readonly port2 = new FakePort();

  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
    channels.push(this);
  }
}

/** 主题变化用到的观察者：数着建了几个、断开了几个 */
let observers = { created: 0, disconnected: 0 };

class CountingObserver extends MutationObserver {
  constructor(callback: MutationCallback) {
    super(callback);
    observers.created += 1;
  }

  override disconnect(): void {
    observers.disconnected += 1;
    super.disconnect();
  }
}

declare const jsdom: { reconfigure(options: { url: string }): void };

let app: Harness | undefined;

setupDialogs();

beforeEach(() => {
  setupDesktop();
  channels = [];
  observers = { created: 0, disconnected: 0 };
  vi.stubGlobal('MessageChannel', FakeChannel);
  vi.stubGlobal('MutationObserver', CountingObserver);
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const PLUGINS: FakeRest = {
  '/api/plugins': {
    plugins: [
      { name: 'zz-board', instanceId: 'zz-board', displayName: '看板插件', state: 'active' },
      { name: 'zz-roster', instanceId: 'zz-roster', displayName: '子会话面板', state: 'active' },
    ],
  },
};

/** 服务端给插件前端的字典：插件的原文字典与语言包的补充，宿主原样转交 */
const TEXTS = {
  texts: { v: 1, ns: 'zz-board', language: 'zh-CN', source: { hi: '你好' }, locales: { en: { hi: 'Hello' } } },
  packs: { hi: [{ language: 'ja', text: 'こんにちは', from: '0badf00d' }] },
};

/** 插件页面「看板」的 REST；extra 覆盖或补充 */
function boardRest(extra: FakeRest = {}): FakeRest {
  return {
    ...PLUGINS,
    '/api/pages': { pages: [BOARD, ROSTER] },
    '/api/layout': layoutStore().route,
    [textsPath(BOARD)]: TEXTS,
    [textsPath(ROSTER)]: { texts: null, packs: {} },
    [dataPath(BOARD, 'cards')]: data([{ id: 'c1', title: '周报' }]),
    ...extra,
  };
}

const ROSTER_PATH = `/s/a/p/${ROSTER.instance}/${ROSTER.key}`;

/** 会话 a 的面板里开着「子会话」 */
function rosterRest(extra: FakeRest = {}): FakeRest {
  return boardRest({
    '/api/layout': layoutStore({ panelTabs: [...hostTabs(), pageTab(ROSTER)] }).route,
    '/api/session-pages?sessionId=a': { pages: [refOf(ROSTER)] },
    ...extra,
  });
}

const SESSIONS = [summary('a', { title: '整理周报' }), summary('b', { title: '读书笔记', parentId: 'a' })];

const listed = lists(() => SESSIONS, [group('zz-im')]);

const handlers = {
  'sessions/list': (params: Parameters<typeof listed>[0]) => ({
    ...listed(params),
    archivedGroups: [group('zz-old-im')],
  }),
  'session/subscribe': ({ sessionId }: { sessionId: string }) => snapshot([], { session: summary(sessionId) }),
  'session/config/get': () => ({ items: [] }),
  'turn/abort': () => ({}),
};

const frame = () => document.querySelector('iframe');

async function findFrame(): Promise<HTMLIFrameElement> {
  await vi.waitFor(() => expect(frame()).not.toBeNull());
  return frame() as HTMLIFrameElement;
}

const nonceOf = (iframe: HTMLIFrameElement) => (iframe.getAttribute('src') ?? '').split('#')[1];

const helloOf = (iframe: HTMLIFrameElement) => ({
  type: 'hello',
  protocol: FRAME_PROTOCOL_VERSION,
  nonce: nonceOf(iframe),
});

/** 框架发到宿主窗口上的消息：缺省来自这个框架的窗口，来源是 null */
function hello(
  iframe: HTMLIFrameElement,
  message: unknown = helloOf(iframe),
  from: { source?: MessageEventSource; origin?: string } = {},
): void {
  const source = from.source ?? (iframe.contentWindow as Window);
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: message, origin: from.origin ?? 'null', source }));
  });
}

const postedTo = (iframe: HTMLIFrameElement) =>
  vi.spyOn(iframe.contentWindow as Window, 'postMessage') as unknown as {
    mock: { calls: Array<[FrameInit, string, FakePort[]]> };
  };

/** 用例扮演的框架：握手拿到的 init 与端口，经端口收到的消息 */
interface Peer {
  init: FrameInit;
  received: FrameHostMessage[];
  /** 经端口发一条消息，不论合不合格 */
  send(message: unknown): void;
  /** 同 send，不包在 act 里：渲染照浏览器里那样由调度器分成几个任务 */
  post(message: unknown): void;
  /** 发一个请求（自动编 id），等它的 result */
  request(message: Record<string, unknown>): Promise<FrameResult>;
}

let nextId = 0;

/** 握手：框架发 hello，宿主交出 init 与端口 */
async function connect(target?: HTMLIFrameElement): Promise<Peer> {
  const iframe = target ?? (await findFrame());
  const posted = postedTo(iframe);
  hello(iframe);
  expect(posted.mock.calls).toHaveLength(1);
  const [init, , [port]] = posted.mock.calls[0];
  const received: FrameHostMessage[] = [];
  const waiting = new Map<number, (result: FrameResult) => void>();
  port.onmessage = ({ data }) => {
    const message = data as FrameHostMessage;
    received.push(message);
    if (message.type === 'result') waiting.get(message.id)?.(message);
  };
  return {
    init,
    received,
    send: message => act(() => port.postMessage(message)),
    post: message => port.postMessage(message),
    request(message) {
      const id = ++nextId;
      const result = new Promise<FrameResult>(resolve => waiting.set(id, resolve));
      act(() => port.postMessage({ ...message, id }));
      return result;
    },
  };
}

/** 发一个不用人操作就会回来的请求，等它的 result */
const ask = (peer: Peer, message: Record<string, unknown>) => act(() => peer.request(message));

const failed = (code: string) => ({ type: 'result', ok: false, error: { code, message: expect.any(String) } });

const gets = (path: string) => restCalls().filter(call => call.method === 'GET' && call.path === path).length;

/**
 * 从现在起数宿主挂上的东西：窗口的 message 监听、管理与会话连接上的处理函数（之前挂上的不算）、主题观察者
 * （建了的减去断开了的）。回取当前计数的函数
 */
function countHandlers(harness: Harness) {
  const messageListeners = new Set<unknown>();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'message') messageListeners.add(listener);
    add(type, listener, options);
  });
  vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
    if (type === 'message') messageListeners.delete(listener);
    remove(type, listener, options);
  });
  let subscriptions = 0;
  const count = <T extends object>(target: T, method: keyof T) => {
    const original = (target[method] as (...args: unknown[]) => () => void).bind(target);
    vi.spyOn(target, method as never).mockImplementation(((...args: unknown[]) => {
      subscriptions += 1;
      const off = original(...args);
      let done = false;
      return () => {
        if (!done) subscriptions -= 1;
        done = true;
        off();
      };
    }) as never);
  };
  count(harness.session, 'on');
  count(harness.session, 'onState');
  count(harness.admin, 'on');
  count(harness.admin, 'onOpen');
  return () => ({
    listeners: messageListeners.size,
    subscriptions,
    observers: observers.created - observers.disconnected,
  });
}
const posts = (path: string) => restCalls().filter(call => call.method === 'POST' && call.path === path);
/** 转发框架请求发出的页面请求：数据源与动作（挂载时取字典不算） */
const pageCalls = () => restCalls().filter(call => /^\/api\/pages\/.*\/(?:data|actions)\//.test(call.path));
const admin = () => FakeWebSocket.at('/admin');
const refresh = () => fireEvent.click(screen.getAllByRole('button', { name: '刷新' })[0]);
const dialog = (name: string) => within(screen.getByRole('dialog', { name }));

describe('挂载与握手', () => {
  it('iframe 只带沙箱常量给的权限、不送 referrer、不带 allow，标题取页面标题；地址是框架地址加片段里的随机数，每次挂载换一个', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    expect(iframe.getAttribute('sandbox')).toBe(FRAME_SANDBOX);
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.hasAttribute('allow')).toBe(false);
    expect(iframe.title).toBe('看板');
    const [src, nonce] = (iframe.getAttribute('src') ?? '').split('#');
    expect(src).toBe(BOARD.frame.src);
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);

    refresh();
    const again = await findFrame();
    expect(again).not.toBe(iframe);
    expect(nonceOf(again)).toMatch(/^[0-9a-f]{32}$/);
    expect(nonceOf(again)).not.toBe(nonce);
  });

  it('握手：来源窗口不对、来源不是 null、nonce 不对、消息不合格都不理；第一个合格的 hello 收到 init 与专用端口，之后的不理', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    const posted = postedTo(iframe);
    const good = helloOf(iframe);
    hello(iframe, good, { source: window });
    hello(iframe, good, { origin: location.origin });
    hello(iframe, { ...good, nonce: 'f'.repeat(32) });
    hello(iframe, { ...good, extra: true });
    hello(iframe, { ...good, protocol: 'one' });
    expect(posted.mock.calls).toEqual([]);

    hello(iframe, good);
    expect(posted.mock.calls).toHaveLength(1);
    const [init, origin, transfer] = posted.mock.calls[0];
    expect(init).toEqual({
      type: 'init',
      protocol: FRAME_PROTOCOL_VERSION,
      experimental: true,
      theme: expect.any(Object),
      languages: ['zh-CN'],
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...TEXTS,
    });
    expect(origin).toBe('*');
    expect(channels).toHaveLength(1);
    expect(transfer).toEqual([channels[0].port2]);

    hello(iframe, good);
    expect(posted.mock.calls).toHaveLength(1);
    expect(channels).toHaveLength(1);
  });

  it('握手完成前 iframe 不可见、区域里是宿主的加载态；交出 init 之后才显示', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    expect(iframe.hasAttribute('data-ready')).toBe(false);
    expect(screen.getByRole('status', { name: '正在加载' })).toBeTruthy();
    await connect(iframe);
    expect(iframe.hasAttribute('data-ready')).toBe(true);
    expect(screen.queryByRole('status', { name: '正在加载' })).toBeNull();
  });

  it('主版本不同：不交端口，卸载框架并写明两边的版本；次版本不同照常握手', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    const posted = postedTo(iframe);
    hello(iframe, { ...helloOf(iframe), protocol: '2.0' });
    expect(posted.mock.calls).toEqual([]);
    expect(frame()).toBeNull();
    expect(screen.getByText(`这个页面用的前端协议是 2.0，界面支持的是 ${FRAME_PROTOCOL_VERSION}`)).toBeTruthy();

    refresh();
    const next = await findFrame();
    const nextPosted = postedTo(next);
    hello(next, { ...helloOf(next), protocol: `${FRAME_PROTOCOL_VERSION.split('.')[0]}.9` });
    expect(nextPosted.mock.calls).toHaveLength(1);
  });

  it('第一次 load 之后 10 秒内没有合格的 hello：显示「页面没有响应」，「重新加载」再挂一次；load 之前不计时，握手之后也不计时', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    vi.useFakeTimers();
    act(() => vi.advanceTimersByTime(60_000));
    expect(frame()).toBe(iframe);
    fireEvent.load(iframe);
    act(() => vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1));
    expect(frame()).toBe(iframe);
    act(() => vi.advanceTimersByTime(1));
    expect(frame()).toBeNull();
    expect(screen.getByText('页面没有响应')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    const next = await findFrame();
    await connect(next);
    fireEvent.load(next);
    act(() => vi.advanceTimersByTime(60_000));
    expect(frame()).toBe(next);
  });

  it('第二次 load：立即卸载，写明离开了宿主给它的地址并记告警；没用助手（没有 hello）的框架同样靠它卸载', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const iframe = await findFrame();
    await connect(iframe);
    fireEvent.load(iframe);
    expect(frame()).toBe(iframe);
    fireEvent.load(iframe);
    expect(frame()).toBeNull();
    expect(screen.getByText('这个页面离开了宿主给它的地址，已停止显示')).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('看板');

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    const next = await findFrame();
    fireEvent.load(next);
    fireEvent.load(next);
    expect(frame()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('leaving：立即卸载，它弹出的宿主对话框一并关掉，记告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    void peer.request({ type: 'open', target: { url: 'https://example.com/' } });
    await screen.findByRole('dialog', { name: '打开外部链接？' });
    peer.send({ type: 'leaving' });
    expect(frame()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('这个页面离开了宿主给它的地址，已停止显示')).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('英文界面：出处、宿主对话框、停止显示的原因与运行中的失败说明按英文；告警是日志，照原文', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app = await renderApp(pagePath(BOARD), {}, boardRest(language(['en'])));
    expect(await screen.findByText('From 看板插件')).toBeTruthy();
    const peer = await connect();
    const opening = peer.request({ type: 'open', target: { url: 'https://example.com/' } });
    fireEvent.click(dialog('Open the external link?').getByRole('button', { name: 'Cancel' }));
    expect(await act(() => opening)).toMatchObject({ error: { code: 'cancelled', message: 'Cancelled by the user' } });

    peer.send({ type: 'leaving' });
    expect(screen.getByText('This page left the address the host gave it and is no longer shown')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(String(warn.mock.calls[0][0])).toContain('这个页面离开了宿主给它的地址');
  });

  it('以 IPv6 字面地址访问时不挂载框架，写明要用主机名或 IPv4 地址访问', async () => {
    jsdom.reconfigure({ url: 'http://[::1]:3000/' });
    try {
      app = await renderApp(pagePath(BOARD), {}, boardRest());
      expect(await screen.findByText('用主机名或 IPv4 地址访问才能显示插件前端')).toBeTruthy();
      expect(frame()).toBeNull();
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });

  it('出处：插件页面在标题栏下、会话面板在标签内容顶上写「来自 <插件显示名>」', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const page = await screen.findByRole('region', { name: '看板' });
    const source = await within(page).findByText('来自 看板插件');
    expect(source.closest('header')).toBeNull();
    expect(source.compareDocumentPosition(await findFrame()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    app.close();

    app = await renderApp(ROSTER_PATH, handlers, rosterRest());
    const tab = within(await screen.findByRole('tabpanel'));
    expect(await tab.findByText('来自 子会话面板')).toBeTruthy();
    expect(await findFrame()).toBeTruthy();
  });
});

describe('界面的语言与插件的字典', () => {
  it('英文界面：init 的语言链与时区与外壳同一份，字典原样转交', async () => {
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({ '/api/i18n/languages': { languages: [], chain: ['en'], timeZone: 'Asia/Tokyo' } }),
    );
    const peer = await connect();
    expect(peer.init).toMatchObject({ languages: ['en'], timeZone: 'Asia/Tokyo', ...TEXTS });
  });

  it('全局语言变了：宿主重挂框架，新的 init 按新的语言', async () => {
    let chain = ['zh-CN'];
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({ '/api/i18n/languages': () => ({ languages: [], chain, timeZone }) }),
    );
    const before = await findFrame();
    expect((await connect(before)).init.languages).toEqual(['zh-CN']);
    chain = ['en'];
    await act(async () => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(frame()).not.toBe(before));
    expect((await connect()).init.languages).toEqual(['en']);
  });

  it('字典没取到：写明没取到，不挂框架；重试期间是加载态、不再写上次的错误，取到后挂上', async () => {
    let failing = true;
    const retried = deferred();
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({
        [textsPath(BOARD)]: async () => {
          if (failing) return Response.json({ error: '服务端出错' }, { status: 500 });
          await retried.promise;
          return TEXTS;
        },
      }),
    );
    expect(await screen.findByText('插件前端的字典没取到')).toBeTruthy();
    expect(frame()).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByRole('status', { name: '正在加载' })).toBeTruthy();
    expect(screen.queryByText('插件前端的字典没取到')).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    retried.resolve();
    expect((await connect()).init).toMatchObject(TEXTS);
  });

  it('字典的回应不是预期的形状：写明没取到与原因，不挂框架；补充里形状不对的条目丢掉，init 里只有合格的', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [textsPath(BOARD)]: { texts: 'x', packs: {} } }));
    expect(await screen.findByText('插件前端的字典没取到')).toBeTruthy();
    expect(screen.getByText('插件前端字典的回应不是预期的形状')).toBeTruthy();
    expect(frame()).toBeNull();
    app.close();

    const [good] = TEXTS.packs.hi;
    const packs = { hi: [null, good, { ...good, text: 5 }, 'x'], other: 'x' };
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [textsPath(BOARD)]: { texts: TEXTS.texts, packs } }));
    expect((await connect()).init.packs).toEqual({ hi: [good], other: [] });
  });

  it('字典还没取回就离开这一页：这次请求作废', async () => {
    app = await renderApp(
      ['/', pagePath(BOARD)],
      {},
      boardRest({ [textsPath(BOARD)]: () => new Promise<never>(() => {}) }),
    );
    await vi.waitFor(() => expect(gets(textsPath(BOARD))).toBe(1));
    app.back();
    await act(async () => {});
    expect(app.where()).toBe('/');
    const reading = vi.mocked(fetch).mock.calls.find(([input]) => input === textsPath(BOARD));
    expect((reading?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
  });

  it('管理连接重连：不重取字典，挂着的框架照旧', async () => {
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({
        [textsPath(BOARD)]: () =>
          gets(textsPath(BOARD)) === 1 ? TEXTS : Response.json({ error: '网络不稳' }, { status: 502 }),
      }),
    );
    const mounted = await findFrame();
    const listed = gets('/api/plugins');
    act(() => admin().drop());
    await reconnectAdmin();
    await vi.waitFor(() => expect(gets('/api/plugins')).toBeGreaterThan(listed));
    expect(gets(textsPath(BOARD))).toBe(1);
    expect(frame()).toBe(mounted);
  });

  it('重新加载与页面重新登记换了地址：重取字典，框架用这一次取回的挂上', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let hi = '你好';
    let pages: PageView[] = [BOARD];
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({
        '/api/pages': () => ({ pages }),
        [textsPath(BOARD)]: () => ({ ...TEXTS, texts: { ...TEXTS.texts, source: { hi } } }),
      }),
    );
    const peer = await connect();
    expect(peer.init.texts?.source).toEqual({ hi: '你好' });
    hi = '你好';
    peer.send({ type: 'leaving' });
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect((await connect()).init.texts?.source).toEqual({ hi: '你好' });

    hi = '早上好';
    pages = [{ ...BOARD, frame: { ...BOARD.frame, src: '/frames/tok-next/index.html' } }];
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(frame()?.getAttribute('src')).toMatch(/^\/frames\/tok-next\//));
    expect((await connect()).init.texts?.source).toEqual({ hi: '早上好' });
  });
});

describe('转发', () => {
  it('数据：带上挂载时的实例、页面与会话面板的会话；数据源名与输入照原样交给服务端，结果回给框架', async () => {
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({ [dataPath(BOARD, 'card', { input: '{"id":"c1"}' })]: data({ id: 'c1', title: '周报' }) }),
    );
    const board = await connect();
    expect(await ask(board, { type: 'data', source: 'cards' })).toMatchObject({
      ok: true,
      value: [{ id: 'c1', title: '周报' }],
    });
    expect(await ask(board, { type: 'data', source: 'card', input: { id: 'c1' } })).toMatchObject({
      ok: true,
      value: { id: 'c1', title: '周报' },
    });
    app.close();

    app = await renderApp(
      ROSTER_PATH,
      handlers,
      rosterRest({ [dataPath(ROSTER, 'tree', { sessionId: 'a', input: '{"depth":2}' })]: data(['b']) }),
    );
    const roster = await connect();
    expect(roster.init.sessionId).toBe('a');
    expect(await ask(roster, { type: 'data', source: 'tree', input: { depth: 2 } })).toMatchObject({
      ok: true,
      value: ['b'],
    });
  });

  it('消息里带实例、页面或会话回 invalid、不发请求；认不出 id 的不合格消息不回', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    for (const extra of [{ instance: 'zz-other' }, { pageKey: 'other' }, { sessionId: 'b' }]) {
      expect(await ask(peer, { type: 'data', source: 'cards', ...extra })).toMatchObject(failed('invalid'));
      expect(await ask(peer, { type: 'action', action: 'archive', ...extra })).toMatchObject(failed('invalid'));
    }
    expect(await ask(peer, { type: 'data', source: 'cards', input: [1] })).toMatchObject(failed('invalid'));
    const count = peer.received.length;
    peer.send({ type: 'nope' });
    peer.send({ type: 'data', id: 'x', source: 'cards' });
    expect(peer.received).toHaveLength(count);
    expect(pageCalls()).toEqual([]);
  });

  it('输入写不成 JSON 时回 invalid：不发请求，也不弹确认框', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    const cyclic: Record<string, unknown> = { id: 'c1' };
    cyclic.self = cyclic;
    expect(await ask(peer, { type: 'data', source: 'cards', input: cyclic })).toMatchObject(failed('invalid'));
    expect(await ask(peer, { type: 'action', action: 'purge', input: { note: 10n } })).toMatchObject(failed('invalid'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(pageCalls()).toEqual([]);
  });

  it('动作：write 不弹 Toast，结果只回框架；请求体只有会话与输入', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [actionPath(BOARD, 'archive')]: { message: '已归档 c1' } }));
    const board = await connect();
    expect(await ask(board, { type: 'action', action: 'archive', input: { id: 'c1' } })).toMatchObject({
      ok: true,
      value: '已归档 c1',
    });
    expect(posts(actionPath(BOARD, 'archive')).map(call => call.body)).toEqual([{ input: { id: 'c1' } }]);
    expect(screen.queryByText('已归档 c1')).toBeNull();
    app.close();

    app = await renderApp(ROSTER_PATH, handlers, rosterRest({ [actionPath(ROSTER, 'mark')]: {} }));
    const roster = await connect();
    expect(await ask(roster, { type: 'action', action: 'mark' })).toMatchObject({ ok: true, value: null });
    expect(posts(actionPath(ROSTER, 'mark')).map(call => call.body)).toEqual([{ sessionId: 'a' }]);
  });

  it('没声明的动作回 not-found、不发请求，原型上的名字也算没声明', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    for (const action of ['explode', 'toString', 'constructor', '__proto__']) {
      expect(await ask(peer, { type: 'action', action })).toMatchObject(failed('not-found'));
    }
    expect(pageCalls()).toEqual([]);
  });

  it('destructive：先出宿主确认框，写出确认文案与这次的输入值，焦点在「取消」；500 毫秒内的点按无效；取消回 cancelled、不发请求；确认后发请求，结果回框架并用 Toast 显示', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [actionPath(BOARD, 'purge')]: { message: '清空了 3 张' } }));
    const peer = await connect();
    const time = clock();
    const input = { list: 'todo', note: '<b>周五</b>前', extra: { a: 1 } };
    const first = peer.request({ type: 'action', action: 'purge', input });
    const box = dialog('清空？');
    expect(box.getByText('清空后不能恢复。')).toBeTruthy();
    expect(box.getByText('列表')).toBeTruthy();
    expect(box.getByText('待办')).toBeTruthy();
    expect(box.getByText('备注')).toBeTruthy();
    expect(box.getByText('<b>周五</b>前')).toBeTruthy();
    expect(box.getByText('extra')).toBeTruthy();
    expect(box.getByText('{"a":1}')).toBeTruthy();
    expect(document.activeElement).toBe(box.getByRole('button', { name: '取消' }));

    time.advance(DIALOG_ARM_MS - 1);
    fireEvent.click(box.getByRole('button', { name: '清空' }));
    expect(screen.getByRole('dialog', { name: '清空？' })).toBeTruthy();
    fireEvent.click(box.getByRole('button', { name: '取消' }));
    expect(await act(() => first)).toMatchObject(failed('cancelled'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts(actionPath(BOARD, 'purge'))).toEqual([]);

    const second = peer.request({ type: 'action', action: 'purge', input });
    time.advance(DIALOG_ARM_MS);
    fireEvent.click(dialog('清空？').getByRole('button', { name: '清空' }));
    expect(await act(() => second)).toMatchObject({ ok: true, value: '清空了 3 张' });
    expect(posts(actionPath(BOARD, 'purge')).map(call => call.body)).toEqual([{ input }]);
    expect(await screen.findByText('清空了 3 张')).toBeTruthy();
  });

  it('500 毫秒从对话框真正打开时算起、按点按发生的时刻判断：渲染被阻塞、点按排队晚到都不算数', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [actionPath(BOARD, 'purge')]: { message: '清空了' } }));
    const peer = await connect();
    const time = clock();
    // 收到请求到对话框打开隔了 400 毫秒
    const show = HTMLDialogElement.prototype.showModal;
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      time.advance(400);
      show.call(this);
    });
    const result = peer.request({ type: 'action', action: 'purge' });
    const opened = performance.now();
    const button = dialog('清空？').getByRole('button', { name: '清空' });
    /** 在 at 时刻点下、处理时已到了第 600 毫秒 */
    const clickAt = (at: number) => {
      time.set(opened + 600);
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      Object.defineProperty(event, 'timeStamp', { value: at });
      fireEvent(button, event);
    };
    clickAt(opened + DIALOG_ARM_MS - 1);
    expect(screen.getByRole('dialog', { name: '清空？' })).toBeTruthy();
    expect(posts(actionPath(BOARD, 'purge'))).toEqual([]);
    clickAt(opened + DIALOG_ARM_MS);
    expect(await act(() => result)).toMatchObject({ ok: true, value: '清空了' });
  });

  it('对话框一出现就点下的不算数：请求像浏览器里那样不经 act 进来，提交与提交之后的副作用是两个任务，点按落在两者之间', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [actionPath(BOARD, 'purge')]: { message: '清空了' } }));
    const peer = await connect();
    clock(100_000);
    // 对话框一打开，就在这一任务结束时送达一次点在「清空」上的点按，发生的时刻就是打开的时刻
    let clicked = false;
    const show = HTMLDialogElement.prototype.showModal;
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      show.call(this);
      const at = performance.now();
      queueMicrotask(() => {
        const button = within(this).queryByRole('button', { name: '清空' });
        if (!button) return;
        clicked = true;
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
        Object.defineProperty(event, 'timeStamp', { value: at });
        fireEvent(button, event);
      });
    });
    peer.post({ type: 'action', action: 'purge', id: 99 });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(clicked).toBe(true);
    expect(posts(actionPath(BOARD, 'purge'))).toEqual([]);
    expect(screen.getByRole('dialog', { name: '清空？' })).toBeTruthy();
  });

  it('destructive 失败：框架收到 failed，Toast 写原因，「查看日志」链到宿主（动作没做成由宿主记告警）', async () => {
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({
        [actionPath(BOARD, 'purge')]: () => Response.json({ error: '列表锁住了' }, { status: 500 }),
        '/api/plugins': {
          plugins: [
            { name: 'zz-board', instanceId: 'zz-board', displayName: '看板插件', state: 'active' },
            { name: 'zz-ui', instanceId: 'zz-ui', displayName: '界面服务', state: 'active', self: true },
          ],
        },
      }),
    );
    const peer = await connect();
    const time = clock();
    const result = peer.request({ type: 'action', action: 'purge' });
    expect(dialog('清空？').getByText('清空后不能恢复。')).toBeTruthy();
    time.advance(DIALOG_ARM_MS);
    fireEvent.click(dialog('清空？').getByRole('button', { name: '清空' }));
    expect(await act(() => result)).toMatchObject({ ok: false, error: { code: 'failed', message: '列表锁住了' } });
    const failed = await screen.findByRole('alert');
    expect(failed.textContent).toContain('清空失败：列表锁住了');
    expect(within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
  });

  it('open 外链：宿主对话框按纯文本写出完整地址，「打开」是在新标签打开的真实链接；500 毫秒内点它无效；点了回空，不调 window.open；取消回 cancelled', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    const time = clock();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    // 链接的默认动作是浏览器打开新标签，jsdom 做不到；在宿主的处理之后拦下
    const followed: boolean[] = [];
    const follow = (event: MouseEvent) => {
      followed.push(!event.defaultPrevented);
      event.preventDefault();
    };
    window.addEventListener('click', follow);
    try {
      const url = 'https://example.com/a b?q=<i>x</i>';
      const href = new URL(url).href;
      const first = peer.request({ type: 'open', target: { url } });
      const box = dialog('打开外部链接？');
      expect(box.getByText(href)).toBeTruthy();
      const link = box.getByRole('link', { name: '打开' });
      expect(link.getAttribute('href')).toBe(href);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(document.activeElement).toBe(box.getByRole('button', { name: '取消' }));

      time.advance(DIALOG_ARM_MS - 1);
      // 外链的确认照旧：这段时间内只是点它无效，按下不被拦
      expect(fireEvent.mouseDown(link)).toBe(true);
      fireEvent.click(link);
      expect(followed).toEqual([false]);
      expect(screen.getByRole('dialog', { name: '打开外部链接？' })).toBeTruthy();
      time.advance(1);
      fireEvent.click(link);
      expect(followed).toEqual([false, true]);
      expect(await act(() => first)).toMatchObject({ ok: true, value: null });
      expect(screen.queryByRole('dialog')).toBeNull();

      const second = peer.request({ type: 'open', target: { url } });
      fireEvent.click(dialog('打开外部链接？').getByRole('button', { name: '取消' }));
      expect(await act(() => second)).toMatchObject(failed('cancelled'));
      expect(open).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('click', follow);
    }
  });

  it('open：与宿主同源的地址回 invalid、不弹框；会话在应用内打开', async () => {
    app = await renderApp(pagePath(BOARD), handlers, boardRest());
    const peer = await connect();
    expect(await ask(peer, { type: 'open', target: { url: `${location.origin}/api/pages` } })).toMatchObject(
      failed('invalid'),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await ask(peer, { type: 'open', target: { session: 'b' } })).toMatchObject({ ok: true, value: null });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/b'));
  });

  it('同一时刻只一个宿主对话框：开着时再请求外链或 destructive 动作回 denied，别的请求照常', async () => {
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const peer = await connect();
    void peer.request({ type: 'open', target: { url: 'https://example.com/' } });
    await screen.findByRole('dialog', { name: '打开外部链接？' });
    expect(await ask(peer, { type: 'open', target: { url: 'https://example.org/' } })).toMatchObject(failed('denied'));
    expect(await ask(peer, { type: 'action', action: 'purge' })).toMatchObject(failed('denied'));
    expect(await ask(peer, { type: 'data', source: 'cards' })).toMatchObject({ ok: true });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('宿主对话框连续被取消 3 次：卸载框架、写明反复弹出确认、记告警；中间确认过一次就重新计数', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app = await renderApp(pagePath(BOARD), {}, boardRest({ [actionPath(BOARD, 'purge')]: {} }));
    const peer = await connect();
    const time = clock();
    const answer = async (button: '取消' | '清空') => {
      const result = peer.request({ type: 'action', action: 'purge' });
      time.advance(DIALOG_ARM_MS);
      fireEvent.click(dialog('清空？').getByRole('button', { name: button }));
      return act(() => result);
    };
    await answer('取消');
    await answer('取消');
    expect(await answer('清空')).toMatchObject({ ok: true });
    await answer('取消');
    await answer('取消');
    expect(frame()).not.toBeNull();
    expect(warn).not.toHaveBeenCalled();

    void peer.request({ type: 'open', target: { url: 'https://example.com/' } });
    fireEvent.click(dialog('打开外部链接？').getByRole('button', { name: '取消' }));
    await vi.waitFor(() => expect(frame()).toBeNull());
    expect(screen.getByText('这个页面反复弹出确认，已停止')).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await findFrame()).toBeTruthy();
  });

  it('HTTP 回应对到错误码：400、414、431 → invalid，404 → not-found，503 与连不上 → unavailable，其余 4xx 与 5xx → failed', async () => {
    const statuses: Record<string, number> = {
      s400: 400,
      s414: 414,
      s431: 431,
      s404: 404,
      s503: 503,
      s413: 413,
      s500: 500,
      s502: 502,
    };
    const routes: FakeRest = Object.fromEntries(
      Object.entries(statuses).map(([source, status]) => [
        dataPath(BOARD, source),
        () => Response.json({ error: `回了 ${status}` }, { status }),
      ]),
    );
    routes[dataPath(BOARD, 'offline')] = () => Promise.reject(new TypeError('Failed to fetch'));
    app = await renderApp(pagePath(BOARD), {}, boardRest(routes));
    const peer = await connect();
    const code = async (source: string) => {
      const result = await ask(peer, { type: 'data', source });
      return result.ok ? 'ok' : result.error;
    };
    expect(await code('s400')).toEqual({ code: 'invalid', message: '回了 400' });
    expect(await code('s414')).toEqual({ code: 'invalid', message: '输入太长' });
    expect(await code('s431')).toEqual({ code: 'invalid', message: '输入太长' });
    expect(await code('s404')).toEqual({ code: 'not-found', message: '回了 404' });
    expect(await code('s503')).toEqual({ code: 'unavailable', message: '回了 503' });
    expect(await code('offline')).toMatchObject({ code: 'unavailable' });
    expect(await code('s413')).toEqual({ code: 'failed', message: '回了 413' });
    expect(await code('s500')).toEqual({ code: 'failed', message: '回了 500' });
    expect(await code('s502')).toEqual({ code: 'failed', message: '回了 502' });
  });

  it('invalidate：按页面、会话与数据源过滤；会话或管理连接重连后各推一次不带 source 的', async () => {
    app = await renderApp(ROSTER_PATH, handlers, rosterRest());
    const peer = await connect();
    const invalidations = () => peer.received.filter(message => message.type === 'invalidate');
    const push = (event: Record<string, unknown>) =>
      act(() => admin().push({ type: 'page.invalidate', instance: ROSTER.instance, pageKey: ROSTER.key, ...event }));
    push({ componentId: 'tree' });
    push({ sessionId: 'b' });
    push({ sessionId: 'a', componentId: 'tree' });
    push({});
    act(() => admin().push({ type: 'page.invalidate', instance: BOARD.instance, pageKey: BOARD.key }));
    act(() => admin().push({ type: 'page.invalidate', instance: ROSTER.instance, pageKey: 'other' }));
    expect(invalidations()).toEqual([
      { type: 'invalidate', source: 'tree' },
      { type: 'invalidate', source: 'tree' },
      { type: 'invalidate' },
    ]);

    act(() => admin().drop());
    act(() => FakeWebSocket.at('/admin').open());
    expect(invalidations().slice(3)).toEqual([{ type: 'invalidate' }]);

    vi.useFakeTimers();
    act(() => server().drop());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await app.reconnect();
    await vi.waitFor(() => expect(invalidations().slice(3)).toEqual([{ type: 'invalidate' }, { type: 'invalidate' }]));
  });

  it('主题：init 带当前主题的深浅与令牌；切换主题（系统换了深浅）后推 theme，没变不推', async () => {
    const viewport = stubViewport(1440, { dark: true });
    const style = document.createElement('style');
    style.textContent = [
      ':root[data-theme="calm-dark"]{color-scheme:dark;--color-bg:#101010;--color-text:#eeeeee}',
      ':root[data-theme="calm-light"]{color-scheme:light;--color-bg:#fafafa;--color-text:#111111}',
    ].join('\n');
    document.head.append(style);
    try {
      app = await renderApp(pagePath(BOARD), {}, boardRest());
      const peer = await connect();
      expect(peer.init.theme.kind).toBe('dark');
      expect(Object.keys(peer.init.theme.tokens).sort()).toEqual([...THEME_TOKENS].sort());
      expect(peer.init.theme.tokens['--color-bg']).toBe('#101010');
      expect(peer.init.theme.tokens['--color-text']).toBe('#eeeeee');

      act(() => viewport.scheme(false));
      await vi.waitFor(() => expect(peer.received.filter(message => message.type === 'theme')).toHaveLength(1));
      const [theme] = peer.received.filter(message => message.type === 'theme');
      expect(theme).toMatchObject({ type: 'theme', kind: 'light', tokens: { '--color-bg': '#fafafa' } });

      act(() => viewport.scheme(false));
      await act(() => Promise.resolve());
      expect(peer.received.filter(message => message.type === 'theme')).toHaveLength(1);
    } finally {
      style.remove();
      delete document.documentElement.dataset.theme;
    }
  });

  it('主题令牌写在根元素的内联样式上时，只改令牌、不碰 data-theme 也推 theme', async () => {
    const root = document.documentElement;
    try {
      app = await renderApp(pagePath(BOARD), {}, boardRest());
      const peer = await connect();
      await act(async () => root.style.setProperty('--color-bg', '#202024'));
      await vi.waitFor(() => expect(peer.received.filter(message => message.type === 'theme')).toHaveLength(1));
      const [theme] = peer.received.filter(message => message.type === 'theme');
      expect(theme).toMatchObject({ type: 'theme', tokens: { '--color-bg': '#202024' } });
    } finally {
      delete root.dataset.theme;
      root.removeAttribute('style');
    }
  });

  it('插件提供的主题：令牌写在根元素的内联样式上，插件改了令牌（主题 id 不变、data-theme 不变）时照样推 theme', async () => {
    const dusk = (bg: string) => ({
      id: 'zz-board/dusk',
      instance: 'zz-board',
      theme: { name: '黄昏', kind: 'dark', colors: { ...BUILTIN_THEMES['calm-dark'].colors, '--color-bg': bg } },
    });
    let themes = [dusk('#201a18')];
    localStorage.setItem(
      'aalis.appearance',
      JSON.stringify({ follow: true, dark: 'plugin:zz-board/dusk', light: 'calm-light' }),
    );
    const root = document.documentElement;
    try {
      app = await renderApp(pagePath(BOARD), {}, boardRest({ '/api/themes': () => ({ themes }) }));
      await vi.waitFor(() => expect(root.style.getPropertyValue('--color-bg')).toBe('#201a18'));
      const peer = await connect();
      expect(peer.init.theme.tokens['--color-bg']).toBe('#201a18');

      themes = [dusk('#2a2220')];
      act(() => admin().push({ type: 'plugins.changed' }));
      await vi.waitFor(() => expect(peer.received.filter(message => message.type === 'theme')).toHaveLength(1));
      expect(root.dataset.theme).toBe('plugin:zz-board/dusk');
      const [theme] = peer.received.filter(message => message.type === 'theme');
      expect(theme).toMatchObject({ type: 'theme', kind: 'dark', tokens: { '--color-bg': '#2a2220' } });
    } finally {
      delete root.dataset.theme;
      root.removeAttribute('style');
    }
  });

  it('页面不在页面表里（插件停用）时卸载框架、显示占位；页面表重取回同一个地址不重挂；重新登记换了地址后重新挂载', async () => {
    let pages: PageView[] = [BOARD];
    app = await renderApp(pagePath(BOARD), {}, boardRest({ '/api/pages': () => ({ pages }) }));
    const iframe = await findFrame();
    await connect(iframe);
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(gets('/api/pages')).toBe(2));
    expect(frame()).toBe(iframe);
    expect(iframe.hasAttribute('data-ready')).toBe(true);

    pages = [];
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await screen.findByText('这个页面所属的插件已停用')).toBeTruthy();
    expect(frame()).toBeNull();

    const moved: FramePageView = { ...BOARD, frame: { ...BOARD.frame, src: '/frames/tok-next/index.html' } };
    pages = [moved];
    act(() => admin().push({ type: 'plugins.changed' }));
    const next = await findFrame();
    expect(next.getAttribute('src')?.split('#')[0]).toBe(moved.frame.src);
  });
});

describe('宿主数据能力', () => {
  const CASES = [
    {
      title: 'sessions.list',
      capability: 'sessions:read',
      message: { type: 'sessions.list', parentId: 'a', archived: true, cursor: '20', limit: 5 },
      method: 'sessions/list',
      params: { parentId: 'a', archived: true, cursor: '20', limit: 5 },
      value: { sessions: SESSIONS },
    },
    {
      title: 'sessions.list（不带参数）',
      capability: 'sessions:read',
      message: { type: 'sessions.list' },
      method: 'sessions/list',
      params: {},
      value: { sessions: SESSIONS },
    },
    {
      title: 'turn.abort',
      capability: 'turn:abort',
      message: { type: 'turn.abort', sessionId: 'b', turnId: 't1' },
      method: 'turn/abort',
      params: { sessionId: 'b', turnId: 't1' },
      value: null,
    },
  ];

  for (const { title, capability, message, method, params, value } of CASES) {
    it(`${title}：申请了 ${capability} 时转发 ${method}，参数逐字对上，sessions.list 的结果不带 groups、archivedGroups 与 workspaces`, async () => {
      app = await renderApp(ROSTER_PATH, handlers, rosterRest());
      const peer = await connect();
      const before = requests(method).length;
      expect(await ask(peer, message)).toEqual({ type: 'result', id: nextId, ok: true, value });
      expect(requests(method).slice(before)).toEqual([params]);
    });

    it(`${title}：没申请 ${capability} 时回 denied、不发请求`, async () => {
      app = await renderApp(pagePath(BOARD), handlers, boardRest());
      const peer = await connect();
      const before = requests(method).length;
      expect(await ask(peer, message)).toMatchObject(failed('denied'));
      expect(requests(method)).toHaveLength(before);
    });
  }

  it('sessions.changed：申请了 sessions:read 的框架挂载起收到（不带 groups 与 workspaces）；没申请的收不到', async () => {
    app = await renderApp(ROSTER_PATH, handlers, rosterRest());
    const roster = await connect();
    const change = { upserts: [summary('c')], removes: ['d'], groups: [group('zz-im')], workspaces: [HOME_WORKSPACE] };
    act(() => server().notify('sessions/changed', change));
    expect(roster.received.filter(message => message.type === 'sessions.changed')).toEqual([
      { type: 'sessions.changed', upserts: change.upserts, removes: change.removes },
    ]);
    app.close();

    app = await renderApp(pagePath(BOARD), handlers, boardRest());
    const board = await connect();
    act(() => server().notify('sessions/changed', change));
    expect(board.received.filter(message => message.type === 'sessions.changed')).toEqual([]);
  });

  it('会话服务不在时回 unavailable；会话协议的 not-found 对到 not-found，参数不合对到 invalid，其余对到 failed', async () => {
    const missing = Object.assign(new Error('没有这个会话'), { code: 'not-found' });
    app = await renderApp(
      ROSTER_PATH,
      { ...handlers, 'sessions/list': undefined, 'turn/abort': undefined },
      rosterRest(),
    );
    const peer = await connect();

    const notFound = peer.request({ type: 'turn.abort', sessionId: 'zz' });
    await vi.waitFor(() => expect(requests('turn/abort')).toHaveLength(1));
    server().fail('turn/abort', missing.message, missing.code);
    expect(await act(() => notFound)).toMatchObject({
      ok: false,
      error: { code: 'not-found', message: '没有这个会话' },
    });

    const invalid = peer.request({ type: 'sessions.list', limit: 5000 });
    await vi.waitFor(() => expect(requests('sessions/list').at(-1)).toEqual({ limit: 5000 }));
    const { id } = server().request('sessions/list');
    act(() => server().push({ jsonrpc: '2.0', id, error: { code: -32602, message: 'limit 太大' } }));
    expect(await act(() => invalid)).toMatchObject({ ok: false, error: { code: 'invalid', message: 'limit 太大' } });

    const broken = peer.request({ type: 'turn.abort', sessionId: 'a' });
    await vi.waitFor(() => expect(requests('turn/abort')).toHaveLength(2));
    act(() =>
      server().push({
        jsonrpc: '2.0',
        id: server().request('turn/abort').id,
        error: { code: -32603, message: '停不下来' },
      }),
    );
    expect(await act(() => broken)).toMatchObject({ ok: false, error: { code: 'failed', message: '停不下来' } });

    act(() => server().drop());
    expect(await ask(peer, { type: 'sessions.list' })).toMatchObject(failed('unavailable'));
    expect(await ask(peer, { type: 'turn.abort', sessionId: 'a' })).toMatchObject(failed('unavailable'));
  });
});

describe('上限与卸载', () => {
  it('在途最多 8 个：第 9 个回 busy，回来一个之后又能发', async () => {
    const gates: Array<() => void> = [];
    app = await renderApp(
      pagePath(BOARD),
      {},
      boardRest({
        [dataPath(BOARD, 'slow')]: () => new Promise(resolve => gates.push(() => resolve(data('慢')))),
      }),
    );
    const peer = await connect();
    const slow = Array.from({ length: MAX_PENDING }, () => peer.request({ type: 'data', source: 'slow' }));
    await vi.waitFor(() => expect(gets(dataPath(BOARD, 'slow'))).toBe(MAX_PENDING));
    expect(await ask(peer, { type: 'data', source: 'cards' })).toMatchObject(failed('busy'));

    gates[0]();
    expect(await act(() => slow[0])).toMatchObject({ ok: true, value: '慢' });
    expect(await ask(peer, { type: 'data', source: 'cards' })).toMatchObject({ ok: true });
    for (const gate of gates.slice(1)) gate();
    await act(() => Promise.all(slow));
  });

  it('每秒最多 200 条：超了卸载框架、写明发了太多消息、记告警，监听与端口回到挂上前；过了一秒重新计', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app = await renderApp(pagePath(BOARD), {}, boardRest());
    const counts = countHandlers(app);
    const baseline = counts();
    const peer = await connect();
    const time = clock();
    for (let i = 0; i < MESSAGES_PER_SECOND; i += 1) peer.send({ type: 'nope' });
    time.advance(1_000);
    for (let i = 0; i < MESSAGES_PER_SECOND; i += 1) peer.send({ type: 'nope' });
    expect(frame()).not.toBeNull();
    time.advance(999);
    peer.send({ type: 'nope' });
    expect(frame()).toBeNull();
    expect(screen.getByText('这个页面发了太多消息，已停止显示')).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(counts()).toEqual(baseline);
    expect(channels.every(channel => channel.port1.closed)).toBe(true);
  });

  it('挂载、卸载 100 次后：窗口消息监听、管理与会话连接上的处理函数、端口、主题观察者与计时器都回到基线', async () => {
    app = await renderApp(ROSTER_PATH, handlers, rosterRest());
    vi.useFakeTimers();
    const counts = countHandlers(app);

    // 一半握手完再卸载，一半在等握手时卸载
    const cycle = async (handshake: boolean) => {
      const iframe = await findFrame();
      fireEvent.load(iframe);
      if (handshake) await connect(iframe);
      refresh();
    };
    await cycle(true);
    const baseline = counts();
    const timers = vi.getTimerCount();
    for (let i = 0; i < 100; i += 1) await cycle(i % 2 === 0);
    expect(counts()).toEqual(baseline);
    // 外壳自己的计时器在这期间可能到点，只核没有多出来的
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
    expect(channels).toHaveLength(51);
    expect(channels.every(channel => channel.port1.closed)).toBe(true);
  });
});
