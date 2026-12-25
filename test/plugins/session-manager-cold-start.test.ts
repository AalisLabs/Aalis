import { App, provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 会话表随选中的记忆后端走：运行中选中的换成了另一家（新装或启用首选后端）时，会话管理重载一次，没落盘的写回原来那一家，再从
// 新的一家读（换后端即换库，不跨后端合并）。落盘只删本进程显式删除过的会话，不按差集清扫。

const oldSession = {
  id: 'old-1',
  name: '上次运行的会话',
  status: 'completed',
  children: [],
  createdAt: 1,
  updatedAt: 1,
};

describe('session-manager 会话表随选中的记忆后端走', () => {
  it('先从空后备加载、首选后端随后上线：换成首选后端的会话表，原有会话可见且不被删', async () => {
    const fallback = fakeMemory();
    const preferred = fakeMemory({ 'old-1': oldSession });
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(sessionManagerPlugin, {});
    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => host.sessionManager.use.getSession('old-1')?.name).toBe('上次运行的会话');

    await host.sessionManager.use.ensureSession('new-1', { name: '新会话', status: 'waiting' });
    await app.stop();

    expect([...preferred.meta.keys()].sort()).toEqual(['new-1', 'old-1']);
    expect([...fallback.meta.keys()], '旧表不写进新后端，新表也不写回旧后端').toEqual([]);
  });

  it('换人时先把旧表的未落盘变更写回旧后端，再以新后端的表为准', async () => {
    const fallback = fakeMemory();
    const preferred = fakeMemory({ 'old-1': oldSession });
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    // 在后备上建一个会话，在首次改动后的 1 秒内换后端
    await sm().ensureSession('draft', { name: '后备上的会话', status: 'waiting' });
    expect(fallback.meta.has('draft')).toBe(false);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => sm().getSession('old-1')?.name).toBe('上次运行的会话');

    expect(fallback.meta.has('draft'), '换人前未落盘的变更写回了旧后端').toBe(true);
    expect(sm().getSession('draft'), '新后端的表里没有旧后端的会话').toBeUndefined();
    expect(preferred.meta.has('draft')).toBe(false);
    await sm().ensureSession('fresh');
    await expect.poll(() => preferred.meta.has('fresh'), { timeout: 2500 }).toBe(true);
    await app.stop();
    expect([...preferred.meta.keys()].sort()).toEqual(['fresh', 'old-1']);
  });

  it('会话表所在的那一条登记撤回之后，不写进同一个 id 的新登记', async () => {
    const first = fakeMemory({ 'old-1': oldSession });
    const second = fakeMemory();
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fakeMemory() as never, { priority: -100 });
    const withdraw = host.provide.use(memory, first as never, { priority: 10, entryId: 'memory-preferred' });
    await app.plugins.register(sessionManagerPlugin, {});
    expect(host.sessionManager.use.getSession('old-1')?.name).toBe('上次运行的会话');

    withdraw();
    host.provide.use(memory, second as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    expect(host.sessionManager.use.listSessions()).toEqual([]);
    await app.stop();
    expect([...second.meta.keys()]).toEqual([]);
  });

  it('显式删除的会话仍从后端删掉', async () => {
    const store = fakeMemory({ keep: { ...oldSession, id: 'keep' }, drop: { ...oldSession, id: 'drop' } });
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, store as never);
    await app.plugins.register(sessionManagerPlugin, {});

    await host.sessionManager.use.deleteSession('drop');
    await app.stop();

    expect([...store.meta.keys()]).toEqual(['keep']);
  });
});
