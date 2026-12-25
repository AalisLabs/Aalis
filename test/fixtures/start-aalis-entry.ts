// start 的 e2e 入口——由 test/integration/start-aalis-process.test.ts 经 tsx
// 在临时目录（cwd）里以子进程方式运行。只走 runtime **源码**（start.ts），不依赖 runtime dist。
//
// 环境变量：
//   AALIS_E2E_MODE     'daemon'（默认；start 返回后把宿主装配的结果记进 cwd 下的几个文件，再自发 AALIS_E2E_SIGNAL（缺省 SIGTERM；
//                      逗号隔开的几个依次发；写成 host-shutdown 的那一项改为经宿主的 host-shutdown 服务请求关机），验证文件日志与优雅退出；给了 AALIS_E2E_OUTPUT_ERROR 时 stdout 的底层写从此以这个错误码
//                      失败，再经 console.log 写一行，这时只在给了 AALIS_E2E_SIGNAL 时才发信号）|
//                      'default-loader'（同 'daemon'，但不传插件加载器）| 'no-app-dir'（不传 appDir）| 'no-name'（不传 name）|
//                      'tty'（守护进程，e2e-probe 收尾时记一条 warn、经控制台日志写到 stderr；未捕获的异常
//                      当场记进 cwd/uncaught.txt，用例据此断言没出过；start 返回后写 cwd/ready，不自发信号，由测试关掉
//                      它所在的伪终端）|
//                      'tty-respawn'（守护进程，启动后经 host-restart 服务启动第二代进程：respawn 出来的后代自成会话，关掉终端时收不到
//                      SIGHUP。第二代启动后当即并且之后每 100ms 记一条 warn（经控制台日志写到 stderr），随后写 cwd/ready（内容为本进程的
//                      pid），退出时把退出码记进 cwd/gen2-exit.txt，未捕获的异常同 'tty' 记进 cwd/uncaught.txt）
//   AALIS_E2E_ARGV     设了就作为显式的 argv 传给 start（空格隔开，可以为空），如 --service；不设则不传，start 读进程的命令行
//   AALIS_E2E_KEEP_UNKNOWN  设了就给 start 传 configSync: { trimUnknownFields: false }：验证这项政策交到了宿主手里
//   AALIS_E2E_NAME     传给 start 的应用名，不设时是 Aalis；宿主交给插件的应用名与主配置路径记进 cwd/identity.json。
//                      第二代一进来（start 读走之前）把环境里实例锁的那两种变量的名字记进 cwd/gen2-lock-env.json
//   AALIS_E2E_ROLLBACK 设了就让 'restart' 模式的第一代请求重启时带上回滚凭据（reason 取这个值，restore 只有一项：把 cwd/restored.txt
//                      写成这个值）
//   AALIS_E2E_REINSTALL_MS  设了就让第二代一进来就以 3 退出（新版起不来），回滚凭据另带重装命令：先把自己的 pid 与进程组号
//                      （ps 查到的）记进 cwd/reinstall-group.json，读标准输入读到结束时写 cwd/reinstall-stdin-end，再写下
//                      cwd/reinstalling，过这么多毫秒把做完的时刻记进 cwd/reinstalled-at.txt
//   AALIS_E2E_CLOCK_JUMP  设了就在调 start 之前把 Date.now 换掉：start 开始等实例锁之后（它在第一次 await 之前取锁）过 200ms
//                      向前跳一分钟，跳的那一刻写下 cwd/clock-jumped
//   AALIS_E2E_SLOW_MS  内联插件 onDispose 的延迟毫秒数
//   AALIS_E2E_STUCK_READ  第一代启动后读这个文件：给的是没有写端的命名管道，读一直不返回，退出时线程池里还占着一个线程
//   AALIS_E2E_STARTUP_SIGNAL  start 还没返回时给自己发这个信号（写成 host-shutdown 的经宿主请求关机，写成 host-restart 的经宿主请求重启，
//                      写成 uncaught 的下一拍抛一个没人接的异常，写成 reject 的留下一个未处理的拒绝、这次 apply 当场返回：只有它一个插件，拒绝
//                      报出来时它已激活完、启动还没走完，写成 reject-shutdown 的在它报出来、宿主开始收尾之后再请求关机），
//                      验证启动途中收到终止信号同样走完停机、启动途中受理了重启就不当成启动完成：e2e-probe 的 apply 里发，
//                      并让这次 apply 再等 1 秒。收尾时写 cwd/disposed。写成 `<信号>@gen2` 则只有第二代这样做。
//   AALIS_E2E_DISPOSE_REJECT  写成 `1` 时 e2e-probe 收尾时留下一个未处理的拒绝，收尾照常返回。写成 `gen2` 则只有第二代这样做
//   AALIS_E2E_READY_THROW  设了就当本进程是带 IPC 启动的（装一个 process.send 的替身）：向父进程回报的发送都晚一拍落定，第几次的
//                      落定之前先抛一个没人接的异常。启动完成时回报一次、停机退出之前再一次；启动途中就停机的没有前一次。退出之前那一次途中出了致命错误的，
//                      致命错误的收尾再报一次
//   AALIS_E2E_RESTART_SIGNAL  'restart' 模式的第一代请求重启之后 800ms（重启的停机已开始，配 AALIS_E2E_SLOW_MS 让它还没停完）
//                      给自己发这个信号（写成 host-shutdown 的同上，经宿主请求关机）：验证重启途中收到终止信号或关机请求时停下、不再启动第二代。写成 `<信号>@gen2` 则等第二代的 e2e-probe
//                      开始激活（它已接上信号处理，写下 cwd/gen2-applying）才发，配 AALIS_E2E_APPLY_MS 让第二代还没启动完；
//                      写成 `<信号>@reinstall` 则等回滚的重装命令开始（cwd/reinstalling）才发
//   AALIS_E2E_LATE     'restart' 模式的第一代等到第二代轮转出 logs/latest.1.log（数据目录启动前没有日志文件时，它出现就是第二代
//                      已经轮转）之后，先写下 cwd/gen1-late，再经日志器记一条 warn（'log'）或留一个未处理的拒绝（'reject'）：
//                      这时第一代已停完、把数据目录交了出去，还在等第二代报就绪；配 AALIS_E2E_APPLY_MS 让第二代还没启动完
//   AALIS_E2E_CHAIN_FATAL  设了就让 'restart' 模式多一代：第二代在启动途中经宿主请求重启（配 AALIS_E2E_STARTUP_SIGNAL=host-restart@gen2），
//                      等第三代的 e2e-probe 开始激活（写下 cwd/gen3-applying，这次激活再等 1.5 秒、等完写下 cwd/gen3-applied）之后抛一个没人接的
//                      异常：这时它已经把数据目录交给第三代、还在等第三代报就绪。它退出时把退出码与那时第三代等完那 1.5 秒没有记进
//                      cwd/gen2-exit.txt（等完在报就绪之前）。最后一代是第三代
//   AALIS_E2E_LINGER_MS  'restart' 模式的第一代退出时多活这么多毫秒（同步空等，这段时间实例锁还是它的），随后把那一刻记进
//                      cwd/gen1-exit-at.txt；第二代把自己那份实例锁建出的时刻记进 cwd/gen2-lock-at.txt。验证停机没停完的第一代
//                      彻底不在之前第二代不取锁
//   AALIS_E2E_APPLY_MS 设了才多登记几个内联插件：e2e-slow 的 apply 延迟这么多毫秒（启动等它）；e2e-orphan 依赖没人提供的
//                      e2e-missing-svc，e2e-chained 依赖 e2e-middle 提供的服务、e2e-middle 又依赖激活失败的 e2e-broken 提供的
//                      （验证加载完之后的告警：点名没有提供者的服务）
//   AALIS_E2E_EDIT_KNOWN  配 AALIS_E2E_APPLY_MS：e2e-slow 的初始化开始 600 毫秒后从外面把主配置整份改写，e2e-probe 的 known
//                      改成这个值，再接着等 AALIS_E2E_APPLY_MS。验证启动途中手改的配置文件不等启动完就生效
//   AALIS_E2E_REJECT   设了就在 start 返回后留下一个未处理的拒绝，原因是打印不出的值（配 AALIS_E2E_SIGNAL 为空，不另发信号）：
//                      验证崩溃记录照样写进日志文件。'twice' 是同一拍里留下两个，原因是普通的 Error，后一个的消息里带终端的转义序列：验证两个都打印、崩溃记录照样留下
//                      'long' 的原因是 8 MiB 的字符串（崩溃记录长过文件一次写入的长度），留下它之后每一拍照常记一条日志
//   AALIS_E2E_BACKLOG  'restart' 模式的第一代在 e2e-probe 收尾时先记 3000 条日志（停机之后把日志写完的那一步要等一阵），30 毫秒
//                      后再记这么多条「e2e 积压」：它们排在那一步等的那些之后，第一代放开日志文件时还没写完
//   AALIS_E2E_BACKLOG_THROW  配 AALIS_E2E_BACKLOG：第一代在日志文件里看到「e2e 积压」（这时正放开日志文件、等它们写完）就抛一个没人接的异常；
//                      写成 SIGTERM 的改为给自己发这个信号
//   AALIS_E2E_PLUGINS_DIR  设了才多登记两个：真的 plugin-custom-plugins，与只够它用的存储替身（self:/custom-plugins 落在数据目录的
//                      self/custom-plugins）。验证数据目录里的插件包经插件来源的 addDirectory 装载、换新与卸下
//
// 代数护栏：cwd/gen.txt 记录本入口被启动的次数。不该有的又一代在这里立刻退出，不再往下走；测试据 gen.txt 断言启动了几代。
// 'restart' 模式的最后一代是第二代，给了 AALIS_E2E_CHAIN_FATAL 时是第三代。
// 'restart' 模式的第二代一进来先记下第一代那时还在不在（cwd/gen1-alive.txt）：第一代停完了的，等第二代报就绪才退出，这时还在。
// start 返回后当即写下 cwd/started.<代数>：启动途中开始了停机或受理了重启的那一代没有这个文件。
// e2e-probe 每次初始化把读到的 known 与那时 start 返回了没有追加进 cwd/applies.jsonl。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { config, definePlugin, defineService, lifecycle, logger, optional, provide, services } from '@aalis/core';
import { commands } from '../../packages/api-commands/src/index.js';
import { envPrefix, hostPaths } from '../../packages/api-host-paths/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { hostConfig, hostLogs, hostRestart, hostShutdown, pluginSource } from '../../packages/core/src/index.js';
import customPluginsPlugin from '../../packages/plugin-custom-plugins/src/index.js';
import { type StartOptions, start } from '../../packages/runtime/src/start.js';

// 寿命上限：用例超时只杀得到它启动的那一个进程组，重启出来的各代自成进程组。出了回归、没人收的那一代到点自己退出
setTimeout(() => process.exit(97), 120_000).unref();

const GEN_FILE = resolve(process.cwd(), 'gen.txt');
const gen = (existsSync(GEN_FILE) ? Number(readFileSync(GEN_FILE, 'utf-8').trim() || '0') : 0) + 1;
writeFileSync(GEN_FILE, String(gen));
const mode = process.env.AALIS_E2E_MODE ?? 'daemon';
// 'restart' 与 'tty-respawn' 模式的第一代经 host-restart 服务启动第二代进程，第二代照常运行；除此之外的第二次启动都是不该发生的
const respawns = mode === 'restart' || mode === 'tty-respawn';
const chainFatal = process.env.AALIS_E2E_CHAIN_FATAL !== undefined;
const GEN3_APPLIED = resolve(process.cwd(), 'gen3-applied');
/** 'restart' 模式的最后一代 */
const lastGen = chainFatal ? 3 : 2;
if (gen > (respawns ? lastGen : 1)) process.exit(99);
if (mode === 'restart' && gen === 2) {
  process.on('exit', code => {
    const applied = existsSync(GEN3_APPLIED) ? '第三代已等完' : '第三代还没等完';
    writeFileSync(resolve(process.cwd(), 'gen2-exit.txt'), chainFatal ? `${code} ${applied}` : String(code));
  });
}
const reinstallMs = process.env.AALIS_E2E_REINSTALL_MS;
if (gen === 2 && reinstallMs !== undefined) process.exit(3);
if (mode === 'restart' && gen === 2) {
  let alive = true;
  try {
    process.kill(Number(readFileSync(resolve(process.cwd(), 'gen1-pid.txt'), 'utf-8')), 0);
  } catch {
    alive = false;
  }
  writeFileSync(resolve(process.cwd(), 'gen1-alive.txt'), String(alive));
}
if (gen === 2) {
  const lockEnv = Object.keys(process.env).filter(key => /_LOCK_(HANDOFF|WAIT)$/.test(key));
  writeFileSync(resolve(process.cwd(), 'gen2-lock-env.json'), JSON.stringify(lockEnv.sort()));
}
const slowMs = Number(process.env.AALIS_E2E_SLOW_MS ?? '0');
const backlog = Number(process.env.AALIS_E2E_BACKLOG ?? '0');
const lingerMs = Number(process.env.AALIS_E2E_LINGER_MS ?? '0');
// 先于 start 挂上：排在它放锁的那个退出钩子之前，空等期间锁还没放
if (mode === 'restart' && gen === 1 && lingerMs > 0) {
  process.on('exit', () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, lingerMs);
    writeFileSync(resolve(process.cwd(), 'gen1-exit-at.txt'), String(Date.now()));
  });
}
const [startupName, startupGen] = (process.env.AALIS_E2E_STARTUP_SIGNAL ?? '').split('@');
const startupSignal = startupGen === undefined || startupGen === `gen${gen}` ? startupName : '';
const [restartSignal, restartAt] = (process.env.AALIS_E2E_RESTART_SIGNAL ?? '').split('@');
const GEN2_APPLYING = resolve(process.cwd(), 'gen2-applying');
const GEN3_APPLYING = resolve(process.cwd(), 'gen3-applying');
/** 第一代等哪个文件出现才给自己发信号 */
const signalAfter = (
  { gen2: GEN2_APPLYING, reinstall: resolve(process.cwd(), 'reinstalling') } as Record<string, string | undefined>
)[restartAt ?? ''];
if (mode === 'tty' || mode === 'tty-respawn') {
  process.on('uncaughtException', err => appendFileSync(resolve(process.cwd(), 'uncaught.txt'), `${String(err)}\n`));
}

/** e2e-probe 经 host-logs 订阅到的实时日志条数 */
let liveLogs = 0;
/** e2e-probe 在本进程里头一次初始化读到的配置记下了没有：只记头一次的 */
let firstConfigKept = false;
const plugin = definePlugin({
  name: 'e2e-probe',
  configSchema: {
    known: { type: 'number', label: 'K', default: 7 },
    nested: { label: 'N', fields: { filled: { type: 'number', label: 'F', default: 9 } } },
    // 密钥字段：值存进 secrets.yaml，first-config.json 记下的是解析后的原值
    token: { type: 'string', label: 'T', secret: true },
  },
  uses: {
    provide,
    lifecycle,
    config,
    logger,
    shutdown: optional(hostShutdown),
    restart: optional(hostRestart),
    logs: optional(hostLogs),
  },
  async apply({ provide, lifecycle, config, logger, shutdown, restart, logs }) {
    if (logs.present) logs.use.subscribe(() => liveLogs++);
    if (!firstConfigKept) writeFileSync(resolve(process.cwd(), 'first-config.json'), JSON.stringify(config.use));
    firstConfigKept = true;
    const started = existsSync(resolve(process.cwd(), `started.${gen}`));
    appendFileSync(
      resolve(process.cwd(), 'applies.jsonl'),
      `${JSON.stringify({ known: config.use.known, started })}\n`,
    );
    if (gen === 2 && restartAt === 'gen2') writeFileSync(GEN2_APPLYING, '');
    if (chainFatal && gen === 2) {
      const poll = setInterval(() => {
        if (!existsSync(GEN3_APPLYING)) return;
        clearInterval(poll);
        throw new Error(`e2e 第二代${existsSync(GEN3_APPLIED) ? '来晚了，第三代已等完' : '等第三代报就绪时出错'}`);
      }, 20);
    }
    if (chainFatal && gen === 3) {
      writeFileSync(GEN3_APPLYING, '');
      await new Promise<void>(r => setTimeout(r, 1500));
      writeFileSync(GEN3_APPLIED, '');
    }
    // 指令服务的替身：配置文档里的服务偏好指向它
    provide.use(commands, {} as never);
    lifecycle.use.onDispose(async () => {
      if (slowMs > 0) await new Promise<void>(r => setTimeout(r, slowMs));
      if (mode === 'tty') logger.use.warn('e2e-probe 收尾');
      if (startupSignal) writeFileSync(resolve(process.cwd(), 'disposed'), '');
      if (['1', `gen${gen}`].includes(process.env.AALIS_E2E_DISPOSE_REJECT ?? ''))
        void Promise.reject(new Error('e2e 收尾时漏接'));
      if (backlog > 0 && gen === 1) {
        for (let i = 0; i < 3000; i++) logger.use.info('e2e 垫底');
        setTimeout(() => {
          for (let i = 0; i < backlog; i++) app.logger.info('e2e 积压');
        }, 30);
        if (process.env.AALIS_E2E_BACKLOG_THROW) {
          const poll = setInterval(() => {
            if (!readFileSync(resolve(process.cwd(), 'logs', 'latest.log'), 'utf-8').includes('e2e 积压')) return;
            clearInterval(poll);
            if (process.env.AALIS_E2E_BACKLOG_THROW === 'SIGTERM') process.kill(process.pid, 'SIGTERM');
            else throw new Error('e2e 放开日志文件途中出错');
          }, 20);
        }
      }
    });
    if (startupSignal) {
      // 插件经宿主请求关机或重启，与给自己发终止信号是不同的入口
      if (startupSignal === 'host-shutdown') shutdown.use.shutdown();
      else if (startupSignal === 'host-restart') restart.use.restart();
      else if (startupSignal.startsWith('reject')) {
        // 宿主的监听先登记：轮到这一个时致命错误的收尾已经开始
        if (startupSignal === 'reject-shutdown') process.once('unhandledRejection', () => shutdown.use.shutdown());
        return void Promise.reject(new Error('e2e 启动途中出错'));
      } else if (startupSignal === 'uncaught') {
        setImmediate(() => {
          throw new Error('e2e 启动途中出错');
        });
      } else process.kill(process.pid, startupSignal);
      await new Promise<void>(r => setTimeout(r, 1000));
    }
  },
});
export default plugin;

const applyMs = process.env.AALIS_E2E_APPLY_MS;
const editKnown = process.env.AALIS_E2E_EDIT_KNOWN;
const slowPlugin = definePlugin({
  name: 'e2e-slow',
  async apply() {
    if (editKnown !== undefined) {
      await new Promise<void>(r => setTimeout(r, 600));
      writeFileSync(
        resolve(process.cwd(), 'aalis.config.yaml'),
        `logLevel: info\nplugins:\n  e2e-probe:\n    known: ${Number(editKnown)}\n`,
      );
    }
    await new Promise<void>(r => setTimeout(r, Number(applyMs)));
  },
});
const orphanPlugin = definePlugin({
  name: 'e2e-orphan',
  uses: { missing: defineService<object>('e2e-missing-svc') },
  apply() {},
});
const brokenService = defineService<object>('e2e-broken-svc');
const middleService = defineService<object>('e2e-middle-svc');
const brokenPlugin = definePlugin({
  name: 'e2e-broken',
  apply() {
    throw new Error('缺少配置项 apiKey');
  },
});
const middlePlugin = definePlugin({
  name: 'e2e-middle',
  uses: { provide, broken: brokenService },
  apply({ provide }) {
    provide.use(middleService, {});
  },
});
const chainedPlugin = definePlugin({ name: 'e2e-chained', uses: { middle: middleService }, apply() {} });
/** 只够 plugin-custom-plugins 用的存储：它的内容目录落在数据目录的 self/custom-plugins */
const storagePlugin = definePlugin({
  name: 'e2e-storage',
  uses: { provide, paths: hostPaths },
  apply({ provide, paths }) {
    const dir = join(paths.use.data, 'self', 'custom-plugins');
    provide.use(storage, {
      mkdir: async uri => {
        mkdirSync(dir, { recursive: true });
        return uri;
      },
      resolveLocalPath: async () => dir,
      watch: (_uri, listener) => {
        const watcher = watch(dir, { recursive: true }, () =>
          listener({ uri: 'self:/custom-plugins', path: 'custom-plugins' }),
        );
        return () => watcher.close();
      },
    } as Partial<StorageService> as StorageService);
  },
});
const inline = [
  ...(applyMs === undefined ? [plugin] : [plugin, slowPlugin, orphanPlugin, brokenPlugin, middlePlugin, chainedPlugin]),
  ...(process.env.AALIS_E2E_PLUGINS_DIR === undefined ? [] : [storagePlugin, customPluginsPlugin]),
];

/** 内联插件的包清单：没在跑的 e2e-broken 与 e2e-middle 会提供什么由此认出 */
const manifests: Record<string, Record<string, unknown>> = {
  [brokenPlugin.name]: { aalis: { service: { provides: [brokenService.name] } } },
  [middlePlugin.name]: { aalis: { service: { provides: [middleService.name] } } },
};

const pluginLoader = {
  async discover() {
    return inline.map(p => ({ name: p.name, source: 'inline', manifest: manifests[p.name] }));
  },
  async load(descriptor: { name: string }) {
    return inline.find(p => p.name === descriptor.name) ?? plugin;
  },
};

// 'default-loader'：不传插件加载器，走默认的 node_modules 加载器；安装集取 AALIS_E2E_APP_DIR，不给则取 cwd。
// 'no-app-dir'：不传 appDir；'no-name'：不传 name（都经类型断言绕过必填）
const opts = {
  ...(mode === 'default-loader' ? {} : { pluginLoader }),
  ...(mode === 'no-app-dir' ? {} : { appDir: process.env.AALIS_E2E_APP_DIR ?? process.cwd() }),
  consoleSink: false,
  ...(mode === 'no-name' ? {} : { name: process.env.AALIS_E2E_NAME ?? 'Aalis' }),
  ...(process.env.AALIS_E2E_ARGV === undefined ? {} : { argv: process.env.AALIS_E2E_ARGV.split(' ').filter(Boolean) }),
  ...(process.env.AALIS_E2E_KEEP_UNKNOWN === undefined ? {} : { configSync: { trimUnknownFields: false } }),
} as StartOptions;
if (process.env.AALIS_E2E_CLOCK_JUMP !== undefined) {
  const wall = Date.now;
  let jumped = false;
  Date.now = () => wall() + (jumped ? 60_000 : 0);
  setTimeout(() => {
    jumped = true;
    writeFileSync(resolve(process.cwd(), 'clock-jumped'), '');
  }, 200).unref();
}
if (process.env.AALIS_E2E_READY_THROW) {
  let sends = 0;
  process.send = ((_message: unknown, callback: () => void) => {
    const throws = ++sends === Number(process.env.AALIS_E2E_READY_THROW);
    setImmediate(() => {
      setImmediate(callback);
      if (throws) throw new Error('e2e 回报途中');
    });
    return true;
  }) as typeof process.send;
}
const app = await start(opts);
writeFileSync(resolve(process.cwd(), `started.${gen}`), '');
if (process.env.AALIS_E2E_STUCK_READ && gen === 1)
  for (let n = Number(process.env.AALIS_E2E_STUCK_READS ?? 1); n > 0; n--)
    void readFile(process.env.AALIS_E2E_STUCK_READ);
if (mode === 'tty') writeFileSync(resolve(process.cwd(), 'ready'), String(process.pid));
// 'restart' 模式的第一代：守护进程启动后请求重启。前台由重启策略启动第二代进程并交出实例锁，第二代就绪后
// 第一代退出；以 --service 启动时第一代停掉后以服务重启的退出码结束，由服务管理器重新启动进程（这里没有服务管理器）。
/** 给自己发一个信号；写成 host-shutdown 的改为经宿主的 host-shutdown 服务请求关机 */
function interrupt(signal: string): void {
  if (signal === 'host-shutdown') app.bind({ services }).services.use.get(hostShutdown)!.shutdown();
  else process.kill(process.pid, signal);
}
if (respawns && gen === 1) {
  writeFileSync(resolve(process.cwd(), 'gen1-pid.txt'), String(process.pid));
  const rollback = process.env.AALIS_E2E_ROLLBACK;
  app
    .bind({ services })
    .services.use.get(hostRestart)!
    .restart(
      rollback === undefined
        ? undefined
        : {
            rollback: {
              reason: rollback,
              restore: [{ path: resolve(process.cwd(), 'restored.txt'), content: rollback }],
              ...(reinstallMs === undefined
                ? {}
                : {
                    postRestore: {
                      cmd: process.execPath,
                      args: [
                        '-e',
                        "const fs = require('node:fs');" +
                          " const pgid = require('node:child_process').execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' });" +
                          " fs.writeFileSync('reinstall-group.json', JSON.stringify({ pid: process.pid, pgid: Number(pgid.trim()) }));" +
                          " process.stdin.on('end', () => fs.writeFileSync('reinstall-stdin-end', '')).resume();" +
                          " fs.writeFileSync('reinstalling', '');" +
                          ` setTimeout(() => fs.writeFileSync('reinstalled-at.txt', String(Date.now())), ${Number(reinstallMs)});`,
                      ],
                      cwd: process.cwd(),
                    },
                  }),
            },
          },
    );
  if (restartSignal && signalAfter) {
    const poll = setInterval(() => {
      if (!existsSync(signalAfter)) return;
      clearInterval(poll);
      interrupt(restartSignal);
    }, 20);
  } else if (restartSignal) setTimeout(() => interrupt(restartSignal), 800);
  const late = process.env.AALIS_E2E_LATE;
  if (late) {
    const poll = setInterval(() => {
      if (!existsSync(resolve(process.cwd(), 'logs', 'latest.1.log'))) return;
      clearInterval(poll);
      writeFileSync(resolve(process.cwd(), 'gen1-late'), '');
      if (late === 'reject') void Promise.reject(new Error('e2e 第一代迟到的拒绝'));
      else app.logger.warn('e2e 第一代迟到的日志');
    }, 20);
  }
}
if (mode === 'tty-respawn' && gen === 2) {
  process.on('exit', code => writeFileSync(resolve(process.cwd(), 'gen2-exit.txt'), String(code)));
  const beat = () => app.logger.warn('e2e 第二代在跑');
  beat();
  setInterval(beat, 100);
  writeFileSync(resolve(process.cwd(), 'ready'), String(process.pid));
}
// start 已挂好信号处理器，自发一次走优雅退出（app.stop → flush → exit 0）。
// 退出前经宿主提供的插件来源重扫一次，记下返回的新登记名单（插件都已注册，应为空）、e2e-probe 是不是经它加载的、
// 给一个没装的包换代码交回什么；
// 再记下宿主交给插件的数据目录与 profile、宿主装配的配置文档：host-config 是否在根上、文档里的服务偏好是否已应用；经 host-logs 订阅得到
// 实时日志没有、读历史读得到启动时的日志没有；以及宿主提供的服务里哪些拒绝再登记一个提供者。
if (mode === 'daemon' || mode === 'default-loader' || (mode === 'restart' && gen === lastGen)) {
  const host = app.bind({ services }).services.use;
  const rescanned = await host.get(pluginSource)?.rescan();
  writeFileSync(resolve(process.cwd(), 'rescan.json'), JSON.stringify(rescanned ?? null));
  const loaded = host.get(pluginSource)?.loaded('e2e-probe');
  writeFileSync(resolve(process.cwd(), 'loaded.json'), JSON.stringify(loaded ?? null));
  const reloaded = await host.get(pluginSource)?.reload?.('e2e-absent');
  writeFileSync(resolve(process.cwd(), 'reloaded.json'), JSON.stringify(reloaded ?? null));
  const paths = host.get(hostPaths);
  writeFileSync(
    resolve(process.cwd(), 'paths.json'),
    JSON.stringify({ data: paths?.data ?? null, profile: paths?.profile ?? null }),
  );
  writeFileSync(
    resolve(process.cwd(), 'identity.json'),
    JSON.stringify({
      name: paths?.name ?? null,
      displayName: paths?.displayName ?? null,
      config: paths?.config ?? null,
    }),
  );
  // 实例锁：交接令牌已从环境里删掉；运行期间 run/ 里只有本进程这一代锁
  const run = paths?.run;
  const locks = run ? readdirSync(run).filter(n => n.endsWith('.lock')) : [];
  const holderOf = (name: string) =>
    (JSON.parse(readFileSync(resolve(run ?? '', name), 'utf-8')) as { pid: number }).pid;
  const mine = locks.find(name => holderOf(name) === process.pid);
  // 建出的时刻取 ctime：锁是把先写好的临时文件硬链接上去的，mtime 是写临时文件的那一刻
  if (lingerMs > 0 && mine) {
    writeFileSync(resolve(process.cwd(), 'gen2-lock-at.txt'), String(statSync(resolve(run ?? '', mine)).ctimeMs));
  }
  writeFileSync(
    resolve(process.cwd(), 'lock.json'),
    JSON.stringify({
      handoffInEnv: process.env[`${envPrefix(process.env.AALIS_E2E_NAME ?? 'aalis')}LOCK_HANDOFF`] !== undefined,
      locks,
      selfHolds: locks.length === 1 && holderOf(locks[0]!) === process.pid,
    }),
  );
  // 日志的历史：读得到启动时宿主记的那一行版本（它在插件加载之前就写进了日志文件）
  const recent = (await host.get(hostLogs)?.recent(1000)) ?? [];
  writeFileSync(
    resolve(process.cwd(), 'host.json'),
    JSON.stringify({
      probeConfig: host.get(hostConfig)?.getPluginConfig('e2e-probe') ?? null,
      preferred: host.preferred(commands) ?? null,
      liveLogs: liveLogs > 0,
      recentLogs: recent.some(entry => entry.message.startsWith('Aalis Runtime')),
    }),
  );
  const root = app.bind({ provide });
  const exclusive = [hostPaths, hostLogs, hostConfig, hostRestart, hostShutdown, pluginSource].filter(descriptor => {
    try {
      root.provide.use(descriptor as never, {} as never)();
      return false;
    } catch (err) {
      return (err as { code?: string }).code === 'exclusive-conflict';
    }
  });
  writeFileSync(resolve(process.cwd(), 'exclusive.json'), JSON.stringify(exclusive.map(d => d.name)));
  // 写出错走 console 的真实路径：底层写失败，错误由流在下一拍发出。前面的写还在途时，排队的块经 _writev 一并写出
  const outputError = process.env.AALIS_E2E_OUTPUT_ERROR;
  if (outputError) {
    const fail = (callback: (err: Error) => void) =>
      callback(Object.assign(new Error(`write ${outputError}`), { code: outputError }));
    process.stdout._write = (_chunk, _encoding, callback) => fail(callback);
    process.stdout._writev = (_chunks, callback) => fail(callback);
    console.log('e2e 输出写出错');
    // 等写出错处理完再记一条、再发信号：用例按它与停机日志的先后分出停机是谁引起的
    await new Promise<void>(r => setImmediate(r));
    app.logger.info('e2e 写出错已处理');
  }
  // 自定义检查函数抛错的值：console 与 util.inspect 都打印不出它
  if (process.env.AALIS_E2E_REJECT === 'twice') {
    void Promise.reject(new Error('e2e 头一个'));
    void Promise.reject(new Error('e2e 后一个\x1b]0;标题\x07'));
  } else if (process.env.AALIS_E2E_REJECT === 'long') {
    void Promise.reject('x'.repeat(8 * 1024 * 1024));
    const beat = (): void => {
      app.logger.info('e2e 崩溃途中');
      setImmediate(beat);
    };
    beat();
  } else if (process.env.AALIS_E2E_REJECT) {
    void Promise.reject({
      [inspect.custom]: () => {
        throw new Error('e2e 打印不出');
      },
    });
  }
  const signals = process.env.AALIS_E2E_SIGNAL ?? (outputError ? '' : 'SIGTERM');
  for (const signal of signals.split(',').filter(Boolean)) interrupt(signal);
}
