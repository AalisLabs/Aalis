// ============================================================
// engine.ts — 离线渲染引擎（独立 Chromium 实例：懒启动、空闲关停、步骤超时换代、并发槽）
//
// 每次渲染新建一个浏览器上下文、渲染完关掉（缓存、cookie、存储不在两次渲染之间共享），上下文里开一张页面：
//   1) setJavaScriptEnabled(false)：文档里的脚本一律不执行；
//   2) 请求拦截：data:、blob: 放行，resources 里精确列出的网址由这里响应，其余（file:、未列出的 http(s)、chrome: 等）
//      一律中止。https 文档里对 file: 的引用由 Chrome 自己的来源规则挡住、到不了拦截回调，所以入口只收 https 网址；
//   3) 启动参数封网（NETWORK_ARGS）：
//      - 解析规则把所有主机名映射到本机 1 号端口（那里没有服务）。不映射成 NOTFOUND：那样 Chrome 会发一次公网 DNS 探测。
//      - 代理指向同一个死端口，`<-loopback>` 取消回环地址默认直连：漏过拦截的连接（IP 字面量、预连接、DNS 预取、
//        浏览器自己的后台请求）都落到死端口上；同时压住 macOS 上 Chrome 默认走系统代理。
// 主框架在加载后被导航出去（如 meta refresh 指向清单外）时，导航同样被中止，Chrome 换上自己的错误页：渲染随之失败，
// 或截到错误页。调用方把渲染失败当作「没看到内容」处理。
// 不落盘；浏览器的用户数据目录由 launchChromium 在临时目录建与删。
// ============================================================

import type { Browser, BrowserContext, HTTPRequest, Page } from 'puppeteer';
import {
  type AnimationOptions,
  CONTENT_WIDTH,
  type FramesResult,
  PAUSE_AND_PROBE,
  type Probe,
  planFrames,
  seekScript,
} from './animation.js';
import { BrowserHolder } from './holder.js';
import {
  ChromiumLaunchError,
  type ChromiumLaunchOptions,
  ChromiumSetupError,
  errorText,
  launchChromium,
  PuppeteerConfigError,
} from './launch.js';

export interface OfflineRendererOptions {
  /** 为真时带 Chromium 沙箱启动，无法启动就报 RenderUnavailableError、不回落；为假时带 --no-sandbox 启动 */
  sandbox: boolean;
  /** 透传 puppeteer；缺省 true */
  headless?: boolean | 'shell';
  executablePath?: string;
  /** 同时进行的渲染数上限，超出的排队；缺省 2 */
  maxConcurrency?: number;
  /** 空闲多少秒后关停 Chromium，0 为常驻；缺省 300 */
  idleShutdownSec?: number;
  /** 加载、等字体、量高、截图各步的时限；缺省 15000。单条 CDP 命令的时限取它的两倍 */
  stepTimeoutMs?: number;
  logger: { info(m: string): void; warn(m: string): void };
}

export interface RenderResource {
  body: Uint8Array;
  contentType: string;
}

/**
 * 截图范围：
 * - viewport：视口；
 * - element：按选择器量元素的框，限高 maxHeight；元素比视口宽的，限高按同样的面积折低，截出的像素不超过视口宽 × maxHeight。
 *   视口高随之调到元素下沿（视口即画布）；
 * - page：整页（文档滚动高），限高 maxHeight，视口不变。
 */
export type RenderClip =
  | { kind: 'viewport' }
  | { kind: 'element'; selector: string; maxHeight: number }
  | { kind: 'page'; maxHeight: number };

export interface RenderRequest {
  /** 文档网址，必须是 resources 的键、https 网址的规范写法；用保留域名，如 https://render.invalid/<编号>/ */
  entry: string;
  /** 网址 → 内容：只有这里精确列出的网址会被响应 */
  resources: ReadonlyMap<string, RenderResource>;
  viewport: { width: number; height: number; deviceScaleFactor?: number };
  clip: RenderClip;
  signal?: AbortSignal;
}

export interface RenderedPng {
  png: Uint8Array;
  /** 截图范围高过限高、被裁掉一截时，裁之前的高（CSS 像素）；没裁的不给 */
  clippedFrom?: number;
  /** 内容伸出截图范围右边、没截进去时，内容的宽（CSS 像素），自己用 overflow 裁掉的不算；没伸出的不给 */
  clippedFromWidth?: number;
}

/**
 * 页面要过的网址，每个一次，入口也在内，浏览器自己挡掉的本机文件（file:）也算，data: 与 blob: 不算。resources 里没有的，内容
 * 没取到，画面里缺着；resources 里有而这里没有的，页面没用上
 */
export interface RequestedUrls {
  requested: string[];
}

/**
 * 浏览器无法启动：puppeteer 加载失败、puppeteer 的配置用不了、启动 Chromium 之前出错（自带的没装、建不了用户数据目录），或
 * Chromium 启动失败（含带沙箱时沙箱不可用）。
 */
export class RenderUnavailableError extends Error {
  override name = 'RenderUnavailableError';
}

/** 渲染步骤超时：底层 CDP 调用仍未返回，这一代浏览器随之关掉（见 withPage）。 */
export class StepTimeoutError extends Error {
  override name = 'StepTimeoutError';
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 量好的截图范围；clippedFrom 见 RenderedPng */
interface Measured {
  box: Box;
  clippedFrom?: number;
}

function checkRequest(req: RenderRequest): void {
  let entry: URL;
  try {
    entry = new URL(req.entry);
  } catch {
    throw new TypeError(`entry 不是网址：${req.entry}`);
  }
  if (entry.protocol !== 'https:') throw new TypeError(`entry 必须是 https 网址：${req.entry}`);
  if (entry.href !== req.entry) throw new TypeError(`entry 须写成规范形式 ${entry.href}：${req.entry}`);
  if (!req.resources.has(req.entry)) throw new TypeError(`entry 不在 resources 里：${req.entry}`);
  if (req.clip.kind !== 'viewport' && !(req.clip.maxHeight >= 1)) {
    throw new TypeError(`clip.maxHeight 必须不小于 1：${req.clip.maxHeight}`);
  }
}

/**
 * 等 work，调用方一取消（含交进来时已取消）就以取消原因失败、不再等；work 照常做完，结果与失败都不再交出。没有信号时就是
 * work 本身。离线渲染等渲染（里面照常收尾：关上下文、换代、释放并发槽），浏览器工具等共用的启动与页面上的操作，都用它。
 */
export function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** 页面用了本机文件时浏览器写在控制台的话，后面接网址。它不把这样的请求交给拦截，要没要过只有这里看得到 */
const LOCAL_BLOCKED = 'Not allowed to load local resource: ';

function route(request: HTTPRequest, resources: ReadonlyMap<string, RenderResource>, requested: Set<string>): void {
  const url = request.url();
  if (url.startsWith('data:') || url.startsWith('blob:')) {
    request.continue().catch(() => {});
    return;
  }
  requested.add(url);
  const hit = resources.get(url);
  if (hit) {
    request.respond({ status: 200, contentType: hit.contentType, body: hit.body }).catch(() => {});
    return;
  }
  request.abort('blockedbyclient').catch(() => {});
}

/** 限高收过的截图范围：高过 max 的裁到 max，记下原来的高 */
function clipHeight(box: Box, max: number): Measured {
  const full = Math.max(1, Math.ceil(box.height));
  const height = Math.min(full, Math.floor(max));
  return { box: { ...box, height }, clippedFrom: height < full ? full : undefined };
}

/** 内容的宽 content 伸出截图范围右边的交回它。范围比视口窄时，视口里范围外的不算 */
const beyondRight = (content: number, box: Box, viewportWidth: number): number | undefined =>
  content > Math.max(viewportWidth, box.x + box.width) ? content : undefined;

const NETWORK_ARGS = [
  '--host-resolver-rules=MAP * 127.0.0.1:1',
  '--proxy-server=http://127.0.0.1:1',
  '--proxy-bypass-list=<-loopback>',
];

export class OfflineRenderer {
  private readonly launchOptions: ChromiumLaunchOptions;
  private readonly logger: OfflineRendererOptions['logger'];
  private readonly stepTimeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly idleShutdownMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** dispose 时断开：交给启动，正在启动的浏览器随之强杀；交给持有者，之后的渲染不再启动 */
  private readonly stopping = new AbortController();
  private readonly holder: BrowserHolder;
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(opts: OfflineRendererOptions) {
    this.logger = opts.logger;
    this.stepTimeoutMs = opts.stepTimeoutMs ?? 15_000;
    this.maxConcurrency = opts.maxConcurrency ?? 2;
    this.idleShutdownMs = (opts.idleShutdownSec ?? 300) * 1000;
    this.launchOptions = {
      headless: opts.headless ?? true,
      executablePath: opts.executablePath,
      args: NETWORK_ARGS,
      // 单条 CDP 命令的时限（puppeteer 默认 180 秒）。取步骤时限的两倍：套了步骤时限的调用总由步骤计时器先判超时；
      // 没套的调用（开上下文与页面、设视口、动画的时长探测与逐帧定格、关上下文）阻塞时以它为上限
      protocolTimeout: this.stepTimeoutMs * 2,
      sandbox: opts.sandbox,
      signal: this.stopping.signal,
      logger: opts.logger,
    };
    this.holder = new BrowserHolder({
      launch: () => this.launch(),
      signal: this.stopping.signal,
      stoppedMessage: '离线渲染已停用',
      lostMessage: '浏览器已断开，下次渲染时重新启动',
      logger: opts.logger,
    });
  }

  /** 渲染一张 PNG。 */
  renderPng(req: RenderRequest): Promise<RenderedPng & RequestedUrls> {
    return this.run(req, async (page, { box, clippedFrom }) => ({
      png: await this.shot(page, box, 'screenshot'),
      clippedFrom,
      clippedFromWidth: beyondRight((await page.evaluate(CONTENT_WIDTH)) as number, box, req.viewport.width),
    }));
  }

  /** 动画：暂停 SMIL 与 CSS/WAAPI 两套时钟、探测时长、逐帧定格截图。 */
  renderFrames(req: RenderRequest, anim: AnimationOptions): Promise<FramesResult & RequestedUrls> {
    return this.run(req, async (page, { box, clippedFrom }) => {
      const probe = (await page.evaluate(PAUSE_AND_PROBE)) as Probe;
      const { frameCount, durationMs, lastMs, truncatedFrom } = planFrames(probe, anim);
      const frames: Uint8Array[] = [];
      let contentWidth = Number.POSITIVE_INFINITY;
      for (let i = 0; i < frameCount; i++) {
        const width = await page.evaluate(seekScript(i < frameCount - 1 ? i / anim.fps : lastMs / 1000));
        contentWidth = Math.min(contentWidth, width as number);
        frames.push(await this.shot(page, box, `frame ${i}`));
      }
      return {
        frames,
        durationMs,
        truncatedFrom,
        animationCount: probe.count,
        inexactCount: probe.inexactCount,
        clippedFrom,
        clippedFromWidth: beyondRight(contentWidth, box, req.viewport.width),
      };
    });
  }

  async dispose(): Promise<void> {
    this.stopping.abort(new Error('离线渲染已停用'));
    if (this.idleTimer) clearTimeout(this.idleTimer);
    await this.holder.dispose();
  }

  private async run<T>(
    req: RenderRequest,
    fn: (page: Page, measured: Measured) => Promise<T>,
  ): Promise<T & RequestedUrls> {
    checkRequest(req);
    return abortable(this.withPage(req, fn), req.signal);
  }

  private async launch(): Promise<Browser> {
    const { sandbox } = this.launchOptions;
    try {
      const browser = await launchChromium(this.launchOptions);
      this.logger.info(`离线渲染 Chromium 已启动（${sandbox ? '带沙箱' : '不带沙箱'}）`);
      return browser;
    } catch (err) {
      const launchFailed = sandbox ? 'Chromium 带沙箱启动失败' : 'Chromium 启动失败';
      const failed =
        err instanceof ChromiumLaunchError
          ? launchFailed
          : err instanceof ChromiumSetupError
            ? '启动 Chromium 之前出错'
            : err instanceof PuppeteerConfigError
              ? 'puppeteer 的配置用不了'
              : '加载 puppeteer 失败';
      throw new RenderUnavailableError(`离线渲染不可用：${failed}（${errorText(err)}）`, { cause: err });
    }
  }

  /**
   * 给加载之后的步骤（等字体、量高、截图：不受 puppeteer 的 timeout 约束）套步骤时限，防极端 CSS 慢渲染一直占用并发槽。
   * 时限只让等待方先失败，底层 CDP 调用仍未返回；渲染进程卡死时，同一个浏览器里别的渲染发出的截图命令也不返回（实测：
   * 开页、加载照常，截图命令要等卡住的页面关掉才返回）。超时抛 StepTimeoutError，由 withPage 关掉这一代浏览器。
   */
  private withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StepTimeoutError(`渲染步骤超时（${label}）`)), this.stepTimeoutMs);
      timer.unref();
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  private async acquireSlot(signal?: AbortSignal): Promise<void> {
    const stop = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
    stop.throwIfAborted();
    if (this.active < this.maxConcurrency) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const resume = () => {
        stop.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        this.waiters.splice(this.waiters.indexOf(resume), 1);
        reject(stop.reason);
      };
      this.waiters.push(resume);
      stop.addEventListener('abort', cancel, { once: true });
    });
  }

  private releaseSlot(): void {
    // 直接交给队首，等待者恢复执行之前这个名额仍在使用。
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active--;
    if (this.stopping.signal.aborted || this.idleShutdownMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.active > 0) return;
      const b = this.holder.current;
      if (b) {
        this.holder.retire(b);
        this.logger.info('离线渲染空闲，Chromium 已关停');
      }
    }, this.idleShutdownMs);
    // 不阻止进程退出
    this.idleTimer.unref();
  }

  /** 新建上下文、开页面、加载入口并量好截图范围，执行 fn 后关掉上下文；步骤超时时关掉这一代浏览器。 */
  private async withPage<T>(
    req: RenderRequest,
    fn: (page: Page, measured: Measured) => Promise<T>,
  ): Promise<T & RequestedUrls> {
    await this.acquireSlot(req.signal);
    let browser: Browser | null = null;
    let lost: AbortSignal | undefined;
    let context: BrowserContext | null = null;
    // 取消时关掉上下文，未返回的 CDP 调用随之失败
    const stop = () => {
      context?.close().catch(() => {});
    };
    req.signal?.addEventListener('abort', stop, { once: true });
    try {
      req.signal?.throwIfAborted();
      browser = await this.holder.get();
      lost = this.holder.lost;
      context = await browser.createBrowserContext();
      req.signal?.throwIfAborted();
      const page = await abortable(context.newPage(), lost);
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      const requested = new Set<string>();
      page.on('request', request => route(request, req.resources, requested));
      page.on('console', message => {
        const text = message.text();
        if (text.startsWith(LOCAL_BLOCKED)) requested.add(text.slice(LOCAL_BLOCKED.length));
      });
      await page.setViewport({ ...req.viewport, deviceScaleFactor: req.viewport.deviceScaleFactor ?? 1 });
      await page.goto(req.entry, { waitUntil: 'load', timeout: this.stepTimeoutMs });
      // 等字体就绪（外链字体被拦时很快落定并回退系统字体，不会一直阻塞——实测行为）
      await this.withTimeout(page.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true'), 'fonts');
      const measured = await this.measure(page, req);
      const drawn = await fn(page, measured);
      return { ...drawn, requested: [...requested] };
    } catch (err) {
      if (err instanceof StepTimeoutError && browser) {
        // 关掉这一代，不等关闭落定（dispose 等）：未返回的 CDP 调用随连接断开失败、锁随之释放，同一代里其它在飞的渲染一并
        // 失败；下次渲染懒启动新的一代。已不是当前这一代的（别的超时已换代、空闲关停或停用），关闭已由那一方发起
        if (this.holder.retire(browser)) this.logger.warn(`${err.message}，关闭这一代 Chromium，下次渲染时重新启动`);
        // 这一代浏览器已在关，上下文随之关掉，不另等关上下文（浏览器本身卡住时它一直不返回）
        context = null;
      }
      // 浏览器断开时各步报的是 puppeteer 的原话（Target closed 之类），看不出是断开了
      lost?.throwIfAborted();
      throw err;
    } finally {
      req.signal?.removeEventListener('abort', stop);
      if (context) await context.close().catch(() => {});
      this.releaseSlot();
    }
  }

  private async measure(page: Page, req: RenderRequest): Promise<Measured> {
    const { clip, viewport } = req;
    if (clip.kind === 'viewport') return { box: { x: 0, y: 0, width: viewport.width, height: viewport.height } };
    if (clip.kind === 'page') {
      const height = await this.withTimeout(
        page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)),
        'measure',
      );
      return clipHeight({ x: 0, y: 0, width: viewport.width, height }, clip.maxHeight);
    }
    const rect = await this.withTimeout(
      page.evaluate(selector => {
        const r = document.querySelector(selector)?.getBoundingClientRect();
        return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      }, clip.selector),
      'measure',
    );
    if (!rect) throw new Error(`截图范围的元素不存在：${clip.selector}`);
    // 限高是按视口宽给的。元素的宽由标记定，标记把它撑得比视口宽时按同样的面积折低限高
    const area = viewport.width * clip.maxHeight;
    const width = Math.min(Math.max(1, Math.ceil(rect.width)), area);
    const measured = clipHeight({ ...rect, width }, Math.min(clip.maxHeight, area / width));
    const { box } = measured;
    await page.setViewport({
      width: viewport.width,
      height: Math.ceil(box.y + box.height),
      deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
    });
    return measured;
  }

  private shot(page: Page, box: Box, label: string): Promise<Uint8Array> {
    return this.withTimeout(page.screenshot({ type: 'png', clip: box }), label);
  }
}
