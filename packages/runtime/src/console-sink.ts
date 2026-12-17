import type { LogEntry, LogLevel } from '@aalis/schema-log';
import { Chalk, type ForegroundColorName } from 'chalk';
import { logHub } from './log-hub.js';

/**
 * Console sink —— 运行时层的 stdout 输出（按需染色）。
 *
 * 与 file-logger 对偶：日志器只产生 LogEntry（零 I/O 知识），染色 / 终端假设全在本宿主层。
 *
 * 染色检测顺序（命中即决定），按要写的那条流（stdout 或 stderr）判断：
 *   FORCE_COLOR=0 / FORCE_COLOR=false → 关闭
 *   FORCE_COLOR=其余值                → 开启
 *   NO_COLOR 非空                     → 关闭
 *   这条流是终端（isTTY === true）    → 开启
 *   其余（重定向到文件 / CI / journald / Docker -d） → 关闭
 *
 * 这样 `node dist/index.js > app.log` 文件里不会留 ANSI escape codes；只往重定向的 stderr 写时也不因 stdout 是终端而染色。
 */
function shouldColorize(stream: NodeJS.WriteStream): boolean {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) return force !== '0' && force !== 'false';
  if (process.env.NO_COLOR) return false;
  return Boolean(stream.isTTY);
}

const LEVEL_COLORS: Record<LogLevel, ForegroundColorName> = {
  debug: 'gray',
  info: 'cyan',
  warn: 'yellow',
  error: 'red',
};

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** 只用基本的几种前景色，它们在各种色深下的转义相同：染不染色由 shouldColorize 定，调色板固定用这一份 */
const palette = new Chalk({ level: 1 });

/**
 * 打到终端的文字里的控制字符写成 `\xNN`：日志的正文与来源、致命错误的原因都可以带着外面来的文字（聊天内容、会话标题），
 * 原样写出去，终端会把其中的转义序列照着执行（改窗口标题、移动光标改写前面的行、写剪贴板）。换行与制表符照原样，
 * 多行的堆栈照常显示
 */
export const visible = (text: string): string =>
  // 字符类取的是「控制字符里除了换行与制表符的」
  text.replace(/[^\P{Cc}\n\t]/gu, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

function formatEntry(entry: LogEntry, colorize: boolean): string {
  const paint = (name: ForegroundColorName, s: string) => (colorize ? palette[name](s) : s);
  // LogEntry.timestamp 是带时区偏移的本地时间（YYYY-MM-DDTHH:mm:ss.sss±HH:MM）；stdout 只看当前运行，
  // 取 HH:mm:ss.sss 部分即可，完整日期保留在 file/webui。
  const shortTs = entry.timestamp.slice(11, 23);
  const level = paint(LEVEL_COLORS[entry.level], entry.level.toUpperCase().padEnd(5));
  return `${paint('gray', shortTs)} ${level} ${paint('magenta', visible(entry.scope))} ${visible(entry.message)}`;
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
  // 写哪条流就按哪条流判断染不染色
  const [log, stream] = opts.target === 'stderr' ? [console.error, process.stderr] : [console.log, process.stdout];
  const colorize = shouldColorize(stream);
  const minPriority = LEVEL_PRIORITY[opts.minLevel ?? 'debug'];
  return {
    dispose: logHub.onEntry(entry => {
      if (LEVEL_PRIORITY[entry.level] >= minPriority) log(formatEntry(entry, colorize));
    }),
  };
}
