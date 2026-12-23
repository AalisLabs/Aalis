import { PassThrough } from 'node:stream';
import type { ExecResult, SpawnHandle } from '../../packages/api-process/src/index.js';

/** 替身进程句柄：以 wait 的返回落定，两路输出先从流里出来，与进程服务的一样 */
export function handleOf(wait: () => Promise<ExecResult>): SpawnHandle {
  const [stdout, stderr] = [new PassThrough(), new PassThrough()];
  return {
    pid: undefined,
    stdout,
    stderr,
    pipes: [],
    wait: async () => {
      const result = await wait();
      stdout.emit('data', Buffer.from(result.stdout));
      stderr.emit('data', Buffer.from(result.stderr));
      return result;
    },
    kill: () => false,
    unref: () => {},
  };
}
