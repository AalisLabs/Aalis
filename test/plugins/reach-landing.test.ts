import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedLists, ReachRequest } from '../../packages/api-reach/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { defaultLanding, landingEntryProblem, landingRules } from '../../packages/plugin-reach/src/landing.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { inList, LISTS, listsOf, PATHS, reachPaths } from '../fixtures/reach.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 持久化与自动执行落点是触及插件的配置（landing）：一行一条，~/ 开头的是用户主目录下的路径（装着它的各级目录本身也算），
// 绝对路径，存储地址，其余是接在斜杠后面的正则（数据目录自己所在的路径不算）。默认条目就是现行的整张清单；判定与沙箱的
// 不可写清单都读它，改了配置跟着变。
// ════════════════════════════════════════════════════════════

/** 每个路径在落点里命中与否，与期望逐条比对 */
function expectHits(list: 'landing', cases: Array<[string, boolean]>, lists: ProtectedLists = LISTS) {
  expect(cases.map(([path]) => [path, inList(lists[list], path, lists)])).toEqual(cases);
}

describe('默认条目：现行的整张清单', () => {
  it('git 的钩子、配置与能把目录变成 git 仓库的文件', () => {
    expectHits('landing', [
      ['/u/code/proj/.git/hooks/pre-commit', true],
      ['/u/code/proj/.git/config', true],
      ['/u/code/proj/.git/config.worktree', true],
      ['/u/code/proj/.git/modules/sub/config', true],
      ['/u/code/proj/.git/modules/a/modules/b/config', true],
      ['/u/code/proj/.git/modules/sub/hooks/post-checkout', true],
      ['/u/code/proj/.git/worktrees/wt/config.worktree', true],
      // commondir 指向的目录被 git 当作共用目录，配置与钩子都从那里取
      ['/u/code/proj/.git/commondir', true],
      ['/u/code/proj/.git/worktrees/prod/commondir', true],
      ['/u/code/proj/.git/modules/sub/commondir', true],
      ['/u/code/proj/sub/.git', true], // 子模块工作树里文件形式的 .git
      ['/u/code/proj/.git/HEAD', false],
      ['/u/code/proj/.git/worktrees/wt/HEAD', false],
      ['/u/code/proj/.git/worktrees/wt/index', false],
      ['/u/code/proj/.git/config.lock', false], // git 先写锁文件再改名，改名落到 .git/config 才拦
      ['/u/code/proj/.git/objects/ab/cd', false],
      ['/u/code/proj/.git/index', false],
      ['/u/code/proj/src/head.ts', false],
    ]);
  });

  it('装着落点的目录本身也是落点：在别处摆好整棵子树再改名到位，改名的一端总会命中', async () => {
    expectHits('landing', [
      ['/u/code/proj/.vscode', true],
      ['/u/code/proj/.claude', true],
      ['/u/code/proj/.cursor', true],
      ['/u/code/proj/.codex', true],
      ['/u/code/proj/.vscode-old', false],
      ['/u/code/proj/.git/worktrees', true],
      ['/u/code/proj/.git/worktrees/wt', true],
      // 子模块的名字可以带斜杠、可以嵌套，按目录名列不全：.git/modules 整棵都是落点
      ['/u/code/proj/.git/modules', true],
      ['/u/code/proj/.git/modules/sub', true],
      ['/u/code/proj/.git/modules/sub/objects/ab/cd', true],
      ['/u/.config', true],
      ['/u/.config/systemd', true],
    ]);
    const mac = await listsOf({
      paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'landing',
      [
        ['/Users/u/Library', true],
        ['/Users/u/Library/Caches/x', false],
      ],
      mac,
    );
  });

  it('self：整个目录都是落点（存下来就会自己生效的内容，含宿主当代码装载的她写的插件），目录本身也算', () => {
    expectHits('landing', [
      [PATHS.self, true],
      [`${PATHS.self}/skills/s/SKILL.md`, true],
      [`${PATHS.self}/persona/default.yaml`, true],
      [`${PATHS.self}/plugins`, true],
      [`${PATHS.self}/plugins/zz/dist/index.js`, true],
      [`${PATHS.self}/zz-new/x`, true],
      [`${PATHS.data}/selfie/x`, false],
    ]);
  });

  it('shell 与登录', async () => {
    expectHits('landing', [
      ['/u/.zshrc', true],
      ['/u/.bashrc', true],
      ['/u/.profile', true],
      ['/u/.config/fish/config.fish', true],
      ['/u/.ssh/authorized_keys', true],
      ['/u/.ssh/config', true],
      ['/u/.gitconfig', true],
      ['/u/.config/git/config', true],
      ['/u/.config/systemd/user/x.service', true],
      ['/u/.config/autostart/x.desktop', true],
      ['/u/.config/other/x', false],
    ]);
    const mac = await listsOf({
      paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits('landing', [['/Users/u/Library/LaunchAgents/x.plist', true]], mac);
  });

  it('项目里会被工具自动执行的配置与项目指令', () => {
    expectHits('landing', [
      ['/u/code/proj/.envrc', true],
      ['/u/code/proj/.vscode/tasks.json', true],
      ['/u/code/proj/.vscode/settings.json', true],
      ['/u/code/proj/.vscode/launch.json', false],
      ['/u/code/proj/proj.code-workspace', true],
      ['/u/code/proj/.husky/pre-commit', true],
      ['/u/code/proj/.pre-commit-config.yaml', true],
      ['/u/code/proj/.claude/settings.json', true],
      ['/u/code/proj/.claude/settings.local.json', true],
      ['/u/code/proj/.mcp.json', true],
      ['/u/code/proj/.cursor/hooks.json', true],
      ['/u/code/proj/.cursor/mcp.json', true],
      ['/u/code/proj/.cursor/rules/a.mdc', false],
      ['/u/code/proj/.codex/config.toml', true],
      ['/u/code/proj/.codex/rules/a.rules', true],
      ['/u/code/proj/.codex/hooks.json', true],
      ['/u/code/proj/AALIS.md', true],
      ['/u/code/proj/docs/AGENTS.md', true],
      ['/u/code/proj/README.md', false],
      ['/u/code/proj/.aalis/settings.json', true],
      [`${PATHS.workspace}/a.md`, false], // 实例数据目录本身叫 .aalis，不算项目的 .aalis/
      [`${PATHS.workspace}/repo/.aalis/settings.json`, true], // 默认工作区里项目自己的 .aalis/ 照样算
      [`${PATHS.places}/onebot/group/20001/a.md`, false],
      [`${PATHS.places}/onebot/group/20001/.aalis/settings.json`, true], // 窗口文件夹里的也一样
    ]);
  });
});

describe('条目的写法', () => {
  /** 按条目生成的落点规则，数据目录 /u/.aalis、用户主目录 /u；存储根在数据目录下同名的目录 */
  const rulesOf = (entries: string[]) =>
    landingRules(entries, { userHome: '/u', data: PATHS.data, rootPath: async root => `${PATHS.data}/${root}` });
  const hits = async (entries: string[], cases: Array<[string, boolean]>) => {
    const rules = await rulesOf(entries);
    expect(cases.map(([path]) => [path, inList(rules, path)])).toEqual(cases);
  };

  it('~/ 开头的：用户主目录下的这一处与它下面的全部，装着它的各级目录本身也算（到用户主目录为止）', async () => {
    await hits(
      ['~/.local/share/zz-app/autorun'],
      [
        ['/u/.local/share/zz-app/autorun', true],
        ['/u/.local/share/zz-app/autorun/x', true],
        ['/u/.local/share/zz-app', true],
        ['/u/.local/share', true],
        ['/u/.local', true],
        ['/u/.local/share/other', false],
        ['/u', false],
      ],
    );
    // 末尾的斜杠去掉：沙箱按规则的根原样翻译
    expect(await rulesOf(['~/.zz-dir/'])).toEqual([{ path: '/u/.zz-dir' }]);
  });

  it('绝对路径与存储地址：这一处与它下面的全部', async () => {
    await hits(
      ['/etc/zz-app', 'self:/skills', 'places:/'],
      [
        ['/etc/zz-app/x', true],
        ['/etc', false],
        [`${PATHS.data}/self/skills/s/SKILL.md`, true],
        [`${PATHS.data}/self/persona/default.yaml`, false],
        [`${PATHS.data}/places/onebot/group/20001/a.md`, true],
      ],
    );
  });

  it('正则：整条接在斜杠后面，最外层的选择也一样；数据目录自己所在的路径不算，它里面的照样算', async () => {
    await hits(
      ['CLAUDE\\.md$|\\.zz-hooks(/|$)', '\\.aalis(/|$)'],
      [
        ['/u/code/proj/CLAUDE.md', true],
        ['/u/code/proj/docs/CLAUDE.md', true],
        ['/u/code/proj/NOTCLAUDE.md', false],
        ['/u/code/proj/.zz-hooks/x', true],
        ['/u/code/proj/a.zz-hooks', false],
        // 实例数据目录自己叫 .aalis：它与它里面的不因此都算，里面再出现的照样算
        [PATHS.data, false],
        [`${PATHS.workspace}/a.md`, false],
        [`${PATHS.workspace}/repo/.aalis/settings.json`, true],
        [`${PATHS.workspace}/repo/CLAUDE.md`, true],
        [`${PATHS.data}/CLAUDE.md`, true],
        ['/u/code/proj/.aalis/settings.json', true],
      ],
    );
  });

  it('写错的条目给出原因：空的、~/ 后面没有路径、没有这个存储根、不是合法的正则', () => {
    const problem = (entry: string) => {
      const found = landingEntryProblem(entry);
      return found && toSource(found);
    };
    expect(problem('')).toBe('受保护的落点里有空的条目');
    expect(problem('  ')).toBe('受保护的落点里有空的条目');
    expect(problem('~/')).toBe('受保护的落点：~/ 后面要写路径：~/');
    expect(problem('~//')).toBe('受保护的落点：~/ 后面要写路径：~//');
    expect(problem('zz-root:/x')).toBe('受保护的落点：没有这个存储根：zz-root:/x');
    expect(problem('(AALIS.md')).toBe('受保护的落点：不是合法的正则：(AALIS.md');
    for (const entry of [...defaultLanding('darwin'), ...defaultLanding('linux'), '/etc/x', 'C:\\x', 'self:/skills']) {
      expect(problem(entry), entry).toBeUndefined();
    }
  });
});

describe('触及插件的配置', () => {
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

  /** 起触及（配置里的落点给 landing，不给即默认），在一个项目工作区里建 owner 的会话，交回它的凭据与项目目录 */
  async function projectCredential(landing?: string[]) {
    const started = await startReach(dirs, landing === undefined ? {} : { reach: { landing } });
    apps.push(started.app);
    const project = dir(join(dirs.user, 'proj'));
    const session = await projectSession(started.host.sessionManager.use, project);
    return { credential: await started.host.reach.use.forCall(ownerTurn(session)), project };
  }

  const write = (path: string): ReachRequest => ({ effect: 'write', path });
  /** 写这个路径时判定的结果：放行，或要问时回给模型的话 */
  async function verdict(credential: Awaited<ReturnType<typeof projectCredential>>['credential'], path: string) {
    const result = await credential.require([write(path)]);
    return result.allowed ? 'allow' : result.message;
  }
  const LANDING = '这里会被自动执行或用于持久化';

  it('没配时按默认条目：项目指令与自动执行的配置写它要问，沙箱里写不了', async () => {
    const { credential, project } = await projectCredential();
    expect(await verdict(credential, join(project, 'AGENTS.md'))).toContain(LANDING);
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toContain(LANDING);
    expect(await verdict(credential, join(project, 'CLAUDE.md'))).toBe('allow');
    expect(inList(credential.sandboxPolicy().writeDeny, join(project, 'AGENTS.md'))).toBe(true);
  });

  it('改了配置判定与沙箱的不可写清单跟着变：删掉的那一类不问就能写，加上的要问', async () => {
    const landing = [
      ...defaultLanding(process.platform).filter(entry => entry !== '(AALIS|AGENTS)\\.md$'),
      'CLAUDE\\.md$',
    ];
    const { credential, project } = await projectCredential(landing);
    expect(await verdict(credential, join(project, 'AGENTS.md'))).toBe('allow');
    expect(await verdict(credential, join(project, 'CLAUDE.md'))).toContain(LANDING);
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toContain(LANDING);
    const { writeDeny } = credential.sandboxPolicy();
    expect(inList(writeDeny, join(project, 'AGENTS.md'))).toBe(false);
    expect(inList(writeDeny, join(project, 'CLAUDE.md'))).toBe(true);
  });

  it('清空了，会话的目录所在仓库的 git 目录照样按仓库保护', async () => {
    const git = dir(join(dirs.user, 'proj', '.git'));
    dir(join(git, 'objects'));
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    const { credential, project } = await projectCredential([]);
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toBe('allow');
    expect(await verdict(credential, join(git, 'hooks', 'pre-commit'))).toContain(LANDING);
    expect(await verdict(credential, join(git, 'index'))).toBe('allow');
  });

  it('写错了不激活，不悄悄回落到默认', async () => {
    const { app } = await startReach(dirs, { reach: { landing: ['~/.zshrc', '(AALIS.md'] } });
    apps.push(app);
    await pluginsSettled(app);
    const entry = app.plugins.getPlugin(reachPlugin.name);
    expect(entry?.state).toBe('error');
    expect(entry?.error).toContain('不是合法的正则：(AALIS.md');
  });
});
