import { describe, expect, it, vi } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// save 串行链一旦 reject 就永久中毒：`.then(onFulfilled)` 在已 rejected 的链上只原样传递
// 拒因、不再调用回调，此后每次 save() 都是空转——连 clear() 也写不出去，只能人工删
// vectors.json。而写盘里的 JSON.stringify 曾在 try 之外：库涨到 V8 字符串上限时抛
// RangeError 正好命中这条路。本用例用 BigInt（JSON.stringify 对它抛 TypeError）在毫秒内
// 复现同一形状，不必造 5 亿字符。
// ════════════════════════════════════════════════════════════

function recordingStorage(): { storage: StorageService; writes: string[] } {
  const writes: string[] = [];
  const storage = {
    async writeFile(_uri: string, data: string | Uint8Array) {
      writes.push(typeof data === 'string' ? data : Buffer.from(data).toString());
    },
    async readFile() {
      throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
    },
  } as unknown as StorageService;
  return { storage, writes };
}

describe('flat 向量库：序列化失败不得毒死 save 链', () => {
  it('一次序列化失败后，链仍可用，后续 save 照常落盘', async () => {
    const { storage, writes } = recordingStorage();
    const store = new FlatVectorStore(storage, 'ws:/vectors.json');

    await store.add([1, 0], { tag: 'good' });
    await store.save();
    expect(writes.length, '前置：正常路径能写').toBe(1);

    // BigInt 无法被 JSON.stringify 序列化 —— 与库超过字符串上限时同一条失败路径
    await store.add([0, 1], { tag: 'bad', n: 1n as unknown as number });
    await expect(store.save()).rejects.toThrow('BigInt');
    expect(writes.length, '这一次确实没写出去').toBe(1);

    // 去掉坏条目后必须能恢复 —— 链中毒时这一步会静默失败（再也不写盘）
    expect(await store.deleteByFilter({ tag: 'bad' })).toBe(1);
    await store.save();
    expect(writes.length, '链中毒的话这里仍是 1：再也不会写盘').toBe(2);
    expect(JSON.parse(writes[1])).toHaveLength(1);
  });

  it('clear() 在一次序列化失败之后仍能把空库写出去', async () => {
    const { storage, writes } = recordingStorage();
    const store = new FlatVectorStore(storage, 'ws:/vectors.json');

    await store.add([1, 0], { n: 1n as unknown as number });
    await expect(store.save()).rejects.toThrow('BigInt');
    expect(writes.length).toBe(0);

    await store.clear();
    expect(writes.length, '用户唯一的自救手段不能也被堵死').toBe(1);
    expect(JSON.parse(writes[0])).toEqual([]);
  });
});

it.each([0, 1, 2, 3, 4, 5, 6])('写盘当场被拒，第二次保存晚 %i 个微任务来：两次都抛出原因', async ticks => {
  const { storage } = recordingStorage();
  storage.writeFile = async () => {
    throw new Error('写不进');
  };
  const store = new FlatVectorStore(storage, 'ws:/vectors.json');
  await store.add([1, 0], { tag: '甲' });
  const save = () => store.save().catch((err: Error) => err.message);
  const first = save();
  for (let i = 0; i < ticks; i++) await Promise.resolve();
  expect(await Promise.all([first, save()])).toEqual(['写不进', '写不进']);
});

it('写不进之后没有新加的：再保存一次照样写盘，写进了不再抛', async () => {
  const { storage, writes } = recordingStorage();
  const { writeFile } = storage;
  storage.writeFile = async () => {
    throw new Error('写不进');
  };
  const store = new FlatVectorStore(storage, 'ws:/vectors.json');
  await store.add([1, 0], { tag: '甲' });
  await expect(store.save()).rejects.toThrow('写不进');
  storage.writeFile = writeFile;
  await store.save();
  expect(writes).toHaveLength(1);
});

it('同时在等的几次保存各按自己等的那次写盘报：前一次写不进的抛出，随后写进了的不抛', async () => {
  const { storage } = recordingStorage();
  const writes: ReturnType<typeof deferred<void>>[] = [];
  storage.writeFile = () => {
    const write = deferred();
    writes.push(write);
    return write.promise;
  };
  const store = new FlatVectorStore(storage, 'ws:/vectors.json');
  await store.add([1, 0], { tag: '甲' });
  const first = store.save();
  const sameWrite = store.save();
  await store.add([0, 1], { tag: '乙' });
  const second = store.save();
  const outcomes = Promise.allSettled([first, sameWrite, second]);
  writes[0].reject(new Error('写不进'));
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  writes[1].resolve();
  expect((await outcomes).map(({ status }) => status)).toEqual(['rejected', 'rejected', 'fulfilled']);
  await expect(store.save(), '都存下之后没有要写的').resolves.toBeUndefined();
  expect(writes).toHaveLength(2);
});
