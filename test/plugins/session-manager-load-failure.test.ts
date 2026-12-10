import { App, type Logger, provide } from '@aalis/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { adapterPlugin, ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { accepted } from '../helpers/accepted.js';

// 读不到会话表时（连接抖动、后端不可用），先按 1s、3s、10s 的间隔有限重试，其间仍用原来的会话表与落盘目标；
// 用尽仍失败时，空表不能当作权威表和落盘目标：否则之后 ensureSession 新建的空白记录会覆盖后端里的原记录，
// 会话名、标题、父子关系与会话级配置全部丢失。也不建 IM 房间：房间的 id 是随机的，这时建的记录落不了盘，重启之后按地址
// 找到的是后端里原来的房间，记在新 id 下的消息与通知成了孤儿。冷启动与运行中换胜者两种形态都要守住；换胜者时落盘目标不能
// 留在上一个后端，否则空表会写进旧后端。重试等待可被停机中止，停机不等它走完。用尽记 error；被停机或换后端
// 中止不是读表故障，只记一行 info。用尽之后按最后一档的间隔（10 秒）接着读，每次失败只记 debug，读出来就换上读出来的表、
// 以它为落盘目标，房间照常找到与建；停用、停机与换胜者中止等着的再读，不留计时器。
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
/** 用尽之后接着读的间隔 */
const REREAD_MS = 10_000;

const LOAD_FAILED =
  '加载会话数据失败，之后每 10000ms 再读一次。读出来之前会话改动不落盘（以免覆盖原有记录），也不建 IM 房间（建了的会话 id ' +
  '重启之后找不回），聊天平台新来的消息与通知放掉；读出来时换上读出来的表，这期间的会话改动不留:';
const REREAD_FAILED = '再读会话数据失败，10000ms 后再读:';
const LOAD_ABORTED = '已中止加载会话数据（停用、停机或换后端）';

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

type RecordingLogger = Logger & { debugs: unknown[][]; infos: unknown[][]; warns: unknown[][]; errors: unknown[][] };

function recordingLogger(): RecordingLogger {
  const debugs: unknown[][] = [];
  const infos: unknown[][] = [];
  const warns: unknown[][] = [];
  const errors: unknown[][] = [];
  const logger = {
    debugs,
    infos,
    warns,
    errors,
    debug: (...args: unknown[]) => void debugs.push(args),
    info: (...args: unknown[]) => void infos.push(args),
    warn: (...args: unknown[]) => void warns.push(args),
    error: (...args: unknown[]) => void errors.push(args),
    child: () => logger,
  };
  return logger as unknown as RecordingLogger;
}

/** 记下的 info 里读表被中止的那一行有几条 */
function abortedLines(logger: RecordingLogger): number {
  return logger.infos.filter(args => args[0] === LOAD_ABORTED).length;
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
  const host = app.bind({ provide, sessionManager });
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

  it('冷启动读表始终失败：重试用尽后，之后建档与停机都不覆盖后端原记录', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), Number.POSITIVE_INFINITY);
    const { app, logger, sm } = await setup([[store, 0]], ALL_RETRIES_MS);

    expect(store.state.calls).toBe(4);
    expect(
      logger.errors.map(args => args[0]),
      '重试用尽要记 error',
    ).toEqual([LOAD_FAILED]);
    expect(abortedLines(logger), '重试用尽不是中止').toBe(0);
    expect(sm().getSession('old-1')).toBeUndefined();
    await sm().ensureSession('old-1', { metadata: { note: 'x' } });
    await app.stop();

    expect(store.meta.get('old-1')).toEqual(original);
    expect([...store.meta.keys()]).toEqual(['old-1']);
  });

  it('冷启动读表始终失败：不建 IM 房间，找或建抛错；后端里原来的房间读不出来，停机后后端只有它', async () => {
    const LEGACY = 'onebot:10000:group:20001';
    const store = failing(fakeMemory({ [LEGACY]: storedRoom(LEGACY) }), Number.POSITIVE_INFINITY);
    const { app, sm } = await setup([[store, 0]], ALL_RETRIES_MS);

    const address = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };
    expect(() => sm().openRoom(address)).toThrow('会话表没读出来');
    expect(sm().findRoom(address)).toBeUndefined();
    expect(sm().listSessions()).toEqual([]);
    await app.stop();

    expect([...store.meta.keys()]).toEqual([LEGACY]);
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
    expect(abortedLines(logger)).toBe(1);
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
    expect(abortedLines(logger)).toBe(1);
    expect(store.meta.get('old-1')).toEqual(original);
  });

  it('换胜者后读新表始终失败：重试期间沿用旧表，用尽后空表既不写进新后端，也不写进上一个后端', async () => {
    const fallback = fakeMemory({ 'old-1': original });
    const preferred = failing(
      fakeMemory({ 'pref-1': { ...original, id: 'pref-1', children: [] } }),
      Number.POSITIVE_INFINITY,
    );
    const { app, host, sm } = await setup([[fallback, -100]], 0);
    expect(sm().getSession('old-1')?.name).toBe('上次运行的会话');

    host.provide.use(memory, preferred as never, { priority: 10 });
    await vi.advanceTimersByTimeAsync(500);
    expect(preferred.state.calls).toBe(1);
    expect(sm().getSession('old-1')?.name, '重试期间仍是旧表').toBe('上次运行的会话');

    await vi.advanceTimersByTimeAsync(ALL_RETRIES_MS);
    expect(preferred.state.calls).toBe(4);
    expect(sm().getSession('old-1')).toBeUndefined();
    expect(() => sm().openRoom({ platform: 'onebot', type: 'group', targetId: '20001' })).toThrow('会话表没读出来');

    await sm().ensureSession('old-1', { metadata: { note: 'x' } });
    await sm().ensureSession('pref-1', { metadata: { note: 'x' } });
    await app.stop();

    expect(fallback.meta.get('old-1')).toEqual(original);
    expect([...fallback.meta.keys()]).toEqual(['old-1']);
    expect(preferred.meta.get('pref-1')).toEqual({ ...original, id: 'pref-1', children: [] });
    expect([...preferred.meta.keys()]).toEqual(['pref-1']);
  });

  it('重试间隔中又换胜者：中止等待，立即改读新胜者的表，不再读上一个', async () => {
    const fallback = fakeMemory({ 'old-1': original });
    const flaky = failing(fakeMemory(), Number.POSITIVE_INFINITY);
    const next = fakeMemory({ 'next-1': { ...original, id: 'next-1', children: [] } });
    const { app, host, logger, sm } = await setup([[fallback, -100]], 0);

    host.provide.use(memory, flaky as never, { priority: 10 });
    await vi.advanceTimersByTimeAsync(500);
    expect(flaky.state.calls).toBe(1);

    // 假时钟不再推进：新胜者的表能读进来，说明上一个胜者的重试等待被中止了
    host.provide.use(memory, next as never, { priority: 20 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sm().getSession('next-1')?.name).toBe('上次运行的会话');
    expect(flaky.state.calls).toBe(1);
    expect(logger.errors, '换后端中止读表不该记 error').toEqual([]);
    expect(abortedLines(logger)).toBe(1);
    await app.stop();
  });

  it('重试用尽之后接着读：后端恢复后下一次读出来，换上读出来的表，原来的房间找得到、新房间照常建，收录照常', async () => {
    const LEGACY = 'onebot:10000:group:20001';
    const store = failing(fakeMemory({ [LEGACY]: storedRoom(LEGACY) }), 4);
    const { app, logger, sm } = await setup([[store, 0]], ALL_RETRIES_MS);
    await app.plugins.register(adapterPlugin('onebot-a', { platform: 'onebot', sessionTypes: ONEBOT_TYPES }));
    const legacy = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };
    const fresh = { ...legacy, targetId: '20002' };
    expect(() => sm().openRoom(fresh)).toThrow('会话表没读出来');

    await vi.advanceTimersByTimeAsync(REREAD_MS);

    expect(store.state.calls).toBe(5);
    expect(sm().findRoom(legacy)?.id).toBe(LEGACY);
    const room = sm().openRoom(fresh);
    expect(await sm().roomSettled(room.id)).toBe(true);
    expect(store.meta.has(room.id), '新房间写进读出来的那个后端').toBe(true);
    const inbound = { content: '<消息>', platform: 'onebot', selfId: '10000', sessionType: 'group' };
    expect(await sm().recordInbound({ ...inbound, sessionId: room.id, groupId: '20002' })).toBe(true);
    expect(await sm().recordInbound({ ...inbound, sessionId: LEGACY, groupId: '20001' })).toBe(true);
    expect(logger.errors.map(args => args[0])).toEqual([LOAD_FAILED]);
    expect(logger.infos.map(args => args[0])).toContain('已加载 1 个会话、1 个场所');
    await app.stop();
  });

  it('接着读时每次失败只记 debug，不再记告警或 error', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), Number.POSITIVE_INFINITY);
    const { app, logger } = await setup([[store, 0]], ALL_RETRIES_MS);
    const warned = logger.warns.length;

    await vi.advanceTimersByTimeAsync(3 * REREAD_MS);

    expect(store.state.calls).toBe(7);
    expect(logger.warns).toHaveLength(warned);
    expect(logger.errors.map(args => args[0])).toEqual([LOAD_FAILED]);
    expect(logger.debugs.filter(args => args[0] === REREAD_FAILED)).toHaveLength(3);
    await app.stop();
  });

  it('停用会话管理时中止等着的再读：停用不等它，不留计时器，之后不再读、不写后端', async () => {
    const store = failing(fakeMemory({ 'old-1': original }), Number.POSITIVE_INFINITY);
    const { app } = await setup([[store, 0]], ALL_RETRIES_MS);
    expect(vi.getTimerCount(), '等着再读').toBe(1);

    // 假时钟不推进：停用能返回，说明再读的等待被中止了
    await app.plugins.disable(sessionManagerPlugin.name);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(REREAD_MS);
    expect(store.state.calls).toBe(4);
    expect(store.meta.get('old-1')).toEqual(original);
    await app.stop();
  });

  it('接着读的那次读表进行中停用、随后这次读失败：停用等这次读落定，不再等下一次、不留计时器', async () => {
    const store = fakeMemory({ 'old-1': original });
    let calls = 0;
    let fail!: (err: Error) => void;
    const list = store.listMetadata;
    store.listMetadata = async namespace => {
      if (namespace !== 'sessions') return list(namespace);
      if (++calls <= 4) throw new Error('network blip');
      return new Promise<never>((_, reject) => {
        fail = reject;
      });
    };
    const { app } = await setup([[store, 0]], ALL_RETRIES_MS);
    await vi.advanceTimersByTimeAsync(REREAD_MS);
    expect(calls).toBe(5);

    let disabled = false;
    const disabling = accepted(app.plugins.disable(sessionManagerPlugin.name)).then(() => {
      disabled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(disabled, '停用等在途的那次读').toBe(false);
    // 假时钟不推进：停用能返回，说明读失败之后没有在已中止的信号上等下一次
    fail(new Error('network blip'));
    await disabling;

    expect(calls).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    expect(store.meta.get('old-1')).toEqual(original);
    await app.stop();
  });

  it('接着读时换胜者：中止再读，立即读新胜者的表，不再读上一个', async () => {
    const flaky = failing(fakeMemory(), Number.POSITIVE_INFINITY);
    const next = fakeMemory({ 'next-1': { ...original, id: 'next-1', children: [] } });
    const { app, host, sm } = await setup([[flaky, 0]], ALL_RETRIES_MS);

    host.provide.use(memory, next as never, { priority: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sm().getSession('next-1')?.name).toBe('上次运行的会话');
    await vi.advanceTimersByTimeAsync(REREAD_MS);
    expect(flaky.state.calls).toBe(4);
    await app.stop();
  });
});
