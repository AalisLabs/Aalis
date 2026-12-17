import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  copyMemory,
  type HistoryEntry,
  type MemoryService,
  type MetadataEntry,
} from '../../packages/api-memory/src/index.js';
import { type Message, WellKnownKinds } from '../../packages/schema-message/src/index.js';
import { openFilesMemory } from '../fixtures/files-memory.js';
import { MEMORY_BACKENDS, type OpenMemory } from '../fixtures/memory-backends.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';

// ════════════════════════════════════════════════════════════
// copyMemory 把一家记忆的全部内容拷到另一家，四家两两之间（12 个有向对）同一个函数：
// - 目标要是空的（没有会话、没有命名空间），不空就不拷，交回目标里有多少。
// - 先数源（会话、消息、其中归档的、命名空间、元数据条数），再拷，拷完两边各读一遍比对：会话逐条比消息与归档与否，命名空间
//   逐个比 data 与 updatedAt。不一样时点名第一处不一样的会话或命名空间；拷贝途中源有新写入的，比对报不一样。
// - 拷过去再拷回来，与原样一样。读不出的元数据拷不了，计入 unreadable。
// - 途中每 10 秒经 logger 写一条进度。
// ════════════════════════════════════════════════════════════

const msg = (content: string | null, timestamp: number, extra: Partial<Message> = {}): Message => ({
  role: 'user',
  content,
  timestamp,
  ...extra,
});

/**
 * 种子：会话 a 有各字段（连同不存的字段）、null 正文、多字节文字、同毫秒的几条与事件标记，归档前 7 条、留下其中两条（同毫秒组里
 * 先留下、后归档的也有）；会话 webui:Room-1 全归档；会话 c 没有归档。三个命名空间的元数据，写入时间各不相同（含 0 与此刻）
 */
async function seed(mem: MemoryService): Promise<void> {
  const a: Message[] = [
    msg('第一条😀', 1000, { name: '名字', metadata: { platform: 'webui', nested: { list: [1, 'a', null] } } }),
    msg('同毫秒的第二条', 1000),
    {
      role: 'assistant',
      content: null,
      reasoningContent: '想一想',
      toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{"city":"占位"}' } }],
      segments: [{ type: 'tool_call', name: 'weather', args: { city: '占位' }, callId: 'call-1' }],
      timestamp: 1000,
    },
    { role: 'tool', content: '晴', toolCallId: 'call-1', name: 'weather', timestamp: 2000 },
    {
      role: 'user',
      content: '带图',
      timestamp: 2000,
      images: ['data:image/png;base64,AAAA'],
      audios: ['data:audio/wav;base64,AAAA'],
      replay: { format: 'f', data: { signed: 1 } },
    } as Message,
    { role: 'system', kind: WellKnownKinds.EventMarker, content: '分隔', timestamp: 3000 },
    msg('', 3000, { kind: 'poke' }),
    msg('留下的', 4000),
    msg('最后一条', 5000),
  ];
  for (const m of a) await mem.saveMessage('a', m);
  expect(await mem.archiveSpan('a', { count: 7, keep: [1, 4] })).toBe(5);
  for (const [i, text] of ['甲', '乙', '丙'].entries()) await mem.saveMessage('webui:Room-1', msg(text, 1000 + i));
  await mem.archiveSpan('webui:Room-1', { count: 3, keep: [] });
  for (const [i, text] of ['c1', 'c2'].entries()) await mem.saveMessage('c', msg(text, 6000 + i));

  await mem.commitMetadata([
    { op: 'put', namespace: 'summary', key: 'a', data: { text: '摘要', at: 1 }, updatedAt: 1764900000123 },
    { op: 'put', namespace: 'summary', key: 'c', data: {}, updatedAt: 0 },
    { op: 'put', namespace: 'user:Profile', key: 'onebot:u1', data: { facts: ['喜欢猫'] }, updatedAt: 1764900000456 },
  ]);
  await mem.saveMetadata('vector', 'model', { id: 'm', dims: 3, list: [0.5, -1, 2] });
}

/** 种子的条数 */
const SEEDED = { sessions: 3, messages: 14, archived: 8, namespaces: 3, metadata: 4 };

/** 一家的全部内容：会话按 id 排、完整历史连同归档与否，命名空间按名排、条目按键排 */
async function dump(mem: MemoryService) {
  const sessions: Array<[string, HistoryEntry[]]> = [];
  for (const id of (await mem.listSessions()).sort()) sessions.push([id, await mem.readEntries(id, { limit: 1000 })]);
  const namespaces: Array<[string, MetadataEntry[]]> = [];
  for (const ns of (await mem.listMetadataNamespaces()).sort()) {
    namespaces.push([ns, (await mem.listMetadata(ns)).sort((x, y) => (x.key < y.key ? -1 : 1))]);
  }
  return { sessions, namespaces };
}

const quiet = { info() {} };
const backend = (name: string): OpenMemory => {
  const found = MEMORY_BACKENDS.find(([n]) => n === name);
  if (!found) throw new Error(`没有 ${name}`);
  return found[1];
};

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of stops.splice(0)) await stop();
});

async function open(name: string): Promise<MemoryService> {
  const { mem, stop } = await backend(name)();
  stops.push(stop);
  return mem;
}

const PAIRS = MEMORY_BACKENDS.flatMap(([from]) =>
  MEMORY_BACKENDS.filter(([to]) => to !== from).map(([to]) => [from, to] as const),
);

describe('copyMemory：四家两两之间', () => {
  it('12 个有向对', () => expect(PAIRS).toHaveLength(12));

  it.each(PAIRS)('%s → %s：拷过去逐条一样，再拷回一家新的，与原样一样', async (from, to) => {
    const source = await open(from);
    await seed(source);
    const original = await dump(source);
    expect(original.sessions.map(([id]) => id)).toEqual(['a', 'c', 'webui:Room-1']);

    const target = await open(to);
    // 一页 3 条：同毫秒的一组跨在页的边界上
    const there = await copyMemory(source, target, { logger: quiet, pageSize: 3 });
    expect(there).toEqual({ copied: true, source: SEEDED, unreadable: 0 });
    expect(await dump(target)).toEqual(original);

    const back = await open(from);
    expect(await copyMemory(target, back, { logger: quiet, pageSize: 3 })).toEqual({
      copied: true,
      source: SEEDED,
      unreadable: 0,
    });
    expect(await dump(back)).toEqual(original);
  });
});

type Ops = Parameters<MemoryService['commitMetadata']>[0];
/** 写进目标时改一处：消息改给 appendEntries 的，元数据改给 commitMetadata 的 */
const entries = (inner: MemoryService, edit: (sessionId: string, page: readonly HistoryEntry[]) => HistoryEntry[]) => ({
  appendEntries: (sessionId: string, page: readonly HistoryEntry[]) =>
    inner.appendEntries(sessionId, edit(sessionId, page)),
});
const metadata = (inner: MemoryService, edit: (ops: Ops) => Ops) => ({
  commitMetadata: (ops: Ops) => inner.commitMetadata(edit(ops)),
});
const ALTERATIONS: Array<
  [string, (inner: MemoryService) => Partial<Record<keyof MemoryService, unknown>>, Record<string, string>]
> = [
  [
    '一条消息的正文与给的不同',
    inner =>
      entries(inner, (_, page) =>
        page.map(e => (e.message.content === 'c2' ? { ...e, message: { ...e.message, content: 'C2' } } : e)),
      ),
    { session: 'c' },
  ],
  [
    '一条归档的写成没归档',
    inner => entries(inner, (_, page) => page.map(e => (e.message.content === '乙' ? { ...e, archived: false } : e))),
    { session: 'webui:Room-1' },
  ],
  [
    '多一条消息',
    inner =>
      entries(inner, (sessionId, page) =>
        sessionId === 'c' ? [...page, { message: msg('多的', 7000), archived: false }] : [...page],
      ),
    { session: 'c' },
  ],
  ['少一个会话', inner => entries(inner, (sessionId, page) => (sessionId === 'c' ? [] : [...page])), { session: 'c' }],
  [
    '多一个会话',
    inner => ({
      appendEntries: async (sessionId: string, page: readonly HistoryEntry[]) => {
        await inner.appendEntries(sessionId, page);
        if (sessionId === 'a') await inner.appendEntries('b', page);
      },
    }),
    { session: 'b' },
  ],
  [
    '一条元数据的写入时间与给的不同',
    inner =>
      metadata(inner, ops => ops.map(op => (op.op === 'put' && op.key === 'onebot:u1' ? { ...op, updatedAt: 1 } : op))),
    { namespace: 'user:Profile' },
  ],
  [
    '一条元数据的数组多一个元素',
    inner =>
      metadata(inner, ops =>
        ops.map(op =>
          op.op === 'put' && op.key === 'model' ? { ...op, data: { ...op.data, list: [0.5, -1, 2, 3] } } : op,
        ),
      ),
    { namespace: 'vector' },
  ],
  [
    '一条元数据的 data 多一个键',
    inner =>
      metadata(inner, ops =>
        ops.map(op => (op.op === 'put' && op.key === 'model' ? { ...op, data: { ...op.data, extra: 1 } } : op)),
      ),
    { namespace: 'vector' },
  ],
  [
    '多一条元数据',
    inner =>
      metadata(inner, ops =>
        ops.some(op => op.namespace === 'summary')
          ? [...ops, { op: 'put', namespace: 'summary', key: 'z', data: {} }]
          : ops,
      ),
    { namespace: 'summary' },
  ],
  [
    '多一个命名空间',
    inner => metadata(inner, ops => [...ops, { op: 'put', namespace: 'extra', key: 'k', data: {} }]),
    { namespace: 'extra' },
  ],
];

describe.each(MEMORY_BACKENDS)('copyMemory：拷进 %s', (name, openTarget) => {
  async function target(): Promise<MemoryService> {
    const { mem, stop } = await openTarget();
    stops.push(stop);
    return mem;
  }

  it('目标有会话或有元数据时不拷，交回目标里有多少，目标不动', async () => {
    const source = await open('inmemory');
    await seed(source);

    const withSession = await target();
    await withSession.saveMessage('x', msg('已有', 1));
    await withSession.archiveSpan('x', { count: 1, keep: [] });
    expect(await copyMemory(source, withSession, { logger: quiet })).toEqual({
      copied: false,
      target: { sessions: 1, namespaces: 0 },
    });
    expect(await withSession.listSessions()).toEqual(['x']);
    expect(await withSession.listMetadataNamespaces()).toEqual([]);

    const withMetadata = await target();
    await withMetadata.saveMetadata('n1', 'k', {});
    await withMetadata.saveMetadata('n2', 'k', {});
    expect(await copyMemory(source, withMetadata, { logger: quiet })).toEqual({
      copied: false,
      target: { sessions: 0, namespaces: 2 },
    });
    expect(await withMetadata.listSessions()).toEqual([]);
  });

  it('空的源：什么都不拷，两边一样', async () => {
    expect(await copyMemory(await open('sqlite'), await target(), { logger: quiet })).toEqual({
      copied: true,
      source: { sessions: 0, messages: 0, archived: 0, namespaces: 0, metadata: 0 },
      unreadable: 0,
    });
  });

  it.each(ALTERATIONS)(`比对抓得到不一样：${name} 写下的%s时，点名那一处`, async (_label, alter, mismatch) => {
    const source = await open('sqlite');
    await seed(source);
    const inner = await target();
    expect(await copyMemory(source, wrapMemory(inner, alter(inner)), { logger: quiet })).toMatchObject({
      copied: true,
      mismatch,
    });
  });
});

it.each([
  ['同名自有键 __proto__ 被替换', { ['__proto__']: {} }, { other: {} }],
  ['对象变成数组', { list: { 0: 1 } }, { list: [1] }],
  ['数组变成带长度的对象', { list: [1] }, { list: { 0: 1, length: 1 } }],
  ['数组长度相同但元素不同', { list: [1] }, { list: [2] }],
])('拷贝元数据时%s，比对指出不一致的命名空间', async (_, original, data) => {
  const source = await open('sqlite');
  await source.saveMetadata('ns', 'k', original);
  const inner = await open('sqlite');
  const altered = metadata(inner, ops => ops.map(op => ({ ...op, data })));
  const target = wrapMemory(inner, altered);
  expect(await copyMemory(source, target, { logger: quiet })).toMatchObject({ mismatch: { namespace: 'ns' } });
});

describe('copyMemory：拷贝途中源有新写入', () => {
  /** 目标写进会话 c 的那一刻在源里做 write：之前的会话已拷过 */
  async function copyWhile(write: (source: MemoryService) => Promise<void>) {
    const source = await open('sqlite');
    await seed(source);
    const inner = await open('files');
    let written = false;
    const target = wrapMemory(inner, {
      appendEntries: async (sessionId: string, page: readonly HistoryEntry[]) => {
        await inner.appendEntries(sessionId, page);
        if (sessionId === 'c' && !written) {
          written = true;
          await write(source);
        }
      },
    });
    return copyMemory(source, target, { logger: quiet });
  }

  it('已拷过的会话又来了一条：比对点名它', async () => {
    expect(await copyWhile(source => source.saveMessage('a', msg('晚到的', 9000)))).toMatchObject({
      copied: true,
      source: SEEDED,
      mismatch: { session: 'a' },
    });
  });

  it('新开了一个会话：比对点名它', async () => {
    expect(await copyWhile(source => source.saveMessage('b', msg('新会话', 9000)))).toMatchObject({
      source: SEEDED,
      mismatch: { session: 'b' },
    });
  });

  it('拷完元数据之后源里多了一个命名空间：比对点名它', async () => {
    const source = await open('inmemory');
    await seed(source);
    const inner = await open('sqlite');
    const target = wrapMemory(inner, {
      commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
        await inner.commitMetadata(ops);
        await source.saveMetadata('later', 'k', {});
      },
    });
    expect(await copyMemory(source, target, { logger: quiet })).toMatchObject({ mismatch: { namespace: 'later' } });
  });
});

describe('copyMemory：读不出的元数据', () => {
  it('源里读不出的条目拷不了：计入元数据条数与 unreadable，比对两边读得出的一样', async () => {
    const { mem: source, dir, stop } = await openFilesMemory();
    stops.push(stop);
    await seed(source);
    writeFileSync(join(dir, 'metadata', 'summary', 'broken.json'), '不是 JSON');

    const target = await open('sqlite');
    expect(await copyMemory(source, target, { logger: quiet })).toEqual({
      copied: true,
      source: { ...SEEDED, metadata: SEEDED.metadata + 1 },
      unreadable: 1,
    });
    expect(await target.listMetadataKeys('summary')).toEqual(['a', 'c']);
  });
});

describe('copyMemory：源里不合存的规则的旧数据', () => {
  it('按规则存进目标，比对按规则算一样', async () => {
    const { mem: source, dir, stop } = await openFilesMemory();
    stops.push(stop);
    await source.saveMessage('s', msg('新写的', 1000));
    // 以前写下的一行：带图片字段，可选字段写成 null；手写的一条元数据，字符串里有落单的代理项
    writeFileSync(
      join(dir, 'messages', 's.jsonl'),
      `${JSON.stringify({ role: 'user', content: '旧的', timestamp: 500, name: null, images: ['x'] })}\n`,
      { flag: 'a' },
    );
    mkdirSync(join(dir, 'metadata', 'ns'), { recursive: true });
    writeFileSync(join(dir, 'metadata', 'ns', 'k.json'), '{"data":{"text":"a\\ud800"},"updatedAt":5}');

    for (const name of ['sqlite', 'inmemory']) {
      const target = await open(name);
      expect(await copyMemory(source, target, { logger: quiet })).toEqual({
        copied: true,
        source: { sessions: 1, messages: 2, archived: 0, namespaces: 1, metadata: 1 },
        unreadable: 0,
      });
      expect(await target.getFullHistory('s', Infinity)).toEqual([
        { role: 'user', content: '旧的', timestamp: 500 },
        { role: 'user', content: '新写的', timestamp: 1000 },
      ]);
      expect(await target.listMetadata('ns')).toEqual([{ key: 'k', data: { text: 'a\ufffd' }, updatedAt: 5 }]);
    }
  });
});

describe('copyMemory：进度', () => {
  it('隔 10 秒以上写一条进度，点出走到哪一步；不到 10 秒不写', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const source = await open('inmemory');
    await seed(source);
    const lines: string[] = [];
    const logger = { info: (line: string) => lines.push(line) };

    await copyMemory(source, await open('inmemory'), { logger, pageSize: 3 });
    expect(lines).toEqual([]);

    // 源每读一页过去 10 秒
    const slow = wrapMemory(source, {
      readEntries: async (...args: Parameters<MemoryService['readEntries']>) => {
        vi.setSystemTime(Date.now() + 10_001);
        return source.readEntries(...args);
      },
    });
    await copyMemory(slow, await open('inmemory'), { logger, pageSize: 3 });
    expect(lines.some(line => line.startsWith('拷贝记忆：数源'))).toBe(true);
    expect(lines.some(line => line.startsWith('拷贝记忆：拷消息'))).toBe(true);
    expect(lines.some(line => line.startsWith('拷贝记忆：比对'))).toBe(true);
  });

  it('一个会话要读很多页时，从数源到交回前的核对都按时写进度', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const source = await open('inmemory');
    for (let i = 1; i <= 20; i++) await source.saveMessage('s', { role: 'user', timestamp: i, content: String(i) });
    const times = [0];
    const slow = wrapMemory(source, {
      readEntries: async (...args: Parameters<MemoryService['readEntries']>) => {
        vi.setSystemTime(Date.now() + 1_000);
        return source.readEntries(...args);
      },
    });
    const logger = { info: () => void times.push(Date.now()) };
    await copyMemory(slow, await open('inmemory'), { logger, pageSize: 1 });
    times.push(Date.now());
    // 到点后在读完下一页时写，每页一秒，空的末页不写
    expect(Math.max(...times.slice(1).map((at, i) => at - times[i]))).toBeLessThanOrEqual(12_000);
  });
});
