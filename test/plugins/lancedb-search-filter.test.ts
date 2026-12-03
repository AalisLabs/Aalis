import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LanceDBVectorStore } from '../../packages/plugin-vectorstore-lancedb/src/index.js';

// ════════════════════════════════════════════════════════════
// 检索带 filter：只在 metadata 各字段都等于给定值的向量里找最近邻，谓词与 deleteByFilter 同一个写法。默认先筛后找：别的会话的
// 向量更近时，交回的仍是匹配的那几条（后筛会是空的）。库建在本用例自己的临时目录下，用完删掉。
// ════════════════════════════════════════════════════════════

const QUERY = [1, 0, 0, 0];
const dirs: string[] = [];
const stores: LanceDBVectorStore[] = [];

async function openStore(): Promise<LanceDBVectorStore> {
  const dir = mkdtempSync(join(tmpdir(), 'lancedb-search-filter-'));
  dirs.push(dir);
  const store = new LanceDBVectorStore(dir, 'vectors', 0, 60);
  await store.init();
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ids = (hits: { metadata: Record<string, unknown> }[]) => hits.map(h => h.metadata.id);

describe('LanceDBVectorStore 检索带 filter', () => {
  it('先筛后找：100 条别的会话的更近，交回的仍是本会话的两条，按分数降序', async () => {
    const store = await openStore();
    for (let i = 0; i < 100; i++) await store.add([1, 0.01 * i, 0, 0], { sessionId: `other:${i}`, id: `别的${i}` });
    await store.add([1, 2, 0, 0], { sessionId: 'own', id: '本会话远' });
    await store.add([1, 1, 0, 0], { sessionId: 'own', id: '本会话近' });
    const hits = await store.search(QUERY, 2, { sessionId: 'own' });
    expect(ids(hits)).toEqual(['本会话近', '本会话远']);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('值带单引号、百分号、下划线时只配上相等的那一个', async () => {
    const store = await openStore();
    await store.add([1, 0, 0, 0], { sessionId: "a'bXc_d", id: '百分号处不同' });
    await store.add([1, 0.1, 0, 0], { sessionId: "a'b%cXd", id: '下划线处不同' });
    await store.add([1, 0.2, 0, 0], { sessionId: "a'b%c_d", id: '相等' });
    expect(ids(await store.search(QUERY, 10, { sessionId: "a'b%c_d" }))).toEqual(['相等']);
  });

  it('表里没有匹配的：交回空数组，不抛错', async () => {
    const store = await openStore();
    await store.add([1, 0, 0, 0], { sessionId: 'own', id: '本会话' });
    expect(await store.search(QUERY, 2, { sessionId: 'nobody' })).toEqual([]);
  });
});
