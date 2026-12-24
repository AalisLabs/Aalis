import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LanceDBVectorStore } from '../../packages/plugin-vectorstore-lancedb/src/index.js';

// ════════════════════════════════════════════════════════════
// 检索带 filter：只在 metadata 各字段都等于给定值（给一组时等于其中之一）的向量里找最近邻，谓词与 list、deleteByFilter 同一个写法。默认先筛后找：别的会话的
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

  it('一个字段给一组值：等于其中之一的都算，合在一起按分数排；空的一组配不上任何一条。按条件删除同样', async () => {
    const store = await openStore();
    const odd = `带'引号"、反斜杠\\与逗号,}的`;
    // 正文里带着像字段的字，不算这一条的字段
    await store.add([1, 0, 0, 0], { id: '别的', sessionId: 'x', content: '"sessionId":"own"' });
    await store.add([1, 0.1, 0, 0], { id: '写法特别的', timestamp: 1751, sessionId: odd });
    await store.add([1, 0.2, 0, 0], { id: '本会话', sessionId: 'own', timestamp: 17510 });
    await store.add([1, 0.3, 0, 0], { id: '没有这一项' });
    const some = { sessionId: [odd, 'own', 'nobody'] };
    expect(ids(await store.search(QUERY, 10, some))).toEqual(['写法特别的', '本会话']);
    expect(ids(await store.search(QUERY, 10, { timestamp: [1751, 5] }))).toEqual(['写法特别的']);
    expect(ids(await store.search(QUERY, 10, { ...some, timestamp: 17510 }))).toEqual(['本会话']);
    expect(await store.search(QUERY, 10, { sessionId: [] })).toEqual([]);
    expect(await store.deleteByFilter({ sessionId: [] })).toBe(0);
    expect(await store.deleteByFilter(some)).toBe(2);
    expect(ids(await store.search(QUERY, 10))).toEqual(['别的', '没有这一项']);
  });

  it('表里没有匹配的：交回空数组，不抛错', async () => {
    const store = await openStore();
    await store.add([1, 0, 0, 0], { sessionId: 'own', id: '本会话' });
    expect(await store.search(QUERY, 2, { sessionId: 'nobody' })).toEqual([]);
  });
});

describe('LanceDBVectorStore 按条件列出 metadata', () => {
  it('只列匹配的，不带向量与分数；没有匹配的与还没有表时交回空数组，空对象列出全部', async () => {
    const store = await openStore();
    expect(await store.list({ sessionId: 's' })).toEqual([]);
    const rows: Record<string, unknown>[] = [
      { sessionId: 's', timestamp: 1751, id: '甲', mentions: ['20001'] },
      { sessionId: 's', timestamp: 17510, id: '乙' },
      ...Array.from({ length: 30 }, (_, i) => ({ sessionId: 't', timestamp: 1751 + i, id: `别的${i}` })),
    ];
    for (const metadata of rows) await store.add([1, 0, 0, 0], metadata);
    const listed = async (filter: Record<string, unknown>) => new Set(await store.list(filter));
    expect(await listed({ sessionId: 's', timestamp: 1751 })).toEqual(new Set([rows[0]]));
    expect(await listed({ timestamp: [1751, 3] })).toEqual(new Set([rows[0], rows[2]]));
    expect(await listed({ sessionId: 'nobody' })).toEqual(new Set());
    expect(await listed({})).toEqual(new Set(rows));
  });
});
