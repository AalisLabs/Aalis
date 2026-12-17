import { fileURLToPath } from 'node:url';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';

const ALIASES = fileURLToPath(new URL('./source-aliases.ts', import.meta.url));

/**
 * 本机的 process 服务（只用 execFile），起 node 时先载入 source-aliases：插件起的 node 子进程脚本从源码跑时，引的同仓包
 * （`@aalis/<包>`）同样走源码，与 vitest 跑宿主时一致；不经它时这些包按 package.json 的 main 指到构建产物
 */
export function sourceProcessService(): ProcessService {
  const local = new LocalProcessService({} as never);
  return {
    execFile: (cmd, args, opts) =>
      local.execFile(cmd, cmd === process.execPath ? ['--import', ALIASES, ...args] : args, opts),
  } as ProcessService;
}
