import { randomUUID } from 'node:crypto';
import { events as eventsService } from '@aalis/api-events';
import { sessionAttachments } from '@aalis/api-media';
import { network as networkService } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { rootSessionOf, sessionManager as sessionManagerService } from '@aalis/api-session-manager';
import { tools as toolsService, wrapUntrustedContent } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  config as configService,
  definePlugin,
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
  BrowserHolder,
  bundledChromeInstallCommand,
  bundledChromePath,
  ChromiumLaunchError,
  installBundledChrome,
  launchChromium,
  type Page,
  type Target,
} from '@aalis/util-chromium';
import { newRequests } from './new-requests.js';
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
  title: string;
  lastAccess: number;
  tail: Promise<void>;
  /** 正在这一页上执行或排队、还没停下的调用数，见 usePage；页数到上限时只关它为 0 的页面，见 useOrOpenPage */
  users: number;
}

/** 正在开的页面；context 与 opened 发出开页命令时才有 */
interface Opening {
  owner: string;
  deleted: boolean;
  context?: BrowserContext;
  opened?: Promise<Page>;
}

/** 下载 Chrome 失败时报错里带的 stderr 结尾长度：命令行失败时先打一整屏用法，报错与调用栈在最后 */
const CLI_STDERR_TAIL = 1500;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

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
    min: 1,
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
    default: true,
    onInvalid: 'error',
    description: t('sandboxDescription'),
  },
  maxContentLength: {
    type: 'number',
    label: t('maxContentLengthLabel'),
    default: 50000,
    description: t('maxContentLengthDescription'),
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
});
type BrowserConfig = ConfigOf<typeof configSchema>;

// ──────────── 插件入口 ────────────

/** 插件名：也是截图在会话附件元信息里记的来历 */
const NAME = '@aalis/plugin-tool-browser';

// tools / webui-server 全部声明为 optional：登记面在提供者缺席时排队，上线后自动补挂，
// 不必把激活闸架在它们身上。会话附件仅截图落盘用（缺席时截图只随结果交给接得住图的调用方），
// process 仅首次自动下载 Chrome 时用（缺席则自动下载这步不可用），session-manager 仅取根会话用（缺席时按调用所在的会话）。
// network 必需：浏览器经它给本实例的本机代理联网，下载 Chrome 的子进程的代理变量也由它按本实例的出口给。
const uses = {
  config: configService,
  logger: loggerService,
  lifecycle: lifecycleService,
  events: eventsService,
  network: networkService,
  tools: optional(toolsService),
  sessionManager: optional(sessionManagerService),
  webui: optional(webuiServer),
  proc: optional(processService),
  attachments: optional(sessionAttachments),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: NAME,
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

  const pages = new Map<string, PageSlot>();
  // 从页面表摘掉后，到页面或它的上下文真正关闭为止仍占名额。
  const occupied = new Set<{ owner: string }>();
  /**
   * 各根会话的浏览器上下文：登录态（cookie、localStorage、缓存）归它，它的页面都开在里面。按需建，同一会话并发的首次开页
   * 共用同一次创建；浏览器重启时随页面表一起清掉，在新的浏览器上重建
   */
  const contexts = new Map<string, Promise<BrowserContext>>();
  /**
   * 正在开的页面与它所属的根会话：开好之前这个会话被删了（见 session:deleted），不登记。还没登记进页面表的这些页面也算进页数，
   * 见 useOrOpenPage
   */
  const opening = new Set<Opening>();
  /** 宿主自己开的页面的目标，见 closePopup */
  const hosted = new WeakSet<Target>();

  /**
   * 页面与登录态归打开它的根会话：子会话取根会话，与它共用。会话管理不在、会话不在会话表里（工作流、mcp-server 等）时按调用所在的
   * 会话自己算，没有会话的调用为空串，只与同样没有会话的调用共用
   */
  function ownerOf(sessionId: string): string {
    const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
    return (sm && rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.id) ?? sessionId;
  }

  /** 调用所在的根会话打开的页面；别的会话打开的与不存在的一样，取不到 */
  function ownPage(pageId: string, owner: string): PageSlot | undefined {
    const slot = pages.get(pageId);
    return slot?.owner === owner ? slot : undefined;
  }

  /**
   * 这个根会话的浏览器上下文，没有就建；建不成的不留，下次调用重建。页面触发的下载（附件响应、带 download 的链接）一律不许：
   * 工具里没有要靠浏览器下载的，放行的话浏览器会把文件写进本机的下载目录
   */
  function contextOf(b: Browser, owner: string): Promise<BrowserContext> {
    const held = contexts.get(owner);
    if (held) return held;
    const created = b.createBrowserContext({ downloadBehavior: { policy: 'deny' } });
    contexts.set(owner, created);
    created.catch(() => {
      if (contexts.get(owner) === created) contexts.delete(owner);
    });
    return created;
  }

  /**
   * 会话的上下文里只留宿主开的页面，别的随即关掉：网页自己开出的窗口（window.open、target=_blank，连同这样开出的窗口再开的）不进
   * 页面表，工具取不到也关不掉，开着会一直留到浏览器关闭。不按开启者认：开它的页面可能已经关掉，这时没有开启者。宿主开的页面在
   * 开页返回之前就报上来，等这个上下文里在途的开页都落定再认。浏览器自带的那一页在没有 id 的默认上下文里，不动。
   * 不经 target.page() 关：它要等渲染进程作答，而载入提交之前 Chrome 压着发给渲染进程的命令不送，网址不应答时一直等不到
   */
  async function closePopup(target: Target): Promise<void> {
    const context = target.browserContext();
    if (target.type() !== 'page' || !context.id) return;
    const opener = target.opener()?.url().slice(0, 200) ?? '网页';
    await Promise.allSettled([...opening].map(pending => pending.context === context && pending.opened));
    if (hosted.has(target)) return;
    const session = await target.createCDPSession();
    const { targetInfo } = await session.send('Target.getTargetInfo');
    logger.debug(`关掉 ${opener} 开出的新窗口`);
    await session.connection()?.send('Target.closeTarget', { targetId: targetInfo.targetId });
  }

  function forgetPage(id: string) {
    if (pages.delete(id)) browserPage.invalidate();
  }
  function discardPage(id: string) {
    void closePage(id).catch(err => logger.warn('关闭页面失败', err));
  }
  /** 关掉一个页面；不在表里回 false。先从表里摘掉，关闭落定之前就已取不到 */
  async function closePage(id: string): Promise<boolean> {
    const slot = pages.get(id);
    if (!slot) return false;
    forgetPage(id);
    await abortable(slot.page.close(), holder.lost);
    occupied.delete(slot);
    return true;
  }

  /**
   * 同一页的调用按顺序执行，避免聚焦与逐字输入之间被另一次操作切走焦点。
   * 调用停下时立即返回，只有最后一个使用者停下才关页。在途步骤可能仍在执行，
   * 所以下一次操作等 work 落定。每一步经 send 检查中止信号并记下已发出的步骤。浏览器断开时同样立即返回，报断开。
   */
  async function usePage<T>(
    id: string,
    slot: PageSlot,
    signal: AbortSignal | undefined,
    work: (send: Send) => Promise<T>,
  ): Promise<T> {
    // 停下的那一刻就不算在用：同一信号一起停下的几次调用，最后一次看到没人在用、关掉这一页
    const stop = () => {
      if (--slot.users === 0) discardPage(id);
    };
    signal?.throwIfAborted();
    slot.users++;
    signal?.addEventListener('abort', stop, { once: true });
    const steps: string[] = [];
    const send: Send = (name, run) => {
      signal?.throwIfAborted();
      steps.push(name);
      return run();
    };
    try {
      const pending = slot.tail.then(() => {
        if (pages.get(id) !== slot) throw new Error('页面不存在');
        return work(send);
      });
      // 结果与错误交给各自的调用方，队尾只记录完成时机。
      slot.tail = pending.then(
        () => {},
        () => {},
      );
      // 页面表里的都在手上这一代浏览器上：换代时表已清空
      return await abortable(abortable(pending, holder.lost), signal);
    } catch (err) {
      // 页面关没关按交回这一刻的页面表算：同一信号一起停下的几次调用，最后一次停下时关页，这时都已关
      if (signal?.aborted && steps.length)
        throw new StoppedOnPage(stoppedReport(signal.reason, steps, pages.get(id) !== slot));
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
            url: listedUrl(slot.page.url()),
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
    // import node:child_process。停用时由 process 服务停掉下载。输出按管道收，不写进宿主的终端，全文进
    // 调试日志；失败的报错带上 stderr 的结尾与手动安装的命令
    await installBundledChrome(async ({ args, env, timeoutMs }) => {
      const result = await proc
        .spawn(process.execPath, args, {
          env: caps.network.use.childEnv(env),
          timeout: timeoutMs,
          signal: lifecycle.use.signal,
        })
        .wait();
      logger.debug(`下载 Chrome 的输出:\n${result.stdout}${result.stderr}`);
      if (result.code !== 0) {
        const detail = result.stderr || `退出码 ${result.code}，信号 ${result.signal}`;
        throw new Error(`下载 Chrome 失败：${detail.slice(-CLI_STDERR_TAIL)}`);
      }
      return result.stdout;
    }).catch((err: unknown) => {
      throw new Error(`${errorText(err)}；可手动安装：${bundledChromeInstallCommand('chrome')}`, { cause: err });
    });
    logger.info('Chrome 下载完成');
  }

  // 浏览器的单飞启动、判活、停用后拒起、换代与清理归持有者（见 util-chromium 的 holder.ts），停用判定看这次激活的信号
  const holder = new BrowserHolder({
    launch: launchBrowser,
    signal: lifecycle.use.signal,
    stoppedMessage: '浏览器工具已停用',
    lostMessage: '浏览器已断开，全部页面随之关闭、登录态清空；需重新 browser_navigate 打开页面',
    // 换代时页面表与各会话的上下文一起清：否则列出的是已经不存在的死页面，开页也会落到旧浏览器的上下文上
    onRetire: () => {
      pages.clear();
      occupied.clear();
      contexts.clear();
      browserPage.invalidate();
    },
    logger,
  });

  async function launchBrowser(): Promise<Browser> {
    try {
      // 每次启动都经网络服务给本实例的本机代理联网：目标按出口策略判，判过的按本实例的出口转出。取不到代理地址（出口没有
      // 定义、出口策略写错）时不启动浏览器
      const proxy = await caps.network.use.publicProxy();
      if (!config.executablePath) {
        await ensureChrome();
      }
      // 信号、管道与沙箱参数由共用启动器给，浏览器在插件停用时关；启动途中停用时启动器强杀正在启动的浏览器
      const instance = await launchChromium({
        headless: config.headless,
        executablePath: config.executablePath,
        viewport: { width: config.viewportWidth, height: config.viewportHeight },
        args: [
          `--proxy-server=${proxy}`,
          // Chrome 默认让 localhost、回环与链路本地地址绕过代理，<-loopback> 撤掉这条默认，它们同样经代理
          '--proxy-bypass-list=<-loopback>',
          // WebRTC 的 UDP 不走代理：只许它经代理连接（即只剩经代理的 TCP）
          '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        ],
        // 单条 CDP 命令的时限（puppeteer 默认 180 秒）。正常操作里最长的单条命令是等选择器与导航，都受 defaultTimeout 约束；
        // 取它的两倍，让操作自己的超时先报，一直阻塞的命令以此为上限。defaultTimeout 为 0（不设时限）时它也是 0，同样不设时限
        protocolTimeout: config.defaultTimeout * 2,
        sandbox: config.sandbox,
        signal: lifecycle.use.signal,
        // 窗口这时自己关掉了的，关它会失败
        onTarget: target => void closePopup(target).catch(() => {}),
        logger,
      });
      logger.info('浏览器已启动');
      return instance;
    } catch (err) {
      // 下载 Chrome 或启动途中插件被停用（下载随之中止，正在启动的浏览器被强杀）：不当成启动失败，持有者改报停用
      if (lifecycle.use.signal.aborted) throw err;
      const msg = errorText(err);
      logger.error(`启动浏览器失败: ${msg}`);
      // 只在带沙箱而 Chromium 本身启动失败时提沙箱。不附安装 Chrome 的命令：启动失败的原因不止没装，自带的没装时启动器的
      // 报错已写明安装命令，自动下载失败的已附上
      const sandboxHint =
        config.sandbox && err instanceof ChromiumLaunchError
          ? '；若是沙箱不可用（如 Linux 上以 root 运行、容器里、Ubuntu 23.10 起的缺省设置），可在浏览器工具的配置里关掉「Chromium 沙箱」（sandbox）'
          : '';
      throw new Error(`浏览器启动失败：${msg}${sandboxHint}`);
    }
  }

  /**
   * 截图（含切前台与找元素）的时限，取 defaultTimeout；为 0 时不设时限，与 puppeteer 对 0 的约定一致。
   * 截图卡住（如渲染进程卡死）时底层调用一直未返回，并持有这一页所在上下文（每个根会话一个）的截图锁，同一上下文里开新页、
   * 关页面与别的截图都排在它后面；渲染进程卡死时，同一个浏览器里别的上下文发出的截图命令也不返回（离线渲染上实测，见
   * util-chromium 的 engine.ts）。所以时限一到就关掉这一代浏览器（不等关闭落定，停用时等；一直未返回的 CDP 调用随连接断开
   * 失败，它们持有的锁随之释放），而不只是让这次调用先失败。已不是当前这一代的（崩溃后已重启、已被关掉），关闭不归这里
   */
  async function withScreenshotTimeout<T>(slot: PageSlot, capture: Promise<T>): Promise<T> {
    if (!config.defaultTimeout) return capture;
    const instance = slot.page.browser();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (holder.retire(instance)) {
          logger.warn(`截图超过 ${config.defaultTimeout}ms 未完成，关闭这一代浏览器，下次调用时重新启动`);
        }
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

  // ── 复用或新开页面 ──

  /**
   * 在调用所在的根会话打开的这个页面上做事（见 usePage）；没有给、不存在或是别的会话打开的，开一个新页面在上面做。取到页面
   * （复用的，或新开、登记进页面表的）与 usePage 记上在用在同一拍里，中间不等待：别的调用为开新页面腾位置时，不会把它当成没有
   * 调用在用。页数是尚未关闭的加上正在开、还没登记的（opening，含这一次）：开页之前同一拍里记进 opening 占住名额，开页失败或登记进页面表时摘掉。
   * 开页中止时，等实际开页失败或关掉迟到的页面再释放名额，几次同时开新页面时开出来的页数也不超过上限。页数超过上限时先关掉页面表里没有调用在用的
   * 页面中最久没访问的那一页（正在开的不在页面表里，算在用），经 closed 交出它的 pageId：之后开页成功、停下还是出错，这一页都已
   * 关掉；挑不出能关的就一页不关，报错。开页的每一步都理会调用的中止信号，断开时不再等。新开的页面的 pageId
   * 只随 work 的结果交出：出错时没有交出，这一页没有别的调用在用就关掉，不留在页面表里占着页数（停下的已在 usePage 里关过）
   */
  async function useOrOpenPage<T>(
    id: string | undefined,
    sessionId: string,
    signal: AbortSignal | undefined,
    closed: (oldest: string) => void,
    work: (send: Send, id: string, slot: PageSlot) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const owner = ownerOf(sessionId);
    const own = id && ownPage(id, owner);
    if (own) {
      own.lastAccess = Date.now();
      return usePage(id, own, signal, send => work(send, id, own));
    }

    // 所属的根会话先定下：下面要等关页面、启动浏览器、建上下文与开页面，这期间会话可能被删
    const pending: Opening = { owner, deleted: false };
    let closingLate = false;
    opening.add(pending);
    try {
      if (occupied.size + opening.size > config.maxPages) {
        let oldest: string | null = null;
        let oldestTime = Infinity;
        for (const [k, v] of pages) {
          if (v.users === 0 && v.lastAccess < oldestTime) {
            oldest = k;
            oldestTime = v.lastAccess;
          }
        }
        if (!oldest) {
          throw new Error(
            `页数已到上限 ${config.maxPages}，开着的页面都有调用在用、关不了：稍后再开新页面，或带 pageId 在本会话已开的页面上导航`,
          );
        }
        // 先从表里摘掉；关闭一直不返回时（那个上下文里有截图在做、浏览器卡住）停下即不再等
        closed(oldest);
        await abortable(closePage(oldest), signal);
      }

      // 共用的启动与上下文只停止等待、不打断：启动归插件的生命周期管，同时在等的别的调用还要用它们
      const b = await abortable(holder.get(), signal);
      const { lost } = holder;
      // 会话已删除就不再为它建上下文
      if (pending.deleted) throw new Error('调用所在的会话已删除');
      // 每页独占一个窗口：同一窗口里的标签页会互相压到后台，而后台页上的点击等操作会一直阻塞（见 browser_click）
      const context = await abortable(abortable(contextOf(b, pending.owner), lost), signal);
      if (pending.deleted) throw new Error('调用所在的会话已删除');
      const opened = context.newPage({ type: 'window' }).then(page => {
        hosted.add(page.target());
        return page;
      });
      pending.context = context;
      pending.opened = opened;
      // 开页排在同一上下文里在做的截图后面：停下时不再等，页面开好后关掉、不登记
      let page: Page | undefined;
      try {
        page = await abortable(abortable(opened, lost), signal);
        if (holder.current !== b) throw new Error('开页失败，浏览器已换代');
      } catch (err) {
        // 停下时还没开好的、开好时浏览器已换代的，关掉这一页才还名额，浏览器断开了随即还；开页自己失败的没有页面要关
        if (signal?.aborted || page) {
          closingLate = true;
          const lateClosed = opened.then(
            late => late.close().catch(err => logger.warn('关闭迟到的页面失败', err)),
            () => {},
          );
          void abortable(lateClosed, lost)
            .catch(() => {})
            .finally(() => opening.delete(pending));
        }
        throw err;
      }
      // 开页途中会话被删：删除时已关掉它的上下文，这一页随之关闭，不登记
      if (pending.deleted) throw new Error('调用所在的会话已删除');
      page.setDefaultTimeout(config.defaultTimeout);
      // 随机串而不是递增序号：序号的空档会透露别的会话开过几页
      const newId = `page_${randomUUID().slice(0, 8)}`;
      // 页面弹出的对话框（alert、confirm、prompt）关掉，离开页面的确认（beforeunload）放行：对话框开着时页面停在它上面，
      // 载入、取正文与截图都等到超时。对话框的文字是网页写的，不进工具结果，截断后记进调试日志
      page.on('dialog', dialog => {
        logger.debug(
          `关掉页面 ${newId} 弹出的 ${dialog.type()} 对话框: ${JSON.stringify(dialog.message().slice(0, 200))}`,
        );
        void (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(err =>
          logger.debug(`关掉页面 ${newId} 的对话框失败`, err),
        );
      });
      const slot: PageSlot = {
        page,
        owner: pending.owner,
        title: '',
        lastAccess: Date.now(),
        users: 0,
        tail: Promise.resolve(),
      };
      occupied.add(slot);
      page.on('close', () => {
        occupied.delete(slot);
        forgetPage(newId);
      });
      // 页面自己跳转时标题跟着地址换：换地址的当下新页面的标题可能还没解析出来，载入正文之后再取一次
      const navigated = () => {
        browserPage.invalidate();
        refreshTitle(slot, (_, run) => run()).then(
          () => browserPage.invalidate(),
          () => {}, // 页面这时关掉了，它也不在列表里了
        );
      };
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) navigated();
      });
      page.on('domcontentloaded', navigated);
      pages.set(newId, slot);
      browserPage.invalidate();
      // 不等 work 做完：finally 在登记的同一拍里把它从 opening 摘掉，这一页不会在页面表与 opening 里重复算
      return usePage(newId, slot, signal, send => work(send, newId, slot)).catch((err: unknown) => {
        if (slot.users === 0) discardPage(newId);
        throw err;
      });
    } finally {
      if (!closingLate) opening.delete(pending);
    }
  }

  async function refreshTitle(slot: PageSlot, send: Send) {
    slot.title = await send('title', () => isolatedWorld(slot.page).evaluate(clippedTitle));
  }

  /** 元素（没给选择器时是正文）的文字，截断到 maxContentLength */
  const pageText = (slot: PageSlot, send: Send, selector?: string) =>
    send('evaluate', () => isolatedWorld(slot.page).evaluate(clippedText, config.maxContentLength, selector));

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
    // 带着别人在这个会话里登录的身份访问网站，所以动页面的（点击、输入、关闭）1 级起可用。打开网页谁都能用：目标由网络服务的本机
    // 代理按出口策略判，网页在 Chromium 沙箱里跑，但仍会占用进程级共享的页面槽位（maxPages）。
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'browser_navigate',
        description:
          '在浏览器中打开指定 URL。返回页面标题和文本内容摘要。开新页面时页面数已到上限，先关掉最久没访问、没有调用在用的页面，' +
          '结果里的 closedPageId 写明关了哪一页（停下、出错时也写），那个 pageId 随之失效；页面都有调用在用时不开新页面，报错。',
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
      const { url: targetUrl, pageId, waitFor } = args as { url: string; pageId?: string; waitFor?: string };
      // 为开新页面关掉的最早页面（可能是别的会话的）：成功、停下与出错的结果里都写明，不让模型以为它还开着
      let closedPageId: string | undefined;
      try {
        const urlError = validateUrl(targetUrl, config);
        if (urlError) return JSON.stringify({ error: urlError });
        return await useOrOpenPage(
          pageId,
          callCtx.sessionId,
          callCtx.signal,
          oldest => {
            closedPageId = oldest;
          },
          async (send, id, slot) => {
            await send('goto', () => slot.page.goto(targetUrl, { waitUntil: 'networkidle2' }));
            if (waitFor) {
              const element = await send('waitForSelector', () => slot.page.waitForSelector(waitFor));
              await element?.dispose();
            }
            await refreshTitle(slot, send);
            browserPage.invalidate();
            const text = await pageText(slot, send);
            const url = pageUrl(slot.page);
            return JSON.stringify({
              pageId: id,
              closedPageId,
              title: slot.title,
              url,
              text: wrapUntrustedContent(text, `网页 ${url}`),
            });
          },
        );
      } catch (err) {
        if (err instanceof StoppedOnPage) return JSON.stringify({ ...err.report, closedPageId });
        // 关掉最早的页面之后、还没有步骤发给新页面时停下：已经关了一页，照停下的结果交回，不报成一件都没做
        if (closedPageId !== undefined && callCtx.signal?.aborted) {
          return JSON.stringify({ ...stoppedReport(callCtx.signal.reason, [], true), closedPageId });
        }
        return JSON.stringify({ error: errorText(err), closedPageId });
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
      const { pageId, selector } = args as { pageId: string; selector?: string };
      const slot = ownPage(pageId, ownerOf(callCtx.sessionId));
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        return await usePage(pageId, slot, callCtx.signal, async send => {
          const text = await pageText(slot, send, selector);
          slot.lastAccess = Date.now();
          return JSON.stringify({ text: wrapUntrustedContent(text, `网页 ${slot.page.url()}`) });
        });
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
      const { pageId, selector } = args as { pageId: string; selector: string };
      const slot = ownPage(pageId, ownerOf(callCtx.sessionId));
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        return await usePage(pageId, slot, callCtx.signal, async send => {
          // 页面自己开出的窗口或标签页会把它压到后台，后台页不执行渲染，puppeteer 的点击等它进入视口会一直阻塞
          await send('bringToFront', () => slot.page.bringToFront());
          using requests = newRequests(slot.page);
          await send('click', () => slot.page.click(selector));
          await send('waitForNetworkIdle', () => requests.quiet());
          await refreshTitle(slot, send);
          slot.lastAccess = Date.now();
          browserPage.invalidate();
          return JSON.stringify({ ok: true, url: pageUrl(slot.page), title: slot.title });
        });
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
      type TypeArgs = { pageId: string; selector: string; text: string; clear?: boolean; submit?: boolean };
      const { pageId, selector, text, clear = true, submit } = args as TypeArgs;
      const slot = ownPage(pageId, ownerOf(callCtx.sessionId));
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        await usePage(pageId, slot, callCtx.signal, async send => {
          await send('bringToFront', () => slot.page.bringToFront()); // 同 browser_click
          // 页面响应按键时可能把选择器和焦点一起移走，始终核对最初的元素。元素在隔离环境里取，核对随之在那里执行：
          // 网页改写 focus、matches 等，影响不到结果，抛出多长的错也不会传回来
          const target = await send('$', async () => {
            const root = await isolatedWorld(slot.page).evaluateHandle(() => document);
            return root.$(selector).finally(() => root.dispose());
          });
          if (!target) throw new Error(`未找到元素：${selector}`);
          const prepare = async (action: 'selectAll' | 'focus' | 'check') => {
            callCtx.signal?.throwIfAborted();
            await target.evaluate((el, mode) => {
              if (!(el instanceof HTMLElement)) throw new Error('目标元素不可编辑');
              const input = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
              if (mode !== 'check') el.focus();
              if (
                (el instanceof HTMLInputElement &&
                  !['text', 'search', 'tel', 'url', 'email', 'password', 'number'].includes(el.type)) ||
                (input ? el.matches(':disabled') || el.readOnly : !el.isContentEditable)
              )
                throw new Error('目标元素不可编辑');
              if (mode === 'selectAll') {
                if (input) el.select();
                else window.getSelection()!.selectAllChildren(el);
              }
              if ((el.getRootNode() as Document | ShadowRoot).activeElement !== el)
                throw new Error('目标元素未获得焦点');
            }, action);
            callCtx.signal?.throwIfAborted();
          };
          try {
            if (clear) {
              await send('selectAll', () => prepare('selectAll'));
              await send('press', () => slot.page.keyboard.press('Backspace'));
            }
            await send('type', async () => {
              let action: 'focus' | 'check' = clear ? 'check' : 'focus';
              if (!clear && !text) await prepare('focus');
              for (const char of text) {
                await prepare(action);
                await slot.page.keyboard.type(char);
                action = 'check';
              }
            });
            if (submit) {
              await prepare('check');
              using requests = newRequests(slot.page);
              await send('press', () => slot.page.keyboard.press('Enter'));
              await send('waitForNetworkIdle', () => requests.quiet());
              await refreshTitle(slot, send);
              browserPage.invalidate();
            }
          } finally {
            await target.dispose();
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
          '对当前浏览器页面截图。存入会话附件后返回 ref，可交给看图工具或 send_attachment。调用方能接收图片时同时返回 PNG。没有会话附件服务或存储失败时，只能返回图片，不带 ref。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            fullPage: {
              type: 'boolean',
              description: '是否截取整个页面（默认 false，仅视口）。太大的只截左上一块，结果的 warnings 里写明',
            },
            selector: { type: 'string', description: '仅截取指定元素（可选）' },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { pageId, selector, fullPage = false } = args as { pageId: string; selector?: string; fullPage?: boolean };
      const slot = ownPage(pageId, ownerOf(callCtx.sessionId));
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      const warnings: string[] = [];
      /** 超过上限的，交回只截左上一块的范围、写进 warnings；没超过的不给范围，照原样截 */
      const limited = (size: { width: number; height: number } | null) => {
        if (!size) return undefined;
        const width = Math.min(size.width, MAX_SHOT_SIDE);
        const height = Math.min(size.height, MAX_SHOT_SIDE, Math.floor(MAX_SHOT_PIXELS / width));
        if (width === size.width && height === size.height) return undefined;
        const shown = (w: number, h: number) => `${Math.round(w)}×${Math.round(h)}`;
        warnings.push(
          `要截的有 ${shown(size.width, size.height)} 像素，超过上限，只截了左上 ${shown(width, height)} 的一块。要看别的，用 selector 截其中一块。`,
        );
        return { x: 0, y: 0, width, height };
      };
      // 子会话共享根会话的页面，截图却写进调用所在会话。任一方删除都不再写入。
      let deleted = false;
      const unsubscribe = caps.events.use.on('session:deleted', id => {
        if (id === callCtx.sessionId || id === slot.owner) deleted = true;
      });
      try {
        // 停下时截图卡住的，照旧由截图时限关掉这一代浏览器：不再等的只是这次调用
        return await usePage(pageId, slot, callCtx.signal, async send => {
          const buffer = await withScreenshotTimeout(
            slot,
            (async () => {
              await send('bringToFront', () => slot.page.bringToFront()); // 同 browser_click：按选择器截图同样先等元素进入视口
              if (!selector) {
                return send('screenshot', async () => {
                  const clip = fullPage ? limited(await isolatedWorld(slot.page).evaluate(pageSize)) : undefined;
                  return slot.page.screenshot(clip ? { clip, encoding: 'binary' } : { fullPage, encoding: 'binary' });
                });
              }
              const el = await send('$', () => slot.page.$(selector));
              if (!el) return null;
              try {
                return await send('screenshot', async () =>
                  el.screenshot({ clip: limited(await el.boundingBox()), encoding: 'binary' }),
                );
              } finally {
                await el.dispose();
              }
            })(),
          );
          callCtx.signal?.throwIfAborted();
          if (deleted) throw new Error('会话已删除');
          if (!buffer) return JSON.stringify({ error: `未找到元素：${selector}` });
          slot.lastAccess = Date.now();
          const png = Buffer.from(buffer);
          const url = pageUrl(slot.page);
          // 交付形态（定死）：base64 绝不进 content——整张 PNG 的 base64 有几十万字符，
          // 模型看不到图，还会灌满上下文并落进历史。所以一律先存成调用所在会话的附件拿 URI，
          // 存成功时 content 带 ref；调用方接得住图（agent 工具循环）时再把图随结果附上，
          // note 按两条路分别写实：接得住写「图已随结果附上」，接不住写「图未随结果附上」。
          // 同一张图重截是同一份附件，零增量。只有落盘失败才退回只给 images。base64 只在真要交图的分支上现算。
          let storedUri: string | undefined;
          try {
            storedUri = await caps.attachments.use.write(
              callCtx.sessionId,
              { kind: 'image', bytes: png, name: 'screenshot' },
              { from: NAME },
            );
          } catch (err) {
            logger.warn(`截图落盘失败: ${errorText(err)}`);
          }
          const meta = {
            ok: true,
            url,
            size: png.length,
            ref: storedUri,
            warnings: warnings.length > 0 ? warnings : undefined,
          };
          if (!callCtx.acceptsImages) {
            if (!storedUri) return JSON.stringify({ error: '截图落盘失败，且调用方接不住图片' });
            return JSON.stringify({
              ...meta,
              note: '图未随结果附上，可把 ref 交给看图工具（如有）查看或 send_attachment 发送',
            });
          }
          return {
            content: JSON.stringify({
              ...meta,
              note: storedUri
                ? '图已随结果附上；若你看不到图，可把 ref 交给看图工具（如有）或 send_attachment'
                : '截图落盘失败，图仅在本回合随结果呈现；历史中不保留图片本身，需要时重新截图',
            }),
            images: [`data:image/png;base64,${png.toString('base64')}`],
          };
        });
      } catch (err) {
        return failed(err);
      } finally {
        unsubscribe();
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
        description:
          '获取当前页面上的链接（a 标签），返回 href 和文本。没列全时 total 写明一共有几个，要看后面的把 limit 调大。',
        parameters: {
          type: 'object',
          properties: {
            pageId: { type: 'string', description: '页面 ID' },
            limit: { type: 'integer', description: `返回链接数量上限（默认 50，最多 ${MAX_LINKS}）` },
          },
          required: ['pageId'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { pageId, limit = 50 } = args as { pageId: string; limit?: number };
      const slot = ownPage(pageId, ownerOf(callCtx.sessionId));
      if (!slot) return JSON.stringify({ error: '页面不存在' });
      try {
        if (limit < 0 || limit > MAX_LINKS)
          return JSON.stringify({ error: `链接数量上限须为 0 到 ${MAX_LINKS} 的整数` });
        return await usePage(pageId, slot, callCtx.signal, async send => {
          const found = await send('evaluate', () => isolatedWorld(slot.page).evaluate(clippedLinks, limit));
          const links = found.links.map(({ text, href, length }) => ({ text, href: markedUrl(href, length) }));
          slot.lastAccess = Date.now();
          return JSON.stringify({
            total: found.total > links.length ? found.total : undefined,
            links: wrapUntrustedContent(JSON.stringify(links), `网页 ${slot.page.url()}`),
          });
        });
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
      const { pageId } = args as { pageId: string };
      if (!ownPage(pageId, ownerOf(callCtx.sessionId))) return JSON.stringify({ error: '页面不存在' });
      try {
        callCtx.signal?.throwIfAborted();
        await abortable(closePage(pageId), callCtx.signal);
        return JSON.stringify({ ok: true });
      } catch (err) {
        if (!callCtx.signal?.aborted || pages.has(pageId)) return failed(err);
        return JSON.stringify(stoppedReport(callCtx.signal.reason, ['close'], true));
      }
    },
  });

  // 会话删除时摘掉它的页面与上下文，在后台关掉上下文（页面随之关闭），不等关闭落定：浏览器卡住时关闭会一直排着，不能阻塞删除。
  // 页面与上下文记在根会话名下，删子会话不动它们
  caps.events.use.on('session:deleted', sessionId => {
    const context = contexts.get(sessionId);
    for (const pending of opening) {
      if (pending.owner !== sessionId) continue;
      pending.deleted = true;
      // 开页可能先于上下文关闭返回。把名额交给正在关闭的上下文，开页结束时不再释放它。
      if (context && pending.opened) {
        opening.delete(pending);
        occupied.add(pending);
      }
    }
    const closing = context ? [...occupied].filter(slot => slot.owner === sessionId) : [];
    const before = pages.size;
    for (const [id, slot] of pages) if (slot.owner === sessionId) pages.delete(id);
    if (pages.size < before) browserPage.invalidate();
    if (!context) return;
    contexts.delete(sessionId);
    context
      .then(async c => {
        await c.close();
        for (const slot of closing) occupied.delete(slot);
      })
      .catch(err => logger.warn(`关闭已删除会话的浏览器上下文失败: ${errorText(err)}`));
  });

  // ── 清理 ──

  // 在途的启动先落定（还在启动的被启动器强杀，启动完成还没交出的由持有者关掉），再关浏览器、等这一代发起的关闭都落定。
  // 不逐页关页面：关浏览器本身关掉全部页面；浏览器无响应时逐页关闭每页都要等到 CDP 命令的时限，串起来清理要等很久
  lifecycle.use.onDispose(() => holder.dispose());

  logger.info(`浏览器工具已启用 (headless=${config.headless}, maxPages=${config.maxPages})`);
}

// ──────────── 辅助函数 ────────────

/**
 * 页面的隔离环境：DOM 与网页共用，String、Array 等内建各有一份，网页改写自己的影响不到。标题、正文与链接在这里面截断之后才交回，
 * 网页给多长都由渲染它的进程承担，宿主只收截断后的。puppeteer 的 page.title() 就在它里面执行；公开的 evaluate 都在网页自己的
 * 环境里执行，取它的 isolatedRealm 没有写进公开的类型
 */
function isolatedWorld(page: Page): Pick<Page, 'evaluate' | 'evaluateHandle'> {
  return (page.mainFrame() as unknown as { isolatedRealm(): ReturnType<typeof isolatedWorld> }).isolatedRealm();
}

/** 在页面里执行：标题的前 300 字，防超长 <title> 夹带注入。按码点算，300 个码点至多 600 个码元，不展开整个标题 */
const clippedTitle = () => Array.from(document.title.slice(0, 600)).slice(0, 300).join('');

/** 在页面里执行：元素（没给选择器时是正文）的文字，超过 max 字（按码点）的截断、写明总长 */
const clippedText = (max: number, selector?: string) => {
  const el = selector ? document.querySelector<HTMLElement>(selector) : document.body;
  if (selector && !el) throw new Error(`未找到元素：${selector}`);
  const text = el?.innerText ?? el?.textContent ?? '';
  if (text.length <= max) return text;
  let count = 0,
    end = 0;
  for (const char of text) if (++count <= max) end += char.length;
  return end === text.length ? text : `${text.slice(0, end)}\n... [内容已截断，共 ${count} 字符]`;
};

/**
 * 整页与按元素的截图最多多少像素。整张图经浏览器写回宿主、转成附件，网页要多高有多高，不设上限的话一张就占掉几百 MB 内存，
 * 写回来的一条超过启动器的上限时整个浏览器被关掉
 */
const MAX_SHOT_PIXELS = 16_000_000;
/** 任一边最多多少像素：再长的图媒体插件不交给模型，截出来她看不到 */
const MAX_SHOT_SIDE = 8000;

/** 在页面里执行：整页的大小，取法同 puppeteer 的整页截图 */
const pageSize = () => ({
  width: document.documentElement.scrollWidth,
  height: document.documentElement.scrollHeight,
});

/** browser_get_links 一次最多取几个链接 */
const MAX_LINKS = 1000;

/** 网页给的地址最多留 2000 字：head 是留下的，length 是原来多长，截断了的写明 */
const markedUrl = (head: string, length: number) =>
  head.length === length ? head : `${head}... [地址已截断、打不开，共 ${length} 字符]`;

/** 页面当前的地址，网页自己能改成几百万字（history.pushState） */
const pageUrl = (page: Page) => markedUrl(page.url().slice(0, 2000), page.url().length);

/** 「浏览器」页列出的地址，同样最多 2000 字；给人看的，不带写给模型的说明 */
const listedUrl = (url: string) => (url.length > 2000 ? `${url.slice(0, 2000)}…` : url);

/**
 * 在页面里执行：一共几个有地址的链接，前 max 个的文字（前 100 字，截断了的写明）与地址的前 2000 字、原来多长。旧式 SVG 链接的
 * 地址在 XLink 命名空间的 href 上，按属性名写的选择器选不中它，所以先取全部 a 再筛。都先按码元粗截再按码点数：一个码点至多两个
 * 码元，不展开整段
 */
const clippedLinks = (max: number) => {
  const xlink = 'http://www.w3.org/1999/xlink';
  /** SVG 链接的属性是原文，相对的补全，同普通链接的 href */
  const full = (href: string) => {
    try {
      return new URL(href, document.baseURI).href;
    } catch {
      return href;
    }
  };
  const all = Array.from(document.querySelectorAll<Element>('a')).filter(
    a => a.hasAttribute('href') || a.hasAttributeNS(xlink, 'href'),
  );
  return {
    total: all.length,
    links: all.slice(0, max).map(a => {
      const html = a instanceof HTMLAnchorElement;
      const whole = ((html ? a.innerText : a.textContent) ?? '').trim();
      const href = html ? a.href : full(a.getAttribute('href') ?? a.getAttributeNS(xlink, 'href')!);
      const head = (value: string, max: number) =>
        Array.from(value.slice(0, max * 2))
          .slice(0, max)
          .join('');
      const text = head(whole, 100);
      return {
        text: text.length === whole.length ? text : `${text}... [文字已截断]`,
        href: head(href, 2000),
        length: href.length,
      };
    }),
  };
};

/** 发给页面的一步：调用停下了就不发（抛停下的原因），发出的记下名字 */
type Send = <R>(name: string, run: () => Promise<R>) => Promise<R>;

/**
 * 调用停下时已经做了事（有步骤发给了页面，或 browser_navigate 为开新页面关掉了最早的页面），交回的结果：停下的原因、发出了
 * 哪几步（最后一步停下时可能还没做完，之后的没有发出）、这一页是否已关（从页面表里摘掉，pageId 失效）。不按一步都没做的失败报：
 * 停下的一轮也把工具结果存进历史，报成失败时模型以为没做，下一轮可能再做一遍（如再提交一次表单）
 */
function stoppedReport(reason: unknown, steps: readonly string[], pageClosed: boolean) {
  return {
    stopped: errorText(reason),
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
  return JSON.stringify({ error: errorText(err) });
}

/**
 * URL 校验：协议白名单。目标的端口与地址由网络服务的本机代理按出口策略判
 * @returns 错误描述字符串；null 表示通过
 */
function validateUrl(rawUrl: string, config: BrowserConfig): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `URL 格式不合法：${rawUrl}`;
  }

  const protocol = parsed.protocol.slice(0, -1);
  if (!config.allowedProtocols.some(allowed => allowed === protocol)) {
    return `协议「${protocol}」不在允许列表 [${config.allowedProtocols.join(', ')}]`;
  }
  return null;
}
