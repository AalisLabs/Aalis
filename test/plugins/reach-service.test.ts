import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type OriginTurn, originTurnOf } from '../../packages/api-authority/src/index.js';
import {
  isReachCredential,
  matchesRule,
  type PathRule,
  type ReachCredential,
  type ReachRequest,
} from '../../packages/api-reach/src/index.js';
import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import type { App, Logger } from '../../packages/core/src/index.js';
import { guardField } from '../../packages/plugin-reach/src/guards.js';
import { DATA_VOLUME, linksOn, realRootsOf } from '../../packages/plugin-reach/src/host-dirs.js';
import { sessionTmpOf, sweepSessionTmp } from '../../packages/plugin-reach/src/session-tmp.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hanging } from '../fixtures/clearing.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { allows } from '../fixtures/reach.js';
import {
  dir,
  OWNER_QQ,
  OWNER_TURN,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 触及服务：按一次工具调用签发凭据，不看这一轮是谁（谁能做交给门槛）。主目录是场所的文件夹（按会话管理里的场所现算，不建），
// 附加目录取会话所在场所的记录，档位按会话设置（缺省工作区档、越界要问），清单按真实路径生成；
// 找不到根会话的子会话没有本地效果；本会话临时区按需建、随会话删、定期清扫。
// ════════════════════════════════════════════════════════════

const MEMBER = '30001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ}`;
const MEMBER_DM = `onebot:10000:private:${MEMBER}`;
const GROUP = 'onebot:10000:group:20001';
/** 同一个群，经另一个机器人账号 */
const GROUP_B = 'onebot:20000:group:20001';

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

/** 起触及与会话管理；会话表里预置这几个房间（旧写法 id）：两个私聊、两个机器人账号在同一个群里各一个会话 */
async function start(opts: Parameters<typeof startReach>[1] = {}) {
  const rooms = { [OWNER_DM]: undefined, [MEMBER_DM]: undefined, [GROUP]: undefined, [GROUP_B]: undefined };
  const started = await startReach(dirs, { rooms, ...opts });
  apps.push(started.app);
  const sm = started.host.sessionManager.use;
  const svc = started.host.reach.use;
  const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  return { ...started, sm, svc, webui };
}

/** 写「只有写要批」里的要问时回话里的原因 */
const GUARD_WRITE = '改要批的位置';
/** 读写「读写都要批」里的要问时回话里的原因 */
const GUARD_READ_WRITE = '读写都要批的位置';
const write = (path: string): ReachRequest => ({ effect: 'write', path });
const read = (path: string): ReachRequest => ({ effect: 'read', path });
/** 整个换掉 path（改名、删除、移走） */
const replace = (path: string): ReachRequest => ({ effect: 'write', path, whole: true });

/** require 的结果写成短码：allow，或拒绝时回给模型的话 */
async function verdict(cred: ReachCredential, request: ReachRequest): Promise<string> {
  const v = await cred.require([request]);
  return v.allowed ? 'allow' : v.message;
}

describe('上限：不看这一轮是谁', () => {
  /** onebot 上这个人在这个会话里亲手发来的一轮 */
  const handTurn = (sessionId: string, userId: string): OriginTurn => ({
    sessionId,
    platform: 'onebot',
    userId,
    people: [{ platform: 'onebot', userId }],
    inbound: {},
  });

  it('owner、群成员、别人私聊里的对方、自主回合与没有回合的调用都按会话的档位有本地效果', async () => {
    const { svc, webui } = await start();
    const exec = async (turn: OriginTurn) => (await svc.forCall(turn)).exec;
    expect(await exec(ownerTurn(webui))).toBe('sandbox');
    expect(await exec(handTurn(GROUP, MEMBER)), '群成员').toBe('sandbox');
    expect(await exec(handTurn(MEMBER_DM, MEMBER)), '别人私聊里的对方').toBe('sandbox');
    expect(
      await exec({ sessionId: webui, platform: 'webui', people: [OWNER_TURN], inbound: { source: 'scheduler' } }),
      'owner 建的定时任务',
    ).toBe('sandbox');
    expect(await exec({ sessionId: webui, platform: 'mcp', people: [OWNER_TURN] }), '没有回合的调用').toBe('sandbox');
  });

  it('群里的一轮：主目录是这个群的窗口文件夹，工作区档可写', async () => {
    const { paths, svc } = await start();
    const cred = await svc.forCall(handTurn(GROUP, MEMBER));
    const home = join(paths.places, 'onebot', 'group', '20001');
    expect(cred).toMatchObject({ exec: 'sandbox', home });
    expect(await verdict(cred, write(join(home, 'a.md')))).toBe('allow');
    expect(await allows(cred, 'write', join(home, 'a.md'))).toBe(true);
  });

  it('布局里的目录链接到别处（聊天窗口的文件夹、默认工作区、临时区、插件状态）：主目录与本会话临时区按真实路径判，状态目录的真实路径读写都要批', async () => {
    const elsewhere = join(dirs.base, 'elsewhere');
    for (const name of ['places', 'workspace', 'tmp', 'state']) {
      mkdirSync(join(elsewhere, name), { recursive: true });
      symlinkSync(join(elsewhere, name), join(dirs.data, name));
    }
    const { paths, svc, webui } = await start();
    expect((await svc.forCall(ownerTurn(webui))).home, '默认工作区').toBe(join(elsewhere, 'workspace'));
    const cred = await svc.forCall(handTurn(GROUP, MEMBER));
    const home = join(elsewhere, 'places', 'onebot', 'group', '20001');
    expect(cred.home).toBe(home);
    expect(await verdict(cred, write(join(home, 'a.md')))).toBe('allow');
    expect(await allows(cred, 'write', join(paths.places, 'onebot', 'group', '20001', 'a.md'))).toBe(true);
    const tmp = sessionTmpOf(paths.tmp, GROUP).replace(paths.tmp, join(elsewhere, 'tmp'));
    expect(await verdict(cred, read(join(tmp, 'x')))).toBe('allow');
    expect(await verdict(cred, write(join(elsewhere, 'state', 'db')))).toContain(GUARD_READ_WRITE);
  });

  it('存下来就会自己生效的内容所在的目录按存储的 self 根取：写它要批、读它放行；链接到别处时按真实路径算', async () => {
    const elsewhere = dir(join(dirs.base, 'elsewhere', 'self'));
    for (const linked of [false, true]) {
      if (linked) symlinkSync(elsewhere, join(dirs.data, 'self'));
      const started = await start();
      const cred = await started.svc.forCall(ownerTurn(started.webui));
      const skill = join(linked ? elsewhere : join(dirs.data, 'self'), 'skills', 's', 'SKILL.md');
      mkdirSync(join(skill, '..'), { recursive: true });
      writeFileSync(skill, '');
      expect(await verdict(cred, write(skill)), `linked=${linked}`).toContain(GUARD_WRITE);
      expect(await verdict(cred, read(skill)), `linked=${linked}`).toBe('allow');
      await started.app.stop();
      rmSync(join(dirs.data, 'self'), { recursive: true, force: true });
    }
  });

  it('布局里的目录按激活时的真实路径算：主目录运行中被换成指到别处的链接，围栏不跟过去，经它写的按范围外写判', async () => {
    const { paths, svc } = await start();
    const home = join(paths.places, 'onebot', 'group', '20001');
    const other = join(dirs.base, 'other');
    mkdirSync(other);
    mkdirSync(join(paths.places, 'onebot', 'group'), { recursive: true });
    symlinkSync(other, home);
    const cred = await svc.forCall(handTurn(GROUP, MEMBER));
    expect(cred.home).toBe(home);
    expect(await verdict(cred, write(join(home, 'a.md')))).toContain('超出了可写范围');
    expect(await allows(cred, 'write', join(other, 'a.md'))).toBe(false);
  });

  it('找不到根会话的子会话没有本地效果：父会话不在会话表里（坏数据）', async () => {
    const orphan = 'zz-orphan';
    const { svc } = await start({
      stored: {
        [orphan]: {
          id: orphan,
          parentId: 'zz-gone',
          children: [],
          status: 'waiting',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
    const cred = await svc.forCall(ownerTurn(orphan));
    expect(cred.exec).toBe('none');
    expect(isReachCredential(cred)).toBe(true);
    expect(Object.isFrozen(cred)).toBe(true);
    // 品牌不可枚举：展开或 Object.assign 复制出来、改了方法再转交的对象不是凭据
    expect(isReachCredential({ ...cred, permitted: async (path: string) => path })).toBe(false);
    expect(isReachCredential(Object.assign({}, cred))).toBe(false);
    expect(cred).not.toHaveProperty('home');
    expect(await verdict(cred, read(join(dirs.user, 'notes.md')))).toBe(
      `读 ${join(dirs.user, 'notes.md')}：这个子会话找不到根会话（父会话链断了），没有本地效果`,
    );
    expect(await allows(cred, 'read', join(dirs.user, 'notes.md'))).toBe(false);
    await expect(cred.processEnv('sandbox')).rejects.toThrow('没有本地效果');
    expect(() => cred.sandboxPolicy()).toThrow();
  });

  it('找不到根会话的子会话没有本地效果：根会话删除卡住期间，它下面还没删到的子会话', async () => {
    const { app, sm, svc } = await start();
    const root = (await sm.ensureSession('zz-root')).id;
    const first = await sm.createChildSession(root, {});
    const second = await sm.createChildSession(root, {});
    expect((await svc.forCall(ownerTurn(second.id))).exec, '删之前').toBe('sandbox');
    const hold = hanging('memory:clear', first.id);
    await hold.install(app);
    await pluginsSettled(app);

    const deleting = sm.deleteSession(root);
    await hold.entered;
    expect(sm.getSession(second.id), '还没删到').toBeDefined();
    expect((await svc.forCall(ownerTurn(second.id))).exec).toBe('none');
    hold.release();
    await deleting;
  });

  it('签发之后会话被删（群聊窗口的会话、它下面的子会话）：这张凭据之后的判定按没有本地效果，不落回更宽的一档', async () => {
    const { sm, svc } = await start();
    const notes = join(dirs.user, 'notes.md');
    const child = (await sm.createChildSession(GROUP, {})).id;
    const fromGroup = await svc.forCall(ownerTurn(GROUP));
    const fromChild = await svc.forCall(ownerTurn(child));
    for (const cred of [fromGroup, fromChild]) {
      expect(cred.exec, '隔离档').toBe('sandbox');
      expect(await allows(cred, 'read', notes)).toBe(false);
    }
    await sm.deleteSession(GROUP);
    expect(sm.getSession(child), '子会话随着删掉').toBeUndefined();
    for (const cred of [fromGroup, fromChild]) {
      expect(cred.exec).toBe('none');
      expect(await allows(cred, 'read', notes)).toBe(false);
      expect(await verdict(cred, read(notes))).toContain('没有本地效果');
    }
  });

  it.each([
    ['会话管理', '@aalis/plugin-session-manager'],
    ['会话设置', '@aalis/plugin-session-settings'],
    ['权限', '@aalis/plugin-authority'],
  ])('签发之后停用了%s（停机时它们先停）：这张凭据照停用之前的档位判，不落到缺省的', async (_what, plugin) => {
    const { app, svc, webui } = await start();
    const notes = join(dirs.user, 'notes.md');
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    await settings.update({ sessionId: webui }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'isolated' });
    // 没设档位的，认得出是 owner 的私聊才是工作区档
    const [unset, isolated] = [await svc.forCall(ownerTurn(OWNER_DM)), await svc.forCall(ownerTurn(webui))];
    await app.plugins.disable(plugin);
    expect([await allows(unset, 'read', notes), await allows(isolated, 'read', notes)]).toEqual([true, false]);
  });

  it('没有权限插件时，签发之后改了档位：这张凭据照样跟着变', async () => {
    const { app, svc, webui } = await start({ authority: false });
    const notes = join(dirs.user, 'notes.md');
    const cred = await svc.forCall(ownerTurn(webui));
    expect(await allows(cred, 'read', notes)).toBe(true);
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    await settings.update({ sessionId: webui }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'isolated' });
    expect(await allows(cred, 'read', notes)).toBe(false);
  });

  it('签发时就不在会话表里的会话（外部客户端经 MCP 调工具用的会话 id 这类）：之后的判定照旧按没设档位的缺省，不当成删掉了', async () => {
    const { svc } = await start();
    const cred = await svc.forCall(ownerTurn('zz-unlisted'));
    expect(cred.exec, '工作区档').toBe('sandbox');
    expect(await allows(cred, 'read', join(dirs.user, 'notes.md'))).toBe(true);
  });
});

/**
 * 在 dir 放一个 git 目录（有 HEAD 与 objects）；worktreeAt 给出时另在它那里照 git worktree add 的写法放一个这个仓库的 worktree：
 * 管理目录 worktrees/a 记着共用目录（commondir）与回指（gitdir，指向 worktree 的 .git 文件）
 */
function gitRepo(dir: string, worktreeAt?: string): string {
  const common = join(dir, '.git');
  mkdirSync(join(common, 'objects'), { recursive: true });
  writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
  if (worktreeAt) {
    mkdirSync(join(common, 'worktrees', 'a'), { recursive: true });
    mkdirSync(worktreeAt, { recursive: true });
    writeFileSync(join(common, 'worktrees', 'a', 'commondir'), '../..\n');
    writeFileSync(join(common, 'worktrees', 'a', 'gitdir'), `${join(worktreeAt, '.git')}\n`);
    writeFileSync(join(worktreeAt, '.git'), `gitdir: ${join(common, 'worktrees', 'a')}\n`);
  }
  return common;
}

describe('主目录、附加目录与档位', () => {
  it('不在会话表里的会话没有附加目录：默认工作区记着附加目录时，它签发的凭据不带它们', async () => {
    const { host, svc } = await start();
    const sm = host.sessionManager.use;
    const extra = dir(join(dirs.base, 'code', 'shared'));
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await svc.addDir(sm.placeOf(webui), extra)).toEqual({ path: extra });
    expect(await allows(await svc.forCall(ownerTurn(webui)), 'write', join(extra, 'a.txt'))).toBe(true);
    // 不在会话表里的会话按 placeOf 也是默认工作区，但没有根会话：不取这一份
    const cred = await svc.forCall({ ...ownerTurn('zz-not-in-table'), ...OWNER_TURN });
    expect(await allows(cred, 'write', join(extra, 'a.txt'))).toBe(false);
  });

  it('主目录（homeOf，按会话所在的场所取）是场所的文件夹：群、别人的私聊、owner 的私聊各是自己的窗口文件夹（同一个群里两个机器人账号是同一个）；WebUI、内部会话与按 id 兜底建档的是默认工作区目录；项目工作区的会话是登记的目录；子会话随根会话；签发的凭据带的是同一个', async () => {
    const { paths, sm, svc, webui } = await start();
    await sm.ensureSession('workflow::daily');
    const unfiledChild = (await sm.createChildSession('onebot:10000:group:20009', {})).id;
    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(proj, { recursive: true });
    const project = await projectSession(sm, proj);
    const projectGrandchild = (await sm.createChildSession((await sm.createChildSession(project, {})).id, {})).id;
    const groupChild = (await sm.createChildSession(GROUP, {})).id;
    const window = (type: string, target: string) => join(paths.places, 'onebot', type, target);
    const expected = {
      [GROUP]: window('group', '20001'),
      [GROUP_B]: window('group', '20001'),
      [MEMBER_DM]: window('private', MEMBER),
      [OWNER_DM]: window('private', OWNER_QQ),
      [groupChild]: window('group', '20001'),
      [webui]: paths.workspace,
      'workflow::daily': paths.workspace,
      'onebot:10000:group:20009': paths.workspace,
      [unfiledChild]: paths.workspace,
      [project]: proj,
      [projectGrandchild]: proj,
    };
    const homes: Record<string, string> = {};
    for (const id of Object.keys(expected)) {
      homes[id] = svc.homeOf(sm.placeOf(id));
      expect((await svc.forCall(ownerTurn(id))).home, id).toBe(homes[id]);
    }
    expect(homes).toEqual(expected);
  });

  it('凭据带当前目录：会话字段 currentDir，没有时是主目录；关闭档的凭据不带', async () => {
    const { app, paths, sm, svc, webui } = await start();
    const sub = join(paths.workspace, 'sub');
    mkdirSync(sub, { recursive: true });
    await sm.setCurrentDir(webui, sub);
    expect((await svc.forCall(ownerTurn(webui))).cwd).toBe(sub);
    expect((await svc.forCall(ownerTurn(GROUP))).cwd).toBe(join(paths.places, 'onebot', 'group', '20001'));
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    await settings.update({ sessionId: webui }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'off' });
    expect((await svc.forCall(ownerTurn(webui))).cwd).toBeUndefined();
  });

  it('凭据的 at：相对路径接在当前目录后并规整，绝对路径原样规整，没给与空串是当前目录；没有本地效果的接在根上', async () => {
    const { app, paths, sm, svc, webui } = await start();
    const sub = join(paths.workspace, 'sub');
    mkdirSync(sub, { recursive: true });
    await sm.setCurrentDir(webui, sub);
    const credential = await svc.forCall(ownerTurn(webui));
    expect(credential.at('a/../b/c.md')).toBe(join(sub, 'b', 'c.md'));
    expect(credential.at('/x//y/./z')).toBe('/x/y/z');
    expect(credential.at(undefined)).toBe(sub);
    expect(credential.at('')).toBe(sub);
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    await settings.update({ sessionId: webui }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'off' });
    expect((await svc.forCall(ownerTurn(webui))).at('a.md')).toBe('/a.md');
  });

  it('窗口键的各段转义之后才拼进主目录：目标里有 ..、分隔符与大写时，主目录仍在 places 里', async () => {
    const { paths, sm, svc } = await start();
    const { id } = sm.openRoom({ platform: 'onebot', type: 'group', targetId: '../../X' });
    expect(svc.homeOf(sm.placeOf(id))).toBe(
      join(paths.places, 'onebot', 'group', '_002e_002e_002f_002e_002e_002f_0058'),
    );
  });

  it('homeOf 给不出主目录时抛错，不落回默认工作区目录：窗口键拆不成三段，工作区对不上任何登记着的工作区（键不对、已取消登记、拿窗口键当工作区）', async () => {
    const { sm, svc } = await start();
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const { workspace } = sm.addWorkspace(proj);
    const removed = `workspace:${workspace.id}`;
    expect(svc.homeOf({ kind: 'workspace', key: removed })).toBe(proj);
    await sm.removeWorkspace(workspace.id);
    for (const place of [
      { kind: 'window', key: 'zz-not-a-window' },
      { kind: 'window', key: 'workspace:zz:1' },
      { kind: 'workspace', key: 'workspace:zz-none' },
      { kind: 'workspace', key: removed },
      { kind: 'workspace', key: 'onebot:group:20001' },
    ] as const) {
      expect(() => svc.homeOf(place), place.key).toThrow(place.key);
    }
  });

  it('homeOf、addDir、removeDir 收的是场所，不收会话 id（编译期）', async () => {
    const { svc } = await start();
    const misuse = () => [
      // @ts-expect-error 收的是场所（种类与场所键），不是会话 id
      svc.homeOf(GROUP),
      // @ts-expect-error 同上
      svc.addDir(GROUP, '/zz'),
      // @ts-expect-error 同上
      svc.removeDir(GROUP, '/zz'),
    ];
    expect(misuse).toBeTypeOf('function');
  });

  it('场所的种类与键对不上：addDir 抛错、removeDir 交回 undefined，那个键的场所上记着的附加目录不动', async () => {
    const { sm, svc } = await start();
    const window = sm.placeOf(GROUP);
    const [notes, more] = ['notes', 'more'].map(name => dir(join(dirs.base, 'code', name)));
    await sm.setExtraRoots(window, [notes]);
    const wrong = { kind: 'workspace', key: window.key } as const;
    await expect(svc.addDir(wrong, more)).rejects.toThrow();
    expect(await svc.removeDir(wrong, notes)).toBeUndefined();
    expect(sm.getPlace(window.key)?.extraRoots).toEqual([notes]);
  });

  it('owner 的 IM 私聊与 WebUI 的会话：主目录各是自己场所的文件夹、都可写，主目录以外的判定相同', async () => {
    const { paths, svc, webui } = await start();
    const fromWeb = await svc.forCall(ownerTurn(webui));
    const fromDm = await svc.forCall({
      sessionId: OWNER_DM,
      platform: 'onebot',
      userId: OWNER_QQ,
      people: [{ platform: 'onebot', userId: OWNER_QQ }],
      inbound: {},
    });
    const dmHome = join(paths.places, 'onebot', 'private', OWNER_QQ);
    expect(fromWeb).toMatchObject({ exec: 'sandbox', home: paths.workspace });
    expect(fromDm).toMatchObject({ exec: 'sandbox', home: dmHome });
    const requests: ReachRequest[] = [
      write(join(dirs.user, 'code', 'x.ts')),
      read(join(dirs.user, '.ssh', 'id_ed25519')),
      write(join(dirs.data, 'state', 'x')),
      write(join(dirs.data, 'self', 'skills', 's', 'SKILL.md')),
      write(join(dirs.user, '.gitconfig')),
      { effect: 'exec', host: false },
      { effect: 'exec', host: true },
      { effect: 'network' },
    ];
    const verdicts = (cred: ReachCredential) => Promise.all(requests.map(r => verdict(cred, r)));
    expect(await verdicts(fromDm)).toEqual(await verdicts(fromWeb));
    expect(Object.keys(fromWeb).sort()).toEqual([
      'at',
      'cwd',
      'exec',
      'home',
      'limits',
      'networkUnavailable',
      'permitted',
      'processEnv',
      'require',
      'sandboxPolicy',
      'sessionTmp',
    ]);
    expect(await verdict(fromWeb, write(join(paths.workspace, 'a.md')))).toBe('allow');
    expect(await verdict(fromDm, write(join(dmHome, 'a.md')))).toBe('allow');
    expect(await verdict(fromDm, write(join(paths.workspace, 'a.md'))), '私聊里写默认工作区').toContain('可写范围');
    expect(await allows(fromWeb, 'read', join(paths.workspace, 'a.md'))).toBe(true);
  });

  describe('数据目录在一个 git 仓库里时（源码形态的部署）：往上找 git 目录走到数据目录就停', () => {
    /** 外层仓库的 git 目录：放数据目录的临时目录本身是仓库 */
    let outer: string;
    beforeEach(() => {
      outer = gitRepo(dirs.base);
    });
    const outerWritable = async (cred: ReachCredential) => allows(cred, 'write', join(outer, 'objects', 'ab'));

    it('默认工作区与窗口会话不把那个仓库的 git 目录算成可写', async () => {
      const { svc, webui } = await start();
      for (const id of [webui, GROUP]) {
        expect(await outerWritable(await svc.forCall(ownerTurn(id))), id).toBe(false);
      }
    });

    it('项目工作区登记在默认工作区里一个不是仓库的文件夹：那个仓库的 git 目录不可写', async () => {
      const { paths, sm, svc } = await start();
      const notes = join(paths.workspace, 'notes');
      mkdirSync(notes, { recursive: true });
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, notes)));
      expect(await allows(cred, 'write', join(notes, 'a.md'))).toBe(true);
      expect(await outerWritable(cred)).toBe(false);
    });

    it('附加目录是数据目录里的一个文件夹：那个仓库的 git 目录同样不可写', async () => {
      const { paths, sm, svc } = await start();
      const shared = join(paths.workspace, 'shared');
      mkdirSync(shared, { recursive: true });
      await sm.setExtraRoots(sm.placeOf(GROUP), [shared]);
      const cred = await svc.forCall(ownerTurn(GROUP));
      expect(await allows(cred, 'write', join(shared, 'a.md'))).toBe(true);
      expect(await outerWritable(cred)).toBe(false);
    });

    it('数据目录经符号链接给出、附加目录按真实路径写：走到数据目录的真实路径同样停', async () => {
      const real = dirs.data;
      dirs.data = join(dirs.base, 'data-link');
      symlinkSync(real, dirs.data);
      const { sm, svc } = await start();
      const shared = join(real, 'shared');
      mkdirSync(shared, { recursive: true });
      await sm.setExtraRoots(sm.placeOf(GROUP), [shared]);
      expect(await outerWritable(await svc.forCall(ownerTurn(GROUP)))).toBe(false);
    });

    it('数据目录自己是一个 worktree：不看它的 .git，它指向的 git 目录不可写', async () => {
      const common = gitRepo(join(dirs.base, 'code', 'main'), dirs.data);
      const { svc, webui } = await start();
      expect(await allows(await svc.forCall(ownerTurn(webui)), 'write', join(common, 'objects', 'ab'))).toBe(false);
    });

    it('默认工作区里一个自己是仓库的项目：登记成项目工作区、或它里面的子目录作附加目录时，它自己的 git 目录照常可写', async () => {
      const { paths, sm, svc } = await start();
      const proj = join(paths.workspace, 'proj');
      const own = gitRepo(proj);
      // 窗口会话的附加目录是仓库里的子目录：git 目录在主目录与附加目录之外，只有往上找到了才可写
      const docs = join(proj, 'docs');
      mkdirSync(docs);
      await sm.setExtraRoots(sm.placeOf(GROUP), [docs]);
      for (const id of [await projectSession(sm, proj), GROUP]) {
        const cred = await svc.forCall(ownerTurn(id));
        expect(await allows(cred, 'write', join(own, 'objects', 'ab')), id).toBe(true);
        expect(await verdict(cred, write(join(own, 'hooks', 'pre-commit'))), id).toContain(GUARD_WRITE);
        expect(await outerWritable(cred), id).toBe(false);
      }
    });

    it('默认工作区自己是仓库：窗口会话拿它里面的子目录作附加目录时，它的 git 目录可写，外层仓库的不可写', async () => {
      const { paths, sm, svc } = await start();
      const own = gitRepo(paths.workspace);
      const sub = join(paths.workspace, 'sub');
      mkdirSync(sub, { recursive: true });
      await sm.setExtraRoots(sm.placeOf(GROUP), [sub]);
      const cred = await svc.forCall(ownerTurn(GROUP));
      expect(await allows(cred, 'write', join(own, 'objects', 'ab'))).toBe(true);
      expect(await outerWritable(cred)).toBe(false);
    });
  });

  describe('places、workspace 两个根链接到一个 git 仓库里时：从窗口的文件夹、默认工作区与它里面的项目往上找，走到所在的根就停', () => {
    let repo: string;
    /** 外层仓库的 git 目录 */
    let outer: string;
    /** 两个根链接到的目录 */
    let placesReal: string;
    let workspaceReal: string;
    beforeEach(() => {
      repo = join(dirs.base, 'notes-repo');
      outer = gitRepo(repo);
      placesReal = dir(join(repo, 'aalis-places'));
      workspaceReal = dir(join(repo, 'aalis-workspace'));
      symlinkSync(placesReal, join(dirs.data, 'places'));
      symlinkSync(workspaceReal, join(dirs.data, 'workspace'));
    });

    it('群聊窗口（隔离档）读写不到那个仓库的 git 目录，沙箱的可写根里没有它；places 根自己是仓库时也不算；默认工作区与登记在它里面的项目同样不算', async () => {
      const { sm, svc, webui } = await start();
      // 第一次调用建出窗口的文件夹，之后的调用按磁盘找 git 目录
      await svc.forCall(ownerTurn(GROUP));
      const group = await svc.forCall(ownerTurn(GROUP));
      expect(group.limits, '隔离档').toBeDefined();
      expect(await allows(group, 'write', join(outer, 'objects', 'ab'))).toBe(false);
      expect(await allows(group, 'write', join(outer, 'refs', 'heads', 'main'))).toBe(false);
      expect(await allows(group, 'read', join(outer, 'HEAD'))).toBe(false);
      expect(group.sandboxPolicy().write).not.toContain(outer);

      const placesGit = gitRepo(placesReal);
      const again = await svc.forCall(ownerTurn(GROUP));
      expect(await allows(again, 'write', join(placesGit, 'objects', 'ab'))).toBe(false);
      expect(again.sandboxPolicy().write).not.toContain(placesGit);

      const proj = dir(join(workspaceReal, 'proj'));
      for (const id of [webui, await projectSession(sm, proj)])
        expect(await allows(await svc.forCall(ownerTurn(id)), 'write', join(outer, 'objects', 'ab')), id).toBe(false);
    });

    it('默认工作区的根自己是仓库：它的 git 目录照旧可写，外层仓库的不可写', async () => {
      const own = gitRepo(workspaceReal);
      const { svc, webui } = await start();
      const cred = await svc.forCall(ownerTurn(webui));
      expect(await allows(cred, 'write', join(own, 'objects', 'ab'))).toBe(true);
      expect(await allows(cred, 'write', join(outer, 'objects', 'ab'))).toBe(false);
    });

    it('附加目录在这个仓库的子目录里：照旧找到这个仓库，它的 git 目录可写', async () => {
      const { sm, svc } = await start();
      const docs = dir(join(repo, 'docs'));
      expect(await svc.addDir(sm.placeOf(GROUP), docs)).toEqual({ path: docs });
      const cred = await svc.forCall(ownerTurn(GROUP));
      expect(await allows(cred, 'write', join(outer, 'objects', 'ab'))).toBe(true);
    });
  });

  it('附加目录（不在项目工作区里的会话也一样）：可写，它所在仓库的 git 目录也可写、钩子与配置要问；子会话按根会话的；同一个场所里的另一个会话共用附加目录', async () => {
    const { sm, svc, webui } = await start();
    // 附加目录是仓库里的一个子目录：仓库的 git 目录在它外面
    const notes = join(dirs.base, 'code', 'notes');
    const notesGit = gitRepo(notes);
    const docs = join(notes, 'docs');
    mkdirSync(docs);
    await sm.setExtraRoots(sm.placeOf(webui), [docs]);
    const cred = await svc.forCall(ownerTurn(webui));
    expect(await allows(cred, 'write', join(docs, 'a.md'))).toBe(true);
    expect(await allows(cred, 'write', join(notes, 'a.md')), '仓库里附加目录以外的').toBe(false);
    expect(await allows(cred, 'write', join(notesGit, 'objects', 'ab')), '附加目录所在仓库').toBe(true);
    expect(await verdict(cred, write(join(notesGit, 'hooks', 'pre-commit')))).toContain(GUARD_WRITE);

    const fromChild = await svc.forCall(ownerTurn((await sm.createChildSession(webui, {})).id));
    expect(await allows(fromChild, 'write', join(docs, 'a.md')), '子会话：根会话所在场所的附加目录').toBe(true);
    expect(await allows(fromChild, 'write', join(notesGit, 'objects', 'ab')), '子会话：附加目录所在仓库').toBe(true);

    const beside = await svc.forCall(ownerTurn((await sm.createSession({ name: 'x' }, { createdFrom: 'webui' })).id));
    expect(await allows(beside, 'write', join(docs, 'a.md')), '另一个会话：场所的附加目录').toBe(true);
  });

  it('项目工作区登记在一个 worktree 上：仓库的 git 目录可写、钩子与配置要问，它的子模块的 git 目录（管理目录的 modules/ 下）与主工作树的一样要问，仓库的其他 worktree 不可写', async () => {
    const { sm, svc } = await start();
    const main = join(dirs.base, 'code', 'main');
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(main, wt);
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, wt)));
    expect(await allows(cred, 'write', join(wt, 'src', 'a.ts'))).toBe(true);
    expect(await allows(cred, 'write', join(common, 'objects', 'ab', 'cd'))).toBe(true);
    expect(await allows(cred, 'write', join(common, 'worktrees', 'a', 'index'))).toBe(true);
    expect(await verdict(cred, write(join(common, 'hooks', 'pre-commit')))).toContain(GUARD_WRITE);
    expect(await verdict(cred, write(join(common, 'worktrees', 'a', 'modules', 's', 'objects', 'ab')))).toContain(
      GUARD_WRITE,
    );
    expect(await allows(cred, 'write', join(main, 'src', 'a.ts')), '仓库的其他 worktree').toBe(false);
    expect(await verdict(cred, write(join(main, 'src', 'a.ts')))).toContain('可写范围');
  });

  it('.git 文件指到的 git 目录不认这个工作树的不算：直接指到别的仓库的 git 目录、借别的 worktree 的管理目录、自己摆一个带回指的管理目录', async () => {
    const { sm, svc } = await start();
    const victim = gitRepo(join(dirs.base, 'victim'), join(dirs.base, 'victim-wt'));
    const objects = join(victim, 'objects', 'ab');
    const pointing = async (name: string, gitdir: (proj: string) => string) => {
      const proj = join(dirs.base, 'code', name);
      mkdirSync(proj, { recursive: true });
      writeFileSync(join(proj, '.git'), `gitdir: ${gitdir(proj)}\n`);
      return allows(await svc.forCall(ownerTurn(await projectSession(sm, proj))), 'write', objects);
    };
    expect(await pointing('direct', () => victim), '直接指到别的仓库的 git 目录').toBe(false);
    expect(await pointing('borrowed', () => join(victim, 'worktrees', 'a')), '回指是别的 worktree').toBe(false);
    const forged = await pointing('forged', proj => {
      const admin = join(proj, 'admin');
      mkdirSync(admin);
      writeFileSync(join(admin, 'commondir'), `${victim}\n`);
      writeFileSync(join(admin, 'gitdir'), `${join(proj, '.git')}\n`);
      return admin;
    });
    expect(forged, '管理目录不在共用目录的 worktrees 下').toBe(false);
  });

  /** 在 superGit 的 modules/<name> 放一个子模块的 git 目录，在 at 放它的工作树：.git 文件与 core.worktree 照 git 的相对写法互指 */
  function submodule(superGit: string, name: string, at: string): string {
    const own = join(superGit, 'modules', name);
    mkdirSync(join(own, 'objects'), { recursive: true });
    mkdirSync(at, { recursive: true });
    writeFileSync(join(own, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(
      join(own, 'config'),
      `[core]\n\tbare = false\n\tworktree = ${relative(own, at)}\n[user]\n\tname = x\n`,
    );
    writeFileSync(join(at, '.git'), `gitdir: ${relative(at, own)}\n`);
    return own;
  }

  it('项目工作区登记在一个子模块上（名字带斜杠的、子模块里的子模块同样）：它自己的 git 目录可写，钩子、配置与它里面的子模块要问；上层仓库与同级子模块的不可写', async () => {
    const { sm, svc } = await start();
    const main = join(dirs.base, 'code', 'main');
    const common = gitRepo(main);
    const lib = submodule(common, 'libs/a', join(main, 'libs', 'a'));
    const inner = submodule(lib, 'b', join(main, 'libs', 'a', 'b'));
    const sibling = submodule(common, 'c', join(main, 'c'));
    const own = await svc.forCall(ownerTurn(await projectSession(sm, join(main, 'libs', 'a'))));
    for (const at of ['index', 'HEAD', 'objects/ab', 'refs/heads/main'])
      expect(await allows(own, 'write', join(lib, at)), at).toBe(true);
    for (const at of [join(lib, 'config'), join(lib, 'hooks', 'pre-commit'), inner, join(inner, 'index'), lib])
      expect(await verdict(own, write(at)), at).toContain(GUARD_WRITE);
    for (const at of [join(sibling, 'index'), join(common, 'index'), join(common, 'config')])
      expect(await allows(own, 'write', at), at).toBe(false);
    const deep = await svc.forCall(ownerTurn(await projectSession(sm, join(main, 'libs', 'a', 'b'))));
    expect(await allows(deep, 'write', join(inner, 'index'))).toBe(true);
    expect(await allows(deep, 'write', join(lib, 'index'))).toBe(false);
  });

  it('同一个场所里上层仓库与它的子模块都在：上层仓库照常拦整棵 modules，只放开这个子模块的', async () => {
    const { sm, svc } = await start();
    const main = join(dirs.base, 'code', 'main');
    const common = gitRepo(main);
    const sub = submodule(common, 'a', join(main, 'a'));
    const other = submodule(common, 'b', join(main, 'b'));
    const id = await projectSession(sm, main);
    const only = await svc.forCall(ownerTurn(id));
    expect(await verdict(only, write(join(sub, 'index')))).toContain(GUARD_WRITE);
    await sm.setExtraRoots(sm.placeOf(GROUP), [main, join(main, 'a')]);
    const both = await svc.forCall(ownerTurn(GROUP));
    expect(await allows(both, 'write', join(common, 'index'))).toBe(true);
    expect(await allows(both, 'write', join(sub, 'index'))).toBe(true);
    for (const at of [join(sub, 'config'), join(other, 'index'), join(common, 'config')])
      expect(await verdict(both, write(at)), at).toContain(GUARD_WRITE);
  });

  it('.git 文件指到的不是这个工作树的子模块时不算：别的仓库的子模块、记着别处的、不在 git 目录的 modules 下的、不像 git 目录的', async () => {
    const { sm, svc } = await start();
    const victim = submodule(gitRepo(join(dirs.base, 'victim')), 'a', join(dirs.base, 'victim', 'a'));
    const pointing = async (name: string, gitdir: string) => {
      const proj = join(dirs.base, 'code', name);
      mkdirSync(proj, { recursive: true });
      writeFileSync(join(proj, '.git'), `gitdir: ${gitdir}\n`);
      return allows(
        await svc.forCall(ownerTurn(await projectSession(sm, proj))),
        'write',
        join(gitdir, 'objects', 'ab'),
      );
    };
    expect(await pointing('borrowed', victim), '记着的工作树是别处').toBe(false);
    const apart = gitRepo(join(dirs.base, 'apart'));
    writeFileSync(join(apart, 'config'), `[core]\n\tworktree = ${join(dirs.base, 'code', 'separate')}\n`);
    expect(await pointing('separate', apart), '分开放的 git 目录').toBe(false);
    const loose = submodule(join(dirs.base, 'loose'), 'a', join(dirs.base, 'code', 'loose'));
    expect(await pointing('loose', loose), '上一级不是 git 目录').toBe(false);
    const spare = join(dirs.base, 'spare');
    submodule(gitRepo(spare), 'a', join(dirs.base, 'code', 'spare'));
    renameSync(join(spare, '.git', 'modules'), join(spare, '.git', 'others'));
    expect(await pointing('spare', join(spare, '.git', 'others', 'a')), '在 git 目录里，不在 modules 下').toBe(false);
    const hollow = submodule(gitRepo(join(dirs.base, 'hollow')), 'a', join(dirs.base, 'code', 'hollow'));
    rmSync(join(hollow, 'HEAD'));
    expect(await pointing('hollow', hollow), '没有 HEAD').toBe(false);
  });

  it('worktree 的 .git 文件与回指照 git 的相对写法给出时照常认', async () => {
    const { sm, svc } = await start();
    const common = gitRepo(join(dirs.base, 'code', 'main'), join(dirs.base, 'code', 'wt'));
    writeFileSync(join(dirs.base, 'code', 'wt', '.git'), 'gitdir: ../main/.git/worktrees/a\n');
    writeFileSync(join(common, 'worktrees', 'a', 'gitdir'), '../../../../wt/.git\n');
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, join(dirs.base, 'code', 'wt'))));
    expect(await allows(cred, 'write', join(common, 'objects', 'ab'))).toBe(true);
  });

  /** 触及的配置：只有写要批的路径去掉「git 仓库的钩子与配置」，管 .git 的只剩按仓库补上的拦 */
  const withoutGitCategory = () => ({
    reach: {
      guardWrite: (guardField('guardWrite', process.platform).default as string[]).filter(name => name !== '@git'),
    },
  });

  /** git 目录本身与它里面的钩子、配置：判定要问，沙箱里写不了 */
  async function expectGitGuarded(cred: ReachCredential, git: string) {
    const { writeDeny } = cred.sandboxPolicy();
    for (const at of [git, join(git, 'hooks', 'pre-commit'), join(git, 'config')]) {
      expect(await verdict(cred, write(at)), at).toContain(GUARD_WRITE);
      expect(
        writeDeny.some(rule => matchesRule(rule, at, process.platform)),
        `沙箱：${at}`,
      ).toBe(true);
    }
  }

  /** .git 文件：改写它、整个换掉它或装着它的工作树都要问，沙箱里写不了，也不是沙箱的可写根 */
  async function expectDotGitFileGuarded(cred: ReachCredential, dotGit: string) {
    const { write: writable, writeDeny } = cred.sandboxPolicy();
    expect(writable, '沙箱的可写根').not.toContain(dotGit);
    for (const request of [write(dotGit), replace(dotGit), replace(dirname(dotGit))])
      expect(await verdict(cred, request), JSON.stringify(request)).toContain(GUARD_WRITE);
    for (const at of [dotGit, dirname(dotGit)])
      expect(
        writeDeny.some(rule => matchesRule(rule, at, process.platform)),
        `沙箱：${at}`,
      ).toBe(true);
  }

  /** 这些链接（或文件）整个换掉都要问，沙箱里换不掉 */
  async function expectLinksHeld(cred: ReachCredential, links: readonly string[], label = '') {
    const { writeDeny } = cred.sandboxPolicy();
    for (const at of links) {
      expect(await verdict(cred, replace(at)), `${label} 换掉 ${at}`).toContain(GUARD_WRITE);
      expect(
        writeDeny.some(rule => matchesRule(rule, at, process.platform)),
        `${label} 沙箱：${at}`,
      ).toBe(true);
    }
  }

  /** git 目录里的一项挪开、原处换成指过去的链接（git 照常用，触及认不出） */
  const relink = (git: string, entry: string) => {
    renameSync(join(git, entry), join(git, `${entry}.moved`));
    symlinkSync(`${entry}.moved`, join(git, entry));
  };

  it('上级里的 .git 是没有 HEAD 与 objects 的目录：不算可写，也不再往上找外层仓库；它本身、钩子与配置照样按它拦（去掉「git 仓库的钩子与配置」也一样）', async () => {
    const { sm, svc } = await start(withoutGitCategory());
    const outer = gitRepo(join(dirs.base, 'code'));
    const plain = dir(join(dirs.base, 'code', 'q', '.git'));
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, dir(join(dirs.base, 'code', 'q', 'p')))));
    expect(await allows(cred, 'write', join(plain, 'x')), '不像 git 目录的 .git').toBe(false);
    expect(cred.sandboxPolicy().write, '沙箱的可写根').not.toContain(plain);
    expect(await allows(cred, 'write', join(outer, 'objects', 'ab')), '外层仓库').toBe(false);
    await expectGitGuarded(cred, plain);
  });

  it('去掉「git 仓库的钩子与配置」：.git 目录里的 objects 或 HEAD 被换成链接、认不出是 git 目录之后，它本身、钩子与配置照样要问，沙箱里写不了', async () => {
    const { sm, svc } = await start(withoutGitCategory());
    for (const entry of ['objects', 'HEAD']) {
      const proj = join(dirs.base, 'code', entry);
      const git = gitRepo(proj);
      relink(git, entry);
      await expectGitGuarded(await svc.forCall(ownerTurn(await projectSession(sm, proj))), git);
    }
  });

  /**
   * 裸仓库 repos-<name>/proj.git 加照 git worktree add 的写法放的 worktree wt-<name>；项目登记在 worktree，装着裸仓库的
   * repos-<name> 经 addDir 加成附加目录：裸仓库经 worktree 的 .git 文件认出，又因附加目录可写
   */
  async function bareWithWorktree({ sm, svc }: Awaited<ReturnType<typeof start>>, name: string) {
    const repos = dir(join(dirs.base, 'code', `repos-${name}`));
    const common = join(repos, 'proj.git');
    const wt = dir(join(dirs.base, 'code', `wt-${name}`));
    const admin = dir(join(common, 'worktrees', 'w'));
    mkdirSync(join(common, 'objects'));
    writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(wt, '.git')}\n`);
    writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`);
    const id = await projectSession(sm, wt);
    expect(await svc.addDir(sm.placeOf(id), repos)).toEqual({ path: repos });
    return { common, admin, dotGit: join(wt, '.git'), forCall: () => svc.forCall(ownerTurn(id)) };
  }

  for (const [label, opts] of [
    ['默认配置', {}],
    ['去掉「git 仓库的钩子与配置」', withoutGitCategory()],
  ] as const) {
    it(`附加目录里的裸仓库经 worktree 的 .git 文件认出（${label}）：objects 或 HEAD 换成链接、改了回指之后，裸仓库本身、钩子与配置照样要问，沙箱里写不了；worktree 的 .git 文件改不了`, async () => {
      const started = await start(opts);
      const changes: Record<string, (layout: Awaited<ReturnType<typeof bareWithWorktree>>) => void> = {
        objects: ({ common }) => relink(common, 'objects'),
        HEAD: ({ common }) => relink(common, 'HEAD'),
        gitdir: ({ admin }) => writeFileSync(join(admin, 'gitdir'), `${join(dirs.base, 'elsewhere', '.git')}\n`),
      };
      for (const [name, change] of Object.entries(changes)) {
        const layout = await bareWithWorktree(started, name);
        const before = await layout.forCall();
        expect(await allows(before, 'write', join(layout.common, 'objects', 'ab')), `${name}：认得出时可写`).toBe(true);
        change(layout);
        const after = await layout.forCall();
        await expectGitGuarded(after, layout.common);
        await expectDotGitFileGuarded(after, layout.dotGit);
      }
    });

    it(`项目根里放裸仓库 .bare 与写着 gitdir: ./.bare 的 .git 文件（${label}）：.bare 本身、钩子与配置要问，沙箱里写不了；.git 文件改不了`, async () => {
      const { sm, svc } = await start(opts);
      const root = dir(join(dirs.base, 'code', 'proj'));
      const bare = join(root, '.bare');
      mkdirSync(join(bare, 'objects'), { recursive: true });
      writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(bare, 'config'), '[core]\n\tbare = true\n');
      writeFileSync(join(root, '.git'), 'gitdir: ./.bare\n');
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, root)));
      await expectGitGuarded(cred, bare);
      await expectDotGitFileGuarded(cred, join(root, '.git'));
    });

    it(`管理目录手摆在共用目录的 worktrees/ 以外（${label}）：它本身与它里面的 commondir 改不了，共用目录本身、钩子与配置照样要问；gitdir 经过链接写的也一样`, async () => {
      const { sm, svc } = await start(opts);
      for (const viaLink of [false, true]) {
        const repos = dir(join(dirs.base, 'code', `repos-${viaLink}`));
        const common = join(repos, 'proj.git');
        const admin = dir(join(repos, 'admins', 'w'));
        const wt = dir(join(dirs.base, 'code', `wt-${viaLink}`));
        mkdirSync(join(common, 'objects'), { recursive: true });
        writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
        writeFileSync(join(admin, 'commondir'), `${common}\n`);
        writeFileSync(join(admin, 'gitdir'), `${join(wt, '.git')}\n`);
        const link = join(repos, 'alias');
        if (viaLink) symlinkSync(admin, link);
        writeFileSync(join(wt, '.git'), `gitdir: ${viaLink ? link : admin}\n`);
        const id = await projectSession(sm, wt);
        expect(await svc.addDir(sm.placeOf(id), repos)).toEqual({ path: repos });
        const cred = await svc.forCall(ownerTurn(id));
        await expectGitGuarded(cred, common);
        const commondir = join(admin, 'commondir');
        for (const request of [write(commondir), replace(commondir), replace(admin)])
          expect(await verdict(cred, request), `${viaLink}：${JSON.stringify(request)}`).toContain(GUARD_WRITE);
        expect(
          cred.sandboxPolicy().writeDeny.some(rule => matchesRule(rule, commondir, process.platform)),
          `${viaLink}：沙箱`,
        ).toBe(true);
      }
    });

    it(`gitdir 或 commondir 手写成经过两跳符号链接的绝对路径（${label}）：按真实路径补上拦，共用目录本身、钩子与配置要问，沙箱里写不了；途经的每个链接都改不了指向；相对的 commondir 接在管理目录的真实路径后面`, async () => {
      const started = await start(opts);
      /** 经附加目录里的链接 link（link -> hop -> 交回的地方）改写一处 */
      const rewrites: Record<string, (layout: Awaited<ReturnType<typeof bareWithWorktree>>, link: string) => string> = {
        gitdir: ({ common, dotGit }, link) => {
          writeFileSync(dotGit, `gitdir: ${join(link, 'worktrees', 'w')}\n`);
          return common;
        },
        'gitdir-admin': ({ admin, dotGit }, link) => {
          writeFileSync(dotGit, `gitdir: ${link}\n`);
          return admin;
        },
        commondir: ({ common, admin }, link) => {
          writeFileSync(join(admin, 'commondir'), `${link}\n`);
          return common;
        },
      };
      for (const [name, rewrite] of Object.entries(rewrites)) {
        const layout = await bareWithWorktree(started, name);
        const link = join(dirname(layout.common), 'alias');
        const hop = join(dirname(layout.common), 'hop');
        symlinkSync(rewrite(layout, link), hop);
        symlinkSync('hop', link);
        const cred = await layout.forCall();
        await expectGitGuarded(cred, layout.common);
        await expectLinksHeld(cred, [link, hop], name);
      }
    });

    it(`gitdir 或 commondir 写成经过链接再 .. 的相对路径（${label}）：.. 按磁盘走（先跟链接再退一级，同 git），拦的是 git 用的那一处；途经的链接改不了指向`, async () => {
      const started = await start(opts);
      /** 改写成经过链接 lnk 再 .. 的写法，交回 lnk */
      const rewrites: Record<string, (layout: Awaited<ReturnType<typeof bareWithWorktree>>) => string> = {
        gitdir: ({ common, dotGit }) => {
          const lnk = join(dirname(dotGit), 'lnk');
          symlinkSync(dir(join(common, 'worktrees', 'zz')), lnk);
          writeFileSync(dotGit, 'gitdir: lnk/../w\n');
          return lnk;
        },
        commondir: ({ common, admin }) => {
          const lnk = join(admin, 'lnk');
          symlinkSync(join(common, 'objects'), lnk);
          writeFileSync(join(admin, 'commondir'), 'lnk/..\n');
          return lnk;
        },
      };
      for (const [name, rewrite] of Object.entries(rewrites)) {
        const layout = await bareWithWorktree(started, `dotdot-${name}`);
        const lnk = rewrite(layout);
        const cred = await layout.forCall();
        await expectGitGuarded(cred, layout.common);
        await expectLinksHeld(cred, [lnk], name);
      }
    });

    it(`管理目录里的 commondir 本身是链接（${label}）：它、途经的链接与它指到的文件都改不了，共用目录本身、钩子与配置照样要问`, async () => {
      const layout = await bareWithWorktree(await start(opts), 'pointer');
      const repos = dirname(layout.common);
      const file = join(repos, 'commondir-file');
      writeFileSync(file, '../..\n');
      symlinkSync('commondir-file', join(repos, 'commondir-hop'));
      rmSync(join(layout.admin, 'commondir'));
      symlinkSync(join(repos, 'commondir-hop'), join(layout.admin, 'commondir'));
      const cred = await layout.forCall();
      await expectGitGuarded(cred, layout.common);
      await expectLinksHeld(cred, [join(layout.admin, 'commondir'), join(repos, 'commondir-hop')]);
      for (const request of [write(file), replace(file)])
        expect(await verdict(cred, request), JSON.stringify(request)).toContain(GUARD_WRITE);
      expect(cred.sandboxPolicy().writeDeny.some(rule => matchesRule(rule, file, process.platform))).toBe(true);
    });

    it(`项目根里的 .git 是符号链接（${label}）：经两跳指到附加目录里的裸仓库时，裸仓库本身、钩子与配置要问，沙箱里写不了；指到一个 .git 文件时照它往下拦，那个文件也改不了；.git 与途经的链接换不掉，都不是可写的根`, async () => {
      const { sm, svc } = await start(opts);
      const repos = dir(join(dirs.base, 'code', 'repos'));
      const bare = join(repos, 'bare.git');
      mkdirSync(join(bare, 'objects'), { recursive: true });
      writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
      symlinkSync('bare.git', join(repos, 'bare-alias'));
      const gitfile = join(repos, 'gitfile');
      writeFileSync(gitfile, `gitdir: ${bare}\n`);
      for (const [name, target] of [
        ['dir', join(repos, 'bare-alias')],
        ['file', gitfile],
      ]) {
        const proj = dir(join(dirs.base, 'code', `proj-${name}`));
        symlinkSync(target, join(proj, '.git'));
        const id = await projectSession(sm, proj);
        expect(await svc.addDir(sm.placeOf(id), repos)).toEqual({ path: repos });
        const cred = await svc.forCall(ownerTurn(id));
        await expectGitGuarded(cred, bare);
        await expectDotGitFileGuarded(cred, join(proj, '.git'));
        expect(await verdict(cred, replace(target)), `${name}：换掉指到的那一项`).toContain(GUARD_WRITE);
        expect(cred.sandboxPolicy().write, `${name}：沙箱的可写根`).not.toContain(bare);
      }
    });
  }

  /**
   * .bare 布局：root 下放裸仓库 .bare 与照 git worktree add 的写法放的工作树 root/<name>，两边互指；root 里没有 .git。交回
   * .bare、工作树的管理目录与工作树
   */
  function bareLayout(root: string, name: string) {
    const bare = join(root, '.bare');
    const admin = dir(join(bare, 'worktrees', name));
    const worktree = dir(join(root, name));
    mkdirSync(join(bare, 'objects'));
    writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(bare, 'config'), '[core]\n\tbare = true\n');
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
    return { bare, admin, worktree };
  }

  it('项目根下与工作树并列的裸仓库 .bare、<名字>.git（往上找不到 .git）：它们本身、钩子与配置要问，沙箱里写不了；名字只是相近的照写', async () => {
    const { sm, svc } = await start();
    const root = dir(join(dirs.base, 'code', 'proj'));
    const { bare } = bareLayout(root, 'main');
    const backup = join(root, 'backup.git');
    mkdirSync(join(backup, 'objects'), { recursive: true });
    writeFileSync(join(backup, 'HEAD'), 'ref: refs/heads/main\n');
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, root)));
    await expectGitGuarded(cred, bare);
    await expectGitGuarded(cred, backup);
    const { writeDeny } = cred.sandboxPolicy();
    for (const at of [
      '.github/hooks/pre-commit',
      '.gitignore',
      '.gitmodules',
      '.gitattributes',
      'git/config',
      'bare/config',
      'x.gitx/config',
    ]) {
      expect(await verdict(cred, write(join(root, at))), at).toBe('allow');
      expect(
        writeDeny.some(rule => matchesRule(rule, join(root, at), process.platform)),
        `沙箱：${at}`,
      ).toBe(false);
    }
  });

  it('项目工作区登记在 .bare 布局的一个工作树上：.bare 可写，提交与检出要写的各处不问、沙箱里写得进；它本身、钩子、配置与管理目录要问', async () => {
    const { sm, svc } = await start();
    const { bare, admin, worktree } = bareLayout(dir(join(dirs.base, 'code', 'proj')), 'main');
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, worktree)));
    const { write: writable, writeDeny } = cred.sandboxPolicy();
    const sandboxWrites = (at: string) =>
      writable.some(root => matchesRule({ path: root }, at, process.platform)) &&
      !writeDeny.some(rule => matchesRule(rule, at, process.platform));
    for (const at of [
      join(worktree, 'src', 'a.ts'),
      join(bare, 'objects', 'ab', 'cd'),
      join(bare, 'refs', 'heads', 'main'),
      join(bare, 'logs', 'refs', 'heads', 'main'),
      join(admin, 'index'),
      join(admin, 'HEAD'),
      join(admin, 'ORIG_HEAD'),
      join(admin, 'logs', 'HEAD'),
    ]) {
      expect(await verdict(cred, write(at)), at).toBe('allow');
      expect(sandboxWrites(at), `沙箱：${at}`).toBe(true);
    }
    await expectGitGuarded(cred, bare);
    for (const at of [admin, join(admin, 'config.worktree')]) {
      expect(await verdict(cred, write(at)), at).toContain(GUARD_WRITE);
      expect(sandboxWrites(at), `沙箱：${at}`).toBe(false);
    }
  });

  it('worktree 共用的 git 目录在围栏外、objects 被换成链接（不像 git 目录）：回指核得上也不算可写，它本身、钩子与配置照样要问（去掉「git 仓库的钩子与配置」也一样）', async () => {
    const { sm, svc } = await start(withoutGitCategory());
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(join(dirs.base, 'code', 'main'), wt);
    relink(common, 'objects');
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, wt)));
    expect(await allows(cred, 'write', join(common, 'worktrees', 'a', 'index'))).toBe(false);
    await expectGitGuarded(cred, common);
  });

  it('签发时读的 git 文件是命名管道（管理目录里的回指 gitdir 被换成命名管道）：签发按时返回，按读不到走：不算可写，拦照补', async () => {
    const { sm, svc } = await start();
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(join(dirs.base, 'code', 'main'), wt);
    const back = join(common, 'worktrees', 'a', 'gitdir');
    rmSync(back);
    execFileSync('/usr/bin/mkfifo', [back]);
    try {
      const cred = await within(svc.forCall(ownerTurn(await projectSession(sm, wt))), 2000);
      expect(await allows(cred, 'write', join(common, 'objects', 'ab')), '回指读不到，认不出').toBe(false);
      await expectGitGuarded(cred, common);
    } finally {
      // 挂住的读在等写入方：开一次写端放它走（没人等时打开报错，不管）
      try {
        closeSync(openSync(back, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  it('签发时读的 git 文件超过上限的按读不到：worktree 的 .git 文件过大时不算可写，.git 文件本身照样要问', async () => {
    const { sm, svc } = await start();
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(join(dirs.base, 'code', 'main'), wt);
    const id = await projectSession(sm, wt);
    expect(await allows(await svc.forCall(ownerTurn(id)), 'write', join(common, 'objects', 'ab'))).toBe(true);
    writeFileSync(join(wt, '.git'), `gitdir: ${join(common, 'worktrees', 'a')}\n${'\n'.repeat(64 * 1024)}`);
    const cred = await svc.forCall(ownerTurn(id));
    expect(await allows(cred, 'write', join(common, 'objects', 'ab'))).toBe(false);
    await expectDotGitFileGuarded(cred, join(wt, '.git'));
  });

  it('gitdir 经过成环的链接：签发按时返回，环上的链接换不掉，.git 文件本身照样要问', async () => {
    const { sm, svc } = await start();
    const proj = dir(join(dirs.base, 'code', 'loop'));
    symlinkSync('loop-b', join(proj, 'loop-a'));
    symlinkSync('loop-a', join(proj, 'loop-b'));
    writeFileSync(join(proj, '.git'), `gitdir: ${join(proj, 'loop-a', 'x')}\n`);
    const cred = await within(svc.forCall(ownerTurn(await projectSession(sm, proj))), 2000);
    await expectDotGitFileGuarded(cred, join(proj, '.git'));
    await expectLinksHeld(cred, [join(proj, 'loop-a'), join(proj, 'loop-b')]);
  });

  it('.git 文件指向的地方不像 git 目录、写法不对或读不到时都不算可写；.git 文件本身照样要问，指得到的地方按它补上拦，取不到真实路径的按写法拦（去掉「git 仓库的钩子与配置」也一样）', async () => {
    const { sm, svc } = await start(withoutGitCategory());
    const fake = dir(join(dirs.user, '.aws'));
    const loose = dir(join(dirs.base, 'loose'));
    const project = async (name: string, content: string, unreadable = false) => {
      const proj = dir(join(dirs.base, 'code', name));
      writeFileSync(join(proj, '.git'), content);
      if (unreadable) chmodSync(join(proj, '.git'), 0);
      return { dotGit: join(proj, '.git'), cred: await svc.forCall(ownerTurn(await projectSession(sm, proj))) };
    };
    const aws = await project('aws', `gitdir: ${fake}\n`);
    expect(await allows(aws.cred, 'write', join(fake, 'credentials'))).toBe(false);
    const pointing = await project('pointing', `gitdir: ${loose}\n`);
    expect(await allows(pointing.cred, 'write', join(loose, 'objects', 'ab')), '不像 git 目录的不算可写').toBe(false);
    await expectGitGuarded(pointing.cred, loose);
    for (const { dotGit, cred } of [
      aws,
      pointing,
      await project('garbled', 'not a gitdir line\n'),
      await project('locked', `gitdir: ${loose}\n`, true),
    ])
      await expectDotGitFileGuarded(cred, dotGit);
    const shut = dir(join(dirs.base, 'shut'));
    chmodSync(shut, 0);
    try {
      const behind = await project('behind', `gitdir: ${join(shut, 'admin')}\n`);
      const hook = join(shut, 'admin', 'hooks', 'pre-commit');
      expect(
        behind.cred.sandboxPolicy().writeDeny.some(rule => matchesRule(rule, hook, process.platform)),
        '取不到真实路径的按写法拦',
      ).toBe(true);
      await expectDotGitFileGuarded(behind.cred, behind.dotGit);
    } finally {
      chmodSync(shut, 0o700);
    }
  });

  it('.git 是符号链接时不算，也不往上找外层仓库；.git 文件读不到时照常签发', async () => {
    const { sm, svc } = await start();
    const outer = join(dirs.base, 'code');
    const real = join(dirs.base, 'gitdirs', 'proj');
    const proj = join(outer, 'proj');
    for (const dir of [join(outer, '.git', 'objects'), join(real, 'objects'), proj])
      mkdirSync(dir, { recursive: true });
    writeFileSync(join(outer, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(real, 'HEAD'), 'ref: refs/heads/main\n');
    symlinkSync(real, join(proj, '.git'));
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, proj)));
    expect(await allows(cred, 'write', join(real, 'objects', 'ab')), '链接指向的 git 目录').toBe(false);
    expect(await allows(cred, 'write', join(outer, '.git', 'objects', 'ab')), '外层仓库').toBe(false);
    expect(cred.sandboxPolicy().write, '沙箱的可写根').not.toContain(join(proj, '.git'));

    const locked = join(dirs.base, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, '.git'), `gitdir: ${real}\n`);
    chmodSync(join(locked, '.git'), 0);
    await expect(svc.forCall(ownerTurn(await projectSession(sm, locked)))).resolves.toMatchObject({
      exec: 'sandbox',
      home: locked,
    });
  });

  it('档位缺省是工作区档、越界要问', async () => {
    const { svc, webui } = await start();
    const outside = write(join(dirs.user, 'elsewhere', 'x'));
    const cred = await svc.forCall(ownerTurn(webui));
    expect(cred.exec).toBe('sandbox');
    expect(await verdict(cred, outside)).toContain('要 owner 批准');
  });
});

describe('子代理', () => {
  /**
   * 父会话的一轮派出子代理：发出 source 为 subtask、发言者记作父会话、带着派它的那一轮的任务消息；
   * 返回 agent 由这条消息拼出的子代理回合
   */
  const dispatch = async (
    host: Awaited<ReturnType<typeof start>>['host'],
    child: string,
    parent: string,
    from: Pick<IncomingMessage, 'fromTurn'>,
  ): Promise<OriginTurn> => {
    const message: IncomingMessage = {
      content: '<任务>',
      sessionId: child,
      platform: 'webui',
      userId: `parent:${parent}`,
      source: 'subtask',
      ...from,
    };
    await host.events.use.emit('inbound:message', message);
    return originTurnOf([message]);
  };
  /** owner 在 WebUI 亲手那一轮 */
  const OWNER_HAND: FromTurn = { platform: 'webui', userId: 'console', people: [OWNER_TURN] };

  it('子会话与父会话同一个主目录，写自己的临时区；子会话里转后台的调用的续做一样', async () => {
    const { host, paths, sm, svc, webui } = await start();
    const child = (await sm.createChildSession(webui, {})).id;
    const turn = await dispatch(host, child, webui, { fromTurn: OWNER_HAND });

    const issued = await svc.forCall(turn);
    expect(issued).toMatchObject({ exec: 'sandbox', home: paths.workspace });
    expect(await allows(issued, 'write', join(sessionTmpIn(dirs.data, child), 'x'))).toBe(true);
    const note = join(paths.workspace, 'a.md');
    expect(await allows(issued, 'write', note)).toBe(true);

    const resumed: OriginTurn = {
      sessionId: child,
      platform: 'webui',
      userId: `parent:${webui}`,
      people: [OWNER_TURN],
      inbound: {
        source: 'bg:bg_1',
        fromTurn: {
          platform: 'webui',
          userId: `parent:${webui}`,
          people: [OWNER_TURN],
          source: 'subtask',
          fromTurn: OWNER_HAND,
        },
      },
    };
    expect((await svc.forCall(resumed)).exec).toBe('sandbox');
  });
});

describe('清单按真实路径', () => {
  it('安装集经符号链接给出时按它指向的目录；经链接装进来的安装集外的包也归本应用的程序', async () => {
    const ext = join(dirs.base, 'ext', 'zz-linked');
    mkdirSync(ext, { recursive: true });
    symlinkSync(ext, join(dirs.app, 'node_modules', 'zz-linked'));
    mkdirSync(join(dirs.app, 'node_modules', '@zz'), { recursive: true });
    mkdirSync(join(dirs.app, 'packages', 'inside'), { recursive: true });
    symlinkSync(join(dirs.app, 'packages', 'inside'), join(dirs.app, 'node_modules', '@zz', 'inside'));
    // 坏掉的作用域链接与同名的文件：跳过，不让插件启动失败
    symlinkSync(join(dirs.base, 'gone'), join(dirs.app, 'node_modules', '@zz-broken'));
    writeFileSync(join(dirs.app, 'node_modules', '@zz-file'), '');
    // 源码形态下 packages/ 里链接到安装集以外的包：与安装集里的包一样，构建产物与依赖归本应用的程序
    const linkedPkg = join(dirs.base, 'ext', 'zz-pkg');
    mkdirSync(linkedPkg, { recursive: true });
    symlinkSync(linkedPkg, join(dirs.app, 'packages', 'zz-pkg'));
    const appLink = join(dirs.base, 'app-link');
    symlinkSync(dirs.app, appLink);
    const { svc, webui } = await start({ appPath: appLink });
    const cred = await svc.forCall(ownerTurn(webui));
    for (const path of [
      join(dirs.app, 'node_modules', 'x', 'index.js'),
      join(dirs.app, 'packages', 'inside', 'dist', 'index.js'),
      join(ext, 'index.js'),
      join(linkedPkg, 'dist', 'index.js'),
      join(linkedPkg, 'node_modules', 'x', 'index.js'),
    ]) {
      expect(await verdict(cred, write(path)), path).toContain(GUARD_WRITE);
    }
    for (const path of [join(dirs.app, 'packages', 'inside', 'src', 'index.ts'), join(linkedPkg, 'src', 'index.ts')]) {
      expect(await verdict(cred, write(path)), `源码不在内：${path}`).not.toContain(GUARD_WRITE);
    }
  });

  it('安装集往上各级目录的 node_modules 也归本应用的程序，此刻不在的也算：依赖没装进安装集时，加载器按 Node 的规则往上找', async () => {
    const appLink = join(dir(join(dirs.base, 'links')), 'app-link');
    symlinkSync(dirs.app, appLink);
    const { svc, webui } = await start({ appPath: appLink });
    const cred = await svc.forCall(ownerTurn(webui));
    for (const path of [
      join(dirs.base, 'node_modules', 'zz-plugin', 'index.js'),
      join(dirname(dirs.base), 'node_modules', '@zz', 'plugin', 'index.js'),
      join('/', 'node_modules', 'zz-plugin', 'index.js'),
    ]) {
      expect(await verdict(cred, write(path)), path).toContain(GUARD_WRITE);
    }
    // 只认安装集真实路径往上的各级：旁边目录里的、链接所在目录里的不是加载器会找的地方
    for (const path of [
      join(dirs.base, 'zz-other', 'node_modules', 'x', 'index.js'),
      join(dirs.base, 'links', 'node_modules', 'x', 'index.js'),
    ]) {
      expect(await verdict(cred, write(path)), path).not.toContain(GUARD_WRITE);
    }
  });

  /** owner 在 WebUI 会话里的一轮签发的凭据 */
  async function ownerCredential(started: Awaited<ReturnType<typeof start>>) {
    return started.svc.forCall(ownerTurn(started.webui));
  }

  /** 启动实例时守护进程的入口（插件激活时按 process.argv[1] 取） */
  async function startWithEntry(entry: string, opts: Parameters<typeof startReach>[1] = {}) {
    const saved = process.argv[1];
    process.argv[1] = entry;
    try {
      return await start(opts);
    } finally {
      process.argv[1] = saved;
    }
  }

  describe('以具体路径为根的规则，路径上有符号链接时按真实路径另加一份', () => {
    const dotfiles = () => join(dirs.base, 'dotfiles');
    /** 在 dotfiles 仓库里放好文件，再从 at 链接过去 */
    const linkFromDotfiles = (name: string, at: string, dir = false) => {
      const real = join(dotfiles(), name);
      mkdirSync(dir ? real : dotfiles(), { recursive: true });
      if (!dir) writeFileSync(real, '');
      symlinkSync(real, at);
      return real;
    };

    it('读写都要批：数据目录里的 secrets.yaml、链接出去的 ~/.ssh，读真实路径照样要问', async () => {
      const secrets = linkFromDotfiles('secrets.yaml', join(dirs.data, 'secrets.yaml'));
      const ssh = linkFromDotfiles('ssh', join(dirs.user, '.ssh'), true);
      const { svc, webui } = await start();
      const cred = await svc.forCall(ownerTurn(webui));
      for (const path of [secrets, join(ssh, 'id_ed25519')]) {
        expect(await verdict(cred, read(path)), path).toContain(GUARD_READ_WRITE);
      }
    });

    it('读写都要批：根还不存在、它的上级是链接（~/.config 链接出去、还没有 gh），之后在链接指向处建出来的照样要问', async () => {
      const config = linkFromDotfiles('config', join(dirs.user, '.config'), true);
      const { svc, webui } = await start();
      const hosts = join(config, 'gh', 'hosts.yml');
      mkdirSync(join(config, 'gh'));
      writeFileSync(hosts, '');
      expect(await verdict(await svc.forCall(ownerTurn(webui)), read(hosts))).toContain(GUARD_READ_WRITE);
    });

    it('写 secrets.yaml 与主配置的真实路径照样要问', async () => {
      const secrets = linkFromDotfiles('secrets.yaml', join(dirs.data, 'secrets.yaml'));
      const config = linkFromDotfiles('aalis.config.yaml', join(dirs.data, 'aalis.config.yaml'));
      const cred = await ownerCredential(await start());
      expect(await verdict(cred, write(secrets))).toContain(GUARD_READ_WRITE);
      expect(await verdict(cred, write(config))).toContain(GUARD_WRITE);
    });

    it('只有写要批：工作区档在 dotfiles 仓库里写 ~/.zshrc 与 ~/.gitconfig 链接到的文件要问', async () => {
      const zshrc = linkFromDotfiles('zshrc', join(dirs.user, '.zshrc'));
      const gitconfig = linkFromDotfiles('gitconfig', join(dirs.user, '.gitconfig'));
      const { sm, svc } = await start();
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, dotfiles())));
      expect(await verdict(cred, write(join(dotfiles(), 'README.md')))).toBe('allow');
      for (const path of [zshrc, gitconfig]) {
        expect(await verdict(cred, write(path)), path).toContain(GUARD_WRITE);
      }
    });

    it('途经的链接同样不许换掉：~/.npmrc 先指到项目里的一个链接，再到文件；这个链接旁边的照写', async () => {
      const project = join(dirs.base, 'dotfiles');
      const mid = join(project, 'mid');
      mkdirSync(project);
      linkFromDotfiles('npmconfig', mid);
      symlinkSync(mid, join(dirs.user, '.npmrc'));
      const { sm, svc } = await start();
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, project)));
      expect(await verdict(cred, replace(mid))).toContain(GUARD_WRITE);
      expect(await verdict(cred, replace(join(project, 'mid2')))).toBe('allow');
      const denied = (path: string) =>
        cred.sandboxPolicy().writeDeny.some(rule => matchesRule(rule, path, process.platform));
      expect([mid, join(mid, 'x'), join(project, 'mid2')].map(denied)).toEqual([true, false, false]);
    });

    it('按正则写的规则的例外里以具体路径给的也取真实路径（它不是哪条规则的根时也取）', async () => {
      const real = linkFromDotfiles('kept', join(dirs.user, 'kept-link'), true);
      const lists = {
        platform: process.platform,
        guardReadWrite: [{ pattern: '/zz-kept(/|$)', except: [{ path: join(dirs.user, 'kept-link') }] }],
        guardWrite: [],
      };
      expect(await realRootsOf(lists, { warn() {} })).toEqual({
        real: new Map([[join(dirs.user, 'kept-link'), real]]),
        links: [join(dirs.user, 'kept-link')],
      });
    });

    it('只看某个目录下面的正则规则，那个目录也取真实路径', async () => {
      const real = linkFromDotfiles('kept', join(dirs.user, 'kept-link'), true);
      const lists = {
        platform: process.platform,
        guardReadWrite: [],
        guardWrite: [{ under: join(dirs.user, 'kept-link'), rest: '^$' }],
      };
      expect(await realRootsOf(lists, { warn() {} })).toEqual({
        real: new Map([[join(dirs.user, 'kept-link'), real]]),
        links: [join(dirs.user, 'kept-link')],
      });
    });

    it('项目设置：数据目录经符号链接给出时，默认工作区里项目自己的 .aalis/ 按写法、按真实路径都算', async () => {
      const real = dirs.data;
      dirs.data = join(dirs.base, 'data-link');
      symlinkSync(real, dirs.data);
      const { svc, webui } = await start();
      const { writeDeny } = (await svc.forCall(ownerTurn(webui))).sandboxPolicy();
      const denied = (path: string) => writeDeny.some(rule => matchesRule(rule, path, process.platform));
      for (const data of [dirs.data, real]) {
        expect(denied(join(data, 'workspace', 'repo', '.aalis', 'settings.json')), data).toBe(true);
      }
      // 默认工作区是存储给的真实路径，判定与沙箱都按真实路径比
      expect(denied(join(real, 'workspace', 'repo', 'a.md'))).toBe(false);
    });

    it('取不到真实路径（链接成环）的根记 warn，照常激活；根不存在、上级是个文件的不记', async () => {
      symlinkSync('.zshrc', join(dirs.user, '.zshrc'));
      writeFileSync(join(dirs.user, '.config'), '');
      const warns: string[] = [];
      const logger: Logger = {
        debug() {},
        info() {},
        warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
        error() {},
        child: () => logger,
      };
      const { svc, webui } = await start({ logger });
      expect((await svc.forCall(ownerTurn(webui))).exec).toBe('sandbox');
      expect(warns.filter(w => w.includes('只按写法拦'))).toEqual([expect.stringContaining(join(dirs.user, '.zshrc'))]);
    });
  });

  describe('项目里受保护的自己是链接：指到的地方照样保护', () => {
    const project = () => join(dirs.base, 'proj');
    const at = (...names: string[]) => join(project(), ...names);
    const put = (...names: string[]) => {
      mkdirSync(join(at(...names), '..'), { recursive: true });
      writeFileSync(at(...names), '');
    };
    /** 从项目里的 from 链接到 to（相对 from 所在的目录写） */
    const link = (from: string, to: string) => {
      mkdirSync(join(at(from), '..'), { recursive: true });
      symlinkSync(to, at(from));
    };
    async function open(reach: Record<string, unknown> = {}) {
      const { sm, svc } = await start({ reach });
      const session = await projectSession(sm, project());
      const credential = () => svc.forCall(ownerTurn(session));
      const place = sm.placeOf(session);
      const enter = (...names: string[]) => sm.setCurrentDir(session, at(...names));
      return {
        svc,
        place,
        credential,
        enter,
        said: async (request: ReachRequest) => verdict(await credential(), request),
      };
    }
    beforeEach(() => mkdirSync(project()));

    it('文件与目录都算：写只有写要批的、读写读写都要批的要问，沙箱策略同样；旁边的照旧', async () => {
      for (const names of [
        ['CLAUDE.md'],
        ['config', 'prod'],
        ['config', 'dev'],
        ['editor', 'x'],
        ['scripts', 'check.sh'],
      ])
        put(...names);
      link('AGENTS.md', 'CLAUDE.md');
      link('.env', 'config/prod');
      link('.vscode', 'editor');
      link('.husky/pre-commit', '../scripts/check.sh');
      const { credential, said } = await open();
      const guarded = [at('CLAUDE.md'), at('editor', 'tasks.json'), at('scripts', 'check.sh')];
      for (const path of guarded) expect(await said(write(path)), path).toContain(GUARD_WRITE);
      for (const ask of [read, write]) expect(await said(ask(at('config', 'prod')))).toContain(GUARD_READ_WRITE);
      const free = [at('config', 'dev'), at('scripts', 'other.sh'), at('README.md')];
      for (const path of free) expect(await said(write(path)), path).toBe('allow');
      // 装着指到的文件的目录整个挪走，它就到了认不出的地方
      expect(await said(replace(at('config')))).toContain(GUARD_READ_WRITE);
      const { readDeny, writeDeny } = (await credential()).sandboxPolicy();
      const hit = (rules: typeof readDeny) => (path: string) =>
        rules.some(rule => matchesRule(rule, path, process.platform));
      expect([...guarded, at('config', 'prod')].map(hit(writeDeny))).toEqual([true, true, true, true]);
      expect([at('config', 'prod'), ...guarded].map(hit(readDeny))).toEqual([true, false, false, false]);
      expect(free.map(hit(writeDeny))).toEqual([false, false, false]);
    });

    it('隔着另一个链接的：中间那个换掉也要问', async () => {
      put('CLAUDE.md');
      link('AGENTS.md', 'mid');
      link('mid', 'CLAUDE.md');
      const { said } = await open();
      expect(await said(replace(at('mid')))).toContain(GUARD_WRITE);
      expect(await said(write(at('CLAUDE.md')))).toContain(GUARD_WRITE);
    });

    it('写法里进了一个目录又退出来的（tools/../CLAUDE.md）：那个目录换掉也要问，里面照写', async () => {
      put('CLAUDE.md');
      put('tools', 'x');
      link('AGENTS.md', 'tools/../CLAUDE.md');
      const { said } = await open();
      expect(await said(write(at('CLAUDE.md')))).toContain(GUARD_WRITE);
      expect(await said(replace(at('tools')))).toContain(GUARD_WRITE);
      expect(await said(write(at('tools', 'x')))).toBe('allow');
    });

    it('从项目往下到会话当前目录的各层里的也算，别的子目录里的不算；换了当前目录、改了链接，下一次调用就跟着变', async () => {
      link('packages/a/.env', '../../config/a');
      link('packages/a/src/AGENTS.md', '../README.md');
      link('packages/b/.env', '../../config/b');
      const { said, enter } = await open();
      const asked = async () => {
        const found: string[] = [];
        for (const names of [
          ['config', 'a'],
          ['packages', 'a', 'README.md'],
          ['config', 'b'],
          ['config', 'now'],
        ])
          if ((await said(write(at(...names)))) !== 'allow') found.push(names.join('/'));
        return found;
      };
      expect(await asked()).toEqual([]);
      await enter('packages', 'a', 'src');
      expect(await asked()).toEqual(['config/a', 'packages/a/README.md']);
      await enter('packages', 'b');
      expect(await asked()).toEqual(['config/b']);
      rmSync(at('packages', 'b', '.env'));
      link('packages/b/.env', '../../config/now');
      expect(await asked()).toEqual(['config/now']);
    });

    it('.git 是链接的：指到的 git 目录里钩子、配置要问，别的照写', async () => {
      put('store', 'HEAD');
      put('store', 'objects', 'x');
      link('sub/.git', '../store');
      const { said, enter } = await open();
      await enter('sub');
      expect(await said(write(at('store', 'hooks', 'pre-commit')))).toContain(GUARD_WRITE);
      expect(await said(write(at('store', 'objects', 'y')))).toBe('allow');
    });

    it.each<[string, () => string, Record<string, unknown>]>([
      [
        '分开放在项目里、不叫 .git 的',
        () => {
          writeFileSync(at('.git'), 'gitdir: store\n');
          return at('store');
        },
        {},
      ],
      ['配置里去掉了「git 仓库的钩子与配置」的', () => at('.git'), { guardWrite: ['@project-config'] }],
      ['会话开在仓库的子目录里、在会话的目录外的', () => join(dirs.base, '.git'), {}],
    ])('会话所在仓库的 git 目录，%s：里面的钩子是链接时，指到的脚本同样要问', async (_, make, reach) => {
      const store = make();
      mkdirSync(join(store, 'objects'), { recursive: true });
      mkdirSync(join(store, 'hooks'));
      writeFileSync(join(store, 'HEAD'), '');
      put('scripts', 'check.sh');
      symlinkSync(relative(join(store, 'hooks'), at('scripts', 'check.sh')), join(store, 'hooks', 'pre-commit'));
      const { said } = await open(reach);
      expect(await said(write(at('scripts', 'check.sh')))).toContain(GUARD_WRITE);
      expect(await said(write(at('scripts', 'other.sh')))).toBe('allow');
    });

    it('装着几处要批的目录（.vscode、.claude 这几个）是链接的：指到的目录里只有这几处要问，那里自己是另一种这样的目录时也算', async () => {
      for (const names of [
        ['shared', 'x'],
        ['.cursor', 'x'],
      ])
        put(...names);
      link('.claude', 'shared');
      link('.codex', '.cursor');
      const { said } = await open();
      for (const path of [at('shared', 'settings.json'), at('.cursor', 'config.toml'), at('.cursor', 'hooks', 'a')])
        expect(await said(write(path)), path).toContain(GUARD_WRITE);
      expect(await said(replace(at('shared')))).toContain(GUARD_WRITE);
      for (const path of [at('shared', 'skills', 'a.md'), at('.cursor', 'a.md')])
        expect(await said(write(path)), path).toBe('allow');
    });

    it('指到的目录里，受保护的那一份自己又是链接的，接着算', async () => {
      put('scripts', 'check.sh');
      put('base.json');
      link('hooks/pre-commit', '../scripts/check.sh');
      link('.husky', 'hooks');
      link('shared/settings.json', '../base.json');
      link('.claude', 'shared');
      const { said } = await open();
      for (const path of [at('scripts', 'check.sh'), at('base.json')])
        expect(await said(write(path)), path).toContain(GUARD_WRITE);
    });

    it('两个链接指到同一个目录：里面的按两种算法都算；指到会话的目录外的，整个目录算，里面的链接再指到哪不管', async () => {
      put('scripts', 'check.sh');
      const team = join(dirs.base, 'team-hooks');
      mkdirSync(team);
      symlinkSync(at('scripts', 'check.sh'), join(team, 'pre-commit'));
      link('.husky', '../team-hooks');
      link('.claude', 'agents');
      link('.codex', 'agents');
      link('agents/settings.json', '../claude.json');
      link('agents/hooks.json', '../codex.json');
      const { said } = await open();
      for (const path of [join(team, 'other'), at('claude.json'), at('codex.json')])
        expect(await said(write(path)), path).toContain(GUARD_WRITE);
      expect(await said(write(at('scripts', 'check.sh')))).toBe('allow');
    });

    it('指到会话的目录外：照样算；指到设备的不算；读写都要批的目录里的不算（名叫 .env 的虚拟环境里指到系统 python 的）', async () => {
      const outside = (name: string) => {
        writeFileSync(join(dirs.base, name), '');
        return join(dirs.base, name);
      };
      const [prod, python, hook] = ['prod', 'python3', 'hook'].map(outside);
      link('.env', prod);
      link('.env.local', '/dev/null');
      link('.env.venv/bin/python3', python);
      link('.husky/pre-commit', '../mid');
      link('mid', hook);
      const { said } = await open();
      expect(await said(read(prod))).toContain(GUARD_READ_WRITE);
      expect(await said(write(hook))).toContain(GUARD_WRITE);
      for (const path of ['/dev/null', python]) expect(await said(read(path)), path).toBe('allow');
      // 途经的在项目里：换掉它，钩子就换了
      expect(await said(replace(at('mid')))).toContain(GUARD_WRITE);
    });

    it('绕成圈的、指到不存在的地方的：别的照旧，不存在的建出来要问', async () => {
      link('.env', '.env');
      link('AGENTS.md', 'docs/later.md');
      const { said } = await open();
      expect(await said(write(at('README.md')))).toBe('allow');
      expect(await said(write(at('docs', 'later.md')))).toContain(GUARD_WRITE);
    });

    it('自己加的正则管这种目录整个的，指到的目录也整个算', async () => {
      put('shared', 'x');
      link('.claude', 'shared');
      const { said } = await open({ guardWrite: ['@project-config', '\\.claude(/|$)'] });
      expect(await said(write(at('shared', 'a.md')))).toContain(GUARD_WRITE);
    });

    it('指到会话的目录自己或它的上级：整个算的不算，只有里面几处的照算，那几处自己又是链接的接着算；指到的本来就同样受保护的不多拦装着它的目录', async () => {
      put('conf', '.env.shared');
      link('.husky', '.');
      link('.aalis', '..');
      link('.claude', '.');
      link('settings.json', 'conf/claude.json');
      link('.env', 'conf/.env.shared');
      const { said } = await open();
      expect(await said(write(at('README.md')))).toBe('allow');
      for (const path of [at('settings.json'), at('conf', 'claude.json')])
        expect(await said(write(path)), path).toContain(GUARD_WRITE);
      rmSync(at('settings.json'));
      expect(await said(replace(at('conf')))).toBe('allow');
    });

    it('附加目录里的同样算，加上之后当场认得出；当前目录在它里面的，往下的各层也算', async () => {
      const extra = join(dirs.base, 'extra');
      mkdirSync(join(extra, 'conf'), { recursive: true });
      writeFileSync(join(extra, 'conf', 'prod'), '');
      symlinkSync('conf/prod', join(extra, '.env'));
      symlinkSync('dev', join(extra, 'conf', '.env'));
      const { said, svc, place, enter } = await open();
      expect(await said(write(at('README.md')))).toBe('allow');
      expect(await svc.addDir(place, extra)).toEqual({ path: extra });
      expect(await said(read(join(extra, 'conf', 'prod')))).toContain(GUARD_READ_WRITE);
      expect(await said(write(join(extra, 'conf', 'dev')))).toBe('allow');
      await enter('..', 'extra', 'conf');
      expect(await said(read(join(extra, 'conf', 'dev')))).toContain(GUARD_READ_WRITE);
    });
  });

  describe('守护进程的入口与安装集的 package.json', () => {
    it('npm 形态（create-aalis 生成的项目，数据目录在安装集里）：两个都归本应用的程序', async () => {
      const entry = join(dirs.app, 'index.mjs');
      writeFileSync(entry, '');
      writeFileSync(join(dirs.app, 'package.json'), '{}');
      dirs.data = join(dirs.app, 'data');
      mkdirSync(dirs.data);
      const cred = await ownerCredential(await startWithEntry(entry));
      for (const path of [entry, join(dirs.app, 'package.json')]) {
        expect(await verdict(cred, write(path)), path).toContain(GUARD_WRITE);
      }
    });

    it('源码形态（安装集下有 packages/）照旧：入口与 package.json 是在改的源码', async () => {
      const entry = join(dirs.app, 'src', 'index.ts');
      mkdirSync(join(dirs.app, 'src'));
      mkdirSync(join(dirs.app, 'packages'));
      writeFileSync(entry, '');
      writeFileSync(join(dirs.app, 'package.json'), '{}');
      const cred = await ownerCredential(await startWithEntry(entry));
      for (const path of [entry, join(dirs.app, 'package.json')]) {
        expect(await verdict(cred, write(path)), path).not.toContain(GUARD_WRITE);
      }
    });
  });
});

describe('本会话临时区', () => {
  const tmpOf = (id: string) => sessionTmpIn(dirs.data, id);

  it('目录名是会话 id 的十六进制：大小写不敏感的文件系统上，两个会话的临时区不会落到同一个目录', () => {
    const tmp = join(dirs.data, 'tmp');
    // 这两个 id 的 base64url 只差大小写
    expect(sessionTmpOf(tmp, 'tg:private:aaa').toLowerCase()).not.toBe(
      sessionTmpOf(tmp, 'tg:private:Gaa').toLowerCase(),
    );
  });

  it('有本地效果时建好（0700），没有本地效果不建；删会话时删，没建过的不算删不掉', async () => {
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { app, sm, svc, webui } = await start({
      logger,
      stored: {
        'zz-orphan': {
          id: 'zz-orphan',
          parentId: 'zz-gone',
          children: [],
          status: 'waiting',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
    await svc.forCall(ownerTurn('zz-orphan'));
    expect(existsSync(tmpOf('zz-orphan'))).toBe(false);

    await svc.forCall(ownerTurn(webui));
    expect(statSync(tmpOf(webui)).mode & 0o777).toBe(0o700);
    writeFileSync(join(tmpOf(webui), 'scratch.txt'), 'x');
    await sm.deleteSession(webui);
    // 删临时区在后台跑
    await vi.waitFor(() => expect(existsSync(tmpOf(webui))).toBe(false));
    await sm.deleteSession('zz-orphan');
    // 停下时等在删的临时区删完
    await app.stop();
    expect(warns.filter(warn => warn.includes('临时区'))).toEqual([]);
  });

  it('取消登记工作区：它下面的会话树的临时区随后删掉，项目文件夹原样在', async () => {
    const { sm, svc } = await start();
    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(proj, { recursive: true });
    const project = await projectSession(sm, proj);
    const child = (await sm.createChildSession(project, {})).id;
    for (const id of [project, child]) await svc.forCall(ownerTurn(id));
    for (const id of [project, child]) expect(existsSync(tmpOf(id)), id).toBe(true);

    await sm.removeWorkspace(sm.listWorkspaces().find(w => w.root === proj)!.id);
    await vi.waitFor(() => {
      for (const id of [project, child]) expect(existsSync(tmpOf(id)), id).toBe(false);
    });
    expect(existsSync(proj)).toBe(true);
  });

  it('启动时清扫：7 天没改动、会话不在运行（含会话表里查不到）的删；在运行的与最近改过的留着', async () => {
    const record = (id: string, status: string) => ({
      id,
      name: id,
      children: [],
      status,
      config: {},
      createdAt: 0,
      updatedAt: 0,
      createdFrom: 'webui',
    });
    const stored = {
      'session-stale': record('session-stale', 'completed'),
      'session-running': record('session-running', 'active'),
      'session-fresh': record('session-fresh', 'completed'),
      'session-deep': record('session-deep', 'completed'),
    };
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const make = (id: string, recent?: string) => {
      const dir = tmpOf(id);
      mkdirSync(join(dir, 'sub'), { recursive: true });
      writeFileSync(join(dir, 'sub', 'a.txt'), 'x');
      for (const p of [join(dir, 'sub', 'a.txt'), join(dir, 'sub'), dir]) utimesSync(p, old, old);
      if (recent) writeFileSync(join(dir, recent), 'y');
    };
    make('session-gone');
    // 会话表里查不到但最近改过：会话表读不出（记忆后端暂时连不上）时表是空的，不能据此删
    make('session-unknown-fresh', 'new.txt');
    make('session-stale');
    make('session-running');
    make('session-fresh', 'new.txt');
    make('session-deep');
    writeFileSync(join(tmpOf('session-deep'), 'sub', 'b.txt'), 'z');
    utimesSync(join(tmpOf('session-deep'), 'sub'), old, old);
    utimesSync(tmpOf('session-deep'), old, old);
    // 不是会话 id 的编码（大写的十六进制解得出来，往回编码却对不上）：再旧也不动
    const strays = ['not hex!', Buffer.from('session-other').toString('hex').toUpperCase()];
    for (const name of strays) {
      mkdirSync(join(dirs.data, 'tmp', 'sessions', name), { recursive: true });
      utimesSync(join(dirs.data, 'tmp', 'sessions', name), old, old);
    }

    // 清扫在后台跑，停下时不再往下扫：等这一轮扫完（删掉了的时候记一条 debug）再停
    const debugs: string[] = [];
    const logger: Logger = {
      debug: (...args: unknown[]) => void debugs.push(args.map(String).join(' ')),
      info() {},
      warn() {},
      error() {},
      child: () => logger,
    };
    const { app } = await start({ stored, logger });
    await vi.waitFor(() => expect(debugs).toContain('清掉 2 个会话的临时区'));
    await app.stop();
    expect(existsSync(tmpOf('session-gone')), '会话表里没有、7 天没改动').toBe(false);
    expect(existsSync(tmpOf('session-unknown-fresh')), '会话表里没有、最近改过').toBe(true);
    expect(existsSync(tmpOf('session-stale')), '7 天没改动').toBe(false);
    expect(existsSync(tmpOf('session-running')), '会话在运行').toBe(true);
    expect(existsSync(tmpOf('session-fresh')), '最近改过').toBe(true);
    expect(existsSync(tmpOf('session-deep')), '深层文件最近改过').toBe(true);
    for (const name of strays) {
      expect(existsSync(join(dirs.data, 'tmp', 'sessions', name)), `不是会话临时区的目录不动：${name}`).toBe(true);
    }
  });

  it('清扫删得掉按相对路径建出、合起来超过路径长度上限的目录树；上限以外那一截量不到修改时间，按没改过算', async () => {
    const stored = {
      'session-deep-tree': {
        id: 'session-deep-tree',
        name: 'session-deep-tree',
        children: [],
        status: 'completed',
        config: {},
        createdAt: 0,
        updatedAt: 0,
        createdFrom: 'webui',
      },
    };
    const dir = tmpOf('session-deep-tree');
    const segment = 'a'.repeat(20);
    mkdirSync(dir, { recursive: true });
    // 60 层每层 20 个字符，合计超过 macOS 的 1024：最深处的文件是新的，各层目录改成 8 天前（按相对路径改）
    execFileSync('/bin/sh', [
      '-c',
      `cd '${dir}' && i=0; while [ $i -lt 60 ]; do mkdir ${segment} && cd ${segment} || exit 1; i=$((i+1)); done; echo x > leaf; while [ $i -gt 0 ]; do cd .. && touch -t 202001010000 ${segment}; i=$((i-1)); done`,
    ]);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    // 每段 30 层、每层 20 个字符，从最深的一段起接到上一段下面，合计超过这个系统的上限（macOS 1024，Linux 4096）：最深处的文件是
    // 新的，各层目录改成 8 天前
    let below: string | undefined;
    for (let piece = 0; piece < (process.platform === 'linux' ? 7 : 2); piece++) {
      const top = join(dirs.base, `piece${piece}`);
      const deepest = join(top, ...new Array<string>(29).fill(segment));
      mkdirSync(deepest, { recursive: true });
      if (below) renameSync(below, join(deepest, segment));
      else writeFileSync(join(deepest, 'leaf'), 'x');
      for (let at = deepest; at !== dirs.base; at = dirname(at)) utimesSync(at, old, old);
      below = top;
    }
    mkdirSync(dir, { recursive: true });
    renameSync(below as string, join(dir, segment));
    utimesSync(dir, old, old);
    const debugs: string[] = [];
    const logger: Logger = {
      debug: (...args: unknown[]) => void debugs.push(args.map(String).join(' ')),
      info() {},
      warn() {},
      error() {},
      child: () => logger,
    };
    try {
      const { app } = await start({ stored, logger });
      await vi.waitFor(() => expect(debugs).toContain('清掉 1 个会话的临时区'));
      await app.stop();
    } finally {
      const middle = join(dir, ...new Array<string>(30).fill(segment));
      if (existsSync(middle)) renameSync(middle, join(dir, 'cut'));
    }
    expect(existsSync(dir)).toBe(false);
  });

  describe('清扫与并发', () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const stale = (id: string) => {
      mkdirSync(join(tmpOf(id), 'sub'), { recursive: true });
      writeFileSync(join(tmpOf(id), 'sub', 'a.txt'), 'x');
      for (const p of [join(tmpOf(id), 'sub', 'a.txt'), join(tmpOf(id), 'sub'), tmpOf(id)]) utimesSync(p, old, old);
    };
    const session = (status: string) => ({ status }) as SessionInfo;
    const warns: string[] = [];
    const logger = { warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')) };
    const remove = (id: string) => rm(tmpOf(id), { recursive: true, force: true });
    const sweep = (sessionOf: (id: string) => SessionInfo | undefined) =>
      sweepSessionTmp(join(dirs.data, 'tmp'), sessionOf, remove, Date.now(), logger, new AbortController().signal);
    beforeEach(() => {
      warns.length = 0;
    });

    it.runIf(process.platform === 'linux')('里面有名字不是 UTF-8 的旧文件：照样清掉', async () => {
      stale('session-odd');
      const file = Buffer.concat([Buffer.from(`${tmpOf('session-odd')}/sub/`), Buffer.from([0xce, 0xc4])]);
      writeFileSync(file, 'x');
      for (const p of [file, join(tmpOf('session-odd'), 'sub')]) utimesSync(p, old, old);
      await expect(sweep(() => session('completed'))).resolves.toEqual(['session-odd']);
    });

    it('遍历时临时区被别处删掉：跳过它，别的照常清扫', async () => {
      stale('session-vanish');
      stale('session-stale');
      const sessionOf = (id: string) => {
        if (id === 'session-vanish') rmSync(tmpOf(id), { recursive: true });
        return session('completed');
      };
      await expect(sweep(sessionOf)).resolves.toEqual(['session-stale']);
      expect(warns).toEqual([]);
    });

    it('遍历期间会话开了新回合：删之前再查一次，在运行的不删', async () => {
      stale('session-woke');
      let calls = 0;
      const sessionOf = () => session(calls++ === 0 ? 'completed' : 'active');
      await expect(sweep(sessionOf)).resolves.toEqual([]);
      expect(existsSync(tmpOf('session-woke'))).toBe(true);
    });

    it('删不掉的临时区记一条 warn，写明目录；不妨碍别的照常清扫', async () => {
      stale('session-locked');
      stale('session-stale');
      // 只读的子目录：里面的文件删不掉
      const locked = join(tmpOf('session-locked'), 'sub');
      chmodSync(locked, 0o555);
      try {
        await expect(sweep(() => session('completed'))).resolves.toEqual(['session-stale']);
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(tmpOf('session-locked'));
      expect(warns[0]).toContain('EACCES');
    });
  });
});

describe('窗口文件夹', () => {
  it('项目目录被删掉之后，签发凭据不把它建回来', async () => {
    const { sm, svc } = await start();
    const proj = dir(join(dirs.base, 'zz-gone'));
    const id = await projectSession(sm, proj);
    rmSync(proj, { recursive: true });
    expect((await svc.forCall(ownerTurn(id))).home).toBe(proj);
    expect(existsSync(proj)).toBe(false);
  });

  it('建会话、收入站、取主目录都不建窗口文件夹；有本地效果的签发建它，关闭档的签发不建', async () => {
    const { app, paths, sm, svc } = await start();
    const folder = join(paths.places, 'onebot', 'group', '20001');
    const child = (await sm.createChildSession(GROUP, {})).id;
    for (const id of [GROUP, child]) expect(svc.homeOf(sm.placeOf(id)), id).toBe(folder);
    expect(existsSync(folder)).toBe(false);
    const settings = app.bind({ sessionSettings }).sessionSettings.use;
    await settings.update({ sessionId: GROUP }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'off' });
    expect((await svc.forCall(ownerTurn(GROUP))).exec).toBe('none');
    expect(existsSync(folder)).toBe(false);
    expect((await svc.forCall(ownerTurn(child))).exec).toBe('sandbox');
    expect(existsSync(folder)).toBe(true);
  });
});

describe('别的场所的文件夹', () => {
  /** places 下这个 onebot 窗口文件夹里的一个文件 */
  const inWindow = (places: string, type: string, target: string) => join(places, 'onebot', type, target, 'a.md');

  it('读写都要批，本会话所在窗口的除外：同一个群经另一个机器人账号是同一个窗口；网页会话读窗口的文件夹同样要问', async () => {
    const { paths, svc, webui } = await start();
    const group = inWindow(paths.places, 'group', '20001');
    const dm = inWindow(paths.places, 'private', MEMBER);
    for (const id of [GROUP, GROUP_B]) {
      const cred = await svc.forCall(ownerTurn(id));
      expect(await verdict(cred, read(group)), id).toBe('allow');
      expect(await verdict(cred, write(group)), id).toBe('allow');
      expect(await verdict(cred, read(dm)), id).toContain(GUARD_READ_WRITE);
      expect(await verdict(cred, write(dm)), id).toContain(GUARD_READ_WRITE);
    }
    expect(await verdict(await svc.forCall(ownerTurn(webui)), read(group))).toContain(GUARD_READ_WRITE);
  });

  it('沙箱里读写不了别的窗口的文件夹，本窗口的照常', async () => {
    const { paths, svc } = await start();
    const policy = (await svc.forCall(ownerTurn(GROUP))).sandboxPolicy();
    const hits = (rules: readonly PathRule[], path: string) =>
      rules.some(rule => matchesRule(rule, path, process.platform));
    const dm = inWindow(paths.places, 'private', MEMBER);
    const group = inWindow(paths.places, 'group', '20001');
    expect(hits(policy.readDeny, dm)).toBe(true);
    expect(hits(policy.writeDeny, dm)).toBe(true);
    expect(hits(policy.readDeny, group)).toBe(false);
    expect(hits(policy.writeDeny, group)).toBe(false);
  });

  it('放窗口文件夹的目录链接到别处：按真实路径照样要问', async () => {
    const elsewhere = join(dirs.base, 'elsewhere', 'places');
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(dirs.data, 'places'));
    const { svc } = await start();
    const cred = await svc.forCall(ownerTurn(GROUP));
    expect(await verdict(cred, read(inWindow(elsewhere, 'private', MEMBER)))).toContain(GUARD_READ_WRITE);
    expect(await verdict(cred, read(inWindow(elsewhere, 'group', '20001')))).toBe('allow');
  });

  it('配置里去掉「本应用的数据与密钥」的勾，窗口的文件夹不问就能读', async () => {
    const { paths, svc, webui } = await start({ reach: { guardReadWrite: ['@credentials'] } });
    const group = inWindow(paths.places, 'group', '20001');
    expect(await verdict(await svc.forCall(ownerTurn(webui)), read(group))).toBe('allow');
  });
});

describe('沙箱策略', () => {
  it('命令在沙箱里执行时有：可写根含场所的主目录与本会话临时区，工作区档联网只连网络服务的公网代理', async () => {
    const { app, paths, svc, webui } = await start();
    await registerNetwork(app);
    const proxy = new URL(await (await networkFor(app, 'zz-proxy-probe')).publicProxy());
    const policy = (await svc.forCall(ownerTurn(webui))).sandboxPolicy();
    expect(policy.write).toEqual(expect.arrayContaining([paths.workspace, sessionTmpIn(dirs.data, webui)]));
    expect(policy.network).toEqual({ proxyPort: Number(proxy.port) });
  });
});

describe('命令的上限', () => {
  const isolate = (app: App, sessionId: string) =>
    app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId }, { plugin: '@aalis/plugin-reach', key: 'tier', value: 'isolated' });

  it('隔离档的凭据带配置里的上限：聊天窗口（档位没设，按受众是隔离档）量窗口的文件夹与本会话临时区，默认工作区的会话只量本会话临时区；工作区档不带', async () => {
    const { app, svc, webui } = await start({
      reach: { limitSeconds: 60, limitCpuSeconds: 30, limitFolderMegabytes: 2, limitFolderEntries: 300 },
    });
    const limits = { seconds: 60, cpuSeconds: 30, bytes: 2 * 1024 * 1024, entries: 300 };
    expect((await svc.forCall(ownerTurn(webui))).limits, '工作区档').toBeUndefined();
    await isolate(app, webui);
    const group = await svc.forCall(ownerTurn(GROUP));
    expect(group.limits).toEqual({ ...limits, folders: [group.home, group.sessionTmp] });
    const own = await svc.forCall(ownerTurn(webui));
    expect(own.limits).toEqual({ ...limits, folders: [own.sessionTmp] });
  });

  it('配置不写时取缺省：30 分钟、每个进程 10 分钟 CPU、1024 MB、5 万项', async () => {
    const { app, svc, webui } = await start();
    await isolate(app, webui);
    const own = await svc.forCall(ownerTurn(webui));
    expect(own.limits).toEqual({
      seconds: 1800,
      cpuSeconds: 600,
      bytes: 1024 * 1024 * 1024,
      entries: 50_000,
      folders: [own.sessionTmp],
    });
  });

  it('时长上限最大 2147483 秒（计时器能表示的最长时限），超出时回落缺省', async () => {
    for (const [limitSeconds, seconds] of [
      [2_147_483, 2_147_483],
      [2_147_484, 1800],
    ]) {
      const { app, svc, webui } = await start({ reach: { limitSeconds } });
      await isolate(app, webui);
      expect((await svc.forCall(ownerTurn(webui))).limits?.seconds, String(limitSeconds)).toBe(seconds);
      await app.stop();
    }
  });
});

describe('逐级解析（linksOn）', () => {
  it('途经的链接按先后记下，相对的指向接在链接所在的目录后面，.. 按磁盘走、记下退出来的目录；不存在的那一段之后按字面接上', async () => {
    const root = dir(join(dirs.base, 'walk'));
    const deep = dir(join(root, 'real', 'deep'));
    symlinkSync('real/deep', join(root, 'a'));
    symlinkSync(join(root, 'a'), join(root, 'b'));
    expect(await linksOn(`${root}/b/../deep/gone/../x`, process.platform)).toEqual({
      real: join(deep, 'x'),
      links: [join(root, 'b'), join(root, 'a')],
      left: [deep],
    });
    expect(await linksOn(join(root, 'real', 'deep'), process.platform)).toEqual({
      real: deep,
      links: [],
      left: [],
    });
  });

  it('跟过的链接至多 32 个：正好 32 个的解析到底，再多一个按读不到，真实路径交回写法（.. 按字面消掉）', async () => {
    const root = dir(join(dirs.base, 'chain'));
    const target = dir(join(root, 'target'));
    for (let i = 0; i < 33; i++) symlinkSync(i === 0 ? 'target' : `l${i - 1}`, join(root, `l${i}`));
    expect((await linksOn(join(root, 'l31'), process.platform)).real).toBe(target);
    const over = await linksOn(join(root, 'l32'), process.platform);
    expect(over.real).toBe(join(root, 'l32'));
    expect(over.links).toContain(join(root, 'l32'));
    expect((await linksOn(`${root}/l32/../x`, process.platform)).real, '按写法时 .. 按字面消掉').toBe(join(root, 'x'));
  });

  it.skipIf(process.platform !== 'darwin')(
    '读不出指向的链接（macOS 上权限为 0 的链接，内核照样跟过去）：记下它，剩下的按字面接上，不抛错',
    async () => {
      const root = dir(join(dirs.base, 'shut-link'));
      dir(join(root, 'target'));
      symlinkSync('target', join(root, 'l'));
      lchmodSync(join(root, 'l'), 0);
      expect(await linksOn(join(root, 'l', 'x'), 'darwin')).toEqual({
        real: join(root, 'l', 'x'),
        links: [join(root, 'l')],
        left: [],
      });
    },
  );

  it.skipIf(process.platform !== 'darwin')('macOS 上数据卷里的写法按短的交回（同 canonicalPath）', async () => {
    const real = dir(join(dirs.base, 'volume'));
    expect((await linksOn(`${DATA_VOLUME}${real}`, 'darwin')).real).toBe(real);
  });
});
