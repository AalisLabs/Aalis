import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ConfigDocument,
  type ConfigProvider,
  config,
  createHost,
  definePlugin,
  defineService,
  type Host,
  type HostPlatform,
  hostConfig,
  hostLogs,
  hostRestart,
  hostShutdown,
  type Logger,
  lifecycle,
  type PluginDefinition,
  type PluginLoader,
  type PluginSourceDriver,
  pluginSource,
  provide,
  type RestartStrategy,
  services,
} from '../../packages/core/src/index.js';
import { DefaultLogger, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// @aalis/core — 宿主的装配（createHost）。这里的宿主是纯内存的：插件从一张定义表来，文档只在内存里，日志收进一个数组，
// 没有文件、进程与信号。只靠 core 把插件带起来、停下、受理重启与关机，交接日志的历史与实时。
// ════════════════════════════════════════════════════════════

type Level = 'debug' | 'info' | 'warn' | 'error';
interface Line {
  level: Level;
  scope: string;
  message: string;
}

/** 把记下的每一条收进 lines 的日志器；子日志器的 scope 接在后面 */
function recorder(lines: Line[], scope = 'mem'): Logger {
  const at =
    (level: Level) =>
    (message: string, ...args: unknown[]) =>
      void lines.push({ level, scope, message: [message, ...args.map(String)].join(' ') });
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: sub => recorder(lines, `${scope}:${sub}`),
  };
}

/** 插件从哪里来：一张定义表。`discovered` 数被问了几次 */
function tableLoader(definitions: readonly PluginDefinition[]): PluginLoader & { discovered: number } {
  const table = new Map(definitions.map(definition => [definition.name, definition]));
  const loader: PluginLoader & { discovered: number } = {
    discovered: 0,
    async discover() {
      loader.discovered++;
      return [...table.keys()].map(name => ({ name, source: name }));
    },
    load: async descriptor => table.get(descriptor.source) ?? null,
  };
  return loader;
}

const hosts: Host[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.shutdown();
  vi.useRealTimers();
});

/** 一个纯内存的宿主：平台只给文档的初始内容、日志器与加载器，别的按用例给 */
function memoryHost(plugins: readonly PluginDefinition[], platform: Partial<HostPlatform> = {}) {
  const lines: Line[] = [];
  const levels: string[] = [];
  const loader = tableLoader(plugins);
  const host = createHost({
    config: { initial: {} },
    logger: level => {
      levels.push(level);
      return recorder(lines);
    },
    loader,
    ...platform,
  });
  hosts.push(host);
  const messages = (level: Level): string[] => lines.filter(line => line.level === level).map(line => line.message);
  return { host, lines, levels, loader, messages };
}

/**
 * 文档能从外面改的宿主，带一个读配置的插件 zz-configured：`seen` 是它历次初始化读到的 tone，`edit` 从外面把文档里它的
 * tone 改成给的值（宿主还没接上监听时抛错）
 */
function editableHost(others: readonly PluginDefinition[] = []) {
  let changed: ((next: ConfigDocument) => void) | undefined;
  const store: ConfigProvider = {
    watch(onChange) {
      changed = onChange;
      return () => {};
    },
  };
  const seen: unknown[] = [];
  const configured = definePlugin({
    name: 'zz-configured',
    configSchema: { tone: { type: 'string', label: '语气', default: 'a' } },
    uses: { config },
    apply: ({ config }) => void seen.push(config.use.tone),
  });
  const made = memoryHost([configured, ...others], { config: { initial: {}, provider: store } });
  const edit = (tone: string): void => {
    if (!changed) throw new Error('宿主还没接上配置的监听');
    changed({
      ...made.host.app.bind({ hostConfig }).hostConfig.use.getAll(),
      plugins: { 'zz-configured': { tone } },
    });
  };
  return { ...made, seen, edit };
}

const states = (host: Host): string[] =>
  host.app.plugins
    .getStatus()
    .map(entry => `${entry.instanceId}:${entry.state}`)
    .sort();
/** 让已排着的微任务与下一拍的回调先跑完 */
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const greet = defineService<{ hello(): string }>('greet');
const missing = defineService<object>('missing');
const provider = definePlugin({
  name: 'zz-provider',
  uses: { provide },
  apply({ provide }) {
    provide.use(greet, { hello: () => 'hi' });
  },
});
const consumer = definePlugin({ name: 'zz-consumer', uses: { greet }, apply() {} });
const waiting = definePlugin({ name: 'zz-waiting', uses: { missing }, apply() {} });
/** 初始化停着，停机叫停它才返回 */
const slow = definePlugin({
  name: 'zz-slow',
  uses: { lifecycle },
  apply: ({ lifecycle }) =>
    new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve())),
});
/** 清理不返回 */
const hang = definePlugin({
  name: 'zz-hang',
  uses: { lifecycle },
  apply({ lifecycle }) {
    lifecycle.use.onDispose(() => new Promise<void>(() => {}));
  },
});
const UNMET = '插件 "zz-waiting" 依赖未满足，未激活：缺少服务 missing';

describe('createHost：只靠 core 起一个纯内存的宿主', () => {
  it('冷启动把插件带起来，点名依赖没满足的；根上独占提供 host-config 与 plugin-source，平台没给的三项不提供', async () => {
    const { host, messages } = memoryHost([provider, consumer, waiting]);
    const registry = host.app.bind({ services }).services.use;
    const exclusive = (): boolean[][] =>
      ['host-config', 'plugin-source', 'host-logs', 'host-restart', 'host-shutdown'].map(name =>
        registry.inspect(name).map(entry => entry.exclusive),
      );
    // 宿主服务在登记任何插件之前就在根上
    expect(exclusive()).toEqual([[true], [true], [], [], []]);
    expect(states(host)).toEqual([]);

    expect(await host.start()).toBe(true);
    expect(states(host)).toEqual(['zz-consumer:active', 'zz-provider:active', 'zz-waiting:pending']);
    expect(messages('warn')).toEqual([UNMET]);
    const source = host.app.bind({ pluginSource }).pluginSource.use;
    expect([source.loaded('zz-provider'), typeof source.reload, typeof source.addDirectory]).toEqual([
      true,
      'undefined',
      'undefined',
    ]);

    expect(await host.shutdown()).toBe(true);
    expect(host.app.stopping).toBe(true);
  });

  it('平台给了对应的项才提供 host-logs、host-restart、host-shutdown；加载器能重新导入才有 reload，给了钩子才有 addDirectory', async () => {
    let synced = 0;
    const directory = { sync: async () => void synced++, remove: async () => {} };
    const attached: unknown[][] = [];
    const loader = { ...tableLoader([provider]), reload: async () => provider };
    const { host } = memoryHost([], {
      loader,
      logs: { hub: new LogHub() },
      restart: { restart() {} },
      exit() {},
      addDirectory: (...args) => {
        attached.push(args);
        return directory;
      },
    });
    const registry = host.app.bind({ services }).services.use;
    expect(
      ['host-logs', 'host-restart', 'host-shutdown'].map(name => registry.inspect(name).map(entry => entry.exclusive)),
    ).toEqual([[true], [true], [true]]);
    await host.start();

    const source = host.app.bind({ pluginSource }).pluginSource.use;
    expect(await source.reload?.('zz-provider')).toBe(true);
    const options = { shared: () => true };
    await source.addDirectory?.('/somewhere', options).sync();
    expect(synced).toBe(1);
    // 钩子拿到的是目录、选项与只有三项的驱动
    const [dir, given, driver] = attached[0] as [string, unknown, PluginSourceDriver];
    expect([dir, given === options, Object.keys(driver).sort(), driver.app === host.app]).toEqual([
      '/somewhere',
      true,
      ['app', 'reload', 'rescan'],
      true,
    ]);
    expect([await driver.rescan(), await driver.reload('zz-provider')]).toEqual([[], true]);
  });

  it('start 与 shutdown 都只做一次：再调交回同一个 Promise，插件只发现一遍', async () => {
    const { host, loader } = memoryHost([provider]);
    const started = host.start();
    expect(host.start()).toBe(started);
    await started;
    expect(loader.discovered).toBe(1);
    const down = host.shutdown();
    expect(host.shutdown()).toBe(down);
    expect(await down).toBe(true);
  });

  it('logLevel 写错：按默认级别造日志器，告警记在它的 config 子日志器上', () => {
    const { lines, levels } = memoryHost([], { config: { initial: { logLevel: 'loud' } as Partial<ConfigDocument> } });
    expect(levels).toEqual(['info']);
    expect(lines.filter(line => line.level === 'warn')).toEqual([
      { level: 'warn', scope: 'mem:config', message: expect.stringContaining('配置项 logLevel 的值 "loud" 不可用') },
    ]);
  });

  it('logLevel 写对了：平台按它造日志器，不记告警', () => {
    const { lines, levels } = memoryHost([], { config: { initial: { logLevel: 'error' } as Partial<ConfigDocument> } });
    expect([levels, lines.filter(line => line.level === 'warn')]).toEqual([['error'], []]);
  });

  it('热重载不等首批插件起完：有插件的初始化还没返回时文档在外面改了，照样按新配置重载', async () => {
    const gate = deferred();
    const stuck = definePlugin({ name: 'zz-stuck', apply: () => gate.promise });
    const { host, seen, edit } = editableHost([stuck]);
    let settled = false;
    const started = host.start().then(ok => {
      settled = true;
      return ok;
    });
    await vi.waitFor(() => expect(states(host)).toContain('zz-stuck:activating'));
    edit('b');
    await vi.waitFor(() => expect(seen).toEqual(['a', 'b']));
    expect(settled).toBe(false);
    gate.resolve();
    expect(await started).toBe(true);
  });

  it('插件登记之前文档在外面改了：首批按改后的那一份登记，不另重载一遍', async () => {
    const { host, seen, edit, loader } = editableHost();
    const gate = deferred();
    const discover = loader.discover;
    loader.discover = async logger => {
      await gate.promise;
      return discover(logger);
    };
    const started = host.start();
    edit('b');
    gate.resolve();
    expect(await started).toBe(true);
    expect(seen).toEqual(['b']);
  });

  it('起完把配置文件对齐到这时的说明：落盘一次，交给存储的说明里有首批插件字段的那一句', async () => {
    const notes: unknown[] = [];
    const store: ConfigProvider = { save: async (_next, given) => void notes.push(given) };
    const noted = definePlugin({
      name: 'zz-noted',
      configSchema: { tone: { type: 'string', label: '语气' } },
      apply() {},
    });
    // 文档里有它的段：说明里才有这一段各字段的那几句
    const initial = { plugins: { 'zz-noted': {} } };
    const { host } = memoryHost([noted], { config: { initial, provider: store } });
    await host.start();
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0])).toContain('语气');
  });

  it('起完那一次对齐还没写成时热扫描装进了新插件：它的说明随后也写出去', async () => {
    const written: string[] = [];
    const gate = deferred();
    const store: ConfigProvider = {
      async save(_next, notes) {
        written.push(JSON.stringify(notes));
        if (written.length === 1) await gate.promise;
      },
    };
    const late = definePlugin({
      name: 'zz-late',
      configSchema: { tone: { type: 'string', label: '语气' } },
      apply() {},
    });
    const found: PluginDefinition[] = [];
    const loader: PluginLoader = {
      discover: async () => found.map(({ name }) => ({ name, source: name })),
      load: async () => late,
    };
    // 文档里已有它的段：装进来时同步没有要改的，要写的只有说明
    const { host } = memoryHost([], { config: { initial: { plugins: { 'zz-late': {} } }, provider: store }, loader });
    await host.start();
    found.push(late);
    expect(await host.app.bind({ pluginSource }).pluginSource.use.rescan()).toEqual(['zz-late']);
    gate.resolve();
    await tick();
    expect(written).toHaveLength(2);
    expect(written[0]).not.toContain('语气');
    expect(written[1]).toContain('语气');
  });

  it('平台的 exit、addDirectory 与日志来源的 readRecent 按方法调：方法里读得到交来的那个对象', async () => {
    const receivers: boolean[] = [];
    const platform: HostPlatform = {
      config: { initial: {} },
      logger: () => recorder([]),
      loader: tableLoader([]),
      logs: {
        hub: new LogHub(),
        async readRecent() {
          receivers.push(this === platform.logs);
          return [];
        },
      },
      exit() {
        receivers.push(this === platform);
      },
      addDirectory() {
        receivers.push(this === platform);
        return { sync: async () => {}, remove: async () => {} };
      },
    };
    const host = createHost(platform);
    hosts.push(host);
    const root = host.app.bind({ hostLogs, pluginSource, hostShutdown });
    await root.hostLogs.use.recent(1);
    root.pluginSource.use.addDirectory?.('/somewhere', { shared: () => true });
    root.hostShutdown.use.shutdown();
    await host.shutdown();
    await tick();
    expect(receivers).toEqual([true, true, true]);
  });

  it('初始化迟迟不返回的插件由宿主点出来', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const stuck = definePlugin({ name: 'zz-stuck', apply: () => gate.promise });
    const { host, messages } = memoryHost([stuck]);
    const started = host.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(messages('warn')).toEqual(['插件 "zz-stuck" 的初始化过了 30 秒还没返回，仍在等']);
    vi.useRealTimers();
    gate.resolve();
    expect(await started).toBe(true);
  });

  it('平台给的同步政策管三处：登记前的同步、host-config 的 applyPluginConfig、热重载', async () => {
    let changed: ((next: ConfigDocument) => void) | undefined;
    const store: ConfigProvider = {
      watch(onChange) {
        changed = onChange;
        return () => {};
      },
    };
    const configured = definePlugin({
      name: 'zz-configured',
      configSchema: { tone: { type: 'string', label: '语气', default: 'a' } },
      apply() {},
    });
    const { host } = memoryHost([configured], {
      config: { initial: { plugins: { 'zz-configured': { tone: 'a', kept: 1 } } }, provider: store },
      configSync: { trimUnknownFields: false },
    });
    const doc = host.app.bind({ hostConfig }).hostConfig.use;
    const section = (): unknown => doc.getAll().plugins?.['zz-configured'];
    await host.start();
    expect(section()).toEqual({ tone: 'a', kept: 1 });

    doc.applyPluginConfig('zz-configured', { tone: 'b', kept: 1, alsoKept: 2 });
    expect(section()).toEqual({ tone: 'b', kept: 1, alsoKept: 2 });

    changed?.({ ...doc.getAll(), plugins: { 'zz-configured': { tone: 'c', outside: 3 } } });
    await vi.waitFor(() => expect(section()).toEqual({ tone: 'c', outside: 3 }));
  });
});

describe('createHost：停机', () => {
  it('ending 在停机开始时断开：平台发起的与插件请求的都算，只是重启的不断开', async () => {
    const restart: RestartStrategy = { restart: async ({ stop }) => void (await stop()) };
    const byPlatform = memoryHost([], { restart }).host;
    byPlatform.app.bind({ hostRestart }).hostRestart.use.restart();
    await tick();
    expect(byPlatform.app.stopping, '前提：重启已把 App 停掉').toBe(true);
    expect(byPlatform.ending.aborted).toBe(false);
    void byPlatform.shutdown();
    expect(byPlatform.ending.aborted).toBe(true);

    const cleaned = deferred();
    const cleaning = definePlugin({
      name: 'zz-cleaning',
      uses: { lifecycle },
      apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => cleaned.promise),
    });
    const byPlugin = memoryHost([cleaning], { exit() {} }).host;
    await byPlugin.start();
    byPlugin.app.bind({ hostShutdown }).hostShutdown.use.shutdown();
    expect(byPlugin.ending.aborted, '受理当场断开，不等插件清理完').toBe(true);
    await tick();
    expect(states(byPlugin)).toEqual(['zz-cleaning:deactivating']);
    cleaned.resolve();
  });

  it('受理当场记下、断开 ending，停 App 在下一个微任务里，不在调用方的栈上；ending 的监听里再调 shutdown 交回同一个 Promise', async () => {
    const { host } = memoryHost([provider], { restart: { restart() {} } });
    await host.start();
    const restart = host.app.bind({ hostRestart }).hostRestart.use;
    let again: Promise<boolean> | undefined;
    host.ending.addEventListener('abort', () => {
      again = host.shutdown();
    });
    const down = host.shutdown();
    expect(host.ending.aborted).toBe(true);
    expect(again).toBe(down);
    expect(host.app.stopping).toBe(false);
    // 受理了就不再收重启
    expect(() => restart.restart()).toThrow('重启不可用：应用已开始停机');
    await Promise.resolve();
    expect(host.app.stopping).toBe(true);
    expect(await down).toBe(true);
  });

  it('冷启动途中开始停机：不对齐、不点名，热重载的监听随停机摘掉，等停机落定才兑现 false', async () => {
    const saves: unknown[] = [];
    const unwatch = vi.fn();
    const { host, messages } = memoryHost([provider, slow, waiting], {
      config: { initial: {}, provider: { save: async next => void saves.push(next), watch: () => unwatch } },
    });
    const order: string[] = [];
    const started = host.start().then(ok => {
      order.push('start');
      return ok;
    });
    await vi.waitFor(() => expect(states(host)).toContain('zz-slow:activating'));
    void host.shutdown().then(() => order.push('shutdown'));
    expect(await started).toBe(false);
    expect(order).toEqual(['shutdown', 'start']);
    expect(messages('warn')).toEqual([]);
    expect([saves, unwatch.mock.calls.length]).toEqual([[], 1]);
  });

  it('停机开始之后才调 start：不再发现插件，兑现 false', async () => {
    const { host, loader } = memoryHost([provider]);
    await host.shutdown();
    expect(await host.start()).toBe(false);
    expect([loader.discovered, states(host)]).toEqual([0, []]);
  });

  it.each([
    'shutdown',
    'restart',
  ] as const)('点名依赖没满足的那一句引出了 %s（日志的订阅方请求的）：这次启动不算完成，兑现 false', async action => {
    const hub = new LogHub();
    // 订阅日志、看到点名的那一句就请求结束的插件：那一句记下之后的微任务里调它
    const watcher = definePlugin({
      name: 'zz-watcher',
      uses: { logs: hostLogs, shutdown: hostShutdown, restart: hostRestart },
      apply({ logs, shutdown, restart }) {
        logs.use.subscribe(entry => {
          if (!entry.message.includes('依赖未满足')) return;
          if (action === 'shutdown') shutdown.use.shutdown();
          else restart.use.restart();
        });
      },
    });
    const { host } = memoryHost([watcher, waiting], {
      logger: level => new DefaultLogger('zz', level, hub),
      logs: { hub },
      restart: { restart: async ({ stop }) => void (await stop()) },
      exit: () => {},
    });
    expect(await host.start()).toBe(false);
    expect(host.app.stopping).toBe(true);
  });

  // 插件初始化里安排的、漏接的，平台到任务边界才执行、才报出：排在这一拍里的都算启动途中的
  it.each([
    'shutdown',
    'restart',
  ] as const)('最后激活的插件在初始化里用零延时的定时器请求 %s：这次启动不算完成，等它落定后兑现 false', async action => {
    const gate = deferred();
    const late = definePlugin({
      name: 'zz-late',
      uses: { shutdown: hostShutdown, restart: hostRestart, lifecycle },
      apply({ shutdown, restart, lifecycle }) {
        lifecycle.use.onDispose(() => gate.promise);
        setTimeout(() => (action === 'shutdown' ? shutdown.use.shutdown() : restart.use.restart()), 0);
      },
    });
    const { host } = memoryHost([late], {
      restart: { restart: async ({ stop }) => void (await stop()) },
      exit: () => {},
    });
    const settled = vi.fn();
    const started = host.start();
    void started.then(settled);
    await vi.waitFor(() => expect(host.app.stopping).toBe(true));
    await tick();
    expect(settled).not.toHaveBeenCalled();
    gate.resolve();
    expect(await started).toBe(false);
  });

  it('文档里没写 stopTimeoutSeconds：清理不返回时按默认的 30 秒等，到时兑现 false', async () => {
    const { host, messages } = memoryHost([hang]);
    await host.start();
    vi.useFakeTimers();
    let settled = false;
    const down = host.shutdown().then(stopped => {
      settled = true;
      return stopped;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await down).toBe(false);
    expect(messages('error')).toEqual([expect.stringContaining('停机等了 30 秒还没做完')]);
  });

  it('stopTimeoutSeconds 写错：停的时候告警一次，按默认的 30 秒等', async () => {
    const { host, lines } = memoryHost([hang], {
      config: { initial: { stopTimeoutSeconds: 'soon' } as Partial<ConfigDocument> },
    });
    await host.start();
    vi.useFakeTimers();
    expect(lines.filter(line => line.level === 'warn')).toEqual([]);
    let stopped: boolean | undefined;
    void host.shutdown().then(result => {
      stopped = result;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(stopped).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(false);
    expect(lines.filter(line => line.level === 'warn')).toEqual([
      {
        level: 'warn',
        scope: 'mem:config',
        message: expect.stringContaining('配置项 stopTimeoutSeconds 的值 "soon" 不可用'),
      },
    ]);
  });
});

describe('createHost：插件请求关机（host-shutdown）', () => {
  /** 激活时把「请求关机」交出来的插件 */
  function asker(hand: { ask?: () => void }) {
    return definePlugin({
      name: 'zz-asker',
      uses: { shutdown: hostShutdown },
      apply({ shutdown }) {
        hand.ask = () => shutdown.use.shutdown();
      },
    });
  }

  it('core 先停完，再调平台的 exit 一次，交给它停完了没有；请求几次也只调一次，停机不在调用方的栈上', async () => {
    const hand: { ask?: () => void } = {};
    const exit = vi.fn();
    const { host } = memoryHost([asker(hand)], { exit });
    await host.start();
    hand.ask?.();
    hand.ask?.();
    expect(host.app.stopping).toBe(false);
    await Promise.resolve();
    expect(host.app.stopping).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    await host.shutdown();
    await tick();
    expect(exit.mock.calls).toEqual([[true]]);
  });

  it('清理不返回、停机等到了上限：交给平台的 exit 的是 false', async () => {
    const hand: { ask?: () => void } = {};
    const exit = vi.fn();
    const { host } = memoryHost([asker(hand), hang], { exit });
    await host.start();
    vi.useFakeTimers();
    hand.ask?.();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exit.mock.calls).toEqual([[false]]);
  });

  it.each([
    ['插件先请求', ['exit', 'platform']],
    ['平台先发起', ['platform', 'exit']],
  ])('与平台自己发起的停机交叠（%s）：各自的后续按请求的先后做', async (label, expected) => {
    const hand: { ask?: () => void } = {};
    const order: string[] = [];
    const { host } = memoryHost([asker(hand)], { exit: () => void order.push('exit') });
    await host.start();
    const platform = (): void => void host.shutdown().then(() => order.push('platform'));
    if (label === '插件先请求') hand.ask?.();
    platform();
    if (label === '平台先发起') hand.ask?.();
    await host.shutdown();
    await tick();
    expect(order).toEqual(expected);
  });
});

describe('createHost：重启（host-restart）', () => {
  type Handed = Parameters<RestartStrategy['restart']>[0];

  it('下一个微任务里把控制交给策略，自己不停机；rollback 原样交到；只受理一次，再调记一条 debug，停开始之后再调也是', async () => {
    const handed: Handed[] = [];
    const { host, messages } = memoryHost([], { restart: { restart: opts => void handed.push(opts) } });
    await host.start();
    const restart = host.app.bind({ hostRestart }).hostRestart.use;
    const rollback = { reason: 'zz-update', restore: [] };
    restart.restart({ rollback });
    expect(handed).toEqual([]);
    await Promise.resolve();
    expect(handed).toHaveLength(1);
    expect([handed[0].rollback === rollback, handed[0].signal.aborted, host.app.stopping]).toEqual([
      true,
      false,
      false,
    ]);

    restart.restart();
    const stopped = handed[0].stop();
    expect(host.app.stopping).toBe(true);
    expect(() => restart.restart()).not.toThrow();
    await stopped;
    expect(handed).toHaveLength(1);
    expect(messages('debug').filter(message => message.startsWith('restart'))).toEqual([
      'restart: 已受理过一次，本次忽略',
      'restart: 已受理过一次，本次忽略',
    ]);
  });

  it('停机断开交给策略的信号，并等在途的重启落定才兑现', async () => {
    const handed: Handed[] = [];
    const gate = deferred();
    const { host } = memoryHost([provider], {
      restart: {
        async restart(opts) {
          handed.push(opts);
          await gate.promise;
        },
      },
    });
    await host.start();
    host.app.bind({ hostRestart }).hostRestart.use.restart();
    await Promise.resolve();
    let settled = false;
    const down = host.shutdown().then(stopped => {
      settled = true;
      return stopped;
    });
    await vi.waitFor(() => expect(host.app.stopping).toBe(true));
    expect(handed[0].signal).toBe(host.ending);
    expect(host.ending.aborted).toBe(true);
    await tick();
    expect(settled).toBe(false);
    gate.resolve();
    expect(await down).toBe(true);
  });

  it('交给策略的 stop 与停机共用同一次带上限的停：清理不返回时超时只报一条，上限是停的时候现读的', async () => {
    const stops: Promise<boolean>[] = [];
    const { host, messages } = memoryHost([hang], {
      config: { initial: { stopTimeoutSeconds: 50 } as Partial<ConfigDocument> },
      restart: { restart: ({ stop }) => void stops.push(stop()) },
    });
    await host.start();
    vi.useFakeTimers();
    host.app.bind({ hostConfig }).hostConfig.use.set('stopTimeoutSeconds' as never, 2 as never);
    host.app.bind({ hostRestart }).hostRestart.use.restart();
    const down = host.shutdown();
    await vi.advanceTimersByTimeAsync(2000);
    expect([await stops[0], await down]).toEqual([false, false]);
    expect(messages('error').filter(message => message.startsWith('停机等了'))).toEqual([
      expect.stringContaining('停机等了 2 秒还没做完'),
    ]);
  });

  it.each([
    [
      '同步抛错',
      () => {
        throw new Error('zz-boom');
      },
    ],
    ['交回被拒的 Promise', () => Promise.reject(new Error('zz-boom'))],
  ])('策略%s：只记一条 error，附上原因', async (_, restart) => {
    const { host, messages } = memoryHost([], { restart: { restart } });
    await host.start();
    host.app.bind({ hostRestart }).hostRestart.use.restart();
    await tick();
    expect(messages('error')).toEqual(['restart 失败: Error: zz-boom']);
  });

  it('App 已在停（平台直接停了它）：未受理过的重启抛错，不调策略', async () => {
    const restart = vi.fn();
    const { host } = memoryHost([], { restart: { restart } });
    await host.start();
    const service = host.app.bind({ hostRestart }).hostRestart.use;
    void host.app.stop();
    expect(() => service.restart()).toThrow('重启不可用：应用已开始停机');
    await tick();
    expect(restart).not.toHaveBeenCalled();
  });

  it('重启受理之后才调 start：不再发现插件，等那次重启落定才兑现 false', async () => {
    const gate = deferred();
    const { host, loader } = memoryHost([provider], { restart: { restart: () => gate.promise } });
    host.app.bind({ hostRestart }).hostRestart.use.restart();
    let settled = false;
    const started = host.start().then(ok => {
      settled = true;
      return ok;
    });
    await tick();
    expect([settled, loader.discovered]).toEqual([false, 0]);
    gate.resolve();
    expect(await started).toBe(false);
    expect(states(host)).toEqual([]);
  });

  it('冷启动途中受理了重启：不点名，等那次重启落定才兑现 false', async () => {
    const restarter = definePlugin({
      name: 'zz-restarter',
      uses: { restart: hostRestart },
      apply({ restart }) {
        restart.use.restart();
      },
    });
    const gate = deferred();
    const { host, messages } = memoryHost([provider, restarter, waiting], {
      restart: {
        async restart({ stop }) {
          await stop();
          await gate.promise;
        },
      },
    });
    let settled = false;
    const started = host.start().then(ok => {
      settled = true;
      return ok;
    });
    await vi.waitFor(() => expect(host.app.stopping).toBe(true));
    await tick();
    expect(settled).toBe(false);
    gate.resolve();
    expect(await started).toBe(false);
    expect(messages('warn')).toEqual([]);
  });
});

describe('createHost：日志（host-logs）', () => {
  /** 一个日志中枢与照它记下的全部条目：平台拿后者当历史 */
  function recorded() {
    const hub = new LogHub();
    const kept: LogEntry[] = [];
    hub.onEntry(entry => void kept.push(entry));
    const gate = deferred();
    const readRecent = async (limit: number, accept: (entry: LogEntry) => boolean): Promise<LogEntry[]> => {
      await gate.promise;
      return kept.filter(accept).slice(-limit);
    };
    return { hub, readRecent, release: gate.resolve, log: new DefaultLogger('zz', 'debug', hub) };
  }

  it('历史取平台的 readRecent，实时接它的中枢：补发途中记的排在后面，按 seq 不重不漏', async () => {
    const { hub, readRecent, release, log } = recorded();
    const { host } = memoryHost([], { logs: { hub, readRecent } });
    const logs = host.app.bind({ hostLogs }).hostLogs.use;
    for (let i = 0; i < 4; i++) log.info(`历史 ${i}`);
    const seen: number[] = [];
    logs.subscribe(
      entry => {
        seen.push(entry.seq);
        if (entry.seq === 2) log.info('回调里记的');
      },
      { history: 2 },
    );
    log.info('历史还没读到');
    release();
    await vi.waitFor(() => expect(seen).toContain(5));
    log.info('补发完之后');
    await tick();
    expect(seen).toEqual([2, 3, 4, 5, 6]);
  });

  it('recent 按条数、before 与 match 取；条数不到 1 的一条不给', async () => {
    const { hub, readRecent, release, log } = recorded();
    release();
    const { host } = memoryHost([], { logs: { hub, readRecent } });
    const logs = host.app.bind({ hostLogs }).hostLogs.use;
    for (let i = 0; i < 6; i++) log.info(`日志 ${i}`);
    const seqs = async (found: Promise<LogEntry[]>): Promise<number[]> => (await found).map(entry => entry.seq);
    expect(await seqs(logs.recent(2))).toEqual([4, 5]);
    expect(await seqs(logs.recent(2, { before: 4 }))).toEqual([2, 3]);
    expect(await seqs(logs.recent(2, { match: entry => entry.seq % 2 === 1 }))).toEqual([3, 5]);
    expect(await seqs(logs.recent(2, { before: 5, match: entry => entry.seq % 2 === 1 }))).toEqual([1, 3]);
    // 筛选按方法调：match 里读得到选项对象
    const from = {
      min: 4,
      match(entry: LogEntry) {
        return entry.seq >= this.min;
      },
    };
    expect(await seqs(logs.recent(5, from))).toEqual([4, 5]);
    expect([await logs.recent(0), await logs.recent(-1), await logs.recent(0.5)]).toEqual([[], [], []]);
  });

  it('平台没给 readRecent：没有历史，带历史的订阅只收此后的', async () => {
    const { hub, log } = recorded();
    const { host } = memoryHost([], { logs: { hub } });
    const logs = host.app.bind({ hostLogs }).hostLogs.use;
    log.info('订阅之前');
    expect(await logs.recent(5)).toEqual([]);
    const seen: number[] = [];
    logs.subscribe(entry => void seen.push(entry.seq), { history: 5 });
    await tick();
    log.info('订阅之后');
    await tick();
    expect(seen).toEqual([1]);
  });

  it('listener 不在记日志的调用栈上调：下一个微任务里按序送到，回调里再记的排在后面', async () => {
    const { hub, readRecent, log } = recorded();
    const { host } = memoryHost([], { logs: { hub, readRecent } });
    const seen: number[] = [];
    host.app.bind({ hostLogs }).hostLogs.use.subscribe(entry => {
      seen.push(entry.seq);
      if (entry.seq === 0) log.info('回调里记的');
    });
    const schedule = vi.spyOn(globalThis, 'queueMicrotask');
    log.info('一');
    log.info('二');
    expect(seen).toEqual([]);
    // 一批只排一次：记日志是热路径
    expect(schedule).toHaveBeenCalledOnce();
    schedule.mockRestore();
    await Promise.resolve();
    expect(seen).toEqual([0, 1, 2]);
    log.info('下一批');
    await Promise.resolve();
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('退订之后不再调：已记下、还没送的也不送，别的订阅照收', async () => {
    const { hub, log } = recorded();
    const { host } = memoryHost([], { logs: { hub } });
    const logs = host.app.bind({ hostLogs }).hostLogs.use;
    const seen: string[] = [];
    const off = logs.subscribe(entry => void seen.push(`甲${entry.seq}`));
    logs.subscribe(entry => void seen.push(`乙${entry.seq}`));
    log.info('退订之前');
    off();
    log.info('退订之后');
    await tick();
    expect(seen).toEqual(['乙0', '乙1']);
  });

  it('送到一半退订：同一批里余下的不再送', async () => {
    const { hub, log } = recorded();
    const { host } = memoryHost([], { logs: { hub } });
    const seen: number[] = [];
    const off = host.app.bind({ hostLogs }).hostLogs.use.subscribe(entry => {
      seen.push(entry.seq);
      off();
    });
    log.info('一');
    log.info('二');
    await tick();
    expect(seen).toEqual([0]);
  });

  it('退订就从平台的中枢上摘掉', () => {
    const off = vi.fn();
    const { host } = memoryHost([], { logs: { hub: { onEntry: () => off } } });
    const unsubscribe = host.app.bind({ hostLogs }).hostLogs.use.subscribe(() => {});
    expect(off).not.toHaveBeenCalled();
    unsubscribe();
    expect(off).toHaveBeenCalledOnce();
  });

  it('listener 抛错或返回被拒的 Promise：只丢那一次，此后的照送，不变成未处理的拒绝', async () => {
    const { hub, log } = recorded();
    const { host } = memoryHost([], { logs: { hub } });
    const seen: number[] = [];
    host.app.bind({ hostLogs }).hostLogs.use.subscribe(entry => {
      seen.push(entry.seq);
      if (entry.seq === 0) throw new Error('zz-listener');
      if (entry.seq === 1) return Promise.reject(new Error('zz-listener'));
    });
    for (let i = 0; i < 3; i++) log.info(`日志 ${i}`);
    await tick();
    expect(seen).toEqual([0, 1, 2]);
  });

  it('提交的配置 App 不受理、记告警时，订阅日志的插件随即保存：存出去的没有被拒的那一份', async () => {
    const hub = new LogHub();
    // 引用的值在密钥存储里放得下，换进配置里更深的位置就过深：App 换配置时记一条告警、不受理
    let deep: unknown = 'sk-test-009';
    for (let i = 0; i < 62; i++) deep = [deep];
    const disk: { plugins?: unknown; secrets: Record<string, unknown> } = { secrets: { k: 'sk-test-000', deep } };
    const section = { model: 'm1', apiKey: { $secret: 'k' } };
    const secret = { type: 'string', label: 'K', secret: true } as const;
    const target = definePlugin({
      name: 'zz-target',
      configSchema: {
        model: { type: 'string', label: 'M' },
        apiKey: secret,
        conns: { type: 'array', label: 'C', items: { token: secret } },
      },
      apply() {},
    });
    let saved = 0;
    const saver = definePlugin({
      name: 'zz-saver',
      uses: { logs: hostLogs, hostConfig },
      apply({ logs, hostConfig }) {
        logs.use.subscribe(async entry => {
          if (!entry.message.includes('新配置无效')) return;
          await hostConfig.use.save();
          saved++;
        });
      },
    });
    const { host } = memoryHost([target, saver], {
      logger: level => new DefaultLogger('zz', level, hub),
      logs: { hub },
      config: {
        initial: { plugins: { 'zz-target': section } },
        provider: {
          save(doc) {
            disk.plugins = structuredClone(doc.plugins);
          },
        },
        secrets: {
          values: structuredClone(disk.secrets),
          provider: {
            save(values) {
              disk.secrets = structuredClone(values);
            },
          },
        },
      },
    });
    await host.start();
    const refused = { model: 'm2', apiKey: 'sk-test-001', conns: [{ token: { $secret: 'deep' } }] };
    const caps = host.app.bind({ hostConfig }).hostConfig.use;
    expect(await caps.applyPluginConfig('zz-target', refused)).toEqual({ status: 'refused' });
    await vi.waitFor(() => expect(saved).toBe(1));
    expect(disk.plugins).toMatchObject({ 'zz-target': section });
    expect(disk.secrets.k).toBe('sk-test-000');
  });

  it('读历史失败：记一条告警，只送此后的', async () => {
    const { hub, log } = recorded();
    const { host, messages } = memoryHost([], {
      logs: { hub, readRecent: () => Promise.reject(new Error('zz-unreadable')) },
    });
    const seen: number[] = [];
    host.app.bind({ hostLogs }).hostLogs.use.subscribe(entry => void seen.push(entry.seq), { history: 3 });
    log.info('订阅之后');
    await tick();
    expect(seen).toEqual([0]);
    expect(messages('warn')).toEqual(['日志订阅没能补发历史，只送此后的: Error: zz-unreadable']);
  });

  it('补发途中订阅者抛错：只丢那一条，余下的历史与此后的照送', async () => {
    const { hub, readRecent, release, log } = recorded();
    release();
    const { host } = memoryHost([], { logs: { hub, readRecent } });
    for (let i = 0; i < 3; i++) log.info(`历史 ${i}`);
    const seen: number[] = [];
    host.app.bind({ hostLogs }).hostLogs.use.subscribe(
      entry => {
        seen.push(entry.seq);
        if (entry.seq === 1) throw new Error('zz-listener');
      },
      { history: 2 },
    );
    await tick();
    log.info('此后');
    await tick();
    expect(seen).toEqual([1, 2, 3]);
  });

  it('插件的订阅归它这一次激活：停用之后不再收到，历史还没读回来就停用的、读回来也不补发', async () => {
    const { hub, readRecent, release, log } = recorded();
    const seen: string[] = [];
    const reader = definePlugin({
      name: 'zz-reader',
      uses: { logs: hostLogs },
      apply({ logs }) {
        logs.use.subscribe(entry => void seen.push(`实时:${entry.message}`));
        logs.use.subscribe(entry => void seen.push(`带历史:${entry.message}`), { history: 5 });
      },
    });
    const { host } = memoryHost([reader], { logs: { hub, readRecent } });
    log.info('之前');
    await host.start();
    log.info('在跑');
    await tick();
    await host.app.plugins.disable('zz-reader');
    release();
    await tick();
    log.info('之后');
    await tick();
    expect(seen).toEqual(['实时:在跑']);
  });
});
