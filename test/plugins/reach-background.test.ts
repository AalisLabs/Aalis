import { existsSync, mkdirSync, utimesSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Logger } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { ownerTurn, type ReachDirs, reachDirs, removeDirs, sessionTmpIn, startReach } from '../fixtures/reach-host.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 触及插件删本会话临时区在后台跑：启动时的清扫不阻塞激活，删会话不等删临时区；出错记 warn，收尾时等它们落定。
// 停下时清扫不再往下扫，正在删的那一个照等。
// 删除经 node:fs/promises 的 rm，用例按路径把它挡住，看挡住期间别的照常往前走。
// ════════════════════════════════════════════════════════════

/** 被挡住的 rm：路径 → 放行（按原样删）或以给的错误失败；removing 记下调过 rm 的路径 */
const { gates, removing } = vi.hoisted(() => ({
  gates: new Map<string, { promise: Promise<void>; open: () => void; fail: (err: Error) => void }>(),
  removing: [] as string[],
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rm: typeof actual.rm = (path, options) => {
    // 存储删除给 rm 的路径在 macOS 上带 /.nofollow 前缀，按去掉前缀的比
    const target = String(path).replace(/^\/\.nofollow/, '');
    removing.push(target);
    const gate = gates.get(target);
    return gate ? gate.promise.then(() => actual.rm(path, options)) : actual.rm(path, options);
  };
  return { ...actual, default: { ...actual, rm }, rm };
});

/** 挡住对这个路径的 rm */
function block(path: string) {
  let open!: () => void;
  let fail!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  gates.set(path, { promise, open, fail });
  return { open, fail };
}

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
const warns: string[] = [];
const logger: Logger = {
  debug() {},
  info() {},
  warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
  error() {},
  child: () => logger,
};

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
  warns.length = 0;
  removing.length = 0;
});

afterEach(async () => {
  for (const gate of gates.values()) gate.open();
  gates.clear();
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

async function start() {
  const started = await startReach(dirs, { logger });
  apps.push(started.app);
  return { ...started, sm: started.host.sessionManager.use, svc: started.host.reach.use };
}

describe('本会话临时区的删除在后台跑', () => {
  it('启动时的清扫不阻塞激活：清扫删到一半时插件已经可用，收尾时等它删完', async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const stale = sessionTmpIn(dirs.data, 'session-gone');
    mkdirSync(stale, { recursive: true });
    utimesSync(stale, old, old);
    const gate = block(stale);

    const { app, svc, sm } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect((await svc.forCall(ownerTurn(webui))).exec).toBe('sandbox');
    expect(existsSync(stale), '清扫还挡在删除上').toBe(true);

    gate.open();
    await app.stop();
    expect(existsSync(stale)).toBe(false);
  });

  it('停下时清扫不再往下扫：正在删的那一个删完，后面的不再删', async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const stale = ['session-gone-a', 'session-gone-b'].map(id => sessionTmpIn(dirs.data, id));
    for (const path of stale) {
      mkdirSync(path, { recursive: true });
      utimesSync(path, old, old);
    }
    const [gateA, gateB] = stale.map(block);

    const { app } = await start();
    await vi.waitFor(() => expect(removing.filter(path => stale.includes(path))).toHaveLength(1));
    const stopping = app.stop();
    // 插件被定下要关之后，下一个微任务开始关、断开这次激活的信号
    await vi.waitFor(() => expect(app.plugins.getPlugin(reachPlugin.name)?.state).toBe('deactivating'));
    await macrotask();

    gateA.open();
    gateB.open();
    await stopping;
    expect(stale.filter(path => existsSync(path))).toHaveLength(1);
    expect(removing.filter(path => stale.includes(path))).toHaveLength(1);
  });

  it('删会话不等删临时区；删不掉时记 warn，写明会话与目录', async () => {
    const { sm, svc } = await start();
    const id = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await svc.forCall(ownerTurn(id));
    const tmp = sessionTmpIn(dirs.data, id);
    const gate = block(tmp);

    await sm.deleteSession(id);
    expect(sm.getSession(id)).toBeUndefined();
    expect(warns).toEqual([]);

    // 删除先经存储解析地址、走一遍目录，才走到 rm
    await vi.waitFor(() => expect(removing).toContain(tmp));
    gate.fail(Object.assign(new Error('<删不掉>'), { code: 'EACCES' }));
    await vi.waitFor(() => expect(warns).toHaveLength(1));
    expect(warns[0]).toContain(id);
    expect(warns[0]).toContain(tmp);
    expect(warns[0]).toContain('<删不掉>');
  });

  it('同一个 id 的会话删了又建：签发凭据等前一份临时区删完再建，新建的不被删掉', async () => {
    const { sm, svc } = await start();
    const id = 'cli-default';
    await sm.ensureSession(id);
    await svc.forCall(ownerTurn(id));
    const tmp = sessionTmpIn(dirs.data, id);
    const gate = block(tmp);

    await sm.deleteSession(id);
    await sm.ensureSession(id);
    const issuing = svc.forCall(ownerTurn(id));
    // 不等前一份删完的话，这段时间里早就签发完了
    const early = await Promise.race([
      issuing.then(() => 'issued'),
      new Promise<string>(resolve => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early, '前一份还没删完').toBe('waiting');

    gate.open();
    await issuing;
    expect(existsSync(tmp)).toBe(true);
  });

  it('清扫正删着一个会话的临时区时这个会话开始一轮：签发凭据等删完，在新建的临时区里用', async () => {
    const id = 'cli-default';
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const tmp = sessionTmpIn(dirs.data, id);
    mkdirSync(tmp, { recursive: true });
    utimesSync(tmp, old, old);
    const gate = block(tmp);

    const { app, sm, svc } = await start();
    // 启动时的清扫删到它，挡在删除上
    await vi.waitFor(() => expect(removing).toContain(tmp));
    await sm.ensureSession(id);
    const issuing = svc.forCall(ownerTurn(id));
    // 不等清扫删完的话，这段时间里早就签发完了
    const early = await Promise.race([
      issuing.then(() => 'issued'),
      new Promise<string>(resolve => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early, '清扫还没删完').toBe('waiting');

    gate.open();
    await issuing;
    // 收尾时等清扫落定：删掉的是旧的，这一轮用的是删完之后新建的
    await app.stop();
    expect(existsSync(tmp)).toBe(true);
  });

  it('清扫删着时会话又被删掉，先开始的那次删完了：签发凭据照样等后开始的那次删完', async () => {
    const id = 'cli-default';
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const tmp = sessionTmpIn(dirs.data, id);
    mkdirSync(tmp, { recursive: true });
    utimesSync(tmp, old, old);
    const sweepGate = block(tmp);

    const { app, sm, svc } = await start();
    await vi.waitFor(() => expect(removing).toContain(tmp));
    // 之后对它的删除挡在另一道上
    const deleteGate = block(tmp);
    await sm.ensureSession(id);
    await sm.deleteSession(id);
    await vi.waitFor(() => expect(removing.filter(path => path === tmp)).toHaveLength(2));
    sweepGate.open();
    await vi.waitFor(() => expect(existsSync(tmp)).toBe(false));

    await sm.ensureSession(id);
    const issuing = svc.forCall(ownerTurn(id));
    const early = await Promise.race([
      issuing.then(() => 'issued'),
      new Promise<string>(resolve => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early, '删会话时的那次还没删完').toBe('waiting');

    deleteGate.open();
    await issuing;
    await app.stop();
    expect(existsSync(tmp)).toBe(true);
  });
});
