import { type ChildProcess, spawn } from 'node:child_process';
import { hasSubscribers } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import puppeteer from '../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js';
import {
  ChromiumLaunchError,
  ChromiumSetupError,
  launchChromium,
  OfflineRenderer,
  type RenderRequest,
  RenderUnavailableError,
} from '../../packages/util-chromium/src/index.js';
import { puppeteerCliPath } from '../../packages/util-chromium/src/launch.js';
import { chromiumProfiles } from '../helpers/chromium-profiles.js';

// ════════════════════════════════════════════════════════════
// 启动与沙箱（真 Chromium）：
// - 关掉 puppeteer 的 SIGINT/SIGTERM/SIGHUP 处理（它默认在 SIGINT 时先杀浏览器、再 process.exit(130)，截断宿主的
//   优雅停机），浏览器由调用方的生命周期关。
// - sandbox 为假：带 --no-sandbox --disable-setuid-sandbox 启动。
// - sandbox 为真：不带这两项启动，启动失败就抛 RenderUnavailableError，不加 --no-sandbox 再启动，下次渲染照样带沙箱启动。
// - 宿主这一侧的连接一断，浏览器随之退出：宿主不经停机退出（崩溃、被 SIGKILL、未捕获异常）时系统关掉宿主持有的
//   全部句柄，浏览器不能整组留下（崩溃与 SIGKILL 时 exit 钩子也不跑）。用例照此关掉与浏览器的连接和子进程的全部管道来模拟。
// - 要启动的可执行文件不在时，不交给 puppeteer、系统临时目录里不留用户数据目录，抛 ChromiumSetupError：调用方给的、
//   puppeteer 配置里的，写明是哪一处给的路径；没给路径、自带的 Chrome 没装，写明没装、该在哪、安装命令。没给路径时求自带 Chrome 的
//   路径，puppeteer 在那一步抛的错（缓存里的 .metadata 不是合法 JSON、平台不受支持）同样抛 ChromiumSetupError、消息是它的原话；
//   建不了用户数据目录、写不进去也是。文件在、系统起不来的同样抛它，不成为未捕获异常（宿主遇到未捕获异常就退出）。
// - 交给 puppeteer 之后启动失败：抛 ChromiumLaunchError、消息是它的原话，后面接上浏览器进程的退出码或信号与它的错误输出（有的话），
//   系统临时目录里不留用户数据目录。
// 「带沙箱启动失败」由外包的 launch 模拟：参数里没有 --no-sandbox 就抛错。
// ════════════════════════════════════════════════════════════

const probe = vi.hoisted(() => ({
  /** 为真时，参数里没有 --no-sandbox 的启动一律失败 */
  failSandboxed: false,
  launches: [] as Array<{ args: string[]; options: Record<string, unknown> }>,
  /** 交给 puppeteer 启动时先跑它 */
  onLaunch: undefined as (() => void) | undefined,
  /** 每次启动的浏览器 */
  browsers: [] as Array<{ process(): ChildProcess | null; disconnect(): Promise<void> }>,
}));

vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', async importOriginal => {
  type Launch = (options?: { args?: string[] } & Record<string, unknown>) => Promise<unknown>;
  const actual = await importOriginal<{ launch: Launch; default: Record<string, unknown> }>();
  const launch: Launch = async (options = {}) => {
    const args = options.args ?? [];
    probe.launches.push({ args: [...args], options: { ...options } });
    probe.onLaunch?.();
    if (probe.failSandboxed && !args.includes('--no-sandbox')) {
      throw new Error('Failed to launch the browser process! No usable sandbox!（模拟）');
    }
    // 测试保底：被测代码没给代理（变异时）就直连，不走本机的系统代理
    const browser = await actual.launch({
      ...options,
      args: args.some(a => a.startsWith('--proxy-server=')) ? args : [...args, '--no-proxy-server'],
    });
    probe.browsers.push(browser as (typeof probe.browsers)[number]);
    return browser;
  };
  // 默认导出换掉 launch，其余照转真的 puppeteer（含读它私有状态的 getter）
  const puppeteer = new Proxy(actual.default, {
    get: (target, key) => (key === 'launch' ? launch : Reflect.get(target, key)),
  });
  return { ...actual, default: puppeteer, launch };
});

const ENTRY = 'https://render.invalid/';
const req: RenderRequest = {
  entry: ENTRY,
  resources: new Map([
    [ENTRY, { body: new TextEncoder().encode('<p>hello</p>'), contentType: 'text/html; charset=utf-8' }],
  ]),
  viewport: { width: 64, height: 32 },
  clip: { kind: 'viewport' },
};

function makeRenderer(sandbox: boolean) {
  const warn = vi.fn();
  const renderer = new OfflineRenderer({
    sandbox,
    idleShutdownSec: 0,
    logger: { info: () => {}, warn },
  });
  renderers.push(renderer);
  return { renderer, warn };
}

const renderers: OfflineRenderer[] = [];

afterEach(async () => {
  for (const r of renderers.splice(0)) await r.dispose();
  // 宿主一侧关掉后没退出的浏览器由这里收掉（主进程一退，辅助进程随之退出）
  for (const b of probe.browsers.splice(0)) {
    const chrome = b.process();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
  }
  probe.failSandboxed = false;
  probe.launches.length = 0;
});

describe('启动参数（真浏览器）', () => {
  it('sandbox 为假时带 --no-sandbox --disable-setuid-sandbox 启动；SIGINT/SIGTERM/SIGHUP 不交给 puppeteer 处理；启动的是 Chrome', async () => {
    const { renderer } = makeRenderer(false);
    await renderer.renderPng(req);
    expect(probe.launches).toHaveLength(1);
    const { args, options } = probe.launches[0];
    expect(args).toContain('--no-sandbox');
    expect(args).toContain('--disable-setuid-sandbox');
    // headless shell 不读用户数据目录里的「不预加载」，在后台先开好页面只能这样关
    expect(args).toContain('--disable-features=Prerender2');
    expect(options.handleSIGINT).toBe(false);
    expect(options.handleSIGTERM).toBe(false);
    expect(options.handleSIGHUP).toBe(false);
    // 不随 puppeteer 配置里的默认浏览器（PUPPETEER_BROWSER、.puppeteerrc）：启动 Firefox 时调用方给的 Chromium 参数它不认
    expect(options.browser).toBe('chrome');
  }, 30_000);
});

describe('宿主不经停机退出（真浏览器）', () => {
  it('宿主持有的连接与管道全部关掉，浏览器随之退出', async () => {
    const { renderer } = makeRenderer(false);
    await renderer.renderPng(req);
    const chrome = probe.browsers[0].process();
    if (!chrome) throw new Error('取不到浏览器进程');
    const exited = once(chrome, 'exit').then(() => 'exited');
    await probe.browsers[0].disconnect();
    for (const stream of chrome.stdio) stream?.destroy();
    const stillRunning = new Promise(r => setTimeout(r, 10_000)).then(() => 'still running');
    expect(await Promise.race([exited, stillRunning])).toBe('exited');
  }, 30_000);
});

describe('沙箱', () => {
  it('sandbox 为真：启动失败就抛 RenderUnavailableError，不加 --no-sandbox 再启动；下次渲染照样带沙箱启动', async () => {
    probe.failSandboxed = true;
    const { renderer, warn } = makeRenderer(true);
    await expect(renderer.renderPng(req)).rejects.toThrow(
      new RenderUnavailableError(
        '离线渲染不可用：Chromium 带沙箱启动失败（Failed to launch the browser process! No usable sandbox!（模拟））',
      ),
    );
    await expect(renderer.renderPng(req)).rejects.toBeInstanceOf(RenderUnavailableError);
    expect(
      probe.launches.map(l => [l.args.includes('--no-sandbox'), l.args.includes('--disable-setuid-sandbox')]),
    ).toEqual([
      [false, false],
      [false, false],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('sandbox 为假也启动失败时抛 RenderUnavailableError，只启动一次', async () => {
    // 在的可执行文件、却不是 Chrome：启动失败
    const broken = new OfflineRenderer({
      sandbox: false,
      executablePath: process.execPath,
      idleShutdownSec: 0,
      logger: { info: () => {}, warn: () => {} },
    });
    renderers.push(broken);
    await expect(broken.renderPng(req)).rejects.toBeInstanceOf(RenderUnavailableError);
    expect(probe.launches.map(l => l.args.includes('--no-sandbox'))).toEqual([true]);
  });
});

describe('启动失败', () => {
  /** 真的 puppeteer 的配置：用例临时改，改完还原 */
  const { configuration } = puppeteer as unknown as { configuration: Record<string, unknown> };
  /** 用例自己的临时目录（见 chromiumProfiles）；用例要用时在 root 下建 puppeteer 的缓存根 */
  let root: string;
  let profiles: string;
  let restore: () => void;
  beforeEach(() => {
    ({ root, profiles, restore } = chromiumProfiles(configuration, 'zz-chromium-launch-'));
  });
  afterEach(() => restore());

  const launchFails = (
    executablePath: string | undefined,
    headless: boolean | 'shell' = true,
    sandbox = false,
    protocolTimeout = 0,
  ) =>
    launchChromium({
      headless,
      executablePath,
      args: [],
      protocolTimeout,
      sandbox,
      logger: { warn() {} },
    }).then(
      () => expect.unreachable('不该启动成功'),
      (err: unknown) => err as Error,
    );

  it.each([
    [
      '调用方给的',
      () => ({
        executablePath: '/nonexistent/zz-chrome',
        message: 'executablePath 指向的文件不在（/nonexistent/zz-chrome）',
      }),
    ],
    [
      'puppeteer 配置里的（PUPPETEER_EXECUTABLE_PATH、.puppeteerrc）',
      () => {
        configuration.executablePath = '/nonexistent/zz-configured-chrome';
        return {
          executablePath: undefined,
          message:
            'puppeteer 配置里的可执行文件不在（/nonexistent/zz-configured-chrome；PUPPETEER_EXECUTABLE_PATH，或 .puppeteerrc 的 executablePath）',
        };
      },
    ],
  ])('配置的可执行文件不在（%s）：抛 ChromiumSetupError，写明是哪一处给的路径，不交给 puppeteer 启动，不在系统临时目录留下用户数据目录', async (_label, configure) => {
    const { executablePath, message } = configure();
    const err = await launchFails(executablePath);
    expect(err).toBeInstanceOf(ChromiumSetupError);
    expect(err.message).toBe(message);
    expect(probe.launches).toEqual([]);
    expect(readdirSync(profiles)).toEqual([]);
  });

  // 无头模式为 shell 时启动的是 headless shell，装的也是它
  it.each([
    [true, 'chrome'],
    ['shell', 'chrome-headless-shell'],
  ] as const)('没给路径、自带的浏览器没装（headless=%s）：抛 ChromiumSetupError，写明没装、该在哪、怎么装，不在系统临时目录留下用户数据目录', async (headless, browser) => {
    configuration.cacheDirectory = '/nonexistent/zz-puppeteer-cache';
    const err = await launchFails(undefined, headless);
    expect(err).toBeInstanceOf(ChromiumSetupError);
    const install = `"${process.execPath}" "${puppeteerCliPath()}" browsers install ${browser}`;
    expect(err.message).toMatch(
      new RegExp(`^自带的 ${browser} 没装（应在 /nonexistent/zz-puppeteer-cache/${browser}/[^）]+）`),
    );
    expect(err.message.endsWith(`，安装：${install}`)).toBe(true);
    expect(readdirSync(profiles)).toEqual([]);
  });

  // 安装途中崩溃时 .metadata 只写了一半：puppeteer 求自带 Chrome 的路径要读它，JSON 解析失败
  it('没给路径、puppeteer 缓存里的 .metadata 不是合法 JSON：求路径时抛的错是 ChromiumSetupError，消息是它的原话', async () => {
    const cache = join(root, 'cache');
    mkdirSync(join(cache, 'chrome'), { recursive: true });
    writeFileSync(join(cache, 'chrome', '.metadata'), '{"aliases": {');
    configuration.cacheDirectory = cache;

    const err = await launchFails(undefined);
    expect(err).toBeInstanceOf(ChromiumSetupError);
    expect(err.cause).toBeInstanceOf(SyntaxError);
    expect(err.message).toBe((err.cause as Error).message);
    expect(readdirSync(profiles)).toEqual([]);
  });

  it('建不了用户数据目录（puppeteer 配置里的临时目录不在）：抛 ChromiumSetupError，消息是文件系统的原话，不交给 puppeteer 启动', async () => {
    configuration.temporaryDirectory = '/nonexistent/zz-puppeteer-tmp';

    const err = await launchFails(process.execPath);
    expect(err).toBeInstanceOf(ChromiumSetupError);
    expect((err.cause as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(err.message).toBe((err.cause as Error).message);
    expect(probe.launches).toEqual([]);
  });

  // 临时目录的路径长到用户数据目录建得出、里面的文件写不进去，同磁盘写满时一样
  it.skipIf(process.platform === 'win32')(
    '用户数据目录建出来了、里面写不进去：还没交给 puppeteer，抛 ChromiumSetupError，不留用户数据目录',
    async () => {
      const limit = process.platform === 'darwin' ? 1024 : 4096;
      let dir = realpathSync(profiles);
      // 留给用户数据目录名（30 字）与里面不到 9 字
      for (let left = limit - 35 - dir.length; left > 1; left = limit - 35 - dir.length)
        dir = join(dir, 'd'.repeat(left > 201 ? 100 : left - 1));
      mkdirSync(dir, { recursive: true });
      configuration.temporaryDirectory = dir;

      const err = await launchFails(process.execPath, true, true);
      expect(err).toBeInstanceOf(ChromiumSetupError);
      expect(err.cause).toMatchObject({ code: 'ENAMETOOLONG', syscall: 'mkdir' });
      expect(probe.launches).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  // 系统起进程的错在子进程的 error 事件里报，没有人听时成为未捕获异常。格式不对的由 spawn 当场抛；Linux 上它们改由 sh 去跑，进程起得来
  type Unstartable = [label: string, file: { text: string; mode: number } | undefined, code: string];
  const garbage: Unstartable = ['格式不对，如没下载完的', { text: '', mode: 0o755 }, 'ENOEXEC'];
  it
    .skipIf(process.platform === 'win32')
    .each<Unstartable>([
      ['是目录，如 macOS 上只写到 .app', undefined, 'EACCES'],
      ['没有执行权限', { text: '', mode: 0o644 }, 'EACCES'],
      ['有执行权限，要的解释器不在', { text: '#!/nonexistent/zz-interpreter\n', mode: 0o755 }, 'ENOENT'],
      ...(process.platform === 'darwin' ? [garbage] : []),
    ])(
    '可执行文件在，系统起不来（%s）：抛 ChromiumSetupError，写明原因，不成为未捕获异常，不留用户数据目录',
    async (_label, file, code) => {
      const path = join(root, 'chrome');
      if (file) writeFileSync(path, file.text, { mode: file.mode });
      else mkdirSync(path);
      const uncaught: unknown[] = [];
      const record = (err: unknown) => void uncaught.push(err);
      process.on('uncaughtException', record);
      const exitListeners = process.listenerCount('exit');
      try {
        const err = await launchFails(path, true, true);
        expect(err).toBeInstanceOf(ChromiumSetupError);
        expect(err.message).toContain(`spawn ${path} ${code}`);
        expect(err.cause).toMatchObject({ code });
        expect(readdirSync(profiles)).toEqual([]);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(uncaught).toEqual([]);
        expect(process.listenerCount('exit')).toBe(exitListeners);
      } finally {
        process.off('uncaughtException', record);
      }
    },
  );

  it('puppeteer 配置里的临时目录是带 .. 的相对路径，可执行文件系统起不来：同样抛 ChromiumSetupError，不成为未捕获异常', async () => {
    configuration.temporaryDirectory = relative(process.cwd(), profiles);
    expect(await launchFails(root, true, true)).toBeInstanceOf(ChromiumSetupError);
    expect(readdirSync(profiles)).toEqual([]);
  });

  it('可执行文件在、系统起不来：同时起不来的别的子进程照旧由起它的一方处理，启动失败后不再听新的子进程', async () => {
    const handed = new Promise<void>(resolve => {
      probe.onLaunch = resolve;
    });
    onTestFinished(() => {
      probe.onLaunch = undefined;
    });
    const launching = launchFails(root, true, true);
    await handed;
    const other = spawn('/nonexistent/zz-other-program');
    expect(other.listenerCount('error')).toBe(0);
    const [failure] = await once(other, 'error');
    expect(failure).toMatchObject({ code: 'ENOENT' });
    expect((await launching).message).toContain(`spawn ${root} EACCES`);
    expect(hasSubscribers('child_process')).toBe(false);
  });

  // Linux 上格式不对的（没下载完、别的架构）由系统改交给 sh 跑，缺动态库的由加载器报：进程起得来、又当即退出，原因只写在它的错误输出里。
  // 被系统按签名杀掉的（macOS）、缺 DLL 的（Windows）什么都不写，只有信号或退出码
  it.skipIf(process.platform === 'win32').each([
    [
      '写了原因的',
      'printf \'chrome: 1: Syntax error: "(" unexpected\\n\' >&2; exit 2',
      '；浏览器进程已退出（退出码 2）；浏览器的错误输出：chrome: 1: Syntax error: "(" unexpected',
    ],
    // 致命错误那一行之后常跟着整份调用栈与寄存器
    [
      '写了很长的，只接开头 2000 字',
      "echo 'FATAL: No usable sandbox!' >&2; i=0; while [ $i -lt 5000 ]; do echo '#0 0x55d0' >&2; i=$((i+1)); done; exit 1",
      `；浏览器进程已退出（退出码 1）；浏览器的错误输出：${`FATAL: No usable sandbox!\n${'#0 0x55d0\n'.repeat(500)}`.slice(0, 2000).trim()}`,
    ],
    ['什么都没写的', 'exit 0', '；浏览器进程已退出（退出码 0）'],
    ['被系统杀掉的', 'kill -9 $$', '；浏览器进程已退出（信号 SIGKILL）'],
  ])(
    '可执行文件起来了又当即退出：抛 ChromiumLaunchError，puppeteer 的原话后面接上怎样退出的与它自己的错误输出（%s）',
    async (_label, script, rest) => {
      const path = join(root, 'chrome');
      writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const err = await launchFails(path, true, true);
      expect(err).toBeInstanceOf(ChromiumLaunchError);
      expect((err.cause as Error).message).not.toBe('');
      expect(err.message).toBe(`${(err.cause as Error).message}${rest}`);
      expect(readdirSync(profiles)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')('一直不握手、到时限被强杀的：不说它自己退出了', async () => {
    const path = join(root, 'chrome');
    writeFileSync(path, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const err = await launchFails(path, true, true, 300);
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect(err.message).toBe((err.cause as Error).message);
    expect(err.message).toContain('timed out');
  });

  it('交给 puppeteer 之后启动失败（带沙箱、沙箱不可用）：抛 ChromiumLaunchError，消息是 puppeteer 的原话，不在系统临时目录留下用户数据目录', async () => {
    probe.failSandboxed = true;
    const err = await launchFails(process.execPath, true, true);
    expect(err).toBeInstanceOf(ChromiumLaunchError);
    expect(err.message).toBe('Failed to launch the browser process! No usable sandbox!（模拟）');
    expect(probe.launches).toHaveLength(1);
    expect(readdirSync(profiles)).toEqual([]);
  });
});

describe('带沙箱真实启动（真浏览器）', () => {
  // 本机不套外层沙箱时是渲染成功。套在外层沙箱里（如 macOS 上 agent 的沙箱 shell）时握手照常完成、第一个页面不出现，Chrome
  // 随即自己退出，抛 RenderUnavailableError；Chrome 不退出时要等到等第一个页面的时限（30 秒），所以用例时限放到 60 秒
  it('渲染成功或抛 RenderUnavailableError，二者之一，并写明是哪一种', async () => {
    const { renderer } = makeRenderer(true);
    const result = await renderer.renderPng(req).then(
      ({ png }) => ({ ok: true as const, png }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    if (result.ok) {
      console.info('[util-chromium] 带沙箱真实启动：渲染成功（本环境 Chrome 沙箱可用）');
      expect(Buffer.from(result.png).subarray(1, 4).toString('ascii')).toBe('PNG');
    } else {
      console.info(`[util-chromium] 带沙箱真实启动：抛 RenderUnavailableError（${String(result.err)}）`);
      expect(result.err).toBeInstanceOf(RenderUnavailableError);
    }
  }, 60_000);
});
