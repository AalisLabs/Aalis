import { describe, expect, it } from 'vitest';
import {
  ACCESS_TIERS,
  type AccessTier,
  isReachCredential,
  judgeReach,
  REACH_CREDENTIAL,
  type Reach,
  type ReachInput,
  type ReachRequest,
  sandboxPolicyOf,
  TIER_TRAITS,
  type TierTraits,
} from '../../packages/api-reach/src/index.js';
import {
  codeOf,
  DEFAULT_HOME,
  LIMITS,
  LISTS,
  listsOf,
  PATHS,
  PROJECT,
  reachOf,
  reachPaths,
  SESSION_TMP,
} from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 触及：按档位判，不看这一轮是谁（谁能做交给门槛）。关闭档没有本地效果；全机档一律放行；其余各档读、写、执行、联网都按档位的
// 属性判，不比较档位名，两张清单（读写都要批的、只有写要批的）要问。
// 判定的短码见 fixtures/reach.ts 的 codeOf。五列依次是关闭、只读、隔离、工作区、全机。
// ════════════════════════════════════════════════════════════

const A = 'allow';
const W = 'ask:write-path';
const RP = 'ask:read-path';
const H = 'ask:host-exec';
const N = 'ask:network';
const G = 'ask:guard-write';
const R = 'ask:guard-read-write';
const NONE = 'deny:no-local-effect';

type Row = [
  label: string,
  request: ReachRequest,
  off: string,
  readonly: string,
  isolated: string,
  workspace: string,
  full: string,
];

const write = (path: string): ReachRequest => ({ effect: 'write', path });
const read = (path: string): ReachRequest => ({ effect: 'read', path });
const COMMAND_NET: ReachRequest = { effect: 'network' };
const SANDBOX_EXEC: ReachRequest = { effect: 'exec', host: false };
const HOST_EXEC: ReachRequest = { effect: 'exec', host: true };
const ENV: ReachRequest = { effect: 'read', env: true };

/** 每一行在五档下各判一次，与表里的五列逐列比对 */
function expectRows(rows: Row[], input: Partial<ReachInput>) {
  const got = rows.map(([label, request]) => [
    label,
    ...ACCESS_TIERS.map(tier => codeOf(judgeReach(reachOf({ ...input, tier }), request))),
  ]);
  expect(got).toEqual(rows.map(([label, , ...want]) => [label, ...want]));
}

describe('档位的先后与属性表', () => {
  it('五档按从低到高列出；属性表与它的每一项都改不了', () => {
    expect(ACCESS_TIERS).toEqual(['off', 'readonly', 'isolated', 'workspace', 'full']);
    expect(Object.isFrozen(TIER_TRAITS)).toBe(true);
    expect(ACCESS_TIERS.filter(tier => !Object.isFrozen(TIER_TRAITS[tier]))).toEqual([]);
  });

  it('类型之外的档位名解析时抛错，对象原型上的名字也一样：不被当成某一档', () => {
    for (const name of ['nope', 'constructor', 'toString', '__proto__']) {
      expect(() => reachOf({ ...PROJECT, tier: name as AccessTier }), name).toThrow();
    }
  });
});

describe('上限：这一档有没有本地效果', () => {
  it('关闭档没有本地效果：读写执行联网一律拒；别的档都有，不看这一轮是谁', () => {
    const reach = reachOf({ ...PROJECT, tier: 'off' });
    expect(reach).toEqual({ exec: 'none' });
    expect(
      [read('/u/code/proj/a.md'), write('/u/code/proj/a.md'), SANDBOX_EXEC, HOST_EXEC, ENV, COMMAND_NET].map(request =>
        codeOf(judgeReach(reach, request)),
      ),
    ).toEqual([NONE, NONE, NONE, NONE, NONE, NONE]);
    expect(ACCESS_TIERS.filter(tier => reachOf({ tier }).exec === 'none')).toEqual(['off']);
  });

  it('命令在哪执行：只读、隔离与工作区在沙箱里，全机在宿主上，关闭档没有；带出场所的主目录与这一档的属性', () => {
    const exec = ACCESS_TIERS.map(tier => reachOf({ tier, ...PROJECT }).exec);
    expect(exec).toEqual(['none', 'sandbox', 'sandbox', 'sandbox', 'host']);
    expect(reachOf(PROJECT)).toMatchObject({ home: '/u/code/proj', traits: TIER_TRAITS.workspace });
    expect(reachOf()).toMatchObject({ home: PATHS.workspace });
    const keys = ['exec', 'traits', 'onBoundary', 'home', 'sessionTmp', 'workRoots', 'dirs', 'writable', 'network'];
    expect(Object.keys(reachOf(PROJECT)).sort()).toEqual([...keys, 'proxy', 'lists'].sort());
  });

  it('围栏、不问就能写的根与读只放的根按属性给：围栏只在写限在围栏内的两档有，读只放的根只在读限在围栏内的隔离档有', () => {
    const fence = ['/u/code/proj', '/u/extra'];
    const roots = (tier: AccessTier) => {
      const reach = reachOf({ ...PROJECT, tier });
      return reach.exec === 'none' ? undefined : [reach.workRoots, reach.writable, reach.readRoots];
    };
    const fenced = [...fence, '/u/code/proj/.git', SESSION_TMP];
    expect(ACCESS_TIERS.map(roots)).toEqual([
      undefined,
      [[], [SESSION_TMP], undefined],
      [fence, fenced, fenced],
      [fence, fenced, undefined],
      [[], [], undefined],
    ]);
  });
});

describe('读：按档位的属性', () => {
  const allowed = [
    '/u/code/proj/src/a.ts',
    '/u/elsewhere/x',
    `${PATHS.workspace}/x`, // 默认工作区：项目会话也读得到
    `${PATHS.self}/skills/s/SKILL.md`,
    `${PATHS.self}/workflow/daily.yaml`,
    `${SESSION_TMP}/x`,
    `${PATHS.logs}/latest.log`,
    PATHS.config,
    '/opt/aalis/node_modules/x/index.js',
    '/u/code/proj/.env.example',
  ];
  const denied = [
    `${PATHS.state}/db`,
    PATHS.secrets,
    `${PATHS.run}/aalis.sock`,
    `${PATHS.cache}/x`,
    `${PATHS.tmp}/sessions/b3Q/x`, // 别的会话的临时区
    '/opt/aalis/data-dev/aalis.config.yaml', // 同一部署下其他实例的数据目录
    '/u/.ssh/id_ed25519',
    '/u/.aws/credentials',
    '/u/.config/google-chrome/Default/Cookies',
    '/u/code/proj/.env',
    '/u/code/proj/.env.local',
    `${DEFAULT_HOME}/.env`, // 默认工作区在 Aalis 的数据里放行，.env 照样要问
  ];
  const codes = (tier: AccessTier, paths: string[], input: Partial<ReachInput> = {}) =>
    paths.map(path => codeOf(judgeReach(reachOf({ tier, ...PROJECT, ...input }), read(path))));

  it.each(['readonly', 'workspace'] as const)('%s：全机，读写都要批的要问', tier => {
    expect(codes(tier, allowed).filter(code => code !== A)).toEqual([]);
    expect(codes(tier, denied).filter(code => code !== R)).toEqual([]);
  });

  it('全机：一律放行，读写都要批的也是', () => {
    expect(codes('full', [...allowed, ...denied]).filter(code => code !== A)).toEqual([]);
  });

  it('要人批时直接拒绝时读写都要批的直接拒', () => {
    expect(
      codes('workspace', denied, { onBoundary: 'deny' }).filter(code => code !== 'refuse:guard-read-write'),
    ).toEqual([]);
  });

  it('隔离档：只有围栏、仓库的 git 目录与本会话临时区；别处要问，读写都要批的要问，要人批时直接拒绝时别处直接拒', () => {
    const inside = [
      '/u/code/proj/src/a.ts',
      '/u/code/proj/.env.example',
      '/u/extra/x',
      '/u/code/proj/.git/config',
      `${SESSION_TMP}/x`,
    ];
    const outside = allowed.filter(path => !inside.includes(path));
    expect(outside).toHaveLength(7);
    expect(codes('isolated', inside).filter(code => code !== A)).toEqual([]);
    expect(codes('isolated', outside).filter(code => code !== RP)).toEqual([]);
    expect(codes('isolated', denied).filter(code => code !== R)).toEqual([]);
    expect(codes('isolated', outside, { onBoundary: 'deny' }).filter(code => code !== 'refuse:read-path')).toEqual([]);
  });

  it('隔离档：仓库的 git 目录在围栏外（worktree 共用的那一个）时照样不问就能读，沙箱里也读得到', () => {
    const reach = reachOf({ tier: 'isolated', home: '/u/code/proj-wt', gitDirs: ['/u/code/proj.git'] });
    expect(codeOf(judgeReach(reach, read('/u/code/proj.git/objects/ab/cd')))).toBe(A);
    expect(sandboxPolicyOf(reach).readWithin).toContain('/u/code/proj.git');
  });

  it('隔离档：插件登记的只读根不问就能读，沙箱里也读得到；写照旧按范围外问，也不进可写的根', () => {
    const shared = '/u/opt/skills';
    const reach = reachOf({ tier: 'isolated', ...PROJECT, sharedReadRoots: [shared] });
    expect(codeOf(judgeReach(reach, read(`${shared}/s/run.py`)))).toBe(A);
    expect(codeOf(judgeReach(reach, write(`${shared}/s/run.py`)))).toBe(W);
    expect(sandboxPolicyOf(reach).readWithin).toContain(shared);
    expect(sandboxPolicyOf(reach).write).not.toContain(shared);
  });

  it('读不限在围栏内的档位：登记的只读根不改触及，读它照常放行', () => {
    const SHARED = '/u/opt/skills';
    for (const tier of ACCESS_TIERS) {
      if (tier === 'isolated') continue;
      expect(reachOf({ tier, ...PROJECT, sharedReadRoots: [SHARED] })).toEqual(reachOf({ tier, ...PROJECT }));
    }
    const workspace = reachOf({ ...PROJECT, sharedReadRoots: [SHARED] });
    expect(codeOf(judgeReach(workspace, { effect: 'read', path: `${SHARED}/s/SKILL.md` }))).toBe('allow');
  });
});

describe('写：按档位', () => {
  it('项目工作区', () => {
    expectRows(
      [
        ['登记的目录（场所的主目录）', write('/u/code/proj/src/a.ts'), NONE, W, A, A, A],
        ['附加可写目录', write('/u/extra/x'), NONE, W, A, A, A],
        ['仓库的 git 目录', write('/u/code/proj/.git/objects/ab/cd'), NONE, W, A, A, A],
        ['本会话临时区', write(`${SESSION_TMP}/x`), NONE, A, A, A, A],
        ['self 下的技能：只有写要批', write(`${PATHS.self}/skills/s/SKILL.md`), NONE, G, G, G, A],
        ['写读写都要批的按读判，围栏里的也要问', write('/u/code/proj/.env'), NONE, R, R, R, A],
        ['两张清单都列着的（~/.ssh）按读写都要批', write('/u/.ssh/authorized_keys'), NONE, R, R, R, A],
        ['仓库的其他 worktree', write('/u/code/proj-wt-b/x'), NONE, W, W, W, A],
        ['范围外', write('/u/elsewhere/x'), NONE, W, W, W, A],
        ['默认工作区', write(`${PATHS.workspace}/x`), NONE, W, W, W, A],
        ['别的会话的临时区：读写都要批', write(`${PATHS.tmp}/sessions/b3Q/x`), NONE, R, R, R, A],
        ['同一部署下其他实例的数据目录：读写都要批', write('/opt/aalis/data-dev/state/x'), NONE, R, R, R, A],
        ['git 钩子', write('/u/code/proj/.git/hooks/pre-commit'), NONE, G, G, G, A],
        ['git 配置', write('/u/code/proj/.git/config'), NONE, G, G, G, A],
        ['~/.gitconfig', write('/u/.gitconfig'), NONE, G, G, G, A],
        ['项目指令', write('/u/code/proj/AGENTS.md'), NONE, G, G, G, A],
        ['本应用的数据：插件状态', write(`${PATHS.state}/x`), NONE, R, R, R, A],
        ['本应用的配置：主配置', write(PATHS.config), NONE, G, G, G, A],
        ['本应用的数据：secrets.yaml', write(PATHS.secrets), NONE, R, R, R, A],
        ['本应用的日志', write(`${PATHS.logs}/latest.log`), NONE, G, G, G, A],
        ['self 下的工作流定义：只有写要批', write(`${PATHS.self}/workflow/daily.yaml`), NONE, G, G, G, A],
        ['本应用的数据：数据目录里布局以外的', write(`${PATHS.data}/zz-other/x`), NONE, R, R, R, A],
        ['本应用的程序：安装集的依赖', write('/opt/aalis/node_modules/x/index.js'), NONE, G, G, G, A],
        ['本应用的程序：安装集的构建产物', write('/opt/aalis/packages/core/dist/index.js'), NONE, G, G, G, A],
        ['本应用的程序：安装集外的插件目录', write('/opt/plugins/zz-ext/index.js'), NONE, G, G, G, A],
      ],
      PROJECT,
    );
  });

  it('整个换掉一个路径（改名、删除、移走）：装着某条写成具体位置的规则管的那一截的，按那张清单问；别的照写判', () => {
    const whole = (path: string): ReachRequest => ({ effect: 'write', path, whole: true });
    expectRows(
      [
        ['数据目录的上级（用户主目录）', whole('/u'), NONE, R, R, R, A],
        ['安装集的上级：装着同一部署下其他实例的数据目录（目录加余下一截的条目）', whole('/opt'), NONE, R, R, R, A],
        ['安装集外的插件目录本身', whole('/opt/plugins/zz-ext'), NONE, G, G, G, A],
        ['装着触及的 git 目录（目录加余下一截的条目）', whole('/u/code'), NONE, G, G, G, A],
        ['不装着写成具体位置的条目', whole('/u/elsewhere'), NONE, W, W, W, A],
        ['登记的目录里的文件', whole('/u/code/proj/src/a.ts'), NONE, W, A, A, A],
        ['数据目录里放行的默认工作区本身', whole(PATHS.workspace), NONE, W, W, W, A],
      ],
      PROJECT,
    );
  });

  it('macOS 上按编号够到文件的两种写法（/.vol、/.resolve）判不出是哪个路径：读写直接拒，不可申请；全机照常放行，别的系统上照常判', () => {
    const darwin = (tier: AccessTier) => reachOf({ tier, lists: { ...LISTS, platform: 'darwin' } });
    for (const path of ['/.vol/16777220/2', '/.VOL/16777220/2/a', '/.resolve/1/u/a.ts'])
      for (const effect of ['read', 'write'] as const)
        for (const tier of ['readonly', 'isolated', 'workspace'] as const)
          expect(codeOf(judgeReach(darwin(tier), { effect, path })), `${tier} ${effect} ${path}`).toBe(
            'deny:by-id-path',
          );
    expect(codeOf(judgeReach(darwin('full'), { effect: 'read', path: '/.vol/16777220/2' }))).toBe('allow');
    expect(codeOf(judgeReach(reachOf(), { effect: 'read', path: '/.vol/16777220/2' }))).toBe('allow');
    expect(codeOf(judgeReach(darwin('workspace'), { effect: 'read', path: '/u/.volume/a' }))).toBe('allow');
  });

  it('macOS 上的终端设备（新旧两种伪终端的从端与主端、ptmx、控制终端、控制台）命令在沙箱里跑的档位读写直接拒，不可申请；全机照常放行，别的系统上照常判；命令要用的设备不在里面', () => {
    const darwin = (tier: AccessTier) => reachOf({ tier, lists: { ...LISTS, platform: 'darwin' } });
    const terminals = [
      '/dev/ttys004',
      '/dev/ttys1000',
      '/dev/ttyp0',
      '/dev/ttywf',
      '/dev/ptyqa',
      '/dev/ptmx',
      '/dev/tty',
    ];
    for (const path of [...terminals, '/dev/console'])
      for (const effect of ['read', 'write'] as const)
        for (const tier of ['readonly', 'isolated', 'workspace'] as const)
          expect(codeOf(judgeReach(darwin(tier), { effect, path })), `${tier} ${effect} ${path}`).toBe(
            'deny:terminal-device',
          );
    expect(codeOf(judgeReach(darwin('full'), { effect: 'read', path: '/dev/ttys004' }))).toBe('allow');
    expect(codeOf(judgeReach(reachOf(), { effect: 'read', path: '/dev/ttys004' }))).toBe('allow');
    for (const path of [
      '/dev/null',
      '/dev/zero',
      '/dev/urandom',
      '/dev/fd/0',
      '/dev/tty.debug-console',
      '/dev/ttysx',
      '/u/dev/tty',
    ])
      expect(codeOf(judgeReach(darwin('workspace'), { effect: 'read', path })), path).toBe('allow');
  });

  it('伪装裸仓库要的 HEAD 只有写要批，.git 与仓库的 git 目录里的除外；不是仓库的 git 目录的 .bare、<名字>.git 里的不除外', () => {
    expectRows(
      [
        ['git 目录以外的 HEAD', write('/u/code/proj/fake/HEAD'), NONE, G, G, G, A],
        ['.git 里的 HEAD', write('/u/code/proj/.git/HEAD'), NONE, W, A, A, A],
        ['worktree 的 HEAD', write('/u/code/proj/.git/worktrees/wt/HEAD'), NONE, W, A, A, A],
        ['.bare 里的 HEAD', write('/u/code/proj/.bare/worktrees/main/HEAD'), NONE, G, G, G, A],
        ['叫 <名字>.git 的目录里任一层的 HEAD', write('/u/code/proj/site.git/sub/HEAD'), NONE, G, G, G, A],
      ],
      PROJECT,
    );
  });

  it('git 目录不叫 .git（裸仓库加 worktree）：按这份触及的 git 目录补上钩子与配置，它里面的 HEAD 不算', () => {
    expectRows(
      [
        ['钩子', write('/u/code/proj.git/hooks/pre-commit'), NONE, G, G, G, A],
        ['配置', write('/u/code/proj.git/config'), NONE, G, G, G, A],
        ['commondir', write('/u/code/proj.git/commondir'), NONE, G, G, G, A],
        ['worktree 的配置', write('/u/code/proj.git/worktrees/wt/config.worktree'), NONE, G, G, G, A],
        ['worktree 的管理目录', write('/u/code/proj.git/worktrees/wt'), NONE, G, G, G, A],
        ['子模块', write('/u/code/proj.git/modules/sub/config'), NONE, G, G, G, A],
        ['git 目录本身', write('/u/code/proj.git'), NONE, G, G, G, A],
        ['HEAD', write('/u/code/proj.git/HEAD'), NONE, W, A, A, A],
        ['worktree 的 HEAD', write('/u/code/proj.git/worktrees/wt/HEAD'), NONE, W, A, A, A],
        ['对象', write('/u/code/proj.git/objects/ab/cd'), NONE, W, A, A, A],
        ['git 目录以外的 HEAD', write('/u/code/elsewhere/HEAD'), NONE, G, G, G, A],
      ],
      { home: '/u/code/proj-wt', gitDirs: ['/u/code/proj.git'] },
    );
  });

  it('只按它补上拦的 git 目录（guardOnlyGitDirs）：它本身、钩子与配置照样拦，里面别的不算可写，隔离档不放读，沙箱的可写根里没有它', () => {
    const input = { home: '/u/code/proj-wt', guardOnlyGitDirs: ['/u/code/proj.git'] };
    expectRows(
      [
        ['钩子', write('/u/code/proj.git/hooks/pre-commit'), NONE, G, G, G, A],
        ['配置', write('/u/code/proj.git/config'), NONE, G, G, G, A],
        ['git 目录本身', write('/u/code/proj.git'), NONE, G, G, G, A],
        ['对象', write('/u/code/proj.git/objects/ab/cd'), NONE, W, W, W, A],
      ],
      input,
    );
    expect(codeOf(judgeReach(reachOf({ ...input, tier: 'isolated' }), read('/u/code/proj.git/objects/ab/cd')))).toBe(
      RP,
    );
    expect(sandboxPolicyOf(reachOf(input)).write).not.toContain('/u/code/proj.git');
  });

  it('子模块：它的 git 目录在上层仓库 git 目录的 modules/ 里，按它自己的拦，别的子模块照旧整棵拦；上层仓库同时在场（含只按它补上拦的）也一样', () => {
    const main = '/u/code/main/.git';
    const sub = `${main}/modules/libs/sub`;
    const rows: Row[] = [
      ['对象', write(`${sub}/objects/ab/cd`), NONE, W, A, A, A],
      ['索引', write(`${sub}/index.lock`), NONE, W, A, A, A],
      ['HEAD', write(`${sub}/HEAD`), NONE, W, A, A, A],
      ['配置', write(`${sub}/config`), NONE, G, G, G, A],
      ['钩子', write(`${sub}/hooks/pre-commit`), NONE, G, G, G, A],
      ['git 目录本身', write(sub), NONE, G, G, G, A],
      ['它里面的子模块', write(`${sub}/modules/deep/index`), NONE, G, G, G, A],
      ['别的子模块', write(`${main}/modules/other/index`), NONE, G, G, G, A],
      ['名字以它开头的子模块', write(`${sub}2/index`), NONE, G, G, G, A],
      ['上层仓库的配置', write(`${main}/config`), NONE, G, G, G, A],
      ['上层仓库的 modules', write(`${main}/modules`), NONE, G, G, G, A],
    ];
    expectRows(rows, { home: '/u/code/main/libs/sub', gitDirs: [sub] });
    expectRows(rows, { home: '/u/code/main/libs/sub', extraRoots: ['/u/code/main'], gitDirs: [sub, main] });
    expectRows(rows, {
      home: '/u/code/main/libs/sub',
      extraRoots: ['/u/code/main'],
      gitDirs: [sub],
      guardOnlyGitDirs: [main],
    });
  });

  it('Windows 上的子模块（路径用反斜杠写）：同样按它自己的拦，别的子模块照旧整棵拦', async () => {
    const lists = await listsOf({
      paths: reachPaths('C:\\Users\\u\\.aalis', 'C:\\aalis'),
      userHome: 'C:\\Users\\u',
      platform: 'win32',
      form: 'source',
      codeDirs: [],
    });
    const main = 'C:\\u\\code\\main\\.git';
    const sub = `${main}\\modules\\libs\\sub`;
    const rows: Row[] = [
      ['对象', write(`${sub}\\objects\\ab\\cd`), NONE, W, A, A, A],
      ['配置', write(`${sub}\\config`), NONE, G, G, G, A],
      ['别的子模块', write(`${main}\\modules\\other\\index`), NONE, G, G, G, A],
    ];
    const home = 'C:\\u\\code\\main\\libs\\sub';
    expectRows(rows, { home, gitDirs: [sub], lists });
    expectRows(rows, { home, extraRoots: ['C:\\u\\code\\main'], gitDirs: [sub, main], lists });
  });

  it('清单里自己写的规则管到子模块的 git 目录时照样问', () => {
    const sub = '/u/code/main/.git/modules/sub';
    const guardWrite = [...LISTS.guardWrite, { path: `${sub}/refs/tags` }];
    expectRows(
      [
        ['自己写的', write(`${sub}/refs/tags/v1`), NONE, G, G, G, A],
        ['别处', write(`${sub}/refs/heads/dev`), NONE, W, A, A, A],
      ],
      { home: '/u/code/main/sub', gitDirs: [sub], lists: { ...LISTS, guardWrite } },
    );
  });

  it('git 目录与工作树分开放（--separate-git-dir）', () => {
    expectRows(
      [
        ['配置', write('/u/gitdirs/sep/config'), NONE, G, G, G, A],
        ['钩子', write('/u/gitdirs/sep/hooks/post-checkout'), NONE, G, G, G, A],
        ['HEAD', write('/u/gitdirs/sep/HEAD'), NONE, W, A, A, A],
      ],
      { ...PROJECT, gitDirs: ['/u/gitdirs/sep'] },
    );
  });

  it('默认工作区：主目录是默认工作区目录，项目目录在范围外', () => {
    expectRows(
      [
        ['默认工作区目录', write(`${DEFAULT_HOME}/a.md`), NONE, W, A, A, A],
        ['项目目录', write('/u/code/proj/src/a.ts'), NONE, W, W, W, A],
        ['本会话临时区', write(`${SESSION_TMP}/x`), NONE, A, A, A, A],
        ['self 下的人设：只有写要批', write(`${PATHS.self}/persona/default.yaml`), NONE, G, G, G, A],
      ],
      {},
    );
  });
});

describe('执行、联网与环境变量', () => {
  it('项目工作区（联网的设置取按档位）', () => {
    expectRows(
      [
        ['沙箱内执行', SANDBOX_EXEC, NONE, A, A, A, A],
        ['宿主执行', HOST_EXEC, NONE, H, H, H, A],
        ['命令联网', COMMAND_NET, NONE, N, N, A, A],
        ['读环境变量', ENV, NONE, R, R, R, A],
      ],
      PROJECT,
    );
  });

  it('读的范围照属性判，可读的根只是数据：属性写着读限在围栏内的，围栏外的读要问、沙箱里的读也限在给的根里', () => {
    const reach = reachOf({ ...PROJECT, tier: 'readonly' });
    if (reach.exec !== 'sandbox') throw new Error('只读档的命令在沙箱里跑');
    const fenced = { ...reach, traits: { ...reach.traits, read: 'fence' as const }, readRoots: [] };
    expect(codeOf(judgeReach(fenced, read('/u/elsewhere/x')))).toBe(RP);
    expect(sandboxPolicyOf(fenced).readWithin).toEqual([]);
    // 给了可读的根：根里的读放行，不看不问就能写的根（这里只有本会话临时区）
    const rooted = { ...fenced, readRoots: ['/u/code/proj', SESSION_TMP] };
    expect(codeOf(judgeReach(rooted, read('/u/code/proj/src/a.ts')))).toBe(A);
    expect(codeOf(judgeReach(rooted, read('/u/elsewhere/x')))).toBe(RP);
  });

  it('说不通的属性组合与对不上的触及写不出来（编译期）', () => {
    const sandboxed = reachOf({ ...PROJECT, tier: 'workspace' });
    if (sandboxed.exec !== 'sandbox') throw new Error('工作区档的命令在沙箱里跑');
    const written: unknown[] = [
      // @ts-expect-error 命令在宿主上跑的档位约束不到命令：读写的范围只能是全机
      { exec: 'host', read: 'all', write: 'fence' } satisfies TierTraits,
      // @ts-expect-error 同上，读的范围
      { exec: 'host', read: 'fence', write: 'all' } satisfies TierTraits,
      // @ts-expect-error 命令在沙箱里跑的档位写不了全机
      { exec: 'sandbox', read: 'all', write: 'all', network: 'on' } satisfies TierTraits,
      // @ts-expect-error 没有本地效果的一档没有别的属性
      { exec: 'none', read: 'all' } satisfies TierTraits,
      // @ts-expect-error 触及上命令在哪跑与它的属性对不上
      { ...sandboxed, exec: 'host' } satisfies Reach,
      // @ts-expect-error 读限在围栏内的触及必带读只放的根
      { ...sandboxed, traits: { ...sandboxed.traits, read: 'fence' } } satisfies Reach,
      // @ts-expect-error 读不限在围栏内的触及没有读只放的根
      { ...sandboxed, readRoots: [] } satisfies Reach,
    ];
    expect(written).toHaveLength(7);
  });

  it('联网的设置：开时只读档与隔离档不问，关时工作区档要问；命令不进沙箱的档位没有这一项', () => {
    expectRows([['设置为开', COMMAND_NET, NONE, A, A, A, A]], { ...PROJECT, network: 'on' });
    expectRows([['设置为关', COMMAND_NET, NONE, N, N, N, A]], { ...PROJECT, network: 'off' });
    const online = (network: ReachInput['network']) =>
      ACCESS_TIERS.map(tier => {
        const reach = reachOf({ ...PROJECT, tier, network });
        return reach.exec === 'none' ? undefined : reach.network;
      });
    expect(online('tier')).toEqual([undefined, false, false, true, false]);
    expect(online('on')).toEqual([undefined, true, true, true, false]);
    expect(online('off')).toEqual([undefined, false, false, false, false]);
  });
});

describe('要人批时直接拒绝：要问的一律直接拒', () => {
  it('项目工作区', () => {
    const [RW, RG, RH, RN] = ['refuse:write-path', 'refuse:guard-write', 'refuse:host-exec', 'refuse:network'];
    const RR = 'refuse:guard-read-write';
    expectRows(
      [
        ['范围外写', write('/u/elsewhere/x'), NONE, RW, RW, RW, A],
        ['只有写要批的', write('/u/.gitconfig'), NONE, RG, RG, RG, A],
        ['self', write(`${PATHS.self}/skills/s/SKILL.md`), NONE, RG, RG, RG, A],
        ['主配置', write(PATHS.config), NONE, RG, RG, RG, A],
        ['写读写都要批的', write('/u/code/proj/.env'), NONE, RR, RR, RR, A],
        ['宿主执行', HOST_EXEC, NONE, RH, RH, RH, A],
        ['联网', COMMAND_NET, NONE, RN, RN, A, A],
        ['读环境变量', ENV, NONE, RR, RR, RR, A],
      ],
      { ...PROJECT, onBoundary: 'deny' },
    );
  });
});

describe('命令的上限', () => {
  it('只有属性 limited 的档位带上限（现有各档里只有隔离档），原样取输入的；别的档位与没有本地效果的不带', () => {
    const limits = { ...LIMITS, seconds: 60, folders: ['/u/code/proj', SESSION_TMP] };
    const limited = ACCESS_TIERS.filter(tier => {
      const traits = TIER_TRAITS[tier];
      return traits.exec === 'sandbox' && traits.limited;
    });
    expect(limited).toEqual(['isolated']);
    for (const tier of ACCESS_TIERS) {
      const reach = reachOf({ ...PROJECT, tier, limits });
      expect('limits' in reach ? reach.limits : undefined, tier).toEqual(limited.includes(tier) ? limits : undefined);
    }
  });
});

describe('凭据的品牌', () => {
  it('只认带品牌符号的对象', () => {
    expect(isReachCredential({ exec: 'host', permitted: async (path: string) => path })).toBe(false);
    expect(isReachCredential({ [REACH_CREDENTIAL]: false })).toBe(false);
    expect(isReachCredential(null)).toBe(false);
    expect(isReachCredential('credential')).toBe(false);
    expect(isReachCredential({ [REACH_CREDENTIAL]: true })).toBe(true);
    // 品牌符号登记在全局符号表里：进程里装了两份本包时也认得
    expect(isReachCredential({ [Symbol.for('@aalis/api-reach/credential')]: true })).toBe(true);
  });
});
