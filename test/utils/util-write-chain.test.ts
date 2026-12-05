import { describe, expect, it } from 'vitest';
import { createWriteChain } from '../../packages/util-write-chain/src/index.js';
import { deferred } from '../helpers/deferred.js';

/** 让排着的微任务都跑完 */
const settle = () => new Promise(resolve => setImmediate(resolve));

/**
 * 写链的替身：每次写记下开始时的状态（快照在开始写时取），写由用例逐次放行或拒绝；onError 收到的错误按次记下
 */
function harness(onError: (error: unknown) => void = () => {}) {
  const state = { value: 0 };
  const snapshots: number[] = [];
  const pending: Array<ReturnType<typeof deferred<void>>> = [];
  const errors: unknown[] = [];
  const chain = createWriteChain({
    write: () => {
      snapshots.push(state.value);
      const write = deferred();
      pending.push(write);
      return write.promise;
    },
    onError: error => {
      errors.push(error);
      onError(error);
    },
  });
  /** 放行第 n 次写（从 0 数） */
  const finish = async (n: number) => {
    pending[n]?.resolve();
    await settle();
  };
  return { state, snapshots, pending, errors, chain, finish };
}

describe('createWriteChain', () => {
  it('没有写在跑时当场开始写，快照取的是要写那一刻的状态', () => {
    const h = harness();
    h.state.value = 1;
    h.chain.request();
    expect(h.snapshots).toEqual([1]);
  });

  it('写在跑时不另开一次，前一次落定后才开始下一次', async () => {
    const h = harness();
    h.chain.request();
    h.chain.request();
    await settle();
    expect(h.snapshots).toHaveLength(1);
    await h.finish(0);
    expect(h.snapshots).toHaveLength(2);
  });

  it('写在跑时要的几次并成一次，那一次的快照取它开始时的状态', async () => {
    const h = harness();
    h.chain.request();
    h.state.value = 1;
    h.chain.request();
    h.state.value = 2;
    h.chain.request();
    await h.finish(0);
    await h.finish(1);
    expect(h.snapshots).toEqual([0, 2]);
  });

  it('一轮写完之后再要写：当场开始', async () => {
    const h = harness();
    h.chain.request();
    await h.finish(0);
    h.state.value = 1;
    h.chain.request();
    expect(h.snapshots).toEqual([0, 1]);
  });

  it('并成一次的那次写完之后再要写：当场开始', async () => {
    const h = harness();
    h.chain.request();
    h.chain.request();
    await h.finish(0);
    await h.finish(1);
    h.state.value = 3;
    h.chain.request();
    expect(h.snapshots).toEqual([0, 0, 3]);
  });

  it('flushed 等到此刻为止要过的写都落定，在跑的与排着的都等', async () => {
    const h = harness();
    h.chain.request();
    h.chain.request();
    let flushed = false;
    void h.chain.flushed().then(() => {
      flushed = true;
    });
    await h.finish(0);
    expect(flushed, '排着的那次还没写').toBe(false);
    await h.finish(1);
    expect(flushed).toBe(true);
  });

  it('flushed 不等调用之后才要的写', async () => {
    const h = harness();
    h.chain.request();
    let flushed = false;
    void h.chain.flushed().then(() => {
      flushed = true;
    });
    h.chain.request();
    await h.finish(0);
    expect(flushed).toBe(true);
  });

  it('没有要写的时 flushed 当即落定', async () => {
    const h = harness();
    await expect(h.chain.flushed()).resolves.toBeUndefined();
  });

  it('写失败交给 onError，之后的写照常，flushed 不抛', async () => {
    const h = harness();
    h.chain.request();
    h.chain.request();
    const failure = new Error('ENOSPC');
    h.pending[0].reject(failure);
    await settle();
    expect(h.errors).toEqual([failure]);
    await h.finish(1);
    expect(h.snapshots).toHaveLength(2);
    await expect(h.chain.flushed()).resolves.toBeUndefined();
  });

  it('取快照时抛错：request 不抛，错误交给 onError，之后照常写', async () => {
    const failure = new TypeError('Do not know how to serialize a BigInt');
    let throwing = true;
    const writes: string[] = [];
    const errors: unknown[] = [];
    const chain = createWriteChain({
      write: async () => {
        if (throwing) throw failure;
        writes.push('ok');
      },
      onError: error => errors.push(error),
    });
    expect(() => chain.request()).not.toThrow();
    await chain.flushed();
    expect(errors).toEqual([failure]);
    throwing = false;
    chain.request();
    await chain.flushed();
    expect(writes).toEqual(['ok']);
  });

  it('同步抛错的 write：request 不抛，写链不停在「在写」', async () => {
    let throwing = true;
    let writes = 0;
    const errors: unknown[] = [];
    const chain = createWriteChain({
      write: () => {
        if (throwing) throw new Error('sync');
        writes++;
        return Promise.resolve();
      },
      onError: error => errors.push(error),
    });
    expect(() => chain.request()).not.toThrow();
    await chain.flushed();
    throwing = false;
    chain.request();
    await chain.flushed();
    expect(errors).toHaveLength(1);
    expect(writes).toBe(1);
  });

  it('onError 自己抛错：之后的写照常，flushed 不抛', async () => {
    const h = harness(() => {
      throw new Error('日志挂了');
    });
    h.chain.request();
    h.chain.request();
    h.pending[0].reject(new Error('ENOSPC'));
    await settle();
    await h.finish(1);
    expect(h.snapshots).toHaveLength(2);
    await expect(h.chain.flushed()).resolves.toBeUndefined();
  });

  it('refuse 之后要写不再写，refused 为真', async () => {
    const h = harness();
    expect(h.chain.refused).toBe(false);
    h.chain.refuse();
    expect(h.chain.refused).toBe(true);
    h.chain.request();
    await settle();
    expect(h.snapshots).toEqual([]);
    await expect(h.chain.flushed()).resolves.toBeUndefined();
  });

  it('refuse 时排着还没开始的那次不写，在跑的照常写完', async () => {
    const h = harness();
    h.chain.request();
    h.chain.request();
    h.chain.refuse();
    let flushed = false;
    void h.chain.flushed().then(() => {
      flushed = true;
    });
    await settle();
    expect(flushed, '在跑的那次还没落定').toBe(false);
    await h.finish(0);
    expect(h.snapshots).toHaveLength(1);
    expect(flushed).toBe(true);
  });
});
