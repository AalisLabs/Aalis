import { App, provide } from '@aalis/core';
import { describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 背景：带 source 的注入回合（定时任务、工作流）可能落在还没建档的会话上，createChildSession 原本对未建档的父
// 直接抛「父会话不存在」，在这些会话里派子代理必败。
// 契约：父档缺失时先 ensureSession 兜底建档，再挂子会话。

async function setup() {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, fakeMemory() as never);
  await app.plugins.register(sessionManagerPlugin);
  // required 依赖缺席时插件停在 pending 且不报错——核激活状态，别让「根本没有运行」冒充绿
  const state = app.plugins.getPlugin(sessionManagerPlugin.name)?.state;
  if (state !== 'active') throw new Error(`session-manager 未激活（state=${state}）`);
  return { app, host, sm: host.sessionManager.use };
}

describe('createChildSession：父会话未建档时兜底建档', () => {
  it('等兜底建档返回时父会话已被删除，建子报错且不插入孤儿', async () => {
    const { app, sm } = await setup();
    const child = sm.createChildSession('p');
    await Promise.all([expect(child).rejects.toThrow('父会话'), sm.deleteSession('p')]);
    expect(sm.listSessions()).toEqual([]);
    await app.stop();
  });

  it('父 id 未建档也能建子会话，并把父挂进树', async () => {
    const { app, sm } = await setup();
    const parentId = 'onebot:bot:group:g1';

    const child = await sm.createChildSession(parentId, { name: '子会话 A', inputContext: '去查个东西' });

    expect(child.parentId).toBe(parentId);
    // 父档被兜底建出来，且 children 已挂上（否则 getChildren 看不到）
    const parent = sm.getSession(parentId);
    expect(parent, '父会话应被兜底建档').toBeDefined();
    expect(parent?.children).toContain(child.id);
    expect(sm.getChildren(parentId).map(s => s.id)).toEqual([child.id]);
    await app.stop();
  });

  it('父会话已建档时不改动其既有字段（兜底不越权覆盖）', async () => {
    const { app, sm } = await setup();
    const { id: parentId } = await sm.createSession(
      { name: '<父会话>', metadata: { note: '<父会话的>' } },
      { createdFrom: 'webui' },
    );

    const child = await sm.createChildSession(parentId, { name: '子会话 B', metadata: { note: '<子会话的>' } });

    const parent = sm.getSession(parentId);
    expect(parent?.name).toBe('<父会话>');
    expect(parent?.metadata).toEqual({ note: '<父会话的>' });
    expect(parent?.createdFrom).toBe('webui');
    expect(parent?.children).toContain(child.id);
    await app.stop();
  });
});

describe('listSessions：按 parentId 过滤', () => {
  it('不给 parentId（不带过滤或过滤是空的）列出全部会话，给 null 只列根会话，给 id 只列它的子会话', async () => {
    const { app, sm } = await setup();
    const root = await sm.createSession({ name: '<根>' });
    const child = await sm.createChildSession(root.id, { name: '<子>' });
    const ids = (filter?: { parentId?: string | null }) =>
      sm
        .listSessions(filter)
        .map(s => s.id)
        .sort();
    expect(ids()).toEqual([root.id, child.id].sort());
    expect(ids({})).toEqual([root.id, child.id].sort());
    expect(ids({ parentId: null })).toEqual([root.id]);
    expect(ids({ parentId: root.id })).toEqual([child.id]);
    await app.stop();
  });
});

describe('子会话增删：父会话的子会话列表变了，发 session:updated', () => {
  it('建子会话先发子会话的 session:created，再发父会话的 session:updated；删子会话先发 session:deleted，再发父会话的 session:updated', async () => {
    const { app, host, sm } = await setup();
    const parent = await sm.createSession({ name: '父' });
    const seen: Array<[string, string, number]> = [];
    host.events.use.on('session:created', s => void seen.push(['created', s.id, s.children.length]));
    host.events.use.on('session:updated', s => void seen.push(['updated', s.id, s.children.length]));
    host.events.use.on('session:deleted', id => void seen.push(['deleted', id, 0]));

    const child = await sm.createChildSession(parent.id, { name: '子' });
    expect(seen).toEqual([
      ['created', child.id, 0],
      ['updated', parent.id, 1],
    ]);

    seen.length = 0;
    await sm.deleteSession(child.id);
    expect(seen).toEqual([
      ['deleted', child.id, 0],
      ['updated', parent.id, 0],
    ]);
    await app.stop();
  });
});

describe('createSession：自生成的 id 不撞已有会话', () => {
  it('抽到已有会话的 id 时重抽：已有记录不变，新会话拿到另一个 id', async () => {
    const { app, sm } = await setup();
    const existing = await sm.createSession({ name: '已有' });
    const taken = existing.id.slice('session-'.length);
    const spy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(`${taken}-0000-4000-8000-000000000000`);

    const fresh = await sm.createSession({ name: '新建' });
    spy.mockRestore();

    expect(fresh.id).not.toBe(existing.id);
    expect(sm.getSession(existing.id)?.name).toBe('已有');
    expect(sm.getSession(fresh.id)?.name).toBe('新建');
    await app.stop();
  });
});
