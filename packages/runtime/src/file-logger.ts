import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { DefaultLogger, LogHub } from '@aalis/core';
import { formatLogLine } from '@aalis/schema-log';
import { assertAbsolute } from './data-dir.js';

/** 启动时保留的上几轮日志份数：latest.1.log（上一轮）到 latest.5.log，更早的被挤掉。 */
const LOG_HISTORY_COUNT = 5;

export interface FileLoggerHandle {
  /** 日志文件的绝对路径 */
  readonly path: string;
  flush(): Promise<void>;
  /**
   * 冲洗后退订 LogHub —— 与 ConsoleSinkHandle.dispose 对称。
   * 不退订则同进程二次 setupFileLogger 会叠加订阅，每条日志写多遍。
   */
  dispose(): Promise<void>;
}

function formatUnknownError(err: unknown): string {
  if (err instanceof Error) return err.stack || err.message;
  return typeof err === 'string' ? err : JSON.stringify(err);
}

/** 把一条崩溃记录直接追加进日志文件，不经日志中枢；`scope` 是这一条的作用域 */
export async function appendCrashLog(label: string, err: unknown, logFile: string, scope: string): Promise<void> {
  await mkdir(dirname(logFile), { recursive: true });
  await appendFile(
    logFile,
    formatLogLine({
      seq: LogHub.default.allocSeq(),
      timestamp: new Date().toISOString(),
      level: 'error',
      scope,
      message: `${label}: ${formatUnknownError(err)}`,
    }),
  );
}

/** 第 n 份历史日志的路径，编号插在扩展名前：logs/latest.log → logs/latest.1.log。 */
function historyPath(logFile: string, n: number): string {
  const ext = extname(logFile);
  return `${logFile.slice(0, logFile.length - ext.length)}.${n}${ext}`;
}

/**
 * 各份日志后移一位：latest.4.log → latest.5.log（原 latest.5.log 被覆盖）……latest.log → latest.1.log。
 * 从旧往新挪，缺号跳过；某一步失败即停并抛出，此时除了本就该挤掉的最旧一份，没有文件被覆盖。
 */
async function rotateLogs(logFile: string): Promise<void> {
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
 * seq 从 0 起随文件位置单调递增，webui 的历史分页与 CLI 的启动恢复都以此为前提。清空写不成时以拒绝传出、不留订阅。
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
  // 清空是队列里的第一次写入，紧接着订阅：此后到的条目都排在清空之后写，等清空的这段时间里也不丢
  let queue: Promise<void> = writeFile(logFile, '');
  const logger = new DefaultLogger(scope);
  /** 已经点出过的失败（按错误码）：点出它的那条 error 也经日志中枢回到这里再写一次，同样失败时不再记 */
  const reported = new Set<string>();
  /** 清空失败、没装上：排在清空后面的条目随之写不成，这次失败已经抛给调用方，不为它们另记 */
  let failed = false;
  const off = LogHub.default.onEntry(entry => {
    queue = queue
      .then(() => appendFile(logFile, formatLogLine(entry)))
      .catch((err: unknown) => {
        const kind = (err as NodeJS.ErrnoException).code ?? String(err);
        if (failed || reported.has(kind)) return;
        reported.add(kind);
        logger.error(`日志文件 ${logFile} 写不进去（${kind}）：这期间的日志不在文件里。同样的失败不再提示`);
      });
  });
  try {
    await queue;
  } catch (err) {
    failed = true;
    off();
    throw err;
  }
  // 订阅之后再记：告警经 LogHub 同时进控制台与本文件。
  if (rotateError !== undefined) {
    logger.warn(`上一轮的日志没能改名保留（${rotateError}），本轮已覆盖写入 ${logFile}`);
  }

  const flush = (): Promise<void> => queue;

  return {
    path: logFile,
    flush,
    async dispose() {
      await flush();
      off();
    },
  };
}
