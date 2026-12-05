import { describe, expect, it } from 'vitest';
import type { ExecResult, SpawnHandle } from '../../packages/api-process/src/index.js';
import { commandResult } from '../../packages/api-sandbox/src/index.js';

// ════════════════════════════════════════════════════════════
// 跑命令收结果的共用一步：stdout 与 stderr 各自超过上限字节时截断，末尾写明上限；恰好等于上限的原样给。
// 中止、被信号结束与起命令前抛出的写法由 exec 的用例守着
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
