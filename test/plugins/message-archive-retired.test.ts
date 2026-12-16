import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 存档不往删过、不会再回来的会话（会话管理的 isRetired）里写：写进去的没有谁再清（删除的清理已经跑过，或跑完之后就不再有）。
// 一到就记、补成最终样子（含被判定或流控吞掉时的影子归档）、她的输出与工具结果、出站与平台通知都经同一个写入口，一条规则；
// 轮到写时问，排在别的写入后面期间开始的删除也算。没删过的照常写。

const GONE = 'session-0000dead';
const KEPT = 'session-0000beef';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, events, memory, messageArchive });
  await app.plugins.register(memoryInMemoryPlugin);
  /** 她发的网址图片补描述时识图的会话（按图片地址认） */
  const described: string[] = [];
  host.provide.use(media, {
    describeImage: async (url: string) => {
      described.push(url);
      return '<描述>';
    },
  } as never);
  const retired = new Set<string>();
  host.provide.use(sessionManager, {
    isRetired: (id: string) => retired.has(id),
    getSession: (id: string) => (id === GONE && !retired.has(id) ? sessionInfoOf(id, KEPT) : undefined),
  } as never);
  await app.plugins.register(messageArchivePlugin);
  const written: string[] = [];
  host.events.use.on('message-archive:written', ({ sessionId }) => void written.push(sessionId));
  const archived: string[] = [];
  host.events.use.on('inbound:message:archived', ({ sessionId }) => void archived.push(sessionId));
  const replied: string[] = [];
  host.events.use.on('assistant:message:archived', ({ sessionId }) => void replied.push(sessionId));
  const history = async (id: string) => (await host.memory.use.getHistory(id, Infinity)).map(m => m.content);
  /** 记忆服务的提供者本身（不经活句柄）：给代理包一层用 */
  const backend = () => host.services.use.get(memory) as MemoryService;
  return {
    app,
    host,
    archive: host.messageArchive.use,
    retired,
    written,
    archived,
    replied,
    history,
    backend,
    described,
  };
}

const incoming = (sessionId: string, content: string): IncomingMessage => ({
  sessionId,
  platform: 'onebot',
  userId: '1',
  nickname: '甲',
  content,
});

describe('存档不往删过的会话里写', () => {
  it('五个入口都不写，不发写完、入站已归档与她的回复已归档的通知；一到就记不在消息上记时间戳；没删过的照常写', async () => {
    const s = await setup();
    s.retired.add(GONE);
    for (const id of [GONE, KEPT]) {
      const arrived = incoming(id, `<到>${id}`);
      await s.archive.recordArrival(arrived);
      expect(arrived.recordedAt === undefined).toBe(id === GONE);
      const final = await s.archive.archiveIncoming(incoming(id, `<吞>${id}`));
      expect(final === undefined).toBe(id === GONE);
      await s.archive.saveMessage(id, { role: 'assistant', content: `<回>${id}` });
      await s.archive.recordOutbound({ sessionId: id, platform: 'onebot', content: `<出>${id}`, source: 'system' });
      const notice = await s.archive.archiveNotice?.({
        sessionId: id,
        noticeType: 'group_ban',
        content: `<通知>${id}`,
      });
      expect(notice === null).toBe(id === GONE);
    }
    expect(await s.history(GONE)).toEqual([]);
    expect(await s.history(KEPT)).toHaveLength(5);
    expect(s.written.filter(id => id === GONE)).toEqual([]);
    expect(s.archived.filter(id => id === GONE)).toEqual([]);
    expect(s.archived.filter(id => id === KEPT)).toHaveLength(1);
    expect(s.replied).toEqual([KEPT]);
  });

  it('一到就记下之后会话删了、被判定吞掉：补成最终样子时按时间戳改不到，也不在原位置另记，不发入站已归档', async () => {
    const s = await setup();
    const arrived = incoming(KEPT, '<吞>');
    await s.archive.recordArrival(arrived);
    expect(arrived.recordedAt).toBeDefined();
    // 删会话：从开始删除那一步起算删过，删除的清理清掉它的消息历史；之后判定吞掉这一句，交给存档补成最终的样子
    s.retired.add(KEPT);
    await s.host.memory.use.clearSession(KEPT);
    expect(await s.archive.archiveIncoming(arrived)).toBeUndefined();
    expect(await s.history(KEPT)).toEqual([]);
    expect(s.archived).toEqual([]);
  });

  it('她发的网址图片：删过的会话不记，也不在后台识图补描述', async () => {
    const s = await setup();
    s.retired.add(GONE);
    for (const id of [GONE, KEPT])
      await s.archive.recordOutbound({
        sessionId: id,
        platform: 'onebot',
        content: '',
        source: 'agent',
        attachments: [{ kind: 'image', data: `https://example.invalid/${id}.png` }],
      });
    await expect.poll(() => s.described).toEqual([`https://example.invalid/${KEPT}.png`]);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.described).toEqual([`https://example.invalid/${KEPT}.png`]);
    expect(await s.history(GONE)).toEqual([]);
  });

  it('一到就记下的那一条被删除清掉之后才补成最终样子（如判定在等时删了会话、随后被吞掉影子归档）：改不到也不另记', async () => {
    const s = await setup();
    const arrived = incoming(GONE, '<慢>');
    await s.archive.recordArrival(arrived);
    s.retired.add(GONE);
    await s.host.memory.use.clearSession(GONE);
    expect(await s.archive.archiveIncoming(arrived)).toBeUndefined();
    expect(await s.history(GONE)).toEqual([]);
  });

  it('排在同一会话前一条写入后面时开始删除：轮到它时不写', async () => {
    const s = await setup();
    const inner = s.backend();
    const gate = deferred();
    const entered = deferred();
    let first = true;
    s.host.provide.use(
      memory,
      wrapMemory(inner, {
        saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
          if (first) {
            first = false;
            entered.resolve();
            await gate.promise;
          }
          return inner.saveMessage(...args);
        },
      }),
      { priority: 100 },
    );
    const before = s.archive.saveMessage(GONE, { role: 'assistant', content: '<前>' });
    await entered.promise;
    const queued = s.archive.saveMessage(GONE, { role: 'assistant', content: '<后>' });
    s.retired.add(GONE);
    gate.resolve();
    await Promise.all([before, queued]);
    expect(await s.history(GONE)).toEqual(['<前>']);
  });
});

it('子会话在投递排队期间删除，只有已写入的消息算送达', async () => {
  const { host, retired, history } = await setup();
  const saved = deferred();
  const resume = deferred();
  host.events.use.on('message-archive:written', () => {
    saved.resolve();
    return resume.promise;
  });
  const send = async (content: string) => {
    const msg: OutgoingMessage = { sessionId: GONE, platform: 'onebot', source: 'system', content };
    await host.events.use.emit('outbound:message', msg);
    return msg;
  };
  const first = await send('先到');
  await saved.promise;
  const second = await send('后到');
  retired.add(GONE);
  resume.resolve();
  await expect(first.delivery).resolves.toEqual({ ok: true });
  await expect(second.delivery).resolves.toMatchObject({ ok: false });
  expect(await history(GONE)).toEqual(['先到']);
});
