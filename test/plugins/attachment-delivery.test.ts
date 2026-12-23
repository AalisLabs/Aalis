import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import reader from '../../packages/plugin-file-reader/src/index.js';
import sender from '../../packages/plugin-image-sender/src/index.js';
import browser from '../../packages/plugin-tool-browser/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { textPdf } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { pageHost } from '../fixtures/page-host.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callWithin } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

const newPage = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock('@aalis/util-chromium', async importOriginal => ({
  ...(await importOriginal<typeof import('../../packages/util-chromium/src/index.js')>()),
  launchChromium: async () => ({
    connected: true,
    on() {},
    close: async () => {},
    process: () => null,
    createBrowserContext: async () => ({ newPage, close: async () => {} }),
  }),
}));
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  newPage.mockReset();
});
const url = 'https://example.invalid/';
/** 页面的隔离环境：标题、正文与链接经 evaluate 取，要输入的元素从 document 的句柄上取 */
const isolated = (evaluate: (...args: never[]) => Promise<unknown>, element?: object) => () => ({
  isolatedRealm: () => ({
    evaluate,
    evaluateHandle: async () => ({ $: async () => element, dispose: async () => {} }),
  }),
});
const page = () => ({
  setDefaultTimeout() {},
  target: () => ({}),
  on() {},
  off() {},
  isClosed: () => false,
  goto: async () => {},
  url: () => url,
  mainFrame: isolated(async () => 'page'),
  close: vi.fn(async () => {}),
  bringToFront: async () => {},
  screenshot: async () => new Uint8Array([1]),
});
async function setup(plugin: typeof reader | typeof sender | typeof browser, afterWrite?: () => Promise<void>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks });
  const pages = pageHost();
  if (plugin === browser) host.provide.use(webuiServer, pages.service);
  const store = memoryStorage(new Map());
  store.readFileRange = async (uri, start, end) => ((await store.readFile(uri)) as Buffer).subarray(start, end);
  const attachments = sessionAttachmentsOver(store);
  const landed: string[] = [];
  host.provide.use(storage, store);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(sessionAttachments, {
    ...attachments,
    write: async (...args) => {
      const uri = await attachments.write(...args);
      landed.push(uri);
      await afterWrite?.();
      return uri;
    },
  });
  host.provide.use(network, { publicProxy: async () => 'http://proxy.invalid' } as never);
  const handlers = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  host.provide.use(tools, {
    register(t: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(t.definition.function.name, t);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  const outgoing: string[] = [];
  host.events.use.on('outbound:message', msg => {
    outgoing.push(msg.attachments?.[0]?.data ?? '');
    msg.delivery = Promise.resolve({ ok: true });
  });
  if (plugin === browser)
    await app.plugins.register(browser, { maxPages: 1, defaultTimeout: 0, executablePath: process.execPath });
  else if (plugin === reader) await app.plugins.register(reader, {});
  else await app.plugins.register(sender, {});
  await pluginsSettled(app);
  const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const spec = handlers.get(name);
    if (!spec) throw new Error(name);
    return callWithin(2000, spec, args, { sessionId: 's', platform: 'p', signal });
  };
  const upload = async (data: string, signal: AbortSignal) => {
    const message: IncomingMessage = {
      sessionId: 's',
      platform: 'p',
      content: '文件',
      attachments: [{ kind: 'file', name: 'note.txt', data }],
    };
    await host.hooks.use.run('agent:input:before', { message, signal }, async () => {});
    return message;
  };
  return { handlers, call, upload, outgoing, attachments, landed, pages };
}
it('开页途中停止后，未完成的开页仍占名额', async () => {
  const { call } = await setup(browser);
  const started = deferred<void>(),
    late = deferred<ReturnType<typeof page>>();
  newPage
    .mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    })
    .mockResolvedValueOnce(page());
  const ac = new AbortController();
  const first = call('browser_navigate', { url }, ac.signal);
  await Promise.race([started.promise, first]);
  ac.abort();
  await first;
  const second = await call('browser_navigate', { url });
  const delayed = page();
  late.resolve(delayed);
  expect({ calls: newPage.mock.calls.length, second: second.error }).toEqual({
    calls: 1,
    second: expect.stringContaining('上限'),
  });
  await new Promise(resolve => setImmediate(resolve));
  expect(delayed.close).toHaveBeenCalledOnce();
  expect(await call('browser_navigate', { url })).toHaveProperty('pageId');
});
it('截图写附件时停下应立即交回已发出的步骤', async () => {
  const started = deferred<void>(),
    gate = deferred<void>();
  const { call } = await setup(browser, async () => {
    started.resolve();
    await gate.promise;
  });
  newPage.mockResolvedValueOnce(page());
  const { pageId } = await call('browser_navigate', { url });
  expect(pageId).toBeTruthy();
  const ac = new AbortController();
  let done = false;
  const shot = call('browser_screenshot', { pageId }, ac.signal).then(r => {
    done = true;
    return r;
  });
  await Promise.race([started.promise, shot]);
  ac.abort(new Error('停下'));
  await new Promise(resolve => setImmediate(resolve));
  const immediate = done;
  gate.resolve();
  const result = await shot;
  expect(result.pageClosed).toBe(true);
  expect({ immediate, stopped: result.stopped, steps: result.steps }).toEqual({
    immediate: true,
    stopped: '停下',
    steps: ['bringToFront', 'screenshot'],
  });
});
it('导航等待与按元素截图应释放元素句柄', async () => {
  const { call } = await setup(browser);
  const dispose = vi.fn(async () => {});
  const el = { dispose, boundingBox: async () => null, screenshot: page().screenshot };
  newPage.mockResolvedValueOnce({ ...page(), waitForSelector: async () => el, $: async () => el });
  const { pageId } = await call('browser_navigate', { url, waitFor: 'div' });
  expect((await call('browser_screenshot', { pageId, selector: 'div' })).ok).toBe(true);
  expect(dispose).toHaveBeenCalledTimes(2);
});
it('PDF 已经落盘，解析被停下时下游也应拿到引用', async () => {
  const ac = new AbortController();
  const { upload, landed } = await setup(reader, async () => ac.abort());
  const msg = await upload(`data:application/pdf;base64,${textPdf(['sample']).toString('base64')}`, ac.signal);
  expect(landed).toHaveLength(1);
  expect(msg.attachments?.[0].data).toBe(landed[0]);
  expect(msg._attachmentDescriptions?.[0]).toBeUndefined();
});
it('已停下的输入不再落盘和描述文件', async () => {
  const { upload, landed } = await setup(reader);
  const msg = await upload('data:text/plain;base64,QQ==', AbortSignal.abort());
  expect({ landed: landed.length, described: !!msg._attachmentDescriptions?.[0] }).toEqual({
    landed: 0,
    described: false,
  });
});
it('坏掉的 base64 不能当作有效上传', async () => {
  const { upload, landed } = await setup(reader);
  await upload('data:text/plain;base64,QQ!!', new AbortController().signal);
  expect(landed).toHaveLength(0);
});
it('来源冲突或去掉空白后没有有效来源时给出同一错误且不发消息', async () => {
  const { call, outgoing } = await setup(sender);
  for (const source of [{ url, path: 'sample.txt' }, { url: '  ' }]) {
    expect(await call('send_attachment', { kind: 'file', ...source })).toEqual({
      error: '必须提供 url / ref / path 之一',
    });
  }
  expect(outgoing).toEqual([]);
});
it('会话内附件的元数据文件本身不是附件', async () => {
  const { call, outgoing, attachments } = await setup(sender);
  const uri = await attachments.write(
    's',
    { kind: 'file', name: 'sample.txt', bytes: Buffer.from('A') },
    { from: 'p' },
  );
  const ref = `${uri}.json`;
  expect(await attachments.get(ref)).toBeUndefined();
  expect(await call('send_attachment', { kind: 'file', ref })).toMatchObject({ error: '找不到会话附件' });
  expect(outgoing).toEqual([]);
  await call('send_attachment', { kind: 'file', ref: uri });
  expect(outgoing).toEqual([uri]);
});
it('点击和提交表单后分别刷新页面信息', async () => {
  const { call } = await setup(browser);
  let current = url;
  newPage.mockResolvedValueOnce({
    ...page(),
    mainFrame: isolated(async () => (current === url ? '首页' : '表单'), {
      evaluate: async () => {},
      dispose: async () => {},
    }),
    url: () => current,
    click: async () => {
      current = `${url}form`;
    },
    keyboard: {
      type: async () => {},
      press: async (key: string) => {
        if (key === 'Enter') current = `${url}results`;
      },
    },
  });
  const { pageId, title } = await call('browser_navigate', { url });
  expect(title).toBe('首页');
  expect(await call('browser_click', { pageId, selector: 'a' })).toMatchObject({ url: `${url}form`, title: '表单' });
  expect((await call('browser_type', { pageId, selector: 'input', text: 'sample', submit: true })).ok).toBe(true);
  const shot = await call('browser_screenshot', { pageId });
  expect(shot.url).toBe(`${url}results`);
});
it('用户手动关闭窗口后页面编号失效，页面列表随即刷新', async () => {
  const { call, pages } = await setup(browser);
  const listeners = new Map<string, () => void>();
  newPage.mockResolvedValueOnce({ ...page(), on: (name: string, cb: () => void) => listeners.set(name, cb) });
  const { pageId } = await call('browser_navigate', { url });
  expect(pageId).toBeTruthy();
  const before = pages.invalidations.length;
  listeners.get('close')?.();
  expect(pages.invalidations).toHaveLength(before + 1);
  expect(await call('browser_close_page', { pageId })).toHaveProperty('error');
});
it('链接上限为零不应返回链接', async () => {
  const { call, handlers } = await setup(browser);
  expect(handlers.get('browser_get_links')!.definition.function.parameters.properties.limit).toMatchObject({
    type: 'integer',
  });
  class Anchor {
    innerText = '样本链接';
    href = url;
    hasAttribute = () => true;
  }
  vi.stubGlobal('HTMLAnchorElement', Anchor);
  vi.stubGlobal('document', { querySelectorAll: () => [new Anchor()], title: '', body: { innerText: '' } });
  try {
    const evaluate = async (fn: (n?: number) => unknown, n?: number) => fn(n);
    newPage.mockResolvedValueOnce({ ...page(), mainFrame: isolated(evaluate) });
    const { pageId } = await call('browser_navigate', { url });
    expect(pageId).toBeTruthy();
    const result = await call('browser_get_links', { pageId, limit: 0 });
    expect(result.links).toBeDefined();
    expect(String(result.links)).not.toContain('样本链接');
    expect(String((await call('browser_get_links', { pageId, limit: 1 })).links)).toContain('样本链接');
    expect(await call('browser_get_links', { pageId, limit: -1 })).toHaveProperty('error');
  } finally {
    vi.unstubAllGlobals();
  }
});
it('清空输入栏后提交空串，不能提交原来的值', async () => {
  const { call } = await setup(browser);
  let value = '原值',
    selected = false,
    submitted: string | undefined;
  newPage.mockResolvedValueOnce({
    ...page(),
    mainFrame: isolated(async () => 'page', {
      evaluate: async (_fn: unknown, action: string) => {
        selected = action === 'selectAll';
      },
      dispose: async () => {},
    }),
    keyboard: {
      type: async (char: string) => {
        value = selected ? char : value + char;
        selected = false;
      },
      press: async (key: string) => {
        if (key === 'Enter') submitted = value;
        if (key === 'Backspace' && selected) value = '';
      },
    },
  });
  const { pageId } = await call('browser_navigate', { url });
  expect((await call('browser_type', { pageId, selector: 'input', text: '', clear: true, submit: true })).ok).toBe(
    true,
  );
  expect(submitted).toBe('');
});
it('已经停下的调用在首个页面动作之前不应关闭现有页面', async () => {
  const { call } = await setup(browser);
  const active = page();
  newPage.mockResolvedValueOnce(active);
  const { pageId } = await call('browser_navigate', { url });
  expect(pageId).toBeTruthy();
  expect(await call('browser_get_text', { pageId }, AbortSignal.abort())).toHaveProperty('error');
  expect(active.close).not.toHaveBeenCalled();
});
it('已完成的渲染步骤在释放后没有未清的超时计时器', async () => {
  const { OfflineRenderer } = await import('../../packages/util-chromium/src/engine.js');
  const renderer = new OfflineRenderer({ sandbox: true, logger: silentLogger() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (let i = 0; i < 100; i++) {
      // biome-ignore lint/complexity/useLiteralKeys: 只测私有计时方法，不启动浏览器
      await renderer['withTimeout'](Promise.resolve(i), 'frame');
    }
    await renderer.dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('关闭现有页面失败时不报告成功，页面仍从表里移除', async () => {
  const { call } = await setup(browser);
  const active = page();
  active.close.mockRejectedValueOnce(new Error('窗口已断开'));
  newPage.mockResolvedValueOnce(active);
  const { pageId } = await call('browser_navigate', { url });
  expect(await call('browser_close_page', { pageId })).toMatchObject({ error: '窗口已断开' });
  expect(await call('browser_get_text', { pageId })).toHaveProperty('error');
});
it('找不到截图目标时不产生附件，截图抛错也释放元素', async () => {
  const { call, landed } = await setup(browser);
  const dispose = vi.fn(),
    get = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        dispose,
        boundingBox: async () => null,
        screenshot: async () => {
          throw new Error('目标已移除');
        },
      });
  newPage.mockResolvedValueOnce({ ...page(), $: get });
  const { pageId } = await call('browser_navigate', { url });
  const shoot = () => call('browser_screenshot', { pageId, selector: 'div' });
  expect((await shoot()).error).toMatch(/未找到元素/);
  expect((await shoot()).error).toContain('目标已移除');
  expect(dispose).toHaveBeenCalledOnce();
  expect(landed).toEqual([]);
});

it('有效文本落盘后描述包含完整正文', async () => {
  const { upload } = await setup(reader);
  const msg = await upload('data:text/plain;base64,c2FtcGxl', new AbortController().signal);
  expect(msg._attachmentDescriptions?.[0]).toContain('sample');
});
it('文本解析完成时收到中止信号，也不写入描述', async () => {
  const ac = new AbortController();
  const { upload, landed } = await setup(reader, async () => {
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => ac.abort())));
  });
  const msg = await upload('data:text/plain;base64,c2FtcGxl', ac.signal);
  expect(landed).toHaveLength(1);
  expect(ac.signal.aborted).toBe(true);
  expect(msg._attachmentDescriptions?.[0]).toBeUndefined();
});

it('新页面导航失败时关闭该页并释放名额', async () => {
  const { call } = await setup(browser);
  const failed = {
    ...page(),
    goto: async () => {
      throw new Error('导航失败');
    },
  };
  newPage.mockResolvedValueOnce(failed).mockResolvedValueOnce(page());
  expect(await call('browser_navigate', { url })).toHaveProperty('error');
  expect(failed.close).toHaveBeenCalledTimes(1);
  expect(await call('browser_navigate', { url })).toHaveProperty('pageId');
});
