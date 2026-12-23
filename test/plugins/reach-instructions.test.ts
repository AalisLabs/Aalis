import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent, type PromptContribution } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import { guardField } from '../../packages/plugin-reach/src/guards.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { projectInstructions } from '../../packages/plugin-reach/src/instructions.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type Logger, summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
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
import { plainPath } from '../helpers/plain-path.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 项目指令文件：工作区（含默认工作区）的会话与它们的子会话里，每层目录取插件配置 instructionFiles 里第一个存在的文件，按层次拼进
// 提示词，全局的 AALIS.md（存储里触及的内容目录）放在最前；聊天窗口的会话不带，这个会话自己读不到的（关闭档、指向读写都要批的
// 路径）不带。项目根在用户主目录里面的，从用户主目录往下到项目根各取一份，默认工作区与主目录之外的项目不往上找。全局的到项目根
// 那几层放在历史之前；项目根往下到当前目录的那几层另一块，放在历史之后，cd 不改历史之前的部分。一轮中间她用文件工具碰到项目根
// 下面别的目录时，那几层在下一次模型调用之前接在最后，已经发过的不动。文件里的 @路径 把那个文件一并带上。
// /init 让她在项目根写 AALIS.md：以敲它的人的身份起一轮带说明的输入，写这个文件照判定，全机档之外要申请。
// ════════════════════════════════════════════════════════════

/** 打开这个文件之前先做完的一步 */
const opening: { path?: string; before?(): Promise<unknown> } = {};
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const open = async (...args: Parameters<typeof fs.open>) => {
    if (opening.path && plainPath(args[0]).endsWith(opening.path)) await opening.before?.();
    return fs.open(...args);
  };
  return { ...fs, open };
});

const REACH = reachPlugin.name;
const MEMBER = { platform: 'onebot', userId: '30001' };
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
  opening.path = undefined;
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 写一个文件，连同上级目录 */
function put(path: string, text: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** 收下 warn 的日志器 */
function warnings() {
  const warns: unknown[][] = [];
  const logger: Logger = { ...silentLogger(), warn: (...args) => void warns.push(args), child: () => logger };
  return { warns, logger };
}

/**
 * 起触及（reach 是它的配置）与指令插件；网关的桩记下注入的入站。项目目录是用户主目录下的 proj。preset 预置会话表与场所记录
 */
async function start(
  reach: Record<string, unknown> = {},
  preset: Pick<NonNullable<Parameters<typeof startReach>[1]>, 'stored' | 'places' | 'logger'> = {},
) {
  const started = await startReach(dirs, { rooms: { [GROUP]: undefined, [OWNER_DM]: undefined }, reach, ...preset });
  const { app, host } = started;
  apps.push(app);
  const bound = app.bind({ provide, commands, authority, contributions, sessionSettings });
  const injected: IncomingMessage[] = [];
  /** 为真时网关的桩记下之后抛错：起这一轮失败 */
  const gate = { fail: false };
  bound.provide.use(gateway, {
    ingressMessage: async (message: IncomingMessage) => {
      injected.push(message);
      if (gate.fail) throw new Error('起不了');
    },
    dispatchOutbound: async () => {},
  } as never);
  await app.plugins.register(commandsPlugin, {});
  await pluginsSettled(app);
  const sm = host.sessionManager.use;
  const project = dir(join(dirs.user, 'proj'));
  const session = await projectSession(sm, project);
  /** 这个会话在 platform（缺省 webui）上的一轮里，局部 id 为 id 的那份贡献交给模型的各块，没有时为 null */
  const built = async (id: string, sessionId: string, platform: string, signal?: AbortSignal) => {
    const entry = bound.contributions.use.collect('agent:prompt').find(each => each.key === `${REACH}/${id}`);
    const spec = entry?.spec as PromptContribution | undefined;
    if (!spec) throw new Error(`没有登记 ${id}`);
    expect(spec.anchor).toBe(id === 'instructions' ? 'knowledge' : 'turn-context');
    const view = { sessionId, platform, inputs: [], signal, dryRun: false, tools: new Set<string>(), messages: [] };
    return (await spec.build(view)) as readonly string[] | null;
  };
  /** 放在历史之前的项目指令：全局的与项目根那一层 */
  const instructions = (sessionId = session, platform = 'webui', signal?: AbortSignal) =>
    built('instructions', sessionId, platform, signal);
  /** 放在历史之后的项目指令：项目根往下到当前目录的那几层 */
  const dirInstructions = (sessionId = session, platform = 'webui') => built('dir-instructions', sessionId, platform);
  /** 以 who 的身份在 sessionId 里执行一行指令；userId 为 undefined 时是注入的指令 */
  const run = async (who: { platform: string; userId?: string }, sessionId: string, line: string) => {
    const parsed = (bound.commands.use as CommandRegistry).parseCommand(`/${line}`);
    if (!parsed) throw new Error(`不是指令：${line}`);
    return String(
      toSource(
        await (bound.commands.use as CommandRegistry).run(parsed.name, {
          sessionId,
          platform: who.platform,
          ...(who.userId === undefined ? {} : { userId: who.userId }),
          people: [{ platform: who.platform, userId: who.userId ?? 'console' }],
          sessionType: 'private',
          args: parsed.args,
          raw: parsed.raw,
          skipConfirm: who.userId === undefined,
        }),
      ),
    );
  };
  /** 全局的 AALIS.md：存储的 self 根下触及的内容目录 */
  const global = join(dirs.data, 'self', 'reach', 'AALIS.md');
  /** 改这个会话的一项触及设置（档位或要人批时） */
  const setReach = (key: 'tier' | 'onBoundary', value: string) =>
    bound.sessionSettings.use.update({ sessionId: session }, { plugin: REACH, key, value });
  const setTier = (tier: string) => setReach('tier', tier);
  /** 在 webui 平台那一层设档位：没有出生平台的会话从 webui 进来时按它 */
  const setWebuiTier = (tier: string) =>
    bound.sessionSettings.use.update(
      { layer: { scope: 'platform', platform: 'webui' } },
      { plugin: REACH, key: 'tier', value: tier },
    );
  return {
    app,
    host,
    sm,
    project,
    session,
    instructions,
    dirInstructions,
    run,
    injected,
    gate,
    global,
    setTier,
    setReach,
    setWebuiTier,
    setLevel: (who: { platform: string; userId: string }, level: number) =>
      (bound.authority.use as AuthorityManager).setUserLevel(who, level),
  };
}

describe('项目指令文件', () => {
  it('从项目根往下到当前目录，每层取列表里第一个存在的文件，按层次拼，全局的在最前；项目根往下的那几层放在历史之后', async () => {
    const { sm, project, session, instructions, dirInstructions, global } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    put(join(project, 'AGENTS.md'), '根的另一份，有 AALIS.md 时不取');
    put(join(project, 'a', 'AGENTS.md'), 'a 的指令');
    mkdirSync(join(project, 'a', 'b', 'c'), { recursive: true });
    put(join(project, 'a', 'b', 'c', 'AALIS.md'), 'c 的指令');
    put(join(project, 'other', 'AALIS.md'), '不在当前目录这条路上');
    put(global, '全局的指令');
    expect(await dirInstructions()).toBeNull();
    await sm.setCurrentDir(session, join(project, 'a', 'b', 'c'));
    expect(await instructions()).toEqual([
      `全局指令（${global}）：\n全局的指令`,
      `项目指令（${join(project, 'AALIS.md')}）：\n根的指令`,
    ]);
    expect(await dirInstructions()).toEqual([
      `项目指令（${join(project, 'a', 'AGENTS.md')}）：\na 的指令`,
      `项目指令（${join(project, 'a', 'b', 'c', 'AALIS.md')}）：\nc 的指令`,
    ]);
  });

  it('当前目录不在项目根里时没有往下的那几层；没有任何指令文件时不交料', async () => {
    const { sm, project, session, instructions, dirInstructions } = await start();
    expect(await instructions()).toBeNull();
    put(join(project, 'AALIS.md'), '根的指令');
    const elsewhere = dir(join(dirs.base, 'elsewhere'));
    put(join(elsewhere, 'AALIS.md'), '别处的');
    await sm.setCurrentDir(session, elsewhere);
    expect(await instructions()).toEqual([`项目指令（${join(project, 'AALIS.md')}）：\n根的指令`]);
    expect(await dirInstructions()).toBeNull();
    // 项目根的上级同样不在项目根里：当前目录在那里时，它那一份只在往上找的几层里
    put(join(dirs.user, 'AALIS.md'), '上级的');
    await sm.setCurrentDir(session, dirs.user);
    expect(await instructions()).toEqual([
      `项目指令（${join(dirs.user, 'AALIS.md')}）：\n上级的`,
      `项目指令（${join(project, 'AALIS.md')}）：\n根的指令`,
    ]);
    expect(await dirInstructions()).toBeNull();
  });

  it('按配置的列表与它的先后取：默认不读 CLAUDE.md，加进列表才读', async () => {
    const files = async (instructionFiles?: string[]) => {
      const { project, instructions } = await start(instructionFiles ? { instructionFiles } : {});
      put(join(project, 'AALIS.md'), 'aalis');
      put(join(project, 'AGENTS.md'), 'agents');
      put(join(project, 'CLAUDE.md'), 'claude');
      return instructions();
    };
    expect(await files()).toEqual([expect.stringContaining('aalis')]);
    expect(await files(['AGENTS.md', 'AALIS.md'])).toEqual([expect.stringContaining('agents')]);
    expect(await files(['CLAUDE.md'])).toEqual([expect.stringContaining('claude')]);
  });

  it('只认文件：与列表里的名字同名的目录不算存在，取下一个', async () => {
    const { project, instructions } = await start();
    mkdirSync(join(project, 'AALIS.md'));
    put(join(project, 'AGENTS.md'), 'agents');
    expect(await instructions()).toEqual([expect.stringContaining('agents')]);
  });

  it('当前目录被换成了文件：那一层没有，上面的照取；某一层读不了（没有权限）时只少那一层，记一条 warn', async () => {
    const { warns, logger } = warnings();
    const { sm, project, session, instructions, dirInstructions } = await start({}, { logger });
    put(join(project, 'AALIS.md'), '根的指令');
    put(join(project, 'a', 'b', 'AALIS.md'), 'b 的指令');
    const a = join(project, 'a');
    await sm.setCurrentDir(session, join(a, 'b'));
    rmSync(a, { recursive: true });
    writeFileSync(a, '');
    warns.length = 0;
    expect(await instructions()).toEqual([expect.stringContaining('根的指令')]);
    expect(await dirInstructions()).toBeNull();
    expect(warns).toEqual([]);
    rmSync(a);
    put(join(a, 'b', 'AALIS.md'), 'b 的指令');
    chmodSync(put(join(a, 'AALIS.md'), 'a 的指令'), 0o000);
    warns.length = 0;
    expect(await dirInstructions()).toEqual([expect.stringContaining('b 的指令')]);
    expect(warns).toEqual([[expect.stringContaining(a), expect.anything()]]);
  });

  it('档位按这一轮的入口平台取：webui 那一层设成关闭档时，从 webui 进来的一轮不带项目的', async () => {
    const { project, instructions, setWebuiTier } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    await setWebuiTier('off');
    expect(await instructions()).toBeNull();
    expect(await instructions(undefined, 'zz-other')).toEqual([expect.stringContaining('根的指令')]);
  });

  it('默认工作区的会话与它的子会话照样带：全局的、默认工作区目录那一层，往下到当前目录的各层', async () => {
    const { sm, instructions, dirInstructions, global } = await start();
    const workspace = join(dirs.data, 'workspace');
    put(global, '全局的指令');
    put(join(workspace, 'AALIS.md'), '默认工作区的指令');
    put(join(workspace, 'a', 'AGENTS.md'), 'a 的指令');
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    const child = (await sm.createChildSession(webui, {})).id;
    for (const id of [webui, child]) {
      await sm.setCurrentDir(id, join(workspace, 'a'));
      expect(await instructions(id)).toEqual([
        `全局指令（${global}）：\n全局的指令`,
        `项目指令（${join(workspace, 'AALIS.md')}）：\n默认工作区的指令`,
      ]);
      expect(await dirInstructions(id)).toEqual([`项目指令（${join(workspace, 'a', 'AGENTS.md')}）：\na 的指令`]);
    }
  });

  it.each([
    ['群', GROUP],
    ['owner 自己的私聊', OWNER_DM],
  ])('聊天窗口的会话与它的子会话不带：%s', async (_name, room) => {
    const { host, sm, instructions, dirInstructions, global } = await start();
    put(global, '全局的指令');
    const home = host.reach.use.homeOf(sm.placeOf(room));
    put(join(home, 'AALIS.md'), '窗口文件夹里的');
    put(join(home, 'a', 'AALIS.md'), '窗口文件夹的 a 里的');
    const child = (await sm.createChildSession(room, {})).id;
    for (const id of [room, child]) {
      await sm.setCurrentDir(id, join(home, 'a'));
      expect(await instructions(id)).toBeNull();
      expect(await dirInstructions(id)).toBeNull();
    }
  });

  it('子会话随根会话的场所，按它自己的当前目录取', async () => {
    const { sm, project, session, instructions, dirInstructions } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    put(join(project, 'sub', 'AALIS.md'), 'sub 的指令');
    const child = await sm.createChildSession(session, {});
    await sm.setCurrentDir(child.id, join(project, 'sub'));
    expect(await instructions(child.id)).toEqual([expect.stringContaining('根的指令')]);
    expect(await dirInstructions(child.id)).toEqual([expect.stringContaining('sub 的指令')]);
    expect(await dirInstructions()).toBeNull();
  });

  it('子会话带不带不看子代理的类型，也不看隔了几层', async () => {
    const { sm, project, session, instructions } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    let parent = session;
    for (const type of ['general', '自己加的类型', undefined]) {
      parent = (await sm.createChildSession(parent, { metadata: type ? { subagent: { type } } : {} })).id;
      expect(await instructions(parent), type).toEqual([expect.stringContaining('根的指令')]);
    }
  });

  async function startWithStoredChild(parentId: string) {
    const project = join(dirs.user, 'proj');
    const row = { children: [], status: 'waiting', createdAt: 1, updatedAt: 1 };
    const stored = {
      root: { ...row, id: 'root', workspace: 'w1', currentDir: join(project, 'a') },
      child: { ...row, id: 'child', parentId, currentDir: join(project, 'b') },
    };
    const place = { key: 'workspace:w1', kind: 'workspace', root: project, createdAt: 1, updatedAt: 1 };
    const { sm, instructions, dirInstructions } = await start({}, { stored, places: { [place.key]: place } });
    put(join(project, 'AALIS.md'), '根的指令');
    put(join(project, 'a', 'AALIS.md'), 'a 的指令');
    put(join(project, 'b', 'AALIS.md'), 'b 的指令');
    expect(sm.getSession('child')?.parentId).toBe(parentId);
    return { instructions, dirInstructions };
  }

  it('读表时父记录缺失，子会话取不到项目指令和目录指令', async () => {
    const { instructions, dirInstructions } = await startWithStoredChild('missing');
    expect(await instructions('child')).toBeNull();
    expect(await dirInstructions('child')).toBeNull();
  });

  it('读表时父记录漏列子会话，子会话取得项目指令，并按自己的当前目录取目录指令', async () => {
    const { instructions, dirInstructions } = await startWithStoredChild('root');
    expect(await instructions('child')).toEqual([expect.stringContaining('根的指令')]);
    expect(await dirInstructions('root')).toEqual([expect.stringContaining('a 的指令')]);
    expect(await dirInstructions('child')).toEqual([expect.stringContaining('b 的指令')]);
  });

  it('这个会话自己读不到的不带：指向读写都要批的路径的不带，关闭档里项目的都不带（全局的照带）', async () => {
    const { sm, session, project, instructions, dirInstructions, global, setTier } = await start();
    const key = put(join(dirs.user, '.ssh', 'id_ed25519'), 'PRIVATE KEY');
    symlinkSync(key, join(project, 'AALIS.md'));
    put(join(project, 'a', 'AALIS.md'), 'a 的指令');
    symlinkSync(key, join(dir(join(project, 'a', 'b')), 'AALIS.md'));
    await sm.setCurrentDir(session, join(project, 'a', 'b'));
    expect(await instructions()).toBeNull();
    expect(await dirInstructions()).toEqual([expect.stringContaining('a 的指令')]);
    put(global, '全局的指令');
    put(join(project, 'AGENTS.md'), '有 AALIS.md 时不取');
    expect(await instructions()).toEqual([`全局指令（${global}）：\n全局的指令`]);
    await setTier('off');
    expect(await instructions()).toEqual([`全局指令（${global}）：\n全局的指令`]);
    expect(await dirInstructions()).toBeNull();
  });
});

describe('往上找', () => {
  /** 在 root 登记一个项目工作区，交回里面的一个会话 */
  const inProject = async ({ sm }: Awaited<ReturnType<typeof start>>, root: string) => {
    const session = await projectSession(sm, dir(root));
    expect(sm.placeOf(session).kind).toBe('workspace');
    return session;
  };

  it('项目根在用户主目录里面：从用户主目录往下到项目根各取一份，两种文件名各层单独挑，全局的在最前', async () => {
    const started = await start();
    const { instructions, dirInstructions, sm, global } = started;
    const { user } = dirs;
    const root = join(user, 'code', 'team', 'app');
    const session = await inProject(started, root);
    put(global, '全局的指令');
    put(join(user, 'AGENTS.md'), '主目录的');
    put(join(user, 'code', 'AALIS.md'), 'code 的');
    put(join(user, 'code', 'AGENTS.md'), 'code 的另一份，有 AALIS.md 时不取');
    put(join(root, 'AGENTS.md'), '项目根的');
    put(join(root, 'a', 'AALIS.md'), 'a 的');
    put(join(user, 'other', 'AALIS.md'), '不在这条路上');
    await sm.setCurrentDir(session, join(root, 'a'));
    expect(await instructions(session)).toEqual([
      `全局指令（${global}）：\n全局的指令`,
      `项目指令（${join(user, 'AGENTS.md')}）：\n主目录的`,
      `项目指令（${join(user, 'code', 'AALIS.md')}）：\ncode 的`,
      `项目指令（${join(root, 'AGENTS.md')}）：\n项目根的`,
    ]);
    expect(await dirInstructions(session)).toEqual([`项目指令（${join(root, 'a', 'AALIS.md')}）：\na 的`]);
  });

  it('项目根不在用户主目录里面：从项目根开始，上级的不取', async () => {
    const started = await start();
    const root = join(dirs.base, 'srv', 'app');
    const session = await inProject(started, root);
    put(join(dirs.base, 'AALIS.md'), '别人写得了的');
    put(join(dirs.base, 'srv', 'AGENTS.md'), '也是别人写得了的');
    put(join(dirs.user, 'AALIS.md'), '主目录的');
    put(join(root, 'AALIS.md'), '项目根的');
    expect(await started.instructions(session)).toEqual([`项目指令（${join(root, 'AALIS.md')}）：\n项目根的`]);
  });

  it('默认工作区只从它自己的目录开始：数据目录在用户主目录里的一个仓库里时，仓库与主目录的都不取', async () => {
    const repo = join(dirs.user, 'repo');
    dirs = { ...dirs, data: dir(join(repo, 'data')) };
    const { sm, instructions } = await start();
    put(join(dirs.user, 'AALIS.md'), '主目录的');
    put(join(repo, 'AGENTS.md'), '仓库自己的开发说明');
    const own = put(join(dirs.data, 'workspace', 'AALIS.md'), '默认工作区的');
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await instructions(webui)).toEqual([`项目指令（${own}）：\n默认工作区的`]);
  });

  it('上级的某一层、全局的那一份读不了（没有权限）：只少它，项目根自己的照带，各记一条 warn', async () => {
    const { warns, logger } = warnings();
    const { instructions, project, global } = await start({}, { logger });
    const own = put(join(project, 'AALIS.md'), '项目根的');
    chmodSync(put(join(dirs.user, 'AALIS.md'), '主目录的'), 0o000);
    chmodSync(put(global, '全局的指令'), 0o000);
    warns.length = 0;
    expect(await instructions()).toEqual([`项目指令（${own}）：\n项目根的`]);
    expect(warns).toEqual([
      [expect.stringContaining('全局'), expect.anything()],
      [expect.stringContaining(dirs.user), expect.anything()],
    ]);
  });

  it('上级的与项目根的同一个判定：读不到的那一层不带、别的照带；隔离档读不到项目外面，关闭档都读不到', async () => {
    const started = await start();
    const { instructions, project, setTier, global } = started;
    const key = put(join(dirs.user, '.ssh', 'id_ed25519'), 'PRIVATE KEY');
    const root = join(project, 'in', 'app');
    const session = await inProject(started, root);
    put(global, '全局的指令');
    put(join(dirs.user, 'AALIS.md'), '主目录的');
    symlinkSync(key, join(project, 'AALIS.md'));
    put(join(root, 'AALIS.md'), '项目根的');
    const texts = async (id: string) => (await instructions(id))?.map(block => block.split('\n')[1]);
    expect(await texts(session)).toEqual(['全局的指令', '主目录的', '项目根的']);
    // 档位设在 start 建的那个会话上：它的项目根是 proj，那一份链接到密钥
    rmSync(join(project, 'AALIS.md'));
    put(join(project, 'AALIS.md'), 'proj 的');
    await setTier('isolated');
    expect(await texts(started.session)).toEqual(['全局的指令', 'proj 的']);
    await setTier('off');
    expect(await texts(started.session)).toEqual(['全局的指令']);
  });
});

it('一轮开头取这几块时停下的（到时限、这一轮被停下）：以中止的原因抛出，不接着看', async () => {
  const { instructions, project, session } = await start();
  put(join(project, 'AALIS.md'), '根的指令');
  await expect(instructions(session, 'webui', AbortSignal.abort(new Error('停下')))).rejects.toThrow('停下');
});

describe('@路径 引用', () => {
  /** 起好之后按路径（相对项目根，或绝对的）写文件；text 是放在历史之前的那几块接起来的 */
  async function withFiles(files: Record<string, string>, logger?: Logger) {
    const started = await start({}, logger && { logger });
    for (const [path, text] of Object.entries(files))
      put(path.startsWith('/') ? path : join(started.project, path), text);
    return { ...started, text: async () => ((await started.instructions()) ?? []).join('\n') };
  }
  const times = (text: string, part: string) => text.split(part).length - 1;

  it('相对路径按写着它的那个文件所在的目录算，另认 ~/ 与绝对路径；被引用的文件里的引用照样认', async () => {
    const { text, sm, session, project, dirInstructions } = await withFiles({
      'AALIS.md': `先看 @docs/style.md 与 @~/notes/mine.md\n再看 @${join(dirs.base, 'shared', 'all.md')}`,
      'docs/style.md': '风格约定，见 @more.md',
      'docs/more.md': '风格的细则',
      'more.md': '项目根下同名的，没人引用',
      [join(dirs.user, 'notes', 'mine.md')]: '我的笔记',
      [join(dirs.base, 'shared', 'all.md')]: '共用的约定',
      'a/AGENTS.md': '@more.md',
      'a/more.md': 'a 的细则',
    });
    const all = await text();
    for (const part of ['风格约定', '风格的细则', '我的笔记', '共用的约定']) expect(times(all, part), part).toBe(1);
    expect(all).not.toContain('没人引用');
    await sm.setCurrentDir(session, join(project, 'a'));
    const below = (await dirInstructions())?.join('\n') ?? '';
    expect(times(below, 'a 的细则')).toBe(1);
    expect(below).not.toContain('没人引用');
  });

  it('全局的 AALIS.md 里的引用照样认，相对路径按它所在的目录算；它引用自己的不再给一次', async () => {
    const { text, global } = await withFiles({});
    put(global, '全局的指令 @habits.md @AALIS.md');
    put(join(global, '..', 'habits.md'), '习惯');
    const all = await text();
    expect(['全局的指令', '习惯'].map(part => times(all, part))).toEqual([1, 1]);
  });

  it('代码块与行内代码里的不认，块外的照认，紧跟在行内代码后面的也认', async () => {
    const { text } = await withFiles({
      'AALIS.md': [
        '```sh',
        'cat @fenced.md',
        '```',
        '~~~',
        '@tilde.md',
        '```',
        '@tilde.md',
        '~~~',
        '写成 `@inline.md` 或 ``@inline.md`` 的是例子，@real.md 才是引用',
        '```@inline.md``` 与 ```` @inline.md ```` 写在一行里，也是例子',
        'see`x`@tail.md',
        '写成 `` `@inline.md` ``，或 ``echo `cat @inline.md` ``',
        '落单的 `` 与 ` 后面的 @lone.md 照认',
      ].join('\n'),
      'fenced.md': '围栏里引用的',
      'tilde.md': '波浪线围栏里引用的',
      'inline.md': '行内代码里引用的',
      'real.md': '真的引用',
      'tail.md': '紧跟在后面的',
      'lone.md': '落单的反引号后面的',
    });
    const all = await text();
    expect(['真的引用', '紧跟在后面的', '落单的反引号后面的'].map(part => times(all, part))).toEqual([1, 1, 1]);
    for (const part of ['围栏里引用的', '行内代码里引用的']) expect(all).not.toContain(part);
    expect(all).toContain('cat @fenced.md');
  });

  it('列表项与引用块里的围栏里的不认，围栏收尾之后的照认', async () => {
    const { text } = await withFiles({
      'AALIS.md': [
        '- ```sh',
        '  cat @listed.md',
        '  ```',
        '  见 @first.md',
        '1. - ~~~',
        '     @listed.md',
        '     ~~~',
        '> ```',
        '> cat @quoted.md',
        '> ```',
        '> 见 @second.md',
        '- ```@quoted.md``` 是写在一行里的',
        '> ```@quoted.md``` 也是，见 @third.md',
      ].join('\n'),
      'listed.md': '列表项里的例子',
      'quoted.md': '引用块里的例子',
      'first.md': '甲文',
      'second.md': '乙文',
      'third.md': '丙文',
    });
    const all = await text();
    const parts = ['甲文', '乙文', '丙文', '列表项里的例子', '引用块里的例子'];
    expect(parts.map(part => times(all, part))).toEqual([1, 1, 1, 0, 0]);
  });

  it('围栏的收尾行后面只有空白：写了别的字、换了记号、比开头短的不收尾，里面的不认；更长的、带空白的收尾，后面的照认', async () => {
    const { text } = await withFiles({
      'AALIS.md': [
        '```markdown',
        '```bash',
        'cat @inner.md',
        '``` 说明',
        '@inner.md',
        '```~',
        '@inner.md',
        '``` \t\r',
        '见 @first.md',
        '~~~~',
        '~~~',
        '@inner.md',
        '~~~~~~',
        '见 @second.md',
      ].join('\n'),
      'inner.md': '围栏里的例子',
      'first.md': '甲文',
      'second.md': '乙文',
    });
    const all = await text();
    expect(['甲文', '乙文', '围栏里的例子'].map(part => times(all, part))).toEqual([1, 1, 0]);
  });

  it('指向的不是存在的普通文件的，不取真实路径也不判；同一个写法几遍只看一次，只算一个', async () => {
    const work = dir(join(dirs.base, 'work'));
    const missing = `@docs ${Array.from({ length: 998 }, (_, i) => `@scope/pkg-${i}`).join(' ')}`;
    dir(join(work, 'docs'));
    put(join(work, 'AALIS.md'), `${missing} ${missing} @in.md @in.md @./in.md`);
    put(join(work, 'in.md'), '项目里的');
    const looked: string[] = [];
    const readable = async (path: string) => {
      looked.push(path);
      return path;
    };
    const { warns, logger } = warnings();
    const found = await projectInstructions([work], ['AALIS.md'], readable, dirs.user, logger);
    expect(looked).toEqual([join(work, 'AALIS.md'), join(work, 'in.md')]);
    expect(found.map(file => file.path)).toEqual(looked);
    expect(warns).toEqual([]);
  });

  it('停下时不再往下看：以中止的原因抛出，不当成那一层读不了', async () => {
    const work = dir(join(dirs.base, 'work'));
    put(join(work, 'AALIS.md'), '@b.md @a.md');
    put(join(work, 'a.md'), '甲文 @c.md');
    for (const name of ['b.md', 'c.md']) put(join(work, name), '乙文');
    const { warns, logger } = warnings();
    for (const stopAt of ['AALIS.md', 'b.md', 'a.md', 'c.md']) {
      const stop = new AbortController();
      const looked: string[] = [];
      const readable = async (path: string) => {
        looked.push(path);
        if (path === join(work, stopAt)) stop.abort(new Error('停下'));
        return path;
      };
      const loading = projectInstructions([work], ['AALIS.md'], readable, dirs.user, logger, { signal: stop.signal });
      await expect(loading, stopAt).rejects.toThrow('停下');
      expect(looked.at(-1), stopAt).toBe(join(work, stopAt));
    }
    // 正看着的最后一层没有这个会话读得到的，也是
    const stop = new AbortController();
    const unread = async () => {
      stop.abort(new Error('停下'));
      return undefined;
    };
    const loading = projectInstructions([work], ['AALIS.md'], unread, dirs.user, logger, { signal: stop.signal });
    await expect(loading).rejects.toThrow('停下');
    expect(warns).toEqual([]);
  });

  it('指向的不是存在的普通文件：原样留着，不告警，旁边的引用照认', async () => {
    const { warns, logger } = warnings();
    const line =
      '依赖 @aalis/core，问 @小明，邮件 me@mail.md，目录 @docs 没有 @missing.md 管道 @pipe 绕圈 @loop.md 另见 @real.md';
    const { text, project } = await withFiles(
      { 'AALIS.md': line, 'docs/x.md': 'x', 'mail.md': '同名的文件', 'real.md': '真的引用' },
      logger,
    );
    execFileSync('mkfifo', [join(project, 'pipe')]);
    symlinkSync('loop.md', join(project, 'loop.md'));
    warns.length = 0;
    const all = await within(text(), 5000);
    for (const part of ['@aalis/core，', '@小明，', 'me@mail.md，', '@docs ', '@missing.md ', '@pipe ', '@loop.md ']) {
      expect(all, part).toContain(part);
    }
    expect(['真的引用', '同名的文件'].map(part => times(all, part))).toEqual([1, 0]);
    expect(warns).toEqual([]);
  });

  it('两道斜杠开头的（Windows 的网络路径）不认', async () => {
    const remote = '\\\\host\\share\\x.md';
    const shared = put(join(dirs.base, 'shared.md'), '共用的约定');
    const { text } = await withFiles({ 'AALIS.md': `根的指令 @/${shared} @${remote}`, [remote]: '网络盘上的' });
    const all = await text();
    expect(['根的指令', '共用的约定', '网络盘上的'].map(part => times(all, part))).toEqual([1, 0, 0]);
  });

  it('中文里不空格直接写、后面紧跟标点的照样认', async () => {
    const { text } = await withFiles({
      'AALIS.md': '约定见@docs/a.md。测试（@docs/b.md）；See @docs/c.md.',
      'docs/a.md': '甲文',
      'docs/b.md': '乙文',
      'docs/c.md': '丙文',
    });
    const all = await text();
    for (const part of ['甲文', '乙文', '丙文']) expect(times(all, part), part).toBe(1);
  });

  it('后面不空格紧跟破折号、省略号、各种括号与全角符号的，路径到它们为止', async () => {
    const marks = [...'—…『』〈〉‘’〔〕·－～＋／｜＝［］｛｝．＂＇'];
    const files = Object.fromEntries(marks.map((_, i) => [`d${i}.md`, `第 ${i} 份`]));
    const { text } = await withFiles({
      'AALIS.md': marks.map((mark, i) => `- @d${i}.md${mark}说明`).join('\n'),
      ...files,
    });
    const all = await text();
    expect(marks.filter((_, i) => times(all, `第 ${i} 份`) !== 1)).toEqual([]);
  });

  it('至多套 4 层：第 4 层的带上，第 5 层的不带', async () => {
    const chain = Object.fromEntries([1, 2, 3, 4, 5].map(n => [`f${n}.md`, `第 ${n} 层 @f${n + 1}.md`]));
    const { text } = await withFiles({ 'AALIS.md': '@f1.md', ...chain });
    const all = await text();
    expect([1, 2, 3, 4, 5].map(n => times(all, `第 ${n} 层`))).toEqual([1, 1, 1, 1, 0]);
  });

  it('先是它自己引用的，再是它们引用的；从远近两处引用到的按近的算，内容不重复带', async () => {
    const chain = { 'a.md': '甲文 @b.md', 'b.md': '乙文 @c.md', 'c.md': '丙文 @d.md', 'd.md': '丁文 @e.md' };
    const { text, project } = await withFiles({
      ...chain,
      'AALIS.md': '根的指令 @a.md @alias.md @last.md',
      'e.md': '戊文 @f.md',
      'f.md': '己文',
      'last.md': '末尾的',
    });
    symlinkSync(join(project, 'd.md'), join(project, 'alias.md'));
    const all = await text();
    const parts = ['根的指令', '甲文', '丁文', '末尾的', '乙文', '戊文', '丙文', '己文'];
    expect(parts.map(part => times(all, part))).toEqual(parts.map(() => 1));
    expect(parts.map(part => all.indexOf(part))).toEqual(parts.map(part => all.indexOf(part)).sort((a, b) => a - b));
  });

  it('同一份只给一次：互相引用、引用自己、引用几遍、换一个名字引用，或它自己就是某一层的指令文件', async () => {
    const { text, project } = await withFiles({
      'AALIS.md': '根的指令 @AALIS.md @AGENTS.md @loop.md @loop.md @alias.md',
      'AGENTS.md': '另一个文件名的',
      'loop.md': '绕回来 @AALIS.md @loop.md',
      [join(dirs.user, 'AALIS.md')]: '主目录的 @proj/loop.md',
    });
    symlinkSync(join(project, 'loop.md'), join(project, 'alias.md'));
    const all = await text();
    for (const part of ['主目录的', '根的指令', '另一个文件名的', '绕回来']) expect(times(all, part), part).toBe(1);
  });

  it('读不读得到与指令文件同一个判定：指向读写都要批的不带；隔离档里只带项目里面的；关闭档全局的照带、它引用的不带', async () => {
    const { text, setTier, global } = await withFiles({
      'AALIS.md': '根的指令 @~/.ssh/id_ed25519 @link.md @~/mine.md @in.md',
      'in.md': '项目里的',
      [join(dirs.user, 'mine.md')]: '主目录里的',
      [join(dirs.user, '.ssh', 'id_ed25519')]: 'PRIVATE KEY',
    });
    symlinkSync(join(dirs.user, '.ssh', 'id_ed25519'), join(dirs.user, 'proj', 'link.md'));
    put(global, '全局的指令 @habits.md');
    put(join(global, '..', 'habits.md'), '习惯');
    const seen = async () => {
      const all = await text();
      return ['全局的指令', '习惯', '根的指令', '项目里的', '主目录里的', 'PRIVATE KEY'].filter(part =>
        all.includes(part),
      );
    };
    expect(await seen()).toEqual(['全局的指令', '习惯', '根的指令', '项目里的', '主目录里的']);
    await setTier('isolated');
    expect(await seen()).toEqual(['全局的指令', '根的指令', '项目里的']);
    await setTier('off');
    expect(await seen()).toEqual(['全局的指令']);
  });

  it('两层的指令文件是同一份的只带一次；引用到某一层的指令文件时不提前看它的引用', async () => {
    const { project, global, session, sm, instructions, dirInstructions } = await withFiles({
      'AALIS.md': '根的指令 @x.md',
      'x.md': '甲文',
      'a/AALIS.md': 'a 的指令',
    });
    put(global, `全局的指令 @${join(project, 'AALIS.md')} @more.md`);
    put(join(global, '..', 'more.md'), '习惯');
    const texts = (blocks: readonly string[] | null) => blocks?.map(block => block.split('\n')[1].split(' @')[0]);
    expect(texts(await instructions())).toEqual(['全局的指令', '习惯', '根的指令', '甲文']);
    symlinkSync('../AALIS.md', join(dir(join(project, 'a', 'b')), 'AALIS.md'));
    await sm.setCurrentDir(session, join(project, 'a', 'b'));
    expect(texts(await dirInstructions())).toEqual(['a 的指令']);
  });

  it('引用的文件自己读不了（没有权限）：只少它，指令文件与别的引用照带', async () => {
    const { text, project } = await withFiles({
      'AALIS.md': '根的指令 @locked/x.md @in.md',
      'in.md': '项目里的',
      'locked/x.md': '锁着的',
    });
    chmodSync(join(project, 'locked'), 0o000);
    try {
      const all = await text();
      expect(['根的指令', '项目里的', '锁着的'].map(part => times(all, part))).toEqual([1, 1, 0]);
    } finally {
      chmodSync(join(project, 'locked'), 0o755);
    }
  });

  it('指向的不是合法的 UTF-8（图片这类）：当没引用，不告警；指令文件自己不是的照带', async () => {
    const { warns, logger } = warnings();
    const { text, project } = await withFiles({ 'in.md': '项目里的' }, logger);
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
    writeFileSync(join(project, 'logo.png'), binary);
    writeFileSync(join(project, 'AALIS.md'), Buffer.concat([Buffer.from('根的指令 @logo.png @in.md '), binary]));
    warns.length = 0;
    const all = await text();
    expect(['根的指令', '项目里的', 'logo.png）：'].map(part => times(all, part))).toEqual([1, 1, 0]);
    expect(warns).toEqual([]);
  });

  describe('一次加载里的上限', () => {
    const MIB = 1024 * 1024;
    /** 起好、写好文件，取一次放在历史之前的那几块；warns 是这一次记的 */
    async function once(files: Record<string, string>) {
      const { warns, logger } = warnings();
      const { text, project } = await withFiles(files, logger);
      warns.length = 0;
      return { all: await text(), warns, project };
    }

    it('引用带进来的合计至多 1 MiB：正好的照带，不记', async () => {
      const { all, warns } = await once({
        'AALIS.md': '根的指令 @y.md @z.md',
        'y.md': 'y'.repeat(MIB - 4),
        'z.md': 'zzzz',
      });
      expect([times(all, 'yyyy'), times(all, 'zzzz')]).toEqual([MIB / 4 - 1, 1]);
      expect(warns).toEqual([]);
    });

    it('放不下的那个不带，放得下的照带；各层合着算，几个放不下也只记一条 warn，写明是哪个文件的引用、超了哪个数', async () => {
      const { all, warns, project } = await once({
        [join(dirs.user, 'AALIS.md')]: '主目录的 @half.md',
        [join(dirs.user, 'half.md')]: 'y'.repeat(MIB / 2),
        'AALIS.md': '根的指令 @more.md @again.md @small.md',
        'more.md': 'z'.repeat(MIB / 2 + 1),
        'again.md': 'w'.repeat(MIB),
        'small.md': '小的',
      });
      expect(['yyyy', 'zzzz', 'wwww', '小的'].map(part => times(all, part))).toEqual([MIB / 8, 0, 0, 1]);
      expect(warns).toEqual([[expect.stringMatching(/合计.*1048576 字节/)]]);
      expect(warns[0][0]).toContain(join(project, 'AALIS.md'));
    });

    it('因为放不下没带的，它自己就是某一层的指令文件时那一层照带', async () => {
      const { all } = await once({
        [join(dirs.user, 'AALIS.md')]: '主目录的 @fill.md @proj/AALIS.md',
        [join(dirs.user, 'fill.md')]: 'y'.repeat(MIB),
        'AALIS.md': '根的指令',
      });
      expect(times(all, '根的指令')).toBe(1);
    });
  });

  describe('看引用很慢', () => {
    /** 一直看不完的各次，用例完了放它们走 */
    const waiting: (() => void)[] = [];
    const stuck = () => new Promise<void>(resolve => void waiting.push(resolve));
    afterEach(() => {
      for (const go of waiting.splice(0)) go();
    });
    /** 主目录的、项目根的与 a 下面的各引用一份；项目根引用的 slow0.md 起都交给 see 去看。交回看过几份慢的 */
    function slowly(see: () => Promise<unknown>, signal = new AbortController().signal) {
      const work = dir(join(dirs.base, 'work'));
      const slow = Array.from({ length: 200 }, (_, i) => `slow${i}.md`);
      for (const name of [...slow, 'in.md', 'mine.md', 'a.md']) put(join(work, name), `<${name}>`);
      put(join(work, 'AALIS.md'), `@in.md ${slow.map(name => `@${name}`).join(' ')}`);
      put(join(work, 'a', 'AALIS.md'), '@../a.md');
      const global = { path: join(work, 'global.md'), text: '@mine.md' };
      let looked = 0;
      const readable = async (path: string) => {
        if (path.includes('slow')) {
          looked++;
          await see();
        }
        return path;
      };
      const { warns, logger } = warnings();
      const layers = [work, join(work, 'a')];
      const loading = projectInstructions(layers, ['AALIS.md'], readable, dirs.user, logger, { global, signal });
      return { loading, looked: () => looked, warns, work };
    }

    it.each([
      ['有一个一直看不完', stuck],
      ['每个都慢一点', () => sleep(60)],
    ])('%s：一次加载到 8 秒不再看，各层自己的与排在前面的引用照带，记一条 warn 写明是哪个文件的引用', async (_name, see) => {
      const { loading, looked, warns, work } = slowly(see);
      const found = await within(loading, 9000);
      const paths = ['global.md', 'mine.md', 'AALIS.md', 'a/AALIS.md'].map(name => join(work, name));
      expect(found.map(({ path }) => path)).toEqual(paths);
      expect(warns).toEqual([
        [
          expect.stringContaining(`${join(work, 'AALIS.md')} 的引用没看完`),
          expect.objectContaining({ message: '8000 毫秒到了，还没看完' }),
        ],
      ]);
      const seen = looked();
      await sleep(100);
      expect(looked()).toBeLessThanOrEqual(seen + 1);
    });

    it('有一个一直看不完时停下：当场以中止的原因抛出', async () => {
      const stop = new AbortController();
      const { loading } = slowly(() => {
        stop.abort(new Error('停下'));
        return stuck();
      }, stop.signal);
      await expect(within(loading, 1000)).rejects.toThrow('停下');
    });
  });

  it('几层的文件互相都引用到：每份至多看几遍，一秒内组完', async () => {
    const names = (layer: number) => Array.from({ length: 40 }, (_, i) => `l${layer % 3}-${i}.md`);
    const refer = (layer: number) =>
      names(layer)
        .map(name => `@${name}`)
        .join(' ');
    const files = [0, 1, 2].flatMap(layer => names(layer).map(name => [name, refer(layer + 1)]));
    const { instructions } = await withFiles({ 'AALIS.md': refer(0), ...Object.fromEntries(files) });
    const from = performance.now();
    expect(await instructions()).toHaveLength(121);
    expect(performance.now() - from).toBeLessThan(1000);
  });

  it.each([
    ['反引号', '`'.repeat(1024 * 1024)],
    ['不成对的反引号', '` ``  '.repeat(150_000)],
    ['个数各不相同的反引号', Array.from({ length: 1400 }, (_, i) => '`'.repeat(i + 1)).join(' ')],
    ['同一个引用', '@a '.repeat(350_000)],
    ['@', '@'.repeat(1024 * 1024)],
    ['标点', `@${'.'.repeat(1024 * 1024 - 1)}`],
    ['没收尾的围栏', '```\n'.repeat(250_000)],
    ['收不了尾的行', `\`\`\`\n${'```x\n'.repeat(200_000)}`],
    ['带空白又收不了尾的行', `\`\`\`\n${`\`\`\`${' '.repeat(1000)}x\n`.repeat(1000)}`],
    ['只有一行、收不了尾', `\`\`\`\n${'`'.repeat(512 * 1024)}${' '.repeat(512 * 1024 - 8)}x`],
    ['引用块记号', '> '.repeat(500_000)],
    ['列表记号', '- '.repeat(500_000)],
  ])('认引用花的时间随长度走：1 MiB 的%s一秒内组完', async (_name, body) => {
    const { text } = await withFiles({ 'AALIS.md': body });
    const from = performance.now();
    await text();
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe('一轮中间碰到别的目录', () => {
  const FILES = {
    'AALIS.md': '根的指令',
    'a/AGENTS.md': 'a 的指令',
    'a/x.txt': '甲',
    'a/b/AALIS.md': 'b 的指令 @rules.md',
    'a/b/rules.md': 'b 的细则',
    'a/b/y.txt': '乙',
    'c/AALIS.md': 'c 的指令',
    'c/z.txt': '丙',
  };
  /** 项目工作区里 owner 的一轮：steps 里的几次依次叫，文件放在项目根下。calls 是每次调用模型时它收到的正文 */
  async function play(
    steps: readonly (readonly Call[])[],
    { files = FILES, ...options }: Partial<Parameters<typeof playSteps>[2]> & { files?: Record<string, string> } = {},
  ) {
    const { calls, childCalls, ...played } = await playSteps(dirs, steps, {
      plugins: [toolSystemPlugin],
      seed: work => {
        for (const [path, text] of Object.entries(files)) put(join(work, path), text);
      },
      ...options,
    });
    const texts = (asked: typeof calls) => asked.map(messages => messages.map(({ content }) => content ?? ''));
    return { ...played, calls: texts(calls), childCalls: texts(childCalls) };
  }
  /** 收到的正文里有 part 的几条 */
  const having = (messages: readonly string[], part: string) => messages.filter(text => text.includes(part)).length;
  const NAMES = ['根的指令', 'a 的指令', 'b 的指令', 'b 的细则', 'c 的指令'];
  const seen = (messages: readonly string[]) => NAMES.filter(name => having(messages, name) > 0);
  /** 每次收到的都以上一次收到的开头：一轮里已经发过的没有动 */
  const expectGrowing = (calls: readonly (readonly string[])[]) => {
    for (const [i, before] of calls.slice(0, -1).entries())
      expect(calls[i + 1].slice(0, before.length), `第 ${i + 2} 次`).toEqual(before);
  };

  it.each([
    ['读', ['file_read', { path: 'a/b/y.txt' }]],
    ['改', ['file_edit', { path: 'a/b/y.txt', oldText: '乙', newText: '丁' }]],
    ['新建', ['file_write', { path: 'a/b/new.txt', content: '新' }]],
    ['追加', ['file_append', { path: 'a/b/y.txt', content: '尾' }]],
    ['删', ['file_delete', { path: 'a/b/y.txt' }]],
  ] as [
    string,
    Call,
  ][])('不用先 cd：%s了下面某个目录里的文件，下一次调用之前给从项目根到那里的各层，按层次', async (_name, call) => {
    const { calls, results } = await play([[call]]);
    expect(errorsIn(results)).toEqual([]);
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令', 'a 的指令', 'b 的指令', 'b 的细则']]);
    const at = NAMES.map(name => calls[1].findIndex(text => text.includes(name)));
    expect(at[1]).toBeLessThan(at[2]);
    expectGrowing(calls);
  });

  it('同一步里几次一起碰、之后又碰：每层只给一次，新碰到的接着给，已经发过的不动', async () => {
    const { calls } = await play([
      [
        ['file_read', { path: 'a/x.txt' }],
        ['file_read', { path: 'a/b/y.txt' }],
        ['file_read', { path: 'a/b/y.txt' }],
      ],
      [['file_read', { path: 'a/x.txt' }]],
      [['file_read', { path: 'c/z.txt' }]],
    ]);
    expect(calls.map(seen)).toEqual([NAMES.slice(0, 1), NAMES.slice(0, 4), NAMES.slice(0, 4), NAMES]);
    for (const name of NAMES) expect(having(calls[3], name), name).toBe(1);
    expectGrowing(calls);
  });

  it('一轮中间 cd 进去：那几层在下一次调用之前给，已经发过的不动；之后碰里面的不再给', async () => {
    const { calls } = await play([[['cd', { target: 'a' }]], [['file_read', { path: 'x.txt' }]]]);
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令', 'a 的指令'], ['根的指令', 'a 的指令']]);
    expect(having(calls[2], 'a 的指令')).toBe(1);
    expectGrowing(calls);
  });

  it('一轮中间有插话：开头那两份不重复、不挪位，插话之前 cd 进去的那几层照旧接在最后', async () => {
    let said: Promise<unknown> | undefined;
    const interjecting = definePlugin({
      name: '@aalis/test-fixture-interjecting',
      uses: { hooks, agent },
      apply: ({ hooks, agent }) =>
        void hooks.use.middleware('agent:tool:after', async ({ toolCallContext: { sessionId } }, next) => {
          said ??= agent.use.handleMessage({ content: '<插进来的话>', sessionId, ...OWNER_TURN });
          await next();
        }),
    });
    const { calls } = await play([[['cd', { target: 'a' }]], [['file_read', { path: 'b/y.txt' }]], [], []], {
      plugins: [toolSystemPlugin, interjecting],
    });
    await said;
    const [, joined, after, next] = calls;
    expect(having(joined, '<插进来的话>')).toBe(1);
    expect(seen(joined)).toEqual(['根的指令', 'a 的指令']);
    expect(seen(after)).toEqual(['根的指令', 'a 的指令', 'b 的指令', 'b 的细则']);
    for (const name of NAMES.slice(0, 4)) expect(having(after, name), name).toBe(1);
    expectGrowing(calls.slice(0, 3));
    // 下一轮开头两份都有：当前目录已经是 a
    expect(seen(next)).toEqual(['根的指令', 'a 的指令']);
  });

  it('一轮中间才写出项目根的指令文件：这一轮已经发过的不动，下一轮放在历史之前', async () => {
    const { calls, results } = await play([[['file_write', { path: 'AALIS.md', content: '刚写的指令' }]], [], []], {
      files: { 'x.txt': '甲' },
      guard: async () => ({ ok: true }),
    });
    expect(errorsIn(results)).toEqual([]);
    expectGrowing(calls.slice(0, 2));
    // 项目根的那一份在历史（上一轮说的「做」）之前
    const [, , next] = calls;
    expect(next.findIndex(text => text.includes('刚写的指令'))).toBeGreaterThan(0);
    expect(next.findIndex(text => text.includes('刚写的指令'))).toBeLessThan(
      next.findIndex(text => text.endsWith('做')),
    );
  });

  it('没做成的、没批的、项目根外面的不认', async () => {
    const outside = put(join(dirs.user, 'other', 'AALIS.md'), '项目外面的').replace(/AALIS\.md$/, 'x.txt');
    writeFileSync(outside, '外');
    const refused = await play([
      [['file_read', { path: 'a/missing.txt' }]],
      [['file_write', { path: 'c/.envrc', content: 'x' }]],
      [['file_read', { path: outside }]],
    ]);
    expect(errorsIn(refused.results)).toHaveLength(2);
    expect(seen(refused.calls[3])).toEqual(['根的指令']);
    expect(having(refused.calls[3], '项目外面的')).toBe(0);
  });

  it('列目录与搜索按给的那个目录算，走过的各处不认', async () => {
    const { calls, results } = await play([
      [
        ['file_tree', { path: '.' }],
        ['file_search', { path: '.', pattern: '甲' }],
      ],
      [['file_list', { path: 'a' }]],
    ]);
    expect(errorsIn(results)).toEqual([]);
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令'], ['根的指令', 'a 的指令']]);
  });

  it('不是她这一轮叫的不认：别处代这个会话叫的工具读了文件，下一轮不因此给', async () => {
    let turns = 0;
    const elsewhere = definePlugin({
      name: '@aalis/test-fixture-elsewhere',
      uses: { hooks, tools },
      apply: ({ hooks, tools }) =>
        void hooks.use.middleware('agent:turn:before', async ({ sessionId }, next) => {
          if (++turns === 2)
            await tools.use.execute(
              'file_read',
              { path: 'a/x.txt' },
              { sessionId, platform: 'webui', people: [OWNER_TURN] },
            );
          await next();
        }),
    });
    const { calls } = await play([[]], { plugins: [toolSystemPlugin, elsewhere] });
    expect(turns).toBe(2);
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令']]);
  });

  it('碰过之后、下一次调用之前有人要用量快照：不顶掉该给她的', async () => {
    const watcher = definePlugin({
      name: '@aalis/test-fixture-usage-watcher',
      uses: { hooks, events },
      apply: ({ hooks, events }) =>
        void hooks.use.middleware('agent:tool:after', async ({ toolCallContext: { sessionId } }, next) => {
          const usage = new Promise<void>(resolve => {
            const off = events.use.on('token:usage', ({ turnId }) => {
              if (turnId !== undefined) return;
              off();
              resolve();
            });
          });
          await events.use.emit('token:request', { sessionId, platform: 'webui' });
          await usage;
          await next();
        }),
    });
    const { calls } = await play([[['file_read', { path: 'a/x.txt' }]]], { plugins: [toolSystemPlugin, watcher] });
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令', 'a 的指令']]);
  });

  it('命令里碰的不认', async () => {
    const { calls, results } = await play([[['exec', { command: 'cat a/x.txt' }]]], {
      plugins: [processLocalPlugin, toolSystemPlugin],
      guard: async () => ({ ok: true }),
    });
    expect(JSON.stringify(results)).toContain('甲');
    expect(seen(calls[1])).toEqual(['根的指令']);
  });

  it('不进会话历史：下一轮开头没有，再碰到时按那时的内容重新给', async () => {
    const { calls } = await play(
      [
        [['file_read', { path: 'a/x.txt' }]],
        [['file_write', { path: 'a/AGENTS.md', content: 'a 改过的指令' }]],
        [],
        [['file_read', { path: 'a/x.txt' }]],
      ],
      { guard: async () => ({ ok: true }) },
    );
    const [, , , opening, again] = calls;
    // 她写它时的调用参数不在正文里
    expect([having(opening, 'a 的指令'), having(opening, 'a 改过的指令')]).toEqual([0, 0]);
    expect([having(again, 'a 的指令'), having(again, 'a 改过的指令')]).toEqual([0, 1]);
    expectGrowing(calls.slice(3));
  });

  it('那一层的指令文件读不了（没有权限）：这一轮照常往下，别的层照给', async () => {
    const { calls } = await play(
      [
        [
          ['file_read', { path: 'c/z.txt' }],
          ['file_read', { path: 'a/x.txt' }],
        ],
      ],
      {
        seed: work => {
          for (const [path, text] of Object.entries(FILES)) put(join(work, path), text);
          chmodSync(join(work, 'c', 'AALIS.md'), 0o000);
        },
      },
    );
    expect(calls).toHaveLength(2);
    expect(seen(calls[1])).toEqual(['根的指令', 'a 的指令']);
  });

  it('默认工作区的会话同样给', async () => {
    const workspace = join(dirs.data, 'workspace');
    put(join(workspace, 'AALIS.md'), '根的指令');
    put(join(workspace, 'a', 'AGENTS.md'), 'a 的指令');
    put(join(workspace, 'a', 'x.txt'), '甲');
    const { calls } = await play([[['file_read', { path: 'a/x.txt' }]]], { project: false });
    expect(calls.map(seen)).toEqual([['根的指令'], ['根的指令', 'a 的指令']]);
  });

  it('接在最后的几块标明来源，用量明细按它分项；删会话时没看过的一起清掉，同一个 id 再建的会话不因此给', async () => {
    const { app, host, sm } = await start();
    const layer = join(dirs.data, 'workspace', 'a');
    const own = put(join(layer, 'AALIS.md'), 'a 的指令');
    const file = put(join(layer, 'x.txt'), '甲');
    const hub = app.bind({ hooks });
    const sessionId = 'zz-again';
    /** 会话里碰一次那个文件，做完 between 之后调用模型时接上的几块 */
    const added = async (between?: () => Promise<unknown>) => {
      await sm.ensureSession(sessionId);
      const credential = await host.reach.use.forCall(ownerTurn(sessionId));
      const read = { effect: 'read', path: file } as const;
      expect(await credential.require([read], async () => ({ ok: true }))).toEqual({ allowed: true });
      expect(await credential.permitted('read', file)).toMatchObject({ path: file });
      await between?.();
      const data = { messages: [], tools: [], acceptsImages: false, sessionId, platform: 'webui' };
      await hub.hooks.use.run('agent:llm:before', data);
      return data.messages;
    };
    const again = async () => {
      await sm.deleteSession(sessionId);
      await sm.ensureSession(sessionId);
    };
    expect(await added(again)).toEqual([]);
    expect(await added()).toEqual([
      {
        role: 'system',
        content: `项目指令（${own}）：\na 的指令`,
        metadata: { injector: `${REACH}/touched-instructions` },
      },
    ]);
  });

  it('看那里的指令文件时这一轮被停下：以中止的原因抛出，碰过的留着，下一轮补上', async () => {
    const { app, host, sm } = await start();
    const layer = join(dirs.data, 'workspace', 'a');
    put(join(layer, 'AALIS.md'), 'a 的指令');
    const file = put(join(layer, 'x.txt'), '甲');
    const sessionId = 'zz-stopped';
    await sm.ensureSession(sessionId);
    const credential = await host.reach.use.forCall(ownerTurn(sessionId));
    await credential.require([{ effect: 'read', path: file }], async () => ({ ok: true }));
    expect(await credential.permitted('read', file)).toMatchObject({ path: file });
    const next = async (signal?: AbortSignal) => {
      const data = { messages: [], tools: [], acceptsImages: false, sessionId, platform: 'webui', signal };
      await app.bind({ hooks }).hooks.use.run('agent:llm:before', data);
      return data.messages.length;
    };
    await expect(next(AbortSignal.abort(new Error('停下')))).rejects.toThrow('停下');
    expect([await next(), await next()]).toEqual([1, 0]);
  });

  it('看那里的指令文件时又碰到别的目录（转到后台的那次调用）：下一次调用之前照给', async () => {
    const { app, host, sm } = await start();
    const files = ['a', 'c'].map(name => {
      const layer = join(dirs.data, 'workspace', name);
      put(join(layer, 'AALIS.md'), `${name} 的指令`);
      return put(join(layer, 'x.txt'), name);
    });
    const sessionId = 'zz-two';
    await sm.ensureSession(sessionId);
    const credential = await host.reach.use.forCall(ownerTurn(sessionId));
    const touch = async (path: string) => {
      await credential.require([{ effect: 'read', path }], async () => ({ ok: true }));
      expect(await credential.permitted('read', path)).toMatchObject({ path: path });
    };
    const next = async () => {
      const data = { messages: [] as { content: string }[], tools: [], acceptsImages: false, sessionId };
      await app.bind({ hooks }).hooks.use.run('agent:llm:before', data as never);
      return data.messages.map(({ content }) => content.split('\n')[1]);
    };
    await touch(files[0]);
    Object.assign(opening, { path: 'a/AALIS.md', before: () => touch(files[1]) });
    expect([await next(), await next(), await next()]).toEqual([['a 的指令'], ['c 的指令'], []]);
  });

  describe('子代理', () => {
    const child = (type: string): Call => ['subagent_create', { task: '<子代理的活>', type }];
    const wait: Call = ['subagent_wait', results => ({ ids: [results[0].id] })];
    const options = {
      plugins: [gatewayPlugin, cronEnginePlugin, subagentPlugin, toolSystemPlugin],
      guard: async () => ({ ok: true }) as const,
      seed: (work: string, self: string) => {
        for (const [path, text] of Object.entries(FILES)) put(join(work, path), text);
        const head = ['---', 'description: 只看不改', 'groups: [system]', '---'];
        put(join(self, 'subagent', 'types', 'look.md'), [...head, '你是派来做一件事的子代理：只看不改。'].join('\n'));
      },
    };

    it.each(['general', 'look'])('内置的类型与自己加的类型都带项目指令：%s', async type => {
      const { childCalls } = await play([[child(type)], [wait]], options);
      expect(childCalls.map(seen)).toEqual([['根的指令']]);
    });

    it('它碰到的目录给它，不给派它的会话', async () => {
      const { calls, childCalls } = await play([[child('look')], [wait]], {
        ...options,
        childSteps: [[['file_read', { path: 'a/x.txt' }]]],
      });
      expect(childCalls.map(seen)).toEqual([['根的指令'], ['根的指令', 'a 的指令']]);
      expect(seen(calls.at(-1)!)).toEqual(['根的指令']);
    });
  });
});

it.skipIf(process.platform === 'win32')('判过之后那一层目录被换成指向别处的链接：不读链接指向的文件', async () => {
  const layer = dir(join(dirs.base, 'proj', 'sub'));
  put(join(layer, 'AGENTS.md'), '项目里的');
  put(join(dirs.base, 'elsewhere', 'AGENTS.md'), '别处的');
  const found = await projectInstructions(
    [layer],
    ['AGENTS.md'],
    async path => {
      rmSync(layer, { recursive: true });
      symlinkSync(join(dirs.base, 'elsewhere'), layer);
      return path;
    },
    dirs.user,
    { warn: () => {} },
  );
  expect(found.map(each => each.text)).not.toContain('别处的');
});

it.skipIf(process.platform === 'win32')('判过之后指令文件自己被换成指向别处的链接：不读链接指向的文件', async () => {
  const layer = dir(join(dirs.base, 'proj'));
  put(join(layer, 'AGENTS.md'), '项目里的');
  const elsewhere = put(join(dirs.base, 'elsewhere', 'AGENTS.md'), '别处的');
  const reading = projectInstructions(
    [layer],
    ['AGENTS.md'],
    async path => {
      rmSync(path);
      symlinkSync(elsewhere, path);
      return path;
    },
    dirs.user,
    { warn: () => {} },
  );
  expect(JSON.stringify(await reading.catch(() => []))).not.toContain('别处的');
});

it('判过之后指令文件被换成命名管道：不挂住，那一层不带', async () => {
  const layer = dir(join(dirs.base, 'proj'));
  const file = put(join(layer, 'AGENTS.md'), '项目里的');
  try {
    const found = await within(
      projectInstructions(
        [layer],
        ['AGENTS.md'],
        async path => {
          rmSync(path);
          execFileSync('mkfifo', [path]);
          return path;
        },
        dirs.user,
        { warn: () => {} },
      ),
      2000,
    );
    expect(found).toEqual([]);
  } finally {
    // 挂住的读在等写入方：打开写端放它走
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
  }
});

it('超过 1 MiB 的指令文件不读，记一条 warn 写明是哪个文件；正好 1 MiB 的照读', async () => {
  const big = put(join(dirs.base, 'big', 'AGENTS.md'), 'x'.repeat(1024 * 1024 + 1));
  const exact = put(join(dirs.base, 'exact', 'AGENTS.md'), 'y'.repeat(1024 * 1024));
  const warns: unknown[][] = [];
  const found = await projectInstructions(
    [join(dirs.base, 'big'), join(dirs.base, 'exact')],
    ['AGENTS.md'],
    async path => path,
    dirs.user,
    { warn: (...args: unknown[]) => void warns.push(args) },
  );
  expect(found.map(each => [each.path, each.text.length])).toEqual([[exact, 1024 * 1024]]);
  expect(warns).toEqual([[expect.stringContaining(big)]]);
});

describe('项目指令文件名的配置', () => {
  it('只收单段的文件名：写了目录或 . 与 .. 的不激活', async () => {
    for (const bad of ['docs/AI.md', '.', '..', '', 'a\\b.md']) {
      const { app } = await startReach(dirs, { reach: { instructionFiles: ['AALIS.md', bad] } });
      apps.push(app);
      await pluginsSettled(app);
      const plugin = app.plugins.getPlugin(reachPlugin.name);
      expect(plugin?.state, bad).toBe('error');
      expect(summarizeError(plugin?.failure)).toContain(`只写文件名，不带目录：${bad}`);
    }
  });
});

describe('/init', () => {
  it('以敲它的人的身份在这个会话里起一轮：不带来源，说明里写明在项目根写 AALIS.md', async () => {
    const { project, session, run, injected } = await start();
    expect(await run(OWNER_TURN, session, 'init')).toBe(`已请她读项目、在 ${project} 写 AALIS.md`);
    expect(injected).toHaveLength(1);
    const [message] = injected;
    expect(message).toMatchObject({ sessionId: session, platform: 'webui', userId: 'console', sessionType: 'private' });
    expect(message.source).toBeUndefined();
    expect(message.content).toContain(join(project, 'AALIS.md'));
  });

  it('不是项目会话、关闭档、注入的指令都不起：回原因', async () => {
    const { sm, session, run, injected, setTier } = await start();
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await run(OWNER_TURN, webui, 'init')).toBe('只在项目工作区的会话里能用');
    expect(await run({ platform: 'webui' }, session, 'init')).toBe('要亲手敲：这一轮以敲它的人的身份起');
    await setTier('off');
    expect(await run(OWNER_TURN, session, 'init')).toBe('这个会话是关闭档，读写不了本机的文件');
    expect(injected).toHaveLength(0);
  });

  it('要人批时直接拒绝的会话不起（写 AALIS.md 要问），回判定给的原因；全机档照起', async () => {
    const { session, run, injected, setTier, setReach } = await start();
    await setReach('onBoundary', 'deny');
    expect(await run(OWNER_TURN, session, 'init')).toBe(
      '写不了 AALIS.md：改要批的位置（会被自动执行或生效的，或你列进来的），这个会话要人批时直接拒绝',
    );
    expect(injected).toHaveLength(0);
    await setTier('full');
    expect(await run(OWNER_TURN, session, 'init')).toContain('已请她读项目');
    expect(injected).toHaveLength(1);
  });

  it('去掉「项目指令」的勾，只读档要人批时直接拒绝：回的是超出可写范围，不说受保护', async () => {
    const guardWrite = guardField('guardWrite', process.platform).default.filter(name => name !== '@instructions');
    const { session, run, injected, setTier, setReach } = await start({ guardWrite });
    await setTier('readonly');
    await setReach('onBoundary', 'deny');
    expect(await run(OWNER_TURN, session, 'init')).toBe('写不了 AALIS.md：超出了可写范围，这个会话要人批时直接拒绝');
    expect(injected).toHaveLength(0);
  });

  it('判的是 AALIS.md 的真实路径：它链接到项目外的文件时，要人批时直接拒绝就不起', async () => {
    const guardWrite = guardField('guardWrite', process.platform).default.filter(name => name !== '@instructions');
    const { project, session, run, injected, setReach } = await start({ guardWrite });
    symlinkSync(put(join(dirs.user, 'notes.md'), ''), join(project, 'AALIS.md'));
    await setReach('onBoundary', 'deny');
    expect(await run(OWNER_TURN, session, 'init')).toBe('写不了 AALIS.md：超出了可写范围，这个会话要人批时直接拒绝');
    expect(injected).toHaveLength(0);
  });

  it('档位按敲它的那条消息的平台取', async () => {
    const { session, run, injected, setWebuiTier } = await start();
    await setWebuiTier('off');
    expect(await run(OWNER_TURN, session, 'init')).toBe('这个会话是关闭档，读写不了本机的文件');
    expect(injected).toHaveLength(0);
  });

  it('起这一轮失败时指令照回已请她，失败不留成没接住的拒绝', async () => {
    const { session, run, injected, gate } = await start();
    gate.fail = true;
    expect(await run(OWNER_TURN, session, 'init')).toContain('已请她读项目');
    await Promise.resolve();
    expect(injected).toHaveLength(1);
  });

  it('她在这一轮写 AALIS.md：全机档之外要申请，全机档不问', async () => {
    const { host, project, session, setTier } = await start();
    const writeIt = async () => {
      const credential = await host.reach.use.forCall(ownerTurn(session));
      const result = await credential.require([{ effect: 'write', path: join(project, 'AALIS.md') }]);
      return result.allowed ? 'allow' : result.message;
    };
    expect(await writeIt()).toContain('改要批的位置（会被自动执行或生效的，或你列进来的）');
    await setTier('full');
    expect(await writeIt()).toBe('allow');
  });

  it('只有 owner 能用：等级再高的人也不行', async () => {
    const { session, run, injected, setLevel } = await start();
    setLevel(MEMBER, 1000);
    expect(await run(MEMBER, session, 'init')).toContain('权限不足');
    expect(injected).toHaveLength(0);
  });
});
