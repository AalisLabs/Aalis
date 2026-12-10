import { App, type Logger, provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 会话表跟随 memory 胜者：运行中胜者换成另一个后端（新装或启用首选后端）时，先把旧表的未落盘变更写回
// 旧后端，再从新后端读表整体替换（换后端即换库，不跨后端合并）。落盘只删本进程显式删除过的会话，
// 不按差集清扫。

const oldSession = {
  id: 'old-1',
  name: '上次运行的会话',
  status: 'completed',
  children: [],
  config: {},
  createdAt: 1,
  updatedAt: 1,
};

describe('session-manager 会话表跟随 memory 胜者', () => {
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
    // 在后备上建一个会话，赶在 1 秒防抖落盘之前换后端
    await sm().ensureSession('draft', { name: '后备上的会话', status: 'waiting' });
    expect(fallback.meta.has('draft')).toBe(false);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await pluginsSettled(app);
    await expect.poll(() => sm().getSession('old-1')?.name).toBe('上次运行的会话');

    expect(fallback.meta.has('draft'), '换人前未落盘的变更写回了旧后端').toBe(true);
    expect(sm().getSession('draft'), '新后端的表里没有旧后端的会话').toBeUndefined();
    expect(preferred.meta.has('draft')).toBe(false);
    await app.stop();
    expect([...preferred.meta.keys()]).toEqual(['old-1']);
  });

  it('新表加载窗口里的改动写回旧后端，不随换表丢失', async () => {
    const fallback = fakeMemory();
    const preferred = fakeMemory({ 'old-1': oldSession });
    const list = preferred.listMetadata;
    let listing = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    preferred.listMetadata = async namespace => {
      listing = true;
      await gate;
      return list(namespace);
    };
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await expect.poll(() => listing).toBe(true);
    await sm().ensureSession('draft', { name: '加载窗口里建的会话', status: 'waiting' });
    release();
    await expect.poll(() => sm().getSession('old-1')?.name).toBe('上次运行的会话');
    await pluginsSettled(app);

    expect(fallback.meta.get('draft')?.name, '窗口里的改动写回了旧后端').toBe('加载窗口里建的会话');
    expect(preferred.meta.has('draft')).toBe(false);
    await app.stop();
  });

  it('会话表所在的那一条登记撤回之后，加载窗口里的改动不写进同一个 id 的新登记，只记 warn', async () => {
    const fallback = fakeMemory();
    const first = fakeMemory({ 'old-1': oldSession });
    const second = fakeMemory();
    const list = fallback.listMetadata;
    let gated = false;
    let listing = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    fallback.listMetadata = async namespace => {
      if (gated) {
        listing = true;
        await gate;
      }
      return list(namespace);
    };
    const warns: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args) => void warns.push(args),
      error() {},
      child: () => logger,
    };
    const app = new App({ logger });
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    const withdraw = host.provide.use(memory, first as never, { priority: 10, entryId: 'memory-preferred' });
    await app.plugins.register(sessionManagerPlugin, {});
    const sm = () => host.sessionManager.use;
    expect(sm().getSession('old-1')?.name).toBe('上次运行的会话');

    // 首选后端撤回，改读后备；后备的表读完之前，同一个 id 的新实例上线
    gated = true;
    withdraw();
    await expect.poll(() => listing).toBe(true);
    await sm().ensureSession('draft', { name: '加载窗口里建的会话', status: 'waiting' });
    host.provide.use(memory, second as never, { priority: 10, entryId: 'memory-preferred' });
    release();
    const writeBackFailures = () => warns.filter(args => args[0] === '换后端时写回旧后端失败:');
    await expect.poll(writeBackFailures).toHaveLength(1);
    await pluginsSettled(app);

    expect(sm().getSession('draft'), '窗口里的改动随换表丢掉').toBeUndefined();
    await app.stop();
    expect(second.meta.has('draft'), '不写进同一个 id 的新登记').toBe(false);
    expect([first.meta.has('draft'), fallback.meta.has('draft')]).toEqual([false, false]);
    expect(writeBackFailures()).toHaveLength(1);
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
