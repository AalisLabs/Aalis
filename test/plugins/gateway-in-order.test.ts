import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inOrder, type Tails } from '../../packages/api-gateway/src/index.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 按键排队交付：同一个键的各件，备从调用时就开始、各件同时做；交按调用的先后一件一件做。不同的键互不等待；
// 哪一步抛的错都以这一件交回的 Promise 拒绝、不拦后面的；没有在途的键不留记录。
// ════════════════════════════════════════════════════════════

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

let unhandled: unknown[];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

describe('按键排队交付', () => {
  it('同一个键：备同时开始；后一件备得快也要等前一件交完才交，交的先后是调用的先后', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    const slow = deferred();
    const delivering = deferred();
    inOrder(tails, 'k', async () => {
      log.push('备1');
      await slow.promise;
      return async () => {
        log.push('交1');
        await delivering.promise;
        log.push('交完1');
      };
    });
    inOrder(tails, 'k', async () => {
      log.push('备2');
      return async () => void log.push('交2');
    });
    await tick();
    expect(log).toEqual(['备1', '备2']);
    slow.resolve();
    await tick();
    expect(log).toEqual(['备1', '备2', '交1']);
    delivering.resolve();
    await Promise.all(tails.values());
    expect(log).toEqual(['备1', '备2', '交1', '交完1', '交2']);
  });

  it('准备同步抛错时交回拒绝的 Promise，同键下一件仍能交付', async () => {
    const tails: Tails = new Map();
    const failed = inOrder(tails, 'r', () => {
      throw new Error('准备失败');
    });
    await expect(failed).rejects.toThrow('准备失败');
    await expect(inOrder(tails, 'r', async () => async () => '乙')).resolves.toBe('乙');
  });

  it('准备立即开始，准备中同步收到的同键下一件排在这一件之后', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    let second: Promise<void> | undefined;
    const first = inOrder(tails, 'r', async () => {
      second = inOrder(tails, 'r', async () => async () => void log.push('乙'));
      return async () => void log.push('甲');
    });
    expect(second).toBeDefined();
    await Promise.all([first, second]);
    expect(log).toEqual(['甲', '乙']);
  });

  it('不同的键互不等待', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    const slow = deferred();
    inOrder(tails, 'a', async () => {
      await slow.promise;
      return async () => void log.push('a');
    });
    inOrder(tails, 'b', async () => async () => void log.push('b'));
    await tick();
    expect(log).toEqual(['b']);
    slow.resolve();
    await Promise.all(tails.values());
    expect(log).toEqual(['b', 'a']);
  });

  it('备抛错、交抛错：各报一次，后面的照常交；轮到之前就被拒的不成为没人接的拒绝', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    const errors: unknown[] = [];
    const first = deferred();
    inOrder(tails, 'k', async () => {
      await first.promise;
      return async () => void log.push('1');
    }).catch(err => errors.push(err));
    // 这一件备的时候马上被拒，这时还没轮到它
    inOrder(tails, 'k', () => Promise.reject(new Error('备坏了'))).catch(err => errors.push(err));
    inOrder(tails, 'k', async () => () => Promise.reject(new Error('交坏了'))).catch(err => errors.push(err));
    inOrder(tails, 'k', async () => async () => void log.push('4')).catch(err => errors.push(err));
    await tick();
    await tick();
    expect(unhandled).toEqual([]);
    expect(errors).toEqual([]);
    first.resolve();
    await Promise.all(tails.values());
    expect(log).toEqual(['1', '4']);
    expect(errors.map(String)).toEqual(['Error: 备坏了', 'Error: 交坏了']);
    expect(unhandled).toEqual([]);
  });

  it('没有在途的键不留记录：一件交完时后面还排着的不摘，都交完才摘', async () => {
    const tails: Tails = new Map();
    const second = deferred();
    inOrder(tails, 'k', async () => async () => {});
    inOrder(tails, 'k', async () => {
      await second.promise;
      return async () => {};
    });
    await tick();
    await tick();
    expect([...tails.keys()]).toEqual(['k']);
    second.resolve();
    await Promise.all(tails.values());
    await tick();
    expect(tails.size).toBe(0);
  });
});
