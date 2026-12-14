import { afterEach, describe, expect, it } from 'vitest';
import { type MemoryService, storedMessage, storedValue } from '../../packages/api-memory/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { fakeMongoMemory } from '../fixtures/fake-mongo.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';

// ════════════════════════════════════════════════════════════
// 四家存的消息字段一样，读回的逐字段一样（api-memory 的 storedMessage 写明规则，四家写入前都经它）：
// - 只存 role、kind、content、reasoningContent、toolCalls、toolCallId、name、timestamp、metadata、segments；images、audios、
//   replay 与不认识的字段不存。
// - content 没给时存 null，timestamp 没给时补写入时刻；其余可选字段为 undefined 或 null 时不存，读回没有这个字段。空串、空数组、
//   空对象照存。
// - 值按 JSON 存：嵌套里值为 undefined 的键去掉、数组里的 undefined 成 null、Date 成 ISO 字符串、NaN 与 Infinity 成 null。
// - 字符串（含嵌套的值与键）里落单的代理项换成 U+FFFD；成对的（如 emoji）与字面的反斜杠照存。
// 改写已有消息的入口（replaceMessageAt 的正文与元数据、updateMessageContent 的两段文字）同一规则。
// ════════════════════════════════════════════════════════════

/** 写进去的（类型上不该有的 null 与多出来的字段也写）与读回的 */
const CASES: Array<[string, Record<string, unknown>, Message]> = [
  ['只有必填', { role: 'user', content: 'hi', timestamp: 1 }, { role: 'user', content: 'hi', timestamp: 1 }],
  ['content 没给时存 null', { role: 'assistant', timestamp: 2 }, { role: 'assistant', content: null, timestamp: 2 }],
  [
    'content 为 null',
    { role: 'assistant', content: null, timestamp: 3 },
    { role: 'assistant', content: null, timestamp: 3 },
  ],
  [
    '可选字段为 null 时不存',
    {
      role: 'assistant',
      content: 'x',
      timestamp: 4,
      kind: null,
      reasoningContent: null,
      toolCalls: null,
      toolCallId: null,
      name: null,
      metadata: null,
      segments: null,
    },
    { role: 'assistant', content: 'x', timestamp: 4 },
  ],
  [
    '可选字段为 undefined 时不存',
    {
      role: 'assistant',
      content: 'x',
      timestamp: 5,
      kind: undefined,
      reasoningContent: undefined,
      metadata: undefined,
    },
    { role: 'assistant', content: 'x', timestamp: 5 },
  ],
  [
    '空串、空数组、空对象照存',
    {
      role: 'tool',
      content: '',
      timestamp: 6,
      kind: '',
      reasoningContent: '',
      toolCalls: [],
      toolCallId: '',
      name: '',
      metadata: {},
      segments: [],
    },
    {
      role: 'tool',
      content: '',
      timestamp: 6,
      kind: '',
      reasoningContent: '',
      toolCalls: [],
      toolCallId: '',
      name: '',
      metadata: {},
      segments: [],
    },
  ],
  [
    '工具调用、分段与元数据的结构照存',
    {
      role: 'assistant',
      kind: 'outbound-image',
      content: null,
      reasoningContent: '要查',
      toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{"city":"占位"}' } }],
      segments: [{ type: 'tool_call', name: 'weather', args: { city: '占位' }, callId: 'call-1' }],
      metadata: { platform: 'webui', nested: { list: [1, 'a', true, null], empty: {} } },
      timestamp: 7,
    },
    {
      role: 'assistant',
      kind: 'outbound-image',
      content: null,
      reasoningContent: '要查',
      toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{"city":"占位"}' } }],
      segments: [{ type: 'tool_call', name: 'weather', args: { city: '占位' }, callId: 'call-1' }],
      metadata: { platform: 'webui', nested: { list: [1, 'a', true, null], empty: {} } },
      timestamp: 7,
    },
  ],
  [
    '嵌套的值按 JSON 存',
    {
      role: 'user',
      content: 'x',
      timestamp: 8,
      metadata: {
        gone: undefined,
        kept: null,
        at: new Date(5),
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        list: [1, undefined],
        deep: { gone: undefined },
      },
    },
    {
      role: 'user',
      content: 'x',
      timestamp: 8,
      metadata: { kept: null, at: '1970-01-01T00:00:00.005Z', nan: null, inf: null, list: [1, null], deep: {} },
    },
  ],
  [
    '不存的字段',
    {
      role: 'user',
      content: 'x',
      timestamp: 9,
      images: ['data:image/png;base64,AAAA'],
      audios: ['data:audio/wav;base64,AAAA'],
      replay: { format: 'f', data: { signed: 1 } },
      extra: 1,
    },
    { role: 'user', content: 'x', timestamp: 9 },
  ],
  [
    '多字节文字',
    { role: 'user', content: '中文😀', name: '名字', timestamp: 10, metadata: { 键: '值😀' } },
    { role: 'user', content: '中文😀', name: '名字', timestamp: 10, metadata: { 键: '值😀' } },
  ],
  [
    '落单的代理项换成 U+FFFD，成对的照存',
    {
      role: 'user',
      content: 'a\ud800b😀',
      reasoningContent: '\udc00',
      name: 'n\ud83d',
      timestamp: 11,
      toolCalls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '"\ud800"' } }],
      metadata: { value: 'c\ud800', 'key\udfff': 1, pair: '😀' },
    },
    {
      role: 'user',
      content: 'a\ufffdb😀',
      reasoningContent: '\ufffd',
      name: 'n\ufffd',
      timestamp: 11,
      toolCalls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '"\ufffd"' } }],
      metadata: { value: 'c\ufffd', 'key\ufffd': 1, pair: '😀' },
    },
  ],
  [
    '字面的反斜杠与 u 不是转义，照存',
    { role: 'user', content: '\\ud800', timestamp: 12, metadata: { path: 'C:\\ud800\\x', escaped: '\\\\ud800' } },
    { role: 'user', content: '\\ud800', timestamp: 12, metadata: { path: 'C:\\ud800\\x', escaped: '\\\\ud800' } },
  ],
];

const written = (c: (typeof CASES)[number]) => c[1] as unknown as Message;

describe('storedMessage 与 storedValue', () => {
  it.each(CASES)('%s', (_label, input, expected) => {
    expect(storedMessage(input as unknown as Message)).toStrictEqual(expected);
  });

  it('没给时间戳的补此刻；交出的是拷贝，之后改原来的对象不影响它', () => {
    const before = Date.now();
    const metadata = { v: 1 };
    const stored = storedMessage({ role: 'user', content: 'x', metadata });
    metadata.v = 2;
    expect(stored.metadata).toEqual({ v: 1 });
    expect(stored.timestamp).toBeGreaterThanOrEqual(before);
    expect(stored.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it('storedValue：字符串与对象同一规则；循环引用抛错', () => {
    expect(storedValue('a\udc00')).toBe('a\ufffd');
    expect(storedValue({ a: undefined, b: [undefined] })).toEqual({ b: [null] });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => storedValue(circular)).toThrow();
  });
});

describe.each(MEMORY_BACKENDS)('%s：存的字段与读回', (_name, open) => {
  let stop: () => Promise<void> = async () => {};
  afterEach(() => stop());

  async function fresh(): Promise<MemoryService> {
    const opened = await open();
    stop = opened.stop;
    return opened.mem;
  }

  it('空串替换只在完整字符之间插入', async () => {
    const mem = await fresh();
    await mem.saveMessage('s', { role: 'user', timestamp: 1, content: '𠀀甲' });
    await mem.updateMessageContent('s', '', 'X');
    expect((await mem.getHistory('s'))[0].content).toBe('X𠀀X甲X');
  });

  it('saveMessage 之后各种读法读回的都是规则里的样子；没给时间戳的补写入时刻', async () => {
    const mem = await fresh();
    for (const c of CASES) await mem.saveMessage('s', written(c));
    const expected = CASES.map(([, , e]) => e);

    expect(await mem.getFullHistory('s', Infinity)).toEqual(expected);
    expect(await mem.getHistory('s', Infinity)).toEqual(expected);
    expect(await mem.getMessagesBySessionRange('s', 0, 100)).toEqual(expected);
    expect((await mem.readEntries('s', { limit: 100 })).map(e => e.message)).toEqual(expected);

    const before = Date.now();
    await mem.saveMessage('t', { role: 'user', content: '没带时间戳' });
    const [saved] = await mem.getFullHistory('t', 1);
    expect(saved.timestamp).toBeGreaterThanOrEqual(before);
    expect(saved.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it('读回的消息里没有值为 null 的可选字段（有的是没有这个字段，或值为 undefined）', async () => {
    const mem = await fresh();
    for (const c of CASES) await mem.saveMessage('s', written(c));
    for (const message of await mem.getFullHistory('s', Infinity)) {
      const nulls = Object.entries(message).filter(([key, v]) => v === null && key !== 'content');
      expect(nulls).toEqual([]);
    }
  });

  it('appendEntries 同一规则', async () => {
    const mem = await fresh();
    await mem.appendEntries(
      's',
      CASES.map((c, i) => ({ message: written(c), archived: i % 2 === 0 })),
    );
    expect(await mem.readEntries('s', { limit: 100 })).toEqual(
      CASES.map(([, , message], i) => ({ message, archived: i % 2 === 0 })),
    );
  });

  it('元数据的 data 同一规则：saveMetadata 与 commitMetadata 写下的，getMetadata 与 listMetadata 读回的一样', async () => {
    const mem = await fresh();
    const data = {
      gone: undefined,
      kept: null,
      at: new Date(5),
      nan: Number.NaN,
      list: [1, undefined],
      deep: { gone: undefined, map: new Map([['k', 1]]) },
      text: 'a\ud800😀',
      'k\udc00': '\\ud800',
    };
    const expected = {
      kept: null,
      at: '1970-01-01T00:00:00.005Z',
      nan: null,
      list: [1, null],
      deep: { map: {} },
      text: 'a�😀',
      'k�': '\\ud800',
    };
    await mem.saveMetadata('ns', 'saved', data);
    await mem.commitMetadata([{ op: 'put', namespace: 'ns', key: 'committed', data }]);

    expect(await mem.getMetadata('ns', 'saved')).toStrictEqual(expected);
    expect(await mem.getMetadata('ns', 'committed')).toStrictEqual(expected);
    expect((await mem.listMetadata('ns')).map(e => e.data)).toStrictEqual([expected, expected]);
  });

  it('元数据的 data 不可序列化（循环引用、BigInt）时抛错，整批不生效', async () => {
    const mem = await fresh();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const bad of [circular, { n: 1n }]) {
      await expect(mem.saveMetadata('ns', 'k', bad)).rejects.toThrow();
      await expect(
        mem.commitMetadata([
          { op: 'put', namespace: 'ns', key: 'first', data: {} },
          { op: 'put', namespace: 'ns', key: 'k', data: bad },
        ]),
      ).rejects.toThrow();
    }
    expect(await mem.listMetadataKeys('ns')).toEqual([]);
  });

  it('replaceMessageAt 换上的正文与元数据、updateMessageContent 的两段文字同一规则', async () => {
    const mem = await fresh();
    await mem.saveMessage('s', { role: 'user', content: '旧😀', timestamp: 1 });
    await mem.saveMessage('s', { role: 'user', content: '再一条😀', timestamp: 2 });

    // 落单的半个字符碰不到存着的成对字符
    expect(await mem.updateMessageContent('s', '\ud83d', 'x')).toBe(0);
    expect(
      await mem.replaceMessageAt('s', 1, '新\ud800', { gone: undefined, at: new Date(5), 'k\udc00': 'v\ud800' }),
    ).toBe(1);
    expect(await mem.updateMessageContent('s', '再一条', '改\udc00')).toBe(1);
    // 要换的文字里落单的半个字符照存的规则换成 U+FFFD，认得出存下的那一处
    expect(await mem.updateMessageContent('s', '新\ud800', '又新')).toBe(1);

    expect(await mem.getFullHistory('s', Infinity)).toEqual([
      {
        role: 'user',
        content: '又新',
        timestamp: 1,
        metadata: { at: '1970-01-01T00:00:00.005Z', 'k\ufffd': 'v\ufffd' },
      },
      { role: 'user', content: '改\ufffd😀', timestamp: 2 },
    ]);
  });
});

describe('mongodb：以前写下的文档', () => {
  it('没给的字段存成了 null（驱动的缺省把 undefined 存成 null）：读回时没有这个字段', async () => {
    const { mem, messages } = fakeMongoMemory();
    await messages.insertOne({
      sessionId: 's',
      role: 'assistant',
      kind: null,
      content: null,
      reasoningContent: null,
      toolCalls: null,
      toolCallId: null,
      name: null,
      timestamp: 1,
      metadata: null,
      segments: null,
      createdAt: new Date(0),
    });
    const expected = { role: 'assistant', content: null, timestamp: 1 };
    // toEqual 把值为 undefined 的字段当作没有，null 不算
    expect(await mem.getFullHistory('s', Infinity)).toEqual([expected]);
    expect(await mem.readEntries('s', { limit: 10 })).toEqual([{ message: expected, archived: false }]);
  });
});

it.each(MEMORY_BACKENDS)('%s 按空串 kind 筛选与排除，缺省 kind 单独处理', async (_, open) => {
  const { mem, stop } = await open();
  try {
    const message = { role: 'user' as const, timestamp: 1, content: '正文' };
    await mem.saveMessage('s', { ...message, kind: '' });
    await mem.saveMessage('s', { ...message, timestamp: 2 });
    expect((await mem.getMessagesBySessionRange('s', 0, 3, undefined, [''])).map(m => m.timestamp)).toEqual([2]);
    expect((await mem.getMessagesBySessionRange('s', 0, 1)).map(m => m.timestamp)).toEqual([1]);
    expect(await mem.getRecentMessagesAcrossSessions({ limit: 2, roles: ['assistant'] })).toEqual([]);
    for (const key of ['kinds', 'excludeKinds']) {
      const records = await mem.getRecentMessagesAcrossSessions({ limit: 2, [key]: [''] });
      expect(records.map(r => r.message.timestamp)).toEqual([key === 'kinds' ? 1 : 2]);
    }
  } finally {
    await stop();
  }
});
