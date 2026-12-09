import { hostLogs } from '../../packages/api-host-logs/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { createHostLogs } from '../../packages/runtime/src/host-logs.js';
import { LogHub } from '../../packages/schema-log/src/index.js';

/**
 * 像 runtime 一样在根上提供 host-logs：实时接 `hub`（不给时没有实时日志），历史读 `file`
 * （测试事先写好，读之前没有要等的写入；不给时没有历史）。要在登记读日志的插件之前调用
 */
export function provideHostLogs(app: App, { hub = new LogHub(), file }: { hub?: LogHub; file?: string } = {}): void {
  const written = file === undefined ? undefined : { path: file, flush: async () => {} };
  app.bind({ provide }).provide.use(hostLogs, createHostLogs(hub, written, app.logger), { exclusive: true });
}
