import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ancestorsOf,
  foldPath,
  matchesRule,
  matching,
  type PathRule,
  type ProtectedLists,
  withRealRoots,
} from '../../packages/api-reach/src/index.js';
import { CODE_DIR, inList, LISTS, listsOf, PATHS, reachPaths, USER } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 两张清单：读写都要批的、只有写要批的。条目是触及插件的两项配置（内置类别与自己加的见 reach-guards 的用例），这里取默认（内置
// 类别全勾），工具边界与沙箱用同一份。路径是真实路径；macOS 与 Windows 上比较不分大小写，Windows 的分隔符两种都认。
// ════════════════════════════════════════════════════════════

type List = 'guardReadWrite' | 'guardWrite';

/** 每个路径在清单里命中与否，与期望逐条比对 */
function expectHits(list: List, cases: Array<[string, boolean]>, lists: ProtectedLists = LISTS) {
  expect(cases.map(([path]) => [path, inList(lists[list], path, lists)])).toEqual(cases);
}

describe('本应用的配置与日志、本应用的程序（只有写要批）', () => {
  it('主配置与日志；安装集的依赖与构建产物；安装集外加载的插件目录；数据目录里别的不在这一张', () => {
    expectHits('guardWrite', [
      [PATHS.config, true],
      [`${PATHS.logs}/latest.log`, true],
      [`${PATHS.state}/db`, false],
      [PATHS.secrets, false],
      [`${PATHS.workspace}/a.md`, false],
      [`${PATHS.places}/onebot/group/20001/a.md`, false],
      [`${PATHS.tmp}/sessions/7331/x`, false],
      // self 整个只有写要批：她写的插件也在里面，宿主当代码装载，写它要批而不是一律拒
      [`${PATHS.self}/plugins/zz/dist/index.js`, true],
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

  it('npm 形态（create-aalis 生成的项目，数据目录在安装集里）：另有守护进程的入口与安装集的 package.json', async () => {
    const npm = (entry?: string) =>
      listsOf({
        paths: reachPaths('/u/proj/data', '/u/proj'),
        userHome: USER,
        platform: 'linux',
        form: 'npm',
        codeDirs: [],
        ...(entry ? { entry } : {}),
      });
    expectHits(
      'guardWrite',
      [
        ['/u/proj/index.mjs', true],
        ['/u/proj/package.json', true],
        ['/u/proj/README.md', false],
      ],
      await npm('/u/proj/index.mjs'),
    );
    expectHits(
      'guardWrite',
      [
        ['/u/proj/index.mjs', false],
        ['/u/proj/package.json', true],
      ],
      await npm(),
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
      'guardReadWrite',
      [
        ['/data/aalis/state/db', true],
        ['/data/aalis/workspace/a.md', false],
        ['/data/aalis/logs/latest.log', false],
        ['/data/aalis/places/onebot/group/20001/a.md', false],
        ['/data/aalis/tmp/sessions/7331/x', true],
        [`${PATHS.workspace}/a.md`, false],
        ['/u/dotfiles/secrets.yaml', true],
      ],
      lists,
    );
    expectHits('guardWrite', [['/u/dotfiles/zshrc', true]], lists);
    expect(
      lists.guardWrite.length - LISTS.guardWrite.length,
      '~/.zshrc 一条，按正则写的条目在数据目录里面的那一份各一条',
    ).toBe(1 + LISTS.guardWrite.filter(rule => 'under' in rule && rule.under === PATHS.data).length);
    expect(lists.guardReadWrite.length - LISTS.guardReadWrite.length, '数据目录与 secrets.yaml 各一条').toBe(2);
  });

  it('数据目录布局里的目录自己链接到别处：按真实路径同样在两张清单里（各按它原本在哪一张）', () => {
    const real: Record<string, string> = Object.fromEntries(
      (['state', 'cache', 'run', 'logs', 'tmp', 'attachments'] as const).map(name => [
        PATHS[name],
        `/elsewhere/${name}`,
      ]),
    );
    const lists = withRealRoots(LISTS, path => real[path]);
    expectHits(
      'guardWrite',
      [
        ['/elsewhere/state/db', false],
        ['/elsewhere/logs/latest.log', true],
        ['/elsewhere/tmp/sessions/7331/x', false],
      ],
      lists,
    );
    expectHits(
      'guardReadWrite',
      [
        ['/elsewhere/state/db', true],
        ['/elsewhere/cache/x', true],
        ['/elsewhere/run/aalis.sock', true],
        ['/elsewhere/logs/latest.log', false],
        ['/elsewhere/tmp/sessions/7331/x', true],
        ['/elsewhere/attachments/x/a.0123456789abcdef.png', true],
      ],
      lists,
    );
  });

  it('只看某个目录下面的正则规则：这个目录的真实路径与写法不同时另加一份', async () => {
    // 数据目录沿另一个写法给出，真实的那个自己叫 .aalis：它本身不算，它里面（默认工作区里的项目）再出现的 .aalis 照样算
    const declared = await listsOf({
      paths: reachPaths('/link/inst/data', '/opt/aalis'),
      userHome: USER,
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    const lists = withRealRoots(declared, path => path.replace('/link/inst/data', '/real/home/.aalis'));
    expectHits(
      'guardWrite',
      [
        ['/real/home/.aalis/workspace/a.md', false],
        ['/real/home/.aalis/workspace/repo/.aalis/settings.json', true],
        ['/real/home/.aalis/places/onebot/group/20001/.aalis', true],
        ['/link/inst/data/workspace/a.md', false],
        ['/link/inst/data/workspace/repo/.aalis/settings.json', true],
        ['/elsewhere/.aalis/settings.json', true],
      ],
      lists,
    );
  });

  it('只看某个目录下面的正则规则带着例外：另加的那一份里，例外的真实路径同样在', async () => {
    // 安装集与它里面的数据目录都沿另一个写法给出：按真实路径，别的实例的数据目录照样读写都要批，本实例的照样是例外
    const declared = await listsOf({
      paths: reachPaths('/link/proj/data', '/link/proj'),
      userHome: USER,
      platform: 'linux',
      form: 'npm',
      codeDirs: [],
    });
    const lists = withRealRoots(declared, path => path.replace('/link/proj', '/u/proj'));
    expectHits(
      'guardReadWrite',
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
      'guardWrite',
      [
        ['/u/proj/packages/zz-core/dist/index.js', true],
        ['/u/proj/packages/zz-core/src/index.ts', false],
      ],
      lists,
    );
  });

  it('按整条路径写的正则规则本身不补；它的例外里以具体路径给的，真实路径与写法不同时再加一项', async () => {
    // 数据目录在安装集里、沿另一个写法给出：同一部署下别的实例的数据目录按安装集拼的正则读写都要批，本实例的数据目录是它的例外
    const declared = await listsOf({
      paths: reachPaths('/link/proj/data', '/u/proj'),
      userHome: USER,
      platform: 'linux',
      form: 'npm',
      codeDirs: [],
    });
    const lists = withRealRoots(declared, path => path.replace('/link/proj', '/u/proj'));
    expectHits(
      'guardReadWrite',
      [
        ['/u/proj/data/workspace/a.md', false],
        ['/u/proj/data/state/db', true],
        ['/u/proj/data-other/x', true],
      ],
      lists,
    );
  });

  it('macOS 上真实路径只差大小写的不加', async () => {
    const mac = await listsOf({
      paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expect(withRealRoots(mac, path => path.toLowerCase())).toEqual(mac);
  });
});

describe('读写都要批的', () => {
  it('数据目录里只放行默认工作区、聊天窗口的文件夹、self、本实例的日志与主配置；其他实例的数据目录整个都要批', async () => {
    expectHits('guardReadWrite', [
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
    const dev = await listsOf({
      paths: reachPaths('/opt/aalis/data-dev', '/opt/aalis'),
      userHome: '/u',
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardReadWrite',
      [
        ['/opt/aalis/data/aalis.config.yaml', true],
        ['/opt/aalis/data-dev/logs/latest.log', false],
      ],
      dev,
    );
  });

  it('凭据文件、浏览器配置目录与 .env*（豁免三种样例文件）', () => {
    expectHits('guardReadWrite', [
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
      ['/u/.lmstudio/credentials/x', true],
      ['/u/.lmstudio/bin/lms', false],
      ['/u/.nvm/versions/node/v1/etc/npmrc', true],
      ['/opt/conda/etc/aau_token', true],
      ['/opt/conda/etc/conda/x', false],
      ['/opt/conda/etc/npmrc.d/x', false],
      ['/opt/conda/fetc/npmrc', false],
      ['/u/code/proj/npmrc', false],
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

  it('macOS 的钥匙串、浏览器目录与别的应用的数据', async () => {
    const mac = await listsOf({
      paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardReadWrite',
      [
        ['/Users/u/Library/Keychains/login.keychain-db', true],
        ['/Users/u/Library/Application Support/Google/Chrome/Default/Cookies', true],
        ['/Users/u/Library/Safari/History.db', true],
        ['/Users/u/Library/Application Support/Microsoft Edge Beta/Default/Cookies', true],
        ['/Users/u/Library/Application Support/com.operasoftware.OperaGX/Cookies', true],
        ['/Users/u/Library/Application Support/Code/User/settings.json', false],
        ['/Users/u/Library/Containers/zz.app/Data/x', true],
        ['/Users/u/Library/Group Containers/zz.group/x', true],
        ['/Users/u/Library/Caches/x', false],
      ],
      mac,
    );
  });
});

describe('用户主目录是根目录', () => {
  it('容器里没有 passwd 条目的用户 HOME 常是 /：凭据、shell 配置与其他实例的数据目录照样命中', async () => {
    const rooted = await listsOf({
      paths: reachPaths('/.aalis', '/opt/aalis'),
      userHome: '/',
      platform: 'linux',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardReadWrite',
      [
        ['/.ssh/id_ed25519', true],
        ['/.aws/credentials', true],
        ['/opt/aalis/data-dev/x', true],
        ['/srv/a.txt', false],
      ],
      rooted,
    );
    expectHits('guardWrite', [['/.bashrc', true]], rooted);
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

  it('点号也中换行与回车，与沙箱一致：名字里带换行的目录不因此漏掉', () => {
    const rule: PathRule = { under: '/a', rest: '^/(.*/)?\\.git/config$' };
    expect(hits(rule, ['/a/x\ny/.git/config', '/a/x\ry/.git/config', '/a/x/.git/config'])).toHaveLength(3);
    expect(matchesRule({ pattern: '/k.+y$' }, '/k\ny', 'darwin')).toBe(true);
  });
});

describe('大小写与分隔符', () => {
  it('macOS 上不分大小写', async () => {
    const mac = await listsOf({
      paths: reachPaths('/Users/u/.aalis', '/opt/aalis'),
      userHome: '/Users/u',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardReadWrite',
      [
        ['/users/U/.SSH/id_ed25519', true],
        ['/Users/u/code/p/.ENV', true],
        ['/USERS/U/.AALIS/SECRETS.YAML', true],
      ],
      mac,
    );
    expectHits(
      'guardWrite',
      [
        ['/Users/u/code/p/.GIT/HOOKS/pre-commit', true],
        ['/Users/u/code/p/Agents.md', true],
        ['/Users/u/.AALIS/AALIS.CONFIG.YAML', true],
      ],
      mac,
    );
    expectHits(
      'guardReadWrite',
      [
        ['/Users/u/.AALIS/state/db', true],
        ['/Users/u/.aalis/WORKSPACE/a.md', false],
      ],
      mac,
    );
  });

  it('macOS 上文件系统认作同名的写法都算同一个：ſ、开尔文符号 K、ﬁ、ß 与 ss、组合与分解写法', async () => {
    const mac = await listsOf({
      paths: reachPaths('/Users/zoë/.aalis', '/opt/aalis'),
      userHome: '/Users/zoë',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardWrite',
      [
        ['/Users/zoë/code/p/.huſky/pre-commit', true],
        ['/Users/zoë/code/p/.husKy/pre-commit', true],
        ['/Users/zoë/code/p/AGENTſ.md', true],
        ['/Users/zoë/.aalis/aalis.conﬁg.yaml', true],
      ],
      mac,
    );
    expectHits(
      'guardReadWrite',
      [
        ['/Users/zoë/.ßh/id_ed25519', true],
        ['/Users/zoë/.ssh/id_ed25519', true],
        ['/USERS/ZOË/.aalis/ſecrets.yaml', true],
      ],
      mac,
    );
  });

  it('macOS 上带下标 iota 的希腊字母后接附加符号：与它的合成写法算同一个（先分解再转大小写）', async () => {
    const mac = await listsOf({
      paths: reachPaths('/Users/\u1f82/.aalis', '/opt/aalis'),
      userHome: '/Users/\u1f82',
      platform: 'darwin',
      form: 'source',
      codeDirs: [],
    });
    // ᾀ 加重音符与 ᾂ 规范等价；不先分解时 ᾀ 转大写成两个字母，重音符落到后一个上，折叠出来就不同
    expectHits('guardReadWrite', [['/Users/\u1f80\u0300/.ssh/id_ed25519', true]], mac);
  });

  it('按名字写的规则里有合成的字符：路径是分解写法、大写写法的照样命中', () => {
    for (const path of ['/Users/u/cafe\u0301/x', '/Users/u/CAF\u00c9/x']) {
      expect(matchesRule({ pattern: '/caf\u00e9/' }, path, 'darwin'), path).toBe(true);
    }
  });

  it('Linux 上区分大小写：.GIT 不是 git 的目录，ſ 也不当成 s', () => {
    expectHits('guardWrite', [
      ['/u/code/p/.GIT/hooks/pre-commit', false],
      ['/u/code/p/.huſky/pre-commit', false],
    ]);
    expectHits('guardReadWrite', [['/U/.ssh/id_ed25519', false]]);
  });

  it('Windows 上不分大小写，反斜杠与斜杠都认', async () => {
    const win = await listsOf({
      paths: reachPaths('C:\\Users\\u\\.aalis', 'C:\\aalis'),
      userHome: 'C:\\Users\\u',
      platform: 'win32',
      form: 'source',
      codeDirs: [],
    });
    expectHits(
      'guardReadWrite',
      [
        ['c:\\users\\U\\.ssh\\id_ed25519', true],
        ['C:/Users/u/.aalis/secrets.yaml', true],
        ['C:\\Users\\u\\.aalis\\state\\db', true],
      ],
      win,
    );
    expectHits(
      'guardWrite',
      [
        ['D:\\code\\p\\.git\\hooks\\pre-commit', true],
        ['C:\\aalis\\packages\\core\\dist\\index.js', true],
      ],
      win,
    );
  });
});

it('折叠：只有 ASCII 可见字符的写法，与混着别的字时折叠出来的一样', () => {
  const ascii = String.fromCharCode(...Array.from({ length: 95 }, (_, i) => 32 + i));
  expect(foldPath(`${ascii}中`)).toBe(`${foldPath(ascii)}中`);
});

describe('一批规则编成的判断（matching）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ENV = { pattern: '/\\.env[^/]*(/|$)', except: [{ pattern: '/\\.env\\.example$' }], byName: true } as const;
  const DATA = { path: '/app/data', except: [{ path: '/app/data/workspace' }, { path: '/app/data/tmp/s' }] };
  const RULES: PathRule[] = [
    DATA,
    ENV,
    { pattern: '/\\.git(/|$)', byName: true, except: [] },
    { path: '/' },
    { path: '/a.b' },
    { under: '/app', rest: '^/(data/(.+/)?key|x[^/]*)$', except: [{ under: '/app/data', rest: '^/ok(/|$)' }] },
    { under: '/', rest: '^/lib(/|$)' },
    { path: '\\App\\Straße' },
  ];

  it.each(['linux', 'darwin', 'win32'] as const)('与逐条判的结果相同：例外只免它自己那一条（%s）', platform => {
    const names = [
      'app',
      'data',
      'workspace',
      'tmp',
      's',
      'ok',
      'key',
      'a.b',
      'aXb',
      '.env',
      '.env.example',
      '.git',
      'lib',
      'x\n1',
      'STRASSE',
      'App',
    ];
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    let hits = 0;
    for (let i = 0; i < 20_000; i++) {
      const rules = RULES.filter(() => pick(3) === 0);
      const slashed = `/${Array.from({ length: pick(5) }, () => names[pick(names.length)]).join('/')}`;
      const path = platform === 'win32' && pick(2) ? slashed.replaceAll('/', '\\') : slashed;
      const expected = rules.some(rule => matchesRule(rule, path, platform));
      expect(matching(rules, platform)(path), `${path} ${JSON.stringify(rules)}`).toBe(expected);
      if (expected) hits++;
    }
    expect(hits).toBeGreaterThan(5000);
    expect(hits).toBeLessThan(15_000);
    // 随机排不大到的：名字里有换行的一级、只多出几个字的同级
    const slashed: PathRule[] = [
      { path: '/srv/keys/' },
      { under: '/srv/keys/', rest: '^$' },
      { under: '/', rest: '^$' },
    ];
    for (const path of ['/app/data/x\n1/key', '/app/data2', '/a.bc', '/srv/keys', '/srv/keys/a', '/srv/keysets', '/'])
      for (const rule of [...RULES, ...slashed])
        expect(matching([rule], platform)(path), `${path} ${JSON.stringify(rule)}`).toBe(
          matchesRule(rule, path, platform),
        );
  });

  it('目录写成带结尾斜杠的：它自己也算', () => {
    for (const rule of [{ path: '/srv/keys/' }, { under: '/srv/keys/', rest: '^$' }])
      expect(matchesRule(rule, '/srv/keys', process.platform)).toBe(true);
  });

  it('判的时候不再编正则：整个数据目录除外几处的那条，管得到每条命令要看的几万个文件', () => {
    const look = matching([DATA, ENV], process.platform);
    const compiled = vi.fn();
    vi.stubGlobal(
      'RegExp',
      class extends RegExp {
        constructor(...args: ConstructorParameters<typeof RegExp>) {
          compiled();
          super(...args);
        }
      },
    );
    expect(look('/app/data/workspace/a.js')).toBe(false);
    expect(look('/app/data/a.js')).toBe(true);
    expect(compiled).not.toHaveBeenCalled();
  });
});

describe('各级上级', () => {
  it('ancestorsOf 由近到远列出，不含它自己与根目录', () => {
    expect(ancestorsOf('/a/b/c')).toEqual(['/a/b', '/a']);
    expect(ancestorsOf('/a')).toEqual([]);
  });
});
