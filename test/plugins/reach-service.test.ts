import { chmodSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type OriginTurn, originTurnOf } from '../../packages/api-authority/src/index.js';
import {
  isReachCredential,
  matchesRule,
  type ReachCredential,
  type ReachRequest,
} from '../../packages/api-reach/src/index.js';
import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import type { App, Logger } from '../../packages/core/src/index.js';
import { realRootsOf } from '../../packages/plugin-reach/src/host-dirs.js';
import { sessionTmpOf, sweepSessionTmp } from '../../packages/plugin-reach/src/session-tmp.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hanging } from '../fixtures/clearing.js';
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
import { recordRoom } from '../fixtures/rooms.js';
import { adapterPlugin, ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 触及服务：按一次工具调用签发凭据。主体取权限服务的 principalOf，主目录是场所的文件夹（按会话管理里的场所现算，不建），
// 附加目录取会话所在场所的记录、worktree 取根会话上的记录，档位固定为工作区档、越界要问，清单按真实路径生成；子任务的类别随发起它的那一轮，
// 主体按这次调用的授权身份；找不到根会话的子会话没有本地效果；本会话临时区按需建、随会话删、定期清扫。
// ════════════════════════════════════════════════════════════

const MEMBER = '30001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ}`;
const MEMBER_DM = `onebot:10000:private:${MEMBER}`;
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

async function start(opts: Parameters<typeof startReach>[1] = {}) {
  const started = await startReach(dirs, opts);
  apps.push(started.app);
  const sm = started.host.sessionManager.use;
  const svc = started.host.reach.use;
  const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  return { ...started, sm, svc, webui };
}

const write = (path: string): ReachRequest => ({ effect: 'write', path });
const read = (path: string): ReachRequest => ({ effect: 'read', path });

/** require 的结果写成短码：allow，或拒绝时回给模型的话 */
async function verdict(cred: ReachCredential, request: ReachRequest): Promise<string> {
  const v = await cred.require(request);
  return v.allowed ? 'allow' : v.message;
}

describe('上限：主体是 owner 的一轮有本地效果，不论在哪个会话', () => {
  /** onebot 上这个人在这个会话里亲手发来的一轮 */
  const handTurn = (sessionId: string, userId: string): OriginTurn => ({
    sessionId,
    platform: 'onebot',
    userId,
    actor: { platform: 'onebot', userId },
    inbound: {},
  });

  it('owner 亲手发起的在 WebUI、她的 IM 私聊、群、往别人的私聊插话与内部会话里都有；群成员、别人私聊里的对方、自主回合与没有回合的调用没有', async () => {
    const { host, svc, sm, webui } = await start();
    for (const id of [OWNER_DM, MEMBER_DM, GROUP]) await recordRoom(host.events.use, id);
    await sm.ensureSession('workflow::daily');
    const exec = async (turn: OriginTurn) => (await svc.forCall(turn)).exec;
    expect(await exec(ownerTurn(webui))).toBe('sandbox');
    expect(await exec(handTurn(OWNER_DM, OWNER_QQ))).toBe('sandbox');
    expect(await exec(handTurn(GROUP, OWNER_QQ)), '群里').toBe('sandbox');
    expect(await exec(ownerTurn(MEMBER_DM)), 'owner 从 WebUI 往别人的私聊插话').toBe('sandbox');
    expect(await exec(ownerTurn('workflow::daily')), '内部会话').toBe('sandbox');
    expect(await exec(handTurn(GROUP, MEMBER)), '群成员').toBe('none');
    expect(await exec(handTurn(MEMBER_DM, MEMBER)), '别人私聊里的对方').toBe('none');
    expect(
      await exec({ sessionId: webui, platform: 'webui', actor: OWNER_TURN, inbound: { source: 'scheduler' } }),
      'owner 建的定时任务',
    ).toBe('none');
    expect(
      await exec({
        sessionId: GROUP,
        platform: 'onebot',
        actor: { platform: 'onebot', userId: '' },
        inbound: { source: 'idle-trigger' },
      }),
      '空闲开话题',
    ).toBe('none');
    expect(await exec({ sessionId: webui, platform: 'mcp', actor: OWNER_TURN }), '没有回合的调用').toBe('none');
  });

  it('owner 在群里亲手发起：主目录是这个群的窗口文件夹，工作区档可写', async () => {
    const { host, paths, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const cred = await svc.forCall(handTurn(GROUP, OWNER_QQ));
    const home = join(paths.places, 'onebot', 'group', '20001');
    expect(cred).toMatchObject({ exec: 'sandbox', home });
    expect(await verdict(cred, write(join(home, 'a.md')))).toBe('allow');
    expect(cred.allows('write', join(home, 'a.md'))).toBe(true);
  });

  it('群里没点名、被频率触发挑中的话按说话的人算：owner 的有，群成员的没有', async () => {
    const { host, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const picked = (userId: string) =>
      originTurnOf([{ content: '<闲聊>', sessionId: GROUP, platform: 'onebot', userId, triggerType: 'interval' }]);
    expect((await svc.forCall(picked(OWNER_QQ))).exec).toBe('sandbox');
    expect((await svc.forCall(picked(MEMBER))).exec).toBe('none');
  });

  it('续做随发起它的那一轮：owner 那一轮的续做在群里也有，群成员那一轮的没有', async () => {
    const { host, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const resume = (userId: string) => {
      const identity = { platform: 'onebot', userId };
      return originTurnOf([
        {
          content: '<结束通知>',
          sessionId: GROUP,
          platform: 'onebot',
          source: 'bg:bg_1',
          fromTurn: { platform: 'onebot', userId, actor: identity },
        },
      ]);
    };
    expect((await svc.forCall(resume(OWNER_QQ))).exec).toBe('sandbox');
    expect((await svc.forCall(resume(MEMBER))).exec).toBe('none');
  });

  it('没有本地效果的凭据：读写执行一律拒，不带主目录，没有子进程环境与沙箱策略', async () => {
    const { host, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const cred = await svc.forCall(handTurn(GROUP, MEMBER));
    expect(isReachCredential(cred)).toBe(true);
    expect(Object.isFrozen(cred)).toBe(true);
    // 品牌不可枚举：展开或 Object.assign 复制出来、改了方法再转交的对象不是凭据
    expect(isReachCredential({ ...cred, allows: () => true })).toBe(false);
    expect(isReachCredential(Object.assign({}, cred))).toBe(false);
    expect(cred).not.toHaveProperty('home');
    expect(await verdict(cred, read(join(dirs.user, 'notes.md')))).toBe(
      `读 ${join(dirs.user, 'notes.md')}：这一轮不只有 owner 的话，没有本地效果`,
    );
    expect(cred.allows('read', join(dirs.user, 'notes.md'))).toBe(false);
    expect((await cred.require({ effect: 'network', via: 'url' })).allowed, '联网交给资格轴').toBe(true);
    await expect(cred.processEnv('sandbox')).rejects.toThrow('没有本地效果');
    expect(() => cred.sandboxPolicy()).toThrow();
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
    expect(await verdict(cred, read(join(dirs.user, 'notes.md')))).toBe(
      `读 ${join(dirs.user, 'notes.md')}：这个子会话找不到根会话（父会话链断了），没有本地效果`,
    );
  });

  it('找不到根会话的子会话没有本地效果：父会话链成环（坏数据）', async () => {
    const looped = (id: string, other: string) => ({
      id,
      parentId: other,
      children: [other],
      status: 'waiting',
      createdAt: 1,
      updatedAt: 1,
    });
    const { svc } = await start({ stored: { 'zz-a': looped('zz-a', 'zz-b'), 'zz-b': looped('zz-b', 'zz-a') } });
    expect((await svc.forCall(ownerTurn('zz-a'))).exec).toBe('none');
  });

  it('找不到根会话的子会话没有本地效果：根会话删除卡住期间，它下面还没删到的子会话', async () => {
    const { app, sm, svc } = await start();
    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(proj, { recursive: true });
    const root = await projectSession(sm, proj);
    const first = await sm.createChildSession(root, {});
    const second = await sm.createChildSession(root, {});
    expect(await svc.forCall(ownerTurn(second.id)), '删之前').toMatchObject({ exec: 'sandbox', home: proj });
    const hold = hanging('memory:clear', first.id);
    await hold.install(app);
    await pluginsSettled(app);

    const deleting = sm.deleteSession(root);
    await hold.entered;
    expect(sm.getSession(second.id), '还没删到').toBeDefined();
    expect((await svc.forCall(ownerTurn(second.id))).exec).toBe('none');
    // 根会话的 id 这时被按 id 建回来（如给没收录的会话写设置）：建回来的那一条不认这个子会话，不是它的根会话
    await sm.ensureSession(root);
    expect((await svc.forCall(ownerTurn(second.id))).exec, '根会话的 id 被建回之后').toBe('none');
    hold.release();
    await deleting;
  });
});

/** 在 dir 放一个 git 目录（有 HEAD 与 objects）；worktreeAt 给出时另在它那里放一个链接到这个仓库的 worktree */
function gitRepo(dir: string, worktreeAt?: string): string {
  const common = join(dir, '.git');
  mkdirSync(join(common, 'objects'), { recursive: true });
  writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
  if (worktreeAt) {
    mkdirSync(join(common, 'worktrees', 'a'), { recursive: true });
    mkdirSync(worktreeAt, { recursive: true });
    writeFileSync(join(common, 'worktrees', 'a', 'commondir'), '../..\n');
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
    expect((await svc.forCall(ownerTurn(webui))).allows('write', join(extra, 'a.txt'))).toBe(true);
    // 不在会话表里的会话按 placeOf 也是默认工作区，但没有根会话：不取这一份
    const cred = await svc.forCall({ ...ownerTurn('zz-not-in-table'), ...OWNER_TURN });
    expect(cred.allows('write', join(extra, 'a.txt'))).toBe(false);
  });

  it('主目录（homeOf，按会话所在的场所取）是场所的文件夹：群、别人的私聊、owner 的私聊各是自己的窗口文件夹（同一个群里两个机器人账号是同一个）；WebUI、终端、内部会话与按 id 兜底建档的是默认工作区目录；项目工作区的会话是登记的目录；子会话随根会话；签发的凭据带的是同一个', async () => {
    const { host, paths, sm, svc, webui } = await start();
    const GROUP_B = 'onebot:20000:group:20001';
    for (const id of [GROUP, GROUP_B, MEMBER_DM, OWNER_DM]) await recordRoom(host.events.use, id);
    await sm.ensureSession('cli-default', {}, { createdFrom: 'cli' });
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
      'cli-default': paths.workspace,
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

  it('按 id 兜底建档、之后补记成房间的会话：主目录随补记之后的场所，从默认工作区目录变成窗口文件夹', async () => {
    const { app, host, paths, sm, svc } = await start();
    await app.plugin(adapterPlugin('zz-onebot', { platform: 'onebot', sessionTypes: ONEBOT_TYPES }));
    await pluginsSettled(app);
    const id = 'onebot:10000:group:20009';
    await sm.ensureSession(id);
    expect(svc.homeOf(sm.placeOf(id))).toBe(paths.workspace);

    await recordRoom(host.events.use, id);
    expect(sm.getSession(id)?.originChat, '补记了来源字段').toBeDefined();
    expect(svc.homeOf(sm.placeOf(id))).toBe(join(paths.places, 'onebot', 'group', '20009'));
  });

  it('窗口键的各段转义之后才拼进主目录：目标里有 ..、分隔符与大写时，主目录仍在 places 里', async () => {
    const { host, paths, sm, svc } = await start();
    const id = 'zz-room';
    await host.events.use.emit('inbound:message', {
      sessionId: id,
      platform: 'onebot',
      sessionType: 'group',
      groupId: '../../X',
      content: '<占位>',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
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
    const { host, sm, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const window = sm.placeOf(GROUP);
    const [notes, more] = ['notes', 'more'].map(name => dir(join(dirs.base, 'code', name)));
    await sm.setExtraRoots(window, [notes]);
    const wrong = { kind: 'workspace', key: window.key } as const;
    await expect(svc.addDir(wrong, more)).rejects.toThrow();
    expect(await svc.removeDir(wrong, notes)).toBeUndefined();
    expect(sm.getPlace(window.key)?.extraRoots).toEqual([notes]);
  });

  it('owner 的 IM 私聊与 WebUI 的会话：主目录各是自己场所的文件夹、都可写，主目录以外的判定相同', async () => {
    const { host, paths, svc, webui } = await start();
    await recordRoom(host.events.use, OWNER_DM);
    const fromWeb = await svc.forCall(ownerTurn(webui));
    const fromDm = await svc.forCall({
      sessionId: OWNER_DM,
      platform: 'onebot',
      userId: OWNER_QQ,
      actor: { platform: 'onebot', userId: OWNER_QQ },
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
      { effect: 'network', via: 'url' },
    ];
    const verdicts = (cred: ReachCredential) => Promise.all(requests.map(r => verdict(cred, r)));
    expect(await verdicts(fromDm)).toEqual(await verdicts(fromWeb));
    expect(Object.keys(fromWeb).sort()).toEqual(['allows', 'exec', 'home', 'processEnv', 'require', 'sandboxPolicy']);
    expect(await verdict(fromWeb, write(join(paths.workspace, 'a.md')))).toBe('allow');
    expect(await verdict(fromDm, write(join(dmHome, 'a.md')))).toBe('allow');
    expect(await verdict(fromDm, write(join(paths.workspace, 'a.md'))), '私聊里写默认工作区').toContain('可写范围');
    expect(fromWeb.allows('read', join(paths.workspace, 'a.md'))).toBe(true);
  });

  describe('数据目录在一个 git 仓库里时（源码形态的部署）：往上找 git 目录走到数据目录就停', () => {
    /** 外层仓库的 git 目录：放数据目录的临时目录本身是仓库 */
    let outer: string;
    beforeEach(() => {
      outer = gitRepo(dirs.base);
    });
    const outerWritable = (cred: ReachCredential) => cred.allows('write', join(outer, 'objects', 'ab'));

    it('默认工作区与窗口会话不把那个仓库的 git 目录算成可写', async () => {
      const { host, svc, webui } = await start();
      await recordRoom(host.events.use, GROUP);
      for (const id of [webui, GROUP]) {
        expect(outerWritable(await svc.forCall(ownerTurn(id))), id).toBe(false);
      }
    });

    it('项目工作区登记在默认工作区里一个不是仓库的文件夹：那个仓库的 git 目录不可写', async () => {
      const { paths, sm, svc } = await start();
      const notes = join(paths.workspace, 'notes');
      mkdirSync(notes, { recursive: true });
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, notes)));
      expect(cred.allows('write', join(notes, 'a.md'))).toBe(true);
      expect(outerWritable(cred)).toBe(false);
    });

    it('附加目录是数据目录里的一个文件夹：那个仓库的 git 目录同样不可写', async () => {
      const { host, paths, sm, svc } = await start();
      await recordRoom(host.events.use, GROUP);
      const shared = join(paths.workspace, 'shared');
      mkdirSync(shared, { recursive: true });
      await sm.setExtraRoots(sm.placeOf(GROUP), [shared]);
      const cred = await svc.forCall(ownerTurn(GROUP));
      expect(cred.allows('write', join(shared, 'a.md'))).toBe(true);
      expect(outerWritable(cred)).toBe(false);
    });

    it('数据目录经符号链接给出、附加目录按真实路径写：走到数据目录的真实路径同样停', async () => {
      const real = dirs.data;
      dirs.data = join(dirs.base, 'data-link');
      symlinkSync(real, dirs.data);
      const { host, sm, svc } = await start();
      await recordRoom(host.events.use, GROUP);
      const shared = join(real, 'workspace', 'shared');
      mkdirSync(shared, { recursive: true });
      await sm.setExtraRoots(sm.placeOf(GROUP), [shared]);
      expect(outerWritable(await svc.forCall(ownerTurn(GROUP)))).toBe(false);
    });

    it('数据目录自己是一个 worktree：不看它的 .git，它指向的 git 目录不可写', async () => {
      const common = gitRepo(join(dirs.base, 'code', 'main'), dirs.data);
      const { svc, webui } = await start();
      expect((await svc.forCall(ownerTurn(webui))).allows('write', join(common, 'objects', 'ab'))).toBe(false);
    });

    it('默认工作区里一个自己是仓库的项目：登记成项目工作区、或它里面的子目录作附加目录时，它自己的 git 目录照常可写', async () => {
      const { host, paths, sm, svc } = await start();
      const proj = join(paths.workspace, 'proj');
      const own = gitRepo(proj);
      // 窗口会话的附加目录是仓库里的子目录：git 目录在主目录与附加目录之外，只有往上找到了才可写
      const docs = join(proj, 'docs');
      mkdirSync(docs);
      await recordRoom(host.events.use, GROUP);
      await sm.setExtraRoots(sm.placeOf(GROUP), [docs]);
      for (const id of [await projectSession(sm, proj), GROUP]) {
        const cred = await svc.forCall(ownerTurn(id));
        expect(cred.allows('write', join(own, 'objects', 'ab')), id).toBe(true);
        expect(await verdict(cred, write(join(own, 'hooks', 'pre-commit'))), id).toContain('自动执行');
        expect(outerWritable(cred), id).toBe(false);
      }
    });

    it('默认工作区自己是仓库：窗口会话拿它里面的子目录作附加目录时，它的 git 目录可写，外层仓库的不可写', async () => {
      const { host, paths, sm, svc } = await start();
      const own = gitRepo(paths.workspace);
      const sub = join(paths.workspace, 'sub');
      mkdirSync(sub, { recursive: true });
      await recordRoom(host.events.use, GROUP);
      await sm.setExtraRoots(sm.placeOf(GROUP), [sub]);
      const cred = await svc.forCall(ownerTurn(GROUP));
      expect(cred.allows('write', join(own, 'objects', 'ab'))).toBe(true);
      expect(outerWritable(cred)).toBe(false);
    });
  });

  it('附加目录与 worktree（不在项目工作区里的会话也一样）：可写，它们所在仓库的 git 目录也可写、落点要问；子会话按根会话的；同一个场所里的另一个会话共用附加目录、不带 worktree', async () => {
    const { sm, svc, webui } = await start();
    // 附加目录是仓库里的一个子目录：仓库的 git 目录在它外面
    const notes = join(dirs.base, 'code', 'notes');
    const notesGit = gitRepo(notes);
    const docs = join(notes, 'docs');
    mkdirSync(docs);
    const main = join(dirs.base, 'code', 'main');
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(main, wt);
    await sm.setExtraRoots(sm.placeOf(webui), [docs]);
    await sm.addWorktree(webui, wt);
    const cred = await svc.forCall(ownerTurn(webui));
    expect(cred.allows('write', join(docs, 'a.md'))).toBe(true);
    expect(cred.allows('write', join(notes, 'a.md')), '仓库里附加目录以外的').toBe(false);
    expect(cred.allows('write', join(wt, 'src', 'a.ts'))).toBe(true);
    expect(cred.allows('write', join(notesGit, 'objects', 'ab')), '附加目录所在仓库').toBe(true);
    expect(cred.allows('write', join(common, 'objects', 'ab')), 'worktree 所在仓库').toBe(true);
    expect(await verdict(cred, write(join(common, 'hooks', 'pre-commit')))).toContain('自动执行');
    expect(cred.allows('write', join(main, 'src', 'a.ts')), '仓库的主工作树').toBe(false);

    const fromChild = await svc.forCall(ownerTurn((await sm.createChildSession(webui, {})).id));
    expect(fromChild.allows('write', join(docs, 'a.md')), '子会话：根会话所在场所的附加目录').toBe(true);
    expect(fromChild.allows('write', join(wt, 'src', 'a.ts')), '子会话：根会话的 worktree').toBe(true);
    expect(fromChild.allows('write', join(notesGit, 'objects', 'ab')), '子会话：附加目录所在仓库').toBe(true);
    expect(fromChild.allows('write', join(common, 'objects', 'ab')), '子会话：worktree 所在仓库').toBe(true);

    const beside = await svc.forCall(ownerTurn((await sm.createSession({ name: 'x' }, { createdFrom: 'webui' })).id));
    expect(beside.allows('write', join(docs, 'a.md')), '另一个会话：场所的附加目录').toBe(true);
    expect(beside.allows('write', join(wt, 'src', 'a.ts')), '另一个会话：不带别的根会话的 worktree').toBe(false);
  });

  it('项目工作区登记在一个 worktree 上：仓库的 git 目录可写、落点要问，仓库的其他 worktree 不可写', async () => {
    const { sm, svc } = await start();
    const main = join(dirs.base, 'code', 'main');
    const wt = join(dirs.base, 'code', 'main-wt-a');
    const common = gitRepo(main, wt);
    const cred = await svc.forCall(ownerTurn(await projectSession(sm, wt)));
    expect(cred.allows('write', join(wt, 'src', 'a.ts'))).toBe(true);
    expect(cred.allows('write', join(common, 'objects', 'ab', 'cd'))).toBe(true);
    expect(cred.allows('write', join(common, 'worktrees', 'a', 'index'))).toBe(true);
    expect(await verdict(cred, write(join(common, 'hooks', 'pre-commit')))).toContain('自动执行');
    expect(cred.allows('write', join(main, 'src', 'a.ts')), '仓库的其他 worktree').toBe(false);
    expect(await verdict(cred, write(join(main, 'src', 'a.ts')))).toContain('可写范围');
  });

  it('.git 指向的地方不像 git 目录时不算仓库的 git 目录', async () => {
    const { sm, svc } = await start();
    const fake = join(dirs.user, '.aws');
    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(fake, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, '.git'), `gitdir: ${fake}\n`);
    expect(
      (await svc.forCall(ownerTurn(await projectSession(sm, proj)))).allows('write', join(fake, 'credentials')),
    ).toBe(false);
  });

  it('.git 是符号链接时按它指向的 git 目录算，不往上找外层仓库；.git 文件读不到时按不在仓库里', async () => {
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
    expect(cred.allows('write', join(real, 'objects', 'ab')), '链接指向的 git 目录').toBe(true);
    expect(cred.allows('write', join(outer, '.git', 'objects', 'ab')), '外层仓库').toBe(false);

    const locked = join(dirs.base, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, '.git'), `gitdir: ${real}\n`);
    chmodSync(join(locked, '.git'), 0);
    await expect(svc.forCall(ownerTurn(await projectSession(sm, locked)))).resolves.toMatchObject({
      exec: 'sandbox',
      home: locked,
    });
  });

  it('档位固定为工作区档、越界要问', async () => {
    const { svc, webui } = await start();
    const outside = write(join(dirs.user, 'elsewhere', 'x'));
    const cred = await svc.forCall(ownerTurn(webui));
    expect(cred.exec).toBe('sandbox');
    expect(await verdict(cred, outside)).toContain('要 owner 批准');
  });
});

describe('子任务随派它的那一轮', () => {
  /**
   * 父会话的一轮派出子任务：与子任务插件相同，发出 source 为 subtask、发言者记作父会话、带着派它的那一轮的任务消息；
   * 返回 agent 由这条消息拼出的子任务回合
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
  const OWNER_HAND: FromTurn = { platform: 'webui', userId: 'console', actor: OWNER_TURN };
  /** owner 建的定时任务那一轮 */
  const SCHEDULED: FromTurn = { platform: 'webui', actor: OWNER_TURN, source: 'scheduler' };

  it('owner 亲手那一轮派的（那一轮没签发过凭据）：子任务与父会话一样，写自己的临时区；子任务里转后台的调用的续做随之', async () => {
    const { host, paths, sm, svc, webui } = await start();
    const child = (await sm.createChildSession(webui, {})).id;
    const turn = await dispatch(host, child, webui, { fromTurn: OWNER_HAND });

    const issued = await svc.forCall(turn);
    expect(issued).toMatchObject({ exec: 'sandbox', home: paths.workspace });
    expect(issued.allows('write', join(sessionTmpIn(dirs.data, child), 'x'))).toBe(true);
    const note = join(paths.workspace, 'a.md');
    expect(issued.allows('write', note)).toBe(true);

    const resumed: OriginTurn = {
      sessionId: child,
      platform: 'webui',
      userId: `parent:${webui}`,
      actor: OWNER_TURN,
      inbound: {
        source: 'bg:bg_1',
        fromTurn: {
          platform: 'webui',
          userId: `parent:${webui}`,
          actor: OWNER_TURN,
          source: 'subtask',
          fromTurn: OWNER_HAND,
        },
      },
    };
    expect((await svc.forCall(resumed)).exec).toBe('sandbox');
  });

  it('owner 的会话里 owner 那一轮签发过凭据，之后定时任务那一轮派的子任务没有本地效果；owner 那一轮再追问，那一轮的子任务回合随 owner', async () => {
    const { host, sm, svc, webui } = await start();
    await svc.forCall(ownerTurn(webui));
    const child = (await sm.createChildSession(webui, {})).id;
    const scheduled = await dispatch(host, child, webui, { fromTurn: SCHEDULED });
    expect((await svc.forCall(scheduled)).exec).toBe('none');

    const asked = await dispatch(host, child, webui, { fromTurn: OWNER_HAND });
    expect((await svc.forCall(asked)).exec).toBe('sandbox');
    expect((await svc.forCall(scheduled)).exec, '定时任务派的那一轮照旧').toBe('none');
  });

  it('群里 owner 那一轮签发过凭据，之后群成员那一轮派的子任务没有本地效果', async () => {
    const { host, sm, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const owner = await svc.forCall({
      sessionId: GROUP,
      platform: 'onebot',
      userId: OWNER_QQ,
      actor: { platform: 'onebot', userId: OWNER_QQ },
      inbound: {},
    });
    expect(owner.exec, 'owner 那一轮自己有').toBe('sandbox');
    const child = (await sm.createChildSession(GROUP, {})).id;
    const member = { platform: 'onebot', userId: MEMBER };
    const turn = await dispatch(host, child, GROUP, {
      fromTurn: { platform: 'onebot', userId: MEMBER, actor: member },
    });
    expect((await svc.forCall(turn)).exec).toBe('none');
  });
});

describe('清单按真实路径', () => {
  it('安装集经符号链接给出时按它指向的目录；经链接装进来的安装集外的包也是宿主控制面', async () => {
    const ext = join(dirs.base, 'ext', 'zz-linked');
    mkdirSync(ext, { recursive: true });
    symlinkSync(ext, join(dirs.app, 'node_modules', 'zz-linked'));
    mkdirSync(join(dirs.app, 'node_modules', '@zz'), { recursive: true });
    mkdirSync(join(dirs.app, 'packages', 'inside'), { recursive: true });
    symlinkSync(join(dirs.app, 'packages', 'inside'), join(dirs.app, 'node_modules', '@zz', 'inside'));
    // 坏掉的作用域链接与同名的文件：跳过，不让插件启动失败
    symlinkSync(join(dirs.base, 'gone'), join(dirs.app, 'node_modules', '@zz-broken'));
    writeFileSync(join(dirs.app, 'node_modules', '@zz-file'), '');
    // 源码形态下 packages/ 里链接到安装集以外的包：与安装集里的包一样，构建产物与依赖归宿主控制面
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
      expect(await verdict(cred, write(path)), path).toContain('宿主控制面');
    }
    for (const path of [join(dirs.app, 'packages', 'inside', 'src', 'index.ts'), join(linkedPkg, 'src', 'index.ts')]) {
      expect(await verdict(cred, write(path)), `源码不在内：${path}`).not.toContain('宿主控制面');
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

    it('拒读：数据目录里的 secrets.yaml、链接出去的 ~/.ssh，读真实路径照样拒', async () => {
      const secrets = linkFromDotfiles('secrets.yaml', join(dirs.data, 'secrets.yaml'));
      const ssh = linkFromDotfiles('ssh', join(dirs.user, '.ssh'), true);
      const { svc, webui } = await start();
      const cred = await svc.forCall(ownerTurn(webui));
      for (const path of [secrets, join(ssh, 'id_ed25519')]) {
        expect(await verdict(cred, read(path)), path).toContain('拒读清单');
      }
    });

    it('拒读：根还不存在、它的上级是链接（~/.config 链接出去、还没有 gh），之后在链接指向处建出来的照样拒', async () => {
      const config = linkFromDotfiles('config', join(dirs.user, '.config'), true);
      const { svc, webui } = await start();
      const hosts = join(config, 'gh', 'hosts.yml');
      mkdirSync(join(config, 'gh'));
      writeFileSync(hosts, '');
      expect(await verdict(await svc.forCall(ownerTurn(webui)), read(hosts))).toContain('拒读清单');
    });

    it('宿主控制面：写 secrets.yaml 与主配置的真实路径照样拒', async () => {
      const secrets = linkFromDotfiles('secrets.yaml', join(dirs.data, 'secrets.yaml'));
      const config = linkFromDotfiles('aalis.config.yaml', join(dirs.data, 'aalis.config.yaml'));
      const cred = await ownerCredential(await start());
      for (const path of [secrets, config]) {
        expect(await verdict(cred, write(path)), path).toContain('宿主控制面');
      }
    });

    it('落点：工作区档在 dotfiles 仓库里写 ~/.zshrc 与 ~/.gitconfig 链接到的文件要问', async () => {
      const zshrc = linkFromDotfiles('zshrc', join(dirs.user, '.zshrc'));
      const gitconfig = linkFromDotfiles('gitconfig', join(dirs.user, '.gitconfig'));
      const { sm, svc } = await start();
      const cred = await svc.forCall(ownerTurn(await projectSession(sm, dotfiles())));
      expect(await verdict(cred, write(join(dotfiles(), 'README.md')))).toBe('allow');
      for (const path of [zshrc, gitconfig]) {
        expect(await verdict(cred, write(path)), path).toContain('自动执行');
      }
    });

    it('按正则写的规则的例外里以具体路径给的也取真实路径（它不是哪条规则的根时也取）', async () => {
      const real = linkFromDotfiles('kept', join(dirs.user, 'kept-link'), true);
      const lists = {
        platform: process.platform,
        control: [],
        landing: [],
        denyRead: [{ pattern: '/zz-kept(/|$)', except: [{ path: join(dirs.user, 'kept-link') }] }],
      };
      expect(await realRootsOf(lists, { warn() {} })).toEqual(new Map([[join(dirs.user, 'kept-link'), real]]));
    });

    it('只看某个目录下面的正则规则，那个目录也取真实路径', async () => {
      const real = linkFromDotfiles('kept', join(dirs.user, 'kept-link'), true);
      const lists = {
        platform: process.platform,
        control: [],
        landing: [{ under: join(dirs.user, 'kept-link'), rest: '^$' }],
        denyRead: [],
      };
      expect(await realRootsOf(lists, { warn() {} })).toEqual(new Map([[join(dirs.user, 'kept-link'), real]]));
    });

    it('落点：数据目录经符号链接给出时，默认工作区里项目自己的 .aalis/ 按写法、按真实路径都算', async () => {
      const real = dirs.data;
      dirs.data = join(dirs.base, 'data-link');
      symlinkSync(real, dirs.data);
      const { svc, webui } = await start();
      const { writeDeny } = (await svc.forCall(ownerTurn(webui))).sandboxPolicy();
      const denied = (path: string) => writeDeny.some(rule => matchesRule(rule, path, process.platform));
      for (const data of [dirs.data, real]) {
        expect(denied(join(data, 'workspace', 'repo', '.aalis', 'settings.json')), data).toBe(true);
        expect(denied(join(data, 'workspace', 'repo', 'a.md')), data).toBe(false);
      }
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

  describe('守护进程的入口与安装集的 package.json', () => {
    it('npm 形态（create-aalis 生成的项目，数据目录在安装集里）：两个都是宿主控制面', async () => {
      const entry = join(dirs.app, 'index.mjs');
      writeFileSync(entry, '');
      writeFileSync(join(dirs.app, 'package.json'), '{}');
      dirs.data = join(dirs.app, 'data');
      mkdirSync(dirs.data);
      const cred = await ownerCredential(await startWithEntry(entry));
      for (const path of [entry, join(dirs.app, 'package.json')]) {
        expect(await verdict(cred, write(path)), path).toContain('宿主控制面');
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
        expect(await verdict(cred, write(path)), path).not.toContain('宿主控制面');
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

  it('有本地效果时建好（0700），没有本地效果不建；删会话时删', async () => {
    const { host, sm, svc, webui } = await start();
    await recordRoom(host.events.use, GROUP);
    await svc.forCall({
      sessionId: GROUP,
      platform: 'onebot',
      userId: MEMBER,
      actor: { platform: 'onebot', userId: MEMBER },
      inbound: {},
    });
    expect(existsSync(tmpOf(GROUP))).toBe(false);

    await svc.forCall(ownerTurn(webui));
    expect(statSync(tmpOf(webui)).mode & 0o777).toBe(0o700);
    writeFileSync(join(tmpOf(webui), 'scratch.txt'), 'x');
    await sm.deleteSession(webui);
    // 删临时区在后台跑
    await vi.waitFor(() => expect(existsSync(tmpOf(webui))).toBe(false));
  });

  it('取消登记工作区：它下面的会话树的临时区随后删掉，项目文件夹与 worktree 原样在', async () => {
    const { sm, svc } = await start();
    const proj = join(dirs.base, 'code', 'proj');
    const wt = join(dirs.base, 'code', 'proj-wt');
    for (const dir of [proj, wt]) mkdirSync(dir, { recursive: true });
    const project = await projectSession(sm, proj);
    await sm.addWorktree(project, wt);
    const child = (await sm.createChildSession(project, {})).id;
    for (const id of [project, child]) await svc.forCall(ownerTurn(id));
    for (const id of [project, child]) expect(existsSync(tmpOf(id)), id).toBe(true);

    await sm.removeWorkspace(sm.listWorkspaces().find(w => w.root === proj)!.id);
    await vi.waitFor(() => {
      for (const id of [project, child]) expect(existsSync(tmpOf(id)), id).toBe(false);
    });
    expect([existsSync(proj), existsSync(wt)]).toEqual([true, true]);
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
    const sweep = (sessionOf: (id: string) => SessionInfo | undefined) =>
      sweepSessionTmp(join(dirs.data, 'tmp'), sessionOf, Date.now(), logger, new AbortController().signal);
    beforeEach(() => {
      warns.length = 0;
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
  it('建会话、收入站、取主目录、签发凭据都不建窗口文件夹', async () => {
    const { host, paths, sm, svc } = await start();
    await recordRoom(host.events.use, GROUP);
    const child = (await sm.createChildSession(GROUP, {})).id;
    for (const id of [GROUP, child]) {
      expect(svc.homeOf(sm.placeOf(id)), id).toBe(join(paths.places, 'onebot', 'group', '20001'));
      expect((await svc.forCall(ownerTurn(id))).exec, id).toBe('sandbox');
    }
    expect(existsSync(join(paths.places, 'onebot', 'group', '20001'))).toBe(false);
    expect(existsSync(paths.places)).toBe(false);
  });
});

describe('沙箱策略', () => {
  it('命令在沙箱里执行时有：可写根含场所的主目录与本会话临时区', async () => {
    const { paths, svc, webui } = await start();
    const policy = (await svc.forCall(ownerTurn(webui))).sandboxPolicy();
    expect(policy.write).toEqual(expect.arrayContaining([paths.workspace, sessionTmpIn(dirs.data, webui)]));
    expect(policy.network).toBe('on');
  });
});
