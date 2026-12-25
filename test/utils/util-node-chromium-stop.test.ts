import { type ChildProcess, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import puppeteer from '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import {
  abortable,
  ChromiumLaunchError,
  closeChromium,
  launchChromium,
  OfflineRenderer,
  type RenderRequest,
} from '../../packages/util-node-chromium/src/index.js';
import { chromiumProfiles } from '../helpers/chromium-profiles.js';
import { deferred } from '../helpers/deferred.js';
import { alive } from '../helpers/processes.js';
import { settledFlag, within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 停下与用户数据目录：
// - abortable 等浏览器上的活时理会取消，交进来时已取消的立即失败，不等活做完；
// - 用户数据目录归 launchChromium：每次启动新建一个，经 userDataDir 交给 puppeteer（给了目录它不建也不删），建在 puppeteer
//   配置里的临时目录，没配时是系统临时目录（同 puppeteer 自己建它时）。启动失败（含调用方停下、puppeteer 自己抛错）时先强杀
//   还在的浏览器进程、删完目录才落定；启动成功的，浏览器进程退出（体面关、强杀、被外面杀掉）后删，交回之前进程已退出的随即删。
//   删之前顺着 Chrome 留在里面的链接删掉它进程单例的目录（在临时目录里，被强杀、崩溃时留下）。删不掉不外抛，记一条告警；
// - 关浏览器先体面关（browser.close），宽限内没关完就强杀，再等体面关的那次 close 落定、用户数据目录删完：浏览器主进程不回
//   关闭命令时（被 SIGSTOP、GPU 驱动卡住）体面关一直不返回，单条 CDP 命令的时限为 0 时 puppeteer 自己也不强杀；只等进程
//   退出就返回的话，调用方随即退出时目录留在临时目录里。强杀经 puppeteer 自己的强杀，范围与它相同：非 Windows 上是浏览器的
//   整个进程组；只杀主进程时，它起的子进程里不会自己发现主进程不在了的留下。关闭出错不外抛，记一条告警。离线渲染的 dispose、
//   步骤超时换代与空闲关停都这样关，dispose 等换代与空闲关停发起的关闭落定；
// - 启动有两段等待：经管道的握手（只受单条 CDP 命令的时限约束，为 0 时一直等）与握手之后等浏览器开出第一个页面（30 秒）。
//   第二段由 launchChromium 自己等：浏览器断开（进程退出）时立即以 ChromiumLaunchError 失败、写明启动后随即退出，30 秒内没开出
//   来时同样失败；这一段失败同启动失败，先强杀、删完目录。
// - 启动途中（两段等待都算）调用方停下（launchChromium 的 signal 断开）：强杀正在启动的浏览器，以停下的原因失败，不等到握手的
//   时限或等第一个页面的时限。puppeteer 的启动返回之前停下、启动照样返回的，不再等页面。交进来时已停下的不启动、不建目录；
//   启动完成（第一个页面开出来）之后不再理会，关浏览器归 closeChromium（先体面关）。离线渲染 dispose 时还在启动的照此强杀。
// 每条用例把系统临时目录（TMPDIR，Windows 上是 TEMP、TMP）指到自己的 profiles 目录，puppeteer 配置里的临时目录先清掉，用户数据
// 目录用真的文件系统。
// puppeteer 的 launch 换成替身，照它的关法与强杀：浏览器的进程同 node 的子进程（退出时先记下退出码或信号，再发 exit），close
// 等进程退出才落定，launch 交进来的 signal 断开时强杀（记在 kill 上），进程随后退出；等第一个页面同 puppeteer 的 waitForTarget，
// 只听之后的取消、到时限以超时失败；用假时钟。启动途中停下、启动失败、浏览器启动后随即退出与强杀的范围用真的 puppeteer（真进程
// 的用例只在非 Windows 上跑），可执行文件是脚本：经管道回 CDP 命令的（握手之后起一个子进程、再报出第一个页面的；不报页面的；
// 握手之后随即退出的），起来后一直睡、不回握手的，握手回错、一直往用户数据目录里写的。进程单例的目录用真的自带 Chrome。
// ════════════════════════════════════════════════════════════

const ctl = vi.hoisted(() => ({
  /** 为真时 launch 交给真的 puppeteer */
  real: false,
  /** 交给真的 puppeteer 之前调：用户数据目录已建、浏览器进程还没起 */
  beforeRealLaunch: null as (() => void) | null,
  /** 真的 puppeteer 的启动返回（握手完成）之后调 */
  afterRealLaunch: null as (() => void) | null,
  /** 替身的 launch 交回之前调 */
  onLaunch: null as (() => void) | null,
  /** 替身浏览器一直不开出第一个页面 */
  noPage: false,
  /** 浏览器不回关闭命令、不退出：close 一直不落定，直到进程被杀 */
  closeHangs: false,
  /** 替身浏览器交回之前，它的进程已经退出 */
  exitedOnLaunch: false,
  /** 替身浏览器交回之前，它的进程已经退出、断开也已传到（断开的事件在挂上监听之前就发过了） */
  disconnectedOnLaunch: false,
  /** 页面上的 evaluate（等字体）一直不返回 */
  evaluateHangs: false,
}));

/**
 * 浏览器替身。options 是 launch 收到的：signal 断开时强杀（同 puppeteer），进程随后异步退出；userDataDir 是 launchChromium
 * 建的用户数据目录。process() 同 node 的子进程，退出时先记下退出码或信号、再发 exit
 */
function fakeBrowser(options: { signal: AbortSignal; userDataDir: string }) {
  const chrome = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdio: [],
  });
  const exited = deferred();
  /** 进程退出：不给信号是自己退出（退出码 0），给了是被这个信号杀掉 */
  const exit = (signal?: NodeJS.Signals) => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) return;
    if (signal) chrome.signalCode = signal;
    else chrome.exitCode = 0;
    chrome.emit('exit', chrome.exitCode, chrome.signalCode);
    exited.resolve();
  };
  if (ctl.exitedOnLaunch || ctl.disconnectedOnLaunch) exit('SIGSEGV');
  const kill = vi.fn();
  // 同 puppeteer 的 waitForTarget：只听之后的取消，到时限以超时失败
  const waitForTarget = vi.fn(
    (_predicate: unknown, { timeout, signal }: { timeout: number; signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        if (!ctl.noPage) return resolve({});
        const timer = setTimeout(() => reject(new Error(`Timed out after waiting ${timeout}ms`)), timeout);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
  );
  options.signal.addEventListener(
    'abort',
    () => {
      kill();
      setImmediate(() => exit('SIGKILL'));
    },
    { once: true },
  );
  let closing = false;
  const page = {
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async () => {},
    on: () => {},
    setViewport: async () => {},
    goto: async () => {},
    evaluate: () => (ctl.evaluateHangs ? new Promise(() => {}) : Promise.resolve(true)),
    screenshot: async () => new Uint8Array([1]),
  };
  return {
    userDataDir: options.userDataDir,
    kill,
    exit,
    waitForTarget,
    // 进程退出时不发断开：交回之前退出的那一条，第一个页面已经报出、断开还没传到
    on: () => {},
    off: () => {},
    process: () => chrome,
    // 同 puppeteer：发关闭命令，等进程退出才落定；已经在关的，再关随即返回
    close: vi.fn(async () => {
      if (closing) return;
      closing = true;
      if (!ctl.closeHangs) exit();
      await exited.promise;
    }),
    connected: !ctl.disconnectedOnLaunch,
    createBrowserContext: async () => ({ newPage: async () => page, close: async () => {} }),
  };
}

const launched = vi.hoisted(() => [] as Array<ReturnType<typeof fakeBrowser>>);
vi.mock(
  '../../packages/util-node-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js',
  async importOriginal => {
    type Options = { signal: AbortSignal; userDataDir: string } & Record<string, unknown>;
    type Launch = (options: Options) => Promise<unknown>;
    const actual = await importOriginal<{ launch: Launch; default: Record<string, unknown> }>();
    const launch: Launch = async options => {
      if (ctl.real) {
        ctl.beforeRealLaunch?.();
        const browser = await actual.launch(options);
        ctl.afterRealLaunch?.();
        return browser;
      }
      const browser = fakeBrowser(options);
      launched.push(browser);
      ctl.onLaunch?.();
      return browser;
    };
    // 默认导出换掉 launch，其余照转真的 puppeteer
    const mocked = new Proxy(actual.default, {
      get: (target, key) => (key === 'launch' ? launch : Reflect.get(target, key)),
    });
    return { ...actual, default: mocked, launch };
  },
);

/** 删不掉用户数据目录等告警 */
const warn = vi.fn();

/** 真的 puppeteer 的配置（替身只换了 launch）：用例要用时改其中的临时目录，用完还原 */
const { configuration } = puppeteer as unknown as { configuration: Record<string, unknown> };

const launch = (executablePath: string, signal?: AbortSignal) =>
  launchChromium({
    headless: true,
    executablePath,
    args: [],
    protocolTimeout: 0,
    sandbox: false,
    signal,
    logger: { warn },
  });

/** 启动一个替身浏览器；给了可执行文件的路径（在的文件），不去求自带的 Chrome */
async function launchFake() {
  await launch(process.execPath);
  return launched[launched.length - 1];
}

const ENTRY = 'https://render.invalid/1/';
const request: RenderRequest = {
  entry: ENTRY,
  resources: new Map([[ENTRY, { body: new Uint8Array(), contentType: 'text/html' }]]),
  viewport: { width: 10, height: 10 },
  clip: { kind: 'viewport' },
};
const quiet = { debug() {}, info() {}, warn() {} };

/** 这条用例的目录（见 chromiumProfiles）：脚本与进程号文件放在这里 */
let root: string;
let profiles: string;
let restore: () => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  Object.assign(ctl, {
    real: false,
    beforeRealLaunch: null,
    afterRealLaunch: null,
    onLaunch: null,
    noPage: false,
    closeHangs: false,
    exitedOnLaunch: false,
    disconnectedOnLaunch: false,
    evaluateHangs: false,
  });
  launched.length = 0;
  warn.mockClear();
  ({ root, profiles, restore } = chromiumProfiles(configuration, 'zz-chromium-stop-'));
});
afterEach(() => {
  vi.useRealTimers();
  restore();
});

describe('abortable', () => {
  it('交进来时已取消：立即以取消原因失败，不等活做完', async () => {
    const ac = new AbortController();
    ac.abort(new Error('zz-停下'));

    await expect(abortable(new Promise(() => {}), ac.signal)).rejects.toThrow('zz-停下');
  });
});

describe('launchChromium 的 signal', () => {
  it('交进来时已停下：不交给 puppeteer 启动，不建用户数据目录，以停下的原因失败', async () => {
    const reason = new Error('zz-停下');
    await expect(launch(process.execPath, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(launched).toEqual([]);
    expect(readdirSync(profiles)).toEqual([]);
  });

  it('启动完成之后断开：不强杀，关浏览器归 closeChromium', async () => {
    const ac = new AbortController();
    await launch(process.execPath, ac.signal);
    ac.abort();
    expect(launched[0].kill).not.toHaveBeenCalled();
  });

  it('等第一个页面时停下：强杀，以停下的原因失败，落定时用户数据目录已删', async () => {
    ctl.noPage = true;
    const ac = new AbortController();
    const reason = new Error('zz-停下');
    const failed = launch(process.execPath, ac.signal).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(launched[0]?.waitForTarget).toHaveBeenCalled());
    ac.abort(reason);

    expect(await failed).toBe(reason);
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    expect(readdirSync(profiles)).toEqual([]);
  });

  // puppeteer 的启动返回之前停下的，强杀已经发出：等页面只听之后的取消，不先看一眼就要等到时限
  it('puppeteer 的启动返回之前停下、启动照样返回：不等第一个页面，以停下的原因失败，落定时用户数据目录已删', async () => {
    const ac = new AbortController();
    const reason = new Error('zz-停下');
    ctl.onLaunch = () => ac.abort(reason);

    await expect(launch(process.execPath, ac.signal)).rejects.toBe(reason);
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    expect(launched[0].waitForTarget).not.toHaveBeenCalled();
    expect(readdirSync(profiles)).toEqual([]);
  });
});

describe('等第一个页面', () => {
  it('30 秒内没开出来：强杀，抛 ChromiumLaunchError 写明没开出第一个页面，落定时用户数据目录已删', async () => {
    ctl.noPage = true;
    const failed = launch(process.execPath).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err as Error,
    );
    const settled = settledFlag(failed);
    await vi.waitFor(() => expect(launched[0]?.waitForTarget).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await failed;
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect(err.message).toBe('浏览器启动后 30 秒内没有打开第一个页面');
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    expect(readdirSync(profiles)).toEqual([]);
  });
});

describe('用户数据目录', () => {
  // 浏览器工具的登录态不跨启动：重启后的浏览器不带上一代的 cookie 与存储
  it('每次启动新建一个，交给 puppeteer；puppeteer 的配置里没给临时目录时建在系统临时目录', async () => {
    const first = await launchFake();
    const second = await launchFake();

    for (const { userDataDir } of [first, second]) {
      expect(dirname(userDataDir)).toBe(profiles);
      expect(basename(userDataDir)).toMatch(/^aalis-chromium-profile-/);
      expect(existsSync(userDataDir)).toBe(true);
    }
    expect(first.userDataDir).not.toBe(second.userDataDir);
  });

  it('puppeteer 的配置里给了临时目录（PUPPETEER_TMP_DIR、.puppeteerrc 的 temporaryDirectory）：建在那里', async () => {
    const configured = join(root, 'puppeteer-tmp');
    mkdirSync(configured);
    configuration.temporaryDirectory = configured;
    const { userDataDir } = await launchFake();

    expect(dirname(userDataDir)).toBe(configured);
    expect(basename(userDataDir)).toMatch(/^aalis-chromium-profile-/);
    expect(readdirSync(profiles)).toEqual([]);
  });

  // 第一个页面已经报出、断开还没传到时进程退出
  it('交回之前浏览器进程已经退出：随即删掉，关浏览器照常落定', async () => {
    ctl.exitedOnLaunch = true;
    const browser = await launchFake();

    await vi.waitFor(() => expect(existsSync(browser.userDataDir)).toBe(false));
    await closeChromium(browser as never);
  });

  // 握手的最后一条消息处理之前管道已经断开：等第一个页面挂上监听时，断开的事件已经发过
  it('交回之前浏览器已经断开：不等第一个页面，抛 ChromiumLaunchError 写明启动后随即退出，落定时用户数据目录已删', async () => {
    ctl.disconnectedOnLaunch = true;

    const err = await launch(process.execPath).then(
      () => expect.unreachable('不该启动成功'),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect(err.message).toBe('浏览器启动后随即退出，没有打开第一个页面');
    expect(launched[0].waitForTarget).not.toHaveBeenCalled();
    expect(readdirSync(profiles)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '删不掉（系统临时目录不让删）：不外抛，记一条告警，关浏览器照常落定',
    async () => {
      const browser = await launchFake();
      chmodSync(profiles, 0o555);
      try {
        await closeChromium(browser as never);
      } finally {
        chmodSync(profiles, 0o755);
      }

      expect(existsSync(browser.userDataDir)).toBe(true);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^删除浏览器的用户数据目录失败: /)]]);
      expect(warn.mock.calls[0][0]).toContain(browser.userDataDir);
    },
  );

  // 落在建好目录与起进程之间：puppeteer 构造浏览器进程时看到信号已断开就抛错，不起进程（不分平台）
  it('启动途中停下，落在建好目录与起浏览器进程之间：以停下的原因失败，落定时目录已删（真 puppeteer）', async () => {
    ctl.real = true;
    const ac = new AbortController();
    const reason = new Error('zz-停下');
    let atLaunch: string[] = [];
    ctl.beforeRealLaunch = () => {
      atLaunch = readdirSync(profiles);
      ac.abort(reason);
    };

    await expect(launch(process.execPath, ac.signal)).rejects.toBe(reason);
    expect(readdirSync(profiles)).toEqual([]);
    expect(atLaunch, '停下时目录已建好').toHaveLength(1);
  });

  // 进程单例的目录：Chrome 的布局见下面「真 Chrome」一组，这里照它摆，测顺着链接删的规则。Windows 上 Chrome 不建这个链接，
  // 建符号链接也要特权，这几条不在 Windows 上跑
  it.skipIf(process.platform === 'win32')(
    '进程单例的目录里还有别的东西：只删链接指着的套接字与 SingletonCookie，目录留着，记一条告警',
    async () => {
      const browser = await launchFake();
      const singleton = join(root, 'zz-singleton');
      mkdirSync(singleton);
      writeFileSync(join(singleton, 'SingletonSocket'), '');
      symlinkSync('zz-cookie', join(singleton, 'SingletonCookie'));
      writeFileSync(join(singleton, 'zz-other'), '');
      symlinkSync(join(singleton, 'SingletonSocket'), join(browser.userDataDir, 'SingletonSocket'));

      browser.exit('SIGKILL');
      await vi.waitFor(() => expect(existsSync(browser.userDataDir)).toBe(false));
      expect(readdirSync(singleton)).toEqual(['zz-other']);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^删除 Chrome 进程单例的目录失败: ENOTEMPTY/)]]);
      expect(warn.mock.calls[0][0]).toContain(singleton);
    },
  );

  it.skipIf(process.platform === 'win32')(
    '进程单例的目录已经不在（如被系统清理临时目录时删掉）：用户数据目录照删，不记告警',
    async () => {
      const browser = await launchFake();
      symlinkSync(join(root, 'zz-gone', 'SingletonSocket'), join(browser.userDataDir, 'SingletonSocket'));

      browser.exit('SIGKILL');
      await vi.waitFor(() => expect(existsSync(browser.userDataDir)).toBe(false));
      expect(warn).not.toHaveBeenCalled();
    },
  );

  // 链接按符号链接自己的规则解析：相对的相对于它所在的用户数据目录（Chrome 写的是绝对路径）
  it.skipIf(process.platform === 'win32')('进程单例的链接是相对的：相对于用户数据目录解析，顺着删', async () => {
    const browser = await launchFake();
    const singleton = join(root, 'zz-singleton');
    mkdirSync(singleton);
    writeFileSync(join(singleton, 'SingletonSocket'), '');
    symlinkSync(join('..', '..', 'zz-singleton', 'SingletonSocket'), join(browser.userDataDir, 'SingletonSocket'));

    browser.exit('SIGKILL');
    await vi.waitFor(() => expect(existsSync(browser.userDataDir)).toBe(false));
    expect(existsSync(singleton)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('closeChromium', () => {
  it('宽限内关掉：不强杀，不留计时器，不记告警；落定时用户数据目录已删', async () => {
    const browser = await launchFake();
    await closeChromium(browser as never);

    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(existsSync(browser.userDataDir)).toBe(false);
  });

  it('关闭出错：不外抛，记一条告警，不强杀，不留计时器', async () => {
    const browser = await launchFake();
    // 关闭出错的那次，进程照样退出了
    browser.close.mockImplementationOnce(async () => {
      browser.exit();
      throw new Error('zz-close 失败');
    });
    await closeChromium(browser as never);

    expect(warn).toHaveBeenCalledWith('关闭浏览器失败: zz-close 失败');
    expect(browser.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('一直关不掉：宽限到点前不强杀，到点强杀，等进程退出、删完用户数据目录才落定', async () => {
    ctl.closeHangs = true;
    const browser = await launchFake();
    const closing = closeChromium(browser as never);
    const closed = settledFlag(closing);

    await vi.advanceTimersByTimeAsync(1999);
    expect(browser.kill).not.toHaveBeenCalled();
    expect(closed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.kill).toHaveBeenCalledTimes(1);
    await closing;
    expect(existsSync(browser.userDataDir)).toBe(false);
  });

  // 如调用方自己先调过 browser.close()：这里的 close 随即返回，落定的上限不靠那一次
  it('浏览器已经在关、一直关不掉：照样到点强杀，等进程退出、删完用户数据目录才落定', async () => {
    ctl.closeHangs = true;
    const browser = await launchFake();
    void browser.close();
    const closing = closeChromium(browser as never);

    await vi.advanceTimersByTimeAsync(2000);
    expect(browser.kill).toHaveBeenCalledTimes(1);
    await closing;
    expect(existsSync(browser.userDataDir)).toBe(false);
  });
});

// 非 Windows 上 puppeteer 强杀整个进程组（启动时让浏览器自成一组）；Windows 上它用 taskkill /T 杀整棵进程树，这里测不了
describe.skipIf(process.platform === 'win32')('真 puppeteer、真进程', () => {
  /** 替身浏览器的进程号（也是它的进程组号）与它起的子进程的进程号 */
  let group: number | undefined;
  let child: number | undefined;
  /** 启动失败的替身浏览器的进程号 */
  let stuck: number | undefined;

  /**
   * 把替身浏览器的脚本写进这条用例的目录，交回它的路径与等它起来、取它进程号的函数。脚本起来后把进程号写进与它同名的 .pid
   * 文件，以换行结尾才算写完
   */
  function writeChrome(name: string, script: string): { path: string; started(): Promise<number> } {
    const path = join(root, name);
    writeFileSync(path, script, { mode: 0o755 });
    return {
      path,
      started: () =>
        vi.waitFor(
          () => {
            const text = readFileSync(`${path}.pid`, 'utf8');
            if (!text.endsWith('\n')) throw new Error('进程号还没写完');
            return Number(text);
          },
          { timeout: 5000 },
        ),
    };
  }

  /** 浏览器替身：起来后一直睡，管道上不回任何东西：puppeteer 经管道握手的 CDP 命令等不到回音，启动卡在握手 */
  const STUCK_CHROME = '#!/bin/sh\necho $$ > "$0.pid"\nexec sleep 600\n';

  /**
   * 浏览器替身：经管道（fd 3 收、fd 4 发）回 puppeteer 的 CDP 命令（发给会话的回到那个会话上），关闭命令不回。回完握手的最后
   * 一条命令（根上的 Target.setAutoAttach）、回音写进管道之后跑 afterHandshake，其中可用 send(消息) 往管道上发
   */
  const cdpChrome = (afterHandshake: string) => `#!${process.execPath}
const { spawn } = require('node:child_process');
const { createReadStream, createWriteStream, writeFileSync } = require('node:fs');
const { join } = require('node:path');
writeFileSync(__filename + '.pid', process.pid + '\\n');
const out = createWriteStream('', { fd: 4 });
const send = (message, done) => out.write(JSON.stringify(message) + '\\0', done);
let pending = '';
createReadStream('', { fd: 3 }).on('data', chunk => {
  pending += chunk;
  for (let end = pending.indexOf('\\0'); end !== -1; end = pending.indexOf('\\0')) {
    const { id, method, sessionId } = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    if (method === 'Browser.close') continue;
    const handshakeDone = method === 'Target.setAutoAttach' && !sessionId;
    send({ id, sessionId, result: {} }, handshakeDone ? () => { ${afterHandshake} } : undefined);
  }
});
`;

  /** 握手之后起一个子进程（进程号写进 child.pid），再报出第一个页面 */
  const FAKE_CHROME = cdpChrome(`
    writeFileSync(join(__dirname, 'child.pid'), String(spawn('sleep', ['600'], { stdio: 'ignore' }).pid));
    const targetInfo = { targetId: 'zz-page', type: 'page', title: '', url: 'about:blank', attached: true, canAccessOpener: false };
    send({ method: 'Target.attachedToTarget', params: { sessionId: 'zz-session', targetInfo, waitingForDebugger: false } });
  `);

  /**
   * 浏览器替身：起来后写进程号（同 writeChrome），每 20 毫秒往用户数据目录里建一次子目录（连同上级一起建，进程还在时删掉的
   * 目录随即又出现）；经管道回 puppeteer 的 CDP 命令一律回错，关闭命令不回
   */
  const FAILING_CHROME = `#!${process.execPath}
const { createReadStream, createWriteStream, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
writeFileSync(__filename + '.pid', process.pid + '\\n');
const profile = process.argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
setInterval(() => mkdirSync(join(profile, 'Default'), { recursive: true }), 20);
const out = createWriteStream('', { fd: 4 });
let pending = '';
createReadStream('', { fd: 3 }).on('data', chunk => {
  pending += chunk;
  for (let end = pending.indexOf('\\0'); end !== -1; end = pending.indexOf('\\0')) {
    const { id, method } = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    if (method !== 'Browser.close') out.write(JSON.stringify({ id, error: { code: -32000, message: 'zz-握手失败' } }) + '\\0');
  }
});
`;

  /** 启动替身浏览器，记下它与它起的子进程的进程号，交回浏览器与主进程 */
  async function launchFakeChrome() {
    const browser = await launch(writeChrome('zz-chrome', FAKE_CHROME).path);
    const main = browser.process();
    if (!main?.pid) throw new Error('取不到替身浏览器的进程');
    group = main.pid;
    child = Number(readFileSync(join(root, 'child.pid'), 'utf8'));
    return { browser, main };
  }

  beforeEach(() => {
    vi.useRealTimers();
    ctl.real = true;
  });
  afterEach(() => {
    // 改坏时子进程留下：核对它还在替身浏览器的进程组里（组里还有进程，组号就不会被复用），整组杀掉
    if (group && child && alive(child)) {
      const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(child)], { encoding: 'utf8' }).trim());
      if (pgid === group) process.kill(-group, 'SIGKILL');
    }
    if (stuck && alive(stuck)) process.kill(stuck, 'SIGKILL');
    group = child = stuck = undefined;
  });

  it('关不掉时强杀浏览器的整个进程组：主进程与它起的子进程都不在，落定时用户数据目录已删', async () => {
    const { browser, main } = await launchFakeChrome();
    const grandchild = child as number;
    expect(alive(grandchild)).toBe(true);
    expect(readdirSync(profiles)).toHaveLength(1);

    await closeChromium(browser);
    expect(main.signalCode).toBe('SIGKILL');
    expect(warn, '强杀之后照常收完尾，不算关闭失败').not.toHaveBeenCalled();
    expect(readdirSync(profiles)).toEqual([]);
    await vi.waitFor(() => expect(alive(grandchild), '浏览器起的子进程').toBe(false), { timeout: 5000 });
  }, 15_000);

  it('握手之后开出第一个页面：照常交回', async () => {
    const { browser } = await launchFakeChrome();
    expect(browser.targets().map(target => target.type())).toContain('page');
  }, 15_000);

  it('启动卡在握手（浏览器起来后不回握手）时调用方停下：强杀，以停下的原因失败，落定时用户数据目录已删', async () => {
    const chrome = writeChrome('zz-stuck-chrome', STUCK_CHROME);
    const ac = new AbortController();
    const failed = launch(chrome.path, ac.signal).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err,
    );
    stuck = await chrome.started();
    expect(readdirSync(profiles), '用户数据目录建在系统临时目录里').toHaveLength(1);
    const reason = new Error('zz-停下');
    ac.abort(reason);

    expect(await within(failed, 5000)).toBe(reason);
    expect(readdirSync(profiles)).toEqual([]);
    await vi.waitFor(() => expect(alive(stuck as number)).toBe(false), { timeout: 5000 });
    expect(readdirSync(profiles), '浏览器进程不在之后').toEqual([]);
  }, 15_000);

  it('握手之后等第一个页面时调用方停下（页面一直不出现）：强杀，以停下的原因失败，不等 30 秒，落定时用户数据目录已删', async () => {
    const chrome = writeChrome('zz-no-page-chrome', cdpChrome(''));
    const ac = new AbortController();
    const reason = new Error('zz-停下');
    // puppeteer 的启动返回之后，launchChromium 开始等第一个页面了再停下
    ctl.afterRealLaunch = () => setImmediate(() => ac.abort(reason));
    const failed = launch(chrome.path, ac.signal).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err,
    );
    stuck = await chrome.started();

    expect(await within(failed, 5000)).toBe(reason);
    expect(readdirSync(profiles)).toEqual([]);
    await vi.waitFor(() => expect(alive(stuck as number)).toBe(false), { timeout: 5000 });
  }, 15_000);

  // 如带 Chromium 沙箱启动、宿主本身又跑在沙箱里：握手照常完成，页面一直不出现，Chrome 随即自己退出
  it('握手之后浏览器随即退出：抛 ChromiumLaunchError 写明启动后随即退出，不等 30 秒，落定时用户数据目录已删', async () => {
    // 自己发 SIGKILL 退出：脚本在 fd 3 上的读占着线程池里的一个线程，process.exit 要等它返回才退得掉
    const chrome = writeChrome('zz-exiting-chrome', cdpChrome("process.kill(process.pid, 'SIGKILL');"));
    const failed = launch(chrome.path).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err as Error,
    );
    stuck = await chrome.started();

    const err = await within(failed, 5000);
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect(err.message).toBe('浏览器启动后随即退出，没有打开第一个页面；浏览器进程已退出（信号 SIGKILL）');
    expect(readdirSync(profiles)).toEqual([]);
  }, 15_000);

  // 握手回错时 puppeteer 发出关闭命令、等浏览器退出，浏览器不回就一直等（时限为 0）：不先强杀的话，删掉的目录又被它建出来
  it('启动失败、浏览器进程还在（握手回错）：先强杀再删，落定时用户数据目录已删，之后也不再出现', async () => {
    const chrome = writeChrome('zz-failing-chrome', FAILING_CHROME);
    const failed = launch(chrome.path).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err,
    );

    const err = await within(failed, 5000);
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect((err as Error).message).toContain('zz-握手失败');
    expect(readdirSync(profiles)).toEqual([]);
    stuck = await chrome.started();
    await vi.waitFor(() => expect(alive(stuck as number)).toBe(false), { timeout: 5000 });
    expect(readdirSync(profiles), '浏览器进程不在之后').toEqual([]);
  }, 15_000);

  it('离线渲染 dispose 时浏览器卡在启动：强杀，dispose 随之落定，在等的渲染以停用的原因失败', async () => {
    const chrome = writeChrome('zz-stuck-chrome', STUCK_CHROME);
    const r = new OfflineRenderer({ sandbox: false, executablePath: chrome.path, idleShutdownSec: 0, logger: quiet });
    const rendering = expect(r.renderPng(request)).rejects.toThrow(/^离线渲染已停用$/);
    stuck = await chrome.started();

    await within(r.dispose(), 5000);
    await rendering;
    expect(readdirSync(profiles)).toEqual([]);
    await vi.waitFor(() => expect(alive(stuck as number)).toBe(false), { timeout: 5000 });
  }, 15_000);
});

// Chrome 的进程单例：用户数据目录里的 SingletonSocket 是符号链接，指向 Chrome 在临时目录里另建的目录中的套接字，同目录还有
// 它放的 SingletonCookie。体面关时 Chrome 自己删；被强杀、崩溃时留下，由启动器在浏览器进程退出后顺着链接删。Windows 上没有
// 这个链接。headless 为 shell 时 headless shell 不建进程单例，这里起自带的 Chrome（headless 为真）
describe.skipIf(process.platform === 'win32')('真 Chrome：进程单例的目录', () => {
  /** 这条用例起的浏览器主进程与它的进程单例的目录（从这次启动的链接里读出） */
  let chrome: ChildProcess | undefined;
  let singletonDir: string | undefined;

  beforeEach(() => {
    vi.useRealTimers();
    ctl.real = true;
  });
  afterEach(() => {
    // 改坏时留下的：浏览器还没退出就整组杀掉（puppeteer 让它自成一组），进程单例的目录删掉
    if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) process.kill(-chrome.pid, 'SIGKILL');
    if (singletonDir) rmSync(singletonDir, { recursive: true, force: true });
    chrome = singletonDir = undefined;
  });

  /** 启动自带的 Chrome，交回浏览器与它的用户数据目录；进程单例的目录记在 singletonDir，在用户数据目录之外 */
  async function launchChrome() {
    const browser = await launchChromium({
      headless: true,
      args: [],
      protocolTimeout: 0,
      sandbox: false,
      logger: { warn },
    });
    chrome = browser.process() ?? undefined;
    const [name] = readdirSync(profiles).filter(entry => entry.startsWith('aalis-chromium-profile-'));
    const profile = join(profiles, name);
    const socket = readlinkSync(join(profile, 'SingletonSocket'));
    singletonDir = dirname(socket);
    expect(existsSync(socket), '链接指着的套接字').toBe(true);
    expect(singletonDir.startsWith(profile)).toBe(false);
    return { browser, profile, singletonDir };
  }

  it('浏览器进程被外面杀掉：用户数据目录与进程单例的目录都删掉', async () => {
    const { profile, singletonDir: singleton } = await launchChrome();

    process.kill((chrome as ChildProcess).pid as number, 'SIGKILL');
    // 先删进程单例的目录、再删用户数据目录
    await vi.waitFor(() => expect(existsSync(profile)).toBe(false), { timeout: 5000 });
    expect(existsSync(singleton)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  }, 30_000);

  it('closeChromium 宽限后强杀（浏览器主进程被暂停、不回关闭命令）：落定时用户数据目录与进程单例的目录都已删', async () => {
    const { browser, profile, singletonDir: singleton } = await launchChrome();

    process.kill((chrome as ChildProcess).pid as number, 'SIGSTOP');
    await closeChromium(browser);
    expect(chrome?.signalCode).toBe('SIGKILL');
    expect(existsSync(singleton)).toBe(false);
    expect(existsSync(profile)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  }, 30_000);

  it('体面关：Chrome 自己删掉进程单例的目录，落定时用户数据目录也已删，不记告警', async () => {
    const { browser, profile, singletonDir: singleton } = await launchChrome();

    await closeChromium(browser);
    expect(chrome?.signalCode).toBeNull();
    expect(existsSync(singleton)).toBe(false);
    expect(existsSync(profile)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  }, 30_000);
});

describe('离线渲染关浏览器', () => {
  const renderer = (options: { idleShutdownSec?: number; stepTimeoutMs?: number } = {}) =>
    new OfflineRenderer({
      sandbox: false,
      executablePath: process.execPath,
      idleShutdownSec: 0,
      logger: quiet,
      ...options,
    });

  it('dispose：关浏览器一直不返回时，宽限后强杀，关闭落定后 dispose 随之落定', async () => {
    const r = renderer();
    await r.renderPng(request);
    ctl.closeHangs = true;
    const disposing = r.dispose();
    const disposed = settledFlag(disposing);

    await vi.advanceTimersByTimeAsync(1999);
    expect(disposed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    await disposing;
    expect(existsSync(launched[0].userDataDir)).toBe(false);
  });

  // 进程退出（崩溃、被外面杀掉）之后的下一次渲染重新启动；这次启动途中 dispose 时，手上还留着已断开的那一个的话，dispose
  // 只关它、不等在途的启动：启动被强杀后删用户数据目录还没做完 dispose 就落定，宿主随即退出时目录留下
  it('浏览器进程退出后重新启动的途中 dispose：等这次启动强杀、删完用户数据目录才落定', async () => {
    const r = renderer();
    await r.renderPng(request);
    launched[0].exit('SIGKILL');
    launched[0].connected = false;
    await vi.waitFor(() => expect(existsSync(launched[0].userDataDir)).toBe(false));
    ctl.noPage = true;
    const rendering = expect(r.renderPng(request)).rejects.toThrow(/^离线渲染已停用$/);
    await vi.waitFor(() => expect(launched).toHaveLength(2));

    await r.dispose();
    expect(launched[1].kill).toHaveBeenCalledTimes(1);
    expect(existsSync(launched[1].userDataDir)).toBe(false);
    await rendering;
  });

  // 断开了、进程却还在（如管道断了）的那一代：重新启动时照 closeChromium 收掉，宽限后强杀
  it('浏览器断开、进程还在时重新启动：上一代宽限后强杀，dispose 等它删完用户数据目录', async () => {
    const r = renderer();
    await r.renderPng(request);
    ctl.closeHangs = true;
    launched[0].connected = false;
    await r.renderPng(request);
    expect(launched).toHaveLength(2);

    const disposing = r.dispose();
    await vi.advanceTimersByTimeAsync(2000);
    await disposing;
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    expect(existsSync(launched[0].userDataDir)).toBe(false);
  });

  it('步骤超时换代：换下的那一代关不掉时，宽限后强杀；dispose 等这次关闭落定', async () => {
    const r = renderer({ stepTimeoutMs: 100 });
    ctl.closeHangs = true;
    ctl.evaluateHangs = true;
    const rendering = expect(r.renderPng(request)).rejects.toThrow('渲染步骤超时（fonts）');
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));

    await vi.advanceTimersByTimeAsync(100);
    await rendering;
    const disposing = r.dispose();
    const disposed = settledFlag(disposing);
    expect(launched[0].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1999);
    expect(disposed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    await disposing;
    expect(existsSync(launched[0].userDataDir)).toBe(false);
  });

  it('空闲关停：关不掉时，宽限后强杀；dispose 等这次关闭落定', async () => {
    const r = renderer({ idleShutdownSec: 1 });
    await r.renderPng(request);
    ctl.closeHangs = true;

    await vi.advanceTimersByTimeAsync(1000);
    expect(launched[0].close).toHaveBeenCalledTimes(1);
    const disposing = r.dispose();
    const disposed = settledFlag(disposing);
    expect(launched[0].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1999);
    expect(disposed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(launched[0].kill).toHaveBeenCalledTimes(1);
    await disposing;
    expect(existsSync(launched[0].userDataDir)).toBe(false);
  });
});
