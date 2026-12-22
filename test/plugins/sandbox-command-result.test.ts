import { describe, expect, it } from 'vitest';
import type { ExecResult, SpawnHandle } from '../../packages/api-process/src/index.js';
import { commandResult } from '../../packages/api-sandbox/src/index.js';

// ════════════════════════════════════════════════════════════
// 跑命令收结果的共用一步：stdout 与 stderr 各自超过上限字节时截断，末尾写明上限；恰好等于上限的原样给。
// 还没起就中止的写明没有执行。中止在跑的、被信号结束、起命令前抛出的写法由 exec 的用例守着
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

describe('commandResult 还没起命令就中止', () => {
  const failed = async (error: (signal: AbortSignal) => unknown) => {
    const ac = new AbortController();
    ac.abort();
    const launch = () => Promise.reject(error(ac.signal));
    return JSON.parse(await commandResult(launch, { signal: ac.signal, maxOutputSize: 6 }));
  };

  it('等判定时中止：照判定回的原因写，工具撤回登记与回合停下分得开', async () => {
    const reason = '工具 zz 已撤回登记（所属插件停用或重载），未执行';
    expect(await failed(() => new Error(reason))).toEqual({ aborted: true, message: reason, exitCode: -1 });
  });

  it('起进程时中止：抛出的是信号的原因，写明没有执行', async () => {
    expect(await failed(signal => signal.reason)).toEqual({
      aborted: true,
      message: '命令已中止，未执行',
      exitCode: -1,
    });
  });
});
