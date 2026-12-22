import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import puppeteer from '../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 要靠 puppeteer 自己的行为才守得住的两件事：
// - 网页开出的新窗口，连同新窗口再开的，都随即关掉：哪一层的新窗口 puppeteer 会报、什么时候报，由它自己定；
// - 标题与正文在网页的隔离环境里截断之后才交回宿主：宿主从连接上收到多长，网页改写 String、Array 等内建影响不到。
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

class FakeChrome {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  /** 收到关闭命令的窗口，按先后 */
  closed: string[] = [];
  /** 求值交回宿主的字符串，最长的有多长 */
  longestReply = 0;
  document: Record<string, unknown> = { title: '标题', body: { innerText: '正文' }, querySelector: () => null };
  /** 网页改写内建：在网页自己的环境里先执行 */
  tamper = '';
  private windows = 0;
  private isolatedName = '';
  private sessions = new Map<string, { target: string; attachPage?: () => void }>();

  close() {}
  private emit(message: object) {
    setImmediate(() => this.onmessage?.(JSON.stringify(message)));
  }

  /** 开一个窗口：标签页目标下面挂页面目标；openerId 是开它的窗口，没有的是宿主开的 */
  open(openerId?: string): string {
    const id = `T${++this.windows}`;
    const info = {
      attached: true,
      url: 'about:blank',
      title: '',
      browserContextId: 'CTX',
      canAccessOpener: !!openerId,
    };
    const attached = (sessionId: string, targetInfo: object, parent?: string) =>
      this.emit({
        sessionId: parent,
        method: 'Target.attachedToTarget',
        params: { sessionId, targetInfo, waitingForDebugger: false },
      });
    this.sessions.set(`tab-${id}`, {
      target: `tab-${id}`,
      attachPage: () => {
        this.sessions.set(`page-${id}`, { target: id });
        attached(`page-${id}`, { ...info, targetId: id, type: 'page', openerId }, `tab-${id}`);
      },
    });
    attached(`tab-${id}`, { ...info, targetId: `tab-${id}`, type: 'tab' });
    return id;
  }

  private evaluate(params: {
    functionDeclaration: string;
    executionContextId: number;
    arguments: { value: unknown }[];
  }) {
    const world = createContext({ document: this.document });
    if (params.executionContextId === PAGE_WORLD) runInContext(this.tamper, world);
    try {
      const fn = runInContext(`(${params.functionDeclaration}\n)`, world) as (...args: unknown[]) => unknown;
      const value = fn(...params.arguments.map(arg => arg.value));
      if (typeof value === 'string') this.longestReply = Math.max(this.longestReply, value.length);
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
    switch (method) {
      case 'Browser.getVersion':
        return reply({ product: 'Chrome/1', userAgent: 'x', protocolVersion: '1.3', revision: '', jsVersion: '' });
      case 'Target.getBrowserContexts':
        return reply({ browserContextIds: [] });
      case 'Target.createBrowserContext':
        return reply({ browserContextId: 'CTX' });
      case 'Target.createTarget':
        return reply({ targetId: this.open() });
      case 'Target.setAutoAttach':
        reply();
        return session?.attachPage?.();
      case 'Target.closeTarget': {
        const closing = params.targetId as string;
        this.closed.push(closing);
        reply({ success: true });
        const detached = (child: string, childTarget: string, parent?: string) =>
          this.emit({
            sessionId: parent,
            method: 'Target.detachedFromTarget',
            params: { sessionId: child, targetId: childTarget },
          });
        detached(`page-${closing}`, closing, `tab-${closing}`);
        return detached(`tab-${closing}`, `tab-${closing}`);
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
  const chrome = new FakeChrome();
  launch.mockImplementation(() => puppeteer.connect({ transport: chrome as never, protocolTimeout: 20_000 }));
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const { service, handlers } = recordTools();
  const host = app.bind({ provide });
  host.provide.use(tools, service);
  panels = pageHost();
  host.provide.use(webuiServer, panels.service);
  host.provide.use(network, { publicProxy: async () => 'stub' } as never);
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, maxPages: 2, ...config });
  await vi.waitFor(() => expect(handlers.has('browser_navigate')).toBe(true));
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String(await handlers.get(name)!(args, toolContext({ sessionId: 's' })))) as Record<string, unknown>;
  return { chrome, call };
}

describe('网页开出的新窗口', () => {
  it('新窗口再开出的窗口也随即关掉，开它们的页面照常可用、不占页数', async () => {
    const { chrome, call } = await setup();
    const opener = await call('browser_navigate', { url: URL });
    // 网页里：const w = window.open(''); w.open('').open('')，同一拍里开出三层
    const first = chrome.open('T1');
    const second = chrome.open(first);
    const third = chrome.open(second);
    await vi.waitFor(() => expect([...chrome.closed].sort()).toEqual([first, second, third]));
    expect(await call('browser_get_text', { pageId: opener.pageId })).toMatchObject({
      text: expect.stringContaining('正文'),
    });
    // 上限是 2：新窗口不占页数，再开一页不关掉最早的那一页；宿主自己开的页面不当成新窗口关
    expect(await call('browser_navigate', { url: URL })).not.toHaveProperty('closedPageId');
    expect(await panels.data('browser', 'pages')).toHaveLength(2);
    expect(chrome.closed).toHaveLength(3);
  });
});

describe('标题与正文在网页里截断', () => {
  /** 网页把截断要用到的内建改成交回几百万字 */
  const TAMPER = `
    const huge = 'x'.repeat(5_000_000);
    Array.from = () => [huge];
    Array.prototype.slice = function () { return [huge]; };
    String.prototype.slice = String.prototype.substring = () => huge;
    String.prototype[Symbol.iterator] = function* () { yield huge; };
  `;

  it('网页给出几百万字、改写了内建，宿主收到的仍只有截断后的；按码点截，正文写明总长', async () => {
    const { chrome, call } = await setup({ maxContentLength: 1000 });
    chrome.tamper = TAMPER;
    // 每个「𠮷」是一个码点、两个码元；头上的「a」让码元位置与码点错开
    const long = `a${'𠮷'.repeat(2_000_000)}`;
    chrome.document = { title: long, body: { innerText: long }, querySelector: () => ({ textContent: long }) };
    const cut = `a${'𠮷'.repeat(999)}\n... [内容已截断，共 2000001 字符]`;

    const opened = await call('browser_navigate', { url: URL });
    expect(opened).toMatchObject({ title: `a${'𠮷'.repeat(299)}`, text: expect.stringContaining(cut) });
    const { pageId } = opened;
    expect(await call('browser_get_text', { pageId })).toMatchObject({ text: expect.stringContaining(cut) });
    expect(await call('browser_get_text', { pageId, selector: 'svg' })).toMatchObject({
      text: expect.stringContaining(cut),
    });
    expect(chrome.longestReply).toBe(cut.length);
  });

  it('码元数超过上限、码点数没超过的正文原样交回；没有正文、找不到元素照旧交回空文本与报错', async () => {
    const { chrome, call } = await setup({ maxContentLength: 1000 });
    const text = '𠮷'.repeat(1000);
    chrome.document = { title: text, body: { innerText: text }, querySelector: () => null };
    const { pageId, ...opened } = await call('browser_navigate', { url: URL });
    expect(opened.title).toBe('𠮷'.repeat(300));
    expect(opened.text).toContain(text);
    expect(opened.text).not.toContain('内容已截断');
    expect(await call('browser_get_text', { pageId, selector: '#none' })).toMatchObject({
      error: expect.stringContaining('未找到元素：#none'),
    });
    chrome.document = { title: '', body: null, querySelector: () => null };
    expect(await call('browser_get_text', { pageId })).not.toHaveProperty('error');
  });
});
