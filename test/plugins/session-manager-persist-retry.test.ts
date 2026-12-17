import { App, type Logger, provide } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 会话表落盘失败后可重试：每次写全量快照，删除只针对墓碑；提交失败时墓碑保留，下一次落盘把删除补上。
// 墓碑按令牌清：提交期间新删的会话留下新令牌，不被这次提交的收尾清掉。
// mongodb 后端没有事务，瞬时失败后墓碑一旦丢失，用户显式删掉的会话会在下次加载时复活。
// 落盘串行：后端不承诺几批之间的先后，同一时间只有一批在途，后来的（停机的、换后端的）等它落定再取快照；在途时不另排，
// 它落定后在途期间有改动的再过 1 秒发出。两批同时在途时，先发出、后落地的一批会把它快照里已删的记录写回去。

const session = (id: string) => ({
  id,
  name: id,
  status: 'completed',
  children: [],
  createdAt: 1,
  updatedAt: 1,
});

type Persistable = { persist(): Promise<void> };

async function setup(store: ReturnType<typeof fakeMemory>, { logger = silentLogger() }: { logger?: Logger } = {}) {
  const app = new App({ logger });
  await registerHubs(app);
  const host = app.bind({ provide, sessionManager });
  host.provide.use(memory, store as never);
  await app.plugins.register(sessionManagerPlugin, {});
  return { app, host, sm: host.sessionManager.use };
}

/** 第一次提交在 entered 落定时停住，release 之后接着提交（fail 为真时改为抛错）；calls 是提交的次数 */
function holdFirstCommit(store: ReturnType<typeof fakeMemory>, fail = false) {
  const commit = store.commitMetadata;
  const entered = deferred();
  const gate = deferred();
  const held = { calls: 0, entered: entered.promise, release: () => gate.resolve() };
  store.commitMetadata = async ops => {
    if (held.calls++ === 0) {
      entered.resolve();
      await gate.promise;
      if (fail) throw new Error('<在途的一批失败>');
    }
    return commit(ops);
  };
  return held;
}

/** 新后端的读表停在 asked 落定时，resume 之后接着读：加载窗口开着的这段时间里落盘目标仍是旧的那一家 */
function holdLoad(store: ReturnType<typeof fakeMemory>) {
  const list = store.listMetadata;
  const asked = deferred();
  const reading = deferred();
  store.listMetadata = async namespace => {
    asked.resolve();
    await reading.promise;
    return list(namespace);
  };
  return { asked: asked.promise, resume: () => reading.resolve() };
}

/** 等过落盘前的 1 秒合并窗口 */
const pastMergeWindow = () => new Promise(resolve => setTimeout(resolve, 1500));

describe('session-manager 落盘失败后的重试', () => {
  it('提交失败时墓碑保留，停机再落盘时显式删除的会话仍从后端删掉', async () => {
    const store = fakeMemory({ keep: session('keep'), drop: session('drop') });
    const commit = store.commitMetadata;
    let calls = 0;
    store.commitMetadata = async ops => {
      if (calls++ === 0) throw new Error('transient');
      return commit(ops);
    };
    const { app, sm } = await setup(store);

    await sm.deleteSession('drop');
    await expect((sm as unknown as Persistable).persist()).rejects.toThrow('transient');
    expect(store.meta.has('drop')).toBe(true);

    await app.stop();
    expect([...store.meta.keys()]).toEqual(['keep']);
  });

  it('提交期间新删的会话不被这次提交的收尾清掉墓碑', async () => {
    const store = fakeMemory({ keep: session('keep'), a: session('a'), b: session('b') });
    const held = holdFirstCommit(store);
    const { app, sm } = await setup(store);

    await sm.deleteSession('a');
    const pending = (sm as unknown as Persistable).persist();
    await held.entered;
    await sm.deleteSession('b');
    held.release();
    await pending;

    await app.stop();
    expect([...store.meta.keys()]).toEqual(['keep']);
  });

  it('在途的一批失败、在途期间有改动：落定后照样重写，连这一批的删除一起补上', async () => {
    const store = fakeMemory({ keep: session('keep'), a: session('a'), b: session('b') });
    const held = holdFirstCommit(store, true);
    const { app, sm } = await setup(store);

    await sm.deleteSession('a');
    await held.entered;
    await sm.deleteSession('b');
    held.release();
    await vi.waitFor(() => expect([...store.meta.keys()]).toEqual(['keep']), { timeout: 3000 });
    expect(held.calls).toBe(2);
    await app.stop();
  });

  it('在途的一批失败、在途期间没有改动：不自己重试，下一次改动再过 1 秒才重写', async () => {
    const store = fakeMemory({ keep: session('keep'), a: session('a') });
    const held = holdFirstCommit(store, true);
    const { app, sm } = await setup(store);

    await sm.deleteSession('a');
    await held.entered;
    held.release();
    await pastMergeWindow();
    expect(held.calls, '失败之后没有改动，不重试').toBe(1);
    expect(store.meta.has('a')).toBe(true);

    await sm.updateSession('keep', { name: '<改名>' });
    await vi.waitFor(() => expect([...store.meta.keys()]).toEqual(['keep']), { timeout: 3000 });
    expect(held.calls).toBe(2);
    await app.stop();
  });
});

describe('session-manager 落盘串行', () => {
  it('第一批在途时来了改动：过了 1 秒也不另发；它落定后再过 1 秒才发出，后端最终没有删掉的会话与工作区', async () => {
    const store = fakeMemory(
      { keep: session('keep'), drop: session('drop') },
      { 'workspace:w9': { key: 'workspace:w9', kind: 'workspace', root: '/zz-w9', createdAt: 1, updatedAt: 1 } },
    );
    const held = holdFirstCommit(store);
    const { app, sm } = await setup(store);

    // 第一批到点发出、停在提交里：它的快照里还有 drop 与 workspace:w9
    await sm.updateSession('keep', { name: '<改名>' });
    await held.entered;
    await sm.deleteSession('drop');
    await sm.removeWorkspace('w9');
    await pastMergeWindow();
    expect(held.calls, '第一批在途时不另发').toBe(1);

    held.release();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(held.calls, '落定后不马上发：在途期间的改动等这批落定后再过 1 秒提交').toBe(1);
    await vi.waitFor(() => expect(held.calls).toBe(2), { timeout: 3000 });
    await app.stop();
    expect(store.meta.has('drop')).toBe(false);
    expect(store.places.has('workspace:w9')).toBe(false);
    expect(store.meta.get('keep')?.name).toBe('<改名>');
  });

  it('停机时那一次落盘等在途的那一批落定，之后写出最新状态', async () => {
    const store = fakeMemory({ keep: session('keep'), drop: session('drop') });
    const held = holdFirstCommit(store);
    const { app, sm } = await setup(store);

    await sm.updateSession('keep', { name: '<改名>' });
    await held.entered;
    await sm.deleteSession('drop');
    const stopping = app.stop();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(held.calls, '在途时停机的落盘不发出').toBe(1);

    held.release();
    await stopping;
    expect([...store.meta.keys()]).toEqual(['keep']);
    expect(store.meta.get('keep')?.name).toBe('<改名>');
  });

  it('换后端：加载窗口里还在往旧后端写的那一批落定之后才换表、写回旧后端；换表之后的改动写进新后端', async () => {
    // drop 的 id 由会话管理给：删掉即记为删过，这一笔同样只写回旧后端
    const fallback = fakeMemory({ keep: session('keep'), drop: { ...session('drop'), idGenerated: true } });
    const preferred = fakeMemory();
    const load = holdLoad(preferred);
    const { app, host, sm } = await setup(fallback);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'zz-preferred' });
    await load.asked;
    const held = holdFirstCommit(fallback);
    await sm.updateSession('keep', { name: '<改名>' });
    // 到点的一批停在往旧后端的提交里：它的快照里还有 drop
    await held.entered;
    await sm.deleteSession('drop');
    load.resume();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(sm.getSession('keep'), '在途的那一批落定之前不换表').toBeDefined();
    expect(held.calls, '在途时写回旧后端不发出').toBe(1);

    held.release();
    await vi.waitFor(() => expect(sm.getSession('keep'), '已换成新后端的表').toBeUndefined());
    const fresh = await sm.createSession({ name: '<换表之后建的>' });
    await vi.waitFor(() => expect(preferred.meta.has(fresh.id)).toBe(true), { timeout: 3000 });
    await app.stop();
    expect(held.calls, '往旧后端只有在途的那一批与写回').toBe(2);
    expect([...fallback.meta.keys()], '删掉的不回到旧后端，新后端的表不写进旧后端').toEqual(['keep']);
    expect(fallback.meta.get('keep')?.name).toBe('<改名>');
    expect([...preferred.meta.keys()], '旧表不写进新后端').toEqual([fresh.id]);
    const retired = async (store: typeof fallback) =>
      (await store.listMetadata('sessions-retired')).map(entry => entry.key);
    expect(await retired(fallback)).toEqual(['drop']);
    expect(await retired(preferred), '旧表里删过的 id 不写进新后端').toEqual([]);
  });

  it('换后端：加载窗口里往旧后端的那一批失败，它的改动随换表时的写回补进旧后端', async () => {
    const fallback = fakeMemory({ keep: session('keep') });
    const preferred = fakeMemory();
    const load = holdLoad(preferred);
    const { app, host, sm } = await setup(fallback);

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'zz-preferred' });
    await load.asked;
    const held = holdFirstCommit(fallback, true);
    await sm.updateSession('keep', { name: '<窗口里改的>' });
    await held.entered;
    // 读表先完成、在途的那一批后失败
    load.resume();
    await new Promise(resolve => setTimeout(resolve, 50));
    held.release();
    await vi.waitFor(() => expect(sm.getSession('keep'), '已换成新后端的表').toBeUndefined());
    await app.stop();
    expect(fallback.meta.get('keep')?.name).toBe('<窗口里改的>');
  });
});

describe('session-manager 落盘不积压', () => {
  /** 一批提交要的时间：比 1 秒合并窗口长 */
  const COMMIT_MS = 1500;
  const STEP_MS = 500;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('每批提交都慢于 1 秒、改动不断：停机只等在途的那一批与清理自己的几批，清理不被时限截断，最后写出的是最新状态', async () => {
    const store = fakeMemory({ keep: session('keep') });
    const commit = store.commitMetadata;
    let commits = 0;
    store.commitMetadata = async ops => {
      commits++;
      await new Promise(resolve => setTimeout(resolve, COMMIT_MS));
      return commit(ops);
    };
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { app, sm } = await setup(store, { logger });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    /** 改一次，交回改成了的名字；停机之后取不到服务时交回 undefined */
    let n = 0;
    const change = async () => {
      const name = `n${++n}`;
      try {
        await sm.updateSession('keep', { name });
        return name;
      } catch {
        return undefined;
      }
    };
    for (let i = 0; i < 120; i++) {
      await change();
      await vi.advanceTimersByTimeAsync(STEP_MS);
    }

    const before = commits;
    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    // 停机期间改动照样来（清理期间在跑的回合结束、用量记账）
    let latest = `n${n}`;
    for (let i = 0; i < 200 && !stopped; i++) {
      latest = (await change()) ?? latest;
      await vi.advanceTimersByTimeAsync(STEP_MS);
    }
    await stopping;
    expect(commits - before, '停机发起之后发出的批数').toBeLessThanOrEqual(6);
    expect(warns.filter(w => w.includes('放弃等待'))).toEqual([]);
    expect(store.meta.get('keep')?.name).toBe(latest);
  });
});
