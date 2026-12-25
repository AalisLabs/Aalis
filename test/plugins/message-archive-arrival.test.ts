import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, type Logger, pluginsService, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import {
  forwardPlaceholder,
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  parseAttachmentRefs,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { recordingLogger } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 存档的两个入口：recordArrival 是话一到就记（记的是到的那一刻的样子，不等附件识别、不带回合，带 Arrived，记下的时间戳写在消息的
// recordedAt 上；带附件的记下之后交给媒体服务开始识别）；archiveIncoming 是把这条话记成最终的样子，到了就记过的（这条消息，或它的展开拷贝）按时间戳补成现在的样子、
// 不再带 Arrived，没记过的照常记。
// 入站已归档在 archiveIncoming 把它记成最终的样子时发，每条一次；一到就记下、没交给 archiveIncoming 的不发。archiveIncoming 不等
// 附件识别：先记下这时的样子，识别落定之后存档在后台按同一个时间戳补上描述，那时才发入站已归档

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/** 从市场更新存档之后的新代码：模块另起一份，包外的依赖仍是同一份 */
async function updatedPlugin() {
  const { default: definition } = await vi.importActual<{ default: typeof messageArchivePlugin }>(
    '../../packages/plugin-message-archive/src/index.js?updated',
  );
  expect(definition, '确是另一份').not.toBe(messageArchivePlugin);
  return definition;
}

interface SetupOptions {
  /** 记忆后端：缺省用内存记忆 */
  memory?: MemoryService;
  /** 识别附件：交回各附件的描述，缺省不登记媒体服务 */
  recognize?: (message: IncomingMessage) => Promise<string[]>;
  /** 收集告警：给了就用记下告警的日志 */
  warns?: string[];
  /** 收集调试行：给了就用记下调试行的日志 */
  debugs?: string[];
}

/** 只记调试行的日志 */
function debugLogger(debugs: string[]): Logger {
  return {
    debug: (...args: unknown[]) => void debugs.push(args.map(String).join(' ')),
    info() {},
    warn() {},
    error() {},
    child: () => debugLogger(debugs),
  };
}

async function setup(opts: SetupOptions = {}) {
  const logger = opts.warns ? recordingLogger(opts.warns) : opts.debugs ? debugLogger(opts.debugs) : silentLogger();
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, events, hooks, memory, messageArchive });
  if (opts.memory) host.provide.use(memory, opts.memory);
  else await app.plugins.register(memoryInMemoryPlugin);
  const recognized: IncomingMessage[] = [];
  if (opts.recognize) {
    const recognize = opts.recognize;
    // 与媒体服务一样按消息对象只处理一次：同一个对象再调拿到同一次
    const processed = new WeakMap<IncomingMessage, Promise<unknown>>();
    const run = async (message: IncomingMessage) => {
      recognized.push(message);
      message._attachmentDescriptions = await recognize(message);
      return { total: message._attachmentDescriptions.length, successCount: message._attachmentDescriptions.length };
    };
    host.provide.use(media, {
      processMessage: (message: IncomingMessage) => {
        let pending = processed.get(message);
        if (!pending) {
          pending = run(message);
          processed.set(message, pending);
        }
        return pending;
      },
    } as never);
  }
  await app.plugins.register(messageArchivePlugin);
  const archived: Message[] = [];
  const rewritten: Message[][] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
  host.events.use.on('memory:messages-rewritten', ({ messages }) => void rewritten.push(messages));
  const history = () => host.memory.use.getFullHistory(ROOM, Infinity);
  /** 记忆服务的提供者本身（不经活句柄）：给代理包一层用，经活句柄会打回代理自己 */
  const backend = () => host.services.use.get(memory) as MemoryService;
  /** 像 /clear 那样经清理链清这个会话的消息历史 */
  const clearHistory = async () => {
    const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId: ROOM, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {
      await host.memory.use.clearSession(ROOM);
      data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
  };
  /** 等派发在后台的事件落下 */
  const settled = () => new Promise(resolve => setTimeout(resolve, 10));
  return {
    app,
    host,
    backend,
    archive: host.messageArchive.use,
    history,
    clearHistory,
    settled,
    archived,
    rewritten,
    recognized,
  };
}

const picture = (content: string, url: string): IncomingMessage => ({
  sessionId: ROOM,
  platform: 'onebot',
  userId: '1',
  nickname: '甲',
  content,
  attachments: [{ kind: 'image', data: url }],
});

const say = (content: string): IncomingMessage => ({ sessionId: ROOM, platform: 'onebot', userId: '1', content });

describe('到了就记（recordArrival）', () => {
  it('记的是到的那一刻的样子：不等附件识别、不带回合，正文加了发送者前缀时另记发言人写的原话；记下的时间戳写在消息上；不发入站已归档', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = { ...picture('看图', 'https://example.invalid/a.png'), triggerType: 'direct' as const };
    await s.archive.recordArrival(message);

    const [recorded] = await s.history();
    expect(message.recordedAt).toBe(recorded.timestamp);
    expect(recorded.content).not.toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.SpokenContent]).toBe('看图');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(recorded.metadata?.[WellKnownMetadataKeys.Arrived]).toBe(true);
    await s.settled();
    expect(s.archived).toEqual([]);
  });

  it('带附件的记下之后开始识别这个消息对象（不等它）；没有附件的不识别', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    const plain = say('你好');
    await s.archive.recordArrival(message);
    await s.archive.recordArrival(plain);
    expect(s.recognized).toEqual([message]);
    description.resolve('一只猫');
  });

  it('空闲开话题的提示不记、不识别', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    const message: IncomingMessage = {
      sessionId: ROOM,
      platform: 'onebot',
      content: '开个话题',
      triggerType: 'idle',
      attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
    };
    await s.archive.recordArrival(message);
    expect(message.recordedAt).toBeUndefined();
    expect(await s.history()).toEqual([]);
    expect(s.recognized).toEqual([]);
  });
});

describe('网关打上了收到的时刻（receivedAt）的', () => {
  const [EARLY, LATE] = [1_700_000_000_000, 1_700_000_060_000];
  const at = (content: string, receivedAt?: number): IncomingMessage => ({ ...say(content), receivedAt });
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: LATE }));
  afterEach(() => void vi.useRealTimers());

  it('一到就记的与没一到就记的，时间戳都取它，不取写的那一刻；没打的取此刻', async () => {
    const s = await setup();
    await s.archive.recordArrival(at('<甲>', EARLY));
    await s.archive.archiveIncoming(at('<乙>', EARLY + 1000));
    await s.archive.recordArrival(at('<丙>'));
    expect((await s.history()).map(m => m.timestamp)).toEqual([EARLY, EARLY + 1000, LATE]);
  });

  it('不插到已写下的前面', async () => {
    const s = await setup();
    await s.archive.recordArrival(at('<甲>', EARLY + 1000));
    await s.archive.recordArrival(at('<乙>', EARLY));
    expect((await s.history()).map(m => m.timestamp)).toEqual([EARLY + 1000, EARLY + 1001]);
  });

  it('清空途中收到、清完才记的：不早于清空的时刻', async () => {
    const s = await setup();
    const room = { id: ROOM, children: [], historyClearedAt: EARLY + 5000 };
    s.host.provide.use(sessionManager, sessionTableManager([room]));
    await s.archive.recordArrival(at('<甲>', EARLY));
    await s.archive.archiveIncoming(at('<乙>', EARLY));
    await s.archive.recordArrival(at('<丙>', EARLY + 8000));
    expect((await s.history()).map(m => m.timestamp)).toEqual([EARLY + 5000, EARLY + 5001, EARLY + 8000]);
  });
});

describe('记成最终的样子（archiveIncoming）', () => {
  it('到了就记过的（中途换成展开拷贝的照样认得）：按时间戳补成现在的样子（正文与元数据，不加回合、不再带 Arrived），识别落定后补上描述，只有这一条；发一次入站已归档（补完的样子），不发改写通知', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    const arrived = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(arrived);
    const message = { ...arrived, triggerType: 'direct' as const };
    const final = await s.archive.archiveIncoming(message, { turnId: 't1', entry: 'opened' });

    expect(final?.timestamp).toBe(arrived.recordedAt);
    expect(final?.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(final?.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(final?.metadata?.[WellKnownMetadataKeys.SpokenContent]).toBe('看图');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(arrived.recordedAt);
    expect(recorded.content).toContain('一只猫');
    expect(s.archived).toEqual([recorded]);
    expect(s.rewritten).toEqual([]);
  });

  it('正文相同、图不同的两条：识别先后颠倒，各补各的', async () => {
    const order = { a: deferred<string>(), b: deferred<string>() };
    const s = await setup({
      recognize: async m => [await (m.attachments?.[0].data?.endsWith('a.png') ? order.a : order.b).promise],
    });
    const first = picture('看图', 'https://example.invalid/a.png');
    const second = picture('看图', 'https://example.invalid/b.png');
    await s.archive.recordArrival(first);
    await s.archive.recordArrival(second);
    await s.archive.archiveIncoming(first);
    await s.archive.archiveIncoming(second);
    order.b.resolve('一只狗');
    await s.settled();
    order.a.resolve('一只猫');
    await s.settled();

    const [a, b] = await s.history();
    expect(a.content).toContain('一只猫');
    expect(a.content).not.toContain('一只狗');
    expect(b.content).toContain('一只狗');
    expect(b.content).not.toContain('一只猫');
    expect(
      s.archived.map(m => m.timestamp),
      '各发一次，按落定的先后',
    ).toEqual([second.recordedAt, first.recordedAt]);
  });

  it('补完与到的时候一样：历史里那一条只去掉了 Arrived，入站已归档发一次', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    const [recorded] = await s.history();
    const final = await s.archive.archiveIncoming(message);
    const { [WellKnownMetadataKeys.Arrived]: arrived, ...rest } = recorded.metadata ?? {};
    expect(arrived).toBe(true);
    expect(final).toEqual({ ...recorded, metadata: rest });
    expect(await s.history()).toEqual([final]);
    await s.settled();
    expect(s.archived).toEqual([final]);
  });

  it('补完时多了触发类型（判定放行之后才有）：历史里那一条记下触发类型', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    const final = await s.archive.archiveIncoming({ ...message, triggerType: 'direct' });
    expect(final?.metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('direct');
    expect(await s.history()).toEqual([final]);
    expect(final?.timestamp).toBe(message.recordedAt);
  });

  it('到的时候记的那一条之后被删掉了（不经清理链直接清了记忆）：补的时候在它到的位置另记一条，不带回合；入站已归档发一次', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    await s.host.memory.use.clearSession(ROOM);
    const final = await s.archive.archiveIncoming(message, { turnId: 't1', entry: 'opened' });
    expect(final?.timestamp).toBe(message.recordedAt);
    expect(final?.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(await s.history()).toEqual([final]);
    await vi.waitFor(() => expect(s.archived).toEqual([final]));
    await s.settled();
    expect(s.archived, '每条记录一次').toEqual([final]);
    expect(s.rewritten).toEqual([]);
  });

  it('读到改写后、定稿写回前清空历史，原位另记只用当前入站的内容', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const msg = picture('发言', 'attachments:/s/again.png');
    await s.archive.recordArrival(msg);
    const store = s.backend();
    await store.updateMessageContent(ROOM, '发言', '已清掉的批注');
    const replace = store.replaceMessageAt.bind(store);
    vi.spyOn(store, 'replaceMessageAt').mockImplementationOnce(async (...args) => {
      await store.clearSession(ROOM);
      return replace(...args);
    });
    const result = await s.archive.archiveIncoming({ ...msg, content: '定稿正文' }, { turnId: 't1', entry: 'opened' });
    gate.resolve(['图片文字']);
    await s.settled();
    expect(result?.content).toContain('定稿正文');
    expect((await s.history()).map(row => row.content)).toEqual([
      result!.content!.replace('[图片 | ref:attachments:/s/again.png]', '$& 图片文字'),
    ]);
  });

  it('清掉了、之后没进哪一轮的（判下来不回、放掉的）：不另记，不发入站已归档', async () => {
    const s = await setup();
    const [first, later] = [say('<甲>'), say('<乙>')];
    await s.archive.recordArrival(first);
    await s.clearHistory();
    await s.archive.recordArrival(later);
    expect(await s.archive.archiveIncoming(first)).toBeUndefined();
    await s.archive.archiveIncoming(later);
    expect((await s.history()).map(m => m.content)).toEqual([expect.stringContaining('<乙>')]);
    await s.settled();
    expect(s.archived.map(m => m.timestamp)).toEqual([later.recordedAt]);
  });

  it('清掉了、之后进了一轮的：在它到的位置另记，排在清理之后才到的话前面', async () => {
    const s = await setup();
    const [first, later] = [say('<甲>'), say('<乙>')];
    await s.archive.recordArrival(first);
    await s.clearHistory();
    await s.archive.recordArrival(later);
    const final = await s.archive.archiveIncoming(first, { turnId: 't1', entry: 'opened' });
    await s.archive.archiveIncoming(later);
    expect(final?.timestamp).toBe(first.recordedAt);
    expect((await s.history()).map(m => m.content)).toEqual([
      expect.stringContaining('<甲>'),
      expect.stringContaining('<乙>'),
    ]);
    await s.settled();
    expect(s.archived.map(m => m.timestamp)).toEqual([first.recordedAt, later.recordedAt]);
  });

  it('没到了就记过的：照常记，带回合', async () => {
    const s = await setup();
    const final = await s.archive.archiveIncoming(say('你好'), { turnId: 't1', entry: 'opened' });
    expect(final?.metadata?.[WellKnownMetadataKeys.TurnId]).toBe('t1');
    await s.settled();
    expect(s.archived).toEqual([final]);
  });
});

describe('附件识别没落定时归档不等它', () => {
  it('描述还没写好的图先写成它的引用；正文里已有它的引用的、地址不明的不写', async () => {
    const s = await setup();
    await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/p.png'));
    await s.archive.archiveIncoming(
      picture('也看图 [图片 | ref:https://example.invalid/q.png]', 'https://example.invalid/q.png'),
    );
    await s.archive.archiveIncoming(picture('内联的图', 'data:image/png;base64,AAAA'));
    const [plain, referenced, inline] = (await s.history()).map(m => m.content ?? '');
    expect(plain).toContain('[图片 | ref:https://example.invalid/p.png]');
    expect(referenced.split('[图片 | ref:https://example.invalid/q.png]')).toHaveLength(2);
    expect(inline).not.toContain('ref:');
  });

  it.each([
    ['音频', { kind: 'audio', data: 'attachments:/s/v.ogg', name: 'v.ogg' }, '[音频 | ref:attachments:/s/v.ogg]'],
    ['视频', { kind: 'video', data: 'attachments:/s/v.mp4' }, '[视频 | ref:attachments:/s/v.mp4]'],
    ['文件', { kind: 'file', data: 'attachments:/s/a.txt', name: 'a.txt' }, '[文件 | ref:attachments:/s/a.txt]'],
  ] as const)('只发一个%s、没有描述：写成它的引用，不留一条空的', async (_kind, attachment, pointer) => {
    const s = await setup({ recognize: async () => [] });
    await s.archive.archiveIncoming({ ...picture('', ''), attachments: [attachment] });
    await s.settled();
    expect((await s.history())[0].content).toContain(pointer);
  });

  it.each([
    ['音频', { kind: 'audio', data: 'attachments:/s/v.ogg' }, '[音频：获取或识别失败，内容未知]'],
    ['视频', { kind: 'video', data: 'https://example.invalid/v.mp4' }, '[视频] 识别失败（识别模型没有返回内容）'],
    ['文件', { kind: 'file', data: 'attachments:/s/a.txt', name: 'a.txt' }, '[文件: a.txt - 处理失败：读不出]'],
    ['图片', { kind: 'image', data: 'attachments:/s/p.png' }, '[图片：获取或识别失败，内容未知]'],
  ] as const)('%s没识别成、说明里没有它的地址：引用留着，说明写在后面', async (kind, attachment, note) => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const message = { ...picture('听', ''), attachments: [attachment] };
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    const pointer = `[${kind} | ref:${attachment.data}]`;
    const [before] = await s.history();
    expect(before.content?.split('\n').at(-1)).toBe(pointer);
    gate.resolve([note]);
    await s.settled();
    expect((await s.history())[0].content).toBe(`${before.content} ${note}`);
  });

  it.each<[string, Partial<IncomingMessage>, string, string]>([
    [
      '说明里已有它的地址的',
      { attachments: [{ kind: 'file', data: 'attachments:/s/a.txt' }] },
      '[文件: a.txt — 读不出内容：加密了 | ref:attachments:/s/a.txt]',
      '[文件: a.txt — 读不出内容：加密了 | ref:attachments:/s/a.txt]',
    ],
    [
      '正文里已有它的引用的',
      {
        content: '[音频 | ref:attachments:/s/v.ogg]',
        attachments: [
          { kind: 'audio', data: 'attachments:/s/v.ogg' },
          { kind: 'image', data: 'attachments:/s/p.png' },
        ],
      },
      '[音频] 没有转写出文字，可能没有人声',
      '[音频] 没有转写出文字，可能没有人声\n[图片 | ref:attachments:/s/p.png]',
    ],
    [
      '地址不明的',
      { attachments: [{ kind: 'audio', data: 'data:audio/wav;base64,AAAA' }] },
      '[音频] 没有转写出文字，可能没有人声',
      '[音频] 没有转写出文字，可能没有人声',
    ],
  ])('%s：描述位照写，不另带引用', async (_which, over, slot, lines) => {
    const s = await setup();
    await s.archive.archiveIncoming({ ...say('原话'), ...over, _attachmentDescriptions: [slot] });
    expect((await s.history())[0].content?.split('\n').slice(1).join('\n')).toBe(lines);
  });

  it('识别成了的视频：描述写在它的引用后面，识别落定后补的也是', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const attachment: MessageAttachment = { kind: 'video', data: 'attachments:/s/v.mp4' };
    const message = { ...say('原话'), attachments: [attachment] };
    await s.archive.recordArrival(message);
    attachment.description = '海边';
    gate.resolve(['[画面] 海边\n[音轨] 今天晴天']);
    await s.settled();
    const line = '[视频 | ref:attachments:/s/v.mp4] [画面] 海边\n[音轨] 今天晴天';
    expect((await s.archive.archiveIncoming(message))?.content?.split('\n').slice(1).join('\n')).toBe(line);
    expect((await s.history())[0].content?.split('\n').slice(1).join('\n')).toBe(line);
  });

  it('同一段语音一条里发了两次、识别落定前正文被改写：两处各跟一句转写；改写时删掉一处的只填剩下的', async () => {
    for (const drop of [false, true]) {
      const gate = deferred<string[]>();
      const s = await setup({ recognize: () => gate.promise });
      const pointer = '[音频 | ref:attachments:/s/a.wav]';
      const audio: MessageAttachment = { kind: 'audio', data: 'attachments:/s/a.wav' };
      const message = { ...say('听'), attachments: [audio, audio] };
      await s.archive.recordArrival(message);
      await s.archive.archiveIncoming(message);
      const [row] = await s.history();
      audio.description = '早';
      const edited = drop ? row.content!.replace(`\n${pointer}`, '') : row.content!;
      await s.host.memory.use.replaceMessageAt(ROOM, row.timestamp!, `补注\n${edited}`, row.metadata ?? {});
      gate.resolve(['[音频] 早', '[音频] 早']);
      await s.settled();
      const lines = (await s.history())[0].content?.split('\n').slice(2);
      expect(lines).toEqual(Array(drop ? 1 : 2).fill(`${pointer} [音频] 早`));
    }
  });

  it('转发记下 id、事实与展开的起止，展开的正文不另存', async () => {
    const s = await setup();
    const facts = { count: 1, participants: ['甲(1)'], text: '在吗' };
    const expansion = { startedAt: 1_000, endedAt: 49_000, reused: true as const };
    const message = {
      ...say(`${forwardPlaceholder('F1')}${forwardPlaceholder('F2')}`),
      forwards: [
        { id: 'F1', content: '<信封>', facts, expansion },
        { id: 'F2', content: '<拉取失败>', expansion },
      ],
    };
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    const [row] = await s.history();
    expect(row.metadata?.forwards).toEqual([
      { id: 'F1', facts, expansion },
      { id: 'F2', expansion },
    ]);
    expect(row.content).toContain('<信封><拉取失败>');
    expect(row.content).not.toContain('49');
  });

  it.each(['改写过', '没改写'])('描述用了存下的、识别的起止，附件清单照记（正文%s）', async how => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const attachment: MessageAttachment = { kind: 'image', data: 'attachments:/s/a.png' };
    const message = {
      ...say('看'),
      attachments: [attachment, { kind: 'image' as const, data: 'attachments:/s/b.png' }],
    };
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    const [row] = await s.history();
    if (how === '改写过') {
      await s.host.memory.use.replaceMessageAt(ROOM, row.timestamp!, `补注\n${row.content}`, row.metadata ?? {});
    }
    const recognition = { startedAt: 1_000, endedAt: 8_000 };
    Object.assign(attachment, { description: '一只猫', descriptionReused: true, recognition });
    gate.resolve(['[图片描述] 一只猫']);
    await s.settled();
    expect((await s.history())[0].metadata?.attachments).toEqual([
      {
        kind: 'image',
        ref: 'attachments:/s/a.png',
        description: '一只猫',
        descriptionReused: true,
        recognition,
      },
      { kind: 'image', ref: 'attachments:/s/b.png' },
    ]);
  });

  it('同一段语音一条里发了两次、只有一次识别出话：正文被改写的，另一处的引用照留', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const pointer = '[音频 | ref:attachments:/s/a.wav]';
    const audio = { kind: 'audio' as const, data: 'attachments:/s/a.wav' };
    const message = { ...say('听'), attachments: [audio, audio] };
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    const [row] = await s.history();
    await s.host.memory.use.replaceMessageAt(ROOM, row.timestamp!, `补注\n${row.content}`, row.metadata ?? {});
    gate.resolve(['[音频] 早']);
    await s.settled();
    expect((await s.history())[0].content?.split('\n').slice(2)).toEqual([`${pointer} [音频] 早`, pointer]);
  });

  it('网址里带「]」的：引用与附件清单里都写成 %5D，认得出整个地址，识别落定后也在；存储地址原样', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const url = 'https://files.example.invalid/d?id=1&fname=会议[定稿].docx';
    const message = {
      ...say('原话'),
      attachments: [
        { kind: 'file' as const, data: url },
        { kind: 'image' as const, data: 'attachments:/s/a]b.png' },
      ],
    };
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    const [before] = await s.history();
    const [ref] = parseAttachmentRefs(before.content!);
    expect(ref.ref).toBe(url.replace(']', '%5D'));
    expect(new URL(ref.ref).searchParams.get('fname')).toBe('会议[定稿].docx');
    expect(before.metadata?.attachments).toEqual([
      { kind: 'file', ref: ref.ref },
      { kind: 'image', ref: 'attachments:/s/a]b.png' },
    ]);
    gate.resolve(['[文件: 处理失败]']);
    await s.settled();
    expect((await s.history())[0].content?.split('\n')[1]).toBe(`[文件 | ref:${ref.ref}] [文件: 处理失败]`);
  });

  it.each([
    ['说明里只有别的附件的引用', undefined, '[文件: a.txt] 里面写着 [图片 | ref:attachments:/s/other.png]'],
    ['识别的字只在附件上、描述位空着', '海边', undefined],
  ])('%s：它的引用照写', async (_which, description, slot) => {
    const s = await setup();
    await s.archive.archiveIncoming({
      ...say('原话'),
      attachments: [{ kind: 'file', data: 'attachments:/s/a.txt', description }],
      ...(slot ? { _attachmentDescriptions: [slot] } : {}),
    });
    expect((await s.history())[0].content?.split('\n')[1]).toBe(
      ['[文件 | ref:attachments:/s/a.txt]', slot].filter(Boolean).join(' '),
    );
  });

  it('判完先补：不等识别就兑现，交回这时的样子（不带描述、不再带 Arrived）；识别落定后按同一个时间戳补上描述，这时才发一次入站已归档，不发改写通知', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    const judged = await s.archive.archiveIncoming({ ...message, triggerType: 'interval' });

    expect(judged?.timestamp).toBe(message.recordedAt);
    expect(judged?.content).not.toContain('一只猫');
    expect(judged?.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(await s.history()).toEqual([judged]);
    await s.settled();
    expect(s.archived, '识别没落定不发').toEqual([]);

    description.resolve('一只猫');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(message.recordedAt);
    expect(recorded.content).toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('interval');
    expect(recorded.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(s.archived).toEqual([recorded]);
    expect(s.rewritten).toEqual([]);
  });

  it.each([
    '定稿前',
    '定稿后',
  ])('%s改写清单，补描述按顺序填空位，保留已有文字、清单里的描述和已换来源的引用', async when => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const msg = say('原话');
    const image = (id: string) => ({ kind: 'image' as const, data: `attachments:/s/${id}.png` });
    const audio = (id: string) => ({ kind: 'audio' as const, data: `data:/${id}.wav` });
    msg.attachments = [audio('sound'), image('a'), image('b'), audio('original'), image('d'), image('e')];
    msg._attachmentDescriptions = [undefined, '已有文字'];
    if (when === '定稿前') await s.archive.recordArrival(msg);
    else await s.archive.archiveIncoming(msg);
    const [row] = await s.history();
    const attachments = row.metadata!.attachments as Array<Record<string, unknown>>;
    attachments[2].description = '人工填写';
    attachments[3].ref = 'attachments:/s/replaced.wav';
    attachments[4].kind = 'file';
    await s.host.memory.use.replaceMessageAt(ROOM, row.timestamp!, row.content!, row.metadata!);
    if (when === '定稿前') await s.archive.archiveIncoming(msg);
    gate.resolve(['语音', '忽略甲', '忽略乙', '忽略丙', '忽略丁', '图片']);
    await s.settled();
    const [after] = await s.history();
    expect(after.content).toBe(
      row
        .content!.replace('[音频 | ref:data:/sound.wav]', '[音频 | ref:data:/sound.wav] 语音')
        .replace('[图片 | ref:attachments:/s/e.png]', '[图片 | ref:attachments:/s/e.png] 图片'),
    );
    expect(after.metadata?.attachments).toEqual(attachments);
    expect(s.archived).toEqual([after]);
  });

  it.each([true, false])('正文改写后只就地补空着的图片指针，已有人工描述为 %s', async filled => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const ref = 'attachments:/s/inline.png';
    const pointer = `[图片 | ref:${ref}]`;
    const record = await s.archive.archiveIncoming(picture(pointer, ref));
    const manual = `[图片: 人工填写 | ref:${ref}]`;
    const auto = `[图片: 自动$& | ref:${ref}]`;
    await s.host.memory.use.updateMessageContent(ROOM, pointer, filled ? manual : `补注 ${pointer}`);
    gate.resolve([filled ? '[图片描述] 自动描述' : auto]);
    await s.settled();
    const expected = filled ? manual : `补注 ${auto}`;
    expect((await s.history())[0].content).toBe(record!.content!.replace(pointer, () => expected));
    expect(s.archived).toEqual(await s.history());
  });

  it.each([{}, { name: '图.png' }])('内联图片落盘后，正文保留引用，未编辑的清单采用识别结果 %j', async info => {
    const ref = 'attachments:/s/landed.png';
    const gate = deferred<void>();
    const s = await setup({
      recognize: async msg => {
        await gate.promise;
        Object.assign(msg.attachments![0], { ref, ...info });
        return [`[图片 | ref:${ref}]`];
      },
    });
    await s.archive.archiveIncoming(picture('原话', 'data:image/png;base64,AAAA'));
    expect((await s.history())[0].metadata?.attachments).toEqual([{ kind: 'image' }]);
    gate.resolve();
    await s.settled();
    const [after] = await s.history();
    expect(after.content).toContain(`[图片 | ref:${ref}]`);
    expect(after.metadata?.attachments).toEqual([{ kind: 'image', ref, ...info }]);
    expect(s.archived).toEqual([after]);
  });

  it('媒体交回描述时附件已从入站消息中移除，不把失去来源的描述补进定稿', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const msg = picture('看图', 'attachments:/s/source.png');
    const row = await s.archive.archiveIncoming(msg);
    msg.attachments = [];
    gate.resolve(['失去来源的描述']);
    await s.settled();
    expect(await s.history()).toEqual([row!]);
    expect(s.archived).toEqual([row!]);
  });

  it('清掉附件清单后不补描述，定稿以清单移除后的记录为准', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const row = await s.archive.archiveIncoming(picture('看图', 'attachments:/s/x.png'));
    await s.host.memory.use.replaceMessageAt(ROOM, row!.timestamp!, '仅文字', {});
    gate.resolve(['识别结果']);
    await s.settled();
    const [after] = await s.history();
    expect(after.content).toBe('仅文字');
    expect(after.metadata?.attachments).toBeUndefined();
    expect(s.archived).toEqual([after]);
  });

  it('语音没转出文字、图片仍是空引用时不重写记录，照样发定稿', async () => {
    const s = await setup({ recognize: async () => ['', ''] });
    const replace = vi.spyOn(s.backend(), 'replaceMessageAt');
    const msg = picture('看图', 'attachments:/s/x.png');
    msg.attachments!.unshift({ kind: 'audio', data: 'data:/sound.wav' });
    const row = await s.archive.archiveIncoming(msg);
    await s.settled();
    expect(replace).not.toHaveBeenCalled();
    expect(await s.history()).toEqual([row!]);
    expect(s.archived).toEqual([row!]);
  });

  it('没有发言人前缀的语音消息补上转写时，单独保留原话', async () => {
    const s = await setup({ recognize: async () => ['语音文字'] });
    await s.archive.archiveIncoming({
      sessionId: ROOM,
      platform: 'onebot',
      content: '原话',
      attachments: [{ kind: 'audio', data: 'data:/sound.wav' }],
    });
    await s.settled();
    const [after] = await s.history();
    expect(after.content).toBe('原话\n[音频 | ref:data:/sound.wav] 语音文字');
    expect(after.metadata?.[WellKnownMetadataKeys.SpokenContent]).toBe('原话');
  });

  it('读取当前记录后、补写前清空会话，存档不发布已删除的定稿', async () => {
    const gate = deferred<string[]>();
    const s = await setup({ recognize: () => gate.promise });
    const store = s.backend();
    const replace = store.replaceMessageAt.bind(store);
    vi.spyOn(store, 'replaceMessageAt').mockImplementationOnce(async (...args) => {
      await store.clearSession(ROOM);
      return replace(...args);
    });
    await s.archive.archiveIncoming(picture('看图', 'attachments:/s/clear.png'));
    gate.resolve(['图']);
    await s.settled();
    expect(await s.history()).toEqual([]);
    expect(s.archived).toEqual([]);
  });

  it('描述晚补不改位置：图之后到的话记在它后面，图补上描述之后仍在前面、时间戳不变', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const picture1 = picture('看图', 'https://example.invalid/a.png');
    const later = say('之后的一句');
    await s.archive.recordArrival(picture1);
    await s.archive.recordArrival(later);
    await s.archive.archiveIncoming(picture1);
    await s.archive.archiveIncoming(later);
    description.resolve('一只猫');
    await s.settled();

    const [first, second] = await s.history();
    expect(first.timestamp).toBe(picture1.recordedAt);
    expect(first.content).toContain('一只猫');
    expect(second.timestamp).toBe(later.recordedAt);
    expect(second.content).toContain('之后的一句');
    expect(
      s.archived.map(m => m.timestamp),
      '各发一次',
    ).toEqual([later.recordedAt, picture1.recordedAt]);
  });

  it('识别在判完之前落定：判完那一次已带描述，之后不再改那一条；入站已归档发一次', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    let replaced = 0;
    const backend = s.backend();
    const replaceMessageAt: MemoryService['replaceMessageAt'] = (...args) => {
      replaced++;
      return backend.replaceMessageAt(...args);
    };
    s.host.provide.use(memory, wrapMemory(backend, { replaceMessageAt }), { priority: 1000 });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.settled();
    expect(message._attachmentDescriptions).toEqual(['一只猫']);
    const judged = await s.archive.archiveIncoming(message);
    expect(judged?.content).toContain('一只猫');
    await s.settled();
    expect(replaced).toBe(1);
    expect(await s.history()).toEqual([judged]);
    expect(s.archived).toEqual([judged]);
  });

  it('没一到就记过的：先记一条新的（带回合），识别落定后按它的时间戳补上描述，入站已归档发一次', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const first = await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/a.png'), {
      turnId: 't1',
      entry: 'opened',
    });
    expect(first?.content).not.toContain('一只猫');
    expect(await s.history()).toEqual([first]);

    description.resolve('一只猫');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(first?.timestamp);
    expect(recorded.content).toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TurnId]).toBe('t1');
    expect(s.archived).toEqual([recorded]);
  });

  it('识别出错：那一条照这时的样子留着，入站已归档发一次；告警由媒体服务记，存档不另记', async () => {
    const warns: string[] = [];
    const failure = deferred<string>();
    const s = await setup({ recognize: async () => [await failure.promise], warns });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    const judged = await s.archive.archiveIncoming(message);
    failure.reject(new Error('识别服务出错'));
    await s.settled();
    expect(await s.history()).toEqual([judged]);
    expect(s.archived).toEqual([judged]);
    expect(warns.filter(w => w.includes('识别服务出错'))).toEqual([]);
  });

  it('归档调试日志开着（默认）：识别落定时记一行附件识别完成', async () => {
    const debugs: string[] = [];
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise], debugs });
    await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/a.png'));
    expect(debugs.filter(line => line.includes('附件识别完成'))).toEqual([]);
    description.resolve('一只猫');
    await s.settled();
    expect(debugs.filter(line => line.includes('附件识别完成'))).toEqual([expect.stringContaining('1/1 个成功')]);
  });

  it('那一条在识别落定之前被清掉了：补不到就不补、不另记，不发入站已归档', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    await s.clearHistory();
    description.resolve('一只猫');
    await s.settled();
    expect(await s.history()).toEqual([]);
    expect(s.archived).toEqual([]);
  });

  it('停用存档时等在途的补写：识别落定之前停用，补完才关完', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);

    let closed = false;
    const closing = accepted(s.app.plugins.disable(messageArchivePlugin.name)).then(() => {
      closed = true;
    });
    await s.settled();
    expect(closed, '识别没落定，停用等它').toBe(false);
    description.resolve('一只猫');
    await closing;
    const [recorded] = await s.history();
    expect(recorded.content).toContain('一只猫');
    expect(s.archived).toEqual([recorded]);
  });
});

describe('一到就记的边角', () => {
  it('写失败时 recordArrival 以原因拒绝，消息上不写 recordedAt', async () => {
    const s = await setup();
    const saveMessage = async () => {
      throw new Error('写不进');
    };
    s.host.provide.use(memory, wrapMemory(s.backend(), { saveMessage }), { priority: 1000 });
    const message = say('<甲>');
    await expect(s.archive.recordArrival(message)).rejects.toThrow('写不进');
    expect(message.recordedAt).toBeUndefined();
  });

  describe('一到就记时没写成的，之后再记', () => {
    /** 甲到时没写成，之后到的乙记下了 */
    async function missed(failing: 'saveMessage' | 'getFullHistory' = 'saveMessage') {
      const s = await setup();
      const backend = s.backend();
      const storage = { down: true };
      const flaky = async (...args: unknown[]) => {
        if (storage.down) throw new Error('连不上');
        return (backend[failing] as (...args: unknown[]) => Promise<unknown>).apply(backend, args);
      };
      s.host.provide.use(memory, wrapMemory(backend, { [failing]: flaky }), { priority: 1000 });
      const first = { ...say('<甲>'), receivedAt: 1000 };
      const second = { ...say('<乙>'), receivedAt: 1001 };
      await expect(s.archive.recordArrival(first)).rejects.toThrow('连不上');
      storage.down = false;
      await s.archive.recordArrival(second);
      const contents = async () => (await s.history()).map(({ content }) => content);
      return { ...s, storage, first, second, contents };
    }

    it.each([
      ['写的时候出错', 'saveMessage'],
      ['写之前读这个会话存着的最后一条出错', 'getFullHistory'],
    ] as const)('%s：开轮时记的照样排在后到的前面', async (_, failing) => {
      const { archive, first, second, contents } = await missed(failing);
      await archive.archiveIncoming({ ...first }, { turnId: 't1', entry: 'opened' });
      await archive.archiveIncoming(second);
      expect(await contents()).toEqual(['[1]: <甲>', '[1]: <乙>']);
    });

    it('没进哪一轮的、重新一到就记的同样排在后到的前面', async () => {
      const kept = await missed();
      await kept.archive.archiveIncoming(kept.first);
      expect(await kept.contents()).toEqual(['[1]: <甲>', '[1]: <乙>']);

      const again = await missed();
      again.storage.down = true;
      await expect(again.archive.recordArrival(again.first), '再记又没写成').rejects.toThrow('连不上');
      again.storage.down = false;
      await again.archive.recordArrival(again.first);
      await again.archive.archiveIncoming(again.first);
      expect(await again.contents()).toEqual(['[1]: <甲>', '[1]: <乙>']);
    });

    it('那之后会话清空过历史的，两条都进了一轮：没写成的与清掉之后另记的照样是到的先后', async () => {
      const { archive, host, first, second, contents, clearHistory } = await missed();
      await clearHistory();
      host.provide.use(sessionManager, sessionTableManager([{ id: ROOM, children: [], historyClearedAt: 5000 }]));
      await archive.archiveIncoming(first, { turnId: 't1', entry: 'opened' });
      await archive.archiveIncoming(second, { turnId: 't2', entry: 'opened' });
      expect(await contents()).toEqual(['[1]: <甲>', '[1]: <乙>']);
    });

    it('存储报了错、其实写进去了的：再记的一条不与它同一个时间戳，之后清掉、进了一轮的在再记的那个位置另记', async () => {
      const s = await setup();
      const backend = s.backend();
      let lost = true;
      const saveMessage = async (sessionId: string, message: Message) => {
        await backend.saveMessage(sessionId, message);
        if (lost) throw new Error('等回执超时');
      };
      s.host.provide.use(memory, wrapMemory(backend, { saveMessage }), { priority: 1000 });
      const message = { ...say('<甲>'), receivedAt: 1000 };
      await expect(s.archive.recordArrival(message)).rejects.toThrow('等回执超时');
      lost = false;
      await s.archive.recordArrival(message);
      expect((await s.history()).map(({ timestamp }) => timestamp)).toEqual([1000, 1001]);
      await s.clearHistory();
      await s.archive.archiveIncoming(message, { turnId: 't1', entry: 'opened' });
      expect((await s.history()).map(({ timestamp }) => timestamp)).toEqual([1001]);
    });
  });

  it('记过的再交来：那一条还在就不另记；清掉了的重新记，之后补的是重新记的那一条', async () => {
    const { archive, history, clearHistory } = await setup();
    const reminder: IncomingMessage = { content: '<提醒>', sessionId: ROOM, platform: 'onebot', source: 'scheduler' };
    await archive.recordArrival(reminder);
    await archive.recordArrival(reminder);
    expect(await history()).toHaveLength(1);
    await clearHistory();
    await archive.recordArrival(reminder);
    expect(await history()).toMatchObject([{ content: '<提醒>', timestamp: reminder.recordedAt }]);
    await archive.archiveIncoming(reminder);
    expect((await history()).map(({ metadata }) => metadata?.[WellKnownMetadataKeys.Arrived])).toEqual([undefined]);
  });

  it('删会话前后两代：删了会话时钟不归零，新一代的时间戳排在旧一代之后；旧一代之后才归档的不碰新一代那一条', async () => {
    const s = await setup();
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    const old = say('<旧>');
    await s.archive.recordArrival(old);
    // 像会话管理那样删：先发 session:deleted，再经清理链清它的数据（结果行不带 type）
    await s.host.events.use.emit('session:deleted', ROOM);
    await s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: ROOM, results: [] }, async () => {
      await s.host.memory.use.clearSession(ROOM);
    });
    const fresh = say('<新>');
    await s.archive.recordArrival(fresh);
    expect(fresh.recordedAt).toBeGreaterThan(old.recordedAt ?? Number.POSITIVE_INFINITY);
    // 旧一代被判定吞掉归档：那一条已随会话删掉
    await s.archive.archiveIncoming(old);
    expect((await s.history()).map(m => [m.timestamp, m.content])).toEqual([
      [fresh.recordedAt, expect.stringContaining('<新>')],
    ]);
  });

  it.each([
    ['重载', async () => messageArchivePlugin],
    ['换上新代码（模块另起一份）', updatedPlugin],
  ])('存档%s之后：之前一到就记下的照常按 recordedAt 补完那一条，不另记', async (_how, code) => {
    const s = await setup();
    const [a, b] = [say('<甲>'), say('<乙>')];
    await s.archive.recordArrival(a);
    await s.archive.recordArrival(b);
    expect(await s.app.plugins.reload(messageArchivePlugin.name, { definition: await code() })).toBe(true);
    const final = await s.archive.archiveIncoming({ ...a, triggerType: 'direct' });
    expect(final?.timestamp).toBe(a.recordedAt);
    expect((await s.history()).map(m => m.timestamp)).toEqual([a.recordedAt, b.recordedAt]);
    expect((await s.history())[0].metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('direct');
  });

  it('换上的新代码接着用的那份状态长这样：哪一项的形状变了，它的符号名一起换', async () => {
    const s = await setup();
    await s.archive.recordArrival(say('<甲>'));
    const { hosts } = Reflect.get(globalThis, Symbol.for('@aalis/plugin-message-archive.store')) as {
      hosts: WeakMap<object, { clocks: Map<string, number>; pending: Map<string, object> }>;
    };
    const { clocks, pending, ...rest } = hosts.get(s.host.services.use.get(pluginsService)!)!;
    expect(rest).toEqual({ writing: new Map() });
    expect([...clocks.keys()]).toEqual([ROOM]);
    const [[slot, record]] = pending;
    expect(slot).toBe(`${ROOM}:${clocks.get(ROOM)}`);
    expect(record).toEqual({
      store: expect.anything(),
      arrival: { recorded: expect.objectContaining({ content: expect.stringContaining('<甲>') }), before: undefined },
    });
  });
});
