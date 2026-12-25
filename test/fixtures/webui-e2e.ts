import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer, { type Browser, type HTTPRequest, type HTTPResponse, type Page, type Viewport } from 'puppeteer';
import { afterAll, afterEach, beforeAll, expect } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { webuiClient } from '../../packages/api-webui/src/index.js';
import {
  type App,
  type ConfigDocument,
  declaredProvidesOf,
  hostLogs,
  type PluginDefinition,
  pluginSource,
  provide,
} from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { setupFileLogger } from '../../packages/runtime/src/file-logger.js';
import { logHub } from '../../packages/runtime/src/log-hub.js';
import { DefaultLogger } from '../../packages/schema-log/src/index.js';
import { MINIMAL_BASE } from '../../packages/template/src/plugins.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { hostedApp } from './app.js';
import { fileHostLogs } from './host-logs.js';
import { provideHostPaths } from './host-paths.js';
import { seedRooms } from './rooms.js';

// ════════════════════════════════════════════════════════════
// WebUI 端到端的共用部分：构建前端、启动浏览器、启动最少插件组合的运行时（create-aalis 的 minimal 档，加内存记忆、
// 给定的模型与 webui-server）、按口令登录打开页面。各个端到端文件自己写场景与探针插件。
// ════════════════════════════════════════════════════════════

const CLIENT = join(import.meta.dirname, '../../packages/plugin-webui-client');
/** 界面语言写在它的插件配置里 */
const I18N = '@aalis/plugin-i18n';

export const TOKEN = 'zz-e2e-webui-token-placeholder-0000';

export const VIEWPORTS: Record<'desktop' | 'phone', Viewport> = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};

/** 危险的确认在对话框打开后 500 毫秒内不接受点按：对话框出现后等过这一段再点 */
export const untilArmed = () => new Promise(resolve => setTimeout(resolve, 600));

/**
 * 触屏在同一点连点两下，第二下比第一下晚 150 毫秒（真人连点的间隔）：四个触点事件各带自己的时刻、不等回应连着发给
 * 浏览器，页面里两次点按的时刻就差这么多。不靠真的等：逐个等回应的话，测试进程忙时两下会隔开几百毫秒，第二下就不再是
 * 连点的第二下
 */
export async function doubleTap(page: Page, x: number, y: number): Promise<void> {
  const session = await page.createCDPSession();
  const first = Date.now() / 1000;
  const touch = (type: 'touchStart' | 'touchEnd', after: number) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchStart' ? [{ x, y }] : [],
      timestamp: first + after,
    });
  await Promise.all([
    touch('touchStart', 0),
    touch('touchEnd', 0.01),
    touch('touchStart', 0.15),
    touch('touchEnd', 0.16),
  ]);
  await session.detach();
}

/** 按读屏树的名字与角色找 */
export const aria = (name: string, role: string) => `::-p-aria([name="${name}"][role="${role}"])`;
/** 按文字找 */
export const text = (content: string) => `::-p-text(${content})`;

/** 用例结束时按登记的反序执行 */
export type Cleanups = Array<() => Promise<void>>;

/** 构建前端到一个临时目录，回这个目录 */
function buildClient(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-e2e-webui-client-'));
  const vite = join(dirname(createRequire(join(CLIENT, 'package.json')).resolve('vite/package.json')), 'bin/vite.js');
  const build = spawnSync(process.execPath, [vite, 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: CLIENT,
    encoding: 'utf-8',
    env: { ...process.env, NODE_ENV: 'production' },
    timeout: 300_000,
  });
  expect(build.status, `前端构建失败：${build.stderr}`).toBe(0);
  return dir;
}

const launchBrowser = () => puppeteer.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server'] });

/** 收尾须有界：浏览器 10 秒仍未关掉就直接杀进程，不留残余 Chrome；再删掉构建出的前端 */
async function closeBrowser(browser: Browser | undefined, clientDir: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    browser?.close().catch(() => {}),
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, 10_000);
    }),
  ]);
  clearTimeout(timer);
  browser?.process()?.kill('SIGKILL');
  rmSync(clientDir, { recursive: true, force: true });
}

/**
 * 一个端到端文件的共用部分：文件开始时构建前端、启动浏览器，结束时关掉；每个用例结束时按登记的反序执行 cleanups。
 * clientDir 与 browser 在 beforeAll 之后才有
 */
export function useWebuiE2E() {
  const e2e = { cleanups: [] as Cleanups } as { clientDir: string; browser: Browser; cleanups: Cleanups };
  beforeAll(async () => {
    e2e.clientDir = buildClient();
    e2e.browser = await launchBrowser();
  }, 360_000);
  afterAll(() => closeBrowser(e2e.browser, e2e.clientDir), 30_000);
  afterEach(async () => {
    for (const cleanup of e2e.cleanups.splice(0).reverse()) await cleanup();
  });
  return e2e;
}

/** 在临时目录里搭一个带插件前端的包：webui 目录里放 files，回插件的 module 地址。收尾登记进 cleanups */
export function framePackage(name: string, files: Record<string, string>, cleanups: Cleanups): string {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), 'aalis-e2e-frames-'))), name);
  cleanups.push(async () => rmSync(dirname(root), { recursive: true, force: true }));
  mkdirSync(join(root, 'webui'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name, files: ['dist', 'webui'] }));
  for (const [file, content] of Object.entries(files)) writeFileSync(join(root, 'webui', file), content);
  return pathToFileURL(join(root, 'dist/index.js')).href;
}

/**
 * 插件来源替身读到的包清单声明：declared 里有的取它，仓库里的真包（@aalis/x）读 packages/x/package.json；都没有时读不到
 * 包清单，为 undefined
 */
function declaredOf(declared: ReadonlyMap<string, string[]> | undefined, name: string): string[] | undefined {
  const manifest = join(import.meta.dirname, '../../packages', name.replace(/^@aalis\//, ''), 'package.json');
  return (
    declared?.get(name) ??
    (name.startsWith('@aalis/') && existsSync(manifest)
      ? declaredProvidesOf(JSON.parse(readFileSync(manifest, 'utf-8')))
      : undefined)
  );
}

/**
 * 创建运行时：minimal 档的插件、内存记忆、model（模型的插件，不给时不装模型）、webui-server 与 extra，逐个核已激活；不装模型时
 * agent 停在等待（模型是它的必需依赖），不核它。
 * webui 是 webui-server 另加的配置（如市场的检索源），doc 是宿主配置文档（如脚手架写的那份），
 * rooms 是会话表里预置的房间（会话 id → 名字，记齐了来源字段）。界面语言写在 plugin-i18n 的插件配置（全局层），是中文（doc 写了的照它）：
 * 哪一层都没设时按英文，用例按中文的文字与读屏名找元素。
 * 日志与 runtime 一样记到 info、写进数据目录的 logs/latest.log，日志标签的历史读它。
 * 宿主的插件来源是替身：读得到包清单的插件 loaded 为真、declaredProvides 是包清单声明的服务；读不到的 loaded 为假、
 * declaredProvides 为 undefined，与真宿主里不经插件来源登记的插件一样；rescan 不发现新插件。仓库里的真包读它的
 * package.json；用例内联定义的测试插件没有包清单，由 declared 按插件名给出（每次用到时才读，之后才登记的插件在登记前补进去
 * 即可）。收尾登记进 cleanups
 */
export async function webuiStack(options: {
  clientDir: string;
  model?: PluginDefinition;
  extra: PluginDefinition[];
  cleanups: Cleanups;
  webui?: Record<string, unknown>;
  doc?: Partial<ConfigDocument>;
  rooms?: Record<string, string>;
  declared?: ReadonlyMap<string, string[]>;
}): Promise<{ app: App; port: number }> {
  const { clientDir, model, extra, cleanups, webui, doc, rooms, declared } = options;
  const home = mkdtempSync(join(tmpdir(), 'aalis-e2e-webui-'));
  const minimal = await Promise.all(
    MINIMAL_BASE.map(async name => ((await import(name)) as { default: PluginDefinition }).default),
  );
  const definitions = [
    ...minimal,
    ...(rooms ? [] : [memoryInMemoryPlugin]),
    ...(model ? [model] : []),
    webuiServerPlugin,
    ...extra,
  ];
  // 登记的插件在配置文档里各有一段，但是空的：runtime 加载插件时还会补写作者默认，这里不补，按会话的项没设时来源是作者默认、
  // 不是全局层
  const sections = Object.fromEntries(definitions.map(definition => [definition.name, {}]));
  const i18n = { language: ['zh-CN'], ...doc?.plugins?.[I18N] };
  // 与 runtime 一样注入以应用名为根的日志器：这份替身里的应用叫 aalis（下面的文件日志与 host-paths 同此）
  const { app } = hostedApp(
    { ...doc, plugins: { ...sections, ...doc?.plugins, [I18N]: i18n } },
    { logger: new DefaultLogger('aalis', 'info', logHub) },
  );
  cleanups.push(async () => {
    await app.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const { logs } = provideHostPaths(app, home);
  const fileLog = await setupFileLogger(join(logs, 'latest.log'), 'aalis:runtime');
  cleanups.push(() => fileLog.dispose());
  // 与 runtime 一样在根上提供读日志的 host-logs：历史读这份文件日志，实时接 runtime 的中枢
  const host = app.bind({ provide }).provide;
  host.use(hostLogs, fileHostLogs(logHub, fileLog, app.logger), { exclusive: true });
  host.use(webuiClient, { getClientDir: () => clientDir });
  // 与 runtime 一样在根上提供插件来源（口径见上）：界面经它读包清单声明的服务，没在跑的提供者只有这样认得出
  host.use(
    pluginSource,
    {
      rescan: async () => [],
      loaded: name => declaredOf(declared, name) !== undefined,
      declaredProvides: name => declaredOf(declared, name),
      loadFailure: () => undefined,
      // 接上的目录不装载：这里没有加载器。给出这一项，把数据目录里的插件接上来的插件才起得来
      addDirectory: () => ({ sync: async () => {}, remove: async () => {} }),
    },
    { exclusive: true },
  );
  const port = await freePort();
  // 房间只由平台适配器找或建，这里没有适配器：要房间时内存记忆先启动，在会话管理读表之前把记齐了来源字段的房间记录预置进去
  if (rooms) {
    await app.plugins.register(memoryInMemoryPlugin, {});
    await pluginsSettled(app);
    await seedRooms(app.bind({ memory }).memory.use, rooms);
  }
  await Promise.all(
    definitions.map(definition =>
      app.plugins.register(
        definition,
        definition === webuiServerPlugin
          ? { host: '127.0.0.1', port, autoOpen: false, tokenMode: 'fixed', fixedToken: TOKEN, ...webui }
          : {},
      ),
    ),
  );
  await pluginsSettled(app);
  for (const definition of definitions) {
    if (!model && definition.name === '@aalis/plugin-agent') continue;
    expect(app.plugins.getPlugin(definition.name)?.state, `${definition.name} 未激活`).toBe('active');
  }
  return { app, port };
}

/**
 * openWebui 打开的各页面此刻还没收到响应的请求，networkIdle 据此判断。收到响应头就不再算在途，正文还在传的不算；页面跳走之后，
 * 前一个页面没收到响应的也不算：浏览器不报它们作废
 */
const pendingRequests = new WeakMap<Page, Set<HTTPRequest>>();

/**
 * 开一个新的浏览器上下文（各用例的存储互不相通），按口令登录后打开 origin 上的 path。页面里的未捕获异常、
 * CSP 拦下的加载与回 4xx、5xx 的请求都记进 problems，用例结束时应为空。回错误码的请求要等浏览器补齐响应的附加信息
 * 才记下，可能晚于页面里的请求结束：断言具体的错误请求时用 vi.waitFor 等它出现
 */
export async function openWebui(browser: Browser, origin: string, viewport: Viewport, cleanups: Cleanups, path = '/') {
  const context = await browser.createBrowserContext();
  cleanups.push(() => context.close());
  const page = await context.newPage();
  await page.setViewport(viewport);
  const pending = new Set<HTTPRequest>();
  pendingRequests.set(page, pending);
  page.on('request', request => void pending.add(request));
  page.on('response', response => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) pending.clear();
    else pending.delete(request);
  });
  page.on('requestfinished', request => void pending.delete(request));
  page.on('requestfailed', request => void pending.delete(request));
  const problems: string[] = [];
  page.on('pageerror', error => void problems.push(`未捕获的异常：${String(error)}`));
  page.on('response', response => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  await page.exposeFunction('reportViolation', (text: string) => void problems.push(text));
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('securitypolicyviolation', event => {
      (window as unknown as { reportViolation(text: string): void }).reportViolation(
        `CSP 拦下了 ${event.blockedURI}（${event.violatedDirective}）`,
      );
    });
  });
  const response = (await page.goto(`${origin}${path}?token=${TOKEN}`)) as HTTPResponse;
  return { page, problems, response };
}

const requestLine = (request: HTTPRequest) => `${request.method()} ${request.url()}`;
const listed = (lines: string[]) => (lines.length > 0 ? lines.join('、') : '没有');

/**
 * 等 openWebui 打开的页面网络空闲：连着 idleTime 毫秒没有在途的请求，也没有新发起的。没等到时报错里写出此刻还没收到响应的请求，与
 * 等待期间发起的请求（条数与最后几条）：前者指向某条请求挂住，后者指向请求一条接一条、中间没有空档。不用 puppeteer 的
 * waitForNetworkIdle：它把前一个页面没收到响应的一直算在途，跳得早就永远等不到
 */
export async function networkIdle(page: Page, { idleTime = 500, timeout = 30_000 } = {}): Promise<void> {
  const pending = pendingRequests.get(page);
  if (!pending) throw new Error('networkIdle 只收 openWebui 打开的页面');
  const started: string[] = [];
  const note = (request: HTTPRequest) => void started.push(requestLine(request));
  page.on('request', note);
  const deadline = Date.now() + timeout;
  let seen = 0;
  let quietFrom = Date.now();
  try {
    for (;;) {
      if (pending.size > 0 || started.length > seen) quietFrom = Date.now();
      seen = started.length;
      if (Date.now() - quietFrom >= idleTime) return;
      if (Date.now() >= deadline)
        throw new Error(
          `等了 ${timeout} 毫秒，网络没有空闲。还没收到响应的请求：${listed([...pending].map(requestLine))}；` +
            `等待期间发起了 ${started.length} 条，最后几条：${listed(started.slice(-5))}`,
        );
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    page.off('request', note);
  }
}

/** scope 里的一组行（「需要处理」与「开始使用」同一个样子）：标题、说明与行尾的操作 */
export const attentionRows = (page: Page, scope: string) =>
  page.$$eval(`${scope} .attention-row`, items =>
    items.map(row =>
      ['.attention-title', '.attention-detail', 'a, button'].map(part => row.querySelector(part)?.textContent),
    ),
  );

/** 等到写着 message 的 Toast 再关掉它：手机上 Toast 在顶部，会盖住下面的按钮 */
export async function toastSays(page: Page, message: string) {
  await page.waitForSelector(`.toast ${text(message)}`);
  await page.locator(`.toast ${aria('关闭', 'button')}`).click();
  await page.waitForSelector('.toast', { hidden: true });
}

/** 当前会话的 id：地址是 /s/:id */
export async function sessionIdOf(page: Page): Promise<string> {
  await page.waitForFunction(() => /^\/s\/[^/]+/.test(location.pathname));
  return decodeURIComponent(new URL(page.url()).pathname.split('/')[2]);
}

/** 按宽度走的几步操作：phone 为真时是手机（触屏、三层逐级进入） */
export function onViewport(phone: boolean) {
  return {
    /** 打开新会话的输入框：桌面上首页就是；手机上从第一层点「新会话」进第二层 */
    async newSession(page: Page) {
      if (phone) await page.locator(aria('新会话', 'button')).click();
      await page.waitForSelector(aria('消息', 'textbox'));
    },

    /**
     * 发一条消息：桌面上按回车发；触屏上回车只换行，按发送键发。先等上一轮收尾（输入框空着时出现的是发送键、
     * 不是停止键）：回合还在跑时发的新消息会排队或并入那一轮，先等是为了让每条消息各开一轮
     */
    async send(page: Page, message: string) {
      await page.waitForSelector(aria('发送', 'button'));
      const box = await page.waitForSelector(aria('消息', 'textbox'));
      await box?.type(message);
      await page.keyboard.press('Enter');
      if (!phone) return;
      expect(await box?.evaluate(element => (element as HTMLTextAreaElement).value)).toBe(`${message}\n`);
      await page.locator(aria('发送', 'button')).click();
    },

    /** 进当前会话的会话面板：桌面上它就在右侧；手机上从会话头的「更多」进去 */
    async openPanel(page: Page) {
      if (!phone) return;
      await page.locator(`main ${aria('更多', 'button')}`).click();
      await page.locator(aria('会话面板', 'menuitem')).click();
    },

    /** 打开当前会话的「后台」标签：桌面点头部的「后台 N」，手机从带着点的「更多」里点 */
    async openBackground(page: Page, count: number) {
      const label = `后台 ${count}`;
      if (phone) {
        await page.locator(`main ${aria('更多', 'button')}[data-dot]`).click();
        await page.locator(aria(label, 'menuitem')).click();
      } else {
        await page.locator(`main ${aria(label, 'button')}`).click();
      }
    },
  };
}
