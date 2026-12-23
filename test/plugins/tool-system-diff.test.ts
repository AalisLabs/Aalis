import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import type { SpawnHandle } from '../../packages/api-process/src/index.js';
import { type SandboxCommand, sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  OWNER_TURN,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// /diff 看会话当前目录的 git 工作树：经判定，在凭据的当前目录依次跑 git status --short、git diff --cached、git diff，合成一份
// 纯文本（头一行写目录，各段写成「$ 命令」加它的输出），git 的输出超过 400 行截断并写明其余几行没列出。git 失败时照它的输出
// 回、后面的不再跑；起不了 git 时写明。判定拒的（关闭档）回它的原因；判定要问、又问不到人的（直接调 run、不给 confirm）拒，git 不跑。
// 真的触及、会话管理、本地存储与本地进程，git 是真的；命令的环境经客户端报的环境定死（git 读不到别处的配置，报错是英文）。
// ════════════════════════════════════════════════════════════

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

/** git 与 /diff 里的命令用同一份环境 */
const ENV = () => ({ PATH: process.env.PATH ?? '', HOME: dirs.user, LANG: 'C' });
/** 用例自己跑的 git：不着色（用户配置里可能写了总是着色） */
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'color.ui=never', ...args], { cwd, env: ENV(), encoding: 'utf8' });

/** 起触及一套、指令与系统工具插件，在项目工作区里建一个 owner 的会话 */
async function start() {
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const bound = app.bind({ provide, commands, sessionSettings });
  bound.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} } as never);
  bound.provide.use(tools, makeToolRegistry(app.logger));
  await app.plugins.register(commandsPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(toolSystem);
  await pluginsSettled(app);
  const proj = dir(join(dirs.base, 'proj'));
  const session = await projectSession(host.sessionManager.use, proj);
  const env = (values: Record<string, string>) => host.reach.use.reportEnv(session, values);
  env(ENV());
  /** 设档位：缺省写在会话这一层 */
  const tier = (
    value: string,
    target: Parameters<typeof bound.sessionSettings.use.update>[0] = { sessionId: session },
  ) => bound.sessionSettings.use.update(target, { plugin: reachPlugin.name, key: 'tier', value });
  /** 提供一个能用的沙箱，记下交给它的命令，一条都不真的跑 */
  const boxed = () => {
    const given: SandboxCommand[] = [];
    bound.provide.use(sandbox, {
      status: { available: true },
      spawn: async command => {
        given.push(command);
        return { wait: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }) } as SpawnHandle;
      },
    });
    return given;
  };
  const cd = (path: string) => host.sessionManager.use.setCurrentDir(session, path);
  const diff = async () =>
    String(
      toSource(
        await (bound.commands.use as CommandRegistry).run('diff', {
          sessionId: session,
          ...OWNER_TURN,
          people: [OWNER_TURN],
          args: [],
          raw: '/diff',
        }),
      ),
    );
  return { proj, env, tier, boxed, cd, diff };
}

/** 建仓库：a.txt 提交过，暂存了一处改动、工作区里又改了一处，b.txt 没跟踪 */
function seedRepo(proj: string) {
  git(proj, 'init', '-q');
  writeFileSync(join(proj, 'a.txt'), 'one\n');
  git(proj, 'add', 'a.txt');
  git(proj, '-c', 'user.name=zz', '-c', 'user.email=zz@example.invalid', 'commit', '-qm', 'zz');
  writeFileSync(join(proj, 'a.txt'), 'one\ntwo\n');
  git(proj, 'add', 'a.txt');
  writeFileSync(join(proj, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(proj, 'b.txt'), 'zz\n');
}

/** 一段：「$ 命令」与它的输出（去掉末尾的换行） */
const section = (label: string, output: string) => [
  `$ ${label}`,
  ...(output ? output.replace(/\n$/, '').split('\n') : []),
];

describe('/diff', () => {
  it('全机档：头一行写目录，三段依次是状态、暂存区与工作区的差异；用户配置里写了总是着色也不着色', async () => {
    const s = await start();
    await s.tier('full');
    writeFileSync(join(dirs.user, '.gitconfig'), '[color]\n\tui = always\n');
    seedRepo(s.proj);
    const status = git(s.proj, 'status', '--short');
    const cached = git(s.proj, 'diff', '--cached');
    const unstaged = git(s.proj, 'diff');
    expect(status).toBe('MM a.txt\n?? b.txt\n');
    expect(cached).toContain('+two');
    expect(unstaged).toContain('+three');
    const reply = await s.diff();
    expect(reply).not.toContain('\u001b[');
    expect(reply).toBe(
      [
        `git 工作树：${s.proj}`,
        ...section('git status --short', status),
        ...section('git diff --cached', cached),
        ...section('git diff', unstaged),
      ].join('\n'),
    );
  });

  it('在会话的当前目录（cd 过的）跑，不在主目录', async () => {
    const s = await start();
    await s.tier('full');
    const sub = dir(join(s.proj, 'sub'));
    seedRepo(sub);
    await s.cd(sub);
    const reply = await s.diff();
    expect(reply.split('\n').slice(0, 4)).toEqual([
      `git 工作树：${sub}`,
      '$ git status --short',
      'MM a.txt',
      '?? b.txt',
    ]);
  });

  it('命令带发指令的 owner 的环境（客户端报的那一份，不只留基本的几项）', async () => {
    const s = await start();
    await s.tier('full');
    seedRepo(s.proj);
    // 只有完整的环境里才有：经环境变量给 git 的配置，不列没跟踪的文件
    s.env({ ...ENV(), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'status.showUntrackedFiles', GIT_CONFIG_VALUE_0: 'no' });
    expect((await s.diff()).split('\n').slice(1, 4)).toEqual([
      '$ git status --short',
      'MM a.txt',
      '$ git diff --cached',
    ]);
  });

  it('git 的输出超过 400 行：留前 400 行，写明其余几行没有列出', async () => {
    const s = await start();
    await s.tier('full');
    git(s.proj, 'init', '-q');
    writeFileSync(join(s.proj, 'long.txt'), '');
    git(s.proj, 'add', 'long.txt');
    writeFileSync(join(s.proj, 'long.txt'), Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n'));
    const whole = [
      ...section('git status --short', git(s.proj, 'status', '--short')),
      ...section('git diff --cached', git(s.proj, 'diff', '--cached')),
      ...section('git diff', git(s.proj, 'diff')),
    ];
    expect(whole.length).toBeGreaterThan(500);
    expect(await s.diff()).toBe(
      [`git 工作树：${s.proj}`, ...whole.slice(0, 400), `其余 ${whole.length - 400} 行没有列出。`].join('\n'),
    );
  });

  it('git 的输出正好 400 行：全列出，不写其余', async () => {
    const s = await start();
    await s.tier('full');
    git(s.proj, 'init', '-q');
    writeFileSync(join(s.proj, 'long.txt'), '');
    git(s.proj, 'add', 'long.txt');
    const sized = (count: number) => {
      writeFileSync(join(s.proj, 'long.txt'), Array.from({ length: count }, (_, i) => `line ${i}\n`).join(''));
      return [
        ...section('git status --short', git(s.proj, 'status', '--short')),
        ...section('git diff --cached', git(s.proj, 'diff', '--cached')),
        ...section('git diff', git(s.proj, 'diff')),
      ];
    };
    // 多一行内容多一行差异：先量出不算内容的行数，再凑到 400
    const whole = sized(400 - (sized(1).length - 1));
    expect(whole).toHaveLength(400);
    expect(await s.diff()).toBe([`git 工作树：${s.proj}`, ...whole].join('\n'));
  });

  it('不是 git 仓库：照 git 的输出回，后面两段不跑', async () => {
    const s = await start();
    await s.tier('full');
    const [where, ran, said, ...rest] = (await s.diff()).split('\n');
    expect([where, ran]).toEqual([`git 工作树：${s.proj}`, '$ git status --short']);
    expect(said).toMatch(/^fatal: not a git repository/);
    // 临时目录单独挂载时 git 另说一句在哪里停下
    expect(rest.join('\n')).toMatch(/^(Stopping at filesystem boundary .*)?$/);
  });

  it('起不了 git（命令的 PATH 里没有它）：写明', async () => {
    const s = await start();
    await s.tier('full');
    s.env({ PATH: join(dirs.base, 'zz-no-bin'), HOME: dirs.user, LANG: 'C' });
    expect(await s.diff()).toBe(
      `起不了 git：这台机器上没有装 git 或它不在命令的 PATH 里，也可能是当前目录 ${s.proj} 已经不在了。`,
    );
  });

  it('关闭档（设在发指令的平台那一层）：判定拒，回它的原因，git 不跑', async () => {
    const s = await start();
    seedRepo(s.proj);
    await s.tier('off', { layer: { scope: 'platform', platform: OWNER_TURN.platform } });
    const reply = await s.diff();
    expect(reply).toContain('没有本地效果');
    expect(reply).not.toContain('$ git');
  });

  it('在沙箱里跑：这几条只看不写', async () => {
    const s = await start();
    await s.tier('workspace');
    const given = s.boxed();
    await s.diff();
    expect(given.map(({ cmd, readOnly }) => [cmd, readOnly])).toEqual(new Array(3).fill(['git', true]));
  });

  it('判定要问（没有可用的沙箱、要在本机执行），问不到人：拒，git 不跑', async () => {
    const s = await start();
    seedRepo(s.proj);
    await s.tier('workspace');
    const reply = await s.diff();
    expect(reply).toContain('没有可用的沙箱');
    expect(reply).toContain('要 owner 批准');
    expect(reply).not.toContain('$ git');
  });
});
