import { afterEach, describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';

// ════════════════════════════════════════════════════════════
// 进程服务的 env 是替换语义：给了就只用给的，不叠加在守护进程的环境上；不给时子进程继承守护进程的环境。
// ════════════════════════════════════════════════════════════

// execFile 不用 storage（仅 makeTempDir 用）；测试传空桩。
const proc = new LocalProcessService({} as unknown as StorageService);
const PRINT = ['-e', 'process.stdout.write(String(process.env.ZZ_DAEMON_ONLY))'];

afterEach(() => {
  delete process.env.ZZ_DAEMON_ONLY;
});

describe('LocalProcessService 的 env', () => {
  it('给了 env：子进程只拿到给的，守护进程独有的变量不在', async () => {
    process.env.ZZ_DAEMON_ONLY = '1';
    const { stdout } = await proc.execFile(process.execPath, PRINT, { env: { PATH: process.env.PATH } });
    expect(stdout).toBe('undefined');
  });

  it('没给 env：子进程继承守护进程的环境', async () => {
    process.env.ZZ_DAEMON_ONLY = '1';
    const { stdout } = await proc.execFile(process.execPath, PRINT);
    expect(stdout).toBe('1');
  });
});
