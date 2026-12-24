import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { deletedSince, type RoomAddress, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { adapterPlugin, ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { holdStep } from '../helpers/hold-step.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 删过、不会再回来的会话 id（isRetired）：id 由会话管理给的会话（IM 房间、网页新建的会话、子会话）从开始删除那一步起就是，
// 跟会话表一起存在后端里，会话管理重新激活、宿主重启之后照样认得，带着它的入站（平台消息与带 source 的注入）收录照样放掉，新会话
// 的 id 也不取它；换后端时跟会话表一样换成新后端里记下的。id 是不是会话管理给的只看会话记录上的标记（随记录落盘），没有这个
// 标记的记录一律不算。按固定 id 建档、删掉之后照常补建的本机会话不算；没建过档的 id 不算。删过的 id 落盘时只写
// 新增的，写失败的下一批照样写。
// ════════════════════════════════════════════════════════════

const GROUP: RoomAddress = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };
/** 会话 sessionId 收到群 GROUP 里的一条入站；source 给了就是带 source 的注入 */
const fromGroup = (sessionId: string, source?: string) => ({
  content: '<消息>',
  sessionId,
  platform: 'onebot',
  selfId: '10000',
  sessionType: 'group',
  groupId: '20001',
  ...(source === undefined ? {} : { source }),
});

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

const onebotAdapter = adapterPlugin('onebot-a', { platform: 'onebot', sessionTypes: ONEBOT_TYPES });

/** 会话管理与 onebot 的适配器，记忆后端是 mem；给了 logHub 时告警及以上的日志交给它 */
async function setup(mem = fakeMemory(), logHub?: LogHub) {
  const app = new App({ logger: logHub ? new DefaultLogger('app', 'warn', logHub) : silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, mem as never);
  await app.plugins.register(onebotAdapter);
  await app.plugins.register(sessionManagerPlugin);
  return { app, host, sm: () => host.sessionManager.use };
}

/** 在 mem 上开一个群的房间、等它落定再删掉，交回它的 id；删的这一笔落了盘才返回 */
async function deletedRoom(mem: ReturnType<typeof fakeMemory>): Promise<string> {
  const { app, sm } = await setup(mem);
  const { id } = sm().openRoom(GROUP);
  expect(await sm().roomSettled(id)).toBe(true);
  await sm().deleteSession(id);
  await app.stop();
  return id;
}

describe('isRetired：删过、不会再回来的会话 id', () => {
  it('房间从开始删除那一步起就是，删完之后一直是；没建过档的 id 不是', async () => {
    const { host, sm } = await setup();
    const { id } = sm().openRoom(GROUP);
    await sm().roomSettled(id);
    expect(sm().isRetired(id)).toBe(false);
    let during: boolean | undefined;
    host.events.use.on('session:deleted', deleted => {
      if (deleted === id) during = sm().isRetired(id);
    });
    await sm().deleteSession(id);
    expect(during, '发删除事件时已经是').toBe(true);
    expect(sm().isRetired(id)).toBe(true);
    expect(sm().isRetired('zz-never-filed')).toBe(false);
  });

  it('id 由会话管理给的都是：网页新建的会话连同随它删掉的子会话、单独删掉的子会话；按固定 id 建档的不是，删掉之后照常按同一个 id 补建', async () => {
    const { sm } = await setup();
    const local = await sm().ensureSession('zz-local');
    const web = await sm().createSession({}, { createdFrom: 'webui' });
    const child = await sm().createChildSession(web.id);
    const kept = await sm().createSession({}, { createdFrom: 'webui' });
    const alone = await sm().createChildSession(kept.id);
    await sm().deleteSession(local.id);
    await sm().deleteSession(web.id);
    await sm().deleteSession(alone.id);
    for (const id of [web.id, child.id, alone.id]) expect(sm().isRetired(id), id).toBe(true);
    expect(sm().isRetired(local.id)).toBe(false);
    expect(sm().isRetired(kept.id), '没删的').toBe(false);
    expect(await sm().recordInbound({ content: '<消息>', sessionId: web.id, platform: 'webui' })).toBe(false);
    await sm().ensureSession(local.id);
    expect(await sm().recordInbound({ content: '<消息>', sessionId: local.id, platform: 'webui' })).toBe(true);
  });

  it('id 是不是会话管理给的随记录落盘：房间、网页新建的会话与子会话的记录带着，按固定 id 建档的不带；宿主重启之后删掉照样认', async () => {
    const mem = fakeMemory();
    const first = await setup(mem);
    const room = first.sm().openRoom(GROUP);
    expect(await first.sm().roomSettled(room.id)).toBe(true);
    const web = await first.sm().createSession({}, { createdFrom: 'webui' });
    const child = await first.sm().createChildSession(web.id);
    const local = await first.sm().ensureSession('zz-local');
    await first.app.stop();
    for (const { id } of [room, web, child]) expect(mem.meta.get(id)?.idGenerated, id).toBe(true);
    expect(mem.meta.get(local.id)).not.toHaveProperty('idGenerated');

    const { sm } = await setup(mem);
    for (const { id } of [room, web, local]) await sm().deleteSession(id);
    for (const { id } of [room, web, child]) expect(sm().isRetired(id), id).toBe(true);
    expect(sm().isRetired(local.id)).toBe(false);
  });

  it('按 id 建档遇到删过的 id 报错、不建档：删掉之后 ensureSession 与 createChildSession 都不把它建回会话表', async () => {
    const { sm } = await setup();
    const room = sm().openRoom(GROUP);
    await sm().roomSettled(room.id);
    const web = await sm().createSession({}, { createdFrom: 'webui' });
    const child = await sm().createChildSession(web.id);
    await sm().deleteSession(room.id);
    await sm().deleteSession(web.id);
    for (const { id } of [room, web, child]) {
      await expect(sm().ensureSession(id), id).rejects.toThrow('已删除');
      await expect(sm().createChildSession(id), id).rejects.toThrow('已删除');
      expect(sm().getSession(id), id).toBeUndefined();
    }
    expect(sm().listSessions()).toEqual([]);
  });

  it('删除进行中按 id 建档同样报错：删除事件里调 ensureSession 与 createChildSession，删完之后会话表里没有它', async () => {
    const { host, sm } = await setup();
    const web = await sm().createSession({}, { createdFrom: 'webui' });
    const during: Array<Promise<unknown>> = [];
    host.events.use.on('session:deleted', id => {
      if (id === web.id) during.push(sm().ensureSession(id), sm().createChildSession(id));
    });
    await sm().deleteSession(web.id);
    const settled = await Promise.allSettled(during);
    expect(settled.map(s => s.status)).toEqual(['rejected', 'rejected']);
    expect(sm().getSession(web.id)).toBeUndefined();
    expect(sm().listSessions()).toEqual([]);
  });

  it('没有这个标记的记录（这个标记之前建档的房间、根会话与子会话）删掉之后都不算删过：不按种类认', async () => {
    const old = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      children: [],
      status: 'waiting',
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
    const { sm } = await setup(
      fakeMemory({
        'old-room': old('old-room', {
          originPlatform: 'onebot',
          originChat: { type: 'group', multiParty: true, selfId: '10000', targetId: '20002' },
        }),
        'old-root': old('old-root', { createdFrom: 'webui', children: ['old-child'] }),
        'old-child': old('old-child', { parentId: 'old-root' }),
      }),
    );
    await sm().deleteSession('old-room');
    await sm().deleteSession('old-root');
    for (const id of ['old-room', 'old-root', 'old-child']) expect(sm().isRetired(id), id).toBe(false);
  });

  it('删过的 id 落盘只写新增的：之后的落盘不再重写之前删过的；这一批写失败的，下一批照样写上', async () => {
    const mem = fakeMemory();
    /** 写成了的每一批里删过的 id */
    const written: string[][] = [];
    let fail = false;
    const commit = mem.commitMetadata;
    mem.commitMetadata = async ops => {
      const retired = ops.filter(o => o.op === 'put' && o.namespace === 'sessions-retired').map(o => o.key);
      if (fail && retired.length > 0) {
        fail = false;
        throw new Error('<写失败>');
      }
      written.push(retired);
      return commit(ops);
    };
    const first = await setup(mem);
    const before = await first.sm().createSession({}, { createdFrom: 'webui' });
    await first.sm().deleteSession(before.id);
    await first.app.stop();

    const { app, sm } = await setup(mem);
    const web = await sm().createSession({}, { createdFrom: 'webui' });
    await sm().deleteSession(web.id);
    fail = true;
    // 房间落定时发的那一批写失败、房间撤回；再开一次，下一批写上
    expect(await sm().roomSettled(sm().openRoom(GROUP).id)).toBe(false);
    const room = sm().openRoom(GROUP);
    expect(await sm().roomSettled(room.id)).toBe(true);
    await sm().deleteSession(room.id);
    await app.stop();

    expect(written.flat()).toEqual([before.id, web.id, room.id]);
    const back = await setup(mem);
    for (const id of written.flat()) expect(back.sm().isRetired(id), id).toBe(true);
  });

  it('会话管理重新激活之后照样是：带着它的平台消息与带 source 的注入收录放掉，同一地址找或建另起新 id', async () => {
    const { app, sm } = await setup();
    const { id } = sm().openRoom(GROUP);
    await sm().roomSettled(id);
    await sm().deleteSession(id);

    expect(await app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(app);

    expect(sm().isRetired(id)).toBe(true);
    expect(await sm().recordInbound(fromGroup(id))).toBe(false);
    expect(await sm().recordInbound(fromGroup(id, 'scheduler'))).toBe(false);
    const fresh = sm().openRoom(GROUP);
    expect(fresh.id).not.toBe(id);
    expect(await sm().roomSettled(fresh.id)).toBe(true);
    expect(await sm().recordInbound(fromGroup(fresh.id))).toBe(true);
  });

  it('落盘的一批里删过的房间 id 写在会话记录的删除之后：后端停在半途时不会已记为删过、记录却还在会话表里', async () => {
    const mem = fakeMemory();
    const batches: string[][] = [];
    const commit = mem.commitMetadata;
    mem.commitMetadata = async ops => {
      batches.push(ops.map(o => `${o.op} ${o.namespace}`));
      return commit(ops);
    };
    const { app, sm } = await setup(mem);
    const { id } = sm().openRoom(GROUP);
    await sm().roomSettled(id);
    await sm().deleteSession(id);
    await app.stop();
    const batch = batches.find(ops => ops.includes('put sessions-retired'));
    expect(batch).toContain('del sessions');
    expect(batch?.lastIndexOf('del sessions')).toBeLessThan(batch?.indexOf('put sessions-retired') ?? -1);
  });

  it('新会话的 id 不取后端里记下的删过的 id（之前的激活里删的也一样）', async () => {
    const reused = '0000aaaa-0000-4000-8000-000000000000';
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    const mem = fakeMemory();
    const first = await setup(mem);
    uuid.mockReturnValueOnce(reused);
    const { id } = first.sm().openRoom(GROUP);
    expect(id).toBe('session-0000aaaa');
    await first.sm().roomSettled(id);
    await first.sm().deleteSession(id);
    await first.app.stop();
    const { sm } = await setup(mem);
    uuid.mockReturnValueOnce(reused).mockReturnValueOnce('0000bbbb-0000-4000-8000-000000000000');
    expect(sm().openRoom(GROUP).id).toBe('session-0000bbbb');
    uuid.mockReturnValueOnce(reused).mockReturnValueOnce('0000cccc-0000-4000-8000-000000000000');
    expect((await sm().createSession({}, { createdFrom: 'webui' })).id).toBe('session-0000cccc');
  });

  it('换后端：跟会话表一样换成新后端里记下的，旧后端里删的随旧表留在旧后端，不并进新后端', async () => {
    const preferred = fakeMemory();
    const retiredThere = await deletedRoom(preferred);
    const fallback = fakeMemory();
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(onebotAdapter);
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    const { id: retiredHere } = sm().openRoom(GROUP);
    await sm().roomSettled(retiredHere);
    await sm().deleteSession(retiredHere);
    expect(sm().isRetired(retiredThere)).toBe(false);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => sm().isRetired(retiredThere)).toBe(true);
    expect(await sm().recordInbound(fromGroup(retiredThere, 'scheduler'))).toBe(false);
    expect(sm().isRetired(retiredHere), '换后端即换库，旧后端里删的不并进来').toBe(false);
    await app.stop();

    const back = await setup(fallback);
    expect(back.sm().isRetired(retiredHere), '旧后端里删的写回了旧后端').toBe(true);
    expect(back.sm().isRetired(retiredThere)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════
// 删过几次（generationOf）：所有会话都记，跟会话表存在同一个后端里（命名空间 sessions-deletions，键是会话 id，内容 { times }），
// 会话管理重新激活、宿主重启之后照样；按固定 id 建档、删掉之后照常补建的会话也记，补建之后不变。落盘只写变了的；一批在途时同一个
// id 又删了一次的，下一批写上新的次数。读回时次数不是正整数的不载入、告警；换后端时还没落盘的写回旧后端，不写进新后端。会话表读不出来
// 时交回 undefined，与没删过的 0 分得开。记下之后删没删过由 deletedSince 判：两次都读得出、后一次更大的算；记下时读不出的只认不会再
// 回来的
// ════════════════════════════════════════════════════════════

describe('deletedSince：记下之后这个会话删过没有', () => {
  it.each<[string, { before?: number; now?: number; retired?: boolean }, boolean]>([
    ['次数没变', { before: 1, now: 1 }, false],
    ['次数变大了', { before: 1, now: 2 }, true],
    ['次数更小（换了后端）', { before: 2, now: 1 }, false],
    ['记下时读得出，此刻读不出', { before: 1 }, false],
    ['记下时读不出，此刻读得出', { now: 1 }, false],
    ['记下时读不出，会话删过、不会再回来', { now: 1, retired: true }, true],
  ])('%s：%o → %s', (_name, { before, now, retired = false }, deleted) => {
    const sessions = { generationOf: () => now, isRetired: () => retired };
    expect(deletedSince(sessions, 'zz-local', before)).toBe(deleted);
  });
});

describe('generationOf：删过几次，跟会话表一起存', () => {
  it('会话表读不出来时没有值，读出来之后照记下的', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const mem = fakeMemory();
      await mem.commitMetadata([{ op: 'put', namespace: 'sessions-deletions', key: 'zz-local', data: { times: 1 } }]);
      const unreadable = vi.spyOn(mem, 'listMetadata').mockRejectedValue(new Error('<连不上>'));
      const booting = setup(mem);
      await vi.advanceTimersByTimeAsync(15_000);
      const { sm } = await booting;
      expect([sm().generationOf('zz-local'), sm().generationOf('zz-never')]).toEqual([undefined, undefined]);
      unreadable.mockRestore();
      await vi.advanceTimersByTimeAsync(10_000);
      expect([sm().generationOf('zz-local'), sm().generationOf('zz-never')]).toEqual([1, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('按固定 id 建档的会话删掉之后是 1，补建不变，会话管理重新激活之后照样是 1；再删一次是 2，宿主重启之后照样', async () => {
    const mem = fakeMemory();
    const { app, sm } = await setup(mem);
    await sm().ensureSession('zz-local');
    await sm().deleteSession('zz-local');
    await sm().ensureSession('zz-local');
    expect(sm().generationOf('zz-local')).toBe(1);

    expect(await app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(app);
    expect(sm().generationOf('zz-local'), '重新激活之后').toBe(1);
    expect(sm().generationOf('zz-never'), '没删过的').toBe(0);
    await sm().deleteSession('zz-local');
    await app.stop();

    expect(await mem.listMetadata('sessions-deletions')).toEqual([{ key: 'zz-local', data: { times: 2 } }]);
    const back = await setup(mem);
    expect(back.sm().generationOf('zz-local'), '宿主重启之后').toBe(2);
  });

  it('id 由会话管理给的会话（连同子会话）同样记，新会话的 id 照旧避开记着的', async () => {
    const mem = fakeMemory();
    const first = await setup(mem);
    const web = await first.sm().createSession({}, { createdFrom: 'webui' });
    const child = await first.sm().createChildSession(web.id);
    await first.sm().deleteSession(web.id);
    await first.app.stop();
    const rows = await mem.listMetadata('sessions-deletions');
    expect(Object.fromEntries(rows.map(row => [row.key, row.data]))).toEqual({
      [web.id]: { times: 1 },
      [child.id]: { times: 1 },
    });
    const { sm } = await setup(mem);
    expect([sm().generationOf(web.id), sm().generationOf(child.id)]).toEqual([1, 1]);
  });

  it('落盘只写变了的；一批在途时同一个 id 又删了一次，下一批写上新的次数', async () => {
    const mem = fakeMemory();
    const commit = mem.commitMetadata;
    /** 每一批写的删过的次数 */
    const written: Array<Array<[string, unknown]>> = [];
    let hold: ReturnType<typeof holdStep> | undefined;
    mem.commitMetadata = async ops => {
      const deletions = ops.filter(o => o.op === 'put' && o.namespace === 'sessions-deletions');
      if (deletions.length > 0) written.push(deletions.map(o => [o.key, o.data]));
      const held = hold;
      hold = undefined;
      if (held && deletions.length > 0) await held.wait();
      return commit(ops);
    };
    const { app, sm } = await setup(mem);
    await sm().ensureSession('zz-local');
    const first = holdStep();
    hold = first;
    await sm().deleteSession('zz-local');
    await first.entered;
    await sm().ensureSession('zz-local');
    await sm().deleteSession('zz-local');
    first.release();
    await app.stop();

    expect(written).toEqual([[['zz-local', { times: 1 }]], [['zz-local', { times: 2 }]]]);
    expect(await mem.listMetadata('sessions-deletions')).toEqual([{ key: 'zz-local', data: { times: 2 } }]);
  });

  it('记下的次数不是正整数的不载入、记一条 warn，这些会话按没删过算', async () => {
    const mem = fakeMemory();
    const stored: Array<[string, unknown]> = [
      ['zz-zero', 0],
      ['zz-text', '2'],
      ['zz-half', 1.5],
      ['zz-good', 3],
    ];
    await mem.commitMetadata(
      stored.map(([key, times]) => ({ op: 'put', namespace: 'sessions-deletions', key, data: { times } })),
    );
    const hub = new LogHub();
    const warns: string[] = [];
    const off = hub.onEntry(entry => void (entry.level === 'warn' && warns.push(entry.message)));
    const { sm } = await setup(mem, hub);
    await expect.poll(() => sm().generationOf('zz-good')).toBe(3);
    off();
    expect(['zz-zero', 'zz-text', 'zz-half'].map(id => sm().generationOf(id))).toEqual([0, 0, 0]);
    const wrong = warns.filter(message => message.startsWith('删过的次数不是正整数'));
    expect(wrong).toHaveLength(1);
    for (const id of ['zz-zero', 'zz-text', 'zz-half']) expect(wrong[0]).toContain(id);
    expect(wrong[0]).not.toContain('zz-good');
  });

  it('换后端：还没落盘的次数写回旧后端，不写进新后端；之后照新后端里记下的', async () => {
    const preferred = fakeMemory();
    await preferred.commitMetadata([
      { op: 'put', namespace: 'sessions-deletions', key: 'zz-there', data: { times: 2 } },
    ]);
    const fallback = fakeMemory();
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    await sm().ensureSession('zz-here');
    await sm().deleteSession('zz-here');

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => sm().generationOf('zz-there')).toBe(2);
    expect(sm().generationOf('zz-here')).toBe(0);
    await sm().ensureSession('zz-other');
    await app.stop();

    expect(await preferred.listMetadata('sessions-deletions')).toEqual([{ key: 'zz-there', data: { times: 2 } }]);
    expect(await fallback.listMetadata('sessions-deletions')).toEqual([{ key: 'zz-here', data: { times: 1 } }]);
  });

  it('换后端时旧后端写不进：没写成的次数也不写进新后端', async () => {
    const preferred = fakeMemory();
    const fallback = fakeMemory();
    const commit = fallback.commitMetadata;
    let broken = false;
    fallback.commitMetadata = async ops => {
      if (broken) throw new Error('<旧后端写不进>');
      return commit(ops);
    };
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    await sm().ensureSession('zz-here');
    broken = true;
    await sm().deleteSession('zz-here');

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await sm().ensureSession('zz-other');
    await app.stop();

    expect(
      (await preferred.listMetadata('sessions')).map(row => row.key),
      '新后端写过一批',
    ).toContain('zz-other');
    expect(await preferred.listMetadata('sessions-deletions')).toEqual([]);
  });
});
