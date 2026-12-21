import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { guardField } from '../../packages/plugin-reach/src/guards.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { projectInstructions } from '../../packages/plugin-reach/src/instructions.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import {
  dir,
  OWNER_TURN,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 项目指令文件：项目会话里从项目根往下到当前目录，每层目录取插件配置 instructionFiles 里第一个存在的文件，按层次拼进提示词，
// 全局的 AALIS.md（存储里触及的内容目录）放在最前、只在项目会话里读；这个会话自己读不到的（关闭档、指向读写都要批的路径）不带。
// 全局的与项目根那一层放在历史之前；项目根往下随当前目录变的那几层另一块，放在历史之后，cd 不改历史之前的部分。
// /init 让她在项目根写 AALIS.md：以敲它的人的身份起一轮带说明的输入，写这个文件照判定，全机档之外要申请。
// ════════════════════════════════════════════════════════════

const REACH = reachPlugin.name;
const MEMBER = { platform: 'onebot', userId: '30001' };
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

/** 写一个文件，连同上级目录 */
function put(path: string, text: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/**
 * 起触及（reach 是它的配置）与指令插件；网关的桩记下注入的入站。项目目录是用户主目录下的 proj。preset 预置会话表与场所记录
 */
async function start(
  reach: Record<string, unknown> = {},
  preset: Pick<NonNullable<Parameters<typeof startReach>[1]>, 'stored' | 'places'> = {},
) {
  const started = await startReach(dirs, { rooms: { [GROUP]: undefined }, reach, ...preset });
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
  const built = async (id: string, sessionId: string, platform: string) => {
    const entry = bound.contributions.use.collect('agent:prompt').find(each => each.key === `${REACH}/${id}`);
    const spec = entry?.spec as PromptContribution | undefined;
    if (!spec) throw new Error(`没有登记 ${id}`);
    expect(spec.anchor).toBe(id === 'instructions' ? 'knowledge' : 'turn-context');
    return spec.build({ sessionId, platform, inputs: [], dryRun: false, tools: new Set(), messages: [] });
  };
  /** 放在历史之前的项目指令：全局的与项目根那一层 */
  const instructions = (sessionId = session, platform = 'webui') => built('instructions', sessionId, platform);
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

  it('当前目录不在项目根里时只取项目根那一层；没有任何指令文件时不交料', async () => {
    const { sm, project, session, instructions, dirInstructions } = await start();
    expect(await instructions()).toBeNull();
    put(join(project, 'AALIS.md'), '根的指令');
    const elsewhere = dir(join(dirs.base, 'elsewhere'));
    put(join(elsewhere, 'AALIS.md'), '别处的');
    await sm.setCurrentDir(session, elsewhere);
    expect(await instructions()).toEqual([`项目指令（${join(project, 'AALIS.md')}）：\n根的指令`]);
    expect(await dirInstructions()).toBeNull();
    // 项目根的上级同样不在项目根里
    put(join(dirs.user, 'AALIS.md'), '上级的');
    await sm.setCurrentDir(session, dirs.user);
    expect(await instructions()).toEqual([`项目指令（${join(project, 'AALIS.md')}）：\n根的指令`]);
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

  it('当前目录被换成了文件：那一层没有，上面的照取；某一层读不到（没有权限）时那一块这一轮不交料，报错', async () => {
    const { sm, project, session, instructions, dirInstructions } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    put(join(project, 'a', 'b', 'AALIS.md'), 'b 的指令');
    const a = join(project, 'a');
    await sm.setCurrentDir(session, join(a, 'b'));
    rmSync(a, { recursive: true });
    writeFileSync(a, '');
    expect(await instructions()).toEqual([expect.stringContaining('根的指令')]);
    expect(await dirInstructions()).toBeNull();
    rmSync(a);
    put(join(a, 'b', 'AALIS.md'), 'b 的指令');
    chmodSync(a, 0o000);
    try {
      expect(await instructions()).toEqual([expect.stringContaining('根的指令')]);
      await expect(dirInstructions()).rejects.toThrow('EACCES');
    } finally {
      chmodSync(a, 0o755);
    }
  });

  it('档位按这一轮的入口平台取：webui 那一层设成关闭档时，从 webui 进来的一轮不带项目的', async () => {
    const { project, instructions, setWebuiTier } = await start();
    put(join(project, 'AALIS.md'), '根的指令');
    await setWebuiTier('off');
    expect(await instructions()).toBeNull();
    expect(await instructions(undefined, 'zz-other')).toEqual([expect.stringContaining('根的指令')]);
  });

  it('全局的只在项目会话里读：默认工作区与聊天窗口的会话不带', async () => {
    const { sm, instructions, global } = await start();
    put(global, '全局的指令');
    const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
    expect(await instructions(webui)).toBeNull();
    expect(await instructions(GROUP)).toBeNull();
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

// 只在 macOS 上：别的系统上没有沙箱，没有能在判定与读之间换链接的命令
it.skipIf(process.platform !== 'darwin')('判过之后那一层目录被换成指向别处的链接：不读链接指向的文件', async () => {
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
    { warn: () => {} },
  ).catch(() => []);
  expect(found.map(each => each.text)).not.toContain('别处的');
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

  it('判的是 AALIS.md 的真实路径：它链接到不受保护的文件时，要人批时直接拒绝也照起', async () => {
    const { project, session, run, injected, setReach } = await start();
    symlinkSync(put(join(project, 'notes.md'), ''), join(project, 'AALIS.md'));
    await setReach('onBoundary', 'deny');
    expect(await run(OWNER_TURN, session, 'init')).toContain('已请她读项目');
    expect(injected).toHaveLength(1);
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
