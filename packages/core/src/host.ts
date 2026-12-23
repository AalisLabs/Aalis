// ============================================================
// host.ts — 宿主的装配
//
// 把配置文档、插件发现与几项宿主服务按固定的先后接到一个 App 上，并管这个实例怎样结束：停机只做一次，重启只受理一次，
// 两者共用同一次带上限的停。平台交来的只有它才知道的东西（HostPlatform）：文档存在哪、日志写到哪、插件从哪里来、
// 怎样换一个新实例、停完之后怎样结束运行。Node 的那一份在 @aalis/runtime。
// ============================================================

import { type PluginStatusEntry, provide, type ServiceInfo, services } from '@aalis/kernel';
import { defaultsFrom, readFieldValue, type SchemaField } from '@aalis/schema-config';
import type { Logger, LogLevel } from '@aalis/schema-log';
import { App } from './app.js';
import { type ConfigProvider, createConfigStore, type SecretStoreInit } from './config-store.js';
import {
  alignConfigFile,
  type ConfigSyncOptions,
  installConfigHotReload,
  withPluginConfigSync,
} from './config-sync.js';
import { CORE_CONFIG_SCHEMA } from './core-config.js';
import { installHostConfig } from './host-config.js';
import type { ConfigDocument } from './host-config-contract.js';
import { createHostLogs, type HostLogSource } from './host-logs.js';
import { hostLogs } from './host-logs-contract.js';
import { hostRestart, type RestartRollback } from './host-restart-contract.js';
import { hostShutdown } from './host-shutdown-contract.js';
import { liveSeats } from './live-seats.js';
import { createPluginDiscovery, type PluginLoader } from './plugin-discovery.js';
import { type PluginDirectory, pluginSource } from './plugin-source-contract.js';
import { reportSlowPlugins } from './slow-plugins.js';
import { stopWithin } from './stop.js';

/**
 * 重启策略：怎么换一个新实例。host-restart 服务受理请求后把控制交给它，时序由策略决定：何时停掉当前实例、
 * 何时起下一个、新实例没接管怎么办。
 */
export interface RestartStrategy {
  /**
   * @param opts.stop 停掉当前 App，至多等配置的 stopTimeoutSeconds，交回停完了没有：到时还没停完的是 false，这时里面可能还有
   * 没关完的插件。与停机共用同一次：哪边先调都只停一次、只计一次时。策略要停就调它，不要等 {@link Host.shutdown}：
   * 那一个要等在途的重启（就是这一次）落定才兑现，两边互等
   * @param opts.signal 宿主开始停机（{@link Host.shutdown}）时断开：重启途中断开了，要的是停下，还没起新实例的不再起
   * @param opts.rollback 发起方给的回滚凭据：仅当策略判定「新实例未能接管」时才使用
   */
  restart(opts: {
    stop: () => Promise<boolean>;
    signal: AbortSignal;
    rollback?: RestartRollback;
  }): void | Promise<void>;
}

/** 交给 {@link HostPlatform.addDirectory} 的插件来源驱动：接目录用得到的只有这几项 */
export interface PluginSourceDriver {
  readonly app: App;
  /** 同 plugin-source 的 rescan */
  rescan(): Promise<string[]>;
  /** 同 plugin-source 的 reload；加载器不能重新导入时照常导入一遍 */
  reload(name: string): Promise<boolean>;
}

/** 平台交来的：只有它才知道的那几样。没给的可选项，对应的服务就不提供 */
export interface HostPlatform {
  /** 配置文档：初始内容、落盘与监听（不给时只在内存里）、密钥存储（不给时没有，密钥以明文留在文档里） */
  config: { initial: Partial<ConfigDocument>; provider?: ConfigProvider; secrets?: SecretStoreInit };
  /** 造 App 的日志器。`level` 是文档里的 logLevel（没写或写错的按默认值），只在这里读一次 */
  logger(level: LogLevel): Logger;
  /** 插件从哪里来 */
  loader: PluginLoader;
  /** 插件配置同步的政策 */
  configSync?: ConfigSyncOptions;
  /** 日志的来源：给了才提供 host-logs */
  logs?: HostLogSource;
  /** 怎样换一个新实例：给了才提供 host-restart */
  restart?: RestartStrategy;
  /**
   * 插件请求关机（host-shutdown）、那一次停机落定之后调：平台在这里结束运行（Node 宿主写完日志、退出进程）。
   * `stopped` 是停完了没有。给了才提供 host-shutdown；平台自己发起的停机（{@link Host.shutdown}）不经它，接着做什么由
   * 调用方自己接在交回的 Promise 上
   */
  exit?(stopped: boolean): void;
  /** 把安装集之外的一个目录接成插件来源（plugin-source 的 addDirectory）：给了才有这个方法 */
  addDirectory?(
    dir: string,
    options: { shared(specifier: string): boolean },
    driver: PluginSourceDriver,
  ): PluginDirectory;
}

export interface Host {
  /**
   * 宿主的 App。停机一律经 {@link Host.shutdown}，不直接调它的 `stop()`：宿主管结束的那一套（断开交给重启策略的信号、
   * 带上限的等、平台的 `exit`）都接在 `shutdown()` 上，直接停 App 的，`start()` 也不知道停机已经开始
   */
  readonly app: App;
  /**
   * 冷启动：接上配置的热重载，发现并登记首批插件，等到没有正在初始化的插件，发起一次保存把配置文件对齐到现在的说明
   * （不等它写完），点名依赖没满足的插件，再让出一个任务：最后激活的插件漏接的拒绝在兑现之前已由平台报出。起完兑现 true。
   * 首批插件加载完之前开始了停机或受理了重启的不再往下做，之后才开始的照做完；两种都等那一次结束落定后兑现 false。停机
   * 开始或重启受理之后才调的不接热重载、不发现插件。只做一次，再调交回同一个 Promise
   */
  start(): Promise<boolean>;
  /**
   * 停机：只做一次，再调交回同一个 Promise。受理当场记下（此后的重启请求被拒）并断开 {@link Host.ending}，下一个微任务里
   * 开始停 App，至多等 stopTimeoutSeconds（停的时候现读）；停完或到时，再等在途的重启落定，兑现停完了没有
   */
  shutdown(): Promise<boolean>;
  /** 停机受理当场断开（{@link Host.shutdown}，插件经 host-shutdown 请求的也算）；只是重启的不断开。交给重启策略的也是它 */
  readonly ending: AbortSignal;
}

/**
 * 仍是 pending 的插件各自 required、此刻却没有提供者的服务（插件实例 id → 服务名，按声明的先后）；都有提供者的不在结果里。
 * 提供者只认 {@link liveSeats} 给的登记方登记的条目。只给出内核的事实，为什么没有（提供它的插件失败、停用、没装）不追
 */
export function unprovidedServices(
  status: readonly Pick<PluginStatusEntry, 'instanceId' | 'state' | 'uses'>[],
  registry: { inspect(service: string): ReadonlyArray<Pick<ServiceInfo, 'seat'>> },
): Map<string, string[]> {
  const live = liveSeats(status);
  const unprovided = new Map<string, string[]>();
  for (const { instanceId, state, uses } of status) {
    if (state !== 'pending') continue;
    const missing = uses
      .filter(u => u.kind === 'required' && !registry.inspect(u.service).some(entry => live.has(entry.seat)))
      .map(u => u.service);
    if (missing.length > 0) unprovided.set(instanceId, missing);
  }
  return unprovided;
}

/**
 * 装出一个宿主实例。交回时宿主服务都已在根上（独占登记）：总有 host-config 与 plugin-source，平台给了对应的项才有
 * host-logs、host-restart、host-shutdown；还没有登记任何插件。平台要在根上另加服务（如 Node 宿主的 host-paths）的，在
 * 调 `start()` 之前经 `app.bind` 加
 */
export function createHost(platform: HostPlatform): Host {
  const { initial, provider, secrets } = platform.config;
  const store = createConfigStore(initial, provider, secrets);
  /** 读一个核心键，按 CORE_CONFIG_SCHEMA 判定，与设置页同一套规则；文档里没写的与不合法的（经 warn 告警）交回 schema 的默认值 */
  const coreValue = (key: string, warn: (line: string) => void): unknown => {
    const value = store.get(key);
    const read = readFieldValue(CORE_CONFIG_SCHEMA[key] as SchemaField, value);
    const fallback = defaultsFrom(CORE_CONFIG_SCHEMA)[key];
    if ('value' in read) return read.value ?? fallback;
    warn(`配置项 ${key} 的值 ${JSON.stringify(value)} 不可用：${read.invalid.source}，按默认值处理`);
    return fallback;
  };
  // logLevel 只在启动时读、改了要重启，它在 core-config.ts 的 CORE_RESTART_KEYS 里：改成热生效或新加启动时才读的键，同步改那一份。
  // 它写错的那条告警要记在 App 的日志器上，而日志器读到它才建：先存着，建好再记
  const invalid: string[] = [];
  const app = new App({ logger: platform.logger(coreValue('logLevel', line => invalid.push(line)) as LogLevel) });
  const configLog = app.logger.child('config');
  for (const line of invalid) configLog.warn(line);

  // 宿主的根绑定：服务查询与宿主服务登记都经它，随 App 停止撤回
  const root = app.bind({ provide, services });
  // 初始化或关闭迟迟不结束的插件由宿主点出来（内核不计时），先于任何插件登记接上
  reportSlowPlugins(app);

  // ── 结束：停机与重启共用同一次带上限的停 ──
  /** 停机受理时断开，交给重启策略 */
  const ending = new AbortController();
  let stopping: Promise<boolean> | undefined;
  /** 停掉 App，至多等配置的 stopTimeoutSeconds：停的时候现读，改了不用重启 */
  const stop = (): Promise<boolean> =>
    (stopping ??= stopWithin(app, coreValue('stopTimeoutSeconds', line => configLog.warn(line)) as number));
  /** 在途的重启：不拒绝，策略的失败已记下 */
  let restarting: Promise<void> | undefined;
  let shutting: Promise<boolean> | undefined;
  // 停在下一个微任务里，不在调用方的栈上。在途的重启看到信号断开就停下、就此返回，只有回滚要做完
  // （重装途中结束运行，工程停在「声明旧版、装着新版」的状态），所以等它落定
  const shutdown = (): Promise<boolean> => {
    if (!shutting) {
      shutting = Promise.resolve().then(async () => {
        const stopped = await stop();
        await restarting;
        return stopped;
      });
      ending.abort();
    }
    return shutting;
  };

  // 宿主服务先于任何插件接上：插件激活时就要用到，文档里的服务偏好要在全部提供者上线前生效
  if (platform.logs) root.provide.use(hostLogs, createHostLogs(platform.logs, app.logger), { exclusive: true });
  const strategy = platform.restart;
  if (strategy)
    root.provide.use(
      hostRestart,
      {
        restart(opts) {
          if (restarting) {
            app.logger.debug('restart: 已受理过一次，本次忽略');
            return;
          }
          if (shutting || app.stopping) throw new Error('重启不可用：应用已开始停机');
          // 下一个微任务里把控制交给策略，不在调用方的栈上
          restarting = Promise.resolve()
            .then(() => strategy.restart({ stop, signal: ending.signal, rollback: opts?.rollback }))
            .catch(err => app.logger.error('restart 失败:', err));
        },
      },
      { exclusive: true },
    );
  const exit = platform.exit?.bind(platform);
  if (exit) {
    let requested = false;
    root.provide.use(
      hostShutdown,
      {
        // 请求几次都只接一次 exit。它接在停机的 Promise 上：与平台自己发起的停机交叠时，各自的后续按请求的先后做
        shutdown() {
          if (requested) return;
          requested = true;
          void shutdown().then(exit);
        },
      },
      { exclusive: true },
    );
  }
  installHostConfig(app, store, platform.configSync);
  // 默认值从 configSchema 派生（唯一声明来源），发现驱动把每个实例交给 App 之前当场深合并进文档
  const discovery = createPluginDiscovery(
    app,
    platform.loader,
    store,
    withPluginConfigSync(app, store, platform.configSync),
  );
  const addDirectory = platform.addDirectory?.bind(platform);
  root.provide.use(
    pluginSource,
    {
      rescan: discovery.rescan,
      loaded: discovery.loaded,
      declaredProvides: discovery.declaredProvides,
      loadFailure: discovery.loadFailure,
      ...(platform.loader.reload && { reload: discovery.reload }),
      ...(addDirectory && {
        addDirectory: (dir: string, options: { shared(specifier: string): boolean }) =>
          addDirectory(dir, options, { app, rescan: discovery.rescan, reload: discovery.reload }),
      }),
    },
    { exclusive: true },
  );

  /** 冷启动途中开始了结束：等它落定 */
  const ended = async (): Promise<false> => {
    await restarting;
    await shutting;
    return false;
  };
  let started: Promise<boolean> | undefined;
  return {
    app,
    shutdown,
    ending: ending.signal,
    start: () =>
      (started ??= (async () => {
        if (shutting || restarting) return ended();
        // 配置外部变更的热重载在发现插件之前就接上（provider 不支持 watch 时收不到变更；文件里新增的后缀实例经发现驱动
        // 登记）：初始化迟迟不返回的插件不挡住外面改的配置生效。首批登记之前到的变更照常处理（换下文档、核对服务偏好、
        // 重载这时已在册的实例）；首批的同步与登记在同一个同步段里现读文档，用的是换下之后的那一份
        installConfigHotReload(app, store, discovery, platform.configSync);
        await discovery.loadAll();
        if (shutting || restarting) return ended();
        // 各插件的 schema 与 i18n 这时都已在场：把配置文件对齐到现在的说明（文本与盘上相同时不重写）
        alignConfigFile(app, store);
        // 加载完仍是 pending 的插件 = required 依赖没满足，而它自己不出任何声音。典型链条：A 缺 apiKey 激活失败（有 error）→
        // 依赖 A 所提供服务的 B 静默挂起，用户只看到 A 的报错，不知道 B 也一并用不了。这里各报一句，只点名缺的服务
        for (const [instance, missing] of unprovidedServices(app.plugins.getStatus(), root.services.use))
          app.logger.warn(`插件 "${instance}" 依赖未满足，未激活：缺少服务 ${missing.join('、')}`);
        // 让出一个任务再定：最后激活的插件在初始化里漏接的拒绝，平台到任务边界才报出，零延时的定时器也在这里到点。到这时
        // 开始了停机或受理了重启的，这次启动同样不算完成
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        return shutting || restarting ? ended() : true;
      })()),
  };
}
