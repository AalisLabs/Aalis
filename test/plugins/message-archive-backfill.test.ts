import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type ArchiveNoticeOptions, messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { settledFlag } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 补记漏掉的入站消息（backfillIncoming）：按各条的发送时间插进会话历史里它该在的位置，标明是补进来的，不发写完与入站已归档的
// 通知（这两样的监听方会把它们当成刚到的消息），写进了时发一次 memory:messages-inserted 报写下的位置，发一次 history:changed 让读
// 历史的一方重新取；给了通知的记在补进的最早一条之前。带附件的写进之后在后台交给媒体服务识别，不论哪个会话一条落定了才开始下一条，落定之后按时间戳补成带描述的样子。

const ROOM = 'onebot:10000:group:20001';
const OTHER_ROOM = 'onebot:10000:group:20002';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 媒体服务替身：processMessage 记下交来的消息，等 gates 里它那一项放行之后把各附件的描述写成「[描述: <data>]」；peak 是同时在
 * 识别的最多条数
 */
function recognizer() {
  const calls: IncomingMessage[] = [];
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  let active = 0;
  let peak = 0;
  const service = {
    async processMessage(message: IncomingMessage) {
      calls.push(message);
      active += 1;
      peak = Math.max(peak, active);
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      active -= 1;
      message._attachmentDescriptions = (message.attachments ?? []).map(a => `[描述: ${a.data}]`);
      return { total: message._attachmentDescriptions.length, successCount: message._attachmentDescriptions.length };
    },
  };
  return { calls, gates, peak: () => peak, service };
}

/** 等后台的识别时 vi.waitFor 的时限与间隔 */
const WAIT = { timeout: 4000, interval: 5 };

/** recognize 给了时装上这个媒体服务替身 */
async function setup(opts: { recognize?: ReturnType<typeof recognizer> } = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, events, memory, messageArchive });
  await app.plugins.register(memoryInMemoryPlugin);
  const retired = new Set<string>();
  const offManager = host.provide.use(sessionManager, {
    isRetired: (id: string) => retired.has(id),
    getSession: () => undefined,
  } as never);
  if (opts.recognize) host.provide.use(media, opts.recognize.service as never);
  await app.plugins.register(messageArchivePlugin);
  const notified: string[] = [];
  const rewritten: Array<{ sessionId: string; messages: Message[] }> = [];
  const inserted: Array<{ sessionId: string; timestamps: number[] }> = [];
  host.events.use.on('message-archive:written', () => void notified.push('written'));
  host.events.use.on('inbound:message:archived', () => void notified.push('archived'));
  host.events.use.on('history:changed', ({ sessionId }) => void notified.push(`changed:${sessionId}`));
  host.events.use.on('memory:messages-rewritten', payload => void rewritten.push(payload));
  host.events.use.on('memory:messages-inserted', payload => void inserted.push(payload));
  const history = () => host.memory.use.getHistory(ROOM, Infinity);
  const archive = host.messageArchive.use;
  /** 经存档补记进 sessionId（缺省 ROOM） */
  const backfill = (
    entries: Array<{ message: IncomingMessage; at: number }>,
    notice?: Omit<ArchiveNoticeOptions, 'sessionId' | 'timestamp'>,
    sessionId = ROOM,
  ) => {
    if (!archive.backfillIncoming) throw new Error('存档没有 backfillIncoming');
    return archive.backfillIncoming(sessionId, entries, notice);
  };
  const store = host.services.use.get(memory)!;
  return { app, host, store, archive, backfill, offManager, retired, notified, rewritten, inserted, history };
}

const incoming = (content: string, messageId: string): IncomingMessage => ({
  sessionId: ROOM,
  platform: 'onebot',
  selfId: '10000',
  sessionType: 'group',
  groupId: '20001',
  userId: '30001',
  nickname: '甲',
  messageId,
  content,
});

/** 带一张图的入站：图已落盘在 ref */
const withImage = (message: IncomingMessage, ref: string): IncomingMessage => ({
  ...message,
  attachments: [{ kind: 'image', data: ref, name: 'a.png' }],
});

/** 补到了上限时交来的通知 */
const NOTICE = {
  noticeType: 'backfill',
  subType: 'truncated',
  content: '[notice/backfill/truncated] 更早的没有补上',
  text: { i18n: 'test', key: 'truncated', source: '更早的没有补上' },
  platform: 'onebot',
};

describe('补记漏掉的入站消息', () => {
  it('按各条的发送时间插进已有各条之间，标明是补进来的，正文与元数据同记一条新的入站', async () => {
    const { archive, backfill, history } = await setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming(incoming('先到', 'm1'));
    await archive.saveMessage(ROOM, { role: 'assistant', content: '回复', timestamp: now + 1000 });
    clock.mockReturnValue(now + 1000);
    const live = (await history())[0];
    const liveContent = String(live.content);

    await backfill([
      { message: incoming('漏掉的二', 'm3'), at: now + 500 },
      { message: incoming('漏掉的一', 'm2'), at: now + 200 },
    ]);

    const after = await history();
    expect(after.map(m => [m.content, m.timestamp])).toEqual([
      [liveContent, now],
      [liveContent.replace('先到', '漏掉的一'), now + 200],
      [liveContent.replace('先到', '漏掉的二'), now + 500],
      ['回复', now + 1000],
    ]);
    expect(after[1]).toMatchObject({
      role: 'user',
      metadata: {
        ...live.metadata,
        [WellKnownMetadataKeys.SpokenContent]: '漏掉的一',
        [WellKnownMetadataKeys.MessageId]: 'm2',
        [WellKnownMetadataKeys.Backfilled]: true,
      },
    });
    expect(live.metadata?.[WellKnownMetadataKeys.Backfilled]).toBeUndefined();
  });

  it('同一毫秒的补记按交来顺序逐条错开 1 毫秒，新到的消息排在它们之后；报的是错开之后的位置', async () => {
    const { archive, backfill, history, inserted } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming(incoming('先到', 'm1'));
    await backfill([
      { message: incoming('漏掉的一', 'm2'), at: now },
      { message: incoming('漏掉的二', 'm3'), at: now },
    ]);
    expect(inserted).toEqual([{ sessionId: ROOM, timestamps: [now + 1, now + 2] }]);
    await archive.archiveIncoming(incoming('刚到', 'm4'));
    expect((await history()).map(m => [m.metadata?.[WellKnownMetadataKeys.MessageId], m.timestamp])).toEqual([
      ['m1', now],
      ['m2', now + 1],
      ['m3', now + 2],
      ['m4', now + 3],
    ]);
  });

  it('不发写完与入站已归档的通知，写进了时报一次写下的位置、发一次 history:changed；一条都没有时什么都不发', async () => {
    const { backfill, notified, inserted } = await setup();
    await backfill([]);
    expect(notified).toEqual([]);
    expect(inserted).toEqual([]);
    await backfill([
      { message: incoming('漏掉的一', 'm2'), at: 1000 },
      { message: incoming('漏掉的二', 'm3'), at: 2000 },
    ]);
    expect(notified).toEqual([`changed:${ROOM}`]);
    expect(inserted).toEqual([{ sessionId: ROOM, timestamps: [1000, 2000] }]);
  });

  it.each([false, true])('删过的会话不写、不发通知（排队后撤回会话管理 %s）', async withdraw => {
    const { backfill, retired, notified, inserted, history, offManager } = await setup();
    retired.add(ROOM);
    const done = backfill([{ message: incoming('漏掉的', 'm2'), at: 1000 }]);
    if (withdraw) queueMicrotask(offManager);
    await done;
    expect(await history()).toEqual([]);
    expect(notified).toEqual([]);
    expect(inserted).toEqual([]);
  });

  it('查询第二条的时间戳期间会话被删，只写入第一条、只报它的位置并通知历史变化', async () => {
    const { store, host, backfill, retired, notified, inserted, history } = await setup();
    host.provide.use(
      memory,
      wrapMemory(store, {
        async getMessagesBySessionRange(...args: Parameters<typeof store.getMessagesBySessionRange>) {
          if (args[1] === 200) retired.add(ROOM);
          return store.getMessagesBySessionRange(...args);
        },
      }),
      { priority: 100 },
    );
    await backfill([100, 200].map(at => ({ message: incoming('来信', String(at)), at })));
    expect((await history()).map(m => m.timestamp)).toEqual([100]);
    expect(notified).toEqual([`changed:${ROOM}`]);
    expect(inserted).toEqual([{ sessionId: ROOM, timestamps: [100] }]);
  });

  it('写进了的在交来的那条消息上写下时间戳；写到一半出错时，没写进的不写', async () => {
    const { store, host, backfill, history } = await setup();
    host.provide.use(
      memory,
      wrapMemory(store, {
        async saveMessage(...args: Parameters<typeof store.saveMessage>) {
          if (args[1].metadata?.[WellKnownMetadataKeys.MessageId] === 'm3') throw new Error('盘满了');
          return store.saveMessage(...args);
        },
      }),
      { priority: 100 },
    );
    const messages = ['m1', 'm2', 'm3', 'm4'].map(id => incoming('来信', id));
    const notice = { noticeType: 'backfill', content: '更早的没有补上' };
    await expect(
      backfill(
        messages.map(message => ({ message, at: 1000 })),
        notice,
      ),
    ).rejects.toThrow('盘满了');
    // 通知占着 1000
    expect((await history()).map(m => m.timestamp)).toEqual([1000, 1001, 1002]);
    expect(messages.map(m => m.recordedAt)).toEqual([1001, 1002, undefined, undefined]);
  });

  it('给了通知时记在补进的最早一条之前，记法同平台通知入档，不带补记的标记', async () => {
    const { archive, backfill, history } = await setup();
    await backfill(
      [
        { message: incoming('漏掉的二', 'm3'), at: 2000 },
        { message: incoming('漏掉的一', 'm2'), at: 1000 },
      ],
      NOTICE,
    );
    const after = await history();
    expect(after.map(m => [m.role, m.metadata?.[WellKnownMetadataKeys.MessageId], m.timestamp])).toEqual([
      ['notice', undefined, 1000],
      ['user', 'm2', 1001],
      ['user', 'm3', 2000],
    ]);
    const archived = await archive.archiveNotice?.({ sessionId: OTHER_ROOM, ...NOTICE });
    const { role, kind, content, metadata } = after[0];
    expect({ role, kind, content, metadata }).toEqual({
      role: archived?.role,
      kind: archived?.kind,
      content: archived?.content,
      metadata: archived?.metadata,
    });
    expect(metadata?.[WellKnownMetadataKeys.Backfilled]).toBeUndefined();
  });

  it('没有要补的各条时不记通知', async () => {
    const { backfill, history, notified } = await setup();
    await backfill([], NOTICE);
    expect(await history()).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('带附件的写进之后在后台交给媒体服务识别，读的前文截到这一条之前；落定之后按时间戳补成带描述的样子，发改写通知；不带附件的不识别', async () => {
    const recognize = recognizer();
    const { backfill, history, rewritten } = await setup({ recognize });
    const pictured = withImage(incoming('看图', 'm2'), 'attachments:/room/a.0123456789abcdef.png');
    await backfill([
      { message: pictured, at: 1000 },
      { message: incoming('没图', 'm3'), at: 2000 },
    ]);
    pictured.content = '改过的';
    pictured.attachments![0].data = 'attachments:/room/other.png';
    await vi.waitFor(() => expect(recognize.calls).toHaveLength(1), WAIT);
    expect(recognize.calls[0].recordedAt).toBe(1000);
    // 描述位照交来的样子：不带上写进历史时给附件补的引用
    expect(recognize.calls[0]._attachmentDescriptions).toBeUndefined();
    expect(String((await history())[0].content)).not.toContain('[描述:');
    recognize.gates[0].resolve();
    await vi.waitFor(() => expect(rewritten).toHaveLength(1), WAIT);
    const after = await history();
    expect(String(after[0].content)).toContain('看图');
    expect(String(after[0].content)).toContain('[描述: attachments:/room/a.0123456789abcdef.png]');
    expect(String(after[0].content)).not.toMatch(/改过的|\[图片 \| ref:/);
    expect(after[0]).toMatchObject({ timestamp: 1000, metadata: { [WellKnownMetadataKeys.Backfilled]: true } });
    expect(rewritten).toEqual([{ sessionId: ROOM, messages: [after[0]] }]);
    expect(recognize.calls).toHaveLength(1);
  });

  it('不论哪个会话，补记的各条一条识别落定了才开始下一条', async () => {
    const recognize = recognizer();
    const { backfill } = await setup({ recognize });
    await backfill([
      { message: withImage(incoming('一', 'm2'), 'attachments:/room/a.png'), at: 1000 },
      { message: withImage(incoming('二', 'm3'), 'attachments:/room/b.png'), at: 2000 },
    ]);
    await backfill(
      [
        {
          message: withImage({ ...incoming('三', 'm4'), sessionId: OTHER_ROOM }, 'attachments:/other/c.png'),
          at: 1500,
        },
      ],
      undefined,
      OTHER_ROOM,
    );
    for (let n = 1; n <= 3; n += 1) {
      await vi.waitFor(() => expect(recognize.calls).toHaveLength(n), WAIT);
      // 留出时间：下一条若不等这一条落定就开始，峰值会超过 1
      await new Promise(r => setTimeout(r, 20));
      recognize.gates[n - 1].resolve();
    }
    expect(recognize.calls.map(m => m.messageId)).toEqual(['m2', 'm3', 'm4']);
    expect(recognize.peak()).toBe(1);
  });

  it('识别落定之前那一条已不在（清了消息历史）：不补、不发改写通知', async () => {
    const recognize = recognizer();
    const { host, backfill, history, rewritten } = await setup({ recognize });
    await backfill([{ message: withImage(incoming('看图', 'm2'), 'attachments:/room/a.png'), at: 1000 }]);
    await vi.waitFor(() => expect(recognize.calls).toHaveLength(1), WAIT);
    await host.memory.use.clearSession(ROOM);
    recognize.gates[0].resolve();
    await new Promise(r => setTimeout(r, 20));
    expect(await history()).toEqual([]);
    expect(rewritten).toEqual([]);
  });

  it('停用之后不再开始新的识别，停用等在识别的那一条落定', async () => {
    const recognize = recognizer();
    const { app, backfill } = await setup({ recognize });
    await backfill([
      { message: withImage(incoming('一', 'm2'), 'attachments:/room/a.png'), at: 1000 },
      { message: withImage(incoming('二', 'm3'), 'attachments:/room/b.png'), at: 2000 },
    ]);
    await vi.waitFor(() => expect(recognize.calls).toHaveLength(1), WAIT);
    const disabling = accepted(app.plugins.disable(messageArchivePlugin.name));
    const off = settledFlag(disabling);
    await new Promise(r => setTimeout(r, 20));
    expect(off()).toBe(false);
    recognize.gates[0].resolve();
    await disabling;
    await new Promise(r => setTimeout(r, 20));
    expect(recognize.calls).toHaveLength(1);
  });
});

it.each(['撤回登记', '写入失败'])('补记第二条时%s，通知历史变化，只报已写入的消息、只为它补描述', async reason => {
  const recognize = recognizer();
  const { store, host, backfill, notified, history, rewritten, inserted } = await setup({ recognize });
  let saves = 0;
  const off = host.provide.use(
    memory,
    wrapMemory(store, {
      async saveMessage(...args: Parameters<typeof store.saveMessage>) {
        if (++saves === 2) throw new Error('写入失败');
        await store.saveMessage(...args);
        if (reason === '撤回登记') off();
      },
    }),
    { priority: 100 },
  );
  const batch = backfill(
    ['甲', '乙'].map((content, i) => ({
      message: withImage(incoming(content, String(i)), 'https://example.invalid/a.png'),
      at: 100 + i,
    })),
  );
  try {
    if (reason === '撤回登记') await expect(batch).rejects.toMatchObject({ name: 'ServiceUnavailableError' });
    else await expect(batch).rejects.toThrow('写入失败');
    expect(notified).toEqual([`changed:${ROOM}`]);
    expect(inserted).toEqual([{ sessionId: ROOM, timestamps: [100] }]);
    expect((await history()).map(m => m.timestamp)).toEqual([100]);
    expect(recognize.calls.map(m => m.recordedAt)).toEqual([100]);
  } finally {
    recognize.gates[0]?.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  recognize.gates[1]?.resolve();
  expect(recognize.calls).toHaveLength(1);
  expect(rewritten).toHaveLength(reason === '撤回登记' ? 0 : 1);
});
