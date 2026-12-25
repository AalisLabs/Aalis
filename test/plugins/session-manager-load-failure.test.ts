import { App, type Logger, provide } from '@aalis/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';

// 读不到会话表时（连接抖动、后端不可用），先按 1s、3s、10s 的间隔重试；用尽仍失败的记一条 error、不发布
// 服务，之后每 10s 读一次，读出来就重载自己：空表不能当作权威表，否则之后的落盘会用新建的空白记录覆盖后端里的原记录，会话名、标题、
// 父子关系与会话级配置全部丢失。重试等待可被停机中止，
// 停机不等它走完，也不算读表故障、不记 error。会话管理没起来时，别的插件按没有会话管理走，不当成会话删过。
// 定时器用假时钟推进，重试间隔不花真实时间。

const original = {
  id: 'old-1',
  name: '上次运行的会话',
  title: '原标题',
  status: 'completed',
  children: ['old-1::child'],
  metadata: { note: '<原记录的>' },
  createdAt: 1,
  updatedAt: 1,
};

/** 三次重试间隔之和：推进这么久，重试一定用尽 */
const ALL_RETRIES_MS = 1000 + 3000 + 10_000;
/** 前 failures 次读会话表失败（Infinity 为始终失败），state.calls 记读会话表的次数；场所记录照常读 */
function failing(store: ReturnType<typeof fakeMemory>, failures: number) {
  const list = store.listMetadata;
  const state = { calls: 0 };
  store.listMetadata = async namespace => {
    if (namespace === 'sessions' && state.calls++ < failures) throw new Error('network blip');
    return list(namespace);
  };
  return Object.assign(store, { state });
}

type RecordingLogger = Logger & { warns: unknown[][]; errors: unknown[][] };

function recordingLogger(): RecordingLogger {
  const warns: unknown[][] = [];
  const errors: unknown[][] = [];
  const logger = {
    warns,
    errors,
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args),
    error: (...args: unknown[]) => void errors.push(args),
    child: () => logger,
  };
  return logger as unknown as RecordingLogger;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** 按给定优先级提供各 memory 后登记 session-manager：apply 等读表（含重试）结束，推进 advanceMs 后再等登记返回 */
async function setup(stores: Array<[ReturnType<typeof fakeMemory>, number]>, advanceMs: number) {
  const logger = recordingLogger();
  const app = new App({ logger });
  await registerHubs(app);
  const host = app.bind({ provide, sessionManager, messageArchive });
  for (const [store, priority] of stores) host.provide.use(memory, store as never, { priority });
  const registered = app.plugins.register(sessionManagerPlugin);
  await vi.advanceTimersByTimeAsync(advanceMs);
  await registered;
  return { app, host, logger, sm: () => host.sessionManager.use };
}

describe('session-manager 会话表加载失败', () => {
  it('读表失败一次后重试成功：会话表照常可用，之后的改动能落盘', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), 1);
    const { app, sm } = await setup([[store, 0]], 1000);

    expect(store.state.calls).toBe(2);
    expect(sm().getSession('old-1')?.name).toBe('上次运行的会话');
    await sm().ensureSession('old-1', { metadata: { note: 'x' } });
    await app.stop();

    expect(store.meta.get('old-1')).toMatchObject({ name: '上次运行的会话', metadata: { note: 'x' } });
  });

  it('几次都读不出：不发布服务、不写后端，激活照样返回，之后每 10 秒读一次，读出来就启动；error 只记一条', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), 6);
    const { app, logger, sm } = await setup([[store, 0]], ALL_RETRIES_MS);
    expect(store.state.calls).toBe(4);
    expect(() => sm().listSessions()).toThrow();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(store.state.calls).toBe(6);
    expect(() => sm().listSessions()).toThrow();

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(sm().getSession('old-1')?.name).toBe('上次运行的会话'));
    expect(logger.errors.map(args => args[0])).toEqual([expect.stringContaining('读不出会话表')]);
    await app.stop();
    expect([...store.meta.keys()]).toEqual(['old-1']);
  });

  it('等着再读时停用：不再读表，也不自己起来', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), 4);
    const { app, sm } = await setup([[store, 0]], ALL_RETRIES_MS);
    await app.plugins.disable(sessionManagerPlugin.name);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.state.calls).toBe(4);
    expect(() => sm().listSessions()).toThrow();
    await app.stop();
  });

  it('会话管理没起来时：存档照样往里写，不当成会话删过', async () => {
    const store = failing(fakeMemory(), Number.POSITIVE_INFINITY);
    const saved: string[] = [];
    const { app, host } = await setup(
      [[Object.assign(store, { saveMessage: async (_id: string, m: Message) => void saved.push(m.content ?? '') }), 0]],
      ALL_RETRIES_MS,
    );
    await app.plugins.register(messageArchivePlugin);
    await host.messageArchive.use.archiveIncoming({
      sessionId: 'session-0000aaaa',
      platform: 'onebot',
      userId: '30001',
      content: '<话>',
    });
    expect(saved).toEqual([expect.stringContaining('<话>')]);
    await app.stop();
  });

  it('重试间隔中停机：不等间隔走完就停下，不再读表、不写后端，也不再发布服务与登记', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), Number.POSITIVE_INFINITY);
    const logger = recordingLogger();
    const app = new App({ logger });
    await registerHubs(app);
    app.bind({ provide }).provide.use(memory, store as never);
    const registered = app.plugins.register(sessionManagerPlugin, {});
    await vi.advanceTimersByTimeAsync(500);
    expect(store.state.calls).toBe(1);

    // 假时钟不再推进：停机能返回，说明重试等待被中止了
    await app.stop();
    await registered;

    expect(store.state.calls).toBe(1);
    expect(
      logger.warns.map(args => args[0]),
      '没有停机后的「已关闭，忽略登记」',
    ).toEqual(['加载会话数据失败，1000ms 后重试:']);
    expect(logger.errors, '停机中止读表不该记 error').toEqual([]);
    expect(store.meta.get('old-1')).toEqual(original);
  });

  it('读表进行中停机、随后这次读表失败：不再进入重试等待，停机不被阻塞', async () => {
    const store = fakeMemory({ 'old-1': original });
    let calls = 0;
    let fail!: (err: Error) => void;
    store.listMetadata = () => {
      calls++;
      return new Promise<never>((_, reject) => {
        fail = reject;
      });
    };
    const logger = recordingLogger();
    const app = new App({ logger });
    await registerHubs(app);
    app.bind({ provide }).provide.use(memory, store as never);
    const registered = app.plugins.register(sessionManagerPlugin, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // 停机先中止，读表随后失败。假时钟不推进：停机能返回，说明没有在已中止的信号上等重试间隔
    const stopped = app.stop();
    fail(new Error('network blip'));
    await stopped;
    await registered;

    expect(calls).toBe(1);
    expect(logger.warns, '已中止就不再预告重试').toEqual([]);
    expect(logger.errors).toEqual([]);
    expect(store.meta.get('old-1')).toEqual(original);
  });

  it('读表重试期间换了一家：不等间隔走完，改从新的那一家读', async () => {
    const flaky = failing(fakeMemory(), Number.POSITIVE_INFINITY);
    const next = fakeMemory({ 'next-1': { ...original, id: 'next-1', children: [] } });
    const { app, host, logger, sm } = await setup([], 0);
    host.provide.use(memory, flaky as never);
    await vi.advanceTimersByTimeAsync(500);
    expect(flaky.state.calls).toBe(1);

    // 假时钟不再推进：新的那一家读得进来，说明重试等待被中止了
    host.provide.use(memory, next as never, { priority: 10, entryId: 'zz-next' });
    await vi.waitFor(() => expect(sm().getSession('next-1')?.name).toBe('上次运行的会话'));
    expect(flaky.state.calls).toBe(1);
    expect(logger.errors).toEqual([]);
    await app.stop();
  });
});
