import { createHash, randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer, isIP, type Socket } from 'node:net';
import { events as eventsService } from '@aalis/api-events';
import { sessionDirName } from '@aalis/api-media';
import { processService } from '@aalis/api-process';
import { rootSessionOf, sessionManager as sessionManagerService } from '@aalis/api-session-manager';
import { storage as storageService } from '@aalis/api-storage';
import { tools as toolsService, wrapUntrustedContent } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  config as configService,
  definePlugin,
  type Logger,
  lifecycle as lifecycleService,
  logger as loggerService,
  optional,
} from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError } from '@aalis/schema-i18n';
import {
  abortable,
  type Browser,
  type BrowserContext,
  bundledChromeInstallCommand,
  bundledChromePath,
  ChromiumLaunchError,
  closeChromium,
  installBundledChrome,
  launchChromium,
  type Page,
} from '@aalis/util-chromium';
import {
  assertAddressesSafe,
  assertPortAllowed,
  canonicalAddress,
  isPrivateHost,
  pinnedLookup,
} from '@aalis/util-network-guard';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// plugin-tool-browser — 浏览器自动化工具
//
// 提供 AI 可调用的浏览器操作工具：导航、获取文本、截图、点击、输入。
// 基于 Puppeteer，支持 headless 模式。
// ════════════════════════════════════════════════════════════

// ──────────── 类型 ────────────

interface PageSlot {
  page: Page;
  /** 打开它的根会话，见 ownerOf；页面开在这个会话的浏览器上下文里 */
  owner: string;
  url: string;
  title: string;
  lastAccess: number;
  /** 正在这一页上做事、还没停下的调用数，见 usePage */
  users: number;
}

/** 下载 Chrome 失败时报错里带的 stderr 结尾长度：命令行失败时先打一整屏用法，报错与调用栈在最后 */
const CLI_STDERR_TAIL = 1500;

// ──────────── 插件元数据 ────────────

const configSchema = defineConfig({
  headless: {
    type: 'boolean',
    label: t('headlessLabel'),
    default: true,
    description: t('headlessDescription'),
  },
  defaultTimeout: {
    type: 'number',
    label: t('defaultTimeoutLabel'),
    default: 30000,
    description: t('defaultTimeoutDescription'),
  },
  viewportWidth: { type: 'number', label: t('viewportWidthLabel'), default: 1280 },
  viewportHeight: { type: 'number', label: t('viewportHeightLabel'), default: 720 },
  maxPages: {
    type: 'number',
    label: t('maxPagesLabel'),
    default: 5,
    description: t('maxPagesDescription'),
  },
  executablePath: {
    type: 'string',
    label: t('executablePathLabel'),
    description: t('executablePathDescription'),
    default: '',
    format: 'absolute-path',
    onInvalid: 'error',
  },
  sandbox: {
    type: 'boolean',
    label: t('sandboxLabel'),
    default: false,
    onInvalid: 'error',
    description: t('sandboxDescription'),
  },
  maxContentLength: {
    type: 'number',
    label: t('maxContentLengthLabel'),
    default: 50000,
    description: t('maxContentLengthDescription'),
  },
  blockPrivate: {
    type: 'boolean',
    label: t('blockPrivateLabel'),
    default: true,
    onInvalid: 'error',
    description: t('blockPrivateDescription'),
  },
  allowedProtocols: {
    type: 'multiselect',
    label: t('allowedProtocolsLabel'),
    default: ['http', 'https'],
    onInvalid: 'error',
    options: [
      { label: 'http', value: 'http' },
      { label: 'https', value: 'https' },
    ],
    description: t('allowedProtocolsDescription'),
  },
  allowedHosts: {
    type: 'multiselect',
    label: t('allowedHostsLabel'),
    default: [],
    onInvalid: 'error',
    // 主机名由使用者填写，静态选项无法穷举。
    allowCustom: true,
    description: t('allowedHostsDescription'),
  },
});
type BrowserConfig = ConfigOf<typeof configSchema>;

// ──────────── 插件入口 ────────────

// tools / webui-server 全部声明为 optional：登记面在提供者缺席时排队，上线后自动补挂，
// 不必把激活闸架在它们身上。storage 仅截图落盘用（不接图的调用方那一路），
// process 仅首次自动下载 Chrome 时用（缺席则自动下载这步不可用），session-manager 仅取根会话用（缺席时按调用所在的会话）。
const uses = {
  config: configService,
  logger: loggerService,
  lifecycle: lifecycleService,
  events: eventsService,
  tools: optional(toolsService),
  sessionManager: optional(sessionManagerService),
  webui: optional(webuiServer),
  proc: optional(processService),
  storage: optional(storageService),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-tool-browser',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: runBrowserTools,
});

function runBrowserTools(caps: Caps): void {
  const { tools, webui, lifecycle } = caps;
  const config = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const logger = caps.logger.use.child('browser');
  const proc = caps.proc.use;
  const storage = caps.storage.use;

  let browser: Browser | null = null;
  let launching: Promise<Browser> | null = null;
  /** 这一代插件发起、还没落定的关浏览器（启动完成还没交出时被停用、截图超时换代、浏览器自己断开、停用）：停用等它们落定 */
  const closing = new Set<Promise<void>>();
  let gate: NetworkGate | null = null;
  const pages = new Map<string, PageSlot>();
  /**
   * 各根会话的浏览器上下文：登录态（cookie、localStorage、缓存）归它，它的页面都开在里面。按需建，同一会话并发的首次开页
   * 共用同一次创建；浏览器重启时随页面表一起清掉，在新的浏览器上重建
   */
  const contexts = new Map<string, Promise<BrowserContext>>();
  /** 正在开的页面与它所属的根会话：开好之前这个会话被删了（见 session:deleted），不登记 */
  const opening = new Set<{ owner: string; deleted: boolean }>();

  /**
   * 页面与登录态归打开它的根会话：子会话取根会话，与它共用。会话管理不在、会话不在会话表里（编排、mcp-server 等）时按调用所在的
   * 会话自己算，没有会话的调用为空串，只与同样没有会话的调用共用
   */
  function ownerOf(sessionId: string): string {
    const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
    return (sm && rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.id) ?? sessionId;
  }

  /** 调用所在的根会话打开的页面；别的会话打开的与不存在的一样，取不到 */
  function ownPage(pageId: unknown, sessionId: string): PageSlot | undefined {
    const slot = pages.get(pageId as string);
    return slot?.owner === ownerOf(sessionId) ? slot : undefined;
  }

  /** 这个根会话的浏览器上下文，没有就建；建不成的不留，下次调用重建 */
  function contextOf(b: Browser, owner: string): Promise<BrowserContext> {
    const held = contexts.get(owner);
    if (held) return held;
    const created = b.createBrowserContext();
    contexts.set(owner, created);
    created.catch(() => {
      if (contexts.get(owner) === created) contexts.delete(owner);
    });
    return created;
  }

  /** 关掉一个页面；不在表里回 false。先从表里摘掉，关闭落定之前就已取不到 */
  async function closePage(id: string): Promise<boolean> {
    const slot = pages.get(id);
    if (!slot) return false;
    pages.delete(id);
    browserPage.invalidate();
    try {
      await slot.page.close();
    } catch {}
    return true;
  }

  /**
   * 在这一页上做事，理会调用的中止信号：断开时这次调用不再等，这一页没有别的调用在用就关掉（先从页面表里摘掉）。页面按根会话
   * 共用，子会话、MCP 的调用、编排节点可能同时在同一页上做事：还有别的调用在用时只停止等待、不关页，已经发给页面的操作不撤回。
   * 关页让未返回的导航、取文本、点击、输入随之失败；截图期间关页面要等截图做完（puppeteer 关页面前等同一上下文里的截图），
   * 所以还要停止等待。页面不马上关的这两种情形下 work 照样往下走，所以 work 的每一步都经 send 发：先看信号，断开了就不再发
   * （输入之后的按回车、点击之后取标题都不发给页面），发出的记下名字。进来之前就已停下的以停下的原因结束；进来之后停下的已有
   * 步骤发出（work 的第一步随调用同步发出），抛 StoppedOnPage 照实交回
   */
  async function usePage<T>(
    id: string,
    slot: PageSlot,
    signal: AbortSignal | undefined,
    work: (send: Send) => Promise<T>,
  ): Promise<T> {
    // 停下的那一刻就不算在用：同一信号一起停下的几次调用，最后一次看到没人在用、关掉这一页
    const stop = () => {
      if (--slot.users === 0) void closePage(id);
    };
    slot.users++;
    if (signal?.aborted) stop();
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    const steps: string[] = [];
    const send: Send = (name, run) => {
      signal?.throwIfAborted();
      steps.push(name);
      return run();
    };
    try {
      return await abortable(work(send), signal);
    } catch (err) {
      // 页面关没关按交回这一刻的页面表算：同一信号一起停下的几次调用，最后一次停下时关页，这时都已关
      if (signal?.aborted) throw new StoppedOnPage(stoppedReport(signal.reason, steps, pages.get(id) !== slot));
      throw err;
    } finally {
      signal?.removeEventListener('abort', stop);
      // 停下的已在 stop 里减过
      if (!signal?.aborted) slot.users--;
    }
  }

  // 浏览器页：打开着的页面。页面表增删、导航后标题与地址变了都让它重取
  const browserPage = webui.use.definePage({
    key: 'browser',
    title: t('browser'),
    icon: 'globe',
    actions: {
      closePage: {
        label: t('close'),
        effect: 'write',
        row: true,
        async handler({ rowKey }) {
          if (!(await closePage(rowKey))) throw new TextError(t('pageMissing', { id: rowKey }));
          return t('closed', { id: rowKey });
        },
      },
      closeAllPages: {
        label: t('closeAll'),
        effect: 'destructive',
        confirm: t('closeAllConfirm'),
        async handler() {
          for (const id of [...pages.keys()]) await closePage(id);
          return t('closedAll');
        },
      },
    },
    content: [
      {
        type: 'table',
        id: 'pages',
        label: t('openPages'),
        rowKey: 'id',
        empty: t('noOpenPages'),
        columns: [
          { key: 'id', label: 'ID' },
          { key: 'title', label: t('title'), primary: true },
          { key: 'url', label: t('url') },
          { key: 'lastAccess', label: t('lastAccess'), kind: 'time' },
        ],
        rowActions: [{ action: 'closePage' }],
        data: () =>
          [...pages].map(([id, slot]) => ({
            id,
            title: slot.title || t('untitled'),
            url: slot.url,
            lastAccess: slot.lastAccess,
          })),
      },
      { type: 'actions', actions: ['closeAllPages'] },
    ],
  });

  // ── 启动浏览器 ──

  async function ensureChrome(): Promise<void> {
    const fs = await import('node:fs');
    // 交回 undefined 的（puppeteer 的配置指定了别的可执行文件，或默认浏览器不是 Chrome）不下载，没装时由启动报错
    const bundled = await bundledChromePath();
    if (bundled === undefined || fs.existsSync(bundled)) return;

    logger.info('Chrome 未安装，正在自动下载...');
    // 装法（先装进缓存里的临时目录、装完整体改名到位）归 util-chromium，这里只跑它给的命令行：走 ProcessService，避免直接
    // import node:child_process。停用时由 process 服务停掉下载。输出按管道收，不写进宿主的终端（全屏界面会被写花），全文进
    // 调试日志；失败的报错带上 stderr 的结尾与手动安装的命令
    await installBundledChrome(async ({ args, env, timeoutMs }) => {
      const result = await proc
        .spawn(process.execPath, args, { env, timeout: timeoutMs, signal: lifecycle.use.signal })
        .wait();
      logger.debug(`下载 Chrome 的输出:\n${result.stdout}${result.stderr}`);
      if (result.code !== 0) {
        const detail = result.stderr || `退出码 ${result.code}，信号 ${result.signal}`;
        throw new Error(`下载 Chrome 失败: ${detail.slice(-CLI_STDERR_TAIL)}`);
      }
      return result.stdout;
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${msg}；可手动安装：${bundledChromeInstallCommand('chrome')}`, { cause: err });
    });
    logger.info('Chrome 下载完成');
  }

  function ensureBrowser(): Promise<Browser> {
    // 只判句柄非空不够：Chromium 崩溃/被杀后句柄常驻，所有 browser_* 会永久失效到插件重载
    if (browser?.connected) return Promise.resolve(browser);
    // 单飞：并发的调用共用同一次启动，不各启动一个 Chromium（后赋值的会盖掉前一个，前一个就没人关了）
    launching ??= launchBrowser().finally(() => {
      launching = null;
    });
    return launching;
  }

  async function launchBrowser(): Promise<Browser> {
    // 停用后才到的调用不再启动闸与浏览器：onDispose 已经收过尾，这时启动的东西没人关
    if (lifecycle.use.signal.aborted) throw new Error('浏览器工具已停用');
    // 重新启动时页面表与各会话的上下文一起清，否则列出的是已经不存在的死页面，开页也会落到旧浏览器的上下文上
    browser = null;
    pages.clear();
    contexts.clear();
    browserPage.invalidate();
    // 仅 blockPrivate 时启动网络闸（关掉即零开销、本地全通，便于 owner 测本地）。
    // 闸先于浏览器启动，闸启动失败就不启动浏览器：浏览器不会在没有闸的情况下运行
    const gateArgs: string[] = [];
    if (config.blockPrivate) {
      try {
        gate ??= await openNetworkGate(config.allowedHosts, logger);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`浏览器网络闸启动失败: ${msg}`);
        throw new Error(`浏览器网络闸启动失败，未启动浏览器: ${msg}`);
      }
      gateArgs.push(
        `--proxy-server=socks5://127.0.0.1:${gate.port}`,
        // Chrome 默认让 localhost、回环与链路本地地址绕过代理，<-loopback> 撤掉这条默认，它们同样经闸
        '--proxy-bypass-list=<-loopback>',
        // WebRTC 的 UDP 不走代理：只许它经代理连接（即只剩经闸的 TCP）
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      );
    }
    let instance: Browser;
    try {
      if (!config.executablePath) {
        await ensureChrome();
      }
      // 信号、管道与沙箱参数由共用启动器给，浏览器在插件停用时关；启动途中停用时启动器强杀正在启动的浏览器
      instance = await launchChromium({
        headless: config.headless,
        executablePath: config.executablePath,
        viewport: { width: config.viewportWidth, height: config.viewportHeight },
        args: gateArgs,
        // 单条 CDP 命令的时限（puppeteer 默认 180 秒）。正常操作里最长的单条命令是等选择器与导航，都受 defaultTimeout 约束；
        // 取它的两倍，让操作自己的超时先报，一直阻塞的命令以此为上限。defaultTimeout 为 0（不设时限）时它也是 0，同样不设时限
        protocolTimeout: config.defaultTimeout * 2,
        sandbox: config.sandbox,
        signal: lifecycle.use.signal,
        logger,
      });
    } catch (err) {
      // 下载 Chrome 或启动途中插件被停用（下载随之中止，正在启动的浏览器被强杀）：不当成启动失败
      if (lifecycle.use.signal.aborted) throw new Error('浏览器工具已停用');
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`启动浏览器失败: ${msg}`);
      // 只在带沙箱而 Chromium 本身启动失败时提沙箱。不附安装 Chrome 的命令：启动失败的原因不止没装，自带的没装时启动器的
      // 报错已写明安装命令，自动下载失败的已附上
      const sandboxHint =
        config.sandbox && err instanceof ChromiumLaunchError
          ? '；若是沙箱不可用（如 Linux 上以 root 运行、容器里），可在浏览器工具的配置里关掉「Chromium 沙箱」（sandbox）'
          : '';
      throw new Error(`浏览器启动失败: ${msg}${sandboxHint}`);
    }
    // 启动完成、还没交出时插件被停用：这一代在这里关掉，不交给发起启动的调用。不等关闭落定：onDispose 要等这次启动落定才关闸，
    // 关闭阻塞时闸也跟着阻塞；onDispose 关闸之后等它
    if (lifecycle.use.signal.aborted) {
      closeBrowser(instance);
      throw new Error('浏览器工具已停用');
    }
    browser = instance;
    instance.on('disconnected', () => retireBrowser(instance, '浏览器断开'));
    logger.info('浏览器已启动');
    return browser;
  }

  /**
   * 关掉这一代浏览器，不等关闭落定（停用时等），页面表一起清，下次调用重新启动。一直未返回的 CDP 调用随连接断开失败，它们
   * 持有的锁随之释放。浏览器自己断开（进程崩溃、被杀）的这一代也经这里：只从手上摘掉的话，删它的用户数据目录没有人等，宿主
   * 随即退出时目录留在临时目录里
   */
  function retireBrowser(instance: Browser, reason: string): void {
    // 已不是当前这一代（崩溃后已重启、已被关掉；迟到的旧实例的断开事件）：它的页面已不在表里，关闭也不归这里
    if (browser !== instance) return;
    browser = null;
    pages.clear();
    contexts.clear();
    browserPage.invalidate();
    logger.warn(`${reason}，关闭这一代浏览器，下次调用时重新启动`);
    closeBrowser(instance);
  }

  /** 照 closeChromium 关（关不掉的宽限后强杀），记进 closing 直到落定 */
  function closeBrowser(instance: Browser): void {
    const done = closeChromium(instance).finally(() => closing.delete(done));
    closing.add(done);
  }

  /**
   * 截图（含切前台与找元素）的时限，取 defaultTimeout；为 0 时不设时限，与 puppeteer 对 0 的约定一致。
   * 截图卡住（如渲染进程卡死）时底层调用一直未返回，并持有这一页所在上下文（每个根会话一个）的截图锁，同一上下文里开新页、
   * 关页面与别的截图都排在它后面；渲染进程卡死时，同一个浏览器里别的上下文发出的截图命令也不返回（离线渲染上实测，见
   * util-chromium 的 engine.ts）。所以时限一到就关掉这一代浏览器，而不只是让这次调用先失败
   */
  async function withScreenshotTimeout<T>(slot: PageSlot, capture: Promise<T>): Promise<T> {
    if (!config.defaultTimeout) return capture;
    const instance = slot.page.browser();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        retireBrowser(instance, `截图超过 ${config.defaultTimeout}ms 未完成`);
        reject(
          new Error(
            `截图超过 ${config.defaultTimeout}ms 未完成，已关闭浏览器，全部页面随之关闭；下次调用时重新启动，需重新 browser_navigate 打开页面`,
          ),
        );
      }, config.defaultTimeout);
    });
    try {
      return await Promise.race([capture, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ── 获取或创建页面 ──

  /**
   * 取调用所在的根会话打开的这个页面；没有给、不存在或是别的会话打开的，都为它开一个新页面。页数到上限时先关掉最久没访问的
   * 那一页，经 closed 交出它的 pageId：之后开页成功、停下还是出错，这一页都已关掉。开页的每一步都理会调用的中止信号，断开时
   * 不再等；新开的页面交出之后，调用方在它上面做事时（见 usePage）理会
   */
  async function getOrCreatePage(
    id: string | undefined,
    sessionId: string,
    signal: AbortSignal | undefined,
    closed: (oldest: string) => void,
  ): Promise<{ id: string; slot: PageSlot }> {
    const own = ownPage(id, sessionId);
    if (id && own) {
      own.lastAccess = Date.now();
      return { id, slot: own };
    }

    // 所属的根会话先定下：下面要等关页面、启动浏览器、建上下文与开页面，这期间会话可能被删
    const pending = { owner: ownerOf(sessionId), deleted: false };
    opening.add(pending);
    try {
      // 超出最大页面数，关闭最早的
      if (pages.size >= config.maxPages) {
        let oldest: string | null = null;
        let oldestTime = Infinity;
        for (const [k, v] of pages) {
          if (v.lastAccess < oldestTime) {
            oldest = k;
            oldestTime = v.lastAccess;
          }
        }
        // 先从表里摘掉；关闭一直不返回时（那个上下文里有截图在做、浏览器卡住）停下即不再等
        if (oldest) {
          closed(oldest);
          await abortable(closePage(oldest), signal);
        }
      }

      // 共用的启动与上下文只停止等待、不打断：启动归插件的生命周期管，同时在等的别的调用还要用它们
      const b = await abortable(ensureBrowser(), signal);
      // 会话已删除就不再为它建上下文
      if (pending.deleted) throw new Error('调用所在的会话已删除');
      // 每页独占一个窗口：同一窗口里的标签页会互相压到后台，而后台页上的点击等操作会一直阻塞（见 browser_click）
      const opened = (await abortable(contextOf(b, pending.owner), signal)).newPage({ type: 'window' });
      // 开页排在同一上下文里在做的截图后面：停下时不再等，页面开好后关掉、不登记
      const page = await abortable(opened, signal).catch((err: unknown) => {
        void opened.then(late => late.close()).catch(() => {});
        throw err;
      });
      // 开页途中会话被删：删除时已关掉它的上下文，这一页随之关闭，不登记
      if (pending.deleted) throw new Error('调用所在的会话已删除');
      page.setDefaultTimeout(config.defaultTimeout);
      // 随机串而不是递增序号：序号的空档会透露别的会话开过几页
      const newId = `page_${randomUUID().slice(0, 8)}`;
      const slot: PageSlot = {
        page,
        owner: pending.owner,
        url: 'about:blank',
        title: '',
        lastAccess: Date.now(),
        users: 0,
      };
      pages.set(newId, slot);
      browserPage.invalidate();
      return { id: newId, slot };
    } finally {
      opening.delete(pending);
    }
  }

  // ── 截断文本 ──

  function truncate(text: string): string {
    if (text.length <= config.maxContentLength) return text;
    return `${text.slice(0, config.maxContentLength)}\n... [内容已截断，共 ${text.length} 字符]`;
  }

  // ── 注册工具分组 ──

  tools.use.registerGroup({
    name: 'browser',
    label: t('browser'),
    summary: t('groupSummary'),
    description: '使用 Puppeteer 无头浏览器进行网页导航、内容提取、截图等操作',
  });

  // ── 注册工具 ──

  // 1. 导航 (navigate)
  tools.use.register({
    groups: ['browser'],
    // 页面与登录态归打开它的根会话（见 ownerOf），会话里在场的人共用：群聊等多人会话里，谁都能操作别人在这个会话里打开的页面，
    // 带着别人在这个会话里登录的身份访问网站。写类浏览器操作一律 1 级起可用。
    // 导航本身有 SSRF 闸（入口 isPrivateHost 快判 + 浏览器网络闸），但仍会占用进程级共享的页面槽位（maxPages）。
    policy: { level: 1, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_navigate',
        description:
          '在浏览器中打开指定 URL。返回页面标题和文本内容摘要。开新页面时页面数已到上限，先关掉最久没访问的页面，' +
          '结果里的 closedPageId 写明关了哪一页（停下、出错时也写），那个 pageId 随之失效。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '要访问的 URL' },
            pageId: { type: 'string', description: '页面 ID（可选，复用已有页面）' },
            waitFor: { type: 'string', description: '等待的 CSS 选择器（可选）' },
          },
          required: ['url'],
        },
      },
    },
    handler: async (args, callCtx) => {
      // 为开新页面关掉的最早页面（可能是别的会话的）：成功、停下与出错的结果里都写明，不让模型以为它还开着
      let closedPageId: string | undefined;
      try {
        const targetUrl = args.url as string;
        const urlError = validateUrl(targetUrl, config);
        if (urlError) return JSON.stringify({ error: urlError });
        const { id, slot } = await getOrCreatePage(
          args.pageId as string | undefined,
          callCtx.sessionId,
          callCtx.signal,
          oldest => {
            closedPageId = oldest;
          },
        );
        return await usePage(id, slot, callCtx.signal, async send => {
          await send('goto', () =>
            slot.page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: config.defaultTimeout }),
          );
          if (args.waitFor) {
            await send('waitForSelector', () =>
              slot.page.waitForSelector(args.waitFor as string, { timeout: config.defaultTimeout }),
            );
          }
          slot.url = slot.page.url();
          slot.title = (await send('title', () => slot.page.title())).slice(0, 300); // 截断防超长 <title> 夹带注入
          browserPage.invalidate();
          const text = await send('evaluate', () => slot.page.evaluate(() => document.body?.innerText ?? ''));
          return JSON.stringify({
            pageId: id,
            closedPageId,
            title: slot.title,
            url: slot.url,
            text: wrapUntrustedContent(truncate(text), `网页 ${slot.url}`),
          });
        });
      } catch (err) {
        if (err instanceof StoppedOnPage) return JSON.stringify({ ...err.report, closedPageId });
        // 关掉最早的页面之后、还没有步骤发给新页面时停下：已经关了一页，照停下的结果交回，不报成一件都没做
        if (closedPageId !== undefined && callCtx.signal?.aborted) {
          return JSON.stringify({ ...stoppedReport(callCtx.signal.reason, [], true), closedPageId });
        }
        const msg = err instanceof Error ? err.message : String(err);
        // 启动了网络闸时，闸的拒绝与目标连不上在浏览器侧是同一个错误码，补一句说明
        return JSON.stringify({
          error:
            config.blockPrivate && msg.includes('net::ERR_SOCKS_CONNECTION_FAILED')
              ? `${msg}（浏览器网络闸未接通：目标是内网或本机地址时被 blockPrivate 拦截，目标无法解析、无法连接，或宿主配置的 network 段写错时也报此错）`
              : msg,
          closedPageId,
        });
      }
    },
  });

  // 2. 获取页面文本
  tools.use.register({
    groups: ['browser'],
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_get_text',
        description: '获取当前浏览器页面的文本内容。可通过 CSS 选择器获取特定元素。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            selector: { type: 'string', description: 'CSS 选择器（可选，获取特定元素文本）' },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const slot = ownPage(args.pageId, callCtx.sessionId);
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        const text = await usePage(args.pageId as string, slot, callCtx.signal, send =>
          send('evaluate', () =>
            args.selector
              ? slot.page.evaluate((sel: string) => {
                  const el = document.querySelector(sel) as HTMLElement | null;
                  return el?.innerText ?? `未找到元素: ${sel}`;
                }, args.selector as string)
              : slot.page.evaluate(() => document.body?.innerText ?? ''),
          ),
        );
        slot.lastAccess = Date.now();
        return JSON.stringify({ text: wrapUntrustedContent(truncate(text), `网页 ${slot.url}`) });
      } catch (err) {
        return failed(err);
      }
    },
  });

  // 3. 点击元素
  tools.use.register({
    groups: ['browser'],
    // 点击会话里共用的页面——见 browser_navigate 处的说明。
    policy: { level: 1, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_click',
        description: '在浏览器页面中点击指定的元素。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            selector: { type: 'string', description: '要点击的元素的 CSS 选择器' },
          },
          required: ['pageId', 'selector'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const slot = ownPage(args.pageId, callCtx.sessionId);
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        await usePage(args.pageId as string, slot, callCtx.signal, async send => {
          // 页面自己开出的窗口或标签页会把它压到后台，后台页不执行渲染，puppeteer 的点击等它进入视口会一直阻塞
          await send('bringToFront', () => slot.page.bringToFront());
          await send('click', () => slot.page.click(args.selector as string));
          await send('waitForNetworkIdle', () => slot.page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {}));
          slot.url = slot.page.url();
          slot.title = (await send('title', () => slot.page.title())).slice(0, 300); // 截断防超长 <title> 夹带注入
        });
        slot.lastAccess = Date.now();
        browserPage.invalidate();
        return JSON.stringify({ ok: true, url: slot.url, title: slot.title });
      } catch (err) {
        return failed(err);
      }
    },
  });

  // 4. 输入文本
  tools.use.register({
    groups: ['browser'],
    // 向会话里共用的页面输入文本（可能是在场的别人已登录的表单）。
    policy: { level: 1, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_type',
        description: '在浏览器页面的输入框中输入文本。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            selector: { type: 'string', description: '输入框的 CSS 选择器' },
            text: { type: 'string', description: '要输入的文本' },
            clear: { type: 'boolean', description: '是否先清空输入框（默认 true）' },
            submit: { type: 'boolean', description: '输入后是否按回车提交（默认 false）' },
          },
          required: ['pageId', 'selector', 'text'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const slot = ownPage(args.pageId, callCtx.sessionId);
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        const selector = args.selector as string;
        await usePage(args.pageId as string, slot, callCtx.signal, async send => {
          await send('bringToFront', () => slot.page.bringToFront()); // 同 browser_click
          if (args.clear !== false) await send('click', () => slot.page.click(selector, { clickCount: 3 }));
          // 同 page.type 先聚焦、再逐字发键，每个字之前看信号：同一页上还有别的调用在用时停下不关页，整段输入会把余下的字敲完
          await send('type', async () => {
            await slot.page.focus(selector);
            for (const char of args.text as string) {
              callCtx.signal?.throwIfAborted();
              await slot.page.keyboard.type(char);
            }
          });
          if (args.submit) {
            await send('press', () => slot.page.keyboard.press('Enter'));
            await send('waitForNetworkIdle', () => slot.page.waitForNetworkIdle({ timeout: 5000 }).catch(() => {}));
          }
        });
        slot.lastAccess = Date.now();
        return JSON.stringify({ ok: true });
      } catch (err) {
        return failed(err);
      }
    },
  });

  // 5. 截图
  tools.use.register({
    groups: ['browser'],
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_screenshot',
        description:
          '对当前浏览器页面截图。PNG 一律落盘，结果里恒带 storage_uri，可交给看图工具（如有）查看或用 send_attachment 发送；你能看图时截图同时随结果呈现给你。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            fullPage: { type: 'boolean', description: '是否截取整个页面（默认 false，仅视口）' },
            selector: { type: 'string', description: '仅截取指定元素（可选）' },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const slot = ownPage(args.pageId, callCtx.sessionId);
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        // 停下时截图卡住的，照旧由截图时限关掉这一代浏览器：不再等的只是这次调用
        const buffer = await usePage(args.pageId as string, slot, callCtx.signal, send =>
          withScreenshotTimeout(
            slot,
            (async () => {
              await send('bringToFront', () => slot.page.bringToFront()); // 同 browser_click：按选择器截图同样先等元素进入视口
              if (!args.selector) {
                return send('screenshot', () =>
                  slot.page.screenshot({ fullPage: args.fullPage === true, encoding: 'binary' }),
                );
              }
              const el = await send('$', () => slot.page.$(args.selector as string));
              return el ? send('screenshot', () => el.screenshot({ encoding: 'binary' })) : null;
            })(),
          ),
        );
        if (!buffer) return JSON.stringify({ error: `未找到元素: ${args.selector}` });
        slot.lastAccess = Date.now();
        const png = Buffer.from(buffer);
        // 交付形态（定死）：base64 绝不进 content——整张 PNG 的 base64 有几十万字符，
        // 模型看不到图，还会灌满上下文并落进历史。所以一律先落盘 tmp 根拿 URI，
        // content 恒带 storage_uri；调用方接得住图（agent 工具循环）时再把图随结果附上，
        // note 按两条路分别写实：接得住写「图已随结果附上」，接不住写「图未随结果附上」。
        // 文件名取内容 sha256 前 16 位：同一张图重截复用同一文件，零增量。
        // 只有落盘失败才退回只给 images。base64 只在真要交图的分支上现算。
        const digest = createHash('sha256').update(png).digest('hex').slice(0, 16);
        const uri = `tmp:/browser/${sessionDirName(callCtx.sessionId)}/shot-${digest}.png`;
        let storedUri: string | undefined;
        try {
          await storage.writeFile(uri, png);
          storedUri = uri;
        } catch (err) {
          logger.warn(`截图落盘失败: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (storedUri) {
          const meta = { ok: true, url: slot.url, size: png.length, storage_uri: storedUri };
          if (callCtx.acceptsImages) {
            return {
              content: JSON.stringify({
                ...meta,
                note: '图已随结果附上；若你看不到图，可把 storage_uri 交给看图工具（如有）或 send_attachment',
              }),
              images: [`data:image/png;base64,${png.toString('base64')}`],
            };
          }
          return JSON.stringify({
            ...meta,
            note: '图未随结果附上，可把 storage_uri 交给看图工具（如有）查看或 send_attachment 发送',
          });
        }
        if (callCtx.acceptsImages) {
          return {
            content: JSON.stringify({
              ok: true,
              url: slot.url,
              size: png.length,
              note: '截图落盘失败，图仅在本回合随结果呈现；历史中不保留图片本身，需要时重新截图',
            }),
            images: [`data:image/png;base64,${png.toString('base64')}`],
          };
        }
        return JSON.stringify({ error: '截图落盘失败，且调用方接不住图片' });
      } catch (err) {
        return failed(err);
      }
    },
  });

  // 6. 获取页面链接列表
  tools.use.register({
    groups: ['browser'],
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_get_links',
        description: '获取当前页面上的所有链接（a 标签），返回 href 和文本。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            limit: { type: 'number', description: '返回链接数量上限（默认 50）' },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const slot = ownPage(args.pageId, callCtx.sessionId);
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        const limit = (args.limit as number) || 50;
        const links = await usePage(args.pageId as string, slot, callCtx.signal, send =>
          send('evaluate', () =>
            slot.page.evaluate((max: number) => {
              const anchors = Array.from(document.querySelectorAll('a[href]'));
              return anchors.slice(0, max).map(a => ({
                text: (a as HTMLAnchorElement).innerText.trim().slice(0, 100),
                href: (a as HTMLAnchorElement).href,
              }));
            }, limit),
          ),
        );
        slot.lastAccess = Date.now();
        return JSON.stringify({ links: wrapUntrustedContent(JSON.stringify(links), `网页 ${slot.url}`) });
      } catch (err) {
        return failed(err);
      }
    },
  });

  // 7. 关闭页面
  tools.use.register({
    groups: ['browser'],
    // 关闭会话里在场的别人正在用的页面。
    policy: { level: 1, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_close_page',
        description: '关闭指定的浏览器页面。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '要关闭的页面 ID' },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      if (!ownPage(args.pageId, callCtx.sessionId)) return JSON.stringify({ error: '页面不存在' });
      // 页面先从表里摘掉、随即发出关闭（closePage 不抛错，失败只能是停下）；关闭一直不返回时（同一上下文里有截图在做、浏览器
      // 卡住）停下即不再等，交回关闭已发出
      try {
        await abortable(closePage(args.pageId as string), callCtx.signal);
        return JSON.stringify({ ok: true });
      } catch {
        return JSON.stringify(stoppedReport(callCtx.signal?.reason, ['close'], true));
      }
    },
  });

  // 会话删除时摘掉它的页面与上下文，在后台关掉上下文（页面随之关闭），不等关闭落定：浏览器卡住时关闭会一直排着，不能阻塞删除。
  // 页面与上下文记在根会话名下，删子会话不动它们
  caps.events.use.on('session:deleted', sessionId => {
    for (const pending of opening) if (pending.owner === sessionId) pending.deleted = true;
    const before = pages.size;
    for (const [id, slot] of pages) if (slot.owner === sessionId) pages.delete(id);
    if (pages.size < before) browserPage.invalidate();
    const context = contexts.get(sessionId);
    if (!context) return;
    contexts.delete(sessionId);
    context
      .then(c => c.close())
      .catch(err =>
        logger.warn(`关闭已删除会话的浏览器上下文失败: ${err instanceof Error ? err.message : String(err)}`),
      );
  });

  // ── 清理 ──

  lifecycle.use.onDispose(async () => {
    // 在途的启动先落定：还在启动的被启动器强杀、启动随之失败，启动完成还没交出的由它自己关掉那一代；它的失败已经交给
    // 发起它的那次工具调用
    await launching?.catch(() => {});
    // 闸先关：关浏览器要等它退出（不回关闭命令时等到宽限后强杀），这期间页面不再经闸连网。
    // 浏览器固定经闸连网，闸关了连接即失败，不会改为直连
    await gate?.close();
    gate = null;
    // 不逐页关页面：关浏览器本身关掉全部页面；浏览器无响应时逐页关闭每页都要等到 CDP 命令的时限，串起来清理要等很久
    pages.clear();
    if (browser) closeBrowser(browser);
    browser = null;
    await Promise.all(closing);
  });

  logger.info(`浏览器工具已启用 (headless=${config.headless}, maxPages=${config.maxPages})`);
}

// ──────────── 辅助函数 ────────────

/** 发给页面的一步：调用停下了就不发（抛停下的原因），发出的记下名字 */
type Send = <R>(name: string, run: () => Promise<R>) => Promise<R>;

/**
 * 调用停下时已经做了事（有步骤发给了页面，或 browser_navigate 为开新页面关掉了最早的页面），交回的结果：停下的原因、发出了
 * 哪几步（最后一步停下时可能还没做完，之后的没有发出）、这一页是否已关（从页面表里摘掉，pageId 失效）。不按一步都没做的失败报：
 * 停下的一轮也把工具结果存进历史，报成失败时模型以为没做，下一轮可能再做一遍（如再提交一次表单）
 */
function stoppedReport(reason: unknown, steps: readonly string[], pageClosed: boolean) {
  return {
    stopped: reason instanceof Error ? reason.message : String(reason),
    steps,
    pageClosed,
    note: `调用被停下：steps 是已发给页面的步骤，最后一步可能还没做完，之后的没有发出；${pageClosed ? '这一页已关闭，pageId 失效' : '同一页上还有别的调用在用，这一页还开着'}`,
  };
}

/** 已有步骤发给页面之后停下：report 是交回的结果（见 stoppedReport） */
class StoppedOnPage extends Error {
  constructor(readonly report: ReturnType<typeof stoppedReport>) {
    super(report.stopped);
  }
}

/** 工具失败时交回的结果：已有步骤发给页面之后停下的交回照实的报告，其余报错误 */
function failed(err: unknown): string {
  if (err instanceof StoppedOnPage) return JSON.stringify(err.report);
  return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
}

/**
 * URL 安全校验：协议白名单 + 内网/本地封锁
 * @returns 错误描述字符串；null 表示通过
 */
function validateUrl(rawUrl: string, config: BrowserConfig): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `URL 格式不合法: ${rawUrl}`;
  }

  const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!config.allowedProtocols.some(allowed => allowed === protocol)) {
    return `协议 "${protocol}" 不在允许列表 [${config.allowedProtocols.join(', ')}]`;
  }

  if (config.blockPrivate) {
    const host = parsed.hostname.toLowerCase();
    if (config.allowedHosts.includes(host)) return null; // 白名单跳过
    // 仅字符串级快判（不做 DNS 解析）；DNS 级判定由浏览器网络闸（openNetworkGate）负责。
    if (isPrivateHost(host)) {
      return `拒绝访问内网/本地地址 "${host}"（blockPrivate=true）`;
    }
  }
  return null;
}

// ── SSRF 闸：浏览器的全部连接经本进程的网络闸 ──

interface NetworkGate {
  readonly port: number;
  /** 停止监听并断开全部在途连接 */
  close(): Promise<void>;
}

const SOCKS_SUCCESS = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
/** 失败应答一律回「一般性失败」：浏览器对任何失败应答都报 net::ERR_SOCKS_CONNECTION_FAILED */
const SOCKS_FAILURE = Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]);
/** 问候与请求须在这个时限内收齐，否则断开：只连不发的连接不能一直占着闸 */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * 在 127.0.0.1 的随机端口启动浏览器网络闸：浏览器经 `--proxy-server` 把全部 TCP 连接交给它，页面、弹出窗口、
 * 各类 worker 的 http(s) 请求、重定向的每一跳与 WebSocket 都在内。只实现浏览器用到的那部分 SOCKS5：无认证 + CONNECT，
 * 目标只收域名形式（ATYP=3）——Chrome 一律以这种形式交出目标，IP 字面量也是（IPv6 不带方括号）。
 *
 * 端口先经 assertPortAllowed 判定，allowedHosts 里的主机也不例外。主机判定沿用 validateUrl 的 blockPrivate + allowedHosts：
 * allowedHosts 里的主机按名字直连；IP 字面量经 assertAddressesSafe 判定（按数值认，写法不限），按 canonicalAddress 连接；
 * 域名经 pinnedLookup 解析并判定全部地址，连接只用这次解析的结果，堵住 DNS 重绑定（判定时解析到公网、连接时再解析到内网）。
 * 判定遵循进程级网络策略（blockPrivate、denyCidrs 与 allowedPorts）；判定不过、解析失败或连不上都回失败应答。
 */
async function openNetworkGate(allowedHosts: readonly string[], logger: Logger): Promise<NetworkGate> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket): Socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    // 接通后的连接层错误（对端重置等）随 close 拆掉两端，浏览器侧以网络错误呈现
    socket.on('error', () => {});
    return socket;
  };

  function openUpstream(host: string, port: number): Socket {
    assertPortAllowed(port);
    const family = isIP(host);
    // allowedHosts 与 validateUrl 同一写法比较：IPv6 字面量带方括号
    if (allowedHosts.includes(family === 6 ? `[${host}]` : host)) return connect({ host, port });
    if (family) {
      assertAddressesSafe(host, [host]);
      return connect({ host: canonicalAddress(host), port });
    }
    return connect({ host, port, lookup: pinnedLookup });
  }

  function serve(client: Socket): void {
    let buf = Buffer.alloc(0);
    let greeted = false;
    // 问候与请求限时收齐；请求收齐即清掉，接通后的连接不受这个时限约束
    const handshake = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);
    client.once('close', () => clearTimeout(handshake));
    // 回失败应答后关闭连接：写完即销毁，不等对端关写端，否则对端不关时连接会半开留到停用
    const refuse = (reply: Buffer): void => {
      client.off('data', onData);
      client.end(reply, () => client.destroy());
    };
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (!greeted) {
        // 问候：VER NMETHODS METHODS…，只接受无认证（0x00）
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        if (buf[0] !== 5 || !buf.subarray(2, 2 + buf[1]).includes(0)) {
          refuse(Buffer.from([5, 0xff]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        buf = buf.subarray(2 + buf[1]);
        greeted = true;
      }
      // 请求：VER CMD RSV ATYP LEN HOST PORT，只接受 CONNECT + 域名形式
      if (buf.length < 5) return;
      if (buf[0] !== 5 || buf[1] !== 1 || buf[3] !== 3) {
        refuse(SOCKS_FAILURE);
        return;
      }
      if (buf.length < 7 + buf[4]) return;
      clearTimeout(handshake);
      client.off('data', onData);
      client.pause();
      const host = buf.toString('latin1', 5, 5 + buf[4]);
      const port = buf.readUInt16BE(5 + buf[4]);
      // 与请求同包到达、排在请求之后的数据，接通后先交给上游再接上转发
      const early = buf.subarray(7 + buf[4]);
      const fail = (err: unknown): void => {
        logger.debug(`浏览器网络闸未接通 ${host}:${port}: ${err instanceof Error ? err.message : String(err)}`);
        refuse(SOCKS_FAILURE);
      };
      let upstream: Socket;
      try {
        upstream = track(openUpstream(host, port));
      } catch (err) {
        fail(err);
        return;
      }
      // 浏览器先断开时（解析或连接还在途）一并销毁上游，不让它迟到接通后悬空
      client.once('close', () => upstream.destroy());
      upstream.once('error', fail);
      upstream.once('connect', () => {
        upstream.off('error', fail);
        upstream.once('close', () => client.destroy());
        client.write(SOCKS_SUCCESS);
        if (early.length > 0) upstream.write(early);
        client.pipe(upstream).pipe(client);
      });
    };
    client.on('data', onData);
  }

  const server = createServer(client => serve(track(client)));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', err => logger.warn(`浏览器网络闸出错: ${err.message}`));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
