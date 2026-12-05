import { join } from 'node:path';
import {
  type CommandLimits,
  matchesRule,
  type PathRule,
  type ProtectedLists,
  type ProtectedListsInput,
  protectedLists,
  type Reach,
  type ReachCredential,
  type ReachDecision,
  type ReachInput,
  type ReachPaths,
  type ReachService,
  resolveReach,
} from '../../packages/api-reach/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import { defaultLanding, landingRules } from '../../packages/plugin-reach/src/landing.js';
import { derivePaths } from '../../packages/runtime/src/data-dir.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

// 触及的纯函数只认字符串形式的真实路径，用例不碰磁盘：用户主目录 /u，实例数据目录 /u/.aalis，安装集是源码形态的 /opt/aalis。

export const USER = '/u';

/** 本地存储在数据目录里定的几处位置（照它的布局拼） */
export const storageDirsIn = (data: string) => ({
  state: join(data, 'state'),
  cache: join(data, 'cache'),
  tmp: join(data, 'tmp'),
  workspace: join(data, 'workspace'),
  places: join(data, 'places'),
  self: join(data, 'self'),
  attachments: join(data, 'attachments'),
});

/** 触及用到的布局：runtime 按数据目录与安装集给的，加上存储定的几处 */
export const reachPaths = (data: string, app: string): ReachPaths => ({
  ...derivePaths(data, app, { name: 'aalis' }),
  ...storageDirsIn(data),
});

/** 三张清单：宿主控制面与拒读清单按布局生成，落点取触及插件配置的默认条目（只认得默认条目里的存储地址 self:/） */
export async function listsOf(input: ProtectedListsInput): Promise<ProtectedLists> {
  const landing = await landingRules(defaultLanding(input.platform), {
    userHome: input.userHome,
    data: input.paths.data,
    rootPath: async root => {
      if (root !== 'self') throw new Error(`测试件只认得 self 根：${root}`);
      return input.paths.self;
    },
  });
  return { ...protectedLists(input), landing };
}

export const PATHS = reachPaths('/u/.aalis', '/opt/aalis');
/** 安装集以外、守护进程加载了代码的插件目录 */
export const CODE_DIR = '/opt/plugins/zz-ext';
export const LISTS = await listsOf({
  paths: PATHS,
  userHome: USER,
  platform: 'linux',
  form: 'source',
  codeDirs: [CODE_DIR],
});
export const SESSION_TMP = `${PATHS.tmp}/sessions/7331`;

/** 沙箱里的命令联网经的公网代理（只是端口号，用例不连它） */
export const PROXY = { port: 49152 };

/** 默认工作区：主目录是 owner 本机的默认工作区目录 */
export const DEFAULT_PLACE = { home: PATHS.workspace };

/** 命令的上限：属性 limited 的档位带上（量大小的目录在本会话临时区） */
export const LIMITS: CommandLimits = {
  seconds: 1800,
  cpuSeconds: 600,
  bytes: 1024 * 1024 * 1024,
  folders: [SESSION_TMP],
};

/** 项目工作区：主目录是登记的目录；附加可写目录、本会话树建的 worktree 与仓库的 git 目录 */
export const PROJECT = {
  place: { home: '/u/code/proj' },
  extraRoots: ['/u/extra'],
  worktrees: ['/u/code/proj-wt-a'],
  gitDirs: ['/u/code/proj/.git'],
} satisfies Partial<ReachInput>;

/** 默认工作区、工作区档、越界要问、命令联网按档位；overrides 改其中几项 */
export function reachOf(overrides: Partial<ReachInput> = {}): Reach {
  return resolveReach({
    tier: 'workspace',
    onBoundary: 'ask',
    commandNetwork: 'tier',
    place: DEFAULT_PLACE,
    extraRoots: [],
    worktrees: [],
    gitDirs: [],
    sessionTmp: SESSION_TMP,
    proxy: PROXY,
    sharedReadRoots: [],
    limits: LIMITS,
    lists: LISTS,
    ...overrides,
  });
}

/** 判定写成一个短码，表驱动的用例按它比对：allow、ask:<原因>、refuse:<原因>（越界策略为拒）、deny:<规则> */
export function codeOf(decision: ReachDecision): string {
  if (decision.verdict === 'allow') return 'allow';
  if (decision.verdict === 'ask') return `ask:${reasonCode(decision.reason)}`;
  return decision.rule === 'boundary-policy' ? `refuse:${reasonCode(decision.reason)}` : `deny:${decision.rule}`;
}

function reasonCode(reason: { kind: string; target?: string }): string {
  return reason.kind === 'boundary' ? reason.target! : reason.kind;
}

/** 路径命中清单里的某一条 */
export function inList(
  rules: readonly PathRule[],
  path: string,
  lists: Pick<ProtectedLists, 'platform'> = LISTS,
): boolean {
  return rules.some(rule => matchesRule(rule, path, lists.platform));
}

/**
 * 全权档的一张真凭据：命令在宿主上跑，读写一律放行，路径原样当真实路径。只关心存储与检查点、不关心判定的用例拿它开本机文件视图
 */
export function fullCredential(): ReachCredential {
  return issueCredential(() => reachOf({ tier: 'full' }), {
    userHome: USER,
    instancePrefix: 'AALIS_',
    owner: true,
    baseEnv: async () => ({}),
    canonical: async path => path,
    noSandbox: () => undefined,
  });
}

/**
 * 放行一切的触及服务替身：凭据照真的一样把每个目标交给 approveFor，判定都是不在范围内、不用问（执行守卫照常按普通门槛与确认
 * 判）；档位报工作区档、越界要问。只关心工具自身行为、不关心判定的用例拿它
 */
export const passingReach = {
  forCall: async () =>
    ({
      require: async (requests, approve) => {
        if (!approve) return { allowed: true };
        const verdict = await approve(requests.map(() => ({ ok: true, inRange: false })));
        return verdict.ok ? { allowed: true } : { allowed: false, message: toSource(verdict.reason) };
      },
    }) as Pick<ReachCredential, 'require'> as ReachCredential,
  boundaryOf: () => ({ tier: 'workspace', onBoundary: 'ask' }),
  shareReadRoot: () => () => {},
} as Pick<ReachService, 'forCall' | 'boundaryOf' | 'shareReadRoot'> as ReachService;
