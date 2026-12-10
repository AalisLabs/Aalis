import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RPC_ERROR_CODES, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { hanging } from '../fixtures/clearing.js';
import { dir, projectSession, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { openRoom } from '../fixtures/rooms.js';
import { client } from '../fixtures/session-client.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 工作区的目录经会话协议：工作区的各组带主目录与附加目录（附加目录是场所里的会话共用的那一份），默认工作区那一组同样带，
// 触及服务不在时不带；会话摘要不带目录。workspace/dirs/add、workspace/dirs/remove 按工作区的场所键交给触及服务的 addDir、
// removeDir（与 /dir add、/dir rm 同一份），改了的推出最新的各组，没有会话的工作区也一样；触及服务上下线时各组重推一遍。
// 起真的触及插件，数据目录、安装集与操作系统用户的主目录都在一个临时目录里。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const DEFAULT_KEY = 'workspace:default';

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

/** 起触及（连同会话管理）与会话服务，接一条握过手、watch 了会话列表的连接；默认工作区里有一个会话 */
async function start() {
  const { app, host, paths } = await startReach(dirs);
  apps.push(app);
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  const c = client(app.bind({ sessionProtocol }).sessionProtocol.use);
  await c.init();
  await c.call('sessions/watch', {});
  const sm = host.sessionManager.use;
  const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  /** 推送的次数 */
  const pushes = () => c.notifications('sessions/changed').length;
  /** 最近一次推送里这一组的目录 */
  const pushedDirs = (key: string) =>
    c
      .notifications('sessions/changed')
      .at(-1)
      ?.workspaces.find(group => group.key === key)?.dirs;
  /** 此刻列表里这一组的目录 */
  const listedDirs = async (key: string) => (await c.list()).workspaces.find(group => group.key === key)?.dirs;
  return { app, host, paths, sm, c, webui, pushes, pushedDirs, listedDirs };
}

/** 登记一个没有会话的项目工作区，交回它的场所键 */
function emptyWorkspace(sm: Awaited<ReturnType<typeof start>>['sm'], root: string): string {
  return `workspace:${sm.addWorkspace(root).workspace.id}`;
}

describe('各组的目录', () => {
  it('默认工作区与项目工作区的一组都带主目录与附加目录（场所的那一份）；会话摘要不带目录，原帧里也没有', async () => {
    const { paths, sm, c, webui } = await start();
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const project = await projectSession(sm, proj);
    await sm.setExtraRoots(sm.placeOf(project), [notes]);
    await sm.createChildSession(project, {});

    expect((await c.list()).workspaces.map(group => group.dirs)).toEqual([
      { home: join(paths.data, 'workspace'), extra: [] },
      { home: proj, extra: [notes] },
    ]);
    await c.call('session/create', {});
    await c.call('session/subscribe', { sessionId: webui });
    await c.list({ parentId: project });
    // 原帧不过 schema，多出来的键也看得到：列表、建会话与订阅快照的结果，sessions/changed 的 upserts
    const summaries = c.frames.flatMap(frame => {
      const result = frame.result as { sessions?: unknown[]; session?: unknown } | undefined;
      const upserts = frame.method === 'sessions/changed' ? (frame.params as { upserts: unknown[] }).upserts : [];
      return [...(result?.sessions ?? []), ...(result?.session ? [result.session] : []), ...upserts];
    });
    expect(summaries.length).toBeGreaterThan(4);
    for (const summary of summaries) expect(summary).not.toHaveProperty('dirs');
  });

  it('经触及服务改的（/dir add、/dir rm 走的就是它）：开着的页面收到带最新目录的各组', async () => {
    const { host, sm, webui, pushedDirs } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    await host.reach.use.addDir(sm.placeOf(webui), notes);
    expect(pushedDirs(DEFAULT_KEY)?.extra).toEqual([notes]);
    await host.reach.use.removeDir(sm.placeOf(webui), notes);
    expect(pushedDirs(DEFAULT_KEY)?.extra).toEqual([]);
  });
});

describe('workspace/dirs/add', () => {
  it('判不过回参数错误，消息是触及服务给的原因，附加目录不变；过了的记到工作区上，推出带新目录的各组', async () => {
    const { sm, c, pushedDirs } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));

    const refused = await c.fail('workspace/dirs/add', { key: DEFAULT_KEY, path: '~' });
    expect(refused).toMatchObject({
      code: RPC_ERROR_CODES.invalidParams,
      message: `不能是用户主目录本身或根目录：${dirs.user}`,
    });
    expect(sm.getPlace(DEFAULT_KEY)?.extraRoots).toBeUndefined();

    expect(await c.call('workspace/dirs/add', { key: DEFAULT_KEY, path: notes })).toEqual({});
    expect(sm.getPlace(DEFAULT_KEY)?.extraRoots).toEqual([notes]);
    expect(pushedDirs(DEFAULT_KEY)?.extra).toEqual([notes]);
  });

  it('没有会话的项目工作区：能加能去，各推一次带最新目录的各组', async () => {
    const { sm, c, pushes, pushedDirs, listedDirs } = await start();
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const key = emptyWorkspace(sm, proj);

    const before = pushes();
    await c.call('workspace/dirs/add', { key, path: notes });
    expect(pushes()).toBe(before + 1);
    expect(pushedDirs(key)).toEqual({ home: proj, extra: [notes] });
    expect(await listedDirs(key)).toEqual({ home: proj, extra: [notes] });

    await c.call('workspace/dirs/remove', { key, path: notes });
    expect(pushes()).toBe(before + 2);
    expect(pushedDirs(key)).toEqual({ home: proj, extra: [] });
  });

  it('不是登记着的工作区回 not-found，什么都不记：键对不上、聊天窗口的键（目录本身不能用时也先回这个）', async () => {
    const { sm, c } = await start();
    const group = await openRoom(sm, GROUP);
    const notes = dir(join(dirs.base, 'code', 'notes'));
    for (const key of ['workspace:zz-none', sm.placeOf(group).key]) {
      for (const path of [notes, '~']) {
        expect((await c.fail('workspace/dirs/add', { key, path })).data?.code, `${key} ${path}`).toBe('not-found');
      }
    }
    expect(sm.listPlaces().flatMap(place => place.extraRoots ?? [])).toEqual([]);
  });

  it('判目录还没回时取消登记做完了：回 not-found，不论这个写法能不能用', async () => {
    const { sm, c } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    for (const path of [notes, '~', 'zz-relative']) {
      const key = emptyWorkspace(sm, dir(join(dirs.base, 'code', 'proj')));
      const pending = c.fail('workspace/dirs/add', { key, path });
      await sm.removeWorkspace(key.slice('workspace:'.length));
      expect((await pending).data?.code, path).toBe('not-found');
    }
  });

  it('正在取消登记的工作区：先就在取消的回 not-found，原因写它正在取消登记；判目录还没回时开始取消的同样回 not-found', async () => {
    const { app, sm, c } = await start();
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const project = await projectSession(sm, proj);
    const key = sm.placeOf(project).key;
    const hold = hanging('memory:clear', project);
    await hold.install(app);
    await pluginsSettled(app);

    const adding = c.fail('workspace/dirs/add', { key, path: notes });
    const removing = c.call('workspace/remove', { key });
    await hold.entered;
    expect((await adding).data?.code, '判目录还没回时开始取消').toBe('not-found');
    for (const method of ['workspace/dirs/add', 'workspace/dirs/remove']) {
      expect(await c.fail(method, { key, path: notes }), method).toMatchObject({
        data: { code: 'not-found' },
        message: '这个工作区正在取消登记：proj',
      });
    }
    hold.release();
    await removing;
  });
});

describe('workspace/dirs/remove', () => {
  it('在列的去掉，推出带新目录的各组；不在列的回参数错误，附加目录不变', async () => {
    const { sm, c, pushedDirs } = await start();
    const [a, b] = ['a', 'b'].map(name => dir(join(dirs.base, 'code', name)));
    await sm.setExtraRoots({ kind: 'workspace', key: DEFAULT_KEY }, [a, b]);

    expect(await c.call('workspace/dirs/remove', { key: DEFAULT_KEY, path: a })).toEqual({});
    expect(sm.getPlace(DEFAULT_KEY)?.extraRoots).toEqual([b]);
    expect(pushedDirs(DEFAULT_KEY)?.extra).toEqual([b]);

    const missing = join(dirs.base, 'code', 'c');
    expect(await c.fail('workspace/dirs/remove', { key: DEFAULT_KEY, path: missing })).toMatchObject({
      code: RPC_ERROR_CODES.invalidParams,
      message: `附加目录里没有 ${missing}`,
    });
    expect(sm.getPlace(DEFAULT_KEY)?.extraRoots).toEqual([b]);
  });

  it('不是登记着的工作区回 not-found：键对不上、聊天窗口的键（那里记着这个目录也不去掉）；判目录还没回时取消登记做完了的同样回 not-found', async () => {
    const { sm, c } = await start();
    const group = await openRoom(sm, GROUP);
    const notes = dir(join(dirs.base, 'code', 'notes'));
    const window = sm.placeOf(group);
    await sm.setExtraRoots(window, [notes]);
    for (const key of ['workspace:zz-none', window.key]) {
      expect((await c.fail('workspace/dirs/remove', { key, path: notes })).data?.code, key).toBe('not-found');
    }
    expect(sm.getPlace(window.key)?.extraRoots).toEqual([notes]);

    const key = emptyWorkspace(sm, dir(join(dirs.base, 'code', 'proj')));
    await sm.setExtraRoots({ kind: 'workspace', key }, [notes]);
    const pending = c.fail('workspace/dirs/remove', { key, path: notes });
    await sm.removeWorkspace(key.slice('workspace:'.length));
    expect((await pending).data?.code).toBe('not-found');
  });
});

describe('触及服务上下线', () => {
  it('不在时：各组不带目录，两个方法都回 unsupported、不改附加目录', async () => {
    const { app, sm, c } = await start();
    const notes = dir(join(dirs.base, 'code', 'notes'));
    await sm.setExtraRoots({ kind: 'workspace', key: DEFAULT_KEY }, [notes]);
    await app.plugins.disable(reachPlugin.name);
    expect((await c.list()).workspaces.map(group => group.dirs)).toEqual([undefined]);
    for (const method of ['workspace/dirs/add', 'workspace/dirs/remove']) {
      const err = await c.fail(method, { key: DEFAULT_KEY, path: notes });
      expect(err.data?.code, method).toBe('unsupported');
    }
    expect(sm.getPlace(DEFAULT_KEY)?.extraRoots).toEqual([notes]);
  });

  it('下线时开着的页面收到不带目录的各组，再上线收到带的', async () => {
    const { app, paths, pushes, pushedDirs } = await start();
    const before = pushes();
    await app.plugins.disable(reachPlugin.name);
    await vi.waitFor(() => expect(pushes()).toBeGreaterThan(before));
    expect(pushedDirs(DEFAULT_KEY)).toBeUndefined();

    const offline = pushes();
    await app.plugins.enable(reachPlugin.name);
    await vi.waitFor(() => expect(pushes()).toBeGreaterThan(offline));
    expect(pushedDirs(DEFAULT_KEY)).toEqual({ home: join(paths.data, 'workspace'), extra: [] });
  });
});
