// @vitest-environment jsdom
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { png } from '../fixtures/file-heads.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { settledFlag } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

const launch = vi.hoisted(() => vi.fn());
vi.mock('../../packages/util-chromium/src/launch.js', async original => ({
  ...(await original<object>()),
  launchChromium: launch,
  closeChromium: async () => {},
}));
const a = 'https://a.invalid/',
  b = 'https://b.invalid/';
const twoInputs = '<input id="a"><input id="b">';
let app: App, panels: PageHost;
/** 按选择器截图时元素的框 */
let elementBox: { width: number; height: number } | null = null;
afterEach(async () => {
  document.body.replaceChildren();
  await app.stop();
  panels.dispose();
});
async function setup(options: Record<string, unknown> = {}, storage = true) {
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const { service, handlers } = recordTools();
  const host = app.bind({ provide, events });
  host.provide.use(tools, service);
  panels = pageHost();
  host.provide.use(webuiServer, panels.service);
  host.provide.use(sessionManager, sessionTableManager([{ id: 's' }, { id: 'child', parentId: 's' }]));
  host.provide.use(network, { publicProxy: async () => 'stub' } as never);
  const attachments = sessionAttachmentsOver(memoryStorage(new Map()));
  if (storage) host.provide.use(sessionAttachments, attachments);
  let url = a,
    open = 0;
  const pressed: string[] = [];
  let focused = '';
  const inputs: Record<string, string> = {};
  const evaluate = vi.fn(async (el: Element, fn: (el: Element, action: string) => void, action: string) =>
    fn(el, action),
  );
  const dispose = vi.fn(async () => {});
  const releaseDocument = vi.fn();
  /** 截图收到的选项 */
  const shots: object[] = [];
  const capture = deferred<boolean>(),
    resume = deferred();
  const close = vi.fn(async () => {
    open--;
  });
  const closeContext = vi.fn(async () => {
    open--;
  });
  // 标题、正文、链接与要输入的元素在隔离环境里取：在这份 document 上照常执行
  Object.defineProperty(document.body, 'innerText', { configurable: true, get: () => `正文 ${url}` });
  const main = {
    isolatedRealm: () => ({
      evaluate: async (fn: (...args: unknown[]) => string, ...args: unknown[]) => {
        document.title = title ?? url;
        return fn(...args);
      },
      evaluateHandle: async () => ({
        $: async (selector: string) => {
          focused = selector;
          const root = document.body.firstElementChild?.shadowRoot ?? document;
          const el = root.querySelector(selector);
          return el && { evaluate: evaluate.bind(null, el), dispose };
        },
        dispose: releaseDocument,
      }),
    }),
  };
  const listeners = new Map<string, (arg?: object) => void>();
  const emit = (event: string, arg?: object) => listeners.get(event)!(arg);
  let title: string | undefined;
  const page = {
    mainFrame: () => main,
    on: (event: string, listener: (arg?: object) => void) => void listeners.set(event, listener),
    off: () => {},
    isClosed: () => false,
    setDefaultTimeout: () => {},
    target: () => ({}),
    goto: async (u: string) => {
      url = u;
    },
    url: () => url,
    async bringToFront() {},
    $: async (selector: string) =>
      document.querySelector(selector) && {
        boundingBox: async () => elementBox,
        screenshot: async (options: object) => {
          shots.push(options);
          return png();
        },
        dispose: async () => {},
      },
    click: async () => {},
    waitForSelector: async () => {
      throw new Error('等待超时');
    },
    keyboard: {
      type: async (char: string) => {
        inputs[focused] = (inputs[focused] ?? '') + char;
        document.activeElement?.dispatchEvent(new Event('input'));
      },
      press: async (k: string) => {
        pressed.push(k);
        if (k === 'Backspace') {
          const el = document.activeElement?.shadowRoot?.activeElement ?? document.activeElement;
          pressed.push(
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.slice(el.selectionStart!, el.selectionEnd!)
              : document.getSelection()!.toString(),
          );
        }
      },
    },
    close,
    browser: () => browser,
    screenshot: async (options: { fullPage: boolean }) => {
      shots.push(options);
      capture.resolve(options.fullPage);
      await resume.promise;
      return png();
    },
  };
  const newPage = vi.fn(async () => {
    open++;
    return { ...page };
  });
  const createBrowserContext = vi.fn(async () => ({ newPage, close: closeContext }));
  const browser = {
    connected: true,
    on: () => {},
    createBrowserContext,
  };
  launch.mockResolvedValue(browser);
  await app.plugins.register(browserPlugin, { executablePath: process.execPath, maxPages: 1, ...options });
  const call = async (name: string, args: Record<string, unknown>, sessionId = 's', signal?: AbortSignal) =>
    JSON.parse(await handlers.get(`browser_${name}`)!(args, toolContext({ sessionId, signal })));
  const { pageId } = await call('navigate', { url: a });
  expect(pageId).toBeTruthy();
  return {
    host,
    attachments,
    pageId,
    call,
    emit,
    pressed,
    inputs,
    evaluate,
    dispose,
    releaseDocument,
    type: (selector: string, text = 'a', id = pageId) => call('type', { pageId: id, selector, clear: false, text }),
    newPage,
    createBrowserContext,
    closeWindow: () => {
      open--;
      emit('close');
    },
    closeContext,
    browser,
    handlers,
    navigate: (to: string) => {
      url = to;
      emit('framenavigated', main);
    },
    load: (text: string) => {
      title = text;
      emit('domcontentloaded');
    },
    shots,
    capture,
    resume,
    close,
    count: () => open,
  };
}
it('网页自行跳转后，页面列表的标题跟着地址换，正文载入后再取一次', async () => {
  const { navigate, load } = await setup();
  expect(await panels.data('browser', 'pages')).toMatchObject([{ url: a, title: a }]);
  navigate(b);
  await vi.waitFor(async () => expect(await panels.data('browser', 'pages')).toMatchObject([{ url: b, title: b }]));
  panels.invalidations.length = 0;
  load('新标题');
  await vi.waitFor(async () => expect(await panels.data('browser', 'pages')).toMatchObject([{ title: '新标题' }]));
  expect(panels.invalidations.length).toBeGreaterThan(1);
});
it('网页自行跳转后，正文来源应是当前地址', async () => {
  const { navigate, call, pageId } = await setup();
  panels.invalidations.length = 0;
  navigate(b);
  expect(panels.invalidations).toContainEqual(expect.objectContaining({ pageKey: 'browser' }));
  expect(await panels.data('browser', 'pages')).toMatchObject([{ url: b }]);
  const { text } = await call('get_text', { pageId });
  expect(text).toContain(`正文 ${b}`);
  expect(text).not.toContain(a);
});
it('网页把自己的地址改得很长：各处只给前 2000 字，工具的结果写明原来多长，「浏览器」页以省略号收尾', async () => {
  const { navigate, call, pageId, resume } = await setup();
  const exact = b.padEnd(2000, 'x');
  const cut = `${exact}... [地址已截断、打不开，共 2000001 字符]`;
  resume.resolve();
  for (const [to, shown, listed] of [
    [exact.padEnd(2_000_001, 'y'), cut, `${exact}…`],
    [exact, exact, exact],
  ]) {
    navigate(to);
    expect(await panels.data('browser', 'pages')).toMatchObject([{ url: listed }]);
    expect(await call('screenshot', { pageId })).toMatchObject({ url: shown });
    expect(await call('click', { pageId, selector: 'a' })).toMatchObject({ url: shown });
    expect(await call('navigate', { pageId, url: to })).toMatchObject({ url: shown });
  }
});
it('导航完成后等选择器超时，读取的正文仍标注跳转地址', async () => {
  const { call, pageId } = await setup();
  expect(await call('navigate', { pageId, url: b, waitFor: 'input' })).toEqual({ error: '等待超时' });
  const { text } = await call('get_text', { pageId });
  expect(text).toContain(`正文 ${b}`);
  expect(text).not.toContain(a);
});
it('SVG 链接的相对地址按网页的地址补全，补不出的原样给', async () => {
  const { call, pageId } = await setup();
  document.head.innerHTML = '<base href="https://a.invalid/dir/">';
  onTestFinished(() => document.head.replaceChildren());
  const hrefs = ['next?q=1', '/top', '#part', 'https://b.invalid/x', 'data:,ok', 'http://['];
  document.body.innerHTML = hrefs.map(href => `<svg><a href="${href}"/></svg>`).join('');
  const { links } = await call('get_links', { pageId });
  expect(JSON.parse(links.split('\n---\n')[1]).map((link: { href: string }) => link.href)).toEqual([
    'https://a.invalid/dir/next?q=1',
    'https://a.invalid/top',
    'https://a.invalid/dir/#part',
    'https://b.invalid/x',
    'data:,ok',
    'http://[',
  ]);
});
it('读取 SVG 的两种链接属性，同一元素优先使用 href', async () => {
  const { call, pageId } = await setup();
  document.body.innerHTML =
    '<svg><a xlink:href="/first"><text>一</text></a><a href="/second" xlink:href="/other">二</a></svg>';
  const { links } = await call('get_links', { pageId });
  expect(JSON.parse(links.split('\n---\n')[1])).toEqual([
    { text: '一', href: new URL('/first', document.baseURI).href },
    { text: '二', href: new URL('/second', document.baseURI).href },
  ]);
});
it('SVG 链接按 XLink 命名空间认，前缀写什么都一样；没有地址的不列，也不占上限', async () => {
  const { call, pageId } = await setup();
  document.body.innerHTML =
    '<a>无</a><a xlink:href="/html">无</a><svg><a>无</a><a>一</a><a href="/2">二</a></svg><a href="">三</a>';
  const xlink = 'http://www.w3.org/1999/xlink';
  document.querySelectorAll('svg a')[1].setAttributeNS(xlink, 'xl:href', '/1');
  const list = async (limit: number) => {
    const { links } = await call('get_links', { pageId, limit });
    return JSON.parse(links.split('\n---\n')[1]).map((link: { href: string }) => link.href);
  };
  const [first, second] = ['/1', '/2'].map(path => new URL(path, document.baseURI).href);
  expect(await list(50)).toEqual([first, second, document.baseURI]);
  expect(await list(1)).toEqual([first]);
});
it('截图超时换代后关掉迟到的页面，只登记新浏览器的页面', async () => {
  const { call, pageId, newPage, resume, close, browser } = await setup({ maxPages: 2, defaultTimeout: 20 });
  const created = newPage.getMockImplementation()!;
  const started = deferred(),
    finish = deferred();
  newPage.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return created();
  });
  const late = call('navigate', { url: a }, 'other');
  await started.promise;
  try {
    expect((await call('screenshot', { pageId })).error).toContain('截图超过');
    launch.mockResolvedValueOnce({ ...browser });
    const fresh = await call('navigate', { url: b }, 'other');
    expect(fresh.pageId).toBeTruthy();
    finish.resolve();
    expect(await late).toHaveProperty('error');
    expect(close).toHaveBeenCalledOnce();
    expect(await panels.data('browser', 'pages')).toMatchObject([{ url: b }]);
  } finally {
    finish.resolve();
    resume.resolve();
  }
});
it('页面含 SVG 链接仍可读出普通链接', async () => {
  const { call, pageId, navigate } = await setup();
  navigate(b);
  document.body.innerHTML = '<a href="https://a.invalid/">文字</a><svg><a href="https://link.invalid/">矢量</a></svg>';
  Object.defineProperty(document.querySelector('a')!, 'innerText', { value: '文字' });
  const result = await call('get_links', { pageId });
  expect(result.links).toContain(a);
  expect(result.links).toContain(b);
  expect(result.links).toContain('"href":"https://link.invalid/"');
  expect(result.links).toContain('"text":"矢量"');
});
it.each([
  ['s', 's'],
  ['child', 's'],
  ['child', 'child'],
])('会话 %s 截图期间删除 %s，迟到的截图不写附件', async (caller, deleted) => {
  const { host, call, attachments, pageId, capture, resume } = await setup();
  const shot = call('screenshot', { pageId }, caller);
  await capture.promise;
  await host.events.use.emit('session:deleted', deleted);
  resume.resolve();
  expect(await shot).toEqual({ error: '会话已删除' });
  expect(await attachments.list(caller)).toEqual([]);
});
it('显式关页还没完成，另一会话开页也不能超出 maxPages', async () => {
  const { call, pageId, close, count } = await setup();
  const resume = deferred(),
    entered = deferred();
  const finish = close.getMockImplementation()!;
  close.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    await finish();
  });
  const closing = call('close_page', { pageId });
  await entered.promise;
  const opening = call('navigate', { url: b }, 'other');
  await new Promise(resolve => setImmediate(resolve));
  const simultaneous = count();
  resume.resolve();
  await Promise.all([closing, opening]);
  expect(simultaneous).toBe(1);
  expect(await call('navigate', { url: b }, 'other')).toHaveProperty('pageId');
});
it('窗口自行关闭后释放名额，不再接受原页面的操作', async () => {
  const { closeWindow, call, pageId } = await setup();
  closeWindow();
  expect(await call('get_text', { pageId })).toHaveProperty('error');
  expect(await call('navigate', { url: b })).toHaveProperty('pageId');
});

it('建上下文期间会话被删除且创建失败，其他会话仍能用该名额开页', async () => {
  const { call, pageId, host, createBrowserContext } = await setup();
  await call('close_page', { pageId });
  createBrowserContext.mockImplementationOnce(async () => {
    await new Promise(resolve => setImmediate(resolve));
    await host.events.use.emit('session:deleted', 'other');
    throw new Error('无法创建上下文');
  });
  expect(await call('navigate', { url: b }, 'other')).toHaveProperty('error');
  expect(await call('navigate', { url: a })).toHaveProperty('pageId');
});

it.each(['other', 's'])('建上下文时删除 %s，只有仍在的会话可以请求开页', async deleted => {
  const { call, pageId, host, createBrowserContext, newPage } = await setup();
  await call('close_page', { pageId });
  const create = createBrowserContext.getMockImplementation()!;
  createBrowserContext.mockImplementationOnce(async () => {
    await new Promise(resolve => setImmediate(resolve));
    await host.events.use.emit('session:deleted', deleted);
    return create();
  });
  const result = await call('navigate', { url: b }, 'other');
  expect(result).toHaveProperty(deleted === 'other' ? 'error' : 'pageId');
  expect(newPage).toHaveBeenCalledTimes(deleted === 'other' ? 1 : 2);
});

it('文本在补充平面汉字中间达到长度上限，结果仍应为合法 Unicode', async () => {
  const { navigate, call, pageId } = await setup({ maxContentLength: 4 });
  navigate('𠀀字');
  const { text } = await call('get_text', { pageId });
  expect(text).toContain('正文 𠀀\n... [内容已截断，共 5 字符]');
  expect(text.isWellFormed()).toBe(true);
});

it('标题和链接文字按码点保留完整的边界字符', async () => {
  const { call, pageId } = await setup();
  const prefix = a.padEnd(299, 'x');
  expect((await call('navigate', { pageId, url: `${prefix}𠀀字` })).title).toBe(`${prefix}𠀀`);
  const link = document.createElement('a');
  link.href = b;
  link.innerText = `${'x'.repeat(99)}𠀀字`;
  document.body.append(link);
  const list = async () => (await call('get_links', { pageId })).links;
  expect(await list()).toContain(`"text":"${'x'.repeat(99)}𠀀... [文字已截断]"`);
  link.innerText = `${'x'.repeat(99)}𠀀`;
  expect(await list()).toContain(`"text":"${'x'.repeat(99)}𠀀"`);
});
it('链接没列全的写明一共几个有地址的，列全的不写', async () => {
  const { call, pageId } = await setup();
  document.body.innerHTML = `<a>无</a>${'<svg><a href="/x"/></svg>'.repeat(3)}`;
  expect(await call('get_links', { pageId, limit: 2 })).toHaveProperty('total', 3);
  expect(await call('get_links', { pageId, limit: 0 })).toHaveProperty('total', 3);
  expect(await call('get_links', { pageId, limit: 3 })).not.toHaveProperty('total');
});
it('链接数量上限最多 1000，超过的报错', async () => {
  const { call, pageId } = await setup();
  document.body.innerHTML = '<svg><a href="/x"/></svg>'.repeat(1001);
  const { links } = await call('get_links', { pageId, limit: 1000 });
  expect(JSON.parse(links.split('\n---\n')[1])).toHaveLength(1000);
  expect(await call('get_links', { pageId, limit: 1001 })).toEqual({ error: '链接数量上限须为 0 到 1000 的整数' });
});
it.each([true, false])('截图返回捕获时的地址和图片，仅存入附件时带引用，服务在场 %s', async storage => {
  const { handlers, pageId, navigate, resume } = await setup({}, storage);
  navigate(b);
  resume.resolve();
  const screenshot = handlers.get('browser_screenshot')!;
  const result = (await screenshot(
    { pageId, fullPage: false },
    toolContext({ sessionId: 's', acceptsImages: true }),
  )) as unknown as { content: string; images: string[] };
  const meta = JSON.parse(result.content);
  expect(meta).toMatchObject({ url: b, ok: true, size: png().length });
  expect(!!meta.ref).toBe(storage);
  expect(meta.note).toContain(storage ? '图已随结果附上' : '截图落盘失败');
  expect(result.images).toEqual([`data:image/png;base64,${Buffer.from(png()).toString('base64')}`]);
  const text = JSON.parse(await screenshot({ pageId }, toolContext({ sessionId: 's' })));
  if (storage) expect(text).toMatchObject({ ok: true, url: b, ref: meta.ref });
  else expect(text).toEqual({ error: '截图落盘失败，且调用方接不住图片' });
});
describe('截图任一边最多 8000 像素、一共最多 1600 万', () => {
  const clip = { x: 0, y: 0, width: 1280, height: 8000 };
  const warnings = [expect.stringMatching(/1280×8001 .*1280×8000 /)];

  it.each([
    ['正好到上限的照整页截', true, 8000, { fullPage: true }, undefined],
    ['超过的只截左上一块，写明原来多大、截了多大', true, 8001, { clip }, warnings],
    ['只截视口的不管整页多长', false, 8001, { fullPage: false }, undefined],
  ])('整页：%s', async (_label, fullPage, scrollHeight, options, warnings) => {
    const { call, pageId, resume, shots } = await setup();
    Object.defineProperty(document, 'documentElement', {
      configurable: true,
      value: { scrollWidth: 1280, scrollHeight },
    });
    onTestFinished(() => void Reflect.deleteProperty(document, 'documentElement'));
    resume.resolve();
    const shot = await call('screenshot', { pageId, fullPage });
    expect(shots).toEqual([{ ...options, encoding: 'binary' }]);
    expect(shot.ok).toBe(true);
    expect(shot.warnings).toEqual(warnings);
  });

  it.each([
    ['正好到上限的整个截', { width: 1280, height: 8000 }, {}, undefined],
    ['超过的只截左上一块', { width: 1280, height: 8001 }, { clip }, warnings],
    [
      '太宽的只截左边',
      { width: 9000, height: 9.5 },
      { clip: { ...clip, width: 8000, height: 9.5 } },
      [expect.any(String)],
    ],
    [
      '两边都不到 8000、一共超过的',
      { width: 4000, height: 4001 },
      { clip: { ...clip, width: 4000, height: 4000 } },
      [expect.any(String)],
    ],
    ['看不见的交给 puppeteer 报错', null, {}, undefined],
  ])('按元素：%s', async (_label, box, options, warnings) => {
    const { call, pageId, shots } = await setup();
    document.body.innerHTML = '<p></p>';
    elementBox = box;
    const shot = await call('screenshot', { pageId, selector: 'p' });
    expect(shots).toEqual([{ ...options, encoding: 'binary' }]);
    expect(shot.warnings).toEqual(warnings);
  });
});
it.each([false, true])('删除会话后上下文关闭完成才释放页数名额，删除发生在开页途中 %s', async openingPage => {
  const { call, pageId, host, closeContext, count, newPage } = await setup();
  const release = deferred();
  const finish = closeContext.getMockImplementation()!;
  closeContext.mockImplementationOnce(async () => {
    await release.promise;
    await finish();
  });
  const remove = () => host.events.use.emit('session:deleted', 's');
  if (openingPage) {
    await call('close_page', { pageId });
    const create = newPage.getMockImplementation()!;
    newPage.mockImplementationOnce(async () => {
      const page = await create();
      await remove();
      return page;
    });
    expect(await call('navigate', { url: a })).toHaveProperty('error');
  } else await remove();
  const opening = call('navigate', { url: b }, 'other');
  await new Promise(resolve => setImmediate(resolve));
  const during = count();
  release.resolve();
  await opening;
  await closeContext.mock.results[0].value;
  expect(during).toBe(1);
  expect(await call('navigate', { url: b }, 'other')).toHaveProperty('pageId');
});

it('删除没有浏览器上下文的其他会话时不告警，截图和布尔提交选项照常生效', async () => {
  const { call, pageId, host, capture, resume, pressed } = await setup();
  const shot = call('screenshot', { pageId });
  expect(await capture.promise).toBe(false);
  const warn = vi.spyOn(app.logger, 'warn');
  await host.events.use.emit('session:deleted', 'other');
  expect(warn).not.toHaveBeenCalled();
  resume.resolve();
  expect(await shot).toHaveProperty('ref');
  document.body.innerHTML = '<input>';
  expect(await call('type', { pageId, text: 'text', selector: 'input', clear: false, submit: true })).toMatchObject({
    ok: true,
  });
  expect(pressed).toEqual(['Enter']);
});
it('内容恰好达到码点上限时不标为截断', async () => {
  const { call, pageId, navigate } = await setup({ maxContentLength: 4 });
  navigate('𠀀');
  const { text } = await call('get_text', { pageId });
  expect(text).toContain('正文 𠀀');
  expect(text).not.toContain('已截断');
});

it('同一页并发输入的每个字都进指定的字段', async () => {
  const { type, inputs } = await setup();
  document.body.innerHTML = twoInputs;
  expect(await Promise.all([type('#a', 'xy'), type('#b', '12')])).toEqual([{ ok: true }, { ok: true }]);
  expect(inputs).toEqual({ '#a': 'xy', '#b': '12' });
});
it('同页导航等待读取完成，正文保留读取时的地址', async () => {
  const { pageId, call } = await setup();
  const [read] = await Promise.all([call('get_text', { pageId }), call('navigate', { pageId, url: b })]);
  expect(read.text).toContain(a);
  expect(read.text).not.toContain(b);
});
it('截图只阻塞本页，排队期间页面关闭就不再输入', async () => {
  const { pageId, call, inputs, capture, resume, type } = await setup({ maxPages: 2 });
  const shot = call('screenshot', { pageId });
  await capture.promise;
  document.body.innerHTML = twoInputs;
  const queued = type('#a');
  const other = await call('navigate', { url: b });
  expect(await type('#b', 'a', other.pageId)).toEqual({ ok: true });
  await call('close_page', { pageId });
  resume.resolve();
  await shot;
  expect(await queued).toHaveProperty('error');
  expect(inputs).toEqual({ '#b': 'a' });
});

it('读取元素优先用可见文字，SVG 取文本内容，缺失时才报未找到', async () => {
  const { call, pageId } = await setup();
  document.body.innerHTML = '<svg><text>销售额</text><g/></svg><p>隐藏</p>';
  Object.assign(document.querySelector('p')!, { innerText: '可见' });
  const read = async (selector: string) => (await call('get_text', { pageId, selector })).text;
  expect(await read('text')).toContain('销售额');
  expect(await read('p')).toContain('可见');
  expect(await read('g')).not.toContain('未找到元素');
  expect(await call('get_text', { pageId, selector: '#missing' })).toEqual({ error: '未找到元素：#missing' });
  document.body.innerHTML = '<svg><text id="missing">未找到元素：#missing</text></svg>';
  expect(await read('#missing')).toContain('未找到元素：#missing');
});

it.each([
  ['<input value="原文">', '原文', '新'],
  ['<textarea>一\n二\n三</textarea>', '一\n二\n三', ''],
  ['<div contenteditable tabindex="0">甲<b>乙</b></div>', '甲乙', '新'],
])('清空 %s 时先全选再退格，随后逐字输入', async (html, original, text) => {
  const { call, pageId, pressed, inputs } = await setup();
  document.body.innerHTML = html;
  const el = document.body.firstElementChild!;
  Object.defineProperty(el, 'isContentEditable', { value: el.hasAttribute('contenteditable') });
  expect(await call('type', { pageId, selector: el.localName, text })).toEqual({ ok: true });
  expect(document.activeElement).toBe(el);
  expect(pressed).toEqual(['Backspace', original]);
  expect(inputs[el.localName] ?? '').toBe(text);
});

it('选中不可编辑的元素时不向页面发键', async () => {
  const { call, pageId, pressed, inputs } = await setup();
  document.body.innerHTML = '<div tabindex="0">正文</div><svg tabindex="0"></svg>';
  for (const selector of ['div', 'svg'])
    expect(await call('type', { pageId, selector, text: '新' })).toEqual({ error: '目标元素不可编辑' });
  expect(document.activeElement).not.toBe(document.querySelector('svg'));
  expect(pressed).toEqual([]);
  expect(inputs).toEqual({});
});

it.each([true, false])('清空选项为 %s 时，禁用、只读或焦点被移走都不发任何键', async clear => {
  const { pageId, call, pressed, inputs } = await setup();
  document.body.innerHTML = `
    <input id="previous"><input disabled><textarea readonly></textarea>
    <fieldset disabled><input></fieldset><input id="redirect">
  `;
  const previous = document.querySelector<HTMLInputElement>('#previous')!;
  document.querySelector('#redirect')!.addEventListener('focus', () => previous.focus());
  for (const selector of ['input[disabled]', 'textarea', 'fieldset input', '#redirect']) {
    previous.focus();
    const result = await call('type', { pageId, selector, clear, text: '样本', submit: true });
    expect({ result, pressed, inputs }, selector).toEqual({
      result: { error: selector === '#redirect' ? '目标元素未获得焦点' : '目标元素不可编辑' },
      pressed: [],
      inputs: {},
    });
  }
});

it('目标聚焦期间调用被中止，首字也不发送', async () => {
  const { pageId, call, inputs } = await setup();
  const stop = new AbortController();
  const input = document.body.appendChild(document.createElement('input'));
  input.addEventListener('focus', () => stop.abort());
  await call('type', { pageId, selector: 'input', text: '甲', clear: false }, 's', stop.signal);
  expect(document.activeElement).toBe(input);
  expect(inputs).toEqual({});
});

it('只提交不输入文字时也先聚焦指定输入框', async () => {
  const { pageId, call, pressed } = await setup();
  document.body.innerHTML = '<input>';
  expect(await call('type', { pageId, selector: 'input', text: '', clear: false, submit: true })).toEqual({ ok: true });
  expect(document.activeElement).toBe(document.querySelector('input'));
  expect(pressed).toEqual(['Enter']);
});

it('按回车提交后，等它引出的请求有了应答再交回', async () => {
  const { pageId, call, emit, pressed } = await setup();
  document.body.innerHTML = '<input>';
  const submitting = call('type', { pageId, selector: 'input', text: '', clear: false, submit: true });
  const done = settledFlag(submitting);
  await vi.waitFor(() => expect(pressed).toEqual(['Enter']));
  const request = { resourceType: () => 'document' };
  emit('request', request);
  await new Promise(resolve => setTimeout(resolve, 800));
  expect(done()).toBe(false);
  emit('response', { request: () => request });
  expect(await submitting).toEqual({ ok: true });
});

it('影子树中的输入框按所在根节点确认焦点', async () => {
  const { pageId, call, inputs, pressed } = await setup();
  const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
  root.innerHTML = '<input value="原文">';
  expect(await call('type', { pageId, selector: 'input', text: '新' })).toEqual({ ok: true });
  expect(root.activeElement).toBe(root.firstElementChild);
  expect(pressed).toEqual(['Backspace', '原文']);
  expect(inputs.input).toBe('新');
});

it.each(['甲', '甲乙'])('输入「%s」期间焦点移走时，余下的字和回车都不发送', async text => {
  const { pageId, call, inputs, pressed } = await setup();
  document.body.innerHTML = twoInputs;
  document.getElementById('a')!.addEventListener('input', () => document.getElementById('b')!.focus());
  expect(await call('type', { pageId, selector: '#a', text, clear: false, submit: true })).toHaveProperty('error');
  expect(inputs).toEqual({ '#a': '甲' });
  expect(pressed).toEqual([]);
});

it('输入框不存在时返回选择器，不向页面发键', async () => {
  const { type, inputs, pressed } = await setup();
  expect(await type('#missing')).toEqual({ error: '未找到元素：#missing' });
  expect(inputs).toEqual({});
  expect(pressed).toEqual([]);
});

it('选择器和焦点一起移到另一个输入框时，停止输入和提交', async () => {
  const { pageId, call, inputs, pressed, dispose, releaseDocument } = await setup();
  document.body.innerHTML = twoInputs;
  const first = document.getElementById('a')!;
  const next = document.getElementById('b')!;
  first.className = 'target';
  first.addEventListener('input', () => {
    first.className = '';
    next.className = 'target';
    next.focus();
  });
  expect(await call('type', { pageId, selector: '.target', text: 'ab', clear: false, submit: true })).toEqual({
    error: '目标元素未获得焦点',
  });
  expect(inputs).toEqual({ '.target': 'a' });
  expect(pressed).toEqual([]);
  expect(dispose).toHaveBeenCalledOnce();
  expect(releaseDocument).toHaveBeenCalledOnce();
});

it('文字和数字输入框在选择器不再匹配时仍向原框输入', async () => {
  const { type, inputs } = await setup();
  for (const kind of ['text', 'search', 'tel', 'url', 'email', 'password', 'number']) {
    document.body.innerHTML = `<input type="${kind}" class="${kind}">`;
    const input = document.body.firstElementChild!;
    input.addEventListener('input', () => input.removeAttribute('class'));
    expect(await type(`.${kind}`, '12')).toEqual({ ok: true });
    expect(inputs[`.${kind}`]).toBe('12');
  }
});

it.each([
  'button',
  'submit',
  'reset',
  'image',
  'checkbox',
  'radio',
  'file',
  'color',
  'range',
  'hidden',
])('类型为 %s 的输入控件不接受退格、文字或回车', async type => {
  const { pageId, call, inputs, pressed } = await setup();
  document.body.innerHTML = `<input type="${type}">`;
  for (const clear of [false, true]) {
    expect(await call('type', { pageId, selector: 'input', text: 'ab', clear, submit: true })).toEqual({
      error: '目标元素不可编辑',
    });
  }
  expect(inputs).toEqual({});
  expect(pressed).toEqual([]);
});

it('输入途中控件变成提交按钮时停止发键', async () => {
  const { pageId, call, inputs, pressed } = await setup();
  const input = document.body.appendChild(document.createElement('input'));
  input.addEventListener('input', () => {
    input.type = 'submit';
  });
  expect(await call('type', { pageId, selector: 'input', text: 'ab', clear: false, submit: true })).toEqual({
    error: '目标元素不可编辑',
  });
  expect(inputs).toEqual({ input: 'a' });
  expect(pressed).toEqual([]);
});

it('回车前核对焦点时中止，回执只列已发出的操作', async () => {
  const { pageId, call, inputs, pressed, evaluate } = await setup();
  const stop = new AbortController();
  const input = document.body.appendChild(document.createElement('input'));
  evaluate.mockImplementation(async (el, fn, action) => {
    fn(el, action);
    if (inputs.input === 'ab') stop.abort();
  });
  const args = { pageId, selector: 'input', text: 'ab', clear: false, submit: true };
  const result = await call('type', args, 's', stop.signal);
  expect(document.activeElement).toBe(input);
  expect(inputs).toEqual({ input: 'ab' });
  expect(pressed).toEqual([]);
  expect(result.steps).toEqual(['bringToFront', '$', 'type']);
});

it('首字输入时中止，工具释放目标且不再向页面核对焦点', async () => {
  const { pageId, call, inputs, evaluate, dispose } = await setup();
  const stop = new AbortController();
  const input = document.body.appendChild(document.createElement('input'));
  input.addEventListener('input', () => stop.abort());
  await call('type', { pageId, selector: 'input', text: 'ab', clear: false }, 's', stop.signal);
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  expect(evaluate).toHaveBeenCalledOnce();
  expect(inputs).toEqual({ input: 'a' });
});
