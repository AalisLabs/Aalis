import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { ACCESS_TIERS, type ReachCredential, type ReachRequest } from '../../packages/api-reach/src/index.js';
import { type SessionSettingsLayer, sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { t } from '../../packages/plugin-reach/src/texts.js';
import { resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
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
  startReach,
} from '../fixtures/reach-host.js';
import { editConfig } from '../helpers/edit-config.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 档位、免确认、要人批时与联网是触及插件的四项按会话设置：哪一层都没设时档位按受众（受众里有别人的会话是隔离档，别的是
// 工作区档）、不免确认、要人批时问、联网按档位；凭据每次按会话此刻
// 生效的值判，改了立即生效。子会话建立时照抄父会话此刻的值，之后固定：父会话改了不变，子会话里也改不了。/mode 列出档位，
// 带档位时改敲它的那个会话自己这一层，门槛与值的认法由会话设置判。隔离档里命令的上限是插件配置，签发凭据时现读。
// ════════════════════════════════════════════════════════════

const REACH = reachPlugin.name;
const MEMBER = { platform: 'onebot', userId: '30001' };
const OWNER_IM = { platform: 'onebot', userId: OWNER_QQ };
const GROUP = 'onebot:10000:group:20001';
/** 群成员与她的私聊 */
const MEMBER_PRIVATE = 'onebot:10000:private:30001';
/** owner 与她的私聊 */
const OWNER_PRIVATE = `onebot:10000:private:${OWNER_QQ}`;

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

/** 起触及（连同会话设置、一个群与两个私聊），再起指令插件；登记一个项目工作区并在里面建一个 owner 的会话 */
async function start() {
  const started = await startReach(dirs, {
    rooms: { [GROUP]: undefined, [MEMBER_PRIVATE]: undefined, [OWNER_PRIVATE]: undefined },
  });
  const { app, host } = started;
  apps.push(app);
  const bound = app.bind({ provide, commands, authority, sessionSettings });
  // 指令插件把网关声明为必需；这里直接调 run，给一份只满足「在场」的桩
  bound.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} } as never);
  await app.plugins.register(commandsPlugin, {});
  await pluginsSettled(app);
  const sm = host.sessionManager.use;
  const admin = () => bound.sessionSettings.use;
  const project = dir(join(dirs.base, 'proj'));
  const session = await projectSession(sm, project);
  /** 写触及的一项：缺省写这个会话自己那一层 */
  const set = (
    key: string,
    value: unknown,
    target: { sessionId: string } | { layer: SessionSettingsLayer } = { sessionId: session },
  ) => admin().update(target, { plugin: REACH, key, value });
  /** 触及的各项在一处的行：键 → 行 */
  const rowsOf = (target: Parameters<ReturnType<typeof admin>['rows']>[0]) =>
    Object.fromEntries(
      admin()
        .rows(target)
        .filter(row => row.plugin === REACH)
        .map(row => [row.key, row]),
    );
  /**
   * 以 who 为这一轮的人在 sessionId 里执行一行指令，回复取渲染后的文字。物理发言者缺省就是 who；注入的指令没有物理发言者，
   * 给 null。prefix 是指令前缀
   */
  const run = async (
    who: { platform: string; userId: string },
    sessionId: string,
    line: string,
    speaker: { platform: string; userId: string } | null = who,
    prefix = '/',
  ) => {
    const parsed = (bound.commands.use as CommandRegistry).parseCommand(`${prefix}${line}`);
    if (!parsed) throw new Error(`不是指令：${line}`);
    return String(
      toSource(
        await (bound.commands.use as CommandRegistry).run(parsed.name, {
          sessionId,
          platform: speaker?.platform ?? who.platform,
          userId: speaker?.userId,
          people: [who],
          args: parsed.args,
          raw: parsed.raw,
        }),
      ),
    );
  };
  return { ...started, sm, svc: host.reach.use, admin, project, session, set, rowsOf, run };
}

const write = (path: string): ReachRequest => ({ effect: 'write', path });

/** 沙箱里的命令此刻不另申请就联网：联网的判定不问就放行 */
const online = async (cred: ReachCredential) => (await cred.require([{ effect: 'network' }])).allowed;

/** require 的结果写成短码：allow，或不许时回给模型的话 */
async function verdict(cred: ReachCredential, request: ReachRequest): Promise<string> {
  const v = await cred.require([request]);
  return v.allowed ? 'allow' : v.message;
}

describe('四项设置', () => {
  it('登记成可按会话覆盖的项：档位在输入框旁，免确认在常用，另两项在高级；哪一层都没设时档位没有值（按受众，见下一条）、不免确认、要人批时问、联网按档位', async () => {
    const { rowsOf, session } = await start();
    const rows = rowsOf({ sessionId: session });
    expect(
      Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, [row.prominence, row.effective, row.source]])),
    ).toEqual({
      tier: ['composer', undefined, undefined],
      noConfirm: ['common', false, 'default'],
      onBoundary: ['advanced', 'ask', 'default'],
      network: ['advanced', 'tier', 'default'],
    });
  });

  it('档位哪一层都没设时按受众：群与别人的私聊是隔离档，owner 的会话、owner 的私聊、内部会话与在场所里新建的会话是工作区档；会话的行、新会话页的行、给模型的档位说明与 /mode 写出此刻在用的档位，全局那一行不写；任一层设了照它', async () => {
    const { app, svc, sm, rowsOf, run, session, set } = await start();
    const internal = (await sm.createSession({ name: '<内部>' })).id;
    const tierOf = (sessionId: string) => svc.boundaryOf(sessionId, 'onebot').tier;
    expect([GROUP, MEMBER_PRIVATE, OWNER_PRIVATE, session, internal].map(tierOf)).toEqual([
      'isolated',
      'isolated',
      'workspace',
      'workspace',
      'workspace',
    ]);
    const actual = (sessionId: string) => {
      const row = rowsOf({ sessionId }).tier;
      return row?.actual && [row.actual.value, resolveText(row.actual.label as TextRef, ['zh-CN'])];
    };
    expect(actual(GROUP)).toEqual(['isolated', '隔离']);
    expect(actual(session)).toEqual(['workspace', '工作区']);
    // 新会话页：在场所里新建的根会话由会话协议的客户端建，只有 owner 在
    const fresh = rowsOf({ newSession: { place: 'workspace:default' }, at: { platform: 'webui' } }).tier?.actual;
    expect(fresh && [fresh.value, resolveText(fresh.label as TextRef, ['zh-CN'])]).toEqual(['workspace', '工作区']);
    expect(rowsOf({ layer: { scope: 'global' } }).tier?.actual, '全局那一行没有受众').toBeUndefined();
    /** 给模型的环境说明的第一行 */
    const head = async (sessionId: string) => {
      const entry = app
        .bind({ contributions })
        .contributions.use.collect('agent:prompt')
        .find(each => each.key.startsWith(REACH) && each.key.endsWith('/environment'));
      const spec = entry?.spec as PromptContribution;
      const text = await spec.build({
        sessionId,
        platform: 'onebot',
        inputs: [],
        dryRun: false,
        tools: new Set(),
        messages: [],
      });
      return String(text).split('\n')[0];
    };
    expect(await head(GROUP)).toMatch(/^档位：隔离——/);
    expect(await head(session)).toMatch(/^档位：工作区——/);
    expect(await run(OWNER_IM, GROUP, 'mode')).toContain('这个会话的档位：隔离');
    await set('tier', 'workspace', { layer: { scope: 'global' } });
    expect([GROUP, MEMBER_PRIVATE].map(tierOf)).toEqual(['workspace', 'workspace']);
    expect(rowsOf({ sessionId: GROUP }).tier?.actual).toBeUndefined();
  });

  it('档位没设的群建子会话：子会话照抄此刻在用的隔离档，之后固定', async () => {
    const { svc, sm, admin, set } = await start();
    const child = (
      await sm.createChildSession(GROUP, { metadata: admin().childMetadata(GROUP, { platform: 'onebot' }) })
    ).id;
    await set('tier', 'full', { layer: { scope: 'global' } });
    expect(svc.boundaryOf(GROUP, 'onebot').tier).toBe('full');
    expect(svc.boundaryOf(child, 'onebot').tier).toBe('isolated');
  });

  it('档位的可选项就是契约里的五档，先后相同', async () => {
    const { rowsOf, session } = await start();
    expect(rowsOf({ sessionId: session }).tier?.field.options?.map(option => option.value)).toEqual([...ACCESS_TIERS]);
  });

  it('群同样有这四项；子会话里不列（建立时照抄，之后固定）', async () => {
    const { sm, rowsOf, session } = await start();
    const child = (await sm.createChildSession(session, {})).id;
    expect(Object.keys(rowsOf({ sessionId: GROUP })).sort()).toEqual(['network', 'noConfirm', 'onBoundary', 'tier']);
    expect(rowsOf({ sessionId: child })).toEqual({});
  });

  it('凭据按会话此刻生效的档位判：本会话层改了，同一张凭据的下一次判定就按新的；全局层同样生效', async () => {
    const { svc, project, session, set } = await start();
    const cred = await svc.forCall(ownerTurn(session));
    const inProject = join(project, 'a.txt');
    expect([cred.exec, await allows(cred, 'write', inProject)]).toEqual(['sandbox', true]);

    await set('tier', 'readonly');
    expect([cred.exec, await allows(cred, 'write', inProject)]).toEqual(['sandbox', false]);
    await set('tier', 'off');
    expect(cred.exec).toBe('none');

    await set('tier', null);
    await set('tier', 'full', { layer: { scope: 'global' } });
    expect(cred.exec).toBe('host');
  });

  it('boundaryOf 回这个会话此刻生效的档位与审批设置：改了下一次读就是新的；会话没有出生平台时平台档按给的平台取', async () => {
    const { svc, session, set } = await start();
    expect(svc.boundaryOf(session, OWNER_TURN.platform)).toEqual({
      tier: 'workspace',
      onBoundary: 'ask',
      noConfirm: false,
    });
    await set('onBoundary', 'deny');
    await set('noConfirm', true);
    await set('tier', 'readonly', { layer: { scope: 'platform', platform: 'zz-other' } });
    expect(svc.boundaryOf(session, OWNER_TURN.platform)).toEqual({
      tier: 'workspace',
      onBoundary: 'deny',
      noConfirm: true,
    });
    expect(svc.boundaryOf(session, 'zz-other')).toEqual({ tier: 'readonly', onBoundary: 'deny', noConfirm: true });
  });

  it('会话没有出生平台时按这次调用的入口平台取平台档：凭据与 /mode 列出的都按它', async () => {
    const { svc, run, project, session, set } = await start();
    await set('tier', 'readonly', { layer: { scope: 'platform', platform: OWNER_TURN.platform } });
    const cred = await svc.forCall(ownerTurn(session));
    expect(await allows(cred, 'write', join(project, 'a.txt'))).toBe(false);
    expect(await run(OWNER_TURN, session, 'mode')).toContain('这个会话的档位：只读');
  });

  it('要人批时：问时回「要 owner 批准」，设成直接拒绝后回「要人批时直接拒绝」', async () => {
    const { svc, session, set } = await start();
    const cred = await svc.forCall(ownerTurn(session));
    const outside = write(join(dirs.base, 'elsewhere', 'a.txt'));
    expect(await verdict(cred, outside)).toContain('要 owner 批准');
    await set('onBoundary', 'deny');
    expect(await verdict(cred, outside)).toContain('要人批时直接拒绝');
  });

  it('联网：按档位时工作区档联网；设成关就不联网，只读档与隔离档设成开就联网', async () => {
    const { svc, session, set } = await start();
    const cred = await svc.forCall(ownerTurn(session));
    expect(await online(cred)).toBe(true);
    await set('network', 'off');
    expect(await online(cred)).toBe(false);
    await set('network', 'on');
    for (const tier of ['readonly', 'isolated']) {
      await set('tier', tier);
      expect(await online(cred), tier).toBe(true);
    }
  });

  it('联网的说明与 /mode 列出的隔离档写的是现在的做法：隔离档默认不联网、可以设成开，管命令、插网址图片与按网址下载，命令联网只经本机的公网代理；英文的同样写', async () => {
    const { rowsOf, run, session } = await start();
    const description = rowsOf({ sessionId: session }).network?.field.description as TextRef;
    const isolated = (await run(OWNER_TURN, session, 'mode')).split('\n').find(line => line.startsWith('isolated（'));
    expect(isolated).toContain('命令在沙箱里跑，默认不联网；');
    expect(resolveText(description, ['zh-CN'])).toContain(
      '（工作区档开，只读与隔离档关）。联网时命令只经本机的公网代理出网',
    );
    expect(resolveText(t('tierIsolatedSummary'), ['en'])).toContain('offline by default;');
    expect(resolveText(description, ['en'])).toContain(
      '(on for workspace, off for read-only and isolated). Online commands go out only through the local public proxy',
    );
    expect(resolveText(description, ['zh-CN'])).toContain(
      '沙箱里的命令、往文档里插网址图片与按网址下载不另申请时联不联网',
    );
    expect(resolveText(description, ['en'])).toContain(
      'whether sandboxed commands, inserting an image from a URL into a document and downloading from a URL go online without a separate request',
    );
    for (const text of [resolveText(description, ['zh-CN']), isolated, resolveText(description, ['en'])]) {
      expect(text).not.toMatch(/要等|until commands|只管命令|Commands only/);
    }
  });

  it('子会话建立时照抄父会话此刻的三项，之后固定：父会话改了不变；在子会话里敲 /mode、父会话经 setAs 改子会话都被拒', async () => {
    const { svc, sm, admin, run, project, session, set } = await start();
    await set('tier', 'readonly');
    await set('onBoundary', 'deny');
    await set('network', 'on');
    const child = (
      await sm.createChildSession(session, { metadata: admin().childMetadata(session, { platform: 'webui' }) })
    ).id;
    await set('tier', 'workspace');
    await set('onBoundary', 'ask');
    await set('network', 'off');
    expect(await run(OWNER_TURN, child, 'mode full')).toContain('档位（tier）在子会话里固定');
    for (const [key, value] of [
      ['tier', 'full'],
      ['onBoundary', 'ask'],
      ['network', 'off'],
    ]) {
      const receipt = await admin().setAs([OWNER_TURN], child, `${REACH}/${key}`, value as string);
      expect(receipt.ok, key).toBe(false);
    }
    const cred = await svc.forCall(ownerTurn(child));
    expect(await allows(cred, 'write', join(project, 'a.txt'))).toBe(false);
    expect(await verdict(cred, write(join(dirs.base, 'elsewhere', 'a.txt')))).toContain('要人批时直接拒绝');
    expect(await online(cred)).toBe(true);
  });
});

describe('认不出的值按最窄的算', () => {
  /** 全局这一层写最宽的，群会话自己那一层直接写进会话记录（经界面与指令写的保存时就拒） */
  async function broken(values: Record<string, unknown>) {
    const started = await start();
    const { set, sm } = started;
    for (const [key, value] of Object.entries({ tier: 'full', noConfirm: true, onBoundary: 'ask', network: 'on' })) {
      await set(key, value, { layer: { scope: 'global' } });
    }
    expect(started.svc.boundaryOf(GROUP, 'onebot')).toEqual({ tier: 'full', noConfirm: true, onBoundary: 'ask' });
    await sm.updateSession(GROUP, {
      metadata: {
        'session-settings': { values: Object.entries(values).map(([key, value]) => ({ plugin: REACH, key, value })) },
      },
    });
    return started;
  }
  const WRONG = { tier: 'isolate', noConfirm: 'no', onBoundary: 'refuse' };
  const NARROWEST = { tier: 'off', noConfirm: false, onBoundary: 'deny' };

  it('群会话那一层写坏，不取全局更宽的值：档位按关闭、免确认按否、要人批时按直接拒绝；凭据与 /mode 一致', async () => {
    const { svc, run } = await broken(WRONG);
    expect(svc.boundaryOf(GROUP, 'onebot')).toEqual(NARROWEST);
    const cred = await svc.forCall({ sessionId: GROUP, ...OWNER_IM, people: [OWNER_IM], inbound: {} });
    expect(cred.exec).toBe('none');
    expect(await run(OWNER_IM, GROUP, 'mode')).toContain('这个会话的档位：关闭');
  });

  it('联网写坏按关：全局设成开的工作区档也不联网', async () => {
    const { svc } = await broken({ tier: 'workspace', network: 'yes' });
    const cred = await svc.forCall({ sessionId: GROUP, ...OWNER_IM, people: [OWNER_IM], inbound: {} });
    expect(cred.exec).toBe('sandbox');
    expect(await online(cred)).toBe(false);
  });

  it('从写坏的会话建子会话：照抄坏值，子会话里同样按最窄的算', async () => {
    const { svc, sm, admin } = await broken(WRONG);
    const metadata = admin().childMetadata(GROUP, { platform: 'onebot' });
    const child = (await sm.createChildSession(GROUP, { metadata })).id;
    expect(svc.boundaryOf(child, 'onebot')).toEqual(NARROWEST);
  });

  it('全局这一层写坏：插件照常激活，按最窄的算，不按受众、也不取作者默认', async () => {
    const { app, store, host } = await start();
    const config = { ...WRONG, network: 'yes' };
    store.setPluginConfig(REACH, config);
    await app.plugins.reload(REACH, { config });
    expect(app.plugins.getPlugin(REACH)?.state).toBe('active');
    expect(host.reach.use.boundaryOf(GROUP, 'onebot')).toEqual(NARROWEST);
  });
});

describe('隔离档里命令的上限', () => {
  it('四项改了不重载插件：之后签发的凭据按新的，已经签发的照原来的', async () => {
    const { app, svc, set, session } = await start();
    await editConfig(app, REACH, {});
    await set('tier', 'isolated');
    const before = await svc.forCall(ownerTurn(session));
    const defaults = { seconds: 1800, cpuSeconds: 600, bytes: 1024 * 1024 * 1024, entries: 50_000 };
    expect(before.limits).toMatchObject(defaults);

    const limits = { limitSeconds: 60, limitCpuSeconds: 30, limitFolderMegabytes: 2, limitFolderEntries: 300 };
    expect(await editConfig(app, REACH, limits), '重载了').toBe(false);
    expect((await svc.forCall(ownerTurn(session))).limits).toMatchObject({
      seconds: 60,
      cpuSeconds: 30,
      bytes: 2 * 1024 * 1024,
      entries: 300,
    });
    expect(before.limits).toMatchObject(defaults);
  });
});

describe('/mode', () => {
  it('不带参数：列出这个会话此刻的档位与五档的说明', async () => {
    const { run, session } = await start();
    const listed = await run(OWNER_TURN, session, 'mode');
    expect(listed).toContain('这个会话的档位：工作区');
    for (const tier of ACCESS_TIERS) expect(listed, tier).toContain(`${tier}（`);
    expect(listed.split('\n').at(-1)).toBe('改这个会话的档位：/mode <档位的名字>');
  });

  it('指令前缀在运行中改了：改档位的写法跟着新的前缀', async () => {
    const { app, run, session } = await start();
    await app.plugins.reload(commandsPlugin.name, { config: { commandPrefix: '' } });
    await pluginsSettled(app);
    expect((await run(OWNER_TURN, session, 'mode', OWNER_TURN, '')).split('\n').at(-1)).toBe(
      '改这个会话的档位：mode <档位的名字>',
    );
  });

  it('owner 在群里敲 /mode readonly：改的是这个群会话自己那一层，场所与全局不变，凭据随之', async () => {
    const { svc, run, rowsOf } = await start();
    const cred = await svc.forCall({ sessionId: GROUP, ...OWNER_IM, people: [OWNER_IM], inbound: {} });
    const inHome = join(cred.home ?? '', 'x.txt');
    expect(await allows(cred, 'write', inHome)).toBe(true);
    await run(OWNER_IM, GROUP, 'mode readonly');
    expect(rowsOf({ sessionId: GROUP }).tier?.value).toBe('readonly');
    expect(rowsOf({ layer: { scope: 'place', key: 'onebot:group:20001' } }).tier?.value).toBeUndefined();
    expect(rowsOf({ layer: { scope: 'global' } }).tier?.value).toBeUndefined();
    expect(await allows(cred, 'write', inHome)).toBe(false);
  });

  it('owner 建的定时任务注入的 /mode readonly（没有物理发言者）按这一轮的人改：群会话那一层改成只读', async () => {
    const { run, rowsOf } = await start();
    await run(OWNER_IM, GROUP, 'mode readonly', null);
    expect(rowsOf({ sessionId: GROUP }).tier?.value).toBe('readonly');
  });

  it('不够门槛的人敲被拒，回会话设置给的原因，值不变；不认识的档位名被拒', async () => {
    const { run, rowsOf } = await start();
    expect(await run(MEMBER, GROUP, 'mode full')).toContain('权限不足');
    expect(rowsOf({ sessionId: GROUP }).tier?.value).toBeUndefined();
    expect(await run(OWNER_IM, GROUP, 'mode zz-none')).toContain('的值不合法');
    expect(rowsOf({ sessionId: GROUP }).tier?.value).toBeUndefined();
  });
});
