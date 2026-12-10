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
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 按地址找房间（findRoom）与找或建（openRoom）：地址是平台、机器人账号与聊天窗口的类型名、目标，按会话记下的字段比，
// 不看会话 id。找或建同步登记：返回之前已记进会话表，同一地址同一拍里再来找到的就是它；建档以随机 id，记下出生平台
// 与聊天窗口。删会话、换后端之后按此刻的会话表找；重启读回之后照样找到（旧写法 id 的记录也一样）。同一地址有几条
// 记录时取建档最早的。建档在返回之后落定：记录写进后端（不等落盘的防抖）才发 session:created，这期间这个会话的入站收录
// 等它；写不进后端的、换后端时新读的表里没有的撤回，在收录里等着它的入站放掉。房间只由找或建建档：入站收录不按消息带的 id 建
// 房间，按 id 建出的空记录也不因原生入站补成房间。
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

  it('新房间的随机 id 撞上这次激活里删过、没记成删过的 id（没有 idGenerated 的旧根会话）：不交出它，落定照常（建档通知、收录往下交）', async () => {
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
    expect(await sm.roomSettled(room.id)).toBe(true);
    expect(await sm.recordInbound({ content: '<消息>', sessionId: room.id, platform: 'onebot', selfId: '10000' })).toBe(
      true,
    );
    expect(created.map(s => s.id)).toEqual([room.id]);
  });

  it('入站收录等 openRoom 的建档落定，落定后由这条入站补名、改窗口的显示名', async () => {
    const { host, sm } = await setup();
    const gate = deferred();
    host.events.use.on('session:created', () => gate.promise);
    const room = sm.openRoom(GROUP);
    let recorded = false;
    const recording = sm.recordInbound(fromGroup(room.id)).then(() => {
      recorded = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(recorded, 'session:created 还没处理完').toBe(false);
    gate.resolve();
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
    expect(await sm.roomSettled(room.id)).toBe(true);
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

  it('没给账号的地址与账号为空串的不是同一个：各找各的', async () => {
    const { sm } = await setup();
    const { selfId: _, ...noAccount } = GROUP;
    const room = sm.openRoom(noAccount);
    expect(await sm.roomSettled(room.id)).toBe(true);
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
    expect(await sm().roomSettled(before.id)).toBe(true);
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
    await new Promise(resolve => setImmediate(resolve));
    expect(sm.getSession('zz-filed')).toMatchObject({ kind: 'owner' });
    expect(sm.getSession('zz-filed')?.originChat).toBeUndefined();
    expect(sm.findRoom(GROUP)).toBeUndefined();
  });
});

describe('新房间的记录落了盘才往里写', () => {
  it('收录与落定都等新房间的记录写进后端，不等落盘的防抖：兑现时后端已有这条记录', async () => {
    const { sm, mem } = await setup();
    const room = sm.openRoom(GROUP);
    expect(await sm.recordInbound(fromGroup(room.id))).toBe(true);
    expect(mem.meta.has(room.id), '收录兑现时后端已有这条记录').toBe(true);
    expect(await sm.roomSettled(room.id)).toBe(true);
    expect(await sm.roomSettled('zz-not-opening'), '不是正在建的会话立即兑现').toBe(true);
  });

  it('新房间陆续到：前一批在写时到的并进下一批，落定只等含自己记录的那一批；落盘次数与一个房间等的批数不随房间数长', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    /** 各批写盘的放行：放行之前这一批一直在写 */
    const gates: Array<() => void> = [];
    let started = 0;
    let finished = 0;
    let free = false;
    mem.commitMetadata = async ops => {
      started++;
      if (!free) {
        const gate = deferred();
        gates.push(gate.resolve);
        await gate.promise;
      }
      await commit(ops);
      finished++;
    };
    const { sm } = await setup(mem);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const count = 20;
    /** 每个房间从建档到落定之间写完的批数 */
    const waited: number[] = [];
    const settling: Array<Promise<boolean>> = [];
    for (let i = 0; i < count; i++) {
      const before = finished;
      const room = sm.openRoom({ ...GROUP, targetId: String(30000 + i) });
      settling.push(
        sm.roomSettled(room.id).then(ok => {
          waited.push(finished - before);
          return ok;
        }),
      );
      await tick();
      // 每到四个放行一批：后到的房间在前一批写着时到
      if (i % 4 === 3) gates.shift()?.();
      await tick();
    }
    let done = false;
    const all = Promise.all(settling).finally(() => {
      done = true;
    });
    while (!done) {
      gates.shift()?.();
      await tick();
    }
    const batches = started;
    free = true;
    for (const release of gates.splice(0)) release();

    expect(await all).toEqual(Array(count).fill(true));
    expect(batches, '落盘次数').toBeLessThanOrEqual(count / 4 + 1);
    expect(Math.max(...waited), '一个房间至多等在写的那一批与含它的那一批').toBeLessThanOrEqual(2);
  });

  it('记录写不进后端：撤回这个房间（不发建档通知、按地址找不到、告警），落定与收录都交回 false；同一地址再来另建，写得进就照常落定', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    let failing = true;
    mem.commitMetadata = async ops => {
      if (failing) throw new Error('<写盘失败>');
      return commit(ops);
    };
    const { sm, created, warns } = await setup(mem);
    const room = sm.openRoom(GROUP);
    const recording = sm.recordInbound(fromGroup(room.id));
    expect(await sm.roomSettled(room.id)).toBe(false);
    expect(await recording, '在收录里等着的这一条放掉').toBe(false);
    expect(sm.getSession(room.id)).toBeUndefined();
    expect(sm.findRoom(GROUP)).toBeUndefined();
    expect(created).toEqual([]);
    expect(warns.some(w => w.includes(room.id) && w.includes('<写盘失败>'))).toBe(true);

    failing = false;
    const again = sm.openRoom(GROUP);
    expect(again.id).not.toBe(room.id);
    expect(await sm.roomSettled(again.id)).toBe(true);
    expect(mem.meta.has(again.id)).toBe(true);
    expect(mem.meta.has(room.id)).toBe(false);
    expect(created.map(s => s.id)).toEqual([again.id]);
  });

  it('同一拍里开的两个新房间写在同一批里：这一批写失败时两个都撤回，落定都交回 false', async () => {
    const mem = fakeMemory();
    let batches = 0;
    mem.commitMetadata = async () => {
      batches++;
      throw new Error('<写盘失败>');
    };
    const { sm, created } = await setup(mem);
    const first = sm.openRoom(GROUP);
    const second = sm.openRoom({ ...GROUP, targetId: '20002' });
    const settled = [sm.roomSettled(first.id), sm.roomSettled(second.id)];
    expect(await Promise.all(settled), '后一个房间等的是前一个发的那一批').toEqual([false, false]);
    expect(batches).toBe(1);
    expect(created).toEqual([]);
  });

  it('写盘期间开始删除：落定与收录交回 false，不算没写进、不告警，不发建档通知', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    const writing = deferred();
    const held = deferred();
    mem.commitMetadata = async ops => {
      writing.resolve();
      await held.promise;
      return commit(ops);
    };
    const { sm, created, warns } = await setup(mem);
    const room = sm.openRoom(GROUP);
    const settled = sm.roomSettled(room.id);
    await writing.promise;
    const deleting = sm.deleteSession(room.id);
    held.resolve();
    await deleting;
    expect(await settled).toBe(false);
    expect(await sm.recordInbound(fromGroup(room.id)), '删完之后带着删掉的 id 的同样放掉').toBe(false);
    expect(created).toEqual([]);
    expect(warns.filter(w => w.includes('撤回'))).toEqual([]);
  });

  it('建档通知途中开始删除（session:created 的监听者删掉它）：落定与等着的收录交回 false', async () => {
    const { host, sm } = await setup();
    host.events.use.on('session:created', session => sm.deleteSession(session.id));
    const room = sm.openRoom(GROUP);
    const recording = sm.recordInbound(fromGroup(room.id));
    expect(await sm.roomSettled(room.id)).toBe(false);
    expect(await recording).toBe(false);
    expect(sm.getSession(room.id)).toBeUndefined();
  });

  it('两个新房间同时落定，前一个所在的一批写失败、后一批顺带把它写进了后端：撤回的那条随之后的落盘删掉，重启后这个地址找到的是另建的', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    const writing = deferred();
    const fail = deferred();
    let batches = 0;
    mem.commitMetadata = async ops => {
      if (++batches === 1) {
        writing.resolve();
        await fail.promise;
        throw new Error('<写盘失败>');
      }
      return commit(ops);
    };
    const first = await setup(mem);
    const withdrawn = first.sm.openRoom(GROUP);
    await writing.promise;
    const other = first.sm.openRoom({ ...GROUP, targetId: '20002' });
    fail.resolve();
    expect(await first.sm.roomSettled(withdrawn.id)).toBe(false);
    expect(await first.sm.roomSettled(other.id)).toBe(true);
    expect(mem.meta.has(withdrawn.id), '后一批顺带写进了撤回的那条').toBe(true);

    const again = first.sm.openRoom(GROUP);
    expect(await first.sm.roomSettled(again.id)).toBe(true);
    expect(mem.meta.has(withdrawn.id)).toBe(false);
    await first.app.stop();
    const second = await setup(mem);
    expect(second.sm.findRoom(GROUP)?.id).toBe(again.id);
  });

  it('换后端时新表还在读：这期间建的房间随旧表留在旧后端，落定与收录交回 false；同一地址在新表里另建，写进新后端', async () => {
    const fallback = fakeMemory({
      'zz-old': { id: 'zz-old', children: [], status: 'waiting', createdAt: 1, updatedAt: 1 },
    });
    const preferred = fakeMemory();
    const gate = deferred();
    const list = preferred.listMetadata;
    preferred.listMetadata = async namespace => {
      await gate.promise;
      return list(namespace);
    };
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(adapterPlugin('onebot-a', { platform: 'onebot', sessionTypes: ONEBOT_TYPES }));
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await new Promise(resolve => setImmediate(resolve));
    expect(sm().getSession('zz-old'), '新表还没读进来').toBeDefined();
    const room = sm().openRoom(GROUP);
    const settled = sm().roomSettled(room.id);
    const recording = sm().recordInbound(fromGroup(room.id));
    gate.resolve();
    expect(await settled).toBe(false);
    expect(await recording, '在收录里等着的这一条放掉').toBe(false);
    expect(sm().getSession('zz-old'), '已换成新表').toBeUndefined();

    const again = sm().openRoom(GROUP);
    expect(again.id).not.toBe(room.id);
    expect(await sm().roomSettled(again.id)).toBe(true);
    expect(preferred.meta.has(again.id)).toBe(true);
    expect(preferred.meta.has(room.id)).toBe(false);
  });
});

describe('新房间在建档通知之前不对外', () => {
  it('按 id 取、列出、按地址找都没有它，同一地址再来找或建交回的是它；session:created 的监听者取得到它', async () => {
    const { host, sm } = await setup();
    const seen: Array<SessionInfo | undefined> = [];
    host.events.use.on('session:created', session => void seen.push(sm.getSession(session.id)));
    const room = sm.openRoom(GROUP);
    expect(sm.openRoom({ ...GROUP })).toBe(room);
    expect(sm.getSession(room.id)).toBeUndefined();
    expect(sm.listSessions()).toEqual([]);
    expect(sm.findRoom(GROUP)).toBeUndefined();
    expect(await sm.roomSettled(room.id)).toBe(true);
    expect(seen).toEqual([room]);
    expect(sm.findRoom(GROUP)).toBe(room);
    expect(sm.listSessions()).toEqual([room]);
  });

  it('写盘失败撤回：落定期间同一窗口另一个账号的房间改了窗口名，正在落定的房间不收 session:updated；撤回之后它一条事件都没有', async () => {
    const OTHER = 'onebot:10001:group:20001';
    const mem = fakeMemory({ [OTHER]: storedRoom(OTHER) });
    const writing = deferred();
    const fail = deferred();
    mem.commitMetadata = async () => {
      writing.resolve();
      await fail.promise;
      throw new Error('<写盘失败>');
    };
    const { host, sm } = await setup(mem);
    const seen: string[] = [];
    host.events.use.on('session:created', session => void seen.push(`created:${session.id}`));
    host.events.use.on('session:updated', session => void seen.push(`updated:${session.id}`));
    host.events.use.on('session:deleted', id => void seen.push(`deleted:${id}`));
    const room = sm.openRoom(GROUP);
    await writing.promise;
    await sm.recordInbound({ ...fromGroup(OTHER), selfId: '10001', groupName: '<新群名>' });
    await new Promise(resolve => setImmediate(resolve));
    expect(sm.getPlace('onebot:group:20001')?.name).toBe('<新群名>');
    expect(seen, '那个账号的房间照常收到').toContain(`updated:${OTHER}`);
    fail.resolve();
    expect(await sm.roomSettled(room.id)).toBe(false);
    expect(seen.filter(each => each.endsWith(room.id))).toEqual([]);
  });
});
