import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { type IncomingMessage, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 补记漏掉的入站消息（backfillIncoming）：按各条的发送时间插进会话历史里它该在的位置，标明是补进来的；只进历史，不发写完与
// 入站已归档的通知（这两样的监听方会把它们当成刚到的消息），写进了时发一次 history:changed 让读历史的一方重新取。

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory, messageArchive });
  await app.plugins.register(memoryInMemoryPlugin);
  const retired = new Set<string>();
  host.provide.use(sessionManager, {
    isRetired: (id: string) => retired.has(id),
    getSession: () => undefined,
  } as never);
  await app.plugins.register(messageArchivePlugin);
  const notified: string[] = [];
  host.events.use.on('message-archive:written', () => void notified.push('written'));
  host.events.use.on('inbound:message:archived', () => void notified.push('archived'));
  host.events.use.on('history:changed', ({ sessionId }) => void notified.push(`changed:${sessionId}`));
  const history = () => host.memory.use.getHistory(ROOM, Infinity);
  const archive = host.messageArchive.use;
  /** 经存档补记进 ROOM */
  const backfill = (entries: Array<{ message: IncomingMessage; at: number }>) => {
    if (!archive.backfillIncoming) throw new Error('存档没有 backfillIncoming');
    return archive.backfillIncoming(ROOM, entries);
  };
  return { archive, backfill, retired, notified, history };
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

describe('补记漏掉的入站消息', () => {
  it('按各条的发送时间插进已有各条之间，标明是补进来的，正文与元数据同记一条新的入站', async () => {
    const { archive, backfill, history } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming(incoming('先到', 'm1'));
    await archive.saveMessage(ROOM, { role: 'assistant', content: '回复', timestamp: now + 1000 });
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

  it('与已有的一条同一毫秒时往后错开 1 毫秒；同批同一毫秒的几条按交来的先后排', async () => {
    const { archive, backfill, history } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming(incoming('先到', 'm1'));
    await backfill([
      { message: incoming('漏掉的一', 'm2'), at: now },
      { message: incoming('漏掉的二', 'm3'), at: now },
    ]);
    expect((await history()).map(m => [m.metadata?.[WellKnownMetadataKeys.MessageId], m.timestamp])).toEqual([
      ['m1', now],
      ['m2', now + 1],
      ['m3', now + 2],
    ]);
  });

  it('补进的晚于此刻（实现端的时钟偏快）：之后经存档新写的排在它之后', async () => {
    const { archive, backfill, history } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming(incoming('先到', 'm1'));
    await backfill([
      { message: incoming('漏掉的二', 'm3'), at: now + 61_000 },
      { message: incoming('漏掉的一', 'm2'), at: now + 60_000 },
    ]);
    await archive.archiveIncoming(incoming('刚到', 'm4'));
    expect((await history()).map(m => m.timestamp)).toEqual([now, now + 60_000, now + 61_000, now + 61_001]);
  });

  it('不发写完与入站已归档的通知，写进了时发一次 history:changed；一条都没有时什么都不发', async () => {
    const { backfill, notified } = await setup();
    await backfill([]);
    expect(notified).toEqual([]);
    await backfill([
      { message: incoming('漏掉的一', 'm2'), at: 1000 },
      { message: incoming('漏掉的二', 'm3'), at: 2000 },
    ]);
    expect(notified).toEqual([`changed:${ROOM}`]);
  });

  it('删过的会话不写、不发通知', async () => {
    const { backfill, retired, notified, history } = await setup();
    retired.add(ROOM);
    await backfill([{ message: incoming('漏掉的', 'm2'), at: 1000 }]);
    expect(await history()).toEqual([]);
    expect(notified).toEqual([]);
  });
});
