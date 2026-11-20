import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR_CODES, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { dir, projectSession, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { recordRoom } from '../fixtures/rooms.js';
import { client } from '../fixtures/session-client.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话的目录经会话协议：根会话的摘要带主目录与附加目录（都随场所：附加目录是场所里的会话共用的那一份），子会话的与触及服务不在时没有；
// session/dirs/add、session/dirs/remove 交给触及服务的 addDir、removeDir（与 /add-dir、/remove-dir 同一份），改了的经
// sessions/changed 推出这个场所里各根会话的摘要；触及服务上下线时，有连接订阅着的会话的摘要重推一遍。起真的触及插件，数据目录、安装集与
// 操作系统用户的主目录都在一个临时目录里。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 起触及（连同会话管理）与会话服务，接一条握过手、watch 了会话列表的连接 */
async function start() {
  const { app, host, paths } = await startReach(dirs);
  apps.push(app);
  await app.plugin(sessionServerPlugin, {});
  await pluginsSettled(app);
  const c = client(app.bind({ sessionProtocol }).sessionProtocol.use);
  await c.init();
  await c.call('sessions/watch', {});
  const sm = host.sessionManager.use;
  const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  /** 推送里这个会话的摘要，按先后 */
  const pushed = (id: string) =>
    c
      .notifications('sessions/changed')
      .flatMap(change => change.upserts)
      .filter(summary => summary.id === id);
  return { app, host, paths, sm, c, webui, pushed };
}

describe('摘要的目录', () => {
  it('根会话带主目录与附加目录：主目录随场所（默认工作区、项目工作区、窗口），附加目录是场所的那一份；子会话的没有', async () => {
    const { host, paths, sm, c, webui } = await start();
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const extra = dir(join(dirs.base, 'code', 'notes'));
    const project = await projectSession(sm, proj);
    await sm.setExtraRoots(project, [extra]);
    const child = (await sm.createChildSession(project, {})).id;
    await recordRoom(host.events.use, GROUP);

    expect((await c.summary(webui)).dirs).toEqual({ home: paths.workspace, extra: [] });
    expect((await c.summary(project)).dirs).toEqual({ home: proj, extra: [extra] });
    expect((await c.summary(GROUP)).dirs).toEqual({ home: join(paths.places, 'onebot', 'group', '20001'), extra: [] });
    const [childRow] = (await c.list({ parentId: project })).sessions;
    expect(childRow.id).toBe(child);
    expect(childRow).not.toHaveProperty('dirs');
    expect((await c.call('session/subscribe', { sessionId: child })).session).not.toHaveProperty('dirs');
  });
});

describe('session/dirs/add', () => {
  it('校验不过回参数错误，消息是触及服务给的原因，附加目录不变；过了的记到会话所在的场所上，推出带新目录的摘要', async () => {
    const { sm, c, webui, pushed } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));

    const refused = await c.fail('session/dirs/add', { sessionId: webui, path: '~' });
    expect(refused).toMatchObject({
      code: RPC_ERROR_CODES.invalidParams,
      message: `不能是用户主目录本身或根目录：${dirs.user}`,
    });
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toBeUndefined();

    expect(await c.call('session/dirs/add', { sessionId: webui, path: notes })).toEqual({});
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toEqual([notes]);
    expect(pushed(webui).at(-1)?.dirs?.extra).toEqual([notes]);
  });

  it('同一个工作区里的另一个会话：它的摘要也推出来，带上新加的目录', async () => {
    const { sm, c, webui, pushed } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const other = (await sm.createSession({ name: 'o' }, { createdFrom: 'webui' })).id;
    await c.call('session/dirs/add', { sessionId: webui, path: notes });
    expect(pushed(other).at(-1)?.dirs?.extra).toEqual([notes]);
    await c.call('session/dirs/remove', { sessionId: other, path: notes });
    expect(pushed(webui).at(-1)?.dirs?.extra).toEqual([]);
  });

  it('给子会话的 id：记在根会话所在的场所上，推出的是根会话带新目录的摘要', async () => {
    const { sm, c, webui, pushed } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const child = (await sm.createChildSession(webui, {})).id;
    await c.call('session/dirs/add', { sessionId: child, path: notes });
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toEqual([notes]);
    expect(pushed(webui).at(-1)?.dirs?.extra).toEqual([notes]);
  });

  it('没有这个会话回 not-found，什么都不建；判目录还没回时会话被删了的同样回 not-found', async () => {
    const { sm, c, webui } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    expect((await c.fail('session/dirs/add', { sessionId: 'zz-none', path: notes })).data?.code).toBe('not-found');
    // 目录本身不能用时也先回没有这个会话，不是目录的原因
    expect((await c.fail('session/dirs/add', { sessionId: 'zz-none', path: '~' })).data?.code).toBe('not-found');
    expect(sm.getSession('zz-none')).toBeUndefined();

    const pending = c.fail('session/dirs/add', { sessionId: webui, path: notes });
    await sm.deleteSession(webui);
    expect((await pending).data?.code).toBe('not-found');
  });

  it.each([
    '~',
    'zz-relative',
    '/zz-none-such',
  ])('判目录还没回时会话被删了、这个写法本身又不能用（%s）：同样回 not-found，不是目录的原因', async path => {
    const { sm, c, webui } = await start();
    const pending = c.fail('session/dirs/add', { sessionId: webui, path });
    await sm.deleteSession(webui);
    expect((await pending).data?.code).toBe('not-found');
  });

  it('子会话的父会话不在表里（读回的坏数据，或整棵树正在删）：找不到根会话、附加目录写不进，添加与移除都按没有这个会话回 not-found', async () => {
    const { sm, c, webui } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const child = (await sm.createChildSession(webui, {})).id;
    (sm.getSession(child) as { parentId?: string }).parentId = 'zz-gone';
    expect((await c.fail('session/dirs/add', { sessionId: child, path: notes })).data?.code).toBe('not-found');
    expect((await c.fail('session/dirs/remove', { sessionId: child, path: notes })).data?.code).toBe('not-found');
  });
});

describe('session/dirs/remove', () => {
  it('在列的去掉，推出带新目录的摘要；不在列的回参数错误，附加目录不变；给子会话的 id 去掉的是它所在场所的', async () => {
    const { sm, c, webui, pushed } = await start();
    const [a, b] = ['a', 'b'].map(name => dir(join(dirs.base, 'code', name)));
    await sm.setExtraRoots(webui, [a, b]);
    const child = (await sm.createChildSession(webui, {})).id;

    expect(await c.call('session/dirs/remove', { sessionId: webui, path: a })).toEqual({});
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toEqual([b]);
    expect(pushed(webui).at(-1)?.dirs?.extra).toEqual([b]);

    const missing = join(dirs.base, 'code', 'c');
    expect(await c.fail('session/dirs/remove', { sessionId: webui, path: missing })).toMatchObject({
      code: RPC_ERROR_CODES.invalidParams,
      message: `附加目录里没有 ${missing}`,
    });
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toEqual([b]);

    await c.call('session/dirs/remove', { sessionId: child, path: b });
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toBeUndefined();
    expect(pushed(webui).at(-1)?.dirs?.extra).toEqual([]);
  });

  it('没有这个会话回 not-found；判目录还没回时会话被删了的同样回 not-found', async () => {
    const { sm, c, webui } = await start();
    const err = await c.fail('session/dirs/remove', { sessionId: 'zz-none', path: join(dirs.base, 'code', 'a') });
    expect(err.data?.code).toBe('not-found');

    const notes = dir(join(dirs.base, 'code', 'notes'));
    await sm.setExtraRoots(webui, [notes]);
    const pending = c.fail('session/dirs/remove', { sessionId: webui, path: notes });
    await sm.deleteSession(webui);
    expect((await pending).data?.code).toBe('not-found');
  });
});

describe('触及服务上下线', () => {
  it('不在时：摘要没有目录，两个方法都回 unsupported、不改附加目录', async () => {
    const { app, sm, c, webui } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    await sm.setExtraRoots(webui, [notes]);
    await app.plugins.disable(reachPlugin.name);
    expect(await c.summary(webui)).not.toHaveProperty('dirs');
    for (const method of ['session/dirs/add', 'session/dirs/remove']) {
      const err = await c.fail(method, { sessionId: webui, path: notes });
      expect(err.data?.code, method).toBe('unsupported');
    }
    expect(sm.getPlace(sm.placeOf(webui).key)?.extraRoots).toEqual([notes]);
  });

  it('下线时订阅着的会话收到不带目录的摘要，再上线收到带的；没有连接订阅的会话不推', async () => {
    const { app, paths, sm, c, webui, pushed } = await start();
    const quiet = (await sm.createSession({ name: 'q' }, { createdFrom: 'webui' })).id;
    await c.call('session/subscribe', { sessionId: webui });
    const before = pushed(webui).length;
    const quietBefore = pushed(quiet).length;

    await app.plugins.disable(reachPlugin.name);
    await vi.waitFor(() => expect(pushed(webui).length).toBeGreaterThan(before));
    expect(pushed(webui).at(-1)).not.toHaveProperty('dirs');

    const offline = pushed(webui).length;
    await app.plugins.enable(reachPlugin.name);
    await vi.waitFor(() => expect(pushed(webui).length).toBeGreaterThan(offline));
    expect(pushed(webui).at(-1)?.dirs).toEqual({ home: paths.workspace, extra: [] });
    expect(pushed(quiet)).toHaveLength(quietBefore);
  });
});
