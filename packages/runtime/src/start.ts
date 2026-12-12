import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, normalize } from 'node:path';
import { hostLogs } from '@aalis/api-host-logs';
import { envPrefix, hostPaths } from '@aalis/api-host-paths';
import { hostRestart } from '@aalis/api-host-restart';
import { hostShutdown } from '@aalis/api-host-shutdown';
import { pluginSource } from '@aalis/api-plugin-source';
import {
  App,
  alignConfigFile,
  type ConfigSyncOptions,
  createConfigStore,
  createPluginDiscovery,
  installConfigHotReload,
  installHostConfig,
  type PluginLoader,
  type PluginStatusEntry,
  provide,
  reportSlowPlugins,
  type ServiceInfo,
  services,
  stopWithin,
  withPluginConfigSync,
} from '@aalis/core';
import { CORE_CONFIG_SCHEMA, defaultsFrom, readFieldValue, type SchemaField } from '@aalis/schema-config';
import { isTextError, resolveText } from '@aalis/schema-i18n';
import { DefaultLogger, type LogLevel } from '@aalis/schema-log';
import { installConsoleSink } from './console-sink.js';
import {
  derivePaths,
  HostArgsError,
  initDataDir,
  isDataDirInitialized,
  nameForms,
  parseHostArgs,
  resolveDataDir,
} from './data-dir.js';
import { appendCrashLog, type FileLoggerHandle, setupFileLogger } from './file-logger.js';
import { createHostLogs } from './host-logs.js';
import { acquireInstanceLock } from './instance-lock.js';
import { logHub } from './log-hub.js';
import { createNodeModulesPluginLoader } from './node-modules-loader.js';
import { attachPluginDirectory, withPluginDirectories } from './plugin-directories.js';
import {
  createFsSecretsProvider,
  createFsYamlConfigProvider,
  createHostRestart,
  createProcessRespawnStrategy,
  createServiceRestartStrategy,
  READY_MESSAGE,
  SERVICE_RESTART_EXIT_CODE,
} from './providers.js';

// ============================================================
// start —— Node 宿主一行启动（独立部署与 monorepo 自托管共用）
// ============================================================
//
// 独立部署（scaffold 生成的 index.mjs）：
//   import { start } from '@aalis/runtime';
//   start({ name: 'MyApp', appDir: here });   // 从 node_modules 加载插件 + 默认开控制台/文件日志，数据目录缺省是 here/data
//
// monorepo 自托管（src/index.ts）传仓库根与 monorepo 风味的加载器：
//   start({ name: 'MyApp', appDir, pluginLoader: createFsPluginLoader(join(appDir, 'packages')) });
//
// 命令行只认宿主参数（`--data`、`--profile`、`--init`、`--service`），用来定数据目录与运行形态；出现别的参数报错退出（exit 2），
// 不启动。宿主自己解析命令行时传 `argv: []` 或显式数组。
//
// 数据目录没初始化就拒绝启动，只提示怎样初始化：绝不在找不到数据目录时静默创建一个空的家。
//
// 宿主的「I/O 那一层」（日志 sink）全在本包，日志器只产生 LogEntry。

const START_EXAMPLE = "start({ name: 'MyApp', appDir: dirname(fileURLToPath(import.meta.url)) })";

export interface StartOptions {
  /**
   * 应用给自己的名字，照给人看的样子写（如 `MyApp`）。只许字母与数字、字母开头、32 个字符以内，没给或不合法时报错退出：
   * 本包不替应用起名字。它原样是显示名，用在界面标题、横幅与对外自报的名字上；它的小写是应用名，由应用名派生的有：主配置文件名
   * `<应用名>.config.yaml`；环境变量名的前缀 `<应用名的大写>_`（下面以 `AALIS_` 为例）；日志的根 scope；日志装好之前打到终端的提示的
   * 前缀 `[<应用名>]`。插件经 host-paths 服务读到这两种写法。
   */
  name: string;
  /**
   * 安装集目录，也就是部署目录（package.json 与 node_modules 所在，源码形态另有 packages/），必须是绝对路径。
   * 源码形态的入口传仓库根，脚手架生成的入口传项目目录。`--data`、`AALIS_DATA` 都没给时数据目录在它下面：
   * `data/`，给了 `--profile` / `AALIS_PROFILE` 时是 `data-<名>/`。
   */
  appDir: string;
  /** 插件加载器，默认 createNodeModulesPluginLoader(安装集)；monorepo 传 createFsPluginLoader(<仓库>/packages) */
  pluginLoader?: PluginLoader;
  /**
   * 彩色控制台日志，默认 true（独立部署即有全量级别）。webui-only/嵌入式/测试夹具可传 false：
   * 此时仍把 warn/error 打到 stderr（「装了没反应」与插件解析到「另一份 @aalis/core」被拒载必须出声），
   * 不写 info/debug、不占 stdout。
   */
  consoleSink?: boolean;
  /**
   * 文件日志写到数据目录的 `logs/latest.log`，默认开（WebUI 的日志页尾读这个文件）。
   * 启动时先把上一轮的日志改名保留（编号插在扩展名前：latest.1.log），更早的依次后移，保留 5 份。
   */
  fileLog?: boolean;
  /**
   * 命令行参数，默认 `process.argv.slice(2)`。只认宿主参数：`--data <目录>`、`--profile <名>`、
   * `--init`（初始化数据目录后退出）、`--service`（由服务管理器启动：实例锁被占时以 0 退出，重启交给服务管理器）。出现别的参数报错退出（exit 2），不启动。
   * 宿主自管命令行时传显式数组（`[]` 即不带参数）。
   */
  argv?: string[];
  /**
   * 插件配置同步政策（schema 默认值回填 / 未知字段裁剪 / 热重载）。
   * `trimUnknownFields=false` 时保留 configSchema 之外的未知字段（默认裁剪）。
   */
  configSync?: ConfigSyncOptions;
}

/** 等上一个实例退出的上限：它启动本进程之后当即退出，到时还在就照锁被占着处理 */
const PREDECESSOR_EXIT_WAIT_MS = 10_000;

/**
 * 启动日志里的一行版本：`<label> <版本>`。版本读自 manifest 指的那份 package.json，只在它确是 pkg 这个包、version
 * 是字符串时采用；读不到、或解析到了别的包（如本包被打包进宿主项目，相对路径指到了项目自己的那一份）时只记 label，
 * 不影响启动。给了 via（另一个包的 package.json）时从那个包的位置去找 manifest：取到的是它实际用的那一份
 */
export function versionLine(label: string, pkg: string, manifest: string, via?: string): string {
  try {
    const here = createRequire(import.meta.url);
    const from = via === undefined ? here : createRequire(here.resolve(via));
    const { name, version } = from(manifest) as { name?: unknown; version?: unknown };
    return name === pkg && typeof version === 'string' ? `${label} ${version}` : label;
  } catch {
    return label;
  }
}

/**
 * 仍是 pending 的插件各自 required、此刻却没有提供者的服务（插件实例 id → 服务名，按声明的先后）；都有提供者的不在结果里。
 * 提供者只认宿主的根（登记方为空串）与在运行、在激活的插件登记的条目，被定下要关的插件还登记着的不算：与内核判一条登记
 * 起不起得来同一口径。只给出内核的事实，为什么没有（提供它的插件失败、停用、没装）不追
 */
export function unprovidedServices(
  status: readonly Pick<PluginStatusEntry, 'instanceId' | 'state' | 'uses'>[],
  registry: { inspect(service: string): ReadonlyArray<Pick<ServiceInfo, 'seat'>> },
): Map<string, string[]> {
  const live = new Set([
    '',
    ...status.filter(p => p.state === 'active' || p.state === 'activating').map(p => p.instanceId),
  ]);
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
 * 启动一个 Aalis 实例：YAML 配置 + 插件加载 + 进程级重启 + 日志/终端宿主件。
 * 返回已启动的 App（便于测试或进一步操作）。
 */
export async function start(opts: StartOptions): Promise<App> {
  // 两条输出流先在这里建好：macOS 上终端挂断之后首次取 process.stdout / process.stderr 会卡住（建流时重新打开已挂断的终端设备，
  // 一直等不到），停机路径（下面的 SIGHUP 与写出错）要用到它们。不靠哪个依赖在载入时碰巧把它们建好
  const outputs = [process.stdout, process.stderr];
  // JS 入口可能一个参数都不传：在动数据目录之前停下，不落到别的应用的名字与缺省的数据目录上
  const given = opts?.name;
  if (typeof given !== 'string') {
    console.error(`start() is missing name: pass the application's name, for example ${START_EXAMPLE}.`);
    process.exit(2);
  }
  // 宿主应用只给一个名字，两种写法在这里定下：下面的提示、环境变量名与日志用小写的应用名，显示名随路径交给插件
  const names = nameForms(given);
  if (!names) {
    console.error(
      `Invalid application name "${given}": use only letters and digits, start with a letter, and keep it within 32 characters.`,
    );
    process.exit(2);
  }
  const { name } = names;
  const tag = `[${name}]`;
  if (typeof opts.appDir !== 'string') {
    console.error(
      `${tag} start() is missing appDir: pass the directory of the entry file as appDir, for example ${START_EXAMPLE}.`,
    );
    process.exit(2);
  }
  const { consoleSink = true, fileLog = true } = opts;

  // ── 数据目录：在任何日志与文件写入之前定下来 ──
  // 命令行与环境变量里写的相对路径按启动时的 cwd 解析一次：那是用户在 shell 里的意图。
  // 启动目录可能已被删除，这时 process.cwd() 会抛错；只有遇到相对路径才需要它。
  let startCwd: string | undefined;
  try {
    startCwd = process.cwd();
  } catch {
    startCwd = undefined;
  }
  let hostArgs: ReturnType<typeof parseHostArgs>;
  let resolved: ReturnType<typeof resolveDataDir>;
  try {
    hostArgs = parseHostArgs(opts.argv ?? process.argv.slice(2));
    resolved = resolveDataDir({ name, args: hostArgs, env: process.env, appDir: opts.appDir, cwd: startCwd });
  } catch (err) {
    if (!(err instanceof HostArgsError)) throw err;
    console.error(`${tag} ${err.message}`);
    process.exit(2);
  }
  const appDir = normalize(opts.appDir);
  const declared = derivePaths(resolved.dir, appDir, { ...names, profile: resolved.profile });
  if (hostArgs.init) {
    try {
      initDataDir(declared);
    } catch (err) {
      console.error(`${tag} ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    console.log(`${tag} Initialized the data directory: ${declared.data}`);
    process.exit(0);
  }
  if (!isDataDirInitialized(declared)) {
    console.error(
      `${tag} The data directory is not initialized: ${declared.data}\n` +
        `${tag} Run the start command once with --init to initialize it.`,
    );
    process.exit(1);
  }
  // 交给插件的数据目录是真实路径：符号链接、大小写与末尾分隔符不同的写法指向同一个目录时，插件拿到的是同一个路径
  // （记忆库按它记归属）
  const paths = derivePaths(realpathSync.native(declared.data), appDir, { ...names, profile: resolved.profile });
  // 默认加载器从安装集的 package.json 找插件：缺了它会一个插件都不加载、照样启动，只留一行「发现 0 个插件」
  if (!opts.pluginLoader && !existsSync(join(paths.app, 'package.json'))) {
    console.error(
      `${tag} The install directory ${paths.app} has no package.json, so there are no plugins to load.\n` +
        `${tag} appDir must point to the directory of the entry file, which holds package.json, for example ${START_EXAMPLE}.`,
    );
    process.exit(1);
  }

  // ── 实例锁：同一数据目录只许一个实例。要在写日志之前取到，否则第二个实例一启动就把正在写的 latest.log 轮转走 ──
  // 交接令牌读到就从环境里删掉，不让插件启动的子进程与侧车继承它。
  /** respawn 时把实例锁的交接令牌交给新进程的环境变量 */
  const handoffEnv = `${envPrefix(name)}LOCK_HANDOFF`;
  /**
   * 上一个实例停机没停完、启动本进程后当即退出时设的环境变量：它里面还有没关完的插件，退出之前锁还是它的。本进程等它不在了
   * 再取锁，两个进程不同时用一个数据目录
   */
  const waitEnv = `${envPrefix(name)}LOCK_WAIT`;
  const handoffToken = process.env[handoffEnv];
  delete process.env[handoffEnv];
  const awaitsPredecessor = process.env[waitEnv] !== undefined;
  delete process.env[waitEnv];
  let acquired: ReturnType<typeof acquireInstanceLock>;
  try {
    acquired = acquireInstanceLock(paths.run, { handoffToken });
    for (
      const deadline = Date.now() + PREDECESSOR_EXIT_WAIT_MS;
      awaitsPredecessor && !acquired.ok && Date.now() < deadline;
    ) {
      await new Promise(resolve => setTimeout(resolve, 50));
      acquired = acquireInstanceLock(paths.run, { handoffToken });
    }
  } catch (err) {
    console.error(
      `${tag} Cannot acquire the instance lock in ${paths.run}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  if (!acquired.ok) {
    const { holder, file } = acquired;
    const occupied =
      `${tag} An instance is already running in the data directory ${paths.data}: pid ${holder.pid} (lock file ${file}).\n` +
      `${tag} If you are sure no instance is running (for example, the process was killed and this machine cannot look up ` +
      'process start times, or a container was killed and restarted within the same boot), delete this lock file and start again.';
    if (hostArgs.service) {
      // 服务形态按正常退出：配合 KeepAlive={SuccessfulExit=false}，不会被服务管理器反复重新启动再抢锁
      console.error(`${occupied}\n${tag} Started as a service, so this counts as a normal exit.`);
      process.exit(0);
    }
    console.error(occupied);
    process.exit(1);
  }
  const instanceLock = acquired.lock;
  process.on('exit', () => instanceLock.release());

  // ── 最早期：任何日志之前先装 console sink ──
  // console sink 在 App 之前装：早期的启动日志也要打印。
  // consoleSink: false 仍装 stderr + minLevel warn：加载器拒载「另一份 @aalis/core」的插件记 error，这类错误要出声。
  installConsoleSink(consoleSink ? {} : { target: 'stderr', minLevel: 'warn' });

  const fileLogTarget = fileLog ? join(paths.logs, 'latest.log') : undefined;
  const runtimeScope = `${name}:runtime`;

  // ── fatal handler（覆盖整个 async 启动过程）──
  let fileLogger: FileLoggerHandle | undefined;
  let handlingFatal = false;
  const exitWithFatalLog = async (label: string, err: unknown): Promise<never> => {
    if (handlingFatal) process.exit(1);
    handlingFatal = true;
    console.error(`${label}:`, err);
    try {
      await fileLogger?.flush();
      if (fileLogTarget) await appendCrashLog(label, err, fileLogTarget, runtimeScope);
    } catch {
      /* ignore */
    }
    process.exit(1);
  };
  process.on('uncaughtException', err => void exitWithFatalLog('Uncaught exception', err));
  process.on('unhandledRejection', reason => void exitWithFatalLog('Unhandled promise rejection', reason));

  // ── file logger（async）──
  if (fileLogTarget) fileLogger = await setupFileLogger(fileLogTarget, runtimeScope);

  // ── 组装 App：YAML 配置文档与密钥文件、按 loader 发现插件、用 spawn 重启 ──
  // 配置或密钥文件读不进来（格式有误、读不了、插件配置段不是映射）是环境问题：一行报错退出，不带调用栈（消息不含文件内容）。
  // 这时插件还没加载、没有读者语言，文字对象取英文
  const loadOrExit = <T>(load: () => T): T => {
    try {
      return load();
    } catch (err) {
      const message = isTextError(err)
        ? resolveText(err.text, ['en'])
        : err instanceof Error
          ? err.message
          : String(err);
      console.error(`${tag} ${message}`);
      process.exit(1);
    }
  };
  // 配置读进来之前就要记日志的几处（配置与密钥文件的读写、核心键的告警）用它：级别用 info，App 的日志器要读到 logLevel 才建
  const early = new DefaultLogger(name, 'info', logHub);
  const configLogger = early.child('config');
  const { config, provider } = loadOrExit(() => createFsYamlConfigProvider(paths.config, configLogger));
  const secrets = loadOrExit(() => createFsSecretsProvider(paths.secrets, early.child('secrets')));
  const store = loadOrExit(() => createConfigStore(config, provider, secrets));
  /** 读一个核心键，按 CORE_CONFIG_SCHEMA 判定，与 WebUI 设置页同一套规则；文档里没写的与不合法的（告警）交回 schema 的默认值 */
  const coreValue = (key: string): unknown => {
    const value = store.get(key);
    const read = readFieldValue(CORE_CONFIG_SCHEMA[key] as SchemaField, value);
    const fallback = defaultsFrom(CORE_CONFIG_SCHEMA)[key];
    if ('value' in read) return read.value ?? fallback;
    // 数字照原样显示：JSON.stringify 会把 Infinity / NaN 显示成 null
    const received = typeof value === 'number' ? String(value) : JSON.stringify(value);
    configLogger.warn(`配置项 ${key} 的值 ${received} 不可用：${read.invalid.source}，按默认值处理`);
    return fallback;
  };
  /**
   * 停机之后、退出之前：给停机尾声的日志一个 tick 入队，再等文件日志写完，latest.log 才含完整的关闭日志。只写完、不退订：
   * 重启被终止信号打断时进程还要接着走完那次停机，之后记的照样进文件
   */
  const flushLogs = async (): Promise<void> => {
    await new Promise<void>(r => setImmediate(r));
    await fileLogger?.flush();
  };
  /** 终止信号、输出断开或插件请求的关机（host-shutdown）发起停机时 abort。交给重启策略：重启途中收到的就此停下，不启动新进程，也不改退出码 */
  const terminating = new AbortController();
  // logLevel 只在启动时读、改了要重启，它在 schema-config 的 CORE_RESTART_KEYS 里：改成热生效或新加启动时才读的键，同步改那一份
  const app = new App({ logger: new DefaultLogger(name, coreValue('logLevel') as LogLevel, logHub) });
  /** 停掉 App，至多等配置的 stopTimeoutSeconds：每次停机时现读，改了不用重启 */
  const stop = (): Promise<boolean> => stopWithin(app, coreValue('stopTimeoutSeconds') as number);
  // 版本三行由宿主记，自上而下：本包、core、内核。core 与内核环境无关，不自读 package.json；本包不直接依赖内核，
  // 内核的版本从 core 的位置去找，报的是 core 带出的那一份
  const coreManifest = '@aalis/core/package.json';
  app.logger.info(versionLine('Aalis Runtime', '@aalis/runtime', '../package.json'));
  app.logger.info(versionLine('Aalis Core', '@aalis/core', coreManifest));
  app.logger.info(versionLine('Aalis Kernel', '@aalis/kernel', '@aalis/kernel/package.json', coreManifest));

  // 宿主的根绑定：事件订阅、服务查询与宿主服务登记都经它，随 App 停止撤回
  const host = app.bind({ provide, services });
  // 初始化或关闭迟迟不结束的插件由宿主点出来（内核不计时），先于任何插件登记接上
  reportSlowPlugins(app);
  // 宿主路径、日志与配置文档先于任何插件接上：插件激活时就要用到，文档里的服务偏好要在全部提供者上线前生效。
  // 日志接 App 的日志器写的那个中枢（logHub），历史读本轮的文件日志
  host.provide.use(hostPaths, paths, { exclusive: true });
  host.provide.use(hostLogs, createHostLogs(logHub, fileLogger, app.logger), { exclusive: true });
  const strategy = hostArgs.service
    ? createServiceRestartStrategy({ name, signal: terminating.signal, beforeExit: flushLogs })
    : createProcessRespawnStrategy({
        name,
        cwd: startCwd ?? paths.data,
        env: { [handoffEnv]: instanceLock.handoffToken },
        unstoppedEnv: { [waitEnv]: '1' },
        signal: terminating.signal,
        beforeExit: flushLogs,
      });
  /** 在途的重启：停机等它落定再退出（见 shutdown） */
  let restarting: Promise<void> | undefined;
  host.provide.use(
    hostRestart,
    createHostRestart(app, stop, {
      restart(args) {
        restarting = Promise.resolve(strategy.restart(args));
        return restarting;
      },
    }),
    { exclusive: true },
  );
  installHostConfig(app, store, opts.configSync);
  // 安装集之外的插件目录经 plugin-source 的 addDirectory 接在宿主的加载器之后
  const loader = withPluginDirectories(opts.pluginLoader ?? createNodeModulesPluginLoader(paths.app), paths.app);
  // 默认值从 configSchema 派生（唯一声明来源），发现驱动每批定下要登记的定义后、登记前深合并进文档；登记时原样交给 App
  const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store, opts.configSync));
  host.provide.use(
    pluginSource,
    {
      rescan: () => discovery.rescan(),
      loaded: name => discovery.loaded(name),
      declaredProvides: name => discovery.declaredProvides(name),
      loadFailure: name => discovery.loadFailure(name),
      reload: name => discovery.reload(name),
      addDirectory: (dir, options) => attachPluginDirectory(app, discovery, loader, dir, options),
    },
    { exclusive: true },
  );

  // ── 优雅退出（防止重复调用）──
  // 在加载插件之前就接上：加载与启动期间发起的停机同样走完，已激活的插件照常收尾
  let exiting: Promise<never> | undefined;
  /** 走完停机后以 exitCode 退出。停机途中再来的不另行执行一次，退出码按先来的那次 */
  const shutdown = (exitCode: number): void => {
    exiting ??= (async () => {
      terminating.abort();
      await stop();
      // 在途的重启落定再退出：它看到 abort 就停下、就此返回，只有回滚要做完（重装途中退出，工程停在「声明旧版、装着新版」的
      // 状态）。它被拒的已由 host-restart 记了 error
      await restarting?.catch(() => {});
      await flushLogs();
      return process.exit(exitCode);
    })();
  };
  // 插件请宿主关机（如 /shutdown）与终止信号走同一条停机，受停机的等待上限管，停完或到上限都以 0 退出。下一个微任务里才开始，不在调用方的栈上
  host.provide.use(hostShutdown, { shutdown: () => queueMicrotask(() => shutdown(0)) }, { exclusive: true });
  // 停机要等插件收尾，停机途中再按 Ctrl+C 不打断它（npm start 一次 Ctrl+C 本就送来两个 SIGINT）。要立即退出改按 Ctrl+\：
  // 不接 SIGQUIT，按默认动作当场结束，卡住的事件循环也拦不住；Windows 上对应的是 Ctrl+Break（SIGBREAK）。
  // 提示是给按着键的人看的，直接写 stderr，不经日志：日志级别与控制台输出的设置都可能把它滤掉
  process.on('SIGINT', () => {
    if (!exiting)
      console.error(
        `${tag} Shutting down; press ${process.platform === 'win32' ? 'Ctrl+Break' : 'Ctrl+\\'} to quit now without waiting.`,
      );
    shutdown(0);
  });
  process.on('SIGTERM', () => shutdown(0));
  // 关掉所在的终端时 shell 给前台作业发 SIGHUP，默认动作是不经停机直接结束，插件清理里的落盘全被跳过：接住它走完停机。
  // respawn 出来的后代自成会话，终端关掉时收不到 SIGHUP，只在之后往已挂断的终端写时得到 EIO；输出接在管道上而读端走了是 EPIPE。
  // 这两种写出错同样走完停机。以 --service 运行时输出断了（日志转发进程异常退出）不是要它停：停完以服务重启的退出码结束，由服务
  // 管理器重新启动进程、重新接上输出，以 0 退出的话服务管理器当它正常退出、不再重新启动。两条流上一直挂着监听，写出错都由它接住、不再抛：
  // console 只在流上没有别的 'error' 监听时才自己接住，有工作线程（经 tsx 跑源码时就有）时它的输出接在这两条流上，管道留下的监听
  // 把错误再抛出来，console 也接不住。未捕获的 'error' 经顶部的 fatal handler 以 1 退出，停机断在中途。别的写错误（如输出重定向到
  // 写满的磁盘）只丢掉这次输出，与流上没有监听时 console 的做法一致，文件日志照常
  process.on('SIGHUP', () => shutdown(0));
  const outputLost = hostArgs.service ? SERVICE_RESTART_EXIT_CODE : 0;
  for (const stream of outputs) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EIO' || err.code === 'EPIPE') shutdown(outputLost);
    });
  }

  // 每个定义交给 Core 前已经规范化；首次 apply 与配置快照用同一份字段。返回时没有正在初始化的插件
  await discovery.loadAll();

  // 加载期间已开始停机：不再往下走（不回报父进程、不接热重载），停机走完后进程退出
  if (exiting) await exiting;

  // 各插件的 schema 与 i18n 这时都已在场：把配置文件对齐到现在的说明（文本与盘上相同时不重写）
  alignConfigFile(app, store);

  // 加载完仍是 pending 的插件 = required 依赖没满足，而它自己**不出任何声音**。
  // 典型链条：A 缺 apiKey 激活失败（有 ERROR）→ 依赖 A 所提供服务的 B 静默挂起，
  // 用户只看到 A 的报错，会以为「只是 A 不可用」，不知道 B 也一并废了
  // （实例：embedding-openai 缺 key → memory-vector 永远不激活，向量记忆整个不工作）。
  // 这里各报一句，只点名缺的服务（见 unprovidedServices）
  for (const [instance, missing] of unprovidedServices(app.plugins.getStatus(), host.services.use))
    app.logger.warn(`插件 "${instance}" 依赖未满足，未激活：缺少服务 ${missing.join('、')}`);

  // 向重启我们的父进程回报「已启动」。父进程据此决定放手退出，还是判定本次
  // 更新失败并回滚（见 providers.ts 的 createProcessRespawnStrategy）。
  //
  // 两道防护缺一不可，都为了「本进程绝不能因为报喜而死」：
  // 1. `process.connected` —— 父进程等 ready 超时后会 disconnect + exit，此时通道已关，
  //    但 `process.send` 仍是 function（`?.` 只挡「从来没有 IPC」的非重启启动），
  //    照发会得到 ERR_IPC_CHANNEL_CLOSED；
  // 2. callback —— 通道在判断与发送之间关闭（TOCTOU）时，错误改走 callback。没有它，
  //    Node 会在 nextTick 往 process 上 emit 无监听者的 'error'，直接升级成
  //    uncaughtException 被 start.ts 顶部的 handler 捕获并 exit(1)——**同步 try/catch
  //    接不住**（错误是异步抛的）。症状会是「一重启就没、手动启动就好」。
  if (process.connected) process.send?.({ type: READY_MESSAGE }, undefined, undefined, () => {});
  // 握手完成后解除 IPC 对事件循环的持有——否则父进程退出前本进程无法自然结束。
  process.channel?.unref();

  // 配置外部变更热重载（provider 不支持 watch 时为 no-op）；文件里新增的后缀实例经发现驱动登记。
  installConfigHotReload(app, store, discovery, opts.configSync);
  return app;
}
