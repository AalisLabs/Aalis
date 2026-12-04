import { describe, expect, it } from 'vitest';
import { matchesRule, type PathRule, protectedLists, withRealRoots } from '../../packages/api-reach/src/index.js';
import { derivePaths } from '../../packages/runtime/src/data-dir.js';
import { CODE_DIR, inList, LISTS, PATHS, USER } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 三张清单：宿主控制面（一律拒写）、持久化与自动执行落点、拒读清单。由数据目录布局、用户主目录与平台生成，
// 工具边界与沙箱用同一份。路径是真实路径；macOS 与 Windows 上比较不分大小写，Windows 的分隔符两种都认。
// ════════════════════════════════════════════════════════════

/** 每个路径在清单里命中与否，与期望逐条比对 */
function expectHits(list: 'control' | 'landing' | 'denyRead', cases: Array<[string, boolean]>, lists = LISTS) {
  expect(cases.map(([path]) => [path, inList(lists[list], path, lists)])).toEqual(cases);
}

describe('宿主控制面', () => {
  it('数据目录下除默认工作区、聊天窗口的文件夹、临时区与 self 以外的全部；安装集的依赖与构建产物；安装集外加载的插件目录', () => {
    expectHits('control', [
      [`${PATHS.state}/db`, true],
      [PATHS.config, true],
      [PATHS.secrets, true],
      [`${PATHS.logs}/latest.log`, true],
      [`${PATHS.run}/aalis.sock`, true],
      [`${PATHS.data}/zz-other/x`, true],
      [`${PATHS.workspace}/a.md`, false],
      [`${PATHS.places}/onebot/group/20001/a.md`, false],
      [PATHS.places, false],
      [`${PATHS.tmp}/sessions/7331/x`, false],
      // self 不在控制面里，归落点（见下文「self」）；她写的插件也在里面，宿主当代码装载，写它要批而不是一律拒
      [`${PATHS.self}/skills/s/SKILL.md`, false],
      [`${PATHS.self}/persona/default.yaml`, false],
      [`${PATHS.self}/plugins/zz/dist/index.js`, false],
      ['/opt/aalis/node_modules/@aalis/core/dist/index.js', true],
      ['/opt/aalis/dist/index.js', true],
      ['/opt/aalis/packages/core/dist/index.js', true],
      ['/opt/aalis/packages/core/node_modules/x/index.js', true],
      ['/opt/aalis/packages/core/src/index.ts', false],
      ['/opt/aalis/zz-vendor/packages/core/dist/index.js', false], // 只认安装集顶层的 packages/
      [`${CODE_DIR}/dist/index.js`, true],
      ['/u/code/proj/src/a.ts', false],
      ['/opt/aalis/package.json', false], // 源码形态：在改的源码
    ]);
  });

  it('npm 形态（create-aalis 生成的项目，数据目录在安装集里）：另有守护进程的入口与安装集的 package.json', () => {
    const npm = (entry?: string) =>
      protectedLists({
        paths: derivePaths('/u/proj/data', '/u/proj', { name: 'aalis' }),
        userHome: USER,
        platform: 'linux',
        form: 'npm',
        codeDirs: [],
        ...(entry ? { entry } : {}),
      });
    expectHits(
      'control',
      [
        ['/u/proj/index.mjs', true],
        ['/u/proj/package.json', true],
        ['/u/proj/README.md', false],
      ],
      npm('/u/proj/index.mjs'),
    );
    expectHits(
      'control',
      [
        ['/u/proj/index.mjs', false],
        ['/u/proj/package.json', true],
      ],
      npm(),
    );
  });
});

describe('按真实路径补上链接出去的根', () => {
  it('根的真实路径与写法不同时另加一份，根下的例外随根挪过去；取不到或相同的不加', () => {
    const real: Record<string, string> = {
      [PATHS.data]: '/data/aalis',
      [PATHS.secrets]: '/u/dotfiles/secrets.yaml',
      '/u/.zshrc': '/u/dotfiles/zshrc',
      '/u/.ssh': '/u/.ssh',
    };
    const lists = withRealRoots(LISTS, path => real[path]);
    expectHits(
      'control',
      [
        ['/data/aalis/state/db', true],
        ['/data/aalis/workspace/a.md', false],
        ['/data/aalis/places/onebot/group/20001/a.md', false],
        ['/data/aalis/tmp/sessions/7331/x', false],
        [`${PATHS.workspace}/a.md`, false],
        ['/u/dotfiles/secrets.yaml', true],
      ],
      lists,
    );
    expectHits(
      'denyRead',
      [
        ['/data/aalis/state/db', true],
        ['/data/aalis/logs/latest.log', false],
        ['/data/aalis/places/onebot/group/20001/a.md', false],
        ['/u/dotfiles/secrets.yaml', true],
      ],
      lists,
    );
    expectHits('landing', [['/u/dotfiles/zshrc', true]], lists);
    expect(lists.landing.length - LISTS.landing.length, '~/.zshrc 与数据目录里面的 .aalis 各一条').toBe(2);
    expect(lists.denyRead.length - LISTS.denyRead.length, '数据目录与 secrets.yaml 各一条').toBe(2);
  });

  it('数据目录布局里的目录自己链接到别处：按真实路径同样在宿主控制面与拒读清单里（各按它原本在不在）', () => {
    const real: Record<string, string> = Object.fromEntries(
      (['state', 'cache', 'run', 'logs', 'tmp'] as const).map(name => [PATHS[name], `/elsewhere/${name}`]),
    );
    const lists = withRealRoots(LISTS, path => real[path]);
    expectHits(
      'control',
      [
        ['/elsewhere/state/db', true],
        ['/elsewhere/cache/x', true],
        ['/elsewhere/run/aalis.sock', true],
        ['/elsewhere/logs/latest.log', true],
        ['/elsewhere/tmp/sessions/7331/x', false],
      ],
      lists,
    );
    expectHits(
      'denyRead',
      [
        ['/elsewhere/state/db', true],
        ['/elsewhere/cache/x', true],
        ['/elsewhere/run/aalis.sock', true],
        ['/elsewhere/logs/latest.log', false],
        ['/elsewhere/tmp/sessions/7331/x', true],
      ],
      lists,
    );
  });

  it('只看某个目录下面的正则规则：这个目录的真实路径与写法不同时另加一份', () => {
    // 数据目录沿另一个写法给出，真实的那个自己叫 .aalis：它本身不算落点，它里面（默认工作区里的项目）再出现的 .aalis 照样算
    const declared = protectedLists({
      paths: derivePaths('/link/inst/data', '/opt/aalis', { name: 'aalis' }),
      userHome: USER,
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    const real = (path: string) =>
      path === '/u/.config' ? '/u/dotfiles/config' : path.replace('/link/inst/data', '/real/home/.aalis');
    const lists = withRealRoots(declared, real);
    expectHits(
      'landing',
      [
        ['/real/home/.aalis/workspace/a.md', false],
        ['/real/home/.aalis/workspace/repo/.aalis/settings.json', true],
        ['/real/home/.aalis/places/onebot/group/20001/.aalis', true],
        ['/link/inst/data/workspace/a.md', false],
        ['/link/inst/data/workspace/repo/.aalis/settings.json', true],
        ['/elsewhere/.aalis/settings.json', true],
        // 装着落点的目录本身：~/.config 链接出去时，它指向的那个目录本身也算（整个换掉它，里面的落点就跟着换了）
        ['/u/dotfiles/config', true],
        ['/u/dotfiles/config/zz-app/settings.json', false],
        ['/u/dotfiles/configs', false],
      ],
      lists,
    );
  });

  it('只看某个目录下面的正则规则带着例外：另加的那一份里，例外的真实路径同样在', () => {
    // 安装集与它里面的数据目录都沿另一个写法给出：按真实路径，别的实例的数据目录照样拒读，本实例的照样是例外
    const declared = protectedLists({
      paths: derivePaths('/link/proj/data', '/link/proj', { name: 'aalis' }),
      userHome: USER,
      platform: 'linux',
      form: 'npm',
      codeDirs: [],
    });
    const lists = withRealRoots(declared, path => path.replace('/link/proj', '/u/proj'));
    expectHits(
      'denyRead',
      [
        ['/u/proj/data/workspace/a.md', false],
        ['/u/proj/data/state/db', true],
        ['/u/proj/data-other/x', true],
        ['/link/proj/data/workspace/a.md', false],
        ['/link/proj/data-other/x', true],
      ],
      lists,
    );
    expectHits(
      'control',
      [
        ['/u/proj/packages/zz-core/dist/index.js', true],
        ['/u/proj/packages/zz-core/src/index.ts', false],
      ],
      lists,
    );
  });

  it('按整条路径写的正则规则本身不补；它的例外里以具体路径给的，真实路径与写法不同时再加一项', () => {
    // 数据目录在安装集里、沿另一个写法给出：同一部署下别的实例的数据目录按安装集拼的正则拒读，本实例的数据目录是它的例外
    const declared = protectedLists({
      paths: derivePaths('/link/proj/data', '/u/proj', { name: 'aalis' }),
      userHome: USER,
      platform: 'linux',
      form: 'npm',
      codeDirs: [],
    });
    const lists = withRealRoots(declared, path => path.replace('/link/proj', '/u/proj'));
    expectHits(
      'denyRead',
      [
        ['/u/proj/data/workspace/a.md', false],
        ['/u/proj/data/state/db', true],
        ['/u/proj/data-other/x', true],
      ],
      lists,
    );
  });

  it('macOS 上真实路径只差大小写的不加', () => {
    const mac = protectedLists({
      paths: derivePaths('/Users/u/.aalis', '/opt/aalis', { name: 'aalis' }),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expect(withRealRoots(mac, path => path.toLowerCase())).toEqual(mac);
  });
});

describe('持久化与自动执行落点', () => {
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

  it('装着落点的目录本身也是落点：在别处摆好整棵子树再改名到位，改名的一端总会命中', () => {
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
    const mac = protectedLists({
      paths: derivePaths('/Users/u/.aalis', '/opt/aalis', { name: 'aalis' }),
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

  it('shell 与登录', () => {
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
    const mac = protectedLists({
      paths: derivePaths('/Users/u/.aalis', '/opt/aalis', { name: 'aalis' }),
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

describe('拒读清单', () => {
  it('数据目录里只放行默认工作区、聊天窗口的文件夹、self、本实例的日志与主配置；其他实例的数据目录整个拒读', () => {
    expectHits('denyRead', [
      [PATHS.secrets, true],
      [`${PATHS.state}/db`, true],
      [`${PATHS.run}/aalis.sock`, true],
      [`${PATHS.cache}/x`, true],
      [`${PATHS.tmp}/sessions/7331/x`, true], // 本会话临时区由触及按会话放行，清单里不放
      [`${PATHS.data}/zz-other/x`, true],
      [`${PATHS.workspace}/a.md`, false],
      [`${PATHS.places}/onebot/group/20001/a.md`, false],
      [PATHS.places, false],
      [`${PATHS.self}/skills/s/SKILL.md`, false],
      // 默认工作区与 self 整个放行：两个目录本身与以后新加的条目都读得到
      [PATHS.workspace, false],
      [`${PATHS.data}/self`, false],
      [`${PATHS.workspace}/zz-new/x`, false],
      [`${PATHS.data}/self/zz-new`, false],
      [`${PATHS.logs}/latest.log`, false],
      [PATHS.config, false],
      // 同一部署目录下的其他实例：缺省的 data/ 与别的 profile 的 data-<名>/；用户主目录下的旧位置不再特殊
      ['/opt/aalis/data/aalis.config.yaml', true],
      ['/opt/aalis/data-x/state/db', true],
      ['/opt/aalis/datax/a', false],
      ['/opt/aalis/packages/zz-pkg/data/a.json', false], // 只认部署目录顶层的
      ['/u/.aalis-x/aalis.config.yaml', false],
    ]);
    const dev = protectedLists({
      paths: derivePaths('/opt/aalis/data-dev', '/opt/aalis', { name: 'aalis' }),
      userHome: '/u',
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'denyRead',
      [
        ['/opt/aalis/data/aalis.config.yaml', true],
        ['/opt/aalis/data-dev/logs/latest.log', false],
      ],
      dev,
    );
  });

  it('凭据文件、浏览器配置目录与 .env*（豁免三种样例文件）', () => {
    expectHits('denyRead', [
      ['/u/.ssh/id_ed25519', true],
      ['/u/.aws/credentials', true],
      ['/u/.config/gh/hosts.yml', true],
      ['/u/.npmrc', true],
      ['/u/.netrc', true],
      ['/u/.git-credentials', true],
      ['/u/.gnupg/pubring.kbx', true],
      ['/u/.docker/config.json', true],
      ['/u/.docker/contexts/x', false],
      ['/u/.kube/config', true],
      ['/u/.config/google-chrome/Default/Cookies', true],
      ['/u/.mozilla/firefox/x/cookies.sqlite', true],
      ['/u/.var/app/org.mozilla.firefox/.mozilla/firefox/x/cookies.sqlite', true], // Flatpak 装的
      ['/u/.var/app/com.google.Chrome/config/google-chrome/Default/Cookies', true],
      ['/u/snap/brave/current/.config/BraveSoftware/x', true],
      ['/u/code/proj/.env', true],
      ['/u/code/proj/.env.local', true],
      ['/u/code/proj/.envrc', true],
      ['/u/code/proj/.env.example', false],
      ['/u/code/proj/.env.sample', false],
      ['/u/code/proj/.env.template', false],
      ['/u/code/proj/prod.env', false],
      ['/u/code/proj/src/a.ts', false],
    ]);
  });

  it('macOS 的钥匙串与浏览器目录', () => {
    const mac = protectedLists({
      paths: derivePaths('/Users/u/.aalis', '/opt/aalis', { name: 'aalis' }),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'denyRead',
      [
        ['/Users/u/Library/Keychains/login.keychain-db', true],
        ['/Users/u/Library/Application Support/Google/Chrome/Default/Cookies', true],
        ['/Users/u/Library/Safari/History.db', true],
        ['/Users/u/Library/Application Support/Microsoft Edge Beta/Default/Cookies', true],
        ['/Users/u/Library/Application Support/com.operasoftware.OperaGX/Cookies', true],
        ['/Users/u/Library/Application Support/Code/User/settings.json', false],
      ],
      mac,
    );
  });
});

describe('用户主目录是根目录', () => {
  it('容器里没有 passwd 条目的用户 HOME 常是 /：凭据、shell 落点与其他实例的数据目录照样命中', () => {
    const rooted = protectedLists({
      paths: derivePaths('/.aalis', '/opt/aalis', { name: 'aalis' }),
      userHome: '/',
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'denyRead',
      [
        ['/.ssh/id_ed25519', true],
        ['/.aws/credentials', true],
        ['/opt/aalis/data-dev/x', true],
        ['/srv/a.txt', false],
      ],
      rooted,
    );
    expectHits('landing', [['/.bashrc', true]], rooted);
  });
});

describe('只看某个目录下面的正则', () => {
  const hits = (rule: PathRule, paths: string[], platform: NodeJS.Platform = 'linux') =>
    paths.filter(path => matchesRule(rule, path, platform));

  it('正则对去掉这个目录之后余下的那一截：就是它时是空串，在它下面时以斜杠开头；不在它下面的不中', () => {
    expect(
      hits({ under: '/a/b', rest: '^/c(/|$)' }, ['/a/b/c', '/a/b/c/d', '/a/b', '/a/bc', '/a/b-x/c', '/x/a/b/c']),
    ).toEqual(['/a/b/c', '/a/b/c/d']);
    expect(hits({ under: '/a/b', rest: '^$' }, ['/a/b', '/a/b/c', '/a/bc', '/a'])).toEqual(['/a/b']);
    expect(hits({ under: '/', rest: '^/etc$' }, ['/etc', '/etc/x', '/x/etc'])).toEqual(['/etc']);
  });

  it('例外照常：命中、又在例外里的不中', () => {
    const rule: PathRule = { under: '/a', rest: '^/data(-[^/]*)?(/|$)', except: [{ path: '/a/data' }] };
    expect(hits(rule, ['/a/data/x', '/a/data-dev/x', '/a/src/x'])).toEqual(['/a/data-dev/x']);
  });

  it('macOS 与 Windows 上不分大小写，Windows 的反斜杠按斜杠', () => {
    expect(hits({ under: '/Users/U', rest: '^/Lib$' }, ['/users/u/LIB', '/Users/u/lib/x'], 'darwin')).toEqual([
      '/users/u/LIB',
    ]);
    expect(hits({ under: '/Users/U', rest: '^/Lib$' }, ['/users/u/LIB'])).toEqual([]);
    expect(
      hits({ under: 'C:\\Users\\u', rest: '^/x$' }, ['c:/users/U/x', 'C:\\Users\\u\\X', 'C:\\Users\\ux'], 'win32'),
    ).toEqual(['c:/users/U/x', 'C:\\Users\\u\\X']);
  });
});

describe('大小写与分隔符', () => {
  it('macOS 上不分大小写', () => {
    const mac = protectedLists({
      paths: derivePaths('/Users/u/.aalis', '/opt/aalis', { name: 'aalis' }),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'denyRead',
      [
        ['/users/U/.SSH/id_ed25519', true],
        ['/Users/u/code/p/.ENV', true],
        ['/USERS/U/.AALIS/SECRETS.YAML', true],
      ],
      mac,
    );
    expectHits(
      'landing',
      [
        ['/Users/u/code/p/.GIT/HOOKS/pre-commit', true],
        ['/Users/u/code/p/Agents.md', true],
      ],
      mac,
    );
    expectHits(
      'control',
      [
        ['/Users/u/.AALIS/state/db', true],
        ['/Users/u/.aalis/WORKSPACE/a.md', false],
      ],
      mac,
    );
  });

  it('Linux 上区分大小写：.GIT 不是 git 的目录', () => {
    expectHits('landing', [['/u/code/p/.GIT/hooks/pre-commit', false]]);
    expectHits('denyRead', [['/U/.ssh/id_ed25519', false]]);
  });

  it('Windows 上不分大小写，反斜杠与斜杠都认', () => {
    const win = protectedLists({
      paths: derivePaths('C:\\Users\\u\\.aalis', 'C:\\aalis', { name: 'aalis' }),
      userHome: 'C:\\Users\\u',
      platform: 'win32',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'denyRead',
      [
        ['c:\\users\\U\\.ssh\\id_ed25519', true],
        ['C:/Users/u/.aalis/secrets.yaml', true],
      ],
      win,
    );
    expectHits('landing', [['D:\\code\\p\\.git\\hooks\\pre-commit', true]], win);
    expectHits(
      'control',
      [
        ['C:\\Users\\u\\.aalis\\state\\db', true],
        ['C:\\aalis\\packages\\core\\dist\\index.js', true],
      ],
      win,
    );
  });
});
