import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 经存档写进会话历史的各条时间戳各不相同：回滚按时间戳删、补识别结果按时间戳认，同一毫秒里的两条会被一并删掉或补错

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
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin);
  const host = app.bind({ provide, events, hooks, memory, messageArchive, services });
  const history = () => host.memory.use.getHistory(ROOM, Infinity);
  return { app, host, archive: () => host.messageArchive.use, history };
}

describe('存档的时钟', () => {
  it('同一毫秒里经 archiveIncoming、saveMessage、recordOutbound 与 archiveNotice 写下的各条：时间戳各不相同，按写入的先后递增', async () => {
    const { archive: current, history } = await setup();
    const archive = current();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '甲' });
    await archive.saveMessage(ROOM, { role: 'assistant', content: '回复', timestamp: now });
    await archive.recordOutbound({ sessionId: ROOM, platform: 'onebot', content: '通知', source: 'system' });
    await archive.archiveNotice?.({ sessionId: ROOM, noticeType: 'group_ban', content: '禁言' });
    await archive.archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '2', content: '乙' });
    const stamps = (await history()).map(m => m.timestamp);
    expect(stamps).toEqual([now, now + 1, now + 2, now + 3, now + 4]);
  });

  it('同一毫秒里连写之后存档重载，重载后同一毫秒写下的仍排在它们之后', async () => {
    const { app, archive, history } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    for (const content of ['甲', '乙', '丙']) {
      await archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content });
    }
    expect(await app.plugins.reload(messageArchivePlugin.name)).toBe(true);
    await archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '丁' });
    expect((await history()).map(m => m.timestamp)).toEqual([now, now + 1, now + 2, now + 3]);
  });

  it('调用方给的时间戳比上一条晚的照用；不晚于上一条的往后错开，交出的那一条带记下的时间戳', async () => {
    const { archive: current, history } = await setup();
    const archive = current();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive.saveMessage(ROOM, { role: 'assistant', content: '晚', timestamp: now + 100 });
    const incoming = await archive.archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '甲' });
    expect(incoming?.message.timestamp).toBe(now + 101);
    expect((await history()).map(m => [m.content, m.timestamp])).toEqual([
      ['晚', now + 100],
      [expect.stringContaining('甲'), now + 101],
    ]);
  });

  it('saveMessage 交回记下的那一条：想要的时间戳不晚于上一条时，带的是往后错开之后的', async () => {
    const { archive: current, history } = await setup();
    const archive = current();
    const now = Date.now();
    await archive.saveMessage(ROOM, { role: 'user', content: '问', timestamp: now });
    const saved = await archive.saveMessage(ROOM, { role: 'assistant', content: '答', timestamp: now });
    expect(saved).toMatchObject({ role: 'assistant', content: '答', timestamp: now + 1 });
    expect((await history()).at(-1)?.timestamp).toBe(now + 1);
  });

  it('会话里已存着时间戳晚于此刻的一条（重启之前墙钟偏快、重启之后被校回）：经 archiveIncoming、recordArrival、saveMessage、recordOutbound 与 archiveNotice 新写的各条都排在它之后', async () => {
    const { host, archive: current } = await setup();
    const archive = current();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const ahead = now + 60_000;
    const sessions = ['s-incoming', 's-arrival', 's-save', 's-outbound', 's-notice'].map(
      id => `onebot:10000:group:${id}`,
    );
    // 上一次运行写下的：不经这一次的存档
    for (const sessionId of sessions) {
      await host.memory.use.saveMessage(sessionId, { role: 'user', content: '上一次运行', timestamp: ahead });
    }
    const [incoming, arrival, save, outbound, notice] = sessions;
    const from = (sessionId: string) => ({ sessionId, platform: 'onebot', userId: '1', content: '新的一句' });
    await archive.archiveIncoming(from(incoming));
    await archive.recordArrival(from(arrival));
    await archive.saveMessage(save, { role: 'assistant', content: '回复', timestamp: now });
    await archive.recordOutbound({ sessionId: outbound, platform: 'onebot', content: '通知', source: 'system' });
    await archive.archiveNotice?.({ sessionId: notice, noticeType: 'group_ban', content: '禁言' });
    for (const sessionId of sessions) {
      const stamps = (await host.memory.use.getHistory(sessionId, Infinity)).map(m => m.timestamp as number);
      expect(stamps[0], sessionId).toBe(ahead);
      expect(
        stamps.slice(1).every(at => at > ahead),
        sessionId,
      ).toBe(true);
    }
  });

  it('会话甲里存着时间戳晚于此刻的一条：甲之后写的排在它之后，乙写的仍取此刻（时钟按会话各一个）', async () => {
    const { host, archive: current } = await setup();
    const archive = current();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const ahead = now + 600_000;
    const [a, b] = ['onebot:10000:group:a', 'onebot:10000:group:b'];
    await host.memory.use.saveMessage(a, { role: 'user', content: '上一次运行', timestamp: ahead });
    const from = (sessionId: string) => ({ sessionId, platform: 'onebot', userId: '1', content: '新的一句' });
    await archive.archiveIncoming(from(a));
    await archive.archiveIncoming(from(b));
    expect((await host.memory.use.getHistory(a, Infinity)).map(m => m.timestamp)).toEqual([ahead, ahead + 1]);
    expect((await host.memory.use.getHistory(b, Infinity)).map(m => m.timestamp)).toEqual([now]);
  });

  it('删了会话：之后再写这个会话时重新读它存着的最后一条；时钟不归零，之后的一代接着往后排', async () => {
    const { host, archive, history } = await setup();
    const inner = host.services.use.get(memory);
    if (!inner) throw new Error('应有记忆服务');
    let reads = 0;
    host.provide.use(
      memory,
      wrapMemory(inner, {
        getFullHistory: async (sessionId: string, limit: number) => {
          if (sessionId === ROOM) reads++;
          return inner.getFullHistory(sessionId, limit);
        },
      }),
      { priority: 10 },
    );
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const ahead = now + 60_000;
    await host.memory.use.saveMessage(ROOM, { role: 'user', content: '上一次运行', timestamp: ahead });
    const said = (content: string) =>
      archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content });
    await said('甲');
    await said('乙');
    expect(reads).toBe(1);
    // 像会话管理那样删：先发 session:deleted，再清它的消息历史
    await host.events.use.emit('session:deleted', ROOM);
    await host.memory.use.clearSession(ROOM);
    await said('丙');
    expect(reads, '重新读下限').toBe(2);
    expect(
      (await history()).map(m => m.timestamp),
      '接着删除之前的时钟',
    ).toEqual([ahead + 3]);
  });

  it('记忆的提供者换了一家，那一家里这个会话存着时间戳晚于此刻的一条：之后新写的排在它之后', async () => {
    const { host, archive, history } = await setup();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '甲' });
    const ahead = now + 60_000;
    const inner = host.services.use.get(memory);
    if (!inner) throw new Error('应有记忆服务');
    const elsewhere: Message[] = [{ role: 'user', content: '另一家里的', timestamp: ahead }];
    host.provide.use(
      memory,
      wrapMemory(inner, {
        getFullHistory: async (sessionId: string, limit: number) => (sessionId === ROOM ? elsewhere.slice(-limit) : []),
        saveMessage: async (sessionId: string, message: Message) => {
          if (sessionId === ROOM) elsewhere.push(message);
        },
      }),
      { priority: 10 },
    );
    await archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content: '乙' });
    expect(elsewhere.map(m => m.timestamp)).toEqual([ahead, ahead + 1]);
    expect((await history()).map(m => m.timestamp)).toEqual([now]);
  });

  it('读这个会话存着的最后一条失败：这一次写以原因拒绝，下一次写再读，读成了照常写', async () => {
    const { host, archive, history } = await setup();
    const inner = host.services.use.get(memory);
    if (!inner) throw new Error('应有记忆服务');
    let failing = true;
    host.provide.use(
      memory,
      wrapMemory(inner, {
        getFullHistory: async (sessionId: string, limit: number) => {
          if (failing) throw new Error('读不出');
          return inner.getFullHistory(sessionId, limit);
        },
      }),
      { priority: 10 },
    );
    const said = (content: string) =>
      archive().archiveIncoming({ sessionId: ROOM, platform: 'onebot', userId: '1', content });
    await expect(said('甲')).rejects.toThrow('读不出');
    failing = false;
    await said('乙');
    expect((await history()).map(m => m.content)).toEqual([expect.stringContaining('乙')]);
  });
});

it('记忆撤回后同名登记，定稿不覆盖这次登记已有的消息', async () => {
  const { host, archive } = await setup();
  const other = (await setup()).host.services.use.get(memory)!;
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const options = { priority: 100, entryId: 'primary' };
  const off = host.provide.use(memory, host.services.use.get(memory)!, options);
  await archive().saveMessage(ROOM, { role: 'user', content: '首次登记', timestamp: now });
  off();
  await other.saveMessage(ROOM, { role: 'user', content: '已存在', timestamp: now + 1 });
  host.provide.use(memory, other, options);
  const inbound: IncomingMessage = { sessionId: ROOM, platform: 'onebot', content: '新写入' };
  await archive().recordArrival(inbound);
  await archive().archiveIncoming({ ...inbound, content: '定稿' });
  expect((await other.getFullHistory(ROOM, 100)).map(row => [row.timestamp, row.content])).toEqual([
    [now + 1, '已存在'],
    [now + 2, '定稿'],
  ]);
});
