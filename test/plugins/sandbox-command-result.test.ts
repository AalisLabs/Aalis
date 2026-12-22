import { describe, expect, it } from 'vitest';
import type { ExecResult, SpawnHandle } from '../../packages/api-process/src/index.js';
import { commandResult } from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';

// ════════════════════════════════════════════════════════════
// 跑命令收结果的共用一步：stdout 与 stderr 各自超过上限字节时截断，末尾写明上限；恰好等于上限的原样给。
// 起了就关命令的标准输入，launch 里先写的照写完。中止、被信号结束、起命令前抛出的写法与没写输入的由 exec 的用例守着
// ════════════════════════════════════════════════════════════

const exited = (result: Partial<ExecResult>) =>
  ({
    stdout: null,
    stderr: null,
    wait: async () => ({ code: 0, signal: null, stdout: '', stderr: '', ...result }),
  }) as unknown as SpawnHandle;

describe('commandResult 的截断', () => {
  it('两路各自按字节算：超过上限的截到上限、写明，恰好等于上限的原样', async () => {
    const reply = JSON.parse(
      await commandResult(async () => exited({ stdout: '一二三', stderr: 'abcdef' }), { maxOutputSize: 6 }),
    );
    expect(reply).toEqual({ exitCode: 0, stdout: '一二\n...[输出截断，超过 6 字节]', stderr: 'abcdef' });
  });
});

describe('commandResult 的标准输入', () => {
  it.skipIf(process.platform === 'win32')('launch 里往标准输入写的照写完再关，命令读得到全部', async () => {
    const text = 'x'.repeat(1024 * 1024);
    const reply = JSON.parse(
      await commandResult(
        async () => {
          const child = new LocalProcessService({} as StorageService).spawn('/bin/sh', ['-c', 'wc -c | tr -d " "'], {
            signal: AbortSignal.timeout(3000),
          });
          child.stdin?.write(text);
          return child;
        },
        { maxOutputSize: 1024 },
      ),
    );
    expect(reply).toEqual({ exitCode: 0, stdout: `${text.length}\n`, stderr: '' });
  });
});
