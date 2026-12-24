import { describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';

// ════════════════════════════════════════════════════════════
// 检索带 filter：只在 metadata 各字段都等于给定值（给一组时等于其中之一）的向量里找最近邻（与 list、deleteByFilter 同一个匹配），
// 没给或给空对象时在全部向量里找。这几个操作不碰存储，用空桩即可。
// ════════════════════════════════════════════════════════════

const stubStorage = {} as unknown as StorageService;
const QUERY = [1, 0, 0];

/** 100 条别的会话的、与查询更近的向量，与本会话的两条（较远的在后） */
async function crowded(): Promise<FlatVectorStore> {
  const store = new FlatVectorStore(stubStorage, 'data:/x.json');
  for (let i = 0; i < 100; i++) await store.add([1, 0.01 * i, 0], { sessionId: `other:${i}`, id: `别的${i}` });
  await store.add([1, 2, 0], { sessionId: 'own', id: '本会话远' });
  await store.add([1, 1, 0], { sessionId: 'own', id: '本会话近' });
  return store;
}

const ids = (hits: { metadata: Record<string, unknown> }[]) => hits.map(h => h.metadata.id);

describe('FlatVectorStore 检索带 filter', () => {
  it('只在匹配的向量里找：别的会话的更近，交回的仍是本会话的两条，按分数降序', async () => {
    const store = await crowded();
    const hits = await store.search(QUERY, 2, { sessionId: 'own' });
    expect(ids(hits)).toEqual(['本会话近', '本会话远']);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('两个字段都相等的才算', async () => {
    const store = new FlatVectorStore(stubStorage, 'data:/x.json');
    await store.add([1, 0, 0], { sessionId: 's', role: 'assistant', id: '同会话她的' });
    await store.add([1, 0.1, 0], { sessionId: 't', role: 'user', id: '别的会话对方的' });
    await store.add([1, 0.2, 0], { sessionId: 's', role: 'user', id: '同会话对方的' });
    expect(ids(await store.search(QUERY, 10, { sessionId: 's', role: 'user' }))).toEqual(['同会话对方的']);
  });

  it('一个字段给一组值：等于其中之一的都算，合在一起按分数排；空的一组配不上任何一条。按条件删除同样', async () => {
    const store = await crowded();
    const some = { sessionId: ['own', 'other:7', 'nobody'] };
    expect(ids(await store.search(QUERY, 10, some))).toEqual(['别的7', '本会话近', '本会话远']);
    expect(await store.search(QUERY, 10, { sessionId: [] })).toEqual([]);
    expect(await store.deleteByFilter({ sessionId: [] })).toBe(0);
    expect(await store.deleteByFilter(some)).toBe(3);
    expect(await store.search(QUERY, 10, some)).toEqual([]);
    expect(await store.size()).toBe(99);
  });

  it('空对象与没给相同：在全部向量里找', async () => {
    const store = await crowded();
    expect(ids(await store.search(QUERY, 3, {}))).toEqual(ids(await store.search(QUERY, 3)));
    expect(ids(await store.search(QUERY, 3))).toEqual(['别的0', '别的1', '别的2']);
  });

  it('没有匹配的：交回空数组', async () => {
    const store = await crowded();
    expect(await store.search(QUERY, 2, { sessionId: 'nobody' })).toEqual([]);
  });
});

describe('FlatVectorStore 按条件列出 metadata', () => {
  it('只列匹配的，不带向量与分数；没有匹配的交回空数组，空对象列出全部', async () => {
    const store = new FlatVectorStore(stubStorage, 'data:/x.json');
    expect(await store.list({ sessionId: 's' })).toEqual([]);
    const rows = [
      { sessionId: 's', timestamp: 1, id: '甲' },
      { sessionId: 's', timestamp: 2, id: '乙' },
      { sessionId: 't', timestamp: 1, id: '丙' },
    ];
    for (const metadata of rows) await store.add([1, 0, 0], metadata);
    expect(await store.list({ sessionId: 's', timestamp: 1 })).toEqual([rows[0]]);
    expect(await store.list({ timestamp: [1, 3] })).toEqual([rows[0], rows[2]]);
    expect(await store.list({ sessionId: 'nobody' })).toEqual([]);
    expect(await store.list({})).toEqual(rows);
  });
});
