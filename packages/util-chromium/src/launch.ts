// ============================================================
// launch.ts — 启动 Chromium：浏览器工具与离线渲染共用的启动参数
//
// 两边相同的部分只写在这里，调用方只加自己的参数（浏览器工具的网络闸、离线渲染的封网）：
// - 沙箱：sandbox 为真时不带 --no-sandbox 启动，启动失败就直接报错、不回落；为假时带 --no-sandbox --disable-setuid-sandbox 启动。
// - --disable-dev-shm-usage：共享内存改用临时目录，容器里的 /dev/shm 常只有 64MB，渲染大页面时会让渲染进程崩溃。
// - 不预加载：网页能让浏览器把它链接的页面先取回来，甚至在后台先开好（speculation rules）。点进先开好的页面时标签页换到另一个
//   目标上，puppeteer 的 page.url() 停在原来的网址，也不报跳转。所以启动前在用户数据目录里把 Chrome 的「预加载网页」设成不
//   预加载。headless shell 不读这一项，企业策略也盖得过它，所以在后台先开好的那一种另用启动参数关掉
//   （--disable-features=Prerender2）。
// - 信号：puppeteer 默认在 SIGINT 时先杀浏览器、再 process.exit(130)，宿主的优雅停机无法执行完毕；SIGTERM、SIGHUP 时另行
//   关浏览器，挂着 SIGHUP 监听还让宿主在终端关闭后不退出。三种信号都不交给它，浏览器由调用方的生命周期关。
// - 经管道连接：宿主不经停机退出（崩溃、被 SIGKILL、未捕获异常）时管道由系统关掉，浏览器随之退出；崩溃与 SIGKILL 时
//   exit 钩子不跑，经 WebSocket 连接的浏览器自成进程组，整组留下。
// - 浏览器写回来的一条消息有上限，还没收完就超过的强杀这个浏览器（见 limitMessageSize）：有的消息多长由网页定。
// - 只启动 Chrome：不指定时 puppeteer 启动它配置里的默认浏览器（PUPPETEER_BROWSER、.puppeteerrc）。配成 Firefox 时 Chrome 的
//   命令行参数（沙箱、共享内存，以及浏览器工具网络闸的 --proxy-server、离线渲染封网的解析规则）它都不认，也不经管道连接，网络闸
//   与封网随之失效。puppeteer 配置里的可执行文件是它默认浏览器的：默认浏览器不是 Chrome 时那个文件也不是，当作 Chrome 启动会一直等
//   到协议超时，所以调用方没给路径时不启动它，抛 PuppeteerConfigError 写明原因与改法。
// - 要启动的可执行文件不在时先报出来，抛 ChromiumSetupError：交给 puppeteer 启动时才报的话落进 ChromiumLaunchError，调用方
//   会接上关沙箱的提示。调用方给的、puppeteer 配置里的不在，写明是哪一处给的路径。两样都没给时查自带的 Chrome 在不在，不在就
//   写明没装、该在哪与安装命令（用这个包依赖的那份 puppeteer 的命令行）：puppeteer 自己的报错不写该在哪，
//   给的安装命令是 npx，不提升依赖的布局下 npx 另取一份 puppeteer、装上别的版本。路径照 puppeteer 自己的解析求（launch 用的
//   同一个，按无头模式分 Chrome 与 headless shell）；它求自带的路径用上次启动的浏览器（还没启动过时是默认浏览器）的版本，那不是
//   Chrome 时求出的不是 launch 要用的，这一次不查，交给 puppeteer 报它的原话（它把上次启动的记成 Chrome，之后的启动都先查）。
//   求路径时 puppeteer 抛的错（缓存里的 .metadata 不是合法 JSON、平台不受支持）同样还没启动，包成 ChromiumSetupError。
// - 用户数据目录归这里：每次启动新建一个，经 userDataDir 交给 puppeteer（给了目录它不建也不删），上一代的 cookie 与存储不带到
//   下一代。建在 puppeteer 自己建它时的位置：配置里的临时目录（PUPPETEER_TMP_DIR、.puppeteerrc 的 temporaryDirectory），没配时
//   是系统临时目录；建不了时还没启动，抛 ChromiumSetupError。不让 puppeteer 建：它在 launch 里先建目录、再起进程，这之间抛错
//   （如调用方这时停下）的那个目录没人删；启动失败时它删目录不等，宿主随即退出时留下。启动失败（含调用方停下、puppeteer 自己
//   抛错）先强杀还在的浏览器进程、删完目录再抛；启动成功的，浏览器进程退出（体面关、强杀、崩溃）后删，closeChromium 等删完。
//   删不掉的记一条告警，不外抛。删之前先删 Chrome 进程单例的目录（见 removeSingletonDir）。
// - 启动有两段等待：经管道的握手（CDP 命令，只受单条命令的时限 protocolTimeout 约束，为 0 时一直等），与握手之后等浏览器开出
//   第一个页面，开出来才算启动完成。第二段由这里等（waitForFirstPage），不交给 puppeteer 的 launch：它等的时候不收 signal，
//   浏览器退出了也照样等到它的时限（30 秒，与 protocolTimeout 无关）才关浏览器抛错。如带 Chromium 沙箱启动、宿主本身又跑在
//   沙箱里：握手照常完成，页面一直不出现，Chrome 随即自己退出。这里等时浏览器断开（进程退出）立即失败，时限沿用 30 秒；这一段
//   失败同启动失败，先强杀、删完目录再抛。
// - 启动途中（两段等待都算）调用方停下（signal 断开）时强杀正在启动的浏览器，以停下的原因失败：不强杀的话，握手一直不回时要等到
//   单条命令的时限、为 0 时一直等，页面一直不出现时要等到 30 秒。
// 关闭同样两边共用（closeChromium）：先体面关，宽限内没关完就经 puppeteer 自己的强杀杀掉浏览器的整个进程组，等用户数据目录删完。
// puppeteer 只在这个包里加载，且在真要启动浏览器时才加载：查 Chrome 装没装、下载它与启动用的是同一份 puppeteer。
// ============================================================

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
// biome-ignore lint/style/noRestrictedImports: 自带的浏览器在 puppeteer 的缓存里，浏览器的用户数据目录与 Chrome 进程单例的目录在临时目录里，都不在任何存储根里
import { access, mkdir, mkdtemp, readlink, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
// biome-ignore lint/style/noRestrictedImports: puppeteer 的配置里没给临时目录时取系统临时目录，用户数据目录建在那里
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Browser, Configuration, LaunchOptions, Target } from 'puppeteer';

/** 浏览器的子进程 */
type BrowserProcess = NonNullable<ReturnType<Browser['process']>>;

export interface ChromiumLaunchOptions {
  headless: boolean | 'shell';
  /**
   * 不给（或为空串）时用 puppeteer 配置里的可执行文件（PUPPETEER_EXECUTABLE_PATH、.puppeteerrc），没配时用自带的 Chrome；
   * 配置里的那个属于别的默认浏览器时不启动，见文件头
   */
  executablePath?: string;
  /** 共用参数之外，调用方自己的启动参数 */
  args: readonly string[];
  /** 新页面的缺省视口；不给时用 puppeteer 的缺省 */
  viewport?: { width: number; height: number };
  /** 单条 CDP 命令的时限（毫秒），0 为不设（puppeteer 缺省 180 秒） */
  protocolTimeout: number;
  /** 为真时带 Chromium 沙箱启动，无法启动就失败、不回落；为假时带 --no-sandbox --disable-setuid-sandbox 启动 */
  sandbox: boolean;
  /**
   * 调用方的停下：启动途中（握手与等第一个页面）断开时强杀正在启动的浏览器（同 closeChromium 到点时的强杀），以断开的原因
   * 失败；交进来时已断开的不启动。启动完成（第一个页面开出来）之后不再理会，关浏览器经 closeChromium（先体面关）
   */
  signal?: AbortSignal;
  /**
   * 浏览器里出现一个目标（标签页、页面、iframe、worker；service worker 不交）就当场交给它，不等目标有网址：puppeteer 的
   * targetcreated 要等到有了网址才发，网页开出的窗口在载入提交之前没有。已有的目标再次接上时，同一个目标会再交一次
   */
  onTarget?: (target: Target) => void;
  /**
   * 删不掉用户数据目录（目录留在了临时目录里）或 Chrome 进程单例的目录、读不了进程单例的链接、closeChromium 关这个浏览器出错、
   * 一条消息超过上限而强杀这个浏览器时记一条告警
   */
  logger: { warn(message: string): void };
}

const NO_SANDBOX_ARGS = ['--no-sandbox', '--disable-setuid-sandbox'];

/**
 * 启动失败时，报错里带的浏览器错误输出的上限（字）。经管道连接时 puppeteer 只报连接断了，起来了又当即退出的原因（缺动态库、沙箱
 * 不可用、Linux 上系统把格式不对的文件交给 sh 去跑）只写在那里。取开头：致命错误那一行之后跟着整份调用栈与寄存器
 */
const MAX_STDERR = 2000;

/**
 * Chromium 本身启动失败：交给 puppeteer 启动之后出的错（带沙箱时沙箱不可用、握手出错，消息是 puppeteer 的原话），或启动后
 * 没开出第一个页面（写明随即退出或到了时限）；浏览器自己退出了的，消息后面接上退出码或信号，往错误输出里写了东西的也接上（见
 * MAX_STDERR）。还没交给 puppeteer 就失败的（ChromiumSetupError）、puppeteer 加载失败、配置用不了（PuppeteerConfigError）
 * 不是它：沙箱不可用只落在这一类，调用方据此只在它上面提沙箱
 */
export class ChromiumLaunchError extends Error {
  override name = 'ChromiumLaunchError';
}

/**
 * 浏览器进程没起来就失败：调用方给的或 puppeteer 配置里的可执行文件不在（写明是哪一处给的路径）、自带的没装（写明没装、该在哪与
 * 安装命令）、求自带的路径时 puppeteer 抛错、建不了用户数据目录（这两种消息是原话）、系统起不来这个文件。
 * Chromium 未启动，与沙箱无关
 */
export class ChromiumSetupError extends Error {
  override name = 'ChromiumSetupError';
}

/** puppeteer 的配置这里用不了：配置里的可执行文件属于别的默认浏览器，不启动它。Chromium 未启动，与沙箱无关 */
export class PuppeteerConfigError extends Error {
  override name = 'PuppeteerConfigError';
}

export async function launchChromium(opts: ChromiumLaunchOptions): Promise<Browser> {
  const { default: puppeteer } = await import('puppeteer');
  const config = configurationOf(puppeteer);
  const configured = config.executablePath;
  if (!opts.executablePath && configured && puppeteer.defaultBrowser !== 'chrome') {
    throw new PuppeteerConfigError(
      `puppeteer 配置里的可执行文件（${configured}）是默认浏览器 ${puppeteer.defaultBrowser} 的，这里只启动 Chrome：在插件配置里给 ` +
        'Chrome 的 executablePath，或去掉 puppeteer 配置里的可执行文件（PUPPETEER_EXECUTABLE_PATH，或 .puppeteerrc 的 ' +
        'executablePath）后重新启动本应用（应用内的重启沿用原来的环境变量），改用自带的 Chrome',
    );
  }
  const killSwitch = new AbortController();
  /** puppeteer 起的浏览器进程。系统起不来的没有进程号，原因在它的 error 事件里（spawnError），或由 spawn 当场抛出 */
  let child: BrowserProcess | undefined;
  let spawnError: Error | undefined;
  let stderr = '';
  const unspawned = () => child !== undefined && child.pid === undefined;
  // 启动途中停下经同一个取消信号强杀；启动完成时摘掉，之后只由 closeChromium 与 limitMessageSize 断开它。系统起不来的没有要杀的：
  // spawn 当场抛出时，puppeteer 收到断开照样去取还没有的进程的进程号，成为未捕获异常
  const kill = () => {
    if (!unspawned()) killSwitch.abort();
  };
  opts.signal?.addEventListener('abort', kill, { once: true });
  let userDataDir: string | undefined;
  let handedOver = false;
  try {
    // 交进来时已断开的不启动：断开的事件已经发过，上面挂的监听不会再触发，交给 puppeteer 就照常起来
    opts.signal?.throwIfAborted();
    const given = opts.executablePath || configured;
    if (given) {
      if (!(await exists(given))) {
        throw new Error(
          opts.executablePath
            ? `executablePath 指向的文件不在（${given}）`
            : `puppeteer 配置里的可执行文件不在（${given}；PUPPETEER_EXECUTABLE_PATH，或 .puppeteerrc 的 executablePath）`,
        );
      }
    } else if (puppeteer.lastLaunchedBrowser === 'chrome') {
      // 上次启动的不是 Chrome 时求不准自带的路径，这一次不查，见文件头
      const bundledPath = puppeteer.executablePath({ browser: 'chrome', headless: opts.headless });
      if (!(await exists(bundledPath))) {
        // 无头模式为 shell 时启动与要装的都是 headless shell
        const bundled = opts.headless === 'shell' ? 'chrome-headless-shell' : 'chrome';
        throw new Error(`自带的 ${bundled} 没装（应在 ${bundledPath}），安装：${bundledChromeInstallCommand(bundled)}`);
      }
    }
    // 同 puppeteer 自己建用户数据目录时取的位置
    userDataDir = await mkdtemp(join(config.temporaryDirectory ?? tmpdir(), 'aalis-chromium-profile-'));
    const preferences = join(userDataDir, 'Default', 'Preferences');
    await mkdir(dirname(preferences));
    // 2 是不预加载，见文件头
    await writeFile(preferences, '{"net":{"network_prediction_options":2}}');
    const launchOptions: LaunchOptions = {
      browser: 'chrome',
      headless: opts.headless,
      ...(opts.executablePath ? { executablePath: opts.executablePath } : {}),
      ...(opts.viewport ? { defaultViewport: opts.viewport } : {}),
      args: [
        '--disable-dev-shm-usage',
        '--disable-features=Prerender2',
        ...(opts.sandbox ? [] : NO_SANDBOX_ARGS),
        ...opts.args,
      ],
      protocolTimeout: opts.protocolTimeout,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      pipe: true,
      // 第一个页面由这里等，见文件头
      waitForInitialPage: false,
      targetFilter: target => {
        opts.onTarget?.(target);
        return true;
      },
      userDataDir,
      signal: killSwitch.signal,
    };
    handedOver = true;
    const browser = await watchingChild(
      () => puppeteer.launch(launchOptions),
      started => {
        child = started;
        // puppeteer 经管道连接时不听它：没人听的 error 事件成为未捕获异常
        started.on('error', err => {
          spawnError = err;
        });
        // 交来时标准流还没建
        started.once('spawn', () => {
          // 监听留到浏览器退出，够写报错的就不再收
          started.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < MAX_STDERR) stderr += chunk;
          });
        });
      },
    );
    limitMessageSize(browser, killSwitch, opts.logger);
    await waitForFirstPage(browser, killSwitch.signal);
    launched.set(browser, {
      killSwitch,
      profileRemoved: removeAfterExit(browser.process(), userDataDir, opts.logger),
      logger: opts.logger,
    });
    return browser;
  } catch (err) {
    // 启动途中失败时浏览器进程可能还在（如握手超时，puppeteer 发出关闭命令、还在等它退出；第一个页面没等到）：先强杀再删。
    // 进程还在时删，它接着写可能把目录再建出来，Windows 上它占着的文件删不掉。这时管道已经关了的是它自己没了，退出码、信号是它的
    const died = !unspawned() && child?.stdio[4]?.destroyed;
    kill();
    if (userDataDir) await removeProfile(userDataDir, opts.logger);
    // 调用方停下了：以停下的原因失败，不报成启动失败
    opts.signal?.throwIfAborted();
    if (unspawned()) {
      const cause = (spawnError ?? err) as NodeJS.ErrnoException;
      throw new ChromiumSetupError(
        `系统起不来浏览器的可执行文件（spawn ${child?.spawnfile} ${cause.code ?? cause.message}）。EACCES 是给了目录或没有执行权限的` +
          '文件（macOS 上要写到 .app 里面的可执行文件）；ENOENT 在 Windows 上是给了目录，在别的系统上是文件在，它要的解释器或动态' +
          '加载器不在（如在 Alpine 上启动 glibc 的 Chrome）；ENOEXEC、EFTYPE、Unknown system error 是文件不是这台机器能执行的格式' +
          '（没下载完，或是别的架构的）',
        { cause },
      );
    }
    const exit = died ? (child?.exitCode ?? child?.signalCode) : undefined;
    const output = stderr.slice(0, MAX_STDERR).trim();
    let message = errorText(err);
    if (exit != null) message += `；浏览器进程已退出（${typeof exit === 'number' ? '退出码' : '信号'} ${exit}）`;
    if (output) message += `；浏览器的错误输出：${output}`;
    // 交给 puppeteer 之前出的错（可执行文件不在、求路径出错、建不了用户数据目录）与沙箱无关，Chromium 还没启动
    throw handedOver
      ? new ChromiumLaunchError(message, { cause: err })
      : new ChromiumSetupError(message, { cause: err });
  } finally {
    opts.signal?.removeEventListener('abort', kill);
  }
}

/**
 * 跑 start，它起的子进程在建出来、还没交给系统起的那一刻交给 onChild；别处同时起的不交。puppeteer 起的进程在握手之前从外面取不到，
 * 经 Node 的诊断通道接，按异步上下文认出是它起的
 */
async function watchingChild<T>(start: () => Promise<T>, onChild: (child: BrowserProcess) => void): Promise<T> {
  const mine = new AsyncLocalStorage<true>();
  const listener = (message: unknown) => {
    if (mine.getStore()) onChild((message as { process: BrowserProcess }).process);
  };
  subscribe('child_process', listener);
  try {
    return await mine.run(true, start);
  } finally {
    unsubscribe('child_process', listener);
  }
}

/**
 * launchChromium 启动的浏览器：交给 puppeteer 的 signal（killSwitch）、删它的用户数据目录（profileRemoved，进程退出后删，删完
 * 落定）与启动时给的日志器（logger）。closeChromium 到点时断开 killSwitch，puppeteer 在它断开时强杀：先查进程还在不在（进程
 * 退出之后它不再理会 signal），非 Windows 上对浏览器的整个进程组（启动时让浏览器自成一组）发 SIGKILL，Windows 上用
 * taskkill /T /F 杀整棵进程树。只杀主进程时，它起的子进程要靠自己发现主进程不在了才退出，puppeteer 注明在 Windows 上要等
 * 宿主退出才被杀
 */
const launched = new WeakMap<
  Browser,
  { killSwitch: AbortController; profileRemoved: Promise<void>; logger: ChromiumLaunchOptions['logger'] }
>();

/** 浏览器写回来的一条消息的上限（字节），见 limitMessageSize。取 puppeteer 经 WebSocket 连接时的上限 */
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

/**
 * 浏览器写回来的一条消息还没收完就超过上限时，强杀这个浏览器、记一条告警，对使用方来说同浏览器自己断开一样。网页往控制台输出的
 * 内容整条写回来，多长由网页定；puppeteer 收完一条才拼起来转成字符串，超过 Node 的字符串上限（约 5.37 亿字）时在管道的 data
 * 事件里抛错，没有人接得住，宿主随之退出。消息以 0 字节结尾，结尾之后的归下一条。
 * 从管道本身算，排在 puppeteer 的监听之前；prependListener 不改流的模式，数据照旧由 puppeteer 收。强杀的同时关掉管道：已写进
 * 管道的那一截不再读，puppeteer 等不到结尾，不拼已收到的。握手期间的不算：这时还没有网页，回来的都是浏览器自己的
 */
function limitMessageSize(browser: Browser, killSwitch: AbortController, logger: ChromiumLaunchOptions['logger']) {
  const pipe = browser.process()?.stdio[4];
  let pending = 0;
  pipe?.prependListener('data', (chunk: Buffer) => {
    const end = chunk.lastIndexOf(0);
    pending = end < 0 ? pending + chunk.length : chunk.length - end - 1;
    if (pending <= MAX_MESSAGE_BYTES) return;
    logger.warn('浏览器写回来的一条消息超过 256 MiB（如网页输出到控制台的内容过长），强杀这个浏览器');
    pipe.destroy();
    killSwitch.abort();
  });
}

/**
 * 等第一个页面的时限（毫秒）：puppeteer 的 launch 等初始页面用它的 timeout 选项，缺省 30 秒（这里不给）。改由这里等之后沿用；
 * 与单条 CDP 命令的时限、调用方各自的时限都无关
 */
const FIRST_PAGE_TIMEOUT_MS = 30_000;

/**
 * 等浏览器开出第一个页面（握手之后浏览器才开它）。stop 是交给 puppeteer 的取消信号，调用方停下时随之断开：断开时以它的原因
 * 失败。听它而不听调用方的 signal：puppeteer 停止等待时改写取消原因的 cause，不碰调用方交来的原因。浏览器断开（进程退出）时
 * 立即失败，写明启动后随即退出；FIRST_PAGE_TIMEOUT_MS 内没开出来时失败
 */
async function waitForFirstPage(browser: Browser, stop: AbortSignal): Promise<void> {
  const exited = new AbortController();
  const onDisconnected = () => exited.abort(new Error('浏览器启动后随即退出，没有打开第一个页面'));
  const signal = AbortSignal.any([stop, exited.signal]);
  browser.on('disconnected', onDisconnected);
  try {
    // 交进来之前已断开、已停下的，事件已经发过：waitForTarget 只听之后的
    if (!browser.connected) onDisconnected();
    signal.throwIfAborted();
    await browser.waitForTarget(target => target.type() === 'page', { timeout: FIRST_PAGE_TIMEOUT_MS, signal });
  } catch (err) {
    // 停下、断开之外只有到了时限
    if (signal.aborted) throw err;
    throw new Error(`浏览器启动后 ${FIRST_PAGE_TIMEOUT_MS / 1000} 秒内没有打开第一个页面`, { cause: err });
  } finally {
    browser.off('disconnected', onDisconnected);
  }
}

/** 浏览器进程退出（体面关、强杀、崩溃）后删 dir，删完落定；交进来时进程已退出的随即删 */
async function removeAfterExit(
  chrome: ReturnType<Browser['process']>,
  dir: string,
  logger: ChromiumLaunchOptions['logger'],
): Promise<void> {
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    await new Promise(resolve => chrome.once('exit', resolve));
  }
  await removeProfile(dir, logger);
}

/**
 * 删掉 launchChromium 建的用户数据目录，先删 Chrome 进程单例的目录（removeSingletonDir）。只在浏览器进程退出之后、或启动失败
 * 强杀之后调。rm 的参数照 puppeteer 删它自己的临时用户目录的：遇占用（EBUSY、EPERM 等）重试，Windows 上浏览器的子进程退出后
 * 还会短暂占着文件。删不掉不外抛（调用方在清理，或在报启动失败），记一条告警
 */
async function removeProfile(dir: string, logger: ChromiumLaunchOptions['logger']): Promise<void> {
  await removeSingletonDir(dir, logger);
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch (err) {
    logger.warn(`删除浏览器的用户数据目录失败: ${errorText(err)}`);
  }
}

/**
 * 删掉 Chrome 进程单例的目录。Chrome（Windows 之外）每次启动在临时目录里新建一个目录，放它的套接字（SingletonSocket）与
 * SingletonCookie，再在用户数据目录里放一个指向那个套接字的符号链接（绝对路径）。体面关时 Chrome 连目录带链接一起删；被强杀、
 * 崩溃时都留下，删用户数据目录只带走链接。所以删用户数据目录之前顺着链接删：只删链接指着的套接字与同目录的 SingletonCookie，
 * 再删这个目录本身（非递归），目录里还有别的东西就留着，记一条告警。不按目录名的样子去临时目录里找。没有这个链接（体面关过、
 * Windows、headless shell 不建进程单例、还没走到建它那一步）就什么都不做。链接照符号链接自己的规则解析（相对的相对于用户
 * 数据目录）。出错不外抛，记一条告警
 */
async function removeSingletonDir(dir: string, logger: ChromiumLaunchOptions['logger']): Promise<void> {
  let socket: string;
  try {
    socket = resolve(dir, await readlink(join(dir, 'SingletonSocket')));
  } catch (err) {
    // 没有这个链接（ENOENT），或这个名字不是链接（EINVAL）
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EINVAL') logger.warn(`读 Chrome 进程单例的链接失败: ${errorText(err)}`);
    return;
  }
  const singletonDir = dirname(socket);
  try {
    await rm(socket, { force: true });
    await rm(join(singletonDir, 'SingletonCookie'), { force: true });
    // 目录已经不在（如被系统清理临时目录时删掉）不算失败
    await rmdir(singletonDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  } catch (err) {
    logger.warn(`删除 Chrome 进程单例的目录失败: ${errorText(err)}`);
  }
}

/**
 * 体面关的宽限（毫秒），到点还没关完就强杀浏览器进程。取进程服务中止子进程时从 SIGTERM 升级到 SIGKILL 的宽限；响应着的
 * 浏览器关闭远在它之内
 */
const CLOSE_GRACE_MS = 2000;

/**
 * 关掉 launchChromium 启动的浏览器：体面关（browser.close：发关闭命令，等进程退出），宽限内没关完就经 puppeteer 自己的强杀
 * 杀掉浏览器的整个进程组（见 launched），再等这次体面关落定、用户数据目录删完。浏览器主进程不回关闭命令时（被 SIGSTOP、GPU
 * 驱动卡住）体面关一直不返回：单条 CDP 命令的时限为 0 时 puppeteer 不设时限，收了命令却不退出时它等退出也不设时限，调用方的
 * 清理就跟着一直等。进程被杀之后管道断开，在途的关闭命令随之失败，puppeteer 转而等进程退出才让这次 close 落定。等用户数据
 * 目录删完才落定：只等进程退出就返回的话，调用方随即退出时目录留在临时目录里。强杀的计时到目录删完才撤：同一个浏览器已经
 * 在关时 close 随即返回，进程到点还没退出的照样强杀。宽限内浏览器自己退出了的，不再发信号。用户数据目录是临时的，强杀不丢要
 * 保存的东西。关闭出错不抛（调用方在清理，关不掉也无可再做），经启动它时给的日志器记一条告警（见 launched）：日志器随浏览器
 * 记着，每个关浏览器的地方都留得下这条记录
 */
export async function closeChromium(browser: Browser): Promise<void> {
  const own = launched.get(browser);
  const timer = setTimeout(() => own?.killSwitch.abort(), CLOSE_GRACE_MS);
  try {
    await browser.close().catch((err: unknown) => {
      own?.logger.warn(`关闭浏览器失败: ${errorText(err)}`);
    });
    await own?.profileRemoved;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * puppeteer 自带的 Chrome 装好后所在的路径，不论装没装。puppeteer 配置里指定了可执行文件（PUPPETEER_EXECUTABLE_PATH、
 * .puppeteerrc）时交回 undefined：自带的用不上。默认浏览器配成别的（PUPPETEER_BROWSER、.puppeteerrc）时也交回 undefined：
 * puppeteer 在启动之前按默认浏览器的版本算路径，算出的不是自带 Chrome 的，判断不了装没装。启动的是什么见文件头
 */
export async function bundledChromePath(): Promise<string | undefined> {
  const { default: puppeteer } = await import('puppeteer');
  // executablePath() 在配置指定了可执行文件时交回它，默认浏览器不是 chrome 时交回那个浏览器的
  if (puppeteer.defaultBrowser !== 'chrome' || configurationOf(puppeteer).executablePath) return undefined;
  return puppeteer.executablePath();
}

/**
 * puppeteer 读到的配置（环境变量与 .puppeteerrc），这里用其中的可执行文件（PUPPETEER_EXECUTABLE_PATH）与临时目录
 * （PUPPETEER_TMP_DIR），install.ts 用其中的缓存目录；configuration 不在它的公开类型里
 */
export function configurationOf(puppeteer: object): Configuration {
  return (puppeteer as { configuration: Configuration }).configuration;
}

/** path 在不在（文件、目录都算）：启动前查要启动的可执行文件，安装时查缓存里的东西 */
export const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** 报错与告警里写的错误原话：Error 取 message，别的值转成字符串 */
export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** puppeteer 包里命令行脚本（package.json 的 bin）的路径：下载自带的 Chrome（install.ts）与手动安装的命令都用 node 跑它 */
export function puppeteerCliPath(): string {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('puppeteer/package.json');
  return join(dirname(manifest), (require(manifest) as { bin: string }).bin);
}

/**
 * 手动安装自带的 Chrome（headless shell 是 chrome-headless-shell）的命令，写进报错给人照着跑：用 node 跑 puppeteerCliPath，
 * 即这个包依赖的那份 puppeteer 的命令行。它是调用方的间接依赖，不提升依赖的布局下 npx 会另取一份、装上别的版本的 Chrome
 */
export function bundledChromeInstallCommand(browser: 'chrome' | 'chrome-headless-shell'): string {
  return `"${process.execPath}" "${puppeteerCliPath()}" browsers install ${browser}`;
}
