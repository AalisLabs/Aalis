// ----- 托管侧车：启动 laya-listener 子进程，退出后退避重启，停用时关掉 -----
//
// 何时开始托管见 index.ts。
// 目录布局与退出码是侧车的约定，见 models/listener-sidecar/README.md 与 laya_listener.py 的模块说明。

import type { ProcessService, SpawnHandle } from '@aalis/api-process';
import type { ServiceSelection } from '@aalis/core';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 等侧车打出就绪行的上限：加载模型、金样自检与预热一般约 11s */
const STARTUP_TIMEOUT_MS = 120_000;
/** 退出后隔多久重启：从 1s 起每次翻倍，封顶 60s */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** 就绪后连续运行这么久再退出，算新一轮故障：重启间隔回到起点 */
const STABLE_MS = 60_000;
/** 退出原因里附带的标准错误最后一行的长度上限 */
const TAIL_MAX = 200;
/** 单行输出的长度上限：没有换行的超长输出只留开头，行缓冲不无限增长 */
const LINE_MAX = 64 * 1024;

/** 侧车退出码的含义（laya_listener.py 模块说明「退出码」）；2 也是 Python 自己报参数错误、找不到脚本时的退出码 */
const EXIT_CODES: Record<number, TextRef> = { 2: t('exit2'), 3: t('exit3'), 4: t('exit4'), 5: t('exit5') };

type SidecarState =
  /** 启动中，等就绪行；restarts = 此前连续退出的次数，0 为首次启动 */
  | { kind: 'starting'; since: number; restarts: number }
  | { kind: 'ready' }
  /** 退出（或没能启动侧车进程）后等着重启；reason 如「侧车退出（退出码 4，…）」 */
  | { kind: 'waiting'; until: number; reason: TextRef; restarts: number }
  /** 首次启动前地址上已有别的侧车在答：不启动，直接用它 */
  | { kind: 'external' }
  | { kind: 'stopped' };

interface SidecarOptions {
  /** process 服务：启动侧车进程时不在就按退出处理，隔一段时间再试 */
  process: Pick<ServiceSelection<ProcessService>, 'present' | 'use'>;
  /** 侧车目录（绝对路径） */
  dir: string;
  port: number;
  /**
   * 本进程 pid：侧车发现父进程不是它（本进程已退出，侧车被系统收养）就自行退出。前提是 process 服务直接启动
   * 侧车、中间没有别的进程（plugin-process-local 如此）
   */
  parentPid: number;
  /** 侧车地址上是否已有侧车在答 /health；signal 中止时探测随之停下 */
  probe(signal: AbortSignal): Promise<boolean>;
  log: { info(msg: string): void; warn(msg: string): void; debug(msg: string): void };
  /**
   * 意外退出（含没能启动侧车进程、启动超时被杀）；reason 含退出码的含义、标准错误的最后一行与重启时间。
   * newRound：首次退出，或就绪后稳定运行满 STABLE_MS 才退出，算新一轮故障
   */
  onExit(reason: TextRef, newRound: boolean): void;
}

export interface Sidecar {
  /** 每次切换状态都创建新对象，评分请求据此识别等待期间的退出和重启。 */
  readonly state: SidecarState;
  /** 停掉侧车并等它退出；可重复调用。停止标记是同步打上的，之后的退出不再当成意外退出 */
  stop(): Promise<void>;
}

/**
 * 托管的目标：侧车目录与端口。侧车只监听 127.0.0.1，端口取侧车地址的，所以地址必须是 http://127.0.0.1:<端口>
 * （不带路径）；目录没填、不是绝对路径或地址不合要求时返回原因，本插件启动不了侧车
 */
export function sidecarTarget(dir: string, endpoint: string): { dir: string; port: number } | { problem: TextRef } {
  if (!dir) return { problem: t('dirMissing') };
  if (!dir.startsWith('/')) return { problem: t('dirNotAbsolute', { dir }) };
  const url = URL.parse(endpoint);
  // URL 会省略显式的 HTTP 默认端口，托管仍要求地址写出端口。
  const port = Number(url?.port || (/:0*80\/?$/.test(endpoint) ? 80 : 0));
  if (url?.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !(port > 0) || url.pathname !== '/') {
    return { problem: t('badEndpoint', { endpoint }) };
  }
  return { dir, port };
}

/** 按 UTF-8 流式解码。超长行只留开头，截断或没有换行的末行只供记录。 */
function eachLine(stream: SpawnHandle['stdout'], fn: (line: string, complete: boolean) => void): void {
  if (!stream) return;
  const decoder = new TextDecoder();
  let buf = '';
  let truncated = false;
  const append = (part: string, end?: 'line' | 'stream') => {
    const room = LINE_MAX - buf.length;
    buf += part.slice(0, room);
    if (part.length > room) truncated = true;
    if (!end) return;
    const line = buf.trim();
    if (line) fn(line, end === 'line' && !truncated);
    buf = '';
    truncated = false;
  };
  stream.on('data', (chunk: Uint8Array) => {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', start)) {
      append(text.slice(start, i), 'line');
      start = i + 1;
    }
    append(text.slice(start));
  });
  stream.on('end', () => append(decoder.decode(), 'stream'));
}

function parseJson(line: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function superviseSidecar(o: SidecarOptions): Sidecar {
  const python = `${o.dir}/.venv-run/bin/python`;
  // -I：不读 PYTHON* 环境变量与用户目录的包，侧车不受宿主进程环境影响（脚本自己把所在目录加进 sys.path）
  const args = [
    '-I',
    '-u',
    `${o.dir}/laya_listener.py`,
    '--model-dir',
    `${o.dir}/models/current`,
    '--port',
    String(o.port),
    '--parent-pid',
    String(o.parentPid),
  ];

  let state: SidecarState = { kind: 'starting', since: Date.now(), restarts: 0 };
  /** 停侧车就是中止它：每次启动都带上这个 signal，process 服务按中止契约整组 SIGTERM、宽限后 SIGKILL，wait() 照常落定 */
  const stopping = new AbortController();
  let child: SpawnHandle | undefined;
  /** 当前子进程退出（含启动失败）时落定 */
  let exited: Promise<void> = Promise.resolve();
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restarts = 0;

  /** 首次启动：地址上已有侧车（系统服务、手动启动的）就不启动，再启动一个只会绑定端口失败。探测随停止中止 */
  async function boot(): Promise<void> {
    const taken = await o.probe(stopping.signal);
    if (stopping.signal.aborted) return;
    if (taken) {
      state = { kind: 'external' };
      o.log.warn(
        `[laya] 侧车端口 ${o.port} 上已有侧车在运行（系统服务或手动启动的），本插件不启动侧车进程，直接使用它；要改由本插件托管，` +
          '先停掉它（系统服务要卸载，直接结束进程会被系统重新启动），再重启 Aalis 或把 trigger 偏好切走再切回',
      );
      return;
    }
    o.log.info(`[laya] 正在启动侧车进程（${o.dir}，端口 ${o.port}），就绪前按后备判定只回点名`);
    spawn();
  }

  /** 意外退出（含没能启动侧车进程）：记下原因，隔一段时间重启；readyAt = 这次就绪的时刻，没就绪过为 undefined */
  function crashed(reason: TextRef, readyAt: number | undefined): void {
    child = undefined;
    if (stopping.signal.aborted) return;
    if (readyAt !== undefined && Date.now() - readyAt >= STABLE_MS) {
      restarts = 0;
    }
    restarts++;
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (restarts - 1), BACKOFF_MAX_MS);
    state = { kind: 'waiting', until: Date.now() + delay, reason, restarts };
    o.onExit(t('restartIn', { reason, seconds: delay / 1000 }), restarts === 1);
    // 重启不再探地址：旧进程刚退出，端口若被别的进程占着，侧车以绑定端口失败退出，照常退避重试
    restartTimer = setTimeout(() => {
      state = { kind: 'starting', since: Date.now(), restarts };
      o.log.debug(`[laya] 重启侧车（连续退出 ${restarts} 次）`);
      spawn();
    }, delay);
  }

  function spawn(): void {
    if (!o.process.present) {
      crashed(t('noProcess'), undefined);
      return;
    }
    let handle: SpawnHandle;
    try {
      // 只用 wait() 的退出码与信号，输出按行读：wait() 不必替常驻进程暂存输出
      handle = o.process.use.spawn(python, args, { cwd: o.dir, maxBuffer: 1, signal: stopping.signal });
    } catch (err) {
      crashed(t('spawnFailed', { error: textOf(err) }), undefined);
      return;
    }
    child = handle;
    let readyAt: number | undefined;
    let lastLine = '';
    let timedOut = false;
    const startTimer = setTimeout(() => {
      timedOut = true;
      child = undefined;
      handle.kill('SIGKILL');
    }, STARTUP_TIMEOUT_MS);

    // 侧车的标准错误是它的 log() 输出的 JSON 行（事件名、计数、耗时、错误码与异常类型名，不含消息内容），
    // 另有 faulthandler 的回溯（文件、行号与函数名）；标准输出只有一行就绪行
    eachLine(handle.stdout, (line, complete) => {
      const ev = complete ? parseJson(line) : undefined;
      if (ev?.ready !== true || state.kind !== 'starting' || child !== handle) {
        o.log.debug(`[laya] 侧车: ${line}`);
        return;
      }
      clearTimeout(startTimer);
      readyAt = Date.now();
      const after = state.restarts > 0 ? `，连续退出 ${state.restarts} 次后重启成功` : '';
      state = { kind: 'ready' };
      o.log.info(`[laya] 侧车就绪（版本 ${ev.version ?? '?'}，启动 ${ev.startup_s ?? '?'}s${after}）`);
    });
    eachLine(handle.stderr, line => {
      lastLine = line;
      o.log.debug(`[laya] 侧车: ${line}`);
    });

    exited = handle
      .wait()
      .then(
        r => {
          const meaning = r.code === null ? undefined : EXIT_CODES[r.code];
          const why = timedOut
            ? t('startupTimeout', { seconds: STARTUP_TIMEOUT_MS / 1000 })
            : r.signal
              ? t('killedBy', { signal: r.signal })
              : meaning
                ? t('exitCodeMeaning', { code: String(r.code), meaning })
                : t('exitCode', { code: String(r.code) });
          return lastLine ? t('exitedTail', { why, tail: lastLine.slice(0, TAIL_MAX) }) : t('exited', { why });
        },
        // 启动本身失败（如 python 不存在）：子进程的 error 事件让 wait() 拒绝
        (err: unknown) => t('spawnFailed', { error: textOf(err) }),
      )
      .then(reason => {
        clearTimeout(startTimer);
        crashed(reason, readyAt);
      });
  }

  void boot();

  return {
    get state() {
      return state;
    },
    async stop() {
      if (!stopping.signal.aborted) {
        stopping.abort();
        clearTimeout(restartTimer);
        state = { kind: 'stopped' };
        if (child) exited = exited.finally(() => o.log.info('[laya] 已停掉侧车'));
      }
      await exited;
    },
  };
}
