import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { findBwrap, trial } from '../../packages/plugin-sandbox-os/src/linux.js';

/** 试跑一次；起不来时是原因 */
async function tryBwrap(): Promise<unknown> {
  const proc = new LocalProcessService({} as StorageService);
  try {
    const handle = await trial(proc, await findBwrap(), '/sys', ['true'], { signal: AbortSignal.timeout(10_000) });
    const { code, stderr } = (await handle?.wait()) ?? {};
    return code === 0 ? undefined : `${code} ${stderr}`;
  } catch (err) {
    return err;
  }
}
const failure = process.platform === 'linux' ? await tryBwrap() : undefined;
// 装了却起不来，在本机是系统不许，跳过；在线跑测试的机器上装它就是为了测，不许悄悄全跳过
if (failure !== undefined && process.env.CI) throw new Error(`bubblewrap 起不来：${failure}`);

/** 这台机器上 bubblewrap 跑得起来（装了，系统也许普通用户建隔离环境） */
export const bwrapRuns = process.platform === 'linux' && failure === undefined;

/** 这台机器上有能用的系统沙箱：macOS 的 sandbox-exec，或跑得起来的 bubblewrap */
export const osSandboxRuns = process.platform === 'darwin' || bwrapRuns;
