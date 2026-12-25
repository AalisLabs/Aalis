import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, normalize } from 'node:path';
import { format } from 'node:util';
import { envPrefix, hostPaths } from '@aalis/api-host-paths';
import { type App, type ConfigSyncOptions, createHost, type PluginLoader, provide } from '@aalis/core';
import { isTextError, resolveText } from '@aalis/schema-i18n';
import { DefaultLogger } from '@aalis/schema-log';
import { installConsoleSink, visible } from './console-sink.js';
import {
  derivePaths,
  HostArgsError,
  initDataDir,
  isDataDirInitialized,
  nameForms,
  parseHostArgs,
  pathExists,
  resolveDataDir,
} from './data-dir.js';
import { exitProcess } from './exit.js';
import { appendCrashLog, type FileLoggerHandle, setupFileLogger } from './file-logger.js';
import { readRecentFrom } from './host-logs.js';
import { acquireInstanceLock } from './instance-lock.js';
import { logHub } from './log-hub.js';
import { createNodeModulesPluginLoader } from './node-modules-loader.js';
import { attachPluginDirectory, withPluginDirectories } from './plugin-directories.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from './providers.js';
import {
  createProcessRespawnStrategy,
  createServiceRestartStrategy,
  reportReady,
  SERVICE_RESTART_EXIT_CODE,
} from './restart.js';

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
   * 此时仍把进了日志中枢的 warn/error 打到 stderr（插件解析到「另一份 @aalis/core」被拒载这类 error 要出声；
   * 被 `logLevel` 滤掉的 warn 不在其内），不写 info/debug、不占 stdout。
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
    /* 留空：下面遇到相对路径时报错 */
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
  // 数据目录初始化不了、进不去，配置或密钥文件读不进来（格式有误、读不了、插件配置段不是映射）都是环境问题：一行报错退出，
  // 不带调用栈（消息不含文件内容）。这时插件还没加载、没有读者语言，文字对象取英文
  const loadOrExit = <T>(load: () => T, prefix = ''): T => {
    try {
      return load();
    } catch (err) {
      const message = isTextError(err)
        ? resolveText(err.text, ['en'])
        : err instanceof Error
          ? err.message
          : String(err);
      console.error(`${tag} ${prefix}${message}`);
      process.exit(1);
    }
  };
  if (hostArgs.init) {
    loadOrExit(() => initDataDir(declared));
    console.log(`${tag} Initialized the data directory: ${declared.data}`);
    process.exit(0);
  }
  // 目录进不去这类错误照实报，不说成没初始化
  const initialized = loadOrExit(
    () => isDataDirInitialized(declared),
    `Cannot read the data directory ${declared.data}: `,
  );
  if (!initialized) {
    console.error(
      `${tag} The data directory is not initialized: ${declared.data}\n` +
        `${tag} Run the start command once with --init to initialize it.`,
    );
    process.exit(1);
  }
  // 交给插件的数据目录是真实路径：符号链接、大小写与末尾分隔符不同的写法指向同一个目录时，插件拿到的是同一个路径
  // （记忆库按它记归属）
  const paths = derivePaths(realpathSync.native(declared.data), appDir, { ...names, profile: resolved.profile });
  // 默认加载器从安装集的 package.json 找插件：没有它一个插件都装不上，在这里写明原因、不启动。安装集进不去的照实报，不说成没有
  const manifestPath = join(paths.app, 'package.json');
  if (
    !opts.pluginLoader &&
    !loadOrExit(() => pathExists(manifestPath), `Cannot read the install directory ${paths.app}: `)
  ) {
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
   * 上一个实例停机没停完、启动本进程后当即退出时设的环境变量：它里面还有没关完的插件，退出之前锁还是它的。本进程等它退出时
   * 放了锁再取：放锁在它的 exit 监听里，那之后它不再跑异步代码，只剩排在后面登记的 exit 监听
   */
  const waitEnv = `${envPrefix(name)}LOCK_WAIT`;
  const handoffToken = process.env[handoffEnv];
  delete process.env[handoffEnv];
  const awaitsPredecessor = process.env[waitEnv] !== undefined;
  delete process.env[waitEnv];
  const acquire = () =>
    loadOrExit(
      () => acquireInstanceLock(paths.run, { handoffToken }),
      `Cannot acquire the instance lock in ${paths.run}: `,
    );
  let acquired = acquire();
  // 期限按单调时钟算：这期间系统时钟被校正，向前跳不提前报占用，向后跳不多等
  for (
    const deadline = performance.now() + PREDECESSOR_EXIT_WAIT_MS;
    awaitsPredecessor && !acquired.ok && performance.now() < deadline;
  ) {
    await new Promise(resolve => setTimeout(resolve, 50));
    acquired = acquire();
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

  // ── 最早期：任何日志之前先装 console sink（consoleSink: false 时装成什么、为什么，见 StartOptions.consoleSink）──
  installConsoleSink(consoleSink ? {} : { target: 'stderr', minLevel: 'warn' });

  /** 本进程这一轮的日志文件。前台重启把数据目录交给新进程时清掉（见 beforeHandoff）：此后的崩溃记录只打到终端 */
  let fileLogTarget = fileLog ? join(paths.logs, 'latest.log') : undefined;
  const runtimeScope = `${name}:runtime`;

  // ── fatal handler（此后没人接的异常与拒绝由它接住；`start()` 自己被拒的交给调用方）──
  let fileLogger: FileLoggerHandle | undefined;
  /** 致命错误的收尾开始了：进程由它写完崩溃记录后以 1 结束，停机与重启的退出让给它（见 flushLogs、exit 与 respawn 的 exit） */
  let fatal = false;
  /** 前台重启的策略，下面装配时给；服务形态没有 */
  let respawn: ReturnType<typeof createProcessRespawnStrategy> | undefined;
  /** 宿主受理停机时断开（见 core 的 Host.ending），宿主装配好才有 */
  let ending: AbortSignal | undefined;
  // 收尾途中又来一个的：各自打印、各自写崩溃记录，先走完的那一个结束进程
  const exitWithFatalLog = async (label: string, err: unknown): Promise<never> => {
    fatal = true;
    // 原因是外来的值，打印它也可能抛错（会抛错的访问器、自定义检查函数）：打印不出的写一句占位，崩溃记录照写。
    // 它可以带着外面来的文字，控制字符与打到终端的日志同样写成 `\xNN`
    try {
      console.error(visible(format(`${label}:`, err)));
    } catch {
      console.error(`${label}: (error value could not be printed)`);
    }
    try {
      // 先放开文件日志（退订、等排着的写完）再写崩溃记录：它不经写入队列，排在它们后面才是文件的最后一条。
      // 放开之后本进程不再往这个文件里写别的
      await fileLogger?.dispose();
      if (fileLogTarget) appendCrashLog(label, err, fileLogTarget, runtimeScope);
    } catch {
      /* ignore */
    }
    // 前台重启正把数据目录交给后继进程的，等交接有了结果再退出（见 restart.ts 的 createProcessRespawnStrategy）
    await respawn?.handoff();
    // 宿主已开始停机的，这次退出是有意的，出错在停机之前还是之后都一样：先向父进程回报（理由见下面的 exit）
    if (ending?.aborted) await reportReady();
    exitProcess(1);
  };
  process.on('uncaughtException', err => void exitWithFatalLog('Uncaught exception', err));
  process.on('unhandledRejection', reason => void exitWithFatalLog('Unhandled promise rejection', reason));

  // ── file logger（async）──
  if (fileLogTarget) fileLogger = await setupFileLogger(fileLogTarget, runtimeScope);

  // ── 组装宿主：YAML 配置文档与密钥文件、按 loader 发现插件、按部署形态选重启策略 ──
  // 配置与密钥文件的读写在 App 的日志器建出来之前就要记日志：级别用 info，App 的日志器要读到 logLevel 才建
  const early = new DefaultLogger(name, 'info', logHub);
  const { config, provider } = loadOrExit(() => createFsYamlConfigProvider(paths.config, early.child('config')));
  const secrets = loadOrExit(() => createFsSecretsProvider(paths.secrets, early.child('secrets')));
  /**
   * 停机之后、退出之前：给停机尾声的日志一个 tick 入队，再等文件日志写完，latest.log 才含完整的关闭日志。只写完、不退订：
   * 重启被终止信号打断时进程还要接着走完那次停机，之后记的照样进文件。
   * 致命错误的收尾已经开始的不再返回：停机与两种重启的退出、交接都排在这一步之后，抢在它前面的话崩溃记录写不进文件、
   * 退出码也成了正常结束的那一个（插件的清理里漏接一个拒绝就是这种先后）
   */
  const flushLogs = async (): Promise<void> => {
    await new Promise<void>(r => setImmediate(r));
    await fileLogger?.flush();
    if (fatal) await new Promise<never>(() => {});
  };
  let exitCode: number | undefined;
  /**
   * 停机走完后的退出：写完日志，退出码按先来的那次。退出之前向重启出本进程的父进程回报（见 restart.ts 的 reportReady）：
   * 停机在启动途中就开始的，父进程还在等本进程报就绪，只看到它退出会当成新版没起来、把更新回滚再启动旧版，而这次退出是有意的。
   * 没有这样的父进程时这一步什么都不做；启动完时回报过的再发一遍，父进程只认头一次。
   * 等回报落定的那一段里致命错误的收尾开始了的，退出同样让给它：flushLogs 只挡得住它返回之前开始的
   */
  const exit = (code: number): void => {
    exitCode ??= code;
    const first = exitCode;
    void flushLogs()
      .then(reportReady)
      .then(() => {
        if (!fatal) exitProcess(first);
      });
  };
  // 安装集之外的插件目录经 plugin-source 的 addDirectory 接在宿主的加载器之后
  const loader = withPluginDirectories(opts.pluginLoader ?? createNodeModulesPluginLoader(paths.app), paths.app);
  respawn = hostArgs.service
    ? undefined
    : createProcessRespawnStrategy({
        name,
        cwd: startCwd ?? paths.data,
        env: { [handoffEnv]: instanceLock.handoffToken },
        unstoppedEnv: { [waitEnv]: '1' },
        beforeExit: flushLogs,
        exit: code => {
          if (!fatal) exitProcess(code);
        },
        // 新进程一起来就把 latest.log 轮转走、另起一轮：本进程此后不再按这个路径写，迟到的日志与崩溃记录只打到终端。
        // 退订之后排着的要写完才启动新进程：它们按路径追加，新进程轮转之后才写到的会落进它那一轮的文件。
        // 等它们写完的途中出了致命错误的不再启动新进程（flushLogs 不返回），开始了停机的也不启动：文件还是本进程的，
        // 崩溃记录照旧写进去
        async beforeHandoff() {
          await fileLogger?.dispose();
          await flushLogs();
          if (!ending?.aborted) fileLogTarget = undefined;
        },
      });
  // 装配的先后、停机与重启的受理在 core 的 createHost，这里交出 Node 才有的那几样。配置文档的形状不对（如插件配置段不是映射）
  // 在这里报出
  const host = loadOrExit(() =>
    createHost({
      config: { initial: config, provider, secrets },
      logger: level => new DefaultLogger(name, level, logHub),
      loader,
      configSync: opts.configSync,
      // 日志接 App 的日志器写的那个中枢（logHub），历史读本轮的文件日志
      logs: { hub: logHub, readRecent: fileLogger && readRecentFrom(fileLogger) },
      restart: respawn ?? createServiceRestartStrategy({ name, beforeExit: flushLogs }),
      // 插件请宿主关机（如 /shutdown）与终止信号走同一次停机，受停机的等待上限管，停完或到上限都以 0 退出
      exit: () => exit(0),
      addDirectory: (dir, options, driver) => attachPluginDirectory(driver, loader, dir, options),
    }),
  );
  const { app } = host;
  ending = host.ending;
  // 版本三行由宿主记，自上而下：本包、core、内核。core 与内核环境无关，不自读 package.json；本包不直接依赖内核，
  // 内核的版本从 core 的位置去找，报的是 core 带出的那一份
  const coreManifest = '@aalis/core/package.json';
  app.logger.info(versionLine('Aalis Runtime', '@aalis/runtime', '../package.json'));
  app.logger.info(versionLine('Aalis Core', '@aalis/core', coreManifest));
  app.logger.info(versionLine('Aalis Kernel', '@aalis/kernel', '@aalis/kernel/package.json', coreManifest));
  // 宿主路径先于任何插件接上：插件激活时就要用到
  app.bind({ provide }).provide.use(hostPaths, paths, { exclusive: true });

  // ── 优雅退出 ──
  // 在加载插件之前就接上：加载与启动期间发起的停机同样走完，已激活的插件照常收尾
  /** 走完停机后以 code 退出。停机只做一次（见 core 的 Host.shutdown），途中再来的不另做，退出码按先来的那次 */
  const shutdown = (code: number): void => void host.shutdown().then(() => exit(code));
  // 停机要等插件收尾，停机途中再按 Ctrl+C 不打断它（npm start 一次 Ctrl+C 本就送来两个 SIGINT）。要立即退出改按 Ctrl+\：
  // 不接 SIGQUIT，按默认动作当场结束，卡住的事件循环也拦不住；Windows 上对应的是 Ctrl+Break（SIGBREAK）。
  // 提示是给按着键的人看的，头一个 SIGINT 到时写一次，直接写 stderr，不经日志：日志级别与控制台输出的设置都可能把它滤掉
  let hinted = false;
  process.on('SIGINT', () => {
    if (!hinted)
      console.error(
        `${tag} Shutting down; press ${process.platform === 'win32' ? 'Ctrl+Break' : 'Ctrl+\\'} to quit now without waiting.`,
      );
    hinted = true;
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

  // 冷启动。途中受理了重启或开始了停机的不再往下走（不在这里回报父进程）：重启由策略结束进程，接手的进程起来之后由它向
  // 父进程回报；停机走完后进程退出。致命错误的收尾已经开始的也不往下走：父进程收到回报就放手退出，不再回滚。最后激活的插件在
  // 初始化里漏接的拒绝，start() 兑现之前也已报出（见 core 的 Host.start）
  const started = await host.start();
  if (!started || fatal) await new Promise<never>(() => {});

  // 向重启我们的父进程回报「已启动」（见 restart.ts 的 reportReady）；本进程照常运行，不等发送落定
  void reportReady();
  // 发出之后就解除 IPC 对事件循环的持有（不等发送落定）——否则父进程退出前本进程无法自然结束。
  process.channel?.unref();
  return app;
}
