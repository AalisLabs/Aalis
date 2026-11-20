import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inOrder, type Tails } from '../../packages/plugin-adapter-onebot/src/in-order.js';

// ════════════════════════════════════════════════════════════
// 按键排队交付：同一个键的各件，备从调用时就开始、各件同时做；交按调用的先后一件一件做。不同的键互不等待；
// 哪一步抛的错都只报一次、不拦后面的；没有在途的键不留记录。
// ════════════════════════════════════════════════════════════

/** 一个由用例放行的门 */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { open, opened };
}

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
    const slow = gate();
    const delivering = gate();
    inOrder(
      tails,
      'k',
      async () => {
        log.push('备1');
        await slow.opened;
        return async () => {
          log.push('交1');
          await delivering.opened;
          log.push('交完1');
        };
      },
      () => {},
    );
    inOrder(
      tails,
      'k',
      async () => {
        log.push('备2');
        return async () => void log.push('交2');
      },
      () => {},
    );
    await tick();
    expect(log).toEqual(['备1', '备2']);
    slow.open();
    await tick();
    expect(log).toEqual(['备1', '备2', '交1']);
    delivering.open();
    await Promise.all(tails.values());
    expect(log).toEqual(['备1', '备2', '交1', '交完1', '交2']);
  });

  it('不同的键互不等待', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    const slow = gate();
    inOrder(
      tails,
      'a',
      async () => {
        await slow.opened;
        return async () => void log.push('a');
      },
      () => {},
    );
    inOrder(
      tails,
      'b',
      async () => async () => void log.push('b'),
      () => {},
    );
    await tick();
    expect(log).toEqual(['b']);
    slow.open();
    await Promise.all(tails.values());
    expect(log).toEqual(['b', 'a']);
  });

  it('备抛错、交抛错：各报一次，后面的照常交；轮到之前就被拒的不成为没人接的拒绝', async () => {
    const tails: Tails = new Map();
    const log: string[] = [];
    const errors: unknown[] = [];
    const first = gate();
    inOrder(
      tails,
      'k',
      async () => {
        await first.opened;
        return async () => void log.push('1');
      },
      err => errors.push(err),
    );
    // 这一件备的时候马上被拒，这时还没轮到它
    inOrder(
      tails,
      'k',
      () => Promise.reject(new Error('备坏了')),
      err => errors.push(err),
    );
    inOrder(
      tails,
      'k',
      async () => () => Promise.reject(new Error('交坏了')),
      err => errors.push(err),
    );
    inOrder(
      tails,
      'k',
      async () => async () => void log.push('4'),
      err => errors.push(err),
    );
    await tick();
    await tick();
    expect(unhandled).toEqual([]);
    expect(errors).toEqual([]);
    first.open();
    await Promise.all(tails.values());
    expect(log).toEqual(['1', '4']);
    expect(errors.map(String)).toEqual(['Error: 备坏了', 'Error: 交坏了']);
    expect(unhandled).toEqual([]);
  });

  it('没有在途的键不留记录：一件交完时后面还排着的不摘，都交完才摘', async () => {
    const tails: Tails = new Map();
    const second = gate();
    inOrder(
      tails,
      'k',
      async () => async () => {},
      () => {},
    );
    inOrder(
      tails,
      'k',
      async () => {
        await second.opened;
        return async () => {};
      },
      () => {},
    );
    await tick();
    await tick();
    expect([...tails.keys()]).toEqual(['k']);
    second.open();
    await Promise.all(tails.values());
    await tick();
    expect(tails.size).toBe(0);
  });
});
