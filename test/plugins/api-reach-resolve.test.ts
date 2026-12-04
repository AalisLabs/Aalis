import { describe, expect, it } from 'vitest';
import {
  ACCESS_TIERS,
  type AccessTier,
  confirmsIn,
  isReachCredential,
  judgeReach,
  REACH_CREDENTIAL,
  type Reach,
  type ReachInput,
  type ReachRequest,
  sandboxPolicyOf,
  TIER_TRAITS,
  type TierTraits,
  tierWithin,
} from '../../packages/api-reach/src/index.js';
import { codeOf, DEFAULT_PLACE, LIMITS, LISTS, PATHS, PROJECT, reachOf, SESSION_TMP } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 触及：按档位判，不看这一轮是谁（谁能做交给门槛）。关闭档没有本地效果；全权档一律放行；其余各档读、写、执行、联网都按档位的
// 属性判，不比较档位名，三样保护（宿主控制面、拒读清单、落点）要问。
// 判定的短码见 fixtures/reach.ts 的 codeOf。五列依次是关闭、只读、隔离、工作区、全权。
// ════════════════════════════════════════════════════════════

const A = 'allow';
const W = 'ask:write-path';
const RP = 'ask:read-path';
const H = 'ask:host-exec';
const N = 'ask:network';
const L = 'ask:landing';
const C = 'ask:control-plane';
const R = 'ask:deny-read';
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
const WORKFLOW: ReachRequest = { effect: 'write', workflow: 'daily' };
const ENV: ReachRequest = { effect: 'read', env: true };

/** 每一行在五档下各判一次，与表里的五列逐列比对 */
function expectRows(rows: Row[], input: Partial<ReachInput>) {
  const got = rows.map(([label, request]) => [
    label,
    ...ACCESS_TIERS.map(tier => codeOf(judgeReach(reachOf({ ...input, tier }), request))),
  ]);
  expect(got).toEqual(rows.map(([label, , ...want]) => [label, ...want]));
}

describe('档位的先后与宽窄', () => {
  /** 不比 wide 宽的各档 */
  const within = (wide: AccessTier) => ACCESS_TIERS.filter(tier => tierWithin(tier, wide));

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

  it('一档比另一档窄不窄看属性，每一项都不比它宽才算：排在前面的不一定更窄', () => {
    expect(within('full')).toEqual([...ACCESS_TIERS]);
    // 关闭档什么都不许，在每一档之内
    expect(within('workspace')).toEqual(['off', 'readonly', 'isolated', 'workspace']);
    // 只读档读得到全机，隔离档读不到；隔离档不问就能写围栏，只读档不能
    expect(within('isolated')).toEqual(['off', 'isolated']);
    expect(within('readonly')).toEqual(['off', 'readonly']);
    expect(within('off')).toEqual(['off']);
  });

  it('不比另一档宽的一档：它不问就放行的，另一档在同样的设置下也不问就放行', () => {
    const requests = [
      read('/u/code/proj/src/a.ts'),
      read('/u/elsewhere/x'),
      read(`${SESSION_TMP}/x`),
      write('/u/code/proj/src/a.ts'),
      write('/u/elsewhere/x'),
      write(`${SESSION_TMP}/x`),
      write('/u/.gitconfig'),
      WORKFLOW,
      ENV,
      SANDBOX_EXEC,
      HOST_EXEC,
      COMMAND_NET,
    ];
    const allowed = (tier: AccessTier, commandNetwork: ReachInput['commandNetwork']) =>
      requests.map(request => judgeReach(reachOf({ ...PROJECT, tier, commandNetwork }), request).verdict === 'allow');
    const wider: string[] = [];
    for (const commandNetwork of ['tier', 'on', 'off'] as const) {
      for (const wide of ACCESS_TIERS) {
        const base = allowed(wide, commandNetwork);
        for (const narrow of within(wide)) {
          const more = allowed(narrow, commandNetwork).some((ok, index) => ok && !base[index]);
          if (more) wider.push(`${narrow} 在 ${wide} 之内，却多放行了（命令联网 ${commandNetwork}）`);
        }
      }
    }
    expect(wider).toEqual([]);
  });

  it('列出的先后与宽窄不矛盾：不比另一档宽的一档不排在它后面', () => {
    for (const [index, wide] of ACCESS_TIERS.entries()) {
      expect(within(wide).every(tier => ACCESS_TIERS.indexOf(tier) <= index)).toBe(true);
    }
  });

  it('声明了确认的操作在哪几档照问：命令在宿主上跑的那一档（全权）不问，其余照问', () => {
    expect(ACCESS_TIERS.filter(tier => !confirmsIn(tier))).toEqual(['full']);
    expect(ACCESS_TIERS.filter(tier => !confirmsIn(tier))).toEqual(
      ACCESS_TIERS.filter(tier => TIER_TRAITS[tier].exec === 'host'),
    );
  });
});

describe('上限：这一档有没有本地效果', () => {
  it('关闭档没有本地效果：读写执行联网一律拒；别的档都有，不看这一轮是谁', () => {
    const reach = reachOf({ ...PROJECT, tier: 'off' });
    expect(reach).toEqual({ exec: 'none' });
    expect(
      [read('/u/code/proj/a.md'), write('/u/code/proj/a.md'), SANDBOX_EXEC, HOST_EXEC, WORKFLOW, ENV, COMMAND_NET].map(
        request => codeOf(judgeReach(reach, request)),
      ),
    ).toEqual([NONE, NONE, NONE, NONE, NONE, NONE, NONE]);
    expect(ACCESS_TIERS.filter(tier => reachOf({ tier }).exec === 'none')).toEqual(['off']);
  });

  it('命令在哪执行：只读、隔离与工作区在沙箱里，全权在宿主上，关闭档没有；带出场所的主目录与这一档的属性', () => {
    const exec = ACCESS_TIERS.map(tier => reachOf({ tier, ...PROJECT }).exec);
    expect(exec).toEqual(['none', 'sandbox', 'sandbox', 'sandbox', 'host']);
    expect(reachOf(PROJECT)).toMatchObject({ home: '/u/code/proj', traits: TIER_TRAITS.workspace });
    expect(reachOf()).toMatchObject({ home: PATHS.workspace });
    const keys = ['exec', 'traits', 'onBoundary', 'home', 'sessionTmp', 'workRoots', 'writable', 'commandNetwork'];
    expect(Object.keys(reachOf(PROJECT)).sort()).toEqual([...keys, 'localPorts', 'lists'].sort());
  });

  it('围栏、不问就能写的根与可读的根按属性给：围栏只在写限在围栏内的两档有，可读的根只有隔离档有', () => {
    const fence = ['/u/code/proj', '/u/extra', '/u/code/proj-wt-a'];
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
    `${DEFAULT_PLACE.home}/.env`, // 默认工作区在数据目录的拒读里重新放行，.env 照样拒
  ];
  const codes = (tier: AccessTier, paths: string[], input: Partial<ReachInput> = {}) =>
    paths.map(path => codeOf(judgeReach(reachOf({ tier, ...PROJECT, ...input }), read(path))));

  it.each(['readonly', 'workspace'] as const)('%s：全机，拒读清单里的要问', tier => {
    expect(codes(tier, allowed).filter(code => code !== A)).toEqual([]);
    expect(codes(tier, denied).filter(code => code !== R)).toEqual([]);
  });

  it('全权：一律放行，拒读清单里的也是', () => {
    expect(codes('full', [...allowed, ...denied]).filter(code => code !== A)).toEqual([]);
  });

  it('越界策略为拒时拒读清单里的直接拒', () => {
    expect(codes('workspace', denied, { onBoundary: 'deny' }).filter(code => code !== 'refuse:deny-read')).toEqual([]);
  });

  it('隔离档：只有围栏、仓库的 git 目录与本会话临时区；别处要问，拒读清单里的要问，越界策略为拒时别处直接拒', () => {
    const inside = [
      '/u/code/proj/src/a.ts',
      '/u/code/proj/.env.example',
      '/u/extra/x',
      '/u/code/proj-wt-a/x',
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
    const reach = reachOf({ tier: 'isolated', place: { home: '/u/code/proj-wt' }, gitDirs: ['/u/code/proj.git'] });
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

  it('读不限在围栏内的档位：登记的只读根不改变触及', () => {
    for (const tier of ACCESS_TIERS) {
      if (tier === 'isolated') continue;
      expect(reachOf({ tier, ...PROJECT, sharedReadRoots: ['/u/opt/skills'] })).toEqual(reachOf({ tier, ...PROJECT }));
    }
  });
});

describe('写：按档位', () => {
  it('项目工作区', () => {
    expectRows(
      [
        ['登记的目录（场所的主目录）', write('/u/code/proj/src/a.ts'), NONE, W, A, A, A],
        ['附加可写目录', write('/u/extra/x'), NONE, W, A, A, A],
        ['本会话树建的 worktree', write('/u/code/proj-wt-a/x'), NONE, W, A, A, A],
        ['仓库的 git 目录', write('/u/code/proj/.git/objects/ab/cd'), NONE, W, A, A, A],
        ['本会话临时区', write(`${SESSION_TMP}/x`), NONE, A, A, A, A],
        ['self 下的技能：落点', write(`${PATHS.self}/skills/s/SKILL.md`), NONE, L, L, L, A],
        ['写拒读清单里的按读判，围栏里的也要问', write('/u/code/proj/.env'), NONE, R, R, R, A],
        ['拒读清单与落点都列着的（~/.ssh）按拒读清单', write('/u/.ssh/authorized_keys'), NONE, R, R, R, A],
        ['仓库的其他 worktree', write('/u/code/proj-wt-b/x'), NONE, W, W, W, A],
        ['范围外', write('/u/elsewhere/x'), NONE, W, W, W, A],
        ['默认工作区', write(`${PATHS.workspace}/x`), NONE, W, W, W, A],
        ['别的会话的临时区：拒读清单里', write(`${PATHS.tmp}/sessions/b3Q/x`), NONE, R, R, R, A],
        ['同一部署下其他实例的数据目录：拒读清单里', write('/opt/aalis/data-dev/state/x'), NONE, R, R, R, A],
        ['落点：git 钩子', write('/u/code/proj/.git/hooks/pre-commit'), NONE, L, L, L, A],
        ['落点：git 配置', write('/u/code/proj/.git/config'), NONE, L, L, L, A],
        ['落点：~/.gitconfig', write('/u/.gitconfig'), NONE, L, L, L, A],
        ['落点：项目指令', write('/u/code/proj/AGENTS.md'), NONE, L, L, L, A],
        ['宿主控制面：插件状态', write(`${PATHS.state}/x`), NONE, C, C, C, A],
        ['宿主控制面：主配置', write(PATHS.config), NONE, C, C, C, A],
        ['宿主控制面：secrets.yaml', write(PATHS.secrets), NONE, C, C, C, A],
        ['宿主控制面：日志', write(`${PATHS.logs}/latest.log`), NONE, C, C, C, A],
        ['self 下的编排定义：落点', write(`${PATHS.self}/workflow/daily.yaml`), NONE, L, L, L, A],
        ['宿主控制面：数据目录里布局以外的', write(`${PATHS.data}/zz-other/x`), NONE, C, C, C, A],
        ['宿主控制面：安装集的依赖', write('/opt/aalis/node_modules/x/index.js'), NONE, C, C, C, A],
        ['宿主控制面：安装集的构建产物', write('/opt/aalis/packages/core/dist/index.js'), NONE, C, C, C, A],
        ['宿主控制面：安装集外的插件目录', write('/opt/plugins/zz-ext/index.js'), NONE, C, C, C, A],
      ],
      PROJECT,
    );
  });

  it('整个换掉一个路径（改名、删除、移走）：是宿主控制面某条规则的根本身或它的上级的，按宿主控制面问；别的照写判', () => {
    const whole = (path: string): ReachRequest => ({ effect: 'write', path, whole: true });
    expectRows(
      [
        ['数据目录的上级（用户主目录）', whole('/u'), NONE, C, C, C, A],
        ['安装集的上级', whole('/opt'), NONE, C, C, C, A],
        ['安装集外的插件目录本身', whole('/opt/plugins/zz-ext'), NONE, C, C, C, A],
        ['登记的目录的上级（不装着宿主控制面）', whole('/u/code'), NONE, W, W, W, A],
        ['登记的目录里的文件', whole('/u/code/proj/src/a.ts'), NONE, W, A, A, A],
        ['数据目录里放行的默认工作区本身', whole(PATHS.workspace), NONE, W, W, W, A],
      ],
      PROJECT,
    );
  });

  it('macOS 上按编号够到文件的两种写法（/.vol、/.resolve）判不出是哪个路径：读写直接拒，不可申请；全权照常放行，别的系统上照常判', () => {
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

  it('伪装裸仓库要的 HEAD 是落点，仓库的 git 目录里的除外', () => {
    expectRows(
      [
        ['git 目录以外的 HEAD', write('/u/code/proj/fake/HEAD'), NONE, L, L, L, A],
        ['.git 里的 HEAD', write('/u/code/proj/.git/HEAD'), NONE, W, A, A, A],
        ['worktree 的 HEAD', write('/u/code/proj/.git/worktrees/wt/HEAD'), NONE, W, A, A, A],
      ],
      PROJECT,
    );
  });

  it('git 目录不叫 .git（裸仓库加 worktree）：按这份触及的 git 目录补上落点，它里面的 HEAD 不算', () => {
    expectRows(
      [
        ['钩子', write('/u/code/proj.git/hooks/pre-commit'), NONE, L, L, L, A],
        ['配置', write('/u/code/proj.git/config'), NONE, L, L, L, A],
        ['commondir', write('/u/code/proj.git/commondir'), NONE, L, L, L, A],
        ['worktree 的配置', write('/u/code/proj.git/worktrees/wt/config.worktree'), NONE, L, L, L, A],
        ['worktree 的管理目录', write('/u/code/proj.git/worktrees/wt'), NONE, L, L, L, A],
        ['子模块', write('/u/code/proj.git/modules/sub/config'), NONE, L, L, L, A],
        ['git 目录本身', write('/u/code/proj.git'), NONE, L, L, L, A],
        ['HEAD', write('/u/code/proj.git/HEAD'), NONE, W, A, A, A],
        ['worktree 的 HEAD', write('/u/code/proj.git/worktrees/wt/HEAD'), NONE, W, A, A, A],
        ['对象', write('/u/code/proj.git/objects/ab/cd'), NONE, W, A, A, A],
        ['git 目录以外的 HEAD', write('/u/code/elsewhere/HEAD'), NONE, L, L, L, A],
      ],
      { place: { home: '/u/code/proj-wt' }, gitDirs: ['/u/code/proj.git'] },
    );
  });

  it('git 目录与工作树分开放（--separate-git-dir）', () => {
    expectRows(
      [
        ['配置', write('/u/gitdirs/sep/config'), NONE, L, L, L, A],
        ['钩子', write('/u/gitdirs/sep/hooks/post-checkout'), NONE, L, L, L, A],
        ['HEAD', write('/u/gitdirs/sep/HEAD'), NONE, W, A, A, A],
      ],
      { ...PROJECT, gitDirs: ['/u/gitdirs/sep'] },
    );
  });

  it('默认工作区：主目录是默认工作区目录，项目目录在范围外', () => {
    expectRows(
      [
        ['默认工作区目录', write(`${DEFAULT_PLACE.home}/a.md`), NONE, W, A, A, A],
        ['项目目录', write('/u/code/proj/src/a.ts'), NONE, W, W, W, A],
        ['本会话临时区', write(`${SESSION_TMP}/x`), NONE, A, A, A, A],
        ['self 下的人设：落点', write(`${PATHS.self}/persona/default.yaml`), NONE, L, L, L, A],
      ],
      {},
    );
  });
});

describe('执行、联网、编排定义与环境变量', () => {
  it('项目工作区（命令联网的设置取按档位）', () => {
    expectRows(
      [
        ['沙箱内执行', SANDBOX_EXEC, NONE, A, A, A, A],
        ['宿主执行', HOST_EXEC, NONE, H, H, H, A],
        ['命令联网', COMMAND_NET, NONE, N, N, A, A],
        ['写编排定义', WORKFLOW, NONE, W, W, A, A],
        ['读环境变量', ENV, NONE, R, R, R, A],
      ],
      PROJECT,
    );
  });

  it('读的范围照属性判，可读的根只是数据：属性写着读限在围栏内的，围栏外的读要问、沙箱里的读也限在给的根里', () => {
    const reach = reachOf({ ...PROJECT, tier: 'readonly' });
    if (reach.exec !== 'sandbox') throw new Error('只读档的命令在沙箱里跑');
    const fenced = { ...reach, traits: { ...reach.traits, read: 'fence' as const } };
    expect(codeOf(judgeReach(fenced, read('/u/elsewhere/x')))).toBe(RP);
    expect(sandboxPolicyOf(fenced).readWithin).toEqual([]);
    // 给了可读的根：根里的读放行，不看不问就能写的根（这里只有本会话临时区）
    const rooted = { ...fenced, readRoots: ['/u/code/proj', SESSION_TMP] };
    expect(codeOf(judgeReach(rooted, read('/u/code/proj/src/a.ts')))).toBe(A);
    expect(codeOf(judgeReach(rooted, read('/u/elsewhere/x')))).toBe(RP);
  });

  it('写编排定义照可读与不问就能写的范围判，不看联网', () => {
    const workspace = reachOf({ ...PROJECT, tier: 'workspace' });
    const isolated = reachOf({ ...PROJECT, tier: 'isolated' });
    if (workspace.exec !== 'sandbox' || isolated.exec !== 'sandbox') throw new Error('这两档的命令在沙箱里跑');
    const offline = { ...workspace, traits: { ...workspace.traits, network: 'never' as const } };
    expect(codeOf(judgeReach(offline, WORKFLOW))).toBe(A);
    const online = { ...isolated, traits: { ...isolated.traits, network: 'off' as const } };
    expect(codeOf(judgeReach(online, WORKFLOW))).toBe(W);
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
    ];
    expect(written).toHaveLength(5);
  });

  it('命令联网的设置：开时只读档不问，关时工作区档要问；隔离档不认设置，命令不进沙箱的档位没有这一项', () => {
    expectRows([['设置为开', COMMAND_NET, NONE, A, N, A, A]], { ...PROJECT, commandNetwork: 'on' });
    expectRows([['设置为关', COMMAND_NET, NONE, N, N, N, A]], { ...PROJECT, commandNetwork: 'off' });
    const network = (commandNetwork: ReachInput['commandNetwork']) =>
      ACCESS_TIERS.map(tier => {
        const reach = reachOf({ ...PROJECT, tier, commandNetwork });
        return reach.exec === 'none' ? undefined : reach.commandNetwork;
      });
    expect(network('tier')).toEqual([undefined, false, false, true, false]);
    expect(network('on')).toEqual([undefined, true, false, true, false]);
    expect(network('off')).toEqual([undefined, false, false, false, false]);
  });
});

describe('越界策略为拒：要问的一律直接拒', () => {
  it('项目工作区', () => {
    const [RW, RL, RH, RN] = ['refuse:write-path', 'refuse:landing', 'refuse:host-exec', 'refuse:network'];
    const [RC, RR] = ['refuse:control-plane', 'refuse:deny-read'];
    expectRows(
      [
        ['范围外写', write('/u/elsewhere/x'), NONE, RW, RW, RW, A],
        ['落点', write('/u/.gitconfig'), NONE, RL, RL, RL, A],
        ['self', write(`${PATHS.self}/skills/s/SKILL.md`), NONE, RL, RL, RL, A],
        ['宿主控制面', write(PATHS.config), NONE, RC, RC, RC, A],
        ['写拒读清单里的', write('/u/code/proj/.env'), NONE, RR, RR, RR, A],
        ['宿主执行', HOST_EXEC, NONE, RH, RH, RH, A],
        ['联网', COMMAND_NET, NONE, RN, RN, A, A],
        ['写编排定义', WORKFLOW, NONE, RW, RW, A, A],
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
    expect(isReachCredential({ exec: 'host', allows: () => true })).toBe(false);
    expect(isReachCredential({ [REACH_CREDENTIAL]: false })).toBe(false);
    expect(isReachCredential(null)).toBe(false);
    expect(isReachCredential('credential')).toBe(false);
    expect(isReachCredential({ [REACH_CREDENTIAL]: true })).toBe(true);
    // 品牌符号登记在全局符号表里：进程里装了两份本包时也认得
    expect(isReachCredential({ [Symbol.for('@aalis/api-reach/credential')]: true })).toBe(true);
  });
});
