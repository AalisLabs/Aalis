import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 按地址找房间（findRoom）与找或建（openRoom）：地址是平台、机器人账号与聊天窗口的类型名、目标，按会话记下的字段比，
// 不看会话 id。找或建同步登记：返回之前已记进会话表，同一地址同一拍里再来找到的就是它；建档以随机 id，记下出生平台
// 与聊天窗口。删会话、换后端之后按此刻的会话表找；重启读回之后照样找到（旧写法 id 的记录也一样）。同一地址有几条
// 记录时取建档最早的。新房间的记录马上写进后端，不等 1 秒合并窗口，往里写的不等它。房间只由找或建建档：入站收录不按消息带的 id
// 建房间，按 id 建出的空记录也不因原生入站补成房间。
// ════════════════════════════════════════════════════════════

const GROUP: RoomAddress = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };
/** 会话 sessionId 收到群 GROUP 里的一条原生入站（带群名） */
const fromGroup = (sessionId: string) => ({
  content: '<消息>',
  sessionId,
  platform: 'onebot',
  selfId: '10000',
  sessionType: 'group',
  groupId: '20001',
  groupName: '<群名>',
});

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/** 会话管理与一个按会话记录认领账号 10000 的 onebot 适配器（实例 onebot-a）；mem 是记忆后端，stored 预置会话表 */
async function setup(mem = fakeMemory()) {
  const warns: string[] = [];
  const app = new App({ logger: recordingLogger(warns) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, mem as never);
  const sm = () => host.sessionManager.use;
  await app.plugins.register(
    adapterPlugin('onebot-a', {
      platform: 'onebot',
      sessionTypes: ONEBOT_TYPES,
      canHandle: id => roomAddressOf(sm().getSession(id))?.selfId === '10000',
    }),
  );
  await app.plugins.register(sessionManagerPlugin);
  if (app.plugins.getPlugin(sessionManagerPlugin.name)?.state !== 'active') throw new Error('会话管理未激活');
  const created: SessionInfo[] = [];
  host.events.use.on('session:created', session => void created.push(structuredClone(session)));
  return { app, host, sm: sm(), mem, warns, created };
}

describe('openRoom：按地址找或建', () => {
  it('没有就以随机 id 建档：记下出生平台与聊天窗口（多方标记按平台的声明），room、waiting、没有名字与创建来源', async () => {
    const { sm, created } = await setup();
    const room = sm.openRoom(GROUP);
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
    expect(sm.getPlace('onebot:group:20001')?.name, '场所记录当场就有，显示名先用场所键').toBe('onebot:group:20001');
    await expect.poll(() => created.map(s => s.id)).toEqual([room.id]);
    expect(sm.getSession(room.id)).toBe(room);
  });

  it('平台没有适配器（停用、重载期间）：不知道它的类型声明，不建档、抛错，不告警；这个平台已有的房间照常找到', async () => {
    const DIRECT: RoomAddress = { platform: 'other', selfId: '10000', type: 'direct', targetId: '30001' };
    const stored = { ...storedRoom('other:10000:direct:30001'), originChat: { ...DIRECT, multiParty: false } };
    const { sm, warns } = await setup(fakeMemory({ 'room-a': { ...stored, id: 'room-a' } }));
    expect(() => sm.openRoom({ ...DIRECT, targetId: '30002' })).toThrow('other');
    expect(sm.listSessions().map(s => s.id)).toEqual(['room-a']);
    expect(warns.filter(w => w.includes('没有声明类型'))).toEqual([]);
    expect(sm.openRoom(DIRECT).id).toBe('room-a');
  });

  it('新房间的随机 id 撞上这次激活里删过、没记成删过的 id（没有 idGenerated 的旧根会话）：不交出它（建档通知、收录往下交照常）', async () => {
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    const old = 'session-0000aaaa';
    const { sm, created } = await setup(
      fakeMemory({
        [old]: { id: old, children: [], status: 'waiting', createdAt: 1, updatedAt: 1, createdFrom: 'webui' },
      }),
    );
    await sm.deleteSession(old);
    expect(sm.isRetired(old), '记录上没有 idGenerated，不记成删过').toBe(false);
    expect(sm.generationOf(old)).toBe(1);
    uuid
      .mockReturnValueOnce('0000aaaa-0000-4000-8000-000000000000')
      .mockReturnValueOnce('0000bbbb-0000-4000-8000-000000000000');
    const room = sm.openRoom(GROUP);
    expect(room.id).toBe('session-0000bbbb');
    expect(await sm.recordInbound({ content: '<消息>', sessionId: room.id, platform: 'onebot', selfId: '10000' })).toBe(
      true,
    );
    expect(created.map(s => s.id)).toEqual([room.id]);
  });

  it('刚建的房间当场就能收录：由这条入站补名、改窗口的显示名，建档通知的监听者还没跑完也一样', async () => {
    const { host, sm } = await setup();
    const gate = deferred();
    host.events.use.on('session:created', () => gate.promise);
    const room = sm.openRoom(GROUP);
    expect(sm.openRoom({ ...GROUP })).toBe(room);
    expect(await sm.recordInbound(fromGroup(room.id))).toBe(true);
    expect(sm.getSession(room.id)?.name).toBe('<群名>');
    expect(sm.getPlace('onebot:group:20001')?.name).toBe('<群名>');
    expect(sm.listSessions()).toEqual([room]);
    gate.resolve();
  });

  it('建档通知途中被删（session:created 的监听者删掉它）：带着它的入站放掉', async () => {
    const { host, sm } = await setup();
    host.events.use.on('session:created', session => sm.deleteSession(session.id));
    const room = sm.openRoom(GROUP);
    await macrotask();
    expect(sm.getSession(room.id)).toBeUndefined();
    expect(await sm.recordInbound(fromGroup(room.id))).toBe(false);
  });
});

describe('findRoom：按记录找', () => {
  it('没有这个地址的房间为 undefined；账号、类型名、目标、平台任一不同都不算；子会话不算', async () => {
    const { sm } = await setup();
    expect(sm.findRoom(GROUP)).toBeUndefined();
    const room = sm.openRoom(GROUP);
    await sm.createChildSession(room.id, { name: '<子会话>' });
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

  it('没给账号的地址与账号为空串的不是同一个：各找各的', async () => {
    const { sm } = await setup();
    const { selfId: _, ...noAccount } = GROUP;
    const room = sm.openRoom(noAccount);
    expect(sm.findRoom({ ...GROUP, selfId: '' })).toBeUndefined();
    expect(sm.findRoom(noAccount)).toBe(room);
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
    const gate = deferred();
    host.events.use.on('session:deleted', id => (id === 'room-a' ? gate.promise : undefined));
    const deleting = sm.deleteSession('room-a');
    expect(sm.findRoom(GROUP)?.id, '删除开始之后').toBe('room-b');
    await sm.deleteSession('room-b');
    expect(sm.findRoom(GROUP)).toBeUndefined();
    const fresh = sm.openRoom(GROUP);
    expect(['room-a', 'room-b']).not.toContain(fresh.id);
    gate.resolve();
    await deleting;
    expect(sm.findRoom(GROUP), '删除期间建的新会话不被这次删除删掉').toBe(fresh);
  });

  it('换后端：按新后端的表找', async () => {
    const LEGACY = 'onebot:10000:group:20001';
    const fallback = fakeMemory();
    const preferred = fakeMemory({ [LEGACY]: storedRoom(LEGACY) });
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(adapterPlugin('onebot-a', { platform: 'onebot', sessionTypes: ONEBOT_TYPES }));
    await app.plugins.register(sessionManagerPlugin, {});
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

describe('入站收录不建房间', () => {
  it('会话表里没有这个 id 的原生入站：不按它建档，按地址也找不到房间', async () => {
    const { sm, created } = await setup();
    await sm.recordInbound(fromGroup('zz-unrecorded'));
    expect(sm.getSession('zz-unrecorded')).toBeUndefined();
    expect(sm.findRoom(GROUP)).toBeUndefined();
    expect(created).toEqual([]);
  });

  it('按 id 建出的空记录收到原生入站：不补出生平台与聊天窗口，仍不是房间（有适配器按 id 认领它也一样）', async () => {
    const { app, sm } = await setup();
    await app.plugins.register(
      adapterPlugin('onebot-by-id', { platform: 'onebot', canHandle: id => id === 'zz-filed' }),
    );
    await sm.ensureSession('zz-filed');
    await sm.recordInbound(fromGroup('zz-filed'));
    await macrotask();
    expect(sm.getSession('zz-filed')).toMatchObject({ kind: 'owner' });
    expect(sm.getSession('zz-filed')?.originChat).toBeUndefined();
    expect(sm.findRoom(GROUP)).toBeUndefined();
  });
});

describe('新房间的记录马上写进后端', () => {
  it('不等 1 秒合并窗口；一批在写时陆续到的并进下一批，落盘次数不随房间数长', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    const first = deferred();
    let batches = 0;
    mem.commitMetadata = async ops => {
      if (++batches === 1) await first.promise;
      return commit(ops);
    };
    const { sm } = await setup(mem);
    const rooms = Array.from({ length: 20 }, (_, i) => sm.openRoom({ ...GROUP, targetId: String(30000 + i) }));
    await macrotask();
    expect(batches, '第一批还在写，后面的等着').toBe(1);
    first.resolve();
    await macrotask();
    expect(rooms.every(room => mem.meta.has(room.id))).toBe(true);
    expect(batches).toBe(2);
  });

  it('写不进后端：房间照常可用、告警一条，随之后的落盘再写，重启后这个地址找到的还是它', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    let failing = true;
    mem.commitMetadata = async ops => {
      if (failing) throw new Error('<写盘失败>');
      return commit(ops);
    };
    const first = await setup(mem);
    const room = first.sm.openRoom(GROUP);
    await macrotask();
    expect(first.warns.some(w => w.includes('持久化会话失败'))).toBe(true);
    expect(await first.sm.recordInbound(fromGroup(room.id))).toBe(true);
    expect(first.sm.findRoom(GROUP)).toBe(room);
    failing = false;
    await first.app.stop();
    const second = await setup(mem);
    expect(second.sm.findRoom(GROUP)?.id).toBe(room.id);
  });
});
