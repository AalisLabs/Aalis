import { type ChildProcess, spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import type { RestartRollback, RestartStrategy } from '@aalis/core';
import { exitProcess } from './exit.js';

// ============================================================
// ProcessRespawnStrategy —— spawn 新 Node 进程然后退出当前
// ============================================================

/**
 * 子进程加载完插件、没有正在初始化的插件之后经 IPC 回传的握手消息。子进程启动途中自己又受理了重启的，在它把数据目录交给
 * 已经建出来的后继进程、退出之前回传（见 {@link createProcessRespawnStrategy}）；启动途中被有意停下的，由 `start` 在停机的
 * 退出之前回传：上一代看到的就不是「报就绪之前就退出」
 */
export const READY_MESSAGE = 'aalis:ready';

/**
 * 向重启本进程的父进程报就绪，发送落定（或本进程不是带 IPC 启动的）时兑现。父进程据此决定放手退出，还是判定本次更新失败并回滚。
 *
 * 发送必须带回调，本进程不能因为报就绪而死：父进程等 ready 超时后就退出，这时 `process.send` 仍在、通道已关。
 * 带回调时发不出去的错误（ERR_IPC_CHANNEL_CLOSED）交给回调；不带时 Node 在下一拍往 process 上发没人监听的 'error'，
 * 升级成未捕获的异常、被 start.ts 的处理函数接住并 exit(1)，同步的 try/catch 接不住。症状是「一重启就没、手动启动就好」。
 */
export function reportReady(): Promise<void> {
  return new Promise(resolve => {
    if (process.send) process.send({ type: READY_MESSAGE }, () => resolve());
    else resolve();
  });
}

/** 发起方交来的 rollback 是否是可用的凭据：插件给的值在宿主这一层校验形状 */
export function isRestartRollback(v: unknown): v is RestartRollback {
  const r = v as RestartRollback | null;
  return !!r && typeof r.reason === 'string' && Array.isArray(r.restore);
}

export interface RespawnOptions {
  /** 应用名：打到终端的提示以 `[<应用名>]` 打头 */
  name: string;
  /** 新进程的 cwd：启动时的 cwd，命令行里相对的 --data 才能解析到同一处 */
  cwd: string;
  /** 额外交给新进程的环境变量（实例锁的交接令牌）：本进程停完了才启动新进程的那几处用 */
  env?: Record<string, string>;
  /**
   * 停机没停完、启动新进程后当即退出时，代替 {@link env} 交给新进程的环境变量：本进程里还有没关完的插件，实例锁不当场交出去，
   * 宿主在这里告诉新进程等本进程退出时放了锁再取
   */
  unstoppedEnv?: Record<string, string>;
  /**
   * 等待子进程 IPC ready 的超时（毫秒，默认 30000）。不超过 2147483647：用定时器计时，更长的会被它当成 1 毫秒。
   *
   * **超时按成功处理**：真正的失败信号是「子进程在 ready 之前退出」，不是超时。
   */
  readyTimeoutMs?: number;
  /**
   * 停机之后、启动新进程之前等到落定，出错时记一条、照样往下走：宿主在这里把文件日志写完。新进程一起来就轮转日志，
   * 停机尾声的日志（停机没停完时「还在关的是谁」那一条）要先进 latest.log
   */
  beforeExit?: () => Promise<void>;
  /**
   * 交接有了结果，以 `code` 结束本进程；不给时是 `exitProcess`。宿主在致命错误的收尾已经开始时不退出：进程由那次收尾
   * 写完崩溃记录后结束
   */
  exit?: (code: number) => void;
  /**
   * 本进程停完了、就要带着 {@link env} 启动接手的新进程时调一次，等到落定才启动（出错时记一条、照样启动）：新进程一起来就
   * 轮转日志，宿主在这里放开日志文件、等排着的写完，此后本进程记的不再写进去（按路径写的会落进新进程那一轮的文件）。等它
   * 落定的途中宿主开始了停机的不再启动新进程，这时日志文件已经放开，那次停机的尾声只打到终端。另两支不调：停完时已经被
   * 停机打断的不启动新进程，那次停机的尾声照样进文件；停机没停完的，新进程等本进程退出时放了锁才取锁，取到锁之后才轮转
   */
  beforeHandoff?: () => Promise<void> | void;
}

/**
 * 让新进程停下：它自成进程组（detached），整组发 SIGTERM，它已启动的子进程一起收到。它已接上信号处理时走完自己的停机；
 * 两种情形是当场结束、不走停机：刚启动、还没接上信号处理；Windows 上没有进程组信号，`child.kill()` 即强制结束。
 * 当场结束留下的实例锁，下次启动时按残留处理
 */
function terminate(child: ChildProcess): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill();
  } catch {
    /* 已经退出 */
  }
}

/**
 * 组装启动新进程用的 exec + argv：沿用本进程的可执行文件、node 层参数与脚本参数。分离出来是为了单测覆盖 execArgv 保留。
 * 入口是 `.ts` 的也走这一条，不按扩展名另找运行器：Node 直接跑 `.ts` 时不需要别的；经包装脚本启动时它的加载器就在
 * execArgv 里
 */
export function buildRespawnCommand(
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): { exec: string; args: string[] } {
  // execArgv 不在 argv 里：`node --max-old-space-size=4096 dist/start.js` 的
  // `--max-old-space-size` 只出现在 execArgv。不透传的话，用户自加的 node flag
  // 会在重启后静默失效。
  const [exec, ...rest] = argv;
  return { exec: exec ?? process.execPath, args: [...execArgv, ...rest] };
}

/** 只受理一次：头一次调用之后再来的请求记一句、忽略 */
function once(tag: string, restart: RestartStrategy['restart']): RestartStrategy {
  let restarting = false;
  return {
    async restart(args) {
      if (restarting) {
        console.error(`${tag} A restart is already in progress; ignoring this request.`);
        return;
      }
      restarting = true;
      await restart(args);
    },
  };
}

/** 记一条；原因打印不出来（外来对象的检查方法抛错）时只记前一句，记不下原因不拦住重启 */
function report(message: string, err: unknown): void {
  try {
    console.error(message, err);
  } catch {
    console.error(message);
  }
}

/** 停掉 App，再等宿主的收尾落定；哪一步出错都记一条、照样往下走。交回停完了没有 */
async function stopAndSettle(
  tag: string,
  stop: () => Promise<boolean>,
  beforeExit: RespawnOptions['beforeExit'],
): Promise<boolean> {
  let stopped = false;
  try {
    stopped = await stop();
  } catch (err) {
    // 无法完全停止也要往下走：僵尸态比一次不完全的重启更糟
    report(`${tag} Error while stopping the app; restarting anyway:`, err);
  }
  try {
    await beforeExit?.();
  } catch (err) {
    report(`${tag} Error in the pre-exit step; restarting anyway:`, err);
  }
  return stopped;
}

/** 服务形态下重启以这个退出码结束：服务管理器（launchd 的 KeepAlive={SuccessfulExit=false}、systemd 的 Restart=on-failure）据此重新启动进程 */
export const SERVICE_RESTART_EXIT_CODE = 75;

/**
 * 服务形态的重启策略：停掉 App 后以 {@link SERVICE_RESTART_EXIT_CODE} 退出，由服务管理器启动新进程，
 * 新进程取锁时本进程的锁已随退出释放。不自己 spawn：detached 的新进程会脱离服务管理器的监管
 * （launchd 不再看着它，systemd 随 cgroup 把它一起杀掉）。
 * 服务形态下没有「新版启动失败就回滚」：带回滚凭据的重启（市场更新）照常退出，并记一条说明。
 *
 * `beforeExit` 在退出前等到落定（被拒时记一条、照样退出）：宿主在这里把文件日志写完，停机尾声的日志（最后几个插件的
 * 清理、「已停止」）才进得了 latest.log。交来的 `signal` 在退出之前断开了（宿主开始了停机）就不以这个退出码抢先退出。
 */
export function createServiceRestartStrategy(hooks: Pick<RespawnOptions, 'name' | 'beforeExit'>): RestartStrategy {
  const tag = `[${hooks.name}]`;
  return once(tag, async ({ stop, signal, rollback }) => {
    if (isRestartRollback(rollback)) {
      console.error(
        `${tag} Running as a service, so the service manager handles the restart; if the new version fails to start, it is not rolled back automatically (${rollback.reason}).`,
      );
    }
    await stopAndSettle(tag, stop, hooks.beforeExit);
    // 最后一个 await 之后才看：停机途中与等收尾期间 abort 的都算数
    if (signal.aborted) return;
    exitProcess(SERVICE_RESTART_EXIT_CODE);
  });
}

/**
 * Node 进程重启策略：spawn 一个 detached 子进程接管，确认其启动成功后再退出当前进程。
 *
 * 时序：
 * 1. 等 500ms 让还没发完的 HTTP/WS 响应有机会先返回客户端
 * 2. 调 `stop()` 优雅停掉当前 App，再等 `beforeExit` 落定；**没停完（交回 false 或抛错）也继续**——否则进程会停在
 *    「插件已半拆、HTTP 已关、但还活着」的僵尸态，而脚手架不生成 supervisor，无人可救。没停完时本进程里还有没关完的
 *    插件，不能与新进程并存（同一个数据目录上两个写入方）：spawn 新进程（交给它的是 `unstoppedEnv`，不带实例锁的
 *    交接令牌），等到操作系统建出它就 `exit(0)`（建不出的报错后 `exit(1)`），不走后两步，新进程起不来也不回滚
 * 3. 调 `beforeHandoff`、等它落定（出错时记一条、照样往下走），spawn 新进程（保留 execArgv，带 IPC 通道）
 * 4. 等 ready / 夭折 / 超时三者之一：
 *    - ready 或超时 → 放手、`exit(0)`
 *    - **ready 前夭折** → 有回滚凭据则还原工程并重生旧版；否则报错后 `exit(1)`。夭折有三种来路，同样处理：
 *      就绪前退出、`error` 事件（操作系统没建出进程）、spawn 当场抛错（参数与环境超出容量等）
 *
 * 从第 2 步启动新进程、或第 3 步 spawn 起，到定下以什么退出码结束，是一次交接。
 * 交接把数据目录给了一个已经建出来的后继进程，就先向本进程的父进程报就绪（{@link reportReady}），等发送落定：
 * 第 2 步建出了新进程、第 4 步等到 ready 或超时、回滚之后建出了旧版进程，这三处。本进程自己也是重启出来的、启动途中又受理了
 * 重启时，还没向上一代报过就绪，上一代看到的只有它的退出，会把它当成没起来，去回滚安装集、再启动一份，而后继进程正跑在
 * 盘上那一版上。没有后继进程的各支（新进程夭折而没有回滚凭据、还原失败、重装失败、旧版进程建不出）不报。宿主这时已开始
 * 停机的，进程由那次停机结束，`start` 在停机的退出之前报：有意的停机不是新版起不来。
 *
 * 交接途中本进程出了没人接的异常、要由宿主的致命错误收尾以 1 结束的，宿主先等交回的 `handoff()` 落定再退出：这时后继进程
 * 起没起来还不知道，本进程的回滚也可能正重装到一半，退出了上一代同样误回滚。等它落定，后继进程起来了的已经向父进程报过，
 * 没起来的回滚也做完了。其中有时限的只有等新进程报就绪那一段（`readyTimeoutMs`）；回滚的重装、向父进程发送的落定没有。
 *
 * 第 4 步是「更新 core 从不可逆赌博变成可接受操作」的关键：没有它，新 core 启动失败时
 * 父进程已经退了，用户只剩手改 package.json 一条路。
 *
 * **宿主发起停机**（交来的 `signal` 断开）打断这个时序。重启途中断开了，操作者要的是停下：第 2 步做完、第 3 步的
 * `beforeHandoff` 落定时已经断开的，不启动新进程；第 4 步等待期间断开的，让新进程停下（见 `terminate`）、不再等它，它在后台停下，这期间还占着实例锁；回滚途中断开的，
 * 还原与重装照常做完，不再启动旧版。三种情形都就此返回、不自行退出，进程由那次停机按它的退出码
 * 结束：宿主的停机等策略返回再退出，重装途中退出的话工程停在「声明旧版、装着新版」的状态。前两种带着回滚凭据的记一条
 * 说明：更新留在盘上，没有新进程替它验证。
 * 不等后继进程报就绪就退出的两处（第 2 步没停完时启动的新进程、回滚之后启动的旧版进程）一启动就算交出去了，与第 4 步等到
 * ready 或超时之后一样：这之后才断开的不算打断，后继进程照常接手，本进程同样由那次停机结束。
 *
 * **只受理一次**：头一次调用起，之后的调用一律忽略；头一次被停机打断、已经返回的也一样，那时应用已经停了。
 * 经 host-restart 服务来的请求在 core 那里已经只受理一次；策略也可以
 * 不经它单独使用，所以这里自己再挡：不设防会 spawn 出两个 detached 子进程——非独占端口的部署
 * （如 onebot 反向 WS）两个都能活，每条消息回两遍，而它们自成进程组，Ctrl+C 打不到。
 *
 */
export function createProcessRespawnStrategy(
  opts: RespawnOptions,
): RestartStrategy & { handoff(): Promise<unknown> | undefined } {
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30_000;
  const exit = opts.exit ?? exitProcess;
  const tag = `[${opts.name}]`;
  /** 那一次交接，兑现退出码；被停机打断的兑现 undefined。各步出的错都在里面接住，不拒绝。还没开始时没有 */
  let handoff: Promise<number | undefined> | undefined;

  /** 启动新进程。spawn 当场抛错时交回那个错，调用处与 'error' 事件同样处理 */
  function spawnChild(withIpc: boolean, env = opts.env): ChildProcess | Error {
    const { exec, args } = buildRespawnCommand();
    try {
      return spawn(exec, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...env },
        stdio: withIpc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
        detached: true,
      });
    } catch (err) {
      return err as Error;
    }
  }

  /** 不带 IPC 启动新进程、本进程随后就退出的两处用：等到操作系统建出它或建不出，建不出时交回原因 */
  async function launch(env?: Record<string, string>): Promise<Error | undefined> {
    const child = spawnChild(false, env);
    if (child instanceof Error) return child;
    return new Promise<Error | undefined>(resolveLaunch => {
      child.once('spawn', () => resolveLaunch(undefined));
      child.once('error', resolveLaunch);
    });
  }

  /** 被宿主的停机打断：带着回滚凭据的说明一句。没有退出码可交，进程由那次停机结束 */
  function interrupted(rollback: unknown): undefined {
    if (isRestartRollback(rollback)) {
      console.error(
        `${tag} Restart interrupted by a shutdown; the update stays in place and is not rolled back automatically (${rollback.reason}).`,
      );
    }
  }

  /** 停机没停完的交接：启动新进程，建出来就算交出去了 */
  async function abandon(rollback: unknown): Promise<number> {
    if (isRestartRollback(rollback)) {
      console.error(
        `${tag} The app did not finish stopping, so this process exits without waiting for the new one; if the new version fails to start, it is not rolled back automatically (${rollback.reason}).`,
      );
    }
    const failure = await launch(opts.unstoppedEnv ?? {});
    if (failure) {
      console.error(`${tag} Restart failed: the new process did not start (${failure.message}).`);
      return 1;
    }
    await reportReady();
    return 0;
  }

  /** 停完了的交接：启动新进程、等它报就绪，它在那之前就没了的按凭据回滚 */
  async function handOver(signal: AbortSignal, rollback: unknown): Promise<number | undefined> {
    const child = spawnChild(true);
    /**
     * `cause` 是新进程怎么没的：没启动起来的（可执行文件找不到等）是出错原因，报就绪前结束的是退出码或结束它的信号。
     * 没启动起来、被信号结束时它没有任何输出，失败的那一句自己带上
     */
    const outcome =
      child instanceof Error
        ? { cause: child.message }
        : await new Promise<'taken' | 'interrupted' | { cause: string }>(resolveOutcome => {
            const timer = setTimeout(() => done('taken'), readyTimeoutMs);
            // 新进程还没报就绪时宿主发起了停机：当场让它停下（宿主的停机随后就退出本进程），不等它就绪
            const onAbort = (): void => {
              terminate(child);
              done('interrupted');
            };
            // 等待结束就摘掉监听。报就绪或超时后再来的 abort 不该停掉接手的新进程，
            // 新进程已退出时也不该再给它的进程组号发信号，那个号可能已归别的进程
            const done = (o: 'taken' | 'interrupted' | { cause: string }) => {
              clearTimeout(timer);
              signal.removeEventListener('abort', onAbort);
              resolveOutcome(o);
            };
            signal.addEventListener('abort', onAbort);
            child.on('message', (msg: unknown) => {
              if ((msg as { type?: unknown } | null)?.type === READY_MESSAGE) done('taken');
            });
            child.on('exit', (code, killedBy) => done({ cause: killedBy ?? `exit code ${code}` }));
            child.on('error', err => done({ cause: err.message }));
          });
    if (outcome === 'interrupted') return interrupted(rollback);
    if (outcome === 'taken') {
      await reportReady();
      return 0;
    }

    // ── 新进程在就绪前夭折 ──
    if (!isRestartRollback(rollback)) {
      console.error(
        `${tag} Restart failed: the new process did not start (${outcome.cause}), and this restart carries no rollback information. See the log above.`,
      );
      return 1;
    }
    console.error(`${tag} The new process did not start (${outcome.cause}); rolling back (${rollback.reason})…`);
    // 任一还原失败就不再往下走：部分还原后跑 postRestore 会在「package.json 已回退、
    // lockfile 未回退」的混合树上安装，比不回滚更糟。此时把原始内容打进日志——
    // 它是盘外仅存的一份，用户据此可手工恢复。
    let failed = 0;
    for (const f of rollback.restore) {
      try {
        // 更新前不存在的文件（deleteIfEmpty）要删掉而非写空——见 RestartRollback.restore。
        if (f.deleteIfEmpty && f.content === '') rmSync(f.path, { force: true });
        else writeFileSync(f.path, f.content);
      } catch (err) {
        failed++;
        console.error(`${tag} Rollback could not ${f.deleteIfEmpty ? 'delete' : 'write'} ${f.path}:`, err);
        if (!f.deleteIfEmpty) {
          console.error(`${tag} The content of this file before the update follows; restore it by hand:\n${f.content}`);
        }
      }
    }
    const { postRestore } = rollback;
    const shown = postRestore && (postRestore.display ?? [postRestore.cmd, ...postRestore.args].join(' '));
    if (failed > 0) {
      console.error(
        `${tag} Rollback incomplete (files not restored: ${failed}); skipped reinstalling so the project is not left in a mixed state.` +
          (postRestore ? `\n${tag} Once they are restored, run by hand: ${shown} (cwd: ${postRestore.cwd})` : ''),
      );
      return 1;
    }
    if (postRestore) {
      const { cmd, args, cwd, env } = postRestore;
      // **必须看退出码**。这条命令把 node_modules 装回旧版，文件还原只完成了一半的工作。
      // 它失败的途径是现实的：回滚窗口内 registry 不可达、私有源 token 过期、旧版被
      // unpublish、npm cache 为空（pnpm 装的工程正是这种）、原生模块 postinstall 异常退出。
      // 不看退出码就宣告「已回滚」的话，留下的是比原状态更糟的错位树——package.json 声明
      // 旧版、node_modules 实装新版、锁已被删；而 caret 范围仍满足新版，后续 `npm install`
      // 也不会自愈。然后拿旧版进程去加载新版代码，进 crash loop，用户却被告知回滚成功。
      // 命令起不来（'error' 事件，或 spawn 当场抛错）与它以非 0 退出同样算失败。
      // 它自成进程组、标准输入不接终端：与本进程同在终端的前台进程组时，操作者按 Ctrl+C 它也收到 SIGINT、被打断，
      // 而回滚途中收到停机请求时回滚要照常做完（见上面「宿主发起停机」一段）。不 unref：照旧等它退出、看退出码
      const code = await new Promise<number | null>((resolveCode, reject) => {
        const p = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
        p.on('exit', resolveCode);
        p.on('error', reject);
      }).catch(err => {
        console.error(`${tag} The rollback command could not run:`, err);
        return -1;
      });
      if (code !== 0) {
        console.error(
          `${tag} Rollback incomplete: reinstalling dependencies failed (${shown} exited with code ${code}).\n` +
            `${tag} The files were restored, but node_modules still holds the updated versions: the project declares the old versions while the new ones are installed.\n` +
            `${tag} Once online, run by hand: ${shown} (cwd: ${cwd})\n` +
            `${tag} The old version was not started again: it would load the new code and likely keep crashing.`,
        );
        return 1;
      }
    }
    // 回滚途中宿主发起了停机：工程已回到旧版，旧版不再启动。没有重装命令时还原是同步做完的，这里看到的 abort 都是重装期间到的
    if (signal.aborted) {
      console.error(`${tag} Rolled back; the old version was not started again because a shutdown was requested.`);
      return undefined;
    }
    const failure = await launch();
    console.error(
      failure
        ? `${tag} Rolled back, but the old version could not be started again (${failure.message}); start it by hand.`
        : `${tag} Rolled back and started the old version again.`,
    );
    if (!failure) await reportReady();
    return 1;
  }

  const { restart } = once(tag, async ({ stop, signal, rollback }) => {
    await new Promise(r => setTimeout(r, 500));
    const stopped = await stopAndSettle(tag, stop, opts.beforeExit);
    // 最后一个 await 之后才看：停机途中与等收尾期间 abort 的都算数
    if (signal.aborted) return interrupted(rollback);
    if (stopped) {
      try {
        await opts.beforeHandoff?.();
      } catch (err) {
        report(`${tag} Error in the handoff step; restarting anyway:`, err);
      }
      if (signal.aborted) return interrupted(rollback);
    }
    handoff = stopped ? handOver(signal, rollback) : abandon(rollback);
    const code = await handoff;
    // 宿主已开始停机的不自行退出，被打断的（没有退出码）也在其中：进程由那次停机结束
    if (code !== undefined && !signal.aborted) exit(code);
  });
  return { restart, handoff: () => handoff };
}
