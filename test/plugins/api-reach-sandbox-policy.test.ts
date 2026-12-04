import { describe, expect, it } from 'vitest';
import {
  judgeReach,
  loopbackPort,
  matchesRule,
  type PathRule,
  type Reach,
  type ReachRequest,
  type SandboxPolicy,
  sandboxPolicyOf,
} from '../../packages/api-reach/src/index.js';
import { DEFAULT_PLACE, PATHS, PROJECT, reachOf, SESSION_TMP } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 沙箱策略只由触及生成，与工具边界同一份清单。各段的先后（后面的压过前面的）：
// - 读：默认可读（有 readWithin 时默认拒、只放它列的根）→ readDeny（规则自带例外）拒 → readAllow（本会话临时区、这条命令
//   批过的确切路径）放回；
// - 写：默认拒 → write 放 → writeDeny（落点、拒读清单）拒 → writeExceptions（锚定在可写根下的 node_modules）放回
//   → controlDeny（宿主控制面）拒 → writeAllow（这条命令批过的确切路径）放回。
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
  return (within && !hit(policy.readDeny, path)) || hit(policy.readAllow, path);
}

function canWrite(policy: SandboxPolicy, path: string): boolean {
  let ok = under(policy.write, path);
  if (hit(policy.writeDeny, path)) ok = false;
  if (hit(policy.writeExceptions, path)) ok = true;
  if (hit(policy.controlDeny, path)) ok = false;
  return ok || hit(policy.writeAllow, path);
}

describe('只在沙箱里执行的触及才有沙箱策略', () => {
  it('没有本地效果与全权都不生成', () => {
    const reaches = [reachOf({ tier: 'off' }), reachOf({ tier: 'full' })];
    for (const reach of reaches) expect(() => sandboxPolicyOf(reach)).toThrow(/沙箱/);
  });
});

describe('命令联网与读的范围按触及的属性', () => {
  const policyOf = (input: Parameters<typeof reachOf>[0], approved?: readonly ReachRequest[]) =>
    sandboxPolicyOf(reachOf({ ...PROJECT, ...input }), approved);

  it('联网：这条命令批过就开，不然照触及的命令联网；隔离档设置为开仍是关', () => {
    const network = (input: Parameters<typeof reachOf>[0], approved?: readonly ReachRequest[]) =>
      policyOf(input, approved).network;
    expect(network({ tier: 'isolated', commandNetwork: 'on' })).toBe('off');
    expect(network({ tier: 'isolated' }, [{ effect: 'network' }])).toBe('on');
    expect(network({ tier: 'workspace', commandNetwork: 'off' }, [{ effect: 'network' }])).toBe('on');
    expect(network({ tier: 'readonly', commandNetwork: 'on' })).toBe('on');
    expect(network({ tier: 'workspace', commandNetwork: 'off' })).toBe('off');
  });

  it('读限在围栏内的档位带 readWithin（围栏、仓库的 git 目录、本会话临时区），其余档位没有', () => {
    expect(policyOf({ tier: 'isolated' }).readWithin).toEqual([
      '/u/code/proj',
      '/u/extra',
      '/u/code/proj-wt-a',
      '/u/code/proj/.git',
      SESSION_TMP,
    ]);
    expect('readWithin' in policyOf({ tier: 'readonly' })).toBe(false);
    expect('readWithin' in policyOf({ tier: 'workspace' })).toBe(false);
  });
});

describe('工作区档', () => {
  const policy = sandboxPolicyOf(reachOf({ ...PROJECT, localPorts: [27017, 8080] }));

  it('写：可写范围放行，落点拒，项目里的 node_modules 例外只在锚定的根下，宿主控制面排在最后', () => {
    const cases: Array<[string, boolean]> = [
      ['/u/code/proj/src/a.ts', true],
      ['/u/extra/x', true],
      ['/u/code/proj-wt-a/x', true],
      ['/u/code/proj/.git/objects/ab/cd', true],
      [`${SESSION_TMP}/x`, true],
      [`${PATHS.self}/skills/s/SKILL.md`, false], // self 是落点，沙箱里拒写
      ['/u/code/proj-wt-b/x', false],
      ['/u/elsewhere/x', false],
      ['/u/code/proj/.git/hooks/pre-commit', false],
      ['/u/code/proj/.vscode/settings.json', false],
      ['/u/code/proj/.git/commondir', false],
      ['/u/code/proj/.git/worktrees/wt/HEAD', true],
      // 装着落点的目录本身拒写：在别处摆好整棵子树再改名到位行不通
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

  it('主目录就是运行中的安装集时，宿主控制面压过 node_modules 例外', () => {
    const running = sandboxPolicyOf(reachOf({ place: { home: '/opt/aalis' } }));
    expect(canWrite(running, '/opt/aalis/packages/core/src/index.ts')).toBe(true);
    expect(canWrite(running, '/opt/aalis/node_modules/x/.vscode/settings.json')).toBe(false);
    expect(canWrite(running, '/opt/aalis/packages/core/dist/index.js')).toBe(false);
  });

  it('git 目录不叫 .git 时按这份触及的 git 目录拒写落点，它里面的 HEAD 照常可写', () => {
    const bare = sandboxPolicyOf(reachOf({ place: { home: '/u/code/proj-wt' }, gitDirs: ['/u/code/proj.git'] }));
    expect(canWrite(bare, '/u/code/proj.git/hooks/pre-commit')).toBe(false);
    expect(canWrite(bare, '/u/code/proj.git/config')).toBe(false);
    expect(canWrite(bare, '/u/code/proj.git/worktrees/wt/HEAD')).toBe(true);
    expect(canWrite(bare, '/u/code/proj.git/objects/ab/cd')).toBe(true);
  });

  it('读：拒读清单，本会话临时区放回', () => {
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

  it('开网，按配置拒连本机端口；unix socket 只在可写范围与本会话临时区', () => {
    expect(policy.network).toBe('on');
    expect(policy.localPorts).toEqual([27017, 8080]);
    expect([...policy.unixSockets].sort()).toEqual(
      ['/u/code/proj', '/u/extra', '/u/code/proj-wt-a', SESSION_TMP].sort(),
    );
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

  it('范围外写的路径并进可写的根：其下照写，其下的落点、拒读清单与宿主控制面照样拒写', () => {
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

  it('落点、拒读清单与宿主控制面里的写：只放回批过的那一个确切路径，排在宿主控制面拒写之后', () => {
    const approved = [
      '/u/code/proj/.git/config',
      '/u/code/proj/.vscode',
      '/u/code/proj/.env',
      PATHS.config,
      `${PATHS.state}/db`,
    ];
    const policy = sandboxPolicyOf(reachOf(PROJECT), approved.map(write));
    expect(approved.filter(path => !canWrite(policy, path))).toEqual([]);
    expect(canRead(policy, '/u/code/proj/.env'), '批过写的不连带读').toBe(false);
    for (const path of [
      '/u/code/proj/.vscode/tasks.json',
      '/u/code/proj/.git/hooks/pre-commit',
      `${PATHS.state}/db/x`,
      `${PATHS.state}/db2`,
      PATHS.secrets,
    ])
      expect(canWrite(policy, path)).toBe(false);
  });

  it('范围外读的路径并进可读的根（读限在围栏内的档位），其下拒读清单里的照样读不到；拒读清单里的读只放回那一个确切路径', () => {
    const isolated = sandboxPolicyOf(reachOf({ ...PROJECT, tier: 'isolated' }), [
      read('/u/elsewhere/lib'),
      read('/u/.ssh/config'),
    ]);
    const cases: Array<[string, boolean]> = [
      ['/u/elsewhere/lib/a.js', true],
      ['/u/elsewhere/lib/.env', false],
      ['/u/elsewhere/other', false],
      ['/u/.ssh/config', true],
      ['/u/.ssh/id_ed25519', false],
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

  it('此刻不再要问的不放：越界策略改成拒之后批过的都不算', () => {
    const policy = sandboxPolicyOf(reachOf({ ...PROJECT, onBoundary: 'deny', commandNetwork: 'off' }), [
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

  it('命令本身、环境变量与编排定义的判定不改策略', () => {
    const reach = reachOf({ ...PROJECT, commandNetwork: 'off' });
    expect(
      sandboxPolicyOf(reach, [
        { effect: 'exec', host: true },
        { effect: 'read', env: true },
        { effect: 'write', workflow: 'zz' },
      ]),
    ).toEqual(sandboxPolicyOf(reach));
  });
});

describe('与工具边界同源', () => {
  // 落点在工具边界上是问、在沙箱里是拒，不在比对之列
  const paths = [
    '/u/code/proj/src/a.ts',
    DEFAULT_PLACE.home,
    '/u/extra/x',
    '/u/code/proj-wt-a/x',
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

  it.each(reaches)('%s', (_, reach) => {
    const policy = sandboxPolicyOf(reach);
    const allowed = (effect: 'read' | 'write', path: string) => judgeReach(reach, { effect, path }).verdict === 'allow';
    expect(paths.filter(path => allowed('write', path) !== canWrite(policy, path))).toEqual([]);
    expect(paths.filter(path => allowed('read', path) !== canRead(policy, path))).toEqual([]);
  });
});

describe('loopbackPort：插件连的地址是本机回环时取端口', () => {
  it.each([
    ['http://localhost:11434', undefined, 11434],
    ['http://127.0.0.1:17878/v1', undefined, 17878],
    ['http://127.8.9.10:81', undefined, 81],
    ['http://[::1]:8080/', undefined, 8080],
    ['http://[::ffff:127.0.0.1]:3001', undefined, 3001],
    ['http://0.0.0.0:3000', undefined, 3000],
    ['http://[::]:3000', undefined, 3000],
    ['ws://zz.localhost:3001', undefined, 3001],
    ['HTTP://LOCALHOST:5', undefined, 5],
    ['http://localhost', undefined, 80],
    ['https://localhost/', undefined, 443],
    ['ws://127.0.0.1', undefined, 80],
    ['wss://127.0.0.1', undefined, 443],
    ['mongodb://localhost:27018', 27017, 27018],
    ['mongodb://localhost', 27017, 27017],
    ['mongodb://LOCALHOST:27018', undefined, 27018],
  ] as const)('%s（缺省端口 %s）→ %s', (url, fallback, port) => {
    expect(loopbackPort(url, fallback)).toBe(port);
  });

  it.each([
    ['http://example.com:80'],
    ['http://192.168.1.2:8080'],
    ['http://[::2]:8080'],
    ['http://localhost.example.com:80'],
    ['mongodb://localhost'],
    ['mongodb://a:1,b:2/db'],
    ['不是网址'],
  ])('%s → 没有', url => {
    expect(loopbackPort(url)).toBeUndefined();
  });
});
