import { describe, expect, it } from 'vitest';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { type SessionItem, SessionItemSchema } from '../../packages/api-session-protocol/src/index.js';
import {
  BOUNDING_PAGES,
  type HistoryQuery,
  type MergeContext,
  mergeArchive,
  notAccepted,
  readHistory,
} from '../../packages/plugin-session-server/src/history.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type ContentSegment,
  type Message,
  outboundMarkerMessage,
  outboundMediaMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { callTool } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// 历史归并在会话服务：存档归并成条目，客户端只渲染。下面把条目压成便于比较的形状：
// 她发出的附件、按登记的键写的存档、新旧两种工具调用存档格式、系统消息与平台事件。
// ════════════════════════════════════════════════════════════

type Entry =
  | { kind: 'user'; text: string; files: string[] }
  | { kind: 'notice'; text: string | TextRef }
  | { kind: 'agent'; text: string | TextRef; attachments: Array<{ kind: string; src?: string }>; model?: unknown }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown>; result?: string };

function fromItem(item: SessionItem): Entry {
  switch (item.kind) {
    case 'user-message':
      return {
        kind: 'user',
        text: item.text,
        files: item.attachments.filter(a => a.kind === 'file').map(a => a.name ?? ''),
      };
    case 'notice':
      return { kind: 'notice', text: item.text };
    case 'agent-message':
      return {
        kind: 'agent',
        text: item.text,
        attachments: item.attachments.map(a => ({ kind: a.kind, src: a.src })),
        ...(item.model ? { model: item.model } : {}),
      };
    case 'reasoning':
      return { kind: 'reasoning', text: item.text };
    case 'tool-call':
      return { kind: 'tool', name: item.name, args: item.args, result: item.result };
    default:
      throw new Error(`历史里不该有 ${item.kind}`);
  }
}

const isOwner = (platform: string, userId?: string) => platform === 'webui' && userId === 'console';
/** 这些存档里没有她发出的文件，不签发句柄；工具都没声明展示种类与 lookup */
const context = (room = false): MergeContext => ({
  isOwner,
  room,
  signFile: () => undefined,
  declared: () => undefined,
});

/** 条目 id 按存档消息的时间戳（经存档写下的各条时间戳各不相同），不收集时间戳；cut 见 mergeArchive */
const mergeByStamp = (raw: readonly Message[], ctx: MergeContext, cut = false) =>
  mergeArchive(raw, ctx, undefined, message => String(message.timestamp ?? 0), [], cut);

const merged = (raw: Message[]): Entry[] => mergeByStamp(raw, context()).map(fromItem);

function readPage(
  getFullHistory: MemoryService['getFullHistory'],
  query: Omit<HistoryQuery, 'skip'> = { limit: Infinity, open: new Map() },
) {
  return readHistory(
    { getFullHistory } as MemoryService,
    'r',
    { ...query, skip: () => false },
    context(true),
    { warn() {} },
    { stamps: [] },
  );
}

/**
 * 每页都与一次交回全部存档的后端对照，连同条目编号、时间戳与游标一起比；读到了定界上限（BOUNDING_PAGES 页）的不比，
 * 那样的页按读到的切。widest 是向存档要的最多的一次
 */
async function checkedPage(stored: Message[], limit: number, before?: string, open: HistoryQuery['open'] = new Map()) {
  const query = { limit, before, open };
  let widest = 0;
  const recent: MemoryService['getFullHistory'] = async (_, count = Infinity) => {
    expect(count).toBeLessThan(Infinity);
    widest = Math.max(widest, count);
    return stored.slice(-count);
  };
  const whole = await readPage(async () => stored, { ...query, open: new Map(open) });
  const actual = await readPage(recent, query);
  if (widest < BOUNDING_PAGES * (limit + 1)) expect(actual).toEqual(whole);
  return { ...actual, readAll: widest >= stored.length, widest };
}

describe('历史分页', () => {
  const ask = (turnId?: string): Message => ({ role: 'user', content: '提问', metadata: { turnId } });
  const reply = (turnId: string): Message => ({
    role: 'assistant',
    content: '回复',
    metadata: { turnId, turnRecord: { outcome: 'replied' } },
  });
  const late = (turnId: string): Message => ({
    role: 'system',
    kind: WellKnownKinds.OutboundDeliveryFailed,
    content: '',
    metadata: { turnId, error: '未送达' },
  });
  const stamp = (messages: Message[]) => messages.map((m, timestamp) => ({ ...m, timestamp }));
  const previous = Array.from({ length: 200 }, (_, i) => reply(`t${i}`));
  const group = Array.from({ length: 40 }, () => ask());
  // 隔着这 40 条群消息的几条用例一页取 11 条：上一轮的记录 t199 在页尾之前 48 条以内，读到 48 条就见到它，不碰定界的上限（96 条）
  const spaced = 11;

  it('中途退出或回合记录损坏，即使前面已有别轮的记录也读到定界的上限，页首照样是这一轮的开头', async () => {
    for (const turnRecord of [undefined, null, { outcome: '未知' }]) {
      const last = { ...ask(), metadata: { turnId: 'a', turnRecord } };
      const page = await checkedPage(stamp([...previous, ask('a'), last]), 1);
      expect(page.widest).toBe(BOUNDING_PAGES * 2);
      expect(page.before).toBe('200');
    }
  });

  it('在途回合尚未落库，已有别轮的记录时不多带更早的回合', async () => {
    const page = await checkedPage(stamp(previous), 1, undefined, new Map([['a', {}]]));
    expect(page.before).toBe('199');
    expect(page.readAll).toBe(false);
  });

  it.each([200, undefined])('页首时间戳与回合记录相同或缺失时继续向前找等回执的回合（%s）', async timestamp => {
    const stored: Message[] = stamp([...previous, reply('a'), reply('b'), ask()]);
    stored[201].timestamp = timestamp;
    const open = new Map([['a', { recorded: 200 }]]);
    const page = await checkedPage(stored, 1, undefined, open);
    expect(open.has('a')).toBe(true);
    expect(page.before).toBe(timestamp === undefined ? '200' : '200~1');
    expect(page.readAll).toBe(false);
  });

  it('读到更早的时间仍缺少等回执的回合记录，从快照剔除它，不再为它翻页', async () => {
    const open = new Map([['gone', { recorded: 199 }]]);
    const page = await checkedPage(stamp(previous), 1, undefined, open);
    expect(open.size).toBe(0);
    expect(page.before).toBe('199');
    expect(page.readAll).toBe(false);
  });

  it('只看见补记要继续找自己的记录，向前扩进来的另一轮也要找全', async () => {
    const stored = stamp([...previous, ask('a'), ...group, reply('a'), reply('b'), late('a'), reply('c'), late('b')]);
    const page = await checkedPage(stored, spaced);
    expect(page.before).toBe('200');
    expect(page.readAll).toBe(false);
  });

  it('一轮中间隔着很多群消息，读到这轮记录之前的另一条记录才够', async () => {
    const page = await checkedPage(stamp([...previous, ask('a'), ...group, reply('a')]), spaced);
    expect(page.before).toBe('200');
    expect(page.readAll).toBe(false);
  });

  it('在途回合还没出现在页里也要向前找，只有自己的记录时也不能截断', async () => {
    const open = new Map([['a', {}]]);
    for (const tail of [ask(), reply('a')]) {
      const page = await checkedPage(stamp([...previous, ask('a'), ...group, tail]), spaced, undefined, open);
      expect(page.before).toBe('200');
      expect(page.readAll).toBe(false);
    }
  });

  it('带回合编号的落单工具结果随本轮定界，不带编号的读到定界的上限', async () => {
    for (const turnId of ['a', undefined]) {
      const loose: Message = { role: 'tool', content: '结果', toolCallId: 'm', metadata: { turnId } };
      const page = await checkedPage(stamp([...previous, ask('a'), loose, reply('a')]), 2);
      expect(page.widest).toBe(turnId === undefined ? BOUNDING_PAGES * 3 : 6);
      expect(page.before).toBe('200');
    }
  });

  it('随机存档逐页翻到头，含群消息、补记、缺记录的回合、坏条目和落单工具结果', async () => {
    let seed = 20261217;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    for (let sample = 0; sample < 1000; sample++) {
      const messages: Message[] = [];
      const completed: string[] = [];
      const turns = 1 + random(12);
      for (let i = 0; i < turns; i++) {
        const turnId = String(i);
        for (let j = 1 + random(5); j > 0; j--) {
          messages.push(ask(turnId));
          if (random(2)) messages.push(ask());
          if (!random(5)) messages.push({ role: 'user', content: 42 } as unknown as Message);
          if (!random(6))
            messages.push({ role: 'tool', toolCallId: 'm', content: '结果', metadata: random(2) ? { turnId } : {} });
          if (completed.length && !random(6)) messages.push(late(completed[random(completed.length)]!));
        }
        if (random(5)) {
          messages.push(reply(turnId));
          completed.push(turnId);
        }
      }
      const stored = stamp(messages);
      let before: string | undefined;
      do {
        const page = await checkedPage(stored, 1 + random(8), before);
        if (page.before !== undefined) expect(Number(page.before)).toBeLessThan(Number(before ?? stored.length));
        before = page.before;
      } while (before !== undefined);
    }
  });

  /** 按快照的一页（100 条）读，记下每次向存档要的条数 */
  async function counted(stored: Message[], open: HistoryQuery['open'] = new Map()) {
    const counts: number[] = [];
    const recent: MemoryService['getFullHistory'] = async (_, count = Infinity) => {
      counts.push(count);
      return stored.slice(-count);
    };
    return { ...(await readPage(recent, { limit: 100, open })), counts };
  }
  const chatter = (n: number) => Array.from({ length: n }, () => ask());

  it('页里这一轮之前读不到别轮的记录（群里的第一轮）：读到页尾之前 8 页为止，按读到的切页，不读到存档开头', async () => {
    const page = await counted(stamp([...chatter(20_000), ask('a'), reply('a')]));
    expect(page.counts).toEqual([101, 202, 404, 808]);
    expect(page.before).toBe('19902');
  });

  it('上一轮在五千条之前（很少开口的群）：读的条数同样到上限为止，不随这段距离增长', async () => {
    const page = await counted(
      stamp([...chatter(5_000), ask('z'), reply('z'), ...chatter(5_000), ask('a'), reply('a')]),
    );
    expect(page.counts).toEqual([101, 202, 404, 808]);
    expect(page.before).toBe('9904');
  });

  it('读到上限还没读过等回执的回合记下的时刻：不当作已回滚，留在快照里，页首照样扩到它读到的最早一条', async () => {
    const stored = stamp([
      ...chatter(2_000),
      ask('b'),
      reply('b'),
      ...chatter(500),
      late('b'),
      ...chatter(500),
      ask('a'),
      reply('a'),
    ]);
    const open = new Map([['b', { recorded: 2_001 }]]);
    const page = await counted(stored, open);
    expect(page.counts).toEqual([101, 202, 404, 808]);
    expect(open.has('b')).toBe(true);
    expect(page.before).toBe('2502');
  });

  it('一轮从开头到页尾长过定界的上限：按读到的切，页首是读到的最早一条，照样交回 before，下一页从那里接着往前', async () => {
    const stored = stamp([...previous, ...Array.from({ length: 30 }, () => ask('a'))]);
    const first = await checkedPage(stored, 1);
    expect(first.widest).toBe(BOUNDING_PAGES * 2);
    expect(first.before).toBe('214');
    expect(first.items).toHaveLength(16);
    const second = await checkedPage(stored, 1, first.before);
    expect(second.before).toBe('200');
    expect(second.items).toHaveLength(14);
  });

  it('按读到的切页时读到的最早几条是调用在更早处的工具结果：页首挪到它们之后，结果留给上一页，工具卡在那一页带着结果；读到页尾都是这样的结果、或读到了存档开头时不挪', async () => {
    const result = (id: string): Message => ({
      role: 'tool',
      content: 'ok',
      toolCallId: id,
      metadata: { turnId: 'a', callId: `c-${id}` },
    });
    const call = (ids: string[]): Message => ({
      role: 'assistant',
      content: null,
      toolCalls: ids.map(id => ({ id, type: 'function', function: { name: 'test', arguments: '{}' } })),
      metadata: { turnId: 'a' },
    });
    const stored = stamp([
      ...previous,
      ask('a'),
      call(['m']),
      result('m'),
      ...Array.from({ length: 15 }, () => ask('a')),
    ]);
    const first = await checkedPage(stored, 1);
    expect(first.widest).toBe(BOUNDING_PAGES * 2);
    expect(first.before).toBe('203');
    const second = await checkedPage(stored, 1, first.before);
    expect(second.items.filter(item => item.kind === 'tool-call')).toMatchObject([
      { itemId: 'c-m', result: 'ok', status: 'completed' },
    ]);

    // 一次发出 40 个调用：往前翻的那一页读到页尾都是结果，页首照旧是读到的最早一条
    const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
    const parallel = stamp([...previous, ask('a'), call(ids), ...ids.map(result), ask('a')]);
    const newest = await checkedPage(parallel, 1);
    expect(newest.before).toBe('242');
    expect((await checkedPage(parallel, 1, newest.before)).before).toBe('211');

    const orphan: Message = { role: 'tool', content: 'ok', toolCallId: 'gone' };
    expect((await checkedPage(stamp([orphan, ask('a')]), 5)).before).toBeUndefined();
  });
});

describe('历史归并', () => {
  it('同组有些消息缺回合编号时，条目沿用组里首个有值的编号', () => {
    const items = mergeByStamp(
      [
        { role: 'assistant', content: '甲' },
        { role: 'assistant', content: '乙', metadata: { turnId: 't' } },
        { role: 'assistant', content: '丙' },
      ],
      context(),
    );
    expect(items.map(item => item.turnId)).toEqual(['t', 't', 't']);
  });

  it('两轮复用调用编号时各自保留工具前的正文和工具卡', async () => {
    const rows: Message[] = [1, 2].map(n => ({
      role: 'assistant',
      timestamp: n,
      content: '答',
      metadata: { turnId: `turn-${n}`, turnRecord: { outcome: 'replied' } },
      segments: [
        { type: 'text', content: `前言${n}` },
        { type: 'tool_call', callId: 'same', name: 'query', args: {}, result: 'ok' },
        { type: 'text', content: '答' },
      ],
    }));
    const { items } = await readPage(async () => rows);
    expect(items.map(item => (item.kind === 'agent-message' ? item.text : item.kind))).toEqual([
      '前言1',
      'tool-call',
      '答',
      'turn',
      '前言2',
      'tool-call',
      '答',
      'turn',
    ]);
    expect(items.filter(item => item.kind === 'tool-call').map(item => item.turnId)).toEqual(['turn-1', 'turn-2']);
  });

  it('回合记录形状不对或缺少回合编号时，提问照常显示', async () => {
    const rows: Message[] = [
      { role: 'user', content: '甲', metadata: { turnRecord: false } },
      {
        role: 'user',
        content: '乙',
        metadata: { turnId: 't', turnRecord: { outcome: '未知' } },
        segments: [{ type: 'text', content: '丙' }],
      },
      { role: 'user', content: '丁', metadata: { turnRecord: { outcome: 'replied' } } },
    ];
    const { items } = await readPage(async () => rows);
    expect(items).toMatchObject(['甲', '乙', '丁'].map(text => ({ kind: 'user-message', text })));
  });

  it('提问上的坏回合记录不向同轮的工具调用组提供时间线', async () => {
    const metadata = { turnId: 't' };
    const rows: Message[] = [
      {
        role: 'assistant',
        content: null,
        metadata,
        toolCalls: [{ id: 'm', type: 'function', function: { name: 'query', arguments: '{}' } }],
      },
      { role: 'tool', toolCallId: 'm', content: 'ok', metadata: { ...metadata, callId: 'c' } },
      {
        role: 'user',
        content: '提问',
        metadata: { ...metadata, turnRecord: false },
        segments: [{ type: 'tool_call', name: '错项', args: {}, callId: 'c' }],
      },
    ];
    expect((await readPage(async () => rows)).items).toMatchObject([
      { kind: 'tool-call', name: 'query' },
      { kind: 'user-message', text: '提问' },
    ]);
  });

  it('工具开始或结束时间存为 null 时不报耗时，零时刻有效', async () => {
    const rows = [
      {
        role: 'assistant',
        content: '答',
        segments: [
          [100, null],
          [null, 100],
          [0, 100],
        ].map(([startTime, endTime]) => ({
          type: 'tool_call',
          name: 'query',
          args: {},
          startTime,
          endTime,
        })),
      },
    ] as unknown as Message[];
    const { items } = await readPage(async () => rows);
    expect(items.flatMap(item => (item.kind === 'tool-call' ? [item.durationMs] : []))).toEqual([
      undefined,
      undefined,
      100,
    ]);
  });

  it('她发出的附件还原成只有附件的消息，不打断前后的文字回复', () => {
    const entries = merged([
      { role: 'user', content: '画只猫', timestamp: 1 },
      { role: 'assistant', content: '画好了', timestamp: 2 },
      {
        role: 'assistant',
        kind: 'outbound-image',
        content: '[图片: 一只橘猫 | ref:data:/images/cat.png]',
        timestamp: 3,
      },
      {
        role: 'assistant',
        kind: 'outbound-video',
        content: '[视频 | ref:workspace:/out/a-2.mp4]',
        timestamp: 4,
      },
      { role: 'user', content: '好看', timestamp: 5 },
    ]);
    expect(entries).toEqual([
      { kind: 'user', text: '画只猫', files: [] },
      { kind: 'agent', text: '画好了', attachments: [] },
      { kind: 'agent', text: '', attachments: [{ kind: 'image', src: 'data:/images/cat.png' }] },
      { kind: 'agent', text: '', attachments: [{ kind: 'video', src: 'workspace:/out/a-2.mp4' }] },
      { kind: 'user', text: '好看', files: [] },
    ]);
  });

  it('按登记的键写的存档：提问取发言人写的话与附件清单（文件是带句柄的卡片、图片按地址），还原出说话人、通知的种类、回复的模型与 token、工具卡的归组、发出的文件与没收下的回复', async () => {
    const K = WellKnownMetadataKeys;
    const raw: Message[] = [
      {
        role: 'user',
        content: '[甲(7)]: 看看这两个\n〔报告.txt：三页的周报〕\n[图片: 一只橘猫 | ref:data/images/g/cat.png]',
        timestamp: 1,
        metadata: {
          [K.Platform]: 'onebot',
          [K.UserId]: '7',
          [K.Nickname]: '甲',
          [K.SpokenContent]: '看看这两个',
          [K.Attachments]: [
            { kind: 'file', name: '报告.txt', ref: 'workspace:/up/报告.txt' },
            { kind: 'image', name: 'cat.png', ref: 'data:/images/g/cat.png' },
            { kind: 'file', name: '笔记.md' },
          ],
        },
      },
      {
        role: 'assistant',
        content: '我先查',
        timestamp: 2,
        toolCalls: [{ id: 'm1', type: 'function', function: { name: 'search', arguments: '{}' } }],
        metadata: { [K.TurnId]: 't1' },
      },
      {
        role: 'tool',
        content: '结果',
        toolCallId: 'm1',
        timestamp: 3,
        metadata: { [K.TurnId]: 't1', [K.CallId]: 'c1' },
      },
      {
        role: 'assistant',
        content: '查好了',
        timestamp: 4,
        metadata: {
          [K.TurnId]: 't1',
          [K.ModelInfo]: { provider: 'p', model: 'm', promptTokens: 120, cachedPromptTokens: 80, completionTokens: 30 },
        },
      },
      {
        role: 'system',
        kind: WellKnownKinds.OutboundDeliveryFailed,
        content: '[投递回报]',
        timestamp: 5,
        metadata: { [K.TurnId]: 't1', [K.DeliveryError]: '风控' },
      },
      {
        // 占位符里的地址遇到「]」截断、名字里的「]」换成全角，原样的地址与名字记在元数据里
        ...outboundMediaMessage('file', 'workspace:/out/周报].md', { desc: '周报].md', source: 'agent' }),
        timestamp: 6,
        metadata: { [K.Source]: 'webui-server', [K.SentRef]: 'workspace:/out/周报].md', [K.SentName]: '周报].md' },
      },
      {
        role: 'notice',
        kind: 'host-notice',
        content: '报告已生成',
        timestamp: 7,
        metadata: { [K.Source]: 'zz-reporter:1', [K.HostNoticeKind]: 'zz-report' },
      },
    ];
    const memory = { getFullHistory: async () => raw } as unknown as MemoryService;
    const { items } = await readHistory(
      memory,
      'onebot:1:group:2',
      { limit: 100, open: new Map(), skip: () => false },
      { ...context(true), signFile: (uri, name) => `句柄 ${uri} ${name}` },
      { warn: () => {} },
      { stamps: [] },
    );
    expect(items.map(item => [item.kind, item.turnId, item.itemId.startsWith('c1') ? 'c1' : undefined])).toEqual([
      ['user-message', undefined, undefined],
      ['agent-message', 't1', undefined],
      ['tool-call', 't1', 'c1'],
      ['agent-message', 't1', undefined],
      ['agent-message', undefined, undefined],
      ['notice', undefined, undefined],
    ]);
    expect(items[0]).toMatchObject({
      text: '看看这两个',
      attachments: [
        { kind: 'file', name: '报告.txt', src: '句柄 workspace:/up/报告.txt 报告.txt' },
        { kind: 'image', name: 'cat.png', src: 'data:/images/g/cat.png' },
        { kind: 'file', name: '笔记.md' },
      ],
      speaker: { platform: 'onebot', userId: '7', nickname: '甲', owner: false },
    });
    expect(items[2]).toMatchObject({ kind: 'tool-call', result: '结果', status: 'completed' });
    expect(items[3]).toMatchObject({
      text: '查好了',
      model: { provider: 'p', model: 'm', promptTokens: 120, cachedPromptTokens: 80, completionTokens: 30 },
      undelivered: { reason: notAccepted('风控') },
    });
    expect(items[4]).toMatchObject({
      attachments: [{ kind: 'file', name: '周报].md', src: '句柄 workspace:/out/周报].md 周报].md' }],
    });
    expect(items[5]).toMatchObject({ topic: 'zz-report', text: '报告已生成' });
    for (const item of items) expect(SessionItemSchema.safeParse(item).success, item.itemId).toBe(true);
  });

  it('存档工具结果为 null 时按没有结果显示，工具卡符合协议', async () => {
    const stored = [
      {
        role: 'assistant',
        timestamp: 1,
        segments: [{ type: 'tool_call', callId: 'c', name: 'test', args: {}, result: null }],
      },
    ];
    const { items } = await readHistory(
      { getFullHistory: async () => stored } as unknown as MemoryService,
      'r',
      { limit: 1, open: new Map(), skip: () => false },
      context(),
      { warn() {} },
      { stamps: [] },
    );
    expect(items.map(i => i.kind === 'tool-call' && [i.status, i.result])).toEqual([['aborted', undefined]]);
    expect(SessionItemSchema.safeParse(items[0]).success).toBe(true);
  });

  it('单独存档的工具结果为 null 时算没有结果，空字符串仍是已完成的结果', () => {
    const items = mergeByStamp(
      [
        {
          role: 'assistant',
          content: null,
          toolCalls: ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'test', arguments: '{}' } })),
        },
        { role: 'tool', toolCallId: 'a', content: null },
        { role: 'tool', toolCallId: 'b', content: '' },
      ],
      context(),
    );
    expect(items.map(i => i.kind === 'tool-call' && [i.status, i.result])).toEqual([
      ['aborted', undefined],
      ['completed', ''],
    ]);
  });

  it('翻页读到没有回合编号的工具结果，先找齐调用再排页，确实落单的结果不作页首', async () => {
    const ask = (timestamp: number): Message => ({ role: 'user', content: String(timestamp), timestamp });
    const stored: Message[] = [
      ask(1),
      { role: 'assistant', ...callTool('test', {}, 'm'), timestamp: 2 },
      ask(3),
      ask(4),
      { role: 'tool', toolCallId: 'm', content: '结果', timestamp: 5 },
      ask(6),
    ];
    const memory = { getFullHistory: async (_: string, n: number) => stored.slice(-n) } as unknown as MemoryService;
    const page = (limit: number) =>
      readHistory(memory, 'r', { limit, open: new Map(), skip: () => false }, context(), { warn() {} }, { stamps: [] });
    expect((await page(3)).items.map(item => item.itemId)).toEqual(['3', '4', '6']);
    stored.splice(1, 1);
    expect((await page(2)).before).toBe('4');
  });

  it('翻页时读完与否按读回的条数判：getFullHistory 按位置数，事件标记也占条数，字段不对、不进历史的那条也数；读回的少于要的条数就是读完了', async () => {
    const K = WellKnownMetadataKeys;
    const asked = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
    const silent = (turnId: string, timestamp: number): Message => ({
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      timestamp,
      metadata: { [K.TurnId]: turnId, [K.TurnRecord]: { outcome: 'silent' } },
    });
    // 没回话的两轮，每条提问之后跟一条只带回合记录的事件标记；第二轮之后她发了一张图（带 kind 的对话消息），平台记下一条经工具
    // 发出的消息没送达（role 为 system 的对话消息，不成条目），还有一条字段不对的（不进历史）
    const stored: Message[] = [
      asked('<甲>', 1),
      silent('t1', 2),
      asked('<乙>', 3),
      { ...outboundMediaMessage('image', 'data:/images/cat.png', { source: 'agent' }), timestamp: 4 },
      {
        role: 'system',
        kind: WellKnownKinds.OutboundDeliveryFailed,
        content: '<没送达>',
        timestamp: 5,
        metadata: { [K.CallId]: 'c1' },
      },
      { role: 'user', content: 42, timestamp: 6 } as unknown as Message,
      silent('t2', 7),
    ];
    const shape = (items: SessionItem[]) =>
      items.map(i => (i.kind === 'turn' ? i.turnId : 'text' in i && i.text !== '' ? i.text : i.kind));
    const pages = [];
    let before: string | undefined;
    do {
      const page = await checkedPage(stored, 2, before);
      pages.push([shape(page.items), page.readAll]);
      before = page.before;
    } while (before !== undefined);
    expect(pages).toEqual([
      [['t2'], false],
      [['<乙>', 'agent-message'], false],
      [['<甲>', 't1'], true],
    ]);
  });

  it('存档里的附件清单与发言人写的话按类型取：不是数组、种类不认识、名字与地址不是字符串的项不认，描述用了存下的只认 true、没有描述的不带，空串的发言照样是发言', () => {
    const K = WellKnownMetadataKeys;
    const items = mergeByStamp(
      [
        {
          role: 'user',
          content: '[图片描述] 一只猫',
          timestamp: 1,
          metadata: {
            [K.SpokenContent]: '',
            [K.Attachments]: [
              { kind: 'image', name: 7, ref: 'data:/images/cat.png' },
              { kind: 'sticker', ref: 'data:/x' },
              'data:/y',
              null,
              { kind: 'file', ref: 9 },
              { kind: 'audio', ref: 'data:/a.wav', description: '你好', descriptionReused: true },
              { kind: 'audio', ref: 'data:/b.wav', description: '再见', descriptionReused: 'yes' },
              { kind: 'audio', ref: 'data:/c.wav', descriptionReused: true },
            ],
          },
        },
        { role: 'user', content: '只有字', timestamp: 2, metadata: { [K.SpokenContent]: 3, [K.Attachments]: 'x' } },
      ],
      context(),
    );
    expect(items.map(item => item.kind === 'user-message' && [item.text, item.attachments])).toEqual([
      [
        '',
        [
          { kind: 'image', src: 'data:/images/cat.png' },
          { kind: 'file' },
          { kind: 'audio', src: 'data:/a.wav', description: '你好', descriptionReused: true },
          { kind: 'audio', src: 'data:/b.wav', description: '再见' },
          { kind: 'audio', src: 'data:/c.wav' },
        ],
      ],
      ['只有字', []],
    ]);
    for (const item of items) expect(SessionItemSchema.safeParse(item).success).toBe(true);
  });

  it('提问的文字去掉已按附件画出来的那些附件占位（带描述的也算）与它们留下的首尾空白；清单里没有的占位、不认的项对应的占位照留', () => {
    const K = WellKnownMetadataKeys;
    const A = 'attachments:/s/image.a.jpg';
    const B = 'attachments:/s/image.b.jpg';
    const V = 'attachments:/s/video.c.mp4';
    const items = mergeByStamp(
      [
        {
          role: 'user',
          content: `[甲(7)]: 看这个 [图片 | ref:${A}]\n[图片 | ref:${B}]`,
          timestamp: 1,
          metadata: {
            [K.SpokenContent]: `看这个 [图片 | ref:${A}]\n[图片 | ref:${B}]`,
            [K.Attachments]: [{ kind: 'image', ref: A }],
          },
        },
        {
          role: 'user',
          content: `[甲(7)]: [图片: 一只猫 | ref:${A}][视频 | ref:${V}]`,
          timestamp: 2,
          metadata: {
            [K.SpokenContent]: `[图片: 一只猫 | ref:${A}][视频 | ref:${V}]`,
            [K.Attachments]: [
              { kind: 'image', ref: A },
              { kind: 'video', ref: V },
            ],
          },
        },
        {
          role: 'user',
          content: `[甲(7)]: 看<forward id="F1">[合并转发消息]</forward> [图片 | ref:${A}] [文件 | ref:${A}]`,
          timestamp: 3,
          metadata: {
            [K.SpokenContent]: `看<forward id="F1">[合并转发消息]</forward> [图片 | ref:${A}] [文件 | ref:${A}]`,
            [K.Forwards]: [{ id: 'F1' }],
            [K.Attachments]: [
              { kind: 'image', ref: A },
              { kind: 'sticker', ref: A },
            ],
          },
        },
      ],
      context(),
    );
    expect(items.map(item => item.kind === 'user-message' && item.text)).toEqual([
      `看这个 \n[图片 | ref:${B}]`,
      '',
      `看  [文件 | ref:${A}]`,
    ]);
    for (const item of items) expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it('提问随附的转发：文字去掉转发的占位（同一段出现几次都去掉）与它留下的首尾空白，转发另成 forwards（只带事实）；Forwards 按类型取，条数、参与者与文字不合形状的当没有事实，没列出的人数与截断标志不合的只丢这一项；没有转发的文字原样', () => {
    const K = WellKnownMetadataKeys;
    const ENV = '<forward id="F1" count=1 participants="丙(3)">\n1. 丙(3): 你好\n</forward>';
    const FACTS = { count: 1, participants: ['丙(3)'], text: '1. 丙(3): 你好' };
    const items = mergeByStamp(
      [
        {
          role: 'user',
          content: `[甲(7)]: 看看\n${ENV}<forward id="F2">[合并转发消息：展开过程出错]</forward>`,
          timestamp: 1,
          metadata: {
            [K.SpokenContent]:
              '看看\n<forward id="F1">[合并转发消息]</forward><forward id="F2">[合并转发消息]</forward>',
            [K.Forwards]: [
              { id: 'F1', facts: FACTS },
              { id: 'F2' },
              { id: 'F3', facts: { count: '2', participants: ['丙'], text: '在' } },
              { id: 'F4', facts: { ...FACTS, participants: ['丙', 3] } },
              { id: 'F5', facts: { ...FACTS, unlisted: null } },
              { id: 'F6', facts: { ...FACTS, unlisted: '3' } },
              { id: 'F7', facts: { ...FACTS, cutOff: 'yes' } },
              { id: 3 },
              'x',
            ],
          },
        },
        {
          role: 'user',
          content: `[甲(7)]: 看${ENV}再看${ENV}`,
          timestamp: 2,
          metadata: {
            [K.SpokenContent]:
              '看<forward id="F1">[合并转发消息]</forward>再看<forward id="F1">[合并转发消息]</forward>',
            [K.Forwards]: [{ id: 'F1', facts: FACTS }],
          },
        },
        {
          role: 'user',
          content: '[甲(7)]:  只有字 ',
          timestamp: 3,
          metadata: { [K.SpokenContent]: ' 只有字 ', [K.Forwards]: 'x' },
        },
      ],
      context(),
    );
    expect(items.map(item => item.kind === 'user-message' && [item.text, item.forwards])).toEqual([
      ['看看', [{ facts: FACTS }, {}, {}, {}, { facts: FACTS }, { facts: FACTS }, { facts: FACTS }]],
      ['看再看', [{ facts: FACTS }]],
      [' 只有字 ', undefined],
    ]);
    for (const item of items) expect(SessionItemSchema.parse(item)).toEqual(item);
  });

  it('提问的文字里适配器写下的 @ 标记写成「@名字」（@她、@别人、@全体、没有 id 的旧写法都是，带附件、带转发的也换）；手打的标记（起始字符已换成全角）照原样，没有转发与附件时首尾空白照留', () => {
    const K = WellKnownMetadataKeys;
    const items = mergeByStamp(
      [
        {
          role: 'user',
          content: '[小林(20001)]: <at self id="10000">10000</at> 帮我写个表，<at id="20002">小周</at> 也看看',
          timestamp: 1,
          metadata: {
            [K.SpokenContent]: '<at self id="10000">10000</at> 帮我写个表，<at id="20002">小周</at> 也看看',
          },
        },
        {
          role: 'user',
          content: '[小林(20001)]:  <at>all</at> 开会 <at>20003</at>，＜at self id="10000">假的</at> ',
          timestamp: 2,
          metadata: { [K.SpokenContent]: ' <at>all</at> 开会 <at>20003</at>，＜at self id="10000">假的</at> ' },
        },
        {
          role: 'user',
          content: '[小林(20001)]: <at self id="10000">小爱</at> 看图 [图片 | ref:attachments:/s/a.jpg]',
          timestamp: 3,
          metadata: {
            [K.SpokenContent]: '<at self id="10000">小爱</at> 看图 [图片 | ref:attachments:/s/a.jpg]',
            [K.Attachments]: [{ kind: 'image', ref: 'attachments:/s/a.jpg' }],
          },
        },
        {
          role: 'user',
          content: '[小林(20001)]: <at id="20002">小周</at><forward id="F1">[合并转发消息]</forward>',
          timestamp: 4,
          metadata: {
            [K.SpokenContent]: '<at id="20002">小周</at><forward id="F1">[合并转发消息]</forward>',
            [K.Forwards]: [{ id: 'F1' }],
          },
        },
      ],
      context(),
    );
    expect(items.map(item => item.kind === 'user-message' && item.text)).toEqual([
      '@10000 帮我写个表，@小周 也看看',
      ' @all 开会 @20003，＜at self id="10000">假的</at> ',
      '@小爱 看图',
      '@小周',
    ]);
  });

  it('旧格式的工具调用组：思考前置、中间的话、工具结果回填到调用上，每条回复各成一条，最后一条是回复', () => {
    const entries = merged([
      { role: 'user', content: '查一下', timestamp: 1 },
      {
        role: 'assistant',
        content: '我先查',
        reasoningContent: '想想',
        timestamp: 2,
        toolCalls: [{ id: 'a', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }],
      },
      { role: 'tool', content: '结果一', toolCallId: 'a', timestamp: 3 },
      {
        role: 'assistant',
        content: null,
        timestamp: 4,
        toolCalls: [{ id: 'b', type: 'function', function: { name: 'read', arguments: '坏的 JSON' } }],
      },
      { role: 'tool', content: '结果二', toolCallId: 'b', timestamp: 5 },
      { role: 'assistant', content: '再想想', reasoningContent: '还要', timestamp: 6 },
      { role: 'assistant', content: '查好了', timestamp: 7, metadata: { modelInfo: { provider: 'p', model: 'm' } } },
      { role: 'user', content: '谢谢', timestamp: 8 },
    ]);
    expect(entries).toEqual([
      { kind: 'user', text: '查一下', files: [] },
      { kind: 'reasoning', text: '想想还要' },
      { kind: 'agent', text: '我先查', attachments: [] },
      { kind: 'tool', name: 'search', args: { q: 'x' }, result: '结果一' },
      { kind: 'tool', name: 'read', args: {}, result: '结果二' },
      { kind: 'agent', text: '再想想', attachments: [] },
      { kind: 'agent', text: '查好了', attachments: [], model: { provider: 'p', model: 'm' } },
      { kind: 'user', text: '谢谢', files: [] },
    ]);
  });

  it('旧格式 dispatch 存档的工具卡取真实名和内层参数，provider 调用原样保留', () => {
    const assistant: Message = {
      role: 'assistant',
      content: null,
      timestamp: 1,
      toolCalls: [
        {
          id: 'd',
          type: 'function',
          function: { name: 'dispatch_tool', arguments: '{"name":"read_file","args":{"path":"a.txt"}}' },
        },
      ],
    };
    const result: Message = {
      role: 'tool',
      content: '内容',
      toolCallId: 'd',
      timestamp: 2,
      metadata: {
        [WellKnownMetadataKeys.CallId]: 'real-call',
        [WellKnownMetadataKeys.ActualToolName]: 'read_file',
        [WellKnownMetadataKeys.ActualToolArguments]: { path: 'a.txt' },
      },
    };
    expect(merged([assistant, result])).toEqual([
      { kind: 'tool', name: 'read_file', args: { path: 'a.txt' }, result: '内容' },
    ]);
    expect(assistant.toolCalls?.[0].function.name).toBe('dispatch_tool');
    expect(assistant.toolCalls?.[0].function.arguments).toBe('{"name":"read_file","args":{"path":"a.txt"}}');
  });

  it('回复的模型与 token 按类型取：存档里是 null 或空串的（存储把 undefined 存成 null）当没有，条目照样过协议的校验', () => {
    const items = mergeByStamp(
      [
        { role: 'user', content: '在吗', timestamp: 1 },
        {
          role: 'assistant',
          content: '在',
          timestamp: 2,
          metadata: {
            modelInfo: { provider: 'p', model: '', promptTokens: null, cachedPromptTokens: '80', completionTokens: 30 },
          },
        },
      ],
      context(),
    );
    const reply = items.find(item => item.kind === 'agent-message');
    expect(reply?.kind === 'agent-message' && reply.model).toStrictEqual({
      provider: 'p',
      model: undefined,
      promptTokens: undefined,
      cachedPromptTokens: undefined,
      completionTokens: 30,
    });
    for (const item of items) expect(SessionItemSchema.safeParse(item).success).toBe(true);
  });

  it('翻页的边界落在一轮中间（插进来的输入、组外的消息）时往前扩到这一轮的开头：一页不从一轮中间开始，同一轮的话与工具卡不在两页各出一遍', async () => {
    const K = WellKnownMetadataKeys;
    const inTurn = (entry?: string) => ({ [K.TurnId]: 't1', ...(entry ? { [K.TurnEntry]: entry } : {}) });
    const stored: Message[] = [
      { role: 'user', content: '<更早>', timestamp: 1 },
      { role: 'user', content: '<问>', timestamp: 2, metadata: inTurn('opened') },
      {
        role: 'assistant',
        content: '先查',
        timestamp: 3,
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'search', arguments: '{}' } }],
        metadata: inTurn(),
      },
      { role: 'tool', content: '结果', toolCallId: 'c1', timestamp: 4, metadata: { ...inTurn(), [K.CallId]: 'c1' } },
      { role: 'user', content: '<补一句>', timestamp: 5, metadata: inTurn('joined') },
      {
        role: 'assistant',
        content: '好了',
        timestamp: 6,
        metadata: inTurn(),
        segments: [
          { type: 'text', content: '先查' },
          { type: 'tool_call', name: 'search', args: {}, result: '结果', callId: 'c1', startTime: 10, endTime: 15 },
          { type: 'text', content: '好了' },
        ],
      },
    ];
    const getFullHistory = async (_sessionId: string, limit: number) => stored.slice(-limit);
    const shapes: string[][] = [];
    let before: string | undefined;
    do {
      const page = await readHistory(
        { getFullHistory } as unknown as MemoryService,
        'zz',
        { before, limit: 2, open: new Map(), skip: () => false },
        context(),
        { warn: () => {} },
        { stamps: [] },
      );
      shapes.push(
        page.items.map(i => (i.kind === 'tool-call' ? `tool:${i.name}` : 'text' in i ? String(i.text) : i.kind)),
      );
      before = page.before;
    } while (before !== undefined);
    expect(shapes).toEqual([['<问>', '先查', 'tool:search', '<补一句>', '好了'], ['<更早>']]);
  });

  it('新格式：最后一条带时间线的回复覆盖前面按旧格式落库的工具调用组', () => {
    const entries = merged([
      { role: 'user', content: '查一下', timestamp: 1 },
      {
        role: 'assistant',
        content: null,
        timestamp: 2,
        toolCalls: [{ id: 'a', type: 'function', function: { name: 'search', arguments: '{}' } }],
      },
      { role: 'tool', content: '结果', toolCallId: 'a', timestamp: 3, metadata: { callId: 'c' } },
      {
        role: 'assistant',
        content: '好了',
        timestamp: 4,
        metadata: { turnId: 't', modelInfo: { provider: 'p', model: 'm' } },
        segments: [
          { type: 'reasoning_text', content: '想' },
          { type: 'reasoning_text', content: '想' },
          { type: 'text', content: '我先查' },
          { type: 'tool_call', name: 'search', callId: 'c', args: {}, result: '结果', startTime: 10, endTime: 15 },
          { type: 'text', content: '好了' },
        ],
      },
    ]);
    expect(entries).toEqual([
      { kind: 'user', text: '查一下', files: [] },
      { kind: 'reasoning', text: '想想' },
      { kind: 'agent', text: '我先查', attachments: [] },
      { kind: 'tool', name: 'search', args: {}, result: '结果' },
      { kind: 'agent', text: '好了', attachments: [], model: { provider: 'p', model: 'm' } },
    ]);
  });

  it('时间线里记了时刻的思考段各是一步（与实时推送一样）：时刻取它第一段到的时刻，带用时与记下的 token；没记时刻的照旧接在前一段思考后面', () => {
    const items = mergeByStamp(
      [
        { role: 'user', content: '查一下', timestamp: 1 },
        {
          role: 'assistant',
          content: '好了',
          timestamp: 9000,
          segments: [
            { type: 'reasoning_text', content: '先想', startTime: 1000, endTime: 1800, tokens: 42 },
            { type: 'reasoning_text', content: '再想', startTime: 3000, endTime: 3300 },
            { type: 'text', content: '好了' },
          ],
        },
        { role: 'user', content: '再查一下', timestamp: 9100 },
        {
          role: 'assistant',
          content: '旧的',
          timestamp: 9500,
          segments: [
            { type: 'reasoning_text', content: '旧' },
            { type: 'reasoning_text', content: '数据' },
            { type: 'text', content: '旧的' },
          ],
        },
      ],
      context(),
    );
    expect(
      items
        .flatMap(item => (item.kind === 'reasoning' ? [SessionItemSchema.parse(item)] : []))
        .map(item => {
          const { itemId: _id, ...rest } = item;
          return rest;
        }),
    ).toEqual([
      { kind: 'reasoning', at: 1000, text: '先想', durationMs: 800, tokens: 42 },
      { kind: 'reasoning', at: 3000, text: '再想', durationMs: 300 },
      { kind: 'reasoning', at: 9500, text: '旧数据' },
    ]);
  });

  it('思考段的时刻与 token 按类型取：存档里是 null（存储把 undefined 存成 null）或不是有限数的当没有，条目照样过协议的校验', () => {
    const reply = (timestamp: number, thought: Record<string, unknown>): Message => ({
      role: 'assistant',
      content: '好了',
      timestamp,
      segments: [{ type: 'reasoning_text', ...thought } as never, { type: 'text', content: '好了' }],
    });
    const items = mergeByStamp(
      [
        { role: 'user', content: '在吗', timestamp: 1 },
        reply(2, { content: '甲', startTime: null, endTime: null, tokens: null }),
        { role: 'user', content: '再问', timestamp: 3 },
        reply(4, { content: '乙', startTime: 1000, endTime: '1800', tokens: '5' }),
        { role: 'user', content: '又问', timestamp: 5 },
        reply(6, { content: '丙', startTime: '1000', endTime: 1800 }),
      ],
      context(),
    );
    expect(
      items
        .flatMap(item => (item.kind === 'reasoning' ? [SessionItemSchema.parse(item)] : []))
        .map(item => {
          const { itemId: _id, ...rest } = item;
          return rest;
        }),
    ).toEqual([
      { kind: 'reasoning', at: 2, text: '甲' },
      { kind: 'reasoning', at: 1000, text: '乙' },
      { kind: 'reasoning', at: 6, text: '丙' },
    ]);
  });

  it('系统消息只留压缩分隔线，平台事件按通知显示，孤立的工具结果跳过', () => {
    const entries = merged([
      { role: 'system', content: '对话已压缩', kind: 'event-marker', timestamp: 1 },
      { role: 'system', content: '不显示', timestamp: 2 },
      { role: 'notice', kind: 'poke', content: '小明戳了戳你', timestamp: 3 },
      { role: 'tool', content: '孤立', toolCallId: 'x', timestamp: 4 },
      {
        role: 'notice',
        kind: 'host-notice',
        content: '报告已生成',
        timestamp: 5,
        metadata: { hostNoticeKind: 'zz-report' },
      },
    ]);
    expect(entries).toEqual([
      { kind: 'notice', text: '对话已压缩' },
      { kind: 'notice', text: '小明戳了戳你' },
      { kind: 'notice', text: '报告已生成' },
    ]);
  });

  it('宿主通知带通知的 id 与给界面的事实（按登记的键取）：事实里不是字符串或有限数的项不认，id 不是字符串、事实不是对象的当没有', () => {
    const K = WellKnownMetadataKeys;
    const notice = (timestamp: number, metadata: Record<string, unknown>): Message => ({
      role: 'notice',
      kind: 'host-notice',
      content: '写给模型的那句话',
      timestamp,
      metadata: { [K.HostNoticeKind]: 'zz-kind', ...metadata },
    });
    const items = mergeByStamp(
      [
        notice(1, {
          [K.HostNoticeId]: 'bg_1',
          [K.HostNoticeFacts]: {
            tool: 'zz_tool',
            status: 'failed',
            exitCode: 2,
            durationMs: 1500,
            zzNull: null,
            zzNested: { a: 1 },
            zzNaN: Number.NaN,
          },
        }),
        notice(2, { [K.HostNoticeId]: 7, [K.HostNoticeFacts]: 'zz' }),
        notice(3, { [K.HostNoticeFacts]: { zzList: [1] } }),
      ],
      context(),
    );
    expect(items.map(item => item.kind === 'notice' && [item.topic, item.text, item.noticeId, item.facts])).toEqual([
      ['zz-kind', '写给模型的那句话', 'bg_1', { tool: 'zz_tool', status: 'failed', exitCode: 2, durationMs: 1500 }],
      ['zz-kind', '写给模型的那句话', undefined, undefined],
      ['zz-kind', '写给模型的那句话', undefined, undefined],
    ]);
    for (const item of items) expect(SessionItemSchema.safeParse(item).success, item.itemId).toBe(true);
  });
});

describe('服务端归并的条目', () => {
  it.each([
    [2, 'failed'],
    [0, 'completed'],
    ['2', 'completed'],
  ] as const)('工具撤下后按存档退出码 %j 判定结果，不补命令展示', (exitCode, status) => {
    const args = { command: 'example' };
    const result = JSON.stringify({ stdout: '', stderr: '', exitCode });
    const items = mergeByStamp(
      [
        { role: 'assistant', timestamp: 1, ...callTool('exec', args, 'p') },
        { role: 'tool', timestamp: 2, toolCallId: 'p', content: result, metadata: { callId: 'c', exitCode } },
        {
          role: 'assistant',
          timestamp: 3,
          content: '答',
          segments: [
            { type: 'tool_call', name: 'exec', args, callId: 'c', result },
            { type: 'text', content: '答' },
          ],
        },
      ],
      context(),
    );
    const card = items.find(item => item.kind === 'tool-call');
    expect(card?.status).toBe(status);
    expect(card?.display).toBeUndefined();
  });

  it('旧格式里并行的几次工具调用：结果按 toolCallId 对回各自的调用，不按位置填', () => {
    const raw: Message[] = [
      {
        role: 'assistant',
        content: null,
        timestamp: 1,
        toolCalls: [
          { id: 'a', type: 'function', function: { name: 'search', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: '搜索结果', toolCallId: 'a', timestamp: 2 },
      { role: 'tool', content: '读到的内容', toolCallId: 'b', timestamp: 3 },
      { role: 'tool', content: '对不上调用的结果', toolCallId: 'x', timestamp: 4 },
    ];
    const calls = mergeByStamp(raw, context()).filter(i => i.kind === 'tool-call');
    expect(calls.map(i => i.kind === 'tool-call' && [i.name, i.result, i.status])).toEqual([
      ['search', '搜索结果', 'completed'],
      ['read', '读到的内容', 'completed'],
    ]);
  });

  it('工具卡以 callId 为 id，同轮时间线没记的调用也保留，没有 callId 的按组编号', () => {
    const raw: Message[] = [
      { role: 'user', content: '问', timestamp: 1 },
      {
        role: 'assistant',
        content: null,
        timestamp: 2,
        metadata: { turnId: 't' },
        toolCalls: [
          { id: 'm1', type: 'function', function: { name: 'search', arguments: '{}' } },
          { id: 'm2', type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: '结果', toolCallId: 'm1', timestamp: 3, metadata: { callId: 'call-1' } },
      { role: 'tool', content: '内容', toolCallId: 'm2', timestamp: 4 },
      { role: 'user', content: '再问', timestamp: 5 },
      {
        role: 'assistant',
        content: '答',
        timestamp: 6,
        metadata: { turnId: 't' },
        segments: [
          { type: 'tool_call', name: 'search', args: {}, result: '结果', callId: 'call-2' },
          { type: 'text', content: '答' },
        ],
      },
    ];
    const calls = mergeByStamp(raw, context()).filter(i => i.kind === 'tool-call');
    expect(calls.map(i => i.itemId)).toEqual(['call-1', '2/1', 'call-2']);
  });

  it('工具卡带按工具定义解析好的展示：两种存档格式都按工具名与参数解析，解析不出的不给', () => {
    const raw: Message[] = [
      {
        role: 'assistant',
        content: null,
        timestamp: 1,
        toolCalls: [
          { id: 'a', type: 'function', function: { name: 'exec', arguments: '{"command":"ls"}' } },
          { id: 'b', type: 'function', function: { name: 'search', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: 'a.txt', toolCallId: 'a', timestamp: 2 },
      { role: 'tool', content: '结果', toolCallId: 'b', timestamp: 3 },
      { role: 'user', content: '再来', timestamp: 4 },
      {
        role: 'assistant',
        content: '好',
        timestamp: 5,
        segments: [
          { type: 'tool_call', name: 'exec', args: { command: 'pwd' }, result: '/', callId: 'c2' },
          { type: 'text', content: '好' },
        ],
      },
    ];
    const items = mergeByStamp(raw, {
      ...context(),
      declared: tool =>
        tool === 'exec' ? { display: { kind: 'command', fields: { command: 'command' } } } : undefined,
    });
    expect(items.flatMap(i => (i.kind === 'tool-call' ? [[i.name, i.display]] : []))).toEqual([
      ['exec', { kind: 'command', command: 'ls' }],
      ['search', undefined],
      ['exec', { kind: 'command', command: 'pwd' }],
    ]);
  });

  it('工具参数不是对象（null、数组、原始值）时按空参数显示，两种存档格式都是', () => {
    const raw: Message[] = [
      {
        role: 'assistant',
        content: null,
        timestamp: 1,
        toolCalls: [
          { id: 'a', type: 'function', function: { name: 'x', arguments: 'null' } },
          { id: 'b', type: 'function', function: { name: 'x', arguments: '[1]' } },
          { id: 'c', type: 'function', function: { name: 'x', arguments: '7' } },
        ],
      },
      { role: 'user', content: '再来', timestamp: 2 },
      {
        role: 'assistant',
        content: '好',
        timestamp: 3,
        segments: [{ type: 'tool_call', name: 'x', args: null as unknown as Record<string, unknown>, result: 'ok' }],
      },
    ];
    const items = mergeByStamp(raw, context());
    expect(items.filter(i => i.kind === 'tool-call').map(i => i.kind === 'tool-call' && i.args)).toEqual([
      {},
      {},
      {},
      {},
    ]);
    for (const item of items) expect(SessionItemSchema.safeParse(item).success, item.itemId).toBe(true);
  });

  it('房间里工具调用之前她说的话没有发进群，标「未发出」；owner 自己的会话不标', () => {
    const raw: Message[] = [
      {
        role: 'assistant',
        content: '查好了',
        timestamp: 1,
        segments: [
          { type: 'text', content: '我先查' },
          { type: 'tool_call', name: 'search', args: {}, result: 'ok' },
          { type: 'text', content: '再查一项' },
          { type: 'tool_call', name: 'search', args: {}, result: 'ok' },
          { type: 'text', content: '查好了' },
        ],
      },
      { role: 'user', content: '再看看', timestamp: 2 },
      {
        role: 'assistant',
        content: '我再看看',
        timestamp: 3,
        toolCalls: [{ id: 'a', type: 'function', function: { name: 'search', arguments: '{}' } }],
      },
      { role: 'tool', content: 'ok', toolCallId: 'a', timestamp: 4 },
    ];
    const said = (room: boolean) =>
      mergeByStamp(raw, context(room)).flatMap(i =>
        i.kind === 'agent-message' ? [[i.text, toSource(i.undelivered?.reason)]] : [],
      );
    expect(said(true)).toEqual([
      ['我先查', expect.stringContaining('调用工具之前')],
      ['再查一项', expect.stringContaining('调用工具之前')],
      ['查好了', undefined],
      ['我再看看', expect.stringContaining('调用工具之前')],
    ]);
    expect(said(false).map(([, reason]) => reason)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('房间里没过定稿校验的几版标「没有发出」与原因，重试那一版是空的另出一条通知；没落库回复的一轮从回合记录的标记带的时间线还原，最后没过校验之外的话按结局标；owner 自己的会话不标', () => {
    const record = (turnId: string, outcome: string) => ({
      [WellKnownMetadataKeys.TurnId]: turnId,
      [WellKnownMetadataKeys.TurnRecord]: { outcome, from: 0 },
    });
    const raw: Message[] = [
      { role: 'user', content: '在吗', timestamp: 1, metadata: { [WellKnownMetadataKeys.TurnId]: 't1' } },
      {
        role: 'assistant',
        content: '{"message":"在"}',
        timestamp: 2,
        segments: [
          { type: 'text', content: '我先查' },
          { type: 'tool_call', name: 'search', args: {}, result: 'ok' },
          { type: 'text', content: '不是 JSON' },
          { type: 'rejected', reason: 'JSON 解析失败' },
          { type: 'text', content: '{"message":"在"}' },
        ],
        metadata: { ...record('t1', 'replied'), [WellKnownMetadataKeys.VisibleContent]: '在' },
      },
      { role: 'user', content: '人呢', timestamp: 3, metadata: { [WellKnownMetadataKeys.TurnId]: 't2' } },
      {
        role: 'system',
        kind: WellKnownKinds.EventMarker,
        content: '',
        timestamp: 4,
        segments: [
          { type: 'text', content: '又不是 JSON' },
          { type: 'rejected', reason: { i18n: 'zz-test', key: 'bad', source: '格式不对' } },
          { type: 'text', content: '' },
          { type: 'rejected', reason: '回复是空的' },
        ],
        metadata: record('t2', 'silent'),
      },
      {
        role: 'system',
        kind: WellKnownKinds.EventMarker,
        content: '',
        timestamp: 5,
        segments: [{ type: 'text', content: '说到一半' }],
        metadata: record('t3', 'aborted'),
      },
    ];
    const shown = (room: boolean) =>
      mergeByStamp(raw, context(room)).flatMap(i =>
        i.kind === 'agent-message'
          ? [['agent', i.text, toSource(i.undelivered?.reason)]]
          : i.kind === 'notice'
            ? [['notice', toSource(i.text)]]
            : i.kind === 'turn'
              ? [['turn', i.outcome]]
              : [],
      );
    expect(shown(true)).toEqual([
      ['agent', '我先查', '没有发出：调用工具之前说的话不发到房间里'],
      ['agent', '不是 JSON', '没有发出：JSON 解析失败'],
      ['agent', '在', undefined],
      ['turn', 'replied'],
      ['agent', '又不是 JSON', '没有发出：格式不对'],
      ['notice', '有一版回复是空的，没有发出：回复是空的'],
      ['turn', 'silent'],
      ['agent', '说到一半', '没有发出：这一轮已停止'],
      ['turn', 'aborted'],
    ]);
    expect(shown(false)).toEqual([
      ['agent', '我先查', undefined],
      ['agent', '不是 JSON', undefined],
      ['agent', '在', undefined],
      ['turn', 'replied'],
      ['agent', '又不是 JSON', undefined],
      ['turn', 'silent'],
      ['agent', '说到一半', undefined],
      ['turn', 'aborted'],
    ]);
  });

  it('回复记了可见正文（经结构化输出）：正文写可见正文，raw 带模型交出的信封原样；没记的回复没有 raw', () => {
    const raw: Message[] = [
      { role: 'user', content: '在吗', timestamp: 1 },
      {
        role: 'assistant',
        content: '{"mood":"平静","message":"在"}',
        timestamp: 2,
        metadata: { [WellKnownMetadataKeys.VisibleContent]: '在' },
      },
      { role: 'user', content: '人呢', timestamp: 3 },
      { role: 'assistant', content: '来了', timestamp: 4 },
    ];
    expect(mergeByStamp(raw, context()).flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.raw]] : []))).toEqual([
      ['在', '{"mood":"平静","message":"在"}'],
      ['来了', undefined],
    ]);
  });

  it('回合记录不带时间线（旧存档）：不与这一轮的工具调用组成一组，话与工具卡的时刻照它们自己那条的', () => {
    const turn = { [WellKnownMetadataKeys.TurnId]: 't9' };
    const raw: Message[] = [
      { role: 'user', content: '查一下', timestamp: 10, metadata: turn },
      {
        role: 'assistant',
        content: '我查一下',
        toolCalls: [{ id: 'c9', type: 'function', function: { name: 'read', arguments: '{}' } }],
        timestamp: 11,
        metadata: turn,
      },
      { role: 'tool', content: 'ok', toolCallId: 'c9', timestamp: 12, metadata: turn },
      {
        role: 'system',
        kind: WellKnownKinds.EventMarker,
        content: '',
        timestamp: 13,
        metadata: { ...turn, [WellKnownMetadataKeys.TurnRecord]: { outcome: 'aborted', from: 0 } },
      },
    ];
    expect(mergeByStamp(raw, context(true)).map(i => [i.kind, i.at])).toEqual([
      ['user-message', 10],
      ['agent-message', 11],
      ['tool-call', 11],
      ['turn', 13],
    ]);
  });

  it('组外的工具结果（调用不在存档里）：不与之后的回复成一组，回复的条目 id 照它自己那条的', () => {
    const turn = { [WellKnownMetadataKeys.TurnId]: 't8' };
    const raw: Message[] = [
      { role: 'user', content: '在吗', timestamp: 20, metadata: turn },
      { role: 'tool', content: 'ok', toolCallId: 'gone', timestamp: 21, metadata: turn },
      { role: 'assistant', content: '在', timestamp: 22, metadata: turn },
    ];
    expect(mergeByStamp(raw, context()).map(i => [i.kind, i.itemId])).toEqual([
      ['user-message', '20'],
      ['agent-message', '22/0'],
    ]);
  });

  describe('一轮的时间线有三次调用，第一次的结果没写下', () => {
    const turn = { [WellKnownMetadataKeys.TurnId]: 't' };
    const call = (n: number, timestamp: number): Message => ({
      role: 'assistant',
      ...callTool('probe', {}, `x${n}`),
      timestamp,
      metadata: turn,
    });
    const result = (n: number, timestamp: number): Message => ({
      role: 'tool',
      content: `r${n}`,
      toolCallId: `x${n}`,
      timestamp,
      metadata: { ...turn, [WellKnownMetadataKeys.CallId]: `c${n}` },
    });
    const segments = [1, 2, 3].flatMap((n): ContentSegment[] => [
      { type: 'text', content: '一二三'[n - 1] },
      { type: 'tool_call', callId: `c${n}`, name: 'probe', args: {}, result: `r${n}` },
    ]);
    const final = (timestamp: number): Message => ({
      role: 'assistant',
      content: '完',
      timestamp,
      segments: [...segments, { type: 'text', content: '完' }],
      metadata: turn,
    });
    const said = (text: string): Entry => ({ kind: 'agent', text, attachments: [] });
    const card = (n: number): Entry => ({ kind: 'tool', name: 'probe', args: {}, result: `r${n}` });

    it('按读到的切的页里它从第二次调用开始：时间线从这一页的第一次调用前面画起，被别的消息隔开的后一组接着画，没写下结果的调用照样画出', () => {
      const raw = [call(2, 2), result(2, 3), { role: 'user', content: '路过', timestamp: 4 }, call(3, 5), final(6)];
      expect(mergeByStamp(raw, context(), true).map(fromItem)).toEqual([
        said('二'),
        card(2),
        { kind: 'user', text: '路过', files: [] },
        said('三'),
        card(3),
        said('完'),
      ]);
    });

    it('读到了存档开头的一页：从头画出整轮，第一次调用照样画出', async () => {
      const raw = [call(1, 1), call(2, 2), result(2, 3), call(3, 4), result(3, 5), final(6)];
      expect((await readPage(async () => raw)).items.map(fromItem)).toEqual([
        said('一'),
        card(1),
        said('二'),
        card(2),
        said('三'),
        card(3),
        said('完'),
      ]);
    });
  });

  it('条目带回合 id、说话人与 notice 的种类；同一份存档每次归并出同样的 itemId', () => {
    const raw: Message[] = [
      { role: 'user', content: '问', timestamp: 1, metadata: { platform: 'webui', userId: 'console' } },
      { role: 'user', content: '群友', timestamp: 2, metadata: { platform: 'onebot', userId: '7', nickname: '阿七' } },
      {
        role: 'assistant',
        content: '答',
        timestamp: 3,
        metadata: { turnId: 'turn-9' },
        segments: [
          { type: 'tool_call', name: 'search', args: {}, result: '{"error":"x"}', startTime: 10, endTime: 15 },
          { type: 'text', content: '答' },
        ],
      },
      {
        role: 'notice',
        kind: 'host-notice',
        content: '报告已生成',
        timestamp: 4,
        metadata: { hostNoticeKind: 'zz-report' },
      },
      { role: 'assistant', kind: 'outbound-audio', content: '[音频: 一段话 | ref:data:/a.wav]', timestamp: 5 },
    ];
    const items = mergeByStamp(raw, context());
    expect(items.map(i => [i.kind, i.turnId])).toEqual([
      ['user-message', undefined],
      ['user-message', undefined],
      ['tool-call', 'turn-9'],
      ['agent-message', 'turn-9'],
      ['notice', undefined],
      ['agent-message', undefined],
    ]);
    expect(items[0]).toMatchObject({ speaker: { platform: 'webui', userId: 'console', owner: true } });
    expect(items[1]).toMatchObject({ speaker: { platform: 'onebot', userId: '7', nickname: '阿七', owner: false } });
    expect(items[2]).toMatchObject({ status: 'failed', durationMs: 5 });
    expect(items[4]).toMatchObject({ topic: 'zz-report' });
    // 语音按存档格式（音频）还原
    expect(items[5]).toMatchObject({ attachments: [{ kind: 'audio', src: 'data:/a.wav' }] });
    expect(new Set(items.map(i => i.itemId)).size).toBe(items.length);
    expect(mergeByStamp(raw, context()).map(i => i.itemId)).toEqual(items.map(i => i.itemId));
  });

  it('回合里发出的 [错误] 记成的事件标记：还原出的通知带这一轮的 id，与实时推送一样并进回合；没记回合的不带', () => {
    // 存档给每条出站记录补上出站的回合 id（api-message-archive 的 recordOutbound）
    const marker = (content: string, turnId?: string) => {
      const message = outboundMarkerMessage({ sessionId: 'zz', platform: 'onebot', source: 'system', content });
      if (!message) throw new Error('outboundMarkerMessage 没给出事件标记');
      return turnId ? { ...message, metadata: { [WellKnownMetadataKeys.TurnId]: turnId } } : message;
    };
    const items = mergeByStamp(
      [
        { role: 'assistant', content: '答', timestamp: 1, metadata: { [WellKnownMetadataKeys.TurnId]: 'turn-9' } },
        { ...marker('[错误] 出错了', 'turn-9'), timestamp: 2 },
        { ...marker('[系统] 回合外的提示'), timestamp: 3 },
      ],
      context(),
    );
    expect(items.map(i => [i.kind, i.turnId])).toEqual([
      ['agent-message', 'turn-9'],
      ['notice', 'turn-9'],
      ['notice', undefined],
    ]);
  });
});
