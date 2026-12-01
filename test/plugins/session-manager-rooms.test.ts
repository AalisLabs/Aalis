import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import {
  type RoomAddress,
  roomAddressOf,
  type SessionInfo,
  sessionManager,
} from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { adapterPlugin, ONEBOT_TYPES, recordingLogger } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 按地址找房间（findRoom）与找或建（openRoom）：地址是平台、机器人账号与聊天窗口的类型名、目标，按会话记下的字段比，
// 不看会话 id。找或建同步登记：返回之前已记进会话表，同一地址同一拍里再来找到的就是它；建档以随机 id，记下出生平台
// 与聊天窗口。删会话、换后端之后按此刻的会话表找；重启读回之后照样找到（旧写法 id 的记录也一样）。同一地址有几条
// 记录时取建档最早的。session:created 与窗口的场所记录在返回之后落定，这期间这个会话的入站收录等它们。
// ════════════════════════════════════════════════════════════

const GROUP: RoomAddress = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 会话管理与一个按会话记录认领账号 10000 的 onebot 适配器（实例 onebot-a）；mem 是记忆后端，stored 预置会话表 */
async function setup(mem = fakeMemory()) {
  const warns: string[] = [];
  const app = new App({ logLevel: 'error', logger: recordingLogger(warns) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, mem as never);
  const sm = () => host.sessionManager.use;
  await app.plugin(
    adapterPlugin('onebot-a', {
      platform: 'onebot',
      sessionTypes: ONEBOT_TYPES,
      canHandle: id => roomAddressOf(sm().getSession(id))?.selfId === '10000',
    }),
  );
  await app.plugin(sessionManagerPlugin);
  if (app.plugins.getPlugin(sessionManagerPlugin.name)?.state !== 'active') throw new Error('会话管理未激活');
  const created: SessionInfo[] = [];
  host.events.use.on('session:created', session => void created.push(structuredClone(session)));
  return { app, host, sm: sm(), mem, warns, created };
}

describe('openRoom：按地址找或建', () => {
  it('没有就以随机 id 建档：记下出生平台与聊天窗口（多方标记按平台的声明），room、waiting、没有名字与创建来源；返回时已在会话表里', async () => {
    const { sm, created } = await setup();
    const room = sm.openRoom(GROUP);
    expect(sm.getSession(room.id), '返回之前已记进会话表').toBe(room);
    expect(room.id).toMatch(/^session-[0-9a-f]{8}$/);
    expect(room).toMatchObject({
      kind: 'room',
      status: 'waiting',
      originPlatform: 'onebot',
      originChat: { type: 'group', multiParty: true, selfId: '10000', targetId: '20001' },
    });
    expect(room.name).toBeUndefined();
    expect(room.parentId).toBeUndefined();
    expect(room.createdFrom, '没有创建来源').toBeUndefined();
    await expect.poll(() => created.map(s => s.id)).toEqual([room.id]);
  });

  it('同一地址同一拍里再来：找到的是同一个会话，只建一次档', async () => {
    const { sm, created } = await setup();
    const first = sm.openRoom(GROUP);
    const second = sm.openRoom({ ...GROUP });
    expect(second).toBe(first);
    expect(sm.findRoom(GROUP)).toBe(first);
    await expect.poll(() => created.length).toBe(1);
    expect(sm.listSessions()).toHaveLength(1);
  });

  it('入站收录等 openRoom 的建档落定，落定后由这条入站补名、改窗口的显示名', async () => {
    const { host, sm } = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    host.events.use.on('session:created', () => gate);
    const room = sm.openRoom(GROUP);
    let recorded = false;
    const recording = sm
      .recordInbound({
        content: '<消息>',
        sessionId: room.id,
        platform: 'onebot',
        selfId: '10000',
        sessionType: 'group',
        groupId: '20001',
        groupName: '<群名>',
      })
      .then(() => {
        recorded = true;
      });
    await new Promise(resolve => setImmediate(resolve));
    expect(recorded, 'session:created 还没处理完').toBe(false);
    release();
    await recording;
    expect(sm.getSession(room.id)?.name).toBe('<群名>');
    expect(sm.getPlace('onebot:group:20001')?.name).toBe('<群名>');
  });
});

describe('findRoom：按记录找', () => {
  it('没有这个地址的房间为 undefined；账号、类型名、目标、平台任一不同都不算；子会话不算', async () => {
    const { sm } = await setup();
    expect(sm.findRoom(GROUP)).toBeUndefined();
    const room = sm.openRoom(GROUP);
    await sm.createChildSession(room.id, { name: '<子任务>' });
    for (const other of [
      { ...GROUP, selfId: '10001' },
      { ...GROUP, type: 'private' },
      { ...GROUP, targetId: '20002' },
      { ...GROUP, platform: 'other' },
    ]) {
      expect(sm.findRoom(other), JSON.stringify(other)).toBeUndefined();
    }
    expect(sm.findRoom(GROUP)).toBe(room);
  });

  it('旧写法 id 的记录（平台、账号、聊天窗口都记齐了）：按记录找到，id 不变；找或建也回它', async () => {
    const LEGACY = 'onebot:10000:group:20001';
    const { sm } = await setup(fakeMemory({ [LEGACY]: storedRoom(LEGACY, '<群名>') }));
    expect(sm.findRoom(GROUP)?.id).toBe(LEGACY);
    expect(sm.openRoom(GROUP).id).toBe(LEGACY);
    expect(sm.listSessions()).toHaveLength(1);
  });

  it('同一地址有几条记录：取建档最早的，同时建档的取 id 小的；与读表的先后无关', async () => {
    const at = (id: string, createdAt: number) => ({ ...storedRoom('onebot:10000:group:20001'), id, createdAt });
    const { sm } = await setup(
      fakeMemory({ 'room-c': at('room-c', 5), 'room-b': at('room-b', 3), 'room-a': at('room-a', 3) }),
    );
    expect(sm.findRoom(GROUP)?.id).toBe('room-a');
  });

  it('删会话：开始删除那一步起找不到它，找或建另起一个新 id 的会话；删掉之后同一地址的另一条记录接着被找到', async () => {
    const at = (id: string, createdAt: number) => ({ ...storedRoom('onebot:10000:group:20001'), id, createdAt });
    const { host, sm } = await setup(fakeMemory({ 'room-a': at('room-a', 1), 'room-b': at('room-b', 2) }));
    expect(sm.findRoom(GROUP)?.id).toBe('room-a');
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    host.events.use.on('session:deleted', id => (id === 'room-a' ? gate : undefined));
    const deleting = sm.deleteSession('room-a');
    expect(sm.findRoom(GROUP)?.id, '删除开始之后').toBe('room-b');
    await sm.deleteSession('room-b');
    expect(sm.findRoom(GROUP)).toBeUndefined();
    const fresh = sm.openRoom(GROUP);
    expect(['room-a', 'room-b']).not.toContain(fresh.id);
    release();
    await deleting;
    expect(sm.findRoom(GROUP), '删除期间建的新会话不被这次删除删掉').toBe(fresh);
  });

  it('换后端：按新后端的表找', async () => {
    const LEGACY = 'onebot:10000:group:20001';
    const fallback = fakeMemory();
    const preferred = fakeMemory({ [LEGACY]: storedRoom(LEGACY) });
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugin(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    const before = sm().openRoom(GROUP);
    expect(sm().findRoom(GROUP)).toBe(before);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => sm().findRoom(GROUP)?.id).toBe(LEGACY);
  });

  it('重启读回：找或建记下的房间重启之后按地址照样找到，id 不变', async () => {
    const mem = fakeMemory();
    const first = await setup(mem);
    const room = first.sm.openRoom(GROUP);
    await expect.poll(() => first.sm.getSession(room.id)?.originInstance).toBe('onebot-a');
    await first.app.stop();
    const second = await setup(mem);
    expect(second.sm.findRoom(GROUP)?.id).toBe(room.id);
  });
});
