import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ToolCallContext, type ToolExecutionResult, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import type { Browser } from '../../packages/util-chromium/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 被压到后台的页面上的操作（真 Chromium + 本机 http 服务）：
// 无头 Chrome 的后台页不执行渲染，puppeteer 的点击、默认先清空的输入与按选择器截图都要等元素进入视口，
// 在后台页上会一直阻塞。页面自己开窗（window.open、target=_blank）会把原页压到后台；插件的多个页面
// 若同在一个窗口里，也会互相压到后台。
// 每次工具调用都与时限赛跑：阻塞时以超时失败，而不是让测试一直等下去。
//
// 不外发：浏览器的连接全部经网络服务的本机代理（直连出口，只放行公网地址，本机 http 服务所在的 127.0.0.1 设为不判地址的
// 主机），代理的域名解析由 DNS 替身作答、一律失败，只有当另一个站点用的 localhost 解析到 127.0.0.1；Chrome 自己解析的主机
// 另映射到本机没有服务的端口。
// ════════════════════════════════════════════════════════════

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string | ToolExecutionResult>;

/** 真的浏览器，启动时记下：看它开着哪些窗口 */
const chrome = vi.hoisted((): { browser?: Browser } => ({}));
const { lookup } = vi.hoisted(() => ({
  lookup: async (host: string) => {
    if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  },
}));
vi.mock('node:dns/promises', () => ({ lookup }));

vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', async importOriginal => {
  type Launch = (options?: { args?: string[] } & Record<string, unknown>) => Promise<Browser>;
  const actual = await importOriginal<{ launch: Launch; default: Record<string, unknown> }>();
  const launch: Launch = async options => {
    chrome.browser = await actual.launch({
      ...options,
      args: [...(options?.args ?? []), '--host-resolver-rules=MAP * 127.0.0.1:1, EXCLUDE 127.0.0.1'],
    });
    return chrome.browser;
  };
  return { ...actual, default: { ...actual.default, launch }, launch };
});

const PAGE = `<!doctype html><title>zz-page</title><body>
<button id="plain" onclick="document.title = 'zz-clicked'">plain</button>
<button id="noopener" onclick="window.open('/landing', '_blank', 'noopener')">noopener</button>
<a id="blank" href="/landing" target="_blank">blank</a>
<button id="nested" onclick="const w = window.open(''); w.open('/ping')">nested</button>
<button id="slow" onclick="window.open('/slow')">slow</button>
<button id="touched" onclick="const w = window.open('/slow'); w.document.title = 'zz-loading'">touched</button>
<button id="hang" onclick="window.open('/hang').eval('setInterval(() => fetch(\\'/beat\\'), 100)')">hang</button>
<button id="empty" onclick="window.open('/empty')">empty</button>
<a id="file" href="/file" target="_blank">file</a>
<button id="spam" onclick="setInterval(() => window.open('/ping'), 20)">spam</button>
<button id="hostile" onclick="for (const name of ['focus', 'matches', 'getRootNode']) HTMLElement.prototype[name] = () => { throw 'x'.repeat(1e6); }">hostile</button>
<button id="value" onclick="document.title = document.querySelector('#input').value">value</button>
<button id="csv" onclick="document.querySelector('#blank').href = 'data:text/csv,' + 'x'.repeat(3e6)">csv</button>
<button id="long" onclick="String.prototype.slice = () => 'x'.repeat(1e6); document.title = '𠮷'.repeat(1e6)">long</button>
<input id="input" value="zz-old">
</body>`;

/** 链接配了预加载规则的网页，按下链接时开始 */
const preloading = (kind: string) => `<!doctype html><title>zz-${kind}</title><a id="next" href="/next">next</a>
<script type="speculationrules">{"${kind}":[{"where":{"href_matches":"/next"},"eagerness":"conservative"}]}</script>`;

/** 别的几个网址 */
const PAGES: Record<string, string> = {
  '/landing': '<title>zz-landing</title>landing',
  '/prerender': preloading('prerender'),
  '/prefetch': preloading('prefetch'),
  '/svg': `<!doctype html><title>zz-svg</title><a>none</a><svg viewBox="0 0 90 90"><a><text y="20">none</text></a>
<a xlink:href="/old"><text y="40">old</text></a><a href="/new" xlink:href="/other"><text y="60">new</text></a></svg><a href="/landing">html</a>`,
  // 网页自己与它嵌的另一个站点的网页各有一个请求一直不应答
  '/pending': `<!doctype html><title>zz-pending</title><button id="plain" onclick="document.title = 'zz-clicked'">plain</button>
<button id="drop" onclick="document.querySelector('iframe').remove()">drop</button><a id="leave">leave</a><iframe></iframe>
<script>fetch('/hang'); const other = 'http://localhost:' + location.port;
document.querySelector('#leave').href = other + '/'; document.querySelector('iframe').src = other + '/hanging';</script>`,
  '/long': '<!doctype html><title>zz-long</title><body style="margin:0;height:20000px">long</body>',
  '/hanging': "<script>fetch('/hang')</script>",
  // 一个控制字符在消息里写成六个，这一条约 2.8 亿字节
  '/flood': `<!doctype html><title>zz-flood</title><script>console.log('\\u0001'.repeat(4.6e7))</script>`,
};

/**
 * 单次工具调用的时限：覆盖首次调用里的浏览器冷启动（懒启动 Chrome 与本机代理）与点击后最多 5 秒的网络空闲等待，
 * 阻塞时仍远早于用例的 60 秒时限暴露
 */
const CALL_LIMIT_MS = 20_000;

/** 浏览器替网页预加载的请求 */
const preloads: string[] = [];
/** 新窗口载入的 /ping 每 100 毫秒访问一次 /beat：这是最近一次到达的时刻 */
let lastBeat = 0;

let server: Server;
let origin: string;
let app: App;
const handlers: Record<string, Handler> = {};

beforeAll(async () => {
  const ping = "<script>setInterval(() => fetch('/beat'), 100)</script>";
  server = createServer((req, res) => {
    if (req.headers['sec-purpose']) preloads.push(req.url!);
    // 一直不应答的、没有内容的、交给下载的、4 秒后才应答的
    if (req.url === '/hang') return;
    if (req.url === '/empty') return void res.writeHead(204).end();
    if (req.url === '/file') return void res.writeHead(200, { 'content-disposition': 'attachment' }).end('zz-file');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/slow') return void setTimeout(() => res.end(ping), 4000);
    if (req.url === '/beat') lastBeat = Date.now();
    if (req.url === '/ping') return res.end(ping);
    res.end(PAGES[req.url ?? ''] ?? PAGE);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide });
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: Handler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app, { policy: { trustedHosts: ['127.0.0.1', 'localhost'] } });
  await app.plugins.register(browserPlugin, { headless: true, defaultTimeout: 15_000 });
  await pluginsSettled(app);
}, 60_000);

afterAll(async () => {
  await app.stop();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}, 30_000);

/** 调一个工具并与时限赛跑，返回解析后的结果；超时直接抛错 */
async function call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${tool} 超过 ${CALL_LIMIT_MS}ms 未返回`)), CALL_LIMIT_MS);
  });
  try {
    const out = await Promise.race([handlers[tool](args, toolContext({ sessionId: 's', acceptsImages: true })), limit]);
    return JSON.parse(typeof out === 'string' ? out : out.content);
  } finally {
    clearTimeout(timer);
  }
}

/** 这条用例开过的页面，结束时关掉 */
const pagesOpened: string[] = [];
afterEach(async () => {
  for (const pageId of pagesOpened.splice(0)) await call('browser_close_page', { pageId });
});
async function openPage(path = '/'): Promise<string> {
  const out = await call('browser_navigate', { url: `${origin}${path}` });
  if (out.error) throw new Error(`打开页面失败: ${out.error}`);
  pagesOpened.push(out.pageId as string);
  return out.pageId as string;
}

/** 直接问浏览器：开着哪些窗口。没有网址的窗口 puppeteer 不列 */
async function windows(): Promise<string[]> {
  const cdp = await chrome.browser!.target().createCDPSession();
  const { targetInfos } = await cdp.send('Target.getTargets');
  await cdp.detach();
  return targetInfos
    .filter(target => target.type === 'page')
    .map(target => target.targetId)
    .sort();
}

/** 浏览器在 run 期间开出几个窗口 */
async function openedDuring(run: () => Promise<unknown>): Promise<number> {
  const cdp = await chrome.browser!.target().createCDPSession();
  let opened = 0;
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  cdp.on('Target.targetCreated', ({ targetInfo }) => {
    if (targetInfo.type === 'page') opened++;
  });
  await run();
  await cdp.detach();
  return opened;
}

/** 新窗口里的脚本不再发请求 */
const quiet = () => vi.waitFor(() => expect(Date.now() - lastBeat).toBeGreaterThan(1000), { timeout: 5000 });

describe('网页开出的窗口不留着', () => {
  it.each([
    '#slow',
    '#touched',
    '#hang',
    '#empty',
    '#file',
  ])('%s：新窗口的网址迟迟不应答，或应答的是 204、下载：不等它载入就关掉，原页面照常可用', async selector => {
    const pageId = await openPage();
    const before = await windows();
    const opened = await openedDuring(() => call('browser_click', { pageId, selector }));
    expect(opened).toBeGreaterThan(0);
    await vi.waitFor(async () => expect(await windows()).toEqual(before), { timeout: 3000 });
    await quiet();
    expect(await call('browser_click', { pageId, selector: '#plain' })).toMatchObject({ title: 'zz-clicked' });
  }, 60_000);

  it('网页不停开窗：同时开的两页都留着；开窗的页面关掉之后，它开的窗口一个都不留（多轮）', async () => {
    for (let round = 0; round < 6; round++) {
      const pageId = await openPage();
      const before = await windows();
      const click = call('browser_click', { pageId, selector: '#spam' }).catch(() => {});
      const pages = await Promise.all([openPage(), openPage()]);
      expect(await call('browser_close_page', { pageId })).toEqual({ ok: true });
      await click;
      // 少了开窗的那一个，多了同时开的两个
      await vi.waitFor(async () => expect(await windows()).toHaveLength(before.length + 1), { timeout: 10_000 });
      await quiet();
      for (const id of pages) {
        expect(await call('browser_get_text', { pageId: id })).toHaveProperty('text');
        expect(await call('browser_close_page', { pageId: id })).toEqual({ ok: true });
      }
    }
  }, 180_000);
});

describe('网页给链接配了预加载规则', () => {
  it.each([
    'prerender',
    'prefetch',
  ])('%s：不预加载，点进去照常载入，不等满网络空闲的 5 秒，结果里的网址是新的', async kind => {
    const pageId = await openPage(`/${kind}`);
    const from = Date.now();
    await call('browser_click', { pageId, selector: '#next' });
    expect(Date.now() - from).toBeLessThan(4500);
    expect(await call('browser_get_text', { pageId })).toMatchObject({
      text: expect.stringContaining(`${origin}/next`),
    });
    expect(preloads).toEqual([]);
  }, 60_000);
});

describe('页面上留下没应答的请求', () => {
  it.each([
    ['#leave', '换到另一个站点'],
    ['#drop', '拿掉嵌着的另一个站点的网页'],
  ])('%s：%s之后，每次点击不等满网络空闲的 5 秒', async selector => {
    const pageId = await openPage('/pending');
    await call('browser_click', { pageId, selector });
    const from = Date.now();
    expect(await call('browser_click', { pageId, selector: '#plain' })).toMatchObject({ title: 'zz-clicked' });
    expect(Date.now() - from).toBeLessThan(4500);
  }, 60_000);
});

describe('很长的网页', () => {
  it.each([[{ fullPage: true }], [{ selector: 'body' }]])('按 %o 截图：只截左上一块，写明原来多大', async args => {
    const pageId = await openPage('/long');
    const context = toolContext({ sessionId: 's', acceptsImages: true });
    const shot = (await handlers.browser_screenshot({ pageId, ...args }, context)) as ToolExecutionResult;
    const png = Buffer.from(shot.images![0].split(',')[1], 'base64');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 8000]);
    expect(JSON.parse(shot.content).warnings).toEqual([expect.stringMatching(/1280×20000 .*1280×8000 /)]);
  }, 60_000);
});

describe('网页改写了内建', () => {
  it('输入照常，核对的是选中的元素本身，网页抛的错不进结果', async () => {
    const pageId = await openPage();
    await call('browser_click', { pageId, selector: '#hostile' });
    expect(await call('browser_type', { pageId, selector: '#input', text: 'zz-new' })).toEqual({ ok: true });
    expect(await call('browser_click', { pageId, selector: '#value' })).toMatchObject({ title: 'zz-new' });
    expect(await call('browser_type', { pageId, selector: '#plain', text: 'x' })).toEqual({
      error: '目标元素不可编辑',
    });
  }, 60_000);

  it('链接的地址有几百万字：只交前 2000 字、写明原来多长', async () => {
    const pageId = await openPage();
    await call('browser_click', { pageId, selector: '#csv' });
    const links = String((await call('browser_get_links', { pageId })).links);
    expect(links).toContain('[地址已截断、打不开，共 3000014 字符]');
    expect(links.length).toBeLessThan(10_000);
  }, 60_000);
});

describe('SVG 链接', () => {
  it('只写了 xlink:href 的也取得到，两样都写的取 href，相对地址补全；没有地址的不列、不占上限', async () => {
    const pageId = await openPage('/svg');
    const list = async (limit: number) =>
      JSON.parse(String((await call('browser_get_links', { pageId, limit })).links).split('\n---\n')[1]);
    const svg = [
      { text: 'old', href: `${origin}/old` },
      { text: 'new', href: `${origin}/new` },
    ];
    expect(await list(50)).toEqual([...svg, { text: 'html', href: `${origin}/landing` }]);
    expect(await list(1)).toEqual(svg.slice(0, 1));
  }, 60_000);
});

describe('网页往控制台输出一条超过 256 MiB 的内容', () => {
  it('强杀这个浏览器，这次导航报错，宿主照常：再开页就启动新的', async () => {
    await openPage();
    const flooded = chrome.browser!;
    expect(await call('browser_navigate', { url: `${origin}/flood` })).toHaveProperty('error');
    await vi.waitFor(() => expect(flooded.process()?.signalCode).toBe('SIGKILL'), { timeout: 5000 });

    const pageId = await openPage();
    expect(chrome.browser).not.toBe(flooded);
    expect(await call('browser_click', { pageId, selector: '#plain' })).toMatchObject({ title: 'zz-clicked' });
  }, 60_000);
});

describe('页面被压到后台后的操作按时返回', () => {
  it('页面用 window.open(noopener) 开出新窗口后，再点原页面', async () => {
    const pageId = await openPage();
    expect((await call('browser_click', { pageId, selector: '#noopener' })).ok).toBe(true);
    const out = await call('browser_click', { pageId, selector: '#plain' });
    expect(out).toMatchObject({ ok: true, title: 'zz-clicked' });
  }, 60_000);

  it('点 target=_blank 链接开出新标签页后，再点原页面', async () => {
    const pageId = await openPage();
    expect((await call('browser_click', { pageId, selector: '#blank' })).ok).toBe(true);
    const out = await call('browser_click', { pageId, selector: '#plain' });
    expect(out).toMatchObject({ ok: true, title: 'zz-clicked' });
  }, 60_000);

  it('页面自己开出新窗口后，对原页面做默认先清空的输入、按选择器截图', async () => {
    const pageId = await openPage();
    expect((await call('browser_click', { pageId, selector: '#noopener' })).ok).toBe(true);
    expect(await call('browser_type', { pageId, selector: '#input', text: 'zz-new' })).toEqual({ ok: true });
    expect((await call('browser_click', { pageId, selector: '#noopener' })).ok).toBe(true);
    expect(await call('browser_screenshot', { pageId, selector: '#plain' })).toMatchObject({ ok: true });
  }, 60_000);

  it('新窗口再开出的窗口也关掉：它里面的脚本不再发请求', async () => {
    const pageId = await openPage();
    expect((await call('browser_click', { pageId, selector: '#nested' })).ok).toBe(true);
    await vi.waitFor(() => expect(Date.now() - lastBeat).toBeGreaterThan(1000), { timeout: 10_000 });
    expect(await call('browser_click', { pageId, selector: '#plain' })).toMatchObject({
      ok: true,
      title: 'zz-clicked',
    });
  }, 60_000);

  it('网页改写了内建、给出超长标题：标题照旧按码点截到 300 字', async () => {
    const pageId = await openPage();
    expect(await call('browser_click', { pageId, selector: '#long' })).toMatchObject({ title: '𠮷'.repeat(300) });
  }, 60_000);

  it('两页上的点击并发，多轮都按时返回', async () => {
    const first = await openPage();
    const second = await openPage();
    for (let round = 0; round < 4; round++) {
      const results = await Promise.all([
        call('browser_click', { pageId: first, selector: '#plain' }),
        call('browser_click', { pageId: second, selector: '#plain' }),
        call('browser_click', { pageId: first, selector: '#plain' }),
      ]);
      expect(results.map(r => r.ok)).toEqual([true, true, true]);
    }
  }, 120_000);
});
