import { describe, expect, it } from 'vitest';
import {
  commandOnline,
  judgeReach,
  matchesRule,
  type PathRule,
  type ProtectedLists,
  type Reach,
  type ReachRequest,
  type SandboxPolicy,
  sandboxPolicyOf,
  withApproved,
} from '../../packages/api-reach/src/index.js';
import { DEFAULT_PLACE, LISTS, PATHS, PROJECT, PROXY, reachOf, SESSION_TMP } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 沙箱策略只由触及生成，与工具边界同一份清单。各段的先后（后面的压过前面的）：
// - 读：默认可读（有 readWithin 时默认拒、只放它列的根）→ readDeny（读写都要批的，规则自带例外）拒；
// - 写：默认拒 → write 放 → writeDeny（两张清单里按名字匹配写的）拒 → writeExceptions（锚定在可写根下的 node_modules）放回
//   → locatedDeny（两张清单里写成具体位置的）拒；
// 这条命令批过的目标先并进触及：进可读、可写的根，中了它的那几条规则把它与它下面列为例外。
// - 最后 alwaysDeny（macOS 上的终端设备）读写一律拒，前面放的都放不回。
// 下面的 canRead、canWrite 照这个先后对一个路径求值，生成器（Seatbelt、bwrap）必须给出同样的结果。
// ════════════════════════════════════════════════════════════

const hit = (rules: readonly PathRule[], path: string) => rules.some(rule => matchesRule(rule, path, 'linux'));
const under = (roots: readonly string[], path: string) =>
  hit(
    roots.map(root => ({ path: root })),
    path,
  );

function canRead(policy: SandboxPolicy, path: string): boolean {
  const within = policy.readWithin === undefined || under(policy.readWithin, path);
  return within && !hit(policy.readDeny, path) && !hit(policy.alwaysDeny, path);
}

function canWrite(policy: SandboxPolicy, path: string): boolean {
  let ok = under(policy.write, path);
  if (hit(policy.writeDeny, path)) ok = false;
  if (hit(policy.writeExceptions, path)) ok = true;
  if (hit(policy.locatedDeny, path)) ok = false;
  return ok && !hit(policy.alwaysDeny, path);
}

describe('只在沙箱里执行的触及才有沙箱策略', () => {
  it('没有本地效果与全机都不生成', () => {
    const reaches = [reachOf({ tier: 'off' }), reachOf({ tier: 'full' })];
    for (const reach of reaches) expect(() => sandboxPolicyOf(reach)).toThrow(/沙箱/);
  });
});

describe('命令联网与读的范围按触及的属性', () => {
  const policyOf = (input: Parameters<typeof reachOf>[0], approved?: readonly ReachRequest[]) =>
    sandboxPolicyOf(reachOf({ ...PROJECT, ...input }), approved);

  it('联网：这条命令批过就开，不然照触及的联网（隔离档同样认设置）；开时只连得上公网代理的端口，没有公网代理时关', () => {
    const network = (input: Parameters<typeof reachOf>[0], approved?: readonly ReachRequest[]) =>
      policyOf(input, approved).network;
    const on = { proxyPort: PROXY.port };
    expect(network({ tier: 'isolated' })).toBe('off');
    expect(network({ tier: 'isolated', network: 'on' })).toEqual(on);
    expect(network({ tier: 'isolated' }, [{ effect: 'network' }])).toEqual(on);
    expect(network({ tier: 'workspace', network: 'off' }, [{ effect: 'network' }])).toEqual(on);
    expect(network({ tier: 'readonly', network: 'on' })).toEqual(on);
    expect(network({ tier: 'workspace', network: 'off' })).toBe('off');
    const missing = { proxy: { unavailable: '<没有代理的原因>' } };
    expect(network({ tier: 'workspace', ...missing })).toBe('off');
    expect(network({ tier: 'readonly', ...missing }, [{ effect: 'network' }])).toBe('off');
  });

  it('commandOnline：命令该不该联网看会话的设置与这次批过、此刻仍要问的联网，不看有没有公网代理', () => {
    const online = (input: Parameters<typeof reachOf>[0], approved: readonly ReachRequest[] = []) =>
      commandOnline(reachOf({ ...PROJECT, proxy: { unavailable: '<没有代理的原因>' }, ...input }), approved);
    expect(online({})).toBe(true);
    expect(online({ tier: 'isolated' })).toBe(false);
    expect(online({ tier: 'isolated', network: 'on' })).toBe(true);
    expect(online({ network: 'off' }, [{ effect: 'network' }])).toBe(true);
    expect(online({ network: 'off', onBoundary: 'deny' }, [{ effect: 'network' }])).toBe(false);
    expect(online({ network: 'off' }, [{ effect: 'write', path: '/u/elsewhere/x' }])).toBe(false);
    // 命令不在沙箱里跑的触及没有沙箱里的联网
    expect(online({ tier: 'full' }, [{ effect: 'network' }])).toBe(false);
    expect(online({ tier: 'off' }, [{ effect: 'network' }])).toBe(false);
  });

  it('读限在围栏内的档位带 readWithin（围栏、仓库的 git 目录、本会话临时区），其余档位没有', () => {
    expect(policyOf({ tier: 'isolated' }).readWithin).toEqual([
      '/u/code/proj',
      '/u/extra',
      '/u/code/proj/.git',
      SESSION_TMP,
    ]);
    expect('readWithin' in policyOf({ tier: 'readonly' })).toBe(false);
    expect('readWithin' in policyOf({ tier: 'workspace' })).toBe(false);
  });
});

describe('工作区档', () => {
  const policy = sandboxPolicyOf(reachOf(PROJECT));

  it('写：可写范围放行，两张清单里的拒，项目里的 node_modules 例外只在锚定的根下、只放开按名字匹配写的', () => {
    const cases: Array<[string, boolean]> = [
      ['/u/code/proj/src/a.ts', true],
      ['/u/extra/x', true],
      ['/u/code/proj/.git/objects/ab/cd', true],
      [`${SESSION_TMP}/x`, true],
      [`${PATHS.self}/skills/s/SKILL.md`, false], // self 只有写要批，沙箱里拒写
      ['/u/code/proj-wt-b/x', false],
      ['/u/elsewhere/x', false],
      ['/u/code/proj/.git/hooks/pre-commit', false],
      ['/u/code/proj/.vscode/settings.json', false],
      ['/u/code/proj/.git/commondir', false],
      ['/u/code/proj/.git/worktrees/wt/HEAD', true],
      // 按名字写的目录本身拒写：在别处摆好整棵子树再改名到位行不通
      ['/u/code/proj/.vscode', false],
      ['/u/code/proj/.git/modules/sub', false],
      ['/u/code/proj/.git/worktrees/wt', false],
      ['/u/code/proj/node_modules/pkg/.vscode/settings.json', true],
      ['/u/code/proj/packages/a/node_modules/pkg/.husky/x', true],
      ['/u/extra/node_modules/pkg/.vscode/settings.json', true],
      [`${SESSION_TMP}/node_modules/pkg/.vscode/settings.json`, false], // 临时区不是锚定的根
      [`${PATHS.self}/skills/s/node_modules/pkg/.vscode/settings.json`, false], // self 也不是
      [`${PATHS.state}/db`, false],
    ];
    expect(cases.map(([path]) => [path, canWrite(policy, path)])).toEqual(cases);
  });

  it('主目录就是运行中的安装集时，Aalis 的程序（写成具体位置）压过 node_modules 例外', () => {
    const running = sandboxPolicyOf(reachOf({ place: { home: '/opt/aalis' } }));
    expect(canWrite(running, '/opt/aalis/packages/core/src/index.ts')).toBe(true);
    expect(canWrite(running, '/opt/aalis/node_modules/x/.vscode/settings.json')).toBe(false);
    expect(canWrite(running, '/opt/aalis/packages/core/dist/index.js')).toBe(false);
  });

  it('整个换掉就换掉了写成具体位置的条目的目录写不了（改名、删除、新建）：安装集、packages 与各包的目录、git 目录的上级；里面照写，可写的根外的不列', () => {
    const running = sandboxPolicyOf(reachOf({ place: { home: '/opt/aalis' } }));
    for (const path of ['/opt/aalis', '/opt/aalis/packages', '/opt/aalis/packages/core'])
      expect(canWrite(running, path), path).toBe(false);
    expect(canWrite(running, '/opt/aalis/packages/core/src')).toBe(true);
    const repo = sandboxPolicyOf(reachOf({ place: { home: '/u/code/proj' }, gitDirs: ['/u/code/proj/meta/gitdir'] }));
    expect(canWrite(repo, '/u/code/proj/meta')).toBe(false);
    expect(canWrite(repo, '/u/code/proj/src')).toBe(true);
    expect(repo.locatedDeny.some(rule => 'under' in rule && rule.under === '/u/code')).toBe(false);
  });

  it('目录加余下一截的条目：那个目录本身同样写不了；余下一截里不是整段的名字（zz(a|b) 的 zz）不算；整条正则的只拒它中的', () => {
    const lists = {
      platform: 'linux' as const,
      guardReadWrite: [],
      guardWrite: [
        { under: '/u/code/proj/app', rest: '^/packages/[^/]+/dist(/|$)' },
        { under: '/u/code/proj', rest: '^/zz(a|b)/c$' },
        { pattern: '^/u/code/proj/p/q$' },
      ],
    };
    const policy = sandboxPolicyOf(reachOf({ place: { home: '/u/code/proj' }, lists }));
    expect(canWrite(policy, '/u/code/proj/app')).toBe(false);
    expect(canWrite(policy, '/u/code/proj/zz')).toBe(true);
    expect(canWrite(policy, '/u/code/proj/p/q')).toBe(false);
    expect(canWrite(policy, '/u/code/proj/p')).toBe(true);
  });

  it('git 目录不叫 .git 时按这份触及的 git 目录拒写钩子与配置，它里面的 HEAD 照常可写', () => {
    const bare = sandboxPolicyOf(reachOf({ place: { home: '/u/code/proj-wt' }, gitDirs: ['/u/code/proj.git'] }));
    expect(canWrite(bare, '/u/code/proj.git/hooks/pre-commit')).toBe(false);
    expect(canWrite(bare, '/u/code/proj.git/config')).toBe(false);
    expect(canWrite(bare, '/u/code/proj.git/worktrees/wt/HEAD')).toBe(true);
    expect(canWrite(bare, '/u/code/proj.git/objects/ab/cd')).toBe(true);
    // 伪装裸仓库要的 HEAD 是按名字写的：工作目录里拦，依赖包里同名的照写
    expect(canWrite(bare, '/u/code/proj-wt/HEAD')).toBe(false);
    expect(canWrite(bare, '/u/code/proj-wt/node_modules/pkg/HEAD')).toBe(true);
  });

  it('node_modules 例外只放开按名字匹配写的（byName）：写成具体位置的不论在哪张清单都不放开', () => {
    const lists: ProtectedLists = {
      platform: 'linux',
      guardReadWrite: [{ path: '/u/code/proj/node_modules/zz-secret' }, { pattern: '/zz-key$', byName: true }],
      guardWrite: [{ path: '/u/code/proj/node_modules/.zz-hooks' }, { pattern: '/zz-name$', byName: true }],
    };
    const own = sandboxPolicyOf(reachOf({ ...PROJECT, lists }));
    const cases: Array<[string, boolean]> = [
      ['/u/code/proj/node_modules/.zz-hooks/x', false],
      ['/u/code/proj/node_modules/zz-secret', false],
      ['/u/code/proj/node_modules/pkg/zz-name', true],
      ['/u/code/proj/node_modules/pkg/zz-key', true],
      ['/u/code/proj/src/zz-name', false],
      ['/u/code/proj/src/zz-key', false],
    ];
    expect(cases.map(([path]) => [path, canWrite(own, path)])).toEqual(cases);
    expect(own.writeDeny.length > 0 && own.writeDeny.every(rule => rule.byName)).toBe(true);
    expect(own.locatedDeny.length > 0 && own.locatedDeny.every(rule => !rule.byName)).toBe(true);
  });

  it('读：读写都要批的拒，本会话临时区放回', () => {
    const cases: Array<[string, boolean]> = [
      ['/u/code/proj/src/a.ts', true],
      [`${PATHS.logs}/latest.log`, true],
      [PATHS.config, true],
      [`${SESSION_TMP}/x`, true],
      [PATHS.secrets, false],
      [`${PATHS.tmp}/sessions/b3Q/x`, false],
      ['/u/.ssh/id_ed25519', false],
      ['/u/code/proj/.env', false],
      [`${PATHS.workspace}/a.md`, true],
      [`${PATHS.state}/db`, false],
    ];
    expect(cases.map(([path]) => [path, canRead(policy, path)])).toEqual(cases);
  });

  it('联网只连得上公网代理的端口；unix socket 只在可写范围与本会话临时区', () => {
    expect(policy.network).toEqual({ proxyPort: PROXY.port });
    expect([...policy.unixSockets].sort()).toEqual(['/u/code/proj', '/u/extra', SESSION_TMP].sort());
  });
});

describe('终端设备', () => {
  const darwin = { ...LISTS, platform: 'darwin' as const };

  it('macOS 上读写一律拒，排在各段之后：可读可写的根与这条命令批过的都放不回；命令要用的设备照常；别的系统上没有这一段', () => {
    const approved: ReachRequest[] = [
      { effect: 'write', path: '/dev' },
      { effect: 'read', path: '/dev/ttys004' },
    ];
    for (const tier of ['readonly', 'isolated', 'workspace'] as const) {
      const policy = sandboxPolicyOf(reachOf({ ...PROJECT, tier, lists: darwin }), approved);
      for (const path of ['/dev/ttys004', '/dev/ttyp0', '/dev/ptyp0', '/dev/ptmx', '/dev/tty', '/dev/console']) {
        expect(canRead(policy, path), `${tier} 读 ${path}`).toBe(false);
        expect(canWrite(policy, path), `${tier} 写 ${path}`).toBe(false);
      }
      expect(canWrite(policy, '/dev/null'), tier).toBe(true);
    }
    expect(canRead(sandboxPolicyOf(reachOf({ ...PROJECT, tier: 'readonly', lists: darwin })), '/dev/urandom')).toBe(
      true,
    );
    expect(sandboxPolicyOf(reachOf(PROJECT)).alwaysDeny).toEqual([]);
  });
});

describe('只读档', () => {
  const policy = sandboxPolicyOf(reachOf({ ...PROJECT, tier: 'readonly' }));

  it('断网，可写只有本会话临时区，没有 node_modules 例外', () => {
    expect(policy.network).toBe('off');
    expect(policy.write).toEqual([SESSION_TMP]);
    expect(policy.writeExceptions).toEqual([]);
    expect(policy.unixSockets).toEqual([SESSION_TMP]);
    expect(canWrite(policy, '/u/code/proj/src/a.ts')).toBe(false);
  });
});

describe('这条命令批过的目标', () => {
  const write = (path: string): ReachRequest => ({ effect: 'write', path });
  const read = (path: string): ReachRequest => ({ effect: 'read', path });

  it('范围外写的路径并进可写的根：其下照写，其下两张清单里的照样拒写', () => {
    const policy = sandboxPolicyOf(reachOf(PROJECT), [write('/u/elsewhere/repo'), write('/opt')]);
    expect(canWrite(policy, '/u/elsewhere/repo')).toBe(true);
    expect(canWrite(policy, '/u/elsewhere/repo/a.txt')).toBe(true);
    expect(canWrite(policy, '/opt/x')).toBe(true);
    for (const path of [
      '/u/elsewhere/repo/.git/hooks/pre-commit',
      '/u/elsewhere/repo/.env',
      '/opt/aalis/packages/core/dist/index.js',
      '/u/elsewhere/other',
    ])
      expect(canWrite(policy, path)).toBe(false);
  });

  it('两张清单里的写：批过的连它下面一起放（批的是文件就只有它），没批的同类位置照样拒', () => {
    const approved = [
      '/u/code/proj/.git/config',
      '/u/code/proj/.vscode',
      '/u/code/proj/.husky',
      '/u/code/proj/.env',
      PATHS.config,
      `${PATHS.state}/db`,
    ];
    const policy = sandboxPolicyOf(reachOf(PROJECT), approved.map(write));
    const opened = [...approved, '/u/code/proj/.husky/pre-commit', `${PATHS.state}/db/x`];
    expect(opened.filter(path => !canWrite(policy, path))).toEqual([]);
    expect(canRead(policy, '/u/code/proj/.env'), '批过写的不连带读').toBe(false);
    for (const path of [
      '/u/code/proj/.git/hooks/pre-commit',
      '/u/code/proj/sub/.husky/pre-commit',
      // .vscode 批过，里面的 tasks.json 另有自己的条目
      '/u/code/proj/.vscode/tasks.json',
      `${PATHS.state}/db2`,
      PATHS.secrets,
    ])
      expect(canWrite(policy, path), path).toBe(false);
  });

  it('批过的受保护目录下面另有自己条目的位置照样拒：写与读都是', () => {
    const lists: ProtectedLists = {
      platform: 'linux',
      guardReadWrite: [{ path: '/u/vault' }, { path: '/u/vault/keys' }, { pattern: '/zz-key$', byName: true }],
      guardWrite: [{ path: '/u/auto' }, { under: '/u/auto', rest: '^/run/[^/]+/boot(/|$)' }],
    };
    const of = (approved: readonly ReachRequest[]) => sandboxPolicyOf(reachOf({ ...PROJECT, lists }), approved);
    const reading = of([read('/u/vault')]);
    const writing = of([write('/u/vault'), write('/u/auto')]);
    const cases: Array<[string, boolean, boolean]> = [
      // 换掉它就换掉了下面另有条目的那一处：它本身改不了名、删不掉
      ['/u/vault', true, false],
      ['/u/vault/a/b', true, true],
      ['/u/vault/keys', false, false],
      ['/u/vault/keys/k', false, false],
      ['/u/vault/a/zz-key', false, false],
      ['/u/auto/x', true, true],
      ['/u/auto/run/a/x', true, true],
      ['/u/auto/run/a/boot/x', true, false],
      ['/u/auto/run/a', true, false],
    ];
    expect(cases.map(([path]) => [path, canRead(reading, path), canWrite(writing, path)])).toEqual(cases);
  });

  it('批的是规则所在的那个目录本身（不叫 .git 的 git 目录）：它与里面都放开，它的上级照旧换不掉', () => {
    const reach = reachOf({ place: { home: '/u/code/proj' }, gitDirs: ['/u/code/proj/meta/gitdir'] });
    const policy = sandboxPolicyOf(reach, [write('/u/code/proj/meta/gitdir')]);
    expect(canWrite(policy, '/u/code/proj/meta/gitdir')).toBe(true);
    expect(canWrite(policy, '/u/code/proj/meta/gitdir/hooks/pre-commit')).toBe(true);
    expect(canWrite(policy, '/u/code/proj/meta')).toBe(false);
  });

  it('按整个换掉批的：换得掉它，里面写成具体位置的照样拒；同类的别处照旧换不掉', () => {
    const reach = reachOf({ place: { home: '/opt/aalis' } });
    const whole = (path: string): ReachRequest => ({ effect: 'write', path, whole: true });
    const policy = sandboxPolicyOf(reach, [whole('/opt/aalis/packages/core')]);
    expect(canWrite(policy, '/opt/aalis/packages/core')).toBe(true);
    expect(canWrite(policy, '/opt/aalis/packages/core/dist/index.js')).toBe(false);
    expect(canWrite(policy, '/opt/aalis/packages/llm')).toBe(false);
    expect(canWrite(policy, '/opt/aalis/packages')).toBe(false);
  });

  it('范围外读的路径并进可读的根（读限在围栏内的档位），其下读写都要批的照样读不到；批过它里面的目录，连下面一起读得到', () => {
    const isolated = sandboxPolicyOf(reachOf({ ...PROJECT, tier: 'isolated' }), [
      read('/u/elsewhere/lib'),
      read('/u/.ssh/config'),
      read('/u/.aws'),
    ]);
    const cases: Array<[string, boolean]> = [
      ['/u/elsewhere/lib/a.js', true],
      ['/u/elsewhere/lib/.env', false],
      ['/u/elsewhere/other', false],
      ['/u/.ssh/config', true],
      ['/u/.ssh/id_ed25519', false],
      ['/u/.aws', true],
      ['/u/.aws/credentials', true],
    ];
    expect(cases.map(([path]) => [path, canRead(isolated, path)])).toEqual(cases);
    expect(canWrite(isolated, '/u/elsewhere/lib/a.js'), '批过读的不连带写').toBe(false);
    expect(canWrite(isolated, '/u/.ssh/config'), '批过读的不连带写').toBe(false);
    const workspace = sandboxPolicyOf(reachOf(PROJECT), [read('/u/.ssh/config')]);
    expect(canRead(workspace, '/u/.ssh/config')).toBe(true);
    expect(canRead(workspace, '/u/.ssh/id_ed25519')).toBe(false);
  });

  it('此刻已放行的不改策略（批的时候在别的档位）', () => {
    const reach = reachOf(PROJECT);
    expect(sandboxPolicyOf(reach, [write('/u/code/proj/a.ts'), read('/u/code/proj/b.ts')])).toEqual(
      sandboxPolicyOf(reach),
    );
  });

  it('此刻不再要问的不放：要人批时改成直接拒绝之后批过的都不算', () => {
    const policy = sandboxPolicyOf(reachOf({ ...PROJECT, onBoundary: 'deny', network: 'off' }), [
      write('/u/elsewhere/repo'),
      write(PATHS.config),
      read('/u/.ssh/config'),
      { effect: 'network' },
    ]);
    expect(canWrite(policy, '/u/elsewhere/repo/a.txt')).toBe(false);
    expect(canWrite(policy, PATHS.config)).toBe(false);
    expect(canRead(policy, '/u/.ssh/config')).toBe(false);
    expect(policy.network).toBe('off');
  });

  it('命令本身与环境变量的判定不改策略', () => {
    const reach = reachOf({ ...PROJECT, network: 'off' });
    expect(
      sandboxPolicyOf(reach, [
        { effect: 'exec', host: true },
        { effect: 'read', env: true },
      ]),
    ).toEqual(sandboxPolicyOf(reach));
  });
});

describe('与工具边界同源', () => {
  // 两张清单在工具边界上是问、在沙箱里是拒，比的是放不放行
  const paths = [
    '/u/code/proj/src/a.ts',
    DEFAULT_PLACE.home,
    '/u/extra/x',
    '/u/code/proj/.git/objects/ab/cd',
    '/u/code/proj/.git/worktrees/wt/HEAD',
    `${SESSION_TMP}/x`,
    `${PATHS.self}/skills/s/SKILL.md`,
    '/u/code/proj-wt-b/x',
    '/u/elsewhere/x',
    `${PATHS.workspace}/x`,
    `${PATHS.tmp}/sessions/b3Q/x`,
    `${PATHS.state}/db`,
    PATHS.config,
    PATHS.secrets,
    `${PATHS.logs}/latest.log`,
    `${PATHS.data}/zz-other/x`,
    '/u/.ssh/id_ed25519',
    '/u/code/proj/.env',
    '/opt/aalis/node_modules/x/index.js',
  ];
  const reaches: Array<[string, Reach]> = [
    ['工作区', reachOf(PROJECT)],
    ['只读', reachOf({ ...PROJECT, tier: 'readonly' })],
    ['隔离', reachOf({ ...PROJECT, tier: 'isolated' })],
  ];

  /** 批过的各种目标：范围外的目录，受保护的目录与文件，装着受保护位置的目录 */
  const approvals: Array<[string, string[]]> = [
    ['没有批过的', []],
    ['范围外的目录', ['/u/elsewhere']],
    ['受保护的目录', ['/u/.ssh', `${PATHS.tmp}/sessions`, PATHS.state]],
    ['受保护的文件', ['/u/code/proj/.env', PATHS.secrets, PATHS.config]],
    ['装着受保护位置的目录', [PATHS.data, '/opt/aalis', '/u']],
  ];

  const cases = reaches.flatMap(([tier, reach]) =>
    approvals.map(([what, targets]): [string, string, Reach, string[]] => [tier, what, reach, targets]),
  );

  it.each(cases)('%s，%s', (_tier, _what, reach, targets) => {
    for (const effect of ['read', 'write'] as const) {
      const approved = targets.map(path => ({ effect, path }));
      const policy = sandboxPolicyOf(reach, approved);
      const now = withApproved(reach, approved, effect);
      const open = effect === 'read' ? canRead : canWrite;
      const tool = (path: string) => judgeReach(now, { effect, path }).verdict === 'allow';
      expect(paths.filter(path => tool(path) !== open(policy, path))).toEqual([]);
      // 批过的这几处此刻都放得开
      expect(targets.filter(path => !tool(path))).toEqual([]);
    }
  });
});
