import { type ChildProcess, spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import type { HostRestart, RestartRollback } from '@aalis/api-host-restart';
import type { App } from '@aalis/core';

// ============================================================
// ProcessRespawnStrategy —— spawn 新 Node 进程然后退出当前
// ============================================================

/**
 * 子进程加载完插件、没有正在初始化的插件之后经 IPC 回传的握手消息。子进程启动途中自己又受理了重启的，在它把数据目录交给
 * 已经建出来的后继进程、退出之前回传（见 {@link createProcessRespawnStrategy}）：上一代看到的就不是「报就绪之前就退出」
 */
export const READY_MESSAGE = 'aalis:ready';

/**
 * 向重启本进程的父进程报就绪，发送落定（或本进程不是带 IPC 启动的）时兑现。父进程据此决定放手退出，还是判定本次更新失败并回滚。
 *
 * 发送必须带回调，本进程不能因为报就绪而死：父进程等 ready 超时后会断开通道再退出，这时 `process.send` 仍在、通道已关。
 * 带回调时发不出去的错误（ERR_IPC_CHANNEL_CLOSED）交给回调；不带时 Node 在下一拍往 process 上发没人监听的 'error'，
 * 升级成未捕获的异常、被 start.ts 的处理函数接住并 exit(1)，同步的 try/catch 接不住。症状是「一重启就没、手动启动就好」。
 */
export function reportReady(): Promise<void> {
  return new Promise(resolve => {
    if (process.send) process.send({ type: READY_MESSAGE }, () => resolve());
    else resolve();
  });
}

/**
 * 重启策略：怎么换一个新实例。host-restart 服务受理请求后把控制交给它，**时序由策略决定**——何时停掉当前实例、
 * 何时拉起下一代、新实例没接管怎么办。
 */
export interface RestartStrategy {
  /**
   * @param opts.stop 优雅停掉当前 App，交回停完了没有：宿主给的等待上限到了还没停完的是 false，这时本进程里还有没关完的插件
   * @param opts.rollback 发起方给的回滚凭据：仅当策略判定「新实例未能接管」时才使用
   */
  restart(opts: { stop: () => Promise<boolean>; rollback?: RestartRollback }): void | Promise<void>;
}

/**
 * host-restart 服务的实现：受理一次重启请求，下一个微任务里把控制交给策略（不在调用方的栈上），自己不停机；
 * 交给策略的 stop 是宿主给的那一个（带停机的等待上限）。
 * 只受理一次：已受理过的再调记 debug 后返回（策略交出的 stop 已开始也是）；未受理过而停机已开始时抛错。
 * 策略抛错或返回被拒的 Promise 只记 error
 */
export function createHostRestart(
  app: Pick<App, 'stopping' | 'logger'>,
  stop: () => Promise<boolean>,
  strategy: RestartStrategy,
): HostRestart {
  let accepted = false;
  return {
    restart(opts) {
      if (accepted) {
        app.logger.debug('restart: 已受理过一次，本次忽略');
        return;
      }
      if (app.stopping) throw new Error('重启不可用：应用已开始停机');
      accepted = true;
      Promise.resolve()
        .then(() => strategy.restart({ stop, rollback: opts?.rollback }))
        .catch(err => app.logger.error('restart 失败:', err));
    },
  };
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
   * 宿主因终止信号、输出断开或插件请求的关机发起停机时 abort。重启途中 abort 了，操作者要的是停下：还没启动新进程的不再启动；
   * 已启动、还没报就绪的让它停下（见 `terminate`）。随后策略就此返回、不自行退出，进程由那次停机按它的退出码结束，
   * 不等新进程退出：它在后台停下，这期间还占着实例锁。带回滚凭据时记一条说明：更新留在盘上，没有新进程替它验证。
   * 回滚途中 abort 的，还原与重装照常做完（重装失败照旧以 1 退出），做完不再启动旧版、就此返回。宿主那次停机要等策略返回
   * 再退出：重装途中退出，工程停在「声明旧版、装着新版」的状态。
   */
  signal?: AbortSignal;
  /**
   * 停机之后、启动新进程之前等到落定，出错时记一条、照样往下走：宿主在这里把文件日志写完。新进程一起来就轮转日志，
   * 停机尾声的日志（停机没停完时「还在关的是谁」那一条）要先进 latest.log
   */
  beforeExit?: () => Promise<void>;
  /**
   * 本进程停完了、就要带着 {@link env} 启动接手的新进程时同步调一次：新进程一起来就轮转日志，宿主在这里放开日志文件，
   * 此后本进程记的不再写进去（按路径写的会落进新进程那一轮的文件）。另两支不调：被停机打断的不启动新进程，那次停机的尾声
   * 照样进文件；停机没停完的，新进程等本进程退出时放了锁才取锁，取到锁之后才轮转
   */
  beforeHandoff?: () => void;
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

/** 只受理一次：重启期间再来的请求记一句、忽略 */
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

/** 停掉 App，再等宿主的收尾落定；哪一步出错都记一条、照样往下走。交回停完了没有 */
async function stopAndSettle(
  tag: string,
  stop: () => Promise<boolean>,
  beforeExit: RespawnOptions['beforeExit'],
): Promise<boolean> {
  /** 记一条；原因打印不出来（外来对象的检查方法抛错）时只记前一句，记不下原因不拦住重启 */
  const report = (message: string, err: unknown): void => {
    try {
      console.error(message, err);
    } catch {
      console.error(message);
    }
  };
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
 * 清理、「已停止」）才进得了 latest.log。`signal` 同 {@link RespawnOptions.signal}：退出之前 abort 了就不以这个退出码抢先退出。
 */
export function createServiceRestartStrategy(
  hooks: Pick<RespawnOptions, 'name' | 'signal' | 'beforeExit'>,
): RestartStrategy {
  const tag = `[${hooks.name}]`;
  return once(tag, async ({ stop, rollback }) => {
    if (isRestartRollback(rollback)) {
      console.error(
        `${tag} Running as a service, so the service manager handles the restart; if the new version fails to start, it is not rolled back automatically (${rollback.reason}).`,
      );
    }
    await stopAndSettle(tag, stop, hooks.beforeExit);
    // 最后一个 await 之后才看：停机途中与等收尾期间 abort 的都算数
    if (hooks.signal?.aborted) return;
    process.exit(SERVICE_RESTART_EXIT_CODE);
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
 * 3. 调 `beforeHandoff`，spawn 新进程（保留 execArgv，带 IPC 通道）
 * 4. 等 ready / 夭折 / 超时三者之一：
 *    - ready 或超时 → 放手、`exit(0)`
 *    - **ready 前夭折** → 有回滚凭据则还原工程并重生旧版；否则报错后 `exit(1)`。夭折有三种来路，同样处理：
 *      就绪前退出、`error` 事件（操作系统没建出进程）、spawn 当场抛错（参数与环境超出容量等）
 *
 * 本进程把数据目录交给了一个已经建出来的后继进程，退出之前就先向本进程的父进程报就绪（{@link reportReady}），等发送落定：
 * 第 2 步建出了新进程、第 4 步等到 ready 或超时、回滚之后建出了旧版进程，这三处。本进程自己也是重启出来的、启动途中又受理了
 * 重启时，还没向上一代报过就绪，上一代看到的只有它的退出，会把它当成没起来，去回滚安装集、再启动一份，而后继进程正跑在
 * 盘上那一版上。没有后继进程的各支（新进程夭折而没有回滚凭据、还原失败、重装失败、旧版进程建不出、被停机打断）不报。
 *
 * 第 4 步是「更新 core 从不可逆赌博变成可接受操作」的关键：没有它，新 core 启动失败时
 * 父进程已经退了，用户只剩手改 package.json 一条路。
 *
 * **宿主发起停机**（`signal` abort）打断这个时序：第 2 步做完时已经收到的，不启动新进程；第 4 步等待期间收到的，让新进程
 * 停下、不再等它；回滚途中收到的，回滚照常做完，不再启动旧版。三种情形都就此返回，见 `RespawnOptions.signal`。
 *
 * **只受理一次**：重启期间的第二次调用直接忽略。窗口是 500ms + stop 耗时 + 等 ready 的全程。
 * 经 host-restart 服务来的请求在 {@link createHostRestart} 已经只受理一次；策略也可以
 * 不经它单独使用，所以这里自己再挡：不设防会 spawn 出两个 detached 子进程——非独占端口的部署
 * （如 onebot 反向 WS）两个都能活，每条消息回两遍，而它们自成进程组，Ctrl+C 打不到。
 *
 */
export function createProcessRespawnStrategy(opts: RespawnOptions): RestartStrategy {
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30_000;
  const tag = `[${opts.name}]`;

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

  return once(tag, async ({ stop, rollback }) => {
    await new Promise(r => setTimeout(r, 500));
    const stopped = await stopAndSettle(tag, stop, opts.beforeExit);
    const interrupted = (): void => {
      if (isRestartRollback(rollback)) {
        console.error(
          `${tag} Restart interrupted by a shutdown; the update stays in place and is not rolled back automatically (${rollback.reason}).`,
        );
      }
    };
    // 最后一个 await 之后才看：停机途中与等收尾期间 abort 的都算数
    if (opts.signal?.aborted) return interrupted();
    if (!stopped) {
      if (isRestartRollback(rollback)) {
        console.error(
          `${tag} The app did not finish stopping, so this process exits without waiting for the new one; if the new version fails to start, it is not rolled back automatically (${rollback.reason}).`,
        );
      }
      const failure = await launch(opts.unstoppedEnv ?? {});
      if (failure) console.error(`${tag} Restart failed: the new process did not start (${failure.message}).`);
      else await reportReady();
      process.exit(failure ? 1 : 0);
    }

    opts.beforeHandoff?.();
    const child = spawnChild(true);
    /** 新进程没启动起来（可执行文件找不到等）时的出错原因：这时它没有任何输出，失败的那一句自己带上 */
    let spawnError = '';
    if (child instanceof Error) spawnError = ` (${child.message})`;
    else {
      const outcome = await new Promise<'ready' | 'timeout' | 'died' | 'interrupted'>(resolveOutcome => {
        const timer = setTimeout(() => done('timeout'), readyTimeoutMs);
        // 新进程还没报就绪时宿主发起了停机：当场让它停下（宿主的停机随后就退出本进程），不等它就绪
        const onAbort = (): void => {
          terminate(child);
          done('interrupted');
        };
        // 等待结束就摘掉监听。报就绪或超时后再来的 abort 不该停掉接手的新进程，
        // 新进程已退出时也不该再给它的进程组号发信号，那个号可能已归别的进程
        const done = (o: 'ready' | 'timeout' | 'died' | 'interrupted') => {
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          resolveOutcome(o);
        };
        opts.signal?.addEventListener('abort', onAbort);
        child.on('message', (msg: unknown) => {
          if ((msg as { type?: unknown } | null)?.type === READY_MESSAGE) done('ready');
        });
        child.on('exit', () => done('died'));
        child.on('error', err => {
          spawnError = ` (${err.message})`;
          done('died');
        });
      });

      if (outcome === 'interrupted') return interrupted();
      if (outcome !== 'died') {
        try {
          child.disconnect();
        } catch {
          /* 通道可能已关，忽略 */
        }
        await reportReady();
        process.exit(0);
      }
    }

    // ── 新进程在就绪前夭折 ──
    if (!isRestartRollback(rollback)) {
      console.error(
        `${tag} Restart failed: the new process did not start${spawnError}, and this restart carries no rollback information. See the log above.`,
      );
      process.exit(1);
    }
    console.error(`${tag} The new process did not start${spawnError}; rolling back (${rollback.reason})…`);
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
    if (failed > 0) {
      console.error(
        `${tag} Rollback incomplete (files not restored: ${failed}); skipped reinstalling so the project is not left in a mixed state.`,
      );
      process.exit(1);
    }
    if (rollback.postRestore) {
      const { cmd, args, cwd } = rollback.postRestore;
      // **必须看退出码**。这条命令把 node_modules 装回旧版，文件还原只完成了一半的工作。
      // 它失败的途径是现实的：回滚窗口内 registry 不可达、私有源 token 过期、旧版被
      // unpublish、npm cache 为空（pnpm 装的工程正是这种）、原生模块 postinstall 异常退出。
      // 不看退出码就宣告「已回滚」的话，留下的是比原状态更糟的错位树——package.json 声明
      // 旧版、node_modules 实装新版、锁已被删；而 caret 范围仍满足新版，后续 `npm install`
      // 也不会自愈。然后拿旧版进程去加载新版代码，进 crash loop，用户却被告知回滚成功。
      // 命令起不来（'error' 事件，或 spawn 当场抛错）与它以非 0 退出同样算失败。
      // 它自成进程组、标准输入不接终端：与本进程同在终端的前台进程组时，操作者按 Ctrl+C 它也收到 SIGINT、被打断，
      // 而回滚途中收到停机请求时回滚要照常做完（见 RespawnOptions.signal）。不 unref：照旧等它退出、看退出码
      const code = await new Promise<number | null>((resolveCode, reject) => {
        const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
        p.on('exit', resolveCode);
        p.on('error', reject);
      }).catch(err => {
        console.error(`${tag} The rollback command could not run:`, err);
        return -1;
      });
      if (code !== 0) {
        console.error(
          `${tag} Rollback incomplete: reinstalling dependencies failed (${cmd} exited with code ${code}).\n` +
            `${tag} The files were restored, but node_modules still holds the updated versions: the project declares the old versions while the new ones are installed.\n` +
            `${tag} Once online, run by hand: ${[cmd, ...args].join(' ')} (cwd: ${cwd})\n` +
            `${tag} The old version was not started again: it would load the new code and likely keep crashing.`,
        );
        process.exit(1);
      }
    }
    // 回滚途中宿主发起了停机：工程已回到旧版，旧版不再启动。没有重装命令时还原是同步做完的，这里看到的 abort 都是重装期间到的
    if (opts.signal?.aborted) {
      console.error(`${tag} Rolled back; the old version was not started again because a shutdown was requested.`);
      return;
    }
    const failure = await launch();
    console.error(
      failure
        ? `${tag} Rolled back, but the old version could not be started again (${failure.message}); start it by hand.`
        : `${tag} Rolled back and started the old version again.`,
    );
    if (!failure) await reportReady();
    process.exit(1);
  });
}
