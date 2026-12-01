import { describe, expect, it } from 'vitest';
// DisposableChain 不从包根导出（内部实现细节）；直接从源文件导入测试。
import { type CleanupReporter, DisposableChain } from '../../packages/core/src/kernel/disposable-chain.js';

const silent: CleanupReporter = { warn() {} };
/** 链交给宿主记着的异步清理 */
const held: Promise<void>[] = [];
const hold = (work: Promise<void>) => void held.push(work);

describe('DisposableChain', () => {
  it('逆序执行清理函数', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, hold);
    chain.push(() => order.push(1));
    chain.push(() => order.push(2));
    chain.push(() => order.push(3));
    await chain.disposeAsync();
    expect(order).toEqual([3, 2, 1]);
  });

  it('单个清理函数异常不中断其他（被 swallow）', async () => {
    const order: number[] = [];
    const warned: unknown[][] = [];
    const chain = new DisposableChain({ warn: (...args) => void warned.push(args) }, hold);
    chain.push(() => order.push(1));
    chain.push(() => {
      throw new Error('boom');
    });
    chain.push(() => order.push(3));
    await chain.disposeAsync();
    expect(order).toEqual([3, 1]);
    // 清理抛错要记一条 warn：它是资源泄漏最常见的成因，不能静音
    expect(warned).toHaveLength(1);
  });

  it('取走后再 push 立即执行，异步返回值交给宿主', async () => {
    const chain = new DisposableChain(silent, hold);
    await chain.disposeAsync();
    let ran = false;
    held.length = 0;
    chain.push(async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(held).toHaveLength(1);
  });

  it('重复 disposeAsync 无副作用', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, hold);
    chain.push(() => order.push(1));
    await chain.disposeAsync();
    await chain.disposeAsync();
    expect(order).toEqual([1]);
  });

  it('remove 精确移除登记项不执行', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, hold);
    const fn = () => order.push(99);
    chain.push(() => order.push(1));
    chain.push(fn);
    expect(chain.remove(fn)).toBe(true);
    await chain.disposeAsync();
    expect(order).toEqual([1]);
  });

  it('dispose 期间清理项移除同链的其他项：取走时在表里的项照旧各执行一次', async () => {
    // 激活关闭时，链上撤回登记的清理项会 remove 自己或别的项
    const order: number[] = [];
    const chain = new DisposableChain(silent, hold);
    const a = () => order.push(1);
    const b = () => order.push(2);
    chain.push(a);
    chain.push(b);
    // 最后入链的最先执行，它移除两个还没执行的项
    chain.push(() => {
      order.push(3);
      chain.remove(a);
      chain.remove(b);
    });
    await expect(chain.disposeAsync()).resolves.toBeUndefined();
    expect(order).toEqual([3, 2, 1]);
  });
});

describe('DisposableChain.disposeAsync', () => {
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

  it('异步项按逆序串行完成（后一项等前一项 settle）', async () => {
    const order: string[] = [];
    const chain = new DisposableChain(silent, hold);
    chain.push(async () => {
      order.push('a:start');
      await sleep(20);
      order.push('a:end');
    });
    chain.push(async () => {
      order.push('b:start');
      await sleep(5);
      order.push('b:end');
    });
    await chain.disposeAsync();
    // 逆序：b 先跑且完整结束后 a 才开始——串行而非并发
    expect(order).toEqual(['b:start', 'b:end', 'a:start', 'a:end']);
  });
});

describe('DisposableChain reporter 自身失败不中断清理', () => {
  const brokenSink = {
    warn: () => {
      throw new Error('sink broken');
    },
  };

  it('reporter 抛错：disposeAsync 下拒绝项之后的清理照常运行，promise 正常 resolve', async () => {
    const chain = new DisposableChain(brokenSink, hold);
    const order: number[] = [];
    chain.push(() => {
      order.push(1);
    });
    chain.push(async () => {
      throw new Error('boom');
    });
    chain.push(() => {
      order.push(3);
    });
    await expect(chain.disposeAsync()).resolves.toBeUndefined();
    expect(order).toEqual([3, 1]);
  });

  it('reporter 返回拒绝的 promise：不逃逸成 unhandledRejection', async () => {
    const asyncBrokenSink: CleanupReporter = { warn: () => Promise.reject(new Error('async sink broken')) };
    const chain = new DisposableChain(asyncBrokenSink, hold);
    const escaped: unknown[] = [];
    const onEscape = (err: unknown) => {
      escaped.push(err);
    };
    process.on('unhandledRejection', onEscape);
    try {
      chain.push(() => {
        throw new Error('boom');
      });
      await chain.disposeAsync();
      await new Promise(r => setTimeout(r, 10));
    } finally {
      process.off('unhandledRejection', onEscape);
    }
    expect(escaped).toEqual([]);
  });

  it('reporter 抛错：取走后迟到登记的异步拒绝上报不逃逸', async () => {
    const escaped: unknown[] = [];
    const onEscape = (err: unknown) => {
      escaped.push(err);
    };
    process.on('unhandledRejection', onEscape);
    try {
      const chain = new DisposableChain(brokenSink, hold);
      await chain.disposeAsync();
      chain.push(async () => {
        throw new Error('boom');
      });
      await new Promise(r => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onEscape);
    }
    expect(escaped).toEqual([]);
  });

  it('reporter 抛错：关闭后迟到登记的执行失败不抛给登记方', async () => {
    const chain = new DisposableChain(brokenSink, hold);
    await chain.disposeAsync();
    expect(() =>
      chain.push(() => {
        throw new Error('boom');
      }),
    ).not.toThrow();
  });
});
