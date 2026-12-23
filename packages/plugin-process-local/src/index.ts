// ============================================================
// @aalis/plugin-process-local — api-process 的本地实现
// ============================================================

import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import type { Duplex } from 'node:stream';
import type { ExecResult, ProcessService, SpawnHandle, SpawnOptions, TempDirHandle } from '@aalis/api-process';
import { makeTempDirViaStorage, processService } from '@aalis/api-process';
import type { StorageService } from '@aalis/api-storage';
import { storage } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, lifecycle, logger, optional, provide } from '@aalis/core';
import { t } from './texts.js';

/** wait() 默认累计缓冲上限（stdout+stderr 合计）：10MB，足够正常输出，又防失控输出 OOM。 */
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * wait() 在子进程 'exit' 之后等 'close' 的宽限（毫秒）。
 * 孙进程继承同一对 pipe，只要它还活着 'close' 就永远不来（`sh -c 'sleep 20 & echo hi'`
 * 实测要等满 20 秒，`npm run dev &` 则永不返回）。宽限到点即用已收集的输出返回。
 */
const CLOSE_GRACE_MS = 200;

/**
 * 中止（SpawnOptions.signal）与宿主停机时从 SIGTERM 升级到整组 SIGKILL 的宽限（毫秒，仅 POSIX）。
 * 随 lifecycle.signal 中止的子进程即使忽略 SIGTERM，到点也被整组强制结束，停用不被它拖住。
 */
export const ABORT_KILL_GRACE_MS = 2000;

/** 直接子进程已退、组里还有成员的进程组，隔多久探一次组空没空（毫秒） */
const GROUP_SWEEP_MS = 1000;

const isWindows = process.platform === 'win32';
// 起不带目录的程序名时，Node 照本进程的环境定从不从子进程的工作目录里先找
if (isWindows) process.env.NoDefaultCurrentDirectoryInExePath = '1';

/**
 * 看门进程的脚本（POSIX）：从 stdin 一行一条收进程组的登记（+组号）与撤销（-组号）。宿主不论怎么退出（崩溃、被 SIGKILL、
 * 未捕获异常），内核都会关掉这条管道；读到结尾，就照停机的规矩收掉仍登记的组：整组 SIGTERM，至多等
 * ABORT_KILL_GRACE_MS 让它们自己退，还有成员的整组 SIGKILL。正常停机时各组已收完、撤销，读到结尾即退出。
 * kill 不写 `--`：dash 的内建 kill 不认它。
 */
const WATCHDOG_SCRIPT = `
groups=
while IFS= read -r line; do
  case $line in
    +*) groups="$groups \${line#+}" ;;
    -*) kept=; for g in $groups; do [ "$g" = "\${line#-}" ] || kept="$kept $g"; done; groups=$kept ;;
  esac
done
for g in $groups; do kill -TERM -$g 2>/dev/null; done
n=0
while [ -n "$groups" ] && [ $n -lt ${ABORT_KILL_GRACE_MS / 100} ]; do
  sleep 0.1
  n=$((n + 1))
  live=; for g in $groups; do kill -0 -$g 2>/dev/null && live="$live $g"; done; groups=$live
done
for g in $groups; do kill -KILL -$g 2>/dev/null; done
`;

/**
 * 看门进程的 stdin：第一个进程组登记时才启动，模块级，与进程组登记表同寿，本插件重载后的新旧实例共用。卸载本插件后
 * 再经热扫描装上时载入的是另一份模块，另行启动一个看门进程
 */
let watchdog: Socket | undefined;

/**
 * 告诉看门进程一行登记或撤销（POSIX）。看门进程自成进程组，终端的 Ctrl+C 与挂断不连带它；它与这条管道都不阻塞宿主退出。
 * 启动失败时这一行作罢、不缓存，下一行再启动：调用方的子进程这时已启动、已登记，不能让错误从 spawn() 抛出去。描述符耗尽
 * （EMFILE、ENFILE）时 Node 返回没有 stdin 的子进程、另发异步 'error'，EBADF 等错误码则同步抛出。异步 'error' 与
 * 它没了之后再写的 EPIPE 都挂了监听器，不会崩宿主；没有它只少宿主意外退出这一层收尾。
 */
function tellWatchdog(line: string): void {
  if (isWindows) return;
  if (!watchdog) {
    let child: ChildProcess;
    try {
      child = nodeSpawn('/bin/sh', ['-c', WATCHDOG_SCRIPT, 'aalis-process-watchdog'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
      });
    } catch {
      return;
    }
    child.on('error', () => {});
    child.unref();
    if (!child.stdin) return;
    watchdog = child.stdin as Socket;
    watchdog.on('error', () => {});
    watchdog.unref();
  }
  watchdog.write(`${line}\n`);
}

/**
 * 对子进程所在的**整个进程组**发信号（POSIX）。子进程 spawn 时 detached，自身即进程组组长，
 * 负 pid 才能打到它 fork 出的孙进程——只打子进程（`/bin/sh`）杀不掉 `sh -c 'cmd &'` 的后台任务。
 * 组已不存在（ESRCH）/无权限时回落到只打子进程本身。
 */
function killGroup(child: ChildProcess, signal?: NodeJS.Signals): boolean {
  const pid = child.pid;
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

/**
 * 强制收尾（超时 / 宿主停机）。POSIX 打整个进程组 SIGKILL；
 * Windows 无进程组与负 pid 语义，改用 `taskkill /T /F` 杀整棵进程树。
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (isWindows) {
    const fallback = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    try {
      const killer = nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', fallback); // spawn 失败（ENOENT 等）是异步 'error'，无监听器会崩宿主
      killer.unref();
    } catch {
      fallback();
    }
    return;
  }
  killGroup(child, 'SIGKILL');
}

/** 进程组是否还有成员：负 pid 发 0 号信号只探测不打（组已空则 ESRCH）。 */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 随 SpawnOptions.signal 中止子进程，交回摘掉监听的函数（什么时候摘由 spawn 定）。POSIX 对整组发 SIGTERM，宽限后组里还有成员就
 * 整组 SIGKILL；升级定时器不因直接子进程退出而取消（孙进程可能还在）。Windows 没有优雅终止，趁根进程还活着立即 taskkill 整棵树：
 * 根进程一死，孙进程就不在它的树上了，之后再 `/T` 找不到它们，pid 被复用时还会误杀无关的进程树。监听器不得抛错（lifecycle.signal
 * 的监听器同步执行，异常按未捕获处理），killGroup 与 killTree 自带兜底。
 */
function killOnAbort(child: ChildProcess, signal: AbortSignal): () => void {
  const pid = child.pid;
  // 创建失败：Node 只发 'error' 不发 'exit'，没有 pid 时不登记，免得监听一直挂在长寿的 signal 上
  if (pid === undefined) return () => {};
  const onAbort = (): void => {
    if (isWindows) {
      killTree(child);
      return;
    }
    killGroup(child, 'SIGTERM');
    setTimeout(() => {
      if (groupAlive(pid)) killTree(child);
    }, ABORT_KILL_GRACE_MS).unref();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/**
 * 存活进程组登记表（键 = 直接子进程 pid = pgid）。detached 后终端 Ctrl+C 不再直达子进程，改由 killAll
 * 在本插件关闭时统一收尸；`cmd &` 留下的孙进程在直接子进程退出后仍占着这个组，所以按组而非按子进程登记。
 * 模块级、与看门进程同寿，一个进程一份：同一进程里启动了几个 App 的也共用，其中一个的本插件关闭就收全部。
 * 登记与撤销同步告诉看门进程（见 tellWatchdog），宿主意外退出时由它收掉；只在组空时撤销（子进程退出时或 sweep 里）。
 * 每组带着摘掉中止监听的函数：中止管到组空了为止，撤销时摘
 */
const groups = new Map<number, { readonly child: ChildProcess; readonly unlisten: () => void }>();
/** 直接子进程已退、组里还有成员时定时探（见 sweep），没有这样的组就停 */
let sweeper: NodeJS.Timeout | undefined;

/**
 * 本插件关闭时收掉仍有成员的进程组，维持「Aalis 退出，工具子进程一起退出」。与中止同一规矩：整组 SIGTERM，至多等
 * ABORT_KILL_GRACE_MS 让它们自己收尾，还有成员的再整组 SIGKILL。Windows 没有优雅终止，立即结束整棵树。
 */
export async function killAll(): Promise<void> {
  const entries = [...groups];
  if (isWindows) {
    for (const [, { child }] of entries) killTree(child);
    return;
  }
  for (const [, { child }] of entries) killGroup(child, 'SIGTERM');
  const until = Date.now() + ABORT_KILL_GRACE_MS;
  while (Date.now() < until && entries.some(([pid]) => groupAlive(pid))) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  for (const [pid, { child }] of entries) if (groupAlive(pid)) killTree(child);
}

/**
 * 直接子进程已退的组，定时探组空没空，空了就撤登记：组号要等组空才会被复用，空出来之后可能落到别的进程组上，
 * 留在登记表里停机就会对它发信号
 */
function sweep(): void {
  sweeper ??= setInterval(() => {
    let lingering = false;
    for (const [pid, { child }] of groups) {
      if (child.exitCode === null && child.signalCode === null) continue;
      if (groupAlive(pid)) lingering = true;
      else unregister(pid);
    }
    if (lingering) return;
    clearInterval(sweeper);
    sweeper = undefined;
  }, GROUP_SWEEP_MS).unref();
}

function unregister(pid: number): void {
  groups.get(pid)?.unlisten();
  groups.delete(pid);
  tellWatchdog(`-${pid}`);
}

export class LocalProcessService implements ProcessService {
  constructor(private readonly storage: StorageService) {}

  spawn(cmd: string, args: readonly string[], opts: SpawnOptions = {}): SpawnHandle {
    opts.signal?.throwIfAborted(); // 已中止：不创建子进程，同步抛出 signal.reason
    const stdioMode = opts.stdio ?? 'pipe';
    const child = nodeSpawn(cmd, [...args], {
      cwd: opts.cwd,
      env: (opts.env ?? process.env) as NodeJS.ProcessEnv,
      stdio:
        stdioMode === 'pipe'
          ? [opts.input == null ? 'ignore' : 'pipe', 'pipe', 'pipe', ...new Array<'pipe'>(opts.pipes ?? 0).fill('pipe')]
          : stdioMode,
      // POSIX 一律 detached：让子进程自成进程组组长，超时/停机才能对整组发信号（见 killGroup）。
      // opts.detached 的 fire-and-forget 语义仍由调用方的 stdio:'ignore' + unref() 兑现。
      detached: isWindows ? opts.detached === true : true,
      // Windows 上宿主没有控制台时，每起一条命令系统会弹一个控制台窗口。显式 detached 的本来就没有，它开的可能是要给人看的窗口（浏览器）
      windowsHide: opts.detached !== true,
      windowsVerbatimArguments: opts.verbatim === true,
    });
    // 中止管这个子进程的整个进程组：登记了的撤登记时才摘监听（POSIX 等组空，Windows 在退出时），直接子进程先退出、`cmd &` 留下的
    // 后台进程还在时，中止照样整组停（组号要等组空才会被复用，这之前负 pid 只指向这个组；组空到撤登记至多隔一次 sweep，与停机收组
    // 是同一个窗口）。显式 detached 的不登记，退出就摘。有 pid 的子进程总会发 'exit'；出错不等于退出（如结束失败时进程还在），不按它摘
    const unlisten = opts.signal ? killOnAbort(child, opts.signal) : () => {};
    // 调用方显式 detached 的（fire-and-forget，如调用方以 detached 启动的浏览器）不登记：它本就该独立于宿主生存
    if (child.pid !== undefined && opts.detached !== true) {
      const pid = child.pid;
      groups.set(pid, { child, unlisten });
      tellWatchdog(`+${pid}`);
      // 直接子进程退了不等于组空：孙进程还在就留着，停机时一并收掉；组空了即撤登记（见 sweep）。pgid 被占用期间
      // 该 pid 不会被复用，负 pid 只会指向本插件建的这个组。
      child.on('exit', () => {
        if (isWindows || !groupAlive(pid)) unregister(pid);
        else sweep();
      });
    } else {
      child.once('exit', unlisten);
    }
    if (opts.input != null && stdioMode === 'pipe') {
      // stdin 写入的 EPIPE 等是异步 'error' 事件；无监听器会 uncaughtException 崩整个宿主进程。
      child.stdin?.on('error', () => {});
      try {
        child.stdin?.end(opts.input);
      } catch {
        /* ignore */
      }
    }
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeout && opts.timeout > 0) {
      timer = setTimeout(() => killTree(child), opts.timeout);
    }
    // 契约不要求调用方 wait()，也没说要马上 wait()：退出与出错从起的时候就听着。没人听的 'error' 会让整个宿主退出；定时器随退出清掉，
    // 免得到点对可能已被复用的组发 SIGKILL
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        if (timer) clearTimeout(timer);
        resolve([code, signal]);
      });
    });
    exited.catch(() => {});
    const handle: SpawnHandle = {
      pid: child.pid,
      stdout: child.stdout,
      stderr: child.stderr,
      pipes: (child.stdio?.slice(3) ?? []) as Duplex[],
      // POSIX 打整个进程组（孙进程同死）；Windows 无此语义，维持只打子进程本身。
      kill: signal => (isWindows ? child.kill(signal) : killGroup(child, signal)),
      unref: () => {
        try {
          child.unref();
        } catch {
          /* ignore */
        }
      },
      wait: () =>
        new Promise<ExecResult>((resolve, reject) => {
          // 累计缓冲上限（stdout+stderr 合计）：边读边计数，超限即停止累积（丢弃后续、标 truncated），
          // 防失控/恶意输出无上限累积耗尽内存。不杀进程——终止交给 timeout / 调用方：后台进程
          // （dev server / --watch 等）本就该长跑，杀掉会误伤，且超 buffer 也不应被误报成 SIGKILL/timedOut。
          const maxBuffer = opts.maxBuffer && opts.maxBuffer > 0 ? opts.maxBuffer : DEFAULT_MAX_BUFFER;
          const chunksOut: Buffer[] = [];
          const chunksErr: Buffer[] = [];
          let total = 0;
          let truncated = false;
          let settled = false;
          const collect = (arr: Buffer[], d: unknown): void => {
            if (truncated || settled) return; // settled：宽限已过，管道保持打开但之后的输出丢弃
            const b = Buffer.from(d as Uint8Array);
            const room = maxBuffer - total;
            if (b.length >= room) {
              if (room > 0) arr.push(b.subarray(0, room));
              total = maxBuffer;
              truncated = true;
              return; // 停止累积即可：后续 chunk 经顶部 if(truncated) 丢弃但仍被消费(不阻塞)；不杀进程
            }
            arr.push(b);
            total += b.length;
          };
          child.stdout?.on('data', d => collect(chunksOut, d));
          child.stderr?.on('data', d => collect(chunksErr, d));
          let graceTimer: NodeJS.Timeout | undefined;
          const clearTimers = (): void => {
            if (timer) clearTimeout(timer);
            if (graceTimer) clearTimeout(graceTimer);
          };
          const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
            if (settled) return;
            settled = true;
            clearTimers();
            resolve({
              code,
              signal,
              stdout: Buffer.concat(chunksOut).toString('utf-8'),
              stderr: Buffer.concat(chunksErr).toString('utf-8'),
              ...(truncated ? { truncated: true } : {}),
            });
          };
          // 正常情况 'close'（pipe 全关）先于宽限到点，输出完整。没起起来的没有 pid，没有管道时照样报 'close'，不当成退出
          if (child.pid !== undefined) child.on('close', (code, signal) => finish(code, signal));
          exited.then(
            ([code, signal]) => {
              if (settled) return;
              // 子进程已死但 'close' 未到 = 孙进程扣着 pipe 不放（或 'close' 在 wait() 之前就到了）。给一个短宽限收尾，到点仍不来就用已
              // 收集的输出返回。不销毁读端：销毁会让 `npm run dev &` 这类后台进程在下次写日志时收到 EPIPE 而异常退出；
              // 管道保持打开、之后的输出经 collect 丢弃，该进程组留待停机收尸。
              graceTimer = setTimeout(() => finish(code, signal), CLOSE_GRACE_MS);
            },
            err => {
              clearTimeout(timer);
              reject(err);
            },
          );
        }),
    };
    return handle;
  }

  async execFile(cmd: string, args: readonly string[], opts: SpawnOptions = {}): Promise<ExecResult> {
    const handle = this.spawn(cmd, args, opts);
    const res = await handle.wait();
    if (res.code !== 0) {
      const err = new Error(
        `execFile ${cmd} 退出码 ${res.code ?? 'null'}${res.signal ? ` (signal ${res.signal})` : ''}：${res.stderr.slice(0, 200)}`,
      ) as Error & { result?: ExecResult };
      err.result = res;
      throw err;
    }
    return res;
  }

  async makeTempDir(prefix: string): Promise<TempDirHandle> {
    return makeTempDirViaStorage(this.storage, prefix);
  }

  async readExternalFile(path: string, maxBytes?: number): Promise<Uint8Array> {
    const realPath = path.startsWith('file://') ? path.slice('file://'.length) : path;
    // 契约只收绝对路径或 file://：相对路径会按进程的 cwd 解析，而 cwd 不带语义
    if (!isAbsolute(realPath)) throw new Error(`外部文件路径必须是绝对路径：${realPath}`);
    // 先看大小再读：调用方（如 onebot 附件缓存）拿到的路径来自外部 daemon，
    // 整份读进堆之后再判限额等于无谓地占用一次峰值内存，大文件足以把进程压垮。
    if (maxBytes !== undefined && Number.isFinite(maxBytes)) {
      const st = await fsStat(realPath);
      if (st.size > maxBytes) {
        throw new Error(`外部文件超过上限：${st.size} > ${maxBytes}`);
      }
    }
    return fsReadFile(realPath);
  }
}

export default definePlugin({
  name: '@aalis/plugin-process-local',
  displayName: t('displayName'),
  subsystem: 'system',
  // storage 只被 makeTempDir 用到，缺席时其余方法照常可用：声明为可选，不拦激活。
  uses: { provide, lifecycle, logger, storage: optional(storage) },
  apply(caps) {
    const service = new LocalProcessService(caps.storage.use);
    caps.provide.use(processService, service);
    // detached 让子进程脱离宿主进程组，终端 Ctrl+C 不再直达它们——在本插件的清理里收掉，关闭等到收完。
    // 收在清理里：把 process 声明成必需的插件整个关完本插件才开始关（required 互相等的几个除外），它们先按自己的方式停下
    // 各自的子进程（随中止信号停、发退出命令、等它写完），剩下的再收。可选地用它的插件与本插件不排先后，也不随本插件的停用、
    // 重载、卸载关闭：经本插件启动的进程组属于本插件，它们从 wait() 拿到被信号结束的结果
    caps.lifecycle.use.onDispose(killAll);
    caps.logger.use.info('process-local 就绪');
  },
});
