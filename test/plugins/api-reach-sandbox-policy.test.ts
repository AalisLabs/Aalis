import { describe, expect, it } from 'vitest';
import {
  judgeReach,
  matchesRule,
  type PathRule,
  type Reach,
  type SandboxPolicy,
  sandboxPolicyOf,
} from '../../packages/api-reach/src/index.js';
import { DEFAULT_PLACE, PATHS, PROJECT, reachOf, SESSION_TMP } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 沙箱策略只由触及生成，与工具边界同一份清单。各段的先后（后面的压过前面的）：
// - 读：默认可读（有 readWithin 时默认拒、只放它列的根）→ readDeny（规则自带例外）拒 → readAllowWithin 放回；
// - 写：默认拒 → write 放 → writeDeny（落点）拒 → writeExceptions（锚定在可写根下的 node_modules、批准过的路径）放回
//   → controlDeny（宿主控制面）拒。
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
  return (within && !hit(policy.readDeny, path)) || under(policy.readAllowWithin, path);
}

function canWrite(policy: SandboxPolicy, path: string): boolean {
  let ok = under(policy.write, path);
  if (hit(policy.writeDeny, path)) ok = false;
  if (hit(policy.writeExceptions, path)) ok = true;
  return ok && !hit(policy.controlDeny, path);
}

describe('只在沙箱里执行的触及才有沙箱策略', () => {
  it('没有本地效果与全权都不生成', () => {
    const reaches = [reachOf({ principal: 'other' }), reachOf({ tier: 'full' })];
    for (const reach of reaches) expect(() => sandboxPolicyOf(reach)).toThrow(/沙箱/);
  });
});

describe('命令联网与读的范围按触及的属性', () => {
  const policyOf = (input: Parameters<typeof reachOf>[0], grants?: Parameters<typeof sandboxPolicyOf>[1]) =>
    sandboxPolicyOf(reachOf({ ...PROJECT, ...input }), grants);

  it('联网：这条命令批准过就开，不然照触及的命令联网；隔离档设置为开仍是关', () => {
    const network = (input: Parameters<typeof reachOf>[0], grants?: Parameters<typeof sandboxPolicyOf>[1]) =>
      policyOf(input, grants).network;
    expect(network({ tier: 'isolated', commandNetwork: 'on' })).toBe('off');
    expect(network({ tier: 'isolated' }, { network: true })).toBe('on');
    expect(network({ tier: 'workspace', commandNetwork: 'off' }, { network: true })).toBe('on');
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

describe('批准过的提权', () => {
  it('批准过的范围外写并进可写的根，其下的落点照样拒写', () => {
    const policy = sandboxPolicyOf(reachOf(PROJECT), { writePaths: ['/u/elsewhere/repo'] });
    expect(canWrite(policy, '/u/elsewhere/repo/a.txt')).toBe(true);
    expect(canWrite(policy, '/u/elsewhere/repo/.git/hooks/pre-commit')).toBe(false);
    expect(canWrite(policy, '/u/elsewhere/repo/.git/config')).toBe(false);
  });

  it('按落点批准的只放回那一个确切路径', () => {
    const policy = sandboxPolicyOf(reachOf(PROJECT), {
      landingPaths: ['/u/code/proj/.git/config', '/u/code/proj/.vscode'],
    });
    expect(canWrite(policy, '/u/code/proj/.git/config')).toBe(true);
    expect(canWrite(policy, '/u/code/proj/.vscode')).toBe(true);
    expect(canWrite(policy, '/u/code/proj/.vscode/tasks.json')).toBe(false);
    expect(canWrite(policy, '/u/code/proj/.git/hooks/pre-commit')).toBe(false);
  });

  it('宿主控制面批准了也不行', () => {
    const policy = sandboxPolicyOf(reachOf(PROJECT), {
      writePaths: [`${PATHS.state}/db`],
      landingPaths: [PATHS.config],
    });
    expect(canWrite(policy, `${PATHS.state}/db`)).toBe(false);
    expect(canWrite(policy, PATHS.config)).toBe(false);
    expect(policy.network).toBe('on');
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
