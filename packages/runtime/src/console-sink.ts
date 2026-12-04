import { LogHub } from '@aalis/core';
import type { LogEntry, LogLevel } from '@aalis/schema-log';
import chalk from 'chalk';

/**
 * Console sink —— 运行时层的 stdout 输出（按需染色）。
 *
 * 与 file-logger 对偶：core 仅产生 LogEntry（零 I/O 知识），染色 / 终端假设全在本宿主层。
 * 所有 stdout 输出都从这里走；webui-only / 嵌入式部署不装本 sink 即无需 chalk。
 *
 * 染色检测顺序（命中即决定）：
 *   FORCE_COLOR=0 / FORCE_COLOR=false → 关闭
 *   FORCE_COLOR=其余值                → 开启
 *   NO_COLOR 非空                     → 关闭
 *   process.stdout.isTTY === true     → 开启
 *   其余（重定向到文件 / CI / journald / Docker -d） → 关闭
 *
 * 这样 `node dist/index.js > app.log` 文件里不会留 ANSI escape codes。
 */
function shouldColorize(): boolean {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === '0' || force === 'false') return false;
    return true;
  }
  if (process.env.NO_COLOR) return false;
  return Boolean(process.stdout.isTTY);
}

const IDENTITY = (s: string) => s;
const COLORIZE = shouldColorize();

const LEVEL_COLORS: Record<LogLevel, (s: string) => string> = COLORIZE
  ? {
      debug: chalk.gray,
      info: chalk.cyan,
      warn: chalk.yellow,
      error: chalk.red,
    }
  : {
      debug: IDENTITY,
      info: IDENTITY,
      warn: IDENTITY,
      error: IDENTITY,
    };

const dim = COLORIZE ? chalk.gray : IDENTITY;
const accent = COLORIZE ? chalk.magenta : IDENTITY;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function formatEntry(entry: LogEntry): string {
  const colorFn = LEVEL_COLORS[entry.level];
  // LogEntry.timestamp 是完整 ISO（YYYY-MM-DDTHH:mm:ss.sssZ）；stdout 只看当前运行，
  // 取 HH:mm:ss.sss 部分即可（与原有显示一致），完整日期保留在 file/webui。
  const shortTs = entry.timestamp.slice(11, 23);
  const prefix = `${dim(shortTs)} ${colorFn(entry.level.toUpperCase().padEnd(5))} ${accent(entry.scope)}`;
  return `${prefix} ${entry.message}`;
}

export interface ConsoleSinkHandle {
  dispose(): void;
}

/**
 * 安装 console sink：订阅 LogEntry，按需染色写到 stdout（或 stderr）。
 *
 * `minLevel` 缺省 debug（全量）。`consoleSink: false` 的宿主传 `warn`，让加载器拒载
 * 「另一份 @aalis/core」的插件与「装了没反应」仍打到 stderr，info/debug 保持安静。
 */
export function installConsoleSink(
  opts: { target?: 'stdout' | 'stderr'; minLevel?: LogLevel } = {},
): ConsoleSinkHandle {
  const log = opts.target === 'stderr' ? console.error : console.log;
  const minPriority = LEVEL_PRIORITY[opts.minLevel ?? 'debug'];
  return {
    dispose: LogHub.default.onEntry(entry => {
      if (LEVEL_PRIORITY[entry.level] >= minPriority) log(formatEntry(entry));
    }),
  };
}
