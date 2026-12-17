import { createHostLogs } from '../../packages/core/src/host-logs.js';
import { type App, type HostLogs, hostLogs, type Logger, provide } from '../../packages/core/src/index.js';
import type { FileLoggerHandle } from '../../packages/runtime/src/file-logger.js';
import { readRecentFrom } from '../../packages/runtime/src/host-logs.js';
import { LogHub } from '../../packages/schema-log/src/index.js';

/** 像 runtime 一样组出读日志的服务：实时接 `hub`，历史读 `file` 这份文件日志（不给时没有历史） */
export function fileHostLogs(
  hub: LogHub,
  file: Pick<FileLoggerHandle, 'path' | 'flush'> | undefined,
  logger: Logger,
): HostLogs {
  return createHostLogs({ hub, readRecent: file && readRecentFrom(file) }, logger);
}

/**
 * 像 runtime 一样在根上提供 host-logs：实时接 `hub`（不给时没有实时日志），历史读 `file`
 * （测试事先写好，读之前没有要等的写入；不给时没有历史）。要在登记读日志的插件之前调用
 */
export function provideHostLogs(app: App, { hub = new LogHub(), file }: { hub?: LogHub; file?: string } = {}): void {
  const written = file === undefined ? undefined : { path: file, flush: async () => {} };
  app.bind({ provide }).provide.use(hostLogs, fileHostLogs(hub, written, app.logger), { exclusive: true });
}
