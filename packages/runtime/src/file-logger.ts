import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { inspect } from 'node:util';
import { DefaultLogger, formatLocalIso, formatLogLine } from '@aalis/schema-log';
import { assertAbsolute } from './data-dir.js';
import { logHub } from './log-hub.js';

/** 启动时保留的上几轮日志份数：latest.1.log（上一轮）到 latest.5.log，更早的被挤掉。 */
const LOG_HISTORY_COUNT = 5;
/** 等排着的写完时，这么久一条都没写成就不再等 */
const STALLED_MS = 5000;

export interface FileLoggerHandle {
  /** 日志文件的绝对路径 */
  readonly path: string;
  /**
   * 等调用所在的这一段同步代码结束时已记下的写完（写不进去的，等到点出这种失败的那条也写过）；这之后才记的不等。
   * {@link STALLED_MS} 毫秒里一条都没写成的不再等：读写线程全被不返回的读写占着（断开的网络盘），进程照样要退得掉
   */
  flush(): Promise<void>;
  /**
   * 退订 LogHub，再等已排着的写完（一条都写不成的同 {@link flush}，不再等）—— 与 ConsoleSinkHandle.dispose 对称。
   * 调用之后记的不再写进来，写完了才兑现的，之后文件不再变。
   * 不退订则同进程二次 setupFileLogger 会叠加订阅，每条日志写多遍。
   */
  dispose(): Promise<void>;
}

/** 没人接的异常与拒绝可以是任何值 */
function printed(err: unknown): string {
  if (err instanceof Error) return String(err.stack || err.message);
  return typeof err === 'string' ? err : inspect(err);
}

/**
 * 把一条崩溃记录直接追加进日志文件，返回时已写完：不经日志中枢，也不经文件日志的写入队列；`scope` 是这一条的作用域。
 * 同步写，取号到写完之间没有别的追加插进来：接连的几条按先后排，seq 随文件位置递增。这个文件上装着文件日志的，调用方先放开它
 * （{@link FileLoggerHandle.dispose}）：队列是异步写的，不放开的话，这一条会插进写到一半的那一条里，或排到先记的前面
 */
export function appendCrashLog(label: string, err: unknown, logFile: string, scope: string): void {
  mkdirSync(dirname(logFile), { recursive: true });
  // 不经写入队列，不知道文件末尾是不是只写了半行：一律先写一个换行，多出的空行读的时候跳过
  const lineOf = (detail: string): string =>
    `\n${formatLogLine({
      seq: logHub.allocSeq(),
      timestamp: formatLocalIso(new Date()),
      level: 'error',
      scope,
      message: `${label}: ${detail}`,
    })}`;
  let line: string;
  try {
    line = lineOf(printed(err));
  } catch {
    // 打印它时执行的外来代码（属性访问器、自定义检查函数）抛错，或长得写不成一条：写一句占位，记录照样留下
    line = lineOf('(error value could not be printed)');
  }
  appendFileSync(logFile, line);
}

/** 第 n 份历史日志的路径，编号插在扩展名前：logs/latest.log → logs/latest.1.log。 */
function historyPath(logFile: string, n: number): string {
  const ext = extname(logFile);
  return `${logFile.slice(0, logFile.length - ext.length)}.${n}${ext}`;
}

/**
 * 各份日志后移一位：先删掉最旧的 latest.5.log（后移就出了保留的份数，中间缺号时也一样），再 latest.4.log → latest.5.log……
 * latest.log → latest.1.log。从旧往新挪，缺号跳过；某一步失败即停并抛出，此时除了本就该挤掉的最旧一份，没有文件被覆盖。
 */
async function rotateLogs(logFile: string): Promise<void> {
  await rm(historyPath(logFile, LOG_HISTORY_COUNT), { force: true });
  for (let n = LOG_HISTORY_COUNT; n >= 1; n--) {
    try {
      await rename(n === 1 ? logFile : historyPath(logFile, n - 1), historyPath(logFile, n));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/**
 * 装文件日志：先把上一轮的日志改名保留（见 rotateLogs），再清空 logFile，之后实时追加。
 * 轮转失败不拦启动：照旧覆盖写 logFile，并记一条告警写明原因。不接在原内容后面写：一个文件只装一轮，
 * seq 随文件位置单调递增（序号由日志中枢按进程发，不随文件从 0 起），webui 的历史分页以此为前提。清空写不成时以拒绝传出、不留订阅。
 * 之后某一条写不进去时记一条 error 点出来（经日志中枢进控制台与日志页），同一种失败只记一条。
 * `scope` 是它自己记的这两种日志的作用域。
 */
export async function setupFileLogger(logFile: string, scope: string): Promise<FileLoggerHandle> {
  assertAbsolute('Log file path', logFile);
  await mkdir(dirname(logFile), { recursive: true });
  let rotateError: string | undefined;
  try {
    await rotateLogs(logFile);
  } catch (err) {
    rotateError = err instanceof Error ? err.message : String(err);
  }
  // 清空是队列里的第一次写入，紧接着订阅：此后到的条目都排在清空之后写，等清空的这段时间里也不丢。
  // 每条只接住自己追加时的失败：清空失败时整串一直是拒绝，排在后面的一条也不写
  let queue: Promise<void> = writeFile(logFile, '');
  const logger = new DefaultLogger(scope, 'info', logHub);
  /** 已经点出过的失败（按错误码）：点出它的那条 error 也经日志中枢回到这里再写一次，同样失败时不再记 */
  const reported = new Set<string>();
  let appendFailed = false;
  /** 试过写的条数，写成没写成都算 */
  let tried = 0;
  const off = logHub.onEntry(entry => {
    const line = formatLogLine(entry);
    queue = queue.then(async () => {
      try {
        await appendFile(logFile, appendFailed ? `\n${line}` : line);
        appendFailed = false;
      } catch (err) {
        appendFailed = true;
        const kind = (err as NodeJS.ErrnoException).code ?? String(err);
        if (reported.has(kind)) return;
        reported.add(kind);
        logger.error(`日志文件 ${logFile} 写不进去（${kind}）：这期间的日志不在文件里。同样的失败不再提示`);
      } finally {
        tried++;
      }
    });
  });
  try {
    await queue;
  } catch (err) {
    off();
    // 清空失败、没装上：这次失败抛给调用方，排在后面的那串拒绝在这里接住，不另记
    queue.catch(() => {});
    throw err;
  }
  // 订阅之后再记：告警经 LogHub 同时进控制台与本文件。
  if (rotateError !== undefined) {
    logger.warn(`上一轮的日志没能改名保留（${rotateError}），本轮已覆盖写入 ${logFile}`);
  }

  /** 等此刻排着的写完，不追着此后才来的等 */
  const drained = async (): Promise<void> => {
    let last = tried;
    let timer: NodeJS.Timeout | undefined;
    const stalled = new Promise<void>(resolve => {
      timer = setInterval(() => {
        if (tried === last) resolve();
        last = tried;
      }, STALLED_MS);
    });
    await Promise.race([queue, stalled]);
    clearInterval(timer);
  };
  const flush = async (): Promise<void> => {
    // 先让出一拍：在订阅日志的回调里调的，调用之前记的日志可能还在中枢里等着分发，本同步段结束时才排进来
    await undefined;
    // 等的途中点出了新的一种写失败的，那条诊断是这时才排进来的，再等一轮
    let seen: number;
    do {
      seen = reported.size;
      await drained();
    } while (reported.size !== seen);
  };

  return {
    path: logFile,
    flush,
    dispose() {
      off();
      return drained();
    },
  };
}
