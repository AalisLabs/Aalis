import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type RoomAddress, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { adapterPlugin, ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 删过、不会再回来的会话 id（isRetired）：id 由会话管理给的会话（IM 房间、网页新建的会话、子会话）从开始删除那一步起就是，按 id 的
// 写法与会话表里有没有它认，不另记，会话管理重新激活、宿主重启之后照样认得；带着它的入站（平台消息与带 source 的注入）收录照样
// 放掉。旧写法 id 的房间与按固定 id 建档的会话不算，后者删掉之后照常补建；没建过档的 id 不算。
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

/** 会话管理与 onebot 的适配器，记忆后端是 mem */
async function setup(mem = fakeMemory()) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, mem as never);
  await app.plugins.register(onebotAdapter);
  await app.plugins.register(sessionManagerPlugin);
  return { app, host, sm: () => host.sessionManager.use };
}

describe('isRetired：删过、不会再回来的会话 id', () => {
  it('房间从开始删除那一步起就是，删完之后一直是；没建过档的 id 不是', async () => {
    const { host, sm } = await setup();
    const { id } = sm().openRoom(GROUP);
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

  it('旧写法 id 的房间与按固定 id 建档的会话，连同它们下面写法相同的子会话，删掉之后都不算删过', async () => {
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

  it('会话管理重新激活之后照样是：带着它的平台消息与带 source 的注入收录放掉，同一地址找或建另起新 id', async () => {
    const { app, sm } = await setup();
    const { id } = sm().openRoom(GROUP);
    await sm().deleteSession(id);

    expect(await app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(app);

    expect(sm().isRetired(id)).toBe(true);
    expect(await sm().recordInbound(fromGroup(id))).toBe(false);
    expect(await sm().recordInbound(fromGroup(id, 'scheduler'))).toBe(false);
    const fresh = sm().openRoom(GROUP);
    expect(fresh.id).not.toBe(id);
    expect(await sm().recordInbound(fromGroup(fresh.id))).toBe(true);
  });

  it('换后端：按新后端的会话表答，原来那一家的会话在这里也答是；换回去照旧', async () => {
    const fallback = fakeMemory();
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(onebotAdapter);
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    const { id } = sm().openRoom(GROUP);
    expect(sm().isRetired(id)).toBe(false);

    const other = host.provide.use(memory, fakeMemory() as never, { priority: 10, entryId: 'memory-preferred' });
    await vi.waitFor(() => expect(sm().getSession(id)).toBeUndefined());
    expect(sm().isRetired(id)).toBe(true);
    other();
    await vi.waitFor(() => expect(sm().getSession(id)).toBeDefined());
    expect(sm().isRetired(id)).toBe(false);
  });
});
