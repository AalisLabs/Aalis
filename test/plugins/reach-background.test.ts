import { existsSync, mkdirSync, type PathLike, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Logger } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { ownerTurn, type ReachDirs, reachDirs, removeDirs, sessionTmpIn, startReach } from '../fixtures/reach-host.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 触及插件删本会话临时区在后台跑：启动时的清扫不阻塞激活，删会话不等删临时区；出错记 warn，收尾时等它们落定。
// 停下时清扫不再往下扫，正在删的那一个照等。同一个会话的临时区清扫与删会话都要删时只删一次。
// 删除经 node:fs/promises 的 rm，清扫列目录经它的 readdir，用例按路径把它们挡住，看挡住期间别的照常往前走。
// ════════════════════════════════════════════════════════════

type Gate = { promise: Promise<void>; open: () => void; fail: (err: Error) => void };

/**
 * 被挡住的 rm 与 readdir：路径 → 放行（按原样做）或以给的错误失败。removing 记下调过 rm 的路径，listed 记下列完的目录；
 * log 记下挡过的 rm 删完的先后，用例另往里记签发与停下
 */
const { gates, listGates, removing, listed, log } = vi.hoisted(() => ({
  gates: new Map<string, Gate>(),
  listGates: new Map<string, Gate>(),
  removing: [] as string[],
  listed: [] as string[],
  log: [] as string[],
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  // 存储删除给 rm 与 readdir 的路径在 macOS 上带 /.nofollow 前缀，按去掉前缀的比
  const targetOf = (path: PathLike) => String(path).replace(/^\/\.nofollow/, '');
  const rm: typeof actual.rm = (path, options) => {
    const target = targetOf(path);
    removing.push(target);
    const gate = gates.get(target);
    return gate
      ? gate.promise.then(() => actual.rm(path, options)).then(() => void log.push(`removed ${target}`))
      : actual.rm(path, options);
  };
  const readdir = (async (path: PathLike, options?: never) => {
    const target = targetOf(path);
    await listGates.get(target)?.promise;
    const entries = await actual.readdir(path, options);
    listed.push(target);
    return entries;
  }) as typeof actual.readdir;
  return { ...actual, default: { ...actual, rm, readdir }, rm, readdir };
});

/** 挡住 on 里这个路径的那一项操作 */
function hold(on: Map<string, Gate>, path: string) {
  let open!: () => void;
  let fail!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  on.set(path, { promise, open, fail });
  return { open, fail };
}

/** 挡住对这个路径的 rm */
const block = (path: string) => hold(gates, path);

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
  listed.length = 0;
  log.length = 0;
});

afterEach(async () => {
  for (const gate of [...gates.values(), ...listGates.values()]) gate.open();
  gates.clear();
  listGates.clear();
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

async function start() {
  const started = await startReach(dirs, { logger });
  apps.push(started.app);
  return { ...started, sm: started.host.sessionManager.use, svc: started.host.reach.use };
}

/** 清扫与删会话谁先删 */
const ORDERS: Array<[string, 'sweep' | 'delete']> = [
  ['清扫先删、删会话后到', 'sweep'],
  ['删会话先删、清扫后到', 'delete'],
];

/**
 * 会话 cli-default 的临时区 7 天没动过，清扫（启动时的那一轮）与删会话按 first 的先后都去删它，删除挡在 rm 上；交回时两方都已
 * 要删。删会话先删时，清扫先挡在列 tmp/sessions 上，删会话之后才放行
 */
async function overlapping(first: 'sweep' | 'delete') {
  const id = 'cli-default';
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const tmp = sessionTmpIn(dirs.data, id);
  mkdirSync(tmp, { recursive: true });
  utimesSync(tmp, old, old);
  const listing = first === 'delete' ? hold(listGates, dirname(tmp)) : undefined;
  const gate = block(tmp);

  const started = await start();
  if (first === 'sweep') await vi.waitFor(() => expect(removing).toContain(tmp));
  await started.sm.ensureSession(id);
  await started.sm.deleteSession(id);
  if (listing) {
    await vi.waitFor(() => expect(removing).toContain(tmp));
    // 删除走到 rm 之前列过它；清扫看修改时间的最后一步是列它这一层，列完在同一轮微任务里就去删它
    const seen = listed.filter(path => path === tmp).length;
    listing.open();
    await vi.waitFor(() => expect(listed.filter(path => path === tmp).length).toBeGreaterThan(seen));
  }
  return { ...started, id, tmp, gate };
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

  it('同一个 id 的会话删了又建：签发凭据等前一份临时区删完再建，新建的不被删掉，再删时照样删掉', async () => {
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

    await sm.deleteSession(id);
    await vi.waitFor(() => expect(existsSync(tmp)).toBe(false));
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

  it.each(ORDERS)('%s：只删一次，签发凭据等它删完再建，新建的临时区留着', async (_, first) => {
    const { app, sm, svc, id, tmp, gate } = await overlapping(first);
    await sm.ensureSession(id);
    const issuing = svc.forCall(ownerTurn(id)).then(() => void log.push('issued'));

    gate.open();
    await issuing;
    // 这一轮往临时区里写东西（命令的临时文件、npm 配置副本这类）
    writeFileSync(join(tmp, 'work.txt'), 'x');
    await app.stop();
    expect(log).toEqual([`removed ${tmp}`, 'issued']);
    expect(existsSync(join(tmp, 'work.txt'))).toBe(true);
    expect(removing.filter(path => path === tmp)).toHaveLength(1);
  });

  it.each(ORDERS)('%s：停下等它删完', async (_, first) => {
    const { app, tmp, gate } = await overlapping(first);
    const stopping = app.stop().then(() => void log.push('stopped'));

    gate.open();
    await stopping;
    expect(log).toEqual([`removed ${tmp}`, 'stopped']);
    expect(removing.filter(path => path === tmp)).toHaveLength(1);
  });

  /** 两方各记的一条 warn：删会话的与清扫的，写明会话、目录与原因 */
  const bothWarned = (id: string, tmp: string) => {
    expect(warns).toHaveLength(2);
    expect(warns.find(warn => warn.startsWith(`删不掉会话 ${id} 的临时区 ${tmp}`))).toContain('<删不掉>');
    expect(warns.find(warn => warn.startsWith(`清不掉会话 ${id} 的临时区 ${tmp}`))).toContain('<删不掉>');
  };

  it('清扫与删会话都要删的临时区删不掉：两方各记一条 warn，等着的签发凭据照常签发', async () => {
    const { sm, svc, id, tmp, gate } = await overlapping('sweep');
    await sm.ensureSession(id);
    const issuing = svc.forCall(ownerTurn(id));
    // 签发凭据等在这一次删除上了再让它删不掉：不等的话这段时间里早就签发完了
    const early = await Promise.race([
      issuing.then(() => 'issued'),
      new Promise<string>(resolve => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(early).toBe('waiting');

    gate.fail(Object.assign(new Error('<删不掉>'), { code: 'EACCES' }));
    expect((await issuing).exec).toBe('sandbox');
    await vi.waitFor(() => bothWarned(id, tmp));
  });

  it('停下时清扫与删会话都在等的临时区删不掉：停下照常收尾，只有这两条 warn', async () => {
    const { app, id, tmp, gate } = await overlapping('sweep');
    const stopping = app.stop();

    gate.fail(Object.assign(new Error('<删不掉>'), { code: 'EACCES' }));
    await stopping;
    bothWarned(id, tmp);
  });
});
