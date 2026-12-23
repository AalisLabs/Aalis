import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { type Message, WellKnownKinds, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { fakeMongoMemory } from '../fixtures/fake-mongo.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';

// ════════════════════════════════════════════════════════════
// searchMessages 按字、按人、按时间搜消息，四家同一组用例：
// - 只在给的会话里搜，归档的也算，事件标记不算；取最近 limit 条，交回按时间升序。
// - text 按字面找，只有英文字母不分大小写，找可见正文与工具调用的参数；整个落在发送者前缀里的不算。参数存的是 JSON 串：引号、
//   反斜杠、换行按转义过的样子，非 ASCII 的字与 & < > 照写的与写成 \uXXXX 的都找得到。
// - speaker 只要这个人说的：账号是元数据的 UserId，或发送者标签写着的那个；程序写的（带 Source）不是他说的。
// - accept 不认的不占 limit。
// ════════════════════════════════════════════════════════════

const S = 's';
const user = (content: string, timestamp: number, metadata?: Record<string, unknown>): Message => ({
  role: 'user',
  content,
  timestamp,
  metadata,
});
const calling = (args: string, timestamp: number, content: string | null = null): Message => ({
  role: 'assistant',
  content,
  timestamp,
  toolCalls: [
    { id: `a${timestamp}`, type: 'function', function: { name: 'first', arguments: '{}' } },
    { id: `b${timestamp}`, type: 'function', function: { name: 'second', arguments: args } },
  ],
});

describe.each(MEMORY_BACKENDS)('%s：searchMessages', (_name, open) => {
  let stop: () => Promise<void> = async () => {};
  afterEach(() => stop());

  async function filled(messages: readonly Message[], limits?: Parameters<typeof open>[0]): Promise<MemoryService> {
    const opened = await open(limits);
    stop = opened.stop;
    for (const message of messages) await opened.mem.saveMessage(S, message);
    return opened.mem;
  }
  /** 在会话 S 里搜，交回各条的时间戳 */
  const at = async (mem: MemoryService, query: Partial<Parameters<MemoryService['searchMessages']>[0]>) =>
    (await mem.searchMessages({ sessionIds: [S], limit: Infinity, ...query })).map(({ message }) => message.timestamp);

  it('按字面找：通配与正则里的记号就是它们自己，只有英文字母不分大小写，别的字照原样', async () => {
    const lines = [
      'Docker 起不来',
      'docker-compose',
      '进度 100%',
      'a_b',
      'a.b',
      'axb',
      '1000',
      'ß',
      'İstanbul',
      'c:\\d',
      'ＶＩＰ',
      'École',
      'Привет',
      '😀',
      '273 \u212a',
      '第一行\u2028第二行\u2029完',
    ];
    const mem = await filled(lines.map((line, i) => user(line, i)));
    const found = async (text: string) => (await at(mem, { text })).map(i => lines[i as number]);
    expect(await found('DOCKER')).toEqual(['Docker 起不来', 'docker-compose']);
    expect(await found('起不来')).toEqual(['Docker 起不来']);
    expect(await found('0%')).toEqual(['进度 100%']);
    expect(await found('a_b')).toEqual(['a_b']);
    expect(await found('A.B')).toEqual(['a.b']);
    expect(await found('ß')).toEqual(['ß']);
    expect(await found('İST')).toEqual(['İstanbul']);
    expect(await found('C:\\')).toEqual(['c:\\d']);
    for (const other of ['ｖｉｐ', 'école', 'привет', 'k']) {
      expect(
        (await found(other)).filter(line => !/^Docker|^docker/.test(line)),
        other,
      ).toEqual([]);
    }
    expect(await found('ÉCOLE')).toEqual(['École']);
    expect(await found('😀')).toEqual(['😀']);
    expect(await found('\ud83d')).toEqual([]);
    expect(await found('行\u2028第')).toEqual(['第一行\u2028第二行\u2029完']);
    expect(await found('行\u2029完')).toEqual(['第一行\u2028第二行\u2029完']);
    expect(await found('.*')).toEqual([]);
    expect(await found("' OR 1=1 --")).toEqual([]);
  });

  it('结构化回复找的是可见正文，不是存着的信封', async () => {
    const said = '他说"好"\n就走了';
    const mem = await filled([
      {
        role: 'assistant',
        content: JSON.stringify({ reply: said, mood: '开心' }),
        timestamp: 1,
        metadata: { [WellKnownMetadataKeys.VisibleContent]: said },
      },
    ]);
    expect(await at(mem, { text: '说"好"\n就' })).toEqual([1]);
    expect(await at(mem, { text: '开心' })).toEqual([]);
  });

  it('工具调用的参数也找：引号、反斜杠、换行转义过的，非 ASCII 的字照写的与写成 \\u 的；参数不是 JSON 的照字找', async () => {
    const command = 'grep "名字 é" C:\\tmp\nls';
    const raw = JSON.stringify({ command });
    const ascii = raw.replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const upper = ascii.replace(/\\u[0-9a-f]{4}/g, code => `\\u${code.slice(2).toUpperCase()}`);
    const mem = await filled([
      calling(raw, 1),
      calling(ascii, 2, ''),
      calling(upper, 3, '我看看'),
      calling('{"command":"没写完', 4),
      user('grep', 5),
    ]);
    expect(await at(mem, { text: 'GREP "名字 é" c:\\tmp\nls' })).toEqual([1, 2, 3]);
    expect(await at(mem, { text: '没写完' })).toEqual([4]);
    expect(await at(mem, { text: '我看看' })).toEqual([3]);
    // 工具名不是参数
    expect(await at(mem, { text: 'second' })).toEqual([]);
  });

  it('参数里的 & < > 写成 \\u0026 这样的也找得到，与非 ASCII 的转义叠在一起也行', async () => {
    const coded = (text: string, chars: RegExp) =>
      text.replace(chars, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const raw = JSON.stringify({ command: 'cd /源码 && make <in 2>&1\u2028完' });
    const html = coded(raw, /[&<>\u2028\u2029]/g);
    const mem = await filled([
      calling(raw, 1),
      calling(html, 2),
      calling(coded(html, /[^\x20-\x7e]/g), 3),
      calling('{"command":"make in"}', 4),
    ]);
    for (const text of ['源码 && MAKE', '<in 2>&1', '&&', '1\u2028完'])
      expect(await at(mem, { text }), text).toEqual([1, 2, 3]);
  });

  it('参数里一个转义序列是一个整体：\\n 的 n、\\u8bed 的几位不与后面的字拼成词，后面还有真的照样找到', async () => {
    const coded = (text: string) =>
      JSON.stringify(text).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const mem = await filled(
      [
        JSON.stringify('名单\nowner: 甲\nother'),
        JSON.stringify('名单\nowner, now'),
        coded('说中文，用语'),
        coded('用语bed'),
        JSON.stringify('C:\\new'),
        JSON.stringify('写成 \\u8bed 的'),
        JSON.stringify('\\\\\nx'),
      ].map((args, i) => calling(args, i)),
    );
    const found = (text: string) => at(mem, { text });
    expect(await found('now')).toEqual([1]);
    expect(await found('not')).toEqual([]);
    expect(await found('owner')).toEqual([0, 1]);
    expect(await found('\nowner')).toEqual([0, 1]);
    expect(await found('bed')).toEqual([3, 5]);
    expect(await found('ed')).toEqual([3, 5]);
    for (const digits of ['6587', '587', '87', '7']) expect(await found(digits), digits).toEqual([]);
    expect(await found('语')).toEqual([2, 3]);
    expect(await found('new')).toEqual([4]);
    expect(await found('\\new')).toEqual([4]);
    expect(await found('\new')).toEqual([]);
    expect(await found('\\u8bed')).toEqual([5]);
    expect(await found('\nx')).toEqual([6]);
    expect(await found('nx')).toEqual([]);
  });

  it('整个落在发送者前缀里的不算，跨过前缀与正文的算；不是她记下的前缀，正文自己这样写的也算', async () => {
    const label = '小明(10001)';
    const by = { [WellKnownMetadataKeys.SenderLabel]: label, [WellKnownMetadataKeys.UserId]: '10001' };
    const mem = await filled([
      user(`[${label}]: 早`, 1, by),
      user(`[${label}]: 我是小明`, 2, by),
      user(`[${label}]: 早`, 3),
      user('小明说：早', 4, { [WellKnownMetadataKeys.SenderLabel]: label }),
      user(`[${label}]: `, 5, by),
    ]);
    expect(await at(mem, { text: '小明' })).toEqual([2, 3, 4]);
    expect(await at(mem, { text: '小明', limit: 1 })).toEqual([4]);
    expect(await at(mem, { text: '小明', untilTs: 2, limit: 1 })).toEqual([2]);
    expect(await at(mem, { text: '10001' })).toEqual([3]);
    expect(await at(mem, { text: `[${label}]: ` })).toEqual([3]);
    expect(await at(mem, { text: `[${label}]: 早` })).toEqual([1, 3]);
    expect(await at(mem, { text: ': 早' })).toEqual([1, 3]);
  });

  it('只在前缀里有的再多，前面那一条也找得到', async () => {
    const by = { [WellKnownMetadataKeys.SenderLabel]: '小明(10001)' };
    const mem = await filled([user('小明在吗', 1)]);
    await mem.appendEntries(
      S,
      Array.from({ length: 1100 }, (_, i) => ({ message: user('[小明(10001)]: 早', i + 2, by), archived: false })),
    );
    expect(await at(mem, { text: '小明', limit: 1 })).toEqual([1]);
  });

  it('accept 不认的不算、不占条数，只拿对得上别的几项的问它', async () => {
    const mem = await filled([1, 2, 3, 4, 5, 6].map(i => user(i === 4 ? '别的' : `词 ${i}`, i)));
    const asked = new Set<number | undefined>();
    const accept = ({ timestamp }: Message) => {
      asked.add(timestamp);
      return (timestamp as number) < 5;
    };
    expect(await at(mem, { text: '词', accept, limit: 2 })).toEqual([2, 3]);
    expect(asked).not.toContain(4);
    expect(await at(mem, { accept, untilTs: 4 })).toEqual([1, 2, 3, 4]);
  });

  it('不同会话同毫秒的，先后每次一样，与 sessionIds 的次序无关', async () => {
    const mem = await filled([user('词', 1)]);
    for (const id of ['u', 'a', 't']) await mem.saveMessage(id, user('词', 1));
    const last = async (sessionIds: string[], limit: number) =>
      (await mem.searchMessages({ sessionIds, text: '词', limit })).map(r => r.sessionId);
    const all = await last(['a', S, 't', 'u'], Infinity);
    for (const limit of [1, 2, 3]) {
      expect(await last(['u', 't', S, 'a'], limit)).toEqual(all.slice(-limit));
      expect(await last(['t', 'a', 'u', S], limit)).toEqual(all.slice(-limit));
    }
  });

  it('归档的也搜，事件标记不搜；多于 limit 条时取最近的，按时间升序交回，同毫秒按写入序', async () => {
    const mem = await filled([
      user('词 1', 1000),
      user('词 2', 2000),
      { role: 'system', kind: WellKnownKinds.EventMarker, content: '词 标记', timestamp: 2500 },
      { role: 'notice', kind: 'poke', content: '词 通知', timestamp: 3000 },
      user('词 3', 4000),
      user('词 4', 4000),
      user('词 5', 4000),
    ]);
    await mem.archiveSpan(S, { count: 4, keep: [1] });
    const found = async (limit: number) =>
      (await mem.searchMessages({ sessionIds: [S], text: '词', limit })).map(({ message }) => message.content);
    expect(await found(Infinity)).toEqual(['词 1', '词 2', '词 通知', '词 3', '词 4', '词 5']);
    expect(await found(4)).toEqual(['词 通知', '词 3', '词 4', '词 5']);
    expect(await found(2)).toEqual(['词 4', '词 5']);
    expect(await found(0)).toEqual([]);
  });

  it('只搜给的会话，几家合起来取最近的；一个都没给时什么都没有；给上千个也行', async () => {
    const mem = await filled([user('词', 1), user('词', 4)]);
    await mem.saveMessage('t', user('词', 2));
    await mem.saveMessage('t', user('词', 3));
    await mem.saveMessage('u', user('词', 5));
    const where = async (sessionIds: string[], limit = Infinity) =>
      (await mem.searchMessages({ sessionIds, text: '词', limit })).map(r => `${r.sessionId}${r.message.timestamp}`);
    expect(await where([S, 't'])).toEqual(['s1', 't2', 't3', 's4']);
    expect(await where([S, 't'], 3)).toEqual(['t2', 't3', 's4']);
    expect(await where([])).toEqual([]);
    expect(await where(['nobody'])).toEqual([]);
    expect(await where([...Array.from({ length: 1100 }, (_, i) => `none-${i}`), 'u'])).toEqual(['u5']);
  });

  it('按人：账号是元数据的，或发送者标签写着的；她自己的回复与带来源的不是这个人说的；不给字时是他说的全部', async () => {
    const by = (userId: string, label?: string, more = {}) => ({
      [WellKnownMetadataKeys.UserId]: userId,
      ...(label === undefined ? {} : { [WellKnownMetadataKeys.SenderLabel]: label }),
      ...more,
    });
    const mem = await filled([
      user('甲说的', 1, by('10001', '甲(10001)')),
      user('乙说的', 2, by('10002', '乙(10002)')),
      { role: 'assistant', content: '她说的', timestamp: 3, metadata: by('10001') },
      user('没有账号', 4),
      user('从网页说的', 5, by('console', '10001')),
      user('从网页说的，带名字', 6, by('console', '甲(10001)')),
      user('申请加好友', 7, by('10001', undefined, { [WellKnownMetadataKeys.Source]: 'request' })),
      user('账号更长的', 8, by('100012', '甲(100012)')),
      user('账号更长的', 9, by('910001', '甲(910001)')),
      user('提到 10001', 10, by('10002', '(10001)乙(10002)')),
    ]);
    expect(await at(mem, { speaker: '10001' })).toEqual([1, 5, 6]);
    expect(await at(mem, { speaker: '10001', text: '网页' })).toEqual([5, 6]);
    expect(await at(mem, { speaker: 'console' })).toEqual([5, 6]);
    expect(await at(mem, { speaker: '10001', limit: 1 })).toEqual([6]);
    for (const speaker of ['%', '.', '10001)']) expect(await at(mem, { speaker }), speaker).toEqual([]);
    expect(await at(mem, { roles: ['assistant'] })).toEqual([3]);
    expect(await at(mem, { roles: ['user'], text: '说的' })).toEqual([1, 2, 5, 6]);
    expect(await at(mem, {})).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('时间两头都含；条数不受后端给跨会话、按区间查询设的上限', async () => {
    const mem = await filled(
      [1, 2, 3, 4, 5].map(i => user('词', i)),
      { rangeQueryLimit: 2, crossSessionMaxLimit: 2 },
    );
    expect(await at(mem, { text: '词' })).toEqual([1, 2, 3, 4, 5]);
    expect(await at(mem, { sinceTs: 2, untilTs: 4 })).toEqual([2, 3, 4]);
    expect(await at(mem, { sinceTs: 4 })).toEqual([4, 5]);
    expect(await at(mem, { untilTs: 2 })).toEqual([1, 2]);
    expect(await at(mem, { untilTs: 4, limit: 2 })).toEqual([3, 4]);
  });

  it('改写消息里的一段时按字面找：记号与行分隔符就是它们自己，区分大小写', async () => {
    const old = 'C++ 图：第一行\u2028Second';
    const mem = await filled([user(`看 ${old}`, 1), user(`看 ${old.toLowerCase()}`, 2)]);
    expect(await mem.updateMessageContent(S, old, '新的')).toBe(1);
    expect((await mem.getHistory(S)).map(m => m.content)).toEqual(['看 新的', `看 ${old.toLowerCase()}`]);
  });

  it('交回的是拷贝，改它不动存着的', async () => {
    const mem = await filled([user('词', 1, { tag: '原样' })]);
    const [{ message }] = await mem.searchMessages({ sessionIds: [S], text: '词', limit: 1 });
    message.content = '改了';
    (message.metadata as Record<string, unknown>).tag = '改了';
    expect(await mem.getHistory(S)).toMatchObject([{ content: '词', metadata: { tag: '原样' } }]);
  });
});

it('mongodb：够 limit 条就不再往前取', async () => {
  const { mem, messages } = fakeMongoMemory();
  await mem.appendEntries(
    S,
    Array.from({ length: 1100 }, (_, i) => ({ message: user(`词 ${i}`, 1), archived: false })),
  );
  const find = vi.spyOn(messages, 'find');
  const found = await mem.searchMessages({ sessionIds: [S], text: '词', limit: 1 });
  expect(found.map(({ message }) => message.content)).toEqual(['词 1099']);
  // 排编号的一次，取来认的一批
  expect(find).toHaveBeenCalledTimes(2);
});
