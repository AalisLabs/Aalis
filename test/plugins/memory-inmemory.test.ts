import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { medianTime } from '../helpers/median-time.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 每个用例一份干净的 App：装上 in-memory 后端，取出它提供的 memory 服务 */
async function boot(): Promise<{ app: App; mem: MemoryService }> {
  const app = new App({ logger: silentLogger() });
  await app.plugins.register(memoryInMemory);
  if (app.plugins.getPlugin(memoryInMemory.name)?.state !== 'active') {
    throw new Error('plugin-memory-inmemory 未激活');
  }
  const mem = app.bind({ services }).services.use.get(memory);
  if (!mem) throw new Error('memory 服务未就绪');
  return { app, mem };
}

const msg = (role: Message['role'], content: string, ts?: number): Message => ({
  role,
  content,
  timestamp: ts,
});

let app: App;
let mem: MemoryService;
beforeEach(async () => {
  ({ app, mem } = await boot());
});
afterEach(() => app.stop());

describe('plugin-memory-inmemory', () => {
  it('saveMessage + getHistory', async () => {
    await mem.saveMessage('s1', msg('user', 'hello'));
    await mem.saveMessage('s1', msg('assistant', 'hi'));
    const h = await mem.getHistory('s1');
    expect(h).toHaveLength(2);
    expect(h[0].content).toBe('hello');
    expect(h[1].role).toBe('assistant');
  });

  it('按时间排（同毫秒按写入序）：时间戳更早、写得更晚的插到它的位置上，读、按位置归档与完整历史都按这个次序', async () => {
    await mem.saveMessage('s', msg('user', 'c', 30));
    await mem.saveMessage('s', msg('user', 'a', 10));
    await mem.saveMessage('s', msg('user', 'b1', 20));
    await mem.saveMessage('s', msg('user', 'b2', 20));
    expect((await mem.getHistory('s', 100)).map(m => m.content)).toEqual(['a', 'b1', 'b2', 'c']);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect((await mem.getHistory('s', 100)).map(m => m.content)).toEqual(['b1', 'b2', 'c']);
    expect((await mem.getFullHistory('s', 100)).map(m => m.content)).toEqual(['a', 'b1', 'b2', 'c']);
  });

  it('跨会话取最近消息时，同毫秒按写入先后截取和返回', async () => {
    await mem.saveMessage('a', msg('user', '先', 1));
    await mem.saveMessage('b', msg('user', '中', 1));
    await mem.appendEntries('a', [{ archived: false, message: msg('assistant', '后', 1) }]);
    const recent = async (limit: number) =>
      (await mem.getRecentMessagesAcrossSessions({ limit })).map(r => r.message.content);
    expect(await recent(1)).toEqual(['后']);
    expect(await recent(2)).toEqual(['中', '后']);
    expect(await recent(3)).toEqual(['先', '中', '后']);
  });

  it('每写一条就取最新一条，四倍轮数的累计耗时不超过八倍', async () => {
    async function run(n: number) {
      await mem.clearSession('s');
      const start = performance.now();
      for (let i = 1; i <= n; i++) {
        await mem.saveMessage('s', msg('user', '消息', i));
        const recent = await mem.getHistory('s', 1);
        if (recent.length !== 1 || recent[0].timestamp !== i) throw new Error('最新一条查询结果不符');
      }
      return performance.now() - start;
    }
    const size = 4000;
    const small = await medianTime(() => run(size));
    expect(await medianTime(() => run(4 * size))).toBeLessThanOrEqual(8 * small);
  });

  it('getHistory limit 取尾部', async () => {
    for (let i = 0; i < 10; i++) await mem.saveMessage('s', msg('user', `m${i}`));
    const h = await mem.getHistory('s', 3);
    expect(h.map(m => m.content)).toEqual(['m7', 'm8', 'm9']);
  });

  it('clearSession 清空指定 session 但不影响其他', async () => {
    await mem.saveMessage('a', msg('user', 'aaa'));
    await mem.saveMessage('b', msg('user', 'bbb'));
    await mem.clearSession('a');
    expect(await mem.getHistory('a')).toEqual([]);
    expect(await mem.getHistory('b')).toHaveLength(1);
  });

  it('saveMessage 自动填充 timestamp', async () => {
    const before = Date.now();
    await mem.saveMessage('s', { role: 'user', content: 'no-ts' });
    const after = Date.now();
    const [m] = await mem.getHistory('s');
    expect(m.timestamp).toBeGreaterThanOrEqual(before);
    expect(m.timestamp).toBeLessThanOrEqual(after);
  });

  it('getMessagesBySessionRange 按时间过滤 + role', async () => {
    await mem.saveMessage('s', msg('user', 'a', 1000));
    await mem.saveMessage('s', msg('assistant', 'b', 2000));
    await mem.saveMessage('s', msg('user', 'c', 3000));
    const all = await mem.getMessagesBySessionRange('s', 1500, 3500);
    expect(all.map(m => m.content)).toEqual(['b', 'c']);
    const onlyUser = await mem.getMessagesBySessionRange('s', 0, 4000, ['user']);
    expect(onlyUser.map(m => m.content)).toEqual(['a', 'c']);
  });

  it('metadata 存取', async () => {
    await mem.saveMetadata('ns', 'k1', { foo: 1 });
    await mem.saveMetadata('ns', 'k2', { bar: 2 });
    expect(await mem.getMetadata('ns', 'k1')).toEqual({ foo: 1 });
    const list = await mem.listMetadata('ns');
    expect(list).toHaveLength(2);
    await mem.deleteMetadata('ns', 'k1');
    expect(await mem.getMetadata('ns', 'k1')).toBeUndefined();
  });

  it('原文替换为原文计零条，正文保持不变', async () => {
    await mem.saveMessage('s', msg('user', '原文'));
    expect(await mem.updateMessageContent('s', '原文', '原文')).toBe(0);
    expect((await mem.getHistory('s'))[0].content).toBe('原文');
  });

  it('updateMessageContent 替换内容', async () => {
    await mem.saveMessage('s', msg('user', 'hello world'));
    await mem.saveMessage('s', msg('user', 'world peace'));
    const n = await mem.updateMessageContent('s', 'world', 'WORLD');
    expect(n).toBe(2);
    const h = await mem.getHistory('s');
    expect(h[0].content).toBe('hello WORLD');
  });

  it('deleteMessagesByTimestamps 精确删除', async () => {
    await mem.saveMessage('s', msg('user', 'a', 100));
    await mem.saveMessage('s', msg('user', 'b', 200));
    await mem.saveMessage('s', msg('user', 'c', 300));
    const n = await mem.deleteMessagesByTimestamps('s', [200]);
    expect(n).toBe(1);
    expect((await mem.getHistory('s')).map(m => m.content)).toEqual(['a', 'c']);
  });

  it('clearAll 清空所有', async () => {
    await mem.saveMessage('a', msg('user', 'x'));
    await mem.saveMessage('b', msg('user', 'y'));
    await mem.clearAll();
    expect(await mem.getHistory('a')).toEqual([]);
    expect(await mem.getHistory('b')).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════
// metadata 面的两条契约变更
//   ① listMetadata 返回 updatedAt —— 三家后端本来都存着这一列却从不返回，于是
//      「按时间清理」在契约上不可能做到（onebot 合并转发原文因此只增不减）。
//   ② commitMetadata 原子提交 —— 要的是原子性不是速度（实测 500 条只快 1.1×）。
//      没有它时 session-manager 的刷盘中途抛错就停在半新半旧，且 dirty 已置 false 不重试。
// ════════════════════════════════════════════════════════════

describe('plugin-memory-inmemory: metadata 契约', () => {
  it('listMetadata 带出 updatedAt，且写入后会推进', async () => {
    const before = Date.now();
    await mem.saveMetadata('ns', 'k1', { v: 1 });
    const [e1] = await mem.listMetadata('ns');
    expect(e1.key).toBe('k1');
    expect(e1.data).toEqual({ v: 1 });
    expect(e1.updatedAt).toBeGreaterThanOrEqual(before);

    await new Promise(r => setTimeout(r, 2));
    await mem.saveMetadata('ns', 'k1', { v: 2 });
    const [e2] = await mem.listMetadata('ns');
    expect(e2.updatedAt, '覆盖写要刷新时间戳').toBeGreaterThan(e1.updatedAt);
  });

  it('commitMetadata：put 与 del 一批提交', async () => {
    await mem.saveMetadata('ns', 'old', { keep: false });
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'a', data: { n: 1 } },
      { op: 'put', namespace: 'ns', key: 'b', data: { n: 2 } },
      { op: 'del', namespace: 'ns', key: 'old' },
    ]);
    const keys = (await mem.listMetadata('ns')).map(e => e.key).sort();
    expect(keys).toEqual(['a', 'b']);
    expect(await mem.getMetadata('ns', 'a')).toEqual({ n: 1 });
  });

  it('commitMetadata：空数组是 no-op，删不存在的 key 不报错', async () => {
    await mem.commitMetadata([]);
    await mem.commitMetadata([{ op: 'del', namespace: 'ns', key: '不存在' }]);
    expect(await mem.listMetadata('ns')).toEqual([]);
  });

  it('commitMetadata 可跨 namespace', async () => {
    await mem.commitMetadata([
      { op: 'put', namespace: 'n1', key: 'k', data: { a: 1 } },
      { op: 'put', namespace: 'n2', key: 'k', data: { b: 2 } },
    ]);
    expect(await mem.getMetadata('n1', 'k')).toEqual({ a: 1 });
    expect(await mem.getMetadata('n2', 'k')).toEqual({ b: 2 });
  });
});

describe('plugin-memory-inmemory: 消息与元数据的存取', () => {
  it('存的是深拷贝：事后改原对象不污染存储', async () => {
    const src: Record<string, unknown> = { v: 'original' };
    await mem.saveMetadata('ns', 'k', src);
    src.v = 'mutated';
    (src as { injected?: boolean }).injected = true;
    expect(await mem.getMetadata('ns', 'k')).toEqual({ v: 'original' });
  });

  it('读回来的也是拷贝：改它不污染存储', async () => {
    await mem.saveMetadata('ns', 'k', { v: 'original' });
    const got = (await mem.getMetadata('ns', 'k')) as Record<string, unknown>;
    got.v = 'mutated';
    expect(await mem.getMetadata('ns', 'k')).toEqual({ v: 'original' });
  });

  it('commitMetadata 不撕裂：并发读看不到批的中间态', async () => {
    const ops = Array.from({ length: 5 }, (_, i) => ({
      op: 'put' as const,
      namespace: 'tear',
      key: `k${i}`,
      data: { i },
    }));
    const inflight = mem.commitMetadata(ops); // 故意不 await
    const during = await mem.listMetadata('tear');
    await inflight;
    // 判据是「不撕裂」：0（还没开始）或 5（已整批落完）都对，1~4 才是中间态。
    // 现在批体内无 await，整批在 promise 让出之前就落完，所以实际观察到 5。
    expect([0, 5], `并发读采到 ${during.length} 条 —— 撕裂了`).toContain(during.length);
    expect((await mem.listMetadata('tear')).length).toBe(5);
  });

  it('不可序列化的载荷整批不生效（与 sqlite/mongodb 一致）', async () => {
    await mem.saveMetadata('ns', 'pre', { keep: true });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(
      mem.commitMetadata([
        { op: 'put', namespace: 'ns', key: 'a', data: { ok: 1 } },
        { op: 'put', namespace: 'ns', key: 'b', data: circular },
        { op: 'del', namespace: 'ns', key: 'pre' },
      ]),
    ).rejects.toThrow();
    // 一条都不该生效：pre 还在、a 没进去
    expect((await mem.listMetadata('ns')).map(e => e.key)).toEqual(['pre']);
  });

  it('listMetadata 按 key 升序', async () => {
    for (const k of ['c', 'a', 'b']) await mem.saveMetadata('ord', k, { k });
    expect((await mem.listMetadata('ord')).map(e => e.key)).toEqual(['a', 'b', 'c']);
  });

  it('listMetadataKeys 只列本命名空间的键，按 key 升序；命名空间不存在时为空', async () => {
    for (const k of ['c', 'a', 'b']) await mem.saveMetadata('ord', k, { k });
    await mem.saveMetadata('other', 'x', {});
    expect(await mem.listMetadataKeys('ord')).toEqual(['a', 'b', 'c']);
    expect(await mem.listMetadataKeys('none')).toEqual([]);
  });
});
