import { afterEach, describe, expect, it } from 'vitest';
import type { HistoryEntry, MemoryService } from '../../packages/api-memory/src/index.js';
import { type Message, WellKnownKinds } from '../../packages/schema-message/src/index.js';
import { fakeMongoMemory } from '../fixtures/fake-mongo.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';

// ════════════════════════════════════════════════════════════
// 拷贝用的读写，四家同一组用例：
// - listSessions 列出有消息（活跃或归档）的会话；清掉的、消息删光的不列。listMetadataNamespaces 列出有元数据的命名空间；
//   删光的不列。
// - readEntries 按完整历史的次序（同 getFullHistory）读，各带归档与否：时间戳晚于 after 的前 limit 条，最后一毫秒的整组都
//   带上；after 不给时从头读。按页尾的时间戳一页页读下去，拼起来就是完整历史。
// - appendEntries 按给的次序接在末尾，归档与否照给的：分几批写进空会话（批的边界落在同一毫秒的一组中间也一样），读回的与给的
//   逐条一样，取历史、数条数、完整历史与之一致，之后照常归档与追加。
// - commitMetadata 的 put 给了 updatedAt 时照它记（毫秒），没给时记此刻。
// ════════════════════════════════════════════════════════════

const user = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
const marker = (content: string, timestamp: number): Message => ({
  role: 'system',
  kind: WellKnownKinds.EventMarker,
  content,
  timestamp,
});

/**
 * 一段完整历史：同毫秒的几组里归档的与留下的交错（先留下、后归档的也有），夹着事件标记。按这个次序写进空会话之后读回的
 * 应当一样
 */
const ENTRIES: HistoryEntry[] = [
  { message: user('a1', 1000), archived: true },
  { message: user('a2', 1000), archived: true },
  { message: user('a3', 1000), archived: false },
  { message: user('a4', 1000), archived: true },
  { message: marker('分隔', 2000), archived: true },
  { message: user('b1', 3000), archived: false },
  { message: user('b2', 3000), archived: true },
  { message: user('c1', 4000), archived: true },
  { message: marker('回合', 4000), archived: false },
  { message: user('c3', 4000), archived: false },
  { message: user('d1', 5000), archived: false },
];

describe.each(MEMORY_BACKENDS)('%s：拷贝用的读写', (_name, open) => {
  let stop: () => Promise<void> = async () => {};
  afterEach(() => stop());

  async function fresh(): Promise<MemoryService> {
    const opened = await open();
    stop = opened.stop;
    return opened.mem;
  }

  /** 按页尾的时间戳一页页读完，交回各页 */
  async function pages(mem: MemoryService, sessionId: string, limit: number): Promise<HistoryEntry[][]> {
    const read: HistoryEntry[][] = [];
    for (let after: number | undefined; ; ) {
      const page = await mem.readEntries(sessionId, { after, limit });
      if (page.length === 0) return read;
      read.push(page);
      after = page[page.length - 1].message.timestamp;
    }
  }

  it('listSessions 列出有消息（活跃或归档）的会话；清掉的、消息删光的不列', async () => {
    const mem = await fresh();
    expect(await mem.listSessions()).toEqual([]);
    for (const s of ['a', 'b', 'c', 'd', 'user:Room-1']) {
      await mem.saveMessage(s, user(s, 1000));
      await mem.saveMessage(s, user(s, 2000));
    }
    await mem.archiveSpan('b', { count: 2, keep: [] });
    await mem.clearSession('c');
    await mem.deleteMessagesByTimestamps('d', [1000, 2000]);
    await mem.appendEntries('e', [{ message: user('e', 1000), archived: true }]);

    expect((await mem.listSessions()).toSorted()).toEqual(['a', 'b', 'e', 'user:Room-1']);
    await mem.clearAll();
    expect(await mem.listSessions()).toEqual([]);
  });

  it('listMetadataNamespaces 列出有元数据的命名空间；删光的不列', async () => {
    const mem = await fresh();
    expect(await mem.listMetadataNamespaces()).toEqual([]);
    await mem.saveMetadata('ns1', 'k', { v: 1 });
    await mem.commitMetadata([
      { op: 'put', namespace: 'user:Profile', key: 'k1', data: {} },
      { op: 'put', namespace: 'user:Profile', key: 'k2', data: {} },
      { op: 'put', namespace: 'user:Profile', key: 'k3', data: {} },
      { op: 'put', namespace: 'gone', key: 'k', data: {} },
    ]);
    await mem.deleteMetadata('gone', 'k');
    await mem.deleteMetadata('user:Profile', 'k1');

    expect((await mem.listMetadataNamespaces()).toSorted()).toEqual(['ns1', 'user:Profile']);
  });

  it('appendEntries 分几批写进空会话（边界落在同一毫秒的一组中间）：读回的与给的逐条一样，各种读法与之一致', async () => {
    const mem = await fresh();
    for (const [from, to] of [
      [0, 1],
      [1, 3],
      [3, 4],
      [4, 8],
      [8, 9],
      [9, 11],
    ]) {
      await mem.appendEntries('s', ENTRIES.slice(from, to));
    }
    await mem.appendEntries('s', []);
    const messages = ENTRIES.map(e => e.message);
    const active = ENTRIES.filter(e => !e.archived).map(e => e.message);

    expect(await mem.readEntries('s', { limit: 100 })).toEqual(ENTRIES);
    expect(await mem.getFullHistory('s', Infinity)).toEqual(messages);
    expect(await mem.getHistory('s', Infinity)).toEqual(active);
    expect(await mem.countHistory('s')).toBe(active.filter(m => m.kind === undefined).length);
    expect(await mem.getRecentMessagesAcrossSessions({ limit: 100, roles: ['user'] })).toEqual(
      active.filter(m => m.role === 'user').map(message => ({ sessionId: 's', message })),
    );

    // 之后照常归档与追加：最早的活跃一条（a3）归档，新的一条接在末尾
    expect(await mem.archiveSpan('s', { count: 1, keep: [] })).toBe(1);
    await mem.saveMessage('s', user('e1', 6000));
    expect(await mem.readEntries('s', { limit: 100 })).toEqual([
      ...ENTRIES.map((e, i) => (i === 2 ? { ...e, archived: true } : e)),
      { message: user('e1', 6000), archived: false },
    ]);
  });

  it('readEntries 按完整历史的次序、各带归档与否；按页尾的时间戳翻页，页尾带上那一毫秒的整组，拼起来就是完整历史', async () => {
    const mem = await fresh();
    // 经 saveMessage 与 archiveSpan 造出同样的一段：先全写进去，再归档前 8 条、留下 a3 与 b1
    for (const { message } of ENTRIES) await mem.saveMessage('s', message);
    await mem.saveMessage('other', user('别的会话', 1000));
    expect(await mem.archiveSpan('s', { count: 8, keep: [2, 5] })).toBe(6);
    const expected = ENTRIES;

    expect(await mem.readEntries('s', { limit: 100 })).toEqual(expected);
    expect((await mem.readEntries('s', { limit: 100 })).map(e => e.message)).toEqual(
      await mem.getFullHistory('s', Infinity),
    );
    for (let limit = 1; limit <= 12; limit++) {
      const read = await pages(mem, 's', limit);
      expect(read.flat(), `limit ${limit}`).toEqual(expected);
      for (const [i, page] of read.entries()) {
        // 不是最后一页的至少 limit 条；页尾那一毫秒的整组都在这一页
        if (i < read.length - 1) expect(page.length).toBeGreaterThanOrEqual(limit);
        const next = read[i + 1]?.[0];
        if (next) expect(next.message.timestamp).toBeGreaterThan(page[page.length - 1].message.timestamp ?? 0);
      }
    }
    expect((await pages(mem, 's', 3)).map(page => page.map(e => e.message.content))).toEqual([
      ['a1', 'a2', 'a3', 'a4'],
      ['分隔', 'b1', 'b2'],
      ['c1', '回合', 'c3'],
      ['d1'],
    ]);
    expect(await mem.readEntries('s', { after: 5000, limit: 1 })).toEqual([]);
    expect(await mem.readEntries('none', { limit: 1 })).toEqual([]);
  });

  it('getMessagesBySessionRange 按时间升序，同毫秒按写入序', async () => {
    const mem = await fresh();
    for (const [content, timestamp] of [
      ['一', 5],
      ['二', 5],
      ['三', 5],
      ['先', 1],
    ] as const)
      await mem.saveMessage('s', { role: 'user', content, timestamp });
    expect((await mem.getMessagesBySessionRange('s', 1, 5)).map(m => m.content)).toEqual(['先', '一', '二', '三']);
  });

  it('commitMetadata 的 put 给了 updatedAt 时照它记（毫秒），没给时记此刻；saveMetadata 记此刻', async () => {
    const mem = await fresh();
    const before = Date.now();
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'kept', data: { v: 1 }, updatedAt: 1764900000123 },
      { op: 'put', namespace: 'ns', key: 'zero', data: { v: 2 }, updatedAt: 0 },
      { op: 'put', namespace: 'ns', key: 'now', data: { v: 3 } },
    ]);
    await mem.saveMetadata('ns', 'saved', { v: 4 });

    const listed = new Map((await mem.listMetadata('ns')).map(e => [e.key, e]));
    expect(listed.get('kept')).toEqual({ key: 'kept', data: { v: 1 }, updatedAt: 1764900000123 });
    expect(listed.get('zero')).toEqual({ key: 'zero', data: { v: 2 }, updatedAt: 0 });
    for (const key of ['now', 'saved']) {
      const { updatedAt = 0 } = listed.get(key) ?? {};
      expect(updatedAt).toBeGreaterThanOrEqual(before);
      expect(updatedAt).toBeLessThanOrEqual(Date.now());
    }
  });

  it('覆盖写已有的一条时写入时间也换：给了 updatedAt 照它，saveMetadata 与没给的记此刻', async () => {
    const mem = await fresh();
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'given', data: { v: 1 }, updatedAt: 1000 },
      { op: 'put', namespace: 'ns', key: 'saved', data: { v: 1 }, updatedAt: 1000 },
      { op: 'put', namespace: 'ns', key: 'committed', data: { v: 1 }, updatedAt: 1000 },
    ]);
    const before = Date.now();
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'given', data: { v: 2 }, updatedAt: 1764900000123 },
      { op: 'put', namespace: 'ns', key: 'committed', data: { v: 2 } },
    ]);
    await mem.saveMetadata('ns', 'saved', { v: 2 });

    const listed = new Map((await mem.listMetadata('ns')).map(e => [e.key, e]));
    expect(listed.get('given')).toEqual({ key: 'given', data: { v: 2 }, updatedAt: 1764900000123 });
    for (const key of ['saved', 'committed']) {
      expect(listed.get(key)?.data).toEqual({ v: 2 });
      expect(listed.get(key)?.updatedAt).toBeGreaterThanOrEqual(before);
    }
  });
});

describe('sqlite：appendEntries 在一个事务里', () => {
  it('一批里有一条写不进（源里手改的行没有 role，库里 role 不许为空）时整批不生效', async () => {
    const [, open] = MEMORY_BACKENDS.find(([name]) => name === 'sqlite') ?? [];
    const mem = (await open?.())?.mem;
    if (!mem) throw new Error('没有 sqlite');
    const roleless = { content: '没有 role', timestamp: 2000 } as unknown as Message;
    await expect(
      mem.appendEntries('s', [
        { message: user('a', 1000), archived: false },
        { message: roleless, archived: false },
      ]),
    ).rejects.toThrow();
    expect(await mem.listSessions()).toEqual([]);
  });
});

describe('mongodb：库的归属记录不算元数据的命名空间', () => {
  it('aalis.data 命名空间（库归哪个数据目录）不列出', async () => {
    const { mem, metadata } = fakeMongoMemory();
    await metadata.insertOne({ namespace: 'aalis.data', key: 'owner', data: { dir: '/data', instance: 'm' } });
    expect(await mem.listMetadataNamespaces()).toEqual([]);
    await mem.saveMetadata('ns', 'k', {});
    expect(await mem.listMetadataNamespaces()).toEqual(['ns']);
  });
});
