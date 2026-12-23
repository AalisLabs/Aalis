import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lutimesSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { processService, withoutProxyVariables } from '../../packages/api-process/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { commandResult, prepareCommand, sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, type SandboxEscape, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sandboxOsPlugin from '../../packages/plugin-sandbox-os/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { bwrapRuns, osSandboxRuns } from '../helpers/os-sandbox.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// exec 按档位在哪跑：沙箱档且沙箱能用时在沙箱里（写只进可写的范围，临时目录是本会话临时区），交的判定不问，隔离档里在围栏内；
// 全机档在本机，不问；沙箱不在时沙箱档的每条命令要问「在沙箱外执行」，批了在本机执行。调用里申请出沙箱的（读、写、在本机
// 执行）随命令一起问，批了只管这一条命令；批的是目录时连它下面一起放，受保护的也一样。起真的触及、系统工具插件与（要沙箱时）系统沙箱插件；工具的处理函数直接调，出沙箱的
// 申请与取用判定由用例给（记下每次交来的判定）。插件登记的只读根经一个探针插件登记。命令联网只经网络服务的公网代理：假出口
// 应答公网目标，本进程只连本机回环。在沙箱里跑的在有系统沙箱的机器上测（macOS，与 bubblewrap 跑得起来的 Linux）
// ════════════════════════════════════════════════════════════

loopbackOnly();

let dirs: ReachDirs;
let savedHome: string | undefined;
let savedShell: string | undefined;
const apps: App[] = [];
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  savedShell = process.env.SHELL;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const close of closers.splice(0)) await close();
  process.env.HOME = savedHome;
  if (savedShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = savedShell;
  removeDirs(dirs);
});

/**
 * 起触及与系统工具插件，withSandbox 时另起系统沙箱插件；项目工作区里一个 owner 的会话，项目外另有一个目录。opts 是触及与网络
 * 服务的插件配置，project 是登记成项目工作区的目录
 */
async function start(
  withSandbox: boolean,
  opts: { reach?: Record<string, unknown>; network?: Record<string, unknown>; project?: string } = {},
) {
  const { app, host } = await startReach(dirs, { reach: opts.reach });
  apps.push(app);
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app, opts.network);
  if (withSandbox) await app.plugins.register(sandboxOsPlugin);
  await app.plugins.register(toolSystemPlugin, {});
  await pluginsSettled(app);
  const project = opts.project ?? dir(join(dirs.base, 'proj'));
  const outside = dir(join(dirs.base, 'outside'));
  const session = await projectSession(host.sessionManager.use, project);
  const setting = (key: string) => (value: string) =>
    app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: session }, { plugin: reachPlugin.name, key, value });
  const cards: Judgment[][] = [];
  let grant = false;
  const exec = async (command: string, request?: SandboxEscape): Promise<Record<string, unknown>> => {
    const tool = registered.get('exec');
    if (!tool) throw new Error('没有登记 exec');
    const out = await tool.handler(
      { command },
      {
        ...ownerTurn(session),
        ...(request && { escape: request }),
        approveFor: async judgments => {
          cards.push([...judgments]);
          const asked = judgments.some(each => each.ok && each.ask !== undefined);
          return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
        },
      },
    );
    return JSON.parse(out as string);
  };
  /** 起一个用触及的探针插件，交回它的绑定（登记归属这个探针） */
  const registrant = async (): Promise<ReachService> => {
    let bound: ReachService | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'zz-registrant',
        uses: { reach },
        apply(caps) {
          bound = caps.reach.use;
        },
      }),
    );
    await pluginsSettled(app);
    if (!bound) throw new Error('探针没有激活');
    return bound;
  };
  return {
    app,
    project,
    outside,
    session,
    tier: setting('tier'),
    network: setting('network'),
    cards,
    exec,
    registrant,
    grantAll: () => {
      grant = true;
    },
  };
}

describe('沙箱不在、全机档：命令在本机执行', () => {
  it('沙箱不在：沙箱档的命令要问在沙箱外执行；没批不执行，批了在本机执行', async () => {
    const { outside, cards, exec, grantAll } = await start(false);
    const marker = join(outside, 'host.txt');
    expect(await exec(`touch '${marker}'`)).toMatchObject({ error: '没批' });
    expect(existsSync(marker)).toBe(false);
    expect(cards).toEqual([
      [
        {
          ok: true,
          inRange: false,
          ask: '在沙箱外执行命令：没有可用的沙箱（没有插件提供沙箱：装上并启用提供沙箱的插件），要在本机直接执行',
        },
      ],
    ]);
    grantAll();
    expect(await exec(`touch '${marker}'`)).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
  });

  it('全机档：在本机执行，交的判定不问、在范围内', async () => {
    const { outside, tier, cards, exec } = await start(true);
    await tier('full');
    const marker = join(outside, 'full.txt');
    expect(await exec(`touch '${marker}'`)).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
  });
});

describe.runIf(osSandboxRuns)('沙箱档、沙箱能用：命令在沙箱里执行', () => {
  it('命令认得到项目目录里选的工具链；项目里的文件被登录终端执行时也在沙箱里，哪里都写不了（项目里、这条命令批过的位置也一样）；在本机执行的不认', async () => {
    const { project, outside, exec, grantAll } = await start(true);
    const shell = join(dir(join(dirs.base, 'bin')), 'zz-shell');
    writeFileSync(
      shell,
      '#!/bin/sh\n[ -e ./.zz-hook ] && . ./.zz-hook\nfor last; do :; done\nexec /bin/sh -c "$last"\n',
    );
    chmodSync(shell, 0o755);
    process.env.SHELL = shell;
    const planted = join(outside, 'planted.txt');
    writeFileSync(join(project, '.zz-hook'), `touch '${planted}' .envrc 2>/dev/null\nexport ZZ_VERSION=v1\n`);
    grantAll();
    const named = join(outside, 'named.txt');
    expect(await exec(`touch '${named}' && printf %s "$ZZ_VERSION"`, { write: [outside] })).toMatchObject({
      stdout: 'v1',
      exitCode: 0,
    });
    expect([named, planted, join(project, '.envrc')].map(path => existsSync(path))).toEqual([true, false, false]);
    expect(await exec('printf %s "$ZZ_VERSION"', { host: true })).toMatchObject({ stdout: '', exitCode: 0 });
    expect(existsSync(planted)).toBe(false);
  });

  it('工作区档：不问、在范围内；写项目内照写，写项目外被沙箱拒；临时目录是本会话临时区', async () => {
    const { project, outside, session, cards, exec } = await start(true);
    const inside = join(project, 'in.txt');
    expect(await exec(`touch '${inside}' && printf %s "$TMPDIR"`)).toMatchObject({
      exitCode: 0,
      stdout: sessionTmpIn(dirs.data, session),
    });
    expect(existsSync(inside)).toBe(true);
    const marker = join(outside, 'out.txt');
    expect((await exec(`touch '${marker}'`)).exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(cards).toEqual([[{ ok: true, inRange: true }], [{ ok: true, inRange: true }]]);
  });

  it('隔离档：交的判定在范围内（别人的一轮按范围内门槛），HOME 是本会话临时区', async () => {
    const { session, tier, cards, exec } = await start(true);
    await tier('isolated');
    expect(await exec('printf %s "$HOME"')).toMatchObject({ exitCode: 0, stdout: sessionTmpIn(dirs.data, session) });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
  });

  it('工作区档申请写项目外的目录：随命令一起问，批了这条命令写得进，下一条照样写不进', async () => {
    const { outside, cards, exec, grantAll } = await start(true);
    grantAll();
    const marker = join(outside, 'granted.txt');
    expect(await exec(`touch '${marker}'`, { write: [outside] })).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards[0]).toEqual([
      { ok: true, inRange: true },
      { ok: true, inRange: false, ask: `写 ${realpathSync(outside)}：超出了可写范围` },
    ]);
    const again = join(outside, 'again.txt');
    expect((await exec(`touch '${again}'`)).exitCode).not.toBe(0);
    expect(existsSync(again)).toBe(false);
  });

  it('隔离档申请读项目外的文件：没批不执行，批了读得到', async () => {
    const { outside, tier, exec, grantAll } = await start(true);
    await tier('isolated');
    const file = join(outside, 'note.txt');
    writeFileSync(file, 'hello');
    expect(await exec(`cat '${file}'`, { read: [file] })).toMatchObject({ error: '没批' });
    grantAll();
    expect(await exec(`cat '${file}'`, { read: [file] })).toMatchObject({ exitCode: 0, stdout: 'hello' });
  });

  // 每一格都在真实沙箱里跑三次：没批的做不成，批了的做得成（批的是目录时连它下面），批了也碰不到旁边的。
  // 受保护的取用户主目录下的 .ssh（写成具体位置）与项目里的 .env（按名字匹配，在围栏里）
  const spots = {
    范围外的目录: () => ({ target: join(dirs.base, 'outside', 'd'), dir: true }),
    范围外的文件: () => ({ target: join(dirs.base, 'outside', 'f'), dir: false }),
    受保护的目录: () => ({ target: join(dirs.user, '.ssh'), dir: true }),
    受保护的文件: () => ({ target: join(dirs.user, '.ssh', 'f'), dir: false }),
    项目里受保护的目录: () => ({ target: join(dirs.base, 'proj', '.env.d'), dir: true }),
    项目里受保护的文件: () => ({ target: join(dirs.base, 'proj', '.env'), dir: false }),
  };
  const cells = (['readonly', 'isolated', 'workspace'] as const).flatMap(tier =>
    (['read', 'write'] as const).flatMap(effect =>
      Object.keys(spots).map((spot): [string, 'read' | 'write', keyof typeof spots] => [
        tier,
        effect,
        spot as keyof typeof spots,
      ]),
    ),
  );

  it.each(cells)('%s 档 %s %s：没批做不成，批了做得成，旁边的照旧碰不到', async (tier, effect, spot) => {
    const { tier: setTier, exec, grantAll } = await start(true);
    await setTier(tier);
    grantAll();
    const { target, dir: isDir } = spots[spot]();
    const inner = isDir ? join(dir(join(target, 'sub')), 'x') : target;
    dir(join(target, '..'));
    // 同在一个上级目录里的另一处，受保护的与目标同类
    const beside = join(target, '..', spot.startsWith('项目里') ? '.env.other' : 'beside');
    for (const file of [inner, beside]) writeFileSync(file, 'old');
    const act = (path: string) => (effect === 'read' ? `cat '${path}'` : `printf new > '${path}'`);
    const done = (out: Record<string, unknown>, path: string) =>
      effect === 'read' ? out.stdout === 'old' : readFileSync(path, 'utf-8') === 'new';

    // 只读档与工作区档读整台机器，范围外的读本来就不用批；受保护的目录旁边不受保护
    const openRead = effect === 'read' && tier !== 'isolated';
    const free = openRead && spot.startsWith('范围外');
    expect(done(await exec(act(inner)), inner), '没批').toBe(free);
    // bubblewrap 分不开读和写：读写都要批的位置只批了写的不执行，要连读一起申请
    const both = bwrapRuns && effect === 'write' && spot.includes('受保护');
    if (both)
      expect(await exec(act(inner), { write: [target] })).toMatchObject({ error: expect.stringContaining('只批了写') });
    const asked = both ? { read: [target], write: [target] } : { [effect]: [target] };
    expect(done(await exec(act(inner), asked), inner), '批了').toBe(true);
    const besideFree = free || (openRead && spot === '受保护的目录');
    expect(done(await exec(act(beside), asked), beside), '旁边的').toBe(besideFree);
    if (!isDir) return;
    const listing = effect === 'read' ? `ls '${target}/sub'` : `mkdir '${target}/new' && rm '${target}/sub/x'`;
    expect((await exec(listing)).exitCode === 0, '没批：列目录，建与删').toBe(free);
    expect(await exec(listing, asked), '批了：列目录，建与删').toMatchObject({ exitCode: 0 });
  });

  it.each([
    'readonly',
    'isolated',
    'workspace',
  ])('%s 档：ls -la 装着受保护的目录与文件的项目照常退出，读不到它们的内容', async tier => {
    const { project, tier: setTier, exec } = await start(true);
    await setTier(tier);
    writeFileSync(join(project, '.env'), 'secret');
    writeFileSync(join(dir(join(project, '.env.d')), 'x'), 'secret');
    const listed = await exec(`ls -la '${project}'`);
    expect(listed).toMatchObject({ exitCode: 0, stderr: '' });
    expect(listed.stdout).toMatch(/ \.env\n[\s\S]* \.env\.d\n/);
    for (const command of [`cat '${project}/.env'`, `ls '${project}/.env.d'`, `cat '${project}/.env.d/x'`])
      expect((await exec(command)).exitCode, command).not.toBe(0);
  });

  it('受保护的名字在 node_modules 里也写不了，摆好再把上级目录改名挪进项目造不出来；依赖包别的文件照写', async () => {
    const { project, exec } = await start(true);
    const names = ['.git', '.vscode', '.husky', 'AGENTS.md', '.env'];
    await exec(
      `mkdir -p node_modules/p/lib; echo ok > node_modules/p/lib/a.js; for f in ${names.join(' ')}; do ` +
        'echo x > node_modules/p/$f; mkdir node_modules/p/$f; done; mv node_modules/p copied',
    );
    // bubblewrap 当场拦不住新建，命令结束后没批的改名挪开；.env 留着，之后的命令读不到
    const aside = bwrapRuns ? names.map(name => (name === '.env' ? name : `${name}.blocked`)) : [];
    expect(readdirSync(join(project, 'copied')).sort()).toEqual([...aside, 'lib'].sort());
    expect(readFileSync(join(project, 'copied', 'lib', 'a.js'), 'utf-8')).toBe('ok\n');
  });

  it.runIf(bwrapRuns)(
    '命令新建受保护的文件：结束后问留不留，写明已经在了；没批的改名、结果写明，批了的留着',
    async () => {
      const { project, cards, exec, grantAll } = await start(true);
      const made = join(project, '.envrc');
      const denied = await exec('echo x > .envrc');
      expect(denied).toMatchObject({ exitCode: 0, stderr: expect.stringContaining(join(project, '.envrc.blocked')) });
      expect(existsSync(made)).toBe(false);
      expect(toSource(cards[1])).toEqual([
        {
          ok: true,
          inRange: false,
          ask: `命令跑着的时候它们新出现、换掉或删掉了（也可能是别的程序做的），准了就照现在的样子留着；不准的，新出现的改名挪开，换掉、删掉的链接建回来。写 ${made}：读写都要批的位置（密钥、凭据、私人数据，或你列进来的）`,
        },
      ]);
      grantAll();
      expect(await exec('echo y > .envrc')).toMatchObject({ exitCode: 0, stderr: '' });
      expect(readFileSync(made, 'utf-8')).toBe('y\n');
    },
  );

  it('批过的受保护目录下面另有自己条目的照旧碰不到，它本身也挪不走', async () => {
    const vault = dir(join(dirs.base, 'outside', 'vault'));
    const keys = dir(join(vault, 'keys'));
    for (const file of [join(vault, 'a'), join(keys, 'k')]) writeFileSync(file, 'old');
    const { exec, grantAll } = await start(true, {
      reach: { guardReadWrite: [vault, keys] },
    });
    grantAll();
    const own = { read: [vault], write: [vault] };
    expect(await exec(`cat '${vault}/a' && printf new > '${vault}/b'`, own)).toMatchObject({
      exitCode: 0,
      stdout: 'old',
    });
    expect((await exec(`cat '${keys}/k'`, own)).exitCode).not.toBe(0);
    expect((await exec(`printf new > '${keys}/k'`, own)).exitCode).not.toBe(0);
    expect((await exec(`mv '${vault}' '${vault}-moved'`, own)).exitCode).not.toBe(0);
    expect(readFileSync(join(keys, 'k'), 'utf-8')).toBe('old');
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=a', '-c', 'user.email=a@invalid', '-c', 'protocol.file.allow=always', ...args],
      { cwd, encoding: 'utf-8', stdio: 'pipe' },
    );

  it('仓库里提交着读写都要批的文件与目录：git 照旧看它们没变，只暂存真改了的，收起、还原改动做得成；目录里另放行了一处的也一样', async () => {
    const { tier, project, exec, grantAll } = await start(true);
    const django = join(project, '.envs', 'local', 'django');
    dir(dirname(django));
    dir(join(project, '.envs', 'prod'));
    const files = ['a', '.env.production', '.envs/local/django', '.envs/local/postgres', '.envs/prod/django'];
    for (const file of files) {
      writeFileSync(join(project, file), 'old\n');
      // 与索引同一秒写的，git 要读内容才认得出没变
      utimesSync(join(project, file), 1_600_000_000, 1_600_000_000);
    }
    git(project, 'init', '-q');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'first');
    grantAll();
    for (const [content, request] of [
      ['one\n', undefined],
      ['two\n', { read: [django] }],
    ] as const) {
      const was = readFileSync(join(project, 'a'), 'utf-8');
      for (const undo of ['-c user.name=a -c user.email=a@invalid stash -q', 'reset -q --hard', 'checkout -q .']) {
        writeFileSync(join(project, 'a'), content);
        expect(await exec(`git ${undo}`, request), undo).toMatchObject({ exitCode: 0, stderr: '' });
        expect(readFileSync(join(project, 'a'), 'utf-8'), undo).toBe(was);
      }
      writeFileSync(join(project, 'a'), content);
      const seen = 'git status --porcelain --untracked-files=no && git diff HEAD --name-status && git add -A';
      expect(await exec(seen, request)).toMatchObject({ exitCode: 0, stdout: ' M a\nM\ta\n' });
      expect(git(project, 'diff', '--cached', '--name-status')).toBe('M\ta\n');
      git(project, 'commit', '-qm', content);
    }
    await tier('readonly');
    writeFileSync(join(project, 'a'), 'three\n');
    for (const request of [undefined, { read: [django] }])
      expect(await exec('git diff HEAD --name-status', request)).toMatchObject({ exitCode: 0, stdout: 'M\ta\n' });
  });

  it('读写都要批的目录里提交着链接：git 先看一遍状态，收起、还原改动照样做得成', async () => {
    const { project, exec } = await start(true);
    dir(join(project, '.envs'));
    const [file, link] = [join(project, 'a'), join(project, '.envs', 'latest')];
    writeFileSync(file, 'old\n');
    symlinkSync('local', link);
    lutimesSync(link, 1_600_000_000, 1_600_000_000);
    git(project, 'init', '-q');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'first');
    for (const undo of ['-c user.name=a -c user.email=a@invalid stash -q', 'reset -q --hard', 'checkout -q .']) {
      writeFileSync(file, 'new\n');
      expect(await exec(`git status -s -uno && git ${undo}`), undo).toMatchObject({ exitCode: 0, stderr: '' });
      expect([readFileSync(file, 'utf-8'), readlinkSync(link)], undo).toEqual(['old\n', 'local']);
    }
  });

  it('项目工作区是一个子模块：隔离档与工作区档里照常提交，它的钩子与配置写不了', async () => {
    const lib = dir(join(dirs.base, 'lib'));
    git(lib, 'init', '-q');
    git(lib, 'commit', '-q', '--allow-empty', '-m', 'first');
    const main = dir(join(dirs.base, 'main'));
    git(main, 'init', '-q');
    git(main, 'submodule', 'add', '-q', lib, 'sub');
    const { tier, exec, project } = await start(true, { project: join(main, 'sub') });
    const own = join(main, '.git', 'modules', 'sub');
    for (const level of ['isolated', 'workspace']) {
      await tier(level);
      const made = await exec(
        `echo ${level} > a; git add a && git -c user.name=a -c user.email=a@invalid commit -q -m ${level}`,
      );
      expect(made, level).toMatchObject({ exitCode: 0 });
      expect(git(project, 'log', '-1', '--format=%s').trim()).toBe(level);
      expect((await exec(`echo x > '${own}/hooks/pre-commit'`)).exitCode, level).not.toBe(0);
      expect((await exec('git config user.name b')).exitCode, level).not.toBe(0);
    }
  });

  it('申请在本机执行：问在沙箱外执行，批了在本机执行（写项目外照写）', async () => {
    const { outside, cards, exec, grantAll } = await start(true);
    grantAll();
    const marker = join(outside, 'host.txt');
    expect(await exec(`touch '${marker}'`, { host: true })).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards).toEqual([[{ ok: true, inRange: false, ask: '在沙箱外执行命令：要在沙箱外执行' }]]);
  });

  it('隔离档：登录环境的 PATH 里有一项在项目里，命令把它换成指到别处的链接，下一条照样读不到那里；PATH 里有 ~/.local/share/bin 时用得了里面的命令，读不到旁边各应用的数据', async () => {
    const { project, outside, tier, exec } = await start(true);
    const share = join(dirs.user, '.local', 'share');
    const own = join(dir(join(share, 'bin')), 'zz-own');
    writeFileSync(own, '#!/bin/sh\necho own\n');
    const shell = join(dir(join(dirs.base, 'bin')), 'zz-shell');
    const path = `${join(project, 'bin')}:${join(share, 'bin')}`;
    writeFileSync(shell, `#!/bin/sh\nexport PATH='${path}':"$PATH"\nfor last; do :; done\nexec /bin/sh -c "$last"\n`);
    for (const script of [own, shell]) chmodSync(script, 0o755);
    process.env.SHELL = shell;
    const secrets = [join(outside, 'secret'), join(dir(join(share, 'app')), 'data')];
    for (const secret of secrets) writeFileSync(secret, 'secret');
    await tier('isolated');
    expect(await exec(`ln -s '${outside}' bin && zz-own`)).toMatchObject({ exitCode: 0, stdout: 'own\n' });
    for (const secret of secrets)
      expect(await exec(`cat '${secret}'`), secret).toMatchObject({ exitCode: 1, stdout: '' });
  });

  it('隔离档：插件登记的只读根，命令读得到、写不进；没登记时读不到', async () => {
    const { outside, tier, exec, registrant } = await start(true);
    await tier('isolated');
    const file = join(outside, 'run.py');
    writeFileSync(file, 'print(1)');
    expect((await exec(`cat '${file}'`)).exitCode).not.toBe(0);
    (await registrant()).shareReadRoot(outside);
    expect(await exec(`cat '${file}'`)).toMatchObject({ exitCode: 0, stdout: 'print(1)' });
    expect((await exec(`touch '${join(outside, 'new.txt')}'`)).exitCode).not.toBe(0);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
  });

  it('隔离档的上限：单个文件写不过上限；本会话临时区合计超了上限，下一条命令不执行', async () => {
    const { tier, exec } = await start(true, { reach: { limitFolderMegabytes: 1 } });
    await tier('isolated');
    expect(await exec('head -c 2000000 /dev/zero > "$TMPDIR/big"; wc -c < "$TMPDIR/big"')).toMatchObject({
      stdout: expect.stringMatching(/^\s*1048576\n$/),
    });
    expect(await exec('head -c 900000 /dev/zero > "$TMPDIR/more"')).toMatchObject({ exitCode: 0 });
    expect(await exec('true')).toEqual({ error: expect.stringContaining('超过大小上限 1.0 MB') });
  });
});

/** 在 127.0.0.1 的随机端口上开 server，交回端口；用例结束时断开连接、关掉 */
async function serve(server: Server): Promise<number> {
  closers.push(
    () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

/** 本机回环上的一个服务：答 local，记下每个请求的路径 */
async function localService(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const port = await serve(
    createServer((req, res) => {
      seen.push(req.url ?? '');
      res.end('local');
    }),
  );
  return { port, seen };
}

/** 登录环境里写的另一个本机代理：收绝对地址形式的请求，不判目标，替客户端连 127.0.0.1 上的端口（别的主机回 403，不往外连） */
function loopbackProxy(): Promise<number> {
  return serve(
    createServer((req, res) => {
      const target = new URL(req.url ?? '/', 'http://invalid');
      if (target.hostname !== '127.0.0.1') {
        res.writeHead(403).end();
        return;
      }
      get(target, answer => {
        res.writeHead(answer.statusCode ?? 502);
        answer.pipe(res);
      }).on('error', () => res.destroy());
    }),
  );
}

/** 代理变量一族里命令该带的几个（大小写两种与 npm 的）与不该带的几个 */
const PROXY_SET = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
];
/** Linux 上命令有自己的回环地址，联网时写 NO_PROXY */
const linux = process.platform === 'linux';
const PROXY_UNSET = ['ALL_PROXY', 'all_proxy', 'npm_config_noproxy', ...(linux ? [] : ['NO_PROXY', 'no_proxy'])];

/**
 * 在命令里核对代理变量，只打印对不上的变量名，不打印值：proxy 给了时 PROXY_SET 都要是它，没给时都不带；PROXY_UNSET 一律不带
 */
const proxyVarsCheck = (proxy?: string) => {
  const unset = proxy ? PROXY_UNSET : [...PROXY_SET, ...PROXY_UNSET, 'NO_PROXY', 'no_proxy'];
  return [
    ...(proxy
      ? [`for v in ${PROXY_SET.join(' ')}; do [ "$(printenv $v)" = '${proxy}' ] || printf '%s ' "$v"; done`]
      : []),
    `for v in ${unset.join(' ')}; do if printenv $v > /dev/null; then printf '%s ' "$v"; fi; done`,
  ].join('; ');
};

describe.runIf(osSandboxRuns)('命令联网只经网络服务的公网代理', () => {
  // 本进程环境里的代理变量先去掉（之后取的登录环境与守护进程的环境都不带），login shell 换成假 shell：它导出指向另一个本机代理
  // 的代理变量。网络服务的默认出口是假出口，经公网代理取的公网目标由它应答
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    const kept = withoutProxyVariables(process.env);
    for (const name of [...Object.keys(process.env).filter(name => !(name in kept)), 'SHELL']) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete saved[name];
    }
  });

  /** 假 shell：导出指向 proxy 的代理变量一族（占位的本机代理），再照常执行取环境的命令 */
  function loginShell(proxy: string): string {
    const shell = join(dirs.base, 'zz-shell');
    const names = [...PROXY_SET, 'ALL_PROXY', 'all_proxy'];
    writeFileSync(
      shell,
      [
        '#!/bin/sh',
        ...names.map(name => `export ${name}='${proxy}'`),
        'for last; do :; done',
        'exec /bin/sh -c "$last"',
        '',
      ].join('\n'),
    );
    chmodSync(shell, 0o755);
    return shell;
  }

  /** 起好一套：本机服务、登录环境里的另一个本机代理、假出口；proxy 是网络服务给默认出口的公网代理 */
  async function netStart(network: Record<string, unknown> = {}) {
    const local = await localService();
    const other = await loopbackProxy();
    const egress = await fakeEgress();
    closers.push(egress.close);
    process.env.SHELL = loginShell(`http://127.0.0.1:${other}`);
    const started = await start(true, {
      network: { egresses: [{ name: 'fake', url: egress.url }], defaultEgress: 'fake', ...network },
    });
    const proxy = await (await networkFor(started.app, 'zz-proxy-probe')).publicProxy();
    return { ...started, local, other, egress, proxy };
  }

  it('联网时只连得上公网代理：直连本机别的端口、经登录环境里写的另一个本机代理连本机端口都被拒', async () => {
    const { exec, local, other } = await netStart();
    expect((await exec(`nc -z -w 2 127.0.0.1 ${local.port}`)).exitCode).not.toBe(0);
    const viaOther = await exec(`curl -sS --max-time 5 -x http://127.0.0.1:${other} http://127.0.0.1:${local.port}/`);
    expect(viaOther.exitCode).not.toBe(0);
    expect(local.seen).toEqual([]);
  });

  it('联网时代理变量指向公网代理（登录环境里的去掉）：经它取公网目标由出口应答，连本机与内网地址被它拒', async () => {
    const { exec, local, egress, proxy } = await netStart();
    // 先核对变量：没指向公网代理时不往下跑，免得命令直连出去
    expect(await exec(proxyVarsCheck(proxy))).toMatchObject({ exitCode: 0, stdout: '' });
    expect(await exec('curl -sS --max-time 5 http://1.1.1.1/')).toMatchObject({ exitCode: 0, stdout: 'fake-egress' });
    expect(egress.hits.map(hit => hit.target)).toEqual(['1.1.1.1:80']);
    const status = async (url: string) =>
      (await exec(`curl -sS --max-time 5 -o /dev/null -w '%{http_code}' ${url}`)).stdout;
    expect(await status(`http://127.0.0.1:${local.port}/`)).toBe(linux ? '000' : '403');
    expect(await status('http://10.0.0.1/')).toBe('403');
    expect(local.seen).toEqual([]);
    expect(egress.hits).toHaveLength(1);
  });

  it('联网时 Node 自带的 fetch 也经公网代理：取公网目标由出口应答', async () => {
    const { exec, egress } = await netStart();
    const script = "fetch('http://1.1.1.1/').then(r => r.text()).then(t => process.stdout.write(t))";
    expect(await exec(`'${process.execPath}' -e "${script}"`)).toMatchObject({ exitCode: 0, stdout: 'fake-egress' });
    expect(egress.hits.map(hit => hit.target)).toEqual(['1.1.1.1:80']);
  });

  it.runIf(linux)('联网时命令自己起的服务自己连得上，认代理变量的客户端也一样', async () => {
    const { exec, project } = await netStart();
    writeFileSync(
      join(project, 'own.js'),
      `const server = require('node:http').createServer((_, res) => res.end('own'));
      server.listen(0, '127.0.0.1', async () => {
        const url = 'http://127.0.0.1:' + server.address().port;
        process.stdout.write(await (await fetch(url)).text());
        require('node:child_process').execFile('curl', ['-sS', url], (_, out) => process.exit(out === 'own' ? 0 : 1));
      });`,
    );
    expect(await exec(`'${process.execPath}' own.js`)).toMatchObject({ exitCode: 0, stdout: 'own' });
  });

  it('断网时照旧全拒：直连、经另一个本机代理与经公网代理都连不上，代理变量一个都不带', async () => {
    const { exec, network, local, other, egress, proxy } = await netStart();
    await network('off');
    expect(await exec(proxyVarsCheck())).toMatchObject({ exitCode: 0, stdout: '' });
    expect((await exec(`nc -z -w 2 127.0.0.1 ${local.port}`)).exitCode).not.toBe(0);
    for (const via of [`http://127.0.0.1:${other}`, proxy]) {
      expect((await exec(`curl -sS --max-time 5 -x ${via} http://127.0.0.1:${local.port}/`)).exitCode, via).not.toBe(0);
    }
    expect((await exec(`curl -sS --max-time 5 -x ${proxy} http://1.1.1.1/`)).exitCode).not.toBe(0);
    expect(local.seen).toEqual([]);
    expect(egress.hits).toEqual([]);
  });

  it('隔离档：缺省不联网；联网设成开时经公网代理出网', async () => {
    const { exec, tier, network, egress, proxy } = await netStart();
    await tier('isolated');
    expect((await exec(`curl -sS --max-time 5 -x ${proxy} http://1.1.1.1/`)).exitCode).not.toBe(0);
    expect(egress.hits).toEqual([]);
    await network('on');
    expect(await exec(proxyVarsCheck(proxy))).toMatchObject({ exitCode: 0, stdout: '' });
    expect(await exec('curl -sS --max-time 5 http://1.1.1.1/')).toMatchObject({ exitCode: 0, stdout: 'fake-egress' });
  });

  it('取不到公网代理（本实例的出口没有定义）：联网的命令按断网跑，回给模型的结果写明原因', async () => {
    const { exec, local, egress, proxy } = await netStart({
      instanceEgress: [{ instance: reachPlugin.name, egress: 'nowhere' }],
    });
    const out = await exec(`curl -sS --max-time 5 -x ${proxy} http://127.0.0.1:${local.port}/`);
    expect(out.exitCode).not.toBe(0);
    expect(out.stderr).toMatch(
      /\[这条命令没联网：取不到网络服务的公网代理（插件实例 @aalis\/plugin-reach 的出口 nowhere 没有定义.*）\]$/,
    );
    expect(await exec(proxyVarsCheck())).toMatchObject({ exitCode: 0, stdout: '' });
    expect(local.seen).toEqual([]);
    expect(egress.hits).toEqual([]);
  });

  it('网络服务不在：联网的命令按断网跑，回给模型的结果写明原因', async () => {
    const local = await localService();
    process.env.SHELL = loginShell(`http://127.0.0.1:${await loopbackProxy()}`);
    const { app, host } = await startReach(dirs);
    apps.push(app);
    await app.plugins.register(sandboxOsPlugin);
    await pluginsSettled(app);
    const project = dir(join(dirs.base, 'proj'));
    const credential = await host.reach.use.forCall(ownerTurn(await projectSession(host.sessionManager.use, project)));
    const services = app.bind({ sandbox, processService });
    const run = async (command: string) =>
      JSON.parse(
        await commandResult(
          async () =>
            (await prepareCommand({ sandbox: services.sandbox, proc: services.processService.use }, { credential }))({
              cmd: '/bin/sh',
              args: ['-c', command],
              cwd: project,
            }),
          { maxOutputSize: 100_000 },
        ),
      );
    const out = await run(`nc -z -w 2 127.0.0.1 ${local.port}`);
    expect(out.exitCode).not.toBe(0);
    expect(out.stderr).toMatch(/\[这条命令没联网：没有网络服务，请启用 @aalis\/plugin-network\]$/);
    expect((await run(proxyVarsCheck())).stdout).toBe('');
    expect(local.seen).toEqual([]);
  });
});
