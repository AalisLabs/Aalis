import { describe, expect, it } from 'vitest';
import { Resources } from '../../packages/kernel/src/infrastructure/resources.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reporterTo } from '../helpers/report-to.js';

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function world(options: { afterCleanup?: () => void } = {}) {
  const warnings: unknown[][] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args) => void warnings.push(args),
    error: (...args) => void warnings.push(args),
    child: () => logger,
  };
  return {
    resources: new Resources('test', reporterTo(logger), {
      afterCut: () => undefined,
      afterCleanup: () => {},
      ...options,
    }),
    warnings,
  };
}

describe('Resources', () => {
  it('不依赖服务与激活：切断、撤回、逆序清理、收尾依次执行，单项取消各自生效', async () => {
    const calls: string[] = [];
    const { resources } = world({ afterCleanup: () => calls.push('after') });
    resources.onCut(() => calls.push('before'));
    const same = () => void calls.push('same');
    resources.onDispose(same);
    resources.onDispose(() => void calls.push('middle'));
    resources.onDispose(same)();
    resources.trackWithdrawal(() => calls.push('withdraw'), 'withdraw');
    await resources.close();
    expect(calls).toEqual(['before', 'withdraw', 'middle', 'same', 'after']);
  });

  it('登记回调里发起关闭：回调返回之后才拿到的撤回句柄，它的异步结果照样被等到', async () => {
    const { resources } = world();
    const cleanup = deferred();
    let closing!: Promise<void>;
    let withdrew = false;
    // 提供者同步的 register 回调：调用方在它返回之后才拿到 off
    const register = () => {
      resources.markClosing();
      closing = resources.close();
      return () => {
        withdrew = true;
        return cleanup.promise;
      };
    };
    const off = register();
    if (resources.disposed) resources.withdraw(off, 'late registration');
    let closed = false;
    const observed = closing.then(() => {
      closed = true;
    });
    await tick();
    expect(withdrew).toBe(true);
    expect(closed).toBe(false);
    cleanup.resolve();
    await observed;
    expect(closed).toBe(true);
  });

  it('前一项撤回落定时又交来的撤回一并等，拒绝就地隔离', async () => {
    const { resources, warnings } = world();
    const first = deferred();
    const second = deferred();
    resources.withdraw(
      () => first.promise.then(() => void resources.withdraw(() => second.promise, 'second')),
      'first',
    );
    let closed = false;
    const closing = resources.close().then(() => {
      closed = true;
    });
    first.resolve();
    await tick();
    expect(closed).toBe(false);
    second.reject(new Error('cleanup failed'));
    await closing;
    expect(warnings.flat().map(String).join(' ')).toContain('cleanup failed');
  });

  it('手动摘掉的撤回项不执行；关完之后才登记的清理就地执行', async () => {
    const { resources } = world();
    let withdrawn = 0;
    const off = resources.trackWithdrawal(() => withdrawn++, 'withdraw');
    resources.withdrawals.remove(off);
    await resources.close();
    expect(withdrawn).toBe(0);
    resources.onDispose(() => {
      withdrawn++;
    });
    expect(withdrawn).toBe(1);
  });

  it('关完之后才登记的异步清理被拒：拒绝被接住并按 label 点名（登记方拿不到这个返回值，没人接就成了进程的 unhandledRejection）', async () => {
    const { resources, warnings } = world();
    await resources.close();
    const late = new Error('late');
    resources.onDispose(async () => {
      throw late;
    }, 'y');
    await tick();
    expect(warnings.filter(args => args.includes(late)).map(args => String(args[0]))).toEqual([
      expect.stringContaining('[y]'),
    ]);
  });
});
