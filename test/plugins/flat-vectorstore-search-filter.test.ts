import { describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { FlatVectorStore } from '../../packages/plugin-vectorstore-flat/src/index.js';

// ════════════════════════════════════════════════════════════
// 检索带 filter：只在 metadata 各字段都等于给定值的向量里找最近邻（与 deleteByFilter 同一个匹配），没给或给空对象时在全部
// 向量里找。search 与 add 不碰存储，用空桩即可。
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
