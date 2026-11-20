import { renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { dirWord } from '../../packages/plugin-reach/src/work-dir.js';
import {
  dir,
  OWNER_QQ,
  OWNER_TURN,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { recordRoom } from '../fixtures/rooms.js';
import { ref } from '../fixtures/service-ref.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// /dir 一组由触及插件登记：/dir status、/dir add、/dir rm（点的写法同样认），门槛都是 restricted（2 级，默认只有 owner）：
// 在哪个会话里敲，看与改的是它所在场所的附加目录（那里的会话共用）。/dir add 经触及服务的 addDir 判了再写，不过就回原因、
// 不写；/dir rm 经 removeDir 按同一个目录找记下的那条。加了之后签发的凭据在工作区档可写这个目录。
// ════════════════════════════════════════════════════════════

const MEMBER = { platform: 'onebot', userId: '30001' };
const OWNER_IM = { platform: 'onebot', userId: OWNER_QQ };
const GROUP = 'onebot:10000:group:20001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ}`;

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

/** 起触及（连同会话管理与权限），再起指令插件：触及在指令服务上线之前登记的指令，上线之后照常可用 */
async function start() {
  const started = await startReach(dirs);
  const { app, host, paths } = started;
  apps.push(app);
  const bound = app.bind({ provide, commands, authority });
  // 指令插件把网关声明为必需；这里直接调 execute，给一份只满足「在场」的桩
  bound.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} } as never);
  await app.plugin(commandsPlugin, {});
  await pluginsSettled(app);
  const sm = host.sessionManager.use;
  /** 以 who 的身份在 sessionId 里执行一行指令，回复取渲染后的文字 */
  const run = async (who: { platform: string; userId: string }, sessionId: string, line: string) => {
    const parsed = bound.commands.use.parseCommand(`/${line}`);
    if (!parsed) throw new Error(`不是指令：${line}`);
    return String(
      await bound.commands.use.execute(parsed.name, {
        sessionId,
        platform: who.platform,
        userId: who.userId,
        args: parsed.args,
        raw: parsed.raw,
      }),
    );
  };
  /** 会话所在场所记着的附加目录 */
  const extraOf = (sessionId: string) => sm.getPlace(sm.placeOf(sessionId).key)?.extraRoots;
  const setLevel = (who: { platform: string; userId: string }, level: number) =>
    bound.authority.use.setUserLevel(who, level);
  return { host, paths, sm, run, extraOf, setLevel, svc: host.reach.use };
}

describe('/dir 这一组', () => {
  it('只敲 /dir：照指令分组的通常做法列出三条子指令；空格与点两种写法都认', async () => {
    const extra = dir(join(dirs.base, 'code', 'proj'));
    const { paths, sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const listed = await run(OWNER_TURN, webui, 'dir');
    for (const sub of ['status', 'add', 'rm']) expect(listed, sub).toContain(`- /dir ${sub}`);

    expect(await run(OWNER_TURN, webui, `dir.add ${extra}`)).toBe(`已添加附加目录 ${extra}`);
    expect(await run(OWNER_TURN, webui, 'dir.status')).toBe(`主目录：${paths.workspace}\n附加目录：\n${extra}`);
    expect(await run(OWNER_TURN, webui, `dir.rm ${extra}`)).toBe(`已移除附加目录 ${extra}`);
    expect(extraOf(webui)).toBeUndefined();
  });

  it('门槛：1 级的敲 /dir status、/dir add、/dir rm 都被拒，附加目录不变；2 级的能看能加能去', async () => {
    const extra = dir(join(dirs.base, 'code', 'proj'));
    const { host, run, extraOf, setLevel } = await start();
    await recordRoom(host.events.use, GROUP);
    setLevel(MEMBER, 1);
    expect(await run(MEMBER, GROUP, 'dir status')).toContain('权限不足');
    expect(await run(MEMBER, GROUP, `dir add ${extra}`)).toContain('权限不足');
    expect(extraOf(GROUP)).toBeUndefined();
    await run(OWNER_IM, GROUP, `dir add ${extra}`);
    expect(await run(MEMBER, GROUP, `dir rm ${extra}`)).toContain('权限不足');
    expect(extraOf(GROUP)).toEqual([extra]);

    setLevel(MEMBER, 2);
    expect(await run(MEMBER, GROUP, 'dir status')).toContain(extra);
    expect(await run(MEMBER, GROUP, `dir rm ${extra}`)).toBe(`已移除附加目录 ${extra}`);
    expect(extraOf(GROUP)).toBeUndefined();
    expect(await run(MEMBER, GROUP, `dir add ${extra}`)).toBe(`已添加附加目录 ${extra}`);
    expect(extraOf(GROUP)).toEqual([extra]);
  });

  it('找不到根会话的会话（父会话链断了的子会话）：/dir add 报错，哪个场所都不记；/dir rm 回「附加目录里没有」，别处的不动', async () => {
    const [kept, fresh] = ['kept', 'fresh'].map(name => dir(join(dirs.base, 'code', name)));
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${kept}`);
    const orphan = (await sm.createChildSession(webui, {})).id;
    (sm.getSession(orphan) as { parentId?: string }).parentId = 'zz-gone';

    const added = await run(OWNER_TURN, orphan, `dir add ${fresh}`);
    expect(added).toContain('指令执行失败');
    expect(added).toContain('找不到根会话');
    expect(await run(OWNER_TURN, orphan, `dir rm ${kept}`)).toBe(`附加目录里没有 ${kept}`);
    expect(sm.listPlaces().flatMap(place => place.extraRoots ?? [])).toEqual([kept]);
    expect(extraOf(webui)).toEqual([kept]);
  });
});

describe('/dir add', () => {
  it('owner 在群、私聊、WebUI 建的会话里加：写进会话所在场所的附加目录（真实路径），回话带真实路径；同一个工作区里终端建的会话用的是同一份；子会话里加写到根会话所在的场所上', async () => {
    const real = dir(join(dirs.base, 'code', 'proj'));
    const link = join(dirs.base, 'proj-link');
    symlinkSync(real, link);
    const { host, sm, run, extraOf } = await start();
    for (const id of [GROUP, OWNER_DM]) await recordRoom(host.events.use, id);
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await sm.ensureSession('cli-default', {}, { createdFrom: 'cli' });
    const rooms: [sessionId: string, who: { platform: string; userId: string }][] = [
      [GROUP, OWNER_IM],
      [OWNER_DM, OWNER_IM],
      [webui, OWNER_TURN],
    ];
    for (const [sessionId, who] of rooms) {
      expect(await run(who, sessionId, `dir add ${link}`), sessionId).toBe(`已添加附加目录 ${real}`);
      expect(extraOf(sessionId), sessionId).toEqual([real]);
    }
    // 终端建的会话与 WebUI 建的同在默认工作区：加过的那一份它也有，再加一遍是重叠
    expect(extraOf('cli-default')).toEqual([real]);
    expect(await run({ platform: 'cli', userId: 'console' }, 'cli-default', `dir add ${link}`)).toContain('重叠');

    const project = await projectSession(sm, dir(join(dirs.base, 'code', 'main')));
    const child = (await sm.createChildSession(project, {})).id;
    expect(await run(OWNER_TURN, child, `dir add ${real}`)).toBe(`已添加附加目录 ${real}`);
    expect(extraOf(project)).toEqual([real]);
    expect(extraOf(child), '子会话随根会话的场所').toEqual([real]);
  });

  it('校验不过：回原因，附加目录不变', async () => {
    const extra = dir(join(dirs.base, 'code', 'proj'));
    dir(join(extra, 'sub'));
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await run(OWNER_TURN, webui, 'dir add ~')).toBe(`不能是用户主目录本身或根目录：${dirs.user}`);
    expect(extraOf(webui)).toBeUndefined();
    await run(OWNER_TURN, webui, `dir add ${extra}`);
    expect(await run(OWNER_TURN, webui, `dir add ${join(extra, 'sub')}`)).toBe(
      `${join(extra, 'sub')} 与这里的主目录、已有的附加目录或会话的 worktree 重叠（${extra}）`,
    );
    expect(extraOf(webui)).toEqual([extra]);
  });

  it('同时来的几次各自判完再写：同一个目录只记一条，一个目录与它的下级只进得去一个', async () => {
    const a = dir(join(dirs.base, 'code', 'a'));
    const sub = dir(join(a, 'sub'));
    const { sm, run, extraOf } = await start();
    // 两个会话各在一个工作区，附加目录各是各的
    const same = (await sm.createSession({ name: 'same' }, { createdFrom: 'webui' })).id;
    const nested = await projectSession(sm, dir(join(dirs.base, 'code', 'other')));
    const replies = await Promise.all([
      run(OWNER_TURN, same, `dir add ${a}`),
      run(OWNER_TURN, same, `dir add ${a}`),
      run(OWNER_TURN, nested, `dir add ${a}`),
      run(OWNER_TURN, nested, `dir add ${sub}`),
    ]);
    // 每个工作区只有一次回「已添加」：回了已添加的都在记录里
    const added = replies.filter(reply => reply.startsWith('已添加附加目录'));
    expect([extraOf(same), extraOf(nested)?.length, added.length]).toEqual([[a], 1, 2]);
  });

  it('还没收录进会话表的会话里敲：先按 id 建档，目录记到它所在的场所上（空记录的场所是默认工作区）', async () => {
    const proj = dir(join(dirs.base, 'code', 'p'));
    const { run, extraOf } = await start();
    const unlisted = 'onebot:10000:group:77777';
    expect(await run(OWNER_IM, unlisted, `dir add ${proj}`)).toBe(`已添加附加目录 ${proj}`);
    expect(extraOf(unlisted)).toEqual([proj]);
  });
});

describe('/dir status', () => {
  it('列出主目录与附加目录，没有附加目录时写「无」；子会话列根会话所在场所的', async () => {
    const [a, b] = ['a', 'b'].map(name => dir(join(dirs.base, 'code', name)));
    const { host, paths, sm, run } = await start();
    await recordRoom(host.events.use, GROUP);
    const groupHome = join(paths.places, 'onebot', 'group', '20001');
    expect(await run(OWNER_IM, GROUP, 'dir status')).toBe(`主目录：${groupHome}\n附加目录：无`);
    await run(OWNER_IM, GROUP, `dir add ${a}`);
    await run(OWNER_IM, GROUP, `dir add ${b}`);
    const child = (await sm.createChildSession(GROUP, {})).id;
    for (const id of [GROUP, child]) {
      expect(await run(OWNER_IM, id, 'dir status'), id).toBe(`主目录：${groupHome}\n附加目录：\n${a}\n${b}`);
    }
  });
});

describe('/dir rm', () => {
  it('删一个已有的；删一个没有的回「附加目录里没有」；给主目录回同一句、什么都不变；磁盘上已经删掉的按列出的写法给也删得掉', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map(name => dir(join(dirs.base, 'code', name)));
    const { paths, sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${a}`);
    await run(OWNER_TURN, webui, `dir add ${b}`);

    expect(await run(OWNER_TURN, webui, `dir rm ${a}`)).toBe(`已移除附加目录 ${a}`);
    expect(extraOf(webui)).toEqual([b]);
    expect(await run(OWNER_TURN, webui, `dir rm ${c}`)).toBe(`附加目录里没有 ${c}`);
    expect(await run(OWNER_TURN, webui, `dir rm ${paths.workspace}`)).toBe(`附加目录里没有 ${paths.workspace}`);
    expect(extraOf(webui)).toEqual([b]);

    rmSync(b, { recursive: true });
    expect(await run(OWNER_TURN, webui, `dir rm ${b}`)).toBe(`已移除附加目录 ${b}`);
    expect(extraOf(webui)).toBeUndefined();
    expect(await run(OWNER_TURN, webui, 'dir status')).toBe(`主目录：${paths.workspace}\n附加目录：无`);
  });

  it('目录挪走、原处换成指过去的链接之后，照列出的写法删得掉', async () => {
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const moved = join(dir(join(dirs.base, 'vol')), 'proj');
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${proj}`);
    renameSync(proj, moved);
    symlinkSync(moved, proj);
    expect(await run(OWNER_TURN, webui, `dir rm ${proj}`)).toBe(`已移除附加目录 ${proj}`);
    expect(extraOf(webui)).toBeUndefined();
  });

  it('同一个目录的别的写法也删得掉：已删掉的多一个尾斜杠、已删掉的 ~ 开头的写法、经链接给出', async () => {
    const [gone, kept] = ['gone', 'kept'].map(name => dir(join(dirs.base, 'code', name)));
    const homeGone = dir(join(dirs.user, 'gone'));
    const link = join(dirs.base, 'kept-link');
    symlinkSync(kept, link);
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    for (const path of [gone, homeGone, kept]) await run(OWNER_TURN, webui, `dir add ${path}`);
    for (const path of [gone, homeGone]) rmSync(path, { recursive: true });

    expect(await run(OWNER_TURN, webui, `dir rm ${gone}/`)).toBe(`已移除附加目录 ${gone}`);
    expect(await run(OWNER_TURN, webui, 'dir rm ~/gone')).toBe(`已移除附加目录 ${homeGone}`);
    expect(await run(OWNER_TURN, webui, `dir rm ${link}`)).toBe(`已移除附加目录 ${kept}`);
    expect(extraOf(webui)).toBeUndefined();
  });

  it('用户主目录经符号链接给出：~ 开头的写法加进去的目录，从磁盘上删掉之后照 ~ 开头的写法删得掉', async () => {
    const homeGone = dir(join(dirs.user, 'gone'));
    process.env.HOME = join(dirs.base, 'home-link');
    symlinkSync(dirs.user, process.env.HOME);
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await run(OWNER_TURN, webui, 'dir add ~/gone')).toBe(`已添加附加目录 ${homeGone}`);
    rmSync(homeGone, { recursive: true });
    expect(await run(OWNER_TURN, webui, 'dir rm ~/gone')).toBe(`已移除附加目录 ${homeGone}`);
    expect(extraOf(webui)).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin')(
    'macOS：目录只改了大小写之后照列出的写法删得掉；已删掉的目录给只差大小写的写法也删得掉',
    async () => {
      const [proj, gone] = ['Proj', 'Gone'].map(name => dir(join(dirs.base, 'code', name)));
      const { sm, run, extraOf } = await start();
      const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
      for (const path of [proj, gone]) await run(OWNER_TURN, webui, `dir add ${path}`);
      renameSync(proj, join(dirs.base, 'code', 'proj'));
      rmSync(gone, { recursive: true });
      expect(await run(OWNER_TURN, webui, `dir rm ${proj}`)).toBe(`已移除附加目录 ${proj}`);
      expect(await run(OWNER_TURN, webui, `dir rm ${join(dirs.base, 'code', 'gone')}`)).toBe(`已移除附加目录 ${gone}`);
      expect(extraOf(webui)).toBeUndefined();
    },
  );

  it('写法对得上的优先：挪走后原处换成链接、又把新位置加进来，照列出的写法只去掉旧的那条，新位置那条留着', async () => {
    const proj = dir(join(dirs.base, 'code', 'proj'));
    const moved = join(dir(join(dirs.base, 'vol')), 'proj');
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${proj}`);
    renameSync(proj, moved);
    symlinkSync(moved, proj);
    expect(await run(OWNER_TURN, webui, `dir add ${moved}`)).toBe(`已添加附加目录 ${moved}`);
    expect(await run(OWNER_TURN, webui, `dir rm ${proj}`)).toBe(`已移除附加目录 ${proj}`);
    expect(extraOf(webui)).toEqual([moved]);
  });

  it('写法里有 ..（绝对写法与 ~ 开头的写法）：只按磁盘上指的目录认，不在字面上消掉 .. 去对记下的写法；磁盘上取不到的什么都不去掉', async () => {
    const b = dir(join(dirs.user, 'code', 'b'));
    dir(join(dirs.user, 'other', 'b'));
    symlinkSync(dir(join(dirs.user, 'other', 'x')), join(dirs.user, 'code', 'lnk'));
    symlinkSync(dir(join(dirs.user, 'gone', 'x')), join(dirs.user, 'code', 'lnk2'));
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${b}`);
    for (const given of [
      `${join(dirs.user, 'code', 'lnk')}/../b`,
      '~/code/lnk/../b',
      // 磁盘上指的是 gone/b（不存在）、code/nope 不存在：字面上消掉 .. 都是记下的那一条
      '~/code/lnk2/../b',
      `${join(dirs.user, 'code', 'nope')}/../b`,
    ]) {
      expect(await run(OWNER_TURN, webui, `dir rm ${given}`), given).toBe(`附加目录里没有 ${given}`);
    }
    expect(extraOf(webui)).toEqual([b]);
  });

  it.skipIf(process.platform === 'win32')(
    '名字里带反斜杠接两个点的目录（反斜杠在这里是普通字符，不是分隔符）：从磁盘上删掉之后照记下的写法去得掉',
    async () => {
      const odd = dir(join(dirs.base, 'code', 'a\\..'));
      const { sm, svc } = await start();
      const place = sm.placeOf((await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id);
      expect(await svc.addDir(place, odd)).toEqual({ path: odd });
      rmSync(odd, { recursive: true });
      expect(await svc.removeDir(place, odd)).toBe(odd);
      expect(sm.getPlace(place.key)?.extraRoots).toBeUndefined();
    },
  );

  it('同时加一批、去掉一批：最后记下的正好是原有的加上加成了的、减去去掉了的', async () => {
    const { sm, svc } = await start();
    const place = sm.placeOf((await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id);
    const old = [0, 1, 2, 3, 4, 5].map(i => dir(join(dirs.base, 'old', String(i))));
    const fresh = [0, 1, 2, 3, 4, 5].map(i => dir(join(dirs.base, 'new', String(i))));
    for (const path of old) await svc.addDir(place, path);
    const results = await Promise.all(
      fresh.flatMap((path, i) => [
        svc.addDir(place, path).then(check => ({ added: 'path' in check ? path : undefined })),
        svc.removeDir(place, old[i]).then(removed => ({ removed })),
      ]),
    );
    const expected = new Set(old);
    for (const result of results) {
      if ('added' in result && result.added) expected.add(result.added);
      if ('removed' in result && result.removed) expected.delete(result.removed);
    }
    expect(new Set(sm.getPlace(place.key)?.extraRoots ?? [])).toEqual(expected);
    expect(expected).toEqual(new Set(fresh));
  });

  it('没有登记的工作区：加的时候判过之后抛错，去掉与写法不收的交回 undefined', async () => {
    const { svc } = await start();
    const proj = dir(join(dirs.base, 'code', 'p'));
    const none = { kind: 'workspace', key: 'workspace:zz-none' } as const;
    await expect(svc.addDir(none, proj)).rejects.toThrow('workspace:zz-none');
    expect(await svc.removeDir(none, proj)).toBeUndefined();
    expect(await svc.removeDir(none, 'code/p')).toBeUndefined();
  });

  it('给记下的目录的下级或上级：不算同一个目录，什么都不去掉', async () => {
    const a = dir(join(dirs.base, 'code', 'a'));
    const sub = dir(join(a, 'sub'));
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, webui, `dir add ${a}`);
    expect(await run(OWNER_TURN, webui, `dir rm ${sub}`)).toBe(`附加目录里没有 ${sub}`);
    expect(await run(OWNER_TURN, webui, `dir rm ${join(dirs.base, 'code')}`)).toBe(
      `附加目录里没有 ${join(dirs.base, 'code')}`,
    );
    expect(extraOf(webui)).toEqual([a]);
  });

  it('名字里带空格的目录：目录是一个词，加了引号才是整个名字；不加时多出来的词报错、什么都不变；列出来的写法带引号，照它去得掉', async () => {
    const spaced = dir(join(dirs.base, 'code', 'my proj'));
    dir(join(dirs.base, 'code', 'my'));
    const { sm, run, extraOf } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await run(OWNER_TURN, webui, `dir add ${spaced}`)).toBe(
      '未知子指令或多余参数：proj。输入 /help dir add 查看用法。',
    );
    expect(extraOf(webui)).toBeUndefined();
    expect(await run(OWNER_TURN, webui, `dir add "${spaced}"`)).toBe(`已添加附加目录 ${spaced}`);
    expect(extraOf(webui)).toEqual([spaced]);

    const listed = (await run(OWNER_TURN, webui, 'dir status')).split('\n').at(-1);
    expect(listed).toBe(dirWord(spaced, process.platform));
    expect(await run(OWNER_TURN, webui, `dir rm ${spaced}`)).toBe(
      '未知子指令或多余参数：proj。输入 /help dir rm 查看用法。',
    );
    expect(extraOf(webui)).toEqual([spaced]);
    expect(await run(OWNER_TURN, webui, `dir rm ${listed}`)).toBe(`已移除附加目录 ${spaced}`);
    expect(extraOf(webui)).toBeUndefined();
  });

  it('主目录的名字里带空格：列出来的主目录同样带引号，照它敲读得回同一个目录', async () => {
    const spaced = dir(join(dirs.base, 'code', 'my proj'));
    const { sm, run } = await start();
    const { workspace } = sm.addWorkspace(spaced);
    const inside = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui', workspace: workspace.id })).id;
    const [home] = (await run(OWNER_TURN, inside, 'dir status')).split('\n');
    expect(home).toBe(`主目录：${dirWord(spaced, process.platform)}`);
    expect(await run(OWNER_TURN, inside, `dir rm ${home.slice('主目录：'.length)}`)).toBe(`附加目录里没有 ${spaced}`);
  });

  it('附加目录是场所里的会话共用的：一个会话里加的，同一个工作区的另一个会话列得出、去得掉', async () => {
    const extra = dir(join(dirs.base, 'code', 'a'));
    const { paths, sm, run, extraOf } = await start();
    const one = (await sm.createSession({ name: 'one' }, { createdFrom: 'webui' })).id;
    const two = (await sm.createSession({ name: 'two' }, { createdFrom: 'webui' })).id;
    await run(OWNER_TURN, one, `dir add ${extra}`);
    expect(await run(OWNER_TURN, two, 'dir status')).toBe(`主目录：${paths.workspace}\n附加目录：\n${extra}`);
    expect(await run(OWNER_TURN, two, `dir rm ${extra}`)).toBe(`已移除附加目录 ${extra}`);
    expect(extraOf(one)).toBeUndefined();
  });

  it('子会话里敲，去掉的是它所在场所的', async () => {
    const extra = dir(join(dirs.base, 'code', 'a'));
    const { sm, run, extraOf } = await start();
    const project = await projectSession(sm, dir(join(dirs.base, 'code', 'main')));
    const child = (await sm.createChildSession(project, {})).id;
    await run(OWNER_TURN, project, `dir add ${extra}`);
    expect(await run(OWNER_TURN, child, `dir rm ${extra}`)).toBe(`已移除附加目录 ${extra}`);
    expect(extraOf(project)).toBeUndefined();
  });
});

describe('列出目录时的写法：照这台机器的分词规则，读回来是原来那一个词', () => {
  const logger: never = { child: () => logger } as never;
  const readBack = (form: string, windows: boolean) =>
    new CommandRegistry(logger, ref(), ref(), windows).parseCommand(`/x ${form}`);

  it.each<[dir: string, form: string]>([
    ['/a/b-c_d.e', '/a/b-c_d.e'],
    ['/a/two  spaces ', `'/a/two  spaces '`],
    ['/a/tab\tx', `'/a/tab\tx'`],
    ["/a/it's", String.raw`'/a/it'\''s'`],
    ['/a/q"q', `'/a/q"q'`],
    ['/a/back\\slash', `'/a/back\\slash'`],
  ])('macOS、Linux：%j 写成 %s', (dir, form) => {
    expect(dirWord(dir, 'darwin')).toBe(form);
    expect(dirWord(dir, 'linux')).toBe(form);
    expect(readBack(form, false)).toEqual({ name: 'x', args: [dir], raw: `/x ${form}` });
  });

  it.each<[dir: string, form: string]>([
    ['C:\\proj\\x', 'C:\\proj\\x'],
    ["C:\\it's", "C:\\it's"],
    ['C:\\My Files\\x', '"C:\\My Files\\x"'],
    ['C:\\My Files\\', '"C:\\My Files\\\\"'],
  ])('Windows：%j 写成 %s', (dir, form) => {
    expect(dirWord(dir, 'win32')).toBe(form);
    expect(readBack(form, true)).toEqual({ name: 'x', args: [dir], raw: `/x ${form}` });
  });
});

describe('加了就生效', () => {
  it('加了之后签发的凭据：owner 的一轮在工作区档可写附加目录里的路径', async () => {
    const extra = dir(join(dirs.base, 'code', 'proj'));
    const { sm, run, svc } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect((await svc.forCall(ownerTurn(webui))).allows('write', join(extra, 'a.md'))).toBe(false);
    await run(OWNER_TURN, webui, `dir add ${extra}`);
    expect((await svc.forCall(ownerTurn(webui))).allows('write', join(extra, 'a.md'))).toBe(true);
  });
});
