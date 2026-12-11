import { describe, expect, it } from 'vitest';
// DisposableChain 不从包根导出（内部实现细节）；直接从源文件导入测试。
import { type CleanupReporter, DisposableChain } from '../../packages/kernel/src/infrastructure/disposable-chain.js';

const silent: CleanupReporter = { warn() {} };
/** 链取走之后才登记、交给使用方的清理 */
const handed: Array<[fn: () => unknown, label?: string]> = [];
const late = (fn: () => unknown, label?: string) => void handed.push([fn, label]);

describe('DisposableChain', () => {
  it('逆序执行清理函数', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, late);
    chain.push(() => order.push(1));
    chain.push(() => order.push(2));
    chain.push(() => order.push(3));
    await chain.disposeAsync();
    expect(order).toEqual([3, 2, 1]);
  });

  it('单个清理函数异常不中断其他（被 swallow）', async () => {
    const order: number[] = [];
    const warned: unknown[][] = [];
    const chain = new DisposableChain({ warn: (...args) => void warned.push(args) }, late);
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

  it('取走后再 push：链不收也不执行，连同 label 交给使用方', async () => {
    const chain = new DisposableChain(silent, late);
    await chain.disposeAsync();
    handed.length = 0;
    let ran = false;
    const fn = () => {
      ran = true;
    };
    chain.push(fn, 'late');
    expect([handed, ran, chain.labels()]).toEqual([[[fn, 'late']], false, []]);
  });

  it('没给 label 的清理被拒：告警按它在链里的位置点名', async () => {
    const messages: string[] = [];
    const chain = new DisposableChain({ warn: message => void messages.push(message) }, late);
    chain.push(() => {});
    chain.push(async () => {
      throw new Error('unnamed');
    });
    await chain.disposeAsync();
    expect(messages).toEqual(['DisposableChain: dispose 抛出，已忽略 [#1]:']);
  });

  it('重复 disposeAsync 无副作用', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, late);
    chain.push(() => order.push(1));
    await chain.disposeAsync();
    await chain.disposeAsync();
    expect(order).toEqual([1]);
  });

  it('remove 精确移除登记项不执行', async () => {
    const order: number[] = [];
    const chain = new DisposableChain(silent, late);
    const fn = () => order.push(99);
    chain.push(() => order.push(1));
    chain.push(fn);
    chain.remove(fn);
    await chain.disposeAsync();
    expect(order).toEqual([1]);
  });

  it('dispose 期间清理项移除同链的其他项：取走时在表里的项照旧各执行一次', async () => {
    // 激活关闭时，链上撤回登记的清理项会 remove 自己或别的项
    const order: number[] = [];
    const chain = new DisposableChain(silent, late);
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
    const chain = new DisposableChain(silent, late);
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
