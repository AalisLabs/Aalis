import type { LogEntry, LogLevel } from '@aalis/schema-log';
import chalk, { type ChalkInstance, chalkStderr, type ForegroundColorName } from 'chalk';
import { logHub } from './log-hub.js';

/**
 * Console sink —— 运行时层的 stdout 输出（按需染色）。
 *
 * 与 file-logger 对偶：日志器只产生 LogEntry（零 I/O 知识），染色 / 终端假设全在本宿主层。
 * 所有 stdout 输出都从这里走；webui-only / 嵌入式部署不装本 sink 即无需 chalk。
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

/** `color` 是按要写的那条流定色深的 chalk，不染色时不给 */
function formatEntry(entry: LogEntry, color: ChalkInstance | undefined): string {
  const paint = (name: ForegroundColorName, s: string) => (color ? color[name](s) : s);
  // LogEntry.timestamp 是完整 ISO（YYYY-MM-DDTHH:mm:ss.sssZ）；stdout 只看当前运行，
  // 取 HH:mm:ss.sss 部分即可（与原有显示一致），完整日期保留在 file/webui。
  const shortTs = entry.timestamp.slice(11, 23);
  const level = paint(LEVEL_COLORS[entry.level], entry.level.toUpperCase().padEnd(5));
  return `${paint('gray', shortTs)} ${level} ${paint('magenta', entry.scope)} ${entry.message}`;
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
  // 写哪条流就按哪条流判断染不染色、定色深：chalkStderr 按 stderr，chalk 按 stdout
  const [log, stream, palette] =
    opts.target === 'stderr' ? [console.error, process.stderr, chalkStderr] : [console.log, process.stdout, chalk];
  const color = shouldColorize(stream) ? palette : undefined;
  const minPriority = LEVEL_PRIORITY[opts.minLevel ?? 'debug'];
  return {
    dispose: logHub.onEntry(entry => {
      if (LEVEL_PRIORITY[entry.level] >= minPriority) log(formatEntry(entry, color));
    }),
  };
}
