import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import {
  judgeReach,
  type PathMatcher,
  type ProtectedLists,
  type Reach,
  type ReachRequest,
  sandboxPolicyOf,
} from '../../packages/api-reach/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { type GuardList, guardField, guardRules, sandboxUnsupported } from '../../packages/plugin-reach/src/guards.js';
import { realOf } from '../../packages/plugin-reach/src/host-dirs.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { t } from '../../packages/plugin-reach/src/texts.js';
import { seatbeltProfile } from '../../packages/plugin-sandbox-os/src/seatbelt.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import {
  codeOf,
  contextOf,
  type Deployment,
  inList,
  LISTS,
  listsOf,
  PATHS,
  PROJECT,
  reachOf,
  reachPaths,
  USER,
} from '../fixtures/reach.js';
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
// 受保护的路径是触及插件的两项配置：读写都要批的（guardReadWrite）与只有写要批的（guardWrite）。每项是一列勾选：内置类别以 @
// 打头，按这次的部署现算，默认全勾；末尾是自己加的，~/ 开头的是用户主目录下的路径，绝对路径，存储地址，其余是接在斜杠后面的
// 正则（数据目录自己所在的路径不算）。写成具体位置的条目，上面各级目录整个换掉也要批。判定与沙箱读同一份，改了配置
// 跟着变。
// ════════════════════════════════════════════════════════════

/** 每个路径在这张清单里命中与否，与期望逐条比对 */
function expectHits(list: GuardList, cases: Array<[string, boolean]>, lists: ProtectedLists = LISTS) {
  expect(cases.map(([path]) => [path, inList(lists[list], path, lists)])).toEqual(cases);
}

const MAC: Deployment = {
  paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
  userHome: '/Users/u',
  platform: 'darwin',
  form: 'source',
  codeDirs: [],
};
const WINDOWS: Deployment = {
  paths: reachPaths('C:/Users/u/.aalis', 'C:/aalis'),
  userHome: 'C:/Users/u',
  platform: 'win32',
  form: 'source',
  codeDirs: [],
};
const LINUX: Deployment = { paths: PATHS, userHome: USER, platform: 'linux', form: 'source', codeDirs: [] };

describe('内置类别', () => {
  const names = (list: GuardList, platform: NodeJS.Platform) =>
    guardField(list, platform).options.map(option => option.value);

  it('勾选项按这个系统列出、默认全勾，各带一行说明；某类在这个系统上没有条目时不列', () => {
    expect(names('guardReadWrite', 'darwin')).toEqual([
      '@aalis-data',
      '@credentials',
      '@keychain',
      '@env',
      '@browsers',
      '@other-apps',
    ]);
    expect(names('guardReadWrite', 'linux')).toEqual([
      '@aalis-data',
      '@credentials',
      '@env',
      '@process-env',
      '@browsers',
    ]);
    expect(names('guardReadWrite', 'win32')).toEqual(['@aalis-data', '@credentials', '@keychain', '@env', '@browsers']);
    const write = ['@aalis-config', '@aalis-program', '@self', '@git', '@shell', '@autostart', '@project-config'];
    for (const platform of ['darwin', 'linux', 'win32'] as const)
      expect(names('guardWrite', platform), platform).toEqual([...write, '@instructions']);
    for (const list of ['guardReadWrite', 'guardWrite'] as const)
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const field = guardField(list, platform);
        expect(field.default, `${list} ${platform}`).toEqual(names(list, platform));
        expect(
          field.options.filter(option => !toSource(option.description)),
          `${list} ${platform}`,
        ).toEqual([]);
      }
  });

  it('配置里去掉勾的类别照样在勾选项里', () => {
    const field = reachPlugin.configSchema?.guardWrite as { options: Array<{ value: unknown }> };
    expect(field.options.map(option => option.value)).toEqual(guardField('guardWrite', process.platform).default);
    expect(validateConfig(reachPlugin.configSchema, { guardWrite: ['@git'] })).toEqual([]);
  });

  it('别的应用的数据（macOS）：两个 Containers 目录在只读、工作区档下读要批，全机档不拦', async () => {
    const lists = await listsOf(MAC);
    const read = (path: string): ReachRequest => ({ effect: 'read', path });
    for (const path of [
      '/Users/u/Library/Containers/zz.app/Data/a.png',
      '/Users/u/Library/Group Containers/zz.group/x.db',
    ]) {
      for (const tier of ['readonly', 'workspace', 'isolated'] as const)
        expect(codeOf(judgeReach(reachOf({ tier, lists }), read(path))), `${tier} ${path}`).toBe(
          'ask:guard-read-write',
        );
      expect(codeOf(judgeReach(reachOf({ tier: 'full', lists }), read(path)))).toBe('allow');
    }
    expect(codeOf(judgeReach(reachOf({ lists }), read('/Users/u/Library/Caches/x')))).toBe('allow');
  });

  it('凭据：cargo 的发布令牌（~/.cargo 下的 credentials.toml 与旧名 credentials）算，~/.cargo 下别的不算', () => {
    expectHits('guardReadWrite', [
      ['/u/.cargo/credentials.toml', true],
      ['/u/.cargo/credentials', true],
      ['/u/.cargo/config.toml', false],
      ['/u/.cargo/bin/cargo', false],
      ['/u/.cargo/registry/index/x', false],
    ]);
  });

  it('凭据：RubyGems 的发布令牌 ~/.gem/credentials 与 uv 的凭据库 ~/.local/share/uv/credentials 算，同目录下别的不算', () => {
    expectHits('guardReadWrite', [
      ['/u/.gem/credentials', true],
      ['/u/.gem/bin/rake', false],
      ['/u/.gem/specs/x', false],
      ['/u/.local/share/uv/credentials', true],
      ['/u/.local/share/uv/credentials/credentials.toml', true],
      ['/u/.local/share/uv/python/x', false],
      ['/u/.local/share/uv/tools/x', false],
      ['/u/.local/bin/uv', false],
    ]);
  });

  it('进程的环境变量（Linux）：各进程与各线程的 environ 读写都要批，与读环境变量同一个判法；进程目录里别的不算', () => {
    expect(LISTS.platform).toBe('linux');
    for (const tier of ['readonly', 'workspace'] as const) {
      const reach = reachOf({ tier });
      expect(codeOf(judgeReach(reach, { effect: 'read', env: true })), tier).toBe('ask:guard-read-write');
      for (const path of ['/proc/4242/environ', '/proc/4242/task/4243/environ']) {
        expect(codeOf(judgeReach(reach, { effect: 'read', path })), `${tier} ${path}`).toBe('ask:guard-read-write');
        expect(codeOf(judgeReach(reach, { effect: 'write', path })), `${tier} ${path}`).toBe('ask:guard-read-write');
      }
    }
    expectHits('guardReadWrite', [
      ['/proc/4242/environ', true],
      ['/proc/4242/task/4243/environ', true],
      ['/proc/4242/cmdline', false],
      ['/proc/4242/task/4243/stat', false],
      ['/proc/4242/environ.bak', false],
      ['/u/proc/4242/environ', false],
    ]);
  });

  it.runIf(process.platform === 'linux')(
    '进程的环境变量（Linux）：/proc/self 与 /proc/thread-self 经真实路径落到带进程号、线程号的写法上',
    async () => {
      expect(await realOf('/proc/self/environ', 'linux')).toBe(`/proc/${process.pid}/environ`);
      expect(await realOf('/proc/thread-self/environ', 'linux')).toMatch(
        new RegExp(`^/proc/${process.pid}/task/[0-9]+/environ$`),
      );
    },
  );

  it('git 的钩子、配置与能把目录变成 git 仓库的文件', () => {
    expectHits('guardWrite', [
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

  it('裸仓库的两种约定名字（.bare 与 <名字>.git）照 .git 算：目录本身与它里面的钩子、配置；名字只是相近的不算', () => {
    expectHits('guardWrite', [
      ['/u/code/proj/.bare', true],
      ['/u/code/proj/.bare/hooks/pre-commit', true],
      ['/u/code/proj/.bare/config', true],
      ['/u/code/proj/.bare/worktrees/main', true],
      ['/u/code/proj/.bare/worktrees/main/config.worktree', true],
      ['/u/code/proj/backup.git', true],
      ['/u/code/proj/backup.git/hooks/x', true],
      ['/u/code/proj/backup.git/config', true],
      ['/u/code/proj/backup.git/modules/sub/config', true],
      ['/u/code/proj/.bare/HEAD', false],
      ['/u/code/proj/.bare/objects/ab/cd', false],
      ['/u/code/proj/.bare/worktrees/main/index', false],
      ['/u/code/proj/backup.git/objects/ab/cd', false],
      ['/u/code/proj/.github', false],
      ['/u/code/proj/.github/hooks/x', false],
      ['/u/code/proj/.gitignore', false],
      ['/u/code/proj/.gitmodules', false],
      ['/u/code/proj/.gitattributes', false],
      ['/u/code/proj/git/config', false],
      ['/u/code/proj/git/hooks/x', false],
      ['/u/code/proj/bare/config', false],
      ['/u/code/proj/bare/hooks/x', false],
      ['/u/code/proj/x.bare/config', false],
      ['/u/code/proj/_bare/config', false],
      ['/u/code/proj/legit/config', false],
      ['/u/code/proj/x.gitx/config', false],
      ['/u/code/proj/x.gitx/hooks/x', false],
    ]);
  });

  it('按名字写的目录本身也算：在别处摆好整棵子树再改名到位，改名的一端总会命中', () => {
    expectHits('guardWrite', [
      ['/u/code/proj/.vscode', true],
      ['/u/code/proj/.claude', true],
      ['/u/code/proj/.cursor', true],
      ['/u/code/proj/.codex', true],
      ['/u/code/proj/.vscode-old', false],
      ['/u/code/proj/.git/worktrees', true],
      ['/u/code/proj/.git/worktrees/wt', true],
      // 子模块的名字可以带斜杠、可以嵌套，按目录名列不全：.git/modules 整棵都算
      ['/u/code/proj/.git/modules', true],
      ['/u/code/proj/.git/modules/sub', true],
      ['/u/code/proj/.git/modules/sub/objects/ab/cd', true],
    ]);
  });

  it('self：整个目录都算（存下来就会自己生效的内容，含宿主当代码装载的她写的插件），目录本身也算', () => {
    expectHits('guardWrite', [
      [PATHS.self, true],
      [`${PATHS.self}/skills/s/SKILL.md`, true],
      [`${PATHS.self}/persona/default.yaml`, true],
      [`${PATHS.self}/plugins`, true],
      [`${PATHS.self}/plugins/zz/dist/index.js`, true],
      [`${PATHS.self}/zz-new/x`, true],
      [`${PATHS.data}/selfie/x`, false],
    ]);
  });

  it('shell 与登录、开机自启', async () => {
    expectHits('guardWrite', [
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
    expectHits('guardWrite', [['/Users/u/Library/LaunchAgents/x.plist', true]], await listsOf(MAC));
  });

  it('Windows：工具存在 AppData 里的凭据、系统的凭据库与浏览器资料读写都要批，同目录下别的不算', async () => {
    expectHits(
      'guardReadWrite',
      [
        ['C:/Users/u/_netrc', true],
        ['C:/Users/u/AppData/Roaming/GitHub CLI/hosts.yml', true],
        ['C:/Users/u/AppData/Roaming/gnupg/pubring.kbx', true],
        ['C:/Users/u/AppData/Roaming/uv/data/credentials/credentials.toml', true],
        ['C:/Users/u/AppData/Roaming/uv/data/python/x', false],
        ['C:/Users/u/AppData/Roaming/npm/etc/npmrc', true],
        ['C:/Users/u/AppData/Roaming/npm/node_modules/zz/index.js', false],
        ['C:/Users/u/AppData/Roaming/Microsoft/Credentials/x', true],
        ['C:/Users/u/AppData/Roaming/Microsoft/Vault/x', true],
        ['C:/Users/u/AppData/Roaming/Microsoft/Protect/x', true],
        ['C:/Users/u/AppData/Roaming/Microsoft/Crypto/x', true],
        ['C:/Users/u/AppData/Local/Microsoft/Credentials/x', true],
        ['C:/Users/u/AppData/Local/Microsoft/Vault/x', true],
        ['C:/Users/u/AppData/Local/Microsoft/WindowsApps/python.exe', false],
        ['C:/Users/u/AppData/Local/Google/Chrome/User Data/Default/Network/Cookies', true],
        ['C:/Users/u/AppData/Local/Google/Chrome Beta/User Data', true],
        // 单用户安装的命令行工具放在旁边
        ['C:/Users/u/AppData/Local/Google/Cloud SDK/google-cloud-sdk/bin/gcloud.cmd', false],
        ['C:/Users/u/AppData/Local/Microsoft/Edge/User Data/Default/Login Data', true],
        ['C:/Users/u/AppData/Local/Microsoft/Edge SxS/User Data/Local State', true],
        ['C:/Users/u/AppData/Roaming/Mozilla/Firefox/Profiles/x/logins.json', true],
        ['C:/Users/u/AppData/Local/Packages/Mozilla.Firefox_n80bbvh6b1yt2/LocalCache/x', true],
        ['C:/Users/u/AppData/Local/Packages/sandbox.zz/AC/Temp/x', false],
        ['C:/Users/u/AppData/Local/Temp/x', false],
      ],
      await listsOf(WINDOWS),
    );
  });

  it('Windows：启动文件夹与 PowerShell 的 profile 改了要批，文档目录挪到别处的也认得', async () => {
    expectHits(
      'guardWrite',
      [
        ['C:/Users/u/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.cmd', true],
        ['C:/Users/u/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/x.lnk', false],
        ['C:/Users/u/Documents/PowerShell/Microsoft.PowerShell_profile.ps1', true],
        ['C:/Users/u/Documents/WindowsPowerShell/profile.ps1', true],
        ['C:/Users/u/OneDrive/Documents/PowerShell/Microsoft.VSCode_profile.ps1', true],
        ['C:/Users/u/Documents/PowerShell/Scripts/x.ps1', false],
        ['C:/Users/u/code/profile.ps1', false],
        ['C:/Users/u/.bashrc', true],
      ],
      await listsOf(WINDOWS),
    );
  });

  it('项目里会被工具自动执行的配置与项目指令', () => {
    expectHits('guardWrite', [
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

  it('按名字匹配写的类别（.env、git、项目配置与项目指令）的规则带 byName，凭据里两份放在各处工具安装目录下的也是，其余都写成具体位置', async () => {
    const kinds = async (list: GuardList) => {
      const out: Record<string, string> = {};
      for (const name of guardField(list, 'linux').default) {
        const rules = await guardRules(list, [name], contextOf(LINUX));
        out[name] =
          rules.length === 0
            ? 'none'
            : rules.every(rule => rule.byName)
              ? 'byName'
              : rules.some(rule => rule.byName)
                ? 'mixed'
                : 'located';
      }
      return out;
    };
    expect(await kinds('guardReadWrite')).toEqual({
      '@aalis-data': 'located',
      '@credentials': 'mixed',
      '@env': 'byName',
      '@process-env': 'located',
      '@browsers': 'located',
    });
    expect(await kinds('guardWrite')).toEqual({
      '@aalis-config': 'located',
      '@aalis-program': 'located',
      '@self': 'located',
      '@git': 'byName',
      '@shell': 'located',
      '@autostart': 'located',
      '@project-config': 'byName',
      '@instructions': 'byName',
    });
  });
});

describe('自己加的路径', () => {
  /** 按条目生成的规则，数据目录 /u/.aalis、用户主目录 /u；存储根在数据目录下同名的目录 */
  const rulesOf = (entries: string[]) => guardRules('guardWrite', entries, contextOf(LINUX));
  const hits = async (entries: string[], cases: Array<[string, boolean]>) => {
    const rules = await rulesOf(entries);
    expect(cases.map(([path]) => [path, inList(rules, path)])).toEqual(cases);
  };

  it('~/ 开头的：用户主目录下的这一处与它下面的全部', async () => {
    await hits(
      ['~/.local/share/zz-app/autorun'],
      [
        ['/u/.local/share/zz-app/autorun', true],
        ['/u/.local/share/zz-app/autorun/x', true],
        ['/u/.local/share/zz-app', false],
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

  it('正则：整条接在斜杠后面，最外层的选择也一样；数据目录自己所在的路径不算，它里面的照样算；规则带 byName', async () => {
    await hits(
      ['GUIDE\\.md$|\\.zz-hooks(/|$)', '\\.aalis(/|$)'],
      [
        ['/u/code/proj/GUIDE.md', true],
        ['/u/code/proj/docs/GUIDE.md', true],
        ['/u/code/proj/NOTGUIDE.md', false],
        ['/u/code/proj/.zz-hooks/x', true],
        ['/u/code/proj/a.zz-hooks', false],
        // 实例数据目录自己叫 .aalis：它与它里面的不因此都算，里面再出现的照样算
        [PATHS.data, false],
        [`${PATHS.workspace}/a.md`, false],
        [`${PATHS.workspace}/repo/.aalis/settings.json`, true],
        [`${PATHS.workspace}/repo/GUIDE.md`, true],
        [`${PATHS.data}/GUIDE.md`, true],
        ['/u/code/proj/.aalis/settings.json', true],
      ],
    );
    expect((await rulesOf(['GUIDE\\.md$'])).every(rule => rule.byName)).toBe(true);
    expect((await rulesOf(['~/.zz', '/etc/zz', 'self:/zz'])).some(rule => rule.byName)).toBe(false);
  });

  it('写错的条目给出原因：空的、~/ 后面没有路径、没有这个存储根、不是合法的正则、不认得的 @ 名字（另一项的类别也不认）', () => {
    const problem = (list: GuardList, entry: string) => {
      const issues = validateConfig(reachPlugin.configSchema, { [list]: [entry] });
      return issues.length === 0 ? undefined : toSource(issues[0].text);
    };
    expect(problem('guardWrite', '')).toBe('只有写要批的路径里有空的条目');
    expect(problem('guardWrite', '  ')).toBe('只有写要批的路径里有空的条目');
    expect(problem('guardWrite', '~/')).toBe('只有写要批的路径：~/ 后面要写路径：~/');
    expect(problem('guardWrite', '~//')).toBe('只有写要批的路径：~/ 后面要写路径：~//');
    expect(problem('guardWrite', 'zz-root:/x')).toBe('只有写要批的路径：没有这个存储根：zz-root:/x');
    expect(problem('guardWrite', '(AALIS.md')).toBe('只有写要批的路径：不是合法的正则：(AALIS.md');
    expect(problem('guardWrite', '@zz')).toBe('只有写要批的路径：没有这个内置类别：@zz');
    expect(problem('guardWrite', '@credentials')).toBe('只有写要批的路径：没有这个内置类别：@credentials');
    expect(problem('guardReadWrite', '@git')).toBe('读写都要批的路径：没有这个内置类别：@git');
    expect(problem('guardReadWrite', '(x')).toBe('读写都要批的路径：不是合法的正则：(x');
    for (const entry of ['/etc/x', 'C:\\x', 'self:/skills', '~/.zz', 'zz\\.md$'])
      for (const list of ['guardReadWrite', 'guardWrite'] as const) expect(problem(list, entry), entry).toBeUndefined();
  });

  // 不分大小写的系统上判定先把路径折叠（见 api-reach 的 foldPath），再用不分大小写的正则比：按名字写的项要与折叠后的写法逐字
  // 对得上，不然连写法相同的路径也对不上。前一列是对不上的写法，后一列是折叠后的写法
  const FOLDED: Array<[string, string]> = [
    ['Straße', 'strasse'],
    ['\u017fecret', 'secret'],
    ['con\ufb01g', 'config'],
    ['\u1f82', '\u1f02\u03b9'],
    ['cafe\u0301', 'caf\u00e9'],
    // 开尔文符号转小写是 k，正则不分大小写时却不把它与 k 当成同一个字
    ['\u212aey', 'key'],
  ];
  // 正则不分大小写时不认码位 0xFFFF 以上的字母的大小写，只有写成小写的对得上
  const ASTRAL: [string, string] = ['\u{10400}x', '\u{10428}x'];

  it('按名字写的项在 macOS 与 Windows 上与折叠后的写法逐字对不上（ß、ſ、ﬁ、带下标 iota 的希腊字母、分解写法、开尔文符号、码位 0xFFFF 以上的大写字母）：报错，给出折叠后的写法；Linux 上照收', () => {
    const problem = (platform: NodeJS.Platform, entry: string) => {
      const issue = guardField('guardWrite', platform).validate([entry]);
      return issue === undefined ? undefined : toSource(issue);
    };
    for (const [entry, folded] of [...FOLDED, ASTRAL]) {
      for (const platform of ['darwin', 'win32'] as const)
        expect(problem(platform, entry), `${platform} ${entry}`).toBe(
          `只有写要批的路径：这个系统上按名字比时，路径先按文件系统的规则折叠（大小写、ß 与 ss、ſ 与 s、ﬁ 与 fi、组合与分解写法认作同名），这样写连写法相同的路径也对不上，改写成折叠后的写法 ${folded}：${entry}`,
        );
      expect(problem('linux', entry), entry).toBeUndefined();
    }
  });

  it('与折叠后的写法逐字对得上的项在 macOS 上照收（ASCII 只差大小写的也算），原写法与折叠写法的路径都命中', async () => {
    const entries = FOLDED.map(([, folded]) => folded.toUpperCase());
    expect(
      guardField('guardWrite', 'darwin').validate([...entries, 'SSH', 'Caf\u00e9', '[A-Z]y$', '秘密$']),
    ).toBeUndefined();
    const rules = await guardRules('guardWrite', entries, contextOf(MAC));
    for (const [entry, folded] of FOLDED)
      for (const path of [`/Users/u/code/${entry}`, `/Users/u/code/${folded}`])
        expect(inList(rules, path, MAC), path).toBe(true);
  });

  it('正则只收判定与沙箱意思相同的写法，别的报出是哪一条、哪种写法（各种写法两边中不中由 sandbox-exec 逐种核过）', () => {
    const problem = (entry: string) => {
      const issues = validateConfig(reachPlugin.configSchema, { guardReadWrite: [entry] });
      return issues.length === 0 ? undefined : toSource(issues[0].text);
    };
    for (const [entry, form] of [
      ['secret\\d$', '\\d'],
      ['\\w+$', '\\w'],
      ['k\\s$', '\\s'],
      ['\\bword$', '\\b'],
      ['t\\x41$', '\\x'],
      ['(a)\\1b$', '\\1'],
      ['(?:foo|bar)\\.txt$', '(?'],
      ['(?=a)a9$', '(?'],
      ['deploy_[a-z]{2}\\.sh$', '{'],
      ['^nope', '^'],
      ['(^|/)top$', '^'],
      ['z+?$', '+?'],
      ['b(cy??)d$', '??'],
      ['u[a\\-z]$', '[a\\-z]'],
      ['secret[[:digit:]]$', '[[:digit:]'],
      ['h[a-]$', '[a-]'],
      ['x[a-c-e]$', '[a-c-e]'],
      ['q[Z-a]$', '[Z-a]'],
      ['caf[é]$', '[é]'],
      ['x[\\.]y', '[\\.]'],
      ['a\tb', '\t'],
      ['r.$', '.'],
      ['a.?b', '.?'],
      ['s[^/]$', '[^/]'],
      ['i[^-a]$', '[^-a]'],
      ['秘密?$', '密?'],
      ['a]b', ']'],
      ['x[]y', '[]'],
      ['ab.', '.'],
    ])
      expect(problem(entry), entry).toBe(`读写都要批的路径：沙箱不认正则里的 ${form}，只用说明里列的写法：${entry}`);
    for (const entry of [
      '\\.secret$',
      'secret[0-9]$',
      '(foo|bar)\\.txt$',
      '[^/]+\\.pem$',
      '.+\\.key$',
      'x.*y',
      'ab?c$',
      '(ab)+$',
      '(秘)?x$',
      '秘密$',
      '\\(x\\)\\[y\\]\\{z\\}\\-\\/\\_\\\\$',
      '[-a-z0-9_.]+$',
      '[^-a]+$',
      '[A-Z]y$',
      'x$|y$',
      '(e|)f$',
      'c$d',
    ])
      expect(problem(entry), entry).toBeUndefined();
  });

  it('内置类别与触及补的规则里的正则都在这些写法里', async () => {
    const forms = (matcher: PathMatcher) =>
      'path' in matcher ? [] : [('pattern' in matcher ? matcher.pattern : matcher.rest).replace(/^\^/, '')];
    for (const deployment of [LINUX, MAC])
      for (const list of ['guardReadWrite', 'guardWrite'] as const) {
        const rules = await guardRules(list, guardField(list, deployment.platform).default, contextOf(deployment));
        for (const rule of rules)
          for (const matcher of [rule, ...(rule.except ?? [])])
            for (const source of forms(matcher)) expect(sandboxUnsupported(source), source).toBeUndefined();
      }
    const policy = sandboxPolicyOf(reachOf({ ...PROJECT, gitDirs: ['/u/code/proj.git'] }));
    for (const rule of policy.writeDeny)
      for (const source of forms(rule)) expect(sandboxUnsupported(source), source).toBeUndefined();
  });
});

describe('写成具体位置的条目：上面各级目录整个换掉也要批', () => {
  const whole = (path: string): ReachRequest => ({ effect: 'write', path, whole: true });
  const write = (path: string): ReachRequest => ({ effect: 'write', path });

  it('~/ 开头的、绝对路径与存储地址：装着它的各级目录改名、删掉要批，只写目录本身不算；按正则写的不算', async () => {
    const guardWrite = await guardRules(
      'guardWrite',
      ['~/.local/share/zz-app/autorun', '/etc/zz-app', 'self:/skills', 'zz-name$'],
      contextOf(LINUX),
    );
    const reach = reachOf({ ...PROJECT, lists: { platform: 'linux', guardReadWrite: [], guardWrite } });
    const code = (request: ReachRequest) => codeOf(judgeReach(reach, request));
    for (const path of ['/u/.local/share/zz-app', '/u/.local', '/u', '/etc', '/', '/etc/zz-app', PATHS.self])
      expect(code(whole(path)), path).toBe('ask:guard-write');
    expect(code(whole('/etc/zz-other'))).toBe('ask:write-path');
    expect(code(write('/u/.local'))).toBe('ask:write-path');
    // 按正则写的：命中的路径本身照样算，装着它的目录照写判
    expect(code(whole('/u/code/proj/zz-name'))).toBe('ask:guard-write');
    expect(code(whole('/u/code/proj/src'))).toBe('allow');
  });

  it('内置类别展开出的具体路径同样：装着凭据、本应用的程序的目录整个换掉要批，按它所在的那张清单', () => {
    const code = (request: ReachRequest) => codeOf(judgeReach(reachOf(PROJECT), request));
    expect(code(whole('/u/.config'))).toBe('ask:guard-read-write'); // 装着 ~/.config/gh
    expect(code(whole('/u'))).toBe('ask:guard-read-write');
    expect(code(whole('/opt/plugins'))).toBe('ask:guard-write'); // 装着安装集外加载的插件
    expect(code(write('/u/.config'))).toBe('ask:write-path'); // 只写装着它的目录本身不算
    expect(code(write('/u/.config/zz-app.json'))).toBe('ask:write-path');
  });

  it('目录加余下一截的条目同样：源码形态下各包的目录与 packages 本身、不叫 .git 的 git 目录的上级，整个换掉要批；包里别的照常', () => {
    const code = (reach: Reach, request: ReachRequest) => codeOf(judgeReach(reach, request));
    const running = reachOf({ home: PATHS.app });
    for (const path of [`${PATHS.app}/packages/core`, `${PATHS.app}/packages`])
      expect(code(running, whole(path)), path).toBe('ask:guard-write');
    expect(code(running, whole(`${PATHS.app}/packages/core/src`))).toBe('allow');
    expect(code(running, write(`${PATHS.app}/packages/core`))).toBe('allow'); // 只写目录本身不算
    const repo = reachOf({ home: '/u/code/proj', gitDirs: ['/u/code/proj/meta/gitdir'] });
    for (const path of ['/u/code/proj/meta', '/u/code/proj/meta/gitdir'])
      expect(code(repo, whole(path)), path).toBe('ask:guard-write');
    expect(code(repo, whole('/u/code/proj/src'))).toBe('allow');
  });

  it('按名字匹配的（byName）、余下一截里不是整段的名字不算：整个换掉照写判', () => {
    const lists = {
      platform: 'linux' as const,
      guardReadWrite: [],
      guardWrite: [
        { under: '/u/code/proj/d', rest: '^/(.*/)?x$', byName: true as const },
        { under: '/u/code/proj', rest: '^/zz(a|b)/c$' },
      ],
    };
    const reach = reachOf({ home: '/u/code/proj', lists });
    expect(codeOf(judgeReach(reach, whole('/u/code/proj/d')))).toBe('allow');
    expect(codeOf(judgeReach(reach, whole('/u/code/proj/zz')))).toBe('allow');
    expect(codeOf(judgeReach(reach, write('/u/code/proj/d/x')))).toBe('ask:guard-write');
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

  /** 起触及（两项配置给了的照给，没给的取默认），在一个项目工作区里建 owner 的会话，交回它的凭据与项目目录 */
  async function projectCredential(config: { guardReadWrite?: string[]; guardWrite?: string[] } = {}) {
    const started = await startReach(dirs, { reach: config });
    apps.push(started.app);
    const project = dir(join(dirs.user, 'proj'));
    const session = await projectSession(started.host.sessionManager.use, project);
    return {
      credential: await started.host.reach.use.forCall(ownerTurn(session)),
      project,
      session,
      app: started.app,
    };
  }

  /** 这个路径读或写时判定的结果：放行，或要问时回给模型的话 */
  async function verdict(
    credential: Awaited<ReturnType<typeof projectCredential>>['credential'],
    path: string,
    effect: 'read' | 'write' = 'write',
  ) {
    const result = await credential.require([{ effect, path }]);
    return result.allowed ? 'allow' : result.message;
  }
  const WRITE = '改要批的位置';
  const READ_WRITE = '读写都要批的位置';
  const defaults = (list: GuardList) => guardField(list, process.platform).default;

  it('没配时按默认：项目指令与自动执行的配置写它要问，沙箱里写不了；凭据读它要问', async () => {
    const { credential, project } = await projectCredential();
    expect(await verdict(credential, join(project, 'AGENTS.md'))).toContain(WRITE);
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toContain(WRITE);
    expect(await verdict(credential, join(project, 'GUIDE.md'))).toBe('allow');
    expect(await verdict(credential, join(dirs.user, '.aws', 'credentials'), 'read')).toContain(READ_WRITE);
    expect(inList(credential.sandboxPolicy().writeDeny, join(project, 'AGENTS.md'))).toBe(true);
  });

  it('去掉一类的勾，那一类不问就能读写，沙箱里也不拦；自己加的要问；再勾上又要问', async () => {
    const guardWrite = [...defaults('guardWrite').filter(name => name !== '@instructions'), 'GUIDE\\.md$'];
    const guardReadWrite = defaults('guardReadWrite').filter(name => name !== '@credentials');
    const { credential, project } = await projectCredential({ guardReadWrite, guardWrite });
    expect(await verdict(credential, join(project, 'AGENTS.md'))).toBe('allow');
    expect(await verdict(credential, join(project, 'GUIDE.md'))).toContain(WRITE);
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toContain(WRITE);
    expect(await verdict(credential, join(dirs.user, '.aws', 'credentials'), 'read')).toBe('allow');
    const policy = credential.sandboxPolicy();
    expect(inList(policy.writeDeny, join(project, 'AGENTS.md'))).toBe(false);
    expect(inList(policy.writeDeny, join(project, 'GUIDE.md'))).toBe(true);
    expect(inList(policy.readDeny, join(dirs.user, '.aws', 'credentials'))).toBe(false);

    for (const app of apps.splice(0)) await app.stop();
    const again = await projectCredential({ guardReadWrite: defaults('guardReadWrite') });
    expect(await verdict(again.credential, join(again.project, 'AGENTS.md'))).toContain(WRITE);
    expect(await verdict(again.credential, join(dirs.user, '.aws', 'credentials'), 'read')).toContain(READ_WRITE);
  });

  it.skipIf(process.platform !== 'darwin')(
    'cargo 的发布令牌：读要问；隔离档的沙箱里 ~/.cargo 作为工具链目录读得到，令牌两份文件读不到',
    async () => {
      const cargo = dir(join(dirs.user, '.cargo'));
      for (const name of ['credentials.toml', 'credentials', 'config.toml']) writeFileSync(join(cargo, name), name);
      const { credential, session, app } = await projectCredential();
      expect(await verdict(credential, join(cargo, 'credentials.toml'), 'read')).toContain(READ_WRITE);
      expect(await verdict(credential, join(cargo, 'credentials'), 'read')).toContain(READ_WRITE);
      expect(await verdict(credential, join(cargo, 'config.toml'), 'read')).toBe('allow');
      await app
        .bind({ sessionSettings })
        .sessionSettings.use.update(
          { sessionId: session },
          { plugin: reachPlugin.name, key: 'tier', value: 'isolated' },
        );
      const profile = seatbeltProfile(credential.sandboxPolicy(), [cargo]);
      const read = (name: string) =>
        spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(cargo, name)], { encoding: 'utf-8' });
      expect(read('config.toml')).toMatchObject({ status: 0, stdout: 'config.toml' });
      expect(read('credentials.toml').status).not.toBe(0);
      expect(read('credentials').status).not.toBe(0);
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'RubyGems 与 uv 的凭据：读要问；隔离档的沙箱里 ~/.gem 作为工具链目录读得到，凭据读不到',
    async () => {
      const gem = dir(join(dirs.user, '.gem'));
      const uvCredentials = dir(join(dirs.user, '.local', 'share', 'uv', 'credentials'));
      const uvTool = dir(join(dirs.user, '.local', 'share', 'uv', 'tools'));
      const files = {
        gemCredentials: join(gem, 'credentials'),
        gemOther: join(gem, 'specs.txt'),
        uvCredentials: join(uvCredentials, 'credentials.toml'),
        uvOther: join(uvTool, 'receipt.toml'),
      };
      for (const [name, path] of Object.entries(files)) writeFileSync(path, name);
      const { credential, session, app } = await projectCredential();
      expect(await verdict(credential, files.gemCredentials, 'read')).toContain(READ_WRITE);
      expect(await verdict(credential, files.uvCredentials, 'read')).toContain(READ_WRITE);
      expect(await verdict(credential, files.gemOther, 'read')).toBe('allow');
      expect(await verdict(credential, files.uvOther, 'read')).toBe('allow');
      await app
        .bind({ sessionSettings })
        .sessionSettings.use.update(
          { sessionId: session },
          { plugin: reachPlugin.name, key: 'tier', value: 'isolated' },
        );
      const profile = seatbeltProfile(credential.sandboxPolicy(), [gem]);
      const read = (path: string) =>
        spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', path], { encoding: 'utf-8' });
      expect(read(files.gemOther)).toMatchObject({ status: 0, stdout: 'gemOther' });
      expect(read(files.gemCredentials).status).not.toBe(0);
    },
  );

  /** 给模型的环境说明里受保护的那一行：档位之后的第二行 */
  async function protectedLine(app: App, session: string) {
    const entry = app
      .bind({ contributions })
      .contributions.use.collect('agent:prompt')
      .find(each => each.key.startsWith(reachPlugin.name) && each.key.endsWith('/environment'));
    const text = await (entry?.spec as PromptContribution).build({
      sessionId: session,
      platform: 'webui',
      inputs: [],
      dryRun: false,
      tools: new Set(),
      messages: [],
    });
    return String(text).split('\n')[1];
  }

  it('给模型的环境说明按两项此刻的条目写受保护的路径：勾着的类别写名字与说明，自己加的照写，去掉勾的不写', async () => {
    const guardReadWrite = [...defaults('guardReadWrite').filter(name => name !== '@credentials'), '~/vault'];
    const guardWrite = [...defaults('guardWrite').filter(name => name !== '@instructions'), 'GUIDE\\.md$'];
    const { app, session } = await projectCredential({ guardReadWrite, guardWrite });
    const line = await protectedLine(app, session);
    expect(line).toContain('、~/vault。');
    expect(line).toContain('、GUIDE\\.md$。');
    expect(line).toContain(`${toSource(t('guardEnv'))}（${toSource(t('guardEnvNote'))}）`);
    expect(line).toContain(`${toSource(t('guardShell'))}（${toSource(t('guardShellNote'))}）`);
    expect(line).not.toContain('~/.git-credentials');
    expect(line).not.toContain(toSource(t('guardInstructionsNote')));
  });

  it('某一项没有条目时那一类写无', async () => {
    const { app, session } = await projectCredential({ guardReadWrite: ['~/vault', '/srv/keys'], guardWrite: [] });
    expect(await protectedLine(app, session)).toBe(
      '受保护的位置在会话的目录里也算。读写都要申请的：~/vault、/srv/keys。写要申请的：无。' +
        '文件工具碰到这些要在 `_approval.reason` 写为什么要这样做；命令读写这些要在 `_approval.request` 的 read、write 里写路径',
    );
  });

  it('只有写要批的清空了，会话的目录所在仓库的 git 目录照样按仓库保护', async () => {
    const git = dir(join(dirs.user, 'proj', '.git'));
    dir(join(git, 'objects'));
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    const { credential, project } = await projectCredential({ guardWrite: [] });
    expect(await verdict(credential, join(project, '.husky', 'pre-commit'))).toBe('allow');
    expect(await verdict(credential, join(git, 'hooks', 'pre-commit'))).toContain(WRITE);
    expect(await verdict(credential, join(git, 'index'))).toBe('allow');
  });

  it('写错了不激活，不悄悄回落到默认', async () => {
    for (const [config, reason] of [
      [{ guardWrite: ['~/.zshrc', '(AALIS.md'] }, '不是合法的正则：(AALIS.md'],
      [{ guardReadWrite: ['@aalis-data', '@zz'] }, '没有这个内置类别：@zz'],
    ] as const) {
      const { app } = await startReach(dirs, { reach: config });
      apps.push(app);
      await pluginsSettled(app);
      const entry = app.plugins.getPlugin(reachPlugin.name);
      expect(entry?.state).toBe('error');
      expect(summarizeError(entry?.failure)).toContain(reason);
      for (const done of apps.splice(0)) await done.stop();
    }
  });
});
